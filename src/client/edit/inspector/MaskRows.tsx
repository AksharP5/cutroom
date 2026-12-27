import {
  MASK_SHAPES,
  MAX_FEATHER,
  maskCss,
} from "../../../shared/timeline/mask";
import type { Mask, MaskShape } from "../../../shared/timeline/mask";
import type { Clip, Fps } from "../../../shared/timeline/schema";
import { commitLookPreview, previewLook } from "../preview";
import { usePageLook } from "./pageLook";
import { editTimeline } from "../timeline";
import { Segments } from "./RegionSection";
import { Row } from "./TitleSection";
import { FieldRow, ValueCell, ValueField } from "./ValueField";

const SMALLEST = 0.01;
const SHAPES = [
  { value: "none", label: "None" },
  ...(Object.keys(MASK_SHAPES) as MaskShape[]).map((value) => ({
    value,
    label: MASK_SHAPES[value],
  })),
] as const;
const CELLS = [
  { key: "x", axis: "X", label: "Mask left" },
  { key: "y", axis: "Y", label: "Mask top" },
  { key: "width", axis: "W", label: "Mask width" },
  { key: "height", axis: "H", label: "Mask height" },
] as const;

/** A centred square four fifths of the clip's shorter side, so an ellipse starts as a circle. */
function firstMask(
  shape: MaskShape,
  frame: { width: number; height: number },
): Mask {
  const shorter = Math.min(frame.width, frame.height);
  const width = Math.max(SMALLEST, (shorter * 0.8) / frame.width);
  const height = Math.max(SMALLEST, (shorter * 0.8) / frame.height);
  return {
    shape,
    box: { x: (1 - width) / 2, y: (1 - height) / 2, width, height },
    feather: Math.min(MAX_FEATHER, Math.round(shorter / 20)),
  };
}

/** The box with one value changed: a new width or height keeps its centre while it fits. */
function resized(box: Mask["box"], key: keyof Mask["box"], value: number) {
  if (key === "x" || key === "y") return { ...box, [key]: value };
  const start = key === "width" ? "x" : "y";
  const middle = box[start] + box[key] / 2;
  return {
    ...box,
    [key]: value,
    [start]: Math.min(1 - value, Math.max(0, middle - value / 2)),
  };
}

/** Composite's Mask rows: the rectangle or ellipse of the clip that shows, and its soft edge. */
export function MaskRows({
  projectId,
  open,
  clip,
  frame = { width: 1920, height: 1080 },
  fps,
  disabled,
}: {
  projectId: string;
  open: boolean;
  clip: Clip;
  /** The composition's size, once the page has declared one. */
  frame?: { width: number; height: number };
  fps: Fps;
  disabled: boolean;
}) {
  const { mask } = clip.style;
  const page = usePageLook(clip.id, null, open && !mask);
  const box = {
    width: clip.style.width || page.width.value || frame.width,
    height: clip.style.height || page.height.value || frame.height,
  };
  const edit = (next: Mask | null, label = "Edit mask") =>
    void commitLookPreview(() =>
      editTimeline(projectId, label, () => [
        { type: "setClip", clipId: clip.id, style: { mask: next } },
      ]),
    );
  const field = (change: (value: number) => Mask) => ({
    onPreview: (value: number) =>
      previewLook(clip.id, null, { mask: maskCss(change(value)) }),
    onCancel: () => previewLook(clip.id, null, null),
    onCommit: (value: number | null) => {
      if (value !== null) edit(change(value));
    },
  });
  return (
    <>
      <Row label="Mask">
        <Segments
          label="Mask"
          options={SHAPES}
          value={mask?.shape ?? "none"}
          disabled={disabled}
          onChange={(shape) =>
            shape === "none"
              ? edit(null, "Remove mask")
              : edit(mask ? { ...mask, shape } : firstMask(shape, box))
          }
        />
      </Row>
      {mask && (
        <>
          <FieldRow label="Mask box" disabled={disabled}>
            {CELLS.map(({ key, axis, label }) => (
              <ValueCell
                key={`${clip.id}:${key}`}
                axis={axis}
                label={label}
                value={mask.box[key]}
                unit="percent"
                min={key === "x" || key === "y" ? 0 : SMALLEST}
                max={
                  key === "x"
                    ? 1 - mask.box.width
                    : key === "y"
                      ? 1 - mask.box.height
                      : 1
                }
                fps={fps}
                disabled={disabled}
                tip="A share of the clip's own box, before Scale and Position."
                {...field((value) => ({
                  ...mask,
                  box: resized(mask.box, key, value),
                }))}
              />
            ))}
          </FieldRow>
          <ValueField
            key={`${clip.id}:feather`}
            label="Soft edge"
            value={mask.feather}
            unit="pixels"
            min={0}
            max={MAX_FEATHER}
            fps={fps}
            disabled={disabled}
            tip="How far the edge fades, inward from the mask box."
            {...field((feather) => ({ ...mask, feather }))}
          />
        </>
      )}
    </>
  );
}
