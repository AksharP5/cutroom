import { expect, test } from "bun:test";
import {
  createTransport,
  transition,
  velocity,
} from "../src/client/edit/transport";
import type {
  RuntimePlayer,
  TransportEvent,
  TransportState,
} from "../src/client/edit/transport";
import {
  createJog,
  idleJog,
  jogHold,
  jogPress,
  jogRelease,
} from "../src/client/edit/jog";

const forward: TransportEvent = {
  type: "shuttle",
  dir: "forward",
  fast: false,
};
const reverse: TransportEvent = {
  type: "shuttle",
  dir: "reverse",
  fast: false,
};
const run = (
  events: TransportEvent[],
  from: TransportState = { kind: "stopped" },
) => events.reduce(transition, from);

test("L plays, and each repeat doubles the speed up to 8x", () => {
  const speeds = [1, 2, 3, 4, 5].map((presses) =>
    velocity(run(Array(presses).fill(forward))),
  );
  expect(speeds).toEqual([1, 2, 4, 8, 8]);
  expect(run([forward])).toEqual({ kind: "playing" });
});

test("J mirrors L in reverse, starting at 1x", () => {
  expect(run([reverse])).toEqual({ kind: "shuttle", dir: "reverse", speed: 1 });
  expect(velocity(run([reverse, reverse, reverse]))).toBe(-4);
});

test("the opposite direction drops to 1x that way", () => {
  expect(run([forward, forward, forward, reverse])).toEqual({
    kind: "shuttle",
    dir: "reverse",
    speed: 1,
  });
  expect(run([reverse, reverse, forward])).toEqual({ kind: "playing" });
});

test("Shift starts a shuttle at 4x and keeps doubling from there", () => {
  const fast: TransportEvent = { type: "shuttle", dir: "forward", fast: true };
  expect(run([fast])).toEqual({ kind: "shuttle", dir: "forward", speed: 4 });
  expect(velocity(run([fast, forward]))).toBe(8);
  expect(velocity(run([forward, fast]))).toBe(4);
  expect(velocity(run([{ type: "shuttle", dir: "reverse", fast: true }]))).toBe(
    -4,
  );
});

test("K stops from any motion; Space toggles between stopped and playing", () => {
  expect(run([forward, forward, { type: "stop" }])).toEqual({
    kind: "stopped",
  });
  expect(run([{ type: "toggle" }])).toEqual({ kind: "playing" });
  expect(run([reverse, reverse, { type: "toggle" }])).toEqual({
    kind: "stopped",
  });
});

test("scrubbing holds until release, which stops", () => {
  const scrubbing = run([forward, { type: "scrub" }]);
  expect(scrubbing).toEqual({ kind: "scrubbing" });
  expect(velocity(scrubbing)).toBe(0);
  expect(transition(scrubbing, { type: "release" })).toEqual({
    kind: "stopped",
  });
  expect(transition({ kind: "playing" }, { type: "release" })).toEqual({
    kind: "playing",
  });
});

test("a shuttle's position runs between frames at its speed, from where it started", () => {
  const globals = globalThis as Record<string, unknown>;
  const stubbed = !globals.requestAnimationFrame;
  if (stubbed) {
    globals.requestAnimationFrame = () => 0;
    globals.cancelAnimationFrame = () => {};
  }
  try {
    const transport = createTransport();
    transport.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 900,
      range: { in: null, out: null },
    });
    transport.seek(300);
    expect(transport.shuttlePosition(performance.now())).toBeNull();
    transport.dispatch(reverse);
    transport.dispatch(reverse);
    const at = performance.now();
    // Half a second at -2x on 30 fps is 30 frames back.
    expect(
      transport.shuttlePosition(at + 500)! - transport.shuttlePosition(at)!,
    ).toBeCloseTo(-30, 6);
    expect(transport.shuttlePosition(at)).toBeCloseTo(300, 0);
  } finally {
    if (stubbed) {
      delete globals.requestAnimationFrame;
      delete globals.cancelAnimationFrame;
    }
  }
});

test("K held with J or L plays half speed that way", () => {
  expect(
    transition({ kind: "stopped" }, { type: "slow", dir: "forward" }),
  ).toEqual({
    kind: "shuttle",
    dir: "forward",
    speed: 0.5,
  });
  expect(
    velocity(transition({ kind: "playing" }, { type: "slow", dir: "reverse" })),
  ).toBe(-0.5);
});

/** Runs presses (`+K`), releases (`-L`) and the hold timer (`hold`) through the jog, collecting what each does. */
function jogs(...inputs: string[]) {
  let jog = idleJog;
  const effects: unknown[] = [];
  const key = (name: string) =>
    name === "K" ? "stop" : name === "L" ? "forward" : "reverse";
  for (const input of inputs) {
    const [next, effect] =
      input === "hold"
        ? jogHold(jog)
        : input[0] === "+"
          ? jogPress(jog, key(input[1]!))
          : jogRelease(jog, key(input[1]!));
    jog = next;
    if (effect) effects.push(effect);
  }
  return effects;
}
const stop = { type: "stop" };
const slow = (dir: "forward" | "reverse") => ({ type: "slow", dir });
const step = (frames: 1 | -1) => ({ type: "step", frames });

test("K alone stops, and J or L alone shuttle as before", () => {
  expect(jogs("+K", "-K")).toEqual([stop]);
  expect(jogs("+L", "-L", "+L", "-L")).toEqual([
    { type: "shuttle", dir: "forward", fast: false },
    { type: "shuttle", dir: "forward", fast: false },
  ]);
});

test("with K held, a tap of J or L steps one frame and each tap steps again", () => {
  expect(jogs("+K", "+L", "-L", "+L", "-L", "+J", "-J", "-K")).toEqual([
    stop,
    step(1),
    step(1),
    step(-1),
  ]);
  // The hold timer from a released tap does nothing.
  expect(jogs("+K", "+L", "-L", "hold", "-K")).toEqual([stop, step(1)]);
});

test("with K held, holding J or L steps and then plays half speed until either key is released", () => {
  expect(jogs("+K", "+L", "hold", "-L", "-K")).toEqual([
    stop,
    step(1),
    slow("forward"),
    stop,
  ]);
  expect(jogs("+K", "+J", "hold", "-K", "-J")).toEqual([
    stop,
    step(-1),
    slow("reverse"),
    stop,
  ]);
  // Pressing K again with J still down picks half speed up again.
  expect(jogs("+K", "+J", "hold", "-K", "+K", "-J")).toEqual([
    stop,
    step(-1),
    slow("reverse"),
    stop,
    slow("reverse"),
    stop,
  ]);
});

test("L held first and then K plays half speed forward at once", () => {
  expect(jogs("+L", "+K", "-K", "-L")).toEqual([
    { type: "shuttle", dir: "forward", fast: false },
    slow("forward"),
    stop,
  ]);
  expect(jogs("+L", "+K", "-L", "-K")).toEqual([
    { type: "shuttle", dir: "forward", fast: false },
    slow("forward"),
    stop,
  ]);
});

test("the jog counts only keys that are down: a menu's Play then K just stops", () => {
  const cancelFrame = globalThis.cancelAnimationFrame;
  globalThis.cancelAnimationFrame ??= () => {};
  const player = createTransport();
  player.setTimeline({
    duration: 900,
    fps: { num: 30, den: 1 },
    range: { in: null, out: null },
  });
  const jog = createJog(() => player);
  try {
    jog.press("forward");
    expect(velocity(player.use.getState().state)).toBe(1);
    jog.keyDown("stop", 0);
    jog.press("stop");
    expect(velocity(player.use.getState().state)).toBe(0);
    jog.release("stop", 1);
    // Keys that are down do count: K held, then L tapped.
    const frame = player.use.getState().frame;
    jog.keyDown("stop", 0);
    jog.press("stop");
    jog.keyDown("forward", 0);
    jog.press("forward");
    jog.release("forward", 1);
    jog.release("stop", 1);
    expect(player.use.getState()).toMatchObject({
      frame: frame + 1,
      state: { kind: "stopped" },
    });
  } finally {
    jog.reset();
    globalThis.cancelAnimationFrame = cancelFrame;
  }
});

test("the source playhead follows a corrected clock after an extrapolated frame", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  let next: FrameRequestCallback | undefined;
  globals.requestAnimationFrame = (callback: FrameRequestCallback) => {
    next = callback;
    return 1;
  };
  globals.cancelAnimationFrame = () => {};
  const source = createTransport();
  let seconds = 0;
  try {
    source.setTimeline({
      fps: { num: 60, den: 1 },
      duration: 300,
      range: { in: null, out: null },
    });
    source.attach({
      play() {},
      pause() {},
      seek: (at) => {
        seconds = at;
      },
      time: () => seconds,
      clock: () => null,
      playing: () => true,
      setMuted() {},
    });
    source.dispatch(forward);
    for (const frame of [180, 3, 62]) {
      seconds = frame / 60;
      next?.(performance.now());
      expect(source.use.getState().frame).toBe(frame);
    }
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("forward playback holds its frame through a clock correction and wraps at the loop end", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  let next: FrameRequestCallback | undefined;
  globals.requestAnimationFrame = (callback: FrameRequestCallback) => {
    next = callback;
    return 1;
  };
  globals.cancelAnimationFrame = () => {};

  let seconds = 0;
  let playing = true;
  const seeks: number[] = [];
  const transport = createTransport({ holdForwardOnClockCorrection: true });
  const tickAt = (frame: number) => {
    seconds = frame / 60;
    next?.(performance.now());
    return transport.use.getState().frame;
  };
  try {
    transport.setTimeline({
      fps: { num: 60, den: 1 },
      duration: 300,
      range: { in: 12, out: 30 },
    });
    transport.seek(22);
    transport.toggleLoop();
    transport.attach(
      {
        play() {},
        pause() {},
        seek: (at) => {
          seconds = at;
          seeks.push(at);
        },
        time: () => seconds,
        clock: () => null,
        playing: () => playing,
        setMuted() {},
      },
      22,
    );
    transport.dispatch({ type: "toggle" });

    expect(tickAt(26)).toBe(26);
    expect(tickAt(24)).toBe(26);
    expect(seeks).toEqual([22 / 60]);
    expect(tickAt(29)).toBe(29);
    playing = false;
    expect(tickAt(27)).toBe(29);
    expect(seeks).toEqual([22 / 60]);
    playing = true;
    expect(tickAt(30)).toBe(12);
    expect(tickAt(11)).toBe(12);
    expect(tickAt(13)).toBe(13);

    transport.seek(8);
    expect(transport.use.getState()).toMatchObject({
      frame: 8,
      state: { kind: "stopped" },
    });
    expect(seeks).toEqual([22 / 60, 12 / 60, 8 / 60]);
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("K settles where the playing picture is, not on a clock message the gap left behind", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  let next: FrameRequestCallback | undefined;
  globals.requestAnimationFrame = (callback: FrameRequestCallback) => {
    next = callback;
    return 1;
  };
  globals.cancelAnimationFrame = () => {};
  // Like the preview: a timestamp reads the clock on from its last message at 1x while playing;
  // otherwise, as once paused, it is that message.
  let message = { time: 0, at: 0 };
  let playing = false;
  const transport = createTransport({ holdForwardOnClockCorrection: true });
  try {
    transport.setTimeline({
      fps: { num: 60, den: 1 },
      duration: 600,
      range: { in: null, out: null },
    });
    transport.attach({
      play: () => {
        playing = true;
      },
      pause: () => {
        playing = false;
      },
      seek: (at) => {
        message = { time: at, at: performance.now() };
      },
      time: (at) =>
        at === undefined || !playing
          ? message.time
          : message.time + (at - message.at) / 1000,
      clock: () => null,
      playing: () => playing,
      setMuted() {},
    });
    for (const event of [{ type: "toggle" }, { type: "stop" }] as const) {
      transport.seek(0);
      transport.dispatch({ type: "toggle" });
      // The last message arrived 300 ms ago at frame 100: the picture has played on 18 frames.
      message = { time: 100 / 60, at: performance.now() - 300 };
      next?.(performance.now());
      const shown = transport.use.getState().frame;
      expect(shown).toBeGreaterThanOrEqual(118);
      transport.dispatch(event);
      expect(transport.use.getState()).toMatchObject({
        state: { kind: "stopped" },
      });
      expect(transport.use.getState().frame).toBeGreaterThanOrEqual(shown);
      expect(transport.use.getState().frame).toBeLessThan(shown + 3);
    }
    // A clock that reads behind the frame on screen never pulls the playhead back.
    transport.seek(0);
    transport.dispatch({ type: "toggle" });
    message = { time: 200 / 60, at: performance.now() };
    next?.(performance.now());
    message = { time: 150 / 60, at: performance.now() };
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(200);
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("K and Space settle a marked loop before Out when the clock runs ahead", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  globals.requestAnimationFrame = () => 1;
  globals.cancelAnimationFrame = () => {};
  let seconds = 0;
  const transport = createTransport();
  const timeline = { fps: { num: 30, den: 1 }, duration: 60 };
  try {
    transport.setTimeline({ ...timeline, range: { in: 10, out: 11 } });
    transport.attach({
      play() {},
      pause() {},
      seek: (at) => (seconds = at),
      time: () => seconds,
      clock: () => null,
      playing: () => true,
      setMuted() {},
    });
    transport.toggleLoop();
    for (const event of [{ type: "stop" }, { type: "toggle" }] as const) {
      transport.dispatch({ type: "toggle" });
      // The playback tick has not wrapped yet, but the runtime clock is already at Out.
      seconds = 11 / 30;
      transport.dispatch(event);
      expect(transport.use.getState()).toMatchObject({
        state: { kind: "stopped" },
        frame: 10,
      });
      expect(seconds).toBe(10 / 30);
    }

    transport.seek(20);
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(20);

    transport.setTimeline({ ...timeline, range: { in: 10, out: 15 } });
    transport.dispatch({ type: "toggle" });
    seconds = 13 / 30;
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(13);

    transport.dispatch({ type: "toggle" });
    seconds = 16 / 30;
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(14);

    transport.playAround(17, 24);
    seconds = 18 / 30;
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(18);

    transport.loopSpan({ first: 24, end: 29 });
    transport.dispatch({ type: "toggle" });
    seconds = 26 / 30;
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(26);

    transport.loopSpan(null);
    transport.toggleLoop();
    transport.dispatch({ type: "toggle" });
    seconds = 29 / 30;
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(29);

    transport.toggleLoop();
    transport.dispatch({ type: "toggle" });
    transport.setTimeline({
      ...timeline,
      duration: 22,
      range: { in: 24, out: null },
    });
    seconds = 23 / 30;
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState().frame).toBe(21);
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("/ plays from the pre-roll to the post-roll once and returns the playhead; K stops it there", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  let next: FrameRequestCallback | undefined;
  globals.requestAnimationFrame = (callback: FrameRequestCallback) => {
    next = callback;
    return 1;
  };
  globals.cancelAnimationFrame = () => {};
  let seconds = 0;
  let playing = true;
  const tickAt = (at: number) => {
    seconds = at;
    next?.(0);
  };
  try {
    const transport = createTransport();
    transport.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 900,
      range: { in: null, out: null },
    });
    transport.attach({
      play() {},
      pause() {},
      seek: (at) => (seconds = at),
      time: () => seconds,
      clock: () => null,
      playing: () => playing,
      setMuted() {},
    });
    transport.seek(300);
    transport.playAround(240, 360);
    expect(transport.use.getState()).toMatchObject({
      frame: 240,
      state: { kind: "playing" },
    });
    tickAt(11);
    expect(transport.use.getState().frame).toBe(330);
    tickAt(12);
    expect(transport.use.getState()).toMatchObject({
      frame: 300,
      state: { kind: "stopped" },
    });

    transport.playAround(240, 360);
    tickAt(9);
    transport.dispatch({ type: "stop" });
    expect(transport.use.getState()).toMatchObject({
      frame: 270,
      state: { kind: "stopped" },
    });

    // / again mid-pass plays the same pass from its start, not one around the moving playhead,
    // and still returns to where the first press began.
    transport.seek(300);
    transport.playAround(240, 360);
    tickAt(11);
    transport.playAround(270, 390);
    expect(transport.use.getState().frame).toBe(240);
    tickAt(12);
    expect(transport.use.getState()).toMatchObject({
      frame: 300,
      state: { kind: "stopped" },
    });

    // With Loop on, the pass repeats until stopped.
    transport.use.setState({ loop: true });
    transport.playAround(240, 360);
    tickAt(12);
    expect(transport.use.getState()).toMatchObject({
      frame: 240,
      state: { kind: "playing" },
    });

    transport.use.setState({ loop: false });
    transport.seek(420);
    transport.playAround(240, 360);
    transport.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 345,
      range: { in: null, out: null },
    });
    playing = false;
    tickAt(344 / 30);
    expect(transport.use.getState()).toMatchObject({
      frame: 344,
      state: { kind: "stopped" },
    });
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("J and L use the keyboard clock for taps and momentary shuttles", () => {
  const globals = globalThis as Record<string, unknown>;
  const stubbed = !globals.cancelAnimationFrame;
  if (stubbed) globals.cancelAnimationFrame = () => {};
  const player = createTransport();
  player.setTimeline({
    duration: 900,
    fps: { num: 30, den: 1 },
    range: { in: null, out: null },
  });
  const jog = createJog(() => player);
  const speed = () => velocity(player.use.getState().state);
  let at = 0;
  const press = (key: "forward" | "reverse" | "stop") => {
    jog.keyDown(key, at);
    jog.press(key);
  };
  const release = (key: "forward" | "reverse" | "stop", after: number) => {
    at += after;
    jog.release(key, at);
  };
  try {
    press("forward");
    release("forward", 399);
    expect(speed()).toBe(1);
    for (let i = 0; i < 3; i++) {
      press("forward");
      release("forward", 1);
    }
    expect(speed()).toBe(8);

    press("reverse");
    expect(speed()).toBe(-1);
    release("reverse", 400);
    expect(speed()).toBe(8);

    jog.press("stop");
    press("forward");
    expect(speed()).toBe(1);
    release("forward", 400);
    expect(speed()).toBe(0);

    press("forward");
    release("forward", 1);
    press("forward");
    expect(speed()).toBe(2);
    at += 400;
    press("reverse");
    expect(speed()).toBe(-1);
    release("forward", 400);
    expect(speed()).toBe(-1);
    release("reverse", 0);
    expect(speed()).toBe(1);

    press("forward");
    at += 200;
    jog.press("stop");
    release("forward", 201);
    expect(speed()).toBe(0);

    press("forward");
    press("stop");
    expect(speed()).toBe(0.5);
    release("forward", 500);
    expect(speed()).toBe(0);
    release("stop", 0);
  } finally {
    jog.reset(at);
    if (stubbed) delete globals.cancelAnimationFrame;
  }
});

test("Space while the picture is taking an edit plays once it has, Space again takes the start back, and L skips an optional wait", async () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  globals.requestAnimationFrame = () => 1;
  globals.cancelAnimationFrame = () => {};
  const player = createTransport();
  let plays = 0;
  try {
    player.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 300,
      range: { in: null, out: null },
    });
    player.attach({
      play: () => void plays++,
      pause() {},
      seek() {},
      time: () => 0,
      clock: () => null,
      playing: () => true,
      setMuted() {},
    });
    let landed = () => {};
    player.waitToStart(
      () => new Promise<void>((resolve) => (landed = resolve)),
    );
    player.dispatch({ type: "toggle" });
    await Bun.sleep(10);
    expect(player.use.getState()).toMatchObject({
      state: { kind: "stopped" },
      starting: true,
    });
    expect(plays).toBe(0);
    landed();
    await Bun.sleep(10);
    expect(player.use.getState()).toMatchObject({
      state: { kind: "playing" },
      starting: false,
    });
    expect(plays).toBe(1);

    player.dispatch({ type: "toggle" });
    player.dispatch({ type: "toggle" });
    expect(player.use.getState().starting).toBe(true);
    player.dispatch({ type: "toggle" });
    expect(player.use.getState().starting).toBe(false);
    landed();
    await Bun.sleep(10);
    expect(player.use.getState().state.kind).toBe("stopped");
    expect(plays).toBe(1);

    // Moving the playhead takes a waiting start back too.
    player.dispatch({ type: "toggle" });
    player.seek(40);
    expect(player.use.getState().starting).toBe(false);
    landed();
    await Bun.sleep(10);
    expect(player.use.getState().state.kind).toBe("stopped");
    expect(plays).toBe(1);

    // L starts at once, so holding it plays only while it is held.
    player.dispatch({ type: "shuttle", dir: "forward", fast: false });
    expect(player.use.getState().state.kind).toBe("playing");
    player.dispatch(reverse);
    expect(player.use.getState().state.kind).toBe("shuttle");
    const edit = Promise.withResolvers<boolean>();
    player.waitToStart(() => ({ required: edit.promise }));
    player.waitForEdit();
    expect(player.use.getState()).toMatchObject({
      state: { kind: "stopped" },
      starting: true,
    });
    player.dispatch({ type: "stop" });
    const jog = createJog(() => player);
    jog.keyDown("forward", 0);
    jog.press("forward");
    expect(player.use.getState().starting).toBe(true);
    jog.release("forward", 500);
    expect(player.use.getState().starting).toBe(false);
    player.playAround(10, 120);
    expect(plays).toBe(2);
    edit.resolve(true);
    await edit.promise;
    expect(plays).toBe(3);
    expect(player.use.getState().frame).toBe(10);
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("Play pressed while a timeline is being read runs from the place it was left on, unless pressed again or the project closes", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  globals.requestAnimationFrame = () => 1;
  globals.cancelAnimationFrame = () => {};
  const player = createTransport();
  const state = () => player.use.getState();
  const read = () =>
    player.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 300,
      range: { in: null, out: null },
    });
  try {
    player.open();
    player.dispatch({ type: "toggle" });
    const opened = player.open();
    player.seek(0);
    expect(state()).toMatchObject({
      state: { kind: "stopped" },
      starting: true,
    });
    read();
    player.seek(90);
    opened();
    expect(state()).toMatchObject({
      state: { kind: "playing" },
      frame: 90,
      starting: false,
    });

    player.dispatch({ type: "stop" });
    const again = player.open();
    player.dispatch({ type: "toggle" });
    player.dispatch({ type: "toggle" });
    again();
    expect(state().state.kind).toBe("stopped");

    const forward = { type: "shuttle", dir: "forward", fast: false } as const;
    const pressedL = player.open();
    player.dispatch(forward);
    player.dispatch(forward);
    expect(state().state.kind).toBe("stopped");
    pressedL();
    expect(state().state).toMatchObject({ dir: "forward", speed: 2 });

    player.dispatch({ type: "stop" });
    const pressedK = player.open();
    player.dispatch(forward);
    player.dispatch({ type: "stop" });
    pressedK();
    expect(state().state.kind).toBe("stopped");

    player.open();
    player.dispatch({ type: "toggle" });
    player.close();
    player.open()();
    expect(state().state.kind).toBe("stopped");
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("a shuttle keeps running when the first animation frame timestamp precedes its start", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  let scheduled: FrameRequestCallback | null = null;
  globals.requestAnimationFrame = (callback: FrameRequestCallback) => {
    scheduled = callback;
    return 1;
  };
  globals.cancelAnimationFrame = () => {
    scheduled = null;
  };
  const tick = (now: number) => {
    const next = scheduled;
    scheduled = null;
    next?.(now);
  };
  const player = createTransport();
  try {
    player.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 120,
      range: { in: null, out: null },
    });
    player.attach({
      play() {},
      pause() {},
      seek() {},
      time: () => 0,
      clock: () => null,
      playing: () => false,
      setMuted() {},
    });

    // Forward 2x from frame 0: a rAF timestamp 20 ms before start must not step to -1 and park.
    player.dispatch(forward);
    player.dispatch(forward);
    const forwardStart = performance.now();
    expect(player.shuttlePosition(forwardStart - 20)).toBe(0);
    tick(forwardStart - 20);
    expect(player.use.getState().state).toEqual({
      kind: "shuttle",
      dir: "forward",
      speed: 2,
    });
    expect(player.use.getState().frame).toBe(0);
    tick(forwardStart + 100);
    expect(player.use.getState().frame).toBeGreaterThan(0);

    // Reverse 2x from the last frame: a rAF timestamp 20 ms before start must not overshoot and park.
    player.seek(119);
    player.dispatch(reverse);
    player.dispatch(reverse);
    const reverseStart = performance.now();
    expect(player.shuttlePosition(reverseStart - 20)).toBe(119);
    tick(reverseStart - 20);
    expect(player.use.getState().state).toEqual({
      kind: "shuttle",
      dir: "reverse",
      speed: 2,
    });
    expect(player.use.getState().frame).toBe(119);
    tick(reverseStart + 100);
    expect(player.use.getState().frame).toBeLessThan(119);
  } finally {
    player.attach(null);
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});

test("a playing handoff restores the new document's sound before pausing the muted old one; any other swap pauses first", () => {
  const globals = globalThis as Record<string, unknown>;
  const saved = [globals.requestAnimationFrame, globals.cancelAnimationFrame];
  globals.requestAnimationFrame = () => 1;
  globals.cancelAnimationFrame = () => {};
  const calls: string[] = [];
  const player = (name: string): RuntimePlayer => ({
    play: () => calls.push(`${name} play`),
    pause: () => calls.push(`${name} pause`),
    seek() {},
    time: () => 1,
    clock: () => null,
    playing: () => true,
    setMuted: (muted) => calls.push(`${name} muted ${muted}`),
    setVolume: (volume) => calls.push(`${name} volume ${volume}`),
  });
  try {
    const swap = (playing: boolean, startedForPlay: boolean) => {
      const transport = createTransport();
      transport.setTimeline({
        fps: { num: 30, den: 1 },
        duration: 300,
        range: { in: null, out: null },
      });
      transport.attach(player("old"), 0);
      if (playing) transport.dispatch({ type: "toggle" });
      transport.setVolume(0.2);
      calls.length = 0;
      transport.attach(player("new"), 60, startedForPlay);
      return calls.filter((call) => !call.endsWith("play"));
    };
    expect(swap(true, true)).toEqual([
      "new volume 0.2",
      "new muted false",
      "old pause",
    ]);
    for (const [playing, startedForPlay] of [
      [true, false],
      [false, true],
      [false, false],
    ] as const)
      expect(swap(playing, startedForPlay)).toEqual([
        "old pause",
        "new volume 0.2",
        "new muted false",
      ]);
  } finally {
    [globals.requestAnimationFrame, globals.cancelAnimationFrame] = saved;
  }
});
