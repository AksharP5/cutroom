import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { launchCaptureBrowser } from "../hyperframes/captureBrowser";
import { isolateCapturePage } from "../hyperframes/isolation";

/** Twice the row's thumbnail on a high-density screen, at the frame's shape. */
const POSTER_WIDTH = 320;
/** Long enough for a burst of rows coming into view; then the browser's memory is given back. */
const IDLE_MS = 30_000;
const READY_MS = 15_000;

interface PosterWindow {
  __renderReady?: boolean;
  __hfStartupError?: string;
  __player?: { renderSeek(time: number): void };
}

/**
 * Draws Library posters for items the registry gives none: one still from the item's preview,
 * at its middle, in a capture page that may load only that preview's own files, so nothing
 * reaches the network. One poster draws at a time, so a long list never competes with the
 * editor, and the browser closes when no poster has been asked for in a while.
 */
export function createPosterRenderer() {
  let browser: ReturnType<typeof launchCaptureBrowser> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let queue = Promise.resolve();

  const getBrowser = () =>
    (browser ??= launchCaptureBrowser().then(
      (instance) => {
        void instance.closed
          .finally(() => (browser = undefined))
          .catch(() => {});
        return instance;
      },
      (error: unknown) => {
        browser = undefined;
        throw error;
      },
    ));

  async function draw(
    previewUrl: string,
    size: { width: number; height: number },
    seconds: number,
    path: string,
  ) {
    const { browser: instance } = await getBrowser();
    // Its own window, so a background tab never pauses its animation frames.
    const page = await instance.newPage({ type: "window" });
    try {
      const assets = new URL(previewUrl);
      assets.pathname = assets.pathname.replace(/[^/]+\/[^/]+\/$/, "");
      await isolateCapturePage(page, assets.href);
      await page.setViewport({
        ...size,
        deviceScaleFactor: POSTER_WIDTH / size.width,
      });
      await page.goto(previewUrl, { waitUntil: "load", timeout: READY_MS });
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
      await page.evaluate(async (time: number) => {
        const preview = window as PosterWindow;
        if (typeof preview.__hfStartupError === "string")
          throw new Error(preview.__hfStartupError);
        document.querySelectorAll("audio,video").forEach((media) => {
          if (media instanceof HTMLMediaElement) media.muted = true;
        });
        preview.__player?.renderSeek(time);
        await document.fonts.ready;
        await new Promise((painted) =>
          requestAnimationFrame(() => requestAnimationFrame(painted)),
        );
      }, seconds);
      const image = await page.screenshot({ type: "jpeg", quality: 80 });
      await mkdir(dirname(path), { recursive: true });
      const partial = `${path}.${crypto.randomUUID()}.part`;
      await writeFile(partial, image);
      await rename(partial, path);
    } finally {
      await page.close().catch(() => {});
    }
  }

  return {
    /** Draws the poster into `path`, after any poster already drawing. */
    render(
      previewUrl: string,
      size: { width: number; height: number },
      seconds: number,
      path: string,
    ) {
      const done = queue.then(() => {
        clearTimeout(idle);
        return draw(previewUrl, size, seconds, path);
      });
      queue = done
        .catch(() => {})
        .finally(() => {
          idle = setTimeout(() => void this.close(), IDLE_MS);
          idle.unref();
        });
      return done;
    },
    async close() {
      clearTimeout(idle);
      const current = browser;
      browser = undefined;
      if (current) await (await current).close().catch(() => {});
    },
  };
}
export type PosterRenderer = ReturnType<typeof createPosterRenderer>;
