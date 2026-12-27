import { ArrowsLeftRight, Minus, Plus, Repeat } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import {
  GRADIENT_SHAPES,
  GRADIENT_SIZES,
  MAX_GRADIENT_COLOURS,
  gradientCss,
} from "../../../shared/timeline/elementStyle";
import type { Gradient } from "../../../shared/timeline/elementStyle";
import type { Fps } from "../../../shared/timeline/schema";
import { SelectMenu } from "../../components/SelectMenu";
import { useWorkspace } from "../../workspace";
import { ColourFields } from "./ColourFields";
import { Row } from "./TitleSection";
import { FieldRow, ValueCell, ValueField } from "./ValueField";

type Stop = Gradient["stops"][number];

const TYPE_LABELS: Record<Gradient["type"], string> = {
  linear: "Linear",
  radial: "Radial",
  conic: "Conic",
};
const SHAPE_LABELS: Record<(typeof GRADIENT_SHAPES)[number], string> = {
  ellipse: "Ellipse",
  circle: "Circle",
};
const SIZE_LABELS: Record<(typeof GRADIENT_SIZES)[number], string> = {
  "closest-side": "Nearest side",
  "closest-corner": "Nearest corner",
  "farthest-side": "Farthest side",
  "farthest-corner": "Farthest corner",
};
const CENTRE = { x: 50, y: 50 };

const retyped = (
  { repeat, stops }: Gradient,
  type: Gradient["type"],
): Gradient =>
  type === "linear"
    ? { type, angle: 90, repeat, stops }
    : type === "conic"
      ? { type, angle: 0, ...CENTRE, repeat, stops }
      : {
          type,
          shape: "ellipse",
          size: "farthest-corner",
          ...CENTRE,
          repeat,
          stops,
        };

/** The colour a gradient shows between two of its own, mixed as CSS mixes them. */
function colourAt(stops: readonly Stop[], position: number) {
  const next = stops.find((stop) => stop.position >= position) ?? stops.at(-1)!;
  const last = stops.findLast((stop) => stop.position <= position) ?? stops[0]!;
  const channels = ({ color }: Stop) =>
    [1, 3, 5, 7].map((at) =>
      Number.parseInt(color.slice(at, at + 2) || "ff", 16),
    );
  const [from, to] = [channels(last), channels(next)];
  const span = next.position - last.position;
  const share = span > 0 ? (position - last.position) / span : 0;
  const alpha = from[3]! * (1 - share) + to[3]! * share;
  const mixed = [0, 1, 2].map((at) =>
    alpha
      ? (from[at]! * from[3]! * (1 - share) + to[at]! * to[3]! * share) / alpha
      : from[at]!,
  );
  const hex = [...mixed, alpha]
    .map((channel) => Math.round(channel).toString(16).padStart(2, "0"))
    .join("");
  return `#${hex.endsWith("ff") ? hex.slice(0, 6) : hex}`;
}

/**
 * A gradient fill: its colours along a bar, the chosen one's colour and place below it, and where
 * the gradient runs.
 */
export function GradientRows({
  value,
  unset,
  fps,
  disabled,
  onEdit,
  onDraft,
}: {
  value: Gradient;
  /** The page's own gradient, not one the clip sets. */
  unset: boolean;
  fps: Fps;
  disabled: boolean;
  onEdit(value: Gradient): void;
  /** Hears a value while it is dragged or stepped, and null when the saved one stands. */
  onDraft?(value: Gradient | null): void;
}) {
  const [chosen, setChosen] = useState(0);
  const [moving, setMoving] = useState<{
    index: number;
    position: number;
  } | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const release = useRef<(() => void) | null>(null);
  const stepping = useRef(false);
  const cancelDraft = useRef(onDraft);
  cancelDraft.current = onDraft;
  const stop = (cancel: boolean) => {
    release.current?.();
    release.current = null;
    stepping.current = false;
    setMoving(null);
    if (cancel) onDraft?.(null);
  };
  useEffect(
    () => () => {
      if (!release.current && !stepping.current) return;
      release.current?.();
      cancelDraft.current?.(null);
    },
    [],
  );

  const stops = moving
    ? value.stops.map((stop, index) =>
        index === moving.index ? { ...stop, position: moving.position } : stop,
      )
    : value.stops;
  const selected = Math.min(chosen, stops.length - 1);
  const current = stops[selected]!;
  const change = (part: Partial<Stop>): Gradient => ({
    ...value,
    stops: value.stops.map((stop, index) =>
      index === selected ? { ...stop, ...part } : stop,
    ),
  });
  /** Saves new stops in order, keeping `held` the chosen one. */
  const arrange = (next: Stop[], held: Stop) => {
    const ordered = next.toSorted((a, b) => a.position - b.position);
    setChosen(Math.max(0, ordered.indexOf(held)));
    onEdit({ ...value, stops: ordered });
  };
  const place = (index: number, position: number) => {
    if (position === value.stops[index]!.position) return onDraft?.(null);
    const held = { ...value.stops[index]!, position };
    arrange(value.stops.with(index, held), held);
  };
  const move = (index: number, position: number) => {
    setMoving({ index, position });
    onDraft?.({
      ...value,
      stops: value.stops.with(index, { ...value.stops[index]!, position }),
    });
  };
  const add = (position: number) => {
    const held = { color: colourAt(value.stops, position), position };
    arrange([...value.stops, held], held);
  };
  const positionAt = (x: number) => {
    const { left, width } = bar.current!.getBoundingClientRect();
    return Math.round(Math.min(1, Math.max(0, (x - left) / width)) * 100);
  };
  const widestGap = () => {
    const edges = [0, ...value.stops.map(({ position }) => position), 100];
    const at = edges
      .slice(1)
      .map((edge, index) => ({
        from: edges[index]!,
        size: edge - edges[index]!,
      }))
      .reduce((widest, gap) => (gap.size > widest.size ? gap : widest));
    return Math.round(at.from + at.size / 2);
  };
  const remove = () => {
    if (value.stops.length <= 2) return;
    setChosen(Math.max(0, selected - 1));
    onEdit({ ...value, stops: value.stops.toSpliced(selected, 1) });
  };
  const full = value.stops.length >= MAX_GRADIENT_COLOURS;
  /** A number the clip sets, or the page's own shown dimmed. */
  const own = (value: number) =>
    unset ? { value: null, unset: { value } } : { value };
  const live = (next: (value: number) => Gradient) =>
    onDraft && {
      onPreview: (value: number) => onDraft(next(value)),
      onCancel: () => onDraft(null),
    };

  return (
    <>
      <Row label="Type">
        <SelectMenu
          label="Gradient type"
          value={unset ? "" : value.type}
          unset={TYPE_LABELS[value.type]}
          disabled={disabled}
          options={(["linear", "radial", "conic"] as const).map((type) => ({
            value: type,
            label: TYPE_LABELS[type],
          }))}
          onChange={(type) => type && onEdit(retyped(value, type))}
        />
        <div className="inspector-segments">
          <button
            type="button"
            aria-label="Repeat gradient"
            aria-pressed={value.repeat}
            data-tip="Repeat past the last colour"
            disabled={disabled}
            onClick={() => onEdit({ ...value, repeat: !value.repeat })}
          >
            <Repeat size={14} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Reverse gradient"
            data-tip="Reverse"
            disabled={disabled}
            onClick={() => {
              setChosen(stops.length - 1 - selected);
              onEdit({
                ...value,
                stops: value.stops.toReversed().map(({ color, position }) => ({
                  color,
                  position: Number((100 - position).toFixed(2)),
                })),
              });
            }}
          >
            <ArrowsLeftRight size={14} aria-hidden />
          </button>
        </div>
      </Row>
      <Row label="Colours">
        <div
          ref={bar}
          className="inspector-gradient"
          data-disabled={disabled || undefined}
          style={{
            backgroundImage: gradientCss({
              type: "linear",
              angle: 90,
              repeat: false,
              stops: stops.toSorted((a, b) => a.position - b.position),
            }),
          }}
          onClick={(event) => {
            if (event.target === bar.current && !disabled && !full)
              add(positionAt(event.clientX));
          }}
        >
          {stops.map((stop_, index) => (
            <button
              key={index}
              type="button"
              role="slider"
              aria-label={`Colour ${index + 1} position`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={stop_.position}
              aria-current={index === selected || undefined}
              disabled={disabled}
              style={{
                left: `${stop_.position}%`,
                backgroundColor: stop_.color,
              }}
              onFocus={() => {
                if (!release.current) setChosen(index);
              }}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                setChosen(index);
                const cancel = (key: KeyboardEvent) => {
                  if (key.key !== "Escape") return;
                  key.preventDefault();
                  key.stopImmediatePropagation();
                  stop(true);
                };
                addEventListener("keydown", cancel, true);
                useWorkspace.setState({ gesture: true });
                release.current = () => {
                  removeEventListener("keydown", cancel, true);
                  useWorkspace.setState({ gesture: false });
                };
              }}
              onPointerMove={(event) => {
                if (!release.current) return;
                const position = positionAt(event.clientX);
                if (position !== stop_.position) move(index, position);
              }}
              onPointerUp={() => {
                if (!release.current) return;
                stop(false);
                if (moving) place(index, moving.position);
              }}
              onLostPointerCapture={() => {
                if (release.current) stop(true);
              }}
              onKeyDown={(event) => {
                if (event.key === "Tab" || event.key === "Escape") return;
                event.stopPropagation();
                if (event.key === "Delete" || event.key === "Backspace")
                  return remove();
                const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
                if (!by) return;
                event.preventDefault();
                stepping.current = true;
                move(
                  index,
                  Math.min(
                    100,
                    Math.max(
                      0,
                      stop_.position + by * (event.shiftKey ? 10 : 1),
                    ),
                  ),
                );
              }}
              onKeyUp={() => {
                if (!stepping.current || !moving) return;
                stop(false);
                place(index, moving.position);
              }}
              onBlur={() => {
                if (stepping.current) stop(true);
              }}
            />
          ))}
        </div>
        <div className="inspector-segments">
          <button
            type="button"
            aria-label="Add colour"
            data-tip={
              full ? `${MAX_GRADIENT_COLOURS} colours at most` : "Add colour"
            }
            disabled={disabled || full}
            onClick={() => add(widestGap())}
          >
            <Plus size={14} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Remove colour"
            data-tip="Remove colour"
            disabled={disabled || value.stops.length <= 2}
            onClick={remove}
          >
            <Minus size={14} aria-hidden />
          </button>
        </div>
      </Row>
      <Row label="Colour">
        <ColourFields
          key={selected}
          label="Gradient"
          value={current.color}
          unset={unset}
          disabled={disabled}
          onCommit={(color) => onEdit(change({ color }))}
          onPreview={
            onDraft &&
            ((color) => onDraft(color === null ? null : change({ color })))
          }
        />
      </Row>
      <ValueField
        key={`${selected}:position`}
        label="Position"
        {...own(current.position / 100)}
        unit="percent"
        max={1}
        fps={fps}
        disabled={disabled}
        tip="Where this colour sits along the gradient."
        onCommit={(position) => {
          if (position !== null)
            place(selected, Number((position * 100).toFixed(2)));
        }}
        {...live((position) => change({ position: position * 100 }))}
      />
      {value.type !== "radial" ? (
        <ValueField
          key={value.type}
          label="Angle"
          {...own(value.angle)}
          unit="degrees"
          max={360}
          fps={fps}
          disabled={disabled}
          tip={
            value.type === "linear"
              ? "Gradient direction: 90° runs left to right, 180° top to bottom."
              : "Where the first colour starts, clockwise from the top."
          }
          onCommit={(angle) => {
            if (angle !== null) onEdit({ ...value, angle });
          }}
          {...live((angle) => ({ ...value, angle }))}
        />
      ) : (
        <>
          <Row label="Shape">
            <SelectMenu
              label="Gradient shape"
              value={unset ? "" : value.shape}
              unset={SHAPE_LABELS[value.shape]}
              disabled={disabled}
              options={GRADIENT_SHAPES.map((shape) => ({
                value: shape,
                label: SHAPE_LABELS[shape],
              }))}
              onChange={(shape) => shape && onEdit({ ...value, shape })}
            />
          </Row>
          <Row label="Reaches">
            <SelectMenu
              label="Gradient reaches"
              value={unset ? "" : value.size}
              unset={SIZE_LABELS[value.size]}
              disabled={disabled}
              options={GRADIENT_SIZES.map((size) => ({
                value: size,
                label: SIZE_LABELS[size],
              }))}
              onChange={(size) => size && onEdit({ ...value, size })}
            />
          </Row>
        </>
      )}
      {value.type !== "linear" && (
        <FieldRow
          label="Centre"
          disabled={disabled}
          onReset={() => onEdit({ ...value, ...CENTRE })}
        >
          {(["x", "y"] as const).map((axis) => (
            <ValueCell
              key={axis}
              axis={axis.toUpperCase()}
              label={`Centre ${axis.toUpperCase()}`}
              {...own(value[axis] / 100)}
              unit="percent"
              max={1}
              fps={fps}
              disabled={disabled}
              tip={`Centre of the gradient, as a percentage ${axis === "x" ? "across" : "down"} the box.`}
              onCommit={(next) => {
                if (next !== null)
                  onEdit({
                    ...value,
                    [axis]: Number((next * 100).toFixed(2)),
                  });
              }}
              {...live((next) => ({ ...value, [axis]: next * 100 }))}
            />
          ))}
        </FieldRow>
      )}
    </>
  );
}
