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

/** The box an SVG is drawn to fit inside, or to fill. */
export type VectorSize = { fills: boolean; width: number; height: number };
/** The longest side an SVG is drawn at. A larger one is enlarged from there. */
const MAX_VECTOR_SIDE = 8192;

/** The picture as the browser paints it: upright, in the page's colours, without its profile. */
async function paint(data: string, vector: VectorSize | null, longest: number) {
  const open = async () => {
    if (!vector) return createImageBitmap(await (await fetch(data)).blob());
    const image = new Image();
    image.src = data;
    await image.decode();
    return image;
  };
  const image = await open();
  let { width, height } = image;
  if (vector) {
    if (!width || !height) throw new Error("The SVG has no size.");
    const across = vector.width / width;
    const down = vector.height / height;
    const scale = Math.min(
      (vector.fills ? Math.max : Math.min)(across, down),
      longest / Math.max(width, height),
    );
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(image, 0, 0, width, height);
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
    async paint(bytes: Buffer, vector?: VectorSize) {
      const dir = await projectStatePath(
        { path: projectDir },
        ".cutroom/cache/stills",
        true,
      );
      const key = createHash("sha256")
        .update(vector ? JSON.stringify(vector) : "")
        .update(bytes)
        .digest("hex");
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
          `data:${vector ? "image/svg+xml" : "application/octet-stream"};base64,${bytes.toString("base64")}`,
          vector ?? null,
          MAX_VECTOR_SIDE,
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
