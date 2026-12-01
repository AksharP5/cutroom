import type { AudioMetadata } from "@hyperframes/engine";

// Allow local media containers, excluding playlists and other indirect inputs.
export const localMediaInputOptions = [
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  "mov,matroska,webm,mp3,wav,flac,aac,ogg,aiff,avi,asf,mpeg,mpegts,flv,mxf,w64,caf",
];

/** Source seconds decoded before a seek point, so a codec's first frames there come out whole. */
const SEEK_PREROLL = 0.25;

/**
 * FFmpeg input options and a leading audio filter that read `seconds` of a local file's sound,
 * to the sample, from `from` seconds after the file's start (`startSeconds`). An input seek alone
 * can start AAC in MP4 up to a packet (1,024 samples, 21 ms at 48 kHz) late, so this decodes from
 * a little earlier and trims on the file's own timestamps. The start comes from the caller's probe
 * rather than `-start_at_zero`, which FFmpeg 7 and earlier place on the codec priming Matroska
 * stores before zero, a packet early. A read that would seek before a later stream's first packet
 * (`latestStreamLeadSeconds`) decodes from the start instead, since such a seek can skip samples;
 * the trim pads with silence where the sound starts after `from`.
 */
export function exactAudioRead(
  from: number,
  seconds: number,
  file: Pick<AudioMetadata, "startSeconds" | "latestStreamLeadSeconds">,
) {
  const time = (value: number) => String(Number(value.toFixed(6)));
  const seek = from - SEEK_PREROLL;
  const at = (file.startSeconds ?? 0) + from;
  return {
    input: [
      "-copyts",
      ...(seek > 0 && seek >= (file.latestStreamLeadSeconds ?? 0)
        ? ["-ss", time(seek)]
        : []),
    ],
    filter: [
      `atrim=start=${time(at)}:end=${time(at + seconds)}`,
      `asetpts=PTS-${time(at)}/TB`,
      "aresample=async=1:first_pts=0",
    ].join(","),
  };
}
