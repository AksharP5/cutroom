import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlaybackCount } from "../src/client/edit/playbackCount";
import { createPlaybackLogRoutes } from "../src/server/playbackLog";
import { PlaybackLineSchema } from "../src/shared/playbackLog";
import type { PlaybackSample } from "../src/shared/playbackLog";

const display = 1000 / 60;
/** Timeline frames per millisecond at 1x. */
const at60 = 60 / 1000;

test("a stall counts the frames it skipped as due, and only the frame it reached as on time", () => {
  const count = createPlaybackCount();
  for (let tick = 0; tick <= 60; tick++)
    count.tick(tick * display, tick, at60, false);
  count.tick(64 * display, 64, at60, false);
  expect(count.take(64 * display)).toEqual({
    due: 64,
    onTime: 61,
    longestGapMs: 67,
    seek: false,
  });
});

test("playback that is slow from its first frame still counts the frames it skipped", () => {
  const count = createPlaybackCount();
  for (let tick = 0; tick <= 10; tick++)
    count.tick(tick * 100, tick * 6, at60, false);
  expect(count.take(1000)).toMatchObject({ due: 60, onTime: 10 });
});

test("a 30 fps timeline on a 60 Hz display is due once every other display frame", () => {
  const count = createPlaybackCount();
  for (let tick = 0; tick <= 60; tick++)
    count.tick(tick * display, Math.floor(tick / 2), 30 / 1000, false);
  expect(count.take(60 * display)).toMatchObject({ due: 30, onTime: 30 });
});

test("a 30 Hz display playing a timeline no faster than itself counts every frame on time", () => {
  const count = createPlaybackCount();
  for (let tick = 0; tick <= 30; tick++)
    count.tick((tick * 1000) / 30, tick, 30 / 1000, false);
  expect(count.take(1000)).toMatchObject({ due: 30, onTime: 30 });
});

test("on the GPU path a frame is on time when a new picture lands before the next display frame", () => {
  const count = createPlaybackCount();
  count.tick(0, 0, at60, true);
  count.tick(display, 1, at60, true);
  count.drawn(1, display + 5);
  count.tick(2 * display, 2, at60, true);
  count.tick(3 * display, 3, at60, true);
  // Behind the playhead, but still a new picture on screen.
  count.drawn(2, 3 * display + 2);
  count.tick(4 * display, 4, at60, true);
  count.drawn(2, 4 * display + 2);
  count.tick(5 * display, 5, at60, true);
  expect(count.take(5 * display)).toMatchObject({ due: 5, onTime: 2 });
});

test("a draw that lands in a hidden tab does not stretch the longest gap", () => {
  const count = createPlaybackCount();
  count.tick(0, 0, at60, true);
  count.tick(display, 1, at60, true);
  count.drawn(1, display + 5);
  count.pause();
  count.drawn(2, display + 20);
  count.tick(30_000, 1800, at60, true);
  count.tick(30_000 + display, 1801, at60, true);
  count.drawn(1801, 30_000 + display + 5);
  count.tick(30_000 + 2 * display, 1802, at60, true);
  expect(count.take(30_000 + 2 * display).longestGapMs).toBeLessThan(50);
});

test("a loop wrapping back is a seek, not a due frame", () => {
  const count = createPlaybackCount();
  count.tick(0, 98, at60, false);
  count.tick(display, 99, at60, false);
  count.tick(2 * display, 10, at60, false);
  expect(count.take(2 * display)).toMatchObject({
    due: 1,
    onTime: 1,
    seek: true,
  });
});

const sample: PlaybackSample = {
  project: "f2b0c1d4",
  path: "html",
  reason: "the head has a <style>",
  clips: 1000,
  rate: 1,
  ms: 5000,
  due: 300,
  onTime: 288,
  longestGapMs: 50,
  longTasks: 1,
  longestTaskMs: 61,
  seek: false,
  hidden: false,
  exporting: false,
};
const post = (app: ReturnType<typeof createPlaybackLogRoutes>) =>
  app.request("/playback-log", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(sample),
  });

const folders: string[] = [];
const dataFolder = async () => {
  const folder = await mkdtemp(join(tmpdir(), "cutroom-playback-"));
  folders.push(folder);
  return folder;
};
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

test("each sample becomes one line of the data folder's playback log", async () => {
  const dataDir = await dataFolder();
  const app = createPlaybackLogRoutes(dataDir, (ms) => ms === 5000);
  expect((await post(app)).status).toBe(204);
  expect((await post(app)).status).toBe(204);
  const lines = (await readFile(join(dataDir, "logs/playback.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => PlaybackLineSchema.parse(JSON.parse(line)));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatchObject({ ...sample, mediaJobs: true });
});

test("past 2 MB the log moves to playback.1.jsonl and starts again", async () => {
  const dataDir = await dataFolder();
  const logs = join(dataDir, "logs");
  await mkdir(logs);
  await writeFile(join(logs, "playback.jsonl"), "x".repeat(2 * 1024 * 1024));
  await writeFile(join(logs, "playback.1.jsonl"), "older");
  await post(createPlaybackLogRoutes(dataDir, () => false));
  expect((await stat(join(logs, "playback.1.jsonl"))).size).toBe(
    2 * 1024 * 1024,
  );
  expect(
    (await readFile(join(logs, "playback.jsonl"), "utf8")).split("\n"),
  ).toHaveLength(2);
});
