import { z } from "zod";

/** Seconds on the timeline whose caption lines an edit's answer should carry. */
export const CaptionTimesSchema = z
  .array(z.number().nonnegative())
  .max(2)
  .optional();

/** The lines of each captions file near those times, as the file has them once the edit is saved. */
export const NearbyCaptionsSchema = z.array(
  z.object({
    file: z.string(),
    /** The seconds of the file, from and to, whose lines are all here. */
    spans: z.array(z.tuple([z.number(), z.number()])),
    lines: z.array(
      z.object({
        /** Seconds of the captions file. */
        start: z.number(),
        duration: z.number(),
        html: z.string(),
      }),
    ),
  }),
);

export type NearbyCaptions = z.infer<typeof NearbyCaptionsSchema>;
