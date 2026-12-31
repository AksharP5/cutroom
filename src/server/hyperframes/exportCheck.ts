import { lstat } from "node:fs/promises";
import type { RenderStats } from "./renders";
import { diagnostics } from "./renderFailure";
import { sameRender } from "./renders";
import type { ExportChecks } from "../../shared/export";
import { parseFps } from "@hyperframes/core";
import { cpuBudget, runFfprobe } from "@hyperframes/engine";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { localMediaInputOptions } from "../media/input";
import {
  firstSoundTime,
  mediaClock,
  mediaStreamsArgs,
} from "../media/pictureIndex";
import { secondsOf } from "../../shared/timeline/piece";

const width = 240;
const height = 136;
const pixels = width * height;

/** The mean difference of the whole picture, then of its top, bottom, left and right halves. */
function differences(a: Uint8Array, b: Uint8Array) {
  const quarters = [0, 0, 0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x += width / 2) {
      const from = y * width + x;
      let sum = 0;
      for (let i = from; i < from + width / 2; i++)
        sum += Math.abs(a[i]! - b[i]!);
      quarters[(y < height / 2 ? 0 : 2) + (x ? 1 : 0)]! += sum;
    }
  const [topLeft, topRight, bottomLeft, bottomRight] = quarters as [
    number,
    number,
    number,
    number,
  ];
  const half = pixels / 2;
  return [
    (topLeft + topRight + bottomLeft + bottomRight) / pixels,
    (topLeft + topRight) / half,
    (bottomLeft + bottomRight) / half,
    (topLeft + bottomLeft) / half,
    (topRight + bottomRight) / half,
  ];
}

async function scan(stream: ReadableStream<Uint8Array>, start: number) {
  let left = new Uint8Array(pixels);
  let middle = new Uint8Array(pixels);
  let right = new Uint8Array(pixels);
  let filled = 0;
  let frames = 0;
  let previous: number[] = [];
  const flashes: number[] = [];
  for await (const chunk of stream) {
    for (let pos = 0; pos < chunk.length;) {
      const n = Math.min(pixels - filled, chunk.length - pos);
      right.set(chunk.subarray(pos, pos + n), filled);
      pos += n;
      filled += n;
      if (filled !== pixels) continue;
      const adjacent = differences(middle, right);
      const jumps = adjacent.map((jump, part) =>
        Math.min(previous[part] ?? 0, jump),
      );
      if (frames >= 2 && jumps.some((jump) => jump >= 12)) {
        const apart = differences(left, right);
        // A split screen can flash in one half alone.
        if (
          jumps.some(
            (jump, part) => jump >= 12 && apart[part]! <= Math.min(8, jump / 3),
          )
        )
          flashes.push(start + frames - 1);
      }
      [left, middle, right] = [middle, right, left];
      previous = adjacent;
      filled = 0;
      frames++;
    }
  }
  return { frames, flashes, filled };
}

export async function checkExport(
  path: string,
  range: { start: number; end: number },
  published: RenderStats,
  signal: AbortSignal,
): Promise<ExportChecks> {
  const unchanged = async () => {
    signal.throwIfAborted();
    const current = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!current) throw new Error("The exported file is no longer available.");
    if (!sameRender(published, current))
      throw new Error("The exported file changed during the check.");
  };
  await unchanged();
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg) throw new Error("FFmpeg is needed to check the export.");
  const raw = await runFfprobe(
    path,
    ["-show_entries", "stream=width,height", ...mediaStreamsArgs],
    signal,
  );
  const { av } = mediaClock(raw);
  const video = av.find((s) => s.codec_type === "video");
  const sound = av.find((s) => s.codec_type === "audio");
  const fps = [video?.avg_frame_rate, video?.r_frame_rate]
    .map((rate) => parseFps(rate ?? ""))
    .find((r) => r.ok);
  if (
    (sound && !sound.codec_name) ||
    !video?.codec_name ||
    !Number(video.width) ||
    !Number(video.height) ||
    !fps
  )
    throw new Error("Could not read the exported video stream.");
  const audioStart =
    sound &&
    (await firstSoundTime((args) => runFfprobe(path, args, signal), raw));
  const child = Bun.spawn(
    [
      ffmpeg,
      "-nostdin",
      "-v",
      "error",
      "-xerror",
      // This check can run alongside the next export. Keep its full-size
      // decoder small and write the small raw frames on one thread.
      "-threads",
      String(Math.min(4, Math.ceil(cpuBudget() / 4))),
      "-filter_threads",
      "1",
      ...localMediaInputOptions,
      "-i",
      path,
      "-map",
      "0:V:0",
      "-vf",
      `scale=${width}:${height}:flags=neighbor,format=gray`,
      "-fps_mode",
      "passthrough",
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "pipe", signal },
  );
  const [code, message, { frames, flashes, filled }] = await Promise.all([
    child.exited,
    diagnostics(child.stderr),
    scan(child.stdout, range.start),
  ]);
  await unchanged();
  if (code !== 0 || filled || !frames)
    throw new Error(message || "Could not decode the exported picture.");
  return {
    status: "complete",
    codec: video.codec_name,
    width: Number(video.width),
    height: Number(video.height),
    fps: fps.value,
    videoStart: Number.isFinite(Number(video.start_time))
      ? Number(video.start_time)
      : null,
    audio:
      sound && audioStart
        ? {
            codec: sound.codec_name!,
            start: secondsOf(audioStart.time),
            streamStart: Number.isFinite(Number(sound.start_time))
              ? Number(sound.start_time)
              : null,
          }
        : null,
    expectedFrames: range.end - range.start,
    frames,
    flashes,
  };
}
