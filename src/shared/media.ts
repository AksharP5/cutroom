import { decodedUrlPath } from "@hyperframes/parsers/url-path";
import { WAV_CODECS } from "@hyperframes/parsers/media-streams";
import { z } from "zod";
import { fitsOnDisk, MAX_FILENAME_BYTES } from "./filename.ts";
import { ProjectRateSchema } from "./projectFormat.ts";

export const MediaInfoSchema = z.object({
  channels: z.number().int().positive().optional(),
  duration: z.number().positive().optional(),
  /** M4A keeps AAC/MP3 timestamps. WAV needs the source PCM codec to fill gaps with silence. */
  soundCopy: z.union([z.literal("m4a"), z.enum(WAV_CODECS)]).optional(),
  video: z
    .object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      pixelAspect: z.number().positive(),
      fps: z.number().positive(),
      matchFps: ProjectRateSchema.optional(),
      duration: z.number().nonnegative(),
      /** First picture's time on the timeline's media clock. */
      start: z.number().nonnegative().optional(),
      /** Subtract this from a media time to seek on FFmpeg's relative clock. */
      ffmpegOffset: z.number().optional(),
      /** Subtract this from a media time for the editing proxy's time. */
      proxyOffset: z.number().optional(),
      codec: z.string(),
      /** Whether Chromium plays the file itself: its codec, pixel format and container. */
      browserPlays: z.boolean(),
      alpha: z.boolean(),
      hdr: z.boolean(),
    })
    .optional(),
});
export type MediaInfo = z.infer<typeof MediaInfoSchema>;

export const isMkvRecording = (path: string) => /\.mkv$/i.test(path);

/**
 * Whether the preview plays this video from Cutroom's editing proxy: an opaque SDR video Chromium
 * cannot play, such as HEVC, ProRes, or a camera's H.264 in MPEG-TS or MXF. HyperFrames' own
 * transcoder keeps transparent and HDR video, since its proxies keep alpha and tone-map as export
 * does.
 */
export const makesProxy = (video: {
  browserPlays: boolean;
  alpha: boolean;
  hdr: boolean;
}) => !video.browserPlays && !video.alpha && !video.hdr;

/** The containers the viewer's footage pipeline demuxes, by extension. */
const SOURCE_TYPES = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".mov", "video/quicktime"],
]);
/** The type of a video the pipeline may read, or null for hidden files and anything else. */
export const footageSourceType = (path: string) => {
  const parts = path.split(/[\\/]/);
  if (parts.some((part) => part.startsWith(".") && part !== ".")) return null;
  return (
    SOURCE_TYPES.get(path.slice(path.lastIndexOf(".")).toLowerCase()) ?? null
  );
};

/** Larger footage takes too long to decode for GPU playback and too much memory for its pictures. */
export const FOOTAGE_PIXEL_LIMIT = 1920 * 1080;
/**
 * Whether GPU playback draws this video from an editing proxy: one that needs it to play at all,
 * or one above 1080p, which HyperFrames plays from the source until its proxy is made.
 */
export const drawsFromProxy = (
  video: Parameters<typeof makesProxy>[0] & { width: number; height: number },
) =>
  makesProxy(video) ||
  (!video.alpha &&
    !video.hdr &&
    video.width * video.height > FOOTAGE_PIXEL_LIMIT);

// Mirrors the formats the upload route validates. `.ts` transport streams are left out so
// TypeScript files in a project are never listed as video.
export const mediaKinds = [
  {
    kind: "video",
    extensions: [
      "mp4",
      "webm",
      "mov",
      "mkv",
      "avi",
      "m4v",
      "mxf",
      "mts",
      "m2ts",
    ],
  },
  {
    kind: "audio",
    extensions: ["mp3", "wav", "ogg", "m4a", "aac", "flac"],
  },
  {
    kind: "image",
    extensions: ["jpg", "jpeg", "png", "gif", "webp", "avif", "svg"],
  },
] as const;

/** First picture and exclusive end on the file's media clock, in seconds. */
export const VideoRangeSchema = z.object({
  in: z.number().nonnegative(),
  out: z.number().positive(),
});
export type VideoRange = z.infer<typeof VideoRangeSchema>;

/** What an agent needs to plan a cut from a media file without probing it. Missing facts are left out. */
export const MediaFileDetailsSchema = z.object({
  bytes: z.int().nonnegative(),
  /** Seconds; absent for stills and files that report no length. */
  duration: z.number().positive().optional(),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  fps: z.number().positive().optional(),
  /** Present when the picture does not fill the whole recording. */
  videoRange: VideoRangeSchema.optional(),
  /** Whether Cutroom recognizes an audio codec in the file. */
  audio: z.boolean().optional(),
  /** Only for multiple tracks or unreadable sound. Track numbers start at one. */
  audioTracks: z
    .object({
      count: z.int().positive(),
      selected: z.int().positive().nullable(),
    })
    .optional(),
});
export type MediaFileDetails = z.infer<typeof MediaFileDetailsSchema>;

export const mediaKind = (path: string) => {
  const extension = path.split(".").at(-1)?.toLowerCase();
  return mediaKinds.find((item) =>
    item.extensions.some((candidate) => candidate === extension),
  );
};

/**
 * Files Cutroom imports under another extension: iPhone photos and sound no browser reads, which it
 * converts, and Ogg sound under its other names.
 */
const importedAs = new Map([
  ["heic", "jpg"],
  ["heif", "jpg"],
  ["opus", "ogg"],
  ["oga", "ogg"],
  ["aif", "flac"],
  ["aiff", "flac"],
  ["aifc", "flac"],
  ["caf", "flac"],
  ["wma", "flac"],
]);

/**
 * The name a file is imported under. `#`, `%` and `?` mean something else in an address, and
 * FFmpeg refuses some names with a `%`, so the copy goes without them.
 */
export function importedName(name: string) {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return name;
  const extension = name.slice(dot + 1);
  const clean = name.slice(0, dot).replace(/[#%?]/g, "");
  const stem = name.startsWith(".") ? clean : clean.replace(/^\.+/, "");
  return `${stem || "media"}.${importedAs.get(extension.toLowerCase()) ?? extension}`;
}

export const importable = (name: string) => !!mediaKind(importedName(name));

export const importExtensions: readonly string[] = [
  ...mediaKinds.flatMap(({ extensions }) => extensions),
  ...importedAs.keys(),
];

/**
 * Where Remove puts a media file: an ordinary folder in the project, so the file stays
 * recoverable by hand and project history can move it back.
 */
export const MEDIA_TRASH = "trash";

/** Whether a project path is a removed file, which no panel or agent listing shows. */
export const inMediaTrash = (path: string) =>
  path === MEDIA_TRASH || path.startsWith(`${MEDIA_TRASH}/`);

export const FREEZE_DIR = "assets/freeze";
export const FREEZE_EXPORT_DIR = `${FREEZE_DIR}/export`;
export const inFreezeAssets = (path: string) =>
  path === FREEZE_DIR || path.startsWith(`${FREEZE_DIR}/`);
export const isFreezeExport = (path: string) =>
  path.startsWith(`${FREEZE_EXPORT_DIR}/`);

/** The folder of background mattes: ordinary files, but not media to place. */
export const MATTES_FOLDER = "mattes";
export const inMattes = (path: string) => path.startsWith(`${MATTES_FOLDER}/`);

export const isMediaItem = (path: string) =>
  !!mediaKind(path) &&
  !inMediaTrash(path) &&
  !isFreezeExport(path) &&
  !inMattes(path);

export function mediaSearch(query: string) {
  const needle = query.trim().toLowerCase();
  return (path: string) => !needle || path.toLowerCase().includes(needle);
}

/** A generated still may have a second PNG with the same name for export. */
export function freezeExportPath(path: string) {
  if (!path.startsWith(`${FREEZE_DIR}/`)) return;
  const name = path.slice(FREEZE_DIR.length + 1);
  if (!name.includes("/") && /\.png$/i.test(name))
    return `${FREEZE_EXPORT_DIR}/${name}`;
}

const mediaPath = z
  .string()
  .min(1)
  .max(4096)
  .describe("Project-relative path of a video, audio, or image file");

const nameTooLong = `Use a name of ${MAX_FILENAME_BYTES} bytes or fewer including the extension.`;

export const MediaRenameSchema = z.object({
  path: mediaPath,
  name: z
    .string()
    .trim()
    .min(1, "Enter a name.")
    .max(MAX_FILENAME_BYTES, { error: nameTooLong, abort: true })
    .refine(fitsOnDisk, nameTooLong)
    .refine(
      (name) => !/[\\/:*?"<>|\u0000-\u001f]/.test(name),
      'A file name cannot contain / \\ : * ? " < > |',
    )
    .refine(
      (name) => !name.startsWith(".") && !/[. ]$/.test(name),
      "A file name cannot start with a dot or end with a dot or space.",
    )
    .describe(
      `The new file name with the same extension, up to ${MAX_FILENAME_BYTES} bytes. The file stays in its folder`,
    ),
});

export const MediaRemoveSchema = z.object({
  path: mediaPath,
  confirmUsed: z
    .boolean()
    .default(false)
    .describe(
      "Remove a file used by clips or composition CSS/scripts. Existing clips and references remain offline until the file is back",
    ),
});

/** What Remove has kept in the project's trash folder. */
export const MediaTrashSchema = z.object({
  files: z.number().int(),
  bytes: z.number(),
});
export type MediaTrash = z.infer<typeof MediaTrashSchema>;

export const MediaRelinkSchema = z.object({
  missing: mediaPath.describe(
    "Project-relative path of the missing file, as the clips name it",
  ),
  path: mediaPath.describe(
    "Project-relative path of the file in Media to put in its place",
  ),
});

export const MediaImportResultSchema = z.object({
  files: z.array(z.string()),
  /** Files left out because they cannot be read, and why. */
  invalid: z
    .array(z.object({ name: z.string(), reason: z.string() }))
    .optional(),
});
export type MediaImportResult = z.infer<typeof MediaImportResultSchema>;

export const MediaImportSchema = z.object({
  paths: z
    .array(z.string().min(1).max(4096))
    .min(1)
    .describe(
      "Absolute paths to readable video, audio, or image files on this computer",
    ),
});

/** Stable format used by saved review marks and on-disk media caches. */
export function fileFingerprint(
  path: string,
  info: { size: number; mtimeMs: number },
) {
  return JSON.stringify([path, info.size, info.mtimeMs]);
}

export const isWebAddress = (src: string) => /^(?:https?:)?\/\//i.test(src);

/**
 * A local `src` relative to the project root, or null for remote media. As in the renderer, a
 * bare % belongs to the name. Resolve from the declaring folder even with a leading slash.
 * Keep any `..` beyond the project root for the caller to refuse.
 */
export function localMediaPath(sourceFile: string, src: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//")) return null;
  const path = decodedUrlPath(src);
  const parts: string[] = [];
  for (const part of [
    ...sourceFile.split("/").slice(0, -1),
    ...path.split("/"),
  ])
    if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  return parts.join("/") || ".";
}

/** The name of the file a `src` plays, as it reads on disk rather than as a URL spells it. */
export const mediaName = (src: string) =>
  (localMediaPath("index.html", src) ?? src).split("/").at(-1)!;

/** A bare scene URL can fall back to a project-root file when there is no sibling asset. */
export function previewMediaPath(
  sourceFile: string,
  src: string,
  files: Readonly<Record<string, string | null>>,
): string | null {
  const local = localMediaPath(sourceFile, src);
  if (
    local === null ||
    !sourceFile.includes("/") ||
    src.startsWith("../") ||
    src.startsWith("/") ||
    typeof files[local] === "string"
  )
    return local;
  const root = localMediaPath("index.html", src);
  return root && typeof files[root] === "string" ? root : local;
}

/** How `sourceFile` writes the project file `path` as a `src`: from its own folder. */
export function sourceUrl(sourceFile: string, path: string) {
  const from = sourceFile.split("/").slice(0, -1);
  const to = path.split("/");
  let shared = 0;
  while (
    shared < from.length &&
    shared < to.length - 1 &&
    from[shared] === to[shared]
  )
    shared++;
  return [...from.slice(shared).map(() => ".."), ...to.slice(shared)]
    .map(encodeURIComponent)
    .join("/");
}

export const mediaSettings = {
  peakSampleRate: 48000,
  peakBucketSamples: 96,
  mipFactor: 4,
  coarseSeconds: 4,
  tileHeight: 90,
  filmstripInterval: 2,
  columns: 10,
  tilesPerSheet: 50,
  jpegQuality: 4,
} as const;

export const peakLevels = (() => {
  const levels: number[] = [mediaSettings.peakBucketSamples];
  while (
    levels.at(-1)! / mediaSettings.peakSampleRate <
    mediaSettings.coarseSeconds
  )
    levels.push(levels.at(-1)! * mediaSettings.mipFactor);
  return Object.freeze(levels);
})();

/** Source-view length for a still image. */
export const STILL_SECONDS = 5;
export const stillMediaExtensions = [
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "avif",
  "svg",
] as const;
