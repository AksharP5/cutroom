import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { losslessFrames } from "../src/server/hyperframes/pngFrameBytes";

const path = process.env.PATH;
let folder = "";
let log = "";

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "cutroom-lossless-frames-"));
  log = join(folder, "log");
  await Bun.write(log, "");
  process.env.PATH = `${folder}:${path}`;
});

afterEach(async () => {
  process.env.PATH = path;
  await rm(folder, { recursive: true, force: true });
});

/** An FFmpeg that logs its process id and then runs `body`. */
const ffmpeg = async (body: string) => {
  await Bun.write(
    join(folder, "ffmpeg"),
    `#!/bin/sh\nlog="${log}"\necho "start $$" >> "$log"\n${body}\n`,
  );
  await chmod(join(folder, "ffmpeg"), 0o755);
};

const logged = async () => (await Bun.file(log).text()).trim().split("\n");

/** 30 clips of 10 frames: at most 375 bytes a frame, and 125 as this FFmpeg writes them. */
const clips = Array.from({ length: 30 }, (_, index) => ({
  path: `${index}.mp4`,
  width: 10,
  height: 10,
  count: 10,
  samples: [0, 1, 2, 3, 4, 5],
}));
const SAMPLED = 'sleep 0.02\nhead -c 100 /dev/zero\necho end >> "$log"';

test("samples no clip when every clip's frames fit at their largest", async () => {
  await ffmpeg(SAMPLED);
  const short: number[][] = [];
  const fits = losslessFrames(30 * 3750, (...sizes) => short.push(sizes));
  expect(await Promise.all(clips.map(fits))).toEqual(clips.map(() => true));
  expect(await Bun.file(log).text()).toBe("");
  expect(short).toEqual([]);
});

test("samples at most four frames at once, and reports the first clip that doesn't fit", async () => {
  await ffmpeg(SAMPLED);
  const short: number[][] = [];
  // Room for 20 clips and part of another, as sampled.
  const fits = losslessFrames(20.5 * 1250, (...sizes) => short.push(sizes));
  expect(await Promise.all(clips.map(fits))).toEqual(
    clips.map((_, index) => index < 20),
  );
  expect(short).toEqual([[1250, 625]]);
  let running = 0;
  const together = (await logged()).map((line) =>
    line === "end" ? running-- : ++running,
  );
  expect(Math.max(...together)).toBe(4);
});

test("cancelling an export stops its samples at once", async () => {
  await ffmpeg("exec sleep 30");
  const cancel = new AbortController();
  const fits = losslessFrames(1, () => {}, cancel.signal);
  const decided = Promise.allSettled(clips.map(fits));
  while ((await logged()).length < 4) await Bun.sleep(10);
  const started = performance.now();
  cancel.abort();
  expect((await decided).every(({ status }) => status === "rejected")).toBe(
    true,
  );
  await Bun.sleep(100);
  const pids = (await logged()).map((line) => Number(line.split(" ")[1]));
  expect(pids).toHaveLength(4);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  expect(performance.now() - started).toBeLessThan(2_000);
});
