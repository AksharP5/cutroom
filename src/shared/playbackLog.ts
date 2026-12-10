import { z } from "zod";

export const REASON_LENGTH = 1000;

/** What the editor reports about one stretch of playback, at most 5 seconds long. */
export const PlaybackSampleSchema = z.strictObject({
  project: z.string().min(1).max(200),
  /** `gpu` while the footage pipeline draws the picture, `html` while HyperFrames does. */
  path: z.enum(["gpu", "html"]),
  /** Why the footage pipeline is not drawing, on the `html` path. */
  reason: z.string().max(REASON_LENGTH).nullable(),
  clips: z.int().nonnegative(),
  /** Timeline frames per real frame: negative in reverse. */
  rate: z.number(),
  ms: z.number().nonnegative(),
  due: z.int().nonnegative(),
  onTime: z.int().nonnegative(),
  longestGapMs: z.int().nonnegative(),
  longTasks: z.int().nonnegative(),
  longestTaskMs: z.int().nonnegative(),
  seek: z.boolean(),
  hidden: z.boolean(),
  exporting: z.boolean(),
});
export type PlaybackSample = z.infer<typeof PlaybackSampleSchema>;

/** One line of `<data dir>/logs/playback.jsonl`. */
export const PlaybackLineSchema = PlaybackSampleSchema.extend({
  at: z.iso.datetime(),
  mediaJobs: z.boolean(),
});
