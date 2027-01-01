// Modified by Cutroom to take a video's codec and length from the host's own read when it has one, and to measure a
// video's end from where its picture starts.
import { execFile } from "node:child_process";
import { rewriteAssetPath } from "@hyperframes/parsers/asset-paths";
import { parseNumeric } from "@hyperframes/parsers/composition-contract";
import { templateContent } from "@hyperframes/parsers/sub-composition-validity";
import { findFfBinary, hostMediaHeader, mediaInputArgs } from "@hyperframes/parsers/ff-binaries";
import {
  readPlaybackRate,
  resolveNaturalDurationSeconds,
} from "@hyperframes/parsers/media-duration";
import {
  cleanAssetUrl,
  isRemoteOrInlineUrl,
  isUnresolvedAssetPlaceholder,
  maskNonScannableRanges,
  resolveExistingLocalAsset,
  projectAssetExists,
} from "@hyperframes/parsers/asset-resolution";
import { parseLintHtml } from "./readableHtml.js";
import type { HyperframeLintFinding } from "./types.js";
import { mediaSrcOf, mediaSrcTagRe } from "./utils";

/** Structurally compatible with `project.ts`'s (unexported) `HtmlSource` —
 * duplicated as a shape, not imported, to avoid a circular import between
 * this file and `project.ts` (which imports `lintHevcPreviewCodec` below). */
interface HtmlSourceLike {
  html: string;
  compSrcPath?: string;
}

const PROBE_TIMEOUT_MS = 4000;
// Bounds concurrent ffprobe child processes for compositions referencing many videos.
const PROBE_CONCURRENCY = 8;

function execFileAsync(file: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolvePromise(stdout.toString());
    });
  });
}

interface ProbedStream {
  codec_type?: string;
  codec_name?: string;
  start_time?: string;
  duration?: string;
  disposition?: { attached_pic?: number };
}

interface ProbedMedia {
  streams?: ProbedStream[];
  format?: { format_name?: string; duration?: string };
}

/** ffprobe's read of the file, with only `entries` when no host reads for this process. */
async function probeMedia(
  ffprobePath: string,
  filePath: string,
  entries: string,
): Promise<ProbedMedia> {
  const hosted = await hostMediaHeader(filePath);
  return JSON.parse(
    hosted ??
      (await execFileAsync(ffprobePath, [
        "-v",
        "error",
        ...mediaInputArgs(ffprobePath, filePath),
        "-show_entries",
        entries,
        "-of",
        "json",
        "--",
        filePath,
      ])),
  ) as ProbedMedia;
}

const firstVideo = ({ streams = [] }: ProbedMedia): ProbedStream | undefined =>
  streams.find((stream) => stream.codec_type === "video");

async function mapWithProbeConcurrency<T, R>(
  entries: T[],
  probe: (entry: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(entries.length);
  let nextIndex = 0;
  const workerCount = Math.min(PROBE_CONCURRENCY, entries.length);
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex++;
      if (index >= entries.length) return;
      const entry = entries[index];
      if (entry !== undefined) results[index] = await probe(entry);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, runWorker));
  return results;
}

function resolveLocalVideoReference(
  projectDir: string,
  rawSrc: string,
  compSrcPath?: string,
): { resolved: string; src: string } | null {
  if (isUnresolvedAssetPlaceholder(rawSrc)) return null;
  const src = cleanAssetUrl(rawSrc);
  if (!src || isRemoteOrInlineUrl(src)) return null;
  const rootRelative = compSrcPath
    ? rewriteAssetPath(compSrcPath, src, projectAssetExists(projectDir))
    : src;
  const asset = resolveExistingLocalAsset(projectDir, rootRelative);
  return asset ? { resolved: asset.resolved, src } : null;
}

// Best-effort: any failure (ffprobe missing, times out, non-video file,
// unparsable output) resolves to "not HEVC" rather than throwing. This rule
// must never fail lint/check just because ffprobe isn't installed.
async function probeIsHevc(ffprobePath: string, filePath: string): Promise<boolean> {
  try {
    const media = await probeMedia(ffprobePath, filePath, "stream=codec_type,codec_name");
    return firstVideo(media)?.codec_name === "hevc";
  } catch {
    return false;
  }
}

/**
 * Collects local `<video src>` references, resolved to their absolute path
 * and deduped by that path — this is both the candidate set AND the in-run
 * probe cache for `lintHevcPreviewCodec` below: the same file referenced
 * twice only ends up as one map entry, so it's only probed once.
 *
 * Files that don't resolve to an existing local asset are skipped here —
 * `missing_local_asset` already reports those, and hevc_preview_codec never
 * probes a file that doesn't exist.
 */
// fallow-ignore-next-line complexity
export function collectLocalVideoCandidates(
  projectDir: string,
  htmlSources: HtmlSourceLike[],
): Map<string, string> {
  const candidates = new Map<string, string>();
  const videoSrcRe = mediaSrcTagRe("video");

  for (const { html, compSrcPath } of htmlSources) {
    const scannable = maskNonScannableRanges(html);
    const re = new RegExp(videoSrcRe.source, videoSrcRe.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(scannable)) !== null) {
      const rawSrc = mediaSrcOf(match);
      const reference = resolveLocalVideoReference(projectDir, rawSrc, compSrcPath);
      if (!reference || candidates.has(reference.resolved)) continue;
      candidates.set(reference.resolved, reference.src);
    }
  }

  return candidates;
}

interface LocalFiniteVideoSlot {
  src: string;
  file: string;
  elementId?: string;
  mediaStart: number;
  duration: number;
  playbackRate: number;
}

interface UnresolvedFiniteVideoSlot extends Omit<LocalFiniteVideoSlot, "src"> {
  rawSrc: string;
}

function collectVideoElements(html: string): Element[] {
  const { document } = parseLintHtml(html);
  const roots: ParentNode[] = [document];
  const videos: Element[] = [];
  for (let index = 0; index < roots.length; index++) {
    const root = roots[index];
    if (!root) continue;
    videos.push(...root.querySelectorAll("video"));
    for (const template of root.querySelectorAll("template")) {
      const content = templateContent(template);
      if (content) roots.push(content);
    }
  }
  return videos;
}

function readPositiveNumber(raw: string | null): number | null {
  const value = parseNumeric(raw);
  return value !== null && value > 0 ? value : null;
}

function readNonNegativeNumber(raw: string | null): number | null {
  const value = parseNumeric(raw);
  return value !== null && value >= 0 ? value : null;
}

/** Slots whose source position the static probe cannot follow: looping, late-bound, or rate-ramped. */
function hasUnknownSourcePosition(video: Element): boolean {
  return (
    video.hasAttribute("loop") ||
    video.hasAttribute("data-var-src") ||
    video.hasAttribute("data-playback-start") ||
    video.getAttribute("data-automation")?.includes('"rate"') === true
  );
}

function readFiniteVideoSlot(video: Element, file: string): UnresolvedFiniteVideoSlot | null {
  if (hasUnknownSourcePosition(video)) return null;
  const duration = readPositiveNumber(video.getAttribute("data-duration"));
  if (duration === null) return null;
  const mediaStartRaw = video.getAttribute("data-media-start");
  const mediaStart = mediaStartRaw === null ? 0 : readNonNegativeNumber(mediaStartRaw);
  if (mediaStart === null) return null;
  return {
    rawSrc: video.getAttribute("src") ?? "",
    file,
    ...(video.id ? { elementId: video.id } : {}),
    mediaStart,
    duration,
    playbackRate: readPlaybackRate((name) => video.getAttribute(name)),
  };
}

function collectLocalFiniteVideoSlots(
  projectDir: string,
  htmlSources: HtmlSourceLike[],
): Map<string, LocalFiniteVideoSlot[]> {
  const slotsByPath = new Map<string, LocalFiniteVideoSlot[]>();
  for (const { html, compSrcPath } of htmlSources) {
    for (const video of collectVideoElements(html)) {
      const slot = readFiniteVideoSlot(video, compSrcPath ?? "index.html");
      if (!slot) continue;
      const reference = resolveLocalVideoReference(projectDir, slot.rawSrc, compSrcPath);
      if (!reference) continue;
      const slots = slotsByPath.get(reference.resolved) ?? [];
      slots.push({
        src: reference.src,
        file: slot.file,
        ...(slot.elementId ? { elementId: slot.elementId } : {}),
        mediaStart: slot.mediaStart,
        duration: slot.duration,
        playbackRate: slot.playbackRate,
      });
      slotsByPath.set(reference.resolved, slots);
    }
  }
  return slotsByPath;
}

/** Browsers play these from timestamp zero, and other containers from their earliest stream. */
const PLAYS_FROM_ZERO = /\b(mp4|webm)\b/;

/** Where the picture ends on the clock `data-media-start` counts on. A camera's sound can start before its picture. */
function readPictureEnd(media: ProbedMedia): number | null {
  const video = firstVideo(media);
  const duration = readPositiveNumber(video?.duration ?? null);
  if (duration === null) return readPositiveNumber(media.format?.duration ?? null);
  const starts = (media.streams ?? [])
    .filter(
      (stream) =>
        (stream.codec_type === "video" || stream.codec_type === "audio") &&
        stream.disposition?.attached_pic !== 1,
    )
    .map((stream) => Number(stream.start_time))
    .filter(Number.isFinite);
  const origin = PLAYS_FROM_ZERO.test(media.format?.format_name ?? "")
    ? 0
    : Math.max(0, Math.min(...starts));
  const start = Number(video?.start_time);
  const end = Number.isFinite(start) ? start - origin + duration : duration;
  return Math.round(end * 1e6) / 1e6;
}

async function probePictureEnd(ffprobePath: string, filePath: string): Promise<number | null> {
  try {
    return readPictureEnd(
      await probeMedia(
        ffprobePath,
        filePath,
        "format=format_name,duration:stream=codec_type,start_time,duration:stream_disposition=attached_pic",
      ),
    );
  } catch {
    return null;
  }
}

export async function lintVideoMediaStartPastEof(
  projectDir: string,
  htmlSources: HtmlSourceLike[],
): Promise<HyperframeLintFinding[]> {
  const slotsByPath = collectLocalFiniteVideoSlots(projectDir, htmlSources);
  if (slotsByPath.size === 0) return [];
  const ffprobePath = findFfBinary("ffprobe", { configuredMustExist: true });
  if (!ffprobePath) return [];

  const entries = [...slotsByPath.entries()];
  const durations = await mapWithProbeConcurrency(entries, (entry) =>
    probePictureEnd(ffprobePath, entry[0]),
  );
  const findings: HyperframeLintFinding[] = [];
  for (const [index, [, slots]] of entries.entries()) {
    const sourceDuration = durations[index];
    if (sourceDuration == null) continue;
    for (const slot of slots) {
      const finding =
        slot.mediaStart >= sourceDuration
          ? mediaStartPastEofFinding(slot, sourceDuration)
          : slotOutlastsSourceFinding(slot, sourceDuration);
      if (finding) findings.push(finding);
    }
  }
  return findings;
}

function mediaStartPastEofFinding(
  slot: LocalFiniteVideoSlot,
  sourceDuration: number,
): HyperframeLintFinding {
  return {
    code: "video_media_start_at_or_past_eof",
    severity: "warning",
    message: `Video "${slot.src}" starts at ${slot.mediaStart}s, at or past its ${sourceDuration}s playable source duration. The video will hold its final frame for the explicit slot.`,
    file: slot.file,
    ...(slot.elementId ? { elementId: slot.elementId } : {}),
    fixHint: `Trim data-media-start below ${sourceDuration}s if this final-frame hold is unintended.`,
  };
}

/** A hold this short is rounding in data-duration, not a visible freeze. */
const SLOT_HOLD_TOLERANCE_SECONDS = 0.1;

function slotOutlastsSourceFinding(
  slot: LocalFiniteVideoSlot,
  sourceDuration: number,
): HyperframeLintFinding | null {
  const plays = resolveNaturalDurationSeconds(sourceDuration, slot.mediaStart, slot.playbackRate);
  if (plays === null || slot.duration - plays <= SLOT_HOLD_TOLERANCE_SECONDS) return null;
  const seconds = (value: number) => Math.round(value * 100) / 100;
  return {
    code: "video_slot_outlasts_source",
    severity: "warning",
    message: `Video "${slot.src}" runs out after ${seconds(plays)}s of its ${seconds(slot.duration)}s slot (source ${seconds(sourceDuration)}s, starting ${seconds(slot.mediaStart)}s in). It holds its final frame for the last ${seconds(slot.duration - plays)}s.`,
    file: slot.file,
    ...(slot.elementId ? { elementId: slot.elementId } : {}),
    fixHint: `Shorten data-duration to ${seconds(plays)}s, add loop, or use a longer source if this final-frame hold is unintended.`,
  };
}

/**
 * INFO-only finding: a locally referenced `<video>` file is encoded as
 * HEVC/H.265. The render pipeline pre-decodes video with FFmpeg (never the
 * browser decoder) so rendering is unaffected, but live preview and the
 * embeddable player play the file directly in-browser, where HEVC support
 * varies. Never escalated beyond "info" — this must not fail lint or check.
 *
 * `candidates` maps each unique resolved file path to a display src string
 * (already deduped by the caller, so each file is probed exactly once here);
 * files missing from disk are the caller's responsibility to have excluded —
 * `missing_local_asset` covers those and this rule never probes them.
 */
export async function lintHevcPreviewCodec(
  candidates: Map<string, string>,
): Promise<HyperframeLintFinding[]> {
  if (candidates.size === 0) return [];

  const ffprobePath = findFfBinary("ffprobe", { configuredMustExist: true });
  if (!ffprobePath) return [];

  const entries = [...candidates.entries()];
  const isHevc = await mapWithProbeConcurrency(entries, (entry) =>
    probeIsHevc(ffprobePath, entry[0]),
  );

  const hevcSrcs = entries.filter((_, i) => isHevc[i]).map(([, src]) => src);
  if (hevcSrcs.length === 0) return [];

  const unique = [...new Set(hevcSrcs)];
  return [
    {
      code: "hevc_preview_codec",
      severity: "info",
      message:
        `Video file(s) use the HEVC/H.265 codec: ${unique.join(", ")}. ` +
        "The render pipeline pre-decodes video with FFmpeg and never uses the browser's video decoder, so these render correctly. " +
        "Live preview/player playback automatically uses a cached H.264 proxy when the browser cannot decode HEVC. " +
        "If playback still fails, verify ffmpeg/ffprobe are installed and auto-proxying is enabled.",
      fixHint:
        unique.length === 1
          ? `If "${unique[0]}" fails to play in preview, run hyperframes doctor and confirm media.autoProxy is not false.`
          : "If these files fail to play in preview, run hyperframes doctor and confirm media.autoProxy is not false.",
    },
  ];
}
