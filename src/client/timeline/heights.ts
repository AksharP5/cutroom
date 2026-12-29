import { useEffect, useRef } from "react";
import type { PointerEvent, RefObject } from "react";
import { MAX_TRACK_HEIGHT, MIN_TRACK_HEIGHT } from "../../shared/timeline/view";
import type { TimelineViewSettings } from "../../shared/timeline/view";
import type { Track } from "../../shared/timeline/schema";
import { FULL_HEADER_HEIGHT, labelHeight, rowLabels, trackRows } from "./math";
import type { Row, RowLayout, RowSizes } from "./math";

/**
 * The heights kept once `row` is set by hand. Normal shares the timeline's height, so the rows
 * above keep the height they show: the edge being moved stays where the hand puts it.
 */
export function setRowHeight(
  { rows }: RowLayout,
  { fill, heights }: RowSizes,
  row: Row,
  height: number,
) {
  // Pinning even the original height would redistribute rounding pixels to other lanes.
  if (height === row.height) return heights ?? {};
  const above = fill ? rows.filter(({ top }) => top < row.top) : [];
  return {
    ...Object.fromEntries(
      above.map(({ track, height }) => [track.index, height]),
    ),
    ...heights,
    [row.track.index]: height,
  };
}

/** A height drag moves row containers, never the individual clips they hold. */
export function useTrackResize(options: {
  root: RefObject<HTMLDivElement | null>;
  sizes: RowSizes;
  layout: RowLayout;
  tracks: readonly Track[];
  settings: TimelineViewSettings;
  resizeMix(element: HTMLElement, height: number): void;
  draw(layout: RowLayout): void;
  save(settings: TimelineViewSettings): void;
}) {
  const latest = useRef(options);
  latest.current = options;
  const active = useRef<{ row: Row; y: number; height: number } | null>(null);
  const queued = useRef(0);
  function show(layout: RowLayout) {
    const root = latest.current.root.current;
    if (!root) return;
    for (const row of layout.rows) {
      for (const element of root.querySelectorAll<HTMLElement>(
        `[data-row="${row.track.index}"]`,
      )) {
        element.style.top = `${row.top}px`;
        const lane = element.classList.contains("tl-row");
        const height = `${row.height + (lane ? 0 : latest.current.sizes.seam)}px`;
        if (element.style.height !== height) {
          element.style.height = height;
          if (lane) latest.current.resizeMix(element, row.height);
        }
        if (element.dataset.labels) {
          const labels = rowLabels(row);
          if (labels !== element.dataset.labels)
            element.dataset.labels = labels;
          if (element.style.getPropertyValue("--label-height"))
            element.style.setProperty("--label-height", labelHeight(row));
        }
        if (element.classList.contains("tl-head")) {
          element.toggleAttribute(
            "data-compact",
            row.height < FULL_HEADER_HEIGHT,
          );
          element
            .querySelector("[role=separator]")
            ?.setAttribute("aria-valuenow", String(row.height));
        }
      }
    }
    const { under, seam } = latest.current.sizes;
    const over = layout.rows.find((row) => row.track.index === under?.track);
    if (over)
      for (const element of root.querySelectorAll<HTMLElement>("[data-under]"))
        element.style.top = `${over.top + over.height + seam}px`;
    for (const element of root.querySelectorAll<HTMLElement>(".tl-divider"))
      element.style.top = `${layout.dividerTop}px`;
    for (const element of root.querySelectorAll<HTMLElement>(
      ".tl-lanes, .tl-heads",
    ))
      element.style.minHeight = `${layout.height}px`;
    latest.current.draw(layout);
  }
  function preview() {
    queued.current = 0;
    const drag = active.current;
    if (!drag) return;
    const { tracks, sizes, layout } = latest.current;
    show(
      trackRows(tracks, {
        ...sizes,
        heights: setRowHeight(layout, sizes, drag.row, drag.height),
      }),
    );
  }
  function finish(commit: boolean) {
    const drag = active.current;
    if (!drag) return;
    cancelAnimationFrame(queued.current);
    if (!commit) show(latest.current.layout);
    else if (queued.current) preview();
    queued.current = 0;
    active.current = null;
    delete latest.current.root.current?.dataset.resizing;
    if (commit && drag.height !== drag.row.height)
      latest.current.save({
        ...latest.current.settings,
        heights: setRowHeight(
          latest.current.layout,
          latest.current.sizes,
          drag.row,
          drag.height,
        ),
      });
  }
  useEffect(() => {
    const cancel = () => finish(false);
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !active.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape, true);
    return () => {
      cancelAnimationFrame(queued.current);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape, true);
    };
  }, []);
  return {
    start(event: PointerEvent<HTMLElement>, row: Row) {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      active.current = { row, y: event.clientY, height: row.height };
      if (latest.current.root.current)
        latest.current.root.current.dataset.resizing = "";
    },
    move(event: PointerEvent<HTMLElement>) {
      const drag = active.current;
      if (!drag) return;
      const height = Math.max(
        MIN_TRACK_HEIGHT,
        Math.min(
          MAX_TRACK_HEIGHT,
          Math.round(drag.row.height + event.clientY - drag.y),
        ),
      );
      if (height === drag.height) return;
      drag.height = height;
      queued.current ||= requestAnimationFrame(preview);
    },
    finish,
  };
}
