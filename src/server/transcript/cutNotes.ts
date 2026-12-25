import { readFile } from "node:fs/promises";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { writeFileAtomically } from "../atomicWrite";
import type { Project } from "../../shared/project";
import { isMissing, projectStatePath } from "../projects/path";

const CUT_NOTES_PATH = ".cutroom/cut-edges.json";
const CUT_TAKES_PATH = ".cutroom/cut-takes.json";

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
 * The clips a Script cut took that left none of a take's file playing: the composition as it was
 * before the cut, and each place clips went from, by the frame the cut left there and the clips
 * on their tracks that met at it.
 */
const CutTakeSchema = z.object({
  html: z.string(),
  places: z
    .array(
      z.object({
        clipIds: z.array(z.string()).min(1),
        at: z.number().int().nonnegative(),
        before: z.string().optional(),
        after: z.string().optional(),
      }),
    )
    .min(1),
});
export type CutTake = z.infer<typeof CutTakeSchema>;
const CutTakesSchema = z.record(z.string(), CutTakeSchema);

async function readState<State extends object>(
  project: Project,
  file: string,
  schema: z.ZodType<Record<string, State>>,
): Promise<Record<string, State>> {
  const raw = await projectStatePath(project, file, true)
    .then((path) => readFile(path, "utf8"))
    .catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
  if (raw === null) return {};
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

async function writeState(project: Project, file: string, state: object) {
  await mkdirWithinProjectAsync(
    project.path,
    await projectStatePath(project, ".cutroom", true),
  );
  const path = await projectStatePath(project, file, true);
  await writeFileAtomically(path, `${JSON.stringify(state)}\n`);
}

/**
 * Each transcript's cut notes. They live outside undo history: a note checks itself against the
 * timeline before Restore uses it, so one left behind by an undo is inert unless its clip is again
 * exactly as that cut left it. A missing or unreadable file is no notes; Restore then works from
 * the timeline alone.
 */
export const readCutNotes = (project: Project): Promise<CutNotes> =>
  readState(project, CUT_NOTES_PATH, CutNotesSchema);

/** Runs inside the project's mutation, so reads and writes never interleave. */
export const writeCutNotes = (project: Project, notes: CutNotes) =>
  writeState(project, CUT_NOTES_PATH, notes);

/**
 * The takes Script cut whole, by transcript. Like cut notes they live outside undo history: Restore
 * reads one only while none of the take's file is on the timeline.
 */
export const readCutTakes = (project: Project) =>
  readState(project, CUT_TAKES_PATH, CutTakesSchema);

export const writeCutTakes = (
  project: Project,
  takes: Record<string, CutTake>,
) => writeState(project, CUT_TAKES_PATH, takes);
