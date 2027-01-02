/**
 * Draws the Library's frames ahead of time, from the registry release Cutroom pins, so the app
 * never runs an item's code to make a poster. For every item that can play here it samples the
 * middle third of the item and keeps the frame where the most of its graphic shows: that second
 * is where the playhead waits after placing it, and for items the registry gives no poster, the
 * frame is kept as `src/server/library/posters/<name>.webp`, cropped to the graphic so a lower third
 * reads at row size.
 *
 * Run it again whenever LIBRARY_RELEASE changes:
 *   bun scripts/draw-library-posters.ts
 * It downloads the release into a temporary data folder and draws in the same isolated capture
 * page frame captures use. Items that need WebGPU (shader scenes) draw nothing and keep the plain
 * row. Items that bundle pictures or video get no poster either: those files may be photos or
 * artwork the registry's license does not cover, and posters ship with Cutroom. Pass
 * `--only name,name` to redraw some items into the existing manifest.
 */
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Hono } from "hono";
import type { Page } from "puppeteer-core";
import { COMPONENT_SECONDS } from "../src/shared/library";
import { HttpError } from "../src/shared/errors";
import { launchCaptureBrowser } from "../src/server/hyperframes/captureBrowser";
import { isolateCapturePage } from "../src/server/hyperframes/isolation";
import { createLibraryPreviews } from "../src/server/library/preview";
import {
  LIBRARY_POSTERS,
  LIBRARY_RELEASE,
  LibraryFramesSchema,
  createLibrary,
} from "../src/server/library/registry";

/** Twice the row's thumbnail on a high-density screen, at the item's shape. */
const POSTER_WIDTH = 320;
/** Frames are drawn larger than the poster, so a crop around a small graphic stays sharp. */
const DRAW_WIDTH = 960;
/** The smallest part of the frame a poster shows, as a fraction of its width. */
const MIN_CROP = 0.3;
/** Frames sampled across the middle third of each item. */
const SAMPLES = 9;
/** A frame this close to the brightest counts as fully on; the middle of those is kept. */
const PLATEAU = 0.97;
const READY_MS = 15_000;
/** An item whose page stops answering is given up on, so it never holds up the rest. */
const ITEM_MS = 60_000;
const PAGES = 4;
/** Files whose pictures a poster would carry into Cutroom's own repository and app. */
const PICTURE_FILE = /\.(png|jpe?g|webp|gif|avif|svg|mp4|webm|mov|m4v)$/i;

interface PosterWindow {
  __renderReady?: boolean;
  __hfStartupError?: string;
  __player?: { renderSeek(time: number): void };
  __hfWaitForSeekCompletion?: () => Promise<void>;
}

const { values } = parseArgs({ options: { only: { type: "string" } } });
const only = values.only ? new Set(values.only.split(",")) : null;

async function ffmpeg(args: string[], input: Uint8Array) {
  const child = Bun.spawn(["ffmpeg", "-v", "error", "-i", "pipe:0", ...args], {
    stdin: input,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`ffmpeg: ${error}`);
  return new Uint8Array(output);
}

type Box = { left: number; top: number; right: number; bottom: number };

/**
 * Pixels that differ from the preview's black background, on a small grey copy, and the box
 * around them as fractions of the frame.
 */
async function lit(png: Uint8Array) {
  const grey = await ffmpeg(
    ["-vf", "scale=160:-2", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"],
    png,
  );
  const width = 160;
  const height = grey.length / width;
  const box: Box = { left: 1, top: 1, right: 0, bottom: 0 };
  let count = 0;
  grey.forEach((value, index) => {
    if (value <= 24) return;
    count++;
    const x = index % width;
    const y = Math.floor(index / width);
    box.left = Math.min(box.left, x / width);
    box.top = Math.min(box.top, y / height);
    box.right = Math.max(box.right, (x + 1) / width);
    box.bottom = Math.max(box.bottom, (y + 1) / height);
  });
  return { count, box };
}

/**
 * The part of the frame a 40 px row thumbnail shows: the graphic with a margin, at the frame's
 * shape, so a lower third in a corner reads as itself instead of a speck on black.
 */
function framing({ left, top, right, bottom }: Box) {
  const margin = 0.25;
  let width = Math.max(MIN_CROP, (right - left) * (1 + 2 * margin));
  let height = (bottom - top) * (1 + 2 * margin);
  // Same shape as the frame: grow whichever side is short.
  if (height > width) width = height;
  height = width = Math.min(1, width);
  const centre = (from: number, to: number, size: number) =>
    Math.max(0, Math.min(1 - size, (from + to) / 2 - size / 2));
  return {
    x: centre(left, right, width),
    y: centre(top, bottom, height),
    size: width,
  };
}

async function drawItem(
  page: Page,
  url: string,
  size: { width: number; height: number },
  seconds: number,
) {
  const assets = new URL(url);
  assets.pathname = assets.pathname.replace(/[^/]+\/[^/]+\/$/, "");
  await isolateCapturePage(page, assets.href);
  await page.setViewport({
    ...size,
    deviceScaleFactor: DRAW_WIDTH / size.width,
  });
  await page.goto(url, { waitUntil: "load", timeout: READY_MS });
  await page.waitForFunction(
    () => {
      const preview = window as PosterWindow;
      return (
        typeof preview.__hfStartupError === "string" ||
        (preview.__renderReady === true && !!preview.__player)
      );
    },
    { timeout: READY_MS },
  );
  const frames: {
    at: number;
    png: Uint8Array;
    lit: Awaited<ReturnType<typeof lit>>;
  }[] = [];
  for (let sample = 0; sample < SAMPLES; sample++) {
    const at =
      Math.round(
        (seconds / 3 + (seconds / 3) * (sample / (SAMPLES - 1))) * 100,
      ) / 100;
    await page.evaluate(async (time: number) => {
      const preview = window as PosterWindow;
      if (typeof preview.__hfStartupError === "string")
        throw new Error(preview.__hfStartupError);
      document.querySelectorAll("audio,video").forEach((media) => {
        if (media instanceof HTMLMediaElement) media.muted = true;
      });
      preview.__player?.renderSeek(time);
      await preview.__hfWaitForSeekCompletion?.();
      await document.fonts.ready;
      await new Promise((painted) =>
        requestAnimationFrame(() => requestAnimationFrame(painted)),
      );
    }, at);
    const png = await page.screenshot({ type: "png" });
    frames.push({ at, png, lit: await lit(png) });
  }
  const most = Math.max(...frames.map((frame) => frame.lit.count));
  if (most === 0) return null;
  const on = frames.filter((frame) => frame.lit.count >= most * PLATEAU);
  return on[Math.floor((on.length - 1) / 2)]!;
}

const dataDir = await mkdtemp(join(tmpdir(), "cutroom-library-posters-"));
const library = createLibrary({ dataDir });
const app = new Hono();
app.onError((error, c) =>
  c.text(error.message, error instanceof HttpError ? error.status : 500),
);
app.route("/api", createLibraryPreviews(library));
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
const capture = await launchCaptureBrowser();
const manifestPath = join(LIBRARY_POSTERS, "frames.json");
const previous = LibraryFramesSchema.parse(await Bun.file(manifestPath).json());
const kept =
  only && previous.release === LIBRARY_RELEASE.version ? previous.items : {};
const items: Record<string, { at: number; poster?: boolean }> = { ...kept };
const failed: string[] = [];

try {
  const { items: catalog } = await library.catalog();
  const queue = catalog.filter(
    (entry) =>
      !library.describe(entry, false).disabled &&
      (!only || only.has(entry.name)),
  );
  let done = 0;
  const worker = async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      const size = entry.dimensions ?? { width: 1920, height: 1080 };
      const seconds = entry.duration ?? COMPONENT_SECONDS;
      // Its own window, so a background tab never pauses its animation frames.
      const page = await capture.browser.newPage({ type: "window" });
      try {
        const response = await app.request(
          `/api/cutroom/library/${entry.name}/preview?width=${size.width}&height=${size.height}`,
        );
        const location = response.headers.get("location");
        if (!location) throw new Error(await response.text());
        const frame = await Promise.race([
          drawItem(page, `${server.url.origin}${location}`, size, seconds),
          Bun.sleep(ITEM_MS).then(() => {
            throw new Error("Its page stopped answering.");
          }),
        ]);
        delete items[entry.name];
        if (!frame) {
          failed.push(`${entry.name}: nothing drawn`);
          continue;
        }
        const poster =
          !entry.preview?.poster &&
          !entry.files.some((file) => PICTURE_FILE.test(file.target));
        if (poster)
          await writeFile(
            join(LIBRARY_POSTERS, `${entry.name}.webp`),
            await ffmpeg(
              [
                "-vf",
                (({ x, y, size }) =>
                  `crop=iw*${size}:ih*${size}:iw*${x}:ih*${y},scale=${POSTER_WIDTH}:-2`)(
                  framing(frame.lit.box),
                ),
                "-c:v",
                "libwebp",
                "-quality",
                "72",
                "-compression_level",
                "6",
                "-map_metadata",
                "-1",
                "-f",
                "webp",
                "pipe:1",
              ],
              frame.png,
            ),
          );
        items[entry.name] = { at: frame.at, ...(poster && { poster }) };
      } catch (error) {
        delete items[entry.name];
        failed.push(
          `${entry.name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
        );
      } finally {
        await Promise.race([page.close().catch(() => {}), Bun.sleep(5_000)]);
        console.log(`${++done} ${entry.name}`);
      }
    }
  };
  await Promise.all(Array.from({ length: PAGES }, worker));

  // Posters of items no longer drawn go, so the folder holds only what the manifest names.
  for (const file of await readdir(LIBRARY_POSTERS))
    if (
      file.endsWith(".webp") &&
      !items[file.slice(0, -".webp".length)]?.poster
    )
      await rm(join(LIBRARY_POSTERS, file));
  const sorted = Object.fromEntries(
    Object.entries(items).sort(([a], [b]) => a.localeCompare(b)),
  );
  await writeFile(
    manifestPath,
    `${JSON.stringify({ release: LIBRARY_RELEASE.version, items: sorted }, null, 2)}\n`,
  );
  console.log(
    `${Object.keys(sorted).length} items drawn, ${Object.values(sorted).filter((item) => item.poster).length} posters kept.`,
  );
  if (failed.length) console.log(`Not drawn:\n${failed.join("\n")}`);
} finally {
  await capture.close();
  await server.stop(true);
  await rm(dataDir, { recursive: true, force: true });
}
