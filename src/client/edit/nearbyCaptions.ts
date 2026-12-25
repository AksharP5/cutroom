import { createStore } from "zustand";
import type { NearbyCaptions } from "../../shared/captionLines";
import { localMediaPath } from "../../shared/media";
import { frameTime } from "../../shared/timeline/time";
import type { TimelineView } from "../../shared/timeline/schema";

/** The line one captions file shows at the playhead; `html` is null where it shows none. */
export interface ShownCaptionLine {
  file: string;
  html: string | null;
  /** Seconds since the line began. */
  at: number;
}

/**
 * The caption lines around the playhead that came with a saved Script edit, Undo or Redo, by the
 * timeline revision they belong to. The viewer shows them until the preview has that edit. An Undo
 * can answer before the edit it takes back is drawn, so the last two are kept.
 */
export const savedCaptionLines = createStore<{
  byRevision: ReadonlyMap<string, NearbyCaptions>;
}>(() => ({ byRevision: new Map() }));

export function keepCaptionLines(revision: string, captions: NearbyCaptions) {
  savedCaptionLines.setState(({ byRevision }) => ({
    byRevision: new Map(
      [
        ...[...byRevision].filter(([saved]) => saved !== revision),
        [revision, captions] as const,
      ].slice(-2),
    ),
  }));
}

/** Null where the answer did not reach this far from the playhead it was asked for. */
export function captionLinesAt(
  captions: NearbyCaptions,
  { composition, timeline: { clips, fps } }: TimelineView,
  frame: number,
): ShownCaptionLine[] | null {
  const shown = captions.map(({ file, lines }) => {
    const clip = clips.find(
      (clip) =>
        clip.captions &&
        clip.src &&
        localMediaPath(composition, clip.src) === file,
    );
    if (!clip) return null;
    if (frame < clip.start || frame >= clip.start + clip.duration)
      return { file, html: null, at: 0 };
    const time = frameTime(frame - clip.start, fps) + (clip.mediaStart ?? 0);
    // As the runtime shows clips: a boundary within a thousandth of a frame is on that frame.
    const edge = time + frameTime(1e-3, fps);
    const line = lines.find(
      ({ start, duration }) => start <= edge && edge < start + duration,
    );
    if (line) return { file, html: line.html, at: time - line.start };
    const between =
      lines.some(({ start }) => start > edge) &&
      lines.some(({ start }) => start <= edge);
    return between ? { file, html: null, at: 0 } : null;
  });
  return shown.every((line) => line !== null) && shown.length ? shown : null;
}
