import { create } from "zustand";

const SETTING = "cutroom.footagePipeline";

export interface PipelineStill {
  revision: string;
  frame: number;
}

/**
 * A browser that can draw HTML into a canvas grades the whole frame the way export does. Bun's
 * tests import this module without a DOM, where no canvas exists.
 */
export const drawsHtml =
  typeof CanvasRenderingContext2D !== "undefined" &&
  typeof Reflect.get(CanvasRenderingContext2D.prototype, "drawElementImage") ===
    "function" &&
  typeof Reflect.get(HTMLCanvasElement.prototype, "requestPaint") ===
    "function";

/**
 * The viewer's footage pipeline. Settings can turn it off. While `active`, the
 * pipeline draws the video clips in `drawn` beneath the preview, and the preview draws the rest.
 * `htmlUngraded`: the adjustments on the shown frame that grade its footage while titles or images
 * beneath them show ungraded, since only a browser that `drawsHtml` can grade those.
 */
export const usePipeline = create(() => ({
  enabled: localStorage.getItem(SETTING) !== "false",
  active: false,
  /** Why the pipeline last stopped drawing, until it draws again. */
  stopped: null as string | null,
  fallback: null as PipelineStill | "unavailable" | null,
  htmlUngraded: [] as readonly string[],
  drawn: [] as readonly string[],
  native: [] as readonly string[],
  /** The next frame, close ahead, from which the preview draws the footage itself again. */
  handsBackAt: null as number | null,
  /** Width over height of each clip's footage, as last drawn. */
  shapes: {} as Readonly<Record<string, number>>,
  sourceRefusals: {} as Readonly<Record<string, string>>,
}));
usePipeline.subscribe(({ enabled }, previous) => {
  if (enabled !== previous.enabled)
    localStorage.setItem(SETTING, String(enabled));
});
