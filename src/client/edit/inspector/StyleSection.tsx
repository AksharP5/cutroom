import { ArrowCounterClockwise, CaretRight } from "@phosphor-icons/react";
import {
  STYLE_ALIGNMENTS,
  STYLE_CASES,
  STYLE_FITS,
  STYLE_WEIGHTS,
} from "../../../shared/timeline/elementStyle";
import type {
  ElementStyle,
  ElementStyleEdit,
  StyleField,
} from "../../../shared/timeline/elementStyle";
import type { Clip, Fps } from "../../../shared/timeline/schema";
import { SelectMenu } from "../../components/SelectMenu";
import { FontMenu, WEIGHT_LABELS } from "./FontMenu";
import { ItalicToggle, RadiusRow } from "./LookRows";
import { usePageLook } from "./pageLook";
import type { PageLook } from "./pageLook";
import { AlphaColourFields, Row } from "./TitleSection";
import { FieldRow, ValueCell, ValueField } from "./ValueField";

const ALIGN_LABELS: Record<(typeof STYLE_ALIGNMENTS)[number], string> = {
  left: "Left",
  center: "Centre",
  right: "Right",
  justify: "Justify",
};
const CASE_LABELS: Record<(typeof STYLE_CASES)[number], string> = {
  none: "As typed",
  uppercase: "Uppercase",
  lowercase: "Lowercase",
  capitalize: "Capitalise",
};
const FIT_LABELS: Record<(typeof STYLE_FITS)[number], string> = {
  contain: "Contain",
  cover: "Cover",
  fill: "Stretch",
  none: "Original size",
  "scale-down": "Shrink to fit",
};
/** What a row starts with once it is ticked, where the page gives the clip nothing to start from. */
const DEFAULT_COLOUR = "#ffffff";
const DEFAULT_STROKE = { color: "#000000", width: 3 };
const DEFAULT_BORDER = { color: "#ffffff", width: 4 };
const DEFAULT_FILL = "#000000b3";
const DEFAULT_GRADIENT = { from: "#000000", to: "#ffffff", angle: 180 };
const DEFAULT_SHADOW: NonNullable<ElementStyle["shadow"]> = {
  x: 0,
  y: 4,
  blur: 12,
  color: "#000000b3",
};
const auto = (what: string) =>
  `${what}. A dimmed value comes from the composition's styles. Type auto or double-click the label to go back to it.`;

type Props = {
  projectId: string;
  /** A clip, or a part of a graphic, which has the same look. */
  clip: Pick<Clip, "id" | "kind" | "text" | "style">;
  /** The clip on the picture, and the part of it this styles or null for all of it. */
  picture: { clipId: string; partId: string | null };
  fps: Fps;
  disabled: boolean;
  /** Fields a script sets, which can't be changed here. */
  scripted?: readonly string[];
  /** One change per control, so each is one undo step. */
  onEdit(change: ElementStyleEdit): void;
  /** Hears a value while it is dragged or stepped, and null when the saved one stands. */
  onDraft?(change: ElementStyleEdit | null): void;
};

/** A number field's live handlers, for a look that is drawn while it is dragged. */
const live = (
  onDraft: Props["onDraft"],
  change: (value: number) => ElementStyleEdit,
) =>
  onDraft && {
    onPreview: (value: number) => onDraft(change(value)),
    onCancel: () => onDraft(null),
  };
/** The same for a colour, whose picker reports null once it is back where it started. */
const pick = (
  onDraft: Props["onDraft"],
  change: (colour: string) => ElementStyleEdit,
) =>
  onDraft && {
    onPreview: (colour: string | null) =>
      onDraft(colour === null ? null : change(colour)),
  };

/**
 * A colour that may carry alpha, edited as colour and opacity. Opaque values drop their alpha.
 * Until the clip sets one, the page's own shows dimmed.
 */
function ColourRow({
  label,
  value,
  unset,
  initial,
  disabled,
  onCommit,
  onPreview,
}: {
  label: string;
  value: string | undefined;
  unset: string | undefined;
  initial: string;
  disabled: boolean;
  onCommit(value: string | null): void;
  onPreview?(value: string | null): void;
}) {
  const shown = value ?? unset;
  return (
    <Row label={label}>
      <input
        type="checkbox"
        aria-label={label}
        checked={value !== undefined}
        disabled={disabled}
        onChange={(event) =>
          onCommit(event.target.checked ? (unset ?? initial) : null)
        }
        onKeyDown={(event) => event.stopPropagation()}
      />
      {shown !== undefined && (
        <ColourFields
          label={label}
          value={shown}
          unset={value === undefined}
          disabled={disabled}
          onCommit={onCommit}
          onPreview={onPreview}
        />
      )}
    </Row>
  );
}

function ColourFields({
  label,
  value,
  unset = false,
  disabled,
  onCommit,
  onPreview,
}: {
  label: string;
  value: string;
  /** The page's colour, not one the clip sets. */
  unset?: boolean;
  disabled: boolean;
  onCommit(value: string): void;
  onPreview?(value: string | null): void;
}) {
  return (
    <div className="inspector-colour" data-unset={unset || undefined}>
      <AlphaColourFields
        label={label}
        value={value.length === 7 ? `${value}ff` : value}
        disabled={disabled}
        onCommit={(next) =>
          onCommit(next.endsWith("ff") ? next.slice(0, 7) : next)
        }
        onPreview={onPreview}
      />
    </div>
  );
}

type Line = NonNullable<ElementStyle["stroke"]>;

/** A line around the letters or the box: its colour, then its thickness once there is one. */
function LineRows({
  label,
  value,
  unset,
  initial,
  tip,
  fps,
  disabled,
  onEdit,
  onDraft,
}: {
  label: string;
  value: Line | undefined;
  unset: Line | undefined;
  initial: Line;
  tip: string;
  fps: Fps;
  disabled: boolean;
  onEdit(value: Line | null): void;
  onDraft?(value: Line | null): void;
}) {
  const shown = value ?? unset;
  const coloured = (color: string | null) =>
    color === null ? null : { ...(shown ?? initial), color };
  return (
    <>
      <ColourRow
        label={label}
        value={value?.color}
        unset={unset?.color}
        initial={initial.color}
        disabled={disabled}
        onCommit={(color) => onEdit(coloured(color))}
        onPreview={onDraft && ((color) => onDraft(coloured(color)))}
      />
      {shown && (
        <ValueField
          label={`${label} thickness`}
          heading="Thickness"
          value={value?.width ?? null}
          unset={{ value: shown.width }}
          unit="pixels"
          allowAuto
          max={500}
          fps={fps}
          disabled={disabled}
          tip={tip}
          onReset={() => onEdit(null)}
          onCommit={(width) =>
            onEdit(width === null ? null : { ...shown, width })
          }
          onPreview={onDraft && ((width) => onDraft({ ...shown, width }))}
          onCancel={onDraft && (() => onDraft(null))}
        />
      )}
    </>
  );
}

/** A menu whose first choice, Auto, leaves the property to the composition. */
function ChoiceRow<const Value extends string>({
  label,
  value,
  unset,
  options,
  labels,
  disabled,
  onChange,
}: {
  label: string;
  value: Value | undefined;
  unset: Value | undefined;
  options: readonly Value[];
  labels: Record<Value, string>;
  disabled: boolean;
  onChange(value: Value | null): void;
}) {
  return (
    <Row label={label}>
      <SelectMenu
        label={label}
        value={value ?? ""}
        unset={unset && labels[unset]}
        disabled={disabled}
        options={[
          { value: "", label: "Auto" },
          ...options.map((option) => ({
            value: option,
            label: labels[option],
          })),
        ]}
        onChange={(next) =>
          onChange(options.find((option) => option === next) ?? null)
        }
      />
    </Row>
  );
}

/** How the words of a text element look. */
function TextStyleFields({
  projectId,
  clip,
  page,
  fps,
  fonts,
  disabled,
  scripted = [],
  onEdit: set,
  onDraft,
}: Omit<Props, "picture"> & { page: PageLook; fonts: readonly string[] }) {
  const style = clip.style;
  const off = (field: StyleField) => disabled || scripted.includes(field);
  return (
    <>
      <Row label="Font">
        <FontMenu
          projectId={projectId}
          value={style.fontFamily ?? null}
          fonts={fonts}
          unset="Auto"
          shown={page.fontFamily}
          disabled={off("fontFamily")}
          onChange={(font) => set({ fontFamily: font })}
        />
      </Row>
      <Row label="Weight">
        <SelectMenu
          label="Weight"
          value={style.fontWeight === undefined ? "" : String(style.fontWeight)}
          unset={
            Object.entries(WEIGHT_LABELS).find(
              ([weight]) => weight === page.fontWeight,
            )?.[1] ?? page.fontWeight
          }
          disabled={off("fontWeight")}
          options={[
            { value: "", label: "Auto" },
            ...STYLE_WEIGHTS.map((weight) => ({
              value: String(weight),
              label: WEIGHT_LABELS[weight],
            })),
          ]}
          onChange={(value) =>
            set({
              fontWeight:
                STYLE_WEIGHTS.find((weight) => String(weight) === value) ??
                null,
            })
          }
        />
        <ItalicToggle
          value={style.italic ?? null}
          unset={page.italic}
          disabled={off("italic")}
          onChange={(italic) => set({ italic })}
        />
      </Row>
      <ValueField
        key={`${clip.id}:font-size`}
        label="Size"
        value={style.fontSize ?? null}
        unset={page.fontSize}
        unit="pixels"
        allowAuto
        min={1}
        max={2000}
        fps={fps}
        disabled={off("fontSize")}
        tip={auto("Font size in composition pixels")}
        onReset={() => set({ fontSize: null })}
        onCommit={(fontSize) => set({ fontSize })}
        {...live(onDraft, (fontSize) => ({ fontSize }))}
      />
      <ValueField
        key={`${clip.id}:tracking`}
        label="Tracking"
        value={style.letterSpacing ?? null}
        unset={page.letterSpacing}
        unit="percent"
        allowAuto
        min={-1}
        max={2}
        fps={fps}
        disabled={off("letterSpacing")}
        tip={auto("Space between letters, as a percentage of the font size")}
        onReset={() => set({ letterSpacing: null })}
        onCommit={(letterSpacing) => set({ letterSpacing })}
        {...live(onDraft, (letterSpacing) => ({ letterSpacing }))}
      />
      <ValueField
        key={`${clip.id}:leading`}
        label="Leading"
        value={style.lineHeight ?? null}
        unset={page.lineHeight}
        unit="percent"
        allowAuto
        min={0.5}
        max={5}
        fps={fps}
        disabled={off("lineHeight")}
        tip={auto("Line height, as a percentage of the font size")}
        onReset={() => set({ lineHeight: null })}
        onCommit={(lineHeight) => set({ lineHeight })}
        {...live(onDraft, (lineHeight) => ({ lineHeight }))}
      />
      <ColourRow
        key={`${clip.id}:colour`}
        label="Colour"
        value={style.color}
        unset={page.color}
        initial={DEFAULT_COLOUR}
        disabled={off("color")}
        onCommit={(color) => set({ color })}
        {...pick(onDraft, (color) => ({ color }))}
      />
      <ChoiceRow
        label="Align"
        value={style.textAlign}
        unset={page.textAlign}
        options={STYLE_ALIGNMENTS}
        labels={ALIGN_LABELS}
        disabled={off("textAlign")}
        onChange={(textAlign) => set({ textAlign })}
      />
      <ChoiceRow
        label="Case"
        value={style.textTransform}
        unset={page.textTransform}
        options={STYLE_CASES}
        labels={CASE_LABELS}
        disabled={off("textTransform")}
        onChange={(textTransform) => set({ textTransform })}
      />
      <LineRows
        key={`${clip.id}:stroke`}
        label="Stroke"
        value={style.stroke}
        unset={page.stroke}
        initial={DEFAULT_STROKE}
        tip={auto("Thickness outside the letters in composition pixels")}
        fps={fps}
        disabled={off("stroke")}
        onEdit={(stroke) => set({ stroke })}
        onDraft={onDraft && ((stroke) => onDraft(stroke && { stroke }))}
      />
    </>
  );
}

/**
 * The look of any visual clip that is not a title: its words' style when it has words, then its
 * box, fill, border, corners, shadow and blur. Each row starts with what the composition's own
 * styles give the clip, dimmed; setting one writes it inline on the clip.
 */
export function StyleSection({
  projectId,
  clip,
  picture,
  fps,
  fonts,
  disabled,
  scripted = [],
  open,
  onToggle,
  onEdit: set,
  onDraft,
}: Props & {
  fonts: readonly string[];
  open: boolean;
  onToggle(open: boolean): void;
}) {
  const style = clip.style;
  const page = usePageLook(picture.clipId, picture.partId, open);
  const off = (field: StyleField) => disabled || scripted.includes(field);
  const media = clip.kind === "video" || clip.kind === "image";
  const { fill, shadow } = style;
  const gradient = typeof fill === "object" ? fill : null;
  const pageFill = page.fill?.startsWith("#") ? page.fill : undefined;
  const plain = typeof fill === "object" ? undefined : (fill ?? pageFill);
  // Composite holds the blend mode.
  const fields = Object.keys(style).filter(
    (field) => field !== "blend" && !scripted.includes(field),
  );
  return (
    <details
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
      className="inspector-section"
    >
      <summary>
        <CaretRight size={10} aria-hidden />
        Style
      </summary>
      <button
        type="button"
        className="inspector-section-reset"
        aria-label="Reset style"
        data-tip="Reset style"
        disabled={!fields.length || disabled}
        onClick={() =>
          set(Object.fromEntries(fields.map((field) => [field, null])))
        }
      >
        <ArrowCounterClockwise size={12} aria-hidden />
      </button>
      {clip.kind === "element" && clip.text !== null && (
        <TextStyleFields
          projectId={projectId}
          clip={clip}
          page={page}
          fps={fps}
          fonts={fonts}
          disabled={disabled}
          scripted={scripted}
          onEdit={set}
          onDraft={onDraft}
        />
      )}
      <FieldRow
        label="Box"
        disabled={off("width")}
        onReset={() => set({ width: null, height: null })}
      >
        {(["width", "height"] as const).map((field) => (
          <ValueCell
            key={`${clip.id}:${field}`}
            axis={field === "width" ? "W" : "H"}
            label={field === "width" ? "Width" : "Height"}
            value={style[field] ?? null}
            unset={page[field]}
            unit="pixels"
            allowAuto
            bare
            max={100_000}
            fps={fps}
            disabled={off(field)}
            tip={auto(`Layout ${field} in composition pixels`)}
            onCommit={(value) => set({ [field]: value })}
            {...live(onDraft, (value) => ({ [field]: value }))}
          />
        ))}
      </FieldRow>
      {media && (
        <ChoiceRow
          label="Fit"
          value={style.objectFit}
          unset={page.objectFit}
          options={STYLE_FITS}
          labels={FIT_LABELS}
          disabled={off("objectFit")}
          onChange={(objectFit) => set({ objectFit })}
        />
      )}
      <Row label="Fill">
        <SelectMenu
          label="Fill"
          value={fill === undefined ? "" : gradient ? "gradient" : "colour"}
          unset={pageFill ? "Colour" : page.fill}
          disabled={off("fill")}
          options={[
            { value: "", label: "Auto" },
            { value: "colour", label: "Colour" },
            { value: "gradient", label: "Gradient" },
          ]}
          onChange={(kind) =>
            set({
              fill:
                kind === "colour"
                  ? (gradient?.from ?? pageFill ?? DEFAULT_FILL)
                  : kind === "gradient"
                    ? {
                        ...DEFAULT_GRADIENT,
                        from: plain ?? DEFAULT_GRADIENT.from,
                      }
                    : null,
            })
          }
        />
      </Row>
      {plain !== undefined && (
        <Row label="Colour">
          <ColourFields
            key={`${clip.id}:fill`}
            label="Fill"
            value={plain}
            unset={fill === undefined}
            disabled={off("fill")}
            onCommit={(next) => set({ fill: next })}
            {...pick(onDraft, (fill) => ({ fill }))}
          />
        </Row>
      )}
      {gradient && (
        <>
          {(["from", "to"] as const).map((stop) => (
            <Row key={stop} label={stop === "from" ? "From" : "To"}>
              <ColourFields
                key={`${clip.id}:${stop}`}
                label={`Gradient ${stop}`}
                value={gradient[stop]}
                disabled={off("fill")}
                onCommit={(next) =>
                  set({ fill: { ...gradient, [stop]: next } })
                }
                {...pick(onDraft, (next) => ({
                  fill: { ...gradient, [stop]: next },
                }))}
              />
            </Row>
          ))}
          <ValueField
            key={`${clip.id}:angle`}
            label="Angle"
            value={gradient.angle}
            unit="degrees"
            max={360}
            fps={fps}
            disabled={off("fill")}
            tip="Gradient direction: 90° runs left to right, 180° top to bottom."
            onCommit={(angle) => {
              if (angle !== null) set({ fill: { ...gradient, angle } });
            }}
            {...live(onDraft, (angle) => ({ fill: { ...gradient, angle } }))}
          />
        </>
      )}
      <LineRows
        key={`${clip.id}:border`}
        label="Border"
        value={style.border}
        unset={page.border}
        initial={DEFAULT_BORDER}
        tip={auto("Thickness inside the box's edge in composition pixels")}
        fps={fps}
        disabled={off("border")}
        onEdit={(border) => set({ border })}
        onDraft={onDraft && ((border) => onDraft(border && { border }))}
      />
      <RadiusRow
        key={`${clip.id}:radius`}
        value={style.borderRadius ?? null}
        unset={page.borderRadius}
        fps={fps}
        disabled={off("borderRadius")}
        tip={auto("Corner radius in composition pixels")}
        onCommit={(borderRadius) => set({ borderRadius })}
        onPreview={onDraft && ((borderRadius) => onDraft({ borderRadius }))}
        onCancel={onDraft && (() => onDraft(null))}
      />
      <Row label="Shadow">
        <input
          type="checkbox"
          aria-label="Shadow"
          checked={shadow !== undefined}
          disabled={off("shadow")}
          onChange={(event) =>
            set({ shadow: event.target.checked ? DEFAULT_SHADOW : null })
          }
          onKeyDown={(event) => event.stopPropagation()}
        />
        {shadow && (
          <ColourFields
            key={`${clip.id}:shadow`}
            label="Shadow"
            value={shadow.color}
            disabled={off("shadow")}
            onCommit={(color) => set({ shadow: { ...shadow, color } })}
            {...pick(onDraft, (color) => ({ shadow: { ...shadow, color } }))}
          />
        )}
      </Row>
      {shadow && (
        <>
          <FieldRow label="Offset" disabled={off("shadow")}>
            {(["x", "y"] as const).map((axis) => (
              <ValueCell
                key={`${clip.id}:shadow-${axis}`}
                axis={axis.toUpperCase()}
                label={`Shadow ${axis.toUpperCase()}`}
                value={shadow[axis]}
                unit="pixels"
                bare
                min={-2000}
                max={2000}
                fps={fps}
                disabled={off("shadow")}
                onCommit={(value) => {
                  if (value !== null)
                    set({ shadow: { ...shadow, [axis]: value } });
                }}
                {...live(onDraft, (value) => ({
                  shadow: { ...shadow, [axis]: value },
                }))}
              />
            ))}
          </FieldRow>
          <ValueField
            key={`${clip.id}:shadow-blur`}
            label="Softness"
            value={shadow.blur}
            unit="pixels"
            max={500}
            fps={fps}
            disabled={off("shadow")}
            tip="Shadow blur in composition pixels."
            onCommit={(blur) => {
              if (blur !== null) set({ shadow: { ...shadow, blur } });
            }}
            {...live(onDraft, (blur) => ({ shadow: { ...shadow, blur } }))}
          />
        </>
      )}
      <ValueField
        key={`${clip.id}:blur`}
        label="Blur"
        value={style.blur ?? null}
        unset={page.blur}
        unit="pixels"
        allowAuto
        max={500}
        fps={fps}
        disabled={off("blur")}
        tip={auto("Blur radius in composition pixels")}
        onReset={() => set({ blur: null })}
        onCommit={(blur) => set({ blur })}
        {...live(onDraft, (blur) => ({ blur }))}
      />
    </details>
  );
}
