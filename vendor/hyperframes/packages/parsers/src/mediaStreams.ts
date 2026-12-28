// Modified by Cutroom to keep preview and export audio on the same clock.
export const WAV_CODECS = ["pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le"] as const;

/** Ignore packet jitter of a few milliseconds, but preserve dropouts as short as one 10 ms packet. */
export const PCM_CLOCK_FILTER = "aresample=async=1:first_pts=0:min_hard_comp=0.009";

export function audioClockFilter(codec: string | undefined) {
  return WAV_CODECS.some((name) => name === codec) ? PCM_CLOCK_FILTER : "aresample=async=1:first_pts=0";
}

// All Opus packets span multiples of 2.5 ms at 48 kHz. The first decoded packet
// may be shorter because the decoder removes its priming.
export const OPUS_FRAME_SAMPLES = 120;

/** FFmpeg versions disagree on whether an Opus stream starts before or after its priming. */
export async function matroskaAudioStart(
  codec: string | undefined,
  track: number,
  start: number,
  probe: (args: string[]) => Promise<string>,
) {
  if (codec !== "opus") return start;
  const frames = await probe([
    "-select_streams",
    `a:${track}`,
    "-read_intervals",
    "%+#8",
    "-show_entries",
    "frame=best_effort_timestamp_time",
    "-of",
    "csv=p=0",
  ]);
  for (const line of frames.split("\n")) {
    const time = Number.parseFloat(line);
    if (Number.isFinite(time)) return time;
  }
  return Math.max(0, start);
}

/** Undo millisecond rounding on the first packet after a seek, keeping later gaps intact. */
export function alignSoundPackets(start: number, samples: number, seek = 0) {
  const snapped = `round((STARTPTS-SR*(${start}))/${samples})*${samples}`;
  return `asetpts=PTS-STARTPTS+${snapped}-SR*(${seek - Math.max(0, start)})`;
}

export interface FfprobeStreamCodec {
  codec_type?: string;
  codec_name?: string;
}

export interface FfprobePcmFields extends FfprobeStreamCodec {
  sample_rate?: string;
  channels?: number;
  bit_rate?: string;
  bits_per_sample?: number;
}

/** PCM whose header byte rate is not sample rate x channels x sample size: a seek by it lands wrong. */
export function misstatesPcmByteRate(stream: FfprobePcmFields): boolean {
  const declared = Number(stream.bit_rate);
  const { channels, bits_per_sample: bits } = stream;
  const rate = Number(stream.sample_rate);
  if (!stream.codec_name?.startsWith("pcm_") || !declared || !channels || !bits || !rate) {
    return false;
  }
  return declared !== rate * channels * bits;
}

/** The audio track ffmpeg can decode, as N in `-map 0:a:N`; ffprobe names no codec for one it cannot. */
export function decodableAudioStream(streams: readonly FfprobeStreamCodec[]): number | null {
  const index = streams
    .filter((stream) => stream.codec_type === "audio")
    .findIndex((stream) => stream.codec_name !== undefined);
  return index < 0 ? null : index;
}

const BT601_UNTAGGED_CODECS = new Set(["vp9", "av1"]);

export function untaggedVideoMatrix(codec: string, codedHeight: number): "bt709" | "smpte170m" {
  return codedHeight >= 720 && !BT601_UNTAGGED_CODECS.has(codec) ? "bt709" : "smpte170m";
}
