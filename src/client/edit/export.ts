import { z } from "zod";
import { create } from "zustand";
import type { Fps } from "../../shared/timeline/schema";
import {
  ExportJobSchema,
  exportRange,
  RendersSchema,
  ResolveExportJobSchema,
  ResolveExportSchema,
  retimeFrames,
} from "../../shared/export";
import type {
  ExportFormat,
  ExportOptions,
  ExportQuality,
  ResolveExport,
  ResolveExportJob,
} from "../../shared/export";
import { useWorkspace } from "../workspace";
import { trackRows } from "../timeline/math";
import { ROOT_COMPOSITION, afterExportEdits, useTimeline } from "./timeline";
import { subscribeProjectEvents } from "../api";
import type { VariableValues } from "../../shared/variables";

export interface ExportJob {
  angles?: z.infer<typeof ExportJobSchema>["angles"];
  projectId: string;
  composition?: string;
  checks?: z.infer<typeof ExportJobSchema>["checks"];
  name: string;
  jobId: string | null;
  outputPath: string;
  suggestedName?: string;
  files?: string[];
  /** The export's own rate, which its frames count in. */
  fps: Fps;
  /** The rendered frame. */
  size: { width: number; height: number } | null;
  /** Null for a whole-timeline export of a project that is not open. */
  frames: { start: number; end: number } | null;
  /** In the export's own frames; null for a whole-timeline export. */
  range: z.infer<typeof ExportJobSchema>["range"];
  quality: ExportQuality;
  format: ExportFormat;
  status:
    | "starting"
    | "rendering"
    | "cancelling"
    | "complete"
    | "failed"
    | "cancelled";
  progress: number;
  stage: string;
  stageProgress?: z.infer<typeof ExportJobSchema>["stageProgress"];
  estimate: z.infer<typeof ExportJobSchema>["estimate"];
  captureNotes?: z.infer<typeof ExportJobSchema>["captureNotes"];
  error: string;
  startedAt: number;
  finishedAt: number | null;
  notice: string;
  sizeBytes: number | null;
  loudness?: z.infer<typeof ExportJobSchema>["loudness"];
}

export const useExport = create(() => ({
  job: null as ExportJob | null,
  controlError: "",
  /** The Resolve export running in the open project. Its layers also run as `job`, one at a time. */
  resolveJob: null as ResolveExportJob | null,
  /** Each project's Resolve export: running, its result or why it failed. */
  resolveExports: {} as Record<
    string,
    "working" | ResolveExport | Error | null | undefined
  >,
}));
export const exportActive = (job: Pick<ExportJob, "status"> | null) =>
  job !== null && ["starting", "rendering", "cancelling"].includes(job.status);
export const checkingExport = (job: ExportJob) =>
  job.checks?.status === "checking" ||
  job.angles?.some((angle) => angle.checks?.status === "checking");

async function renderApi<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
) {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}) },
  });
  const value: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(value);
    throw new Error(
      error.success ? error.data.error : `Request failed (${response.status}).`,
    );
  }
  return schema.parse(value);
}

const updateJob = (change: Partial<ExportJob>) =>
  useExport.setState(({ job }) => ({ job: job && { ...job, ...change } }));

function receiveExport(job: z.infer<typeof ExportJobSchema>) {
  const current = useExport.getState().job;
  const sameJob = current?.jobId === job.jobId;
  if (current?.status === "starting") return;
  // The server sends every job rendering before it finishes, so an unknown finished job is one the editor already dismissed.
  if (!sameJob && job.status !== "rendering") return;
  if (
    sameJob &&
    current.status === "complete" &&
    (job.status === "rendering" || !checkingExport(current))
  )
    return;
  const open = useTimeline.getState();
  const timeline =
    open.projectId === job.projectId ? open.view?.timeline : undefined;
  const frames = sameJob
    ? current.frames
    : (job.range ??
      (timeline
        ? retimeFrames(
            { start: 0, end: timeline.duration },
            timeline.fps,
            job.fps,
          )
        : null));
  const size = timeline ? useWorkspace.getState().composition : null;
  let notice = sameJob ? current.notice : "";
  const notes = [
    ...(job.audioLoweredDb === undefined
      ? []
      : [
          `Audio lowered ${job.audioLoweredDb.toFixed(1)} dB to prevent clipping.`,
        ]),
    ...(job.notes ?? []),
  ];
  for (const note of notes)
    if (!notice.includes(note))
      notice = [notice, note].filter(Boolean).join(" ");
  useExport.setState({
    controlError: "",
    job: {
      ...job,
      suggestedName: sameJob ? current.suggestedName : undefined,
      status:
        sameJob && current.status === "cancelling" && job.status === "rendering"
          ? "cancelling"
          : job.status,
      size:
        job.size ??
        (sameJob
          ? current.size
          : size?.width && size.height
            ? { width: size.width, height: size.height }
            : null),
      frames,
      error: job.error ?? "",
      notice,
    },
  });
  useWorkspace.setState({ exporting: job.status === "rendering" });
}

/** Ends a project's Resolve export with its result or why it failed; null when it was stopped. */
export const settleResolveExport = (
  projectId: string,
  outcome: ResolveExport | Error | null,
) =>
  useExport.setState(({ job, resolveJob, resolveExports }) => ({
    job: job?.projectId === projectId ? null : job,
    resolveJob: resolveJob?.projectId === projectId ? null : resolveJob,
    resolveExports: { ...resolveExports, [projectId]: outcome },
  }));

function receiveResolveExport(job: ResolveExportJob) {
  if (job.status === "rendering") {
    useExport.setState({ resolveJob: job });
    return;
  }
  // The request that started this export may have settled it already.
  if (useExport.getState().resolveJob?.jobId !== job.jobId) return;
  settleResolveExport(
    job.projectId,
    job.result ?? (job.error === null ? null : new Error(job.error)),
  );
}

/** Discover jobs created by another editor or MCP client, including on reconnect. */
export function observeExports(projectId: string, followingId?: string) {
  const closing = new AbortController();
  const observe = (job: z.infer<typeof ExportJobSchema>) => {
    if (closing.signal.aborted) return;
    if (
      followingId &&
      (job.jobId !== followingId ||
        useExport.getState().job?.jobId !== followingId)
    )
      return;
    receiveExport(job);
  };
  const stop = subscribeProjectEvents(projectId, "export", (event) => {
    const value: unknown = JSON.parse(String(event.data));
    const parsed = ExportJobSchema.safeParse(value);
    if (parsed.success) observe(parsed.data);
    const resolving = ResolveExportJobSchema.safeParse(value);
    if (!followingId && resolving.success) receiveResolveExport(resolving.data);
  });
  const refresh = async () => {
    const current = useExport.getState().job;
    if (
      current?.projectId === projectId &&
      current.jobId &&
      (exportActive(current) || checkingExport(current))
    ) {
      observe(
        await renderApi(
          `/render/${encodeURIComponent(current.jobId)}`,
          ExportJobSchema,
          { signal: closing.signal },
        ),
      );
      return;
    }
    if (followingId) return;
    const { jobs } = await renderApi(
      "/export-jobs",
      z.object({ jobs: z.array(ExportJobSchema) }),
      { signal: closing.signal },
    );
    // An open project owns its indicator. A previous export is still reachable
    // after switching projects, until this project has one of its own.
    const own = jobs.find((job) => job.projectId === projectId);
    const state = useExport.getState();
    if (own) return observe(own);
    const running = jobs.find((job) => job.stage !== "Queued");
    if (running && !state.job && !state.resolveJob) observe(running);
  };
  const load = () =>
    void refresh().catch((error: unknown) => {
      if (!closing.signal.aborted)
        useExport.setState({
          controlError: error instanceof Error ? error.message : String(error),
        });
    });
  const stopReady = subscribeProjectEvents(projectId, "ready", load);
  load();
  return () => {
    closing.abort();
    stop();
    stopReady();
    // An export that ends while nothing follows it would otherwise show as running for good.
    useExport.setState(({ resolveJob }) =>
      resolveJob?.projectId === projectId ? { resolveJob: null } : {},
    );
  };
}

/** The project's past renders, newest first. */
export const listRenders = (projectId: string) =>
  renderApi(
    `/projects/${encodeURIComponent(projectId)}/exports`,
    RendersSchema,
  ).then(({ renders }) => renders);

/** Deletes one of the project's renders from disk. */
export const deleteRender = (projectId: string, path: string) =>
  renderApi(
    `/projects/${encodeURIComponent(projectId)}/exports`,
    z.object({ deleted: z.string() }),
    { method: "DELETE", body: JSON.stringify({ path }) },
  );

let cachedExportGpu: boolean | null = null;
let exportGpuProbe: Promise<boolean> | null = null;

/** Cached GPU export capability once probed, or null while unresolved. */
export const cachedExportGpuAvailable = () => cachedExportGpu;

/** Whether exports drawn from their sources can encode on the GPU. */
export const exportGpuAvailable = (): Promise<boolean> => {
  if (cachedExportGpu !== null) return Promise.resolve(cachedExportGpu);
  if (!exportGpuProbe) {
    exportGpuProbe = renderApi(
      "/export-gpu",
      z.object({ available: z.boolean() }),
    )
      .then(({ available }) => {
        cachedExportGpu = available;
        return available;
      })
      // Without an answer the dialog offers no GPU choice, and exports keep the server's default.
      .catch(() => false)
      .finally(() => {
        exportGpuProbe = null;
      });
  }
  return exportGpuProbe;
};

/**
 * Writes a DaVinci Resolve folder of the composition the editor shows, once the edits already
 * shown have settled. Its layers render as ordinary jobs, which the dialog follows meanwhile.
 */
export async function exportForResolve(
  projectId: string,
  options: {
    directory: string;
    copyMedia: boolean;
    variables: VariableValues;
  },
) {
  // Later edits save in the same queue, so only the start of the export waits in it.
  const composition = await afterExportEdits(
    projectId,
    async (view) => view.composition,
  );
  return renderApi(
    `/projects/${encodeURIComponent(projectId)}/export`,
    ResolveExportSchema,
    {
      method: "POST",
      body: JSON.stringify({
        format: "resolve",
        range: "timeline",
        directory: options.directory,
        copyMedia: options.copyMedia,
        ...(composition && composition !== ROOT_COMPOSITION && { composition }),
        ...(Object.keys(options.variables).length && {
          variables: options.variables,
        }),
      }),
    },
  );
}

let latestExportRun = 0;

/** Starts the existing Studio job after all edits already shown have settled. */
export async function exportProject(
  projectId: string,
  name: string,
  options: ExportOptions,
  choice: "timeline" | "marks",
  output: {
    quality: ExportQuality;
    format: ExportFormat;
    gifLoop?: number;
    fps: Fps;
    /** The MP4 picture's bitrate cap in Mbps. */
    maxBitrate?: number;
    size: { width: number; height: number } | null;
    /** HyperFrames' size preset when the export draws at another size than the composition's. */
    resolution: string | undefined;
    /** Composition variable overrides, only those that differ from a default. */
    variables: VariableValues;
  },
) {
  if (exportActive(useExport.getState().job)) return;
  const shown = useTimeline.getState().view;
  if (!shown) return;
  const { timeline, composition } = shown;
  const frames = exportRange(timeline, choice);
  const run = ++latestExportRun;
  let activeJobId: string | null = null;
  const ownsJob = () => {
    const current = useExport.getState().job;
    if (!current || run !== latestExportRun) return false;
    return activeJobId === null
      ? current.jobId === null && current.status === "starting"
      : current.jobId === activeJobId;
  };
  useExport.setState({
    controlError: "",
    job: {
      projectId,
      composition,
      name,
      jobId: null,
      outputPath: `${options.directory}/${options.filename}`,
      suggestedName:
        options.automaticName && !options.angles ? options.filename : undefined,
      fps: output.fps,
      size: output.size,
      frames: retimeFrames(frames, timeline.fps, output.fps),
      range:
        choice === "marks"
          ? retimeFrames(frames, timeline.fps, output.fps)
          : null,
      quality: output.quality,
      format: output.format,
      status: "starting",
      progress: 0,
      stage: "Waiting for edits",
      estimate: null,
      error: "",
      startedAt: Date.now(),
      finishedAt: null,
      notice: "",
      sizeBytes: null,
    },
  });
  useWorkspace.setState({ exporting: true });
  try {
    const jobId = await afterExportEdits(projectId, async (view) => {
      const current = view.timeline;
      const range = exportRange(current, choice);
      const { rows } = trackRows(current.tracks, {
        video: 0,
        audio: 0,
        seam: 0,
        divider: 0,
      });
      const buses = current.authoredAudioGroups ?? [];
      const busName = ({ id, label }: { id: string; label?: string }) =>
        label ?? id;
      const solo = [
        ...rows.filter(({ track }) => track.solo).map(({ id }) => id),
        ...buses.filter(({ solo }) => solo).map(busName),
      ];
      const muted = [
        ...rows.filter(({ track }) => track.muted).map(({ id }) => id),
        ...buses.filter(({ muted }) => muted).map(busName),
      ];
      updateJob({
        frames: retimeFrames(range, current.fps, output.fps),
        notice: [
          solo.length
            ? `${solo.join(", ")} soloed, other audio is silent.`
            : "",
          muted.length ? `${muted.join(", ")} muted.` : "",
        ]
          .filter(Boolean)
          .join(" "),
      });
      const ffmpeg = await renderApi(
        "/environment/ffmpeg",
        z.object({
          ok: z.boolean(),
          title: z.string().optional(),
          hint: z.string().optional(),
        }),
      );
      if (!ffmpeg.ok)
        throw new Error(
          [ffmpeg.title, ffmpeg.hint].filter(Boolean).join(". ") ||
            "FFmpeg is missing.",
        );
      const started = await renderApi(
        `/projects/${encodeURIComponent(projectId)}/render`,
        z.object({ jobId: z.string(), outputPath: z.string() }),
        {
          method: "POST",
          body: JSON.stringify({
            format: output.format,
            quality: output.quality,
            fps: `${output.fps.num}/${output.fps.den}`,
            gifLoop: output.gifLoop,
            ...(output.maxBitrate && {
              maxBitrate: `${output.maxBitrate}M`,
            }),
            ...(output.resolution && { resolution: output.resolution }),
            ...(composition !== ROOT_COMPOSITION && { composition }),
            ...(Object.keys(output.variables).length && {
              variables: output.variables,
            }),
            cutroom: { ...options, range: choice === "marks" ? range : null },
          }),
        },
      );
      if (ownsJob()) {
        activeJobId = started.jobId;
        updateJob({
          jobId: started.jobId,
          outputPath: started.outputPath,
          status: "rendering",
          stage: "Preparing",
        });
      }
      return started.jobId;
    });
    const latest = await renderApi(
      `/render/${encodeURIComponent(jobId)}`,
      ExportJobSchema,
    );
    if (ownsJob()) receiveExport(latest);
  } catch (error) {
    if (ownsJob() && exportActive(useExport.getState().job)) {
      updateJob({
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        finishedAt: Date.now(),
      });
    }
  } finally {
    if (run === latestExportRun) {
      useWorkspace.setState({
        exporting: exportActive(useExport.getState().job),
      });
    }
  }
}

/** Stops the whole Resolve export, not only the layer it is rendering. */
export async function cancelResolveExport(job: ResolveExportJob) {
  const stopped = await renderApi(
    `/render/${encodeURIComponent(job.jobId)}/cancel`,
    ResolveExportJobSchema,
    { method: "POST" },
  );
  if (stopped.status === "cancelled") settleResolveExport(job.projectId, null);
}

export async function cancelExport() {
  const job = useExport.getState().job;
  if (!job?.jobId || !exportActive(job) || job.status === "cancelling") return;
  const jobId = job.jobId;
  updateJob({ status: "cancelling" });
  try {
    const cancelled = await renderApi(
      `/render/${encodeURIComponent(jobId)}/cancel`,
      ExportJobSchema,
      { method: "POST" },
    );
    if (useExport.getState().job?.jobId === jobId) receiveExport(cancelled);
  } catch (error) {
    if (useExport.getState().job?.jobId !== jobId) return;
    useExport.setState({
      controlError: error instanceof Error ? error.message : String(error),
    });
    if (useExport.getState().job?.status === "cancelling")
      updateJob({ status: "rendering" });
  }
}
