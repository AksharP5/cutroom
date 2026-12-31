import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

interface RuntimeMediaClip {
  el: HTMLMediaElement;
  start: number;
  end: number;
  duration: number;
  mediaStart: number;
  sourceDuration?: number;
  playbackRate: number;
  loop: boolean;
}

interface MediaRuntimeModule {
  syncRuntimeMedia: (params: {
    clips: RuntimeMediaClip[];
    timeSeconds: number;
    playing: boolean;
    playbackRate: number;
    followsClock?: (el: HTMLMediaElement) => boolean;
    isWebAudioMediaElement?: (el: HTMLMediaElement) => boolean;
    gateElement?: (
      el: HTMLMediaElement,
      opensIn: number | null,
      closesIn: number | null,
    ) => void;
    holdBack?: (el: HTMLMediaElement, seconds: number) => void;
    getCompositionDuration: () => number;
  }) => void;
}

interface Clock {
  attachAudioSource: (source: {
    el: HTMLMediaElement;
    compositionStart: number;
    mediaStart: number;
  }) => void;
  detachAudioSource: () => void;
  play: () => boolean;
  now: () => number;
  follows: (el: HTMLMediaElement) => boolean;
}

interface ClockModule {
  TransportClock: new (opts: { nowMs: () => number }) => Clock;
}

let syncRuntimeMedia: MediaRuntimeModule["syncRuntimeMedia"];
let TransportClock: ClockModule["TransportClock"];

const hadWindow = "window" in globalThis;
const previousWindow = (globalThis as Record<string, unknown>).window;

beforeAll(async () => {
  if (!hadWindow) {
    const stubWindow: Record<string, unknown> = {};
    stubWindow.parent = stubWindow;
    stubWindow.addEventListener = () => {};
    stubWindow.removeEventListener = () => {};
    (globalThis as Record<string, unknown>).window = stubWindow;
  }
  const runtime = (file: string) =>
    new URL(
      `../vendor/hyperframes/packages/core/src/runtime/${file}`,
      import.meta.url,
    ).href;
  ({ syncRuntimeMedia } = (await import(
    runtime("media.ts")
  )) as MediaRuntimeModule);
  ({ TransportClock } = (await import(runtime("clock.ts"))) as ClockModule);
});

afterAll(() => {
  if (!hadWindow) delete (globalThis as Record<string, unknown>).window;
  else (globalThis as Record<string, unknown>).window = previousWindow;
});

function playingAudio(currentTime: number): HTMLAudioElement {
  const { document } = parseHTML(
    '<!doctype html><html><body><audio src="voice.wav"></audio></body></html>',
  );
  const audio = document.querySelector("audio") as unknown as HTMLAudioElement;
  Object.defineProperties(audio, {
    volume: { configurable: true, value: 1, writable: true },
    paused: { configurable: true, value: false, writable: true },
    ended: { configurable: true, value: false, writable: true },
    muted: { configurable: true, value: false, writable: true },
    defaultMuted: { configurable: true, value: false, writable: true },
    seeking: { configurable: true, value: false, writable: true },
    currentTime: { configurable: true, value: currentTime, writable: true },
    duration: { configurable: true, value: 600, writable: true },
    readyState: { configurable: true, value: 4, writable: true },
    networkState: { configurable: true, value: 1, writable: true },
    playbackRate: { configurable: true, value: 1, writable: true },
    preload: { configurable: true, value: "auto", writable: true },
    error: { configurable: true, value: null, writable: true },
    pause: { configurable: true, value: () => {} },
    play: { configurable: true, value: () => Promise.resolve() },
  });
  return audio;
}

const clipOf = (el: HTMLMediaElement): RuntimeMediaClip => ({
  el,
  start: 0,
  end: 600,
  duration: 600,
  mediaStart: 0,
  playbackRate: 1,
  loop: false,
});

test("media sync leaves the element the playhead follows at its rate, and still steers the others", () => {
  const followed = playingAudio(99.99);
  const other = playingAudio(99.99);
  const sync = (timeSeconds: number) =>
    syncRuntimeMedia({
      clips: [clipOf(followed), clipOf(other)],
      timeSeconds,
      playing: true,
      playbackRate: 1,
      followsClock: (el) => el === followed,
      getCompositionDuration: () => 600,
    });
  sync(99.99);

  // A long frame: both ran 60 ms past the playhead read that this pass uses.
  followed.currentTime = other.currentTime = 100.06;
  followed.playbackRate = 0.97;
  sync(100);

  expect(followed.playbackRate).toBe(1);
  expect(followed.currentTime).toBe(100.06);
  expect(other.playbackRate).toBeCloseTo(0.97, 6);
});

test("a click starting at Play can finish a block late unless the editor trimmed it", () => {
  const playUntilCut = (duration: number) => {
    const closes: (number | null)[] = [];
    const el = Object.assign(playingAudio(0.48), { duration: 0.5 });
    Object.defineProperty(el, "pause", {
      value: () => Object.assign(el, { paused: true }),
    });
    const clip = {
      ...clipOf(el),
      mediaStart: 0.48,
      sourceDuration: el.duration,
      end: duration,
      duration,
    };
    const sync = (timeSeconds: number) =>
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds,
        playing: true,
        playbackRate: 1,
        isWebAudioMediaElement: () => true,
        gateElement: (_, __, closesIn) => closes.push(closesIn),
        getCompositionDuration: () => 1,
      });
    sync(0);
    el.currentTime = 0.48 + duration - 0.001;
    sync(duration + 0.001);
    return { closes, paused: el.paused };
  };
  expect(playUntilCut(0.02)).toEqual({ closes: [null], paused: false });
  expect(playUntilCut(0.01)).toEqual({ closes: [0.01], paused: true });
});

test("the sound after a split is held back into step with the sound before it", () => {
  // 15 ms ahead of the playhead, as a sound can be after Play: near enough not to be steered.
  const before = playingAudio(5.015);
  const after = Object.assign(playingAudio(5.2), { paused: true });
  Object.defineProperties(after, {
    HAVE_FUTURE_DATA: { value: 3 },
    play: {
      value: async () => {
        Object.assign(after, { paused: false });
      },
    },
  });
  const piece = { duration: 6, playbackRate: 1, loop: false };
  let held = 0;
  for (const elapsed of [0, 0.1, 0.2, 0.3]) {
    before.currentTime = 5.015 + elapsed;
    if (!after.paused) after.currentTime = 5.2 + elapsed;
    syncRuntimeMedia({
      clips: [
        { ...piece, el: before, start: 0, end: 5.5, mediaStart: 0 },
        { ...piece, el: after, start: 5.5, end: 11.5, mediaStart: 5.5 },
      ],
      timeSeconds: 5 + elapsed,
      playing: true,
      playbackRate: 1,
      isWebAudioMediaElement: () => true,
      gateElement: () => {},
      holdBack: (_, seconds) => {
        held = seconds;
      },
      getCompositionDuration: () => 12,
    });
  }
  expect(held).toBeCloseTo(after.currentTime - before.currentTime, 3);
});

test("a sound that carries on after a split is cued just before it, so it is heard as the one before it ends", () => {
  const cuedFor = (mediaStart: number) => {
    const before = playingAudio(4.5);
    const after = Object.assign(playingAudio(0), { paused: true });
    Object.defineProperty(after, "HAVE_METADATA", { value: 1 });
    const piece = { duration: 6, playbackRate: 1, loop: false };
    const page = globalThis as Record<string, unknown>;
    const previousDocument = page.document;
    page.document = { visibilityState: "visible" };
    try {
      syncRuntimeMedia({
        clips: [
          { ...piece, el: before, start: 0, end: 5.5, mediaStart: 0 },
          { ...piece, el: after, start: 5.5, end: 11.5, mediaStart },
        ],
        timeSeconds: 4.5,
        playing: true,
        playbackRate: 1,
        isWebAudioMediaElement: () => true,
        gateElement: () => {},
        getCompositionDuration: () => 12,
      });
    } finally {
      page.document = previousDocument;
    }
    return after.currentTime;
  };
  // An element's sound reaches the mix 10 to 25 ms after the time it reports.
  expect(cuedFor(5.5)).toBeGreaterThan(5.4);
  expect(cuedFor(5.5)).toBeLessThan(5.475);
  // After a jump cut, sound from before the clip's start would not belong.
  expect(cuedFor(20)).toBeCloseTo(20, 3);
});

test("a sound whose early start the page misses plays from its clip's start without a seek", () => {
  const seeks: number[] = [];
  let at = 0;
  const el = Object.assign(playingAudio(0), { paused: true });
  Object.defineProperties(el, {
    HAVE_METADATA: { value: 1 },
    HAVE_FUTURE_DATA: { value: 3 },
    currentTime: {
      get: () => at,
      set: (time: number) => seeks.push((at = time)),
    },
    play: {
      value: async () => {
        Object.assign(el, { paused: false });
      },
    },
  });
  const sync = (timeSeconds: number) =>
    syncRuntimeMedia({
      clips: [{ ...clipOf(el), start: 5.5, end: 11.5, mediaStart: 20 }],
      timeSeconds,
      playing: true,
      playbackRate: 1,
      isWebAudioMediaElement: () => true,
      gateElement: () => {},
      getCompositionDuration: () => 12,
    });
  const page = globalThis as Record<string, unknown>;
  const previousDocument = page.document;
  page.document = { visibilityState: "visible" };
  try {
    sync(4.3);
    // The page is busy for over a second.
    sync(5.55);
  } finally {
    page.document = previousDocument;
  }
  expect(el.paused).toBe(false);
  expect(seeks.map((time) => time.toFixed(2))).toEqual(["20.00"]);
});

test("the clock follows an element only while it plays from that element's reading", () => {
  let nowMs = 0;
  const clock = new TransportClock({ nowMs: () => nowMs });
  const el = playingAudio(5);
  clock.attachAudioSource({ el, compositionStart: 0, mediaStart: 0 });
  expect(clock.follows(el)).toBe(false);

  clock.play();
  nowMs = 20;
  clock.now();
  expect(clock.follows(el)).toBe(true);

  clock.detachAudioSource();
  expect(clock.follows(el)).toBe(false);
});
