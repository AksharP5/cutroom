import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAutomation } from "@hyperframes/core/audio-automation";
import { parseAudioFxChain } from "@hyperframes/core/audio-fx";
import { sampleAutomationLane } from "@hyperframes/core/audio-automation";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  MAX_BATCH_COMMANDS,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import {
  parseComposition,
  patchComposition,
  settingsOf,
  timelineContent,
} from "../src/server/timeline/composition";
import { compactFxNode } from "../src/shared/timeline/fx";
import {
  DuckRequestSchema,
  LoudnessRequestSchema,
} from "../src/shared/timeline/audioRequests";
import {
  duckPlan,
  duckPoints,
  duckWithin,
  loudnessPlan,
  normalizedGain,
} from "../src/server/timeline/audio";
import { withVolumePoints } from "../src/shared/timeline/mix";
import { countingIds } from "./clip-ids";

const mediaLengths = new Map([["voice.wav", 20]]);
const page = (body: string) =>
  `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-duration="12" data-fps="30">\n${body}\n</main></body></html>\n`;
const voice = (attributes = "") =>
  page(
    `<audio id="voice" src="voice.wav" data-start="0" data-duration="10" data-track-index="0"${attributes}></audio>`,
  );

function edit(html: string, commands: CommandInput[]) {
  const parsed = parseComposition(html, emptyTimelineSettings(), {
    mediaLengths,
  });
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      { newId: countingIds },
    ),
  );
  const output = patchComposition(parsed, timeline, new Map());
  const read = parseComposition(output, settingsOf(timeline), {
    mediaLengths,
  }).timeline;
  // What was written reads back as exactly the timeline the engine produced.
  expect(timelineContent(read)).toEqual(timelineContent(timeline));
  return { output, read };
}
const chainOf = (html: string, id: string) =>
  parseAudioFxChain(
    new RegExp(`<[^>]*id="${id}"[^>]*data-fx-chain="([^"]*)"`)
      .exec(html)![1]!
      .replaceAll("&quot;", '"'),
  );

test("a preset and an effect land as one chain in signal order, and an id bypasses an effect without touching its settings", () => {
  const { output, read } = edit(voice(), [
    {
      type: "setClip",
      clipId: "voice",
      fx: [
        { preset: "rumble-cut" },
        { type: "limiter", params: { limit: -6 } },
      ],
    },
  ]);
  expect(read.clips[0]!.fx.map(compactFxNode)).toEqual([
    {
      id: "n1",
      type: "highpass",
      label: "Cut Rumble",
      preset: "rumble-cut",
      params: { frequency: 100 },
    },
    { id: "n2", type: "limiter", params: { limit: -6 } },
  ]);
  expect(chainOf(output, "voice").nodes.map((node) => node.type)).toEqual([
    "highpass",
    "limiter",
  ]);
  const bypassed = edit(output, [
    {
      type: "setClip",
      clipId: "voice",
      fx: [
        { id: "n1", type: "highpass" },
        { id: "n2", type: "limiter", enabled: false },
      ],
    },
  ]);
  expect(bypassed.read.clips[0]!.fx.map(compactFxNode)).toEqual([
    {
      id: "n1",
      type: "highpass",
      label: "Cut Rumble",
      preset: "rumble-cut",
      params: { frequency: 100 },
    },
    { id: "n2", type: "limiter", enabled: false, params: { limit: -6 } },
  ]);
  expect(chainOf(bypassed.output, "voice").nodes[1]!.enabled).toBe(false);
  // An empty chain removes the attribute.
  expect(
    edit(bypassed.output, [{ type: "setClip", clipId: "voice", fx: [] }])
      .output,
  ).not.toContain("data-fx-chain");
});

test("a new carve drops the replaced cuts' effect lanes, so its cuts stay static, and keeps the bed's volume and other effects' lanes", () => {
  const attribute = (value: object) =>
    JSON.stringify(value).replaceAll('"', "&quot;");
  const chain = {
    version: 1,
    nodes: [
      { type: "peaking", id: "n1", fromCarve: true, params: { gain: -6 } },
      { type: "gain", id: "n2" },
    ],
  };
  const automation = {
    version: 1,
    lanes: [
      {
        target: "volume",
        points: [
          { t: 0, v: 1 },
          { t: 5, v: 0.5 },
        ],
      },
      {
        target: "fx.n1.gain",
        points: [
          { t: 0, v: -6 },
          { t: 5, v: 0 },
        ],
      },
      {
        target: "fx.n2.gain",
        points: [
          { t: 0, v: 0 },
          { t: 5, v: -3 },
        ],
      },
    ],
  };
  const carve = {
    sources: ["narration"],
    strength: 0.25,
    bands: [{ freq: 2500, gainDb: -6, q: 1.4 }],
  };
  // On its own, and with a volume change in the same command.
  for (const volume of [undefined, [{ frame: 0, gain: 0.5 }]]) {
    const { read } = edit(
      voice(
        ` data-fx-chain="${attribute(chain)}" data-automation="${attribute(automation)}"`,
      ),
      [
        {
          type: "setClip",
          clipId: "voice",
          carve,
          ...(volume && { automation: { volume } }),
        },
      ],
    );
    const [bed] = read.clips;
    // The new cut reuses the freed id n1 and must not inherit the old cut's envelope.
    expect(bed!.fx.map(({ id, carve }) => [id, carve ?? false])).toEqual([
      ["n1", true],
      ["n2", false],
    ]);
    expect(
      JSON.parse(bed!.automation!).lanes.map(
        ({ target }: { target: string }) => target,
      ),
    ).toEqual(volume ? ["fx.n2.gain", "volume"] : ["volume", "fx.n2.gain"]);
  }
});

test("a job adds one effect named for the problem, after what is already in the chain", () => {
  const { read } = edit(voice(), [
    {
      type: "setClip",
      clipId: "voice",
      fx: [{ type: "gain", params: { gain: -3 } }, { job: "tame-boominess" }],
    },
  ]);
  expect(read.clips[0]!.fx.map(compactFxNode)).toEqual([
    { id: "n1", type: "gain", params: { gain: -3 } },
    {
      id: "n2",
      type: "peaking",
      label: "Tame Boominess",
      params: { frequency: 200, gain: -4, q: 1.4 },
    },
  ]);
});

test("effect settings are typed: out-of-range numbers, unknown parameters, choices and effects are refused before they reach the chain", () => {
  for (const fx of [
    [{ type: "limiter", params: { limit: 6 } }],
    [{ type: "limiter", params: { ceiling: -1 } }],
    [{ type: "highpass", params: { poles: "3" } }],
    [{ type: "highpass", params: { frequency: "80" } }],
    [{ type: "eval" }],
    [{ preset: "nope" }],
    [{ job: "nope" }],
    [{ type: "gain", id: 'n1" onload="x' }],
  ])
    expect(
      CommandSchema.safeParse({ type: "setClip", clipId: "voice", fx }).success,
    ).toBe(false);
});

test("editing a carved bed keeps the carve's marks on its nodes, and a clip without sound has no effects to set", () => {
  const carved = JSON.stringify({
    version: 1,
    nodes: [
      {
        type: "peaking",
        id: "n1",
        fromCarve: true,
        params: { frequency: 1000, gain: -6, q: 2 },
      },
    ],
  }).replaceAll('"', "&quot;");
  const { output } = edit(voice(` data-fx-chain="${carved}"`), [
    {
      type: "setClip",
      clipId: "voice",
      fx: [{ id: "n1", type: "peaking" }, { type: "compressor" }],
    },
  ]);
  expect(chainOf(output, "voice").nodes).toMatchObject([
    { id: "n1", fromCarve: true, params: { gain: -6 } },
    { id: "n2", type: "compressor" },
  ]);
  expect(() =>
    edit(
      page(
        `<video id="shot" src="voice.wav" muted data-has-audio="false" data-start="0" data-duration="2" data-track-index="0"></video>`,
      ),
      [{ type: "setClip", clipId: "shot", fx: [{ type: "gain" }] }],
    ),
  ).toThrow("has no sound to process");
});

test("one command fades several sound clips, or none when one of them has no sound", () => {
  const html = page(
    [0, 2]
      .map(
        (start) =>
          `<audio id="voice-${start}" src="voice.wav" data-start="${start}" data-duration="2" data-track-index="1"></audio>`,
      )
      .join("") +
      `<div id="line" class="clip" data-start="0" data-duration="2" data-track-index="0">Hi</div>`,
  );
  const fade = (...clipIds: string[]) =>
    edit(html, [{ type: "setClips", clipIds, fadeIn: 3, fadeOut: 6 }]).output;
  const faded = fade("voice-0", "voice-2");
  expect(faded.match(/data-fade-in="0\.1"/g)).toHaveLength(2);
  expect(faded.match(/data-fade-out="0\.2"/g)).toHaveLength(2);
  expect(() => fade("voice-0", "line")).toThrow("has no sound to fade");
});

test("a clip without sound refuses a fade, and a cut never turns one it already has into automation", () => {
  const silent = (attributes = "") =>
    page(
      `<video id="shot" src="shot.mp4" muted data-has-audio="false" data-start="0" data-duration="2" data-track-index="0"${attributes}></video><div id="line" class="clip" data-start="0" data-duration="2" data-track-index="1">Hi</div><div id="captions" class="clip" data-composition-id="captions" data-composition-src="captions.html" data-track-kind="captions" data-start="0" data-duration="2" data-track-index="2"></div>`,
    );
  for (const clipId of ["shot", "line", "captions"])
    expect(() =>
      edit(silent(), [{ type: "setClip", clipId, fadeOut: 9 }]),
    ).toThrow("has no sound to fade");
  const { output } = edit(silent(' data-fade-out="0.3"'), [
    { type: "trim", clipId: "shot", edge: "end", to: 56, ripple: true },
  ]);
  expect(output).not.toContain("data-automation");
  expect(
    edit(silent(' data-fade-out="0.3"'), [
      { type: "setClip", clipId: "shot", fadeOut: 0 },
    ]).output,
  ).not.toContain("data-fade-out");
  // A scene can hold sound of its own, which its clip's fades do reach.
  expect(
    edit(
      page(
        `<div id="scene" class="clip" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="2" data-track-index="0"></div>`,
      ),
      [{ type: "setClip", clipId: "scene", fadeOut: 9 }],
    ).output,
  ).toContain('data-fade-out="0.3"');
});

test("track effects ride the track's bus, which processes every clip on it", () => {
  const { output, read } = edit(voice(), [
    {
      type: "setTrack",
      index: 0,
      fx: [{ type: "compressor", params: { threshold: -20, ratio: 6 } }],
    },
  ]);
  expect(read.tracks[0]!.fx.map(compactFxNode)).toEqual([
    { id: "n1", type: "compressor", params: { threshold: -20, ratio: 6 } },
  ]);
  const bus = /<hf-audio-group[^>]*>/.exec(output)![0];
  expect(bus).toContain('data-cutroom-track="0"');
  expect(chainOf(bus, bus.match(/id="([^"]*)"/)![1]!).nodes).toMatchObject([
    { type: "compressor", params: { threshold: -20, ratio: 6 } },
  ]);
  expect(output).toMatch(/<audio id="voice"[^>]*data-audio-group="/);
});

test("a pause a hair longer than attack plus release gives its frame one point", () => {
  const fps = { num: 30, den: 1 };
  const bed = parseComposition(voice(), emptyTimelineSettings(), {
    mediaLengths,
  }).timeline.clips[0]!;
  // Measured speech times carry rounding error, so the release's end and the next attack's start
  // can fall a few nanoseconds apart, on one frame.
  const points = duckPoints(
    { ...bed, automation: null },
    fps,
    [
      { start: 2, end: 3 },
      { start: 4.5 + 1e-9, end: 6 },
    ],
    { depth: -10, attack: 0.5, release: 1 },
  );
  const floor = Math.round(10 ** (-10 / 20) * 1e6) / 1e6;
  expect(points).toEqual([
    { frame: 0, gain: 1 },
    { frame: 45, gain: 1 },
    { frame: 60, gain: floor },
    { frame: 90, gain: floor },
    { frame: 120, gain: 1 },
    { frame: 135, gain: floor },
    { frame: 180, gain: floor },
    { frame: 210, gain: 1 },
    { frame: 300, gain: 1 },
  ]);
  expect(() => withVolumePoints(null, points, fps)).not.toThrow();
});

test("a duck comes down over its attack before speech, holds through short pauses, comes back over its release, and multiplies the bed's own points", () => {
  const fps = { num: 30, den: 1 };
  const bed = parseComposition(voice(), emptyTimelineSettings(), {
    mediaLengths,
  }).timeline.clips[0]!;
  const half = 10 ** (-6 / 20);
  // Speech 2-3 s and 3.4-4 s (a pause too short to come back up in), then 7-8 s.
  const points = duckPoints(
    { ...bed, automation: null },
    fps,
    [
      { start: 2, end: 3 },
      { start: 3.4, end: 4 },
      { start: 7, end: 8 },
    ],
    { depth: -6, attack: 0.5, release: 1 },
  );
  expect(points).toEqual([
    { frame: 0, gain: 1 },
    { frame: 45, gain: 1 },
    { frame: 60, gain: Math.round(half * 1e6) / 1e6 },
    { frame: 120, gain: Math.round(half * 1e6) / 1e6 },
    { frame: 150, gain: 1 },
    { frame: 195, gain: 1 },
    { frame: 210, gain: Math.round(half * 1e6) / 1e6 },
    { frame: 240, gain: Math.round(half * 1e6) / 1e6 },
    { frame: 270, gain: 1 },
    { frame: 300, gain: 1 },
  ]);
  // A bed already at half level stays half as loud under the duck.
  const lowered = duckPoints(
    {
      ...bed,
      automation: JSON.stringify({
        version: 1,
        lanes: [{ target: "volume", points: [{ t: 0, v: 0.5 }] }],
      }),
    },
    fps,
    [{ start: 2, end: 3 }],
    { depth: -6, attack: 0.5, release: 1 },
  );
  expect(lowered.find((point) => point.frame === 60)?.gain).toBeCloseTo(
    0.5 * half,
    6,
  );
  expect(lowered[0]).toEqual({ frame: 0, gain: 0.5 });
});

test("a duck with more pauses than a clip has points holds through the shortest ones", () => {
  const fps = { num: 30, den: 1 };
  const bed = parseComposition(voice(), emptyTimelineSettings(), {
    mediaLengths,
  }).timeline.clips[0]!;
  const talk = [
    { start: 1, end: 2 },
    { start: 3.2, end: 4 },
    { start: 6, end: 7 },
    { start: 8.5, end: 9 },
  ];
  const request = { depth: -6, attack: 0.2, release: 0.4 };
  const quiet = { ...bed, automation: null };
  const all = duckWithin(quiet, fps, talk, request, 512);
  expect(all).toEqual({
    volume: duckPoints(quiet, fps, talk, request),
    held: 0,
  });
  const { volume, held } = duckWithin(quiet, fps, talk, request, 10);
  expect(volume.length).toBeLessThanOrEqual(10);
  expect(held).toBeCloseTo(1.5, 6);
  const up = volume.filter(({ gain }) => gain === 1).map(({ frame }) => frame);
  expect(up.some((frame) => frame > 120 && frame < 180)).toBe(true);
  expect(up.some((frame) => frame > 60 && frame < 96)).toBe(false);
  expect(up.some((frame) => frame > 210 && frame < 255)).toBe(false);
});

test("a duck keeps a bed's held and curved volume away from the speech", () => {
  const bed = parseComposition(voice(), emptyTimelineSettings(), {
    mediaLengths,
  }).timeline.clips[0]!;
  const fps = { num: 30, den: 1 };
  for (const shape of [{ ease: "hold" }, { curve: 0.8 }] as const) {
    const lane = {
      target: "volume",
      points: [
        { t: 0, v: 1, ...shape },
        { t: 6, v: 0.2 },
      ],
    };
    const points = duckPoints(
      { ...bed, automation: JSON.stringify({ version: 1, lanes: [lane] }) },
      fps,
      [{ start: 8, end: 9 }],
      { depth: -12, attack: 0.1, release: 0.1 },
    ).map(({ frame, gain }) => ({ t: frame / 30, v: gain }));
    for (const time of [1, 3, 5, 5.9, 7])
      expect(
        sampleAutomationLane({ target: "volume", points }, time),
      ).toBeCloseTo(sampleAutomationLane(lane, time), 1.5);
  }
});

test("Duck under voice finds a voice whose name only contains a music word", async () => {
  const { timeline } = parseComposition(
    page(
      `<audio id="bed" src="bed.wav" data-start="0" data-duration="10" data-track-index="0"></audio>
<audio id="a" src="missing.wav" data-start="0" data-duration="10" data-track-index="1"></audio>`,
    ),
    emptyTimelineSettings(),
    { mediaLengths },
  );
  const duck = (src: string) =>
    duckPlan(
      { path: "/nowhere" },
      "index.html",
      {
        ...timeline,
        clips: timeline.clips.map((clip) =>
          clip.id === "a" ? { ...clip, src } : clip,
        ),
      },
      { bed: "bed", depth: -12, attack: 0.1, release: 0.1 },
    ).then(
      () => "",
      (error: Error) => error.message,
    );
  const none = "No voice plays over bed.wav.";
  for (const src of ["Bedroom%20talk.mp4", "Songwriters/ada.wav"])
    expect(await duck(src), src).not.toBe(none);
  for (const src of ["rain%20bed.wav", "ThemeSong.mp3", "music/01.mp3"])
    expect(await duck(src), src).toBe(none);
});

test("Normalize refuses more clips than one edit holds before measuring them", async () => {
  const { timeline } = parseComposition(voice(), emptyTimelineSettings(), {
    mediaLengths,
  });
  const clips = Array.from({ length: MAX_BATCH_COMMANDS + 1 }, (_, index) => ({
    ...timeline.clips[0]!,
    id: `voice-${index}`,
  }));
  await expect(
    loudnessPlan(
      { path: "/nowhere" },
      "index.html",
      { ...timeline, clips },
      LoudnessRequestSchema.parse({ clipIds: clips.map(({ id }) => id) }),
    ),
  ).rejects.toThrow(`Select at most ${MAX_BATCH_COMMANDS} clips to normalize`);
});

test("a bed at +12 dB keeps its points within the limit with or without speech to duck under", () => {
  const fps = { num: 30, den: 1 };
  const bed = parseComposition(voice(), emptyTimelineSettings(), {
    mediaLengths,
  }).timeline.clips[0]!;
  const loud = {
    ...bed,
    automation: JSON.stringify({
      version: 1,
      lanes: [{ target: "volume", points: [{ t: 0, v: MAX_AUDIO_GAIN }] }],
    }),
  };
  const request = { depth: -12, attack: 0.5, release: 1 };
  const ducked = duckPoints(loud, fps, [{ start: 2, end: 3 }], request);
  expect(ducked[0]).toEqual({ frame: 0, gain: MAX_AUDIO_GAIN });
  expect(ducked.find(({ frame }) => frame === 60)!.gain).toBeCloseTo(1, 5);
  expect(duckPoints(loud, fps, [], request)).toEqual([
    { frame: 0, gain: MAX_AUDIO_GAIN },
  ]);
});

test.skipIf(!Bun.which("ffmpeg"))(
  "a voice razored into pieces ducks the bed where the whole take does, across separate reads of its file",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "cutroom-duck-"));
    try {
      // Speech at 3-4 s and 40-41 s of a 45 s take; the clip plays it from 2 s, over a 41 s bed.
      for (const [name, expression, seconds] of [
        [
          "voice.wav",
          "0.1*sin(2*PI*440*t)*(between(t,3,4)+between(t,40,41))",
          45,
        ],
        ["music.wav", "0.3*sin(2*PI*110*t)", 41],
      ] as const)
        expect(
          Bun.spawnSync([
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            `aevalsrc='${expression}':d=${seconds}:s=48000`,
            join(directory, name),
          ]).exitCode,
        ).toBe(0);
      const html = `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-duration="41" data-fps="30">
<audio id="voice" src="voice.wav" data-start="0" data-duration="41" data-media-start="2" data-track-index="0"></audio>
<audio id="music" src="music.wav" data-start="0" data-duration="41" data-track-index="1"></audio>
</main></body></html>\n`;
      const lengths = new Map([
        ["voice.wav", 45],
        ["music.wav", 41],
      ]);
      const whole = parseComposition(html, emptyTimelineSettings(), {
        mediaLengths: lengths,
      }).timeline;
      const voiceAt = (timeline: typeof whole, at: number) =>
        timeline.clips.filter(
          (clip) =>
            clip.track === 0 &&
            clip.start <= at &&
            at < clip.start + clip.duration,
        );
      const edits = (timeline: typeof whole, command: CommandInput) =>
        applyAll(timeline, [CommandSchema.parse(command)], {
          newId: countingIds,
          mediaLengths: lengths,
        });
      // Razor the voice alone, then lift out source 6.5-38 s: two pieces share the first read of
      // the file, and the last piece is more than 30 s of source later, so it gets its own.
      const razored = [90, 135, 1080].reduce(
        (timeline, at) =>
          edits(timeline, {
            type: "split",
            at,
            clipIds: voiceAt(timeline, at - 1).map((clip) => clip.id),
          }),
        whole,
      );
      const lifted = edits(razored, {
        type: "remove",
        clipIds: voiceAt(razored, 135).map((clip) => clip.id),
      });
      expect(
        lifted.clips
          .filter(({ src }) => src === "voice.wav")
          .map(({ start, duration }) => [start, duration]),
      ).toEqual([
        [0, 90],
        [90, 45],
        [1080, 150],
      ]);
      const plan = (timeline: typeof whole) =>
        duckPlan(
          { path: directory },
          "index.html",
          timeline,
          DuckRequestSchema.parse({ bed: "music", voices: undefined }),
        );
      const [before, after] = await Promise.all([plan(whole), plan(lifted)]);
      expect(before.speech).toBe(2);
      // Each piece is measured on its own, so its edges may move by a hair, never by a frame.
      const points = ({ commands }: typeof before) =>
        commands.flatMap((command) => command.automation.volume);
      expect(points(after).map(({ gain }) => gain)).toEqual(
        points(before).map(({ gain }) => gain),
      );
      for (const [index, { frame }] of points(after).entries())
        expect(Math.abs(frame - points(before)[index]!.frame)).toBeLessThan(
          0.5,
        );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "ducking and loudness hear the first word on the track and clock the editor plays",
  async () => {
    const path = await mkdtemp(join(tmpdir(), "cutroom-first-word-"));
    try {
      // Both tracks start at 0.5 s. Only the first 480 ms of the non-default track have sound.
      expect(
        Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-itsoffset",
          "0.5",
          "-f",
          "lavfi",
          "-i",
          "aevalsrc='0.1*sin(2*PI*440*t)*lt(t,0.48)':s=48000:d=3,asplit[out0][a];[a]volume=0[out1]",
          "-map",
          "0:a",
          "-disposition:a:0",
          "0",
          "-disposition:a:1",
          "default",
          "-c:a",
          "pcm_s16le",
          join(path, "voice.mov"),
        ]).exitCode,
      ).toBe(0);
      const { timeline } = parseComposition(
        page(`<audio id="voice" src="voice.mov" data-start="0" data-media-start="0.5" data-duration="3" data-track-index="0"></audio>
<audio id="music" src="music.wav" data-start="0" data-duration="3" data-track-index="1"></audio>`),
        emptyTimelineSettings(),
        {
          mediaLengths: new Map([
            ["voice.mov", 3.5],
            ["music.wav", 3],
          ]),
        },
      );
      const duck = await duckPlan(
        { path },
        "index.html",
        timeline,
        DuckRequestSchema.parse({ bed: "music" }),
      );
      expect(duck.speech).toBe(1);
      const levels = await loudnessPlan(
        { path },
        "index.html",
        timeline,
        LoudnessRequestSchema.parse({ clipIds: ["voice"] }),
      );
      expect(levels.clips[0]?.reaches).toBe(-16);
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "normalizing leaves silent clips at their own gain and says so, and still levels a clip shorter than the meter's window",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "cutroom-normalize-"));
    try {
      expect(
        Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "aevalsrc='0.1*sin(2*PI*440*t)*lt(t,3)':d=6:s=48000",
          join(directory, "voice.wav"),
        ]).exitCode,
      ).toBe(0);
      const { timeline } = parseComposition(
        `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-duration="5" data-fps="30">
<audio id="line" src="voice.wav" data-start="0" data-duration="2" data-track-index="0"></audio>
<audio id="word" src="voice.wav" data-start="2" data-duration="0.2" data-track-index="0"></audio>
<audio id="gap" src="voice.wav" data-start="3" data-duration="2" data-media-start="3.5" data-volume="0.5" data-track-index="0"></audio>
</main></body></html>\n`,
        emptyTimelineSettings(),
        { mediaLengths: new Map([["voice.wav", 6]]) },
      );
      const normalize = (clipIds: string[]) =>
        loudnessPlan(
          { path: directory },
          "index.html",
          timeline,
          LoudnessRequestSchema.parse({ clipIds }),
        );
      const plan = await normalize(["line", "word", "gap"]);
      expect(plan.commands).toHaveLength(2);
      expect(plan.clips.map(({ clipId }) => clipId)).toEqual(["line", "word"]);
      expect(plan).toMatchObject({
        notice: "Left 1 silent clip at its own gain.",
      });
      expect(plan.clips.map(({ reaches }) => reaches)).toEqual([-16, -16]);
      await expect(normalize(["gap"])).rejects.toThrow("is silent");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a track's role decides whether its clips are voices, and names decide on tracks without one",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "cutroom-duck-roles-"));
    try {
      const names = ["bed", "song", "ding", "whoosh", "guest"];
      for (const name of names)
        expect(
          Bun.spawnSync([
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=d=2:r=48000",
            join(directory, `${name}.wav`),
          ]).exitCode,
        ).toBe(0);
      const html = `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-duration="2" data-fps="30">
${names.map((name, track) => `<audio id="${name}" src="${name}.wav" data-start="0" data-duration="2" data-track-index="${track}"></audio>`).join("\n")}
</main></body></html>\n`;
      const { timeline } = parseComposition(html, emptyTimelineSettings(), {
        mediaLengths: new Map(names.map((name) => [`${name}.wav`, 2])),
      });
      const voices = async (roles: CommandInput[]) =>
        (
          await duckPlan(
            { path: directory },
            "index.html",
            applyAll(
              timeline,
              roles.map((role) => CommandSchema.parse(role)),
              { newId: countingIds },
            ),
            DuckRequestSchema.parse({ bed: "bed" }),
          )
        ).voices.toSorted();
      expect(await voices([])).toEqual(["ding", "guest"]);
      expect(
        await voices([
          { type: "setTrack", index: 1, role: "dialogue" },
          { type: "setTrack", index: 2, role: "effects" },
        ]),
      ).toEqual(["guest", "song"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("loudness is gain: a clip measured 4 LU quiet gets +4 dB, held at +12 dB", () => {
  expect(normalizedGain(-20, 1, -16)).toBeCloseTo(10 ** (4 / 20), 6);
  expect(normalizedGain(-40, 1, -16)).toBeCloseTo(10 ** (12 / 20), 6);
});

test.skipIf(!Bun.which("ffmpeg"))(
  "a muted clip or track is not a voice, so music does not dip under sound nobody hears",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "cutroom-duck-muted-"));
    try {
      const files = ["bed.wav", "talk.wav", "camera.mp4", "street.wav"];
      for (const file of files)
        expect(
          Bun.spawnSync([
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=d=2:r=48000",
            ...(file === "camera.mp4"
              ? ["-f", "lavfi", "-i", "color=s=64x64:r=30:d=2"]
              : []),
            join(directory, file),
          ]).exitCode,
        ).toBe(0);
      const { timeline } = parseComposition(
        `<!doctype html>\n<html><head></head>\n<body><main id="main" data-composition-id="main" data-duration="2" data-fps="30">
<audio id="bed" src="bed.wav" data-start="0" data-duration="2" data-track-index="0"></audio>
<audio id="talk" src="talk.wav" data-start="0" data-duration="2" data-track-index="1"></audio>
<video id="camera" src="camera.mp4" data-has-audio="true" data-start="0" data-duration="2" data-track-index="2"></video>
<audio id="street" src="street.wav" data-start="0" data-duration="2" data-track-index="3"></audio>
</main></body></html>\n`,
        emptyTimelineSettings(),
        {
          mediaLengths: new Map(files.map((file) => [file, 2])),
        },
      );
      const voices = async (...commands: CommandInput[]) =>
        (
          await duckPlan(
            { path: directory },
            "index.html",
            applyAll(
              timeline,
              commands.map((command) => CommandSchema.parse(command)),
              { newId: countingIds },
            ),
            DuckRequestSchema.parse({ bed: "bed" }),
          )
        ).voices.toSorted();
      expect(await voices()).toEqual(["camera", "street", "talk"]);
      expect(
        await voices(
          { type: "setClip", clipId: "camera", audioMuted: true },
          { type: "setTrack", index: 3, muted: true },
        ),
      ).toEqual(["talk"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("the mix's effects ride the composition root, which HyperFrames plays as the master bus", () => {
  const { output, read } = edit(voice(), [
    { type: "setMaster", fx: [{ type: "limiter", params: { limit: -1 } }] },
  ]);
  expect(chainOf(output, "main").nodes).toMatchObject([
    { type: "limiter", params: { limit: -1 } },
  ]);
  expect(read.main?.fx).toHaveLength(1);
  const cleared = edit(output, [{ type: "setMaster", fx: [] }]);
  expect(cleared.output).not.toContain("data-fx-chain");
  expect(cleared.read.main).toBeUndefined();
});

test("a new effect starts from its own defaults, wherever it goes in the chain and whatever it replaces", () => {
  const limited = edit(voice(), [
    {
      type: "setClip",
      clipId: "voice",
      fx: [{ type: "limiter", enabled: false, params: { limit: -9 } }],
    },
  ]);
  const { id } = limited.read.clips[0]!.fx[0]!;

  const replaced = edit(limited.output, [
    { type: "setClip", clipId: "voice", fx: [{ type: "limiter" }] },
  ]).read.clips[0]!.fx;
  expect(replaced).toMatchObject([{ type: "limiter", enabled: true }]);
  expect(replaced[0]!.params.limit).not.toBe(-9);

  const ahead = edit(limited.output, [
    {
      type: "setClip",
      clipId: "voice",
      fx: [{ preset: "rumble-cut" }, { type: "limiter", id }],
    },
  ]).read.clips[0]!.fx;
  expect(ahead.at(-1)).toMatchObject({
    id,
    enabled: false,
    params: { limit: -9 },
  });
});

test("removing an effect removes its automation, so the same effect added again plays as set", () => {
  const chain = JSON.stringify({
    version: 1,
    nodes: [{ id: "n1", type: "limiter", params: { limit: -9 } }],
  });
  const automation = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "fx.n1.limit",
        points: [
          { t: 0, v: -20 },
          { t: 5, v: -3 },
        ],
      },
      { target: "volume", points: [{ t: 0, v: 0.5 }] },
    ],
  });
  const attribute = (value: string) => value.replaceAll('"', "&quot;");
  const { read } = edit(
    voice(
      ` data-fx-chain="${attribute(chain)}" data-automation="${attribute(automation)}"`,
    ),
    [
      { type: "setClip", clipId: "voice", fx: [] },
      { type: "setClip", clipId: "voice", fx: [{ type: "limiter" }] },
    ],
  );
  expect(
    parseAutomation(read.clips[0]!.automation!).lanes.map(
      ({ target }) => target,
    ),
  ).toEqual(["volume"]);
});
