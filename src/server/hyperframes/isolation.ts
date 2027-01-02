import type { Page } from "puppeteer-core";

/** Explicit asset URLs also work when sandboxing gives the document an opaque origin. */
export function previewPolicy(assets: string) {
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    // HyperFrames loads its compressor, limiter, gate and bitcrush worklets from a data: module.
    // Inline scripts and eval already run here, so data: grants the document nothing new.
    `script-src 'unsafe-inline' 'unsafe-eval' data: ${assets}`,
    `style-src 'unsafe-inline' ${assets}`,
    `img-src data: blob: ${assets}`,
    `media-src data: blob: ${assets}`,
    `font-src data: ${assets}`,
    // A page fetches data: and blob: URLs it wrote itself, as 3D model loaders do with textures.
    `connect-src data: blob: ${assets}`,
    `base-uri ${assets}`,
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
  ].join("; ");
}

/** Headless pages also block navigation, redirects, and requests made outside CSP fetch directives. */
export async function isolateCapturePage(page: Page, assets: string) {
  const base = new URL(assets);
  // Through OpenGL, a GPU is only offered to pages that ask for WebGPU's compatibility mode.
  // That mode lacks some features, so a drawing it refuses fails the seek instead of going missing.
  await page.evaluateOnNewDocument(() => {
    const { gpu } = navigator;
    if (!gpu) return;
    const requestAdapter = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (options) => {
      const offered = await requestAdapter(options);
      if (offered?.features.has("core-features-and-limits") === true) {
        if (!offered.info.isFallbackAdapter) return offered;
      }
      const compatible: GPURequestAdapterOptions & { featureLevel: string } = {
        ...options,
        featureLevel: "compatibility",
      };
      const adapter = (await requestAdapter(compatible)) ?? offered;
      if (!adapter || adapter.info.isFallbackAdapter) return offered;
      const requestDevice = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (descriptor) => {
        const device = await requestDevice(descriptor);
        const refused = new Promise<never>((_, reject) => {
          device.addEventListener("uncapturederror", ({ error }) =>
            reject(new Error(`WebGPU: ${error.message}`)),
          );
        });
        refused.catch(() => {});
        window.addEventListener("hf-seek", (event) => {
          if (!(event instanceof CustomEvent)) return;
          event.detail.waitUntil(
            Promise.race([device.queue.onSubmittedWorkDone(), refused]),
          );
        });
        return device;
      };
      return adapter;
    };
  });
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (request.isInterceptResolutionHandled()) return;
    const url = new URL(request.url());
    const allowed =
      (url.origin === base.origin &&
        url.pathname.startsWith(base.pathname) &&
        ["GET", "HEAD"].includes(request.method())) ||
      (!request.isNavigationRequest() &&
        ["data:", "blob:"].includes(url.protocol));
    void (allowed ? request.continue() : request.abort("blockedbyclient"));
  });
}

const silenced = new WeakSet<Page>();

/**
 * Stops the page fetching sound once it draws frames. The page that read the film's length can go
 * on to capture it, and each sound it reached downloaded its whole file into the browser's memory.
 * Sound is mixed from the files, never from the page.
 */
export async function holdCaptureSound(page: Page) {
  if (silenced.has(page)) return;
  silenced.add(page);
  await page.evaluate(() => {
    (window as Window & { __HF_HOLD_AUDIO?: boolean }).__HF_HOLD_AUDIO = true;
    for (const audio of document.querySelectorAll("audio")) {
      audio.preload = "none";
      const src = audio.getAttribute("src");
      if (src === null) continue;
      // Setting the source again ends a download in flight, which preload none alone does not.
      audio.removeAttribute("src");
      audio.setAttribute("src", src);
    }
  });
}
