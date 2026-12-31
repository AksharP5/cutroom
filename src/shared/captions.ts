import { z } from "zod";
import { fontFamily } from "./timeline/elementStyle";
import { KeyframeValueSchemas } from "./timeline/schema";
import type { TranscriptView } from "./project";

export const CaptionWordTransformSchema = z.strictObject({
  x: KeyframeValueSchemas.position.shape.x
    .optional()
    .describe("Composition pixels right"),
  y: KeyframeValueSchemas.position.shape.y
    .optional()
    .describe("Composition pixels down"),
  scale: KeyframeValueSchemas.scale.shape.x
    .optional()
    .describe("1 is the word's original size"),
  rotation: KeyframeValueSchemas.rotation
    .optional()
    .describe("Degrees clockwise"),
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
/** The most spoken words one correction covers. */
export const MAX_CORRECTED_WORDS = 4;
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
    /** The line ends early, where the timeline cuts away to another clip. */
    cutAway: z.boolean().optional(),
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
  /**
   * Corrections also belong to words which are temporarily cut from these lines. A word whose
   * correction is empty shows with the word before it, as "room" does in "Cut room" read as "Cutroom".
   */
  edits: z.record(wordId, wordText.or(z.literal(""))).default({}),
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
  /** The first thing that makes them stale. */
  staleReason: z.string().optional(),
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

/** The captions to read, and the seconds of the composition to read their lines from. */
export const CaptionsRangeSchema = z.object({
  transcriptId: z
    .string()
    .optional()
    .describe("One transcript's captions; omit for all"),
  from: z.coerce
    .number()
    .nonnegative()
    .optional()
    .describe("Composition seconds; lines ending after it are returned"),
  to: z.coerce
    .number()
    .positive()
    .optional()
    .describe("Composition seconds; lines starting before it are returned"),
});

const noteId = z.string().min(1).optional();
const transcriptId = z.string().min(1);
export const CaptionsEditSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("layout"),
    transcriptId,
    bottom: CaptionLayoutSchema.shape.bottom
      .nullable()
      .describe("Percent of the picture up from the bottom."),
    fontSize: CaptionLayoutSchema.shape.fontSize
      .nullable()
      .describe("Picture pixels. Scales with the shorter side."),
    textColor: captionColor
      .nullable()
      .optional()
      .describe("#rrggbb. Null is white."),
    highlightColor: captionColor
      .nullable()
      .optional()
      .describe("Spoken word or highlight block, #rrggbb."),
    wordsPerLine: CaptionLayoutSchema.shape.wordsPerLine.describe(
      "Maximum words per automatic line. Chosen splits and joins stay.",
    ),
    hold: z
      .boolean()
      .optional()
      .describe("Keep each line up until the next starts."),
    lines: captionLines
      .nullable()
      .optional()
      .describe(
        "Lines from captions_list, split or joined: all its word IDs from first to last, in order, no cut words. Other lines stay.",
      ),
    noteId,
  }),
  z
    .object({
      action: z.literal("generate"),
      transcriptId,
      style: CaptionStyleSchema.optional().describe(
        "Defaults to the current style, or karaoke for new captions",
      ),
      replaceHandEdits: z
        .boolean()
        .optional()
        .describe(
          "Required when handEdits is not empty: it replaces those edits",
        ),
      noteId,
    })
    .describe("Write the captions for the current timing and cuts."),
  z
    .object({
      action: z.literal("style"),
      transcriptId,
      style: CaptionStyleSchema,
      noteId,
    })
    .describe("Change the look of existing captions."),
  z
    .object({
      action: z.literal("font"),
      transcriptId,
      font: captionFont.describe(
        "A family from fonts_list, or null for the default",
      ),
      noteId,
    })
    .describe("Change the font of existing captions."),
  z.object({
    action: z.literal("word"),
    transcriptId,
    wordId: z.string(),
    text: z
      .string()
      .max(200)
      .overwrite(captionText)
      .refine((text) => text.length > 0, "A caption word cannot be empty.")
      .describe(
        "As captions show it, kept when regenerating. The transcript keeps its own text",
      ),
    noteId,
  }),
  z
    .object({
      action: z.literal("words"),
      transcriptId,
      wordIds: z
        .array(
          z.union([
            z.string(),
            z.array(z.string()).min(1).max(MAX_CORRECTED_WORDS),
          ]),
        )
        .min(1)
        .max(200_000)
        .describe(
          'Nest neighbouring ids for a name heard as several words: [["w1","w2"],"w9"]',
        ),
      text: z
        .string()
        .max(200)
        .overwrite(captionText)
        .refine((text) => text.length > 0, "A caption word cannot be empty.")
        .describe("Without punctuation around it"),
      noteId,
    })
    .describe(
      "Correct several words at once, such as a name misheard throughout. Each keeps its punctuation; cut words change too.",
    ),
  z
    .object({
      action: z.literal("transform"),
      transcriptId,
      wordIds: z.array(z.string()).min(1).max(200_000),
      transform: CaptionWordTransformSchema.nullable().describe(
        "Properties to set on each word; null resets them all.",
      ),
      noteId,
    })
    .describe("Move, scale or rotate words; text and timing stay."),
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
export type CaptionsRange = z.infer<typeof CaptionsRangeSchema>;
export type CaptionsEdit = z.infer<typeof CaptionsEditSchema>;
export type SubtitleFormat = z.infer<typeof SubtitleFormatSchema>;
export type SubtitleImport = z.infer<typeof SubtitleImportSchema>;

/**
 * A transcript's words wherever captions show them: each at its place in the script, then again
 * at each other place it plays, such as a quote the video opens on. A clip that repeats words
 * while others are spoken adds none, since only one line fits at once.
 */
export function captionedWords({
  words,
  clips,
}: Pick<TranscriptView, "words" | "clips">) {
  const shown = words.flatMap(({ timelineStart }) => timelineStart ?? []);
  const repeats: TranscriptView["words"] = [];
  let reached = -Infinity;
  for (const clip of clips) {
    const own = new Set<number | null>();
    const plays = clip.words
      .flatMap((word) => {
        if (typeof word !== "number") return [word];
        own.add(words[word]!.timelineStart);
        return [];
      })
      .sort((a, b) => a.timelineStart - b.timelineStart);
    if (!plays.length) continue;
    const first = plays[0]!.timelineStart;
    const last = plays.at(-1)!.timelineStart;
    if (
      first <= reached ||
      shown.some((at) => at >= first && at <= last && !own.has(at))
    )
      continue;
    reached = last;
    for (const { index, ...play } of plays)
      repeats.push({ ...words[index]!, scrap: undefined, ...play });
  }
  return repeats.length ? [...words, ...repeats] : words;
}
