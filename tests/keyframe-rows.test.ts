import { expect, test } from "bun:test";
import {
  keyframeShift,
  keysOf,
  moveKeyframes,
  positionPath,
} from "../src/client/timeline/keyframeGroup";
import { trackRows } from "../src/client/timeline/math";
import type { KeyframeKey } from "../src/client/timeline/selection";
import { applyAll } from "../src/shared/timeline/apply";
import {
  CommandBatchSchema,
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import { parseComposition } from "../src/server/timeline/composition";
import { countingIds } from "./clip-ids";

const page = `<!doctype html><html><body><main id="main" data-composition-id="main" data-duration="4" data-fps="30"><div id="logo" data-start="0" data-duration="2" data-track-index="0" data-cutroom-keyframes="scale 0 1 1, 0.333333 2 2, 0.666667 1 1; opacity 0 0, 0.333333 1, 1 0.5"></div></main></body></html>`;
const { timeline } = parseComposition(page, emptyTimelineSettings());
const logo = timeline.clips[0]!;
const keys = (...names: KeyframeKey[]) => new Set(names);
const framesAfter = (picked: ReadonlySet<KeyframeKey>, by: number) => {
  const { keyframes } = applyAll(
    timeline,
    moveKeyframes(logo, picked, by).map((command) =>
      CommandSchema.parse(command),
    ),
    { newId: countingIds },
  ).clips[0]!;
  return {
    scale: keyframes?.scale?.map(({ frame }) => frame),
    opacity: keyframes?.opacity?.map(({ frame }) => frame),
  };
};

test("keyframes moved together land where neighbours of the selection stood", () => {
  // Each lands on a frame the next one is leaving, in both directions.
  expect(framesAfter(keys("scale:0", "scale:10", "scale:20"), 10)).toEqual({
    scale: [10, 20, 30],
    opacity: [0, 10, 30],
  });
  expect(framesAfter(keys("scale:10", "scale:20", "opacity:30"), -5)).toEqual({
    scale: [0, 5, 15],
    opacity: [0, 10, 25],
  });
});

test("a long move across rows fits in one edit and preserves trimmed keys and curves", () => {
  const points = Array.from({ length: 501 }, (_, frame) => frame);
  const position = [-1, ...points].map((frame) => ({
    frame,
    value: { x: frame, y: 0 },
    ease: "hold" as const,
  }));
  const opacity = [...points, 510].map((frame) => ({
    frame,
    value: 0.5,
    ease: "ease-out" as const,
  }));
  const shot = { ...logo, duration: 510, keyframes: { position, opacity } };
  const selected = new Set([
    ...keysOf(shot, "position"),
    ...keysOf(shot, "opacity"),
  ]);
  const batch = CommandBatchSchema.parse({
    expectedRevision: "before",
    commands: moveKeyframes(shot, selected, 1),
  });
  const moved = applyAll(
    { ...timeline, duration: shot.duration, clips: [shot] },
    batch.commands,
  ).clips[0]!.keyframes!;
  expect(moved.position?.[0]).toEqual(position[0]);
  expect(moved.position?.[1]).toEqual({
    frame: 1,
    value: { x: 0, y: 0 },
    ease: "hold",
  });
  expect(moved.opacity?.at(-2)).toEqual({
    frame: 501,
    value: 0.5,
    ease: "ease-out",
  });
  expect(moved.opacity?.at(-1)).toEqual(opacity.at(-1));
});

test("a group move refuses missing keys, stationary keys and destinations beyond the clip", () => {
  const move = (frames: number[], by: number) => () =>
    applyAll(timeline, [
      CommandSchema.parse({
        type: "moveKeyframes",
        clipId: "logo",
        property: "scale",
        frames,
        by,
      }),
    ]);
  expect(move([0, 11], 1)).toThrow("no scale keyframe at frame 11");
  expect(move([0, 10], 10)).toThrow("already has a scale keyframe at frame 20");
  expect(move([10, 20], 40)).toThrow("Frame 60 is outside");
});

test("a group stops at the clip's ends and beside a keyframe that stays", () => {
  expect(keyframeShift(logo, keys("scale:0", "scale:20"), -8)).toBe(0);
  expect(keyframeShift(logo, keys("scale:20", "opacity:10"), 500)).toBe(39);
  // Opacity already has a keyframe at 30, so the group stops a frame short of it.
  expect(keyframeShift(logo, keys("scale:20", "opacity:10"), 20)).toBe(19);
  // A keyframe of another property is no obstacle.
  expect(keyframeShift(logo, keys("scale:20"), 10)).toBe(10);
});

test("a path covers only what plays, from where a trimmed clip starts and to where it ends", () => {
  const point = (frame: number, x: number) => ({
    frame,
    value: { x, y: 0 },
    ease: "linear" as const,
  });
  const spots = (...position: ReturnType<typeof point>[]) =>
    positionPath({ ...logo, keyframes: { position } }).map(
      ({ frame, value, keyed }) => [frame, Math.round(value.x), keyed],
    );
  expect(spots(point(-10, 0), point(10, 200), point(69, 790))).toEqual([
    [0, 100, false],
    [10, 200, true],
    [59, 690, false],
  ]);
  expect(spots(point(0, 0), point(59, 590))).toEqual([
    [0, 0, true],
    [59, 590, true],
  ]);
  expect(spots(point(10, 5))).toEqual([]);
  expect(spots(point(70, 0), point(80, 5))).toEqual([]);
});

test("an open clip's rows push the lanes under it down and take their height from the room all lanes share", () => {
  const sizes = {
    video: 56,
    audio: 44,
    seam: 1,
    divider: 2,
    fill: { height: 240, compact: 32 },
  };
  const closed = trackRows([], sizes);
  const open = trackRows([], { ...sizes, under: { track: 0, height: 66 } });
  const [picture, sound] = open.rows;
  expect(sound!.top).toBe(picture!.top + picture!.height + 1 + 66 + 2);
  expect(Math.abs(open.height - closed.height)).toBeLessThanOrEqual(2);
});
