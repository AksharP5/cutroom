import { randomUUID } from "node:crypto";
import {
  open,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { isMissing, projectStatePath } from "../projects/path.ts";
import {
  add,
  decimalFraction,
  fraction,
  isQuantizedStep,
  subtract,
} from "../../shared/timeline/piece.ts";
import type { ExactTime, PictureIndex } from "../../shared/timeline/piece.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import { encodeTicks, timeText } from "../../shared/timeline/pictureSource.ts";
import type { PictureSourceWire } from "../../shared/timeline/pictureSource.ts";
import {
  pictureIndexArtifact,
  pictureIndexKey,
  readPictureRevision,
} from "./cacheKeys.ts";
import { localMediaInputOptions } from "./input.ts";

type Packet = { pts: bigint; duration?: bigint; key: boolean };
type PlayableEnd = { time: ExactTime; from: "stream" | "packet" | "estimate" };
export type SourcePictures = {
  path: string;
  index: PictureIndex;
  packets: readonly Packet[];
  keys: readonly number[];
  tick: ExactTime;
  /** The stream's nominal frame rate, the grid a variable-rate index is sent on. */
  rate: Fps | null;
  stream: number;
  end?: PlayableEnd;
};

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_INT32_BIGINT = 2_147_483_647n;
const MAX_MOOV_BYTES = 64 * 1024 * 1024;
const MAX_TOP_BOXES = 4096;
const MAX_SAMPLES = 10_000_000;

const isDigitCode = (code: number) => code >= 48 && code <= 57;

/** Parse a signed base-10 integer slice `[start, end)` without regex or substring allocation when safe. */
function parseBigIntSlice(
  text: string,
  start: number,
  end: number,
): bigint | undefined {
  if (start >= end) return undefined;
  let pos = start;
  let negative = false;
  if (text.charCodeAt(pos) === 45) {
    negative = true;
    pos++;
    if (pos >= end) return undefined;
  }
  const digits = end - pos;
  if (digits <= 15) {
    let value = 0;
    for (; pos < end; pos++) {
      const code = text.charCodeAt(pos);
      if (!isDigitCode(code)) return undefined;
      value = value * 10 + (code - 48);
    }
    return BigInt(negative ? -value : value);
  }
  for (let i = pos; i < end; i++) {
    if (!isDigitCode(text.charCodeAt(i))) return undefined;
  }
  return BigInt(text.slice(start, end));
}

const integer = (value: string | undefined) =>
  value === undefined ? undefined : parseBigIntSlice(value, 0, value.length);

function timeBase(value: string | undefined) {
  if (!value) return undefined;
  const slash = value.indexOf("/");
  if (slash <= 0 || value.indexOf("/", slash + 1) !== -1) return undefined;
  const num = parseBigIntSlice(value, 0, slash);
  const den = parseBigIntSlice(value, slash + 1, value.length);
  return num && num > 0n && den && den > 0n ? fraction(num, den) : undefined;
}

function decimal(value: string | undefined) {
  return value && /^-?\d+(\.\d+)?$/.test(value)
    ? decimalFraction(value)
    : undefined;
}

// Compact ffprobe fields are text all the way to BigInt, including 64-bit PTS.
function* records(
  raw: string,
  section: string,
): Generator<Record<string, string | undefined>> {
  for (const line of raw.split("\n")) {
    const [type, ...fields] = line.trimEnd().split("|");
    if (type === section)
      yield Object.fromEntries(fields.map((field) => field.split("=", 2)));
  }
}

function ticks(value: bigint, base: ExactTime) {
  return fraction(value * base.n, base.d);
}

const readStreamStart = (stream: Record<string, string | undefined>) => {
  const base = timeBase(stream.time_base);
  const start = integer(stream.start_pts);
  if (base && start !== undefined)
    return { time: ticks(start, base), exact: true };
  const time = decimal(stream.start_time);
  return time && { time, exact: false };
};

/** Every picture and sound stream's start, and the container's name and length. */
export const mediaStreamsArgs = [
  ...localMediaInputOptions,
  "-show_entries",
  "stream=index,codec_type,codec_name,time_base,start_pts,start_time,duration_ts,duration,r_frame_rate,avg_frame_rate:stream_disposition=attached_pic:format=format_name,start_time,duration",
  "-of",
  "compact",
];

/**
 * The media clock the preview plays and export seeks, from `mediaStreamsArgs`' output. Its zero is
 * the earliest picture or sound, never below timestamp zero, except that browsers play the MP4 and
 * WebM families (MOV and Matroska among them) from timestamp zero, so there a later first stream
 * keeps its own start. A stream's media time is its timestamp less `zero`. FFmpeg 7 and older
 * report the codec priming Matroska stores before zero (AAC at -21 ms) as a sound's start, and
 * later versions report zero, so a clock that followed it would put every picture a frame early on
 * one of them.
 */
export function mediaClock(raw: string) {
  const av = [...records(raw, "stream")].filter(
    (stream) =>
      (stream.codec_type === "video" || stream.codec_type === "audio") &&
      stream["disposition:attached_pic"] !== "1",
  );
  const format = records(raw, "format").next().value;
  return { av, format, ...mediaClockOrigin(av, format?.format_name) };
}

export async function firstSoundFrames(
  probe: (args: string[]) => Promise<string>,
) {
  return z
    .object({
      streams: z.tuple([
        z.object({ time_base: z.string(), codec_name: z.string().optional() }),
      ]),
      frames: z.array(
        z.object({
          best_effort_timestamp: z.coerce.bigint().optional(),
          nb_samples: z.number().int().nonnegative().optional(),
        }),
      ),
    })
    .parse(
      JSON.parse(
        await probe([
          ...localMediaInputOptions,
          "-select_streams",
          "a:0",
          "-read_intervals",
          "%+#8",
          "-show_entries",
          "stream=time_base,codec_name:frame=best_effort_timestamp,nb_samples",
          "-of",
          "json",
        ]),
      ),
    );
}

/** Media time of a file's first decoded sound, after any priming the container trims. */
export async function firstSoundTime(
  probe: (args: string[]) => Promise<string>,
  streams?: string,
) {
  const { zero } = mediaClock(streams ?? (await probe(mediaStreamsArgs)));
  const first = await firstSoundFrames(probe);
  const [num, den] = first.streams[0].time_base.split("/").map(BigInt);
  const pts = first.frames.find(
    (frame) => frame.best_effort_timestamp !== undefined,
  )?.best_effort_timestamp;
  if (pts === undefined || !num || !den)
    throw new Error("The audio stream has no timestamps.");
  return subtract(fraction(pts * num, den), zero);
}

export function mediaClockOrigin(
  streams: readonly {
    time_base?: string;
    start_pts?: string;
    start_time?: string;
  }[],
  formatName: string | undefined,
) {
  const earliest = streams
    .map(readStreamStart)
    .reduce<ReturnType<typeof readStreamStart>>(
      (first, next) =>
        next && (!first || subtract(next.time, first.time).n < 0n)
          ? next
          : first,
      undefined,
    );
  const fromZero = /\b(mp4|webm)\b/.test(formatName ?? "");
  const zero =
    !earliest || fromZero || earliest.time.n < 0n
      ? fraction(0n)
      : earliest.time;
  return { earliest, zero };
}

export function picturesOnGrid(
  packets: readonly Packet[],
  tick: ExactTime,
  rate: Fps,
) {
  const first = packets[0]!.pts;
  // A millisecond Matroska clock rounds CFR starts. Keep the rational cadence
  // only when the timestamps fit it to within the container's tick.
  const num = tick.n * BigInt(rate.num);
  const den = tick.d * BigInt(rate.den);
  const count = packets.length;
  const maxSafeHalf = 4_500_000_000_000_000n;
  if (
    num > 0n &&
    num <= MAX_SAFE_BIGINT &&
    den > 0n &&
    den <= MAX_SAFE_BIGINT &&
    BigInt(count) * den <= maxSafeHalf &&
    first >= MIN_SAFE_BIGINT &&
    first <= MAX_SAFE_BIGINT
  ) {
    const firstNum = Number(first);
    const numNum = Number(num);
    const denNum = Number(den);
    const maxSafeDelta = Math.floor(4_500_000_000_000_000 / numNum);
    for (let ordinal = 0; ordinal < count; ordinal++) {
      const pts = packets[ordinal]!.pts;
      if (pts >= MIN_SAFE_BIGINT && pts <= MAX_SAFE_BIGINT) {
        const delta = Number(pts) - firstNum;
        if (delta >= -maxSafeDelta && delta <= maxSafeDelta) {
          const error = delta * numNum - ordinal * denNum;
          if (error <= -numNum || error >= numNum) return false;
          continue;
        }
      }
      const error = (pts - first) * num - BigInt(ordinal) * den;
      if (error <= -num || error >= num) return false;
    }
    return true;
  }
  for (let ordinal = 0; ordinal < count; ordinal++) {
    const error = (packets[ordinal]!.pts - first) * num - BigInt(ordinal) * den;
    if (error <= -num || error >= num) return false;
  }
  return true;
}

function collectKeys(packets: readonly Packet[]) {
  const keys: number[] = [];
  for (let i = 0; i < packets.length; i++) {
    if (packets[i]!.key) keys.push(i);
  }
  return keys;
}

function sortByPts(packets: Packet[]) {
  // Video streams with B-frames have small reorder depth (typically 2-16).
  // Bounded insertion sort stays O(N) on real streams and falls back to TimSort if unsorted.
  const limit = 32;
  for (let i = 1; i < packets.length; i++) {
    const item = packets[i]!;
    if (item.pts >= packets[i - 1]!.pts) continue;
    let j = i - 1;
    let steps = 0;
    while (j >= 0 && packets[j]!.pts > item.pts) {
      if (++steps > limit) {
        packets[j + 1] = item;
        packets.sort((a, b) => (a.pts < b.pts ? -1 : a.pts > b.pts ? 1 : 0));
        return;
      }
      packets[j + 1] = packets[j]!;
      j--;
    }
    packets[j + 1] = item;
  }
}

// Single-pass scanner for `ffprobe -show_entries packet=pts,duration,flags -of compact`.
function parsePacketRecords(raw: string): Packet[] | null {
  const presented: Packet[] = [];
  const length = raw.length;
  let pos = 0;
  let sorted = true;
  let prevPts = 0n;
  let lastDurStart = -1;
  let lastDurEnd = -1;
  let lastDurNum = NaN;
  let lastDurBig: bigint | undefined;

  while (pos < length) {
    let lineEnd = raw.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = length;
    let contentEnd = lineEnd;
    while (
      contentEnd > pos &&
      (raw.charCodeAt(contentEnd - 1) === 13 ||
        raw.charCodeAt(contentEnd - 1) === 32 ||
        raw.charCodeAt(contentEnd - 1) === 9)
    )
      contentEnd--;

    if (contentEnd - pos >= 7 && raw.startsWith("packet|", pos)) {
      let f = pos + 7;
      let pts: bigint | undefined;
      let duration: bigint | undefined;
      let key = false;
      let discard = false;

      while (f <= contentEnd) {
        let fieldEnd = raw.indexOf("|", f);
        if (fieldEnd === -1 || fieldEnd > contentEnd) fieldEnd = contentEnd;
        const fieldLen = fieldEnd - f;
        if (fieldLen > 4 && raw.startsWith("pts=", f)) {
          pts = parseBigIntSlice(raw, f + 4, fieldEnd);
        } else if (fieldLen > 9 && raw.startsWith("duration=", f)) {
          const valStart = f + 9;
          const valLen = fieldEnd - valStart;
          if (valLen > 0 && valLen <= 15) {
            let p = valStart;
            let neg = false;
            if (raw.charCodeAt(p) === 45) {
              neg = true;
              p++;
            }
            if (p < fieldEnd) {
              let value = 0;
              let valid = true;
              for (; p < fieldEnd; p++) {
                const code = raw.charCodeAt(p);
                if (!isDigitCode(code)) {
                  valid = false;
                  break;
                }
                value = value * 10 + (code - 48);
              }
              if (valid) {
                const signed = neg ? -value : value;
                if (signed === lastDurNum) {
                  duration = lastDurBig;
                } else {
                  lastDurStart = -1;
                  lastDurNum = signed;
                  lastDurBig = BigInt(signed);
                  duration = lastDurBig;
                }
              }
            }
          } else {
            if (
              lastDurStart !== -1 &&
              Number.isNaN(lastDurNum) &&
              valLen === lastDurEnd - lastDurStart &&
              raw.slice(valStart, fieldEnd) ===
                raw.slice(lastDurStart, lastDurEnd)
            ) {
              duration = lastDurBig;
            } else {
              const parsed = parseBigIntSlice(raw, valStart, fieldEnd);
              if (parsed !== undefined) {
                lastDurStart = valStart;
                lastDurEnd = fieldEnd;
                lastDurNum = NaN;
                lastDurBig = parsed;
                duration = parsed;
              }
            }
          }
        } else if (fieldLen > 6 && raw.startsWith("flags=", f)) {
          for (let p = f + 6; p < fieldEnd; p++) {
            const code = raw.charCodeAt(p);
            if (code === 68)
              discard = true; // 'D'
            else if (code === 75) key = true; // 'K'
          }
        }
        if (fieldEnd === contentEnd) break;
        f = fieldEnd + 1;
      }

      // The demuxer marks edit-list preroll as discarded. A stream's reported duration
      // can end before a reordered picture's PTS, so it cannot filter this list.
      if (!discard) {
        // An index holds each picture's ticks as a JavaScript number.
        if (pts === undefined || pts > MAX_SAFE_BIGINT || pts < MIN_SAFE_BIGINT)
          return null;
        if (presented.length > 0 && pts < prevPts) sorted = false;
        prevPts = pts;
        presented.push(
          duration === undefined ? { pts, key } : { pts, duration, key },
        );
      }
    }

    pos = lineEnd + 1;
  }

  if (!presented.length) return null;
  if (!sorted) sortByPts(presented);
  return presented;
}

// --- Direct MP4/MOV `moov` box fast path ---

const BOX_FTYP = 0x66747970;
const BOX_MDAT = 0x6d646174;
const BOX_MOOV = 0x6d6f6f76;
const BOX_MOOF = 0x6d6f6f66;
const BOX_MVEX = 0x6d766578;
const BOX_CMOV = 0x636d6f76;
const BOX_MVHD = 0x6d766864;
const BOX_TRAK = 0x7472616b;
const BOX_EDTS = 0x65647473;
const BOX_ELST = 0x656c7374;
const BOX_TREF = 0x74726566;
const BOX_CHAP = 0x63686170;
const BOX_MDIA = 0x6d646961;
const BOX_MDHD = 0x6d646864;
const BOX_HDLR = 0x68646c72;
const BOX_MINF = 0x6d696e66;
const BOX_STBL = 0x7374626c;
const BOX_STSD = 0x73747364;
const BOX_STTS = 0x73747473;
const BOX_CTTS = 0x63747473;
const BOX_STSS = 0x73747373;
const BOX_STSZ = 0x7374737a;
const BOX_STSC = 0x73747363;
const BOX_STCO = 0x7374636f;
const BOX_CO64 = 0x636f3634;
const HDLR_VIDE = 0x76696465;
const HDLR_SOUN = 0x736f756e;

type BoxSlice = { bodyStart: number; end: number };

function findChildBox(
  view: DataView,
  start: number,
  end: number,
  targetType: number,
): BoxSlice | null {
  let pos = start;
  while (pos + 8 <= end) {
    const size32 = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    let size = size32;
    let headerSize = 8;
    if (size32 === 1) {
      if (pos + 16 > end) return null;
      const large = view.getBigUint64(pos + 8);
      if (large > MAX_SAFE_BIGINT) return null;
      size = Number(large);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) return null;
    if (type === targetType)
      return { bodyStart: pos + headerSize, end: pos + size };
    pos += size;
  }
  return null;
}

async function readExact(
  handle: Awaited<ReturnType<typeof open>>,
  target: Uint8Array,
  fileOffset: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  let filled = 0;
  while (filled < target.byteLength) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      target,
      filled,
      target.byteLength - filled,
      fileOffset + filled,
    );
    if (bytesRead === 0) return false;
    filled += bytesRead;
  }
  return true;
}

async function hasEbmlHeader(path: string, signal?: AbortSignal) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(4);
    return (
      (await readExact(file, header, 0, signal)) &&
      header.readUInt32BE() === 0x1a45dfa3
    );
  } finally {
    await file.close();
  }
}

/** Locate and read the `moov` payload via bounded top-level header seeks, skipping `mdat`. */
async function readMoovPayload(
  path: string,
  signal: AbortSignal | undefined,
): Promise<{
  payload: Uint8Array;
  fileSize: number;
  mdatBytes: number;
} | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, "r");
    const info = await handle.stat();
    const fileSize = info.size;
    if (!Number.isSafeInteger(fileSize) || fileSize < 16) return null;

    const header = new Uint8Array(16);
    const headerView = new DataView(header.buffer);
    let offset = 0;
    let boxes = 0;
    let hasFtyp = false;
    let hasMdat = false;
    let mdatBytes = 0;
    let moovOffset = -1;
    let moovSize = 0;

    while (offset < fileSize) {
      signal?.throwIfAborted();
      if (++boxes > MAX_TOP_BOXES) return null;
      const remaining = fileSize - offset;
      if (remaining < 8) return null;
      const toRead = Math.min(16, remaining);
      const { bytesRead } = await handle.read(header, 0, toRead, offset);
      if (bytesRead < 8) return null;

      const size32 = headerView.getUint32(0);
      const type = headerView.getUint32(4);
      let boxSize = size32;
      let headerSize = 8;
      if (size32 === 1) {
        if (bytesRead < 16) return null;
        const large = headerView.getBigUint64(8);
        if (large > MAX_SAFE_BIGINT) return null;
        boxSize = Number(large);
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = remaining;
      }
      if (boxSize < headerSize || offset + boxSize > fileSize) return null;

      if (type === BOX_FTYP) hasFtyp = true;
      else if (type === BOX_MDAT) {
        hasMdat = true;
        mdatBytes += boxSize - headerSize;
      } else if (type === BOX_MOOF) return null;
      else if (type === BOX_MOOV) {
        if (moovOffset !== -1) return null;
        moovOffset = offset + headerSize;
        moovSize = boxSize - headerSize;
        if (moovSize <= 0 || moovSize > MAX_MOOV_BYTES) return null;
      }
      offset += boxSize;
    }

    if (moovOffset === -1 || (!hasFtyp && !hasMdat)) return null;
    const payload = new Uint8Array(moovSize);
    if (!(await readExact(handle, payload, moovOffset, signal))) return null;
    return { payload, fileSize, mdatBytes };
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

type ElstEntry = {
  segDur: bigint;
  mediaTime: bigint;
  rateInt: number;
  rateFrac: number;
};

function segDurCoversTrack(
  segDur: bigint,
  movieTimescale: number,
  totalDuration: bigint,
  trackTimescale: number,
) {
  if (segDur === 0n) return true;
  const trackScale = BigInt(trackTimescale);
  const segScaled = segDur * trackScale;
  const trackScaled = totalDuration * BigInt(movieTimescale);
  return (
    segScaled > trackScaled - trackScale && segScaled < trackScaled + trackScale
  );
}

type MoovResult =
  | { kind: "complete"; data: PictureData }
  | {
      kind: "packets";
      stream: number;
      timescale: number;
      firstPts: bigint;
      totalDuration: bigint;
      packets: Packet[];
      keys: number[];
    };

function validateSampleTableBounds(
  view: DataView,
  stbl: BoxSlice,
  sampleCount: number,
  fileSize: number,
  mdatBytes: number,
): boolean {
  const stsz = findChildBox(view, stbl.bodyStart, stbl.end, BOX_STSZ);
  if (!stsz || stsz.bodyStart + 12 > stsz.end) return false;
  const fixedSize = view.getUint32(stsz.bodyStart + 4);
  if (view.getUint32(stsz.bodyStart + 8) !== sampleCount) return false;
  const stszEntriesStart = stsz.bodyStart + 12;
  if (fixedSize > 0) {
    if (
      fixedSize * sampleCount > fileSize ||
      fixedSize * sampleCount > mdatBytes
    )
      return false;
  } else if (stszEntriesStart + sampleCount * 4 > stsz.end) {
    return false;
  }

  const stsc = findChildBox(view, stbl.bodyStart, stbl.end, BOX_STSC);
  if (!stsc || stsc.bodyStart + 8 > stsc.end) return false;
  const stscCount = view.getUint32(stsc.bodyStart + 4);
  if (stscCount === 0 || stsc.bodyStart + 8 + stscCount * 12 > stsc.end)
    return false;

  const stco = findChildBox(view, stbl.bodyStart, stbl.end, BOX_STCO);
  const co64 = stco
    ? null
    : findChildBox(view, stbl.bodyStart, stbl.end, BOX_CO64);
  const chunkBox = stco ?? co64;
  if (!chunkBox || chunkBox.bodyStart + 8 > chunkBox.end) return false;
  const chunkCount = view.getUint32(chunkBox.bodyStart + 4);
  const chunkEntryBytes = stco ? 4 : 8;
  if (
    chunkCount === 0 ||
    chunkBox.bodyStart + 8 + chunkCount * chunkEntryBytes > chunkBox.end
  )
    return false;

  const stscStart = stsc.bodyStart + 8;
  const chunkStart = chunkBox.bodyStart + 8;
  let run = -1;
  let prevFirstChunk = 0;
  let sample = 0;
  let totalSampleBytes = 0;
  for (let chunk = 0; chunk < chunkCount && sample < sampleCount; chunk++) {
    while (run + 1 < stscCount) {
      const nextFirstChunk = view.getUint32(stscStart + (run + 1) * 12);
      if (nextFirstChunk <= prevFirstChunk || nextFirstChunk > chunkCount)
        return false;
      if (nextFirstChunk - 1 > chunk) break;
      prevFirstChunk = nextFirstChunk;
      run++;
    }
    if (run < 0) return false;
    const perChunk = view.getUint32(stscStart + run * 12 + 4);
    if (perChunk === 0) return false;

    let chunkOffset: number;
    if (stco) {
      chunkOffset = view.getUint32(chunkStart + chunk * 4);
    } else {
      const rawOffset = view.getBigUint64(chunkStart + chunk * 8);
      if (rawOffset > MAX_SAFE_BIGINT) return false;
      chunkOffset = Number(rawOffset);
    }

    const inChunk = Math.min(perChunk, sampleCount - sample);
    let chunkBytes = 0;
    if (fixedSize > 0) {
      chunkBytes = inChunk * fixedSize;
      sample += inChunk;
    } else {
      for (let i = 0; i < inChunk; i++, sample++) {
        chunkBytes += view.getUint32(stszEntriesStart + sample * 4);
      }
    }
    if (chunkOffset + chunkBytes > fileSize) return false;
    totalSampleBytes += chunkBytes;
    if (totalSampleBytes > fileSize || totalSampleBytes > mdatBytes)
      return false;
  }

  return sample === sampleCount;
}

function parseMoovPictures(
  payload: Uint8Array,
  fileSize: number,
  mdatBytes: number,
): MoovResult | null {
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
  const end = payload.byteLength;

  let movieTimescale = 0;
  let trackIndex = 0;
  let videoStream = -1;
  let videoTrak: BoxSlice | null = null;
  let sawNonAudioBeforeVideo = false;

  let pos = 0;
  while (pos + 8 <= end) {
    const size32 = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    let size = size32;
    let headerSize = 8;
    if (size32 === 1) {
      if (pos + 16 > end) return null;
      const large = view.getBigUint64(pos + 8);
      if (large > MAX_SAFE_BIGINT) return null;
      size = Number(large);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) return null;

    const bodyStart = pos + headerSize;
    const boxEnd = pos + size;
    if (type === BOX_MVEX || type === BOX_CMOV) return null;
    if (type === BOX_MVHD) {
      if (bodyStart + 20 > boxEnd) return null;
      const version = view.getUint8(bodyStart);
      if (version === 0) {
        movieTimescale = view.getUint32(bodyStart + 12);
      } else if (version === 1) {
        if (bodyStart + 32 > boxEnd) return null;
        movieTimescale = view.getUint32(bodyStart + 20);
      } else {
        return null;
      }
    } else if (type === BOX_TRAK) {
      // Chapter reference tracks can alter stream disposition in FFmpeg.
      const tref = findChildBox(view, bodyStart, boxEnd, BOX_TREF);
      if (tref && findChildBox(view, tref.bodyStart, tref.end, BOX_CHAP))
        return null;
      const mdia = findChildBox(view, bodyStart, boxEnd, BOX_MDIA);
      if (!mdia) return null;
      const hdlr = findChildBox(view, mdia.bodyStart, mdia.end, BOX_HDLR);
      if (!hdlr || hdlr.bodyStart + 12 > hdlr.end) return null;
      const handlerType = view.getUint32(hdlr.bodyStart + 8);
      if (handlerType === HDLR_VIDE) {
        if (videoTrak !== null || sawNonAudioBeforeVideo) return null;
        videoStream = trackIndex;
        videoTrak = { bodyStart, end: boxEnd };
      } else if (videoTrak === null && handlerType !== HDLR_SOUN) {
        sawNonAudioBeforeVideo = true;
      }
      trackIndex++;
    }
    pos += size;
  }

  if (!videoTrak || movieTimescale <= 0) return null;

  const mdia = findChildBox(view, videoTrak.bodyStart, videoTrak.end, BOX_MDIA);
  if (!mdia) return null;
  const mdhd = findChildBox(view, mdia.bodyStart, mdia.end, BOX_MDHD);
  if (!mdhd || mdhd.bodyStart + 20 > mdhd.end) return null;
  const mdhdVersion = view.getUint8(mdhd.bodyStart);
  let timescale: number;
  let mdhdDuration: bigint;
  if (mdhdVersion === 0) {
    timescale = view.getUint32(mdhd.bodyStart + 12);
    mdhdDuration = BigInt(view.getUint32(mdhd.bodyStart + 16));
  } else if (mdhdVersion === 1) {
    if (mdhd.bodyStart + 32 > mdhd.end) return null;
    timescale = view.getUint32(mdhd.bodyStart + 20);
    mdhdDuration = view.getBigUint64(mdhd.bodyStart + 24);
  } else {
    return null;
  }
  if (timescale <= 0) return null;

  const minf = findChildBox(view, mdia.bodyStart, mdia.end, BOX_MINF);
  if (!minf) return null;
  const stbl = findChildBox(view, minf.bodyStart, minf.end, BOX_STBL);
  if (!stbl) return null;

  const stsd = findChildBox(view, stbl.bodyStart, stbl.end, BOX_STSD);
  if (!stsd || stsd.bodyStart + 8 > stsd.end) return null;
  if (view.getUint32(stsd.bodyStart + 4) !== 1) return null;

  const stts = findChildBox(view, stbl.bodyStart, stbl.end, BOX_STTS);
  if (!stts || stts.bodyStart + 8 > stts.end) return null;
  const sttsCount = view.getUint32(stts.bodyStart + 4);
  if (stts.bodyStart + 8 + sttsCount * 8 > stts.end) return null;

  let sampleCount = 0;
  let totalDuration = 0n;
  let constantDelta: number | null = null;
  let sttsPos = stts.bodyStart + 8;
  for (let i = 0; i < sttsCount; i++) {
    const count = view.getUint32(sttsPos);
    const delta = view.getUint32(sttsPos + 4);
    sttsPos += 8;
    if (count === 0) continue;
    // Reject zero or signed-negative QuickTime deltas.
    if (delta === 0 || delta >= 0x80000000) return null;
    sampleCount += count;
    if (sampleCount > MAX_SAMPLES) return null;
    totalDuration += BigInt(count) * BigInt(delta);
    if (constantDelta === null) constantDelta = delta;
    else if (constantDelta !== delta) constantDelta = -1;
  }
  if (sampleCount === 0) return null;

  if (
    !validateSampleTableBounds(view, stbl, sampleCount, fileSize, mdatBytes)
  ) {
    return null;
  }

  // Optional ctts (composition time-to-sample).
  const ctts = findChildBox(view, stbl.bodyStart, stbl.end, BOX_CTTS);
  let cttsVersion = 0;
  let cttsCount = 0;
  let cttsStart = 0;
  if (ctts) {
    if (ctts.bodyStart + 8 > ctts.end) return null;
    cttsVersion = view.getUint8(ctts.bodyStart);
    if (cttsVersion !== 0 && cttsVersion !== 1) return null;
    cttsCount = view.getUint32(ctts.bodyStart + 4);
    // FFmpeg recomputes packet durations from r_frame_rate when both B-frame ctts and variable stts exist.
    if (cttsCount > 0 && (constantDelta === null || constantDelta <= 0))
      return null;
    cttsStart = ctts.bodyStart + 8;
    if (cttsStart + cttsCount * 8 > ctts.end) return null;
    let cttsTotal = 0;
    for (let i = 0; i < cttsCount; i++) {
      const cnt = view.getUint32(cttsStart + i * 8);
      cttsTotal += cnt;
      if (cttsTotal > sampleCount) return null;
      if (
        cttsVersion === 0 &&
        view.getUint32(cttsStart + i * 8 + 4) >= 0x80000000
      )
        return null;
    }
  }

  // Optional stss (sync samples). Absence means every sample is a keyframe.
  const stss = findChildBox(view, stbl.bodyStart, stbl.end, BOX_STSS);
  let keyBitmap: Uint8Array | null = null;
  if (stss) {
    if (stss.bodyStart + 8 > stss.end) return null;
    const syncCount = view.getUint32(stss.bodyStart + 4);
    if (syncCount === 0 || stss.bodyStart + 8 + syncCount * 4 > stss.end)
      return null;
    keyBitmap = new Uint8Array(sampleCount);
    let p = stss.bodyStart + 8;
    for (let i = 0; i < syncCount; i++) {
      const sampleNum = view.getUint32(p);
      p += 4;
      if (sampleNum < 1 || sampleNum > sampleCount) return null;
      keyBitmap[sampleNum - 1] = 1;
    }
  }

  // Optional edts -> elst (edit list).
  let elstEntries: ElstEntry[] | null = null;
  const edts = findChildBox(view, videoTrak.bodyStart, videoTrak.end, BOX_EDTS);
  if (edts) {
    const elst = findChildBox(view, edts.bodyStart, edts.end, BOX_ELST);
    if (elst) {
      if (elst.bodyStart + 8 > elst.end) return null;
      const version = view.getUint8(elst.bodyStart);
      if (version !== 0 && version !== 1) return null;
      const entryCount = view.getUint32(elst.bodyStart + 4);
      const entrySize = version === 1 ? 20 : 12;
      if (
        entryCount > 2 ||
        elst.bodyStart + 8 + entryCount * entrySize > elst.end
      )
        return null;
      elstEntries = [];
      let p = elst.bodyStart + 8;
      for (let i = 0; i < entryCount; i++) {
        if (version === 1) {
          elstEntries.push({
            segDur: view.getBigUint64(p),
            mediaTime: view.getBigInt64(p + 8),
            rateInt: view.getInt16(p + 16),
            rateFrac: view.getInt16(p + 18),
          });
        } else {
          elstEntries.push({
            segDur: BigInt(view.getUint32(p)),
            mediaTime: BigInt(view.getInt32(p + 4)),
            rateInt: view.getInt16(p + 8),
            rateFrac: view.getInt16(p + 10),
          });
        }
        p += entrySize;
      }
    }
  }

  // Compute raw presentation timestamps in decode order and find minRawPts.
  const safeNumberMath = totalDuration <= 4_500_000_000_000_000n;
  const constDurBig =
    constantDelta !== null && constantDelta > 0 ? BigInt(constantDelta) : null;
  const rawPtsNum = safeNumberMath ? new Float64Array(sampleCount) : null;
  const rawPtsBig = safeNumberMath ? null : new Array<bigint>(sampleCount);
  const durations = constDurBig ? null : new Array<bigint>(sampleCount);
  let sampleIdx = 0;
  let minRawPts = 0n;
  let cttsIdx = 0;
  let cttsRem = 0;

  sttsPos = stts.bodyStart + 8;
  if (rawPtsNum) {
    let dts = 0;
    let cttsOff = 0;
    let minPtsNum = 0;
    for (let i = 0; i < sttsCount; i++) {
      const count = view.getUint32(sttsPos);
      const delta = view.getUint32(sttsPos + 4);
      sttsPos += 8;
      if (count === 0) continue;
      const deltaBig = durations ? BigInt(delta) : null;
      for (let j = 0; j < count; j++) {
        if (cttsCount > 0) {
          while (cttsRem === 0 && cttsIdx < cttsCount) {
            cttsRem = view.getUint32(cttsStart + cttsIdx * 8);
            cttsOff =
              cttsVersion === 1
                ? view.getInt32(cttsStart + cttsIdx * 8 + 4)
                : view.getUint32(cttsStart + cttsIdx * 8 + 4);
            cttsIdx++;
          }
          if (cttsRem > 0) cttsRem--;
          else cttsOff = 0;
        }
        const pts = dts + cttsOff;
        if (cttsVersion === 1 && pts < 0) return null;
        if (sampleIdx === 0 || pts < minPtsNum) minPtsNum = pts;
        rawPtsNum[sampleIdx] = pts;
        if (durations) durations[sampleIdx] = deltaBig!;
        sampleIdx++;
        dts += delta;
      }
    }
    minRawPts = BigInt(minPtsNum);
  } else {
    let dts = 0n;
    let cttsOff = 0n;
    for (let i = 0; i < sttsCount; i++) {
      const count = view.getUint32(sttsPos);
      const delta = view.getUint32(sttsPos + 4);
      sttsPos += 8;
      if (count === 0) continue;
      const deltaBig = BigInt(delta);
      for (let j = 0; j < count; j++) {
        if (cttsCount > 0) {
          while (cttsRem === 0 && cttsIdx < cttsCount) {
            cttsRem = view.getUint32(cttsStart + cttsIdx * 8);
            const off =
              cttsVersion === 1
                ? view.getInt32(cttsStart + cttsIdx * 8 + 4)
                : view.getUint32(cttsStart + cttsIdx * 8 + 4);
            cttsOff = BigInt(off);
            cttsIdx++;
          }
          if (cttsRem > 0) cttsRem--;
          else cttsOff = 0n;
        }
        const pts = dts + cttsOff;
        if (cttsVersion === 1 && pts < 0n) return null;
        if (sampleIdx === 0 || pts < minRawPts) minRawPts = pts;
        rawPtsBig![sampleIdx] = pts;
        if (durations) durations[sampleIdx] = deltaBig;
        sampleIdx++;
        dts += deltaBig;
      }
    }
  }

  // Apply only edit lists whose FFmpeg PTS/duration mapping is exact and discard-free.
  let ptsOffset = 0n;
  if (elstEntries && elstEntries.length === 1) {
    const entry = elstEntries[0]!;
    if (
      entry.rateInt !== 1 ||
      entry.rateFrac !== 0 ||
      entry.mediaTime !== minRawPts ||
      !segDurCoversTrack(entry.segDur, movieTimescale, totalDuration, timescale)
    )
      return null;
    ptsOffset = -entry.mediaTime;
  } else if (elstEntries && elstEntries.length === 2) {
    const empty = elstEntries[0]!;
    const media = elstEntries[1]!;
    if (
      empty.mediaTime !== -1n ||
      empty.segDur <= 0n ||
      empty.rateInt !== 1 ||
      empty.rateFrac !== 0 ||
      media.rateInt !== 1 ||
      media.rateFrac !== 0 ||
      media.mediaTime !== minRawPts ||
      !segDurCoversTrack(media.segDur, movieTimescale, totalDuration, timescale)
    )
      return null;
    const scaled = empty.segDur * BigInt(timescale);
    const movieScale = BigInt(movieTimescale);
    if (scaled % movieScale !== 0n) return null;
    ptsOffset = scaled / movieScale - media.mediaTime;
  } else if (elstEntries && elstEntries.length > 2) {
    return null;
  }

  const presented = new Array<Packet>(sampleCount);
  let sorted = true;
  if (
    rawPtsNum &&
    ptsOffset >= -4_500_000_000_000_000n &&
    ptsOffset <= 4_500_000_000_000_000n
  ) {
    const offsetNum = Number(ptsOffset);
    let prevPts = 0;
    for (let i = 0; i < sampleCount; i++) {
      const ptsNum = rawPtsNum[i]! + offsetNum;
      if (ptsNum > Number.MAX_SAFE_INTEGER || ptsNum < Number.MIN_SAFE_INTEGER)
        return null;
      if (i > 0 && ptsNum < prevPts) sorted = false;
      prevPts = ptsNum;
      presented[i] = {
        pts: BigInt(ptsNum),
        duration: constDurBig ?? durations![i]!,
        key: keyBitmap === null ? true : keyBitmap[i] === 1,
      };
    }
  } else {
    let prevPts = 0n;
    for (let i = 0; i < sampleCount; i++) {
      const raw = rawPtsNum ? BigInt(rawPtsNum[i]!) : rawPtsBig![i]!;
      const pts = raw + ptsOffset;
      if (pts > MAX_SAFE_BIGINT || pts < MIN_SAFE_BIGINT) return null;
      if (i > 0 && pts < prevPts) sorted = false;
      prevPts = pts;
      presented[i] = {
        pts,
        duration: constDurBig ?? durations![i]!,
        key: keyBitmap === null ? true : keyBitmap[i] === 1,
      };
    }
  }
  if (!sorted) sortByPts(presented);
  const keys = collectKeys(presented);
  const tick = fraction(1n, BigInt(timescale));
  const firstPts = presented[0]!.pts;

  // Constant-rate MP4/MOV: complete with zero ffprobe spawns.
  if (
    constantDelta !== null &&
    constantDelta > 0 &&
    mdhdDuration === totalDuration &&
    totalDuration > 0n
  ) {
    const rateFrac = fraction(BigInt(timescale), BigInt(constantDelta));
    if (rateFrac.n <= MAX_INT32_BIGINT && rateFrac.d <= MAX_INT32_BIGINT) {
      const fps: Fps = { num: Number(rateFrac.n), den: Number(rateFrac.d) };
      if (picturesOnGrid(presented, tick, fps)) {
        const origin = ticks(firstPts, tick);
        return {
          kind: "complete",
          data: {
            index: { origin, rate: fps, count: BigInt(presented.length) },
            packets: presented,
            keys,
            tick,
            rate: fps,
            stream: videoStream,
            end: {
              time: add(origin, ticks(totalDuration, tick)),
              from: "stream",
            },
          },
        };
      }
    }
  }

  // Variable-rate MP4/MOV: reuse moov packets after verifying header-only ffprobe metadata.
  return {
    kind: "packets",
    stream: videoStream,
    timescale,
    firstPts,
    totalDuration,
    packets: presented,
    keys,
  };
}

async function readMp4Pictures(
  path: string,
  signal: AbortSignal | undefined,
): Promise<MoovResult | null> {
  const moov = await readMoovPayload(path, signal);
  if (!moov) return null;
  return parseMoovPictures(moov.payload, moov.fileSize, moov.mdatBytes);
}

async function readPictures(
  signal: AbortSignal | undefined,
  probe: NonNullable<PictureOptions["probe"]>,
  moovPackets?: Extract<MoovResult, { kind: "packets" }>,
): Promise<Omit<SourcePictures, "path"> | null> {
  const streams = await probe(mediaStreamsArgs, signal);
  const { av, format, earliest, zero } = mediaClock(streams);
  const video = av.find((stream) => stream.codec_type === "video");
  const tick = timeBase(video?.time_base);
  if (!video || !tick || video.index === undefined) return null;
  const stream = Number(video.index);
  const duration = integer(video.duration_ts);

  let presented: Packet[] | null = null;
  let keys: number[];
  if (
    moovPackets &&
    stream === moovPackets.stream &&
    tick.n === 1n &&
    tick.d === BigInt(moovPackets.timescale) &&
    integer(video.start_pts) === moovPackets.firstPts &&
    duration === moovPackets.totalDuration
  ) {
    presented = moovPackets.packets;
    keys = moovPackets.keys;
  } else {
    const raw = await probe(
      [
        ...localMediaInputOptions,
        "-select_streams",
        String(stream),
        "-show_entries",
        "packet=pts,duration,flags",
        "-of",
        "compact",
      ],
      signal,
      true,
    );
    presented = parsePacketRecords(raw);
    if (!presented) return null;
    keys = collectKeys(presented);
  }

  const first = presented[0]!;
  const last = presented[presented.length - 1]!;
  const videoStart = readStreamStart(video);
  const streamStart = videoStart?.time ?? fraction(0n);
  const origin = subtract(videoStart?.time ?? earliest?.time ?? zero, zero);
  const packetOffset = subtract(origin, streamStart);
  const rate = timeBase(video.r_frame_rate);
  const fps = rate && { num: Number(rate.n), den: Number(rate.d) };
  const avg = timeBase(video.avg_frame_rate);
  const nominal = rate && Number(rate.n) / Number(rate.d);
  const average = avg && Number(avg.n) / Number(avg.d);
  const vfr =
    nominal &&
    average &&
    Math.abs(nominal - average) / Math.max(nominal, average) > 0.1;
  const index: PictureIndex =
    fps && !vfr && picturesOnGrid(presented, tick, fps)
      ? {
          origin: add(ticks(first.pts, tick), packetOffset),
          rate: fps,
          count: BigInt(presented.length),
        }
      : {
          tick,
          offset: packetOffset,
          ticks: presented.map(({ pts }) => Number(pts)),
        };

  const streamDuration =
    duration && duration > 0n ? ticks(duration, tick) : decimal(video.duration);
  const lastEnd =
    last.duration && last.duration > 0n
      ? subtract(ticks(last.pts + last.duration, tick), streamStart)
      : undefined;
  const exactLead = videoStart?.exact && earliest?.exact;
  const estimate = decimal(format?.duration);
  let playable: PlayableEnd | undefined;
  if (streamDuration && streamDuration.n > 0n)
    playable = {
      time: add(origin, streamDuration),
      from: exactLead && duration && duration > 0n ? "stream" : "estimate",
    };
  else if (lastEnd && lastEnd.n > 0n)
    playable = {
      time: add(origin, lastEnd),
      from: exactLead ? "packet" : "estimate",
    };
  else if (estimate && estimate.n > 0n)
    playable = { time: estimate, from: "estimate" };

  return {
    index,
    packets: presented,
    keys,
    tick,
    rate: fps ?? null,
    stream,
    end: playable,
  };
}

// --- Compact v2 cache format + lightweight validator (with legacy v1 read compatibility) ---

type StoredScalar = number | string;
type StoredDurationScalar = StoredScalar | null;
type StoredExactTuple = [string, string];
type StoredRunSeries<T> = { r: (number | T)[] } | T[];

type StoredPictureV2 = {
  v: 2;
  stream: number;
  tick: StoredExactTuple;
  rate: Fps | null;
  end?: { time: StoredExactTuple; from: PlayableEnd["from"] };
  index:
    | { origin: StoredExactTuple; rate: Fps; count: string }
    | { tick: StoredExactTuple; offset: StoredExactTuple };
  n: number;
  p0: string;
  pd: StoredRunSeries<StoredScalar>;
  du: StoredRunSeries<StoredDurationScalar>;
  keys: "all" | number[];
};

const toJsonInt = (value: bigint): StoredScalar =>
  value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT
    ? Number(value)
    : value.toString();

const toExactTuple = (time: ExactTime): StoredExactTuple => [
  time.n.toString(),
  time.d.toString(),
];

function encodePtsDeltas(
  packets: readonly Packet[],
): StoredRunSeries<StoredScalar> {
  const deltaCount = packets.length - 1;
  if (deltaCount <= 0) return [];
  const runs: (number | StoredScalar)[] = [];
  let runValue = packets[1]!.pts - packets[0]!.pts;
  let runLen = 1;
  for (let i = 2; i < packets.length; i++) {
    const delta = packets[i]!.pts - packets[i - 1]!.pts;
    if (delta === runValue) {
      runLen++;
    } else {
      runs.push(runLen, toJsonInt(runValue));
      runValue = delta;
      runLen = 1;
    }
  }
  runs.push(runLen, toJsonInt(runValue));
  if (runs.length < deltaCount) return { r: runs };
  const flat = new Array<StoredScalar>(deltaCount);
  for (let i = 0; i < deltaCount; i++)
    flat[i] = toJsonInt(packets[i + 1]!.pts - packets[i]!.pts);
  return flat;
}

function encodeDurations(
  packets: readonly Packet[],
): StoredRunSeries<StoredDurationScalar> {
  const count = packets.length;
  if (count === 0) return [];
  const runs: (number | StoredDurationScalar)[] = [];
  let runValue = packets[0]!.duration;
  let runLen = 1;
  for (let i = 1; i < count; i++) {
    const dur = packets[i]!.duration;
    if (dur === runValue) {
      runLen++;
    } else {
      runs.push(runLen, runValue === undefined ? null : toJsonInt(runValue));
      runValue = dur;
      runLen = 1;
    }
  }
  runs.push(runLen, runValue === undefined ? null : toJsonInt(runValue));
  if (runs.length < count) return { r: runs };
  const flat = new Array<StoredDurationScalar>(count);
  for (let i = 0; i < count; i++) {
    const dur = packets[i]!.duration;
    flat[i] = dur === undefined ? null : toJsonInt(dur);
  }
  return flat;
}

function isAllKeys(keys: readonly number[], count: number) {
  if (keys.length !== count) return false;
  for (let i = 0; i < count; i++) if (keys[i] !== i) return false;
  return true;
}

function serializeCachedPictures(data: PictureData | null): string {
  if (data === null) return "null";
  const { index, packets, keys, tick, rate, stream, end } = data;
  const stored: StoredPictureV2 = {
    v: 2,
    stream,
    tick: toExactTuple(tick),
    rate,
    ...(end ? { end: { time: toExactTuple(end.time), from: end.from } } : {}),
    index:
      "ticks" in index
        ? { tick: toExactTuple(index.tick), offset: toExactTuple(index.offset) }
        : {
            origin: toExactTuple(index.origin),
            rate: index.rate,
            count: index.count.toString(),
          },
    n: packets.length,
    p0: packets[0]!.pts.toString(),
    pd: encodePtsDeltas(packets),
    du: encodeDurations(packets),
    keys: isAllKeys(keys, packets.length) ? "all" : [...keys],
  };
  return JSON.stringify(stored);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseBigIntField(value: unknown): bigint | undefined {
  return typeof value === "string"
    ? parseBigIntSlice(value, 0, value.length)
    : undefined;
}

function parseScalarBigInt(value: unknown): bigint | undefined {
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? BigInt(value) : undefined;
  return parseBigIntField(value);
}

function parseFps(value: unknown): Fps | null {
  if (!isRecord(value)) return null;
  const { num, den } = value;
  if (
    typeof num !== "number" ||
    !Number.isSafeInteger(num) ||
    num <= 0 ||
    typeof den !== "number" ||
    !Number.isSafeInteger(den) ||
    den <= 0
  )
    return null;
  return { num, den };
}

function parseExactTimeV1(value: unknown): ExactTime | null {
  if (!isRecord(value)) return null;
  const n = parseBigIntField(value.n);
  const d = parseBigIntField(value.d);
  if (n === undefined || d === undefined || d <= 0n) return null;
  return { n, d };
}

function parseExactTimeV2(value: unknown): ExactTime | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const n = parseBigIntField(value[0]);
  const d = parseBigIntField(value[1]);
  if (n === undefined || d === undefined || d <= 0n) return null;
  return { n, d };
}

function parsePlayableEnd(
  value: unknown,
  parseTime: (v: unknown) => ExactTime | null,
): PlayableEnd | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const time = parseTime(value.time);
  const { from } = value;
  if (!time || (from !== "stream" && from !== "packet" && from !== "estimate"))
    return null;
  return { time, from };
}

// Entries from before the clock was clamped at zero carry FFmpeg's start here. A negative
// one, from FFmpeg 7 and older on Matroska, was indexed on a clock 21 ms early: read again.
function hasValidProxyField(record: Record<string, unknown>) {
  if (record.proxy === undefined) return true;
  if (!isRecord(record.proxy)) return false;
  const { start } = record.proxy;
  return typeof start === "number" && Number.isFinite(start) && start >= 0;
}

function parseCachedV2(record: Record<string, unknown>): PictureData | null {
  if (!hasValidProxyField(record)) return null;
  if (!isNonNegativeInt(record.stream)) return null;
  const tick = parseExactTimeV2(record.tick);
  if (!tick) return null;
  const rate = record.rate === null ? null : parseFps(record.rate);
  if (record.rate !== null && !rate) return null;
  const end = parsePlayableEnd(record.end, parseExactTimeV2);
  if (end === null) return null;

  const n = record.n;
  if (
    typeof n !== "number" ||
    !Number.isSafeInteger(n) ||
    n < 1 ||
    n > MAX_SAMPLES
  )
    return null;
  const p0 = parseBigIntField(record.p0);
  if (p0 === undefined) return null;

  let keys: number[];
  let keyBitmap: Uint8Array | null = null;
  if (record.keys === "all") {
    keys = new Array<number>(n);
    for (let i = 0; i < n; i++) keys[i] = i;
  } else if (Array.isArray(record.keys)) {
    const rawKeys = record.keys;
    keys = new Array<number>(rawKeys.length);
    keyBitmap = new Uint8Array(n);
    for (let i = 0; i < rawKeys.length; i++) {
      const k = rawKeys[i];
      if (
        typeof k !== "number" ||
        !Number.isSafeInteger(k) ||
        k < 0 ||
        k >= n ||
        (i > 0 && k <= keys[i - 1]!)
      )
        return null;
      keys[i] = k;
      keyBitmap[k] = 1;
    }
  } else {
    return null;
  }

  // Decode PTS sequence.
  const packets = new Array<Packet>(n);
  let curPts = p0;
  packets[0] = {
    pts: curPts,
    key: keyBitmap === null ? true : keyBitmap[0] === 1,
  };
  const pd = record.pd;
  let filled = 1;
  if (Array.isArray(pd)) {
    if (pd.length !== n - 1) return null;
    for (let i = 0; i < pd.length; i++) {
      const delta = parseScalarBigInt(pd[i]);
      if (delta === undefined) return null;
      curPts += delta;
      packets[filled] = {
        pts: curPts,
        key: keyBitmap === null ? true : keyBitmap[filled] === 1,
      };
      filled++;
    }
  } else if (isRecord(pd) && Array.isArray(pd.r)) {
    const runs = pd.r;
    if (runs.length % 2 !== 0) return null;
    for (let i = 0; i < runs.length; i += 2) {
      const runLen = runs[i];
      const delta = parseScalarBigInt(runs[i + 1]);
      if (
        typeof runLen !== "number" ||
        !Number.isSafeInteger(runLen) ||
        runLen <= 0 ||
        delta === undefined ||
        filled + runLen > n
      )
        return null;
      for (let j = 0; j < runLen; j++) {
        curPts += delta;
        packets[filled] = {
          pts: curPts,
          key: keyBitmap === null ? true : keyBitmap[filled] === 1,
        };
        filled++;
      }
    }
    if (filled !== n) return null;
  } else {
    return null;
  }

  // Decode durations onto packets (reusing one BigInt per run).
  const du = record.du;
  if (Array.isArray(du)) {
    if (du.length !== n) return null;
    for (let i = 0; i < n; i++) {
      const rawDur = du[i];
      if (rawDur === null) continue;
      const dur = parseScalarBigInt(rawDur);
      if (dur === undefined) return null;
      packets[i]!.duration = dur;
    }
  } else if (isRecord(du) && Array.isArray(du.r)) {
    const runs = du.r;
    if (runs.length % 2 !== 0) return null;
    let idx = 0;
    for (let i = 0; i < runs.length; i += 2) {
      const runLen = runs[i];
      const rawDur = runs[i + 1];
      if (
        typeof runLen !== "number" ||
        !Number.isSafeInteger(runLen) ||
        runLen <= 0 ||
        idx + runLen > n
      )
        return null;
      if (rawDur === null) {
        idx += runLen;
        continue;
      }
      const dur = parseScalarBigInt(rawDur);
      if (dur === undefined) return null;
      for (let j = 0; j < runLen; j++) packets[idx++]!.duration = dur;
    }
    if (idx !== n) return null;
  } else {
    return null;
  }

  const rawIndex = record.index;
  if (!isRecord(rawIndex)) return null;
  let index: PictureIndex;
  if ("origin" in rawIndex) {
    const origin = parseExactTimeV2(rawIndex.origin);
    const indexRate = parseFps(rawIndex.rate);
    const count = parseBigIntField(rawIndex.count);
    if (!origin || !indexRate || count === undefined) return null;
    index = { origin, rate: indexRate, count };
  } else {
    const indexTick = parseExactTimeV2(rawIndex.tick);
    const offset = parseExactTimeV2(rawIndex.offset);
    if (!indexTick || !offset) return null;
    const indexTicks = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const pts = packets[i]!.pts;
      if (pts > MAX_SAFE_BIGINT || pts < MIN_SAFE_BIGINT) return null;
      indexTicks[i] = Number(pts);
    }
    index = { tick: indexTick, offset, ticks: indexTicks };
  }

  return {
    index,
    packets,
    keys,
    tick,
    rate,
    stream: record.stream,
    ...(end ? { end } : {}),
  };
}

function parseCachedV1(record: Record<string, unknown>): PictureData | null {
  if (!hasValidProxyField(record)) return null;
  if (!isNonNegativeInt(record.stream)) return null;
  const tick = parseExactTimeV1(record.tick);
  if (!tick) return null;
  const rate = record.rate === null ? null : parseFps(record.rate);
  if (record.rate !== null && !rate) return null;
  const end = parsePlayableEnd(record.end, parseExactTimeV1);
  if (end === null) return null;

  const rawIndex = record.index;
  if (!isRecord(rawIndex)) return null;
  let index: PictureIndex;
  if ("origin" in rawIndex) {
    const origin = parseExactTimeV1(rawIndex.origin);
    const indexRate = parseFps(rawIndex.rate);
    const count = parseBigIntField(rawIndex.count);
    if (!origin || !indexRate || count === undefined) return null;
    index = { origin, rate: indexRate, count };
  } else {
    const indexTick = parseExactTimeV1(rawIndex.tick);
    const offset = parseExactTimeV1(rawIndex.offset);
    if (!indexTick || !offset || !Array.isArray(rawIndex.ticks)) return null;
    const rawTicks = rawIndex.ticks;
    const indexTicks = new Array<number>(rawTicks.length);
    for (let i = 0; i < rawTicks.length; i++) {
      const t = rawTicks[i];
      if (typeof t !== "number" || !Number.isSafeInteger(t)) return null;
      indexTicks[i] = t;
    }
    index = { tick: indexTick, offset, ticks: indexTicks };
  }

  if (!Array.isArray(record.keys)) return null;
  const rawKeys = record.keys;
  const keys = new Array<number>(rawKeys.length);
  for (let i = 0; i < rawKeys.length; i++) {
    const k = rawKeys[i];
    if (!isNonNegativeInt(k)) return null;
    keys[i] = k;
  }

  if (!Array.isArray(record.packets)) return null;
  const rawPackets = record.packets;
  const packets = new Array<Packet>(rawPackets.length);
  for (let i = 0; i < rawPackets.length; i++) {
    const item = rawPackets[i];
    if (!isRecord(item) || typeof item.key !== "boolean") return null;
    const pts = parseBigIntField(item.pts);
    if (pts === undefined) return null;
    if (item.duration === undefined) {
      packets[i] = { pts, key: item.key };
    } else {
      const dur = parseBigIntField(item.duration);
      if (dur === undefined) return null;
      packets[i] = { pts, duration: dur, key: item.key };
    }
  }

  return {
    index,
    packets,
    keys,
    tick,
    rate,
    stream: record.stream,
    ...(end ? { end } : {}),
  };
}

type CachedParseResult =
  { success: true; data: PictureData | null } | { success: false };

function parseCachedPictures(raw: unknown): CachedParseResult {
  if (raw === null) return { success: true, data: null };
  if (!isRecord(raw)) return { success: false };
  const data =
    raw.v === 2
      ? parseCachedV2(raw)
      : raw.v === undefined
        ? parseCachedV1(raw)
        : null;
  return data ? { success: true, data } : { success: false };
}

type PictureOptions = {
  signal?: AbortSignal;
  projectDir?: string;
  probe?: (
    args: string[],
    signal?: AbortSignal,
    packets?: boolean,
  ) => Promise<string>;
};
type SharedRead = {
  pictures: Promise<SourcePictures | null>;
  waiting: number;
  stop: AbortController;
};
const sources = new Map<string, SharedRead>();

/** One caller's wait on a shared read, which stops only once every caller has given up. */
async function joinRead(key: string, read: SharedRead, signal?: AbortSignal) {
  signal?.throwIfAborted();
  read.waiting++;
  const givenUp = Promise.withResolvers<never>();
  const giveUp = () => givenUp.reject(signal?.reason);
  signal?.addEventListener("abort", giveUp, { once: true });
  try {
    return await Promise.race([read.pictures, givenUp.promise]);
  } finally {
    signal?.removeEventListener("abort", giveUp);
    if (--read.waiting === 0 && signal?.aborted) {
      if (sources.get(key) === read) sources.delete(key);
      read.stop.abort(signal.reason);
    }
  }
}

async function readCachedPictures(artifact: string) {
  try {
    const data: unknown = JSON.parse(await readFile(artifact, "utf8"));
    return parseCachedPictures(data);
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

type PictureData = Omit<SourcePictures, "path">;
async function cachePictures(
  projectDir: string,
  directory: string,
  read: () => Promise<PictureData | null>,
  signal: AbortSignal | undefined,
) {
  try {
    await mkdirWithinProjectAsync(projectDir, directory);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["EACCES", "EPERM", "EROFS"].includes(String(error.code))
    )
      return read();
    throw error;
  }
  const artifact = join(directory, pictureIndexArtifact);
  const lock = join(directory, "picture-index.pending");
  // The media and render workers can meet on a cold source. Only one scans it.
  for (;;) {
    signal?.throwIfAborted();
    const cached = await readCachedPictures(artifact);
    if (cached?.success) {
      const now = new Date();
      await utimes(directory, now, now).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
      return cached.data;
    }
    const claim = await open(lock, "wx").catch((error: unknown) => {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
      return null;
    });
    if (!claim) {
      const age = await stat(lock).then(
        ({ mtimeMs }) => Date.now() - mtimeMs,
        (error: unknown) => {
          if (!isMissing(error)) throw error;
          return 0;
        },
      );
      // A force-stopped worker can leave its claim behind.
      if (age > 120_000) await rm(lock, { force: true });
      await delay(100, undefined, { signal });
      continue;
    }
    const temp = join(directory, `.picture-${randomUUID()}.json`);
    try {
      const saved = await readCachedPictures(artifact);
      if (saved?.success) return saved.data;
      const result = await read();
      await writeFile(temp, serializeCachedPictures(result), { flag: "wx" });
      await rename(temp, artifact);
      return result;
    } finally {
      await claim.close();
      await Promise.all([rm(temp, { force: true }), rm(lock, { force: true })]);
    }
  }
}

/** The preview's media cache also holds the source packet index used by export. */
export async function sourcePictures(
  path: string,
  options: PictureOptions = {},
) {
  const { projectDir } = options;
  const { original, revision } = await readPictureRevision(path);
  const key = pictureIndexKey(revision);
  const memoKey = `${projectDir ?? ""}\0${key}`;
  const cached = sources.get(memoKey);
  if (cached) return joinRead(memoKey, cached, options.signal);

  const stop = new AbortController();
  const { signal } = stop;
  const probe =
    options.probe ??
    (async (args, abort, packets) => {
      // Media workers bring their own probe; loading the engine would double what a short job costs.
      const { runFfprobe } = await import("@hyperframes/engine");
      return runFfprobe(
        original,
        args,
        abort,
        packets ? { maxChars: 64 * 1024 * 1024 } : undefined,
      );
    });
  const read = async () => {
    let data: PictureData | null;
    if (options.probe) {
      data = await readPictures(signal, probe);
    } else {
      const moov = await readMp4Pictures(original, signal);
      data =
        moov?.kind === "complete"
          ? moov.data
          : await readPictures(signal, probe, moov ?? undefined);
    }
    if ((await readPictureRevision(original)).revision !== revision)
      throw new Error("Source media changed while indexing its pictures.");
    return data;
  };
  const pending = (async () => {
    const data = projectDir
      ? await cachePictures(
          projectDir,
          await projectStatePath(
            { path: projectDir },
            `.cutroom/cache/${key}`,
            true,
          ),
          read,
          signal,
        )
      : await read();
    if (!data) return null;
    const { index, rate } = data;
    if (
      "ticks" in index &&
      rate &&
      index.tick.n === 1n &&
      index.tick.d === 1000n &&
      extname(original).toLowerCase() === ".mkv"
    ) {
      const step = fraction(BigInt(rate.den) * 1000n, BigInt(rate.num));
      if (isQuantizedStep(step) && (await hasEbmlHeader(original, signal)))
        index.mkvStep = step;
    }
    return { ...data, path: original };
  })();
  const shared = { pictures: pending, waiting: 0, stop };
  sources.set(memoKey, shared);
  pending.catch(() => {
    if (sources.get(memoKey) === shared) sources.delete(memoKey);
  });
  if (sources.size > 16) sources.delete(sources.keys().next().value!);
  return joinRead(memoKey, shared, options.signal);
}

export const nativeTimestamp = (source: SourcePictures, ordinal: number) =>
  ticks(source.packets[ordinal]!.pts, source.tick);

/** What the viewer reads to select pictures as export does. */
export function pictureSourceWire({
  index,
  tick,
  rate,
  end,
}: SourcePictures): PictureSourceWire {
  const endText = end ? timeText(end.time) : null;
  if (!("ticks" in index))
    return {
      index: {
        origin: timeText(index.origin),
        rate: index.rate,
        count: String(index.count),
      },
      end: endText,
    };
  // The step used to compress packet times is not a playback rule.
  const step = rate
    ? fraction(BigInt(rate.den) * tick.d, BigInt(rate.num) * tick.n)
    : fraction(1n);
  return {
    index: {
      tick: timeText(index.tick),
      offset: timeText(index.offset),
      ticks: encodeTicks(index.ticks, step),
      ...(index.mkvStep && { mkv: true }),
    },
    end: endText,
  };
}
