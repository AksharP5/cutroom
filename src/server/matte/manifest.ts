import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MATTES_FOLDER, MatteManifestSchema } from "../../shared/matte";
import type { BigIntStats } from "node:fs";
import { pictureRevision } from "../media/cacheKeys";

export const MATTE_MANIFEST = `${MATTES_FOLDER}/mattes.json`;

/** A damaged list only costs remaking mattes. The files stay on disk. */
export async function readMatteManifest(root: string) {
  try {
    const text = await readFile(join(root, MATTE_MANIFEST), "utf8");
    return MatteManifestSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/** Relative paths keep revisions valid when the project folder moves. */
export const matteSource = (src: string, info: BigIntStats) => ({
  size: Number(info.size),
  mtimeMs:
    Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1e6,
  revision: pictureRevision(src, info),
});
