import { z } from "zod";
import { RegionBoxSchema } from "./region.ts";

export const MASK_SHAPES = {
  rectangle: "Rectangle",
  ellipse: "Ellipse",
} as const;
export type MaskShape = keyof typeof MASK_SHAPES;
export const MAX_FEATHER = 2000;

/** Percentages keep four decimals, a millionth of the box. */
const percent = (fraction: number) => Number((fraction * 100).toFixed(4)) + 0;
const fraction = (value: number) => Number((value / 100).toFixed(6)) + 0;

export const MaskSchema = z.object({
  shape: z.enum(Object.keys(MASK_SHAPES) as [MaskShape, ...MaskShape[]]),
  box: RegionBoxSchema.overwrite((box) => ({
    x: fraction(percent(box.x)),
    y: fraction(percent(box.y)),
    width: fraction(percent(box.width)),
    height: fraction(percent(box.height)),
  })).describe(
    "What shows, in fractions of the clip's own box from its top left, before scale and position. An ellipse fills the box",
  ),
  feather: z
    .number()
    .min(0)
    .max(MAX_FEATHER)
    .overwrite((value) => (value < 2 ? 0 : Math.round(value)))
    .describe(
      "Soft edge in pixels: the fade from clear at the box's edge to solid this far inside it. 0 is a hard edge. An ellipse's fade is this wide at its left and right, and in proportion elsewhere",
    ),
});
export type Mask = z.output<typeof MaskSchema>;

/** A gradient's hard stop has no antialiasing, so an ellipse always fades over a pixel or so. */
const curveFeather = (feather: number) => Math.max(1.5, feather);

/** The CSS `mask` that draws it. Gradients draw with the element, so no frame waits for a load. */
export function maskCss({ shape, box, feather }: Mask) {
  if (shape === "ellipse") {
    const [rx, ry] = [percent(box.width) / 2, percent(box.height) / 2];
    const [cx, cy] = [percent(box.x) + rx, percent(box.y) + ry];
    const at = [rx, ry, cx, cy].map((value) => `${Number(value.toFixed(5))}%`);
    return `radial-gradient(ellipse ${at[0]} ${at[1]} at ${at[2]} ${at[3]}, #000 max(0%, 100% - ${curveFeather(feather)}px), transparent 100%)`;
  }
  const ramp = (direction: string, start: number, length: number) => {
    const from = percent(start);
    const to = Number((from + percent(length)).toFixed(4));
    const inset = `min(${Number((percent(length) / 2).toFixed(5))}%, ${feather}px)`;
    return `linear-gradient(to ${direction}, transparent ${from}%, #000 calc(${from}% + ${inset}), #000 calc(${to}% - ${inset}), transparent ${to}%)`;
  };
  // Chromium can leave the last layer uncut down the clip's own edge when it lands between pixels,
  // so that layer only covers the box's columns.
  const across = percent(box.width);
  const at = across < 100 ? (percent(box.x) / (100 - across)) * 100 : 0;
  return `${ramp("right", box.x, box.width)} intersect, ${ramp("bottom", box.y, box.height)} ${Number(at.toFixed(4))}% 0 / ${across}% 100% no-repeat`;
}

const NUMBER = String.raw`(-?\d+(?:\.\d+)?)`;
const ELLIPSE = new RegExp(
  `^radial-gradient\\(ellipse ${NUMBER}% ${NUMBER}% at ${NUMBER}% ${NUMBER}%, #000 max\\(0%, 100% - ${NUMBER}px\\)`,
);
const RAMP = new RegExp(
  `linear-gradient\\(to \\w+, transparent ${NUMBER}%.*?, ${NUMBER}px\\)\\), .*?, transparent ${NUMBER}%\\)`,
  "g",
);

/** Reads back a mask `maskCss` wrote. The caller checks it writes the same CSS again. */
export function readMask(css: string) {
  const ellipse = ELLIPSE.exec(css);
  if (ellipse) {
    const [rx, ry, cx, cy, feather] = ellipse.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
      number,
    ];
    return {
      shape: "ellipse",
      box: {
        x: fraction(cx - rx),
        y: fraction(cy - ry),
        width: fraction(rx * 2),
        height: fraction(ry * 2),
      },
      feather,
    };
  }
  const [across, down] = [...css.matchAll(RAMP)].map((ramp) =>
    ramp.slice(1).map(Number),
  );
  if (!across || !down) return undefined;
  return {
    shape: "rectangle",
    box: {
      x: fraction(across[0]!),
      y: fraction(down[0]!),
      width: fraction(across[2]! - across[0]!),
      height: fraction(down[2]! - down[0]!),
    },
    feather: across[1],
  };
}

/** The mask in pixels of a clip box this size, as the viewer's shader and the export draw it. */
export function maskPixels(
  { shape, box, feather }: Mask,
  size: { width: number; height: number },
) {
  const left = box.x * size.width;
  const top = box.y * size.height;
  const width = box.width * size.width;
  const height = box.height * size.height;
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    ...(shape === "ellipse"
      ? { shape, fade: Math.min(1, curveFeather(feather) / (width / 2)) }
      : {
          shape,
          across: Math.min(width / 2, feather),
          down: Math.min(height / 2, feather),
        }),
  };
}
