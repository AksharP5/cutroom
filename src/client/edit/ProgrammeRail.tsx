import { useLayoutEffect, useMemo, useRef } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { agentSpans } from "../timeline/math";
import { useTimeline } from "./timeline";
import { frameAtScrubPointer, transport } from "./transport";
import { programmeViewport } from "../timeline/programmeViewport";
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
  left,
  width,
}: {
  top: number;
  left: number;
  width: number;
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
      head.style.transform = `translateX(round(clamp(var(--programme-half-tick), ${fraction * 100}cqw, calc(100cqw - var(--programme-half-tick))), 1px))`;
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

  useLayoutEffect(() => {
    const mark = windowMark.current;
    const fill = windowFill.current;
    const start = windowStart.current;
    const end = windowEnd.current;
    if (!mark || !fill || !start || !end) return;

    const write = (view: ReturnType<typeof programmeViewport.getState>) => {
      mark.toggleAttribute("data-easing", view?.zooming ?? false);
      mark.toggleAttribute("data-fitted", !view || view.fitted);
      if (!view) return;
      const from = share(view.from, duration);
      const to = share(view.to, duration);
      const left = `round(min(${from * 100}cqw, calc(100cqw - 1px)), 1px)`;
      const right = `round(max(0px, calc(${to * 100}cqw - 1px)), 1px)`;
      fill.style.transform = `translateX(${left}) scaleX(${to - from})`;
      start.style.transform = `translateX(${left})`;
      end.style.transform = `translateX(${right})`;
    };
    write(programmeViewport.getState());
    return programmeViewport.subscribe(write);
  }, [duration]);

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

  function moveScrub(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    active.next = frameAtScrubPointer(event.clientX, active, duration);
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
    <div className="programme-rail-slot" style={{ top, left, width }}>
      <div
        className="programme-rail"
        aria-hidden="true"
        onPointerDown={(event) => {
          if (event.button !== 0 || !duration || drag.current) return;
          const { left, width } = event.currentTarget.getBoundingClientRect();
          if (!width) return;
          const next = frameAtScrubPointer(
            event.clientX,
            { left, width },
            duration,
          );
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
        {range.in !== null ||
          (range.out !== null && (
            <span
              className="programme-range"
              style={spanStyle(range.in ?? 0, range.out ?? duration, duration)}
            />
          ))}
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
