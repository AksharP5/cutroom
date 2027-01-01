import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import type { z } from "zod";
import {
  angleNames,
  availableAngles,
  compositionExportName,
  defaultExportRange,
  exportChapters,
  exportFormatDetails,
  exportFormats,
  exportFps,
  exportQualities,
  exportRates,
  exportSize,
  exportSizes,
  ExportOptionsSchema,
  ExportDefaultsSchema,
  ExportLoudnessSchema,
  ExportSceneSchema,
  exportLoudnessTargets,
  GifLoopSchema,
  ExportMaxBitrateSchema,
  exportRange,
  exportFilename,
  exportNameTooLong,
  noCaptions,
} from "../../shared/export";
import type { CaptionsView } from "../../shared/captions";
import type {
  ExportAngle,
  ExportDefaults,
  ExportFormat,
  ExportLoudness,
  ExportQuality,
  ExportScene,
  ExportSize,
  ResolveExport,
  ResolveExportJob,
} from "../../shared/export";
import { api } from "../api";
import {
  CaptionsListSchema,
  StaleCaptions,
} from "../components/CaptionControls";
import { FileDialog } from "../components/FileDialog";
import { Modal } from "../components/Modal";
import { SelectMenu } from "../components/SelectMenu";
import { hint, useKeymap } from "../keymap";
import { useWorkspace } from "../workspace";
import {
  cachedExportGpuAvailable,
  cancelExport,
  cancelResolveExport,
  checkingExport,
  exportActive,
  exportForResolve,
  exportGpuAvailable,
  exportProject,
  observeExports,
  settleResolveExport,
  useExport,
} from "./export";
import type { ExportJob } from "./export";
import { PictureCheckSchema } from "../../shared/pictureCheck";
import { formatTimecode } from "../../shared/timeline/timecode";
import { stemProblem } from "../../shared/timeline/loudness";
import { sceneName } from "../../shared/timeline/scene";
import { TimecodeText } from "../components/TimecodeText";
import { useTimeline } from "./timeline";
import { transport } from "./transport";
import { showSource } from "./source";
import { captureFrame } from "./capture";
import {
  ExportVariables,
  exportVariables,
  previewDrafts,
} from "./ExportVariables";
import { RendersList, formatBytes } from "./RendersList";
import { CaptureNotes } from "./CaptureNotes";
import "./export.css";

type LoudnessChoice = "off" | `${ExportLoudness}`;

const formatNames: Record<ExportFormat, string> = {
  mp4: "MP4",
  mov: "MOV",
  webm: "WebM",
  gif: "GIF",
  wav: "WAV",
};
const sizeNames: Record<ExportSize, string> = {
  project: "Project",
  "1080p": "1080p",
  "4k": "4K",
};
type RateChoice = "project" | `${(typeof exportRates)[number]}`;
const rateLabel = (fps: { num: number; den: number }) =>
  `${Number((fps.num / fps.den).toFixed(3))} fps`;

const stripExportExtOnce = (name: string) =>
  name.replace(/\.(mp4|mov|webm|gif|wav)\s*$/i, "");

const withFormatExt = (stem: string, format: ExportFormat) => {
  const clean = stem.trim();
  return clean ? `${clean}.${format}` : "";
};

/** Keep the raw filesystem failure available while explaining what to do in the form. */
function exportFailure(raw: string) {
  const code =
    /^([A-Z]+):/.exec(raw)?.[1] ??
    /This folder can't receive the export \(([A-Z]+)\)/.exec(raw)?.[1];
  if (code === "ENOSPC" || /no space left on device/i.test(raw))
    return "The disk is full. Free up space or choose another location.";
  if (/^This (?:folder does not exist|is not a folder):/.test(raw))
    return "This folder does not exist. Choose another location.";
  const folder =
    /, (?:realpath|mkdir) /.test(raw) ||
    (raw.includes("mkdtemp ") && raw.includes(".cutroom-render-")) ||
    raw.startsWith("This folder can't receive the export");
  if (!folder) return raw;
  if (code === "ENOENT" || code === "ENOTDIR")
    return "This folder does not exist. Choose another location.";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS")
    return "Cutroom cannot write to this folder. Choose another location.";
  return raw;
}

/** The folder the last open suggested, shown greyed while a reopened dialog asks again. Never submitted. */
let lastFolder: { projectId: string; directory: string } | null = null;
const multipleByProject = new Map<
  string,
  { selected: ExportAngle[]; includeOverlays: boolean }
>();

function angleProgress(job: Pick<ExportJob, "angles"> | null) {
  const current = job?.angles?.find(({ status }) => status === "rendering");
  if (!current || !job?.angles) return;
  return `${angleNames[current.angle]} · ${job.angles.filter(({ status }) => status === "waiting").length} left`;
}

function deliveredLoudness({
  lufs,
  truePeak,
  limitedDb,
}: NonNullable<ExportJob["loudness"]>) {
  const limit =
    limitedDb >= 0.05 ? `, limited by up to ${limitedDb.toFixed(1)} dB` : "";
  return `${lufs.toFixed(1)} LUFS, peaks ${truePeak.toFixed(1)} dBTP${limit}`;
}

function showLocationEnd(input: HTMLInputElement | null) {
  if (input?.isConnected && document.activeElement !== input)
    input.scrollLeft = input.scrollWidth;
}

function humanDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function JobProgress({
  job,
}: {
  job: Pick<
    ExportJob,
    | "angles"
    | "status"
    | "stage"
    | "stageProgress"
    | "estimate"
    | "startedAt"
    | "finishedAt"
  > & {
    /** Null while nothing says how far along the export is. */
    progress: number | null;
  };
}) {
  const [now, setNow] = useState(Date.now());
  const active = exportActive(job);
  const angle = angleProgress(job);
  const queued = job.stage === "Queued" && job.status === "rendering";
  useEffect(() => {
    if (!active || queued) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, queued]);
  const elapsed = (job.finishedAt ?? now) - job.startedAt;
  const remaining = job.status === "rendering" ? job.estimate : null;
  const percent =
    queued || job.progress === null ? null : Math.floor(job.progress);
  const stageFrames =
    active &&
    job.stageProgress?.code !== "process_audio" &&
    job.stageProgress?.code !== "assemble" &&
    job.stageProgress?.done !== undefined &&
    job.stageProgress?.total !== undefined
      ? `frame ${job.stageProgress.done.toLocaleString()} of ${job.stageProgress.total.toLocaleString()}`
      : null;
  const stageCounts =
    stageFrames !== null &&
    job.stage.includes(
      `${job.stageProgress?.done}/${job.stageProgress?.total}`,
    );
  return (
    <div className="export-progress">
      <div className="export-progress-label">
        <span className="export-progress-stage">
          <span>
            {job.status === "cancelling"
              ? "Stopping and removing partial output"
              : queued
                ? "Waiting for the current export to finish"
                : job.status === "complete"
                  ? "Finished"
                  : angle
                    ? `${angle} · ${job.stage}`
                    : job.stage}
          </span>
          {stageFrames && !stageCounts && (
            <span className="export-progress-frames mono">{stageFrames}</span>
          )}
        </span>
        {percent !== null && (
          <span className="export-progress-percent mono">{percent}%</span>
        )}
      </div>
      {percent !== null && (
        <div
          className="export-bar"
          role="progressbar"
          aria-label="Export progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span style={{ transform: `scaleX(${percent / 100})` }} />
        </div>
      )}
      {!queued && (
        <div className="export-clock mono">
          {job.status === "complete"
            ? `Took ${humanDuration(elapsed)}`
            : `${humanDuration(elapsed)} so far`}
          {remaining &&
            `,\u00a0about ${humanDuration(remaining.milliseconds)} left in this step`}
        </div>
      )}
    </div>
  );
}

/** Only a Resolve export's layers say how far along they are. Copying and converting do not. */
const measuredProgress = (job: ResolveExportJob | null) =>
  job?.progress || null;

/** One entry point owns the dialog and shortcut; the job outlives either. */
export function ExportControl({
  projectId,
  projectName,
  savingScript,
}: {
  projectId: string;
  projectName: string;
  savingScript: boolean;
}) {
  const [dialog, setDialog] = useState<"closed" | "open" | "hidden">("closed");
  const ready = useTimeline(
    (state) => state.projectId === projectId && state.view !== null,
  );
  const job = useExport((state) => state.job);
  const resolveJob = useExport(({ resolveJob }) =>
    resolveJob?.projectId === projectId ? resolveJob : null,
  );
  const resolveOutcome = useExport((state) => state.resolveExports[projectId]);
  const resolving = resolveJob !== null || resolveOutcome === "working";
  const active = resolving || exportActive(job);
  const previous =
    job &&
    job.projectId !== projectId &&
    (exportActive(job) || checkingExport(job))
      ? job
      : null;
  const previousId = previous?.jobId;
  const previousProject = previous?.projectId;
  useEffect(() => {
    if (ready) return observeExports(projectId);
  }, [ready, projectId]);
  useEffect(() => {
    if (previousProject && previousId)
      return observeExports(previousProject, previousId);
  }, [previousProject, previousId]);
  useEffect(() => {
    const { job } = useExport.getState();
    if (job && !exportActive(job) && job.projectId !== projectId)
      useExport.setState({ job: null, controlError: "" });
  }, [projectId]);
  useEffect(() => {
    void exportGpuAvailable();
  }, []);
  const show = () => setDialog("open");
  const capture = () => void captureFrame(projectId);
  const progress = resolving ? measuredProgress(resolveJob) : job?.progress;
  const queued = active && (resolving ? resolveJob : job)?.stage === "Queued";
  const percent =
    active && !queued && progress != null ? Math.floor(progress) : null;
  const angle = resolving ? undefined : angleProgress(job);
  const failed =
    !active && (job?.status === "failed" || resolveOutcome instanceof Error);
  const complete =
    !active && !failed && (job?.status === "complete" || !!resolveOutcome);
  const missed = complete
    ? job?.angles?.filter(({ status }) => status === "failed")
    : undefined;
  const partial = missed?.length
    ? `${missed.map(({ angle }) => angleNames[angle]).join(" and ")} failed`
    : undefined;
  useKeymap({
    workspacePrimaryWorkspaceDeliver: show,
    viewStillsStillGrab: capture,
  });
  return (
    <>
      <button
        className="edit-export export-indicator"
        aria-haspopup="dialog"
        aria-label={
          queued
            ? "Export queued"
            : active
              ? [
                  "Exporting",
                  angle && `${angle} ·`,
                  percent !== null && `${percent}%`,
                ]
                  .filter(Boolean)
                  .join(" ")
              : complete
                ? (partial ?? "Export complete")
                : failed
                  ? "Export failed"
                  : "Export"
        }
        data-active={active || undefined}
        data-failed={failed || undefined}
        title={hint("workspacePrimaryWorkspaceDeliver")}
        onClick={show}
      >
        {active ? (
          <span className="export-indicator-active">
            <span>{queued ? "Queued" : (angle ?? "Exporting")}</span>
            {percent !== null && (
              <span className="export-indicator-percent mono">{percent}%</span>
            )}
          </span>
        ) : (
          <span className="export-indicator-label">
            <span>{partial ?? "Export"}</span>
          </span>
        )}
        {(complete || percent !== null) && (
          <span
            className="export-indicator-bar"
            style={{ transform: `scaleX(${(percent ?? 100) / 100})` }}
          />
        )}
      </button>
      {dialog !== "closed" && (
        <ExportDialog
          key={projectId}
          visible={dialog === "open"}
          projectId={projectId}
          projectName={projectName}
          savingScript={savingScript}
          onCapture={capture}
          onSeek={(frame) => {
            showSource(false);
            transport.seek(frame);
            setDialog("hidden");
          }}
          onSetup={() => {
            useExport.setState({ job: null, controlError: "" });
            useWorkspace.setState({ exporting: false });
          }}
          onClose={(resolving) => {
            const job = useExport.getState().job;
            setDialog(
              resolving || exportActive(job) || job?.status === "failed"
                ? "hidden"
                : "closed",
            );
            if (
              job?.status === "complete" ||
              (job?.angles && job.status === "cancelled")
            )
              useExport.setState({ job: null, controlError: "" });
            useExport.setState(
              ({ resolveExports: { [projectId]: outcome, ...rest } }) =>
                outcome === "working" ? {} : { resolveExports: rest },
            );
          }}
        />
      )}
    </>
  );
}

function SidecarCheck({
  label,
  problem,
  checked,
  onChange,
}: {
  label: string;
  problem?: string;
  checked: boolean;
  onChange(checked: boolean): void;
}) {
  const hintId = useId();
  return (
    <label className="export-check">
      <input
        type="checkbox"
        aria-label={label}
        aria-describedby={problem ? hintId : undefined}
        disabled={!!problem}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
      {problem && (
        <span id={hintId} className="export-hint">
          {problem}
        </span>
      )}
    </label>
  );
}

/** Offers to update captions that differ from what the timeline plays, before they are exported. */
function CaptionsCheck({ projectId }: { projectId: string }) {
  const composition = useTimeline((state) => state.composition);
  const view = useTimeline((state) => state.view);
  const [stale, setStale] = useState<CaptionsView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = view?.revision;
  useEffect(() => {
    let current = true;
    api(`/projects/${projectId}/captions`, CaptionsListSchema)
      .then(({ captions }) => {
        if (current)
          setStale(
            captions.filter(
              (item) => item.stale && item.sourceFile === composition,
            ),
          );
      })
      .catch(() => {
        // Without an answer there is nothing to offer, and the export itself still works.
      });
    return () => {
      current = false;
    };
  }, [projectId, composition, revision]);
  // Captions on a track kept from following edits are meant to stay as they are.
  const offered = stale.filter(({ clipId }) => {
    const at = view?.timeline.clips.find(({ id }) => id === clipId)?.track;
    return view?.timeline.tracks.some(
      (track) => track.index === at && !track.locked && track.syncLock,
    );
  });
  if (!offered.length) return null;
  return (
    <div role="status">
      <StaleCaptions
        projectId={projectId}
        captions={offered}
        disabled={busy}
        run={(action) => {
          setBusy(true);
          setError("");
          action()
            .then(() => setStale([]))
            .catch((problem: unknown) =>
              setError(
                problem instanceof Error ? problem.message : String(problem),
              ),
            )
            .finally(() => setBusy(false));
        }}
      />
      {error && (
        <p className="export-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Points out what reads as a mistake on screen, while there is still time to fix it. */
function PictureCheck({
  projectId,
  range,
  onSeek,
}: {
  projectId: string;
  range: { start: number; end: number };
  onSeek(frame: number): void;
}) {
  const composition = useTimeline((state) => state.composition);
  const view = useTimeline((state) => state.view);
  const [check, setCheck] = useState<z.infer<typeof PictureCheckSchema> | null>(
    null,
  );
  const revision = view?.revision;
  useEffect(() => {
    const request = new AbortController();
    fetch(
      `/api/projects/${encodeURIComponent(projectId)}/picture-check?${new URLSearchParams({ composition })}`,
      { signal: request.signal },
    )
      .then(async (response) => {
        if (response.ok)
          setCheck(PictureCheckSchema.parse(await response.json()));
      })
      .catch(() => {
        // Without an answer there is nothing to point out, and the export itself still works.
      });
    return () => request.abort();
  }, [projectId, composition, revision]);
  if (!view || !check || check.revision !== revision) return null;
  const problems = check.problems.filter(
    ({ from, to }) => from < range.end && to > range.start,
  );
  if (!problems.length) return null;
  return (
    <details className="export-hint export-crops export-picture" role="status">
      <summary>
        {problems.length === 1
          ? "1 thing to check on screen"
          : `${problems.length} things to check on screen`}
      </summary>
      <ul>
        {problems.map(({ code, frame, clipIds, message }) => (
          <li key={`${code} ${frame} ${clipIds.join(" ")} ${message}`}>
            <button
              type="button"
              className="text-button"
              onClick={() => onSeek(frame)}
            >
              <TimecodeText
                timecode={formatTimecode(frame, view.timeline.fps)}
              />
            </button>
            {message}
          </li>
        ))}
      </ul>
    </details>
  );
}

function VideoChecks({
  job,
  onSeek,
}: {
  job: ExportJob;
  onSeek(frame: number): void;
}) {
  const view = useTimeline((state) =>
    state.projectId === job.projectId &&
    state.view?.composition === job.composition
      ? state.view
      : null,
  );
  const { checks, fps } = job;
  if (!checks) return null;
  if (checks.status === "checking")
    return (
      <p className="export-result" role="status">
        Checking saved video…
      </p>
    );
  if (checks.status === "failed")
    return (
      <p className="export-result" role="status">
        Could not check the saved video. {checks.error}
      </p>
    );
  const { frames, expectedFrames, videoStart, audio, flashes } = checks;
  return (
    <div className="export-result" role="status">
      {frames === expectedFrames
        ? `Checked ${frames.toLocaleString()} frames.`
        : `Read ${frames.toLocaleString()} frames, expected ${expectedFrames.toLocaleString()}.`}{" "}
      {videoStart === 0 && audio?.start === 0
        ? "Picture and sound start at zero."
        : `Picture starts at ${videoStart === null ? "an unknown time" : `${videoStart.toFixed(3)} s`}. ${audio ? `Sound starts at ${audio.start.toFixed(3)} s.` : "No sound track."}`}{" "}
      {flashes.length === 0 && "No single-frame flashes detected."}
      {flashes.map((frame) => {
        const target =
          view &&
          Math.floor(
            (frame * fps.den * view.timeline.fps.num) /
              (fps.num * view.timeline.fps.den),
          );
        return (
          <button
            type="button"
            className="text-button export-flash"
            key={frame}
            disabled={
              !view || target === null || target >= view.timeline.duration
            }
            onClick={() => target !== null && onSeek(target)}
          >
            Possible flash at{" "}
            <TimecodeText timecode={formatTimecode(frame, fps)} />
          </button>
        );
      })}
    </div>
  );
}

function ExportDialog({
  visible,
  projectId,
  projectName,
  savingScript,
  onSetup,
  onCapture,
  onSeek,
  onClose: close,
}: {
  visible: boolean;
  projectId: string;
  projectName: string;
  savingScript: boolean;
  onSetup(): void;
  onCapture(): void;
  onSeek(frame: number): void;
  onClose(resolving: boolean): void;
}) {
  const timeline = useTimeline((state) => state.view?.timeline);
  // The dialog renders the composition the editor shows.
  const name = compositionExportName(
    projectName,
    useTimeline((state) => state.composition),
  );
  const composition = useWorkspace((state) => state.composition);
  const resolveJob = useExport(({ resolveJob }) =>
    resolveJob?.projectId === projectId ? resolveJob : null,
  );
  const resolveOutcome = useExport((state) => state.resolveExports[projectId]);
  const resolving = resolveJob !== null || resolveOutcome === "working";
  // A Resolve export's own progress covers the layer it is rendering.
  const current = useExport((state) => (resolving ? null : state.job));
  const dismissedFailure = useRef<string | null>(null);
  const failed =
    current?.status === "failed" &&
    (current.jobId === null || current.jobId !== dismissedFailure.current)
      ? current.error
      : "";
  const job = current?.status === "failed" ? null : current;
  const jobClips = useTimeline((state) =>
    job &&
    state.projectId === job.projectId &&
    state.view?.composition === job.composition
      ? state.view?.timeline.clips
      : undefined,
  );
  const checked = job?.checks?.status === "complete" ? job.checks : null;
  const renderedSize = checked ?? job?.size;
  const controlError = useExport((state) => state.controlError);
  const defaultChoice = timeline && defaultExportRange(timeline);
  const [choice, setChoice] = useState<typeof defaultChoice>(defaultChoice);
  if (!choice && defaultChoice) setChoice(defaultChoice);
  const [quality, setQuality] = useState<ExportQuality>("standard");
  const [target, setTarget] = useState<ExportFormat | "resolve">(
    resolveOutcome ? "resolve" : "mp4",
  );
  const forResolve = target === "resolve";
  // A Resolve export links the media and renders its layers as MOV, so the file settings rest.
  const format: ExportFormat = forResolve ? "mov" : target;
  const video = !forResolve && format !== "wav";
  const remembered = multipleByProject.get(projectId);
  const [scene, setScene] = useState<ExportScene | "cut" | "multiple">(
    remembered ? "multiple" : "cut",
  );
  const [selected, setSelected] = useState<ExportAngle[]>(
    () => remembered?.selected ?? ["cut", "camera", "screen"],
  );
  const [includeOverlays, setIncludeOverlays] = useState(
    remembered?.includeOverlays ?? true,
  );
  useEffect(() => {
    if (scene === "multiple")
      multipleByProject.set(projectId, { selected, includeOverlays });
    else multipleByProject.delete(projectId);
  }, [projectId, scene, selected, includeOverlays]);
  const hasScenes =
    video && timeline?.clips.some((clip) => clip.scene || clip.sceneSteps);
  const [copyMedia, setCopyMedia] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const resolveExport = resolving
    ? "working"
    : resolveOutcome instanceof Error
      ? null
      : (resolveOutcome ?? null);
  const setResolveExport = (
    outcome: "working" | ResolveExport | Error | null,
  ) =>
    useExport.setState(({ resolveExports }) => ({
      resolveExports: { ...resolveExports, [projectId]: outcome },
    }));
  const resolved =
    resolveExport !== null && resolveExport !== "working"
      ? resolveExport
      : null;
  const onClose = () => close(resolveExport === "working");
  const [gifLoop, setGifLoop] = useState("0");
  const [gifTransparent, setGifTransparent] = useState(false);
  const [maxBitrate, setMaxBitrate] = useState("");
  const [chosenLoudness, setChosenLoudness] = useState<ExportLoudness | null>();
  const [wantChapters, setWantChapters] = useState(false);
  const [wantCaptions, setWantCaptions] = useState(false);
  const [wantStems, setWantStems] = useState(false);
  const [sizeChoice, setSizeChoice] = useState<ExportSize>("project");
  const [rate, setRate] = useState<RateChoice>("project");
  const [gpu, setGpu] = useState(true);
  const [typedVariables, setTypedVariables] = useState<
    ReturnType<typeof previewDrafts>
  >({});
  const variableDrafts = { ...previewDrafts(), ...typedVariables };
  const [gpuAvailable, setGpuAvailable] = useState<boolean | null>(
    cachedExportGpuAvailable,
  );
  const [gpuSlotReserved] = useState(
    () => cachedExportGpuAvailable() !== false,
  );
  const [pickingFolder, setPickingFolder] = useState(false);
  useEffect(() => {
    if (gpuAvailable !== null) return;
    let current = true;
    void exportGpuAvailable().then((available) => {
      if (current) setGpuAvailable(available);
    });
    return () => {
      current = false;
    };
  }, [gpuAvailable]);
  const available = hasScenes && timeline ? availableAngles(timeline) : [];
  const multiple = scene === "multiple" && available.length > 1;
  const angles = multiple
    ? available.filter((angle) => selected.includes(angle))
    : undefined;
  const layout =
    hasScenes &&
    scene !== "cut" &&
    scene !== "multiple" &&
    (scene === "side" || scene === "inset" || available.includes(scene))
      ? scene
      : undefined;
  const single = layout === "camera" || layout === "screen";
  const resetScene = () => {
    setScene("cut");
    setSelected(["cut", "camera", "screen"]);
    setIncludeOverlays(true);
    onSetup();
  };
  const baseFilename = exportFilename(name, format, layout);
  const [filename, setFilename] = useState<{
    value: string;
    raw: boolean;
  } | null>(null);
  const [directory, setDirectory] = useState<string | null>(null);
  const [destination, setDestination] = useState<ExportDefaults | null>(null);
  const [destinationError, setDestinationError] = useState("");
  const [formError, setError] = useState("");
  const error =
    formError ||
    (forResolve && resolveOutcome instanceof Error
      ? resolveOutcome.message
      : "");
  const [fileError, setFileError] = useState("");
  const [loading, setLoading] = useState(true);
  const rangeName = useId();
  const hasJob = job !== null;
  const filenameInput = useRef<HTMLInputElement>(null);
  const location = useRef<HTMLInputElement>(null);
  const outputFolder = directory ?? destination?.directory ?? "";
  const shownFolder =
    directory === null &&
    !destination &&
    loading &&
    lastFolder?.projectId === projectId
      ? lastFolder.directory
      : outputFolder;
  useLayoutEffect(() => {
    showLocationEnd(location.current);
  }, [shownFolder, hasJob, visible]);
  useEffect(() => {
    if (visible && !hasJob && !resolveExport && !forResolve)
      filenameInput.current?.focus({ preventScroll: true });
  }, [visible, hasJob, resolveExport, forResolve]);
  const actions = useRef<HTMLDivElement>(null);
  const openedOn = useRef<Element | null>(null);
  useEffect(() => {
    if (visible) openedOn.current = document.activeElement;
  }, [visible]);
  const finished = job?.status === "complete";
  useEffect(() => {
    if (!visible || !finished) return;
    // Anything but the dialog's own first focus is where the person has gone since.
    const focused = document.activeElement;
    if (focused === document.body || focused === openedOn.current)
      actions.current
        ?.querySelector<HTMLElement>(".primary-button")
        ?.focus({ preventScroll: true });
  }, [visible, finished]);
  const active = exportActive(job);
  const projectSize =
    video && composition?.width && composition.height
      ? { width: composition.width, height: composition.height }
      : null;
  // The options that fit this composition: 1080p or 4K only when they differ from its own size.
  const sizeOptions = projectSize
    ? exportSizes.flatMap((choice) => {
        const size = exportSize(choice, projectSize);
        if ("problem" in size || (choice !== "project" && !size.resolution))
          return [];
        return [
          {
            value: choice,
            label: `${sizeNames[choice]}, ${size.width} × ${size.height}`,
            size,
          },
        ];
      })
    : [];
  const outputSize = sizeOptions.find(
    (option) => option.value === sizeChoice,
  )?.size;
  const rateOptions = timeline
    ? [
        {
          value: "project" as const,
          label: `Project, ${rateLabel(exportFps(format, timeline.fps))}`,
        },
        ...exportRates
          .filter(
            (value) =>
              value * timeline.fps.den !== timeline.fps.num &&
              exportFps(format, { num: value, den: 1 }).num === value,
          )
          .map((value) => ({
            value: `${value}` as const,
            label: rateLabel({ num: value, den: 1 }),
          })),
      ]
    : [];
  // A rate the format can't have, such as 60 fps in a GIF, gives way to the project's.
  const shownRate = rateOptions.some((option) => option.value === rate)
    ? rate
    : "project";
  const outputFps =
    timeline &&
    exportFps(
      format,
      !video || shownRate === "project"
        ? timeline.fps
        : { num: Number(shownRate), den: 1 },
    );
  // A range that can't export is shown in the dialog, never thrown during render.
  const range = ((): {
    frames: { start: number; end: number } | null;
    problem: string;
  } => {
    if (job) return { frames: job.frames, problem: "" };
    if (!timeline || !choice) return { frames: null, problem: "" };
    if (forResolve && choice === "marks")
      return {
        frames: null,
        problem:
          "A DaVinci Resolve export covers the whole timeline. Choose Whole timeline, or pick another format to export In to out.",
      };
    try {
      return {
        frames: exportRange(timeline, choice),
        problem: "",
      };
    } catch (problem) {
      return {
        frames: null,
        problem: problem instanceof Error ? problem.message : String(problem),
      };
    }
  })();
  const frames = range.frames;
  const chapterProblem =
    !job && timeline && frames
      ? exportChapters(timeline, frames).problem
      : "Choose a valid range first.";
  const captionProblem = timeline?.clips.some((clip) => clip.captions)
    ? undefined
    : noCaptions;
  const chapters = video && !chapterProblem && wantChapters;
  const captions = video && !captionProblem && wantCaptions;
  const busProblem =
    format === "wav" && !job && timeline ? stemProblem(timeline) : undefined;
  const stems = format === "wav" && !busProblem && wantStems;
  useEffect(() => {
    if (!visible || hasJob) return;
    let current = true;
    setLoading(true);
    setDestinationError("");
    const query = new URLSearchParams({ filename: baseFilename });
    if (directory !== null) query.set("directory", directory);
    if (chapters) query.set("chapters", "true");
    if (captions) query.set("captions", "srt");
    if (stems) query.set("stems", "true");
    void api(
      `/projects/${encodeURIComponent(projectId)}/export-defaults?${query}`,
      ExportDefaultsSchema,
    )
      .then((destination) => {
        if (!current) return;
        lastFolder = { projectId, directory: destination.directory };
        setDestination(destination);
      })
      .catch((error: unknown) => {
        if (current)
          setDestinationError(
            error instanceof Error ? error.message : String(error),
          );
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [
    projectId,
    baseFilename,
    directory,
    hasJob,
    visible,
    chapters,
    captions,
    stems,
  ]);
  // A job's range is in its own frames; the dialog's is in the composition's.
  const framesFps = job ? job.fps : (timeline?.fps ?? { num: 30, den: 1 });
  const updatingRange = savingScript && (!job || job.status === "starting");
  const span = frames && (
    <>
      <TimecodeText timecode={formatTimecode(frames.start, framesFps)} /> to{" "}
      <TimecodeText timecode={formatTimecode(frames.end - 1, framesFps)} />
    </>
  );
  const duration = frames && (
    <TimecodeText
      timecode={formatTimecode(frames.end - frames.start, framesFps)}
    />
  );
  const loop =
    format === "gif"
      ? GifLoopSchema.safeParse(gifLoop.trim() ? Number(gifLoop) : NaN)
      : null;
  const invalidLoop = loop?.success === false;
  const bitrate =
    format === "mp4" && maxBitrate.trim()
      ? ExportMaxBitrateSchema.safeParse(Number(maxBitrate))
      : null;
  const invalidBitrate = bitrate?.success === false;
  const loudness =
    format === "gif"
      ? undefined
      : ((chosenLoudness === undefined
          ? destination?.loudness
          : chosenLoudness) ?? undefined);
  const chooseLoudness = (choice: LoudnessChoice) => {
    const next =
      choice === "off" ? null : ExportLoudnessSchema.parse(Number(choice));
    setChosenLoudness(next);
    void api(
      `/projects/${encodeURIComponent(projectId)}/export-defaults`,
      ExportDefaultsSchema.pick({ loudness: true }),
      { method: "PUT", body: JSON.stringify({ loudness: next }) },
    ).catch((error: unknown) =>
      setError(error instanceof Error ? error.message : String(error)),
    );
  };
  const submittedStem = filename?.raw
    ? stripExportExtOnce(filename.value)
    : (filename?.value ?? "");
  const candidateFilename =
    filename === null ? baseFilename : withFormatExt(submittedStem, format);
  const tooLong = !forResolve && exportNameTooLong(candidateFilename);
  const cannotExport =
    tooLong ||
    (angles !== undefined && angles.length < 2) ||
    loading ||
    !!destinationError ||
    !choice ||
    !frames ||
    invalidLoop ||
    invalidBitrate;
  const displayedFilename =
    filename?.value ??
    stripExportExtOnce(
      multiple ? baseFilename : (destination?.filename ?? baseFilename),
    );
  const submit = () => {
    if (cannotExport) return;
    setFileError("");
    if (forResolve) {
      const folder = directory ?? destination?.directory;
      if (!folder) return;
      let variables;
      try {
        variables = exportVariables(variableDrafts);
      } catch (problem) {
        setError(problem instanceof Error ? problem.message : String(problem));
        return;
      }
      setError("");
      setResolveExport("working");
      void exportForResolve(projectId, {
        directory: folder,
        copyMedia,
        variables,
      }).then(
        (result) => settleResolveExport(projectId, result),
        (problem: unknown) => {
          // Stop settles the export before this request fails.
          if (useExport.getState().resolveExports[projectId] === "working")
            settleResolveExport(
              projectId,
              problem instanceof Error ? problem : new Error(String(problem)),
            );
        },
      );
      return;
    }
    if (filename?.raw) setFilename({ value: submittedStem, raw: false });
    const parsed = ExportOptionsSchema.safeParse({
      filename: candidateFilename,
      automaticName: filename === null,
      directory: directory ?? destination?.directory,
      range: null,
      gpu,
      loudness,
      gifTransparent: format === "gif" && gifTransparent,
      chapters: chapters || undefined,
      captions: captions ? "srt" : undefined,
      stems: stems || undefined,
      scene: layout,
      angles,
      includeOverlays: single || multiple ? includeOverlays : undefined,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    let variables;
    try {
      variables = exportVariables(variableDrafts);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
      return;
    }
    setError("");
    dismissedFailure.current = null;
    if (!outputFps) return;
    void exportProject(projectId, name, parsed.data, choice, {
      variables,
      quality,
      format,
      gifLoop: loop?.data,
      fps: outputFps,
      maxBitrate: bitrate?.data,
      size: outputSize ?? projectSize,
      resolution: outputSize?.resolution,
    }).catch((error: unknown) =>
      setError(error instanceof Error ? error.message : String(error)),
    );
  };
  const showFile = (shown: Promise<void> | undefined) => {
    setFileError("");
    void shown?.catch((error: unknown) =>
      setFileError(error instanceof Error ? error.message : String(error)),
    );
  };
  const openFile = (action: "open" | "reveal", path = job?.outputPath) => {
    if (path) showFile(window.cutroomDesktop?.exportFile(path, action));
  };
  const changeDirectory = (next: string) => {
    if (current?.status === "failed") {
      dismissedFailure.current = current.jobId;
      onSetup();
    }
    setDirectory(next);
  };
  const rawFailure = destinationError || failed;
  const failure = exportFailure(rawFailure);
  const destinationFailed = failure !== rawFailure;
  const savedName = job?.outputPath.split(/[\\/]/).at(-1);
  const savedAs =
    job?.projectId === projectId &&
    job.suggestedName &&
    savedName &&
    savedName !== job.suggestedName
      ? `Saved as ${savedName} because ${job.suggestedName} already exists.`
      : null;
  useEffect(() => {
    if (scene !== "multiple" && job?.status === "complete") {
      setScene("cut");
      setIncludeOverlays(true);
    }
  }, [job?.status, scene]);
  if (!visible) return null;
  return (
    <>
      <Modal
        title="Export"
        className={
          job || resolveExport
            ? "modal-export modal-export-job"
            : "modal-export"
        }
        onClose={onClose}
        initialFocus={forResolve ? undefined : filenameInput}
      >
        <div
          className="export-dialog"
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              job ||
              resolveExport
            )
              return;
            if (
              event.target instanceof HTMLElement &&
              event.target.closest(
                'button, a[href], select, summary, [role="listbox"], [role="option"]',
              )
            )
              return;
            event.preventDefault();
            submit();
          }}
        >
          <div className="export-body">
            {(job || resolved || resolveJob) && (
              <div className="export-title">
                {job && !resolved ? job.name : name}
                {(resolved || resolveJob) && <span>DaVinci Resolve</span>}
                {job && !resolved && (
                  <span>
                    {formatNames[job.format]} ·{" "}
                    {exportFormatDetails[job.format]}
                  </span>
                )}
              </div>
            )}
            {!job && !resolveExport && (
              <div className="export-group">
                <div className="export-field">
                  <span className="export-label" id="export-range-label">
                    Range
                  </span>
                  <div
                    className="export-segmented"
                    role="radiogroup"
                    aria-labelledby="export-range-label"
                  >
                    <label className="export-segment">
                      <input
                        type="radio"
                        name={rangeName}
                        checked={choice === "timeline"}
                        disabled={!timeline}
                        onChange={() => setChoice("timeline")}
                      />
                      Whole timeline
                    </label>
                    <label className="export-segment">
                      <input
                        type="radio"
                        name={rangeName}
                        checked={choice === "marks"}
                        disabled={defaultChoice !== "marks"}
                        onChange={() => setChoice("marks")}
                      />
                      In to out
                    </label>
                  </div>
                </div>
                {timeline && frames && (
                  <div className="export-range-meta mono">
                    {updatingRange ? (
                      "Updating range…"
                    ) : (
                      <>
                        {span} · {duration}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
            {range.problem && (
              <p className="export-hint" role="status">
                {range.problem}
              </p>
            )}
            {resolved ? (
              <div className="export-group">
                <p className="export-path">{resolved.outputPath}</p>
                <div role="status" className="export-result">
                  {(resolved.importScript ?? resolved.gradeScript)
                    ? "Ready for Resolve. Run the console command in Summary.txt in Resolve 21.1.2 or later."
                    : `Ready for Resolve. Import ${resolved.timeline.split(/[\\/]/).at(-1)} with File > Import > Timeline.${resolved.markers ? " In the Media Pool, right-click the imported timeline and choose Timelines > Import > Timeline Markers from EDL." : ""}`}
                </div>
                {resolved.notes.map((note) => (
                  <p key={note} className="export-hint">
                    {note}
                  </p>
                ))}
              </div>
            ) : resolveJob ? (
              <JobProgress
                job={{
                  ...resolveJob,
                  progress: measuredProgress(resolveJob),
                  estimate: null,
                }}
              />
            ) : resolving ? (
              <div role="status" className="export-result">
                Writing the Resolve folder.
              </div>
            ) : !job ? (
              <>
                <div className="export-group">
                  <label className="export-field">
                    <span className="export-label">Format</span>
                    <SelectMenu<ExportFormat | "resolve">
                      label="Format"
                      value={target}
                      onChange={(value) => {
                        setTarget(value);
                        if (value !== "resolve")
                          setFilename((typed) =>
                            typed === null
                              ? null
                              : {
                                  value: typed.raw
                                    ? stripExportExtOnce(typed.value)
                                    : typed.value,
                                  raw: false,
                                },
                          );
                      }}
                      options={[
                        ...exportFormats.map((value) => ({
                          value,
                          label: `${formatNames[value]}, ${exportFormatDetails[value]}`,
                        })),
                        {
                          value: "resolve" as const,
                          label: "DaVinci Resolve, Timeline, layers and media",
                        },
                      ]}
                    />
                  </label>
                  {hasScenes && (
                    <label className="export-field">
                      <span className="export-label">Scene</span>
                      <SelectMenu<ExportScene | "cut" | "multiple">
                        label="Scene"
                        value={multiple ? "multiple" : (layout ?? "cut")}
                        onChange={setScene}
                        options={[
                          { value: "cut", label: "As cut" },
                          ...ExportSceneSchema.options
                            .filter(
                              (value) =>
                                value === "inset" ||
                                value === "side" ||
                                available.includes(value),
                            )
                            .map((value) => ({
                              value,
                              label: sceneName(value, projectSize ?? undefined),
                            })),
                          ...(available.length > 1
                            ? [
                                {
                                  value: "multiple" as const,
                                  label: "Multiple",
                                },
                              ]
                            : []),
                        ]}
                      />
                    </label>
                  )}
                  {angles && (
                    <div
                      role="group"
                      aria-label="Angles"
                      className="export-angles"
                    >
                      {available.map((angle) => (
                        <label key={angle} className="export-check">
                          <input
                            type="checkbox"
                            checked={angles.includes(angle)}
                            onChange={(event) => {
                              const next = event.target.checked
                                ? [...selected, angle]
                                : selected.filter((value) => value !== angle);
                              setSelected(next);
                            }}
                          />
                          {angleNames[angle]}
                        </label>
                      ))}
                      {angles.length < 2 && (
                        <span className="export-hint">
                          Choose at least two.
                        </span>
                      )}
                    </div>
                  )}
                  {(single || multiple) && (
                    <label className="export-check">
                      <input
                        type="checkbox"
                        checked={includeOverlays}
                        onChange={(event) =>
                          setIncludeOverlays(event.target.checked)
                        }
                      />
                      {multiple
                        ? "B-roll, titles and captions on separate angles"
                        : "Include B-roll, titles and captions"}
                    </label>
                  )}
                  {forResolve && (
                    <label className="export-check">
                      <input
                        type="checkbox"
                        checked={copyMedia}
                        onChange={(event) => setCopyMedia(event.target.checked)}
                      />
                      Copy media into the folder
                    </label>
                  )}
                  {/* ProRes and GIF have no quality setting. */}
                  {!forResolve && (format === "mp4" || format === "webm") && (
                    <label className="export-field">
                      <span className="export-label">Quality</span>
                      <SelectMenu<ExportQuality>
                        label="Quality"
                        value={quality}
                        onChange={setQuality}
                        options={exportQualities.map((value) => ({
                          value,
                          label: value[0].toUpperCase() + value.slice(1),
                        }))}
                      />
                    </label>
                  )}
                  {sizeOptions.length > 0 && (
                    <label className="export-field">
                      <span className="export-label">Size</span>
                      <SelectMenu<ExportSize>
                        label="Size"
                        value={sizeChoice}
                        onChange={setSizeChoice}
                        disabled={sizeOptions.length <= 1}
                        options={sizeOptions}
                      />
                    </label>
                  )}
                  {video && (
                    <label className="export-field">
                      <span className="export-label">Frame rate</span>
                      <SelectMenu<RateChoice>
                        label="Frame rate"
                        value={shownRate}
                        onChange={setRate}
                        options={rateOptions}
                      />
                    </label>
                  )}
                  {!forResolve && format === "mp4" && (
                    <>
                      <label className="export-field">
                        <span className="export-label">Bitrate limit</span>
                        <span className="export-unit-well">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            placeholder="None"
                            value={maxBitrate}
                            aria-invalid={invalidBitrate || undefined}
                            aria-describedby={
                              invalidBitrate
                                ? "export-bitrate-hint"
                                : "export-bitrate-unit"
                            }
                            onChange={(event) =>
                              setMaxBitrate(event.target.value)
                            }
                          />
                          <span
                            id="export-bitrate-unit"
                            className="export-unit"
                            aria-hidden="true"
                          >
                            Mbps
                          </span>
                        </span>
                      </label>
                      {invalidBitrate && (
                        <p
                          className="export-hint export-hint-indent"
                          id="export-bitrate-hint"
                        >
                          Enter a number of Mbps above 0.
                        </p>
                      )}
                    </>
                  )}
                  {!forResolve && format !== "gif" && (
                    <label className="export-field">
                      <span className="export-label">Loudness</span>
                      <SelectMenu<LoudnessChoice>
                        label="Loudness"
                        value={loudness === undefined ? "off" : `${loudness}`}
                        onChange={chooseLoudness}
                        options={[
                          { value: "off", label: "Off" },
                          ...exportLoudnessTargets.map((target) => ({
                            value: `${target}` as const,
                            label: `${target} LUFS`,
                          })),
                        ]}
                      />
                    </label>
                  )}
                  {format === "wav" && (
                    <SidecarCheck
                      label="Stems"
                      problem={busProblem}
                      checked={stems}
                      onChange={setWantStems}
                    />
                  )}
                  {video && (
                    <>
                      <SidecarCheck
                        label="Chapters file"
                        problem={chapterProblem}
                        checked={chapters}
                        onChange={setWantChapters}
                      />
                      <SidecarCheck
                        label="Captions file"
                        problem={captionProblem}
                        checked={captions}
                        onChange={setWantCaptions}
                      />
                    </>
                  )}
                  {!forResolve && format === "gif" && (
                    <>
                      <label className="export-field">
                        <span className="export-label">Loop count</span>
                        <input
                          type="number"
                          min={0}
                          max={65535}
                          step={1}
                          value={gifLoop}
                          aria-invalid={invalidLoop || undefined}
                          aria-describedby="export-gif-loop-hint"
                          onChange={(event) => setGifLoop(event.target.value)}
                        />
                      </label>
                      <p
                        className="export-hint export-hint-indent"
                        id="export-gif-loop-hint"
                      >
                        {invalidLoop
                          ? "Enter a whole number from 0 to 65535."
                          : "0 repeats forever."}
                      </p>
                      <label className="export-check">
                        <input
                          type="checkbox"
                          checked={gifTransparent}
                          onChange={(event) =>
                            setGifTransparent(event.target.checked)
                          }
                        />
                        Transparent background
                      </label>
                    </>
                  )}
                  {!forResolve &&
                    format === "mp4" &&
                    (gpuAvailable ? (
                      <label className="export-check">
                        <input
                          type="checkbox"
                          checked={gpu}
                          onChange={(event) => setGpu(event.target.checked)}
                        />
                        Encode on the GPU
                      </label>
                    ) : (
                      gpuSlotReserved && (
                        <div className="export-check-slot" aria-hidden="true" />
                      )
                    ))}
                </div>
                <ExportVariables
                  drafts={variableDrafts}
                  onChange={(id, value) =>
                    setTypedVariables((typed) => ({ ...typed, [id]: value }))
                  }
                />
                <div className="export-group">
                  {!forResolve && (
                    <div className="export-field">
                      <label className="export-label" htmlFor="export-filename">
                        File name
                      </label>
                      <span className="export-filename-well">
                        <input
                          id="export-filename"
                          ref={filenameInput}
                          value={displayedFilename}
                          aria-invalid={tooLong || undefined}
                          aria-description={
                            tooLong ? "This file name is too long." : undefined
                          }
                          onChange={(event) =>
                            setFilename({
                              value: event.target.value,
                              raw: true,
                            })
                          }
                          onBlur={() => {
                            if (filename?.raw)
                              setFilename({
                                value: stripExportExtOnce(filename.value),
                                raw: false,
                              });
                          }}
                          onPaste={(event) => {
                            const pasted = event.clipboardData?.getData("text");
                            if (!pasted) return;
                            const input = event.currentTarget;
                            const start =
                              input.selectionStart ?? displayedFilename.length;
                            const end =
                              input.selectionEnd ?? displayedFilename.length;
                            const next =
                              displayedFilename.slice(0, start) +
                              pasted +
                              displayedFilename.slice(end);
                            const normalized = stripExportExtOnce(next);
                            if (normalized !== next) {
                              event.preventDefault();
                              setFilename({ value: normalized, raw: false });
                            }
                          }}
                          required
                        />
                        <span
                          className="export-filename-ext mono"
                          aria-hidden="true"
                        >
                          .{format}
                        </span>
                        {tooLong && (
                          <button
                            type="button"
                            className="text-button export-field-action"
                            data-tip="This name is too long. Shorten it to fit."
                            onClick={() => {
                              const value = stripExportExtOnce(
                                exportFilename(submittedStem, format),
                              );
                              setFilename({ value, raw: false });
                              filenameInput.current?.focus();
                            }}
                          >
                            Shorten name
                          </button>
                        )}
                      </span>
                    </div>
                  )}
                  <div className="export-field">
                    <label className="export-label" htmlFor="export-folder">
                      Folder
                    </label>
                    <div className="export-folder-well">
                      <div className="export-folder-field">
                        <input
                          id="export-folder"
                          ref={location}
                          value={shownFolder}
                          dir="ltr"
                          className="export-location"
                          title={shownFolder}
                          onBlur={({ currentTarget }) =>
                            requestAnimationFrame(() =>
                              showLocationEnd(currentTarget),
                            )
                          }
                          aria-invalid={destinationFailed || undefined}
                          disabled={!destination}
                          onChange={(event) =>
                            changeDirectory(event.target.value)
                          }
                          placeholder="Absolute folder path"
                          required
                        />
                        {shownFolder && (
                          <span
                            className="export-location-display"
                            aria-hidden="true"
                          >
                            <bdi dir="ltr">{shownFolder}</bdi>
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="text-button export-field-action"
                        disabled={!destination}
                        onClick={() => setPickingFolder(true)}
                      >
                        Change
                      </button>
                    </div>
                  </div>
                </div>
                {(video || forResolve) && (
                  <>
                    <CaptionsCheck projectId={projectId} />
                    {visible && frames && (
                      <PictureCheck
                        projectId={projectId}
                        range={frames}
                        onSeek={onSeek}
                      />
                    )}
                  </>
                )}
                {failure && (
                  <div>
                    <p className="export-error" role="alert">
                      {failure}
                    </p>
                    {destinationFailed && (
                      <details className="export-error-details">
                        <summary>
                          <CaretRight size={10} weight="bold" />
                          Details
                        </summary>
                        <p>{rawFailure}</p>
                      </details>
                    )}
                  </div>
                )}
                <RendersList projectId={projectId} />
              </>
            ) : (
              <div className="export-group">
                {timeline && frames && (
                  <dl className="export-summary">
                    <dt>Range</dt>
                    <dd className="mono">
                      {updatingRange
                        ? job.range
                          ? "In to out"
                          : "Whole timeline"
                        : span}
                    </dd>
                    <dt>Duration</dt>
                    <dd className="mono">
                      {updatingRange ? "Updating…" : duration}
                    </dd>
                    <dt>Output</dt>
                    <dd className="mono">
                      {job.format === "wav" ? (
                        "48 kHz · 24-bit stereo"
                      ) : (
                        <>
                          {renderedSize
                            ? `${renderedSize.width} × ${renderedSize.height} · `
                            : ""}
                          {rateLabel(checked?.fps ?? job.fps)}
                        </>
                      )}
                    </dd>
                    {(job.format === "mp4" || job.format === "webm") && (
                      <>
                        <dt>Quality</dt>
                        <dd className="export-quality">{job.quality}</dd>
                      </>
                    )}
                    {job.status === "complete" && job.sizeBytes !== null && (
                      <>
                        <dt>File size</dt>
                        <dd className="mono">{formatBytes(job.sizeBytes)}</dd>
                      </>
                    )}
                    {job.status === "complete" && job.loudness && (
                      <>
                        <dt>Loudness</dt>
                        <dd className="mono">
                          {deliveredLoudness(job.loudness)}
                        </dd>
                      </>
                    )}
                  </dl>
                )}
                {!job.angles &&
                  (job.files ?? [job.outputPath]).map((path) => (
                    <p key={path} className="export-path">
                      {path}
                    </p>
                  ))}
                {active || job.status === "complete" ? (
                  <JobProgress job={job} />
                ) : null}
                {job.checks && <VideoChecks job={job} onSeek={onSeek} />}
                {job.angles?.map((result) => (
                  <div key={result.angle} className="export-angle-result">
                    <div className="export-angle-title">
                      <span>
                        <strong>{angleNames[result.angle]}</strong>
                        {result.sizeBytes !== undefined &&
                          ` · ${formatBytes(result.sizeBytes)}`}
                      </span>
                      {result.status === "complete" ? (
                        window.cutroomDesktop ? (
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => openFile("open", result.outputPath)}
                          >
                            Open
                          </button>
                        ) : (
                          <a
                            target="_blank"
                            rel="noreferrer"
                            href={`/api/projects/${encodeURIComponent(job.projectId)}/exports/file?${new URLSearchParams({ path: result.outputPath })}`}
                          >
                            Open
                          </a>
                        )
                      ) : (
                        <span>
                          {result.status === "failed"
                            ? "Failed"
                            : result.status === "cancelled"
                              ? "Stopped"
                              : result.status === "waiting"
                                ? "Waiting"
                                : "Exporting"}
                        </span>
                      )}
                    </div>
                    {result.error && (
                      <p className="export-error">{result.error}</p>
                    )}
                    {result.status === "complete" &&
                      (result.files ?? [result.outputPath]).map((path) => (
                        <p key={path} className="export-path">
                          {path}
                        </p>
                      ))}
                    {result.checks && (
                      <VideoChecks
                        job={{ ...job, checks: result.checks }}
                        onSeek={onSeek}
                      />
                    )}
                    {result.loudness && (
                      <p className="export-hint">
                        {deliveredLoudness(result.loudness)}
                      </p>
                    )}
                    {result.audioLoweredDb !== undefined && (
                      <p className="export-hint">
                        Audio lowered {result.audioLoweredDb.toFixed(1)} dB to
                        prevent clipping.
                      </p>
                    )}
                    {result.notes?.map((note, index) => (
                      <p className="export-hint" key={index}>
                        {note}
                      </p>
                    ))}
                  </div>
                ))}
                {job.status !== "rendering" &&
                  job.status !== "starting" &&
                  job.status !== "cancelling" &&
                  (job.status !== "complete" || savedAs) && (
                    <div role="status" className="export-result">
                      {job.status === "complete"
                        ? savedAs
                        : job.stage === "Queued"
                          ? "Export removed from the queue."
                          : job.angles
                            ? "Export stopped. Finished files were kept."
                            : "Export cancelled. Partial output removed."}
                    </div>
                  )}
                {job.status !== "complete" && job.captureNotes && (
                  <CaptureNotes
                    key={job.jobId}
                    notes={job.captureNotes}
                    fps={job.fps}
                    clips={jobClips ?? []}
                  />
                )}
                {job.notice && <p className="export-hint">{job.notice}</p>}
                {controlError && (
                  <p className="export-error" role="alert">
                    {controlError}
                  </p>
                )}
              </div>
            )}
            {fileError && (
              <p className="export-error" role="alert">
                {fileError}
              </p>
            )}
            {error && (
              <p className="export-error" role="alert">
                {error}
              </p>
            )}
          </div>
          <div ref={actions} className="modal-actions">
            {resolved ? (
              <>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    setResolveExport(null);
                    resetScene();
                  }}
                >
                  New export
                </button>
                {window.cutroomDesktop && (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() =>
                      showFile(window.cutroomDesktop?.reveal(resolved.timeline))
                    }
                  >
                    Reveal in folder
                  </button>
                )}
                <button
                  type="button"
                  className="primary-button"
                  onClick={onClose}
                >
                  Done
                </button>
              </>
            ) : resolving ? (
              <>
                {resolveJob && (
                  <button
                    type="button"
                    className="secondary-button export-stop"
                    disabled={stopping === resolveJob.jobId}
                    onClick={() => {
                      setStopping(resolveJob.jobId);
                      void cancelResolveExport(resolveJob).catch(
                        (problem: unknown) => {
                          setStopping(null);
                          setError(
                            problem instanceof Error
                              ? problem.message
                              : String(problem),
                          );
                        },
                      );
                    }}
                  >
                    {stopping === resolveJob.jobId
                      ? "Stopping"
                      : resolveJob.stage === "Queued"
                        ? "Remove from queue"
                        : "Stop"}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary-button"
                  onClick={onClose}
                >
                  Hide
                </button>
              </>
            ) : job ? (
              active ? (
                <>
                  <button
                    type="button"
                    className="secondary-button export-stop"
                    disabled={!job.jobId || job.status === "cancelling"}
                    onClick={() => void cancelExport()}
                  >
                    {job.status === "cancelling"
                      ? "Stopping"
                      : job.stage === "Queued"
                        ? "Remove from queue"
                        : "Stop"}
                  </button>
                  {job.projectId !== projectId && (
                    <button
                      type="button"
                      className="primary-button"
                      onClick={resetScene}
                    >
                      Export this project
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={onClose}
                  >
                    Hide
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={resetScene}
                  >
                    New export
                  </button>
                  {job.status === "complete" && (
                    <>
                      {window.cutroomDesktop && (
                        <button
                          type="button"
                          className="secondary-button"
                          onClick={() => openFile("reveal")}
                        >
                          Reveal in folder
                        </button>
                      )}
                      {job.angles ? (
                        <button
                          type="button"
                          className="primary-button"
                          onClick={onClose}
                        >
                          Done
                        </button>
                      ) : window.cutroomDesktop ? (
                        <button
                          type="button"
                          className="primary-button"
                          onClick={() => openFile("open")}
                        >
                          Open
                        </button>
                      ) : (
                        <a
                          className="primary-button"
                          href={`/api/render/${encodeURIComponent(job.jobId ?? "")}/view`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Open
                        </a>
                      )}
                    </>
                  )}
                </>
              )
            ) : (
              <>
                <button
                  type="button"
                  className="text-button export-still"
                  title={hint("viewStillsStillGrab")}
                  onClick={() => {
                    onCapture();
                    onClose();
                  }}
                >
                  Save frame as PNG
                </button>
                <button
                  type="button"
                  className="primary-button"
                  aria-disabled={cannotExport}
                  onClick={submit}
                >
                  {forResolve
                    ? "Export for Resolve"
                    : `Export ${formatNames[format]}`}
                </button>
              </>
            )}
          </div>
        </div>
      </Modal>
      {pickingFolder && (
        <FileDialog
          kind="directory"
          title="Choose export folder"
          action="Use this folder"
          initialPath={outputFolder || "/home"}
          onClose={() => setPickingFolder(false)}
          onSelect={(path) => {
            setPickingFolder(false);
            changeDirectory(path);
          }}
        />
      )}
    </>
  );
}
