// Added by Cutroom, so an application that embeds the engine supplies its parts of a render.
import type { RateSpec } from "@hyperframes/core";
import type { Page } from "puppeteer-core";
import type { AudioRampRun } from "./audioMixer.types.js";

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
}

let host: RenderHost = {};

export const renderHost = (): RenderHost => host;

export function setRenderHost(next: RenderHost) {
  host = next;
}
