import { expect, test } from "bun:test";
import {
  cutCommands,
  cutEdges,
  cutMarks,
  restoreCommands,
  tightenCommands,
  type PlayedTranscript,
} from "../src/server/transcript/cuts";
import { apply } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  TimelineSchema,
  type CommandInput,
  type Timeline,
} from "../src/shared/timeline/schema";

const applyAll = (timeline: Timeline, commands: CommandInput[]) =>
  commands.reduce(
    (state, command) => apply(state, CommandSchema.parse(command)),
    timeline,
  );

function interview(count: number) {
  const words: { id: string; text: string; start: number; end: number }[] = [];
  let t = 0.2;
  for (let i = 0; i < count; i++) {
    const start = Math.round(t * 1000) / 1000;
    const end = Math.round((start + 0.25) * 1000) / 1000;
    words.push({ id: `w${i}`, text: `word${i}`, start, end });
    t = end + (i % 25 === 12 ? 0.9 : 0.05);
  }
  const totalSeconds = Math.ceil(t + 2);
  const totalFrames = totalSeconds * 30;
  const initial = TimelineSchema.parse({
    fps: { num: 30, den: 1 },
    duration: totalFrames,
    tracks: ["video", "audio", "audio"].map((kind, index) => ({
      index,
      kind,
      name: `${kind === "video" ? "V" : "A"}${index + 1}`,
      locked: false,
      enabled: true,
      muted: false,
      solo: false,
      autoSelect: true,
      syncLock: true,
    })),
    clips: [
      { id: "take-v", kind: "video", src: "interview.mp4", link: "lk-take" },
      { id: "take-a", kind: "audio", src: "interview.mp4", link: "lk-take" },
      { id: "bed", kind: "audio", src: "bed.m4a", link: null },
    ].map((clip, track) => ({
      ...clip,
      track,
      start: 0,
      duration: totalFrames,
      mediaStart: 0,
      sourceDuration: totalSeconds + (clip.id === "bed" ? 60 : 0),
      playbackRate: 1,
      hasAudio: clip.kind === "audio",
      volume: 1,
      enabled: true,
      opacity: 1,
      startRef: null,
      label: clip.id,
      fadeIn: 0,
      fadeOut: 0,
    })),
    markers: [],
    range: { in: null, out: null },
  });
  const transcript: PlayedTranscript = {
    id: "t-large",
    mediaPath: "interview.mp4",
    sourceFile: "index.html",
    language: "en",
    words,
    createdAt: "2026-01-01T00:00:00.000Z",
    files: new Map([
      ["interview.mp4", "interview.mp4"],
      ["bed.m4a", "bed.m4a"],
    ]),
  };
  return { initial, transcript };
}

test("cutCommands, cutEdges, cutMarks, tightenCommands, and restoreCommands scale to 10,000 words", () => {
  const { initial, transcript } = interview(10_000);
  // Pre-fragment with 500 scattered cuts (~1,000 take pieces).
  const preCutIds = new Set<string>();
  for (let i = 0; i < 500; i++) preCutIds.add(`w${5 + i * 20}`);
  const preCut = cutCommands(transcript, initial, preCutIds);
  const fragmented = applyAll(initial, preCut.commands);
  const preNotes = cutEdges(initial, fragmented, preCut.removed, new Set());

  const nextCutIds = new Set<string>();
  for (let i = 0; i < 350; i++) {
    nextCutIds.add(`w${10 + i * 28}`);
    nextCutIds.add(`w${11 + i * 28}`);
  }
  const tCut = performance.now();
  const nextCut = cutCommands(transcript, fragmented, nextCutIds);
  const cutMs = performance.now() - tCut;
  expect(nextCut.removed).toHaveLength(350);
  expect(cutMs).toBeLessThan(200);

  const afterNext = applyAll(fragmented, nextCut.commands);
  const tEdges = performance.now();
  const edges = cutEdges(fragmented, afterNext, nextCut.removed, new Set());
  const edgesMs = performance.now() - tEdges;
  expect(Array.isArray(edges)).toBe(true);
  expect(edgesMs).toBeLessThan(50);

  const tMarks = performance.now();
  const marks = cutMarks(nextCut.removed, fragmented, [transcript]);
  const marksMs = performance.now() - tMarks;
  expect(marks).toHaveLength(350);
  expect(marksMs).toBeLessThan(100);

  const tTighten = performance.now();
  const tightened = tightenCommands(transcript, fragmented, 0.3);
  const tightenMs = performance.now() - tTighten;
  expect(tightened.removed.length).toBeGreaterThan(300);
  expect(tightenMs).toBeLessThan(200);

  const restoreIds = new Set<string>();
  for (let i = 0; i < 50; i++) restoreIds.add(`w${5 + i * 200}`);
  let seq = 0;
  const tRestore = performance.now();
  const restoredCmds = restoreCommands(
    transcript,
    fragmented,
    restoreIds,
    (base) => `${base}-r${seq++}`,
    undefined,
    preNotes,
  );
  const restoreMs = performance.now() - tRestore;
  expect(restoredCmds.length).toBeGreaterThanOrEqual(50);
  expect(restoreMs).toBeLessThan(1_000);
});

test("restoring one long passage keeps linked picture and sound in sync", () => {
  const { initial, transcript } = interview(25_000);
  const ids = new Set(transcript.words.slice(100, -100).map(({ id }) => id));
  const cut = cutCommands(transcript, initial, ids);
  const shortened = applyAll(initial, cut.commands);
  expect(shortened.duration).toBeLessThan(initial.duration);
  const notes = cutEdges(initial, shortened, cut.removed, new Set());
  const start = performance.now();
  const restore = restoreCommands(
    transcript,
    shortened,
    ids,
    (id) => `${id}-restored`,
    undefined,
    notes,
  );
  expect(performance.now() - start).toBeLessThan(500);
  expect(applyAll(shortened, restore).clips).toEqual(initial.clips);
});
