import type { ClipKind, KeyframeProperty } from "./timeline/schema";

export type EditorMode =
  "select" | "trim" | "blade" | "region" | "draw" | "comment";

export interface EditorPoint {
  x: number;
  y: number;
}

/** A selected timeline clip as the agent is told about it. Times are seconds on the composition's timeline. */
export interface SelectedClip {
  id: string;
  name: string;
  kind: ClipKind;
  start: number;
  end: number;
  /** The one part of it that is picked, as layer_text_list names it. */
  part?: string;
}

type EditorRange = { in: number | null; out: number | null };

export interface EditorContext {
  currentTime: number;
  /** The visible source uses the file's own clock. Placement uses composition frames. */
  sourceViewer?: {
    currentTime: number;
    isPlaying: boolean;
    range: EditorRange;
    placementFrame: number;
    durationFrames: number;
  } & (
    | { libraryItem: string; startFrame: number }
    | {
        path: string;
        kind: ClipKind;
        src: string;
        mediaStart: number;
        hasAudio: boolean;
      }
  );
  duration: number;
  isPlaying: boolean;
  compositionPath: string;
  revision: string;
  selectedElementIds: string[];
  /** The selected clips by name, for the agent. */
  selectedClips?: SelectedClip[];
  /** The one picked element that is in no clip, as layer_text_list names it. */
  selectedPart?: string;
  /** A more specific target than the selected clips or marks. Frame ranges are half-open. */
  selectedTarget?:
    | { kind: "gap"; track: number; fromFrame: number; toFrame: number }
    | { kind: "scene"; fromFrame: number; toFrame: number }
    | {
        kind: "transition";
        cuts: { from: string; to: string; linked: false }[];
      }
    | {
        kind: "editPoint";
        from?: string;
        to?: string;
        mode: "start" | "end" | "roll";
        linked: boolean;
      }
    | {
        kind: "keyframes";
        clipId: string;
        clipFrames: Partial<Record<KeyframeProperty, number[]>>;
      };
  /** The In and Out marks in seconds, Out exclusive; absent when neither is set. */
  range?: EditorRange;
}

/** A note marked on the picture, ready to save. With strokes it is a drawing, otherwise a comment. */
export interface EditorReviewDraft {
  id?: string;
  time: number;
  /** The start of the last frame the note covers. */
  endTime?: number;
  compositionPath: string;
  /** Where its pin sits. */
  point?: EditorPoint;
  strokes: EditorPoint[][];
  elementIds: string[];
}
