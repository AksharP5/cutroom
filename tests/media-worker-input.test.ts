import { expect, test } from "bun:test";
import { join } from "node:path";
import { cutPieces } from "../src/server/media/pieces";
import { startMediaWorker } from "../src/server/media/process";

const workerUrl = new URL("../src/server/media/worker.ts", import.meta.url);
// The editing proxy plan of a ten-hour 29.97 fps source: a cut every four seconds, far more than a pipe holds.
const fps = 30000 / 1001;
const times = Array.from(
  { length: Math.round(36_000 * fps) },
  (_, i) => i / fps,
);
const { cuts, starts, videoStart, end } = cutPieces(times, 1 / fps);
const task = {
  kind: "proxy" as const,
  source: "/missing/long.mov",
  directory: "/missing",
  ffmpeg: "ffmpeg",
  ffprobe: "ffprobe",
  encoder: "x264" as const,
  proxy: {
    step: "encode" as const,
    pieces: {
      timeBase: "1/30000",
      start: 0,
      audio: null,
      videoStart,
      cuts,
      starts,
      end,
    },
    first: 0,
    end: 1,
  },
};

test("a media worker receives a long proxy plan whole and reports its own error", async () => {
  const worker = startMediaWorker(task, workerUrl, 1000);
  await expect(worker.done).rejects.toThrow("The media has no video stream.");
});

test("cancelling a media worker before it reads a long proxy plan leaves the server running", async () => {
  const script = `
    import { startMediaWorker } from ${JSON.stringify(join(import.meta.dir, "../src/server/media/process.ts"))};
    const task = await Bun.stdin.json();
    const worker = startMediaWorker(task, new URL(${JSON.stringify(workerUrl.href)}), 1000);
    worker.cancel();
    await worker.done.catch(() => {});
  `;
  const server = Bun.spawn([process.execPath, "-e", script], {
    stdin: new Blob([JSON.stringify(task)]),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([
    server.exited,
    new Response(server.stderr).text(),
  ]);
  expect(stderr).not.toContain("EPIPE");
  expect(code).toBe(0);
});
