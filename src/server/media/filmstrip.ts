import { mediaSettings } from "../../shared/media";
import { tileWidth } from "./settings";

const MAX_MOOV_BYTES = 64 << 20;
const MAX_DROP_TERMS = 64;
const MIN_DROP_SECONDS = 0.5;

type Box = { type: string; data: DataView };

const fourcc = (view: DataView, at: number) =>
  String.fromCharCode(
    view.getUint8(at),
    view.getUint8(at + 1),
    view.getUint8(at + 2),
    view.getUint8(at + 3),
  );

function readBoxes(view: DataView, from = 0): Box[] {
  const boxes: Box[] = [];
  for (let at = from; at + 8 <= view.byteLength;) {
    let size = view.getUint32(at);
    const type = fourcc(view, at + 4);
    let header = 8;
    if (size === 1) {
      if (at + 16 > view.byteLength) break;
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = view.byteLength - at;
    }
    if (size < header || at + size > view.byteLength) break;
    boxes.push({
      type,
      data: new DataView(
        view.buffer,
        view.byteOffset + at + header,
        size - header,
      ),
    });
    at += size;
  }
  return boxes;
}

function childBox(box: Box | undefined, type: string): Box | undefined {
  if (!box) return undefined;
  return readBoxes(box.data).find((candidate) => candidate.type === type);
}

function boxPath(box: Box | undefined, ...types: string[]): Box | undefined {
  let current = box;
  for (const type of types) current = childBox(current, type);
  return current;
}

export type AllIntraCadence = {
  readonly kind: "all-intra";
  readonly firstKey: number;
  readonly lastKey: number;
  readonly maxDelta: number;
};

/** The movie header of an ISO BMFF (MP4/MOV) file, with the file offset of its payload. */
async function readMovie(path: string) {
  const file = Bun.file(path);
  const fileSize = file.size;
  if (fileSize < 16) return null;

  for (let at = 0; at + 8 <= fileSize;) {
    const headBytes = new Uint8Array(
      await file.slice(at, Math.min(fileSize, at + 16)).arrayBuffer(),
    );
    if (headBytes.byteLength < 8) break;
    const head = new DataView(
      headBytes.buffer,
      headBytes.byteOffset,
      headBytes.byteLength,
    );
    let length = head.getUint32(0);
    const type = fourcc(head, 4);
    let header = 8;
    if (length === 1) {
      if (headBytes.byteLength < 16) break;
      length = Number(head.getBigUint64(8));
      header = 16;
    } else if (length === 0) {
      length = fileSize - at;
    }
    if (length < header || at + length > fileSize) break;
    if (type === "moof") return null;
    if (type === "moov") {
      if (length > MAX_MOOV_BYTES) return null;
      const body = new Uint8Array(
        await file.slice(at + header, at + length).arrayBuffer(),
      );
      return {
        type: "moov",
        offset: at + header,
        data: new DataView(body.buffer, body.byteOffset, body.byteLength),
      };
    }
    at += length;
  }
  return null;
}

/** The track header's low flag bit enables a track. Chromium follows it even when export plays another. */
export async function playbackTrackFlags(path: string, selected: number) {
  const movie = await readMovie(path);
  if (!movie) return [];
  const flags: { offset: number; value: number }[] = [];
  let audio = 0;
  for (const track of readBoxes(movie.data)) {
    if (track.type !== "trak") continue;
    const handler = boxPath(track, "mdia", "hdlr")?.data;
    if (!handler || handler.byteLength < 12 || fourcc(handler, 8) !== "soun")
      continue;
    const header = childBox(track, "tkhd")?.data;
    if (!header || header.byteLength < 4) return [];
    const current = header.getUint8(3);
    const value = audio === selected ? current | 1 : current & ~1;
    audio++;
    if (value !== current)
      flags.push({
        offset: movie.offset + header.byteOffset - movie.data.byteOffset + 3,
        value,
      });
  }
  return audio > selected ? flags : [];
}

/** Whether an MP4 or MOV keeps its samples in fragments, which its header does not list. */
export async function isFragmented(path: string) {
  const movie = await readMovie(path);
  return !!movie && !!childBox(movie, "mvex");
}

/**
 * Reads sorted keyframe presentation timestamps (in seconds) from an ISO BMFF (MP4/MOV) movie
 * header without allocating per-frame records. Returns an `AllIntraCadence` summary when the
 * video track omits `stss`, or `null` for non-MP4 files, fragmented files, or complex edit lists.
 */
export async function readMp4Keyframes(
  path: string,
): Promise<readonly number[] | AllIntraCadence | null> {
  const moov = await readMovie(path);
  if (!moov) return null;
  if (childBox(moov, "mvex")) return null;

  const videoTrack = readBoxes(moov.data).find((box) => {
    if (box.type !== "trak") return false;
    const hdlr = boxPath(box, "mdia", "hdlr");
    return (
      hdlr !== undefined &&
      hdlr.data.byteLength >= 12 &&
      fourcc(hdlr.data, 8) === "vide"
    );
  });
  if (!videoTrack) return null;

  const mdhd = boxPath(videoTrack, "mdia", "mdhd");
  if (!mdhd || mdhd.data.byteLength < 16) return null;
  const mdhdVersion = mdhd.data.getUint8(0);
  if (mdhdVersion === 1 && mdhd.data.byteLength < 24) return null;
  const timescale =
    mdhdVersion === 1 ? mdhd.data.getUint32(20) : mdhd.data.getUint32(12);
  if (!timescale) return null;

  let editShift = 0;
  const elst = boxPath(videoTrack, "edts", "elst");
  if (elst && elst.data.byteLength >= 8) {
    const version = elst.data.getUint8(0);
    const entries = elst.data.getUint32(4);
    if (entries > 1) return null;
    if (entries === 1) {
      if (version === 1) {
        if (elst.data.byteLength < 28) return null;
        const mediaTime = Number(elst.data.getBigInt64(16));
        const rate = elst.data.getInt16(24);
        if (mediaTime < 0 || rate !== 1) return null;
        editShift = mediaTime;
      } else {
        if (elst.data.byteLength < 20) return null;
        const mediaTime = elst.data.getInt32(12);
        const rate = elst.data.getInt16(16);
        if (mediaTime < 0 || rate !== 1) return null;
        editShift = mediaTime;
      }
    }
  }

  const stbl = boxPath(videoTrack, "mdia", "minf", "stbl");
  const stts = childBox(stbl, "stts");
  if (!stts || stts.data.byteLength < 8) return null;
  const sttsCount = stts.data.getUint32(4);
  if (!sttsCount || stts.data.byteLength < 8 + sttsCount * 8) return null;

  let totalSamples = 0;
  let maxSttsDelta = 0;
  let lastSttsDelta = 0;
  let totalSttsDuration = 0;
  for (let i = 0; i < sttsCount; i++) {
    const count = stts.data.getUint32(8 + i * 8);
    const delta = stts.data.getUint32(12 + i * 8);
    if (!count) continue;
    if (delta >= 0x80000000) return null;
    totalSamples += count;
    if (delta > maxSttsDelta) maxSttsDelta = delta;
    lastSttsDelta = delta;
    totalSttsDuration += count * delta;
  }
  if (!totalSamples) return null;

  const stss = childBox(stbl, "stss");
  if (!stss) {
    const ctts = childBox(stbl, "ctts");
    const cttsCount =
      ctts && ctts.data.byteLength >= 8 ? ctts.data.getUint32(4) : 0;
    if (cttsCount > 0) return null;
    const firstKey = -editShift / timescale;
    const lastKey = (totalSttsDuration - lastSttsDelta - editShift) / timescale;
    return {
      kind: "all-intra",
      firstKey,
      lastKey,
      maxDelta: maxSttsDelta / timescale,
    };
  }
  if (stss.data.byteLength < 8) return null;
  const syncCount = stss.data.getUint32(4);
  if (!syncCount || stss.data.byteLength < 8 + syncCount * 4) return null;

  const syncIndices = new Uint32Array(syncCount);
  let sorted = true;
  for (let i = 0; i < syncCount; i++) {
    const sampleNumber = stss.data.getUint32(8 + i * 4);
    if (sampleNumber < 1 || sampleNumber > totalSamples) return null;
    const index = sampleNumber - 1;
    syncIndices[i] = index;
    if (i > 0 && index < syncIndices[i - 1]!) sorted = false;
  }
  if (!sorted) syncIndices.sort();

  const ctts = childBox(stbl, "ctts");
  const cttsVersion =
    ctts && ctts.data.byteLength >= 8 ? ctts.data.getUint8(0) : 0;
  const cttsCount =
    ctts && ctts.data.byteLength >= 8 ? ctts.data.getUint32(4) : 0;
  const hasCtts =
    ctts !== undefined &&
    cttsCount > 0 &&
    ctts.data.byteLength >= 8 + cttsCount * 8;

  // Walk stts and optional ctts once in forward order across the sync sample indices.
  let sttsEntry = 0;
  let sttsSample = 0;
  let sttsDts = 0;
  let cttsEntry = 0;
  let cttsSample = 0;

  const keyframes: number[] = [];
  for (let i = 0; i < syncCount; i++) {
    const target = syncIndices[i]!;
    while (sttsEntry < sttsCount) {
      const count = stts.data.getUint32(8 + sttsEntry * 8);
      const delta = stts.data.getUint32(12 + sttsEntry * 8);
      if (target < sttsSample + count) {
        const dts = sttsDts + (target - sttsSample) * delta;
        let cto = 0;
        if (hasCtts) {
          while (cttsEntry < cttsCount) {
            const cCount = ctts.data.getUint32(8 + cttsEntry * 8);
            if (target < cttsSample + cCount) {
              cto =
                cttsVersion === 1
                  ? ctts.data.getInt32(12 + cttsEntry * 8)
                  : ctts.data.getUint32(12 + cttsEntry * 8);
              break;
            }
            cttsSample += cCount;
            cttsEntry++;
          }
        }
        keyframes.push((dts + cto - editShift) / timescale);
        break;
      }
      sttsDts += count * delta;
      sttsSample += count;
      sttsEntry++;
    }
  }
  if (!keyframes.length) return null;
  keyframes.sort((a, b) => a - b);
  if (keyframes[0]! > 1) return null;
  return keyframes;
}

/** Fast scaling filter for small filmstrip tiles. */
export function filmstripScaleFilter(video: {
  width: number;
  height: number;
  pixelAspect: number;
}) {
  return `scale=${tileWidth(video)}:${mediaSettings.tileHeight}:flags=fast_bilinear,setsar=1`;
}

export type FilmstripSheetPlan =
  { mode: "keyframes" } | { mode: "noref"; dropExpr?: string };

type DropRange = {
  /** Minimum decode time (seconds, relative to sheet start), or `-Infinity` to drop all non-keys. */
  dtsMin: number;
  ptsMin: number;
  ptsMax: number;
  saved: number;
};

/**
 * Decides whether a filmstrip sheet can decode keyframes alone, or needs reference-frame decoding
 * with an input `noise=drop` bitstream filter that skips unneeded GOP tails and short GOP bodies.
 */
export function planFilmstripSheet(
  keyframes: readonly number[] | AllIntraCadence,
  options: {
    from: number;
    span: number;
    interval: number;
    fps: number;
    count: number;
    duration: number;
  },
): FilmstripSheetPlan {
  const { from, span, interval, fps, count, duration } = options;
  const limit = interval + 1 / fps;
  if ("kind" in keyframes) {
    const firstRel = keyframes.firstKey - from;
    const lastRel = Math.min(span, keyframes.lastKey - from);
    if (
      firstRel <= interval / 2 + 1 / fps &&
      keyframes.maxDelta <= limit &&
      span - lastRel <= limit
    ) {
      return { mode: "keyframes" };
    }
    return { mode: "noref" };
  }

  const inSheet: number[] = [];
  for (const time of keyframes) {
    if (time < from - 1e-6) continue;
    if (time > from + span + 1e-6) break;
    inSheet.push(Math.max(0, time - from));
  }

  if (inSheet.length > 0) {
    let last = 0;
    let maxGap = 0;
    for (const time of inSheet) {
      maxGap = Math.max(maxGap, time - last);
      last = time;
    }
    if (
      inSheet[0]! <= interval / 2 + 1 / fps &&
      Math.max(maxGap, span - last) <= limit
    ) {
      return { mode: "keyframes" };
    }
  }

  // Build GOP boundaries [gStart, gEnd) overlapping [from, from + span), in sheet-relative seconds.
  const boundaries: number[] = [];
  let prevKey: number | undefined;
  let nextAfter: number | undefined;
  for (const time of keyframes) {
    if (time <= from + 1e-6) {
      prevKey = time;
    } else if (time < from + span - 1e-6) {
      if (!boundaries.length) boundaries.push((prevKey ?? from) - from);
      boundaries.push(time - from);
    } else {
      nextAfter = time;
      break;
    }
  }
  if (!boundaries.length) boundaries.push((prevKey ?? from) - from);
  boundaries.push((nextAfter ?? from + span + interval) - from);

  const slots: number[] = [];
  for (let i = 0; i < count; i++) {
    const rel = i * interval;
    if (from + rel < duration - 1e-6) slots.push(rel);
  }

  // Clear B-frame reordering so every reference anchor for the last slot in a GOP arrives first.
  const margin = Math.max(0.15, 6 / fps);
  const rawRanges: DropRange[] = [];

  for (let i = 0; i < boundaries.length - 1; i++) {
    const gStart = boundaries[i]!;
    const gEnd = boundaries[i + 1]!;
    if (gEnd <= 0 || gStart >= span) continue;

    let lastSlot = -Infinity;
    for (const slot of slots) {
      if (slot >= gStart - 1e-6 && slot < gEnd - 1e-6) lastSlot = slot;
    }

    const ptsMin = gStart + 0.001;
    const ptsMax = gEnd - 0.001;
    if (ptsMax <= ptsMin + 0.05) continue;

    if (lastSlot === -Infinity || lastSlot - gStart <= 1 / fps) {
      // No inter-frame is needed in this GOP: either it has no slot, or its keyframe sits on the slot.
      const saved = Math.min(span, gEnd) - Math.max(0, gStart);
      if (saved > 0.05) {
        rawRanges.push({ dtsMin: -Infinity, ptsMin, ptsMax, saved });
      }
      continue;
    }

    const cut = lastSlot + margin;
    if (cut < gEnd - 0.05) {
      const saved = Math.min(span, gEnd) - Math.max(0, cut);
      if (saved > 0.05) {
        rawRanges.push({ dtsMin: cut, ptsMin, ptsMax, saved });
      }
    }
  }

  // Merge adjacent full-GOP non-keyframe drop ranges; `not(key)` preserves keyframes at boundaries.
  const ranges: DropRange[] = [];
  for (const range of rawRanges) {
    const prev = ranges.at(-1);
    if (
      prev &&
      prev.dtsMin === -Infinity &&
      range.dtsMin === -Infinity &&
      range.ptsMin <= prev.ptsMax + 0.01
    ) {
      prev.ptsMax = range.ptsMax;
      prev.saved += range.saved;
    } else {
      ranges.push({ ...range });
    }
  }

  const totalSaved = ranges.reduce((sum, range) => sum + range.saved, 0);
  if (totalSaved < MIN_DROP_SECONDS) return { mode: "noref" };

  const selected =
    ranges.length <= MAX_DROP_TERMS
      ? ranges
      : [...ranges]
          .sort((a, b) => b.saved - a.saved)
          .slice(0, MAX_DROP_TERMS)
          .sort((a, b) => a.ptsMin - b.ptsMin);

  const terms = selected.map(({ dtsMin, ptsMin, ptsMax }) => {
    const ptsWindow = `gt(pts*tb\\,${ptsMin.toFixed(4)})*lt(pts*tb\\,${ptsMax.toFixed(4)})`;
    return dtsMin === -Infinity
      ? ptsWindow
      : `gt(if(isnan(dts)\\,pts\\,dts)*tb\\,${dtsMin.toFixed(4)})*${ptsWindow}`;
  });

  return { mode: "noref", dropExpr: `not(key)*(${terms.join("+")})` };
}

/** Parses sorted packet PTS values (in seconds) from `ffmpeg -f framecrc` stdout. */
export function parseFramecrcKeyframes(output: string): number[] {
  let tb = 0;
  const times: number[] = [];
  for (const line of output.split("\n")) {
    if (line.startsWith("#tb 0:")) {
      const match = /#tb 0:\s*(\d+)\/(\d+)/.exec(line);
      if (match) tb = Number(match[1]) / Number(match[2]);
      continue;
    }
    if (!tb || line.startsWith("#") || !line.trim()) continue;
    const parts = line.split(",");
    if (parts.length < 3) continue;
    const pts = Number(parts[2]!.trim());
    if (Number.isFinite(pts)) times.push(pts * tb);
  }
  times.sort((a, b) => a - b);
  return times;
}
