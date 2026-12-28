import type { Stats } from "node:fs";
import { readFile } from "node:fs/promises";

/** Windows and agents share one read per file revision. A replacement can preserve size and mtime. */
export function cachedSource<T>(parse: (source: string, path: string) => T) {
  const parsed = new Map<string, { version: string; read: Promise<T> }>();
  return (absolute: string, path: string, info: Stats) => {
    const version = `${info.dev}:${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${info.size}:${path}`;
    const cached = parsed.get(absolute);
    if (cached?.version === version) return cached.read;
    const read = readFile(absolute, "utf8").then((source) =>
      parse(source, path),
    );
    parsed.set(absolute, { version, read });
    if (parsed.size > 4096) parsed.delete(parsed.keys().next().value!);
    void read.catch(() => {
      if (parsed.get(absolute)?.read === read) parsed.delete(absolute);
    });
    return read;
  };
}
