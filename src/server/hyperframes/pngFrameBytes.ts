import { execFile } from "node:child_process";
import { pooled } from "../pooled.ts";

/** FFmpeg samples decoded at once, each about 100 MB at 1080p. */
const SAMPLERS = 4;
/** What a frame may take more than the largest of its clip's samples. */
const BUSIER = 1.25;

type Size = { width: number; height: number };
type Clip = Size & {
  path: string;
  /** Frames extracted. */
  count: number;
  /** A few of them, in seconds from the file's start. */
  samples: readonly number[];
};

const uncompressed = ({ width, height }: Size) => width * height * 3;

/**
 * About how many bytes one lossless frame of a video takes: the largest of the frames at
 * `samples`, written as frame extraction writes them (opaque RGB, compression level 1), with a
 * quarter more for frames busier than those. 3 bytes a pixel, a frame stored uncompressed, when
 * FFmpeg cannot read them.
 */
export async function pngFrameBytes(
  { path, samples, ...size }: Omit<Clip, "count">,
  signal?: AbortSignal,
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
        {
          encoding: "buffer",
          maxBuffer: 256 * 1024 ** 2,
          timeout: 20_000,
          killSignal: "SIGKILL",
          signal,
        },
        (error, stdout) =>
          error || !stdout.length ? reject(error) : resolve(stdout.length),
      ),
    );
  if (!samples.length) return uncompressed(size);
  return pooled(samples, sample, SAMPLERS).then(
    (sizes) => Math.max(...sizes) * BUSIER,
    () => {
      signal?.throwIfAborted();
      return uncompressed(size);
    },
  );
}

/**
 * Decides, one clip after another, whether each clip's lossless frames still fit in `space` bytes.
 * The first that don't are reported to `short`, with their size and the bytes left, and no clip
 * after them fits. FFmpeg samples clips only once the most their frames could take passes the space.
 */
export function losslessFrames(
  space: number,
  short: (bytes: number, left: number) => void,
  signal?: AbortSignal,
) {
  let left = space;
  let full = false;
  /** Clips that fit, counted at the most their frames could take. */
  const unmeasured: Clip[] = [];
  const most = (clip: Clip) => clip.count * uncompressed(clip) * BUSIER;
  const frameBytes = new Map<string, Promise<number>>();
  const measure = async (clip: Clip) => {
    const key = `${clip.path}\n${clip.samples.join(",")}`;
    const sampled = frameBytes.get(key) ?? pngFrameBytes(clip, signal);
    frameBytes.set(key, sampled);
    return clip.count * (await sampled);
  };
  const decide = async (clip: Clip) => {
    signal?.throwIfAborted();
    if (full) return false;
    while (most(clip) > left && unmeasured.length) {
      const earlier = unmeasured.shift()!;
      left += most(earlier) - (await measure(earlier));
    }
    if (most(clip) <= left) {
      left -= most(clip);
      unmeasured.push(clip);
      return true;
    }
    const bytes = await measure(clip);
    if (bytes > left) {
      full = true;
      short(bytes, left);
      return false;
    }
    left -= bytes;
    return true;
  };
  let queue: Promise<unknown> = Promise.resolve();
  return (clip: Clip) => {
    const decided = queue.then(() => decide(clip));
    queue = decided.catch(() => {});
    return decided;
  };
}
