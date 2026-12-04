import { expect, test } from "bun:test";
import { refusalTargets } from "../src/client/timeline/refusals";
import { applyAll, normalizeTimeline } from "../src/shared/timeline/apply";
import { CommandSchema } from "../src/shared/timeline/schema";
import type { Timeline } from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";

const makeTimeline = (
  clips: [id: string, track: number, at: number, frames: number][],
  opts: { locked?: number[]; autoSelectOff?: number[] } = {},
): Timeline => {
  const timeline = applyAll(
    normalizeTimeline({
      fps: { num: 30, den: 1 },
      duration: 600,
      tracks: [0, 1].map((index) => newTrack(index, "video")),
      clips: [],
      markers: [],
      range: { in: null, out: null },
    }),
    clips.map(([id, track, at, duration]) =>
      CommandSchema.parse({
        type: "insert",
        track,
        at,
        clip: { kind: "title", id, text: id, duration },
      }),
    ),
  );
  const locked = new Set(opts.locked ?? []);
  const autoSelectOff = new Set(opts.autoSelectOff ?? []);
  return {
    ...timeline,
    tracks: timeline.tracks.map((track) => ({
      ...track,
      locked: locked.has(track.index),
      autoSelect: !autoSelectOff.has(track.index),
    })),
  };
};

test("resolves clips named by refused commands", () => {
  const timeline = makeTimeline([
    ["a", 0, 0, 90],
    ["b", 0, 90, 90],
  ]);
  expect(
    refusalTargets(timeline, {
      commands: [
        CommandSchema.parse({
          type: "trim",
          clipId: "b",
          edge: "end",
          to: 90,
          ripple: true,
        }),
      ],
      frame: 90,
    }),
  ).toEqual([{ kind: "clip", clipId: "b", track: 0, start: 90, duration: 90 }]);
});

test("resolves clip under playhead when pre-check throws before commands are built", () => {
  const timeline = makeTimeline([
    ["a", 0, 0, 90],
    ["b", 0, 90, 90],
  ]);
  expect(refusalTargets(timeline, { frame: 90 })).toEqual([
    { kind: "clip", clipId: "b", track: 0, start: 90, duration: 90 },
  ]);
});

test("falls back to locked or non-auto-select clip under playhead when none is editable", () => {
  const timeline = makeTimeline([["a", 0, 0, 90]], { locked: [0] });
  expect(
    refusalTargets(timeline, {
      commands: [
        CommandSchema.parse({ type: "split", at: 30, autoSelect: true }),
      ],
      frame: 30,
    }),
  ).toEqual([{ kind: "clip", clipId: "a", track: 0, start: 0, duration: 90 }]);
});

test("returns empty when timeline is empty or playhead is in a gap with no selection", () => {
  const empty = makeTimeline([]);
  expect(refusalTargets(empty, { frame: 0 })).toEqual([]);

  const withGap = makeTimeline([
    ["a", 0, 0, 60],
    ["b", 0, 120, 60],
  ]);
  expect(refusalTargets(withGap, { frame: 90 })).toEqual([]);
});

test("resolves selected clips and edit-point edges", () => {
  const timeline = makeTimeline([
    ["a", 0, 0, 90],
    ["b", 0, 90, 90],
  ]);
  expect(refusalTargets(timeline, { selection: new Set(["a"]) })).toEqual([
    { kind: "clip", clipId: "a", track: 0, start: 0, duration: 90 },
  ]);
  expect(
    refusalTargets(timeline, {
      editPoint: { from: "a", to: "b", mode: "start" },
    }),
  ).toEqual([{ kind: "edge", id: "b", track: 0, frame: 90, edge: "start" }]);
});
