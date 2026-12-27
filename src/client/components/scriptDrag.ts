import { dragScrollSpeed } from "../timeline/math";

/** Keep extending a held selection as new words pass under the pointer. */
export function followWordDrag(
  list: HTMLElement,
  from: number,
  pointAt: (node: EventTarget | null) => boolean,
) {
  const pane = list.closest<HTMLElement>(".notebook-content")!;
  let x = 0;
  let y = 0;
  let frame = 0;
  let last = 0;
  // In the space after a short line, the nearest caret belongs to its last word.
  function visit(hit: EventTarget | null, y: number) {
    if (
      hit instanceof Element &&
      hit.matches(".script-run, .transcript-sentence p")
    ) {
      const node = document.caretPositionFromPoint?.(x, y)?.offsetNode;
      const near = node instanceof Element ? node : node?.parentElement;
      if (near && hit.contains(near)) return pointAt(near);
    }
    return pointAt(hit);
  }
  const step = (now: number) => {
    frame = 0;
    const {
      left,
      right,
      bottom: top,
    } = list.previousElementSibling!.getBoundingClientRect();
    const { top: bottom } = list.nextElementSibling!.getBoundingClientRect();
    if (x < left || x >= right || bottom <= top) return;
    // About half a line. Reading the last full line should not start a scroll.
    const at = Math.max(top, Math.min(y, bottom));
    const speed = dragScrollSpeed(at - top, from - top, bottom - top, 12);
    if (!speed) return;
    const before = pane.scrollTop;
    const seconds = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
    pane.scrollTop +=
      Math.sign(speed) * Math.max(1, Math.round(Math.abs(speed) * seconds));
    if (pane.scrollTop === before) return;
    const row = Math.max(top + 1, Math.min(y, bottom - 1));
    if (!visit(document.elementFromPoint(x, row), row)) return;
    last = now;
    frame = requestAnimationFrame(step);
  };
  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  return {
    move(event: MouseEvent) {
      x = event.clientX;
      y = event.clientY;
      if (!visit(event.target, y)) return stop();
      if (frame || event.type === "mouseup") return;
      last = 0;
      frame = requestAnimationFrame(step);
    },
    stop,
  };
}
