import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import type { Project } from "../../shared/project";
import { isMissing, projectStatePath } from "../projects/path";

const CUT_NOTES_PATH = ".cutroom/cut-edges.json";

/**
 * A clip edge a Script cut trimmed, which the timeline can't show afterwards: how many frames it
 * lost, and the clip's timing as the cut left it, so Restore trusts the note only while it holds.
 */
const CutEdgeSchema = z.object({
  clipId: z.string(),
  edge: z.enum(["start", "end"]),
  frames: z.number().int().positive(),
  duration: z.number().int().positive(),
  mediaStart: z.number().nullable(),
  playbackRate: z.number(),
});
export type CutEdge = z.infer<typeof CutEdgeSchema>;
const CutNoteSchema = z.object({
  words: z.array(z.string()).min(1),
  edges: z.array(CutEdgeSchema),
  /** Seconds into the file the piece that started with this word, or ended with it, played from or to. */
  from: z.number().optional(),
  to: z.number().optional(),
});
export type CutNote = z.infer<typeof CutNoteSchema>;
const CutNotesSchema = z.record(z.string(), z.array(CutNoteSchema));
type CutNotes = z.infer<typeof CutNotesSchema>;

/**
 * Each transcript's cut notes. They live outside undo history: a note checks itself against the
 * timeline before Restore uses it, so one left behind by an undo is inert unless its clip is again
 * exactly as that cut left it. A missing or unreadable file is no notes; Restore then works from
 * the timeline alone.
 */
export async function readCutNotes(project: Project): Promise<CutNotes> {
  const raw = await projectStatePath(project, CUT_NOTES_PATH, true)
    .then((path) => readFile(path, "utf8"))
    .catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
  if (raw === null) return {};
  try {
    const parsed = CutNotesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Runs inside the project's mutation, so reads and writes never interleave. */
export async function writeCutNotes(project: Project, notes: CutNotes) {
  await mkdirWithinProjectAsync(
    project.path,
    await projectStatePath(project, ".cutroom", true),
  );
  const path = await projectStatePath(project, CUT_NOTES_PATH, true);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(notes)}\n`);
  await rename(temporary, path);
}
