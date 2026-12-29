import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { toFrames } from "../src/shared/timeline/apply";
import type { Fps } from "../src/shared/timeline/schema";
import { transport, useTransport } from "../src/client/edit/transport";
import type { RuntimePlayer } from "../src/client/edit/transport";

// The playback loop runs on animation frames; these tests drive them by hand.
let callbacks: FrameRequestCallback[] = [];
let now = 0;
let clock: Mock<() => number>;
beforeEach(() => {
  callbacks = [];
  now = 0;
  globalThis.requestAnimationFrame = (callback) => callbacks.push(callback);
  globalThis.cancelAnimationFrame = () => {
    callbacks = [];
  };
  clock = spyOn(performance, "now").mockImplementation(() => now);
});
afterEach(() => {
  transport.attach(null);
  clock.mockRestore();
  Reflect.deleteProperty(globalThis, "requestAnimationFrame");
  Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
});

/** A runtime whose clock moves only when told, and stops by itself at its length. */
function runtime(length: number) {
  let time = 0;
  let playing = false;
  const seeks: number[] = [];
  /** Each seek's time and whether the playhead was moving, which allows a stand-in picture. */
  const shown: [number, boolean][] = [];
  const player: RuntimePlayer = {
    play: () => {
      playing = time < length;
    },
    pause: () => {
      playing = false;
    },
    seek: (seconds, moving = false) => {
      time = seconds;
      seeks.push(seconds);
      shown.push([seconds, moving]);
    },
    time: () => time,
    clock: () => ({
      source: "cutroom-preview",
      type: "clock",
      time,
      at: performance.timeOrigin + now,
    }),
    playing: () => playing,
    setMuted: () => {},
  };
  return {
    player,
    seeks,
    shown,
    /** Advances wall time and the runtime's clock, then runs one animation frame. */
    elapse(seconds: number) {
      now += seconds * 1000;
      if (playing) {
        time = Math.min(length, time + seconds);
        playing = time < length;
      }
      const due = callbacks;
      callbacks = [];
      for (const callback of due) callback(now);
    },
  };
}

function open(fps: Fps, seconds: number, length = seconds) {
  const fake = runtime(length);
  useTransport.setState({ loop: false });
  transport.setTimeline({
    fps,
    duration: toFrames(seconds, fps),
    range: { in: null, out: null },
  });
  transport.attach(fake.player);
  transport.seek(0);
  return fake;
}
const state = () => useTransport.getState();
const thirty = { num: 30, den: 1 };

test("1x follows the runtime's clock, and stopping lands exactly on the frame it reached", () => {
  const { elapse, seeks } = open(thirty, 4);
  transport.dispatch({ type: "shuttle", dir: "forward", fast: false });
  elapse(1);
  expect(state().frame).toBe(30);
  elapse(0.0244);
  transport.dispatch({ type: "stop" });
  expect(state()).toMatchObject({ state: { kind: "stopped" }, frame: 30 });
  expect(seeks.at(-1)).toBe(1);
});

test("a frozen preview gets one restart at the displayed frame, never a jump on resume", () => {
  const { player, elapse, seeks } = open(thirty, 120);
  transport.dispatch({ type: "toggle" });
  elapse(0.5);
  const before = seeks.length;
  player.time = () => 0.5;
  elapse(98);
  expect(seeks.length).toBe(before);
  let buffering = true;
  player.status = () => ({ buffering, seeking: false, runtimeTime: 0.5 });
  for (let i = 0; i < 30; i++) elapse(0.1);
  expect(seeks.length).toBe(before);
  buffering = false;
  for (let i = 0; i < 60; i++) elapse(0.1);
  expect(seeks.slice(before)).toEqual([0.5]);
  expect(state().frame).toBe(15);
  player.time = () => 1;
  elapse(0.1);
  expect(state().frame).toBe(30);
});

test("playback stops on the last frame, or starts over with loop on", () => {
  const { elapse } = open(thirty, 2);
  transport.dispatch({ type: "toggle" });
  elapse(1.5);
  elapse(1);
  elapse(0.02);
  expect(state()).toMatchObject({ state: { kind: "stopped" }, frame: 59 });

  transport.toggleLoop();
  transport.dispatch({ type: "toggle" });
  expect(state().frame).toBe(0);
  elapse(2.5);
  elapse(0.02);
  expect(state()).toMatchObject({ state: { kind: "playing" }, frame: 0 });
});

test("at 23.976 and 29.97 the runtime stopping at its end ends playback, or loops", () => {
  for (const fps of [
    { num: 24000, den: 1001 },
    { num: 30000, den: 1001 },
  ]) {
    const last = toFrames(8, fps) - 1;
    const { elapse } = open(fps, 8);
    transport.dispatch({ type: "toggle" });
    elapse(9);
    elapse(0.02);
    expect(state()).toMatchObject({ state: { kind: "stopped" }, frame: last });

    transport.toggleLoop();
    transport.seek(last - 2);
    transport.dispatch({ type: "toggle" });
    elapse(1);
    elapse(0.02);
    expect(state().state).toEqual({ kind: "playing" });
    expect(state().frame).toBeLessThan(last);
  }
});

test("stepping past an end reveals the playhead without replaying the same picture or sound", () => {
  const { seeks } = open(thirty, 2);
  const before = state();
  seeks.length = 0;
  transport.step(-1);
  expect(state().seeks).toBeGreaterThan(before.seeks);
  expect(state().steps).toBe(before.steps);
  expect(seeks).toEqual([]);

  transport.step(60);
  expect(state().frame).toBe(59);
  transport.step(1);
  transport.step(30);
  expect(state().steps).toBe(before.steps + 1);
  expect(seeks).toEqual([59 / 30]);

  // An arrow must still stop playback even if it can't move the playhead.
  transport.dispatch({ type: "toggle" });
  transport.step(-1);
  expect(state()).toMatchObject({ frame: 0, state: { kind: "stopped" } });
});

test("reverse steps the runtime frame by frame and stops at the first frame", () => {
  const { elapse, seeks } = open(thirty, 4);
  transport.seek(60);
  transport.dispatch({ type: "shuttle", dir: "reverse", fast: false });
  transport.dispatch({ type: "shuttle", dir: "reverse", fast: false });
  elapse(0.5);
  expect(state().frame).toBe(30);
  expect(seeks.at(-1)).toBe(1);
  elapse(1.5);
  expect(state()).toMatchObject({ state: { kind: "stopped" }, frame: 0 });
});

test("scrubs and shuttles may show stand-in pictures, but the frame they stop on is exact", () => {
  const { elapse, shown } = open(thirty, 4);
  shown.length = 0;
  transport.scrub(30);
  transport.scrub(45);
  expect(shown.at(-1)).toEqual([1.5, true]);
  expect(shown.every(([, moving]) => moving)).toBe(true);
  transport.release();
  expect(shown.at(-1)).toEqual([1.5, false]);
  transport.dispatch({ type: "shuttle", dir: "reverse", fast: false });
  transport.dispatch({ type: "shuttle", dir: "reverse", fast: false });
  elapse(0.25);
  expect(shown.at(-1)).toEqual([1, true]);
  transport.dispatch({ type: "stop" });
  expect(shown.at(-1)).toEqual([1, false]);
  // 1x plays the runtime's own media, so its seeks are exact.
  transport.dispatch({ type: "toggle" });
  expect(shown.at(-1)).toEqual([1, false]);
});

test("a looped shuttle wraps inside the in and out range", () => {
  const { elapse } = open(thirty, 4);
  useTransport.setState({ loop: true, range: { in: 30, out: 60 } });
  transport.dispatch({ type: "shuttle", dir: "forward", fast: false });
  transport.dispatch({ type: "shuttle", dir: "forward", fast: false });
  expect(state().frame).toBe(30);
  elapse(0.25);
  expect(state().frame).toBe(45);
  elapse(0.25);
  expect(state().frame).toBe(30);
});

test("Loop plays the remaining timeline when a cut removes the whole marked range", () => {
  const { elapse, seeks } = open(thirty, 10);
  const range = { in: 240, out: 270 };
  transport.setTimeline({ fps: thirty, duration: 300, range });
  transport.seek(249);
  transport.toggleLoop();
  transport.setTimeline({ fps: thirty, duration: 120, range });
  transport.dispatch({ type: "toggle" });
  expect(state().frame).toBe(0);
  elapse(0.5);
  expect(state().frame).toBe(15);
  elapse(3.5);
  expect(state().frame).toBe(0);
  expect(seeks.at(-1)).toBe(0);

  // Undo makes the original marks playable again.
  transport.setTimeline({ fps: thirty, duration: 300, range });
  elapse(1 / 30);
  expect(state().frame).toBe(240);
});

test("turning Loop on outside the marks enters the range in playback order", () => {
  const { elapse } = open(thirty, 10);
  transport.setTimeline({
    fps: thirty,
    duration: 300,
    range: { in: 30, out: 60 },
  });
  transport.dispatch({ type: "toggle" });
  transport.toggleLoop();
  elapse(1 / 30);
  expect(state().frame).toBe(30);

  transport.toggleLoop();
  transport.seek(90);
  transport.dispatch({ type: "shuttle", dir: "reverse", fast: false });
  transport.toggleLoop();
  elapse(1 / 30);
  expect(state().frame).toBe(59);
});

test("suspending a reloading document parks the frame and resumes the latest playback intent on attach", () => {
  const previous = open(thirty, 12);
  transport.seek(101);
  transport.dispatch({ type: "toggle" });
  transport.suspend();
  const seeks = previous.seeks.length;
  previous.elapse(2);
  expect(state()).toMatchObject({ state: { kind: "playing" }, frame: 101 });

  // A pause followed by a play while detached changes intent without commanding the old document.
  transport.dispatch({ type: "toggle" });
  transport.dispatch({ type: "toggle" });
  previous.elapse(2);
  expect(state().frame).toBe(101);
  expect(previous.seeks).toHaveLength(seeks);

  const replacement = runtime(12);
  transport.attach(replacement.player, 101);
  expect(replacement.player.playing()).toBe(true);
  replacement.elapse(1);
  expect(state().frame).toBe(131);
});

test("a stop during reload stays stopped when the prepared document attaches", () => {
  const previous = open(thirty, 12);
  transport.seek(101);
  transport.dispatch({ type: "toggle" });
  transport.suspend();
  transport.dispatch({ type: "stop" });
  const replacement = runtime(12);
  transport.attach(replacement.player, 101);
  replacement.elapse(1);
  expect(state()).toMatchObject({ state: { kind: "stopped" }, frame: 101 });
  expect(replacement.player.playing()).toBe(false);
});

test("a playhead moved with an edit leaves documents from before the edit on their frame until the next seek", () => {
  const previous = open(thirty, 12);
  transport.seek(120);
  // Q: the trimmed clip now starts at frame 60 with the picture frame 120 showed.
  const saved = transport.follow(60);
  expect(state()).toMatchObject({ frame: 60, held: "saving" });
  saved();
  expect(state().held).toBe("saved");
  // A document loaded before the edit, still on frame 120, takes over.
  const stale = runtime(12);
  transport.attach(stale.player, 120);
  expect([previous.seeks.at(-1), stale.seeks]).toEqual([4, []]);
  transport.step(1);
  expect(state()).toMatchObject({ frame: 61, held: false });
  expect(stale.seeks).toEqual([61 / 30]);
});
