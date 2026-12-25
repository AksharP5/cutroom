import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runFfmpeg, runFfprobe } from "@hyperframes/engine";
import type { Fps } from "../../shared/timeline/schema.ts";
import { ExportStageError } from "./renderFailure.ts";

/**
 * The frames an overlay is captured at. With `holds`, each of those stands until the next, so the
 * rest are neither captured nor stored.
 */
export function capturedFrames({
  start,
  end,
  holds,
}: {
  start: number;
  end: number;
  holds?: number[];
}) {
  if (!holds) return Array.from({ length: end - start }, (_, at) => start + at);
  const inside = holds.filter((frame) => frame > start && frame < end);
  return [...new Set([start, ...inside])].sort((a, b) => a - b);
}

/**
 * Gives each sample its place on the timeline. ProRes frames are independent packets, so this needs
 * no second encode. `repeat` fills every held frame with a copy of its sample, for a file that
 * leaves Cutroom; without it each sample is stored once and lasts until the next.
 */
export async function holdProRes({
  samples,
  directory,
  output,
  frames,
  end,
  fps,
  repeat,
  signal,
}: {
  samples: string;
  directory: string;
  output: string;
  frames: number[];
  end: number;
  fps: Fps;
  repeat: boolean;
  signal: AbortSignal;
}) {
  const run = async (args: string[]) => {
    const result = await runFfmpeg(["-nostdin", "-v", "error", ...args], {
      signal,
    });
    signal.throwIfAborted();
    if (!result.success)
      throw new ExportStageError("encode", new Error(result.stderr));
  };
  const timescale = String(fps.num);
  await run([
    "-i",
    samples,
    "-map",
    "0:v:0",
    "-c",
    "copy",
    "-f",
    "segment",
    "-segment_time",
    "0.000001",
    "-reset_timestamps",
    "1",
    "-segment_format_options",
    `video_track_timescale=${timescale}`,
    join(directory, "caption-%06d.mov"),
  ]);
  const playlist = join(directory, "captions.ffconcat");
  await writeFile(
    playlist,
    frames
      .map((frame, index) => {
        const file = `file caption-${String(index).padStart(6, "0")}.mov\n`;
        const held = (frames[index + 1] ?? end) - frame;
        return repeat
          ? file.repeat(held)
          : `${file}duration ${((held * fps.den) / fps.num).toFixed(6)}\n`;
      })
      .join(""),
  );
  // Concat probes each entry. MOV already has all the stream info, so don't
  // let those probes open a ProRes decoder for every held packet.
  await run([
    "-f",
    "concat",
    "-safe",
    "1",
    "-codec_whitelist",
    "rawvideo",
    "-i",
    playlist,
    "-map",
    "0:v:0",
    "-c",
    "copy",
    "-bsf:v",
    // The list's durations are in microseconds, so each time is put back on its frame.
    repeat
      ? `setts=pts=N*${fps.den}:dts=N*${fps.den}:duration=${fps.den}`
      : `setts=ts=round(PTS/${fps.den})*${fps.den}:duration=${fps.den}`,
    "-video_track_timescale",
    timescale,
    output,
  ]);
  const count = await runFfprobe(
    output,
    [
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=nb_frames",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
    ],
    signal,
  );
  if (Number(count) !== (repeat ? end - frames[0]! : frames.length))
    throw new ExportStageError(
      "encode",
      new Error("The caption layer has the wrong frame count."),
    );
}
