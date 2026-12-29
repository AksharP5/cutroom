import { expect, test } from "bun:test";
import { applyAll, normalizeTimeline } from "../src/shared/timeline/apply";
import {
  CommandBatchSchema,
  CommandSchema,
} from "../src/shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  Timeline,
  Track,
} from "../src/shared/timeline/schema";
import {
  editKeys,
  markCommands,
  matchFrame,
  editedPlayhead,
  selectedScenes,
} from "../src/client/edit/keys";
import { countingIds } from "./clip-ids";
import { anchorsChanged, editAnchors } from "../src/client/edit/anchors";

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

/** V1 is track 0 and V2 track 1; A1 is track 2 and A2, the music, track 3. */
const sequence = (tracks: Partial<Track>[] = []): Timeline =>
  normalizeTimeline({
    fps: { num: 30, den: 1 },
    duration: 300,
    tracks: [0, 1, 2, 3].map((index) => ({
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
      clip("b", 0, 100, 100),
      clip("title", 1, 200, 50),
      clip("music", 3, 0, 300),
    ],
    markers: [],
    range: { in: null, out: null },
  });
const musicOff = [{ index: 3, autoSelect: false, syncLock: false }];

const press = (
  key: keyof typeof editKeys,
  timeline: Timeline,
  frame: number,
  selected: string[] = [],
) => editKeys[key].commands(timeline, { selection: new Set(selected), frame });

const apply = (timeline: Timeline, commands: ReturnType<typeof press>) =>
  applyAll(
    timeline,
    commands.map((command) => CommandSchema.parse(command)),
    { newId: countingIds },
  );
const starts = (timeline: Timeline) =>
  Object.fromEntries(timeline.clips.map((item) => [item.id, item.start]));

test("marking In preserves a newer Out unless the gesture also clears it", () => {
  const seen = apply(sequence(), [{ type: "setRange", in: 20, out: 100 }]);
  const outside = apply(seen, [{ type: "setRange", out: 130 }]);
  const mark = markCommands(seen.range, { in: 45, out: 100 });
  const retry = editAnchors(seen, apply(seen, mark), mark);
  expect(anchorsChanged(retry, outside)).toBe(false);
  expect(apply(outside, mark).range).toEqual({ in: 45, out: 130 });
  expect(
    anchorsChanged(retry, apply(seen, [{ type: "setRange", in: 25 }])),
  ).toBe(true);

  const cross = markCommands(seen.range, { in: 115, out: null });
  expect(apply(seen, cross).range).toEqual({ in: 115, out: null });
  expect(
    anchorsChanged(editAnchors(seen, apply(seen, cross), cross), outside),
  ).toBe(true);
});

test("Q and W ripple trim the first clip under the playhead, following sync lock", () => {
  const timeline = sequence(musicOff);
  const q = press("trimRippleStartToPlayhead", timeline, 60);
  expect(q).toEqual([
    { type: "trim", clipId: "a", edge: "start", to: 60, ripple: true },
  ]);
  // The linked sound trims with it and V2 keeps sync; the music's track takes no part.
  expect(starts(apply(timeline, q))).toEqual({
    a: 0,
    "a-sound": 0,
    b: 40,
    title: 140,
    music: 0,
  });
  expect(press("trimRippleEndToPlayhead", timeline, 60)).toEqual([
    { type: "trim", clipId: "a", edge: "end", to: 60, ripple: true },
  ]);
  // With sync lock on, the music bed under the cut loses the same 60 frames.
  const all = sequence();
  const music = apply(
    all,
    press("trimRippleStartToPlayhead", all, 60),
  ).clips.find((item) => item.id === "music");
  expect([music?.start, music?.duration]).toEqual([0, 240]);
  // With every track locked or off, nothing is under the playhead to trim.
  const idle = sequence([
    { index: 0, locked: true },
    { index: 1, autoSelect: false },
    { index: 2, locked: true },
    ...musicOff,
  ]);
  expect(press("trimRippleStartToPlayhead", idle, 60)).toEqual([]);
});

test("Trim can put the opening frames of a linked shot back at frame zero", () => {
  const before = sequence(musicOff);
  const cut = apply(before, press("trimRippleStartToPlayhead", before, 20));
  const target = {
    selection: new Set<string>(),
    frame: 0,
    editPoint: { mode: "start", to: "a" } as const,
  };
  const back = editKeys.editNudgeTrimStepTrimMultiFrameLeft;
  const restored = apply(cut, back.commands(cut, { ...target, trim: "slip" }));
  for (const id of ["a", "a-sound"])
    expect(restored.clips.find((item) => item.id === id)).toMatchObject({
      start: 0,
      duration: 85,
      mediaStart: 0.5,
    });
  expect(starts(restored)).toMatchObject({ b: 85, title: 185, music: 0 });
  expect(() => back.commands(cut, target)).toThrow("before the timeline");
});

test("a selected clip under the playhead is trimmed even on a track with auto-select off", () => {
  const timeline = sequence(musicOff);
  expect(press("trimRippleEndToPlayhead", timeline, 60, ["music"])).toEqual([
    { type: "trim", clipId: "music", edge: "end", to: 60, ripple: true },
  ]);
  // A selection away from the playhead leaves the keys to auto-select.
  expect(press("trimRippleStartToPlayhead", timeline, 60, ["b"])).toEqual([
    { type: "trim", clipId: "a", edge: "start", to: 60, ripple: true },
  ]);
});

test("Q parks at the surviving start and W at the new end, including a later clip", () => {
  const timeline = sequence(musicOff);
  for (const [key, frame, expected] of [
    ["trimRippleStartToPlayhead", 60, 0],
    ["trimRippleStartToPlayhead", 150, 100],
    ["trimRippleEndToPlayhead", 60, 60],
    ["trimRippleEndToPlayhead", 150, 150],
  ] as const) {
    const commands = press(key, timeline, frame);
    expect(editedPlayhead(apply(timeline, commands), commands)).toBe(expected);
  }
  expect(editedPlayhead(timeline, [])).toBeNull();
  expect(
    editedPlayhead(timeline, press("editBladeRazor", timeline, 60)),
  ).toBeNull();
});

test("E and Ctrl+\\ razor the selected clips under the playhead, or every unlocked auto-select track", () => {
  const timeline = sequence(musicOff);
  const all = apply(timeline, press("editBladeRazor", timeline, 140));
  // V1 is cut; the music with auto-select off stays whole.
  expect(all.clips.map((item) => item.id)).toEqual([
    "a",
    "b",
    "b-2",
    "title",
    "a-sound",
    "music",
  ]);
  // The title on locked V2 stays whole while the music is cut.
  const locked = sequence([{ index: 1, locked: true }]);
  const ids = apply(locked, press("editBladeRazor", locked, 220)).clips.map(
    (item) => item.id,
  );
  expect(ids).toEqual(["a", "b", "title", "a-sound", "music", "music-2"]);
  expect(press("editM2SplitClip", timeline, 140, ["music", "a"])).toEqual([
    { type: "split", at: 140, clipIds: ["music"] },
  ]);
});

test("X lifts and Shift+X ripple deletes the selection, and do nothing without one", () => {
  const timeline = sequence(musicOff);
  const lifted = apply(timeline, press("editBackspace", timeline, 0, ["b"]));
  expect(starts(lifted)).toEqual({ a: 0, "a-sound": 0, title: 200, music: 0 });
  const closed = apply(timeline, press("editDelete", timeline, 0, ["b"]));
  expect(starts(closed)).toEqual({ a: 0, "a-sound": 0, title: 100, music: 0 });
  expect(press("editBackspace", timeline, 0)).toEqual([]);
  expect(press("editDelete", timeline, 0)).toEqual([]);
  // A second quick X, or an agent's delete, leaves selected clips that are gone; they are skipped.
  expect(press("editBackspace", lifted, 0, ["b"])).toEqual([]);
  const off = apply(lifted, press("editClipEnabled", lifted, 0, ["a", "b"]));
  expect(
    off.clips.filter((clip) => !clip.enabled).map((clip) => clip.id),
  ).toEqual(["a"]);
});

test("With In and Out marked and nothing selected, X lifts and Shift+X ripple deletes the range", () => {
  const timeline = { ...sequence(musicOff), range: { in: 30, out: 45 } };
  for (const [key, ripple] of [
    ["editBackspace", false],
    ["editDelete", true],
  ] as const) {
    const commands = press(key, timeline, 45);
    expect(commands).toEqual([
      { type: "removeRange", from: 30, to: 45, ripple },
      { type: "setRange", in: null, out: null },
    ]);
    const edited = apply(timeline, commands);
    expect(edited.range).toEqual({ in: null, out: null });
    expect(editedPlayhead(edited, commands)).toBe(30);
  }
  // Clips after the range close up; the music with auto-select off keeps its place and length.
  const closed = apply(timeline, press("editDelete", timeline, 45));
  expect(starts(closed)).toMatchObject({ b: 85, title: 185, music: 0 });
  expect(closed.clips.find((item) => item.id === "music")?.duration).toBe(300);
  // A selection, even of clips already gone, keeps the key on the selection.
  expect(press("editDelete", timeline, 45, ["b"])).toEqual([
    { type: "remove", clipIds: ["b"], ripple: true },
  ]);
  expect(press("editDelete", closed, 45, ["gone"])).toEqual([]);
  // One mark alone says which one is missing, rather than doing nothing.
  const onlyIn = { ...timeline, range: { in: 30, out: null } };
  expect(() => press("editDelete", onlyIn, 45)).toThrow("Mark an Out point.");
  const onlyOut = { ...timeline, range: { in: null, out: 45 } };
  expect(() => press("editBackspace", onlyOut, 45)).toThrow(
    "Mark an In point.",
  );
});

test("Alt+D fits a full 1,100-clip selection in a single edit", () => {
  const clips = Array.from({ length: 1100 }, (_, i) =>
    clip(`shot-${i}`, 0, i * 30, 30, { enabled: i !== 0 }),
  );
  const timeline = { ...sequence(), clips, duration: clips.length * 30 };
  const { commands } = CommandBatchSchema.parse({
    expectedRevision: "before",
    commands: press(
      "editClipEnabled",
      timeline,
      0,
      clips.map(({ id }) => id),
    ),
  });
  const after = applyAll(timeline, commands);
  expect(
    after.clips.filter((item) => item.enabled).map(({ id }) => id),
  ).toEqual(["shot-0"]);
  expect(after.clips).toHaveLength(1100);
});

test("Alt+D turns each selected clip on or off, and M adds one marker at the playhead", () => {
  const timeline = sequence();
  const off = apply(timeline, press("editClipEnabled", timeline, 0, ["b"]));
  const toggled = apply(
    off,
    press("editClipEnabled", off, 0, ["a", "a-sound", "b"]),
  );
  expect(
    Object.fromEntries(toggled.clips.map((item) => [item.id, item.enabled])),
  ).toEqual({
    a: false,
    "a-sound": false,
    b: true,
    title: true,
    music: true,
  });
  const marked = apply(timeline, press("markMarkerAdd", timeline, 45));
  expect(marked.markers[0]).toMatchObject({
    frame: 45,
    name: "Marker 1",
    color: "blue",
  });
  expect(press("markMarkerAdd", marked, 45)).toEqual([]);
});

test("a queued removal still targets the marker added with M after another tab saves first", () => {
  const original = sequence();
  const add = press("markMarkerAdd", original, 45);
  const local = apply(original, add).markers[0]!;
  const outside = apply(original, press("markMarkerAdd", original, 150));
  const retried = apply(outside, add);
  const removed = apply(retried, [{ type: "removeMarker", id: local.id }]);
  expect(removed.markers).toEqual(outside.markers);
});

test("a cut belongs to the incoming V1 clip, never the spanning music", () => {
  const timeline = sequence();
  expect(press("trimRippleStartToPlayhead", timeline, 100)).toEqual([
    { type: "trim", clipId: "b", edge: "start", to: 100, ripple: true },
  ]);
  expect(
    apply(timeline, press("trimRippleStartToPlayhead", timeline, 100)),
  ).toEqual(timeline);
  // W there would leave none of the incoming clip, so the refusal says what to do instead.
  expect(() => press("trimRippleEndToPlayhead", timeline, 100)).toThrow(
    "Nothing to trim at a clip's first frame. Step in, or ripple delete the clip.",
  );
  // Razor still needs an interior frame. A selected incoming clip never falls back to music.
  expect(press("editBladeRazor", timeline, 100, ["b"])).toEqual([]);
  expect(press("editBladeRazor", timeline, 100)).toEqual([
    { type: "split", at: 100, autoSelect: true, clipIds: ["music"] },
  ]);
  for (const action of ["editBackspace", "editDelete"] as const) {
    expect(press(action, timeline, 100)).toEqual([]);
    expect(press(action, timeline, 100, ["b"])).toEqual([
      { type: "remove", clipIds: ["b"], ripple: action === "editDelete" },
    ]);
  }
});

test("trim targets use track order even when the input clips are unordered", () => {
  const timeline = sequence();
  timeline.clips = [clip("v2", 1, 0, 300), ...timeline.clips.toReversed()];
  expect(press("trimRippleEndToPlayhead", timeline, 50)[0]).toMatchObject({
    clipId: "a",
  });
  timeline.tracks[0]!.autoSelect = false;
  expect(press("trimRippleEndToPlayhead", timeline, 50)[0]).toMatchObject({
    clipId: "v2",
  });
  timeline.tracks[1]!.locked = true;
  expect(press("trimRippleEndToPlayhead", timeline, 50)[0]).toMatchObject({
    clipId: "a-sound",
  });
});

const tracks = (timeline: Timeline) =>
  Object.fromEntries(timeline.clips.map((item) => [item.id, item.track]));

test("nudge moves the selection and its linked partners, overwriting, and stops at a locked partner", () => {
  const timeline = sequence(musicOff);
  const later = apply(
    timeline,
    press("editNudgeTrimStepNudgeForward", timeline, 0, ["a", "a-sound"]),
  );
  expect(starts(later)).toMatchObject({ a: 1, "a-sound": 1, b: 101 });
  expect(later.clips.find((item) => item.id === "b")?.duration).toBe(99);
  // Selecting only the picture still carries its sound.
  expect(
    starts(
      apply(
        timeline,
        press("editNudgeTrimStepTrimMultiFrameRight", timeline, 0, ["b"]),
      ),
    ),
  ).toMatchObject({ b: 105 });
  const lockedSound = sequence([{ index: 2, locked: true }, ...musicOff]);
  expect(() =>
    apply(
      lockedSound,
      press("editNudgeTrimStepNudgeForward", lockedSound, 0, ["a"]),
    ),
  ).toThrow("locked");
  expect(() =>
    apply(timeline, press("editNudgeTrimStepNudgeReverse", timeline, 0, ["a"])),
  ).toThrow("before the timeline");
  expect(press("editNudgeTrimStepNudgeForward", timeline, 0)).toEqual([]);
});

test("with the Trim tool, comma and period slip the picture the way they point, or slide after S", () => {
  const timeline = sequence(musicOff);
  const trim = (key: keyof typeof editKeys, mode: "slip" | "slide") =>
    editKeys[key].commands(timeline, {
      selection: new Set(["a", "a-sound", "b"]),
      frame: 0,
      trim: mode,
    });
  const slipped = apply(
    timeline,
    trim("editNudgeTrimStepNudgeReverse", "slip"),
  );
  expect(
    Object.fromEntries(
      slipped.clips.map(({ id, mediaStart }) => [id, mediaStart]),
    ),
  ).toEqual({
    a: 0.033333,
    "a-sound": 0.033333,
    b: 0.033333,
    music: 0,
    title: 0,
  });
  // The selection slides as one block.
  expect(trim("editNudgeTrimStepTrimMultiFrameLeft", "slide")).toEqual([
    { type: "slide", clipIds: ["a", "b", "a-sound"], by: -5 },
  ]);
  // Alt slips only the sound.
  expect(
    press("editSlipAudioOneFrameForward", timeline, 0, ["a", "a-sound"]),
  ).toEqual([{ type: "slip", clipId: "a-sound", by: -1, linked: false }]);
});

test("Alt+period slips all selected sound once and stops at the shortest handle", () => {
  const clips = Array.from({ length: 1001 }, (_, i) => [
    clip(`shot-${i}`, 0, i * 30, 30, { link: `pair-${i}`, mediaStart: 1 }),
    clip(`mic-${i}`, 2, i * 30, 30, {
      link: `pair-${i}`,
      mediaStart: i === 410 ? 1 / 30 : 1,
    }),
  ]).flat();
  const timeline = { ...sequence(), clips, duration: 1001 * 30 };
  const slip = (state: Timeline) => {
    const { commands } = CommandBatchSchema.parse({
      expectedRevision: "before",
      commands: press(
        "editSlipAudioOneFrameForward",
        state,
        0,
        clips.map(({ id }) => id),
      ),
    });
    return applyAll(state, commands);
  };
  const changed = slip(timeline);
  expect(
    changed.clips
      .filter((item) => item.track === 0)
      .every((item) => item.mediaStart === 1),
  ).toBe(true);
  const sound = changed.clips.filter((item) => item.track === 2);
  expect(sound.filter((item) => item.mediaStart === 0.966667)).toHaveLength(
    1000,
  );
  expect(sound.find((item) => item.id === "mic-410")?.mediaStart).toBe(0);
  expect(() => slip(changed)).toThrow("cannot slip earlier");
});

test("Delete closes a selected gap, and Ctrl+Alt+L unlinks linked clips or links the rest", () => {
  const timeline = sequence();
  const gap = { track: 1, from: 0, to: 200 };
  for (const key of ["editDelete", "editBackspace"] as const)
    expect(
      editKeys[key].commands(timeline, { selection: new Set(), frame: 0, gap }),
    ).toEqual([{ type: "closeGap", track: 1, at: 0 }]);
  expect(press("editLink", timeline, 0, ["a", "b"])).toEqual([
    { type: "unlink", clipIds: ["a", "b"] },
  ]);
  expect(press("editLink", timeline, 0, ["b", "title"])).toEqual([
    { type: "link", clipIds: ["b", "title"] },
  ]);
  expect(() => press("editLink", timeline, 0, ["b"])).toThrow(
    "Select two or more clips to link.",
  );
});

test("Alt+Up and Alt+Down move clips a track within their kind, never over another clip", () => {
  const timeline = sequence(musicOff);
  // Up is a higher video track and a lower audio track; the sound on A1 has none and stays.
  expect(
    tracks(
      apply(timeline, press("editMoveClipsUp", timeline, 0, ["a", "a-sound"])),
    ),
  ).toMatchObject({ a: 1, "a-sound": 2 });
  expect(
    tracks(apply(timeline, press("editMoveClipsDown", timeline, 0, ["title"]))),
  ).toMatchObject({ title: 0 });
  // A2 holds the music under the sound, so the move down is refused.
  expect(() =>
    apply(timeline, press("editMoveClipsDown", timeline, 0, ["a-sound"])),
  ).toThrow("overlap");
  expect(() => press("editMoveClipsUp", timeline, 0, ["title"])).toThrow(
    "No track above the selected clips.",
  );
});

test("match frame finds the source frame under the playhead, preferring the selection, then the top picture", () => {
  const base = sequence();
  const timeline = {
    ...base,
    clips: base.clips.map((item) => ({
      ...item,
      src: `${item.id}.mp4`,
      sourceDuration: 20,
      mediaStart: 2,
      playbackRate: item.id === "b" ? 2 : 1,
    })),
  };
  const at = (frame: number, selected: string[] = []) => {
    const match = matchFrame(timeline, { selection: new Set(selected), frame });
    return match && [match.file.path, match.frame];
  };
  // 2 s into the source plus 1 s into the clip.
  expect(at(30)).toEqual(["a.mp4", 90]);
  expect(at(210)).toEqual(["title.mp4", 70]);
  expect(at(30, ["music"])).toEqual(["music.mp4", 90]);
  // Double speed covers two source seconds for each timeline second.
  expect(at(130)).toEqual(["b.mp4", 120]);
  expect(
    matchFrame(sequence(), { selection: new Set(), frame: 30 }),
  ).toBeNull();
});

test("Alt+\\ joins the cut at the playhead, a selected cut, or the cut between selected clips", () => {
  const withSource = (plain: Timeline) => ({
    ...plain,
    clips: plain.clips.map((item) =>
      item.link === "lk"
        ? { ...item, src: "talk.mp4", sourceDuration: 10 }
        : item.id === "music"
          ? { ...item, src: "music.wav", sourceDuration: 10 }
          : item,
    ),
  });
  const timeline = withSource(sequence(musicOff));
  const cut = apply(timeline, press("editBladeRazor", timeline, 40));
  const join: CommandInput[] = [{ type: "join", from: "a", to: "a-2" }];
  expect(press("editM2JoinClip", cut, 40)).toEqual(join);
  // E cuts every auto-select track, and Alt+\ there joins them all back.
  const withMusic = withSource(sequence());
  const everything = apply(withMusic, press("editBladeRazor", withMusic, 40));
  expect(press("editM2JoinClip", everything, 40)).toEqual([
    { type: "join", from: "a", to: "a-2", skipUnsupportedSource: true },
    { type: "join", from: "music", to: "music-2", skipUnsupportedSource: true },
  ]);
  // A track changed since the cut is left, and the note names it; the rest still join.
  const quieter = apply(everything, [
    { type: "setClip", clipId: "music-2", volume: 0.5 },
  ]);
  const notes: string[] = [];
  expect(
    editKeys.editM2JoinClip.commands(
      quieter,
      { selection: new Set(), frame: 40 },
      (note) => notes.push(note),
    ),
  ).toEqual([{ type: "join", from: "a", to: "a-2" }]);
  expect(notes).toEqual([
    "Can't join these pieces of music.wav: the second does not pick up the source where the first ends, or a setting differs.",
  ]);
  expect(
    editKeys.editM2JoinClip.commands(cut, {
      selection: new Set(),
      frame: 0,
      editPoint: { from: "a", to: "a-2", mode: "roll" },
    }),
  ).toEqual(join);
  expect(press("editM2JoinClip", cut, 0, ["a", "a-2"])).toEqual(join);
  expect(apply(cut, join).clips).toEqual(timeline.clips);
  // A single press rejoins a whole selection, including both sound cuts.
  const thirds = apply(cut, press("editBladeRazor", cut, 70));
  const selected = thirds.clips
    .filter(({ src }) => src === "talk.mp4")
    .map(({ id }) => id);
  const all = press("editM2JoinClip", thirds, 0, selected);
  expect(apply(thirds, all).clips).toEqual(timeline.clips);
  // One piece selected names no cut, and the playhead off a cut finds none.
  expect(() => press("editM2JoinClip", cut, 0, ["a-2"])).toThrow(
    "Nothing to join.",
  );
  expect(() => press("editM2JoinClip", cut, 41)).toThrow("Nothing to join.");
});

test("scene keys paint forward from the playhead like a switcher, or set the selected runs", () => {
  const angle = { scene: "camera" as const, link: "g" };
  const take = {
    ...sequence(),
    clips: [
      clip("cam", 1, 0, 300, { ...angle, src: "camera.mp4" }),
      clip("scr", 0, 0, 300, { ...angle, src: "screen.mp4" }),
      clip("voice", 2, 0, 300, { link: "g", src: "camera.mp4" }),
    ],
    sources: {
      "camera.mp4": { role: "camera" as const },
      "screen.mp4": { role: "screen" as const },
    },
  };
  const tap = (
    timeline: Timeline,
    key: keyof typeof editKeys,
    frame: number,
    selected: string[] = [],
  ) => {
    const commands = press(key, timeline, frame, selected);
    expect(commands.length).toBeLessThanOrEqual(1);
    return apply(timeline, commands);
  };
  expect(() => tap(take, "editClipEnabled", 0, ["voice", "cam"])).toThrow(
    "is placed by its scene",
  );
  // Pressing 5 again can update an entire older portrait shot without reframing a partial selection.
  const original = tap(take, "cutroomSceneSide", 0);
  const upright = { width: 1080, height: 1920 };
  const target = { selection: new Set(["cam"]), frame: 0, frameSize: upright };
  expect(editKeys.cutroomSceneSide.commands(original, target)).toEqual([
    { type: "setScene", from: 0, to: 300, scene: "side" },
  ]);
  expect(
    editKeys.cutroomSceneSide.commands(original, {
      ...target,
      scene: { from: 30, to: 90 },
    }),
  ).toEqual([]);
  const cameraScenes = (timeline: Timeline) =>
    timeline.clips
      .filter((item) => item.src === "camera.mp4" && item.kind === "video")
      .toSorted((a, b) => a.start - b.start)
      .flatMap((item) =>
        item.sceneSteps!.map(({ frame, value }) => [item.start + frame, value]),
      );
  const painted = tap(
    tap(tap(take, "cutroomSceneScreen", 60), "cutroomSceneCamera", 120),
    "cutroomSceneSide",
    180,
  );
  expect(cameraScenes(painted)).toEqual([
    [0, "camera"],
    [60, "screen"],
    [120, "camera"],
    [180, "side"],
  ]);
  expect(painted.clips).toHaveLength(3);
  expect(
    painted.clips
      .filter((item) => item.src === "screen.mp4")
      .flatMap((item) => item.sceneSteps!.map((step) => step.value)),
  ).toEqual(["camera", "screen", "camera", "side"]);
  // A tap that changes nothing adds no cut and no undo step.
  expect(press("cutroomSceneSide", painted, 240)).toEqual([]);
  expect(press("cutroomSceneNone", painted, 60)).toEqual([
    { type: "setScene", from: 60, to: 120, scene: null },
  ]);
  const cut = apply(painted, [
    { type: "split", at: 120, clipIds: ["cam"] },
    { type: "split", at: 60, clipIds: ["cam"] },
  ]);
  expect(cut.clips).toHaveLength(9);
  const voice = cut.clips.find(
    (item) => item.kind === "audio" && item.start === 60,
  )!;
  expect(selectedScenes(cut, [voice]).scenes).toEqual(new Set(["screen"]));
  expect(press("cutroomSceneNone", cut, 240, [voice.id])).toEqual([
    { type: "setScene", from: 60, to: 120, scene: null },
  ]);
  // A stretch picked on the scene strip is set alone, though its whole clips are selected.
  const stretch = { from: 60, to: 120 };
  const whole = new Set(["cam", "scr", "voice"]);
  expect(selectedScenes(painted, painted.clips, stretch).scenes).toEqual(
    new Set(["screen"]),
  );
  expect(
    editKeys.cutroomSceneInset.commands(painted, {
      selection: whole,
      frame: 200,
      scene: stretch,
    }),
  ).toEqual([{ type: "setScene", from: 60, to: 120, scene: "inset" }]);
  const locked = {
    ...take,
    tracks: sequence([{ index: 0, locked: true }]).tracks,
  };
  const side = tap(locked, "cutroomSceneSide", 60);
  expect(press("cutroomSceneSide", side, 120)).toEqual([]);

  const screenRun = cut.clips.find(
    (item) => item.src === "camera.mp4" && item.start === 60,
  )!;
  expect(press("cutroomSceneInset", cut, 0, [screenRun.id, "voice"])).toEqual([
    { type: "setScene", from: 0, to: 120, scene: "inset" },
  ]);
  expect(press("cutroomSceneNone", cut, 0, [screenRun.id])).toEqual([
    { type: "setScene", from: 60, to: 120, scene: null },
  ]);
  expect(() => press("cutroomSceneScreen", sequence(), 60)).toThrow(
    "Move the playhead onto a camera clip to set its scene.",
  );
});
