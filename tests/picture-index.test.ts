import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  picturesOnGrid,
  sourcePictures,
} from "../src/server/media/pictureIndex";
import type { SourcePictures } from "../src/server/media/pictureIndex";
import { fraction } from "../src/shared/timeline/piece";

const ready = Boolean(Bun.which("ffmpeg") && Bun.which("ffprobe"));

async function run(cmd: string[], env?: Record<string, string>) {
  const child = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    ...(env ? { env } : {}),
  });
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

const probeViaFfprobe = (file: string) => (args: string[]) =>
  run(["ffprobe", "-v", "error", ...args, file]);

async function withTempDir<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "picture-index-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Run `sourcePictures` in a fresh process with no in-memory memo cache. */
async function readInFreshProcess(
  file: string,
  projectDir: string,
  options: { failOnProbe?: boolean; emptyPath?: boolean } = {},
) {
  const moduleUrl = import.meta.resolve("../src/server/media/pictureIndex.ts");
  const probeSnippet = options.failOnProbe
    ? ', probe() { throw new Error("Unexpected ffprobe"); }'
    : "";
  const code = `
    import { sourcePictures } from ${JSON.stringify(moduleUrl)};
    const [file, projectDir] = process.argv.slice(1);
    const result = await sourcePictures(file, { projectDir: projectDir || undefined${probeSnippet} });
    console.log(JSON.stringify(result, (_, v) => typeof v === "bigint" ? v.toString() + "n" : v));
  `;
  const env = options.emptyPath ? { ...process.env, PATH: "" } : undefined;
  const out = await run(
    [process.execPath, "-e", code, "--", file, projectDir],
    env,
  );
  return JSON.parse(out.trim(), (_, value: unknown) =>
    typeof value === "string" && /^-?\d+n$/.test(value)
      ? BigInt(value.slice(0, -1))
      : value,
  ) as SourcePictures | null;
}

test.skipIf(!ready)(
  "MP4/MOV fast path matches ffprobe bit-for-bit across CFR, B-frames, ctts v0/v1, edit lists, VFR, MOV, and multi-track",
  async () => {
    await withTempDir(async (dir) => {
      const fixtures: {
        name: string;
        args: string[];
        expectZeroFfprobe: boolean;
      }[] = [
        {
          name: "cfr-faststart.mp4",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=60"],
            ...["-frames:v", "45", "-c:v", "libx264", "-bf", "0", "-g", "15"],
            ...["-preset", "ultrafast", "-movflags", "+faststart"],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "cfr-moov-eof.mp4",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30000/1001"],
            ...["-frames:v", "45", "-c:v", "libx264", "-bf", "2", "-g", "15"],
            ...["-preset", "ultrafast", "-video_track_timescale", "30000"],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "ctts-v1-neg.mp4",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
            ...["-frames:v", "30", "-c:v", "libx264", "-bf", "2", "-g", "10"],
            ...["-preset", "ultrafast", "-movflags", "+negative_cts_offsets"],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "no-elst-bf2.mp4",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
            ...["-frames:v", "30", "-c:v", "libx264", "-bf", "2", "-g", "10"],
            ...["-preset", "ultrafast", "-use_editlist", "0"],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "elst-offset-exact.mp4",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30000/1001"],
            ...["-frames:v", "30", "-c:v", "libx264", "-bf", "2", "-g", "15"],
            ...["-preset", "ultrafast", "-video_track_timescale", "30000"],
            ...["-movie_timescale", "30000", "-output_ts_offset", "0.3003"],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "audio-first.mp4",
          args: [
            ...["-f", "lavfi", "-i", "anullsrc=r=48000"],
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
            ...["-map", "0:a", "-map", "1:v", "-frames:v", "24", "-shortest"],
            ...[
              "-c:v",
              "libx264",
              "-bf",
              "2",
              "-c:a",
              "aac",
              "-preset",
              "ultrafast",
            ],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "quicktime-bf2.mov",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
            ...["-frames:v", "30", "-c:v", "libx264", "-bf", "2", "-g", "10"],
            ...["-preset", "ultrafast"],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "prores-allkey.mov",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
            ...["-frames:v", "12", "-c:v", "prores_ks", "-profile:v", "0"],
          ],
          expectZeroFfprobe: true,
        },
        {
          name: "vfr-2delta-bf0.mp4",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=60"],
            ...["-frames:v", "30", "-c:v", "libx264", "-bf", "0", "-g", "15"],
            ...["-preset", "ultrafast", "-video_track_timescale", "1000"],
          ],
          expectZeroFfprobe: false,
        },
        {
          name: "vfr-2delta-1000hz.mp4",
          args: [
            ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=60"],
            ...["-frames:v", "30", "-c:v", "libx264", "-bf", "2", "-g", "15"],
            ...["-preset", "ultrafast", "-video_track_timescale", "1000"],
          ],
          expectZeroFfprobe: false,
        },
        {
          name: "vfr.mp4",
          args: [
            ...["-f", "lavfi", "-i", "nullsrc=s=64x16:r=1000"],
            "-vf",
            "setpts='if(lt(N,3),if(eq(N,0),0,if(eq(N,1),40,50)),if(eq(N,3),100,if(eq(N,4),120,200)))'",
            ...["-frames:v", "6", "-c:v", "libx264", "-bf", "0"],
            ...["-bsf:v", "setts=duration=1", "-fps_mode", "vfr"],
            ...["-enc_time_base", "1/1000", "-video_track_timescale", "1000"],
          ],
          expectZeroFfprobe: false,
        },
      ];

      for (const { name, args, expectZeroFfprobe } of fixtures) {
        const file = join(dir, name);
        await ffmpeg(...args, file);

        // Passing `probe` forces the ffprobe reference path; omitting it uses the fast path.
        const fromFfprobe = await sourcePictures(file, {
          probe: probeViaFfprobe(file),
        });
        const fromFastPath = await readInFreshProcess(file, "", {
          emptyPath: expectZeroFfprobe,
        });

        expect(fromFfprobe, `${name} ffprobe result`).not.toBeNull();
        expect(fromFastPath, `${name} fast path parity`).toEqual(fromFfprobe);
      }
    });
  },
  60_000,
);

test.skipIf(!ready)(
  "fragmented MP4 and MKV fall back cleanly to the single-pass ffprobe parser",
  async () => {
    await withTempDir(async (dir) => {
      const fmp4 = join(dir, "fragmented.mp4");
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
        ...["-frames:v", "30", "-c:v", "libx264", "-bf", "2", "-g", "10"],
        ...["-preset", "ultrafast", "-movflags", "frag_keyframe+empty_moov"],
        fmp4,
      );
      const mkv = join(dir, "clip.mkv");
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=60"],
        ...["-frames:v", "45", "-c:v", "libx264", "-bf", "2", "-g", "15"],
        ...["-preset", "ultrafast"],
        mkv,
      );
      const sourceForTrim = join(dir, "trim-src.mp4");
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
        ...["-frames:v", "60", "-c:v", "libx264", "-g", "30", "-bf", "2"],
        ...["-preset", "ultrafast"],
        sourceForTrim,
      );
      // Stream-copy with -ss produces an edit list with preroll packets marked D (discarded).
      const trimmed = join(dir, "trimmed-elst.mp4");
      await ffmpeg(
        ...["-ss", "0.2", "-i", sourceForTrim, "-c", "copy"],
        trimmed,
      );

      for (const file of [fmp4, mkv, trimmed]) {
        const direct = await readInFreshProcess(file, "");
        const viaProbe = await sourcePictures(file, {
          probe: probeViaFfprobe(file),
        });
        expect(direct).not.toBeNull();
        expect(direct).toEqual(viaProbe);
      }
    });
  },
  30_000,
);

test.skipIf(!ready)(
  "compact v2 cache round-trips exactly, reads legacy v1 caches, rejects negative proxy starts, and rebuilds corrupt caches",
  async () => {
    await withTempDir(async (dir) => {
      const cfr = join(dir, "cfr.mp4");
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=60"],
        ...["-frames:v", "60", "-c:v", "libx264", "-bf", "2", "-g", "20"],
        ...["-preset", "ultrafast"],
        cfr,
      );
      const vfr = join(dir, "vfr.mp4");
      await ffmpeg(
        ...["-f", "lavfi", "-i", "nullsrc=s=64x16:r=1000"],
        "-vf",
        "setpts='if(lt(N,3),if(eq(N,0),0,if(eq(N,1),40,50)),if(eq(N,3),100,if(eq(N,4),120,200)))'",
        ...["-frames:v", "6", "-c:v", "libx264", "-bf", "0"],
        ...["-bsf:v", "setts=duration=1", "-fps_mode", "vfr"],
        ...["-enc_time_base", "1/1000", "-video_track_timescale", "1000"],
        vfr,
      );
      const allKey = join(dir, "allkey.mov");
      await ffmpeg(
        ...["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30"],
        ...["-frames:v", "10", "-c:v", "prores_ks", "-profile:v", "0"],
        allKey,
      );

      for (const [label, file] of [
        ["cfr", cfr],
        ["vfr", vfr],
        ["allKey", allKey],
      ] as const) {
        const projectDir = join(dir, `proj-${label}`);
        await mkdir(projectDir, { recursive: true });
        const cold = await sourcePictures(file, { projectDir });
        expect(cold, label).not.toBeNull();

        const [artifact] = await Array.fromAsync(
          new Bun.Glob(".cutroom/cache/*/picture-index.json").scan({
            cwd: projectDir,
            absolute: true,
            dot: true,
          }),
        );
        expect(artifact, `${label} cache artifact`).toBeDefined();

        const rawJson = JSON.parse(await readFile(artifact!, "utf8")) as Record<
          string,
          unknown
        >;
        expect(rawJson.v).toBe(2);
        if (label === "cfr") expect(rawJson.pd).toEqual({ r: [59, 256] });
        if (label === "allKey") expect(rawJson.keys).toBe("all");

        // Warm disk-cache read in a fresh process must not invoke probe and must match cold.
        const warm = await readInFreshProcess(file, projectDir, {
          failOnProbe: true,
        });
        expect(warm, `${label} v2 round-trip`).toEqual(cold);

        // Negative proxy.start invalidates v2 cache; non-negative proxy.start stays valid.
        await writeFile(
          artifact!,
          JSON.stringify({ ...rawJson, proxy: { start: -0.021 } }),
        );
        await expect(
          readInFreshProcess(file, projectDir, { failOnProbe: true }),
        ).rejects.toThrow("Unexpected ffprobe");
        await writeFile(
          artifact!,
          JSON.stringify({ ...rawJson, proxy: { start: 0 } }),
        );
        expect(
          await readInFreshProcess(file, projectDir, { failOnProbe: true }),
        ).toEqual(cold);

        // Legacy v1 cache written in the pre-v2 format must still load without rescanning.
        const legacyV1 = JSON.stringify(
          {
            index: cold!.index,
            packets: cold!.packets,
            keys: cold!.keys,
            tick: cold!.tick,
            rate: cold!.rate,
            stream: cold!.stream,
            ...(cold!.end ? { end: cold!.end } : {}),
          },
          (_, value: unknown) =>
            typeof value === "bigint" ? value.toString() : value,
        );
        await writeFile(artifact!, legacyV1);
        const fromV1 = await readInFreshProcess(file, projectDir, {
          failOnProbe: true,
        });
        expect(fromV1, `${label} legacy v1 read`).toEqual(cold);

        // Corrupt cache triggers a clean rebuild instead of failing.
        await writeFile(artifact!, '{"v":2,"n":10,"pd":{"r":[3,1]}}');
        const rebuilt = await readInFreshProcess(file, projectDir);
        expect(rebuilt, `${label} corrupt cache rebuild`).toEqual(cold);
      }
    });
  },
  60_000,
);

test("picturesOnGrid handles safe-integer fast path, millisecond rounding, and huge BigInt timestamps", () => {
  const msTick = fraction(1n, 1000n);
  const fps60 = { num: 60, den: 1 };
  const obsPackets = Array.from({ length: 120 }, (_, i) => ({
    pts: BigInt(Math.round((i * 1000) / 60)),
    key: i === 0,
  }));
  expect(picturesOnGrid(obsPackets, msTick, fps60)).toBe(true);

  const offGrid = obsPackets.map((p, i) =>
    i === 50 ? { ...p, pts: p.pts + 2n } : p,
  );
  expect(picturesOnGrid(offGrid, msTick, fps60)).toBe(false);

  const hugeBase = BigInt(Number.MAX_SAFE_INTEGER) * 10n;
  const hugePackets = Array.from({ length: 10 }, (_, i) => ({
    pts: hugeBase + BigInt(i) * 256n,
    key: i === 0,
  }));
  expect(picturesOnGrid(hugePackets, fraction(1n, 15360n), fps60)).toBe(true);
});

function mp4Box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const payloadBytes = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(8 + payloadBytes);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let offset = 8;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function u32Bytes(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i]!);
  return out;
}

test("malformed tiny MP4 falls back without expanding 10M claimed samples", async () => {
  await withTempDir(async (dir) => {
    const claimedSamples = 10_000_000;
    const ftyp = mp4Box("ftyp", u32Bytes(0x69736f6d, 0, 0x69736f6d));
    const mdat = mp4Box("mdat", new Uint8Array(64));
    const mvhd = mp4Box("mvhd", u32Bytes(0, 0, 0, 1000, 1000));
    const mdhd = mp4Box("mdhd", u32Bytes(0, 0, 0, 30, claimedSamples));
    const hdlr = mp4Box("hdlr", u32Bytes(0, 0, 0x76696465));
    const stsd = mp4Box("stsd", u32Bytes(0, 1));
    const stts = mp4Box("stts", u32Bytes(0, 1, claimedSamples, 1));
    const stszFixed = mp4Box("stsz", u32Bytes(0, 1, claimedSamples));
    const stsc = mp4Box("stsc", u32Bytes(0, 1, 1, claimedSamples, 1));
    const stco = mp4Box("stco", u32Bytes(0, 1, 32));
    const buildFile = (stszBox: Uint8Array) => {
      const stbl = mp4Box("stbl", stsd, stts, stszBox, stsc, stco);
      const minf = mp4Box("minf", stbl);
      const mdia = mp4Box("mdia", mdhd, hdlr, minf);
      const trak = mp4Box("trak", mdia);
      const moov = mp4Box("moov", mvhd, trak);
      const total = new Uint8Array(
        ftyp.byteLength + mdat.byteLength + moov.byteLength,
      );
      total.set(ftyp, 0);
      total.set(mdat, ftyp.byteLength);
      total.set(moov, ftyp.byteLength + mdat.byteLength);
      return total;
    };

    for (const [name, stszBox] of [
      ["bogus-fixed.mp4", stszFixed],
      ["bogus-truncated.mp4", mp4Box("stsz", u32Bytes(0, 0, claimedSamples))],
    ] as const) {
      const file = join(dir, name);
      const bytes = buildFile(stszBox);
      await writeFile(file, bytes);
      // Passing a custom probe would bypass the MP4 parser and its bounds check.
      const result = await readInFreshProcess(file, "");
      expect(
        result?.packets.length ?? 0,
        `${name} must not yield more packets than bytes in the file`,
      ).toBeLessThanOrEqual(bytes.byteLength);
    }
  });
});

test("a reader that gives up leaves the others waiting on the same file their pictures", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "shared.mkv");
    await writeFile(file, "not-an-mp4");
    const probing = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const probe = async (args: string[], signal?: AbortSignal) => {
      probing.resolve();
      await held.promise;
      signal?.throwIfAborted();
      return args.includes("packet=pts,duration,flags")
        ? "packet|pts=0|duration=40|flags=K_"
        : [
            "stream|index=0|codec_type=video|time_base=1/1000|avg_frame_rate=25/1|r_frame_rate=25/1",
            "format|start_time=0",
          ].join("\n");
    };
    const first = new AbortController();
    const third = new AbortController();
    const readers = [
      sourcePictures(file, { probe, signal: first.signal }),
      sourcePictures(file, { probe }),
      sourcePictures(file, { probe, signal: third.signal }),
    ];
    const settled = Promise.allSettled(readers);
    await probing.promise;
    first.abort();
    third.abort();
    const stopped = await Promise.race([
      Promise.allSettled([readers[0], readers[2]]),
      Bun.sleep(1000).then(() => "still waiting"),
    ]);
    held.resolve();
    expect(stopped).toMatchObject([
      { status: "rejected" },
      { status: "rejected" },
    ]);
    expect((await settled)[1]).toMatchObject({
      status: "fulfilled",
      value: { packets: [{ pts: 0n }] },
    });
  });
});

test("ffprobe packet parser does not corrupt repeated long durations after a short duration", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "long-dur.mkv");
    await writeFile(file, "not-an-mp4");
    const result = await sourcePictures(file, {
      probe: async (args) => {
        if (args.includes("packet=pts,duration,flags")) {
          return [
            "packet|pts=0|duration=1000000000000000|flags=K_",
            "packet|pts=1000000000000000|duration=40|flags=__",
            "packet|pts=1000000000000040|duration=1000000000000000|flags=__",
          ].join("\n");
        }
        return [
          "stream|index=0|codec_type=video|time_base=1/1000|avg_frame_rate=30/1|r_frame_rate=30/1",
          "format|start_time=0",
        ].join("\n");
      },
    });
    expect(result).not.toBeNull();
    expect(result!.packets.map((p) => p.duration)).toEqual([
      1_000_000_000_000_000n,
      40n,
      1_000_000_000_000_000n,
    ]);
  });
});
