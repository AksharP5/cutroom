import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { PCM_CLOCK_FILTER } from "@hyperframes/parsers/media-streams";
import { AUDIO_SAMPLE_RATE } from "../../shared/timeline/piece";
import { localMediaInputOptions } from "./input";

const LONGEST_PART_BYTES = 1 << 20;

/** The whole samples a byte range of a file's sound names, when they are few enough to decode at once. */
export function soundPartRange(header: string | undefined) {
  const [, from, to] = header?.match(/^bytes=(\d+)-(\d+)$/) ?? [];
  if (from === undefined || to === undefined) return null;
  const start = Number(from);
  const length = Number(to) + 1 - start;
  return start % 2 || length % 2 || length <= 0 || length > LONGEST_PART_BYTES
    ? null
    : { start, length };
}

/** Part of what the `pcm` artifact will hold, decoded alone so nobody waits for the whole file. Shorter at its end. */
export async function decodeSoundPart(
  path: string,
  { start, length }: { start: number; length: number },
  signal: AbortSignal,
  wav: boolean,
) {
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg) throw new Error("FFmpeg is needed to play this sound.");
  const seconds = (bytes: number) => String(bytes / 2 / AUDIO_SAMPLE_RATE);
  const child = Bun.spawn(
    [
      ...[ffmpeg, "-v", "error", "-nostdin", ...localMediaInputOptions],
      ...["-ss", seconds(start), "-i", path, "-map", "0:a:0", "-vn"],
      // Sound that starts late or has a gap keeps its place.
      "-af",
      wav
        ? PCM_CLOCK_FILTER
        : `aresample=${AUDIO_SAMPLE_RATE}:async=1:first_pts=0`,
      "-ar",
      String(AUDIO_SAMPLE_RATE),
      ...["-t", seconds(length), "-ac", "1", "-f", "s16le", "pipe:1"],
    ],
    { stdout: "pipe", stderr: "pipe", signal },
  );
  const [samples, errors, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error(errors.trim() || "The sound was not read.");
  return samples.subarray(0, length);
}
