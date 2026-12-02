import { expect, spyOn, test } from "bun:test";
import { mock } from "node:test";
import { followTransportHud } from "../src/client/edit/hud";
import type { HudReading } from "../src/client/edit/hud";
import { createJog } from "../src/client/edit/jog";
import { createTransport } from "../src/client/edit/transport";

function withHud(
  check: (
    player: ReturnType<typeof createTransport>,
    jog: ReturnType<typeof createJog>,
    readings: (HudReading | null)[],
  ) => void | Promise<void>,
) {
  return async () => {
    // No runtime is attached. The transport only cancels a playback frame.
    const globals = globalThis as Record<string, unknown>;
    const stubbed = !globals.cancelAnimationFrame;
    if (stubbed) globals.cancelAnimationFrame = () => {};
    const player = createTransport();
    const jog = createJog(() => player);
    player.setTimeline({
      fps: { num: 30, den: 1 },
      duration: 900,
      range: { in: null, out: null },
    });
    const readings: (HudReading | null)[] = [];
    const unsubscribe = followTransportHud(player, (reading) =>
      readings.push(reading),
    );
    try {
      await check(player, jog, readings);
    } finally {
      unsubscribe();
      jog.reset();
      if (stubbed) delete globals.cancelAnimationFrame;
    }
  };
}

test(
  "L at 1x stays quiet, a second L shows 2x, K preserves it, and J shows reverse 1x",
  withHud((_player, jog, readings) => {
    jog.press("forward");
    expect(readings).toEqual([]);
    jog.press("forward");
    const forward: HudReading = { kind: "shuttle", dir: "forward", speed: 2 };
    expect(readings).toEqual([forward]);
    jog.press("stop");
    expect(readings).toEqual([forward]);
    jog.press("reverse");
    expect(readings).toEqual([
      forward,
      { kind: "shuttle", dir: "reverse", speed: 1 },
    ]);
  }),
);

test(
  "mute shows, then the held half-speed reading returns and clears on release",
  withHud(async (player, jog, readings) => {
    jog.keyDown("forward", performance.now());
    jog.press("forward");
    jog.keyDown("stop", performance.now());
    jog.press("stop");
    const half: HudReading = { kind: "shuttle", dir: "forward", speed: 0.5 };
    expect(readings).toEqual([half]);
    player.toggleMute();
    expect(readings).toEqual([half, { kind: "volume", muted: true }]);
    await Bun.sleep(950);
    expect(readings.at(-1)).toEqual(half);
    jog.release("stop", performance.now());
    expect(readings.at(-1)).toBeNull();
  }),
);

test(
  "momentary shuttle appears at 400 ms, stays visible, and clears when the earlier speed returns",
  withHud((player, jog, readings) => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const clock = spyOn(performance, "now").mockImplementation(() =>
      Date.now(),
    );
    try {
      jog.keyDown("forward", performance.now());
      jog.press("forward");
      mock.timers.tick(399);
      expect(readings).toEqual([]);
      mock.timers.tick(1);
      expect(readings.at(-1)).toEqual({
        kind: "hold",
        dir: "forward",
        speed: 1,
      });
      mock.timers.tick(950);
      expect(readings.at(-1)).toEqual({
        kind: "hold",
        dir: "forward",
        speed: 1,
      });
      jog.release("forward", performance.now());
      expect(readings.at(-1)).toBeNull();
      expect(player.use.getState().state).toEqual({ kind: "stopped" });

      jog.press("reverse");
      jog.keyDown("reverse", performance.now());
      jog.press("reverse");
      mock.timers.tick(400);
      expect(readings.at(-1)).toEqual({
        kind: "hold",
        dir: "reverse",
        speed: 2,
      });
      jog.release("reverse", performance.now());
      expect(readings.at(-1)).toBeNull();
      expect(player.use.getState().state).toEqual({
        kind: "shuttle",
        dir: "reverse",
        speed: 1,
      });
    } finally {
      clock.mockRestore();
      mock.timers.reset();
    }
  }),
);
