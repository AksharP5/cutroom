import { readdir } from "node:fs/promises";
import { extname } from "node:path";
import type { ExportOptions } from "../../shared/export";

type Sidecars = Pick<ExportOptions, "chapters" | "captions">;

export function sidecarNames(filename: string, options: Sidecars) {
  const stem = filename.slice(0, -extname(filename).length);
  return {
    chapters: options.chapters ? `${stem}.chapters.txt` : undefined,
    captions: options.captions ? `${stem}.srt` : undefined,
  };
}

/** Suggest only. Publishing still refuses a name taken after this directory read. */
export async function nextExportName(
  directory: string,
  filename: string,
  options: Sidecars = {},
) {
  const entries = await readdir(directory).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  });
  const taken = new Set(entries);
  const available = (name: string) => {
    const { chapters, captions } = sidecarNames(name, options);
    return (
      !taken.has(name) &&
      !(chapters && taken.has(chapters)) &&
      !(captions && taken.has(captions))
    );
  };
  if (available(filename)) return filename;
  const extension = extname(filename);
  const stem = filename.slice(0, -extension.length);
  for (let number = 2; ; number++) {
    const suffix = ` ${number}${extension}`;
    const candidate = `${stem.slice(0, 200 - suffix.length)}${suffix}`;
    if (available(candidate)) return candidate;
  }
}
