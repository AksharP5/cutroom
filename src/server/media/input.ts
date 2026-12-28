import type { MediaInfo } from "../../shared/media";

export const isMkvRecording = (path: string) => /\.mkv$/i.test(path);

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
