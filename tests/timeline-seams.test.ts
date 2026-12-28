import { expect, test } from "bun:test";
import { seamsOf } from "../src/client/timeline/seams";
import { applyAll, normalizeTimeline } from "../src/shared/timeline/apply";
import { CommandSchema } from "../src/shared/timeline/schema";
import type {
  Command,
  CommandInput,
  Timeline,
} from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";

/**
 * Titles of `frames` length on video tracks 0 to 3. Tracks 0 and 1 are sync-locked, track 2 is
 * locked and track 3 has sync lock off.
 */
const cut = (
  clips: [id: string, track: number, at: number, frames: number][],
): Timeline => {
  const timeline = applyAll(
    normalizeTimeline({
      fps: { num: 30, den: 1 },
      duration: 900,
      tracks: [0, 1, 2, 3].map((index) => newTrack(index, "video")),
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
  return {
    ...timeline,
    tracks: timeline.tracks.map((track, index) =>
      index === 2
        ? { ...track, locked: true }
        : index === 3
          ? { ...track, syncLock: false }
          : track,
    ),
  };
};

/** The edit, and its Undo read with the same commands. */
const both = (before: Timeline, input: CommandInput) => {
  const commands: Command[] = [CommandSchema.parse(input)];
  const after = applyAll(before, commands);
  return {
    edit: seamsOf(before, after, commands),
    undo: seamsOf(after, before, commands),
  };
};

const abc = (): [string, number, number, number][] => [
  ["a", 0, 0, 60],
  ["b", 0, 60, 60],
  ["c", 0, 120, 60],
];

test("a ripple delete marks the cut, and a sync-locked lane only where it had material in the cut", () => {
  // Only a later clip on V2: it moves up, nothing of it is cut.
  const later = both(cut([...abc(), ["d", 1, 300, 30]]), {
    type: "remove",
    clipIds: ["b"],
    ripple: true,
  });
  expect(later.edit).toEqual([{ track: 0, frame: 60 }]);
  expect(later.undo).toEqual([{ track: 0, frame: 60 }]);

  // A clip across the cut on V2 is cut there too.
  const across = both(cut([...abc(), ["d", 1, 45, 30]]), {
    type: "remove",
    clipIds: ["b"],
    ripple: true,
  });
  expect(across.edit).toEqual([
    { track: 0, frame: 60 },
    { track: 1, frame: 60 },
  ]);
  expect(across.undo).toEqual(across.edit);
});

test("adjacent cuts mark each lane where its material first changes, also on Undo", () => {
  const seams = both(cut([...abc(), ["d", 1, 120, 90]]), {
    type: "remove",
    clipIds: ["c", "b"],
    ripple: true,
  });
  expect(seams.edit).toEqual([
    { track: 0, frame: 60 },
    { track: 1, frame: 120 },
  ]);
  expect(seams.undo).toEqual(seams.edit);
});

test("a ripple delete leaves a locked lane and a lane without sync lock unmarked", () => {
  const seams = both(
    cut([...abc(), ["locked", 2, 45, 30], ["free", 3, 45, 30]]),
    { type: "remove", clipIds: ["b"], ripple: true },
  );
  expect(seams.edit).toEqual([{ track: 0, frame: 60 }]);
  expect(seams.undo).toEqual(seams.edit);
});

test("a ripple range delete inside one clip marks where the range starts", () => {
  const seams = both(cut([["title", 0, 0, 300]]), {
    type: "removeRange",
    from: 60,
    to: 120,
    ripple: true,
  });
  expect(seams.edit).toEqual([{ track: 0, frame: 60 }]);
  expect(seams.undo).toEqual(seams.edit);
});

test("a razor marks the frame it cut at, and a ripple trim the end it left", () => {
  expect(
    both(cut(abc()), { type: "split", at: 30, clipIds: ["a"] }).edit,
  ).toEqual([{ track: 0, frame: 30 }]);
  expect(
    both(cut(abc()), {
      type: "trim",
      clipId: "b",
      edge: "end",
      to: 100,
      ripple: true,
    }).edit,
  ).toEqual([{ track: 0, frame: 100 }]);
});

test("a nudge marks where the clip landed, and its Undo where it went back to", () => {
  const nudge = both(cut(abc()), { type: "move", clipIds: ["c"], by: 3 });
  expect(nudge.edit).toEqual([{ track: 0, frame: 123 }]);
  expect(nudge.undo).toEqual([{ track: 0, frame: 120 }]);
});

test("an edit that changes no clip marks nothing", () => {
  expect(
    both(cut(abc()), { type: "setMarker", frame: 10, name: "Beat" }).edit,
  ).toEqual([]);
});
