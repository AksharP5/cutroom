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
