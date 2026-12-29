import { expect, test } from "bun:test";
import {
  applyAll,
  frameTime,
  normalizeTimeline,
} from "../src/shared/timeline/apply";
import { clipFades } from "../src/shared/timeline/mix";
import { defaultTitle } from "../src/shared/timeline/title";
import { CommandSchema } from "../src/shared/timeline/schema";
import type { Clip, Timeline, Track } from "../src/shared/timeline/schema";
import {
  beginDrag,
  bladePreview,
  cursorForIntent,
  dragPreview,
  dropPreview,
  placedMedia,
  idle,
  intentAt,
  snap,
  snapTargets,
  step,
} from "../src/client/timeline/gesture";
import type { Drag, Gesture, Preview } from "../src/client/timeline/gesture";
import { gainLevel } from "../src/client/timeline/mix";
import {
  anchorsChanged,
  editAnchors,
  undoOver,
} from "../src/client/edit/anchors";

const clip = (
  id: string,
  track: number,
  start: number,
  duration: number,
  extra: Partial<Clip> = {},
): Clip => ({
  id,
  track,
  kind: track >= 2 ? "audio" : "video",
  start,
  duration,
  mediaStart: 0,
  playbackRate: 1,
  src: null,
  sourceDuration: null,
  link: null,
  label: null,
  volume: null,
  opacity: null,
  x: null,
  y: null,
  scaleX: null,
  scaleY: null,
  rotation: null,
  crop: null,
  keyframes: null,
  text: null,
  title: null,
  region: null,
  adjustment: false,
  style: {},
  fadeIn: 0,
  fadeOut: 0,
  transitionIn: null,
  transitionOut: null,
  automation: null,
  fx: [],
  carve: null,
  grade: null,
  background: null,
  enabled: true,
  hasAudio: false,
  startRef: null,
  ...extra,
});

/**
 * V1 is track 0 and V2 track 1; A1 is track 2. Shots a and b butt at 100 with a gap before c;
 * a has linked sound, and b is 200 frames of source showing its middle 100.
 */
const sequence = (tracks: Partial<Track>[] = []): Timeline =>
  normalizeTimeline({
    fps: { num: 30, den: 1 },
    duration: 600,
    tracks: [0, 1, 2].map((index) => ({
      index,
      kind: index >= 2 ? "audio" : "video",
      name: null,
      locked: false,
      autoSelect: true,
      syncLock: true,
      enabled: true,
      muted: false,
      solo: false,
      volume: 1,
      fx: [],
      ...tracks.find((track) => track.index === index),
    })),
    clips: [
      clip("a", 0, 0, 100, { link: "lk" }),
      clip("a-sound", 2, 0, 100, { link: "lk" }),
      clip("b", 0, 100, 100, {
        src: "b.mp4",
        mediaStart: 50 / 30,
        sourceDuration: 200 / 30,
      }),
      clip("c", 0, 300, 100),
    ],
    markers: [
      { id: "m", frame: 250, duration: 0, name: "", note: "", color: "blue" },
    ],
    range: { in: null, out: null },
  });

const places = (timeline: Timeline) =>
  Object.fromEntries(
    timeline.clips.map((item) => [
      item.id,
      [item.track, item.start, item.duration],
    ]),
  );
/** The timeline a preview's commands make, which is what the release sends. */
const committed = (timeline: Timeline, preview: Preview) =>
  places(
    applyAll(
      timeline,
      preview.commands.map((command) => CommandSchema.parse(command)),
    ),
  );

const drag = (
  intent: Drag["intent"],
  selection: string[],
  origin: number,
  timeline = sequence(),
  playhead = 0,
) => beginDrag(timeline, intent, new Set(selection), origin, playhead);

test("the outer six pixels trim through the gain band, while the middle adjusts gain", () => {
  const timeline = sequence();
  const audio = clip("music", 2, 0, 240, { hasAudio: true });
  for (const [x, edge] of [
    [0, "start"],
    [5.9, "start"],
    [194, "end"],
    [199, "end"],
  ] as const)
    expect(
      intentAt("pointer", timeline, {
        clip: audio,
        x,
        width: 200,
        mix: "gain",
      }),
    ).toEqual({ kind: "trim", clipId: "music", edge, ripple: false });
  for (const x of [6, 100, 193.9])
    expect(
      intentAt("pointer", timeline, {
        clip: audio,
        x,
        width: 200,
        mix: "gain",
      }),
    ).toMatchObject({ kind: "gain", clipId: "music" });
  expect(
    intentAt("pointer", timeline, {
      clip: audio,
      x: 20,
      width: 200,
      mix: "fadeIn",
    }),
  ).toEqual({ kind: "fade", clipId: "music", edge: "fadeIn" });
});

test("a horizontal envelope press hands off to a move once, while a vertical drag is gain from its first pixel", () => {
  const press = step(idle, {
    type: "press",
    intent: { kind: "gain", clipId: "a", alone: true },
    point: { x: 0, y: 0 },
    at: 0,
  }).gesture;
  const horizontal = step(press, {
    type: "move",
    point: { x: 4, y: 1 },
  }).gesture;
  expect(horizontal).toMatchObject({
    phase: "dragging",
    intent: { kind: "move", clipId: "a", alone: true },
  });
  expect(
    step(horizontal, { type: "move", point: { x: 4, y: 20 } }).gesture,
  ).toMatchObject({ intent: { kind: "move" } });
  expect(
    step(press, { type: "move", point: { x: 1, y: 4 } }).gesture,
  ).toMatchObject({ phase: "dragging", intent: { kind: "gain" } });
  // Gain answers the first vertical pixel; a diagonal or sideways pixel still waits.
  const wobble = step(press, { type: "move", point: { x: 0, y: -1 } }).gesture;
  expect(wobble).toMatchObject({
    phase: "dragging",
    intent: { kind: "gain" },
    loose: true,
  });
  for (const point of [
    { x: 1, y: 1 },
    { x: 2, y: 0 },
    { x: 0, y: 0.4 },
  ])
    expect(step(press, { type: "move", point }).gesture.phase).toBe("armed");
  // That first pixel does not choose the axis: going sideways still moves the clip.
  expect(
    step(wobble, { type: "move", point: { x: 60, y: -1 } }).gesture,
  ).toMatchObject({
    phase: "dragging",
    intent: { kind: "move", clipId: "a", alone: true },
    loose: false,
  });
});

test("a quick click that wobbles on a gain line is a click, and anything more commits", () => {
  const press = step(idle, {
    type: "press",
    intent: { kind: "gain", clipId: "a", alone: true },
    point: { x: 0, y: 0 },
    at: 1000,
  }).gesture;
  const after = (points: [number, number][], at: number) =>
    step(
      points.reduce(
        (gesture, [x, y]) =>
          step(gesture, { type: "move", point: { x, y } }).gesture,
        press,
      ),
      { type: "release", at },
    ).outcome;
  expect(after([[0, 1]], 1100)).toBe("click");
  // Held longer, the same pixel is a deliberate change.
  expect(after([[0, 1]], 1400)).toBe("commit");
  // The furthest the pointer went counts, not where it was released.
  expect(
    after(
      [
        [0, 2],
        [0, 1],
      ],
      1100,
    ),
  ).toBe("commit");
  // A line brought back to where it began has nothing to commit, so the click still selects.
  expect(
    after(
      [
        [0, 1],
        [0, 0],
      ],
      1400,
    ),
  ).toBe("click");
  expect(after([[0, 4]], 1050)).toBe("commit");
});

test("a fade drag leaves a clip's authored volume automation alone", () => {
  const timeline = sequence();
  // Hand-drawn points look like an edge ramp, but nothing marks them as Cutroom's.
  const automation = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "volume",
        points: [
          { t: 0, v: 1 },
          { t: 8, v: 0.5 },
        ],
      },
    ],
  });
  timeline.clips = [clip("music", 2, 0, 240, { automation })];
  const preview = dragPreview(
    drag({ kind: "fade", clipId: "music", edge: "fadeOut" }, [], 240, timeline),
    { frame: 210, track: 2, reach: 0 },
  );
  expect(preview.commands).toEqual([
    { type: "setClip", clipId: "music", fadeOut: 30 },
  ]);
  expect(preview.shown.clips[0]?.automation).toBe(automation);
});

test("fade drags on a clip shorter than its fades keep both handles where they are drawn", () => {
  const timeline = sequence();
  // 60/180 authored on 61 frames: the runtime scales them to 15.25 and 45.75.
  timeline.clips = [clip("music", 2, 0, 61, { fadeIn: 60, fadeOut: 180 })];
  const fadeOut = drag(
    { kind: "fade", clipId: "music", edge: "fadeOut" },
    [],
    15,
    timeline,
  );
  const preview = dragPreview(fadeOut, { frame: 20, track: 2, reach: 0 });
  expect(preview.valid).toBe(true);
  expect(clipFades(preview.shown.clips[0]!)).toEqual({
    fadeIn: 15,
    fadeOut: 41,
  });
  // Dragging back to where the handle started writes nothing, so authored lengths survive.
  expect(
    dragPreview(fadeOut, { frame: 15, track: 2, reach: 0 }).commands,
  ).toEqual([]);
  const fadeIn = drag(
    { kind: "fade", clipId: "music", edge: "fadeIn" },
    [],
    15,
    timeline,
  );
  expect(
    clipFades(
      dragPreview(fadeIn, { frame: 10, track: 2, reach: 0 }).shown.clips[0]!,
    ),
  ).toEqual({ fadeIn: 10, fadeOut: 46 });
  // The handles already meet, and they never cross.
  expect(
    dragPreview(fadeIn, { frame: 40, track: 2, reach: 0 }).commands,
  ).toEqual([]);
});

test("a gain or fade drag on one of several selected clips sets them all, each from its own level", () => {
  const timeline = sequence();
  timeline.clips = [
    clip("one", 2, 0, 90, { hasAudio: true, volume: 0.5 }),
    clip("two", 2, 90, 90, { hasAudio: true, volume: 0.25 }),
    clip("silent", 2, 180, 90, { hasAudio: true, volume: 0 }),
    clip("short", 2, 270, 10, { hasAudio: true }),
    clip("rest", 2, 300, 90, { hasAudio: true }),
  ];
  const selected = ["one", "two", "silent", "short"];
  const gain = dragPreview(
    drag({ kind: "gain", clipId: "one", alone: false }, selected, 0, timeline),
    {
      frame: 0,
      track: 2,
      reach: 0,
      gain: { from: 0.5, dy: 60, fine: true, body: 60, lane: 1, fade: 1 },
    },
  );
  const [one, two, silent, short, rest] = gain.shown.clips;
  expect(one!.volume! / 0.5).toBeCloseTo(10 ** (-6 / 20), 2);
  expect(two!.volume! / one!.volume!).toBeCloseTo(0.5, 6);
  expect(short!.volume).toBeCloseTo(one!.volume! / 0.5, 6);
  expect(silent!.volume).toBe(0);
  expect(rest).toEqual(timeline.clips[4]!);
  const fade = dragPreview(
    drag(
      { kind: "fade", clipId: "one", edge: "fadeIn" },
      selected,
      0,
      timeline,
    ),
    { frame: 15, track: 2, reach: 0 },
  );
  expect(fade.shown.clips.map(({ fadeIn }) => fadeIn)).toEqual([
    15, 15, 15, 10, 0,
  ]);
});

test("frozen edit anchors include linked partners and ripple followers but ignore unrelated clips", () => {
  const before = sequence();
  const commands = [
    CommandSchema.parse({
      type: "trim",
      clipId: "a",
      edge: "end",
      to: 90,
      ripple: true,
    }),
  ];
  const anchors = editAnchors(before, applyAll(before, commands), commands);
  expect(anchors.clips.map(({ id }) => id).sort()).toEqual([
    "a",
    "a-sound",
    "b",
    "c",
  ]);
  expect(anchorsChanged(anchors, { ...before, markers: [] })).toBe(false);
  // Every server answer parses new effect arrays; equal effects are the same clip.
  expect(
    anchorsChanged(anchors, {
      ...before,
      clips: before.clips.map((clip) => ({ ...clip, fx: [...clip.fx] })),
    }),
  ).toBe(false);
  for (const id of ["a-sound", "c"]) {
    expect(
      anchorsChanged(anchors, {
        ...before,
        clips: before.clips.map((clip) =>
          clip.id === id ? { ...clip, start: clip.start + 15 } : clip,
        ),
      }),
    ).toBe(true);
  }
  const move = [CommandSchema.parse({ type: "move", clipIds: ["c"], by: 30 })];
  const moved = editAnchors(before, applyAll(before, move), move);
  expect(moved.clips.map(({ id }) => id)).toEqual(["c"]);
  expect(
    anchorsChanged(moved, {
      ...before,
      clips: before.clips.map((clip) =>
        clip.id === "a" ? { ...clip, label: "An agent's name" } : clip,
      ),
    }),
  ).toBe(false);
  expect(
    anchorsChanged(moved, {
      ...before,
      clips: before.clips.filter(({ id }) => id !== "c"),
    }),
  ).toBe(true);
});

test("a paste can retry over an agent's one-frame shot in the gap but never over either edge", () => {
  const before = sequence();
  const commands = [
    CommandSchema.parse({ type: "paste", clipboardId: "copy", at: 600 }),
  ];
  const copied = [clip("one", 0, 0, 30), clip("two", 0, 60, 30)];
  const pasted = applyAll(before, commands, {
    clipboards: new Map([["copy", copied]]),
  });
  const anchors = editAnchors(before, pasted, commands);
  const occupied = (at: number) =>
    anchorsChanged(anchors, {
      ...before,
      clips: [...before.clips, clip("agent", 0, at, 1)],
    });
  expect(occupied(629)).toBe(true);
  expect(occupied(630)).toBe(false);
  expect(occupied(659)).toBe(false);
  expect(occupied(660)).toBe(true);
});

test("an Undo past another editor's change shows at once only when that change left the edit alone", () => {
  const before = sequence();
  const ripple = applyAll(before, [
    CommandSchema.parse({ type: "remove", clipIds: ["b"], ripple: true }),
  ]);
  const relabel = (timeline: Timeline, id: string) => ({
    ...timeline,
    clips: timeline.clips.map((clip) =>
      clip.id === id ? { ...clip, label: "An agent's name" } : clip,
    ),
  });
  // Ahead of the cut, the agent's rename stays and the cut comes back.
  const undone = undoOver(ripple, before, relabel(ripple, "a"))!;
  expect(places(undone)).toEqual(places(before));
  expect(undone.clips.find(({ id }) => id === "a")?.label).toBe(
    "An agent's name",
  );
  expect(undone.markers).toEqual(before.markers);
  // Anything after the cut depends on the ripple, even a clip it did not move.
  expect(
    undoOver(ripple, before, {
      ...ripple,
      clips: [...ripple.clips, clip("d", 1, 250, 50)],
    }),
  ).toBeNull();
  expect(
    undoOver(ripple, before, {
      ...ripple,
      markers: ripple.markers.map((marker) => ({ ...marker, name: "Later" })),
    }),
  ).toBeNull();
  // A marker added by hand goes, wherever the agent edited.
  const marked = {
    ...before,
    markers: [
      ...before.markers,
      { id: "n", frame: 50, duration: 0, name: "", note: "", color: "red" },
    ],
  } satisfies Timeline;
  expect(undoOver(marked, before, relabel(marked, "c"))).toEqual(
    relabel(before, "c"),
  );
  // The same clip edited by both is the engine's call.
  const trimmed = applyAll(before, [
    CommandSchema.parse({ type: "trim", clipId: "c", edge: "end", to: 380 }),
  ]);
  expect(undoOver(trimmed, before, relabel(trimmed, "c"))).toBeNull();
});

test("an overwrite freezes empty destination occupancy against both moved and inserted clips", () => {
  const before = sequence();
  const commands = [
    CommandSchema.parse({ type: "move", clipIds: ["c"], by: 100 }),
  ];
  const anchors = editAnchors(before, applyAll(before, commands), commands);
  expect(anchorsChanged(anchors, before)).toBe(false);
  for (const incoming of [
    { type: "move", clipIds: ["b"], by: 300 },
    {
      type: "insert",
      track: 0,
      at: 450,
      clip: { id: "incoming", kind: "image", src: "new.png", duration: 10 },
    },
  ]) {
    const current = applyAll(before, [CommandSchema.parse(incoming)]);
    expect(anchorsChanged(anchors, current)).toBe(true);
  }
});

test("destination snapshots include linked tracks, preserve selection gaps, and use exclusive ends", () => {
  const before = sequence();
  const commands = [
    CommandSchema.parse({ type: "move", clipIds: ["a", "c"], by: 500 }),
  ];
  const anchors = editAnchors(before, applyAll(before, commands), commands);
  const arriving = (track: number, at: number, duration: number) =>
    normalizeTimeline({
      ...before,
      clips: [...before.clips, clip("incoming", track, at, duration)],
    });
  expect(anchorsChanged(anchors, arriving(2, 550, 10))).toBe(true);
  expect(anchorsChanged(anchors, arriving(0, 600, 200))).toBe(false);
  expect(anchorsChanged(anchors, arriving(0, 599, 1))).toBe(true);
  expect(anchorsChanged(anchors, arriving(0, 800, 1))).toBe(true);
  const alone = [
    CommandSchema.parse({
      type: "move",
      clipIds: ["a"],
      by: 500,
      linked: false,
    }),
  ];
  expect(
    anchorsChanged(
      editAnchors(before, applyAll(before, alone), alone),
      arriving(2, 550, 10),
    ),
  ).toBe(false);
});

test("a press arms, three pixels of travel start the drag, and a release commits it", () => {
  const intent = { kind: "move", clipId: "a", alone: false } as const;
  const press = step(idle, {
    type: "press",
    intent,
    point: { x: 10, y: 10 },
    at: 0,
  });
  expect(press).toEqual({
    gesture: {
      phase: "armed",
      intent,
      origin: { x: 10, y: 10 },
      since: 0,
      reach: 0,
    },
    outcome: null,
  });

  const near = step(press.gesture, { type: "move", point: { x: 12, y: 11 } });
  expect(near.gesture.phase).toBe("armed");
  // A press that never travelled is a click: it selects, and the blade cuts.
  expect(step(near.gesture, { type: "release", at: 50 })).toEqual({
    gesture: idle,
    outcome: "click",
  });

  const far = step(near.gesture, { type: "move", point: { x: 13, y: 10 } });
  expect(far.gesture.phase).toBe("dragging");
  // Once dragging, coming back inside the threshold does not disarm it.
  const back = step(far.gesture, { type: "move", point: { x: 10, y: 10 } });
  expect(back.gesture).toEqual({
    phase: "dragging",
    intent,
    origin: { x: 10, y: 10 },
    since: 0,
    reach: 3,
    point: { x: 10, y: 10 },
    loose: false,
  });
  expect(step(back.gesture, { type: "release", at: 50 })).toEqual({
    gesture: idle,
    outcome: "commit",
  });
});

test("Esc cancels an armed press or a drag, and a second press never replaces the first", () => {
  const first = { kind: "move", clipId: "a", alone: false } as const;
  const armed = step(idle, {
    type: "press",
    intent: first,
    point: { x: 0, y: 0 },
    at: 0,
  }).gesture;
  const dragging = step(armed, {
    type: "move",
    point: { x: 9, y: 0 },
  }).gesture;
  for (const gesture of [armed, dragging] satisfies Gesture[]) {
    expect(step(gesture, { type: "cancel" })).toEqual({
      gesture: idle,
      outcome: "cancel",
    });
    expect(
      step(gesture, {
        type: "press",
        intent: { kind: "marquee" },
        point: { x: 50, y: 50 },
        at: 0,
      }).gesture,
    ).toBe(gesture);
  }
  // Nothing is under way, so there is nothing to end.
  expect(step(idle, { type: "release", at: 0 }).outcome).toBeNull();
  expect(step(idle, { type: "cancel" }).outcome).toBeNull();
});

test("a press means move, resize, ripple, roll, slip, slide, or razor by tool and by where it lands", () => {
  const timeline = sequence();
  const [a, b, c] = timeline.clips as [Clip, Clip, Clip];
  const hit = (target: Clip, x: number) => ({ clip: target, x, width: 200 });

  expect(intentAt("pointer", timeline, hit(b, 100))).toEqual({
    kind: "move",
    clipId: "b",
    alone: false,
  });
  expect(intentAt("pointer", timeline, hit(b, 100), true)).toMatchObject({
    alone: true,
  });
  expect(intentAt("pointer", timeline, hit(b, 3))).toEqual({
    kind: "trim",
    clipId: "b",
    edge: "start",
    ripple: false,
  });
  expect(intentAt("pointer", timeline, hit(b, 195))).toMatchObject({
    edge: "end",
    ripple: false,
  });

  // Trim on the cut where a meets b rolls it; further inside either clip, that edge ripples.
  expect(intentAt("trim", timeline, hit(b, 2))).toEqual({
    kind: "roll",
    left: "a",
    right: "b",
  });
  expect(intentAt("trim", timeline, hit(a, 198))).toEqual({
    kind: "roll",
    left: "a",
    right: "b",
  });
  expect(intentAt("trim", timeline, hit(b, 5))).toEqual({
    kind: "trim",
    clipId: "b",
    edge: "start",
    ripple: true,
  });
  // The box ends 2 px short of its cut, so the roll reaches as far from the cut on both sides.
  expect(intentAt("trim", timeline, hit(a, 197))).toEqual({
    kind: "trim",
    clipId: "a",
    edge: "end",
    ripple: true,
  });
  // b's end and c's start face a gap: nothing to roll against.
  expect(intentAt("trim", timeline, hit(c, 1))).toMatchObject({
    kind: "trim",
    edge: "start",
    ripple: true,
  });
  // Trim on a body slips the clip; on its name strip it slides it. A clip without a source to
  // slip only selects there.
  expect(intentAt("trim", timeline, hit(b, 100))).toEqual({
    kind: "slip",
    clipId: "b",
  });
  expect(intentAt("trim", timeline, { ...hit(b, 100), strip: true })).toEqual({
    kind: "slide",
    clipId: "b",
  });
  expect(
    intentAt(
      "trim",
      timeline,
      hit({ ...b, kind: "element", mediaStart: null }, 100),
    ),
  ).toBeNull();

  expect(intentAt("blade", timeline, hit(b, 3))).toEqual({
    kind: "blade",
    clipId: "b",
  });
  expect(intentAt("blade", timeline, null)).toBeNull();
  expect(intentAt("pointer", timeline, null)).toEqual({ kind: "marquee" });

  // A narrow clip keeps a body to grab: each edge takes a third at most.
  expect(
    intentAt("pointer", timeline, { clip: b, x: 6, width: 12 }),
  ).toMatchObject({ kind: "move" });
  const tiny = { clip: b, x: 0, width: 2 };
  expect(intentAt("pointer", timeline, tiny)).toMatchObject({ kind: "move" });
  expect(intentAt("trim", timeline, tiny)).toEqual({
    kind: "roll",
    left: "a",
    right: "b",
  });
  // Clips on a locked track start nothing.
  expect(
    intentAt("pointer", sequence([{ index: 0, locked: true }]), hit(b, 100)),
  ).toBeNull();
});

test("a slip drag moves b's source with the pointer and stops at the source's ends", () => {
  // b shows source frames 50 to 150 of 200.
  const slip = drag({ kind: "slip", clipId: "b" }, ["b"], 150);
  const right = dragPreview(slip, { frame: 180, track: 0, reach: 5 });
  expect(right).toMatchObject({ label: "Slip", valid: true, delta: 30 });
  expect(right.commands).toEqual([{ type: "slip", clipId: "b", by: -30 }]);
  expect(
    dragPreview(slip, { frame: 400, track: 0, reach: 5 }).commands,
  ).toEqual([{ type: "slip", clipId: "b", by: -50 }]);
  const left = dragPreview(slip, { frame: 0, track: 0, reach: 5 });
  expect(left.commands).toEqual([{ type: "slip", clipId: "b", by: 50 }]);
  expect(places(left.shown)).toEqual(places(sequence()));
});

test("a slide drag trims b's neighbours and stops at the next clip and a's last frame", () => {
  const slide = drag({ kind: "slide", clipId: "b" }, ["b"], 150);
  const right = dragPreview(slide, { frame: 400, track: 0, reach: 0 });
  // The gap before c closes; a, with unmeasured source, extends to meet b.
  expect(right.commands).toEqual([{ type: "slide", clipIds: ["b"], by: 100 }]);
  expect(places(right.shown)).toMatchObject({
    a: [0, 0, 200],
    b: [0, 200, 100],
  });
  const left = dragPreview(slide, { frame: 0, track: 0, reach: 0 });
  expect(left.commands).toEqual([{ type: "slide", clipIds: ["b"], by: -99 }]);
  expect(places(left.shown)).toMatchObject({ a: [0, 0, 1], b: [0, 1, 100] });
  // b's end snaps to the marker at 250.
  expect(dragPreview(slide, { frame: 197, track: 0, reach: 5 })).toMatchObject({
    snap: { frame: 250, name: "Marker 1" },
    delta: 50,
  });
});

test("edges snap to the nearest target in reach and to nothing beyond it", () => {
  const targets = [0, 100, 250, 400].map((frame) => ({ frame, name: "Cut" }));
  const at = (frame: number) => ({ frame, name: "Cut" });
  expect(snap([96], targets, 5)).toEqual({ by: 4, at: at(100) });
  expect(snap([94], targets, 5)).toBeNull();
  // The closest pair wins across every dragged edge: an end 2 away beats a start 4 away.
  expect(snap([104, 252], targets, 5)).toEqual({ by: -2, at: at(250) });
  expect(snap([500], targets, 5)).toBeNull();
  expect(snap([96], targets, 0)).toBeNull();
});

test("a snapped edge holds its target until it pulls half again the reach away", () => {
  const targets = [100, 110].map((frame) => ({ frame, name: "Cut" }));
  // Reach 8 takes an edge 8 away, and once taken lets it go only past 12.
  expect(snap([91], targets, 8)).toBeNull();
  expect(snap([92], targets, 8)?.at.frame).toBe(100);
  for (const edge of [91, 92, 93, 89, 88])
    expect(snap([edge], targets, 8, 100)?.at.frame).toBe(100);
  expect(snap([87], targets, 8, 100)).toBeNull();
  // A held target wins over a nearer one, so the edge does not hop between them.
  expect(snap([106], targets, 8, 100)?.at.frame).toBe(100);
  expect(snap([106], targets, 8)?.at.frame).toBe(110);
  // A held frame that is no longer a target holds nothing.
  expect(snap([95], targets, 8, 97)?.at.frame).toBe(100);
});

test("snap targets are the playhead, markers, in and out, and edges of clips that stay put", () => {
  const timeline = { ...sequence(), range: { in: 20, out: 380 } };
  const frames = (targets: { frame: number }[]) =>
    targets.map(({ frame }) => frame);
  expect(snapTargets(timeline, 150)).toEqual([
    { frame: 0, name: "Cut" },
    { frame: 20, name: "In" },
    { frame: 100, name: "Cut" },
    { frame: 150, name: "Playhead" },
    { frame: 200, name: "Cut" },
    { frame: 250, name: "Marker 1" },
    { frame: 300, name: "Cut" },
    { frame: 380, name: "Out" },
    { frame: 400, name: "Cut" },
  ]);
  // A moving clip is no target for itself, and a ripple leaves out what it is about to move.
  expect(frames(snapTargets(timeline, 150, new Set(["b"])))).toEqual([
    0, 20, 100, 150, 250, 300, 380, 400,
  ]);
  expect(frames(snapTargets(timeline, 150, new Set(), 200))).toEqual([
    0, 20, 100, 150, 200, 250, 380,
  ]);
  // Where targets share a frame the playhead names it, then in and out, then a marker.
  const shared = {
    ...timeline,
    markers: [
      ...timeline.markers,
      {
        id: "n",
        frame: 300,
        duration: 0,
        name: "Chorus",
        note: "",
        color: "blue" as const,
      },
    ],
  };
  expect(snapTargets(shared, 100).find(({ frame }) => frame === 100)).toEqual({
    frame: 100,
    name: "Playhead",
  });
  expect(snapTargets(shared, 0).find(({ frame }) => frame === 300)).toEqual({
    frame: 300,
    name: "Chorus",
  });
});

test("dragging a clip moves it and its linked partner; Alt moves it alone", () => {
  const timeline = sequence();
  const together = dragPreview(
    drag({ kind: "move", clipId: "c", alone: false }, ["c"], 320),
    { frame: 370, track: 0, reach: 0 },
  );
  expect(together).toMatchObject({ label: "Move", valid: true, delta: 50 });
  expect(together.commands).toEqual([
    { type: "move", clipIds: ["c"], by: 50, trackBy: 0, mode: "overwrite" },
  ]);

  // Held over b, c replaces it in the preview as well as on release.
  const over = dragPreview(
    drag({ kind: "move", clipId: "c", alone: false }, ["c"], 320),
    { frame: 120, track: 0, reach: 0 },
  );
  expect(over.valid).toBe(true);
  expect(places(over.shown).b).toBeUndefined();
  expect(places(over.shown).c).toEqual([0, 100, 100]);

  const alone = dragPreview(
    drag({ kind: "move", clipId: "a-sound", alone: true }, ["a-sound"], 10),
    { frame: 410, track: 2, reach: 0 },
  );
  expect(alone.commands).toEqual([
    {
      type: "move",
      clipIds: ["a-sound"],
      by: 400,
      trackBy: 0,
      mode: "overwrite",
      linked: false,
    },
  ]);
  expect(committed(timeline, alone)).toMatchObject({
    a: [0, 0, 100],
    "a-sound": [2, 400, 100],
  });
});

test("a move snaps, stops at the timeline's start, and carries only its own kind across tracks", () => {
  const timeline = sequence();
  // c's start lands 3 frames from b's end at 200 and takes it.
  const snapped = dragPreview(
    drag({ kind: "move", clipId: "c", alone: false }, ["c"], 320),
    { frame: 223, track: 0, reach: 5 },
  );
  expect(snapped).toMatchObject({
    snap: { frame: 200, name: "Cut" },
    delta: -100,
    valid: true,
  });
  // With snapping off the same drop lands where the pointer left it.
  expect(
    dragPreview(drag({ kind: "move", clipId: "c", alone: false }, ["c"], 320), {
      frame: 223,
      track: 0,
      reach: 0,
    }),
  ).toMatchObject({ snap: null, delta: -97 });

  const pinned = dragPreview(
    drag({ kind: "move", clipId: "a", alone: false }, ["a", "a-sound"], 50),
    { frame: -40, track: 0, reach: 0 },
  );
  expect(pinned.commands).toEqual([]);

  // Dragged up a track, the picture goes to V2 and its linked sound follows in time on A1.
  const lifted = dragPreview(
    drag({ kind: "move", clipId: "a", alone: false }, ["a", "a-sound"], 50),
    { frame: 550, track: 1, reach: 0 },
  );
  expect(lifted.commands).toEqual([
    {
      type: "move",
      clipIds: ["a", "a-sound"],
      by: 500,
      trackBy: 1,
      trackClipIds: ["a"],
      mode: "overwrite",
    },
  ]);
  expect(committed(timeline, lifted)).toMatchObject({
    a: [1, 500, 100],
    "a-sound": [2, 500, 100],
  });
  expect(places(lifted.shown)).toEqual(committed(timeline, lifted));

  // Picture held over an audio track is refused and still drawn where it is held.
  const wrong = dragPreview(
    drag({ kind: "move", clipId: "c", alone: false }, ["c"], 320),
    { frame: 320, track: 2, reach: 0 },
  );
  expect(wrong.valid).toBe(false);
  expect(wrong.limit).toBe("Picture can't go on A1");
  expect(places(wrong.shown).c).toEqual([2, 300, 100]);

  const locked = dragPreview(
    drag(
      { kind: "move", clipId: "c", alone: false },
      ["c"],
      320,
      sequence([{ index: 1, locked: true }]),
    ),
    { frame: 320, track: 1, reach: 0 },
  );
  expect(locked).toMatchObject({ valid: false, limit: "V2 is locked" });
});

test("moving straight up a track keeps linked clips in time even beside the playhead", () => {
  const timeline = {
    ...sequence(),
    fps: { num: 30000, den: 1001 },
    duration: 18000,
    clips: [
      clip("camera", 0, 6000, 900, { link: "take" }),
      clip("mic", 2, 6000, 900, { link: "take" }),
    ],
  };
  const held = drag(
    { kind: "move", clipId: "camera", alone: false },
    ["camera", "mic"],
    6450,
    timeline,
    5925,
  );
  // At Fit, the playhead is five pixels away from the start of the shot.
  for (const frame of [6450, 6465, 6420]) {
    const lifted = dragPreview(held, { frame, track: 1, reach: 120 });
    expect(lifted).toMatchObject({ snap: null, delta: 0 });
    expect(committed(timeline, lifted)).toEqual({
      camera: [1, 6000, 900],
      mic: [2, 6000, 900],
    });
  }
  // A deliberate four-pixel drag snaps, and bypass allows fine placement.
  expect(dragPreview(held, { frame: 6390, track: 1, reach: 120 }).delta).toBe(
    -75,
  );
  expect(dragPreview(held, { frame: 6465, track: 1, reach: 0 }).delta).toBe(15);
});

test("returning to the starting frame releases a held snap and restores the preceding shot", () => {
  const timeline = sequence();
  const held = drag(
    { kind: "move", clipId: "b", alone: false },
    ["b"],
    150,
    timeline,
    99,
  );
  const over = dragPreview(held, { frame: 149, track: 0, reach: 0.8 });
  expect(over.snap?.frame).toBe(99);
  expect(places(over.shown).a).toEqual([0, 0, 99]);
  // At ten pixels per frame, one pixel short of the press is back on the same frame.
  const back = dragPreview(held, {
    frame: 149.9,
    track: 0,
    reach: 0.8,
    snapped: over.snap?.frame,
  });
  expect(back).toMatchObject({ snap: null, delta: 0, commands: [] });
  expect(places(back.shown)).toEqual(places(timeline));
});

test("an overwrite drag previews both surviving pieces and anchors the covered clip", () => {
  const timeline = sequence();
  const preview = dragPreview(
    drag({ kind: "move", clipId: "b", alone: false }, ["b"], 150),
    { frame: 400, track: 0, reach: 0 },
  );
  // b lands [350,450), trimming c to [300,350).
  expect(places(preview.shown)).toMatchObject({
    b: [0, 350, 100],
    c: [0, 300, 50],
  });
  expect(
    editAnchors(timeline, preview.shown, preview.commands).clips.map(
      (clip) => clip.id,
    ),
  ).toEqual(["b", "c"]);

  const shorter = {
    ...timeline,
    clips: timeline.clips.map((clip) =>
      clip.id === "b" ? { ...clip, duration: 30 } : clip,
    ),
  };
  const split = dragPreview(
    drag({ kind: "move", clipId: "b", alone: false }, ["b"], 110, shorter),
    { frame: 330, track: 0, reach: 0 },
  );
  const tailId = [...split.pieces!.keys()][0]!;
  expect(split.pieces?.get(tailId)).toBe("c");
  expect(places(split.shown)).toMatchObject({
    b: [0, 320, 30],
    c: [0, 300, 20],
    [tailId]: [0, 350, 50],
  });
});

test("Select resizes an edge up to its neighbour and its source; Trim ripples it", () => {
  const timeline = sequence();
  const resize = (edge: "start" | "end", origin: number, frame: number) =>
    dragPreview(
      drag({ kind: "trim", clipId: "b", edge, ripple: false }, ["b"], origin),
      { frame, track: 0, reach: 0 },
    );
  expect(resize("end", 200, 170).commands).toEqual([
    { type: "trim", clipId: "b", edge: "end", to: 170, ripple: false },
  ]);
  expect(resize("end", 200, 170)).toMatchObject({
    label: "Resize",
    delta: -30,
  });
  // 50 frames of source remain after b's end: the edge stops there, short of c at 300.
  expect(resize("end", 200, 290)).toMatchObject({
    delta: 50,
    valid: true,
    limit: "End of media",
  });
  expect(resize("end", 200, 250).limit).toBeUndefined();
  // The start cannot cross a, which ends where b begins.
  expect(resize("start", 100, 40).commands).toEqual([]);
  expect(resize("start", 100, 40).limit).toBe("Clip on V1");
  // Nor can a clip be dragged shut: one frame stays, which is no limit worth naming.
  expect(resize("end", 200, 20)).toMatchObject({ delta: -99 });
  expect(resize("end", 200, 20).limit).toBeUndefined();

  const ripple = dragPreview(
    drag({ kind: "trim", clipId: "b", edge: "end", ripple: true }, ["b"], 200),
    { frame: 150, track: 0, reach: 0 },
  );
  expect(ripple.label).toBe("Ripple trim");
  expect(committed(timeline, ripple)).toMatchObject({
    b: [0, 100, 50],
    c: [0, 250, 100],
  });
  expect(places(ripple.shown)).toEqual(committed(timeline, ripple));

  // The marker at 250 pulls a resized edge the last three frames.
  expect(
    dragPreview(
      drag(
        { kind: "trim", clipId: "b", edge: "end", ripple: false },
        ["b"],
        200,
      ),
      { frame: 247, track: 0, reach: 5 },
    ),
  ).toMatchObject({ snap: { frame: 250, name: "Marker 1" }, delta: 50 });
});

test("a ripple drag left of frame zero brings back footage up to the start of media", () => {
  const timeline = applyAll(sequence(), [
    CommandSchema.parse({
      type: "trim",
      clipId: "a",
      edge: "start",
      to: 15,
      ripple: true,
    }),
  ]);
  const pull = (ripple: boolean) =>
    dragPreview(
      drag(
        { kind: "trim", clipId: "a", edge: "start", ripple },
        ["a"],
        1,
        timeline,
      ),
      { frame: -30, track: 0, reach: 0 },
    );
  const restored = pull(true);
  expect(restored).toMatchObject({ delta: -15, limit: "Start of media" });
  expect(committed(timeline, restored)).toEqual(places(sequence()));
  expect(restored.shown.markers[0]!.frame).toBe(250);
  expect(pull(false).commands).toEqual([]);
});

test("linked trims name the blocking partner track, and a snap back to the original edge holds", () => {
  // V1 is clear after a, while A1 has a neighbour at 120: trimming a names A1, not V1.
  const base = sequence();
  const audioBlocked = normalizeTimeline({
    ...base,
    clips: [
      ...base.clips.filter((item) => item.id !== "b"),
      clip("a-blocker", 2, 120, 80),
    ],
  });
  const trimEnd = dragPreview(
    beginDrag(
      audioBlocked,
      { kind: "trim", clipId: "a", edge: "end", ripple: false },
      new Set(["a", "a-sound"]),
      100,
      0,
    ),
    { frame: 150, track: 0, reach: 0 },
  );
  expect(trimEnd).toMatchObject({
    delta: 20,
    valid: true,
    limit: "Clip on A1",
  });

  // Locking A1 stops trimming its linked V1 partner and names the locked track, in Select and Trim.
  const audioLocked = sequence([{ index: 2, locked: true }]);
  for (const ripple of [false, true]) {
    const lockedTrim = dragPreview(
      beginDrag(
        audioLocked,
        { kind: "trim", clipId: "a", edge: "end", ripple },
        new Set(["a"]),
        100,
        0,
      ),
      { frame: 80, track: 0, reach: 0 },
    );
    expect(lockedTrim).toMatchObject({
      commands: [],
      delta: 0,
      limit: "Track A1 locked",
    });
  }

  // Stationary edges of a linked partner remain snap targets for resize and roll.
  const jCut = normalizeTimeline({
    ...base,
    clips: [
      clip("a", 0, 0, 100),
      clip("b", 0, 100, 100, {
        link: "j-1",
        src: "b.mp4",
        mediaStart: 1,
        sourceDuration: 10,
      }),
      clip("b-sound", 2, 135, 105, {
        link: "j-1",
        src: "b.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("c", 0, 200, 100, {
        src: "c.mp4",
        mediaStart: 3,
        sourceDuration: 10,
      }),
    ],
  });
  expect(
    dragPreview(
      beginDrag(
        jCut,
        { kind: "roll", left: "b", right: "c" },
        new Set(["b", "c"]),
        200,
        0,
      ),
      { frame: 139, track: 0, reach: 5 },
    ),
  ).toMatchObject({
    delta: -65,
    snap: { frame: 135, name: "Cut" },
  });
  expect(
    dragPreview(
      beginDrag(
        jCut,
        { kind: "trim", clipId: "b", edge: "end", ripple: false },
        new Set(["b"]),
        200,
        0,
      ),
      { frame: 139, track: 0, reach: 5 },
    ),
  ).toMatchObject({
    delta: -65,
    snap: { frame: 135, name: "Cut" },
  });

  // At close zoom (20 and 32 px/frame), snap acquires at 8 px and releases past 12 px in unrounded pixels.
  for (const ppf of [20, 32]) {
    const reach = 8 / ppf;
    const zoomed = beginDrag(
      base,
      { kind: "trim", clipId: "b", edge: "start", ripple: false },
      new Set(["b"]),
      100,
      100,
    );
    expect(
      dragPreview(zoomed, { frame: 100 + 8 / ppf, track: 0, reach }).snap,
    ).toEqual({ frame: 100, name: "Playhead" });
    expect(
      dragPreview(zoomed, { frame: 100 + 9 / ppf, track: 0, reach }).snap,
    ).toBeNull();
    expect(
      dragPreview(zoomed, {
        frame: 100 + 10 / ppf,
        track: 0,
        reach,
        snapped: 100,
      }).snap,
    ).toEqual({ frame: 100, name: "Playhead" });
    expect(
      dragPreview(zoomed, {
        frame: 100 + 12 / ppf,
        track: 0,
        reach,
        snapped: 100,
      }).snap,
    ).toEqual({ frame: 100, name: "Playhead" });
    expect(
      dragPreview(zoomed, {
        frame: 100 + 13 / ppf,
        track: 0,
        reach,
        snapped: 100,
      }).snap,
    ).toBeNull();
  }

  // Pulling past frame 0 at close zoom releases a held Playhead snap at 0 once past 12 px.
  const atZero = beginDrag(
    normalizeTimeline({
      ...base,
      clips: [
        clip("z", 0, 0, 100, {
          src: "z.mp4",
          mediaStart: 2,
          sourceDuration: 10,
        }),
      ],
    }),
    { kind: "trim", clipId: "z", edge: "start", ripple: false },
    new Set(["z"]),
    0,
    0,
  );
  expect(
    dragPreview(atZero, {
      frame: -13 / 32,
      track: 0,
      reach: 8 / 32,
      snapped: 0,
    }).snap,
  ).toBeNull();

  // Ripple-start trim uses each linked track's own ripple point:
  // (a) an offset audio partner at 160..175 excludes its moving end and its follower at 180,
  //     while keeping its stationary start at 160 eligible;
  // (b) a later linked audio partner starting at 240 keeps its fixed start eligible at 240.
  const offsetRipple = normalizeTimeline({
    ...base,
    clips: [
      clip("v", 0, 200, 100, {
        link: "pair",
        src: "v.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("a", 2, 160, 15, {
        link: "pair",
        src: "v.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("a-next", 2, 180, 40, {
        src: "next.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
    ],
  });
  const rippleStart = beginDrag(
    offsetRipple,
    { kind: "trim", clipId: "v", edge: "start", ripple: true },
    new Set(["v"]),
    200,
    0,
  );
  expect(
    dragPreview(rippleStart, { frame: 177, track: 0, reach: 5 }).snap,
  ).toBeNull();
  expect(
    dragPreview(rippleStart, { frame: 180, track: 0, reach: 5 }).snap,
  ).toBeNull();
  expect(
    dragPreview(rippleStart, { frame: 162, track: 0, reach: 5 }).snap,
  ).toEqual({ frame: 160, name: "Cut" });

  const laterPartnerRipple = normalizeTimeline({
    ...base,
    clips: [
      clip("v", 0, 200, 100, {
        link: "pair",
        src: "v.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("a", 2, 240, 80, {
        link: "pair",
        src: "v.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
    ],
  });
  expect(
    dragPreview(
      beginDrag(
        laterPartnerRipple,
        { kind: "trim", clipId: "v", edge: "start", ripple: true },
        new Set(["v"]),
        200,
        0,
      ),
      { frame: 242, track: 0, reach: 5 },
    ).snap,
  ).toEqual({ frame: 240, name: "Cut" });

  // Ripple-end trim excludes a follower clip starting right at a linked partner's end (240).
  const rippleEndFollower = normalizeTimeline({
    ...base,
    clips: [
      clip("v", 0, 100, 100, {
        link: "pair",
        src: "v.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("a", 2, 100, 140, {
        link: "pair",
        src: "v.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("a-next", 2, 240, 60, {
        src: "next.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
    ],
  });
  expect(
    dragPreview(
      beginDrag(
        rippleEndFollower,
        { kind: "trim", clipId: "v", edge: "end", ripple: true },
        new Set(["v"]),
        200,
        0,
      ),
      { frame: 238, track: 0, reach: 5 },
    ).snap,
  ).toBeNull();

  // With sync lock off on V2, a clip starting at 200 stays put during a V1 ripple and remains a snap target.
  const syncLockOff = normalizeTimeline({
    ...base,
    tracks: base.tracks.map((track) =>
      track.index === 1 ? { ...track, syncLock: false } : track,
    ),
    clips: [
      clip("v1", 0, 100, 100, {
        src: "v1.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("v2", 1, 200, 60, {
        src: "v2.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
    ],
  });
  expect(
    dragPreview(
      beginDrag(
        syncLockOff,
        { kind: "trim", clipId: "v1", edge: "end", ripple: true },
        new Set(["v1"]),
        200,
        0,
      ),
      { frame: 198, track: 0, reach: 5 },
    ),
  ).toMatchObject({
    delta: 0,
    snap: { frame: 200, name: "Cut" },
  });

  // Rolling left until a shorter linked audio clip hits its 1-frame minimum suppresses "Start of media".
  const shortAudioRoll = normalizeTimeline({
    ...base,
    clips: [
      clip("leftV", 0, 0, 100, {
        link: "leftPair",
        src: "l.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("leftA", 2, 90, 10, {
        link: "leftPair",
        src: "l.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      clip("rightV", 0, 100, 100, {
        src: "r.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
    ],
  });
  const rolledShort = dragPreview(
    beginDrag(
      shortAudioRoll,
      { kind: "roll", left: "leftV", right: "rightV" },
      new Set(["leftV"]),
      100,
      0,
    ),
    { frame: 80, track: 0, reach: 0 },
  );
  expect(rolledShort.delta).toBe(-9);
  expect(rolledShort.limit).toBeUndefined();

  // Playhead on b's start: dragging within reach snaps back to 0f with the name and holds past grab reach.
  const atStart = beginDrag(
    base,
    { kind: "trim", clipId: "b", edge: "start", ripple: false },
    new Set(["b"]),
    100,
    100,
  );
  expect(
    dragPreview(atStart, { frame: 105, track: 0, reach: 8 }),
  ).toMatchObject({
    commands: [],
    delta: 0,
    snap: { frame: 100, name: "Playhead" },
  });
  expect(
    dragPreview(atStart, { frame: 110, track: 0, reach: 8, snapped: 100 }),
  ).toMatchObject({
    commands: [],
    delta: 0,
    snap: { frame: 100, name: "Playhead" },
  });
  expect(
    dragPreview(atStart, { frame: 113, track: 0, reach: 8, snapped: 100 }),
  ).toMatchObject({
    delta: 13,
    snap: null,
  });
});

test("Alt-roll follows paired microphone cuts without trimming unrelated music", () => {
  const base = sequence();
  const roll = {
    kind: "roll",
    left: "mic-a",
    right: "mic-b",
    alone: true,
  } as const;
  for (const paired of [false, true]) {
    const timeline = normalizeTimeline({
      ...base,
      tracks: [...base.tracks, { ...base.tracks[2]!, index: 3 }],
      clips: [
        clip("b", 0, 100, 100, { link: "second" }),
        clip("mic-a", 2, 0, 100, { link: "first" }),
        clip("mic-b", 2, 100, 100, { link: "second", mediaStart: 1 }),
        clip("other-a", 3, 0, 100, { link: "first" }),
        clip("other-b", 3, 100, 100, {
          src: paired ? "mic.wav" : "music.wav",
          link: paired ? "second" : null,
          mediaStart: 1,
        }),
      ],
    });
    const preview = dragPreview(drag(roll, ["mic-a"], 100, timeline), {
      frame: 88,
      track: 2,
      reach: 0,
    });
    expect(committed(timeline, preview)).toEqual({
      b: [0, 100, 100],
      "mic-a": [2, 0, 88],
      "mic-b": [2, 88, 112],
      "other-a": paired ? [3, 0, 88] : [3, 0, 100],
      "other-b": paired ? [3, 88, 112] : [3, 100, 100],
    });
    // Only the incoming mic has linked picture to measure the split against.
    expect(preview.readout).toBe("Sound 12 f early");
  }
});

test("an offset angle stays a snap target for Alt-resize and Alt-roll", () => {
  const timeline = normalizeTimeline({
    ...sequence(),
    clips: [
      clip("a", 0, 0, 100, { link: "first" }),
      clip("b", 0, 100, 100, { link: "second", mediaStart: 1 }),
      clip("screen", 1, 0, 91, { link: "first" }),
    ],
  });
  for (const intent of [
    { kind: "trim", clipId: "a", edge: "end", ripple: false, alone: true },
    { kind: "roll", left: "a", right: "b", alone: true },
  ] as const) {
    const preview = dragPreview(drag(intent, ["a"], 100, timeline), {
      frame: 93,
      track: 0,
      reach: 4,
    });
    expect(preview.snap).toEqual({ frame: 91, name: "Cut" });
    expect(committed(timeline, preview)).toMatchObject({
      a: [0, 0, 91],
      screen: [1, 0, 91],
    });
  }
});

test("a roll moves the cut and leaves both clips' far edges where they were", () => {
  const timeline = sequence();
  const roll = (frame: number) =>
    dragPreview(
      drag({ kind: "roll", left: "a", right: "b" }, ["a", "b"], 100),
      {
        frame,
        track: 0,
        reach: 0,
      },
    );
  expect(roll(80).commands).toEqual([
    { type: "roll", from: "a", to: "b", by: -20 },
  ]);
  expect(roll(120).commands).toEqual([
    { type: "roll", from: "a", to: "b", by: 20 },
  ]);
  expect(committed(timeline, roll(80))).toMatchObject({
    a: [0, 0, 80],
    "a-sound": [2, 0, 80],
    b: [0, 80, 120],
    c: [0, 300, 100],
  });
  // b has 50 frames of source before its start: the cut rolls back that far and stops.
  expect(roll(10)).toMatchObject({
    label: "Roll",
    delta: -50,
    limit: "Start of media",
  });
  // Rolled right, b shortens to one frame first.
  expect(roll(250)).toMatchObject({ delta: 99 });
  expect(roll(250).limit).toBeUndefined();
});

test("the blade cuts the clip under it at that frame, snapped only inside the clip", () => {
  const timeline = sequence();
  const b = timeline.clips.find((item) => item.id === "b")!;
  const cut = dragPreview(drag({ kind: "blade", clipId: "b" }, [], 130), {
    frame: 130,
    track: 0,
    reach: 0,
  });
  expect(cut.commands).toEqual([{ type: "split", at: 130, clipIds: ["b"] }]);
  expect(cut.label).toBe("Razor");
  const playhead = (frame: number) => [{ frame, name: "Playhead" }];
  expect(bladePreview(timeline, b, 147, playhead(150), 5)).toMatchObject({
    at: 150,
    snap: { frame: 150, name: "Playhead" },
  });
  // The clip's own edge is in reach, but a cut there cuts nothing: the frame under the pointer stands.
  expect(bladePreview(timeline, b, 103, playhead(100), 5)).toMatchObject({
    at: 103,
    snap: null,
    valid: true,
  });
  expect(bladePreview(timeline, b, 100, [], 0)).toMatchObject({
    commands: [],
    valid: false,
  });
});

test("media drops overwrite by default, insert explicitly, and refuse the wrong kind of track", () => {
  const timeline = sequence();
  const [video, , audio] = timeline.tracks as [Track, Track, Track];
  const media = { kind: "video", src: "assets/new.mp4", frames: 60 } as const;
  const insert = (preview: Preview) => {
    const [command] = preview.commands;
    return command?.type === "insert" ? [command.mode, command.at] : null;
  };

  const free = dropPreview(timeline, media, video, 420, 0, 0);
  expect(insert(free)).toEqual(["overwrite", 420]);
  expect(free.valid).toBe(true);
  // Its end takes c's start when dropped a little short of it.
  expect(dropPreview(timeline, media, video, 238, 0, 5)).toMatchObject({
    at: 240,
    snap: { frame: 300, name: "Cut" },
  });

  // Overwrite leaves every other clip in place, including the linked sound.
  const over = dropPreview(timeline, media, video, 102, 0, 5);
  expect(insert(over)).toEqual(["overwrite", 100]);
  expect(places(over.shown)).toMatchObject({
    a: [0, 0, 100],
    b: [0, 160, 40],
    c: [0, 300, 100],
  });

  const pushed = dropPreview(timeline, media, video, 102, 0, 5, [], "insert");
  expect(insert(pushed)).toEqual(["insert", 100]);
  expect(places(pushed.shown)).toMatchObject({
    b: [0, 160, 100],
    c: [0, 360, 100],
  });

  const wrong = dropPreview(timeline, media, audio, 420, 0, 0);
  expect(wrong.valid).toBe(false);
  expect(wrong.limit).toBe("Picture can't go on A1");
  expect(wrong.shown).toBe(timeline);
  // An empty placeholder row has no persisted track yet; its kind still constrains the drop.
  const placeholder = dropPreview(
    timeline,
    media,
    { index: 3, kind: "audio" },
    420,
    0,
    0,
  );
  expect(() => committed(timeline, placeholder)).toThrow("an audio track");
  expect(placeholder.limit).toBe("Picture can't go on A2");
  expect(
    dropPreview(
      timeline,
      { kind: "audio", src: "bed.wav", frames: 60 },
      audio,
      420,
      0,
      0,
    ).valid,
  ).toBe(true);
});

test("a range marked in the source viewer lands with its start and every one of its frames", () => {
  // Marks are whole frames; the drag carries them as seconds, which must not lose a frame.
  for (const fps of [
    { num: 30000, den: 1001 },
    { num: 24000, den: 1001 },
    { num: 30, den: 1 },
  ])
    for (const frames of [1, 15, 91, 1799])
      expect(
        placedMedia(
          {
            kind: "video",
            path: "assets/talk.mp4",
            start: frameTime(60, fps),
            seconds: frameTime(frames, fps),
            hasAudio: true,
          },
          fps,
          "index.html",
        ),
      ).toMatchObject({ frames, mediaStart: frameTime(60, fps) });

  const timeline = sequence();
  const [video] = timeline.tracks as [Track];
  const drop = dropPreview(
    timeline,
    { kind: "video", src: "assets/talk.mp4", frames: 91, mediaStart: 2 },
    video,
    420,
    0,
    0,
  );
  expect(
    drop.shown.clips.find((clip) => clip.src === "assets/talk.mp4"),
  ).toMatchObject({ start: 420, duration: 91, mediaStart: 2 });
});

test("a queued edit to a title still applies after the server answers with a new title object", () => {
  const title = defaultTitle({ num: 30, den: 1 });
  const before = sequence();
  const titled = (change: Partial<typeof title> = {}): Timeline => ({
    ...before,
    clips: before.clips.map((clip) =>
      clip.id === "c" ? { ...clip, title: { ...title, ...change } } : clip,
    ),
  });
  const commands = [
    CommandSchema.parse({ type: "setClip", clipId: "c", title: { size: 96 } }),
  ];
  const shown = titled();
  const anchors = editAnchors(shown, applyAll(shown, commands), commands);
  expect(anchors.clips.map(({ id }) => id)).toEqual(["c"]);
  expect(anchorsChanged(anchors, titled())).toBe(false);
  expect(anchorsChanged(anchors, titled({ color: "#ff0000" }))).toBe(true);
});

test("a queued ripple delete survives a read of the same dissolve", () => {
  const timeline = sequence();
  const dissolve = {
    kind: "dissolve",
    alignment: "center",
    duration: 12,
  } as const;
  const withDissolve = (duration: number): Timeline => ({
    ...timeline,
    clips: timeline.clips.map((clip) => {
      if (clip.id === "a")
        return { ...clip, transitionOut: { ...dissolve, duration } };
      if (clip.id === "b")
        return { ...clip, transitionIn: { ...dissolve, duration } };
      return clip;
    }),
  });
  const shown = withDissolve(12);
  const commands = [
    CommandSchema.parse({ type: "remove", clipIds: ["a"], ripple: true }),
  ];
  const anchors = editAnchors(shown, applyAll(shown, commands), commands);
  expect(anchorsChanged(anchors, withDissolve(12))).toBe(false);
  expect(anchorsChanged(anchors, withDissolve(16))).toBe(true);
});

test("a pending ripple cannot cut a voiceover added on another track", () => {
  const before = sequence();
  const withVoice = (syncLock: boolean) =>
    normalizeTimeline({
      ...before,
      tracks: before.tracks.map((track) =>
        track.index === 2 ? { ...track, syncLock } : track,
      ),
      clips: [
        ...before.clips,
        clip("voice", 2, 150, 90, { kind: "voiceover", src: "voice.wav" }),
      ],
    });
  for (const edit of [
    { type: "remove", clipIds: ["b"] },
    { type: "trim", clipId: "b", edge: "end", to: 140 },
    { type: "trimPlayhead", clipIds: ["b"], edge: "end", at: 140 },
  ]) {
    const commands = [CommandSchema.parse({ ...edit, ripple: true })];
    const anchors = editAnchors(before, applyAll(before, commands), commands);
    expect(anchorsChanged(anchors, withVoice(true))).toBe(true);
    expect(anchorsChanged(anchors, withVoice(false))).toBe(false);
  }
});

test("replaying a slip or keyframe edit respects changes on its own clip", () => {
  const base = sequence();
  const before = applyAll(base, [
    CommandSchema.parse({
      type: "setKeyframe",
      clipId: "b",
      property: "opacity",
      frame: 20,
      value: 0.8,
    }),
  ]);
  const changed = (id: string) =>
    applyAll(before, [
      CommandSchema.parse({
        type: "setKeyframe",
        clipId: id,
        property: "opacity",
        frame: 20,
        value: 0.2,
      }),
    ]);
  for (const edit of [
    { type: "removeKeyframe", clipId: "b", property: "opacity", frame: 20 },
    {
      type: "setKeyframe",
      clipId: "b",
      property: "opacity",
      frame: 20,
      value: 0.8,
    },
    { type: "slipClips", clipIds: ["b"], by: -1 },
  ]) {
    const commands = [CommandSchema.parse(edit)];
    const anchors = editAnchors(before, applyAll(before, commands), commands);
    expect(anchorsChanged(anchors, changed("b"))).toBe(true);
    expect(anchorsChanged(anchors, changed("c"))).toBe(false);
  }
});

test("a queued gap close keeps the length the editor saw", () => {
  const before = sequence();
  const wider = applyAll(before, [
    CommandSchema.parse({ type: "trim", clipId: "b", edge: "end", to: 180 }),
  ]);
  for (const edit of [
    { type: "closeGap", track: 0, at: 200 },
    { type: "closeGaps" },
  ]) {
    const commands = [CommandSchema.parse(edit)];
    const anchors = editAnchors(before, applyAll(before, commands), commands);
    // The same clip follows the gap, but would now move by 120 frames instead of 100.
    expect(anchorsChanged(anchors, wider)).toBe(true);
    expect(anchorsChanged(anchors, { ...before, markers: [] })).toBe(false);
  }
});

test("retiming or inserting cannot cut a voiceover saved in another window", () => {
  const before = sequence();
  const voice = clip("voice", 2, 140, 90, {
    kind: "voiceover",
    src: "voice.wav",
  });
  const recording = normalizeTimeline({
    ...before,
    clips: [...before.clips, voice],
  });
  const options = { clipboards: new Map([["copy", [clip("copy", 0, 0, 30)]]]) };
  for (const edit of [
    { type: "setSpeed", clipId: "b", speed: 2 },
    { type: "setTiming", clipId: "b", playbackRate: 2 },
    { type: "setPlaybackRate", clipIds: ["b"], playbackRate: 2 },
    { type: "freeze", clipId: "b", at: 150 },
    { type: "paste", clipboardId: "copy", mode: "insert", at: 150 },
    {
      type: "insert",
      at: 150,
      track: 0,
      mode: "insert",
      clip: { kind: "title", text: "Title", duration: 90 },
    },
  ]) {
    const commands = [CommandSchema.parse(edit)];
    const after = applyAll(before, commands, options);
    const anchors = editAnchors(before, after, commands);
    expect(anchorsChanged(anchors, recording, options)).toBe(true);
    expect(anchorsChanged(anchors, structuredClone(before), options)).toBe(
      false,
    );
  }
});

test("a marked edit checks newly occupied tracks, ripple followers, and the marks it clears", () => {
  const before = { ...sequence(), range: { in: 105, out: 150 } };
  const planned = (ripple: boolean) => {
    const commands = [
      CommandSchema.parse({ type: "removeRange", from: 105, to: 150, ripple }),
      CommandSchema.parse({ type: "setRange", in: null, out: null }),
    ];
    return editAnchors(before, applyAll(before, commands), commands);
  };
  const add = (late: Clip) =>
    normalizeTimeline({ ...before, clips: [...before.clips, late] });
  const lift = planned(false);
  const ripple = planned(true);
  const newTrack = add(clip("new-track", 3, 110, 10, { mediaStart: null }));
  expect(anchorsChanged(lift, newTrack)).toBe(true);
  expect(anchorsChanged(ripple, newTrack)).toBe(true);
  const follower = add(clip("follower", 1, 200, 10, { mediaStart: null }));
  expect(anchorsChanged(lift, follower)).toBe(false);
  expect(anchorsChanged(ripple, follower)).toBe(true);
  const changedFollower = {
    ...before,
    clips: before.clips.map((item) =>
      item.id === "c" ? { ...item, label: "New shot name" } : item,
    ),
  };
  expect(anchorsChanged(lift, changedFollower)).toBe(false);
  expect(anchorsChanged(ripple, changedFollower)).toBe(true);
  expect(anchorsChanged(ripple, structuredClone(before))).toBe(false);
  expect(
    anchorsChanged(lift, { ...before, range: { in: 105, out: 160 } }),
  ).toBe(true);
  expect(anchorsChanged(ripple, add(clip("before", 1, 30, 10)))).toBe(false);
});

test.each([
  {
    name: "crop",
    properties: { crop: { top: 5, right: 0, bottom: 0, left: 0 } },
    changed: { crop: { top: 6, right: 0, bottom: 0, left: 0 } },
  },
  {
    name: "keyframes",
    properties: {
      keyframes: {
        scale: [{ frame: 5, value: { x: 1.2, y: 1.2 }, ease: "linear" }],
      },
    },
    changed: {
      keyframes: {
        scale: [{ frame: 5, value: { x: 1.3, y: 1.2 }, ease: "linear" }],
      },
    },
  },
] satisfies {
  name: string;
  properties: Partial<Clip>;
  changed: Partial<Clip>;
}[])(
  "a queued ripple survives a read of the same $name",
  ({ properties, changed }) => {
    const timeline = sequence();
    timeline.clips = timeline.clips.map((clip) =>
      clip.id === "b" ? { ...clip, ...properties } : clip,
    );
    const commands = [
      CommandSchema.parse({ type: "remove", clipIds: ["a"], ripple: true }),
    ];
    const anchors = editAnchors(
      timeline,
      applyAll(timeline, commands),
      commands,
    );
    const readback = structuredClone(timeline);
    expect(anchorsChanged(anchors, readback)).toBe(false);
    readback.clips = readback.clips.map((clip) =>
      clip.id === "b" ? { ...clip, ...changed } : clip,
    );
    expect(anchorsChanged(anchors, readback)).toBe(true);
  },
);

test("a dragged volume point stays a frame from its neighbours and its gain follows the line under the pointer", () => {
  const timeline = sequence();
  const automation = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "volume",
        points: [
          { t: 0, v: 1 },
          { t: 2, v: 1 },
          { t: 4, v: 1 },
        ],
      },
    ],
  });
  timeline.clips = [
    clip("music", 2, 0, 240, { automation, hasAudio: true, volume: 0.5 }),
  ];
  const body = 60;
  const point = (frame: number, at: number) =>
    dragPreview(
      drag({ kind: "point", clipId: "music", index: 1 }, [], 60, timeline),
      { frame, track: 2, reach: 0, level: { at, body } },
    );
  const unity = gainLevel(0.5, body);
  // Dragged past the next point, it stops a frame short; held on the clip's own gain, it reads 1.
  expect(point(400, unity).commands).toEqual([
    {
      type: "setClip",
      clipId: "music",
      automation: {
        volume: [
          { frame: 0, gain: 1 },
          { frame: 119, gain: 1 },
          { frame: 120, gain: 1 },
        ],
      },
    },
  ]);
  // Pulled down to the -6 dB mark under a -6 dB clip gain, the point is -6 dB on top of it.
  const moved = point(60, gainLevel(0.25, body)).commands[0];
  expect(
    moved?.type === "setClip" && moved.automation?.volume[1]?.gain,
  ).toBeCloseTo(0.5, 2);
});

test("a held speed point snaps to the speed list, stays between its neighbours and stops where the source ends", () => {
  const ramp = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 1, v: 1.6 },
          { t: 2, v: 1 },
        ],
      },
    ],
  });
  const base = sequence();
  const timeline = {
    ...base,
    clips: [
      clip("ramp", 0, 0, 90, {
        src: "b.mp4",
        mediaStart: 0,
        sourceDuration: 4,
        automation: ramp,
      }),
    ],
  };
  const body = 40;
  const held = (frame: number, travel: number, reach = 8, fine = false) =>
    dragPreview(
      drag({ kind: "speed", clipId: "ramp", index: 1 }, [], 30, timeline),
      {
        frame,
        track: 0,
        reach,
        speed: { travel, body, fine },
      },
    );
  const pointOf = (preview: Preview) => {
    const command = preview.commands[0];
    return command?.type === "setSpeed" ? command.points?.[1] : undefined;
  };
  // A pixel short of 200% (two decades over the body) lands on it with snapping, not without.
  const toDouble = ((Math.log10(2 / 1.6) * 100) / 2) * (1 - 1 / body);
  expect(pointOf(held(30, toDouble))).toEqual({
    frame: 30,
    speed: 2,
    ease: "linear",
  });
  expect(pointOf(held(30, toDouble, 0))?.speed).toBeLessThan(2);
  // Shift is fine adjustment, which the list does not pull.
  expect(pointOf(held(30, toDouble, 8, true))?.speed).toBeLessThan(2);
  expect(held(30, toDouble).readout).toBe("200% at 00:00:01:00");
  // Sideways it stops a frame short of the next point.
  expect(pointOf(held(200, 0))?.frame).toBe(59);
  // Pulled to 1000%, the source runs out first: the point stops at the most it can take.
  const capped = held(30, 50);
  expect(capped.valid).toBe(true);
  expect(capped.readout).toMatch(
    /^Source ends\. \d+% is the most this point can go\.$/,
  );
  expect(pointOf(capped)!.speed).toBeLessThan(10);
});

test("a sideways speed-point drag stops when the linked sound runs out", () => {
  const automation = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 1, ease: "hold" },
          { t: 1, v: 2, ease: "hold" },
          { t: 2, v: 1 },
        ],
      },
    ],
  });
  const timeline = {
    ...sequence(),
    clips: [
      clip("ramp", 0, 0, 90, {
        src: "take.mp4",
        mediaStart: 0,
        sourceDuration: 9,
        link: "take",
        automation,
      }),
      clip("sound", 1, 0, 90, {
        kind: "audio",
        src: "other.wav",
        mediaStart: 0,
        sourceDuration: 4.2,
        link: "take",
        automation,
      }),
    ],
  };
  const held = dragPreview(
    drag({ kind: "speed", clipId: "ramp", index: 1 }, [], 30, timeline),
    {
      frame: 15,
      track: 0,
      reach: 0,
      speed: { travel: 0, body: 40, fine: false },
    },
  );
  expect(held.readout).toBe("Source ends.");
  expect(held.valid).toBe(true);
  expect(held.commands[0]).toMatchObject({
    type: "setSpeed",
    points: [
      expect.anything(),
      { frame: 24, speed: 2, ease: "hold" },
      expect.anything(),
    ],
  });
});

test("cursorForIntent names the exact edge, ripple, roll, slip, slide, blade and gain action", () => {
  const timeline = sequence();
  const locked = sequence([{ index: 0, locked: true }]);
  const a = timeline.clips.find((item) => item.id === "a")!;
  const b = timeline.clips.find((item) => item.id === "b")!;
  const audio = {
    ...timeline.clips.find((item) => item.id === "a-sound")!,
    hasAudio: true,
  };
  const withAudio = {
    ...timeline,
    clips: timeline.clips.map((item) => (item.id === "a-sound" ? audio : item)),
  };

  expect(
    cursorForIntent(
      intentAt("pointer", timeline, { clip: a, x: 2, width: 80 }),
    ),
  ).toBe("trim-start");
  expect(
    cursorForIntent(
      intentAt("pointer", timeline, { clip: a, x: 78, width: 80 }),
    ),
  ).toBe("trim-end");
  expect(
    cursorForIntent(intentAt("trim", timeline, { clip: a, x: 2, width: 80 })),
  ).toBe("ripple-start");
  expect(
    cursorForIntent(intentAt("trim", timeline, { clip: b, x: 78, width: 80 })),
  ).toBe("ripple-end");
  expect(
    cursorForIntent(intentAt("trim", timeline, { clip: a, x: 78, width: 80 })),
  ).toBe("roll");
  expect(
    cursorForIntent(intentAt("trim", timeline, { clip: b, x: 40, width: 80 })),
  ).toBe("slip");
  expect(
    cursorForIntent(
      intentAt("trim", timeline, { clip: b, x: 40, width: 80, strip: true }),
    ),
  ).toBe("slide");
  expect(
    cursorForIntent(intentAt("blade", timeline, { clip: a, x: 40, width: 80 })),
  ).toBe("blade");
  expect(
    cursorForIntent(
      intentAt("pointer", withAudio, {
        clip: audio,
        x: 40,
        width: 80,
        mix: "gain",
      }),
    ),
  ).toBe("gain");
  expect(
    cursorForIntent(
      intentAt("pointer", timeline, { clip: a, x: 40, width: 80 }),
    ),
  ).toBe("move");
  expect(cursorForIntent(intentAt("pointer", timeline, null))).toBeUndefined();
  expect(
    cursorForIntent(intentAt("pointer", locked, { clip: a, x: 2, width: 80 })),
  ).toBeUndefined();
});

test("a ripple trim drag that would take a whole title off V2 is not clamped and shows as refused", () => {
  const timeline = {
    ...sequence(),
    clips: [
      ...sequence().clips,
      clip("title", 1, 340, 20, { kind: "element", mediaStart: null }),
    ],
  };
  const trim = drag(
    { kind: "trim", clipId: "c", edge: "end", ripple: true },
    [],
    400,
    timeline,
  );
  // Short of the title, the trim only shortens it.
  expect(dragPreview(trim, { frame: 350, track: 0, reach: 0 })).toMatchObject({
    valid: true,
    delta: -50,
  });
  // Past its start the edge does not stop at the title: the edit is refused, and releasing it
  // changes nothing.
  const past = dragPreview(trim, { frame: 330, track: 0, reach: 0 });
  expect(past).toMatchObject({
    valid: false,
    delta: -70,
    commands: [{ type: "trim", clipId: "c", edge: "end", to: 330 }],
    shown: timeline,
  });
  expect(past.limit).toBeUndefined();
});
