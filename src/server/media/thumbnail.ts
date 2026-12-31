import { mediaSettings } from "../../shared/media";
import type { MediaInfo } from "../../shared/media";
import {
  chromeColourGuess,
  chromeSdrColourFilters,
} from "../hyperframes/videoColour";
import { mediaArtifacts } from "./cacheKeys";
import { localMediaInputOptions } from "./input";
import type { MediaTask } from "./protocol";
import { scaleFilter } from "./settings";

type Video = NonNullable<MediaInfo["video"]>;

export const mediaFfmpeg = (path: string) => [
  path,
  "-nostdin",
  "-v",
  "error",
  "-threads",
  "1",
  "-filter_threads",
  "1",
];

export function videoColour(task: MediaTask, video: Video) {
  const stream = task.info?.colour;
  const guess = chromeColourGuess(
    stream?.height ?? video.height,
    video.codec,
    video.alpha,
  );
  const tag = (value: string | undefined, fallback: string) =>
    value &&
    value !== "unknown" &&
    value !== "reserved" &&
    /^[a-z0-9-]+$/.test(value)
      ? value
      : fallback;
  const colorSpace = tag(stream?.color_space, guess);
  const colorPrimaries = tag(
    stream?.color_primaries,
    colorSpace === "bt709" ? "bt709" : guess,
  );
  const colorTransfer = tag(stream?.color_transfer, "bt709");
  const colorRange = stream?.color_range === "pc" ? "pc" : "tv";
  return { colorSpace, colorPrimaries, colorTransfer, colorRange };
}

export function thumbnailFilter(
  video: Video,
  colour: ReturnType<typeof videoColour>,
  scale: string,
) {
  return [
    scale,
    ...chromeSdrColourFilters(
      {
        width: video.width,
        height: video.height,
        videoCodec: video.codec,
        colorSpace: colour,
        colorRange: colour.colorRange,
        hasAlpha: video.alpha,
        alphaPlaneDecoded: video.alpha,
      },
      "jpeg",
    ),
  ].join(",");
}

export function frameCommand(task: MediaTask) {
  const video = task.info?.video;
  if (!video) throw new Error("The media has no video stream.");
  const colour = videoColour(task, video);
  return [
    ...mediaFfmpeg(task.ffmpeg),
    ...localMediaInputOptions,
    "-ss",
    String(task.time),
    "-i",
    task.source,
    "-map",
    "0:v:0",
    "-an",
    "-vf",
    thumbnailFilter(video, colour, scaleFilter(video)),
    "-frames:v",
    "1",
    "-threads",
    "1",
    "-q:v",
    String(mediaSettings.jpegQuality),
    "-update",
    "1",
    mediaArtifacts.frame,
  ];
}
