// Modified by Cutroom to bake envelopes into 24-bit PCM.
/**
 * Sample-accurate volume automation.
 *
 * The audio mixer's primary path for time-varying volume bakes the envelope
 * directly into the prepared PCM rather than encoding it as an FFmpeg `volume`
 * expression. The expression approach nests one `if(lt(t,...))` per keyframe and
 * overflows FFmpeg's expression evaluator past ~95 levels (a dense GSAP fade
 * emits hundreds of keyframes), which fails the whole mix and drops the audio
 * track. Multiplying the samples in-house has no such ceiling, is exact at every
 * sample, and keeps the downstream ffmpeg `amix`/AAC encode untouched — so the
 * output (and the golden baselines) only change where a fade is actually applied.
 *
 * Prepared clips use integer PCM. Group sums use float to retain headroom.
 */

import { readFileSync, rmSync, writeFileSync } from "fs";
import { renameWithRetry } from "@hyperframes/core/rename-retry";
import { dirname, join } from "path";
import type { AudioVolumeKeyframe } from "./audioMixer.types.js";
import { normaliseEnvelope } from "@hyperframes/core/media-volume-envelope";
import { riffChunks, wavFormatTag } from "./wavChunks.js";
import { createStagingDir } from "@hyperframes/core/atomic-file";

const PCM_FORMAT = 1; // WAVE_FORMAT_PCM
const FLOAT_FORMAT = 3; // WAVE_FORMAT_IEEE_FLOAT

interface WavLayout extends WavFmt {
  dataOffset: number;
  dataSize: number;
}

/**
 * Locate the `fmt ` and `data` chunks and validate the format we know how to edit.
 *
 * Scans every chunk rather than assuming an ordering: the loop always advances
 * past a chunk's body (using its declared size), so `data` may precede `fmt `
 * and trailing chunks (LIST/fact/etc.) are skipped harmlessly. Returns null on
 * anything unexpected so the caller falls back to the expression path.
 */
interface WavFmt {
  numChannels: number;
  sampleRate: number;
  bits: number;
}

/** The `fmt ` chunk, or null for a format this cannot safely edit in place. */
function readFmtChunk(buffer: Buffer, body: number, size: number): WavFmt | null {
  const format = wavFormatTag(buffer, body, size);
  const bits = buffer.readUInt16LE(body + 14);
  const pcm = format === PCM_FORMAT && (bits === 16 || bits === 24);
  if (!pcm && !(format === FLOAT_FORMAT && bits === 32)) return null;
  const numChannels = buffer.readUInt16LE(body + 2);
  if (numChannels < 1) return null;
  return { numChannels, sampleRate: buffer.readUInt32LE(body + 4), bits };
}

function isRiffWave(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  );
}

function parseWavLayout(buffer: Buffer): WavLayout | null {
  if (!isRiffWave(buffer)) return null;

  let fmt: WavFmt | null = null;
  let data: { offset: number; size: number } | null = null;

  for (const { id, body, size } of riffChunks(buffer)) {
    if (id === "fmt " && body + 16 <= buffer.length) {
      fmt = readFmtChunk(buffer, body, size);
    } else if (id === "data") {
      data = { offset: body, size: Math.min(size, buffer.length - body) };
    }
  }

  if (!fmt || !data) return null;
  return { ...fmt, dataOffset: data.offset, dataSize: data.size };
}

/**
 * A gain lookup that walks forward through the envelope with a segment cursor,
 * so a whole track costs O(N+M) rather than O(N×M). `interpolateVolumeGain`
 * restarts from segment 0 on every call — fine for the preview path (once per
 * RAF tick), not for a per-sample walk over 48k×duration frames.
 *
 * The cursor only ever advances, so callers must pass non-decreasing times.
 * Returns null when the keyframes normalise to nothing, which the callers read
 * as "no automation here".
 */
export function createEnvelopeWalker(
  keyframes: AudioVolumeKeyframe[],
  trackStart: number,
  baseVolume: number,
): ((time: number) => number) | null {
  const envelope = normaliseEnvelope(keyframes, trackStart, baseVolume);
  const first = envelope[0];
  if (!first) return null;

  let segment = 0;
  return (time: number): number => {
    for (;;) {
      const next = envelope[segment + 1];
      if (segment >= envelope.length - 2 || !next || time < next.time) break;
      segment += 1;
    }
    const a = envelope[segment] ?? first;
    const b = envelope[segment + 1] ?? a;
    const span = b.time - a.time;
    const progress = span <= 0 ? 0 : Math.min(1, Math.max(0, (time - a.time) / span));
    return a.volume + (b.volume - a.volume) * progress;
  };
}

/** Every sample scaled by the envelope, in place.
 *  Float is NOT clamped: it is the format the group
 *  sub-mix writes precisely so an over-unity sum keeps its headroom until
 *  something downstream chooses to reduce it. */
function scaleSamples(
  buffer: Buffer,
  layout: WavLayout,
  gainAt: (seconds: number) => number,
): void {
  const { numChannels, sampleRate, dataOffset, dataSize, bits } = layout;
  const bytesPerSample = bits / 8;
  const frameBytes = numChannels * bytesPerSample;
  const frameCount = Math.floor(dataSize / frameBytes);
  const step = 2 ** (bits - 16);
  const scaleOne = bits === 32
    ? (at: number, gain: number) => buffer.writeFloatLE(buffer.readFloatLE(at) * gain, at)
    : (at: number, gain: number) => {
        const scaled = Math.round(buffer.readIntLE(at, bytesPerSample) * gain);
        const clipped = Math.max(-32768 * step, Math.min(32767 * step, scaled));
        buffer.writeIntLE(clipped, at, bytesPerSample);
      };

  for (let frame = 0; frame < frameCount; frame += 1) {
    const gain = gainAt(frame / sampleRate);
    if (gain === 1) continue;
    const base = dataOffset + frame * frameBytes;
    for (let channel = 0; channel < numChannels; channel += 1) {
      scaleOne(base + channel * bytesPerSample, gain);
    }
  }
}

/**
 * Multiply a prepared WAV's samples by a time-varying gain envelope in place.
 *
 * @returns `true` if applied, `false` to fall back to the expression path.
 */
export function applyVolumeEnvelopeToWav(
  wavPath: string,
  keyframes: AudioVolumeKeyframe[],
  trackStart: number,
  baseVolume: number,
): boolean {
  const gainAt = createEnvelopeWalker(keyframes, trackStart, baseVolume);
  if (!gainAt) return false;

  let stagingDir: string | undefined;
  try {
    const buffer = readFileSync(wavPath);
    const layout = parseWavLayout(buffer);
    if (!layout) return false;

    scaleSamples(buffer, layout, gainAt);

    // A private sibling directory owns the staging file; the same-filesystem
    // rename keeps a failed write from truncating the original WAV.
    stagingDir = createStagingDir(dirname(wavPath), ".hf-volume-");
    const tempPath = join(stagingDir, "audio.wav");
    writeFileSync(tempPath, buffer, { flag: "wx" });
    renameWithRetry(tempPath, wavPath);
    return true;
  } catch {
    // Any read/parse/write failure → leave the file untouched and let the
    // caller fall back to the ffmpeg expression path rather than losing audio.
    return false;
  } finally {
    if (stagingDir) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Cleanup must not turn a successfully baked envelope into a fallback.
      }
    }
  }
}
