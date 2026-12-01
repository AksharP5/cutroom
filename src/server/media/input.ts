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
 * FFmpeg input options and a leading audio filter that read `seconds` of a local file from `from`,
 * to the sample, on the file's own timeline from zero. An input seek alone can start AAC in MP4
 * up to a packet (1,024 samples, 21 ms at 48 kHz) late, so this decodes from a little earlier and
 * trims on timestamps. A read that would seek before a later stream's first packet (`lead`)
 * decodes from the start instead, since such a seek can skip samples; the trim pads with silence
 * where the sound starts after `from`.
 */
export function exactAudioRead(from: number, seconds: number, lead = 0) {
  const time = (value: number) => String(Number(value.toFixed(6)));
  const seek = from - SEEK_PREROLL;
  return {
    input: [
      "-copyts",
      "-start_at_zero",
      ...(seek > 0 && seek >= lead ? ["-ss", time(seek)] : []),
    ],
    filter: [
      `atrim=start=${time(from)}:end=${time(from + seconds)}`,
      `asetpts=PTS-${time(from)}/TB`,
      "aresample=async=1:first_pts=0",
    ].join(","),
  };
}
