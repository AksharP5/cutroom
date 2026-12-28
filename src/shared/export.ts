import { z } from "zod";
import { FpsSchema } from "./timeline/schema.ts";
import type { Fps, Timeline } from "./timeline/schema";
import { frameTime } from "./timeline/time.ts";
import { angleOf, SCENES } from "./timeline/scene.ts";
import { VariableValuesSchema } from "./variables.ts";

export const exportFormats = ["mp4", "mov", "webm", "gif", "wav"] as const;
export const ExportFormatSchema = z.enum(exportFormats);
export const ExportSceneSchema = z.enum(SCENES).exclude(["half"]);
export type ExportScene = z.infer<typeof ExportSceneSchema>;
const angle = z.enum(["cut", "camera", "screen"]);
export type ExportAngle = z.infer<typeof angle>;
export const angleNames: Record<ExportAngle, string> = {
  cut: "As cut",
  camera: "Camera",
  screen: "Screen",
};
const angles = z
  .array(angle)
  .min(2)
  .max(3)
  .refine(
    (values) => new Set(values).size === values.length,
    "Choose each angle once.",
  )
  .optional()
  .describe(
    'Video only: render two or three angles in order from the same edit, e.g. ["cut","camera","screen"]. Use instead of scene. The filename sets the base name.',
  );
export function availableAngles(timeline: Timeline) {
  const roles = new Set(
    timeline.clips.map((clip) => angleOf(timeline, clip)?.role),
  );
  return angle.options.filter((value) => value === "cut" || roles.has(value));
}
const includeOverlays = z
  .boolean()
  .optional()
  .describe(
    "Camera or screen only: keep B-roll, titles and other overlays over the recording (default true). The sound mix stays as cut.",
  );
export type ExportFormat = z.infer<typeof ExportFormatSchema>;
export const GifLoopSchema = z.number().int().min(0).max(65535);
/** What each format carries. MOV and WebM keep transparency, for overlays in another editor. */
export const exportFormatDetails: Record<ExportFormat, string> = {
  mp4: "H.264 / AAC",
  mov: "ProRes 4444 with alpha / AAC",
  webm: "VP9 with alpha / Opus",
  gif: "Animated, no sound",
  wav: "sound only",
};

export const ExportRangeSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  })
  .refine(({ start, end }) => end > start, "Out must follow In.");

/** Integrated loudness an export's sound is gained to, in LUFS, before a true-peak limiter at -1.5 dBTP. */
export const exportLoudnessTargets = [-16, -14] as const;
export const ExportLoudnessSchema = z.literal(exportLoudnessTargets);
export type ExportLoudness = z.infer<typeof ExportLoudnessSchema>;

const nameBytes = new TextEncoder();
export const EXPORT_NAME_LIMIT = 200;
export const MAX_FILENAME_BYTES = 255;
const fitsOnDisk = (name: string) =>
  nameBytes.encode(name).length <= MAX_FILENAME_BYTES;
export const exportNameTooLong = (name: string) =>
  name.length > EXPORT_NAME_LIMIT || !fitsOnDisk(name);
const shortenName = "Shorten the file name before exporting.";
const FilenameSchema = z
  .string()
  .trim()
  .min(1)
  .max(EXPORT_NAME_LIMIT, shortenName)
  .refine(fitsOnDisk, shortenName);

/** Keep whole characters, including their combining marks. Generated names leave
 * room for companion files, angle labels and temporary files on a 255-byte drive. */
export function exportStem(text: string, bytes: number, length = bytes) {
  if (text.length <= length && nameBytes.encode(text).length <= bytes)
    return text;
  let end = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    bytes -= nameBytes.encode(segment).length;
    if (bytes < 0 || end + segment.length > length) break;
    end += segment.length;
  }
  return text.slice(0, end).trimEnd();
}
const mediaFilename = /^[^/\\\x00-\x1f]+\.(mp4|mov|webm|gif|wav)$/i;
const mediaFilenameMessage =
  "Use an MP4, MOV, WebM, GIF or WAV file name without folders.";
/** One path segment that can't climb out of the chosen folder or be hidden or trimmed by the system. */
const folderName = /^(?!\.)[^/\\\x00-\x1f\x7f]+(?<!\.)$/;

const sidecars = {
  stems: z
    .boolean()
    .optional()
    .describe(
      "WAV only: also save the dialogue, music and effects mixes before Main, one WAV per role. Each bus must feed a single stem",
    ),
  chapters: z
    .boolean()
    .optional()
    .describe(
      "Write a .chapters.txt file from at least 3 named markers in the range, spaced at least 10 seconds apart",
    ),
  captions: z
    .literal("srt")
    .optional()
    .describe(
      "Write the captions track as an SRT file timed to the exported range",
    ),
};

/** Extra intent on the existing Studio render request. Omit it for Studio's usual defaults. */
export const ExportOptionsSchema = z.object({
  /** The suggested name can still change if another export gets there first. */
  automaticName: z.boolean().optional(),
  ...sidecars,
  angles,
  scene: ExportSceneSchema.optional(),
  includeOverlays,
  filename: FilenameSchema.regex(mediaFilename, mediaFilenameMessage),
  directory: z.string().trim().min(1),
  /** In the composition's frames. */
  range: ExportRangeSchema.nullable(),
  /** Encode on the GPU when the export is drawn wholly from its sources and NVENC works. */
  gpu: z.boolean().default(true),
  /** Integrated loudness the sound is delivered at, in LUFS; unset skips normalization. */
  loudness: ExportLoudnessSchema.optional(),
});
export type ExportOptions = z.infer<typeof ExportOptionsSchema>;

export const ExportDestinationSchema = ExportOptionsSchema.pick({
  filename: true,
  directory: true,
});

export type ExportDestination = z.infer<typeof ExportDestinationSchema>;

/** Where the next export goes, and the loudness the Export dialog last used for the project. */
export const ExportDefaultsSchema = ExportDestinationSchema.extend({
  loudness: ExportLoudnessSchema.nullable(),
});
export type ExportDefaults = z.infer<typeof ExportDefaultsSchema>;

export const exportQualities = ["draft", "standard", "high"] as const;
export const ExportQualitySchema = z.enum(exportQualities);
export type ExportQuality = z.infer<typeof ExportQualitySchema>;

export const exportSizes = ["project", "1080p", "4k"] as const;
export const ExportSizeSchema = z.enum(exportSizes);
export type ExportSize = z.infer<typeof ExportSizeSchema>;

const sizePresets = {
  landscape: { "1080p": [1920, 1080], "4k": [3840, 2160] },
  portrait: { "1080p": [1080, 1920], "4k": [2160, 3840] },
  square: { "1080p": [1080, 1080], "4k": [2160, 2160] },
} as const;

/**
 * The frame an export renders: the composition's own, or 1080p or 4K in its orientation. The
 * browser draws the page at that size rather than stretching frames. `resolution` is HyperFrames'
 * preset.
 */
export function exportSize(
  choice: ExportSize,
  composition: { width: number; height: number },
):
  | {
      width: number;
      height: number;
      resolution?: `${keyof typeof sizePresets}${"" | "-4k"}`;
    }
  | { problem: string } {
  const { width, height } = composition;
  if (choice === "project") return { width, height };
  const orientation =
    width > height ? "landscape" : width < height ? "portrait" : "square";
  const [targetWidth, targetHeight] = sizePresets[orientation][choice];
  const name = choice === "4k" ? "4K" : choice;
  if (width * targetHeight !== height * targetWidth)
    return {
      problem: `${name} needs a 16:9, 9:16 or square composition, and this one is ${width} × ${height}.`,
    };
  if (targetWidth === width) return { width, height };
  return {
    width: targetWidth,
    height: targetHeight,
    resolution: `${orientation}${choice === "4k" ? "-4k" : ""}`,
  };
}

export const exportRates = [24, 25, 30, 60] as const;
export const ExportRateSchema = z.literal(exportRates);

/** An MP4's picture bitrate cap in Mbps, on top of its quality. */
export const ExportMaxBitrateSchema = z.number().positive();

/** The rate an export plays at. GIF stops at 30 fps, as HyperFrames' render route does. */
export const exportFps = (format: ExportFormat, fps: Fps): Fps =>
  format === "gif" && fps.num / fps.den > 30 ? { num: 30, den: 1 } : fps;

/** A composition's frames as frames of an export at another rate: those whose time falls inside. */
export function retimeFrames(
  frames: { start: number; end: number },
  from: Fps,
  to: Fps,
) {
  const at = (frame: number) =>
    Math.ceil((frame * from.den * to.num) / (from.num * to.den));
  return { start: at(frames.start), end: at(frames.end) };
}

export const ExportStartSchema = ExportDestinationSchema.partial()
  .extend({
    ...sidecars,
    angles,
    scene: ExportSceneSchema.optional().describe(
      "Video only: show every camera and screen piece in this layout without editing the timeline. Omit for As cut. Requires a timeline with scenes.",
    ),
    includeOverlays,
    filename: FilenameSchema.optional().describe(
      "Video or WAV file name, or the Resolve package folder name. Up to 200 characters and 255 UTF-8 bytes.",
    ),
    composition: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The composition to render, such as compositions/intro.html; the root, index.html, when omitted. Ranges, marks, size and rate are that composition's",
      ),
    range: z
      .union([z.enum(["timeline", "marks"]), ExportRangeSchema])
      .optional(),
    quality: ExportQualitySchema.default("standard"),
    format: z
      .enum([...exportFormats, "resolve"])
      .default("mp4")
      .describe(
        "resolve writes a folder for DaVinci Resolve instead of rendering: the timeline as FCPXML linked to the original media, its markers, and a summary of what Resolve can't show",
      ),
    copyMedia: z
      .boolean()
      .default(false)
      .describe(
        "resolve only: copy the media into the folder instead of linking it where it is",
      ),
    gifLoop: GifLoopSchema.optional().describe(
      "GIF loop count. Zero or omitted repeats forever.",
    ),
    size: ExportSizeSchema.default("project").describe(
      "project renders at the composition's size; 1080p and 4K draw the page at that size in its orientation, so a 4K export of a 1080p project is sharp",
    ),
    fps: ExportRateSchema.optional().describe(
      "Frames per second; the composition's own rate when omitted. GIF stops at 30",
    ),
    gpu: z
      .boolean()
      .default(true)
      .describe(
        "Encode on an NVIDIA GPU when every frame is drawn from the sources and NVENC works",
      ),
    maxBitrate: ExportMaxBitrateSchema.optional().describe(
      "MP4 only: the most megabits per second the picture may use, on top of quality, for upload limits; omit for none",
    ),
    loudness: ExportLoudnessSchema.optional().describe(
      "Deliver the sound at -16 or -14 LUFS integrated: one gain measured over the exported range, then a true-peak limiter at -1.5 dBTP; Main and WAV stems are unchanged. Omit to skip normalization. AAC exports still guard against clipping. Not for GIF or resolve",
    ),
    variables: VariableValuesSchema.optional().describe(
      "Composition variable overrides by id, as variables_list declares them, like hyperframes render --variables. Each value must fit its declaration; omitted variables render their defaults. The preview's overrides are not applied unless passed here",
    ),
  })
  .superRefine((input, context) => {
    const { format, filename, maxBitrate, loudness } = input;
    if (input.angles && input.scene)
      context.addIssue({
        code: "custom",
        path: ["angles"],
        message: "Choose either a scene or multiple angles.",
      });
    if (
      (input.scene || input.angles) &&
      (format === "wav" || format === "resolve")
    )
      context.addIssue({
        code: "custom",
        path: ["scene"],
        message: "Choose a video format to override the scene.",
      });
    if (input.stems && format !== "wav")
      context.addIssue({
        code: "custom",
        path: ["stems"],
        message: "Stems need a WAV export.",
      });
    if (
      (format === "resolve" || format === "wav") &&
      (input.chapters || input.captions)
    )
      context.addIssue({
        code: "custom",
        message: "Chapters and captions files need a video export.",
      });
    if (maxBitrate !== undefined && format !== "mp4")
      context.addIssue({
        code: "custom",
        path: ["maxBitrate"],
        message: "A bitrate limit applies to MP4 only.",
      });
    if (loudness !== undefined && (format === "gif" || format === "resolve"))
      context.addIssue({
        code: "custom",
        path: ["loudness"],
        message: "A loudness target applies to MP4, MOV, WebM and WAV.",
      });
    if (filename === undefined) return;
    if (format === "resolve") {
      if (!folderName.test(filename))
        context.addIssue({
          code: "custom",
          path: ["filename"],
          message:
            "Use a folder name without slashes, and without a dot at its start or end.",
        });
      return;
    }
    if (!mediaFilename.test(filename))
      context.addIssue({
        code: "custom",
        path: ["filename"],
        message: mediaFilenameMessage,
      });
  });

/** What a Resolve export wrote: a new folder holding the timeline, its markers and a summary. */
export const ResolveExportSchema = z.object({
  outputPath: z.string().describe("The new folder"),
  timeline: z.string().describe("The FCPXML file to import in Resolve"),
  markers: z
    .string()
    .nullable()
    .describe(
      "The marker EDL for the imported timeline's Media Pool context menu in Resolve, or null without markers",
    ),
  summary: z.string(),
  importScript: z
    .string()
    .nullable()
    .optional()
    .describe("Resolve console script for the complete timeline import"),
  gradeScript: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Resolve console script that imports the timeline and applies the grades",
    ),
  notes: z
    .array(z.string())
    .describe("What Resolve won't show as Cutroom does, one sentence each"),
});
export type ResolveExport = z.infer<typeof ResolveExportSchema>;

/**
 * What an export of one composition is called: the project, then the file's name. A timeline
 * already named after the project, as a duplicate of the main one is, keeps its name.
 */
export const compositionExportName = (
  projectName: string,
  composition: string,
) => {
  if (composition === "index.html") return projectName;
  const name = (composition.split("/").at(-1) ?? composition).replace(
    /\.html?$/i,
    "",
  );
  return name === projectName || name.startsWith(`${projectName} `)
    ? name
    : `${projectName} ${name}`;
};

export const exportFilename = (
  name: string,
  format: ExportFormat = "mp4",
  scene?: ExportScene,
) => {
  const angle = scene === "camera" || scene === "screen" ? ` ${scene}` : "";
  const suffix = `${angle}.${format}`;
  const stem = name.replace(/[/\\\x00-\x1f]/g, "-").trim();
  return `${exportStem(stem, EXPORT_NAME_LIMIT - suffix.length) || "Cut"}${suffix}`;
};

/** A finished render Cutroom made for a project, wherever it was saved. */
export const RenderFileSchema = z.object({
  path: z.string(),
  format: ExportFormatSchema.or(z.literal("resolve")),
  sizeBytes: z.number().nonnegative(),
  modifiedAt: z.number(),
});
export type RenderFile = z.infer<typeof RenderFileSchema>;
export const RendersSchema = z.object({ renders: z.array(RenderFileSchema) });

/** A frame to save as a PNG still, named by the timecode the person saw. */
export const StillRequestSchema = z.object({
  composition: z.string().min(1).default("index.html"),
  time: z.number().nonnegative().finite(),
  timecode: z.string().regex(/^\d{2}:\d{2}:\d{2}:\d{2}$/),
});
export const StillFrameRequestSchema = StillRequestSchema.pick({
  composition: true,
}).extend({
  frame: z
    .number()
    .int()
    .nonnegative()
    .describe("Zero-based composition frame"),
});
export const StillSchema = z.object({ path: z.string(), filename: z.string() });

export const ExportStageSchema = z.object({
  code: z.enum([
    "compile",
    "extract_video",
    "process_audio",
    "start_browsers",
    "capture",
    "encode",
    "assemble",
  ]),
  done: z.number().nonnegative().optional(),
  total: z.number().positive().optional(),
});
export type ExportStage = z.infer<typeof ExportStageSchema>;

export const ExportCaptureNoteSchema = z.object({
  start: z.int().nonnegative(),
  end: z.int().nonnegative(),
  reason: z.string(),
});
export type ExportCaptureNote = z.infer<typeof ExportCaptureNoteSchema>;

/** What a loudness target took: the gain applied, and the most the limiter then lowered a peak. */
export const ExportDeliveryGainSchema = z.object({
  gainDb: z.number(),
  limitedDb: z.number(),
});
export type ExportDeliveryGain = z.infer<typeof ExportDeliveryGainSchema>;
export const ExportDeliveredLoudnessSchema = ExportDeliveryGainSchema.extend({
  lufs: z.number(),
  truePeak: z.number(),
});
export type ExportDeliveredLoudness = z.infer<
  typeof ExportDeliveredLoudnessSchema
>;

const ExportChecksSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("checking") }),
  z.object({ status: z.literal("failed"), error: z.string() }),
  z.object({
    status: z.literal("complete"),
    codec: z.string(),
    width: z.int().positive(),
    height: z.int().positive(),
    fps: FpsSchema,
    videoStart: z.number().nullable(),
    audio: z
      .object({
        codec: z.string(),
        start: z.number(),
        streamStart: z.number().nullable(),
      })
      .nullable(),
    expectedFrames: z.int().positive(),
    frames: z.int().positive(),
    /** Zero-based frames at the export rate, including the range offset. */
    flashes: z.array(z.int().nonnegative()),
  }),
]);
export type ExportChecks = z.infer<typeof ExportChecksSchema>;

const ExportEncoderSchema = z.enum(["libx264", "h264_nvenc"]);

export const AngleResultSchema = z.object({
  angle,
  status: z.enum(["waiting", "rendering", "complete", "failed", "cancelled"]),
  outputPath: z.string(),
  files: z.array(z.string()).optional(),
  error: z.string().optional(),
  notes: z.array(z.string()).optional(),
  sizeBytes: z.number().optional(),
  checks: ExportChecksSchema.optional(),
  loudness: ExportDeliveredLoudnessSchema.optional(),
  audioLoweredDb: z.number().optional(),
  captureNotes: z.array(ExportCaptureNoteSchema).optional(),
  encoder: ExportEncoderSchema.optional(),
  gpuFailure: z.string().optional(),
});
export type AngleResult = z.infer<typeof AngleResultSchema>;

export const ExportJobSchema = z.object({
  jobId: z.string(),
  angles: z.array(AngleResultSchema).optional(),
  projectId: z.string(),
  composition: z.string().optional(),
  checks: ExportChecksSchema.optional(),
  name: z.string(),
  status: z.enum(["rendering", "complete", "failed", "cancelled"]),
  progress: z.number().min(0).max(100),
  stage: z.string(),
  stageProgress: ExportStageSchema.optional(),
  captureNotes: z.array(ExportCaptureNoteSchema).optional(),
  /** What the export did differently from what was asked, for the user to read. */
  notes: z.array(z.string()).optional(),
  estimate: z
    .object({ milliseconds: z.number(), stage: z.string() })
    .nullable(),
  outputPath: z.string(),
  files: z.array(z.string()).optional(),
  sizeBytes: z.number().nonnegative().nullable(),
  audioLoweredDb: z.number().optional(),
  /** The finished file's sound as measured, with the gain and limiting a loudness target took. */
  loudness: ExportDeliveredLoudnessSchema.optional(),
  error: z.string().nullable(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  fps: FpsSchema,
  quality: ExportQualitySchema,
  format: ExportFormatSchema,
  /** The rendered frame; null for a render started without Cutroom's options. */
  size: z.object({ width: z.number(), height: z.number() }).nullable(),
  /** In the export's own frames, at `fps`. */
  range: ExportRangeSchema.nullable(),
  /** Set once an export drawn from its sources finishes. */
  encoder: ExportEncoderSchema.optional(),
  /** Why NVENC failed, when libx264 encoded the export instead. */
  gpuFailure: z.string().optional(),
});

export const ResolveExportJobSchema = ExportJobSchema.pick({
  jobId: true,
  projectId: true,
  name: true,
  status: true,
  progress: true,
  stage: true,
  error: true,
  startedAt: true,
  finishedAt: true,
}).extend({
  format: z.literal("resolve"),
  outputPath: z.string().nullable(),
  result: ResolveExportSchema.optional(),
});
export type ResolveExportJob = z.infer<typeof ResolveExportJobSchema>;

/**
 * Marks are half-open in the engine. A lone mark never silently shortens the export.
 * Out past the end (left there by a ripple delete) stops at the end, as playback does.
 */
export function exportRange(
  timeline: Pick<Timeline, "range" | "duration">,
  choice: "timeline" | "marks",
) {
  if (timeline.duration <= 0) throw new Error("The timeline is empty.");
  if (choice === "timeline") return { start: 0, end: timeline.duration };
  const { in: start, out } = timeline.range;
  if (start === null || out === null)
    throw new Error("Set both In and Out first.");
  const end = Math.min(out, timeline.duration);
  if (start >= end) throw new Error("In and Out must be inside the timeline.");
  return { start, end };
}

export const defaultExportRange = (timeline: Pick<Timeline, "range">) =>
  timeline.range.in !== null && timeline.range.out !== null
    ? "marks"
    : "timeline";

export function exportChapters(
  timeline: Pick<Timeline, "markers" | "fps">,
  range: z.infer<typeof ExportRangeSchema>,
) {
  const starts = new Map<number, string>();
  const omitted: string[] = [];
  for (const { frame, name } of timeline.markers) {
    if (frame < range.start || frame >= range.end || !name.trim()) continue;
    const previous = starts.get(frame);
    if (previous) omitted.push(previous);
    starts.set(frame, name.trim());
  }
  const chapters = [...starts]
    .map(([frame, name]) => ({ frame: frame - range.start, name }))
    .sort((a, b) => a.frame - b.frame);
  if (chapters.length < 3)
    return { problem: "Needs 3 named markers in range." };
  if (chapters[0]!.frame !== 0) chapters.unshift({ frame: 0, name: "Intro" });
  for (let i = 1; i < chapters.length; i++) {
    if (
      frameTime(chapters[i]!.frame - chapters[i - 1]!.frame, timeline.fps) < 10
    )
      return { problem: "Leave 10 seconds between chapters." };
  }
  return { chapters, omitted };
}

export const noCaptions = "Add a captions track first.";
