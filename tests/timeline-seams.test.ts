import { expect, test } from "bun:test";
import { seamsBetween } from "../src/client/timeline/seams";
import { applyAll, normalizeTimeline } from "../src/shared/timeline/apply";
import { CommandSchema } from "../src/shared/timeline/schema";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";

/** Titles a, b and c of 60 frames end to end on track 0, and d across the a-b cut on track 1. */
const cut = (): Timeline =>
  applyAll(
    normalizeTimeline({
      fps: { num: 30, den: 1 },
      duration: 600,
      tracks: [newTrack(0, "video"), newTrack(1, "video")],
      clips: [],
      markers: [],
      range: { in: null, out: null },
    }),
    (
      [
        ["a", 0, 0],
        ["b", 0, 60],
        ["c", 0, 120],
        ["d", 1, 45],
      ] as const
    ).map(([id, track, at]) =>
      CommandSchema.parse({
        type: "insert",
        track,
        at,
        clip: { kind: "title", id, text: id, duration: id === "d" ? 30 : 60 },
      }),
    ),
  );

const edit = (timeline: Timeline, command: CommandInput) =>
  applyAll(timeline, [CommandSchema.parse(command)]);

test("a ripple delete marks the cut on its own lane and on the lane it cut through", () => {
  const before = cut();
  const after = edit(before, { type: "remove", clipIds: ["b"], ripple: true });
  expect(seamsBetween(before, after)).toEqual([
    { track: 0, frame: 60 },
    { track: 1, frame: 60 },
  ]);
  // Undo marks the same places, from the other side.
  expect(seamsBetween(after, before)).toEqual([
    { track: 0, frame: 60 },
    { track: 1, frame: 60 },
  ]);
});

test("a razor marks the frame it cut at, and a ripple trim the end it left", () => {
  const before = cut();
  expect(
    seamsBetween(
      before,
      edit(before, { type: "split", at: 30, clipIds: ["a"] }),
    ),
  ).toEqual([{ track: 0, frame: 30 }]);
  expect(
    seamsBetween(
      before,
      edit(before, {
        type: "trim",
        clipId: "b",
        edge: "end",
        to: 100,
        ripple: true,
      }),
    ),
  ).toContainEqual({ track: 0, frame: 100 });
});

test("an edit that changes no clip marks nothing", () => {
  const before = cut();
  expect(
    seamsBetween(
      before,
      edit(before, { type: "setMarker", frame: 10, name: "Beat" }),
    ),
  ).toEqual([]);
});
