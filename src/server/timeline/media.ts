import { stat } from "node:fs/promises";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { decodableAudioStream } from "@hyperframes/parsers/media-streams";
import { lacksPictureTimes, MEDIA_REFUSALS } from "@hyperframes/studio-server";
import { browsersCannotDecode } from "@hyperframes/studio-server/media-codec-map";
import { z } from "zod";
import { FootageColourSchema } from "../../shared/pipeline";
import type { FootageColour } from "../../shared/pipeline";
import type { Project } from "../../shared/project";
import {
  FOOTAGE_PIXEL_LIMIT,
  importedName,
  isWebAddress,
  localMediaPath,
  makesProxy,
  mediaKind,
} from "../../shared/media";
import { pictureRevision } from "../media/cacheKeys";
import type { MediaFileDetails } from "../../shared/media";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip } from "../../shared/timeline/schema";
import { variableDefaultValue } from "../../shared/variables";
import type {
  CompositionVariable,
  VariableValues,
} from "../../shared/variables";
import { projectPath, unavailableProjectFile } from "../projects/path";
import { elementBounds } from "../../shared/timeline/clipTiming";
import { compositionScope, mediaSources } from "./composition";
import { footageHeader } from "../media/header";

const ProbeSchema = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string().optional(),
        codec_name: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        avg_frame_rate: z.string().optional(),
        r_frame_rate: z.string().optional(),
        disposition: z
          .object({ attached_pic: z.number().optional() })
          .optional(),
        pix_fmt: z.string().optional(),
        color_primaries: z.string().optional(),
        color_space: z.string().optional(),
        color_range: z.string().optional(),
        color_transfer: z.string().optional(),
        tags: z.object({ alpha_mode: z.string().optional() }).optional(),
        side_data_list: z
          .array(z.object({ rotation: z.number().optional() }))
          .optional(),
      }),
    )
    .default([]),
  format: z
    .object({
      format_name: z.string().optional(),
      duration: z.coerce.number().optional(),
    })
    .default({}),
});
interface Probe {
  /** Length in seconds, or null when the file reports none. */
  seconds: number | null;
  audioStream: number | null;
  audioCount: number;
  rate?: number;
  /** The first moving picture stream as it plays, turned as a phone's rotation flag says. */
  picture: { width: number; height: number; fps: number | null } | null;
  footageRefusal?: string;
  colour?: FootageColour;
}

/**
 * Probes by path, for one version of the file (size, times and inode), so each version is probed
 * once and callers asking at the same time share one ffprobe. Files ffprobe cannot read are kept
 * as null. A probe that times out or fails is dropped and asked again; nothing is kept while
 * ffprobe is missing, so those files are measured once it is available. An entry is a few hundred
 * bytes, so the cache holds every file of a large project.
 */
const probes = new Map<
  string,
  { version: string; result: Promise<Probe | null> }
>();
const PROBE_CACHE_SIZE = 4096;

async function probe(path: string): Promise<Probe | null> {
  const header = await footageHeader(path);
  if (header === null) return null;
  const { streams, format } = ProbeSchema.parse(JSON.parse(header));
  const seconds = format.duration;
  // A song's cover art is a video stream too, and never plays.
  const picture = streams.find(
    (stream) =>
      stream.codec_type === "video" && !stream.disposition?.attached_pic,
  );
  const alpha =
    /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(picture?.pix_fmt ?? "") ||
    picture?.tags?.alpha_mode === "1";
  const hdr =
    picture?.color_transfer === "smpte2084" ||
    picture?.color_transfer === "arib-std-b67";
  let footageRefusal: string | undefined;
  if (alpha) footageRefusal = "its source has alpha";
  else if (hdr) footageRefusal = "its source is HDR";
  else if (
    picture?.width &&
    picture.height &&
    picture.width * picture.height > FOOTAGE_PIXEL_LIMIT &&
    !makesProxy({
      browserPlays: !browsersCannotDecode(
        picture.codec_name ?? "unknown",
        picture.pix_fmt,
        format.format_name,
      ),
      alpha,
      hdr,
    })
  )
    footageRefusal = `its source is ${picture.width} × ${picture.height}, above the pipeline's 1080p limit`;

  const primaries = FootageColourSchema.shape.primaries.safeParse(
    picture?.color_primaries,
  );
  const transfer = FootageColourSchema.shape.transfer.safeParse(
    picture?.color_transfer,
  );
  const matrix = FootageColourSchema.shape.matrix.safeParse(
    picture?.color_space,
  );
  const range = picture?.color_range;
  const turn = picture?.side_data_list?.find(
    ({ rotation }) => rotation !== undefined,
  )?.rotation;
  const sideways = Math.abs(turn ?? 0) % 180 === 90;
  const [num, den] = (picture?.avg_frame_rate ?? "").split("/").map(Number);
  // Versions count source frames, so keep the stream's exact rate.
  const rate = [picture?.avg_frame_rate, picture?.r_frame_rate]
    .map((value) => {
      const [num, den] = value?.split("/").map(Number) ?? [];
      return (num ?? 0) / (den ?? 0);
    })
    .find((value) => Number.isFinite(value) && value > 0);
  return {
    rate,
    picture:
      picture?.width && picture.height
        ? {
            width: sideways ? picture.height : picture.width,
            height: sideways ? picture.width : picture.height,
            fps: num && den ? Math.round((num / den) * 1000) / 1000 : null,
          }
        : null,
    colour: picture && {
      primaries: primaries.data,
      transfer: transfer.data,
      matrix: matrix.data,
      fullRange: range === "pc" ? true : range === "tv" ? false : undefined,
    },
    seconds:
      seconds !== undefined && Number.isFinite(seconds) && seconds > 0
        ? seconds
        : null,
    audioStream: decodableAudioStream(streams),
    audioCount: streams.filter((stream) => stream.codec_type === "audio")
      .length,
    footageRefusal,
  };
}

/**
 * Why a file outside the project cannot be used as media; undefined when it can, or when ffprobe
 * is missing or stalls and cannot say.
 */
export async function mediaRefusal(path: string) {
  const kind = mediaKind(importedName(path))?.kind;
  const ffprobe = findFfBinary("ffprobe", { configuredMustExist: true });
  if (kind === "image" || !ffprobe) return;
  const result = await probe(path).catch((error: unknown) => {
    console.warn("Could not probe media:", error);
  });
  if (result === null) return MEDIA_REFUSALS.damaged;
  if (kind === "video" && result && !result.picture)
    return MEDIA_REFUSALS.noPicture;
  if (kind === "audio" && result?.audioStream === null)
    return MEDIA_REFUSALS.noSound;
  if (kind === "video" && lacksPictureTimes(path))
    return MEDIA_REFUSALS.noTimes;
}

/** A project file's cached probe and its size in bytes; null when it is missing or not a file. */
async function probeFile(
  project: Project,
  relative: string,
  ffprobe: string | undefined,
) {
  const path = await projectPath(project, relative).catch(() => null);
  if (path === null) return null;
  const info = await stat(path, { bigint: true }).catch(() => null);
  if (!info?.isFile()) return null;
  const version = pictureRevision(path, info);
  let cached = probes.get(path);
  if (cached?.version !== version) {
    if (!ffprobe)
      return { bytes: Number(info.size), result: Promise.resolve(null) };
    const entry = { version, result: probe(path) };
    entry.result.catch(() => {
      if (probes.get(path) === entry) probes.delete(path);
    });
    cached = entry;
    probes.delete(path);
    probes.set(path, entry);
    if (probes.size > PROBE_CACHE_SIZE)
      probes.delete(probes.keys().next().value!);
  }
  return { bytes: Number(info.size), result: cached.result };
}

/** Length, size, picture and sound of a project media file; null when it is missing. */
export async function mediaFileDetails(
  project: Project,
  path: string,
): Promise<MediaFileDetails | null> {
  const ffprobe = findFfBinary("ffprobe", { configuredMustExist: true });
  const probed = await probeFile(project, path, ffprobe);
  if (!probed) return null;
  const { bytes } = probed;
  // A file ffprobe stalls on or cannot read still has its size.
  const result = await probed.result.catch((error: unknown) => {
    console.warn("Could not probe media:", error);
    return null;
  });
  const details = {
    bytes,
    ...(result?.picture && {
      width: result.picture.width,
      height: result.picture.height,
    }),
  };
  if (!result || mediaKind(path)?.kind === "image") return details;
  const { seconds, picture, audioCount: count, audioStream } = result;
  const audio = audioStream !== null;
  return {
    ...details,
    ...(seconds && { duration: seconds }),
    ...(picture?.fps && { fps: picture.fps }),
    audio,
    ...((count > 1 || (count === 1 && !audio)) && {
      audioTracks: {
        count,
        selected: audio ? audioStream + 1 : null,
      },
    }),
  };
}

export interface MediaFacts {
  /** Source lengths in seconds, by `src`. */
  lengths: Map<string, number>;
  /** Every `src` that was read and holds no usable audio stream. */
  silent: Set<string>;
  /** Members of silent that do have audio tracks, all with unknown codecs. */
  unreadableAudio: Set<string>;
  rates: Map<string, number>;
  /** Picture sizes in pixels, by `src`. */
  sizes: Map<string, { width: number; height: number }>;
  files: Set<string>;
  footageRefusals: Map<string, string>;
  footageColours: Map<string, FootageColour>;
}

/** What ffprobe reports for the given `src` values; files that are missing or unreadable are left out. */
export async function mediaFacts(
  project: Project,
  composition: string,
  sources: Iterable<string>,
): Promise<MediaFacts> {
  const ffprobe = findFfBinary("ffprobe", { configuredMustExist: true });
  const facts: MediaFacts = {
    lengths: new Map(),
    silent: new Set(),
    unreadableAudio: new Set(),
    rates: new Map(),
    sizes: new Map(),
    files: new Set(),
    footageRefusals: new Map(),
    footageColours: new Map(),
  };
  await Promise.all(
    [...new Set(sources)].map(async (src) => {
      const relative = localMediaPath(composition, src);
      if (relative === null) return;
      const probed = await probeFile(project, relative, ffprobe);
      if (probed) facts.files.add(src);
      // The timeline still opens; this file's length and sound stay unknown until a later read.
      const result = await probed?.result.catch((error: unknown) => {
        console.warn("Could not probe media:", error);
        return null;
      });
      if (!result) return;
      if (result.seconds) facts.lengths.set(src, result.seconds);
      if (result.rate) facts.rates.set(src, result.rate);
      if (result.picture)
        facts.sizes.set(src, {
          width: result.picture.width,
          height: result.picture.height,
        });
      if (result.audioStream === null) {
        facts.silent.add(src);
        if (result.audioCount) facts.unreadableAudio.add(src);
      }
      if (result.colour) facts.footageColours.set(src, result.colour);
      if (result.footageRefusal)
        facts.footageRefusals.set(src, result.footageRefusal);
    }),
  );
  return facts;
}

/** The same source discovery and probe mapping used to build the timeline. */
export function compositionMediaFacts(
  project: Project,
  composition: string,
  html: string,
) {
  return mediaFacts(
    project,
    composition,
    mediaSources(html, compositionScope(composition), { versions: true }),
  );
}

/** Named local sources that would otherwise reach the renderer without a file. */
export async function missingMediaPaths(
  project: Project,
  composition: string,
  sources: Iterable<string>,
) {
  const files = new Map<string, Promise<boolean>>();
  const exists = (path: string) => {
    const cached = files.get(path);
    if (cached) return cached;
    const checking = projectPath(project, path)
      .then(async (absolute) => (await stat(absolute)).isFile())
      .catch((error: unknown) => {
        if (unavailableProjectFile(error)) return false;
        throw error;
      });
    files.set(path, checking);
    return checking;
  };
  const missing = await Promise.all(
    [...new Set(sources)].map(async (src) => {
      const path = localMediaPath(composition, src);
      if (
        !path ||
        path === "." ||
        path.startsWith("../") ||
        path.includes("\0")
      )
        return null;
      if (await exists(path)) return null;
      // Like the preview, a bare scene URL may name a file at the project root.
      if (
        composition.includes("/") &&
        !src.startsWith("../") &&
        !src.startsWith("/")
      ) {
        const root = localMediaPath("index.html", src);
        if (root && root !== path && (await exists(root))) return null;
      }
      return path;
    }),
  );
  return [...new Set(missing.filter((path) => path !== null))].sort();
}

/**
 * The files of these enabled clips the preview draws nothing for: `missing` from the project, or
 * still on the `web`. A clip bound to an image variable shows its value in `values`, or else its
 * default.
 */
export async function undrawnClipFiles(
  project: Project,
  composition: string,
  clips: readonly Clip[],
  declarations: () => readonly CompositionVariable[],
  values?: VariableValues,
) {
  const images = new Map<string, string>();
  if (clips.some((clip) => clip.variableBindings?.image))
    for (const variable of declarations()) {
      if (variable.type !== "image") continue;
      const value = values?.[variable.id] ?? variableDefaultValue(variable);
      if (typeof value === "string" && value) images.set(variable.id, value);
    }
  const sources = clips.flatMap((clip) => {
    if (!clip.enabled || clip.kind === "composition") return [];
    const image = clip.variableBindings?.image;
    const src = (image ? images.get(image) : undefined) ?? clip.src;
    return src ? [src] : [];
  });
  return {
    missing: await missingMediaPaths(project, composition, sources),
    web: [...new Set(sources.filter(isWebAddress))].sort(),
  };
}

/** The enabled picture clips drawn at `frame`, transition handles included. */
export const picturesAt = (clips: readonly Clip[], frame: number) =>
  clips.filter(
    (clip) =>
      clip.enabled &&
      !isAudioKind(clip.kind) &&
      elementBounds(clip).start <= frame &&
      frame < elementBounds(clip).end,
  );
