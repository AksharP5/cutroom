import { create, createStore } from "zustand";
import type { TranscriptView } from "../../shared/project";
import { noNotes, notesReducer } from "./notes";
import type { NoteEvent, Notes } from "./notes";

/** Drafts and in-flight saves belong to projects, even while their editors are unmounted. */
export const useProjectNotes = create(() => ({
  projects: {} as Record<string, Notes>,
}));

export function dispatchNote(projectId: string, event: NoteEvent) {
  useProjectNotes.setState(({ projects }) => ({
    projects: {
      ...projects,
      [projectId]: notesReducer(projects[projectId] ?? noNotes, event),
    },
  }));
}

const changes = new Map<string, Promise<void>>();
// A later word edit depends on the preceding one, including its failure. Keep the
// actual result for Export, since the history queue recovers after a refusal.
export const savingScript = new Map<
  string,
  Promise<{ view: TranscriptView; revision: string }>
>();
export type ScriptRevision = "saving" | number;
export const scriptEdits = createStore<{
  projectId: string;
  composition: string;
  /** A preselected word follows from its start. Direct edits follow from the current frame. */
  cutAt?: number | "word" | "selection" | null;
  /** Null when no refusal came back: the edit may have saved before its reply was lost. */
  saved: Promise<
    boolean | { splice: number; entry: string; revision: string } | null
  >;
} | null>(() => null);
export const unobservedNoteHistory = new Map<string, string>();
export const hasQueuedNoteChange = (projectId: string) =>
  changes.has(projectId);
const captures = new Map<string, Set<Promise<unknown>>>();

/** Track from the save's start until its frame has been attached, without holding later saves. */
export function trackNoteCapture<T>(projectId: string, capture: Promise<T>) {
  const pending = captures.get(projectId) ?? new Set<Promise<unknown>>();
  captures.set(projectId, pending);
  pending.add(capture);
  const settled = () => {
    pending.delete(capture);
    if (!pending.size && captures.get(projectId) === pending)
      captures.delete(projectId);
  };
  void capture.then(settled, settled);
  return capture;
}

/** Give this project's pending images up to three seconds before sending chat. */
export async function waitForNoteCaptures(
  projectId: string,
  timeoutMs = 3_000,
) {
  const pending = captures.get(projectId);
  if (!pending?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Serialize note saves, Script cuts, source edits, and history steps. Captures stay outside; failures reach the caller. */
export function queueNoteChange<T>(
  projectId: string,
  change: () => Promise<T>,
) {
  const result = (changes.get(projectId) ?? Promise.resolve()).then(change);
  // A refused change must not block the next one in this project.
  queued(projectId, result.then(ignore, ignore));
  return result;
}

/**
 * Starts an Undo, Redo or export at its keypress. `start` joins the timeline queue at once, so an edit
 * pressed after the step cannot overtake it, and its run waits for `noteChanges`, the note saves
 * queued before it. Every queued note change is a request that never waits for the timeline
 * queue, or a source edit that joined it first, so the wait cannot deadlock.
 */
export function queueHistoryStep<T>(
  projectId: string,
  start: (noteChanges: Promise<void>) => Promise<T>,
) {
  const noteChanges = changes.get(projectId) ?? Promise.resolve();
  const result = start(noteChanges);
  queued(projectId, Promise.allSettled([noteChanges, result]).then(ignore));
  return result;
}

const ignore = () => {};

function queued(projectId: string, settled: Promise<void>) {
  changes.set(projectId, settled);
  void settled.then(() => {
    if (changes.get(projectId) === settled) changes.delete(projectId);
  });
}
