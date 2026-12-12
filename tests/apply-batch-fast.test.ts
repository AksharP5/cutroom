import { expect, test } from "bun:test";
import {
  TimelineError,
  apply,
  applyAll,
  normalizeTimeline,
  slideRange,
  slipRange,
} from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import { CommandSchema } from "../src/shared/timeline/schema";
import type {
  Clip,
  Command,
  CommandInput,
  Timeline,
  Track,
} from "../src/shared/timeline/schema";
import { withVolumePoints } from "../src/shared/timeline/mix";
import { defaultTitle } from "../src/shared/timeline/title";
import { defaultRegion } from "../src/shared/timeline/region";
import { countingIds } from "./clip-ids";

const FPS = { num: 30, den: 1 } as const;
const FRAME_SIZE = { width: 1920, height: 1080 } as const;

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

const makeTrack = (index: number, extra: Partial<Track> = {}): Track => ({
  index,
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
  ...extra,
});

const timeline = (
  clips: Clip[],
  tracks: Partial<Track>[] = [],
  extra: Partial<Timeline> = {},
): Timeline =>
  normalizeTimeline({
    fps: FPS,
    duration: 300,
    tracks: tracks.map((track, idx) => makeTrack(track.index ?? idx, track)),
    clips,
    markers: [],
    range: { in: null, out: null },
    ...extra,
  });

const parse = (...commands: CommandInput[]): Command[] =>
  commands.map((command) => CommandSchema.parse(command));

const errorSnapshot = (error: TimelineError) => ({
  code: error.code,
  message: error.message,
  command: error.command,
  track: error.track,
  reason: error.reason,
  clipIds: error.clipIds,
});

function captureOutcome(
  state: Timeline,
  commands: readonly Command[],
  options: Parameters<typeof applyAll>[2] = {},
) {
  const created: [string, ClipOrigin][] = [];
  const rippleCuts: [number, string, number, number][] = [];
  const shortened: string[] = [];
  try {
    const result = applyAll(state, commands, {
      newId: countingIds,
      ...options,
      onCreate: (id, origin) => created.push([id, origin]),
      onRippleCut: (track, name, framesRemoved, clipsRemoved) =>
        rippleCuts.push([track, name, framesRemoved, clipsRemoved]),
      onRippleShorten: (item) => shortened.push(item.id),
    });
    return {
      ok: true as const,
      result,
      created,
      rippleCuts,
      shortened,
    };
  } catch (error) {
    if (!(error instanceof TimelineError)) throw error;
    return {
      ok: false as const,
      error: errorSnapshot(error),
    };
  }
}

/** Reference oracle for slip/slide limits by checking exact admissibility through apply(). */
function assertRangeMatchesEngine(
  state: Timeline,
  actual: { min: number; max: number },
  makeCommand: (by: number) => CommandInput,
  probeBound = 2000,
) {
  const admits = (by: number) => {
    try {
      apply(state, CommandSchema.parse(makeCommand(by)), {
        newId: countingIds,
      });
      return true;
    } catch (error) {
      if (error instanceof TimelineError) return false;
      throw error;
    }
  };

  if (Number.isFinite(actual.min)) {
    if (actual.min < 0) expect(admits(actual.min)).toBe(true);
    expect(admits(actual.min - 1)).toBe(false);
  } else {
    expect(actual.min).toBe(-Infinity);
    expect(admits(-probeBound)).toBe(true);
  }

  if (Number.isFinite(actual.max)) {
    if (actual.max > 0) expect(admits(actual.max)).toBe(true);
    expect(admits(actual.max + 1)).toBe(false);
  } else {
    expect(actual.max).toBe(Infinity);
    expect(admits(probeBound)).toBe(true);
  }
}

test("multi-range ripple removeRanges with shortenThrough, linked partners, beds, transitions, and scenes matches single-range sequence", () => {
  let seed = 42;
  const rand = (max: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };

  let compared = 0;
  for (let round = 0; round < 120; round++) {
    const clips: Clip[] = [];
    // Track 0 + 2: linked camera/audio take clips
    for (let at = rand(20); at < 700; at += 10 + rand(40)) {
      const duration = 20 + rand(80);
      const id = `t${round}-${clips.length}`;
      const hasScene = round % 3 === 0;
      clips.push(
        clip(id, 0, at, duration, {
          src: "camera.mp4",
          link: id,
          ...(hasScene && { scene: "side" }),
        }),
      );
      clips.push(
        clip(`${id}-a`, 2, at, duration, {
          kind: "audio",
          src: "camera.mp4",
          hasAudio: true,
          link: id,
        }),
      );
      if (hasScene && rand(2) === 0) {
        clips.push(
          clip(`${id}-s`, 1, at, duration, {
            src: "screen.mp4",
            link: id,
            scene: "side",
          }),
        );
      }
      at += duration;
    }

    // Track 3: spanning music bed (shortened through)
    const bedId = `bed-${round}`;
    clips.push(
      clip(bedId, 3, 0, 750, {
        kind: "audio",
        src: "music.wav",
        hasAudio: true,
        automation:
          round % 4 === 0
            ? withVolumePoints(
                null,
                [
                  { frame: 0, gain: 0.4 },
                  { frame: 300, gain: 0.4 },
                  { frame: 360, gain: 0.8 },
                  { frame: 700, gain: 0.8 },
                ],
                FPS,
              )
            : null,
      }),
    );

    // Track 4 + 5: linked B-roll pair (also in shortenThrough) spanning ranges
    const brollId = `broll-${round}`;
    const brollStart = 40 + rand(80);
    const brollDur = 250 + rand(200);
    clips.push(
      clip(brollId, 4, brollStart, brollDur, {
        src: "broll.mp4",
        link: brollId,
      }),
    );
    clips.push(
      clip(`${brollId}-a`, 5, brollStart + (rand(3) === 0 ? 30 : 0), brollDur, {
        kind: "audio",
        src: "broll.mp4",
        hasAudio: true,
        link: brollId,
      }),
    );

    // Track 6: graphic title spanning ranges
    clips.push(
      clip(`title-${round}`, 6, 30, 500, {
        kind: "element",
        src: null,
        mediaStart: null,
        text: "Headline",
        title: defaultTitle(FPS),
      }),
    );

    const tracks: Partial<Track>[] = [
      { index: 0, kind: "video", autoSelect: true, syncLock: true },
      { index: 1, kind: "video", autoSelect: true, syncLock: true },
      { index: 2, kind: "audio", autoSelect: true, syncLock: true },
      {
        index: 3,
        kind: "audio",
        autoSelect: rand(4) > 0,
        syncLock: rand(5) > 0,
      },
      {
        index: 4,
        kind: "video",
        autoSelect: rand(4) > 0,
        syncLock: rand(4) > 0,
      },
      {
        index: 5,
        kind: "audio",
        autoSelect: rand(4) > 0,
        syncLock: rand(4) > 0,
        locked: rand(8) === 0,
      },
      { index: 6, kind: "video", autoSelect: true, syncLock: true },
    ];

    const state = timeline(clips, tracks, {
      markers: [
        {
          id: "m1",
          frame: 100,
          duration: 0,
          name: "A",
          note: "",
          color: "blue",
        },
        {
          id: "m2",
          frame: 400,
          duration: 0,
          name: "B",
          note: "",
          color: "green",
        },
      ],
      sources: {
        "camera.mp4": {
          take: { id: "take1", offset: 0 },
          role: "camera",
          size: FRAME_SIZE,
        },
        "screen.mp4": {
          take: { id: "take1", offset: 0 },
          role: "screen",
          size: FRAME_SIZE,
        },
      },
    });

    const ranges: { from: number; to: number }[] = [];
    for (let at = 15 + rand(40); at < 680; at += 15 + rand(65)) {
      const to = at + 5 + rand(30);
      ranges.push({ from: at, to });
      at = to;
    }
    if (ranges.length < 3) continue;

    const shortenThrough = [bedId, brollId, `${brollId}-a`];
    const singleCommands = parse(
      ...ranges.toReversed().map((range): CommandInput => ({
        type: "removeRanges",
        ranges: [range],
        ripple: true,
        shortenThrough,
      })),
    );
    const batchCommand = parse({
      type: "removeRanges",
      ranges,
      ripple: true,
      shortenThrough,
    });

    const seq = captureOutcome(state, singleCommands, {
      frameSize: FRAME_SIZE,
    });
    if (!seq.ok) continue;
    const bat = captureOutcome(state, batchCommand, { frameSize: FRAME_SIZE });
    expect(bat.ok).toBe(true);
    if (!bat.ok) continue;

    expect({ round, result: bat.result }).toEqual({
      round,
      result: seq.result,
    });
    expect({ round, created: bat.created }).toEqual({
      round,
      created: seq.created,
    });
    expect({ round, shortened: bat.shortened }).toEqual({
      round,
      shortened: seq.shortened,
    });
    expect({ round, rippleCuts: bat.rippleCuts }).toEqual({
      round,
      rippleCuts: seq.rippleCuts,
    });
    compared++;
  }
  expect(compared).toBeGreaterThan(50);
});

test("multi-range ripple removeRanges preserves exact TimelineError fields on refusals", () => {
  // 1) Whole clip on autoSelect: false, syncLock: true track -> removes_clips refusal
  const wholeState = timeline(
    [clip("v1", 0, 0, 300), clip("cut1", 1, 50, 20), clip("cut2", 1, 150, 20)],
    [
      { index: 0, kind: "video", autoSelect: true, syncLock: true },
      {
        index: 1,
        kind: "video",
        name: "B-Roll",
        autoSelect: false,
        syncLock: true,
      },
    ],
  );
  const wholeErr = captureOutcome(
    wholeState,
    parse({
      type: "removeRanges",
      ranges: [
        { from: 40, to: 80 },
        { from: 140, to: 180 },
      ],
      ripple: true,
    }),
  );
  expect(wholeErr.ok).toBe(false);
  if (!wholeErr.ok) {
    expect(wholeErr.error.code).toBe("unsupported");
    expect(wholeErr.error.reason).toBe("removes_clips");
    expect(wholeErr.error.clipIds).toEqual(["cut2", "cut1"]);
    expect(wholeErr.error.message).toContain(
      "Would also remove 2 clips on B-Roll. Turn on auto select there, or lift with X.",
    );
  }

  // 2) Linked clip on locked track -> ripple sync refusal
  const lockedLinkState = timeline(
    [
      clip("v1", 0, 0, 300, { link: "lk" }),
      clip("a1", 1, 0, 300, { kind: "audio", link: "lk" }),
    ],
    [
      { index: 0, kind: "video", autoSelect: true, syncLock: true },
      {
        index: 1,
        kind: "audio",
        locked: true,
        autoSelect: true,
        syncLock: true,
      },
    ],
  );
  const syncErr = captureOutcome(
    lockedLinkState,
    parse({
      type: "removeRanges",
      ranges: [
        { from: 20, to: 40 },
        { from: 100, to: 120 },
      ],
      ripple: true,
    }),
  );
  expect(syncErr.ok).toBe(false);
  if (!syncErr.ok) {
    expect(syncErr.error.code).toBe("unsupported");
    expect(syncErr.error.track).toBe(1);
    expect(syncErr.error.reason).toBe("locked");
    expect(syncErr.error.message).toContain(
      "Clip a1 is on a locked track, so the ripple cannot preserve sync.",
    );
  }

  // 3) Linked clip on sync-lock-off track -> sync-lock-off refusal
  const syncOffState = timeline(
    [
      clip("v1", 0, 0, 300, { link: "lk" }),
      clip("a1", 1, 0, 300, { kind: "audio", link: "lk" }),
    ],
    [
      { index: 0, kind: "video", autoSelect: true, syncLock: true },
      { index: 1, kind: "audio", autoSelect: false, syncLock: false },
    ],
  );
  const syncOffErr = captureOutcome(
    syncOffState,
    parse({
      type: "removeRanges",
      ranges: [
        { from: 20, to: 40 },
        { from: 100, to: 120 },
      ],
      ripple: true,
    }),
  );
  expect(syncOffErr.ok).toBe(false);
  if (!syncOffErr.ok) {
    expect(syncOffErr.error.code).toBe("unsupported");
    expect(syncOffErr.error.track).toBeUndefined();
    expect(syncOffErr.error.reason).toBeUndefined();
    expect(syncOffErr.error.message).toContain(
      "Clip a1 is on a sync-lock-off track, so the ripple cannot preserve sync.",
    );
  }
});

test("multi-range non-ripple removeRanges lift matches sequential removeRange from last to first", () => {
  let seed = 99;
  const rand = (max: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };

  for (let round = 0; round < 60; round++) {
    const clips: Clip[] = [];
    for (let at = rand(20); at < 900; at += 10 + rand(30)) {
      const duration = 30 + rand(120);
      const id = `c${round}-${clips.length}`;
      if (rand(2) === 0) {
        clips.push(
          clip(id, 0, at, duration, {
            link: id,
            title: rand(4) === 0 ? defaultTitle(FPS) : null,
            region: rand(4) === 0 ? defaultRegion("zoom", FPS) : null,
          }),
        );
        clips.push(
          clip(`${id}-a`, 2, at, duration, {
            kind: "audio",
            src: "talk.mp4",
            hasAudio: true,
            link: id,
          }),
        );
      } else {
        clips.push(clip(id, 1, at, duration));
      }
      at += duration;
    }
    clips.push(
      clip(`bed-${round}`, 3, 0, 950, {
        kind: "audio",
        src: "music.wav",
        hasAudio: true,
      }),
    );

    const tracks: Partial<Track>[] = [
      { index: 0, kind: "video", autoSelect: true, syncLock: true },
      {
        index: 1,
        kind: "video",
        autoSelect: rand(4) > 0,
        syncLock: true,
      },
      { index: 2, kind: "audio", autoSelect: true, syncLock: true },
      {
        index: 3,
        kind: "audio",
        autoSelect: rand(3) > 0,
        locked: rand(6) === 0,
      },
    ];
    const state = timeline(clips, tracks);
    const ranges: { from: number; to: number }[] = [];
    for (let at = 10 + rand(30); at < 880; at += 12 + rand(50)) {
      const to = at + 5 + rand(25);
      ranges.push({ from: at, to });
      at = to;
    }
    if (ranges.length < 3) continue;

    const seq = captureOutcome(
      state,
      parse(
        ...ranges.toReversed().map(({ from, to }): CommandInput => ({
          type: "removeRange",
          from,
          to,
          ripple: false,
        })),
      ),
    );
    const bat = captureOutcome(
      state,
      parse({
        type: "removeRanges",
        ranges,
        ripple: false,
      }),
    );
    expect(bat.ok).toBe(seq.ok);
    if (bat.ok && seq.ok) {
      expect({ round, result: bat.result }).toEqual({
        round,
        result: seq.result,
      });
      expect({ round, created: bat.created }).toEqual({
        round,
        created: seq.created,
      });
      expect({ round, rippleCuts: bat.rippleCuts }).toEqual({
        round,
        rippleCuts: seq.rippleCuts,
      });
    }
  }

  // Protected partner refusal parity (locked vs auto-select-off)
  const protectedLift = timeline(
    [
      clip("v1", 0, 0, 200, { link: "lk" }),
      clip("a1", 1, 0, 200, { kind: "audio", link: "lk" }),
    ],
    [
      { index: 0, kind: "video", autoSelect: true },
      { index: 1, kind: "audio", autoSelect: false },
    ],
  );
  const liftErr = captureOutcome(
    protectedLift,
    parse({
      type: "removeRanges",
      ranges: [
        { from: 20, to: 40 },
        { from: 80, to: 100 },
      ],
      ripple: false,
    }),
  );
  expect(liftErr.ok).toBe(false);
  if (!liftErr.ok) {
    expect(liftErr.error.code).toBe("unsupported");
    expect(liftErr.error.message).toContain(
      "Can't lift the range while linked clip a1 is on auto-select-off track A1.",
    );
  }
});

test("slipRange and slideRange match exact engine admissibility across media, neighbor, linked, transition, speed-ramp, and locked edge cases", () => {
  // 1) Media-bounded + linked with asymmetric handles
  const linkedState = timeline(
    [
      clip("v", 0, 100, 60, {
        mediaStart: 2, // 60 frames before
        sourceDuration: 6, // 180 frames total -> 60 frames after
        link: "lk",
      }),
      clip("a", 1, 100, 60, {
        kind: "audio",
        mediaStart: 1, // 30 frames before (tighter!)
        sourceDuration: 4, // 120 frames total -> 30 frames after (tighter!)
        link: "lk",
      }),
    ],
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "audio" },
    ],
  );
  const v = linkedState.clips.find((c) => c.id === "v")!;
  const slipLinked = slipRange(linkedState, v, true)!;
  expect(slipLinked).toEqual({ min: -30, max: 30 });
  assertRangeMatchesEngine(linkedState, slipLinked, (by) => ({
    type: "slip",
    clipId: "v",
    by,
    linked: true,
  }));

  const slipUnlinked = slipRange(linkedState, v, false)!;
  expect(slipUnlinked).toEqual({ min: -60, max: 60 });
  assertRangeMatchesEngine(linkedState, slipUnlinked, (by) => ({
    type: "slip",
    clipId: "v",
    by,
    linked: false,
  }));

  // 2) Unbounded sourceDuration: null -> max = Infinity
  const openEndState = timeline(
    [clip("open", 0, 0, 60, { mediaStart: 1.5, sourceDuration: null })],
    [{ index: 0, kind: "video" }],
  );
  const openSlip = slipRange(openEndState, openEndState.clips[0]!, true)!;
  expect(openSlip).toEqual({ min: -45, max: Infinity });
  assertRangeMatchesEngine(openEndState, openSlip, (by) => ({
    type: "slip",
    clipId: "open",
    by,
    linked: true,
  }));

  // 3) Locked track (target or linked partner locked) -> { min: 0, max: 0 }
  const lockedPartnerState = timeline(
    [
      clip("v", 0, 50, 60, { mediaStart: 2, sourceDuration: 10, link: "lk" }),
      clip("a", 1, 50, 60, {
        kind: "audio",
        mediaStart: 2,
        sourceDuration: 10,
        link: "lk",
      }),
    ],
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "audio", locked: true },
    ],
  );
  const lockedSlip = slipRange(
    lockedPartnerState,
    lockedPartnerState.clips.find((c) => c.id === "v")!,
    true,
  )!;
  expect(lockedSlip).toEqual({ min: 0, max: 0 });
  assertRangeMatchesEngine(lockedPartnerState, lockedSlip, (by) => ({
    type: "slip",
    clipId: "v",
    by,
    linked: true,
  }));

  // 4) Transition-bounded slip and slide across center, start, and end alignments
  for (const alignment of ["center", "start", "end"] as const) {
    const transition = { kind: "dissolve", duration: 20, alignment } as const;
    const transState = timeline(
      [
        clip("a", 0, 0, 100, {
          mediaStart: 2,
          sourceDuration: 10,
          transitionOut: transition,
        }),
        clip("b", 0, 100, 80, {
          mediaStart: 2,
          sourceDuration: 7,
          transitionIn: transition,
          transitionOut: transition,
        }),
        clip("c", 0, 180, 90, {
          mediaStart: 2,
          sourceDuration: 10,
          transitionIn: transition,
        }),
      ],
      [{ index: 0, kind: "video" }],
    );
    const mid = transState.clips.find((c) => c.id === "b")!;
    const sr = slipRange(transState, mid, true)!;
    assertRangeMatchesEngine(transState, sr, (by) => ({
      type: "slip",
      clipId: "b",
      by,
      linked: true,
    }));
    const slr = slideRange(transState, [mid]);
    assertRangeMatchesEngine(transState, slr, (by) => ({
      type: "slide",
      clipIds: ["b"],
      by,
    }));
  }

  // 5) Neighbor-bounded slide (gaps, adjacent neighbors, linked neighbors, locked neighbor)
  const slideState = timeline(
    [
      clip("prev", 0, 0, 50, {
        mediaStart: 1,
        sourceDuration: 4, // 120 frames total -> 40 frames after out
        link: "p",
      }),
      clip("prev-a", 1, 0, 50, {
        kind: "audio",
        mediaStart: 1,
        sourceDuration: 3.5, // 105 frames -> 25 frames after out (tighter!)
        link: "p",
      }),
      clip("mid", 0, 50, 40, { link: "m" }),
      clip("mid-a", 1, 50, 40, { kind: "audio", link: "m" }),
      clip("next", 0, 120, 60), // 30-frame gap on video!
      clip("next-a", 1, 90, 60, {
        kind: "audio",
        mediaStart: 0.5, // 15 frames before in (tighter!)
        sourceDuration: 10,
      }),
    ],
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "audio" },
    ],
  );
  const midSlide = slideRange(slideState, [
    slideState.clips.find((c) => c.id === "mid")!,
  ]);
  expect(midSlide).toEqual({ min: -15, max: 25 });
  assertRangeMatchesEngine(slideState, midSlide, (by) => ({
    type: "slide",
    clipIds: ["mid"],
    by,
  }));

  // 6) Speed-ramped clip slipRange & slideRange
  const rampedBase = timeline(
    [
      clip("left", 0, 0, 60, { mediaStart: 2, sourceDuration: 10 }),
      clip("ramped", 0, 60, 120, { mediaStart: 3, sourceDuration: 15 }),
      clip("right", 0, 180, 60, { mediaStart: 2, sourceDuration: 10 }),
    ],
    [{ index: 0, kind: "video" }],
  );
  const rampedState = apply(
    rampedBase,
    CommandSchema.parse({
      type: "setSpeed",
      clipId: "ramped",
      points: [
        { frame: 0, speed: 1, ease: "linear" },
        { frame: 60, speed: 2, ease: "linear" },
        { frame: 119, speed: 1, ease: "linear" },
      ],
    }),
  );
  const rampedClip = rampedState.clips.find((c) => c.id === "ramped")!;
  const rampedSlip = slipRange(rampedState, rampedClip, true)!;
  assertRangeMatchesEngine(rampedState, rampedSlip, (by) => ({
    type: "slip",
    clipId: "ramped",
    by,
    linked: true,
  }));
  const rampedSlide = slideRange(rampedState, [rampedClip]);
  assertRangeMatchesEngine(rampedState, rampedSlide, (by) => ({
    type: "slide",
    clipIds: ["ramped"],
    by,
  }));

  // 7) Slip/slide refusal messages match exact boundary
  const overSlip = captureOutcome(
    linkedState,
    parse({ type: "slip", clipId: "v", by: 50, linked: true }),
  );
  expect(overSlip.ok).toBe(false);
  if (!overSlip.ok) {
    expect(overSlip.error.code).toBe("out_of_bounds");
    expect(overSlip.error.message).toContain(
      "can slip at most 30 frames later in its source",
    );
  }
});

test("100-command applyAll batch matches step-by-step apply across clips, scenes, startRefs, markers, and errors", () => {
  const clips: Clip[] = [];
  for (let i = 0; i < 120; i++) {
    const start = i * 60;
    clips.push(
      clip(`cam-${i}`, 0, start, 55, {
        src: "camera.mp4",
        mediaStart: 1,
        sourceDuration: 30,
        link: `pair-${i}`,
        scene: "camera",
        ...(i === 10 && {
          startRef: { clipId: "cam-9", offset: 5 },
        }),
      }),
    );
    clips.push(
      clip(`scr-${i}`, 1, start, 55, {
        src: "screen.mp4",
        mediaStart: 1,
        sourceDuration: 30,
        link: `pair-${i}`,
        scene: "camera",
      }),
    );
    clips.push(
      clip(`aud-${i}`, 2, start, 55, {
        kind: "audio",
        src: "camera.mp4",
        mediaStart: 1,
        sourceDuration: 30,
        hasAudio: true,
        link: `pair-${i}`,
      }),
    );
  }
  const initial = timeline(
    clips,
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "video" },
      { index: 2, kind: "audio" },
    ],
    {
      sources: {
        "camera.mp4": {
          take: { id: "t1", offset: 0 },
          role: "camera",
          size: FRAME_SIZE,
        },
        "screen.mp4": {
          take: { id: "t1", offset: 0 },
          role: "screen",
          size: FRAME_SIZE,
        },
      },
    },
  );

  const inputs: CommandInput[] = [];
  for (let i = 0; i < 30; i++) {
    inputs.push({
      type: "setClip",
      clipId: `aud-${i}`,
      volume: 0.5 + (i % 5) * 0.1,
      label: `Line ${i}`,
    });
  }
  for (let i = 30; i < 55; i++) {
    inputs.push({
      type: "trim",
      clipId: `cam-${i}`,
      edge: "end",
      to: i * 60 + 50,
      ripple: false,
      linked: true,
    });
  }
  for (let i = 55; i < 80; i++) {
    inputs.push({
      type: "move",
      clipIds: [`cam-${i}`],
      by: 2,
      trackBy: 0,
      linked: true,
    });
  }
  for (let i = 80; i < 100; i++) {
    inputs.push({
      type: "split",
      clipIds: [`cam-${i}`],
      at: i * 60 + 25,
    });
  }
  // Also mix in scene change, marker, source grade, and startRef-breaking move
  inputs.push(
    { type: "setScene", from: 0, to: 115, scene: "side" },
    { type: "setMarker", id: "m-end", frame: 120, name: "Chapter" },
    {
      type: "setSourceGrade",
      src: "camera.mp4",
      grade: { adjust: { exposure: 0.25 } },
    },
    { type: "move", clipIds: ["cam-10"], by: 2, trackBy: 0, linked: false },
  );

  const commands = parse(...inputs);
  const batchCreated: [string, ClipOrigin][] = [];
  const batchObserved: number[] = [];
  const batchResult = applyAll(initial, commands, {
    newId: countingIds,
    frameSize: FRAME_SIZE,
    onCreate: (id, origin) => batchCreated.push([id, origin]),
    onApply: (_before, after) => batchObserved.push(after.clips.length),
  });

  // Step-by-step reference using single-command applyAll (1 command per call, no shared BatchState)
  const stepCreated: [string, ClipOrigin][] = [];
  const stepObserved: number[] = [];
  let stepState = initial;
  for (const command of commands) {
    stepState = applyAll(stepState, [command], {
      newId: countingIds,
      frameSize: FRAME_SIZE,
      onCreate: (id, origin) => stepCreated.push([id, origin]),
      onApply: (_before, after) => stepObserved.push(after.clips.length),
    });
  }

  expect(batchResult).toEqual(stepState);
  expect(batchCreated).toEqual(stepCreated);
  expect(batchObserved).toEqual(stepObserved);

  // Mid-batch failure reports exact command index and leaves input untouched
  const failingCommands = parse(
    { type: "setClip", clipId: "aud-0", label: "Before fail" },
    { type: "setClip", clipId: "aud-1", label: "Still ok" },
    { type: "setClip", clipId: "does-not-exist", label: "Boom" },
  );
  const fail = captureOutcome(initial, failingCommands, {
    frameSize: FRAME_SIZE,
  });
  expect(fail.ok).toBe(false);
  if (!fail.ok) {
    expect(fail.error.code).toBe("not_found");
    expect(fail.error.command).toBe(2);
    expect(fail.error.message).toContain("Command 3 (setClip):");
  }
});

test("removeRanges with linked shortened clips and non-rippling tracks matches sequential removeRanges", () => {
  // Linked pair where both span ranges and a third linked partner sits later, plus a locked track
  const state = timeline(
    [
      clip("take-1", 0, 0, 300, { link: "t1" }),
      clip("take-1a", 1, 0, 300, { kind: "audio", link: "t1" }),
      clip("broll-v", 2, 10, 260, { src: "broll.mp4", link: "br" }),
      clip("broll-a", 3, 10, 260, {
        kind: "audio",
        src: "broll.mp4",
        link: "br",
      }),
      clip("broll-tail", 3, 270, 30, {
        kind: "audio",
        src: "broll.mp4",
        link: "br",
      }),
      clip("graphic", 4, 0, 300, {
        kind: "image",
        src: "still.png",
        mediaStart: null,
        link: "gfx",
      }),
      clip("graphic-a", 5, 180, 100, {
        kind: "audio",
        src: "sting.wav",
        link: "gfx",
      }),
      clip("locked-bed", 6, 0, 300, { kind: "audio", src: "bed.wav" }),
    ],
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "audio" },
      { index: 2, kind: "video" },
      { index: 3, kind: "audio" },
      { index: 4, kind: "video" },
      { index: 5, kind: "audio" },
      {
        index: 6,
        kind: "audio",
        locked: true,
        autoSelect: false,
        syncLock: false,
      },
    ],
  );
  const ranges = [
    { from: 30, to: 50 },
    { from: 110, to: 130 },
    { from: 200, to: 220 },
  ];
  const shortenThrough = ["broll-v", "broll-a", "broll-tail"];
  const seq = captureOutcome(
    state,
    parse(
      ...ranges.toReversed().map((r): CommandInput => ({
        type: "removeRanges",
        ranges: [r],
        ripple: true,
        shortenThrough,
      })),
    ),
  );
  const bat = captureOutcome(
    state,
    parse({
      type: "removeRanges",
      ranges,
      ripple: true,
      shortenThrough,
    }),
  );
  expect(bat).toEqual(seq);
});

test("applyAll preserves locked-track no-op semantics and dynamic scene updates across moves", () => {
  const state = timeline(
    [
      clip("cam", 0, 0, 60, {
        src: "camera.mp4",
        link: "pair",
        scene: "side",
      }),
      clip("scr", 1, 0, 60, {
        src: "screen.mp4",
        link: "pair",
        scene: "side",
      }),
      clip("locked-clip", 2, 0, 60, { label: "Keep" }),
    ],
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "video" },
      { index: 2, kind: "video", locked: true },
    ],
    {
      sources: {
        "camera.mp4": {
          take: { id: "t1", offset: 0 },
          role: "camera",
          size: FRAME_SIZE,
        },
        "screen.mp4": {
          take: { id: "t1", offset: 0 },
          role: "screen",
          size: FRAME_SIZE,
        },
      },
    },
  );
  // First command sets label on cam (scene placed), second is a no-op on locked track,
  // third moves screen out of overlap (camera must revert to full frame), fourth moves it back.
  const commands = parse(
    { type: "setClip", clipId: "cam", label: "Main" },
    { type: "setClip", clipId: "locked-clip", label: "Keep" },
    { type: "move", clipIds: ["scr"], by: 100, trackBy: 0, linked: false },
    { type: "move", clipIds: ["scr"], by: -100, trackBy: 0, linked: false },
  );
  const batchOut = applyAll(state, commands, { frameSize: FRAME_SIZE });
  let stepOut = state;
  for (const cmd of commands) {
    stepOut = applyAll(stepOut, [cmd], { frameSize: FRAME_SIZE });
  }
  expect(batchOut).toEqual(stepOut);

  // Moving screen away alone must change cam placement to full-frame camera
  const movedAway = applyAll(state, commands.slice(0, 3), {
    frameSize: FRAME_SIZE,
  });
  const camAway = movedAway.clips.find((c) => c.id === "cam")!;
  const camTogether = batchOut.clips.find((c) => c.id === "cam")!;
  expect(camAway.x).toBeNull();
  expect(camTogether.x).not.toBeNull();

  // Real change on locked track inside a batch must still refuse with locked
  const lockedFail = captureOutcome(
    state,
    parse(
      { type: "setClip", clipId: "cam", label: "Main" },
      { type: "setClip", clipId: "locked-clip", label: "Changed" },
    ),
    { frameSize: FRAME_SIZE },
  );
  expect(lockedFail.ok).toBe(false);
  if (!lockedFail.ok) {
    expect(lockedFail.error.code).toBe("locked");
    expect(lockedFail.error.command).toBe(1);
    expect(lockedFail.error.track).toBe(2);
  }
});

test("deferred scene flushes never mutate all-no-op batches or Command 0 and flush before setSpeed and version switches", () => {
  const unplaced = timeline(
    [
      clip("cam", 0, 0, 60, {
        src: "camera.mp4",
        mediaStart: 0,
        sourceDuration: 10,
        link: "pair",
        scene: "side",
      }),
      clip("scr", 1, 0, 60, {
        src: "screen.mp4",
        mediaStart: 0,
        sourceDuration: 10,
        link: "pair",
        scene: "side",
      }),
    ],
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "video" },
    ],
    {
      sources: {
        "camera.mp4": {
          take: { id: "t1", offset: 0 },
          role: "camera",
          size: FRAME_SIZE,
        },
        "screen.mp4": {
          take: { id: "t1", offset: 0 },
          role: "screen",
          size: FRAME_SIZE,
        },
      },
    },
  );

  // 1) All-no-op multi-command batch starting with a flush-triggering command must return input unchanged.
  const noopBatch = parse(
    { type: "trim", clipId: "cam", edge: "end", to: 60, ripple: true },
    { type: "trim", clipId: "scr", edge: "start", to: 0, ripple: true },
  );
  expect(applyAll(unplaced, noopBatch, { frameSize: FRAME_SIZE })).toBe(
    unplaced,
  );

  // 2) Command 0 (freeze) on an unplaced timeline must match step-by-step applyAll (no pre-Command-0 flush).
  const freezeBatch = parse(
    { type: "freeze", clipId: "cam", at: 10 },
    { type: "setClip", clipId: "scr", label: "Screen" },
  );
  const freezeBatchOut = applyAll(unplaced, freezeBatch, {
    newId: countingIds,
    frameSize: FRAME_SIZE,
  });
  let freezeStepOut = unplaced;
  for (const cmd of freezeBatch) {
    freezeStepOut = applyAll(freezeStepOut, [cmd], {
      newId: countingIds,
      frameSize: FRAME_SIZE,
    });
  }
  expect(freezeBatchOut).toEqual(freezeStepOut);

  // 3) Switching version to a take with no source role after moving screen away must flush scenes first.
  const withVersions = applyAll(
    unplaced,
    parse({
      type: "addVersion",
      clipId: "cam",
      version: { name: "Alt", src: "alt.mp4" },
    }),
    { frameSize: FRAME_SIZE },
  );
  // Start with active camera.mp4 (index 0) placed side-by-side (non-null x), move screen away
  // (cam should revert to full-frame x: null), then switch cam to alt.mp4 (no role in sources).
  const placedOnCam = applyAll(
    withVersions,
    parse({ type: "setVersion", clipId: "cam", version: 0 }),
    { frameSize: FRAME_SIZE },
  );
  expect(placedOnCam.clips.find((c) => c.id === "cam")!.x).not.toBeNull();
  const versionBatch = parse(
    { type: "move", clipIds: ["scr"], by: 120, trackBy: 0, linked: false },
    { type: "setVersion", clipId: "cam", version: 1 },
  );
  const versionBatchOut = applyAll(placedOnCam, versionBatch, {
    frameSize: FRAME_SIZE,
  });
  let versionStepOut = placedOnCam;
  for (const cmd of versionBatch) {
    versionStepOut = applyAll(versionStepOut, [cmd], { frameSize: FRAME_SIZE });
  }
  expect(versionBatchOut).toEqual(versionStepOut);
  expect(versionBatchOut.clips.find((c) => c.id === "cam")!.x).toBeNull();

  // 4) setSpeed lengthening after a scene-overlap move flushes scenes before samePiece check.
  const speedBase = timeline(
    [
      clip("cam-1", 0, 0, 60, {
        src: "camera.mp4",
        mediaStart: 0,
        sourceDuration: 10,
        link: "p1",
        scene: "side",
      }),
      clip("scr-1", 1, 0, 60, {
        src: "screen.mp4",
        mediaStart: 0,
        sourceDuration: 10,
        link: "p1",
        scene: "side",
      }),
      clip("cam-2", 0, 60, 60, {
        src: "camera.mp4",
        mediaStart: 2,
        sourceDuration: 10,
        scene: "side",
      }),
    ],
    [
      { index: 0, kind: "video" },
      { index: 1, kind: "video" },
    ],
    {
      sources: {
        "camera.mp4": {
          take: { id: "t1", offset: 0 },
          role: "camera",
          size: FRAME_SIZE,
        },
        "screen.mp4": {
          take: { id: "t1", offset: 0 },
          role: "screen",
          size: FRAME_SIZE,
        },
      },
    },
  );
  const speedPlaced = applyAll(
    speedBase,
    parse({ type: "setClip", clipId: "cam-1", label: "Start" }),
    { frameSize: FRAME_SIZE },
  );
  const speedBatch = parse(
    { type: "move", clipIds: ["scr-1"], by: 200, trackBy: 0, linked: false },
    { type: "setSpeed", clipId: "cam-1", speed: 0.5 },
  );
  const speedBatchOut = applyAll(speedPlaced, speedBatch, {
    frameSize: FRAME_SIZE,
  });
  let speedStepOut = speedPlaced;
  for (const cmd of speedBatch) {
    speedStepOut = applyAll(speedStepOut, [cmd], { frameSize: FRAME_SIZE });
  }
  expect(speedBatchOut).toEqual(speedStepOut);
});
