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

/** Titles fade with their own entrance and exit, and sound with its own fades. */
export const takesPictureFade = (clip: Pick<Clip, "kind" | "captions">) =>
  takesTransition(clip) && !isAudioKind(clip.kind);

/** The frames of a clip its picture fade at one edge can use, beside what the other edge holds. */
export const pictureFadeRoom = (clip: Clip, edge: "in" | "out") =>
  clip.duration -
  (edge === "in"
    ? clip.transitionOut
      ? framesBefore(clip.transitionOut)
      : (clip.pictureFadeOut ?? 0)
    : clip.transitionIn
      ? framesAfter(clip.transitionIn)
      : (clip.pictureFadeIn ?? 0));

/** A clip with these picture fades. One of no length is left out. */
export function withPictureFades(
  { pictureFadeIn: _in, pictureFadeOut: _out, ...clip }: Clip,
  fadeIn: number | undefined,
  fadeOut: number | undefined,
): Clip {
  return {
    ...clip,
    ...(fadeIn && { pictureFadeIn: fadeIn }),
    ...(fadeOut && { pictureFadeOut: fadeOut }),
  };
}

/**
 * The clip with picture fades that fit it: none under a transition at the same edge, and shorter
 * ones once a trim leaves too few frames for both edges.
 */
export function fitPictureFades(clip: Clip): Clip {
  const { pictureFadeIn = 0, pictureFadeOut = 0 } = clip;
  if (!pictureFadeIn && !pictureFadeOut) return clip;
  if (!takesPictureFade(clip)) return withPictureFades(clip, 0, 0);
  const wanted = {
    in: clip.transitionIn ? 0 : pictureFadeIn,
    out: clip.transitionOut ? 0 : pictureFadeOut,
  };
  const room = Math.max(
    0,
    clip.duration -
      (clip.transitionIn ? framesAfter(clip.transitionIn) : 0) -
      (clip.transitionOut ? framesBefore(clip.transitionOut) : 0),
  );
  const total = wanted.in + wanted.out;
  const fadeIn =
    total > room ? Math.round((wanted.in * room) / total) : wanted.in;
  const fadeOut = total > room ? room - fadeIn : wanted.out;
  return fadeIn === pictureFadeIn && fadeOut === pictureFadeOut
    ? clip
    : withPictureFades(clip, fadeIn, fadeOut);
}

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
