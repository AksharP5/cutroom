import type { Slide } from "./bodies";
import { cssEasing, cssMilliseconds } from "./math";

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
  positions: Map<string, Offset>;
  elements: Map<HTMLElement, { id: string; translate: string }>;
  onFrame?: () => void;
}
const moving = new WeakMap<HTMLElement, ClipMotion>();

/** Current rendered translation of a sliding clip, or null when it is at its layout position. */
export function clipOffset(
  root: HTMLElement | null,
  id: string,
): Offset | null {
  return (root && moving.get(root)?.positions.get(id)) ?? null;
}

/** Active clip translations on `root`, or null when no clip is sliding. */
export function clipOffsets(
  root: HTMLElement | null,
): ReadonlyMap<string, Offset> | null {
  const positions = root ? moving.get(root)?.positions : undefined;
  return positions?.size ? positions : null;
}

/**
 * Cancels active return slides for `ids`, restoring their elements' resting `translate`,
 * cancelling their canvas body slides, and returning each cancelled clip's current offset.
 */
export function takeSlide(
  root: HTMLElement | null,
  ids: Iterable<string>,
  cancelBodies?: (ids: ReadonlySet<string>) => void,
): Map<string, Offset> {
  const taken = new Map<string, Offset>();
  if (!root) return taken;
  const motion = moving.get(root);
  if (!motion) return taken;
  const cancelled = new Set<string>();
  for (const id of ids) {
    if (!motion.slides.has(id)) continue;
    cancelled.add(id);
    const offset = motion.positions.get(id);
    if (offset) taken.set(id, offset);
    motion.slides.delete(id);
    motion.positions.delete(id);
  }
  if (!cancelled.size) return taken;
  for (const [element, held] of motion.elements) {
    if (!cancelled.has(held.id)) continue;
    element.style.translate = held.translate;
    motion.elements.delete(element);
  }
  if (!motion.slides.size) {
    cancelAnimationFrame(motion.frame);
    root.removeAttribute("data-sliding");
    moving.delete(root);
  }
  cancelBodies?.(cancelled);
  return taken;
}

/** A shorter move lands at once: it does not read as travel. */
const MIN_SLIDE = 4;

/**
 * Slides clips a refused drag held, `offsets` away, back to where they are over `--duration-settle`
 * on `--spring-settle`. It is the timeline's one slide: edits, zoom keys and paging land in one
 * frame. Their boxes, names, outlines and mix/speed overlays move by transform, and `slideBodies`
 * moves their filmstrips and waveforms on the canvas the same way. Reduced motion sets
 * `--duration-settle` to zero, which skips it. One callback writes all the translations: a Web
 * Animation per clip made Chromium resolve hundreds of keyframe styles.
 */
export function slideClips(
  root: HTMLElement,
  offsets: ReadonlyMap<string, Offset>,
  slideBodies: (slides: Slide[], at: number) => void,
  onFrame?: () => void,
) {
  const style = getComputedStyle(root);
  const duration = cssMilliseconds(style.getPropertyValue("--duration-settle"));
  const ease = cssEasing(style.getPropertyValue("--spring-settle").trim());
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
    positions: new Map(),
    elements: new Map(),
  };
  if (onFrame) motion.onFrame = onFrame;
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

const SLIDE_TARGETS =
  "[data-clip], [data-clip-label], [data-clip-outline], [data-clip-mix], [data-clip-speed]";

function slideTargetId(element: HTMLElement) {
  const { clip, clipLabel, clipOutline, clipMix, clipSpeed } = element.dataset;
  return clip ?? clipLabel ?? clipOutline ?? clipMix ?? clipSpeed ?? "";
}

function attachMotionElements(root: HTMLElement, motion: ClipMotion) {
  const added: HTMLElement[] = [];
  for (const element of root.querySelectorAll<HTMLElement>(SLIDE_TARGETS)) {
    const id = slideTargetId(element);
    if (motion.slides.has(id) && !motion.elements.has(element)) {
      motion.elements.set(element, { id, translate: element.style.translate });
      added.push(element);
    }
  }
  return added;
}

/**
 * Attaches newly mounted DOM elements (after scroll virtualization or canvas-to-DOM promotion)
 * to any active return slides on `root` and applies their current live translation before paint.
 */
export function syncMotion(root: HTMLElement | null) {
  if (!root) return;
  const motion = moving.get(root);
  if (!motion || !motion.slides.size) return;
  for (const element of attachMotionElements(root, motion)) {
    const held = motion.elements.get(element);
    const move = held && motion.positions.get(held.id);
    if (!move) continue;
    const scale = Number(element.style.getPropertyValue("--k")) || 1;
    element.style.translate = `${move.x * scale}px ${move.y}px`;
  }
}

function mountMotion(root: HTMLElement, motion: ClipMotion) {
  attachMotionElements(root, motion);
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
        left = 1 - ease(Math.max(0, Math.min(1, (now - at) / duration)));
        remaining.set(move.timing, left);
      }
      x += move.x * left;
      y += move.y * left;
    }
    positions.set(id, { x, y });
  }
  motion.positions = positions;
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
  if (motion.slides.size) {
    motion.onFrame?.();
    motion.frame = requestAnimationFrame((now) =>
      drawMotion(root, motion, now),
    );
  } else {
    root.removeAttribute("data-sliding");
    moving.delete(root);
    motion.onFrame?.();
  }
}
