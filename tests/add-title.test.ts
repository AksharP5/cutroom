import { expect, test } from "bun:test";
import { addTitleCommands } from "../src/client/edit/addTitle";
import { applyAll, normalizeTimeline } from "../src/shared/timeline/apply";
import { CommandSchema } from "../src/shared/timeline/schema";
import type { CommandInput, Timeline } from "../src/shared/timeline/schema";
import { newTrack } from "../src/shared/timeline/tracks";

/** V1, V2 and V3 are tracks 0, 1 and 4; A1 is track 2. `titles` are [track, start, frames]. */
const layout = (
  video: number[],
  titles: [track: number, start: number, frames: number][] = [],
  locked: number[] = [],
): Timeline =>
  applyAll(
    normalizeTimeline({
      fps: { num: 30, den: 1 },
      duration: 600,
      tracks: [
        ...video.map((index) => ({
          ...newTrack(index, "video"),
          locked: locked.includes(index),
        })),
        newTrack(2, "audio"),
      ],
      clips: [],
      markers: [],
      range: { in: null, out: null },
    }),
    titles.map(([track, at, duration], index) =>
      CommandSchema.parse({
        type: "insert",
        track,
        at,
        clip: { kind: "title", id: `t${index}`, text: "Held", duration },
      }),
    ),
  );

/** Presses the key with V1 as the video destination and says where the new title went. */
const add = (timeline: Timeline, at = 90) => {
  const commands = addTitleCommands(timeline, timeline.tracks[0]!, at).map(
    (command) => CommandSchema.parse(command),
  );
  const after = applyAll(timeline, commands);
  const [title] = after.clips.filter((clip) => clip.text === "Title");
  return {
    title,
    madeTrack: after.tracks.length > timeline.tracks.length,
    others: after.clips.filter((clip) => clip !== title),
  };
};

test("a new title takes the free video track above the destination, for five seconds, lower left", () => {
  const { title, madeTrack } = add(layout([0, 1]));
  expect(title).toMatchObject({
    track: 1,
    start: 90,
    duration: 150,
    title: { position: "lower-left" },
  });
  expect(madeTrack).toBe(false);
});

test("a title never lands on a clip: an occupied track above is passed over", () => {
  // V2 holds a clip under the playhead, so the next free track up takes the title.
  const next = layout([0, 1, 4], [[1, 200, 60]]);
  expect(add(next)).toMatchObject({ title: { track: 4 }, madeTrack: false });
  // With every track above taken, a new one goes on top and the clips below are untouched.
  const full = layout([0, 1], [[1, 200, 60]]);
  const result = add(full);
  expect(result).toMatchObject({ title: { track: 3 }, madeTrack: true });
  expect(result.others).toEqual(full.clips);
  // A clip that ends where the title starts, or starts where it ends, leaves the track free.
  const beside = layout(
    [0, 1],
    [
      [1, 0, 90],
      [1, 240, 60],
    ],
  );
  expect(add(beside)).toMatchObject({ title: { track: 1 }, madeTrack: false });
});

test("with no video track above the destination, the title gets a new track at the top", () => {
  expect(add(layout([0]))).toMatchObject({
    title: { track: 3 },
    madeTrack: true,
  });
});

test("a locked track above is skipped", () => {
  expect(add(layout([0, 1, 4], [], [1]))).toMatchObject({
    title: { track: 4 },
    madeTrack: false,
  });
});

test("on an empty timeline the title goes above V1, which stays the destination", () => {
  const empty = normalizeTimeline({
    fps: { num: 30, den: 1 },
    duration: 0,
    tracks: [],
    clips: [],
    markers: [],
    range: { in: null, out: null },
  });
  const after = applyAll(
    empty,
    addTitleCommands(empty, newTrack(0, "video"), 0).map((command) =>
      CommandSchema.parse(command),
    ),
  );
  expect(after.tracks.map(({ index, kind }) => [index, kind])).toEqual([
    [0, "video"],
    [1, "video"],
  ]);
  expect(after.clips).toMatchObject([{ track: 1, text: "Title" }]);
});

test("a title added at the playhead is visible there and skips a disabled track", () => {
  const timeline = layout([0, 1, 4]);
  const disabled = {
    ...timeline,
    tracks: timeline.tracks.map((track) =>
      track.index === 1 ? { ...track, enabled: false } : track,
    ),
  };
  const { title } = add(disabled);
  expect(title).toMatchObject({ track: 4, title: { in: { preset: "none" } } });
});

test("a title goes above footage on a higher track, unless that footage is off or a cutout", () => {
  const covered = applyAll(layout([0, 1, 4]), [
    CommandSchema.parse({
      type: "insert",
      track: 4,
      at: 200,
      clip: { kind: "video", id: "shot", src: "screen.mp4", duration: 60 },
    }),
  ]);
  const shot = (change: Partial<Timeline["clips"][number]>): Timeline => ({
    ...covered,
    clips: covered.clips.map((clip) => ({ ...clip, ...change })),
  });
  expect(add(covered)).toMatchObject({ title: { track: 5 }, madeTrack: true });
  // Footage that starts after the title ends hides nothing.
  expect(add(covered, 0)).toMatchObject({ title: { track: 1 } });
  expect(add(shot({ enabled: false }))).toMatchObject({ title: { track: 1 } });
  expect(add(shot({ background: { shrink: 0, soften: 0 } }))).toMatchObject({
    title: { track: 1 },
  });
});

test("a title goes above a graphic on a higher track that shows at any point in its length", () => {
  const graphic = (clip: object, at = 200) =>
    applyAll(layout([0, 1, 4]), [
      CommandSchema.parse({
        type: "insert",
        track: 4,
        at,
        clip: { id: "stats", duration: 60, ...clip },
      }),
    ]);
  const scene = graphic({ kind: "composition", src: "stats.html" });
  expect(add(scene)).toMatchObject({ title: { track: 5 }, madeTrack: true });
  expect(add(graphic({ kind: "title", text: "Name" }))).toMatchObject({
    title: { track: 5 },
  });
  expect(add(scene, 0)).toMatchObject({ title: { track: 1 } });
  // An adjustment layer above still colours the title.
  expect(add(graphic({ kind: "adjustment" }))).toMatchObject({
    title: { track: 1 },
  });
});

/** Camera on V1, B-roll from 90 to 240 on V2, captions throughout on a locked, named V3. */
const captioned = (above: CommandInput[] = []): Timeline => {
  const built = applyAll(
    layout([0, 1, 4]),
    [
      ...[
        { track: 0, at: 0, id: "camera", duration: 600 },
        { track: 1, at: 90, id: "broll", duration: 150 },
        { track: 4, at: 0, id: "captions", duration: 600 },
      ].map(({ track, at, id, duration }) => ({
        type: "insert",
        track,
        at,
        clip:
          id === "captions"
            ? { kind: "composition", id, src: "captions.html", duration }
            : { kind: "video", id, src: `${id}.mp4`, duration, muted: true },
      })),
      ...above,
      {
        type: "setTrack",
        index: 4,
        name: "Captions",
        locked: true,
        autoSelect: false,
      },
    ].map((command) => CommandSchema.parse(command)),
  );
  return {
    ...built,
    clips: built.clips.map((clip) =>
      clip.id === "captions" ? { ...clip, captions: true } : clip,
    ),
  };
};
/** What the video tracks hold from the bottom up, as clip ids. */
const stacked = ({ tracks, clips }: Timeline) =>
  tracks
    .filter(({ kind }) => kind === "video")
    .toSorted((a, b) => a.index - b.index)
    .map(({ index }) =>
      clips
        .filter(({ track }) => track === index)
        .map(({ id, text }) => (text === "Title" ? "title" : id)),
    );
const withTitle = (timeline: Timeline, at: number) =>
  applyAll(
    timeline,
    addTitleCommands(timeline, timeline.tracks[0]!, at).map((command) =>
      CommandSchema.parse(command),
    ),
  );

test("a title over busy B-roll goes under the captions, whose track keeps its settings", () => {
  const before = captioned();
  const after = withTitle(before, 90);
  expect(stacked(after)).toEqual([
    ["camera"],
    ["broll"],
    ["title"],
    ["captions"],
  ]);
  const on = (timeline: Timeline, id: string) => {
    const { track } = timeline.clips.find((clip) => clip.id === id)!;
    const { index: _, ...settings } = timeline.tracks.find(
      ({ index }) => index === track,
    )!;
    return settings;
  };
  expect(on(after, "captions")).toEqual(on(before, "captions"));
  expect(after.tracks.find(({ index }) => index === 4)).toEqual(
    newTrack(4, "video"),
  );
  // Where V2 is free the title goes there and no track moves.
  expect(stacked(withTitle(before, 300))).toEqual([
    ["camera"],
    ["broll", "title"],
    ["captions"],
  ]);
});

test("clips put above the captions stay above them, and captions hidden there don't hold a title down", () => {
  const above = (at: number): CommandInput[] => [
    { type: "setTrack", index: 9, kind: "video" },
    {
      type: "insert",
      track: 9,
      at,
      clip: {
        kind: "video",
        id: "card",
        src: "card.mp4",
        duration: 200,
        muted: true,
      },
    },
  ];
  expect(stacked(withTitle(captioned(above(300)), 90))).toEqual([
    ["camera"],
    ["broll"],
    ["title"],
    ["captions"],
    ["card"],
  ]);
  expect(stacked(withTitle(captioned(above(60)), 90))).toEqual([
    ["camera"],
    ["broll"],
    ["captions"],
    ["card"],
    ["title"],
  ]);
  // A camera inset leaves the captions in view, so they still count.
  const inset = captioned([
    ...above(60),
    { type: "setClip", clipId: "card", scaleX: 0.3, scaleY: 0.3 },
  ]);
  expect(stacked(withTitle(inset, 90))).toEqual([
    ["camera"],
    ["broll"],
    ["title"],
    ["captions"],
    ["card"],
  ]);
});
