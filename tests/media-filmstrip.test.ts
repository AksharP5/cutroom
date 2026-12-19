import { expect, test } from "bun:test";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  parseFramecrcKeyframes,
  planFilmstripSheet,
  readMp4Keyframes,
} from "../src/server/media/filmstrip";
import { createMediaService } from "../src/server/media/service";
import { projectFixture } from "./project-fixture";

async function ffmpeg(args: string[]) {
  const child = Bun.spawn(
    ["ffmpeg", "-nostdin", "-v", "error", "-y", ...args],
    {
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const errors = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(errors);
}

async function spriteDims(path: string) {
  const child = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      path,
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const out = (await new Response(child.stdout).text()).trim();
  expect(await child.exited).toBe(0);
  return out;
}

async function rgbAt(path: string, x: number, y: number) {
  const child = Bun.spawn(
    [
      "ffmpeg",
      "-nostdin",
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      `crop=2:2:${x}:${y},format=rgb24`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const pixels = new Uint8Array(await new Response(child.stdout).arrayBuffer());
  expect(await child.exited).toBe(0);
  return [pixels[0]!, pixels[1]!, pixels[2]!] as const;
}

test("planFilmstripSheet chooses keyframe mode for dense GOPs and builds compact GOP-tail drops for long or mixed GOPs", () => {
  expect(
    planFilmstripSheet(
      { kind: "all-intra", firstKey: 0, lastKey: 99.98, maxDelta: 1 / 60 },
      {
        from: 0,
        span: 100,
        interval: 2,
        fps: 60,
        count: 50,
        duration: 100,
      },
    ),
  ).toEqual({ mode: "keyframes" });

  // An all-intra VFR stream with a 2.7s gap must use predecessor sampling (noref / round=up),
  // never round=near which would pull a future frame into the 2s tile.
  expect(
    planFilmstripSheet(
      { kind: "all-intra", firstKey: 0, lastKey: 10, maxDelta: 2.7 },
      {
        from: 0,
        span: 10,
        interval: 2,
        fps: 30,
        count: 5,
        duration: 10,
      },
    ),
  ).toEqual({ mode: "noref" });

  // An all-intra stream whose samples stop early relative to the sheet also falls back to noref.
  expect(
    planFilmstripSheet(
      { kind: "all-intra", firstKey: 0, lastKey: 5, maxDelta: 1 / 30 },
      {
        from: 0,
        span: 10,
        interval: 2,
        fps: 30,
        count: 5,
        duration: 10,
      },
    ),
  ).toEqual({ mode: "noref" });

  // 2.002s NTSC keyframes stay in keyframe-only mode.
  const ntsc = Array.from({ length: 10 }, (_, i) => (i * 60 * 1001) / 30000);
  expect(
    planFilmstripSheet(ntsc, {
      from: 0,
      span: 20.02,
      interval: 2,
      fps: 30000 / 1001,
      count: 11,
      duration: 20.02,
    }),
  ).toEqual({ mode: "keyframes" });

  // 4.17s GOP (-g 250 at 60fps) switches to noref with GOP-tail packet dropping.
  const g250 = Array.from({ length: 30 }, (_, i) => (i * 250) / 60);
  const longPlan = planFilmstripSheet(g250, {
    from: 0,
    span: 100,
    interval: 2,
    fps: 60,
    count: 50,
    duration: 120,
  });
  expect(longPlan.mode).toBe("noref");
  expect(longPlan.mode === "noref" && longPlan.dropExpr).toBeTruthy();

  // Mixed GOP (2s GOPs with one 4s gap) merges consecutive keyframe-only stretches into minimal terms.
  const mixed = [
    0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 22, 24, 26, 28, 30, 32, 34, 36, 38,
  ];
  const mixedPlan = planFilmstripSheet(mixed, {
    from: 0,
    span: 40,
    interval: 2,
    fps: 30,
    count: 20,
    duration: 40,
  });
  expect(mixedPlan.mode).toBe("noref");
  if (mixedPlan.mode === "noref") {
    expect(mixedPlan.dropExpr).toBeDefined();
    // [0..18] merges into one window, [18..22] trims tail past 20+margin, [22..40] merges into one window.
    expect(mixedPlan.dropExpr!.split("+").length).toBeLessThanOrEqual(3);
  }
});

test("parseFramecrcKeyframes extracts sorted keyframe seconds from framecrc output", () => {
  const sample = [
    "#tb 0: 1/15360",
    "#media_type 0: video",
    "0,          0,          0,      256,    31384, 0x23425502",
    "0,      64000,      64000,      256,    30000, 0x11111111",
    "0,      30720,      30720,      256,    29000, 0x22222222",
  ].join("\n");
  expect(parseFramecrcKeyframes(sample)).toEqual([0, 2, 64000 / 15360]);
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "single-pass filmstrips use one FFmpeg call per sheet on 2s and 4.17s GOP MP4s and produce accurate tiles",
  async () => {
    const f = await projectFixture();
    const log = join(f.directory, "ffmpeg.jsonl");
    const spy = join(f.directory, "ffmpeg-spy");
    const proxy = join(f.directory, "worker-proxy.ts");
    await writeFile(
      spy,
      `#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { getPriority } from "node:os";
const args = process.argv.slice(2);
const child = Bun.spawn([${JSON.stringify(Bun.which("ffmpeg"))}, ...args], {
  stdin: "ignore",
  stdout: "inherit",
  stderr: "inherit",
});
const code = await child.exited;
await appendFile(${JSON.stringify(log)}, JSON.stringify({ code, args, priority: getPriority() }) + "\\n");
process.exitCode = code;
`,
    );
    await chmod(spy, 0o755);
    await writeFile(
      proxy,
      `const task = await Bun.stdin.json();
const child = Bun.spawn([process.execPath, ${JSON.stringify(new URL("../src/server/media/worker.ts", import.meta.url).pathname)}], {
  stdin: "pipe",
  stdout: "inherit",
  stderr: "inherit",
});
child.stdin.write(JSON.stringify({ ...task, ffmpeg: ${JSON.stringify(spy)} }));
child.stdin.end();
process.exitCode = await child.exited;
`,
    );
    const media = createMediaService({ workerUrl: new URL(`file://${proxy}`) });
    try {
      const project = await f.store.create({ name: "Single pass" });

      // 1. 2s GOP MP4 (10s = 5 tiles, 1 sheet)
      const g60 = join(project.path, "g60.mp4");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=320x180:rate=30:duration=10",
        "-vf",
        "drawbox=c=blue:t=fill:enable='between(t,3.5,4.5)'",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-g",
        "60",
        "-keyint_min",
        "60",
        "-sc_threshold",
        "0",
        "-threads",
        "1",
        g60,
      ]);
      const keys60 = await readMp4Keyframes(g60);
      expect(Array.isArray(keys60) && keys60.length).toBe(5);

      await writeFile(log, "");
      let res = await media.request(project, "g60.mp4", "filmstrip");
      while (!res.artifact) {
        if (res.state.status === "failed") throw new Error(res.state.error);
        await Bun.sleep(10);
        res = await media.request(project, "g60.mp4", "filmstrip");
      }
      const calls60 = z
        .array(
          z.object({
            code: z.number(),
            args: z.array(z.string()),
            priority: z.number(),
          }),
        )
        .parse(
          (await readFile(log, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        );
      const ok60 = calls60.filter((call) => call.code === 0);
      expect(ok60).toHaveLength(1);
      // Strips run below the editor and the preview.
      for (const call of calls60) expect(call.priority).toBe(19);
      expect(calls60.length).toBeLessThanOrEqual(2);
      const sprite60 = (await media.sprite(project, res.key, 0))!;
      expect(await spriteDims(sprite60)).toBe("800,90");
      const [r60, , b60] = await rgbAt(sprite60, 2 * 160 + 20, 45);
      expect(b60).toBeGreaterThan(230);
      expect(r60).toBeLessThan(20);

      // 2. 4.17s GOP MP4 (25s = 13 tiles, partial 10x2 sheet)
      const g250 = join(project.path, "g250.mp4");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=320x180:rate=60:duration=25",
        "-vf",
        "drawbox=c=blue:t=fill:enable='between(t,1.5,2.5)+between(t,23.5,25)'",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-g",
        "250",
        "-keyint_min",
        "250",
        "-sc_threshold",
        "0",
        "-threads",
        "1",
        g250,
      ]);

      await writeFile(log, "");
      res = await media.request(project, "g250.mp4", "filmstrip");
      while (!res.artifact) {
        if (res.state.status === "failed") throw new Error(res.state.error);
        await Bun.sleep(10);
        res = await media.request(project, "g250.mp4", "filmstrip");
      }
      const calls250 = z
        .array(z.object({ code: z.number(), args: z.array(z.string()) }))
        .parse(
          (await readFile(log, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        );
      const ok250 = calls250.filter((call) => call.code === 0);
      expect(ok250).toHaveLength(1);
      expect(calls250.length).toBeLessThanOrEqual(2);
      expect(ok250[0]!.args.includes("noref")).toBe(true);
      expect(res.metadata?.count).toBe(13);
      const sprite250 = (await media.sprite(project, res.key, 0))!;
      expect(await spriteDims(sprite250)).toBe("1600,180");
      // Tile 1 (t=2s, mid-GOP) and tile 12 (t=24s, partial second row) must both be blue.
      for (const [x, y] of [
        [160 + 20, 45],
        [2 * 160 + 20, 90 + 45],
      ] as const) {
        const [r, , b] = await rgbAt(sprite250, x, y);
        expect(b).toBeGreaterThan(230);
        expect(r).toBeLessThan(20);
      }
    } finally {
      await media.dispose();
      await f.close();
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "single-pass filmstrips handle short clips, rotated video, and long-GOP Matroska fallback",
  async () => {
    const f = await projectFixture();
    const media = createMediaService();
    try {
      const project = await f.store.create({ name: "Filmstrip variants" });

      // Short 5s clip -> 3 tiles (480x90)
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=320x180:rate=30:duration=5",
        "-vf",
        "drawbox=c=blue:t=fill:enable='between(t,1.5,2.5)'",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-g",
        "30",
        "-threads",
        "1",
        join(project.path, "short.mp4"),
      ]);

      // Rotated 90deg clip (stored 320x180, display 180x320 -> portrait tiles 50x90)
      await ffmpeg([
        "-display_rotation:v:0",
        "90",
        "-f",
        "lavfi",
        "-i",
        "color=blue:size=320x180:rate=30:duration=6",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-g",
        "120",
        "-keyint_min",
        "120",
        "-sc_threshold",
        "0",
        "-threads",
        "1",
        join(project.path, "rotated.mp4"),
      ]);

      // Long-GOP Matroska (non-MP4 fallback: early-abort keyframe pass -> framecrc -> noref drop)
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=320x180:rate=30:duration=16",
        "-vf",
        "drawbox=c=blue:t=fill:enable='between(t,1.5,2.5)+between(t,9.5,10.5)'",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-g",
        "120",
        "-keyint_min",
        "120",
        "-sc_threshold",
        "0",
        "-threads",
        "1",
        join(project.path, "longgop.mkv"),
      ]);

      const waitStrip = async (name: string) => {
        let res = await media.request(project, name, "filmstrip");
        while (!res.artifact) {
          if (res.state.status === "failed")
            throw new Error(`${name}: ${res.state.error}`);
          await Bun.sleep(10);
          res = await media.request(project, name, "filmstrip");
        }
        return res;
      };

      const shortRes = await waitStrip("short.mp4");
      expect(shortRes.metadata?.count).toBe(3);
      const shortSprite = (await media.sprite(project, shortRes.key, 0))!;
      expect(await spriteDims(shortSprite)).toBe("480,90");
      expect((await rgbAt(shortSprite, 160 + 20, 45))[2]).toBeGreaterThan(230);

      const rotRes = await waitStrip("rotated.mp4");
      expect(rotRes.metadata?.count).toBe(3);
      expect(rotRes.metadata?.tileWidth).toBe(50);
      const rotSprite = (await media.sprite(project, rotRes.key, 0))!;
      expect(await spriteDims(rotSprite)).toBe("150,90");
      expect((await rgbAt(rotSprite, 20, 45))[2]).toBeGreaterThan(230);

      const mkvRes = await waitStrip("longgop.mkv");
      expect(mkvRes.metadata?.count).toBe(8);
      const mkvSprite = (await media.sprite(project, mkvRes.key, 0))!;
      expect(await spriteDims(mkvSprite)).toBe("1280,90");
      for (const tile of [1, 5]) {
        const [r, , b] = await rgbAt(mkvSprite, tile * 160 + 20, 45);
        expect(b).toBeGreaterThan(230);
        expect(r).toBeLessThan(20);
      }

      // All-intra VFR MP4 (no stss box): red through ~0.267s, then a ~2.633s gap until blue at 2.900s..5s.
      // Because blue lands at 2.900s (< 3.0s), round=near would pull blue into the 2.0s tile;
      // round=up must keep tile 1 (2.0s) red via predecessor sampling.
      const vfrAllIntra = join(project.path, "vfr-all-intra.mp4");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=320x180:rate=30:duration=0.25",
        "-f",
        "lavfi",
        "-i",
        "color=blue:size=320x180:rate=30:duration=2.1",
        "-filter_complex",
        "[0:v]setpts=PTS[a];[1:v]setpts=PTS+2.63334/TB[b];[a][b]concat=n=2:v=1:a=0[v]",
        "-map",
        "[v]",
        "-fps_mode",
        "vfr",
        "-c:v",
        "mjpeg",
        "-q:v",
        "5",
        "-video_track_timescale",
        "1000",
        vfrAllIntra,
      ]);
      const vfrKeys = await readMp4Keyframes(vfrAllIntra);
      expect(
        vfrKeys !== null &&
          "kind" in vfrKeys &&
          vfrKeys.maxDelta >= 2.6 &&
          vfrKeys.maxDelta <= 2.75,
      ).toBe(true);
      const vfrRes = await waitStrip("vfr-all-intra.mp4");
      const vfrSprite = (await media.sprite(project, vfrRes.key, 0))!;
      const [vr, , vb] = await rgbAt(vfrSprite, 160 + 20, 45);
      expect(vr).toBeGreaterThan(220);
      expect(vb).toBeLessThan(30);
    } finally {
      await media.dispose();
      await f.close();
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "single-pass filmstrips fall back cleanly when FFmpeg rejects input -bsf:v before -i",
  async () => {
    const f = await projectFixture();
    const log = join(f.directory, "ffmpeg-legacy.jsonl");
    const spy = join(f.directory, "ffmpeg-legacy-spy");
    const proxy = join(f.directory, "worker-legacy-proxy.ts");
    await writeFile(
      spy,
      `#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
const args = process.argv.slice(2);
const inputIndex = args.indexOf("-i");
const bsfIndex = args.indexOf("-bsf:v");
await appendFile(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (bsfIndex !== -1 && inputIndex !== -1 && bsfIndex < inputIndex) {
  console.error(
    \`Option bsf:v (A comma-separated list of bitstream filters) cannot be applied to input url \${args[inputIndex + 1]} -- you are trying to apply an input option to an output file or vice versa.\\nError parsing options for input file \${args[inputIndex + 1]}.\\nError opening input files: Invalid argument\`,
  );
  process.exit(1);
}
const child = Bun.spawn([${JSON.stringify(Bun.which("ffmpeg"))}, ...args], {
  stdin: "ignore",
  stdout: "inherit",
  stderr: "inherit",
});
process.exitCode = await child.exited;
`,
    );
    await chmod(spy, 0o755);
    await writeFile(
      proxy,
      `const task = await Bun.stdin.json();
const child = Bun.spawn([process.execPath, ${JSON.stringify(new URL("../src/server/media/worker.ts", import.meta.url).pathname)}], {
  stdin: "pipe",
  stdout: "inherit",
  stderr: "inherit",
});
child.stdin.write(JSON.stringify({ ...task, ffmpeg: ${JSON.stringify(spy)} }));
child.stdin.end();
process.exitCode = await child.exited;
`,
    );
    const media = createMediaService({ workerUrl: new URL(`file://${proxy}`) });
    try {
      const project = await f.store.create({ name: "Legacy FFmpeg 6" });
      const dense = join(project.path, "dense.mp4");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=red:size=320x180:rate=30:duration=10",
        "-vf",
        "drawbox=c=blue:t=fill:enable='between(t,3.5,4.5)'",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-g",
        "60",
        "-keyint_min",
        "60",
        "-sc_threshold",
        "0",
        "-threads",
        "1",
        dense,
      ]);

      await writeFile(log, "");
      let res = await media.request(project, "dense.mp4", "filmstrip");
      while (!res.artifact) {
        if (res.state.status === "failed") throw new Error(res.state.error);
        await Bun.sleep(10);
        res = await media.request(project, "dense.mp4", "filmstrip");
      }
      const calls = z.array(z.array(z.string())).parse(
        (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      );
      expect(calls).toHaveLength(2);
      expect(calls[0]!.includes("-bsf:v")).toBe(true);
      expect(calls[1]!.includes("-bsf:v")).toBe(false);
      const sprite = (await media.sprite(project, res.key, 0))!;
      expect(await spriteDims(sprite)).toBe("800,90");
      const [r, , b] = await rgbAt(sprite, 2 * 160 + 20, 45);
      expect(b).toBeGreaterThan(230);
      expect(r).toBeLessThan(20);
    } finally {
      await media.dispose();
      await f.close();
    }
  },
  30_000,
);
