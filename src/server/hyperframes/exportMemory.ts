import { cpus } from "node:os";

const GiB = 1024 ** 3;
const HD_PIXELS = 1920 * 1080;
/** Encoder memory was measured up to this many threads. */
const MOST_THREADS = 16;
/** FFmpeg encodes an export runs at once, source parts or captured runs; x264 threads within each. */
export const PARALLEL_ENCODES = Math.max(
  1,
  Math.min(4, Math.floor(cpus().length / 4)),
);
/**
 * What one source-part encoder holds while frame capture runs beside it: four measured 3.0 GB
 * together at 1080p, each decoding up to four sources. Scaled by frame size, never below that.
 */
const sourceEncoderBytes = (pixels: number) =>
  0.8 * GiB * Math.max(1, pixels / HD_PIXELS);
/** Threads each source decodes on when the source parts encode before the capture. */
export const FIRST_DECODE_THREADS = 2;
/**
 * One source-part encoder running before the browsers start, with the render worker. A part opens
 * up to eight sources, and eight 10-bit 4K HEVC ones on two threads each peaked at 3.0 GB with
 * x264 on 2 threads, 3.7 GB on 8 and 4.0 GB on 16.
 */
const firstSourceEncoderBytes = (pixels: number, threads: number) =>
  (0.75 + 0.03 * threads) * GiB * Math.max(1, pixels / HD_PIXELS);
/**
 * One capture browser. Its videos draw extracted frames and never load their sources, so it holds
 * the same however many clips the document has.
 */
const browserBytes = 1.25 * GiB;
/**
 * Each further browser counts double: two browsers on 280 clips had passed 2.2 times one
 * browser's memory, and were still climbing, when they were stopped.
 */
const furtherBrowserShare = 2;
/**
 * The render worker and the encoder of the captured frames, in GiB per megapixel. libx264 and
 * ProRes 4444 hold frames for every thread they run: at 4K libx264 peaked at 1.1 GB on 2 threads,
 * 1.5 GB on 8 and 2.0 GB on 16, and ProRes at 0.5, 1.7 and 2.8 GB. VP9 held 2.1 GB on 2 threads
 * and 3.0 GB on 16. The worker's 0.25 GB runs beside it. Never below 1 GB, which covers 1080p.
 */
const encoderBytes = (
  outputPixels: number,
  codec: CaptureCodec,
  threads: number,
) => {
  const perMegapixel = {
    h264: 0.14 + 0.01625 * threads,
    prores: 0.06 + 0.030625 * threads,
    vp9: 0.4,
  }[codec];
  return Math.max(1, (perMegapixel * outputPixels) / 1e6) * GiB;
};
/** ProRes for a MOV, or the MOV a GIF is made from; VP9 for WebM. */
export type CaptureCodec = "h264" | "prores" | "vp9";
/**
 * HyperFrames' cache of extracted frames. A marked or partly captured export keeps them at the
 * footage's own size, so 4K footage would fill the 1.5 GB it allows by default. Frames are drawn in
 * order and rarely again, so a smaller cache costs no time.
 */
export const FRAME_CACHE_MB = 256;
/** That cache, and as much again for the frames being read. */
const cacheBytes = (frames: number) =>
  Math.min((2 * FRAME_CACHE_MB) / 1024, frames / 1024) * GiB;
/**
 * Left free for the editor, the desktop and everything else running before an export takes more
 * than one browser and one encoder.
 */
const reserveBytes = 2 * GiB;
/**
 * Left free by the smallest export, one browser and one encoder. The costs above already leave
 * room: on an 8 GB machine with the editor open, 1080p exports took 1.5 GB of the 3.6 GB they are
 * counted at.
 */
const smallestReserveBytes = 0.5 * GiB;
/** What closing an editor window gives back, at least. */
const windowBytes = 0.5 * GiB;
/**
 * Below about 75 frames each, more browsers only add startup time and memory: a 150-frame range
 * took 16 s with 2, 3 or 6 browsers, and 24 s with one.
 */
const framesPerBrowser = 75;

const tenths = (bytes: number, round: (value: number) => number) =>
  (round((bytes / GiB) * 10) / 10).toFixed(1);

/**
 * How many capture browsers an export can start, how many source encoders it runs, and whether
 * they run beside the browsers; or why it can't start. Short memory costs encoders before browsers,
 * down to one of each, and then encodes the source parts before the browsers start, so the export
 * runs slower instead of being refused.
 */
export function planCaptureBrowsers({
  available,
  total = Infinity,
  frames,
  sourcePixels = 0,
  outputPixels = 0,
  codec = "h264",
  threads = MOST_THREADS,
  closableWindow = false,
  fitsHd = false,
}: {
  available: number;
  /** The memory this computer has, free or not. */
  total?: number;
  frames: number;
  /** The frame size, when FFmpeg encodes source parts as well. */
  sourcePixels?: number;
  /** The frame the export writes. */
  outputPixels?: number;
  /** What the captured frames encode as. */
  codec?: CaptureCodec;
  /** The threads each encoder runs. */
  threads?: number;
  /** An agent started the export while an editor window is open, so it can start again without it. */
  closableWindow?: boolean;
  /** The composition can be exported at 1080p instead. */
  fitsHd?: boolean;
}):
  | { browsers: number; encoders: number; overlap: boolean }
  | { refusal: string } {
  const encoderThreads = Math.min(threads, MOST_THREADS);
  const captureAt = (pixels: number) =>
    encoderBytes(pixels, codec, encoderThreads) +
    cacheBytes(frames) +
    browserBytes;
  const capture = captureAt(outputPixels);
  const beside = sourcePixels ? sourceEncoderBytes(sourcePixels) : 0;
  const overlap = available >= capture + beside + smallestReserveBytes;
  const first =
    sourcePixels && !overlap
      ? firstSourceEncoderBytes(sourcePixels, encoderThreads)
      : 0;
  const needed = Math.max(capture, first) + smallestReserveBytes;
  if (available < needed) {
    // Rounded apart, so the message never reads as asking for what is free.
    const need = `This export needs about ${tenths(needed, Math.ceil)} GB of free memory and`;
    if (needed > total)
      return {
        refusal: `${need} this computer has ${tenths(total, Math.floor)} GB in all. ${
          fitsHd &&
          outputPixels > HD_PIXELS &&
          captureAt(HD_PIXELS) + smallestReserveBytes <= total
            ? "Export it at 1080p instead."
            : "Export it on a computer with more memory."
        }`,
      };
    return {
      refusal: `${need} ${tenths(available, Math.floor)} GB is free. ${
        closableWindow && available + windowBytes >= needed
          ? "Close the Cutroom window and start it again. The export runs without the window."
          : "Close other apps and try again."
      }`,
    };
  }
  const spare = available - capture - reserveBytes;
  const encoder = first || beside;
  const encoders = encoder
    ? Math.max(
        1,
        Math.min(
          PARALLEL_ENCODES,
          Math.floor((first ? available - reserveBytes : spare) / encoder),
        ),
      )
    : PARALLEL_ENCODES;
  const further = Math.max(
    0,
    Math.floor(
      (spare - (overlap ? encoders * beside : 0)) /
        (browserBytes * furtherBrowserShare),
    ),
  );
  return {
    browsers: Math.max(
      1,
      Math.min(Math.ceil(frames / framesPerBrowser), 1 + further),
    ),
    encoders,
    overlap,
  };
}

/**
 * Browsers for an export's transparent title layers, and whether they capture while the source
 * parts encode rather than first. Beside the encode only when that costs them no browsers and the
 * encode none of its encoders: a title long enough to want more browsers than the encoders leave
 * memory for captures faster first, with nothing to encode meanwhile. One 170 s title took 502 s beside the encode and 387 s first.
 */
export function planTitleCapture({
  available,
  frames,
  pixels,
  ...machine
}: {
  available: number;
  total?: number;
  /** The longest title's frames. */
  frames: number;
  /** The frame size, which the title layers and the source parts share. */
  pixels: number;
  threads?: number;
  closableWindow?: boolean;
  fitsHd?: boolean;
}): { browsers: number; overlap: boolean } | { refusal: string } {
  const plan = {
    ...machine,
    available,
    frames,
    outputPixels: pixels,
    codec: "prores" as const,
  };
  const first = planCaptureBrowsers(plan);
  if ("refusal" in first) return first;
  const beside = planCaptureBrowsers({ ...plan, sourcePixels: pixels });
  // Running both at once is more than the smallest export, so it keeps the full reserve.
  const roomy = planCaptureBrowsers({
    ...plan,
    available: available - (reserveBytes - smallestReserveBytes),
    sourcePixels: pixels,
  });
  return {
    browsers: first.browsers,
    overlap:
      "overlap" in roomy &&
      roomy.overlap &&
      "browsers" in beside &&
      beside.browsers === first.browsers &&
      beside.encoders === PARALLEL_ENCODES,
  };
}
