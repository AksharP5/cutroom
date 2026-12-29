import { FormatFields } from "./components/FormatFields";
import { defaultFormat, ProjectFormatSchema } from "../shared/projectFormat";
import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  CaretDown,
  FolderOpen,
  GearSix,
  Rows,
  SidebarSimple,
  WarningCircle,
} from "@phosphor-icons/react";
import { flushSync } from "react-dom";
import { z } from "zod";
import { AGENT_CONTEXT_LIMIT } from "../shared/agent";
import { ListedProjectSchema, ProjectSchema } from "../shared/project";
import type { ListedProject, Project } from "../shared/project";
import {
  NotebookSchema,
  REVIEW_LEDGER_PATH,
  REVIEW_STATE_PATH,
  ReviewItemSchema,
  type Notebook,
} from "../shared/review";
import type { EditorMode, EditorReviewDraft } from "../shared/editor";
import type { DesktopUpdateState } from "../desktop/updater";
import { WorkStatusSchema, updateWaitReason } from "../shared/activeWork";
import { ApiError, api, json, subscribeProjectEvents } from "./api";
import { EventStream } from "./eventStream";
import { toFrames } from "../shared/timeline/apply";
import { version } from "../shared/version";
import { ChatPanel } from "./components/ChatPanel";
import { EmptyState } from "./components/EmptyState";
import { FileDialog } from "./components/FileDialog";
import { Logo } from "./components/Logo";
import { MediaPanel } from "./components/MediaPanel";
import { closeModal, Modal } from "./components/Modal";
import { followHomeExports, ProjectsHome } from "./components/ProjectsHome";
import { homePath } from "./home";
import { CopyButton } from "./components/CopyButton";
import { ContextMenuHost, revealAction } from "./components/ContextMenu";
import { ShortcutSheet } from "./components/ShortcutSheet";
import { ReviewPanel } from "./components/ReviewPanel";
import { saveReviewNote, toReviewStatuses } from "./review";
import { editorContext } from "./edit/agentContext";
import { EditorToolsContext } from "./edit/editorTools";
import { findInScript } from "./components/scriptKeys";
import { ScriptPanel } from "./components/ScriptPanel";
import type { TranscriptWord } from "./components/ScriptPanel";
import { Toast } from "./components/Toast";
import { Tooltip } from "./components/Tooltip";
import { MediaDivider, WorkspaceDivider } from "./components/WorkspaceDivider";
import { clearToasts, showToast, useWorkspace } from "./workspace";
import {
  focusByKeyboard,
  focusPanel,
  keymap,
  runAction,
  useKeymap,
} from "./keymap";
import { MenuButton } from "./components/MenuButton";
import type { MenuItem } from "./components/menu";
import { useProblems } from "./lint";
import { ROOT_COMPOSITION, useTimeline } from "./edit/timeline";
import { useHoldShuttle } from "./edit/holdKey";
import { transport } from "./edit/transport";
import { usePipeline } from "./pipeline/setting";
import { hasFiles, pageDrag } from "./timeline/mediaDrag";
import "./edit/shell.css";

const EditPage = lazy(() =>
  import("./edit/EditPage").then((module) => ({ default: module.EditPage })),
);
const projectsSchema = z.object({ projects: z.array(ListedProjectSchema) });
const statusSchema = z.object({
  version: z.string(),
  projectsDir: z.string(),
  dataDir: z.string(),
  mcpCommand: z.string(),
});
const emptyDocument: Notebook = { items: [], transcriptVersion: "" };

class EditorBoundary extends Component<
  { head: ReactNode; children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  render() {
    if (this.state.error)
      return (
        <>
          {this.props.head}
          <div className="editor-failure">
            <h2>The editor could not open.</h2>
            <p>{this.state.error}</p>
            <button
              className="secondary-button"
              onClick={() => this.setState({ error: null })}
            >
              Try again
            </button>
          </div>
        </>
      );
    return this.props.children;
  }
}

/** Hears Play before the editor is there to, so the project plays once it can. */
function PlayWhileOpening() {
  useEffect(() => {
    transport.open();
  }, []);
  useKeymap({
    controlPlayToggle: () => transport.dispatch({ type: "toggle" }),
    controlPlayForward: () =>
      transport.dispatch({ type: "shuttle", dir: "forward", fast: false }),
  });
  return null;
}

function projectFromHash() {
  const match = /^#project\/([^?]+)/.exec(window.location.hash);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** Saves a field still being typed in, then asks the editor whether the project can close. */
function leaveProject() {
  if (document.activeElement instanceof HTMLElement)
    document.activeElement.blur();
  return useWorkspace.getState().beforeProjectChange?.() !== false;
}

/** This server's own MCP endpoint, for an agent that connects over HTTP. */
const mcpAddress = `${window.location.origin}/mcp`;

/** The project menu's button, with an error-only sibling button that opens Code when lint errors exist. */
function ProjectSwitcher({
  project,
  items,
}: {
  project: ListedProject;
  items(): MenuItem[];
}) {
  const { errors, summary } = useProblems(project.id);
  const errorLabel = `${errors} lint ${errors === 1 ? "error" : "errors"}, open Code`;
  return (
    <div className="project-switcher-group">
      <MenuButton
        className="project-switcher"
        label="Project"
        title={project.folderHint ? project.path : project.name}
        description={
          [project.folderHint, summary].filter(Boolean).join(", ") || undefined
        }
        items={items}
      >
        <span>{project.name}</span>
        {project.folderHint && (
          <span className="project-folder">{project.folderHint}</span>
        )}
        <CaretDown size={10} weight="bold" />
      </MenuButton>
      {errors > 0 && (
        <button
          type="button"
          className="project-lint-errors"
          aria-label={errorLabel}
          title={errorLabel}
          onClick={() => useWorkspace.setState({ code: true })}
        >
          <WarningCircle size={12} weight="fill" aria-hidden="true" />
          <span>{errors}</span>
        </button>
      )}
    </div>
  );
}

/** Gives the header's notices the width the project's name and its buttons really take. */
function measureProjectCell(cell: HTMLElement) {
  const workspace = cell.parentElement!;
  const resized = new ResizeObserver(() =>
    workspace.style.setProperty("--project-cell", `${cell.offsetWidth}px`),
  );
  resized.observe(cell);
  return () => resized.disconnect();
}

const readProject = (projectId: string) =>
  api(`/projects/${encodeURIComponent(projectId)}`, ListedProjectSchema);

/** Whether the server lists a project it can no longer find on disk. */
const folderGone = (projectId: string) =>
  readProject(projectId).then(
    () => false,
    (error: unknown) => error instanceof ApiError && error.status === 404,
  );

function DownloadProgress() {
  const [progress, setProgress] = useState<DesktopUpdateState["download"]>();
  // Read progress only while Settings is visible. Broadcasting each chunk would
  // update the whole editor during an automatic download.
  useEffect(() => {
    const updates = window.cutroomDesktop?.updates;
    if (!updates) return;
    let active = true;
    let timer: number;
    const read = async () => {
      const state = await updates.getState().catch(() => null);
      if (!active) return;
      if (state) setProgress(state.download);
      timer = window.setTimeout(read, 500);
    };
    void read();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);
  if (!progress?.received) return null;
  const { received, total } = progress;
  const percent =
    total && received <= total
      ? Math.floor((received * 100) / total)
      : undefined;
  const label =
    percent !== undefined
      ? `${percent}%`
      : received < 1_000_000
        ? "<1 MB"
        : `${Math.floor(received / 1_000_000)} MB`;
  return (
    <span
      role="progressbar"
      aria-label="Update download"
      aria-valuenow={percent}
      aria-valuetext={label}
    >
      {" · "}
      {label}
    </span>
  );
}

function updateStatus({
  status,
  availableVersion,
  checked,
}: DesktopUpdateState) {
  switch (status) {
    case "checking":
      return "Checking…";
    case "downloading":
      return availableVersion
        ? `Downloading ${availableVersion}`
        : "Downloading…";
    case "preparing":
      return availableVersion
        ? `Preparing ${availableVersion}…`
        : "Preparing update…";
    case "ready":
      return availableVersion && `${availableVersion} ready`;
    case "error":
      return availableVersion
        ? `Couldn't download ${availableVersion}`
        : "Couldn't check for updates";
    case "idle":
      return checked ? "Up to date" : null;
  }
}

export function App() {
  // Null until the first list arrives, so home never shows the first-run hero to someone with projects.
  const [projects, setProjects] = useState<ListedProject[] | null>(null);
  // Home waits for the list it opens with: tiles sorted a moment later would move under the pointer.
  const [homeListed, setHomeListed] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(projectFromHash);
  const [documentState, setDocumentState] = useState<{
    projectId: string;
    document: Notebook;
  } | null>(null);
  const projectDocument =
    documentState?.projectId === projectId
      ? documentState.document
      : emptyDocument;
  const [status, setStatus] = useState<z.infer<typeof statusSchema> | null>(
    null,
  );
  const [mode, setMode] = useState<EditorMode>("select");
  const editorTools = { mode, setMode };
  const panelTabs = useRef<HTMLElement>(null);
  const [promptState, setPromptState] = useState<{
    projectId: string;
    text: string;
  } | null>(null);
  const prompt = promptState?.projectId === projectId ? promptState.text : null;
  const leftOpen = useWorkspace((state) => state.left);
  const leftLayout = useWorkspace((state) => state.leftLayout);
  const chosenPanel = useWorkspace((state) => state.leftPanel);
  // Split keeps Media above, so its own panel there is the Agent.
  const leftPanel =
    leftLayout === "split" && chosenPanel === "media" ? "agent" : chosenPanel;
  const showPanel = (panel: typeof chosenPanel) =>
    useWorkspace.setState({ left: true, leftPanel: panel });
  useEffect(() => {
    const start = () => (pageDrag.current = true);
    const end = () => (pageDrag.current = false);
    document.addEventListener("dragstart", start);
    document.addEventListener("dragend", end);
    document.addEventListener("drop", end, true);
    return () => {
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragend", end);
      document.removeEventListener("drop", end, true);
    };
  }, []);
  // Files dropped where nothing takes them go to Media. A browser would open them in place of the app.
  useEffect(() => {
    const takes = (event: DragEvent) =>
      !event.defaultPrevented &&
      !!event.dataTransfer &&
      hasFiles(event.dataTransfer);
    const over = (event: DragEvent) => {
      if (!takes(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = useWorkspace.getState().importMedia
        ? "copy"
        : "none";
    };
    const drop = (event: DragEvent) => {
      if (!takes(event)) return;
      event.preventDefault();
      const { importMedia, leftLayout } = useWorkspace.getState();
      if (!importMedia) return;
      if (leftLayout === "focus") showPanel("media");
      else useWorkspace.setState({ left: true });
      importMedia(event.dataTransfer!.files);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, []);
  const chatVisible = leftOpen && leftPanel === "agent";
  const footagePipeline = usePipeline((state) => state.enabled);
  const holdShuttle = useHoldShuttle((state) => state.enabled);
  const audioScrubbing = useWorkspace((state) => state.audioScrubbing);
  const agent = useWorkspace((state) => state.agent);
  const newNotes = projectDocument.items.filter(
    (item) => item.review.status === "open",
  );
  const agentWaiting = projectDocument.items.filter((item) =>
    toReviewStatuses.includes(item.review.status),
  ).length;
  const reviewCount = agentWaiting
    ? { tone: "agent", count: agentWaiting }
    : newNotes.length
      ? { tone: "human", count: newNotes.length }
      : null;
  const workingIndex = projectDocument.items.findIndex(
    (item) => item.review.status === "working",
  );
  const [dialog, setDialog] = useState<
    "create" | "settings" | "shortcuts" | null
  >(null);
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateState | null>(
    null,
  );
  const [restartingUpdate, setRestartingUpdate] = useState(false);
  const [updateIssue, setUpdateIssue] = useState<{
    message: string;
    waiting?: boolean;
  } | null>(null);
  useEffect(() => {
    if (dialog !== "settings" || !updateIssue?.waiting) return;
    const controller = new AbortController();
    const check = async () => {
      const work = await api("/status?detail=work", WorkStatusSchema, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]),
      }).catch(() => null);
      if (controller.signal.aborted) return;
      const message = updateWaitReason(work?.activeWork);
      if (message !== updateIssue.message) {
        const next = message ? { message, waiting: true } : null;
        setUpdateIssue((issue) => (issue === updateIssue ? next : issue));
        return;
      }
      timer = window.setTimeout(check, 1000);
    };
    let timer = window.setTimeout(check, 1000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [dialog, updateIssue]);
  useEffect(() => {
    if (!restartingUpdate) return;
    // The desktop accepts the restart before an unsaved edit can veto closing.
    const allowRetry = () => setRestartingUpdate(false);
    window.addEventListener("beforeunload", allowRetry);
    return () => window.removeEventListener("beforeunload", allowRetry);
  }, [restartingUpdate]);
  useEffect(() => {
    const updates = window.cutroomDesktop?.updates;
    if (!updates) return;
    let active = true;
    void updates
      .getState()
      .then((state) => {
        if (!active) return;
        setDesktopUpdate(state);
        if (state.switchError) showToast(state.switchError);
      })
      .catch(() => {});
    const unsubscribe = updates.subscribe((state) => {
      if (active) setDesktopUpdate(state);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  useKeymap({
    resolveCustomizedActions: () => setDialog("shortcuts"),
    fileProjectManager: openHome,
    cutroomFocusLeftPanel: () => {
      flushSync(() => useWorkspace.setState({ left: true }));
      focusByKeyboard(
        panelTabs.current?.querySelector<HTMLElement>("[aria-pressed=true]"),
      );
    },
  });
  const [picker, setPicker] = useState<"file" | "directory" | null>(null);
  const [projectFormat, setProjectFormat] = useState(() => {
    try {
      const saved = ProjectFormatSchema.safeParse(
        JSON.parse(localStorage.getItem("cutroom.projectFormat") ?? "null"),
      );
      return saved.success ? saved.data : defaultFormat;
    } catch {
      return defaultFormat;
    }
  });
  const validProjectFormat =
    ProjectFormatSchema.safeParse(projectFormat).success;
  const [name, setName] = useState("");
  const projectName = useRef<HTMLInputElement>(null);
  const findFolder = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState(false);
  const attachmentResolve = useRef<{
    projectId: string;
    resolve: (path: string | null) => void;
  } | null>(null);
  const documentRequest = useRef(0);
  const projectListRequest = useRef(0);
  const projectOpening = useRef<object | null>(null);
  /** A listed project whose folder is gone, while its owner is asked about it. */
  const [lost, setLost] = useState<Project | null>(null);
  const activeProjectId = useRef(projectId);
  activeProjectId.current = projectId;
  const lastProjectId = useRef(projectId);
  if (projectId) lastProjectId.current = projectId;
  const projectRequests = useRef(new AbortController());
  useEffect(() => {
    const closing = new AbortController();
    projectRequests.current = closing;
    return () => {
      closing.abort();
      transport.close();
    };
  }, [projectId]);
  const project = projects?.find((item) => item.id === projectId);
  const title = [project?.name, project?.folderHint, "Cutroom"]
    .filter(Boolean)
    .join(" · ");
  useEffect(() => {
    document.title = title;
  }, [title]);

  const loadProjects = useCallback(async (openId?: string | null) => {
    const request = ++projectListRequest.current;
    // Sorting Home reads each project's authoring files. A direct link only needs its own folder.
    const opened = openId
      ? await readProject(openId).catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 404) return null;
          throw error;
        })
      : null;
    const list = opened
      ? [opened]
      : (await api("/projects", projectsSchema)).projects;
    if (request === projectListRequest.current) setProjects(list);
    return list;
  }, []);
  const rememberProject = useCallback((next: ListedProject) => {
    // An older Home scan may still be on its way when the editor opens.
    projectListRequest.current++;
    setProjects((current) => {
      const list = current ?? [];
      const index = list.findIndex((item) => item.id === next.id);
      if (index < 0) return [next, ...list];
      return list[index] === next ? list : list.with(index, next);
    });
  }, []);
  const refreshDocument = useCallback(async () => {
    if (!projectId || activeProjectId.current !== projectId) return;
    const { signal } = projectRequests.current;
    const request = ++documentRequest.current;
    const result = await api(
      `/projects/${projectId}/notebook`,
      NotebookSchema,
      {
        signal,
      },
    ).catch((error: unknown) => {
      if (!signal.aborted) throw error;
      return null;
    });
    if (result && !signal.aborted && request === documentRequest.current)
      setDocumentState((current) =>
        current?.projectId === projectId &&
        JSON.stringify(current.document) === JSON.stringify(result)
          ? current
          : { projectId, document: result },
      );
  }, [projectId]);

  // Changes behind a dialog need one refresh on Cancel, none on entering the editor.
  const deferredHome = useRef<(() => void) | null>(null);
  const choosing = useEffectEvent(
    () => dialog === "create" || picker === "directory",
  );
  useEffect(() => {
    if (dialog || picker) projectOpening.current = null;
    if (!choosing()) deferredHome.current?.();
  }, [dialog, picker]);

  // Refresh Home on registry changes. A burst of projects needs only one read.
  const known = project !== undefined;
  useEffect(() => {
    if (known) {
      setHomeListed(false);
      return;
    }
    let latest: ReturnType<typeof loadProjects> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      clearTimeout(timer);
      if (!projectId && choosing()) {
        deferredHome.current = load;
        return;
      }
      deferredHome.current = null;
      const pending = loadProjects(projectId);
      latest = pending;
      void pending
        .catch((error: unknown) => {
          if (latest !== pending) return;
          setProjects((current) => current ?? []);
          showToast(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (latest !== pending) return;
          latest = undefined;
          setHomeListed(true);
        });
    };
    const home = projectId ? null : new EventStream("/api/cutroom/events");
    home?.listen("projects", () => {
      const request = projectListRequest.current;
      clearTimeout(timer);
      timer = setTimeout(() => {
        // A local operation may already have refreshed the list.
        if (projectListRequest.current === request) load();
      }, 100);
    });
    const clearExports = home && followHomeExports(home);
    home?.listen("reconnected", load);
    load();
    // Home also catches up on outside work when the window is looked at again.
    window.addEventListener("focus", load);
    return () => {
      latest = undefined;
      deferredHome.current = null;
      clearTimeout(timer);
      home?.close();
      clearExports?.();
      window.removeEventListener("focus", load);
    };
  }, [projectId, known, loadProjects]);

  useEffect(() => {
    if (!projectId) return;
    const updateProject = (event: MessageEvent<string>) => {
      const { data: changed } = ListedProjectSchema.safeParse(
        JSON.parse(event.data),
      );
      if (changed?.id !== projectId || activeProjectId.current !== projectId)
        return;
      rememberProject(changed);
    };
    const stopReady = subscribeProjectEvents(projectId, "ready", updateProject);
    const stopProject = subscribeProjectEvents(
      projectId,
      "project",
      updateProject,
    );
    return () => {
      stopReady();
      stopProject();
    };
  }, [projectId, rememberProject]);

  useEffect(() => {
    void api("/status", statusSchema)
      .then(setStatus)
      .catch((error: unknown) =>
        showToast(error instanceof Error ? error.message : String(error)),
      );
    const change = () => {
      const next = projectFromHash();
      const current = activeProjectId.current;
      if (current && next !== current && !leaveProject()) {
        history.replaceState(
          null,
          "",
          `#project/${encodeURIComponent(current)}`,
        );
        return;
      }
      if (next !== current) clearToasts();
      setProjectId(next);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, [loadProjects]);

  useEffect(() => {
    projectOpening.current = null;
    setCreating(false);
    attachmentResolve.current?.resolve(null);
    attachmentResolve.current = null;
    setPicker((current) => (current === "directory" ? current : null));
    let told = false;
    /** Leaves a project whose folder is gone and asks where it went, or says so once over unsaved work. */
    const askIfGone = async () => {
      if (told || !projectId || !(await folderGone(projectId))) return false;
      const listed = await loadProjects().catch(() => []);
      const gone = listed.find((item) => item.id === projectId);
      if (told || !gone || activeProjectId.current !== projectId) return false;
      const unsaved = useWorkspace.getState().unsavedWork?.();
      if (unsaved) {
        told = true;
        showToast(
          `This project's folder was moved. ${unsaved}, then open the project from Home.`,
        );
        return true;
      }
      window.location.hash = "";
      setProjectId(null);
      clearToasts();
      setLost(gone);
      return true;
    };
    void refreshDocument().catch(async (error: unknown) => {
      if (
        error instanceof ApiError &&
        error.status === 404 &&
        (await askIfGone())
      )
        return;
      showToast(error instanceof Error ? error.message : String(error));
    });
    useWorkspace.setState({
      agentEditsExpanded: false,
      fileChanges: {},
      fileListingCompositions: {},
    });
    if (!projectId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline = 0;
    const checkFolder = () => void askIfGone();
    const stopGone = subscribeProjectEvents(projectId, "gone", checkFolder);
    window.addEventListener("focus", checkFolder);
    const stop = subscribeProjectEvents(projectId, "message", (event) => {
      try {
        const payload = z
          .object({
            changed: z.string(),
            version: z.string().nullable(),
            timelineSaveEcho: z.literal(true).optional(),
          })
          .parse(JSON.parse(event.data));
        const atomicTarget = payload.changed.replace(
          /\.hf[0-9a-f]{6}\.tmp$/,
          "",
        );
        const isProjectMetadataAtomicTemp =
          atomicTarget !== payload.changed &&
          (/\.html?$/i.test(atomicTarget) ||
            atomicTarget === "cutroom.json" ||
            atomicTarget === REVIEW_STATE_PATH ||
            atomicTarget === REVIEW_LEDGER_PATH);
        if (payload.timelineSaveEcho && isProjectMetadataAtomicTemp) return;
        if (/\.html?$/i.test(payload.changed)) {
          if (
            payload.changed !== ROOT_COMPOSITION &&
            !payload.timelineSaveEcho
          ) {
            useWorkspace.setState((state) => ({
              mediaRevision: state.mediaRevision + 1,
              fileChanges: {
                ...state.fileChanges,
                [payload.changed]: payload.version,
              },
            }));
          }
        } else if (
          payload.changed !== "cutroom.json" &&
          payload.changed !== REVIEW_STATE_PATH &&
          payload.changed !== REVIEW_LEDGER_PATH &&
          !isProjectMetadataAtomicTemp
        ) {
          useWorkspace.setState((state) => ({
            mediaRevision: state.mediaRevision + 1,
            fileChanges: {
              ...state.fileChanges,
              [payload.changed]: payload.version,
            },
          }));
          return;
        }
      } catch {
        return;
      }
      const now = performance.now();
      if (timer === undefined) deadline = now + 500;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          timer = undefined;
          void refreshDocument().catch(() => {});
        },
        Math.max(0, Math.min(100, deadline - now)),
      );
    });
    const stopReconnected = subscribeProjectEvents(
      projectId,
      "reconnected",
      () => void refreshDocument().catch(() => {}),
    );
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", checkFolder);
      stopGone();
      stop();
      stopReconnected();
    };
  }, [projectId, refreshDocument, loadProjects]);

  useEffect(() => {
    function key(event: KeyboardEvent) {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.closest(
          "input,textarea,select,[contenteditable=true],.edit-note-popover,[role=menu]",
        ) ||
          target.closest("dialog"))
      )
        return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") {
        // A drag in the timeline takes Esc for itself.
        if (useWorkspace.getState().gesture) return;
        setMode("select");
      }
    }
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  function closeCreateDialog() {
    projectOpening.current = null;
    setCreating(false);
    setDialog(null);
  }
  function openProject(next: ListedProject) {
    if (next.id !== projectId && !leaveProject()) return;
    projectOpening.current = null;
    setCreating(false);
    rememberProject(next);
    window.location.hash = `project/${encodeURIComponent(next.id)}`;
    setProjectId(next.id);
    setDialog(null);
    clearToasts();
  }
  /** Opens a project from Home, or asks where its folder went when it is gone. */
  async function reopenProject(next: Project) {
    const operation = {};
    projectOpening.current = operation;
    const gone = await folderGone(next.id);
    if (projectOpening.current !== operation) return;
    if (!gone) return openProject(next);
    projectOpening.current = null;
    setLost(next);
  }
  async function removeProject(item: Project) {
    const gone = await folderGone(item.id);
    return api(
      `/projects/${encodeURIComponent(item.id)}`,
      ProjectSchema,
      json("DELETE"),
    )
      .then(async () => {
        await loadProjects();
        const reveal = gone ? undefined : revealAction(item.path);
        showToast(
          gone
            ? `Removed ${item.name} from the list. No files were deleted.`
            : `Removed ${item.name}. Files stay in ${item.path}.`,
          reveal && { label: "Show folder", run: reveal },
          { tone: "info" },
        );
        return true;
      })
      .catch((error: unknown) => {
        showToast(error instanceof Error ? error.message : String(error));
        return false;
      });
  }
  function openHome() {
    if (!projectId || !leaveProject()) return;
    window.location.hash = "";
    setProjectId(null);
    clearToasts();
  }
  /** Shows a note in the Review panel, as a click on its timeline pin does. */
  const openReview = useCallback((id: string) => {
    useWorkspace.setState({ left: true, leftPanel: "review" });
    requestAnimationFrame(() =>
      document
        .getElementById(`review-note-${id}`)
        ?.scrollIntoView({ block: "nearest" }),
    );
  }, []);
  /** Saves a note on the picture without changing the current work panel. */
  const saveNote = useCallback(
    async (draft: EditorReviewDraft, body: string) => {
      if (!projectId) throw new Error("No project is open.");
      const { id, capture } = await saveReviewNote(
        projectId,
        draft,
        body,
        projectRequests.current.signal,
      );
      void capture
        .then((captureError) => {
          if (captureError && activeProjectId.current === projectId)
            showToast(`Note saved without a frame image. ${captureError}`);
          return refreshDocument();
        })
        .catch((error: unknown) => {
          if (activeProjectId.current === projectId)
            showToast(error instanceof Error ? error.message : String(error));
        });
      // The note is saved; a failed refresh must not reopen it, or it would be saved twice.
      void refreshDocument().catch((error: unknown) => {
        if (activeProjectId.current === projectId)
          showToast(error instanceof Error ? error.message : String(error));
      });
      return id;
    },
    [projectId, refreshDocument],
  );
  const consumePrompt = useCallback(() => setPromptState(null), []);
  const ask = useCallback(
    (value: string) => {
      if (!projectId || activeProjectId.current !== projectId) return;
      setPromptState({ projectId, text: value });
      useWorkspace.setState({ left: true, leftPanel: "agent" });
    },
    [projectId],
  );
  const seekRequest = useRef(0);
  const seek = useCallback(
    async (time: number, compositionPath?: string, word?: TranscriptWord) => {
      const request = ++seekRequest.current;
      const expectedProject = activeProjectId.current;
      const [
        { transport, useTransport },
        { openComposition },
        { currentCompositionEpoch, loadTimeline, useTimeline },
      ] = await Promise.all([
        import("./edit/transport"),
        import("./edit/compositions"),
        import("./edit/timeline"),
      ]);
      if (
        !expectedProject ||
        activeProjectId.current !== expectedProject ||
        request !== seekRequest.current
      )
        return;
      // A note opens its composition before seeking to its frame.
      if (
        compositionPath &&
        compositionPath !== useTimeline.getState().composition
      ) {
        return openComposition(expectedProject, compositionPath, time);
      }
      const frame = () => toFrames(time, useTransport.getState().fps);
      // Restored speech can extend a timeline we haven't read yet. A trailing cut already
      // belongs at the exclusive end, where seek clamps to the last frame.
      const before = useTransport.getState();
      const target = frame();
      if (
        target > before.duration ||
        (target === before.duration && !word?.cut)
      ) {
        const epoch = currentCompositionEpoch();
        const command = transport.commandId;
        await loadTimeline(expectedProject, projectRequests.current.signal);
        if (
          activeProjectId.current !== expectedProject ||
          currentCompositionEpoch() !== epoch ||
          request !== seekRequest.current ||
          transport.commandId !== command
        )
          return;
      }
      transport.seek(frame());
      if (word) {
        const from = useTransport.getState().frame;
        useTimeline.setState({ reveal: { from, to: from + 1, quiet: true } });
      }
    },
    [],
  );
  // The server adds the review queue digest to each message.
  async function getContext() {
    const origin = project ? { name: project.name, path: project.path } : null;
    const editor = project ? editorContext(project.id) : null;
    const full = JSON.stringify({ project: origin, editor });
    if (!project || !editor || full.length <= AGENT_CONTEXT_LIMIT) return full;

    const { selectedElementIds, selectedClips: _, ...position } = editor;
    const selection = {
      ...position,
      selectedClipCount: selectedElementIds.length,
    };
    const compact = JSON.stringify({
      project: origin,
      editor: { ...selection, selectedElementIds },
    });
    if (compact.length <= AGENT_CONTEXT_LIMIT) return compact;

    const { path } = await api(
      `/projects/${project.id}/attachments/selection`,
      z.object({ path: z.string() }),
      json("POST", { selectedElementIds }),
    );
    return JSON.stringify({
      project: origin,
      editor: { ...selection, selectedElementIdsFile: path },
    });
  }

  const readyVersion =
    desktopUpdate?.status === "ready" ? desktopUpdate.availableVersion : null;
  const checkingUpdate =
    desktopUpdate?.status === "checking" ||
    desktopUpdate?.status === "downloading" ||
    desktopUpdate?.status === "preparing";
  const reportUpdateIssue = (error: unknown, waiting = false) => {
    const message = error instanceof Error ? error.message : String(error);
    if (dialog === "settings") setUpdateIssue({ message, waiting });
    else showToast(message);
  };
  const restartToUpdate = async () => {
    const updates = window.cutroomDesktop?.updates;
    if (!updates || restartingUpdate) return;
    setRestartingUpdate(true);
    setUpdateIssue(null);
    try {
      const result = await updates.restartToUpdate();
      if (result.ok) return;
      reportUpdateIssue(result.reason, result.waiting);
    } catch (error) {
      reportUpdateIssue(error);
    }
    setRestartingUpdate(false);
  };
  const restartButton = (className: string) => (
    <button
      type="button"
      className={className}
      title={`Cutroom ${readyVersion} is ready`}
      disabled={restartingUpdate}
      onClick={restartToUpdate}
    >
      {restartingUpdate ? "Restarting…" : "Restart to update"}
    </button>
  );
  const settingsButton = (
    <button
      className="icon-button"
      aria-label="Settings"
      data-tip="Settings"
      onClick={() => setDialog("settings")}
    >
      <GearSix />
    </button>
  );
  // While the editor loads, or after it fails to, notices keep their place. Settings stays in
  // the project menu, which does not wait for the editor.
  const editorHead = (
    <header className="shell-head-fallback" role="banner">
      <div className="shell-notice">
        <Toast />
      </div>
    </header>
  );
  /** The project's own rows, and the rare editor actions that have a key. */
  const projectMenu = (): MenuItem[] => {
    const { history } = useTimeline.getState();
    const { code } = useWorkspace.getState();
    return [
      { action: "fileProjectManager" },
      "separator",
      {
        label: history.nextUndo ? `Undo ${history.nextUndo.label}` : "Undo",
        keys: keymap.editUndo.keys[0],
        disabled: !history.canUndo,
        run: () => runAction("editUndo"),
      },
      {
        label: history.nextRedo ? `Redo ${history.nextRedo.label}` : "Redo",
        keys: keymap.editRedo.keys[0],
        disabled: !history.canRedo,
        run: () => runAction("editRedo"),
      },
      "separator",
      {
        label: "Code",
        keys: keymap.cutroomToggleCode.keys[0],
        checked: code,
        run: () => useWorkspace.setState({ code: !code }),
      },
      { label: "Settings", run: () => setDialog("settings") },
    ];
  };

  const mediaPanel = project && (
    <MediaPanel
      key={project.id}
      projectId={project.id}
      projectPath={project.path}
    />
  );
  return (
    <div
      className="cutroom-app"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          !(event.target instanceof HTMLElement) ||
          !event.target.matches("input, textarea, [contenteditable=true]") ||
          event.target.closest(
            "dialog, [role=dialog], [popover], .edit-note-popover",
          )
        )
          return;
        const timeline =
          event.currentTarget.querySelector<HTMLElement>(".edit-timeline");
        if (!timeline) return;
        event.preventDefault();
        event.stopPropagation();
        focusPanel(timeline);
      }}
    >
      {!project && (
        <header className="app-header">
          {/* Home is the project list, so nothing here opens one. */}
          <div className="header-start">
            <span className="header-logo">
              <Logo />
            </span>
          </div>
          <div className="toast-slot">
            <Toast />
          </div>
          <div className="header-end">
            {readyVersion && restartButton("text-button quiet")}
            {settingsButton}
          </div>
        </header>
      )}
      {projectId && !projects && <PlayWhileOpening />}
      {!project ? (
        projects &&
        homeListed &&
        (projects.length ? (
          <ProjectsHome
            projects={projects}
            initialProjectId={lastProjectId.current}
            onOpen={openProject}
            onReopen={(item) => void reopenProject(item)}
            onCreate={() => setDialog("create")}
            onImport={() => setPicker("directory")}
            onRename={async (item, name) => {
              await api(
                `/projects/${encodeURIComponent(item.id)}`,
                ProjectSchema,
                json("PATCH", { name }),
              );
              await loadProjects();
            }}
            onDuplicated={loadProjects}
            onRemove={removeProject}
          />
        ) : (
          <EmptyState
            onCreate={() => setDialog("create")}
            onImport={() => setPicker("directory")}
          />
        ))
      ) : (
        <main
          className="workspace"
          data-left={leftOpen ? leftLayout : "closed"}
          data-panel={leftPanel}
        >
          {/* The header's first cell sits over the left column; the editor draws the rest. */}
          <header ref={measureProjectCell} className="shell-head-left">
            <button
              className="logo-button"
              aria-label={keymap.fileProjectManager.label}
              data-tip={keymap.fileProjectManager.label}
              data-tip-keys={keymap.fileProjectManager.keys[0]}
              onClick={openHome}
            >
              <Logo />
            </button>
            <span className="header-divider" />
            <ProjectSwitcher project={project} items={projectMenu} />
            <button
              className="icon-button shell-left-toggle"
              aria-label="Left panel"
              data-tip="Left panel"
              aria-controls="work-panel"
              aria-pressed={leftOpen}
              onClick={() => useWorkspace.setState({ left: !leftOpen })}
            >
              <SidebarSimple size={16} weight={leftOpen ? "fill" : "regular"} />
            </button>
            {leftOpen && (
              <button
                className="icon-button shell-left-split"
                aria-label="Media above"
                data-tip="Media above"
                aria-pressed={leftLayout === "split"}
                onClick={() =>
                  useWorkspace.setState({
                    leftLayout: leftLayout === "split" ? "focus" : "split",
                  })
                }
              >
                <Rows
                  size={16}
                  weight={leftLayout === "split" ? "fill" : "regular"}
                />
              </button>
            )}
          </header>
          <WorkspaceDivider />
          <MediaDivider />
          {leftLayout === "split" && mediaPanel}
          <section
            id="work-panel"
            className="work-panel"
            aria-label="Project workspace"
            onKeyDown={leftPanel === "script" ? findInScript : undefined}
            // Files dragged from outside open Media, which takes them with its own checks.
            onDragEnter={(event) => {
              if (leftLayout === "focus" && hasFiles(event.dataTransfer))
                showPanel("media");
            }}
          >
            <nav
              ref={panelTabs}
              className="workspace-tabs"
              aria-label="Workspace panels"
              onKeyDown={(event) => {
                const tabs = [
                  ...event.currentTarget.querySelectorAll("button"),
                ];
                const at = tabs.indexOf(event.target as HTMLButtonElement);
                const to: Record<string, number> = {
                  ArrowLeft: at - 1,
                  ArrowRight: at + 1,
                  Home: 0,
                  End: tabs.length - 1,
                };
                const index = to[event.key];
                if (
                  at < 0 ||
                  index === undefined ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey
                )
                  return;
                event.preventDefault();
                const next = tabs[(index + tabs.length) % tabs.length];
                next.focus();
                next.click();
              }}
            >
              <button
                className={leftPanel === "agent" ? "active" : ""}
                aria-pressed={leftPanel === "agent"}
                tabIndex={leftPanel === "agent" ? 0 : -1}
                title="Agent"
                onClick={() => showPanel("agent")}
              >
                Agent
              </button>
              <button
                aria-label="Review"
                title="Review"
                className={leftPanel === "review" ? "active" : ""}
                aria-pressed={leftPanel === "review"}
                tabIndex={leftPanel === "review" ? 0 : -1}
                onClick={() => showPanel("review")}
              >
                Review
                <span className="note-count-slot">
                  {reviewCount && (
                    <span className="note-count" data-tone={reviewCount.tone}>
                      {reviewCount.count}
                    </span>
                  )}
                </span>
              </button>
              <button
                className={leftPanel === "script" ? "active" : ""}
                aria-pressed={leftPanel === "script"}
                tabIndex={leftPanel === "script" ? 0 : -1}
                title="Script"
                onClick={() => showPanel("script")}
              >
                Script
              </button>
              {leftLayout === "focus" && (
                <button
                  className={leftPanel === "media" ? "active" : ""}
                  aria-pressed={leftPanel === "media"}
                  tabIndex={leftPanel === "media" ? 0 : -1}
                  title="Media"
                  onClick={() => showPanel("media")}
                >
                  Media
                </button>
              )}
            </nav>
            <aside
              key={`notebook:${project.id}`}
              className="notebook"
              hidden={leftPanel !== "review" && leftPanel !== "script"}
            >
              <div className="notebook-content">
                <div hidden={leftPanel !== "review"}>
                  <ReviewPanel
                    key={project.id}
                    projectId={project.id}
                    visible={leftOpen && leftPanel === "review"}
                    items={projectDocument.items}
                    reviewError={projectDocument.reviewError}
                    onSeek={(item) =>
                      void seek(item.time, item.compositionPath)
                    }
                    onAct={async (item, action) => {
                      await api(
                        `/projects/${projectId}/review/${item.id}/human`,
                        ReviewItemSchema,
                        json("POST", {
                          ...action,
                          expectedReview: item.review,
                        }),
                      );
                      await refreshDocument();
                    }}
                    onClearMarks={async () => {
                      await api(
                        `/projects/${projectId}/review/changes/accept-all`,
                        z.unknown(),
                        json("POST", { scope: "project" }),
                      );
                      await refreshDocument();
                    }}
                    onReorder={async (noteId, beforeId) => {
                      await api(
                        `/projects/${projectId}/review/order`,
                        z.unknown(),
                        json("PATCH", { noteId, beforeId }),
                      );
                      await refreshDocument();
                    }}
                    onDelete={async (item) => {
                      await api(
                        `/projects/${projectId}/annotations/${item.id}`,
                        z.unknown(),
                        json("DELETE"),
                      );
                      await refreshDocument();
                    }}
                    onSend={() => ask("")}
                  />
                </div>
                <div hidden={leftPanel !== "script"}>
                  <ScriptPanel
                    key={project.id}
                    projectId={project.id}
                    transcriptVersion={projectDocument.transcriptVersion}
                    visible={leftOpen && leftPanel === "script"}
                    onChange={refreshDocument}
                    onSeek={seek}
                    onAsk={ask}
                  />
                </div>
              </div>
            </aside>
            {/* Drawing and commenting start from the composer, so it reads the tool too. */}
            <EditorToolsContext.Provider value={editorTools}>
              <ChatPanel
                key={project.id}
                project={project}
                visible={chatVisible}
                getContext={getContext}
                getReviewAttachments={async () => {
                  const notebook = await api(
                    `/projects/${project.id}/notebook`,
                    NotebookSchema,
                  );
                  return notebook.items.flatMap((note) =>
                    note.review.status === "open" && note.framePath
                      ? [note.framePath]
                      : [],
                  );
                }}
                onSent={() =>
                  void refreshDocument().catch((error: unknown) =>
                    showToast(
                      error instanceof Error ? error.message : String(error),
                    ),
                  )
                }
                prompt={prompt}
                onPromptConsumed={consumePrompt}
                workingNote={workingIndex < 0 ? null : workingIndex + 1}
                waitingNotes={newNotes}
                onOpenNote={(note) => {
                  openReview(note.id);
                  void seek(note.time, note.compositionPath);
                }}
                pickAttachment={() =>
                  new Promise((resolve) => {
                    attachmentResolve.current = {
                      projectId: project.id,
                      resolve,
                    };
                    setPicker("file");
                  })
                }
              />
            </EditorToolsContext.Provider>
          </section>
          {/* Focus draws Media under the tabs, so it follows them in the keys' order. */}
          {leftLayout === "focus" && mediaPanel}
          <section className="editor-workspace" aria-label="Video editor">
            <EditorToolsContext.Provider value={editorTools}>
              <EditorBoundary key={project.id} head={editorHead}>
                <Suspense
                  fallback={
                    <>
                      {editorHead}
                      <PlayWhileOpening />
                      <div className="editor-loading">
                        <span>Opening editor</span>
                        <div className="loading-line" />
                      </div>
                    </>
                  }
                >
                  <EditPage
                    projectId={project.id}
                    projectName={project.name}
                    notes={projectDocument.items}
                    onSaveNote={saveNote}
                    onOpenNote={openReview}
                    projectPath={project.path}
                  />
                </Suspense>
              </EditorBoundary>
            </EditorToolsContext.Provider>
          </section>
        </main>
      )}
      {dialog === "create" && (
        <Modal
          title="New project"
          onClose={closeCreateDialog}
          initialFocus={projectName}
        >
          <form
            className="project-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name.trim() || !validProjectFormat || projectOpening.current)
                return;
              const operation = {};
              projectOpening.current = operation;
              setCreating(true);
              clearToasts();
              void api(
                "/projects",
                ListedProjectSchema,
                json("POST", { name, ...projectFormat }),
              )
                .then((created) => {
                  if (projectOpening.current !== operation) return;
                  localStorage.setItem(
                    "cutroom.projectFormat",
                    JSON.stringify(projectFormat),
                  );
                  openProject(created);
                  setName("");
                })
                .catch((error: unknown) => {
                  if (projectOpening.current === operation)
                    showToast(
                      error instanceof Error ? error.message : String(error),
                    );
                })
                .finally(() => {
                  if (projectOpening.current === operation) {
                    projectOpening.current = null;
                    setCreating(false);
                  }
                });
            }}
          >
            <label htmlFor="project-name">Project name</label>
            <input
              id="project-name"
              ref={projectName}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Untitled project"
              required
              maxLength={120}
            />
            <FormatFields
              format={projectFormat}
              onChange={setProjectFormat}
              disabled={creating}
            />
            <p className="field-help">
              Saved in{" "}
              {status?.projectsDir.replace(/^\/home\/[^/]+/, "~") ??
                "your projects folder"}
            </p>
            <footer className="modal-actions">
              <button
                className="secondary-button"
                type="button"
                onClick={closeModal}
              >
                Cancel
              </button>
              <button
                className="primary-button"
                disabled={!name.trim() || !validProjectFormat || creating}
              >
                {creating ? "Creating…" : "Create project"}
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {dialog === "settings" && (
        <Modal
          title="Settings"
          className="modal-settings"
          onClose={() => {
            setUpdateIssue(null);
            setDialog(null);
          }}
        >
          <div className="settings-content">
            <section className="settings-group">
              <h3>Playback</h3>
              <label className="settings-toggle">
                <span>Draw footage on the GPU</span>
                <input
                  type="checkbox"
                  checked={footagePipeline}
                  onChange={(event) =>
                    usePipeline.setState({ enabled: event.target.checked })
                  }
                />
              </label>
              <label className="settings-toggle">
                <span>Hold L or J for a momentary speed</span>
                <input
                  type="checkbox"
                  checked={holdShuttle}
                  onChange={(event) =>
                    useHoldShuttle.setState({ enabled: event.target.checked })
                  }
                />
              </label>
              <label className="settings-toggle">
                <span>Scrub sound while dragging</span>
                <input
                  type="checkbox"
                  checked={audioScrubbing}
                  onChange={(event) =>
                    useWorkspace.setState({
                      audioScrubbing: event.target.checked,
                    })
                  }
                />
              </label>
            </section>
            <section className="settings-group">
              <h3>Folders</h3>
              {status &&
                [
                  {
                    label: "Projects",
                    action: "Copy projects path",
                    id: "settings-projects-path",
                    path: status.projectsDir,
                  },
                  {
                    label: "App data",
                    action: "Copy application data path",
                    id: "settings-data-path",
                    path: status.dataDir,
                  },
                ].map(({ label, action, id, path }) => (
                  <div key={id} className="settings-field-row">
                    <span className="settings-field-label">{label}</span>
                    <div className="settings-well" title={path}>
                      <code id={id}>{path.replace(/^\/home\/[^/]+/, "~")}</code>
                      <CopyButton
                        className="text-button settings-well-action"
                        aria-label={action}
                        aria-describedby={id}
                        label="Copy"
                        text={path}
                      />
                    </div>
                  </div>
                ))}
            </section>
            <section className="settings-group">
              <h3>Agents</h3>
              {agent && (
                <div className="settings-row">
                  <span className="settings-agent-info">
                    <span
                      className="settings-agent-mark"
                      data-available={agent.available}
                      aria-hidden="true"
                    />
                    <span>{agent.name}</span>
                    <span className="settings-agent-status">
                      {agent.available ? "connected" : "unavailable"}
                    </span>
                  </span>
                </div>
              )}
              <div className="settings-field-row">
                <span className="settings-field-label">MCP address</span>
                <div className="settings-well" title={mcpAddress}>
                  <code id="settings-mcp-address">{mcpAddress}</code>
                  <CopyButton
                    className="text-button settings-well-action"
                    aria-label="Copy MCP address"
                    aria-describedby="settings-mcp-address"
                    label="Copy"
                    text={mcpAddress}
                  />
                </div>
              </div>
              <div className="settings-row">
                <span>Connect another agent over MCP</span>
                <CopyButton
                  className="secondary-button"
                  label="Copy command"
                  text={status?.mcpCommand ?? ""}
                />
              </div>
            </section>
            {desktopUpdate?.supported && (
              <section className="settings-group">
                <h3>Updates</h3>
                <label className="settings-toggle">
                  <span>Update automatically</span>
                  <input
                    type="checkbox"
                    checked={desktopUpdate.enabled}
                    onChange={(event) => {
                      setUpdateIssue(null);
                      const nextEnabled = event.target.checked;
                      const previous = desktopUpdate;
                      setDesktopUpdate((current) =>
                        current
                          ? { ...current, enabled: nextEnabled }
                          : current,
                      );
                      void window.cutroomDesktop?.updates
                        ?.setEnabled(nextEnabled)
                        .then(setDesktopUpdate)
                        .catch((error: unknown) => {
                          setDesktopUpdate(previous);
                          reportUpdateIssue(error);
                        });
                    }}
                  />
                </label>
                <div className="settings-row">
                  <span className="settings-agent-info">
                    <span>Version {desktopUpdate.currentVersion}</span>
                    <span className="settings-agent-status">
                      <span role="status">{updateStatus(desktopUpdate)}</span>
                      {desktopUpdate.status === "downloading" && (
                        <DownloadProgress />
                      )}
                    </span>
                  </span>
                  {readyVersion ? (
                    restartButton("primary-button")
                  ) : (
                    <button
                      type="button"
                      className="secondary-button"
                      aria-disabled={checkingUpdate}
                      onClick={() => {
                        if (checkingUpdate) return;
                        setUpdateIssue(null);
                        void window.cutroomDesktop?.updates
                          ?.checkNow()
                          .then(setDesktopUpdate)
                          .catch(reportUpdateIssue);
                      }}
                    >
                      Check now
                    </button>
                  )}
                </div>
                {updateIssue && (
                  <p className="field-help" role="alert">
                    {updateIssue.message}
                  </p>
                )}
                {desktopUpdate.lastRolledBackVersion && (
                  <p className="field-help">
                    Cutroom {desktopUpdate.lastRolledBackVersion} failed to open
                    and was rolled back.
                  </p>
                )}
                {desktopUpdate.error && (
                  <p className="field-help">{desktopUpdate.error}</p>
                )}
              </section>
            )}
            <section className="settings-group">
              <div className="settings-row">
                <span>{keymap.resolveCustomizedActions.label}</span>
                <div className="settings-shortcut-actions">
                  <kbd>{keymap.resolveCustomizedActions.keys[0]}</kbd>
                  <button
                    type="button"
                    className="secondary-button"
                    aria-label={`Open ${keymap.resolveCustomizedActions.label.toLowerCase()}`}
                    onClick={() => setDialog("shortcuts")}
                  >
                    Open
                  </button>
                </div>
              </div>
            </section>
            <footer>Cutroom {status?.version ?? version}</footer>
          </div>
        </Modal>
      )}
      {dialog === "shortcuts" && (
        <ShortcutSheet onClose={() => setDialog(null)} />
      )}
      <ContextMenuHost />
      <Tooltip />
      {lost && !picker && (
        <Modal
          title={`Where did ${lost.name} go?`}
          onClose={() => setLost(null)}
          initialFocus={findFolder}
        >
          <p className="lost-project">
            Its folder is no longer at <span>{homePath(lost.path)}</span>. If it
            is on a drive, connect the drive and open the project again. If you
            moved it, choose its new place to keep the project's chats and undo
            history.
          </p>
          <footer className="modal-actions">
            <button
              className="secondary-button"
              onClick={() =>
                void removeProject(lost).then((removed) => {
                  if (removed) setLost(null);
                })
              }
            >
              Remove from list
            </button>
            <button
              ref={findFolder}
              className="primary-button"
              onClick={() => setPicker("directory")}
            >
              <FolderOpen />
              Choose folder
            </button>
          </footer>
        </Modal>
      )}
      {picker && (
        <FileDialog
          kind={picker}
          title={lost ? `Choose the ${lost.name} folder` : undefined}
          initialPath={project?.path ?? status?.projectsDir ?? "/home"}
          onClose={() => {
            if (picker === "directory") projectOpening.current = null;
            setPicker(null);
            attachmentResolve.current?.resolve(null);
            attachmentResolve.current = null;
          }}
          onSelect={async (path) => {
            if (picker === "file") {
              setPicker(null);
              const pending = attachmentResolve.current;
              attachmentResolve.current = null;
              if (!pending) return;
              void api(
                `/projects/${pending.projectId}/attachments/import`,
                z.object({ path: z.string() }),
                json("POST", { path }),
              )
                .then((attachment) => pending.resolve(attachment.path))
                .catch((error: unknown) => {
                  pending.resolve(null);
                  if (activeProjectId.current === pending.projectId)
                    showToast(
                      error instanceof Error ? error.message : String(error),
                    );
                });
              return;
            }
            const operation = {};
            projectOpening.current = operation;
            try {
              const imported = await api(
                lost
                  ? `/projects/${encodeURIComponent(lost.id)}/relocate`
                  : "/projects/import",
                ListedProjectSchema,
                json("POST", { path }),
              );
              if (projectOpening.current !== operation) return;
              setPicker(null);
              setLost(null);
              openProject(imported);
            } finally {
              if (projectOpening.current === operation)
                projectOpening.current = null;
            }
          }}
        />
      )}
    </div>
  );
}
