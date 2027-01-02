import { prepareMatteExport } from "../matte/export";
import type { MatteService } from "../matte/service";
import { clipBackground, cutoutWait } from "../../shared/matte";
import {
  inMediaTrash,
  isFreezeExport,
  isMediaItem,
  localMediaPath,
} from "../../shared/media";
import { editorFile } from "../media/cacheKeys";
import { PROJECT_DOCUMENT_PATH } from "../../shared/project";
import { AGENT_HEADER } from "../../shared/review";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  availableAngles,
  defaultExportRange,
  compositionExportName,
  exportFilename,
  exportFps,
  exportRange,
  exportSize,
  ExportFormatSchema,
  ExportOptionsSchema,
  ExportStartSchema,
  noCaptions,
  retimeFrames,
  StillFrameRequestSchema,
  StillRequestSchema,
} from "../../shared/export";
import type { ResolveExportJob } from "../../shared/export";
import { projectMutationGuard } from "../projects/authorization";
import { historyActor } from "../projects/historyActor";
import { uploadGuard } from "./source-guard";
import {
  canonicalProjectPath,
  listTimelines,
  projectStatePath,
  unavailableProjectFile,
} from "../projects/path";
import { checkProjectVariableValues } from "../projects/variables";
import {
  affectedCompositions,
  playedCompositions,
  rebasePreviewSceneSources,
  rebaseSceneMediaSources,
} from "../projects/sceneSources";
import { watch } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { PREVIEW_GRACE_MS } from "../../shared/eventStream";
import { formatValidationError } from "../../shared/validationError";
import { isTemplateEntry } from "@hyperframes/core/compiler";
import { injectDeterministicFontFaces } from "@hyperframes/core/fonts/embed";
import { createPreviewFontFetch } from "./previewFonts";
import { getHyperframeRuntimeScript } from "@hyperframes/core/runtime-script";
import { AUDITION_PARAM, auditionDocument } from "./audition";
import { rewriteIsolatedPreviewUrls } from "./previewUrls";
import {
  rebaseCompiledImageVariables,
  rebaseImageOverrides,
  rebaseSceneImageDeclarations,
} from "./imageVariables";
import type { lintHyperframeHtml } from "@hyperframes/core/lint";
import { setMediaHeaderReader } from "@hyperframes/parsers/ff-binaries";
import { parseSingleByteRange } from "@hyperframes/studio-server/media-range";
import { createLinter } from "./lint";
import { declaredFonts } from "../timeline/titles";
import {
  STUDIO_SIGNATURE_MANIFEST_PATHS,
  affectsPreview,
  affectsProjectSignature,
  compositionsAffectedBy,
  createProjectSignatureAsync,
  createStudioApi,
  fileContentVersion,
  getMimeType,
  identifyFileWrite,
  registerRenderOutput,
  requestSubPath,
} from "@hyperframes/studio-server";
import type {
  ResolvedProject,
  StudioApiAdapter,
  createPreviewDocumentStore,
} from "@hyperframes/studio-server";
import type { ProjectStore } from "../projects/store";
import {
  ProjectDocumentError,
  isMissing,
  projectPath,
  readSource,
} from "../projects/store";
import type { ReviewService } from "../projects/review";
import { HttpError } from "../../shared/errors";
import { ffmpegReady } from "../ffmpeg";
import { isTimelinePath } from "../../shared/sourcePaths";
import { createThumbnailRenderer } from "./thumbnails";
import { LIBRARY_RELEASE } from "../library/registry";
import cutroom from "../../../package.json" with { type: "json" };
import { createRenderWorkers, heldCaptions, receiptExpiry } from "./jobs";
import { RENDER_STAGING_PREFIX } from "./ownedDirectories";
import { createExportReceipts } from "./exportReceipts";
import { createRenderIndex, projectOutputs } from "./renders";
import { renderCacheConfig } from "./renderCache";
import type { ExportRequest } from "./jobs";
import {
  CAPTURE_COPIES_HEADER,
  CAPTURE_COPY_PARAM,
  captureCopies,
  drawFromCopies,
} from "./captureCopies";
import { pictureAt } from "../../shared/timeline/piece";
import { sourcePictures } from "../media/pictureIndex";
import { ordinalDecode } from "./pictureSelection";
import { captureStill } from "./captureStill";
import { timedCaptureMedia } from "./captureWorkload";
import { measureLoudness } from "../timeline/audio";
import { probeNvenc } from "./nvenc";
import {
  exportFolder,
  exportNames,
  nextExportName,
  sidecarNames,
} from "./exportName";
import { chaptersText } from "../timeline/chapters";
import { lintCaptions } from "../captions/lint";
import { createPreviewCompiler } from "./previewCompiler";
import { placedCaptions, transcriptCues } from "../captions/project";
import { formatSubtitles } from "../captions/subtitles";
import { exportResolve } from "../resolve/export";
import { createResolveJobs } from "../resolve/jobs";
import { ExportQueue } from "../exportQueue";
import {
  isScene,
  layerHtml,
  layerProgress,
  layerSources,
} from "../resolve/layers";
import { previewPolicy } from "./isolation";
import { APP_STATE_DIR } from "./previewTimingPolicy";
import {
  captionStyleUpdate,
  exportDependencies,
  previewDependencies,
  previewSourceTiming,
  sourceRegionCss,
  updatePreviewSourceTiming,
} from "./previewTiming";
import type { SourceTimingRead } from "./previewTiming";
import { captionDataUpdate } from "./captionScenes";
import {
  onlyCaptionsChanged,
  preparePageSounds,
  readSounds,
  sameSounds,
  savedSounds,
  silentSceneFiles,
} from "./previewSound";
import type { PageSounds } from "./previewSound";
import { SEPARATE_PAGE_PARAM } from "../../shared/preview";
import type {
  PreviewScenes,
  PreviewSounds,
  PreviewTiming,
  TrackGainPreview,
} from "../../shared/preview";
import type { HomeExports, Project } from "../../shared/project";
import {
  livePictureTable,
  liveUpdatePlan,
  prepareLivePictures,
  previewScene,
  withPreviewClipIdentities,
} from "./previewBridge";
import { mixMountedScenes, readTrackMix, trackMixStamp } from "../timeline/mix";
import { scanLoudness } from "../timeline/loudness";
import { clipStems, stemProblem } from "../../shared/timeline/loudness";
import {
  compositionDocument,
  applyTrackMix,
  compositionScope,
  compositionSize,
  drawsOutsideClips,
  mixCompositionInstances,
  parseComposition,
  mediaSources,
  SCENE_ATTRIBUTE,
  sourceVariables,
} from "../timeline/composition";
import { mediaFacts, picturesAt, undrawnClipFiles } from "../timeline/media";
import {
  VariableError,
  VariableValuesSchema,
  variableDefaultValue,
} from "../../shared/variables";
import type { VariableValues } from "../../shared/variables";
import {
  emptyTimelineSettings,
  isAudioKind,
} from "../../shared/timeline/schema";
import type { Clip, TimelineSettings } from "../../shared/timeline/schema";
import { trackGainPreview } from "./trackGainPreview";
import { sceneLayoutUpdate, sceneLayouts } from "./sceneLayouts";
import { linkedBoxes } from "./linkedFootage";
import { readTimeline, revisionOf } from "../timeline/read";
import type { PreviewRevision } from "../../shared/preview";
import { preparePlacement, appliedHint, clipProjection } from "./placement";
import { pcmResponse, pcmTrack } from "./pcmPreview";
import type { PcmPreview } from "./pcmPreview";
import type { PlacementCheck } from "./placement";
import type { SceneLayouts } from "./sceneLayouts";
import { prepareRampExport } from "./rampExport";
import { prepareRampPreview, rampSliceResponse } from "./rampPreview";
import { mixSceneSound } from "./sceneSound";
import {
  SOUND_PARAM,
  playbackSound,
  previewSound,
  soundPreview,
  soundResponse,
} from "./soundPreview";
import { frameTime, toFrames, toSeconds } from "../../shared/timeline/apply";
import { sceneExport } from "./sceneExport";
import { formatTimecode } from "../../shared/timeline/timecode";
import { parseFps } from "@hyperframes/core";
import {
  PROXY_PIECE_PARAM,
  framesOf,
  projectVideo,
  proxyExposedHeaders,
  proxyPreview,
  proxySamplesPreview,
  scrubPreview,
} from "../media/routes";
import { canUsePlaybackCopy, mediaHeader } from "../media/header";
import { convertUploads } from "../media/convert";
import {
  emptyPicture,
  framesToCheck,
  readTextProblems,
  textProblems,
} from "./pictureCheck";
import type { PictureCheckSchema } from "../../shared/pictureCheck";
import type { MediaService, SoundChecks, RampPins } from "../media/service";
import { withArticle } from "../../shared/article";

export interface FileChange {
  projectId: string;
  path: string;
  version: string | null;
  affectsPreview: boolean;
  affectedCompositions: string[] | null;
}

const ignored = new Set([
  "node_modules",
  ".git",
  ".cutroom",
  ".thumbnails",
  "renders",
]);
const EXPIRED_EXPORT =
  "No export job has this ID. Finished jobs are kept for five minutes, but the files stay: export_list gives their paths, and audio_loudness measures one by path.";

function includeTimelineMedia(
  paths: Set<string>,
  composition: string,
  html: string,
) {
  const add = (path: string | null) => {
    if (
      path &&
      !path.startsWith("../") &&
      !path.includes("\0") &&
      isMediaItem(path)
    )
      paths.add(path);
  };
  for (const src of mediaSources(html, compositionScope(composition), {
    images: true,
  })) {
    add(localMediaPath(composition, src));
    if (
      composition.includes("/") &&
      !src.startsWith("../") &&
      !src.startsWith("/")
    )
      add(localMediaPath("index.html", src));
  }
}

async function projectFileVersions(project: Project, versioned: Set<string>) {
  return Object.fromEntries(
    await Promise.all(
      [...versioned].map(async (path) => {
        const file = await projectPath(project, path)
          .then((absolute) => editorFile(path, absolute))
          .catch((error: unknown) => {
            if (unavailableProjectFile(error)) return null;
            throw error;
          });
        return [path, file?.info.isFile() ? file.version : null];
      }),
    ),
  );
}

function scheduleFileSettle(_path: string, read: () => Promise<void>) {
  const timer = setTimeout(() => void read(), 60);
  return () => clearTimeout(timer);
}

/**
 * The HyperFrames Studio routes Cutroom serves: the project list (the HyperFrames CLI finds
 * Cutroom's server through it) and each project's files, preview documents and
 * assets, frame captures, lint, the selection agents read, uploads and render jobs. Its file
 * writers, catalog, fonts and media tools have Cutroom counterparts under /api/cutroom.
 */
const studioRoutes: readonly (readonly [method: string, path: RegExp])[] = [
  ["GET", /^projects(?:\/[^/]+)?$/],
  ["GET", /^projects\/[^/]+\/(?:preview|lint|selection)$/],
  ["GET", /^projects\/[^/]+\/(?:preview|thumbnail)\/./],
  ["PUT", /^projects\/[^/]+\/selection$/],
  ["POST", /^projects\/[^/]+\/(?:upload|render)$/],
  ["GET", /^render\/[^/]+\/(?:progress|download|view)$/],
];

/** `reviews` must be the server's one review service, so uploads share its per-project queue. */
export function createHyperframesApi(
  store: ProjectStore,
  reviews: ReviewService,
  /** Serves scrub proxies to the preview; without it the preview always seeks its sources. */
  media?: MediaService,
  scheduleSettle = scheduleFileSettle,
  /** Makes the mattes of clips whose background is removed; without it they export as shot. */
  mattes?: MatteService,
) {
  const api = new Hono();
  // Copies are named by their contents, so a set never changes.
  const copySets = new Map<string, ReadonlyMap<string, string>>();
  const captureRequest = new AsyncLocalStorage<{
    params: Record<string, string>;
    mounted: boolean;
  }>();
  /** The size a composition declares, by the attributes the thumbnail route reads. */
  const declaredSize = async (projectId: string, composition: string) => {
    const { content } = await readSource(
      await store.get(projectId),
      composition,
    );
    return ["width", "height"].map(
      (side) => content.match(new RegExp(`data-${side}=["'](\\d+)["']`))?.[1],
    );
  };
  api.use("/projects/:id/thumbnail/*", async (c, next) => {
    const url = new URL(c.req.url);
    const copyWidth = Number(url.searchParams.get("copies"));
    const composition = requestSubPath(c.req.url, "projects/:id/thumbnail");
    const copies =
      media && copyWidth > 0 && composition
        ? await (async () => {
            const project = await store.get(c.req.param("id"));
            const { content } = await readSource(project, composition);
            return captureCopies(media, project, content, copyWidth);
          })().catch(() => null)
        : null;
    const copySet = copies?.size
      ? createHash("sha256")
          .update(JSON.stringify([...copies]))
          .digest("hex")
      : "";
    if (copies && copySet) copySets.set(copySet, copies);
    // A scene as `host` shows it: a clip's own values, nothing behind it, and the host's size when
    // it declares none.
    const host = url.searchParams.get("host");
    const variables = url.searchParams.get("variables");
    if (host && composition) {
      const id = c.req.param("id");
      const [width] = await declaredSize(id, composition).catch(() => []);
      const [w, h] = width ? [] : await declaredSize(id, host).catch(() => []);
      if (w && h) {
        url.searchParams.set("w", w);
        url.searchParams.set("h", h);
      }
    }
    const time = Number.parseFloat(url.searchParams.get("t") ?? "");
    // Studio rounds time in its disk cache key. Include the exact seek in its version key so
    // nearby captures cannot reuse the wrong side of a cut, even with the cache already warm.
    // Keep the previous minimum key length for Studio's atomic cache filenames.
    const version = createHash("sha256")
      .update(
        JSON.stringify([
          cutroom.version,
          LIBRARY_RELEASE.version,
          url.searchParams.get("v") ?? "",
          Number.isFinite(time) ? time : 0.5,
          ...(copySet ? [copySet] : []),
          ...(host ? [{ mounted: true, variables }] : []),
        ]),
      )
      .digest("base64url")
      .slice(0, 22);
    url.searchParams.set("v", version);
    c.req.raw = new Request(url, c.req.raw);
    await captureRequest.run(
      {
        params: {
          ...(copySet && { [CAPTURE_COPY_PARAM]: copySet }),
          ...(host && variables && { variables }),
        },
        mounted: !!host,
      },
      next,
    );
    if (copies && copySet)
      c.res.headers.set(
        CAPTURE_COPIES_HEADER,
        encodeURIComponent(JSON.stringify([...copies.keys()])),
      );
  });
  // Internal export forwarding must preserve errors for the application's HTTP boundary.
  api.onError((error) => {
    throw error;
  });
  api.use("/projects/:id/*", projectMutationGuard(reviews));
  api.post("/projects/:id/upload", uploadGuard(store));
  api.post("/projects/:id/upload", async (c, next) => {
    const project = await store.get(c.req.param("id"));
    await resolveProject(project.id);
    const token = c.req.header(AGENT_HEADER);
    const refused = await convertUploads(await c.req.formData());
    await reviews.editAssets(project, token, () => {
      const paths = new Set<string>();
      return store
        .mutateWithEntry(
          project,
          "Import media",
          async () => {
            await next();
            if (!c.res.ok) return;
            const result = z
              .looseObject({
                files: z.array(z.string()),
                invalid: z.array(z.unknown()),
              })
              .parse(await c.res.clone().json());
            for (const path of result.files) paths.add(path);
            if (refused.length)
              c.res = c.json(
                { ...result, invalid: [...result.invalid, ...refused] },
                201,
              );
          },
          historyActor(reviews, c, project).who,
          { moves: paths, category: "import" },
        )
        .then(({ value }) => value);
    });
  });
  api.use("/render/*", async (c, next) => {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
      c.req.header(AGENT_HEADER) !== undefined
    ) {
      if (c.req.method !== "POST" || !c.req.path.endsWith("/cancel"))
        throw new HttpError(409, "Only the owner can control render jobs.");
    }
    await next();
  });
  // Bound to a parent-owned navigation, never to a claim made by composition code.
  type TimingDocument = {
    pcm: PcmPreview;
    placement?: Placement;
    confirmPlacement?: () => Promise<void>;
    revision?: PreviewRevision;
    footage?: { mix: TrackGainPreview; rest: string };
    projectId: string;
    allowed: boolean;
    ramp?: { sources: ReadonlySet<string> } & Pick<
      NonNullable<Awaited<ReturnType<typeof prepareRampPreview>>>,
      "assets"
    >;
    pendingAudio: Promise<boolean>[];
    /** Keep the ramp runs and sound copies the document names through cache eviction. */
    pins?: RampPins;
    /** The saved sources this page may show: as last known shown, and as last sent to it. */
    shown?: PageSource[];
  };
  /** A saved source under the mix signature of a page showing it. */
  type PageSource = Pick<
    SourceTiming,
    "source" | "dependencies" | "mixStamp"
  > & {
    signature: string;
    /** The mix apart from root faders, for a page updated without a compile. */
    fixedMix?: string;
    layouts?: SceneLayouts | null;
  };
  type Placement = {
    check: PlacementCheck;
    level: (id: string) => string | null | undefined;
    copied: ReadonlySet<string>;
  };
  const retirePlacement = (record: TimingDocument) => {
    record.placement = undefined;
    record.confirmPlacement = undefined;
  };
  const timingDocuments = new Map<string, TimingDocument>();
  /** The documents still being compiled for a page that opens. */
  const openingDocuments = new Map<string, Promise<unknown>>();
  /** Each project's newest preview document, whose ramp runs and sound copies are pinned. */
  const rampPreviews = new Map<string, TimingDocument>();
  type SourceTiming = {
    version: string;
    source: string;
    ids: ReadonlySet<string>;
    dependencies: string;
    mixStamp: string;
    settings: TimelineSettings;
    authored: SourceTimingRead;
    compiled: PreviewTiming;
    mix: TrackGainPreview;
    /** The served document, to place its videos again after an update. */
    served: { html: string; document?: Document };
    /** The served markup of each scene the page can swap in place. */
    sceneParts: ReadonlyMap<string, string>;
    /**
     * The page's scene layouts under their mix signatures: as last known shown, and as last sent
     * during Play, which the page shows only once it asks from that signature.
     */
    layouts?: { shown: PageLayouts; sent?: PageLayouts };
    /** What the page held before the last paused update sent to it, which it may not have taken. */
    prior?: SourceTiming;
    /** The sounds in `source`, read ahead of the first edit during Play. */
    sounds?: Promise<PageSounds | null>;
    /** The updates last sent to the page without a compile, which it may not have taken. */
    retimed?: SoundPage[];
  };
  /** What tells which sounds a page plays. */
  type SoundPage = Pick<
    SourceTiming,
    | "source"
    | "dependencies"
    | "mixStamp"
    | "settings"
    | "compiled"
    | "mix"
    | "sounds"
  >;
  type PageLayouts = { signature: string; layouts: SceneLayouts };
  const sourceTimings = new Map<string, SourceTiming>();
  const expiringPreviews = new Map<string, ReturnType<typeof setTimeout>>();
  const forgetPreview = (id: string, record: TimingDocument) => {
    timingDocuments.delete(id);
    sourceTimings.delete(id);
    if (rampPreviews.get(record.projectId) === record) {
      rampPreviews.delete(record.projectId);
      record.pins?.release();
      retirePlacement(record);
    }
  };
  // A dropped event stream can reconnect to the same playing document.
  const expirePreviews = (projectId: string) => {
    if (disposed || expiringPreviews.has(projectId)) return;
    const timer = setTimeout(() => {
      expiringPreviews.delete(projectId);
      for (const [id, record] of timingDocuments)
        if (record.projectId === projectId) forgetPreview(id, record);
    }, PREVIEW_GRACE_MS);
    timer.unref();
    expiringPreviews.set(projectId, timer);
  };
  const sounding = async (
    project: Project,
    content: string,
    settings: TimelineSettings,
  ) =>
    readSounds(
      content,
      settings,
      (
        await mediaFacts(
          project,
          "index.html",
          mediaSources(content, compositionScope("index.html")),
        )
      ).lengths,
      await silentSceneFiles(content, async (path) =>
        readSource(project, path).then(({ content }) => content),
      ),
    );
  const loadedSounds = (project: Project, page: SoundPage) =>
    (page.sounds ??= sounding(project, page.source, page.settings)
      .then((read) => read && preparePageSounds(read, page.compiled.clips))
      .catch(() => null));
  const rememberSourceTiming = (
    id: string,
    timing: SourceTiming,
    projectId: string,
  ) => {
    const prior = sourceTimings.get(id);
    if (prior) timing.prior = { ...prior, prior: undefined };
    sourceTimings.delete(id);
    sourceTimings.set(id, timing);
    if (sourceTimings.size > 8)
      sourceTimings.delete(sourceTimings.keys().next().value!);
    // After the response, off the path of the first live edit.
    setTimeout(async () => {
      if (sourceTimings.get(id) !== timing) return;
      prepareLivePictures(timing.served);
      const project = await store.get(projectId).catch(() => null);
      if (project) await loadedSounds(project, timing);
    });
  };
  /** The saved sounds a loaded page may take while it plays, or null when only a compile can say. */
  const playedSounds = async (
    project: Project,
    page: SoundPage,
    /** Whether to read once more when a save lands during the read. */
    again = true,
  ): Promise<PreviewSounds | null> => {
    const read = () =>
      Promise.all([
        readSource(project, "index.html"),
        previewDependencies(project.path, "index.html"),
        store.document(project),
      ]).catch(() => null);
    const saved = await read();
    if (!saved) return null;
    const [source, dependencies, document] = saved;
    const mixStamp = trackMixStamp(document);
    const scenesMix = trackMixStamp({
      ...document,
      timelines: { ...document.timelines, "index.html": page.settings },
    });
    if (
      dependencies === null ||
      scenesMix !== page.mixStamp ||
      !(await onlyCaptionsChanged(
        project,
        source.content,
        page.dependencies,
        dependencies,
      ))
    )
      return null;
    const before = await loadedSounds(project, page);
    const after =
      before &&
      (await sounding(
        project,
        source.content,
        document.timelines["index.html"] ?? emptyTimelineSettings(),
      ));
    const sounds = after && savedSounds(before, after);
    if (!sounds) return null;
    const now = await read();
    if (
      !now ||
      now[0].version !== source.version ||
      now[1] !== dependencies ||
      trackMixStamp(now[2]) !== mixStamp
    )
      return again ? playedSounds(project, page, false) : null;
    const signature = sameSounds(before, after)
      ? page.mix.signature
      : `sound:${createHash("sha256").update(source.version).update(mixStamp).digest("hex")}`;
    return {
      version: source.version,
      signature,
      mix:
        before.page === after.page && dependencies === page.dependencies
          ? { ...page.mix, signature }
          : null,
      sounds,
    };
  };
  /** The layouts that take a playing page to the saved timeline, or null when it changed more. */
  const scenesOf = async (project: Project, page: PageSource) => {
    const read = () =>
      Promise.all([
        readSource(project, "index.html"),
        previewDependencies(project.path, "index.html"),
        store.document(project),
      ]).catch(() => null);
    const [saved, again] = [await read(), await read()];
    if (!saved || !again) return null;
    const [{ content: source, version }, dependencies, document] = saved;
    const mixStamp = trackMixStamp(document);
    if (
      dependencies === null ||
      dependencies !== page.dependencies ||
      mixStamp !== page.mixStamp ||
      again[0].version !== version ||
      again[1] !== dependencies ||
      trackMixStamp(again[2]) !== mixStamp
    )
      return null;
    const shown = (page.layouts ??= sceneLayouts(page.source));
    const layouts = shown && sceneLayouts(source);
    const layout = layouts && sceneLayoutUpdate(shown, layouts);
    if (!layout) return null;
    const signature = `scene:${createHash("sha256").update(version).update(mixStamp).digest("hex")}`;
    return {
      next: { source, dependencies, mixStamp, signature, layouts },
      reply: { version, signature, layout } satisfies PreviewScenes,
    };
  };
  // Keep the compiler's decision outside authored HTML. The upstream cache's write
  // hook supplies the final, stable response bytes, including all augmentations.
  type TimingBuild = { allowed?: boolean; signature?: string };
  const timingBuild = new AsyncLocalStorage<TimingBuild>();
  const timingPolicies = new Set<string>();
  const eligiblePreviews = new Set<string>();
  /** Each use renews an approval: the compiled cache keeps the pages it serves and never approves them again. */
  const approved = (approvals: Set<string>, key: string) =>
    approvals.delete(key) && !!approvals.add(key);
  const previewContext: MiddlewareHandler = (_c, next) =>
    timingBuild.getStore() ? next() : timingBuild.run({}, next);
  api.use("/projects/:id/preview", previewContext);
  api.use("/projects/:id/preview/*", previewContext);
  // On Cutroom's own origin a project file is data for the editor to read. Opened as a
  // document it gets an opaque origin and runs no script, so authored HTML or SVG cannot reach
  // the workspace API. A preview capability replaces this policy with its own.
  const inertDocument: MiddlewareHandler = async (c, next) => {
    await next();
    c.header("Content-Security-Policy", "sandbox");
  };
  api.use("/projects/:id/preview", inertDocument);
  api.use("/projects/:id/preview/*", inertDocument);
  api.use("/projects/:id/preview/*", async (c, next) => {
    await next();
    const destination = c.req.header("Sec-Fetch-Dest");
    if (
      (destination !== "video" && destination !== "audio") ||
      !c.res.ok ||
      c.req.query("hf-proxy") !== undefined
    )
      return;
    const file = requestSubPath(c.req.url, "projects/:id/preview");
    if (!file || !/\.(?:mp4|mov|m4v|m4a)$/i.test(file)) return;
    const path = await projectPath(await store.get(c.req.param("id")), file);
    c.res = await playbackSound(path, c.res);
  });
  // Upstream signs the project, then compiles. A body compiled from files that changed in
  // between must not carry the older signature's ETag: after an undo back to that version,
  // a browser revalidating with it would get a 304 and keep showing the newer picture.
  const unstampStaleCompile: MiddlewareHandler = async (c, next) => {
    await next();
    const signed = timingBuild.getStore()?.signature;
    if (c.res.status !== 200 || !signed || !c.res.headers.has("ETag")) return;
    const project = await store.get(c.req.param("id") ?? "");
    if ((await createProjectSignatureAsync(project.path)) === signed) return;
    c.res.headers.delete("ETag");
    c.res.headers.set("Cache-Control", "no-store");
  };
  api.use("/projects/:id/preview", unstampStaleCompile);
  api.use("/projects/:id/preview/comp/*", unstampStaleCompile);
  api.use("/projects/:id/preview/*", async (c, next) => {
    if (c.req.method !== "GET") return next();
    const composition = requestSubPath(c.req.url, "projects/:id/preview");
    if (
      !composition ||
      composition.startsWith("comp/") ||
      !/\.html?$/i.test(composition)
    )
      return next();
    // Studio's raw .htm validator only tracks the source file. A scene or image can
    // resolve differently when a sibling file appears without editing this file.
    const ifNoneMatch = c.req.header("Range")
      ? undefined
      : c.req.header("If-None-Match");
    if (ifNoneMatch) {
      const headers = new Headers(c.req.raw.headers);
      headers.delete("If-None-Match");
      c.req.raw = new Request(c.req.url, { headers, signal: c.req.raw.signal });
    }
    await next();
    if (c.res.status !== 200) return;
    let rewritten: string | undefined;
    if (!c.res.headers.has("Content-Encoding")) {
      const html = await c.res.clone().text();
      const { path } = await store.get(c.req.param("id"));
      const rebased = rebasePreviewSceneSources(
        rebaseSceneMediaSources(
          rebaseSceneImageDeclarations(html, path, composition),
          path,
          composition,
        ),
        path,
        composition,
      );
      if (rebased !== html) rewritten = rebased;
    }
    if (rewritten === undefined) {
      if (!ifNoneMatch || ifNoneMatch !== c.res.headers.get("ETag")) return;
      c.res = new Response(null, { status: 304 });
    } else {
      c.res = new Response(rewritten, c.res);
      c.res.headers.delete("ETag");
      c.res.headers.delete("Last-Modified");
      c.res.headers.set("Cache-Control", "no-store");
    }
    c.res.headers.delete("Content-Length");
    c.res.headers.delete("Accept-Ranges");
  });
  api.use("/projects/:id/preview/comp/*", async (c, next) => {
    const raw = c.req.query("variables");
    if (!raw) return next();
    let values: unknown;
    try {
      values = JSON.parse(raw);
    } catch {
      return next(); // Studio reports malformed JSON.
    }
    const overrides = z.record(z.string(), z.unknown()).safeParse(values);
    if (!overrides.success) return next();
    const project = await store.get(c.req.param("id"));
    const composition = requestSubPath(c.req.url, "projects/:id/preview/comp");
    if (composition === null) return next();
    const rebased = rebaseImageOverrides(
      project.path,
      composition,
      overrides.data,
    );
    if (rebased === overrides.data) return next();
    const url = new URL(c.req.url);
    url.searchParams.set("variables", JSON.stringify(rebased));
    c.req.raw = new Request(url, c.req.raw);
    return next();
  });
  const subscribers = new Set<(change: FileChange) => void>();
  const watchers = new Map<
    string,
    { users: number; ready: Promise<ReturnType<typeof watch>> }
  >();
  let disposed = false;
  const pendingSettles = new Map<string, () => void>();
  const announced = new Map<string, string>();
  /** Per file: reads started, the newest read announced, and the announcements in order. */
  const reads = new Map<
    string,
    { started: number; announced: number; queue: Promise<void> }
  >();
  const signProject = async (dir: string) => {
    let fingerprint: string | undefined;
    const signature = await createProjectSignatureAsync(
      dir,
      undefined,
      undefined,
      (value) => {
        fingerprint = value;
      },
    );
    return { signature, fingerprint };
  };
  const signatures = new Map<string, ReturnType<typeof signProject>>();
  const thumbnails = createThumbnailRenderer();
  const renderIndex = createRenderIndex();
  let openWindows = 0;
  // A delayed render must not combine the requested range and sidecars with a later edit.
  const queue = new ExportQueue(async (id, composition) => {
    const project = await store.get(id);
    const [source, document] = await Promise.all([
      readSource(project, composition),
      store.document(project),
    ]);
    // A timeline can use media the project walk skips, including links and prior renders.
    const media = new Set<string>();
    for (const path of await playedCompositions(project.path, composition)) {
      const page =
        path === composition ? source : await readSource(project, path);
      includeTimelineMedia(media, path, page.content);
    }
    return JSON.stringify([
      source.version,
      document.timelines[composition],
      trackMixStamp(document),
      await exportDependencies(project.path, composition, source.content).catch(
        (cause: unknown) => {
          throw new Error(
            "Could not verify the queued export's files. Check the project and export again.",
            { cause },
          );
        },
      ),
      await projectFileVersions(project, media),
    ]);
  });
  const renders = createRenderWorkers({
    queue,
    ...renderCacheConfig(),
    releaseMemory: () => thumbnails.release(),
    prepareMattes: async ({ projectId, ...input }) =>
      mattes
        ? prepareMatteExport({
            ...input,
            project: await store.get(projectId),
            mattes,
          })
        : null,
    prepareRampRuns: async ({ projectId, ...input }) =>
      media
        ? prepareRampExport({
            ...input,
            project: await store.get(projectId),
            media,
          })
        : null,
    legacyScratchDir: join(store.dataDir, "scratch"),
    gpu:
      process.env.CUTROOM_EXPORT_GPU === "0"
        ? undefined
        : () =>
            probeNvenc().then((works) => {
              console.info(
                works
                  ? "Exports drawn from their sources encode with NVENC."
                  : "No working NVENC encoder, so exports encode with libx264.",
              );
              return works;
            }),
    workload: async (id, composition, sourceOverride, sound) => {
      const { parsed, timeline } = await readComposition(id, composition);
      // The document the browsers render, which an export may have narrowed.
      const html = sourceOverride ?? parsed.html;
      return {
        durationFrames: timeline.duration,
        fps: timeline.fps,
        timedMedia: isTimelinePath(composition)
          ? timedCaptureMedia(html, sound)
          : undefined,
      };
    },
    indexOutput: async (id, path, staged) =>
      renderIndex.record(await store.get(id), path, staged),
    sourceOverrides: async (id, composition, sources) => {
      const mixed = await readTrackMix(
        store,
        await store.get(id),
        composition,
        sources,
      );
      return {
        ...sources,
        ...Object.fromEntries(mixed.map(({ path, html }) => [path, html])),
        ...layerSources.getStore(),
      };
    },
  });
  const resolveJobs = createResolveJobs(queue);
  const resolveScope = new AsyncLocalStorage<string>();
  const checkResolveJob = (projectId: string) => {
    const job = resolveJobs.active(projectId)?.state;
    if (job && job.jobId !== resolveScope.getStore())
      throw new HttpError(
        409,
        `Export "${job.name}" is ${job.stage === "Queued" ? "queued" : "running"}. Wait for it or cancel it with export_cancel using jobId "${job.jobId}".`,
      );
  };
  const exportRequest = new AsyncLocalStorage<() => ExportRequest>();
  /** The project being linted, and the timeline the editor shows; unset lints every one in full. */
  const lintScope = new AsyncLocalStorage<{
    projectId: string;
    open: string | undefined;
  }>();
  setMediaHeaderReader(mediaHeader);
  const linter = createLinter();
  const compiler = createPreviewCompiler();
  const timelineLints = new Map<
    string,
    { hash: string; result: Awaited<ReturnType<typeof lintHyperframeHtml>> }
  >();
  type ProjectLintResults = Awaited<
    ReturnType<typeof linter.project>
  >["results"];
  const fullLints = new Map<
    string,
    { signature: string; promise: Promise<ProjectLintResults> }
  >();
  /** One timeline's own lint, kept until its markup or project settings change. */
  const lintTimelineFile = async (
    dir: string,
    file: string,
    settingsHash: string,
  ) => {
    const html = await readFile(join(dir, file), "utf8");
    const hash = createHash("sha256")
      .update(settingsHash)
      .update(html)
      .digest("hex");
    const key = `${dir}\0${file}`;
    const known = timelineLints.get(key);
    if (known?.hash === hash) return known.result;
    const result = await linter.html(html, {
      filePath: join(dir, file),
      compSrcPath: file,
      host: "studio",
    });
    timelineLints.set(key, { hash, result });
    return result;
  };
  /** A composition's timeline and frame size, as the editor reads them, for an export. */
  const readComposition = async (projectId: string, composition: string) => {
    const project = await store.get(projectId);
    const [source, document] = await Promise.all([
      readSource(project, composition),
      store.document(project),
    ]);
    const scope = compositionScope(composition);
    const { lengths, sizes } = await mediaFacts(
      project,
      composition,
      mediaSources(source.content, scope),
    );
    const parsed = parseComposition(
      source.content,
      document.timelines[composition] ?? emptyTimelineSettings(),
      { scope, mediaLengths: lengths },
    );
    const { timeline, root } = parsed;
    // The preview and frame capture render a composition without a size at 1920 x 1080.
    const size = (name: string, fallback: number) => {
      const pixels = Math.floor(Number(root.attrs[name]));
      return Number.isSafeInteger(pixels) && pixels > 0 ? pixels : fallback;
    };
    let declared:
      ReturnType<typeof sourceVariables>["declarations"] | undefined;
    const declarations = () =>
      (declared ??= sourceVariables(source.content, scope).declarations);
    /** Overrides for this composition's declarations, without those that equal a default. */
    const variables = async (values: VariableValues | undefined) => {
      if (!values) return undefined;
      try {
        return await checkProjectVariableValues(
          project,
          composition,
          values,
          declarations(),
        );
      } catch (error) {
        if (error instanceof VariableError)
          throw new HttpError(422, error.message);
        throw error;
      }
    };
    /** The files of these clips the preview draws nothing for, with each image variable at its override or default. */
    const undrawn = (clips: readonly Clip[], values?: VariableValues) =>
      undrawnClipFiles(project, composition, clips, declarations, values);
    return {
      parsed,
      timeline,
      sizes,
      size: {
        width: size("data-width", 1920),
        height: size("data-height", 1080),
      },
      variables,
      declarations,
      undrawn,
    };
  };
  /** A composition named by a caller, as the project path the timeline routes use. */
  const exportedComposition = (requested: string | undefined) => {
    const composition = posix
      .normalize(requested ?? "index.html")
      .replace(/^\/+/, "");
    if (composition === ".." || composition.startsWith("../"))
      throw new HttpError(400, "The composition must be inside the project.");
    return composition;
  };
  api.post("/projects/:id/export", async (c) => {
    const input = ExportStartSchema.parse(await c.req.json());
    const project = await store.get(c.req.param("id"));
    const composition = exportedComposition(input.composition);
    const { format } = input;
    if (format === "resolve") {
      const settings =
        input.range === undefined
          ? (await store.document(project)).timelines[composition]
          : undefined;
      const range =
        input.range ?? (settings ? defaultExportRange(settings) : "timeline");
      if (range !== "timeline")
        throw new HttpError(
          400,
          input.range === undefined
            ? 'In and Out are marked, and a DaVinci Resolve export covers the whole timeline. Pass range: "timeline" to export all of it, or choose another format to export In to Out.'
            : 'A DaVinci Resolve export covers the whole timeline. Pass range: "timeline", or choose another format to export a range.',
        );
      checkResolveJob(project.id);
      const running = renders.active(project.id);
      if (running)
        throw new HttpError(
          409,
          `Export "${running.name}" is ${running.stage === "Queued" ? "queued" : "running"}. Wait for it or cancel it with export_cancel using jobId "${running.id}".`,
        );
      const requestUrl = c.req.url;
      // Authorization belongs to the admitted package, including layers after the client leaves.
      const headers = new Headers(c.req.raw.headers);
      headers.delete(AGENT_HEADER);
      const name = compositionExportName(project.name, composition);
      const job = resolveJobs.start(
        project.id,
        composition,
        name,
        ({ jobId, signal, update }) =>
          resolveScope.run(jobId, async () => {
            signal.throwIfAborted();
            const { timeline, size, variables, declarations, parsed } =
              await readComposition(project.id, composition);
            const overrides = await variables(input.variables);
            const images = new Map<string, string>();
            for (const variable of declarations()) {
              if (variable.type !== "image") continue;
              const value =
                overrides?.[variable.id] ?? variableDefaultValue(variable);
              if (typeof value === "string" && value)
                images.set(variable.id, value);
            }
            // Ramp runs the viewer already made are shared, and kept until the package is written.
            const pins = media?.rampPins();
            /** The frames each layer draws. */
            let drawn: number[] | undefined;
            const result = await exportResolve(
              {
                project,
                composition,
                name,
                timeline,
                size,
                images,
              },
              {
                directory: input.directory,
                folder: input.filename,
                copyMedia: input.copyMedia,
                signal,
                onStage: update,
                rampRun: media
                  ? async (path, run, frames) => {
                      update("Preparing ramp audio");
                      const result = await media.rampRun(
                        project,
                        path,
                        run,
                        frames,
                        pins,
                        true,
                      );
                      return result.available || (await result.pending)
                        ? media.rampRunFile(project, result.key)
                        : null;
                    }
                  : undefined,
                // Each layer is an ordinary MOV render job, so the editor shows its progress.
                render: async (layer, output, index, layers, scenesHeard) => {
                  const stage = `Rendering layer ${index + 1} of ${layers.length}`;
                  drawn ??= await Promise.all(
                    layers.map(async (each) => {
                      const { clips, start, end } = each;
                      const scenes = new Set(
                        clips.filter(isScene).map(({ id }) => id),
                      );
                      const held =
                        clips.some(({ captions }) => captions) &&
                        (await heldCaptions(
                          layerHtml(parsed, each, scenes),
                          project.path,
                          undefined,
                          { start, end },
                          timeline.fps,
                        ));
                      return held ? held.frames.length : end - start;
                    }),
                  );
                  const progress = (percent: number) =>
                    layerProgress(drawn!, index, percent);
                  update(stage, progress(0));
                  const started = await layerSources.run(
                    {
                      [resolve(project.path, composition)]: layerHtml(
                        parsed,
                        layer,
                        scenesHeard,
                      ),
                    },
                    () =>
                      api.request(
                        new URL(
                          `/projects/${encodeURIComponent(project.id)}/render`,
                          requestUrl,
                        ),
                        {
                          method: "POST",
                          headers,
                          body: JSON.stringify({
                            format: "mov",
                            quality: "high",
                            fps: `${timeline.fps.num}/${timeline.fps.den}`,
                            ...(composition !== "index.html" && {
                              composition,
                            }),
                            ...(overrides &&
                              Object.keys(overrides).length && {
                                variables: overrides,
                              }),
                            cutroom: {
                              ...output,
                              range: { start: layer.start, end: layer.end },
                              gpu: false,
                            },
                          }),
                        },
                      ),
                  );
                  if (!started.ok)
                    throw new HttpError(
                      started.status === 409 ? 409 : 500,
                      await started.text(),
                    );
                  const { jobId, outputPath } = z
                    .object({ jobId: z.string(), outputPath: z.string() })
                    .parse(await started.json());
                  const job = renders.get(jobId);
                  if (!job)
                    throw new Error("The Resolve layer job was not found.");
                  while (job.status === "rendering") {
                    if (signal.aborted) {
                      await job.cancel();
                      if (snapshot(job).status !== "failed")
                        signal.throwIfAborted();
                    }
                    update(
                      job.stage ? `${stage}: ${job.stage}` : stage,
                      progress(job.progress),
                    );
                    if (job.status === "rendering") await Bun.sleep(250);
                  }
                  if (job.status === "complete") return outputPath;
                  throw new HttpError(
                    500,
                    `The ${output.filename} layer did not render: ${(job.error ?? job.status).replace(/\.*$/, ".")}`,
                  );
                },
                indexOutput: (path, staged) =>
                  renderIndex.record(project, path, staged),
              },
            ).finally(() => pins?.release());
            return result;
          }),
      );
      if (c.req.query("background") === "1") {
        await queue.captured(project.id);
        return c.json({ jobId: job.state.jobId }, 202);
      }
      return c.json(
        await job.done.catch((error: unknown) => {
          if (job.state.status === "cancelled")
            throw new HttpError(409, "The Resolve export was stopped.");
          throw error;
        }),
      );
    }
    const { timeline, size, variables } = await readComposition(
      project.id,
      composition,
    );
    const overrides = await variables(input.variables);
    const output = exportSize(input.size, size);
    if ("problem" in output) throw new HttpError(400, output.problem);
    const fps = exportFps(
      format,
      input.fps ? { num: input.fps, den: 1 } : timeline.fps,
    );
    const choice = input.range ?? defaultExportRange(timeline);
    let frames;
    try {
      frames =
        typeof choice === "string" ? exportRange(timeline, choice) : choice;
    } catch (error) {
      throw new HttpError(
        400,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (frames.end > timeline.duration)
      throw new HttpError(400, "In and Out must be inside the timeline.");
    const directory =
      input.directory ?? (await projectStatePath(project, "renders", true));
    if (!isAbsolute(directory))
      throw new HttpError(400, "Enter an absolute output folder.");
    const suggestion = exportFilename(
      compositionExportName(project.name, composition),
      format,
      input.scene,
    );
    const filename = input.filename ?? suggestion;
    // Enter the dialog's route with the caller's identity. It owns destination validation and registration.
    return api.request(
      new URL(`/projects/${encodeURIComponent(project.id)}/render`, c.req.url),
      {
        method: "POST",
        headers: c.req.raw.headers,
        body: JSON.stringify({
          format,
          gifLoop: format === "gif" ? input.gifLoop : undefined,
          quality: input.quality,
          fps: `${fps.num}/${fps.den}`,
          ...(input.maxBitrate && { maxBitrate: `${input.maxBitrate}M` }),
          ...(output.resolution && { resolution: output.resolution }),
          ...(composition !== "index.html" && { composition }),
          ...(overrides &&
            Object.keys(overrides).length && { variables: overrides }),
          cutroom: {
            directory,
            filename,
            automaticName: input.filename === undefined,
            range: choice === "timeline" ? null : frames,
            gpu: input.gpu,
            loudness: input.loudness,
            gifTransparent: input.gifTransparent,
            chapters: input.chapters,
            captions: input.captions,
            stems: input.stems,
            scene: input.scene,
            angles: input.angles,
            includeOverlays: input.includeOverlays,
          },
        }),
      },
    );
  });
  // A still is the review-note frame capture, kept beside the project's exports.
  api.post("/projects/:id/still", async (c) => {
    const input = z
      .union([StillFrameRequestSchema, StillRequestSchema])
      .parse(await c.req.json());
    const project = await store.get(c.req.param("id"));
    const composition = exportedComposition(input.composition);
    const { timeline, undrawn } = await readComposition(
      project.id,
      composition,
    );
    let time: number;
    let timecode: string;
    if ("frame" in input) {
      if (input.frame >= timeline.duration)
        throw new HttpError(400, "Choose a frame inside the composition.");
      time = frameTime(input.frame, timeline.fps);
      timecode = formatTimecode(input.frame, timeline.fps);
    } else {
      ({ time, timecode } = input);
    }
    const shown = picturesAt(
      timeline.clips,
      Math.floor((time * timeline.fps.num) / timeline.fps.den + 1e-6),
    );
    // The capture leaves such a clip out of the picture; a saved frame never does.
    const { missing, web } = await undrawn(shown);
    if (missing.length)
      throw new HttpError(
        422,
        `Restore these offline files before saving this frame: ${missing.join(", ")}.`,
      );
    if (web.length)
      throw new HttpError(
        422,
        `Download these web files before saving this frame: ${web.join(", ")}.`,
      );
    if (mattes && shown.some((clip) => clip.background)) {
      const status = await mattes.status(project);
      const waits = shown.flatMap((clip) => {
        const background = clipBackground(
          status,
          composition,
          clip,
          timeline.fps,
        );
        const wait = background && cutoutWait(background);
        return wait ? [`${clip.src}: ${wait}`] : [];
      });
      if (waits.length)
        throw new HttpError(
          409,
          `This frame cannot show the cutout yet (${waits.join("; ")}). Save it once the background is removed.`,
        );
    }
    const frame = await api.request(
      new URL(
        `/projects/${encodeURIComponent(project.id)}/thumbnail/${encodeURIComponent(composition)}?${new URLSearchParams({ t: String(time), format: "png", output: "source" })}`,
        c.req.url,
      ),
      { headers: c.req.raw.headers },
    );
    if (!frame.ok)
      throw new HttpError(
        frame.status === 404 ? 404 : 500,
        `The frame could not be captured: ${await frame
          .clone()
          .json()
          .then(
            (body: unknown) =>
              z.object({ error: z.string() }).parse(body).error,
          )
          .catch(() => frame.text())}`,
      );
    const directory = await projectStatePath(project, ".cutroom/renders", true);
    await mkdirWithinProjectAsync(project.path, directory);
    const name = exportFilename(project.name).replace(
      /\.mp4$/,
      ` ${timecode.replaceAll(":", "-")}.png`,
    );
    const png = new Uint8Array(await frame.arrayBuffer());
    for (;;) {
      const filename = await nextExportName(directory, name);
      const path = join(directory, filename);
      try {
        await writeFile(path, png, { flag: "wx" });
        return c.json({ path, filename });
      } catch (error) {
        // Two clients can capture the same frame together. Retry the name, not the render.
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        ))
          throw error;
      }
    }
  });
  api.use("/projects/:id/render", async (c, next) => {
    await next();
    if (c.req.method === "POST" && c.res.ok)
      await queue.captured(c.req.param("id"));
  });
  // Extend Studio's one job registry, progress stream and cancel route with Cutroom's output intent.
  api.use("/projects/:id/render", async (c, next) => {
    if (c.req.method !== "POST") return next();
    const body = await c.req.json<unknown>().catch(() => ({}));
    const { cutroom } = z
      .object({ cutroom: ExportOptionsSchema.optional() })
      .parse(body);
    if (!cutroom) return next();
    const request = z
      .object({
        format: ExportFormatSchema,
        fps: z.union([z.string(), z.number()]),
        resolution: z.string().optional(),
        composition: z.string().optional(),
      })
      .safeParse(body);
    if (!request.success)
      throw new HttpError(
        400,
        "Named exports choose MP4, MOV, WebM, GIF or WAV, and a frame rate.",
      );
    const { format, composition, resolution } = request.data;
    if (extname(cutroom.filename).slice(1).toLowerCase() !== format)
      throw new HttpError(
        400,
        `Name ${withArticle(format.toUpperCase())} export with .${format}.`,
      );
    if (!isAbsolute(cutroom.directory))
      throw new HttpError(400, "Enter an absolute output folder.");
    if (cutroom.loudness !== undefined && format === "gif")
      throw new HttpError(400, "A GIF has no sound to deliver at a loudness.");
    if (cutroom.stems && format !== "wav")
      throw new HttpError(400, "Stems need a WAV export.");
    if (cutroom.scene && cutroom.angles)
      throw new HttpError(400, "Choose either a scene or multiple angles.");
    if ((cutroom.scene || cutroom.angles) && format === "wav")
      throw new HttpError(400, "Choose a video format to override the scene.");
    if (format === "wav" && (cutroom.chapters || cutroom.captions))
      throw new HttpError(
        400,
        "Chapters and captions files need a video export.",
      );
    const project = await store.get(c.req.param("id"));
    const source = exportedComposition(composition);
    const entry = resolve(project.path, source);
    const angles = cutroom.angles;
    const frozen =
      angles &&
      (await store.serializeMutation(project, async () => {
        const base = await readComposition(project.id, source);
        const available = availableAngles(base.timeline);
        if (
          !base.timeline.clips.some((clip) => clip.scene || clip.sceneSteps) ||
          angles.some((angle) => !available.includes(angle))
        )
          throw new HttpError(400, "Choose angles on this timeline.");
        const sources: Record<string, string> = { [entry]: base.parsed.html };
        const played = await playedCompositions(project.path, source);
        for (const path of played)
          if (path !== source)
            sources[resolve(project.path, path)] = (
              await readSource(project, path)
            ).content;
        const mixed = await readTrackMix(store, project, played, sources);
        for (const { path, html } of mixed)
          if (path in sources) sources[path] = html;
        return {
          base,
          sources,
          mix: mixed.find((item) => item.path === entry),
          captions:
            cutroom.captions &&
            (await placedCaptions(project, source, base.parsed, true)),
        };
      }));
    const {
      parsed,
      timeline,
      sizes,
      size: composed,
      variables,
      undrawn,
    } = frozen?.base ?? (await readComposition(project.id, source));
    // Every override must fit its declaration; the render route only checks that they are an object.
    const overrides = z
      .object({ variables: VariableValuesSchema.optional() })
      .safeParse(body);
    if (!overrides.success)
      throw new HttpError(400, formatValidationError(overrides.error));
    const values = await variables(overrides.data.variables);
    const scene =
      cutroom.scene &&
      sceneExport(
        parsed,
        cutroom.scene,
        composed,
        sizes,
        cutroom.includeOverlays,
      );
    const { missing } = frozen
      ? { missing: [] }
      : await undrawn(
          format === "wav"
            ? timeline.clips.filter((clip) => clip.hasAudio)
            : (scene?.clips ?? timeline.clips),
          values,
        );
    if (missing.length)
      throw new HttpError(
        422,
        `Restore these offline files before exporting: ${missing.join(", ")}.`,
      );
    const rate = parseFps(request.data.fps);
    if (!rate.ok) throw new HttpError(400, "Choose a valid frame rate.");
    // The render route plays GIF at 30 fps at most; the range follows the rate it renders.
    const fps = format === "wav" ? timeline.fps : exportFps(format, rate.value);
    const size = (["project", "1080p", "4k"] as const)
      .map((choice) => exportSize(choice, composed))
      .find((size) => !("problem" in size) && size.resolution === resolution);
    if (!size || "problem" in size)
      throw new HttpError(
        400,
        `${resolution} doesn't fit this ${composed.width} × ${composed.height} composition. Choose its own size, 1080p or 4K.`,
      );
    if (cutroom.range && cutroom.range.end > timeline.duration)
      throw new HttpError(400, "In and Out must be inside the timeline.");
    const range =
      cutroom.range && retimeFrames(cutroom.range, timeline.fps, fps);
    if (range && range.end <= range.start)
      throw new HttpError(
        400,
        `In to Out is shorter than one frame at ${Number((fps.num / fps.den).toFixed(3))} fps.`,
      );
    const defaultDirectory = await projectStatePath(project, "renders", true);
    if (cutroom.directory === defaultDirectory)
      await mkdirWithinProjectAsync(project.path, defaultDirectory);
    const directory = await exportFolder(cutroom.directory);
    const frames = cutroom.range ?? { start: 0, end: timeline.duration };
    const sidecars: {
      kind: "chapters" | "captions";
      text: string;
      notes?: string[];
    }[] = [];
    const sourceSnapshot: Record<string, string> = frozen?.sources ?? {};
    if (!frozen && (scene || cutroom.captions))
      sourceSnapshot[resolve(project.path, source)] =
        scene?.html ?? parsed.html;
    if (cutroom.chapters) {
      const notes: string[] = [];
      sidecars.push({
        kind: "chapters",
        text: chaptersText(timeline, frames, notes),
        notes,
      });
    }
    if (cutroom.captions) {
      const placed =
        frozen?.captions ||
        (await placedCaptions(project, source, parsed, true));
      if (!placed.length) throw new HttpError(400, noCaptions);
      for (const { file, content } of placed)
        sourceSnapshot[resolve(project.path, file)] = content;
      const seconds = {
        start: toSeconds(frames.start, timeline.fps),
        end: toSeconds(frames.end, timeline.fps),
      };
      const transcripts = new Set(
        placed.map(({ captions }) => captions.transcriptId),
      );
      const cues = [...transcripts]
        .flatMap((id) =>
          transcriptCues(
            placed.filter(({ captions }) => captions.transcriptId === id),
            seconds,
          ),
        )
        .sort((a, b) => a.start - b.start);
      if (!cues.length) throw new HttpError(400, "No captions in this range.");
      sidecars.push({
        kind: "captions",
        text: formatSubtitles(cues, "srt"),
      });
    }
    // Choose names immediately before registering the job. No await may separate the two.
    const choose = await exportNames(directory, renders.reservedNames);
    const selectName = (requested: string) => {
      const filename = choose(requested, cutroom);
      if (filename !== requested && !angles && !cutroom.automaticName)
        throw new HttpError(
          409,
          `${join(directory, requested)} already exists or is reserved by another export. Choose another filename, such as "${filename}".`,
        );
      return filename;
    };
    const destination = (requested: string) => {
      const filename = selectName(requested);
      const companion = sidecarNames(filename, cutroom);
      return {
        filename,
        sidecars: sidecars.map(({ kind, ...file }) => ({
          ...file,
          filename: companion[kind]!,
        })),
      };
    };
    if (format === "wav") {
      const clips = clipStems(timeline);
      const problem = cutroom.stems && stemProblem(timeline, clips);
      if (problem) throw new HttpError(400, problem);
      const cacheDir = await projectStatePath(
        project,
        ".cutroom/cache/loudness",
        true,
      );
      checkResolveJob(project.id);
      const filename = selectName(cutroom.filename);
      const job = renders.start(
        {
          project: { id: project.id, dir: project.path, title: project.name },
          jobId: crypto.randomUUID(),
          composition: source,
          outputPath: join(directory, filename),
          format,
          fps,
          quality: "standard",
          variables: values,
        },
        {
          ...cutroom,
          directory,
          filename,
          range,
          sourceSnapshot: { [resolve(project.path, source)]: parsed.html },
          wav: {
            mix: {
              cacheDir,
              durationFrames: timeline.duration,
              clips,
            },
            stems: sidecarNames(filename, cutroom).stems,
          },
        },
      );
      return c.json({
        jobId: job.id,
        status: job.status,
        outputPath: job.outputPath,
        files: job.files,
      });
    }
    const layouts = (clips: typeof timeline.clips) =>
      new Map(
        clips.flatMap((clip) =>
          clip.sceneSteps ? [[clip.id, clip.sceneSteps] as const] : [],
        ),
      );
    const passes: ExportRequest["passes"] = frozen ? [] : undefined;
    if (frozen && passes && angles) {
      for (const angle of angles) {
        const filename =
          angle === "cut"
            ? cutroom.filename
            : exportFilename(
                cutroom.filename.slice(0, -extname(cutroom.filename).length),
                format,
                angle,
              );
        let html = frozen.sources[entry]!;
        let clips = timeline.clips;
        let error: string | undefined;
        try {
          if (angle !== "cut") {
            const variant = sceneExport(
              parsed,
              angle,
              composed,
              sizes,
              cutroom.includeOverlays,
            );
            clips = variant.clips;
            html = frozen.mix
              ? applyTrackMix(
                  parseComposition(variant.html, frozen.mix.settings, {
                    scope: compositionScope(source),
                    mediaLengths: frozen.mix.lengths,
                  }),
                )
              : variant.html;
          }
          const { missing } = await undrawn(clips, values);
          if (missing.length)
            error = `Restore these offline files before exporting: ${missing.join(", ")}.`;
        } catch (problem) {
          error = problem instanceof Error ? problem.message : String(problem);
        }
        passes.push({
          angle,
          filename,
          html,
          heldLayouts: layouts(clips),
          error,
        });
      }
    }
    await exportRequest.run(
      () => ({
        ...cutroom,
        ...(passes
          ? {
              passes: passes.map((pass) => ({
                ...pass,
                ...destination(pass.filename),
              })),
            }
          : destination(cutroom.filename)),
        sourceSnapshot,
        frozen: frozen && {
          durationFrames: timeline.duration,
          fps: timeline.fps,
        },
        heldLayouts: layouts(scene?.clips ?? timeline.clips),
        directory,
        range,
        checkRange:
          format === "gif"
            ? undefined
            : (range ?? {
                start: 0,
                // A whole export renders the authored length, which can end between frames.
                end: parsed.rootDurationAuthored
                  ? toFrames(Number(parsed.root.attrs["data-duration"]), fps)
                  : retimeFrames(frames, timeline.fps, fps).end,
              }),
        size: { width: size.width, height: size.height },
        closableWindow: openWindows > 0 && !!c.req.header(AGENT_HEADER),
        retimed: fps.num * timeline.fps.den !== timeline.fps.num * fps.den,
      }),
      next,
    );
    if (c.res.ok) {
      const started = z
        .object({ jobId: z.string(), status: z.string() })
        .parse(await c.res.json());
      const job = renders.get(started.jobId);
      c.res = c.json({
        ...started,
        outputPath: job?.outputPath ?? join(directory, cutroom.filename),
        files: job?.files,
        angles: job?.angles,
      });
    }
  });
  const previewKeys = new Map<string, string>();
  const isolatedPreview = (projectId: string, previewUrl: string) => {
    let key = previewKeys.get(projectId);
    if (!key) {
      key = crypto.randomUUID();
      previewKeys.set(projectId, key);
    }
    const url = new URL(previewUrl);
    const previewPath = `/api/projects/${encodeURIComponent(projectId)}/preview`;
    if (
      url.pathname !== previewPath &&
      !url.pathname.startsWith(`${previewPath}/`)
    )
      throw new Error("Frame capture requires the project's preview URL.");
    url.pathname = url.pathname.replace(
      previewPath,
      `/api/isolated/${key}/preview`,
    );
    return url.href;
  };
  /** Another timeline is bundled as index.html is. A template holds a scene, even at the project's root. */
  const bundledTimeline = async (
    project: { path: string },
    composition: string,
  ) =>
    composition !== "index.html" &&
    (await listTimelines(project)).includes(composition) &&
    readFile(join(project.path, composition), "utf8").then(
      (html) => !isTemplateEntry(html),
      () => false,
    );
  /** Points a preview at a composition; a scene previews as its own document, as Studio's drill-in does. */
  const previewComposition = async (
    url: URL,
    projectId: string,
    composition: string,
  ) => {
    url.pathname = `/api/projects/${encodeURIComponent(projectId)}/preview`;
    if (composition === "index.html") return;
    if (await bundledTimeline(await store.get(projectId), composition))
      url.searchParams.set("entry", composition);
    else
      url.pathname += `/comp/${composition.split("/").map(encodeURIComponent).join("/")}`;
  };

  const watchProject = async (project: ResolvedProject) => {
    const current = await store.get(project.id);
    await reviews.observeAssets(current);
    const readMix = () =>
      store.document(current).then(trackMixStamp, (error: unknown) => {
        if (!(error instanceof ProjectDocumentError)) throw error;
      });
    let mix = await readMix();
    const watcher = watch(
      project.dir,
      { recursive: true },
      (_kind, filename) => {
        if (!filename) return;
        const path = filename.replaceAll("\\", "/");
        const parts = path.split("/");
        // An export's staging folder churns thousands of files that never affect the preview.
        if (
          parts.some(
            (part) =>
              ignored.has(part) || part.startsWith(RENDER_STAGING_PREFIX),
          )
        )
          return;
        if (
          parts[0] === ".hyperframes" &&
          !STUDIO_SIGNATURE_MANIFEST_PATHS.some((manifest) => manifest === path)
        )
          return;
        if (affectsProjectSignature(project.dir, join(project.dir, path)))
          signatures.delete(project.dir);
        const key = `${project.id}\0${path}`;
        const absolute = join(project.dir, path);
        const read = async () => {
          const order = reads.get(key) ?? {
            started: 0,
            announced: 0,
            queue: Promise.resolve(),
          };
          reads.set(key, order);
          const sequence = ++order.started;
          try {
            const info = await stat(absolute);
            if (!info.isFile() || info.size > 2_000_000)
              return { sequence, version: null };
            return {
              sequence,
              version: fileContentVersion(await readFile(absolute)),
            };
          } catch (error) {
            if (isMissing(error)) return { sequence, version: null };
            throw error;
          }
        };
        // Two reads of one file can overlap, and announcing waits on review bookkeeping, so
        // announcements run one at a time and a read older than one already announced is dropped.
        const announce = (file: Awaited<ReturnType<typeof read>>) => {
          const order = reads.get(key);
          // The last tab closed while this file was being read.
          if (!order) return Promise.resolve();
          const run = order.queue.then(() => {
            if (file.sequence < order.announced) return;
            order.announced = file.sequence;
            return deliver(file);
          });
          // A failed announcement is reported by its caller and must not stop later ones.
          order.queue = run.catch(() => {});
          return run;
        };
        const deliver = async ({
          version,
        }: Awaited<ReturnType<typeof read>>) => {
          // Both paths below can see one write. Each version is announced once.
          if (version !== null && announced.get(key) === version) return;
          if (version === null) announced.delete(key);
          else announced.set(key, version);
          let mixChanged = false;
          if (path === PROJECT_DOCUMENT_PATH) {
            const next = await readMix();
            if (next !== undefined) {
              mixChanged = next !== mix;
              mix = next;
            }
          }
          const affects = mixChanged || affectsPreview(project.dir, path);
          const change: FileChange = {
            projectId: project.id,
            path,
            version,
            affectsPreview: affects,
            affectedCompositions: affects
              ? await affectedCompositions(
                  project.dir,
                  path,
                  compositionsAffectedBy(project.dir, path),
                )
              : [],
          };
          if (affects) await reviews.observeAssets(await store.get(project.id));
          for (const subscriber of subscribers) subscriber(change);
        };
        const failed = (error: unknown) =>
          console.error("Project watch failed:", error);
        // Outside editors can write a file in several steps, so wait for them to settle.
        pendingSettles.get(key)?.();
        pendingSettles.set(
          key,
          scheduleSettle(path, async () => {
            pendingSettles.delete(key);
            await read().then(announce).catch(failed);
          }),
        );
        // Cutroom's own writes are whole once their receipt exists, so they skip that wait.
        void read()
          .then((file) =>
            file.version !== null && identifyFileWrite(absolute, file.version)
              ? announce(file)
              : undefined,
          )
          .catch(failed);
      },
    );
    watcher.unref();
    watcher.on("error", (error) =>
      console.error(`Cannot watch ${project.title ?? project.id}:`, error),
    );
    return watcher;
  };

  // HyperFrames signs every project file it does not know to skip. Media caches written
  // during a compile would otherwise fail its post-compile check and withhold live timing.
  // The watcher and timing dependencies already treat app state as outside the preview.
  const unsignedAppState = new Map<string, Promise<void>>();
  const resolveProject = async (
    id: string,
  ): Promise<ResolvedProject | null> => {
    const project = await store.get(id).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    });
    if (!project) return null;
    // The upstream preview and animation writers own these fixed paths too.
    for (const path of [
      ".hyperframes",
      ".hyperframes/preview",
      ...STUDIO_SIGNATURE_MANIFEST_PATHS,
    ])
      await projectStatePath(project, path, true);
    let registered = unsignedAppState.get(project.path);
    if (!registered) {
      registered = registerRenderOutput(
        project.path,
        join(project.path, APP_STATE_DIR),
      ).catch((error: unknown) =>
        console.error(
          "Cannot exclude app state from the preview signature:",
          error,
        ),
      );
      unsignedAppState.set(project.path, registered);
    }
    await registered;
    const resolved = { id: project.id, dir: project.path, title: project.name };
    return resolved;
  };

  const fontFetch = createPreviewFontFetch();
  const fontCharacters = new Map<string, Set<string>>();
  const adapter: StudioApiAdapter & {
    previewDocuments: ReturnType<typeof createPreviewDocumentStore>;
  } = {
    async listProjects() {
      return (await store.list()).map((project) => ({
        id: project.id,
        dir: project.path,
        title: project.name,
      }));
    },
    resolveProject,
    async previewStill(file, projectDir, seconds, signal) {
      const source = await sourcePictures(file, { projectDir, signal });
      if (!source) return null;
      const frame = pictureAt(source.index, seconds);
      if (frame === null) return null;
      const ordinal = Number(frame);
      const { args, filters } = ordinalDecode(source, [ordinal], 0);
      return { ordinal, stream: source.stream, args, filters };
    },
    async playbackCopy(project, path) {
      if (!media || !canUsePlaybackCopy(path)) return null;
      return media.playbackCopy(await store.get(project.id), path);
    },
    history: (project) => store.historyForDir(project.dir),
    async bundle(dir, options) {
      const { html, allowed } = await compiler.bundle(dir, options);
      const build = timingBuild.getStore();
      // Live timing approves index.html's build alone: another timeline's says nothing about it.
      if (build && (options?.entryFile ?? "index.html") === "index.html") {
        build.allowed = allowed;
        if (build.signature) {
          const key = `${dir}\0${build.signature}`;
          timingPolicies.delete(key);
          // The signature was taken before the compiler read the files; approve only if they did not change in between.
          if (
            build.allowed &&
            (await createProjectSignatureAsync(dir)) === build.signature
          ) {
            timingPolicies.add(key);
            if (timingPolicies.size > 64)
              timingPolicies.delete(timingPolicies.values().next().value!);
          }
        }
      }
      return html.replace(
        'data-hyperframes-preview-runtime="1" src=""',
        'data-hyperframes-preview-runtime="1" src="/api/runtime.js"',
      );
    },
    previewDocuments: {
      read: () => null,
      write: (_key, html) => {
        if (!timingBuild.getStore()?.allowed) return;
        eligiblePreviews.delete(html);
        eligiblePreviews.add(html);
        if (eligiblePreviews.size > 8)
          eligiblePreviews.delete(eligiblePreviews.values().next().value!);
      },
    },
    transformPreviewHtml: async ({ html, project, activeCompositionPath }) => {
      const currentProject = await store.get(project.id);
      if (activeCompositionPath !== "index.html")
        html = rebasePreviewSceneSources(
          html,
          project.dir,
          activeCompositionPath,
        );
      const document = await store.document(currentProject);
      html = await mixMountedScenes(
        html,
        currentProject,
        activeCompositionPath,
        document.timelines,
      );
      const source = await readSource(currentProject, activeCompositionPath);
      const scope = compositionScope(activeCompositionPath);
      const { lengths } = await mediaFacts(
        currentProject,
        activeCompositionPath,
        mediaSources(source.content, scope),
      );
      html = mixCompositionInstances(
        html,
        document.timelines[activeCompositionPath] ?? emptyTimelineSettings(),
        activeCompositionPath,
        activeCompositionPath,
        lengths,
      );
      const mixed = html;
      html = mixSceneSound(mixed, () => compositionDocument(mixed, "document"));
      // Embedding only the page's own characters would change its fonts, and so reload it, when an
      // edit removes or adds the only word or generated id with a letter.
      const keptCharacters =
        fontCharacters.get(project.dir) ??
        new Set(
          Array.from({ length: 95 }, (_, index) =>
            String.fromCharCode(0x20 + index),
          ),
        );
      fontCharacters.set(project.dir, keptCharacters);
      return injectDeterministicFontFaces(
        withPreviewClipIdentities(
          rebaseCompiledImageVariables(
            html,
            project.dir,
            activeCompositionPath,
          ),
          source.content,
          scope,
          lengths,
        ),
        { fetchImpl: fontFetch, keptCharacters },
      );
    },
    async getProjectSignature(dir, onFingerprint) {
      // Closed projects have no watcher to invalidate cached signatures.
      const watched = watchers.has(dir);
      let signature = watched ? signatures.get(dir) : undefined;
      if (!signature) {
        signature = signProject(dir).catch((error: unknown) => {
          signatures.delete(dir);
          throw error;
        });
        if (watched) signatures.set(dir, signature);
      }
      const { signature: value, fingerprint } = await signature;
      if (fingerprint) onFingerprint?.(fingerprint);
      const build = timingBuild.getStore();
      if (build) build.signature = value;
      return value;
    },
    invalidateProjectSignature: (dir) => {
      signatures.delete(dir);
    },
    lint: (html, options) => linter.html(html, { ...options, host: "studio" }),
    // Every root timeline is an entry Cutroom renders on its own, never one HyperFrames discovers,
    // so several are not a fault. A timeline linted in full gets HyperFrames' project checks from
    // it as the entry, such as missing media and scenes; the editor asks that only for the open
    // one, and lints the others file by file when their markup or settings change. Full project
    // lints are cached by live project signature so an unchanged revision is never re-linted,
    // while an immediate edit invalidates the cache without waiting for the file watcher.
    lintProject: async (dir) => {
      const { projectId, open } = lintScope.getStore() ?? {};
      const signature = await createProjectSignatureAsync(dir);
      const full = (file: string) => {
        const key = `${dir}\0${file}`;
        const known = fullLints.get(key);
        if (known?.signature === signature) return known.promise;
        const promise = linter
          .project(dir, file === "index.html" ? undefined : join(dir, file), {
            host: "studio",
          })
          .then(({ results }) => results)
          .catch((error: unknown) => {
            if (fullLints.get(key)?.promise === promise) fullLints.delete(key);
            throw error;
          });
        fullLints.set(key, { signature, promise });
        return promise;
      };
      const files = await listTimelines({ path: dir });
      const settingsHash =
        open !== undefined && files.some((file) => file !== open)
          ? await readFile(join(dir, PROJECT_DOCUMENT_PATH)).then(
              (bytes) => createHash("sha256").update(bytes).digest("hex"),
              () => "",
            )
          : "";
      const results = (
        await Promise.all(
          files.map((file) =>
            open === undefined || open === file
              ? full(file)
              : lintTimelineFile(dir, file, settingsHash).then((result) => [
                  { file, result },
                ]),
          ),
        )
      ).flat();
      // A scene the lints above left uncovered gets the inline @font-face families declared
      // by every timeline that plays it, scenes included, as HyperFrames does for index.html.
      const covered = new Set(results.map(({ file }) => file));
      const project = projectId && (await store.get(projectId));
      const captions = project
        ? new Map(
            await Promise.all(
              files.map(
                async (file) =>
                  [
                    file,
                    // Unreadable markup has HyperFrames' own findings.
                    await lintCaptions(store, project, file).catch(() => []),
                  ] as const,
              ),
            ),
          )
        : undefined;
      const sources = new Map<string, Promise<string | undefined>>();
      const source = (file: string) => {
        const known = sources.get(file);
        if (known) return known;
        const read = readFile(join(dir, file), "utf8").catch(() => undefined);
        sources.set(file, read);
        return read;
      };
      const hosted = new Map<string, { html: string; families: string[] }>();
      await Promise.all(
        files.map(async (timeline) => {
          const played = [...(await playedCompositions(dir, timeline))].filter(
            (file) => file.endsWith(".html"),
          );
          const htmls = await Promise.all(played.map(source));
          const families = htmls.flatMap((html) =>
            html
              ? declaredFonts(html).map((family) => family.toLowerCase())
              : [],
          );
          for (const [index, file] of played.entries()) {
            const html = htmls[index];
            if (covered.has(file) || html === undefined) continue;
            const known = hosted.get(file)?.families;
            hosted.set(file, {
              html,
              families: known
                ? known.filter((family) => families.includes(family))
                : families,
            });
          }
        }),
      );
      const scenes = await Promise.all(
        [...hosted].map(async ([file, { html, families }]) => ({
          file,
          result: await linter.html(html, {
            filePath: file,
            isSubComposition: true,
            compSrcPath: file,
            host: "studio",
            projectFontFamilies: families,
          }),
        })),
      );
      return {
        results: [...results, ...scenes].map(({ file, result }) => ({
          file,
          result: {
            ...result,
            findings: [
              ...result.findings.filter(
                ({ code }) => code !== "multiple_root_compositions",
              ),
              ...(captions?.get(file) ?? []),
            ],
          },
        })),
      };
    },
    runtimeUrl: "/api/runtime.js",
    gsapLocalRoot: "/api/vendor/npm",
    rendersDir: (project) => join(project.dir, ".cutroom", "renders"),
    generateThumbnail: async (options) => {
      // HyperFrames captures every composition but index.html through its scene page.
      const url = new URL(options.previewUrl);
      const scene = `/api/projects/${encodeURIComponent(options.project.id)}/preview/comp/`;
      if (url.pathname.startsWith(scene))
        await previewComposition(
          url,
          options.project.id,
          decodeURIComponent(url.pathname.slice(scene.length)),
        );
      const { params = {}, mounted = false } = captureRequest.getStore() ?? {};
      for (const [name, value] of Object.entries(params))
        url.searchParams.set(name, value);
      return thumbnails.capture({
        ...options,
        previewUrl: isolatedPreview(options.project.id, url.href),
        mounted,
      });
    },
    startRender: (options) => {
      checkResolveJob(options.project.id);
      return renders.start(
        options,
        exportRequest.getStore()?.(),
        layerSources.getStore() !== undefined,
      );
    },
  };

  api.get("/projects/:id/picture-check", async (c) => {
    const id = c.req.param("id");
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const resolved = await resolveProject(id);
    if (!resolved) return c.notFound();
    const project = await store.get(id);
    const read = async () => {
      const [source, document] = await Promise.all([
        readSource(project, composition),
        store.document(project),
      ]);
      const settings =
        document.timelines[composition] ?? emptyTimelineSettings();
      return {
        source,
        settings,
        revision: revisionOf(project, composition, source.version, settings),
      };
    };
    const { source, settings, revision } = await read();
    const { parsed } = await readTimeline(
      project,
      composition,
      source.content,
      settings,
    );
    const { timeline } = parsed;
    const size = compositionSize(parsed.root);
    const url = new URL(c.req.url);
    url.search = "";
    url.searchParams.set("hf-capture", "1");
    await previewComposition(url, id, composition);
    const { needed, checked } = framesToCheck(timeline);
    const clipIds = timeline.clips.map((clip) => clip.id);
    const frames: Parameters<typeof textProblems>[1] = [];
    for (const frame of checked) {
      const seekTime = frameTime(frame, timeline.fps);
      const found = await thumbnails.onPage(
        {
          project: resolved,
          compPath: composition,
          previewUrl: isolatedPreview(id, url.href),
          seekTime,
          ...size,
          outputWidth: size.width,
          outputHeight: size.height,
          signal: c.req.raw.signal,
          layoutOnly: true,
        },
        (page) => readTextProblems(page, seekTime, clipIds),
      );
      // The caller left, or the server is closing.
      if (!found) return c.body(null, 503);
      frames.push({ frame, found });
    }
    if ((await read()).revision !== revision)
      throw new HttpError(
        409,
        "The timeline changed while its picture was checked. Check it again.",
      );
    return c.json({
      revision,
      checkedFrames: checked.length,
      neededFrames: needed,
      problems: [
        ...(drawsOutsideClips(parsed) ? [] : emptyPicture(timeline)),
        ...textProblems(timeline, frames),
      ].sort((a, b) => a.from - b.from),
    } satisfies z.infer<typeof PictureCheckSchema>);
  });

  api.get("/projects/:id/isolated-preview", async (c) => {
    const id = c.req.param("id");
    if (!(await resolveProject(id))) return c.notFound();
    const url = new URL(c.req.url);
    // Source uses HyperFrames' copy for files Cutroom leaves to its HDR and alpha handling.
    const source = url.searchParams.get("source");
    if (source !== null) {
      const path = await projectVideo(await store.get(id), source);
      url.pathname = `/api/projects/${encodeURIComponent(id)}/preview/${path.split("/").map(encodeURIComponent).join("/")}`;
      url.searchParams.delete("source");
      url.searchParams.set("hf-proxy", "auto");
      return c.redirect(isolatedPreview(id, url.href));
    }
    const requested = url.searchParams.get("composition");
    url.searchParams.delete("composition");
    const composition =
      requested && posix.normalize(requested).replace(/^\/+/, "");
    if (composition && (composition === ".." || composition.startsWith("../")))
      throw new HttpError(400, "The composition must be inside the project.");
    await previewComposition(url, id, composition || "index.html");
    return c.redirect(isolatedPreview(id, url.href));
  });
  // The runtime marks its editing proxy requests with a priority header, which needs a preflight.
  api.options("/isolated/:key/*", (c) => {
    if (![...previewKeys.values()].includes(c.req.param("key")))
      return c.notFound();
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "null",
        "Access-Control-Allow-Methods": "GET, HEAD",
        "Access-Control-Allow-Headers": "range, x-hf-proxy-priority",
        "Access-Control-Max-Age": "600",
      },
    });
  });
  api.use("/isolated/:key/*", async (c, next) => {
    const documentId = c.req.query("document");
    if (!documentId || c.req.header("sec-fetch-dest") !== "iframe")
      return next();
    const opened = next();
    openingDocuments.set(documentId, opened);
    await opened.finally(() => openingDocuments.delete(documentId));
  });
  api.get("/isolated/:key/*", async (c) => {
    const key = c.req.param("key");
    const projectId = [...previewKeys].find(([, value]) => value === key)?.[0];
    if (!projectId) return c.notFound();
    const prefix = `/api/isolated/${key}/`;
    const url = new URL(c.req.url);
    const path = url.pathname.slice(prefix.length);
    const separate = url.searchParams.has(SEPARATE_PAGE_PARAM);
    url.searchParams.delete(SEPARATE_PAGE_PARAM);
    const isolate = (headers: Headers) => {
      if (separate)
        headers.set("Document-Isolation-Policy", "isolate-and-credentialless");
      headers.set(
        "Content-Security-Policy",
        previewPolicy(`${url.origin}${prefix}`),
      );
      headers.set(
        "Connection-Allowlist",
        `(${JSON.stringify(`${url.origin}${prefix}*`)})`,
      );
      headers.set("X-DNS-Prefetch-Control", "off");
      headers.set("Access-Control-Allow-Origin", "null");
      headers.set("Access-Control-Expose-Headers", proxyExposedHeaders);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
    };
    if (path === "capture-picture") {
      const response = await captureStill(
        await store.get(projectId),
        c.req.query(),
        c.req.raw.signal,
        mattes,
      ).catch(
        (error: unknown) =>
          new Response(error instanceof Error ? error.message : String(error), {
            status: error instanceof HttpError ? error.status : 422,
          }),
      );
      isolate(response.headers);
      return response;
    }
    if (path === "frames") {
      const response = await framesOf(
        await store.get(projectId),
        url.searchParams.get("path") ?? undefined,
        c.req.header("if-none-match"),
      ).catch((error: unknown) => {
        if (error instanceof HttpError)
          return Response.json(
            { error: error.message },
            { status: error.status },
          );
        if (error instanceof z.ZodError)
          return Response.json(
            { error: "Choose a media path." },
            { status: 400 },
          );
        throw error;
      });
      isolate(response.headers);
      return response;
    }
    if (media && path === "proxy-samples") {
      const response = await proxySamplesPreview(
        media,
        await store.get(projectId),
        url.searchParams,
      );
      isolate(response.headers);
      return response;
    }
    const rampSlice = /^ramp-audio\/([a-f0-9]{64})-(\d+)-(\d+)\.wav$/.exec(
      path,
    );
    if (media && rampSlice) {
      const [, rampFile, from, to] = rampSlice as unknown as [
        string,
        string,
        string,
        string,
      ];
      const project = await store.get(projectId);
      // A run evicted before its clip played, or cut short on disk, is made again for the
      // document that uses it.
      const present = await media
        .rampRunFile(project, rampFile)
        .catch((error: unknown) => {
          if (error instanceof HttpError && error.status === 404) return null;
          throw error;
        });
      const plan = () => {
        for (const record of timingDocuments.values()) {
          const asset =
            record.projectId === projectId && record.ramp?.assets.get(rampFile);
          if (!asset) continue;
          return {
            frames: asset.frames,
            async prepare() {
              const prepared = await media.rampRun(
                project,
                asset.path,
                asset.run,
                asset.frames,
                record.pins,
                true,
                rampFile,
              );
              if (prepared.progressive) return prepared.progressive;
              if (prepared.available || (await prepared.pending))
                return media.rampRunFile(project, rampFile);
              throw new HttpError(404, "The ramp audio is no longer prepared.");
            },
          };
        }
        throw new HttpError(404, "The ramp audio is no longer prepared.");
      };
      const file =
        present && (await media.rampRunCovers(present, Number(to)))
          ? present
          : plan();
      const response = await rampSliceResponse(
        file,
        Number(from),
        Number(to),
        c.req.header("range"),
        c.req.raw.signal,
        c.req.method === "HEAD",
      );
      response.headers.set(
        "Cache-Control",
        typeof file === "string"
          ? "private, max-age=31536000, immutable"
          : "no-store",
      );
      isolate(response.headers);
      return response;
    }
    if (media && (path === "scrub" || path.startsWith("scrub/"))) {
      // Returned as built, so Bun answers the video's byte-range requests from the file.
      const response = await scrubPreview(
        media,
        await store.get(projectId),
        path,
        url.searchParams.get("path"),
      );
      isolate(response.headers);
      return response;
    }
    // A mounted scene's script runs in the page at the project's root, so its `../assets/a.png` lands
    // beside `preview/`. In an export the same address stops at the root.
    let target =
      path === "runtime.js" || path.startsWith("vendor/npm/")
        ? `/${path}`
        : `/projects/${encodeURIComponent(projectId)}/${path === "preview" || path.startsWith("preview/") ? path : `preview/${path}`}`;
    const documentId = url.searchParams.get("document");
    if (url.searchParams.has("cutroom-audio-ready")) {
      const record = timingDocuments.get(documentId ?? "");
      const pending =
        record?.projectId === projectId ? record.pendingAudio : undefined;
      const signal = c.req.raw.signal;
      c.header("Cache-Control", "no-store");
      if (!pending?.length || signal.aborted) return c.json({ ready: false });
      // A replacement page will watch the remaining recordings. A failed copy
      // must neither trigger a reload nor hide a later success.
      const ready = Promise.withResolvers<boolean>();
      const cancel = () => ready.resolve(false);
      signal.addEventListener("abort", cancel, { once: true });
      let remaining = pending.length;
      for (const job of pending) {
        void job.then((done) => {
          if (done || --remaining === 0) ready.resolve(done);
        }, ready.reject);
      }
      try {
        return c.json({
          ready:
            (await ready.promise) &&
            timingDocuments.get(documentId ?? "") === record,
        });
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    }
    if (url.searchParams.has("cutroom-status")) {
      c.header("Cache-Control", "no-store");
      // A status read can arrive while this page is still being compiled.
      await openingDocuments.get(documentId ?? "")?.catch(() => {});
      const candidate = timingDocuments.get(documentId ?? "");
      if (
        candidate?.projectId === projectId &&
        url.searchParams.has("cutroom-layout")
      )
        await candidate.confirmPlacement?.();
      const record = timingDocuments.get(documentId ?? "");
      return c.json({
        allowed: record?.projectId === projectId && record.allowed,
        ...(record?.projectId === projectId &&
          url.searchParams.has("cutroom-layout") && {
            revision: record.revision,
            linked: !!record.footage,
            placement: !!record.placement,
          }),
      });
    }
    // A playing page asks for the saved sounds alone, sooner than a compile could answer.
    if (url.searchParams.has("cutroom-sound-timing")) {
      c.header("Cache-Control", "no-store");
      const pageId = url.searchParams.get("cutroom-layout") ?? "";
      const held = sourceTimings.get(pageId);
      const page = [held, held?.prior]
        .flatMap((timing) =>
          timing ? [timing, ...(timing.retimed ?? [])] : [],
        )
        .find(
          ({ mix }) =>
            mix.signature === url.searchParams.get("cutroom-sound-timing"),
        );
      const record = timingDocuments.get(pageId);
      const answer =
        path === "preview" &&
        page &&
        record?.projectId === projectId &&
        record.allowed &&
        !record.ramp &&
        !url.searchParams.has("variables") &&
        !url.searchParams.has(AUDITION_PARAM)
          ? await playedSounds(await store.get(projectId), page)
          : null;
      return answer ? c.json(answer) : c.body(null, 204);
    }
    // An open page asks whether the edit only changes scene layouts, sooner than a compile
    // could answer. The page keeps its elements and their sound, and moves its pictures. Most
    // edits change more: that is an empty answer, since a browser logs a refusal as an error.
    if (url.searchParams.has("cutroom-scene-timing")) {
      c.header("Cache-Control", "no-store");
      const pageId = url.searchParams.get("cutroom-layout") ?? "";
      const record = timingDocuments.get(pageId);
      const held = sourceTimings.get(pageId);
      const signature = url.searchParams.get("cutroom-scene-timing");
      const page =
        path === "preview" &&
        record?.projectId === projectId &&
        !url.searchParams.has("variables") &&
        !url.searchParams.has(AUDITION_PARAM)
          ? [
              ...(record.shown ?? []),
              ...[held, held?.prior].flatMap((timing) =>
                timing
                  ? [
                      {
                        source: timing.source,
                        dependencies: timing.dependencies,
                        mixStamp: timing.mixStamp,
                        signature: timing.mix.signature,
                      },
                    ]
                  : [],
              ),
            ].find((shown) => shown.signature === signature)
          : undefined;
      const answer =
        record && page && (await scenesOf(await store.get(projectId), page));
      if (!answer) return c.body(null, 204);
      record.shown = [page, answer.next];
      return c.json(answer.reply);
    }
    const timingOnly = url.searchParams.has("cutroom-timing");
    url.searchParams.delete("cutroom-timing");
    const entry = path === "preview" ? url.searchParams.get("entry") : null;
    // Live timing, scene swaps, ramps and auditions read index.html; another timeline reloads.
    const indexPage = path === "preview" && !entry;
    // The scene hashes the page shows: a timing reply carries only the scenes that differ.
    const shownScenes = new Set(url.searchParams.getAll("cutroom-scene"));
    url.searchParams.delete("cutroom-scene");
    const revision = url.searchParams.get("cutroom-revision");
    url.searchParams.delete("cutroom-revision");
    const playing = url.searchParams.has("cutroom-playing");
    url.searchParams.delete("cutroom-playing");
    const changedScenes = (
      timing: PreviewTiming,
      parts: ReadonlyMap<string, string>,
    ) =>
      Object.fromEntries(
        [...parts].filter(
          ([name]) => !shownScenes.has(timing.scenes[name] ?? ""),
        ),
      );
    const loaded = timingDocuments.get(documentId ?? "");
    if (timingOnly && (loaded?.projectId !== projectId || !loaded.allowed))
      return c.json({ error: "This document requires a reload." }, 409);
    const project = await store.get(projectId);
    if (entry !== null && !(await bundledTimeline(project, entry)))
      return c.notFound();
    const navigation =
      !!documentId &&
      documentId.length <= 100 &&
      c.req.header("sec-fetch-dest") === "iframe" &&
      c.req.header("sec-fetch-site") === "same-origin" &&
      !timingDocuments.has(documentId);
    const watching = navigation && watchers.has(project.path);
    // Preview variants still use the compiler, which applies their requested values.
    const sourceTimingRequest =
      (navigation || timingOnly) &&
      indexPage &&
      !url.searchParams.has("variables") &&
      !url.searchParams.has(AUDITION_PARAM) &&
      !url.searchParams.has("hf-capture");
    const prior = !url.searchParams.has("variables")
      ? sourceTimings.get(documentId ?? "")
      : undefined;
    // A playing page takes an edit's picture and sound together, so both answer in one reply.
    const soundRead =
      timingOnly && playing && prior
        ? playedSounds(project, prior).catch(() => null)
        : null;
    const soundsOf = async (version: string) => {
      const read = await soundRead;
      return read?.version === version ? read.sounds : null;
    };
    const readEntry = () =>
      readSource(project, "index.html").catch((error: unknown) => {
        if (
          isMissing(error) ||
          (error instanceof HttpError && error.status === 404)
        )
          return null;
        throw error;
      });
    const readDocument = () =>
      store.document(project).catch((error: unknown) => {
        if (error instanceof ProjectDocumentError) return null;
        throw error;
      });
    const readMixStamp = () =>
      readDocument().then((doc) => doc && trackMixStamp(doc));
    const layoutId = url.searchParams.get("cutroom-layout");
    const original = layoutId ? timingDocuments.get(layoutId) : undefined;
    const expected = appliedHint(url.searchParams.get("cutroom-applied"));
    url.searchParams.delete("cutroom-applied");
    const checkingMix = url.searchParams.get("cutroom-mix") === "1";
    const shownMix = url.searchParams.get("cutroom-shown");
    const timed =
      checkingMix && original?.projectId === projectId && indexPage
        ? original.shown?.find(
            (page) => page.fixedMix && page.signature === shownMix,
          )
        : undefined;
    const compare =
      !timed &&
      !!original?.footage &&
      original.projectId === projectId &&
      checkingMix;
    const observe =
      !!timed || (!!media && (compare || (navigation && indexPage)));
    const entryRead =
      timingOnly || sourceTimingRequest || observe ? readEntry() : null;
    // An opened page reads its dependencies before compiling only when it has scenes.
    const readsDependencies = (entry: Awaited<ReturnType<typeof readEntry>>) =>
      !!entry?.content.includes("data-cutroom-scene");
    const [sourceBefore, dependenciesBefore, documentBefore] =
      await Promise.all([
        entryRead,
        timingOnly || timed
          ? previewDependencies(project.path, "index.html")
          : observe && entryRead
            ? entryRead.then((entry) =>
                readsDependencies(entry)
                  ? previewDependencies(project.path, "index.html")
                  : null,
              )
            : null,
        sourceTimingRequest || observe ? readDocument() : null,
      ]);
    // Without these a playing page would refuse the edit, so its fresh page needn't wait for a compile.
    // This is an ordinary answer, and browsers log an error status in the console.
    if (
      timingOnly &&
      playing &&
      (dependenciesBefore !== prior?.dependencies || !(await soundRead))
    )
      return c.body(null, 204);
    const mixStampBefore = documentBefore && trackMixStamp(documentBefore);
    /** Notes the source a timing reply takes this page to. The page may refuse it, so its last ones stay. */
    const offerSource = (signature: string, fixedMix?: string) => {
      if (
        !loaded ||
        !sourceBefore ||
        dependenciesBefore === null ||
        mixStampBefore === null
      )
        return;
      loaded.shown = [
        ...(loaded.shown ?? []).slice(-2),
        {
          source: sourceBefore.content,
          dependencies: dependenciesBefore,
          mixStamp: mixStampBefore,
          fixedMix,
          signature,
        },
      ];
    };
    // A ramped video can have a separate, compiler-created sound. Moving
    // just the authored video would leave that sound at its old start.
    if (
      timingOnly &&
      sourceTimingRequest &&
      !loaded?.ramp &&
      prior &&
      sourceBefore &&
      dependenciesBefore !== null &&
      mixStampBefore === prior.mixStamp
    ) {
      const unchanged = dependenciesBefore === prior.dependencies;
      const sameSource = sourceBefore.version === prior.version;
      const titled = prior.compiled.clips.some(({ title }) => title);
      const captionData = () =>
        captionDataUpdate(
          project,
          sourceBefore.content,
          prior,
          dependenciesBefore,
        );
      // A Script edit rewrites the page and its generated captions. Their scene is rebuilt rather
      // than compiled, and the page's timing is read from the rebuilt page, so it is not read
      // first. A style update never applies alongside: each accounts for the one changed file.
      const rewritten =
        !unchanged && !sameSource ? await captionData() : undefined;
      // The approved read came from these exact bytes.
      const authored = rewritten
        ? null
        : sameSource
          ? prior.authored
          : previewSourceTiming(
              sourceBefore.content,
              prior.ids,
              prior.authored,
              titled,
            );
      const timing =
        authored &&
        updatePreviewSourceTiming(
          prior.authored.timing,
          authored,
          prior.compiled,
          prior.served.html,
        );
      const caption =
        timing &&
        revision === timing.revision &&
        prior.sceneParts.size &&
        (!unchanged ||
          Object.values(timing.scenes).some((hash) => !shownScenes.has(hash)))
          ? await captionStyleUpdate(
              project,
              sourceBefore.content,
              prior,
              dependenciesBefore,
              shownScenes,
            )
          : undefined;
      const captions =
        rewritten ??
        (!unchanged && sameSource && !caption
          ? await captionData()
          : undefined);
      const retimed =
        captions &&
        previewSourceTiming(captions.page, prior.ids, prior.authored, titled);
      const rebuilt =
        retimed &&
        updatePreviewSourceTiming(
          prior.authored.timing,
          retimed,
          prior.compiled,
          prior.served.html,
        );
      const live =
        rebuilt && captions
          ? {
              timing: {
                ...rebuilt,
                scenes: { ...rebuilt.scenes, ...captions.hashes },
                revision: createHash("sha256")
                  .update(rebuilt.revision + JSON.stringify(captions.hashes))
                  .digest("hex"),
              },
              parts: new Map([...prior.sceneParts, ...captions.parts]),
            }
          : timing && (unchanged || caption)
            ? { timing, parts: prior.sceneParts }
            : undefined;
      if (live) {
        const [source, dependencies, mixStamp] = await Promise.all([
          readEntry(),
          previewDependencies(project.path, "index.html"),
          readMixStamp(),
        ]);
        if (
          source?.version === sourceBefore.version &&
          dependencies === dependenciesBefore &&
          mixStamp === mixStampBefore
        ) {
          c.header("Cache-Control", "no-store");
          if (caption) return c.json({ caption });
          const { timing, parts } = live;
          if (loaded) loaded.pcm.offered = pcmTrack(timing, dependenciesBefore);
          const mix =
            timing === prior.compiled
              ? prior.mix
              : { ...prior.mix, signature: `timing:${timing.revision}` };
          // Only clips the shown page must insert need markup. It may have skipped a
          // reply (or just undone one), so match its revision before replacing the history.
          const shown = revision
            ? [prior, ...(prior.retimed ?? [])].find(
                ({ compiled }) => compiled.revision === revision,
              )
            : undefined;
          const change =
            shown && liveUpdatePlan(shown.compiled.clips, timing.clips);
          const added =
            change && "insert" in change
              ? new Set(change.insert.map(({ id }) => id))
              : null;
          if (mix !== prior.mix)
            prior.retimed = [
              ...(prior.retimed ?? []).slice(-1),
              {
                source: sourceBefore.content,
                dependencies: dependenciesBefore,
                mixStamp: mixStampBefore,
                settings:
                  documentBefore?.timelines["index.html"] ??
                  emptyTimelineSettings(),
                compiled: timing,
                mix,
              },
            ];
          offerSource(
            mix.signature,
            mix !== prior.mix && documentBefore
              ? trackMixStamp(documentBefore, "index.html")
              : undefined,
          );
          return c.json({
            version: sourceBefore.version,
            timing: added
              ? {
                  ...timing,
                  clips: timing.clips.map((clip) =>
                    added.has(clip.id) ? clip : { ...clip, html: null },
                  ),
                }
              : timing,
            scenes: changedScenes(timing, parts),
            pictures: livePictureTable(prior.served, timing),
            mix,
            sounds: await soundsOf(sourceBefore.version),
            live: true,
          });
        }
      }
      // The page adds a clip with a transition only through animation discovery, which needs a
      // fresh document. Without a scene the open page could exempt, it reloads: say so before
      // compiling the update it would refuse.
      if (
        !live &&
        !sameSource &&
        (authored || retimed)?.animated &&
        !prior.served.html.includes(SCENE_ATTRIBUTE)
      )
        return c.json({ error: "This clip needs animation discovery." }, 409);
    }
    // A disk write can beat its watch event. Do not label a cached compiled document
    // with the newer source version merely because the watcher has not invalidated it yet.
    if (timingOnly || (observe && dependenciesBefore !== null))
      signatures.delete(project.path);
    const timingRead: TimingBuild | null = timingOnly ? {} : null;
    let response: Response;
    let activeCompositionPath = entry ?? "index.html";
    let assetContentType: string | undefined;
    try {
      if (path.startsWith("preview/")) {
        const project = await store.get(projectId);
        const composition = path.startsWith("preview/comp/");
        const file = requestSubPath(
          c.req.url,
          composition ? "isolated/:key/preview/comp" : "isolated/:key/preview",
        );
        if (file === null) return c.notFound();
        if (composition) activeCompositionPath = file;
        const canonical = await projectPath(project, file);
        const parts = relative(project.path, canonical).split(sep);
        const asset = parts.map(encodeURIComponent).join("/");
        target = `/projects/${encodeURIComponent(projectId)}/preview/${composition ? "comp/" : ""}${asset}`;
        if (
          url.searchParams.has("cutroom-pcm") ||
          url.searchParams.has("cutroom-pcm-plan")
        ) {
          if (composition || !loaded?.allowed || loaded.projectId !== projectId)
            return c.notFound();
          const result = await pcmResponse(
            loaded.pcm,
            parts.join("/"),
            canonical,
            url,
            c.req.raw,
            (first, last) => {
              const headers = new Headers(c.req.raw.headers);
              headers.delete("If-None-Match");
              headers.set("Range", `bytes=${first}-${last}`);
              headers.set("Sec-Fetch-Site", "same-origin");
              return api.request(`${url.origin}${target}`, {
                headers,
                signal: c.req.raw.signal,
              });
            },
            async () => {
              if (!media || url.searchParams.get(SOUND_PARAM) !== "1") return;
              const sound = await previewSound(media, project, parts.join("/"));
              if (sound?.format === "wav") return sound.artifact;
            },
          );
          isolate(result.headers);
          return result;
        }
        const copy = url.searchParams.get(CAPTURE_COPY_PARAM);
        if (media && !composition && copy) {
          const response = await scrubPreview(
            media,
            project,
            `scrub/${copy}`,
            null,
          );
          isolate(response.headers);
          return response;
        }
        const sound =
          media && !composition && url.searchParams.has(SOUND_PARAM)
            ? await soundResponse(
                media,
                project,
                relative(project.path, canonical),
                c.req.header("Range"),
              )
            : null;
        if (sound) {
          isolate(sound.headers);
          return sound;
        }
        if (!composition && !url.searchParams.has("hf-proxy"))
          assetContentType = getMimeType(file);
        // The runtime's request for a video its browser cannot decode. Cutroom's media service
        // makes it; posters, sized copies and the videos it declines stay with HyperFrames.
        const proxy =
          media &&
          !composition &&
          url.searchParams.get("hf-proxy") === "h264" &&
          [...url.searchParams.keys()].every((name) =>
            ["hf-proxy", "hf-proxy-retry", PROXY_PIECE_PARAM].includes(name),
          )
            ? await proxyPreview(
                media,
                project,
                relative(project.path, canonical),
                {
                  pieceUri: (piece) =>
                    `${url.pathname.slice(url.pathname.lastIndexOf("/") + 1)}?hf-proxy=h264&${PROXY_PIECE_PARAM}=${piece}`,
                  piece: url.searchParams.get(PROXY_PIECE_PARAM),
                  signal: c.req.raw.signal,
                },
              )
            : null;
        if (proxy) {
          isolate(proxy.headers);
          return proxy;
        }
      }
      const forward = () => {
        // Cutroom already authorized the opaque isolated capability and isolates the response.
        const forwardHeaders = new Headers(c.req.raw.headers);
        forwardHeaders.set("Sec-Fetch-Site", "same-origin");
        return api.request(`${url.origin}${target}${url.search}`, {
          headers: forwardHeaders,
          ...(path.startsWith("preview/") && url.searchParams.has("hf-proxy")
            ? { method: c.req.method }
            : {}),
        });
      };
      response = await (timingRead
        ? timingBuild.run(timingRead, forward)
        : forward());
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      response = c.text(error.message, error.status);
    }
    // The runtime asks every page with captions for this file. A project without one has no overrides.
    if (
      response.status === 404 &&
      /^preview\/(?:.*\/)?caption-overrides\.json$/.test(path)
    )
      response = c.json([]);
    const headers = new Headers(response.headers);
    if (
      response.ok &&
      assetContentType &&
      !(
        assetContentType === "video/x-matroska" &&
        headers.get("Content-Type") === "video/mp4"
      )
    )
      headers.set("Content-Type", assetContentType);
    isolate(headers);
    if (!headers.get("content-type")?.includes("text/html"))
      return new Response(response.body, { status: response.status, headers });
    const compiled = await response.text();
    const page = path === "preview" || path.startsWith("preview/comp/");
    // Concurrent readers share the upstream compilation, not its async-local context.
    // Reuse that build's source policy by input signature for guarded comparisons only.
    // Approval of an executing document still requires a finalized response.
    const audition = indexPage ? url.searchParams.get(AUDITION_PARAM) : null;
    const eligiblePreview = approved(eligiblePreviews, compiled);
    // A document carrying a clip's other versions differs from the source, so it always reloads.
    const eligible =
      !audition &&
      indexPage &&
      (timingRead
        ? timingRead.allowed === true ||
          (timingRead.allowed !== false &&
            !!timingRead.signature &&
            approved(
              timingPolicies,
              `${project.path}\0${timingRead.signature}`,
            ))
        : eligiblePreview);
    const rewritten = rewriteIsolatedPreviewUrls(
      compiled,
      projectId,
      prefix,
      project.path,
      activeCompositionPath,
    );
    const copies =
      url.searchParams.has("hf-capture") && page
        ? copySets.get(url.searchParams.get(CAPTURE_COPY_PARAM) ?? "")
        : undefined;
    const html = copies
      ? drawFromCopies(
          rewritten,
          activeCompositionPath,
          `${url.origin}${prefix}preview/`,
          copies,
        )
      : audition && response.ok && audition.length <= 200
        ? await auditionDocument(
            rewritten,
            project,
            activeCompositionPath,
            audition,
          )
        : rewritten;
    const ramp =
      media &&
      response.ok &&
      !audition &&
      !entry &&
      (timingOnly ? loaded?.ramp : eligiblePreview) &&
      !url.searchParams.has("cutroom-native-ramp") &&
      !url.searchParams.has("hf-capture") &&
      page
        ? await prepareRampPreview(
            html,
            url,
            prefix,
            project,
            media,
            navigation || timingOnly ? media.planRamps(project) : undefined,
          )
        : null;
    // The page keeps the sounds it opened with. A piece they don't cover needs a fresh page.
    if (ramp && timingOnly) {
      ramp.pins.release();
      if (
        ramp.pending.length ||
        ramp.pieces.some(([src]) => !loaded?.ramp?.sources.has(src))
      )
        return c.json({ error: "This speed change needs new sound." }, 409);
    }
    if (ramp) {
      headers.delete("ETag");
      headers.set("Cache-Control", "no-store");
    }
    // A document that may become the open preview keeps what it names.
    const pins = timingOnly ? undefined : (ramp?.pins ?? media?.rampPins());
    const unsounded = ramp?.html ?? html;
    // After the ramps, whose prepared runs replace the sound of the clips they play.
    const soundChecks: SoundChecks | undefined = navigation
      ? new Map()
      : undefined;
    const copied = new Set<string>();
    // Keep one refresh for a batch of ramp pieces, independent of MKV copies.
    const pendingAudio: Promise<boolean>[] = [];
    if (ramp?.pending.length)
      pendingAudio.push(
        Promise.all(ramp.pending).then((jobs) => jobs.some(Boolean)),
      );
    const served =
      media && response.ok && !url.searchParams.has("hf-capture")
        ? await soundPreview(unsounded, url, prefix, project, media, {
            pins,
            soundChecks,
            copied,
            pending:
              navigation &&
              sourceTimingRequest &&
              !url.searchParams.has("cutroom-native-ramp")
                ? pendingAudio
                : undefined,
          })
        : unsounded;
    // A scene file the runtime fetches mounts inside the page that asked for it, under that
    // page's bridge. Served as a page itself, it would run a second bridge inside the scene.
    if (!page) {
      pins?.release();
      return new Response(previewScene(served), {
        status: response.status,
        headers,
      });
    }
    // A sound copy plays what its video file does, so a page opened before the copy was made
    // still differs only in its faders.
    const mix = trackGainPreview(
      unsounded,
      activeCompositionPath,
      Boolean(audition),
    );
    const settings =
      documentBefore &&
      (documentBefore.timelines["index.html"] ?? emptyTimelineSettings());
    const identities =
      navigation && served.length <= 4_000_000
        ? {
            found: new Map<string, string>(),
            outside: new Set<string>(),
            composed: new Set<string>(),
            referenced: new Set<string>(),
          }
        : undefined;
    const linked =
      observe &&
      !timed &&
      settings &&
      sourceBefore &&
      dependenciesBefore !== null &&
      eligible &&
      !ramp &&
      pins &&
      response.ok &&
      response.headers.has("ETag") &&
      !url.searchParams.has("variables") &&
      !url.searchParams.has("hf-capture") &&
      mix.compositions.every((path) => path === "index.html")
        ? await readTimeline(
            project,
            "index.html",
            sourceBefore.content,
            settings,
          )
            .then(async ({ parsed, facts }) => {
              const boxes = await linkedBoxes(project, parsed, facts.sizes);
              const projection =
                expected?.clip &&
                original?.projectId === projectId &&
                original.footage &&
                original.placement &&
                !facts.footageRefusals.size &&
                parsed.timeline.clips.some(
                  (c) =>
                    c.id === expected.clip?.id &&
                    c.kind === "audio" &&
                    c.src &&
                    facts.files.has(c.src) &&
                    facts.lengths.has(c.src),
                )
                  ? clipProjection(
                      project,
                      parsed,
                      settings,
                      expected,
                      original.footage.mix.signature,
                      url.searchParams.get("cutroom-shown") ?? "",
                      expected.clip.id,
                      original.placement.level(expected.clip.id),
                      original.placement.copied,
                      true,
                    )
                  : undefined;
              const clip = projection?.clip;
              if (expected?.clip && !clip) return null;
              const layout =
                boxes &&
                sceneLayouts(served, {
                  clip,
                  kept: projection?.kept,
                  identities,
                  boxes,
                  elements: parsed.elements,
                  gains: mix.gains,
                  tracks: settings.tracks,
                });
              return layout && boxes
                ? { layout, boxes, parsed, facts, clip }
                : null;
            })
            .catch(() => null)
        : null;
    const [dependencies, after, doc] = await Promise.all([
      eligible && !ramp?.pending.length && (compare || timed || !checkingMix)
        ? previewDependencies(project.path, activeCompositionPath)
        : null,
      observe ? readEntry() : null,
      observe ? readDocument() : null,
    ]);
    const layout = linked?.layout;
    let saved: PreviewRevision | undefined;
    let footage: TimingDocument["footage"];
    if (
      sourceBefore &&
      after?.version === sourceBefore.version &&
      settings &&
      doc &&
      response.ok
    ) {
      const source = sourceBefore.version;
      const timeline = revisionOf(project, "index.html", source, settings);
      if (
        timeline ===
        revisionOf(
          project,
          "index.html",
          source,
          doc.timelines["index.html"] ?? emptyTimelineSettings(),
        )
      ) {
        saved = { source, timeline };
        if (
          layout &&
          dependencies === dependenciesBefore &&
          mixStampBefore === trackMixStamp(doc)
        ) {
          const fixed = {
            ...settings,
            tracks: settings.tracks.map((track) =>
              layout.faders.has(track.index) ? { ...track, volume: 1 } : track,
            ),
          };
          footage = {
            mix,
            rest: fileContentVersion(
              JSON.stringify([
                layout.rest,
                { ...fixed, range: undefined },
                dependencies,
                trackMixStamp({
                  ...doc,
                  timelines: { ...doc.timelines, "index.html": fixed },
                }),
              ]),
            ),
          };
        }
      }
    }
    if (checkingMix) {
      pins?.release();
      headers.set("Content-Type", "application/json");
      // A timing update has no compiled mix signature. Check the exact source
      // offered to this page, then use the compiler's current fader values.
      if (
        timed &&
        saved &&
        doc &&
        sourceBefore &&
        !audition &&
        !ramp &&
        dependencies === timed.dependencies &&
        dependenciesBefore === dependencies &&
        trackMixStamp(doc) === mixStampBefore &&
        trackMixStamp(doc, "index.html") === timed.fixedMix &&
        (timed.source === sourceBefore.content ||
          trackGainPreview(timed.source).signature ===
            trackGainPreview(sourceBefore.content).signature)
      )
        return c.json({ ...mix, signature: timed.signature });
      if (
        compare &&
        original?.allowed &&
        original.revision &&
        original.footage &&
        original === rampPreviews.get(projectId) &&
        original === timingDocuments.get(layoutId!) &&
        saved &&
        footage?.rest === original.footage.rest &&
        (linked?.clip
          ? original.placement && previewKeys.get(projectId) === key
          : original.footage.mix.signature ===
            url.searchParams.get("cutroom-shown"))
      )
        return c.json({
          ...mix,
          binding: {
            page: layoutId,
            expected,
            mix: {
              ...original.footage.mix,
              gains: mix.gains,
              signature: url.searchParams.get("cutroom-shown"),
              clip: linked?.clip,
            },
            before: original.revision,
            after: saved,
          },
        });
      // A playing page asks whether the edit changes only scene layouts it already shows.
      const shownPage = sourceTimings.get(
        url.searchParams.get("cutroom-layout") ?? "",
      );
      const shown = [shownPage?.layouts?.sent, shownPage?.layouts?.shown].find(
        (layouts) => layouts?.signature === shownMix,
      );
      // An edit to faders alone keeps the signature. Like the mix, from before sound copies.
      const next =
        shown &&
        indexPage &&
        mix.signature !== shown.signature &&
        !audition &&
        !ramp &&
        sceneLayouts(unsounded);
      const layout = next && sceneLayoutUpdate(shown.layouts, next);
      if (shownPage && shown)
        shownPage.layouts = {
          shown,
          sent: layout
            ? { signature: mix.signature, layouts: next }
            : undefined,
        };
      return new Response(JSON.stringify(layout ? { ...mix, layout } : mix), {
        status: response.status,
        headers,
      });
    }
    // The HTTP CSP applies before any authored markup, including malformed documents.
    // The root HTML is compared after masking timing. Other files, including nested
    // sources and assets, must remain identical even if their watcher event is late.
    const document = await compiler.run(
      "document",
      served,
      activeCompositionPath,
      dependencies,
      mix.signature,
      pendingAudio.length > 0,
      ramp?.pieces ?? [],
      url.searchParams.has("hf-capture"),
      // Only where the page's own load reads it too, or the two sides hash different structure.
      sourceTimingRequest && sourceBefore
        ? sourceRegionCss(sourceBefore.content)
        : null,
      path === "preview",
    );
    const checkedSourceTiming = async (
      compiled: PreviewTiming,
      dependencies: string,
      sourceVersion: string | undefined,
    ): Promise<SourceTiming | undefined> => {
      if (
        !sourceTimingRequest ||
        !sourceBefore ||
        sourceVersion !== sourceBefore.version ||
        mixStampBefore === null ||
        !response.ok ||
        !response.headers.has("ETag") ||
        mixStampBefore !== (await readMixStamp())
      )
        return;
      const ids = new Set(compiled.clips.map(({ id }) => id));
      const authored = await compiler.run(
        "timing",
        sourceBefore.content,
        ids,
        undefined,
        compiled.clips.some(({ title }) => title),
      );
      if (authored?.timing.clips.length !== ids.size) return;
      const timing: SourceTiming = {
        version: sourceVersion,
        source: sourceBefore.content,
        ids,
        dependencies,
        mixStamp: mixStampBefore,
        settings:
          documentBefore?.timelines["index.html"] ?? emptyTimelineSettings(),
        authored,
        compiled,
        mix,
        served: { html: served },
        sceneParts: document.sceneParts,
      };
      // Off the response's path, for a scene key during Play.
      if (!audition && !ramp)
        setTimeout(() => {
          const layouts = sceneLayouts(unsounded);
          if (layouts)
            timing.layouts ??= {
              shown: { signature: mix.signature, layouts },
            };
        });
      return timing;
    };
    if (timingOnly) {
      c.header("Cache-Control", "no-store");
      const sourceAfter = await readEntry();
      if (!response.ok || !sourceBefore || !sourceAfter)
        return c.json(
          { error: "The preview changed while reading timing." },
          409,
        );
      if (sourceBefore.version !== sourceAfter.version)
        return c.body(null, 204);
      if (!document.timing)
        return c.json({
          version: sourceBefore.version,
          timing: null,
          pictures: document.pictures,
          mix,
          live: true,
        });
      if (
        dependenciesBefore === null ||
        dependencies === null ||
        dependenciesBefore !== dependencies
      )
        return c.json(
          { error: "The preview changed while reading timing." },
          409,
        );
      const checked = await checkedSourceTiming(
        document.timing,
        dependencies,
        sourceAfter.version,
      );
      if (checked && documentId && timingDocuments.get(documentId) === loaded)
        rememberSourceTiming(documentId, checked, projectId);
      if (loaded) loaded.pcm.offered = pcmTrack(document.timing, dependencies);
      offerSource(mix.signature);
      return c.json({
        version: sourceBefore.version,
        timing: document.timing,
        scenes: changedScenes(document.timing, document.sceneParts),
        pictures: document.pictures,
        mix,
        sounds: await soundsOf(sourceBefore.version),
        live:
          timingDocuments.get(documentId ?? "")?.projectId === projectId &&
          timingDocuments.get(documentId ?? "")?.allowed === true,
      });
    }
    let recorded = false;
    if (navigation && documentId && !timingDocuments.has(documentId)) {
      const compiled = document.timing;
      const checked =
        sourceTimingRequest && compiled && dependencies !== null
          ? await checkedSourceTiming(
              compiled,
              dependencies,
              (observe ? after : await readEntry())?.version,
            )
          : undefined;
      if (!timingDocuments.has(documentId)) {
        const record: TimingDocument = {
          pcm: {
            offered:
              sourceTimingRequest &&
              compiled &&
              dependencies &&
              (checked ||
                dependencies === dependenciesBefore ||
                (!readsDependencies(sourceBefore) &&
                  saved &&
                  doc &&
                  mixStampBefore === trackMixStamp(doc)))
                ? pcmTrack(compiled, dependencies)
                : undefined,
          },
          revision: saved,
          // Mixer IDs now allow timing updates too. Keep the linked camera and
          // screen binding that owns angle switches and the GPU-off handoff.
          footage:
            compiled && (!checked || checked.authored.pinned.size)
              ? footage
              : undefined,
          projectId,
          allowed: compiled !== null,
          pendingAudio,
          ramp: ramp
            ? {
                assets: ramp.assets,
                sources: new Set(ramp.pieces.map(([src]) => src)),
              }
            : undefined,
          pins,
          shown:
            eligible &&
            sourceTimingRequest &&
            response.ok &&
            sourceBefore &&
            after?.version === sourceBefore.version &&
            dependenciesBefore !== null &&
            mixStampBefore !== null &&
            mixStampBefore === (doc && trackMixStamp(doc)) &&
            dependenciesBefore ===
              (await previewDependencies(project.path, "index.html"))
              ? [
                  {
                    source: sourceBefore.content,
                    dependencies: dependenciesBefore,
                    mixStamp: mixStampBefore,
                    signature: mix.signature,
                  },
                ]
              : undefined,
        };
        timingDocuments.set(documentId, record);
        if (watching && !watchers.has(project.path)) expirePreviews(projectId);
        // The project's newest preview is the open one: what it names stays through cache eviction.
        const previous = rampPreviews.get(projectId);
        if (previous) {
          previous.pins?.release();
          retirePlacement(previous);
        }
        rampPreviews.set(projectId, record);
        if (
          identities &&
          record.footage &&
          saved &&
          linked &&
          dependencies &&
          mixStampBefore &&
          soundChecks &&
          media &&
          sourceTimingRequest &&
          !ramp &&
          !url.searchParams.has("cutroom-native-ramp")
        ) {
          const verify = await preparePlacement(
            { ...linked, project, revision: saved },
            identities,
            soundChecks,
            copied,
            dependencies,
            mixStampBefore,
            store,
            media,
          ).catch(() => null);
          const current = () =>
            record.allowed &&
            timingDocuments.get(documentId) === record &&
            rampPreviews.get(projectId) === record &&
            record.pins === pins &&
            record.revision === saved &&
            record.footage === footage &&
            previewKeys.get(projectId) === key;
          if (verify && current()) {
            const check: PlacementCheck = async (
              target,
              page,
              shown,
              expected,
              levelId,
            ) => {
              if (page !== documentId || !current()) return;
              const checked = await verify(
                target,
                shown,
                mix.signature,
                expected,
                levelId,
              );
              if (!checked || !current() || record.placement?.check !== check)
                return;
              return {
                page,
                expected,
                mix:
                  checked === true
                    ? mix
                    : { ...mix, signature: shown, clip: checked },
                before: saved,
                after: target.revision,
              };
            };
            const pending = [...soundChecks.values()].filter(
              (value) => value !== true,
            );
            const ready = { check, level: verify.level, copied };
            if (pending.length) {
              let confirmation: Promise<void> | undefined;
              record.confirmPlacement = () =>
                (confirmation ??= Promise.allSettled(
                  pending.map((read) => read()),
                ).then((results) => {
                  record.confirmPlacement = undefined;
                  if (
                    results.every((r) => r.status === "fulfilled" && r.value) &&
                    current()
                  )
                    record.placement = ready;
                }));
            } else record.placement = ready;
          }
        }
        if (timingDocuments.size > 64) {
          // Rebuilding one project repeatedly must not evict another project's current page.
          const documents = [...timingDocuments];
          const replaced = documents.find(
            ([, page]) => rampPreviews.get(page.projectId) !== page,
          );
          forgetPreview(...(replaced ?? documents[0]!));
        }
        recorded = true;
        if (checked && timingDocuments.get(documentId) === record)
          rememberSourceTiming(documentId, checked, projectId);
      }
    }
    // A document no record owns is not the open preview; what it names is only recently used.
    if (!recorded) pins?.release();
    return new Response(document.html, {
      status: response.status,
      headers,
    });
  });

  api.get("/runtime.js", (c) =>
    c.body(getHyperframeRuntimeScript(), 200, {
      "content-type": "application/javascript",
      "cache-control": "public, max-age=3600",
    }),
  );
  const gsapRoot = dirname(
    fileURLToPath(import.meta.resolve("gsap/package.json")),
  );
  api.get("/vendor/npm/:version/dist/:file", async (c) => {
    const version = c.req.param("version");
    const file = c.req.param("file");
    if (!/^gsap@3\.[\d.]+$/.test(version) || !/^[\w.-]+\.js$/.test(file))
      return c.notFound();
    const asset = Bun.file(join(gsapRoot, "dist", file));
    if (!(await asset.exists())) return c.notFound();
    return new Response(asset, {
      headers: {
        "content-type": "application/javascript",
        "cache-control": "public, max-age=86400",
      },
    });
  });
  api.get("/environment/ffmpeg", async (c) =>
    c.json(
      (await ffmpegReady())
        ? { ok: true }
        : {
            ok: false,
            title: "Cutroom needs FFmpeg 5.1 or newer to export",
            hint: "Install or update FFmpeg and ffprobe with your package manager.",
          },
    ),
  );
  // Studio's listing feeds the Media panel, Assets, and the code tree. Dot folders hold app
  // state such as Cutroom's review captures, so they are hidden here like everywhere else,
  // and so are trash files and the export PNGs that belong to freeze-frame Media items.
  api.get("/projects/:id", async (c, next) => {
    await next();
    if (!c.res.ok) return;
    const listing = z
      .looseObject({ files: z.array(z.string()) })
      .parse(await c.res.json());
    const project = await store.get(c.req.param("id"));
    const outputs = listing.files.some((path) => path.startsWith("renders/"))
      ? await projectOutputs(project)
      : null;
    const files = listing.files.filter(
      (file) =>
        !outputs?.has(file) &&
        !file.split("/").some((part) => part.startsWith(".")) &&
        !inMediaTrash(file) &&
        !isFreezeExport(file),
    );
    const versioned = new Set(files);
    const requested = c.req.query("mediaComposition");
    if (requested) {
      const composition = exportedComposition(requested);
      const source = await readSource(project, composition).catch(
        (error: unknown) => {
          if (unavailableProjectFile(error)) return null;
          throw error;
        },
      );
      // A directory symlink can be absent from Studio's walk even though its media still
      // resolves. Version the timeline's references without adding duplicate Media items.
      if (source) includeTimelineMedia(versioned, composition, source.content);
    }
    const fileVersions = await projectFileVersions(project, versioned);
    c.res = c.json({ ...listing, files, fileVersions });
  });
  api.get("/render/:jobId/download", async (c, next) => {
    await next();
    const filename = c.req.query("filename");
    if (!c.res.ok || !filename) return;
    // A response filename takes precedence over the link's download attribute.
    const encoded = encodeURIComponent(filename).replace(
      /['()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    c.header("Content-Disposition", `attachment; filename*=UTF-8''${encoded}`);
  });
  const snapshot = (job: NonNullable<ReturnType<typeof renders.get>>) => ({
    jobId: job.id,
    angles: job.angles,
    projectId: job.projectId,
    composition: job.composition,
    checks: job.checks,
    name: job.name,
    status: job.status,
    progress: job.progress,
    stage: job.stage ?? "Preparing",
    stageProgress: job.stageProgress,
    estimate: job.estimate,
    captureNotes: job.captureNotes,
    notes: job.notes,
    outputPath: job.outputPath,
    files: job.files,
    sizeBytes: job.sizeBytes ?? null,
    audioLoweredDb: job.audioLoweredDb,
    loudness: job.loudness,
    error: job.error ?? null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    fps: job.fps,
    quality: job.quality,
    format: job.format,
    size: job.size,
    range: job.range,
    encoder: job.encoder,
    gpuFailure: job.gpuFailure,
  });
  const receipts = createExportReceipts(store.dataDir, renders.queueCheck);
  renders.subscribe((job) => {
    if (job.packageLayer) return;
    const expiry = receiptExpiry(job);
    if (expiry !== null)
      receipts.save(snapshot(job), expiry, job.pendingChecks);
  });
  const exportJob = async (id: string) => {
    const job = renders.get(id);
    return job ? snapshot(job) : receipts.find((saved) => saved.jobId === id);
  };
  // Past renders: listed for the dialog and agents; only the editor can delete them.
  api.get("/projects/:id/exports", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      renders: await renderIndex.list(await store.get(c.req.param("id"))),
    });
  });
  const requireRender = async (id: string, path: string) => {
    const project = await store.get(id);
    const render = (await renderIndex.list(project)).find(
      (render) => render.path === path && render.format !== "resolve",
    );
    if (!render) throw new HttpError(404, "Render not found.");
  };
  const exportFile = async (
    id: string,
    path: string,
    disposition: "inline" | "attachment",
    range?: string,
  ) => {
    await requireRender(id, path);
    const file = Bun.file(path);
    const headers = new Headers({
      "Accept-Ranges": "bytes",
      "Content-Type": file.type,
      "Content-Disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(path.split(sep).at(-1) ?? "render").replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    });
    const part = parseSingleByteRange(range, file.size);
    if (!part) return new Response(file, { headers });
    if ("unsatisfiable" in part) {
      headers.set("Content-Range", `bytes */${file.size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set(
      "Content-Range",
      `bytes ${part.start}-${part.end}/${file.size}`,
    );
    return new Response(file.slice(part.start, part.end + 1), {
      status: 206,
      headers,
    });
  };
  api.get("/projects/:id/exports/file", (c) =>
    exportFile(
      c.req.param("id"),
      z.string().min(1).parse(c.req.query("path")),
      "inline",
    ),
  );
  api.get("/projects/:id/exports/loudness", async (c) => {
    const path = z.string().min(1).parse(c.req.query("path"));
    await requireRender(c.req.param("id"), path);
    c.header("Cache-Control", "no-store");
    return c.json(await measureLoudness(path, c.req.raw.signal));
  });
  api.on(
    "GET",
    ["/render/:jobId/view", "/render/:jobId/download"],
    async (c, next) => {
      const id = c.req.param("jobId");
      const live = renders.get(id);
      if (live && live.format !== "wav") return next();
      const job = live ?? (await receipts.find((saved) => saved.jobId === id));
      if (!job) return next();
      if (job.status !== "complete")
        throw new HttpError(409, "The export has not finished.");
      return exportFile(
        job.projectId,
        job.outputPath,
        c.req.path.endsWith("/view") ? "inline" : "attachment",
        c.req.header("If-Range") ? undefined : c.req.header("Range"),
      );
    },
  );
  api.delete("/projects/:id/exports", async (c) => {
    if (c.req.header(AGENT_HEADER) !== undefined)
      throw new HttpError(409, "Only the owner can delete renders.");
    const { path } = z
      .object({ path: z.string().min(1) })
      .parse(await c.req.json());
    await renderIndex.remove(await store.get(c.req.param("id")), path);
    return c.json({ deleted: path });
  });
  api.get("/export-gpu", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ available: await renders.gpuAvailable() });
  });
  api.get("/export-jobs", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ jobs: renders.running().map(snapshot) });
  });
  api.get("/render/:jobId", async (c) => {
    c.header("Cache-Control", "no-store");
    const packageJob = resolveJobs.get(c.req.param("jobId"));
    if (packageJob) return c.json(packageJob.state);
    const job = await exportJob(c.req.param("jobId"));
    if (!job) throw new HttpError(404, EXPIRED_EXPORT);
    return c.json(job);
  });
  api.get("/projects/:id/export", async (c) => {
    c.header("Cache-Control", "no-store");
    const { id } = await store.get(c.req.param("id"));
    const packageJob = resolveJobs.latest(id);
    const live = renders.latest(id);
    const job = live
      ? snapshot(live)
      : await receipts.find((saved) => saved.projectId === id);
    if (packageJob && !(job && job.startedAt > packageJob.state.startedAt))
      return c.json(packageJob.state);
    if (!job)
      throw new HttpError(
        404,
        "This project has no export running or finished in the last five minutes.",
      );
    return c.json(job);
  });
  // The sound an export wrote, measured with FFmpeg's EBU R128 meter.
  api.get("/render/:jobId/loudness", async (c) => {
    const job = await exportJob(c.req.param("jobId"));
    if (!job) throw new HttpError(404, EXPIRED_EXPORT);
    if (job.status !== "complete")
      throw new HttpError(409, "The export has not finished.");
    c.header("Cache-Control", "no-store");
    await requireRender(job.projectId, job.outputPath);
    return c.json(await measureLoudness(job.outputPath));
  });
  // The timeline's mix, rendered without pictures and measured with the EBU R128 meter.
  api.get("/projects/:id/loudness", async (c) => {
    const signal = c.req.raw.signal;
    const project = await store.get(c.req.param("id"));
    const composition = exportedComposition(c.req.query("composition"));
    const [{ timeline }, mixed] = await Promise.all([
      readComposition(project.id, composition),
      readTrackMix(store, project, composition),
    ]);
    const report = await scanLoudness({
      project,
      composition,
      timeline,
      sources: Object.fromEntries(mixed.map(({ path, html }) => [path, html])),
      signal,
    });
    if (signal.aborted) return c.body(null, 204);
    c.header("Cache-Control", "no-store");
    return report ? c.json(report) : c.json({ measuring: true }, 202);
  });
  api.post("/render/:jobId/cancel", async (c) => {
    const packageJob = resolveJobs.get(c.req.param("jobId"));
    if (packageJob) {
      reviews.authorize(c.req.header(AGENT_HEADER), packageJob.state.projectId);
      await packageJob.cancel();
      return c.json(packageJob.state);
    }
    const job = renders.get(c.req.param("jobId"));
    reviews.authorize(c.req.header(AGENT_HEADER), job?.projectId);
    if (!job) throw new HttpError(404, "Export job not found.");
    await job.cancel();
    return c.json(snapshot(job));
  });
  // Studio's stream serializes only its own fields. Keep its jobs and controls,
  // and include the producer's stage counts while our worker is running.
  api.get("/render/:jobId/progress", (c, next) => {
    const job = renders.get(c.req.param("jobId"));
    if (!job) return next();
    return streamSSE(c, async (stream) => {
      while (!stream.aborted) {
        await stream.writeSSE({
          event: "progress",
          data: JSON.stringify({
            progress: job.progress,
            angles: job.angles,
            status: job.status,
            stage: job.stage,
            stageProgress: job.stageProgress,
            error: job.error,
            ...(job.status === "complete" && {
              audioLoweredDb: job.audioLoweredDb,
              checks: job.checks,
              loudness: job.loudness,
              sizeBytes: job.sizeBytes,
            }),
          }),
        });
        if (job.status !== "rendering") break;
        await stream.sleep(500);
      }
    });
  });
  api.get("/projects/:id/lint", async (c, next) => {
    const composition = c.req.query("composition");
    await lintScope.run(
      {
        projectId: c.req.param("id"),
        open:
          composition === undefined
            ? undefined
            : canonicalProjectPath(composition),
      },
      next,
    );
  });
  const studio = createStudioApi(adapter);
  const onlyStudioRoutes: MiddlewareHandler = (c, next) => {
    const route =
      /\/((?:projects|render)(?:\/.*)?)$/.exec(c.req.path)?.[1] ?? "";
    const method = c.req.method === "HEAD" ? "GET" : c.req.method;
    if (
      !studioRoutes.some(
        ([allowed, path]) => allowed === method && path.test(route),
      )
    )
      throw new HttpError(404, "This API route does not exist.");
    return next();
  };
  // Studio's routes merge into this API. The guard covers every namespace Studio registers and
  // nothing else, so a router mounted beside this one keeps its own routes.
  const namespaces = new Set(
    studio.routes.map(({ path }) => path.split("/")[1] ?? ""),
  );
  for (const name of namespaces)
    if (name && name !== "*")
      for (const scope of [`/${name}`, `/${name}/*`])
        api.use(scope, onlyStudioRoutes);
  api.route("/", studio);
  let servingAgents = false;
  return Object.assign(api, {
    serveAgents() {
      servingAgents = true;
      if (watchers.size) compiler.warm();
    },
    checkPlacement: ((target, page, ...args) =>
      timingDocuments.get(page)?.placement?.check(target, page, ...args) ??
      Promise.resolve(undefined)) satisfies PlacementCheck,
    reservedNames: renders.reservedNames,
    /** A queued export also keeps its project and server alive. */
    runningExport(projectId?: string) {
      return resolveJobs.active(projectId) ?? renders.active(projectId);
    },
    /** Home follows the whole queue over its existing connection. Sample progress
     * only while jobs are live. A Resolve package owns its layer renders. */
    subscribeHomeExports(listener: (progress: HomeExports) => void) {
      let last: HomeExports = {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      const refresh = () => {
        clearTimeout(timer);
        const jobs = [...renders.running(), ...resolveJobs.running()];
        const progress: HomeExports = Object.fromEntries(
          jobs.map(({ projectId, stage, progress }) => [
            projectId,
            stage === "Queued" ? "queued" : Math.floor(progress),
          ]),
        );
        if (!Bun.deepEquals(last, progress)) {
          last = progress;
          listener(progress);
        }
        if (jobs.length) timer = setTimeout(refresh, 500);
      };
      const stopRenders = renders.subscribe(refresh);
      const stopPackages = resolveJobs.subscribe(refresh);
      refresh();
      return () => {
        clearTimeout(timer);
        stopPackages();
        stopRenders();
      };
    },
    subscribeExports(
      projectId: string,
      listener: (job: ReturnType<typeof snapshot> | ResolveExportJob) => void,
    ) {
      let current = renders.active(projectId);
      let packageJob = resolveJobs.active(projectId)?.state;
      let timer: ReturnType<typeof setInterval> | undefined;
      const sample = () => {
        if (packageJob) listener(packageJob);
        if (current) listener(snapshot(current));
      };
      // Deliver starts and finishes immediately, sampling progress only while busy.
      const follow = () => {
        if (current || packageJob) {
          timer ??= setInterval(sample, 500);
        } else {
          clearInterval(timer);
          timer = undefined;
        }
      };
      const stopRenders = renders.subscribe((job) => {
        if (job.projectId !== projectId) return;
        if (job.status === "rendering") current = job;
        else if (current === job) current = undefined;
        follow();
        listener(snapshot(job));
      });
      const stopPackages = resolveJobs.subscribe((job) => {
        if (job.projectId !== projectId) return;
        packageJob = job.status === "rendering" ? job : undefined;
        follow();
        listener(job);
      });
      openWindows++;
      follow();
      sample();
      return () => {
        openWindows--;
        clearInterval(timer);
        stopPackages();
        stopRenders();
      };
    },
    async subscribe(projectId: string, listener: (change: FileChange) => void) {
      const project = await store.get(projectId);
      if (disposed) throw new HttpError(503, "The editor is shutting down.");
      const notify = (change: FileChange) => {
        if (change.projectId === projectId) listener(change);
      };
      let entry = watchers.get(project.path);
      if (!entry) {
        entry = {
          users: 0,
          ready: watchProject({
            id: project.id,
            dir: project.path,
            title: project.name,
          }),
        };
        clearTimeout(expiringPreviews.get(projectId));
        expiringPreviews.delete(projectId);
        watchers.set(project.path, entry);
        if (servingAgents || watchers.size > 1) compiler.warm();
      }
      const shared = entry;
      shared.users++;
      const release = () => {
        if (--shared.users) return;
        expirePreviews(projectId);
        watchers.delete(project.path);
        if (!watchers.size) servingAgents = false;
        if (!servingAgents && watchers.size < 2) compiler.release();
        signatures.delete(project.path);
        for (const key of fullLints.keys())
          if (key.startsWith(`${project.path}\0`)) fullLints.delete(key);
        for (const [key, cancel] of pendingSettles) {
          if (!key.startsWith(`${projectId}\0`)) continue;
          cancel();
          pendingSettles.delete(key);
        }
        for (const key of announced.keys())
          if (key.startsWith(`${projectId}\0`)) announced.delete(key);
        for (const key of reads.keys())
          if (key.startsWith(`${projectId}\0`)) reads.delete(key);
      };
      let watcher: ReturnType<typeof watch>;
      try {
        watcher = await shared.ready;
      } catch (error) {
        release();
        throw error;
      }
      subscribers.add(notify);
      return () => {
        if (!subscribers.delete(notify)) return;
        release();
        if (!shared.users) watcher.close();
      };
    },
    async dispose() {
      disposed = true;
      for (const timer of expiringPreviews.values()) clearTimeout(timer);
      expiringPreviews.clear();
      for (const [id, record] of timingDocuments) forgetPreview(id, record);
      const opened = await Promise.allSettled(
        [...watchers.values()].map((entry) => entry.ready),
      );
      for (const result of opened)
        if (result.status === "fulfilled") result.value.close();
      for (const cancel of pendingSettles.values()) cancel();
      watchers.clear();
      pendingSettles.clear();
      await Promise.all([resolveJobs.close(), renders.cancelAll()]);
      await receipts.close();
      await thumbnails.close();
      await Promise.all([linter.close(), compiler.close()]);
    },
  });
}
