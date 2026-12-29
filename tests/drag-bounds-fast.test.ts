import { expect, test } from "bun:test";
import { clipEnd, normalizeTimeline } from "../src/shared/timeline/apply";
import type { Clip, Timeline, Track } from "../src/shared/timeline/schema";
import {
  beginDrag,
  dragPreview,
  dropPreview,
  snapTargets,
} from "../src/client/timeline/gesture";
import type {
  Drag,
  DragInput,
  DraggedMedia,
  Preview,
} from "../src/client/timeline/gesture";

const makeClip = (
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

const makeTrack = (index: number, extra: Partial<Track> = {}): Track => ({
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
  ...extra,
});

const baseTimeline = (extraTracks: Partial<Track>[] = []): Timeline =>
  normalizeTimeline({
    fps: { num: 30, den: 1 },
    duration: 900,
    tracks: [0, 1, 2, 3].map((index) =>
      makeTrack(
        index,
        extraTracks.find((track) => track.index === index),
      ),
    ),
    clips: [
      makeClip("a", 0, 0, 100, {
        link: "lk-a",
        src: "a.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      makeClip("a-sound", 2, 0, 100, {
        link: "lk-a",
        src: "a.wav",
        mediaStart: 2,
        sourceDuration: 10,
        hasAudio: true,
      }),
      makeClip("b", 0, 100, 100, {
        link: "lk-b",
        src: "b.mp4",
        mediaStart: 50 / 30,
        sourceDuration: 200 / 30,
      }),
      makeClip("b-sound", 2, 100, 100, {
        link: "lk-b",
        src: "b.wav",
        mediaStart: 50 / 30,
        sourceDuration: 200 / 30,
        hasAudio: true,
      }),
      makeClip("c", 0, 300, 100, {
        src: "c.mp4",
        mediaStart: 1,
        sourceDuration: 8,
      }),
      makeClip("d", 0, 400, 100, {
        src: "d.mp4",
        mediaStart: 50 / 30,
        sourceDuration: 200 / 30,
      }),
    ],
    markers: [
      { id: "m1", frame: 250, duration: 0, name: "", note: "", color: "blue" },
      {
        id: "m2",
        frame: 450,
        duration: 0,
        name: "Beat",
        note: "",
        color: "green",
      },
    ],
    range: { in: 30, out: 520 },
  });

/**
 * Canonicalizes a preview so newly minted piece/insert clip IDs compare by their observable
 * position and origin while every pre-existing clip ID and preview field must match verbatim.
 */
function canonicalPreview(base: Timeline, preview: Preview) {
  const existingIds = new Set(base.clips.map((clip) => clip.id));
  const existingLinks = new Set(
    base.clips.flatMap((clip) => (clip.link !== null ? [clip.link] : [])),
  );
  const newLinks = new Map<string, string>();
  const sortedClips = [...preview.shown.clips].sort(
    (x, y) =>
      x.track - y.track ||
      x.start - y.start ||
      x.duration - y.duration ||
      (existingIds.has(x.id) ? x.id : "").localeCompare(
        existingIds.has(y.id) ? y.id : "",
      ),
  );
  const normalizedClips = sortedClips.map((clip) => {
    let link = clip.link;
    if (link !== null && !existingLinks.has(link)) {
      let mapped = newLinks.get(link);
      if (!mapped) {
        mapped = `<new-link:${newLinks.size}>`;
        newLinks.set(link, mapped);
      }
      link = mapped;
    }
    return {
      ...clip,
      id: existingIds.has(clip.id)
        ? clip.id
        : `<new:${preview.pieces?.get(clip.id) ?? "inserted"}>`,
      link,
    };
  });
  const normalizedPieces = preview.pieces
    ? [...preview.pieces.entries()]
        .map(([newId, originId]) => {
          const piece = preview.shown.clips.find((clip) => clip.id === newId);
          return {
            originId,
            track: piece?.track,
            start: piece?.start,
            duration: piece?.duration,
          };
        })
        .sort(
          (x, y) =>
            (x.track ?? 0) - (y.track ?? 0) ||
            (x.start ?? 0) - (y.start ?? 0) ||
            x.originId.localeCompare(y.originId),
        )
    : undefined;

  return {
    label: preview.label,
    commands: preview.commands,
    valid: preview.valid,
    snap: preview.snap,
    limit: preview.limit,
    delta: preview.delta,
    at: preview.at,
    readout: preview.readout,
    hasPieces: preview.pieces !== undefined,
    pieces: normalizedPieces,
    shown: {
      fps: preview.shown.fps,
      duration: preview.shown.duration,
      tracks: preview.shown.tracks,
      markers: preview.shown.markers,
      range: preview.shown.range,
      clips: normalizedClips,
    },
  };
}

function assertDragParity(
  timeline: Timeline,
  intent: Drag["intent"],
  selection: readonly string[],
  origin: number,
  playhead: number,
  inputs: readonly DragInput[],
) {
  const sel = new Set(selection);
  const cachedDrag = beginDrag(timeline, intent, sel, origin, playhead);
  for (const input of inputs) {
    const actual = dragPreview(cachedDrag, input);
    const freshDrag = beginDrag(timeline, intent, sel, origin, playhead);
    const expected = dragPreview(freshDrag, input);
    expect(canonicalPreview(timeline, actual)).toEqual(
      canonicalPreview(timeline, expected),
    );
  }
}

test("free and wall-clamped trim sweeps match fresh uncached drags in both directions", () => {
  const timeline = baseTimeline();

  // End trim on clip b: free range, sub-frame holds, snap to Marker 1 at 250,
  // media wall at 250, pulling back onto 250 (limit clears), crossing origin to min_duration wall at 101.
  assertDragParity(
    timeline,
    { kind: "trim", clipId: "b", edge: "end", ripple: false },
    ["b", "b-sound"],
    200,
    150,
    [
      { frame: 200.1, track: 0, reach: 0 },
      { frame: 210.2, track: 0, reach: 0 },
      { frame: 210.4, track: 0, reach: 0 },
      { frame: 210.49, track: 0, reach: 0 },
      { frame: 247, track: 0, reach: 5 },
      { frame: 248, track: 0, reach: 5, snapped: 250 },
      { frame: 250, track: 0, reach: 0 },
      { frame: 260, track: 0, reach: 0 },
      { frame: 280, track: 0, reach: 0 },
      { frame: 320, track: 0, reach: 0 },
      { frame: 251, track: 0, reach: 0 },
      { frame: 250, track: 0, reach: 0 },
      { frame: 247, track: 0, reach: 5 },
      { frame: 225, track: 0, reach: 0 },
      { frame: 200, track: 0, reach: 0 },
      { frame: 150, track: 0, reach: 5 },
      { frame: 152, track: 0, reach: 5, snapped: 150 },
      { frame: 105, track: 0, reach: 0 },
      { frame: 101, track: 0, reach: 0 },
      { frame: 90, track: 0, reach: 0 },
      { frame: 40, track: 0, reach: 0 },
      { frame: 101, track: 0, reach: 0 },
      { frame: 100, track: 0, reach: 0 },
      { frame: 280, track: 0, reach: 0 },
    ],
  );

  // Start trim on clip b: neighbor wall at 100 (Clip on V1), shrinking to min_duration at 199.
  assertDragParity(
    timeline,
    { kind: "trim", clipId: "b", edge: "start", ripple: false },
    ["b"],
    100,
    0,
    [
      { frame: 99, track: 0, reach: 0 },
      { frame: 50, track: 0, reach: 0 },
      { frame: 99.6, track: 0, reach: 0 },
      { frame: 100, track: 0, reach: 0 },
      { frame: 120.2, track: 0, reach: 0 },
      { frame: 120.4, track: 0, reach: 0 },
      { frame: 199, track: 0, reach: 0 },
      { frame: 220, track: 0, reach: 0 },
      { frame: 260, track: 0, reach: 0 },
      { frame: 199, track: 0, reach: 0 },
      { frame: 80, track: 0, reach: 0 },
    ],
  );

  // Locked partner track stops both directions immediately at origin.
  const lockedAudio = baseTimeline([{ index: 2, locked: true }]);
  assertDragParity(
    lockedAudio,
    { kind: "trim", clipId: "a", edge: "end", ripple: false },
    ["a"],
    100,
    0,
    [
      { frame: 90, track: 0, reach: 0 },
      { frame: 50, track: 0, reach: 0 },
      { frame: 100, track: 0, reach: 0 },
      { frame: 110, track: 0, reach: 0 },
      { frame: 150, track: 0, reach: 0 },
      { frame: 80, track: 0, reach: 0 },
    ],
  );
});

test("ripple drag stops at the last source frame, lets go there and can extend a loop", () => {
  const timeline = baseTimeline();
  const pull = (loop: boolean) => {
    const drag = beginDrag(
      {
        ...timeline,
        clips: timeline.clips.map((clip) =>
          loop && clip.id === "c" ? { ...clip, loop: true } : clip,
        ),
      },
      { kind: "trim", clipId: "c", edge: "end", ripple: true },
      new Set(["c"]),
      400,
      0,
    );
    return (frame: number) => dragPreview(drag, { frame, track: 0, reach: 0 });
  };
  const trim = pull(false);
  expect(trim(570)).toMatchObject({ delta: 110, limit: "End of media" });
  expect(trim(680)).toMatchObject({ delta: 110, limit: "End of media" });
  expect(trim(510).limit).toBeUndefined();
  expect(trim(509).delta).toBe(109);
  expect(pull(true)(680).delta).toBe(280);
});

test("ripple trim with removes_clips and spanning music pieces matches fresh uncached drags", () => {
  const base = baseTimeline();
  const timeline = normalizeTimeline({
    ...base,
    clips: [
      ...base.clips,
      makeClip("title", 1, 340, 20, { kind: "element", mediaStart: null }),
      makeClip("bed", 3, 250, 250, {
        kind: "audio",
        src: "bed.wav",
        mediaStart: 0,
        sourceDuration: 30,
      }),
    ],
  });

  // Trimming c's end (at 400):
  // - 350 shortens title (valid)
  // - 330 wholly removes title -> refused with removes_clips, NOT clamped
  // - 280 hits min_duration wall at 301 (where 301 itself also triggers removes_clips!)
  // - 420 grows c and splits the music bed (producing pieces)
  assertDragParity(
    timeline,
    { kind: "trim", clipId: "c", edge: "end", ripple: true },
    ["c"],
    400,
    0,
    [
      { frame: 360.2, track: 0, reach: 0 },
      { frame: 360.4, track: 0, reach: 0 },
      { frame: 350, track: 0, reach: 0 },
      { frame: 330.1, track: 0, reach: 0 },
      { frame: 330.3, track: 0, reach: 0 },
      { frame: 320, track: 0, reach: 0 },
      { frame: 280, track: 0, reach: 0 },
      { frame: 250, track: 0, reach: 0 },
      { frame: 301, track: 0, reach: 0 },
      { frame: 330, track: 0, reach: 0 },
      { frame: 355, track: 0, reach: 0 },
      { frame: 400, track: 0, reach: 0 },
      { frame: 420.1, track: 0, reach: 0 },
      { frame: 420.3, track: 0, reach: 0 },
      { frame: 460, track: 0, reach: 0 },
      { frame: 700, track: 0, reach: 0 },
      { frame: 750, track: 0, reach: 0 },
      { frame: 420, track: 0, reach: 0 },
    ],
  );
});

test.each([
  {
    refusal: "a split blocked by a CSS id selector",
    from: 120,
    blocked: 115,
    to: 80,
    followers: [
      makeClip("layer", 1, 90, 60, {
        sourceRestrictions: { split: "CSS targets #layer" },
      }),
    ],
  },
  {
    refusal: "a linked partner with sync lock off",
    from: 100,
    blocked: 105,
    to: 140,
    followers: [
      makeClip("layer", 1, 110, 30, { link: "pair" }),
      makeClip("sound", 2, 110, 30, { link: "pair" }),
    ],
  },
])(
  "a ripple drag can continue past $refusal",
  ({ from, blocked, to, followers }) => {
    const timeline = normalizeTimeline({
      ...baseTimeline([{ index: 2, syncLock: false }]),
      clips: [makeClip("shot", 0, 0, from), ...followers],
    });
    const start = () =>
      beginDrag(
        timeline,
        { kind: "trim", clipId: "shot", edge: "end", ripple: true },
        new Set(["shot"]),
        from,
        0,
      );
    const drag = start();
    expect(
      dragPreview(drag, { frame: blocked, track: 0, reach: 0 }).commands,
    ).toEqual([]);
    const target = { frame: to, track: 0, reach: 0 };
    const direct = dragPreview(start(), target);
    expect(direct.valid).toBe(true);
    expect(direct.delta).toBe(to - from);
    expect(dragPreview(drag, target)).toEqual(direct);
  },
);

test("unlinked alone trim across multi-angle same-kind clips matches fresh uncached drags", () => {
  const base = baseTimeline();
  const multiAngle = normalizeTimeline({
    ...base,
    clips: [
      makeClip("v1", 0, 100, 100, {
        link: "take",
        src: "v1.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      makeClip("v2", 1, 100, 100, {
        link: "take",
        src: "v2.mp4",
        mediaStart: 2,
        sourceDuration: 8,
      }),
      makeClip("a1", 2, 100, 100, {
        link: "take",
        src: "a1.wav",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      makeClip("blocker", 1, 240, 60, {
        src: "next.mp4",
        mediaStart: 0,
        sourceDuration: 10,
      }),
    ],
  });

  assertDragParity(
    multiAngle,
    { kind: "trim", clipId: "v1", edge: "end", ripple: false, alone: true },
    ["v1"],
    200,
    0,
    [
      { frame: 215.1, track: 0, reach: 0 },
      { frame: 215.4, track: 0, reach: 0 },
      { frame: 240, track: 0, reach: 0 },
      { frame: 270, track: 0, reach: 0 },
      { frame: 290, track: 0, reach: 0 },
      { frame: 240, track: 0, reach: 0 },
      { frame: 180, track: 0, reach: 0 },
      { frame: 101, track: 0, reach: 0 },
      { frame: 80, track: 0, reach: 0 },
      { frame: 260, track: 0, reach: 0 },
    ],
  );
});

test("roll sweeps in both directions, wall clamps, and alone sound offset readouts match fresh drags", () => {
  const timeline = baseTimeline();

  // Linked roll between a and b (cut at 100):
  // - left wall at 50 (b has 50f head -> Start of media)
  // - right wall at 199 (b shortens to 1f -> limit undefined)
  assertDragParity(
    timeline,
    { kind: "roll", left: "a", right: "b" },
    ["a", "b"],
    100,
    120,
    [
      { frame: 100, track: 0, reach: 0 },
      { frame: 80.1, track: 0, reach: 0 },
      { frame: 80.4, track: 0, reach: 0 },
      { frame: 50, track: 0, reach: 0 },
      { frame: 20, track: 0, reach: 0 },
      { frame: 10, track: 0, reach: 0 },
      { frame: 50, track: 0, reach: 0 },
      { frame: 118, track: 0, reach: 5 },
      { frame: 120, track: 0, reach: 0 },
      { frame: 199, track: 0, reach: 0 },
      { frame: 230, track: 0, reach: 0 },
      { frame: 260, track: 0, reach: 0 },
      { frame: 199, track: 0, reach: 0 },
      { frame: 30, track: 0, reach: 0 },
    ],
  );

  // Alone roll on video side: checks cached cuts, cached other-kind partner, and Sound early/late readout.
  assertDragParity(
    timeline,
    { kind: "roll", left: "a", right: "b", alone: true },
    ["a", "b"],
    100,
    0,
    [
      { frame: 85.2, track: 0, reach: 0 },
      { frame: 85.4, track: 0, reach: 0 },
      { frame: 40, track: 0, reach: 0 },
      { frame: 25, track: 0, reach: 0 },
      { frame: 100, track: 0, reach: 5 },
      { frame: 115, track: 0, reach: 0 },
      { frame: 220, track: 0, reach: 0 },
      { frame: 240, track: 0, reach: 0 },
      { frame: 100, track: 0, reach: 0 },
    ],
  );

  // Alone roll on audio side: verifies inverted sign in Sound early/late readout.
  assertDragParity(
    timeline,
    { kind: "roll", left: "a-sound", right: "b-sound", alone: true },
    ["a-sound", "b-sound"],
    100,
    0,
    [
      { frame: 80, track: 2, reach: 0 },
      { frame: 30, track: 2, reach: 0 },
      { frame: 100, track: 2, reach: 0 },
      { frame: 130, track: 2, reach: 0 },
      { frame: 230, track: 2, reach: 0 },
    ],
  );
});

test("slip, slide, and move (valid, pieces, refused, track-create) match fresh uncached drags", () => {
  const timeline = baseTimeline([{ index: 1, locked: true }]);

  // Slip clip b (range [-50, 50]).
  assertDragParity(timeline, { kind: "slip", clipId: "b" }, ["b"], 150, 0, [
    { frame: 150, track: 0, reach: 0 },
    { frame: 130.1, track: 0, reach: 0 },
    { frame: 130.4, track: 0, reach: 0 },
    { frame: 50, track: 0, reach: 0 },
    { frame: 20, track: 0, reach: 0 },
    { frame: 200, track: 0, reach: 0 },
    { frame: 280, track: 0, reach: 0 },
    { frame: 150, track: 0, reach: 0 },
  ]);

  // Slide clip c between neighbors (or open gap).
  const contiguous = normalizeTimeline({
    ...baseTimeline(),
    clips: [
      makeClip("a", 0, 0, 100, {
        src: "a.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
      makeClip("b", 0, 100, 100, {
        src: "b.mp4",
        mediaStart: 50 / 30,
        sourceDuration: 200 / 30,
      }),
      makeClip("c", 0, 200, 100, {
        src: "c.mp4",
        mediaStart: 2,
        sourceDuration: 10,
      }),
    ],
  });
  assertDragParity(
    contiguous,
    { kind: "slide", clipId: "b" },
    ["b"],
    150,
    180,
    [
      { frame: 150, track: 0, reach: 0 },
      { frame: 165.1, track: 0, reach: 0 },
      { frame: 165.4, track: 0, reach: 0 },
      { frame: 178, track: 0, reach: 5 },
      { frame: 180, track: 0, reach: 0 },
      { frame: 280, track: 0, reach: 0 },
      { frame: 320, track: 0, reach: 0 },
      { frame: 40, track: 0, reach: 0 },
      { frame: 10, track: 0, reach: 0 },
    ],
  );

  // Move clip c: overwrite splitting d (pieces), sub-frame hold, snap toggle, locked V2 refusal,
  // wrong track kind (A1) refusal, and creating new track V3.
  const shortClipTimeline = normalizeTimeline({
    ...timeline,
    clips: timeline.clips.map((item) =>
      item.id === "c" ? { ...item, duration: 30 } : item,
    ),
  });
  const createdTrack = makeTrack(4, { kind: "video" });
  const createdTrackAlt = makeTrack(5, { kind: "video" });
  assertDragParity(
    shortClipTimeline,
    { kind: "move", clipId: "c", alone: false },
    ["c"],
    310,
    450,
    [
      { frame: 310, track: 0, reach: 0 },
      { frame: 430.1, track: 0, reach: 0 },
      { frame: 430.4, track: 0, reach: 0 },
      { frame: 430, track: 0, reach: 5 },
      { frame: 430, track: 1, reach: 0 },
      { frame: 430.2, track: 1, reach: 0 },
      { frame: 430, track: 2, reach: 0 },
      { frame: 430.3, track: 2, reach: 0 },
      { frame: 430, track: 4, reach: 0, create: [createdTrack] },
      { frame: 430.2, track: 4, reach: 0, create: [createdTrack] },
      {
        frame: 430,
        track: 5,
        reach: 0,
        create: [createdTrack, createdTrackAlt],
      },
      { frame: -100, track: 0, reach: 0 },
      { frame: -150, track: 0, reach: 0 },
    ],
  );

  // Linked V+A selection moved onto another video track: only picture changes track.
  assertDragParity(
    baseTimeline(),
    { kind: "move", clipId: "a", alone: false },
    ["a", "a-sound"],
    50,
    0,
    [
      { frame: 70.1, track: 1, reach: 0 },
      { frame: 70.4, track: 1, reach: 0 },
      { frame: 70, track: 2, reach: 0 },
      { frame: 70.2, track: 2, reach: 0 },
      { frame: 70, track: 0, reach: 0 },
    ],
  );
});

test("dropPreview overwrite, insert, refused, and snapTargets memoization match uncached calls", () => {
  const timeline = baseTimeline([{ index: 1, locked: true }]);
  const video = timeline.tracks[0]!;
  const lockedVideo = timeline.tracks[1]!;
  const audio = timeline.tracks[2]!;
  const placeholderAudio: Pick<Track, "index" | "kind"> = {
    index: 5,
    kind: "audio",
  };
  const extraVideo = makeTrack(4, { kind: "video" });
  const media: DraggedMedia = {
    kind: "video",
    src: "assets/drop.mp4",
    frames: 40,
    hasAudio: true,
  };
  const audioMedia: DraggedMedia = {
    kind: "audio",
    src: "assets/bed.wav",
    frames: 60,
  };

  const calls: Array<{
    media: DraggedMedia;
    track: Pick<Track, "index" | "kind">;
    frame: number;
    playhead: number;
    reach: number;
    create?: readonly Track[];
    mode?: "overwrite" | "insert";
  }> = [
    { media, track: video, frame: 320.1, playhead: 150, reach: 5 },
    { media, track: video, frame: 320.4, playhead: 150, reach: 5 },
    { media, track: video, frame: 320, playhead: 150, reach: 0 },
    {
      media,
      track: video,
      frame: 320,
      playhead: 150,
      reach: 0,
      mode: "insert",
    },
    {
      media,
      track: video,
      frame: 320.3,
      playhead: 150,
      reach: 0,
      mode: "insert",
    },
    { media, track: video, frame: 258, playhead: 150, reach: 5 },
    { media, track: video, frame: 260, playhead: 150, reach: 0 },
    { media, track: lockedVideo, frame: 320, playhead: 150, reach: 0 },
    { media, track: lockedVideo, frame: 320.4, playhead: 150, reach: 0 },
    { media, track: audio, frame: 320, playhead: 150, reach: 0 },
    { media, track: audio, frame: 320.2, playhead: 150, reach: 0 },
    { media, track: placeholderAudio, frame: 320, playhead: 150, reach: 0 },
    {
      media,
      track: extraVideo,
      frame: 320,
      playhead: 150,
      reach: 0,
      create: [extraVideo],
    },
    { media: audioMedia, track: audio, frame: 320, playhead: 200, reach: 5 },
    { media: audioMedia, track: audio, frame: 320.3, playhead: 200, reach: 5 },
  ];

  for (const call of calls) {
    const actual = dropPreview(
      timeline,
      call.media,
      call.track,
      call.frame,
      call.playhead,
      call.reach,
      call.create,
      call.mode,
    );
    const freshTimeline: Timeline = { ...timeline };
    const expected = dropPreview(
      freshTimeline,
      call.media,
      call.track,
      call.frame,
      call.playhead,
      call.reach,
      call.create,
      call.mode,
    );
    expect(canonicalPreview(timeline, actual)).toEqual(
      canonicalPreview(freshTimeline, expected),
    );
  }
});

test("mutating returned snapTargets or Preview.commands cannot poison caches", () => {
  const timeline = baseTimeline();
  const first = snapTargets(timeline, 150);
  const expected = first.map((item) => ({ ...item }));
  first.push({ frame: 99999, name: "Poison" });
  first.reverse();

  expect(snapTargets(timeline, 150)).toEqual(expected);
  expect(snapTargets(timeline, 225)).toEqual(snapTargets({ ...timeline }, 225));

  // Mutating commands on a cached trim preview does not corrupt the next call.
  const trimDrag = beginDrag(
    timeline,
    { kind: "trim", clipId: "b", edge: "end", ripple: false },
    new Set(["b"]),
    200,
    0,
  );
  const p1 = dragPreview(trimDrag, { frame: 280, track: 0, reach: 0 });
  const expectedCommands = structuredClone(p1.commands);
  p1.commands.push({ type: "split", at: 150, clipIds: ["b"] });

  const p2 = dragPreview(trimDrag, { frame: 290, track: 0, reach: 0 });
  expect(p2.commands).toEqual(expectedCommands);

  // Mutating caller-supplied create array does not poison move/drop caches.
  const mutableCreate: Track[] = [makeTrack(4, { kind: "video" })];
  const moveDrag = beginDrag(
    timeline,
    { kind: "move", clipId: "c", alone: false },
    new Set(["c"]),
    310,
    0,
  );
  const m1 = dragPreview(moveDrag, {
    frame: 340,
    track: 4,
    reach: 0,
    create: mutableCreate,
  });
  mutableCreate[0] = makeTrack(4, { kind: "audio" });
  const m2 = dragPreview(moveDrag, {
    frame: 340,
    track: 4,
    reach: 0,
    create: mutableCreate,
  });
  expect(m1.valid).toBe(true);
  expect(m2.valid).toBe(false);
  expect(m2.limit).toBe("Picture can't go on A3");
});

test("gain, fade, volume point, and speed ramp sweeps match fresh uncached drags", () => {
  const base = baseTimeline();
  const volumeAutomation = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "volume",
        points: [
          { t: 0, v: 1 },
          { t: 1.5, v: 0.5 },
          { t: 3, v: 1 },
        ],
      },
    ],
  });
  const speedAutomation = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 1, v: 1.5 },
          { t: 2, v: 1 },
        ],
      },
    ],
  });
  const rich = normalizeTimeline({
    ...base,
    clips: [
      ...base.clips.filter((item) => item.id !== "a-sound" && item.id !== "b"),
      makeClip("a-sound", 2, 0, 100, {
        link: "lk-a",
        src: "a.wav",
        mediaStart: 2,
        sourceDuration: 10,
        hasAudio: true,
        volume: 1,
        fadeIn: 10,
        fadeOut: 10,
        automation: volumeAutomation,
      }),
      makeClip("b", 0, 100, 100, {
        link: "lk-b",
        src: "b.mp4",
        mediaStart: 0,
        sourceDuration: 4,
        automation: speedAutomation,
      }),
    ],
  });

  // Gain sweep with repeated values.
  assertDragParity(
    rich,
    { kind: "gain", clipId: "a-sound", alone: false },
    ["a-sound"],
    50,
    0,
    [
      {
        frame: 50,
        track: 2,
        reach: 0,
        gain: { from: 1, dy: 0, body: 80, fine: false, lane: 1, fade: 1 },
      },
      {
        frame: 50,
        track: 2,
        reach: 0,
        gain: { from: 1, dy: 20, body: 80, fine: false, lane: 1, fade: 1 },
      },
      {
        frame: 51,
        track: 2,
        reach: 0,
        gain: { from: 1, dy: 20, body: 80, fine: false, lane: 1, fade: 1 },
      },
      {
        frame: 52,
        track: 2,
        reach: 0,
        gain: { from: 1, dy: -15, body: 80, fine: false, lane: 1, fade: 1 },
      },
    ],
  );

  // Fade sweep with sub-frame motion and clamping.
  assertDragParity(
    rich,
    { kind: "fade", clipId: "a-sound", edge: "fadeIn" },
    ["a-sound"],
    10,
    0,
    [
      { frame: 10, track: 2, reach: 0 },
      { frame: 25.1, track: 2, reach: 0 },
      { frame: 25.4, track: 2, reach: 0 },
      { frame: 120, track: 2, reach: 0 },
      { frame: 140, track: 2, reach: 0 },
      { frame: -10, track: 2, reach: 0 },
    ],
  );

  // Volume point sweep.
  assertDragParity(
    rich,
    { kind: "point", clipId: "a-sound", index: 1 },
    ["a-sound"],
    45,
    0,
    [
      { frame: 45, track: 2, reach: 0, level: { at: 40, body: 80 } },
      { frame: 55.1, track: 2, reach: 0, level: { at: 30, body: 80 } },
      { frame: 55.4, track: 2, reach: 0, level: { at: 30, body: 80 } },
      { frame: 120, track: 2, reach: 0, level: { at: 20, body: 80 } },
    ],
  );

  // Speed line sweep (both constant speed clip c and ramped clip b).
  assertDragParity(rich, { kind: "speedLine", clipId: "c" }, ["c"], 320, 0, [
    {
      frame: 320,
      track: 0,
      reach: 0,
      speed: { travel: 0, body: 40, fine: false },
    },
    {
      frame: 320,
      track: 0,
      reach: 8,
      speed: { travel: 15, body: 40, fine: false },
    },
    {
      frame: 321,
      track: 0,
      reach: 8,
      speed: { travel: 15, body: 40, fine: false },
    },
  ]);
  assertDragParity(rich, { kind: "speedLine", clipId: "b" }, ["b"], 120, 0, [
    {
      frame: 120,
      track: 0,
      reach: 0,
      speed: { travel: 0, body: 40, fine: false },
    },
    {
      frame: 120,
      track: 0,
      reach: 0,
      speed: { travel: 10, body: 40, fine: false },
    },
    {
      frame: 121,
      track: 0,
      reach: 0,
      speed: { travel: 10, body: 40, fine: false },
    },
  ]);

  // Speed point sweep (valid + source-limited).
  assertDragParity(
    rich,
    { kind: "speed", clipId: "b", index: 1 },
    ["b"],
    130,
    150,
    [
      {
        frame: 130,
        track: 0,
        reach: 0,
        speed: { travel: 0, body: 40, fine: false },
      },
      {
        frame: 140.1,
        track: 0,
        reach: 0,
        speed: { travel: 10, body: 40, fine: false },
      },
      {
        frame: 140.4,
        track: 0,
        reach: 0,
        speed: { travel: 10, body: 40, fine: false },
      },
      {
        frame: 130,
        track: 0,
        reach: 0,
        speed: { travel: 60, body: 40, fine: false },
      },
      {
        frame: 130.2,
        track: 0,
        reach: 0,
        speed: { travel: 60, body: 40, fine: false },
      },
    ],
  );

  // Sanity check that clipEnd helper stays consistent with base fixture.
  expect(clipEnd(rich.clips.find((c) => c.id === "b")!)).toBe(200);
});
