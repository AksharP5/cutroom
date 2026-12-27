import { z } from "zod";
import {
  ElementStyleEditSchema,
  ElementStyleSchema,
} from "./timeline/elementStyle";
import type { StyleField } from "./timeline/elementStyle";
import { CommandBatchSchema, canonicalText } from "./timeline/schema";

export const LayerTextQuerySchema = z.object({
  composition: z.string().default("index.html"),
  clipId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A timed graphic. Leave it out for the elements of the composition outside its clips, as most of a scene's are",
    ),
});

const LOOKS = {
  fontFamily: "font",
  fontSize: "size",
  fontWeight: "weight",
  italic: "italic",
  letterSpacing: "tracking",
  lineHeight: "leading",
  color: "colour",
  textAlign: "alignment",
  textTransform: "case",
  stroke: "stroke",
  fill: "fill",
  border: "border",
  borderRadius: "radius",
  shadow: "shadow",
  blur: "blur",
  width: "width",
  height: "height",
  objectFit: "fit",
  blend: "blend",
  mask: "mask",
  opacity: "opacity",
} as const satisfies Record<StyleField | "opacity", string>;
export type LookField = keyof typeof LOOKS;
export const LOOK_FIELDS = Object.keys(LOOKS) as [LookField, ...LookField[]];

/** Says which of a part's look fields only the script can change. */
export const scriptedLookReason = (fields: readonly LookField[]) =>
  `A script sets this part's ${new Intl.ListFormat("en-GB").format(
    fields.map((field) => LOOKS[field]),
  )} at runtime. Edit ${fields.length > 1 ? "them" : "it"} in Source.`;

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
      /** Why the words can only change in the source. */
      reason: z.string().nullable(),
      /** A script shows other words in place of these later on. */
      replaced: z.boolean(),
      /** The look fields a script sets, which can only change in the source. */
      scripted: z.array(z.enum(LOOK_FIELDS)),
      style: ElementStyleSchema,
      opacity: z.number().nullable(),
    }),
  ),
});

export type LayerTextSnapshot = z.infer<typeof LayerTextSnapshotSchema>;
export type LayerTextUpdate = z.infer<typeof LayerTextUpdateSchema>;
export type ClipPart = LayerTextSnapshot["parts"][number];
