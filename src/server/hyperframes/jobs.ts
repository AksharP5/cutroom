import { existsSync } from "node:fs";
import type { Stats } from "node:fs";
import {
  link,
  lstat,
  readFile,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { freemem, tmpdir, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { cpuBudget, runFfmpeg, usableCpuCount } from "@hyperframes/engine";
import { AAC_ENCODER } from "@hyperframes/parsers/ff-binaries";
import { encoderJobOptions } from "@hyperframes/studio-server/encoder-options";
import type { StudioApiAdapter } from "@hyperframes/studio-server";
import type { RenderRequestOptions } from "@hyperframes/producer";
import { ExportQueue } from "../exportQueue";
import { browserExecutable } from "./render";
import { diagnostics, renderFailure } from "./renderFailure";
import { checkExport } from "./exportCheck";
import { renderIdentity } from "./renders";
import { EXPORT_RETENTION_MS } from "./exportReceipts";
import type { PendingCheck } from "./exportReceipts";
import {
  FRAME_CACHE_MB,
  captureBytes,
  PARALLEL_ENCODES,
  planCaptureBrowsers,
  planTitleCapture,
} from "./exportMemory";
import { captureDocument, timedCaptureMedia } from "./captureWorkload";
import type { CaptureWorkload } from "./captureWorkload";
import { frameTime } from "../../shared/timeline/time";
import { LIBRARY_SCRIPTS, planDirectExport } from "./directPlan";
import { foregroundSpans } from "./directSchema";
import type { DirectPlan, DirectPlanRefusal } from "./directSchema";
import { foregroundDocument, titleMotion } from "./foregroundTitle";
import { captionExport, captionHolds, sceneLayers } from "./captionExport";
import { isPinnedGsap } from "./previewTimingPolicy";
import { projectPath } from "../projects/path";
import { useFreezeExportSources } from "./freezeSources";
import { dropSilentVersions } from "./silentVersions";
import { renderProjectFolder } from "./renderPaths";
import { planWithShapes } from "./directShapes";
import { placeStills } from "./directStill";
import { stillPainter } from "./redrawStill";
import {
  createOwnedDirectory,
  createStaging,
  sweepOwnedDirectories,
} from "./ownedDirectories";
import { pruneFrameCache } from "./renderCache";
import { measureLoudness } from "../timeline/audio";
import { startMixWorker } from "../timeline/loudness";
import type { MixInput } from "../timeline/loudnessWorker";
import type { LoudnessStem } from "../../shared/timeline/loudness";
import type { Clip, Fps } from "../../shared/timeline/schema";
import { HttpError } from "../../shared/errors";
import { isTimelinePath } from "../../shared/sourcePaths";
import { createJobMachine } from "../../shared/jobs";
import type {
  AngleResult,
  ExportAngle,
  ExportCaptureNote,
  ExportChecks,
  ExportDeliveredLoudness,
  ExportDeliveryGain,
  ExportFormat,
  ExportOptions,
} from "../../shared/export";
import {
  angleNames,
  ExportCaptureNoteSchema,
  ExportDeliveryGainSchema,
  ExportStageSchema,
  compositionExportName,
  exportSize,
  retimeFrames,
} from "../../shared/export";
import {
  estimateExportStage,
  sampleExportRate,
} from "../../shared/exportEstimate";
import type { ExportRate } from "../../shared/exportEstimate";

type RenderOptions = Parameters<StudioApiAdapter["startRender"]>[0];
type SoundOptions = Omit<RenderOptions, "format"> & { format: "wav" };
/** Cutroom's output intent for one render, resolved against the composition it renders. */
export type ExportRequest = Omit<
  ExportOptions,
  "gpu" | "chapters" | "captions" | "stems" | "angles"
> & {
  sidecars?: { filename: string; text: string; notes?: string[] }[];
  sourceSnapshot?: Record<string, string>;
  frozen?: Pick<CaptureWorkload, "durationFrames" | "fps">;
  passes?: {
    angle: ExportAngle;
    filename: string;
    html: string;
    heldLayouts: ExportRequest["heldLayouts"];
    sidecars?: ExportRequest["sidecars"];
    error?: string;
  }[];
  wav?: {
    mix: Pick<MixInput, "cacheDir" | "durationFrames" | "clips">;
    stems: { role: LoudnessStem; filename: string }[];
  };
  /** On unless the request turned it off. */
  gpu?: boolean;
  /** The rendered frame. */
  size?: { width: number; height: number };
  /** An agent started it while an editor window is open. */
  closableWindow?: boolean;
  /** In the export's own frames, which differ from the composition's when `retimed`. */
  range: ExportOptions["range"];
  checkRange?: NonNullable<ExportOptions["range"]>;
  /** The export plays at a rate other than the composition's. */
  retimed?: boolean;
  /** The layout steps of each held video in the rendered source, read back against its keyframes. */
  heldLayouts?: ReadonlyMap<string, NonNullable<Clip["sceneSteps"]>>;
};
type RenderState = ReturnType<StudioApiAdapter["startRender"]> & {
  projectId: string;
  /** The timeline or scene being rendered. */
  composition: string;
  name: string;
  fps: RenderOptions["fps"];
  quality: "draft" | "standard" | "high";
  format: ExportFormat;
  size: NonNullable<ExportRequest["size"]> | null;
  range: NonNullable<ExportOptions["range"]> | null;
  startedAt: number;
  finishedAt: number | null;
  /** Renders one layer of a Resolve package, whose own job is the export. */
  packageLayer: boolean;
  /** All names promised at start, including angles that have not run yet. */
  reserved?: { directory: string; files: string[] };
  estimate: ReturnType<typeof estimateExportStage>;
  stageProgress?: z.infer<typeof ExportStageSchema>;
  /** How the frames were drawn: from the sources, by capturing the browser, or both. */
  renderer?: "direct" | "mixed" | "capture" | "layered";
  captureNotes?: ExportCaptureNote[];
  notes?: string[];
  /** The H.264 encoder: NVENC for an export drawn wholly from its sources on a working GPU. */
  encoder?: "libx264" | "h264_nvenc";
  /** Why NVENC failed, when libx264 encoded the export instead. */
  gpuFailure?: string;
  sizeBytes?: number;
  files?: string[];
  angles?: AngleResult[];
  loudness?: ExportDeliveredLoudness;
  checks?: ExportChecks;
  pendingChecks?: PendingCheck[];
  checkedAt?: number;
  cancel: () => Promise<void>;
};
export function receiptExpiry(job: RenderState) {
  if (job.finishedAt === null) return null;
  return Math.max(job.checkedAt ?? 0, job.finishedAt) + EXPORT_RETENTION_MS;
}

const WorkerEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    progress: z.number(),
    stage: z.string().optional(),
    stageProgress: ExportStageSchema.optional(),
    /** Titles capturing beside the encode report only their startup, under their own limit. */
    lane: z.string().optional(),
  }),
  z.object({
    type: z.literal("complete"),
    audioLoweredDb: z.number().optional(),
    deliveredGain: ExportDeliveryGainSchema.optional(),
    renderer: z.enum(["direct", "mixed", "capture", "layered"]).optional(),
    encoder: z.enum(["libx264", "h264_nvenc"]).optional(),
    gpuFailure: z.string().optional(),
  }),
  z.object({
    type: z.literal("capture-fallback"),
    note: ExportCaptureNoteSchema,
  }),
  z.object({ type: z.literal("note"), note: z.string() }),
  z.object({
    type: z.literal("error"),
    cancelled: z.boolean(),
    message: z.string(),
    stage: ExportStageSchema.shape.code.optional(),
    /** The message is a refusal, worded for the editor. */
    refused: z.boolean().optional(),
  }),
]);

// Range alignment and Opus can encode again after the producer's AAC check.
async function checkDelivery(
  rendered: string,
  gain: ExportDeliveryGain,
  state: RenderState,
  signal: AbortSignal,
) {
  let delivery = rendered;
  let reduction = 0;
  for (let pass = 0; pass <= 3; pass++) {
    signal.throwIfAborted();
    const { lufs, truePeak } = await measureLoudness(delivery, signal);
    if (truePeak === null || lufs === null)
      throw new Error("Could not measure the encoded audio.");
    if (truePeak <= -1) {
      state.loudness = { lufs, truePeak, ...gain };
      if (reduction)
        state.audioLoweredDb = (state.audioLoweredDb ?? 0) + reduction;
      return delivery;
    }
    if (pass === 3) break;
    reduction += truePeak + 1.5;
    delivery = join(
      dirname(rendered),
      `lowered-${state.id}${extname(rendered)}`,
    );
    const webm = state.format === "webm";
    const result = await runFfmpeg(
      [
        "-i",
        rendered,
        "-c:v",
        "copy",
        "-af",
        `volume=-${reduction}dB`,
        "-c:a",
        ...(webm ? ["libopus"] : AAC_ENCODER),
        "-b:a",
        webm ? "128k" : state.quality === "draft" ? "192k" : "384k",
        ...(webm
          ? []
          : ["-movie_timescale", "48000", "-movflags", "+faststart"]),
        "-y",
        delivery,
      ],
      { signal },
    );
    if (!result.success)
      throw new Error(`Could not lower the encoded audio: ${result.stderr}`);
  }
  throw new Error("The encoded audio still exceeds -1 dBTP.");
}

const LEGACY_TEMP_PREFIX = "cutroom-render";
const SCRATCH_PREFIX = "render";

async function removeRenderScratch(path: string) {
  await rm(path, { recursive: true, force: true });
  // Concurrent Chromium cleanup can leave an empty root after Bun's forced rm.
  await rmdir(path).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return;
    throw error;
  });
}

async function publishFiles(files: { staged: string; path: string }[]) {
  const linked = [];
  for (const file of files) {
    try {
      await link(file.staged, file.path);
      linked.push(file);
    } catch (error) {
      for (const { staged, path } of linked) {
        const original = await stat(staged);
        const current = await lstat(path);
        if (original.dev === current.dev && original.ino === current.ino)
          await rm(path);
      }
      const code =
        error instanceof Error && "code" in error ? String(error.code) : "";
      throw new Error(
        code === "EEXIST"
          ? `A file named "${basename(file.path)}" appeared there during the export. Choose another name and export again.`
          : `This folder can't receive the export (${code || String(error)}). Choose another folder.`,
      );
    }
  }
}

/** Files are removed only after every process that could still write them has exited. */
async function processGroupExited(pid: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH")
        return;
      throw error;
    }
    await Bun.sleep(10);
  }
  throw new Error(
    "The export's browser processes did not exit, so its temporary files were left in place until the next export.",
  );
}

export async function pinnedLibraries(
  html: string,
  projectDir: string,
  sources: Record<string, string> | undefined,
) {
  const libraries = new Set<string>();
  for (const library of LIBRARY_SCRIPTS) {
    if (!html.includes(library)) continue;
    const script =
      sources?.[join(projectDir, library)] ??
      (await projectPath({ path: projectDir }, library)
        .then((file) => readFile(file, "utf8"))
        .catch(() => undefined));
    if (script && isPinnedGsap(script)) libraries.add(library);
  }
  return libraries;
}

/** The frames that draw a page showing only generated captions; each stands until the next. */
export async function heldCaptions(
  html: string,
  projectDir: string,
  sources: Record<string, string> | undefined,
  range: NonNullable<ExportOptions["range"]>,
  fps: Fps,
) {
  const captions = await captionExport(
    html,
    projectDir,
    sources,
    await pinnedLibraries(html, projectDir, sources),
    fps,
  );
  const frames =
    captions?.layer.length && captionHolds(captions.layer, range, fps);
  if (!frames) return;
  return {
    frames,
    sources: Object.fromEntries(
      captions.layer.map(({ path, source }) => [path, source]),
    ),
  };
}

/**
 * The plan for drawing the export straight from its sources, or undefined when any frame, setting
 * or document feature needs the browser. Logs why, so a slow export can be explained.
 */
async function directPlan(
  options: RenderOptions,
  mediaDir: string,
  sources: Record<string, string> | undefined,
  output: ExportRequest | undefined,
  painter: ReturnType<typeof stillPainter>,
  signal: AbortSignal,
): Promise<
  | {
      plan: DirectPlan;
      html: string;
      captions: Awaited<ReturnType<typeof captionExport>>;
      scripted: ReadonlySet<string>;
    }
  | DirectPlanRefusal
  | undefined
> {
  const entry = options.composition ?? "index.html";
  const unsupported = (
    [
      // Transparent formats draw over a transparent page, which the planner's page colour isn't.
      [options.format !== "mp4", "it is not an MP4"],
      [!isTimelinePath(entry), "it renders a scene, not a timeline"],
      [options.outputResolution, "it changes the output size"],
      [output?.retimed, "it changes the frame rate"],
      [
        options.pageMotionBlur && options.pageMotionBlur !== "off",
        "it adds motion blur",
      ],
      [
        options.variables && Object.keys(options.variables).length,
        "it sets composition variables",
      ],
      [options.keyframeIntervalSeconds !== undefined, "it sets keyframes"],
      [options.hdrMode !== undefined, "it sets an HDR mode"],
    ] as const
  ).find(([applies]) => applies)?.[1];
  if (unsupported) {
    console.info(`Exporting with frame capture: ${unsupported}.`);
    return options.format === "mp4" ? { reason: unsupported } : undefined;
  }
  const path = join(options.project.dir, entry);
  // Without the file there is nothing to plan; frame capture reports the missing entry itself.
  const source =
    sources?.[path] ??
    (await readFile(path, "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return undefined;
      throw error;
    }));
  if (source === undefined) return undefined;
  const html = dropSilentVersions(useFreezeExportSources(source));
  const libraries = await pinnedLibraries(html, options.project.dir, sources);
  const captions = await captionExport(
    html,
    options.project.dir,
    sources,
    libraries,
    options.fps,
  );
  const scenes = await sceneLayers(
    html,
    options.project.dir,
    sources,
    captions?.hosts,
  );
  const planned = await planWithShapes(
    (shapes, refusals) =>
      planDirectExport(
        html,
        options.fps,
        output?.range ?? null,
        libraries,
        scenes.refusals,
        output?.heldLayouts,
        shapes,
        refusals,
      ),
    mediaDir,
  );
  const plan =
    "reason" in planned
      ? planned
      : await placeStills(planned, mediaDir, painter, signal);
  if ("reason" in plan) {
    console.info(`Exporting with frame capture: ${plan.reason}.`);
    return plan;
  }
  return { plan, html, captions, scripted: scenes.scripted };
}

function renderAngles(
  options: RenderOptions | SoundOptions,
  request: ExportRequest,
  passes: NonNullable<ExportRequest["passes"]>,
  announce: (state: RenderState) => void,
  run: (
    options: RenderOptions | SoundOptions,
    output: ExportRequest,
    layer: boolean,
    notify: (state: RenderState) => void,
    problem?: string,
  ) => { state: RenderState; task: Promise<void> },
) {
  const states: RenderState[] = [];
  let stopping = false;
  const start = () => {
    const pass = passes[states.length]!;
    const entry = join(
      options.project.dir,
      options.composition ?? "index.html",
    );
    const next = run(
      options,
      {
        ...request,
        passes: undefined,
        filename: pass.filename,
        sourceSnapshot: { ...request.sourceSnapshot, [entry]: pass.html },
        heldLayouts: pass.heldLayouts,
        sidecars: pass.sidecars,
      },
      false,
      (child) => {
        if (child.checkedAt) {
          job.checkedAt = child.checkedAt;
          announce(job);
        }
      },
      pass.error,
    );
    states.push(next.state);
    return next;
  };
  let current = start();
  const saved = () => states.filter((state) => state.status === "complete");
  const job: RenderState = {
    ...current.state,
    notes: request.sidecars?.flatMap(({ notes }) => notes ?? []),
    get status() {
      if (!job.finishedAt) return "rendering";
      if (states.length < passes.length || current.state.status === "cancelled")
        return "cancelled";
      return saved().length ? "complete" : "failed";
    },
    set status(value) {
      if (value === "cancelled")
        void Promise.resolve(job.cancel()).catch(() => {});
    },
    get progress() {
      return (
        ((states.length - 1) * 100 +
          (job.finishedAt && !stopping ? 100 : current.state.progress)) /
        passes.length
      );
    },
    get stage() {
      return job.status === "complete" ? "Finished" : current.state.stage;
    },
    get stageProgress() {
      return current.state.stageProgress;
    },
    get estimate() {
      return current.state.estimate;
    },
    get outputPath() {
      return (saved()[0] ?? states[0]!).outputPath;
    },
    get files() {
      return saved().flatMap((state) => state.files ?? [state.outputPath]);
    },
    get pendingChecks() {
      return states.flatMap((state) => state.pendingChecks ?? []);
    },
    get angles() {
      return passes.map(({ angle, filename }, index): AngleResult => {
        const state = states[index];
        return {
          angle,
          status: state?.status ?? (stopping ? "cancelled" : "waiting"),
          outputPath: state?.outputPath ?? join(request.directory, filename),
          files: state?.files,
          sizeBytes: state?.sizeBytes,
          notes: state?.notes,
          checks: state?.checks,
          loudness: state?.loudness,
          audioLoweredDb: state?.audioLoweredDb,
          captureNotes: state?.captureNotes,
          encoder: state?.encoder,
          gpuFailure: state?.gpuFailure,
          error: state?.error,
        };
      });
    },
    get error() {
      return job.status === "failed"
        ? job
            .angles!.map(
              (result) => `${angleNames[result.angle]}: ${result.error}`,
            )
            .join(" ")
        : undefined;
    },
    async cancel() {
      if (job.finishedAt) return;
      stopping = true;
      await Promise.all([current.state.cancel(), finished]);
    },
  };
  const finished = (async () => {
    for (;;) {
      await current.task;
      if (stopping || states.length === passes.length) break;
      current = start();
      announce(job);
    }
    job.finishedAt = Date.now();
    announce(job);
  })();
  return { state: job, task: finished };
}

/** Producer runs in Node because its HTTP adapter changes globals that Bun's API server owns. */
export function createRenderWorkers(configuration: {
  queue?: ExportQueue;
  /** Holds each export's working files. Keep it off RAM-backed /tmp. */
  scratchDir: string;
  legacyScratchDir?: string;
  /** Frames extracted for one export, kept for the next. Without it they go with the export's scratch. */
  frameCache?: { dir: string; maxBytes: number };
  /** The free disk graded videos' lossless frames are budgeted against, in place of the drive's. */
  freeBytes?: number;
  /** The free memory capture browsers are budgeted against, in place of the machine's. */
  freeMemory?: number;
  /** The memory the computer has, in place of the machine's. */
  totalMemory?: number;
  /** Gives back memory Cutroom holds but isn't using, before the free memory is read. */
  releaseMemory?: () => Promise<void>;
  /** The CPUs capture browsers are sized for, in place of the ones this process may use. */
  cpus?: number;
  workerPath?: string;
  /** Draw plain footage with FFmpeg instead of the browser where the planner allows. On by default. */
  directExport?: boolean;
  /**
   * Whether FFmpeg can encode on the GPU, asked once, before the first export drawn from the
   * sources. Without it they encode on the CPU.
   */
  gpu?: () => Promise<boolean>;
  sourceOverrides?: (
    projectId: string,
    composition: string,
    sources?: Record<string, string>,
  ) => Promise<Record<string, string>>;
  /**
   * Points clips whose background is removed at cutouts made for this export, after waiting for
   * their mattes. Null when the entry has none.
   */
  prepareMattes?: (input: {
    projectId: string;
    composition: string;
    html: string;
    /** The exported range in composition seconds, when it is not the whole timeline. */
    range?: { start: number; end: number };
    signal: AbortSignal;
    onWait: (progress: number) => void;
  }) => Promise<{ html: string; cleanup: () => Promise<void> } | null>;
  /**
   * Builds the ramp audio runs the export plays, and keeps them until it ends. The render
   * worker reads them by `runId` instead of stretching sound itself.
   */
  prepareRampRuns?: (input: {
    projectId: string;
    composition: string;
    signal: AbortSignal;
    onWait: (progress: number) => void;
  }) => Promise<{ runs: Record<string, string>; release: () => void } | null>;
  indexOutput?: (
    projectId: string,
    path: string,
    staged: string,
  ) => Promise<void>;
  /**
   * Sizes the export's capture browsers to the memory free when it starts, from the document they
   * render. Without `sound` they are refused sound, which the export mixes itself.
   */
  workload?: (
    projectId: string,
    composition: string,
    sourceOverride: string | undefined,
    sound: boolean,
  ) => Promise<CaptureWorkload>;
  stopTimeoutMs?: number;
  startupTimeoutMs?: number;
  removeScratch?: (path: string) => Promise<void>;
}) {
  const queue = configuration.queue ?? new ExportQueue();
  const jobs = new Map<string, RenderState>();
  let gpu: Promise<boolean> | undefined;
  const remove = configuration.removeScratch ?? removeRenderScratch;
  /** Scratch whose browsers outlived the cleanup wait. The next export removes it. */
  const leftovers = new Set<string>();
  async function pruneFrames() {
    const cache = configuration.frameCache;
    if (cache)
      await pruneFrameCache(cache.dir, cache.maxBytes).catch((error: unknown) =>
        console.warn("Could not prune the export frame cache:", error),
      );
  }
  // A crashed or killed server leaves its scratch behind; reclaim it when the next one starts.
  const legacyTemps = new Set([tmpdir()]);
  if (process.platform === "linux") legacyTemps.add("/tmp");
  const startup = Promise.all([
    ...[...legacyTemps].map((root) =>
      sweepOwnedDirectories(root, LEGACY_TEMP_PREFIX),
    ),
    configuration.legacyScratchDir &&
      sweepOwnedDirectories(configuration.legacyScratchDir, SCRATCH_PREFIX),
    sweepOwnedDirectories(configuration.scratchDir, SCRATCH_PREFIX),
    pruneFrames(),
  ]).catch((error: unknown) =>
    console.warn(
      "Could not remove an earlier export's temporary files:",
      error instanceof Error ? error.message : error,
    ),
  );
  // A healthy start takes seconds, even for 500 clips. HyperFrames gives a stuck capture page
  // up to about 110 seconds (a 45 s readiness wait, then 60 s without frames) before retrying it.
  const startupTimeoutMs = configuration.startupTimeoutMs ?? 150_000;
  const subscribers = new Set<(job: RenderState) => void>();
  const prune = () => {
    for (const [id, job] of jobs) {
      const expiry = receiptExpiry(job);
      if (expiry !== null && !job.pendingChecks?.length && Date.now() > expiry)
        jobs.delete(id);
    }
  };
  const active = (projectId?: string) => {
    for (const job of jobs.values()) {
      if (job.status !== "rendering") continue;
      if (projectId === undefined || job.projectId === projectId) return job;
    }
  };
  const closing = new AbortController();
  let checking = Promise.resolve();
  function queueCheck(
    { file, range }: PendingCheck,
    finish: (checks: ExportChecks) => void,
  ) {
    checking = checking.then(async () => {
      if (closing.signal.aborted) return;
      let result: ExportChecks;
      try {
        result = await checkExport(file.path, range, file, closing.signal);
      } catch (error) {
        // Keep an interrupted scan pending for the next server.
        if (closing.signal.aborted) return;
        result = {
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      finish(result);
    });
  }
  const announce = (state: RenderState) => {
    for (const listener of subscribers) listener(state);
  };
  const worker = {
    run(
      turn: ReturnType<ExportQueue["reserve"]> | undefined,
      options: RenderOptions | SoundOptions,
      output: ExportRequest | undefined,
      packageLayer: boolean,
      notify: (state: RenderState) => void,
      problem?: string,
    ) {
      let worker: ReturnType<typeof Bun.spawn> | undefined;
      let errors: Promise<string> | undefined;
      let stopTimeout: ReturnType<typeof setTimeout> | undefined;
      // Each lane of browsers starting has its own limit, and the stage it last reported.
      const startups = new Map<
        string,
        { stage?: string; timer: ReturnType<typeof setTimeout> }
      >();
      const job = createJobMachine();
      const useDirect = configuration.directExport !== false;
      job.transition({ status: "running", progress: 0 });
      let failure: string | undefined;
      let cleanupFailure: string | undefined;
      let task: Promise<void>;
      let rate: ExportRate | null = null;
      const outputPath = output
        ? join(output.directory, output.filename)
        : options.outputPath;
      const sidecars = (output?.sidecars ?? []).map(({ filename, text }) => ({
        path: join(dirname(outputPath), filename),
        text,
      }));
      const stems = (output?.wav?.stems ?? []).map(({ role, filename }) => ({
        role,
        path: join(dirname(outputPath), filename),
      }));
      const metadataPath =
        options.format === "wav" || packageLayer || output?.frozen
          ? null
          : options.outputPath.replace(/\.(mp4|webm|mov|gif)$/, ".meta.json");
      let scratch: string | undefined;
      let staging: string | undefined;
      const cancellation = new AbortController();
      let matteCleanup: (() => Promise<void>) | undefined;
      let rampRuns: Awaited<
        ReturnType<NonNullable<typeof configuration.prepareRampRuns>>
      > = null;
      let painter: ReturnType<typeof stillPainter> | undefined;
      /** From the moment the file is linked into place the export has happened; a late cancel can't undo it. */
      let publishing = false;
      let published: Stats | undefined;
      const isCancelling = () => job.state.status === "cancelling";
      const signalWorker = (signal: NodeJS.Signals) => {
        if (!worker) return;
        try {
          if (process.platform === "win32") worker.kill(signal);
          else process.kill(-worker.pid, signal);
        } catch (error) {
          if (!(
            error instanceof Error &&
            "code" in error &&
            error.code === "ESRCH"
          ))
            throw error;
        }
      };
      const stopWorker = () => {
        if (!worker || worker.exitCode !== null) return;
        signalWorker("SIGTERM");
        stopTimeout ??= setTimeout(() => {
          signalWorker("SIGKILL");
        }, configuration.stopTimeoutMs ?? 2000);
      };
      const cancel = () => {
        if (job.state.status === "running" && !publishing) {
          job.transition({
            status: "cancelling",
            progress: job.state.progress,
          });
          stopWorker();
          cancellation.abort();
        }
        return task.then(() => {
          if (cleanupFailure) throw new Error(cleanupFailure);
        });
      };
      const state: RenderState = {
        id: options.jobId,
        projectId: options.project.id,
        composition: options.composition ?? "index.html",
        name: compositionExportName(
          options.project.title ?? options.project.id,
          options.composition ?? "index.html",
        ),
        fps: options.fps,
        quality:
          options.quality === "draft" || options.quality === "high"
            ? options.quality
            : "standard",
        format: options.format,
        size: output?.size ?? null,
        range: output?.range ?? null,
        startedAt: Date.now(),
        finishedAt: null,
        packageLayer,
        get estimate() {
          return job.state.status === "running"
            ? estimateExportStage(rate, Date.now())
            : null;
        },
        get status() {
          switch (job.state.status) {
            case "done":
              return "complete";
            case "failed":
              return "failed";
            case "cancelled":
              return "cancelled";
            default:
              return "rendering";
          }
        },
        // The upstream cancel route assigns status before calling cancel().
        set status(value) {
          if (value === "cancelled") void cancel().catch(() => {});
        },
        get progress() {
          return job.state.progress * 100;
        },
        get error() {
          return job.state.status === "failed" ? job.state.error : undefined;
        },
        outputPath,
        notes: output?.sidecars?.flatMap(({ notes }) => notes ?? []),
        files:
          sidecars.length || options.format === "wav"
            ? [
                outputPath,
                ...sidecars.map(({ path }) => path),
                ...stems.map(({ path }) => path),
              ]
            : undefined,
        cancel,
      };
      let started = performance.now();
      const publish = async (
        delivery: string,
        files: { staged: string; path: string }[],
      ) => {
        if (isCancelling()) return;
        publishing = true;
        published = await stat(delivery);
        const outputs = [...files, { staged: delivery, path: outputPath }];
        if (!packageLayer && configuration.indexOutput)
          for (const { path, staged } of outputs)
            await configuration
              .indexOutput(options.project.id, path, staged)
              .catch((error: unknown) =>
                console.warn(
                  `Could not add ${basename(path)} to the project's renders:`,
                  error,
                ),
              );
        await publishFiles(outputs);
        state.sizeBytes = published.size;
        if (metadataPath)
          await writeFile(
            metadataPath,
            JSON.stringify({
              status: "complete",
              durationMs: Math.round(performance.now() - started),
            }),
          ).catch((error: unknown) =>
            console.warn("Could not save the export's details:", error),
          );
        state.stage = "Finished";
      };
      task = (async () => {
        if (turn?.waiting) {
          state.stage = "Queued";
          await turn.wait(cancellation.signal);
          if (isCancelling()) return;
          started = performance.now();
          state.stage = "Preparing";
        }
        if (problem) throw new Error(problem);
        const node = Bun.which("node");
        if (!node)
          throw new Error(
            "Node.js 22.19 or newer is required for local exports.",
          );
        await mkdirWithinProjectAsync(options.project.dir, dirname(outputPath));
        // Refuse a taken name before rendering. Publishing refuses it again, so no file is replaced.
        if (existsSync(outputPath))
          throw new Error(
            `A file named "${basename(outputPath)}" is already there. Choose another name.`,
          );
        let sources = output?.frozen
          ? output.sourceSnapshot
          : await configuration.sourceOverrides?.(
              options.project.id,
              state.composition,
              output?.sourceSnapshot,
            );
        if (isCancelling()) return;
        if (options.format === "wav") {
          if (!output?.wav)
            throw new Error("Choose a timeline to export as WAV.");
          await startup;
          const dir = await createStaging(dirname(outputPath));
          staging = dir;
          if (isCancelling()) return;
          const rendered = join(dir, basename(outputPath));
          const files = stems.map(({ role, path }) => ({
            role,
            path,
            staged: join(dir, basename(path)),
          }));
          const mix = startMixWorker({
            projectDir: options.project.dir,
            entryFile: state.composition,
            sources: sources ?? {},
            ...output.wav.mix,
            fps: options.fps,
            wav: {
              outputPath: rendered,
              range: state.range,
              loudness: output.loudness,
              variables: options.variables,
              stems: files.map(({ role, staged }) => ({ role, path: staged })),
            },
          });
          worker = mix.worker;
          let completed = false;
          try {
            for await (const event of mix.events) {
              if (isCancelling()) continue;
              if (event.type === "progress") {
                state.stage = event.stage;
                job.transition({
                  status: "running",
                  progress: event.progress / 100,
                });
              }
              if (event.type === "exported") {
                state.loudness = event.loudness;
                completed = true;
              }
            }
          } catch (error) {
            throw new Error(
              renderFailure(
                "process_audio",
                error instanceof Error ? error.message : String(error),
              ),
            );
          }
          const code = await worker.exited;
          if (isCancelling()) return;
          if (!completed || code !== 0)
            throw new Error("The WAV render stopped before finishing.");
          return publish(rendered, files);
        }
        {
          const path = join(
            options.project.dir,
            options.composition ?? "index.html",
          );
          const html =
            sources?.[path] ??
            (await readFile(path, "utf8").catch(() => undefined));
          const matted =
            html === undefined
              ? null
              : await configuration.prepareMattes?.({
                  projectId: options.project.id,
                  composition: options.composition ?? "index.html",
                  html,
                  range: output?.range
                    ? {
                        start: frameTime(output.range.start, options.fps),
                        end: frameTime(output.range.end, options.fps),
                      }
                    : undefined,
                  signal: cancellation.signal,
                  onWait: (progress) => {
                    state.stage = `Waiting for background mattes ${Math.floor(progress * 100)}%`;
                  },
                });
          if (matted) {
            sources = { ...sources, [path]: matted.html };
            matteCleanup = matted.cleanup;
          }
        }
        if (isCancelling()) return;
        rampRuns = output?.frozen
          ? null
          : ((await configuration.prepareRampRuns?.({
              projectId: options.project.id,
              composition: options.composition ?? "index.html",
              signal: cancellation.signal,
              onWait: (progress) => {
                state.stage = `Preparing ramp audio ${Math.floor(progress * 100)}%`;
              },
            })) ?? null);
        if (isCancelling()) return;
        await startup;
        // The worker's temporary files stay outside the project, which the producer copies.
        scratch = await createOwnedDirectory(
          configuration.scratchDir,
          SCRATCH_PREFIX,
        );
        const projectDir = await renderProjectFolder(
          options.project.dir,
          scratch,
        );
        painter = stillPainter(options.project.dir, cancellation.signal);
        const planned = useDirect
          ? await directPlan(
              options,
              projectDir,
              sources,
              output,
              painter,
              cancellation.signal,
            )
          : undefined;
        const direct = planned && "plan" in planned ? planned : undefined;
        const nvenc =
          direct && configuration.gpu && output?.gpu !== false
            ? (gpu ??= configuration.gpu())
            : undefined;
        const entry = options.composition ?? "index.html";
        const entryPath = join(options.project.dir, entry);
        let holds: number[] | undefined;
        const layerHtml = sources?.[entryPath];
        if (
          options.format === "mov" &&
          output?.range &&
          layerHtml &&
          (!options.pageMotionBlur || options.pageMotionBlur === "off") &&
          !Object.keys(options.variables ?? {}).length
        ) {
          const held = await heldCaptions(
            layerHtml,
            options.project.dir,
            sources,
            output.range,
            options.fps,
          );
          if (held) {
            holds = held.frames;
            sources = { ...sources, ...held.sources };
          }
        }
        // One set of browsers captures every run the browser draws, sized to those frames.
        const overlayRuns = direct ? foregroundSpans(direct.plan.segments) : [];
        const runs =
          direct?.plan.segments.filter(
            (segment) => segment.kind === "capture",
          ) ?? [];
        const marked = output?.range ? [output.range] : undefined;
        const drawn = runs.length ? runs : marked;
        const source =
          drawn &&
          (sources?.[entryPath] ??
            (await readFile(entryPath, "utf8").catch(() => undefined)));
        const narrowed =
          drawn && source !== undefined
            ? captureDocument(source, drawn, options.fps)
            : undefined;
        const captureSource = narrowed === source ? undefined : narrowed;
        // For a mixed export the worker can only use the narrowed document after checking
        // its direct sources. A fallback captures the whole requested range from the full document.
        if (captureSource !== undefined && !runs.length)
          sources = { ...sources, [entryPath]: captureSource };
        // The document a fallback captures: the full one when captured runs were narrowed.
        const html = runs.length ? source : sources?.[entryPath];
        const workload = output?.frozen
          ? {
              ...output.frozen,
              timedMedia:
                html && isTimelinePath(entry)
                  ? timedCaptureMedia(html, !drawn)
                  : undefined,
            }
          : await configuration.workload?.(
              options.project.id,
              entry,
              html,
              !drawn,
            );
        await configuration.releaseMemory?.();
        const available = configuration.freeMemory ?? freemem();
        const outputSize = output?.size;
        const machine = {
          available,
          total: configuration.totalMemory ?? totalmem(),
          threads: configuration.cpus ?? cpuBudget(),
          closableWindow: output?.closableWindow,
          fitsHd:
            !!outputSize && !("problem" in exportSize("1080p", outputSize)),
        };
        const browserPlan = (
          ranges?: readonly NonNullable<ExportOptions["range"]>[],
          sourcePixels?: number,
        ) => {
          if (!workload) return;
          const frames = ranges
            ? ranges.reduce((total, { start, end }) => total + end - start, 0)
            : retimeFrames(
                { start: 0, end: workload.durationFrames },
                workload.fps ?? options.fps,
                options.fps,
              ).end;
          return planCaptureBrowsers({
            ...machine,
            frames,
            sourcePixels,
            outputPixels: outputSize && outputSize.width * outputSize.height,
            codec:
              options.format === "mov" || options.format === "gif"
                ? "prores"
                : options.format === "webm"
                  ? "vp9"
                  : "h264",
          });
        };
        const fallback = browserPlan(
          marked ??
            (direct && (runs.length || overlayRuns.length)
              ? [direct.plan.frames]
              : undefined),
        );
        const plan =
          runs.length && direct
            ? browserPlan(runs, direct.plan.width * direct.plan.height)
            : fallback;
        // Without whole-frame capture, titles may capture while the footage encodes.
        const layerPlan =
          direct && overlayRuns.length
            ? planTitleCapture({
                ...machine,
                frames: Math.max(
                  ...overlayRuns.map(({ start, end }) => end - start),
                ),
                pixels: direct.plan.width * direct.plan.height,
              })
            : undefined;
        const overlap =
          !runs.length &&
          !!layerPlan &&
          "overlap" in layerPlan &&
          layerPlan.overlap;
        if (layerPlan && "refusal" in layerPlan)
          throw new Error(layerPlan.refusal);
        // What captures while the source parts encode.
        const beside =
          direct && overlap && layerPlan
            ? captureBytes({
                frames: Math.max(
                  ...overlayRuns.map(({ start, end }) => end - start),
                ),
                outputPixels: direct.plan.width * direct.plan.height,
                codec: "prores",
                threads: machine.threads,
                browsers: Math.min(layerPlan.browsers, PARALLEL_ENCODES),
              })
            : runs.length && plan && "browsers" in plan && plan.overlap
              ? captureBytes({
                  frames: runs.reduce(
                    (total, { start, end }) => total + end - start,
                    0,
                  ),
                  outputPixels:
                    outputSize && outputSize.width * outputSize.height,
                  threads: machine.threads,
                  browsers: plan.browsers,
                })
              : 0;
        const overlays = [
          ...new Set(overlayRuns.map(({ overlay }) => overlay)),
        ];
        const layers =
          direct &&
          layerPlan &&
          Object.fromEntries(
            overlays.map((overlay) => [
              overlay,
              foregroundDocument(
                direct.html,
                overlay,
                direct.plan.durationFrames,
                options.fps,
                direct.scripted.has(overlay),
              ),
            ]),
          );
        // Captions change only between words and a managed title only while it enters and
        // exits, so each holds one captured frame between those changes.
        const holdLayers =
          direct &&
          layerPlan &&
          Object.fromEntries(
            overlays.flatMap((overlay) => {
              const caption = direct.captions?.hosts.get(overlay);
              const motion =
                caption ?? titleMotion(direct.html, overlay, options.fps);
              const holds =
                motion &&
                captionHolds([motion], direct.plan.frames, options.fps);
              return holds
                ? [
                    [
                      overlay,
                      {
                        holds,
                        sources: caption && { [caption.path]: caption.source },
                      },
                    ],
                  ]
                : [];
            }),
          );
        if (runs.length)
          state.captureNotes = runs.map(({ start, end, reason }) => ({
            start,
            end,
            reason,
          }));
        else if (planned && "reason" in planned) {
          if (planned.captures?.length)
            state.captureNotes = planned.captures.map(
              ({ start, end, reason }) => ({ start, end, reason }),
            );
          else {
            const frames =
              output?.range ??
              retimeFrames(
                { start: 0, end: workload?.durationFrames ?? 0 },
                workload?.fps ?? options.fps,
                options.fps,
              );
            state.captureNotes = [{ ...frames, reason: planned.reason }];
          }
        }
        // The title runs have their own budget and finish before whole-frame capture.
        // Retain the full capture budget in case a source fails verification in the worker.
        if (plan && "refusal" in plan && (!direct || runs.length))
          throw new Error(plan.refusal);
        for (const path of leftovers)
          await remove(path).then(
            () => leftovers.delete(path),
            (error: unknown) =>
              console.warn(
                "Could not remove an earlier export's temporary files:",
                error instanceof Error ? error.message : error,
              ),
          );
        const nvencWorks = (await nvenc) ?? false;
        if (isCancelling()) return;
        // The producer puts work and transaction folders beside the file it writes. Writing into an
        // owned folder on the destination's filesystem lets cancellation remove all of it, and the
        // finished file is linked into place without replacing anything that appeared meanwhile.
        staging = await createStaging(dirname(outputPath));
        // A % anywhere in the path can turn FFmpeg's working files into a sequence.
        // Keep them on the destination drive even when its folder needs a plain name.
        let directory = staging;
        if (staging.includes("%")) {
          directory = join(scratch, "delivery");
          await symlink(staging, directory, "junction");
        }
        const rendered = join(
          directory,
          basename(outputPath).replaceAll("%", "_"),
        );
        if (isCancelling()) return;
        const config: Omit<RenderRequestOptions, "engineConfig"> = {
          fps: options.fps,
          quality:
            options.quality === "draft" || options.quality === "high"
              ? options.quality
              : "standard",
          format: options.format,
          gifLoop: options.gifLoop,
          outputResolution: options.outputResolution,
          entryFile: options.composition,
          variables: options.variables,
          ...encoderJobOptions(options),
          useGpu: options.useGpu,
          pageMotionBlur: options.pageMotionBlur,
        };
        const chromium = browserExecutable();
        const child = Bun.spawn(
          [
            node,
            "--experimental-strip-types",
            configuration.workerPath ??
              fileURLToPath(new URL("./renderWorker.ts", import.meta.url)),
          ],
          {
            // Bun owns a Blob's write, so a worker stopped before reading it cannot fail the server.
            stdin: new Blob([
              JSON.stringify({
                projectDir,
                originalDir:
                  projectDir === options.project.dir
                    ? undefined
                    : options.project.dir,
                outputPath: rendered,
                options: config,
                sources,
                holds,
                rampRuns: rampRuns?.runs,
                range: output?.range,
                loudness: output?.loudness,
                gifTransparent: output?.gifTransparent,
                scopedMedia: workload?.timedMedia !== undefined,
                scratchDir: scratch,
                frameCacheDir: configuration.frameCache?.maxBytes
                  ? configuration.frameCache.dir
                  : undefined,
                freeBytes: configuration.freeBytes,
                gpu: nvencWorks,
                direct: direct && {
                  plan: direct.plan,
                  html: direct.html,
                  memory: {
                    available: machine.available,
                    total: machine.total,
                    closableWindow: machine.closableWindow,
                    threads: machine.threads,
                    // FFmpeg's own choice: one more than the CPUs, 16 at most.
                    decodeThreads: Math.min(
                      16,
                      (configuration.cpus ?? usableCpuCount()) + 1,
                    ),
                    beside,
                  },
                  layers: layers &&
                    layerPlan && {
                      documents: layers,
                      holds: holdLayers,
                      browsers: layerPlan.browsers,
                      sceneBrowsers: layerPlan.sceneBrowsers,
                      overlap,
                    },
                  captureSource: runs.length ? captureSource : undefined,
                  ...(runs.length > 0 &&
                    plan &&
                    "browsers" in plan && {
                      captureBrowsers: plan.browsers,
                      captureEncoders: plan.encoders,
                      encodeFirst: !plan.overlap,
                    }),
                  captureRefusal:
                    fallback && "refusal" in fallback
                      ? fallback.refusal
                      : undefined,
                },
              }),
            ]),
            stdout: "pipe",
            stderr: "pipe",
            // The worker stops once this channel closes, which it does however the server ends.
            ipc() {},
            serialization: "json",
            detached: process.platform !== "win32",
            env: {
              ...process.env,
              HYPERFRAMES_NO_TELEMETRY: "1",
              DO_NOT_TRACK: "1",
              ...(chromium ? { PRODUCER_HEADLESS_SHELL_PATH: chromium } : {}),
              TMPDIR: scratch,
              ...(process.platform === "win32"
                ? { TEMP: scratch, TMP: scratch }
                : {}),
              PUPPETEER_TMP_DIR: scratch,
              PRODUCER_TMP_PROJECT_DIR: scratch,
              HYPERFRAMES_EXTRACT_CACHE_DIR: join(scratch, "frames"),
              PRODUCER_FRAME_DATA_URI_CACHE_BYTES_MB:
                process.env.PRODUCER_FRAME_DATA_URI_CACHE_BYTES_MB ??
                String(FRAME_CACHE_MB),
              ...(fallback && "browsers" in fallback
                ? {
                    PRODUCER_MAX_WORKERS: String(fallback.browsers),
                    // A default of two browsers must not override a one-browser memory budget.
                    PRODUCER_MIN_PARALLEL_FRAMES: String(
                      Number.MAX_SAFE_INTEGER,
                    ),
                    // From 1,000 frames HyperFrames allows a browser per 2.5 CPUs, which leaves four
                    // CPUs one browser though its two-spare limit allows two. Larger machines keep
                    // its limit, as do hand-set limits and a hand-chosen GPU or fast capture. Those turn
                    // on drawElement capture, whose parallel route starts three browsers once sizing
                    // allows more than one.
                    ...((configuration.cpus ?? usableCpuCount()) <= 4 &&
                      [
                        "PRODUCER_LARGE_RENDER_THRESHOLD",
                        "PRODUCER_CORES_PER_WORKER",
                        "PRODUCER_BROWSER_GPU_MODE",
                        "PRODUCER_EXPERIMENTAL_FAST_CAPTURE",
                      ].every((name) => process.env[name] === undefined) && {
                        PRODUCER_LARGE_RENDER_THRESHOLD: String(
                          Number.MAX_SAFE_INTEGER,
                        ),
                      }),
                  }
                : {}),
            },
          },
        );
        worker = child;
        errors = diagnostics(child.stderr);
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let remaining = "";
        let completed = false;
        let deliveredGain: ExportDeliveryGain | undefined;
        // HyperFrames publishes its failure as a progress event with no stage, so remember the last one.
        let reached = state.stageProgress?.code;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          remaining += decoder.decode(value, { stream: true });
          const lines = remaining.split("\n");
          remaining = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("CUTROOM_RENDER:")) continue;
            const event = WorkerEvent.parse(
              JSON.parse(line.slice("CUTROOM_RENDER:".length)),
            );
            if (event.type === "progress") {
              if (job.state.status !== "running") continue;
              const lane = event.lane ?? "export";
              const startup = startups.get(lane);
              if (event.stageProgress?.code !== "start_browsers") {
                clearTimeout(startup?.timer);
                startups.delete(lane);
              } else if (!startup || startup.stage !== event.stage) {
                // Each startup step restarts the limit, including HyperFrames moving a stuck page to a fresh browser.
                clearTimeout(startup?.timer);
                startups.set(lane, {
                  stage: event.stage,
                  timer: setTimeout(() => {
                    const free = freemem();
                    failure = `The export's browsers made no progress starting for ${Math.round(startupTimeoutMs / 1000)} seconds, so it was stopped. ${free < 2 * 1024 ** 3 ? `Only ${(free / 1024 ** 3).toFixed(1)} GB of memory was free; close other apps and try again.` : "Try again."}`;
                    stopWorker();
                  }, startupTimeoutMs),
                });
              }
              if (event.lane) continue;
              job.transition({
                status: "running",
                progress: Math.max(
                  job.state.progress,
                  Math.min(1, event.progress / 100),
                ),
              });
              state.stage = event.stage;
              state.stageProgress = event.stageProgress;
              reached = event.stageProgress?.code ?? reached;
              rate = sampleExportRate(rate, event.stageProgress, Date.now());
            }
            // A worker stopped for a startup stall reports the abort; keep the stall as the cause.
            if (event.type === "error" && !failure) {
              if (event.cancelled) void cancel().catch(() => {});
              else if (event.refused) failure = event.message;
              else
                failure = renderFailure(
                  event.stage ?? reached ?? "compile",
                  event.message,
                );
            }
            if (event.type === "capture-fallback")
              state.captureNotes = [event.note];
            if (event.type === "note")
              state.notes = [...(state.notes ?? []), event.note];
            if (event.type === "complete") {
              completed = true;
              state.audioLoweredDb = event.audioLoweredDb;
              deliveredGain = event.deliveredGain;
              state.renderer = event.renderer;
              state.encoder = event.encoder;
              state.gpuFailure = event.gpuFailure;
            }
          }
        }
        const exitCode = await child.exited;
        const stderr = await errors;
        if (isCancelling()) return;
        if (!completed || exitCode !== 0)
          throw new Error(
            failure ||
              // Startup failures cannot send a structured event. Keep the bounded stderr tail's cause.
              renderFailure(
                reached ?? "compile",
                stderr.trim() || `Renderer exited with code ${exitCode}.`,
              ),
          );
        let delivery = rendered;
        if (deliveredGain) {
          state.stage = "Checking audio levels";
          delivery = await checkDelivery(
            rendered,
            deliveredGain,
            state,
            cancellation.signal,
          );
          if (isCancelling()) return;
        }
        const files = [];
        for (const { path, text } of sidecars) {
          const staged = join(staging, basename(path));
          await writeFile(staged, text, { flag: "wx" });
          files.push({ staged, path });
        }
        await publish(delivery, files);
      })()
        .catch((error: unknown) => {
          failure = error instanceof Error ? error.message : String(error);
          stopWorker();
        })
        .finally(async () => {
          try {
            await worker?.exited;
            signalWorker("SIGKILL");
            // The group includes Chromium, which writes its profile into the scratch folder.
            if (worker && process.platform !== "win32")
              await processGroupExited(worker.pid, 5000).catch(
                (error: unknown) => {
                  for (const path of [scratch, staging])
                    if (path) leftovers.add(path);
                  throw error;
                },
              );
            await errors;
            const cleanup: Promise<unknown>[] = [];
            // Cleanup touches only what this job made; the destination is the user's once linked.
            if (!turn?.waiting && metadataPath && (isCancelling() || failure))
              cleanup.push(rm(metadataPath, { force: true }));
            if (scratch) cleanup.push(remove(scratch));
            if (matteCleanup) cleanup.push(matteCleanup());
            rampRuns?.release();
            if (painter) cleanup.push(painter.release());
            if (worker && options.format !== "wav") cleanup.push(pruneFrames());
            // A folder moved mid-export takes staging with it; say so rather than claim it was removed.
            if (staging)
              cleanup.push(
                existsSync(staging)
                  ? remove(staging)
                  : Promise.reject(
                      new Error(
                        `The export folder moved during the export, so its hidden ${basename(staging)} folder, which may hold the render, could not be removed.`,
                      ),
                    ),
              );
            const failures = (await Promise.allSettled(cleanup))
              .filter((result) => result.status === "rejected")
              .map((result) =>
                result.reason instanceof Error
                  ? result.reason.message
                  : String(result.reason),
              );
            if (failures.length) throw new Error(failures.join("\n"));
          } catch (error) {
            // Keep the render's own cause first; the cleanup problem follows it.
            cleanupFailure = [
              failure,
              error instanceof Error ? error.message : String(error),
            ]
              .filter(Boolean)
              .join(" ");
          } finally {
            clearTimeout(stopTimeout);
            for (const { timer } of startups.values()) clearTimeout(timer);
            if (cleanupFailure)
              job.transition({
                status: "failed",
                progress: job.state.progress,
                error: cleanupFailure,
              });
            else if (isCancelling())
              job.transition({
                status: "cancelled",
                progress: job.state.progress,
              });
            else if (failure)
              job.transition({
                status: "failed",
                progress: job.state.progress,
                error: failure,
              });
            else job.transition({ status: "done", progress: 1 });
            state.finishedAt = Date.now();
            const file = published;
            const range = output?.checkRange;
            if (state.status === "complete" && file && range && !packageLayer) {
              const input = { file: renderIdentity(outputPath, file), range };
              state.checks = { status: "checking" };
              state.pendingChecks = [input];
              queueCheck(input, (result) => {
                state.checks = result;
                state.pendingChecks = undefined;
                state.checkedAt = Date.now();
                notify(state);
              });
            }
            notify(state);
          }
        });
      return { state, task };
    },
  };
  return {
    queueCheck,
    get(jobId: string) {
      prune();
      return jobs.get(jobId);
    },
    latest(projectId: string) {
      prune();
      return [...jobs.values()].findLast(
        (job) => job.projectId === projectId && !job.packageLayer,
      );
    },
    active,
    reservedNames(directory: string) {
      const names: string[] = [];
      for (const job of jobs.values())
        if (job.status === "rendering" && job.reserved?.directory === directory)
          names.push(...job.reserved.files);
      return names;
    },
    running: () =>
      [...jobs.values()].filter(
        (job) => !job.packageLayer && job.status === "rendering",
      ),
    /** Whether NVENC works, probed once. False when the server keeps exports on the CPU. */
    gpuAvailable: () =>
      configuration.gpu
        ? (gpu ??= configuration.gpu())
        : Promise.resolve(false),
    subscribe(listener: (job: RenderState) => void) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    start(
      options: RenderOptions | SoundOptions,
      output?: ExportRequest,
      packageLayer = false,
    ): RenderState {
      if (closing.signal.aborted)
        throw new HttpError(503, "The renderer is shutting down.");
      const running = active(options.project.id);
      if (running)
        throw new HttpError(
          409,
          `Export "${running.name}" to "${basename(running.outputPath)}" is ${running.stage === "Queued" ? "queued" : "running"}. Please wait for it to finish or cancel it with export_cancel using jobId "${running.id}".`,
        );
      // The parent Resolve package already owns the renderer for these layers.
      const turn = packageLayer
        ? undefined
        : queue.reserve(
            options.project.id,
            options.composition ?? "index.html",
          );
      const run = worker.run.bind(worker, turn);
      const { state, task } = output?.passes?.length
        ? renderAngles(options, output, output.passes, announce, run)
        : run(options, output, packageLayer, announce);
      if (output && !packageLayer)
        state.reserved = {
          directory: output.directory,
          files: [
            ...(output.passes ?? [output]).flatMap((pass) => [
              pass.filename,
              ...(pass.sidecars ?? []).map((file) => file.filename),
            ]),
            ...(output.wav?.stems ?? []).map((stem) => stem.filename),
          ],
        };
      if (turn) void task.then(turn.release, turn.release);
      prune();
      jobs.set(options.jobId, state);
      announce(state);
      return state;
    },
    async cancelAll() {
      closing.abort();
      await startup;
      const results = await Promise.allSettled(
        [...jobs.values()]
          .filter((state) => state.status === "rendering")
          .map((state) => state.cancel()),
      );
      await checking;
      const failures = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (failures.length)
        throw new AggregateError(failures, "Render cleanup failed.");
    },
  };
}
