import { cpus } from "node:os";

const GiB = 1024 ** 3;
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
  0.8 * GiB * Math.max(1, pixels / (1920 * 1080));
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
 * The render worker and the encoder of the captured frames. Within 1 GB at 1080p; at 4K the encoder
 * alone peaked at 2.3 GB for libx264, 2.8 GB for VP9 and 4.0 GB for ProRes 4444 (1.05 GB at
 * 1080p), with the worker's 0.25 GB beside it. Scaled by the frame's megapixels, rounded up.
 */
const encoderBytes = (outputPixels: number, prores: boolean) =>
  Math.max(1, ((prores ? 0.55 : 0.4) * outputPixels) / 1e6) * GiB;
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
 * counted at, and a 4K one 2.5 GB of 8 GB.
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
 * How many capture browsers an export can start, and how many source encoders run beside them,
 * without exhausting memory; or why it can't start. Short memory costs encoders before browsers,
 * down to one of each, so the export runs slower instead of being refused.
 */
export function planCaptureBrowsers({
  available,
  frames,
  sourcePixels = 0,
  outputPixels = 0,
  prores = false,
  closableWindow = false,
}: {
  available: number;
  frames: number;
  /** The frame size, when FFmpeg encodes source parts while the browsers capture. */
  sourcePixels?: number;
  /** The frame the export writes. */
  outputPixels?: number;
  /** The captured frames encode as ProRes 4444: a MOV, or the MOV a GIF is made from. */
  prores?: boolean;
  /** An agent started the export while an editor window is open, so it can start again without it. */
  closableWindow?: boolean;
}): { browsers: number; encoders: number } | { refusal: string } {
  const encoder = sourcePixels ? sourceEncoderBytes(sourcePixels) : 0;
  const capture =
    encoderBytes(outputPixels, prores) + cacheBytes(frames) + browserBytes;
  const needed = capture + encoder + smallestReserveBytes;
  if (available < needed)
    return {
      // Rounded apart, so the message never reads as asking for what is free.
      refusal: `This export needs about ${tenths(needed, Math.ceil)} GB of free memory and ${tenths(available, Math.floor)} GB is free. ${
        closableWindow && available + windowBytes >= needed
          ? "Close the Cutroom window and start it again. The export runs without the window."
          : "Close other apps and try again."
      }`,
    };
  const spare = available - capture - reserveBytes;
  const encoders = encoder
    ? Math.max(1, Math.min(PARALLEL_ENCODES, Math.floor(spare / encoder)))
    : PARALLEL_ENCODES;
  const further = Math.max(
    0,
    Math.floor(
      (spare - (encoder && encoders * encoder)) /
        (browserBytes * furtherBrowserShare),
    ),
  );
  return {
    browsers: Math.max(
      1,
      Math.min(Math.ceil(frames / framesPerBrowser), 1 + further),
    ),
    encoders,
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
  closableWindow,
}: {
  available: number;
  /** The longest title's frames. */
  frames: number;
  /** The frame size, which the title layers and the source parts share. */
  pixels: number;
  closableWindow?: boolean;
}): { browsers: number; overlap: boolean } | { refusal: string } {
  const plan = {
    available,
    frames,
    outputPixels: pixels,
    prores: true,
    closableWindow,
  };
  const first = planCaptureBrowsers(plan);
  if ("refusal" in first) return first;
  const beside = planCaptureBrowsers({ ...plan, sourcePixels: pixels });
  // Running both at once is more than the smallest export, so it keeps the full reserve.
  const roomy =
    "browsers" in
    planCaptureBrowsers({
      ...plan,
      available: available - (reserveBytes - smallestReserveBytes),
      sourcePixels: pixels,
    });
  return {
    browsers: first.browsers,
    overlap:
      roomy &&
      "browsers" in beside &&
      beside.browsers === first.browsers &&
      beside.encoders === PARALLEL_ENCODES,
  };
}
