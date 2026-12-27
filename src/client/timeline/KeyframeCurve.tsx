import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { createPortal } from "react-dom";
import { KEYFRAME_EASES } from "../../shared/timeline/schema";
import type { Clip, KeyframeEase } from "../../shared/timeline/schema";
import {
  EASE_CURVES,
  easeKeyframes,
  keyframeCss,
  shadowFilter,
  valueAt,
} from "../../shared/timeline/keyframes";
import { closeOnOutsidePress } from "../components/menu";
import { moveRadio } from "../components/radioKeys";
import { EASE_ICONS, EASE_NAMES } from "../edit/inspector/SpeedRows";
import { commitKeyframePreview, previewKeyframe } from "../edit/preview";
import { editTimeline } from "../edit/timeline";
import { pickKeyframes } from "./keyframeGroup";
import { keyframeKey } from "./selection";
import type { KeyframeKey } from "./selection";
import "./curve.css";

type Curve = Extract<KeyframeEase, readonly unknown[]>;

/** The graph in pixels: time across, value up, with room for a curve to overshoot. */
const WIDTH = 160;
const UNIT = 64;
const ROOM = 0.6;
const HEIGHT = UNIT * (1 + 2 * ROOM);
/** The popover around it, with its padding and the row of eases. */
const OUTER_WIDTH = WIDTH + 24;
const OUTER_HEIGHT = HEIGHT + 56;
const MARGIN = 8;
const xOf = (time: number) => time * WIDTH;
const yOf = (value: number) => (1 + ROOM - value) * UNIT;

const rounded = (value: number, low: number, high: number) =>
  Number(Math.max(low, Math.min(high, value)).toFixed(2));
const HANDLES = [
  { name: "Start handle", at: 0, from: [0, 0] },
  { name: "End handle", at: 2, from: [1, 1] },
] as const;
const ARROWS: Partial<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowDown: [0, -1],
  ArrowUp: [0, 1],
};

/**
 * The motion from a keyframe to the next: the named eases, and a curve with a handle for each end.
 * It shapes every keyframe in `keys`. The picture follows a handle, and letting go is one undo step.
 */
export function KeyframeCurve({
  projectId,
  clip,
  keys,
  ease,
  anchor,
  playhead,
  onClose,
}: {
  projectId: string;
  clip: Clip;
  keys: ReadonlySet<KeyframeKey>;
  ease: KeyframeEase;
  /** The press it opens over, in window pixels. */
  anchor: { x: number; y: number };
  playhead(): number;
  onClose(): void;
}) {
  const popover = useRef<HTMLDivElement>(null);
  const drag = useRef<{ at: 0 | 2; curve: Curve | null } | null>(null);
  const [drafted, setDrafted] = useState<Curve | null>(null);
  const shown = drafted ?? ease;
  const curve: Curve | null =
    shown === "hold"
      ? null
      : typeof shown === "string"
        ? [...EASE_CURVES[shown]]
        : shown;

  const cancel = () => {
    if (drag.current?.curve) previewKeyframe(clip.id, null);
    drag.current = null;
    setDrafted(null);
  };
  const latestCancel = useRef(cancel);
  latestCancel.current = cancel;
  useEffect(() => {
    if (!popover.current) return;
    const opener = document.activeElement;
    popover.current.showPopover();
    popover.current.focus({ preventScroll: true });
    const stopClosing = closeOnOutsidePress(popover.current, onClose);
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (drag.current) latestCancel.current();
      else onClose();
    };
    document.addEventListener("keydown", escape, true);
    return () => {
      stopClosing();
      document.removeEventListener("keydown", escape, true);
      latestCancel.current();
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);

  const save = (label: string, next: KeyframeEase) =>
    editTimeline(projectId, { name: label }, () =>
      pickKeyframes(clip, keys).map(({ property, frame }) => ({
        type: "setKeyframe",
        clipId: clip.id,
        property,
        frame,
        ease: next,
      })),
    );
  const draft = (next: Curve) => {
    setDrafted(next);
    const frame = playhead() - clip.start;
    if (frame < 0 || frame >= clip.duration) return;
    const eased = easeKeyframes(
      clip,
      (property, at) => keys.has(keyframeKey(property, at)),
      next,
    );
    previewKeyframe(
      clip.id,
      Object.fromEntries(
        pickKeyframes(clip, keys).map(({ property }) =>
          keyframeCss(
            property,
            valueAt(eased, property, frame),
            shadowFilter(clip),
          ),
        ),
      ),
    );
  };
  const move = (event: PointerEvent<SVGSVGElement>) => {
    const held = drag.current;
    if (!held || !curve) return;
    const box = event.currentTarget.getBoundingClientRect();
    const next: Curve = [...curve];
    next[held.at] = rounded((event.clientX - box.left) / WIDTH, 0, 1);
    next[held.at + 1] = rounded(
      1 + ROOM - (event.clientY - box.top) / UNIT,
      -ROOM,
      1 + ROOM,
    );
    held.curve = next;
    draft(next);
  };
  const release = () => {
    const held = drag.current;
    drag.current = null;
    if (!held?.curve) return;
    const { curve: next } = held;
    void commitKeyframePreview(() => save("Shape easing", next)).finally(() =>
      setDrafted((current) => (current === next ? null : current)),
    );
  };
  const nudge = (event: KeyboardEvent, at: 0 | 2) => {
    const arrow = ARROWS[event.key];
    if (!arrow || !curve) return;
    // The playhead steps on the same keys.
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 0.1 : 0.01;
    const next: Curve = [...curve];
    next[at] = rounded(next[at] + arrow[0] * step, 0, 1);
    next[at + 1] = rounded(next[at + 1]! + arrow[1] * step, -1, 2);
    void save("Shape easing", next);
  };

  // Below the press when there is room, which leaves the picture in view.
  const below = anchor.y + 2 * MARGIN;
  const fits = below + OUTER_HEIGHT + MARGIN <= window.innerHeight;
  return createPortal(
    <div
      ref={popover}
      popover="manual"
      className="keyframe-curve"
      role="dialog"
      tabIndex={-1}
      aria-label="Easing"
      style={{
        left: Math.max(
          MARGIN,
          Math.min(
            window.innerWidth - OUTER_WIDTH - MARGIN,
            anchor.x - OUTER_WIDTH / 2,
          ),
        ),
        top: Math.max(
          MARGIN,
          fits ? below : anchor.y - OUTER_HEIGHT - 2 * MARGIN,
        ),
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div
        className="inspector-segments"
        role="radiogroup"
        aria-label="Ease"
        onKeyDown={moveRadio}
      >
        {KEYFRAME_EASES.map((name) => (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={shown === name}
            aria-label={EASE_NAMES[name]}
            data-tip={EASE_NAMES[name]}
            onClick={() =>
              void save(`Set easing to ${EASE_NAMES[name].toLowerCase()}`, name)
            }
          >
            <svg viewBox="0 0 14 14" aria-hidden="true">
              <path d={EASE_ICONS[name]} />
            </svg>
          </button>
        ))}
      </div>
      <svg
        className="keyframe-curve-graph"
        width={WIDTH}
        height={HEIGHT}
        onPointerMove={move}
        onPointerUp={release}
        onPointerCancel={cancel}
        onLostPointerCapture={() => drag.current && cancel()}
      >
        <path
          className="keyframe-curve-frame"
          d={`M0 ${yOf(0)}H${WIDTH}M0 ${yOf(1)}H${WIDTH}`}
        />
        <path
          className="keyframe-curve-line"
          d={
            curve
              ? `M0 ${yOf(0)}C${xOf(curve[0])} ${yOf(curve[1])} ${xOf(curve[2])} ${yOf(curve[3])} ${WIDTH} ${yOf(1)}`
              : `M0 ${yOf(0)}H${WIDTH}V${yOf(1)}`
          }
        />
        {curve &&
          HANDLES.map(({ name, at, from }) => {
            const [x, y] = [xOf(curve[at]), yOf(curve[at + 1]!)];
            return (
              <g key={name}>
                <path
                  className="keyframe-curve-arm"
                  d={`M${xOf(from[0])} ${yOf(from[1])}L${x} ${y}`}
                />
                <circle
                  className="keyframe-curve-handle"
                  role="slider"
                  tabIndex={0}
                  aria-label={name}
                  aria-valuenow={curve[at + 1]}
                  aria-valuetext={`${curve[at]}, ${curve[at + 1]}`}
                  cx={x}
                  cy={y}
                  r={5}
                  onKeyDown={(event) => nudge(event, at)}
                  // A drag leaves the keys to the playhead.
                  onMouseDown={(event) => event.preventDefault()}
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.currentTarget.ownerSVGElement?.setPointerCapture(
                      event.pointerId,
                    );
                    drag.current = { at, curve: null };
                  }}
                />
              </g>
            );
          })}
      </svg>
    </div>,
    document.body,
  );
}
