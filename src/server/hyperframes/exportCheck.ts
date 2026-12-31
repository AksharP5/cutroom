import { lstat, mkdtempDisposable, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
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

/**
 * Finds single frames that stand out: one that differs from two similar
 * neighbours, or one alone between two shots that are otherwise still.
 */
async function scan(stream: ReadableStream<Uint8Array>, start: number) {
  let left = new Uint8Array(pixels);
  let middle = new Uint8Array(pixels);
  let right = new Uint8Array(pixels);
  let filled = 0;
  let frames = 0;
  let earlier: number[] = [];
  let previous: number[] = [];
  let between: { jump: number; before: number }[] = [];
  const flashes: number[] = [];
  const shots: { frame: number; jump: number }[] = [];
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
      const shot = Math.max(
        0,
        ...between.map(({ jump, before }, part) =>
          Math.max(before, adjacent[part]!) <= jump / 8 ? jump : 0,
        ),
      );
      if (shot) shots.push({ frame: start + frames - 2, jump: shot });
      between = [];
      if (frames >= 2 && jumps.some((jump) => jump >= 12)) {
        const apart = differences(left, right);
        // A split screen can flash in one half alone.
        if (
          jumps.some(
            (jump, part) => jump >= 12 && apart[part]! <= Math.min(8, jump / 3),
          )
        )
          flashes.push(start + frames - 1);
        else if (frames >= 3)
          between = jumps.map((jump, part) => ({
            before: earlier[part]!,
            // Halfway through one movement, the two changes add up instead.
            jump:
              jump >= 12 &&
              apart[part]! <= 0.7 * (previous[part]! + adjacent[part]!)
                ? jump
                : 0,
          }));
      }
      [left, middle, right] = [middle, right, left];
      earlier = previous;
      previous = adjacent;
      filled = 0;
      frames++;
    }
  }
  // An animation that moves in steps looks the same, but repeats within half a second.
  const alone = shots.filter(
    ({ frame, jump }) =>
      jump >= 24 &&
      !shots.some(
        (other) => other.frame !== frame && Math.abs(other.frame - frame) <= 15,
      ),
  );
  return {
    frames,
    flashes: [...flashes, ...alone.map(({ frame }) => frame)].sort(
      (a, b) => a - b,
    ),
    filled,
  };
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
  // Check the published file's identity at its real path, but give FFmpeg a literal name.
  await using folder = path.includes("%")
    ? await mkdtempDisposable(join(tmpdir(), "cutroom-check-"))
    : null;
  const input = folder ? join(folder.path, `video${extname(path)}`) : path;
  if (folder) await symlink(path, input);
  const raw = await runFfprobe(
    input,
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
    (await firstSoundTime((args) => runFfprobe(input, args, signal), {
      streams: raw,
    }));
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
      input,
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
