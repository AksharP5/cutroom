// Added by Cutroom so a scene that draws its HTML into a canvas shows it as it is at the playhead after a seek.
import { CAPTURE_CANVAS_SELECTOR } from "../htmlInCanvas";
import { registerSeekCompletion } from "./adapters/seek-dispatch";
import { swallow } from "./diagnostics";
import type { RuntimeTimelineLike } from "./types";
import { awaitCanvasPaint } from "./vfx";

type Updating = {
  vars?: {
    onUpdate?: (...params: unknown[]) => unknown;
    onUpdateParams?: unknown[];
    callbackScope?: unknown;
  };
  parent?: Updating | null;
  startTime?: () => number;
  endTime?: () => number;
  time?: () => number;
};

function runsHere(animation: Updating): boolean {
  for (let at = animation; at.parent; at = at.parent) {
    const now = at.parent.time?.() ?? 0;
    if (now < (at.startTime?.() ?? 0) || now > (at.endTime?.() ?? Infinity)) return false;
  }
  return true;
}

/** The page's own canvases. An effect's canvas draws itself once its HTML is painted. */
function drawnCanvases(): HTMLCanvasElement[] {
  return [...document.querySelectorAll<HTMLCanvasElement>(CAPTURE_CANVAS_SELECTOR)].filter(
    (canvas) =>
      !canvas.matches(".hf-vfx-src, [data-hf-ignore]") &&
      canvas.checkVisibility({ visibilityProperty: true }),
  );
}

/**
 * `drawElementImage` draws HTML as Chrome last painted it, so what `onUpdate` draws during a seek is the HTML from
 * before it. Playing hides that, one frame behind. After a seek, this draws again once the new HTML is painted.
 */
export function redrawCanvasesOncePainted(timelines: Iterable<RuntimeTimelineLike>): void {
  const canvases = drawnCanvases();
  if (!canvases.length) return;
  const animations = new Set<Updating>();
  for (const timeline of timelines)
    for (const animation of [timeline, ...(timeline.getChildren?.(true, true, true) ?? [])])
      animations.add(animation as Updating);
  const updating = [...animations].filter(({ vars }) => typeof vars?.onUpdate === "function");
  if (!updating.length) return;
  const redraw = () => {
    for (const animation of updating) {
      if (!runsHere(animation)) continue;
      const { onUpdate, onUpdateParams, callbackScope } = animation.vars!;
      try {
        onUpdate!.apply(callbackScope ?? animation, onUpdateParams ?? []);
      } catch (error) {
        swallow("runtime.drawnCanvasSeek", error);
      }
    }
  };
  registerSeekCompletion(Promise.all(canvases.map(awaitCanvasPaint)).then(redraw), "canvas-paint");
}
