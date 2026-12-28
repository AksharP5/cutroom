import { createHash } from "node:crypto";
import { basename, isAbsolute, relative } from "node:path";
import { normalizeRateSpec } from "@hyperframes/core";
import { timeAtSourceTime } from "@hyperframes/core/speed-ramp";
import { runFfmpeg, VideoSourceExtractionError } from "@hyperframes/engine";
import type { VideoElement } from "@hyperframes/engine";
import { nativeTimestamp, sourcePictures } from "../media/pictureIndex.ts";
import { localMediaInputOptions } from "../media/input.ts";
import {
  attrMicros,
  decodeLocal,
  firstFrame,
  resolvePiece,
  secondsOf,
} from "../../shared/timeline/piece.ts";
import type { PlacedMedia } from "../../shared/timeline/piece.ts";
import { placedMedia } from "../../shared/timeline/placedMedia.ts";
import { frameCacheSource } from "./frameCache.ts";
import { projectPath } from "../projects/path.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import {
  ordinalDecode,
  picturePiece,
  picturesAt,
  RETRY_KEYFRAMES,
} from "./pictureSelection.ts";

// A render worker handles one document. Runtime-authored picture timing keeps
// using the producer's discovered values when it differs from compilation.
let authoredPictures = new Map<string, PlacedMedia>();

export function bindPicturePlacement(
  before: readonly VideoElement[],
  after: readonly VideoElement[],
  html: string,
  subCompositions: ReadonlyMap<string, string>,
) {
  if (!after.length) {
    authoredPictures.clear();
    return;
  }
  const initial = new Map(before.map((video) => [video.id, video]));
  const { placed } = placedMedia(html, subCompositions);
  authoredPictures = new Map(
    after.flatMap((video) => {
      const prior = initial.get(video.id);
      const piece = placed.get(`video:${video.id}`);
      return prior &&
        piece?.kind === "media" &&
        prior.start === video.start &&
        prior.end === video.end &&
        prior.mediaStart === video.mediaStart &&
        prior.loop === video.loop &&
        prior.playbackRate === video.playbackRate &&
        prior.src === video.src
        ? [[video.id, piece] as const]
        : [];
    }),
  );
}

export async function capturePictures(
  video: VideoElement,
  path: string,
  projectDir: string | undefined,
  fps: Fps,
  timelineEnd: number | undefined,
  /** The composition frames drawn, in order; every frame when undefined. */
  frames: readonly { start: number; end: number }[] | undefined,
  signal: AbortSignal | undefined,
) {
  // Streams read remotely by a distributed renderer still use its range decoder.
  if (/^https?:\/\//i.test(path)) return null;
  // A marked render can decode a compiled copy. Only share its index when
  // the project still owns the unchanged original that it copied.
  const original = projectDir && frameCacheSource(path, projectDir);
  const local = projectDir && original ? relative(projectDir, original) : "";
  const reusable =
    projectDir && local && !isAbsolute(local) && !/^\.\.(?:[\\/]|$)/.test(local)
      ? await projectPath({ path: projectDir }, local).catch(() => undefined)
      : undefined;
  const indexed = await sourcePictures(reusable ?? path, {
    signal,
    projectDir: reusable ? projectDir : undefined,
  });
  const source = indexed && { ...indexed, path };
  if (!source || (!source.end && (video.loop || !Number.isFinite(video.end))))
    return null;
  const playbackRate = normalizeRateSpec(video.playbackRate);
  const sourceEnd = source.end ? secondsOf(source.end.time) : 0;
  const naturalEnd =
    video.start +
    timeAtSourceTime(playbackRate, Math.max(0, sourceEnd - video.mediaStart));
  const end = Math.min(
    Number.isFinite(video.end) ? video.end : naturalEnd,
    timelineEnd ?? Infinity,
  );
  const authored = authoredPictures.get(video.id);
  const piece = authored
    ? resolvePiece(authored, fps, source.end?.time)
    : picturePiece({ ...video, end, playbackRate }, fps, source);
  if (video.loop && !piece.loop?.length) return null;
  const sceneEnd =
    timelineEnd !== undefined && Number.isFinite(timelineEnd)
      ? Number(firstFrame(decodeLocal(attrMicros(timelineEnd), fps), fps))
      : Infinity;
  const shown = {
    start: Math.max(0, Number(piece.frames.start)),
    end: Math.min(Number(piece.frames.end), sceneEnd),
  };
  // The clip's frames that are drawn: within its own span and the frames captured.
  const runs = (frames ?? [shown]).flatMap(({ start, end }) => {
    const from = Math.max(start, shown.start);
    const to = Math.min(end, shown.end);
    return to > from ? [{ start: from, end: to }] : [];
  });
  const first = runs[0]?.start ?? shown.start;
  const selected = runs.flatMap((run, index) => [
    ...Array<null>(run.start - (runs[index - 1]?.end ?? first)).fill(null),
    ...picturesAt(piece, source, fps, run.start, run.end),
  ]);
  const ordinals = [
    ...new Set(
      selected.flatMap((ordinal) => (ordinal === null ? [] : [ordinal])),
    ),
  ].sort((a, b) => a - b);
  const index = new Map(ordinals.map((ordinal, i) => [ordinal, i]));
  const slots = selected.map((ordinal) =>
    ordinal === null ? null : index.get(ordinal)!,
  );
  // Six pictures spread through those extracted, in seconds from the source's first picture.
  const at = (ordinal: number) => secondsOf(nativeTimestamp(source, ordinal));
  const sampled = Math.min(6, ordinals.length);
  const samples = Array.from(
    { length: sampled },
    (_, i) =>
      at(ordinals[Math.floor(((i + 0.5) * ordinals.length) / sampled)]!) -
      at(0),
  );
  return {
    source,
    ordinals,
    samples,
    lookup: { first, fps, slots },
    // A local retake can have the same size, date and frame numbers. Downloads are keyed by content.
    cacheKey:
      "ordinals-v1-" +
      createHash("sha256")
        .update(reusable ? source.sourceKey : "")
        .update(ordinals.join(","))
        .digest("hex"),
  };
}

type CapturePictures = NonNullable<Awaited<ReturnType<typeof capturePictures>>>;

/** Decode each wanted source picture once, including across any number of loop wraps. */
export async function extractPictures(input: {
  plan: CapturePictures;
  decodeArgs: string[];
  filters: string[];
  encodeArgs: string[];
  signal?: AbortSignal;
  timeout: number;
  done: (count: number) => void;
}) {
  const { plan, signal } = input;
  const { source, ordinals } = plan;
  // Bounds the filter argument within the OS command-line limit even for sparse ordinals.
  const batchSize = process.platform === "win32" ? 250 : 1200;
  for (let first = 0; first < ordinals.length; first += batchSize) {
    const batch = ordinals.slice(first, first + batchSize);
    for (const back of [0, RETRY_KEYFRAMES]) {
      signal?.throwIfAborted();
      const decode = ordinalDecode(source, batch, 0, back);
      const result = await runFfmpeg(
        [
          "-loglevel",
          "info",
          "-nostdin",
          "-copyts",
          ...input.decodeArgs,
          ...localMediaInputOptions,
          ...decode.args,
          "-i",
          source.path,
          "-map",
          `0:${source.stream}`,
          "-vf",
          [...decode.filters, ...input.filters].join(","),
          "-fps_mode",
          "passthrough",
          "-start_number",
          String(first + 1),
          "-frames:v",
          String(batch.length),
          ...input.encodeArgs,
        ],
        { signal, timeout: input.timeout, onStderr: decode.read },
      );
      signal?.throwIfAborted();
      const missed = decode.unverified();
      const matches = missed === undefined;
      const diskFull = /no space left on device|disk quota exceeded/i.test(
        result.stderr,
      );
      const missedSeek =
        decode.args.length > 0 &&
        !matches &&
        result.terminationReason === "exit" &&
        /nothing was written|output file is empty/i.test(result.stderr);
      if (!result.success && !missedSeek) {
        throw new VideoSourceExtractionError(
          diskFull ? "disk_full" : "ffmpeg_failed",
          false,
          diskFull
            ? "The disk filled up while video frames were extracted"
            : "Video source could not be decoded",
          `${basename(source.path)}, picture ${batch[0]}: ${result.stderr.slice(-500)}`,
        );
      }
      if (matches) {
        input.done(batch.length);
        break;
      }
      if (back)
        throw new VideoSourceExtractionError(
          "ffmpeg_failed",
          false,
          "The decoded pictures did not match the source timestamps",
          `Could not verify picture ${missed} in ${basename(source.path)} after decoding again from ${RETRY_KEYFRAMES} keyframes earlier.`,
        );
      console.warn(
        `Picture ${missed} of ${basename(source.path)} did not verify after its seek, so it decodes again from ${RETRY_KEYFRAMES} keyframes earlier.`,
      );
    }
  }
}
