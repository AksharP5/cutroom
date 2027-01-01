import { clipEnd } from "./apply";
import { retimeKeyframes } from "./keyframes";
import { frames, nearestFrame } from "./piece";
import { mapRegionTiming } from "./region";
import type { Clip, Fps, Transition } from "./schema";

/**
 * Copied clips counted in another timeline's frames, for the editor to show and take attributes
 * from. The server works a paste out from the source, where a sound can end a frame apart.
 */
export function clipsAtRate(
  clips: readonly Clip[],
  from: Fps,
  to: Fps,
): Clip[] {
  const at = (frame: number) => Number(nearestFrame(frames(frame, from), to));
  const atLeastOne = (length: number) => Math.max(1, at(length));
  const transition = (value: Transition | null) =>
    value && { ...value, duration: atLeastOne(value.duration) };
  return clips.map((clip) => {
    const start = at(clip.start);
    return {
      ...clip,
      start,
      duration: Math.max(1, at(clipEnd(clip)) - start),
      fadeIn: at(clip.fadeIn),
      fadeOut: at(clip.fadeOut),
      transitionIn: transition(clip.transitionIn),
      transitionOut: transition(clip.transitionOut),
      keyframes: retimeKeyframes(clip.keyframes, at),
      region: clip.region && mapRegionTiming(clip.region, at),
      title: clip.title && {
        ...clip.title,
        in: { ...clip.title.in, frames: at(clip.title.in.frames) },
        out: { ...clip.title.out, frames: at(clip.title.out.frames) },
      },
      ...(clip.sceneSteps && {
        sceneSteps: clip.sceneSteps.map((step) => ({
          ...step,
          frame: at(step.frame),
        })),
      }),
    };
  });
}
