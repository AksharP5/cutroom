// Copyright 2026 HeyGen, Inc.
// SPDX-License-Identifier: Apache-2.0
// From heygen-com/hyperframes v0.9.26, packages/studio-server/src/history/historyCache.ts.
// Modified by Cutroom. See THIRD_PARTY_NOTICES.md.

import type { ProjectHistory } from "./projectHistory.js";

type Opened = Promise<ProjectHistory | null>;

/** A host's histories, one per project folder, opened on first use; a new project at the path gets its own. */
export function historyCache(open: (projectDir: string) => Opened) {
  const histories = new Map<string, Opened>();
  /** A moved project's lock stays with the history opened at its old path until that history closes. */
  const closeMoved = () =>
    Promise.allSettled(
      Array.from(histories, async ([projectDir, cached]) => {
        // One still opening has just checked its folder, and waiting for it would hold up this project.
        if (Bun.peek.status(cached) !== "fulfilled") return;
        const opened = await cached;
        if (!opened?.replacedAtPath()) return;
        if (histories.get(projectDir) === cached) histories.delete(projectDir);
        await opened.close();
      }),
    );
  const get = async (projectDir: string): Promise<ProjectHistory | null> => {
    let cached = histories.get(projectDir);
    if (!cached) {
      cached = closeMoved().then(() => open(projectDir));
      histories.set(projectDir, cached);
    }
    const opened = await cached.catch((error: unknown) => {
      if (histories.get(projectDir) === cached) histories.delete(projectDir);
      throw error;
    });
    if (!opened?.replacedAtPath()) return opened;
    const reopen = () => open(projectDir);
    if (histories.get(projectDir) === cached)
      histories.set(projectDir, opened.close().then(reopen, reopen));
    return get(projectDir);
  };
  return {
    get,
    /** The history if one was opened, without opening it. */
    peek: (projectDir: string) => histories.get(projectDir),
    forget: (projectDir: string) => histories.delete(projectDir),
    closeAll: () =>
      Promise.all(
        [...histories.values()].map((opened) =>
          opened.then((history) => history?.close()),
        ),
      ),
  };
}
