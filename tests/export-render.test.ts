import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { prepareStretch } from "../src/server/hyperframes/rampAudio";
import { sourceTimeAt } from "@hyperframes/core/speed-ramp";
import { browserExecutable } from "../src/server/hyperframes/render";
import { renderFailure } from "../src/server/hyperframes/renderFailure";

async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return Buffer.from(bytes);
}

function correlation(
  actual: Float32Array,
  expected: Float32Array,
  start: number,
  end: number,
) {
  let product = 0;
  let actualPower = 0;
  let expectedPower = 0;
  for (let i = start; i < end; i++) {
    product += actual[i]! * expected[i]!;
    actualPower += actual[i]! ** 2;
    expectedPower += expected[i]! ** 2;
  }
  return product / Math.sqrt(actualPower * expectedPower);
}

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "native marked exports capture only N frames and preserve both video and audio edges at integer and NTSC fps",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-"));
    // The project is the whole folder, so its scratch lives beside it.
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    try {
      const media = join(root, "source.mp4");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x120:rate=30:duration=5",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.2*sin(2*PI*(220*t+80*t*t)):s=48000:d=5",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "18",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        media,
      ]);
      for (const fps of [
        { num: 30, den: 1 },
        { num: 30000, den: 1001 },
      ]) {
        await writeFile(
          join(root, "index.html"),
          `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}video{position:absolute;inset:0;width:160px;height:120px}</style></head><body><main data-composition-id="main" data-width="160" data-height="120" data-fps="${fps.num}/${fps.den}" data-duration="4" style="position:relative;width:160px;height:120px"><video id="picture" class="clip" src="source.mp4" data-start="0" data-duration="4" data-media-start="0.5" data-track-index="0"></video></main></body></html>`,
        );
        const paths: string[] = [];
        for (const range of [null, { start: 37, end: 67 }]) {
          const name = `${fps.num}-${range ? "range" : "whole"}`;
          const outputPath = join(root, `${name}.mp4`);
          paths.push(outputPath);
          const state = workers.start(
            {
              project: { id: "range", dir: root },
              outputPath,
              format: "mp4",
              fps,
              quality: "high",
              jobId: name,
            },
            { filename: `${name}.mp4`, directory: root, range },
          );
          const captures: number[] = [];
          const deadline = Date.now() + 45000;
          while (state.status === "rendering" && Date.now() < deadline) {
            if (state.stageProgress?.code === "capture")
              captures.push(state.stageProgress.total ?? 0);
            await Bun.sleep(20);
          }
          expect(state.error).toBeUndefined();
          expect(state.status).toBe("complete");
          if (range) {
            expect(captures.length).toBeGreaterThan(0);
            expect(new Set(captures)).toEqual(new Set([30]));
          }
        }
        const [whole, selected] = paths;
        if (!whole || !selected) throw new Error("Exports were not produced.");
        const duration = (30 * fps.den) / fps.num;
        const probe = z
          .object({
            streams: z.array(
              z.object({
                codec_type: z.string(),
                nb_read_frames: z.string().optional(),
                duration: z.string(),
                r_frame_rate: z.string(),
              }),
            ),
          })
          .parse(
            JSON.parse(
              (
                await command([
                  "ffprobe",
                  "-v",
                  "error",
                  "-count_frames",
                  "-show_entries",
                  "stream=codec_type,duration,nb_read_frames,r_frame_rate",
                  "-of",
                  "json",
                  selected,
                ])
              ).toString(),
            ),
          );
        expect(
          probe.streams.find((s) => s.codec_type === "video"),
        ).toMatchObject({
          nb_read_frames: "30",
          r_frame_rate: `${fps.num}/${fps.den}`,
        });
        for (const stream of probe.streams)
          expect(Number(stream.duration)).toBeCloseTo(duration, 3);

        const edge = (path: string, first: number, last: number) =>
          command([
            "ffmpeg",
            "-v",
            "error",
            "-i",
            path,
            "-vf",
            `select=eq(n\\,${first})+eq(n\\,${last})`,
            "-fps_mode",
            "passthrough",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
          ]);
        const expected = await edge(whole, 37, 66);
        const actual = await edge(selected, 0, 29);
        expect(actual.length).toBe(160 * 120 * 3 * 2);
        for (const start of [0, 160 * 120 * 3]) {
          let difference = 0;
          for (let i = start; i < start + 160 * 120 * 3; i++)
            difference += Math.abs(actual[i]! - expected[i]!);
          expect(difference / (160 * 120 * 3)).toBeLessThan(3);
        }
        const audio = async (path: string, seek: number) => {
          const bytes = await command([
            "ffmpeg",
            "-v",
            "error",
            "-i",
            path,
            "-ss",
            String(seek),
            "-t",
            String(duration),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "48000",
            "-f",
            "f32le",
            "pipe:1",
          ]);
          return new Float32Array(
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ),
          );
        };
        const sourceAudio = await audio(media, 0.5 + (37 * fps.den) / fps.num);
        const rangeAudio = await audio(selected, 0);
        expect(rangeAudio.length).toBe(sourceAudio.length);
        expect(correlation(rangeAudio, sourceAudio, 512, 4800)).toBeGreaterThan(
          0.98,
        );
        expect(
          correlation(
            rangeAudio,
            sourceAudio,
            rangeAudio.length - 4800,
            rangeAudio.length - 512,
          ),
        ).toBeGreaterThan(0.98);
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  // Captures four Chromium renders, encodes MP4s, and decodes their video and audio edges.
  120_000,
);

// Video and audio stay in the project rather than the plan, and still may not lead outside it.
test.each(["leak.txt", "leak.mp4"])(
  "marked export planning refuses %s linked outside the project",
  async (linked) => {
    const root = await mkdtemp(join(tmpdir(), "export-link-"));
    const project = join(root, "project");
    const workers = createRenderWorkers({ scratchDir: join(root, "scratch") });
    try {
      await mkdir(project);
      await writeFile(join(root, "private.txt"), "outside the project");
      await symlink(join(root, "private.txt"), join(project, linked));
      await writeFile(
        join(project, "index.html"),
        '<main data-composition-id="main" data-width="160" data-height="120" data-duration="1"></main>',
      );
      const state = workers.start(
        {
          project: { id: "link", dir: project },
          outputPath: join(root, "out.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "link",
        },
        { filename: "out.mp4", directory: root, range: { start: 5, end: 10 } },
      );
      const deadline = Date.now() + 10000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(20);
      expect(state.status).toBe("failed");
      expect(state.error).toContain(
        "Links outside the project cannot be accessed",
      );
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "whole and marked MP4s play through a nested audio cut at the expected source sample",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-sample-grid-"));
    const project = join(root, "project");
    const workers = createRenderWorkers({ scratchDir: join(root, "scratch") });
    const fps = { num: 25, den: 1 };
    try {
      await mkdir(project);
      const source = join(project, "source.wav");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.17*sin(2*PI*(3700*t+2900*t*t))+0.17*sin(2*PI*(7900*t-4100*t*t)):s=48000:d=1",
        "-c:a",
        "pcm_s16le",
        source,
      ]);
      await writeFile(
        join(project, "index.html"),
        `<!doctype html>
        <html><body><main data-composition-id="main" data-fps="25" data-duration="0.24"
          data-width="64" data-height="48" style="background:orange">
          <div id="mount" data-composition-id="scene" data-composition-src="scene.html"
            data-start="0.010427" data-duration="0.2" data-width="64" data-height="48"></div>
        </main></body></html>`,
      );
      await writeFile(
        join(project, "scene.html"),
        `<template><div data-composition-id="scene"
        data-fps="24" data-width="64" data-height="48">
        <audio id="a" src="source.wav" data-start="0.041667" data-duration="0.041667"></audio>
        <audio id="b" src="source.wav" data-start="0.083333" data-duration="0.041667" data-media-start="0.041667"></audio>
        </div></template>`,
      );

      const decoded = async (file: string) => {
        const bytes = await command([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          file,
          "-vn",
          "-ac",
          "1",
          "-f",
          "f32le",
          "pipe:1",
        ]);
        return new Float32Array(
          bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ),
        );
      };
      const expected = await decoded(source);
      for (const range of [null, { start: 1, end: 5 }]) {
        const name = range ? "marked" : "whole";
        const path = join(root, `${name}.mp4`);
        const state = workers.start(
          {
            project: { id: name, dir: project },
            outputPath: path,
            format: "mp4",
            fps,
            quality: "draft",
            jobId: name,
          },
          { filename: `${name}.mp4`, directory: root, range },
        );
        const deadline = Date.now() + 45_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(20);
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        // The authored start is 2500.496 samples, and each clip spans 2000
        // samples. Marking frame 1 removes the first 1920 output samples.
        const start = range ? 580 : 2500;
        const result = await decoded(path);
        for (const [from, to] of [
          [256, 1700],
          [2256, 3700],
        ] as const) {
          // AAC changes the PCM values. Both halves should still correlate best
          // at lag zero, against the original samples and all nearby shifts.
          const atLag = (lag: number) =>
            correlation(result.subarray(start + lag), expected, from, to);
          const atZero = atLag(0);
          expect(atZero).toBeGreaterThan(0.96);
          for (let lag = -20; lag <= 20; lag++)
            if (lag !== 0) expect(atZero).toBeGreaterThan(atLag(lag));
        }
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  100_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "an authored speed ramp keeps its pitch, audio landmarks and group gain in whole and marked MP4s",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-ramp-"));
    const project = join(root, "project");
    const workers = createRenderWorkers({ scratchDir: join(root, "scratch") });
    const sampleRate = 48_000;
    // Source times include a half-second trim. Expected playhead times are
    // landmarks for the pinned 0.25× to 4× rate integral, in seconds.
    const landmarks = [
      { source: 0.71, timeline: 0.66169 },
      { source: 1.0, timeline: 1.25442 },
      { source: 1.7, timeline: 2.11254 },
      { source: 2.15, timeline: 2.47812 },
      { source: 5.55, timeline: 3.90641 },
    ];
    const pulses = landmarks
      .map(
        ({ source }) =>
          `if(lt(abs(t-${source})\\,0.008)\\,cos(PI*(t-${source})/0.016)^2\\,0)`,
      )
      .join("+");
    try {
      await mkdir(project);
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        `aevalsrc=0.12*sin(2*PI*440*t)|0.6*sin(2*PI*1750*t)*(${pulses}):s=${sampleRate}:d=6`,
        "-c:a",
        "pcm_s16le",
        join(project, "sound.wav"),
      ]);
      await writeFile(
        join(project, "index.html"),
        `<main data-composition-id="main" data-width="160" data-height="120" data-duration="4" data-fps="60" style="background:orange">
          <hf-audio-group id="dialogue" data-volume="0.5"></hf-audio-group>
          <audio id="sound" src="sound.wav" data-start="0" data-duration="4" data-media-start="0.5" data-audio-group="dialogue" data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":0.25},{"t":4,"v":4}]}]}'></audio>
        </main>`,
      );
      for (const range of [null, { start: 60, end: 180 }]) {
        const name = range ? "marked" : "whole";
        const path = join(root, `${name}.mp4`);
        const state = workers.start(
          {
            project: { id: name, dir: project },
            outputPath: path,
            format: "mp4",
            fps: { num: 60, den: 1 },
            quality: "draft",
            jobId: name,
          },
          { filename: `${name}.mp4`, directory: root, range },
        );
        const deadline = Date.now() + 45000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(20);
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        const start = (range?.start ?? 0) / 60;
        const end = (range?.end ?? 240) / 60;
        const duration = end - start;
        const audioDuration = await command([
          "ffprobe",
          "-v",
          "error",
          "-select_streams",
          "a:0",
          "-show_entries",
          "stream=duration",
          "-of",
          "csv=p=0",
          path,
        ]);
        expect(Number(audioDuration.toString())).toBeCloseTo(duration, 3);
        const pcm = await command([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          path,
          "-vn",
          "-ac",
          "2",
          "-ar",
          String(sampleRate),
          // Some decoders return the final AAC packet's padding past the MP4 edit list.
          "-t",
          String(duration),
          "-f",
          "f32le",
          "pipe:1",
        ]);
        const sound = new Float32Array(
          pcm.buffer,
          pcm.byteOffset,
          pcm.byteLength / 4,
        );
        expect(sound.length).toBe(duration * sampleRate * 2);
        for (const { timeline } of landmarks) {
          if (timeline <= start || timeline >= end) continue;
          const expected = timeline - start;
          let energy = 0;
          let weightedTime = 0;
          for (
            let i = Math.round((expected - 0.06) * sampleRate);
            i < Math.round((expected + 0.06) * sampleRate);
            i++
          ) {
            const power = sound[2 * i + 1]! ** 2;
            energy += power;
            weightedTime += (i / sampleRate) * power;
          }
          expect(energy, `${name} landmark at ${timeline}s`).toBeGreaterThan(1);
          expect(
            Math.abs(weightedTime / energy - expected),
            `${name} landmark at ${timeline}s`,
          ).toBeLessThan(1 / 120);
        }
        let upwardCrossings = 0;
        let carrierPower = 0;
        let quietestRms = Infinity;
        for (let from = 4800; from < sound.length / 2 - 4800; from += 480) {
          let power = 0;
          for (let i = from; i < from + 480; i++) {
            const sample = sound[2 * i]!;
            power += sample ** 2;
            if (sample > 0 && sound[2 * i - 2]! <= 0) upwardCrossings++;
          }
          carrierPower += power;
          quietestRms = Math.min(quietestRms, Math.sqrt(power / 480));
        }
        const measuredSeconds = end - start - 0.2;
        // The carrier stays audible through former slice boundaries and averages half gain.
        expect(quietestRms).toBeGreaterThan(0.012);
        expect(
          Math.sqrt(carrierPower / (measuredSeconds * sampleRate)),
        ).toBeCloseTo(0.06 / Math.SQRT2, 2);
        const pitch = upwardCrossings / measuredSeconds;
        expect(Math.abs(pitch - 440)).toBeLessThan(2);
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  100_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "stretching a slow ramp twice produces the same dry samples",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "export-ramp-repeat-"));
    try {
      const source = join(directory, "source.wav");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.12*sin(2*PI*440*t)|0.12*sin(2*PI*331*t)+0.12*sin(2*PI*2273*t):s=48000:d=1",
        "-c:a",
        "pcm_s16le",
        source,
      ]);
      const stretched = async (name: string) => {
        const path = join(directory, name);
        const lane = {
          target: "rate",
          points: [
            { t: 0, v: 0.25 },
            { t: 1, v: 0.4 },
          ],
        };
        const result = await prepareStretch(
          path,
          48_000,
          (frame) => sourceTimeAt(lane, frame / 48_000),
          async (outputPath) => {
            await copyFile(source, outputPath);
            return { success: true, outputPath };
          },
        );
        expect(result?.success).toBe(true);
        return readFile(path);
      };
      const first = await stretched("first.wav");
      expect(first.readUInt32LE(40)).toBe(48_000 * 4);
      expect(first.equals(await stretched("second.wav"))).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

// The editor rewrites .cutroom during an export, so the copy must not walk it either.
test.each(["trash", ".cutroom/cache"])(
  "review: marked export preparation skips %s",
  async (skipped) => {
    const root = await mkdtemp(join(tmpdir(), "export-trash-"));
    const project = join(root, "project");
    const workers = createRenderWorkers({ scratchDir: join(root, "scratch") });
    try {
      await mkdir(join(project, skipped), { recursive: true });
      await writeFile(join(root, "private.txt"), "not part of the export");
      await symlink(
        join(root, "private.txt"),
        join(project, skipped, "ignored.txt"),
      );
      await writeFile(
        join(project, "index.html"),
        '<main data-composition-id="main" data-width="160" data-height="120" data-duration="1" style="background:orange"></main>',
      );
      const state = workers.start(
        {
          project: { id: "trash", dir: project },
          outputPath: join(root, "out.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "trash",
        },
        { filename: "out.mp4", directory: root, range: { start: 5, end: 10 } },
      );
      const deadline = Date.now() + 30000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(20);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      expect(await Bun.file(join(root, "out.mp4")).exists()).toBe(true);
      expect(await Bun.file(join(project, skipped, "ignored.txt")).text()).toBe(
        "not part of the export",
      );
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  40000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a marked export reuses frames within budget until the recording is replaced",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-frames-"));
    const project = join(root, "Interview 100% [final]");
    const cache = join(root, "frames");
    const workers = createRenderWorkers({
      scratchDir: join(root, "scratch"),
      frameCache: { dir: cache, maxBytes: 1024 ** 2 },
    });
    try {
      await mkdir(project);
      const source = join(project, "source.mkv");
      const record = (input: string) =>
        command([
          "ffmpeg",
          "-y",
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          input,
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          source,
        ]);
      await record("testsrc2=size=160x120:rate=30:duration=2");
      await utimes(source, 1000, 1000);
      const size = (await stat(source)).size;
      await writeFile(
        join(project, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}video{position:absolute;inset:0;width:160px;height:120px}</style></head><body><main data-composition-id="main" data-width="160" data-height="120" data-fps="30" data-duration="2" style="position:relative;width:160px;height:120px"><video id="picture" class="clip" src="source.mkv" muted data-start="0" data-duration="2" data-media-start="0" data-track-index="0"></video></main></body></html>`,
      );
      // A recent entry is over the limit on its own. The export can evict it after reading.
      const stale = join(cache, "hfcache-v8-0123456789abcdef");
      await mkdir(stale, { recursive: true });
      await writeFile(
        join(stale, "frame_00001.jpg"),
        Buffer.alloc(2 * 1024 ** 2),
      );
      await writeFile(join(stale, ".hf-complete"), "");
      const entries = async () =>
        (await readdir(cache)).filter((name) => name.startsWith("hfcache-"));
      const kept: string[][] = [];
      const firstFrameTimes: number[] = [];
      for (const name of ["first", "second", "retake"]) {
        if (name === "retake") {
          await record("color=c=blue:s=160x120:r=30:d=2");
          // Pad the much smaller solid clip to the original size, keeping its date too.
          await truncate(source, size);
          await utimes(source, 1000, 1000);
        }
        const state = workers.start(
          {
            project: { id: "frames", dir: project },
            outputPath: join(root, `${name}.mp4`),
            format: "mp4",
            fps: { num: 30, den: 1 },
            quality: "draft",
            jobId: name,
          },
          {
            filename: `${name}.mp4`,
            directory: root,
            range: { start: 15, end: 30 },
          },
        );
        const deadline = Date.now() + 45000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(20);
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        if (name === "retake") {
          const [red, green, blue] = await command([
            "ffmpeg",
            "-v",
            "error",
            "-i",
            join(root, "retake.mp4"),
            "-vf",
            "scale=1:1",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
          ]);
          expect(blue).toBeGreaterThan(220);
          expect(Math.max(red!, green!)).toBeLessThan(60);
          continue;
        }
        const cached = await entries();
        kept.push(cached);
        const retained = cached.find(
          (entry) => entry !== "hfcache-v8-0123456789abcdef",
        );
        if (!retained) throw new Error("The rendered frames were not cached.");
        const frame = (await readdir(join(cache, retained))).find((name) =>
          name.startsWith("frame_"),
        );
        if (!frame) throw new Error("The retained entry has no frames.");
        firstFrameTimes.push(
          (await stat(join(cache, retained, frame))).mtimeMs,
        );
      }
      const [first, second] = kept;
      expect(first).not.toContain("hfcache-v8-0123456789abcdef");
      expect(first?.length).toBeGreaterThan(0);
      expect(second).toEqual(first);
      expect(firstFrameTimes[1]).toBe(firstFrameTimes[0]);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a marked export reads a take over 2 GiB in place",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-large-take-"));
    const project = join(root, "project");
    const workers = createRenderWorkers({ scratchDir: join(root, "scratch") });
    try {
      await mkdir(project);
      const take = join(project, "take.mp4");
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x3a5f7f:s=160x120:r=30:d=2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        take,
      ]);
      // Trailing bytes past the movie, so the file is a long take's size without its encode time.
      await truncate(take, 2.25 * 1024 ** 3);
      await writeFile(
        join(project, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}video{position:absolute;inset:0;width:160px;height:120px}#line{position:absolute;bottom:8px;left:8px;color:white}</style></head><body><main data-composition-id="main" data-width="160" data-height="120" data-fps="30" data-duration="2" style="position:relative;width:160px;height:120px"><video id="talk" src="take.mp4" muted data-start="0" data-duration="2" data-track-index="0"></video><div id="line" class="clip" data-start="0" data-duration="2" data-track-index="1">words</div></main></body></html>`,
      );
      const state = workers.start(
        {
          project: { id: "large", dir: project },
          outputPath: join(root, "out.mp4"),
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "large",
        },
        { filename: "out.mp4", directory: root, range: { start: 15, end: 30 } },
      );
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(20);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      const [r, g, b] = await command([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        join(root, "out.mp4"),
        "-vf",
        "format=rgb24,crop=1:1:80:20",
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "pipe:1",
      ]);
      // The take's picture, not an empty frame.
      expect([r, g, b].map((value) => Math.round(value! / 16))).toEqual([
        4, 6, 8,
      ]);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);

test("a failed plan reaches the editor without the renderer's internals", () => {
  const message = renderFailure(
    "compile",
    "Error: [plan] planDir size 2.75 GiB exceeds the configured ceiling 2.00 GiB (PLAN_TOO_LARGE). The default 2 GB cap fits inside AWS Lambda's 10 GB /tmp budget. To unblock: use the content-addressed `planV2()` transport, or use the in-process renderer (`executeRenderJob`).",
  );
  expect(message).toBe(
    "Preparing the composition failed. Check that the project opens in the editor, then try again.",
  );
});

test("a media pattern that stops the mix during browser startup says what to rename", () => {
  const message = renderFailure(
    "start_browsers",
    'Render blocked by 1 correctness warning:\n- audio_processing_failed: Audio mix failed: [FFmpeg] refused media path "50% [file]": a "%" followed by "d", another "%" or a wildcard, …',
  );
  expect(message).toContain("Remove the %");
  expect(message).not.toContain("Chromium");
});

test("a page that stops answering is not blamed on the Chromium installation", () => {
  expect(
    renderFailure(
      "start_browsers",
      "[Parallel] Capture failed: Worker 0: [Render] The composition's script kept the page busy for 45000ms. Something on the page never returns, so it cannot be rendered.",
    ),
  ).toBe(
    "The browser page drawing the export did not respond for 45 seconds, so the export stopped. A script that never finishes or many videos playing at once can cause this.",
  );
});

test.each([
  [
    "sub_timeline_script_failure: A composition script threw before its timeline registered (still unregistered: main, intro) (runtime-error:intro TypeError: box(...).spin is not a function [thrown at: hyperframes-composition://intro:7:4]). Fix the error; a composition animated by CSS or rAF…",
    'The export stopped because a script in the scene "intro" failed: TypeError: box(...).spin is not a function.',
  ],
  [
    "sub_timeline_script_failure: A composition script threw before its timeline registered (still unregistered: main) (runtime-error:ReferenceError: gsap is not defined). GSAP was not loaded yet when that script ran: load the GSAP script before the first script that uses gsap. Fix the error…",
    "The export stopped because a script in the film failed: ReferenceError: gsap is not defined. Load GSAP before the first script that uses it.",
  ],
  [
    "media_readiness_timeout: image media did not finish decoding within 30000ms",
    "The export stopped because the film would have come out wrong: image media did not finish decoding within 30000ms",
  ],
])("a fault in the film is not blamed on Chromium: %s", (warning, message) => {
  expect(
    renderFailure(
      "start_browsers",
      `Render blocked by 1 correctness warning:\n- ${warning}`,
    ),
  ).toBe(message);
});

test("an export without a browser says what to install", () => {
  expect(
    renderFailure(
      "start_browsers",
      "[Parallel] Capture failed: Worker 0: [BrowserManager] No verified browser to render with. Run `npx hyperframes browser ensure`, or name one in PRODUCER_HEADLESS_SHELL_PATH.",
    ),
  ).toStartWith("Cutroom needs Google Chrome or Chromium");
});

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a scene cut before its video starts doesn't make the export wait for the rest of it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    try {
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "color=red:size=160x120:rate=30:duration=1",
        "-pix_fmt",
        "yuv420p",
        join(root, "source.mp4"),
      ]);
      await writeFile(
        join(root, "scene.html"),
        `<!doctype html><html><body><template id="scene-template"><div data-composition-id="scene" data-width="160" data-height="120" data-duration="0.5" style="position:relative;width:160px;height:120px"><video id="shot" class="clip" muted playsinline src="source.mp4" data-start="0.2" data-duration="0.3" data-track-index="0" style="position:absolute;inset:0;width:160px;height:120px"></video><script>window.__timelines=window.__timelines||{};window.__timelines["scene"]={duration:()=>0.5,seek(){},pause(){},play(){},time:()=>0,totalTime(){},getChildren:()=>[]};</script></div></template></body></html>`,
      );
      const scene = (id: string, start: number, duration: number) =>
        `<div id="${id}" class="clip" data-composition-id="scene" data-composition-src="scene.html" data-start="${start}" data-duration="${duration}" data-track-index="0" style="position:absolute;inset:0"></div>`;
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#00f}</style></head><body><main data-composition-id="main" data-width="160" data-height="120" data-fps="30" data-duration="0.6" style="position:relative;width:160px;height:120px">${scene("first", 0, 0.1)}${scene("second", 0.1, 0.5)}</main></body></html>`,
      );
      const outputPath = join(root, "twice.webm");
      const state = workers.start(
        {
          project: { id: "twice", dir: root },
          outputPath,
          format: "webm",
          fps: { num: 30, den: 1 },
          quality: "draft",
          jobId: "twice",
        },
        { filename: "twice.webm", directory: root, range: null },
      );
      // A video that never loads holds the page for 45 seconds.
      const deadline = Date.now() + 40000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      const pixels = await command([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        outputPath,
        "-vf",
        "scale=1:1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "-",
      ]);
      expect(pixels.length).toBe(54);
      for (let frame = 9; frame < 18; frame++) {
        expect(pixels[frame * 3]).toBeGreaterThan(200);
        expect(pixels[frame * 3 + 2]).toBeLessThan(40);
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  60000,
);
