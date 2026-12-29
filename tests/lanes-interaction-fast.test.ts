import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import React, { act, createRef } from "react";
import type { DragEvent, PointerEvent } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { normalizeTimeline } from "../src/shared/timeline/apply";
import type {
  Clip,
  CommandInput,
  Timeline,
  Track,
} from "../src/shared/timeline/schema";
import { envelopeHeight, mixBody, nameStrip } from "../src/client/timeline/mix";
import { speedLevel } from "../src/shared/timeline/speed";
import {
  HF_AUDIO_AUTOMATION_VERSION,
  RATE_TARGET,
  serializeAutomation,
} from "@hyperframes/core/audio-automation";
import {
  clipBox,
  clipGap,
  clipsByTrack,
  spanBox,
  trackRows,
} from "../src/client/timeline/math";
import type { Row, RowLayout, RowSizes } from "../src/client/timeline/math";
import {
  MEDIA_DRAG_TYPE,
  setMediaDrag,
} from "../src/client/timeline/mediaDrag";
import { clipOffset, slideClips } from "../src/client/timeline/motion";
import { emptySelection } from "../src/client/timeline/selection";
import type { Selection } from "../src/client/timeline/selection";
import type { LaneGestureOptions } from "../src/client/timeline/lanes";
import type { Tool } from "../src/client/timeline/gesture";
import type { TimelineViewport } from "../src/client/timeline/view";
import type { Bodies } from "../src/client/timeline/bodies";

const globalRecord = globalThis as Record<string, unknown>;
const patchedGlobals = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "SVGElement",
  "Node",
  "CSS",
  "ResizeObserver",
  "MutationObserver",
  "getComputedStyle",
  "matchMedia",
  "localStorage",
  "sessionStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const originalDescriptors = new Map(
  patchedGlobals.map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalRecord, name),
  ]),
);

const storageMap = new Map<string, string>();
globalRecord.localStorage ??= {
  getItem: (key: string) => storageMap.get(key) ?? null,
  setItem: (key: string, value: string) => storageMap.set(key, value),
  removeItem: (key: string) => storageMap.delete(key),
};
globalRecord.sessionStorage ??= {
  getItem: () => null,
  setItem() {},
  removeItem() {},
};
globalRecord.matchMedia ??= () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});

const { useLaneGestures } = await import("../src/client/timeline/lanes");

const FPS = { num: 30, den: 1 } as const;
const ROW_SIZES: RowSizes = { video: 56, audio: 56, seam: 1, divider: 2 };

const SPRING_SETTLE =
  "linear(0, 0.0874, 0.2575, 0.433, 0.584, 0.7032, 0.7925, 0.8572, 0.9029, 0.9347, 0.9564, 0.9711, 0.9809, 0.9875, 0.9918, 0.9947, 1)";

const makeClip = (
  id: string,
  track: number,
  start: number,
  duration: number,
  extra: Partial<Clip> = {},
): Clip => ({
  id,
  track,
  kind: "video",
  start,
  duration,
  mediaStart: 0,
  playbackRate: 1,
  src: "clip.mp4",
  sourceDuration: 600,
  hasAudio: false,
  link: null,
  label: null,
  volume: null,
  opacity: null,
  x: null,
  y: null,
  scaleX: null,
  scaleY: null,
  rotation: null,
  crop: null,
  keyframes: null,
  text: null,
  title: null,
  region: null,
  adjustment: false,
  style: {},
  fadeIn: 0,
  fadeOut: 0,
  transitionIn: null,
  transitionOut: null,
  automation: null,
  fx: [],
  carve: null,
  grade: null,
  background: null,
  enabled: true,
  startRef: null,
  ...extra,
});

const makeTrack = (
  index: number,
  kind: Track["kind"],
  extra: Partial<Track> = {},
): Track => ({
  index,
  kind,
  name: null,
  locked: false,
  autoSelect: true,
  syncLock: true,
  enabled: true,
  muted: false,
  solo: false,
  volume: 1,
  fx: [],
  ...extra,
});

interface HarnessOptions {
  timeline: Timeline;
  ppf?: number;
  scrollX?: number;
  scrollY?: number;
  tool?: Tool;
  snapping?: boolean;
  selection?: Selection;
  canvasClips?: ReadonlySet<string>;
  populateDom?: (
    lanes: HTMLElement,
    timeline: Timeline,
    document: Document,
  ) => void;
}

interface MountedHarness {
  document: Document;
  lanes: HTMLDivElement;
  getGestures(): ReturnType<typeof useLaneGestures>;
  rerender(patch: Partial<LaneGestureOptions>): void;
  setPpf(ppf: number): void;
  setScroll(x: number, y: number): void;
  stepFrame(advanceMs: number): void;
  flushRaf(): void;
  edits: Array<{ label: string; commands: CommandInput[] }>;
  selections: Selection[];
  unmount(): void;
}

const activeHarnesses: MountedHarness[] = [];

function restoreGlobals() {
  for (const [name, descriptor] of originalDescriptors) {
    if (descriptor) Object.defineProperty(globalRecord, name, descriptor);
    else delete globalRecord[name];
  }
}

afterEach(() => {
  setMediaDrag(null);
  while (activeHarnesses.length) {
    activeHarnesses.pop()!.unmount();
  }
});

afterAll(() => {
  restoreGlobals();
});

function mountLaneHarness(init: HarnessOptions): MountedHarness {
  const dom = parseHTML(
    "<!doctype html><html><body><div id='app'></div></body></html>",
  );
  const { document } = dom;
  let now = 1000;
  Object.defineProperty(document, "timeline", {
    value: {
      get currentTime() {
        return now;
      },
    },
    configurable: true,
  });

  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;

  Object.assign(globalThis, {
    window: dom.window,
    document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    SVGElement: dom.SVGElement,
    Node: dom.Node,
    CSS: {
      escape: (value: string) => value.replace(/([^\w-])/g, "\\$1"),
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    MutationObserver: dom.MutationObserver,
    getComputedStyle: () => ({
      getPropertyValue(name: string) {
        if (name === "--duration-settle") return "300ms";
        if (name === "--spring-settle") return SPRING_SETTLE;
        if (name === "--size-clip-name") return "18px";
        return "";
      },
    }),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = nextRaf++;
      rafQueue.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  let ppf = init.ppf ?? 2;
  let scrollX = init.scrollX ?? 0;
  let scrollY = init.scrollY ?? 0;
  const lanesRef = createRef<HTMLDivElement | null>();
  const viewportRef = createRef<TimelineViewport | null>();
  const bodiesRef = createRef<Bodies | null>();
  const edits: Array<{ label: string; commands: CommandInput[] }> = [];
  const selections: Selection[] = [];

  const layout: RowLayout = trackRows(init.timeline.tracks, ROW_SIZES);
  const viewportStub = {
    state: () => ({
      ppf,
      fit: ppf,
      scrollLeft: scrollX,
      frames: { from: scrollX / ppf, to: (scrollX + 2000) / ppf },
      rows: { from: scrollY, to: scrollY + 600 },
    }),
    bounds: () => ({
      lanes: {
        left: 100,
        top: 50,
        right: 2100,
        bottom: 650,
        width: 2000,
        height: 600,
      },
      scroller: {
        left: 0,
        top: 0,
        right: 2200,
        bottom: 700,
        width: 2200,
        height: 700,
      },
    }),
    frameAtClient: (clientX: number) =>
      Math.max(0, Math.round((clientX - 100 + scrollX) / ppf)),
    clipsPpf: () => ppf,
  } as unknown as TimelineViewport;
  viewportRef.current = viewportStub;

  let currentOptions: LaneGestureOptions = {
    timeline: init.timeline,
    composition: "main",
    rows: layout.rows,
    newRows: layout.newRows,
    tracks: clipsByTrack(init.timeline.clips),
    imageSources: new Map(),
    offline: new Set(),
    canvasClips: init.canvasClips ?? new Set(),
    selection: init.selection ?? emptySelection,
    linkedSelection: true,
    tool: init.tool ?? "pointer",
    snapping: init.snapping ?? false,
    beats: null,
    lanes: lanesRef,
    viewport: viewportRef,
    bodies: bodiesRef,
    playhead: () => 0,
    onSelect: (next) => {
      selections.push(next);
      currentOptions = { ...currentOptions, selection: next };
      act(() => {
        root.render(React.createElement(Harness));
      });
    },
    onImport: () => {},
    onEdit: (label, commands) => {
      edits.push({ label, commands });
      return true;
    },
    onGesture: () => {},
    onTrackDrag: () => {},
  };

  let latestGestures!: ReturnType<typeof useLaneGestures>;

  function Harness() {
    const gestures = useLaneGestures(currentOptions);
    latestGestures = gestures;
    return React.createElement(
      "div",
      { className: "tl-lanes", ref: lanesRef },
      React.createElement("i", {
        className: "tl-hover",
        ref: gestures.marks.hoverBox,
      }),
      React.createElement(
        "div",
        {
          className: "tl-label tag hover",
          ref: gestures.marks.hoverTag,
          hidden: true,
        },
        React.createElement("span", { className: "tl-name" }),
        React.createElement("span", { className: "tl-length" }),
      ),
      React.createElement("div", {
        className: "tl-pieces",
        ref: gestures.marks.pieces,
      }),
      React.createElement("div", {
        className: "tl-ghost",
        ref: gestures.marks.ghost,
        hidden: true,
      }),
      React.createElement("i", {
        className: "tl-blade",
        ref: gestures.marks.bladeLine,
        hidden: true,
      }),
      React.createElement("i", {
        className: "tl-snap",
        ref: gestures.marks.snapLine,
        hidden: true,
      }),
      React.createElement("div", {
        className: "tl-marquee",
        ref: gestures.marks.marquee,
        hidden: true,
      }),
      React.createElement("div", {
        className: "tl-readout",
        ref: gestures.marks.readout,
        hidden: true,
      }),
    );
  }

  const container = document.getElementById("app")!;
  const root: Root = createRoot(container as unknown as Element);
  act(() => {
    root.render(React.createElement(Harness));
  });

  const lanes = lanesRef.current!;
  lanes.setPointerCapture = () => {};
  init.populateDom?.(lanes, init.timeline, document as unknown as Document);

  const harness: MountedHarness = {
    document: document as unknown as Document,
    lanes,
    getGestures: () => latestGestures,
    rerender(patch) {
      const nextTimeline = patch.timeline ?? currentOptions.timeline;
      const nextLayout = patch.timeline
        ? trackRows(nextTimeline.tracks, ROW_SIZES)
        : null;
      currentOptions = {
        ...currentOptions,
        ...patch,
        ...(nextLayout
          ? {
              rows: patch.rows ?? nextLayout.rows,
              newRows: patch.newRows ?? nextLayout.newRows,
              tracks: patch.tracks ?? clipsByTrack(nextTimeline.clips),
            }
          : {}),
      };
      act(() => {
        root.render(React.createElement(Harness));
      });
    },
    setPpf(nextPpf) {
      ppf = nextPpf;
    },
    setScroll(x, y) {
      scrollX = x;
      scrollY = y;
    },
    stepFrame(advanceMs) {
      now += advanceMs;
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) cb(now);
    },
    flushRaf() {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) cb(now);
    },
    edits,
    selections,
    unmount() {
      act(() => {
        root.unmount();
      });
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

function makePointerEvent(
  target: EventTarget,
  currentTarget: HTMLDivElement,
  clientX: number,
  clientY: number,
  extra: Partial<PointerEvent<HTMLDivElement>> = {},
): PointerEvent<HTMLDivElement> {
  return {
    button: 0,
    pointerId: 1,
    clientX,
    clientY,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    timeStamp: 1000,
    target,
    currentTarget,
    preventDefault() {},
    stopPropagation() {},
    ...extra,
  } as unknown as PointerEvent<HTMLDivElement>;
}

function makeDragEvent(
  currentTarget: HTMLDivElement,
  clientX: number,
  clientY: number,
  extra: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
): DragEvent<HTMLDivElement> {
  let prevented = false;
  return {
    clientX,
    clientY,
    shiftKey: extra.shiftKey ?? false,
    ctrlKey: extra.ctrlKey ?? false,
    metaKey: extra.metaKey ?? false,
    target: currentTarget,
    currentTarget,
    dataTransfer: {
      types: [MEDIA_DRAG_TYPE],
      dropEffect: "none",
    },
    preventDefault() {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
  } as unknown as DragEvent<HTMLDivElement>;
}

function appendClipNodes(
  parent: HTMLElement,
  document: Document,
  clip: Clip,
  opts: {
    withMix?: boolean;
    withSpeed?: boolean;
    withOutline?: boolean;
    withLength?: boolean;
  } = {},
) {
  const box = document.createElement("div");
  box.setAttribute("data-clip", clip.id);
  parent.appendChild(box);

  const label = document.createElement("div");
  label.setAttribute("data-clip-label", clip.id);
  const name = document.createElement("span");
  name.className = "tl-name";
  name.textContent = clip.id;
  label.appendChild(name);
  if (opts.withLength) {
    const length = document.createElement("span");
    length.className = "tl-length";
    const quiet = document.createElement("span");
    quiet.className = "timecode-quiet";
    quiet.textContent = "00:00:";
    length.appendChild(quiet);
    length.appendChild(document.createTextNode("01:00"));
    label.appendChild(length);
  }
  parent.appendChild(label);

  if (opts.withOutline) {
    const outline = document.createElement("div");
    outline.setAttribute("data-clip-outline", clip.id);
    parent.appendChild(outline);
  }
  if (opts.withMix) {
    const mix = document.createElement("div");
    mix.setAttribute("data-clip-mix", clip.id);
    mix.setAttribute("data-handles", "");
    parent.appendChild(mix);
  }
  if (opts.withSpeed) {
    const speed = document.createElement("div");
    speed.setAttribute("data-clip-speed", clip.id);
    const point = document.createElement("span");
    point.setAttribute("data-speed-point", "0");
    speed.appendChild(point);
    parent.appendChild(speed);
  }
}

function referenceTransitionCut(
  timeline: Timeline,
  trackIndex: number,
  frame: number,
  ppf: number,
): number | undefined {
  return timeline.clips
    .filter((clip) => clip.track === trackIndex)
    .flatMap((clip) =>
      timeline.clips.some(
        (next) =>
          next.track === clip.track &&
          next.start === clip.start + clip.duration,
      )
        ? [clip.start + clip.duration]
        : [],
    )
    .find((edge) => Math.abs(edge - frame) * ppf <= 8);
}

test("a press on a cut hits the incoming clip after a fractional zoom and pan", () => {
  const timeline = normalizeTimeline({
    fps: FPS,
    duration: 180_000,
    tracks: [makeTrack(0, "video")],
    clips: [
      makeClip("before", 0, 79_940, 60),
      makeClip("after", 0, 80_000, 60),
    ],
    markers: [],
    range: { in: null, out: null },
  });
  // The cut is at 1755px. Converting the scroll to frames and back loses part of a pixel.
  const harness = mountLaneHarness({ timeline, ppf: 0.0219375, scrollX: 1442 });
  const hit = (clientX: number) =>
    harness
      .getGestures()
      .hitAt({ target: harness.lanes, clientX, clientY: 78 }, false)?.clip.id;
  expect(hit(412)).toBe("before");
  expect(hit(413)).toBe("after");
  harness.setScroll(1441.5, 0);
  expect(hit(413)).toBe("before");
  expect(hit(413.5)).toBe("after");
});

describe("lanes return-slide hit-testing parity", () => {
  test("matches speed, mix, body, seam, and empty-lane hits across 1,000 clips with 500 sliding", () => {
    const clips: Clip[] = [];
    // 500 video clips on V1 (track 0) + 500 audio clips on A1 (track 2), plus locked V2 (track 1).
    for (let i = 0; i < 500; i++) {
      const start = i * 30;
      const isSpecialSpeed = i === 10;
      clips.push(
        makeClip(`v-${i}`, 0, start, 30, {
          kind: "video",
          hasAudio: i === 12,
          volume: i === 12 ? 1 : null,
          automation: isSpecialSpeed
            ? serializeAutomation({
                version: HF_AUDIO_AUTOMATION_VERSION,
                lanes: [
                  {
                    target: RATE_TARGET,
                    points: [
                      { t: 0, v: 1 },
                      { t: 1, v: 1 },
                    ],
                  },
                ],
              })
            : null,
        }),
      );
      clips.push(
        makeClip(`a-${i}`, 2, start, 30, {
          kind: "audio",
          hasAudio: true,
          volume: 1,
        }),
      );
    }
    clips.push(
      makeClip("locked-v", 1, 0, 60, {
        kind: "video",
        hasAudio: true,
        volume: 1,
      }),
    );

    const timeline = normalizeTimeline({
      fps: FPS,
      duration: 15_000,
      tracks: [
        makeTrack(0, "video"),
        makeTrack(1, "video", { locked: true }),
        makeTrack(2, "audio"),
      ],
      clips,
      markers: [],
      range: { in: null, out: null },
    });

    const ppf = 2;
    const harness = mountLaneHarness({
      timeline,
      ppf,
      populateDom(lanes, tl, doc) {
        const laneBg = doc.createElement("i");
        laneBg.className = "tl-lane video";
        lanes.appendChild(laneBg);
        const speedClip = tl.clips.find((c) => c.id === "v-10")!;
        const mixClip = tl.clips.find((c) => c.id === "v-12")!;
        const lockedClip = tl.clips.find((c) => c.id === "locked-v")!;
        appendClipNodes(lanes, doc, speedClip, { withSpeed: true });
        appendClipNodes(lanes, doc, mixClip, { withMix: true });
        appendClipNodes(lanes, doc, lockedClip, {
          withMix: true,
          withSpeed: true,
        });
        for (let i = 0; i < 40; i++) {
          if (i === 10 || i === 12) continue;
          appendClipNodes(
            lanes,
            doc,
            tl.clips.find((c) => c.id === `v-${i}`)!,
          );
        }
        appendClipNodes(
          lanes,
          doc,
          tl.clips.find((c) => c.id === "a-15")!,
          {
            withMix: true,
          },
        );
      },
    });

    const rows = trackRows(timeline.tracks, ROW_SIZES).rows;
    const rowByTrack = new Map<number, Row>(
      rows.map((r) => [r.track.index, r]),
    );
    const v1Row = rowByTrack.get(0)!;
    const a1Row = rowByTrack.get(2)!;
    const laneBg = harness.lanes.querySelector(".tl-lane")!;

    // Start a return slide on 500 clips (all 500 v-* clips shifted by +120px in X,
    // and v-15 also shifted vertically across tracks onto A1).
    const offsets = new Map<string, { x: number; y: number }>();
    for (let i = 0; i < 500; i++) {
      offsets.set(
        `v-${i}`,
        i === 15 ? { x: 120, y: a1Row.top - v1Row.top } : { x: 120, y: 0 },
      );
    }
    slideClips(
      harness.lanes,
      offsets,
      () => {},
      () => {
        harness.getGestures().refresh();
      },
    );
    // Advance one frame so offsets are live and non-zero.
    harness.stepFrame(75);
    const live = clipOffset(harness.lanes, "v-10")!;
    expect(live.x).toBeGreaterThan(20);

    // 1. Speed line hit on a sliding clip (v-10) during rehover:
    // Because v-10 is sliding, hoverBox tracks its shifted box and speed layer takes precedence over mix/body.
    const v10 = timeline.clips.find((c) => c.id === "v-10")!;
    const v10Box = clipBox(v10, ppf);
    const strip = nameStrip();
    const v1Body = mixBody(v1Row.height);
    const speedX = 100 + v10Box.left + live.x + v10Box.width / 2;
    const speedY = 50 + v1Row.top + 1 + strip + speedLevel(1) * v1Body;
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(laneBg, harness.lanes, speedX, speedY),
      );
    harness.getGestures().refresh();
    const hoverBox = harness.lanes.querySelector(".tl-hover") as HTMLElement;
    expect(hoverBox.hasAttribute("data-hover")).toBe(true);
    expect(hoverBox.style.transform).toContain(
      `translate(${v10Box.left + live.x}px, ${v1Row.top + 1}px)`,
    );

    // 1b. Speed line hit on a stationary clip (v-10 after taking its slide) while 499 other clips are still sliding:
    // Verifies hitAtPoint finds speed line above body and sets the speed-line cursor.
    // Use v-10's stationary partner a-15 (which is NOT in the 500 sliding v-* offsets) for mix gain-line cursor check.
    const a15 = timeline.clips.find((c) => c.id === "a-15")!;
    const a15Box = clipBox(a15, ppf);
    const a1Body = mixBody(a1Row.height);
    const a15GainY =
      50 +
      a1Row.top +
      1 +
      strip +
      (envelopeHeight(a15, FPS, a15.duration / 2, a1Body) / 100) * a1Body;
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(
          laneBg,
          harness.lanes,
          100 + a15Box.left + a15Box.width / 2,
          a15GainY,
        ),
      );
    harness.getGestures().refresh();
    expect(harness.lanes.dataset.cursor).toBe("gain");
    const a15MixEl = harness.lanes.querySelector(
      '[data-clip-mix="a-15"]',
    ) as HTMLElement;
    expect(a15MixEl.hasAttribute("data-hover")).toBe(true);

    // 1c. Stationary speed clip on V1 while 500 clips slide (use a stationary clip with speed overlay):
    // Move pointer onto sliding v-10's speed point (frame 0) and confirm hoverBox locks onto v-10 even 3px outside its left edge.
    const speedPointX = 100 + v10Box.left + live.x - 2;
    const speedPointY = 50 + v1Row.top + 1 + strip + speedLevel(1) * v1Body;
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(laneBg, harness.lanes, speedPointX, speedPointY),
      );
    harness.getGestures().refresh();
    // Point is 2px left of v-10's body (outside body bounds), so ONLY the speed-point pass in hitAtPoint can hit v-10!
    expect(hoverBox.style.transform).toContain(
      `translate(${v10Box.left + live.x}px, ${v1Row.top + 1}px)`,
    );

    // 2. Mix gain line hit on sliding clip v-12 (also test 1px outside clip right edge where only mix layer matches).
    const v12 = timeline.clips.find((c) => c.id === "v-12")!;
    const v12Box = clipBox(v12, ppf);
    const v12GainY =
      50 +
      v1Row.top +
      1 +
      strip +
      (envelopeHeight(v12, FPS, v12.duration / 2, v1Body) / 100) * v1Body;
    const mixX = 100 + v12Box.left + live.x + v12Box.width / 2;
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(laneBg, harness.lanes, mixX, v12GainY),
      );
    harness.getGestures().refresh();
    const v12MixEl = harness.lanes.querySelector(
      '[data-clip-mix="v-12"]',
    ) as HTMLElement;
    expect(v12MixEl.hasAttribute("data-hover")).toBe(true);
    // Keep hovering across another slide step to verify cached hoveredMix stays attached and active.
    harness.stepFrame(16);
    const live2 = clipOffset(harness.lanes, "v-12")!;
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(
          laneBg,
          harness.lanes,
          100 + v12Box.left + live2.x + v12Box.width / 2,
          v12GainY,
        ),
      );
    expect(v12MixEl.hasAttribute("data-hover")).toBe(true);

    // 3. Cross-track sliding clip body hit: v-15 slid down onto A1's vertical band.
    const v15 = timeline.clips.find((c) => c.id === "v-15")!;
    const v15Box = clipBox(v15, ppf);
    const live15 = clipOffset(harness.lanes, "v-15")!;
    const hit15 = harness.getGestures().hitAt(
      {
        target: laneBg,
        clientX: 100 + v15Box.left + live15.x + 15,
        clientY: 50 + v1Row.top + 1 + live15.y + 10,
      },
      true,
    );
    // A1 row sits below V1 (higher top), so if an a-* clip also occupies that X, A1 wins by row.top.
    // Probe beyond a-* clips or verify exact row.top tie-breaker:
    expect(hit15).not.toBeNull();
    // Place pointer on v-15 at its exact shifted coordinates; a-15..a-20 exist on A1 at lower top?
    // Actually a1Row.top > v1Row.top, so the clip whose own row.top is greater wins.
    // For a clip in empty space past all A1 clips, test a sliding clip shifted into empty space:
    const v499 = timeline.clips.find((c) => c.id === "v-499")!;
    const v499Box = clipBox(v499, ppf);
    const live499 = clipOffset(harness.lanes, "v-499")!;
    harness.setScroll(v499Box.left + live499.x - 100, 0);
    const hitBody = harness.getGestures().hitAt(
      {
        target: laneBg,
        clientX: 100 + 115,
        clientY: 50 + v1Row.top + 10,
      },
      false,
    );
    expect(hitBody?.clip.id).toBe("v-499");

    // 4. Sliding clip 1px seam hit (right edge gap at clipLeft + width).
    const seamClientX =
      100 +
      (v499Box.left + live499.x - (v499Box.left + live499.x - 100)) +
      v499Box.width;
    const hitDirectNoSeam = harness.getGestures().hitAt(
      {
        target: laneBg,
        clientX: seamClientX,
        clientY: 50 + v1Row.top + 10,
      },
      false,
    );
    expect(hitDirectNoSeam).toBeNull();
    const hitSeam = harness.getGestures().hitAt(
      {
        target: laneBg,
        clientX: seamClientX,
        clientY: 50 + v1Row.top + 10,
      },
      true,
    );
    expect(hitSeam?.clip.id).toBe("v-499");

    // 5. Empty lane returns null and clears hover highlight.
    const emptyHit = harness.getGestures().hitAt(
      {
        target: laneBg,
        clientX: 100 + 600,
        clientY: 50 + v1Row.top + 10,
      },
      true,
    );
    expect(emptyHit).toBeNull();
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(laneBg, harness.lanes, 100 + 600, 50 + v1Row.top + 10),
      );
    expect(v12MixEl.hasAttribute("data-hover")).toBe(false);

    // Finish slide cleanly.
    harness.stepFrame(300);
    expect(clipOffset(harness.lanes, "v-10")).toBeNull();
  });
});

describe("transition dragover cut discovery parity", () => {
  test("matches reference cut discovery across a 1,000-clip multi-track timeline", () => {
    const clips: Clip[] = [];
    // Track 0 (V1): 450 clips with alternating cuts, 1f gaps, 10f gaps, and overlapping spans.
    let cursor = 0;
    for (let i = 0; i < 450; i++) {
      const duration = i % 7 === 0 ? 4 : 30;
      clips.push(makeClip(`v1-${i}`, 0, cursor, duration, { kind: "video" }));
      if (i % 5 === 1)
        cursor += duration + 1; // 1-frame gap (not a cut)
      else if (i % 5 === 3)
        cursor += duration + 12; // 12-frame gap (not a cut)
      else cursor += duration; // exact cut
    }
    // Add an overlapping long clip and an overlapping cut on V1 to test non-adjacent start matches.
    clips.push(makeClip("v1-long", 0, 1200, 300, { kind: "video" }));
    // Track 1 (V2, locked): 200 clips with cuts to verify locked track cuts still snap onto V3.
    for (let i = 0; i < 200; i++) {
      clips.push(makeClip(`v2-${i}`, 1, i * 40, 40, { kind: "video" }));
    }
    // Track 2 (A1): 350 audio clips to reach 1,000+ total clips across tracks.
    for (let i = 0; i < 350; i++) {
      clips.push(
        makeClip(`a1-${i}`, 2, i * 35, 35, { kind: "audio", hasAudio: true }),
      );
    }

    const timeline = normalizeTimeline({
      fps: FPS,
      duration: 20_000,
      tracks: [
        makeTrack(0, "video"),
        makeTrack(1, "video", { locked: true }),
        makeTrack(2, "audio"),
      ],
      clips,
      markers: [],
      range: { in: null, out: null },
    });

    const harness = mountLaneHarness({ timeline, ppf: 2, snapping: false });
    const layout = trackRows(timeline.tracks, ROW_SIZES);
    const { rows } = layout;
    const v1Row = rows.find((r) => r.track.index === 0)!;
    const v2Row = rows.find((r) => r.track.index === 1)!;

    setMediaDrag({
      kind: "composition",
      path: "transitions/dissolve.html",
      seconds: 1,
      hasAudio: false,
      library: {
        name: "dissolve",
        title: "Dissolve",
        kind: "block",
        category: "transitions",
        description: "Cross dissolve transition",
        tags: [],
        duration: 1,
        hasPoster: false,
        variables: [],
        cached: true,
      },
    });

    const ghost = harness.lanes.querySelector(".tl-ghost") as HTMLElement;
    const probes: Array<{ row: Row; frame: number; ppf: number }> = [
      // Exact cut on V1
      { row: v1Row, frame: 4, ppf: 2 },
      // 1f gap (clip v1-1 ends at 34, v1-2 starts at 35) -> NOT a cut
      { row: v1Row, frame: 34, ppf: 2 },
      // Exact 8px boundary: cut at 65, ppf=0.5 -> 8/0.5 = 16 frames away -> frame 81 is exactly 8px (hits)
      { row: v1Row, frame: 81, ppf: 0.5 },
      // Just outside 8px boundary: frame 82 at ppf=0.5 -> 8.5px (misses)
      { row: v1Row, frame: 82, ppf: 0.5 },
      // Zoomed out where multiple cuts sit within 8px (first cut in clip order must win)
      { row: v1Row, frame: 20, ppf: 0.25 },
      // Overlapping long clip region around frame 1200..1500
      { row: v1Row, frame: 1260, ppf: 2 },
      { row: v1Row, frame: 1350, ppf: 4 },
      // Boundary edges: frame 0 and past last clip end
      { row: v1Row, frame: 0, ppf: 2 },
      { row: v1Row, frame: cursor, ppf: 2 },
      { row: v1Row, frame: cursor + 50, ppf: 2 },
      // Locked track V2 cut -> places on new V3 above
      { row: v2Row, frame: 400, ppf: 2 },
      { row: v2Row, frame: 404, ppf: 2 },
      { row: v2Row, frame: 405, ppf: 2 },
      // Deep into 1,000-clip timeline
      { row: v1Row, frame: 10_000, ppf: 4 },
    ];

    for (const probe of probes) {
      harness.setPpf(probe.ppf);
      const scrollX = Math.max(0, Math.floor(probe.frame * probe.ppf - 200));
      harness.setScroll(scrollX, 0);
      const clientX = 100 + probe.frame * probe.ppf - scrollX;
      const clientY = 50 + probe.row.top + probe.row.height / 2;

      const event = makeDragEvent(harness.lanes, clientX, clientY);
      harness.getGestures().handlers.onDragOver(event);

      const expectedCut = referenceTransitionCut(
        timeline,
        probe.row.track.index,
        probe.frame,
        probe.ppf,
      );
      const expectedFrame =
        expectedCut !== undefined ? Math.max(0, expectedCut - 15) : probe.frame;
      const expectedRowTop =
        expectedCut !== undefined
          ? (rows.find(
              (r) =>
                r.track.kind === "video" &&
                r.track.index === probe.row.track.index + 1,
            )?.top ?? layout.newRows.video.top)
          : probe.row.top;

      const expectedX = Math.round(expectedFrame * probe.ppf);
      expect(ghost.style.transform).toBe(
        `translate(${expectedX}px, ${expectedRowTop}px)`,
      );
    }
  });
});

describe("place() incremental DOM updates", () => {
  test("tracks hidden, transforms, trim resize, dynamic mid-drag DOM mounts, and drag cleanup on a 1,000-clip timeline", () => {
    const clips: Clip[] = [];
    for (let i = 0; i < 1000; i++) {
      clips.push(makeClip(`c-${i}`, 0, i * 60, 60, { kind: "video" }));
    }
    const timeline = normalizeTimeline({
      fps: FPS,
      duration: 60_000,
      tracks: [makeTrack(0, "video")],
      clips,
      markers: [],
      range: { in: null, out: null },
    });

    const ppf = 2;
    const harness = mountLaneHarness({
      timeline,
      ppf,
      snapping: false,
      populateDom(lanes, tl, doc) {
        const container = doc.createElement("div");
        container.className = "tl-rows-host";
        lanes.appendChild(container);
        for (let i = 0; i < tl.clips.length; i++) {
          const clip = tl.clips[i]!;
          appendClipNodes(container, doc, clip, {
            withOutline: i < 5,
            withMix: i < 5,
            withSpeed: i < 5,
            withLength: i < 5,
          });
        }
      },
    });

    const v1Row = trackRows(timeline.tracks, ROW_SIZES).rows[0]!;
    const yMid = 50 + v1Row.top + v1Row.height / 2;
    const c0El = harness.lanes.querySelector(
      '[data-clip="c-0"]',
    ) as HTMLElement;
    const c0Label = harness.lanes.querySelector(
      '[data-clip-label="c-0"]',
    ) as HTMLElement;
    const c1El = harness.lanes.querySelector(
      '[data-clip="c-1"]',
    ) as HTMLElement;
    const c1Label = harness.lanes.querySelector(
      '[data-clip-label="c-1"]',
    ) as HTMLElement;
    const c1Outline = harness.lanes.querySelector(
      '[data-clip-outline="c-1"]',
    ) as HTMLElement;
    const c2El = harness.lanes.querySelector(
      '[data-clip="c-2"]',
    ) as HTMLElement;
    const c10El = harness.lanes.querySelector(
      '[data-clip="c-10"]',
    ) as HTMLElement;

    // 1. Start dragging c-0 from its center (frame 30 -> clientX = 160).
    harness
      .getGestures()
      .handlers.onPointerDown(makePointerEvent(c0El, harness.lanes, 160, yMid));

    // Move c-0 right by 60 frames (120px) so it completely overwrites c-1 (frames 60..120).
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(c0El, harness.lanes, 160 + 120, yMid),
      );
    harness.flushRaf();

    expect(c0El.hidden).toBe(false);
    expect(c0El.hasAttribute("data-held")).toBe(true);
    expect(c0El.style.transform).toBe("translate(120px, 0px) scaleX(1)");
    expect(c0Label.style.transform).toBe("translate(120px, 0px)");
    expect(c1El.hidden).toBe(true);
    expect(c1Label.hidden).toBe(true);
    expect(c1Outline.hidden).toBe(true);
    expect(c2El.hidden).toBe(false);
    expect(c10El.hidden).toBe(false);

    // 2. Simulate auto-scroll / React mounting a new DOM node for overwritten c-1
    // and a new DOM node for moved c-0 mid-drag!
    const host = harness.lanes.querySelector(".tl-rows-host") as HTMLElement;
    const freshC1 = harness.document.createElement("div");
    freshC1.setAttribute("data-clip-mix", "c-1");
    host.appendChild(freshC1);
    const freshC0 = harness.document.createElement("div");
    freshC0.setAttribute("data-clip-outline", "c-0");
    host.appendChild(freshC0);

    // Move c-0 by 1 more frame (still overwriting c-1? Wait: moving to +60 frames covers 60..120;
    // move to +120 frames = 240px so c-1 is restored and c-2 is overwritten, first keep covering c-1 by refreshing).
    harness.getGestures().refresh();
    expect(freshC1.hidden).toBe(true);
    expect(freshC0.hasAttribute("data-held")).toBe(true);
    expect(freshC0.style.transform).toBe("translate(120px, 0px) scaleX(1)");

    // 3. Drag further right onto c-2 (+120 frames = +240px): c-1 must unhide (including freshC1), c-2 must hide.
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(c0El, harness.lanes, 160 + 240, yMid),
      );
    harness.flushRaf();

    expect(c1El.hidden).toBe(false);
    expect(c1Label.hidden).toBe(false);
    expect(c1Outline.hidden).toBe(false);
    expect(freshC1.hidden).toBe(false);
    expect(c2El.hidden).toBe(true);
    expect(c0El.style.transform).toBe("translate(240px, 0px) scaleX(1)");

    // 4. Drag back to origin (0 frames): c-2 unhides and c-0 clears transform/data-held.
    harness
      .getGestures()
      .handlers.onPointerMove(makePointerEvent(c0El, harness.lanes, 160, yMid));
    harness.flushRaf();

    expect(c2El.hidden).toBe(false);
    expect(c0El.hasAttribute("data-held")).toBe(false);
    expect(c0El.style.transform).toBe("");
    expect(c0Label.style.transform).toBe("");
    expect(freshC0.hasAttribute("data-held")).toBe(false);
    expect(freshC0.style.transform).toBe("");

    // 5. Move back over c-1 and cancel drag via onPointerCancel -> full cleanup!
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(c0El, harness.lanes, 160 + 120, yMid),
      );
    harness.flushRaf();
    expect(c1El.hidden).toBe(true);

    harness.getGestures().handlers.onPointerCancel();
    expect(c1El.hidden).toBe(false);
    expect(freshC1.hidden).toBe(false);
    expect(c0El.hasAttribute("data-held")).toBe(false);
    expect(c0El.style.transform).toBe("");

    // 5b. Catching c-0 mid-return holds its live offset via holdOffsets(), and releasing as a click cleans up.
    harness.stepFrame(75);
    const midSlide = clipOffset(harness.lanes, "c-0");
    expect(midSlide).not.toBeNull();
    harness
      .getGestures()
      .handlers.onPointerDown(
        makePointerEvent(c0El, harness.lanes, 160 + midSlide!.x, yMid),
      );
    expect(c0El.hasAttribute("data-held")).toBe(true);
    expect(c0El.style.transform).toBe(`translate(${midSlide!.x}px, 0px)`);
    harness.getGestures().handlers.onPointerUp(
      makePointerEvent(c0El, harness.lanes, 160 + midSlide!.x, yMid, {
        timeStamp: 1050,
      }),
    );
    // Let the return slide finish before starting the edge trim test.
    harness.stepFrame(350);
    expect(clipOffset(harness.lanes, "c-0")).toBeNull();
    expect(c0El.hasAttribute("data-held")).toBe(false);
    expect(c0El.style.transform).toBe("");

    // 6. Trim right edge of c-0 (shortening from 60f to 30f -> scale = 0.5) and verify label resize + cancel restore.
    const c0RightEdgeX = 100 + clipBox(timeline.clips[0]!, ppf).width - 2;
    harness
      .getGestures()
      .handlers.onPointerDown(
        makePointerEvent(c0El, harness.lanes, c0RightEdgeX, yMid),
      );
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(c0El, harness.lanes, c0RightEdgeX - 60, yMid),
      );
    harness.flushRaf();

    expect(c0El.style.transform).toBe("translate(0px, 0px) scaleX(0.5)");
    expect(c0Label.style.clipPath).toBe("inset(0 50% 0 0)");
    expect(c0Label.style.getPropertyValue("--grow")).toBe("-60px");
    expect(c0Label.hasAttribute("data-short")).toBe(true);

    harness.getGestures().handlers.onPointerCancel();
    expect(c0El.style.transform).toBe("");
    expect(c0Label.style.clipPath).toBe("");
    expect(c0Label.style.getPropertyValue("--grow") ?? "").toBe("");
    expect(c0Label.hasAttribute("data-short")).toBe(false);
  });

  test("handles commit cleanup, mid-drag timeline updates, and orphan DOM elements without stale state", () => {
    const clips: Clip[] = [];
    for (let i = 0; i < 60; i++) {
      clips.push(makeClip(`c-${i}`, 0, i * 60, 60, { kind: "video" }));
    }
    const timeline = normalizeTimeline({
      fps: FPS,
      duration: 6000,
      tracks: [makeTrack(0, "video")],
      clips,
      markers: [],
      range: { in: null, out: null },
    });

    const ppf = 2;
    const harness = mountLaneHarness({
      timeline,
      ppf,
      snapping: false,
      populateDom(lanes, tl, doc) {
        const host = doc.createElement("div");
        host.className = "tl-rows-host";
        lanes.appendChild(host);
        for (const clip of tl.clips) appendClipNodes(host, doc, clip);
        // Orphan DOM node whose clip id is not in timeline.clips must still be hidden on preview.
        const orphan = doc.createElement("div");
        orphan.setAttribute("data-clip", "orphan-clip");
        host.appendChild(orphan);
      },
    });

    const v1Row = trackRows(timeline.tracks, ROW_SIZES).rows[0]!;
    const yMid = 50 + v1Row.top + v1Row.height / 2;
    const c0El = harness.lanes.querySelector(
      '[data-clip="c-0"]',
    ) as HTMLElement;
    const c1El = harness.lanes.querySelector(
      '[data-clip="c-1"]',
    ) as HTMLElement;
    const orphanEl = harness.lanes.querySelector(
      '[data-clip="orphan-clip"]',
    ) as HTMLElement;

    harness
      .getGestures()
      .handlers.onPointerDown(makePointerEvent(c0El, harness.lanes, 160, yMid));
    harness
      .getGestures()
      .handlers.onPointerMove(
        makePointerEvent(c0El, harness.lanes, 160 + 120, yMid),
      );
    harness.flushRaf();
    expect(c1El.hidden).toBe(true);
    expect(orphanEl.hidden).toBe(true);

    // Unrelated server edit arrives mid-drag (adds a clip far away at c-999):
    // preview re-applies cleanly against the new base timeline.
    const updatedTimeline = normalizeTimeline({
      ...timeline,
      clips: [...timeline.clips, makeClip("c-999", 0, 5000, 60)],
    });
    harness.rerender({ timeline: updatedTimeline });
    expect(c1El.hidden).toBe(true);
    expect(c0El.hasAttribute("data-held")).toBe(true);

    // Release commits the edit and clears all preview transforms and hidden flags.
    harness.getGestures().handlers.onPointerUp(
      makePointerEvent(c0El, harness.lanes, 160 + 120, yMid, {
        timeStamp: 1200,
      }),
    );
    expect(harness.edits).toHaveLength(1);
    expect(c0El.hasAttribute("data-held")).toBe(false);
    expect(c0El.style.transform).toBe("");
    expect(c1El.hidden).toBe(false);
    // Orphan is still not in base timeline, so place(timeline, timeline) hides it consistently with original behavior.
    expect(orphanEl.hidden).toBe(true);
  });

  test("a trimmed clip keeps its speed points, volume points and outline true to its new length, and its speed line drags it sideways", () => {
    const lane = (target: string, points: { t: number; v: number }[]) =>
      serializeAutomation({
        version: HF_AUDIO_AUTOMATION_VERSION,
        lanes: [{ target, points }],
      });
    const timeline = normalizeTimeline({
      fps: FPS,
      duration: 240,
      tracks: [makeTrack(0, "video"), makeTrack(1, "audio")],
      clips: [
        makeClip("ramp", 0, 0, 120, {
          automation: lane(RATE_TARGET, [
            { t: 1, v: 1 },
            { t: 3.5, v: 2 },
          ]),
        }),
        makeClip("sound", 1, 0, 120, {
          kind: "audio",
          hasAudio: true,
          automation: lane("volume", [
            { t: 1, v: 1 },
            { t: 3.5, v: 0.5 },
          ]),
        }),
      ],
      markers: [],
      range: { in: null, out: null },
    });
    const harness = mountLaneHarness({
      timeline,
      ppf: 2,
      snapping: false,
      populateDom(lanes, tl, doc) {
        for (const clip of tl.clips)
          appendClipNodes(lanes, doc, clip, {
            withOutline: true,
            withMix: clip.hasAudio,
            withSpeed: !clip.hasAudio,
          });
        const speed = lanes.querySelector("[data-clip-speed]")!;
        const last = doc.createElement("span");
        last.setAttribute("data-speed-point", "1");
        const line = doc.createElement("span");
        line.setAttribute("data-speed", "line");
        speed.append(last, line);
        for (const index of [0, 1]) {
          const point = doc.createElement("i");
          point.setAttribute("data-point", String(index));
          lanes.querySelector("[data-clip-mix]")!.append(point);
        }
      },
    });
    const find = (selector: string) =>
      harness.lanes.querySelector(selector) as HTMLElement;
    const { handlers } = harness.getGestures();
    const rows = trackRows(timeline.tracks, ROW_SIZES).rows;
    const press = (target: string, track: number, x: number, to: number) => {
      const row = rows.find((item) => item.track.index === track)!;
      const y = 50 + row.top + row.height - 4;
      handlers.onPointerDown(
        makePointerEvent(find(target), harness.lanes, x, y),
      );
      handlers.onPointerMove(
        makePointerEvent(find(target), harness.lanes, to, y),
      );
      harness.flushRaf();
      return y;
    };

    press('[data-clip="ramp"]', 0, 338, 218);
    expect(find('[data-speed-point="0"]').style.getPropertyValue("--at")).toBe(
      "50%",
    );
    expect(find('[data-speed-point="1"]').hidden).toBe(true);
    expect(find('[data-clip="ramp"]').style.transform).toBe(
      "translate(0px, 0px) scaleX(0.5)",
    );
    const outline = find('[data-clip-outline="ramp"]').style;
    expect(outline.transform).toBe("translate(0px, 0px) scaleX(1)");
    expect(outline.width).toBe(
      `calc(${spanBox(0, 120, clipGap(120, 2)).width} * 0.5)`,
    );
    handlers.onPointerCancel();
    expect(find('[data-speed-point="0"]').style.getPropertyValue("--at")).toBe(
      "25%",
    );
    expect(find('[data-speed-point="1"]').hidden).toBe(false);
    expect(outline.width).toBe(spanBox(0, 120, clipGap(120, 2)).width);

    harness.stepFrame(1000);
    press('[data-clip="sound"]', 1, 338, 218);
    expect(find('[data-point="0"]').hidden).toBe(false);
    expect(find('[data-point="1"]').hidden).toBe(true);
    handlers.onPointerCancel();
    expect(find('[data-point="1"]').hidden).toBe(false);

    harness.stepFrame(1000);
    const y = press('[data-speed="line"]', 0, 200, 260);
    handlers.onPointerUp(
      makePointerEvent(find('[data-speed="line"]'), harness.lanes, 260, y, {
        timeStamp: 1500,
      }),
    );
    expect(harness.edits.at(-1)?.commands).toMatchObject([
      { type: "move", clipIds: ["ramp"], by: 30 },
    ]);
  });
});
