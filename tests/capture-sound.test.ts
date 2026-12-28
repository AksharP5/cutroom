import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { renderFailure } from "../src/server/hyperframes/renderFailure";

test("a capture page leaves the sounds an export mixes from their files unfetched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-capture-sound-"));
  // One sound clip a second, as a cut talking head links under each shot.
  const sounds = Array.from(
    { length: 120 },
    (_, i) =>
      `<audio id="sound-${i}" src="talk.m4a" data-start="${i}" data-duration="1" data-media-start="${i}" data-track-index="1"></audio>`,
  ).join("\n");
  await writeFile(
    join(dir, "index.html"),
    `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="320" data-height="180" data-duration="120">
<div id="title" class="clip" data-start="0" data-duration="120" data-track-index="0">Title</div>
${sounds}
</main></body></html>`,
  );
  // The page runs in its own process: its node:http file server inside the test runner
  // left every later Bun server in the run answering with Bun's placeholder page on CI.
  const page = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/capture-sound-page.ts"),
      dir,
      join(dir, "frames"),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  try {
    const output = await new Response(page.stdout).text();
    expect(await page.exited).toBe(0);
    expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a page whose process dies is reported as a crash, not as a busy script", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-capture-crash-"));
  await writeFile(
    join(dir, "index.html"),
    `<!doctype html><html><head></head><body><main id="main" data-composition-id="main" data-width="320" data-height="180" data-duration="1">
<div id="title" class="clip" data-start="0" data-duration="1" data-track-index="0">Title</div>
</main></body></html>`,
  );
  const page = Bun.spawn(
    [
      // A core dump from this deliberate renderer crash can outlast the test.
      "sh",
      "-c",
      'ulimit -c 0 && exec "$0" "$@"',
      process.execPath,
      join(import.meta.dir, "fixtures/capture-crash-page.ts"),
      dir,
      join(dir, "frames"),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  try {
    const output = await new Response(page.stdout).text();
    expect(await page.exited).toBe(0);
    const cause: string = JSON.parse(output.trim().split("\n").at(-1)!);
    expect(
      renderFailure("start_browsers", `[Parallel] Capture failed: ${cause}`),
    ).toBe(
      "The browser page drawing the export crashed. Try again, and report it if it repeats.",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a variable-bound sound longer than its fallback plays to its own end",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-capture-sound-var-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const tone = (file: string, seconds: number) =>
      Bun.$`ffmpeg -v error -f lavfi -i sine=frequency=440:sample_rate=48000:duration=${seconds} ${join(root, file)}`;
    try {
      await tone("short.wav", 1);
      await tone("long.wav", 3);
      // The compiler reads the 1-second fallback; only the browser probe sees the bound file's length.
      await writeFile(
        join(root, "index.html"),
        `<!doctype html><html data-composition-variables='[{"id":"voice","type":"string","label":"Voice","default":"short.wav"}]'><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:#000}#plate{position:absolute;inset:0;background:#246}</style></head><body><main data-composition-id="main" data-width="160" data-height="120" data-duration="3" style="position:relative;width:160px;height:120px">
<div id="plate" class="clip" data-start="0" data-duration="3" data-track-index="0"></div>
<audio id="voice" src="short.wav" data-var-src="voice" data-start="0" data-track-index="1"></audio>
</main></body></html>`,
      );
      const outputPath = join(root, "out.mp4");
      const state = workers.start(
        {
          project: { id: "sound", dir: root },
          outputPath,
          format: "mp4",
          fps: { num: 30, den: 1 },
          quality: "standard",
          jobId: "sound",
          variables: { voice: "long.wav" },
        },
        { filename: "out.mp4", directory: root, range: null },
      );
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(20);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      const measured =
        await Bun.$`ffmpeg -nostats -ss 1.5 -t 1 -i ${outputPath} -vn -af volumedetect -f null -`
          .quiet()
          .nothrow();
      const mean = Number(
        measured.stderr.toString().match(/mean_volume: (-?[\d.]+) dB/)?.[1],
      );
      expect(mean).toBeGreaterThan(-40);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  90_000,
);
