import {
  ElementStyleSchema,
  wholeGradient,
} from "../../../shared/timeline/elementStyle";

export const round = (value: number, decimals = 2) =>
  Number(value.toFixed(decimals));

/** A computed colour as #rrggbb, or #rrggbbaa with alpha. */
export function hexColour(css: string | undefined) {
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

/** The arguments of a CSS function, or the words of one of them, with inner brackets left whole. */
const split = (css: string, by: "," | " "): string[] =>
  css.match(by === "," ? /(?:[^,(]|\([^)]*\))+/g : /(?:[^ (]|\([^)]*\))+/g) ??
  [];

/** The one gradient a computed background draws, unless it uses what a fill has no setting for. */
export function readPageGradient(css: string, width = 1, height = 1) {
  const found = /^(repeating-)?(linear|radial|conic)-gradient\((.*)\)$/.exec(
    css,
  );
  if (!found) return;
  const [, repeat, type, body] = found;
  const parts = split(body!, ",").map((part) => part.trim());
  const words = split(parts[0]!, " ");
  const at = words.indexOf("at");
  const configured =
    at >= 0 ||
    /^(?:to|from|circle|ellipse|closest-\w+|farthest-\w+|-?[\d.]+deg)$/.test(
      words[0]!,
    );
  const own = configured ? words.slice(0, at < 0 ? undefined : at) : [];
  // Toward a corner, the middle colour runs through the two corners beside it.
  const lean = (Math.atan2(height, width) * 180) / Math.PI;
  const toward: Record<string, number> = {
    top: 0,
    right: 90,
    bottom: 180,
    left: 270,
    "right top": lean,
    "right bottom": 180 - lean,
    "left bottom": 180 + lean,
    "left top": 360 - lean,
  };
  const turn = own.find((word) => word.endsWith("deg"));
  const angle = turn
    ? ((Number.parseFloat(turn) % 360) + 360) % 360
    : own[0] === "to"
      ? toward[own.slice(1).toSorted().toReversed().join(" ")]
      : type === "conic"
        ? 0
        : 180;
  const stops: { color: string | undefined; position: number | undefined }[] =
    [];
  for (const part of configured ? parts.slice(1) : parts) {
    const [color, ...positions] = split(part, " ");
    // Computed colours are functions; anything else here is a hint, a mixing space or a second layer.
    if (!/^[a-z]+\([^()]*\)$/.test(color!)) return;
    const placed = positions.map((position) =>
      position.endsWith("%")
        ? Number.parseFloat(position)
        : position.endsWith("deg")
          ? Number.parseFloat(position) / 3.6
          : Number.NaN,
    );
    for (const position of placed.length ? placed : [undefined])
      stops.push({ color: hexColour(color), position });
  }
  if (!stops.length) return;
  stops[0]!.position ??= 0;
  stops.at(-1)!.position ??= 100;
  stops.forEach((stop, index) => {
    if (stop.position !== undefined) return;
    const next = stops.findIndex(
      ({ position }, later) => later > index && position !== undefined,
    );
    const before = stops[index - 1]!.position!;
    stop.position =
      before + (stops[next]!.position! - before) / (next - index + 1);
  });
  const centre = at < 0 ? ["50%", "50%"] : words.slice(at + 1);
  const share = (value: string | undefined) =>
    value?.endsWith("%") ? round(Number.parseFloat(value)) : Number.NaN;
  const { fill } =
    ElementStyleSchema.safeParse({
      fill: {
        type,
        repeat: !!repeat,
        ...(type !== "radial" && { angle: angle && round(angle) }),
        ...(type === "radial" && {
          shape: own.includes("circle") ? "circle" : "ellipse",
          size:
            own.find((word) => /^(?:closest|farthest)-/.test(word)) ??
            (own.some((word) => /\d/.test(word)) ? null : "farthest-corner"),
        }),
        ...(type !== "linear" && { x: share(centre[0]), y: share(centre[1]) }),
        stops: stops.map(({ color, position }) => ({
          color,
          position: round(position!),
        })),
      },
    }).data ?? {};
  return typeof fill === "object" && !("src" in fill)
    ? wholeGradient(fill)
    : undefined;
}
