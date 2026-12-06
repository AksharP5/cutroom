// Cutroom backports asynchronous copy-lock I/O from HyperFrames #9344.
import { readFileSync, rmSync, statSync } from "node:fs";
import { access, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

const POLL_MS = 500;
const UNREADABLE_LOCK_MS = 10_000;
// A cancelled job can be replaced in this process before its open or PID write finishes.
const initializingLocks = new Set<string>();

type ReleaseCopyLock = () => Promise<void>;

function lockPathFor(cachePath: string): string {
  return join(dirname(cachePath), `.lock-${basename(cachePath)}`);
}

export class CopyLockStalledError extends Error {
  constructor(copy: string, stallMs: number) {
    super(
      `another process holds the copy of ${copy} and has made no progress for ${Math.round(stallMs / 1000)}s`,
    );
    this.name = "CopyLockStalledError";
  }
}

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

async function modifiedAt(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function lastActivityMs(cachePath: string, lockPath: string): Promise<number | undefined> {
  const name = basename(cachePath);
  const stem = basename(cachePath, extname(cachePath));
  const mine = (file: string) =>
    (file.startsWith(".tmp-") && (file.endsWith(`-${name}`) || file.includes(`-.part-${stem}-`))) ||
    file.startsWith(`.part-${stem}-`);
  let newest = 0;
  for (const file of await readdir(dirname(cachePath))) {
    if (!mine(file)) continue;
    const changed = await modifiedAt(join(dirname(cachePath), file));
    newest = Math.max(newest, changed ?? 0);
  }
  const lockChanged = await modifiedAt(lockPath);
  return lockChanged === undefined ? undefined : Math.max(newest, lockChanged);
}

function livePid(pid: number): boolean | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}

async function ownerIsAlive(lockPath: string): Promise<boolean | null> {
  try {
    const alive = livePid(Number(await readFile(lockPath, "utf8")));
    if (alive !== null) return alive;
    const changed = await modifiedAt(lockPath);
    return changed === undefined ? null : Date.now() - changed < UNREADABLE_LOCK_MS;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

function reclaimStaleLock(lockPath: string): void {
  // A contender may have replaced the lock since the async read. Keep the recheck and
  // stale unlink together, without yielding between them.
  try {
    const alive =
      livePid(Number(readFileSync(lockPath, "utf8"))) ??
      Date.now() - statSync(lockPath).mtimeMs < UNREADABLE_LOCK_MS;
    if (!alive) rmSync(lockPath, { force: true });
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const copyMade = (cachePath: string) => access(cachePath).then(() => true, () => false);

/** Undefined on contention, null when a copy is already available. */
async function tryClaimCopyLock(
  cachePath: string,
  lockPath: string,
  signal: AbortSignal,
): Promise<ReleaseCopyLock | null | undefined> {
  const lock = await open(lockPath, "wx").catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) throw error;
    return null;
  });
  if (!lock) return undefined;

  const release = () => rm(lockPath, { force: true });
  try {
    try {
      signal.throwIfAborted();
      await lock.writeFile(String(process.pid));
    } finally {
      await lock.close();
    }
    const finished = await copyMade(cachePath);
    signal.throwIfAborted();
    if (!finished) return release;
  } catch (error) {
    await release();
    throw error;
  }
  await release();
  return null;
}

/** The right to make the copy at `cachePath`; null once another process finished it; throws on a stalled live owner. */
export async function acquireCopyLock(
  cachePath: string,
  signal: AbortSignal,
  stallMs: number,
): Promise<ReleaseCopyLock | null> {
  const lockPath = lockPathFor(cachePath);
  for (;;) {
    signal.throwIfAborted();
    const finished = await copyMade(cachePath);
    signal.throwIfAborted();
    if (finished) return null;
    if (initializingLocks.has(lockPath)) {
      await pause(POLL_MS, signal);
      continue;
    }

    initializingLocks.add(lockPath);
    try {
      const release = await tryClaimCopyLock(cachePath, lockPath, signal);
      if (release !== undefined) return release;
      const ownerAlive = await ownerIsAlive(lockPath);
      signal.throwIfAborted();
      if (ownerAlive === null) continue;
      if (!ownerAlive) {
        reclaimStaleLock(lockPath);
        continue;
      }
      const lastActivity = await lastActivityMs(cachePath, lockPath);
      signal.throwIfAborted();
      if (lastActivity === undefined) continue;
      if (Date.now() - lastActivity > stallMs) {
        const finished = await copyMade(cachePath);
        signal.throwIfAborted();
        if (finished) return null;
        throw new CopyLockStalledError(basename(cachePath), stallMs);
      }
    } finally {
      initializingLocks.delete(lockPath);
    }
    await pause(POLL_MS, signal);
  }
}
