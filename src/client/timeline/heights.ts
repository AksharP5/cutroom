import { useEffect, useLayoutEffect, useRef } from "react";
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

function resizeTargets(root: HTMLElement) {
  const rows = new Map<number, HTMLElement[]>();
  for (const element of root.querySelectorAll<HTMLElement>("[data-row]")) {
    const track = Number(element.dataset.row);
    const group = rows.get(track);
    if (group) group.push(element);
    else rows.set(track, [element]);
  }
  return {
    rows,
    under: root.querySelectorAll<HTMLElement>("[data-under]"),
    dividers: root.querySelectorAll<HTMLElement>(".tl-divider"),
    containers: root.querySelectorAll<HTMLElement>(".tl-lanes, .tl-heads"),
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
  reserve(height: number | null): void;
  draw(layout: RowLayout): void;
  save(settings: TimelineViewSettings): void;
}) {
  const latest = useRef(options);
  latest.current = options;
  const active = useRef<{
    row: Row;
    pointerId: number;
    y: number;
    height: number;
    targets?: ReturnType<typeof resizeTargets>;
  } | null>(null);
  // Scrolling during a drag can mount a different set of rows.
  useLayoutEffect(() => {
    if (active.current) active.current.targets = undefined;
  });
  const queued = useRef(0);
  function show(layout: RowLayout) {
    const root = latest.current.root.current;
    const drag = active.current;
    if (!root || !drag) return;
    const targets = (drag.targets ??= resizeTargets(root));
    for (const row of layout.rows) {
      const group = targets.rows.get(row.track.index);
      if (!group) continue;
      for (const element of group) {
        element.style.top = `${row.top}px`;
        const lane = element.classList.contains("tl-row");
        const height = `${row.height + (lane ? 0 : latest.current.sizes.seam)}px`;
        if (element.style.height === height) continue;
        element.style.height = height;
        if (lane) latest.current.resizeMix(element, row.height);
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
      for (const element of targets.under)
        element.style.top = `${over.top + over.height + seam}px`;
    for (const element of targets.dividers)
      element.style.top = `${layout.dividerTop}px`;
    for (const element of targets.containers)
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
  function finish(commit: boolean, pointerId?: number) {
    const drag = active.current;
    if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId))
      return;
    cancelAnimationFrame(queued.current);
    if (!commit) show(latest.current.layout);
    else if (queued.current) preview();
    queued.current = 0;
    active.current = null;
    latest.current.reserve(null);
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
      if (event.button !== 0 || active.current) return;
      // A vertical scroll can unmount the grip before the pointer is released.
      const heads = event.currentTarget.closest<HTMLElement>(".tl-heads");
      if (!heads) return;
      event.preventDefault();
      heads.setPointerCapture(event.pointerId);
      active.current = {
        row,
        pointerId: event.pointerId,
        y: event.clientY,
        height: row.height,
      };
      latest.current.reserve(row.height);
      if (latest.current.root.current)
        latest.current.root.current.dataset.resizing = "";
    },
    move(event: PointerEvent<HTMLElement>) {
      const drag = active.current;
      if (drag?.pointerId !== event.pointerId) return;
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
    refresh() {
      const drag = active.current;
      if (drag && drag.height !== drag.row.height && !queued.current) preview();
    },
    finish,
  };
}
