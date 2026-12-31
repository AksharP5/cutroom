import { readdir, realpath, stat } from "node:fs/promises";
import { extname } from "node:path";
import { HttpError } from "../../shared/errors";
import { EXPORT_NAME_LIMIT } from "../../shared/export";
import { filenameStem, MAX_FILENAME_BYTES } from "../../shared/filename";
import type { ExportOptions } from "../../shared/export";
import { loudnessStems } from "../../shared/timeline/loudness";

type Sidecars = Pick<ExportOptions, "chapters" | "captions" | "stems">;

export function sidecarNames(filename: string, options: Sidecars) {
  const stem = filename.slice(0, -extname(filename).length);
  const companion = (suffix: string) =>
    filenameStem(stem, MAX_FILENAME_BYTES - suffix.length) + suffix;
  return {
    chapters: options.chapters ? companion(".chapters.txt") : undefined,
    captions: options.captions ? `${stem}.srt` : undefined,
    stems: options.stems
      ? loudnessStems.map((role) => ({
          role,
          filename: companion(` ${role}.wav`),
        }))
      : [],
  };
}

/** The real path of a folder someone chose to export to. */
export async function exportFolder(directory: string) {
  const folder = await realpath(directory).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      throw new HttpError(400, `This folder does not exist: ${directory}`);
    throw error;
  });
  if (!(await stat(folder)).isDirectory())
    throw new HttpError(400, `This is not a folder: ${directory}`);
  return folder;
}

/** A listing can race a job finishing. Keep its names across the directory read and check again at admission. */
export async function exportNames(
  directory: string,
  reserved?: (directory: string) => string[],
) {
  const pending = reserved?.(directory) ?? [];
  const entries = await readdir(directory).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  });
  // macOS and Windows treat names that differ only in case or accent form as one file.
  const same = (name: string) => name.normalize("NFC").toLowerCase();
  const names = new Set([...entries, ...pending].map(same));
  return (filename: string, options: Sidecars = {}) => {
    for (const name of reserved?.(directory) ?? []) names.add(same(name));
    const taken = (name: string) => names.has(same(name));
    const take = (name: string) => {
      const { chapters, captions, stems } = sidecarNames(name, options);
      const files = [name, ...stems.map((stem) => stem.filename)];
      if (chapters) files.push(chapters);
      if (captions) files.push(captions);
      if (files.some(taken)) return false;
      for (const file of files) names.add(same(file));
      return true;
    };
    if (take(filename)) return filename;
    const extension = extname(filename);
    const title = filename.slice(0, -extension.length);
    const angle = / (camera|screen)$/.exec(title)?.[0] ?? "";
    const stem = title.slice(0, title.length - angle.length);
    for (let number = 2; ; number++) {
      const suffix = `${angle} ${number}${extension}`;
      const candidate =
        filenameStem(stem, EXPORT_NAME_LIMIT - suffix.length) + suffix;
      if (take(candidate)) return candidate;
    }
  };
}

export async function nextExportName(
  directory: string,
  filename: string,
  options: Sidecars = {},
  reserved?: (directory: string) => string[],
) {
  return (await exportNames(directory, reserved))(filename, options);
}
