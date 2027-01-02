import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wavHeader } from "../src/server/hyperframes/rampAudio";

const readSample = (sourceIndex: number) => 6000 + (sourceIndex % 8191);
const ntsc = [30_000, 1001] as const;
const seconds = (frame: number) => (frame * 1001) / 30_000;
const audio = (
  id: string,
  start: string,
  timing: string,
  inPoint: string,
  src = "source.wav",
) =>
  `<audio id="${id}" src="${src}" data-start="${start}" ${timing} data-media-start="${inPoint}"></audio>`;

async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  const [code, error] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(error);
}

/** The left channel of the mixer's stereo float WAV. */
async function mixedFloats(
  dir: string,
  name: string,
  fps: readonly [number, number],
  totalFrames: number,
  html: string,
  marks?: readonly [number, number],
) {
  await writeFile(
    join(dir, `${name}.html`),
    `<main data-composition-id="main" data-fps="${fps.join("/")}">${html}</main>`,
  );
  await command([
    "node",
    "--experimental-strip-types",
    join(import.meta.dir, "fixtures", "sample-grid-mix.ts"),
    dir,
    name,
    ...[...fps, totalFrames, ...(marks ?? [])].map(String),
  ]);
  const pcm = await readFile(
    join(dir, name, "plan", "work", "audio-source.wav"),
  );
  const data = pcm.indexOf("data", 12);
  const count = pcm.readUInt32LE(data + 4) / 8;
  return Float32Array.from({ length: count }, (_, i) =>
    pcm.readFloatLE(data + 8 + i * 8),
  );
}

/** The same in 16-bit steps, which 16-bit input keeps exactly. */
async function mixed(
  ...[dir, name, fps, totalFrames, html, marks, gain = 1]: [
    ...Parameters<typeof mixedFloats>,
    gain?: number,
  ]
) {
  return Int16Array.from(
    await mixedFloats(dir, name, fps, totalFrames, html, marks),
    (sample) => sample * 32768 * gain,
  );
}

function expectSource(
  pcm: Int16Array,
  from: number,
  end: number,
  offset: number,
) {
  const firstMismatch = pcm
    .subarray(from, end)
    .findIndex((value, i) => value !== readSample(from + i + offset));
  expect(
    firstMismatch < 0
      ? null
      : {
          output: from + firstMismatch,
          actual: pcm[from + firstMismatch],
          source: from + firstMismatch + offset,
        },
  ).toBeNull();
}

test.skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))(
  "the 48 kHz mix reads consecutive source samples through adjacent cuts, authored placement and marks",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "sample-grid-mix-"));
    try {
      const raw = Buffer.alloc(192_000 * 4);
      for (let i = 0; i < 192_000; i++) {
        raw.writeInt16LE(readSample(i), i * 4);
        raw.writeInt16LE(readSample(i), i * 4 + 2);
      }
      await writeFile(join(dir, "source.raw"), raw);
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-i",
        join(dir, "source.raw"),
        join(dir, "source.wav"),
      ]);

      const scene =
        audio("head", "0.041667", 'data-duration="0.041667"', "0") +
        audio("tail", "head", 'data-duration="0.041667"', "0.041667");
      await writeFile(
        join(dir, "scene.html"),
        `<template><main data-composition-id="scene" data-fps="24">${scene}</main></template>`,
      );

      // S1/S1b: 29.97 owns 1601.6 samples per frame. A source line at
      // 5, 10 or 15 µs moves by 0.24, 0.48 or 0.72 samples as a whole.
      // Every line plays razored, then every line plays uncut. 105 frames are whole samples.
      const edges = [0, 1, 2, 3, 4, 5, 75, 105];
      const uncut = [0, 105];
      const lines = [
        [10, 0],
        [0, 0],
        [5, 0],
        [15, 1],
      ] as const;
      const runs = [edges, uncut].flatMap((frames) =>
        lines.map(([micros, offset]) => ({ micros, offset, frames })),
      );
      const cuts = runs
        .flatMap(({ micros, frames }, run) =>
          frames
            .slice(0, -1)
            .map((frame, i) =>
              audio(
                `part-${run}-${i}`,
                seconds(run * 105 + frame).toFixed(6),
                `data-duration="${seconds(frames[i + 1]! - frame).toFixed(6)}"`,
                (seconds(frame) + micros / 1e6).toFixed(6),
              ),
            ),
        )
        .join("");
      const total = runs.length * 105;
      const full = await mixed(dir, "cuts", ntsc, total, cuts);
      expect(full.length).toBe(runs.length * 168_168);
      for (const [run, { offset }] of runs.entries())
        expectSource(
          full,
          run * 168_168,
          (run + 1) * 168_168,
          offset - run * 168_168,
        );
      // S5: [59, 90) at 29.97 is [94494, 144144), with an adjacent cut at 120120.
      const marked = await mixed(dir, "marked", ntsc, total, cuts, [59, 90]);
      expect(marked.subarray(94_494, 144_144)).toEqual(
        full.subarray(94_494, 144_144),
      );

      // S5 also covers an actual four-second shift before the cut at frame 180.
      const late = await mixed(dir, "late", ntsc, total, cuts, [165, 190]);
      expect(late.length).toBe(304_304 + 48_000 - 192_000);
      expect(late).toEqual(full.subarray(192_000, 192_000 + late.length));

      // S1c: These are the authored fields before and after the frame-grid trim.
      // The trimmed clip plays a second after the untrimmed one.
      const trim = await mixed(
        dir,
        "trim",
        [30, 1],
        66,
        audio("before", "1.012300", 'data-end="1.1"', "0.016685") +
          audio("after", "2.033333", 'data-end="2.1"', "0.037718"),
      );
      expectSource(trim, 49_600, 52_800, -47_790);
      expect(trim[97_599]).toBe(0);
      expectSource(trim, 97_600, 100_800, -95_790);

      // A held mute must stay silent until frame 30. The next Hold keeps
      // half volume through frame 44, multiplied once by the clip's gain of 2.
      const steps = JSON.stringify({
        version: 1,
        lanes: [
          {
            target: "volume",
            points: [
              { t: 0, v: 0, ease: "hold" },
              { t: 1.001, v: 0.5, ease: "hold" },
              { t: 1.5015, v: 0 },
            ],
          },
        ],
      });
      const stepped = await mixed(
        dir,
        "stepped",
        ntsc,
        60,
        audio(
          "voice",
          "0",
          `data-duration="2.002" data-volume="2" data-automation='${steps}'`,
          "0",
        ),
      );
      expect(stepped.subarray(0, 48_048).every((v) => v === 0)).toBe(true);
      expectSource(stepped, 48_048, 72_072, 0);
      expect(stepped.subarray(72_072).every((v) => v === 0)).toBe(true);

      // 24 fps inside 25 fps: rounding the first absolute edge to whole µs
      // would start the first mount a sample late and the second a sample early.
      for (const [start, first] of [
        ["0.010427", 2500],
        ["0.010448", 2502],
      ] as const) {
        const nested = await mixed(
          dir,
          `nested-${first}`,
          [25, 1],
          5,
          `<div data-composition-id="scene" data-composition-file="scene.html" data-start="${start}">${scene}</div>`,
        );
        expect(nested[first - 1]).toBe(0);
        expectSource(nested, first, first + 4000, -first);
        expect(nested[first + 4000]).toBe(0);
      }

      // S9: a video may hold its last picture after its sound ends.
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=s=64x48:r=30:d=2",
        "-i",
        join(dir, "source.wav"),
        "-t",
        "2",
        "-c:v",
        "libx264",
        "-c:a",
        "pcm_s16le",
        join(dir, "held.mov"),
      ]);
      const held = await mixed(
        dir,
        "held",
        [30, 1],
        90,
        '<video id="held" src="held.mov" data-has-audio="true" data-start="0" data-duration="3"></video>',
      );
      expect(held.length).toBe(144_000);
      expectSource(held, 0, 96_000, 0);
      expect(held.subarray(96_000).every((sample) => sample === 0)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

// MKV rounds the time of each packet of sound to the millisecond. A read is only as exact as the first
// packet of the block it starts in, so this file has packets like those from OBS in one-second blocks.
test
  .skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))
  .each(["source.wav", "source.mkv"])(
  "%s razored into hundreds of pieces mixes to the uncut recording's samples, late in the timeline too",
  async (src) => {
    const dir = await mkdtemp(join(tmpdir(), "many-cuts-mix-"));
    try {
      await writeFile(join(dir, "scene.html"), "");
      const pieces = 240;
      const edges = [0];
      for (let i = 0; i < pieces; i++) edges.push(edges[i]! + 1 + (i % 4));
      // Both edges of the take are whole samples: 600 frames, 40 s into the timeline.
      const frames = edges.at(-1)!;
      const lead = 1200;
      const length = Math.round(frames * 1601.6);
      const raw = Buffer.alloc((length + 48_000) * 4);
      for (let i = 0; i < raw.length / 4; i++) {
        raw.writeInt16LE(readSample(i), i * 4);
        raw.writeInt16LE(readSample(i), i * 4 + 2);
      }
      await writeFile(join(dir, "source.raw"), raw);
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-i",
        join(dir, "source.raw"),
        "-af",
        "asetnsamples=2048",
        "-c:a",
        "pcm_s16le",
        ...(src === "source.mkv" ? ["-cluster_time_limit", "1000"] : []),
        join(dir, src),
      ]);
      const cut = await mixed(
        dir,
        "cut",
        ntsc,
        lead + frames,
        edges
          .slice(0, -1)
          .map((from, i) =>
            audio(
              `piece-${i}`,
              seconds(lead + from).toFixed(6),
              `data-duration="${seconds(edges[i + 1]! - from).toFixed(6)}"`,
              seconds(from).toFixed(6),
              src,
            ),
          )
          .join(""),
      );
      const start = Math.round(lead * 1601.6);
      expect(cut.length).toBe(start + length);
      expect(cut.subarray(0, start).every((sample) => sample === 0)).toBe(true);
      expectSource(cut, start, start + length, -start);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test
  .skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))
  .each(["source.m4a", "source.webm"])(
  "%s through-cuts match the decoded source at zero sample lag",
  async (name) => {
    const dir = await mkdtemp(join(tmpdir(), "audio-cuts-"));
    try {
      const raw = Buffer.alloc(192_000 * 4);
      let seed = 1729;
      for (let i = 0; i < 192_000; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const sample = (seed >>> 20) - 2048;
        raw.writeInt16LE(sample, i * 4);
        raw.writeInt16LE(sample, i * 4 + 2);
      }
      await writeFile(join(dir, "source.raw"), raw);
      await writeFile(join(dir, "scene.html"), "");
      const source = join(dir, name);
      const opus = name === "source.webm";
      await command([
        "ffmpeg",
        "-v",
        "error",
        // The first decoded Opus sample starts after the picture. Older FFmpeg
        // versions report the earlier packet timestamp before removing priming.
        ...(opus
          ? [
              "-f",
              "lavfi",
              "-i",
              "color=s=64x36:r=30:d=5",
              "-itsoffset",
              "0.253",
            ]
          : []),
        "-f",
        "s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-i",
        join(dir, "source.raw"),
        ...(opus ? ["-c:v", "libvpx", "-g", "30"] : []),
        "-c:a",
        opus ? "libopus" : "aac",
        "-b:a",
        "192k",
        source,
      ]);
      const decodedPath = join(dir, "decoded.raw");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        source,
        ...(opus ? ["-af", "aresample=async=1:first_pts=0"] : []),
        "-f",
        "s16le",
        decodedPath,
      ]);
      const decoded = await readFile(decodedPath);
      const sourceOffset = opus ? 50_626 : 2626;
      const edges = [0, 1, 2, 3, 4, 5, 30, 45];
      const clip = (from: number, to: number) =>
        audio(
          "part-" + from,
          seconds(from).toFixed(6),
          `data-duration="${seconds(to - from).toFixed(6)}"`,
          (seconds(from) + sourceOffset / 48000).toFixed(6),
          name,
        );
      const split = await mixed(
        dir,
        "split",
        ntsc,
        45,
        edges
          .slice(0, -1)
          .map((from, i) => clip(from, edges[i + 1]!))
          .join(""),
      );
      const whole = await mixed(dir, "whole", ntsc, 45, clip(0, 45));
      for (const frame of edges.slice(0, -1)) {
        const at = Math.round(frame * 1601.6) + 160;
        for (const pcm of [whole, split]) {
          let best = -Infinity;
          let bestLag = 0;
          for (let lag = -2048; lag <= 2048; lag++) {
            let dot = 0;
            for (let i = at; i < at + 512; i++)
              dot +=
                pcm[i]! * decoded.readInt16LE((i + sourceOffset + lag) * 4);
            if (dot > best) {
              best = dot;
              bestLag = lag;
            }
          }
          expect(bestLag).toBe(0);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

for (const [codec, scale, tolerance] of [
  // Rounded to the nearest 16-bit step. FFmpeg cuts 24-bit samples short by up to one step.
  ["pcm_s16le", 1, 0.51 * 2 ** -15],
  ["pcm_s24le", 1 / 1000, 2 ** -23],
] as const)
  test.skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))(
    `a ${codec} clip razored at a constant speed mixes to the uncut clip's samples, and a slipped piece does not join in`,
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "razored-speed-mix-"));
      try {
        await writeFile(join(dir, "scene.html"), "<template></template>");
        await command([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `aevalsrc=${scale}*0.4*sin(2*PI*(200*t+60*t*t)):s=48000:d=8`,
          "-c:a",
          codec,
          join(dir, "source.wav"),
        ]);
        // Each speed has three seconds: two of the razored or uncut clip, half a second of
        // another clip, then half a second of that clip slipped by one source sample.
        const speeds = [0.3, 0.75, 2];
        const clip = (
          speedIndex: number,
          from: number,
          to: number,
          source: number,
        ) =>
          audio(
            `part-${speedIndex}-${from}`,
            (speedIndex * 3 + from / 30).toFixed(6),
            `data-playback-rate="${speeds[speedIndex]}" data-duration="${((to - from) / 30).toFixed(6)}"`,
            source.toFixed(6),
          );
        const slipped = (speed: number, index: number) =>
          clip(index, 75, 90, 1 + speed / 2 + 1 / 48_000);
        const mix = (
          name: string,
          section: (speed: number, index: number) => string,
        ) => mixedFloats(dir, name, [30, 1], 270, speeds.map(section).join(""));

        const uncut = await mix(
          "uncut",
          (speed, index) => clip(index, 0, 60, 1) + slipped(speed, index),
        );
        const edges = [0, 19, 20, 41, 60];
        const razored = await mix(
          "razored",
          (speed, index) =>
            edges
              .slice(0, -1)
              .map((frame, i) =>
                clip(index, frame, edges[i + 1]!, 1 + (frame / 30) * speed),
              )
              .join("") +
            clip(index, 60, 75, 1) +
            slipped(speed, index),
        );
        for (const index of speeds.keys())
          for (const [from, to] of [
            [0, 96_000],
            [120_000, 144_000],
          ] as const) {
            const at = index * 144_000;
            const expected = uncut.subarray(at + from, at + to);
            expect(expected.some((sample) => sample !== 0)).toBe(true);
            // Razored pieces share a stored run at the source's depth. An uncut fast clip is
            // mixed as floats.
            const apart = razored
              .subarray(at + from, at + to)
              .reduce(
                (most, sample, i) =>
                  Math.max(most, Math.abs(sample - expected[i]!)),
                0,
              );
            expect(apart).toBeLessThan(tolerance);
          }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );

test.skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))(
  "a slowed clip keeps quiet 24-bit sounds in sync without playing the next sound past its Out",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "slowed-mix-"));
    try {
      await writeFile(join(dir, "scene.html"), "<template></template>");
      // A tenth of a second of noise every half second, too quiet for 16 bits.
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.00001*lt(mod(t\\,0.5)\\,0.1)*(2*random(0)-1):s=48000:d=4",
        "-c:a",
        "pcm_s24le",
        join(dir, "source.wav"),
      ]);
      // Both clips end just as the next burst starts at 2 s in the source.
      const clips = [
        { speed: 0.25, start: 0, seconds: 7 },
        { speed: 0.5, start: 7, seconds: 3.5 },
      ];
      const pcm = await mixed(
        dir,
        "slowed",
        [30, 1],
        315,
        clips
          .map(({ speed, start, seconds }) =>
            audio(
              `at-${start}`,
              String(start),
              `data-playback-rate="${speed}" data-duration="${seconds}"`,
              "0.25",
            ),
          )
          .join(""),
        undefined,
        50_000,
      );
      for (const { speed, start, seconds } of clips) {
        const out = (start + seconds) * 48_000;
        expect(pcm.subarray(out - 4800, out).some(Boolean)).toBe(false);
        for (const burst of [0.5, 1, 1.5]) {
          const expected = start + (burst + 0.05 - 0.25) / speed;
          const from = Math.round((expected - 0.2 / speed) * 48_000);
          let energy = 0;
          let moment = 0;
          pcm
            .subarray(from, Math.round((expected + 0.2 / speed) * 48_000))
            .forEach((sample, i) => {
              energy += sample ** 2;
              moment += sample ** 2 * (from + i);
            });
          expect(energy).toBeGreaterThan(0);
          expect(
            Math.abs(moment / energy / 48_000 - expected),
            `${burst} s at ${speed}x`,
          ).toBeLessThan(0.005);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test
  .skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))
  .each(["pcm_s24le", "flac"])(
  "a short gap in an MKV recording with %s leaves the speech after it in sync",
  async (codec) => {
    const dir = await mkdtemp(join(tmpdir(), "gap-mix-"));
    try {
      await writeFile(join(dir, "scene.html"), "");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.25|0.25:s=48000:d=1",
        "-af",
        "asetnsamples=n=480,aselect='not(between(n,50,51))'",
        "-ac",
        "2",
        "-c:a",
        codec,
        ...(codec === "flac" ? ["-frame_size", "480"] : []),
        join(dir, "gap.mkv"),
      ]);
      const pcm = await mixed(
        dir,
        "dropout",
        [60, 1],
        60,
        audio("voice", "0", 'data-duration="1"', "0", "gap.mkv"),
      );
      expect(pcm[23999]).toBe(8192);
      expect(pcm.subarray(24000, 24960).every((value) => value === 0)).toBe(
        true,
      );
      expect(pcm[24960]).toBe(8192);
      expect(pcm[47999]).toBe(8192);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))(
  "a slowed clip never pulls audio from a silent neighbour or another track",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "isolated-slow-mix-"));
    try {
      await writeFile(join(dir, "scene.html"), "");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.4*gte(t\\,0.5)*cos(2*PI*500*t):s=48000:d=1",
        join(dir, "source.wav"),
      ]);
      // Every pair looks like a razor at 50% speed. Only the last pair's next clip plays.
      const timing = 'data-duration="1" data-playback-rate="0.5"';
      const html = [
        'data-volume="0"',
        "muted",
        // The last volume point comes after this piece's Out.
        `data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":0},{"t":1,"v":0},{"t":2,"v":1}]}]}'`,
        'data-track-index="1"',
      ]
        .map(
          (other, i) =>
            audio("kept-" + i, String(2 * i), timing, "0") +
            audio("next-" + i, String(2 * i + 1), timing + " " + other, "0.5"),
        )
        .join("");
      const pcm = await mixed(dir, "separate", [30, 1], 240, html);
      expect(pcm.subarray(0, 7 * 48_000).some(Boolean)).toBe(false);
      expect(pcm.subarray(7 * 48_000).some(Boolean)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))(
  "rounding fractional frames cannot feed the stretcher a sample outside the cut",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "fractional-speed-mix-"));
    try {
      await writeFile(join(dir, "scene.html"), "");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.4*(lt(n\\,4800)+gte(n\\,36832)):s=48000:d=1",
        join(dir, "source.wav"),
      ]);
      // 32 frames at 0.625×, 16 at 1.25× and 8 at 2.5× all use 32,032 silent samples.
      // The start of frame 4 rounds down 0.4 samples and frame 36 rounds up 0.4.
      const lane = `data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":2.5},{"t":1,"v":2.5},{"t":2,"v":1}]}]}'`;
      const part = (id: string, start: number, frames: number, rate: string) =>
        audio(
          id,
          seconds(start).toFixed(6),
          `data-duration="${seconds(frames).toFixed(6)}" ${rate}`,
          "0.1",
        );
      const clips =
        part("slow", 4, 32, 'data-playback-rate="0.625"') +
        part("fast", 4, 16, 'data-playback-rate="1.25" data-track-index="1"') +
        part("in", 44, 8, lane) +
        part("out", 58, 8, lane) +
        audio("control", seconds(70).toFixed(6), 'data-duration="0.1"', "0.8");
      const pcm = await mixed(dir, "fractional", ntsc, 75, clips);
      expect(pcm.subarray(0, 112_112).some(Boolean)).toBe(false);
      expect(pcm.subarray(112_112).some(Boolean)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!Bun.which("node") || !Bun.which("ffmpeg"))(
  "a loop at constant or changing speed matches the expanded source through the last partial repeat",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "slowed-loop-mix-"));
    try {
      await writeFile(join(dir, "scene.html"), "");
      const source = Buffer.alloc(24_000 * 4);
      for (let i = 0; i < 24_000; i++) {
        source.writeInt16LE(readSample(i), i * 4);
        source.writeInt16LE(readSample(i), i * 4 + 2);
      }
      await writeFile(
        join(dir, "source.wav"),
        Buffer.concat([wavHeader(24_000), source]),
      );
      // Half speed for 2 s plays [0.1, 0.5) twice, then [0.1, 0.3).
      const cycle = source.subarray(4800 * 4);
      await writeFile(
        join(dir, "expanded.wav"),
        Buffer.concat([
          wavHeader(48_000),
          cycle,
          cycle,
          cycle.subarray(0, 9600 * 4),
        ]),
      );
      // Both speeds consume exactly one second of source. The ramp changes rate mid-cycle.
      const speeds = [
        'data-playback-rate="0.5"',
        `data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":0.25,"ease":"hold"},{"t":1,"v":0.75}]}]}'`,
      ];
      const clips = speeds
        .map((speed, i) => {
          const timing = `data-duration="2" ${speed}`;
          return (
            audio("looped-" + i, String(i * 4), timing + " loop", "0.1") +
            audio(
              "expanded-" + i,
              String(i * 4 + 2),
              timing,
              "0",
              "expanded.wav",
            )
          );
        })
        .join("");
      const mix = await mixed(dir, "loop", [30, 1], 240, clips);
      for (const start of [0, 192_000]) {
        const looped = mix.subarray(start, start + 96_000);
        expect(looped.subarray(95_904).some(Boolean)).toBe(true);
        expect(looped).toEqual(mix.subarray(start + 96_000, start + 192_000));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
