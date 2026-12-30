import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { runFfprobe } from "@hyperframes/engine";
import {
  collectSubCompositionSrcs,
  isRemoteOrInlineUrl,
  resolveAuthoredAssetFile,
} from "@hyperframes/parsers/asset-resolution";
import hyperframes from "hyperframes/package.json" with { type: "json" };
import { defaultTreeAdapter, parse, serialize } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { MEDIA_TRASH } from "../../shared/media.ts";
import { projectSourceTypes } from "../../shared/sourcePaths.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import { mediaFingerprint } from "../media/cacheKeys.ts";
import { sourceReferences } from "../projects/edited.ts";
import { projectPath, projectStatePath } from "../projects/path.ts";
import { capturedFrames } from "./holdProRes.ts";
import { APP_STATE_DIR, previewTimingPolicy } from "./previewTimingPolicy.ts";
import { selfContained } from "./selfContained.ts";
import { restoreSourcePart, saveSourcePart } from "./sourcePartCache.ts";

const maxBytes = 10_000_000_000;
const MAX_MOOV_BYTES = 8 * 1024 * 1024;
const PRORES_FOURCCS = new Set([
  "ap4h",
  "ap4x",
  "apch",
  "apcn",
  "apcs",
  "apco",
]);

export type Overlay = {
  html: string;
  sources: Record<string, string>;
  holds?: number[];
  start: number;
  end: number;
  projectDir: string;
  entryFile: string;
  fps: Fps;
};

type TrackedFile = {
  path: string;
  absolute: string;
  version: string;
};

/** Files Cutroom and HyperFrames write in a project, which no scene draws from. */
const appFiles = new Set([
  APP_STATE_DIR,
  MEDIA_TRASH,
  ".git",
  ".hyperframes",
  ".thumbnails",
  "cutroom.json",
  "node_modules",
  // Where Cutroom saves exports, the last one included.
  "renders",
]);

/** Shared per-export lookup context so static project assets are resolved and statted once. */
export type OverlayCacheBatch = {
  projectDir: string;
  dir: Promise<string>;
  resolvedPaths: Map<string, Promise<string>>;
  stats: Map<string, Promise<BigIntStats>>;
  texts: Map<string, Promise<string>>;
};

export function createOverlayCacheBatch(projectDir: string): OverlayCacheBatch {
  return {
    projectDir,
    dir: projectStatePath(
      { path: projectDir },
      ".cutroom/cache/overlays",
      true,
    ),
    resolvedPaths: new Map(),
    stats: new Map(),
    texts: new Map(),
  };
}

/** A declarative layer depends on the frames within its host, not the host's placement. */
function localOverlay(input: Overlay) {
  const document = parse(input.html);
  const children = (node: DefaultTreeAdapterTypes.ParentNode) =>
    node.childNodes.filter(defaultTreeAdapter.isElementNode);
  const body = children(children(document)[0]!).find(
    (node) => node.tagName === "body",
  )!;
  const root = children(body)[0]!;
  const host = children(root)[0]!;
  // The other clips were taken out of this page, and each left its line break behind.
  root.childNodes = root.childNodes.filter(
    (node) => !defaultTreeAdapter.isTextNode(node) || node.value.trim(),
  );
  const start = host.attrs.find(({ name }) => name === "data-start")!;
  const origin = Math.round(
    (Number(start.value) * input.fps.num) / input.fps.den,
  );
  start.value = "0";
  root.attrs.find(({ name }) => name === "data-duration")!.value =
    host.attrs.find(({ name }) => name === "data-duration")!.value;
  return {
    ...input,
    html: serialize(document),
    start: input.start - origin,
    end: input.end - origin,
    holds: input.holds?.map((frame) => frame - origin),
  };
}

async function overlayKey(input: Overlay, batch?: OverlayCacheBatch) {
  const { projectDir, entryFile, html, sources } = input;
  const shared = batch?.projectDir === projectDir ? batch : undefined;
  const resolveAssetPath = (path: string) => {
    if (!shared) return projectPath({ path: projectDir }, path);
    let pending = shared.resolvedPaths.get(path);
    if (!pending) {
      pending = projectPath({ path: projectDir }, path);
      shared.resolvedPaths.set(path, pending);
    }
    return pending;
  };
  const statAsset = (absolute: string) => {
    if (!shared) return stat(absolute, { bigint: true });
    let pending = shared.stats.get(absolute);
    if (!pending) {
      pending = stat(absolute, { bigint: true });
      shared.stats.set(absolute, pending);
    }
    return pending;
  };
  const readAssetText = (absolute: string) => {
    if (!shared) return readFile(absolute, "utf8");
    let pending = shared.texts.get(absolute);
    if (!pending) {
      pending = readFile(absolute, "utf8");
      shared.texts.set(absolute, pending);
    }
    return pending;
  };

  const hash = createHash("sha256");
  const tracked: TrackedFile[] = [];
  const fingerprint = async (path: string, absolute: string) => {
    const info = await statAsset(absolute);
    if (!info.isFile()) return;
    const version = mediaFingerprint(absolute, info);
    tracked.push({ path, absolute, version });
    hash.update(JSON.stringify([path, version, sources[absolute]]));
    return true;
  };
  const timing = previewTimingPolicy(projectDir, selfContained);
  const pending = new Map([[entryFile, html]]);
  const seen = new Set([entryFile]);
  for (const [owner, source] of pending) {
    timing.read(join(projectDir, owner), source);
    if (!timing.contract()) break;
    const scenes = new Set(
      /\.html?$/i.test(owner) ? collectSubCompositionSrcs(source) : [],
    );
    for (const url of new Set(sourceReferences(source, owner))) {
      if (isRemoteOrInlineUrl(url)) continue;
      const file = resolveAuthoredAssetFile(
        projectDir,
        scenes.has(url) ? "index.html" : owner,
        url,
      );
      if (!file) continue;
      const path = relative(projectDir, file);
      if (seen.has(path)) continue;
      seen.add(path);
      const absolute = await resolveAssetPath(path);
      if (!(await fingerprint(path, absolute))) continue;
      if (projectSourceTypes.has(extname(path).toLowerCase()))
        pending.set(path, sources[absolute] ?? (await readAssetText(absolute)));
    }
  }
  const contract = timing.contract();
  // Scripts can read the root clock and construct URLs that appear nowhere in the markup.
  if (!contract) {
    const visit = async (dir: string) => {
      const entries = await readdir(join(projectDir, dir), {
        withFileTypes: true,
      });
      for (const entry of entries.sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const path = join(dir, entry.name);
        if (path === entryFile || appFiles.has(path)) continue;
        if (entry.isSymbolicLink())
          throw new Error("Cannot track linked scene assets.");
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile() && !seen.has(path))
          await fingerprint(path, join(projectDir, path));
      }
    };
    await visit("");
  }
  const layer = contract ? localOverlay(input) : input;
  hash.update(
    JSON.stringify([
      hyperframes.version,
      entryFile,
      layer.html,
      layer.start,
      layer.end,
      layer.holds,
      layer.fps,
    ]),
  );
  return { key: hash.digest("hex"), tracked, contract };
}

type AtomRange = { type: string; dataStart: number; end: number };

function parseChildAtoms(
  buf: Buffer,
  start: number,
  end: number,
): AtomRange[] | null {
  const atoms: AtomRange[] = [];
  let offset = start;
  while (offset < end) {
    if (end - offset < 8) return null;
    const rawSize = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    let size: number;
    let headerSize = 8;
    if (rawSize === 1) {
      if (end - offset < 16) return null;
      size = Number(buf.readBigUInt64BE(offset + 8));
      headerSize = 16;
      if (!Number.isSafeInteger(size) || size < 16) return null;
    } else if (rawSize === 0) {
      size = end - offset;
    } else {
      size = rawSize;
      if (size < 8) return null;
    }
    if (offset + size > end) return null;
    atoms.push({ type, dataStart: offset + headerSize, end: offset + size });
    offset += size;
  }
  return atoms;
}

/**
 * Validates a ProRes QuickTime container in-process by verifying top-level atom
 * boundaries, single-track ProRes `stsd`, exact `stsz` frame count, chunk bounds,
 * and ProRes `icpf` headers on the first and last frames. Returns `"fallback"` only
 * for unusual layouts (e.g. compressed `cmov`) so the caller can fall back to ffprobe.
 */
export async function checkProResMovFast(
  path: string,
  expectedFrames: number,
): Promise<boolean | "fallback"> {
  if (expectedFrames <= 0) return false;
  const fh = await open(path, "r").catch(() => null);
  if (!fh) return false;
  try {
    const { size: fileSize } = await fh.stat();
    if (fileSize < 16) return false;
    const header = Buffer.allocUnsafe(16);
    let offset = 0;
    let moov: { dataStart: number; length: number } | undefined;
    while (offset < fileSize) {
      const remaining = fileSize - offset;
      if (remaining < 8) return false;
      const toRead = Math.min(16, remaining);
      const { bytesRead } = await fh.read(header, 0, toRead, offset);
      if (bytesRead < 8) return false;
      const rawSize = header.readUInt32BE(0);
      const type = header.toString("ascii", 4, 8);
      let size: number;
      let headerSize = 8;
      if (rawSize === 1) {
        if (bytesRead < 16) return false;
        size = Number(header.readBigUInt64BE(8));
        headerSize = 16;
        if (!Number.isSafeInteger(size) || size < 16) return false;
      } else if (rawSize === 0) {
        size = remaining;
      } else {
        size = rawSize;
        if (size < 8) return false;
      }
      if (offset + size > fileSize) return false;
      if (type === "moov") {
        moov = { dataStart: offset + headerSize, length: size - headerSize };
      }
      offset += size;
    }
    if (!moov || moov.length <= 0) return false;
    if (moov.length > MAX_MOOV_BYTES) return "fallback";

    const moovBuf = Buffer.allocUnsafe(moov.length);
    const { bytesRead } = await fh.read(
      moovBuf,
      0,
      moov.length,
      moov.dataStart,
    );
    if (bytesRead !== moov.length) return false;

    const moovChildren = parseChildAtoms(moovBuf, 0, moovBuf.length);
    if (!moovChildren) return false;
    if (moovChildren.some((atom) => atom.type === "cmov")) return "fallback";
    const traks = moovChildren.filter((atom) => atom.type === "trak");
    if (traks.length !== 1) return false;

    const findChild = (parent: AtomRange, type: string) =>
      parseChildAtoms(moovBuf, parent.dataStart, parent.end)?.find(
        (atom) => atom.type === type,
      );
    const mdia = findChild(traks[0]!, "mdia");
    const minf = mdia && findChild(mdia, "minf");
    const stbl = minf && findChild(minf, "stbl");
    if (!stbl) return false;
    const stblChildren = parseChildAtoms(moovBuf, stbl.dataStart, stbl.end);
    if (!stblChildren) return false;

    const stsd = stblChildren.find((atom) => atom.type === "stsd");
    const stsz = stblChildren.find((atom) => atom.type === "stsz");
    const stsc = stblChildren.find((atom) => atom.type === "stsc");
    const stco = stblChildren.find((atom) => atom.type === "stco");
    const co64 = stblChildren.find((atom) => atom.type === "co64");
    if (!stsd || !stsz || !stsc || (!stco && !co64)) return "fallback";

    // Validate ProRes 4CC in stsd.
    if (stsd.end - stsd.dataStart < 16) return false;
    const stsdEntries = moovBuf.readUInt32BE(stsd.dataStart + 4);
    if (stsdEntries < 1) return false;
    const fourcc = moovBuf.toString(
      "ascii",
      stsd.dataStart + 12,
      stsd.dataStart + 16,
    );
    if (!PRORES_FOURCCS.has(fourcc)) return false;

    // Validate exact frame count and sample sizes in stsz.
    if (stsz.end - stsz.dataStart < 12) return false;
    const uniformSize = moovBuf.readUInt32BE(stsz.dataStart + 4);
    const sampleCount = moovBuf.readUInt32BE(stsz.dataStart + 8);
    if (sampleCount !== expectedFrames) return false;
    if (uniformSize === 0 && stsz.dataStart + 12 + sampleCount * 4 > stsz.end) {
      return false;
    }
    const sampleSizeAt = (index: number) =>
      uniformSize > 0
        ? uniformSize
        : moovBuf.readUInt32BE(stsz.dataStart + 12 + index * 4);
    if (uniformSize > 0 && uniformSize < 8) return false;
    if (uniformSize === 0) {
      for (let i = 0; i < sampleCount; i++) {
        if (sampleSizeAt(i) < 8) return false;
      }
    }

    // Prepare stco/co64 chunk offset lookup so every chunk's exact sample extent can be validated.
    let chunkCount: number;
    let chunkOffsetAt: (chunkIndex: number) => number | null;
    if (stco) {
      if (stco.end - stco.dataStart < 8) return false;
      chunkCount = moovBuf.readUInt32BE(stco.dataStart + 4);
      if (chunkCount < 1 || stco.dataStart + 8 + chunkCount * 4 > stco.end)
        return false;
      const offsetsStart = stco.dataStart + 8;
      chunkOffsetAt = (chunkIndex) =>
        moovBuf.readUInt32BE(offsetsStart + chunkIndex * 4);
    } else {
      if (co64!.end - co64!.dataStart < 8) return false;
      chunkCount = moovBuf.readUInt32BE(co64!.dataStart + 4);
      if (chunkCount < 1 || co64!.dataStart + 8 + chunkCount * 8 > co64!.end)
        return false;
      const offsetsStart = co64!.dataStart + 8;
      chunkOffsetAt = (chunkIndex) => {
        const raw = moovBuf.readBigUInt64BE(offsetsStart + chunkIndex * 8);
        if (raw > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        return Number(raw);
      };
    }

    // Walk stsc across every chunk in stco/co64, validating each chunk's mapped sample byte
    // extent against fileSize and locating the first and last sample offsets for icpf checks.
    if (stsc.end - stsc.dataStart < 8) return false;
    const stscCount = moovBuf.readUInt32BE(stsc.dataStart + 4);
    if (stscCount < 1 || stsc.dataStart + 8 + stscCount * 12 > stsc.end)
      return false;
    let mappedSamples = 0;
    let firstSampleOffset = -1;
    let lastSampleOffset = -1;
    for (let i = 0; i < stscCount; i++) {
      const entryOffset = stsc.dataStart + 8 + i * 12;
      const firstChunk = moovBuf.readUInt32BE(entryOffset);
      const samplesPerChunk = moovBuf.readUInt32BE(entryOffset + 4);
      if (
        (i === 0 && firstChunk !== 1) ||
        firstChunk < 1 ||
        firstChunk > chunkCount ||
        samplesPerChunk < 1
      )
        return false;
      const nextFirstChunk =
        i + 1 < stscCount
          ? moovBuf.readUInt32BE(entryOffset + 12)
          : chunkCount + 1;
      if (nextFirstChunk <= firstChunk || nextFirstChunk > chunkCount + 1)
        return false;
      for (let chunk = firstChunk; chunk < nextFirstChunk; chunk++) {
        if (mappedSamples + samplesPerChunk > sampleCount) return false;
        let chunkBytes = 0;
        let lastSampleInChunkOffset = 0;
        if (uniformSize > 0) {
          chunkBytes = samplesPerChunk * uniformSize;
          lastSampleInChunkOffset = (samplesPerChunk - 1) * uniformSize;
        } else {
          for (let s = 0; s < samplesPerChunk; s++) {
            const size = sampleSizeAt(mappedSamples + s);
            if (s === samplesPerChunk - 1) lastSampleInChunkOffset = chunkBytes;
            chunkBytes += size;
          }
        }
        const chunkOffset = chunkOffsetAt(chunk - 1);
        if (
          chunkOffset === null ||
          chunkOffset < 0 ||
          chunkBytes < 0 ||
          chunkBytes > fileSize ||
          chunkOffset > fileSize - chunkBytes
        ) {
          return false;
        }
        if (chunk === 1) firstSampleOffset = chunkOffset;
        if (chunk === chunkCount) {
          lastSampleOffset = chunkOffset + lastSampleInChunkOffset;
        }
        mappedSamples += samplesPerChunk;
      }
    }
    if (mappedSamples !== sampleCount) return false;

    const firstSampleSize = sampleSizeAt(0);
    const lastSampleSize = sampleSizeAt(sampleCount - 1);
    if (firstSampleOffset < 0 || lastSampleOffset < 0) return false;

    // Verify ProRes frame header ([4-byte frame size]["icpf"]) on first and last frame.
    const checkFrameHeader = async (pos: number, expectedSize: number) => {
      const probe = Buffer.allocUnsafe(8);
      const res = await fh.read(probe, 0, 8, pos);
      return (
        res.bytesRead === 8 &&
        probe.readUInt32BE(0) === expectedSize &&
        probe.toString("ascii", 4, 8) === "icpf"
      );
    };
    if (!(await checkFrameHeader(firstSampleOffset, firstSampleSize)))
      return false;
    if (
      sampleCount > 1 &&
      !(await checkFrameHeader(lastSampleOffset, lastSampleSize))
    ) {
      return false;
    }
    return true;
  } finally {
    await fh.close();
  }
}

async function validProResMov(
  path: string,
  expectedFrames: number,
  signal: AbortSignal,
) {
  const fast = await checkProResMovFast(path, expectedFrames);
  if (fast !== "fallback") return fast;
  const data = await runFfprobe(
    path,
    [
      "-count_packets",
      "-show_entries",
      "stream=codec_name,nb_read_packets",
      "-of",
      "csv=p=0",
    ],
    signal,
  );
  return data.trim() === `prores,${expectedFrames}`;
}

async function prune(dir: string) {
  const entries = [];
  let bytes = 0;
  for (const name of await readdir(dir)) {
    if (!/^overlay-[a-f0-9]{64}\.mov$/.test(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path);
    if (!info.isFile()) continue;
    bytes += info.size;
    entries.push({ path, size: info.size, used: info.mtimeMs });
  }
  for (const entry of entries.sort((a, b) => a.used - b.used)) {
    if (bytes <= maxBytes) break;
    await unlink(entry.path);
    bytes -= entry.size;
  }
}

export async function overlayCache(
  layer: Overlay,
  signal: AbortSignal,
  batch?: OverlayCacheBatch,
) {
  const dir = await (batch?.projectDir === layer.projectDir
    ? batch.dir
    : projectStatePath(
        { path: layer.projectDir },
        ".cutroom/cache/overlays",
        true,
      ));
  const computed = await overlayKey(layer, batch);
  const cached = join(dir, `overlay-${computed.key}.mov`);
  const fresh = async () => {
    if (signal.aborted) return false;
    if (!computed.contract)
      return computed.key === (await overlayKey(layer)).key;
    for (const file of computed.tracked) {
      const resolved = await projectPath(
        { path: layer.projectDir },
        file.path,
      ).catch(() => null);
      if (resolved !== file.absolute) return false;
      const info = await stat(resolved, { bigint: true }).catch(() => null);
      if (!info?.isFile() || mediaFingerprint(resolved, info) !== file.version)
        return false;
    }
    return true;
  };
  // An overlay with holds stores each held picture once, unless its scene needed the full renderer.
  const valid = async (path: string) =>
    (await validProResMov(path, capturedFrames(layer).length, signal)) ||
    validProResMov(path, layer.end - layer.start, signal);
  return {
    key: computed.key,
    /** Its pages run no script but the pinned GSAP and timelines that only animate the page. */
    contained: computed.contract !== null,
    restore: (output: string) =>
      restoreSourcePart(cached, output, fresh, valid),
    async save(output: string) {
      if ((await stat(output)).size > maxBytes) return;
      await mkdirWithinProjectAsync(layer.projectDir, dir);
      await saveSourcePart(output, cached, fresh, valid);
      await prune(dir);
    },
  };
}
