import { stat } from "node:fs/promises";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import {
  decodableAudioStream,
  WAV_CODECS,
} from "@hyperframes/parsers/media-streams";
import { z } from "zod";
import { isMkvRecording } from "../../shared/media";
import { pictureRevision } from "./cacheKeys";
import { playbackTrackFlags } from "./filmstrip";
import { localMediaFormats } from "./input";

/** ffprobe reads only headers; a file that takes longer is on a stalled disk or malformed. */
const TIMEOUT_MS = 15_000;
const HEADER_CACHE_SIZE = 4096;
/** What the timeline, the media jobs, HyperFrames' preview and its lint each ask about a file. */
const ENTRIES = [
  "format=format_name,start_time,duration,bit_rate",
  "stream=codec_type,codec_name,profile,pix_fmt,color_space,color_transfer,color_primaries,color_range,bits_per_raw_sample,channels,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,start_time,duration,bit_rate",
  "stream_tags=alpha_mode,rotate,DURATION",
  "stream_disposition",
  "stream_side_data=rotation",
].join(":");
/** HyperFrames also reads still images, which Cutroom's own reads refuse. */
const FORMATS = [
  ...localMediaFormats,
  ...["mpegvideo", "gif", "image2", "png_pipe", "jpeg_pipe", "webp_pipe"],
  ...["bmp_pipe", "tiff_pipe"],
].join(",");

export const RecordingSchema = z.object({
  format: z.object({ format_name: z.string() }),
  streams: z
    .array(
      z.object({
        codec_type: z.string().optional(),
        codec_name: z.string().optional(),
        start_time: z.string().optional(),
        color_transfer: z.string().optional(),
        disposition: z
          .object({ attached_pic: z.number().optional() })
          .optional(),
      }),
    )
    .optional(),
});
const copyableAudio = new Set<string>([
  ...WAV_CODECS,
  "aac",
  "mp3",
  "opus",
  "flac",
]);

export const canUsePlaybackCopy = (path: string) =>
  isMkvRecording(path) || /\.m4a$/i.test(path);

function playbackCopyFor(
  path: string,
  { format, streams = [] }: z.infer<typeof RecordingSchema>,
) {
  if (!canUsePlaybackCopy(path)) return false;
  const audio = streams.filter((s) => s.codec_type === "audio");
  // Chromium skips the opening silence of a delayed M4A and cannot play ALAC.
  if (!isMkvRecording(path)) {
    const selected = decodableAudioStream(audio);
    if (selected === null || !format.format_name.includes("mp4")) return false;
    const track = audio[selected]!;
    return track.codec_name === "alac" || Number(track.start_time) > 0;
  }
  // Chromium clamps a Matroska seek to the first audio packet even when the
  // camera started earlier. The same packets in MP4 retain the opening pictures.
  if (!format.format_name.includes("matroska")) return false;
  const video = streams.find((s) => s.codec_type === "video");
  return (
    video?.codec_name === "h264" &&
    !video.disposition?.attached_pic &&
    !["smpte2084", "arib-std-b67"].includes(video.color_transfer ?? "") &&
    audio.length === 1 &&
    copyableAudio.has(audio[0]?.codec_name ?? "") &&
    Number(audio[0]?.start_time) > Math.max(0, Number(video.start_time))
  );
}
/** `still` is an image, which Cutroom does not take for footage; null is a file ffprobe cannot read. */
type Header = {
  json: string;
  still: boolean;
  playbackCopy: boolean;
  selectedAudio?: number;
  flags?: ReturnType<typeof playbackTrackFlags>;
};
const headers = new Map<
  string,
  { version: string; read: Promise<Header | null> }
>();

async function read(ffprobe: string, path: string): Promise<Header | null> {
  const child = Bun.spawn(
    [
      ...[ffprobe, "-v", "error", "-protocol_whitelist", "file,pipe"],
      ...["-format_whitelist", FORMATS, "-show_entries", ENTRIES],
      ...["-of", "json=c=1", "--", path],
    ],
    { stdout: "pipe", stderr: "ignore", timeout: TIMEOUT_MS },
  );
  const [json, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  if (child.signalCode !== null)
    throw new Error(
      `ffprobe did not finish reading ${path} within ${TIMEOUT_MS / 1000} s.`,
    );
  if (code !== 0) return null;
  const raw: unknown = JSON.parse(json);
  const parsed = RecordingSchema.parse(raw);
  const streams = parsed.streams ?? [];
  const formats = parsed.format.format_name.split(",");
  const multiple =
    formats.includes("mp4") &&
    streams.filter((stream) => stream.codec_type === "audio").length > 1;
  const still = !formats.some((name) => localMediaFormats.includes(name));
  const playbackCopy = playbackCopyFor(path, parsed);
  return {
    json,
    still,
    playbackCopy,
    selectedAudio:
      multiple && !playbackCopy
        ? (decodableAudioStream(streams) ?? undefined)
        : undefined,
  };
}

/**
 * ffprobe's answer for a file, asked once per version of it (size, times and inode) however many
 * parts of Cutroom want it. A read that times out rejects and is not kept.
 */
async function readMediaHeader(path: string) {
  const version = pictureRevision(path, await stat(path, { bigint: true }));
  const known = headers.get(path);
  if (known?.version === version) return known.read;
  const ffprobe = findFfBinary("ffprobe", { configuredMustExist: true });
  if (!ffprobe) throw new Error("FFmpeg's ffprobe is needed to read media.");
  const entry = { version, read: read(ffprobe, path) };
  entry.read.catch(() => {
    if (headers.get(path) === entry) headers.delete(path);
  });
  headers.delete(path);
  headers.set(path, entry);
  if (headers.size > HEADER_CACHE_SIZE)
    headers.delete(headers.keys().next().value!);
  return entry.read;
}

/** Only alternate-track movies need their MP4 header read, once across all playback seeks. */
export async function playbackFlags(path: string) {
  const header = await readMediaHeader(path);
  if (header?.selectedAudio === undefined) return [];
  return (header.flags ??= playbackTrackFlags(path, header.selectedAudio));
}

/** A video or sound file's header; null when ffprobe cannot read it as one. */
export async function footageHeader(path: string) {
  const header = await readMediaHeader(path);
  return header && !header.still ? header.json : null;
}

export async function needsPlaybackCopy(path: string) {
  return (
    canUsePlaybackCopy(path) &&
    (await readMediaHeader(path))?.playbackCopy === true
  );
}

/** Any media file's header, for HyperFrames, which expects a file it cannot read to throw. */
export async function mediaHeader(path: string) {
  const header = await readMediaHeader(path);
  if (!header) throw new Error(`ffprobe cannot read ${path}.`);
  return header.json;
}
