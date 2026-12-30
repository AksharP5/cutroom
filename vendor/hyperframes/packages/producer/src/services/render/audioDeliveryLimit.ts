// Modified by Cutroom to encode the mix once and correct only the moments that come out too loud.
import { dirname, join } from "node:path";
import {
  applyAudioFxChain,
  applyVolumeEnvelopeToWav,
  describeFfmpegFailure,
  encodeAac,
  renameWithRetry,
} from "@hyperframes/engine";
import { AAC_DELIVERY_TRUE_PEAK_DBFS } from "./audioPadTrim.js";
import { measureTruePeakDbfs, measureTruePeaks, type LoudStretch } from "./audioTruePeak.js";
import { encoderFailureError } from "./encoderInterruption.js";

const CORRECTIONS = 6;
const HEADROOM_DB = 0.2;
/** The encoder smears a peak over a few packets, so a correction reaches past the block it was heard in. */
const HOLD_SECONDS = 0.03;
const FADE_SECONDS = 0.05;

interface DeliveryInput {
  audioPath: string;
  sourcePath: string;
  targetDurationSeconds: number;
  signal?: AbortSignal;
  timeoutMs: number;
  warn?: (message: string, details: { error: string }) => void;
}

/** Holds the PCM mix to the delivery ceiling. False when it cannot be limited. */
async function limitSource({ sourcePath, signal, warn }: DeliveryInput): Promise<boolean> {
  const limitedPath = join(dirname(sourcePath), "audio-source-limited.wav");
  try {
    await applyAudioFxChain(
      sourcePath,
      {
        version: 1,
        nodes: [
          { type: "truepeak", id: "delivery", params: { ceiling: AAC_DELIVERY_TRUE_PEAK_DBFS } },
        ],
      },
      limitedPath,
      { trackId: "delivery", signal },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    warn?.("[audio] true-peak limit failed, the whole-mix cut applies", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  renameWithRetry(limitedPath, sourcePath, { copyFallback: true });
  return true;
}

/** Each loud stretch, in order, with room for its fades, joined to any other it touches. */
function joinStretches(over: readonly LoudStretch[]): LoudStretch[] {
  const reach = HOLD_SECONDS + FADE_SECONDS;
  const joined: LoudStretch[] = [];
  for (const { start, end, peak } of over) {
    const last = joined.at(-1);
    if (last && start - reach <= last.end) {
      last.end = Math.max(last.end, end + reach);
      last.peak = Math.max(last.peak, peak);
    } else joined.push({ start: start - reach, end: end + reach, peak });
  }
  return joined;
}

/**
 * Encodes the PCM mix to `audioPath` with no true peak over the delivery ceiling, and returns the
 * peak it measured. AAC can overshoot a mix that is itself under the ceiling, for a moment here and
 * there. Those moments are turned down in the PCM by what they went over, and only the parts of the
 * file that hold them are encoded again. The whole-mix cut in `constrainAacTruePeak` stays behind
 * this for what still gets over.
 */
export async function encodeDelivery(input: DeliveryInput): Promise<number> {
  const { audioPath, sourcePath, signal, timeoutMs } = input;
  const correctable =
    (await measureTruePeakDbfs(sourcePath, { timeoutMs, signal })) <= AAC_DELIVERY_TRUE_PEAK_DBFS ||
    (await limitSource(input));
  let edited: LoudStretch[] | undefined;
  for (let pass = 0; ; pass++) {
    const encoded = await encodeAac(sourcePath, audioPath, input.targetDurationSeconds, {
      signal,
      timeout: timeoutMs,
      edited,
    });
    if (!encoded.success)
      throw encoderFailureError("Audio encode failed", {
        error: `[audioDeliveryLimit] ${describeFfmpegFailure(encoded, timeoutMs)}`,
        failureReason: encoded.failureReason,
      });
    const { peak, over } = await measureTruePeaks(audioPath, {
      timeoutMs,
      signal,
      above: AAC_DELIVERY_TRUE_PEAK_DBFS,
    });
    if (!over.length || !correctable || pass === CORRECTIONS) return peak;
    edited = joinStretches(over);
    const turnedDown = applyVolumeEnvelopeToWav(
      sourcePath,
      edited.flatMap(({ start, end, peak: loudest }) => {
        const excess = loudest - AAC_DELIVERY_TRUE_PEAK_DBFS + HEADROOM_DB * 2 ** pass;
        const volume = 10 ** (-excess / 20);
        return [
          { time: start, volume: 1 },
          { time: start + FADE_SECONDS, volume },
          { time: end - FADE_SECONDS, volume },
          { time: end, volume: 1 },
        ];
      }),
      0,
      1,
    );
    if (!turnedDown) return peak;
  }
}
