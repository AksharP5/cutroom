import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent, ReactNode, RefObject } from "react";
import {
  CornersIn,
  DotsThree,
  HourglassSimple,
  LinkSimple,
  Magnet,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
  TextT,
} from "@phosphor-icons/react";
import { useShallow } from "zustand/react/shallow";
import { VoiceoverRecordMark } from "../voiceover/Voiceover";
import type { VoiceoverSession } from "../voiceover/session";
import {
  actionFor,
  blurPointerButton,
  hint,
  keymap,
  runAction,
  useKeymap,
} from "../keymap";
import { MenuButton } from "../components/MenuButton";
import type { MenuItem } from "../components/menu";
import { trackDensities } from "../../shared/timeline/view";
import { selectedSpan } from "../timeline/selection";
import { saveViewSettings, useViewSettings } from "../timeline/viewSettings";
import type { EditorMode } from "../../shared/editor";
import { useWorkspace } from "../workspace";
import { useTimeline } from "./timeline";
import { pictureTools, timelineTools, ToolButtons } from "./ToolButtons";
import {
  formatTimecode,
  quietTimecode,
  parseTimecode,
  readTimecodeDigits,
  timecodeDigits,
} from "../../shared/timeline/timecode";
import { MonitorVolume } from "./MonitorVolume";
import { frameAtScrubPointer, transport } from "./transport";
import { playheadSlider, writePlayheadValue } from "./playheadSlider";
import { ProgrammeRail } from "./ProgrammeRail";
import { LOADING_FRAME } from "./viewerHandoff";
import { TimecodeText } from "../components/TimecodeText";
import type { Transport, TransportState } from "./transport";

/** Writes the frame-driven parts of the bar straight to the DOM on every frame, without React. */
function useFrameText(
  player: Transport,
  write: (state: ReturnType<Transport["use"]["getState"]>) => void,
) {
  const latest = useRef(write);
  latest.current = write;
  useEffect(() => {
    latest.current(player.use.getState());
    return player.use.subscribe((state, previous) => {
      if (
        state.frame !== previous.frame ||
        state.fps !== previous.fps ||
        state.duration !== previous.duration
      )
        latest.current(state);
    });
  }, [player]);
}

/** Marks a clock whose frame is still loading, in space the clock already leaves after it. */
const LoadingMark = () => (
  <HourglassSimple className="clock-loading" weight="bold" aria-hidden />
);

function Timecode({
  player,
  voiceover,
}: {
  player: Transport;
  voiceover?: VoiceoverSession;
}) {
  const quiet = useRef<HTMLSpanElement>(null);
  const head = useRef<HTMLSpanElement>(null);
  const frames = useRef<HTMLSpanElement>(null);
  const [digits, setDigits] = useState<string | null>(null);
  const fps = player.use((state) => state.fps);
  const duration = player.use((state) => state.duration);
  const loadingFrame = player.use((state) => state.loadingFrame);
  const loaded = useTimeline(
    (state) => player !== transport || state.view !== null,
  );
  useFrameText(player, ({ frame, fps }) => {
    const { lead, value } = quietTimecode(formatTimecode(frame, fps));
    // Only a part that changed is written, so playback mostly touches the frames.
    const write = (span: HTMLSpanElement | null, text: string) => {
      if (span && span.textContent !== text) span.textContent = text;
    };
    write(quiet.current, lead);
    write(head.current, value.slice(0, -2));
    write(frames.current, value.slice(-2));
  });

  useKeymap(duration ? { controlGotoTimecode: () => setDigits("") } : {});

  const replaceDigits = (input: HTMLInputElement, next: string) => {
    // Replacing a selection with the same reading won't move the caret by itself.
    input.setSelectionRange(input.value.length, input.value.length);
    setDigits(next.slice(-8));
  };
  const length = formatTimecode(duration, fps);
  const finish = (seek: boolean) => {
    const frame = seek && digits ? parseTimecode(digits, fps) : null;
    setDigits(null);
    if (frame !== null) player.seek(frame);
  };

  return (
    <div className="edit-timecode">
      {/* Stays mounted while typing, so the frame writes always land. */}
      <button
        className="edit-now"
        aria-label="Current time. Click to type a time."
        aria-description={loadingFrame ? LOADING_FRAME : undefined}
        title={
          loadingFrame
            ? `${LOADING_FRAME}. ${hint("controlGotoTimecode", "Type a time")}`
            : hint("controlGotoTimecode", "Type a time")
        }
        hidden={digits !== null}
        disabled={duration === 0}
        data-loading={loadingFrame || undefined}
        onClick={() => setDigits("")}
      >
        <span ref={quiet} className="timecode-quiet" />
        <span ref={head} />
        <span ref={frames} className="edit-now-frames" />
        {loadingFrame && <LoadingMark />}
      </button>
      {digits !== null && (
        <input
          className="edit-now"
          aria-label="Go to time"
          autoFocus
          readOnly
          disabled={duration === 0}
          value={(timecodeDigits(digits).match(/\d\d/g) ?? []).join(":")}
          onBlur={() => finish(false)}
          onPaste={(event) => {
            event.preventDefault();
            const pasted = readTimecodeDigits(
              event.clipboardData.getData("text").trim(),
            );
            if (pasted !== null) replaceDigits(event.currentTarget, pasted);
          }}
          onKeyDown={(event) => {
            const input = event.currentTarget;
            const all =
              input.selectionStart === 0 &&
              input.selectionEnd === input.value.length;
            const current = all ? "" : digits;
            if (/^\d$/.test(event.key))
              replaceDigits(input, current + event.key);
            else if (event.key === "Backspace")
              replaceDigits(input, current.slice(0, -1));
            else if (event.key === "Delete" && all) replaceDigits(input, "");
            else if (event.key === "Enter") finish(true);
            else if (event.key === "Escape") finish(false);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      )}
      <span className="edit-duration">
        {loaded && (
          <>
            {length.startsWith("00:") && (
              <span className="timecode-quiet edit-no-hours">00:</span>
            )}
            <TimecodeText timecode={length.slice(0, -3).replace(/^00:/, "")} />
            {length.slice(-3)}
          </>
        )}
      </span>
      {/* After the clock, so starting a take never moves the timecode. */}
      {voiceover && <VoiceoverRecordMark session={voiceover} />}
    </div>
  );
}

/** The marked range, bracketed at each mark, and the playhead across a size container's width. */
export function ScrubMarks({
  player,
  slider,
}: {
  player: Transport;
  slider?: RefObject<HTMLDivElement | null>;
}) {
  const playhead = useRef<HTMLSpanElement>(null);
  const { duration, range } = player.use(
    useShallow(({ duration, range }) => ({ duration, range })),
  );
  useFrameText(player, ({ frame, fps, duration }) => {
    if (slider?.current) writePlayheadValue(slider.current, frame, fps);
    if (playhead.current)
      playhead.current.style.transform = `translateX(${(frame / Math.max(1, duration)) * 100}cqw)`;
  });
  const share = (frame: number) => `${(frame / Math.max(1, duration)) * 100}%`;
  return (
    <>
      {(range.in !== null || range.out !== null) && (
        <span
          className={`edit-scrub-range${range.in === null ? "" : " in"}${range.out === null ? "" : " out"}`}
          style={{
            left: share(range.in ?? 0),
            right: `calc(100% - ${share(range.out ?? duration)})`,
          }}
        />
      )}
      <span ref={playhead} className="edit-scrub-head" />
    </>
  );
}

/** The source's strip of picture and sound, with its marked range bracketed. */
export function ScrubTrack({
  player,
  onScrubChange,
  children,
}: {
  player: Transport;
  onScrubChange?(scrubbing: boolean): void;
  children?: ReactNode;
}) {
  const slider = useRef<HTMLDivElement>(null);
  const duration = player.use((state) => state.duration);
  const drag = useRef<{ id: number; box: DOMRectReadOnly } | null>(null);
  const onScrubChangeRef = useRef(onScrubChange);
  onScrubChangeRef.current = onScrubChange;
  const scrub = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    const frame = frameAtScrubPointer(event.clientX, active.box, duration);
    if (frame !== player.use.getState().frame) player.scrub(frame);
  };
  const release = (event?: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || (event && drag.current.id !== event.pointerId)) return;
    if (event?.type === "pointerup") scrub(event);
    drag.current = null;
    onScrubChangeRef.current?.(false);
    player.release();
  };
  useLayoutEffect(() => () => release(), [player]);
  return (
    <div
      className="edit-scrub"
      ref={slider}
      {...playheadSlider(duration)}
      onPointerDown={(event) => {
        if (event.button !== 0 || !duration || drag.current) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (!box.width) return;
        drag.current = { id: event.pointerId, box };
        onScrubChangeRef.current?.(true);
        event.currentTarget.setPointerCapture(event.pointerId);
        player.scrub(frameAtScrubPointer(event.clientX, box, duration));
      }}
      onPointerMove={scrub}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
    >
      {children}
      <ScrubMarks player={player} slider={slider} />
    </div>
  );
}

const CANCEL_START = "Cancel start";

/**
 * Play, which turns to a dim Pause from the press while the start waits for an edit to reach the
 * picture, so the press reads as taken and pressing again as taking it back.
 */
function PlayButton({
  player,
  className,
}: {
  player: Transport;
  className: string;
}) {
  const { state, starting } = player.use(
    useShallow(({ state, starting }) => ({ state, starting })),
  );
  const playing = state.kind !== "stopped" && state.kind !== "scrubbing";
  return (
    <button
      className={className}
      aria-label="Play"
      aria-pressed={playing}
      aria-busy={starting || undefined}
      aria-description={starting ? CANCEL_START : undefined}
      data-tip={starting ? CANCEL_START : keymap.controlPlayToggle.label}
      data-tip-keys={keymap.controlPlayToggle.keys.join(", ")}
      onClick={() => player.dispatch({ type: "toggle" })}
    >
      {playing || starting ? <Pause weight="fill" /> : <Play weight="fill" />}
    </button>
  );
}

function LoopButton({
  player,
  className,
}: {
  player: Transport;
  className: string;
}) {
  const loop = player.use((state) => state.loop);
  return (
    <button
      className={className}
      aria-label="Loop"
      aria-pressed={loop}
      data-tip={keymap.controlLoop.label}
      data-tip-keys={keymap.controlLoop.keys.join(", ")}
      onClick={() => player.toggleLoop()}
    >
      <Repeat weight={loop ? "fill" : "regular"} />
    </button>
  );
}

/** What the speed slot reads: nothing at rest or at 1x forward. */
function speedLabel(state: TransportState) {
  if (state.kind !== "shuttle") return "";
  return `${state.dir === "reverse" ? "-" : ""}${state.speed === 0.5 ? "\u00bd" : state.speed}\u00d7`;
}

/**
 * The bar between the viewer and the timeline: the clock over the track heads and the timeline's
 * tools, Play centred under the picture, then the switches that change what an edit does, the
 * timeline's zoom and one menu for everything used less. Loop and the speaker flank the playback buttons.
 */
export function TransportBar({
  player,
  voiceover,
  mode,
  onMode,
  zoomSlot,
  views,
  picture,
}: {
  player: Transport;
  /** Recording belongs to the timeline, so the source's bar has none. */
  voiceover?: VoiceoverSession;
  mode: EditorMode;
  onMode(mode: EditorMode): void;
  /** Receives the place the timeline shows its zoom slider in. */
  zoomSlot(element: HTMLElement | null): void;
  /** Which picture the viewer shows, beside the clock that reads its time. */
  views: ReactNode;
  /** The picture's own controls, beside Play under the picture. */
  picture: ReactNode;
}) {
  // Neither the frame nor the level, so playback and a volume drag do not re-render the bar.
  const { state, range, fps } = player.use(
    useShallow(({ state, range, fps }) => ({ state, range, fps })),
  );
  const [volumeOpen, setVolumeOpen] = useState(false);
  const snapping = useTimeline((state) => state.snapping);
  const linkedSelection = useTimeline((state) => state.linkedSelection);
  const loaded = useTimeline((state) => state.view !== null);
  const armedPicture = pictureTools.find((tool) => tool.mode === mode);
  // The timeline's marks are on its ruler; a source's have no other place on screen.
  const marks =
    player !== transport && (range.in !== null || range.out !== null);
  const tools = armedPicture ? [...timelineTools, armedPicture] : timelineTools;
  const toolsRef = useRef<HTMLDivElement>(null);
  const addTitleRef = useRef<HTMLButtonElement>(null);
  const switchesRef = useRef<HTMLDivElement>(null);
  const pictureRef = useRef<HTMLDivElement>(null);
  const more = (): MenuItem[] => {
    const { audioScrubbing, mixer } = useWorkspace.getState();
    const { view, selection } = useTimeline.getState();
    // A narrow bar folds its tools and switches away; here they stay in reach.
    const folded = (element: HTMLElement | null) =>
      element !== null && element.offsetParent === null;
    const narrow: MenuItem[] = [
      ...(folded(toolsRef.current)
        ? tools.map((tool): MenuItem => ({
            action: tool.action,
            radio: true,
            checked: mode === tool.mode,
          }))
        : []),
      ...(folded(addTitleRef.current)
        ? [{ action: "cutroomAddTitle" } as const]
        : []),
      ...(folded(
        pictureRef.current?.querySelector<HTMLElement>(
          '[aria-label="Fullscreen"]',
        ) ?? null,
      )
        ? [{ action: "workspaceViewerModeCinemaViewer" } as const]
        : []),
      ...(folded(switchesRef.current)
        ? [
            { action: "editSnapping", checked: snapping } as const,
            {
              action: "editLinkedSelection",
              checked: linkedSelection,
            } as const,
          ]
        : []),
    ];
    const { density, heights } = useViewSettings.getState();
    const sized = Object.keys(heights).length > 0;
    return [
      ...narrow,
      ...(narrow.length ? ["separator" as const] : []),
      { action: "controlClipPrev" },
      { action: "controlClipNext" },
      "separator",
      {
        label: keymap.controlLoop.label,
        keys: keymap.controlLoop.keys[0],
        checked: player.use.getState().loop,
        run: () => player.toggleLoop(),
      },
      {
        label: keymap.cutroomToggleMute.label,
        keys: keymap.cutroomToggleMute.keys[0],
        checked: player.use.getState().muted,
        run: () => player.toggleMute(),
      },
      {
        label: keymap.editScrubAudio.label,
        keys: keymap.editScrubAudio.keys[0],
        checked: audioScrubbing,
        run: () => useWorkspace.setState({ audioScrubbing: !audioScrubbing }),
      },
      "separator",
      {
        label: "Fit timeline",
        keys: keymap.viewZoomSubZoomToFit.keys[0],
        run: () => runAction("viewZoomSubZoomToFit"),
      },
      {
        action: "cutroomZoomToSelection",
        disabled: !view || !selectedSpan(view.timeline, selection),
      },
      ...trackDensities.map((value): MenuItem => ({
        label: `${value[0]!.toUpperCase()}${value.slice(1)} tracks`,
        radio: true,
        checked: !sized && density === value,
        run: () =>
          saveViewSettings({
            ...useViewSettings.getState(),
            density: value,
            heights: {},
          }),
      })),
      "separator",
      {
        label: "Mixer",
        keys: keymap.workspacePrimaryWorkspaceAudio.keys[0],
        checked: mixer,
        run: () => useWorkspace.setState({ mixer: !mixer }),
      },
    ];
  };
  return (
    <div
      className="shell-bar"
      role="toolbar"
      aria-label="Transport"
      onClick={blurPointerButton}
    >
      <div className="shell-bar-start">
        <div className="shell-readout">
          <Timecode player={player} voiceover={voiceover} />
          {views}
        </div>
        <LoopButton player={player} className="edit-icon shell-loop" />
      </div>
      <div className="shell-transport">
        <button
          className="edit-icon"
          aria-label={keymap.controlClipPrev.label}
          data-tip={keymap.controlClipPrev.label}
          data-tip-keys={keymap.controlClipPrev.keys.join(", ")}
          onClick={() => runAction("controlClipPrev")}
        >
          <SkipBack weight="fill" />
        </button>
        <div className="shell-play-slot">
          <PlayButton player={player} className="edit-icon shell-play" />
          <span className="edit-shuttle" aria-label="Playback speed">
            {speedLabel(state)}
          </span>
        </div>
        <button
          className="edit-icon"
          aria-label={keymap.controlClipNext.label}
          data-tip={keymap.controlClipNext.label}
          data-tip-keys={keymap.controlClipNext.keys.join(", ")}
          onClick={() => runAction("controlClipNext")}
        >
          <SkipForward weight="fill" />
        </button>
      </div>
      <div className="shell-bar-end" data-marks={marks || undefined}>
        <MonitorVolume
          player={player}
          className="edit-icon"
          open={volumeOpen}
          onOpen={setVolumeOpen}
        />
        <div
          ref={pictureRef}
          className="shell-picture"
          role="group"
          aria-label="Picture"
        >
          {picture}
        </div>
        {marks && (
          <span className="edit-range">
            {range.in !== null && (
              <>
                <span className="edit-range-label">In</span>{" "}
                <TimecodeText timecode={formatTimecode(range.in, fps)} />
              </>
            )}
            {range.out !== null && (
              <>
                {" "}
                <span className="edit-range-label">Out</span>{" "}
                <TimecodeText timecode={formatTimecode(range.out - 1, fps)} />
              </>
            )}
          </span>
        )}
        <div ref={toolsRef} className="shell-tools">
          <ToolButtons
            tools={tools}
            mode={mode}
            // The armed picture tool's own press puts it down and goes back to Select.
            onMode={(next) =>
              onMode(next === armedPicture?.mode ? "select" : next)
            }
          />
          <button
            ref={addTitleRef}
            className="edit-icon shell-add-title"
            aria-label={keymap.cutroomAddTitle.label}
            data-tip={keymap.cutroomAddTitle.label}
            data-tip-keys={keymap.cutroomAddTitle.keys.join(", ")}
            onClick={() => runAction("cutroomAddTitle")}
          >
            <TextT weight="bold" />
          </button>
        </div>
        <div ref={switchesRef} className="shell-switches">
          <button
            className="edit-icon shell-switch"
            aria-label="Snapping"
            aria-pressed={snapping}
            data-tip={keymap.editSnapping.label}
            data-tip-keys={keymap.editSnapping.keys.join(", ")}
            onClick={() => useTimeline.setState({ snapping: !snapping })}
          >
            <Magnet weight="fill" />
          </button>
          <button
            className="edit-icon shell-switch"
            aria-label="Linked selection"
            aria-pressed={linkedSelection}
            data-tip={keymap.editLinkedSelection.label}
            data-tip-keys={keymap.editLinkedSelection.keys.join(", ")}
            onClick={() => runAction("editLinkedSelection")}
          >
            <LinkSimple />
          </button>
        </div>
        <span ref={zoomSlot} className="shell-zoom">
          {!loaded && <span className="tl-zoom" aria-hidden="true" />}
        </span>
        <MenuButton
          className="edit-icon"
          label="More"
          name="More"
          tip="Playback, track heights and the mixer"
          end
          items={more}
        >
          <DotsThree weight="bold" />
        </MenuButton>
      </div>
    </div>
  );
}

const FULLSCREEN_HIDE_MS = 2000;
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);
const RANGE_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/**
 * Fullscreen player controls overlaid on `--stage-fade` at the bottom of the viewer.
 * Reveals on pointer movement, hides after 2 s idle or immediately on any key press,
 * and animates opacity only with zero layout reads in pointermove or playback.
 */
export function FullscreenControls({
  player,
  viewerRef,
  sourceShown,
  onExitFullscreen,
}: {
  player: Transport;
  viewerRef: RefObject<HTMLElement | null>;
  sourceShown: boolean;
  onExitFullscreen(): void;
}) {
  const { fps, duration, loadingFrame } = player.use(
    useShallow(({ fps, duration, loadingFrame }) => ({
      fps,
      duration,
      loadingFrame,
    })),
  );

  const rootRef = useRef<HTMLDivElement>(null);
  const quietRef = useRef<HTMLSpanElement>(null);
  const valueRef = useRef<HTMLSpanElement>(null);
  const hoverBarRef = useRef(false);
  const focusInBarRef = useRef(false);
  const scrubbingRef = useRef(false);
  const volumeOpenRef = useRef(false);
  const hideTimerRef = useRef<number | undefined>(undefined);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [stageWidth, setStageWidth] = useState(() => window.innerWidth);

  volumeOpenRef.current = volumeOpen;

  useFrameText(player, ({ frame, fps }) => {
    const { lead, value } = quietTimecode(formatTimecode(frame, fps));
    if (quietRef.current && quietRef.current.textContent !== lead)
      quietRef.current.textContent = lead;
    if (valueRef.current && valueRef.current.textContent !== value)
      valueRef.current.textContent = value;
  });

  useLayoutEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const update = () => {
      const next = Math.round(viewer.clientWidth);
      setStageWidth((prev) => (prev === next ? prev : next));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewer);
    return () => observer.disconnect();
  }, [viewerRef]);

  const setVisible = (next: boolean) => {
    rootRef.current?.toggleAttribute("data-visible", next);
    viewerRef.current?.toggleAttribute("data-fs-idle", !next);
    if (!next && volumeOpenRef.current) setVolumeOpen(false);
  };

  const clearTimer = () => {
    if (hideTimerRef.current !== undefined) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = undefined;
    }
  };

  const scheduleHide = () => {
    clearTimer();
    if (
      hoverBarRef.current ||
      focusInBarRef.current ||
      scrubbingRef.current ||
      volumeOpenRef.current
    )
      return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = undefined;
      setVisible(false);
    }, FULLSCREEN_HIDE_MS);
  };

  const reveal = () => {
    setVisible(true);
    scheduleHide();
  };

  const hideNow = () => {
    clearTimer();
    if (
      document.activeElement instanceof HTMLElement &&
      rootRef.current?.contains(document.activeElement)
    ) {
      focusInBarRef.current = false;
      document.activeElement.blur();
    }
    setVisible(false);
  };

  const handleScrubChange = (scrubbing: boolean) => {
    scrubbingRef.current = scrubbing;
    if (scrubbing) clearTimer();
    else scheduleHide();
  };

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    // Start idle so entering fullscreen shows the picture alone on black.
    viewer.setAttribute("data-fs-idle", "");
    const onPointerMove = (event: globalThis.PointerEvent) => {
      const last = lastPointerRef.current;
      if (last && last.x === event.clientX && last.y === event.clientY) return;
      lastPointerRef.current = { x: event.clientX, y: event.clientY };
      reveal();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (MODIFIER_KEYS.has(event.key) || event.key === "Tab") return;
      const inControls =
        event.target instanceof Node &&
        !!rootRef.current?.contains(event.target);
      if (inControls) {
        if (
          event.target instanceof Element &&
          event.target.matches('input[type="range"], [role="slider"]') &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          RANGE_KEYS.has(event.key)
        )
          return;
        if (
          event.target instanceof HTMLButtonElement &&
          (event.key === "Enter" || event.key === " ")
        )
          return;
        if (event.key === "Escape" && volumeOpenRef.current) return;
      }
      const action = actionFor(event);
      if (!action) return;
      const area = keymap[action].area;
      if (area !== "Playback" && area !== "Playhead") return;
      hideNow();
    };
    viewer.addEventListener("pointermove", onPointerMove);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearTimer();
      viewer.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("keydown", onKeyDown, true);
      viewer.removeAttribute("data-fs-idle");
    };
  }, [viewerRef]);

  return (
    <div ref={rootRef} className="fs-controls">
      <div
        className="fs-bar"
        role="toolbar"
        aria-label="Fullscreen controls"
        onClick={blurPointerButton}
        onDoubleClick={(event) => event.stopPropagation()}
        onPointerEnter={() => {
          hoverBarRef.current = true;
          clearTimer();
        }}
        onPointerLeave={() => {
          hoverBarRef.current = false;
          scheduleHide();
        }}
        onFocus={() => {
          focusInBarRef.current = true;
          setVisible(true);
          clearTimer();
        }}
        onBlur={(event) => {
          if (
            !event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            focusInBarRef.current = false;
            scheduleHide();
          }
        }}
      >
        <PlayButton player={player} className="fs-btn fs-play" />
        <MonitorVolume
          player={player}
          className="fs-btn"
          open={volumeOpen}
          onOpen={(next) => {
            volumeOpenRef.current = next;
            setVolumeOpen(next);
            if (next) clearTimer();
            else scheduleHide();
          }}
        />
        <span
          className="fs-time"
          aria-label="Current time"
          aria-description={loadingFrame ? LOADING_FRAME : undefined}
          title={loadingFrame ? LOADING_FRAME : undefined}
          data-loading={loadingFrame || undefined}
        >
          <span ref={quietRef} className="timecode-quiet" />
          <span ref={valueRef} />
          {loadingFrame && <LoadingMark />}
        </span>
        <div className="fs-rail">
          {sourceShown ? (
            <ScrubTrack player={player} onScrubChange={handleScrubChange} />
          ) : (
            <ProgrammeRail
              inline
              stageWidth={stageWidth}
              onScrubChange={handleScrubChange}
            />
          )}
        </div>
        <span className="fs-duration" aria-label="Duration">
          <TimecodeText timecode={formatTimecode(duration, fps)} />
        </span>
        <LoopButton player={player} className="fs-btn" />
        <button
          className="fs-btn"
          aria-label="Exit fullscreen"
          data-tip={keymap.workspaceViewerModeCinemaViewer.label}
          data-tip-keys={keymap.workspaceViewerModeCinemaViewer.keys.join(", ")}
          onClick={onExitFullscreen}
        >
          <CornersIn />
        </button>
      </div>
    </div>
  );
}
