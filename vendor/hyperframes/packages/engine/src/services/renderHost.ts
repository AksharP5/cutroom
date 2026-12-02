// Added by Cutroom, so an application that embeds the engine supplies its parts of a render.
import type { Fps, RateSpec } from "@hyperframes/core";
import type { Page } from "puppeteer-core";
import type { VideoMetadata } from "../utils/ffprobe.js";
import type { AudioRampRun } from "./audioMixer.types.js";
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
  /** Keeps full chroma in intermediate JPEG frames, which otherwise subsample it to 4:2:0. */
  fullChromaJpeg?: boolean;
  /** The host prunes the extraction cache itself, so a render never sweeps it. */
  prunesExtractionCache?: boolean;
  /** The file a video's extracted frames are cached under, in place of `videoPath` itself. */
  extractionCacheSource?: (videoPath: string) => string;
}

let host: RenderHost = {};

export const renderHost = (): RenderHost => host;

export function setRenderHost(next: RenderHost) {
  host = next;
}
