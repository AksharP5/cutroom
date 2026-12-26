import { cssMilliseconds } from "./timeline/math";
import { create } from "zustand";
import { TIGHTEN_LEAVE } from "../shared/project";

/**
 * The composition's frame rate from its root `data-fps`, read as HyperFrames reads it:
 * an integer or `num/den`, and 30 when absent. Core's parser is not browser-safe to import.
 */
export function compositionFps(value: string | null | undefined) {
  const match = /^\s*(\d+)\s*(?:\/\s*(\d+)\s*)?$/.exec(value ?? "");
  const rate = Number(match?.[1]) / Number(match?.[2] ?? 1);
  return Number.isFinite(rate) && rate > 0 ? rate : 30;
}

/**
 * Whether a project file is gone. The watcher reports a removed file as null. A file already
 * missing when the project opened is one the Media listing lacks, once that composition's listing
 * has loaded.
 */
export const fileMissing = (
  files: Readonly<Record<string, string | null>>,
  path: string,
  listingLoaded: boolean,
) => files[path] === null || (listingLoaded && !(path in files));

/** Editor state the shell and the editor share. */
export const useWorkspace = create(() => ({
  /**
   * Starts closed beside the full-height Agent, so the picture has the room. With Media above, it
   * starts open unless it would take width from a narrow viewer (tokens.css --breakpoint-drawer).
   */
  inspector:
    localStorage.getItem("cutroom.inspector") === null
      ? localStorage.getItem("cutroom.leftLayout") === "split" &&
        !matchMedia("(max-width: 1303px)").matches
      : localStorage.getItem("cutroom.inspector") !== "false",
  /** The left column shows, as one full-height panel or as Media above the work panel. */
  left: localStorage.getItem("cutroom.left") !== "false",
  leftLayout: (localStorage.getItem("cutroom.leftLayout") === "split"
    ? "split"
    : "focus") as "focus" | "split",
  /** The left column's panel. Media is one of them only in focus; split keeps it above. */
  leftPanel: "agent" as "agent" | "review" | "script" | "media",
  agentEditsExpanded: false,
  /** The transcript Script switches to once it has read it, as opening its captions clip asks. */
  scriptTranscript: null as string | null,
  scriptQuickEdit: localStorage.getItem("cutroom.scriptQuickEdit") !== "false",
  showCutWords: localStorage.getItem("cutroom.showCutWords") !== "false",
  scriptLayout: (localStorage.getItem("cutroom.scriptLayout") === "Paragraphs"
    ? "Paragraphs"
    : "Cuts") as "Cuts" | "Paragraphs",
  /** The code panel: the project's files and the open one's source. */
  code: localStorage.getItem("cutroom.code") === "true",
  /** The viewer's safe-zone boxes and thirds grid, drawn over the picture only. */
  safeZones: localStorage.getItem("cutroom.safeZones") === "true",
  grid: localStorage.getItem("cutroom.grid") === "true",
  /** Sound while dragging the playhead and stepping frames. Shuttle always sounds. */
  audioScrubbing: localStorage.getItem("cutroom.audioScrubbing") !== "false",
  /** The pause a Script tighten leaves, in seconds. */
  tightenLeave: (() => {
    const stored = Number(localStorage.getItem("cutroom.tightenLeave") ?? NaN);
    return stored >= TIGHTEN_LEAVE.min && stored <= TIGHTEN_LEAVE.max
      ? stored
      : TIGHTEN_LEAVE.initial;
  })(),
  /** The mixer in the meter column's place, open or closed per window as the left column is. */
  mixer: sessionStorage.getItem("cutroom.mixer") === "true",
  /** An export is rendering. */
  exporting: false,
  /** Bumped when files other than compositions or `cutroom.json` change on disk. */
  mediaRevision: 0,
  /** The stat version of each project file, so a replaced file loads afresh. */
  fileChanges: {} as Record<string, string | null>,
  /** Compositions whose Media file listing has completed for the open project. */
  fileListingCompositions: {} as Record<string, true>,
  /** Read from the open composition's root once its preview loads. */
  composition: null as {
    fps: number;
    width: number | null;
    height: number | null;
  } | null,
  /** The chat panel's selected native agent, once its configuration is read. */
  agent: null as { name: string; available: boolean } | null,
  /** A press is under way in the timeline. Esc cancels it and does nothing else. */
  gesture: false,
  /**
   * Media's own import, while it is there: the files given, or the ones picked from its dialog.
   * With `place`, Media stays in the background unless the import takes a while or has a problem,
   * and `place` gets the new files' paths once they are listed. The import runs until it is done.
   */
  importMedia: null as
    | ((
        files?: FileList,
        place?: (paths: string[]) => Promise<unknown>,
      ) => void)
    | null,
  /** The open editor can refuse navigation while it holds an unsaved take. */
  beforeProjectChange: null as (() => boolean) | null,
  /** What to do about work the open editor could not save if its folder were gone, or null. */
  unsavedWork: null as (() => string | null) | null,
  /**
   * The editor's failures, shown in the header while no notice is. Each side sets and clears only its own,
   * so a preview that loads fine never hides a timeline the engine refused. `preferences` is a view
   * setting that could not be read or saved for now, and clears once it can.
   */
  editorErrors: {
    viewer: null,
    timeline: null,
    previewFrame: null,
    preferences: null,
  } as Record<EditorErrorSide, string | null>,
  /** The header toast's message, empty when none shows. */
  toast: "",
  toastTone: "error" as "error" | "info",
  toastActions: [] as readonly ToastAction[],
}));

export const useAgentEditsVisible = () =>
  useWorkspace(
    ({ left, leftPanel, agentEditsExpanded }) =>
      left && leftPanel === "review" && agentEditsExpanded,
  );

interface ToastAction {
  label: string;
  run(): void;
}

interface Toast {
  message: string;
  actions: readonly ToastAction[];
  tone: "error" | "info";
  transient: boolean;
}

let foregroundToast: Toast | null = null;
/** A plain notice that arrived while a toast with an action held the foreground. */
let waitingToast: Toast | null = null;
let backgroundToast: Toast | null = null;
/** A background warning that stands until dismissed, such as a scene that failed to load. */
let standingToast: Toast | null = null;
let visibleToast: Toast | null = null;
let visibleSince = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const toastHold = () =>
  cssMilliseconds(
    getComputedStyle(document.documentElement).getPropertyValue(
      "--duration-toast-hold",
    ),
  );

function dismissToast(toast: Toast | null) {
  if (foregroundToast === toast) foregroundToast = null;
  if (waitingToast === toast) waitingToast = null;
  if (backgroundToast === toast) backgroundToast = null;
  if (standingToast === toast) standingToast = null;
  publishToast();
}

function publishToast() {
  const toast =
    foregroundToast ?? waitingToast ?? backgroundToast ?? standingToast;
  if (toast === visibleToast) return;
  // A notice covered after half its hold has had its turn. Left waiting, it would come back
  // once the toast over it is gone and read as the newer of the two.
  if (
    toast &&
    visibleToast?.transient &&
    performance.now() - visibleSince >= toastHold() / 2
  ) {
    if (waitingToast === visibleToast) waitingToast = null;
    if (backgroundToast === visibleToast) backgroundToast = null;
  }
  visibleToast = toast;
  visibleSince = performance.now();
  clearTimeout(toastTimer);
  useWorkspace.setState({
    toast: toast?.message ?? "",
    toastActions: toast?.actions ?? [],
    toastTone: toast?.tone ?? "error",
  });
  if (toast?.transient)
    toastTimer = setTimeout(() => dismissToast(toast), toastHold());
}

/** Leaving a project takes its feedback along, shown or still waiting. */
export function clearToasts() {
  foregroundToast = null;
  waitingToast = null;
  publishToast();
}

/** The returned dismiss function clears only this toast, leaving later messages alone. */
export const showToast = (
  message: string,
  action: ToastAction | readonly ToastAction[] | null = null,
  options: {
    tone?: "error" | "info";
    transient?: boolean;
    priority?: "background";
  } = {},
) => {
  if (!message) {
    dismissToast(visibleToast);
    return () => {};
  }
  const actions = action ? [action].flat() : [];
  const toast: Toast = {
    message,
    actions,
    tone: options.tone ?? "error",
    transient: options.transient ?? false,
  };
  // Outside notices wait behind owner feedback, including while their hold timer runs.
  if (options.priority === "background") {
    if (toast.transient) backgroundToast = toast;
    else standingToast = toast;
  }
  // A toast with an action keeps its place until it is used, dismissed or expires. A plain
  // notice waits behind it; an error is the answer to a press and shows at once.
  else if (
    foregroundToast?.actions.length &&
    !actions.length &&
    toast.tone === "info"
  )
    waitingToast = toast;
  else {
    foregroundToast = toast;
    if (!actions.length) waitingToast = null;
  }
  publishToast();
  return () => dismissToast(toast);
};

export const NO_COMPOSITION_ROOT =
  "This file has no live element with data-composition-id.";

type EditorErrorSide = "viewer" | "timeline" | "previewFrame" | "preferences";

/** Shows a failure from one side of the editor, or clears that side with null. */
export const reportEditorError = (side: EditorErrorSide, error: unknown) =>
  useWorkspace.setState((state) =>
    error === null && state.editorErrors[side] === null
      ? state
      : {
          editorErrors: {
            ...state.editorErrors,
            [side]:
              error === null
                ? null
                : error instanceof Error
                  ? error.message
                  : String(error),
          },
        },
  );

useWorkspace.subscribe((state, previous) => {
  for (const key of [
    "left",
    "leftLayout",
    "inspector",
    "code",
    "safeZones",
    "grid",
    "audioScrubbing",
    "tightenLeave",
    "scriptLayout",
    "showCutWords",
    "scriptQuickEdit",
  ] as const)
    if (state[key] !== previous[key])
      localStorage.setItem(`cutroom.${key}`, String(state[key]));
  if (state.mixer !== previous.mixer)
    sessionStorage.setItem("cutroom.mixer", String(state.mixer));
});

/** Frame rate for timecode: the open composition's, or the default before it loads. */
export function useFps() {
  return (
    useWorkspace((state) => state.composition?.fps) ?? compositionFps(null)
  );
}
