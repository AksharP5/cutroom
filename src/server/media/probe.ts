import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browsersCannotDecode } from "@hyperframes/studio-server/media-codec-map";
import {
  decodableAudioStream,
  WAV_CODECS,
} from "@hyperframes/parsers/media-streams";
import { z } from "zod";
import { matchProjectRate } from "../../shared/projectFormat";
import { secondsOf } from "../../shared/timeline/piece";
import { mediaArtifacts } from "./cacheKeys";
import { mediaClockOrigin } from "./pictureIndex";
import { MediaProbeSchema, VideoColourSchema } from "./protocol";

const HeaderSchema = z.object({
  streams: z
    .array(
      VideoColourSchema.extend({
        codec_type: z.string().optional(),
        codec_name: z.string().optional(),
        pix_fmt: z.string().optional(),
        tags: z
          .object({
            alpha_mode: z.string().optional(),
            DURATION: z.string().optional(),
          })
          .optional(),
        channels: z.number().optional(),
        width: z.number().optional(),
        avg_frame_rate: z.string().optional(),
        r_frame_rate: z.string().optional(),
        sample_aspect_ratio: z.string().optional(),
        start_time: z.string().optional(),
        duration: z.string().optional(),
        bit_rate: z.string().optional(),
        disposition: z
          .object({ attached_pic: z.number().optional() })
          .optional(),
        side_data_list: z
          .array(z.object({ rotation: z.number().optional() }))
          .optional(),
      }),
    )
    .default([]),
  format: z.object({
    format_name: z.string().optional(),
    start_time: z.string().optional(),
    duration: z.string().optional(),
  }),
});

/** Alpha in the pixels, or VP8/VP9's sidecar plane. */
const transparent = (stream: {
  pix_fmt?: string;
  tags?: { alpha_mode?: string };
}) =>
  /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(stream.pix_fmt ?? "") ||
  stream.tags?.alpha_mode === "1";

const rational = (value: string | undefined, separator: string) => {
  if (!value) return 0;
  const [num, den] = value.split(separator).map(Number);
  return num && den ? num / den : 0;
};

/** The audio stream and picture clock used by both Source and timeline inserts. */
export function readMediaTracks(header: string) {
  const probe = HeaderSchema.parse(JSON.parse(header));
  const tracks = probe.streams.filter(
    (stream) => stream.codec_type === "audio",
  );
  const audioStream = decodableAudioStream(tracks);
  const audio = audioStream === null ? undefined : tracks[audioStream];
  const streams = probe.streams.filter(
    (stream) =>
      (stream.codec_type === "audio" || stream.codec_type === "video") &&
      !stream.disposition?.attached_pic,
  );
  const video = streams.find((stream) => stream.codec_type === "video");
  const reportedDuration = Number(probe.format.duration);
  const fileDuration =
    Number.isFinite(reportedDuration) && reportedDuration > 0
      ? reportedDuration
      : undefined;
  const { zero } = mediaClockOrigin(streams, probe.format.format_name);
  const origin = secondsOf(zero);
  const formatStart = Number(probe.format.start_time) || 0;
  // Some MOV and M4A files report only the recorded length. On Cutroom's
  // clock, the mic starts after the initial silence and ends that much later.
  const soundEnd = Number(audio?.start_time) - origin + Number(audio?.duration);
  const duration =
    formatStart > origin &&
    Number.isFinite(soundEnd) &&
    soundEnd > (fileDuration ?? 0)
      ? soundEnd
      : fileDuration;
  const reportedStart = Number(video?.start_time);
  const streamStart = Number.isFinite(reportedStart)
    ? reportedStart
    : formatStart;
  const mediaStart = Math.max(0, streamStart - origin);
  // Matroska can carry a track's end as a tag instead of a stream duration.
  const trackEnd = video?.tags?.DURATION?.split(":").reduce(
    (seconds, part) => seconds * 60 + Number(part),
    0,
  );
  const declaredDuration = Number(video?.duration);
  const streamDuration =
    declaredDuration > 0
      ? declaredDuration
      : (trackEnd ?? streamStart) - streamStart;
  const timing = {
    duration:
      Number.isFinite(streamDuration) && streamDuration > 0
        ? streamDuration
        : Math.max(
            0,
            (fileDuration ?? 0) - Math.max(0, streamStart - formatStart),
          ),
    start: mediaStart,
    ffmpegOffset: formatStart - origin,
    proxyOffset: Math.max(0, formatStart) - origin,
  };
  const rotated =
    Math.abs(
      video?.side_data_list?.find((data) => data.rotation !== undefined)
        ?.rotation ?? 0,
    ) %
      180 ===
    90;
  const reportedFps =
    rational(video?.avg_frame_rate, "/") || rational(video?.r_frame_rate, "/");
  const display = {
    alpha: !!video && transparent(video),
    hdr:
      video?.color_transfer === "smpte2084" ||
      video?.color_transfer === "arib-std-b67",
    browserPlays:
      !!video &&
      !browsersCannotDecode(
        video.codec_name ?? "unknown",
        video.pix_fmt,
        probe.format.format_name,
      ),
  };
  return {
    formatName: probe.format.format_name,
    audioCount: tracks.length,
    audioStream,
    audio,
    video,
    duration,
    fileDuration,
    formatStart,
    timing,
    rotated,
    reportedFps,
    display,
  };
}

export async function writeMediaProbe(directory: string, header: string) {
  const {
    formatName,
    audioCount,
    audioStream,
    audio,
    video,
    duration,
    formatStart,
    timing,
    rotated,
    reportedFps,
    display,
  } = readMediaTracks(header);
  const aspect = rational(video?.sample_aspect_ratio, ":") || 1;
  const containers = formatName?.split(",");
  const mp4 = containers?.includes("mp4");
  const copyable = !!video && audioCount === 1;
  // WAV has no start time, and a RIFF header no size past 4 GiB. FFmpeg moves the copy by the
  // file's own start, so both must be zero.
  const wav =
    (mp4 || containers?.includes("matroska")) &&
    Number(audio?.start_time) === 0 &&
    formatStart === 0 &&
    ((Number(audio?.bit_rate) || Infinity) * (duration ?? Infinity)) / 8 <
      2 ** 32 - 2 ** 20;
  const info = MediaProbeSchema.parse({
    colour: video,
    duration,
    audioStream: audioStream || undefined,
    channels: audio?.channels,
    soundCopy: !copyable
      ? undefined
      : (mp4 && ["aac", "mp3"].includes(audio?.codec_name ?? "")) ||
          (containers?.includes("matroska") && audio?.codec_name === "aac")
        ? "m4a"
        : wav
          ? WAV_CODECS.find((codec) => codec === audio?.codec_name)
          : undefined,
    video: video && {
      width: rotated ? video.height : video.width,
      height: rotated ? video.width : video.height,
      pixelAspect: rotated ? 1 / aspect : aspect,
      fps: reportedFps || 30,
      ...timing,
      matchFps: matchProjectRate(reportedFps),
      codec: video.codec_name ?? "unknown",
      ...display,
    },
  });
  await writeFile(join(directory, mediaArtifacts.probe), JSON.stringify(info));
}
