import type {
  PictureBox,
  PictureHit,
  PicturePlane,
} from "../../shared/preview";
import { SAFE_INSET, captionInset } from "../../shared/safeZones";
import type { KeyframeValues } from "../../shared/timeline/keyframes";

interface Point {
  x: number;
  y: number;
}

/** The plane a box lies in. One the preview gives none for is upright. */
export const planeOf = (box: PictureBox): PicturePlane =>
  box.plane ?? {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
    matrix: [1, 0, 0, 1],
    width: box.width,
    height: box.height,
    bars: [0, 0],
  };

/** A step in the clip's own pixels, as a step across the picture. */
const across = ({ matrix: [a, b, c, d] }: PicturePlane, { x, y }: Point) => ({
  x: a * x + c * y,
  y: b * x + d * y,
});
/** A step across the picture, in the clip's own pixels. */
export const within = (
  { matrix: [a, b, c, d] }: PicturePlane,
  { x, y }: Point,
) => {
  const size = a * d - b * c || 1;
  return { x: (d * x - c * y) / size, y: (a * y - b * x) / size };
};
const minus = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });
const plus = (a: Point, b: Point) => ({ x: a.x + b.x, y: a.y + b.y });

/** Which way each corner lies from the clip's centre, before it is turned. */
export const CORNERS = {
  nw: { x: -1, y: -1 },
  ne: { x: 1, y: -1 },
  sw: { x: -1, y: 1 },
  se: { x: 1, y: 1 },
} as const;
export type Corner = keyof typeof CORNERS;

const cornerStep = ({ width, height, bars }: PicturePlane, corner: Corner) => ({
  x: CORNERS[corner].x * (width / 2 - bars[0]),
  y: CORNERS[corner].y * (height / 2 - bars[1]),
});
/** A corner of the clip's picture, in composition pixels. */
export const cornerAt = (plane: PicturePlane, corner: Corner) =>
  plus(plane, across(plane, cornerStep(plane, corner)));

export const isUpright = ({ matrix: [a, b, c, d] }: PicturePlane) =>
  Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6 && a > 0 && d > 0;

/** Whether a point of the picture lies on a clip, however it is turned. */
export function contains(box: PictureBox, point: Point) {
  const plane = planeOf(box);
  const { x, y } = within(plane, minus(point, plane));
  const reach = cornerStep(plane, "se");
  return x >= -reach.x && x < reach.x && y >= -reach.y && y < reach.y;
}

/**
 * What a press on the picture acts on: the topmost clip that paints there, unless the selected
 * clip's box lies above it. A title is grabbed anywhere in its box, and something drawn over it
 * is still picked first. `cycle` (Alt) steps to the next clip under the selected one.
 */
export function pickHit(
  hits: readonly PictureHit[],
  selected: string | null,
  cycle: boolean,
): PictureHit | null {
  const targets = hits.filter((hit) => hit.painted || hit.clipId === selected);
  if (!cycle) return targets[0] ?? null;
  const painted = hits.filter((hit) => hit.painted);
  const at = painted.findIndex((hit) => hit.clipId === selected);
  return painted[(at + 1) % painted.length] ?? null;
}

/** Lines across the picture, in composition pixels: vertical ones at `x`, horizontal at `y`. */
export interface Lines {
  x: readonly number[];
  y: readonly number[];
}

/**
 * What a dragged clip snaps to: the frame's edges and centre, the safe boxes and caption line
 * while the safe zones show, the thirds while the grid shows, and the edges and centres of the
 * other clips drawn on the picture. Nothing hidden pulls a clip.
 */
export function snapLines(
  frame: { width: number; height: number },
  shown: { safeZones: boolean; grid: boolean },
  others: readonly PictureBox[],
): Lines {
  const share = (extent: number, percents: readonly number[]) =>
    percents.map((percent) => (extent * percent) / 100);
  const insets = shown.safeZones ? Object.values(SAFE_INSET) : [];
  const across = (extent: number) => [
    ...share(extent, [0, 50, 100]),
    ...share(
      extent,
      insets.flatMap((inset) => [inset, 100 - inset]),
    ),
    ...(shown.grid ? [extent / 3, (extent * 2) / 3] : []),
  ];
  return {
    x: [
      ...across(frame.width),
      ...others.flatMap((box) => [
        box.x,
        box.x + box.width / 2,
        box.x + box.width,
      ]),
    ],
    y: [
      ...across(frame.height),
      ...(shown.safeZones
        ? share(frame.height, [100 - captionInset(frame).bottom])
        : []),
      ...others.flatMap((box) => [
        box.y,
        box.y + box.height / 2,
        box.y + box.height,
      ]),
    ],
  };
}

/**
 * Where a drag puts a clip, as a change to its Position in composition pixels. Travel lands on
 * whole pixels, `axis` (Shift) keeps the larger direction only, and within `reach` the box's
 * edges and centre snap to the nearest of `lines`. A snapped offset is exact, so a centred box
 * is centred.
 */
export function dragOffset(
  travel: Point,
  {
    axis,
    box,
    lines,
    reach,
  }: {
    axis: boolean;
    /** The clip's box when the drag began; null leaves snapping out. */
    box: PictureBox | null;
    lines: Lines;
    /** Snap distance in composition pixels; 0 turns snapping off. */
    reach: number;
  },
) {
  const wide = Math.abs(travel.x) >= Math.abs(travel.y);
  const move = (
    distance: number,
    free: boolean,
    start: number,
    length: number,
    targets: readonly number[],
  ) => {
    if (!free) return { by: 0, guide: null };
    const by = Math.round(distance);
    if (!box || reach <= 0) return { by, guide: null };
    let snap: { gap: number; line: number } | null = null;
    for (const line of targets)
      for (const edge of [start, start + length / 2, start + length]) {
        const gap = line - (edge + by);
        if (
          Math.abs(gap) <= reach &&
          Math.abs(gap) < Math.abs(snap?.gap ?? Infinity)
        )
          snap = { gap, line };
      }
    return snap
      ? { by: Number((by + snap.gap).toFixed(3)), guide: snap.line }
      : { by, guide: null };
  };
  const x = move(
    travel.x,
    !axis || wide,
    box?.x ?? 0,
    box?.width ?? 0,
    lines.x,
  );
  const y = move(
    travel.y,
    !axis || !wide,
    box?.y ?? 0,
    box?.height ?? 0,
    lines.y,
  );
  return { dx: x.by, dy: y.by, guides: { x: x.guide, y: y.guide } };
}

/**
 * How much a corner handle scales a clip: the pointer's travel from the clip's centre against
 * where it was pressed. Together, both axes take the press direction's share of the travel, so
 * the corner follows the pointer along the diagonal; `free` (Shift) scales each axis alone.
 */
export function cornerScale(press: Point, pointer: Point, free: boolean) {
  if (!free) {
    const along =
      (pointer.x * press.x + pointer.y * press.y) /
      (press.x * press.x + press.y * press.y || 1);
    return { x: along, y: along };
  }
  return {
    x: press.x ? pointer.x / press.x : 1,
    y: press.y ? pointer.y / press.y : 1,
  };
}

/**
 * How a corner handle scales a clip: about its centre, or with `opposite` (Alt) about the far
 * corner, which then stays put. The corner moves by the pointer's travel, so where in the handle it
 * was pressed does not matter. While the clip is upright, its moving edges snap to `lines`.
 */
export function dragCorner(
  plane: PicturePlane,
  corner: Corner,
  travel: Point,
  {
    free,
    opposite,
    lines,
    reach,
  }: { free: boolean; opposite: boolean; lines: Lines; reach: number },
) {
  const step = cornerStep(plane, corner);
  const still = opposite ? { x: -step.x, y: -step.y } : { x: 0, y: 0 };
  const press = across(plane, minus(step, still));
  const pointer = plus(press, travel);
  const by = free
    ? cornerScale(minus(step, still), within(plane, pointer), true)
    : cornerScale(press, pointer, false);
  const guides: { x: number | null; y: number | null } = { x: null, y: null };
  if (reach <= 0 || !isUpright(plane)) return { by, guides };

  const anchor = plus(plane, across(plane, still));
  const snap = (axis: "x" | "y") => {
    let best: { gap: number; line: number; by: number } | null = null;
    // The held corner's own edge comes first: about the centre, both edges can meet a line at once.
    for (const side of opposite ? [1] : [1, -1])
      for (const line of lines[axis]) {
        const factor = ((line - anchor[axis]) * side) / press[axis];
        const gap = Math.abs((factor - by[axis]) * press[axis]);
        if (factor > 0 && gap <= reach && gap < (best?.gap ?? Infinity) - 1e-6)
          best = { gap, line, by: factor };
      }
    return best;
  };
  const [x, y] = [snap("x"), snap("y")];
  if (free)
    return {
      by: { x: x?.by ?? by.x, y: y?.by ?? by.y },
      guides: { x: x?.line ?? null, y: y?.line ?? null },
    };
  // One factor moves both edges, so only the nearer line can hold it.
  if (x && (!y || x.gap <= y.gap))
    return { by: { x: x.by, y: x.by }, guides: { x: x.line, y: null } };
  if (y) return { by: { x: y.by, y: y.by }, guides: { x: null, y: y.line } };
  return { by, guides };
}

/** How far the clip's centre moves to hold the corner opposite `corner` still as it scales. */
export function holdOpposite(plane: PicturePlane, corner: Corner, by: Point) {
  const step = cornerStep(plane, corner);
  return across(plane, { x: step.x * (by.x - 1), y: step.y * (by.y - 1) });
}

/** Degrees clockwise from one direction to another, the short way round. */
export function turnBetween(from: Point, to: Point) {
  const turn =
    ((Math.atan2(to.y, to.x) - Math.atan2(from.y, from.x)) * 180) / Math.PI;
  return turn > 180 ? turn - 360 : turn <= -180 ? turn + 360 : turn;
}

/** Shift turns in steps of 15°. Otherwise a turn holds at each 45° for 2° either side. */
export function snapTurn(degrees: number, step: boolean, snapping: boolean) {
  if (step) return Math.round(degrees / 15) * 15;
  const eighth = Math.round(degrees / 45) * 45;
  if (snapping && Math.abs(degrees - eighth) <= 2) return eighth;
  return Number(degrees.toFixed(1));
}

/** The handles of a crop: each edge's, and each corner's for the two edges that meet there. */
export const CROP_HANDLES = {
  ...CORNERS,
  n: { x: 0, y: -1 },
  s: { x: 0, y: 1 },
  w: { x: -1, y: 0 },
  e: { x: 1, y: 0 },
} as const;
export type CropHandle = keyof typeof CROP_HANDLES;
export type Crop = KeyframeValues["crop"];

/** The smallest side a crop dragged on the picture leaves, in the clip's own pixels. */
const MIN_CROPPED = 8;

/** What a crop leaves of the picture along one axis, in the clip's own pixels from its centre. */
const kept = (
  { width, height, bars }: PicturePlane,
  crop: Crop,
  axis: "x" | "y",
) => {
  const [size, bar, near, far] =
    axis === "x"
      ? [width, bars[0], crop.left, crop.right]
      : [height, bars[1], crop.top, crop.bottom];
  return {
    from: Math.max(near, bar) - size / 2,
    to: size / 2 - Math.max(far, bar),
    /** Where the picture itself ends, either side. */
    end: size / 2 - bar,
  };
};

/** The part of a clip its crop leaves, as a plane of its own. */
export function croppedPlane(plane: PicturePlane, crop: Crop): PicturePlane {
  const [x, y] = [kept(plane, crop, "x"), kept(plane, crop, "y")];
  return {
    ...plane,
    ...plus(
      plane,
      across(plane, { x: (x.from + x.to) / 2, y: (y.from + y.to) / 2 }),
    ),
    width: Math.max(0, x.to - x.from),
    height: Math.max(0, y.to - y.from),
    bars: [0, 0],
  };
}

/** The upright box round a plane. */
export function boxAround(plane: PicturePlane): PictureBox {
  const [a, b, c, d] = plane.matrix.map(Math.abs) as PicturePlane["matrix"];
  const reach = cornerStep(plane, "se");
  const width = 2 * (a * reach.x + c * reach.y);
  const height = 2 * (b * reach.x + d * reach.y);
  return {
    x: plane.x - width / 2,
    y: plane.y - height / 2,
    width,
    height,
    plane,
  };
}

/** Where a crop handle lies on the plane it crops to, in composition pixels. */
export function handleAt(plane: PicturePlane, handle: CropHandle) {
  const { x, y } = CROP_HANDLES[handle];
  const reach = cornerStep(plane, "se");
  return plus(plane, across(plane, { x: x * reach.x, y: y * reach.y }));
}

/**
 * Where a handle puts a crop. The edges it holds move by the pointer's travel, stopping at the
 * picture's own edges, where nothing is cropped. `both` (Alt) moves the opposite edges as far the
 * other way, and `shape` (Shift) keeps the proportions of what is left. While the clip is upright,
 * the held edges snap to `lines`. `ahead` is how far inside its edge the handle of an edge out of
 * view was pressed: drawn in, that edge comes to the pointer at once, over nothing that showed.
 */
export function dragCrop(
  plane: PicturePlane,
  crop: Crop,
  handle: CropHandle,
  travel: Point,
  {
    both,
    shape,
    lines,
    reach,
    ahead = { x: 0, y: 0 },
  }: {
    both: boolean;
    shape: boolean;
    lines: Lines;
    reach: number;
    ahead?: Point;
  },
) {
  const step = within(plane, travel);
  const guides: { x: number | null; y: number | null } = { x: null, y: null };
  const [a, , , d] = plane.matrix;
  const along = (axis: "x" | "y", zoom: number) => {
    const side = CROP_HANDLES[handle][axis];
    const { from, to, end } = kept(plane, crop, axis);
    const size = Math.max(to - from, 1e-6);
    const middle = both || !side;
    const anchor = middle ? (from + to) / 2 : side < 0 ? to : from;
    // From the anchor to the edge: the size, or half of it when both edges move.
    const length = middle ? size / 2 : size;
    const limit =
      (middle ? end - Math.abs(anchor) : end - side * anchor) / length;
    const least = Math.min(1, MIN_CROPPED / size);
    let by = 1;
    let line: number | null = null;
    if (side) {
      const inward = step[axis] * -side > 0;
      const edge =
        anchor + side * length + step[axis] + (inward ? ahead[axis] : 0);
      by = ((edge - anchor) * side) / length;
      if (reach > 0 && isUpright(plane)) {
        let nearest = reach;
        for (const at of lines[axis]) {
          const factor = (((at - plane[axis]) / zoom - anchor) * side) / length;
          const gap = Math.abs(factor - by) * length * zoom;
          if (factor < least || factor > limit + 1e-6 || gap > nearest)
            continue;
          nearest = gap;
          line = at;
        }
        if (line !== null)
          by = (((line - plane[axis]) / zoom - anchor) * side) / length;
      }
      by = Math.min(limit, Math.max(least, by));
    }
    return {
      side,
      from,
      to,
      end,
      anchor,
      length,
      middle,
      limit,
      least,
      by,
      line,
    };
  };
  const [x, y] = [along("x", a), along("y", d)];
  if (shape) {
    // The edge pulled further from its place leads, and the other axis follows it.
    const lead =
      !y.side || (x.side && Math.abs(x.by - 1) >= Math.abs(y.by - 1)) ? x : y;
    const by = Math.min(x.limit, y.limit, Math.max(x.least, y.least, lead.by));
    if (by !== lead.by) lead.line = null;
    (lead === x ? y : x).line = null;
    x.by = y.by = by;
  }
  guides.x = x.line;
  guides.y = y.line;
  const cut = (
    { side, end, anchor, length, middle, by, line }: typeof x,
    edge: -1 | 1,
    size: number,
    saved: number,
  ) => {
    if (by === 1 || (!middle && side !== edge)) return saved;
    const at = anchor * edge + length * by;
    // Back at the picture's own edge, nothing is cropped.
    if (at >= end - 0.5) return 0;
    return Number((size / 2 - at).toFixed(line === null ? 0 : 2));
  };
  return {
    crop: {
      top: cut(y, -1, plane.height, crop.top),
      right: cut(x, 1, plane.width, crop.right),
      bottom: cut(y, 1, plane.height, crop.bottom),
      left: cut(x, -1, plane.width, crop.left),
    } satisfies Crop,
    guides,
  };
}
