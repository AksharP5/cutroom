import { expect, test } from "bun:test";
import { join } from "node:path";

test("stopping a mix worker before it reads its input leaves the server running", async () => {
  const loudness = join(process.cwd(), "src/server/timeline/loudness.ts");
  // A mix with track faders carries every composition, far more than a pipe holds.
  const script = `
    import { startMixWorker } from ${JSON.stringify(loudness)};
    const { worker, events } = startMixWorker({
      projectDir: "/missing",
      entryFile: "index.html",
      sources: { "/missing/index.html": "<main></main>".padEnd(1 << 20) },
      cacheDir: "/missing/cache",
      fps: { num: 30, den: 1 },
      durationFrames: 30,
      clips: {},
    });
    worker.kill();
    await Array.fromAsync(events);
    await worker.exited;
  `;
  const server = Bun.spawn([process.execPath, "-e", script], {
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
