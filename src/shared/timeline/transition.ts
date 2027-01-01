import { isAudioKind } from "./schema";
import type { Clip, Transition } from "./schema";

/** Frames of a transition before its cut; the rest come after it. */
export const framesBefore = ({ duration, alignment }: Transition) =>
  alignment === "start"
    ? 0
    : alignment === "end"
      ? duration
      : Math.floor(duration / 2);

/** Sound fades in frames: in at an open start, centred across a cut, out at an open end. */
export const SOUND_FADES = { in: 3, cross: 2, out: 3 };

export const framesAfter = (transition: Transition) =>
  transition.duration - framesBefore(transition);

/** Titles and authored elements own their animation, so only media and scenes take a transition. */
export const takesTransition = (clip: Pick<Clip, "kind" | "captions">) =>
  clip.kind === "video" ||
  clip.kind === "image" ||
  (clip.kind === "composition" && !clip.captions) ||
  isAudioKind(clip.kind);

export const sameTransition = (a: Transition | null, b: Transition | null) =>
  a !== null &&
  b !== null &&
  a.kind === b.kind &&
  a.duration === b.duration &&
  a.alignment === b.alignment;

/** What the editor calls each kind. */
export const TRANSITION_NAMES: Record<Transition["kind"], string> = {
  dissolve: "Cross dissolve",
  dip: "Dip to black",
};
