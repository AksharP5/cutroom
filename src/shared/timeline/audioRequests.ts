import { DEFAULT_CARVE } from "@hyperframes/core/audio-carve";
import { z } from "zod";

const clipId = z.string().min(1).max(200);
/** A whole dialogue track in one request, such as 438 voice clips. */
const MAX_CLIPS = 2_000;

export const DuckRequestSchema = z.object({
  bed: clipId.describe("The clip to duck, such as a music bed"),
  voices: z
    .array(clipId)
    .min(1)
    .max(MAX_CLIPS)
    .optional()
    .describe(
      "The voice clips to duck under. Omit to use every other clip with sound that plays over the bed, on a track whose role is dialogue or voiceover, or on a track without a role when it is not named like music or effects",
    ),
  depth: z
    .number()
    .min(-40)
    .max(-1)
    .default(-12)
    .describe("How far the bed comes down under the voice, in dB"),
  attack: z
    .number()
    .min(0)
    .max(2)
    .default(0.25)
    .describe("Seconds the bed takes to come down, ending as the voice starts"),
  release: z
    .number()
    .min(0)
    .max(5)
    .default(0.6)
    .describe("Seconds the bed takes to come back up after the voice stops"),
});
export type DuckRequest = z.infer<typeof DuckRequestSchema>;

export const CarveRequestSchema = DuckRequestSchema.pick({
  voices: true,
}).extend({
  bed: clipId.describe("The clip to carve, such as a music bed"),
  strength: z
    .number()
    .min(0)
    .max(1)
    .default(DEFAULT_CARVE.strength)
    .describe(
      "How hard to carve, 0 to 1: deeper cuts in more of the bands the voice speaks in",
    ),
});

export const LoudnessRequestSchema = z.object({
  clipIds: z.array(clipId).min(1).max(MAX_CLIPS),
  mode: z.literal("even").optional(),
  target: z
    .number()
    .min(-40)
    .max(-5)
    .default(-16)
    .describe("Integrated loudness to reach, in LUFS. Ignored in even mode"),
});

export const SyncRequestSchema = z.object({
  clipIds: z
    .array(z.string().min(1))
    .min(2)
    .describe(
      "Clips of two or more files recorded together; their linked partners come too",
    ),
  cameraId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A clip of the camera file, which stays put. Omitted: the file whose role is camera, else the one on the upper picture track",
    ),
});
