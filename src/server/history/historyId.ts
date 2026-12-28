// Copyright 2026 HeyGen, Inc.
// SPDX-License-Identifier: Apache-2.0
// From heygen-com/hyperframes v0.9.26, packages/studio-server/src/history/historyId.ts.
// Modified by Cutroom. See THIRD_PARTY_NOTICES.md.

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { mkdirWithinProject } from "@hyperframes/studio-server/safe-path";

export const ID_PATH = join(".hyperframes", "history-id");
/** The only shape minted here; the id is project content and becomes a path, so nothing else is trusted. */
const ID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isHistoryId = (name: string) => ID_SHAPE.test(name);

export function readId(projectDir: string): string | null {
  try {
    const id = readFileSync(join(projectDir, ID_PATH), "utf-8").trim();
    return ID_SHAPE.test(id) ? id : null;
  } catch {
    return null;
  }
}

export type FolderIdentity = { ino: number; birthtimeMs: number };

export const sameFolder = (a: FolderIdentity, b: FolderIdentity) =>
  a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;

export function isRecordedFolder(
  historyDir: string,
  folder: FolderIdentity,
): boolean {
  const was = readRecord(historyDir);
  if (typeof was?.ino === "number")
    return sameFolder({ ino: was.ino, birthtimeMs: was.born ?? NaN }, folder);
  const unreadableSo0878KeptTheId = typeof was?.dir !== "string";
  if (unreadableSo0878KeptTheId) return true;
  return !isCopyOf0878Folder(was!.dir as string, basename(historyDir), folder);
}

type ProjectRecord = {
  dir?: unknown;
  ino?: unknown;
  born?: number;
  dev?: unknown;
};

export function readRecord(historyDir: string): ProjectRecord | null {
  try {
    return JSON.parse(readFileSync(join(historyDir, "project.json"), "utf-8"));
  } catch {
    return null;
  }
}

function isCopyOf0878Folder(
  recordedDir: string,
  id: string,
  folder: FolderIdentity,
): boolean {
  let there;
  try {
    there = statSync(recordedDir, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  return !!there && !sameFolder(there, folder) && readId(recordedDir) === id;
}

/**
 * The project's history id, kept in the project so a rename or move keeps its history; only the folder its history
 * was recorded for keeps it (isRecordedFolder). An id file that cannot be read is refused, never replaced.
 */
export function projectHistoryId(
  projectDir: string,
  historyRoot: string,
): string {
  const dir = resolve(projectDir);
  const folder = statSync(dir);
  let id = readId(dir);
  if (!id && existsSync(join(dir, ID_PATH)))
    throw new HistoryIdError(
      `${join(dir, ID_PATH)} holds no history id this version can read; move it aside to start anew.`,
    );
  if (
    !id ||
    (existsSync(join(historyRoot, id)) &&
      !isRecordedFolder(join(historyRoot, id), folder))
  ) {
    id = randomUUID();
    mkdirWithinProject(dir, join(dir, ".hyperframes"));
    replaceFileAtomically(join(dir, ID_PATH), `${id}\n`, 0o644);
  }
  recordProject(join(historyRoot, id), dir, folder);
  return id;
}

/** Where this same folder was when its history last opened, if it has moved since. A copy has not moved. */
export function movedFrom(
  projectDir: string,
  historyRoot: string,
): string | null {
  const id = readId(projectDir);
  if (!id) return null;
  const home = join(historyRoot, id);
  const was = readRecord(home);
  if (typeof was?.dir !== "string" || typeof was.ino !== "number") return null;
  return was.dir !== resolve(projectDir) &&
    isRecordedFolder(home, statSync(projectDir))
    ? was.dir
    : null;
}

/**
 * Lets the folder at `to` keep the history of the project that was at `from`, on its owner's word:
 * a move to another disk is a copy to the file system. Refuse another project's history.
 */
export async function followFolder<T>(
  from: string,
  to: string,
  historyRoot: string,
  register: () => Promise<T>,
): Promise<T | null> {
  const id = readId(to);
  if (!id) return register();
  const home = join(historyRoot, id);
  const previous = readRecord(home);
  if (!previous) return register();
  if (
    previous.dir !== from &&
    readdirSync(historyRoot).some(
      (name) =>
        isHistoryId(name) && readRecord(join(historyRoot, name))?.dir === from,
    )
  )
    return null;
  recordProject(home, resolve(to), statSync(to));
  try {
    return await register();
  } catch (error) {
    // The next Open folder needs the old address to rediscover this move.
    try {
      writeRecord(home, previous);
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        "Could not save the new project location or restore its previous history address.",
      );
    }
    throw error;
  }
}

export class HistoryIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryIdError";
  }
}

function markUsed(historyDir: string): void {
  const now = new Date();
  try {
    utimesSync(join(historyDir, "project.json"), now, now);
  } catch {
    return;
  }
}

export function recordProject(
  historyDir: string,
  dir: string,
  folder: FolderIdentity & { dev: number },
): void {
  const record = {
    dir,
    ino: folder.ino,
    born: folder.birthtimeMs,
    dev: folder.dev,
  };
  const was = readRecord(historyDir);
  if (
    was?.dir === record.dir &&
    was.ino === record.ino &&
    was.born === record.born &&
    was.dev === record.dev
  ) {
    markUsed(historyDir);
    return;
  }
  mkdirSync(historyDir, { recursive: true });
  writeRecord(historyDir, record);
}

function writeRecord(historyDir: string, record: ProjectRecord) {
  replaceFileAtomically(
    join(historyDir, "project.json"),
    JSON.stringify(record),
    0o644,
  );
}
