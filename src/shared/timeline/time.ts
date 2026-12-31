import type { Fps, InsertClip, InsertComposition } from "./schema.ts";

/** Exact time of a frame, for seeking. */
export const frameTime = (frames: number, fps: Fps) =>
  (frames * fps.den) / fps.num;

/** MP4 and Matroska can report 31 pictures at 30 fps as 1.033 seconds.
 * Allow one tick of their millisecond clock, then keep only whole frames. */
export function mediaFrames(
  kind: InsertClip["kind"] | InsertComposition["kind"],
  seconds: number,
  { num, den }: Fps,
) {
  const tick = kind === "video" ? 0.001 : 0;
  const count = Math.floor(((seconds + tick) * num) / den + 1e-6);
  return kind === "video" && seconds > 0 ? Math.max(1, count) : count;
}
