// Modified by Cutroom to share actionable media errors with local imports, and to refuse an AVI or
// MXF that does not say when its pictures show.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FFPROBE_PATH_ENV, findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { decodableAudioStream, type FfprobeStreamCodec } from "@hyperframes/parsers/media-streams";
import { mediaInputArgs } from "./mediaExtensions.js";

const VIDEO_EXT = /\.(mp4|webm|mov|mkv|avi|m4v|mxf|mts|m2ts|ts)$/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|aac|flac)$/i;

type FfprobeRunner = (
  command: string,
  args: string[],
  options: { windowsHide: boolean },
) => {
  status: number | null;
  stdout: string | Buffer;
  stderr: string | Buffer;
  error?: NodeJS.ErrnoException;
};

type MediaCheck = { ok: true; unchecked?: string } | { ok: false; reason: string };

export const MEDIA_REFUSALS = {
  damaged: "the file is damaged or incomplete. Copy, export or download it again",
  noPicture: "it has no picture Cutroom can read. If it only holds sound, convert it to WAV or M4A",
  noSound: "it has no sound Cutroom can read. Convert it to WAV or M4A",
  noTimes: "this file does not say when each picture shows. Convert it to MP4, then import that",
} as const;

const defaultRunner = spawnSync as unknown as FfprobeRunner;
const FFPROBE_MISSING =
  "not checked: ffprobe was not found. Install FFmpeg or set HYPERFRAMES_FFPROBE_PATH.";

/**
 * ffprobe gives no time to an AVI's H.264 and B-frames, nor to an MXF cut off before its index. An
 * MXF whose index leaves out B-frames gives them times that run backward once they are decoded.
 */
export function lacksPictureTimes(filePath: string, runner: FfprobeRunner = defaultRunner): boolean {
  const ffprobe = /\.(avi|mxf)$/i.test(filePath) && findFfBinary("ffprobe");
  if (!ffprobe) return false;
  const { status, stdout } = runner(
    ffprobe,
    [
      ...["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#50"],
      ...["-show_entries", "packet=pts:frame=pts", "-of", "csv"],
      ...[...mediaInputArgs(filePath), "--", filePath],
    ],
    { windowsHide: true },
  );
  if (status !== 0) return false;
  const rows = String(stdout).split(/\s+/);
  const shown = rows
    .filter((row) => row.startsWith("frame,"))
    .map((row) => Number(row.split(",")[1]));
  return (
    rows.some((row) => row.startsWith("packet,N/A")) ||
    shown.some((time, i) => i > 0 && time <= shown[i - 1]!)
  );
}

export function validateUploadedMedia(
  filePath: string,
  runner: FfprobeRunner = defaultRunner,
): MediaCheck {
  const isVideo = VIDEO_EXT.test(filePath);
  const isAudio = AUDIO_EXT.test(filePath);
  if (!isVideo && !isAudio) {
    return { ok: true };
  }

  const ffprobe = findFfBinary("ffprobe") ?? (runner === defaultRunner ? undefined : "ffprobe");
  if (!ffprobe) return { ok: true, unchecked: FFPROBE_MISSING };
  const result = runner(
    ffprobe,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name",
      "-of",
      "json",
      ...mediaInputArgs(filePath),
      "--",
      filePath,
    ],
    { windowsHide: true },
  );

  if (result.error && process.env[FFPROBE_PATH_ENV]?.trim()) {
    return {
      ok: false,
      reason: `${FFPROBE_PATH_ENV} names "${ffprobe}", which cannot run: fix it or unset it`,
    };
  }
  if (result.error?.code === "ENOENT") {
    return { ok: true, unchecked: FFPROBE_MISSING };
  }
  if (result.status !== 0) {
    return { ok: false, reason: MEDIA_REFUSALS.damaged };
  }

  const checked = checkStreams(String(result.stdout || "{}"), isVideo, isAudio);
  if (checked.ok && lacksPictureTimes(filePath, runner))
    return { ok: false, reason: MEDIA_REFUSALS.noTimes };
  return checked;
}

function checkStreams(stdout: string, isVideo: boolean, isAudio: boolean): MediaCheck {
  try {
    const parsed = JSON.parse(stdout) as { streams?: FfprobeStreamCodec[] };
    const streams = parsed.streams ?? [];
    const hasVideo = streams.some((stream) => stream.codec_type === "video");
    const hasAudio = decodableAudioStream(streams) !== null;

    if (isVideo && !hasVideo) {
      return { ok: false, reason: MEDIA_REFUSALS.noPicture };
    }
    if (isAudio && !hasAudio) {
      return { ok: false, reason: MEDIA_REFUSALS.noSound };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: MEDIA_REFUSALS.damaged };
  }
}

export function validateUploadedMediaBuffer(
  fileName: string,
  buffer: Uint8Array,
  runner: FfprobeRunner = defaultRunner,
): MediaCheck {
  const tempDir = mkdtempSync(join(tmpdir(), "hyperframes-upload-"));
  const tempPath = join(tempDir, basename(fileName));

  try {
    writeFileSync(tempPath, buffer);
    return validateUploadedMedia(tempPath, runner);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
