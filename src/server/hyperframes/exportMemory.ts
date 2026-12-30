import { availableParallelism } from "node:os";

const GiB = 1024 ** 3;
const HD_PIXELS = 1920 * 1080;
/** Encoder memory was measured up to this many threads. */
const MOST_THREADS = 16;
/** FFmpeg encodes an export runs at once, source parts or captured runs; x264 threads within each. */
export const PARALLEL_ENCODES = Math.max(
  1,
  Math.min(4, Math.floor(availableParallelism() / 4)),
);
/**
 * What one source-part encoder holds while frame capture runs beside it: four measured 3.0 GB
 * together at 1080p, each decoding up to four sources. Scaled by frame size, never below that.
 */
const sourceEncoderBytes = (pixels: number) =>
  0.8 * GiB * Math.max(1, pixels / HD_PIXELS);
/** Threads each source decodes on when FFmpeg's own number would not fit every encoder. */
const ROOMY_DECODE_THREADS = 4;
/** Threads each source decodes on when memory is short. */
const SHORT_DECODE_THREADS = 2;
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
export const framesPerBrowser = 75;

/**
 * One more browser drawing a scene without video, with its own render worker and encoder. Four of
 * them drawing 1080x1920 GSAP scenes held 1.7 GB together.
 */
const sceneBytes = (pixels: number) =>
  0.6 * GiB * Math.max(1, pixels / HD_PIXELS);

const tenths = (bytes: number, round: (value: number) => number) =>
  (round((bytes / GiB) * 10) / 10).toFixed(1);

type Machine = {
  available: number;
  /** The memory this computer has, free or not. */
  total?: number;
  /** An agent started the export while an editor window is open, so it can start again without it. */
  closableWindow?: boolean;
};

function refusal(
  needed: number,
  { available, total = Infinity, closableWindow }: Machine,
  hdFits: boolean,
) {
  // Rounded apart, so the message never reads as asking for what is free.
  const need = `This export needs about ${tenths(needed, Math.ceil)} GB of free memory and`;
  if (needed > total)
    return {
      refusal: `${need} this computer has ${tenths(total, Math.floor)} GB in all. ${
        hdFits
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

/** What the capture browsers hold, with their worker, encoder and frame cache. */
export function captureBytes({
  frames,
  outputPixels = 0,
  codec = "h264",
  threads = MOST_THREADS,
  browsers = 1,
}: {
  frames: number;
  outputPixels?: number;
  codec?: CaptureCodec;
  threads?: number;
  browsers?: number;
}) {
  return (
    encoderBytes(outputPixels, codec, Math.min(threads, MOST_THREADS)) +
    cacheBytes(frames) +
    browserBytes +
    (browsers - 1) * browserBytes * furtherBrowserShare
  );
}

/**
 * How many source parts encode at once, and on how many threads each source decodes, from the
 * sources the export really opens; or why it can't start. Short memory costs decoder threads first,
 * then encoders. A decoder holds pictures for every thread: a 4K 10-bit HEVC source took 0.25 GB on
 * 2 threads, 0.55 GB on 8 and 0.9 GB on 16, and two parts of eight ran an 8 GB machine out of memory.
 */
export function planSourceParts({
  beside = 0,
  parts,
  pictureBytes,
  outputPixels,
  threads,
  decodeThreads,
  ...machine
}: Machine & {
  /** Held by the capture that runs at the same time. */
  beside?: number;
  parts: number;
  /** One decoded picture from every source of the heaviest part. */
  pictureBytes: number;
  outputPixels: number;
  /** The threads each encoder runs. */
  threads: number;
  /** The threads FFmpeg decodes each source on when it isn't told. */
  decodeThreads: number;
}): { encoders: number; decodeThreads?: number } | { refusal: string } {
  const bytes = (decoding: number) =>
    (0.08 +
      (outputPixels / 1e6) *
        (0.148 + 0.008 * Math.min(threads, MOST_THREADS))) *
      GiB +
    pictureBytes * (7 + 2 * decoding);
  const room = machine.available - beside;
  const wanted = Math.min(PARALLEL_ENCODES, parts);
  const fitting = (decoding: number) =>
    Math.min(wanted, Math.floor((room - reserveBytes) / bytes(decoding)));
  if (fitting(decodeThreads) >= wanted) return { encoders: wanted };
  if (fitting(ROOMY_DECODE_THREADS) >= wanted)
    return {
      encoders: wanted,
      decodeThreads: Math.min(ROOMY_DECODE_THREADS, decodeThreads),
    };
  for (const decoding of [SHORT_DECODE_THREADS, 1])
    if (room >= bytes(decoding) + smallestReserveBytes)
      return {
        encoders: Math.max(1, fitting(decoding)),
        decodeThreads: Math.min(decoding, decodeThreads),
      };
  return refusal(beside + bytes(1) + smallestReserveBytes, machine, false);
}

/**
 * How many capture browsers an export can start, how many source encoders it runs, and whether
 * they run beside the browsers; or why it can't start. Short memory costs encoders before browsers,
 * down to one of each, and then encodes the source parts before the browsers start, so the export
 * runs slower instead of being refused.
 */
export function planCaptureBrowsers({
  frames,
  sourcePixels = 0,
  outputPixels = 0,
  codec = "h264",
  threads = MOST_THREADS,
  fitsHd = false,
  ...machine
}: Machine & {
  frames: number;
  /** The frame size, when FFmpeg encodes source parts as well. */
  sourcePixels?: number;
  /** The frame the export writes. */
  outputPixels?: number;
  /** What the captured frames encode as. */
  codec?: CaptureCodec;
  /** The threads each encoder runs. */
  threads?: number;
  /** The composition can be exported at 1080p instead. */
  fitsHd?: boolean;
}):
  | { browsers: number; encoders: number; overlap: boolean }
  | { refusal: string } {
  const { available, total = Infinity } = machine;
  const captureAt = (pixels: number) =>
    captureBytes({ frames, outputPixels: pixels, codec, threads });
  const capture = captureAt(outputPixels);
  const beside = sourcePixels ? sourceEncoderBytes(sourcePixels) : 0;
  const overlap = available >= capture + beside + smallestReserveBytes;
  const first =
    sourcePixels && !overlap
      ? firstSourceEncoderBytes(sourcePixels, Math.min(threads, MOST_THREADS))
      : 0;
  const needed = Math.max(capture, first) + smallestReserveBytes;
  if (available < needed)
    return refusal(
      needed,
      machine,
      fitsHd &&
        outputPixels > HD_PIXELS &&
        captureAt(HD_PIXELS) + smallestReserveBytes <= total,
    );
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
 * Browsers for an export's transparent title layers, how many draw scenes without video at once, and whether they capture while the source
 * parts encode rather than first. Beside the encode only when that costs them no browsers and the
 * encode none of its encoders: a title long enough to want more browsers than the encoders leave
 * memory for captures faster first, with nothing to encode meanwhile. One 170 s title took 502 s beside the encode and 387 s first.
 */
export function planTitleCapture({
  available,
  frames,
  pixels,
  ...machine
}: Machine & {
  /** The longest title's frames. */
  frames: number;
  /** The frame size, which the title layers and the source parts share. */
  pixels: number;
  threads?: number;
  fitsHd?: boolean;
}):
  | { browsers: number; sceneBrowsers: number; overlap: boolean }
  | { refusal: string } {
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
  const overlap =
    "overlap" in roomy &&
    roomy.overlap &&
    "browsers" in beside &&
    beside.browsers === first.browsers &&
    beside.encoders === PARALLEL_ENCODES;
  const room =
    available -
    captureBytes({ ...plan, browsers: 1 }) -
    (overlap ? PARALLEL_ENCODES * sourceEncoderBytes(pixels) : 0) -
    reserveBytes;
  return {
    browsers: first.browsers,
    sceneBrowsers: Math.max(
      first.browsers,
      Math.min(PARALLEL_ENCODES, 1 + Math.floor(room / sceneBytes(pixels))),
    ),
    overlap,
  };
}
