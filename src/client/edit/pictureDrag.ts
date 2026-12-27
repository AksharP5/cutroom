import { NO_CLIP } from "../../shared/preview";
import type {
  PictureBox,
  PictureHit,
  PicturePlane,
} from "../../shared/preview";
import { SAFE_INSET, captionInset } from "../../shared/safeZones";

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
const within = ({ matrix: [a, b, c, d] }: PicturePlane, { x, y }: Point) => {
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
  /** The selected part, when it is in no clip. */
  part?: string,
): PictureHit | null {
  const targets = hits.filter((hit) => hit.painted || hit.clipId === selected);
  if (!cycle) return targets[0] ?? null;
  const painted = hits.filter((hit) => hit.painted);
  const at = painted.findIndex((hit) =>
    hit.clipId === NO_CLIP ? hit.part?.id === part : hit.clipId === selected,
  );
  return painted[(at + 1) % painted.length] ?? null;
}

/** The box round several clips, which snaps when they move together. */
export function boxAround(boxes: readonly PictureBox[]): PictureBox | null {
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y,
  };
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

/** Where a recorded drag put the clip, and the page time of the pointer event that put it there. */
export type Placed = Point & { at: number };

/** Where the pointer had the clip at each frame, by the pointer's own times rather than the page's. */
export function takePath({
  frames,
  placed,
}: {
  /** The timeline frames that played, each with the page time it was due. */
  frames: ReadonlyMap<number, number>;
  placed: readonly Placed[];
}) {
  let next = 0;
  let due = -Infinity;
  return [...frames].map(([frame, time]) => {
    due = Math.max(due, time);
    while (next < placed.length && placed[next]!.at <= due) next++;
    const from = placed[Math.max(0, next - 1)]!;
    const to = placed[next] ?? from;
    const share =
      to.at > from.at
        ? Math.max(0, Math.min(1, (due - from.at) / (to.at - from.at)))
        : 0;
    return {
      frame,
      x: Number((from.x + (to.x - from.x) * share).toFixed(1)),
      y: Number((from.y + (to.y - from.y) * share).toFixed(1)),
    };
  });
}
