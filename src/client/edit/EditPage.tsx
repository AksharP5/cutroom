import { toggleSpeedLines } from "../timeline/ClipSpeed";
import { isAudioKind } from "../../shared/timeline/schema";
import { takesSpeed } from "../../shared/timeline/speed";
import { watchMattes } from "./mattes";
import { watchPreparation } from "./preparation";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";
import { createPortal, flushSync } from "react-dom";
import { CaretDown, CornersIn, CornersOut } from "@phosphor-icons/react";
import { z } from "zod";
import type { EditorContext } from "../../shared/editor";
import type { ReviewItem } from "../../shared/review";
import { clipEnd, frameTime, toFrames } from "../../shared/timeline/apply";
import type { Timeline } from "../../shared/timeline/schema";
import { EditorToolsContext } from "./editorTools";
import {
  actionFor,
  blurPointerButton,
  clearBrowserSelection,
  focusPanel,
  hint,
  isTyping,
  keymap,
  missingNotice,
  runAction,
  useKeymap,
} from "../keymap";
import type { Action } from "../keymap";
import { ProjectTimeline } from "../timeline/ProjectTimeline";
import {
  gapStarts,
  selectedSpan,
  selectionAtPlayhead,
} from "../timeline/selection";
import type { FrameRange } from "../timeline/math";
import { agentSpans } from "../timeline/math";
import type { AgentSpan } from "../timeline/math";
import { subscribeProjectEvents } from "../api";
import { scriptEdits } from "./noteStore";
import type { ScriptRevision } from "./noteStore";
import {
  NO_COMPOSITION_ROOT,
  reportEditorError,
  showToast,
  useWorkspace,
} from "../workspace";
import { useGradeBypass } from "./preview";
import "./edit.css";
import {
  Inspector,
  InspectorToggle,
  useTimingEdit,
} from "./inspector/Inspector";
import { matchFrame, stepWithHud } from "./keys";
import { keyAt, keyframeFrames, removeAt } from "./keyframeKeys";
import { inspectorSubject } from "./inspector/fields";
import { editorContext, publishSelection } from "./agentContext";
import { ExportControl } from "./ExportDialog";
import { MenuButton } from "../components/MenuButton";
import type { MenuItem } from "../components/menu";
import {
  receiveAnimationFeedback,
  editTimeline,
  clearRefusal,
  finishHeldEdit,
  hasPendingTimelineSaves,
  loadTimeline,
  openTimeline,
  refreshTimeline,
  showKeyRefusal,
  stepHistory,
  editsLanding,
  useTimeline,
} from "./timeline";
import { clearRefusalMarks } from "../timeline/refusals";
import { DiscardRecording, useVoiceover } from "../voiceover/Voiceover";
import {
  closeSource,
  markSource,
  openSource,
  placeSource,
  showSource,
  sourcePlayer,
  useSource,
} from "./source";
import { EmptyProject } from "./EmptyProject";
import { SourceViewer } from "./SourceViewer";
import { CompositionPath } from "./CompositionPath";
import { Divider } from "../components/Divider";
import { lastTimeline, newTimeline } from "./compositions";
import { placeOf } from "../timeline/places";
import { Toast } from "../components/Toast";
import { createJog, jogKeyOf } from "./jog";
import {
  bumpRefusalEpoch,
  clearHeldKeyEpoch,
  clearHudRefusal,
  recordHeldKeyEpoch,
  showHudAction,
} from "./hud";
import { CodePanel } from "./code/CodePanel";
import { codeCanLeave, openFile, useCode } from "./code/code";
import { FullscreenControls, TransportBar } from "./TransportBar";
import { transport, useTransport } from "./transport";
import { startScrubAudio } from "../scrubAudio/engine";
import type { SaveNote } from "./NoteLayer";
import { Viewer, ZOOM_STEPS } from "./Viewer";
import { useFollowVariables } from "./variables";
import type { Zoom } from "./Viewer";

/** A file change from the preview server's watcher, which owns preview invalidation. */
const previewChangeSchema = z.object({
  projectId: z.string(),
  path: z.string(),
  /** The file's content version after the change; null when it was removed. */
  version: z.string().nullable(),
  affectsPreview: z.boolean(),
  affectedCompositions: z.array(z.string()).nullable(),
});
const projectFileEventSchema = z.object({
  changed: z.string(),
  timelineSaveEcho: z.literal(true).optional(),
  timelineReplayWrite: z.literal(true).optional(),
});

const report = (error: unknown) => reportEditorError("timeline", error);
const zoomLabel = (zoom: Zoom) =>
  zoom === "fit" ? "Fit" : `${Math.round(zoom)}%`;
const notice = (text: string) =>
  showToast(text, null, { tone: "info", transient: true });

/** Clip boundaries on tracks that take part in edits, for Up and Down. */
function edits({ clips, tracks }: Timeline) {
  const skipped = new Set(
    tracks.filter((track) => !track.autoSelect).map((track) => track.index),
  );
  return [
    ...new Set(
      clips
        .filter((clip) => !skipped.has(clip.track))
        .flatMap((clip) => [clip.start, clipEnd(clip)]),
    ),
  ].sort((a, b) => a - b);
}

/** The viewer keeps this much above a fitted picture and on either side of it. */
const PICTURE_INSET = 12;

/** Cutroom's own editor: the header over the picture, the viewer, the bar, and the timeline. */
export function EditPage({
  projectId,
  projectName,
  notes,
  onContext,
  onSaveNote,
  onOpenNote,
  projectPath,
}: {
  projectId: string;
  projectName: string;
  /** Review notes, shown as pins on the picture and the timeline ruler. */
  notes: readonly ReviewItem[];
  onContext?: (context: EditorContext) => void;
  onSaveNote: SaveNote;
  onOpenNote(id: string): void;
  /** The project folder, for copying a file's full path. */
  projectPath: string;
}) {
  const voiceover = useVoiceover(projectId);
  const codeOpen = useWorkspace((state) => state.code);
  const inspectorOpen = useWorkspace((state) => state.inspector);
  const safeZones = useWorkspace((state) => state.safeZones);
  const audioScrubbing = useWorkspace((state) => state.audioScrubbing);
  const grid = useWorkspace((state) => state.grid);
  // Leaving the project keeps neither a voiceover take nor code edits unsaved.
  useEffect(() => {
    useWorkspace.setState({
      beforeProjectChange: () => voiceover.canLeave() && codeCanLeave(),
    });
    const beforeUnload = (event: BeforeUnloadEvent) => {
      finishHeldEdit();
      if (!useCode.getState().edited && !hasPendingTimelineSaves()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const hide = () => finishHeldEdit();
    const visibility = () => {
      if (document.visibilityState === "hidden") hide();
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", visibility);
      useWorkspace.setState({ beforeProjectChange: null });
    };
  }, [voiceover]);
  const editorTools = useContext(EditorToolsContext);
  const mode = editorTools?.mode ?? "select";
  const setMode = (next: typeof mode) => {
    // Notes go on the timeline's picture.
    if (next === "draw" || next === "comment" || next === "region")
      showSource(false);
    editorTools?.setMode(next);
  };
  const page = useRef<HTMLDivElement>(null);
  const viewer = useRef<HTMLElement>(null);
  const fullscreenButton = useRef<HTMLButtonElement>(null);
  const refocusFullscreen = useRef(false);
  const [zoomSlot, setZoomSlot] = useState<HTMLElement | null>(null);
  // The notice shows in the widest free space: the bar's middle, the head row beside Export, or
  // the head row over an open code panel. It covers neither the picture nor a control.
  const [barNotice, setBarNotice] = useState<HTMLElement | null>(null);
  const [headNotice, setHeadNotice] = useState<HTMLElement | null>(null);
  const [codeNotice, setCodeNotice] = useState<HTMLElement | null>(null);
  const [noticeSlot, setNoticeSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const slots = [barNotice, headNotice, codeNotice].filter(
      (slot) => slot !== null,
    );
    const pick = () =>
      setNoticeSlot(
        slots.reduce<HTMLElement | null>(
          (widest, slot) =>
            widest && widest.clientWidth >= slot.clientWidth ? widest : slot,
          null,
        ),
      );
    pick();
    const observer = new ResizeObserver(pick);
    for (const slot of slots) observer.observe(slot);
    return () => observer.disconnect();
  }, [barNotice, headNotice, codeNotice]);
  const timelinePanel = useRef<HTMLElement>(null);
  const [previewChange, setPreviewChange] = useState<{
    revision: number;
    path: string;
    version: string | null;
  }>({ revision: 0, path: "", version: null });
  const [scriptRevision, setScriptRevision] = useState<ScriptRevision>(0);
  const [zoom, setZoom] = useState<Zoom>("fit");
  const [fullscreen, setFullscreen] = useState(false);
  const historyUnavailable = useTimeline(
    (state) => state.history.historyUnavailable,
  );
  const composition = useTimeline((state) => state.composition);
  /** The timeline to open is known, so the viewer loads only that one. */
  const opened = useTimeline((state) => state.projectId === projectId);
  const missingRoot = useWorkspace(
    (state) => state.editorErrors.timeline === NO_COMPOSITION_ROOT,
  );
  const canUndoMissingRoot = useTimeline(
    (state) => missingRoot && state.history.canUndo,
  );
  useFollowVariables(projectId, opened ? composition : null);
  const sourceShown = useSource((state) => state.shown);
  /** The transport keys and bar drive what the viewer shows. */
  const player = sourceShown ? sourcePlayer : transport;
  // With the inspector closed, the picture can rise into the head row with the stage narrowed on
  // both sides by Export's width, so Export and its toggle sit in the free corner beside it. It
  // rises only when that makes the fitted picture larger than keeping the row for Export. Both
  // sizes come from the same measured stage, so the choice never flips back and forth.
  const headTools = useRef<HTMLDivElement>(null);
  const [beside, setBeside] = useState<{
    start: number;
    end: number;
    covered: number;
  } | null>(null);
  useLayoutEffect(() => {
    const area = viewer.current;
    const tools = headTools.current;
    if (
      inspectorOpen ||
      sourceShown ||
      fullscreen ||
      zoom !== "fit" ||
      !area ||
      !tools
    )
      return setBeside(null);
    const decide = () => {
      const stage = area.querySelector<HTMLElement>(".edit-stage");
      const picture = area
        .querySelector(".edit-picture")
        ?.getBoundingClientRect();
      if (!stage) return;
      // Before its first size the picture is the viewer's 16:9 default.
      const aspect = picture?.height ? picture.width / picture.height : 16 / 9;
      // Measured as laid out now, risen or not, so the choice never feeds on itself.
      const risen = page.current!.dataset.head === "beside";
      const style = getComputedStyle(stage);
      const full =
        stage.clientWidth +
        parseFloat(style.marginLeft) +
        parseFloat(style.marginRight);
      const [row = 0, gap = 0] = getComputedStyle(page.current!)
        .gridTemplateRows.split(" ")
        .map(parseFloat);
      const low =
        stage.clientHeight -
        parseFloat(style.paddingBottom) -
        (risen ? row + gap - PICTURE_INSET : 0);
      // Matches the viewer's fit.
      const fit = (w: number, h: number) =>
        Math.floor(
          Math.min(w - 2 * PICTURE_INSET, (h - PICTURE_INSET) * aspect),
        );
      // The project's cell covers the head row's start while the left column is closed.
      const covered = Math.max(
        0,
        Math.ceil(
          (document.querySelector(".shell-head-left")?.getBoundingClientRect()
            .right ?? 0) - area.getBoundingClientRect().left,
        ),
      );
      // Export's width on both sides keeps the picture centred; past the cell it centres between.
      const end = Math.ceil(tools.offsetWidth + 2 * gap);
      const start = Math.max(end, covered + Math.ceil(gap));
      // Level with the side panel unless rising makes the picture clearly larger.
      const rises =
        fit(full - start - end, low - PICTURE_INSET + row + gap) >
        fit(full, low) * 1.06;
      setBeside((current) =>
        !rises
          ? null
          : current?.start === start &&
              current.end === end &&
              current.covered === covered
            ? current
            : { start, end, covered },
      );
    };
    decide();
    // Settled within the frame that resized, so the picture never shows the old layout.
    const observer = new ResizeObserver(() => flushSync(decide));
    observer.observe(area);
    const picture = area.querySelector(".edit-picture");
    if (picture) observer.observe(picture);
    return () => observer.disconnect();
  }, [inspectorOpen, sourceShown, fullscreen, zoom, opened]);
  const shownPlayer = useRef(player);
  shownPlayer.current = player;
  const [jog] = useState(() => createJog(() => shownPlayer.current));
  useEffect(() => {
    // J, K and L drive playback while held, so their releases count wherever focus is.
    const press = (event: KeyboardEvent) => {
      const key = jogKeyOf(event);
      if (key) jog.keyDown(key, event.timeStamp);
    };
    const release = (event: KeyboardEvent) => {
      const key = jogKeyOf(event);
      if (key) jog.release(key, event.timeStamp);
    };
    const reset = (event: Event) => jog.reset(event.timeStamp);
    window.addEventListener("keydown", press, true);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", press, true);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", reset);
      jog.reset();
    };
  }, [jog]);

  useEffect(() => {
    const closing = new AbortController();
    transport.seek(0);
    let revision = 0;
    let sourceRevision = 0;
    let required = 0;
    let latest: ReturnType<typeof scriptEdits.getState> = null;
    const refreshPreview = (path: string, version: string | null) => {
      revision++;
      if (path === useTimeline.getState().composition)
        sourceRevision = revision;
      setPreviewChange({ revision, path, version });
    };
    const unsubscribe = useTimeline.subscribe(
      ({ view, composition }, previous) => {
        if (composition !== previous.composition) {
          latest = null;
          required = 0;
          transport.cancelStart();
          setScriptRevision(0);
        }
        if (view) transport.setTimeline(view.timeline);
      },
    );
    const stopScript = scriptEdits.subscribe((edit) => {
      if (
        edit?.projectId !== projectId ||
        edit.composition !== useTimeline.getState().composition
      )
        return;
      const before = revision;
      const { fps, frame } = useTransport.getState();
      const follow =
        edit.cutAt == null
          ? undefined
          : transport.followCut(
              edit.cutAt === "selection" ? frame : toFrames(edit.cutAt, fps),
            );
      latest = edit;
      setScriptRevision("saving");
      void edit.saved.then(async (saved) => {
        const pending = editsLanding(projectId, edit.composition);
        const cut =
          saved && typeof saved === "object" && !pending ? saved : null;
        const lead = edit.cutAt === "selection" ? 0.5 : 0;
        const target = cut && toFrames(Math.max(0, cut.splice - lead), fps);
        if (target === null || target === frame) follow?.();
        await pending;
        if (closing.signal.aborted || latest !== edit) return follow?.();
        // A Play pressed before an error does not start once the error shows.
        if (!saved) transport.cancelStart();
        // A save whose reply was lost may still have changed the file, so Play waits for it too.
        if (saved !== false) {
          if (sourceRevision <= before) refreshPreview(edit.composition, null);
          required = revision;
          try {
            await refreshTimeline(projectId, closing.signal, edit.composition, {
              saveLanded: true,
              onRead(revision, history) {
                // History and timeline are independent reads. Either can already
                // show an Undo or another edit while the other still shows the cut.
                const last = history.entries.at(-1);
                if (
                  latest === edit &&
                  revision === cut?.revision &&
                  last &&
                  !last.undone &&
                  last.id === cut.entry &&
                  target !== null
                )
                  follow?.(target);
              },
            });
          } finally {
            follow?.();
          }
          if (closing.signal.aborted || latest !== edit) return;
        }
        if (useWorkspace.getState().editorErrors.timeline)
          transport.cancelStart();
        setScriptRevision(required);
      });
    });
    const fail = (error: unknown) => {
      if (!closing.signal.aborted) report(error);
    };
    // The project opens on the timeline last shown, at the frame it was left on, and reads only
    // that one.
    void lastTimeline(projectId, closing.signal).then(async (composition) => {
      if (closing.signal.aborted) return;
      const frame = placeOf(projectId, composition)?.frame;
      openTimeline(projectId, closing.signal, composition);
      await loadTimeline(projectId, closing.signal);
      if (frame && !closing.signal.aborted) transport.seek(frame);
    });
    watchMattes(projectId, closing.signal);
    watchPreparation(projectId, closing.signal);
    // Any project change can move the timeline or the undo history.
    const stopProject = subscribeProjectEvents(
      projectId,
      "message",
      (event) => {
        const file = projectFileEventSchema.safeParse(
          JSON.parse(event.data),
        ).data;
        if (!file?.timelineSaveEcho)
          void refreshTimeline(
            projectId,
            closing.signal,
            file?.timelineReplayWrite ? undefined : file?.changed,
          );
      },
    );
    // The preview server's own invalidation decides what reloads the picture: HTML, CSS, scripts, media.
    const stopAnimationFeedback = subscribeProjectEvents(
      projectId,
      "animation-left-behind",
      (event) => {
        try {
          receiveAnimationFeedback(
            projectId,
            JSON.parse(event.data),
            closing.signal,
          );
        } catch (error) {
          fail(error);
        }
      },
    );
    const stopPreview = subscribeProjectEvents(
      projectId,
      "file-change",
      (event) => {
        const change = previewChangeSchema.safeParse(
          JSON.parse(String(event.data)),
        );
        if (
          change.success &&
          change.data.projectId === projectId &&
          change.data.affectsPreview &&
          (change.data.affectedCompositions?.includes(
            useTimeline.getState().composition,
          ) ??
            true)
        )
          refreshPreview(change.data.path, change.data.version);
      },
    );
    return () => {
      closing.abort();
      closeSource();
      reportEditorError("timeline", null);
      stopProject();
      stopScript();
      stopPreview();
      stopAnimationFeedback();
      unsubscribe();
    };
  }, [projectId]);

  const contextReport = useRef(onContext);
  contextReport.current = onContext;
  useEffect(() => {
    const send = () => contextReport.current?.(editorContext());
    send();
    const transportChanged = useTransport.subscribe(send);
    const timelineChanged = useTimeline.subscribe(send);
    return () => {
      transportChanged();
      timelineChanged();
    };
  }, []);
  useEffect(() => publishSelection(projectId), [projectId]);
  useEffect(() => startScrubAudio(), []);

  useEffect(() => {
    const change = () => {
      const on = document.fullscreenElement === viewer.current;
      setFullscreen(on);
      // Leaving takes the fullscreen controls away; focus that was in them, or lost, goes to the
      // button once the bar that holds it is back.
      const focus = document.activeElement;
      const bar = viewer.current?.querySelector(":scope > .fs-controls");
      refocusFullscreen.current =
        !on && (focus === document.body || !!bar?.contains(focus));
    };
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);
  useEffect(() => {
    if (fullscreen || !refocusFullscreen.current) return;
    refocusFullscreen.current = false;
    fullscreenButton.current?.focus({ preventScroll: true });
  }, [fullscreen]);
  useEffect(() => {
    const closeDrawer = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isTyping(event.target) ||
        !useWorkspace.getState().inspector
      )
        return;
      const width = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--breakpoint-drawer",
        ),
      );
      if (!matchMedia(`(width < ${width}px)`).matches) return;
      event.preventDefault();
      useWorkspace.setState({ inspector: false });
      page.current
        ?.querySelector<HTMLButtonElement>(
          '.shell-head-end [aria-label="Inspector"]',
        )
        ?.focus();
    };
    // Fields cancel first; consume Escape before the window's selection shortcuts.
    document.addEventListener("keydown", closeDrawer);
    return () => document.removeEventListener("keydown", closeDrawer);
  }, []);
  useEffect(() => {
    // Before the action runs, so a press that is refused again shows its own reason.
    const keyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if (
        event.key !== "Shift" &&
        event.key !== "Control" &&
        event.key !== "Alt" &&
        event.key !== "Meta"
      ) {
        bumpRefusalEpoch();
        recordHeldKeyEpoch(event);
        clearHudRefusal(transport, event);
        clearHudRefusal(sourcePlayer, event);
      }
      if (actionFor(event)) clearRefusal(event);
    };
    const keyUp = (event: KeyboardEvent) => clearHeldKeyEpoch(event);
    const windowBlur = () => clearHeldKeyEpoch();
    const pointerDown = (event: PointerEvent) => {
      bumpRefusalEpoch();
      clearHudRefusal(transport, event);
      clearHudRefusal(sourcePlayer, event);
      clearRefusal(event);
    };
    const focusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const inDialog =
        !!target.ownerDocument.querySelector("dialog[open]") ||
        !!target.closest("dialog, [role=dialog]");
      const inField = !!target.closest(
        "input, textarea, select, [contenteditable]:not([contenteditable=false])",
      );
      if (!inDialog && !inField) return;
      bumpRefusalEpoch();
      clearHudRefusal(transport);
      clearHudRefusal(sourcePlayer);
      clearRefusalMarks();
    };
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", windowBlur);
    window.addEventListener("pointerdown", pointerDown, true);
    window.addEventListener("focusin", focusIn, true);
    return () => {
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", windowBlur);
      window.removeEventListener("pointerdown", pointerDown, true);
      window.removeEventListener("focusin", focusIn, true);
      bumpRefusalEpoch();
      clearHeldKeyEpoch();
      clearHudRefusal(transport);
      clearHudRefusal(sourcePlayer);
      clearRefusalMarks();
    };
  }, []);
  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      const text = missingNotice(event);
      if (!text) return;
      event.preventDefault();
      notice(text);
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else
      void viewer.current
        ?.requestFullscreen()
        .catch((error: unknown) => reportEditorError("viewer", error));
  };

  const step = (direction: "undo" | "redo") => {
    void stepHistory(projectId, direction).catch((error: unknown) =>
      showToast(error instanceof Error ? error.message : String(error)),
    );
  };
  const playing = player.use.getState;
  /** A source keeps its own marks; the timeline's are an edit, so undo takes them back. */
  const mark = (
    label: string,
    range: (frame: number, current: Timeline["range"]) => Timeline["range"],
  ) => {
    const { frame, range: marks } = playing();
    if (sourceShown) return markSource(range(frame, marks));
    void editTimeline(projectId, label, (timeline) => [
      { type: "setRange", ...range(frame, timeline.range) },
    ]);
  };
  /** Where Up and Down stop: the timeline's clip boundaries, or a source's marks. */
  const jump = (to: (stops: number[], frame: number) => number) => {
    const { frame, range } = playing();
    const view = useTimeline.getState().view;
    if (sourceShown)
      player.seek(
        to(
          [range.in, range.out === null ? null : range.out - 1].filter(
            (stop) => stop !== null,
          ),
          frame,
        ),
      );
    else if (view) player.seek(to(edits(view.timeline), frame));
  };
  const last = () => playing().duration - 1;
  /** Markers belong to the timeline, so their keys show it even while a source is up. */
  const marker = (
    to: (frames: number[], frame: number) => number | undefined,
    none: string,
  ) => {
    const view = useTimeline.getState().view;
    if (!view) return;
    const frames = view.timeline.markers
      .map((marker) => marker.frame)
      .toSorted((a, b) => a - b);
    const frame = to(frames, transport.use.getState().frame);
    if (frame === undefined)
      return void notice(frames.length ? none : "No markers yet.");
    showSource(false);
    transport.seek(frame);
  };
  /** Gaps are the timeline's, so their keys show it even while a source is up. */
  const gap = (
    to: (starts: number[], frame: number) => number | undefined,
    side: "before" | "after",
  ) => {
    const view = useTimeline.getState().view;
    if (!view) return;
    const frame = to(gapStarts(view.timeline), transport.use.getState().frame);
    if (frame === undefined) return void notice(`No gap ${side} the playhead.`);
    showSource(false);
    transport.seek(frame);
  };
  /** Agent work is the timeline's, so its keys show it even while a source is up. */
  const agentChange = (
    to: (
      stops: { span: AgentSpan; at: number }[],
      frame: number,
    ) => { span: AgentSpan; at: number } | undefined,
    side: "before" | "after",
  ) => {
    const view = useTimeline.getState().view;
    if (!view) return;
    const { frame, duration } = transport.use.getState();
    // A cut at the very end marks the frame after the last one, so the playhead stops on the last.
    const stops = agentSpans(
      view.timeline.clips,
      new Set(view.agentChanges),
      view.agentMarks,
    ).map((span) => ({
      span,
      at: Math.max(0, Math.min(span.from, duration - 1)),
    }));
    const stop = to(stops, frame);
    if (!stop)
      return void notice(
        stops.length
          ? `No agent change ${side} the playhead.`
          : "No agent changes to review.",
      );
    showSource(false);
    transport.seek(stop.at);
    useTimeline.setState({
      reveal: { from: stop.span.from, to: stop.span.to },
    });
  };
  /** [ and ] step through the selected clips' keyframes, or every clip's when none is selected. */
  const keyframe = (
    to: (frames: number[], frame: number) => number | undefined,
    none: string,
  ) => {
    const { view, selection } = useTimeline.getState();
    if (!view) return;
    const selected = view.timeline.clips.filter((clip) =>
      selection.ids.has(clip.id),
    );
    const frames = keyframeFrames(
      selected.length ? selected : view.timeline.clips,
    );
    const frame = to(frames, transport.use.getState().frame);
    if (frame === undefined) {
      showKeyRefusal(
        projectId,
        view.composition,
        frames.length ? none : "No keyframes yet.",
        {
          timeline: view.timeline,
          target: { clipIds: selected.map((clip) => clip.id) },
        },
      );
      return;
    }
    showSource(false);
    transport.seek(frame);
  };
  /** The selected clip and the frame of it under the playhead, for the keys that key it. */
  const keyedClip = () => {
    const { view, selection } = useTimeline.getState();
    const clip = view && inspectorSubject(view.timeline, selection)?.clip;
    if (!clip) {
      showKeyRefusal(
        projectId,
        view?.composition,
        "Select a clip to keyframe it.",
      );
      return;
    }
    const frame = transport.use.getState().frame - clip.start;
    if (frame < 0 || frame >= clip.duration) {
      showKeyRefusal(
        projectId,
        view.composition,
        "Move the playhead over the clip to keyframe it.",
        { timeline: view.timeline, target: { clipIds: [clip.id] } },
      );
      return;
    }
    return { view, clip, frame };
  };
  const addKeyframe = (ease: "linear" | "hold") => {
    const at = keyedClip();
    if (!at) return;
    const commands = keyAt(at.clip, at.frame, ease);
    if (!commands.length) {
      showKeyRefusal(
        projectId,
        at.view.composition,
        "Sound has nothing to keyframe.",
        { timeline: at.view.timeline, target: { clipIds: [at.clip.id] } },
      );
      return;
    }
    void editTimeline(
      projectId,
      ease === "hold" ? "Add held keyframe" : "Add keyframe",
      () => commands,
      undefined,
      undefined,
      undefined,
      {
        target: {
          clipIds: [at.clip.id],
          frame: transport.use.getState().frame,
        },
      },
    );
  };
  /** Opens the inspector on the selected clip with one of its Timing fields ready to type in. */
  const timingField = (field: "Duration" | "Speed") => {
    useWorkspace.setState({ inspector: true });
    useTimingEdit.setState({ field });
  };

  const playAround = ({ from, to }: FrameRange) => {
    // Play Around uses two seconds of pre-roll and post-roll.
    const roll = toFrames(2, playing().fps);
    player.playAround(from - roll, to + roll);
  };

  const handlers: Partial<Record<Action, () => void>> = {
    editPointer: () => setMode("select"),
    editTrim: () => setMode("trim"),
    editBlade: () => setMode("blade"),
    cutroomRegion: () => setMode("region"),
    cutroomDraw: () => setMode("draw"),
    cutroomComment: () => setMode("comment"),
    controlPlayToggle: () => player.dispatch({ type: "toggle" }),
    controlPlayForward: () => jog.press("forward"),
    controlPlayReverse: () => jog.press("reverse"),
    controlFastForward: () =>
      player.dispatch({ type: "shuttle", dir: "forward", fast: true }),
    controlFastReverse: () =>
      player.dispatch({ type: "shuttle", dir: "reverse", fast: true }),
    controlStop: () => jog.press("stop"),
    controlPlayAroundToPlayAroundCurrentSelection: () => {
      const { frame } = playing();
      const view = useTimeline.getState().view;
      playAround(
        (!sourceShown &&
          view &&
          selectedSpan(view.timeline, useTimeline.getState().selection)) || {
          from: frame,
          to: frame,
        },
      );
    },
    controlPlayAroundToPlayAroundCurrentClip: () => {
      const { frame, duration } = playing();
      // A loaded source is the clip.
      if (sourceShown) return playAround({ from: 0, to: duration });
      const view = useTimeline.getState().view;
      const span =
        view &&
        selectedSpan(view.timeline, selectionAtPlayhead(view.timeline, frame));
      if (!span) return void notice("No clip under the playhead.");
      playAround(span);
    },
    controlStepReverse: () => stepWithHud(player, -1, "f"),
    controlStepForward: () => stepWithHud(player, 1, "f"),
    controlLargeStepReverse: () => stepWithHud(player, -1, "s"),
    controlLargeStepForward: () => stepWithHud(player, 1, "s"),
    controlClipPrev: () =>
      jump((stops, frame) => stops.findLast((stop) => stop < frame) ?? 0),
    controlClipNext: () =>
      jump((stops, frame) => stops.find((stop) => stop > frame) ?? last()),
    controlKeyframePrev: () =>
      keyframe(
        (frames, frame) => frames.findLast((at) => at < frame),
        "No keyframe before the playhead.",
      ),
    controlKeyframeNext: () =>
      keyframe(
        (frames, frame) => frames.find((at) => at > frame),
        "No keyframe after the playhead.",
      ),
    markKeyframeMakeDynamic: () => addKeyframe("linear"),
    markKeyframeMakeStatic: () => addKeyframe("hold"),
    markKeyframeDelete: () => {
      const at = keyedClip();
      if (!at) return;
      const commands = removeAt(at.clip, at.frame);
      if (!commands.length) {
        showKeyRefusal(
          projectId,
          at.view.composition,
          "No keyframe at the playhead on this clip.",
          { timeline: at.view.timeline, target: { clipIds: [at.clip.id] } },
        );
        return;
      }
      void editTimeline(
        projectId,
        "Delete keyframe",
        () => commands,
        undefined,
        undefined,
        undefined,
        {
          target: {
            clipIds: [at.clip.id],
            frame: transport.use.getState().frame,
          },
        },
      );
    },
    controlGapPrev: () =>
      gap((starts, frame) => starts.findLast((at) => at < frame), "before"),
    controlGapNext: () =>
      gap((starts, frame) => starts.find((at) => at > frame), "after"),
    cutroomPreviousAgentChange: () =>
      agentChange(
        (stops, frame) => stops.findLast(({ at }) => at < frame),
        "before",
      ),
    cutroomNextAgentChange: () =>
      agentChange(
        (stops, frame) => stops.find(({ at }) => at > frame),
        "after",
      ),
    controlMarkersPrev: () =>
      marker(
        (frames, frame) => frames.findLast((at) => at < frame),
        "No marker before the playhead.",
      ),
    controlMarkersNext: () =>
      marker(
        (frames, frame) => frames.find((at) => at > frame),
        "No marker after the playhead.",
      ),
    controlTimelineStart: () => player.seek(0),
    controlTimelineEnd: () => player.seek(last()),
    controlFirstFrame: () => player.seek(0),
    controlLastFrame: () => player.seek(last()),
    // Out is exclusive, so O keeps the frame under the playhead. A mark past the other one clears it.
    markIn: () =>
      mark("Mark in", (frame, { out }) => ({
        in: frame,
        out: out !== null && out <= frame ? null : out,
      })),
    markOut: () =>
      mark("Mark out", (frame, range) => ({
        in: range.in !== null && range.in > frame ? null : range.in,
        out: frame + 1,
      })),
    markResetIn: () => mark("Clear in", (_, { out }) => ({ in: null, out })),
    markResetOut: () =>
      mark("Clear out", (_, range) => ({ in: range.in, out: null })),
    markResetInOut: () =>
      mark("Clear in and out", () => ({ in: null, out: null })),
    controlGotoIn: () => {
      const { range } = playing();
      if (range.in !== null) player.seek(range.in);
    },
    controlGotoOut: () => {
      const { range } = playing();
      if (range.out !== null) player.seek(range.out - 1);
    },
    controlLoop: () => player.toggleLoop(),
    cutroomToggleMute: () => player.toggleMute(),
    workspacePrimaryWorkspaceAudio: () =>
      useWorkspace.setState({ mixer: !useWorkspace.getState().mixer }),
    editInsertOverwriteActionInsert: () => placeSource(projectId, "insert"),
    editInsertOverwriteActionOverwrite: () =>
      placeSource(projectId, "overwrite"),
    editInsertOverwriteActionReplace: () => placeSource(projectId, "replace"),
    editInsertOverwriteActionPlaceOnTop: () => placeSource(projectId, "top"),
    // The one viewer is either panel: its key shows that side and takes the keyboard there.
    viewActiveWindowSelectionSourceViewer: () => {
      showSource(true);
      focusPanel(viewer.current);
    },
    viewActiveWindowSelectionTimelineViewer: () => {
      showSource(false);
      focusPanel(viewer.current);
    },
    viewActiveWindowSelectionTimeline: () => {
      showSource(false);
      focusPanel(timelinePanel.current);
    },
    viewToggleSourceTimeline: () => showSource(!sourceShown),
    editMatchFrame: () => {
      const view = useTimeline.getState().view;
      if (!view) return;
      const match = matchFrame(view.timeline, {
        selection: useTimeline.getState().selection.ids,
        frame: transport.use.getState().frame,
      });
      if (!match)
        return void notice(
          "Match frame needs a video or audio clip under the playhead.",
        );
      openSource(match.file, match.frame);
    },
    clipChangeClipDuration: () => timingField("Duration"),
    clipChangeClipSpeed: () => timingField("Speed"),
    clipRetimeControls: () => {
      const { view, selection } = useTimeline.getState();
      if (!view) return;
      toggleSpeedLines(
        view.timeline.clips
          .filter(
            (clip) =>
              selection.ids.has(clip.id) &&
              takesSpeed(clip) &&
              !isAudioKind(clip.kind),
          )
          .map((clip) => clip.id),
      );
    },
    fileNewTimeline: () => newTimeline(projectId),
    editUndo: () => step("undo"),
    editRedo: () => step("redo"),
    workspaceViewerModeCinemaViewer: toggleFullscreen,
    cutroomToggleCode: () => useWorkspace.setState({ code: !codeOpen }),
    viewSafeAreaToggle: () => useWorkspace.setState({ safeZones: !safeZones }),
    editScrubAudio: () =>
      useWorkspace.setState({ audioScrubbing: !audioScrubbing }),
    cutroomToggleGrid: () => useWorkspace.setState({ grid: !grid }),
    viewBypassColorGrades: () => {
      const bypass = !useGradeBypass.getState().bypass;
      useGradeBypass.setState({ bypass });
      notice(bypass ? "Grades bypassed" : "Grades on");
    },
  };
  useKeymap(handlers);

  const bar = (
    <TransportBar
      key={sourceShown ? "source" : "timeline"}
      player={player}
      voiceover={sourceShown ? undefined : voiceover}
      mode={mode}
      onMode={setMode}
      zoomSlot={setZoomSlot}
      noticeSlot={setBarNotice}
      views={
        <>
          <div className="shell-views" role="group" aria-label="Viewer">
            {(["Timeline", "Source"] as const).map((view) => (
              <button
                key={view}
                className="shell-view"
                aria-pressed={sourceShown === (view === "Source")}
                title={hint("viewToggleSourceTimeline")}
                onClick={() =>
                  runAction(
                    view === "Source"
                      ? "viewActiveWindowSelectionSourceViewer"
                      : "viewActiveWindowSelectionTimelineViewer",
                  )
                }
              >
                {view}
              </button>
            ))}
          </div>
          {historyUnavailable && (
            <span
              className="edit-history-unavailable"
              role="status"
              title={historyUnavailable}
            >
              Undo is unavailable
            </span>
          )}
        </>
      }
      picture={
        <>
          <MenuButton
            className="shell-fit"
            label="Viewer"
            title="Zoom, safe zones and grid"
            items={(): MenuItem[] => [
              ...(["fit", ...ZOOM_STEPS] as const).map((value): MenuItem => ({
                label: zoomLabel(value),
                radio: true,
                checked: zoom === value,
                run: () => setZoom(value),
              })),
              "separator",
              {
                label: keymap.cutroomRegion.label,
                keys: keymap.cutroomRegion.keys[0],
                checked: mode === "region",
                run: () => setMode(mode === "region" ? "select" : "region"),
              },
              {
                label: keymap.viewSafeAreaToggle.label,
                keys: keymap.viewSafeAreaToggle.keys[0],
                checked: safeZones,
                run: () => useWorkspace.setState({ safeZones: !safeZones }),
              },
              {
                label: keymap.cutroomToggleGrid.label,
                keys: keymap.cutroomToggleGrid.keys[0],
                checked: grid,
                run: () => useWorkspace.setState({ grid: !grid }),
              },
            ]}
          >
            {zoomLabel(zoom)}
            <CaretDown size={9} weight="bold" />
          </MenuButton>
          <button
            ref={fullscreenButton}
            className="edit-icon"
            aria-label="Fullscreen"
            aria-pressed={fullscreen}
            data-tip={keymap.workspaceViewerModeCinemaViewer.label}
            data-tip-keys={keymap.workspaceViewerModeCinemaViewer.keys.join(
              ", ",
            )}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <CornersIn /> : <CornersOut />}
          </button>
        </>
      }
    />
  );

  return (
    <div
      ref={page}
      className="edit-page"
      data-code={codeOpen}
      data-inspector={inspectorOpen}
      data-head={beside === null ? undefined : "beside"}
      data-level={
        (beside === null &&
          !inspectorOpen &&
          !sourceShown &&
          !fullscreen &&
          zoom === "fit") ||
        undefined
      }
      style={
        beside === null
          ? undefined
          : ({
              "--beside-start": `${beside.start}px`,
              "--beside-end": `${beside.end}px`,
              "--beside-covered": `${beside.covered}px`,
            } as CSSProperties)
      }
    >
      {/* The project's own cell is over the left column; this one is over the inspector. The picture takes the stage's head. */}
      <div ref={setCodeNotice} className="shell-notice shell-code-notice" />
      {noticeSlot && createPortal(<Toast />, noticeSlot)}
      <header className="shell-head" role="banner">
        <div ref={setHeadNotice} className="shell-notice" />
        <div
          ref={headTools}
          className="shell-head-end"
          role="toolbar"
          aria-label="Project"
          onClick={blurPointerButton}
        >
          <InspectorToggle />
          <ExportControl projectId={projectId} projectName={projectName} />
        </div>
      </header>
      <CodePanel projectId={projectId} projectPath={projectPath} />
      <section
        ref={viewer}
        className="edit-viewer"
        aria-label="Viewer"
        onPointerDownCapture={clearBrowserSelection}
      >
        {opened && (
          <Viewer
            key={projectId}
            projectId={projectId}
            composition={composition}
            change={previewChange}
            scriptRevision={scriptRevision}
            zoom={zoom}
            onZoom={setZoom}
            mode={mode}
            fullscreen={fullscreen}
            inset={beside ? beside.start + beside.end : 0}
            notes={notes}
            onOpenNote={onOpenNote}
            onSaveNote={onSaveNote}
            onToggleFullscreen={toggleFullscreen}
          />
        )}
        {opened && !sourceShown && !fullscreen && <EmptyProject />}
        <SourceViewer
          projectId={projectId}
          onToggleFullscreen={toggleFullscreen}
        />
        {fullscreen && (
          <FullscreenControls
            player={player}
            viewerRef={viewer}
            sourceShown={sourceShown}
            onExitFullscreen={toggleFullscreen}
          />
        )}
      </section>
      <Inspector projectId={projectId} projectName={projectName} />
      <Divider
        axis="y"
        grows="back"
        storageKey="cutroom.timelineHeight"
        className="edit-split"
        label="Resize timeline"
        pane={(editor) => {
          const style = getComputedStyle(editor);
          const token = (name: string) =>
            parseFloat(style.getPropertyValue(name));
          return {
            observe: editor,
            limits: () => ({
              min: token("--timeline-height-min"),
              max: Math.max(
                token("--timeline-height-min"),
                editor.clientHeight - token("--viewer-room-min"),
              ),
            }),
            preferred: () => null,
            measure: () => timelinePanel.current?.offsetHeight ?? 0,
            apply: (size) =>
              size === null
                ? editor.style.removeProperty("--edit-timeline-height")
                : editor.style.setProperty(
                    "--edit-timeline-height",
                    `${size}px`,
                  ),
          };
        }}
      />
      {!fullscreen && bar}
      <section
        ref={timelinePanel}
        className="edit-timeline"
        aria-label="Timeline"
        onPointerDownCapture={clearBrowserSelection}
      >
        <CompositionPath projectId={projectId} projectName={projectName} />
        {missingRoot ? (
          <div className="edit-timeline-problem">
            <p role="alert">
              {composition} has no composition to edit. Add{" "}
              <code>data-composition-id</code> to its root element
              {canUndoMissingRoot ? ", or undo the last change." : "."}
            </p>
            <div>
              {canUndoMissingRoot && (
                <button
                  className="secondary-button"
                  onClick={() => step("undo")}
                >
                  Undo
                </button>
              )}
              <button
                className="secondary-button"
                onClick={() => {
                  useWorkspace.setState({ code: true });
                  void openFile(composition);
                }}
              >
                Open source
              </button>
            </div>
          </div>
        ) : (
          <ProjectTimeline
            voiceover={voiceover}
            projectId={projectId}
            tool={mode === "trim" || mode === "blade" ? mode : "pointer"}
            notes={notes}
            onOpenNote={onOpenNote}
            onCopied={(count) =>
              showHudAction(shownPlayer.current, {
                kind: "confirmation",
                text: `Copied ${count} ${count === 1 ? "clip" : "clips"}`,
              })
            }
            zoomSlot={zoomSlot}
          />
        )}
      </section>
      <DiscardRecording session={voiceover} />
    </div>
  );
}
