import { z } from "zod";
import { MaskSchema, maskCss } from "./mask.ts";
import { localMediaPath, mediaKind } from "../media.ts";
import type { ClipKind } from "./schema.ts";

/**
 * The look of any visual clip, written as inline CSS on the clip's own element. Every value is a
 * number, a closed set, a strict pattern or the path of an image in the project, so none can carry
 * markup, a remote address or an expression.
 */

/** A family the project declares with @font-face; no quote, backslash or markup can pass. */
export const fontFamily = z
  .string()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,98}[A-Za-z0-9])?$/,
    "A font family uses letters, digits, spaces, hyphens and underscores.",
  );
const colour = z
  .string()
  .regex(
    /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/,
    "Use a colour as #rrggbb, or #rrggbbaa with alpha.",
  )
  .overwrite((value) => value.toLowerCase());
/** Canonical at the given decimals, so a value reads back exactly as it was written. */
const number = (min: number, max: number, decimals: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .overwrite((value) => Number(value.toFixed(decimals)) + 0);
const pixels = (min: number, max: number) => number(min, max, 2);

export const STYLE_WEIGHTS = [
  100, 200, 300, 400, 500, 600, 700, 800, 900,
] as const;
export const STYLE_ALIGNMENTS = ["left", "center", "right", "justify"] as const;
export const STYLE_CASES = [
  "none",
  "uppercase",
  "lowercase",
  "capitalize",
] as const;
export const STYLE_FITS = [
  "contain",
  "cover",
  "fill",
  "none",
  "scale-down",
] as const;

/** How a clip mixes with the picture beneath it: the inspector's name and the CSS that draws it. */
export const BLEND_MODES = {
  screen: { label: "Screen", css: "screen" },
  add: { label: "Add", css: "plus-lighter" },
  lighten: { label: "Lighten", css: "lighten" },
  "color-dodge": { label: "Colour dodge", css: "color-dodge" },
  multiply: { label: "Multiply", css: "multiply" },
  darken: { label: "Darken", css: "darken" },
  "color-burn": { label: "Colour burn", css: "color-burn" },
  overlay: { label: "Overlay", css: "overlay" },
  "soft-light": { label: "Soft light", css: "soft-light" },
  "hard-light": { label: "Hard light", css: "hard-light" },
  difference: { label: "Difference", css: "difference" },
} as const;
export type BlendMode = keyof typeof BLEND_MODES;
export const BLEND_NAMES = Object.keys(BLEND_MODES) as [
  BlendMode,
  ...BlendMode[],
];

export const GRADIENT_SHAPES = ["ellipse", "circle"] as const;
export const GRADIENT_SIZES = [
  "closest-side",
  "closest-corner",
  "farthest-side",
  "farthest-corner",
] as const;
export const MAX_GRADIENT_COLOURS = 12;
const angle = number(0, 360, 2);
const direction = angle.describe(
  "Degrees: 0 runs bottom to top, 90 left to right, 180 top to bottom",
);
const spread = {
  repeat: z
    .boolean()
    .default(false)
    .describe("Start over past the last colour, for stripes and rings"),
  stops: z
    .array(
      z.object({
        color: colour,
        position: number(0, 100, 2).describe("Percent along the gradient"),
      }),
    )
    .min(2)
    .max(MAX_GRADIENT_COLOURS)
    .overwrite((stops) => stops.toSorted((a, b) => a.position - b.position)),
};
const centre = {
  x: number(0, 100, 2).default(50).describe("Centre, percent across the box"),
  y: number(0, 100, 2).default(50).describe("Centre, percent down the box"),
};
const anyGradient = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("linear"),
    angle: direction.default(180),
    ...spread,
  }),
  z.object({
    type: z.literal("radial"),
    shape: z.enum(GRADIENT_SHAPES).default("ellipse"),
    size: z
      .enum(GRADIENT_SIZES)
      .default("farthest-corner")
      .describe("What the last colour reaches"),
    ...centre,
    ...spread,
  }),
  z.object({
    type: z.literal("conic"),
    angle: angle
      .default(0)
      .describe("Degrees clockwise from the top where the first colour starts"),
    ...centre,
    ...spread,
  }),
]);
export type Gradient = z.infer<typeof anyGradient>;
/** Strict, so a `type` it would ignore is refused instead. */
const plainGradient = z.strictObject({
  from: colour,
  to: colour,
  angle: direction,
});
/** Two colours from end to end keep their short form, so each gradient has one form. */
const gradient = z.union([plainGradient, anyGradient]).overwrite((value) => {
  if (!("type" in value) || value.type !== "linear" || value.repeat)
    return value;
  const [from, to, ...more] = value.stops;
  return from?.position === 0 && to?.position === 100 && !more.length
    ? { from: from.color, to: to.color, angle: value.angle }
    : value;
});
/** A gradient fill with every setting spelled out. */
export const wholeGradient = (fill: z.infer<typeof gradient>): Gradient =>
  "type" in fill
    ? fill
    : {
        type: "linear",
        angle: fill.angle,
        repeat: false,
        stops: [
          { color: fill.from, position: 0 },
          { color: fill.to, position: 100 },
        ],
      };
export function gradientCss(fill: z.infer<typeof gradient>) {
  if (!("type" in fill))
    return `linear-gradient(${fill.angle}deg, ${fill.from}, ${fill.to})`;
  const start =
    fill.type === "linear"
      ? `${fill.angle}deg`
      : fill.type === "radial"
        ? `${fill.shape} ${fill.size} at ${fill.x}% ${fill.y}%`
        : `from ${fill.angle}deg at ${fill.x}% ${fill.y}%`;
  return `${fill.repeat ? "repeating-" : ""}${fill.type}-gradient(${[
    start,
    ...fill.stops.map(({ color, position }) => `${color} ${position}%`),
  ].join(", ")})`;
}

/** Each fit's `background-size`. */
const IMAGE_SIZES = {
  cover: "cover",
  contain: "contain",
  fill: "100% 100%",
  none: "auto",
} as const;
export const IMAGE_FITS = Object.keys(IMAGE_SIZES) as [
  keyof typeof IMAGE_SIZES,
  ...(keyof typeof IMAGE_SIZES)[],
];
/** Strict, so a gradient's fields are refused instead of ignored. */
const image = z.strictObject({
  src: z
    .string()
    .max(2_000)
    .overwrite((src) =>
      src.replace(
        /[\s"'()]/g,
        (char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
      ),
    )
    .refine(
      (src) =>
        !/^\/|[\\?#]/.test(src) &&
        mediaKind(localMediaPath("index.html", src) ?? "")?.kind === "image",
      "Use the path of an image in the project, with # and ? percent-encoded.",
    )
    .describe(
      "An image in the project, as the composition writes its path from its own folder: assets/paper.jpg in index.html, ../assets/paper.jpg in compositions/scene.html",
    ),
  fit: z
    .enum(IMAGE_FITS)
    .default("cover")
    .describe(
      "cover fills the box and crops, contain shows all of it, fill stretches it, none keeps its own size",
    ),
  x: number(0, 100, 2)
    .default(50)
    .describe("Percent: 0 lines up the left edges, 100 the right"),
  y: number(0, 100, 2)
    .default(50)
    .describe("Percent: 0 lines up the top edges, 100 the bottom"),
  repeat: z
    .boolean()
    .default(false)
    .describe("Tile it across the box, for textures"),
});
export type ImageFill = z.infer<typeof image>;
const imageCss = ({ src, fit, x, y, repeat }: ImageFill) =>
  `url("${src}") ${x}% ${y}% / ${IMAGE_SIZES[fit]} ${repeat ? "repeat" : "no-repeat"}`;
/** An image fill read from the CSS `imageCss` writes; the schema judges its values. */
export function readImageCss(css: string) {
  const [, src, x, y, size, repeat] =
    /^url\("([^"]*)"\) (\S+)% (\S+)% \/ (.+) (repeat|no-repeat)$/.exec(css) ??
    [];
  return src === undefined
    ? undefined
    : {
        src,
        fit: IMAGE_FITS.find((fit) => IMAGE_SIZES[fit] === size),
        x: Number(x),
        y: Number(y),
        repeat: repeat === "repeat",
      };
}

const shadow = z.object({
  x: pixels(-2000, 2000),
  y: pixels(-2000, 2000),
  blur: pixels(0, 500),
  color: colour,
});

const line = z.object({ color: colour, width: pixels(0, 500) });
const corner = pixels(0, 10_000);
export const CornersSchema = z
  .union([corner, z.tuple([corner, corner, corner, corner])])
  .overwrite((value) =>
    Array.isArray(value) && value.every((radius) => radius === value[0])
      ? value[0]
      : value,
  )
  .describe(
    "Corner radius in pixels, or four: [top left, top right, bottom right, bottom left]",
  );
export type Corners = z.infer<typeof CornersSchema>;
export const cornersCss = (corners: Corners) =>
  [corners]
    .flat()
    .map((radius) => `${radius}px`)
    .join(" ");

const fields = {
  fontFamily: fontFamily.describe(
    "A font family the project declares with @font-face (timeline.fonts)",
  ),
  fontSize: pixels(1, 2000).describe("Font size in composition pixels"),
  fontWeight: z.union(STYLE_WEIGHTS.map((weight) => z.literal(weight))),
  italic: z
    .boolean()
    .describe(
      "Slanted letters; false sets them upright whatever the page says",
    ),
  letterSpacing: number(-1, 2, 3).describe(
    "Tracking in em: 0.05 adds 5% of the font size between letters",
  ),
  lineHeight: number(0.5, 5, 3).describe(
    "Leading as a multiple of the font size",
  ),
  color: colour.describe("Text colour"),
  textAlign: z.enum(STYLE_ALIGNMENTS),
  textTransform: z
    .enum(STYLE_CASES)
    .describe("Letter case; none shows the words as written"),
  stroke: line.describe(
    "Outline around the letters: colour, and width outside them in pixels. Width 0 removes one the composition's styles draw",
  ),
  fill: z
    .union([colour, gradient, image])
    .describe(
      "Background: a colour, a linear gradient of two colours {from, to, angle}, any gradient {type, stops}, or an image {src, fit}. Replaces any inline background",
    ),
  border: line.describe(
    "Line just inside the box's edge, following its corners, without moving anything: colour, and width in pixels. Width 0 hides one the composition's styles draw",
  ),
  borderRadius: CornersSchema,
  shadow: shadow.describe(
    "Drop shadow following what the clip draws (letters, a rounded box, an image's alpha): offset, blur in pixels, colour with optional alpha",
  ),
  blur: pixels(0, 500).describe("Gaussian blur radius in pixels"),
  width: pixels(0, 100_000).describe("Layout width in composition pixels"),
  height: pixels(0, 100_000).describe("Layout height in composition pixels"),
  objectFit: z
    .enum(STYLE_FITS)
    .describe("How a video or image fills its box; video and image clips only"),
  blend: z
    .enum(BLEND_NAMES)
    .describe(
      "How the clip mixes with the picture on the tracks beneath it: screen or add for light leaks, flares and sparks shot on black, multiply for ink and paper on white, overlay or soft-light for texture and contrast. null draws it normally. Titles take it too",
    ),
  mask: MaskSchema.describe(
    "Shows only a rectangle or ellipse of the clip, with a soft edge: {shape, box, feather}, all three each time. Use it for a round camera over a screen recording. null shows the whole clip",
  ),
};

export const ElementStyleSchema = z.object(fields).partial();

/** A style change: fields left out keep their values, and null removes one. */
export const ElementStyleEditSchema = z
  .object({
    fontFamily: fields.fontFamily.nullable(),
    fontSize: fields.fontSize.nullable(),
    fontWeight: fields.fontWeight.nullable(),
    italic: fields.italic.nullable(),
    letterSpacing: fields.letterSpacing.nullable(),
    lineHeight: fields.lineHeight.nullable(),
    color: fields.color.nullable(),
    textAlign: fields.textAlign.nullable(),
    textTransform: fields.textTransform.nullable(),
    stroke: fields.stroke.nullable(),
    fill: fields.fill.nullable(),
    border: fields.border.nullable(),
    borderRadius: fields.borderRadius.nullable(),
    shadow: fields.shadow.nullable(),
    blur: fields.blur.nullable(),
    width: fields.width.nullable(),
    height: fields.height.nullable(),
    objectFit: fields.objectFit.nullable(),
    blend: fields.blend.nullable(),
    mask: fields.mask.nullable(),
  })
  .partial();

export type ElementStyle = z.infer<typeof ElementStyleSchema>;
export type ElementStyleEdit = z.infer<typeof ElementStyleEditSchema>;
export type StyleField = keyof ElementStyle;

/** Fields that style words, which only element clips hold. */
export const TEXT_STYLE_FIELDS = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "italic",
  "letterSpacing",
  "lineHeight",
  "color",
  "textAlign",
  "textTransform",
  "stroke",
] as const satisfies readonly StyleField[];

/** Whether a clip of this kind takes a style field: words need a text element, a fit a picture. */
export const takesStyleField = (kind: ClipKind, field: string) =>
  TEXT_STYLE_FIELDS.some((text) => text === field)
    ? kind === "element"
    : field === "objectFit"
      ? kind === "video" || kind === "image"
      : kind !== "audio" && kind !== "voiceover";

/** The style with the edit applied; null removes a field. */
export function editStyle(
  style: ElementStyle,
  edit: ElementStyleEdit,
): ElementStyle {
  const next: Record<string, unknown> = { ...style };
  for (const [field, value] of Object.entries(edit))
    if (value === null) delete next[field];
    else if (value !== undefined) next[field] = value;
  return ElementStyleSchema.parse(next);
}

/**
 * The inline CSS declarations a style writes; null leaves a property unset. Shadow and blur share
 * `filter`, so the browser draws the shadow first and blurs it with the clip.
 *
 * A stroke is drawn twice as wide beneath the letters, so its outer half is the outline. A border is
 * an inset `outline`, which takes no room, over an authored `border` that keeps its room unseen.
 */
export function styleDeclarations(style: ElementStyle) {
  const px = (value: number | undefined) =>
    value === undefined ? null : `${value}px`;
  const { fill, shadow, stroke, border, borderRadius } = style;
  const filter = [
    shadow &&
      `drop-shadow(${shadow.x}px ${shadow.y}px ${shadow.blur}px ${shadow.color})`,
    style.blur !== undefined && `blur(${style.blur}px)`,
  ].filter(Boolean);
  return {
    "font-family":
      style.fontFamily === undefined
        ? null
        : `"${style.fontFamily}", sans-serif`,
    "font-size": px(style.fontSize),
    "font-weight":
      style.fontWeight === undefined ? null : String(style.fontWeight),
    "font-style":
      style.italic === undefined ? null : style.italic ? "italic" : "normal",
    "letter-spacing":
      style.letterSpacing === undefined ? null : `${style.letterSpacing}em`,
    "line-height":
      style.lineHeight === undefined ? null : String(style.lineHeight),
    color: style.color ?? null,
    "text-align": style.textAlign ?? null,
    "text-transform": style.textTransform ?? null,
    "-webkit-text-stroke": stroke
      ? `${Number((2 * stroke.width).toFixed(2))}px ${stroke.color}`
      : null,
    "paint-order": stroke ? "stroke fill" : null,
    background:
      fill === undefined
        ? null
        : typeof fill === "string"
          ? fill
          : "src" in fill
            ? imageCss(fill)
            : gradientCss(fill),
    "border-color": border ? "transparent" : null,
    outline: border ? `${border.width}px solid ${border.color}` : null,
    "outline-offset": border ? `${0 - border.width}px` : null,
    "border-radius":
      borderRadius === undefined ? null : cornersCss(borderRadius),
    filter: filter.length ? filter.join(" ") : null,
    width: px(style.width),
    height: px(style.height),
    "object-fit": style.objectFit ?? null,
    "mix-blend-mode": style.blend ? BLEND_MODES[style.blend].css : null,
    mask: style.mask ? maskCss(style.mask) : null,
  };
}
export type StyleProperty = keyof ReturnType<typeof styleDeclarations>;

/** Whether two styles draw the same, whichever objects and key order carry them. */
export const sameStyle = (a: ElementStyle, b: ElementStyle) =>
  JSON.stringify(styleDeclarations(a)) === JSON.stringify(styleDeclarations(b));
