import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pictureSourceWire,
  sourcePictures,
} from "../src/server/media/pictureIndex";
import {
  fraction,
  frames,
  isQuantizedCadence,
  isQuantizedStep,
  micros,
  pictureAt,
  secondsOf,
} from "../src/shared/timeline/piece";
import type { PictureIndex } from "../src/shared/timeline/piece";
import {
  pictureSeek,
  presentedPicture,
  readPictureSource,
  timePicture,
} from "../src/shared/timeline/pictureSource";
import type { Fps } from "../src/shared/timeline/schema";
import { MEDIA_ELEMENT_LEAD_SECONDS } from "@hyperframes/core/runtime/media-clock";

const ready = Boolean(Bun.which("ffmpeg") && Bun.which("ffprobe"));

async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(`${cmd.join(" ")} failed (${code}): ${stderr}`);
  return stdout;
}

const ffmpeg = (...args: string[]) =>
  run(["ffmpeg", "-v", "error", "-nostdin", "-y", ...args]);

async function withTempDir<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "mkv-cadence-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("isQuantizedStep distinguishes fractional sub-frame clocks from exact timescales", () => {
  const msTick = fraction(1n, 1000n);
  const stepOf = (tick: { n: bigint; d: bigint }, rate: Fps) =>
    fraction(BigInt(rate.den) * tick.d, BigInt(rate.num) * tick.n);

  // Fractional ticks per frame on 1 ms Matroska clock.
  for (const rate of [
    { num: 60, den: 1 },
    { num: 30, den: 1 },
    { num: 24, den: 1 },
    { num: 60000, den: 1001 },
    { num: 30000, den: 1001 },
    { num: 24000, den: 1001 },
    { num: 19001, den: 317 },
  ]) {
    expect(isQuantizedStep(stepOf(msTick, rate))).toBe(true);
  }

  // Exact integer ticks per frame: zero container quantization error.
  expect(isQuantizedStep(stepOf(msTick, { num: 25, den: 1 }))).toBe(false);
  expect(isQuantizedStep(stepOf(msTick, { num: 50, den: 1 }))).toBe(false);
  expect(isQuantizedStep(stepOf(msTick, { num: 1000, den: 1 }))).toBe(false);
  expect(isQuantizedStep(stepOf(fraction(1n, 30n), { num: 30, den: 1 }))).toBe(
    false,
  );
  expect(
    isQuantizedStep(stepOf(fraction(1n, 30000n), { num: 30000, den: 1001 })),
  ).toBe(false);
  expect(
    isQuantizedStep(stepOf(fraction(1n, 15360n), { num: 60, den: 1 })),
  ).toBe(false);
  // Fewer than two ticks per frame must never apply half-tick rounding.
  expect(isQuantizedStep(stepOf(msTick, { num: 600, den: 1 }))).toBe(false);
});

test("quantized 1 ms ticks resolve every non-dropped frame across 60, 30, 24, 59.94, 29.97, and 23.976 fps", () => {
  const msTick = fraction(1n, 1000n);
  const rates: [string, Fps][] = [
    ["60", { num: 60, den: 1 }],
    ["30", { num: 30, den: 1 }],
    ["24", { num: 24, den: 1 }],
    ["59.94", { num: 60000, den: 1001 }],
    ["29.97", { num: 30000, den: 1001 }],
    ["23.976", { num: 24000, den: 1001 }],
  ];

  for (const [label, rate] of rates) {
    // Drop slots 17 and 53 mid-stream so the file cannot take the unbroken CFR fast path.
    const dropped = new Set([17, 53]);
    const slots: number[] = [];
    const ticks: number[] = [];
    for (let slot = 0; slot < 120; slot++) {
      if (dropped.has(slot)) continue;
      slots.push(slot);
      ticks.push(Math.round((slot * rate.den * 1000) / rate.num));
    }

    const index: PictureIndex = {
      tick: msTick,
      offset: micros(0),
      ticks,
      quantized: true,
    };

    let expectedOrdinal = 0;
    for (let slot = 0; slot < 120; slot++) {
      const exactTime = frames(slot, rate);
      const expected = BigInt(
        dropped.has(slot) ? expectedOrdinal - 1 : expectedOrdinal,
      );
      if (!dropped.has(slot)) expectedOrdinal++;

      // Exact rational lookup (export, preview bridge, footage pipeline).
      expect(pictureAt(index, exactTime), `${label} exact slot ${slot}`).toBe(
        expected,
      );
      // Floating-point lookup (speed ramps, timePicture).
      expect(
        timePicture(index, secondsOf(exactTime) + MEDIA_ELEMENT_LEAD_SECONDS),
        `${label} float slot ${slot}`,
      ).toBe(expected);
    }

    // Decoded container timestamps map back to their own ordinal via presentedPicture.
    for (let ordinal = 0; ordinal < ticks.length; ordinal++) {
      expect(
        presentedPicture(index, ticks[ordinal]! * 1000),
        `${label} presentedPicture ${ordinal}`,
      ).toBe(BigInt(ordinal));
    }
  }
});

test("isQuantizedCadence rejects genuine VFR and constant integer-tick streams even with fractional nominal rate", async () => {
  const msStep60 = fraction(50n, 3n); // 16.666... ms on 1 ms clock
  expect(isQuantizedCadence([0, 40, 50, 100, 120, 200], msStep60)).toBe(false);
  expect(isQuantizedCadence([0, 17, 33, 50, 100, 150, 200], msStep60)).toBe(
    false,
  );
  // Constant exact 16 ms cadence (62.5 fps) never alternates to 17 ms.
  expect(isQuantizedCadence([0, 16, 32, 48, 64, 80], msStep60)).toBe(false);
  // True 60 fps quantized cadence with a dropped frame at slot 3 (50 ms skipped).
  expect(isQuantizedCadence([0, 17, 33, 67, 83, 100, 117], msStep60)).toBe(
    true,
  );

  // Full end-to-end classification through sourcePictures, disk cache, and wire.
  await withTempDir(async (dir) => {
    const file = join(dir, "vfr60.mkv");
    const projectDir = join(dir, "proj");
    await writeFile(file, "stub");
    await mkdir(projectDir, { recursive: true });
    const indexed = await sourcePictures(file, {
      projectDir,
      probe: async (args) => {
        if (args.includes("packet=pts,duration,flags")) {
          return [
            "packet|pts=0|duration=40|flags=K_",
            "packet|pts=40|duration=10|flags=__",
            "packet|pts=50|duration=50|flags=__",
            "packet|pts=100|duration=20|flags=__",
            "packet|pts=120|duration=80|flags=__",
            "packet|pts=200|duration=40|flags=__",
          ].join("\n");
        }
        return [
          "stream|index=0|codec_type=video|time_base=1/1000|start_pts=0|avg_frame_rate=25/1|r_frame_rate=60/1",
          "format|format_name=matroska,webm|start_time=0",
        ].join("\n");
      },
    });
    expect(indexed).not.toBeNull();
    expect("ticks" in indexed!.index).toBe(true);
    if ("ticks" in indexed!.index) {
      expect(indexed!.index.quantized).toBeUndefined();
    }
    expect(pictureAt(indexed!.index, micros(39_600))).toBe(0n);
    expect(pictureAt(indexed!.index, micros(39_989))).toBe(0n);
    expect(pictureAt(indexed!.index, micros(39_990))).toBe(1n);
    expect(pictureAt(indexed!.index, micros(49_600))).toBe(1n);
    expect(pictureAt(indexed!.index, micros(99_600))).toBe(2n);
    expect(timePicture(indexed!.index, 0.0396)).toBe(0n);

    // Wire round-trip keeps quantized unset and strict predecessor behavior.
    const wire = readPictureSource(
      JSON.parse(JSON.stringify(pictureSourceWire(indexed!))),
    );
    expect(wire).not.toBeNull();
    if ("ticks" in wire!.index) {
      expect(wire!.index.quantized).toBeUndefined();
    }
    expect(pictureAt(wire!.index, micros(39_600))).toBe(0n);
    expect(timePicture(wire!.index, 0.0396)).toBe(0n);

    // Warm disk-cache read in a fresh process keeps quantized unset as well.
    const moduleUrl = import.meta
      .resolve("../src/server/media/pictureIndex.ts");
    const warmJson = await run([
      process.execPath,
      "-e",
      `import { sourcePictures } from ${JSON.stringify(moduleUrl)};
       const [file, projectDir] = process.argv.slice(1);
       const res = await sourcePictures(file, { projectDir, probe() { throw new Error("Unexpected ffprobe"); } });
       console.log(JSON.stringify("ticks" in res.index ? { quantized: res.index.quantized ?? false, len: res.index.ticks.length } : null));`,
      "--",
      file,
      projectDir,
    ]);
    expect(JSON.parse(warmJson.trim())).toEqual({
      quantized: false,
      len: 6,
    });
  });
});

test("exact-timescale 30 fps stream on a 60 fps timeline never jumps early to frame 1", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "exact30.mp4");
    await writeFile(file, "stub");
    // 30 fps stream with timescale = 30 (1 tick = 33.333 ms) and one dropped frame at slot 2.
    const indexed = await sourcePictures(file, {
      probe: async (args) => {
        if (args.includes("packet=pts,duration,flags")) {
          return [
            "packet|pts=0|duration=1|flags=K_",
            "packet|pts=1|duration=1|flags=__",
            "packet|pts=3|duration=1|flags=__",
            "packet|pts=4|duration=1|flags=__",
          ].join("\n");
        }
        return [
          "stream|index=0|codec_type=video|time_base=1/30|start_pts=0|avg_frame_rate=30/1|r_frame_rate=30/1",
          "format|format_name=mov,mp4,m4a,3gp,3g2,mj2|start_time=0",
        ].join("\n");
      },
    });
    expect(indexed).not.toBeNull();
    expect("ticks" in indexed!.index).toBe(true);
    if ("ticks" in indexed!.index) {
      expect(indexed!.index.quantized).toBeUndefined();
    }

    const sixty = { num: 60, den: 1 };
    // At t = 1/60 s (16.67 ms), a 30 fps clip must still show frame 0, not jump to frame 1.
    expect(pictureAt(indexed!.index, frames(0, sixty))).toBe(0n);
    expect(pictureAt(indexed!.index, frames(1, sixty))).toBe(0n);
    expect(pictureAt(indexed!.index, frames(2, sixty))).toBe(1n);
    expect(pictureAt(indexed!.index, frames(3, sixty))).toBe(1n);
    expect(pictureAt(indexed!.index, frames(4, sixty))).toBe(1n);
    expect(pictureAt(indexed!.index, frames(5, sixty))).toBe(1n);
    expect(pictureAt(indexed!.index, frames(6, sixty))).toBe(2n);

    // Wire round-trip keeps quantized unset as well.
    const wire = readPictureSource(
      JSON.parse(JSON.stringify(pictureSourceWire(indexed!))),
    );
    expect(wire).not.toBeNull();
    expect(pictureAt(wire!.index, frames(1, sixty))).toBe(0n);
  });
});

test.skipIf(!ready)(
  "real FFmpeg 60 fps MKVs with trailing cut packets or dropped frames resolve every frame exactly across sourcePictures, cache, and wire",
  async () => {
    await withTempDir(async (dir) => {
      const sixty = { num: 60, den: 1 };
      const raw60 = join(dir, "raw60.mkv");
      const cut60 = join(dir, "cut60.mkv");
      const drop60 = join(dir, "drop60.mkv");

      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=160x90:r=60"],
        ...["-frames:v", "180", "-c:v", "libx264", "-bf", "2", "-g", "30"],
        ...["-preset", "ultrafast", raw60],
      );
      // Stream-copy with -t leaves a trailing B-frame reorder gap on the final packet.
      await ffmpeg("-i", raw60, "-t", "2.0", "-c", "copy", cut60);

      // Mid-stream dropped frames at slots 25 and 73.
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=160x90:r=60"],
        ...["-frames:v", "120", "-vf", "select='not(eq(n\\,25)+eq(n\\,73))'"],
        ...[
          "-fps_mode",
          "passthrough",
          "-c:v",
          "libx264",
          "-bf",
          "2",
          "-g",
          "30",
        ],
        ...["-preset", "ultrafast", drop60],
      );

      // 1. cut60.mkv: every frame 0..120 resolves 1:1 (no 40 fps 3k+1 -> 3k drops).
      const projectDir = join(dir, "proj");
      await mkdir(projectDir, { recursive: true });
      const cutIndexed = await sourcePictures(cut60, { projectDir });
      expect(cutIndexed).not.toBeNull();
      expect("ticks" in cutIndexed!.index).toBe(true);
      if ("ticks" in cutIndexed!.index) {
        expect(cutIndexed!.index.quantized).toBe(true);
      }

      const cutWire = readPictureSource(
        JSON.parse(JSON.stringify(pictureSourceWire(cutIndexed!))),
      );
      expect(cutWire).not.toBeNull();
      for (let f = 0; f <= 120; f++) {
        expect(
          pictureAt(cutIndexed!.index, frames(f, sixty)),
          `cut60 frame ${f}`,
        ).toBe(BigInt(f));
        expect(
          pictureAt(cutWire!.index, frames(f, sixty)),
          `cut60 wire frame ${f}`,
        ).toBe(BigInt(f));
        const seek = pictureSeek(cutWire!.index, BigInt(f));
        expect(seek).toBeGreaterThanOrEqual(f / 60);
      }

      // Warm disk-cache read in a fresh process preserves quantized: true without re-probing.
      const moduleUrl = import.meta
        .resolve("../src/server/media/pictureIndex.ts");
      const warmJson = await run([
        process.execPath,
        "-e",
        `import { sourcePictures } from ${JSON.stringify(moduleUrl)};
         const [file, projectDir] = process.argv.slice(1);
         const res = await sourcePictures(file, { projectDir, probe() { throw new Error("Unexpected ffprobe"); } });
         console.log(JSON.stringify("ticks" in res.index ? { quantized: res.index.quantized, len: res.index.ticks.length } : null));`,
        "--",
        cut60,
        projectDir,
      ]);
      expect(JSON.parse(warmJson.trim())).toEqual({
        quantized: true,
        len: cutIndexed!.packets.length,
      });

      // 2. drop60.mkv: holds predecessor at dropped slots 25 and 73, exact everywhere else.
      const dropIndexed = await sourcePictures(drop60, { projectDir });
      expect(dropIndexed).not.toBeNull();
      expect("ticks" in dropIndexed!.index).toBe(true);
      if ("ticks" in dropIndexed!.index) {
        expect(dropIndexed!.index.quantized).toBe(true);
      }

      const dropWire = readPictureSource(
        JSON.parse(JSON.stringify(pictureSourceWire(dropIndexed!))),
      );
      expect(dropWire).not.toBeNull();
      let ordinal = 0;
      for (let f = 0; f < 118; f++) {
        const isDropped = f === 25 || f === 73;
        const expected = BigInt(isDropped ? ordinal - 1 : ordinal);
        if (!isDropped) ordinal++;
        expect(
          pictureAt(dropIndexed!.index, frames(f, sixty)),
          `drop60 frame ${f}`,
        ).toBe(expected);
        expect(
          pictureAt(dropWire!.index, frames(f, sixty)),
          `drop60 wire frame ${f}`,
        ).toBe(expected);
      }
    });
  },
  60_000,
);
