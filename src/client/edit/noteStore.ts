import { create } from "zustand";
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
  const settled = result.then(ignore, ignore);
  queued(projectId, settled, settled);
  return result;
}

/**
 * Starts a history step after earlier note saves have finished. Earlier steps only need to have
 * joined the timeline queue, which keeps them in order, so a step joins it at its keypress and
 * an edit pressed after it cannot overtake it. `start` joins that queue and returns its run.
 */
export function queueHistoryStep<T>(
  projectId: string,
  start: () => Promise<{ run: Promise<T> }>,
) {
  const joined = (stepGates.get(projectId) ?? Promise.resolve()).then(start);
  const result = joined.then(({ run }) => run);
  const settled = Promise.allSettled([changes.get(projectId), result]).then(
    ignore,
  );
  queued(projectId, settled, joined.then(ignore, ignore));
  return result;
}

const stepGates = new Map<string, Promise<void>>();
const ignore = () => {};

function queued(
  projectId: string,
  settled: Promise<void>,
  gate: Promise<void>,
) {
  changes.set(projectId, settled);
  stepGates.set(projectId, gate);
  void settled.then(() => {
    if (changes.get(projectId) === settled) changes.delete(projectId);
  });
  void gate.then(() => {
    if (stepGates.get(projectId) === gate) stepGates.delete(projectId);
  });
}
