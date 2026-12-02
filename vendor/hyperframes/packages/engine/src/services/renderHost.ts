// Added by Cutroom, so an application that embeds the engine supplies its parts of a render.
import type { RateSpec } from "@hyperframes/core";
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
}

let host: RenderHost = {};

export const renderHost = (): RenderHost => host;

export function setRenderHost(next: RenderHost) {
  host = next;
}
