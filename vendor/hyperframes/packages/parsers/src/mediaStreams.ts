// Modified by Cutroom to keep preview and export audio on the same clock.
export const WAV_CODECS = ["pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le"] as const;

// This filter may also be the one that turns surround into stereo. Written as float, its level would
// then be up to 7.7 dB above the 16-bit one unless the matrix is held to 1.
const CLOCK_FILTER = "aresample=async=1:first_pts=0:rematrix_maxval=1";
/** Ignore packet jitter of a few milliseconds, but preserve dropouts as short as one 10 ms packet. */
export const PCM_CLOCK_FILTER = `${CLOCK_FILTER}:min_hard_comp=0.009`;

export function audioClockFilter(codec: string | undefined, matroska = false) {
  return matroska || WAV_CODECS.some((name) => name === codec)
    ? PCM_CLOCK_FILTER
    : CLOCK_FILTER;
}

// All Opus packets span multiples of 2.5 ms at 48 kHz. The first decoded packet
// may be shorter because the decoder removes its priming.
export const OPUS_FRAME_SAMPLES = 120;

// Keep compact ffprobe fields as text up to conversion, including 64-bit timestamps.
export function* probeRecords(
  raw: string,
  section: string,
): Generator<Record<string, string | undefined>> {
  for (const line of raw.split("\n")) {
    const [type, ...fields] = line.trimEnd().split("|");
    if (type === section) yield Object.fromEntries(fields.map((field) => field.split("=", 2)));
  }
}

/** Read the start as this decoder sees it, including any priming it left in the samples. */
export async function firstSoundFrames(probe: (args: string[]) => Promise<string>, track = 0) {
  const raw = await probe([
    "-select_streams",
    `a:${track}`,
    "-read_intervals",
    "%+#8",
    "-show_entries",
    "stream=codec_name,time_base,initial_padding:packet=pts:frame=best_effort_timestamp,nb_samples:format=format_name",
    "-of",
    "compact",
  ]);
  const stream = probeRecords(raw, "stream").next().value;
  const format = probeRecords(raw, "format").next().value?.format_name;
  const frames: { pts: bigint; samples: number }[] = [];
  for (const frame of probeRecords(raw, "frame")) {
    const pts = frame.best_effort_timestamp;
    if (pts && /^-?\d+$/.test(pts))
      frames.push({ pts: BigInt(pts), samples: Number(frame.nb_samples) });
  }
  // FFmpeg 7 emits the AAC priming packet. Newer decoders already skip it, even for
  // a mic that starts late. A negative timestamp alone cannot tell these apart.
  const first = frames[0];
  const discardSamples =
    stream?.codec_name === "aac" &&
    first &&
    frames.length > 1 &&
    first.samples > 0 &&
    first.samples === Number(stream.initial_padding) &&
    String(first.pts) === probeRecords(raw, "packet").next().value?.pts &&
    format?.includes("matroska")
      ? first.samples
      : 0;
  if (discardSamples) frames.shift();
  return { codec: stream?.codec_name, timeBase: stream?.time_base, format, frames, discardSamples };
}

/** FFmpeg versions disagree on whether a stream starts before or after its priming. */
export async function matroskaAudioStart(
  codec: string | undefined,
  track: number,
  start: number,
  probe: (args: string[]) => Promise<string>,
) {
  if (codec !== "opus" && codec !== "aac") return start;
  const { frames, timeBase } = await firstSoundFrames(probe, track);
  const [num, den] = timeBase?.split("/").map(Number) ?? [];
  if (num && den && frames[0]) return (Number(frames[0].pts) * num) / den;
  return Math.max(0, start);
}

/** Two times rounded to the millisecond can be this far from the distance between them. */
export const ROUNDED_TIMES_SECONDS = 0.0011;

/** Undo millisecond rounding after a seek. A larger offset is a real discontinuity. */
export function alignSoundPackets(start: number, samples: number, seek = 0) {
  const relative = `(STARTPTS-round(SR*(${start})))`;
  const correction = `round(${relative}/${samples})*${samples}-${relative}`;
  return `asetpts='st(0,${correction});PTS+if(lt(abs(ld(0)),${ROUNDED_TIMES_SECONDS}*SR),ld(0),0)-SR*(${seek + Math.min(0, start)})'`;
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
