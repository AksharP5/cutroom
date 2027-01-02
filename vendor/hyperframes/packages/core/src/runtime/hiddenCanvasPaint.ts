// Added by Cutroom so a scene that draws its HTML into a canvas as the page loads can do so before it shows.
import { CAPTURE_CANVAS_SELECTOR } from "../htmlInCanvas";
import { layOutInHiddenClip } from "./timedClipHide";

const UNSEEN = [
  ["visibility", "visible"],
  ["opacity", "0"],
] as const;

/**
 * Chrome keeps no picture of hidden content, so a canvas asked to paint while its scene waits would throw
 * on `drawElementImage`, and the scene would stay empty. Its paint is held until the content is laid out unseen.
 */
export function paintHiddenCanvases(): () => void {
  const unseen = new Map<HTMLCanvasElement, () => void>();
  const onPaint = (event: Event) => {
    const canvas = event.target;
    if (!(canvas instanceof HTMLCanvasElement) || !canvas.matches(CAPTURE_CANVAS_SELECTOR)) return;
    const restore = unseen.get(canvas);
    if (restore) {
      unseen.delete(canvas);
      queueMicrotask(restore);
      return;
    }
    if (getComputedStyle(canvas).visibility !== "hidden" || !("requestPaint" in canvas)) return;
    event.stopImmediatePropagation();
    const { style } = canvas;
    const own = UNSEEN.map(
      ([name]) => [style.getPropertyValue(name), style.getPropertyPriority(name)] as const,
    );
    for (const [name, value] of UNSEEN) style.setProperty(name, value, "important");
    const hideContentsAgain = layOutInHiddenClip(canvas);
    unseen.set(canvas, () => {
      hideContentsAgain();
      UNSEEN.forEach(([name, value], i) => {
        // Its clip may have come up since, and been shown.
        if (style.getPropertyValue(name) === value) style.setProperty(name, ...own[i]!);
      });
    });
    (canvas as HTMLCanvasElement & { requestPaint: () => void }).requestPaint();
  };
  window.addEventListener("paint", onPaint, true);
  return () => window.removeEventListener("paint", onPaint, true);
}
