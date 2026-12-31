import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import {
  alignSoundPackets,
  firstSoundFrames,
  OPUS_FRAME_SAMPLES,
  PCM_CLOCK_FILTER,
} from "@hyperframes/parsers/media-streams";
import { AUDIO_SAMPLE_RATE } from "../../shared/timeline/piece";
import { isMkvRecording } from "../../shared/media";
import { isMatroska, localMediaInputOptions, trimPriming } from "./input";

const LONGEST_PART_BYTES = 1 << 20;

async function readAudio(
  binary: "ffprobe" | "ffmpeg",
  args: string[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const executable = findFfBinary(binary, { configuredMustExist: true });
  if (!executable) throw new Error(binary + " is needed to read this sound.");
  const child = Bun.spawn([executable, "-v", "error", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    signal,
  });
  const [bytes, errors, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error(errors.trim() || "The sound was not read.");
  return bytes;
}

type PacketClock = { samples: number; start: number; discardSamples: number };
// The media job covers one revision. Keep only completed reads so a cancelled scrub cannot poison the next.
const clocks = new WeakMap<object, PacketClock>();

/** Matroska rounds packet times to milliseconds. Recover the audio frame cadence before seeking. */
async function packetClock(
  path: string,
  signal: AbortSignal,
  audioStream: number,
  job?: object,
) {
  const known = job && clocks.get(job);
  if (known) return known;
  const { codec, timeBase, frames, discardSamples } = await firstSoundFrames(
    async (args) =>
      new TextDecoder().decode(
        await readAudio(
          "ffprobe",
          [...localMediaInputOptions, ...args, path],
          signal,
        ),
      ),
    audioStream,
  );
  const first = frames[0];
  if (timeBase !== "1/1000" || !first) return;
  const opus = codec === "opus";
  const samples = opus ? OPUS_FRAME_SAMPLES : first.samples;
  if (
    !samples ||
    (!opus &&
      !discardSamples &&
      (frames.length < 2 || frames.some((frame) => frame.samples !== samples)))
  )
    return;
  const clock = { samples, start: Number(first.pts) / 1000, discardSamples };
  if (job) clocks.set(job, clock);
  return clock;
}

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
  { wav, audioStream = 0 }: { wav: boolean; audioStream?: number },
  job?: object,
) {
  const matroska = isMatroska(path);
  // For nearby reads keep the first packet and any gaps before the cut. Limit
  // that extra work to one part. Distant seeks need a second of decoder history.
  const seek =
    matroska && start <= LONGEST_PART_BYTES
      ? 0
      : Math.max(0, Math.floor(start / 2 / AUDIO_SAMPLE_RATE) - 1);
  const skip = start / 2 - seek * AUDIO_SAMPLE_RATE;
  // These containers keep their lead before the first stream, as in mediaClockOrigin.
  const fromZero = matroska || /\.(mp4|m4a|m4v|mov)$/i.test(path);
  const clock =
    matroska && (seek || (!wav && isMkvRecording(path)))
      ? await packetClock(path, signal, audioStream, job)
      : undefined;
  const filters: string[] = [];
  if (clock && seek) {
    filters.push(alignSoundPackets(clock.start, clock.samples, seek));
    // A seek before a late mic can expose an AAC priming packet even on
    // decoders that would skip it when reading from the start.
    if (clock.start > seek) filters.push(`atrim=start=${clock.start - seek}`);
  } else if (clock?.discardSamples) {
    filters.push(trimPriming(clock.discardSamples, clock.start));
  } else if (seek && fromZero) {
    // FFmpeg's accurate seek would trim on the first stream's clock, even with -seek_timestamp.
    filters.push(`asetpts=PTS-SR*${seek}`, "atrim=start=0");
  } else if (fromZero) {
    // At the start we can read the lead directly. Priming before zero adds no silence.
    filters.push("asetpts=PTS-min(0\\,STARTPTS)");
  }
  const recording = wav || matroska;
  filters.push(
    recording
      ? PCM_CLOCK_FILTER
      : `aresample=${AUDIO_SAMPLE_RATE}:async=1:first_pts=0`,
  );
  if (skip) {
    if (recording) filters.push(`aresample=${AUDIO_SAMPLE_RATE}`);
    filters.push(`atrim=start_sample=${skip}`, "asetpts=PTS-STARTPTS");
  }
  const duration = String(length / 2 / AUDIO_SAMPLE_RATE);
  const samples = await readAudio(
    "ffmpeg",
    [
      "-nostdin",
      ...localMediaInputOptions,
      ...(fromZero
        ? ["-copyts", "-seek_timestamp", "1", "-noaccurate_seek"]
        : []),
      ...(seek ? ["-ss", String(seek)] : []),
      ...["-i", path, "-map", `0:a:${audioStream}`, "-vn"],
      // Sound that starts late or has a gap keeps its place.
      "-af",
      filters.join(","),
      "-ar",
      String(AUDIO_SAMPLE_RATE),
      ...["-t", duration, "-ac", "1", "-f", "s16le", "pipe:1"],
    ],
    signal,
  );
  return samples.subarray(0, length);
}
