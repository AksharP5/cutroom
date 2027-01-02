// Added by Cutroom: keeps a page's own clipping and paint order around the pictures drawn in place of its clips.
import { COLOR_GRADING_SOURCE_HIDDEN_ATTR } from "../colorGrading";

const ABOVE_ATTR = "data-hf-above-stand-in";
const FRAME_ATTR = "data-hf-stand-in-frame";
const RULES = `[${ABOVE_ATTR}] { isolation: isolate !important; }
[${FRAME_ATTR}] { position: relative !important; inset: auto !important; }
[${FRAME_ATTR}="flat"] { z-index: auto !important; }`;
const OVERLAYS =
  "[data-hf-ignore], [data-hyperframes-ignore], [data-cutroom-video-hold], .__render_frame__, script, style, template";

const raised = new Map<Element, readonly Element[]>();
const unframed = new WeakSet<Element>();
let styled = false;

function addRules(): void {
  if (styled) return;
  styled = true;
  const style = document.createElement("style");
  style.textContent = RULES;
  document.head.append(style);
}

function isFlexOrGridItem(element: Element): boolean {
  const parent = element.parentElement;
  return parent !== null && /flex|grid/.test(getComputedStyle(parent).display);
}

/** Whether the page paints an element in order with its text, below everything positioned. */
function paintsWithText(element: Element, style: CSSStyleDeclaration): boolean {
  if (style.position !== "static" && !element.hasAttribute(FRAME_ATTR)) return false;
  const filter =
    element.hasAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR) && style.filter === "opacity(0)"
      ? "none"
      : style.filter;
  const unset = [
    style.transform,
    style.translate,
    style.rotate,
    style.scale,
    style.perspective,
    style.clipPath,
    style.maskImage,
    style.backdropFilter,
    filter,
  ].every((value) => !value || value === "none");
  if (!unset || style.opacity !== "1") return false;
  if (style.mixBlendMode !== "normal" || style.isolation === "isolate") return false;
  if (/paint|layout|strict|content/.test(style.contain)) return false;
  if (/transform|translate|rotate|scale|perspective|opacity|filter|mask|clip|position|z-index/.test(style.willChange))
    return false;
  return style.zIndex === "auto" || !isFlexOrGridItem(element);
}

/** What the page paints over a clip only because it comes later. */
function laterContent(media: Element): Element[] {
  const later: Element[] = [];
  for (
    let element: Element | null = media;
    element && element !== document.body && paintsWithText(element, getComputedStyle(element));
    element = element.parentElement
  ) {
    for (let next = element.nextElementSibling; next; next = next.nextElementSibling) {
      if (!next.matches(OVERLAYS) && getComputedStyle(next).position === "static") later.push(next);
    }
  }
  return later;
}

/** Whether something inside is placed from further out, and would move if `frame` were positioned. */
function placesFromOutside(frame: Element): boolean {
  return Array.from(frame.querySelectorAll<HTMLElement>("*")).some(
    (element) =>
      !element.matches(OVERLAYS) &&
      getComputedStyle(element).position === "absolute" &&
      element.offsetParent !== null &&
      !frame.contains(element.offsetParent),
  );
}

/** Positions the nearest element that clips the media, or it would not clip the stand-in. */
function frameStandIn(media: HTMLElement): void {
  const block = media.offsetParent;
  if (!block || /absolute|fixed/.test(getComputedStyle(media).position)) return;
  for (let frame = media.parentElement; frame && frame !== block; frame = frame.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(frame);
    if ((overflowX === "visible" && overflowY === "visible") || unframed.has(frame)) continue;
    if (placesFromOutside(frame)) {
      unframed.add(frame);
      continue;
    }
    addRules();
    frame.setAttribute(FRAME_ATTR, isFlexOrGridItem(frame) ? "" : "flat");
    return;
  }
}

function raiseLaterContent(media: HTMLElement): void {
  const before = raised.get(media) ?? [];
  const later = laterContent(media);
  if (later.length === 0 && before.length === 0) return;
  addRules();
  raised.set(media, later);
  const kept = new Set([...raised.values()].flat());
  for (const element of before) if (!kept.has(element)) element.removeAttribute(ABOVE_ATTR);
  for (const element of later)
    if (!element.hasAttribute(ABOVE_ATTR)) element.setAttribute(ABOVE_ATTR, "");
}

/**
 * Call before measuring where a stand-in goes. It is absolutely positioned, so on its own it would
 * escape a rounded or cropping wrapper that isn't, and cover a title in the same grid cell.
 */
export function makePlaceForStandIn(media: HTMLElement): void {
  frameStandIn(media);
  raiseLaterContent(media);
}
