import { expect, test } from "bun:test";
import { anchorsChanged, editAnchors } from "../src/client/edit/anchors";
import {
  HF_AUDIO_AUTOMATION_VERSION,
  MAX_AUTOMATION_POINTS,
  parseAutomation,
  sampleAutomationLane,
  serializeAutomation,
} from "@hyperframes/core/audio-automation";
import {
  TimelineError,
  applyAll,
  copyClips,
  normalizeTimeline,
  slideRange,
  slipRange,
} from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandBatchSchema,
  CommandSchema,
  TimelineSchema,
} from "../src/shared/timeline/schema";
import { resolveClip } from "../src/shared/timeline/clipTiming";
import {
  encode,
  frames,
  micros,
  sourceAt,
  sourceSeconds,
} from "../src/shared/timeline/piece";
import { editLabel } from "../src/shared/timeline/labels";
import { countingIds } from "./clip-ids";
import {
  silenceUnderRecording,
  syncCommands,
  syncFiles,
  syncOffsets,
} from "../src/shared/timeline/sync";
import { sceneAt, sceneRuns } from "../src/shared/timeline/scene";
import { editReply } from "../src/server/mcp/timelineReply";
import { volumePoints, withVolumePoints } from "../src/shared/timeline/mix";
import { valueAt } from "../src/shared/timeline/keyframes";
import { editKeys } from "../src/client/edit/keys";
import { pasteAttributes } from "../src/client/edit/pasteAttributes";
import { nearestEditPoint } from "../src/client/timeline/selection";
import type {
  Clip,
  CommandInput,
  Timeline,
  Track,
} from "../src/shared/timeline/schema";

const clip = (
  id: string,
  track: number,
  start: number,
  duration: number,
  extra: Partial<Clip> = {},
): Clip => ({
  id,
  track,
  kind: "video",
  start,
  duration,
  mediaStart: 0,
  playbackRate: 1,
  src: "talk.mp4",
  sourceDuration: null,
  hasAudio: false,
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
  startRef: null,
  ...extra,
});

const timeline = (clips: Clip[], tracks: Partial<Track>[] = []): Timeline =>
  normalizeTimeline({
    fps: { num: 30, den: 1 },
    duration: 300,
    tracks: tracks.map((track) => ({
      index: 0,
      kind: "video",
      name: null,
      locked: false,
      autoSelect: true,
      syncLock: true,
      enabled: true,
      muted: false,
      solo: false,
      volume: 1,
      fx: [],
      ...track,
    })),
    clips,
    markers: [],
    range: { in: null, out: null },
  });

const run = (state: Timeline, ...commands: CommandInput[]) =>
  applyAll(
    state,
    commands.map((command) => CommandSchema.parse(command)),
    { newId: countingIds },
  );

const positions = (state: Timeline) =>
  Object.fromEntries(
    state.clips.map((item) => [
      item.id,
      [item.track, item.start, item.duration],
    ]),
  );

for (const command of [
  { type: "remove", clipIds: ["shot"], ripple: true },
  { type: "trim", clipId: "shot", edge: "start", to: 90, ripple: true },
  { type: "trim", clipId: "shot", edge: "end", to: 90, ripple: true },
] satisfies CommandInput[]) {
  test(`${command.type}${"edge" in command ? ` ${command.edge}` : ""} shortens spanning text, stills and recipe compositions without copying them`, () => {
    const state = timeline([
      clip("shot", 0, 60, 60),
      clip("lower", 1, 15, 180, {
        kind: "element",
        src: null,
        mediaStart: null,
        text: "Grace Hopper",
        sourceRestrictions: { copy: "Animated by id." },
      }),
      clip("still", 2, 0, 240, {
        kind: "image",
        src: "still.png",
        mediaStart: null,
      }),
      clip("picture", 3, 0, 240),
      clip("music", 4, 0, 240, { kind: "audio" }),
      clip("recipe", 5, 15, 180, {
        kind: "composition",
        src: "compositions/lower.html",
        mediaStart: 0.5,
      }),
    ]);
    const result = run(state, command);
    const removed = command.type === "remove" ? 60 : 30;
    for (const id of ["lower", "still", "recipe"]) {
      const original = state.clips.find((clip) => clip.id === id)!;
      expect(result.clips.find((clip) => clip.id === id)).toEqual({
        ...original,
        duration: original.duration - removed,
      });
      expect(
        result.clips.filter((clip) => clip.track === original.track),
      ).toHaveLength(1);
    }
    for (const id of ["picture", "music"])
      expect(
        result.clips.filter(
          (clip) => clip.id === id || clip.id.startsWith(`${id}-`),
        ),
      ).toHaveLength(2);
    const optedOut = run(
      state,
      { type: "setTrack", index: 1, syncLock: false },
      command,
    );
    expect(optedOut.clips.find((clip) => clip.id === "lower")).toEqual(
      state.clips.find((clip) => clip.id === "lower"),
    );
  });
}

for (const kind of ["element", "image", "composition"] as const) {
  for (const [start, duration] of [
    [60, 60],
    [30, 180],
  ]) {
    test(`a shortened ${kind} keeps both audio pieces linked after removing ${duration} frames`, () => {
      const state = timeline([
        clip("shot", 0, start, duration),
        clip("lower", 1, 0, 240, {
          kind,
          text: kind === "element" ? "Grace Hopper" : null,
          src:
            kind === "image"
              ? "still.png"
              : kind === "composition"
                ? "compositions/lower.html"
                : null,
          mediaStart: null,
          link: "pair",
        }),
        clip("sound", 2, 0, 240, { kind: "audio", link: "pair" }),
      ]);
      const cut = run(state, {
        type: "remove",
        clipIds: ["shot"],
        ripple: true,
      });
      expect(cut.clips.find((clip) => clip.id === "lower")?.duration).toBe(
        240 - duration,
      );
      const moved = run(cut, {
        type: "move",
        clipIds: ["lower"],
        by: 30,
        mode: "place",
      });
      expect(
        moved.clips
          .filter((clip) => clip.kind === "audio")
          .map((clip) => [clip.start, clip.duration]),
      ).toEqual([
        [30, start],
        [start + 30, 240 - start - duration],
      ]);
      expect(moved.clips.find((clip) => clip.id === "lower")?.start).toBe(30);
    });
  }
}

test("auto-select razor cuts supported clips and reports the title it leaves whole", () => {
  const title = clip("lower", 1, 0, 180, {
    kind: "element",
    label: "Lower third",
    src: null,
    mediaStart: null,
    sourceRestrictions: {
      split: "A script finds it by its ID.",
    },
  });
  const state = timeline([clip("picture", 0, 0, 180), title]);
  const skipped: string[] = [];
  const result = applyAll(
    state,
    [
      CommandSchema.parse({
        type: "split",
        at: 90,
        clipIds: ["picture", "lower"],
        autoSelect: true,
      }),
    ],
    {
      newId: countingIds,
      onSkip: (clip, reason) => {
        skipped.push(clip.id);
        expect(reason).toBe(
          "Lower third can't be split. A script finds it by its ID.",
        );
      },
    },
  );
  expect(positions(result)).toEqual({
    picture: [0, 0, 90],
    "picture-2": [0, 90, 90],
    lower: [1, 0, 180],
  });
  expect(result.clips.find((clip) => clip.id === "lower")).toEqual(title);
  expect(skipped).toEqual(["lower"]);
  for (const clipIds of [["lower"], ["picture", "lower"]])
    expect(() => run(state, { type: "split", at: 90, clipIds })).toThrow(
      "Lower third can't be split. A script finds it by its ID.",
    );
  expect(run(timeline([title]), { type: "split", at: 90 }).clips).toEqual([
    title,
  ]);
});

test("auto-select leaves a restricted clip's linked group whole", () => {
  const state = timeline([
    clip("picture", 0, 0, 180, { link: "pair" }),
    clip("sound", 1, 0, 180, {
      kind: "audio",
      link: "pair",
      sourceRestrictions: { split: "Cannot split sound." },
    }),
    clip("other", 2, 0, 180),
  ]);
  const result = run(state, { type: "split", at: 90 });
  expect(positions(result)).toEqual({
    picture: [0, 0, 180],
    sound: [1, 0, 180],
    other: [2, 0, 90],
    "other-2": [2, 90, 90],
  });
});

for (const [name, command, expected] of [
  [
    "Q",
    { type: "trim", clipId: "shot", edge: "start", to: 90, ripple: true },
    { shot: [0, 60, 30], later: [0, 90, 360] },
  ],
  [
    "W",
    { type: "trim", clipId: "shot", edge: "end", to: 90, ripple: true },
    { shot: [0, 60, 30], later: [0, 90, 360] },
  ],
  [
    "Shift+X",
    { type: "remove", clipIds: ["shot"], ripple: true },
    { later: [0, 60, 360] },
  ],
  [
    "insert ripple",
    {
      type: "insert",
      track: 0,
      at: 120,
      mode: "insert",
      clip: { id: "inserted", kind: "image", src: "still.png", duration: 30 },
    },
    { shot: [0, 60, 60], inserted: [0, 120, 30], later: [0, 150, 360] },
  ],
] satisfies [string, CommandInput, Record<string, number[]>][]) {
  for (const kind of ["element", "audio"] as const) {
    test(`${name} refuses a spanning restricted ${kind} atomically until its track opts out`, () => {
      const state = timeline(
        [
          clip("shot", 0, 60, 60, { mediaStart: 2 }),
          clip("later", 0, 120, 360),
          clip("restricted", 1, 0, 300, {
            kind,
            label: kind === "audio" ? "Voiceover" : "Lower third",
            ...(kind === "element" && { holdsFootage: true }),
            sourceRestrictions: { split: "A script finds it by its ID." },
          }),
          clip("later-cue", 1, 420, 60, { kind }),
        ],
        [{ index: 1, kind: kind === "audio" ? "audio" : "video" }],
      );
      const before = structuredClone(state);
      const onSkip = () => {
        throw new Error("A ripple must never skip a clip.");
      };
      const track = kind === "audio" ? "A1" : "V2";
      const label = kind === "audio" ? "Voiceover" : "Lower third";
      expect(() =>
        applyAll(state, [CommandSchema.parse(command)], { onSkip }),
      ).toThrow(
        `Command 1 (${command.type}): ${label} on ${track} can't be cut here. A script finds it by its ID. Turn off sync lock on ${track} to ripple without it.`,
      );
      expect(state).toEqual(before);
      const result = run(
        state,
        { type: "setTrack", index: 1, syncLock: false },
        command,
      );
      expect(positions(result)).toEqual({
        ...expected,
        restricted: [1, 0, 300],
        "later-cue": [1, 420, 60],
      });
      expect(result.clips.filter((clip) => clip.track === 1)).toEqual(
        state.clips.filter((clip) => clip.track === 1),
      );
    });
  }
}

test("a ripple refuses a fully covered clip whose source cannot be removed", () => {
  const state = timeline([
    clip("shot", 0, 60, 60, { mediaStart: 2 }),
    clip("later", 0, 120, 360),
    clip("restricted", 1, 60, 60, {
      label: "Lower third",
      sourceRestrictions: { remove: "Cannot remove restricted." },
    }),
  ]);
  expect(() =>
    run(state, { type: "remove", clipIds: ["shot"], ripple: true }),
  ).toThrow(
    "Lower third on V2 can't be cut here. Turn off sync lock on V2 to ripple without it.",
  );
});

const failure = (action: () => unknown) => {
  try {
    action();
  } catch (error) {
    if (error instanceof TimelineError) return error.code;
    throw error;
  }
  throw new Error("Expected a timeline error.");
};

test("a clip inserted without a duration takes its file's or scene's length and says so", () => {
  const notices: string[] = [];
  const insert = (clip: object, fps = { num: 30, den: 1 }) =>
    applyAll(
      { ...timeline([]), fps },
      [CommandSchema.parse({ type: "insert", track: 0, at: 0, clip })],
      {
        mediaLengths: new Map([["media/talk.mp4", 12.5]]),
        sceneLengths: new Map([["intro.html", 4]]),
        silentMedia: new Set(["media/talk.mp4"]),
        onNotice: (notice) => notices.push(notice),
      },
    ).clips[0]!.duration;
  const talk = { kind: "video", src: "media/talk.mp4" };
  expect(insert(talk)).toBe(375);
  expect(insert({ ...talk, mediaStart: 2 })).toBe(315);
  expect(insert(talk, { num: 30_000, den: 1_001 })).toBe(374);
  expect(insert({ kind: "composition", src: "intro.html" })).toBe(120);
  expect(insert({ kind: "image", src: "still.png" })).toBe(150);
  expect(insert({ kind: "title", text: "Ada" })).toBe(150);
  expect(insert({ kind: "adjustment" })).toBe(90);
  expect(notices[0]).toBe(
    "talk.mp4 was given no duration and takes 375 frames, the whole file.",
  );
  expect(notices).toHaveLength(7);
  expect(insert({ ...talk, duration: 30 })).toBe(30);
  expect(notices).toHaveLength(7);
  expect(() => insert({ ...talk, mediaStart: 12.5 })).toThrow(
    "talk.mp4 ends at 12.5 seconds, so nothing plays from mediaStart 12.5.",
  );
  expect(() => insert({ kind: "audio", src: "other.wav" })).toThrow(
    "Cutroom could not read how long other.wav is.",
  );
  expect(() => insert({ ...talk, kind: "audio" })).toThrow(
    "talk.mp4 has no audio Cutroom can read.",
  );
});

test("a millisecond video clock keeps the last picture without rounding up a partial frame", () => {
  const insert = (seconds: number, mediaStart = 0) => {
    const clip = { kind: "video", src: "take.mkv", mediaStart };
    return applyAll(
      timeline([]),
      [CommandSchema.parse({ type: "insert", track: 0, at: 0, clip })],
      { mediaLengths: new Map([[clip.src, seconds]]) },
    ).clips[0]!.duration;
  };
  expect(insert(0.033)).toBe(1);
  expect(insert(1.033)).toBe(31);
  expect(insert(1.066, 1)).toBe(2);
  expect(insert(1.025)).toBe(30);
});

test("an untrimmed sound includes its last sample even when it ends inside a frame", () => {
  const insert = (length: number, mediaStart = 0) => {
    const clip = { kind: "audio", src: "click.wav", mediaStart };
    return applyAll(
      timeline([]),
      [CommandSchema.parse({ type: "insert", track: 1, at: 0, clip })],
      { mediaLengths: new Map([[clip.src, length]]) },
    ).clips[0]!.duration;
  };
  expect(insert(0.02)).toBe(1);
  expect(insert(2.499333, 0.5)).toBe(60);
  expect(insert(1.025)).toBe(31);
  expect(() => insert(0.02, 0.02)).toThrow("nothing plays");
});

test("a clip from a file with a very long name stays in a timeline the editor accepts", () => {
  const src = `media/${"long caption ".repeat(19)}.mp4`;
  const clip = { kind: "video", src: encodeURI(src), duration: 90 };
  const { clips } = applyAll(timeline([]), [
    CommandSchema.parse({ type: "insert", track: 0, at: 0, clip }),
    CommandSchema.parse({ type: "split", at: 30 }),
  ]);
  expect(clips.length).toBeGreaterThan(1);
  expect(TimelineSchema.shape.clips.safeParse(clips).error).toBeUndefined();
});

test("insert refuses a video as an image and an image as a video", () => {
  const insert = (kind: "image" | "video", src: string) => () =>
    run(timeline([]), {
      type: "insert",
      track: 0,
      at: 0,
      clip: { kind, src, duration: 30 },
    });
  expect(insert("image", "media/screen.mp4")).toThrow(
    "screen.mp4 is a video. Insert it as video.",
  );
  expect(insert("video", "media/still.png")).toThrow(
    "still.png is an image. Insert it as image.",
  );
});

const edit = timeline([
  clip("a", 0, 0, 30),
  clip("b", 0, 30, 30),
  clip("c", 0, 60, 30),
  clip("music", 2, 0, 30, { kind: "audio" }),
  clip("sting", 2, 60, 30, { kind: "audio" }),
]);

test("lift leaves the gap and ripple delete closes it on tracks with sync lock", () => {
  expect(positions(run(edit, { type: "remove", clipIds: ["b"] }))).toEqual({
    a: [0, 0, 30],
    c: [0, 60, 30],
    music: [2, 0, 30],
    sting: [2, 60, 30],
  });
  const rippled = run(edit, { type: "remove", clipIds: ["b"], ripple: true });
  expect(positions(rippled)).toEqual({
    a: [0, 0, 30],
    c: [0, 30, 30],
    music: [2, 0, 30],
    sting: [2, 30, 30],
  });
  expect(rippled.duration).toBe(270);
});

test("ripple edits skip locked tracks and tracks with sync lock off", () => {
  const locked = timeline(edit.clips, [{ index: 2, locked: true }]);
  expect(
    positions(run(locked, { type: "remove", clipIds: ["b"], ripple: true }))
      .sting,
  ).toEqual([2, 60, 30]);
  expect(
    failure(() => run(locked, { type: "remove", clipIds: ["sting"] })),
  ).toBe("locked");
  const deselected = timeline(edit.clips, [
    { index: 2, autoSelect: false, syncLock: false },
  ]);
  expect(
    positions(
      run(deselected, {
        type: "trim",
        clipId: "a",
        edge: "end",
        to: 20,
        ripple: true,
      }),
    ),
  ).toEqual({
    a: [0, 0, 20],
    b: [0, 20, 30],
    c: [0, 50, 30],
    music: [2, 0, 30],
    sting: [2, 60, 30],
  });
});

test("Q and W trim to the playhead and ripple the rest of the edit", () => {
  const talk = timeline([
    clip("talk", 0, 0, 90, { mediaStart: 1 }),
    clip("next", 0, 90, 60),
    clip("title", 1, 45, 30, { kind: "element", mediaStart: null }),
  ]);
  const q = run(talk, {
    type: "trim",
    clipId: "talk",
    edge: "start",
    to: 30,
    ripple: true,
  });
  expect(positions(q)).toEqual({
    talk: [0, 0, 60],
    next: [0, 60, 60],
    title: [1, 15, 30],
  });
  expect(q.clips[0]!.mediaStart).toBe(2);
  const trimEnd = {
    type: "trim",
    clipId: "talk",
    edge: "end",
    to: 45,
    ripple: true,
  } as const;
  // W would take the title off whole, so it refuses until the title is out of the way.
  expect(() => run(talk, trimEnd)).toThrow(
    "Would also remove 1 clip on V2. Lift it with X first, or move it out of the way.",
  );
  const w = run(
    { ...talk, clips: talk.clips.filter(({ id }) => id !== "title") },
    trimEnd,
  );
  expect(positions(w)).toEqual({
    talk: [0, 0, 45],
    next: [0, 45, 60],
  });
  expect(
    positions(
      run(talk, { type: "trim", clipId: "talk", edge: "start", to: 30 }),
    ),
  ).toEqual({ talk: [0, 30, 60], next: [0, 90, 60], title: [1, 45, 30] });
});

test("a ripple and a trim can shorten and extend a looping bed from its original In", () => {
  const bed = clip("bed", 0, 0, 60, {
    kind: "audio",
    hasAudio: true,
    src: "bed.wav",
    mediaStart: 0.1,
    sourceDuration: 0.5,
    loop: true,
    fadeOut: 30,
  });
  const state = timeline([bed]);
  const volume = [{ frame: 17, gain: 0.5 }];
  const quieter = run(state, {
    type: "setClip",
    clipId: "bed",
    automation: { volume },
  });
  expect(volumePoints(quieter.clips[0]!.automation, state.fps)).toEqual(volume);

  const shorter = run(state, {
    type: "removeRanges",
    ranges: [{ from: 33, to: 60 }],
    ripple: true,
  });
  expect(shorter.clips).toMatchObject([
    { id: "bed", mediaStart: 0.1, duration: 33, loop: true },
  ]);
  expect(volumePoints(shorter.clips[0]!.automation, state.fps)).toContainEqual({
    frame: 60,
    gain: 0,
  });
  const extend = { type: "trim", clipId: "bed", edge: "end", to: 75 } as const;
  expect(run(shorter, extend).clips).toEqual([
    { ...shorter.clips[0], duration: 75 },
  ]);

  const pastEnd = "past the end of its source media";
  expect(() => run(state, { type: "split", at: 3 })).toThrow(pastEnd);
  expect(() =>
    run(state, { type: "trim", clipId: "bed", edge: "start", to: 3 }),
  ).toThrow(pastEnd);
  expect(() => run(timeline([{ ...bed, mediaStart: 0.5 }]), extend)).toThrow(
    pastEnd,
  );
  const linked = timeline([
    clip("picture", 0, 0, 60, { sourceDuration: 2, link: "pair" }),
    { ...bed, track: 1, link: "pair" },
  ]);
  expect(() => run(linked, extend)).toThrow("Clip picture would run past");
});

test("a trim past an overwritten sound partner names the sound, not the picture", () => {
  const overwritten = run(
    timeline([
      clip("picture", 0, 0, 90, { link: "pair" }),
      clip("sound", 2, 0, 90, { kind: "audio", link: "pair" }),
    ]),
    {
      type: "insert",
      track: 2,
      at: 30,
      mode: "overwrite",
      clip: { src: "tone.wav", kind: "audio", duration: 60 },
    },
  );
  expect(() =>
    run(overwritten, {
      type: "trim",
      clipId: "picture",
      edge: "start",
      to: 60,
      ripple: true,
    }),
  ).toThrow("Command 1 (trim): Clip sound would be shorter than one frame.");
});

test("a refused move names the locked destination track", () => {
  const locked = timeline(
    [clip("picture", 0, 0, 90)],
    [{ index: 1, locked: true }],
  );
  expect(() =>
    run(locked, { type: "move", clipIds: ["picture"], trackBy: 1 }),
  ).toThrow("Command 1 (move): Track 1 is locked.");
});

test("a move to a missing track is refused unless the batch creates the track first", () => {
  const edit = timeline([clip("picture", 2, 0, 90)]);
  expect(() =>
    run(edit, { type: "move", clipIds: ["picture"], trackBy: 5 }),
  ).toThrow(
    'Command 1 (move): Track 7 does not exist, so picture cannot move onto it. To create it, add {"type":"setTrack","index":7,"kind":"video"} before the move in the same batch.',
  );
  const moved = run(
    edit,
    { type: "setTrack", index: 7, kind: "video" },
    { type: "move", clipIds: ["picture"], trackBy: 5 },
  );
  expect(moved.clips.map((clip) => [clip.id, clip.track])).toEqual([
    ["picture", 7],
  ]);
  // The sentence names the track the clip landed on, not only the index distance.
  const created = run(edit, { type: "setTrack", index: 7, kind: "video" });
  expect(
    editLabel(
      [CommandSchema.parse({ type: "move", clipIds: ["picture"], trackBy: 5 })],
      created,
      "Edit",
    ),
  ).toBe("Moved 5 tracks up to V2");
});

test("a picture refused on an audio track uses the right article", () => {
  const edit = timeline(
    [clip("picture", 0, 0, 90)],
    [{ index: 1, kind: "audio" }],
  );
  expect(() =>
    run(edit, { type: "move", clipIds: ["picture"], trackBy: 1 }),
  ).toThrow(
    "Command 1 (move): Clip picture is picture and track 1 is an audio track.",
  );
});

test("a linked group is one unit: trims move every partner's same edge", () => {
  // An interview cut: S2's sound leads its picture by 10 frames (a J-cut).
  const interview = timeline([
    clip("s1", 0, 0, 100, { link: "l1" }),
    clip("s1-sound", 1, 0, 90, { kind: "audio", link: "l1" }),
    clip("s2", 0, 100, 100, { link: "l2", mediaStart: 10 }),
    clip("s2-sound", 1, 90, 110, {
      kind: "audio",
      link: "l2",
      mediaStart: 9.666667,
    }),
  ]);
  const offFromMedia = (state: Timeline) =>
    state.clips
      .filter((item) => item.link === "l2")
      .map((item) => Math.round(item.mediaStart! * 30) - item.start);
  expect(offFromMedia(interview)).toEqual([200, 200]);
  const q = run(interview, {
    type: "trim",
    clipId: "s2",
    edge: "start",
    to: 110,
    ripple: true,
  });
  expect(offFromMedia(q)).toEqual([210, 210]);
  expect(positions(q)).toMatchObject({
    s2: [0, 100, 90],
    "s2-sound": [1, 90, 100],
  });
  const w = run(interview, {
    type: "trim",
    clipId: "s1",
    edge: "end",
    to: 80,
    ripple: true,
  });
  expect(positions(w)).toEqual({
    s1: [0, 0, 80],
    "s1-sound": [1, 0, 70],
    s2: [0, 80, 100],
    "s2-sound": [1, 70, 110],
  });
});

for (const [name, command, target] of [
  [
    "Q",
    { type: "trim", clipId: "edit", edge: "start", to: 60, ripple: true },
    clip("edit", 0, 30, 60),
  ],
  [
    "W",
    { type: "trim", clipId: "edit", edge: "end", to: 30, ripple: true },
    clip("edit", 0, 0, 60),
  ],
  [
    "delete",
    { type: "remove", clipIds: ["edit"], ripple: true },
    clip("edit", 0, 30, 30),
  ],
] satisfies [string, CommandInput, Clip][]) {
  test(`${name} removes exactly [30, 60), including partial overlaps on other tracks`, () => {
    const state = timeline([
      target,
      clip("next", 0, 90, 30),
      clip("span", 1, 0, 90, { mediaStart: 1, playbackRate: 2 }),
      clip("starts", 2, 45, 45, { mediaStart: 1 }),
      clip("ends", 3, 0, 45),
      clip("inside", 4, 40, 10),
      clip("before", 5, 0, 30),
      clip("after", 6, 60, 30),
      clip("exact", 7, 30, 30),
    ]);
    // A ripple takes nothing whole that it wasn't given.
    expect(() => run(state, command)).toThrow(
      `Would also remove 2 clips on V5, V8. ${
        command.type === "remove"
          ? "Select them too, or lift with X."
          : "Lift them with X first, or move them out of the way."
      }`,
    );
    const result = run(
      {
        ...state,
        clips: state.clips.filter(
          ({ id }) => id !== "inside" && id !== "exact",
        ),
      },
      command,
    );
    expect(positions(result)).toEqual({
      ...(name === "Q"
        ? { edit: [0, 30, 30] }
        : name === "W"
          ? { edit: [0, 0, 30] }
          : {}),
      next: [0, 60, 30],
      span: [1, 0, 30],
      "span-2": [1, 30, 30],
      starts: [2, 30, 30],
      ends: [3, 0, 30],
      before: [5, 0, 30],
      after: [6, 30, 30],
    });
    expect(result.clips.find((item) => item.id === "span-2")?.mediaStart).toBe(
      5,
    );
    expect(result.clips.find((item) => item.id === "starts")?.mediaStart).toBe(
      1.5,
    );
    expect(positions(state).span).toEqual([1, 0, 90]);
  });

  for (const protection of [{ locked: true }, { syncLock: false }]) {
    test(`${name} leaves ${Object.keys(protection)[0]} spanning clips alone and names linked blockers`, () => {
      const state = timeline(
        [
          target,
          clip("picture", 1, 0, 90),
          clip("bed", 2, 0, 90, { kind: "audio" }),
        ],
        [{ index: 2, kind: "audio", ...protection }],
      );
      const result = run(state, command);
      expect(result.clips.find((item) => item.id === "bed")).toEqual(
        state.clips.find((item) => item.id === "bed"),
      );
      const linked = {
        ...state,
        clips: state.clips.map((item) =>
          item.id === "edit" ? item : { ...item, link: "av" },
        ),
      };
      expect(() => run(linked, command)).toThrow("Clip bed");
      expect(failure(() => run(linked, command))).toBe("unsupported");
      // Selecting a clip cannot edit its locked partner either.
      const selectedLink = {
        ...state,
        clips: state.clips.map((item) =>
          item.id === "picture" ? item : { ...item, link: "av" },
        ),
      };
      expect(() => run(selectedLink, command)).toThrow("Clip bed");
      expect(failure(() => run(selectedLink, command))).toBe("unsupported");
    });
  }
}

for (const [name, command, expected] of [
  [
    "Q",
    { type: "trim", clipId: "shot", edge: "start", to: 30, ripple: true },
    {
      shot: [0, 0, 60],
      sound: [1, 0, 60],
      next: [0, 60, 30],
      "next-sound": [1, 60, 30],
    },
  ],
  [
    "W",
    { type: "trim", clipId: "shot", edge: "end", to: 60, ripple: true },
    {
      shot: [0, 0, 60],
      sound: [1, 0, 60],
      next: [0, 60, 30],
      "next-sound": [1, 60, 30],
    },
  ],
  [
    "Shift+X",
    { type: "remove", clipIds: ["shot"], ripple: true },
    { next: [0, 0, 30], "next-sound": [1, 0, 30] },
  ],
] satisfies [string, CommandInput, Record<string, number[]>][]) {
  test(`${name} ripples an explicit target with sync lock off and its participating partner`, () => {
    const state = timeline(
      [
        clip("shot", 0, 0, 90, { link: "av" }),
        clip("sound", 1, 0, 90, { kind: "audio", link: "av" }),
        clip("next", 0, 90, 30, { link: "next-av" }),
        clip("next-sound", 1, 90, 30, { kind: "audio", link: "next-av" }),
        clip("excluded", 2, 0, 150),
      ],
      [
        { index: 0, autoSelect: false, syncLock: false },
        { index: 1, kind: "audio", autoSelect: false },
        { index: 2, autoSelect: false, syncLock: false },
      ],
    );
    expect(positions(run(state, command))).toEqual({
      ...expected,
      excluded: [2, 0, 150],
    });
  });
}

test("Q on the first clip cuts a music bed at zero without pulling it before the timeline", () => {
  const state = timeline([
    clip("talk", 0, 0, 90, { mediaStart: 1 }),
    clip("next", 0, 90, 30),
    clip("bed", 1, 0, 150, { kind: "audio", mediaStart: 2 }),
  ]);
  const result = run(state, {
    type: "trim",
    clipId: "talk",
    edge: "start",
    to: 30,
    ripple: true,
  });
  expect(positions(result)).toEqual({
    talk: [0, 0, 60],
    next: [0, 60, 30],
    bed: [1, 0, 120],
  });
  expect(result.clips.map((item) => item.mediaStart)).toEqual([2, 0, 3]);
});

test("ripple delete cuts a linked L-cut tail under B-roll and preserves the earlier shot", () => {
  const state = timeline([
    clip("shot", 0, 0, 100, { link: "av", mediaStart: 2 }),
    clip("broll", 0, 100, 50),
    clip("next", 0, 150, 50, { link: "next-av", mediaStart: 6 }),
    clip("tail", 1, 0, 120, { kind: "audio", link: "av", mediaStart: 2 }),
    clip("next-sound", 1, 150, 50, {
      kind: "audio",
      link: "next-av",
      mediaStart: 6,
    }),
  ]);
  const result = run(state, {
    type: "remove",
    clipIds: ["broll"],
    ripple: true,
  });
  expect(positions(result)).toEqual({
    shot: [0, 0, 100],
    next: [0, 100, 50],
    tail: [1, 0, 100],
    "next-sound": [1, 100, 50],
  });
  expect(
    result.clips
      .filter((item) => item.link === "av")
      .map((item) => [item.link, item.mediaStart]),
  ).toEqual([
    ["av", 2],
    ["av", 2],
  ]);
});

test("ripple delete trims a J-cut head under B-roll and keeps its surviving source in sync", () => {
  const state = timeline([
    clip("broll", 0, 100, 50),
    clip("shot", 0, 150, 50, { link: "av", mediaStart: 2 }),
    clip("head", 1, 120, 80, { kind: "audio", link: "av", mediaStart: 1 }),
  ]);
  const result = run(state, {
    type: "remove",
    clipIds: ["broll"],
    ripple: true,
  });
  expect(positions(result)).toEqual({
    shot: [0, 100, 50],
    head: [1, 100, 50],
  });
  expect(result.clips.map((item) => [item.link, item.mediaStart])).toEqual([
    ["av", 2],
    ["av", 2],
  ]);
});

test("ripple cuts linked spanning clips into matching groups on either side", () => {
  const state = timeline([
    clip("edit", 0, 30, 30),
    clip("picture", 1, 0, 90, { link: "av", mediaStart: 2 }),
    clip("sound", 2, 0, 90, { kind: "audio", link: "av", mediaStart: 2 }),
  ]);
  const result = run(state, {
    type: "remove",
    clipIds: ["edit"],
    ripple: true,
  });
  expect(
    result.clips.map((item) => [
      item.id,
      item.start,
      item.duration,
      item.mediaStart,
    ]),
  ).toEqual([
    ["picture", 0, 30, 2],
    ["picture-2", 30, 30, 4],
    ["sound", 0, 30, 2],
    ["sound-2", 30, 30, 4],
  ]);
  expect(result.clips.map((item) => item.link)).toEqual([
    "av",
    "lk-1",
    "av",
    "lk-1",
  ]);
});

test("a ripple extension lengthens what plays across the edit on other tracks and opens exactly the added time", () => {
  const state = timeline([
    clip("edit", 0, 30, 30, { mediaStart: 1 }),
    clip("next", 0, 60, 30),
    clip("bed", 1, 0, 90, { kind: "audio", mediaStart: 2, sourceDuration: 60 }),
    // A copy of a title animated by its id would lose that; lengthening it copies nothing.
    clip("title", 2, 20, 60, {
      kind: "element",
      src: null,
      mediaStart: null,
      text: "Grace Hopper",
      sourceRestrictions: { copy: "Animated by id." },
    }),
  ]);
  for (const [edge, to] of [
    ["start", 15],
    ["end", 75],
  ] as const) {
    const result = run(state, {
      type: "trim",
      clipId: "edit",
      edge,
      to,
      ripple: true,
    });
    expect(positions(result)).toEqual({
      edit: [0, 30, 45],
      next: [0, 75, 30],
      bed: [1, 0, 105],
      title: [2, 20, 75],
    });
    expect(result.clips.find((item) => item.id === "bed")?.mediaStart).toBe(2);
  }
});

test("a ripple extension plays a bed on only as far as its file and music it plays later, keeps its fade at its end, and names the gap", () => {
  const fps = { num: 30, den: 1 } as const;
  const fade = withVolumePoints(
    null,
    [
      { frame: 0, gain: 1 },
      { frame: 80, gain: 1 },
      { frame: 89, gain: 0 },
    ],
    fps,
  );
  const extend = (bed: Clip[]) => {
    const gaps: [number, string, number][] = [];
    const result = applyAll(
      timeline([
        clip("edit", 0, 30, 30),
        clip("next", 0, 60, 30),
        ...bed,
        // Two shots that meet at the edit point leave empty frames between them.
        clip("before", 2, 40, 20, { src: "a.mp4" }),
        clip("after", 2, 60, 20, { src: "b.mp4" }),
      ]),
      [
        CommandSchema.parse({
          type: "trim",
          clipId: "edit",
          edge: "end",
          to: 75,
          ripple: true,
        }),
      ],
      {
        newId: countingIds,
        onRippleGap: (track, name, frames) => gaps.push([track, name, frames]),
      },
    );
    const track = (index: number) =>
      result.clips
        .filter((item) => item.track === index)
        .map((item) => [item.start, item.duration]);
    return { result, gaps, track };
  };
  // 3.2 s of music laid to 3 s: 6 of the 15 frames are left in the file, and it fades out.
  const ending = extend([
    clip("bed", 1, 0, 90, {
      kind: "audio",
      src: "bed.m4a",
      sourceDuration: 3.2,
      automation: fade,
    }),
  ]);
  expect(ending.track(1)).toEqual([[0, 96]]);
  // The fade moves only as far as the bed grew, so it still ends the bed.
  expect(
    volumePoints(
      ending.result.clips.find((item) => item.id === "bed")!.automation,
      fps,
    ),
  ).toEqual([
    { frame: 0, gain: 1 },
    { frame: 86, gain: 1 },
    { frame: 95, gain: 0 },
  ]);
  expect(ending.track(2)).toEqual([
    [40, 20],
    [75, 20],
  ]);
  // Frames after a track's last clip are not a gap: nothing played after them.
  expect(ending.gaps).toEqual([[2, "V2", 15]]);
  // Razored at 3 s, the bed's later piece already plays the music that follows, so the bed can't
  // play on without repeating it: it stays, and that piece moves.
  const later = extend([
    clip("bed", 1, 0, 90, { kind: "audio", src: "bed.m4a" }),
    clip("bed-later", 1, 90, 30, {
      kind: "audio",
      src: "bed.m4a",
      mediaStart: 3,
    }),
  ]);
  expect(later.track(1)).toEqual([
    [0, 90],
    [105, 30],
  ]);
  expect(later.gaps).toEqual([
    [1, "A1", 15],
    [2, "V2", 15],
  ]);
});

test("a ripple trim shortened and lengthened back leaves every other track as it was, its bed one clip again", () => {
  const state = timeline([
    clip("shot", 0, 60, 60),
    clip("later", 0, 120, 60),
    clip("bed", 1, 0, 180, {
      kind: "audio",
      src: "bed.m4a",
      sourceDuration: 60,
    }),
    clip("title", 2, 80, 60, {
      kind: "element",
      src: null,
      mediaStart: null,
      text: "Title",
    }),
    clip("broll", 3, 150, 20, { src: "broll.mp4", link: "b" }),
    clip("broll-sound", 4, 150, 20, {
      kind: "audio",
      src: "broll.mp4",
      link: "b",
    }),
    // B-roll and its sound across the edit stay one linked pair and lengthen together.
    clip("span", 5, 80, 60, {
      src: "span.mp4",
      link: "s",
      sourceDuration: 60,
    }),
    clip("span-sound", 6, 80, 60, {
      kind: "audio",
      src: "span.mp4",
      link: "s",
      sourceDuration: 60,
    }),
  ]);
  const trim = (to: number) => ({
    type: "trim" as const,
    clipId: "shot",
    edge: "end" as const,
    to,
    ripple: true,
  });
  const shorter = run(state, trim(90));
  expect(
    shorter.clips.filter((item) => item.track === 1).map((item) => item.id),
  ).toHaveLength(2);
  const others = (result: Timeline) =>
    result.clips.filter((item) => item.track > 0);
  expect(others(run(shorter, trim(120)))).toEqual(others(state));
  // Lengthening first: the pair across the edit grows by the same frames and stays in sync.
  expect(positions(run(state, trim(150)))).toMatchObject({
    span: [5, 80, 90],
    "span-sound": [6, 80, 90],
    broll: [3, 180, 20],
  });
});

test("a ripple extension cuts a speed-ramped clip across the edit, which can't play on", () => {
  const ramp = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 0.5 },
          { t: 2, v: 2 },
        ],
      },
    ],
  });
  const result = run(
    timeline([
      clip("edit", 0, 30, 30),
      clip("ramped", 1, 0, 90, { src: "ramp.mp4", automation: ramp }),
    ]),
    { type: "trim", clipId: "edit", edge: "end", to: 75, ripple: true },
  );
  expect(
    result.clips
      .filter((item) => item.track === 1)
      .map((item) => [item.start, item.duration]),
  ).toEqual([
    [0, 60],
    [75, 30],
  ]);
});

test("a ripple extension keeps picture and sound in step: what is linked to a trimmed shot, or plays on differently, is cut as before", () => {
  const media = { sourceDuration: 60 };
  const sound = { ...media, kind: "audio" as const };
  // One recording cut into two shots. Lengthening the first shot's picture alone, the sound
  // under it would rejoin and play the second shot's words a second early.
  const talk = timeline([
    clip("e1", 0, 0, 100, { ...media, link: "L1" }),
    clip("e2", 0, 100, 100, { ...media, mediaStart: 5, link: "L2" }),
    clip("a1", 1, 0, 100, { ...sound, link: "L1" }),
    clip("a2", 1, 100, 100, { ...sound, mediaStart: 5, link: "L2" }),
  ]);
  const lengthened = run(talk, {
    type: "trim",
    clipId: "e1",
    edge: "end",
    to: 180,
    ripple: true,
    linked: false,
  });
  expect(positions(lengthened)).toEqual({
    e1: [0, 0, 180],
    e2: [0, 180, 100],
    a1: [1, 0, 100],
    a2: [1, 180, 100],
  });
  expect(lengthened.clips.find((item) => item.id === "a2")?.link).toBe("L2");
  // Pulling the second shot's head earlier, the first shot's sound would play on under it.
  expect(
    positions(
      run(talk, {
        type: "trim",
        clipId: "e2",
        edge: "start",
        to: 70,
        ripple: true,
        linked: false,
      }),
    ),
  ).toEqual({
    e1: [0, 0, 100],
    e2: [0, 100, 130],
    a1: [1, 0, 100],
    a2: [1, 130, 100],
  });
  // B-roll whose picture can't rejoin, as the file plays again later on its track: its sound
  // doesn't rejoin either.
  const broll = run(
    timeline([
      clip("edit", 0, 0, 100, media),
      clip("vL", 2, 0, 100, { ...media, src: "b.mp4", link: "P" }),
      clip("vR", 2, 100, 100, {
        ...media,
        src: "b.mp4",
        mediaStart: 5,
        link: "Q",
      }),
      clip("vReuse", 2, 400, 30, { ...media, src: "b.mp4", mediaStart: 4 }),
      clip("aL", 3, 0, 100, { ...sound, src: "b.mp4", link: "P" }),
      clip("aR", 3, 100, 100, {
        ...sound,
        src: "b.mp4",
        mediaStart: 5,
        link: "Q",
      }),
    ]),
    { type: "trim", clipId: "edit", edge: "end", to: 180, ripple: true },
  );
  expect(positions(broll)).toEqual({
    edit: [0, 0, 180],
    vL: [2, 0, 100],
    vR: [2, 180, 100],
    vReuse: [2, 480, 30],
    aL: [3, 0, 100],
    aR: [3, 180, 100],
  });
});

test("time a ripple opens never plays words cut from another track, and trimming back gives what it took", () => {
  const media = { sourceDuration: 60 };
  const sound = { ...media, kind: "audio" as const };
  // The talk is cut from 3 s to 5 s and after 10 s, and B-roll ends 10 frames past the first cut.
  const cut: Timeline = {
    ...timeline([
      clip("p1", 0, 0, 90, { ...media, link: "L1" }),
      clip("p2", 0, 90, 150, { ...media, mediaStart: 5, link: "L2" }),
      clip("s1", 1, 0, 90, { ...sound, link: "L1" }),
      clip("s2", 1, 90, 150, { ...sound, mediaStart: 5, link: "L2" }),
      clip("roll", 2, 40, 60, { ...media, src: "roll.mp4" }),
      clip("bed", 3, 0, 240, { ...sound, src: "music.wav" }),
    ]),
    cutWords: {
      "talk.mp4": [
        [3, 5],
        [10, 12],
      ],
    },
  };
  const end = (to: number): CommandInput => ({
    type: "trim",
    clipId: "roll",
    edge: "end",
    to,
    ripple: true,
  });
  const played = (state: Timeline, track: number) =>
    state.clips
      .filter((item) => item.track === track)
      .toSorted((a, b) => a.start - b.start)
      .map((item) => [item.start, item.duration, item.mediaStart]);

  const notices: string[] = [];
  const longer = applyAll(cut, [CommandSchema.parse(end(160))], {
    newId: countingIds,
    onNotice: (notice) => notices.push(notice),
  });
  const held = [
    [0, 90, 0],
    [90, 10, 5],
    [160, 140, 5.333333],
  ];
  expect(played(longer, 0)).toEqual(held);
  expect(played(longer, 1)).toEqual(held);
  expect(played(longer, 3)).toEqual([[0, 300, 0]]);
  expect(notices).toEqual([
    "This left V1, A1 empty for 2 s, where cut words would have come back.",
  ]);

  // The trim takes the end of one piece and the start of the next, and both come back.
  const shorter = run(cut, end(80));
  expect(shorter.takenByRipple).toEqual({
    "talk.mp4": [
      [2.666667, 3],
      [5, 5.333333],
    ],
  });
  const back = run(shorter, end(100));
  for (const track of [0, 1, 2, 3])
    expect(played(back, track)).toEqual(played(cut, track));
  expect(back.takenByRipple).toBeUndefined();
  expect(played(run(shorter, end(160)), 0)).toEqual(held);

  // The clip a person lengthens, and what is linked to it, plays whatever they ask for.
  const own = run(cut, {
    type: "trim",
    clipId: "p1",
    edge: "end",
    to: 120,
    ripple: true,
  });
  expect(positions(own)).toMatchObject({ p1: [0, 0, 120], s1: [1, 0, 120] });
});

test("a ripple extension cuts a clip that can't play on all the way into its dissolve, which keeps it, and doesn't play on a file of unknown length", () => {
  const dissolve = {
    kind: "dissolve",
    duration: 10,
    alignment: "center",
  } as const;
  // 4.5 s of file has 15 of the 60 frames to play on: the dissolve would no longer meet `b`.
  const result = run(
    timeline([
      clip("edit", 0, 0, 100),
      clip("a", 1, 0, 120, {
        src: "a.mp4",
        sourceDuration: 4.5,
        transitionOut: dissolve,
      }),
      clip("b", 1, 120, 60, {
        src: "b.mp4",
        mediaStart: 2,
        sourceDuration: 20,
        transitionIn: dissolve,
      }),
      // An offline bed, whose file's length nobody knows.
      clip("bed", 2, 0, 120, { kind: "audio", src: "missing.m4a" }),
    ]),
    { type: "trim", clipId: "edit", edge: "end", to: 160, ripple: true },
  );
  expect(
    result.clips
      .filter((item) => item.track > 0)
      .map((item) => [item.track, item.start, item.duration])
      .toSorted((a, b) => a[0]! - b[0]! || a[1]! - b[1]!),
  ).toEqual([
    [1, 0, 100],
    [1, 160, 20],
    [1, 180, 60],
    [2, 0, 120],
  ]);
  const piece = result.clips.find((item) => item.start === 160)!;
  expect(piece.transitionOut).toEqual(dissolve);
  expect(result.clips.find((item) => item.id === "b")?.transitionIn).toEqual(
    dissolve,
  );
});

test("a ripple extension cuts both of a linked pair when one can't play on and the other has nothing left to play", () => {
  const dissolve = {
    kind: "dissolve",
    duration: 10,
    alignment: "center",
  } as const;
  // B-roll whose picture dissolves out and can play on only 20 of the 60 frames, and whose sound
  // runs to its file's end: cutting the picture alone would leave the two 2 s apart.
  const pair = (length: number | null) =>
    run(
      timeline([
        clip("head", 0, 0, 100),
        clip("bv", 1, 0, 110, {
          src: "broll.mp4",
          sourceDuration: length,
          link: "b",
          transitionOut: dissolve,
        }),
        clip("next", 1, 110, 60, { src: "next.mp4", transitionIn: dissolve }),
        clip("ba", 2, 0, 120, {
          kind: "audio",
          src: "broll.mp4",
          sourceDuration: length && 4,
          link: "b",
        }),
      ]),
      { type: "trim", clipId: "head", edge: "end", to: 160, ripple: true },
    );
  const pieces = (result: Timeline, track: number) =>
    result.clips
      .filter((item) => item.track === track)
      .map((item) => [item.start, item.duration, item.mediaStart, item.link])
      .toSorted((a, b) => Number(a[0]) - Number(b[0]));
  for (const result of [pair(4), pair(null)]) {
    const [, moved] = pieces(result, 1);
    expect(pieces(result, 2)).toEqual([
      [0, 100, 0, "b"],
      [160, 20, moved![2], moved![3]],
    ]);
    expect(moved![0]).toBe(160);
  }
});

test("a ripple extension over a linked pair cut at the edit is never refused at any frame rate", () => {
  // The picture has room to play on but its separately recorded sound ends with the clip, so both
  // are cut at the edit and their later pieces move by the added time. Frame lengths that aren't
  // exact in seconds must not read as drift.
  for (const fps of [
    { num: 24, den: 1 },
    { num: 25, den: 1 },
    { num: 30000, den: 1001 },
    { num: 30, den: 1 },
    { num: 60, den: 1 },
  ])
    for (let edge = 20; edge <= 140; edge += 7) {
      const state = normalizeTimeline({
        ...timeline([
          clip("head", 0, 0, edge),
          clip("bv", 1, 0, 160, {
            src: "broll.mp4",
            sourceDuration: 600,
            link: "b",
          }),
          clip("ba", 2, 0, 160, {
            kind: "audio",
            src: "broll.wav",
            sourceDuration: (160 * fps.den) / fps.num,
            link: "b",
          }),
        ]),
        fps,
      });
      for (let added = 1; added <= 120; added++) {
        const result = run(state, {
          type: "trim",
          clipId: "head",
          edge: "end",
          to: edge + added,
          ripple: true,
        });
        const spans = (track: number) =>
          result.clips
            .filter((item) => item.track === track)
            .map((item) => [item.start, item.duration])
            .toSorted((a, b) => a[0]! - b[0]!);
        expect(spans(2)).toEqual(spans(1));
      }
    }
});

test("a slower speed lengthens what plays across its old edge on other tracks without copying restricted titles", () => {
  const state = timeline([
    clip("edit", 0, 30, 30, { mediaStart: 1, sourceDuration: 60 }),
    clip("next", 0, 60, 30),
    clip("bed", 1, 0, 90, { kind: "audio", mediaStart: 2, sourceDuration: 60 }),
    clip("title", 2, 20, 60, {
      kind: "element",
      src: null,
      mediaStart: null,
      text: "Grace Hopper",
      sourceRestrictions: { copy: "Animated by id." },
    }),
  ]);
  for (const command of [
    { type: "setTiming", clipId: "edit", playbackRate: 0.5 },
    { type: "setSpeed", clipId: "edit", speed: 0.5 },
  ] satisfies CommandInput[]) {
    const result = run(state, command);
    expect(positions(result)).toEqual({
      edit: [0, 30, 60],
      next: [0, 90, 30],
      bed: [1, 0, 120],
      title: [2, 20, 90],
    });
    expect(result.clips.find((item) => item.id === "bed")?.mediaStart).toBe(2);
  }
});

test("changing B-roll's speed leaves the talking head under it alone, and names the tracks it opens when another clip is in the way", () => {
  const face = { src: "face.mp4", sourceDuration: 600 };
  const voice = { ...face, kind: "audio" as const };
  const broll = { src: "broll.mp4", sourceDuration: 600, link: "b" };
  const under = [
    clip("face", 0, 0, 600, { ...face, link: "f" }),
    clip("voice", 3, 0, 600, { ...voice, link: "f" }),
  ];
  const shot = [
    clip("broll", 1, 120, 120, broll),
    clip("broll-sound", 4, 120, 120, { ...broll, kind: "audio" }),
  ];
  const later = clip("later", 1, 400, 60, { src: "later.mp4" });
  const change = (clips: Clip[], ...speeds: number[]) => {
    const notices: string[] = [];
    const result = applyAll(
      timeline(clips),
      speeds.map((speed) =>
        CommandSchema.parse({ type: "setSpeed", clipId: "broll", speed }),
      ),
      { newId: countingIds, onNotice: (notice) => notices.push(notice) },
    );
    return { places: positions(result), notices };
  };
  const still = { face: [0, 0, 600], voice: [3, 0, 600], later: [1, 400, 60] };

  expect(change([...under, ...shot, later], 0.5)).toMatchObject({
    places: {
      ...still,
      broll: [1, 120, 240],
      "broll-sound": [4, 120, 240],
    },
    notices: [],
  });
  const title = clip("title", 2, 190, 30, {
    kind: "element",
    src: null,
    mediaStart: null,
    text: "Name",
  });
  expect(change([...under, ...shot, later, title], 2)).toMatchObject({
    places: {
      ...still,
      broll: [1, 120, 60],
      "broll-sound": [4, 120, 60],
      title: [2, 190, 30],
    },
    notices: [],
  });
  expect(change([...under, ...shot, later], 2, 1).places).toEqual(
    positions(timeline([...under, ...shot, later])),
  );

  const near = { ...later, start: 300 };
  expect(change([...under, ...shot, near], 0.5)).toMatchObject({
    places: { broll: [1, 120, 240], later: [1, 420, 60] },
    notices: [
      "broll.mp4 had no room to grow on V2, so this also opened 4 s on V1, A1.",
    ],
  });
});

test("a camera and screen over a still background ripple as main footage, while B-roll over them changes in place", () => {
  const take = (id: string, start: number, mediaStart: number) => {
    const media = { mediaStart, sourceDuration: 600, link: id };
    return [
      clip(`camera-${id}`, 1, start, 120, { ...media, src: "camera.mp4" }),
      clip(`screen-${id}`, 2, start, 120, { ...media, src: "screen.mp4" }),
      clip(`voice-${id}`, 4, start, 120, {
        ...media,
        src: "camera.mp4",
        kind: "audio",
      }),
    ];
  };
  const broll = clip("broll", 3, 30, 40, {
    src: "broll.mp4",
    sourceDuration: 600,
  });
  for (const kind of ["image", "element"] as const) {
    const background = clip("background", 0, 0, 240, {
      kind,
      src: kind === "image" ? "paper.png" : null,
      mediaStart: null,
    });
    const shots = [background, ...take("a", 0, 0), ...take("b", 120, 20)];
    for (const [speed, length] of [
      [2, 60],
      [0.5, 240],
    ] as const) {
      expect(
        positions(
          run(timeline(shots), { type: "setSpeed", clipId: "camera-a", speed }),
        ),
      ).toMatchObject({
        "camera-a": [1, 0, length],
        "screen-a": [2, 0, length],
        "voice-a": [4, 0, length],
        "camera-b": [1, length, 120],
        "screen-b": [2, length, 120],
        "voice-b": [4, length, 120],
      });
      const covered = timeline([...shots, broll]);
      expect(
        positions(run(covered, { type: "setSpeed", clipId: "broll", speed })),
      ).toEqual({ ...positions(covered), broll: [3, 30, 40 / speed] });
    }
  }
});

test("a slower speed plays a bed on only as far as its file and later pieces allow, shifts volume and keyframes, and names gaps", () => {
  const fps = { num: 30, den: 1 } as const;
  const fade = withVolumePoints(
    null,
    [
      { frame: 0, gain: 1 },
      { frame: 80, gain: 1 },
      { frame: 89, gain: 0 },
    ],
    fps,
  );
  const slow = (bed: Clip[]) => {
    const gaps: [number, string, number][] = [];
    const result = applyAll(
      timeline([
        clip("edit", 0, 30, 30, { sourceDuration: 60 }),
        clip("next", 0, 60, 30),
        ...bed,
        clip("before", 2, 40, 20, { src: "a.mp4" }),
        clip("after", 2, 60, 20, { src: "b.mp4" }),
        clip("overlay", 3, 20, 60, {
          src: "overlay.mp4",
          sourceDuration: 60,
          keyframes: {
            opacity: [
              { frame: 10, value: 1, ease: "linear" },
              { frame: 45, value: 1, ease: "linear" },
              { frame: 55, value: 0, ease: "linear" },
            ],
          },
        }),
      ]),
      [CommandSchema.parse({ type: "setSpeed", clipId: "edit", speed: 0.5 })],
      {
        newId: countingIds,
        onRippleGap: (track, name, frames) => gaps.push([track, name, frames]),
      },
    );
    const track = (index: number) =>
      result.clips
        .filter((item) => item.track === index)
        .map((item) => [item.start, item.duration]);
    return { result, gaps, track };
  };
  const ending = slow([
    clip("bed", 1, 0, 90, {
      kind: "audio",
      src: "bed.m4a",
      sourceDuration: 3.2,
      automation: fade,
    }),
  ]);
  expect(ending.track(1)).toEqual([[0, 96]]);
  expect(
    volumePoints(
      ending.result.clips.find((item) => item.id === "bed")!.automation,
      fps,
    ),
  ).toEqual([
    { frame: 0, gain: 1 },
    { frame: 86, gain: 1 },
    { frame: 95, gain: 0 },
  ]);
  expect(
    ending.result.clips.find((item) => item.id === "overlay")!.keyframes
      ?.opacity,
  ).toEqual([
    { frame: 10, value: 1, ease: "linear" },
    { frame: 40, value: 1, ease: "linear" },
    { frame: 70, value: 1, ease: "linear" },
    { frame: 75, value: 1, ease: "linear" },
    { frame: 85, value: 0, ease: "linear" },
  ]);
  expect(ending.track(2)).toEqual([
    [40, 20],
    [90, 20],
  ]);
  expect(ending.gaps).toEqual([[2, "V2", 30]]);

  const later = slow([
    clip("bed", 1, 0, 90, { kind: "audio", src: "bed.m4a" }),
    clip("bed-later", 1, 90, 30, {
      kind: "audio",
      src: "bed.m4a",
      mediaStart: 3,
    }),
  ]);
  expect(later.track(1)).toEqual([
    [0, 90],
    [120, 30],
  ]);
  expect(later.gaps).toEqual([
    [1, "A1", 30],
    [2, "V2", 30],
  ]);
});

/** The volume lane's gain at a clip-local frame, to four places. */
const volumeAt = (clip: Clip, frame: number) =>
  Number(
    sampleAutomationLane(
      parseAutomation(clip.automation!).lanes.find(
        ({ target }) => target === "volume",
      )!,
      frame / 30,
    ).toFixed(4),
  );

/** Slowing "edit" puts 30 frames back at frame 60, on tracks below it too. */
const slowed = (clips: Clip[]) =>
  run(
    timeline([
      clip("edit", 0, 30, 30, { sourceDuration: 60 }),
      clip("next", 0, 60, 30),
      ...clips,
    ]),
    { type: "setSpeed", clipId: "edit", speed: 0.5 },
  );

test("time put back inside a Hold keeps the picture and the sound still until the next keyframe", () => {
  const result = slowed([
    clip("overlay", 1, 20, 60, {
      src: "overlay.mp4",
      sourceDuration: 60,
      keyframes: {
        opacity: [
          { frame: 10, value: 0.2, ease: "hold" },
          { frame: 55, value: 1, ease: "linear" },
        ],
      },
    }),
    clip("bed", 2, 20, 60, {
      kind: "audio",
      src: "bed.m4a",
      sourceDuration: 60,
      automation: JSON.stringify({
        version: 1,
        lanes: [
          {
            target: "volume",
            points: [
              { t: 1 / 3, v: 0.2, ease: "hold" },
              { t: 55 / 30, v: 1 },
            ],
          },
        ],
      }),
    }),
  ]);
  const overlay = result.clips.find((item) => item.id === "overlay")!;
  expect(overlay.duration).toBe(90);
  expect(
    [20, 45, 70, 80, 84, 85].map((frame) => valueAt(overlay, "opacity", frame)),
  ).toEqual([0.2, 0.2, 0.2, 0.2, 0.2, 1]);
  const bed = result.clips.find((item) => item.id === "bed")!;
  expect([20, 45, 70, 80, 84, 85].map((frame) => volumeAt(bed, frame))).toEqual(
    [0.2, 0.2, 0.2, 0.2, 0.2, 1],
  );
});

test("pieces that meet again across a Hold with time to spare keep it until the next keyframe", () => {
  // The cut took 20 frames out, and 30 go back in.
  const result = slowed([
    clip("left", 1, 0, 60, {
      src: "overlay.mp4",
      sourceDuration: 60,
      keyframes: {
        opacity: [
          { frame: 10, value: 0.2, ease: "hold" },
          { frame: 90, value: 1, ease: "linear" },
        ],
      },
    }),
    clip("right", 1, 60, 60, {
      src: "overlay.mp4",
      sourceDuration: 60,
      mediaStart: 80 / 30,
      keyframes: {
        opacity: [
          { frame: -70, value: 0.2, ease: "hold" },
          { frame: 10, value: 1, ease: "linear" },
        ],
      },
    }),
  ]);
  const [joined, ...rest] = result.clips.filter((item) => item.track === 1);
  expect(rest).toEqual([]);
  expect(
    [10, 59, 80, 90, 99, 100].map((frame) =>
      valueAt(joined!, "opacity", frame),
    ),
  ).toEqual([0.2, 0.2, 0.2, 0.2, 0.2, 1]);
});

test("a piece without keyframes or volume points still shows and sounds once it rejoins one that fades in", () => {
  const result = slowed([
    clip("picture", 1, 0, 60, { src: "overlay.mp4", sourceDuration: 60 }),
    clip("picture-later", 1, 60, 60, {
      src: "overlay.mp4",
      sourceDuration: 60,
      mediaStart: 3,
      keyframes: {
        opacity: [
          { frame: 0, value: 0, ease: "linear" },
          { frame: 20, value: 1, ease: "linear" },
        ],
      },
    }),
    clip("bed", 2, 0, 60, {
      kind: "audio",
      src: "bed.m4a",
      sourceDuration: 60,
    }),
    clip("bed-later", 2, 60, 60, {
      kind: "audio",
      src: "bed.m4a",
      sourceDuration: 60,
      mediaStart: 3,
      automation: withVolumePoints(
        null,
        [
          { frame: 0, gain: 0 },
          { frame: 20, gain: 1 },
        ],
        { num: 30, den: 1 },
      ),
    }),
  ]);
  expect(positions(result)).toMatchObject({
    picture: [1, 0, 150],
    bed: [2, 0, 150],
  });
  const at = [0, 59, 89, 90, 100, 110, 140];
  const picture = result.clips.find((item) => item.id === "picture")!;
  expect(at.map((frame) => valueAt(picture, "opacity", frame))).toEqual([
    1, 1, 1, 0, 0.5, 1, 1,
  ]);
  const bed = result.clips.find((item) => item.id === "bed")!;
  expect(at.map((frame) => volumeAt(bed, frame))).toEqual([
    1, 1, 1, 0, 0.5, 1, 1,
  ]);
});

test("a piece that rejoins one that fades out shows and sounds as it did, with or without a fade of its own", () => {
  const fadeOut = (from: number, to: number) => ({
    keyframes: {
      opacity: [
        { frame: from, value: 1, ease: "linear" as const },
        { frame: to, value: 0, ease: "linear" as const },
      ],
    },
  });
  const volumeOut = (from: number, to: number) => ({
    automation: withVolumePoints(
      null,
      [
        { frame: from, gain: 1 },
        { frame: to, gain: 0 },
      ],
      { num: 30, den: 1 },
    ),
  });
  // The pieces play the same source on from frame 60, so they meet again at frame 90.
  const pieces = (track: number, id: string, first: object, second: object) => [
    clip(id, track, 0, 60, {
      src: `${id}.mp4`,
      sourceDuration: 60,
      ...first,
    }),
    clip(`${id}-later`, track, 60, 60, {
      src: `${id}.mp4`,
      sourceDuration: 60,
      mediaStart: 3,
      ...second,
    }),
  ];
  const sound = { kind: "audio" as const };
  const result = slowed([
    ...pieces(1, "picture", fadeOut(20, 40), {}),
    ...pieces(2, "both", fadeOut(20, 40), fadeOut(20, 40)),
    ...pieces(3, "bed", { ...sound, ...volumeOut(20, 40) }, sound),
    ...pieces(
      4,
      "beds",
      { ...sound, ...volumeOut(20, 40) },
      { ...sound, ...volumeOut(20, 40) },
    ),
  ]);
  const joined = (id: string) => {
    const [item, ...rest] = result.clips.filter(
      (item) => item.src === `${id}.mp4`,
    );
    expect(rest).toEqual([]);
    expect(item!.duration).toBe(150);
    return item!;
  };
  const at = [0, 30, 40, 89, 90, 110, 120, 130, 149];
  const alone = [1, 0.5, 0, 0, 1, 1, 1, 1, 1];
  const faded = [1, 0.5, 0, 0, 1, 1, 0.5, 0, 0];
  const opacity = (id: string) =>
    at.map((frame) => valueAt(joined(id), "opacity", frame));
  const volume = (id: string) => at.map((frame) => volumeAt(joined(id), frame));
  expect(opacity("picture")).toEqual(alone);
  expect(opacity("both")).toEqual(faded);
  expect(volume("bed")).toEqual(alone);
  expect(volume("beds")).toEqual(faded);
});

test("a fade in that ends where the next piece starts still finishes once they rejoin", () => {
  const result = slowed([
    clip("picture", 1, 0, 60, {
      src: "overlay.mp4",
      sourceDuration: 60,
      keyframes: {
        opacity: [
          { frame: 70, value: 0, ease: "linear" },
          { frame: 90, value: 1, ease: "linear" },
        ],
      },
    }),
    clip("picture-later", 1, 60, 60, {
      src: "overlay.mp4",
      sourceDuration: 60,
      mediaStart: 3,
    }),
  ]);
  const picture = result.clips.find((item) => item.id === "picture")!;
  expect(picture.keyframes).toEqual({
    opacity: [
      { frame: 70, value: 0, ease: "linear" },
      { frame: 90, value: 1, ease: "linear" },
    ],
  });
});

test("a razored ramp comes back whole when a piece's speed goes there and back before they rejoin", () => {
  const rejoined = (at: number, last: number) => {
    const cut = run(
      timeline([
        clip("edit", 0, 0, 90),
        clip("next", 0, 200, 60),
        clip("picture", 1, 0, 240, {
          src: "overlay.mp4",
          sourceDuration: 60,
          keyframes: {
            opacity: [
              { frame: 10, value: 0, ease: "ease-in-out" },
              { frame: last, value: 1, ease: "linear" },
            ],
          },
        }),
      ]),
      { type: "split", at, clipIds: ["picture"] },
    );
    const later = cut.clips.find((item) => item.track === 1 && item.start)!.id;
    const [picture, ...rest] = run(
      cut,
      { type: "setSpeed", clipId: later, speed: 2 },
      { type: "setSpeed", clipId: later, speed: 1 },
      { type: "setSpeed", clipId: "edit", speed: 2 },
      { type: "setSpeed", clipId: "edit", speed: 1 },
    ).clips.filter((item) => item.track === 1);
    expect(rest).toEqual([]);
    return picture!;
  };
  // Each keyframe moves to a whole frame at double speed, so the ramp ends a frame late.
  expect(rejoined(61, 120).keyframes).toEqual({
    opacity: [
      { frame: 10, value: 0, ease: "ease-in-out" },
      { frame: 121, value: 1, ease: "linear" },
    ],
  });
  // The pieces meet at frame 90, on the ramp's last keyframe.
  const ending = rejoined(77, 90);
  expect(
    [10, 50, 90, 150].map((frame) => valueAt(ending, "opacity", frame)),
  ).toEqual([0, 0.5, 1, 1]);
});

test("a piece whose effect setting has no points keeps the setting once it rejoins one that has", () => {
  const sound = {
    kind: "audio" as const,
    src: "bed.m4a",
    sourceDuration: 60,
    fx: [
      {
        id: "n1",
        type: "lowshelf" as const,
        enabled: true,
        label: null,
        preset: null,
        params: { frequency: 120, gain: 6 },
      },
    ],
  };
  const sweep = {
    automation: JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "fx.n1.gain",
          points: [
            { t: 0.5, v: -12 },
            { t: 1, v: -6 },
          ],
        },
      ],
    }),
  };
  const levels = (first: object, second: object) => {
    const [bed, ...rest] = slowed([
      clip("bed", 1, 0, 60, { ...sound, ...first }),
      clip("bed-later", 1, 60, 60, { ...sound, mediaStart: 3, ...second }),
    ]).clips.filter((item) => item.track === 1);
    expect(rest).toEqual([]);
    const [lane] = parseAutomation(bed!.automation!).lanes;
    return [0, 30, 89, 90, 120, 149].map((frame) =>
      Number(sampleAutomationLane(lane!, frame / 30).toFixed(4)),
    );
  };
  expect(levels({}, sweep)).toEqual([6, 6, 6, -12, -6, -6]);
  expect(levels(sweep, {})).toEqual([-12, -6, -6, 6, 6, 6]);
});

test("speeding a clip up and slowing it back down restores every other track, rejoining its bed and linked B-roll", () => {
  const state = timeline([
    clip("shot", 0, 60, 60, { sourceDuration: 60 }),
    clip("later", 0, 120, 60),
    clip("bed", 1, 0, 180, {
      kind: "audio",
      src: "bed.m4a",
      sourceDuration: 60,
    }),
    clip("title", 2, 80, 60, {
      kind: "element",
      src: null,
      mediaStart: null,
      text: "Title",
    }),
    clip("broll", 3, 150, 20, { src: "broll.mp4", link: "b" }),
    clip("broll-sound", 4, 150, 20, {
      kind: "audio",
      src: "broll.mp4",
      link: "b",
    }),
    clip("span", 5, 80, 60, {
      src: "span.mp4",
      link: "s",
      sourceDuration: 60,
    }),
    clip("span-sound", 6, 80, 60, {
      kind: "audio",
      src: "span.mp4",
      link: "s",
      sourceDuration: 60,
    }),
  ]);
  const faster = run(state, { type: "setSpeed", clipId: "shot", speed: 2 });
  expect(
    faster.clips.filter((item) => item.track === 1).map((item) => item.id),
  ).toHaveLength(2);
  const others = (result: Timeline) =>
    result.clips.filter((item) => item.track > 0);
  expect(
    others(run(faster, { type: "setSpeed", clipId: "shot", speed: 1 })),
  ).toEqual(others(state));
  expect(
    positions(run(state, { type: "setSpeed", clipId: "shot", speed: 0.5 })),
  ).toMatchObject({
    shot: [0, 60, 120],
    later: [0, 180, 60],
    bed: [1, 0, 240],
    title: [2, 80, 120],
    span: [5, 80, 120],
    "span-sound": [6, 80, 120],
    broll: [3, 210, 20],
    "broll-sound": [4, 210, 20],
  });
});

test("a slower speed preserves #745 safety invariants: cuts ramps, keeps dissolves, refuses restricted cuts, leaves offline beds unextended", () => {
  const ramp = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 0.5 },
          { t: 2, v: 2 },
        ],
      },
    ],
  });
  const dissolve = {
    kind: "dissolve",
    duration: 10,
    alignment: "center",
  } as const;
  const cuts: [number, string, number][] = [];
  const result = applyAll(
    timeline([
      clip("edit", 0, 0, 100, { sourceDuration: 60 }),
      clip("ramped", 1, 0, 120, { src: "ramp.mp4", automation: ramp }),
      clip("a", 2, 0, 120, {
        src: "a.mp4",
        sourceDuration: 4.5,
        transitionOut: dissolve,
      }),
      clip("b", 2, 120, 60, {
        src: "b.mp4",
        mediaStart: 2,
        sourceDuration: 20,
        transitionIn: dissolve,
      }),
      clip("bed", 3, 0, 120, { kind: "audio", src: "missing.m4a" }),
    ]),
    [CommandSchema.parse({ type: "setSpeed", clipId: "edit", speed: 0.5 })],
    {
      newId: countingIds,
      onRippleCut: (track, name, framesRemoved) =>
        cuts.push([track, name, framesRemoved]),
    },
  );
  const track = (index: number) =>
    result.clips
      .filter((item) => item.track === index)
      .map((item) => [item.start, item.duration])
      .toSorted((a, b) => a[0]! - b[0]!);
  expect(track(1)).toEqual([
    [0, 100],
    [200, 20],
  ]);
  expect(track(2)).toEqual([
    [0, 100],
    [200, 20],
    [220, 60],
  ]);
  expect(track(3)).toEqual([[0, 120]]);
  const piece = result.clips.find(
    (item) => item.track === 2 && item.start === 200,
  )!;
  expect(piece.transitionOut).toEqual(dissolve);
  expect(result.clips.find((item) => item.id === "b")?.transitionIn).toEqual(
    dissolve,
  );
  expect(cuts).toEqual([
    [1, "V2", 0],
    [2, "V3", 0],
  ]);

  // A held-back clip that cannot be copied still refuses when a copy is required.
  expect(() =>
    run(
      timeline([
        clip("edit", 0, 0, 100, { sourceDuration: 60 }),
        clip("ramped", 1, 0, 120, {
          src: "ramp.mp4",
          label: "Ramped shot",
          automation: ramp,
          sourceRestrictions: { split: "Animated by id." },
        }),
      ]),
      { type: "setSpeed", clipId: "edit", speed: 0.5 },
    ),
  ).toThrow(
    "Ramped shot on V2 can't be cut here. Animated by id. Turn off sync lock on V2 to ripple without it.",
  );
});

test("a slower speed keeps linked clips in step across L-cuts, unlinked targets, mismatched lengths, and odd frame rates", () => {
  const media = { sourceDuration: 60 };
  const sound = { ...media, kind: "audio" as const };
  // Slowing a linked L-cut clears both tails, keeps the following linked pair in sync, and plays the bed on.
  const lcut = run(
    timeline([
      clip("v1", 0, 10, 85, { ...media, mediaStart: 10 / 30, link: "L1" }),
      clip("v2", 0, 95, 60, { ...media, mediaStart: 5, link: "L2" }),
      clip("a1", 1, 0, 105, { ...sound, link: "L1" }),
      clip("a2", 1, 105, 60, { ...sound, mediaStart: 5, link: "L2" }),
      clip("bed", 2, 0, 160, { ...sound, src: "bed.m4a" }),
    ]),
    { type: "setSpeed", clipId: "v1", speed: 0.5 },
  );
  expect(positions(lcut)).toEqual({
    v1: [0, 20, 170],
    v2: [0, 200, 60],
    a1: [1, 0, 210],
    a2: [1, 210, 60],
    bed: [2, 0, 265],
  });

  // Slowing one clip of a linked pair (linked: false) keeps its partner fixed without rejoining, while the bed plays on.
  const unlinked = run(
    timeline([
      clip("e1", 0, 0, 100, { ...media, link: "L1" }),
      clip("e2", 0, 100, 100, { ...media, mediaStart: 5, link: "L2" }),
      clip("a1", 1, 0, 100, { ...sound, link: "L1" }),
      clip("a2", 1, 100, 100, { ...sound, mediaStart: 5, link: "L2" }),
      clip("bed", 2, 0, 180, { ...sound, src: "bed.m4a" }),
    ]),
    { type: "setSpeed", clipId: "e1", speed: 0.5, linked: false },
  );
  expect(positions(unlinked)).toEqual({
    e1: [0, 0, 200],
    e2: [0, 200, 100],
    a1: [1, 0, 100],
    a2: [1, 200, 100],
    bed: [2, 0, 280],
  });
  expect(unlinked.clips.find((item) => item.id === "a2")?.link).toBe("L2");

  // Linked B-roll whose sound ends at the clip's out cuts both tracks together at every frame rate.
  for (const fps of [
    { num: 24, den: 1 },
    { num: 25, den: 1 },
    { num: 30000, den: 1001 },
    { num: 30, den: 1 },
    { num: 60, den: 1 },
  ])
    for (const rate of [0.75, 0.5, 0.35]) {
      const state = normalizeTimeline({
        ...timeline([
          clip("head", 0, 0, 80, { sourceDuration: 600 }),
          clip("bv", 1, 0, 160, {
            src: "broll.mp4",
            sourceDuration: 600,
            link: "b",
          }),
          clip("ba", 2, 0, 160, {
            kind: "audio",
            src: "broll.wav",
            sourceDuration: (160 * fps.den) / fps.num,
            link: "b",
          }),
        ]),
        fps,
      });
      const result = run(state, {
        type: "setSpeed",
        clipId: "head",
        speed: rate,
      });
      const spans = (track: number) =>
        result.clips
          .filter((item) => item.track === track)
          .map((item) => [item.start, item.duration])
          .toSorted((a, b) => a[0]! - b[0]!);
      expect(spans(2)).toEqual(spans(1));
    }
});

test("lengthening ripples keep pieces with different alternate versions separate, and still rejoin split takes", () => {
  const sameMedia = { src: "a.mp4", sourceDuration: 10 };
  const state = timeline([
    clip("head", 0, 0, 30, { sourceDuration: 10 }),
    clip("left", 1, 0, 30, {
      ...sameMedia,
      mediaStart: 0,
      versionIndex: 0,
      versions: [
        { name: "Main", src: "a.mp4", sourceIn: 0, sourceFps: 30 },
        { name: "Alt A", src: "alt-a.mp4", sourceIn: 0, sourceFps: 30 },
      ],
    }),
    clip("right", 1, 30, 30, {
      ...sameMedia,
      mediaStart: 2,
      versionIndex: 0,
      versions: [
        { name: "Main", src: "a.mp4", sourceIn: 60, sourceFps: 30 },
        { name: "Alt B", src: "alt-b.mp4", sourceIn: 0, sourceFps: 30 },
      ],
    }),
  ]);
  for (const command of [
    { type: "setSpeed", clipId: "head", speed: 0.5 },
    { type: "trim", clipId: "head", edge: "end", to: 60, ripple: true },
  ] satisfies CommandInput[]) {
    const result = run(state, command);
    expect(positions(result)).toEqual({
      head: [0, 0, 60],
      left: [1, 0, 30],
      right: [1, 60, 30],
    });
    expect(
      result.clips.find((item) => item.id === "right")?.versions,
    ).toMatchObject(state.clips[2]!.versions!);
  }

  // Linked pair where only the picture's pieces differ in inactive versions: neither track rejoins.
  const linkedMismatch = run(
    timeline([
      clip("head", 0, 0, 30, { sourceDuration: 10 }),
      clip("vL", 1, 0, 30, {
        ...sameMedia,
        mediaStart: 0,
        link: "p1",
        versionIndex: 0,
        versions: [
          { name: "Main", src: "a.mp4", sourceIn: 0, sourceFps: 30 },
          { name: "Alt A", src: "alt-a.mp4", sourceIn: 0, sourceFps: 30 },
        ],
      }),
      clip("vR", 1, 30, 30, {
        ...sameMedia,
        mediaStart: 2,
        link: "p2",
        versionIndex: 0,
        versions: [
          { name: "Main", src: "a.mp4", sourceIn: 60, sourceFps: 30 },
          { name: "Alt B", src: "alt-b.mp4", sourceIn: 0, sourceFps: 30 },
        ],
      }),
      clip("aL", 2, 0, 30, {
        ...sameMedia,
        kind: "audio",
        mediaStart: 0,
        link: "p1",
      }),
      clip("aR", 2, 30, 30, {
        ...sameMedia,
        kind: "audio",
        mediaStart: 2,
        link: "p2",
      }),
    ]),
    { type: "setSpeed", clipId: "head", speed: 0.5 },
  );
  expect(positions(linkedMismatch)).toEqual({
    head: [0, 0, 60],
    vL: [1, 0, 30],
    vR: [1, 60, 30],
    aL: [2, 0, 30],
    aR: [2, 60, 30],
  });

  // Positive case: a versioned clip split by speeding up rejoins cleanly when slowed back down.
  const splitAndBack = timeline([
    clip("head", 0, 0, 60, { sourceDuration: 10 }),
    clip("bed", 1, 0, 120, {
      ...sameMedia,
      mediaStart: 0,
      versionIndex: 0,
      versions: [
        { name: "Main", src: "a.mp4", sourceIn: 0, sourceFps: 30 },
        { name: "Alt A", src: "alt-a.mp4", sourceIn: 15, sourceFps: 30 },
      ],
    }),
  ]);
  const faster = run(splitAndBack, {
    type: "setSpeed",
    clipId: "head",
    speed: 2,
  });
  expect(faster.clips.filter((item) => item.track === 1)).toHaveLength(2);
  const restored = run(faster, { type: "setSpeed", clipId: "head", speed: 1 });
  expect(restored.clips.filter((item) => item.track === 1)).toMatchObject(
    splitAndBack.clips.filter((item) => item.track === 1),
  );
});

test("an unlinked ripple trim over an L-cut cuts the sound tail at the edit and moves it with what follows", () => {
  const result = run(
    timeline([
      clip("v1", 0, 0, 100, { link: "one" }),
      clip("v2", 0, 100, 100, { mediaStart: 100 / 30, link: "two" }),
      clip("a1", 1, 0, 120, { kind: "audio", link: "one" }),
      clip("a2", 1, 120, 80, {
        kind: "audio",
        mediaStart: 120 / 30,
        link: "two",
      }),
    ]),
    {
      type: "trim",
      clipId: "v1",
      edge: "end",
      to: 101,
      ripple: true,
      linked: false,
    },
  );
  expect(positions(result)).toEqual({
    v1: [0, 0, 101],
    v2: [0, 101, 100],
    a1: [1, 0, 100],
    "a1-2": [1, 101, 20],
    a2: [1, 121, 80],
  });
});

test("ripple delete removes the union of selected linked spans without a smallest-gap holdback", () => {
  const interview = timeline([
    clip("s1", 0, 0, 100, { link: "l1" }),
    clip("s1-sound", 1, 0, 90, { kind: "audio", link: "l1" }),
    clip("s2", 0, 100, 100, { link: "l2" }),
    clip("s2-sound", 1, 90, 110, { kind: "audio", link: "l2" }),
    clip("broll", 0, 200, 50),
    clip("title", 2, 150, 30, { kind: "element", mediaStart: null }),
  ]);
  expect(
    positions(
      run(interview, { type: "remove", clipIds: ["s1"], ripple: true }),
    ),
  ).toEqual({
    s2: [0, 0, 100],
    "s2-sound": [1, 0, 100],
    broll: [0, 100, 50],
    title: [2, 50, 30],
  });
  const take = timeline([
    clip("take", 0, 0, 200, { link: "l1" }),
    clip("take-sound", 1, 0, 200, { kind: "audio", link: "l1" }),
  ]);
  expect(
    positions(
      run(
        take,
        { type: "split", at: 100 },
        { type: "remove", clipIds: ["take"], ripple: true },
      ),
    ),
  ).toEqual({ "take-2": [0, 0, 100], "take-sound-2": [1, 0, 100] });
});

test("deleting a J-cut pair trims the preceding picture inside the selected union", () => {
  const state = timeline([
    clip("previous", 0, 0, 100, { link: "previous-av", mediaStart: 2 }),
    clip("previous-sound", 1, 0, 90, {
      kind: "audio",
      link: "previous-av",
      mediaStart: 2,
    }),
    clip("shot", 0, 100, 100, { link: "av", mediaStart: 10 }),
    clip("head", 1, 90, 110, {
      kind: "audio",
      link: "av",
      mediaStart: 9.666667,
    }),
  ]);
  const result = run(state, {
    type: "remove",
    clipIds: ["shot"],
    ripple: true,
  });
  expect(positions(result)).toEqual({
    previous: [0, 0, 90],
    "previous-sound": [1, 0, 90],
  });
  expect(result.clips.map((item) => [item.link, item.mediaStart])).toEqual([
    ["previous-av", 2],
    ["previous-av", 2],
  ]);
});

test("separate ripple deletions preserve the unselected interval between them", () => {
  const state = timeline([
    clip("first", 0, 30, 30),
    clip("second", 0, 90, 30),
    clip("bed", 1, 0, 150, { kind: "audio" }),
  ]);
  const result = run(state, {
    type: "remove",
    clipIds: ["first", "second"],
    ripple: true,
  });
  expect(
    result.clips.map((item) => [item.start, item.duration, item.mediaStart]),
  ).toEqual([
    [0, 30, 0],
    [30, 30, 2],
    [60, 30, 4],
  ]);
});

test("range trims unlink survivors when their only overlap was removed", () => {
  const state = timeline([
    clip("v", 0, 0, 40, { link: "av" }),
    clip("a", 1, 30, 40, { kind: "audio", link: "av", mediaStart: 1 }),
    clip("edit", 2, 30, 30),
  ]);
  const result = run(state, {
    type: "remove",
    clipIds: ["edit"],
    ripple: true,
  });
  expect(
    result.clips.map((item) => [
      item.id,
      item.start,
      item.duration,
      item.link,
      item.mediaStart,
    ]),
  ).toEqual([
    ["v", 0, 30, null, 0],
    ["a", 30, 10, null, 2],
  ]);
  expect(positions(run(result, { type: "remove", clipIds: ["v"] }))).toEqual({
    a: [1, 30, 10],
  });
});

test("linked interval sweep lifts only surviving overlapping partners after Q, W, and delete", () => {
  const intervals: [number, number][] = [];
  for (let start = 0; start < 100; start += 10)
    for (let end = start + 10; end <= 100; end += 10)
      intervals.push([start, end]);
  const edits: [Clip, CommandInput][] = [
    [
      clip("edit", 2, 30, 60),
      { type: "trim", clipId: "edit", edge: "start", to: 60, ripple: true },
    ],
    [
      clip("edit", 2, 0, 60),
      { type: "trim", clipId: "edit", edge: "end", to: 30, ripple: true },
    ],
    [
      clip("edit", 2, 30, 30),
      { type: "remove", clipIds: ["edit"], ripple: true },
    ],
  ];
  let cases = 0;
  for (const [vStart, vEnd] of intervals)
    for (const [aStart, aEnd] of intervals) {
      if (Math.max(vStart, aStart) >= Math.min(vEnd, aEnd)) continue;
      for (const [target, command] of edits) {
        const state = timeline([
          clip("v", 0, vStart, vEnd - vStart, { link: "av" }),
          clip("a", 1, aStart, aEnd - aStart, { kind: "audio", link: "av" }),
          target,
        ]);
        // Each edit removes [30, 60), and refuses to take the pair's clips off whole.
        if (
          [
            [vStart, vEnd],
            [aStart, aEnd],
          ].some(([start, end]) => start >= 30 && end <= 60)
        ) {
          expect(() => run(state, command)).toThrow("Would also remove");
          cases++;
          continue;
        }
        const result = run(state, command);
        const survivors = result.clips.filter((item) => item.track !== 2);
        for (const item of survivors) {
          const partners = survivors.filter(
            (other) =>
              other !== item &&
              Math.max(item.start, other.start) <
                Math.min(
                  item.start + item.duration,
                  other.start + other.duration,
                ),
          );
          expect(item.link === null).toBe(partners.length === 0);
          const lifted = run(result, { type: "remove", clipIds: [item.id] });
          expect(lifted.clips.map((other) => other.id).toSorted()).toEqual(
            result.clips
              .filter((other) => other !== item && !partners.includes(other))
              .map((other) => other.id)
              .toSorted(),
          );
        }
        cases++;
      }
    }
  expect(cases).toBe(6_105);
});

test("cuts keep a piece linked while it still overlaps its partner", () => {
  const lead = timeline([
    clip("s2", 0, 100, 100, { link: "l2" }),
    clip("s2-sound", 1, 90, 110, { kind: "audio", link: "l2" }),
  ]);
  const inserted = run(lead, {
    type: "insert",
    mode: "insert",
    track: 1,
    at: 95,
    clip: { kind: "audio", src: "sting.wav", duration: 10 },
  });
  expect(
    inserted.clips.map((item) => [
      item.id,
      item.start,
      item.duration,
      item.link,
    ]),
  ).toEqual([
    ["s2", 110, 100, "l2"],
    ["s2-sound", 90, 5, null],
    ["sting", 95, 10, null],
    ["s2-sound-2", 105, 105, "l2"],
  ]);
  const covered = run(lead, {
    type: "insert",
    mode: "overwrite",
    track: 0,
    at: 120,
    clip: { kind: "video", src: "broll.mp4", duration: 20, muted: true },
  });
  expect(covered.clips.map((item) => [item.id, item.link])).toEqual([
    ["s2", "l2"],
    ["broll", null],
    ["s2-2", "l2"],
    ["s2-sound", "l2"],
  ]);
});

test("a linked group that cannot move together is refused by name", () => {
  // Pushing B pulls its sound on a deselected track into the outro there.
  const blocked = timeline(
    [
      clip("a", 0, 0, 100),
      clip("b", 0, 100, 100, { link: "lb" }),
      clip("b-sound", 1, 50, 150, { kind: "audio", link: "lb" }),
      clip("outro", 1, 200, 30, { kind: "audio" }),
    ],
    [{ index: 1, kind: "audio", syncLock: false }],
  );
  const error = (() => {
    try {
      run(blocked, {
        type: "insert",
        mode: "insert",
        track: 0,
        at: 100,
        clip: { kind: "video", src: "x.mp4", duration: 10 },
      });
    } catch (caught) {
      return caught;
    }
  })();
  expect(error).toBeInstanceOf(TimelineError);
  expect(error).toMatchObject({ code: "unsupported" });
  expect(String(error)).toContain("b-sound");
});

test("razor cuts auto-select tracks and linked partners, which stay linked", () => {
  const linked = timeline(
    [
      clip("video", 0, 0, 90, { link: "lk-1", mediaStart: 2 }),
      clip("title", 1, 0, 90, { kind: "element", mediaStart: null, src: null }),
      clip("voice", 3, 0, 90, { kind: "audio", link: "lk-1", mediaStart: 2 }),
    ],
    [
      { index: 1, autoSelect: false },
      { index: 3, kind: "audio", autoSelect: false },
    ],
  );
  const cut = run(linked, { type: "split", at: 30 });
  expect(positions(cut)).toEqual({
    video: [0, 0, 30],
    "video-2": [0, 30, 60],
    title: [1, 0, 90],
    voice: [3, 0, 30],
    "voice-2": [3, 30, 60],
  });
  const right = cut.clips.filter((item) => item.id.endsWith("-2"));
  expect(right.map((item) => [item.link, item.mediaStart])).toEqual([
    ["lk-2", 3],
    ["lk-2", 3],
  ]);
  const moved = run(cut, { type: "move", clipIds: ["video-2"], by: 30 });
  expect(positions(moved)["voice-2"]).toEqual([3, 60, 60]);
  const trimmed = run(cut, {
    type: "trim",
    clipId: "voice",
    edge: "end",
    to: 20,
  });
  expect([positions(trimmed).video, positions(trimmed).voice]).toEqual([
    [0, 0, 20],
    [3, 0, 20],
  ]);
});

test("insert edits place, overwrite, or push the timeline", () => {
  const media = {
    type: "insert",
    track: 0,
    at: 15,
    clip: { kind: "video", src: "media/B Roll.mp4", duration: 10, muted: true },
  } as const;
  expect(failure(() => run(edit, media))).toBe("overlap");
  expect(positions(run(edit, { ...media, mode: "overwrite" }))).toMatchObject({
    a: [0, 0, 15],
    "b-roll": [0, 15, 10],
    "a-2": [0, 25, 5],
    b: [0, 30, 30],
  });
  const interview = timeline([
    clip("talk", 0, 0, 60, { link: "lk-1" }),
    clip("dialogue", 1, 0, 60, { kind: "audio", link: "lk-1" }),
  ]);
  expect(positions(run(interview, { ...media, mode: "overwrite" }))).toEqual({
    talk: [0, 0, 15],
    "b-roll": [0, 15, 10],
    "talk-2": [0, 25, 35],
    dialogue: [1, 0, 60],
  });
  expect(positions(run(edit, { ...media, mode: "insert" }))).toEqual({
    a: [0, 0, 15],
    "b-roll": [0, 15, 10],
    "a-2": [0, 25, 15],
    b: [0, 40, 30],
    c: [0, 70, 30],
    music: [2, 0, 15],
    "music-2": [2, 25, 15],
    sting: [2, 70, 30],
  });
});

test("commands that cannot apply exactly fail with typed errors", () => {
  expect(
    failure(() =>
      run(edit, { type: "move", clipIds: ["a"], by: 10, mode: "place" }),
    ),
  ).toBe("overlap");
  expect(
    failure(() =>
      run(edit, { type: "trim", clipId: "b", edge: "start", to: 0 }),
    ),
  ).toBe("out_of_bounds");
  expect(
    failure(() => run(edit, { type: "split", at: 30, clipIds: ["b"] })),
  ).toBe("out_of_bounds");
  expect(failure(() => run(edit, { type: "setRange", in: 60, out: 30 }))).toBe(
    "out_of_bounds",
  );
  expect(
    failure(() => run(edit, { type: "remove", clipIds: ["missing"] })),
  ).toBe("not_found");
  const source = timeline([
    clip("talk", 0, 0, 90, { mediaStart: 0.5, sourceDuration: 4 }),
  ]);
  const extend = (to: number) =>
    run(source, { type: "trim", clipId: "talk", edge: "end", to });
  expect(positions(extend(105)).talk).toEqual([0, 0, 105]);
  expect(failure(() => extend(106))).toBe("out_of_bounds");
  const tooLong = () =>
    applyAll(
      timeline([]),
      [
        CommandSchema.parse({
          type: "insert",
          track: 0,
          at: 0,
          clip: { kind: "video", src: "short.mp4", duration: 91 },
        }),
      ],
      { mediaLengths: new Map([["short.mp4", 3]]) },
    );
  expect(failure(tooLong)).toBe("out_of_bounds");
  const batch = () =>
    run(
      edit,
      { type: "remove", clipIds: ["a"] },
      { type: "move", clipIds: ["b"], by: -40 },
    );
  expect(batch).toThrow("Command 2 (move)");
  expect(edit.clips).toHaveLength(5);
});

test("moves overwrite partial and full clips without rippling or changing the moved source", () => {
  const state = timeline([
    clip("moving", 0, 0, 60, { mediaStart: 2, playbackRate: 2 }),
    clip("head", 0, 90, 30),
    clip("covered", 0, 120, 20),
    clip("tail", 0, 140, 60, { mediaStart: 3, playbackRate: 2 }),
    clip("later", 0, 210, 30),
  ]);
  const result = run(state, { type: "move", clipIds: ["moving"], by: 100 });
  expect(positions(result)).toEqual({
    moving: [0, 100, 60],
    head: [0, 90, 10],
    tail: [0, 160, 40],
    later: [0, 210, 30],
  });
  expect(result.clips.find((item) => item.id === "tail")?.mediaStart).toBe(
    4.333333,
  );
  expect(result.clips.find((item) => item.id === "moving")).toMatchObject({
    mediaStart: 2,
    playbackRate: 2,
    duration: 60,
  });
  expect(state.clips).toHaveLength(5);
});

test("an overwrite move splits a spanning clip with a fresh stable id", () => {
  const state = timeline([
    clip("moving", 0, 0, 30),
    clip("under", 0, 60, 120, { mediaStart: 1, playbackRate: 2 }),
  ]);
  const input = {
    type: "move",
    clipIds: ["moving"],
    by: 90,
    ids: { under: ["under-tail"] },
  } satisfies CommandInput;
  const command = CommandSchema.parse(input);
  const origins = new Map<string, ClipOrigin>();
  const result = applyAll(state, [command], {
    onCreate: (id, origin) => origins.set(id, origin),
  });
  expect(positions(result)).toEqual({
    moving: [0, 90, 30],
    under: [0, 60, 30],
    "under-tail": [0, 120, 60],
  });
  expect(
    result.clips.find((item) => item.id === "under-tail")?.mediaStart,
  ).toBe(5);
  expect(origins.get("under-tail")).toEqual({ copyOf: "under" });
  expect(
    failure(() =>
      applyAll(state, [command], { retired: new Set(["under-tail"]) }),
    ),
  ).toBe("duplicate_id");
  expect(
    failure(() => run(state, { ...input, ids: { under: ["moving"] } })),
  ).toBe("duplicate_id");
});

test("linked moves overwrite each partner's own range, including on a deselected track", () => {
  const state = timeline(
    [
      clip("picture", 0, 0, 30, { link: "pair" }),
      clip("sound", 2, 0, 45, { kind: "audio", link: "pair" }),
      clip("under", 1, 60, 120),
      clip("bed", 2, 60, 120, { kind: "audio" }),
      clip("other", 0, 90, 30),
    ],
    [{ index: 2, kind: "audio", autoSelect: false }],
  );
  const command = {
    type: "move",
    clipIds: ["picture"],
    by: 90,
    trackBy: 1,
  } satisfies CommandInput;
  expect(positions(run(state, command))).toEqual({
    picture: [1, 90, 30],
    sound: [2, 90, 45],
    other: [0, 90, 30],
    under: [1, 60, 30],
    "under-2": [1, 120, 60],
    bed: [2, 60, 30],
    "bed-2": [2, 135, 45],
  });
  const alone = run(state, { ...command, linked: false });
  expect(alone.clips.find((item) => item.id === "sound")?.start).toBe(0);
  expect(alone.clips.find((item) => item.id === "bed")?.duration).toBe(120);
  for (const index of [0, 1, 2]) {
    const locked = {
      ...state,
      tracks: state.tracks.map((track) =>
        track.index === index ? { ...track, locked: true } : track,
      ),
    };
    expect(failure(() => run(locked, command))).toBe("locked");
  }
  // Moving only the picture vertically leaves its stationary partner's track alone,
  // including any authored overlaps on that locked track.
  const vertical = timeline(
    [
      clip("picture", 0, 0, 30, { link: "pair" }),
      clip("sound", 2, 0, 30, { kind: "audio", link: "pair" }),
      clip("bed", 2, 0, 120, { kind: "audio" }),
    ],
    [
      { index: 1, kind: "video" },
      { index: 2, kind: "audio", locked: true },
    ],
  );
  expect(positions(run(vertical, { ...command, by: 0 }))).toEqual({
    picture: [1, 0, 30],
    sound: [2, 0, 30],
    bed: [2, 0, 120],
  });
});

test("a moving selection never overwrites itself, including mixed kinds changing tracks", () => {
  const state = timeline([
    clip("a", 0, 0, 30),
    clip("b", 0, 30, 30),
    clip("sound", 2, 30, 30, { kind: "audio" }),
    clip("under", 1, 0, 150),
  ]);
  expect(
    positions(
      run(state, {
        type: "move",
        clipIds: ["a", "b", "sound"],
        by: 30,
        trackBy: 1,
        trackClipIds: ["a", "b"],
      }),
    ),
  ).toEqual({
    a: [1, 30, 30],
    b: [1, 60, 30],
    sound: [2, 60, 30],
    under: [1, 0, 30],
    "under-2": [1, 90, 60],
  });
  expect(
    positions(run(state, { type: "move", clipIds: ["a", "b"], by: 30 })),
  ).toMatchObject({
    a: [0, 30, 30],
    b: [0, 60, 30],
  });
  expect(
    failure(() =>
      run(state, { type: "move", clipIds: ["a"], by: 30, trackClipIds: ["b"] }),
    ),
  ).toBe("unsupported");
});

test("moving spaced clips onto linked footage preserves the gaps and the continuous audio", () => {
  const state = timeline([
    clip("a", 0, 0, 30),
    clip("b", 0, 60, 30),
    clip("under", 1, 0, 150, { link: "bed" }),
    clip("voice", 2, 0, 150, { kind: "audio", link: "bed" }),
  ]);
  const moved = run(state, {
    type: "move",
    clipIds: ["a", "b"],
    by: 30,
    trackBy: 1,
  });
  expect(positions(moved)).toEqual({
    a: [1, 30, 30],
    b: [1, 90, 30],
    under: [1, 0, 30],
    "under-3": [1, 60, 30],
    "under-2": [1, 120, 30],
    voice: [2, 0, 150],
  });
  expect(moved.clips.filter(({ link }) => link === "bed")).toHaveLength(4);
});

test("a batch never reuses an id, so every copy comes from original markup", () => {
  const origins = new Map<string, ClipOrigin>();
  const state = applyAll(
    timeline([clip("a", 0, 0, 240)]),
    [
      { type: "split", at: 60 },
      { type: "remove", clipIds: ["a"] },
      { type: "split", at: 120, clipIds: ["a-2"] },
      { type: "remove", clipIds: ["a-2"] },
      { type: "split", at: 180, clipIds: ["a-3"] },
    ].map((command) => CommandSchema.parse(command)),
    {
      onCreate: (id, origin) => origins.set(id, origin),
      newId: countingIds,
    },
  );
  expect(state.clips.map((item) => item.id)).toEqual(["a-3", "a-4"]);
  expect([...origins.values()]).toEqual([
    { copyOf: "a" },
    { copyOf: "a" },
    { copyOf: "a" },
  ]);
});

test("placing the first clip in an empty composition keeps its length", () => {
  const empty = timeline([]);
  expect(empty.duration).toBe(300);
  expect(
    run(empty, {
      type: "insert",
      track: 0,
      at: 0,
      clip: { kind: "video", src: "intro.mp4", duration: 30 },
    }).duration,
  ).toBe(300);
});

test("new clips fill the empty end of a video, and only room made for one lengthens it", () => {
  const insert = (at: number, mode: "place" | "overwrite" | "insert") => ({
    type: "insert" as const,
    mode,
    track: 0,
    at,
    clip: { kind: "video" as const, src: "shot.mp4", duration: 30 },
  });
  const open = timeline([clip("a", 0, 0, 30)]);
  expect(open.duration).toBe(300);
  for (const mode of ["place", "overwrite", "insert"] as const) {
    const two = run(open, insert(30, mode));
    expect(two.duration).toBe(300);
    expect(run(two, insert(60, mode)).duration).toBe(300);
    expect(run(open, insert(290, mode)).duration).toBe(320);
  }
  expect(run(open, insert(0, "insert")).duration).toBe(330);
});

test("a root kept shorter than its content does not grow after a ripple delete", () => {
  const cutOff = timeline([clip("a", 0, 0, 30), clip("b", 0, 30, 330)]);
  expect(cutOff.duration).toBe(300);
  expect(
    run(cutOff, { type: "remove", clipIds: ["a"], ripple: true }).duration,
  ).toBe(300);
});

test("track kinds are stored, so an empty locked audio track stays audio", () => {
  const state = run(timeline([clip("v", 0, 0, 30)]), {
    type: "setTrack",
    index: 1,
    kind: "audio",
    locked: true,
  });
  expect(state.tracks.map((track) => [track.index, track.kind])).toEqual([
    [0, "video"],
    [1, "audio"],
  ]);
  expect(
    failure(() =>
      run(
        state,
        { type: "setTrack", index: 1, locked: false },
        {
          type: "move",
          clipIds: ["v"],
          trackBy: 1,
        },
      ),
    ),
  ).toBe("track_kind");
  expect(
    failure(() => run(state, { type: "setTrack", index: 0, kind: "audio" })),
  ).toBe("track_kind");
});

test("every piece a command cuts takes the caller's ids in order, and spent ids are refused", () => {
  // Shots 2 and 4 ripple delete under a framed video spanning all four: it is cut twice.
  const state = timeline([
    clip("s1", 0, 0, 60),
    clip("s2", 0, 60, 60),
    clip("s3", 0, 120, 60),
    clip("s4", 0, 180, 60),
    clip("title", 1, 30, 240, {
      kind: "element",
      src: null,
      mediaStart: null,
      holdsFootage: true,
    }),
  ]);
  const remove = (ids?: Record<string, string[]>) =>
    CommandSchema.parse({
      type: "remove",
      clipIds: ["s2", "s4"],
      ripple: true,
      ids,
    });
  const cut = applyAll(state, [
    remove({ title: ["title-after-s4", "title-after-s2"] }),
  ]);
  expect(positions(cut)).toEqual({
    s1: [0, 0, 60],
    s3: [0, 60, 60],
    title: [1, 30, 30],
    "title-after-s2": [1, 60, 60],
    "title-after-s4": [1, 120, 30],
  });
  // A short list names the first pieces; the rest get new random ids.
  const short = applyAll(state, [remove({ title: ["title-tail"] })]);
  expect(short.clips.map((item) => item.id)).toEqual([
    "s1",
    "s3",
    "title",
    expect.stringMatching(/^title-[a-z0-9]{6}$/),
    "title-tail",
  ]);
  // An id in the timeline, or one the project used before, is refused.
  expect(() => applyAll(state, [remove({ title: ["s1"] })])).toThrow(
    "A clip already has id s1.",
  );
  expect(() =>
    applyAll(state, [remove({ title: ["old"] })], {
      retired: new Set(["old"]),
    }),
  ).toThrow("Id old was used earlier in this project.");
});

test("a video's sound goes to the audio track the command names, edited as the picture's track is", () => {
  const state = timeline([
    clip("interview", 0, 0, 300, { link: "interview" }),
    clip("dialogue", 1, 0, 300, { kind: "audio", link: "interview" }),
    clip("music", 2, 0, 300, { kind: "audio" }),
    clip("spare", 3, 0, 1),
  ]);
  const place = (mode: "place" | "overwrite" | "insert", track: number) =>
    run(state, {
      type: "insert",
      mode,
      track: 3,
      at: 60,
      clip: { id: "b-roll", kind: "video", src: "b-roll.mp4", duration: 90 },
      linkedAudio: { id: "b-roll-sound", track },
    });
  const spans = (next: Timeline, track: number) =>
    next.clips
      .filter((item) => item.track === track)
      .map((item) => [item.start, item.duration]);
  // Overwrite replaces the music under the new sound and leaves the dialogue it was not sent to.
  const over = place("overwrite", 2);
  expect(over.clips.find((item) => item.id === "b-roll-sound")).toMatchObject({
    track: 2,
    start: 60,
    duration: 90,
    link: "b-roll",
  });
  expect(spans(over, 2)).toEqual([
    [0, 60],
    [60, 90],
    [150, 150],
  ]);
  expect(spans(over, 1)).toEqual([[0, 300]]);
  // Insert opens the named track with the others, so the sound has room there.
  const opened = place("insert", 2);
  expect(spans(opened, 2)).toEqual([
    [0, 60],
    [60, 90],
    [150, 240],
  ]);
  // Place never cuts, and picture cannot be sent to sound.
  expect(() => place("place", 2)).toThrow(TimelineError);
  expect(() => place("overwrite", 0)).toThrow(
    'Clip "b-roll.mp4" sound is audio and track 0 is a video track.',
  );
});

test("video overwrite clears matching picture-sound ranges, including fully covered picture, without rippling music", () => {
  for (const duration of [60, 180]) {
    const state = timeline([
      clip("interview", 0, 30, 120, { link: "interview" }),
      clip("dialogue", 1, 0, 180, { kind: "audio", link: "interview" }),
      clip("music", 2, 0, 300, { kind: "audio" }),
      clip("later", 0, 240, 30),
    ]);
    const next = run(state, {
      type: "insert",
      mode: "overwrite",
      track: 0,
      at: 0,
      clip: { id: "b-roll", kind: "video", src: "b-roll.mp4", duration },
      linkedAudio: { id: "b-roll-audio" },
    });
    expect(next.clips.find((clip) => clip.id === "b-roll-audio")).toMatchObject(
      {
        track: 1,
        start: 0,
        duration,
        link: "b-roll",
      },
    );
    expect(next.clips.find((clip) => clip.id === "music")).toEqual(
      state.clips.find((clip) => clip.id === "music"),
    );
    expect(next.clips.find((clip) => clip.id === "later")).toEqual(
      state.clips.find((clip) => clip.id === "later"),
    );
    if (duration === 180) {
      expect(
        next.clips.some(
          (clip) => clip.id === "interview" || clip.id === "dialogue",
        ),
      ).toBe(false);
    } else {
      expect(next.clips.find((clip) => clip.id === "interview")).toMatchObject({
        start: 60,
        duration: 90,
        mediaStart: 1,
      });
      expect(next.clips.find((clip) => clip.id === "dialogue")).toMatchObject({
        start: 60,
        duration: 120,
        mediaStart: 2,
      });
    }
  }
});

test("video overwrite routes sound to the overwritten picture's partner instead of another pair", () => {
  for (const duration of [60, 180]) {
    const state = timeline([
      clip("background", 0, 0, 300, { link: "background" }),
      clip("background-sound", 2, 0, 300, {
        kind: "audio",
        link: "background",
      }),
      clip("interview", 1, 30, 120, { link: "interview" }),
      clip("dialogue", 3, 0, 180, { kind: "audio", link: "interview" }),
    ]);
    const command: CommandInput = {
      type: "insert",
      mode: "overwrite",
      track: 1,
      at: 0,
      clip: { id: "b-roll", kind: "video", src: "b-roll.mp4", duration },
      linkedAudio: { id: "b-roll-audio" },
    };
    const next = run(state, command);
    expect(
      next.clips.filter((clip) => clip.track === 0 || clip.track === 2),
    ).toEqual(
      state.clips.filter((clip) => clip.track === 0 || clip.track === 2),
    );
    expect(next.clips.find((clip) => clip.id === "b-roll-audio")).toMatchObject(
      {
        track: 3,
        start: 0,
        duration,
        link: "b-roll",
      },
    );
    expect(
      next.clips
        .filter((clip) => clip.src === "talk.mp4" && clip.track === 3)
        .map((clip) => [clip.start, clip.duration]),
    ).toEqual(duration === 180 ? [] : [[60, 120]]);
    expect(
      failure(() =>
        run(state, { type: "setTrack", index: 3, locked: true }, command),
      ),
    ).toBe("locked");
  }
});

test("overwriting a silent picture never cuts another picture's sound on the fallback track", () => {
  const state = timeline([
    clip("talk", 0, 0, 180, { link: "talk" }),
    clip("talk-sound", 2, 0, 180, { kind: "audio", link: "talk" }),
    clip("title", 1, 100, 100),
  ]);
  const next = run(state, {
    type: "insert",
    mode: "overwrite",
    track: 1,
    at: 120,
    clip: { id: "b-roll", kind: "video", src: "b-roll.mp4", duration: 60 },
    linkedAudio: { id: "b-roll-sound" },
  });
  // The dialogue under the drop is another pair's sound: it stays whole.
  expect(next.clips.find((clip) => clip.id === "talk-sound")).toEqual(
    state.clips.find((clip) => clip.id === "talk-sound"),
  );
  const sound = next.clips.find((clip) => clip.id === "b-roll-sound")!;
  expect(sound.track).not.toBe(2);
  expect(
    next.clips.some(
      (clip) =>
        clip.id !== sound.id &&
        clip.track === sound.track &&
        clip.start < sound.start + sound.duration &&
        clip.start + clip.duration > sound.start,
    ),
  ).toBe(false);
});

test("overwrite keeps the existing audio fallback without a partner", () => {
  const state = timeline([
    clip("first", 0, 0, 30, { link: "first" }),
    clip("first-sound", 2, 0, 30, { kind: "audio", link: "first" }),
    clip("second", 0, 30, 30, { link: "second" }),
    clip("second-sound", 3, 30, 30, { kind: "audio", link: "second" }),
    clip("music", 4, 0, 300, { kind: "audio" }),
  ]);
  const command: CommandInput = {
    type: "insert",
    mode: "overwrite",
    track: 0,
    at: 90,
    clip: { id: "b-roll", kind: "video", src: "b-roll.mp4", duration: 60 },
    linkedAudio: { id: "b-roll-sound" },
  };
  const fallback = run(state, command);
  expect(
    fallback.clips.find((clip) => clip.id === "b-roll-sound"),
  ).toMatchObject({ track: 2 });
  expect(fallback.clips.filter((clip) => clip.src === "talk.mp4")).toEqual(
    state.clips,
  );
});

test("overwriting across alternating dialogue replaces each covered voice and nothing else", () => {
  const state = timeline([
    clip("first", 0, 0, 100, { link: "first" }),
    clip("first-sound", 2, 0, 100, { kind: "audio", link: "first" }),
    clip("second", 0, 100, 100, { link: "second" }),
    clip("second-sound", 3, 100, 100, { kind: "audio", link: "second" }),
    clip("music", 4, 0, 300, { kind: "audio" }),
  ]);
  const command: CommandInput = {
    type: "insert",
    mode: "overwrite",
    track: 0,
    at: 70,
    clip: { id: "b-roll", kind: "video", src: "b-roll.mp4", duration: 60 },
    linkedAudio: { id: "b-roll-sound" },
  };
  const placed = (state: Timeline, track: number) =>
    state.clips
      .filter((clip) => clip.track === track)
      .map(({ id, start, duration }) => [id, start, duration]);

  const next = run(state, command);
  expect(placed(next, 0)).toEqual([
    ["first", 0, 70],
    ["b-roll", 70, 60],
    ["second", 130, 70],
  ]);
  expect(placed(next, 2)).toEqual([
    ["first-sound", 0, 70],
    ["b-roll-sound", 70, 60],
  ]);
  expect(placed(next, 3)).toEqual([["second-sound", 130, 70]]);
  expect(placed(next, 4)).toEqual([["music", 0, 300]]);

  // Another pair's sound on the first track stays, so the new sound takes the second.
  const shared = timeline([
    ...state.clips,
    clip("cutaway", 1, 110, 10, { link: "cutaway" }),
    clip("cutaway-sound", 2, 110, 10, { kind: "audio", link: "cutaway" }),
  ]);
  const beside = run(shared, command);
  expect(placed(beside, 2)).toEqual([
    ["first-sound", 0, 70],
    ["cutaway-sound", 110, 10],
  ]);
  expect(placed(beside, 3)).toEqual([
    ["b-roll-sound", 70, 60],
    ["second-sound", 130, 70],
  ]);

  expect(
    failure(() =>
      run(state, { type: "setTrack", index: 3, locked: true }, command),
    ),
  ).toBe("locked");
});

test("overwriting part of a shot with two linked microphones replaces both", () => {
  const state = timeline([
    clip("talk", 0, 0, 200, { link: "talk" }),
    clip("camera-mic", 2, 0, 200, { kind: "audio", link: "talk" }),
    clip("lav", 3, 0, 200, { kind: "audio", link: "talk", src: "lav.wav" }),
  ]);
  const next = run(state, {
    type: "insert",
    mode: "overwrite",
    track: 0,
    at: 80,
    clip: { id: "b-roll", kind: "video", src: "b-roll.mp4", duration: 40 },
    linkedAudio: { id: "b-roll-sound" },
  });
  const spans = (track: number) =>
    next.clips
      .filter((clip) => clip.track === track)
      .map(({ src, start, duration }) => [src, start, duration]);
  expect(spans(2)).toEqual([
    ["talk.mp4", 0, 80],
    ["b-roll.mp4", 80, 40],
    ["talk.mp4", 120, 80],
  ]);
  expect(spans(3)).toEqual([
    ["lav.wav", 0, 80],
    ["lav.wav", 120, 80],
  ]);
});

test("a marker batch respects explicit IDs, freed numbers and chapter order on a shared frame", () => {
  const result = run(
    timeline([]),
    { type: "setMarker", frame: 60, name: "First" },
    { type: "setMarker", id: "marker-2", frame: 30, name: "Named" },
    { type: "setMarker", frame: 30, name: "Next" },
    { type: "removeMarker", id: "marker-1" },
    { type: "setMarker", frame: 15, name: "Opening" },
  );
  expect(result.markers.map(({ id, name }) => [id, name])).toEqual([
    ["marker-1", "Opening"],
    ["marker-2", "Named"],
    ["marker-3", "Next"],
  ]);
});

test("ripple edits move chapters once, keep cut markers at the join and respect both edges of a range", () => {
  const marked = run(
    timeline([clip("shot", 0, 0, 300)]),
    { type: "setMarker", id: "open", frame: 15, duration: 45 },
    { type: "setMarker", id: "join", frame: 40, name: "Join" },
    { type: "setMarker", id: "late", frame: 180, name: "Later" },
  );
  const ranges = [
    { from: 90, to: 120 },
    { from: 30, to: 45 },
    { from: 40, to: 60 },
  ];
  const cut = run(marked, { type: "removeRanges", ranges, ripple: true });
  expect(cut.markers.map(({ frame, duration }) => [frame, duration])).toEqual([
    [15, 15],
    [30, 0],
    [120, 0],
  ]);
  const insert = {
    type: "insert",
    track: 0,
    at: 30,
    clip: { kind: "title", id: "card", text: "Card", duration: 15 },
  } as const;
  expect(
    run(cut, { ...insert, mode: "insert" }).markers.map(
      ({ frame, duration }) => [frame, duration],
    ),
  ).toEqual([
    [15, 15],
    [45, 0],
    [135, 0],
  ]);
  expect(run(cut, { ...insert, mode: "overwrite" }).markers).toEqual(
    cut.markers,
  );
  expect(
    run(marked, { type: "removeRanges", ranges, ripple: false }).markers,
  ).toEqual(marked.markers);
  expect(
    run(marked, {
      type: "trim",
      clipId: "shot",
      edge: "start",
      to: 60,
      ripple: true,
    }).markers.map(({ frame }) => frame),
  ).toEqual([0, 0, 120]);
});

test("renaming a marker at a join keeps the original chapter order", () => {
  const joined = run(
    timeline([clip("shot", 0, 0, 120)]),
    { type: "setMarker", id: "z", frame: 30, name: "Setup" },
    { type: "setMarker", id: "a", frame: 60, name: "Scene" },
    { type: "removeRange", from: 30, to: 60, ripple: true },
    { type: "setMarker", id: "z", name: "Opening" },
  );
  expect(joined.markers.map(({ name, frame }) => [name, frame])).toEqual([
    ["Opening", 30],
    ["Scene", 30],
  ]);
});

test("markers follow music ripples only when there is no picture", () => {
  const sound = [
    clip("bed", 1, 0, 30, { kind: "audio" }),
    clip("tail", 1, 60, 60, { kind: "audio" }),
  ];
  for (const picture of [true, false]) {
    const marked = run(
      timeline(picture ? [clip("shot", 0, 0, 120), ...sound] : sound, [
        { index: 0, kind: "video", syncLock: false },
        { index: 1, kind: "audio" },
      ]),
      { type: "setMarker", frame: 90 },
    );
    expect(
      run(marked, { type: "closeGap", track: 1, at: 45 }).markers[0]?.frame,
    ).toBe(picture ? 90 : 60);
    expect(
      run(marked, {
        type: "trim",
        clipId: "bed",
        edge: "end",
        to: 15,
        ripple: true,
      }).markers[0]?.frame,
    ).toBe(picture ? 90 : 75);
  }
});

test("an editor retry cannot remove or rename a replacement marker", () => {
  const marked = run(timeline([]), {
    type: "setMarker",
    frame: 29,
    name: "Intro",
  });
  const { id } = marked.markers[0]!;
  const remove = { type: "removeMarker", id } as const;
  const rename = { type: "setMarker", id, name: "Opening" } as const;
  const deletion = editAnchors(marked, run(marked, remove), [remove]);
  const edit = editAnchors(marked, run(marked, rename), [rename]);
  const replaced = run(marked, remove, {
    type: "setMarker",
    id,
    frame: 240,
    name: "Outro",
  });
  expect(anchorsChanged(deletion, replaced)).toBe(true);
  expect(anchorsChanged(edit, replaced)).toBe(true);

  const moved = run(marked, {
    type: "setMarker",
    id,
    frame: 60,
    note: "New note",
  });
  expect(anchorsChanged(deletion, moved)).toBe(true);
  expect(anchorsChanged(edit, moved)).toBe(false);
  expect(
    anchorsChanged(deletion, run(marked, { type: "setMarker", frame: 120 })),
  ).toBe(false);
});

test("setMarker on an existing marker changes only the fields it names", () => {
  const added = run(timeline([]), {
    type: "setMarker",
    id: "beat",
    frame: 60,
    duration: 15,
    name: "Downbeat",
    note: "Keep this cue",
    color: "green",
  });
  // An agent moves the marker; a rename made against the older view must not revert that.
  const moved = run(added, {
    type: "setMarker",
    id: "beat",
    frame: 90,
    note: "Agent moved this",
  });
  expect(
    run(moved, { type: "setMarker", id: "beat", name: "Drop" }).markers,
  ).toEqual([
    {
      id: "beat",
      frame: 90,
      duration: 15,
      name: "Drop",
      note: "Agent moved this",
      color: "green",
    },
  ]);
  expect(
    failure(() => run(timeline([]), { type: "setMarker", name: "No frame" })),
  ).toBe("unsupported");
});

for (const destination of ["new", "free", "partner"] as const) {
  test(`paste overwrite routes linked sound to a ${destination} track without cutting another pair`, () => {
    const state = timeline(
      [
        clip("picture", 1, 0, 30, { link: "source" }),
        clip("sound", 2, 0, 30, { kind: "audio", link: "source" }),
        clip("other-picture", 0, 120, 60, { link: "other" }),
        clip("other-sound", 2, 120, 60, { kind: "audio", link: "other" }),
        ...(destination === "partner"
          ? [
              clip("destination", 1, 120, 60, { link: "destination" }),
              clip("destination-sound", 4, 120, 60, {
                kind: "audio",
                link: "destination",
              }),
            ]
          : []),
      ],
      destination === "new" ? [] : [{ index: 3, kind: "audio" }],
    );
    const next = applyAll(
      state,
      [CommandSchema.parse({ type: "paste", clipboardId: "copy", at: 135 })],
      {
        clipboards: new Map([["copy", copyClips(state, ["picture"])]]),
        newId: countingIds,
      },
    );
    expect(next.clips.filter((clip) => clip.link === "other")).toEqual(
      state.clips.filter((clip) => clip.link === "other"),
    );
    expect(next.clips.find((clip) => clip.id === "picture-2")).toMatchObject({
      track: 1,
      start: 135,
      duration: 30,
    });
    expect(next.clips.find((clip) => clip.id === "sound-2")).toMatchObject({
      track: destination === "partner" ? 4 : 3,
      start: 135,
      duration: 30,
    });
    if (destination === "partner")
      expect(
        next.clips
          .filter((clip) => clip.id.startsWith("destination"))
          .map((clip) => [clip.track, clip.start, clip.duration]),
      ).toEqual([
        [1, 120, 15],
        [1, 165, 15],
        [4, 120, 15],
        [4, 165, 15],
      ]);
    else
      expect(next.tracks).toHaveLength(
        destination === "new" ? 4 : state.tracks.length,
      );
  });
}

test("paste into an empty composition retains picture tracks and reserves standalone audio before routing sound", () => {
  const source = timeline([
    clip("picture", 0, 0, 30, { link: "source" }),
    clip("title", 1, 0, 30, { kind: "element", src: null, mediaStart: null }),
    clip("sound", 3, 0, 30, { kind: "audio", link: "source" }),
    clip("voice", 2, 0, 30, { kind: "audio" }),
  ]);
  for (const audioTrack of [3, 4]) {
    const pasted = applyAll(
      timeline([], audioTrack === 4 ? [{ index: 4, kind: "audio" }] : []),
      [CommandSchema.parse({ type: "paste", clipboardId: "copy", at: 135 })],
      { clipboards: new Map([["copy", source.clips]]), newId: countingIds },
    );
    expect(positions(pasted)).toEqual({
      "picture-2": [0, 135, 30],
      "title-2": [1, 135, 30],
      "voice-2": [2, 135, 30],
      "sound-2": [audioTrack, 135, 30],
    });
    expect(pasted.tracks.map((track) => [track.index, track.kind])).toEqual([
      [0, "video"],
      [1, "video"],
      [2, "audio"],
      [audioTrack, "audio"],
    ]);
  }
});

test("linked paste needs room for the whole J-cut sound span and skips locked or music tracks", () => {
  const state = timeline(
    [
      clip("picture", 1, 30, 30, { link: "source" }),
      clip("sound", 2, 0, 90, { kind: "audio", link: "source" }),
      clip("other-picture", 0, 120, 30, { link: "other" }),
      clip("other-sound", 2, 120, 30, { kind: "audio", link: "other" }),
      clip("music", 4, 0, 30, { kind: "audio" }),
    ],
    [{ index: 3, kind: "audio", locked: true }],
  );
  const pasted = applyAll(
    state,
    [CommandSchema.parse({ type: "paste", clipboardId: "copy", at: 135 })],
    {
      clipboards: new Map([["copy", copyClips(state, ["picture"])]]),
      newId: countingIds,
    },
  );
  expect(pasted.clips.find((clip) => clip.id === "sound-2")).toMatchObject({
    track: 5,
    start: 135,
    duration: 90,
  });
  expect(
    pasted.clips.filter((clip) => clip.link === "other" || clip.id === "music"),
  ).toEqual(
    state.clips.filter((clip) => clip.link === "other" || clip.id === "music"),
  );
});

test("a linked paste keeps the next shot's sound where an L-cut overlaps it", () => {
  const state = timeline(
    [
      clip("camera", 0, 0, 30, { link: "source" }),
      clip("screen", 1, 0, 30, { link: "source" }),
      clip("mic", 2, 0, 60, { kind: "audio", link: "source" }),
      clip("outgoing", 0, 120, 30, { link: "out" }),
      clip("out-mic", 2, 120, 30, { kind: "audio", link: "out" }),
      clip("next", 0, 150, 60, { link: "next" }),
      clip("voice", 2, 150, 60, { kind: "audio", link: "next" }),
    ],
    [{ index: 3, kind: "audio", locked: true }],
  );
  const pasted = applyAll(
    state,
    [CommandSchema.parse({ type: "paste", clipboardId: "take", at: 120 })],
    {
      clipboards: new Map([["take", copyClips(state, ["camera"])]]),
      newId: countingIds,
    },
  );
  expect(pasted.clips.filter((clip) => clip.link === "next")).toEqual(
    state.clips.filter((clip) => clip.link === "next"),
  );
  expect(positions(pasted)).toEqual({
    camera: [0, 0, 30],
    "camera-2": [0, 120, 30],
    next: [0, 150, 60],
    screen: [1, 0, 30],
    "screen-2": [1, 120, 30],
    mic: [2, 0, 60],
    voice: [2, 150, 60],
    "mic-2": [4, 120, 60],
  });
});

test("video overwrite cuts unrelated sound on the partner track only when explicitly targeted", () => {
  const state = timeline([
    clip("outgoing", 0, 120, 30, { link: "pair" }),
    clip("out-mic", 1, 120, 30, { kind: "audio", link: "pair" }),
    clip("voice", 1, 150, 60, { kind: "audio" }),
  ]);
  const command = {
    type: "insert",
    mode: "overwrite",
    track: 0,
    at: 120,
    clip: { kind: "video", id: "shot", src: "shot.mp4", duration: 60 },
    linkedAudio: { id: "mic" },
  } satisfies CommandInput;
  expect(positions(run(state, command))).toEqual({
    shot: [0, 120, 60],
    voice: [1, 150, 60],
    mic: [2, 120, 60],
  });
  expect(
    positions(run(state, { ...command, linkedAudio: { id: "mic", track: 1 } })),
  ).toEqual({
    shot: [0, 120, 60],
    mic: [1, 120, 60],
    voice: [1, 180, 30],
  });
  expect(
    failure(() =>
      run(state, { type: "setTrack", index: 1, locked: true }, command),
    ),
  ).toBe("locked");
});

test("pasting across a gap replaces both parts of the same linked take", () => {
  const source = [
    clip("one", 0, 0, 30, { link: "one" }),
    clip("two", 0, 60, 30, { link: "two" }),
    clip("a", 1, 0, 30, { kind: "audio", link: "one" }),
    clip("b", 1, 60, 30, { kind: "audio", link: "two" }),
  ];
  const state = timeline([
    clip("outgoing", 0, 0, 240, { link: "pair" }),
    clip("out-mic", 1, 0, 240, { kind: "audio", link: "pair" }),
  ]);
  const pasted = applyAll(
    state,
    [CommandSchema.parse({ type: "paste", clipboardId: "take", at: 120 })],
    { clipboards: new Map([["take", source]]), newId: countingIds },
  );
  expect(
    pasted.clips
      .filter((clip) => clip.kind === "audio")
      .map((clip) => [clip.track, clip.start, clip.duration]),
  ).toEqual([
    [1, 0, 120],
    [1, 120, 30],
    [1, 150, 30],
    [1, 180, 30],
    [1, 210, 30],
  ]);
});

test("appended voices share a free track unless their audio overlaps", () => {
  const state = timeline(
    [clip("music", 1, 0, 120, { kind: "audio" })],
    [{ index: 2, kind: "audio", locked: true }],
  );
  for (const second of [59, 60]) {
    const source = [
      clip("one", 0, 0, 60, { link: "first" }),
      clip("two", 0, 60, 60, { link: "second" }),
      clip("intro", 3, 0, 60, { kind: "audio", link: "first" }),
      clip("answer", 4, second, 60, { kind: "audio", link: "second" }),
    ];
    const pasted = applyAll(
      state,
      [CommandSchema.parse({ type: "paste", clipboardId: "copy", at: 120 })],
      { clipboards: new Map([["copy", source]]), newId: countingIds },
    );
    expect(positions(pasted)).toMatchObject({
      music: [1, 0, 120],
      "intro-2": [3, 120, 60],
      "answer-2": [second === 60 ? 3 : 4, 120 + second, 60],
    });
  }
});

test("standalone audio paste keeps the same overwrite semantics as an audio drop", () => {
  const state = timeline([
    clip("sound", 1, 0, 30, { kind: "audio", hasAudio: true }),
    clip("picture", 0, 120, 60, { link: "other" }),
    clip("other-sound", 1, 120, 60, { kind: "audio", link: "other" }),
  ]);
  const pasted = applyAll(
    state,
    [CommandSchema.parse({ type: "paste", clipboardId: "copy", at: 135 })],
    {
      clipboards: new Map([["copy", copyClips(state, ["sound"])]]),
      newId: countingIds,
    },
  );
  const dropped = run(state, {
    type: "insert",
    mode: "overwrite",
    track: 1,
    at: 135,
    clip: { kind: "audio", src: "talk.mp4", duration: 30 },
  });
  expect(
    pasted.clips
      .filter((clip) => clip.track === 1)
      .map((clip) => [clip.start, clip.duration]),
  ).toEqual([
    [0, 30],
    [120, 15],
    [135, 30],
    [165, 15],
  ]);
  expect(pasted.clips.filter((clip) => clip.link === "other")).toEqual(
    dropped.clips.filter((clip) => clip.link === "other"),
  );
});

test("paste keeps relative timing and J-cut partners on their tracks with fresh ids and links", () => {
  const state = timeline([
    clip("picture", 0, 30, 60, { link: "pair" }),
    clip("sound", 1, 15, 90, { kind: "audio", link: "pair", hasAudio: true }),
    clip("other", 2, 90, 30),
  ]);
  const copied = copyClips(state, ["picture", "other"]);
  expect(copied.map((clip) => clip.id)).toEqual(["picture", "sound", "other"]);
  const paste = CommandSchema.parse({
    type: "paste",
    clipboardId: "copy",
    at: 300,
  });
  const options = {
    clipboards: new Map([["copy", copied]]),
    newId: countingIds,
  };
  const after = applyAll(state, [paste], options);
  const added = after.clips.filter(
    (clip) => !state.clips.some((old) => old.id === clip.id),
  );
  expect(
    added.map((clip) => [
      clip.track,
      clip.start,
      clip.duration,
      clip.mediaStart,
    ]),
  ).toEqual([
    [0, 315, 60, 0],
    [1, 300, 90, 0],
    [2, 375, 30, 0],
  ]);
  expect(added[0]!.link).toBe(added[1]!.link);
  expect(added[0]!.link).not.toBe("pair");
  expect(added[2]!.link).toBeNull();
  const twice = applyAll(
    after,
    [CommandSchema.parse({ ...paste, at: 450 })],
    options,
  );
  expect(new Set(twice.clips.map((clip) => clip.id)).size).toBe(9);
  expect(new Set(twice.clips.flatMap((clip) => clip.link ?? [])).size).toBe(3);
  // A cut never empties the snapshot.
  const cut = run(state, { type: "remove", clipIds: ["picture", "other"] });
  expect(applyAll(cut, [paste], options).clips).toHaveLength(3);
});

test("paste overwrite clears each copied interval; insert opens the whole span once across auto-select tracks", () => {
  const source = [clip("a", 0, 20, 20), clip("b", 0, 60, 20)];
  const state = timeline([clip("bed", 0, 0, 180), clip("title", 1, 0, 180)]);
  const paste = (mode: "overwrite" | "insert") =>
    applyAll(
      state,
      [
        CommandSchema.parse({
          type: "paste",
          clipboardId: "copy",
          at: 60,
          mode,
        }),
      ],
      { clipboards: new Map([["copy", source]]), newId: countingIds },
    );
  expect(
    paste("overwrite").clips.map((clip) => [
      clip.track,
      clip.start,
      clip.duration,
    ]),
  ).toEqual([
    [0, 0, 60],
    [0, 60, 20],
    [0, 80, 20],
    [0, 100, 20],
    [0, 120, 60],
    [1, 0, 180],
  ]);
  expect(
    paste("insert").clips.map((clip) => [
      clip.track,
      clip.start,
      clip.duration,
    ]),
  ).toEqual([
    [0, 0, 60],
    [0, 60, 20],
    [0, 100, 20],
    [0, 120, 120],
    [1, 0, 60],
    [1, 120, 120],
  ]);
});

test("copy and paste refuse restricted clips by name, and insert gives the sync lock hint", () => {
  const restricted = clip("lower", 1, 0, 180, {
    label: "Lower third",
    sourceRestrictions: { copy: "Styled by id.", split: "Styled by id." },
  });
  expect(() => copyClips(timeline([restricted]), ["lower"])).toThrow(
    "Lower third can't be copied",
  );
  const command = CommandSchema.parse({
    type: "paste",
    clipboardId: "copy",
    at: 60,
    mode: "insert",
  });
  expect(() =>
    applyAll(timeline([]), [command], {
      clipboards: new Map([["copy", [restricted]]]),
    }),
  ).toThrow("Lower third can't be copied");
  const state = timeline([clip("bed", 0, 0, 180), restricted]);
  const options = {
    clipboards: new Map([["copy", [clip("source", 0, 0, 30)]]]),
    newId: countingIds,
  };
  expect(() => applyAll(state, [command], options)).toThrow(
    "Lower third on V2 can't be cut here. Styled by id. Turn off sync lock on V2",
  );
  const off = run(state, { type: "setTrack", index: 1, syncLock: false });
  expect(
    applyAll(off, [command], options).clips.find((clip) => clip.id === "lower"),
  ).toEqual(restricted);
  expect(() =>
    applyAll(
      state,
      [CommandSchema.parse({ ...command, ids: { source: ["spent"] } })],
      { ...options, retired: new Set(["spent"]) },
    ),
  ).toThrow("used earlier");
});

test("paste insert refuses a linked partner on an excluded track and a locked destination", () => {
  const state = timeline(
    [
      clip("picture", 0, 0, 180, { link: "pair" }),
      clip("sound", 1, 0, 180, { kind: "audio", link: "pair" }),
    ],
    [{ index: 1, kind: "audio", syncLock: false }],
  );
  const command = CommandSchema.parse({
    type: "paste",
    clipboardId: "copy",
    at: 60,
    mode: "insert",
  });
  const options = {
    clipboards: new Map([["copy", [clip("source", 0, 0, 30)]]]),
    newId: countingIds,
  };
  expect(() => applyAll(state, [command], options)).toThrow(
    "cannot preserve sync",
  );
  const locked = run(state, { type: "setTrack", index: 0, locked: true });
  expect(() =>
    applyAll(
      locked,
      [CommandSchema.parse({ ...command, mode: "overwrite", at: 240 })],
      options,
    ),
  ).toThrow("locked");
});

// A talk recorded as one file, cut into picture and linked sound with five seconds of source.
const talk = (
  id: string,
  start: number,
  duration: number,
  mediaStart: number,
) => [
  clip(id, 0, start, duration, {
    link: `lk-${id}`,
    mediaStart,
    sourceDuration: 5,
  }),
  clip(`${id}-sound`, 1, start, duration, {
    kind: "audio",
    link: `lk-${id}`,
    mediaStart,
    sourceDuration: 5,
    hasAudio: true,
  }),
];
const avTracks: Partial<Track>[] = [
  { index: 0, kind: "video" },
  { index: 1, kind: "audio" },
];

test("closeGap closes a gap on every participating track and keeps sound in sync", () => {
  const state = timeline(
    [...talk("a", 0, 30, 0), ...talk("b", 60, 30, 2)],
    avTracks,
  );
  const closed = run(state, { type: "closeGap", track: 0, at: 45 });
  expect(positions(closed)).toEqual({
    a: [0, 0, 30],
    "a-sound": [1, 0, 30],
    b: [0, 30, 30],
    "b-sound": [1, 30, 30],
  });
  expect(
    editLabel(
      [CommandSchema.parse({ type: "closeGap", track: 0, at: 45 })],
      state,
      "",
      "pending",
    ),
  ).toBe("Close the 1 s gap on V1 at 00:00:01:00");
});

test("removeRange takes a range off the auto-select tracks, as In and Out with nothing selected", () => {
  const music = clip("music", 2, 0, 90, {
    kind: "audio",
    hasAudio: true,
    src: "music.wav",
    mediaStart: 0,
    sourceDuration: 10,
  });
  const lowerThird = clip("lower-third", 3, 0, 90, { mediaStart: null });
  const state = timeline(
    [...talk("a", 0, 90, 0), music, lowerThird],
    [...avTracks, { index: 2, kind: "audio" }, { index: 3, locked: true }],
  );
  // A pause from 1 s to 1.5 s.
  const rippled = run(state, {
    type: "removeRange",
    from: 30,
    to: 45,
    ripple: true,
  });
  expect(positions(rippled)).toEqual({
    a: [0, 0, 30],
    "a-2": [0, 30, 45],
    "a-sound": [1, 0, 30],
    "a-sound-2": [1, 30, 45],
    music: [2, 0, 30],
    "music-2": [2, 30, 45],
    "lower-third": [3, 0, 90],
  });
  // The words after the pause follow straight on, in sync with their sound.
  const after = rippled.clips.filter((item) => item.start === 30);
  expect(after.map((item) => item.mediaStart)).toEqual([1.5, 1.5, 1.5]);
  expect(new Set(after.map((item) => item.link)).size).toBe(2);

  const lifted = run(state, {
    type: "removeRange",
    from: 30,
    to: 45,
    ripple: false,
  });
  expect(positions(lifted)).toMatchObject({
    "a-2": [0, 45, 45],
    "music-2": [2, 45, 45],
    "lower-third": [3, 0, 90],
  });

  // Auto-select is off on Music, but it follows the ripple unless sync lock is off.
  const off = timeline(state.clips, [
    ...avTracks,
    { index: 2, kind: "audio", autoSelect: false, name: "Music" },
    { index: 3, locked: true },
  ]);
  const command = CommandSchema.parse({
    type: "removeRange",
    from: 30,
    to: 45,
    ripple: true,
  });
  const editor = run(off, command);
  expect(positions(editor)["music-2"]).toEqual([2, 30, 45]);
  const isolated = run(off, { type: "setTrack", index: 2, syncLock: false });
  expect(positions(run(isolated, command)).music).toEqual([2, 0, 90]);
  const target = run(isolated, {
    type: "setTrack",
    index: 2,
    autoSelect: true,
  });
  expect(positions(run(target, command))["music-2"]).toEqual([2, 30, 45]);
  const cuts: [number, string, number][] = [];
  const agent = applyAll(off, [command], {
    newId: countingIds,
    onRippleCut: (track, name, frames) => cuts.push([track, name, frames]),
  });
  expect(agent).toEqual(editor);
  expect(cuts).toEqual([[2, "Music", 15]]);
  expect(editLabel([command], state, "", "pending")).toBe(
    "Ripple delete 00:00:01:00 to 00:00:01:15",
  );
  expect(() =>
    run(state, { type: "removeRange", from: 45, to: 45, ripple: true }),
  ).toThrow("The range must end after it starts.");
  // A clip the source animates by id cannot be cut, and a lift says so as a ripple does.
  const animated = timeline(
    [
      ...state.clips.filter((item) => item.track !== 3),
      clip("anim", 3, 0, 90, {
        kind: "element",
        src: null,
        mediaStart: null,
        holdsFootage: true,
        sourceRestrictions: { split: "Animated by id." },
      }),
    ],
    [...avTracks, { index: 2, kind: "audio", name: "Music" }, { index: 3 }],
  );
  for (const ripple of [false, true])
    expect(() =>
      run(animated, { type: "removeRange", from: 30, to: 45, ripple }),
    ).toThrow(
      `anim on V2 can't be cut here. Animated by id. Turn off ${ripple ? "sync lock" : "auto-select"} on V2 to ${ripple ? "ripple" : "lift"} without it.`,
    );
});

test("a marked lift refuses if it would leave protected linked sound behind", () => {
  for (const locked of [false, true]) {
    const state = timeline(talk("a", 30, 30, 0), [
      { index: 0, kind: "video" },
      { index: 1, kind: "audio", autoSelect: false, locked },
    ]);
    expect(() =>
      run(state, { type: "removeRange", from: 20, to: 70, ripple: false }),
    ).toThrow(
      `Can't lift the range while linked clip a-sound is on ${locked ? "locked" : "auto-select-off"} track A1.`,
    );
  }
});

test("join puts a razored clip and its sound back together, and refuses pieces that do not continue", () => {
  const state = timeline(talk("a", 0, 90, 0), avTracks);
  const cut = run(state, { type: "split", at: 30, clipIds: ["a"] });
  expect(positions(cut)).toMatchObject({ a: [0, 0, 30], "a-2": [0, 30, 60] });
  const joined = run(cut, { type: "join", from: "a", to: "a-2" });
  expect(joined.clips).toEqual(state.clips);

  // Once a pause is ripple deleted, the source jumps at the cut.
  const pause = run(state, {
    type: "removeRange",
    from: 30,
    to: 45,
    ripple: true,
  });
  expect(() => run(pause, { type: "join", from: "a", to: "a-2" })).toThrow(
    "Can't join these pieces of talk.mp4: the second does not pick up the source where the first ends, or a setting differs.",
  );
  const quieter = run(cut, {
    type: "setClip",
    clipId: "a-sound-2",
    volume: 0.5,
  });
  expect(() => run(quieter, { type: "join", from: "a", to: "a-2" })).toThrow(
    "or a setting differs",
  );
  const locked = timeline(cut.clips, [
    { index: 0, kind: "video" },
    { index: 1, kind: "audio", locked: true },
  ]);
  expect(() => run(locked, { type: "join", from: "a", to: "a-2" })).toThrow(
    "Track A1 is locked.",
  );
  expect(() => run(cut, { type: "join", from: "a-2", to: "a" })).toThrow(
    "does not start where",
  );
});

test("join carries the keyframes and volume points a razor split, unless a piece's changed since", () => {
  const animated = timeline(
    [
      clip("k", 0, 0, 90, {
        keyframes: {
          opacity: [
            { frame: 0, value: 0.2, ease: "linear" },
            { frame: 60, value: 1, ease: "linear" },
          ],
        },
      }),
      clip("v", 1, 0, 90, {
        kind: "audio",
        hasAudio: true,
        src: "music.wav",
        automation: withVolumePoints(
          null,
          [
            { frame: 0, gain: 1 },
            { frame: 60, gain: 0.25 },
          ],
          { num: 30, den: 1 },
        ),
      }),
    ],
    avTracks,
  );
  const cut = run(animated, { type: "split", at: 30 });
  const [k2, v2] = [0, 1].map(
    (track) => cut.clips.find((item) => item.track === track && item.start)!.id,
  );
  const joined = run(
    cut,
    { type: "join", from: "k", to: k2! },
    { type: "join", from: "v", to: v2! },
  );
  expect(joined.clips).toEqual(animated.clips);

  const moved = run(cut, {
    type: "setKeyframe",
    clipId: k2!,
    property: "opacity",
    frame: 10,
    value: 0.5,
  });
  expect(() => run(moved, { type: "join", from: "k", to: k2! })).toThrow(
    "their keyframes or volume points were changed after the cut",
  );
});

test("closeGap refuses what Resolve refuses: a clip in the gap, a locked track, and no gap", () => {
  const music = clip("music", 2, 20, 50, {
    kind: "audio",
    hasAudio: true,
    src: "music.wav",
  });
  const tracks: Partial<Track>[] = [...avTracks, { index: 2, kind: "audio" }];
  const state = timeline(
    [...talk("a", 0, 30, 0), ...talk("b", 60, 30, 2), music],
    tracks,
  );
  expect(() => run(state, { type: "closeGap", track: 0, at: 45 })).toThrow(
    "music.wav on A2 is in the gap. Turn off sync lock on A2 to close the gap without it.",
  );
  // Without sync lock, the music bed stays where it is.
  const off = timeline(state.clips, [
    ...avTracks,
    { index: 2, kind: "audio", syncLock: false },
  ]);
  expect(
    positions(run(off, { type: "closeGap", track: 0, at: 45 })).music,
  ).toEqual([2, 20, 50]);
  // Sound on a track that does not ripple would fall out of sync with its picture.
  const stranded = timeline(
    state.clips.filter((item) => item !== music),
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "audio", syncLock: false },
    ],
  );
  expect(() => run(stranded, { type: "closeGap", track: 0, at: 45 })).toThrow(
    "Linked clips of talk.mp4 on A1 do not ripple, so closing the gap would put them out of sync. Turn on sync lock on A1, or unlink them.",
  );
  const locked = timeline(state.clips, [
    { index: 0, kind: "video", locked: true },
    ...tracks.slice(1),
  ]);
  expect(() => run(locked, { type: "closeGap", track: 0, at: 45 })).toThrow(
    "Track V1 is locked.",
  );
  expect(() => run(state, { type: "closeGap", track: 0, at: 95 })).toThrow(
    "Nothing follows frame 95 on V1, so there is no gap to close.",
  );
  expect(() => run(state, { type: "closeGap", track: 0, at: 10 })).toThrow(
    "Frame 10 on V1 is inside talk.mp4, not a gap.",
  );
});

const bed = (id: string, track: number, start: number, duration: number) =>
  clip(id, track, start, duration, {
    kind: "audio",
    hasAudio: true,
    src: `${id}.wav`,
  });

test("closeGaps closes every gap at once and keeps sound, titles and chapters with their footage", () => {
  const state = run(
    timeline(
      [
        ...talk("a", 15, 30, 0),
        ...talk("b", 60, 30, 2),
        ...talk("c", 120, 30, 3),
        clip("over-b", 2, 70, 10, { mediaStart: null }),
        clip("over-c", 2, 125, 10, { mediaStart: null }),
      ],
      [...avTracks, { index: 2, kind: "video" }],
    ),
    { type: "setMarker", id: "in-gap", frame: 100 },
    { type: "setMarker", id: "over", frame: 70, duration: 60 },
  );
  const closed = run(state, { type: "closeGaps" });
  expect(positions(closed)).toEqual({
    a: [0, 0, 30],
    "a-sound": [1, 0, 30],
    b: [0, 30, 30],
    "b-sound": [1, 30, 30],
    c: [0, 60, 30],
    "c-sound": [1, 60, 30],
    "over-b": [2, 40, 10],
    "over-c": [2, 65, 10],
  });
  expect(
    closed.markers.map(({ id, frame, duration }) => [id, frame, duration]),
  ).toEqual([
    ["over", 40, 30],
    ["in-gap", 60, 0],
  ]);
  const command = CommandSchema.parse({ type: "closeGaps" });
  expect(editLabel([command], state, "")).toBe("Closed 3 gaps");
  expect(() => run(closed, { type: "closeGaps" })).toThrow(
    "There are no gaps to close.",
  );
});

test("closeGaps keeps a gap that something plays across, takes only the empty part of one, and says so", () => {
  const notices: string[] = [];
  const state = timeline(
    [
      ...talk("a", 0, 30, 0),
      ...talk("b", 60, 30, 2),
      ...talk("c", 120, 30, 3),
      bed("sting", 2, 20, 50),
      // The next shot's sound starts 10 frames before its picture.
      ...talk("d", 200, 30, 4).map((item) =>
        item.track === 1 ? { ...item, start: 190, duration: 40 } : item,
      ),
    ],
    [...avTracks, { index: 2, kind: "audio" }],
  );
  const closed = applyAll(state, [CommandSchema.parse({ type: "closeGaps" })], {
    onNotice: (notice) => notices.push(notice),
  });
  expect(positions(closed)).toMatchObject({
    b: [0, 60, 30],
    sting: [2, 20, 50],
    c: [0, 90, 30],
    "d-sound": [1, 120, 40],
    d: [0, 130, 30],
  });
  expect(notices).toEqual([
    "Left 2 gaps with clips on A1, A2. Turn off sync lock on a track to close gaps without it.",
  ]);

  // A music bed under everything stays whole until its track is told not to ripple.
  const clips = [
    ...talk("a", 0, 30, 0),
    ...talk("b", 60, 30, 2),
    bed("music", 2, 0, 90),
  ];
  const music = (syncLock: boolean) =>
    timeline(clips, [...avTracks, { index: 2, kind: "audio", syncLock }]);
  expect(() => run(music(true), { type: "closeGaps" })).toThrow(
    "Left 1 gap with clips on A2.",
  );
  expect(positions(run(music(false), { type: "closeGaps" }))).toMatchObject({
    b: [0, 30, 30],
    "b-sound": [1, 30, 30],
    music: [2, 0, 90],
  });
});

test("closeGaps leaves a gap that would pull linked sound off its picture, and refuses a locked picture", () => {
  const clips = [
    ...talk("a", 0, 30, 0),
    ...talk("b", 60, 30, 2),
    clip("card", 0, 120, 30, { mediaStart: null }),
  ];
  const stuck = timeline(clips, [
    { index: 0, kind: "video" },
    { index: 1, kind: "audio", syncLock: false },
  ]);
  expect(positions(run(stuck, { type: "closeGaps" }))).toMatchObject({
    b: [0, 60, 30],
    "b-sound": [1, 60, 30],
    card: [0, 90, 30],
  });
  expect(() =>
    run(
      timeline(clips.slice(0, 4), [
        { index: 0, kind: "video" },
        { index: 1, kind: "audio", locked: true },
      ]),
      { type: "closeGaps" },
    ),
  ).toThrow("Left 1 gap that would put linked clips out of sync.");
  expect(() =>
    run(timeline(clips, [{ index: 0, kind: "video", locked: true }]), {
      type: "closeGaps",
    }),
  ).toThrow("Track V1 is locked.");
});

test("a ripple moves a later clip whose source has since become shorter than it", () => {
  // talk.mp4 was replaced by a one-second file, under a two-second clip.
  const state = timeline([
    clip("a", 0, 0, 30),
    clip("b", 0, 30, 60, { sourceDuration: 1 }),
  ]);
  const rippled = run(state, { type: "remove", clipIds: ["a"], ripple: true });
  expect(positions(rippled)).toEqual({ b: [0, 0, 60] });
  expect(() =>
    run(state, { type: "trim", clipId: "b", edge: "end", to: 100 }),
  ).toThrow("Clip b would run past the end of its source media.");
});

test("slip changes the source of a clip and its sound, never its place, and stops at the source's ends", () => {
  const state = timeline(talk("a", 30, 60, 1), avTracks);
  const slipped = run(state, { type: "slip", clipId: "a", by: 15 });
  expect(positions(slipped)).toEqual(positions(state));
  expect(slipped.clips.map((item) => item.mediaStart)).toEqual([1.5, 1.5]);
  // One second before the in point and two after the out point.
  expect(() => run(state, { type: "slip", clipId: "a", by: -31 })).toThrow(
    "talk.mp4 can slip at most 30 frames earlier in its source: then clip a would start before its source media.",
  );
  expect(() => run(state, { type: "slip", clipId: "a", by: 61 })).toThrow(
    "talk.mp4 can slip at most 60 frames later in its source: then clip a would run past the end of its source media.",
  );
  expect(
    run(state, { type: "slip", clipId: "a", by: 60 }).clips[0]!.mediaStart,
  ).toBe(3);
  const still = timeline(
    [
      clip("logo", 0, 0, 30, {
        kind: "image",
        mediaStart: null,
        src: "logo.png",
      }),
    ],
    avTracks,
  );
  expect(() => run(still, { type: "slip", clipId: "logo", by: 1 })).toThrow(
    "logo.png has no source to slip.",
  );
});

test("slipping the sound alone puts it out of sync by that many frames", () => {
  const state = timeline(talk("a", 30, 60, 1), avTracks);
  const slipped = run(state, {
    type: "slip",
    clipId: "a-sound",
    by: -3,
    linked: false,
  });
  expect(slipped.clips.map((item) => item.mediaStart)).toEqual([1, 0.9]);
  expect(Object.fromEntries(syncOffsets(slipped))).toEqual({
    a: -3,
    "a-sound": 3,
  });
  const moved = run(state, {
    type: "move",
    clipIds: ["a-sound"],
    by: 5,
    linked: false,
  });
  expect(Object.fromEntries(syncOffsets(moved))).toEqual({
    a: -5,
    "a-sound": 5,
  });
  expect(syncOffsets(state).size).toBe(0);
});

test("aligned linked cuts agree with decoded source maps", () => {
  const ramp = {
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 0.5 },
          { t: 2, v: 2 },
        ],
      },
    ],
  };
  for (const automation of [null, JSON.stringify(ramp)]) {
    const clips = talk("a", 30, 60, 1).map((clip) => ({ ...clip, automation }));
    const decoded = clips.map((clip) =>
      clip.kind === "audio"
        ? {
            ...clip,
            // The same curve with a different stored spelling takes the decoded path.
            automation: automation
              ? JSON.stringify(ramp, null, 2)
              : JSON.stringify({ version: 1, lanes: [] }),
          }
        : clip,
    );
    const fps = { num: 30000, den: 1001 };
    const expected = syncOffsets({ clips: decoded, fps });
    expect(expected.size).toBe(0);
    expect(syncOffsets({ clips, fps })).toEqual(expected);
  }
});

test("a ripple delete preserves drift on a trimmed 2x pair and a pair with sync lock off", () => {
  const fast = talk("fast", 30, 60, 1).map((clip) => ({
    ...clip,
    playbackRate: 2,
    mediaStart: clip.kind === "audio" ? 1.2 : 1,
    sourceDuration: 8,
  }));
  const optedOut = talk("fixed", 150, 30, 0).map((clip) => ({
    ...clip,
    track: clip.track + 2,
    start: clip.kind === "audio" ? 155 : 150,
  }));
  const before = timeline(
    [...talk("cut", 0, 30, 0), ...fast, ...optedOut],
    [
      ...avTracks,
      { index: 2, kind: "video", syncLock: false },
      { index: 3, kind: "audio", syncLock: false },
    ],
  );
  const trimmed = run(before, {
    type: "trim",
    clipId: "fast",
    edge: "start",
    to: 45,
  });
  const expected = {
    fast: 3,
    "fast-sound": -3,
    fixed: -5,
    "fixed-sound": 5,
  };
  expect(Object.fromEntries(syncOffsets(trimmed))).toEqual(expected);

  const rippled = run(trimmed, {
    type: "remove",
    clipIds: ["cut"],
    ripple: true,
  });
  expect(positions(rippled)).toEqual({
    fast: [0, 15, 45],
    "fast-sound": [1, 15, 45],
    fixed: [2, 150, 30],
    "fixed-sound": [3, 155, 30],
  });
  expect(Object.fromEntries(syncOffsets(rippled))).toEqual(expected);
});

test("slide moves a clip between its neighbours, which trim to follow with their sound", () => {
  const state = timeline(
    [...talk("a", 0, 30, 0), ...talk("b", 30, 30, 1), ...talk("c", 60, 30, 3)],
    avTracks,
  );
  const slid = run(state, { type: "slide", clipIds: ["b"], by: 10 });
  expect(positions(slid)).toEqual({
    a: [0, 0, 40],
    "a-sound": [1, 0, 40],
    b: [0, 40, 30],
    "b-sound": [1, 40, 30],
    c: [0, 70, 20],
    "c-sound": [1, 70, 20],
  });
  const source = Object.fromEntries(
    slid.clips.map((item) => [item.id, item.mediaStart]),
  );
  expect([source.a, source.b, source.c]).toEqual([0, 1, 3.333333]);
  expect(() => run(state, { type: "slide", clipIds: ["b"], by: 30 })).toThrow(
    "talk.mp4 can slide at most 29 frames later: then clip c would be shorter than one frame.",
  );
  // c starts three seconds in, but a has only five seconds of source in all.
  const tight = timeline(
    [...talk("a", 0, 30, 4), ...talk("b", 30, 30, 1), ...talk("c", 60, 30, 3)],
    avTracks,
  );
  expect(() => run(tight, { type: "slide", clipIds: ["b"], by: 1 })).toThrow(
    "talk.mp4 cannot slide later: clip a would run past the end of its source media.",
  );
});

test("slide into a gap shrinks it and stops at the next clip", () => {
  const state = timeline(
    [clip("a", 0, 0, 30), clip("b", 0, 30, 30), clip("c", 0, 70, 30)],
    avTracks,
  );
  expect(
    positions(run(state, { type: "slide", clipIds: ["b"], by: 10 })),
  ).toEqual({
    a: [0, 0, 40],
    b: [0, 40, 30],
    c: [0, 70, 30],
  });
  expect(() => run(state, { type: "slide", clipIds: ["b"], by: 11 })).toThrow(
    "talk.mp4 can slide at most 10 frames later: then clip c would overlap b on track 0.",
  );
});

test("slide cannot jump a clip even when the landing is clear on both tracks", () => {
  const state = timeline(
    [
      clip("left", 0, 25, 2),
      ...talk("b", 30, 2, 0),
      clip("right", 1, 33, 2, { kind: "audio", hasAudio: true }),
    ],
    avTracks,
  );
  const slide = (by: number) =>
    run(state, { type: "slide", clipIds: ["b"], by });
  expect(() => slide(-7)).toThrow("can slide at most 3 frames earlier");
  expect(failure(() => slide(5))).toBe("out_of_bounds");
  expect(positions(slide(1))).toMatchObject({
    b: [0, 31, 2],
    "b-sound": [1, 31, 2],
  });
  expect(
    positions(
      run(state, { type: "move", mode: "place", clipIds: ["b"], by: 5 }),
    ),
  ).toMatchObject({ b: [0, 35, 2], "b-sound": [1, 35, 2] });
});

test("unlink separates picture and sound, link joins them again with any partners", () => {
  const state = timeline(talk("a", 0, 30, 0), avTracks);
  const apart = run(state, { type: "unlink", clipIds: ["a"] });
  expect(apart.clips.map((item) => item.link)).toEqual([null, null]);
  expect(
    positions(run(apart, { type: "move", clipIds: ["a"], by: 5 }))["a-sound"],
  ).toEqual([1, 0, 30]);
  const together = run(apart, { type: "link", clipIds: ["a", "a-sound"] });
  const [link] = new Set(together.clips.map((item) => item.link));
  expect(link).toBeString();
  expect(
    positions(run(together, { type: "move", clipIds: ["a"], by: 5 }))[
      "a-sound"
    ],
  ).toEqual([1, 5, 30]);
  const music = clip("music", 2, 0, 30, { kind: "audio", hasAudio: true });
  const three = run(
    timeline(
      [...state.clips, music],
      [...avTracks, { index: 2, kind: "audio" }],
    ),
    { type: "link", clipIds: ["a", "music"] },
  );
  expect(new Set(three.clips.map((item) => item.link)).size).toBe(1);
  expect(run(state, { type: "link", clipIds: ["a", "a-sound"] })).toBe(state);
});

// B-roll without sound between two interview shots, each with linked sound on A1.
const interview = () =>
  timeline(
    [
      ...talk("a", 0, 60, 0),
      clip("b", 0, 60, 60, {
        src: "broll.mp4",
        mediaStart: 1,
        sourceDuration: 5,
      }),
      ...talk("c", 120, 60, 2),
    ],
    avTracks,
  );

test("slide trims each neighbour's linked sound with its picture, and the sound's source limits it", () => {
  const slid = run(interview(), { type: "slide", clipIds: ["b"], by: 10 });
  expect(positions(slid)).toMatchObject({
    a: [0, 0, 70],
    "a-sound": [1, 0, 70],
    b: [0, 70, 60],
    c: [0, 130, 50],
    "c-sound": [1, 130, 50],
  });
  const source = Object.fromEntries(
    slid.clips.map((item) => [item.id, item.mediaStart]),
  );
  expect([source.c, source["c-sound"]]).toEqual([2.333333, 2.333333]);
  // The sound has less source after its out point than the picture.
  const short = timeline(
    interview().clips.map((item) =>
      item.id === "a-sound" ? { ...item, sourceDuration: 65 / 30 } : item,
    ),
    avTracks,
  );
  expect(
    slideRange(short, [short.clips.find((item) => item.id === "b")!]),
  ).toMatchObject({
    max: 5,
  });
  expect(() => run(short, { type: "slide", clipIds: ["b"], by: 6 })).toThrow(
    "broll.mp4 can slide at most 5 frames later: then clip a-sound would run past the end of its source media.",
  );
});

test("clips next to each other slide as one block, and a clip between them refuses", () => {
  const state = timeline(
    [
      clip("a", 0, 0, 60, { mediaStart: 1 }),
      clip("b", 0, 60, 60, { mediaStart: 3 }),
      clip("c", 0, 120, 60, { mediaStart: 6 }),
    ],
    avTracks,
  );
  const target = {
    selection: new Set(["a", "b"]),
    frame: 0,
    trim: "slide" as const,
  };
  const slid = Array.from({ length: 5 }).reduce<Timeline>(
    (current) =>
      run(
        current,
        ...editKeys.editNudgeTrimStepNudgeForward.commands(current, target),
      ),
    state,
  );
  expect(positions(slid)).toEqual({
    a: [0, 5, 60],
    b: [0, 65, 60],
    c: [0, 125, 55],
  });
  const [a, b, c] = slid.clips.map((item) => item.mediaStart!);
  expect([a, b]).toEqual([1, 3]);
  expect(c).toBe(6.166667);
  expect(() =>
    run(state, { type: "slide", clipIds: ["a", "c"], by: 5 }),
  ).toThrow(
    "talk.mp4 is between clips that slide, so they cannot slide as one block.",
  );
});

test("slip and slide stop at a transition's media instead of shortening it", () => {
  const dissolve = (duration: number) => ({
    kind: "dissolve" as const,
    duration,
    alignment: "center" as const,
  });
  // b shows source from 10 s, and the 20-frame dissolve needs 10 frames of it before its in point.
  const state = timeline(
    [
      clip("a", 0, 0, 60, {
        mediaStart: 1,
        sourceDuration: 20,
        transitionOut: dissolve(20),
      }),
      clip("b", 0, 60, 60, {
        src: "b.mp4",
        mediaStart: 10,
        sourceDuration: 20,
        transitionIn: dissolve(20),
        transitionOut: dissolve(12),
      }),
      clip("c", 0, 120, 60, {
        src: "c.mp4",
        mediaStart: 12 / 30,
        sourceDuration: 20,
        transitionIn: dissolve(12),
      }),
    ],
    avTracks,
  );
  const b = state.clips.find((item) => item.id === "b")!;
  expect(slipRange(state, b)?.min).toBe(-290);
  expect(() => run(state, { type: "slip", clipId: "b", by: -295 })).toThrow(
    "b.mp4 can slip at most 290 frames earlier in its source: then the 20-frame transition between talk.mp4 and b.mp4 would not fit, since b.mp4 has 9 frames of media before its in point.",
  );
  // c has 12 frames before its in point, and the 12-frame dissolve on b|c needs 6.
  expect(slideRange(state, [b]).min).toBe(-6);
  expect(() => run(state, { type: "slide", clipIds: ["b"], by: -7 })).toThrow(
    "b.mp4 can slide at most 6 frames earlier: then the 12-frame transition between b.mp4 and c.mp4 would not fit",
  );
  expect(
    run(state, { type: "slide", clipIds: ["b"], by: -6 }).clips[2]!
      .transitionIn,
  ).toEqual(dissolve(12));
});

test("slip moves keyframes and volume points with the content, as a head trim does", () => {
  const keyed = run(
    timeline(
      [
        clip("a", 0, 30, 60, {
          mediaStart: 2,
          sourceDuration: 10,
          hasAudio: true,
        }),
      ],
      avTracks,
    ),
    {
      type: "setKeyframe",
      clipId: "a",
      property: "opacity",
      frame: 20,
      value: 0.5,
    },
    {
      type: "setKeyframe",
      clipId: "a",
      property: "opacity",
      frame: 40,
      value: 1,
    },
    {
      type: "setClip",
      clipId: "a",
      automation: {
        volume: [
          { frame: 20, gain: 1 },
          { frame: 40, gain: 0.5 },
        ],
      },
    },
  );
  const slipped = run(keyed, { type: "slip", clipId: "a", by: 10 }).clips[0]!;
  // Trimming the head 10 frames shows the same content from the same first frame.
  const trimmed = run(keyed, {
    type: "trim",
    clipId: "a",
    edge: "start",
    to: 40,
  }).clips[0]!;
  expect(slipped.keyframes).toEqual(trimmed.keyframes);
  expect(slipped.keyframes?.opacity?.map((keyframe) => keyframe.frame)).toEqual(
    [10, 30],
  );
  expect(slipped.automation).toEqual(trimmed.automation);
  expect(
    volumePoints(slipped.automation, keyed.fps)?.map((point) => point.frame),
  ).toEqual([10, 30]);
});

test("link needs two different clips", () => {
  const state = timeline(talk("a", 0, 30, 0), avTracks);
  const apart = run(state, { type: "unlink", clipIds: ["a"] });
  expect(() => run(apart, { type: "link", clipIds: ["a", "a"] })).toThrow(
    "Linking takes two or more different clips.",
  );
});

test("setTiming keeps matching linked source maps across 636 in-points and 3,816 speed changes", () => {
  const map = (clip: Clip, fps: Timeline["fps"]) => {
    const { c, tau, zero } = resolveClip(clip, fps);
    return { c, tau, zero };
  };
  const rates = [24, 25, 30, 50, 60].map((num) => ({ num, den: 1 }));
  rates.push({ num: 30_000, den: 1001 });
  let inPoints = 0;
  let speedChanges = 0;
  for (const fps of rates) {
    const source = { c: -1000, tau: 0, zero: 0 };
    const inPoint = (start: number) =>
      encode(source, 1, frames(start, fps), fps).mediaStart / 1e6;
    const picture = clip("picture", 0, 120, 120, {
      link: "pair",
      mediaStart: inPoint(120),
    });
    for (let offset = -53; offset <= 53; offset++) {
      if (offset === 0) continue;
      const soundStart = picture.start + offset;
      const sound = clip("sound", 1, soundStart, 130, {
        kind: "audio",
        link: "pair",
        mediaStart: inPoint(soundStart),
      });
      const state = { ...timeline([picture, sound], avTracks), fps };
      const slip = run(state, {
        type: "setTiming",
        clipId: "picture",
        mediaStart: 4.25,
      });
      expect(map(slip.clips[1], fps)).toEqual(map(slip.clips[0], fps));
      inPoints++;
      for (const playbackRate of [0.5, 0.75, 1.03125, 1.5, 2, 3.333333]) {
        const speed = run(state, {
          type: "setTiming",
          clipId: "picture",
          playbackRate,
        });
        expect(map(speed.clips[1], fps)).toEqual(map(speed.clips[0], fps));
        speedChanges++;
      }
    }
  }
  expect({ inPoints, speedChanges }).toEqual({
    inPoints: 636,
    speedChanges: 3816,
  });
});

test("setTiming preserves the in-point offset of a separately aligned linked source", () => {
  const state = timeline(
    [
      clip("picture", 0, 0, 30, { link: "pair", mediaStart: 1 }),
      clip("sound", 1, 0, 30, {
        kind: "audio",
        link: "pair",
        src: "room.wav",
        mediaStart: 2,
      }),
    ],
    avTracks,
  );
  const edited = run(state, {
    type: "setTiming",
    clipId: "picture",
    mediaStart: 1.5,
  });
  expect(edited.clips.map(({ mediaStart }) => mediaStart)).toEqual([1.5, 2.5]);
});

test("a constant speed change keeps volume points and keyframes on the footage", () => {
  const lanes = (target: string, times: number[]) => ({
    target,
    points: times.map((t, index) => ({ t, v: index % 2 })),
  });
  const automation = JSON.stringify({
    version: 1,
    lanes: [lanes("volume", [1, 2, 9]), lanes("fx.eq.gain", [0.5, 3])],
  });
  const opacity = [-10, 31, 60, 61, 62, 270].map((frame, index) => ({
    frame,
    value: index % 2,
    ease: "linear" as const,
  }));
  const before = timeline(
    [
      clip("picture", 0, 31, 120, {
        link: "pair",
        mediaStart: 2,
        fadeIn: 12,
        keyframes: { opacity },
      }),
      clip("sound", 1, 20, 140, {
        kind: "audio",
        link: "pair",
        mediaStart: 1.633333,
        automation,
        fadeIn: 12,
      }),
    ],
    avTracks,
  );
  const at = (state: Timeline, id: string, frame: number) => {
    const found = state.clips.find((item) => item.id === id)!;
    return found.mediaStart! + (frame / 30) * found.playbackRate;
  };
  const times = (state: Timeline) =>
    parseAutomation(
      state.clips.find(({ id }) => id === "sound")!.automation!,
    ).lanes.map(({ points }) => points.map(({ t }) => t));
  const keyed = (state: Timeline) =>
    state.clips
      .find(({ id }) => id === "picture")!
      .keyframes!.opacity!.map(({ frame }) => frame);
  const speed = (state: Timeline, playbackRate: number) =>
    run(state, { type: "setTiming", clipId: "picture", playbackRate });

  for (const rate of [2, 0.5, 1.5]) {
    const after = speed(before, rate);
    times(before).forEach((lane, index) =>
      lane.forEach((t, point) =>
        expect(
          at(after, "sound", times(after)[index]![point]! * 30),
        ).toBeCloseTo(at(before, "sound", t * 30), 4),
      ),
    );
    expect(after.clips.map(({ fadeIn }) => fadeIn)).toEqual([12, 12]);
  }
  expect(keyed(speed(before, 0.5))).toEqual([-20, 62, 120, 122, 124, 540]);
  // The picture starts half a frame late, so 60, 61 and 62 fall on 29.5, 30 and 30.5.
  expect(keyed(speed(before, 2))).toEqual([-5, 15, 29, 30, 31, 135]);
  const back = speed(speed(before, 2), 1);
  expect(keyed(back)).toEqual([-9, 31, 59, 61, 63, 271]);
  times(before).forEach((lane, index) =>
    lane.forEach((t, point) =>
      expect(times(back)[index]![point]).toBeCloseTo(t, 4),
    ),
  );
});

test("a speed ramp keeps volume points, effects and keyframes on the footage, and fades their length", () => {
  const lane = (target: string, times: number[]) => ({
    target,
    points: times.map((t, index) => ({ t, v: index % 2 })),
  });
  const opacity = [10, 60, 90, 100].map((frame, index) => ({
    frame,
    value: index % 2,
    ease: "linear" as const,
  }));
  const before = timeline(
    [
      clip("picture", 0, 30, 120, {
        link: "pair",
        mediaStart: 2,
        sourceDuration: 60,
        fadeIn: 12,
        keyframes: { opacity },
      }),
      clip("sound", 1, 20, 140, {
        kind: "audio",
        link: "pair",
        mediaStart: 1.666667,
        sourceDuration: 60,
        automation: JSON.stringify({
          version: 1,
          lanes: [lane("volume", [1, 2, 3, 4]), lane("fx.eq.gain", [2.5])],
        }),
        fadeIn: 12,
      }),
    ],
    avTracks,
  );
  const source = (state: Timeline, id: string, frame: number) => {
    const found = state.clips.find((item) => item.id === id)!;
    return Number(
      sourceSeconds(
        sourceAt(
          resolveClip(found, state.fps),
          micros(Math.round(((found.start + frame) / 30) * 1e6)),
        ),
      ),
    );
  };
  const points = (state: Timeline) =>
    parseAutomation(state.clips.find(({ id }) => id === "sound")!.automation!)
      .lanes.filter(({ target }) => target !== "rate")
      .flatMap(({ points }) => points.map(({ t }) => t * 30));
  const keys = (state: Timeline) =>
    state.clips
      .find(({ id }) => id === "picture")!
      .keyframes!.opacity!.map(({ frame }) => frame);
  const ramp = (
    state: Timeline,
    edit: Omit<Extract<CommandInput, { type: "setSpeed" }>, "type" | "clipId">,
  ) => run(state, { type: "setSpeed", clipId: "picture", ...edit });
  const onFootage = (after: Timeline, last = before) => {
    points(after).forEach((frame, index) =>
      expect(source(after, "sound", frame)).toBeCloseTo(
        source(before, "sound", points(before)[index]!),
        4,
      ),
    );
    keys(after).forEach((frame, index) => {
      const at = source(last, "picture", keys(last)[index]!);
      expect(source(after, "picture", frame - 0.51)).toBeLessThan(at);
      expect(source(after, "picture", frame + 0.51)).toBeGreaterThan(at);
    });
    expect(after.clips.map(({ fadeIn }) => fadeIn)).toEqual([12, 12]);
  };

  const ramped = ramp(before, {
    points: [
      { frame: 20, speed: 1, ease: "ease-in-out" },
      { frame: 50, speed: 3 },
    ],
  });
  onFootage(ramped);
  expect(points(ramped)[1]).toBeLessThan(points(before)[1]! - 5);
  const slower = ramp(ramped, {
    points: [
      { frame: 20, speed: 1, ease: "hold" },
      { frame: 30, speed: 0.5 },
    ],
  });
  onFootage(slower, ramped);
  onFootage(ramp(before, { preset: "slow-mo-hit", at: 60 }));

  const back = ramp(slower, { speed: 1 });
  points(back).forEach((frame, index) =>
    expect(frame).toBeCloseTo(points(before)[index]!, 2),
  );
});

test("constant speed resizes an exact half-frame tie and ripples the following cut", () => {
  const before = timeline([
    clip("shot", 0, 0, 1, { playbackRate: 2.4 }),
    clip("next", 0, 1, 30),
  ]);
  const after = run(before, {
    type: "setTiming",
    clipId: "shot",
    playbackRate: 1.6,
  });
  expect(positions(after)).toEqual({ shot: [0, 0, 2], next: [0, 2, 30] });
});

test("speeding up a J-cut clears the sound tail and keeps the next pair in sync", () => {
  const before = timeline([
    clip("shot", 0, 30, 120, { link: "first", mediaStart: 1 }),
    clip("sound", 1, 0, 120, { kind: "audio", link: "first" }),
    clip("next-shot", 0, 150, 60, { link: "second", mediaStart: 1 }),
    clip("next-sound", 1, 120, 60, { kind: "audio", link: "second" }),
  ]);
  const after = run(before, {
    type: "setTiming",
    clipId: "shot",
    playbackRate: 2,
  });
  expect(positions(after)).toEqual({
    shot: [0, 15, 60],
    sound: [1, 0, 60],
    "next-shot": [0, 90, 60],
    "next-sound": [1, 60, 60],
  });
});

test("slowing an L-cut at frame zero gives the same placement from either partner", () => {
  const before = timeline([
    clip("picture", 0, 10, 85, { link: "pair", mediaStart: 0.333333 }),
    clip("sound", 1, 0, 105, { kind: "audio", link: "pair" }),
  ]);
  const slow = (clipId: string) =>
    run(before, { type: "setTiming", clipId, playbackRate: 0.5 });
  expect(slow("picture")).toEqual(slow("sound"));
  expect(positions(slow("picture"))).toEqual({
    picture: [0, 20, 170],
    sound: [1, 0, 210],
  });
  const fast = run(before, {
    type: "setTiming",
    clipId: "picture",
    playbackRate: 3,
  });
  const restored = run(fast, {
    type: "setTiming",
    clipId: "sound",
    playbackRate: 1,
  });
  expect(positions(restored)).toEqual(positions(before));
  expect(restored.clips.map(({ mediaStart }) => mediaStart)).toEqual([
    0.333333, 0,
  ]);
});

test("speeding up a separately aligned partner compensates for rounding its head", () => {
  const before = timeline([
    clip("picture", 0, 0, 90, { link: "pair" }),
    clip("sound", 1, 10, 60, {
      kind: "audio",
      link: "pair",
      src: "room.wav",
      mediaStart: 2,
    }),
  ]);
  const after = run(before, {
    type: "setTiming",
    clipId: "picture",
    playbackRate: 3,
  });
  expect(positions(after).sound[1]).toBe(3);
  expect(after.clips[1].mediaStart).toBe(1.966667);
  const restored = run(after, {
    type: "setTiming",
    clipId: "sound",
    playbackRate: 1,
  });
  expect(restored.clips[1].mediaStart).toBe(2);
});

test("a full-source clip can return to 100% after rounding its faster duration", () => {
  const before = timeline([
    clip("picture", 0, 0, 121, { sourceDuration: 121 / 30 }),
    clip("next", 0, 121, 30),
  ]);
  for (const playbackRate of [2, 1.5, 0.3]) {
    const faster = run(before, {
      type: "setTiming",
      clipId: "picture",
      playbackRate,
    });
    const restored = run(faster, {
      type: "setTiming",
      clipId: "picture",
      playbackRate: 1,
    });
    expect(positions(restored)).toEqual(positions(before));
  }
  const withNewInPoint = run(before, {
    type: "setTiming",
    clipId: "picture",
    playbackRate: 1.5,
    mediaStart: 1 / 30,
  });
  expect(positions(withNewInPoint)).toEqual({
    picture: [0, 0, 80],
    next: [0, 80, 30],
  });
});

test("roll moves linked edges together and refuses missing handles or a locked partner", () => {
  const state = timeline([
    clip("left", 0, 0, 60, { link: "left-link", sourceDuration: 5 }),
    clip("right", 0, 60, 60, { link: "right-link", mediaStart: 1 }),
    clip("left-a", 1, 0, 60, { kind: "audio", link: "left-link" }),
    clip("right-a", 1, 60, 60, {
      kind: "audio",
      link: "right-link",
      mediaStart: 1,
    }),
  ]);
  const roll = { type: "roll", from: "left", to: "right", by: 6 } as const;
  const result = run(state, roll);
  expect(positions(result)).toEqual({
    left: [0, 0, 66],
    right: [0, 66, 54],
    "left-a": [1, 0, 66],
    "right-a": [1, 66, 54],
  });
  expect(result.clips.find(({ id }) => id === "right")?.mediaStart).toBeCloseTo(
    1.2,
    6,
  );
  expect(() => run(state, { ...roll, by: -31 })).toThrow(
    "before its source media",
  );
  expect(() =>
    run(run(state, { type: "setTrack", index: 1, locked: true }), roll),
  ).toThrow("locked");
});

test("swap preserves unlike clip lengths and refuses a transition on a neighbouring cut", () => {
  const state = timeline([
    clip("left", 0, 0, 60),
    clip("right", 0, 60, 30),
    clip("next", 0, 90, 30, { mediaStart: 1 }),
  ]);
  const swap = { type: "swap", from: "left", to: "right" } as const;
  expect(positions(run(state, swap))).toEqual({
    right: [0, 0, 30],
    left: [0, 30, 60],
    next: [0, 90, 30],
  });
  const faded = run(state, {
    type: "setTransition",
    from: "right",
    to: "next",
    transition: { duration: 30 },
  });
  expect(() => run(faded, swap)).toThrow("Remove the transitions");
});

test("trim linked false edits the named clip even when its partner is locked", () => {
  const state = timeline(
    [
      clip("picture", 0, 0, 60, { link: "talk" }),
      clip("sound", 1, 0, 60, { kind: "audio", link: "talk" }),
    ],
    [{ index: 1, kind: "audio", locked: true }],
  );
  const trim = {
    type: "trim",
    clipId: "picture",
    edge: "end",
    to: 42,
  } as const;
  expect(() => run(state, trim)).toThrow("locked");
  expect(positions(run(state, { ...trim, linked: false }))).toEqual({
    picture: [0, 0, 42],
    sound: [1, 0, 60],
  });
});

test("Shift brackets trim every eligible clip and close gaps only in Trim mode", () => {
  const state = timeline(
    [
      clip("low", 0, 0, 60),
      clip("low-next", 0, 60, 30),
      clip("high", 1, 10, 70),
      clip("high-next", 1, 80, 30),
      clip("disabled", 2, 0, 90),
      clip("title", 3, 100, 30, { kind: "element", mediaStart: null }),
    ],
    [{ index: 2, autoSelect: false, syncLock: false }],
  );
  const keys = editKeys.editNudgeTrimStepTrimStart;
  const target = { frame: 30, selection: new Set<string>() };
  expect(positions(run(state, ...keys.commands(state, target)))).toEqual({
    low: [0, 30, 30],
    "low-next": [0, 60, 30],
    high: [1, 30, 50],
    "high-next": [1, 80, 30],
    disabled: [2, 0, 90],
    title: [3, 100, 30],
  });
  const ripple = keys.commands(state, { ...target, trim: "slip" });
  expect(() => run(state, ...ripple)).toThrow("different lengths");
  const isolated = run(state, {
    type: "setTrack",
    index: 3,
    syncLock: false,
  });
  expect(positions(run(isolated, ...ripple))).toEqual({
    low: [0, 0, 30],
    "low-next": [0, 30, 30],
    high: [1, 10, 50],
    "high-next": [1, 60, 30],
    disabled: [2, 0, 90],
    title: [3, 100, 30],
  });
  const linked = run(isolated, {
    type: "link",
    clipIds: ["low-next", "high-next"],
  });
  expect(() => run(linked, ...ripple)).toThrow("would move linked clips");
});

test("Shift brackets trim only the selected clips under the playhead", () => {
  const state = timeline(
    [
      clip("talk", 0, 0, 90, { link: "talk" }),
      clip("broll", 1, 10, 70),
      clip("voice", 2, 0, 90, { kind: "audio", link: "talk" }),
    ],
    [{ index: 2, kind: "audio" }],
  );
  const trimmed = (selected: string, key: keyof typeof editKeys) =>
    positions(
      run(
        state,
        ...editKeys[key].commands(state, {
          frame: 30,
          selection: new Set([selected]),
        }),
      ),
    );
  expect(trimmed("broll", "editNudgeTrimStepTrimEnd")).toEqual({
    talk: [0, 0, 90],
    broll: [1, 10, 20],
    voice: [2, 0, 90],
  });
  expect(trimmed("talk", "editNudgeTrimStepTrimStart")).toEqual({
    talk: [0, 30, 60],
    broll: [1, 10, 70],
    voice: [2, 30, 60],
  });
});

test("Shift+] ripples later and overlapping clips on following tracks like W", () => {
  const state = timeline([
    clip("a", 0, 0, 60),
    clip("b", 0, 60, 60),
    clip("title", 1, 90, 30, { kind: "element", mediaStart: null }),
    clip("overlay", 2, 45, 30),
  ]);
  const target = {
    frame: 30,
    selection: new Set<string>(),
    trim: "slip",
  } as const;
  const bracket = run(
    state,
    ...editKeys.editNudgeTrimStepTrimEnd.commands(state, target),
  );
  expect(positions(bracket)).toEqual({
    a: [0, 0, 30],
    b: [0, 30, 60],
    title: [1, 60, 30],
    overlay: [2, 30, 15],
  });
  expect(bracket.clips.find(({ id }) => id === "overlay")?.mediaStart).toBe(
    0.5,
  );
  expect(bracket).toEqual(
    run(state, {
      type: "trim",
      clipId: "a",
      edge: "end",
      to: 30,
      ripple: true,
    }),
  );
});

test("V follows the enabled destination selector independently of auto-select", () => {
  const state = timeline(
    [
      clip("lowest", 1, 0, 70),
      clip("nearest", 2, 29, 50),
      clip("sound", 3, 30, 90, { kind: "audio" }),
    ],
    [{ index: 0 }, { index: 1, autoSelect: false }],
  );
  const destinations = { video: 1, audio: 3 };
  expect(nearestEditPoint(state, 30, destinations)).toEqual({
    mode: "start",
    to: "lowest",
    from: undefined,
  });
  expect(nearestEditPoint(state, 30, { ...destinations, video: 2 })?.to).toBe(
    "nearest",
  );
  expect(
    nearestEditPoint(state, 30, { ...destinations, videoEnabled: false })?.to,
  ).toBe("sound");
  expect(nearestEditPoint(state, 30, { ...destinations, video: 0 })?.to).toBe(
    "sound",
  );
  expect(
    nearestEditPoint(state, 30, {
      ...destinations,
      videoEnabled: false,
      audioEnabled: false,
    }),
  ).toBeNull();
});

test("one-sided nudges in Select refuse overlap and keep trimming their own edge", () => {
  const state = timeline([clip("a", 0, 0, 60), clip("b", 0, 60, 60)]);
  const target = {
    frame: 60,
    selection: new Set<string>(),
    editPoint: { from: "a", to: "b", mode: "end" },
  } as const;
  const grow = editKeys.editNudgeTrimStepNudgeForward.commands;
  const shorten = editKeys.editNudgeTrimStepNudgeReverse.commands;
  expect(() => run(state, ...grow(state, target))).toThrow("would overlap");
  const gap = run(state, ...shorten(state, target));
  expect(positions(run(gap, ...shorten(gap, target)))).toEqual({
    a: [0, 0, 58],
    b: [0, 60, 60],
  });
  expect(
    positions(run(state, ...grow(state, { ...target, trim: "slip" }))),
  ).toEqual({
    a: [0, 0, 61],
    b: [0, 61, 60],
  });
});

test("Paste Attributes replaces the animation tracks and skips speed ramps on either side", () => {
  const ramp = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 3, v: 1.5 },
        ],
      },
    ],
  });
  const source = clip("source", 0, 0, 90, {
    playbackRate: 0.75,
    keyframes: {
      position: [{ frame: 5, value: { x: 20, y: 10 }, ease: "linear" }],
    },
  });
  const destination = clip("destination", 0, 90, 90, {
    keyframes: { opacity: [{ frame: 0, value: 0.3, ease: "linear" }] },
  });
  for (const [from, to, skip] of [
    [source, destination, 0],
    [{ ...source, automation: ramp }, destination, 1],
    [source, { ...destination, automation: ramp }, 1],
  ] as const) {
    const state = timeline([to]);
    const { commands, skippedSpeed } = pasteAttributes(
      state,
      [from],
      from.id,
      new Set([to.id]),
    );
    expect(skippedSpeed).toBe(skip);
    expect(run(state, ...commands).clips[0]).toMatchObject({
      keyframes: source.keyframes,
      automation: to.automation,
      duration: skip ? 90 : 120,
      playbackRate: skip ? 1 : 0.75,
      x: null,
      y: null,
      opacity: null,
    });
  }
});

test("Paste Attributes retimes a long linked interview and replaces its corrections in one edit", () => {
  const shots = Array.from({ length: 1_002 }, (_, i) => {
    const link = String(i);
    return [
      clip(`v${i}`, 0, i * 90, 90, {
        link,
        grade: i % 2 ? { adjust: { contrast: 0.8 } } : null,
      }),
      clip(`a${i}`, 1, i * 90, 90, { link, kind: "audio", hasAudio: true }),
    ];
  }).flat();
  const state = run(
    { ...timeline(shots), duration: 90_180 },
    { type: "setMarker", id: "last", frame: 90_090, duration: 90 },
  );
  const source = clip("camera", 0, 0, 90, {
    link: "source",
    playbackRate: 2,
    scaleX: 1.25,
    scaleY: 1.25,
    grade: { adjust: { saturation: 0.5 } },
  });
  const voice = clip("mic", 1, 0, 90, {
    link: "source",
    playbackRate: 2,
    kind: "audio",
    hasAudio: true,
    volume: 0.5,
  });
  const selected = new Set(shots.map(({ id }) => id));
  selected.delete("v0");
  selected.delete("a0");
  const { commands } = pasteAttributes(
    state,
    [source, voice],
    source.id,
    selected,
  );
  const batch = CommandBatchSchema.parse({
    expectedRevision: "before",
    commands,
  });
  const pasted = applyAll(state, batch.commands);
  expect(pasted.duration).toBe(45_135);
  expect(pasted.markers).toMatchObject([{ frame: 45_090, duration: 45 }]);
  expect(pasted.clips.filter((c) => c.link === "1001")).toMatchObject([
    { id: "v1001", start: 45_090, duration: 45, playbackRate: 2 },
    { id: "a1001", start: 45_090, duration: 45, playbackRate: 2 },
  ]);
  expect(
    pasted.clips.filter(
      (c) =>
        c.kind === "video" &&
        c.scaleX === 1.25 &&
        c.grade?.adjust?.saturation === 0.5,
    ),
  ).toHaveLength(1_001);
  expect(
    pasted.clips.filter((c) => c.kind === "audio" && c.volume === 0.5),
  ).toHaveLength(1_001);
  expect(
    pasted.clips.some((c) => c.grade?.adjust?.contrast !== undefined),
  ).toBe(false);
  expect(pasted.clips.filter((c) => !selected.has(c.id))).toEqual(
    shots.slice(0, 2),
  );
});

test("Reset speed restores a whole interview, including a ramp on the linked audio", () => {
  const shots = Array.from({ length: 1_002 }, (_, index) =>
    talk(`shot-${index}`, index * 24, 24, 0).map((clip) => ({
      ...clip,
      playbackRate: 1.25,
    })),
  );
  const state = run(
    { ...timeline(shots.flat(), avTracks), duration: shots.length * 24 },
    {
      type: "setSpeed",
      clipId: "shot-0-sound",
      linked: false,
      points: [
        { frame: 0, speed: 0.5 },
        { frame: 20, speed: 1.5 },
      ],
    },
  );
  const commands = editKeys.clipResetRetime.commands(state, {
    selection: new Set(shots.map(([picture]) => picture!.id)),
    frame: 0,
  });
  const batch = CommandBatchSchema.parse({
    expectedRevision: "before",
    commands,
  });
  const restored = applyAll(state, batch.commands);
  expect(
    restored.clips.every((c) => c.playbackRate === 1 && !c.automation),
  ).toBe(true);
  // The ramp keeps its timeline duration. The other shots take a full second again.
  expect(restored.duration).toBe(24 + 1_001 * 30);
  expect(restored.clips.filter((c) => c.link === "lk-shot-1001")).toMatchObject(
    [
      { id: "shot-1001", start: 30_024, duration: 30 },
      { id: "shot-1001-sound", start: 30_024, duration: 30 },
    ],
  );
});

test("setting several speeds keeps ripple warnings when a shot has no linked sound", () => {
  const state = timeline([
    clip("first", 0, 0, 30, { link: "first" }),
    clip("quiet", 0, 30, 30),
    clip("last", 0, 60, 30, { link: "last" }),
    clip("intro", 1, 0, 30, { kind: "audio", link: "first" }),
    clip("outro", 1, 60, 30, { kind: "audio", link: "last" }),
  ]);
  const command = CommandSchema.parse({
    type: "setPlaybackRate",
    clipIds: ["first", "intro", "quiet"],
    playbackRate: 0.5,
  });
  const gaps: [number, number][] = [];
  const after = applyAll(state, [command], {
    onRippleGap: (track, _name, frames) => gaps.push([track, frames]),
  });
  expect(gaps).toEqual([[1, 30]]);
  expect(positions(after)).toEqual({
    first: [0, 0, 60],
    intro: [1, 0, 60],
    quiet: [0, 60, 60],
    last: [0, 120, 30],
    outro: [1, 120, 30],
  });
});

test("Paste Attributes copies masks to footage and only the blend mode to titles", () => {
  const mask = {
    shape: "ellipse",
    box: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
    feather: 10,
  } as const;
  const source = clip("camera", 0, 0, 90, { style: { blend: "screen", mask } });
  const state = run(timeline([clip("picture", 0, 0, 90)]), {
    type: "insert",
    track: 1,
    at: 0,
    clip: { kind: "title", text: "Headline" },
  });
  const selected = new Set(state.clips.map((item) => item.id));
  const { commands } = pasteAttributes(state, [source], source.id, selected);
  const pasted = run(state, ...commands);
  expect(pasted.clips.find((item) => item.title)?.style).toEqual({
    blend: "screen",
  });
  expect(pasted.clips.find((item) => item.id === "picture")?.style).toEqual({
    blend: "screen",
    mask,
  });
});

test("Paste Attributes changes, and names, only what differs", () => {
  const source = clip("source", 0, 0, 90, { scaleX: 1.25, scaleY: 1.25 });
  const state = timeline([clip("destination", 0, 90, 90)]);
  const { commands } = pasteAttributes(
    state,
    [source],
    source.id,
    new Set(["destination"]),
  );
  const pasted = run(state, ...commands);
  expect(pasted.clips[0]).toMatchObject({ scaleX: 1.25, scaleY: 1.25 });
  expect(
    editLabel(
      commands.map((command) => CommandSchema.parse(command)),
      state,
      "Paste attributes",
    ),
  ).toBe("Set scale to 125%");
  expect(
    pasteAttributes(pasted, [source], source.id, new Set(["destination"]))
      .commands,
  ).toEqual([]);
});

test("Paste Attributes skips speed for a video linked to a composition and pastes the rest", () => {
  const source = clip("source", 0, 0, 90, {
    playbackRate: 2,
    keyframes: {
      position: [{ frame: 5, value: { x: 20, y: 10 }, ease: "linear" }],
    },
  });
  const talk = clip("talk", 0, 90, 240, { link: "take" });
  const captions = clip("captions", 1, 105, 165, {
    kind: "composition",
    src: "compositions/captions.html",
    sourceDuration: null,
    link: "take",
  });
  const state = timeline([talk, captions]);
  const { commands, skippedSpeed } = pasteAttributes(
    state,
    [source],
    source.id,
    new Set([talk.id]),
  );
  expect(skippedSpeed).toBe(1);
  const pasted = run(state, ...commands);
  expect(pasted.clips).toMatchObject([
    {
      id: "talk",
      start: 90,
      duration: 240,
      playbackRate: 1,
      keyframes: source.keyframes,
    },
    { id: "captions", start: 105, duration: 165, playbackRate: 1 },
  ]);
});

test("an agent ripple delete reports other tracks it cuts, not the target's linked sound", () => {
  const state = timeline(
    [
      clip("picture", 0, 0, 60, { link: "pair" }),
      clip("sound", 1, 0, 60, { kind: "audio", link: "pair" }),
      clip("music", 2, 0, 300, { kind: "audio" }),
    ],
    [
      { index: 0 },
      { index: 1, kind: "audio" },
      { index: 2, kind: "audio", name: "Music" },
    ],
  );
  const cuts: [number, string, number][] = [];
  const result = applyAll(
    state,
    [
      CommandSchema.parse({
        type: "remove",
        clipIds: ["picture"],
        ripple: true,
      }),
    ],
    {
      newId: countingIds,
      onRippleCut: (track, name, frames) => cuts.push([track, name, frames]),
    },
  );
  expect(cuts).toEqual([[2, "Music", 60]]);
  expect(positions(result)).toEqual({ music: [2, 0, 240] });
});

// One range at a time checks sync after each, so it can refuse a piece a later range takes away.
// Taken together, only the result counts.
test("removeRanges takes every range as the timeline is now, as removeRange would one at a time from the last", () => {
  // A seeded generator, so a failure names a case that reruns the same way.
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  const outcome = (state: Timeline, ...commands: CommandInput[]) => {
    try {
      return run(state, ...commands);
    } catch (error) {
      if (error instanceof TimelineError) return "refused";
      throw error;
    }
  };
  let compared = 0;
  for (let round = 0; round < 300; round++) {
    const clips: Clip[] = [];
    const lane = (track: number) => {
      for (let at = random(40); at < 560; at += 10 + random(60)) {
        const duration = 5 + random(120);
        const id = `c${round}-${clips.length}`;
        const kind = random(6);
        if (track === 0 && kind < 3) {
          // Linked picture and sound, as a take is placed.
          clips.push(clip(id, 0, at, duration, { link: id }));
          clips.push(
            clip(`${id}-a`, 2, at, duration, { kind: "audio", link: id }),
          );
        } else if (kind === 3)
          clips.push(
            clip(id, track, at, duration, {
              kind: "element",
              src: null,
              mediaStart: null,
              text: "Title",
            }),
          );
        else if (kind === 4)
          clips.push(
            clip(id, track, at, duration, {
              kind: "image",
              src: "still.png",
              mediaStart: null,
            }),
          );
        else
          clips.push(
            clip(id, track, at, duration, {
              kind: track >= 2 ? "audio" : "video",
            }),
          );
        at += duration;
      }
    };
    lane(0);
    lane(1);
    lane(3);
    const state = timeline(
      clips.filter(
        (item, index) =>
          !clips.some(
            (other, before) =>
              before < index &&
              other.track === item.track &&
              other.start < item.start + item.duration &&
              item.start < other.start + other.duration,
          ),
      ),
      [0, 1, 2, 3].map((index) => ({
        index,
        kind: index >= 2 ? "audio" : "video",
        // Now and then a track sits the ripple out, or only follows it.
        autoSelect: random(5) > 0,
        syncLock: random(4) > 0,
      })),
    );
    const ranges: { from: number; to: number }[] = [];
    for (let at = random(80); at < 600; at += 2 + random(90)) {
      const to = at + 1 + random(30);
      ranges.push({ from: at, to });
      at = to;
    }
    if (ranges.length < 2) continue;
    const apart = outcome(
      state,
      ...ranges.toReversed().map(({ from, to }): CommandInput => ({
        type: "removeRange",
        from,
        to,
        ripple: true,
      })),
    );
    if (apart === "refused") continue;
    const together = outcome(state, {
      type: "removeRanges",
      ranges: ranges.toSorted(() => random(3) - 1),
      ripple: true,
    });
    expect({ round, result: together }).toEqual({ round, result: apart });
    compared++;
  }
  // Most cases must cut, not just agree on refusing.
  expect(compared).toBeGreaterThan(150);
});

test("removeRanges on a 1,000-clip timeline matches removeRange one at a time from the last", () => {
  let seed = 11;
  const random = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  const clips: Clip[] = [];
  for (const track of [0, 1, 3])
    for (let at = random(40); at < 32_000; at += 20 + random(80)) {
      const duration = 5 + random(120);
      const id = `c${clips.length}`;
      if (track === 0) {
        clips.push(clip(id, 0, at, duration, { link: id }));
        clips.push(
          clip(`${id}-a`, 2, at, duration, { kind: "audio", link: id }),
        );
      } else
        clips.push(
          clip(id, track, at, duration, {
            kind: track === 3 ? "audio" : "video",
          }),
        );
      at += duration;
    }
  expect(clips.length).toBeGreaterThan(1000);
  const state = timeline(
    clips,
    [0, 1, 2, 3].map((index) => ({
      index,
      kind: index >= 2 ? "audio" : "video",
    })),
  );
  const ranges: { from: number; to: number }[] = [];
  for (let at = random(80); at < 32_000; at += 20 + random(90)) {
    const to = at + 1 + random(30);
    ranges.push({ from: at, to });
    at = to;
  }
  expect(ranges.length).toBeGreaterThan(200);
  expect(run(state, { type: "removeRanges", ranges, ripple: true })).toEqual(
    run(
      state,
      ...ranges.toReversed().map(({ from, to }): CommandInput => ({
        type: "removeRange",
        from,
        to,
        ripple: true,
      })),
    ),
  );
});

test("removeRanges reads every range on the timeline before the edit and joins overlapping ones", () => {
  const state = timeline([clip("take", 0, 0, 300)]);
  const result = run(state, {
    type: "removeRanges",
    ranges: [
      { from: 200, to: 230 },
      { from: 40, to: 60 },
      { from: 50, to: 70 },
    ],
    ripple: true,
  });
  expect(positions(result)).toEqual({
    take: [0, 0, 40],
    "take-3": [0, 40, 130],
    "take-2": [0, 170, 70],
  });
});

test("removeRanges shortens a spanning clip's tail and keeps linked clips on the same cut", () => {
  const state = timeline([
    clip("shot", 1, 0, 120, {
      keyframes: {
        opacity: [
          { frame: 10, value: 0.25, ease: "ease-in" },
          { frame: 60, value: 0.25, ease: "ease-out" },
          { frame: 90, value: 1, ease: "linear" },
        ],
      },
    }),
    clip("linked-picture", 2, 0, 120, { link: "pair" }),
    clip("linked-sound", 3, 40, 80, { kind: "audio", link: "pair" }),
  ]);
  const after = run(state, {
    type: "removeRanges",
    ranges: [{ from: 30, to: 50 }],
    ripple: true,
    shortenThrough: ["shot", "linked-picture", "linked-sound"],
  }).clips;
  const shot = after.find(({ id }) => id === "shot")!;
  expect(shot.duration).toBe(100);
  expect(shot.keyframes?.opacity).toEqual([
    { frame: 10, value: 0.25, ease: "ease-in" },
    { frame: 40, value: 0.25, ease: "ease-out" },
    { frame: 70, value: 1, ease: "linear" },
  ]);
  const picture = after.filter(({ track }) => track === 2);
  expect(picture.map(({ duration }) => duration)).toEqual([30, 70]);
  const sound = after.find(({ track }) => track === 3)!;
  expect(sound.start).toBe(30);
  expect(sound.link).toBe(picture[1]!.link);
});

test("tail shortening keeps a linked partner that starts after the range in sync", () => {
  const state = timeline([
    clip("picture", 1, 0, 120, { link: "pair" }),
    clip("sound", 2, 80, 40, {
      kind: "audio",
      link: "pair",
      mediaStart: 80 / 30,
    }),
    clip("early-sound", 3, 0, 60, { kind: "audio", link: "pair" }),
  ]);
  const after = run(state, {
    type: "removeRanges",
    ranges: [{ from: 30, to: 50 }],
    ripple: true,
    shortenThrough: ["picture", "sound", "early-sound"],
  }).clips;
  const picture = after.filter(({ track }) => track === 1);
  expect(picture).toHaveLength(2);
  expect(after.filter(({ track }) => track === 3)).toHaveLength(2);
  const sound = after.find(({ id }) => id === "sound")!;
  const tail = picture[1]!;
  expect(tail.link).toBe(sound.link);
  expect(Math.round(tail.mediaStart! * 30) + sound.start - tail.start).toBe(
    Math.round(sound.mediaStart! * 30),
  );
});

test("a range that crosses a curve or an envelope point splices the media and its linked partners", () => {
  const curved = serializeAutomation({
    version: HF_AUDIO_AUTOMATION_VERSION,
    lanes: [
      {
        target: "volume",
        points: [
          { t: 0, v: 0, curve: 0.8 },
          { t: 100 / 30, v: 1 },
        ],
      },
    ],
  });
  const state = timeline([
    clip("shot", 1, 0, 120, {
      link: "pair",
      keyframes: {
        opacity: [
          { frame: 0, value: 0, ease: "ease-in" },
          { frame: 100, value: 1, ease: "linear" },
        ],
      },
    }),
    clip("sound", 2, 0, 120, { kind: "audio", link: "pair" }),
    clip("bed", 3, 0, 120, { kind: "audio", automation: curved }),
    clip("held", 4, 0, 120, {
      keyframes: { opacity: [{ frame: 35, value: 0.25, ease: "linear" }] },
    }),
  ]);
  const after = run(state, {
    type: "removeRanges",
    ranges: [{ from: 30, to: 50 }],
    ripple: true,
    shortenThrough: ["shot", "sound", "bed", "held"],
  }).clips;
  const tails = after
    .filter(({ start }) => start === 30)
    .toSorted((a, b) => a.track - b.track);
  expect(tails.map(({ track }) => track)).toEqual([1, 2, 3, 4]);
  const [shot, sound, bed, held] = tails;
  expect(shot!.link).toBe(sound!.link);
  expect(valueAt(shot!, "opacity", 20)).toBeCloseTo(
    valueAt(state.clips[0]!, "opacity", 70),
    10,
  );
  const gain = (automation: string, frame: number) =>
    sampleAutomationLane(parseAutomation(automation).lanes[0]!, frame / 30);
  expect(gain(bed!.automation!, 20)).toBeCloseTo(gain(curved, 70), 4);
  expect(valueAt(held!, "opacity", 0)).toBe(0.25);
});

test("a bed stays editable after shortening through two held ranges and splicing one ramp", () => {
  const fps = { num: 30, den: 1 };
  const state = timeline([
    clip("bed", 1, 0, 180, {
      kind: "audio",
      hasAudio: true,
      automation: withVolumePoints(
        null,
        [
          { frame: 0, gain: 0.2 },
          { frame: 60, gain: 0.2 },
          { frame: 90, gain: 0.9 },
          { frame: 120, gain: 0.9 },
        ],
        fps,
      ),
    }),
  ]);
  const cut = run(state, {
    type: "removeRanges",
    ranges: [
      { from: 30, to: 50 },
      { from: 70, to: 80 },
      { from: 100, to: 110 },
    ],
    ripple: true,
    shortenThrough: ["bed"],
  });
  expect(
    cut.clips.map(({ start, duration, mediaStart }) => [
      start,
      duration,
      Math.round(mediaStart! * 30),
    ]),
  ).toEqual([
    [0, 50, 0],
    [50, 90, 80],
  ]);
  const tail = cut.clips[1]!;
  const points = volumePoints(tail.automation, fps)!;
  expect(points.map(({ frame }) => frame)).toEqual([0, 10, 30]);
  const edited = run(cut, {
    type: "setClip",
    clipId: tail.id,
    automation: { volume: [...points, { frame: 20, gain: 0.7 }] },
  });
  expect(volumePoints(edited.clips[1]!.automation, fps)).toContainEqual({
    frame: 20,
    gain: 0.7,
  });
});

test("a full volume envelope keeps every point and does not flatten a ramp to fit", () => {
  const fps = { num: 30, den: 1 };
  const points = [
    { frame: 0, gain: 0.5 },
    ...Array.from({ length: MAX_AUTOMATION_POINTS - 1 }, (_, index) => ({
      frame: 60 + index,
      gain: index === 0 ? 0.5 : index === MAX_AUTOMATION_POINTS - 2 ? 0.8 : 1,
    })),
  ];
  const remove = (volume: typeof points) =>
    run(
      timeline([
        clip("bed", 1, 0, 600, {
          kind: "audio",
          automation: withVolumePoints(null, volume, fps),
        }),
      ]),
      {
        type: "removeRanges",
        ranges: [{ from: 30, to: 50 }],
        ripple: true,
        shortenThrough: ["bed"],
      },
    );
  const cut = remove(points);
  expect(cut.clips).toHaveLength(1);
  const original = cut.clips[0]!.automation;
  const kept = volumePoints(original, fps)!;
  expect(withVolumePoints(original, kept, fps)).toEqual(original);
  expect(kept.map(({ frame, gain }) => ({ frame, gain }))).toEqual(
    points.map(({ frame, gain }) => ({
      frame: frame ? frame - 20 : frame,
      gain,
    })),
  );
  const ramp = remove([{ frame: 0, gain: 0 }, ...points.slice(1)]);
  expect(ramp.clips).toHaveLength(2);
  const tail = volumePoints(ramp.clips[1]!.automation, fps)!;
  expect(tail).toHaveLength(MAX_AUTOMATION_POINTS);
  expect(tail[0]!.gain).toBeCloseTo((0.5 * 50) / 60, 5);
  expect(tail.at(-1)!.gain).toBe(0.8);
});

test("removeRanges keeps a picture linked to its sound when a later range regrouped their link", () => {
  const pair = (id: string, start: number, sound = 50) => [
    clip(id, 0, start, 50, { link: "group" }),
    clip(`${id}-a`, 1, start, sound, { kind: "audio", link: "group" }),
  ];
  const state = timeline(
    [...pair("a", 0), ...pair("b", 100, 15), ...pair("c", 200)],
    [{ index: 0 }, { index: 1, kind: "audio" }],
  );
  const ranges = [
    { from: 120, to: 130 },
    { from: 220, to: 230 },
  ];
  const links = (result: Timeline) => {
    const link = (id: string) =>
      result.clips.find((item) => item.id === id)!.link;
    return { picture: link("b"), sound: link("b-a") };
  };
  const together = links(
    run(state, { type: "removeRanges", ranges, ripple: true }),
  );
  expect(together.picture).not.toBeNull();
  expect(together).toEqual(
    links(
      run(
        state,
        ...ranges.toReversed().map(({ from, to }): CommandInput => ({
          type: "removeRange",
          from,
          to,
          ripple: true,
        })),
      ),
    ),
  );
});

const take = (clips: Clip[]) => ({
  ...timeline(clips),
  sources: {
    "camera.mp4": {
      take: { id: "take1", offset: 0 },
      role: "camera" as const,
      size: { width: 1920, height: 1080 },
    },
    "screen.mp4": {
      take: { id: "take1", offset: 0 },
      role: "screen" as const,
      size: { width: 1920, height: 1080 },
    },
  },
});
const placeIn = (state: Timeline, ...commands: CommandInput[]) =>
  applyAll(
    state,
    commands.map((command) => CommandSchema.parse(command)),
    { newId: countingIds, frameSize: { width: 1920, height: 1080 } },
  );
const placed = ({ enabled, x, y, scaleX, crop }: Clip) => ({
  enabled,
  x,
  y,
  scaleX,
  crop,
});

const runsOf = (timeline: Timeline, id: string) =>
  sceneRuns(timeline, { width: 1920, height: 1080 })(
    timeline.clips.find((c) => c.id === id)!,
  );

test("a scene key waiting to save is refused once someone moves the clips under it", () => {
  const state = take([
    clip("cam", 1, 0, 300, { src: "camera.mp4", link: "g" }),
    clip("scr", 0, 0, 300, { src: "screen.mp4", link: "g" }),
  ]);
  const commands = [
    CommandSchema.parse({ type: "setScene", from: 90, to: 180, scene: "side" }),
  ];
  const anchors = editAnchors(state, placeIn(state, ...commands), commands);
  expect(anchorsChanged(anchors, { ...state, markers: [] })).toBe(false);
  expect(
    anchorsChanged(anchors, {
      ...state,
      clips: state.clips.map((c) => ({ ...c, start: c.start + 30 })),
    }),
  ).toBe(true);
});

test("setScene places both angles of a side by side only inside the range, without cutting the take", () => {
  const state = take([
    clip("cam", 1, 0, 300, { src: "camera.mp4", link: "g" }),
    clip("scr", 0, 0, 300, { src: "screen.mp4", link: "g" }),
    clip("voice", 2, 0, 300, { kind: "audio", src: "camera.mp4", link: "g" }),
  ]);
  const after = placeIn(state, {
    type: "setScene",
    from: 90,
    to: 180,
    scene: "side",
  });
  expect(positions(after)).toEqual(positions(state));
  expect(after.clips.map((c) => c.link)).toEqual(["g", "g", "g"]);
  const cam = after.clips.find((c) => c.id === "cam")!;
  expect([89, 90, 179, 180].map((frame) => sceneAt(cam, frame))).toEqual([
    undefined,
    "side",
    "side",
    undefined,
  ]);
  expect(runsOf(after, "scr")[1]!.placement).toMatchObject({
    enabled: true,
    x: -320,
    y: null,
    scaleX: 0.6667,
    crop: null,
  });
  expect(runsOf(after, "cam")[1]!.placement).toMatchObject({
    enabled: true,
    x: 640,
    y: null,
    scaleX: null,
    crop: { top: 0, right: 640, bottom: 0, left: 640 },
  });
  expect(after.clips.find((c) => c.id === "voice")).toEqual(state.clips[2]);

  const camera = placeIn(after, {
    type: "setScene",
    from: 90,
    to: 180,
    scene: "camera",
  });
  expect(runsOf(camera, "cam")[1]!.placement).toMatchObject({
    enabled: true,
    x: null,
    y: null,
    scaleX: null,
    crop: null,
  });
  expect(
    runsOf(camera, "scr").map(({ frame, placement }) => [
      frame,
      placement.enabled,
    ]),
  ).toEqual([
    [0, true],
    [90, false],
    [180, true],
  ]);
});

test("Inset keeps the camera full frame before and after the linked screen", () => {
  const state = take([
    clip("cam", 1, 0, 600, { src: "camera.mp4", link: "g" }),
    clip("scr", 0, 204, 276, { src: "screen.mp4", link: "g" }),
    clip("voice", 2, 0, 600, { kind: "audio", src: "camera.mp4", link: "g" }),
  ]);
  state.fps = { num: 60, den: 1 };
  state.sources["screen.mp4"].take.offset = 3.4;
  const after = placeIn(state, {
    type: "setScene",
    from: 0,
    to: 600,
    scene: "inset",
  });
  const camera = after.clips.filter((item) => item.track === 1);
  expect(camera).toHaveLength(1);
  expect(camera[0]).toMatchObject({ mediaStart: 0, start: 0, duration: 600 });
  const runs = runsOf(after, "cam").filter(
    (r) => r.frame >= 0 && r.frame < 600,
  );
  expect(
    runs.map(({ frame, placement }, i) => [
      frame,
      (runs[i + 1]?.frame ?? 600) - frame,
      frame / 60,
      placement.x,
    ]),
  ).toEqual([
    [0, 204, 0, null],
    [204, 276, 3.4, 680],
    [480, 120, 8, null],
  ]);
  expect(
    runs.every((item) => item.placement.enabled && item.value === "inset"),
  ).toBe(true);
  expect(
    after.clips
      .filter((item) => item.kind === "audio")
      .map((item) => item.link),
  ).toEqual(camera.map((item) => item.link));
  expect(syncOffsets(after).size).toBe(0);
});

test("a locked sound bridging the cut doesn't hide the screen after the camera ends", () => {
  const state = take([
    clip("cam", 1, 0, 120, { src: "camera.mp4", link: "g" }),
    clip("scr", 0, 0, 300, { src: "screen.mp4", link: "g" }),
    clip("sound", 2, 0, 300, { kind: "audio", src: "screen.mp4", link: "g" }),
  ]);
  state.tracks[2]!.locked = true;
  const after = placeIn(state, {
    type: "setScene",
    from: 0,
    to: 300,
    scene: "camera",
  });
  expect(positions(after)).toEqual(positions(state));
  expect(
    runsOf(after, "scr").map(({ frame, placement }) => [
      frame,
      placement.enabled,
    ]),
  ).toEqual([
    [0, false],
    [120, true],
  ]);
  expect(after.clips.filter((item) => item.track === 2)).toEqual([
    state.clips[2]!,
  ]);
});

test("a scene piece without the other angle shows its own angle full frame", () => {
  const state = take([
    clip("cam", 1, 0, 300, { src: "camera.mp4", link: "g" }),
    clip("scr", 0, 0, 300, { src: "screen.mp4", link: "g" }),
  ]);
  const half = placeIn(state, {
    type: "setScene",
    from: 0,
    to: 300,
    scene: "half",
  });
  expect(placed(half.clips.find(({ id }) => id === "cam")!)).toEqual({
    enabled: true,
    x: 480,
    y: null,
    scaleX: null,
    crop: { top: 0, right: 480, bottom: 0, left: 480 },
  });
  const alone = placeIn(half, { type: "unlink", clipIds: ["scr"] });
  expect(placed(alone.clips.find(({ id }) => id === "cam")!)).toEqual({
    enabled: true,
    x: null,
    y: null,
    scaleX: null,
    crop: null,
  });
});

test("scenes refuse what they cannot place, and placed clips refuse hand placement", () => {
  const state = take([
    clip("cam", 0, 0, 300, { src: "camera.mp4", link: "g" }),
    clip("scr", 1, 0, 300, { src: "screen.mp4", link: "g" }),
    clip("other", 2, 0, 300, { src: "talk.mp4" }),
  ]);
  expect(() =>
    placeIn(state, { type: "setScene", from: 0, to: 30, scene: "inset" }),
  ).toThrow("Inset needs the camera above the screen.");
  expect(() =>
    placeIn(
      { ...state, clips: state.clips.filter(({ id }) => id === "other") },
      { type: "setScene", from: 0, to: 30, scene: "side" },
    ),
  ).toThrow(
    "No synced camera or screen clip between 00:00:00:00 and 00:00:01:00.",
  );
  const keyed = {
    ...state,
    clips: state.clips.map((item) =>
      item.id === "scr"
        ? {
            ...item,
            x: null,
            keyframes: {
              position: [
                { frame: 0, value: { x: 0, y: 0 }, ease: "linear" as const },
                { frame: 10, value: { x: 50, y: 0 }, ease: "linear" as const },
              ],
            },
          }
        : item,
    ),
  };
  expect(() =>
    placeIn(keyed, { type: "setScene", from: 0, to: 30, scene: "side" }),
  ).toThrow(
    "screen.mp4 has keyframed motion. Remove it or leave its scene at None.",
  );
  const side = placeIn(state, {
    type: "setScene",
    from: 0,
    to: 300,
    scene: "side",
  });
  expect(() =>
    placeIn(side, { type: "setClip", clipId: "cam", x: 10 }),
  ).toThrow(
    "camera.mp4 is placed by its scene. Set the scene to None to place it by hand.",
  );
  const released = placeIn(side, {
    type: "setScene",
    from: 0,
    to: 300,
    scene: null,
  });
  const cam = released.clips.find(({ id }) => id === "cam")!;
  expect(cam.scene).toBeUndefined();
  expect(cam.x).toBe(640);
  expect(
    placeIn(released, { type: "setClip", clipId: "cam", x: 10 }).clips.find(
      ({ id }) => id === "cam",
    )!.x,
  ).toBe(10);
});

test("making the lower picture the camera trades the take's two picture tracks", () => {
  const state = {
    ...take([
      clip("a", 1, 0, 300, { src: "camera.mp4", link: "g" }),
      clip("b", 0, 0, 300, { src: "screen.mp4", link: "g" }),
    ]),
  };
  const swapped = placeIn(
    state,
    { type: "setSource", src: "screen.mp4", role: "camera" },
    { type: "setSource", src: "camera.mp4", role: "screen" },
  );
  expect(positions(swapped)).toEqual({ a: [0, 0, 300], b: [1, 0, 300] });
});

test("a scene places a file measured by the caller, and a file that loses its role hands its pieces back", () => {
  const { sources, ...rest } = take([
    clip("cam", 1, 0, 300, { src: "camera.mp4", link: "g" }),
    clip("scr", 0, 0, 300, { src: "screen.mp4", link: "g" }),
  ]);
  const unmeasured = {
    ...rest,
    sources: Object.fromEntries(
      Object.entries(sources).map(([src, { size: _, ...source }]) => [
        src,
        source,
      ]),
    ),
  };
  const side = applyAll(
    unmeasured,
    [
      CommandSchema.parse({
        type: "setScene",
        from: 0,
        to: 300,
        scene: "side",
      }),
    ],
    {
      newId: countingIds,
      frameSize: { width: 1920, height: 1080 },
      mediaSizes: new Map([
        ["camera.mp4", { width: 1920, height: 1080 }],
        ["screen.mp4", { width: 1920, height: 1080 }],
      ]),
    },
  );
  expect(side.clips.find(({ id }) => id === "cam")!.x).toBe(640);
  expect(() =>
    placeIn(side, {
      type: "setKeyframe",
      clipId: "cam",
      property: "rotation",
      frame: 0,
      value: 10,
    }),
  ).toThrow("camera.mp4 is placed by its scene.");
  const released = placeIn(side, {
    type: "setSource",
    src: "camera.mp4",
    role: null,
  });
  const cam = released.clips.find(({ id }) => id === "cam")!;
  expect(cam.scene).toBeUndefined();
  expect(cam.x).toBe(640);
  expect(
    placeIn(released, { type: "setClip", clipId: "cam", x: 10 }).clips.find(
      ({ id }) => id === "cam",
    )!.x,
  ).toBe(10);
});

test("a file starts on Camera when it becomes an angle, except pieces a scene cannot place", () => {
  const state = {
    ...timeline([
      clip("cam", 1, 0, 300, { src: "camera.mp4" }),
      clip("fitted", 0, 0, 300, {
        src: "screen.mp4",
        style: { objectFit: "cover" },
      }),
    ]),
  };
  const roles = applyAll(
    state,
    [
      CommandSchema.parse({
        type: "setSource",
        src: "camera.mp4",
        role: "camera",
      }),
      CommandSchema.parse({
        type: "setSource",
        src: "screen.mp4",
        role: "screen",
      }),
    ],
    {
      newId: countingIds,
      frameSize: { width: 1920, height: 1080 },
      mediaSizes: new Map([
        ["camera.mp4", { width: 1920, height: 1080 }],
        ["screen.mp4", { width: 1920, height: 1080 }],
      ]),
    },
  );
  expect(roles.clips.map(({ id, scene }) => [id, scene])).toEqual([
    ["fitted", undefined],
    ["cam", "camera"],
  ]);
  expect(() =>
    placeIn(roles, { type: "setScene", from: 0, to: 300, scene: "side" }),
  ).toThrow(
    "screen.mp4 has its own box or fit. Reset its box and set its fit to Contain, or leave its scene at None.",
  );
  expect(() =>
    placeIn(roles, {
      type: "setClip",
      clipId: "cam",
      style: { objectFit: "fill" },
    }),
  ).toThrow("camera.mp4 is placed by its scene.");
});

test("a separate recording silences only the camera sound it plays with", () => {
  const audio = { kind: "audio", hasAudio: true } as const;
  const state = timeline([
    clip("camera", 0, 60, 200, { link: "take" }),
    clip("scratch", 1, 60, 200, { ...audio, link: "take" }),
    clip("tail", 1, 260, 40, audio),
    clip("screen", 2, 60, 200, {
      src: "screen.mp4",
      hasAudio: true,
      link: "take",
    }),
    clip("recorder", 3, 0, 260, { ...audio, src: "voice.wav", link: "take" }),
    clip("music", 4, 0, 300, { ...audio, src: "music.wav" }),
  ]);
  expect(
    silenceUnderRecording(state, ["talk.mp4", "screen.mp4", "voice.wav"]),
  ).toEqual([
    { type: "setClip", clipId: "scratch", enabled: false },
    { type: "setClip", clipId: "screen", audioMuted: true },
  ]);
  expect(silenceUnderRecording(state, ["talk.mp4", "screen.mp4"])).toEqual([]);
});

test("an agent hears once that a scene change misses a cut, on either side of it", () => {
  const cut = take([
    clip("cam-a", 1, 0, 100, { src: "camera.mp4", link: "a" }),
    clip("scr-a", 0, 0, 100, { src: "screen.mp4", link: "a" }),
    clip("cam-b", 1, 100, 200, { src: "camera.mp4", link: "b" }),
    clip("scr-b", 0, 100, 200, { src: "screen.mp4", link: "b" }),
  ]);
  const camera = placeIn(cut, {
    type: "setScene",
    from: 0,
    to: 300,
    scene: "camera",
  });
  const side = (from: number, to: number) =>
    placeIn(camera, { type: "setScene", from, to, scene: "side" });
  const view = (state: Timeline) => ({
    composition: "index.html",
    revision: "r",
    timeline: state,
  });
  const warnings = (before: Timeline, after: Timeline) =>
    editReply(view(before), view(after), false).warnings;

  expect(warnings(camera, side(102, 300))).toEqual([
    {
      clipId: "cam-b",
      warning: expect.stringContaining(
        "Camera shows for 2 frames beside the cut at frame 100.",
      ),
    },
  ]);
  expect(warnings(camera, side(99, 300))).toEqual([
    {
      clipId: "cam-a",
      warning: expect.stringContaining(
        "Side by side shows for 1 frame beside the cut at frame 100.",
      ),
    },
  ]);
  expect(warnings(camera, side(100, 300))).toBeUndefined();
  expect(warnings(camera, side(150, 300))).toBeUndefined();
  const missed = side(102, 300);
  expect(
    warnings(
      missed,
      placeIn(missed, { type: "setClip", clipId: "scr-a", opacity: 0.5 }),
    ),
  ).toBeUndefined();
});

test("a video track drops the solo it had as an audio track", () => {
  const soloed = timeline([], [{ index: 1, kind: "audio", solo: true }]);
  expect(
    run(soloed, { type: "setTrack", index: 1, kind: "video" }).tracks,
  ).toMatchObject([{ index: 1, kind: "video", solo: false }]);
});

const syncBySound = (state: Timeline, ids: string[], offsets: number[]) =>
  run(state, ...syncCommands(state, syncFiles(state, ids), offsets));

test("a slipped screen reports drift against a camera with no separate sound clip", () => {
  const state = take([
    clip("cam", 1, 0, 300, { src: "camera.mp4", link: "g", hasAudio: true }),
    clip("scr", 0, 15, 270, { src: "screen.mp4", link: "g" }),
  ]);
  state.fps = { num: 60, den: 1 };
  state.sources["screen.mp4"].take.offset = 0.25;
  const slipped = run(state, {
    type: "slip",
    clipId: "scr",
    by: 3,
    linked: false,
  });
  const view = (timeline: Timeline) => ({
    timeline,
    composition: "index.html",
    revision: "r",
  });
  expect(Object.fromEntries(syncOffsets(slipped))).toEqual({ scr: -3 });
  expect(
    editReply(view(state), view(slipped), false).changes.clips,
  ).toMatchObject({
    changed: [{ id: "scr", syncOffset: -3 }],
  });
});

test("changing only the camera's take offset updates the linked mic's sync badge", () => {
  const state = take([
    clip("cam", 1, 0, 300, { src: "camera.mp4", link: "g" }),
    clip("mic", 2, 0, 300, { src: "mic.wav", kind: "audio", link: "g" }),
  ]);
  const synced = run(state, {
    type: "setSource",
    src: "mic.wav",
    take: { id: "take1", offset: 0 },
  });
  expect(syncOffsets(synced).size).toBe(0);
  const shifted = run(synced, {
    type: "setSource",
    src: "camera.mp4",
    take: { id: "take1", offset: 0.5 },
  });
  expect(Object.fromEntries(syncOffsets(shifted))).toEqual({ mic: 15 });
  expect(syncOffsets(synced).size).toBe(0);
});

test("Sync by sound takes a clip with volume points, and refuses one with a speed ramp", () => {
  const lanes = (target: string) =>
    JSON.stringify({
      version: 1,
      lanes: [{ target, points: [{ t: 0, v: 1 }] }],
    });
  const state = (automation: string) =>
    timeline([
      clip("cam", 0, 0, 90, { src: "camera.mp4", automation }),
      clip("mic", 1, 0, 90, { kind: "audio", src: "mic.wav" }),
    ]);
  const synced = syncBySound(state(lanes("volume")), ["cam", "mic"], [1]);
  expect(positions(synced).mic).toEqual([1, 30, 60]);
  expect(() => syncBySound(state(lanes("rate")), ["cam", "mic"], [1])).toThrow(
    "camera.mp4 is retimed.",
  );
});

test("syncing a mic to a synced camera leaves the take's screen in sync", () => {
  const state = take([
    clip("cam", 1, 150, 60, { src: "camera.mp4", link: "g" }),
    clip("cam-sound", 2, 150, 60, {
      kind: "audio",
      src: "camera.mp4",
      link: "g",
    }),
    clip("mic", 4, 150, 60, { kind: "audio", src: "mic.wav" }),
  ]);
  state.sources["camera.mp4"].take.offset = 5;
  expect(syncBySound(state, ["cam", "mic"], [0]).sources).toMatchObject({
    "camera.mp4": { take: { id: "take1", offset: 5 } },
    "screen.mp4": { take: { id: "take1", offset: 0 } },
    "mic.wav": { take: { id: "take1", offset: 5 } },
  });
  // A mic that started before the whole take moves the take's start for every file.
  expect(syncBySound(state, ["cam", "mic"], [-7]).sources).toMatchObject({
    "camera.mp4": { take: { offset: 7 } },
    "screen.mp4": { take: { offset: 2 } },
    "mic.wav": { take: { offset: 0 } },
  });
});

test("Mute camera sound needs a linked recording that can play for the whole piece", () => {
  const state = timeline([
    clip("cam", 0, 0, 180, { hasAudio: true }),
    clip("mic", 1, 0, 180, { kind: "audio", src: "voice.wav", hasAudio: true }),
  ]);
  const mute = (take: Timeline) =>
    silenceUnderRecording(take, ["talk.mp4", "voice.wav"]);
  const synced = syncBySound(state, ["cam", "mic"], [0]);
  expect(mute(synced)).toEqual([
    { type: "setClip", clipId: "cam", audioMuted: true },
  ]);
  expect(mute(state)).toEqual([]);
  for (const command of [
    { type: "setTrack", index: 1, muted: true },
    { type: "setClip", clipId: "mic", enabled: false },
    { type: "setClip", clipId: "mic", volume: 0 },
    { type: "trim", clipId: "mic", edge: "end", to: 150, linked: false },
  ] satisfies CommandInput[])
    expect(mute(run(synced, command))).toEqual([]);
});
