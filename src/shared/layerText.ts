import { z } from "zod";
import {
  ElementStyleEditSchema,
  ElementStyleSchema,
} from "./timeline/elementStyle";
import { CommandBatchSchema, canonicalText } from "./timeline/schema";

export const LayerTextQuerySchema = z.object({
  composition: z.string().default("index.html"),
  clipId: z.string().min(1),
});

export const LayerTextUpdateSchema = LayerTextQuerySchema.extend({
  expectedVersion: z.string().min(1),
  layerId: z.string().min(1),
  noteId: CommandBatchSchema.shape.noteId,
  text: z
    .string()
    .max(20_000)
    .overwrite(canonicalText)
    .refine((text) => text.length > 0, "Text cannot be empty.")
    .optional()
    .describe("New words, for a part whose reason is null"),
  style: ElementStyleEditSchema.optional().describe(
    "The part's look, as setClip.style takes it. null puts a field back to the composition's styles",
  ),
  opacity: z.number().min(0).max(1).nullable().optional(),
}).strict();

export const LayerTextSnapshotSchema = LayerTextQuerySchema.extend({
  version: z.string(),
  locked: z.boolean(),
  layers: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      reason: z.string().nullable(),
    }),
  ),
  parts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      tag: z.string(),
      /** How many parts hold it. */
      depth: z.number().int().nonnegative(),
      /** Its own words, or null when it has none. */
      text: z.string().nullable(),
      /** Why the words can only change in the source. Its look always can. */
      reason: z.string().nullable(),
      style: ElementStyleSchema,
      opacity: z.number().nullable(),
    }),
  ),
});

export type LayerTextSnapshot = z.infer<typeof LayerTextSnapshotSchema>;
export type LayerTextUpdate = z.infer<typeof LayerTextUpdateSchema>;
export type ClipPart = LayerTextSnapshot["parts"][number];
