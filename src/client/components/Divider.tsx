import { useLayoutEffect, useRef } from "react";

/** How one pane's size is read, bounded and laid out. Read again whenever `observe` resizes. */
export interface DividerPane {
  /** The element whose size changes the limits. */
  observe: HTMLElement;
  limits(): { min: number; max: number };
  /** The size with nothing saved, or null where the stylesheet sets it. */
  preferred(): number | null;
  /** The pane's size now, in pixels. */
  measure(): number;
  /** Lays the pane out at a size, or back to the stylesheet's with null. */
  apply(size: number | null): void;
}

/**
 * A seam the pointer or the arrow keys move. While a drag runs only the seam moves, so the panes
 * reflow and the timeline redraws once, when it lands. The size is remembered for this window.
 */
export function Divider({
  axis,
  grows,
  storageKey,
  pane,
  className,
  label,
  controls,
  refit,
}: {
  /** "x" moves left and right, "y" up and down. */
  axis: "x" | "y";
  /** Which way the pointer moves to make the pane larger. */
  grows: "forward" | "back";
  storageKey: string;
  /** Called once per mount with the divider's own parent. */
  pane(parent: HTMLElement): DividerPane;
  className: string;
  label: string;
  controls?: string;
  /** Lays the pane out again when this changes, for limits that depend on more than size. */
  refit?: unknown;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const latestPane = useRef(pane);
  latestPane.current = pane;

  useLayoutEffect(() => {
    const divider = handle.current;
    const parent = divider?.parentElement;
    if (!divider || !parent) return;
    const target = latestPane.current(parent);
    const sign = grows === "forward" ? 1 : -1;
    const persisted = Number(sessionStorage.getItem(storageKey));
    let saved = persisted > 0 && Number.isFinite(persisted) ? persisted : null;
    let limits = target.limits();
    let drag: {
      id: number;
      start: number;
      origin: number;
      next: number;
    } | null = null;
    let frame = 0;

    const clamp = (requested: number) =>
      Math.min(limits.max, Math.max(limits.min, Math.round(requested)));
    const show = () => {
      const size = saved ?? target.preferred();
      target.apply(size === null ? null : clamp(size));
      divider.setAttribute("aria-valuenow", String(target.measure()));
    };
    const preview = (requested: number) => {
      const offset = sign * (clamp(requested) - drag!.origin);
      divider.style.translate = axis === "x" ? `${offset}px` : `0 ${offset}px`;
    };
    const fit = () => {
      limits = target.limits();
      divider.setAttribute("aria-valuemin", String(limits.min));
      divider.setAttribute("aria-valuemax", String(limits.max));
      show();
      if (drag) preview(drag.next);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(target.observe);

    const save = (requested: number) => {
      saved = clamp(requested);
      sessionStorage.setItem(storageKey, String(saved));
      show();
    };
    const reset = () => {
      saved = null;
      sessionStorage.removeItem(storageKey);
      show();
    };
    const larger = axis === "x" ? "ArrowRight" : "ArrowDown";
    const smaller = axis === "x" ? "ArrowLeft" : "ArrowUp";
    const press = (event: KeyboardEvent) => {
      const step = 16;
      switch (event.key) {
        case larger:
          save(target.measure() + sign * step);
          break;
        case smaller:
          save(target.measure() - sign * step);
          break;
        case "Home":
          save(limits.min);
          break;
        case "End":
          save(limits.max);
          break;
        case "Enter":
          reset();
          break;
        default:
          return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    const at = (event: PointerEvent) =>
      axis === "x" ? event.clientX : event.clientY;
    const start = (event: PointerEvent) => {
      if (event.button !== 0 || drag) return;
      const origin = target.measure();
      drag = { id: event.pointerId, start: at(event), origin, next: origin };
      divider.setPointerCapture(event.pointerId);
      divider.dataset.dragging = "";
    };
    const move = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const current = drag;
      current.next = current.origin + sign * (at(event) - current.start);
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (drag) preview(current.next);
      });
    };
    const finish = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const { origin, next } = drag;
      drag = null;
      cancelAnimationFrame(frame);
      frame = 0;
      delete divider.dataset.dragging;
      divider.style.removeProperty("translate");
      if (event.type === "pointerup" && clamp(next) !== clamp(origin))
        save(next);
    };
    divider.addEventListener("keydown", press);
    divider.addEventListener("dblclick", reset);
    divider.addEventListener("pointerdown", start);
    divider.addEventListener("pointermove", move);
    divider.addEventListener("pointerup", finish);
    divider.addEventListener("lostpointercapture", finish);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      target.apply(null);
      divider.style.removeProperty("translate");
      delete divider.dataset.dragging;
      divider.removeEventListener("keydown", press);
      divider.removeEventListener("dblclick", reset);
      divider.removeEventListener("pointerdown", start);
      divider.removeEventListener("pointermove", move);
      divider.removeEventListener("pointerup", finish);
      divider.removeEventListener("lostpointercapture", finish);
    };
  }, [axis, grows, storageKey, refit]);

  return (
    <div
      ref={handle}
      className={className}
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={label}
      aria-controls={controls}
      tabIndex={0}
      title={`${label}. Double-click to reset.`}
    />
  );
}
