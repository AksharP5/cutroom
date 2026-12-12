import { expect, test } from "bun:test";
import { applyAll } from "../src/shared/timeline/apply";
import { elementBounds } from "../src/shared/timeline/clipTiming";
import { fraction } from "../src/shared/timeline/piece";
import {
  CommandSchema,
  TimelineSchema,
  isAudioKind,
} from "../src/shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  Timeline,
} from "../src/shared/timeline/schema";
import { newTrack, trackMix } from "../src/shared/timeline/tracks";
import { sameTransition } from "../src/shared/timeline/transition";
import { layerTracks } from "../src/server/resolve/layers";
import type { LayerTrack, TransitionEdge } from "../src/server/resolve/layers";
import { planResolveTimeline, simplify } from "../src/server/resolve/plan";
import type { ClipMedia } from "../src/server/resolve/plan";
import type { MediaFacts } from "../src/server/resolve/probe";

const FPS_30 = { num: 30, den: 1 };
const NTSC = { num: 30000, den: 1001 };

/** Original O(L^2) simplify used as a bit-exact reference for parity testing. */
function referenceSimplify<V>(
  values: readonly V[],
  numbers: (value: V) => number[],
  tolerance = 1e-4,
): { frame: number; value: V }[] {
  const points = values.map(numbers);
  const kept = [0];
  const straight = (from: number, to: number) => {
    for (let frame = from + 1; frame < to; frame++) {
      const share = (frame - from) / (to - from);
      const ok = points[frame]!.every(
        (value, index) =>
          Math.abs(
            points[from]![index]! +
              (points[to]![index]! - points[from]![index]!) * share -
              value,
          ) <= tolerance,
      );
      if (!ok) return false;
    }
    return true;
  };
  for (let to = 2; to < values.length; to++)
    if (!straight(kept.at(-1)!, to)) kept.push(to - 1);
  if (values.length > 1) kept.push(values.length - 1);
  return kept.map((frame) => ({ frame, value: values[frame]! }));
}

/** Original O(|L|^2 * N) layerTracks handle logic as an exact parity reference. */
function referenceLayerTracks(
  timeline: Timeline,
  native: ReadonlySet<string>,
): LayerTrack[] {
  const isZoomLayer = (clip: Clip) =>
    clip.adjustment && clip.region?.effect === "zoom";
  const { hidden } = trackMix(timeline);
  const byTrack = new Map<number, Clip[]>();
  const layers: LayerTrack[] = [];
  for (const clip of timeline.clips) {
    if (
      isAudioKind(clip.kind) ||
      native.has(clip.id) ||
      (clip.adjustment && !clip.grade && (!clip.region || isZoomLayer(clip))) ||
      !clip.enabled ||
      hidden.has(clip.track)
    )
      continue;
    if (clip.adjustment) {
      layers.push({
        track: clip.track,
        start: clip.start,
        end: clip.start + clip.duration,
        clips: [clip],
        flatten: true,
        handles: new Map(),
      });
      continue;
    }
    const clips = byTrack.get(clip.track);
    if (clips) clips.push(clip);
    else byTrack.set(clip.track, [clip]);
  }
  const apart = Math.round((10 * timeline.fps.num) / timeline.fps.den);
  for (const [track, clips] of byTrack) {
    let layer: LayerTrack | undefined;
    for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
      const end = clip.start + clip.duration;
      if (layer && clip.start - layer.end <= apart) {
        layer.clips.push(clip);
        layer.end = Math.max(layer.end, end);
        continue;
      }
      layer = {
        track,
        start: clip.start,
        end,
        clips: [clip],
        flatten: false,
        handles: new Map(),
      };
      layers.push(layer);
    }
  }
  for (const layer of layers) {
    const handles = new Map<string, TransitionEdge[]>();
    const opens = (clip: Clip, edge: TransitionEdge) => {
      const transition = edge === "in" ? clip.transitionIn : clip.transitionOut;
      const cut = edge === "in" ? clip.start : clip.start + clip.duration;
      return timeline.clips.some(
        (other) =>
          other.track === clip.track &&
          !layer.clips.includes(other) &&
          (edge === "in"
            ? other.start + other.duration === cut &&
              sameTransition(transition, other.transitionOut)
            : other.start === cut &&
              sameTransition(transition, other.transitionIn)),
      );
    };
    for (const clip of layer.clips) {
      const edges = (["in", "out"] as const).filter((edge) =>
        opens(clip, edge),
      );
      if (!edges.length) continue;
      handles.set(clip.id, edges);
      const bounds = elementBounds(clip);
      if (edges.includes("in"))
        layer.start = Math.min(layer.start, bounds.start);
      if (edges.includes("out")) layer.end = Math.max(layer.end, bounds.end);
    }
    layer.handles = handles;
  }
  return layers.sort((a, b) => a.track - b.track || a.start - b.start);
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const makeFacts = (
  path: string,
  options: {
    fps?: { num: number; den: number };
    duration?: number;
    video?: boolean;
    audio?: boolean;
    timecode?: number;
  } = {},
): MediaFacts => {
  const fps = options.fps ?? FPS_30;
  const duration = options.duration ?? 600;
  return {
    path,
    video:
      options.video === false
        ? null
        : {
            rate: fps,
            width: 1920,
            height: 1080,
            pictures: {
              origin: fraction(0n),
              rate: fps,
              count: BigInt(Math.ceil((duration * fps.num) / fps.den)),
            },
            timecode: options.timecode ?? 0,
          },
    audio:
      options.audio === false
        ? null
        : { channels: 2, sampleRate: 48000, codec: "pcm_s16le" },
    duration,
  };
};

test("simplify matches reference on short, flat, ramp, stepped, curve, and boundary-tie 1D/2D/4D inputs", () => {
  const cases1d: { name: string; values: number[]; tolerance?: number }[] = [
    { name: "single", values: [42] },
    { name: "pair", values: [0, 1] },
    { name: "triple-straight", values: [0, 0.5, 1] },
    { name: "triple-bent", values: [0, 0.6, 1] },
    { name: "flat-zero", values: Array.from({ length: 200 }, () => 0) },
    {
      name: "flat-large",
      values: Array.from({ length: 200 }, () => 1e6 + 0.125),
    },
    {
      name: "ramp-decimal-zero-tol",
      values: Array.from({ length: 80 }, (_, i) => i * 0.1),
      tolerance: 0,
    },
    {
      name: "ramp-fractional",
      values: Array.from({ length: 200 }, (_, i) => (i * 1001) / 30000 - 12.5),
    },
    {
      name: "step-at-exact-tolerance",
      values: [0, 1e-4, 0, 1e-4, 0, 1e-4 + 1e-16, 0, 1e-4 - 1e-16, 0],
      tolerance: 1e-4,
    },
    {
      name: "step-boundary-ties-large-offset",
      values: Array.from({ length: 120 }, (_, i) =>
        i % 3 === 1 ? 1000 + 1e-4 : 1000,
      ),
      tolerance: 1e-4,
    },
    {
      name: "tiny-tolerance",
      values: Array.from(
        { length: 150 },
        (_, i) => Math.sin(i * 0.05) * 1e-10 + i * 1e-12,
      ),
      tolerance: 1e-12,
    },
    {
      name: "near-zero-deltas",
      values: Array.from({ length: 100 }, (_, i) =>
        i < 50 ? 1e-15 * i : 5e-14 + (i - 50) * 1e-4,
      ),
      tolerance: 1e-4,
    },
    {
      name: "sine-wave-volume-db",
      values: Array.from(
        { length: 400 },
        (_, i) => -12 + 12 * Math.sin((i / 400) * Math.PI * 3),
      ),
      tolerance: 0.01,
    },
    {
      name: "quadratic-ease-hold",
      values: Array.from({ length: 300 }, (_, i) =>
        i < 40
          ? 0
          : i < 120
            ? ((i - 40) / 80) ** 2 * 100
            : i < 240
              ? 100
              : (1 - ((i - 240) / 60) ** 2) * 100,
      ),
    },
    {
      name: "negative-tolerance",
      values: [0, 0, 0, 0, 0],
      tolerance: -1e-4,
    },
  ];

  for (const { values, tolerance } of cases1d) {
    expect(simplify(values, (v) => [v], tolerance)).toEqual(
      referenceSimplify(values, (v) => [v], tolerance),
    );
  }

  // 2D position/scale curves (including zoom-like perspective curve).
  const points2d = Array.from({ length: 500 }, (_, frame) => {
    const t = frame < 50 ? frame / 50 : frame < 450 ? 1 : (500 - frame) / 50;
    const ease = t * t * (3 - 2 * t);
    const scale = 1000 / (1000 - 400 * ease);
    return { x: scale * (120 * ease - 30), y: scale * (-80 * ease + 15) };
  });
  expect(simplify(points2d, (p) => [p.x, p.y])).toEqual(
    referenceSimplify(points2d, (p) => [p.x, p.y]),
  );

  // 4D crop curve.
  const crops4d = Array.from({ length: 240 }, (_, i) => ({
    top: i < 60 ? i * 1.5 : 90,
    right: Math.sin(i / 20) * 50,
    bottom: i > 180 ? (i - 180) ** 2 * 0.05 : 0,
    left: 100,
  }));
  expect(simplify(crops4d, (c) => [c.top, c.right, c.bottom, c.left])).toEqual(
    referenceSimplify(crops4d, (c) => [c.top, c.right, c.bottom, c.left]),
  );
});

test("simplify matches reference across seeded differential fuzzing with boundary ties", () => {
  const rand = mulberry32(0x5eed1234);
  const tolerances = [0, 1e-9, 1e-4, 0.01];

  for (let trial = 0; trial < 120; trial++) {
    const dims = trial % 3 === 0 ? 1 : trial % 3 === 1 ? 2 : 4;
    const length = 20 + Math.floor(rand() * 200);
    const tol = tolerances[trial % tolerances.length]!;
    const mode = trial % 5;
    const base = (rand() - 0.5) * 2000;
    const slope = Array.from({ length: dims }, () => (rand() - 0.5) * 10);

    const values: number[][] = [];
    for (let i = 0; i < length; i++) {
      const point: number[] = [];
      for (let d = 0; d < dims; d++) {
        if (mode === 0) {
          // Piecewise linear + noise near tolerance boundary.
          const jitter =
            rand() < 0.25
              ? (rand() < 0.5 ? 1 : -1) * tol * (1 + (rand() - 0.5) * 1e-11)
              : (rand() - 0.5) * tol * 1.8;
          point.push(base + slope[d]! * i + jitter);
        } else if (mode === 1) {
          // Smooth curve with flat plateaus.
          const phase = i < length / 3 ? 0 : i < (2 * length) / 3 ? i : length;
          point.push(Math.sin(phase * 0.07 + d) * 50 + Math.cos(phase * 0.03));
        } else if (mode === 2) {
          // Random walk with occasional large jumps.
          const prev = i === 0 ? base : values[i - 1]![d]!;
          const step =
            rand() < 0.1 ? (rand() - 0.5) * 20 : (rand() - 0.5) * tol * 4;
          point.push(prev + step);
        } else if (mode === 3) {
          // Exact tolerance stair-steps to probe floating-point ties.
          point.push(base + Math.floor(i / 4) * tol + (i % 2) * tol * 0.5);
        } else {
          // Cubic polynomial + ramp.
          const u = i / length;
          point.push((u * u * u - 0.5 * u) * (d + 1) * 100);
        }
      }
      values.push(point);
    }

    const fast = simplify(values, (v) => v, tol);
    const ref = referenceSimplify(values, (v) => v, tol);
    expect(fast).toEqual(ref);
  }
});

test("simplify handles an 18,000-frame zoomed clip accurately in linear time", () => {
  const frames = 18_000;
  const values = Array.from({ length: frames }, (_, frame) => {
    const t =
      frame < 30
        ? frame / 30
        : frame < frames - 30
          ? 1
          : (frames - 1 - frame) / 29;
    const ease = t * t * (3 - 2 * t);
    const scale = 1000 / (1000 - 450 * ease);
    return { x: scale * (240 * ease), y: scale * (-135 * ease) };
  });
  const keys = simplify(values, (p) => [p.x, p.y], 1e-4);
  expect(keys[0]!.frame).toBe(0);
  expect(keys.at(-1)!.frame).toBe(frames - 1);
  // The ~17,940-frame flat hold between the two 30-frame ramps collapses completely.
  expect(keys.length).toBeLessThan(80);
  // Every intermediate frame must lie within tolerance of the linear interpolation.
  let seg = 0;
  for (let frame = 0; frame < frames; frame++) {
    while (seg + 1 < keys.length && keys[seg + 1]!.frame < frame) seg++;
    const a = keys[seg]!;
    const b = keys[Math.min(seg + 1, keys.length - 1)]!;
    const share =
      a.frame === b.frame ? 0 : (frame - a.frame) / (b.frame - a.frame);
    const ix = a.value.x + (b.value.x - a.value.x) * share;
    const iy = a.value.y + (b.value.y - a.value.y) * share;
    expect(Math.abs(ix - values[frame]!.x)).toBeLessThanOrEqual(1e-4);
    expect(Math.abs(iy - values[frame]!.y)).toBeLessThanOrEqual(1e-4);
  }
});

test("planResolveTimeline preserves FCPXML, volume, links, retimes, transitions, zooms, and notes across complex timelines", () => {
  const empty = TimelineSchema.parse({
    fps: NTSC,
    duration: 480,
    tracks: [
      newTrack(0, "video"),
      newTrack(1, "video"),
      newTrack(2, "video"),
      newTrack(3, "audio"),
      newTrack(4, "audio"),
    ],
    clips: [],
    markers: [],
    range: { in: null, out: null },
  });
  const commands: CommandInput[] = [
    // Gap at [0, 30), then linked shot on V1 + A1.
    {
      type: "insert",
      track: 0,
      at: 30,
      clip: {
        id: "v1-a",
        kind: "video",
        src: "a.mp4",
        duration: 90,
        mediaStart: 1,
      },
      linkedAudio: { id: "a1-a", track: 3 },
    },
    // Second V1 shot with a dissolve and retimed linked audio.
    {
      type: "insert",
      track: 0,
      at: 120,
      clip: {
        id: "v1-b",
        kind: "video",
        src: "b.mp4",
        duration: 90,
        mediaStart: 2,
      },
      linkedAudio: { id: "a1-b", track: 3 },
    },
    // Standalone audio on A2 with constant automation and gain FX.
    {
      type: "insert",
      track: 4,
      at: 0,
      clip: {
        id: "bed-flat",
        kind: "audio",
        src: "music.wav",
        duration: 150,
      },
    },
    // Standalone audio on A2 with varying volume automation.
    {
      type: "insert",
      track: 4,
      at: 180,
      clip: {
        id: "bed-auto",
        kind: "audio",
        src: "music.wav",
        duration: 120,
      },
    },
    // Embedded audio video on V1 (retimed -> separated; hasAudio set below).
    {
      type: "insert",
      track: 0,
      at: 210,
      clip: {
        id: "v1-emb-retime",
        kind: "video",
        src: "a.mp4",
        duration: 60,
        mediaStart: 3,
        muted: true,
      },
    },
    // Embedded audio video on V2 with volume automation -> separated.
    {
      type: "insert",
      track: 1,
      at: 60,
      clip: {
        id: "v2-emb-auto",
        kind: "video",
        src: "b.mp4",
        duration: 120,
        mediaStart: 1,
        muted: true,
      },
    },
    // Adjustment zoom layer on V3 over V1/V2.
    {
      type: "insert",
      track: 2,
      at: 45,
      clip: {
        id: "zoom-adj",
        kind: "adjustment",
        duration: 60,
        region: {
          effect: "zoom",
          box: { x: 0.2, y: 0.2, width: 0.5, height: 0.5 },
        },
      },
    },
    {
      type: "setTransition",
      from: "v1-a",
      to: "v1-b",
      transition: { duration: 20 },
    },
    {
      type: "setTiming",
      clipId: "v1-emb-retime",
      mediaStart: 3,
      playbackRate: 1.5,
    },
    {
      type: "setClip",
      clipId: "bed-flat",
      volume: 0.5,
      automation: {
        volume: [
          { frame: 0, gain: 1 },
          { frame: 150, gain: 1 },
        ],
      },
    },
    {
      type: "setClip",
      clipId: "bed-auto",
      automation: {
        volume: [
          { frame: 0, gain: 0.2 },
          { frame: 60, gain: 1 },
          { frame: 120, gain: 0.2 },
        ],
      },
    },
    { type: "setMarker", frame: 30, name: "M1", color: "blue" },
    { type: "setMarker", frame: 30, name: "M1-dup", color: "red" },
  ];
  const lengths = new Map([
    ["a.mp4", 30],
    ["b.mp4", 30],
    ["music.wav", 30],
  ]);
  const rawTimeline = applyAll(
    empty,
    commands.map((c) => CommandSchema.parse(c)),
    { mediaLengths: lengths },
  );
  // Mark embedded video clips as carrying embedded audio, then automate one of them.
  const withEmbedded: Timeline = {
    ...rawTimeline,
    clips: rawTimeline.clips.map((clip) =>
      clip.id === "v1-emb-retime" || clip.id === "v2-emb-auto"
        ? { ...clip, hasAudio: true, link: null }
        : clip,
    ),
  };
  const timeline = applyAll(withEmbedded, [
    CommandSchema.parse({
      type: "setClip",
      clipId: "v2-emb-auto",
      automation: {
        volume: [
          { frame: 0, gain: 1 },
          { frame: 60, gain: 0.25 },
          { frame: 120, gain: 1 },
        ],
      },
    }),
  ]);
  const files: Record<string, ClipMedia> = {
    "a.mp4": {
      kind: "file",
      facts: makeFacts("/media/a.mp4", { fps: NTSC, duration: 30 }),
    },
    "b.mp4": {
      kind: "file",
      facts: makeFacts("/media/b.mp4", { fps: NTSC, duration: 30 }),
    },
    "music.wav": {
      kind: "file",
      facts: makeFacts("/media/music.wav", {
        fps: NTSC,
        duration: 30,
        video: false,
      }),
    },
  };
  const media = new Map(
    timeline.clips.flatMap((clip) =>
      clip.src && files[clip.src] ? [[clip.id, files[clip.src]!] as const] : [],
    ),
  );
  const plan = planResolveTimeline({
    name: "Complex",
    timeline,
    size: { width: 1920, height: 1080 },
    media,
  });

  // Duplicate marker dropped with note; surviving marker exported.
  expect(plan.timelineMarkers).toHaveLength(1);
  expect(plan.notes).toContainEqual(
    expect.stringContaining("one marker per frame"),
  );
  // Flat automation clip collapses to static -6.0206dB without keyframeAnimation.
  expect(plan.fcpxml).toContain('<adjust-volume amount="-6.0206dB"/>');
  // Varying automation clips carry keyframeAnimation.
  expect(
    plan.fcpxml.match(/<param name="amount" value="[^"]+dB">/g),
  ).toHaveLength(2);
  // Retimed embedded clip produces both video and audio retime entries and a link pair.
  expect(plan.retimes.filter((r) => r.percent === 150)).toHaveLength(2);
  expect(plan.links.some((group) => group.length === 2)).toBe(true);
  // Adjustment zoom targets v1-a (overlapping [45, 105)) and v2-emb-auto (overlapping [60, 105)).
  expect(plan.fcpxml).toContain('<param name="position"');
  expect(plan.fcpxml).toContain('<param name="scale"');
});

test("planResolveTimeline folds static gain FX, automates gain-FX lanes, and attaches across gaps and overlaps", () => {
  const empty = TimelineSchema.parse({
    fps: FPS_30,
    duration: 240,
    tracks: [
      newTrack(0, "video"),
      newTrack(1, "video"),
      { ...newTrack(2, "audio"), volume: 0.5 },
    ],
    clips: [],
    markers: [],
    range: { in: null, out: null },
  });
  const base = applyAll(
    empty,
    [
      {
        type: "insert",
        track: 0,
        at: 30,
        clip: {
          id: "v1",
          kind: "video",
          src: "a.mp4",
          duration: 60,
          mediaStart: 1,
          muted: true,
        },
      },
      {
        type: "insert",
        track: 1,
        at: 10,
        clip: {
          id: "v2-in-gap",
          kind: "video",
          src: "a.mp4",
          duration: 40,
          mediaStart: 1,
          muted: true,
        },
      },
      {
        type: "insert",
        track: 2,
        at: 0,
        clip: {
          id: "a-static-fx",
          kind: "audio",
          src: "m.wav",
          duration: 90,
          mediaStart: 1,
        },
      },
      {
        type: "insert",
        track: 2,
        at: 120,
        clip: {
          id: "a-auto-fx",
          kind: "audio",
          src: "m.wav",
          duration: 90,
          mediaStart: 1,
        },
      },
      {
        type: "setClip",
        clipId: "a-static-fx",
        fx: [{ type: "gain", params: { gain: 6 } }],
      },
      {
        type: "setClip",
        clipId: "a-auto-fx",
        fx: [{ type: "gain", params: { gain: 0 } }],
      },
    ].map((c) => CommandSchema.parse(c)),
    {
      mediaLengths: new Map([
        ["a.mp4", 60],
        ["m.wav", 60],
      ]),
    },
  );
  const timeline: Timeline = {
    ...base,
    clips: base.clips.map((clip) =>
      clip.id === "a-auto-fx" && clip.fx[0]
        ? {
            ...clip,
            automation: JSON.stringify({
              version: 1,
              lanes: [
                {
                  target: `fx.${clip.fx[0].id}.gain`,
                  points: [
                    { t: 0, v: 0 },
                    { t: 1.5, v: 6 },
                    { t: 3, v: 0 },
                  ],
                },
              ],
            }),
          }
        : clip,
    ),
  };
  const vMedia: ClipMedia = {
    kind: "file",
    facts: makeFacts("/media/a.mp4", { duration: 60, audio: false }),
  };
  const aMedia: ClipMedia = {
    kind: "file",
    facts: makeFacts("/media/m.wav", { duration: 60, video: false }),
  };
  const media = new Map<string, ClipMedia>([
    ["v1", vMedia],
    ["v2-in-gap", vMedia],
    ["a-static-fx", aMedia],
    ["a-auto-fx", aMedia],
  ]);

  const plan = planResolveTimeline({
    name: "GainFx",
    timeline,
    size: { width: 1920, height: 1080 },
    media,
  });
  // Track volume 0.5 (-6.0206 dB) + static +6 dB gain FX folds to -0.0206 dB (flat, no keyframes).
  expect(plan.fcpxml).toContain('<adjust-volume amount="-0.0206dB"/>');
  // Automated gain-FX lane emits keyframeAnimation.
  expect(
    plan.fcpxml.match(/<param name="amount" value="[^"]+dB">/g),
  ).toHaveLength(1);
  // Connected clip inside opening gap attaches to the gap slot cleanly.
  expect(plan.fcpxml).toContain('lane="1"');

  // Overlapping synthetic V1 clips exercise the non-partitioned slot fallback cleanly.
  const overlapTimeline: Timeline = {
    ...timeline,
    clips: [
      ...timeline.clips,
      {
        ...timeline.clips.find((c) => c.id === "v1")!,
        id: "v1-overlap",
        start: 45,
      },
    ],
  };
  media.set("v1-overlap", vMedia);
  const overlapPlan = planResolveTimeline({
    name: "OverlapV1",
    timeline: overlapTimeline,
    size: { width: 1920, height: 1080 },
    media,
  });
  expect(overlapPlan.placements.filter((p) => p.kind === "video")).toHaveLength(
    3,
  );
});

test("planResolveTimeline scales cleanly on 500 linked pairs and 500 embedded clips", () => {
  const buildLinked = (count: number) => {
    const clips: Clip[] = [];
    const media = new Map<string, ClipMedia>();
    const vFacts = makeFacts("/media/cam.mp4", {
      duration: 1200,
      audio: false,
    });
    const aFacts = makeFacts("/media/mic.wav", {
      duration: 1200,
      video: false,
    });
    const vMedia: ClipMedia = { kind: "file", facts: vFacts };
    const aMedia: ClipMedia = { kind: "file", facts: aFacts };
    const clipDuration = 60;
    for (let i = 0; i < count; i++) {
      const retimed = i % 5 === 0;
      const start = i * clipDuration;
      const link = `link-${i}`;
      const base = TimelineSchema.parse({
        fps: FPS_30,
        duration: count * clipDuration,
        tracks: [newTrack(0, "video"), newTrack(1, "audio")],
        clips: [],
        markers: [],
        range: { in: null, out: null },
      });
      // Build via schema-valid clips directly to keep fixture construction O(N).
      const [vClip, aClip] = applyAll(
        base,
        [
          CommandSchema.parse({
            type: "insert",
            track: 0,
            at: start,
            clip: {
              id: `v-${i}`,
              kind: "video",
              src: "cam.mp4",
              duration: clipDuration,
              mediaStart: (i % 10) + 1,
            },
            linkedAudio: { id: `a-${i}`, track: 1 },
          }),
        ],
        { mediaLengths: new Map([["cam.mp4", 1200]]) },
      ).clips;
      clips.push({
        ...vClip!,
        link,
        playbackRate: retimed ? 1.5 : 1,
      });
      clips.push({
        ...aClip!,
        src: "mic.wav",
        link,
        playbackRate: retimed ? 1.5 : 1,
      });
      media.set(`v-${i}`, vMedia);
      media.set(`a-${i}`, aMedia);
    }
    const timeline: Timeline = {
      fps: FPS_30,
      duration: count * clipDuration,
      tracks: [newTrack(0, "video"), newTrack(1, "audio")],
      clips,
      markers: [],
      range: { in: null, out: null },
    };
    return planResolveTimeline({
      name: "Linked500",
      timeline,
      size: { width: 1920, height: 1080 },
      media,
    });
  };

  const linkedPlan = buildLinked(500);
  expect(linkedPlan.placements).toHaveLength(1000);
  expect(linkedPlan.retimes).toHaveLength(200);
  expect(linkedPlan.links).toHaveLength(100);

  // 500 embedded video clips, 50% retimed.
  const embeddedClips: Clip[] = [];
  const embeddedMedia = new Map<string, ClipMedia>();
  const avMedia: ClipMedia = {
    kind: "file",
    facts: makeFacts("/media/av.mp4", { duration: 1200, audio: true }),
  };
  const sampleBase = applyAll(
    TimelineSchema.parse({
      fps: FPS_30,
      duration: 60,
      tracks: [newTrack(0, "video")],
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
          id: "seed",
          kind: "video",
          src: "av.mp4",
          duration: 60,
          mediaStart: 1,
        },
      }),
    ],
    { mediaLengths: new Map([["av.mp4", 1200]]) },
  ).clips[0]!;
  for (let i = 0; i < 500; i++) {
    const id = `emb-${i}`;
    embeddedClips.push({
      ...sampleBase,
      id,
      start: i * 60,
      hasAudio: true,
      link: null,
      playbackRate: i % 2 === 0 ? 1.25 : 1,
    });
    embeddedMedia.set(id, avMedia);
  }
  const embeddedPlan = planResolveTimeline({
    name: "Embedded500",
    timeline: {
      fps: FPS_30,
      duration: 500 * 60,
      tracks: [newTrack(0, "video")],
      clips: embeddedClips,
      markers: [],
      range: { in: null, out: null },
    },
    size: { width: 1920, height: 1080 },
    media: embeddedMedia,
  });
  expect(embeddedPlan.placements).toHaveLength(1000);
  expect(embeddedPlan.retimes).toHaveLength(500);
  expect(embeddedPlan.links).toHaveLength(250);
});

test("layerTracks matches reference across 500+ non-native clips, mixed native/non-native, and both-edge transitions", () => {
  const sampleBase = applyAll(
    TimelineSchema.parse({
      fps: FPS_30,
      duration: 60,
      tracks: [newTrack(0, "video")],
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
          id: "seed",
          kind: "video",
          src: "shot.mp4",
          duration: 30,
          mediaStart: 1,
        },
      }),
    ],
    { mediaLengths: new Map([["shot.mp4", 1000]]) },
  ).clips[0]!;

  // 1) 600 non-native clips on V2 split into two stretches by a >10s gap.
  const manyNonNative: Clip[] = [];
  for (let i = 0; i < 600; i++) {
    const start = i < 300 ? i * 30 : 300 * 30 + 600 + (i - 300) * 30;
    manyNonNative.push({
      ...sampleBase,
      id: `t-${i}`,
      kind: "element",
      src: null,
      textPreview: `Title ${i}`,
      track: 1,
      start,
      duration: 30,
      hasAudio: false,
    });
  }
  const timelineMany: Timeline = {
    fps: FPS_30,
    duration: 20_000,
    tracks: [newTrack(0, "video"), newTrack(1, "video")],
    clips: manyNonNative,
    markers: [],
    range: { in: null, out: null },
  };
  const manyFast = layerTracks(timelineMany, new Set());
  const manyRef = referenceLayerTracks(timelineMany, new Set());
  expect(manyFast).toEqual(manyRef);
  expect(manyFast).toHaveLength(2);

  // 2) Mixed native/non-native clips with transitions on in, out, both edges,
  // internal layer transitions, mismatched transitions, and multiple tracks.
  const dissolve10 = {
    kind: "dissolve" as const,
    duration: 10,
    alignment: "center" as const,
  };
  const dip12 = {
    kind: "dip" as const,
    duration: 12,
    alignment: "center" as const,
  };
  const mixedClips: Clip[] = [
    // V1: native -> non-native (dissolve) -> non-native (dissolve inside same layer) -> native (dip)
    {
      ...sampleBase,
      id: "v1-nat-0",
      track: 0,
      start: 0,
      duration: 60,
      transitionOut: dissolve10,
    },
    {
      ...sampleBase,
      id: "v1-ramp-1",
      track: 0,
      start: 60,
      duration: 60,
      transitionIn: dissolve10,
      transitionOut: dissolve10,
    },
    {
      ...sampleBase,
      id: "v1-ramp-2",
      track: 0,
      start: 120,
      duration: 60,
      transitionIn: dissolve10,
      transitionOut: dip12,
    },
    {
      ...sampleBase,
      id: "v1-nat-3",
      track: 0,
      start: 180,
      duration: 60,
      transitionIn: dip12,
    },
    // V1: single non-native clip sandwiched between two native clips -> handles on BOTH in and out.
    {
      ...sampleBase,
      id: "v1-nat-4",
      track: 0,
      start: 600,
      duration: 60,
      transitionOut: dissolve10,
    },
    {
      ...sampleBase,
      id: "v1-both-5",
      track: 0,
      start: 660,
      duration: 60,
      transitionIn: dissolve10,
      transitionOut: dip12,
    },
    {
      ...sampleBase,
      id: "v1-nat-6",
      track: 0,
      start: 720,
      duration: 60,
      transitionIn: dip12,
    },
    // V2: mismatched transition duration -> must not produce a handle.
    {
      ...sampleBase,
      id: "v2-nat-0",
      track: 1,
      start: 0,
      duration: 60,
      transitionOut: dissolve10,
    },
    {
      ...sampleBase,
      id: "v2-non-1",
      track: 1,
      start: 60,
      duration: 60,
      transitionIn: dip12,
    },
    // V3: adjustment layer (blur) with transition into native clip on same track.
    {
      ...sampleBase,
      id: "v3-adj",
      track: 2,
      start: 100,
      duration: 40,
      adjustment: true,
      region: {
        effect: "blur",
        box: { x: 0, y: 0, width: 1, height: 1 },
        ease: "ease-in-out",
        in: 6,
        out: 6,
        blur: 8,
        dim: 0,
        area: "inside",
        radius: 0,
        feather: 0,
      },
      transitionOut: dissolve10,
    },
    {
      ...sampleBase,
      id: "v3-nat",
      track: 2,
      start: 140,
      duration: 40,
      transitionIn: dissolve10,
    },
  ];
  const timelineMixed: Timeline = {
    fps: FPS_30,
    duration: 1000,
    tracks: [newTrack(0, "video"), newTrack(1, "video"), newTrack(2, "video")],
    clips: mixedClips,
    markers: [],
    range: { in: null, out: null },
  };
  const native = new Set([
    "v1-nat-0",
    "v1-nat-3",
    "v1-nat-4",
    "v1-nat-6",
    "v2-nat-0",
    "v3-nat",
  ]);
  const mixedFast = layerTracks(timelineMixed, native);
  const mixedRef = referenceLayerTracks(timelineMixed, native);
  expect(mixedFast).toEqual(mixedRef);
  expect(mixedFast[0]!.handles).toEqual(
    new Map<string, TransitionEdge[]>([
      ["v1-ramp-1", ["in"]],
      ["v1-ramp-2", ["out"]],
    ]),
  );
  expect(mixedFast[1]!.handles).toEqual(
    new Map<string, TransitionEdge[]>([["v1-both-5", ["in", "out"]]]),
  );
  expect(mixedFast[2]!.handles.size).toBe(0);
});
