import { z } from "zod";

export const loudnessStems = ["dialogue", "music", "effects"] as const;
export type LoudnessStem = (typeof loudnessStems)[number];

/** LUFS, LU or dB to one decimal; null when the meter's gate hears nothing. */
const level = z.number().nullable();
/** A 3-second stretch of the mix, in timeline frames with an exclusive end. */
const StretchSchema = z.object({
  start: z.int(),
  end: z.int(),
  lufs: z.number(),
});

/** The timeline's mix measured with FFmpeg's EBU R128 meter. */
export const LoudnessReportSchema = z.object({
  lufs: level,
  range: level,
  truePeak: level,
  loudest: z.array(StretchSchema),
  quietest: z.array(StretchSchema),
  stems: z.record(
    z.enum(loudnessStems),
    z.object({ lufs: level, peak: level, tracks: z.array(z.int()) }),
  ),
});
export type LoudnessReport = z.infer<typeof LoudnessReportSchema>;
