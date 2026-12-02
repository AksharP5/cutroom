import type { Fps } from "../../shared/timeline/schema";
import type { TimelinePlace } from "../../shared/timeline/view";
import {
  clampPpf,
  cssMilliseconds,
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

interface Extent {
  frames: number;
  fps: Fps;
}
interface Placement {
  ppf: number;
  scroll: number;
}
export interface ViewState {
  ppf: number;
  fit: number;
  fps: Fps;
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
 * `onChange` runs after every zoom, scroll and resize. With `flush` it must mount what the new
 * view shows before returning, so an animated zoom includes the newly mounted elements.
 */
export function createViewport(
  scroller: HTMLElement,
  grid: HTMLElement,
  header: HTMLElement,
  onChange: (flush: boolean, zooming?: boolean) => void,
) {
  let ppf = 0;
  let fit = 0;
  let fitted = true;
  /** A ripple preserves the zoom last established by Fit even when the current fit changes. */
  let fittedScale = 0;
  /** The fitted canvas stays in place while zooming away from it. */
  let easingFitScale = 0;
  /** The next change of width keeps the zoom: the mixer opening or closing beside the lanes. */
  let holding = false;
  let gesturing = false;
  let extent: Extent = { frames: 0, fps: { num: 30, den: 1 } };
  /** The scroller's offset, in the whole pixels it keeps. */
  let scroll = 0;
  /** The offset zooming works from, with its fraction. See `settledScroll`. */
  let exact = 0;
  let headWidth = 0;
  let laneOrigin = 0;
  let width = 0;
  let height = 0;
  let top = 0;
  let animations: Animation[] = [];
  let wheel: { factor: number; x: number } | null = null;
  /** The zoom Shift+Z left, to return to on the next press. */
  let beforeFit: number | null = null;
  /**
   * A stopped playhead the scroller could not reach. An edit that lengthens the timeline moves
   * the playhead to its new end before the grid has grown, so the view is owed that frame when
   * the longer timeline is measured.
   */
  let owed: number | null = null;

  /** Whether a zoom is still easing, for anything that measures the settled timeline. */
  const zoomState = () => {
    const state = animations.some(
      (animation) => animation.playState === "running",
    )
      ? "zooming"
      : "settled";
    if (grid.dataset.refit !== state) grid.dataset.refit = state;
  };

  const lanesLeft = () => scroller.getBoundingClientRect().left + headWidth;
  const write = (next: number) => {
    if (next === fit) fittedScale = next;
    else if (next !== ppf) fittedScale = 0;
    ppf = next;
    grid.style.setProperty("--ppf", String(ppf));
  };
  const scrollTo = (left: number) => {
    scroller.scrollLeft = left;
    scroll = scroller.scrollLeft;
    exact = settledScroll(left, scroll);
  };
  const stop = () => {
    for (const animation of animations) animation.cancel();
    animations = [];
    const mountClips = easingFitScale !== 0;
    easingFitScale = 0;
    zoomState();
    return mountClips;
  };
  const setAnimations = (next: Animation[]) => {
    animations = next;
    zoomState();
    void Promise.allSettled(next.map((animation) => animation.finished)).then(
      () => {
        if (animations !== next) return;
        if (stop()) onChange(false);
      },
    );
  };
  const motion = (duration: string) => {
    const style = getComputedStyle(grid);
    return {
      duration: cssMilliseconds(style.getPropertyValue(duration)),
      easing: style.getPropertyValue("--ease-out").trim(),
      composite: "replace",
    } as const;
  };

  /** What is on screen now, which differs from the layout while a zoom is still easing. */
  function shown(): Placement {
    const layer = grid.querySelector(".tl-scaled");
    if (!layer || !animations.length) return { ppf, scroll };
    const { a, e } = new DOMMatrixReadOnly(getComputedStyle(layer).transform);
    return { ppf: ppf * a, scroll: scroll - e };
  }

  /**
   * Eases from an earlier placement to the current layout. Clip bodies and ticks stretch on
   * their layers; names, labels and marks only travel, so text never distorts.
   */
  function ease(from: Placement, options: ReturnType<typeof motion>) {
    if (!options.duration) return;
    const x = (frame: number, at: Placement) => frame * at.ppf - at.scroll;
    const to = { ppf, scroll };
    const travel = [
      ...grid.querySelectorAll<HTMLElement>("[data-unscaled]"),
    ].flatMap((element) => {
      const frame = Number(element.style.getPropertyValue("--f"));
      const end = element.style.getPropertyValue("--e");
      const before = x(frame, from);
      const after = x(frame, to);
      const by = before - after;
      if (!end || (before >= 0 && after >= 0))
        return by ? [{ element, offset: `${by}px` }] : [];

      // The name sticks only within its clip. In translateX, 100% is the name's
      // own width, so the browser can resolve both sticky offsets during layout.
      const duration = Number(end) - frame;
      const inset = "var(--clip-label-inset)";
      const stick = (start: number, scale: number) =>
        `clamp(0px, ${-start}px, ${duration * scale}px - 2 * ${inset} - 100%)`;
      return [
        {
          element,
          offset: `calc(${by}px + ${stick(before, from.ppf)} - ${stick(after, to.ppf)})`,
        },
      ];
    });
    setAnimations([
      ...[...grid.querySelectorAll(".tl-scaled")].map((layer) =>
        layer.animate(
          {
            transform: [
              `translateX(${to.scroll - from.scroll}px) scaleX(${from.ppf / to.ppf})`,
              "translateX(0) scaleX(1)",
            ],
          },
          options,
        ),
      ),
      ...travel.map(({ element, offset }) =>
        element.animate(
          { transform: [`translateX(${offset})`, "translateX(0)"] },
          options,
        ),
      ),
    ]);
  }

  function zoom(target: number, anchor: number, animate: boolean) {
    // Fit is the widest zoom asked for. An edit that shortened the timeline can leave the
    // view wider than that, and zooming out from there stays where it is.
    const next = clampPpf(target, Math.min(fit, ppf));
    fitted = next === fit;
    if (next === ppf && (next !== fit || scroll === 0)) return;
    const from = animate ? shown() : null;
    const options = animate ? motion("--duration-zoom") : null;
    const canvasScale = fittedScale || easingFitScale;
    const at = scroller.scrollLeft;
    stop();
    const frame = (exact + anchor) / ppf;
    const left = next === fit ? 0 : scrollForAnchor(frame, anchor, next);
    write(next);
    if (!fittedScale && options?.duration) easingFitScale = canvasScale;
    // Setting even an unchanged scroll offset would lay out the new zoom synchronously.
    if (left === at) {
      scroll = at;
      exact = at;
    } else scrollTo(left);
    onChange(animate, animate);
    if (from && options) ease(from, options);
  }

  /** Brings a frame to the middle of the view, or as near as the timeline's length allows. */
  function centre(frame: number) {
    scrollTo(frame * ppf - width / 2);
    owed = frame * ppf - scroll > width ? frame : null;
  }

  /** The playhead when it is on screen, otherwise the middle of the view. */
  const anchorNear = (frame: number) => {
    const x = frame * ppf - scroll;
    return x >= 0 && x <= width ? x : width / 2;
  };

  function onWheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.altKey) return;
    event.preventDefault();
    // Chromium reports a pinch as Ctrl+wheel steps of -100 * ln(scale), so this follows the
    // fingers exactly. A mouse wheel notch is 100 or more; capping it makes a notch about 1.27x.
    const delta = Math.max(
      -WHEEL_STEP,
      Math.min(WHEEL_STEP, event.deltaY || event.deltaX),
    );
    const factor = Math.exp(-delta / 100);
    const x = event.clientX - laneOrigin;
    if (wheel) {
      wheel = { factor: wheel.factor * factor, x };
      return;
    }
    wheel = { factor, x };
    requestAnimationFrame(() => {
      if (!wheel) return;
      const { factor, x } = wheel;
      wheel = null;
      zoom(ppf * factor, x, false);
    });
  }
  function onScroll() {
    scroll = scroller.scrollLeft;
    top = scroller.scrollTop;
    exact = settledScroll(exact, scroll);
    onChange(false);
  }

  /**
   * Freeze before an input on the lanes or ruler measures timeline coordinates: a zoom still
   * easing stops where it is shown. An explicit zoom during the press still applies. The freeze
   * ends with the press or drag itself, not window focus, because a held drag keeps its pointer
   * across a blur.
   */
  function gesture(active: boolean) {
    if (gesturing === active) return false;
    gesturing = active;
    grid.toggleAttribute("data-gesturing", active);
    if (!active) return false;
    wheel = null;
    if (!animations.some((animation) => animation.playState === "running"))
      return false;
    const from = shown();
    stop();
    write(from.ppf);
    scrollTo(from.scroll);
    onChange(true);
    return true;
  }

  let pointer: number | null = null;
  let frozenPress: PointerEvent | null = null;
  let dragging = false;
  let external = false;
  const positions = (target: EventTarget | null) =>
    target instanceof Element && target.closest(".tl-lanes, .tl-ruler");
  const media = (event: DragEvent) =>
    event.dataTransfer?.types.some(
      (type) => type === MEDIA_DRAG_TYPE || type === "Files",
    );
  function onPointerDown(event: PointerEvent) {
    if (event.button !== 0 || !positions(event.target)) return;
    pointer = event.pointerId;
    frozenPress = gesture(true) ? event : null;
  }
  function onPointerEnd(event: PointerEvent) {
    if (pointer !== event.pointerId) return;
    pointer = null;
    frozenPress = null;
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
        laneOrigin = lanesLeft();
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
  zoomState();

  /**
   * Takes the timeline's length and the room it has. The first measure fits the whole timeline,
   * and a fitted view stays fitted when only its width changes. A change of length never
   * rescales: an edit, undo or agent change leaves the ruler where the user put it, and Fit is
   * theirs to ask for.
   */
  function measure(next: Extent, resized = false) {
    const opened = ppf === 0;
    const sameLength = next.frames === extent.frames;
    extent = next;
    // At the origin, a changed length cannot clamp the scroll. The size observer
    // supplies the viewport geometry without laying out every clip during an edit.
    const measureSize = opened || resized || holding;
    if (measureSize) {
      headWidth = header.getBoundingClientRect().width;
      laneOrigin = lanesLeft();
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
    // A held view keeps whether it was fitted, so a later resize of the window still refits it.
    if (!holding) fitted = ppf === fit;
    holding = false;
    if (owed !== null && !sameLength) centre(owed);
    onChange(false);
  }

  return {
    measure,
    /** An interrupted zoom can move the boxes under the original pointer target. */
    frozeOnPress: (event: PointerEvent) => frozenPress === event,
    /** Multiplies the zoom around a pixel offset in the lanes, tracking the input directly. */
    zoomBy: (factor: number, anchor: number) =>
      zoom(ppf * factor, anchor, false),
    /** Eases to a zoom, holding the playhead still when it is on screen. */
    zoomTo: (target: number, playhead: number, animate = true) =>
      zoom(target, anchorNear(playhead), animate),
    fit: (playhead: number) => zoom(fit, anchorNear(playhead), true),
    /** Fits the whole timeline; pressed again while fitted, returns to the zoom it left. */
    toggleFit(playhead: number) {
      if (!fitted) {
        beforeFit = ppf;
        zoom(fit, anchorNear(playhead), true);
      } else if (beforeFit) zoom(beforeFit, anchorNear(playhead), true);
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
    place(placement: ViewPlacement | null) {
      stop();
      owed = null;
      beforeFit = null;
      if (!placement || placement.fitted) {
        write(fit);
        scrollTo(0);
      } else {
        write(clampPpf(placement.ppf, fit));
        scrollTo(placement.scroll);
      }
      fitted = ppf === fit;
      onChange(true);
    },
    fittedScale: () => fittedScale || easingFitScale,
    /** The transformation of the time layer, before the browser snaps its contents. */
    shownScale() {
      const display = shown();
      return { scale: display.ppf / ppf, shift: scroll - display.scroll };
    },
    state: (): ViewState => ({
      ppf,
      fit,
      fps: extent.fps,
      frames: { from: scroll / ppf, to: (scroll + width) / ppf },
      rows: {
        from: top,
        to: top + height,
      },
    }),
    frameAtClient: (clientX: number) =>
      frameAt(clientX - laneOrigin, scroll, ppf),
    /**
     * Keeps the playhead on screen. Playback pages as `pageTarget` decides, as one short slide
     * so the jump reads as travel. With playback stopped (direction 0), a seek that lands off
     * screen is centred.
     */
    follow(frame: number, direction: 1 | 0 | -1) {
      owed = null;
      const x = frame * ppf - scroll;
      if (!direction) {
        if (x < 0 || x > width) centre(frame);
        return;
      }
      const target = pageTarget(x, width, direction);
      if (target === null) return;
      const from = scroll;
      scrollTo(frame * ppf - target);
      // At either end of the timeline there is nowhere further to page.
      if (scroll === from) return;
      if (stop()) onChange(false);
      const options = motion("--duration-page");
      if (!options.duration) return;
      setAnimations(
        [...grid.querySelectorAll(".tl-ruler, .tl-lanes")].map((layer) =>
          layer.animate(
            { transform: [`translateX(${scroll - from}px)`, "translateX(0)"] },
            options,
          ),
        ),
      );
    },
    /**
     * Brings frames into view at the current zoom without moving the playhead: centred when they
     * fit, otherwise from their start. Frames already in view stay where they are.
     */
    reveal({ from, to }: FrameRange) {
      const left = from * ppf - scroll;
      if (left >= 0 && to * ppf - scroll <= width) return;
      owed = null;
      const mountClips = stop();
      scrollTo(
        (to - from) * ppf <= width
          ? ((from + to) * ppf - width) / 2
          : from * ppf - width / 10,
      );
      if (mountClips) onChange(false);
    },
    destroy() {
      stop();
      resized.disconnect();
      events.abort();
    },
  };
}
