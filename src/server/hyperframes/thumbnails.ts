// Preview capture follows the Apache-2.0 HyperFrames Studio vite.browser.ts and vite.thumbnail.ts.
// https://github.com/heygen-com/hyperframes/tree/v0.9.26/packages/studio
import {
  createProjectSignatureAsync,
  getElementScreenshotClip,
  thumbnailDeviceScaleFactor,
} from "@hyperframes/studio-server";
import type { StudioApiAdapter } from "@hyperframes/studio-server";
import { pollSubCompositionTimelines } from "@hyperframes/engine";
import type { DiagnosticWindow } from "./diagnostics";
import type { Page } from "puppeteer-core";
import { studioMotionScript } from "./render";
import { isolateCapturePage } from "./isolation";
import { launchCaptureBrowser } from "./captureBrowser";

// Change this when Cutroom draws frames differently. A new HyperFrames release does it by itself.
export const thumbnailRendererVersion = "capture-provenance-v12";

type ThumbnailOptions = Parameters<
  NonNullable<StudioApiAdapter["generateThumbnail"]>
>[0] & {
  /** Without the page behind the scene, which an edit that mounts it does not show. */
  mounted?: boolean;
};

type PageOptions = Pick<
  ThumbnailOptions,
  | "project"
  | "compPath"
  | "previewUrl"
  | "seekTime"
  | "width"
  | "height"
  | "outputWidth"
  | "outputHeight"
  | "signal"
  | "mounted"
> & {
  /** Reads only where things are on the page, so its videos need not show their frames. */
  layoutOnly?: boolean;
};

interface PreviewWindow extends DiagnosticWindow {
  __cutroomSeekFrame?: (time: number) => Promise<void>;
  __cutroomLayOutFrame?: (time: number) => Promise<void>;
  __renderReady?: boolean;
  __hfStartupError?: string;
  __hfStudioMotionApply?: () => number;
}

/** Long enough to cover an agent's burst of frame checks, short enough to free the page's decoders. */
const idlePageTimeout = 30_000;

/** A scene that never registers its timeline is captured as it stands after this. */
const sceneBuildTimeout = 5000;

/** A loaded composition page and the project signature its compiled preview was built from. */
interface LoadedPage {
  page: Page;
  previewUrl: string;
  viewport: string;
  signature: string;
}

/**
 * One browser is reused; each capture owns an isolated, cancellable page. The last
 * successful page stays loaded so the next frame only seeks, but it is reused only
 * while the project on disk still has the signature its preview was compiled from.
 */
export function createThumbnailRenderer() {
  let browser: ReturnType<typeof launchCaptureBrowser> | undefined;
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;
  let releasing: Promise<void> | undefined;
  let capturing = 0;
  let idle:
    { loaded: LoadedPage; timer: ReturnType<typeof setTimeout> } | undefined;
  const takeIdle = () => {
    const current = idle;
    if (!current) return undefined;
    clearTimeout(current.timer);
    idle = undefined;
    return current.loaded;
  };
  // At most one page is kept, so memory stays at one loaded composition.
  const keepIdle = (loaded: LoadedPage) => {
    void takeIdle()
      ?.page.close()
      .catch(() => {});
    const timer = setTimeout(() => {
      if (idle?.loaded === loaded)
        void takeIdle()
          ?.page.close()
          .catch(() => {});
    }, idlePageTimeout);
    timer.unref();
    idle = { loaded, timer };
  };
  const getBrowser = () => {
    if (browser) return browser;
    // A released browser can still be closing when the next one starts.
    const forget = () => {
      if (browser !== started) return;
      browser = undefined;
      takeIdle();
    };
    const started = (async () => {
      const instance = await launchCaptureBrowser(shutdown.signal);
      void instance.closed
        .finally(forget)
        .catch((error: unknown) =>
          console.error("Capture cleanup failed:", error),
        );
      return instance;
    })().catch((error: unknown) => {
      forget();
      throw error;
    });
    browser = started;
    return started;
  };

  /** Reads the composition at `seekTime` once its page is loaded, seeked and painted. */
  const onPage = async <T>(
    options: PageOptions,
    read: (page: Page) => Promise<T>,
  ): Promise<T | null> => {
    if (closing || options.signal.aborted) return null;
    capturing++;
    const viewport = JSON.stringify([
      options.width,
      options.height,
      thumbnailDeviceScaleFactor(options),
      options.mounted,
      options.layoutOnly,
    ]);
    let page: Page | undefined;
    let loaded: LoadedPage | undefined;
    const abort = () => {
      void page?.close().catch(() => {});
    };
    options.signal.addEventListener("abort", abort, { once: true });
    try {
      // Take the idle page before any await so concurrent captures never share it.
      const candidate = takeIdle();
      if (candidate) {
        page = candidate.page;
        const reusable =
          candidate.previewUrl === options.previewUrl &&
          candidate.viewport === viewport &&
          candidate.signature ===
            (await createProjectSignatureAsync(options.project.dir));
        if (reusable) loaded = candidate;
        else {
          page = undefined;
          await candidate.page.close().catch(() => {});
        }
      }
      if (closing || options.signal.aborted) return null;
      if (!page) {
        const { browser: instance } = await getBrowser();
        if (closing || options.signal.aborted) return null;
        // Headless tabs share one window and pause animation frames in all but the newest,
        // so a kept page and a concurrent capture each need their own window.
        page = await instance.newPage({ type: "window" });
        const assets = new URL(options.previewUrl);
        const prefix = assets.pathname.match(/^\/api\/isolated\/[\w-]+\//)?.[0];
        if (!prefix)
          throw new Error("Frame capture requires an isolated preview URL.");
        assets.pathname = prefix;
        await isolateCapturePage(page, assets.href);
        await page.setViewport({
          width: options.width,
          height: options.height,
          deviceScaleFactor: thumbnailDeviceScaleFactor(options),
        });
        const response = await page.goto(options.previewUrl, {
          // Seek, fonts, and paint below own visual readiness. Background requests
          // must not hold this capture and every note behind it in the shared queue.
          waitUntil: "load",
          timeout: 20_000,
        });
        // A timeline renamed or removed as the capture started never becomes ready; waiting
        // for it would hold every capture behind it.
        if (response && response.status() >= 400)
          throw new Error(
            `${options.compPath} could not be previewed (${response.status()}).`,
          );
      }
      await page.evaluate(async (composition: string) => {
        const preview = window as PreviewWindow;
        // Load can precede authored scripts, sub-compositions, and buildReady.
        // Ready scenes avoid a separate polling/protocol setup altogether.
        const ready = () =>
          Boolean(preview.__cutroomReadDiagnostics?.().length) ||
          typeof preview.__hfStartupError === "string" ||
          (preview.__renderReady === true &&
            typeof preview.__cutroomSeekFrame === "function");
        if (!ready()) {
          await new Promise<void>((resolve, reject) => {
            let frame = 0;
            const timeout = setTimeout(() => {
              cancelAnimationFrame(frame);
              reject(
                new Error(
                  `HyperFrames readiness for "${composition}" did not complete within 20 s.`,
                ),
              );
            }, 20_000);
            const check = () => {
              if (!ready()) {
                frame = requestAnimationFrame(check);
                return;
              }
              clearTimeout(timeout);
              resolve();
            };
            frame = requestAnimationFrame(check);
          });
        }
        const diagnostics = preview.__cutroomReadDiagnostics?.() ?? [];
        if (diagnostics.length)
          throw new Error(
            diagnostics
              .map(({ file, message }) => `${file}: ${message}`)
              .join("\n"),
          );
        if (typeof preview.__hfStartupError === "string")
          throw new Error(preview.__hfStartupError);
      }, options.compPath);
      // A scene that loads its pictures first builds itself after the page is ready.
      if (!loaded) await pollSubCompositionTimelines(page, sceneBuildTimeout);
      const seeked = await page.evaluate(
        async (time: number, layoutOnly: boolean) => {
          const preview = window as PreviewWindow;
          document.body.style.margin = "0";
          document.body.style.overflow = "hidden";
          document.querySelectorAll("audio,video").forEach((media) => {
            if (media instanceof HTMLMediaElement) media.muted = true;
          });
          // A failed seek answers with its message, so the caller's error carries no page stack.
          const seek = layoutOnly
            ? preview.__cutroomLayOutFrame
            : preview.__cutroomSeekFrame;
          const failure = await seek?.(time).then(
            () => null,
            (error: unknown) =>
              error instanceof Error ? error.message : String(error),
          );
          if (failure) return { failure };
          await document.fonts.ready;
          // The preview route stamps the signature it compiled this document from.
          return {
            signature: document
              .querySelector('meta[name="hyperframes-project-signature"]')
              ?.getAttribute("content"),
          };
        },
        options.seekTime,
        !!options.layoutOnly,
      );
      if ("failure" in seeked) throw new Error(seeked.failure);
      const { signature } = seeked;
      // The motion script wraps seeking and exposes a re-apply hook, so a loaded page keeps it.
      const content = loaded
        ? null
        : await studioMotionScript(options.project.dir, options.compPath);
      if (content) await page.addScriptTag({ content });
      if (options.mounted && !loaded)
        await page.addStyleTag({
          content: "html, body { background: transparent !important; }",
        });
      await page.evaluate(async () => {
        const preview = window as PreviewWindow;
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
        preview.__hfStudioMotionApply?.();
        const diagnostics = preview.__cutroomReadDiagnostics?.() ?? [];
        if (diagnostics.length)
          throw new Error(
            diagnostics
              .map(({ file, message }) => `${file}: ${message}`)
              .join("\n"),
          );
      });
      if (closing || options.signal.aborted) return null;
      const result = await read(page);
      // The route stamps the signature before the compiler reads the files, so an edit
      // landing mid-build leaves a stale stamp. Keep the page only if the files still match it.
      loaded ??=
        signature &&
        signature === (await createProjectSignatureAsync(options.project.dir))
          ? { page, previewUrl: options.previewUrl, viewport, signature }
          : undefined;
      return result;
    } catch (error) {
      loaded = undefined;
      if (closing || options.signal.aborted) return null;
      throw error;
    } finally {
      options.signal.removeEventListener("abort", abort);
      // Failures, diagnostics, and cancellation discard the page instead of keeping it.
      if (loaded && !closing && !options.signal.aborted) keepIdle(loaded);
      else await page?.close().catch(() => {});
      capturing--;
    }
  };

  return {
    onPage,
    capture: (options: ThumbnailOptions): Promise<Buffer | null> =>
      onPage(options, async (page) => {
        const clip = options.selector
          ? await page.evaluate(
              getElementScreenshotClip,
              options.selector,
              options.selectorIndex,
            )
          : undefined;
        const image = await page.screenshot(
          options.format === "png"
            ? {
                type: "png",
                omitBackground: options.mounted,
                ...(clip ? { clip } : {}),
              }
            : { type: "jpeg", quality: 80, ...(clip ? { clip } : {}) },
        );
        return Buffer.from(image);
      }),
    /** Closes the browser unless a capture is using it; the next capture starts another. */
    async release() {
      if (closing || capturing || !browser) return releasing;
      const current = browser;
      browser = undefined;
      takeIdle();
      releasing = current
        .then((instance) => instance.close())
        .catch((error: unknown) =>
          console.error("Capture cleanup failed:", error),
        );
      return releasing;
    },
    close() {
      closing ??= (async () => {
        shutdown.abort();
        await releasing;
        // The browser owner can stop a frozen tab. Waiting for page.close() first cannot.
        takeIdle();
        // The pending capture owns launch errors. A live browser must still close.
        const instance = await browser?.catch(() => undefined);
        await instance?.close();
      })();
      return closing;
    },
  };
}
