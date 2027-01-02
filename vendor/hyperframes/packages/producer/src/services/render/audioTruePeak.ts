// Modified by Cutroom to also say where sound is over a level.
import {
  aacSegmentCount,
  describeFfmpegFailure,
  extractAudioMetadata,
  runFfmpeg,
} from "@hyperframes/engine";
import { EncoderInterruptedError } from "./encoderInterruption.js";

/** Peaks in dBFS as ffmpeg's ebur128 prints them (one decimal). */
interface TruePeakScan {
  peak: number;
  /** From the per-100 ms frame log: the first block, and the loudest block after it. */
  firstBlock: number;
  laterBlocks: number;
  /** Blocks over `above`, in seconds of the whole file. */
  over: LoudStretch[];
}

/** A stretch of the file and its true peak in dBFS. */
export interface LoudStretch {
  start: number;
  end: number;
  peak: number;
}

const BLOCK_SAMPLES = 4800;

const toDbfs = (token: string) =>
  token.toLowerCase() === "-inf" ? Number.NEGATIVE_INFINITY : Number(token);

function checkedDbfs(value: number): number {
  if (Number.isNaN(value) || value === Number.POSITIVE_INFINITY) {
    throw new Error("[audioTruePeak] FFmpeg did not report AAC true peak");
  }
  return value;
}

async function scanTruePeak(
  audioPath: string,
  trim: string,
  { timeoutMs, signal, above }: MeasureOptions,
  { seekSeconds = 0, startSeconds = 0 } = {},
): Promise<TruePeakScan> {
  let firstBlock: number | undefined;
  let laterBlocks = Number.NEGATIVE_INFINITY;
  let blocks = 0;
  const over: LoudStretch[] = [];
  const noteBlock = (peak: number) => {
    const start = startSeconds + (blocks++ * BLOCK_SAMPLES) / 48_000;
    if (peak > above) over.push({ start, end: start + BLOCK_SAMPLES / 48_000, peak });
  };
  let partialLine = "";
  const readLines = (chunk: string) => {
    const lines = (partialLine + chunk).split(/\r|\n/);
    partialLine = lines.pop() ?? "";
    for (const line of lines) {
      const ftpk = /FTPK:([^d]*)dBFS/.exec(line)?.[1];
      if (!ftpk) continue;
      // Runs in a stderr listener, so it must not throw; a bad token is checked after the run.
      const block = Math.max(...ftpk.trim().split(/\s+/).map(toDbfs));
      noteBlock(block);
      if (firstBlock === undefined) firstBlock = block;
      else laterBlocks = Math.max(laterBlocks, block);
    }
  };
  const result = await runFfmpeg(
    [
      ...(seekSeconds > 0 ? ["-ss", String(seekSeconds)] : []),
      ...[
        "-i",
        audioPath,
        "-map",
        "0:a:0",
        "-vn",
        "-af",
        `${trim}ebur128=peak=true`,
        "-f",
        "null",
        "-",
      ],
    ],
    { signal, timeout: timeoutMs, onStderr: readLines },
  );
  if (!result.success) {
    const why = `[audioTruePeak] ${describeFfmpegFailure(result, timeoutMs)}`;
    if (result.failureReason) throw new EncoderInterruptedError("[audioTruePeak]", why);
    throw new Error(why);
  }
  const summary = [...result.stderr.matchAll(/^\s*Peak:\s*([+-]?(?:[\d.]+|inf)) dBFS$/gim)];
  const peak = checkedDbfs(toDbfs(summary.at(-1)?.[1] ?? "nan"));
  // A final block shorter than 100 ms is only in the summary.
  if (peak > Math.max(firstBlock ?? Number.NEGATIVE_INFINITY, laterBlocks)) noteBlock(peak);
  return {
    peak,
    firstBlock: checkedDbfs(firstBlock ?? Number.NEGATIVE_INFINITY),
    laterBlocks: checkedDbfs(laterBlocks),
    over,
  };
}

interface MeasureOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  above: number;
}

export async function measureTruePeakDbfs(
  audioPath: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<number> {
  return (await measureTruePeaks(audioPath, { ...options, above: Infinity })).peak;
}

/**
 * The true peak one `ebur128=peak=true` pass over the whole file reports, measured in parallel
 * segments when the file is 48 kHz with a known length: the same digit, not an estimate.
 * `over` lists the 100 ms stretches above `above`.
 */
export async function measureTruePeaks(
  audioPath: string,
  options: MeasureOptions,
): Promise<{ peak: number; over: LoudStretch[] }> {
  const { signal } = options;
  const wholeFile = () => scanTruePeak(audioPath, "", options);
  const { durationSeconds, sampleRate } = await extractAudioMetadata(audioPath, { signal });
  // ebur128 resamples any other rate to 48 kHz, which would move samples near each cut.
  // It logs one peak per 100 ms block; its 4x oversampler reads 15 samples back, 16 ahead.
  const count =
    sampleRate === 48_000 && Number.isFinite(durationSeconds)
      ? aacSegmentCount(durationSeconds)
      : 1;
  if (count === 1) return wholeFile();

  const cut = (k: number) => k * Math.floor((durationSeconds * 10) / count) * BLOCK_SAMPLES;
  const peers = new AbortController();
  const segmentSignal = signal ? AbortSignal.any([signal, peers.signal]) : peers.signal;
  const scans = await Promise.all(
    Array.from({ length: count }, (_, k) => {
      // A later segment starts one block early and drops that block: its oversampler starts
      // from mirrored history there, and the previous segment stops 16 samples short.
      const start = k === 0 ? 0 : cut(k) - BLOCK_SAMPLES;
      // Decoding from the top costs a segment everything before it: seek to a whole second (an exact
      // sample) one second early, so the AAC decoder has settled before the segment's first sample.
      const seekSeconds = Math.max(0, Math.floor(start / sampleRate) - 1);
      const skipped = seekSeconds * sampleRate;
      const end = k === count - 1 ? "" : `:end_sample=${cut(k + 1) - skipped}`;
      return scanTruePeak(
        audioPath,
        `atrim=start_sample=${start - skipped}${end},`,
        { ...options, signal: segmentSignal },
        { seekSeconds, startSeconds: start / sampleRate },
      );
    }),
  ).catch((error: unknown) => {
    peers.abort();
    throw error;
  });
  const last = scans[count - 1]!;
  const counted = Math.max(scans[0]!.peak, ...scans.slice(1).map((scan) => scan.laterBlocks));
  // The last segment's final partial block is logged only in its summary, which also holds its
  // dropped first block. When that first block alone could be the loudest, measure the whole file.
  if (last.peak > last.firstBlock || last.peak <= counted)
    return { peak: Math.max(counted, last.peak), over: scans.flatMap(({ over }) => over) };
  return wholeFile();
}
