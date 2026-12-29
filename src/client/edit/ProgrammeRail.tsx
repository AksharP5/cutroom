import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAgentEditsVisible } from "../workspace";
import { mergeRanges } from "../../shared/timeline/apply";
import type { Marker } from "../../shared/timeline/schema";
import { agentSpans } from "../timeline/math";
import { useTimeline } from "./timeline";
import { frameAtScrubPointer, transport } from "./transport";
import { playheadSlider, writePlayheadValue } from "./playheadSlider";
import { programmeViewport } from "../timeline/programmeViewport";
import { FramePreview } from "./FramePreview";
import type { FramePreviewControl } from "./FramePreview";
import "./programme-rail.css";

const share = (frame: number, duration: number) =>
  Math.min(1, Math.max(0, frame / Math.max(1, duration)));

function chapterMask(
  markers: readonly Marker[],
  duration: number,
  width: number,
) {
  if (!width || !duration || !markers.length) return undefined;
  // Leave at least six pixels of track between two-pixel gaps. Compare with
  // the preceding marker so a crowded run gets one break at its start.
  const spacing = (8 * duration) / width;
  const gaps = markers
    .map(({ frame }) => frame)
    .sort((a, b) => a - b)
    .filter(
      (frame, i, frames) =>
        frame - (frames[i - 1] ?? 0) >= spacing && duration - frame >= spacing,
    );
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
  left = 0,
  width,
  stageWidth,
  inline = false,
  onScrubChange,
}: {
  top?: number;
  left?: number;
  width?: number;
  stageWidth: number;
  inline?: boolean;
  onScrubChange?: (scrubbing: boolean) => void;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState({ left: 0, width: 0 });
  useLayoutEffect(() => {
    if (!inline) return;
    const element = slot.current;
    if (!element) return;
    const update = () => {
      const box = element.getBoundingClientRect();
      setMeasured((previous) =>
        previous.left === Math.round(box.left) &&
        previous.width === Math.round(box.width)
          ? previous
          : { left: Math.round(box.left), width: Math.round(box.width) },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [inline, stageWidth]);
  const resolvedLeft = inline ? measured.left : left;
  const resolvedWidth = inline ? measured.width : (width ?? 0);
  const { duration, range } = transport.use(
    useShallow(({ duration, range }) => ({ duration, range })),
  );
  const timeline = useTimeline((state) => state.view?.timeline);
  const projectId = useTimeline((state) => state.projectId);
  const composition = useTimeline((state) => state.composition);
  const markers = timeline?.markers;
  const mask = useMemo(
    () => chapterMask(markers ?? [], duration, resolvedWidth),
    [markers, duration, resolvedWidth],
  );
  const clips = timeline?.clips;
  const agentChanges = useTimeline((state) => state.view?.agentChanges);
  const agentMarks = useTimeline((state) => state.view?.agentMarks);
  const inspecting = useAgentEditsVisible();
  const spans = useMemo(() => {
    if (
      !inspecting ||
      !clips ||
      !resolvedWidth ||
      !(agentChanges?.length || agentMarks?.length)
    )
      return [];
    // The rail only shows coverage. Merge overlapping two-pixel marks so the dash
    // pattern runs continuously, even when hundreds of cuts fall inside a changed clip.
    const minimum = (2 * duration) / resolvedWidth;
    return mergeRanges(
      agentSpans(clips, new Set(agentChanges), agentMarks).map(
        ({ from, to }) => [from, Math.max(to, from + minimum)],
      ),
    );
  }, [inspecting, clips, agentChanges, agentMarks, duration, resolvedWidth]);
  const played = useRef<HTMLSpanElement>(null);
  const tick = useRef<HTMLSpanElement>(null);
  const windowMark = useRef<HTMLSpanElement>(null);
  const windowFilter = useId();
  const rail = useRef<HTMLDivElement>(null);
  const preview = useRef<FramePreviewControl>(null);
  const hover = useRef<{ left: number; width: number } | null>(null);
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
    const slider = slot.current;
    if (!fill || !head || !slider) return;
    const write = ({
      frame,
      fps,
      duration,
    }: ReturnType<typeof transport.use.getState>) => {
      writePlayheadValue(slider, frame, fps);
      const fraction = share(frame, duration);
      fill.style.transform = `scaleX(${fraction})`;
      head.style.transform = `translateX(round(clamp(var(--programme-half-tick), ${fraction * 100}cqw, calc(100cqw - var(--programme-half-tick))), 1px))`;
    };
    write(transport.use.getState());
    return transport.use.subscribe((state, previous) => {
      if (
        state.frame !== previous.frame ||
        state.fps !== previous.fps ||
        state.duration !== previous.duration
      )
        write(state);
    });
  }, []);

  useLayoutEffect(() => {
    const mark = windowMark.current;
    if (!mark) return;
    let request = 0;
    let lastTransform = "";

    const write = () => {
      request = 0;
      const view = programmeViewport.getState();
      mark.toggleAttribute("data-easing", view?.zooming ?? false);
      mark.toggleAttribute(
        "data-fitted",
        !view || view.fitted || resolvedWidth < 2,
      );
      if (!view || resolvedWidth < 2) return;

      // The fixed filter draws the end pixels after this layer has scaled.
      const left = Math.min(
        resolvedWidth - 2,
        Math.round(share(view.from, duration) * resolvedWidth),
      );
      const right = Math.max(
        left + 2,
        Math.round(share(view.to, duration) * resolvedWidth),
      );
      const transform = `translateX(${left}px) scaleX(${(right - left) / resolvedWidth})`;
      if (transform !== lastTransform) {
        mark.style.transform = transform;
        lastTransform = transform;
      }
    };
    write();
    const unsubscribe = programmeViewport.subscribe(() => {
      if (!request) request = requestAnimationFrame(write);
    });
    return () => {
      unsubscribe();
      cancelAnimationFrame(request);
    };
  }, [duration, resolvedWidth]);

  useLayoutEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      cancelAnimationFrame(active.request);
      drag.current = null;
      onScrubChange?.(false);
      transport.release();
    },
    [],
  );

  useLayoutEffect(() => {
    if (hover.current && rail.current) {
      const { left, width } = rail.current.getBoundingClientRect();
      hover.current = width > 0 ? { left, width } : null;
    }
  }, [resolvedLeft, resolvedWidth, top, stageWidth]);

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active && hover.current) {
      const box = hover.current;
      preview.current?.point(
        frameAtScrubPointer(event.clientX, box, duration),
        Math.max(
          0,
          Math.min(box.width - 1, Math.round(event.clientX - box.left)),
        ),
      );
      return;
    }
    if (active?.id !== event.pointerId) return;
    const next = frameAtScrubPointer(event.clientX, active, duration);
    if (next === active.next) return;
    active.next = next;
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
    cancelAnimationFrame(active.request);
    // A fast release can carry the last position. Cancellation has no useful coordinates.
    const frame =
      event.type === "pointerup"
        ? frameAtScrubPointer(event.clientX, active, duration)
        : active.next;
    if (frame !== transport.use.getState().frame) transport.scrub(frame);
    onScrubChange?.(false);
    transport.release();
  }

  return (
    <div
      ref={slot}
      {...playheadSlider(duration)}
      className={
        inline
          ? "programme-rail-slot programme-rail-inline"
          : "programme-rail-slot"
      }
      style={
        inline ? undefined : { top, left: resolvedLeft, width: resolvedWidth }
      }
      onPointerEnter={(event) => {
        if (event.pointerType === "touch" || !duration || drag.current) return;
        const { left, width } = event.currentTarget.getBoundingClientRect();
        if (!width) return;
        hover.current = { left, width };
        movePointer(event);
      }}
      onPointerLeave={() => {
        hover.current = null;
        preview.current?.hide();
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !duration || drag.current) return;
        preview.current?.hide(true);
        const { left, width } = event.currentTarget.getBoundingClientRect();
        if (!width) return;
        const next = frameAtScrubPointer(
          event.clientX,
          { left, width },
          duration,
        );
        drag.current = { id: event.pointerId, left, width, next, request: 0 };
        event.currentTarget.setPointerCapture(event.pointerId);
        onScrubChange?.(true);
        transport.scrub(next);
      }}
      onPointerMove={movePointer}
      onPointerUp={endScrub}
      onPointerCancel={endScrub}
      onLostPointerCapture={endScrub}
    >
      <div ref={rail} className="programme-rail" aria-hidden="true">
        <span className="programme-line-hit" />
        <div className="programme-chapters" style={{ maskImage: mask }}>
          <span ref={played} className="programme-played" />
        </div>
        {(range.in !== null || range.out !== null) && (
          <span
            className="programme-range"
            style={spanStyle(range.in ?? 0, range.out ?? duration, duration)}
          />
        )}
        {spans.map(([from, to]) => (
          <span
            key={`${from}-${to}`}
            className="programme-agent"
            style={spanStyle(from, to, duration)}
          />
        ))}
        <svg className="programme-window-defs" width="0" height="0">
          <filter
            id={windowFilter}
            x="0"
            y="0"
            width="100%"
            height="100%"
            colorInterpolationFilters="sRGB"
          >
            {/* The horizontal convolution keeps only the inside edge of each end. */}
            <feConvolveMatrix
              in="SourceAlpha"
              order="3 1"
              kernelMatrix="-1 2 -1"
              edgeMode="none"
              result="ends"
            />
            <feFlood className="programme-window-stroke" />
            <feComposite in2="ends" operator="in" result="stroke" />
            <feFlood className="programme-window-fill" />
            <feComposite in2="SourceAlpha" operator="in" />
            <feComposite in="stroke" operator="over" />
          </filter>
        </svg>
        <div
          className="programme-window-layer"
          style={{ filter: `url(#${windowFilter})` }}
        >
          <span ref={windowMark} className="programme-window" data-fitted="" />
        </div>
        <span ref={tick} className="programme-tick" />
      </div>
      {projectId && timeline && (
        <FramePreview
          key={JSON.stringify([projectId, composition])}
          control={preview}
          projectId={projectId}
          composition={composition}
          timeline={timeline}
          left={resolvedLeft}
          stageWidth={stageWidth}
        />
      )}
    </div>
  );
}
