import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { decodableAudioStream } from "@hyperframes/parsers/media-streams";
import { z } from "zod";
import {
  picturesOnGrid,
  playsFromZero,
  sourcePictures,
} from "../media/pictureIndex";
import { fraction } from "../../shared/timeline/piece";
import type { PictureIndex } from "../../shared/timeline/piece";
import { localMediaInputOptions } from "../media/input";
import { timecodeFrames } from "./fcpxml";
import type { Rate } from "./fcpxml";

/** What the timeline needs to know about a media file to cut it frame-accurately in Resolve. */
export interface MediaFacts {
  /** Canonical absolute path. */
  path: string;
  video: {
    rate: Rate;
    width: number;
    height: number;
    /** The source's constant-rate grid or the actual timestamps of variable-rate pictures. */
    pictures: PictureIndex;
    /** Resolve counts a late picture's lead on the original. Reordered MP4 frames need a copy starting at zero. */
    lead?: { frames: number } | { copyFrom: number };
    /** Actual picture timestamps depart from the reported frame cadence. */
    variableFrameRate?: boolean;
    /** Frames before the first one, from the file's timecode; Resolve numbers source frames from it. */
    timecode: number;
  } | null;
  audio: {
    channels: number;
    sampleRate: number;
    codec: string;
    /** Zero-based audio stream to extract when the recording has multiple tracks. */
    stream?: number;
    /** Leading seconds FFmpeg would remove from a WAV copy. */
    ffmpegOffset?: number;
  } | null;
  /** Length in seconds. */
  duration: number;
}

const ProbeSchema = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string().optional(),
        codec_name: z.string().optional(),
        start_time: z.string().optional(),
        has_b_frames: z.number().optional(),
        r_frame_rate: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        channels: z.number().optional(),
        sample_rate: z.coerce.number().optional(),
        disposition: z
          .object({ attached_pic: z.number().optional() })
          .optional(),
        tags: z.object({ timecode: z.string().optional() }).optional(),
      }),
    )
    .default([]),
  format: z
    .object({
      format_name: z.string().optional(),
      start_time: z.string().optional(),
      duration: z.coerce.number().optional(),
      tags: z.object({ timecode: z.string().optional() }).optional(),
    })
    .default({}),
});

const parseRate = (text: string | undefined): Rate | null => {
  const [num, den] = (text ?? "").split("/").map(Number);
  return num && den && Number.isSafeInteger(num) && Number.isSafeInteger(den)
    ? { num, den }
    : null;
};

/**
 * Probe a local video or audio file; null when FFmpeg cannot read it. A project's files keep
 * their picture index in its cache.
 */
export async function probeMedia(
  path: string,
  projectDir?: string,
): Promise<MediaFacts | null> {
  const ffprobe = findFfBinary("ffprobe", { configuredMustExist: true });
  if (!ffprobe) throw new Error("FFmpeg's ffprobe is needed to read media.");
  const child = Bun.spawn(
    [
      ffprobe,
      ...["-v", "error", ...localMediaInputOptions],
      "-show_entries",
      "stream=codec_type,codec_name,start_time,has_b_frames,r_frame_rate,width,height,channels,sample_rate:stream_disposition=attached_pic:stream_tags=timecode:format=format_name,start_time,duration:format_tags=timecode",
      ...["-of", "json", path],
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const [output, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  if (code !== 0) return null;
  const { streams, format } = ProbeSchema.parse(JSON.parse(output));
  const picture = streams.find(
    (stream) =>
      stream.codec_type === "video" && !stream.disposition?.attached_pic,
  );
  const tracks = streams.filter((stream) => stream.codec_type === "audio");
  const stream = decodableAudioStream(tracks) ?? undefined;
  const sound = stream === undefined ? undefined : tracks[stream];
  const start = Number(format.start_time);
  const rate = parseRate(picture?.r_frame_rate);
  const fromZero = playsFromZero(format.format_name);
  const first = Number(picture?.start_time);
  const frames =
    rate && fromZero ? Math.round((first * rate.num) / rate.den) : 0;
  // Resolve shows black until the first MP4 presentation timestamp but then
  // counts pictures from the decode timestamp, skipping the opening B-frame delay.
  const lead =
    frames > 0
      ? picture?.has_b_frames && format.format_name?.split(",").includes("mp4")
        ? { copyFrom: first }
        : { frames }
      : undefined;
  const indexed =
    picture && rate ? await sourcePictures(path, { projectDir }) : null;
  // The preview prefers packet timestamps when the reported average rate differs. Resolve needs
  // to know whether the pictures themselves follow the nominal grid, within the container's tick.
  const variableFrameRate = Boolean(
    indexed &&
    rate &&
    "ticks" in indexed.index &&
    !picturesOnGrid(indexed.packets, indexed.tick, rate),
  );
  // A file export cannot index still has its pictures, on the grid its rate reports.
  const pictures: PictureIndex | null =
    indexed?.index ??
    (rate && {
      origin: fraction(0n),
      rate,
      count: format.duration
        ? BigInt(
            Math.max(1, Math.round((format.duration * rate.num) / rate.den)),
          )
        : 2n ** 53n,
    });
  const timecode =
    picture?.tags?.timecode ??
    streams.find((stream) => stream.tags?.timecode)?.tags?.timecode ??
    format.tags?.timecode;
  return {
    path,
    video:
      picture && rate && pictures && picture.width && picture.height
        ? {
            rate,
            width: picture.width,
            height: picture.height,
            pictures,
            lead,
            variableFrameRate,
            timecode: (timecode && timecodeFrames(timecode, rate)) || 0,
          }
        : null,
    audio:
      sound?.channels && sound.sample_rate
        ? {
            channels: sound.channels,
            sampleRate: sound.sample_rate,
            codec: sound.codec_name ?? "",
            stream: tracks.length > 1 ? stream : undefined,
            ffmpegOffset: start > 0 && fromZero ? start : undefined,
          }
        : null,
    duration: format.duration ?? 0,
  };
}
