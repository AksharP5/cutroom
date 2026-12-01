// Added by Cutroom so the bundler and the producer resolve mounted compositions the same way.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { decodedUrlPath, isPathInside } from "@hyperframes/parsers/asset-paths";
import { isSafePath } from "../safePath.js";

/** Producer references are project-relative, including those in nested files. */
export function resolveCompositionSrc(projectDir: string, src: string): string | null {
  const rooted = (value: string) => resolve(projectDir, value.replace(/^(?:\.?[\\/])+/, ""));
  const decoded = rooted(decodedUrlPath(src));
  if (!isPathInside(decoded, projectDir)) return null;
  const raw = rooted(src);
  return !existsSync(decoded) && isPathInside(raw, projectDir) && existsSync(raw) ? raw : decoded;
}

/** A standalone preview can also load an authored sibling when render has no root file. */
export function resolvePreviewCompositionSrc(
  projectDir: string,
  owner: string,
  src: string,
  onRead?: (path: string) => void,
): { file: string; renderable: boolean } | null {
  if (!src || src.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(src) || src.includes("\0"))
    return null;
  const root = resolveCompositionSrc(projectDir, src);
  if (root && isSafePath(projectDir, root)) {
    onRead?.(root);
    if (existsSync(root)) return { file: root, renderable: true };
  }
  const file = resolve(projectDir, dirname(owner), decodedUrlPath(src));
  if (!isSafePath(projectDir, file)) return null;
  onRead?.(file);
  return { file, renderable: false };
}
