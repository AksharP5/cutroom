import { PCM_CLOCK_FILTER } from "@hyperframes/parsers/media-streams";
import { assertLiteralMediaInput } from "@hyperframes/parsers/literal-media-input";
import { mediaKind } from "../../shared/media.ts";
import type { MediaInfo } from "../../shared/media.ts";

export const MEDIA_PATTERN_HINT = "Remove the % from the file or folder name.";

/** FFmpeg treats some names as a sequence. Stills displayed by the browser can keep those names. */
export function mediaPathPattern(path: string) {
  if (!path.includes("%")) return false;
  const kind = mediaKind(path)?.kind;
  if (kind !== "video" && kind !== "audio") return false;
  try {
    assertLiteralMediaInput(path);
    return false;
  } catch {
    return true;
  }
}

export const isMatroska = (path: string) => /\.(mkv|webm)$/i.test(path);

// FFmpeg 7 can put the first AAC frame a fraction of a millisecond late
// after priming. Correct that frame only. A later dropout has its own time.
export function trimPriming(discardSamples: number, start: number) {
  return `atrim=start_sample=${discardSamples},asetpts='if(eq(N,0),round(SR*${Math.max(0, start)}),PTS)'`;
}

export function recordingFilter(
  discardSamples: number,
  start: number,
  origin: "media" | "mic",
) {
  return [
    ...(discardSamples ? [trimPriming(discardSamples, start)] : []),
    // Peaks and scrub audio place the mic's lead separately.
    origin === "mic" ? "asetpts=PTS-STARTPTS" : "asetpts=PTS-min(0\\,STARTPTS)",
    PCM_CLOCK_FILTER,
  ].join(",");
}

/** A WAV file or a PCM track eligible for a WAV copy already starts at zero. */
export function needsSoundTime(path: string, info: MediaInfo | undefined) {
  if (info?.soundCopy && info.soundCopy !== "m4a") return false;
  return !!info?.video || !/\.wav$/i.test(path);
}

export const localMediaFormats = [
  ...["mov", "matroska", "webm", "mp3", "wav", "flac", "aac", "ogg", "aiff"],
  ...["avi", "asf", "mpeg", "mpegts", "flv", "mxf", "w64", "caf"],
];
// Allow local media containers, excluding playlists and other indirect inputs.
export const localMediaInputOptions = [
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  localMediaFormats.join(","),
];

/** Output options that keep a source's own tags, such as where it was filmed, out of an export. */
export const withoutSourceTags = ["-map_metadata", "-1", "-map_chapters", "-1"];
