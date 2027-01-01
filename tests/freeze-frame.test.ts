import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSourceStill } from "../src/server/hyperframes/captureStill";
import {
  prepareFrozenFrames,
  saveFrozenFrames,
} from "../src/server/timeline/freeze";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "an HDR clip freezes in the colours the viewer and export draw it with",
  async () => {
    const path = await mkdtemp(join(tmpdir(), "freeze-hdr-"));
    try {
      const made = Bun.spawnSync(
        [
          ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i"],
          "color=0x907040:s=96x54:r=30:d=1,format=yuv420p,setparams=color_trc=arib-std-b67:color_primaries=bt2020:colorspace=bt2020nc",
          ...["-c:v", "libx264", "phone.mp4"],
        ],
        { cwd: path },
      );
      expect(made.stderr.toString()).toBe("");
      const pixel = (...input: string[]) => {
        const { stdout } = Bun.spawnSync(
          [
            ...["ffmpeg", "-v", "error", ...input, "-frames:v", "1"],
            ...["-vf", "crop=2:2,format=rgb24", "-f", "rawvideo", "-"],
          ],
          { cwd: path },
        );
        expect(stdout).toHaveLength(12);
        return [...stdout.subarray(0, 3)];
      };
      const still = "assets/freeze/still.png";
      const frames = await prepareFrozenFrames(
        { path },
        [
          {
            clipId: "shot",
            path: still,
            src: "phone.mp4",
            media: "phone.mp4",
            time: 0.5,
          },
        ],
        new Map([["phone.mp4", 1]]),
      );
      await saveFrozenFrames(
        { path },
        frames,
        async () => {},
        () => {},
      );
      await Bun.write(
        join(path, "shown.png"),
        await readSourceStill(
          { path },
          "phone.mp4",
          () => 15,
          AbortSignal.timeout(5000),
        ),
      );
      const held = pixel("-i", still);
      const shown = pixel("-i", "shown.png");
      for (const [i, value] of held.entries())
        expect(Math.abs(value - shown[i]!)).toBeLessThanOrEqual(3);
      const raw = pixel("-i", "phone.mp4");
      expect(Math.abs(held[0]! - raw[0]!)).toBeGreaterThan(10);
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  },
);
