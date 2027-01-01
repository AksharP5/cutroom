import type { FileMutationInput } from "@hyperframes/studio-server";
import type { Transcript } from "../../shared/project";
import { AttachmentSchema } from "../../shared/transcriptInput";
import {
  importWords,
  existingScript,
  preparedScript,
  transcriptMedia,
} from "../transcript/import";
import { ProjectFormatSchema } from "../../shared/projectFormat";
import { planFormat } from "./format";
import { refit } from "../../shared/timeline/fitFrame";
import { extname } from "node:path";
import { stat } from "node:fs/promises";
import {
  SourceMarksSaveSchema,
  TimelinePlaceSchema,
  TimelineViewSettingsSchema,
} from "../../shared/timeline/view";
import type { TimelineViewSettings } from "../../shared/timeline/view";
import {
  ChangeDetailsInputSchema,
  ledgerChanges,
  pendingPasses,
} from "../../shared/timeline/reviewChanges";
import type {
  InspectorChange,
  ReviewChanges,
} from "../../shared/timeline/reviewChanges";
import type { ClipSourcesSchema } from "../../shared/code";
import {
  clipVisible,
  destinationTracks,
  shownTracks,
  trackMix,
} from "../../shared/timeline/tracks";
import { projectViews } from "../projects/view";
import { revalidatedJson } from "../revalidate";
import { projectMutationGuard } from "../projects/authorization";
import { AGENT_HEADER, passHoldingStatuses } from "../../shared/review";
import type { ReviewService } from "../projects/review";
import type { Movement } from "../projects/reviewLedger";
import { z } from "zod";
import { Hono } from "hono";
import type { MediaService } from "../media/service";
import type { PlacementCheck } from "../hyperframes/placement";
import { appliedHint } from "../hyperframes/placement";
import { slowExportNotice } from "../hyperframes/browserFrames";
import { planPreviewPipeline } from "../hyperframes/pipelinePlan";
import {
  isPinnedGsap,
  previewTimingPolicy,
} from "../hyperframes/previewTimingPolicy";
import { streamSSE } from "hono/streaming";
import type { Context } from "hono";
import { fileContentVersion } from "@hyperframes/studio-server";
import { HttpError } from "../../shared/errors";
import { isTimelinePath } from "../../shared/sourcePaths";
import type { OfflinePictures, PreviewRevision } from "../../shared/preview";
import type { Annotation, Project, ProjectSummary } from "../../shared/project";
import {
  TimelineError,
  applyAll,
  animationOrigin,
  frameTime,
  canonicalSeconds,
  canonicalTimeline,
  clipEnd,
  ripplePosition,
  toSeconds,
  copyClips,
  trackLabel,
} from "../../shared/timeline/apply";
import type { ClipOrigin, Ripple } from "../../shared/timeline/apply";
import { durationLabel } from "../../shared/timeline/timecode";
import { resolveClip } from "../../shared/timeline/clipTiming";
import {
  decimalFraction,
  secondsAtSource,
  sourceAt,
  sourceSeconds,
} from "../../shared/timeline/piece";
import { placeScenes } from "../../shared/timeline/scene";
import {
  AnimationFeedbackSchema,
  EDIT_HISTORY_HEADER,
  GROUPED_EDIT_HEADER,
  EDIT_SUMMARY_HEADER,
  TAB_ORIGIN_HEADER,
  TIMELINE_SAVE_ECHO_HEADER,
  TabOriginSchema,
  CommandBatchSchema,
  CommandSchema,
  MAX_BATCH_COMMANDS,
  CLIPBOARD_HISTORY,
  CLIPBOARD_PROJECTS,
  CopyClipsSchema,
  emptyTimelineSettings,
  isAudioKind,
} from "../../shared/timeline/schema";
import type {
  Clip,
  Command,
  CommandInput,
  RippleCut,
  Timeline,
  TimelineView,
  Track,
} from "../../shared/timeline/schema";
import { cutMarks } from "../transcript/cuts";
import { cutWordsOf, playedTranscript } from "../transcript/played";
import { recordClipIds, usedClipIds } from "../projects/ids";
import { historyWho, parseInput } from "../projects/routes";
import { sceneElements, sceneFacts } from "../projects/sceneSources";
import { isMissing, readSource } from "../projects/store";
import {
  STILL_SECONDS,
  isFreezeExport,
  stillMediaExtensions,
  localMediaPath,
  mediaName,
  sourceUrl,
} from "../../shared/media";
import { pictureRevision } from "../media/cacheKeys";
import {
  editLabel,
  joinEditLabels,
  ridesAlong,
  rippleCutSuffix,
  rippleGapSuffix,
  agentLabelSuffix,
} from "../../shared/timeline/labels";
import {
  canonicalAssetPath,
  canonicalProjectPath,
  projectPath,
  projectWritePath,
  rootHtmlFiles,
} from "../projects/path";
import { checkFillImage } from "../projects/media";
import type { ProjectStore } from "../projects/store";
import {
  compositionScope,
  rebaseClipboard,
  declareTrackLayer,
  parseComposition,
  compositionSize,
  drawsOutsideClips,
  patchComposition,
  refreshGeneratedStyles,
  authoredAudioGroupContent,
  timelineContent,
  timelineReadbackMatches,
  settingsOf,
  sourceVariables,
} from "./composition";
import type { HostedComposition, ParsedComposition } from "./composition";
import type { HistoryWho } from "../history/historyLog";
import { joinSourceCheck, rejoinSourceCheck } from "./joinSource";
import { animationFeedback } from "./animationFeedback";
import { moveAnimation } from "./moveAnimation";
import { hasRamp } from "../../shared/timeline/speed";
import {
  mediaFacts,
  measureMediaFile,
  missingMediaPaths,
  picturesAt,
  undrawnClipFiles,
} from "./media";
import { readTimeline, revisionOf } from "./read";
import { prepareFrozenFrames, saveFrozenFrames } from "./freeze";
import { freezeCompanion } from "../projects/freezeAssets";
import { versionFiles } from "./versions";
import {
  isCompositionFile,
  mediaVersions,
  versionMedia,
} from "../../shared/timeline/versions";
import {
  CarveRequestSchema,
  DuckRequestSchema,
  LoudnessRequestSchema,
} from "../../shared/timeline/audioRequests";
import { carvePlan, duckPlan, loudnessPlan } from "./audio";
import { undeclaredFontReason } from "./titles";
import {
  GradeLutSaveSchema,
  GradeMatchSchema,
  needsGradeCapture,
} from "../../shared/timeline/grade";
import { matchGrade } from "../grade/match";
import { addLut, bakeGrade, readCube } from "../grade/luts";
import {
  followEdit,
  generatedCaptionIds,
  cameraNotices,
  placedCaptions,
  resizeHosts,
} from "../captions/project";
import { formatTimecode } from "../../shared/timeline/timecode";
import { coveredCaptions } from "../captions/covered";
import { linkedBoxes } from "../hyperframes/linkedFootage";
import { titleNotices } from "./titleNotice";
import {
  TimelineReplyFormatSchema,
  TimelineReadSchema,
  readTimelineReply,
  agentEditReply,
} from "../mcp/timelineReply";

const refused = (c: Context, error: unknown) => {
  if (!(error instanceof TimelineError)) throw error;
  return c.json(
    {
      error: error.message,
      code: error.code,
      reason: error.reason,
      command: error.command,
      clipIds: error.clipIds,
    },
    422,
  );
};

function moveNotes(
  notes: Annotation[],
  composition: string,
  before: Timeline,
  after: Timeline,
  ripples: Ripple[],
) {
  if (!ripples.length) return false;
  const { fps } = before;
  let notesMoved = false;
  const move = (seconds: number, end = false) => {
    const frame = (seconds * fps.num) / fps.den;
    const rounded = Math.round(frame);
    const original = Math.abs(frame - rounded) < 0.001 ? rounded : frame;
    const position = ripplePosition(original, ripples, end);
    return {
      time:
        position.frame === original && !position.removed
          ? seconds
          : toSeconds(position.frame, fps),
      removed: position.removed,
    };
  };
  for (const note of notes) {
    if (note.compositionPath !== composition) continue;
    const { time, endTime } = note.position ?? note;
    const start = move(time);
    let cutSource = note.position?.cutSource;
    let footageRemoved = start.removed
      ? (true as const)
      : note.position?.footageRemoved;
    if (start.removed && !note.position?.footageRemoved) {
      const mix = trackMix(before);
      const playing = before.clips.filter(
        (clip) =>
          clipVisible(clip, mix) &&
          clip.src &&
          !clip.loop &&
          (clip.kind === "video" || clip.kind === "audio") &&
          toSeconds(clip.start, fps) <= time &&
          time < toSeconds(clipEnd(clip), fps),
      );
      const clip =
        playing.find((clip) => clip.id === note.elementId) ??
        playing.findLast((clip) => clip.kind === "video") ??
        playing[0];
      if (clip?.src)
        cutSource = {
          src: clip.src,
          track: clip.track,
          time: sourceSeconds(
            sourceAt(resolveClip(clip, fps), decimalFraction(time)),
          ),
        };
    } else if (cutSource) {
      const left = move(time, true).time;
      if (left < start.time) {
        for (const clip of after.clips) {
          if (
            clip.src !== cutSource.src ||
            clip.track !== cutSource.track ||
            clip.loop ||
            !clip.enabled
          )
            continue;
          const restored = canonicalSeconds(
            secondsAtSource(resolveClip(clip, fps), cutSource.time),
          );
          if (
            restored < left ||
            restored >= start.time ||
            restored < toSeconds(clip.start, fps) ||
            restored >= toSeconds(clipEnd(clip), fps)
          )
            continue;
          start.time = restored;
          footageRemoved = undefined;
          cutSource = undefined;
          break;
        }
      }
    }
    const end =
      endTime === undefined
        ? undefined
        : Math.max(start.time, move(endTime, true).time);
    if (
      start.time === time &&
      end === endTime &&
      footageRemoved === note.position?.footageRemoved
    )
      continue;
    note.position = {
      time: start.time,
      endTime: end,
      footageRemoved,
      cutSource,
    };
    notesMoved = true;
  }
  return notesMoved;
}

/** The fields a split or trim rewrites on the piece it leaves; the rest stay the clip's own. */
const CUT_FIELDS = [
  "start",
  "duration",
  "mediaStart",
  "fadeIn",
  "fadeOut",
  "automation",
  "keyframes",
  "transitionIn",
  "transitionOut",
  "versions",
  "speedSpan",
  "startRef",
  "title",
] as const satisfies readonly (keyof Clip)[];

/**
 * Generic before/after diff for a command batch: identifies clips that only shifted in start time
 * (not named by any command, all other fields unchanged), clips a ripple only cut on a track
 * outside the edit's targets, and derives the post-edit cut frames.
 *
 * Only cut means no command named the clip, it sits on a cut track, and it either existed before
 * and changed only in what a cut rewrites, or is a piece split off such a clip. Clips the batch
 * inserted, pasted or froze never are.
 */
function rippleDiff(
  before: Timeline,
  after: Timeline,
  namedClipIds: ReadonlySet<string>,
  origins: ReadonlyMap<string, ClipOrigin>,
  cutTracks: ReadonlySet<number>,
  ripples: Ripple[],
  allRipples: Ripple[],
) {
  const afterById = new Map(after.clips.map((clip) => [clip.id, clip]));
  const beforeById = new Map(before.clips.map((clip) => [clip.id, clip]));
  const uncut = (clip: Clip) => {
    const rest: Partial<Clip> = { ...clip };
    for (const field of CUT_FIELDS) delete rest[field];
    return rest;
  };
  const onlyCut = (id: string): boolean => {
    const prev = beforeById.get(id);
    const next = afterById.get(id);
    return (
      !!prev &&
      !!next &&
      !namedClipIds.has(id) &&
      cutTracks.has(prev.track) &&
      next.track === prev.track &&
      Bun.deepEquals(uncut(prev), uncut(next))
    );
  };
  const cutClipIds = new Set(
    after.clips
      .filter(({ id, track }) => {
        if (!cutTracks.size || namedClipIds.has(id) || !cutTracks.has(track))
          return false;
        if (beforeById.has(id)) return onlyCut(id);
        const origin = origins.get(id);
        return !!origin && "copyOf" in origin && onlyCut(origin.copyOf);
      })
      .map(({ id }) => id),
  );
  /** A file's grade or role changes its clips' picture without changing the clips. */
  const sameSource = (src: string | null) =>
    src === null ||
    (Bun.deepEquals(before.sourceGrades?.[src], after.sourceGrades?.[src]) &&
      Bun.deepEquals(before.sources?.[src], after.sources?.[src]));
  const shiftedClips = new Map<string, number>();
  const unchangedClipIds = new Set<string>();
  const shiftedByDelta = new Map<number, number>();
  const removedByTrack = new Map<number, Array<{ from: number; to: number }>>();
  const movement: Movement = { ripples, splits: [], removed: [] };
  const parents = new Map<string, string>();
  for (const [id, origin] of origins) {
    if (!("copyOf" in origin)) continue;
    const parent = parents.get(origin.copyOf) ?? origin.copyOf;
    parents.set(id, parent);
    if (afterById.has(id) && beforeById.has(parent))
      movement.splits.push([parent, id]);
  }

  for (const prev of before.clips) {
    const next = afterById.get(prev.id);
    if (!next) {
      movement.removed.push(prev.id);
      const list = removedByTrack.get(prev.track) ?? [];
      list.push({ from: prev.start, to: prev.start + prev.duration });
      removedByTrack.set(prev.track, list);
      continue;
    }
    const delta = next.start - prev.start;
    // Track mixing writes a route on every clip with sound, which is not a change to the clip.
    if (
      (isAudioKind(prev.kind) || prev.hasAudio) &&
      !namedClipIds.has(prev.id) &&
      sameSource(prev.src) &&
      (prev === next || Bun.deepEquals(prev, next))
    )
      unchangedClipIds.add(prev.id);
    if (
      delta !== 0 &&
      !namedClipIds.has(prev.id) &&
      Bun.deepEquals({ ...prev, start: 0 }, { ...next, start: 0 })
    ) {
      shiftedClips.set(prev.id, delta);
      const earliest = shiftedByDelta.get(delta);
      if (earliest === undefined || next.start < earliest)
        shiftedByDelta.set(delta, next.start);
    }
  }

  const cutFrames = new Set<number>(shiftedByDelta.values());
  for (const spans of removedByTrack.values()) {
    spans.sort((a, b) => a.from - b.from || a.to - b.to);
    const merged: Array<{ from: number; to: number }> = [];
    for (const span of spans) {
      const last = merged.at(-1);
      if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
      else merged.push({ ...span });
    }
    for (const { from } of merged)
      cutFrames.add(ripplePosition(from, allRipples, true).frame);
  }

  return {
    shiftedClips,
    unchangedClipIds,
    cutClipIds,
    frames: [...cutFrames].sort((a, b) => a - b),
    movement:
      ripples.length || movement.splits.length || movement.removed.length
        ? movement
        : undefined,
  };
}

/** Who History names for the stylesheets Cutroom rewrites after an upgrade. */
const GENERATED_STYLES: HistoryWho = { kind: "outside", name: "Cutroom" };

// Each restored edge can carry one optional join, bounded together by the Script service.
const ScriptEditSchema = CommandBatchSchema.extend({
  commands: z
    .array(CommandSchema)
    .min(1)
    .max(2 * MAX_BATCH_COMMANDS),
});

const TimelineEditSchema = CommandBatchSchema.extend({
  transcript: AttachmentSchema.optional(),
});
type TimelineEdit = z.infer<typeof TimelineEditSchema>;

/** An agent's edit is answered with what it changed rather than the whole timeline. */
const AgentReplySchema = z.object({
  reply: TimelineReplyFormatSchema.optional(),
  fullTimeline: z.literal("1").optional(),
});

/** Clips a paste adds, as they were in the composition they were copied from. */
export interface CopiedClips {
  composition: string;
  clipIds: readonly string[];
  parsed: ParsedComposition;
}

export function createTimelineRoutes(
  store: ProjectStore,
  reviews: ReviewService,
  checkPlacement?: PlacementCheck,
  media?: Pick<MediaService, "request">,
) {
  const listeners = new Map<
    string,
    Set<(feedback: z.infer<typeof AnimationFeedbackSchema>) => void>
  >();
  const clipboards = new Map<string, CopiedClips & { projectId: string }>();
  const views = projectViews;
  const read = async (project: Project, composition: string) => {
    const [source, document] = await Promise.all([
      readSource(project, composition),
      store.document(project),
    ]);
    const settings = document.timelines[composition] ?? emptyTimelineSettings();
    const { scope, facts, scenes, parsed } = await readTimeline(
      project,
      composition,
      source.content,
      settings,
    );
    return {
      source,
      document,
      scope,
      ...facts,
      facts,
      scenes,
      parsed,
      revision: revisionOf(project, composition, source.version, settings),
    };
  };

  /**
   * Reads a composition, first rewriting the generated stylesheets an earlier build saved in it,
   * so the preview, the footage pipeline and the export draw them as this build does from the
   * first read. Cutroom makes the change, not the person: History shows it from outside, which
   * Undo never steps back to. If the write fails the file stays as it was, and the next edit
   * rewrites the sheets anyway.
   */
  /** Footage above the pipeline's size limit draws from its editing proxy once that is made. */
  const largeFootage = async (
    project: Project,
    composition: string,
    refusals: ReadonlyMap<string, string>,
  ) => {
    const left = new Map(refusals);
    const preparing: string[] = [];
    await Promise.all(
      [...refusals.keys()].map(async (src) => {
        const path = localMediaPath(composition, src);
        if (path === null || !media) return;
        const proxy = await media
          .request(project, path, "proxy")
          .catch((error: unknown) => {
            if (!(error instanceof HttpError))
              console.warn("Could not make an editing proxy:", error);
            return null;
          });
        if (proxy?.artifact) left.delete(src);
        else if (proxy && proxy.state.status !== "failed") preparing.push(path);
      }),
    );
    return { refusals: left, preparing };
  };
  const readCurrent = async (project: Project, composition: string) => {
    const current = await read(project, composition);
    if (refreshGeneratedStyles(current.parsed) === null) return current;
    try {
      await store.mutate(
        project,
        "Updated generated styles",
        async () => {
          const { source, parsed } = await read(project, composition);
          const html = refreshGeneratedStyles(parsed);
          if (html !== null)
            store.writeFiles(project, [
              {
                sourceFile: composition,
                absPath: await projectWritePath(project, composition),
                before: source.content,
                after: html,
                expectedVersion: source.version,
              },
            ]);
        },
        GENERATED_STYLES,
      );
    } catch (error) {
      console.warn(
        `Cutroom could not update the generated styles in ${composition}:`,
        error instanceof Error ? error.message : String(error),
      );
      return current;
    }
    return read(project, composition);
  };

  /** A composition file of the project, or null when `path` names none. */
  const readComposition = async (project: Project, path: string) => {
    const source = await readSource(project, path).catch((error: unknown) => {
      if (
        isMissing(error) ||
        (error instanceof HttpError && error.status < 500)
      )
        return null;
      throw error;
    });
    if (!source) return null;
    try {
      return parseComposition(source.content, emptyTimelineSettings(), {
        scope: compositionScope(path),
      });
    } catch (error) {
      if (error instanceof TimelineError) return null;
      throw error;
    }
  };
  /** Whether `path`, through the scenes it hosts, plays `target`. */
  const plays = async (
    project: Project,
    path: string,
    target: string,
    seen = new Set<string>(),
  ): Promise<boolean> => {
    if (path === target) return true;
    if (seen.has(path)) return false;
    seen.add(path);
    const parsed = await readComposition(project, path);
    for (const clip of parsed?.timeline.clips ?? []) {
      if (clip.kind !== "composition" || !clip.src) continue;
      // A hand-written scene may name its child from the project's root.
      for (const from of [path, "index.html"]) {
        const hosted = localMediaPath(from, clip.src);
        if (hosted && (await plays(project, hosted, target, seen))) return true;
      }
    }
    return false;
  };
  /**
   * The compositions a batch places as scenes, each another composition file of the project
   * that does not, through its own scenes, play the one being edited.
   */
  const hostedCompositions = async (
    project: Project,
    composition: string,
    sources: readonly string[],
  ) => {
    const hosted = new Map<string, HostedComposition & { seconds: number }>();
    for (const src of new Set(sources)) {
      const path = localMediaPath(composition, src);
      const parsed =
        path === null || path.startsWith("../")
          ? null
          : await readComposition(project, path);
      if (!path || !parsed)
        throw new TimelineError(
          "not_found",
          `"${src}" is not a composition file in this project.`,
        );
      if (await plays(project, path, composition))
        throw new TimelineError(
          "unsupported",
          `"${src}" plays ${composition}, so placing it there would play itself.`,
        );
      const { attrs } = parsed.root;
      hosted.set(src, {
        id: attrs["data-composition-id"]!,
        width: attrs["data-width"] ?? null,
        height: attrs["data-height"] ?? null,
        seconds: toSeconds(parsed.timeline.duration, parsed.timeline.fps),
      });
    }
    return hosted;
  };

  /** The other timelines that play a composition, with their clips of it at its new size. */
  const resizePlaced = async (
    project: Project,
    composition: string,
    from: { width: number; height: number },
    to: { width: number; height: number },
  ) => {
    const files: FileMutationInput[] = [];
    for (const path of await rootHtmlFiles(project)) {
      if (path === composition) continue;
      const { content } = await readSource(project, path);
      if (!content.includes("data-composition-src")) continue;
      const host = await read(project, path).catch((error: unknown) => {
        // A page Cutroom can't read as a timeline is left as its author wrote it.
        if (error instanceof TimelineError) return null;
        throw error;
      });
      if (!host) continue;
      const frame = compositionSize(host.parsed.root);
      const resized = new Set(
        host.parsed.timeline.clips.flatMap(({ id, kind, src }) => {
          const attrs = host.parsed.elements.get(id)?.attrs;
          return kind === "composition" &&
            src !== null &&
            localMediaPath(path, src) === composition &&
            Number(attrs?.["data-width"]) === from.width &&
            Number(attrs?.["data-height"]) === from.height
            ? [id]
            : [];
        }),
      );
      if (!resized.size) continue;
      files.push({
        sourceFile: path,
        absPath: await projectWritePath(project, path),
        before: host.source.content,
        after: resizeHosts(
          patchComposition(
            host.parsed,
            {
              ...host.parsed.timeline,
              clips: host.parsed.timeline.clips.map((clip) =>
                resized.has(clip.id)
                  ? refit(clip, { size: from, frame }, { size: to, frame })
                  : clip,
              ),
            },
            new Map(),
          ),
          resized,
          to,
        ),
        expectedVersion: host.source.version,
      });
    }
    return files;
  };

  const prepareEdit = async (
    project: Project,
    batch: TimelineEdit,
    agent: boolean,
    origin?: string,
    /** The composition as the caller read it in the same window. */
    known?: Awaited<ReturnType<typeof read>>,
    rippleTakes?: ReadonlySet<string>,
    /** Copies the batch pastes, by clipboard id, that only this edit can use. */
    copies?: ReadonlyMap<string, CopiedClips>,
  ) => {
    const { composition } = batch;
    const current = known ?? (await read(project, composition));
    const revisionMismatch =
      "The timeline changed or the revision belongs to another timeline. Check the project and composition, then read it again.";
    if (current.revision !== batch.expectedRevision)
      throw new HttpError(409, revisionMismatch);
    const format = batch.commands.find(
      (command) => command.type === "setFormat",
    );
    if (format && !isTimelinePath(composition))
      throw new TimelineError(
        "unsupported",
        "Change the format of a timeline. A scene takes it from the timeline it plays in.",
      );
    if (
      !isTimelinePath(composition) &&
      batch.commands.some(({ type }) => type === "setMotionBlur")
    )
      throw new TimelineError(
        "unsupported",
        "Set motion blur on a timeline. A scene takes it from the timeline it plays in.",
      );
    if (format && batch.commands.length !== 1)
      throw new TimelineError(
        "unsupported",
        "Change format in its own command. Read the new frame grid before making more edits.",
      );
    if (format?.matchSourceVersion) {
      const video = current.parsed.timeline.clips.find(
        (clip) => clip.kind === "video",
      );
      const path =
        video?.src &&
        current.sizes.has(video.src) &&
        localMediaPath(composition, video.src);
      if (
        !path ||
        pictureRevision(
          path,
          await stat(await projectPath(project, path), { bigint: true }),
        ) !== format.matchSourceVersion
      )
        throw new TimelineError(
          "not_found",
          "The video to match changed or is no longer available.",
        );
    }
    const plan =
      format &&
      planFormat(
        current.parsed,
        current.document.timelines[composition] ?? emptyTimelineSettings(),
        current.lengths,
        format,
      );
    const versionSources = await versionFiles(
      project,
      composition,
      current.parsed.timeline,
      batch.commands,
    );
    const hosted = await hostedCompositions(project, composition, [
      ...batch.commands.flatMap((command) =>
        command.type === "insert" && command.clip.kind === "composition"
          ? [command.clip.src]
          : [],
      ),
      ...versionSources.filter(isCompositionFile),
    ]);
    // A font no rule declares would fall back to a system face that export may not share.
    const fonts = new Set(
      batch.commands.flatMap((command) => {
        const fonts =
          command.type === "setClip"
            ? [command.title?.font, command.style?.fontFamily]
            : command.type === "insert" && command.clip.kind === "title"
              ? [command.clip.title.font]
              : [];
        return fonts.filter((font) => typeof font === "string");
      }),
    );
    if (fonts.size) {
      const declared = current.parsed.fonts;
      const missing = [...fonts].find((font) => !declared.has(font));
      if (missing !== undefined)
        throw new TimelineError(
          "unsupported",
          undeclaredFontReason(missing, declared),
        );
    }
    for (const command of batch.commands)
      if (command.type === "setClip")
        await checkFillImage(project, composition, command.style?.fill);
    const notices = new Set<string>();
    const skippedClips = new Map<
      string,
      NonNullable<TimelineView["skippedClips"]>[number]
    >();
    const snapshots = new Map<string, ParsedComposition>();
    for (const command of batch.commands) {
      if (command.type !== "paste" || snapshots.has(command.clipboardId))
        continue;
      const copied = clipboards.get(command.clipboardId);
      const snapshot =
        copies?.get(command.clipboardId) ??
        (copied?.projectId === project.id ? copied : undefined);
      if (!snapshot)
        throw new TimelineError(
          "not_found",
          "The clip clipboard is unavailable in this project. Copy the clips again.",
        );
      if (
        !Bun.deepEquals(
          snapshot.parsed.timeline.fps,
          current.parsed.timeline.fps,
        )
      )
        throw new TimelineError(
          "unsupported",
          "Paste requires timelines with the same frame rate.",
        );
      const rebased = rebaseClipboard(
        snapshot.parsed,
        snapshot.composition,
        composition,
      );
      const selected = new Set(snapshot.clipIds);
      snapshots.set(command.clipboardId, {
        ...rebased,
        timeline: {
          ...rebased.timeline,
          clips: rebased.timeline.clips.filter((clip) => selected.has(clip.id)),
        },
      });
    }
    const inserted = batch.commands.flatMap((command) =>
      command.type === "insert" &&
      command.clip.kind !== "title" &&
      command.clip.kind !== "composition" &&
      command.clip.kind !== "adjustment"
        ? [command.clip.src]
        : [],
    );
    const missing = await missingMediaPaths(project, composition, inserted);
    if (missing.length) {
      const named = missing.slice(0, 5).join(", ");
      const rest = missing.length > 5 ? ` and ${missing.length - 5} more` : "";
      throw new TimelineError(
        "not_found",
        `Not in this project: ${named}${rest}. Add the ${missing.length === 1 ? "file" : "files"} to Media, or correct the path.`,
      );
    }
    // Copy-time facts can be stale. Check the rebased takes with the other new media in this batch.
    const addedMedia = await mediaFacts(project, composition, [
      ...inserted,
      ...versionSources.filter((src) => !isCompositionFile(src)),
      ...[...snapshots.values()].flatMap(({ timeline }) =>
        timeline.clips.flatMap(({ kind, versions }) =>
          mediaVersions(kind) ? (versions?.map(({ src }) => src) ?? []) : [],
        ),
      ),
    ]);
    const sceneFiles = new Map([
      ...current.scenes,
      ...(await sceneFacts(project.path, composition, [
        ...hosted.keys(),
        ...[...snapshots.values()].flatMap(({ timeline }) =>
          timeline.clips.flatMap(({ kind, src, versions }) =>
            kind === "composition" && src !== null
              ? [src, ...(versions?.map((version) => version.src) ?? [])]
              : [],
          ),
        ),
      ])),
    ]);
    const lengths = new Map([...current.lengths, ...addedMedia.lengths]);
    const rates = new Map([...current.rates, ...addedMedia.rates]);
    const silent = new Set([...current.silent, ...addedMedia.silent]);
    const files = new Set([...current.files, ...addedMedia.files]);
    const sizes = new Map([...current.sizes, ...addedMedia.sizes]);
    for (const parsed of snapshots.values())
      for (const clip of parsed.timeline.clips)
        if (
          clip.src !== null &&
          clip.sourceDuration !== null &&
          !lengths.has(clip.src)
        )
          lengths.set(clip.src, clip.sourceDuration);
    const origins = new Map<string, ClipOrigin>();
    const ripples: Ripple[] = [];
    const allRipples: Ripple[] = [];
    const frameSize = compositionSize(current.parsed.root);
    const shifts = new Map<string, number>();
    const slides = new Map<string, { from: Clip; to: Clip }>();
    const addShift = (id: string, delta: number) =>
      shifts.set(id, canonicalSeconds((shifts.get(id) ?? 0) + delta));
    /** Clips that slipped or changed speed, so what they show didn't only move. */
    const retimed = new Set<string>();
    let last = current.parsed.timeline;
    const labels: string[] = format
      ? [editLabel([format], current.parsed.timeline, "")]
      : [];
    const summaries = [...labels];
    const cuts = new Map<number, RippleCut>();
    const shortened = new Map<number, Set<string>>();
    const gaps = new Map<number, { name: string; count: number }>();
    const applied: Command[] = [];
    let joinSourceRefusal;
    if (batch.commands.some(({ type }) => type === "join")) {
      const policy = previewTimingPolicy(project.path);
      policy.read(
        await projectPath(project, composition),
        current.source.content,
      );
      const safeMarkup = policy.contract() !== null;
      joinSourceRefusal = joinSourceCheck(
        current.parsed,
        safeMarkup,
        safeMarkup
          ? await generatedCaptionIds(project, composition, current.parsed)
          : undefined,
      );
    }
    // A speed change can cut other tracks without naming them, so its row says where, as an agent's does.
    const observeRipples =
      agent ||
      batch.commands.some(
        ({ type }) =>
          type === "setTiming" ||
          type === "setSpeed" ||
          type === "setPlaybackRate",
      );
    const timelineBefore = {
      ...current.parsed.timeline,
      footageScenes: [...sceneFiles].flatMap(([src, { footage }]) =>
        footage ? [src] : [],
      ),
      // Script's Restore opens time to bring words back, so only edits sent as commands stop at them.
      cutWords: known
        ? undefined
        : await cutWordsOf(
            project,
            composition,
            current.document.transcripts,
            current.parsed.timeline,
          ),
    };
    // Each command reads and writes the source map at the clip’s current frame.
    const frame = compositionSize(current.parsed.root);
    const edited = canonicalTimeline(
      (plan &&
        format &&
        placeScenes(plan.timeline, format, sizes, undefined, frame)) ??
        applyAll(timelineBefore, batch.commands, {
          ripples,
          allRipples,
          composition,
          joinSourceRefusal,
          rippleTakes,
          canRejoin: rejoinSourceCheck(current.parsed, origins, snapshots),
          onCreate: (id, origin) => origins.set(id, origin),
          onRippleShorten: observeRipples
            ? ({ track, id }) =>
                shortened.set(
                  track,
                  (shortened.get(track) ?? new Set()).add(id),
                )
            : undefined,
          onRippleCut: observeRipples
            ? (track, name, framesRemoved) => {
                const previous = cuts.get(track);
                cuts.set(track, {
                  track,
                  name,
                  count: (previous?.count ?? 0) + 1,
                  framesRemoved: (previous?.framesRemoved ?? 0) + framesRemoved,
                });
              }
            : undefined,
          onRippleGap: observeRipples
            ? (track, name) =>
                gaps.set(track, {
                  name,
                  count: (gaps.get(track)?.count ?? 0) + 1,
                })
            : undefined,
          onApply: (before, after, command) => {
            last = after;
            if (command.type === "join" && before === after) return;
            if (
              command.type === "insert" &&
              command.clip.kind === "video" &&
              addedMedia.unreadableAudio.has(command.clip.src)
            )
              notices.add(
                `Cutroom can't read the audio in ${mediaName(command.clip.src)}. Only the picture was added.`,
              );
            // A title or text clip given versions is lifted and replaced by a scene clip that
            // plays them. That reads as one change: the versions, not the lift and the insert.
            const [lift, insert] = applied.slice(-2);
            if (
              command.type === "setVersions" &&
              lift?.type === "remove" &&
              lift.clipIds.length === 1 &&
              insert?.type === "insert" &&
              insert.clip.id === command.clipId
            ) {
              labels.splice(-2);
              summaries.splice(-2);
            }
            applied.push(command);
            if (ridesAlong(command, batch.commands)) return;
            const label = (tense: "past" | "done") =>
              editLabel([command], before, "Edited timeline", tense, frameSize);
            labels.push(label("past"));
            summaries.push(label("done"));
            if (
              command.type === "setVersions" ||
              command.type === "setVersion" ||
              command.type === "addVersion" ||
              command.type === "keepVersion"
            )
              return;
            let previous: Map<string, Clip> | undefined;
            for (let i = 0; i < after.clips.length; i++) {
              const clip = after.clips[i]!;
              let old: Clip | undefined = before.clips[i];
              if (old?.id !== clip.id) {
                previous ??= new Map(
                  before.clips.map((item) => [item.id, item]),
                );
                old = previous.get(clip.id);
              }
              // A command keeps the clips it leaves alone, so only the ones it replaced can move.
              if (!old || (old === clip && before.fps === after.fps)) continue;
              // Repeated Script ripples move the same recording many times. Its exact
              // shift is the difference of the two rounded endpoints of the run.
              if (
                rippleTakes &&
                old.mediaStart !== null &&
                old.mediaStart === clip.mediaStart &&
                old.playbackRate === 1 &&
                clip.playbackRate === 1 &&
                !old.automation &&
                !clip.automation &&
                old.duration === clip.duration &&
                old.start !== clip.start
              ) {
                const slide = slides.get(clip.id);
                if (slide?.to === old) {
                  slide.to = clip;
                  continue;
                }
                if (!slide) {
                  slides.set(clip.id, { from: old, to: clip });
                  continue;
                }
              }
              const delta = canonicalSeconds(
                animationOrigin(clip, after.fps) -
                  animationOrigin(old, before.fps),
              );
              // Both ends are rounded to a millionth, so a slide's distance can be a millionth off.
              // A frame is thousands of times that.
              const slid =
                old.duration === clip.duration &&
                Math.abs(delta - frameTime(clip.start - old.start, after.fps)) <
                  2e-6;
              if (
                delta &&
                (before.fps !== after.fps ||
                  (!slid &&
                    (old.duration === clip.duration ||
                      old.playbackRate !== clip.playbackRate ||
                      hasRamp(old) ||
                      hasRamp(clip))))
              )
                retimed.add(clip.id);
              if (delta) addShift(clip.id, delta);
            }
          },
          onNotice: (notice) => notices.add(notice),
          onSkip: (clip, reason) =>
            skippedClips.set(clip.id, {
              clipId: clip.id,
              label: clip.label,
              reason,
            }),
          clipboards: new Map(
            [...snapshots].map(([id, { timeline }]) => [
              id,
              timeline.clips.map((clip) =>
                clip.versions && mediaVersions(clip.kind)
                  ? {
                      ...clip,
                      versions: clip.versions.map((version) =>
                        versionMedia(version, lengths, silent, files),
                      ),
                    }
                  : clip,
              ),
            ]),
          ),
          mediaLengths: lengths,
          videoRanges: addedMedia.videoRanges,
          sceneLengths: new Map(
            [...hosted].map(([src, { seconds }]) => [src, seconds]),
          ),
          silentMedia: silent,
          mediaRates: rates,
          mediaFiles: files,
          mediaSizes: new Map([
            ...sizes,
            ...[...hosted].flatMap(([src, { width, height }]) =>
              width && height
                ? [[src, { width: +width, height: +height }] as const]
                : [],
            ),
          ]),
          frameSize,
          // No new clip takes an id the project used before, even one undone since.
          retired: await usedClipIds(project),
        }),
    );
    for (const [id, { from, to }] of slides)
      addShift(
        id,
        animationOrigin(to, last.fps) - animationOrigin(from, last.fps),
      );
    // How far each clip's content moved, so what is timed or animated inside it can move with it.
    const contentShifts = new Map(shifts);
    const splitClipIds = new Set<string>();
    for (const clip of last.clips) {
      const origin = origins.get(clip.id);
      if (!origin || !("copyOf" in origin || "clipboardId" in origin)) continue;
      const [from, id] =
        "copyOf" in origin
          ? [timelineBefore, origin.copyOf]
          : [snapshots.get(origin.clipboardId)!.timeline, origin.clipId];
      const source = from.clips.find((item) => item.id === id);
      if (!source) continue;
      if ("copyOf" in origin) splitClipIds.add(source.id);
      contentShifts.set(
        clip.id,
        frameTime(
          Math.round(
            ((animationOrigin(clip, last.fps) -
              animationOrigin(source, from.fps)) *
              last.fps.num) /
              last.fps.den,
          ),
          last.fps,
        ),
      );
    }
    if (!applied.length && batch.commands.every(({ type }) => type === "join"))
      throw new TimelineError("unsupported", [...notices].join(" "));
    // Captions follow where their words play now, in the same undo step. A Script edit names
    // the captions it may take whole, and they follow it whatever their track allows.
    const size =
      format && (format.width !== frame.width || format.height !== frame.height)
        ? { width: format.width, height: format.height }
        : undefined;
    const {
      timeline: followed,
      files: captionFiles,
      resized,
      kept,
      behind,
    } = await followEdit(
      project,
      current.document.transcripts,
      composition,
      current.parsed,
      edited,
      {
        script: rippleTakes && {
          before: new Set(current.parsed.timeline.clips.map((clip) => clip.id)),
          captions: rippleTakes,
        },
        size,
      },
    );
    const captionIds = new Set(resized);
    /** Scenes that filled the old frame fill the new one. Captions are laid out for it instead. */
    const timeline = size
      ? {
          ...followed,
          clips: followed.clips.map((clip) => {
            const attrs = current.parsed.elements.get(clip.id)?.attrs;
            const own = {
              width: Number(attrs?.["data-width"]),
              height: Number(attrs?.["data-height"]),
            };
            return clip.kind === "composition" &&
              !captionIds.has(clip.id) &&
              own.width > 0 &&
              own.height > 0
              ? refit(clip, { size: own, frame }, { size: own, frame: size })
              : clip;
          }),
        }
      : followed;
    const hostFiles = size
      ? await resizePlaced(project, composition, frame, size)
      : [];
    if (kept.length)
      notices.add(
        `Captions edited by hand keep their old layout: ${kept.join(", ")}. To lay them out for the new format, choose Update captions in Script. This replaces those edits.`,
      );
    if (behind.length)
      notices.add(
        `Captions edited by hand stay as they are and no longer match the words: ${behind.join(", ")}. Update captions in Script lays them out again, replacing those edits.`,
      );
    const freezes = new Map(
      timeline.clips.flatMap(({ id }) => {
        const origin = origins.get(id);
        return origin && "freeze" in origin
          ? [[origin.freeze.path, origin.freeze] as const]
          : [];
      }),
    );
    const frozen = await prepareFrozenFrames(
      project,
      [...freezes.values()],
      lengths,
    );
    const freezeExports = new Map<string, string>();
    const imageSources = new Set(
      batch.commands.flatMap((command) =>
        command.type === "insert" && command.clip.kind === "image"
          ? [command.clip.src]
          : [],
      ),
    );
    for (const src of imageSources) {
      const local = localMediaPath(composition, src);
      if (local === null || freezes.has(local)) continue;
      const path = await canonicalAssetPath(project, local);
      if (isFreezeExport(local) || (path !== null && isFreezeExport(path)))
        throw new TimelineError(
          "unsupported",
          "Insert the freeze frame from Media to keep its preview and export together.",
        );
      if (path === null) continue;
      const exported = (await freezeCompanion(project, path))?.path;
      if (exported) freezeExports.set(src, sourceUrl(composition, exported));
    }
    const readBack = {
      mediaSizes: sizes,
      mediaLengths: lengths,
      silentMedia: silent,
      mediaFiles: files,
      scenes: sceneFiles,
    };
    const { page } = current.parsed;
    const animated =
      shifts.size > 0 && page.scripts.some(({ uses }) => uses?.tweens.length);
    const animation = moveAnimation(current.parsed, timeline, {
      shifts,
      moved: new Set([...shifts.keys()].filter((id) => !retimed.has(id))),
      split: splitClipIds,
      pasted: [...origins.values()].flatMap((origin) =>
        "clipboardId" in origin
          ? (snapshots.get(origin.clipboardId)!.elements.get(origin.clipId) ??
            [])
          : [],
      ),
      scenes: await sceneElements(
        project.path,
        composition,
        animated
          ? [
              ...new Set(
                page.elements.flatMap(
                  ({ attrs }) => attrs["data-composition-src"] ?? [],
                ),
              ),
            ]
          : [],
      ),
    });
    const html = resizeHosts(
      patchComposition(
        current.parsed,
        timeline,
        origins,
        snapshots,
        hosted,
        freezeExports,
        format,
        readBack,
        format ? undefined : contentShifts,
        animation.edits,
      ),
      resized,
      size ?? frame,
    );
    const settings = settingsOf(timeline);
    // Compare authored content; removing markup can change the remaining source restrictions.
    const writtenSource = parseComposition(html, settings, {
      scope: current.scope,
      fonts: current.parsed.fonts,
      ...readBack,
    });
    const { timeline: written } = writtenSource;
    // Captions this edit rewrites are not on disk yet; captions_list has their notice after it.
    const scenes = batch.commands.flatMap((command) =>
      command.type === "setScene" && command.scene ? [command.scene] : [],
    );
    if (
      agent &&
      !captionFiles.length &&
      scenes.some(
        (scene) =>
          scene === "inset" ||
          ((scene === "side" || scene === "half") &&
            frame.height > frame.width),
      )
    )
      for (const notice of cameraNotices(
        await placedCaptions(project, composition, writtenSource),
        written,
        scenes,
      ))
        notices.add(notice);
    let audioTail: TimelineView["audioTail"];
    if (
      applied.some(
        (command) => command.type === "insert" && command.clip.kind === "audio",
      )
    ) {
      const mix = trackMix(written);
      let pictureEnd = 0;
      for (const clip of written.clips)
        if (
          !isAudioKind(clip.kind) &&
          !clip.adjustment &&
          clipVisible(clip, mix)
        )
          pictureEnd = Math.max(pictureEnd, clipEnd(clip));
      const overhang = written.clips.filter((clip) => {
        const origin = origins.get(clip.id);
        return (
          origin &&
          "insert" in origin &&
          clip.kind === "audio" &&
          !clip.link &&
          clip.start < pictureEnd &&
          clipEnd(clip) > pictureEnd
        );
      });
      if (overhang.length) {
        const extra = toSeconds(
          Math.max(...overhang.map(clipEnd)) - pictureEnd,
          written.fps,
        );
        const by = extra < 1 ? "less than a second" : durationLabel(extra);
        audioTail = { clipIds: overhang.map((clip) => clip.id), pictureEnd };
        notices.add(`Audio runs ${by} past the picture.`);
      }
    }
    if (agent) {
      const named = new Set<string>();
      for (const command of batch.commands) {
        if (command.type === "setClip") named.add(command.clipId);
        if (
          command.type === "setClips" ||
          (command.type === "setClipsEnabled" && command.enabled)
        )
          for (const id of command.clipIds) named.add(id);
      }
      for (const [id, origin] of origins) if ("insert" in origin) named.add(id);
      for (const notice of titleNotices(written, size ?? frame, named))
        notices.add(notice);
    }
    const footage = new Set(
      written.clips.flatMap(({ id, kind }) => {
        const origin = origins.get(id);
        return origin && "insert" in origin && !isAudioKind(kind) ? [id] : [];
      }),
    );
    const covered =
      footage.size && written.clips.some(({ captions }) => captions)
        ? coveredCaptions(
            written,
            await placedCaptions(project, composition, writtenSource),
            footage,
            sizes,
          )
        : undefined;
    if (covered)
      notices.add(
        `Covers the captions from ${formatTimecode(covered.from, written.fps)}.`,
      );
    if (!timelineReadbackMatches(written, timeline))
      throw new TimelineError(
        "unsupported",
        format
          ? "This format cannot preserve the composition’s timing exactly on the new grid."
          : "This edit cannot be written to the composition exactly. Edit the source instead.",
      );
    if (
      agent &&
      isTimelinePath(composition) &&
      batch.commands.some((command) => "grade" in command && command.grade)
    ) {
      const notice = await slowExportNotice(
        current.parsed,
        writtenSource,
        project.path,
      );
      if (notice) notices.add(notice);
    }
    const priorGroups = new Map(
      current.parsed.timeline.authoredAudioGroups?.map((group) => [
        group.id,
        JSON.stringify(authoredAudioGroupContent(group)),
      ]),
    );
    const routedGroups = new Set(
      batch.commands.flatMap((command) =>
        command.type === "routeAudioGroup" && typeof command.group === "string"
          ? [command.group]
          : [],
      ),
    );
    // Placing a scene or pasting a member can affect the source scope of an edited bus.
    for (const group of written.authoredAudioGroups ?? []) {
      const { id, sourceRestriction } = group;
      if (
        sourceRestriction &&
        (routedGroups.has(id) ||
          priorGroups.get(id) !==
            JSON.stringify(authoredAudioGroupContent(group)))
      )
        throw new TimelineError("unsupported", sourceRestriction);
    }
    const detectAnimation = () =>
      animationFeedback(
        current.parsed,
        writtenSource,
        shifts,
        origins,
        snapshots,
        async (src) => {
          const path = localMediaPath(composition, src);
          if (path === null) return null;
          const source = await readSource(project, path).catch((error) => {
            if (
              isMissing(error) ||
              (error instanceof HttpError && error.status < 500) ||
              (error instanceof Error &&
                "code" in error &&
                ["EACCES", "EPERM"].includes(String(error.code)))
            )
              return null;
            throw error;
          });
          return source?.content ?? null;
        },
        animation.followed,
      );
    let attachment: Transcript | undefined;
    if (batch.transcript) {
      const { input, skippedWords } = await importWords(
        project,
        composition,
        batch.transcript,
      );
      const mediaPath = await transcriptMedia(
        project,
        composition,
        input.mediaPath,
        written,
      );
      attachment = preparedScript({ ...input, mediaPath });
      labels.push("Attached transcript");
      summaries.push("Attached transcript");
      notices.add(
        `Attached ${input.words.length} words to ${mediaPath}.` +
          (skippedWords
            ? ` Skipped ${skippedWords} words without usable times.`
            : ""),
      );
    }
    const agentLabel =
      agent && batch.label ? agentLabelSuffix(batch.label) : "";
    const label = agent
      ? joinEditLabels(labels, "Edited timeline") + agentLabel
      : (batch.label ?? joinEditLabels(labels, "Edited timeline"));
    const rippleCuts = [...cuts.values()].sort((a, b) => a.track - b.track);
    const cutSuffix =
      rippleCutSuffix(rippleCuts) +
      (shortened.size
        ? `, also shortened ${[...shortened]
            .sort(([a], [b]) => a - b)
            .map(([track, ids]) => {
              const timeline = current.parsed.timeline;
              const name =
                timeline.tracks.find(({ index }) => index === track)?.name ??
                trackLabel(timeline, track);
              return `${ids.size} ${ids.size === 1 ? "clip" : "clips"} on ${name}`;
            })
            .join(", ")}`
        : "") +
      rippleGapSuffix(
        [...gaps].sort(([a], [b]) => a - b).map(([, gap]) => gap),
      );
    const factual = joinEditLabels(summaries, "Edited timeline");
    const settingsKept = Bun.deepEquals(
      settings,
      current.document.timelines[composition] ?? emptyTimelineSettings(),
    );
    // The save writes nothing, so no edit happened whatever the commands asked for.
    const unchanged =
      !attachment &&
      settingsKept &&
      html === current.source.content &&
      !captionFiles.length;
    const summary = unchanged
      ? "Changed nothing"
      : factual + cutSuffix + agentLabel;
    // Encode before any project write or history window. A label failure cannot follow a saved edit.
    const encodedSummary = encodeURIComponent(summary);
    const markers =
      html === current.source.content &&
      batch.commands.every(
        ({ type }) => type === "setMarker" || type === "removeMarker",
      );
    const text =
      settingsKept &&
      (composition === "index.html" ||
        !html.includes("<style data-cutroom-track-stacking=")) &&
      batch.commands.every(
        (command) =>
          command.type === "setClip" &&
          Object.keys(command).every((field) =>
            ["type", "clipId", "label", "text", "title"].includes(field),
          ) &&
          (!command.title ||
            Object.keys(command.title).every((field) => field === "text")),
      );
    const namedClipIds = new Set(
      batch.commands.flatMap((command) => {
        const ids: string[] = [];
        if ("clipId" in command && typeof command.clipId === "string")
          ids.push(command.clipId);
        if ("clipIds" in command && Array.isArray(command.clipIds))
          ids.push(...command.clipIds);
        if ("trackClipIds" in command && Array.isArray(command.trackClipIds))
          ids.push(...command.trackClipIds);
        if ("from" in command && typeof command.from === "string")
          ids.push(command.from);
        if ("to" in command && typeof command.to === "string")
          ids.push(command.to);
        return ids;
      }),
    );
    // One ripple range delete, as a Script cut makes, says what each of its cuts took out.
    const [only] = batch.commands;
    const rangeCut =
      batch.commands.length === 1 &&
      (only?.type === "removeRange" || only?.type === "removeRanges") &&
      only.ripple
        ? only.type === "removeRange"
          ? [only]
          : only.ranges
        : null;
    const diff = rippleDiff(
      current.parsed.timeline,
      timeline,
      namedClipIds,
      origins,
      new Set(cuts.keys()),
      ripples,
      allRipples,
    );
    return {
      label,
      before: current.parsed,
      shifts,
      splitClipIds,
      history: {
        category: attachment
          ? undefined
          : markers
            ? ("marker" as const)
            : text
              ? ("text" as const)
              : undefined,
      },
      summary,
      encodedSummary,
      cutSuffix,
      formatPreview: plan?.preview,
      // A range delete's row sits at its In point even when it only splits a single clip.
      frame: batch.commands.flatMap((command) =>
        command.type === "removeRange"
          ? [command.from]
          : command.type === "removeRanges"
            ? [Math.min(...command.ranges.map(({ from }) => from))]
            : [],
      )[0],
      marks: rangeCut
        ? cutMarks(
            rangeCut,
            current.parsed.timeline,
            await Promise.all(
              (attachment
                ? [...current.document.transcripts, attachment]
                : current.document.transcripts
              )
                .filter((transcript) => transcript.sourceFile === composition)
                .map((transcript) =>
                  playedTranscript(
                    project,
                    transcript,
                    current.parsed.timeline.clips,
                  ),
                ),
            ),
          )
        : diff.frames.map((frame) => ({ frame })),
      shiftedClips: diff.shiftedClips.size ? diff.shiftedClips : undefined,
      unchangedClipIds: diff.unchangedClipIds,
      // A bed or grade the ripple only cut is marked by its cut frame, not its whole length.
      cutClipIds: diff.cutClipIds,
      movement: diff.movement,
      batchLabels:
        cutSuffix ||
        summaries.length > 1 ||
        summaries.some((item) => item.includes("; "))
          ? summaries.map((item, index) =>
              index === 0 ? item + cutSuffix : item,
            )
          : undefined,
      save: async () => {
        // Preparation precedes the store queue; preserve other metadata saved while it waited.
        const document = await store.document(project);
        const { timelines } = document;
        if (
          revisionOf(
            project,
            composition,
            current.source.version,
            timelines[composition] ?? emptyTimelineSettings(),
          ) !== batch.expectedRevision
        )
          throw new HttpError(409, revisionMismatch);
        if (attachment) {
          await existingScript(project, attachment, document.transcripts);
          document.transcripts.push(attachment);
        }
        // Recorded before the write, so an id is spent even if the write fails.
        await recordClipIds(
          project,
          [current.parsed.timeline, timeline].flatMap(({ clips }) =>
            clips.map((clip) => clip.id),
          ),
        );
        const files = [
          ...(html === current.source.content
            ? []
            : [
                {
                  sourceFile: composition,
                  absPath: await projectWritePath(project, composition),
                  before: current.source.content,
                  after: html,
                  expectedVersion: current.source.version,
                },
              ]),
          ...captionFiles,
          ...hostFiles,
        ];
        if (
          files.length &&
          composition !== "index.html" &&
          html.includes("<style data-cutroom-track-stacking=")
        ) {
          const entry = await readSource(project, "index.html");
          const declared = declareTrackLayer(entry.content);
          if (declared !== entry.content)
            files.push({
              sourceFile: "index.html",
              absPath: await projectWritePath(project, "index.html"),
              before: entry.content,
              after: declared,
              expectedVersion: entry.version,
            });
        }
        // Persist inferred tracks too, before their last source clip can disappear on the next read.
        await saveFrozenFrames(
          project,
          frozen,
          async () => {
            if (
              moveNotes(
                document.annotations,
                composition,
                timelineBefore,
                timeline,
                ripples,
              ) ||
              attachment ||
              !Bun.deepEquals(
                settings,
                timelines[composition] ?? emptyTimelineSettings(),
              )
            ) {
              if (Bun.deepEquals(settings, emptyTimelineSettings()))
                delete timelines[composition];
              else timelines[composition] = settings;
              await store.writeDocument(project, document, files, origin);
            } else if (files.length) store.writeFiles(project, files, origin);
          },
          store.captureHistoryCreation,
        );
        return {
          composition,
          ...(rippleCuts.length > 0 && { rippleCuts }),
          revision: revisionOf(
            project,
            composition,
            fileContentVersion(html),
            timelines[composition] ?? emptyTimelineSettings(),
          ),
          timeline: {
            ...written,
            cutWords: await cutWordsOf(
              project,
              composition,
              document.transcripts,
              written,
            ),
          },
          ...(audioTail && { audioTail }),
          ...(covered && {
            coversCaptions: { clipId: covered.clipId, track: covered.track },
          }),
          size: compositionSize(writtenSource.root),
          drawsOutsideClips: drawsOutsideClips(writtenSource) || undefined,
          detectAnimation,
          ...(notices.size && { notices: [...notices] }),
          ...(skippedClips.size && {
            skippedClips: [...skippedClips.values()],
          }),
        };
      },
    };
  };

  /**
   * Applies commands as one part of a larger edit, inside the caller's `store.mutate` window, so
   * the whole edit is one undo step. Build commands from the current timeline or supply the
   * revision they were built against.
   */
  const editInWindow = async (
    project: Project,
    composition: string,
    edits:
      | ((timeline: Timeline) => CommandInput[])
      | Pick<
          z.input<typeof CommandBatchSchema>,
          "commands" | "expectedRevision"
        >,
    /** Name the other tracks the edit cut or left a gap on, as an agent's edit does. */
    ripples: boolean,
    /** Clips a ripple range may take whole from a track that only follows through sync lock. */
    rippleTakes?: ReadonlySet<string>,
    /** Throws to stop the edit. */
    check?: (
      before: ParsedComposition,
      edit: {
        /** The seconds each clip's content moves. */
        shifts: ReadonlyMap<string, number>;
        /** The clips it cuts in two. */
        splitClipIds: ReadonlySet<string>;
      },
    ) => void,
    copies?: ReadonlyMap<string, CopiedClips>,
  ) => {
    const current = await read(project, composition);
    const batch =
      typeof edits === "function"
        ? CommandBatchSchema.parse({
            composition,
            expectedRevision: current.revision,
            commands: edits(current.parsed.timeline),
          })
        : ScriptEditSchema.parse({ ...edits, composition });
    const prepared = await prepareEdit(
      project,
      batch,
      ripples,
      undefined,
      current,
      rippleTakes,
      copies,
    );
    check?.(current.parsed, prepared);
    return {
      ...(await prepared.save()),
      shiftedClips: prepared.shiftedClips,
      marks: prepared.marks,
      movement: prepared.movement,
      ripples: prepared.cutSuffix,
    };
  };

  const api = new Hono();
  api.use("/projects/:id/*", projectMutationGuard(reviews));
  const inspectorRows = (
    { clipEdits = [], timeline }: Pick<TimelineView, "timeline" | "clipEdits">,
    clipIds?: string[],
  ) => {
    if (!clipEdits.length) return [];
    const selected = clipIds && new Set(clipIds);
    const order = new Map(
      timeline.clips
        .toSorted((a, b) => a.start - b.start)
        .map((clip, index) => [clip.id, { clip, index }]),
    );
    const rows: InspectorChange[] = ledgerChanges(clipEdits, selected).map(
      ({ members, ...row }) => {
        // The row reveals its earliest clip, or for a change at a frame, the first one from there.
        const clips = members
          .flatMap(({ clipId }) =>
            clipId === null ? [] : (order.get(clipId) ?? []),
          )
          .toSorted((a, b) => a.index - b.index)
          .map(({ clip }) => clip);
        const revealClipId = (
          clips.find(
            (clip) => row.frame === undefined || clip.start >= row.frame,
          ) ?? clips[0]
        )?.id;
        return { ...row, revealClipId };
      },
    );
    return rows;
  };
  const timelineSnapshot = (
    project: Project,
    composition: string,
    { details = false, cutWords = true } = {},
  ) =>
    reviews.readComposition(
      project,
      composition,
      async () => {
        try {
          const { document, parsed, revision } = await readCurrent(
            project,
            composition,
          );
          return {
            composition,
            revision,
            timeline: cutWords
              ? {
                  ...parsed.timeline,
                  cutWords: await cutWordsOf(
                    project,
                    composition,
                    document.transcripts,
                    parsed.timeline,
                  ),
                }
              : parsed.timeline,
            size: compositionSize(parsed.root),
            drawsOutsideClips: drawsOutsideClips(parsed) || undefined,
          } satisfies TimelineView;
        } catch (error) {
          if (!(error instanceof TimelineError)) throw error;
          // Review follows the admitted source even when it cannot be projected onto tracks.
          return {
            error: error.message,
            code: error.code,
            command: error.command,
          };
        }
      },
      details ? "all" : "summary",
    );
  api.get("/projects/:id/timeline", async (c) => {
    const project = await store.get(c.req.param("id"));
    const query = c.req.query();
    const composition = canonicalProjectPath(query.composition ?? "index.html");
    const read =
      query.replyFormat !== undefined
        ? parseInput(TimelineReadSchema, {
            replyFormat: query.replyFormat,
            from: query.from === undefined ? undefined : Number(query.from),
            to: query.to === undefined ? undefined : Number(query.to),
            tracks: query.tracks
              ?.split(",")
              .map((track) => track && Number(track)),
          })
        : null;
    const inspect =
      !read && query.clipEdits !== "1" ? c.req.queries("inspect") : undefined;
    const snapshot = await timelineSnapshot(project, composition, {
      details: !!inspect || query.clipEdits === "1",
      cutWords: !read,
    });
    if (snapshot.error !== undefined) return c.json(snapshot, 422);
    if (inspect) {
      const { clipEdits, ...view } = snapshot;
      return revalidatedJson(c, {
        ...view,
        inspector: inspectorRows(snapshot, inspect),
      });
    }
    // Clips with removed backgrounds use the bridge to combine the view with live matte status.
    if (read && !snapshot.timeline.clips.some((clip) => clip.background))
      return c.json({ result: readTimelineReply(snapshot, read) });
    return revalidatedJson(c, snapshot);
  });
  // What a tab compares with the timeline it shows, without the timeline being read.
  api.get("/projects/:id/timeline/revision", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const [source, document] = await Promise.all([
      readSource(project, composition),
      store.document(project),
    ]);
    return c.json({
      source: source.version,
      timeline: revisionOf(
        project,
        composition,
        source.version,
        document.timelines[composition] ?? emptyTimelineSettings(),
      ),
    } satisfies PreviewRevision);
  });
  // The picture clips at a frame whose file is missing or on the web. The frame itself draws without them.
  api.get("/projects/:id/timeline/offline", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const { frame, expectedRevision } = parseInput(
      z.object({
        frame: z.coerce.number().int().nonnegative(),
        expectedRevision: CommandBatchSchema.shape.expectedRevision.optional(),
      }),
      c.req.query(),
    );
    const { source, scope, parsed, revision } = await read(
      project,
      composition,
    );
    if (expectedRevision !== undefined && revision !== expectedRevision)
      throw new HttpError(
        409,
        "The timeline changed during capture. Read it again before viewing these frames.",
      );
    const { timeline } = parsed;
    const declarations = () =>
      sourceVariables(source.content, scope).declarations;
    const clips = await Promise.all(
      picturesAt(timeline.clips, frame).map(async (clip) => ({
        track: trackLabel(timeline, clip.track),
        files: await undrawnClipFiles(
          project,
          composition,
          [clip],
          declarations,
        ),
      })),
    );
    return c.json(
      clips.flatMap(({ track, files: { missing, web } }) => [
        ...missing.map((path) => ({ track, path, web: false })),
        ...web.map((path) => ({ track, path, web: true })),
      ]) satisfies OfflinePictures,
    );
  });
  api.post("/projects/:id/timeline/changes", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(ChangeDetailsInputSchema, await c.req.json());
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    if (input.view === "review") {
      const [edits, notes] = await Promise.all([
        reviews.changeDetails(project, composition),
        reviews.list(project),
      ]);
      const passes = pendingPasses(edits);
      // Edits for active notes are already represented by those notes.
      const holding = new Set(
        notes
          .filter((note) =>
            passHoldingStatuses.some((status) => status === note.review.status),
          )
          .map((note) => note.id),
      );
      const changes = passes
        .filter((pass) => !pass.noteIds?.some((id) => holding.has(id)))
        .map(({ members, ...pass }) => {
          return {
            ...pass,
            clipIds: [
              ...new Set(members.flatMap(({ clipId }) => clipId ?? [])),
            ],
            frames: members.flatMap(({ frames }) => frames ?? []),
          };
        });
      return c.json({ changes } satisfies ReviewChanges);
    }
    const snapshot = await reviews.readComposition(
      project,
      composition,
      async () => {
        try {
          return {
            timeline: (await read(project, composition)).parsed.timeline,
          };
        } catch (error) {
          if (!(error instanceof TimelineError)) throw error;
          return { error };
        }
      },
      input.view === "overview" ? "human" : "all",
    );
    if (snapshot.error) return refused(c, snapshot.error);
    return c.json({
      rows: inspectorRows(
        snapshot,
        input.view === "inspector" ? input.clipIds : undefined,
      ),
    });
  });
  // The code panel follows the selection to each clip's element in the composition's source.
  api.get("/projects/:id/timeline/sources", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    try {
      const { source, parsed } = await read(project, composition);
      return c.json({
        composition,
        version: source.version,
        clips: Object.fromEntries(
          [...parsed.elements].map(([id, element]) => [id, element.start]),
        ),
      } satisfies z.infer<typeof ClipSourcesSchema>);
    } catch (error) {
      return refused(c, error);
    }
  });
  // Mix plans are measured here, where the media is, and applied as ordinary commands by the editor or
  // an agent, so each is one undo step through the same path as any edit.
  api.post("/projects/:id/audio/duck", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const input = parseInput(DuckRequestSchema, await c.req.json());
    const { parsed, revision } = await read(project, composition);
    const plan = await duckPlan(project, composition, parsed.timeline, input);
    return c.json({ ...plan, revision });
  });
  api.post("/projects/:id/audio/carve", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const input = parseInput(CarveRequestSchema, await c.req.json());
    const { parsed, revision } = await read(project, composition);
    const plan = await carvePlan(project, composition, parsed.timeline, input);
    return c.json({ ...plan, revision });
  });
  api.post("/projects/:id/audio/loudness", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const input = parseInput(LoudnessRequestSchema, await c.req.json());
    const { parsed, revision } = await read(project, composition);
    const plan = await loudnessPlan(
      project,
      composition,
      parsed.timeline,
      input,
    );
    return c.json({ ...plan, revision });
  });
  // A clip's grade baked into a project LUT, for other clips or any editor that reads .cube files.
  api.post("/projects/:id/grade/lut", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(GradeLutSaveSchema, await c.req.json());
    const composition = canonicalProjectPath(input.composition);
    const { parsed } = await read(project, composition);
    const clip = parsed.timeline.clips.find((each) => each.id === input.clipId);
    if (!clip) throw new HttpError(404, `There is no clip ${input.clipId}.`);
    if (clip.grade?.details?.vignette)
      throw new HttpError(
        422,
        "A LUT can't reproduce a vignette. Turn it off before saving the LUT.",
      );
    if (needsGradeCapture(clip.gradeExtras))
      throw new HttpError(
        422,
        "A LUT can't reproduce this clip's source effects or external LUT.",
      );
    if (!clip.grade)
      throw new HttpError(
        409,
        `${clip.label ?? clip.id} has no grade to save.`,
      );
    const cube = await bakeGrade(project, composition, clip.grade, input.size);
    const name = input.name ?? `${clip.label ?? clip.id} grade`;
    return c.json(
      await addLut(
        store,
        project,
        historyWho(reviews, c, project),
        `Save LUT ${name}`,
        name,
        readCube(new TextEncoder().encode(cube)),
      ),
    );
  });
  // Which clips the viewer's footage pipeline may draw on a timeline; scenes in folders have none.
  api.get("/projects/:id/pipeline", async (c) => {
    const project = await store.get(c.req.param("id"));
    c.header("cache-control", "no-store");
    try {
      const composition = canonicalProjectPath(
        c.req.query("composition") ?? "index.html",
      );
      if (!isTimelinePath(composition))
        throw new HttpError(
          400,
          "Only a timeline plays through the footage pipeline.",
        );
      const {
        source,
        parsed,
        sizes,
        footageRefusals,
        footageColours,
        facts,
        revision,
      } = await readCurrent(project, composition);
      const { refusals, preparing } = await largeFootage(
        project,
        composition,
        footageRefusals,
      );
      const libraries = new Set<string>();
      await Promise.all(
        ["assets/vendor/gsap.min.js", "gsap.min.js"].map(async (path) => {
          // The name alone does not establish that the script leaves the footage alone.
          if (!source.content.includes(path)) return;
          const script = await readSource(project, path).catch(() => null);
          if (script && isPinnedGsap(script.content)) libraries.add(path);
        }),
      );
      const boxes =
        composition === "index.html"
          ? await linkedBoxes(project, parsed, sizes).catch(() => undefined)
          : undefined;
      const classify = (angles?: Record<string, number>) =>
        planPreviewPipeline(
          source.content,
          parsed.timeline.fps,
          libraries,
          refusals,
          new Map(
            parsed.timeline.clips.flatMap((clip) =>
              clip.sceneSteps ? [[clip.id, clip.sceneSteps]] : [],
            ),
          ),
          angles,
          parsed.scope,
        );
      const plan = classify(boxes);
      const page = c.req.query("placement"),
        shown = c.req.query("shown");
      const placement =
        page &&
        shown &&
        boxes &&
        !("reason" in plan) &&
        plan.boxes &&
        libraries.has("assets/vendor/gsap.min.js") &&
        checkPlacement
          ? await checkPlacement(
              {
                project,
                parsed,
                facts,
                boxes,
                revision: { source: source.version, timeline: revision },
              },
              page,
              shown,
              appliedHint(c.req.query("applied")),
              c.req.query("level"),
            ).catch(() => undefined)
          : undefined;
      return c.json({
        revision: source.version,
        timelineRevision: revision,
        colours: Object.fromEntries(footageColours),
        sourceRefusals: Object.fromEntries(refusals),
        preparing,
        plan: boxes && "reason" in plan ? classify() : plan,
        placement,
      });
    } catch (error) {
      return refused(c, error);
    }
  });
  api.get("/projects/:id/summary", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    try {
      const { timeline, root } = (await read(project, composition)).parsed;
      // The preview and frame capture render a composition without a size at 1920 x 1080.
      const size = (name: string, fallback: number) => {
        const value = Number(root.attrs[name]);
        return Number.isFinite(value) && value > 0 ? value : fallback;
      };
      return c.json({
        width: size("data-width", 1920),
        height: size("data-height", 1080),
        duration: toSeconds(timeline.duration, timeline.fps),
        clips: timeline.clips.length,
      } satisfies ProjectSummary);
    } catch (error) {
      return refused(c, error);
    }
  });
  api.post("/projects/:id/timeline/copy", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(CopyClipsSchema, await c.req.json());
    try {
      const current = await read(
        project,
        canonicalProjectPath(input.composition),
      );
      if (current.revision !== input.expectedRevision)
        throw new HttpError(409, "The timeline changed. Copy the clips again.");
      const clips = copyClips(current.parsed.timeline, input.clipIds);
      const id = crypto.randomUUID();
      clipboards.set(id, {
        projectId: project.id,
        composition: canonicalProjectPath(input.composition),
        clipIds: clips.map((clip) => clip.id),
        parsed: current.parsed,
      });
      // Each copy retains a whole composition. Keep recent IDs agents may still
      // paste and the latest copy in each active project, even after a burst elsewhere.
      if (clipboards.size > CLIPBOARD_HISTORY) {
        const projects = new Set<string>();
        let newer = 0;
        for (const [key, { projectId }] of [...clipboards].reverse()) {
          if (
            newer >= CLIPBOARD_HISTORY &&
            (projects.has(projectId) || projects.size >= CLIPBOARD_PROJECTS)
          )
            clipboards.delete(key);
          projects.add(projectId);
          newer++;
        }
      }
      return c.json({ id, clips });
    } catch (error) {
      return refused(c, error);
    }
  });
  const sourceInfo = async (project: Project, path: string) => {
    const absolute = await projectPath(project, path);
    const info = await stat(absolute);
    if (!info.isFile()) throw new HttpError(400, "Choose a media file.");
    const still = stillMediaExtensions.some(
      (extension) => `.${extension}` === extname(path).toLowerCase(),
    );
    if (still)
      return { identity: { size: info.size, duration: STILL_SECONDS } };
    const file = await measureMediaFile(project, path);
    if (!file?.result?.seconds)
      throw new HttpError(422, "The media duration could not be read.");
    return {
      identity: { size: file.bytes, duration: file.result.seconds },
      videoRange: file.result.videoRange,
      fileDuration: file.result.fileDuration,
    };
  };
  api.get("/projects/:id/source-marks", async (c) => {
    const project = await store.get(c.req.param("id"));
    const path = c.req.query("path") ?? "";
    const { fileDuration, ...info } = await sourceInfo(project, path);
    return c.json({
      ...info,
      ...(await views.readSource(
        project,
        canonicalProjectPath(path),
        info.identity,
        fileDuration,
      )),
    });
  });
  api.put("/projects/:id/source-marks", async (c) => {
    const project = await store.get(c.req.param("id"));
    const path = c.req.query("path") ?? "";
    const entry = parseInput(SourceMarksSaveSchema, await c.req.json());
    const { identity } = await sourceInfo(project, path);
    if (!Bun.deepEquals(entry.identity, identity))
      throw new HttpError(
        409,
        "The source media changed. Reopen it before saving marks.",
      );
    await views.saveSource(project, canonicalProjectPath(path), entry);
    return c.json(entry);
  });
  api.get("/projects/:id/timeline-view", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    await readSource(project, composition);
    return c.json(await views.read(project, composition));
  });
  api.put("/projects/:id/timeline-view", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    await readSource(project, composition);
    const settings = parseInput(TimelineViewSettingsSchema, await c.req.json());
    await views.save(project, composition, settings);
    return c.json(settings);
  });
  /**
   * The timeline the project reopens on, the last one opened while it is still there, and where
   * each timeline was left.
   */
  api.get("/projects/:id/timeline-open", async (c) => {
    const project = await store.get(c.req.param("id"));
    const [open, places] = await Promise.all([
      views.readOpen(project),
      views.readPlaces(project),
    ]);
    const composition =
      open &&
      isTimelinePath(open) &&
      (await projectPath(project, open).then(
        () => true,
        () => false,
      ))
        ? open
        : "index.html";
    return c.json({ composition, places });
  });
  api.put("/projects/:id/timeline-place", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    // A timeline renamed or removed as the editor leaves it has no place to keep.
    const file = await stat(await projectPath(project, composition)).catch(
      (error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      },
    );
    if (!file?.isFile()) throw new HttpError(404, "That timeline is gone.");
    const place = parseInput(TimelinePlaceSchema, await c.req.json());
    await views.savePlace(project, composition, place);
    return c.json(place);
  });
  api.put("/projects/:id/timeline-open", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { composition } = parseInput(
      z.object({
        composition: z
          .string()
          .transform(canonicalProjectPath)
          .refine(isTimelinePath, "Choose a root-level timeline."),
      }),
      await c.req.json(),
    );
    await readSource(project, composition);
    await views.saveOpen(project, composition);
    return c.json({ composition });
  });
  // Destinations by themselves, for agents: other view preferences stay as the editor left them.
  const destinations = async (project: Project, composition: string) => {
    const [{ parsed }, settings] = await Promise.all([
      read(project, composition),
      views.read(project, composition),
    ]);
    return { tracks: shownTracks(parsed.timeline.tracks), settings };
  };
  const destinationIndexes = (
    tracks: readonly Track[],
    settings: TimelineViewSettings,
  ) => {
    const { video, audio, videoEnabled, audioEnabled } = destinationTracks(
      tracks,
      settings.destinations,
    );
    return {
      video: video.index,
      audio: audio.index,
      videoEnabled,
      audioEnabled,
    };
  };
  api.get("/projects/:id/timeline-destinations", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    try {
      const { tracks, settings } = await destinations(project, composition);
      return c.json(destinationIndexes(tracks, settings));
    } catch (error) {
      return refused(c, error);
    }
  });
  api.put("/projects/:id/timeline-destinations", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const chosen = parseInput(
      TimelineViewSettingsSchema.shape.destinations,
      await c.req.json(),
    );
    try {
      const { tracks } = await destinations(project, composition);
      for (const kind of ["video", "audio"] as const)
        if (
          chosen[kind] !== undefined &&
          !tracks.some(
            (track) => track.kind === kind && track.index === chosen[kind],
          )
        )
          throw new TimelineError(
            "not_found",
            `Track ${chosen[kind]} is not ${kind === "audio" ? "an" : "a"} ${kind} track on this timeline.`,
          );
      const next = await views.update(project, composition, (current) => ({
        ...current,
        destinations: { ...current.destinations, ...chosen },
      }));
      return c.json(destinationIndexes(tracks, next));
    } catch (error) {
      return refused(c, error);
    }
  });
  api.post("/projects/:id/format-preview", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { format, ...input } = parseInput(
      CommandBatchSchema.pick({
        composition: true,
        expectedRevision: true,
      }).extend({ format: ProjectFormatSchema }),
      await c.req.json(),
    );
    try {
      const prepared = await prepareEdit(
        project,
        {
          ...input,
          composition: canonicalProjectPath(input.composition),
          commands: [{ type: "setFormat", ...format }],
        },
        false,
      );
      return c.json(prepared.formatPreview);
    } catch (error) {
      return refused(c, error);
    }
  });

  const commitBatch = async (
    c: Context,
    project: Project,
    batch: TimelineEdit,
    match?: Awaited<ReturnType<typeof matchGrade>>,
  ) => {
    const { composition } = batch;
    try {
      const origin =
        parseInput(
          TabOriginSchema.optional(),
          c.req.header(TAB_ORIGIN_HEADER),
        ) ?? null;
      const echoes =
        c.req.header(GROUPED_EDIT_HEADER) === "1" ||
        (composition === "index.html" &&
          c.req.header(TIMELINE_SAVE_ECHO_HEADER) === "1");
      const echoOrigin = echoes ? (origin ?? undefined) : undefined;
      const { reply, fullTimeline } = parseInput(
        AgentReplySchema,
        c.req.query(),
      );
      const formatChanged = batch.commands.some(
        ({ type }) => type === "setFormat",
      );
      const {
        view: { detectAnimation, ...view },
        before,
        encodedSummary,
        historyId,
      } = await reviews.editComposition(
        project,
        batch.composition,
        c.req.header(AGENT_HEADER),
        async () => {
          const prepared = await prepareEdit(
            project,
            batch,
            !!c.req.header(AGENT_HEADER),
            echoOrigin,
            reply ? await readCurrent(project, composition) : undefined,
          );
          const { value, entry } = await store.mutateWithEntry(
            project,
            prepared.label,
            match
              ? () => match.save(prepared.save, store.captureHistoryCreation)
              : prepared.save,
            historyWho(reviews, c, project),
            prepared.history,
          );
          return {
            entry,
            value: {
              view: value,
              before: prepared.before,
              historyId: entry?.id,
              summary: prepared.summary,
              encodedSummary: prepared.encodedSummary,
              batchLabels: prepared.batchLabels,
              frame: prepared.frame,
              marks: prepared.marks,
              movement: prepared.movement,
              shiftedClips: prepared.shiftedClips,
              unchangedClipIds: prepared.unchangedClipIds,
              cutClipIds: prepared.cutClipIds,
            },
          };
        },
        batch.noteId,
        {
          label: (result) => result.summary,
          batchLabels: (result) => result.batchLabels,
          frame: (result) => result.frame,
          marks: (result) => result.marks,
          movement: (result) => result.movement,
          shiftedClips: (result) => result.shiftedClips,
          unchangedClipIds: (result) => result.unchangedClipIds,
          cutClipIds: (result) => result.cutClipIds,
          withSummary:
            !reply || fullTimeline || formatChanged
              ? (result, summary) => ({
                  ...result,
                  view: { ...result.view, ...summary },
                })
              : undefined,
          origin: echoOrigin,
        },
      );
      const response = reply
        ? agentEditReply(
            {
              composition: batch.composition,
              revision: batch.expectedRevision,
              timeline: before.timeline,
              size: compositionSize(before.root),
            },
            view,
            reply,
            fullTimeline !== undefined,
            formatChanged,
          )
        : view;
      // Keep command metadata beside the timeline so a saved view matches a subsequent read.
      c.header(EDIT_SUMMARY_HEADER, encodedSummary);
      if (historyId) c.header(EDIT_HISTORY_HEADER, historyId);
      if (match)
        return c.json({
          path: match.path,
          anchors: match.anchors,
          revision: view.revision,
        });
      const followup = async () => {
        // Give the committed edit's response a turn to flush before running source inspection.
        await Bun.sleep(0);
        const feedback = {
          origin,
          revision: view.revision,
          composition,
          clips: await detectAnimation(),
        };
        for (const listener of listeners.get(project.id) ?? [])
          listener(feedback);
        return feedback;
      };
      if (c.req.header("accept") === "text/event-stream")
        return streamSSE(c, async (stream) => {
          await stream.writeSSE({
            event: "result",
            data: JSON.stringify(response),
          });
          const feedback = await followup();
          await stream.writeSSE({
            event: "animation-left-behind",
            data: JSON.stringify(feedback),
          });
        });
      setTimeout(() => {
        void followup().catch((error: unknown) =>
          console.error("Animation feedback failed:", error),
        );
      }, 0);
      return c.json(response);
    } catch (error) {
      return refused(c, error);
    }
  };
  api.post("/projects/:id/commands", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(TimelineEditSchema, await c.req.json());
    return commitBatch(c, project, {
      ...input,
      composition: canonicalProjectPath(input.composition),
    });
  });
  api.post("/projects/:id/grade/match", async (c) => {
    const project = await store.get(c.req.param("id"));
    const input = parseInput(GradeMatchSchema, await c.req.json());
    const composition = canonicalProjectPath(input.composition);
    const { src, reference } = input;
    const { parsed, revision } = await read(project, composition);
    const match = await matchGrade(
      project,
      parsed.timeline,
      composition,
      src,
      reference,
    );
    const commands: CommandInput[] = [];
    if (parsed.timeline.sourceGrades?.[src])
      commands.push({ type: "setSourceGrade", src, grade: null });
    commands.push({
      type: "setSourceGrade",
      src,
      grade: { lut: { src: sourceUrl(composition, match.path) } },
    });
    return commitBatch(
      c,
      project,
      CommandBatchSchema.parse({
        composition,
        expectedRevision: revision,
        commands,
      }),
      match,
    );
  });
  return Object.assign(api, {
    editInWindow,
    timelineSnapshot,
    subscribeAnimationFeedback(
      projectId: string,
      listener: (feedback: z.infer<typeof AnimationFeedbackSchema>) => void,
    ) {
      const subscriptions = listeners.get(projectId) ?? new Set();
      subscriptions.add(listener);
      listeners.set(projectId, subscriptions);
      return () => {
        subscriptions.delete(listener);
        if (!subscriptions.size) listeners.delete(projectId);
      };
    },
  });
}
