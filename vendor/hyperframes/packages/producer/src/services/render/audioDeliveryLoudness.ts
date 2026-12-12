// Modified by Cutroom. See THIRD_PARTY_NOTICES.md.
import { dirname, join } from "node:path";
import {
  applyAudioFxChain,
  describeFfmpegFailure,
  encodeAac,
  renameWithRetry,
  runFfmpeg,
} from "@hyperframes/engine";
import type { RenderHost } from "@hyperframes/engine/render-host";
import { encoderFailureError } from "./encoderInterruption.js";

/** Under the -1 dBTP delivery check, which AAC's own overshoot must also clear. */
const LOUDNESS_CEILING_DBTP = -1.5;
/** ebur128 prints one decimal, so a smaller shortfall is not there to correct. */
const MEASURE_STEP_LU = 0.1;

/** Integrated loudness and true peak of `window` seconds of a PCM file; null when all is gated. */
async function measure(
  path: string,
  window: { start: number; end: number } | undefined,
  options: { timeoutMs: number; signal?: AbortSignal },
) {
  const result = await runFfmpeg(
    [
      "-nostats",
      ...(window ? ["-ss", String(window.start), "-t", String(window.end - window.start)] : []),
      "-i",
      path,
      "-af",
      "ebur128=peak=true",
      "-f",
      "null",
      "-",
    ],
    { signal: options.signal, timeout: options.timeoutMs },
  );
  if (!result.success) {
    throw new Error(`[audioDeliveryLoudness] ${describeFfmpegFailure(result, options.timeoutMs)}`);
  }
  const summary = result.stderr.slice(result.stderr.lastIndexOf("Summary:"));
  const lufs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1]);
  const peak = Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1]);
  return lufs > -70 && Number.isFinite(peak) ? { lufs, peak } : null;
}

/**
 * Brings the mix to the host's loudness target: one gain, measured over `window`, then the
 * true-peak limiter, written back to the delivery PCM, which this encodes in place of the mixer.
 * The delivery peak guard still runs after this.
 */
export async function deliverLoudness(
  loudness: NonNullable<RenderHost["deliveryLoudness"]>,
  input: {
    audioPath: string;
    sourcePath: string;
    targetDurationSeconds: number;
    window?: { start: number; end: number };
    signal?: AbortSignal;
    timeoutMs: number;
  },
): Promise<void> {
  const { audioPath, sourcePath, signal, timeoutMs } = input;
  const measured = await measure(sourcePath, input.window, { timeoutMs, signal });
  if (measured) {
    const limitedPath = join(dirname(sourcePath), "audio-source-loudness.wav");
    const limit = (gainDb: number) =>
      applyAudioFxChain(
        sourcePath,
        {
          version: 1,
          nodes: [{ type: "truepeak", id: "loudness", params: { ceiling: LOUDNESS_CEILING_DBTP } }],
        },
        limitedPath,
        { trackId: "loudness", signal, inputGain: 10 ** (gainDb / 20) },
      );
    // Limiting removes loudness with the peaks, so a mix the limiter worked hard on is measured
    // again and its gain raised by what went missing.
    let gainDb = loudness.targetLufs - measured.lufs;
    await limit(gainDb);
    const limited = await measure(limitedPath, input.window, { timeoutMs, signal });
    const shortfall = limited ? loudness.targetLufs - limited.lufs : 0;
    if (Math.abs(shortfall) >= MEASURE_STEP_LU) {
      gainDb += shortfall;
      await limit(gainDb);
    }
    renameWithRetry(limitedPath, sourcePath, { copyFallback: true });
    loudness.applied({
      gainDb,
      limitedDb: Math.max(0, measured.peak + gainDb - LOUDNESS_CEILING_DBTP),
    });
  }
  const encoded = await encodeAac(sourcePath, audioPath, input.targetDurationSeconds, {
    signal,
    timeout: timeoutMs,
  });
  if (!encoded.success) {
    throw encoderFailureError("Audio loudness encode failed", {
      error: `[audioDeliveryLoudness] ${describeFfmpegFailure(encoded, timeoutMs)}`,
      failureReason: encoded.failureReason,
    });
  }
}
