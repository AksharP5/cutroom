import { z } from "zod";
import { TranscriptImportSchema, WordSchema } from "./project";

const compact = z.object({
  w: WordSchema.shape.text,
  s: WordSchema.shape.start,
  e: WordSchema.shape.end,
});
const words = z
  .array(z.union([WordSchema, compact]))
  .min(1)
  .max(200_000);
const aligned = z
  .array(
    z.object({
      word: z.string(),
      start: z.number().nullish(),
      end: z.number().nullish(),
    }),
  )
  .max(200_000);
const whisperX = z.object({
  language: z.string().optional(),
  word_segments: aligned.optional(),
  segments: z.array(z.object({ words: aligned.optional() })).optional(),
});

export const AttachmentSchema = z.strictObject({
  mediaPath: z.string().min(1),
  language: z.string().optional(),
  words: words.optional(),
  whisperX: whisperX.optional(),
  file: z.string().min(1).optional(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;
export const ImportScriptSchema = AttachmentSchema.strip().extend({
  sourceFile: TranscriptImportSchema.shape.sourceFile,
  replace: z.boolean().optional(),
});

/** Only take speech from a JSON file. The caller chooses the recording and whether to replace it. */
export function transcriptPayload(value: unknown) {
  if (Array.isArray(value)) return { words: value };
  if (value && typeof value === "object" && "words" in value)
    return { words: value.words };
  return { whisperX: value };
}

/** A script or subtitle file's text. Windows programs save these as UTF-16 or Windows-1252 too. */
export function decodeScript(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}
