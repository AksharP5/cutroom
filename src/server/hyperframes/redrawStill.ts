import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { projectStatePath } from "../projects/path.ts";
import { launchCaptureBrowser } from "./captureBrowser.ts";

const MAX_CACHE_BYTES = 2_000_000_000;

/** The picture as the browser paints it: upright, in the page's colours, without its profile. */
async function paint(data: string) {
  const blob = await (await fetch(data)).blob();
  const image = await createImageBitmap(blob);
  const { width, height } = image;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(image, 0, 0);
  const { data: pixels } = context.getImageData(0, 0, width, height);
  let translucent = false;
  for (let at = 3; at < pixels.length && !translucent; at += 4)
    translucent = pixels[at] !== 255;
  const painted = await canvas.convertToBlob({ type: "image/png" });
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(painted);
  });
  return { png: url.slice(url.indexOf(",") + 1), translucent };
}

async function prune(dir: string) {
  const files = await Promise.all(
    (await readdir(dir)).map(async (name) => {
      const path = join(dir, name);
      const { size, mtimeMs } = await lstat(path);
      return { path, size, mtimeMs };
    }),
  );
  let bytes = 0;
  for (const { path, size } of files.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    bytes += size;
    if (bytes > MAX_CACHE_BYTES) await rm(path, { force: true });
  }
}

/**
 * Redraws pictures FFmpeg would show in other colours or on their side, such as a phone photo with
 * a colour profile, as plain PNGs. Each is kept in the project, so only its first export waits.
 */
export function stillPainter(projectDir: string, signal?: AbortSignal) {
  let browser: ReturnType<typeof launchCaptureBrowser> | undefined;
  return {
    async paint(bytes: Buffer) {
      const dir = await projectStatePath(
        { path: projectDir },
        ".cutroom/cache/stills",
        true,
      );
      const key = createHash("sha256").update(bytes).digest("hex");
      for (const translucent of [false, true]) {
        const path = join(dir, `${key}${translucent ? "-clear" : ""}.png`);
        const info = await lstat(path).catch(() => undefined);
        if (!info?.isFile() || !info.size) continue;
        const now = new Date();
        await utimes(path, now, now).catch(() => {});
        return { path, translucent };
      }
      signal?.throwIfAborted();
      const page = await (
        await (browser ??= launchCaptureBrowser())
      ).browser.newPage();
      try {
        const { png, translucent } = await page.evaluate(
          paint,
          `data:application/octet-stream;base64,${bytes.toString("base64")}`,
        );
        const path = join(dir, `${key}${translucent ? "-clear" : ""}.png`);
        await mkdirWithinProjectAsync(projectDir, dir);
        const temporary = join(dir, `${randomUUID()}.tmp`);
        await writeFile(temporary, Buffer.from(png, "base64"));
        await rename(temporary, path);
        await prune(dir);
        return { path, translucent };
      } finally {
        await page.close().catch(() => {});
      }
    },
    async close() {
      await (await browser?.catch(() => undefined))?.close();
    },
  };
}
