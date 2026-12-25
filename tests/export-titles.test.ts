import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRenderWorkers } from "../src/server/hyperframes/jobs";
import { browserExecutable } from "../src/server/hyperframes/render";
import { probeNvenc } from "../src/server/hyperframes/nvenc";
import { captureDocument } from "../src/server/hyperframes/captureWorkload";
import {
  WIDTH,
  HEIGHT,
  command,
  BT709,
  source,
  decode,
  project,
  titledProject,
} from "./export-fixture";

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a scene's GSAP animation plays over footage in an MP4 drawn from the source",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-scene-motion-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({ scratchDir });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    try {
      await titledProject(root, fps);
      await mkdir(join(root, "assets", "vendor"), { recursive: true });
      await copyFile(
        fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
        join(root, "assets", "vendor", "gsap.min.js"),
      );
      const html = (await readFile(join(root, "index.html"), "utf8"))
        .replace(/<div id="t\d+"[^]*?<\/div>/g, "")
        .replace(
          "</head>",
          '<script src="assets/vendor/gsap.min.js"></script></head>',
        )
        .replace(
          "</main>",
          `<div id="wipe" class="clip" data-composition-id="wipe" data-composition-src="wipe.html" data-start="${10 / 30}" data-duration="${20 / 30}" data-track-index="2" data-width="${WIDTH}" data-height="${HEIGHT}"></div></main>`,
        );
      await writeFile(join(root, "index.html"), html);
      await writeFile(
        join(root, "wipe.html"),
        `<template><div data-composition-id="wipe" data-width="${WIDTH}" data-height="${HEIGHT}"><div id="cover" style="position:absolute;inset:0;background:#000"></div></div>
<script>
const wipe = gsap.timeline({ paused: true });
wipe.fromTo("#cover", { opacity: 0 }, { opacity: 1, duration: ${10 / 30}, ease: "none" }, 0);
window.__timelines ??= {};
window.__timelines.wipe = wipe;
</script></template>`,
      );
      const state = workers.start(
        {
          project: { id: "scene-motion", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      const deadline = Date.now() + 90_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.captureNotes ?? []).toEqual([]);
      const decoded = await decode(state.outputPath);
      const frameSize = WIDTH * HEIGHT * 3;
      const shade = (frame: number) => decoded[frame * frameSize]!;
      expect(shade(10)).toBeGreaterThan(245);
      expect(Math.abs(shade(15) - 128)).toBeLessThan(12);
      expect(shade(25)).toBeLessThan(10);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a title that fails to capture beside the encode falls back to frame capture",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-title-failure-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({
      scratchDir,
      workerPath: join(import.meta.dir, "fixtures/broken-title-worker.ts"),
    });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    try {
      await titledProject(root, fps);
      const state = workers.start(
        {
          project: { id: "title-failure", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      const deadline = Date.now() + 90_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.status).toBe("complete");
      expect(state.renderer).toBe("capture");
      expect(state.captureNotes).toEqual([
        {
          start: 0,
          end: 40,
          reason: expect.stringMatching(
            /^Could not capture ".+" on a transparent layer$/,
          ),
        },
      ]);
      const decoded = await decode(state.outputPath);
      expect(decoded.length).toBe(WIDTH * HEIGHT * 3 * 40);
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a title browser that stalls starting beside the encode fails the export as it would alone",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-title-stall-"));
    const scratchDir = `${root}-scratch`;
    const workers = createRenderWorkers({
      scratchDir,
      workerPath: join(import.meta.dir, "fixtures/stalled-title-worker.ts"),
      startupTimeoutMs: 3_000,
    });
    const fps = { num: 30, den: 1 };
    const filename = "export.mp4";
    try {
      await titledProject(root, fps);
      const state = workers.start(
        {
          project: { id: "title-stall", dir: root },
          outputPath: join(root, filename),
          format: "mp4",
          fps,
          quality: "high",
          jobId: filename,
        },
        { filename, directory: root, range: null },
      );
      // The untitled parts encode, then the titled ones wait on a title that never starts.
      const deadline = Date.now() + 60_000;
      while (state.status === "rendering" && Date.now() < deadline)
        await Bun.sleep(50);
      expect(state.status).toBe("failed");
      expect(state.error).toContain("browsers made no progress starting");
    } finally {
      await workers.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "a title starting a frame before a cut keeps the export on NVENC, and a fallback says why",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-short-part-"));
    const scratchDir = `${root}-scratch`;
    // Forced on: where NVENC is missing, as in CI, the export falls back to libx264 and says why.
    const gpu = createRenderWorkers({ scratchDir, gpu: async () => true });
    const nvenc = await probeNvenc();
    const fps = { num: 30, den: 1 };
    try {
      await Promise.all([
        source(join(root, "a.mp4"), "640x360", "30", BT709, true),
        source(join(root, "b.mp4"), "640x360", "30", BT709),
        command([
          "ffmpeg",
          ...["-v", "error", "-f", "lavfi", "-i"],
          "aevalsrc=0.2*sin(2*PI*(150*t+40*t*t)):s=48000:c=stereo:d=4",
          join(root, "bed.wav"),
        ]),
      ]);
      // The title's first frame is the last of the first clip, a part of its own: NVENC refused
      // its one-frame GOP, and libx264 encoded the whole export again.
      await writeFile(
        join(root, "index.html"),
        project(
          fps,
          [
            { src: "a.mp4", start: 0, frames: 60, mediaStart: 0 },
            { src: "b.mp4", start: 60, frames: 60, mediaStart: 1 },
          ],
          { titles: [{ start: 59, frames: 30 }] },
        ),
      );
      const state = gpu.start(
        {
          project: { id: "short-part", dir: root },
          outputPath: join(root, "short-part.mp4"),
          format: "mp4",
          fps,
          quality: "standard",
          jobId: "short-part",
        },
        { filename: "short-part.mp4", directory: root, range: null },
      );
      while (state.status === "rendering") await Bun.sleep(50);
      expect(state.error).toBeUndefined();
      expect(state.renderer).toBe("layered");
      expect(state.encoder).toBe(nvenc ? "h264_nvenc" : "libx264");
      if (nvenc) expect(state.gpuFailure).toBeUndefined();
      else expect(state.gpuFailure).toBeString();
    } finally {
      await gpu.cancelAll();
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg"))(
  "marked and mixed exports keep off-range elements in the page",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "export-dom-"));
    const scratchDir = root + "-scratch";
    const capture = createRenderWorkers({ scratchDir, directExport: false });
    const direct = createRenderWorkers({ scratchDir });
    const fps = { num: 30, den: 1 };
    const section = { start: 60, end: 90 };
    const page = (clip: string, css: string, script = "") =>
      `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;overflow:hidden}
      .stage{position:relative;width:100%;height:100%;overflow:hidden}
      #title{position:absolute;inset:0;background:#00f}
      ${css}
      </style></head><body><main id="main" class="stage" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-duration="3">
      ${clip}
      <div id="title" class="clip" data-start="2" data-duration="1" data-track-index="1"></div>
      ${script}</main></body></html>`;
    const video =
      '<video id="v1" muted src="shot.mp4" data-start="0" data-duration="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>';
    let output = 0;
    try {
      await source(join(root, "shot.mp4"), "640x360", "30", BT709);
      const render = async (
        html: string,
        renderer: "mixed" | "capture",
        range: typeof section | null,
        format: "mp4" | "mov" = "mp4",
      ) => {
        await writeFile(join(root, "index.html"), html);
        const filename = `output-${++output}.${format}`;
        const workers = renderer === "mixed" ? direct : capture;
        const state = workers.start(
          {
            project: { id: "export-dom", dir: root },
            outputPath: join(root, filename),
            format,
            fps,
            quality: "draft",
            jobId: filename,
          },
          { filename, directory: root, range },
        );
        const deadline = Date.now() + 45_000;
        while (state.status === "rendering" && Date.now() < deadline)
          await Bun.sleep(50);
        expect(state.error).toBeUndefined();
        expect(state.status).toBe("complete");
        expect(state.renderer).toBe(renderer);
        const bytes = await command([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          state.outputPath,
          "-vf",
          "format=rgba,crop=1:1:320:180",
          "-pix_fmt",
          "rgba",
          "-f",
          "rawvideo",
          "pipe:1",
        ]);
        expect(bytes.length / 4).toBe(range ? 30 : 90);
        return Array.from({ length: 30 }, (_, index) => {
          const offset = (bytes.length / 4 - 30 + index) * 4;
          const [red, green, blue, alpha] = bytes.subarray(offset, offset + 4);
          return red! > 240 && green! < 16 && blue! < 16 && alpha === 255;
        });
      };
      const expected = Array.from({ length: 30 }, () => true);
      const nextVideo = video
        .replace('id="v1"', 'id="v2"')
        .replace('data-start="0"', 'data-start="1"');
      for (const [name, html, renderer, range, format, detaches] of [
        [
          "marked CSS",
          page(video, "#title:nth-child(n+2){background:#f00}"),
          "capture",
          section,
          "mp4",
          true,
        ],
        [
          "marked script",
          page(
            video,
            "",
            '<script>if (document.getElementById("v1").getAttribute("src") === "shot.mp4") document.getElementById("title").style.background = "#f00";</script>',
          ),
          "capture",
          section,
          "mp4",
          false,
        ],
        [
          "mixed CSS",
          page(video + nextVideo, "#v1 ~ #title{background:#f00}"),
          "mixed",
          null,
          "mp4",
          true,
        ],
        [
          "marked ProRes",
          page(video, "#title:nth-child(n+2){background:#f00}"),
          "capture",
          section,
          "mov",
          true,
        ],
      ] as const) {
        expect(
          captureDocument(html, [section], fps).includes(
            'id="v1" muted data-cutroom-idle-src',
          ),
          name,
        ).toBe(detaches);
        const whole = await render(html, "capture", null, format);
        expect(whole, name).toEqual(expected);
        expect(await render(html, renderer, range, format), name).toEqual(
          whole,
        );
      }
    } finally {
      await Promise.all([direct.cancelAll(), capture.cancelAll()]);
      await rm(root, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
  180_000,
);
