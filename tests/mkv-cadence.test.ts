import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pictureSourceWire,
  sourcePictures,
} from "../src/server/media/pictureIndex";
import {
  fraction,
  frames,
  isQuantizedStep,
  micros,
  pictureAt,
  secondsOf,
} from "../src/shared/timeline/piece";
import type { ExactTime, PictureIndex } from "../src/shared/timeline/piece";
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

const sixty = { num: 60, den: 1 };
const msTick = fraction(1n, 1000n);
const stepOf = (rate: Fps) =>
  fraction(BigInt(rate.den) * 1000n, BigInt(rate.num));
const rates = [
  sixty,
  { num: 30, den: 1 },
  { num: 24, den: 1 },
  { num: 60000, den: 1001 },
  { num: 30000, den: 1001 },
  { num: 24000, den: 1001 },
];

function expectPicture(index: PictureIndex, time: ExactTime, ordinal: number) {
  const label = `${time.n}/${time.d}`;
  expect(pictureAt(index, time), label).toBe(BigInt(ordinal));
  expect(
    timePicture(index, secondsOf(time) + MEDIA_ELEMENT_LEAD_SECONDS),
    label,
  ).toBe(BigInt(ordinal));
}

function expectEdge(index: PictureIndex, edge: number, ordinal: number) {
  for (const us of [edge - 1, edge, edge + 1]) {
    const expected = BigInt(us < edge ? ordinal - 1 : ordinal);
    expect(pictureAt(index, micros(us))).toBe(expected);
    expect(pictureAt(index, us / 1e6)).toBe(expected);
    expect(timePicture(index, (us + 10) / 1e6)).toBe(expected);
    expect(timePicture(index, us / 1e6 + MEDIA_ELEMENT_LEAD_SECONDS)).toBe(
      expected,
    );
  }
}

async function indexes(
  file: string,
  projectDir: string,
  probe?: NonNullable<Parameters<typeof sourcePictures>[1]>["probe"],
) {
  const source = await sourcePictures(file, { projectDir, probe });
  if (!source) throw new Error(`Could not index ${file}`);
  const dto = pictureSourceWire(source);
  const wire = readPictureSource(JSON.parse(JSON.stringify(dto)));
  if (!wire) throw new Error(`Could not decode ${file}`);
  const moduleUrl = import.meta.resolve("../src/server/media/pictureIndex.ts");
  const warm = await run([
    process.execPath,
    "-e",
    `import {sourcePictures, pictureSourceWire} from ${JSON.stringify(moduleUrl)};
     const [path, projectDir] = process.argv.slice(1);
     const source = await sourcePictures(path, {projectDir, probe() { throw new Error("Unexpected ffprobe"); }});
     console.log(JSON.stringify(pictureSourceWire(source)));`,
    "--",
    file,
    projectDir,
  ]);
  expect(JSON.parse(warm)).toEqual(dto);
  return [source.index, wire.index];
}

test("isQuantizedStep distinguishes fractional sub-frame clocks from exact timescales", () => {
  for (const rate of [...rates, { num: 19001, den: 317 }])
    expect(isQuantizedStep(stepOf(rate))).toBe(true);
  for (const step of [40n, 20n, 1n, 1001n, 256n])
    expect(isQuantizedStep(fraction(step))).toBe(false);
  expect(isQuantizedStep(fraction(5n, 3n))).toBe(false);
});

test("quantized 1 ms ticks resolve every non-dropped frame across 60, 30, 24, 59.94, 29.97, and 23.976 fps", () => {
  for (const rate of rates) {
    const dropped = new Set([17, 53]);
    const ticks: number[] = [];
    for (let slot = 0; slot < 120; slot++) {
      if (dropped.has(slot)) continue;
      ticks.push(Math.round((slot * rate.den * 1000) / rate.num));
    }

    const index: PictureIndex = {
      tick: msTick,
      offset: micros(0),
      ticks,
      mkvStep: stepOf(rate),
    };

    let expectedOrdinal = 0;
    for (let slot = 0; slot < 120; slot++) {
      if (!dropped.has(slot)) expectedOrdinal++;
      expectPicture(index, frames(slot, rate), expectedOrdinal - 1);
    }

    for (let ordinal = 0; ordinal < ticks.length; ordinal++) {
      expect(presentedPicture(index, ticks[ordinal]! * 1000)).toBe(
        BigInt(ordinal),
      );
    }
  }
});

test("a late NTSC half-tick still resolves with FFprobe's approximate rate", () => {
  const index = {
    tick: msTick,
    offset: micros(-5_000),
    ticks: [5, 1_500_988, 1_501_005, 1_501_021],
    mkvStep: stepOf({ num: 19001, den: 317 }),
  };
  expectPicture(index, micros(1_500_999_400), 1);
  expectPicture(index, frames(89_970, { num: 60000, den: 1001 }), 2);
});

test("the 10 µs lead reaches a shifted MKV boundary at the same time for preview and export", () => {
  const index = {
    tick: msTick,
    offset: micros(0),
    ticks: [100, 117, 133, 150, 190, 206],
    mkvStep: stepOf(sixty),
  };
  expectEdge(index, 189_990, 4);
});

test("a MOV trim reaches the native picture boundary even when the tick count rounds down", () => {
  const ticks = [601, 634, 690, 701];
  for (const offset of [0, 100_000]) {
    const index = { tick: msTick, offset: micros(offset), ticks };
    expectEdge(index, 689_990 + offset, 2);
  }
});

test("genuine VFR and constant integer-tick streams keep their timestamps even with a fractional nominal rate", async () => {
  const base = { tick: msTick, offset: micros(0), mkvStep: stepOf(sixty) };
  const integer = {
    ...base,
    ticks: Array.from({ length: 60 }, (_, i) => 16 * i),
  };
  for (let i = 1; i < integer.ticks.length; i++)
    expectPicture(integer, micros(i * 16000 - 400), i - 1);
  const mixed = { ...base, ticks: [0, 17, 33, 50, 100, 150, 200] };
  expectPicture(mixed, micros(16_600), 0);
  expectPicture(mixed, frames(1, sixty), 1);
  expectPicture(mixed, micros(99_600), 3);
  expectPicture({ ...base, ticks: [0, 40, 67] }, micros(66_800), 1);
  const drop = { ...base, ticks: [0, 17, 33, 67, 83, 100, 117] };
  expectPicture(drop, frames(3, sixty), 2);
  expectPicture(drop, frames(4, sixty), 3);

  await withTempDir(async (dir) => {
    const file = join(dir, "vfr60.mkv");
    await writeFile(file, "stub");
    const sources = await indexes(file, dir, async (args) =>
      args.includes("packet=pts,duration,flags")
        ? [0, 40, 50, 100, 120, 200]
            .map((pts) => `packet|pts=${pts}|flags=K_`)
            .join("\n")
        : "stream|index=0|codec_type=video|time_base=1/1000|start_pts=0|avg_frame_rate=25/1|r_frame_rate=60/1\nformat|format_name=matroska,webm|start_time=0",
    );
    for (const index of sources) {
      expect("ticks" in index).toBe(true);
      expectPicture(index, micros(39_600), 0);
      expectPicture(index, micros(39_989), 0);
      expectPicture(index, micros(39_990), 1);
      expectPicture(index, micros(49_600), 1);
      expectPicture(index, micros(99_600), 2);
    }
  });
});

test("exact-timescale 30 fps stream on a 60 fps timeline never jumps early to frame 1", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "exact30.mp4");
    await writeFile(file, "stub");
    const sources = await indexes(file, dir, async (args) =>
      args.includes("packet=pts,duration,flags")
        ? [0, 1, 3, 4]
            .map((pts) => `packet|pts=${pts}|duration=1|flags=K_`)
            .join("\n")
        : "stream|index=0|codec_type=video|time_base=1/30|start_pts=0|avg_frame_rate=30/1|r_frame_rate=30/1\nformat|format_name=mov,mp4,m4a,3gp,3g2,mj2|start_time=0",
    );
    for (const index of sources) {
      expect("ticks" in index).toBe(true);
      [0, 0, 1, 1, 1, 1, 2].forEach((ordinal, i) =>
        expectPicture(index, frames(i, sixty), ordinal),
      );
    }
  });
});

test.skipIf(!ready)(
  "a dropped NTSC picture keeps trim and export together on a half-millisecond boundary",
  async () => {
    await withTempDir(async (dir) => {
      const raw = join(dir, "drop.mkv");
      const shifted = join(dir, "shifted.mkv");
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30000/1001:d=1"],
        ...["-vf", "select='not(eq(n,3))'", "-fps_mode", "passthrough"],
        ...["-c:v", "libx264", "-threads", "1", raw],
      );
      await ffmpeg(
        "-i",
        raw,
        "-c",
        "copy",
        "-output_ts_offset",
        "0.100",
        shifted,
      );
      for (const [file, edge] of [
        [raw, 500_490],
        [shifted, 600_490],
      ] as const) {
        for (const index of await indexes(file, dir))
          expectEdge(index, edge, 14);
      }
    });
  },
);

test.skipIf(!ready)(
  "moving a later MOV timestamp does not change the first trimmed picture",
  async () => {
    await withTempDir(async (dir) => {
      for (const delay of [0, 23]) {
        const file = join(dir, `delay${delay}.mov`);
        await ffmpeg(
          ...["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30000/1001:d=1"],
          "-vf",
          `settb=1/1000,setpts=PTS+${delay}*eq(N\\,10)`,
          ...["-fps_mode", "passthrough", "-enc_time_base", "1/1000"],
          ...["-c:v", "libx264", "-bf", "0", "-threads", "1"],
          ...[
            "-video_track_timescale",
            "1000",
            "-bsf:v",
            "setts=duration=if(eq(N\\,29)\\,667\\,DURATION)",
            file,
          ],
        );
        for (const index of await indexes(file, dir)) {
          expectPicture(index, micros(66_734), 1);
          expectPicture(index, micros(356_989), delay ? 9 : 10);
          expectPicture(index, micros(356_990), 10);
        }
      }
    });
  },
);

test.skipIf(!ready)(
  "a shifted 60 fps MKV holds the previous picture until each off-grid timestamp",
  async () => {
    await withTempDir(async (dir) => {
      for (const [n, boundary] of [
        [1, 40_000],
        [4, 90_000],
      ] as const) {
        const file = join(dir, `gap${n}.mkv`);
        await ffmpeg(
          ...["-f", "lavfi", "-i", "testsrc2=s=64x36:r=60:d=0.4"],
          "-vf",
          `settb=1/1000,setpts=PTS+23*gte(N\\,${n})`,
          ...["-fps_mode", "vfr", "-enc_time_base", "1/1000"],
          ...["-c:v", "libx264", "-g", "1", "-threads", "1", file],
        );
        for (const index of await indexes(file, dir)) {
          if (n === 4) expectPicture(index, frames(1, sixty), 1);
          expectPicture(index, micros(boundary - 400), n - 1);
          expectPicture(index, micros(boundary - 11), n - 1);
          expectPicture(index, micros(boundary - 10), n);
          expectPicture(index, micros(boundary + 15_600), n);
        }
      }
    });
  },
);

test.skipIf(!ready)(
  "real FFmpeg 60 fps MKVs with trailing cut packets or dropped frames resolve every frame exactly across sourcePictures, cache, and wire",
  async () => {
    await withTempDir(async (dir) => {
      const raw = join(dir, "raw.mkv");
      const cut = join(dir, "cut.mkv");
      const encode = [
        "-c:v",
        "libx264",
        "-bf",
        "2",
        "-g",
        "30",
        "-preset",
        "ultrafast",
        "-threads",
        "1",
      ];
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=160x90:r=60"],
        "-frames:v",
        "180",
        ...encode,
        raw,
      );
      await ffmpeg("-i", raw, "-t", "2.0", "-c", "copy", cut);
      for (const index of await indexes(cut, dir)) {
        expect("ticks" in index).toBe(true);
        expect(timePicture(index, 19 / 60)).toBe(19n);
        for (let f = 0; f <= 120; f++) {
          expectPicture(index, frames(f, sixty), f);
          expect(pictureSeek(index, BigInt(f))).toBeGreaterThanOrEqual(f / 60);
        }
      }

      for (const rate of [sixty, { num: 60000, den: 1001 }]) {
        const file = join(dir, `drop${rate.num}.mkv`);
        await ffmpeg(
          ...[
            "-f",
            "lavfi",
            "-i",
            `testsrc2=s=64x36:r=${rate.num}/${rate.den}`,
          ],
          ...["-frames:v", "120", "-vf", "select='not(eq(n,25)+eq(n,73))'"],
          "-fps_mode",
          "passthrough",
          ...encode,
          file,
        );
        for (const index of await indexes(file, dir)) {
          expect("ticks" in index).toBe(true);
          for (let f = 0; f < 122; f++)
            expectPicture(
              index,
              frames(f, rate),
              f - Number(f >= 25) - Number(f >= 73),
            );
        }
      }
    });
  },
  60_000,
);
