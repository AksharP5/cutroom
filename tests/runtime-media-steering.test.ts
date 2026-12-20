import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

interface RuntimeMediaClip {
  el: HTMLMediaElement;
  start: number;
  end: number;
  duration: number;
  mediaStart: number;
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
