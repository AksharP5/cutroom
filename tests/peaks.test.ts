import { describe, expect, test } from "bun:test";
import {
  encodePeaks,
  peakBucketSamples,
  peakSampleRate,
} from "../src/server/media/peaks";
import { mediaSettings, peakLevels } from "../src/shared/media";

/** Reference CRPK v2 encoder from the format spec for bit-for-bit parity checks. */
function referenceEncodePeaks(pcm: Uint8Array, channels = 1) {
  if (pcm.byteLength % (channels * 2) !== 0)
    throw new Error("Truncated PCM audio.");
  const totalSamples = pcm.byteLength / (channels * 2);
  if (totalSamples === 0)
    throw new Error("The media has no decoded audio samples.");

  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const base: number[] = [];
  let min = 32767;
  let max = -32768;
  let bucketFrames = 0;

  for (let frame = 0; frame < totalSamples; frame++) {
    for (let ch = 0; ch < channels; ch++) {
      const sample = view.getInt16((frame * channels + ch) * 2, true);
      if (sample < min) min = sample;
      if (sample > max) max = sample;
    }
    if (++bucketFrames === peakBucketSamples) {
      base.push(min, max);
      bucketFrames = 0;
      min = 32767;
      max = -32768;
    }
  }
  if (bucketFrames > 0) base.push(min, max);

  const levels = [base];
  for (let level = 1; level < peakLevels.length; level++) {
    const prev = levels[level - 1]!;
    const next: number[] = [];
    const stride = mediaSettings.mipFactor * 2;
    for (let i = 0; i < prev.length; i += stride) {
      let lo = 32767;
      let hi = -32768;
      const end = Math.min(i + stride, prev.length);
      for (let p = i; p < end; p += 2) {
        lo = Math.min(lo, prev[p]!);
        hi = Math.max(hi, prev[p + 1]!);
      }
      next.push(lo, hi);
    }
    levels.push(next);
  }

  const headerBytes = 32 + peakLevels.length * 16;
  const totalBytes =
    headerBytes + levels.reduce((sum, pairs) => sum + pairs.length * 2, 0);
  const out = Buffer.alloc(totalBytes);
  out.write("CRPK", 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(peakLevels.length, 8);
  out.writeUInt32LE(peakSampleRate, 12);
  out.writeDoubleLE(totalSamples, 16);
  out.writeUInt32LE(peakBucketSamples, 24);
  let offset = headerBytes;
  for (let level = 0; level < levels.length; level++) {
    const pairs = levels[level]!;
    const entry = 32 + level * 16;
    out.writeUInt32LE(peakLevels[level]!, entry);
    out.writeUInt32LE(pairs.length / 2, entry + 4);
    out.writeUInt32LE(offset, entry + 8);
    out.writeUInt32LE(pairs.length * 2, entry + 12);
    for (const sample of pairs) {
      out.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  return out;
}

function pcmFromSamples(samples: number[]) {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i]!, i * 2);
  }
  return buf;
}

function deterministicPcm(frames: number, channels: number, seed = 1) {
  const total = frames * channels;
  const buf = Buffer.alloc(total * 2);
  let state = seed >>> 0;
  for (let i = 0; i < total; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const sample = ((state >>> 16) - 32768) | 0;
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

function streamChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function splitFixed(pcm: Uint8Array, chunkBytes: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < pcm.byteLength; i += chunkBytes) {
    chunks.push(pcm.subarray(i, Math.min(i + chunkBytes, pcm.byteLength)));
  }
  return chunks;
}

function unalignedCopy(slice: Uint8Array): Uint8Array {
  const backing = new Uint8Array(slice.byteLength + 1);
  backing.set(slice, 1);
  return backing.subarray(1);
}

describe("encodePeaks", () => {
  test("rejects empty and truncated streams with exact error messages", async () => {
    await expect(encodePeaks(streamChunks([]))).rejects.toThrow(
      "The media has no decoded audio samples.",
    );
    await expect(
      encodePeaks(streamChunks([new Uint8Array(0), new Uint8Array(0)])),
    ).rejects.toThrow("The media has no decoded audio samples.");

    // Odd trailing byte (1 byte total, and after full samples)
    await expect(
      encodePeaks(streamChunks([new Uint8Array([0x7f])])),
    ).rejects.toThrow("Truncated PCM audio.");
    await expect(
      encodePeaks(streamChunks([new Uint8Array(peakBucketSamples * 2 + 1)])),
    ).rejects.toThrow("Truncated PCM audio.");

    // Partial multi-channel frame (even bytes, not divisible by channels)
    await expect(
      encodePeaks(streamChunks([new Uint8Array(2)]), 2),
    ).rejects.toThrow("Truncated PCM audio.");
    await expect(
      encodePeaks(streamChunks([new Uint8Array(10)]), 6),
    ).rejects.toThrow("Truncated PCM audio.");
    await expect(
      encodePeaks(
        streamChunks([new Uint8Array(peakBucketSamples * 2 * 2 + 2)]),
        2,
      ),
    ).rejects.toThrow("Truncated PCM audio.");
  });

  test("preserves extreme int16 values and single/exact/partial bucket boundaries", async () => {
    const cases: { name: string; samples: number[]; channels: number }[] = [
      { name: "single sample min", samples: [-32768], channels: 1 },
      { name: "single sample max", samples: [32767], channels: 1 },
      { name: "single sample zero", samples: [0], channels: 1 },
      {
        name: "exact 1 bucket with extremes at edges",
        samples: [
          -32768,
          ...new Array<number>(peakBucketSamples - 2).fill(0),
          32767,
        ],
        channels: 1,
      },
      {
        name: "1 bucket minus 1 frame",
        samples: Array.from({ length: peakBucketSamples - 1 }, (_, i) =>
          i % 2 === 0 ? -12345 : 23456,
        ),
        channels: 1,
      },
      {
        name: "1 bucket plus 1 frame",
        samples: [...new Array<number>(peakBucketSamples).fill(100), -32768],
        channels: 1,
      },
      {
        name: "out-of-phase stereo",
        samples: Array.from(
          { length: (peakBucketSamples * 3 + 5) * 2 },
          (_, i) => (i % 2 === 0 ? 24576 : -28672),
        ),
        channels: 2,
      },
    ];

    for (const { samples, channels } of cases) {
      const pcm = pcmFromSamples(samples);
      const expected = referenceEncodePeaks(pcm, channels);
      const actual = await encodePeaks(streamChunks([pcm]), channels);
      expect(actual).toEqual(expected);
      expect(actual.readUInt32LE(28)).toBe(0);
    }
  });

  test("matches reference bit-for-bit across 1, 2, 6, and 8 channels", async () => {
    const frameCounts = [
      1,
      peakBucketSamples - 1,
      peakBucketSamples,
      peakBucketSamples + 1,
      peakBucketSamples * 4,
      peakBucketSamples * 5 + 13,
      peakBucketSamples * 17 + 7,
    ];
    for (const channels of [1, 2, 6, 8]) {
      for (const frames of frameCounts) {
        const pcm = deterministicPcm(frames, channels, frames * 31 + channels);
        const expected = referenceEncodePeaks(pcm, channels);
        const actual = await encodePeaks(streamChunks([pcm]), channels);
        expect(actual).toEqual(expected);
      }
    }
  });

  test("matches reference across arbitrary odd chunk splits and unaligned Uint8Array views", async () => {
    const pcm = deterministicPcm(peakBucketSamples * 9 + 37, 2, 42);
    const expected = referenceEncodePeaks(pcm, 2);

    // 1-byte, 3-byte, and 17-byte subarrays
    for (const size of [1, 3, 17]) {
      const actual = await encodePeaks(streamChunks(splitFixed(pcm, size)), 2);
      expect(actual).toEqual(expected);
    }

    // Fresh unaligned copies (every chunk starts at odd byteOffset = 1) with empty chunks interleaved
    const unalignedChunks: Uint8Array[] = [new Uint8Array(0)];
    let pos = 0;
    const sizes = [1, 2, 3, 17, 191, 193, 385, 512];
    let step = 0;
    while (pos < pcm.byteLength) {
      const len = Math.min(sizes[step++ % sizes.length]!, pcm.byteLength - pos);
      unalignedChunks.push(unalignedCopy(pcm.subarray(pos, pos + len)));
      if (step % 3 === 0) unalignedChunks.push(new Uint8Array(0));
      pos += len;
    }
    expect(await encodePeaks(streamChunks(unalignedChunks), 2)).toEqual(
      expected,
    );

    // Large unaligned chunk (> 64 KB scratch buffer) with odd byteOffset
    const largePcm = deterministicPcm(peakBucketSamples * 500 + 19, 2, 99);
    const largeExpected = referenceEncodePeaks(largePcm, 2);
    const largeUnaligned = unalignedCopy(largePcm);
    expect(largeUnaligned.byteOffset % 2).toBe(1);
    expect(largeUnaligned.byteLength).toBeGreaterThan(65536);
    expect(await encodePeaks(streamChunks([largeUnaligned]), 2)).toEqual(
      largeExpected,
    );
  });

  test("handles stream that reuses a single backing buffer across pulls", async () => {
    const pcm = deterministicPcm(peakBucketSamples * 12 + 5, 2, 77);
    const expected = referenceEncodePeaks(pcm, 2);
    const reusable = new Uint8Array(257);
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset >= pcm.byteLength) {
            controller.close();
            return;
          }
          const len = Math.min(reusable.byteLength, pcm.byteLength - offset);
          reusable.set(pcm.subarray(offset, offset + len));
          offset += len;
          controller.enqueue(reusable.subarray(0, len));
        },
      },
      { highWaterMark: 0 },
    );
    expect(await encodePeaks(stream, 2)).toEqual(expected);
  });

  test("matches reference for multi-level mipmap rounding (power-of-two and non-power-of-two)", async () => {
    // 4^6 = 4096 base buckets exercises all 7 mip levels (0..6)
    const bucketCounts = [1, 4, 5, 16, 17, 64, 65, 256, 257, 1025, 4096, 4097];
    for (const buckets of bucketCounts) {
      // Vary frames slightly on odd bucket counts to include partial trailing buckets too
      const extraFrames = buckets % 2 === 1 ? 11 : 0;
      const frames = buckets * peakBucketSamples + extraFrames;
      const pcm = deterministicPcm(frames, 2, buckets + 7);
      const expected = referenceEncodePeaks(pcm, 2);
      const actual = await encodePeaks(streamChunks(splitFixed(pcm, 65536)), 2);
      expect(actual).toEqual(expected);
    }
  });
});
