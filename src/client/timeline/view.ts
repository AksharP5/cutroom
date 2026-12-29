import type { Fps } from "../../shared/timeline/schema";
import type { TimelinePlace } from "../../shared/timeline/view";
import {
  clampPpf,
  dragScrollSpeed,
  fitPpf,
  frameAt,
  pageTarget,
  scrollForAnchor,
  settledScroll,
} from "./math";
import type { FrameRange } from "./math";
import { MEDIA_DRAG_TYPE } from "./mediaDrag";

/** The most one wheel event zooms, in wheel pixels. */
const WHEEL_STEP = 24;
/** Pixels left clear on each side of a range zoomed to. */
const RANGE_MARGIN = 24;

interface Extent {
  frames: number;
  fps: Fps;
  /** Something other than a title or an adjustment layer is on the timeline. */
  footage: boolean;
}
export interface ViewState {
  ppf: number;
  fit: number;
  fps: Fps;
  /** The browser's scroll offset. Converting frames back to pixels can shift a hit by one column. */
  scrollLeft: number;
  /** Fractional frames at the left and right edges of the visible lanes. */
  frames: FrameRange;
  /** Pixels of the track stack at the top and bottom edges. */
  rows: FrameRange;
}
export type TimelineViewport = ReturnType<typeof createViewport>;
/** A timeline's zoom and scroll; a fitted one fits again at its current length. */
export type ViewPlacement = Omit<TimelinePlace, "frame">;

/**
 * Owns zoom and scroll for one timeline. Pixels per frame is the `--ppf` property on `grid`, so
 * a zoom step is one property write plus the scroll offset that holds the anchor still. The
 * property is not inherited (see timeline.css), so the write restyles a handful of elements.
 *
 * Every zoom lands in one frame: the wheel, a pinch, a zoom key and Fit alike.
 *
 * `onChange` runs after every zoom, scroll and resize. With `flush` it must mount what the new
 * view shows before returning. `keyed` marks a zoom by key, slider or Fit, which the programme
 * rail shows by easing its window. `stretching` marks a wheel or pinch step whose clips are still
 * laid out for an earlier zoom: only what is outside the clip layer needs to follow it.
 */
export function createViewport(
  scroller: HTMLElement,
  grid: HTMLElement,
  header: HTMLElement,
  playhead: () => number,
  onChange: (flush: boolean, keyed?: boolean, stretching?: boolean) => void,
  onZoomGesture?: () => void,
) {
  let ppf = 0;
  let fit = 0;
  let fitted = true;
  /** A ripple preserves the zoom last established by Fit even when the current fit changes. */
  let fittedScale = 0;
  /**
   * Keep drawing dense clips on the canvas for two frames after leaving Fit or a wheel step
   * out. Mounting their boxes on each step took about 56 ms at 1,000 clips.
   */
  let leftFit = 0;
  let handoff = 0;
  /** The next change of width keeps the zoom: the mixer opening or closing beside the lanes. */
  let holding = false;
  let gesturing = false;
  let seenFootage = false;
  let extent: Extent = {
    frames: 0,
    fps: { num: 30, den: 1 },
    footage: false,
  };
  /** The scroller's offset, in the whole pixels it keeps. */
  let scroll = 0;
  /** The offset zooming works from, with its fraction. See `settledScroll`. */
  let exact = 0;
  let headWidth = 0;
  let headHeight = 0;
  let laneOrigin = 0;
  let laneTop = 0;
  let scrollerRight = Infinity;
  let scrollerBottom = Infinity;
  let width = 0;
  let height = 0;
  let top = 0;
  /** The scroll offsets last published to `onChange`, so matching browser scroll events do not re-notify. */
  let publishedScroll = 0;
  let publishedTop = 0;
  /**
   * During a wheel or pinch zoom the clips keep the layout they had, and their layer is scaled to
   * the new zoom; text, marks and the ruler follow the zoom itself. The clips are laid out again
   * when the zoom rests, or sooner once the stretch would show.
   */
  let stretched: { layer: HTMLElement; ppf: number } | null = null;
  let resting: ReturnType<typeof setTimeout> | undefined;
  const unstretch = () => {
    clearTimeout(resting);
    if (!stretched) return;
    stretched.layer.style.width = "";
    stretched.layer.style.transform = "";
    stretched.layer.style.willChange = "";
    stretched = null;
  };
  const notify = (flush: boolean, keyed?: boolean, stretching = false) => {
    publishedScroll = scroll;
    publishedTop = top;
    if (!stretching) unstretch();
    onChange(flush, keyed, stretching);
  };
  let wheel: number | null = null;
  /** The zoom Shift+Z left, to return to on the next press. */
  let beforeFit: number | null = null;
  /**
   * A stopped playhead the scroller could not reach. An edit that lengthens the timeline moves
   * the playhead to its new end before the grid has grown, so the view is owed that frame when
   * the longer timeline is measured.
   */
  let owed: number | null = null;
  /** Frames asked for past the end of the timeline as measured, brought into view once it grows. */
  let due: FrameRange | null = null;
  /**
   * A placed view keeps its place while the transport catches up: stopped follows still at the
   * playhead it was placed under, or at the frame it was left at, which the transport seeks to
   * next, do not move it. Reaching that frame, any other frame or playback ends this.
   */
  let placed: { playhead: number; frame: number } | null = null;

  const measureOrigin = () => {
    const box = scroller.getBoundingClientRect();
    laneOrigin = box.left + headWidth;
    laneTop = box.top + headHeight;
    scrollerRight = box.right;
    scrollerBottom = box.bottom;
  };
  const write = (next: number) => {
    if (next === fit) fittedScale = next;
    else if (next !== ppf) fittedScale = 0;
    ppf = next;
    grid.style.setProperty("--ppf", String(ppf));
  };
  /** Gives the clips back to their boxes now. Says whether the canvas still held them. */
  const release = () => {
    cancelAnimationFrame(handoff);
    handoff = 0;
    const held = leftFit !== 0;
    leftFit = 0;
    return held;
  };
  const holdCanvas = (scale: number) => {
    cancelAnimationFrame(handoff);
    leftFit = scale;
    handoff = requestAnimationFrame(() => {
      handoff = requestAnimationFrame(() => {
        if (wheel) return holdCanvas(scale);
        handoff = 0;
        leftFit = 0;
        notify(false, false, stretched !== null);
      });
    });
  };
  const scrollTo = (left: number) => {
    scroller.scrollLeft = left;
    scroll = scroller.scrollLeft;
    exact = settledScroll(left, scroll);
  };
  /** Keep the playhead still. Centre it if it is out of view, or centre an explicit selection. */
  function zoom(
    target: number,
    source: "key" | "wheel" | "direct",
    focus?: { frame: number; pixel: number },
  ) {
    if (source !== "wheel") onZoomGesture?.();
    // Fit is the widest zoom asked for. An edit that shortened the timeline can leave the
    // view wider than that, and zooming out from there stays where it is.
    const next = clampPpf(target, Math.min(fit, ppf));
    fitted = next === fit;
    const frame = focus?.frame ?? playhead();
    const at = scroller.scrollLeft;
    const x = frame * ppf - settledScroll(exact, at);
    const visible = x >= 0 && x < width;
    if (next === ppf && (next !== fit || at === 0)) {
      if (target > ppf && !visible) centre(frame);
      return;
    }
    const anchor = focus?.pixel ?? (visible ? x : width / 2);
    const left = next === fit ? 0 : scrollForAnchor(frame, anchor, next);
    const leaving =
      fittedScale ||
      leftFit ||
      (source === "wheel" && !gesturing && next < ppf ? fit : 0);
    const keyed = source === "key";
    const stretch =
      source === "wheel" && visible && !gesturing ? stretchFrom() : null;
    const scale = stretch && next / stretch.ppf;
    const stretching = !!scale && scale <= 1.5 && scale >= 0.8;
    write(next);
    if (
      leaving &&
      next !== fit &&
      (keyed || (source === "wheel" && !gesturing))
    )
      holdCanvas(leaving);
    else release();
    // Setting even an unchanged scroll offset would lay out the new zoom synchronously.
    if (left === at) {
      scroll = at;
      exact = at;
    } else scrollTo(left);
    if (stretching) {
      stretch.layer.style.transform = `scaleX(${scale})`;
      clearTimeout(resting);
      resting = setTimeout(() => notify(false), 120);
    }
    notify(false, keyed, stretching);
  }
  /** The clip layer, held at the size it was laid out at, and the zoom it was laid out for. */
  function stretchFrom() {
    if (stretched) return stretched;
    const layer = grid.querySelector<HTMLElement>(".tl-lanes .tl-scaled");
    if (!layer) return null;
    layer.style.width = `${layer.offsetWidth}px`;
    layer.style.willChange = "transform";
    stretched = { layer, ppf };
    return stretched;
  }

  /** Brings a frame to the middle of the view, or as near as the timeline's length allows. */
  function centre(frame: number) {
    scrollTo(frame * ppf - width / 2);
    owed = frame * ppf - scroll > width ? frame : null;
  }

  function onWheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.altKey) return;
    event.preventDefault();
    onZoomGesture?.();
    // Chromium reports a pinch as Ctrl+wheel steps of -100 * ln(scale), so this follows the
    // fingers exactly. A mouse wheel notch is 100 or more; capping it makes a notch about 1.27x.
    const delta = Math.max(
      -WHEEL_STEP,
      Math.min(WHEEL_STEP, event.deltaY || event.deltaX),
    );
    const factor = Math.exp(-delta / 100);
    if (wheel) {
      wheel *= factor;
      return;
    }
    wheel = factor;
    requestAnimationFrame(() => {
      if (!wheel) return;
      const target = ppf * wheel;
      wheel = null;
      if (!gesturing || pan) return zoom(target, "wheel");
      // Stay over the same frame even after the drag has scrolled past the playhead.
      const pixel = Math.max(0, Math.min(width, event.clientX - laneOrigin));
      const frame = (settledScroll(exact, scroller.scrollLeft) + pixel) / ppf;
      zoom(target, "wheel", { frame, pixel });
    });
  }
  function onScroll() {
    const nextScroll = scroller.scrollLeft;
    const nextTop = scroller.scrollTop;
    // Our own scrollTo updates the offset immediately. A wheel or scrollbar pan arrives here first.
    if (!gesturing && nextScroll !== scroll) pannedAway = true;
    scroll = nextScroll;
    top = nextTop;
    exact = settledScroll(exact, scroll);
    if (nextScroll === publishedScroll && nextTop === publishedTop) return;
    notify(false);
  }

  /**
   * A press or drag on the lanes or ruler holds the zoom through changes of the timeline's length,
   * and drops a pending wheel step. It ends with the press or drag itself, not window focus,
   * because a held drag keeps its pointer across a blur.
   */
  function gesture(active: boolean) {
    if (gesturing === active) return;
    gesturing = active;
    grid.toggleAttribute("data-gesturing", active);
    if (!active) return;
    wheel = null;
    // A press hits clip boxes, so they mount at once.
    if (release() || stretched) notify(false);
  }

  let pointer: number | null = null;
  let pan: { x: number; y: number | null; startLeft: number } | null = null;
  let pannedAway = false;
  let dragging = false;
  let external = false;
  const positions = (target: EventTarget | null) =>
    target instanceof Element && target.closest(".tl-lanes, .tl-ruler");
  const media = (event: DragEvent) =>
    event.dataTransfer?.types.some(
      (type) => type === MEDIA_DRAG_TYPE || type === "Files",
    );
  function onPan(event: PointerEvent) {
    if (!pan || pointer !== event.pointerId) return;
    // Releasing the wheel while another button is down sends a move instead of pointerup.
    if (!(event.buttons & 4)) {
      scroller.releasePointerCapture(event.pointerId);
      onPointerEnd(event);
      return;
    }
    // Move from the current zoom and carry fractional pointer travel into the next move.
    const dx = Math.round(pan.x - event.clientX);
    const dy = pan.y === null ? 0 : Math.round(pan.y - event.clientY);
    scroller.scrollBy(dx, dy);
    pan.x -= dx;
    if (pan.y !== null) pan.y -= dy;
  }
  function onPointerDown(event: PointerEvent) {
    if (event.button === 1 && event.target instanceof Element) {
      const surface = event.target.closest(".tl-ruler, .tl-scenes, .tl-lanes");
      if (!surface || pointer !== null || dragging) return;
      event.preventDefault();
      event.stopPropagation();
      scroller.setPointerCapture(event.pointerId);
      pan = {
        x: event.clientX,
        y: surface.matches(".tl-lanes") ? event.clientY : null,
        startLeft: scroller.scrollLeft,
      };
      scroller.toggleAttribute("data-panning", true);
      scroller.addEventListener("pointermove", onPan, { signal });
    } else {
      if (pan || !positions(event.target)) return;
      // A pan can be visible a frame before its scroll event. Use the position
      // under the pointer before the lanes decide between a trim and a move.
      onScroll();
      if (event.button !== 0) return;
    }
    pointer = event.pointerId;
    gesture(true);
  }
  function onPointerEnd(event: PointerEvent) {
    if (pointer !== event.pointerId) return;
    if (pan) {
      if (scroller.scrollLeft !== pan.startLeft) pannedAway = true;
      scroller.removeEventListener("pointermove", onPan);
      scroller.removeAttribute("data-panning");
      pan = null;
    }
    pointer = null;
    gesture(dragging);
  }
  function onDragStart(event: DragEvent) {
    if (!media(event)) return;
    dragging = true;
    gesture(true);
  }
  function onDragEnter(event: DragEvent) {
    if (dragging || !positions(event.target) || !media(event)) return;
    external = true;
    onDragStart(event);
  }
  function onDragEnd() {
    dragging = false;
    external = false;
    gesture(pointer !== null);
  }
  function onDragLeave(event: DragEvent) {
    if (!external) return;
    const box = scroller.getBoundingClientRect();
    if (
      event.clientX < box.left ||
      event.clientX >= box.right ||
      event.clientY < box.top ||
      event.clientY >= box.bottom
    )
      onDragEnd();
  }
  const resized = new ResizeObserver(() => measure(extent, true));
  const events = new AbortController();
  const { signal } = events;
  resized.observe(scroller);
  resized.observe(header);
  scroller.addEventListener("wheel", onWheel, { passive: false, signal });
  scroller.addEventListener("scroll", onScroll, { passive: true, signal });
  // Scrolling the lanes changes their contents, not the scroller's own left edge.
  window.addEventListener(
    "scroll",
    (event) => {
      if (
        event.target !== scroller &&
        event.target instanceof Node &&
        event.target.contains(scroller)
      )
        measureOrigin();
    },
    { capture: true, passive: true, signal },
  );
  scroller.addEventListener("pointerdown", onPointerDown, {
    capture: true,
    signal,
  });
  document.addEventListener("pointerup", onPointerEnd, { signal });
  document.addEventListener("pointercancel", onPointerEnd, { signal });
  document.addEventListener("lostpointercapture", onPointerEnd, { signal });
  document.addEventListener("dragstart", onDragStart, { signal });
  scroller.addEventListener("dragenter", onDragEnter, {
    capture: true,
    signal,
  });
  scroller.addEventListener("dragleave", onDragLeave, { signal });
  document.addEventListener("dragend", onDragEnd, { signal });
  document.addEventListener("drop", onDragEnd, { signal });

  /**
   * Takes the timeline's length and the room it has. The first measure fits the whole timeline,
   * and a fitted view stays fitted when only its width changes. Zoom out for the first footage
   * on this timeline. Deleting the last clip and undoing it keeps the user's zoom.
   */
  function measure(next: Extent, resized = false) {
    const opened = ppf === 0;
    const sameLength = next.frames === extent.frames;
    const first = !opened && next.footage && !seenFootage;
    seenFootage ||= next.footage;
    extent = next;
    // At the origin, a changed length cannot clamp the scroll. The size observer
    // supplies the viewport geometry without laying out every clip during an edit.
    const measureSize = opened || resized || holding;
    if (measureSize) {
      const box = header.getBoundingClientRect();
      headWidth = box.width;
      headHeight = box.height;
      measureOrigin();
    }
    if (measureSize || scroll || top) {
      width = scroller.clientWidth - headWidth;
      height = scroller.clientHeight;
      top = scroller.scrollTop;
      scroll = scroller.scrollLeft;
      exact = settledScroll(exact, scroll);
      grid.style.setProperty("--view", `${width}px`);
    }
    fit = fitPpf(extent.frames, width, extent.fps);
    if (opened || (fitted && sameLength && !gesturing && !holding)) write(fit);
    else if (first && fit < ppf) {
      write(fit);
      scrollTo(0);
    }
    // A held view keeps whether it was fitted, so a later resize of the window still refits it.
    if (!holding) fitted = ppf === fit;
    holding = false;
    if (!sameLength) release();
    if (owed !== null && !sameLength) centre(owed);
    if (due && !sameLength) reveal(due);
    notify(false);
  }

  /**
   * Brings frames into view at the current zoom without moving the playhead: centred when they
   * fit, otherwise from their start. Frames already in view stay where they are.
   */
  function reveal(range: FrameRange) {
    const { from, to } = range;
    due = to > extent.frames ? range : null;
    const left = from * ppf - scroll;
    if (due || (left >= 0 && to * ppf - scroll <= width)) return;
    owed = null;
    scrollTo(
      (to - from) * ppf <= width
        ? ((from + to) * ppf - width) / 2
        : from * ppf - width / 10,
    );
  }

  return {
    measure,
    reveal,
    zoomTo: (target: number, keyed = true) =>
      zoom(target, keyed ? "key" : "direct"),
    fit: () => zoom(fit, "key"),
    /** Fits the whole timeline; pressed again while fitted, returns to the zoom it left. */
    toggleFit() {
      if (!fitted) {
        beforeFit = ppf;
        zoom(fit, "key");
      } else if (beforeFit) zoom(beforeFit, "key");
    },
    /** Fills the view with a range of frames, short of its edges, and centres it. */
    zoomToRange({ from, to }: FrameRange) {
      const target = (width - 2 * RANGE_MARGIN) / (to - from);
      const middle = (from + to) / 2;
      if (clampPpf(target, Math.min(fit, ppf)) === ppf) centre(middle);
      else zoom(target, "key", { frame: middle, pixel: width / 2 });
    },
    /** Keeps the zoom and scroll through the next change of width, so the frames stay put. */
    hold() {
      holding = true;
    },
    /** The zoom and scroll now, to return to with `place`. */
    placement: (): ViewPlacement => ({ ppf, scroll: exact, fitted }),
    /**
     * Shows a timeline at the zoom and scroll it was left at, or fitted when it has none, as a
     * project opening does. The new timeline must be measured first.
     */
    place(placement: TimelinePlace | null, playhead: number) {
      seenFootage = extent.footage;
      release();
      owed = null;
      due = null;
      beforeFit = null;
      pannedAway = false;
      placed = placement && { playhead, frame: placement.frame };
      if (!placement || placement.fitted) {
        write(fit);
        scrollTo(0);
      } else {
        write(clampPpf(placement.ppf, fit));
        scrollTo(placement.scroll);
      }
      fitted = ppf === fit;
      notify(true);
    },
    fittedScale: () => fittedScale || leftFit,
    /** The zoom the clip layer is laid out at, which trails `ppf` while a wheel or pinch stretches it. */
    clipsPpf: () => stretched?.ppf ?? ppf,
    state: (): ViewState => ({
      ppf,
      fit,
      fps: extent.fps,
      scrollLeft: scroll,
      frames: { from: scroll / ppf, to: (scroll + width) / ppf },
      rows: {
        from: top,
        to: top + height,
      },
    }),
    frameAtClient: (clientX: number) =>
      frameAt(clientX - laneOrigin, scroll, ppf),
    /**
     * The frame a ruler drag is on, always one in view. A drag held at either edge first scrolls
     * for the `seconds` since the last call, and says it wants another.
     */
    dragTo(clientX: number, pressedX: number, seconds: number) {
      const x = clientX - laneOrigin;
      const speed = dragScrollSpeed(x, pressedX - laneOrigin, width);
      if (speed && seconds) scrollTo(exact + speed * seconds);
      const first = Math.ceil(scroll / ppf);
      const last = Math.floor((scroll + width - 1) / ppf);
      return {
        frame: Math.max(first, Math.min(last, frameAt(x, scroll, ppf))),
        scrolling: speed !== 0,
      };
    },
    /** Cached screen geometry of the lanes at scroll 0 and the scroller's bottom-right corner. */
    bounds: () => ({
      lanes: { left: laneOrigin, top: laneTop },
      scroller: { right: scrollerRight, bottom: scrollerBottom },
    }),
    resumeFollow() {
      pannedAway = false;
    },
    /**
     * Keeps the playhead on screen. Playback pages as `pageTarget` decides, in one frame. With
     * playback stopped (direction 0), a seek that lands off screen is centred.
     */
    follow(frame: number, direction: 1 | 0 | -1) {
      if (pan) return;
      owed = null;
      due = null;
      const held =
        !direction &&
        placed !== null &&
        (frame === placed.playhead || frame === placed.frame);
      if (!held || frame === placed?.frame) placed = null;
      if (held) return;
      // A seek can arrive before the last pan's scroll event. Playback stays on the cached offset.
      const x = frame * ppf - (direction ? scroll : scroller.scrollLeft);
      if (!direction) {
        pannedAway = false;
        if (x < 0 || x >= width) centre(frame);
        return;
      }
      const target = pageTarget(x, width, direction);
      // After a pan, let playback reach the new view before paging it.
      if (target === null) pannedAway = false;
      else if (!pannedAway) scrollTo(frame * ppf - target);
    },
    destroy() {
      if (pan) scroller.removeAttribute("data-panning");
      wheel = null;
      clearTimeout(resting);
      cancelAnimationFrame(handoff);
      resized.disconnect();
      events.abort();
    },
  };
}
