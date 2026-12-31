import { symlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** A % and a wildcard anywhere in the absolute path can make FFmpeg read a sequence. */
export async function renderProjectFolder(directory: string, scratch: string) {
  if (!/[%*?[{]/.test(directory)) return directory;
  const alias = join(scratch, "project");
  await symlink(directory, alias, "junction");
  return alias;
}

export function projectFolderPath(path: string, from: string, to: string) {
  return from !== to && path.startsWith(from + sep)
    ? join(to, relative(from, path))
    : path;
}

/** Compiled documents can be read by the worker's spelling or their real path. */
export function mountRenderSources(
  sources: Record<string, string> | undefined,
  from: string,
  to: string,
) {
  if (!sources || from === to) return;
  for (const [path, source] of Object.entries(sources))
    sources[projectFolderPath(path, from, to)] = source;
}
