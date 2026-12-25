import { ClipBackgroundSchema, cutoutWait } from "../../shared/matte";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ProjectFormatSchema } from "../../shared/projectFormat";
import type { AnimationFeedback } from "../../shared/timeline/schema";
import {
  frameTime,
  planBatchTransitions,
  trackLabel,
} from "../../shared/timeline/apply";
import { elementBounds } from "../../shared/timeline/clipTiming";
import { TimelineDestinationsSchema } from "../../shared/timeline/view";
import { OfflinePicturesSchema } from "../../shared/preview";
import type { RequestOptions } from "./server";
import type { Measure } from "./timelineReply";
import {
  MeasureSchema,
  TimelineReplyFormatSchema,
  agentEditReply,
  boundedMeasure,
  readTimelineReply,
} from "./timelineReply";
import {
  CommandBatchSchema,
  CommandSchema,
  CopyClipsSchema,
  TimelineViewSchema,
} from "../../shared/timeline/schema";
import type { CommandInput, TimelineView } from "../../shared/timeline/schema";
import {
  CarveRequestSchema,
  DuckRequestSchema,
  LoudnessRequestSchema,
  SyncRequestSchema,
} from "../../shared/timeline/audioRequests";
import { registerVersionTools } from "./versionTools";

type JsonRequest = (
  path: string,
  method?: string,
  body?: unknown,
  options?: RequestOptions,
) => Promise<CallToolResult>;
/** Fetches a path on the local server, such as `/api/projects/...`. */
type LocalFetch = (path: string, init?: RequestInit) => Promise<Response>;

const MAX_VIEW_FRAMES = 8;

/** Scales a JPEG down to `width` pixels wide with the FFmpeg that exports already need. */
async function scaleJpeg(jpeg: Uint8Array, width: number, signal: AbortSignal) {
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) throw new Error("Install FFmpeg to scale timeline_view images.");
  const child = Bun.spawn(
    [
      ffmpeg,
      "-v",
      "error",
      "-f",
      "jpeg_pipe",
      "-i",
      "pipe:0",
      "-vf",
      `scale='min(${width},iw)':-2:flags=lanczos`,
      "-q:v",
      "3",
      "-f",
      "image2pipe",
      "-c:v",
      "mjpeg",
      "pipe:1",
    ],
    { stdin: jpeg, stdout: "pipe", stderr: "pipe", signal },
  );
  const [scaled, error, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`FFmpeg could not scale the frame: ${error}`);
  return scaled;
}

/** Each channel's 1st, 50th and 99th percentiles and mean, 0 to 255, read with FFmpeg. */
async function readLevels(jpeg: Uint8Array, signal: AbortSignal) {
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) throw new Error("Install FFmpeg to read timeline_view levels.");
  const child = Bun.spawn(
    [
      ffmpeg,
      "-v",
      "error",
      "-f",
      "jpeg_pipe",
      "-i",
      "pipe:0",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { stdin: jpeg, stdout: "pipe", stderr: "pipe", signal },
  );
  const [pixels, error, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`FFmpeg could not read the frame: ${error}`);
  const count = pixels.length / 3;
  const channel = (offset: number) => {
    const histogram = new Array<number>(256).fill(0);
    let sum = 0;
    for (let at = offset; at < pixels.length; at += 3) {
      histogram[pixels[at]!]!++;
      sum += pixels[at]!;
    }
    const percentile = (fraction: number) => {
      let seen = 0;
      return histogram.findIndex((n) => (seen += n) >= fraction * count);
    };
    return {
      p1: percentile(0.01),
      p50: percentile(0.5),
      p99: percentile(0.99),
      mean: Math.round((sum / count) * 10) / 10,
    };
  };
  return { red: channel(0), green: channel(1), blue: channel(2) };
}

const input = {
  projectId: z.string().describe("Project ID returned by projects_list"),
  composition: z
    .string()
    .default("index.html")
    .describe("Composition file within the project"),
};
const failed = (status: number, message: string): CallToolResult => ({
  content: [{ type: "text", text: `Cutroom returned ${status}: ${message}` }],
  isError: true,
});
const failedResponse = async (response: Response) => {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return failed(response.status, text);
  }
  const error = z.object({ error: z.string() }).safeParse(body);
  return failed(response.status, error.success ? error.data.error : text);
};
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

export function registerTimelineTools(
  server: Pick<McpServer, "registerTool">,
  request: JsonRequest,
  fetchLocal: LocalFetch,
  notifyAnimation: (
    data: AnimationFeedback & {
      event: "animation-left-behind";
      projectId: string;
      requestId: RequestId;
    },
  ) => Promise<void>,
) {
  const id = encodeURIComponent;
  const timelinePath = (projectId: string, composition: string) =>
    `/projects/${id(projectId)}/timeline?composition=${id(composition)}`;
  /** The whole timeline as a read returns it, or the failure to show the agent. */
  const readView = async (
    projectId: string,
    composition: string,
    signal?: AbortSignal,
    clipEdits = false,
  ) => {
    const read = await fetchLocal(
      `/api/cutroom${timelinePath(projectId, composition)}${clipEdits ? "&clipEdits=1" : ""}`,
      { signal },
    );
    if (!read.ok)
      return { ok: false as const, failure: await failedResponse(read) };
    return {
      ok: true as const,
      view: TimelineViewSchema.parse(await read.json()),
    };
  };
  /** Each video clip's background with its matte state, or undefined when it cannot be read. */
  const readBackgrounds = async (projectId: string, composition: string) => {
    const response = await fetchLocal(
      `/api/cutroom/projects/${id(projectId)}/mattes?composition=${id(composition)}`,
    );
    if (!response.ok) return undefined;
    const { clips } = z
      .object({
        clips: z.record(z.string(), ClipBackgroundSchema.nullable()),
      })
      .parse(await response.json());
    return new Map(
      Object.entries(clips).flatMap(([clip, background]) =>
        background ? [[clip, background] as const] : [],
      ),
    );
  };
  /** Queues the mattes Remove clips lack, as the open editor does after an edit. */
  const syncMattes = (
    projectId: string,
    composition: string,
    retry: readonly string[] = [],
  ) =>
    fetchLocal(
      `/api/cutroom/projects/${id(projectId)}/mattes/sync?composition=${id(composition)}&retry=${retry.map(id).join(",")}`,
      { method: "POST" },
    );
  server.registerTool(
    "timeline_read",
    {
      description:
        "Read the timeline in integer frames at the composition's fps: tracks (including empty ones), clips, markers, the in/out range, and the revision to pass to timeline_edit. Clips come in full while their JSON stays under 64 KiB, about 120 clips. Past that, an unfiltered read returns timeline.clipSummary with per-track counts and half-open frame spans in place of timeline.clips, and a read filtered by from/to or tracks returns compact clips. Pass from/to and tracks for exact clip details. Frame filters also narrow markers; tracks and the revision cover the whole timeline. Compact clips omit null fields, playbackRate 1, hasAudio and adjustment false, enabled true, fadeIn and fadeOut 0, style {} and fx []. Authored values such as opacity 1 and volume 0 stay. agentChanges lists the returned clips still awaiting the owner's review, and agentMarks where pending agent ripples closed inside from/to (clipSummary counts both instead), each with frame, its edit's label and, for a single ripple removeRange or removeRanges such as a Script cut, length (frames removed) and words (script words cut); pass clipEdits: true for the owner and agent edit ledger behind it. Clip fields: x/y are additive offsets in composition CSS pixels on top of authored CSS and animation, not coordinates; positive x is right, positive y is down, null is none. scaleX/scaleY (1 = own size), rotation (degrees clockwise about the centre) and crop (pixels off each edge of the clip's own box) apply on top of authored transforms; null is none, and sourceRestrictions.transform says why setClip would refuse them. The composition's own animation can override all of these, so check with timeline_view; they never move linked audio. keyframes animates position, scale, rotation, crop and opacity: per property, keyframes {frame, value, ease} at clip-local frames (0 is the clip's first frame), in the static fields' units, which read null while their property has keyframes; ease (linear, ease-in, ease-out, ease-in-out, hold) shapes the motion to the next keyframe, and the value holds before the first and after the last. Edit them with setKeyframe, removeKeyframe and moveKeyframe. text holds a text element's words, with <br> and preserved source line breaks as newlines; sourceRestrictions.text says why setClip text would be refused. title holds a Cutroom title's look and motion. style holds any other visual clip's inline look as setClip.style writes it (text style, fill, radius, shadow, blur, width, height, objectFit, blend), with only the fields set inline in that form; the composition's stylesheets decide the rest. volume is linear clip gain (1 = 0 dB, null = unity). A track's volume is a separate gain stage on top; clips with trackGainWarning keep their authored audio group and skip it. authoredAudioGroupId names the clip's authored bus. timeline.authoredAudioGroups lists this composition's buses, including empty ones: id, label, linear volume, muted, solo, fx, automated (an automation lane owns its gain) and members (clips routed to it). setAudioGroup {group, label, volume, muted, solo, fx, automation: null} changes one bus, only the fields given; {clipId} instead of group names a member's bus. removeAudioGroup {group} deletes a bus and returns its clips to track mixing. Both refuse missing or source-restricted buses and locked member tracks. While anything is soloed, a clip sounds when its track or its bus is soloed; mute wins. Each stage goes up to +12 dB. automation is null or the clip's volume envelope: volume lists points {frame, gain} at clip-local frames, gain being linear on top of the clip's gain (1 = no change), straight between points and held before the first and after the last; set it with setClip.automation {volume: [...]}. lanes names effect-parameter lanes, which setClip.automation keeps. A baked ramp may bend between points; writing points back makes straight runs. fx on a clip or a track is its audio effect chain in signal order: {id, type, params} with params left out at their defaults, enabled false when bypassed, and preset naming the preset that added it. A track's chain processes every clip on it except those with trackGainWarning. timeline.main is the master bus over the whole mix: volume (linear, -60 to +12 dB, after its effects) and fx, its chain; set either with setMaster. timeline.look is the picture's counterpart: one grade over every frame of the whole timeline, titles included, after every clip and track; set it with setLook. Edits never split or shorten it, and it is not listed as a clip or track. To set a loudness target without changing Main, pass loudness to export_start. Change them with setClip.fx and setTrack.fx, which take the whole chain; an entry with an existing id keeps the values it leaves out, {preset} adds a preset's effects, and {job} adds one effect named for the problem it fixes (tame-boominess, reduce-mud, add-clarity and so on). fadeIn/fadeOut are authored frame lengths; playback scales both by min(1, duration / (fadeIn + fadeOut)). transitionIn/transitionOut hold a cut's transition on both clips that meet there; clip start and duration stay at the cut, and the media running past it under the transition is not counted. link groups clips that edit as one; link and unlink change it. syncOffset, present only when linked picture and sound of one file have drifted apart, is how many frames this clip plays its source later than its partner (negative is earlier); moving it by -syncOffset frames or slipping it by syncOffset resyncs it. A speed-ramped clip has speed {points: [{frame, speed, ease}]}: speed multipliers at clip-local frames, fractional where the lane was authored in seconds, changing on a log scale to the next point as ease says (linear, ease-in, ease-out, ease-in-out, hold, or custom for a shape authored in the source), and holding before the first and after the last. Its playbackRate does not apply; change it with setSpeed. sourceOut is the source frame on its last frame. Describe a ramp to the user in their words, such as slowed to 25% on the punch, not as points. region is a zoom on that clip, or an adjustment layer's zoom, blur or highlight: {effect, box {x, y, width, height} in fractions of the frame from the top left, in and out ramp frames at the clip's edges, ease, blur px, dim, area, radius px, feather px}. A piece split from a clip during its own zoom can also have region.zoomWindow {offset, duration, in, out}: where the piece sits in the original zoom, so the motion runs on through the cut. It is read-only and follows trims and ramp edits. A speed change leaves it counted on the piece's frames before the change, so setting the speed back restores the motion. A clip with adjustment true is an adjustment layer: it draws nothing itself and applies its region to every picture on the video tracks below it while it plays. background is null when a video keeps its background; when it is removed, {mode: \"remove\", state, progress, error, shrink, soften}: state is ready (the cutout shows), waiting, running (progress 0 to 1), needs-model (matte_download first) or failed (error says why); shrink and soften are edge pixels. Set it with setClip.background and poll matte_status until ready before a render that needs the cutout.",
      inputSchema: {
        ...input,
        from: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "First frame of interest; clips ending after it are returned",
          ),
        to: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Exclusive end frame of interest"),
        tracks: z
          .array(z.number().int().nonnegative())
          .min(1)
          .optional()
          .describe("Track indexes whose clips to return; omit for all"),
        replyFormat: TimelineReplyFormatSchema.default("auto").describe(
          "auto keeps the original shape until the clips pass 64 KiB of JSON; compact omits clip defaults; legacy always includes the original clip fields and whole clip list unless filtered",
        ),
        clipEdits: z
          .boolean()
          .default(false)
          .describe("Include the clip edit ledger"),
      },
      annotations: readOnly,
    },
    async ({
      projectId,
      composition,
      from,
      to,
      tracks,
      clipEdits,
      replyFormat,
    }) => {
      const result = await readView(
        projectId,
        composition,
        undefined,
        clipEdits,
      );
      if (!result.ok) return result.failure;
      const {
        clipEdits: ledger,
        reviewEntries: _reviewEntries,
        ...view
      } = result.view;
      // Matte progress is read only when a clip has its background removed.
      const backgrounds = view.timeline.clips.some((clip) => clip.background)
        ? await readBackgrounds(projectId, composition)
        : undefined;
      const reply = {
        ...readTimelineReply(
          view,
          { from, to, tracks },
          replyFormat,
          backgrounds,
        ),
        ...(clipEdits && { clipEdits: ledger }),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(reply) }],
        structuredContent: { result: reply },
      };
    },
  );
  server.registerTool(
    "timeline_format_preview",
    {
      description:
        "Preview a project format change before committing setFormat through timeline_edit. Reports how many clip edges move and the largest timing shift in milliseconds. Has no effect on the project.",
      inputSchema: {
        ...input,
        expectedRevision: CommandBatchSchema.shape.expectedRevision,
        format: ProjectFormatSchema,
      },
      annotations: readOnly,
    },
    ({ projectId, ...body }) =>
      request(`/projects/${id(projectId)}/format-preview`, "POST", body),
  );
  server.registerTool(
    "timeline_edit",
    {
      description:
        "Apply a batch of timeline commands as one undo step, in order and atomically: a command that cannot apply exactly fails the whole batch, naming its index. Pass the revision from timeline_read; stale revisions are refused. Fields mean what timeline_read says. Use setFormat {width, height, fps: {num, den}} on its own to change picture size and snap each clip edge to the new grid while preserving source timing, or preview it with timeline_format_preview. setFormat always returns the complete timeline at the new rate, with every clip field. " +
        "The reply has the next revision and only what changed: changes.clips, changes.tracks, changes.markers and changes.authoredAudioGroups each list added (complete, so new clip IDs from razor, insert and paste and generated audio group IDs are here), changed (the id or index with the new values of changed fields; null means cleared) and removed (ids or indexes), plus range, duration, fps, size and main when they change. skippedClips names clips an auto-select razor left whole, with the reason. notices explains adjustments such as a Slow-mo hit limited by the source. warnings names clips on an edited track that track gain skips; tell the user, and keep their authored group. The default can return a summary with changeCounts and addedClipIds when they fit. Read the affected windows with timeline_read for details. Use replyFormat: compact for the full compact delta. In a compact reply, clip additions omit defaults as in timeline_read, and moved clips may not be in changes.clips.changed: 16 or more clips whose only change is the same shift in start are listed in changes.clips.shifted as {by, ids}, so read both lists, adding by frames to each listed clip's previous start. Other changes give the new values, including explicit resets. When the edit made a history entry, the text line after the JSON reads historyId: <id>; pass that ID as entryId to history_undo to undo this edit. The last text line says what the edit did, or Changed nothing when the timeline already matched; the revision then stays the same. Pass fullTimeline: true to also get every clip, or use replyFormat: legacy if you need the original delta shape. " +
        "Linked clips edit together. Ripple edits move their targets and unlocked tracks with syncLock on. Auto-select controls targeting. Read syncLock and audio track role (dialogue, voiceover, music, effects) on the timeline's tracks and change them with setTrack (pass role: null to return to auto). The reply and Changes row name every other track that was cut. rippleCuts gives each track index and name, cut count, and framesRemoved. A ripple refuses when a participating clip cannot be cut exactly. A ripple that would remove a whole clip outside its targets also refuses with \"Would also remove N clips on V2...\", and the error's clipIds names those clips: for remove, add them to its clipIds; for a trim, a setTiming or a speed that shortens, remove or move them first, or send a trim with ripple: false. When the error's reason is long_selected, clipIds names long clips in the remove, such as a bed sent with a shot: drop them instead. A ripple removeRange can remove whole clips on autoSelect tracks, but not on tracks that only follow through syncLock. Turn autoSelect on to include them, or turn both switches off to exclude the track. A lift cannot leave a linked partner behind, and a ripple cannot break linked sync. For several ranges, send one removeRanges with each range as the timeline is now. Removing time through the middle of a text element or still image shortens it; video, audio and sub-compositions split. Tracks stay when emptied; removeTrack removes an unlocked empty one. A cutting command's ids names its new pieces, keyed by source clip id in cut order (a ripple through several ranges cuts last range first); an id ever used in the project is refused with duplicate_id. " +
        "Use freeze {clipId, at} to insert a silent, two-second still at an interior frame of a local video. Linked audio resumes with the right half. " +
        'For a lower third, name or heading, insert a title: clip {kind: "title", text, duration, title}. Without title.size it gets one that suits the frame: 64 px on 1920x1080, 104 px on 1080x1920. Its entrance stays on the clip\'s first frame and its exit on the last through every edit; a razor keeps the entrance on the first piece and the exit on the second. Verify setClip text with timeline_view, since other scripts can replace the words. ' +
        'To zoom into part of the picture ("zoom into the button"), blur it or highlight it, look first with timeline_view, then turn the region you saw into fractions of the frame: x and width divided by the image width, y and height by its height, with some margin around it. For a zoom over everything at that moment, insert an adjustment layer on a video track above the pictures: clip {kind: "adjustment", duration, region: {effect: "zoom", box}}; it ramps in over region.in frames and back out over region.out (0 holds it to the end), shaped by region.ease (ease-in-out by default; linear, ease, ease-in, ease-out, expo-in, expo-out). To zoom only one clip, setClip {clipId, region: {effect: "zoom", box}}. A zoom\'s box keeps the frame\'s shape around the box you give and magnifies 1/width, up to 10x. Blur (area inside or outside) and highlight (dim and optional blur outside the box, with radius and feather) go on an adjustment layer. setClip.region changes only the fields it names, and null removes it. Check the result with timeline_view at the ramp\'s end. ' +
        "Cutting a clip that the page's styles or tweens name by ID gives the second piece its own copies of them, so both pieces play as before; when Cutroom can't be sure of that, it refuses and says why. Moving a clip moves the start times of the page's GSAP tweens on it too, when they are plain numbers in a script without labels, loops or functions; otherwise its animation stays behind. The reply never says so; afterwards the server may send a notifications/message warning from logger cutroom.animation with event animation-left-behind, projectId, the originating requestId, revision, composition and the clips' ids and labels. Detection is best-effort. Put bespoke animation in clip-local sub-composition files, which follow their host clips.",
      inputSchema: CommandBatchSchema.extend({
        projectId: input.projectId,
        replyFormat: TimelineReplyFormatSchema.default("auto").describe(
          "auto (default) keeps the reply small, with a summary if needed; compact returns the entire compact delta; legacy returns the entire original delta",
        ),
        fullTimeline: z
          .boolean()
          .default(false)
          .describe("Also return the whole timeline after the edit"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (
      { projectId, fullTimeline, replyFormat, ...batch },
      { requestId },
    ) => {
      const backgrounds = batch.commands.flatMap((command) =>
        command.type === "setClip" && command.background !== undefined
          ? [command.clipId]
          : [],
      );
      const reply = new URLSearchParams({
        reply: replyFormat,
        ...(fullTimeline && { fullTimeline: "1" }),
      });
      const result = await request(
        `/projects/${id(projectId)}/commands?${reply}`,
        "POST",
        batch,
        {
          followup: (data) =>
            notifyAnimation({
              event: "animation-left-behind",
              requestId,
              projectId,
              ...data,
            }),
        },
      );
      if (result.isError || !backgrounds.length) return result;
      // The edit has landed; the matte jobs run after it, without an editor open.
      // Remove on a clip whose matte failed runs it again.
      await syncMattes(
        projectId,
        batch.composition,
        batch.commands.flatMap((command) =>
          command.type === "setClip" && command.background?.mode === "remove"
            ? [command.clipId]
            : [],
        ),
      );
      const states = await readBackgrounds(projectId, batch.composition);
      const background = Object.fromEntries(
        backgrounds.flatMap((clipId) => {
          const state = states?.get(clipId);
          return state ? [[clipId, state]] : [];
        }),
      );
      const structured = z
        .object({ result: z.looseObject({}) })
        .safeParse(result.structuredContent);
      return {
        ...result,
        content: [
          ...result.content,
          {
            type: "text",
            text: `Background: ${JSON.stringify(background)}. Poll matte_status for progress.`,
          },
        ],
        ...(structured.success && {
          structuredContent: {
            ...structured.data,
            result: { ...structured.data.result, background },
          },
        }),
      };
    },
  );
  /** Applies mix commands as one undo step, reporting what was measured beside the changes. */
  const commit = (
    projectId: string,
    before: TimelineView,
    label: string,
    commands: CommandInput[],
    measured: Measure,
    noteId?: string,
  ) =>
    request(
      `/projects/${id(projectId)}/commands`,
      "POST",
      {
        composition: before.composition,
        expectedRevision: before.revision,
        label,
        commands,
        noteId,
      },
      {
        reply: (result) => ({
          measured: boundedMeasure(measured),
          ...agentEditReply(
            before,
            TimelineViewSchema.parse(result),
            "auto",
            false,
            false,
          ),
        }),
      },
    );
  /** Measures what a mix edit needs where the media is, then commits it. */
  const applyPlan = async (
    projectId: string,
    composition: string,
    kind: "duck" | "carve" | "loudness",
    body: object,
  ) => {
    const before = await readView(projectId, composition);
    if (!before.ok) return before.failure;
    const planned = await fetchLocal(
      `/api/cutroom/projects/${id(projectId)}/audio/${kind}?composition=${id(composition)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!planned.ok) return failedResponse(planned);
    const {
      label,
      commands,
      revision: _,
      ...measured
    } = MeasureSchema.extend({
      label: z.string(),
      commands: z.array(CommandSchema),
    }).parse(await planned.json());
    return commit(projectId, before.view, label, commands, measured);
  };
  registerVersionTools(server, readView, request);
  const edits = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  };
  server.registerTool(
    "timeline_add_transitions",
    {
      description:
        "Add default centred transitions to every cut between two selected clips on the same unlocked track, as one undo step: one second on picture, a 2-frame crossfade on sound. Sound gets no crossfade where the incoming clip continues the outgoing clip's source at the same speed, and a selected sound clip whose start or end touches nothing on its track fades in or out over 3 frames unless it already fades there. A cut where either clip already has a transition or a fade keeps it and gets no new transition. Scope both includes the selected clips' linked partners. The reply counts picture and sound cuts separately and reports how many transitions were added, skipped for lack of handles, or shortened to fit, how many cuts were kept, and how many fades in and out were added. If nothing fits, the timeline is left unchanged.",
      inputSchema: {
        ...input,
        clipIds: z.array(z.string().min(1)).min(2),
        scope: z.enum(["both", "video", "audio"]).default("both"),
        fades: z
          .object({
            in: z.number().int().min(0),
            cross: z.number().int().min(0),
            out: z.number().int().min(0),
          })
          .optional()
          .describe(
            "Sound fade lengths in frames: fade in at an open start, crossfade centred on a cut, fade out at an open end. 0 turns a part off. Defaults to 3, 2 and 3.",
          ),
        expectedRevision: CommandBatchSchema.shape.expectedRevision,
        noteId: CommandBatchSchema.shape.noteId,
      },
      annotations: edits,
    },
    async ({
      projectId,
      composition,
      clipIds,
      scope,
      fades,
      expectedRevision,
      noteId,
    }) => {
      const before = await readView(projectId, composition);
      if (!before.ok) return before.failure;
      if (before.view.revision !== expectedRevision)
        return failed(
          409,
          "Timeline changed. Read it again before adding transitions.",
        );
      const ids = new Set(before.view.timeline.clips.map(({ id }) => id));
      const missing = clipIds.find((id) => !ids.has(id));
      if (missing) return failed(404, `No clip has id ${missing}.`);
      const { cuts, edgeFades, kept, skipped, shortened, fadesIn, fadesOut } =
        planBatchTransitions(
          before.view.timeline,
          new Set(clipIds),
          scope,
          fades,
        );
      const measured = {
        added: cuts.length,
        kept,
        skipped,
        shortened,
        fadesIn,
        fadesOut,
      };
      if (!cuts.length && !edgeFades.length) {
        const reply = { measured, revision: before.view.revision };
        return {
          content: [{ type: "text", text: JSON.stringify(reply) }],
          structuredContent: { result: reply },
        };
      }
      return commit(
        projectId,
        before.view,
        scope === "audio" ? "Batch fades" : "Add transitions",
        [{ type: "setTransitions", cuts, fades: edgeFades }],
        measured,
        noteId,
      );
    },
  );
  server.registerTool(
    "timeline_sync",
    {
      description:
        "Sync camera and screen recordings of one take by their sound, as one undo step \"Sync by sound\". Name clips of two or more files; their linked partners come too. Each file must be uncut and at normal speed. Every other file slides so the same moment plays together (whole frames by moving, the rest in its source in), the camera's pictures go on the upper of the two picture tracks when those hold nothing else, every file is linked into one group per piece, cut where a file starts or ends, and setSource records each file's take offset and its role (camera, the rest screen) where unset. A file's pieces start on the Camera scene when it first becomes the camera or the screen (see setScene). From then on linked edits keep the angles together and a slipped angle shows its frame offset. Reply: measured.synced lists each other file's offset in seconds and frames after the camera (negative is before), confidence (how many times the match beats any other) and drift over the last 60 s in seconds; measured.notice says it in one line. Refused with \"Could not match the sound of A and B\" when no match stands out.",
      inputSchema: {
        ...input,
        ...SyncRequestSchema.shape,
        expectedRevision: CommandBatchSchema.shape.expectedRevision,
        noteId: CommandBatchSchema.shape.noteId,
      },
      annotations: edits,
    },
    async ({ projectId, composition, expectedRevision, noteId, ...sync }) => {
      const before = await readView(projectId, composition);
      if (!before.ok) return before.failure;
      if (before.view.revision !== expectedRevision)
        return failed(409, "Timeline changed. Read it again before syncing.");
      const planned = await fetchLocal(
        `/api/cutroom/projects/${id(projectId)}/audio/sync?composition=${id(composition)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(sync),
        },
      );
      if (!planned.ok) return failedResponse(planned);
      const {
        label,
        commands,
        revision: _,
        ...measured
      } = z
        .looseObject({ label: z.string(), commands: z.array(CommandSchema) })
        .parse(await planned.json());
      return commit(projectId, before.view, label, commands, measured, noteId);
    },
  );
  server.registerTool(
    "audio_duck",
    {
      description:
        "Duck a clip, such as a music bed, under the voice: its volume comes down by depth dB while any voice speaks, over attack seconds before speech and back over release seconds after, staying down through pauses too short to come back up in. Speech is found in what each voice clip plays. The result is the bed's volume points (timeline_read automation.volume), multiplied into any it had, as one undo step; the owner can drag them. Reply: measured.voices (the clips listened to, or voiceCount when there are many), measured.speech (spans found), and the edit's changes. Run it again after moving the voice, or undo it first, since it multiplies into the points that are there.",
      inputSchema: { ...input, ...DuckRequestSchema.shape },
      annotations: edits,
    },
    ({ projectId, composition, ...duck }) =>
      applyPlan(projectId, composition, "duck", duck),
  );
  server.registerTool(
    "audio_carve",
    {
      description:
        "Carve a clip, such as a music bed, under the voice: cut the bed only in the frequency bands the voices speak in, so it keeps its low end and air instead of dropping whole. The bands are measured from what each voice clip plays and written as peaking effects on the bed (timeline_read fx entries marked carve), replacing any an earlier carve wrote, with the settings in HyperFrames' data-fx-carve. They are static, so they hold when the voice moves. One undo step. Reply: measured.voices (the clips listened to, or voiceCount when there are many), measured.bands (each cut's freq, gainDb and q), and the edit's changes.",
      inputSchema: { ...input, ...CarveRequestSchema.shape },
      annotations: edits,
    },
    ({ projectId, composition, ...carve }) =>
      applyPlan(projectId, composition, "carve", carve),
  );
  server.registerTool(
    "audio_loudness",
    {
      description:
        "Measure loudness with an EBU R128 meter (FFmpeg ebur128). With clipIds, set clip gains from source levels in one undo step, up to +12 dB. By default, normalize each clip to target LUFS (default -16); measured.clips gives each clip's measured LUFS, true peak, and the level it reaches. With mode 'even', halve loudness differences instead and hold sample peaks at or below -2 dBFS. Short clips follow the nearest measurable clip on their track. measured.clips includes gainDb and linear volume; measured.spread gives the standard deviation of clip LUFS before and after. For many clips, measured gives clipCount and the min and max of measured, reaches and volume instead of clips. With jobId, measure a finished export's file and change nothing: lufs (integrated) and truePeak (dBTP). To deliver a mix at a loudness, pass loudness to export_start. With neither, measure the timeline's mix without changing anything: an audio-only render of its sound, cached by everything that affects it, returns integrated lufs, range (LRA, LU) and truePeak (dBTP) after Main, the three loudest and three quietest 3-second stretches above -50 LUFS as frames {start, end, lufs}, and stems dialogue, music and effects measured before Main, each with lufs, sample peak (dBFS) and the tracks in it. A track's role picks its stem; without one, voice and picture sound is dialogue and other sound music. truePeak is measured before the AAC export peak guard at -1 dBTP. Cutroom caches the sound before the bus faders; after a bus fader or Main change, it reuses that sound and measures the new mix. Scans run in the background and can take longer during playback or export.",
      inputSchema: {
        ...input,
        mode: LoudnessRequestSchema.shape.mode,
        target: LoudnessRequestSchema.shape.target,
        clipIds: LoudnessRequestSchema.shape.clipIds.optional(),
        jobId: z
          .string()
          .min(1)
          .optional()
          .describe("A finished export whose file to measure"),
      },
      annotations: edits,
    },
    async ({ projectId, composition, mode, target, clipIds, jobId }) => {
      if (clipIds && !jobId)
        return applyPlan(projectId, composition, "loudness", {
          clipIds,
          mode,
          target,
        });
      if (clipIds && jobId)
        return failed(
          400,
          "Pass clipIds for clips, jobId for an export, or neither to measure the timeline's mix.",
        );
      // A cold scan of a long timeline outlasts one request, which answers 202 while it runs.
      while (!jobId) {
        const scan = await fetchLocal(
          `/api/projects/${id(projectId)}/loudness?composition=${id(composition)}`,
        );
        if (!scan.ok) return failedResponse(scan);
        if (scan.status === 200)
          return {
            content: [
              { type: "text", text: JSON.stringify(await scan.json()) },
            ],
          };
        await scan.body?.cancel();
      }
      const measuring = await fetchLocal(`/api/render/${id(jobId)}/loudness`);
      if (!measuring.ok) return failedResponse(measuring);
      return {
        content: [
          { type: "text", text: JSON.stringify(await measuring.json()) },
        ],
      };
    },
  );
  server.registerTool(
    "timeline_destinations",
    {
      description:
        "Read or set destination tracks and enable flags for Insert (F9), Overwrite (F10) and Media menu placements. video/audio are track indexes; videoEnabled/audioEnabled default true. False skips that incoming kind and remembers its track. The editor follows at once; these are view preferences outside undo history. For timeline_edit placement, respect the flags: video with audio off needs clip.muted=true and no linkedAudio; video off with audio on needs an audio clip using the same source and range. Skip placement when neither source kind is enabled.",
      inputSchema: {
        ...input,
        ...TimelineDestinationsSchema.shape,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ projectId, composition, ...chosen }) => {
      const path = `/projects/${id(projectId)}/timeline-destinations?composition=${id(composition)}`;
      return !Object.keys(chosen).length
        ? request(path)
        : request(path, "PUT", chosen);
    },
  );
  server.registerTool(
    "timeline_copy",
    {
      description:
        "Copy selected clips and linked partners into a project-scoped in-app clipboard snapshot. No history write. Pass its id as clipboardId to a timeline_edit paste command. The snapshot survives cuts and timeline switches until this server restarts. Source-restricted clips refuse the whole copy.",
      inputSchema: CopyClipsSchema.extend({ projectId: input.projectId }),
      annotations: readOnly,
    },
    ({ projectId, ...copy }) =>
      request(`/projects/${id(projectId)}/timeline/copy`, "POST", copy),
  );
  server.registerTool(
    "timeline_view",
    {
      description: `Render timeline frames as JPEG images, each followed by its frame number and time. Pass frame for one, or frames for up to ${MAX_VIEW_FRAMES} in one call. width scales each image down, keeping its aspect ratio; omit it for the composition's full size. A few hundred pixels is enough to check layout and timing. Captures use saved source pictures and work while editing proxies are still being made. A clip whose file is missing draws nothing, and a line after the frame names its track and file. A clip with its background removed shows the cutout an export draws; until its matte is ready it shows the original picture, and a line after the frame says so. Composition script and load failures, and a visible video that cannot be decoded, return an error naming the file instead of a misleading frame. levels adds a JSON line after each frame number with the full frame's red, green and blue levels, what the RGB parade shows: {levels: {red: {p1, p50, p99, mean}, green, blue}}, 0 to 255.`,
      inputSchema: {
        ...input,
        frame: z.number().int().nonnegative().optional(),
        frames: z
          .array(z.number().int().nonnegative())
          .min(1)
          .max(MAX_VIEW_FRAMES)
          .optional()
          .describe("Several frames to render, in order"),
        width: z
          .number()
          .int()
          .min(64)
          .max(3840)
          .optional()
          .describe("Image width in pixels; never larger than the composition"),
        levels: z
          .boolean()
          .default(false)
          .describe(
            "Add each frame's red, green and blue 1st, 50th and 99th percentiles and means, 0 to 255",
          ),
      },
      // The thumbnail route captures in the capability-scoped, opaque renderer.
      annotations: readOnly,
    },
    async (
      { projectId, composition, frame, frames, width, levels },
      extra,
    ): Promise<CallToolResult> => {
      const wanted =
        frame === undefined ? frames : frames ? undefined : [frame];
      if (!wanted)
        return {
          content: [{ type: "text", text: "Pass either frame or frames." }],
          isError: true,
        };
      const read = await readView(projectId, composition, extra.signal);
      if (!read.ok) return read.failure;
      const { timeline } = read.view;
      const content: CallToolResult["content"] = [];
      const removed = timeline.clips.filter(
        (clip) => clip.enabled && clip.background,
      );
      // One at a time: captures share one renderer queue, and the first failure answers.
      for (const at of wanted) {
        // Full precision: the renderer floors seek times onto frames.
        const seconds = frameTime(at, timeline.fps);
        const cutouts = removed.filter((clip) => {
          const { start, end } = elementBounds(clip);
          return start <= at && at < end;
        });
        // Read before the capture, so a matte finished meanwhile is never left unsaid.
        const backgrounds = cutouts.length
          ? await readBackgrounds(projectId, composition)
          : undefined;
        const image = await fetchLocal(
          `/api/projects/${id(projectId)}/thumbnail/${composition.split("/").map(id).join("/")}?t=${seconds}&format=jpeg&output=source`,
          { signal: extra.signal },
        );
        if (!image.ok) return failedResponse(image);
        const offline = await fetchLocal(
          `/api/cutroom/projects/${id(projectId)}/timeline/offline?composition=${id(composition)}&frame=${at}`,
          { signal: extra.signal },
        );
        if (!offline.ok) return failedResponse(offline);
        const missing = OfflinePicturesSchema.parse(await offline.json());
        const jpeg = new Uint8Array(await image.arrayBuffer());
        content.push(
          {
            type: "image",
            data: Buffer.from(
              width ? await scaleJpeg(jpeg, width, extra.signal) : jpeg,
            ).toString("base64"),
            mimeType: "image/jpeg",
          },
          { type: "text", text: `Frame ${at} (${seconds.toFixed(3)}s)` },
          ...(levels
            ? [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    levels: await readLevels(jpeg, extra.signal),
                  }),
                },
              ]
            : []),
          ...missing.map(({ track, path, web }) => ({
            type: "text" as const,
            text: web
              ? `Not downloaded on ${track}: ${path} is on the web and draws nothing in this frame. Get it with web_media_download.`
              : `Media offline on ${track}: ${path} is missing and draws nothing in this frame.`,
          })),
          ...cutouts.flatMap((clip) => {
            const background = backgrounds?.get(clip.id);
            if (background?.state === "ready") return [];
            const wait = background && cutoutWait(background);
            return {
              type: "text" as const,
              text: `Background still shown on ${trackLabel(timeline, clip.track)}: ${clip.src} is not cut out in this frame. ${
                wait
                  ? `Not ready: ${wait}. Poll matte_status until ${clip.id} is ready, then view the frame again.`
                  : (background?.error ?? "See matte_status.")
              }`,
            };
          }),
        );
      }
      return { content };
    },
  );
}
