import { execFile } from "node:child_process";

/**
 * About how many bytes one lossless frame of a video takes: the largest of three frames across
 * it, written as frame extraction writes them (opaque RGB, compression level 1), with a quarter
 * more for frames busier than those. 3 bytes a pixel, a frame stored uncompressed, when FFmpeg
 * cannot read it.
 */
export async function pngFrameBytes(
  path: string,
  metadata: { durationSeconds: number; width: number; height: number },
) {
  const sample = (seconds: number) =>
    new Promise<number>((resolve, reject) =>
      execFile(
        "ffmpeg",
        [
          ...["-v", "error", "-nostdin", "-ss", seconds.toFixed(3), "-i", path],
          ...["-frames:v", "1", "-vf"],
          "scale=flags=accurate_rnd+full_chroma_int,format=rgb24",
          ...[
            "-c:v",
            "png",
            "-compression_level",
            "1",
            "-f",
            "image2pipe",
            "-",
          ],
        ],
        { encoding: "buffer", maxBuffer: 256 * 1024 ** 2, timeout: 20_000 },
        (error, stdout) =>
          error || !stdout.length ? reject(error) : resolve(stdout.length),
      ),
    );
  return Promise.all(
    [0.25, 0.5, 0.75].map((at) => sample(at * metadata.durationSeconds)),
  ).then(
    (sizes) => Math.max(...sizes) * 1.25,
    () => metadata.width * metadata.height * 3,
  );
}
