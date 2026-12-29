import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { Clip } from "../src/shared/timeline/schema";
import { withSpeedPoints } from "../src/shared/timeline/speed";

const g = globalThis as Record<string, unknown>;
const patched = [
  "window",
  "localStorage",
  "sessionStorage",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "AudioContext",
  "AudioWorkletNode",
  "createImageBitmap",
  "Worker",
];
const originals = new Map(
  patched.map((name) => [name, Object.getOwnPropertyDescriptor(g, name)]),
);
afterAll(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(g, name, descriptor);
    else delete g[name];
  }
});

const store = new Map<string, string>();
g.window = Object.assign(Object.create(globalThis), {
  setTimeout,
  clearTimeout,
});
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v),
  removeItem: (k: string) => store.delete(k),
};
g.sessionStorage = {
  getItem: () => null,
  setItem() {},
  removeItem() {},
};
g.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});
g.requestAnimationFrame = () => 1;
g.cancelAnimationFrame = () => {};

// Vite's ?worker&url import resolves to a URL string in the browser bundle.
void mock.module("../src/client/scrubAudio/worklet.ts?worker&url", () => ({
  default: "mock://scrub-worklet.js",
}));

const { startScrubAudio } = await import("../src/client/scrubAudio/engine");
const { frameAtScrubPointer, transport } =
  await import("../src/client/edit/transport");
const { tapScopes, useScopes } =
  await import("../src/client/edit/scopes/scopes.ts");
const { useWorkspace } = await import("../src/client/workspace");
const { clampSpeedPointFrame } =
  await import("../src/client/edit/inspector/SpeedRows");

const flush = async (turns = 6) => {
  for (let i = 0; i < turns; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

function trackUnhandledRejections() {
  const errors: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    errors.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  return {
    errors,
    stop: () => {
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

afterEach(() => {
  transport.dispatch({ type: "stop" });
  transport.setTimeline({
    fps: { num: 30, den: 1 },
    duration: 0,
    range: { in: null, out: null },
  });
  useScopes.setState({ open: false, traces: null });
});

test("scrub audio closes and resets state on addModule rejection so a later attempt succeeds", async () => {
  const rejections = trackUnhandledRejections();
  const warn = console.warn;
  console.warn = () => {};

  const contexts: {
    state: AudioContextState;
    closed: number;
    addModuleCalls: number;
    resumeCalls: number;
  }[] = [];
  const posted: unknown[] = [];
  let attempt = 0;

  class FakeAudioContext {
    state: AudioContextState = "running";
    outputLatency = 0;
    destination = {};
    closed = 0;
    addModuleCalls = 0;
    resumeCalls = 0;
    audioWorklet = {
      addModule: () => {
        this.addModuleCalls++;
        if (attempt++ === 0)
          return Promise.reject(new Error("worklet failed to load"));
        return Promise.resolve();
      },
    };
    constructor() {
      contexts.push(this);
    }
    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }
    getOutputTimestamp() {
      return { contextTime: 1, performanceTime: performance.now() };
    }
    resume() {
      this.resumeCalls++;
      this.state = "running";
      return Promise.resolve();
    }
    suspend() {
      this.state = "suspended";
      return Promise.resolve();
    }
    close() {
      this.closed++;
      this.state = "closed";
      return Promise.reject(new Error("close failed"));
    }
  }
  class FakeAudioWorkletNode {
    port = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage: (message: unknown) => {
        posted.push(message);
      },
    };
    connect() {}
  }

  g.AudioContext = FakeAudioContext;
  g.AudioWorkletNode = FakeAudioWorkletNode;

  transport.setTimeline({
    fps: { num: 30, den: 1 },
    duration: 300,
    range: { in: null, out: null },
  });
  useWorkspace.setState({ audioScrubbing: true });
  const stop = startScrubAudio(() => true);

  try {
    transport.dispatch({ type: "shuttle", dir: "forward", fast: false });
    transport.dispatch({ type: "shuttle", dir: "forward", fast: false });
    await flush();

    // First attempt failed: closed context, reset audio to null, and did not spin.
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.closed).toBe(1);
    expect((g.window as Window).cutroomScrubAudio?.context()).toBeNull();
    expect(rejections.errors).toEqual([]);

    // Next user gesture creates a fresh AudioContext and succeeds.
    transport.dispatch({ type: "stop" });
    transport.dispatch({ type: "shuttle", dir: "forward", fast: true });
    await flush();

    expect(contexts).toHaveLength(2);
    expect((g.window as Window).cutroomScrubAudio?.context()).toBe("running");
    expect(
      posted.some(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "run",
      ),
    ).toBe(true);
    expect(rejections.errors).toEqual([]);
  } finally {
    stop();
    console.warn = warn;
    rejections.stop();
  }
});

test("scrub audio does not spin or leak unhandled rejections when AudioContext.resume rejects", async () => {
  const rejections = trackUnhandledRejections();
  let resumeCalls = 0;
  let shouldReject = true;
  const posted: unknown[] = [];

  class FakeAudioContext {
    state: AudioContextState = "suspended";
    outputLatency = 0;
    destination = {};
    audioWorklet = {
      addModule: () => Promise.resolve(),
    };
    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }
    getOutputTimestamp() {
      return { contextTime: 1, performanceTime: performance.now() };
    }
    resume() {
      resumeCalls++;
      if (shouldReject) return Promise.reject(new Error("NotAllowedError"));
      this.state = "running";
      return Promise.resolve();
    }
    suspend() {
      this.state = "suspended";
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }
  class FakeAudioWorkletNode {
    port = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage: (message: unknown) => {
        posted.push(message);
      },
    };
    connect() {}
  }

  g.AudioContext = FakeAudioContext;
  g.AudioWorkletNode = FakeAudioWorkletNode;

  transport.setTimeline({
    fps: { num: 30, den: 1 },
    duration: 300,
    range: { in: null, out: null },
  });
  useWorkspace.setState({ audioScrubbing: true });
  const stop = startScrubAudio(() => true);

  try {
    // Enter 2x shuttle while suspended.
    transport.dispatch({ type: "shuttle", dir: "forward", fast: true });
    await flush(10);

    // Must attempt resume once without spinning or producing unhandled rejections.
    expect(resumeCalls).toBe(1);
    expect(rejections.errors).toEqual([]);

    // A step retries resume. A newer seek must cancel the step before it can sound.
    shouldReject = false;
    transport.step(1);
    transport.seek(120);
    await flush();
    expect(posted).not.toContainEqual(
      expect.objectContaining({ type: "frame" }),
    );
    transport.step(1);
    expect(posted).toContainEqual({
      type: "frame",
      position: 121 * 1600,
      length: 1600,
    });
    transport.seek(0);
    expect(posted.at(-1)).toEqual({ type: "stop" });

    transport.dispatch({ type: "shuttle", dir: "forward", fast: true });
    await flush();

    expect(resumeCalls).toBe(2);
    expect((g.window as Window).cutroomScrubAudio?.context()).toBe("running");
    expect(
      posted.some(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "run",
      ),
    ).toBe(true);
    expect(rejections.errors).toEqual([]);
  } finally {
    stop();
    rejections.stop();
  }
});

test("scopes closes fulfilled sibling bitmaps on partial createImageBitmap failure and recovers from worker errors", async () => {
  const rejections = trackUnhandledRejections();
  const createdWorkers: FakeWorker[] = [];

  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: ((event: MessageEvent) => void) | null = null;
    posted: ImageBitmap[][] = [];
    postMessage(layers: ImageBitmap[]) {
      this.posted.push(layers);
    }
    constructor() {
      createdWorkers.push(this);
    }
  }

  const fakeBitmap = () => ({
    closed: false,
    width: 1,
    height: 1,
    close() {
      this.closed = true;
    },
  });

  g.Worker = FakeWorker;
  useWorkspace.setState({ inspector: true });
  useScopes.setState({ open: true });

  try {
    // 1. Partial createImageBitmap failure closes fulfilled sibling bitmap with no unhandled rejection.
    const goodCanvas = { id: "good" } as unknown as HTMLCanvasElement;
    const brokenCanvas = { id: "broken" } as unknown as HTMLCanvasElement;
    const sibling = fakeBitmap();
    g.createImageBitmap = (canvas: HTMLCanvasElement) =>
      canvas === goodCanvas
        ? Promise.resolve(sibling)
        : Promise.reject(new Error("0x0 canvas"));

    tapScopes([goodCanvas, brokenCanvas], false);
    await flush();

    expect(sibling.closed).toBe(true);
    expect(createdWorkers).toHaveLength(0);
    expect(rejections.errors).toEqual([]);

    // 2. worker.onerror resets reading state and closes queued waiting bitmaps.
    const frames = [fakeBitmap(), fakeBitmap(), fakeBitmap(), fakeBitmap()];
    let index = 0;
    g.createImageBitmap = () => Promise.resolve(frames[index++]!);

    tapScopes([goodCanvas], false);
    await flush();
    expect(createdWorkers).toHaveLength(1);
    const worker = createdWorkers[0]!;
    expect(worker.posted).toHaveLength(1);

    // Queue a waiting bitmap while the worker is busy reading frame 0.
    tapScopes([goodCanvas], false);
    await flush();
    expect(worker.posted).toHaveLength(1);
    expect(frames[1]!.closed).toBe(false);

    // Trigger worker.onerror: queued waiting bitmap must close and reading must reset.
    worker.onerror?.({} as ErrorEvent);
    expect(frames[1]!.closed).toBe(true);

    // Subsequent tapScopes posts directly instead of deadlocking forever.
    tapScopes([goodCanvas], false);
    await flush();
    expect(worker.posted).toHaveLength(2);

    // worker.onmessageerror also clears reading and closes queued waiting bitmaps.
    tapScopes([goodCanvas], false);
    await flush();
    expect(worker.posted).toHaveLength(2);
    worker.onmessageerror?.({} as MessageEvent);
    expect(frames[3]!.closed).toBe(true);
    expect(rejections.errors).toEqual([]);
  } finally {
    rejections.stop();
  }
});

test("clampSpeedPointFrame keeps closely spaced fractional points strictly ordered and valid for withSpeedPoints", () => {
  const fps = { num: 30, den: 1 };
  const clip: Clip = {
    id: "clip-1",
    track: 0,
    kind: "video",
    start: 0,
    duration: 120,
    mediaStart: 0,
    playbackRate: 1,
    src: "a.mp4",
    sourceDuration: 20,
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
  };

  // Closely spaced fractional points (10.2, 10.5, 11.0): no integer frame sits strictly between 10.2 and 11.0.
  for (const target of [0, 10, 10.2, 10.5, 11, 11.5, 20]) {
    const clamped = clampSpeedPointFrame(target, 10.2, 11.0);
    expect(clamped).toBeGreaterThan(10.2);
    expect(clamped).toBeLessThan(11.0);
    expect(() =>
      withSpeedPoints(
        clip,
        [
          { frame: 10.2, speed: 1 },
          { frame: clamped, speed: 1.5 },
          { frame: 11.0, speed: 1 },
        ],
        fps,
      ),
    ).not.toThrow();
  }

  // Exact in-range fractional point stays untouched when changing speed vertically.
  expect(clampSpeedPointFrame(10.5, 10.2, 11.0)).toBe(10.5);

  // Ultra-tight fractional gap still stays strictly between neighbours.
  const tight = clampSpeedPointFrame(12, 10.001, 10.002);
  expect(tight).toBeGreaterThan(10.001);
  expect(tight).toBeLessThan(10.002);

  // Integer-frame snapping is preserved when whole frames fit between neighbours.
  expect(clampSpeedPointFrame(12, 10, 15)).toBe(12);
  expect(clampSpeedPointFrame(9, 10, 15)).toBe(11);
  expect(clampSpeedPointFrame(20, 10, 15)).toBe(14);
  expect(clampSpeedPointFrame(15, 10, 12)).toBe(11);

  // Open-ended bounds work even past clip edges.
  expect(clampSpeedPointFrame(5, undefined, -0.2)).toBe(-1);
  expect(clampSpeedPointFrame(5, 10, undefined)).toBe(11);
});

test("frameAtScrubPointer guards zero, negative, and non-finite dimensions against NaN", () => {
  expect(frameAtScrubPointer(50, { left: 10, width: 0 }, 100)).toBe(0);
  expect(frameAtScrubPointer(50, { left: 10, width: -20 }, 100)).toBe(0);
  expect(frameAtScrubPointer(50, { left: 10, width: Number.NaN }, 100)).toBe(0);
  expect(frameAtScrubPointer(50, { left: 10, width: 100 }, 0)).toBe(0);
  expect(frameAtScrubPointer(50, { left: 10, width: 100 }, -10)).toBe(0);
  expect(frameAtScrubPointer(Number.NaN, { left: 10, width: 100 }, 100)).toBe(
    0,
  );

  // Normal scrubbing still maps accurately and clamps to [0, duration - 1].
  expect(frameAtScrubPointer(10, { left: 10, width: 100 }, 100)).toBe(0);
  expect(frameAtScrubPointer(60, { left: 10, width: 100 }, 100)).toBe(50);
  expect(frameAtScrubPointer(200, { left: 10, width: 100 }, 100)).toBe(99);
  expect(frameAtScrubPointer(-50, { left: 10, width: 100 }, 100)).toBe(0);

  // transport.seek clamps non-finite frames to 0 instead of propagating NaN.
  transport.setTimeline({
    fps: { num: 30, den: 1 },
    duration: 100,
    range: { in: null, out: null },
  });
  transport.seek(Number.NaN);
  expect(transport.use.getState().frame).toBe(0);
});
