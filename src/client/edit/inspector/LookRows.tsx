import { LinkSimple, LinkSimpleBreak, TextItalic } from "@phosphor-icons/react";
import { useState } from "react";
import type { Corners } from "../../../shared/timeline/elementStyle";
import type { Fps } from "../../../shared/timeline/schema";
import type { PageValue } from "./pageLook";
import { FieldRow, ValueCell, ValueField } from "./ValueField";

/** Upright or slanted letters. The way the page has them is left to the page. */
export function ItalicToggle({
  value,
  unset,
  disabled,
  onChange,
}: {
  value: boolean | null;
  /** Whether the letters slant while `value` is null. */
  unset: boolean;
  disabled: boolean;
  onChange(value: boolean | null): void;
}) {
  const shown = value ?? unset;
  return (
    <div className="inspector-segments">
      <button
        type="button"
        aria-label="Italic"
        aria-pressed={shown}
        data-unset={value === null || undefined}
        data-tip="Italic"
        disabled={disabled}
        onClick={() => onChange(shown === unset ? !shown : null)}
      >
        <TextItalic size={14} aria-hidden />
      </button>
    </div>
  );
}

const CORNERS = [
  { at: 0, axis: "↖", label: "Top left radius" },
  { at: 1, axis: "↗", label: "Top right radius" },
  { at: 3, axis: "↙", label: "Bottom left radius" },
  { at: 2, axis: "↘", label: "Bottom right radius" },
] as const;
type Corner = (typeof CORNERS)[number]["at"];

/** One radius for a box's corners, or one each once they are unlinked. */
export function RadiusRow({
  value,
  unset,
  fps,
  disabled,
  tip,
  onCommit,
  onPreview,
  onCancel,
}: {
  value: Corners | null;
  /** What each corner has while `value` is null, from the top left clockwise. */
  unset: readonly [PageValue, PageValue, PageValue, PageValue];
  fps: Fps;
  disabled: boolean;
  tip: string;
  onCommit(value: Corners | null): void;
  onPreview?(value: Corners): void;
  onCancel?(): void;
}) {
  const mixed =
    value === null
      ? unset.some(({ value }) => value !== unset[0].value)
      : Array.isArray(value);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const linked = chosen ?? !mixed;
  const extra = (
    <button
      type="button"
      aria-label="Link corners"
      aria-pressed={linked}
      data-tip={linked ? "One radius for every corner" : "Each corner alone"}
      disabled={disabled}
      onClick={() => setChosen(!linked)}
    >
      {linked ? (
        <LinkSimple size={12} aria-hidden />
      ) : (
        <LinkSimpleBreak size={12} aria-hidden />
      )}
    </button>
  );
  const shared = {
    unit: "pixels",
    allowAuto: true,
    max: 10_000,
    fps,
    disabled,
    onCancel,
  } as const;
  if (linked)
    return (
      <ValueField
        {...shared}
        label="Radius"
        extra={extra}
        value={Array.isArray(value) ? null : value}
        unset={unset[0]}
        mixed={mixed}
        tip={tip}
        onReset={() => onCommit(null)}
        onCommit={onCommit}
        onPreview={onPreview}
      />
    );
  const own = (corner: Corner) =>
    Array.isArray(value) ? value[corner] : value;
  const change = (at: Corner, radius: number): Corners => {
    const corner = (index: Corner) =>
      index === at ? radius : (own(index) ?? unset[index].value ?? 0);
    return [corner(0), corner(1), corner(2), corner(3)];
  };
  return (
    <FieldRow
      label="Radius"
      extra={extra}
      disabled={disabled}
      onReset={() => onCommit(null)}
    >
      {CORNERS.map(({ at, axis, label }) => (
        <ValueCell
          {...shared}
          key={at}
          axis={axis}
          label={label}
          value={own(at)}
          unset={unset[at]}
          bare
          tip={`${label} in composition pixels. Drag the arrow or use Up/Down. Shift for 10 pixels.`}
          onCommit={(radius) =>
            onCommit(radius === null ? null : change(at, radius))
          }
          onPreview={onPreview && ((radius) => onPreview(change(at, radius)))}
        />
      ))}
    </FieldRow>
  );
}
