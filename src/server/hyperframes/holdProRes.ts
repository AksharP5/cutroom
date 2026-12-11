import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runFfmpeg, runFfprobe } from "@hyperframes/engine";
import type { Fps } from "../../shared/timeline/schema.ts";
import { ExportStageError } from "./renderFailure.ts";

/** ProRes frames are independent packets, so holds need no second encode. */
export async function holdProRes({
  samples,
  directory,
  output,
  frames,
  end,
  fps,
  signal,
}: {
  samples: string;
  directory: string;
  output: string;
  frames: number[];
  end: number;
  fps: Fps;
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
      .map((frame, index) =>
        `file caption-${String(index).padStart(6, "0")}.mov\n`.repeat(
          (frames[index + 1] ?? end) - frame,
        ),
      )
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
    `setts=pts=N*${fps.den}:dts=N*${fps.den}:duration=${fps.den}`,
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
  if (Number(count) !== end - frames[0]!)
    throw new ExportStageError(
      "encode",
      new Error("The caption layer has the wrong frame count."),
    );
}
