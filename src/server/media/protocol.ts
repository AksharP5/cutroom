import { z } from "zod";
import { AUTOMATION_EASES } from "@hyperframes/core/audio-automation";
import type { HfAutomationPoint } from "@hyperframes/core/audio-automation";
import { MediaInfoSchema, mediaSettings } from "../../shared/media";
import type { MediaInfo } from "../../shared/media";
import { tileWidth } from "./settings";
import type { RampRun } from "../../shared/timeline/rampRuns";

export const MediaKindSchema = z.enum([
  "probe",
  "peaks",
  "filmstrip",
  "frame",
  "thumbnail",
  "scrub",
  "proxy",
  "pieces",
  "ramp",
  "pcm",
  "sound",
  "copy",
]);
export type MediaKind = z.infer<typeof MediaKindSchema>;
/** A ramp run as `rampRuns.ts` derives it; the worker rebuilds the same samples from it. */
export const RampRunSchema = z.object({
  points: z
    .array(
      // Every field of a point shapes the curve. One left out here would reach the worker
      // stripped, and the sound would follow another curve than the picture.
      z.object({
        t: z.number().finite(),
        v: z.number().finite(),
        curve: z.number().finite().optional(),
        viaX: z.number().finite().optional(),
        viaY: z.number().finite().optional(),
        ease: z.enum(AUTOMATION_EASES).optional(),
      } satisfies Record<keyof HfAutomationPoint, z.ZodType>),
    )
    .min(1),
  zero: z.number().int(),
  phase: z.tuple([z.string().regex(/^\d+$/), z.string().regex(/^[1-9]\d*$/)]),
  first: z.number().int(),
  sourceBounds: z.tuple([z.number().int(), z.number().int()]).optional(),
}) satisfies z.ZodType<RampRun>;
/** A run to make, and how many of its samples the file must cover. */
export const RampTaskSchema = z.object({
  run: RampRunSchema,
  frames: z.number().int().positive(),
});
export type RampTask = z.infer<typeof RampTaskSchema>;
/**
 * How an editing proxy is cut into pieces of about four seconds that play as soon as each is made.
 * Times are on the proxy's clock, the source's own from its start, never below zero.
 */
export const PiecesSchema = z.object({
  /** The source's video clock, which the proxy keeps. */
  timeBase: z.string().regex(/^\d+\/\d+$/),
  /** The source's first timestamp, never below zero, where the proxy's clock starts. */
  start: z.number(),
  /** FFmpeg's own start, which its -ss counts from. */
  ffmpegStart: z.number().optional(),
  /** The selected sound stream’s codec. AAC pieces carry its packets unchanged. */
  audio: z.string().nullable(),
  /** The first picture on the proxy's clock. */
  videoStart: z.number().finite(),
  /** Where each piece after the first starts: midway between two frames. */
  cuts: z.array(z.number().nonnegative()),
  /** The first sample in each piece after the first, for the playlist clock. */
  starts: z.array(z.number().nonnegative()),
  /** Where the last frame ends. */
  end: z.number().positive(),
});
export type Pieces = z.infer<typeof PiecesSchema>;
/** Keep the coded height: a rotated video can have a different display height. */
export const VideoColourSchema = z.object({
  height: z.number().optional(),
  color_space: z.string().optional(),
  color_primaries: z.string().optional(),
  color_transfer: z.string().optional(),
  color_range: z.string().optional(),
});
export const MediaProbeSchema = MediaInfoSchema.extend({
  /** FFmpeg's zero-based audio track index when the first track is unreadable. */
  audioStream: z.int().positive().optional(),
  colour: VideoColourSchema.optional(),
});

/**
 * What makes a proxy's video, fastest first: `cuda` decodes and scales on the GPU too. Each can
 * fail on a video the next one takes.
 */
export const VideoEncoderSchema = z.enum(["cuda", "nvenc", "x264"]);
export type VideoEncoder = z.infer<typeof VideoEncoderSchema>;

export const MediaTaskSchema = z.object({
  kind: MediaKindSchema,
  source: z.string(),
  directory: z.string(),
  projectDir: z.string().optional(),
  ffmpeg: z.string(),
  ffprobe: z.string(),
  /** The source's header as the server read it; a probe without one runs ffprobe itself. */
  header: z.string().optional(),
  copyAudio: z.boolean().optional(),
  info: MediaProbeSchema.optional(),
  time: z.number().nonnegative().optional(),
  ramp: RampTaskSchema.optional(),
  encoder: VideoEncoderSchema.optional(),
  /** The filmstrip sheet to make, by its index in `filmstripLayout`. */
  sheet: z.number().int().nonnegative().optional(),
  /** An editing proxy is made a run of pieces at a time, then joined into one file. */
  proxy: z
    .discriminatedUnion("step", [
      z.object({
        step: z.literal("encode"),
        pieces: PiecesSchema,
        first: z.number().int().nonnegative(),
        end: z.number().int().positive(),
      }),
      z.object({ step: z.literal("join"), pieces: PiecesSchema }),
    ])
    .optional(),
});
export type MediaTask = z.infer<typeof MediaTaskSchema>;
export const TranscribeTaskSchema = z.object({
  source: z.string(),
  directory: z.string(),
  model: z.string(),
  language: z.string(),
  /** Where to look for missing words; the whole recording is transcribed without them. */
  gaps: z
    .array(
      z.object({
        start: z.number(),
        end: z.number(),
        before: z.string().optional(),
        after: z.string().optional(),
      }),
    )
    .optional(),
});
export type TranscribeTask = z.infer<typeof TranscribeTaskSchema>;
export const MediaEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("started") }),
  z.object({ type: z.literal("progress"), progress: z.number().min(0).max(1) }),
  z.object({ type: z.literal("status"), message: z.string() }),
  z.object({ type: z.literal("piece"), index: z.number().int().nonnegative() }),
  /** A filmstrip sheet's decoded tiles, fewer than its slots where the video ends. */
  z.object({ type: z.literal("tiles"), count: z.number().int().nonnegative() }),
  z.object({ type: z.literal("done") }),
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export const FilmstripSchema = z.object({
  version: z.literal(2),
  interval: z.literal(mediaSettings.filmstripInterval),
  tileWidth: z.number().int().positive(),
  tileHeight: z.literal(mediaSettings.tileHeight),
  count: z.number().int().positive(),
  sheets: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        start: z.number().int().nonnegative(),
        count: z.number().int().positive().max(mediaSettings.tilesPerSheet),
        columns: z.number().int().positive().max(mediaSettings.columns),
        rows: z.number().int().positive(),
      }),
    )
    .min(1),
});
export type Filmstrip = z.infer<typeof FilmstripSchema>;
/** A video's strip, laid out from its duration before any tile is made: a tile every interval. */
export function filmstripLayout(
  video: NonNullable<MediaInfo["video"]>,
): Filmstrip {
  const { filmstripInterval, tilesPerSheet, columns, tileHeight } =
    mediaSettings;
  const count = Math.max(
    1,
    Math.ceil(video.duration / filmstripInterval - 1e-6),
  );
  return {
    version: 2,
    interval: filmstripInterval,
    tileHeight,
    tileWidth: tileWidth(video),
    count,
    sheets: Array.from(
      { length: Math.ceil(count / tilesPerSheet) },
      (_, index) => {
        const start = index * tilesPerSheet;
        const tiles = Math.min(tilesPerSheet, count - start);
        const across = Math.min(columns, tiles);
        return {
          index,
          start,
          count: tiles,
          columns: across,
          rows: Math.ceil(tiles / across),
        };
      },
    ),
  };
}
