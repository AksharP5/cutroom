import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCopyLock } from "../vendor/hyperframes/packages/studio-server/src/helpers/proxyLock";

test("an interrupted proxy acquisition leaves no lock for the next copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "proxy-copy-lock-"));
  try {
    const cache = join(dir, "source.webm");
    const lock = join(dir, ".lock-source.webm");
    const controller = new AbortController();
    const reason = new Error("Source viewer closed");
    const pending = acquireCopyLock(
      cache,
      existsSync,
      controller.signal,
      10_000,
    );
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    await expect(stat(lock)).rejects.toHaveProperty("code", "ENOENT");

    const release = await acquireCopyLock(
      cache,
      existsSync,
      AbortSignal.timeout(2_000),
      10_000,
    );
    if (!release) throw new Error("The next copy could not claim the lock");
    try {
      const waiting = acquireCopyLock(
        cache,
        existsSync,
        AbortSignal.timeout(2_000),
        10_000,
      );
      await writeFile(cache, "finished proxy");
      await expect(waiting).resolves.toBeNull();
      await expect(stat(lock)).resolves.toBeDefined();
    } finally {
      await release();
    }
    await expect(stat(lock)).rejects.toHaveProperty("code", "ENOENT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a proxy copy can reclaim a lock left empty by an earlier process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "proxy-copy-lock-"));
  try {
    const cache = join(dir, "source.webm");
    const lock = join(dir, ".lock-source.webm");
    await writeFile(lock, "");
    const stale = new Date(Date.now() - 20_000);
    await utimes(lock, stale, stale);

    const release = await acquireCopyLock(
      cache,
      existsSync,
      AbortSignal.timeout(2_000),
      10_000,
    );
    if (!release) throw new Error("The next copy could not reclaim the lock");
    try {
      expect(await readFile(lock, "utf8")).toBe(String(process.pid));
    } finally {
      await release();
    }
    await expect(stat(lock)).rejects.toHaveProperty("code", "ENOENT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
