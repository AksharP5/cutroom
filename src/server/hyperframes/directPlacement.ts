import type { Corners } from "../../shared/timeline/elementStyle.ts";
import type { Placement, SourceLayer } from "./directSchema.ts";

export type Size = { width: number; height: number };
/** A rectangle in the clip box's CSS pixels, from its left and top edges to its right and bottom. */
type Rect = { left: number; top: number; right: number; bottom: number };
type Point = { x: number; y: number };

/**
 * Where `object-fit` draws a picture of this size inside a box filling the frame. The browser
 * rounds its edges to whole pixels before any transform.
 */
export function contentRect(
  fit: "contain" | "cover" | "fill",
  picture: Size,
  frame: Size,
): Rect {
  if (fit === "fill")
    return { left: 0, top: 0, right: frame.width, bottom: frame.height };
  const scale = (fit === "contain" ? Math.min : Math.max)(
    frame.width / picture.width,
    frame.height / picture.height,
  );
  const left = (frame.width - picture.width * scale) / 2;
  const top = (frame.height - picture.height * scale) / 2;
  return {
    left: Math.round(left),
    top: Math.round(top),
    right: Math.round(frame.width - left),
    bottom: Math.round(frame.height - top),
  };
}

/**
 * Whether a crop of the picture drawn in `content` lands on the picture's own pixels, so taking
 * whole pixels from it moves nothing.
 */
export function cropsWholePixels(content: Rect, shown: Rect, picture: Size) {
  const across = picture.width / (content.right - content.left);
  const down = picture.height / (content.bottom - content.top);
  return [
    (shown.left - content.left) * across,
    (shown.top - content.top) * down,
    (shown.right - content.left) * across,
    (shown.bottom - content.top) * down,
  ].every((edge) => Math.abs(edge - Math.round(edge)) < 1e-6);
}

/**
 * The size to resample a fitted video to before cropping it, so the crop takes whole pixels and
 * moves nothing: its own, or the size it is drawn at. Null when the crop falls between both.
 */
export function cropSize(
  content: Rect,
  shown: Rect,
  picture: Size,
  placement: Pick<Placement, "scaleX" | "scaleY">,
) {
  const drawn = {
    width: Math.round((content.right - content.left) * placement.scaleX),
    height: Math.round((content.bottom - content.top) * placement.scaleY),
  };
  return (
    [picture, drawn].find((size) => cropsWholePixels(content, shown, size)) ??
    null
  );
}

/** What the browser shows of the picture: inside its box, then inside the inset crop. */
export function visibleRect(
  content: Rect,
  crop: Placement["crop"],
  frame: Size,
) {
  const rect = {
    left: Math.max(content.left, crop.left),
    top: Math.max(content.top, crop.top),
    right: Math.min(content.right, frame.width - crop.right),
    bottom: Math.min(content.bottom, frame.height - crop.bottom),
  };
  return rect.right > rect.left && rect.bottom > rect.top ? rect : null;
}

/**
 * Maps a point in the clip box to the frame. CSS applies `translate`, then `rotate`, then `scale`,
 * each about the box's centre, which is the frame's centre for a box filling it.
 */
export function placeOnFrame(placement: Placement, frame: Size) {
  const angle = (placement.rotation * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const cx = frame.width / 2;
  const cy = frame.height / 2;
  return ({ x, y }: Point): Point => {
    const sx = (x - cx) * placement.scaleX;
    const sy = (y - cy) * placement.scaleY;
    return {
      x: cx + placement.x + sx * cos - sy * sin,
      y: cy + placement.y + sx * sin + sy * cos,
    };
  };
}

/**
 * Where an unrotated placed rectangle lands in the frame, in whole pixels, or null when an edge
 * lands between them. The inspector keeps scale to four decimals, so a 2/3 scale lands a 1920
 * pixel picture 0.064 pixels past a whole one: an edge within a tenth of a pixel counts as on it,
 * as the browser blends less than a tenth of that column with what lies beneath.
 */
export function wholePixels(placement: Placement, rect: Rect, frame: Size) {
  if (placement.rotation % 360) return null;
  const place = placeOnFrame(placement, frame);
  const from = place({ x: rect.left, y: rect.top });
  const to = place({ x: rect.right, y: rect.bottom });
  const edges = [from.x, from.y, to.x, to.y];
  const [left, top, right, bottom] = edges.map(Math.round) as [
    number,
    number,
    number,
    number,
  ];
  if (
    right <= left ||
    bottom <= top ||
    edges.some((edge) => Math.abs(edge - Math.round(edge)) > 0.1)
  )
    return null;
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * Whether the placed rectangle hides everything beneath it in every frame pixel. An edge the
 * browser antialiases blends with what lies beneath, so a rotated edge must clear the frame by a
 * pixel and an unrotated one must lie on or outside it.
 */
export function coversFrame(placement: Placement, box: Rect, frame: Size) {
  if (placement.opacity < 1 || placement.radius) return false;
  // A blur thins the picture near its edges, so only what lies farther in hides anything.
  const reach = 3 * (placement.blur ?? 0);
  const rect = {
    left: box.left + reach,
    top: box.top + reach,
    right: box.right - reach,
    bottom: box.bottom - reach,
  };
  if (rect.left >= rect.right || rect.top >= rect.bottom) return false;
  const place = placeOnFrame(placement, frame);
  const corners = [
    place({ x: rect.left, y: rect.top }),
    place({ x: rect.right, y: rect.top }),
    place({ x: rect.right, y: rect.bottom }),
    place({ x: rect.left, y: rect.bottom }),
  ];
  if (placement.rotation % 360 === 0) {
    const xs = corners.map((corner) => corner.x);
    const ys = corners.map((corner) => corner.y);
    return (
      Math.min(...xs) <= 0 &&
      Math.min(...ys) <= 0 &&
      Math.max(...xs) >= frame.width &&
      Math.max(...ys) >= frame.height
    );
  }
  // Each frame corner must lie a pixel inside every edge of the convex quad.
  const orientation = Math.sign(
    (corners[1]!.x - corners[0]!.x) * (corners[2]!.y - corners[0]!.y) -
      (corners[1]!.y - corners[0]!.y) * (corners[2]!.x - corners[0]!.x),
  );
  return [
    { x: 0, y: 0 },
    { x: frame.width, y: 0 },
    { x: frame.width, y: frame.height },
    { x: 0, y: frame.height },
  ].every((point) =>
    corners.every((from, index) => {
      const to = corners[(index + 1) % 4]!;
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      const cross =
        (to.x - from.x) * (point.y - from.y) -
        (to.y - from.y) * (point.x - from.x);
      return (orientation * cross) / length >= 1;
    }),
  );
}

/**
 * How much of each pixel of a `size` picture of `rect` its box's rounded corners leave, from 0 to
 * 255, as a `geq` expression.
 */
export function roundedCorners(
  corners: Corners,
  rect: Rect,
  size: Size,
  frame: Size,
) {
  const across = (rect.right - rect.left) / size.width;
  const down = (rect.bottom - rect.top) / size.height;
  if (Array.isArray(corners)) {
    const [topLeft, topRight, bottomRight, bottomLeft] = corners;
    // Corners too large for an edge shrink together, as CSS has it.
    const fit = Math.min(
      1,
      frame.width / Math.max(topLeft + topRight, bottomLeft + bottomRight),
      frame.height / Math.max(topLeft + bottomLeft, topRight + bottomRight),
    );
    const left = `(X+0.5)*${across}+${rect.left}`;
    const top = `(Y+0.5)*${down}+${rect.top}`;
    const right = `${frame.width}-(${left})`;
    const bottom = `${frame.height}-(${top})`;
    const inside = (
      [
        [topLeft, left, top],
        [topRight, right, top],
        [bottomRight, right, bottom],
        [bottomLeft, left, bottom],
      ] as const
    ).flatMap(([radius, x, y]) => {
      const r = radius * fit;
      return r
        ? [
            `if(lt(${x},${r})*lt(${y},${r}),clip(0.5-(hypot(${r}-(${x}),${r}-(${y}))-${r})/${Math.sqrt(across * down)},0,1),1)`,
          ]
        : [];
    });
    return `255*${inside.join("*")}`;
  }
  const r = Math.min(corners, frame.width / 2, frame.height / 2);
  const beyond = (at: string, from: number, step: number, length: number) =>
    `max(0,abs((${at}+0.5)*${step}+${from - length / 2})-${length / 2 - r})`;
  const x = beyond("X", rect.left, across, frame.width);
  const y = beyond("Y", rect.top, down, frame.height);
  return `255*clip(0.5-(hypot(${x},${y})-${r})/${Math.sqrt(across * down)},0,1)`;
}

/** Whether what lies beneath shows through a picture in any frame. */
export const seeThrough = ({
  placement,
  moves,
  still,
  clipMask,
}: Pick<SourceLayer, "placement" | "moves" | "still" | "clipMask">) =>
  !!clipMask ||
  !!still?.translucent ||
  !!placement?.shadow ||
  !!placement?.blur ||
  (moves ?? (placement ? [placement] : [])).some(({ opacity }) => opacity < 1);
