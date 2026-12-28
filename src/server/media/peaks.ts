import { mediaSettings, peakLevels } from "../../shared/media";

export const peakSampleRate = mediaSettings.peakSampleRate;
export const peakBucketSamples = mediaSettings.peakBucketSamples;
const mipFactor = mediaSettings.mipFactor;
const mipCount = peakLevels.length;
const headerBytes = 32 + mipCount * 16;

const INT16_MIN = -32768;
const INT16_MAX = 32767;
const INITIAL_BASE_CAPACITY = 16384;
const SCRATCH_SAMPLES = 32768;
const hostLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Shift by whole 2 ms buckets so Sync by sound can still match the original recording. */
export function leadingPeakBuckets(seconds: number) {
  return Math.max(
    0,
    Math.round((seconds * peakSampleRate) / peakBucketSamples),
  );
}

/** CRPK v2: little-endian header, level directory, then signed int16 min/max pairs. */
export async function encodePeaks(
  stream: ReadableStream<Uint8Array>,
  channels = 1,
  startSeconds = 0,
) {
  if (!Number.isInteger(channels) || channels < 1)
    throw new Error("Audio channel count must be a positive integer.");

  const bucketSize = peakBucketSamples * channels;
  const lead = leadingPeakBuckets(startSeconds);
  let baseLength = lead * 2;
  let base = new Int16Array(Math.max(INITIAL_BASE_CAPACITY, baseLength));
  let minimum = INT16_MAX;
  let maximum = INT16_MIN;
  let inBucket = 0;
  let hasCarry = false;
  let carryByte = 0;
  let scratchBytes: Uint8Array | undefined;
  let scratchSamples: Int16Array | undefined;

  const ensureBaseCapacity = (required: number) => {
    if (required <= base.length) return;
    let next = base.length;
    while (next < required) next *= 2;
    const grown = new Int16Array(next);
    grown.set(base.subarray(0, baseLength));
    base = grown;
  };

  const pushBucket = (min: number, max: number) => {
    if (baseLength + 2 > base.length) ensureBaseCapacity(baseLength + 2);
    base[baseLength++] = min;
    base[baseLength++] = max;
  };

  const consumeSamples = (samples: Int16Array, count: number) => {
    let offset = 0;

    if (inBucket > 0) {
      const need = bucketSize - inBucket;
      const take = count < need ? count : need;
      let min = minimum;
      let max = maximum;
      for (let i = 0; i < take; i++) {
        const sample = samples[i]!;
        min = Math.min(min, sample);
        max = Math.max(max, sample);
      }
      inBucket += take;
      offset = take;
      if (inBucket === bucketSize) {
        pushBucket(min, max);
        inBucket = 0;
        minimum = INT16_MAX;
        maximum = INT16_MIN;
      } else {
        minimum = min;
        maximum = max;
        return;
      }
    }

    const remaining = count - offset;
    if (remaining === 0) return;

    const fullBuckets = Math.floor(remaining / bucketSize);
    if (fullBuckets > 0) {
      ensureBaseCapacity(baseLength + fullBuckets * 2);
      const out = base;
      let write = baseLength;
      const fullEnd = offset + fullBuckets * bucketSize;
      while (offset < fullEnd) {
        let min = samples[offset]!;
        let max = min;
        const bucketEnd = offset + bucketSize;
        for (let i = offset + 1; i < bucketEnd; i++) {
          const sample = samples[i]!;
          min = Math.min(min, sample);
          max = Math.max(max, sample);
        }
        out[write++] = min;
        out[write++] = max;
        offset = bucketEnd;
      }
      baseLength = write;
    }

    if (offset < count) {
      let min = samples[offset]!;
      let max = min;
      for (let i = offset + 1; i < count; i++) {
        const sample = samples[i]!;
        min = Math.min(min, sample);
        max = Math.max(max, sample);
      }
      minimum = min;
      maximum = max;
      inBucket = count - offset;
    }
  };

  for await (const chunk of stream) {
    if (chunk.byteLength === 0) continue;

    let byteStart = 0;
    if (hasCarry) {
      const sample = ((carryByte | (chunk[0]! << 8)) << 16) >> 16;
      hasCarry = false;
      if (sample < minimum) minimum = sample;
      if (sample > maximum) maximum = sample;
      if (++inBucket === bucketSize) {
        pushBucket(minimum, maximum);
        inBucket = 0;
        minimum = INT16_MAX;
        maximum = INT16_MIN;
      }
      byteStart = 1;
    }

    const remainingBytes = chunk.byteLength - byteStart;
    if (remainingBytes === 0) continue;

    let alignedByteLength = remainingBytes;
    if ((remainingBytes & 1) === 1) {
      carryByte = chunk[chunk.byteLength - 1]!;
      hasCarry = true;
      alignedByteLength = remainingBytes - 1;
      if (alignedByteLength === 0) continue;
    }

    const absByteOffset = chunk.byteOffset + byteStart;
    const sampleCount = alignedByteLength >>> 1;

    if (hostLittleEndian && (absByteOffset & 1) === 0) {
      consumeSamples(
        new Int16Array(chunk.buffer, absByteOffset, sampleCount),
        sampleCount,
      );
      continue;
    }

    if (!scratchSamples) {
      scratchSamples = new Int16Array(SCRATCH_SAMPLES);
      scratchBytes = new Uint8Array(scratchSamples.buffer);
    }

    if (hostLittleEndian) {
      const scratch = scratchBytes!;
      for (
        let pos = byteStart, end = byteStart + alignedByteLength;
        pos < end;
      ) {
        const sliceBytes = Math.min(scratch.byteLength, end - pos);
        scratch.set(chunk.subarray(pos, pos + sliceBytes));
        consumeSamples(scratchSamples, sliceBytes >>> 1);
        pos += sliceBytes;
      }
    } else {
      const view = new DataView(chunk.buffer, absByteOffset, alignedByteLength);
      for (let pos = 0; pos < alignedByteLength;) {
        const sliceSamples = Math.min(
          scratchSamples.length,
          (alignedByteLength - pos) >>> 1,
        );
        for (let i = 0; i < sliceSamples; i++) {
          scratchSamples[i] = view.getInt16(pos + i * 2, true);
        }
        consumeSamples(scratchSamples, sliceSamples);
        pos += sliceSamples * 2;
      }
    }
  }

  if (hasCarry || inBucket % channels !== 0)
    throw new Error("Truncated PCM audio.");
  const totalSamples =
    (baseLength / 2) * peakBucketSamples + inBucket / channels;
  if (totalSamples === lead * peakBucketSamples)
    throw new Error("The media has no decoded audio samples.");
  if (inBucket > 0) pushBucket(minimum, maximum);

  const basePairs = baseLength / 2;
  const levelPairCounts = new Uint32Array(mipCount);
  const levelOffsets = new Uint32Array(mipCount);
  levelPairCounts[0] = basePairs;
  levelOffsets[0] = headerBytes;
  let totalBytes = headerBytes + basePairs * 4;
  for (let level = 1; level < mipCount; level++) {
    const pairs = Math.ceil(levelPairCounts[level - 1]! / mipFactor);
    levelPairCounts[level] = pairs;
    levelOffsets[level] = totalBytes;
    totalBytes += pairs * 4;
  }

  const output = Buffer.from(new ArrayBuffer(totalBytes));
  output.write("CRPK", 0);
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(mipCount, 8);
  output.writeUInt32LE(peakSampleRate, 12);
  output.writeDoubleLE(totalSamples, 16);
  output.writeUInt32LE(peakBucketSamples, 24);
  for (let level = 0; level < mipCount; level++) {
    const entry = 32 + level * 16;
    const pairs = levelPairCounts[level]!;
    output.writeUInt32LE(peakLevels[level]!, entry);
    output.writeUInt32LE(pairs, entry + 4);
    output.writeUInt32LE(levelOffsets[level]!, entry + 8);
    output.writeUInt32LE(pairs * 4, entry + 12);
  }

  if (hostLittleEndian) {
    output.set(
      new Uint8Array(base.buffer, base.byteOffset, baseLength * 2),
      headerBytes,
    );
    const outSamples = new Int16Array(
      output.buffer,
      output.byteOffset,
      totalBytes / 2,
    );
    const groupInts = mipFactor * 2;
    for (let level = 1; level < mipCount; level++) {
      let src = levelOffsets[level - 1]! / 2;
      const srcEnd = src + levelPairCounts[level - 1]! * 2;
      let dst = levelOffsets[level]! / 2;
      while (src < srcEnd) {
        const groupEnd = src + groupInts < srcEnd ? src + groupInts : srcEnd;
        let min = outSamples[src]!;
        let max = outSamples[src + 1]!;
        for (let pair = src + 2; pair < groupEnd; pair += 2) {
          min = Math.min(min, outSamples[pair]!);
          max = Math.max(max, outSamples[pair + 1]!);
        }
        outSamples[dst++] = min;
        outSamples[dst++] = max;
        src = groupEnd;
      }
    }
  } else {
    const view = new DataView(output.buffer, output.byteOffset, totalBytes);
    for (let i = 0; i < baseLength; i++) {
      view.setInt16(headerBytes + i * 2, base[i]!, true);
    }
    const groupBytes = mipFactor * 4;
    for (let level = 1; level < mipCount; level++) {
      let src = levelOffsets[level - 1]!;
      const srcEnd = src + levelPairCounts[level - 1]! * 4;
      let dst = levelOffsets[level]!;
      while (src < srcEnd) {
        const groupEnd = src + groupBytes < srcEnd ? src + groupBytes : srcEnd;
        let min = view.getInt16(src, true);
        let max = view.getInt16(src + 2, true);
        for (let pair = src + 4; pair < groupEnd; pair += 4) {
          min = Math.min(min, view.getInt16(pair, true));
          max = Math.max(max, view.getInt16(pair + 2, true));
        }
        view.setInt16(dst, min, true);
        view.setInt16(dst + 2, max, true);
        dst += 4;
        src = groupEnd;
      }
    }
  }

  return output;
}
