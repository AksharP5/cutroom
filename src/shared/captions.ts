import { z } from "zod";
import { fontFamily } from "./timeline/elementStyle";
import { KeyframeValueSchemas } from "./timeline/schema";

export const CaptionWordTransformSchema = z.strictObject({
  x: KeyframeValueSchemas.position.shape.x
    .optional()
    .describe("Horizontal offset in composition pixels"),
  y: KeyframeValueSchemas.position.shape.y
    .optional()
    .describe("Vertical offset in composition pixels"),
  scale: KeyframeValueSchemas.scale.shape.x
    .optional()
    .describe("Uniform scale, where 1 is the word's original size"),
  rotation: KeyframeValueSchemas.rotation
    .optional()
    .describe("Clockwise rotation in degrees"),
});
export type CaptionWordTransform = z.infer<typeof CaptionWordTransformSchema>;
export const CAPTION_WORD_TRANSFORM_DEFAULTS = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
} as const;

/** Looks a caption composition can take. Each is one stylesheet in the captions file. */
export const CAPTION_STYLES = ["karaoke", "highlight", "plain"] as const;
export const CaptionStyleSchema = z
  .enum(CAPTION_STYLES)
  .describe(
    "karaoke: words light up as they are spoken; highlight: the spoken word gets a colour block; plain: the whole line at once",
  );
export const CAPTION_STYLE_LABELS: Record<CaptionStyle, string> = {
  karaoke: "Karaoke",
  highlight: "Word highlight",
  plain: "Plain",
};

const captionFont = fontFamily.nullable();

export const SubtitleFormatSchema = z.enum(["srt", "vtt"]);

/** Caption text is plain words on one line; markup in it is shown as written, never parsed. */
export const captionText = (text: string) => text.replace(/\s+/g, " ").trim();

const WORD = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su;
/** A word without the punctuation around it. */
export const bareWord = (text: string) => WORD.exec(text)?.[2] ?? text;
export const replaceBareWord = (text: string, word: string) =>
  text.replace(
    WORD,
    (_, before: string, _word: string, after: string) => before + word + after,
  );

const seconds = z.number().finite().nonnegative();
const wordId = z.string().min(1).max(200);
const wordText = z.string().min(1).max(2_000);
const wordTransforms = z.record(wordId, CaptionWordTransformSchema);
const captionLines = z.array(z.array(wordId).min(1).max(100)).max(50_000);
const captionColor = z
  .string()
  .regex(/^#[\da-f]{6}$/i, "Use a colour as #rrggbb.");
export const MAX_CAPTION_WORDS = 12;
export const CAPTION_COLORS = {
  textColor: "#ffffff",
  highlightColor: "#ffd54a",
};
export function captionPaint(
  style: CaptionStyle,
  {
    textColor = CAPTION_COLORS.textColor,
    highlightColor = CAPTION_COLORS.highlightColor,
  }: CaptionLayout,
) {
  if (style === "plain") return { color: textColor, backgroundColor: "" };
  const channels = (hex: string) =>
    [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  const text = channels(textColor);
  const accent = channels(highlightColor);
  const blend = (to: number[], alpha = "1") =>
    `rgb(${text.map((channel, index) => `calc(${channel} + ${to[index]! - channel} * var(--now))`).join(" ")} / ${alpha})`;
  if (style === "karaoke")
    return {
      color: blend(accent, "calc(.5 + .5 * var(--started))"),
      backgroundColor: "",
    };
  const luminance = accent.reduce((sum, channel, index) => {
    const value = channel / 255;
    const linear =
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
  }, 0);
  return {
    color: blend(luminance < 0.19 ? [255, 255, 255] : [17, 17, 17]),
    backgroundColor: `rgb(${accent.join(" ")} / var(--now))`,
  };
}
export const CaptionLayoutSchema = z.strictObject({
  bottom: z.number().min(0).max(95).optional(),
  fontSize: z.number().positive().optional(),
  hold: z.boolean().optional(),
  lines: captionLines.optional(),
  textColor: captionColor.optional(),
  highlightColor: captionColor.optional(),
  wordsPerLine: z
    .number()
    .int()
    .min(1)
    .max(MAX_CAPTION_WORDS)
    .nullable()
    .optional(),
});
export type CaptionLayout = z.infer<typeof CaptionLayoutSchema>;
/** A caption word: the transcript word it came from, its shown text, and when it is spoken. */
export const CaptionWordSchema = z.object({
  id: wordId,
  text: wordText,
  /** Seconds from the start of the captions clip. */
  start: seconds,
});
/** One line on screen, shown over `[start, end)` seconds of the captions clip. */
export const CaptionGroupSchema = z
  .object({
    start: seconds,
    end: seconds,
    words: z.array(CaptionWordSchema).min(1).max(100),
  })
  .refine(
    (group) => group.end > group.start,
    "A caption must end after it starts.",
  );
export const CaptionsSchema = z.object({
  style: CaptionStyleSchema,
  font: captionFont,
  transcriptId: z.string().min(1).max(200),
  layout: CaptionLayoutSchema.optional(),
  groups: z.array(CaptionGroupSchema).max(50_000),
  /** Corrections also belong to words which are temporarily cut from these lines. */
  edits: z.record(wordId, wordText).default({}),
  wordTransforms: wordTransforms.default({}),
});

/** The generated captions files a composition plays, each with its transcript and its lines in its own time, in seconds. */
export const CaptionsFilesSchema = z.object({
  files: z.array(
    z.object({
      file: z.string(),
      transcriptId: z.string(),
      lines: z.array(
        z.object({ start: z.number(), end: z.number(), text: z.string() }),
      ),
    }),
  ),
});
export type CaptionsFiles = z.infer<typeof CaptionsFilesSchema>;

/**
 * What laying a captions file out again would replace, when someone changed it by hand: where its
 * lines break and when they show, or its stylesheet and markup.
 */
export const CaptionHandEditSchema = z.enum(["lines", "styling"]);
export type CaptionHandEdit = z.infer<typeof CaptionHandEditSchema>;
export const handEditsText = (edits: readonly CaptionHandEdit[]) =>
  edits
    .map((edit) => (edit === "lines" ? "line breaks and timing" : "styling"))
    .join(", and ");

/** What the editor and agents read about one transcript's captions. */
export const CaptionsViewSchema = z.object({
  transcriptId: z.string(),
  /** The composition the captions clip is on. */
  sourceFile: z.string(),
  /** The captions composition file. */
  file: z.string(),
  clipId: z.string(),
  style: CaptionStyleSchema,
  /** The family the captions were given, or null for Instrument Sans where their timeline declares it, else Inter. */
  font: captionFont,
  /** Families the captions' timeline declares, which `font` can name. */
  fonts: z.array(z.string()),
  layout: CaptionLayoutSchema.required(),
  /** True when the captions no longer show the words where they play, or fit another picture size. */
  stale: z.boolean(),
  /** What laying the captions out again would replace in a file changed by hand. */
  handEdits: z.array(CaptionHandEditSchema).default([]),
  /** Lines in the composition's time, in seconds, as an SRT export writes them. */
  cues: z.array(
    z.object({ start: z.number(), end: z.number(), text: z.string() }),
  ),
  /** Corrections by transcript word id, including words currently cut from the captions. */
  edits: z.record(z.string(), z.string()),
  /** Geometry overrides by transcript word ID. */
  wordTransforms: wordTransforms.default({}),
  /** What an agent should know about how these captions sit on the picture. */
  notices: z.array(z.string()).optional(),
});

const noteId = z
  .string()
  .min(1)
  .optional()
  .describe(
    "The claimed review note this edit addresses; required when several notes are claimed",
  );
const transcriptId = z
  .string()
  .min(1)
  .describe("Transcript ID from transcripts_list");
export const CaptionsEditSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("layout"),
    transcriptId,
    bottom: CaptionLayoutSchema.shape.bottom
      .nullable()
      .describe(
        "Height from the bottom as a percentage of the picture. Null restores automatic placement.",
      ),
    fontSize: CaptionLayoutSchema.shape.fontSize
      .nullable()
      .describe(
        "Font size in picture pixels. Scales with the shorter side. Null restores automatic size.",
      ),
    textColor: captionColor
      .nullable()
      .optional()
      .describe("Caption text as #rrggbb. Null restores white."),
    highlightColor: captionColor
      .nullable()
      .optional()
      .describe(
        "Spoken word or highlight block as #rrggbb. Null restores the default.",
      ),
    wordsPerLine: CaptionLayoutSchema.shape.wordsPerLine.describe(
      "Maximum words per automatic line. Null restores automatic length. Chosen splits and joins stay.",
    ),
    hold: z
      .boolean()
      .optional()
      .describe("Keep each line visible until the next starts."),
    lines: captionLines
      .nullable()
      .optional()
      .describe(
        "Split or join layout.lines from captions_list. Keep the same word IDs in the same order, including temporarily cut words. Null restores automatic line breaks.",
      ),
    noteId,
  }),
  z
    .object({
      action: z.literal("generate"),
      transcriptId,
      style: CaptionStyleSchema.optional().describe(
        "Defaults to the captions' current style, or karaoke for new captions",
      ),
      replaceHandEdits: z
        .boolean()
        .optional()
        .describe(
          "Required to rewrite captions whose captions_list handEdits is not empty: it replaces those edits",
        ),
      noteId,
    })
    .describe(
      "Write the transcript's captions as one captions clip on its own track, or rewrite existing ones to follow the transcript's current timing and cuts. Edited words keep their text.",
    ),
  z
    .object({
      action: z.literal("style"),
      transcriptId,
      style: CaptionStyleSchema,
      noteId,
    })
    .describe("Change existing captions' look; words and timing stay."),
  z
    .object({
      action: z.literal("font"),
      transcriptId,
      font: captionFont.describe(
        "A family the project declares with @font-face (fonts_list), or null for the default: Instrument Sans where the timeline declares it, otherwise Inter",
      ),
      noteId,
    })
    .describe("Change existing captions' font; words and timing stay."),
  z
    .object({
      action: z.literal("word"),
      transcriptId,
      wordId: z.string().min(1).max(200),
      text: z
        .string()
        .max(200)
        .overwrite(captionText)
        .refine((text) => text.length > 0, "A caption word cannot be empty.")
        .describe(
          "The word as captions show it. The transcript keeps its own text; regenerating keeps this edit",
        ),
      noteId,
    })
    .describe("Change one caption word's text."),
  z
    .object({
      action: z.literal("words"),
      transcriptId,
      wordIds: z.array(wordId).min(1).max(200_000),
      text: z
        .string()
        .max(200)
        .overwrite(captionText)
        .refine((text) => text.length > 0, "A caption word cannot be empty.")
        .describe("The word to show, without the punctuation around it"),
      noteId,
    })
    .describe(
      "Show the same corrected word for several transcript words, such as a name misheard throughout. Each keeps the punctuation around it. Cut words take the correction too.",
    ),
  z
    .object({
      action: z.literal("transform"),
      transcriptId,
      wordIds: z.array(wordId).min(1).max(200_000),
      transform: CaptionWordTransformSchema.nullable().describe(
        "Set the specified properties on each word. Pass null to reset every property on selected words.",
      ),
      noteId,
    })
    .describe(
      "Move, scale or rotate selected caption words without changing their text or timing.",
    ),
]);

/** Limits that keep an imported subtitle file within what an editor session can hold. */
export const SUBTITLE_LIMITS = {
  bytes: 2 * 1024 * 1024,
  cues: 20_000,
  /** Characters of text in one cue. */
  cueText: 2_000,
  /** The longest timestamp, as long as the longest project. */
  seconds: 86_400,
} as const;

export const SubtitleImportSchema = z.object({
  mediaPath: z.string().min(1),
  sourceFile: z.string().default("index.html"),
  language: z.string().default("en"),
  format: SubtitleFormatSchema,
  text: z
    .string()
    .max(SUBTITLE_LIMITS.bytes, "Subtitle files can be up to 2 MB.")
    .describe(
      "The whole SRT or WebVTT file. Times are seconds into the media file",
    ),
});

export type CaptionStyle = z.infer<typeof CaptionStyleSchema>;
export type CaptionWord = z.infer<typeof CaptionWordSchema>;
export type CaptionGroup = z.infer<typeof CaptionGroupSchema>;
export type Captions = z.infer<typeof CaptionsSchema>;
export type CaptionsView = z.infer<typeof CaptionsViewSchema>;
export type CaptionsEdit = z.infer<typeof CaptionsEditSchema>;
export type SubtitleFormat = z.infer<typeof SubtitleFormatSchema>;
export type SubtitleImport = z.infer<typeof SubtitleImportSchema>;
