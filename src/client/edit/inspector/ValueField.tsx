import { ArrowCounterClockwise } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState } from "react";
import type { MouseEvent, PointerEvent, ReactNode } from "react";
import type { Fps } from "../../../shared/timeline/schema";
import { showToast, useWorkspace } from "../../workspace";
import { fieldFill, formatField, parseField, stepField } from "./fields";
import type { FieldUnit } from "./fields";
import type { PageValue } from "./pageLook";

/** The tooltip of a field that reads Mixed. */
export const SHARED_TIP =
  "Drag the label or use Up/Down to move clips at different values together. Type to set them all.";

/** How a drag or arrow steps on a mixed field move every clip from its own value. */
export type FieldShift = {
  /** What the shift reads in: gain and size move by a ratio, position by pixels. */
  unit: FieldUnit;
  /** No change: 1 for a ratio, 0 for a distance. */
  from: 0 | 1;
  onPreview?(value: number): void;
  onCommit(value: number): void;
};

type FieldProps = {
  /** The input's accessible name, such as "Position X". */
  label: string;
  value: number | null;
  /** What the clip has while `value` is null: shown dimmed, and where a drag starts. */
  unset?: PageValue;
  /**
   * What the field shows while another control drafts it, such as the row's slider. Only the
   * display follows it: commits still compare with `value`, the saved value.
   */
  live?: number | null;
  /** The value a clip has until someone sets it. A value at its default recedes. */
  initial?: number | null;
  unit: FieldUnit;
  fps: Fps;
  disabled?: boolean;
  /** Awaiting a saved value without removing the field from keyboard navigation. */
  readOnly?: boolean;
  allowAuto?: boolean;
  /** Several clips with different values share the field: `value` is null and typing sets them all. */
  mixed?: boolean;
  min?: number;
  max?: number;
  /**
   * How far one Up/Down press or one pixel of label drag moves the value, before modifiers.
   * Defaults to one unit; a short range such as exposure's -2 to 2 takes a smaller step.
   */
  step?: number;
  /** The input's tooltip, in place of the unit's own. */
  tip?: string;
  /** A line under the value, such as the fade length playback actually uses. */
  hint?: string;
  /** Pixels without their unit, for four values across one row. Typing " px" still works. */
  bare?: boolean;
  /** A value with a range, such as opacity or gain: the field fills to where it sits. */
  bounded?: boolean;
  /** Capture the source before a scrub, text edit, or run of arrow steps starts. */
  onStart?(): void;
  onCommit(value: number | null): void;
  /** Takes a drag or arrow steps while the field is mixed. */
  shift?: FieldShift;
  onPreview?(value: number): void;
  onCancel?(): void;
};

/** Typing and handle scrubbing both commit once. A drag keeps its starting value until release. */
function useValue({
  label,
  value,
  unset,
  live = value,
  initial,
  unit,
  fps,
  disabled = false,
  readOnly = false,
  allowAuto = false,
  mixed = false,
  min = 0,
  max = Infinity,
  step = 1,
  tip,
  hint,
  bare = false,
  bounded = false,
  onStart,
  onCommit,
  shift,
  onPreview,
  onCancel,
}: FieldProps) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const drag = useRef<{
    x: number;
    distance: number;
    value: number;
    next: number;
    moved: boolean;
    release(): void;
  } | null>(null);
  const endDrag = (cancel = true) => {
    if (!drag.current) return;
    if (cancel) onCancel?.();
    drag.current.release();
    drag.current = null;
    setDraft(null);
    useWorkspace.setState({ gesture: false });
  };
  const input = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  const stepping = useRef(false);
  const shifting = useRef(false);
  const cancelPreview = useRef(onCancel);
  cancelPreview.current = onCancel;
  useEffect(
    () => () => {
      if (drag.current) useWorkspace.setState({ gesture: false });
      drag.current?.release();
      if (drag.current || stepping.current) cancelPreview.current?.();
    },
    [],
  );
  const shiftBy = mixed ? shift : undefined;
  /** What a drag or a run of arrow steps moves: the clips' shared value, or a shift of each. */
  const move = shiftBy
    ? {
        unit: shiftBy.unit,
        from: shiftBy.from,
        min: shiftBy.from ? 0 : -Infinity,
        max: Infinity,
        format: (next: number) =>
          `${shiftBy.from === 0 && next > 0 ? "+" : ""}${formatField(next, shiftBy.unit, fps)}`,
        onPreview: shiftBy.onPreview,
        onCommit: shiftBy.onCommit,
      }
    : {
        unit,
        from: value ?? unset?.value ?? 1,
        min,
        max,
        format: (next: number) => format(next),
        onPreview,
        onCommit,
      };
  const format = (next: number | null) =>
    bare && next !== null ? String(next) : formatField(next, unit, fps);
  const shownUnset =
    live === null && !mixed
      ? (unset?.text ??
        (unset?.value === undefined ? undefined : format(unset.value)))
      : undefined;
  const commit = () => {
    const shifted = shifting.current ? shiftBy : undefined;
    shifting.current = false;
    if (draft === null) return;
    if (readOnly) {
      onCancel?.();
      stepping.current = false;
      setDraft(null);
      return;
    }
    try {
      if (shifted) {
        const by = parseField(draft, shifted.unit, fps);
        if (by === shifted.from) onCancel?.();
        else shifted.onCommit(by);
        setDraft(null);
        stepping.current = false;
        return;
      }
      const next =
        allowAuto && draft.trim().toLowerCase() === "auto"
          ? null
          : parseField(draft, unit, fps);
      if (next !== null && (next < min || next > max))
        throw new Error(
          `${label} must be between ${formatField(min, unit, fps)} and ${formatField(max, unit, fps)}.`,
        );
      if (next !== value) onCommit(next);
      else onCancel?.();
    } catch (error) {
      onCancel?.();
      showToast(error instanceof Error ? error.message : String(error));
    }
    setDraft(null);
    stepping.current = false;
  };
  const handle = {
    htmlFor: id,
    "aria-disabled": disabled,
    onPointerDown(event: PointerEvent<HTMLLabelElement>) {
      if (disabled || readOnly || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      onStart?.();
      const start = move.from;
      // Esc during a scrub cancels it, before the drawer or editor sees the key.
      const cancel = (key: KeyboardEvent) => {
        if (key.key !== "Escape") return;
        key.preventDefault();
        key.stopImmediatePropagation();
        endDrag();
      };
      window.addEventListener("keydown", cancel, true);
      // Like a timeline drag, a scrub owns Esc while it lasts.
      useWorkspace.setState({ gesture: true });
      drag.current = {
        x: event.clientX,
        distance: 0,
        value: start,
        next: start,
        moved: false,
        release: () => window.removeEventListener("keydown", cancel, true),
      };
    },
    onPointerMove(event: PointerEvent<HTMLLabelElement>) {
      const current = drag.current;
      if (!current || readOnly) return;
      const delta = event.clientX - current.x;
      // A click that wobbles a pixel is still a click.
      if (!current.moved && Math.abs(delta) < 3) return;
      current.x = event.clientX;
      current.distance +=
        delta *
        step *
        ((move.unit === "gain" ? event.altKey : event.shiftKey)
          ? move.unit === "pixels" || move.unit === "degrees"
            ? 10
            : 0.1
          : 1);
      current.moved = true;
      current.next = Math.min(
        move.max,
        Math.max(
          move.min,
          stepField(current.value, current.distance, move.unit),
        ),
      );
      setDraft(move.format(current.next));
      move.onPreview?.(current.next);
    },
    onPointerUp() {
      const current = drag.current;
      endDrag(readOnly);
      if (readOnly) return;
      if (!current) return;
      if (!current.moved) input.current?.focus();
      else if (current.next !== current.value) move.onCommit(current.next);
      else onCancel?.();
    },
    onPointerCancel: () => endDrag(),
    onLostPointerCapture: () => endDrag(),
    // Pointer presses focus the field themselves, and only when they did not scrub. A click
    // from assistive technology (detail 0) keeps the label's usual focus.
    onClick(event: MouseEvent<HTMLLabelElement>) {
      if (event.detail > 0) event.preventDefault();
    },
  };
  const field = (
    <input
      ref={input}
      id={id}
      aria-label={label}
      aria-describedby={hint ? `${id}-hint` : undefined}
      aria-description={shownUnset && "Not set here"}
      title={
        tip ??
        (unit === "pixels"
          ? "Offset in composition pixels. Drag the label or use Up/Down. Shift for 10 pixels."
          : allowAuto
            ? "Auto uses source styles. Type a percentage to set static inline opacity."
            : unit === "gain"
              ? "Gain in dB. Drag the label or use Up/Down. Alt for fine adjustment. Type -∞ for silence."
              : undefined)
      }
      type="text"
      spellCheck={false}
      disabled={disabled}
      readOnly={readOnly}
      data-timecode={unit === "timecode" ? "" : undefined}
      data-default={
        shownUnset !== undefined ||
        (initial !== undefined && !mixed && live === initial)
          ? ""
          : undefined
      }
      style={
        bounded && !mixed && live !== null
          ? { "--fill": fieldFill(live, unit, min, max) }
          : undefined
      }
      value={draft ?? (mixed ? "Mixed" : (shownUnset ?? format(live)))}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => {
        if (readOnly) return;
        if (draft === null) onStart?.();
        shifting.current = false;
        setDraft(event.target.value);
      }}
      onBlur={() => {
        if (cancelled.current) {
          onCancel?.();
          stepping.current = false;
          shifting.current = false;
          setDraft(null);
        } else commit();
        cancelled.current = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") event.stopPropagation();
        if (
          !readOnly &&
          (event.key === "ArrowUp" || event.key === "ArrowDown")
        ) {
          event.preventDefault();
          try {
            if (draft === null) {
              onStart?.();
              shifting.current = !!shiftBy;
            }
            // Arrow keys after typing step the typed value, which sets every clip.
            const stepped =
              shiftBy && !shifting.current
                ? { ...move, unit, min, max, format, onPreview }
                : move;
            const current =
              draft === null || draft.trim().toLowerCase() === "auto"
                ? stepped.from
                : parseField(draft, stepped.unit, fps);
            const delta =
              step *
              (event.shiftKey ? 10 : 1) *
              (stepped.unit === "gain" && event.altKey ? 0.1 : 1) *
              (event.key === "ArrowUp" ? 1 : -1);
            const next = Math.min(
              stepped.max,
              Math.max(stepped.min, stepField(current, delta, stepped.unit)),
            );
            setDraft(stepped.format(next));
            if (stepped.onPreview) {
              stepping.current = true;
              stepped.onPreview(next);
            }
          } catch (error) {
            showToast(error instanceof Error ? error.message : String(error));
          }
        }
        // Leaving the field returns Space, undo and the other shortcuts to the editor.
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          cancelled.current = event.key === "Escape";
          event.currentTarget.blur();
        }
      }}
      onKeyUp={(event) => {
        if (
          stepping.current &&
          (event.key === "ArrowUp" || event.key === "ArrowDown")
        )
          commit();
      }}
    />
  );
  return { id, handle, field, setDraft };
}

/**
 * One value on a row: dragging the row's label scrubs it, double-clicking the label resets it.
 * `after` shares the row, such as the paired cell that completes Start and Duration.
 */
export function ValueField({
  before,
  after,
  half = false,
  heading,
  extra,
  keyframe,
  onReset,
  ...props
}: FieldProps & {
  /** The row's own words, when they are shorter than the field's name. */
  heading?: string;
  /** A control beside the label. */
  extra?: ReactNode;
  /** The row's keyframe diamond, at the end of its label. */
  keyframe?: ReactNode;
  /** Takes one column of a paired row, so it lines up with the pairs around it. */
  half?: boolean;
  /** A control that shares the row, ahead of the value. */
  before?: ReactNode;
  /** Paired cells after the value, one column each. */
  after?: ReactNode;
  onReset?(): void;
}) {
  const { id, handle, field, setDraft } = useValue(props);
  const { allowAuto, value, disabled, onCommit } = props;
  const label = (
    <label
      {...handle}
      title={onReset && !disabled ? "Double-click to reset" : undefined}
      onDoubleClick={disabled ? undefined : onReset}
    >
      {heading ?? props.label}
    </label>
  );
  return (
    <div className="inspector-field">
      {keyframe || extra ? (
        <span className="inspector-label-cell">
          {label}
          {extra}
          {keyframe}
        </span>
      ) : (
        label
      )}
      <div
        className="inspector-value"
        data-paired={after || half ? "" : undefined}
      >
        {before}
        {field}
        {allowAuto && value !== null && (
          <button
            type="button"
            aria-label={`Restore source ${props.label.toLowerCase()}`}
            data-tip={`Restore source ${props.label.toLowerCase()}`}
            disabled={disabled}
            onClick={() => {
              setDraft(null);
              onCommit(null);
            }}
          >
            <ArrowCounterClockwise size={14} aria-hidden />
          </button>
        )}
        {after}
      </div>
      {props.hint && (
        <small id={`${id}-hint`} className="inspector-field-hint">
          {props.hint}
        </small>
      )}
    </div>
  );
}

/** One of a row's paired values, scrubbed by its own short label: X, L, In, Dur. */
export function ValueCell({ axis, ...props }: FieldProps & { axis: string }) {
  const { id, handle, field } = useValue(props);
  return (
    <>
      <div className="inspector-cell" aria-disabled={props.disabled}>
        <label {...handle} aria-hidden="true">
          {axis}
        </label>
        {field}
      </div>
      {props.hint && (
        <small id={`${id}-hint`} className="inspector-field-hint">
          {props.hint}
        </small>
      )}
    </>
  );
}

/** A row of paired cells under one label. Double-clicking the label resets every cell. */
export function FieldRow({
  label,
  disabled,
  extra,
  keyframe,
  onReset,
  children,
}: {
  label: string;
  disabled?: boolean;
  /** A control beside the label, such as the scale link. */
  extra?: ReactNode;
  /** The row's keyframe diamond, at the end of its label. */
  keyframe?: ReactNode;
  onReset?(): void;
  children: ReactNode;
}) {
  return (
    <div className="inspector-field">
      <span
        className="inspector-label"
        onDoubleClick={disabled ? undefined : onReset}
      >
        <span
          title={onReset && !disabled ? "Double-click to reset" : undefined}
        >
          {label}
        </span>
        {extra}
        {keyframe}
      </span>
      <div className="inspector-value" data-paired="">
        {children}
      </div>
    </div>
  );
}
