import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  CaretRight,
  TextAlignCenter,
  TextAlignLeft,
  TextAlignRight,
} from "@phosphor-icons/react";
import {
  TITLE_ALIGNMENTS,
  TITLE_MOTIONS,
  TITLE_POSITIONS,
  TITLE_WEIGHTS,
} from "../../../shared/timeline/schema";
import type {
  Clip,
  Fps,
  Title,
  TitleEdit,
} from "../../../shared/timeline/schema";
import { formatPercent } from "../../../shared/timeline/labels";
import { reachedByKeyboard, restoreMenuFocus } from "../../keymap";
import { SelectMenu } from "../../components/SelectMenu";
import { moveRadio } from "../../components/radioKeys";
import { FontMenu } from "./FontMenu";
import { ItalicToggle, RadiusRow } from "./LookRows";
import { showToast } from "../../workspace";
import { changedCss, commitLookPreview, previewLook } from "../preview";
import { editTimeline } from "../timeline";
import { PROJECT_FONT } from "../../../shared/fonts";
import { cornersCss } from "../../../shared/timeline/elementStyle";
import { editTitle } from "../../../shared/timeline/title";
import { parseField } from "./fields";
import { isKeyed } from "./Keyframes";
import { SHARED_TIP, ValueField } from "./ValueField";

const POSITION_LABELS: Record<Title["position"], string> = {
  "lower-left": "Lower left",
  "lower-center": "Lower centre",
  "lower-right": "Lower right",
  center: "Centre",
  top: "Top",
};
const MOTION_LABELS: Record<Title["in"]["preset"], string> = {
  none: "None",
  fade: "Fade",
  slide: "Slide",
  scale: "Scale",
  wipe: "Wipe",
};
const WEIGHT_LABELS: Record<Title["weight"], string> = {
  400: "Regular",
  500: "Medium",
  600: "Semibold",
  700: "Bold",
};
const ALIGN_ICONS = {
  left: TextAlignLeft,
  center: TextAlignCenter,
  right: TextAlignRight,
};
const ALIGN_LABELS: Record<Title["align"], string> = {
  left: "Align left",
  center: "Align centre",
  right: "Align right",
};
/** A plate switched on starts as the lower-third black the MCP examples use. */
const DEFAULT_PLATE = "#000000b3";
/** Shadow and stroke switched on start dark and soft enough to lift white words off footage. */
const DEFAULT_SHADOW: NonNullable<Title["shadow"]> = {
  color: "#000000b3",
  blur: 12,
};
const DEFAULT_STROKE: NonNullable<Title["stroke"]> = {
  color: "#000000",
  width: 3,
};
/** The inline CSS that draws what a drag can change of a title's look, over the title stylesheet. */
const titleCss = (title: Title): Record<string, string | null> => ({
  "font-size": `${title.size}px`,
  color: title.color,
  background: title.plate,
  "border-radius": title.radius === null ? null : cornersCss(title.radius),
  "text-shadow":
    title.shadow && `0 .06em ${title.shadow.blur}px ${title.shadow.color}`,
  "-webkit-text-stroke":
    title.stroke && `${2 * title.stroke.width}px ${title.stroke.color}`,
});
/** A title's font size in composition pixels. */
export const TITLE_SIZE = { min: 8, max: 2000 };
const MAX_MOTION_FRAMES = 100_000;
const MAX_SHADOW_BLUR = 200;
const MAX_STROKE_WIDTH = 100;

export function Row({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="inspector-field">
      <span className="inspector-label">{label}</span>
      <div className="inspector-value">{children}</div>
    </div>
  );
}

/** Typed text that commits once, on Enter or on leaving the field. Escape puts the value back. */
export function DraftField({
  label,
  value,
  disabled,
  className,
  parse,
  onCommit,
}: {
  label: string;
  value: string;
  disabled: boolean;
  className?: string;
  /** The canonical value, or throws with what to type instead. */
  parse(text: string): string;
  onCommit(value: string): void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  return (
    <input
      type="text"
      aria-label={label}
      className={className}
      spellCheck={false}
      disabled={disabled}
      value={draft ?? value}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        const typed = cancelled.current ? null : draft;
        cancelled.current = false;
        setDraft(null);
        if (typed === null) return;
        try {
          const next = parse(typed);
          if (next !== value) onCommit(next);
        } catch (error) {
          showToast(error instanceof Error ? error.message : String(error));
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") event.stopPropagation();
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        cancelled.current = event.key === "Escape";
        // Leaving the field returns Space, undo and the other shortcuts to the editor.
        event.currentTarget.blur();
      }}
    />
  );
}

const parseHex = (text: string) => {
  const hex = text.trim().replace(/^#?/, "#").toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(hex))
    throw new Error("Enter a colour as six hex digits, such as #7fc8c2.");
  return hex;
};

type ColourProps = {
  label: string;
  value: string;
  /** Several clips have different colours: picking one sets them all. */
  mixed?: boolean;
  disabled: boolean;
  onCommit(hex: string): void;
};

/**
 * The system colour picker behind a swatch, with the same colour as typed hex. The picker reports
 * every colour it passes over; only the one it closes on is committed, so a pick is one edit.
 */
export function ColourSwatch({
  label,
  value,
  mixed = false,
  disabled,
  onCommit,
  onPreview,
}: ColourProps & {
  onPreview?(hex: string | null): void;
}) {
  const swatch = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState<string | null>(null);
  const commit = useRef(onCommit);
  commit.current = onCommit;
  const preview = useRef(onPreview);
  preview.current = onPreview;
  const saved = useRef<string | null>(value);
  saved.current = mixed ? null : value;
  useEffect(() => {
    const input = swatch.current;
    if (!input) return;
    // React's onChange is the input event; the picker's own change event marks the final colour.
    const change = () => {
      setPicking(null);
      if (input.value !== saved.current?.toLowerCase())
        commit.current(input.value);
      else preview.current?.(null);
      // A colour picked with the pointer hands the transport keys back, as a toggle click does.
      if (!reachedByKeyboard(input)) restoreMenuFocus(null);
    };
    input.addEventListener("change", change);
    return () => input.removeEventListener("change", change);
  }, []);
  return (
    <input
      ref={swatch}
      type="color"
      className="inspector-swatch"
      aria-label={label}
      disabled={disabled}
      data-mixed={(mixed && picking === null) || undefined}
      value={picking ?? value}
      onChange={(event) => {
        if (event.nativeEvent.type !== "input") return;
        const hex =
          event.target.value === value.toLowerCase()
            ? null
            : event.target.value;
        setPicking(hex);
        onPreview?.(hex);
      }}
      onKeyDown={(event) => event.stopPropagation()}
    />
  );
}

export function ColourFields({
  label,
  value,
  mixed,
  disabled,
  onCommit,
  onPreview,
}: ColourProps & {
  onPreview?(hex: string | null): void;
}) {
  return (
    <>
      <ColourSwatch
        label={label}
        value={value}
        mixed={mixed}
        disabled={disabled}
        onCommit={onCommit}
        onPreview={onPreview}
      />
      <DraftField
        label={`${label} hex`}
        value={mixed ? "Mixed" : value}
        disabled={disabled}
        parse={parseHex}
        onCommit={onCommit}
      />
    </>
  );
}

/** The look several titles can share. A field left out differs between them and reads Mixed. */
export type TitleLook = Partial<
  Pick<
    Title,
    "font" | "weight" | "italic" | "size" | "color" | "align" | "position"
  >
>;

/**
 * A title edit as its clip takes it. A position preset is a place on the picture, so an earlier
 * drag away from one is dropped; Position keyframes stay, and play from the new place.
 */
export const titleChange = (clip: Clip, title: TitleEdit) => ({
  title,
  ...(title.position && !isKeyed(clip, "position") && { x: null, y: null }),
});

/** The rows that one title and a selection of titles both have. */
export function TitleLookRows({
  projectId,
  look,
  fonts,
  fps,
  disabled,
  onEdit,
  onDraft,
  onScale,
}: {
  projectId: string;
  look: TitleLook;
  fonts: readonly string[];
  fps: Fps;
  disabled: boolean;
  onEdit(change: TitleEdit): void;
  onDraft?(change: TitleEdit | null): void;
  /** Resizes titles of different sizes by one ratio. */
  onScale?(ratio: number): void;
}) {
  return (
    <>
      <Row label="Font">
        <FontMenu
          projectId={projectId}
          value={look.font ?? null}
          mixed={look.font === undefined}
          fonts={fonts}
          unset="Default"
          shown={fonts.includes(PROJECT_FONT) ? PROJECT_FONT : "Inter"}
          disabled={disabled}
          onChange={(font) => onEdit({ font })}
        />
      </Row>
      <Row label="Weight">
        <SelectMenu
          label="Weight"
          value={look.weight === undefined ? "" : String(look.weight)}
          placeholder="Mixed"
          disabled={disabled}
          options={TITLE_WEIGHTS.map((weight) => ({
            value: String(weight),
            label: WEIGHT_LABELS[weight],
          }))}
          onChange={(value) => {
            const weight = TITLE_WEIGHTS.find(
              (weight) => String(weight) === value,
            );
            if (weight) onEdit({ weight });
          }}
        />
        <ItalicToggle
          value={look.italic ?? null}
          unset={false}
          disabled={disabled}
          onChange={(italic) => onEdit({ italic: !!italic })}
        />
      </Row>
      <ValueField
        label="Size"
        value={look.size ?? null}
        mixed={look.size === undefined}
        shift={onScale && { unit: "percent", from: 1, onCommit: onScale }}
        unit="pixels"
        {...TITLE_SIZE}
        fps={fps}
        disabled={disabled}
        tip={
          look.size === undefined
            ? SHARED_TIP
            : "Font size in composition pixels. Drag the label or use Up/Down. Shift for 10 pixels."
        }
        onCommit={(size) => {
          if (size === null) return;
          const whole = Math.round(size);
          if (whole !== look.size) onEdit({ size: whole });
          else onDraft?.(null);
        }}
        onPreview={(size) => onDraft?.({ size })}
        onCancel={() => onDraft?.(null)}
      />
      <Row label="Colour">
        <ColourFields
          label="Colour"
          value={look.color ?? "#ffffff"}
          mixed={look.color === undefined}
          disabled={disabled}
          onCommit={(color) => onEdit({ color })}
          onPreview={(color) => onDraft?.(color === null ? null : { color })}
        />
      </Row>
      <Row label="Align">
        <div
          className="inspector-segments"
          role="radiogroup"
          aria-label="Align"
          onKeyDown={moveRadio}
        >
          {TITLE_ALIGNMENTS.map((align) => {
            const Icon = ALIGN_ICONS[align];
            return (
              <button
                key={align}
                type="button"
                role="radio"
                aria-checked={look.align === align}
                tabIndex={
                  align === (look.align ?? TITLE_ALIGNMENTS[0]) ? 0 : -1
                }
                aria-label={ALIGN_LABELS[align]}
                data-tip={ALIGN_LABELS[align]}
                disabled={disabled}
                onClick={() => {
                  if (look.align !== align) onEdit({ align });
                }}
              >
                <Icon size={14} aria-hidden />
              </button>
            );
          })}
        </div>
      </Row>
      <Row label="Position">
        <SelectMenu
          label="Position"
          value={look.position ?? ""}
          placeholder="Mixed"
          disabled={disabled}
          options={TITLE_POSITIONS.map((position) => ({
            value: position,
            label: POSITION_LABELS[position],
          }))}
          onChange={(position) => {
            if (position) onEdit({ position });
          }}
        />
      </Row>
    </>
  );
}

/**
 * A title's look and motion. Every control sends one `setClip.title` change, so each is one undo
 * step. `fonts` are the families the project declares; a title can use no other.
 */
export function TitleSection({
  projectId,
  clip,
  fps,
  fonts,
  disabled,
  open,
  onToggle,
}: {
  projectId: string;
  clip: Clip;
  fps: Fps;
  fonts: readonly string[];
  disabled: boolean;
  open: boolean;
  onToggle(open: boolean): void;
}) {
  const title = clip.title;
  const edit = (title: TitleEdit) => {
    void commitLookPreview(() =>
      editTimeline(projectId, "Edit title", () => [
        { type: "setClip", clipId: clip.id, ...titleChange(clip, title) },
      ]),
    );
  };
  /** Draws a value on the picture while it is dragged; null puts the saved look back. */
  const draft = (change: TitleEdit | null) =>
    title &&
    previewLook(
      clip.id,
      null,
      change && changedCss(titleCss(title), titleCss(editTitle(title, change))),
    );
  const cancel = () => draft(null);
  const plateRadius = { value: title ? title.size / 10 : undefined };
  return (
    <details
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
      className="inspector-section inspector-title"
    >
      <summary>
        <CaretRight size={10} aria-hidden />
        Title
      </summary>
      {!title ? (
        <p className="inspector-reason">{clip.sourceRestrictions?.title}</p>
      ) : (
        <>
          <TitleLookRows
            key={clip.id}
            projectId={projectId}
            look={title}
            fonts={fonts}
            fps={fps}
            disabled={disabled}
            onEdit={edit}
            onDraft={draft}
          />
          <Row label="Plate">
            <input
              type="checkbox"
              aria-label="Plate"
              checked={title.plate !== null}
              disabled={disabled}
              onChange={(event) =>
                edit({ plate: event.target.checked ? DEFAULT_PLATE : null })
              }
              onKeyDown={(event) => event.stopPropagation()}
            />
            {title.plate !== null && (
              <AlphaColourFields
                key={clip.id}
                label="Plate"
                value={title.plate}
                disabled={disabled}
                onCommit={(plate) => edit({ plate })}
                onPreview={(plate) => draft(plate === null ? null : { plate })}
              />
            )}
          </Row>
          {title.plate !== null && (
            <RadiusRow
              key={`${clip.id}:radius`}
              value={title.radius}
              unset={[plateRadius, plateRadius, plateRadius, plateRadius]}
              fps={fps}
              disabled={disabled}
              tip="Plate corner radius in composition pixels. Dimmed, it is a tenth of the font size. Type auto or double-click the label to go back to that."
              onCommit={(radius) => edit({ radius })}
              onPreview={(radius) => draft({ radius })}
              onCancel={cancel}
            />
          )}
          <Row label="Shadow">
            <input
              type="checkbox"
              aria-label="Shadow"
              checked={title.shadow !== null}
              disabled={disabled}
              onChange={(event) =>
                edit({ shadow: event.target.checked ? DEFAULT_SHADOW : null })
              }
              onKeyDown={(event) => event.stopPropagation()}
            />
            {title.shadow !== null && (
              <AlphaColourFields
                key={clip.id}
                label="Shadow"
                value={title.shadow.color}
                disabled={disabled}
                onCommit={(color) =>
                  title.shadow && edit({ shadow: { ...title.shadow, color } })
                }
                onPreview={(color) =>
                  draft(
                    color === null || !title.shadow
                      ? null
                      : { shadow: { ...title.shadow, color } },
                  )
                }
              />
            )}
          </Row>
          {title.shadow !== null && (
            <ValueField
              key={`${clip.id}:shadow-blur`}
              label="Blur"
              value={title.shadow.blur}
              unit="pixels"
              min={0}
              max={MAX_SHADOW_BLUR}
              fps={fps}
              disabled={disabled}
              tip="Shadow blur in composition pixels. Drag the label or use Up/Down. Shift for 10 pixels."
              onCommit={(blur) => {
                if (blur === null || !title.shadow) return;
                const whole = Math.round(blur);
                if (whole !== title.shadow.blur)
                  edit({ shadow: { ...title.shadow, blur: whole } });
                else cancel();
              }}
              onPreview={(blur) =>
                title.shadow && draft({ shadow: { ...title.shadow, blur } })
              }
              onCancel={cancel}
            />
          )}
          <Row label="Stroke">
            <input
              type="checkbox"
              aria-label="Stroke"
              checked={title.stroke !== null}
              disabled={disabled}
              onChange={(event) =>
                edit({ stroke: event.target.checked ? DEFAULT_STROKE : null })
              }
              onKeyDown={(event) => event.stopPropagation()}
            />
            {title.stroke !== null && (
              <ColourFields
                key={clip.id}
                label="Stroke colour"
                value={title.stroke.color}
                disabled={disabled}
                onCommit={(color) =>
                  title.stroke && edit({ stroke: { ...title.stroke, color } })
                }
                onPreview={(color) =>
                  draft(
                    color === null || !title.stroke
                      ? null
                      : { stroke: { ...title.stroke, color } },
                  )
                }
              />
            )}
          </Row>
          {title.stroke !== null && (
            <ValueField
              key={`${clip.id}:stroke-width`}
              label="Width"
              value={title.stroke.width}
              unit="pixels"
              min={1}
              max={MAX_STROKE_WIDTH}
              fps={fps}
              disabled={disabled}
              tip="Stroke thickness outside the letters in composition pixels. Drag the label or use Up/Down. Shift for 10 pixels."
              onCommit={(width) => {
                if (width === null || !title.stroke) return;
                const whole = Math.round(width);
                if (whole !== title.stroke.width)
                  edit({ stroke: { ...title.stroke, width: whole } });
                else cancel();
              }}
              onPreview={(width) =>
                title.stroke && draft({ stroke: { ...title.stroke, width } })
              }
              onCancel={cancel}
            />
          )}
          {(["in", "out"] as const).map((edge) => (
            <ValueField
              key={`${clip.id}:${edge}`}
              label={edge === "in" ? "In" : "Out"}
              value={title[edge].frames}
              unit="timecode"
              max={MAX_MOTION_FRAMES}
              fps={fps}
              disabled={disabled || title[edge].preset === "none"}
              before={
                <SelectMenu
                  label={edge === "in" ? "In preset" : "Out preset"}
                  value={title[edge].preset}
                  disabled={disabled}
                  options={TITLE_MOTIONS.map((preset) => ({
                    value: preset,
                    label: MOTION_LABELS[preset],
                  }))}
                  onChange={(preset) => edit({ [edge]: { preset } })}
                />
              }
              onCommit={(frames) => {
                if (frames !== null) edit({ [edge]: { frames } });
              }}
            />
          ))}
        </>
      )}
    </details>
  );
}

/** One `#rrggbbaa` value, such as a plate: the colour and its opacity are edited apart. */
export function AlphaColourFields({
  label,
  value,
  disabled,
  onCommit,
  onPreview,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onCommit(value: string): void;
  onPreview?(value: string | null): void;
}) {
  const colour = value.slice(0, 7);
  const alpha = value.slice(7);
  return (
    <>
      <ColourFields
        label={`${label} colour`}
        value={colour}
        disabled={disabled}
        onCommit={(next) => onCommit(`${next}${alpha}`)}
        onPreview={
          onPreview && ((next) => onPreview(next && `${next}${alpha}`))
        }
      />
      <DraftField
        label={`${label} opacity`}
        className="inspector-alpha"
        value={formatPercent(
          Math.round((Number.parseInt(alpha, 16) / 255) * 100) / 100,
        )}
        disabled={disabled}
        parse={(text) => {
          const opacity = parseField(text, "percent", { num: 1, den: 1 });
          if (opacity > 1) throw new Error(`${label} opacity stops at 100%.`);
          return formatPercent(Math.round(opacity * 100) / 100);
        }}
        onCommit={(percent) =>
          onCommit(
            `${colour}${Math.round((Number.parseFloat(percent) / 100) * 255)
              .toString(16)
              .padStart(2, "0")}`,
          )
        }
      />
    </>
  );
}
