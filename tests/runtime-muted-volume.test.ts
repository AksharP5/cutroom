import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { scheduleVolume } from "../vendor/hyperframes/packages/core/src/runtime/audioFx";

interface RuntimeMediaClip {
  el: HTMLMediaElement;
  start: number;
  end: number;
  duration: number;
  mediaStart: number;
  playbackRate: number;
  loop: boolean;
  volume?: number | null;
}

interface MediaRuntimeModule {
  applyRuntimeUserVolume: (el: HTMLMediaElement, userVolume: number) => void;
  evictMediaSyncState: (
    el: HTMLMediaElement,
    skipVolumeRestore?: boolean,
  ) => void;
  silenceRuntimeMedia: (el: HTMLMediaElement) => void;
  syncRuntimeMedia: (params: {
    clips: RuntimeMediaClip[];
    timeSeconds: number;
    playing: boolean;
    playbackRate: number;
    userVolume?: number;
    isWebAudioOwned?: (el: HTMLMediaElement) => boolean;
    isWebAudioRouted?: (el: HTMLMediaElement) => boolean;
    isWebAudioMediaElement?: (el: HTMLMediaElement) => boolean;
    onElementVolume?: (
      el: HTMLMediaElement,
      effectiveVolume: number,
      authorVolume: number,
      clipGain: number,
      unfadedVolume?: number,
    ) => void;
    getCompositionDuration: () => number;
  }) => void;
}

interface WebAudioTransportInstance {
  ownsElement: (el: HTMLMediaElement) => boolean;
  routesElement: (el: HTMLMediaElement) => boolean;
  routesMediaElement: (el: HTMLMediaElement) => boolean;
}

interface WebAudioTransportModule {
  WebAudioTransport: new () => WebAudioTransportInstance;
}

let applyRuntimeUserVolume: MediaRuntimeModule["applyRuntimeUserVolume"];
let evictMediaSyncState: MediaRuntimeModule["evictMediaSyncState"];
let silenceRuntimeMedia: MediaRuntimeModule["silenceRuntimeMedia"];
let syncRuntimeMedia: MediaRuntimeModule["syncRuntimeMedia"];
let WebAudioTransport: WebAudioTransportModule["WebAudioTransport"];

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
  const mediaPath = new URL(
    "../vendor/hyperframes/packages/core/src/runtime/media.ts",
    import.meta.url,
  ).href;
  const transportPath = new URL(
    "../vendor/hyperframes/packages/core/src/runtime/webAudioTransport.ts",
    import.meta.url,
  ).href;
  const mediaMod = (await import(mediaPath)) as MediaRuntimeModule;
  const transportMod = (await import(transportPath)) as WebAudioTransportModule;
  applyRuntimeUserVolume = mediaMod.applyRuntimeUserVolume;
  evictMediaSyncState = mediaMod.evictMediaSyncState;
  silenceRuntimeMedia = mediaMod.silenceRuntimeMedia;
  syncRuntimeMedia = mediaMod.syncRuntimeMedia;
  WebAudioTransport = transportMod.WebAudioTransport;
});

afterAll(() => {
  if (!hadWindow) {
    delete (globalThis as Record<string, unknown>).window;
  } else {
    (globalThis as Record<string, unknown>).window = previousWindow;
  }
});

function makeAudio(html: string, initialVolume = 1): HTMLAudioElement {
  const { document } = parseHTML(
    `<!doctype html><html><body>${html}</body></html>`,
  );
  const audio = document.querySelector("audio") as unknown as HTMLAudioElement;
  let volume = initialVolume;
  Object.defineProperties(audio, {
    volume: {
      configurable: true,
      get: () => volume,
      set: (next: number) => {
        volume = next;
      },
    },
    paused: { configurable: true, value: true, writable: true },
    ended: { configurable: true, value: false, writable: true },
    muted: { configurable: true, value: false, writable: true },
    defaultMuted: { configurable: true, value: false, writable: true },
    currentTime: { configurable: true, value: 0, writable: true },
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

function makeClip(
  el: HTMLAudioElement,
  overrides: Partial<RuntimeMediaClip> = {},
): RuntimeMediaClip {
  return {
    el,
    start: 0,
    end: 2,
    duration: 2,
    mediaStart: 0,
    playbackRate: 1,
    loop: false,
    ...overrides,
  };
}

test("evicting a data-hidden audio clip keeps volume at 0 and restores its baseline once unhidden", () => {
  const audio = makeAudio('<audio src="Music.wav"></audio>', 0.65);
  const clip = makeClip(audio);
  const sync = (timeSeconds: number, userVolume = 1) =>
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds,
      playing: false,
      playbackRate: 1,
      userVolume,
      getCompositionDuration: () => 4,
    });

  sync(0.5, 1);
  expect(audio.volume).toBeCloseTo(0.65, 5);

  audio.setAttribute("data-hidden", "");
  sync(1.0, 1);
  expect(audio.volume).toBe(0);

  // Leaving the clip window evicts sync state; a muted/hidden track must stay silent.
  sync(2.5, 1);
  expect(audio.volume).toBe(0);

  // Unhiding and re-entering restores the pre-mute script baseline instead of mistaking 0 for it.
  audio.removeAttribute("data-hidden");
  sync(0.5, 1);
  expect(audio.volume).toBeCloseTo(0.65, 5);
});

test("evictMediaSyncState on a never-synced hidden element silences it without losing its script baseline", () => {
  const audio = makeAudio(
    '<audio src="Music.wav" data-hidden=""></audio>',
    0.7,
  );
  const clip = makeClip(audio);

  evictMediaSyncState(audio);
  expect(audio.volume).toBe(0);

  audio.removeAttribute("data-hidden");
  syncRuntimeMedia({
    clips: [clip],
    timeSeconds: 0.5,
    playing: false,
    playbackRate: 1,
    userVolume: 1,
    getCompositionDuration: () => 4,
  });
  expect(audio.volume).toBeCloseTo(0.7, 5);
});

test("applyRuntimeUserVolume keeps a data-hidden element silent and preserves its baseline", () => {
  const audio = makeAudio('<audio src="Music.wav"></audio>', 0.8);
  audio.setAttribute("data-hidden", "");

  applyRuntimeUserVolume(audio, 0.5);
  expect(audio.volume).toBe(0);

  audio.removeAttribute("data-hidden");
  applyRuntimeUserVolume(audio, 0.5);
  expect(audio.volume).toBeCloseTo(0.4, 5);
});

test("routesMediaElement distinguishes media-element sources from buffer sources while routesElement covers both", () => {
  const bufferEl = makeAudio(
    '<audio src="Music.wav" data-volume="0.5"></audio>',
    1,
  );
  const mediaEl = makeAudio('<audio src="Voice.wav"></audio>', 1);
  const transport = new WebAudioTransport();
  const internal = transport as unknown as {
    _paused: boolean;
    _activeSources: Array<{
      el: HTMLMediaElement;
      sourceKind: "buffer" | "media-element";
    }>;
  };
  internal._paused = false;
  internal._activeSources = [
    { el: bufferEl, sourceKind: "buffer" },
    { el: mediaEl, sourceKind: "media-element" },
  ];

  expect(transport.routesElement(bufferEl)).toBe(true);
  expect(transport.routesElement(mediaEl)).toBe(true);
  expect(transport.routesMediaElement(bufferEl)).toBe(false);
  expect(transport.routesMediaElement(mediaEl)).toBe(true);

  // A hidden buffer-owned clip still gets el.volume = 0 while preserving its WebAudio clipGain.
  bufferEl.setAttribute("data-hidden", "");
  let seenClipGain = -1;
  syncRuntimeMedia({
    clips: [makeClip(bufferEl, { volume: 0.5 })],
    timeSeconds: 0.5,
    playing: true,
    playbackRate: 1,
    userVolume: 1,
    isWebAudioOwned: (el) => transport.ownsElement(el),
    isWebAudioRouted: (el) => transport.routesElement(el),
    isWebAudioMediaElement: (el) => transport.routesMediaElement(el),
    onElementVolume: (_el, _effective, _author, clipGain) => {
      seenClipGain = clipGain;
    },
    getCompositionDuration: () => 4,
  });
  expect(bufferEl.volume).toBe(0);
  expect(seenClipGain).toBeCloseTo(0.5, 5);
});

test("muting a playing script-authored clip via silenceRuntimeMedia preserves its baseline across slider drags and unmute", () => {
  const audio = makeAudio('<audio src="Voice.wav"></audio>', 0.4);
  const clip = makeClip(audio);
  const sync = (timeSeconds: number, playing: boolean, userVolume: number) =>
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds,
      playing,
      playbackRate: 1,
      userVolume,
      getCompositionDuration: () => 4,
    });

  // Playing natively at 100% monitor volume -> script baseline 0.4.
  sync(0.5, true, 1);
  expect(audio.volume).toBeCloseTo(0.4, 5);

  // Mid-playback visibility hide uses silenceRuntimeMedia instead of a raw el.volume = 0 write.
  audio.setAttribute("data-hidden", "");
  silenceRuntimeMedia(audio);
  expect(audio.volume).toBe(0);

  // Monitor slider dragged to 25% while muted, then paused.
  applyRuntimeUserVolume(audio, 0.25);
  expect(audio.volume).toBe(0);
  sync(0.6, false, 0.25);
  expect(audio.volume).toBe(0);

  // Unmute, seek out (evict), and seek back in: must restore 0.4 * 0.25 = 0.10.
  audio.removeAttribute("data-hidden");
  sync(2.5, false, 0.25);
  expect(audio.volume).toBeCloseTo(0.4, 5);
  sync(0.5, false, 0.25);
  expect(audio.volume).toBeCloseTo(0.1, 5);
});

test("buffer-owned playback before first native sync preserves script-authored volume on pause", () => {
  const audio = makeAudio('<audio src="Music.wav"></audio>', 0.4);
  const clip = makeClip(audio);
  const transport = new WebAudioTransport();
  const internal = transport as unknown as {
    _paused: boolean;
    _activeSources: Array<{
      el: HTMLMediaElement;
      sourceKind: "buffer" | "media-element";
    }>;
  };
  internal._paused = false;
  internal._activeSources = [{ el: audio, sourceKind: "buffer" }];

  // First sync occurs while already routed as a decoded buffer at 50% monitor volume.
  syncRuntimeMedia({
    clips: [clip],
    timeSeconds: 0.5,
    playing: true,
    playbackRate: 1,
    userVolume: 0.5,
    isWebAudioOwned: (el) => transport.ownsElement(el),
    isWebAudioRouted: (el) => transport.routesElement(el),
    isWebAudioMediaElement: (el) => transport.routesMediaElement(el),
    getCompositionDuration: () => 4,
  });
  // Native element baseline (0.4) must not be overwritten with routed gain * monitor (0.5).
  expect(audio.volume).toBeCloseTo(0.4, 5);

  // Pausing drops WebAudio routing; first native sync must apply 0.4 * 0.5 = 0.20.
  internal._paused = true;
  syncRuntimeMedia({
    clips: [clip],
    timeSeconds: 0.5,
    playing: false,
    playbackRate: 1,
    userVolume: 0.5,
    isWebAudioOwned: (el) => transport.ownsElement(el),
    isWebAudioRouted: (el) => transport.routesElement(el),
    isWebAudioMediaElement: (el) => transport.routesMediaElement(el),
    getCompositionDuration: () => 4,
  });
  expect(audio.volume).toBeCloseTo(0.2, 5);
});

test("seeking a 115% clip keeps held volume unchanged through the last sample before the key", () => {
  // Frame 31 at 29.97 fps lands 7 ns after sample 1559 on this seek.
  const key = 1.034367;
  const elapsed = 1.152171 / 1.15;
  const scheduledAt = 2048 / 48_000;
  for (const start of [0, 1]) {
    const changes: [number, number][] = [];
    const param = {
      cancelScheduledValues() {},
      setValueAtTime(value: number, at: number) {
        changes.push([at, value]);
      },
      linearRampToValueAtTime() {
        throw new Error("A ramp can mix the next level into the held sample");
      },
    } as unknown as AudioParam;
    const points = [
      { t: 0, v: start, ease: "hold" as const },
      { t: key, v: 1 - start },
    ];
    scheduleVolume(
      { param },
      { version: 1, lanes: [{ target: "volume", points }] },
      { scheduledAt, elapsed, rate: 1 },
    );
    expect(changes).toEqual([
      [scheduledAt, start],
      [scheduledAt + (key - elapsed), 1 - start],
    ]);
  }
});
