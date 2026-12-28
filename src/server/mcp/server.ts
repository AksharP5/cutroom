import { ImportScriptSchema } from "../../shared/transcriptInput";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  ErrorCode,
  isJSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  CallToolResult,
  RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { isConnectionRefused } from "../../local/server";
import { version } from "../../shared/version";
import {
  AGENT_HEADER,
  AGENT_NAME_HEADER,
  AgentNameSchema,
  reviewReplyGuidance,
} from "../../shared/review";
import { registerReviewTools } from "./reviewTools";
import {
  AnnotationInputSchema,
  AnnotationPatchSchema,
  CreateProjectSchema,
  ScriptEditFieldsSchema,
  DuplicateTimelineSchema,
  HistoryPageSchema,
  ImportProjectSchema,
  MediaSourcesPageSchema,
  NewTimelineSchema,
  RenameProjectSchema,
  RenameTimelineSchema,
  SourceWriteSchema,
  TranscribeInputSchema,
  TranscriptEditSchema,
} from "../../shared/project";
import {
  mediaSettings,
  MediaFileDetailsSchema,
  MediaImportSchema,
  MediaRelinkSchema,
  MediaRemoveSchema,
  MediaRenameSchema,
  isMediaItem,
  mediaKind,
  mediaSearch,
  sourceUrl,
} from "../../shared/media";
import {
  EDIT_HISTORY_HEADER,
  EDIT_WARNING_HEADER,
  EDIT_SUMMARY_HEADER,
} from "../../shared/timeline/schema";
import type { AnimationFeedback } from "../../shared/timeline/schema";
import type { MediaFileDetails, MediaImportResult } from "../../shared/media";
import { animationEvents } from "./animationFollowup";
import { registerTimelineTools } from "./timelineTools";
import { inputProblem } from "./toolInput";
import { registerJoinTools } from "./joinTools";
import { registerExportTools } from "./exportTools";
import { registerCaptionTools } from "./captionTools";
import { registerVariableTools } from "./variableTools";
import { registerMotionTools } from "./motionTools";
import { registerLayerTextTools } from "./layerTextTools";
import { registerFontTools } from "./fontTools";
import { registerLibraryTools } from "./libraryTools";
import { registerWebMediaTools } from "./webMediaTools";
import { registerBeatTools } from "./beatTools";
import { registerGradeTools } from "./gradeTools";
import { registerMatteTools } from "./matteTools";
import {
  TranscriptDetailSchema,
  transcriptChange,
  transcriptImported,
  transcriptsReply,
} from "./transcriptReply";
import { compactLint } from "../../shared/lint";
import { canonicalProjectPath } from "../projects/path";
import { externalHistoryCredential } from "../projects/historyActor";

type LocalFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response> | Response;
export interface RequestOptions {
  /** Streams the edit's animation inspection after the committed result. */
  followup?: (data: AnimationFeedback) => Promise<void>;
  /** Shapes the parsed answer before it becomes the tool's result; it may read more from the server. */
  reply?: (result: unknown) => unknown;
  historyConflict?: boolean;
  /** Ends a reply without a followup with the Changes row's sentence too. */
  summary?: boolean;
}
interface McpOptions {
  baseUrl?: string;
  fetch?: LocalFetch;
  /** Set only in the bridge Cutroom gives its native agents; other clients receive a session credential. */
  agentToken?: string;
  importMedia?: (
    projectId: string,
    paths: string[],
    signal: AbortSignal,
    agentName: string,
    progress: (copied: number, total: number) => void,
  ) => Promise<MediaImportResult | null>;
}
const project = {
  projectId: z.string().describe("Project ID returned by projects_list"),
};
const annotation = { ...project, annotationId: z.string() };
const transcript = { ...project, transcriptId: z.string() };

export function localApiBase(raw = "http://127.0.0.1:4317"): string {
  const url = new URL(raw);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("Cutroom MCP connects only to its local HTTP server.");
  }
  return url.origin;
}

/**
 * Answers a call whose input has a mistake before the library handles it, since the library drops
 * a field it does not know and runs the rest.
 */
function checkToolInput(
  { server }: McpServer,
  tools: ReadonlyMap<string, RegisteredTool>,
) {
  const setRequestHandler = server.setRequestHandler.bind(server);
  server.setRequestHandler = (schema, handler) =>
    setRequestHandler(schema, (request, extra) => {
      const { data: call } = CallToolRequestSchema.safeParse(request);
      const problem =
        call &&
        inputProblem(
          call.params.name,
          tools.get(call.params.name)?.inputSchema,
          call.params.arguments ?? {},
        );
      return problem
        ? {
            content: problem.map((text) => ({ type: "text", text })),
            isError: true,
          }
        : handler(request, extra);
    });
}

/** Both transports forward to the running server, which alone owns project files and history. */
export function createMcpServer(options: McpOptions = {}) {
  const baseUrl = localApiBase(options.baseUrl);
  const fetchLocal = options.fetch ?? fetch;
  const credential = options.agentToken ?? externalHistoryCredential();
  const server = new McpServer(
    { name: "cutroom", version },
    {
      capabilities: { logging: {} },
      instructions:
        "Cutroom is a local video studio. Use project IDs from projects_list. Read existing source before writing and retain its exact version. To create a new composition source file, use source_write with expectedVersion: null; existing paths are refused. Source writes and script edits share the editor's undo history. A script cut is a ripple range delete of the words' frames on every auto-select and sync-locked track, as the editor's range delete does. Read project annotations for frame, drawing, and time context. Review notes persist until you complete, block, or withdraw them with the review tools; reconcile each new message with the queue first. Never modify source media to cut the timeline. For words on screen with a standard entrance and exit (a lower third, a name, a heading), add a Cutroom title with one timeline_edit insert command whose clip.kind is title; the owner can then edit its words and look, and its motion follows every edit. For bespoke motion, give each animated title or graphic its own sub-composition file, placed with one timeline_edit insert whose clip.kind is composition, and in that file a timeline in clip-local seconds starting at 0, registered under its composition id. Timeline edits then move, cut and copy it with its animation. Do not put its tweens at absolute seconds on the root timeline. When the owner asks for several versions of one thing (\"give me 5 animations for this line\"), write each as its own sub-composition file of the clip's length and put them all on that one clip with clip_versions_set; the owner previews them on the clip and keeps one, so do not place them as separate clips. For a colour grade over the whole timeline, use timeline_edit's setLook, not an adjustment layer: it always covers every frame however clips are cut or added. To zoom into, blur or highlight part of the picture, use timeline_edit's region: an adjustment layer (insert clip.kind adjustment) above the footage, or setClip.region for a zoom on one clip, not hand-written CSS or GSAP; the owner can then adjust its box and timing in the editor. For captions or subtitles of speech, transcribe the clip (or import its SRT or WebVTT with subtitles_import) and use captions_edit generate rather than writing a captions composition by hand; use captions_edit layout to split or join lines, hold them or set position, size, colours and words per line. Captions follow timeline edits. To use a font the project does not declare, add it with fonts_add rather than writing @font-face by hand. To use a HyperFrames block or component (lower thirds, transitions, title cards, charts, text effects), find it with library_search and place it with library_add rather than copying registry HTML or running hyperframes add. New projects load the pinned GSAP build from assets/vendor/gsap.min.js in index.html, offline in preview and export. Keep that script tag when editing the root composition. Initialize window.__timelines ??= {} before registering a timeline. To end an animation at the clip's end, read the host clip's data-playback-start and data-duration." +
        " " +
        reviewReplyGuidance,
    },
  );
  const toolRegistry = new Map<string, RegisteredTool>();
  checkToolInput(server, toolRegistry);
  const registry: Pick<McpServer, "registerTool"> = {
    registerTool: (name, config, callback) => {
      const tool = server.registerTool(name, config, callback);
      toolRegistry.set(name, tool);
      return tool;
    },
  };
  const requestLocal = async (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", baseUrl);
    headers.set(AGENT_HEADER, credential);
    headers.set(
      AGENT_NAME_HEADER,
      encodeURIComponent(
        AgentNameSchema.parse(
          server.server.getClientVersion()?.name ?? "Agent",
        ),
      ),
    );
    return fetchLocal(`${baseUrl}${path}`, { ...init, headers });
  };
  const requestApi = async (
    path: string,
    method = "GET",
    body?: unknown,
    {
      followup,
      reply = (result) => result,
      historyConflict,
      summary: summarised,
    }: RequestOptions = {},
  ) => {
    try {
      const response = await requestLocal(`/api${path}`, {
        method,
        headers: {
          ...(followup && { accept: "text/event-stream" }),
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const historyId = response.headers.get(EDIT_HISTORY_HEADER);
      const warning = response.headers.get(EDIT_WARNING_HEADER);
      const commit = {
        ...(historyId && { historyId }),
        ...(warning && { warning }),
      };
      const warningContent = warning
        ? [{ type: "text" as const, text: warning }]
        : [];
      // Clients that read only text blocks need the ID to name this edit in history_undo.
      const historyContent = historyId
        ? [{ type: "text" as const, text: `historyId: ${historyId}` }]
        : [];
      const summary = response.headers.get(EDIT_SUMMARY_HEADER);
      // Last, on its own line, where the agent panel reads the row's sentence.
      const summaryContent = summary
        ? [
            {
              type: "text" as const,
              text: decodeURIComponent(summary).replace(/\s+/g, " "),
            },
          ]
        : [];
      if (response.ok && followup) {
        const events = animationEvents(response);
        const first = await events.next();
        if (first.done || first.value.event !== "result") {
          await events.return();
          throw new Error(
            "Timeline edit did not acknowledge its committed result.",
          );
        }
        const result = await reply(first.value.result);
        setTimeout(() => {
          void (async () => {
            for await (const event of events)
              if (
                event.event === "animation-left-behind" &&
                event.feedback.clips.length
              )
                await followup(event.feedback);
          })().catch((error: unknown) =>
            console.error("MCP animation follow-up failed:", error),
          );
        }, 0);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(result) },
            ...historyContent,
            ...warningContent,
            ...summaryContent,
          ],
          structuredContent: { result, ...commit },
        };
      }
      const text = await response.text();
      if (!response.ok)
        return {
          content: [
            {
              type: "text" as const,
              text: `Cutroom returned ${response.status}: ${text}`,
            },
          ],
          ...(historyConflict &&
            response.status === 409 && {
              structuredContent: { result: JSON.parse(text) },
            }),
          isError: true,
        };
      const result = await reply(text ? JSON.parse(text) : null);
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result) },
          ...warningContent,
          ...(summarised ? summaryContent : []),
        ],
        structuredContent: { result, ...commit },
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return {
        content: [
          {
            type: "text" as const,
            text:
              method === "GET" || isConnectionRefused(error)
                ? text
                : `${text} The change may have been made. Read the project before trying again.`,
          },
        ],
        isError: true,
      };
    }
  };
  const request = (
    path: string,
    method?: string,
    body?: unknown,
    options?: RequestOptions,
  ) => requestApi(`/cutroom${path}`, method, body, options);
  const id = encodeURIComponent;
  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };
  const edit = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  };
  registry.registerTool(
    "projects_list",
    {
      description: "List registered local project folders.",
      annotations: readOnly,
    },
    () => request("/projects"),
  );
  registry.registerTool(
    "project_create",
    {
      description: "Create a new local HyperFrames composition.",
      inputSchema: CreateProjectSchema,
      annotations: edit,
    },
    (input) => request("/projects", "POST", input),
  );
  registry.registerTool(
    "project_import",
    {
      description:
        "Register an existing project folder without copying or changing its media.",
      inputSchema: ImportProjectSchema,
      annotations: edit,
    },
    (input) => request("/projects/import", "POST", input),
  );
  registry.registerTool(
    "project_rename",
    {
      description:
        "Change a project's display name on Home and in export names. The folder, history and project ID stay the same.",
      inputSchema: RenameProjectSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}`, "PATCH", input),
  );
  registry.registerTool(
    "project_duplicate",
    {
      description:
        'Copy a whole project into a new project beside its folder, named "<name> copy", to try a risky change without touching the original. The copy owns every file, so rewriting one never changes the original. On disks that clone (btrfs, APFS) it costs almost no space; elsewhere large files are copied byte for byte after a free-space check. Timelines, review notes, ids and view settings come along. The copy starts with empty undo history. Runs in the background: returns a job whose state is running until it is done (projectId is then the copy, ready for every project tool) or failed with error. Read it with project_duplicate_status. Refused while an export runs in the project or another agent is working in it.',
      inputSchema: project,
      annotations: edit,
    },
    ({ projectId }) => request(`/projects/${id(projectId)}/duplicate`, "POST"),
  );
  registry.registerTool(
    "project_duplicate_status",
    {
      description:
        "Read a project_duplicate job: its state (running with progress 0 to 1, done, failed with error, or cancelled by the owner) and, once done, projectId of the copy.",
      inputSchema: {
        jobId: z.string().describe("Job ID returned by project_duplicate"),
      },
      annotations: readOnly,
    },
    ({ jobId }) => request(`/duplicates/${id(jobId)}`),
  );
  registry.registerTool(
    "project_read",
    {
      description:
        "Read annotations, transcripts and timelines for a local project. timelineFiles lists the project's timelines: the compositions at its root, index.html (the main one) first. Every timeline tool takes one as composition. timelines holds each timeline's saved track and marker settings.",
      inputSchema: project,
      annotations: readOnly,
    },
    (input) =>
      request(`/projects/${id(input.projectId)}/document`, "GET", undefined, {
        reply: async (document) => ({
          ...z.looseObject({}).parse(document),
          timelineFiles: z
            .object({ timelines: z.array(z.string()) })
            .parse(
              await (
                await requestLocal(
                  `/api/cutroom/projects/${id(input.projectId)}/timelines`,
                )
              ).json(),
            ).timelines,
        }),
      }),
  );
  registry.registerTool(
    "project_lint",
    {
      description:
        "Run HyperFrames lint over every composition. Returns error and warning counts and each finding's severity, code, message, file, line, element id and fix hint. Cutroom's root-timeline advice (cutroom_root_timeline_* codes) is listed as info and not counted. Cutroom also warns, with a timecode in the message, about 1 to 3 empty frames between clips on a track (sliver_gap), a scene that crops the camera's set head box (scene_head_cropped), and a Camera half run that starts more than 0.25 s before a graphic on a higher video track covers it, or without one (scene_empty_lead_in). It warns too about captions that miss or misplace words the timeline plays (captions_out_of_date).",
      inputSchema: project,
      annotations: readOnly,
    },
    (input) =>
      requestApi(`/projects/${id(input.projectId)}/lint`, "GET", undefined, {
        reply: compactLint,
      }),
  );
  registry.registerTool(
    "media_list",
    {
      description:
        "List local audio and video used in compositions, one row per file, with its use count, any editing proxy status, and each video's filmstrip status. Defaults to 25 files, up to 100. Pass nextOffset as offset for the next page. Use timeline_read for clip IDs and timing, or media_files to find unused files.",
      inputSchema: { ...project, ...MediaSourcesPageSchema.shape },
      annotations: readOnly,
    },
    ({ projectId, limit, offset, composition }) =>
      request(
        `/projects/${id(projectId)}/media/sources?${new URLSearchParams({ limit: String(limit), offset: String(offset), ...(composition !== undefined && { composition }) })}`,
      ),
  );
  registry.registerTool(
    "media_import",
    {
      description:
        "Import video, audio, or images by absolute path through the local stdio bridge. Same-filesystem files are hard linked; other files are copied; an iPhone .heic photo becomes a JPEG. Returns project-relative paths in assets/, and under `invalid` any file left out because it cannot be read, with the reason. Imported files stay in Media when you undo timeline edits. This reads outside the project and always asks in Cutroom.",
      inputSchema: { ...project, ...MediaImportSchema.shape },
      annotations: edit,
    },
    async ({ projectId, paths }, extra) => {
      try {
        if (!options.importMedia)
          throw new Error(
            "Use Cutroom's local stdio MCP bridge to import media by path.",
          );
        const progressToken = extra._meta?.progressToken;
        const result = await options.importMedia(
          projectId,
          paths,
          extra.signal,
          AgentNameSchema.parse(
            server.server.getClientVersion()?.name ?? "Agent",
          ),
          (copied, total) => {
            if (progressToken === undefined) return;
            void extra
              .sendNotification({
                method: "notifications/progress",
                params: { progressToken, progress: copied, total },
              })
              .catch(() => {
                // A disconnected client cannot receive progress.
              });
          },
        );
        if (!result) throw new Error("Media import cancelled.");
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: { result },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  );
  registry.registerTool(
    "media_files",
    {
      description:
        "Find video, audio, and image files in the project's Media panel, including files unused on any timeline. Search by file name or project-relative path. Use path for source_marks, and pass src and kind to timeline_edit insertion. Specify the same composition as the insert so src is relative to the right folder. Each file has its size in bytes; video and audio files also have duration in seconds and whether they hold audio, and video has width, height and fps. Stills and files that cannot be read have only their size. Returns 100 files at a time. Pass nextOffset as offset to read the next page.",
      inputSchema: {
        ...project,
        query: z.string().max(255).default(""),
        composition: z
          .string()
          .min(1)
          .max(2000)
          .overwrite(canonicalProjectPath)
          .default("index.html"),
        offset: z.int().nonnegative().default(0),
      },
      outputSchema: {
        result: z.object({
          files: z.array(
            MediaFileDetailsSchema.partial().extend({
              path: z.string(),
              kind: z.enum(["audio", "image", "video"]),
              src: z.string(),
            }),
          ),
          nextOffset: z.int().nonnegative().nullable(),
        }),
      },
      annotations: readOnly,
    },
    ({ projectId, query, composition, offset }) =>
      requestApi(`/projects/${id(projectId)}`, "GET", undefined, {
        reply: async (result) => {
          const { files, fileVersions } = z
            .object({
              files: z.array(z.string()),
              fileVersions: z.record(z.string(), z.string().nullable()),
            })
            .parse(result);
          const matches = mediaSearch(query);
          const assets = files
            .flatMap((path) => {
              const media = isMediaItem(path) && mediaKind(path);
              return media &&
                typeof fileVersions[path] === "string" &&
                matches(path)
                ? [{ path, kind: media.kind }]
                : [];
            })
            .sort((a, b) => a.path.localeCompare(b.path));
          const end = offset + 100;
          const page = assets.slice(offset, end);
          // A few probes at a time; a file that went, stalled or cannot be read keeps its path and kind.
          const details: Partial<MediaFileDetails>[] = page.map(() => ({}));
          let next = 0;
          await Promise.all(
            Array.from({ length: Math.min(8, page.length) }, async () => {
              while (next < page.length) {
                const index = next++;
                const response = await requestLocal(
                  `/api/cutroom/projects/${id(projectId)}/media/details?path=${id(page[index]!.path)}`,
                ).catch(() => null);
                if (response?.ok)
                  details[index] = MediaFileDetailsSchema.parse(
                    await response.json(),
                  );
                else await response?.body?.cancel();
              }
            }),
          );
          return {
            files: page.map((asset, index) => ({
              ...asset,
              src: sourceUrl(composition, asset.path),
              ...details[index],
            })),
            nextOffset: end < assets.length ? end : null,
          };
        },
      }),
  );
  registry.registerTool(
    "media_view",
    {
      description: `View a video from the project's Media panel as ${mediaSettings.tileHeight}-pixel-high JPEGs, even before placing it on a timeline. Use the path from media_files. Pass time for one picture or times for up to eight, in source seconds. Each picture is followed by the requested time. The editor's frame preview samples on its reported frame-rate grid, so the result can differ from the exact picture at that time, especially on variable-frame-rate footage.`,
      inputSchema: {
        ...project,
        path: z
          .string()
          .min(1)
          .max(4096)
          .describe("Project-relative video path from media_files"),
        time: z.number().nonnegative().optional(),
        times: z.array(z.number().nonnegative()).min(1).max(8).optional(),
      },
      annotations: readOnly,
    },
    async (
      { projectId, path, time, times },
      extra,
    ): Promise<CallToolResult> => {
      const wanted = time === undefined ? times : times ? undefined : [time];
      if (!wanted)
        return {
          isError: true,
          content: [{ type: "text", text: "Pass either time or times." }],
        };
      const timeout = AbortSignal.timeout(30_000);
      const signal = AbortSignal.any([extra.signal, timeout]);
      const content: CallToolResult["content"] = [];
      try {
        for (const seconds of wanted) {
          const query = new URLSearchParams({ path, time: String(seconds) });
          const url = `/api/cutroom/projects/${id(projectId)}/media/library-frame?${query}`;
          let image = await requestLocal(url, { signal });
          while (image.status === 202) {
            await image.body?.cancel();
            await delay(250, undefined, { signal });
            image = await requestLocal(url, { signal });
          }
          if (!image.ok)
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Could not view ${path} at ${seconds}s (HTTP ${image.status}): ${await image.text()}`,
                },
              ],
            };
          content.push(
            {
              type: "image",
              data: Buffer.from(await image.arrayBuffer()).toString("base64"),
              mimeType: "image/jpeg",
            },
            { type: "text", text: `Requested source time: ${seconds}s` },
          );
        }
      } catch (error) {
        if (extra.signal.aborted || !timeout.aborted) throw error;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Timed out waiting for source pictures. Try again.",
            },
          ],
        };
      }
      return { content };
    },
  );
  registry.registerTool(
    "source_marks",
    {
      description:
        "Read a media file's saved source In/Out marks in seconds, with exclusive Out. Null means unmarked. Marks are project view preferences, outside undo history. To place this range, pass In as clip.mediaStart and convert (Out - In) to timeline frames for clip.duration in timeline_edit. Unmarked ends use 0 and the media duration.",
      inputSchema: {
        ...project,
        path: z.string().describe("Project-relative media file path"),
      },
      annotations: readOnly,
    },
    (input) =>
      request(
        `/projects/${id(input.projectId)}/source-marks?path=${id(input.path)}`,
      ),
  );
  registry.registerTool(
    "media_rename",
    {
      description:
        "Rename a media, CSS, script or JSON file, or a scene in a folder, and point every reference in the project's sources at the new name, as one undo step. Keep the file extension. Agent instructions, tool configuration, and hidden files are never rewritten.",
      inputSchema: MediaRenameSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/media/rename`, "POST", input),
  );
  registry.registerTool(
    "media_relink",
    {
      description:
        "Bring clips whose media file is missing back online with another file from Media, as one undo step. The file moves to where the clips look for the missing one and takes its name; clips already playing that file follow it, and if the extension differs, so does every reference to the missing one. Import a file from outside the project with media_import first, then pass its returned path.",
      inputSchema: MediaRelinkSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/media/relink`, "POST", input),
  );
  registry.registerTool(
    "timeline_duplicate",
    {
      description:
        "Copy a timeline as a new timeline beside it, as one undo step, like Duplicate Timeline in an editor: same clips, tracks, markers, in/out, track view settings, transcripts and captions. Returns the new composition path; pass it as composition to timeline_read, timeline_edit, export_start and every other timeline tool to work on the copy while the original stays as it is.",
      inputSchema: DuplicateTimelineSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/timelines/duplicate`, "POST", input),
  );
  registry.registerTool(
    "timeline_rename",
    {
      description:
        "Rename a timeline, as one undo step. Its tracks, markers, in/out, view settings, transcripts, captions, review notes and edit attribution follow it, and a timeline that plays it as a scene is pointed at the new name. index.html is the main timeline and is named after the project, so it cannot be renamed. Refused while the timeline is exporting. Returns the new composition path; use it as composition from then on.",
      inputSchema: RenameTimelineSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/timelines/rename`, "POST", input),
  );
  registry.registerTool(
    "timeline_create",
    {
      description:
        "Add a new empty timeline to the project, as one undo step, like New Timeline in an editor: the main timeline's picture size and frame rate, no clips. Returns its composition path; pass it as composition to timeline_edit and every other timeline tool to build it.",
      inputSchema: NewTimelineSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/timelines`, "POST", input),
  );
  registry.registerTool(
    "media_remove",
    {
      description:
        "Move a media or source file to the project's trash folder, where it stays recoverable; history_undo moves it back. A file used by clips or composition CSS/scripts is refused with its use count unless confirmUsed is true. Those clips stay on the timeline and play nothing until the file is back.",
      inputSchema: MediaRemoveSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/media/remove`, "POST", input),
  );
  registry.registerTool(
    "source_read",
    {
      description: "Read a project text file and its exact content version.",
      inputSchema: { ...project, path: z.string().default("index.html") },
      annotations: readOnly,
    },
    (input) =>
      request(`/projects/${id(input.projectId)}/source?path=${id(input.path)}`),
  );
  registry.registerTool(
    "source_write",
    {
      description:
        "Save composition source. For existing files pass the exact expectedVersion from source_read; stale writes are refused. Cutroom updates existing generated styles, including picture track order. Use the returned content and version for the next edit. Pass expectedVersion: null to create a new file and missing parent folders, without overwriting an existing path. Hidden paths, instructions, tooling configuration, and non-source files are protected.",
      inputSchema: SourceWriteSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/source`, "PUT", input),
  );
  registry.registerTool(
    "annotation_add",
    {
      description:
        "Pin a timed comment or drawing to the composition. Point coordinates are normalized from zero to one.",
      inputSchema: AnnotationInputSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/annotations`, "POST", input),
  );
  registry.registerTool(
    "annotation_update",
    {
      description:
        "Update an unsent note's text, timing, or geometry. Sent notes only change through the review tools.",
      inputSchema: AnnotationPatchSchema.extend(annotation),
      annotations: edit,
    },
    ({ projectId, annotationId, ...input }) =>
      request(
        `/projects/${id(projectId)}/annotations/${id(annotationId)}`,
        "PATCH",
        input,
      ),
  );
  registry.registerTool(
    "annotation_remove",
    {
      description:
        "Remove a note that has not been sent. Withdraw sent notes with review_withdraw instead.",
      inputSchema: annotation,
      annotations: edit,
    },
    ({ projectId, annotationId }) =>
      request(
        `/projects/${id(projectId)}/annotations/${id(annotationId)}`,
        "DELETE",
      ),
  );
  registry.registerTool(
    "transcripts_list",
    {
      description:
        'Read each transcript\'s words with their source timings, cut state and timeline positions in seconds. Pass transcriptId for one transcript and from/to for a stretch of the timeline. detail words lists each word: id, text, source start and end, cut, timelineStart and timelineEnd (null when cut). detail lines gives one line of text per subtitle cue, or per sentence and wherever the recording pauses for 0.8 seconds or more, so a false start and its retake read apart, as "12.40-15.10 cue-5-1..cue-5-7 So [um] we keep going": its timeline span (cut when every word is), its first and last word ids, and its words, cut ones in brackets. A line\'s ids run in transcript order; read the line\'s stretch with detail words for the ids between. auto, the default, lists words while they stay under 64 KB, about 400 words, and gives lines past that. A cut word sits where restoring it would put it. repeats lists words that play twice in a row in the stretch, such as "on the, on the", each with its time and the wordIds of the first saying, ready for transcript_edit to cut; some are meant, such as "very, very", so read each one first. It names 50 at most, with repeatCount for the total past that. wordCount, cutCount and duration cover the whole transcript.',
      inputSchema: {
        ...project,
        transcriptId: z
          .string()
          .optional()
          .describe("One transcript's ID; omit for all"),
        from: z
          .number()
          .nonnegative()
          .optional()
          .describe("Timeline seconds; words ending after it are returned"),
        to: z
          .number()
          .positive()
          .optional()
          .describe("Timeline seconds; words starting before it are returned"),
        detail: TranscriptDetailSchema.default("auto").describe(
          "words, lines, or auto: words while they fit in 64 KB",
        ),
      },
      annotations: readOnly,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/transcripts`, "GET", undefined, {
        reply: (result) => transcriptsReply(result, input),
      }),
  );
  registry.registerTool(
    "transcript_import",
    {
      description:
        "Attach the whole source recording in seconds before cutting, including rejected takes. Supply words [{id,text,start,end}] or [{w,s,e}], whisperX with word_segments or segments[].words, or file (project-relative JSON). Untimed WhisperX words are skipped. Use transcript_edit to cut or restore words. One script per file per timeline. Explicit replace:true replaces its words, keeps its id, and makes its captions follow, clearing their line breaks, word corrections and transforms and replacing hand edits to the captions file. Returns the transcript's id, word and cut counts, duration, `replaced`, `captionCorrectionsCleared`, and `captionHandEditsReplaced` when there were hand edits; read its words with transcripts_list.",
      inputSchema: ImportScriptSchema.extend({
        ...project,
        replace: z.boolean().default(false),
      }),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/transcripts/import`, "POST", input, {
        reply: transcriptImported,
      }),
  );
  registry.registerTool(
    "transcript_edit",
    {
      description:
        "Cut or restore selected word IDs, or tighten pauses. A cut is a ripple delete of every place the words play, a cold open's copy included; a restore lengthens the piece beside them. Across a pause of at least 2 s beside an unselected cut word, Restore keeps 120 ms on that side unless a saved Script cut specifies the original edge. Silence under 0.5 s that a cut would leave as a clip with no words goes with it, and a restore brings it back. Each cut edge moves up to 120 ms off its word boundary to the quietest frame nearby, using the file's waveform peaks once made, and never past the midpoint of a word on either side. Edits are undoable and preserve original media. Returns the transcript's counts and duration after the edit, `removed` (each stretch a cut took, in timeline seconds before the cut, with `also` on one the script doesn't show these words in), and the timeline revision to pass to timeline_edit; read the words with transcripts_list. Tighten with `leave` seconds shortens every pause longer than that between two neighbouring words to `leave`, within a frame, as one ripple delete and one undo step: the pauses between the given wordIds, or the whole script without them. Leave a word out to keep the pauses either side of it. For an audible take, Tighten skips gaps with sound in the middle and asks you to retry while its waveform is building. Where the shortened pause's edge would land on sound, the stretch it removes slides to the quietest place in the pause. Tightening again changes nothing. Its reply gives `tightened`, the number of pauses shortened, and `removedSeconds` in place of `removed`. It keeps a pause where a clip that can't be cut plays, such as a title the page animates, and gives the number kept as `left`. The reply's last line says which other tracks a cut also cut, or where a restore left a gap.",
      inputSchema: ScriptEditFieldsSchema.extend(transcript),
      annotations: edit,
    },
    ({ projectId, transcriptId, ...input }) =>
      request(
        `/projects/${id(projectId)}/transcripts/${id(transcriptId)}/cuts`,
        "POST",
        input,
        {
          summary: true,
          reply: (result) => {
            const change = transcriptChange(result);
            const { removed, revision, notices, left } =
              TranscriptEditSchema.parse(result);
            const edit =
              input.action === "tighten"
                ? {
                    tightened: removed.length,
                    left,
                    removedSeconds:
                      Math.round(
                        removed.reduce(
                          (total, { start, end }) => total + end - start,
                          0,
                        ) * 1000,
                      ) / 1000,
                  }
                : { removed };
            return {
              ...change,
              ...edit,
              ...(notices && { notices }),
              revision,
            };
          },
        },
      ),
  );
  registry.registerTool(
    "transcription_start",
    {
      description:
        "Start local-only Whisper transcription of a media file a timeline plays. Requires an already installed runtime and model. A file that has a script gets its words replaced, as transcript_import does.",
      inputSchema: TranscribeInputSchema.extend(project),
      annotations: edit,
    },
    ({ projectId, ...input }) =>
      request(`/projects/${id(projectId)}/transcribe`, "POST", input),
  );
  registry.registerTool(
    "transcription_status",
    {
      description: "Read the status of a transcription job.",
      inputSchema: { jobId: z.string() },
      annotations: readOnly,
    },
    (input) => request(`/transcription-jobs/${id(input.jobId)}`),
  );
  registerCaptionTools(registry, request);
  registerVariableTools(registry, request);
  registerMotionTools(registry, request);
  registerLayerTextTools(registry, request);
  registerWebMediaTools(registry, request);
  registerFontTools(registry, request);
  registerGradeTools(registry, request);
  registerBeatTools(registry, request);
  registerJoinTools(registry, request);
  registerLibraryTools(registry, request);
  registerMatteTools(registry, request);
  registry.registerTool(
    "history_list",
    {
      description:
        "Read the newest page of project history and this session's next undo and redo. Defaults to 20 entries, up to 100. Entries within a page run oldest to newest. Pass nextBefore as before for the next older page.",
      inputSchema: { ...project, ...HistoryPageSchema.shape },
      annotations: readOnly,
    },
    ({ projectId, limit, before }) =>
      request(
        `/projects/${id(projectId)}/history?${new URLSearchParams({ limit: String(limit), ...(before && { before }) })}`,
      ),
  );
  for (const action of ["undo", "redo"] as const) {
    registry.registerTool(
      `history_${action}`,
      {
        description:
          action === "undo"
            ? "Undo this session's most recent applied edit, or select one of its edits by entryId. When later edits of this session are in the way, the refusal has conflict.undoTogether: pass its entryId and withEntries to undo them all together. Another author's edit in the way is named, and never undone."
            : "Redo this session's most recently undone edit, or pass the exact undo entryId.",
        inputSchema: {
          ...project,
          entryId: z.string().optional(),
          requestId: z.uuid().optional(),
          ...(action === "undo" && {
            withEntries: z
              .array(z.string())
              .min(1)
              .optional()
              .describe(
                "The later edits to undo with entryId, exactly as conflict.undoTogether lists them",
              ),
          }),
        },
        annotations: edit,
      },
      ({ projectId, ...input }) =>
        request(`/projects/${id(projectId)}/history/${action}`, "POST", input, {
          historyConflict: true,
        }),
    );
  }
  registerReviewTools(registry, request);
  registerExportTools(registry, requestApi);
  registerTimelineTools(registry, request, requestLocal, async (data) => {
    if (!server.isConnected()) return;
    await server.server.sendLoggingMessage({
      level: "warning",
      logger: "cutroom.animation",
      data,
    });
  });
  return Object.assign(server, { toolRegistry });
}

// Allow long gaps between agent calls. A request in flight never counts as idle.
const SESSION_IDLE_MS = 30 * 60 * 1000;
const sessionNotFound = () =>
  new Response("MCP session not found.", { status: 404 });
const sessionClock = {
  after(delay: number, run: () => void) {
    const timer = setTimeout(run, delay);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** How to end each call that has no answer yet. `batched` when others share its request. */
type OpenCalls = Map<
  RequestId,
  { end(response: Response): void; batched: boolean }
>;

export function createMcpHttpHandler(
  options: McpOptions = {},
  clock = sessionClock,
) {
  const sessions = new Map<
    string,
    {
      server: ReturnType<typeof createMcpServer>;
      transport: WebStandardStreamableHTTPServerTransport;
      active: number;
      calls: OpenCalls;
      cancelExpiry(): void;
    }
  >();
  const handler = async (request: Request): Promise<Response> => {
    const id = request.headers.get("mcp-session-id");
    let session = id ? sessions.get(id) : undefined;
    if (id && !session) return sessionNotFound();
    if (!session) {
      const server = createMcpServer(options);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          sessions.set(id, created);
        },
      });
      const calls: OpenCalls = new Map();
      const created = {
        server,
        transport,
        active: 0,
        calls,
        cancelExpiry: () => {},
      };
      transport.onclose = () => {
        created.cancelExpiry();
        for (const { end } of calls.values()) end(sessionNotFound());
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      session = created;
    }
    const current = session;
    current.cancelExpiry();
    current.active++;
    const ended = Promise.withResolvers<Response>();
    const ids: RequestId[] = [];
    try {
      const parsedBody: unknown =
        request.method === "POST"
          ? await request
              .clone()
              .json()
              .catch(() => undefined)
          : undefined;
      const messages = [parsedBody].flat();
      const requested = messages.filter(isJSONRPCRequest);
      // Reserve each id before dispatch. A collision within the batch must
      // reject every call before any of them can edit a project.
      for (const { id } of requested) {
        if (current.calls.has(id))
          return new Response(
            "A call with this id is already running or in this batch.",
            {
              status: 400,
            },
          );
        ids.push(id);
        current.calls.set(id, {
          end: ended.resolve,
          batched: requested.length > 1,
        });
      }
      const response = await Promise.race([
        current.transport.handleRequest(request, { parsedBody }),
        ended.promise,
      ]);
      // The library never answers a cancelled call, whose request would stay open for good.
      for (const message of messages) {
        const { data } = CancelledNotificationSchema.safeParse(message);
        const id = data?.params.requestId;
        if (id === undefined) continue;
        const call = current.calls.get(id);
        if (!call?.batched) {
          call?.end(new Response(null, { status: 202 }));
          continue;
        }
        // The rest of its batch still gets answers, once every call in it has one.
        await current.transport.send({
          jsonrpc: "2.0",
          id,
          error: { code: ErrorCode.ConnectionClosed, message: "Cancelled." },
        });
      }
      if (!current.transport.sessionId || request.method === "DELETE")
        await current.server.close();
      return response;
    } finally {
      for (const id of ids) current.calls.delete(id);
      current.active--;
      if (
        !current.active &&
        sessions.get(current.transport.sessionId ?? "") === current
      ) {
        current.cancelExpiry = clock.after(SESSION_IDLE_MS, () => {
          void current.server
            .close()
            .catch((error: unknown) =>
              console.error("MCP session expiry failed:", error),
            );
        });
      }
    }
  };
  return Object.assign(handler, {
    sessions: () => sessions.size,
    dispose: () =>
      Promise.all([...sessions.values()].map(({ server }) => server.close())),
  });
}
