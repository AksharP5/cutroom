import { useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import type { Clip } from "../../shared/timeline/schema";
import type { Slide } from "./bodies";
import { cssEasing, cssMilliseconds } from "./math";
import type { Row } from "./math";
import type { ViewState } from "./view";

/** How far a clip is drawn from where its layout puts it, in pixels. */
export interface Offset {
  x: number;
  y: number;
}

interface SlideTiming {
  at: number;
  duration: number;
  ease: Slide["ease"];
}
interface ClipMotion {
  frame: number;
  slides: Map<string, (Offset & { timing: SlideTiming })[]>;
  elements: Map<HTMLElement, { id: string; translate: string }>;
}
const moving = new WeakMap<HTMLElement, ClipMotion>();
const slideTiming = new WeakMap<
  HTMLElement,
  ReturnType<typeof readSlideTiming>
>();

export function readSlideTiming(style: CSSStyleDeclaration) {
  return {
    duration: cssMilliseconds(style.getPropertyValue("--duration-edit")),
    ease: cssEasing(style.getPropertyValue("--ease-in-out").trim()),
  };
}

/**
 * A shorter move lands at once: it does not read as travel, and in Fit on a long timeline every
 * clip after a ripple moves about that far, each one restyled every frame of the slide. It also
 * covers the arithmetic noise of a drag that already held the clip in place.
 */
const MIN_SLIDE = 4;

/**
 * Slides clips from where they were drawn, `offsets` away, to where they are. Their boxes, names
 * and outlines move by transform, added to any slide or zoom still running, and `slideBodies`
 * moves their filmstrips and waveforms on the canvas the same way. Reduced motion sets
 * `--duration-edit` to zero, which skips it. One callback writes all the translations: starting
 * a Web Animation per clip made Chromium resolve hundreds of keyframe styles on the first edit.
 */
export function slideClips(
  root: HTMLElement,
  offsets: ReadonlyMap<string, Offset>,
  slideBodies: (slides: Slide[], at: number) => void,
) {
  const inlineTiming =
    root.style.getPropertyValue("--duration-edit") ||
    root.style.getPropertyValue("--ease-in-out");
  const { duration, ease } =
    (inlineTiming ? undefined : slideTiming.get(root)) ??
    readSlideTiming(getComputedStyle(root));
  if (!duration) return;
  const slides = [...offsets].flatMap(([id, { x, y }]) =>
    Math.abs(x) >= MIN_SLIDE || Math.abs(y) >= MIN_SLIDE
      ? [{ id, x, y, duration, ease }]
      : [],
  );
  if (!slides.length) return;
  const at = Number(document.timeline.currentTime);
  const timing = { at, duration, ease };
  const motion: ClipMotion = moving.get(root) ?? {
    frame: 0,
    slides: new Map(),
    elements: new Map(),
  };
  moving.set(root, motion);
  root.toggleAttribute("data-sliding", true);
  for (const { id, x, y } of slides) {
    const held = motion.slides.get(id) ?? [];
    held.push({ x, y, timing });
    motion.slides.set(id, held);
  }
  mountMotion(root, motion);
  slideBodies(slides, at);
}

/** A selection or scroll can mount a box after its canvas body has started sliding. */
function mountMotion(root: HTMLElement, motion: ClipMotion) {
  for (const element of root.querySelectorAll<HTMLElement>(
    "[data-clip], [data-clip-label], [data-clip-outline], [data-agent-change], [data-clip-mix]",
  )) {
    const { clip, clipLabel, clipOutline, agentChange, clipMix } =
      element.dataset;
    const id = clip ?? clipLabel ?? clipOutline ?? agentChange ?? clipMix ?? "";
    if (motion.slides.has(id) && !motion.elements.has(element))
      motion.elements.set(element, { id, translate: element.style.translate });
  }
  cancelAnimationFrame(motion.frame);
  drawMotion(root, motion, Number(document.timeline.currentTime));
}

function drawMotion(root: HTMLElement, motion: ClipMotion, now: number) {
  const remaining = new Map<SlideTiming, number>();
  const positions = new Map<string, Offset>();
  for (const [id, moves] of motion.slides) {
    const active = moves.filter(
      ({ timing }) => now - timing.at < timing.duration && root.isConnected,
    );
    if (!active.length) {
      motion.slides.delete(id);
      continue;
    }
    motion.slides.set(id, active);
    let x = 0;
    let y = 0;
    for (const move of active) {
      let left = remaining.get(move.timing);
      if (left === undefined) {
        const { at, duration, ease } = move.timing;
        left = 1 - ease(Math.min(1, (now - at) / duration));
        remaining.set(move.timing, left);
      }
      x += move.x * left;
      y += move.y * left;
    }
    positions.set(id, { x, y });
  }
  for (const [element, held] of motion.elements) {
    const move = positions.get(held.id);
    if (!move || !element.isConnected) {
      element.style.translate = held.translate;
      motion.elements.delete(element);
      continue;
    }
    // A held trim scales its underlying transform. Match additive transform's order.
    const scale = Number(element.style.getPropertyValue("--k")) || 1;
    element.style.translate = `${move.x * scale}px ${move.y}px`;
  }
  if (motion.slides.size)
    motion.frame = requestAnimationFrame((now) =>
      drawMotion(root, motion, now),
    );
  else {
    root.removeAttribute("data-sliding");
    moving.delete(root);
  }
}

/**
 * After any edit, from a key, a drag, an agent, or undo, the clips it moved slide from where they
 * were drawn, so the change reads as motion. A drag that held clips away from their layout leaves
 * those offsets in `held`; a clip the drag already put where the edit puts it does not slide.
 *
 * Only clips whose slide crosses the visible lanes move: each moving clip restyles every frame,
 * and a ripple near the start of a long timeline moves every clip after it.
 *
 * Call it before the timeline measures its new length. A fitted viewport holds this scale until
 * the slide ends. The microtask starts the motion after the edit's layout effects have run.
 */
export function useClipMotion(
  lanes: RefObject<HTMLElement | null>,
  clips: readonly Clip[],
  rows: readonly Row[],
  view: () => ViewState | undefined,
  slideBodies: (slides: Slide[], at: number) => void,
  held: RefObject<ReadonlyMap<string, Offset> | null>,
  initialTiming: ReturnType<typeof readSlideTiming>,
) {
  const previous = useRef<ReadonlyMap<string, Clip>>(new Map());
  useLayoutEffect(() => {
    const root = lanes.current;
    const motion = root && moving.get(root);
    if (root && motion) mountMotion(root, motion);
  });
  useLayoutEffect(() => {
    const root = lanes.current;
    if (!root) return;
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    // Reading inherited tokens during an edit forces layout between the clip
    // position writes and their animation. The timeline reads them with its sizes.
    const update = () =>
      slideTiming.set(
        root,
        readSlideTiming(getComputedStyle(root.ownerDocument.documentElement)),
      );
    slideTiming.set(root, initialTiming);
    reducedMotion.addEventListener("change", update);
    return () => {
      reducedMotion.removeEventListener("change", update);
      slideTiming.delete(root);
    };
  }, [lanes, initialTiming]);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = new Map(clips.map((clip) => [clip.id, clip]));
    const hold = held.current;
    held.current = null;
    const root = lanes.current;
    if (!root) return;
    const moved = clips.flatMap((clip) => {
      const old = before.get(clip.id);
      return old &&
        (old.start !== clip.start ||
          old.track !== clip.track ||
          hold?.has(clip.id))
        ? [{ clip, old }]
        : [];
    });
    if (!moved.length) return;
    const top = new Map(rows.map((row) => [row.track.index, row.top]));
    const drawn = view()?.ppf ?? 0;
    queueMicrotask(() => {
      const shown = view();
      const zoom = shown?.ppf ?? 0;
      const left = shown && zoom ? shown.frames.from * zoom : -Infinity;
      const right = shown && zoom ? shown.frames.to * zoom : Infinity;
      const offsets = new Map<string, Offset>();
      for (const { clip, old } of moved) {
        const at = hold?.get(clip.id);
        const from = old.start * drawn + (at?.x ?? 0);
        const to = clip.start * zoom;
        if (
          Math.min(from, to) > right ||
          Math.max(from, to) + clip.duration * zoom < left
        )
          continue;
        offsets.set(clip.id, {
          x: from - to,
          y:
            (top.get(old.track) ?? 0) -
            (top.get(clip.track) ?? 0) +
            (at?.y ?? 0),
        });
      }
      slideClips(root, offsets, slideBodies);
    });
    // Rows and zoom are read when clips change; neither moves a clip by itself.
  }, [clips]);
}
