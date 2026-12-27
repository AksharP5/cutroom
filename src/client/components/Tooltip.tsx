import { useEffect, useRef } from "react";
import { cssMilliseconds } from "../timeline/math";
import "./tooltip.css";

/** A tooltip asked for this soon after the last one closed opens at once. */
const REOPEN = 300;
/** The gap to the trigger, and the least distance kept from each window edge. */
const GAP = 4;
const EDGE = 8;

/**
 * Names every element with `data-tip` (and its key, from `data-tip-keys`) in one popover. The
 * first tooltip waits --delay-tooltip, so a pointer passing by shows nothing; once one is up, or
 * just after, the next opens at once. Keyboard focus shows it immediately.
 */
export function Tooltip() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const tip = ref.current!;
    const label = document.createTextNode("");
    const keys = document.createElement("kbd");
    tip.append(label, keys);
    let timer: number | undefined;
    let hovered: Element | null = null;
    let shown: Element | null = null;
    let closed = -Infinity;
    const place = (trigger: Element, instant: boolean) => {
      shown = trigger;
      label.data = trigger.getAttribute("data-tip") ?? "";
      keys.textContent = trigger.getAttribute("data-tip-keys");
      keys.hidden = !keys.textContent;
      tip.toggleAttribute("data-instant", instant);
      if (!tip.matches(":popover-open")) tip.showPopover();
      const box = trigger.getBoundingClientRect();
      const width = tip.offsetWidth;
      const height = tip.offsetHeight;
      const centre = box.left + box.width / 2;
      const left = Math.min(
        Math.max(centre - width / 2, EDGE),
        innerWidth - EDGE - width,
      );
      const above =
        box.top - GAP - height >= EDGE && trigger.closest("[data-tip-above]");
      const below = !above && box.bottom + GAP + height <= innerHeight - EDGE;
      const top = below ? box.bottom + GAP : box.top - GAP - height;
      tip.style.left = `${left}px`;
      tip.style.top = `${Math.max(top, EDGE)}px`;
      tip.style.transformOrigin = `${centre - left}px ${below ? "0" : "100%"}`;
    };
    const show = (trigger: Element, wait: boolean) => {
      window.clearTimeout(timer);
      if (!wait || shown || performance.now() - closed < REOPEN)
        return place(trigger, true);
      const delay = getComputedStyle(document.documentElement).getPropertyValue(
        "--delay-tooltip",
      );
      timer = window.setTimeout(
        () => place(trigger, false),
        cssMilliseconds(delay),
      );
    };
    // A pointer moving off fades it and opens the next at once; anything else removes it now.
    const hide = (fade: boolean) => {
      window.clearTimeout(timer);
      if (!shown) return;
      shown = null;
      if (fade) closed = performance.now();
      tip.toggleAttribute("data-instant", !fade);
      tip.hidePopover();
    };
    const over = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const trigger =
        event.target instanceof Element
          ? event.target.closest("[data-tip]")
          : null;
      if (trigger === hovered) return;
      hovered = trigger;
      if (trigger) show(trigger, true);
      else hide(true);
    };
    const out = (event: PointerEvent) => {
      if (event.relatedTarget) return;
      hovered = null;
      hide(true);
    };
    const focusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Element)) return;
      const trigger = event.target.closest("[data-tip]");
      if (!trigger || !event.target.matches(":focus-visible")) return;
      // Focus can land here inside a popover's own show or hide, where opening another throws.
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (trigger.contains(document.activeElement)) place(trigger, true);
      });
    };
    const focusOut = (event: FocusEvent) => {
      if (shown && shown !== hovered && event.target === shown) hide(false);
    };
    const remove = () => hide(false);
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    document.addEventListener("focusin", focusIn);
    document.addEventListener("focusout", focusOut);
    document.addEventListener("pointerdown", remove, true);
    document.addEventListener("keydown", remove, true);
    document.addEventListener("scroll", remove, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("focusin", focusIn);
      document.removeEventListener("focusout", focusOut);
      document.removeEventListener("pointerdown", remove, true);
      document.removeEventListener("keydown", remove, true);
      document.removeEventListener("scroll", remove, true);
    };
  }, []);
  // Each trigger keeps its own accessible name; this is for sighted pointer and keyboard users.
  return (
    <span ref={ref} popover="manual" aria-hidden="true" className="tooltip" />
  );
}
