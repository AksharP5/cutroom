import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  foregroundDocument,
  titleMotion,
} from "../src/server/hyperframes/foregroundTitle";
import {
  createOverlayCacheBatch,
  overlayCache,
  type Overlay,
} from "../src/server/hyperframes/overlayCache";
import { browserExecutable } from "../src/server/hyperframes/render";
import type { ForegroundSpanInput } from "../src/server/hyperframes/renderForeground";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import { defaultTitle } from "../src/shared/timeline/title";
import type { Fps } from "../src/shared/timeline/schema";

const WIDTH = 320;
const HEIGHT = 180;
const FPS: Fps = { num: 30, den: 1 };

async function runCommand(args: string[]) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`${args.join(" ")} exited ${code}: ${stderr}`);
  }
  return Buffer.from(stdout);
}

async function decodeRgba(movPath: string) {
  return runCommand([
    "ffmpeg",
    "-v",
    "error",
    "-i",
    movPath,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "pipe:1",
  ]);
}

function makeTitleOverlaySpecs(
  fps: Fps,
  items: {
    id: string;
    text: string;
    start: number;
    frames: number;
    animated: boolean;
  }[],
) {
  const seconds = (frames: number) =>
    String(Math.round(((frames * fps.den) / fps.num) * 1e6) / 1e6);
  const totalFrames = Math.max(
    ...items.map((item) => item.start + item.frames),
  );
  const divs = items.map((item) => {
    const base = defaultTitle(fps);
    const title = item.animated
      ? {
          ...base,
          in: { preset: "fade" as const, frames: 4 },
          out: { preset: "fade" as const, frames: 4 },
        }
      : {
          ...base,
          in: { preset: "none" as const, frames: 0 },
          out: { preset: "none" as const, frames: 0 },
        };
    const attrs = titleAttributes(title, fps)
      .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
      .join("");
    return `<div id="${item.id}" class="clip" data-start="${seconds(item.start)}" data-duration="${seconds(item.frames)}" data-track-index="1"${attrs}>${item.text}</div>`;
  });
  const fullHtml = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${titleStyle([])}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="${seconds(totalFrames)}" class="stage">
${divs.join("\n")}
</main></body></html>`;

  const frameAt = (sec: number) => Math.round((sec * fps.num) / fps.den);
  const spans = items.map((item) => {
    const html = foregroundDocument(fullHtml, item.id, totalFrames, fps);
    const motion = titleMotion(fullHtml, item.id, fps);
    const holds = motion
      ? Array.from(
          new Set([
            item.start,
            ...motion.edges
              .map(frameAt)
              .filter((f) => f > item.start && f < item.start + item.frames),
          ]),
        ).sort((a, b) => a - b)
      : undefined;
    return {
      overlay: item.id,
      html,
      sources: {},
      holds,
      start: item.start,
      end: item.start + item.frames,
    };
  });
  return { fullHtml, spans };
}

async function listLiveMatchingProcesses(needle: string) {
  const proc = Bun.spawn(["ps", "-eo", "pid=,args="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(needle) && !line.includes("ps -eo"));
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "overlayCache shares batch asset stats, rejects truncated or non-ProRes files, and detects asset edits",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-cache-fast-"));
    const cacheDir = join(projectDir, ".cutroom/cache/overlays");
    const fontPath = join(projectDir, "font.woff2");
    const cssPath = join(projectDir, "shared.css");
    const proresPath = join(projectDir, ".cutroom/prores.mov");
    const h264Path = join(projectDir, ".cutroom/h264.mov");
    const signal = new AbortController().signal;

    try {
      await mkdir(join(projectDir, ".cutroom"), { recursive: true });
      await writeFile(fontPath, "font-v1");
      await writeFile(cssPath, "@font-face { src: url(font.woff2); }");
      await runCommand([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=size=64x64:rate=30",
        "-frames:v",
        "4",
        "-c:v",
        "prores_ks",
        "-pix_fmt",
        "yuva444p10le",
        proresPath,
      ]);
      await runCommand([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=size=64x64:rate=30",
        "-frames:v",
        "4",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        h264Path,
      ]);

      const makeLayer = (label: string, startSec: number): Overlay => ({
        projectDir,
        entryFile: "index.html",
        html: `<html><head><link rel="stylesheet" href="shared.css"></head><body><div data-composition-id="main" data-width="64" data-height="64" data-duration="10"><div id="${label}" data-start="${startSec}" data-duration="1">${label}</div></div></body></html>`,
        fps: FPS,
        quality: "high",
        start: startSec * 30,
        end: startSec * 30 + 4,
        sources: {},
      });

      const layerA = makeLayer("title-a", 1);
      const layerB = makeLayer("title-b", 3);
      const batch = createOverlayCacheBatch(projectDir);

      // Batch and non-batch produce identical cache keys.
      const batchedA = await overlayCache(layerA, signal, batch);
      const unbatchedA = await overlayCache(layerA, signal);
      expect(batchedA.key).toBe(unbatchedA.key);

      const batchedB = await overlayCache(layerB, signal, batch);
      expect(batchedB.key).not.toBe(batchedA.key);

      // Non-ProRes MOV is rejected on save.
      await batchedA.save(h264Path);
      expect(await readdir(cacheDir).catch(() => [])).toEqual([]);

      // Valid ProRes MOV saves and restores cleanly.
      await batchedA.save(proresPath);
      const restoredOk = join(projectDir, ".cutroom/restored-ok.mov");
      expect(await batchedA.restore(restoredOk)).toBe(true);

      // Truncated cached MOV cleanly misses cache.
      const cachedFile = join(cacheDir, `overlay-${batchedA.key}.mov`);
      const originalBytes = await readFile(cachedFile);
      await truncate(cachedFile, originalBytes.length - 12);
      expect(
        await (
          await overlayCache(layerA, signal)
        ).restore(join(projectDir, ".cutroom/restored-trunc-tail.mov")),
      ).toBe(false);

      // Corrupted mdat ProRes header cleanly misses cache.
      const corrupted = Buffer.from(originalBytes);
      const icpfOffset = corrupted.indexOf(Buffer.from("icpf"));
      expect(icpfOffset).toBeGreaterThan(0);
      corrupted.write("XXXX", icpfOffset, "ascii");
      await writeFile(cachedFile, corrupted);
      expect(
        await (
          await overlayCache(layerA, signal)
        ).restore(join(projectDir, ".cutroom/restored-corrupt-mdat.mov")),
      ).toBe(false);

      // Restore valid bytes, then verify font mutation invalidates both lookup and pending save.
      await writeFile(cachedFile, originalBytes);
      expect(
        await (
          await overlayCache(layerA, signal)
        ).restore(join(projectDir, ".cutroom/restored-again.mov")),
      ).toBe(true);

      await utimes(fontPath, 1000, 1000);
      expect(
        await (
          await overlayCache(layerA, signal)
        ).restore(join(projectDir, ".cutroom/restored-stale-font.mov")),
      ).toBe(false);

      // Stale batch handle created before font mutation must not overwrite cache.
      await rm(cachedFile);
      await batchedB.save(proresPath);
      expect(await readdir(cacheDir)).toEqual([]);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  },
  30_000,
);

async function runNodeScript<T>(script: string, payload: unknown) {
  const node = Bun.which("node");
  if (!node) throw new Error("node binary not found");
  const dir = await mkdtemp(join(tmpdir(), "overlay-runner-"));
  const scriptPath = join(dir, "runner.ts");
  try {
    await writeFile(scriptPath, script);
    const child = spawn(node, ["--experimental-strip-types", scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.stdin.end(JSON.stringify(payload));
    const code = await new Promise<number | null>((resolve) =>
      child.once("close", resolve),
    );
    if (code !== 0) {
      throw new Error(`Node script exited ${code}: ${stderr}`);
    }
    const chromiumLaunches = (
      stderr.match(/\[BrowserManager\] Browser launched/g) ?? []
    ).length;
    return {
      data: JSON.parse(stdout) as T,
      chromiumLaunches,
      stderr,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg") || !Bun.which("node"))(
  "batched overlays capture 6 titles with 1 worker and 1 Chromium, match single-overlay pixels, and hit cache on rerun",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-batch-"));
    const scratch1 = `${projectDir}-scratch-1`;
    const scratch2 = `${projectDir}-scratch-2`;
    const scratch3 = `${projectDir}-scratch-3`;
    const refScratch = `${projectDir}-scratch-ref`;

    try {
      const specs = makeTitleOverlaySpecs(FPS, [
        {
          id: "title-0",
          text: "Chapter One",
          start: 0,
          frames: 12,
          animated: false,
        },
        {
          id: "title-1",
          text: "Intro Fade",
          start: 15,
          frames: 14,
          animated: true,
        },
        {
          id: "title-2",
          text: "Second Card",
          start: 30,
          frames: 12,
          animated: false,
        },
        {
          id: "title-3",
          text: "Animated Mid",
          start: 45,
          frames: 14,
          animated: true,
        },
        {
          id: "title-4",
          text: "Third Card",
          start: 60,
          frames: 12,
          animated: false,
        },
        {
          id: "title-5",
          text: "Outro Fade",
          start: 75,
          frames: 14,
          animated: true,
        },
      ]);
      await writeFile(join(projectDir, "index.html"), specs.fullHtml);

      const renderForegroundPath = join(
        import.meta.dir,
        "../src/server/hyperframes/renderForeground.ts",
      );
      const batchRunnerScript = `
        import childProcess from "node:child_process";
        import { syncBuiltinESMExports } from "node:module";
        import { text } from "node:stream/consumers";
        let workerSpawns = 0;
        const origSpawn = childProcess.spawn;
        childProcess.spawn = function (...args) {
          if (Array.isArray(args[1]) && args[1].some((a) => String(a).includes("renderWorker.ts"))) {
            workerSpawns++;
          }
          return origSpawn.apply(this, args);
        };
        syncBuiltinESMExports();
        const { renderForegroundBatch } = await import(${JSON.stringify(renderForegroundPath)});
        const payload = JSON.parse(await text(process.stdin));
        const results = await renderForegroundBatch({
          ...payload,
          signal: new AbortController().signal,
          progress: () => {},
        });
        process.stdout.write(JSON.stringify({ results, workerSpawns }));
      `;

      type BatchRunResult = {
        results: { path: string; start: number; reused: boolean }[];
        workerSpawns: number;
      };

      const runBatchChild = async (
        scratchDir: string,
        spans: ForegroundSpanInput[],
        cache = true,
      ) => {
        await mkdir(scratchDir, { recursive: true });
        return runNodeScript<BatchRunResult>(batchRunnerScript, {
          projectDir,
          entryFile: "index.html",
          fps: FPS,
          quality: "high",
          cache,
          browsers: 1,
          scratchDir,
          spans,
        });
      };

      // Pre-warm title-0 in cache so the batch exercises a mix of 1 cache hit + 5 uncached misses.
      const warmup = await runBatchChild(
        refScratch,
        [{ ...specs.spans[0]!, scratchDir: join(refScratch, "o0") }],
        true,
      );
      expect(warmup.data.results[0]!.reused).toBe(false);
      expect(warmup.data.workerSpawns).toBe(1);
      expect(warmup.chromiumLaunches).toBe(1);

      // Run 1: title-0 hits cache, titles 1..5 capture in ONE worker + ONE Chromium browser.
      const first = await runBatchChild(
        scratch1,
        specs.spans.map((span, i) => ({
          ...span,
          scratchDir: join(scratch1, `overlay-${i}`),
        })),
      );
      expect(first.data.workerSpawns).toBe(1);
      expect(first.chromiumLaunches).toBe(1);
      expect(first.data.results.map((r) => r.reused)).toEqual([
        true,
        false,
        false,
        false,
        false,
        false,
      ]);

      // Verify pixel accuracy, transparency, frame counts, and per-overlay isolation.
      const frameSize = WIDTH * HEIGHT * 4;
      const decodedFrames: Buffer[] = [];
      for (const [i, span] of specs.spans.entries()) {
        const rgba = await decodeRgba(first.data.results[i]!.path);
        const expectedFrames = span.end - span.start;
        expect(rgba.length).toBe(expectedFrames * frameSize);

        // Middle frame must have both transparent background pixels (alpha=0) and visible title pixels (alpha>0).
        const midFrame = Math.floor(expectedFrames / 2);
        const mid = rgba.subarray(
          midFrame * frameSize,
          (midFrame + 1) * frameSize,
        );
        let transparentCount = 0;
        let opaqueCount = 0;
        for (let p = 3; p < mid.length; p += 4) {
          if (mid[p] === 0) transparentCount++;
          else if (mid[p]! > 200) opaqueCount++;
        }
        expect(transparentCount).toBeGreaterThan(WIDTH * HEIGHT * 0.5);
        expect(opaqueCount).toBeGreaterThan(100);
        decodedFrames.push(Buffer.from(mid));

        // Animated titles must change between frame 0 (fade start) and mid-frame (fully visible).
        if (i === 1 || i === 3 || i === 5) {
          const frame0 = rgba.subarray(0, frameSize);
          expect(frame0.equals(mid)).toBe(false);
        }
      }
      // Every distinct title must render distinct pixels (no DOM/HTTP cache bleed across overlays).
      for (let i = 0; i < decodedFrames.length; i++) {
        for (let j = i + 1; j < decodedFrames.length; j++) {
          expect(decodedFrames[i]!.equals(decodedFrames[j]!)).toBe(false);
        }
      }

      // Verify exact pixel parity against an independent single-overlay render on an animated title.
      const singleScratch = join(refScratch, "single-title-1");
      const single = await runBatchChild(
        singleScratch,
        [{ ...specs.spans[1]!, scratchDir: join(singleScratch, "overlay-0") }],
        false,
      );
      const batchRgba = await decodeRgba(first.data.results[1]!.path);
      const singleRgba = await decodeRgba(single.data.results[0]!.path);
      expect(batchRgba.equals(singleRgba)).toBe(true);

      // Run 2: all 6 titles hit cache with 0 worker spawns and 0 Chromium launches.
      const second = await runBatchChild(
        scratch2,
        specs.spans.map((span, i) => ({
          ...span,
          scratchDir: join(scratch2, `overlay-${i}`),
        })),
      );
      expect(second.data.workerSpawns).toBe(0);
      expect(second.chromiumLaunches).toBe(0);
      expect(second.data.results.map((r) => r.reused)).toEqual([
        true,
        true,
        true,
        true,
        true,
        true,
      ]);

      // Corrupt one cached MOV and mutate one title's HTML; only those two should miss and re-render.
      const cacheDir = join(projectDir, ".cutroom/cache/overlays");
      const cacheEntries = (await readdir(cacheDir)).filter((n) =>
        n.endsWith(".mov"),
      );
      expect(cacheEntries).toHaveLength(6);
      const title2Cache = await overlayCache(
        {
          ...specs.spans[2]!,
          projectDir,
          entryFile: "index.html",
          fps: FPS,
          quality: "high",
        },
        new AbortController().signal,
      );
      await truncate(join(cacheDir, `overlay-${title2Cache.key}.mov`), 128);

      const third = await runBatchChild(
        scratch3,
        specs.spans.map((span, i) => ({
          ...span,
          html:
            i === 4
              ? span.html.replace("Third Card", "Updated Card")
              : span.html,
          scratchDir: join(scratch3, `overlay-${i}`),
        })),
      );
      expect(third.data.workerSpawns).toBe(1);
      expect(third.chromiumLaunches).toBe(1);
      expect(third.data.results.map((r) => r.reused)).toEqual([
        true,
        true,
        false,
        true,
        false,
        true,
      ]);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(scratch1, { recursive: true, force: true });
      await rm(scratch2, { recursive: true, force: true });
      await rm(scratch3, { recursive: true, force: true });
      await rm(refScratch, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg") || !Bun.which("node"))(
  "cancelling mid-batch kills Chromium and worker with zero orphans and keeps completed overlays cached",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-cancel-"));
    const scratch1 = `${projectDir}-scratch-1`;
    const scratch2 = `${projectDir}-scratch-2`;

    try {
      const specs = makeTitleOverlaySpecs(FPS, [
        {
          id: "title-0",
          text: "Keep One",
          start: 0,
          frames: 10,
          animated: false,
        },
        {
          id: "title-1",
          text: "Keep Two",
          start: 12,
          frames: 10,
          animated: false,
        },
        {
          id: "title-2",
          text: "Cancel Three",
          start: 24,
          frames: 16,
          animated: true,
        },
        {
          id: "title-3",
          text: "Cancel Four",
          start: 42,
          frames: 16,
          animated: true,
        },
        {
          id: "title-4",
          text: "Cancel Five",
          start: 60,
          frames: 16,
          animated: true,
        },
        {
          id: "title-5",
          text: "Cancel Six",
          start: 78,
          frames: 16,
          animated: true,
        },
      ]);
      await writeFile(join(projectDir, "index.html"), specs.fullHtml);
      await mkdir(scratch1, { recursive: true });

      const renderForegroundPath = join(
        import.meta.dir,
        "../src/server/hyperframes/renderForeground.ts",
      );
      const cancelScript = `
        import { text } from "node:stream/consumers";
        const { renderForegroundBatch } = await import(${JSON.stringify(renderForegroundPath)});
        const payload = JSON.parse(await text(process.stdin));
        const controller = new AbortController();
        const completedIndices = [];
        let rejected = false;
        try {
          await renderForegroundBatch({
            ...payload,
            signal: controller.signal,
            progress: () => {},
            onOverlayDone: (index) => {
              completedIndices.push(index);
              if (completedIndices.length === 2) {
                controller.abort();
              }
            },
          });
        } catch {
          rejected = true;
        }
        process.stdout.write(JSON.stringify({
          rejected,
          aborted: controller.signal.aborted,
          completedIndices,
        }));
      `;

      const cancelled = await runNodeScript<{
        rejected: boolean;
        aborted: boolean;
        completedIndices: number[];
      }>(cancelScript, {
        projectDir,
        entryFile: "index.html",
        fps: FPS,
        quality: "high",
        cache: true,
        browsers: 1,
        scratchDir: scratch1,
        spans: specs.spans.map((span, i) => ({
          ...span,
          scratchDir: join(scratch1, `overlay-${i}`),
        })),
      });
      expect(cancelled.data.rejected).toBe(true);
      expect(cancelled.data.aborted).toBe(true);
      expect(cancelled.data.completedIndices).toEqual([0, 1]);

      // Allow the OS a moment to reap the terminated process group, then verify zero orphans.
      await Bun.sleep(250);
      expect(await listLiveMatchingProcesses(scratch1)).toEqual([]);

      // Already-completed overlays 0 and 1 must be cached and restored cleanly on retry.
      await mkdir(scratch2, { recursive: true });
      const retryScript = `
        import { text } from "node:stream/consumers";
        const { renderForegroundBatch } = await import(${JSON.stringify(renderForegroundPath)});
        const payload = JSON.parse(await text(process.stdin));
        const results = await renderForegroundBatch({
          ...payload,
          signal: new AbortController().signal,
          progress: () => {},
        });
        process.stdout.write(JSON.stringify(results));
      `;
      const retry = await runNodeScript<
        { path: string; start: number; reused: boolean }[]
      >(retryScript, {
        projectDir,
        entryFile: "index.html",
        fps: FPS,
        quality: "high",
        cache: true,
        browsers: 1,
        scratchDir: scratch2,
        spans: specs.spans.slice(0, 3).map((span, i) => ({
          ...span,
          scratchDir: join(scratch2, `overlay-${i}`),
        })),
      });
      expect(retry.data.map((r) => r.reused)).toEqual([true, true, false]);
      const rgba0 = await decodeRgba(retry.data[0]!.path);
      expect(rgba0.length).toBe(10 * WIDTH * HEIGHT * 4);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(scratch1, { recursive: true, force: true });
      await rm(scratch2, { recursive: true, force: true });
    }
  },
  90_000,
);
