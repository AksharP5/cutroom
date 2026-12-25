import { createHash } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { processExited } from "./hyperframes/ownedDirectories.ts";

const computer = createHash("sha256")
  .update(hostname())
  .digest("hex")
  .slice(0, 8);

/** Goes in an unfinished file's name, to say whose it is: a project can be on a shared disk. */
export const ownerMark = () => `${computer}-${process.pid}`;

/** An unfinished file's name: `before`, the owner's mark unless it is from an older Cutroom, `after`. */
export const unfinishedName = (before: string, after: string) =>
  new RegExp(`^${before}(?:([\\da-f]{8})-([1-9]\\d*)-)?${after}$`);

/** What `mkdtemp` ends a name with. */
export const RANDOM_NAME = "[A-Za-z0-9]{6}";

/** Longer than any job goes without writing. */
const UNTOUCHED_MS = 24 * 60 * 60 * 1000;

async function lastWritten(path: string): Promise<number> {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.mtimeMs;
  const inside = await Promise.all(
    (await readdir(path)).map((name) => lastWritten(join(path, name))),
  );
  return Math.max(info.mtimeMs, ...inside);
}

/**
 * Removes the files and folders in `directory` whose job ended before it finished them, and
 * answers how many. A name from this computer says whether its process has ended. Any other can
 * belong to a Cutroom that is still running, so it goes once nothing has written to it for a day.
 */
export async function sweepUnfinished(directory: string, name: RegExp) {
  let removed = 0;
  for (const entry of await readdir(directory)) {
    const match = name.exec(entry);
    if (!match) continue;
    const path = join(directory, entry);
    try {
      const abandoned =
        match[1] === computer
          ? processExited(Number(match[2]))
          : Date.now() - (await lastWritten(path)) > UNTOUCHED_MS;
      if (!abandoned) continue;
      await rm(path, { recursive: true, force: true });
      removed++;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        continue;
      console.warn(
        `Could not remove the unfinished ${entry}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return removed;
}
