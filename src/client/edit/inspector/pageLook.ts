import {
  STYLE_ALIGNMENTS,
  STYLE_CASES,
  STYLE_FITS,
} from "../../../shared/timeline/elementStyle";
import { usePictureLook } from "../preview";

/** A number the page's styles give, in words where its CSS isn't a plain number. */
export type PageValue = { value?: number; text?: string };

const round = (value: number, decimals = 2) => Number(value.toFixed(decimals));
const pixels = (css: string | undefined) =>
  css && /^-?[\d.]+px$/.test(css) ? round(Number.parseFloat(css)) : undefined;

/** A computed colour as #rrggbb, or #rrggbbaa with alpha. */
function hexColour(css: string | undefined) {
  if (!css) return;
  let channels = /^rgba?\(/.test(css) && css.match(/[\d.]+/g)?.map(Number);
  if (channels) channels[3] = Math.round((channels[3] ?? 1) * 255);
  else {
    // Wide-gamut and perceptual colours keep their own notation, so a pixel converts them.
    const canvas = new OffscreenCanvas(1, 1).getContext("2d");
    if (!canvas) return;
    canvas.fillStyle = css;
    canvas.fillRect(0, 0, 1, 1);
    channels = [...canvas.getImageData(0, 0, 1, 1).data];
  }
  const hex = channels
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("");
  return `#${hex.endsWith("ff") ? hex.slice(0, 6) : hex}`;
}

const lineOf = (width: string | undefined, colour: string | undefined) => {
  const drawn = pixels(width);
  const color = drawn && hexColour(colour);
  return color ? { color, width: drawn } : undefined;
};

/**
 * What the page's own styles give a clip, from the CSS the preview computed: what each Style row
 * shows until the clip sets it.
 */
export function pageLook(css: Readonly<Record<string, string>>) {
  const size = pixels(css["font-size"]);
  const ofSize = (value: string | undefined) => {
    const length = pixels(value);
    return length === undefined || !size ? undefined : round(length / size, 3);
  };
  const leading = ofSize(css["line-height"]);
  const align = {
    start: css.direction === "rtl" ? "right" : "left",
    end: css.direction === "rtl" ? "left" : "right",
  }[css["text-align"] ?? ""];
  const width = pixels(css.width);
  const height = pixels(css.height);
  const corner = (name: string): PageValue => {
    const radius = css[`border-${name}-radius`];
    const value = pixels(radius);
    if (value !== undefined || !radius) return { value };
    const share = /^([\d.]+)%$/.exec(radius)?.[1];
    return {
      text: radius,
      value:
        share === undefined || width === undefined || height === undefined
          ? undefined
          : round((Number(share) / 100) * Math.min(width, height)),
    };
  };
  const background = css["background-image"] ?? "none";
  const colour = hexColour(css["background-color"]);
  const blur = /blur\(([\d.]+)px\)/.exec(css.filter ?? "")?.[1];
  const stroke = lineOf(
    css["-webkit-text-stroke-width"],
    css["-webkit-text-stroke-color"],
  );
  return {
    fontFamily: css["font-family"]
      ?.split(",")[0]
      ?.trim()
      .replace(/^["']|["']$/g, ""),
    fontSize: { value: size },
    fontWeight: css["font-weight"],
    italic: /^(?:italic|oblique)/.test(css["font-style"] ?? ""),
    letterSpacing: {
      value:
        css["letter-spacing"] === "normal" ? 0 : ofSize(css["letter-spacing"]),
    },
    lineHeight:
      css["line-height"] === "normal"
        ? { text: "Normal", value: 1.2 }
        : { value: leading },
    color: hexColour(css.color),
    textAlign: STYLE_ALIGNMENTS.find(
      (value) => value === (align ?? css["text-align"]),
    ),
    textTransform: STYLE_CASES.find((value) => value === css["text-transform"]),
    // Painted under the letters, only the line's outer half shows.
    stroke:
      stroke && css["paint-order"]?.startsWith("stroke")
        ? { ...stroke, width: round(stroke.width / 2) }
        : stroke,
    fill:
      background !== "none"
        ? background.includes("gradient(")
          ? "Gradient"
          : "Image"
        : colour?.endsWith("00") && colour.length === 9
          ? "None"
          : colour,
    border:
      lineOf(css["border-top-width"], css["border-top-color"]) ??
      (css["outline-style"] === "none"
        ? undefined
        : lineOf(css["outline-width"], css["outline-color"])),
    borderRadius: [
      corner("top-left"),
      corner("top-right"),
      corner("bottom-right"),
      corner("bottom-left"),
    ] as const,
    blur: { value: css.filter === undefined ? undefined : Number(blur ?? 0) },
    width: { value: width },
    height: { value: height },
    objectFit: STYLE_FITS.find((value) => value === css["object-fit"]),
  };
}
export type PageLook = ReturnType<typeof pageLook>;

const UNKNOWN = pageLook({});
let read: { css: Readonly<Record<string, string>>; look: PageLook } | undefined;
/**
 * The page's look for the observed clip or part, which the preview sends once it is drawn. A
 * section that is not `open` shows none of it, so it does not draw again when the look comes.
 */
export function usePageLook(
  clipId: string,
  partId: string | null,
  open: boolean,
): PageLook {
  const shown = usePictureLook((state) => (open ? state.shown : null));
  if (shown?.clipId !== clipId || shown.partId !== partId) return UNKNOWN;
  if (read?.css !== shown.look)
    read = { css: shown.look, look: pageLook(shown.look) };
  return read.look;
}
