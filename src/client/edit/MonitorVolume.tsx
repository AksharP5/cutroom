import { useRef } from "react";
import { SpeakerHigh, SpeakerLow, SpeakerSlash } from "@phosphor-icons/react";
import { useShallow } from "zustand/react/shallow";
import { keymap } from "../keymap";
import type { Transport } from "./transport";
import "./monitorLevel";
import "./monitor-volume.css";

/** One notch of a wheel, and the least a trackpad's finer events move it. */
const WHEEL_STEP = 0.05;
const TRACKPAD_STEP = 0.01;

/**
 * How loud you listen: a speaker that mutes, and its level. The level sits beside the speaker
 * where there is room, and otherwise opens over it while the pointer or the keys are here.
 */
export function MonitorVolume({
  player,
  className,
  open,
  onOpen,
}: {
  player: Transport;
  className: string;
  open: boolean;
  onOpen(open: boolean): void;
}) {
  const level = player.use(
    useShallow(({ volume, muted }) => (muted ? 0 : volume)),
  );
  const percent = Math.round(level * 100);
  const speaker = useRef<HTMLButtonElement>(null);
  const hovered = useRef(false);
  const focused = useRef(false);
  const label = percent === 0 ? "Unmute" : "Mute";
  const Speaker =
    percent === 0 ? SpeakerSlash : percent < 50 ? SpeakerLow : SpeakerHigh;
  return (
    <div
      className="monitor-volume"
      data-open={open || undefined}
      onMouseEnter={() => {
        hovered.current = true;
        onOpen(true);
      }}
      onMouseLeave={() => {
        hovered.current = false;
        if (!focused.current) onOpen(false);
      }}
      onFocus={({ currentTarget, relatedTarget }) => {
        focused.current = true;
        if (!currentTarget.contains(relatedTarget)) onOpen(true);
      }}
      onBlur={({ currentTarget, relatedTarget }) => {
        if (currentTarget.contains(relatedTarget)) return;
        focused.current = false;
        if (!hovered.current) onOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        onOpen(false);
        speaker.current?.focus();
      }}
      onWheel={({ deltaY }) => {
        if (!deltaY) return;
        const step = Math.min(
          WHEEL_STEP,
          Math.max(TRACKPAD_STEP, Math.abs(deltaY) / 2000),
        );
        player.setVolume(level - Math.sign(deltaY) * step);
      }}
    >
      <button
        ref={speaker}
        className={className}
        aria-label={label}
        aria-pressed={percent === 0}
        data-tip={label}
        data-tip-keys={keymap.cutroomToggleMute.keys.join(", ")}
        onClick={() => player.toggleMute()}
      >
        <Speaker weight="fill" />
      </button>
      <div className="monitor-level" role="group" aria-label="Volume">
        <input
          type="range"
          min={0}
          max={100}
          value={percent}
          style={{ "--level": level }}
          aria-label="Monitor volume"
          aria-valuetext={`${percent}%`}
          onChange={(event) =>
            player.setVolume(Number(event.target.value) / 100)
          }
          // A drag gives the keys back, so the arrows and Space keep driving the playhead.
          onPointerUp={(event) => event.currentTarget.blur()}
        />
        <span className="monitor-level-readout">{percent}%</span>
      </div>
    </div>
  );
}
