import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  "a WAV export after a loudness scan preserves quiet 24-bit samples through a loop",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-wav-"));
    try {
      const source = join(root, "quiet.wav");
      const outputPath = join(root, "mix.wav");
      const signal =
        "aevalsrc=0.000005*(1+sin(2*PI*493*t))|0.02*cos(2*PI*733*t):s=48000:d=1";
      await Bun.$`ffmpeg -v error -f lavfi -i ${signal} -c:a pcm_s24le ${source}`;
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "hot clip effects still saturate before the bus and Main turn them down",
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
      expect(
        samples.every(
          (sample, i) => sample === ((i % 2 ? -1 : 1) * (32767 / 32768)) / 8,
        ),
      ).toBe(true);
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
