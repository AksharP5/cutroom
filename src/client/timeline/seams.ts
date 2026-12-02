import { create } from "zustand";
import type { Clip, Timeline } from "../../shared/timeline/schema";

/** A lane a keyboard edit changed, and the first frame it changed at. */
export interface Seam {
  track: number;
  frame: number;
}

/**
 * The seam marks of the last keyboard edit, Undo or Redo. `edit` counts them, so each one draws
 * its marks anew and their fade starts again.
 */
export const useSeams = create(() => ({
  composition: null as string | null,
  edit: 0,
  seams: [] as Seam[],
}));

const end = (clip: Clip) => clip.start + clip.duration;

/** The first frame at which a clip's place or picture differs, or null when neither does. */
function firstChange(before: Clip, after: Clip) {
  if (before.start !== after.start) return Math.min(before.start, after.start);
  if (before.mediaStart !== after.mediaStart) return after.start;
  if (before.duration !== after.duration)
    return Math.min(end(before), end(after));
  return null;
}

/** Each lane's leftmost change from `before` to `after`: where a ripple closed, a cut fell or a trim landed. */
export function seamsBetween(before: Timeline, after: Timeline): Seam[] {
  const seams = new Map<number, number>();
  const mark = (track: number, frame: number) =>
    seams.set(track, Math.min(frame, seams.get(track) ?? Infinity));
  const previous = new Map(before.clips.map((clip) => [clip.id, clip]));
  for (const clip of after.clips) {
    const old = previous.get(clip.id);
    previous.delete(clip.id);
    if (old === clip) continue;
    if (!old) {
      mark(clip.track, clip.start);
      continue;
    }
    if (old.track !== clip.track) {
      mark(old.track, old.start);
      mark(clip.track, clip.start);
      continue;
    }
    const frame = firstChange(old, clip);
    if (frame !== null) mark(clip.track, frame);
  }
  for (const gone of previous.values()) mark(gone.track, gone.start);
  return [...seams].map(([track, frame]) => ({ track, frame }));
}

/** Marks where a keyboard edit, Undo or Redo changed `composition`'s lanes. */
export function showSeams(
  composition: string,
  before: Timeline,
  after: Timeline,
) {
  if (before === after) return;
  const seams = seamsBetween(before, after);
  if (!seams.length) return;
  useSeams.setState(({ edit }) => ({ composition, edit: edit + 1, seams }));
}
