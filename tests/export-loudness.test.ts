import { expect, test } from "bun:test";
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { measureLoudness } from "../src/server/timeline/audio";
import { startMixWorker } from "../src/server/timeline/loudness";

async function mix(root: string, durationFrames: number, outputPath?: string) {
  const { worker, events } = startMixWorker({
    projectDir: root,
    entryFile: "index.html",
    sources: {},
    cacheDir: join(root, "cache"),
    fps: { num: 30, den: 1 },
    durationFrames,
    clips: { voice: { stem: "dialogue", track: 0 } },
    wav: outputPath ? { outputPath, stems: [], range: null } : undefined,
  });
  expect((await Array.fromAsync(events)).at(-1)?.type).toBe(
    outputPath ? "exported" : "report",
  );
  expect(await worker.exited).toBe(0);
}

test.skipIf(!Bun.which("ffmpeg"))(
  "a WAV export after a loudness scan preserves quiet 24-bit samples through a loop, without the recording's notes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-wav 100% [mix]-"));
    try {
      const source = join(root, "quiet.wav");
      const outputPath = join(root, "mix.wav");
      const signal =
        "aevalsrc=0.000005*(1+sin(2*PI*493*t))|0.02*cos(2*PI*733*t):s=48000:d=1";
      await Bun.$`ffmpeg -v error -f lavfi -i ${signal} -metadata comment=${"private note"} -c:a pcm_s24le ${source}`;
      await writeFile(
        join(root, "index.html"),
        `<main data-composition-id="main" data-duration="2" data-fps="30">
          <audio id="voice" src="quiet.wav" data-start="0" data-duration="2" loop></audio>
        </main>`,
      );
      await mix(root, 60);
      await mix(root, 60, outputPath);
      const samples = async (path: string) =>
        (await Bun.$`ffmpeg -v error -i ${path} -f s24le -`.quiet()).stdout;
      const cycle = await samples(source);
      expect(
        (await samples(outputPath)).equals(Buffer.concat([cycle, cycle])),
      ).toBe(true);
      expect((await readFile(source)).includes("private note")).toBe(true);
      expect((await readFile(outputPath)).includes("private note")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a WAV mix keeps the last samples when the camera and mic both start late",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-camera-mix-"));
    try {
      const source = join(root, "camera.mov");
      const output = join(root, "mix.wav");
      const tone =
        "aevalsrc=0.2*sin(2*PI*400*t)|0.1*cos(2*PI*700*t):s=48000:d=2";
      await Bun.$`ffmpeg -v error -itsoffset 0.5 -f lavfi -i color=s=64x36:r=30:d=2 -itsoffset 0.5 -f lavfi -i ${tone} -fps_mode passthrough -c:v libx264 -c:a pcm_s24le ${source}`;
      await writeFile(
        join(root, "index.html"),
        `<main data-composition-id="main" data-duration="2" data-fps="30">
          <audio id="voice" src="camera.mov" data-start="0" data-media-start="0.5" data-duration="2"></audio>
        </main>`,
      );
      await mix(root, 60);
      await mix(root, 60, output);
      const samples = async (path: string) =>
        (await Bun.$`ffmpeg -v error -i ${path} -map 0:a -f s24le -`.quiet())
          .stdout;
      const original = await samples(source);
      expect(original.length).toBe(96_000 * 2 * 3);
      expect((await samples(output)).equals(original)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "hot clip effects keep their shape when the bus and Main turn them down",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-gain-"));
    try {
      const outputPath = join(root, "mix.wav");
      const source = join(root, "hot.wav");
      await Bun.$`ffmpeg -v error -f lavfi -i 'aevalsrc=0.75|-0.75:s=48000:d=1' -c:a pcm_s24le ${source}`;
      const gain = (db: number) =>
        `data-fx-chain='{"version":1,"nodes":[{"type":"gain","id":"level","params":{"gain":${db}}}]}'`;
      await writeFile(
        join(root, "index.html"),
        `<main data-composition-id="main" data-duration="1" data-fps="30"
          data-cutroom-main-gain="level" ${gain(20 * Math.log10(0.5))}>
          <hf-audio-group id="bus" data-volume="0.25"></hf-audio-group>
          <audio id="voice" src="hot.wav" data-start="0" data-duration="1"
            data-audio-group="bus" ${gain(12)}></audio>
        </main>`,
      );
      await mix(root, 30, outputPath);
      const samples = new Float32Array(
        (
          await Bun.$`ffmpeg -v error -i ${outputPath} -f f32le -`.quiet()
        ).arrayBuffer(),
      );
      expect(samples.length).toBe(96_000);
      const level = (0.75 * 10 ** (12 / 20)) / 8;
      expect(samples[0]).toBeCloseTo(level, 5);
      expect(samples[95_999]).toBeCloseTo(-level, 5);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a marked export at -16 LUFS delivers its range at -16 LUFS under -1 dBTP, whatever plays just outside it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-export-loudness-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    try {
      // A quiet voice with one loud burst, and a loud bed starting just past Out.
      const burst =
        "aevalsrc=if(between(t\\,1.5\\,1.502)\\,0.9*sin(2*PI*1000*t)\\,0):s=48000:d=4";
      const mix = "[0]volume=-8dB[v];[v][1]amix=inputs=2:normalize=0";
      await Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=330:sample_rate=48000:duration=4 -f lavfi -i ${burst} -filter_complex ${mix} -ac 2 ${join(root, "voice.wav")}`;
      await Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=110:sample_rate=48000:duration=3 -af volume=-3dB -ac 2 ${join(root, "bed.wav")}`;
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:#000}#plate{position:absolute;inset:0;background:#246}</style></head><body><main data-composition-id="main" data-width="160" data-height="120" data-duration="6" style="position:relative;width:160px;height:120px">
<div id="plate" class="clip" data-start="0" data-duration="6" data-track-index="0"></div>
<audio id="voice" src="voice.wav" data-start="0" data-duration="4" data-track-index="1"></audio>
<audio id="bed" src="bed.wav" data-start="3.5" data-duration="2.5" data-track-index="2"></audio>
</main></body></html>`,
      );
      const outputPath = join(root, "out.mp4");
      const state = workers.start(
        {
          project: { id: "loudness", dir: root },
          outputPath,
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "standard",
          jobId: "loudness",
        },
        {
          filename: "out.mp4",
          directory: root,
          range: { start: 0, end: 90 },
          loudness: -16,
        },
      );
      const deadline = Date.now() + 90_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(20);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      const file = await measureLoudness(outputPath);
      expect(file.lufs).toBeCloseTo(-16, 0);
      expect(file.truePeak!).toBeLessThanOrEqual(-1);
      expect(state.loudness).toMatchObject({
        lufs: file.lufs,
        truePeak: file.truePeak,
      });
      // The burst sits far above a voice brought up by more than 5 dB, so the limiter held it.
      expect(state.loudness!.gainDb).toBeGreaterThan(5);
      expect(state.loudness!.limitedDb).toBeGreaterThan(1);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a clip showing a silent version exports without its sound, and the clip after it still plays",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-silent-version-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    try {
      await Bun.$`ffmpeg -v error -f lavfi -i color=gray:size=160x120:rate=30:duration=2 -c:v libx264 -pix_fmt yuv420p ${join(root, "retake.mp4")}`;
      await Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=440:sample_rate=48000:duration=1 -ac 2 ${join(root, "voice.wav")}`;
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}.stage{position:relative;width:100%;height:100%;overflow:hidden}</style></head><body><main id="main" class="stage" data-composition-id="main" data-width="160" data-height="120" data-fps="30" data-duration="2">
<video id="take" src="retake.mp4" muted data-start="0" data-duration="2" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
<audio id="take-audio" src="retake.mp4" data-cutroom-version-silent muted data-start="0" data-duration="1" data-track-index="1"></audio>
<audio id="voice" src="voice.wav" data-start="1" data-duration="1" data-track-index="1"></audio>
</main></body></html>`,
      );
      const wav = join(root, "mix.wav");
      await mix(root, 60, wav);
      const files = [wav];
      // An MP4 draws from the sources and a MOV captures the page, each with its own mix.
      for (const format of ["mp4", "mov"] as const) {
        const outputPath = join(root, `out.${format}`);
        const state = workers.start(
          {
            project: { id: "silent-version", dir: root },
            outputPath,
            format,
            fps: { num: 30, den: 1 },
            quality: "standard",
            jobId: format,
          },
          { filename: `out.${format}`, directory: root, range: null },
        );
        const deadline = Date.now() + 90_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(20);
        expect(state.error).toBeUndefined();
        expect(state.captureNotes ?? []).toEqual([]);
        files.push(outputPath);
      }
      for (const file of files) {
        const samples = new Float32Array(
          (
            await Bun.$`ffmpeg -v error -i ${file} -ac 1 -ar 48000 -f f32le -`.quiet()
          ).arrayBuffer(),
        );
        const peak = (from: number, to: number) =>
          samples
            .subarray(from * 48_000, to * 48_000)
            .reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
        expect(peak(0, 0.9)).toBeLessThan(0.001);
        expect(peak(1.1, 1.9)).toBeGreaterThan(0.05);
      }
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a WAV export plays audio from a web address, and a second scan reuses the first one's render",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-web-audio-"));
    const options = process.env.NODE_OPTIONS;
    try {
      const tone = join(root, "tone.wav");
      await Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=440:sample_rate=48000:duration=1 ${tone}`;
      const answer = join(root, "answer.mjs");
      await writeFile(
        answer,
        `import { readFile } from "node:fs/promises";
import { _setDownloadFetchForTests } from ${JSON.stringify(import.meta.resolve("@hyperframes/engine"))};
_setDownloadFetchForTests(async () => new Response(await readFile(${JSON.stringify(tone)})));`,
      );
      process.env.NODE_OPTIONS = `--import ${answer}`;
      await writeFile(
        join(root, "index.html"),
        `<main data-composition-id="main" data-duration="1" data-fps="30">
          <audio id="voice" src="https://media.example.com/tone.wav" data-start="0" data-duration="1"></audio>
        </main>`,
      );
      const outputPath = join(root, "mix.wav");
      await mix(root, 30, outputPath);
      const { lufs } = await measureLoudness(outputPath);
      expect(lufs).toBeGreaterThan(-30);
      await mix(root, 30);
      expect(await readdir(join(root, "cache", "units"))).toHaveLength(1);
    } finally {
      if (options === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = options;
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "changing a clip's level mixes again from the clips already prepared, and sounds the same as a first mix",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-kept-"));
    const fresh = `${root}-fresh`;
    try {
      const record = async (hz: number) => {
        const take = join(root, "take.wav");
        await Bun.$`ffmpeg -v error -y -f lavfi -i ${`aevalsrc=0.3*sin(2*PI*(${hz}+90*t)*t)|0.2*sin(2*PI*311*t):s=44100:d=6`} -c:a pcm_s24le ${take}`;
        // A replacement of the same length can keep the original recording date.
        await utimes(take, 1000, 1000);
      };
      const page = (levels: { voice: number; points: number; warm: number }) =>
        writeFile(
          join(root, "index.html"),
          `<main data-composition-id="main" data-duration="5" data-fps="30">
            <audio id="voice" src="take.wav" data-start="0" data-duration="1.5" data-volume="${levels.voice}" data-fade-in="0.3" data-fade-out="0.4"></audio>
            <audio id="next" src="take.wav" data-start="1.5" data-duration="1" data-media-start="1.5"></audio>
            <audio id="points" src="take.wav" data-start="2.2" data-duration="1.4" data-volume="${levels.points}" data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":0.2},{"t":1.2,"v":1}]}]}'></audio>
            <audio id="warm" src="take.wav" data-start="3" data-duration="1" data-volume="${levels.warm}" data-fx-chain='{"version":1,"nodes":[{"type":"compressor","id":"c","params":{"threshold":-24}}]}'></audio>
            <audio id="ramp" src="take.wav" data-start="3.4" data-duration="1.6" data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":0.5},{"t":1.6,"v":2}]}]}'></audio>
          </main>`,
        );
      const exported = async (folder: string) => {
        await rm(join(folder, "mix.wav"), { force: true });
        await mix(folder, 150, join(folder, "mix.wav"));
        return (
          await Bun.$`ffmpeg -v error -i ${join(folder, "mix.wav")} -f s24le -`.quiet()
        ).stdout;
      };
      const sameAsFirstMix = async () => {
        await rm(fresh, { recursive: true, force: true });
        await cp(root, fresh, {
          recursive: true,
          filter: (path) => path !== join(root, "cache"),
        });
        const kept = await exported(root);
        expect(kept.some((byte) => byte !== 0)).toBe(true);
        expect(kept.equals(await exported(fresh))).toBe(true);
        return kept;
      };
      const prepared = async () =>
        (await readdir(join(root, "cache", "clips"))).length;

      await record(200);
      await page({ voice: 0.8, points: 0.9, warm: 0.7 });
      await mix(root, 150);
      expect(await prepared()).toBe(5);

      await page({ voice: 0.4, points: 0.9, warm: 0.7 });
      const quieter = await sameAsFirstMix();
      expect(await prepared()).toBe(5);

      // Volume points and effects are part of the prepared sound, and so is the level ahead of them.
      await page({ voice: 0.4, points: 0.5, warm: 0.3 });
      expect((await sameAsFirstMix()).equals(quieter)).toBe(false);
      expect(await prepared()).toBe(7);

      await record(400);
      expect((await sameAsFirstMix()).equals(quieter)).toBe(false);
      expect(await prepared()).toBe(12);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(fresh, { recursive: true, force: true });
    }
  },
  90_000,
);
