import { expect, test } from "bun:test";
import {
  clearRefusalMarks,
  refusalTargets,
  showRefusalMarks,
  useRefusals,
} from "../src/client/timeline/refusals";
import { addTransition, editKeys } from "../src/client/edit/keys";
import { TimelineError } from "../src/shared/timeline/errors";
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

test("explicit clipIds override selection and empty clipIds clear previous refusal marks", () => {
  const timeline = makeTimeline([
    ["a", 0, 0, 90],
    ["b", 0, 90, 90],
  ]);

  // Outgoing clip selected + W at the cut: trimRippleEndToPlayhead refuses against incoming clip b.
  let thrown: unknown;
  try {
    editKeys.trimRippleEndToPlayhead.commands(timeline, {
      selection: new Set(["a"]),
      frame: 90,
    });
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(TimelineError);
  const incomingIds = (thrown as TimelineError).clipIds;
  expect(incomingIds).toEqual(["b"]);
  expect(
    refusalTargets(timeline, {
      clipIds: incomingIds,
      selection: new Set(["a"]),
      frame: 90,
    }),
  ).toEqual([{ kind: "clip", clipId: "b", track: 0, start: 90, duration: 90 }]);

  // Targetless refusal (clipIds: []) never guesses from selection or frame and clears previous marks.
  showRefusalMarks("p1", "main", [
    { kind: "clip", clipId: "b", track: 0, start: 90, duration: 90 },
  ]);
  expect(useRefusals.getState().refusal?.marks).toHaveLength(1);
  const empty = refusalTargets(timeline, {
    clipIds: [],
    selection: new Set(["a"]),
    frame: 90,
  });
  expect(empty).toEqual([]);
  showRefusalMarks("p1", "main", empty);
  expect(useRefusals.getState().refusal).toBeNull();
  clearRefusalMarks();
});

test("audio-only transition refusal targets the audio cut clips rather than video", () => {
  const timeline = applyAll(
    normalizeTimeline({
      fps: { num: 30, den: 1 },
      duration: 300,
      tracks: [newTrack(0, "video"), newTrack(1, "audio")],
      clips: [],
      markers: [],
      range: { in: null, out: null },
    }),
    [
      CommandSchema.parse({
        type: "insert",
        track: 0,
        at: 0,
        clip: {
          kind: "title",
          id: "v1",
          text: "v1",
          duration: 180,
        },
      }),
      CommandSchema.parse({
        type: "insert",
        track: 1,
        at: 0,
        clip: {
          kind: "audio",
          id: "a1",
          src: "a.wav",
          mediaStart: 0,
          sourceDuration: 3,
          duration: 90,
        },
      }),
      CommandSchema.parse({
        type: "insert",
        track: 1,
        at: 90,
        clip: {
          kind: "audio",
          id: "a2",
          src: "b.wav",
          mediaStart: 0,
          sourceDuration: 3,
          duration: 90,
        },
      }),
    ],
  );
  const fullMedia: Timeline = {
    ...timeline,
    clips: timeline.clips.map((clip) =>
      clip.id === "a1" || clip.id === "a2"
        ? { ...clip, mediaStart: 0, sourceDuration: 3 }
        : clip,
    ),
  };
  let thrown: unknown;
  try {
    addTransition(fullMedia, { selection: new Set(), frame: 90 }, "audio");
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(TimelineError);
  expect((thrown as TimelineError).clipIds).toEqual(["a1", "a2"]);
  expect(
    refusalTargets(fullMedia, {
      clipIds: (thrown as TimelineError).clipIds,
      frame: 90,
    }),
  ).toEqual([
    { kind: "clip", clipId: "a1", track: 1, start: 0, duration: 90 },
    { kind: "clip", clipId: "a2", track: 1, start: 90, duration: 90 },
  ]);
});
