import { expect, test } from "bun:test";
import {
  contains,
  cornerAt,
  croppedPlane,
  dragCorner,
  dragCrop,
  dragOffset,
  holdOpposite,
  pickHit,
  snapLines,
  snapTurn,
  turnBetween,
} from "../src/client/edit/pictureDrag";

const box = { x: 0, y: 0, width: 10, height: 10 };
const hit = (clipId: string, painted: boolean) => ({ clipId, painted, box });
const frame = { width: 1920, height: 1080 };
const hidden = { safeZones: false, grid: false };
const lines = snapLines(frame, hidden, []);

test("a press picks what is drawn on top, unless the selected clip's box lies above it", () => {
  // A title's empty box over a video: the video is what the pointer is on.
  const stack = [hit("title", false), hit("video", true)];
  expect(pickHit(stack, null, false)?.clipId).toBe("video");
  // Once the title is selected its whole box grabs it.
  expect(pickHit(stack, "title", false)?.clipId).toBe("title");
  // A badge drawn over the selected video is still picked first.
  expect(
    pickHit([hit("badge", true), hit("video", true)], "video", false)?.clipId,
  ).toBe("badge");
  expect(pickHit([hit("title", false)], null, false)).toBeNull();
});

test("Alt steps down through the drawn clips and wraps to the top", () => {
  const stack = [hit("badge", true), hit("box", false), hit("video", true)];
  expect(pickHit(stack, null, true)?.clipId).toBe("badge");
  expect(pickHit(stack, "badge", true)?.clipId).toBe("video");
  expect(pickHit(stack, "video", true)?.clipId).toBe("badge");
  expect(pickHit([], "video", true)).toBeNull();
});

test("a drag lands on whole pixels and Shift keeps the larger direction", () => {
  const free = { axis: false, box: null, lines, reach: 0 };
  expect(dragOffset({ x: 12.4, y: -7.6 }, free)).toMatchObject({
    dx: 12,
    dy: -8,
  });
  expect(
    dragOffset({ x: 12.4, y: -30.2 }, { ...free, axis: true }),
  ).toMatchObject({ dx: 0, dy: -30 });
});

test("a box snaps its edges and centre to the frame's, exactly, within reach only", () => {
  // 301 px wide, so its centre is on a half pixel: snapping must still centre it exactly.
  const title = { x: 100, y: 900, width: 301, height: 80 };
  const options = { axis: false, box: title, lines, reach: 6 };
  expect(dragOffset({ x: 706, y: 0 }, options)).toEqual({
    dx: 709.5,
    dy: 0,
    guides: { x: 960, y: null },
  });
  // Left edge to the frame's left edge, bottom edge to its bottom.
  expect(dragOffset({ x: -97, y: 103 }, options)).toEqual({
    dx: -100,
    dy: 100,
    guides: { x: 0, y: 1080 },
  });
  expect(dragOffset({ x: 690, y: 40 }, options).guides).toEqual({
    x: null,
    y: null,
  });
  // The snap bypass and a locked axis both leave the pointer's own travel.
  expect(dragOffset({ x: 706, y: 0 }, { ...options, reach: 0 }).dx).toBe(706);
  expect(dragOffset({ x: 2, y: 103 }, { ...options, axis: true })).toEqual({
    dx: 0,
    dy: 100,
    guides: { x: null, y: 1080 },
  });
});

test("safe zones, the grid and other clips pull a box only while they show", () => {
  expect(snapLines(frame, hidden, [])).toEqual({
    x: [0, 960, 1920],
    y: [0, 540, 1080],
  });
  // The hyperframes-studio skill's boxes: action-safe 5% in, title-safe 10% in.
  const safe = snapLines(frame, { safeZones: true, grid: false }, []);
  expect([...safe.x].sort((a, b) => a - b)).toEqual([
    0, 96, 192, 960, 1728, 1824, 1920,
  ]);
  expect(new Set(safe.y)).toEqual(new Set([0, 54, 108, 540, 972, 1026, 1080]));
  // A vertical frame lifts the caption line to 28% from the bottom.
  expect(
    snapLines(
      { width: 1080, height: 1920 },
      { safeZones: true, grid: false },
      [],
    ).y,
  ).toContain(1382.4);
  expect(snapLines(frame, { safeZones: false, grid: true }, []).x).toEqual([
    0, 960, 1920, 640, 1280,
  ]);
  const badge = { x: 1400, y: 200, width: 200, height: 100 };
  expect(snapLines(frame, hidden, [badge])).toEqual({
    x: [0, 960, 1920, 1400, 1500, 1600],
    y: [0, 540, 1080, 200, 250, 300],
  });
});

test("a dragged box snaps to the nearest line of any kind", () => {
  const title = { x: 100, y: 100, width: 400, height: 100 };
  const badge = { x: 1400, y: 600, width: 200, height: 100 };
  const options = {
    axis: false,
    box: title,
    lines: snapLines(frame, { safeZones: true, grid: false }, [badge]),
    reach: 6,
  };
  // The title's centre (300) meets the badge's centre (1500); its top (100) meets title-safe.
  expect(dragOffset({ x: 1197, y: 5 }, options)).toEqual({
    dx: 1200,
    dy: 8,
    guides: { x: 1500, y: 108 },
  });
  // Its right edge lands three pixels short of the badge's left edge.
  expect(dragOffset({ x: 897, y: 300 }, options).guides.x).toBe(1400);
});

/** 1080 x 1920 footage fitted in a landscape frame: 607.5 px wide, with bars either side. */
const portrait = {
  x: 960,
  y: 540,
  matrix: [1, 0, 0, 1] as [number, number, number, number],
  width: 1920,
  height: 1080,
  bars: [656.25, 0] as [number, number],
};
const turned = (degrees: number, scale = 1) => {
  const cos = Math.cos((degrees * Math.PI) / 180) * scale;
  const sin = Math.sin((degrees * Math.PI) / 180) * scale;
  return {
    ...portrait,
    matrix: [cos, sin, -sin, cos] as [number, number, number, number],
  };
};
const still = { free: false, opposite: false, lines, reach: 0 };

test("a corner is the picture's, not its bars', and turns with the clip", () => {
  expect(cornerAt(portrait, "se")).toEqual({ x: 1263.75, y: 1080 });
  const corner = cornerAt(turned(90, 0.5), "ne");
  expect(corner.x).toBeCloseTo(960 + 270);
  expect(corner.y).toBeCloseTo(540 + 151.875);
  const plane = turned(90);
  const box = { x: 420, y: 236.25, width: 1080, height: 607.5, plane };
  expect(contains(box, { x: 1490, y: 540 })).toBe(true);
  expect(contains(box, { x: 960, y: 1000 })).toBe(false);
});

test("a corner scales about the centre, and with Alt about the corner across from it", () => {
  // Doubling the distance from the centre.
  expect(dragCorner(portrait, "se", { x: 303.75, y: 540 }, still).by).toEqual({
    x: 2,
    y: 2,
  });
  // The same travel is half the diagonal from the corner across.
  const { by } = dragCorner(
    portrait,
    "se",
    { x: 303.75, y: 540 },
    { ...still, opposite: true },
  );
  expect(by.x).toBeCloseTo(1.5);
  for (const plane of [portrait, turned(30, 0.6)]) {
    const moved = holdOpposite(plane, "se", { x: 1.5, y: 1.2 });
    const [a, b, c, d] = plane.matrix;
    const after = {
      ...plane,
      x: plane.x + moved.x,
      y: plane.y + moved.y,
      matrix: [a * 1.5, b * 1.5, c * 1.2, d * 1.2] as typeof plane.matrix,
    };
    expect(cornerAt(after, "nw").x).toBeCloseTo(cornerAt(plane, "nw").x);
    expect(cornerAt(after, "nw").y).toBeCloseTo(cornerAt(plane, "nw").y);
  }
});

test("Shift scales a turned clip along its own sides", () => {
  // Turned a quarter, the clip's width runs down the picture.
  const { by } = dragCorner(
    turned(90),
    "ne",
    { x: 0, y: 303.75 },
    { ...still, free: true },
  );
  expect(by.x).toBeCloseTo(2);
  expect(by.y).toBeCloseTo(1);
});

test("either moving edge of an upright clip snaps to a line, and a turned clip's does not", () => {
  // 1920 / 607.5 fills the frame; the pointer stops 5 px short of it.
  const almost = { x: 960 - 303.75 - 5, y: (960 / 303.75 - 1) * 540 - 9 };
  const filled = dragCorner(portrait, "se", almost, { ...still, reach: 8 });
  expect(filled.by.x * 303.75).toBeCloseTo(960);
  expect(filled.guides).toEqual({ x: 1920, y: null });
  // A line on the far side holds the edge that moves away from the pointer.
  const far = dragCorner(
    portrait,
    "se",
    { x: 97, y: 172 },
    { ...still, lines: { x: [560], y: [] }, reach: 8 },
  );
  expect(960 - far.by.x * 303.75).toBeCloseTo(560);
  expect(
    dragCorner(turned(10), "se", almost, { ...still, reach: 8 }).guides,
  ).toEqual({ x: null, y: null });
});

test("a turn counts past half a circle, steps with Shift and holds near 45°", () => {
  expect(turnBetween({ x: -1, y: -0.1 }, { x: -1, y: 0.1 })).toBeCloseTo(
    -11.42,
  );
  expect(snapTurn(98.7, true, true)).toBe(105);
  expect(snapTurn(88.4, false, true)).toBe(90);
  expect(snapTurn(88.4, false, false)).toBe(88.4);
  expect(snapTurn(87.93, false, true)).toBe(87.9);
});

const whole = { top: 0, right: 0, bottom: 0, left: 0 };
const cropping = { both: false, shape: false, lines, reach: 0 };

test("a crop starts at a fitted picture's own edge and ends there again", () => {
  const { crop } = dragCrop(portrait, whole, "w", { x: 100, y: 40 }, cropping);
  expect(crop).toEqual({ ...whole, left: 756 });
  expect(cornerAt(croppedPlane(portrait, crop), "nw")).toEqual({
    x: 756,
    y: 0,
  });
  // Dragged back past the edge of the picture, nothing is cropped, not even its bars.
  expect(
    dragCrop(portrait, crop, "w", { x: -300, y: 0 }, cropping).crop,
  ).toEqual(whole);
  // An edge stops before the one across from it.
  expect(
    dragCrop(portrait, whole, "e", { x: -5000, y: 0 }, cropping).crop.right,
  ).toBe(Math.round(1920 - 656.25 - 8));
});

test("Alt crops both sides alike and Shift keeps the shape of what is left", () => {
  expect(
    dragCrop(
      portrait,
      whole,
      "n",
      { x: 0, y: 108 },
      { ...cropping, both: true },
    ).crop,
  ).toEqual({ ...whole, top: 108, bottom: 108 });
  const { crop } = dragCrop(
    portrait,
    whole,
    "se",
    { x: 0, y: -540 },
    { ...cropping, shape: true },
  );
  expect(crop).toEqual({
    ...whole,
    bottom: 540,
    right: Math.round(656.25 + 303.75),
  });
});

test("a turned clip crops along its own sides, and an upright one snaps to lines", () => {
  // Turned a quarter at half size, the clip's top faces right.
  const { crop } = dragCrop(
    turned(90, 0.5),
    whole,
    "n",
    { x: -50, y: 0 },
    cropping,
  );
  expect(crop).toEqual({ ...whole, top: 100 });
  const snapped = dragCrop(
    portrait,
    whole,
    "w",
    { x: 300, y: 0 },
    { ...cropping, reach: 8 },
  );
  expect(snapped.crop.left).toBe(960);
  expect(snapped.guides).toEqual({ x: 960, y: null });
});

test("an edge out of view comes to the pointer once it is drawn in", () => {
  // Three times its size, the picture's top is 1080 px above the frame's.
  const large = turned(0, 3);
  const ahead = { x: 0, y: 372 };
  expect(
    dragCrop(large, whole, "n", { x: 0, y: 30 }, { ...cropping, ahead }).crop,
  ).toEqual({ ...whole, top: 382 });
  expect(
    dragCrop(large, whole, "n", { x: 0, y: -30 }, { ...cropping, ahead }).crop,
  ).toEqual(whole);
});
