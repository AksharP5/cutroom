import { mkdtemp, open, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { MAX_PLAYBACK_RATE } from "@hyperframes/parsers/media-duration";
import {
  MAX_WAV_FRAMES,
  RAMP_FRAME_BYTES,
  WAV_HEADER_BYTES,
  runSourceTime,
} from "../../shared/timeline/rampRuns.ts";
import type { RampRun } from "../../shared/timeline/rampRuns.ts";

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BLOCK = SAMPLE_RATE * 0.03;
const INTERVAL = SAMPLE_RATE * 0.005;
const IO_FRAMES = INTERVAL * 8;
type Stretch = {
  HEAP8: Int8Array;
  _configure(
    channels: number,
    block: number,
    interval: number,
    split: number,
  ): void;
  _inputLatency(): number;
  _outputLatency(): number;
  _setBuffers(channels: number, frames: number): number;
  _seek(frames: number, rate: number): void;
  _process(inputFrames: number, outputFrames: number): void;
  _flush(frames: number): void;
};

const require = createRequire(import.meta.url);

/** Runs and decoded sources are stereo 48 kHz PCM. FFmpeg may include metadata before the data chunk. */
async function pcmData(file: FileHandle) {
  const header = Buffer.alloc(12);
  await file.read(header, 0, header.length, 0);
  if (
    header.toString("ascii", 0, 4) !== "RIFF" ||
    header.toString("ascii", 8) !== "WAVE"
  )
    throw new Error("Decoded ramp audio is not PCM WAV.");
  const chunk = Buffer.alloc(8);
  const block = Buffer.alloc(2);
  for (let offset = 12; offset < header.readUInt32LE(4) + 8;) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    if (bytesRead !== chunk.length) break;
    const size = chunk.readUInt32LE(4);
    if (chunk.toString("ascii", 0, 4) === "fmt ")
      await file.read(block, 0, block.length, offset + 20);
    if (chunk.toString("ascii", 0, 4) === "data")
      return {
        offset: offset + 8,
        bytes: size,
        frameBytes: block.readUInt16LE(),
      };
    offset += 8 + size + (size % 2);
  }
  throw new Error("Decoded ramp audio has no PCM data.");
}

const FLOAT_FRAME_BYTES = CHANNELS * 4;
/** The largest size a WAV can state. FFmpeg and the mixer read one this size to the file's end. */
const MAX_WAV_SIZE = 0xffffffff;

export function wavHeader(
  frames: number,
  frameBytes = RAMP_FRAME_BYTES,
  float = false,
) {
  const bytes = frames * frameBytes;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write("RIFF", 0);
  header.writeUInt32LE(Math.min(MAX_WAV_SIZE, bytes + header.length - 8), 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(float ? 3 : 1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * frameBytes, 28);
  header.writeUInt16LE(frameBytes, 32);
  header.writeUInt16LE((frameBytes / CHANNELS) * 8, 34);
  header.write("data", 36);
  header.writeUInt32LE(Math.min(MAX_WAV_SIZE, bytes), 40);
  return header;
}

/**
 * Stretch `frames` output samples whose source sample at output sample `j` is `sourceAt(j)`
 * (absolute source seconds). `pcm` holds the source from `origin`, a whole source sample. Source
 * before In or past Out is silence. A loop repeats the decoded cycle until `repeatUntil` on
 * the source clock. The output keeps the source's 16 or 24 bits.
 */
async function stretchAudio(
  pcmPath: string | null,
  origin: number,
  destination: string,
  frames: number,
  sourceAt: (frame: number) => number,
  signal?: AbortSignal,
  repeatUntil?: number,
  progress?: (fraction: number) => void,
) {
  const createStretch =
    require("./vendor/signalsmith-stretch.cjs") as (options: {
      crypto: { getRandomValues: (bytes: Uint8Array) => Uint8Array };
    }) => Promise<Stretch>;
  // The library randomizes phase at slow speeds. Seed every run identically
  // so the same run is rendered the same way for the viewer and every export.
  const stretch = await createStretch({
    crypto: { getRandomValues: (bytes) => bytes.fill(0x51) },
  });
  stretch._configure(CHANNELS, BLOCK, INTERVAL, 0);
  const inputLatency = stretch._inputLatency();
  const outputLatency = stretch._outputLatency();
  // The extra frame covers rounding the two source endpoints.
  const capacity = Math.max(
    INTERVAL * MAX_PLAYBACK_RATE + 1,
    inputLatency,
    outputLatency,
  );
  const pointer = stretch._setBuffers(CHANNELS, capacity);
  const channels = Array.from(
    { length: 2 * CHANNELS },
    (_, channel) =>
      new Float32Array(
        stretch.HEAP8.buffer,
        pointer + channel * capacity * 4,
        capacity,
      ),
  );
  const [leftIn, rightIn, leftOut, rightOut] = channels as [
    Float32Array,
    Float32Array,
    Float32Array,
    Float32Array,
  ];
  const begin = Math.round(sourceAt(0) * SAMPLE_RATE);
  const sourceFrame = (frame: number) =>
    Math.round(sourceAt(frame) * SAMPLE_RATE) - begin;

  const reader = pcmPath ? await open(pcmPath, "r") : null;
  try {
    const pcm = reader
      ? await pcmData(reader)
      : { offset: 0, bytes: 0, frameBytes: RAMP_FRAME_BYTES };
    const { frameBytes } = pcm;
    const sourceBytes =
      repeatUntil === undefined
        ? pcm.bytes
        : (repeatUntil - origin) * frameBytes;
    const sampleBytes = frameBytes / CHANNELS;
    const scale = 2 ** (sampleBytes * 8 - 1);
    const quantize = (sample: number) =>
      Math.max(-scale, Math.min(scale - 1, Math.round(sample * scale)));
    const input = Buffer.alloc(capacity * frameBytes);
    // The stretcher works in 5 ms steps. Buffer the PCM so a step rarely needs a file operation.
    const chunk = Buffer.alloc(IO_FRAMES * frameBytes);
    let chunkStart = 0;
    let chunkEnd = 0;
    const output = Buffer.alloc(
      Math.max(IO_FRAMES, outputLatency) * frameBytes,
    );
    let bytes = 0;
    const readSample = (at: number) =>
      sampleBytes === 2
        ? input.readInt16LE(at)
        : input.readIntLE(at, sampleBytes);
    const writeSample = (at: number, sample: number) =>
      sampleBytes === 2
        ? output.writeInt16LE(sample, at)
        : output.writeIntLE(sample, at, sampleBytes);
    const writer = await open(destination, "w");
    try {
      await writer.writeFile(wavHeader(frames, frameBytes));
      const feed = async (start: number, count: number) => {
        signal?.throwIfAborted();
        const absolute = begin + start;
        // If rounding starts the processor before the source In, feed silence up to it.
        const silent = Math.min(count, Math.max(0, origin - absolute));
        const position = (absolute + silent - origin) * frameBytes;
        const length = Math.max(
          0,
          Math.min((count - silent) * frameBytes, sourceBytes - position),
        );
        input.fill(0, 0, silent * frameBytes);
        // Loop only the decoded In-to-end cycle, and stop even a partial repeat at Out.
        let copied = 0;
        while (reader && pcm.bytes && copied < length) {
          const at = (position + copied) % pcm.bytes;
          if (at < chunkStart || at >= chunkEnd) {
            const { bytesRead } = await reader.read(
              chunk,
              0,
              Math.min(chunk.length, pcm.bytes - at),
              pcm.offset + at,
            );
            if (!bytesRead) break;
            chunkStart = at;
            chunkEnd = at + bytesRead;
          }
          const size = Math.min(length - copied, chunkEnd - at);
          chunk.copy(
            input,
            silent * frameBytes + copied,
            at - chunkStart,
            at - chunkStart + size,
          );
          copied += size;
        }
        input.fill(0, silent * frameBytes + copied, count * frameBytes);
        for (let index = 0; index < count; index++) {
          const at = index * frameBytes;
          leftIn[index] = readSample(at) / scale;
          rightIn[index] = readSample(at + sampleBytes) / scale;
        }
      };
      let nextUpdate = SAMPLE_RATE;
      const collect = async (offset: number, count: number) => {
        // Drop the processor's startup samples. The flush supplies the matching tail.
        if (bytes + count * frameBytes > output.length) {
          await writer.writeFile(output.subarray(0, bytes));
          bytes = 0;
          // Only complete PCM on disk is safe to play. Report about a second at a time.
          const written = offset - outputLatency;
          if (progress && written >= nextUpdate) {
            progress(written / frames);
            nextUpdate = written + SAMPLE_RATE;
          }
        }
        for (
          let index = Math.max(0, outputLatency - offset);
          index < count;
          index++
        ) {
          writeSample(bytes, quantize(leftOut[index]!));
          writeSample(bytes + sampleBytes, quantize(rightOut[index]!));
          bytes += frameBytes;
        }
      };

      const first = Math.min(INTERVAL, frames);
      await feed(0, inputLatency);
      stretch._seek(inputLatency, sourceFrame(first) / first);
      for (let from = 0; from < frames; from += INTERVAL) {
        const to = Math.min(frames, from + INTERVAL);
        const sourceFrom = sourceFrame(from);
        const sourceFrames = sourceFrame(to) - sourceFrom;
        await feed(sourceFrom + inputLatency, sourceFrames);
        stretch._process(sourceFrames, to - from);
        await collect(from, to - from);
      }
      signal?.throwIfAborted();
      stretch._flush(outputLatency);
      await collect(frames, outputLatency);
      if (bytes) await writer.writeFile(output.subarray(0, bytes));
    } finally {
      await writer.close();
    }
  } finally {
    await reader?.close();
  }
}

type Decode<Result> = (
  path: string,
  start: number,
  seconds: number,
) => Promise<Result>;

/**
 * Decode on HyperFrames' source clock, then stretch once before clip and bus effects. `sourceAt`
 * gives the absolute source seconds at each of `frames` output samples. The source bounds and
 * loop end count 48 kHz samples. Undefined when the output or its source would not fit in a WAV.
 */
export async function prepareStretch<
  Result extends { success: boolean; outputPath: string },
>(
  destination: string,
  frames: number,
  sourceAt: (frame: number) => number,
  decode: Decode<Result>,
  signal?: AbortSignal,
  {
    sourceBounds,
    loopEnd,
    progress,
  }: {
    sourceBounds?: RampRun["sourceBounds"];
    loopEnd?: number;
    progress?: (fraction: number) => void;
  } = {},
): Promise<Result | undefined> {
  const begin = Math.max(
    Math.round(sourceAt(0) * SAMPLE_RATE),
    sourceBounds?.[0] ?? -Infinity,
  );
  const end = Math.min(
    Math.round(sourceAt(frames) * SAMPLE_RATE),
    sourceBounds?.[1] ?? Infinity,
  );
  if (frames < 1 || frames > MAX_WAV_FRAMES || end - begin > MAX_WAV_FRAMES)
    return;
  // Never feed the stretcher source past a cut. It reads ahead and can blend that sound
  // back into the kept samples. The reader supplies silence beyond the decoded span.
  signal?.throwIfAborted();
  // Every repetition begins at the authored In, even if the first output sample rounds later.
  const origin = Math.max(
    0,
    loopEnd === undefined ? begin : (sourceBounds?.[0] ?? begin),
  );
  const directory = await mkdtemp(join(dirname(destination), ".audio-ramp-"));
  try {
    const readEnd = Math.min(end, loopEnd ?? Infinity);
    if (readEnd <= origin) {
      await stretchAudio(
        null,
        origin,
        destination,
        frames,
        sourceAt,
        signal,
        undefined,
        progress,
      );
      return { success: true, outputPath: destination } as Result;
    }
    const source = join(directory, "source.wav");
    const result = await decode(
      source,
      origin / SAMPLE_RATE,
      (readEnd - origin) / SAMPLE_RATE,
    );
    if (result.success)
      await stretchAudio(
        source,
        origin,
        destination,
        frames,
        sourceAt,
        signal,
        readEnd < end ? end : undefined,
        progress,
      );
    return { ...result, outputPath: destination };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * A run's samples, stretched from its first sample so every piece that slices it joins
 * seamlessly, made long enough to cover `frames`.
 */
export const prepareRampRun = <
  Result extends { success: boolean; outputPath: string },
>(
  destination: string,
  run: RampRun,
  frames: number,
  decode: Decode<Result>,
  signal?: AbortSignal,
  progress?: (fraction: number) => void,
) =>
  prepareStretch(
    destination,
    frames,
    (frame) => runSourceTime(run, frame),
    decode,
    signal,
    { sourceBounds: run.sourceBounds, progress },
  );

/** 16- or 24-bit samples as the floats the export mixer reads. */
function toFloat(pcm: Buffer, sampleBytes: number) {
  const scale = 2 ** (sampleBytes * 8 - 1);
  const floats = Buffer.alloc((pcm.length / sampleBytes) * 4);
  for (let at = 0, to = 0; at < pcm.length; at += sampleBytes, to += 4)
    floats.writeFloatLE(pcm.readIntLE(at, sampleBytes) / scale, to);
  return floats;
}

/** Copy run samples `[from, to)` into a WAV, as they are or as floats, a block at a time. */
export async function sliceRun(
  run: string,
  destination: string,
  from: number,
  to: number,
  { float = false } = {},
) {
  const reader = await open(run, "r");
  try {
    const pcm = await pcmData(reader);
    const { frameBytes } = pcm;
    const bytes = (to - from) * frameBytes;
    if (from < 0 || to <= from || to * frameBytes > pcm.bytes)
      throw new Error("The ramp audio run does not cover this clip.");
    const writer = await open(destination, "w");
    try {
      if (float)
        await writer.writeFile(wavHeader(to - from, FLOAT_FRAME_BYTES, true));
      else {
        const header = Buffer.alloc(pcm.offset);
        await reader.read(header, 0, header.length, 0);
        header.writeUInt32LE(pcm.offset - 8 + bytes, 4);
        header.writeUInt32LE(bytes, pcm.offset - 4);
        await writer.writeFile(header);
      }
      const buffer = Buffer.alloc(INTERVAL * 64 * frameBytes);
      for (let at = from * frameBytes; at < to * frameBytes;) {
        const length = Math.min(buffer.length, to * frameBytes - at);
        const { bytesRead } = await reader.read(
          buffer,
          0,
          length,
          pcm.offset + at,
        );
        if (bytesRead !== length)
          throw new Error("The ramp audio run ended early.");
        const samples = buffer.subarray(0, length);
        await writer.writeFile(
          float ? toFloat(samples, frameBytes / CHANNELS) : samples,
        );
        at += length;
      }
    } finally {
      await writer.close();
    }
  } finally {
    await reader.close();
  }
}
