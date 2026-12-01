import { useLayoutEffect, useMemo, useRef } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { agentSpans } from "../timeline/math";
import { useTimeline } from "./timeline";
import { transport } from "./transport";
import "./programme-rail.css";

const share = (frame: number, duration: number) =>
  Math.min(1, Math.max(0, frame / Math.max(1, duration)));

function chapterMask(markers: readonly number[], duration: number) {
  const gaps = [...new Set(markers)]
    .filter((frame) => frame > 0 && frame < duration)
    .sort((a, b) => a - b);
  if (!gaps.length) return undefined;

  const stops = gaps.flatMap((frame) => {
    const at = `${share(frame, duration) * 100}%`;
    const halfGap = "var(--size-programme-gap, 2px) / 2";
    return [
      `#000 calc(${at} - ${halfGap})`,
      `transparent calc(${at} - ${halfGap}) calc(${at} + ${halfGap})`,
      `#000 calc(${at} + ${halfGap})`,
    ];
  });
  return `linear-gradient(to right, ${stops.join(", ")})`;
}

function spanStyle(from: number, to: number, duration: number): CSSProperties {
  return {
    left: `${share(from, duration) * 100}%`,
    right: `${(1 - share(to, duration)) * 100}%`,
  };
}

export function ProgrammeRail({
  top,
  pictureWidth,
  roomForNote,
}: {
  top: number;
  pictureWidth: number;
  roomForNote: boolean;
}) {
  const { duration, range } = transport.use(
    useShallow(({ duration, range }) => ({ duration, range })),
  );
  const markers = useTimeline((state) => state.view?.timeline.markers);
  const mask = useMemo(
    () => chapterMask(markers?.map(({ frame }) => frame) ?? [], duration),
    [markers, duration],
  );
  const clips = useTimeline((state) => state.view?.timeline.clips);
  const agentChanges = useTimeline((state) => state.view?.agentChanges);
  const spans = useMemo(
    () =>
      clips && agentChanges?.length
        ? agentSpans(clips, new Set(agentChanges))
        : [],
    [clips, agentChanges],
  );
  const rail = useRef<HTMLDivElement>(null);
  const played = useRef<HTMLSpanElement>(null);
  const tick = useRef<HTMLSpanElement>(null);
  const windowMark = useRef<HTMLSpanElement>(null);
  const windowFill = useRef<HTMLSpanElement>(null);
  const windowStart = useRef<HTMLSpanElement>(null);
  const windowEnd = useRef<HTMLSpanElement>(null);
  const drag = useRef<{
    id: number;
    left: number;
    width: number;
    next: number;
    request: number;
  } | null>(null);

  useLayoutEffect(() => {
    const fill = played.current;
    const head = tick.current;
    if (!fill || !head) return;
    const write = ({
      frame,
      duration,
    }: ReturnType<typeof transport.use.getState>) => {
      const fraction = share(frame, duration);
      fill.style.transform = `scaleX(${fraction})`;
      head.style.transform = `translateX(clamp(var(--programme-half-tick), ${fraction * 100}cqw, calc(100cqw - var(--programme-half-tick))))`;
    };
    write(transport.use.getState());
    return transport.use.subscribe((state, previous) => {
      if (
        state.frame !== previous.frame ||
        state.duration !== previous.duration
      )
        write(state);
    });
  }, []);

  const composition = useTimeline((state) => state.view?.composition);
  useLayoutEffect(() => {
    const mark = windowMark.current;
    const fill = windowFill.current;
    const start = windowStart.current;
    const end = windowEnd.current;
    const timeline = rail.current
      ?.closest(".edit-viewer")
      ?.parentElement?.querySelector(".edit-timeline");
    if (!mark || !fill || !start || !end || !timeline) return;

    let previousScale = 0;
    let previousFrom = -1;
    let previousTo = -1;
    // The viewport already publishes its zoom, width and visible start for the ruler.
    // Read the inline values here so following a scroll never needs a geometry query.
    const write = (grid: HTMLElement, labels: HTMLElement) => {
      const scale = Number(grid.style.getPropertyValue("--ppf"));
      const width = parseFloat(grid.style.getPropertyValue("--view"));
      const cut = labels.style.getPropertyValue("--cut");
      if (!scale || !width || !cut) return;
      // The ruler leaves 4px for a label that begins at the very edge.
      const from = share(Number(cut) + 4 / scale, duration);
      const to = Math.min(1, from + width / scale / Math.max(1, duration));
      if (from === previousFrom && to === previousTo) return;
      mark.toggleAttribute(
        "data-easing",
        previousScale > 0 &&
          scale !== previousScale &&
          grid.dataset.refit === "zooming",
      );
      previousScale = scale;
      previousFrom = from;
      previousTo = to;
      mark.toggleAttribute(
        "data-fitted",
        from === 0 && (1 - to) * duration < 1,
      );
      fill.style.transform = `translateX(${from * 100}cqw) scaleX(${to - from})`;
      start.style.transform = `translateX(${from * 100}cqw)`;
      end.style.transform = `translateX(calc(${to * 100}cqw - 100%))`;
    };
    let settings: MutationObserver | undefined;
    // The ruler mounts its labels after the first viewport measurement.
    const connect = () => {
      const grid = timeline.querySelector<HTMLElement>(".tl-grid");
      const labels = grid?.querySelector<HTMLElement>(".tl-tick-labels");
      if (!grid || !labels) return false;
      mounting.disconnect();
      settings = new MutationObserver(() => write(grid, labels));
      settings.observe(grid, { attributeFilter: ["style"] });
      settings.observe(labels, { attributeFilter: ["style"] });
      write(grid, labels);
      return true;
    };
    const mounting = new MutationObserver(connect);
    if (!connect())
      mounting.observe(timeline, { childList: true, subtree: true });
    return () => {
      mounting.disconnect();
      settings?.disconnect();
    };
  }, [composition, duration]);

  useLayoutEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      cancelAnimationFrame(active.request);
      drag.current = null;
      transport.release();
    },
    [],
  );

  const frameAt = (
    x: number,
    { left, width }: { left: number; width: number },
  ) => Math.floor(((x - left) / width) * duration);

  function moveScrub(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    active.next = frameAt(event.clientX, active);
    if (active.request) return;
    // Pointing devices can send several moves between pictures. Only paint the latest.
    active.request = requestAnimationFrame(() => {
      active.request = 0;
      transport.scrub(active.next);
    });
  }

  function endScrub(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    drag.current = null;
    if (active.request) {
      cancelAnimationFrame(active.request);
      transport.scrub(active.next);
    }
    transport.release();
  }

  return (
    <div
      className="programme-rail-slot"
      data-room-for-note={roomForNote || undefined}
      style={{
        top,
        "--programme-picture-width": `${pictureWidth}px`,
      }}
    >
      <div
        ref={rail}
        className="programme-rail"
        title="Click or drag to move the playhead"
        aria-hidden="true"
        onPointerDown={(event) => {
          if (event.button !== 0 || !duration || drag.current) return;
          const { left, width } = event.currentTarget.getBoundingClientRect();
          if (!width) return;
          const next = frameAt(event.clientX, { left, width });
          drag.current = { id: event.pointerId, left, width, next, request: 0 };
          event.currentTarget.setPointerCapture(event.pointerId);
          transport.scrub(next);
        }}
        onPointerMove={moveScrub}
        onPointerUp={endScrub}
        onPointerCancel={endScrub}
        onLostPointerCapture={endScrub}
      >
        <div className="programme-chapters" style={{ maskImage: mask }}>
          <span ref={played} className="programme-played" />
        </div>
        {range.in !== null && range.out !== null && (
          <span
            className="programme-range"
            style={spanStyle(range.in, range.out, duration)}
          />
        )}
        {spans.map(({ from, to }) => (
          <span
            key={from}
            className="programme-agent"
            style={spanStyle(from, to, duration)}
          />
        ))}
        <span ref={windowMark} className="programme-window" data-fitted="">
          <span ref={windowFill} className="programme-window-fill" />
          <span ref={windowStart} className="programme-window-edge" />
          <span ref={windowEnd} className="programme-window-edge" />
        </span>
        <span ref={tick} className="programme-tick" />
      </div>
    </div>
  );
}
