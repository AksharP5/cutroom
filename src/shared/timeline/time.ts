import type { Fps, InsertClip, InsertComposition } from "./schema.ts";
import { isAudioKind } from "./schema.ts";

/** Exact time of a frame, for seeking. */
export const frameTime = (frames: number, fps: Fps) =>
  (frames * fps.den) / fps.num;

/**
 * The first frame at or after a time, as the runtime shows clips: a boundary within a thousandth
 * of a frame counts as on that frame (core `exportClipWindow`).
 */
export const toFrames = (seconds: number, fps: Fps) =>
  // Adding zero turns the -0 that ceil returns just below zero into 0.
  Math.ceil((seconds * fps.num) / fps.den - 1e-3) + 0;

/** Sound runs through its last sample. Video uses whole frames, allowing
 * one tick of the container clock for a count such as 31 pictures in 1.033s. */
export function mediaFrames(
  kind: InsertClip["kind"] | InsertComposition["kind"],
  seconds: number,
  fps: Fps,
) {
  if (isAudioKind(kind)) return toFrames(seconds, fps);
  const tick = kind === "video" ? 0.001 : 0;
  const count = Math.floor(((seconds + tick) * fps.num) / fps.den + 1e-6);
  return kind === "video" && seconds > 0 ? Math.max(1, count) : count;
}
