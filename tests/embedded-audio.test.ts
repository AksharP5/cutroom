import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseAudioElements,
  processCompositionAudio,
} from "@hyperframes/engine";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "embedded WAV sources mix at the same samples as files and leave no staged media",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "cutroom-inline-"));
    const work = join(dir, "audio-work");
    try {
      const tone = join(dir, "tone.wav");
      const generated = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=0.1",
        tone,
      ]);
      expect(generated.exitCode).toBe(0);
      const wav = Buffer.from(await Bun.file(tone).arrayBuffer());
      const inline = "data:audio/wav;base64," + wav.toString("base64");
      const escaped =
        "data:audio/wav," + wav.toString("hex").replace(/../g, "%$&");
      const mix = async (src: string) => {
        const output = join(dir, "mix.m4a");
        const clips = parseAudioElements(
          `<audio id="first" data-start="0.1" data-duration="0.05" src="${src}"></audio>
           <audio id="again" data-start="0.2" data-media-start="0.05" data-duration="0.05"><source src="${src}"></audio>`,
        );
        const mixed = await processCompositionAudio(
          clips,
          dir,
          work,
          output,
          0.4,
        );
        expect(existsSync(work)).toBe(false);
        expect(mixed.tracksProcessed, mixed.error).toBe(2);
        expect(mixed.success).toBe(true);
        const decoded = Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          output,
          "-f",
          "s16le",
          "pipe:1",
        ]);
        expect(decoded.exitCode).toBe(0);
        return decoded.stdout;
      };
      const expected = await mix("tone.wav");
      expect(expected.some((byte) => byte !== 0)).toBe(true);
      expect((await mix(inline)).equals(expected)).toBe(true);
      expect((await mix(escaped)).equals(expected)).toBe(true);
      const invalid = await processCompositionAudio(
        parseAudioElements(
          '<audio id="bad" src="data:audio/wav;base64,!!!!" data-start="0" data-duration="1"></audio>',
        ),
        dir,
        work,
        join(dir, "bad.m4a"),
        1,
      );
      expect(invalid.success).toBe(false);
      expect(invalid.failures?.[0]).toMatchObject({
        reason: "invalid_media",
        elementId: "bad",
      });
      expect(existsSync(work)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a timeline too long for one FFmpeg graph keeps every clip's place, level and automation",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "cutroom-long-mix-"));
    try {
      const generated = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.5|0.5:s=48000:d=20",
        "-c:a",
        "pcm_f32le",
        join(dir, "steady.wav"),
      ]);
      expect(generated.exitCode).toBe(0);
      const clip = { src: "steady.wav", mediaStart: 0, layer: 0 } as const;
      const level = (index: number) => 0.2 + (index % 5) / 10;
      const cuts = Array.from({ length: 120 }, (_, index) => ({
        ...clip,
        id: `cut-${index}`,
        type: "audio" as const,
        start: index / 10,
        end: (index + 1) / 10,
        volume: level(index),
        ...(index === 70 && {
          volumeKeyframes: [
            { time: 7, volume: 0 },
            { time: 7.1, volume: 1 },
          ],
        }),
      }));
      const sum = join(dir, "sum.wav");
      const mixed = await processCompositionAudio(
        [
          ...cuts.toReversed(),
          {
            ...clip,
            id: "bed",
            type: "audio",
            start: 0,
            end: 12,
            volume: 0.1,
          },
        ],
        dir,
        join(dir, "work"),
        join(dir, "mix.m4a"),
        12.5,
        undefined,
        { keepEncoderInputAt: sum, skipEncode: true },
      );
      expect(mixed.success, mixed.error).toBe(true);
      const decoded = Bun.spawnSync([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        sum,
        "-f",
        "f32le",
        "pipe:1",
      ]);
      expect(decoded.exitCode).toBe(0);
      const stereo = new Float32Array(new Uint8Array(decoded.stdout).buffer);
      expect(stereo.length).toBe(12.5 * 48_000 * 2);
      const left = (sample: number) => stereo[sample * 2];
      for (const index of cuts.keys()) {
        if (index === 70) continue;
        const at = index * 4800;
        const expected = 0.05 + level(index) / 2;
        for (const sample of [at + 2, at + 2400, at + 4797])
          expect(left(sample), `cut ${index}`).toBeCloseTo(expected, 3);
      }
      expect(left(70 * 4800 + 2400)).toBeCloseTo(0.05 + 0.25, 1);
      expect(left(12.2 * 48_000)).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
