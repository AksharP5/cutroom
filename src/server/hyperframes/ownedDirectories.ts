import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

/** Whether the process that put `pid` in a file's name has ended, so nobody is using the file. */
export function processExited(pid: number) {
  if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    if (error.code === "EPERM") return false;
    if (error.code !== "ESRCH") throw error;
    return true;
  }
}

/** Identifies this boot, so a folder from before a restart is known to be abandoned. */
export const bootId = () => {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return null;
  }
};

/** Removes this account's directories in `directory` whose name says their owner is gone. */
async function sweepDirectories(
  directory: string,
  abandoned: (name: string) => boolean,
) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || !abandoned(entry.name)) continue;
    // Another user's or an unremovable directory must not stop new work from starting.
    const path = join(directory, entry.name);
    try {
      const stat = await lstat(path);
      if (
        !stat.isDirectory() ||
        (process.getuid && stat.uid !== process.getuid())
      )
        continue;
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        continue;
      console.warn(
        `Could not remove the abandoned ${entry.name}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}

/**
 * Removes `<prefix>-<pid>-XXXXXX` directories whose owning process has exited,
 * which is how a crashed or killed owner's scratch is reclaimed.
 */
export async function sweepOwnedDirectories(directory: string, prefix: string) {
  const marked = new RegExp(`^${prefix}-([1-9]\\d*)-[A-Za-z0-9]{6}$`);
  await sweepDirectories(directory, (name) => {
    const owner = marked.exec(name);
    return !!owner && processExited(Number(owner[1]));
  });
}

/** Each export writes into a folder with this prefix beside its destination. */
export const RENDER_STAGING_PREFIX = ".cutroom-render-";
const mark = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 8);

/**
 * Removes the folders of exports that ended with their Cutroom. The destination can be a shared
 * folder, so a name says which computer it came from, and another computer's is left alone.
 */
export async function sweepStaging(directory: string) {
  const host = mark(hostname());
  const boot = mark(bootId() ?? "");
  await sweepDirectories(directory, (name) => {
    if (!name.startsWith(RENDER_STAGING_PREFIX)) return false;
    const owner = /^([\da-f]{8})-([\da-f]{8})-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(
      name.slice(RENDER_STAGING_PREFIX.length),
    );
    return (
      !!owner &&
      owner[1] === host &&
      (owner[2] !== boot || processExited(Number(owner[3])))
    );
  });
}

/** Makes an export's folder beside its destination, once earlier exports' leftovers are cleared. */
export async function createStaging(directory: string) {
  await sweepStaging(directory).catch((error: unknown) =>
    console.warn(
      "Could not remove an earlier export's folder:",
      error instanceof Error ? error.message : error,
    ),
  );
  const owner = `${mark(hostname())}-${mark(bootId() ?? "")}-${process.pid}`;
  return mkdtemp(join(directory, `${RENDER_STAGING_PREFIX}${owner}-`));
}

/** The PID is part of mkdir itself, even if the owner dies before its next write. */
export async function createOwnedDirectory(directory: string, prefix: string) {
  await mkdir(directory, { recursive: true });
  await sweepOwnedDirectories(directory, prefix);
  return mkdtemp(join(directory, `${prefix}-${process.pid}-`));
}

/** Leave room for Chromium's Linux process singleton socket, including its terminating NUL. */
export function chromiumSocketPathFits(root: string) {
  if (process.platform !== "linux") return true;
  const socket = join(root, "org.chromium.Chromium.XXXXXX", "SingletonSocket");
  return Buffer.byteLength(socket) < 108;
}
