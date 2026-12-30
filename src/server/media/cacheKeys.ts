import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { fileFingerprint, mediaKind } from "../../shared/media.ts";
import { proxySamplesFile } from "./pieces.ts";
import type { MediaKind } from "./protocol.ts";

/** Where each kind's entries live in a project, a folder per key. */
export function mediaCacheFolder(kind: MediaKind) {
  if (kind === "probe") return ".cutroom/cache/probes";
  // Browsing a folder can make a probe and thumbnail per video. Neither uses the proxy budget.
  if (kind === "thumbnail") return ".cutroom/cache/thumbnails";
  return ".cutroom/cache";
}

export const mediaArtifacts = {
  probe: "probe.json",
  peaks: "peaks.bin",
  filmstrip: "filmstrip.json",
  frame: "frame.jpg",
  thumbnail: "frame.jpg",
  scrub: "scrub.mp4",
  proxy: "proxy.mp4",
  pieces: "pieces.json",
  ramp: "ramp.wav",
  pcm: "audio.pcm",
  // M4A or WAV, as the probe's `soundCopy` says.
  sound: "sound",
  copy: "copy.mp4",
} satisfies Record<MediaKind, string>;

/** Each kind's recipe; a new one keys new cache entries. */
const recipe = {
  probe: "media-v17",
  peaks: "media-v7",
  filmstrip: "media-v8",
  frame: "media-v7",
  thumbnail: "media-v2",
  scrub: "media-v7",
  proxy: "media-v9",
  pieces: "media-v12",
  ramp: "ramp-run-v6",
  pcm: "pcm-v3",
  sound: "sound-v2",
  copy: "copy-v1",
} satisfies Record<MediaKind, string>;

/** Use the matte's exact take for media. Documents keep their saved editor versions. */
export async function editorFile(path: string, absolute: string) {
  if (mediaKind(path)) {
    const info = await stat(absolute, { bigint: true });
    return { info, version: pictureRevision(path, info) };
  }
  const info = await stat(absolute);
  return { info, version: fileFingerprint(path, info) };
}

/** A file's media identity: its real path and every time it changed, so a rewrite misses. */
export function mediaFingerprint(path: string, info: BigIntStats) {
  return `${fileFingerprint(path, { size: Number(info.size), mtimeMs: Number(info.mtimeNs) / 1e6 })}\0${info.mtimeNs}\0${info.ctimeNs}\0${info.ino}\0${info.dev}`;
}

/** `variant` tells apart the entries one file has of a kind: a frame number or a ramp run. */
export function mediaCacheKey(
  kind: MediaKind,
  identity: string,
  variant: string | number = "",
) {
  return createHash("sha256")
    .update(`${recipe[kind]}\0${kind}\0${identity}\0${variant}`)
    .digest("hex");
}

export const pictureIndexArtifact = "picture-index.json";

export function pictureRevision(path: string, info: BigIntStats) {
  return [path, info.size, info.mtimeNs, info.ctimeNs, info.dev, info.ino].join(
    "\0",
  );
}

export async function readPictureRevision(path: string) {
  const original = await realpath(path);
  const info = await stat(original, { bigint: true });
  return { original, revision: pictureRevision(original, info) };
}

export function pictureIndexKey(revision: string) {
  return createHash("sha256")
    .update(`picture-index-v2\0${revision}`)
    .digest("hex");
}

/** Finished playback and timeline entries a byte-identical copy can keep, by recipe and clock. */
export const playbackCaches = [
  ["probe"],
  ["pieces"],
  ["proxy"],
  ["picture-index"],
  ["thumbnail"],
  ["filmstrip"],
  ["peaks"],
  ["peaks", "media-time"],
  ["peaks", "recording-clock"],
] as const satisfies [MediaKind | "picture-index", string?][];

/**
 * Where the file at `path` keeps its `cache` entry: `folder/key`, relative to the project, and
 * the files that make it complete. Each of those files is written whole and renamed into place.
 */
export function playbackCacheEntry(
  [cache, variant]: (typeof playbackCaches)[number],
  path: string,
  info: BigIntStats,
) {
  if (cache === "picture-index")
    return {
      folder: ".cutroom/cache",
      key: pictureIndexKey(pictureRevision(path, info)),
      files: [pictureIndexArtifact],
    };
  return {
    folder: mediaCacheFolder(cache),
    key: mediaCacheKey(cache, mediaFingerprint(path, info), variant),
    files:
      cache === "pieces"
        ? [mediaArtifacts.pieces, proxySamplesFile]
        : [mediaArtifacts[cache]],
  };
}
