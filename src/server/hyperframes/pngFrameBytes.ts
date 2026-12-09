import { execFile } from "node:child_process";

/**
 * About how many bytes one lossless frame of a video takes: the largest of the frames at
 * `samples` (seconds from its start), written as frame extraction writes them (opaque RGB,
 * compression level 1), with a quarter more for frames busier than those. 3 bytes a pixel, a
 * frame stored uncompressed, when FFmpeg cannot read them.
 */
export async function pngFrameBytes(
  path: string,
  metadata: { width: number; height: number },
  samples: readonly number[],
) {
  const sample = (seconds: number) =>
    new Promise<number>((resolve, reject) =>
      execFile(
        "ffmpeg",
        [
          ...["-v", "error", "-nostdin", "-ss", seconds.toFixed(3), "-i", path],
          ...["-frames:v", "1", "-vf"],
          "scale=flags=accurate_rnd+full_chroma_int,format=rgb24",
          ...["-c:v", "png", "-compression_level", "1"],
          ...["-f", "image2pipe", "-"],
        ],
        { encoding: "buffer", maxBuffer: 256 * 1024 ** 2, timeout: 20_000 },
        (error, stdout) =>
          error || !stdout.length ? reject(error) : resolve(stdout.length),
      ),
    );
  const uncompressed = metadata.width * metadata.height * 3;
  if (!samples.length) return uncompressed;
  return Promise.all(samples.map(sample)).then(
    (sizes) => Math.max(...sizes) * 1.25,
    () => uncompressed,
  );
}
