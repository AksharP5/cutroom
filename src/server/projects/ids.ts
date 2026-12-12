import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { HttpError } from "../../shared/errors";
import type { Project } from "../../shared/project";
import { isMissing } from "./store";
import { projectStatePath } from "./path";

export const LEDGER_PATH = ".cutroom/ids.json";
const LedgerSchema = z.object({ ids: z.array(z.string()) });

const RACY_MS = 2_000;
const MAX_CACHED_PROJECTS = 8;
const EMPTY_IDS: ReadonlySet<string> = new Set();

type CachedLedger = {
  raw: string;
  ids: ReadonlySet<string>;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mtimeMs: number;
  ctimeMs: number;
  ino: bigint;
  dev: bigint;
};

const cache = new Map<string, CachedLedger>();

const statMatches = (cached: CachedLedger, info: BigIntStats) =>
  cached.size === info.size &&
  cached.mtimeNs === info.mtimeNs &&
  cached.ctimeNs === info.ctimeNs &&
  cached.ino === info.ino &&
  cached.dev === info.dev;

const remember = (path: string, entry: CachedLedger) => {
  cache.delete(path);
  cache.set(path, entry);
  if (cache.size > MAX_CACHED_PROJECTS)
    cache.delete(cache.keys().next().value!);
};

const toEntry = (
  raw: string,
  ids: ReadonlySet<string>,
  info: BigIntStats,
): CachedLedger => ({
  raw,
  ids,
  size: info.size,
  mtimeNs: info.mtimeNs,
  ctimeNs: info.ctimeNs,
  mtimeMs: Number(info.mtimeNs) / 1e6,
  ctimeMs: Number(info.ctimeNs) / 1e6,
  ino: info.ino,
  dev: info.dev,
});

async function readUsedClipIds(
  project: Project,
): Promise<{ path: string; ids: ReadonlySet<string> }> {
  const path = await projectStatePath(project, LEDGER_PATH, true);
  let info: BigIntStats;
  try {
    info = await stat(path, { bigint: true });
  } catch (error: unknown) {
    if (isMissing(error)) {
      cache.delete(path);
      return { path, ids: EMPTY_IDS };
    }
    throw error;
  }
  const cached = cache.get(path);
  const mtimeMs = Number(info.mtimeNs) / 1e6;
  const ctimeMs = Number(info.ctimeNs) / 1e6;
  if (
    cached &&
    statMatches(cached, info) &&
    Date.now() - Math.max(mtimeMs, ctimeMs) >= RACY_MS
  ) {
    remember(path, cached);
    return { path, ids: cached.ids };
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error: unknown) {
    if (isMissing(error)) {
      cache.delete(path);
      return { path, ids: EMPTY_IDS };
    }
    throw error;
  }
  if (cached && cached.raw === raw) {
    remember(path, toEntry(raw, cached.ids, info));
    return { path, ids: cached.ids };
  }
  let json: unknown = null;
  try {
    json = JSON.parse(raw);
  } catch {
    // Reported below with the schema failure.
  }
  const parsed = LedgerSchema.safeParse(json);
  if (!parsed.success) {
    cache.delete(path);
    throw new HttpError(
      500,
      `${LEDGER_PATH} is unreadable. It lists every clip id this project has used; repair or restore it before editing.`,
    );
  }
  const ids = new Set(parsed.data.ids);
  remember(path, toEntry(raw, ids, info));
  return { path, ids };
}

/**
 * Every clip id the project has used, kept outside undo history. Undo and redo swap whole files,
 * so a clip that was undone can come back; no other clip may take its id in the meantime.
 */
export async function usedClipIds(project: Project): Promise<Set<string>> {
  return new Set((await readUsedClipIds(project)).ids);
}

/**
 * Adds ids to the project's list; ids are only ever added. Callers run inside `store.mutate`,
 * which runs one mutation per project at a time, so reads and writes here never interleave.
 */
export async function recordClipIds(project: Project, ids: Iterable<string>) {
  const { path, ids: existing } = await readUsedClipIds(project);
  let used: Set<string> | undefined;
  for (const id of ids) {
    if (used) used.add(id);
    else if (!existing.has(id)) {
      used = new Set(existing);
      used.add(id);
    }
  }
  if (!used) return;
  await mkdir(await projectStatePath(project, ".cutroom", true), {
    recursive: true,
  });
  const raw = `${JSON.stringify({ ids: [...used].sort() }, null, 2)}\n`;
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, raw);
  await rename(temporary, path);
  const info = await stat(path, { bigint: true }).catch(() => null);
  if (info) remember(path, toEntry(raw, used, info));
  else cache.delete(path);
}
