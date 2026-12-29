import { memo, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { KEYFRAME_PROPERTIES } from "../../shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  Fps,
  KeyframeProperty,
} from "../../shared/timeline/schema";
import { tracksOf } from "../../shared/timeline/keyframes";
import { formatTimecode } from "../../shared/timeline/timecode";
import { openContextMenu } from "../components/ContextMenu";
import { selectKeyframes, shiftKeyframesBy } from "../edit/keyframeKeys";
import { useTimeline } from "../edit/timeline";
import { KeyframeCurve } from "./KeyframeCurve";
import { DRAG_PX, EASES } from "./KeyframeMarks";
import {
  keyframeShift,
  keysOf,
  pickKeyframes,
  removeKeyframes,
} from "./keyframeGroup";
import { spanBox } from "./math";
import type { FrameRange } from "./math";
import { keyframeKey } from "./selection";
import type { KeyframeKey } from "./selection";

/** One property's row, in pixels. */
export const KEYFRAME_ROW = 22;
/** How close a dragged keyframe comes to the playhead or another keyframe before it snaps there. */
const SNAP_PX = 6;
const NO_KEYS: ReadonlySet<KeyframeKey> = new Set();

const NAMES = {
  position: "Position",
  scale: "Scale",
  rotation: "Rotation",
  crop: "Crop",
  opacity: "Opacity",
} satisfies Record<KeyframeProperty, string>;

export const animatedProperties = (clip: Clip) =>
  KEYFRAME_PROPERTIES.filter((property) => tracksOf(clip)[property]);

/** The open clip's property names, in the track heads. A press selects the row's keyframes. */
export function KeyframeRowNames({ clip, top }: { clip: Clip; top: number }) {
  return (
    <div className="tl-keyframe-names" data-under style={{ top }}>
      {animatedProperties(clip).map((property) => (
        <button
          key={property}
          type="button"
          style={{ height: KEYFRAME_ROW }}
          onClick={() => selectKeyframes(clip.id, keysOf(clip, property))}
        >
          {NAMES[property]}
        </button>
      ))}
    </div>
  );
}

/**
 * The open clip's keyframes, a row for each property it animates, under its lane. A press selects a
 * keyframe and seeks to it, Shift or Ctrl adds to the selection, and a drag from empty space selects
 * what it crosses. Dragging a selected keyframe retimes the selection as one undo step; Esc puts it
 * back.
 */
export const KeyframeRows = memo(function KeyframeRows({
  projectId,
  clip,
  top,
  fps,
  locked,
  frames,
  keys,
  snapping,
  playhead,
  onSeek,
  onEdit,
  onGesture,
}: {
  projectId: string;
  clip: Clip;
  top: number;
  fps: Fps;
  locked: boolean;
  /** The mounted stretch of the timeline. */
  frames: FrameRange;
  keys: ReadonlySet<KeyframeKey> | undefined;
  snapping: boolean;
  playhead(): number;
  onSeek(frame: number): void;
  onEdit(label: string, commands: CommandInput[]): void;
  onGesture(active: boolean): void;
}) {
  const press = useRef<{
    x: number;
    y: number;
    box: DOMRect;
    key: { property: KeyframeProperty; frame: number } | null;
    /** The keyframe whose line to the next was pressed. */
    line: KeyframeKey | null;
    /** The keyframes a drag moves, or a marquee adds to. */
    keys: ReadonlySet<KeyframeKey>;
    adding: boolean;
    moved: boolean;
    shift: number;
    release(): void;
  } | null>(null);
  const [shift, setShift] = useState(0);
  const [marquee, setMarquee] = useState<Record<
    "left" | "top" | "width" | "height",
    number
  > | null>(null);
  const [curve, setCurve] = useState<{
    key: KeyframeKey;
    x: number;
    y: number;
  } | null>(null);
  const properties = animatedProperties(clip);
  const selected = keys ?? NO_KEYS;
  const curved = curve && pickKeyframes(clip, new Set([curve.key]))[0];

  const end = (commit: boolean) => {
    const held = press.current;
    if (!held) return;
    press.current = null;
    held.release();
    setShift(0);
    setMarquee(null);
    if (held.moved) {
      onGesture(false);
      if (held.key && commit)
        shiftKeyframesBy(projectId, clip, held.keys, held.shift);
      return;
    }
    if (!commit) return;
    if (held.line && !held.adding) {
      if (!selected.has(held.line)) selectKeyframes(clip.id, [held.line]);
      return setCurve({ key: held.line, x: held.x, y: held.y });
    }
    if (!held.key) return selectKeyframes(clip.id, held.keys);
    const key = keyframeKey(held.key.property, held.key.frame);
    if (!held.adding) {
      selectKeyframes(clip.id, [key]);
      onSeek(clip.start + held.key.frame);
      return;
    }
    const next = new Set(selected);
    if (!next.delete(key)) next.add(key);
    selectKeyframes(clip.id, next);
  };
  const start = (event: PointerEvent<HTMLElement>) => {
    // The lanes would start a marquee over clips.
    event.stopPropagation();
    if (event.button !== 0 || press.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const key = keyAt(event.target);
    const line = keyAt(event.target, "rowLine");
    const adding = event.shiftKey || event.ctrlKey || event.metaKey;
    const name = key && keyframeKey(key.property, key.frame);
    const escape = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      end(false);
    };
    document.addEventListener("keydown", escape, true);
    press.current = {
      x: event.clientX,
      y: event.clientY,
      box: event.currentTarget.getBoundingClientRect(),
      key,
      line: line && keyframeKey(line.property, line.frame),
      keys: name
        ? selected.has(name)
          ? selected
          : new Set([...(adding ? selected : []), name])
        : adding
          ? selected
          : NO_KEYS,
      adding,
      moved: false,
      shift: 0,
      release: () => document.removeEventListener("keydown", escape, true),
    };
  };
  const move = (event: PointerEvent<HTMLElement>) => {
    const held = press.current;
    if (!held) return;
    const across = event.clientX - held.x;
    if (
      !held.moved &&
      Math.hypot(across, held.key ? 0 : event.clientY - held.y) < DRAG_PX
    )
      return;
    const { box } = held;
    const ppf = box.width / clip.duration;
    if (!held.moved) {
      held.moved = true;
      onGesture(true);
      if (held.key) selectKeyframes(clip.id, held.keys);
    }
    if (held.key) {
      const at = held.key.frame + across / ppf;
      const near = snapping
        ? [
            playhead() - clip.start,
            ...properties
              .flatMap((property) =>
                (tracksOf(clip)[property] ?? []).map(({ frame }) => ({
                  frame,
                  key: keyframeKey(property, frame),
                })),
              )
              .filter(({ key }) => !held.keys.has(key))
              .map(({ frame }) => frame),
          ].reduce(
            (best, frame) =>
              Math.abs(frame - at) < Math.abs(best - at) ? frame : best,
            Infinity,
          )
        : Infinity;
      const to = Math.abs(near - at) * ppf <= SNAP_PX ? near : Math.round(at);
      held.shift = keyframeShift(clip, held.keys, to - held.key.frame);
      setShift(held.shift);
      return;
    }
    const x = [held.x, event.clientX].map((value) =>
      Math.max(0, Math.min(box.width, value - box.left)),
    );
    const y = [held.y, event.clientY].map((value) =>
      Math.max(0, Math.min(box.height, value - box.top)),
    );
    const [left, right] = [Math.min(...x), Math.max(...x)];
    const [upper, lower] = [Math.min(...y), Math.max(...y)];
    setMarquee({
      left,
      top: upper,
      width: right - left,
      height: lower - upper,
    });
    selectKeyframes(clip.id, [
      ...held.keys,
      ...properties
        .filter(
          (_, row) =>
            row * KEYFRAME_ROW < lower && (row + 1) * KEYFRAME_ROW > upper,
        )
        .flatMap((property) =>
          (tracksOf(clip)[property] ?? [])
            .filter(
              ({ frame }) =>
                frame >= 0 &&
                frame < clip.duration &&
                frame * ppf >= left &&
                frame * ppf <= right,
            )
            .map(({ frame }) => keyframeKey(property, frame)),
        ),
    ]);
  };

  return (
    <div
      className={`tl-keyframe-rows${locked ? " locked" : ""}`}
      data-under
      data-keyframe-rows={clip.id}
      style={{
        ...spanBox(clip.start, clip.duration),
        top,
        height: properties.length * KEYFRAME_ROW,
      }}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onLostPointerCapture={() => end(false)}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.stopPropagation();
        event.preventDefault();
        const key = keyAt(event.target);
        if (!key) return;
        const name = keyframeKey(key.property, key.frame);
        const picked = selected.has(name) ? selected : new Set([name]);
        selectKeyframes(clip.id, picked);
        const keyframes = pickKeyframes(clip, picked);
        const eases = new Set(keyframes.map(({ ease }) => ease));
        openContextMenu(
          event,
          "Keyframe",
          [
            ...EASES.map(([ease, label]) => ({
              label,
              checked: eases.size === 1 && eases.has(ease),
              radio: true,
              run: () =>
                onEdit(
                  `Set keyframe to ${label.toLowerCase()}`,
                  keyframes.map(({ property, frame }) => ({
                    type: "setKeyframe",
                    clipId: clip.id,
                    property,
                    frame,
                    ease,
                  })),
                ),
            })),
            {
              label: "Edit curve",
              run: () =>
                setCurve({ key: name, x: event.clientX, y: event.clientY }),
            },
            "separator" as const,
            {
              label: picked.size === 1 ? "Delete keyframe" : "Delete keyframes",
              run: () =>
                onEdit(
                  picked.size === 1
                    ? "Delete keyframe"
                    : `Delete ${picked.size} keyframes`,
                  removeKeyframes(clip.id, keyframes),
                ),
            },
          ],
          event.currentTarget,
        );
      }}
    >
      {properties.map((property) => {
        const points = (tracksOf(clip)[property] ?? [])
          .map(({ frame, ease }) => {
            const on = selected.has(keyframeKey(property, frame));
            return { frame, ease, on, at: on ? frame + shift : frame };
          })
          .toSorted((a, b) => a.at - b.at);
        const place = (frame: number) => `${(frame / clip.duration) * 100}%`;
        return (
          <div
            key={property}
            className="tl-keyframe-row"
            style={{ height: KEYFRAME_ROW }}
          >
            {points.slice(1).map(({ at }, index) => {
              const from = points[index]!;
              const left = Math.max(0, from.at);
              const right = Math.min(clip.duration, at);
              return (
                right > left &&
                clip.start + right > frames.from &&
                clip.start + left < frames.to && (
                  <i
                    key={from.frame}
                    className="tl-keyframe-span"
                    data-row-line={keyframeKey(property, from.frame)}
                    title="Edit easing"
                    data-ease={from.ease}
                    style={{ left: place(left), width: place(right - left) }}
                  />
                )
              );
            })}
            {points.map(
              ({ frame, at, ease, on }) =>
                at >= 0 &&
                at < clip.duration &&
                clip.start + at >= frames.from &&
                clip.start + at <= frames.to && (
                  <i
                    key={frame}
                    className={`tl-keyframe${on ? " selected" : ""}`}
                    data-row-keyframe={keyframeKey(property, frame)}
                    data-ease={ease}
                    title={`${NAMES[property]} at ${formatTimecode(clip.start + at, fps)}`}
                    style={{ left: place(at) }}
                  />
                ),
            )}
          </div>
        );
      })}
      {marquee && <i className="tl-marquee" style={marquee} />}
      {curve && curved && (
        <KeyframeCurve
          key={`${curve.key}:${curve.x}:${curve.y}`}
          projectId={projectId}
          clip={clip}
          keys={selected.has(curve.key) ? selected : new Set([curve.key])}
          ease={curved.ease}
          anchor={curve}
          playhead={playhead}
          onClose={() =>
            setCurve((current) => (current === curve ? null : current))
          }
        />
      )}
    </div>
  );

  function keyAt(
    target: EventTarget,
    name: "rowKeyframe" | "rowLine" = "rowKeyframe",
  ) {
    const [property, frame] =
      (target instanceof HTMLElement && target.dataset[name]?.split(":")) || [];
    const known = properties.find((item) => item === property);
    return known ? { property: known, frame: Number(frame) } : null;
  }
});

/** The clip opened to show its keyframe rows, once it is on the timeline and animates something. */
export function useKeyframeRows(clips: readonly Clip[]) {
  const open = useTimeline((state) => state.keyframeRows);
  if (open === null) return null;
  return clips.find((clip) => clip.id === open && clip.keyframes) ?? null;
}
