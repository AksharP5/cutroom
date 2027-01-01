// The export worker loads this file in Node through schema.ts: erasable type syntax only.
import { z } from "zod";

/** An adjustment layer's length when nothing else says how long it covers. */
export const LAYER_SECONDS = 3;
export const REGION_EFFECTS = ["zoom", "blur", "highlight"] as const;
export const REGION_EASES = [
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "expo-in",
  "expo-out",
] as const;
export const REGION_AREAS = ["inside", "outside"] as const;
/** The closest a zoom goes: its box is at least a tenth of the frame. */
export const MAX_ZOOM = 10;

/** Cubic-bezier control points for each ease, shared by the stylesheet and the editor's curves. */
export const REGION_EASE_CURVES = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
  "expo-in": [0.7, 0, 0.84, 0],
  "expo-out": [0.16, 1, 0.3, 1],
} as const;

const fraction = z.number().min(0).max(1);
const ramp = z.number().int().min(0).max(100_000);

export const RegionBoxSchema = z
  .object({
    x: fraction.describe("Left edge, as a fraction of the frame's width"),
    y: fraction.describe("Top edge, as a fraction of the frame's height"),
    width: z.number().min(0.01).max(1),
    height: z.number().min(0.01).max(1),
  })
  .refine(
    (box) => box.x + box.width <= 1.000001 && box.y + box.height <= 1.000001,
    "The box must lie inside the frame.",
  );

export const RegionSchema = z.object({
  effect: z
    .enum(REGION_EFFECTS)
    .describe(
      "zoom punches in so the box fills the frame; blur blurs inside or outside the box; highlight dims (and optionally blurs) everything outside the box",
    ),
  box: RegionBoxSchema.describe(
    "The region, in fractions of the composition frame (0 to 1, from the top left). To frame what timeline_view shows, divide x and width by the image's width and y and height by its height, with some margin. A zoom's box keeps the frame's shape around the box given: width and height are the same fraction, and the zoom is 1/width, up to 10x",
  ),
  in: ramp.describe(
    "Frames from the clip's first frame over which the effect eases in; 0 starts it at full strength",
  ),
  out: ramp.describe(
    "Frames before the clip's last frame over which the effect eases back out; 0 holds it to the end",
  ),
  ease: z
    .enum(REGION_EASES)
    .describe(
      "The curve of both ramps: linear, ease, ease-in, ease-out, ease-in-out (smooth at both ends), expo-in (slow start, sharp finish) or expo-out (sharp start, slow finish)",
    ),
  blur: z
    .number()
    .min(0)
    .max(100)
    .describe("Blur radius in composition pixels, for blur and highlight"),
  dim: z
    .number()
    .min(0)
    .max(1)
    .describe("How dark highlight makes the outside: 0 leaves it, 1 is black"),
  area: z
    .enum(REGION_AREAS)
    .describe("Where blur applies: inside the box or outside it"),
  radius: z
    .number()
    .min(0)
    .max(2000)
    .describe(
      "Corner radius of the box in composition pixels, for blur and highlight",
    ),
  feather: z
    .number()
    .min(0)
    .max(500)
    .describe(
      "Softness of the box's edge in composition pixels, for blur and highlight",
    ),
  zoomWindow: z
    .object({
      offset: z.number().int(),
      duration: z.number().int().positive(),
      in: ramp,
      out: ramp,
    })
    .optional(),
});

/** A region change: fields left out keep their values. */
export const RegionEditSchema = RegionSchema.omit({
  zoomWindow: true,
}).partial();

export type Region = z.output<typeof RegionSchema>;
export type RegionBox = Region["box"];
export type RegionEdit = z.output<typeof RegionEditSchema>;
export type RegionEffect = Region["effect"];
export type RegionEase = Region["ease"];
type Fps = { num: number; den: number };

/** Fractions are stored to six decimals, a millionth of the frame. */
const round = (value: number) => Number(value.toFixed(6)) + 0;
const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value));

/**
 * The zoom box for a requested region: the smallest box of the frame's shape that holds it,
 * centred on it, no closer than MAX_ZOOM, and moved inside the frame.
 */
export function fitZoomBox(box: RegionBox): RegionBox {
  const side = clamp(Math.max(box.width, box.height), 1 / MAX_ZOOM, 1);
  const centre = (start: number, length: number) =>
    clamp(start + length / 2 - side / 2, 0, 1 - side);
  return {
    x: round(centre(box.x, box.width)),
    y: round(centre(box.y, box.height)),
    width: round(side),
    height: round(side),
  };
}

const framesOf = (seconds: number, fps: Fps) =>
  Math.round((seconds * fps.num) / fps.den);

/** A new effect's settings: a 2x zoom on the centre, or a box a little right of it. */
export function defaultRegion(effect: RegionEffect, fps: Fps): Region {
  const zoom = effect === "zoom";
  return {
    effect,
    box: zoom
      ? { x: 0.25, y: 0.25, width: 0.5, height: 0.5 }
      : { x: 0.35, y: 0.35, width: 0.3, height: 0.3 },
    // A blur or highlight shows from the frame it is drawn on; a zoom eases in and out.
    in: zoom ? framesOf(0.5, fps) : 0,
    out: zoom ? framesOf(0.5, fps) : 0,
    ease: zoom ? "ease-in-out" : "ease",
    blur: effect === "blur" ? 16 : 0,
    dim: 0.6,
    area: "inside",
    radius: effect === "zoom" ? 0 : 12,
    feather: effect === "highlight" ? 8 : 0,
  };
}

/** A region with the edit's fields replaced, its box rounded and, for a zoom, fitted. */
export function editRegion(region: Region, edit: RegionEdit): Region {
  const next = { ...region, ...edit };
  if (next.in !== region.in || next.out !== region.out) delete next.zoomWindow;
  const box = next.effect === "zoom" ? fitZoomBox(next.box) : next.box;
  return {
    ...next,
    box: {
      x: round(box.x),
      y: round(box.y),
      width: round(Math.min(box.width, 1 - box.x)),
      height: round(Math.min(box.height, 1 - box.y)),
    },
  };
}

/** How far a zoom magnifies the frame. */
export const zoomScale = (region: Region) => 1 / region.box.width;

export function cutRegion(
  region: Region,
  side: "left" | "right",
  razor?: { offset: number; duration: number; takenOver: () => boolean },
): Region {
  const { zoomWindow, ...settings } = region;
  const piece: Region =
    side === "left" ? { ...settings, out: 0 } : { ...settings, in: 0 };
  // Without an exit the entrance must finish on the left piece's last frame.
  // In the hold, keep the original start on the right only if a later zoom
  // took over. Otherwise this piece would restart the old zoom at the cut.
  if (
    razor &&
    region.effect === "zoom" &&
    (zoomWindow ||
      razor.offset <= region.in ||
      razor.duration - razor.offset < region.out ||
      (side === "right" && razor.takenOver()))
  ) {
    const original = zoomWindow ?? {
      offset: 0,
      duration: razor.duration,
      in: region.in,
      out: region.out,
    };
    piece.zoomWindow =
      side === "left"
        ? original
        : { ...original, offset: original.offset + razor.offset };
  }
  return piece;
}

type ZoomWindow = NonNullable<Region["zoomWindow"]>;
interface Span {
  start: number;
  end: number;
}

const windowSpan = (window: ZoomWindow, piece: Span): Span => ({
  start: piece.start - window.offset,
  end: piece.start - window.offset + window.duration,
});

/**
 * Whether a split piece's zoom plays both ramps in full, and a ramp on an edge the piece shares with
 * the zoom ends before the piece's other edge, so the piece meets the rest of the zoom on its curve.
 */
const meetsNeighbours = (
  zoom: Span,
  piece: Span,
  ramps: { in: number; out: number },
) =>
  zoom.end - zoom.start >= Math.max(ramps.in + ramps.out, 1) &&
  (zoom.start !== piece.start || zoom.start + ramps.in <= piece.end) &&
  (zoom.end !== piece.end || zoom.end - ramps.out >= piece.start);

/**
 * A split piece's window once its edges move. An edge it shares with the original zoom takes that
 * ramp along, as on a whole clip, shortened if needed to leave the other ramp's curve as it was,
 * while the piece still meets its neighbours on the same curve; otherwise the piece keeps its place
 * on the curve.
 */
export function resizeZoomWindow(
  window: ZoomWindow,
  piece: Span,
  next: Span,
  authoredOut = window.out,
): ZoomWindow {
  const zoom = windowSpan(window, piece);
  const ownsIn = zoom.start === piece.start;
  const ownsOut = zoom.end === piece.end;
  const moved = {
    start: ownsIn ? next.start : zoom.start,
    end: ownsOut ? next.end : zoom.end,
  };
  const length = moved.end - moved.start;
  // When the cut falls in the hold, the whole exit belongs to this piece.
  // A shorter tail can fit that ramp without changing its neighbour.
  const cutInHold =
    window.offset > window.in && piece.start <= zoom.end - window.out;
  const ramps = {
    in:
      ownsIn && !ownsOut ? Math.min(window.in, length - window.out) : window.in,
    out:
      ownsOut && !ownsIn
        ? cutInHold
          ? Math.min(authoredOut, next.end - next.start)
          : Math.min(window.out, length - window.in)
        : window.out,
  };
  const follows =
    (ramps.in > 0 || !window.in) &&
    (ramps.out > 0 || !window.out) &&
    meetsNeighbours(zoom, piece, window) &&
    meetsNeighbours(moved, next, ramps);
  const kept = follows ? moved : zoom;
  return {
    ...window,
    ...(follows && ramps),
    offset: next.start - kept.start,
    duration: kept.end - kept.start,
  };
}

/**
 * A split piece's window after a speed change gives it the `next` frames. A piece that ends where the
 * zoom ends takes the exit along, as a trim does. Any other piece ends at a cut that the change moves
 * with every later piece, so its part of the curve stretches or shrinks with it and still meets the
 * next piece at the same point.
 */
function retimeZoomWindow(
  window: ZoomWindow,
  piece: Span,
  next: Span,
): ZoomWindow {
  const zoom = windowSpan(window, piece);
  if (zoom.end === piece.end) return resizeZoomWindow(window, piece, next);
  const by = (next.end - next.start) / (piece.end - piece.start);
  const start = next.end - Math.round((piece.end - zoom.start) * by);
  const end = next.end + Math.round((zoom.end - piece.end) * by);
  return {
    offset: next.start - start,
    duration: end - start,
    in: Math.round(window.in * by),
    out: Math.round(window.out * by),
  };
}

interface Piece {
  region: Region | null;
  duration: number;
  speedSpan?: { frames: number };
}

/**
 * A piece's region with its zoom window on the piece's current frames. A speed change leaves the
 * window on the frames the piece had before it, as it leaves the piece's speed span, so every speed
 * is worked out from the same window and setting the speed back restores the zoom exactly.
 */
export function shownRegion({ region, duration, speedSpan }: Piece) {
  if (!region?.zoomWindow || !speedSpan) return region;
  return {
    ...region,
    zoomWindow: retimeZoomWindow(
      region.zoomWindow,
      { start: 0, end: speedSpan.frames },
      { start: 0, end: duration },
    ),
  };
}

/** A window worked out on a piece's current frames, put back on the frames its speed span keeps. */
export const keptZoomWindow = (
  window: ZoomWindow,
  { duration, speedSpan }: Piece,
) =>
  speedSpan
    ? retimeZoomWindow(
        window,
        { start: 0, end: duration },
        { start: 0, end: speedSpan.frames },
      )
    : window;

/**
 * A split piece's window after its ramps change from `before` to `after`, or undefined when the new
 * ramps must fit the piece's own edges: one is on a cut edge, or would no longer meet a neighbour.
 */
export function rampZoomWindow(
  window: ZoomWindow,
  piece: Span,
  before: { in: number; out: number },
  after: { in: number; out: number },
): ZoomWindow | undefined {
  const zoom = windowSpan(window, piece);
  const ownsIn = zoom.start === piece.start;
  const ownsOut = zoom.end === piece.end;
  if (
    (!ownsIn && after.in !== before.in) ||
    (!ownsOut && after.out !== before.out)
  )
    return undefined;
  const ramps = {
    in: ownsIn ? after.in : window.in,
    out: ownsOut ? after.out : window.out,
  };
  return meetsNeighbours(zoom, piece, window) &&
    meetsNeighbours(zoom, piece, ramps)
    ? { ...window, ...ramps }
    : undefined;
}

/** Whether two regions hold the same settings. */
export const sameRegion = (a: Region | null, b: Region | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.effect === b.effect &&
    a.box.x === b.box.x &&
    a.box.y === b.box.y &&
    a.box.width === b.box.width &&
    a.box.height === b.box.height &&
    a.in === b.in &&
    a.out === b.out &&
    a.zoomWindow?.offset === b.zoomWindow?.offset &&
    a.zoomWindow?.duration === b.zoomWindow?.duration &&
    a.zoomWindow?.in === b.zoomWindow?.in &&
    a.zoomWindow?.out === b.zoomWindow?.out &&
    a.ease === b.ease &&
    a.blur === b.blur &&
    a.dim === b.dim &&
    a.area === b.area &&
    a.radius === b.radius &&
    a.feather === b.feather);

/** A region with every ramp and window length converted. */
export function mapRegionTiming(
  region: Region,
  convert: (frames: number) => number,
): Region {
  const { zoomWindow } = region;
  return {
    ...region,
    in: convert(region.in),
    out: convert(region.out),
    ...(zoomWindow && {
      zoomWindow: {
        offset: convert(zoomWindow.offset),
        duration: convert(zoomWindow.duration),
        in: convert(zoomWindow.in),
        out: convert(zoomWindow.out),
      },
    }),
  };
}
