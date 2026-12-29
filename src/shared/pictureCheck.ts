import { z } from "zod";

/** One thing on screen that reads as a mistake, over the timeline frames `from` up to `to`. */
export const PictureProblemSchema = z.object({
  code: z.enum(["empty_picture", "text_cut_off", "text_overlap"]),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  /** A frame that shows it. */
  frame: z.number().int().nonnegative(),
  clipIds: z.array(z.string()),
  message: z.string(),
});
export type PictureProblem = z.infer<typeof PictureProblemSchema>;

export const PictureCheckSchema = z.object({
  revision: z.string(),
  /** Frames drawn, and how many it takes to see every title and graphic. */
  checkedFrames: z.number().int().nonnegative(),
  neededFrames: z.number().int().nonnegative(),
  problems: z.array(PictureProblemSchema),
});
