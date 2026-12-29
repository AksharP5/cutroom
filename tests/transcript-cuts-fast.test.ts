import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLevels } from "../src/server/media/levels";
import { encodePeaks, peakSampleRate } from "../src/server/media/peaks";
import { transcriptsReply } from "../src/server/mcp/transcriptReply";
import { scriptLines, wordRuns } from "../src/client/components/scriptLines";
import { CutWordsSchema } from "../src/shared/project";
import { apply } from "../src/shared/timeline/apply";
import {
  ClipSchema,
  CommandSchema,
  TimelineSchema,
  type Clip,
  type Timeline,
} from "../src/shared/timeline/schema";
import {
  cutCommands,
  cutEdges,
  cutMarks,
  restoreCommands,
  tightenCommands,
  transcriptView,
  type PlayedTranscript,
} from "../src/server/transcript/cuts";
import type { CutNote } from "../src/server/transcript/cutNotes";

const FPS = { num: 30, den: 1 } as const;

function makeClip(
  overrides: Partial<Clip> &
    Pick<Clip, "id" | "kind" | "track" | "start" | "duration">,
): Clip {
  return ClipSchema.parse({
    src: null,
    mediaStart: null,
    sourceDuration: null,
    playbackRate: 1,
    hasAudio: overrides.kind !== "element",
    volume: 1,
    enabled: true,
    opacity: 1,
    startRef: null,
    label: overrides.id,
    link: null,
    fadeIn: 0,
    fadeOut: 0,
    ...overrides,
  });
}

function makeTimeline(
  duration: number,
  clips: Clip[],
  lockedTracks: readonly number[] = [],
): Timeline {
  const locked = new Set(lockedTracks);
  const trackKinds = new Map<number, "video" | "audio">();
  for (const clip of clips) {
    if (!trackKinds.has(clip.track))
      trackKinds.set(clip.track, clip.kind === "audio" ? "audio" : "video");
  }
  const tracks = [...trackKinds.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, kind]) => ({
      index,
      kind,
      name: `${kind === "video" ? "V" : "A"}${index + 1}`,
      locked: locked.has(index),
      enabled: true,
      muted: false,
      solo: false,
      autoSelect: true,
      syncLock: true,
    }));
  return TimelineSchema.parse({
    fps: FPS,
    duration,
    tracks,
    clips,
    markers: [],
    range: { in: null, out: null },
  });
}

function applyAll(
  timeline: Timeline,
  commands: ReturnType<typeof restoreCommands>,
) {
  let state = timeline;
  for (const command of commands) {
    state = apply(state, CommandSchema.parse(command));
  }
  return state;
}

test("Script only waits for a waveform when a gap could be shortened", () => {
  const timeline = makeTimeline(60, [
    makeClip({
      id: "mic",
      kind: "audio",
      track: 1,
      src: "mic.wav",
      start: 0,
      duration: 60,
      mediaStart: 0,
      sourceDuration: 2,
    }),
  ]);
  const script = (start: number): PlayedTranscript => ({
    id: "voice",
    mediaPath: "mic.wav",
    sourceFile: "index.html",
    files: new Map(),
    language: "en",
    createdAt: "",
    words: [
      { id: "a", text: "I", start: 0, end: 0.2 },
      { id: "b", text: "have", start, end: 0.85 },
    ],
  });
  const building = { missing: "peaks building" };
  expect(
    transcriptView(script(0.25), timeline, building).checkingPauses,
  ).toBeUndefined();
  const gap = script(0.52);
  expect(transcriptView(gap, timeline, building).checkingPauses).toBe(true);
  const heard = transcriptView(gap, timeline, {
    levels: { duration: 2, peak: () => -9 },
  });
  expect(heard.words[1]?.soundBefore).toBe(true);
  expect(heard.checkingPauses).toBeUndefined();
});

test("Script edits leave later repeats of a loop intact", () => {
  const mic = makeClip({
    id: "mic",
    kind: "audio",
    track: 1,
    src: "mic.wav",
    start: 0,
    duration: 150,
    mediaStart: 1,
    sourceDuration: 3,
    loop: true,
  });
  const script: PlayedTranscript = {
    id: "voice",
    mediaPath: "mic.wav",
    sourceFile: "index.html",
    files: new Map(),
    language: "en",
    createdAt: "",
    words: [
      { id: "lead", text: "Earlier", start: 0.4, end: 0.8 },
      { id: "a", text: "I", start: 1.1, end: 1.3 },
      { id: "b", text: "have", start: 1.62, end: 1.84 },
    ],
  };
  const loop = makeTimeline(150, [mic]);
  const view = transcriptView(script, loop);
  expect(
    scriptLines(view, "Cuts", false).words.map(({ id, timelineStart }) => [
      id,
      timelineStart,
    ]),
  ).toEqual([
    ["a", 0.1],
    ["b", 0.62],
    ["a", 2.1],
    ["b", 2.62],
    ["a", 4.1],
    ["b", 4.62],
  ]);
  const partial = makeTimeline(36, [{ ...mic, duration: 36, playbackRate: 2 }]);
  const replay = scriptLines(
    transcriptView(script, partial),
    "Cuts",
    false,
  ).words;
  expect(replay.map(({ id }) => id)).toEqual(["a", "b", "a"]);
  expect(replay[2]).toMatchObject({
    replay: true,
    timelineStart: 1.05,
    timelineEnd: 1.15,
  });
  const tighten = (timeline: Timeline) =>
    tightenCommands(script, timeline, 0.25, undefined, undefined, ["ending"]);
  // Two later passes play both words inside what looks like 4.16 s of trailing silence.
  expect(() => tighten(loop)).toThrow("separate timeline clip for each repeat");
  expect(() =>
    restoreCommands(script, loop, new Set(["lead"]), () => "copy"),
  ).toThrow("loop");

  // The 0.36 s after "have" includes a second "I".
  const short = makeTimeline(69, [{ ...mic, duration: 69 }]);
  const late = {
    ...script,
    words: [
      script.words[1]!,
      { id: "b", text: "have", start: 2.75, end: 2.94 },
    ],
  };
  expect(() => cutCommands(late, short, new Set(["b"]))).toThrow("loop");

  const long = makeTimeline(1_800_000, [
    { ...mic, duration: 1_800_000, mediaStart: 2.75 },
  ]);
  const limited = transcriptView(late, long);
  expect(limited.firstPassOnly).toBe(true);
  expect(limited.clips[0]?.words).toEqual([1]);

  // The loop flag alone is harmless. At half speed these four seconds play one pass.
  const once = makeTimeline(120, [
    { ...mic, duration: 120, playbackRate: 0.5 },
  ]);
  expect(tighten(once).removed.at(-1)?.to).toBe(120);
  const intro = makeTimeline(174, [
    { ...mic, id: "intro", mediaStart: 0, duration: 24 },
    { ...mic, start: 24 },
  ]);
  const earlier = cutCommands(script, intro, new Set(["lead"]));
  expect(earlier.removed.at(-1)?.to).toBe(24);
  expect(() => cutCommands(script, intro, new Set(["lead", "b"]))).toThrow(
    "loop",
  );
});

test("a pause checks only the parts of a loop heard between the words", async () => {
  const pcm = new Int16Array(3 * peakSampleRate);
  pcm.fill(10_000, 2.85 * peakSampleRate, 2.87 * peakSampleRate);
  const path = join(tmpdir(), `gap-${crypto.randomUUID()}.peaks`);
  await Bun.write(path, await encodePeaks(new Response(pcm).body!));
  try {
    const levels = await readLevels(path);
    const script: PlayedTranscript = {
      id: "voice",
      mediaPath: "voice.wav",
      sourceFile: "index.html",
      files: new Map(),
      language: "en",
      createdAt: "",
      words: [
        { id: "a", text: "I", start: 0.1, end: 0.3 },
        { id: "b", text: "have", start: 0.62, end: 0.84 },
      ],
    };
    const mic = makeClip({
      id: "voice",
      kind: "audio",
      track: 0,
      src: script.mediaPath,
      start: 0,
      duration: 30,
      mediaStart: 0,
      sourceDuration: 3,
    });
    const under = (mediaStart: number, playbackRate = 1) =>
      makeTimeline(30, [
        mic,
        {
          ...mic,
          id: "repeat",
          track: 1,
          start: 9,
          duration: 10,
          loop: true,
          mediaStart,
          playbackRate,
        },
      ]);
    const gap = (start: number) =>
      transcriptView(script, under(start), { levels }).words[1]!;
    // The checked middle of the 0.32 s gap wraps. The burst 10 ms into
    // the next pass is audible. Move the In point and it falls outside.
    expect(gap(2.84).soundBefore).toBe(true);
    expect(gap(2.8).soundBefore).toBeUndefined();
    // At double speed the checked window includes a complete pass.
    expect(
      tightenCommands(script, under(2.84, 2), 0.25, undefined, levels).removed,
    ).toEqual([]);
  } finally {
    await Bun.file(path).delete();
  }
});

test("omitted words seek to clip edges even when the edit skips minutes of source", () => {
  const take = {
    src: "mic.mkv",
    kind: "audio",
    track: 1,
    sourceDuration: 400,
  } as const;
  const timeline = makeTimeline(189, [
    makeClip({
      ...take,
      id: "opening",
      start: 0,
      duration: 129,
      mediaStart: 8,
    }),
    makeClip({
      ...take,
      id: "return",
      start: 129,
      duration: 60,
      mediaStart: 340,
    }),
  ]);
  const view = transcriptView(
    {
      id: "voice",
      mediaPath: take.src,
      files: new Map(),
      sourceFile: "index.html",
      language: "en",
      createdAt: "",
      words: [
        { id: "head", text: "head", start: 2, end: 3 },
        { id: "yes", text: "yes", start: 8.3, end: 9 },
        { id: "and", text: "and", start: 338.521, end: 338.8 },
        { id: "go", text: "go", start: 340.5, end: 340.75 },
        { id: "tail", text: "tail", start: 376, end: 377 },
      ],
    },
    { ...timeline, fps: { num: 60, den: 1 } },
  );
  expect(
    view.words.map(({ timelineStart, cutAt }) => [timelineStart, cutAt]),
  ).toEqual([
    [null, 0],
    [0.3, undefined],
    [null, 2.15],
    [2.65, undefined],
    [null, 3.15],
  ]);

  // Ask agent gives the same clip edge, even when there is room tone after "yes".
  const wordsAt = (from: number) => {
    const [reply] = transcriptsReply(
      { transcripts: [view], unreadable: [] },
      { detail: "words", from, to: from + 0.01 },
    ).transcripts;
    return reply && "words" in reply && reply.words.map(({ id }) => id);
  };
  expect(wordsAt(0)).toEqual(["head"]);
  expect(wordsAt(1)).toEqual([]);
  expect(wordsAt(2.15)).toEqual(["and"]);
  expect(wordsAt(3.15)).toEqual(["tail"]);
});

test("a caption ends at the first audible reply even when the speaker's lines were reordered", () => {
  const mic = {
    kind: "audio",
    track: 0,
    src: "mic.wav",
    duration: 30,
    sourceDuration: 3,
  } as const;
  const reply = {
    ...mic,
    track: 1,
    src: "guest.wav",
    mediaStart: 0,
    duration: 6,
  };
  const timeline = makeTimeline(150, [
    makeClip({ ...mic, id: "second", start: 60, mediaStart: 0 }),
    makeClip({ ...mic, id: "third", start: 120, mediaStart: 1 }),
    makeClip({ ...mic, id: "first", start: 0, mediaStart: 2 }),
    makeClip({ ...reply, id: "disabled", start: 30, enabled: false }),
    makeClip({ ...reply, id: "later", start: 48 }),
    makeClip({ ...reply, id: "reply", start: 36 }),
  ]);
  const view = transcriptView(
    {
      id: "voice",
      mediaPath: mic.src,
      sourceFile: "index.html",
      files: new Map(),
      language: "en",
      createdAt: "",
      words: [
        { id: "a", text: "We're", start: 0, end: 0.9 },
        { id: "b", text: "back.", start: 1, end: 1.9 },
        { id: "c", text: "Ready?", start: 2, end: 2.9 },
      ],
    },
    timeline,
  );
  expect(view.words.map((word) => word.cutAwayAt)).toEqual([
    undefined,
    undefined,
    1.2,
  ]);
});

test("Script follows sound cuts, places a split word once and times every replay", () => {
  const take = {
    src: "take.mp4",
    track: 1,
    kind: "audio",
    sourceDuration: 10,
  } as const;
  const timeline = makeTimeline(150, [
    makeClip({
      ...take,
      id: "picture",
      track: 0,
      kind: "video",
      hasAudio: false,
      start: 0,
      duration: 120,
      mediaStart: 0,
    }),
    makeClip({ ...take, id: "tag", start: 120, duration: 30, mediaStart: 1 }),
    makeClip({ ...take, id: "start", start: 0, duration: 30, mediaStart: 0 }),
    makeClip({ ...take, id: "middle", start: 30, duration: 60, mediaStart: 1 }),
    makeClip({ ...take, id: "quiet", start: 90, duration: 30, mediaStart: 3 }),
  ]);
  const view = transcriptView(
    {
      id: "take",
      language: "en",
      createdAt: "",
      mediaPath: take.src,
      files: new Map(),
      sourceFile: "index.html",
      words: [
        { id: "one", text: "one", start: 0.1, end: 0.6 },
        { id: "two", text: "two", start: 0.8, end: 1.2 },
        { id: "three", text: "three", start: 2.1, end: 2.6 },
      ],
    },
    timeline,
  );
  const { lines, words } = scriptLines(view, "Cuts");
  expect(
    lines.map((line) => [
      line.clip?.id,
      line.start,
      line.words.map((word) => word.text),
    ]),
  ).toEqual([
    ["start", 0, ["one"]],
    ["middle", 1, ["two", "three"]],
    ["quiet", 3, []],
    ["tag", 4, ["two"]],
  ]);
  expect(words.map((word) => [word.timelineStart, word.timelineEnd])).toEqual([
    [0.1, 0.6],
    [0.8, 1.2],
    [2.1, 2.6],
    [4, 4.2],
  ]);
  expect(scriptLines(view, "Paragraphs").words).toEqual(words);
});

test("a long uncut take breaks rows after sentences, or at its longest pauses", () => {
  const take = (text: (index: number) => string) =>
    Array.from({ length: 300 }, (_, index) => ({
      id: `w${index}`,
      index,
      text: text(index),
      start: index + (index % 50 === 0 ? 0.4 : 0),
      end: index + 0.9,
      cut: false,
      timelineStart: index,
      timelineEnd: index + 0.9,
    }));
  const spoken = take((index) => (index % 17 === 16 ? "end." : "word"));
  const sentences = wordRuns(spoken);
  expect(sentences.length).toBeGreaterThan(2);
  for (const run of sentences.slice(0, -1))
    expect(run.at(-1)!.text).toBe("end.");
  expect(sentences.flat()).toEqual(spoken);

  const unpunctuated = wordRuns(take(() => "word"));
  expect(unpunctuated.map((run) => run[0]!.id)).toEqual(["w0", "w100", "w200"]);
});

test("a removed sentence stays beside the kept one and never counts toward the edit", () => {
  const view = transcriptView(
    {
      id: "take",
      mediaPath: "take.wav",
      sourceFile: "index.html",
      language: "en",
      createdAt: "",
      files: new Map(),
      words: ["Um.", "Wait.", "No.", "Go."].map((text, i) => ({
        id: `w${i}`,
        text,
        start: i,
        end: i + 0.9,
      })),
    },
    makeTimeline(
      60,
      [1, 3].map((mediaStart, i) =>
        makeClip({
          id: `clip-${i}`,
          track: 1,
          kind: "audio",
          src: "take.wav",
          sourceDuration: 4,
          start: i * 30,
          duration: 30,
          mediaStart,
        }),
      ),
    ),
  );
  for (const layout of ["Cuts", "Paragraphs"] as const) {
    const full = scriptLines(view, layout, true);
    const edit = scriptLines(view, layout, false);
    expect(full.playing).toBe(2);
    expect(edit.playing).toBe(2);
    expect(
      full.lines.map((line) => line.words.map((word) => word.text)),
    ).toEqual([["Um.", "Wait.", "No."], ["Go."]]);
    expect(edit.words.map((word) => word.text)).toEqual(["Wait.", "Go."]);
  }
});

test("tight, unpunctuated speech breaks at cuts, preferring pauses left out of the edit", () => {
  const clips = Array.from({ length: 17 }, (_, i) =>
    makeClip({
      id: `take-${i}`,
      track: 1,
      kind: "audio",
      src: "take.wav",
      sourceDuration: 60,
      start: i * 72,
      duration: 72,
      mediaStart: i * 2.4 + (i >= 3 ? 2 : 0),
    }),
  );
  const view = transcriptView(
    {
      id: "take",
      language: "en",
      createdAt: "",
      mediaPath: "take.wav",
      files: new Map(),
      sourceFile: "index.html",
      words: clips.flatMap((clip, i) =>
        Array.from({ length: 12 }, (_, j) => ({
          id: `${i}:${j}`,
          text: "word",
          start: clip.mediaStart! + j * 0.2,
          end: clip.mediaStart! + j * 0.2 + 0.15,
        })),
      ),
    },
    makeTimeline(17 * 72, clips),
  );
  const { lines } = scriptLines(view, "Paragraphs");
  expect(lines.length).toBeGreaterThan(2);
  expect(lines.length).toBeLessThan(17);
  expect(lines[1]!.words[0]!.id).toBe("3:0");
  for (const line of lines) expect(line.words[0]!.id).toMatch(/:0$/);
  const uncut = transcriptView(
    {
      ...view,
      files: new Map(),
      words: view.words
        .slice(0, 120)
        .map((word, i) => ({ ...word, start: i * 0.2, end: i * 0.2 + 0.15 })),
    },
    makeTimeline(720, [{ ...clips[0]!, duration: 720 }]),
  );
  expect(scriptLines(uncut, "Paragraphs").lines).toHaveLength(1);
});

test("cutCommands and restoreCommands handle overlapping pieces, razors in pauses, and unsorted words", () => {
  const words = [
    { id: "w3", text: "four", start: 4.1, end: 4.6 },
    { id: "w0", text: "one", start: 0.2, end: 0.7 },
    { id: "w2", text: "three", start: 2.2, end: 2.8 },
    { id: "w1", text: "two", start: 1.0, end: 1.5 },
    { id: "w4", text: "five", start: 5.0, end: 5.5 },
  ];
  // Cold open repeats w1..w2 before the main take, and a razor splits the main take inside a pause.
  const base = makeTimeline(300, [
    makeClip({
      id: "cold",
      kind: "audio",
      track: 2,
      start: 0,
      duration: 60,
      src: "take.mp4",
      mediaStart: 0.9,
      sourceDuration: 10,
      hasAudio: true,
    }),
    makeClip({
      id: "take-v",
      kind: "video",
      track: 0,
      start: 60,
      duration: 210,
      src: "take.mp4",
      mediaStart: 0,
      sourceDuration: 10,
      hasAudio: false,
      link: "lk-1",
    }),
    makeClip({
      id: "take-a",
      kind: "audio",
      track: 1,
      start: 60,
      duration: 210,
      src: "take.mp4",
      mediaStart: 0,
      sourceDuration: 10,
      hasAudio: true,
      link: "lk-1",
    }),
    makeClip({
      id: "bed",
      kind: "audio",
      track: 3,
      start: 60,
      duration: 210,
      src: "bed.m4a",
      mediaStart: 0,
      sourceDuration: 30,
      hasAudio: true,
    }),
  ]);
  const razored = apply(
    base,
    CommandSchema.parse({ type: "split", at: 112, clipIds: ["take-v"] }),
  );
  const transcript: PlayedTranscript = {
    id: "t1",
    mediaPath: "take.mp4",
    sourceFile: "index.html",
    language: "en",
    words,
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([
      ["take.mp4", "take.mp4"],
      ["bed.m4a", "bed.m4a"],
    ]),
  };

  // Cutting w1 and w2 takes them from both the cold open (`also: true`) and the main take (`also: false`).
  const cut = cutCommands(transcript, razored, new Set(["w1", "w2"]));
  expect(cut.removed.map(({ also }) => also)).toEqual([true, false]);

  const marks = cutMarks(cut.removed, razored, [transcript]);
  expect(marks.map(({ words }) => words)).toEqual(["two three", "two three"]);

  const afterCut = applyAll(razored, cut.commands);
  const notes = cutEdges(razored, afterCut, cut.removed, new Set());
  // Restore w2 first, then w1: restoring in reverse order still brings both back in the main take.
  let seq = 0;
  const restore2 = restoreCommands(
    transcript,
    afterCut,
    new Set(["w2"]),
    (name) => `${name}-r${seq++}`,
    undefined,
    notes,
  );
  const afterR2 = applyAll(afterCut, restore2);
  const viewAfterR2 = transcriptView(transcript, afterR2);
  expect(viewAfterR2.words.find((w) => w.id === "w2")?.cut).toBe(false);
  expect(viewAfterR2.words.find((w) => w.id === "w1")?.cut).toBe(true);

  const restore1 = restoreCommands(
    transcript,
    afterR2,
    new Set(["w1"]),
    (name) => `${name}-r${seq++}`,
    undefined,
    notes,
  );
  const afterR1 = applyAll(afterR2, restore1);
  const viewAfterR1 = transcriptView(transcript, afterR1);
  expect(viewAfterR1.words.every((w) => !w.cut)).toBe(true);
});

test("a word overlapping another is cut to its own end, also beside one already cut, and both come back", () => {
  const transcript: PlayedTranscript = {
    id: "t1",
    mediaPath: "take.mp4",
    sourceFile: "index.html",
    language: "en",
    words: [
      { id: "so", text: "So", start: 0.2, end: 0.6 },
      { id: "well", text: "well", start: 1, end: 3 },
      { id: "um", text: "um", start: 2.3, end: 2.7 },
      { id: "go", text: "go", start: 4, end: 5 },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([["take.mp4", "take.mp4"]]),
  };
  const take = {
    id: "take",
    kind: "video",
    track: 0,
    start: 0,
    duration: 300,
    src: "take.mp4",
    mediaStart: 0,
    sourceDuration: 10,
  } as const;
  const whole = makeTimeline(300, [makeClip(take)]);
  const both = cutCommands(transcript, whole, new Set(["well", "um"]));
  expect(both.removed).toMatchObject([{ from: 30, to: 90 }]);
  const afterCut = applyAll(whole, both.commands);
  const restored = applyAll(
    afterCut,
    restoreCommands(
      transcript,
      afterCut,
      new Set(["well", "um"]),
      (name) => `${name}-again`,
      undefined,
      both.silences,
    ),
  );
  expect(restored.clips).toMatchObject([take]);

  // The timeline cut "well" at 2.2 seconds, leaving its end playing under "um".
  const trimmed = makeTimeline(264, [
    makeClip({ ...take, id: "head", duration: 30 }),
    makeClip({ ...take, start: 30, duration: 234, mediaStart: 2.2 }),
  ]);
  const { removed } = cutCommands(transcript, trimmed, new Set(["um"]));
  expect(removed).toMatchObject([{ from: 30, to: 45 }]);
});

test("cutEdges matches touching ranges, razored joins, and unsorted direct input", () => {
  const before = makeTimeline(200, [
    makeClip({
      id: "join-left",
      kind: "video",
      track: 0,
      start: 0,
      duration: 50,
      src: "a.mp4",
      mediaStart: 0,
      sourceDuration: 10,
      hasAudio: false,
    }),
    makeClip({
      id: "join-right",
      kind: "video",
      track: 0,
      start: 50,
      duration: 50,
      src: "a.mp4",
      mediaStart: 50 / 30,
      sourceDuration: 10,
      hasAudio: false,
    }),
    makeClip({
      id: "title-end",
      kind: "element",
      track: 1,
      start: 10,
      duration: 30,
      hasAudio: false,
    }),
    makeClip({
      id: "title-both",
      kind: "element",
      track: 2,
      start: 35,
      duration: 60,
      hasAudio: false,
    }),
  ]);
  const after = makeTimeline(150, [
    makeClip({
      id: "join-left",
      kind: "video",
      track: 0,
      start: 0,
      duration: 40,
      src: "a.mp4",
      mediaStart: 0,
      sourceDuration: 10,
      hasAudio: false,
    }),
    makeClip({
      id: "join-right",
      kind: "video",
      track: 0,
      start: 40,
      duration: 40,
      src: "a.mp4",
      mediaStart: 60 / 30,
      sourceDuration: 10,
      hasAudio: false,
    }),
    makeClip({
      id: "title-end",
      kind: "element",
      track: 1,
      start: 10,
      duration: 20,
      hasAudio: false,
    }),
    makeClip({
      id: "title-both",
      kind: "element",
      track: 2,
      start: 25,
      duration: 25,
      hasAudio: false,
    }),
  ]);

  const sortedRemoved = [
    { from: 30, to: 40, also: false, words: new Set(["w1"]) },
    { from: 40, to: 60, also: false, words: new Set(["w2"]) },
    { from: 85, to: 95, also: false, words: new Set(["w3"]) },
  ];
  const sortedEdges = cutEdges(before, after, sortedRemoved, new Set());
  // join-left and join-right meet at frame 50 inside [40, 60], so both sides of that razor join are excluded.
  expect(sortedEdges).toEqual([
    {
      words: ["w1"],
      edges: [
        {
          clipId: "title-end",
          edge: "end",
          frames: 10,
          duration: 20,
          mediaStart: null,
          playbackRate: 1,
        },
        {
          clipId: "title-both",
          edge: "start",
          frames: 5,
          duration: 25,
          mediaStart: null,
          playbackRate: 1,
        },
      ],
    },
    {
      words: ["w3"],
      edges: [
        {
          clipId: "title-both",
          edge: "end",
          frames: 10,
          duration: 25,
          mediaStart: null,
          playbackRate: 1,
        },
      ],
    },
  ]);

  // Direct callers passing unsorted ranges hit the fallback and preserve their range order.
  const reversedEdges = cutEdges(
    before,
    after,
    [...sortedRemoved].reverse(),
    new Set(),
  );
  expect(reversedEdges).toEqual([...sortedEdges].reverse());
});

test("tightening the ends is opt-in and keeps a title and every play of a word", () => {
  const transcript: PlayedTranscript = {
    id: "take",
    mediaPath: "speech.wav",
    sourceFile: "index.html",
    language: "en",
    words: [{ id: "w", text: "Hello", start: 1, end: 1.5 }],
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([["speech.wav", "speech.wav"]]),
  };
  const title = makeClip({
    id: "title",
    kind: "element",
    track: 0,
    start: 0,
    duration: 30,
  });
  const voice = makeClip({
    id: "voice",
    kind: "audio",
    track: 1,
    start: 30,
    duration: 120,
    src: "speech.wav",
    mediaStart: 0,
    sourceDuration: 4,
  });
  const clips = [title, voice, { ...voice, id: "repeat", start: 150 }];
  const original = makeTimeline(270, clips);
  expect(tightenCommands(transcript, original, 0.2).removed).toEqual([]);
  const shorten = (timeline: Timeline) =>
    tightenCommands(transcript, timeline, 0.2, undefined, undefined, [
      "opening",
      "ending",
    ]);
  const { commands, removed } = shorten(original);
  expect(removed).toEqual([
    { from: 30, to: 54, also: false },
    { from: 201, to: 270, also: false },
  ]);
  const edited = applyAll(original, commands);
  expect(edited.clips.find((clip) => clip.id === "title")).toEqual(title);
  expect(shorten(edited).removed).toEqual([]);
  expect(() => shorten(makeTimeline(270, clips, [1]))).toThrow(
    "tighten these pauses",
  );
  expect(
    CutWordsSchema.safeParse({
      action: "tighten",
      leave: 0.2,
      edges: ["opening"],
      wordIds: ["w"],
    }).success,
  ).toBe(false);
});

test("tightening keeps a title or another recording placed between two words", () => {
  const transcript: PlayedTranscript = {
    id: "guest",
    mediaPath: "guest.mp4",
    sourceFile: "index.html",
    language: "en",
    words: [
      { id: "w0", text: "Before", start: 0.2, end: 0.5 },
      { id: "w1", text: "it.", start: 1.5, end: 1.9 },
      { id: "w2", text: "After", start: 2.1, end: 2.5 },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([
      ["guest.mp4", "guest.mp4"],
      ["host.mp4", "host.mp4"],
    ]),
  };
  const guest = (id: string, start: number, mediaStart: number, length = 60) =>
    makeClip({
      id,
      kind: "video",
      track: 0,
      start,
      duration: length,
      src: "guest.mp4",
      mediaStart,
      sourceDuration: 4,
    });
  const between = { id: "between", track: 0, start: 60, duration: 90 };
  const watermark = makeClip({
    id: "watermark",
    kind: "element",
    track: 1,
    start: 0,
    duration: 210,
  });
  for (const insert of [
    makeClip({ ...between, kind: "element" }),
    makeClip({
      ...between,
      kind: "video",
      src: "host.mp4",
      mediaStart: 0,
      sourceDuration: 10,
    }),
  ]) {
    const timeline = makeTimeline(210, [
      guest("first", 0, 0),
      insert,
      guest("second", 150, 2),
      watermark,
    ]);
    const { commands, removed } = tightenCommands(transcript, timeline, 0.2);
    expect(removed).toEqual([{ from: 18, to: 42, also: false }]);
    const kept = applyAll(timeline, commands).clips.find(
      ({ id }) => id === "between",
    );
    expect(kept).toMatchObject({ start: 36, duration: 90 });
    expect(
      transcriptView(transcript, timeline).words.map(
        (word) => "afterInsert" in word,
      ),
    ).toEqual([false, false, true]);
  }
  const gap = makeTimeline(210, [
    guest("first", 0, 0),
    guest("second", 150, 2),
    watermark,
  ]);
  expect(tightenCommands(transcript, gap, 0.2).removed).toHaveLength(2);
});

test("tightening after cutting a word leaves no flash of silence beside the cut", () => {
  const transcript: PlayedTranscript = {
    id: "take",
    mediaPath: "take.mp4",
    sourceFile: "index.html",
    language: "en",
    words: [
      { id: "w0", text: "So", start: 0.2, end: 0.6 },
      { id: "um", text: "um", start: 0.7, end: 1.0 },
      { id: "w1", text: "yes", start: 2.0, end: 2.4 },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([["take.mp4", "take.mp4"]]),
  };
  const piece = (
    id: string,
    start: number,
    duration: number,
    mediaStart: number,
  ) =>
    makeClip({
      id,
      kind: "video",
      track: 0,
      start,
      duration,
      src: "take.mp4",
      mediaStart,
      sourceDuration: 3,
    });
  const whole = makeTimeline(90, [piece("whole", 0, 90, 0)]);
  const cut = applyAll(
    whole,
    cutCommands(transcript, whole, new Set(["um"])).commands,
  );
  const alreadyFlashing = makeTimeline(61, [
    piece("so", 0, 21, 0),
    piece("silence", 21, 4, 1.2),
    piece("yes", 25, 36, 1.8),
  ]);
  for (const timeline of [cut, alreadyFlashing]) {
    const tightened = applyAll(
      timeline,
      tightenCommands(transcript, timeline, 0.25).commands,
    );
    const { clips, words } = transcriptView(transcript, tightened);
    expect(clips.map((clip) => clip.words)).toEqual([[0], [2]]);
    const pause = words[2]!.timelineStart! - words[0]!.timelineEnd!;
    expect(Math.abs(pause - 0.25)).toBeLessThanOrEqual(1 / 30);
    expect(tightenCommands(transcript, tightened, 0.25).removed).toEqual([]);
  }
});

test("a cut in a tightened take leaves no scraps of silence, and restoring the words brings the tightened pauses back", () => {
  const transcript: PlayedTranscript = {
    id: "take",
    mediaPath: "take.mp4",
    sourceFile: "index.html",
    language: "en",
    words: [0.5, 1.8, 3.2, 3.8, 5.2].map((start, index) => ({
      id: `w${index}`,
      text: `word${index}`,
      start,
      end: start + 0.3,
    })),
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([["take.mp4", "take.mp4"]]),
  };
  const part = {
    src: "take.mp4",
    start: 0,
    duration: 195,
    mediaStart: 0,
    sourceDuration: 6.5,
    link: "take",
  };
  const whole = makeTimeline(195, [
    makeClip({
      ...part,
      id: "picture",
      kind: "video",
      track: 0,
      hasAudio: false,
    }),
    makeClip({ ...part, id: "sound", kind: "audio", track: 1 }),
  ]);
  const tightened = applyAll(
    whole,
    tightenCommands(transcript, whole, 0.25, undefined, undefined, ["ending"])
      .commands,
  );
  const layout = (timeline: Timeline) =>
    timeline.clips
      .map(({ track, start, duration, mediaStart }) => ({
        track,
        start,
        duration,
        source: Math.round(mediaStart! * 30),
      }))
      .toSorted((a, b) => a.track - b.track || a.start - b.start);
  const lines = (timeline: Timeline) =>
    transcriptView(transcript, timeline).clips.map((clip) => clip.words);
  expect(lines(tightened)).toEqual([[0], [1], [2], [3], [4]]);

  const cut = (timeline: Timeline, ids: string[], notes: CutNote[]) => {
    const { commands, removed, silences } = cutCommands(
      transcript,
      timeline,
      new Set(ids),
    );
    const after = applyAll(timeline, commands);
    notes.push(...silences, ...cutEdges(timeline, after, removed, new Set()));
    return after;
  };
  const cases: { cuts: string[][]; restores: string[][]; left: number[][] }[] =
    [
      { cuts: [["w1"]], restores: [["w1"]], left: [[0], [2], [3], [4]] },
      { cuts: [["w4"]], restores: [["w4"]], left: [[0], [1], [2], [3]] },
      {
        cuts: [["w1", "w2"]],
        restores: [["w1"], ["w2"]],
        left: [[0], [3], [4]],
      },
      {
        cuts: [["w3"], ["w4"]],
        restores: [["w3", "w4"]],
        left: [[0], [1], [2]],
      },
    ];
  for (const { cuts, restores, left } of cases) {
    const notes: CutNote[] = [];
    const short = cuts.reduce(
      (state, ids) => cut(state, ids, notes),
      tightened,
    );
    expect(lines(short)).toEqual(left);
    let copies = 0;
    const restored = restores.reduce(
      (state, ids) =>
        applyAll(
          state,
          restoreCommands(
            transcript,
            state,
            new Set(ids),
            (id) => `${id}-${copies++}`,
            undefined,
            notes,
          ),
        ),
      short,
    );
    expect(layout(restored)).toEqual(layout(tightened));
  }

  // A take that opens on its recording's first frame keeps its opening, and a longer silence stays.
  expect(lines(cut(whole, ["w0"], []))).toEqual([[], [1, 2, 3, 4]]);
  expect(lines(cut(whole, ["w4"], []))).toEqual([[0, 1, 2, 3], []]);
});

test("restoring speech between cut words skips recording breaks on all linked tracks", () => {
  const transcript: PlayedTranscript = {
    id: "t1",
    mediaPath: "mic.wav",
    sourceFile: "index.html",
    language: "en",
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map(),
    words: [
      { id: "intro", text: "Intro", start: 0.2, end: 0.7 },
      { id: "before", text: "Stop", start: 32, end: 33.16 },
      { id: "first", text: "Start", start: 333.645, end: 334 },
      { id: "last", text: "again", start: 339, end: 339.65 },
      { id: "after", text: "Next", start: 342.71, end: 343 },
    ],
  };
  const take = makeTimeline(
    60,
    ["cam.mp4", "screen.mp4", "mic.wav"].map((src, track) =>
      makeClip({
        id: src,
        src,
        track,
        kind: track === 2 ? "audio" : "video",
        link: "pair",
        start: 0,
        duration: 60,
        mediaStart: track === 1 ? 0.25 : 0,
        fadeIn: track === 2 ? 1 : 0,
        fadeOut: track === 2 ? 1 : 0,
        sourceDuration: 360,
      }),
    ),
  );
  take.fps = { num: 60, den: 1 };
  const commands = restoreCommands(
    transcript,
    take,
    new Set(["first", "last"]),
    (id) => id + "-copy",
    { duration: 360, peak: () => -80 },
  );
  const restored = applyAll(take, commands);
  expect(restored.duration - take.duration).toBe(374);
  expect(restored.clips.filter((clip) => clip.src === "mic.wav")).toMatchObject(
    [
      { fadeIn: 1, fadeOut: 1 },
      { fadeIn: 1, fadeOut: 1 },
    ],
  );
  const copies = restored.clips.filter((clip) => clip.start === 60);
  expect(copies).toHaveLength(3);
  for (const clip of copies) {
    expect(clip.duration).toBe(374);
    expect(Math.round(clip.mediaStart! * 60)).toBe(
      clip.track === 1 ? 20027 : 20012,
    );
  }
  expect(
    transcriptView(transcript, restored).words.map((word) => word.cut),
  ).toEqual([false, true, false, false, true]);
});

test("restored words bring back only the pauses their cut took, and a last word running past the file ends with it", () => {
  const transcript: PlayedTranscript = {
    id: "t1",
    mediaPath: "take.mp4",
    sourceFile: "index.html",
    language: "en",
    words: [
      { id: "so", text: "So", start: 0.5, end: 1 },
      { id: "thanks", text: "thanks", start: 2, end: 3 },
      { id: "bye", text: "bye.", start: 4, end: 6.7 },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([["take.mp4", "take.mp4"]]),
  };
  const part = (start: number, duration: number, mediaStart: number) => ({
    kind: "video" as const,
    track: 0,
    src: "take.mp4",
    sourceDuration: 6.5,
    start,
    duration,
    mediaStart,
  });
  const parts = [part(0, 30, 0), part(30, 30, 2), part(60, 75, 4)];
  const tightened = makeTimeline(
    135,
    parts.map((clip, index) => makeClip({ ...clip, id: `part${index}` })),
  );
  const notes: CutNote[] = [];
  const short = ["bye", "thanks"].reduce((state, id) => {
    const cut = cutCommands(transcript, state, new Set([id]));
    const after = applyAll(state, cut.commands);
    notes.push(
      ...cut.silences,
      ...cutEdges(state, after, cut.removed, new Set()),
    );
    return after;
  }, tightened);
  expect(short.clips).toMatchObject(parts.slice(0, 1));
  const restore = (state: Timeline, id: string) =>
    applyAll(
      state,
      restoreCommands(
        transcript,
        state,
        new Set([id]),
        (name) => `${name}-${id}`,
        undefined,
        notes,
      ),
    );
  const thanks = restore(short, "thanks");
  expect(thanks.clips).toMatchObject(parts.slice(0, 2));
  expect(restore(thanks, "bye").clips).toMatchObject(parts);
});

test("words cut one after another come back together, also when the second cut selects both", () => {
  const transcript: PlayedTranscript = {
    id: "t1",
    mediaPath: "take.mp4",
    sourceFile: "index.html",
    language: "en",
    words: [
      { id: "so", text: "So", start: 0.5, end: 1 },
      { id: "very", text: "very", start: 2, end: 2.5 },
      { id: "good", text: "good", start: 2.5, end: 3 },
      { id: "bye", text: "bye.", start: 3, end: 4 },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([["take.mp4", "take.mp4"]]),
  };
  const part = {
    kind: "video" as const,
    track: 0,
    src: "take.mp4",
    sourceDuration: 6,
  };
  const parts = [
    { ...part, start: 0, duration: 30, mediaStart: 0 },
    { ...part, start: 30, duration: 60, mediaStart: 2 },
  ];
  const before = makeTimeline(
    90,
    parts.map((clip, index) => makeClip({ ...clip, id: `part${index}` })),
  );
  const notes: CutNote[] = [];
  const short = [["very"], ["very", "good"]].reduce((state, ids) => {
    const cut = cutCommands(transcript, state, new Set(ids));
    const after = applyAll(state, cut.commands);
    notes.push(
      ...cut.silences,
      ...cutEdges(state, after, cut.removed, new Set()),
    );
    return after;
  }, before);
  const restored = applyAll(
    short,
    restoreCommands(
      transcript,
      short,
      new Set(["very", "good"]),
      (name) => `${name}-again`,
      undefined,
      notes,
    ),
  );
  expect(restored.clips).toMatchObject(parts);
});

test("cutCommands and tightenCommands enforce locked linked tracks and sourceRestrictions", () => {
  const words = [
    { id: "w0", text: "hello", start: 0.2, end: 0.6 },
    { id: "w1", text: "world", start: 2.0, end: 2.4 },
    { id: "w2", text: "done", start: 3.0, end: 3.4 },
  ];
  const transcript: PlayedTranscript = {
    id: "t-lock",
    mediaPath: "take.mp4",
    sourceFile: "index.html",
    language: "en",
    words,
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([["take.mp4", "take.mp4"]]),
  };
  const lockedPartner = makeTimeline(
    150,
    [
      makeClip({
        id: "take-v",
        kind: "video",
        track: 0,
        start: 0,
        duration: 120,
        src: "take.mp4",
        mediaStart: 0,
        sourceDuration: 10,
        hasAudio: false,
        link: "lk-1",
      }),
      makeClip({
        id: "take-a",
        kind: "audio",
        track: 1,
        start: 0,
        duration: 120,
        src: "take.mp4",
        mediaStart: 0,
        sourceDuration: 10,
        hasAudio: true,
        link: "lk-1",
      }),
    ],
    [0],
  );
  expect(() => cutCommands(transcript, lockedPartner, new Set(["w1"]))).toThrow(
    "cut these words",
  );
  expect(() => tightenCommands(transcript, lockedPartner, 0.3)).toThrow(
    "tighten these pauses",
  );

  const restricted = makeTimeline(150, [
    makeClip({
      id: "take-v",
      kind: "video",
      track: 0,
      start: 0,
      duration: 120,
      src: "take.mp4",
      mediaStart: 0,
      sourceDuration: 10,
      hasAudio: false,
      link: "lk-1",
      sourceRestrictions: {
        split: "cannot split styled clip",
        remove: "cannot delete styled clip",
      },
    }),
    makeClip({
      id: "take-a",
      kind: "audio",
      track: 1,
      start: 0,
      duration: 120,
      src: "take.mp4",
      mediaStart: 0,
      sourceDuration: 10,
      hasAudio: true,
      link: "lk-1",
    }),
  ]);
  expect(() => cutCommands(transcript, restricted, new Set(["w1"]))).toThrow(
    "cannot split styled clip",
  );
});
test("restoring words cut off the frame grid plays every frame of the file once", () => {
  // Three pieces of a 5 s file, cut at word times and read as whole frames.
  const spans = [
    { start: 0, duration: 45, mediaStart: 0 },
    { start: 45, duration: 45, mediaStart: 1.988333 },
    { start: 90, duration: 31, mediaStart: 3.988333 },
  ];
  const timeline = makeTimeline(
    121,
    spans.flatMap((span, index) =>
      (["video", "audio"] as const).map((kind, track) =>
        makeClip({
          ...span,
          id: `${kind}-${index}`,
          label: "take",
          kind,
          track,
          src: "take.mp4",
          hasAudio: kind === "audio",
          sourceDuration: 5,
          link: `piece-${index}`,
        }),
      ),
    ),
  );
  const commands = restoreCommands(
    {
      id: "take",
      language: "en",
      createdAt: "",
      mediaPath: "take.mp4",
      files: new Map(),
      sourceFile: "index.html",
      words: [
        { id: "one", text: "one", start: 1, end: 1.4 },
        { id: "two", text: "two", start: 1.5, end: 1.988333 },
        { id: "three", text: "three", start: 2.2, end: 3 },
        { id: "four", text: "four", start: 3.488333, end: 3.988333 },
        { id: "five", text: "five", start: 4.2, end: 4.8 },
      ],
    },
    timeline,
    new Set(["two", "four"]),
    (base) => `${base}-copy`,
  );
  const played = (steps: typeof commands) =>
    applyAll(timeline, steps)
      .clips.filter(({ kind }) => kind === "video")
      .map(({ start, duration, mediaStart }) => [start, duration, mediaStart]);
  expect(played(commands)).toEqual([[0, 150, 0]]);
  // Pieces the engine can't join still pick up where the one before ends.
  expect(played(commands.filter(({ type }) => type !== "join"))).toEqual([
    [0, 60, 0],
    [60, 59, 2],
    [119, 31, 3.966667],
  ]);
});
