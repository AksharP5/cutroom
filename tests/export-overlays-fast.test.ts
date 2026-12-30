import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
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
  checkProResMovFast,
  createOverlayCacheBatch,
  overlayCache,
  type Overlay,
} from "../src/server/hyperframes/overlayCache";
import { PARALLEL_ENCODES } from "../src/server/hyperframes/exportMemory";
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

/** The first `frames` a layer shows, with each held picture repeated for as long as it stands. */
async function decodeRgba(movPath: string, frames: number) {
  return runCommand([
    "ffmpeg",
    "-v",
    "error",
    "-i",
    movPath,
    "-vf",
    `fps=${FPS.num}/${FPS.den},tpad=stop=-1:stop_mode=clone,trim=end_frame=${frames}`,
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

const renderForegroundPath = join(
  import.meta.dir,
  "../src/server/hyperframes/renderForeground.ts",
);
/** Draws the layers in a Node process and counts the render workers it started. */
const foregroundRunner = `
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
      env: { ...process.env, HF_DEBUG_RENDER: "1" },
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

      type BatchRunResult = {
        results: { path: string; start: number; reused: boolean }[];
        workerSpawns: number;
      };

      const runBatchChild = async (
        scratchDir: string,
        spans: ForegroundSpanInput[],
        cache = true,
        browsers = 1,
      ) => {
        await mkdir(scratchDir, { recursive: true });
        return runNodeScript<BatchRunResult>(foregroundRunner, {
          projectDir,
          entryFile: "index.html",
          fps: FPS,
          cache,
          browsers,
          sceneBrowsers: browsers,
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
        const expectedFrames = span.end - span.start;
        const rgba = await decodeRgba(
          first.data.results[i]!.path,
          expectedFrames,
        );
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
      const batchRgba = await decodeRgba(first.data.results[1]!.path, 14);
      const singleRgba = await decodeRgba(single.data.results[0]!.path, 14);
      expect(batchRgba.equals(singleRgba)).toBe(true);

      // A long layer shared between browsers has the same frames in the same order as from one.
      const [long] = makeTitleOverlaySpecs(FPS, [
        { id: "long", text: "Long", start: 0, frames: 90, animated: true },
      ]).spans;
      const layers = [];
      for (const browsers of [1, 3]) {
        const directory = join(refScratch, `long-${browsers}`);
        const run = await runBatchChild(
          directory,
          [
            {
              ...long!,
              holds: Array.from({ length: 90 }, (_, frame) => frame),
              scratchDir: join(directory, "overlay-0"),
            },
          ],
          false,
          browsers,
        );
        expect(run.chromiumLaunches).toBe(Math.min(browsers, PARALLEL_ENCODES));
        layers.push(await decodeRgba(run.data.results[0]!.path, 90));
      }
      expect(layers[0]!.length).toBe(90 * frameSize);
      expect(layers[1]!.equals(layers[0]!)).toBe(true);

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
        cache: true,
        browsers: 1,
        sceneBrowsers: 1,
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
        cache: true,
        browsers: 1,
        sceneBrowsers: 1,
        scratchDir: scratch2,
        spans: specs.spans.slice(0, 3).map((span, i) => ({
          ...span,
          scratchDir: join(scratch2, `overlay-${i}`),
        })),
      });
      expect(retry.data.map((r) => r.reused)).toEqual([true, true, false]);
      const rgba0 = await decodeRgba(retry.data[0]!.path, 10);
      expect(rgba0.length).toBe(10 * WIDTH * HEIGHT * 4);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(scratch1, { recursive: true, force: true });
      await rm(scratch2, { recursive: true, force: true });
    }
  },
  90_000,
);

function findAtom(
  buf: Buffer,
  start: number,
  end: number,
  type: string,
): { offset: number; size: number; dataStart: number; end: number } {
  let pos = start;
  while (pos + 8 <= end) {
    const size = buf.readUInt32BE(pos);
    const kind = buf.toString("ascii", pos + 4, pos + 8);
    if (size < 8 || pos + size > end) {
      throw new Error(`Malformed atom at ${pos}`);
    }
    if (kind === type) {
      return { offset: pos, size, dataStart: pos + 8, end: pos + size };
    }
    pos += size;
  }
  throw new Error(`Atom ${type} not found`);
}

/**
 * Rewrites a single-chunk ProRes MOV (moov at tail) into a 1-sample-per-chunk MOV
 * using either `stco` or `co64`, returning the new buffer and the offset of the chunk table.
 */
function buildMultiChunkProResMov(
  validMov: Buffer,
  tableType: "stco" | "co64",
): { mov: Buffer; tableDataStart: number; chunkCount: number } {
  const moov = findAtom(validMov, 0, validMov.length, "moov");
  const trak = findAtom(validMov, moov.dataStart, moov.end, "trak");
  const mdia = findAtom(validMov, trak.dataStart, trak.end, "mdia");
  const minf = findAtom(validMov, mdia.dataStart, mdia.end, "minf");
  const stbl = findAtom(validMov, minf.dataStart, minf.end, "stbl");
  const stsz = findAtom(validMov, stbl.dataStart, stbl.end, "stsz");
  const stsc = findAtom(validMov, stbl.dataStart, stbl.end, "stsc");
  const stco = findAtom(validMov, stbl.dataStart, stbl.end, "stco");

  const uniformSize = validMov.readUInt32BE(stsz.dataStart + 4);
  const sampleCount = validMov.readUInt32BE(stsz.dataStart + 8);
  const firstOffset = validMov.readUInt32BE(stco.dataStart + 8);

  const offsets: number[] = [];
  let cursor = firstOffset;
  for (let i = 0; i < sampleCount; i++) {
    offsets.push(cursor);
    const size =
      uniformSize > 0
        ? uniformSize
        : validMov.readUInt32BE(stsz.dataStart + 12 + i * 4);
    cursor += size;
  }

  // Build new stsc: 1 entry mapping every chunk (starting at 1) to 1 sample.
  const newStsc = Buffer.alloc(8 + 4 + 4 + 12);
  newStsc.writeUInt32BE(newStsc.length, 0);
  newStsc.write("stsc", 4, "ascii");
  newStsc.writeUInt32BE(0, 8);
  newStsc.writeUInt32BE(1, 12);
  newStsc.writeUInt32BE(1, 16);
  newStsc.writeUInt32BE(1, 20);
  newStsc.writeUInt32BE(1, 24);

  const entryBytes = tableType === "stco" ? 4 : 8;
  const newTable = Buffer.alloc(8 + 4 + 4 + offsets.length * entryBytes);
  newTable.writeUInt32BE(newTable.length, 0);
  newTable.write(tableType, 4, "ascii");
  newTable.writeUInt32BE(0, 8);
  newTable.writeUInt32BE(offsets.length, 12);
  for (let i = 0; i < offsets.length; i++) {
    if (tableType === "stco") {
      newTable.writeUInt32BE(offsets[i]!, 16 + i * 4);
    } else {
      newTable.writeBigUInt64BE(BigInt(offsets[i]!), 16 + i * 8);
    }
  }

  // Rebuild stbl replacing stsc and stco.
  const stblParts: Buffer[] = [];
  let pos = stbl.dataStart;
  let tableRelOffset = -1;
  let stblBodyLen = 0;
  while (pos < stbl.end) {
    const size = validMov.readUInt32BE(pos);
    const kind = validMov.toString("ascii", pos + 4, pos + 8);
    let chunk: Buffer;
    if (kind === "stsc") {
      chunk = newStsc;
    } else if (kind === "stco") {
      tableRelOffset = stblBodyLen + 8;
      chunk = newTable;
    } else {
      chunk = validMov.subarray(pos, pos + size);
    }
    stblParts.push(chunk);
    stblBodyLen += chunk.length;
    pos += size;
  }
  const newStbl = Buffer.concat([
    Buffer.from([0, 0, 0, 0, 0x73, 0x74, 0x62, 0x6c]),
    ...stblParts,
  ]);
  newStbl.writeUInt32BE(newStbl.length, 0);

  const delta = newStbl.length - stbl.size;
  const mov = Buffer.concat([
    validMov.subarray(0, stbl.offset),
    newStbl,
    validMov.subarray(stbl.end),
  ]);
  for (const ancestor of [moov, trak, mdia, minf]) {
    mov.writeUInt32BE(ancestor.size + delta, ancestor.offset);
  }
  return {
    mov,
    tableDataStart: stbl.offset + 8 + tableRelOffset,
    chunkCount: offsets.length,
  };
}

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "checkProResMovFast and overlayCache reject multi-chunk MOVs with corrupted middle stco/co64 offsets",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-chunk-bounds-"));
    const cacheDir = join(projectDir, ".cutroom/cache/overlays");
    const proresPath = join(projectDir, ".cutroom/prores.mov");
    const signal = new AbortController().signal;

    try {
      await mkdir(join(projectDir, ".cutroom"), { recursive: true });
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

      const layer: Overlay = {
        projectDir,
        entryFile: "index.html",
        html: `<html><body><div data-composition-id="main" data-width="64" data-height="64" data-duration="2"><div id="t" data-start="0" data-duration="1">Hi</div></div></body></html>`,
        fps: FPS,
        start: 0,
        end: 4,
        sources: {},
      };
      const baseMov = await readFile(proresPath);
      const handle = await overlayCache(layer, signal);
      await handle.save(proresPath);
      const cachedFile = join(cacheDir, `overlay-${handle.key}.mov`);

      for (const tableType of ["stco", "co64"] as const) {
        const { mov, tableDataStart, chunkCount } = buildMultiChunkProResMov(
          baseMov,
          tableType,
        );
        expect(chunkCount).toBe(4);

        // Uncorrupted 4-chunk ProRes MOV must pass fast validation and restore cleanly.
        await writeFile(cachedFile, mov);
        expect(await checkProResMovFast(cachedFile, 4)).toBe(true);
        expect(
          await (
            await overlayCache(layer, signal)
          ).restore(join(projectDir, `.cutroom/ok-${tableType}.mov`)),
        ).toBe(true);

        // Corrupt chunk index 1 (middle chunk) past EOF while leaving first and last intact.
        const pastEof = Buffer.from(mov);
        const badOffset = pastEof.length + 4096;
        if (tableType === "stco") {
          pastEof.writeUInt32BE(badOffset, tableDataStart + 8 + 1 * 4);
        } else {
          pastEof.writeBigUInt64BE(
            BigInt(badOffset),
            tableDataStart + 8 + 1 * 8,
          );
        }
        await writeFile(cachedFile, pastEof);
        expect(await checkProResMovFast(cachedFile, 4)).toBe(false);
        expect(
          await (
            await overlayCache(layer, signal)
          ).restore(join(projectDir, `.cutroom/bad-eof-${tableType}.mov`)),
        ).toBe(false);

        // Corrupt chunk index 2 so offset < fileSize but offset + chunkBytes > fileSize.
        const partialOverflow = Buffer.from(mov);
        const nearEof = partialOverflow.length - 4;
        if (tableType === "stco") {
          partialOverflow.writeUInt32BE(nearEof, tableDataStart + 8 + 2 * 4);
        } else {
          partialOverflow.writeBigUInt64BE(
            BigInt(nearEof),
            tableDataStart + 8 + 2 * 8,
          );
        }
        await writeFile(cachedFile, partialOverflow);
        expect(await checkProResMovFast(cachedFile, 4)).toBe(false);
        expect(
          await (
            await overlayCache(layer, signal)
          ).restore(join(projectDir, `.cutroom/bad-extent-${tableType}.mov`)),
        ).toBe(false);
      }
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "overlayCache invalidates freshness and keys when an internal asset symlink is repointed",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-symlink-fresh-"));
    const cacheDir = join(projectDir, ".cutroom/cache/overlays");
    const fontA = join(projectDir, "font-a.woff2");
    const fontB = join(projectDir, "font-b.woff2");
    const fontLink = join(projectDir, "font.woff2");
    const cssPath = join(projectDir, "shared.css");
    const proresPath = join(projectDir, ".cutroom/prores.mov");
    const signal = new AbortController().signal;

    try {
      await mkdir(join(projectDir, ".cutroom"), { recursive: true });
      await writeFile(fontA, "font-aaaa");
      await writeFile(fontB, "font-bbbb");
      // Give A and B identical timestamps and sizes so only realpath resolution distinguishes them.
      await utimes(fontA, 2000, 2000);
      await utimes(fontB, 2000, 2000);
      await symlink("font-a.woff2", fontLink);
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

      const layer: Overlay = {
        projectDir,
        entryFile: "index.html",
        html: `<html><head><link rel="stylesheet" href="shared.css"></head><body><div data-composition-id="main" data-width="64" data-height="64" data-duration="2"><div id="t" data-start="0" data-duration="1">Link</div></div></body></html>`,
        fps: FPS,
        start: 0,
        end: 4,
        sources: {},
      };
      await writeFile(join(projectDir, "index.html"), layer.html);

      // Key computed while font.woff2 -> font-a.woff2.
      const handleA = await overlayCache(layer, signal);

      // Repoint symlink from A to B before saving; A remains untouched on disk.
      await rm(fontLink);
      await symlink("font-b.woff2", fontLink);

      // Stale handle must refuse to save B's render under A's cache key.
      await handleA.save(proresPath);
      expect(await readdir(cacheDir)).toEqual([]);

      // Point back to A, populate cache, then repoint to B again: both stale handle
      // restore and fresh lookup must miss.
      await rm(fontLink);
      await symlink("font-a.woff2", fontLink);
      const handleA2 = await overlayCache(layer, signal);
      expect(handleA2.key).toBe(handleA.key);
      await handleA2.save(proresPath);
      expect(await readdir(cacheDir)).toEqual([`overlay-${handleA2.key}.mov`]);

      await rm(fontLink);
      await symlink("font-b.woff2", fontLink);
      expect(
        await handleA2.restore(join(projectDir, ".cutroom/stale-link.mov")),
      ).toBe(false);

      const handleB = await overlayCache(layer, signal);
      expect(handleB.key).not.toBe(handleA2.key);
      expect(
        await handleB.restore(join(projectDir, ".cutroom/fresh-b.mov")),
      ).toBe(false);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg") || !Bun.which("node"))(
  "mounted scene with external <script src> falls back to virtual-time capture and renders deterministic frames",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-ext-script-"));
    const scratch1 = `${projectDir}-scratch-1`;
    const scratch2 = `${projectDir}-scratch-2`;

    try {
      await mkdir(join(projectDir, "scenes"), { recursive: true });
      const entryHtml = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>
</head><body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0.2" class="stage">
<div id="ext-scene" class="clip" data-composition-src="scenes/anim.html" data-start="0" data-duration="0.2" data-track-index="1"></div>
</main></body></html>`;
      const sceneHtml = `<template><div data-composition-id="anim" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0.2" style="position:relative;width:100%;height:100%;">
<div id="clock" style="position:absolute;inset:0;"></div>
<script src="anim.js"></script>
</div></template>`;
      // Uses both requestAnimationFrame and Date.now(): under virtual time, Date.now()
      // starts at 0 ms and advances deterministically by frame step (~33.3 ms); without
      // virtual time, Date.now() is real epoch ms (> 1e12) and paints magenta.
      const animJs = `
        const el = document.getElementById("clock");
        function tick() {
          const now = Date.now();
          if (now > 1000000) {
            el.style.backgroundColor = "rgb(255, 0, 255)";
          } else {
            const r = Math.min(255, Math.round(now));
            el.style.backgroundColor = "rgb(" + r + ", 200, 40)";
          }
          requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      `;
      await writeFile(join(projectDir, "index.html"), entryHtml);
      await writeFile(join(projectDir, "scenes/anim.html"), sceneHtml);
      await writeFile(join(projectDir, "scenes/anim.js"), animJs);

      const runOnce = async (scratchDir: string, scenes: number) => {
        await mkdir(scratchDir, { recursive: true });
        return runNodeScript<{
          results: { path: string; start: number; reused: boolean }[];
          workerSpawns: number;
        }>(foregroundRunner, {
          projectDir,
          entryFile: "index.html",
          fps: FPS,
          cache: false,
          browsers: 1,
          sceneBrowsers: scenes,
          scratchDir,
          spans: Array.from({ length: scenes }, (_, index) => ({
            overlay: "ext-scene",
            html: entryHtml,
            sources: {},
            start: 0,
            end: 6,
            scratchDir: join(scratchDir, `overlay-${index}`),
          })),
        });
      };

      const run1 = await runOnce(scratch1, 1);
      const run2 = await runOnce(scratch2, 2);

      // Must spawn the batch worker plus a worker for each scene (did not capture on the no-virtual-time fast path).
      expect(run1.data.workerSpawns).toBe(2);
      expect(run2.data.workerSpawns).toBe(3);

      const rgba1 = await decodeRgba(run1.data.results[0]!.path, 6);
      const frameSize = WIDTH * HEIGHT * 4;
      expect(rgba1.length).toBe(6 * frameSize);
      for (const { path } of run2.data.results)
        expect((await decodeRgba(path, 6)).equals(rgba1)).toBe(true);

      // Center pixel of frame 0 vs frame 5 must reflect deterministic virtual time (green ~200, red increasing).
      const centerOffset =
        (Math.floor(HEIGHT / 2) * WIDTH + Math.floor(WIDTH / 2)) * 4;
      const f0R = rgba1[centerOffset]!;
      const f0G = rgba1[centerOffset + 1]!;
      const f0B = rgba1[centerOffset + 2]!;
      const f5Offset = 5 * frameSize + centerOffset;
      const f5R = rgba1[f5Offset]!;
      const f5G = rgba1[f5Offset + 1]!;
      const f5B = rgba1[f5Offset + 2]!;

      expect(f0G).toBeGreaterThan(180);
      expect(f0B).toBeLessThan(80);
      expect(f5G).toBeGreaterThan(180);
      expect(f5B).toBeLessThan(80);
      expect(f5R).toBeGreaterThan(f0R + 100);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(scratch1, { recursive: true, force: true });
      await rm(scratch2, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg") || !Bun.which("node"))(
  "GSAP scenes that only animate their own page share a warm worker and match drawing each in its own",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-gsap-scenes-"));
    const scratch = `${projectDir}-scratch`;
    try {
      await mkdir(join(projectDir, "scenes"), { recursive: true });
      await copyFile(
        Bun.resolveSync("gsap/dist/gsap.min.js", import.meta.dir),
        join(projectDir, "scenes/gsap.min.js"),
      );
      const names = ["one", "two", "three"];
      for (const [index, name] of names.entries())
        await writeFile(
          join(projectDir, `scenes/${name}.html`),
          `<template><div data-composition-id="${name}" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0.4" style="position:relative;width:100%;height:100%;">
<div class="box" style="position:absolute;left:10px;top:${10 + index * 20}px;width:40px;height:30px;background:rgb(${200 - index * 60}, 90, 40);"></div>
<script src="gsap.min.js"></script>
<script>
window.__timelines = window.__timelines || {};
const tl = gsap.timeline({ paused: true });
gsap.set(".box", { opacity: 0.4 });
tl.to(".box", { x: 90, rotation: 30, opacity: 1, duration: 0.4, ease: "power2.out" }, 0);
window.__timelines["${name}"] = tl;
</script></div></template>`,
        );
      await writeFile(join(projectDir, "index.html"), "<main></main>");
      const frames = 12;
      const draw = (name: string, cache: boolean, sceneBrowsers: number) =>
        runNodeScript<{
          results: { path: string }[];
          workerSpawns: number;
        }>(foregroundRunner, {
          projectDir,
          entryFile: "index.html",
          fps: FPS,
          cache,
          browsers: 1,
          sceneBrowsers,
          scratchDir: join(scratch, name),
          spans: names.map((scene, index) => ({
            overlay: scene,
            html: `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><style>html, body { margin: 0; }</style></head><body><main data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="1.2" style="position:relative;width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;">
<div id="${scene}" class="clip" data-composition-src="scenes/${scene}.html" data-start="${index * 0.4}" data-duration="0.4" data-track-index="1"></div>
</main></body></html>`,
            sources: {},
            start: index * frames,
            end: (index + 1) * frames,
            scratchDir: join(scratch, name, scene),
          })),
        });
      await mkdir(scratch, { recursive: true });
      const alone = await draw("alone", false, 1);
      const shared = await draw("shared", true, 1);
      // Without the cache nothing has checked the scripts, so each scene gets its own worker.
      expect(alone.data.workerSpawns).toBe(4);
      expect(shared.data.workerSpawns).toBe(1);
      for (const [index, { path }] of shared.data.results.entries()) {
        const drawn = await decodeRgba(path, frames);
        expect(
          drawn.equals(
            await decodeRgba(alone.data.results[index]!.path, frames),
          ),
        ).toBe(true);
        const size = WIDTH * HEIGHT * 4;
        expect(drawn.subarray(0, size).equals(drawn.subarray(-size))).toBe(
          false,
        );
      }
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(scratch, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!browserExecutable() || !Bun.which("ffmpeg") || !Bun.which("node"))(
  "mounted scene with internal data-cutroom-adjustment layer falls back so its grade applies",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-scene-grade-"));
    const scratch = `${projectDir}-scratch`;

    try {
      await mkdir(join(projectDir, "scenes"), { recursive: true });
      const entryHtml = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>
</head><body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0.2" class="stage">
<div id="graded-scene" class="clip" data-composition-src="scenes/graded.html" data-start="0" data-duration="0.2" data-track-index="1"></div>
</main></body></html>`;
      // Script-free mounted scene: bright red box on track 0 desaturated to grayscale
      // by an internal data-cutroom-adjustment layer on track 1.
      const sceneHtml = `<template><div data-composition-id="graded" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0.2" style="position:relative;width:100%;height:100%;">
<div id="swatch" class="clip" data-start="0" data-duration="0.2" data-track-index="0" style="position:absolute;inset:0;background:#e03030;"></div>
<div id="grade" class="clip" data-start="0" data-duration="0.2" data-track-index="1" data-cutroom-adjustment data-color-grading='{"adjust":{"saturation":-1}}'></div>
</div></template>`;
      await writeFile(join(projectDir, "index.html"), entryHtml);
      await writeFile(join(projectDir, "scenes/graded.html"), sceneHtml);
      await mkdir(scratch, { recursive: true });

      const run = await runNodeScript<{
        results: { path: string; start: number; reused: boolean }[];
        workerSpawns: number;
      }>(foregroundRunner, {
        projectDir,
        entryFile: "index.html",
        fps: FPS,
        cache: false,
        browsers: 1,
        sceneBrowsers: 1,
        scratchDir: scratch,
        spans: [
          {
            overlay: "graded-scene",
            html: entryHtml,
            sources: {},
            start: 0,
            end: 4,
            scratchDir: join(scratch, "overlay-0"),
          },
        ],
      });

      // Must fall back from the batch worker (adjustment=false) to the standard worker (adjustment=true).
      expect(run.data.workerSpawns).toBe(2);

      const rgba = await decodeRgba(run.data.results[0]!.path, 4);
      const frameSize = WIDTH * HEIGHT * 4;
      expect(rgba.length).toBe(4 * frameSize);

      // Center pixel must be desaturated grayscale (not ungraded red #e03030).
      const centerOffset =
        frameSize +
        (Math.floor(HEIGHT / 2) * WIDTH + Math.floor(WIDTH / 2)) * 4;
      const r = rgba[centerOffset]!;
      const g = rgba[centerOffset + 1]!;
      const b = rgba[centerOffset + 2]!;
      const a = rgba[centerOffset + 3]!;
      expect(a).toBeGreaterThan(240);
      expect(Math.abs(r - g)).toBeLessThan(15);
      expect(Math.abs(g - b)).toBeLessThan(15);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(scratch, { recursive: true, force: true });
    }
  },
  90_000,
);
