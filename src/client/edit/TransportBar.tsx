import { useEffect, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import {
  LinkSimple,
  Magnet,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
  SpeakerHigh,
  SpeakerSlash,
  Waveform,
} from "@phosphor-icons/react";
import { useShallow } from "zustand/react/shallow";
import { VoiceoverRecordMark } from "../voiceover/Voiceover";
import type { VoiceoverSession } from "../voiceover/session";
import { blurPointerButton, hint, runAction } from "../keymap";
import type { EditorMode } from "../../shared/editor";
import { useWorkspace } from "../workspace";
import { useTimeline } from "./timeline";
import { timelineTools, ToolButtons } from "./ToolButtons";
import {
  formatTimecode,
  quietTimecode,
  parseTimecode,
  timecodeDigits,
} from "../../shared/timeline/timecode";
import { frameAtScrubPointer, transport } from "./transport";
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
        title="Type a time"
        hidden={digits !== null}
        disabled={duration === 0}
        onClick={() => setDigits("")}
      >
        <span ref={quiet} className="timecode-quiet" />
        <span ref={head} />
        <span ref={frames} className="edit-now-frames" />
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
          onKeyDown={(event) => {
            if (/^\d$/.test(event.key)) setDigits(digits + event.key);
            else if (event.key === "Backspace") setDigits(digits.slice(0, -1));
            else if (event.key === "Enter") finish(true);
            else if (event.key === "Escape") finish(false);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      )}
      <span className="edit-duration">
        <TimecodeText timecode={formatTimecode(duration, fps)} />
      </span>
      {/* After the clock, so starting a take never moves the timecode. */}
      {voiceover && <VoiceoverRecordMark session={voiceover} />}
    </div>
  );
}

/** The marked range, bracketed at each mark, and the playhead across a size container's width. */
export function ScrubMarks({ player }: { player: Transport }) {
  const playhead = useRef<HTMLSpanElement>(null);
  const { duration, range } = player.use(
    useShallow(({ duration, range }) => ({ duration, range })),
  );
  useFrameText(player, ({ frame, duration }) => {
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
  children,
}: {
  player: Transport;
  children?: ReactNode;
}) {
  const duration = player.use((state) => state.duration);
  const bounds = useRef<DOMRectReadOnly | null>(null);
  const scrub = (event: PointerEvent<HTMLDivElement>) => {
    if (bounds.current)
      player.scrub(
        frameAtScrubPointer(event.clientX, bounds.current, duration),
      );
  };
  const release = () => {
    if (!bounds.current) return;
    bounds.current = null;
    player.release();
  };
  return (
    <div
      className="edit-scrub"
      role="slider"
      aria-label="Playhead"
      aria-valuemin={0}
      aria-valuemax={duration}
      onPointerDown={(event) => {
        if (event.button !== 0 || !duration || bounds.current) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (!box.width) return;
        bounds.current = box;
        event.currentTarget.setPointerCapture(event.pointerId);
        scrub(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          scrub(event);
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
    >
      {children}
      <ScrubMarks player={player} />
    </div>
  );
}

/** What the speed slot reads: nothing at rest or at 1x forward. */
function speedLabel(state: TransportState) {
  if (state.kind !== "shuttle") return "";
  return `${state.dir === "reverse" ? "-" : ""}${state.speed === 0.5 ? "\u00bd" : state.speed}\u00d7`;
}

/**
 * The bar between the viewer and the timeline: the clock over the track heads, the timeline's
 * tools, the transport centred under the picture, then the switches that change what an edit or
 * playback does. Everything in it acts on the timeline or the playhead.
 */
export function TransportBar({
  player,
  voiceover,
  fullscreen,
  mode,
  onMode,
}: {
  player: Transport;
  /** Recording belongs to the timeline, so the source's bar has none. */
  voiceover?: VoiceoverSession;
  fullscreen: boolean;
  mode: EditorMode;
  onMode(mode: EditorMode): void;
}) {
  // Everything but the frame, so playback does not re-render the bar.
  const { state, range, fps, loop, muted } = player.use(
    useShallow(({ frame: _, ...rest }) => rest),
  );
  const snapping = useTimeline((state) => state.snapping);
  const linkedSelection = useTimeline((state) => state.linkedSelection);
  const audioScrubbing = useWorkspace((state) => state.audioScrubbing);
  const inspector = useWorkspace((state) => state.inspector);
  const playing = state.kind !== "stopped" && state.kind !== "scrubbing";
  // The timeline's marks are on its ruler; a source's have no other place on screen.
  const marks =
    player !== transport && (range.in !== null || range.out !== null);
  return (
    <>
      <div
        className="shell-bar"
        role="toolbar"
        aria-label="Transport"
        data-inspector={inspector}
        onClick={blurPointerButton}
      >
        <div className="shell-bar-start">
          <Timecode player={player} voiceover={voiceover} />
          <ToolButtons tools={timelineTools} mode={mode} onMode={onMode} />
        </div>
        <div className="shell-transport">
          <button
            className="edit-icon shell-transport-side"
            aria-label="Previous edit"
            title={hint("controlClipPrev")}
            onClick={() => runAction("controlClipPrev")}
          >
            <SkipBack weight="fill" />
          </button>
          <button
            className="edit-icon"
            aria-label="Play"
            aria-pressed={playing}
            title={hint("controlPlayToggle")}
            onClick={() => player.dispatch({ type: "toggle" })}
          >
            {playing ? <Pause weight="fill" /> : <Play weight="fill" />}
          </button>
          <button
            className="edit-icon shell-transport-side"
            aria-label="Next edit"
            title={hint("controlClipNext")}
            onClick={() => runAction("controlClipNext")}
          >
            <SkipForward weight="fill" />
          </button>
          <span className="edit-shuttle" aria-label="Playback speed">
            {speedLabel(state)}
          </span>
        </div>
        <div className="shell-bar-end">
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
          <button
            className="edit-icon"
            aria-label="Snapping"
            aria-pressed={snapping}
            title={hint("editSnapping")}
            onClick={() => useTimeline.setState({ snapping: !snapping })}
          >
            <Magnet weight={snapping ? "fill" : "regular"} />
          </button>
          <button
            className="edit-icon shell-switch"
            aria-label="Linked selection"
            aria-pressed={linkedSelection}
            title={hint("editLinkedSelection")}
            onClick={() => runAction("editLinkedSelection")}
          >
            <LinkSimple />
          </button>
          <button
            className="edit-icon shell-switch"
            aria-label="Audio scrubbing"
            aria-pressed={audioScrubbing}
            title={hint("editScrubAudio")}
            onClick={() =>
              useWorkspace.setState({ audioScrubbing: !audioScrubbing })
            }
          >
            <Waveform />
          </button>
          <span className="edit-separator" />
          <button
            className="edit-icon"
            aria-label="Loop"
            aria-pressed={loop}
            title={hint("controlLoop")}
            onClick={() => player.toggleLoop()}
          >
            <Repeat weight={loop ? "fill" : "regular"} />
          </button>
          <button
            className="edit-icon"
            aria-label="Mute"
            aria-pressed={muted}
            title="Mute"
            onClick={() => player.toggleMute()}
          >
            {muted ? <SpeakerSlash /> : <SpeakerHigh weight="fill" />}
          </button>
        </div>
      </div>
    </>
  );
}
