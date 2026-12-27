import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import type { Project } from "../../shared/project";
import { isMissing, projectStatePath } from "./path";

const path = ".cutroom/history-skips.json";
const SkipsSchema = z.object({ entries: z.array(z.string()) });

export async function readHistorySkips(project: Project) {
  const file = await projectStatePath(project, path, true);
  const raw = await readFile(file, "utf8").catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return null;
  });
  return new Set(
    raw === null ? [] : SkipsSchema.parse(JSON.parse(raw)).entries,
  );
}

/**
 * The project mutation queue owns both updates and the selected undo entry. Skips of entries
 * the log no longer holds are dropped, so the file stays as small as the history.
 */
export async function recordHistorySkips(
  project: Project,
  skipped: ReadonlySet<string>,
  ids: readonly string[],
  log: readonly { id: string }[],
) {
  const file = await projectStatePath(project, path, true);
  await mkdirWithinProjectAsync(project.path, dirname(file));
  const live = new Set(log.map((entry) => entry.id));
  const entries = [...skipped, ...ids].filter((entry) => live.has(entry));
  await replaceFileAtomically(
    file,
    `${JSON.stringify({ entries: [...new Set(entries)] })}\n`,
    0o600,
  );
}
