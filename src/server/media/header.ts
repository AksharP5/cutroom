import { stat } from "node:fs/promises";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { z } from "zod";
import { fileFingerprint } from "../../shared/media";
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

const FormatSchema = z.object({
  format: z.object({ format_name: z.string() }),
});
/** `still` is an image, which Cutroom does not take for footage; null is a file ffprobe cannot read. */
type Header = { json: string; still: boolean };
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
  const { format_name } = FormatSchema.parse(JSON.parse(json)).format;
  const still = !format_name
    .split(",")
    .some((name) => localMediaFormats.includes(name));
  return { json, still };
}

/**
 * ffprobe's answer for a file, asked once per version of it (size, times and inode) however many
 * parts of Cutroom want it. A read that times out rejects and is not kept.
 */
async function readMediaHeader(path: string) {
  const info = await stat(path);
  const version = `${fileFingerprint(path, info)}:${info.ino}:${info.ctimeMs}`;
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

/** A video or sound file's header; null when ffprobe cannot read it as one. */
export async function footageHeader(path: string) {
  const header = await readMediaHeader(path);
  return header && !header.still ? header.json : null;
}

/** Any media file's header, for HyperFrames, which expects a file it cannot read to throw. */
export async function mediaHeader(path: string) {
  const header = await readMediaHeader(path);
  if (!header) throw new Error(`ffprobe cannot read ${path}.`);
  return header.json;
}
