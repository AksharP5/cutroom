// Added by Cutroom, so an application that embeds the engine supplies its parts of a render.
import type { Fps, RateSpec } from "@hyperframes/core";
import type { Page } from "puppeteer-core";
import type { VideoMetadata } from "../utils/ffprobe.js";
import type { AudioElement, AudioRampRun } from "./audioMixer.types.js";
import type { VideoElement } from "./videoFrameExtractor.js";

/** The extracted picture each composition frame from `first` draws, or null where it draws none. */
export interface PictureLookup {
  first: number;
  fps: Fps;
  slots: (number | null)[];
}

/** The source pictures a video draws, planned by the host, and how to decode them. */
export interface PicturePlan {
  lookup: PictureLookup;
  /** How many distinct pictures `extract` writes, numbered from 1. */
  count: number;
  /** Identifies the planned pictures in the extraction cache. */
  cacheKey: string;
  /** Source seconds of a few planned pictures spread through them, where a host can sample them. */
  samples: readonly number[];
  /** Decodes every planned picture once, through the extractor's filters and encoder. */
  extract: (input: {
    decodeArgs: string[];
    filters: string[];
    encodeArgs: string[];
    signal?: AbortSignal;
    timeout: number;
    done: (count: number) => void;
  }) => Promise<void>;
}

/** The stage a render is in, for machines; capture and encode count frames, assemble seconds. */
export type RenderStageCode =
  | "compile"
  | "extract_video"
  | "process_audio"
  | "start_browsers"
  | "capture"
  | "encode"
  | "assemble";

export interface RenderStageProgress {
  code: RenderStageCode;
  done?: number;
  total?: number;
}

export interface RenderProgress {
  progress: number;
  currentStage: string;
  stageProgress?: RenderStageProgress;
}

export type AudioProgress = (step: "prepare" | "mix" | "check", done: number, total: number) => void;

interface FrameRange {
  startFrame: number;
  endFrame: number;
}

export interface ChunkEncode {
  job: RenderProgress & { totalFrames?: number; config: { useGpu?: boolean } };
  preset: { preset: string };
  effectiveQuality: number;
  framesDir: string;
  outputPath: string;
  videoOnlyPath: string;
  gopSize?: number;
  chunkedEncodeSize: number;
  captureImageFormat?: string;
}

interface SpanAudioPlan {
  composition: { audios: AudioElement[]; masterFxChain?: string };
  totalFrames: number;
  workDir: string;
  abortSignal?: AbortSignal;
}

interface SpanAudioStage {
  totalFrames: number;
  fps: Fps;
  audios: AudioElement[];
  keepDeliverySource: true;
  onProgress?: AudioProgress;
  /** Seconds of this mix whose loudness is measured; the whole mix when unset. */
  loudnessWindow?: { start: number; end: number };
}

export interface SpanDelivery {
  format: "mp4" | "mov" | "webm";
  parts: string[];
  videoPath: string;
  audioPath: string | null;
  outputPath: string;
  range: FrameRange;
  signal?: AbortSignal;
  stitchMp4: (parts: string[], outputPath: string) => Promise<void>;
}

/** Local marked exports: the host decides which frames to draw and how to deliver the sound. */
export interface RenderSpanHost {
  fps: Fps;
  scratchDir: string;
  deferVideoExtraction: boolean;
  /** The extractor supplies dimensions for scoped clips without browser measurement. */
  useSourceDimensions: boolean;
  includeProjectFile: (projectDir: string, relativePath: string) => Promise<boolean>;
  mixAudio: <Result extends { audioOutputPath: string; deliverySourcePath?: string }>(
    plan: SpanAudioPlan,
    run: (stage: SpanAudioStage) => Promise<Result>,
  ) => Promise<Result>;
  reportProgress: (progress: RenderProgress) => void;
  renderParts: (
    slices: (FrameRange & { index: number })[],
    range: FrameRange,
    capture: (
      slice: FrameRange & { index: number },
      range: FrameRange,
      index: number,
    ) => Promise<string>,
  ) => Promise<string[]>;
  capturesList: () => boolean;
  encodeCaptured: <Input extends ChunkEncode>(
    input: Input,
    encode: (input: Input) => Promise<unknown>,
    gopFor: (frames: number) => number,
  ) => Promise<unknown>;
  assemble: (input: SpanDelivery) => Promise<void>;
}

interface RenderMedia {
  videos: VideoElement[];
  audios: AudioElement[];
}

/**
 * What the application running a render supplies to the engine. Every member is optional, and the
 * engine behaves as published without it. A render process sets it once, before it renders.
 */
export interface RenderHost {
  /**
   * Writes a local element's ramped sound to `outputPath` in place of the mixer's own read: its
   * share of a ramp run the host prepared, or its rate lane stretched by the host. Resolving false
   * falls back to the mixer's read.
   */
  readRampAudio?: (read: {
    srcPath: string;
    outputPath: string;
    mediaStart: number;
    duration: number;
    playbackRate: RateSpec;
    rampRun?: AudioRampRun;
    signal?: AbortSignal;
    timeout: number;
  }) => Promise<boolean>;
  /** Adjusts the arguments every capture browser launches with. */
  browserArgs?: (args: string[]) => string[];
  /** Sets up each capture page as it opens, before it loads anything from `serverUrl`. */
  preparePage?: (page: Page, serverUrl: string) => Promise<void>;
  /** Runs once a frame has seeked and its grades have loaded, just before the page is captured. */
  beforeFrame?: (page: Page, time: number) => Promise<void>;
  /**
   * The composition frame that capture index `index` draws, when a render captures frames that
   * are not contiguous. Without it, index `i` draws frame `i`.
   */
  capturedFrame?: (index: number) => number;
  /**
   * Plans the source pictures a video's frames draw, so extraction decodes each one once and
   * frames look their picture up. Resolving null extracts the video's frames as published.
   */
  planPictures?: (
    video: VideoElement,
    videoPath: string,
    fps: Fps,
    timelineEnd: number | undefined,
    signal?: AbortSignal,
  ) => Promise<PicturePlan | null>;
  /** Each clip extracts its planned pictures into its own folder, even when another plans the same. */
  picturesPerClip?: boolean;
  /**
   * Colour filters for an SDR video's extracted frames, in place of the guess for an untagged
   * matrix. The `colorspace` conversions it returns become part of the extraction cache key.
   */
  sdrColourFilters?: (metadata: VideoMetadata) => string[];
  /** Draws every frame over the page's own background, even for an output that keeps alpha. */
  opaqueFrames?: boolean;
  /** Keeps full chroma in intermediate JPEG frames, which otherwise subsample it to 4:2:0. */
  fullChromaJpeg?: boolean;
  /**
   * The format a video's extracted frames take: PNG where the host needs them lossless. `samples`
   * are source seconds spread through the `count` frames extracted. Undefined keeps the render's
   * own choice.
   */
  videoFrameFormat?: (
    video: VideoElement,
    path: string,
    metadata: VideoMetadata,
    pictures: { count: number; samples: readonly number[] },
  ) => Promise<"png" | undefined>;
  /** The host prunes the extraction cache itself, so a render never sweeps it. */
  prunesExtractionCache?: boolean;
  /** The file a video's extracted frames are cached under, in place of `videoPath` itself. */
  extractionCacheSource?: (videoPath: string) => string;
  /** Rewrites an authored document before compiling it. */
  transformSource?: (path: string, read: () => string) => string;
  /** Rewrites a mounted file for the one host that mounts it. */
  transformMount?: (html: string, host: Element) => string;
  /** Rewrites the merged document before the producer localizes its media. */
  transformCompiledHtml?: (
    html: string,
    projectDir: string,
    entryFile: string,
    variables?: Record<string, unknown>,
  ) => string | Promise<string>;
  /** Adds scripts or styles to the verified runtime used for capture. */
  captureRuntime?: (source: string) => string;
  /** Reconciles authored tracks with media discovered by a browser probe. */
  finalizeMedia?: (
    before: { videos: VideoElement[]; audios?: AudioElement[] },
    after: RenderMedia,
    html: string,
    subCompositions: ReadonlyMap<string, string>,
  ) => void | Promise<void>;
  /** AAC bitrate in FFmpeg's `-b:a` form; 192k when unset. */
  aacBitrate?: string;
  /**
   * Loudness the audio stage gains its mix to before the true-peak limiter, and where it reports
   * what that took.
   */
  deliveryLoudness?: {
    targetLufs: number;
    applied: (gain: { gainDb: number; limitedDb: number }) => void;
  };
  /** Duration to fit the audio stage to on the host's sample grid. */
  audioDuration?: (frames: number, fps: Fps) => number;
  /** Resolves a capture request within one root. Null tries the next root. */
  resolveCaptureAsset?: (root: string, path: string) => Promise<string | Response | null>;
  captureHeaders?: (url: string) => Record<string, string>;
  span?: RenderSpanHost;
}

let host: RenderHost = {};

export const renderHost = (): RenderHost => host;

export function setRenderHost(next: RenderHost) {
  host = next;
}
