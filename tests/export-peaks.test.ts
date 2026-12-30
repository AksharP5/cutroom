import { expect, test } from "bun:test";
import { encodeAac } from "@hyperframes/engine";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeDelivery } from "../vendor/hyperframes/packages/producer/src/services/render/audioDeliveryLimit.ts";

const seconds = 130;
const timeout = 60_000;

async function ffmpeg(args: string[]) {
  const run = Bun.spawn(["ffmpeg", "-y", "-hide_banner", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(run.stdout).arrayBuffer(),
    new Response(run.stderr).text(),
  ]);
  if ((await run.exited) !== 0) throw new Error(stderr);
  return { stdout, stderr };
}

/** A quiet tone with one hard click a second, each at the level `click` gives it. */
const clicks = (click: string, path: string) =>
  ffmpeg([
    ...["-f", "lavfi", "-i"],
    `aevalsrc='0.1*sin(2*PI*440*t)+if(lt(mod(t,1),0.001),${click}*sgn(sin(2*PI*3000*t)),0)':s=48000:d=${seconds}`,
    ...["-c:a", "pcm_f32le", path],
  ]);

const packets = async (path: string) =>
  (await ffmpeg(["-i", path, "-c", "copy", "-f", "framemd5", "-"])).stdout;

async function inFolder(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "export-peaks-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test.skipIf(!Bun.which("ffmpeg"))(
  "encoding only what changed gives the same sound as encoding all of it",
  () =>
    inFolder(async (dir) => {
      const before = join(dir, "before.wav");
      const after = join(dir, "after.wav");
      const updated = join(dir, "updated.m4a");
      const whole = join(dir, "whole.m4a");
      await clicks("0.8", before);
      await clicks("if(between(t,99,101),0.4,0.8)", after);
      await encodeAac(before, updated, seconds, { timeout });
      const old = await packets(updated);
      await encodeAac(after, updated, seconds, {
        timeout,
        edited: [{ start: 99, end: 101.1 }],
      });
      await encodeAac(after, whole, seconds, { timeout });
      expect(await packets(updated)).toEqual(await packets(whole));
      expect(await packets(updated)).not.toEqual(old);
    }),
  60_000,
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a few loud clicks come under -1 dBTP without turning down the rest of the mix",
  () =>
    inFolder(async (dir) => {
      const sourcePath = join(dir, "mix.wav");
      const audioPath = join(dir, "mix.m4a");
      await clicks("if(between(t,99,101),1.2,0.8)", sourcePath);
      await copyFile(sourcePath, join(dir, "original.wav"));
      const peak = await encodeDelivery({
        sourcePath,
        audioPath,
        targetDurationSeconds: seconds,
        timeoutMs: timeout,
      });
      expect(peak).toBeLessThanOrEqual(-1);
      const { stderr } = await ffmpeg([
        "-i",
        audioPath,
        "-af",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
      ]);
      const measured = Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(stderr)?.[1]);
      // Each decode fills in some noise of its own, which moves a peak a little.
      expect(measured).toBeLessThan(-0.6);
      const level = async (path: string) => {
        const { stderr } = await ffmpeg([
          ...["-ss", "20.2", "-t", "0.7", "-i", path],
          ...["-af", "volumedetect", "-f", "null", "-"],
        ]);
        return Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)?.[1]);
      };
      expect(await level(audioPath)).toBeCloseTo(
        await level(join(dir, "original.wav")),
        1,
      );
    }),
  60_000,
);
