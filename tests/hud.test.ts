import { expect, spyOn, test } from "bun:test";
import { mock } from "node:test";
import {
  bumpRefusalEpoch,
  clearHudRefusal,
  currentRefusalEpoch,
  followTransportHud,
  formatRefusalText,
  showHudAction,
  showHudRefusal,
} from "../src/client/edit/hud";
import type { HudReading } from "../src/client/edit/hud";
import { createJog } from "../src/client/edit/jog";
import { stepWithHud } from "../src/client/edit/keys";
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
  "steps keep the first frame in the sum, reset at 700 ms, and start the expiry over",
  withHud((player, _jog, readings) => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const clock = spyOn(performance, "now").mockImplementation(() =>
      Date.now(),
    );
    try {
      player.seek(60);
      stepWithHud(player, 1, "f");
      expect(readings).toEqual([]);
      mock.timers.tick(699);
      stepWithHud(player, 1, "f");
      expect(readings.at(-1)).toEqual({ kind: "step", amount: 2, unit: "f" });
      mock.timers.tick(700);
      stepWithHud(player, 1, "f");
      expect(readings.at(-1)).toBeNull();
      stepWithHud(player, -1, "s");
      stepWithHud(player, 1, "s");
      expect(readings.at(-1)).toBeNull();
      stepWithHud(player, 1, "s");
      mock.timers.tick(600);
      stepWithHud(player, 1, "s");
      mock.timers.tick(899);
      expect(readings.at(-1)).toEqual({ kind: "step", amount: 2, unit: "s" });
      mock.timers.tick(1);
      expect(readings.at(-1)).toBeNull();
    } finally {
      clock.mockRestore();
      mock.timers.reset();
    }
  }),
);

test(
  "copy feedback lasts 1200 ms",
  withHud((player, _jog, readings) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const copied = { kind: "confirmation", text: "Copied 3 clips" } as const;
      showHudAction(player, copied);
      mock.timers.tick(1199);
      expect(readings).toEqual([copied]);
      mock.timers.tick(1);
      expect(readings).toEqual([copied, null]);
    } finally {
      mock.timers.reset();
    }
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
    expect(readings).toEqual([
      half,
      { kind: "volume", muted: true, volume: 1 },
    ]);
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
      const copied = { kind: "confirmation", text: "Copied 3 clips" } as const;
      showHudAction(player, copied);
      expect(readings.at(-1)).toEqual(copied);
      mock.timers.tick(1200);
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

test(
  "monitor volume changes report exact levels and mute at zero",
  withHud((player, _jog, readings) => {
    player.setVolume(0.65);
    expect(readings.at(-1)).toEqual({
      kind: "volume",
      muted: false,
      volume: 0.65,
    });
    player.setVolume(0);
    expect(readings.at(-1)).toEqual({
      kind: "volume",
      muted: true,
      volume: 0,
    });
    player.toggleMute();
    expect(readings.at(-1)).toEqual({
      kind: "volume",
      muted: false,
      volume: 0.65,
    });
  }),
);

test(
  "refusals strip trailing full stops, stay past 2 s, clear on dismiss, and swap cleanly for the next HUD event",
  withHud((player, _jog, readings) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      expect(formatRefusalText("Nothing to join at the playhead.")).toBe(
        "Nothing to join at the playhead",
      );
      showHudRefusal(player, "Nothing to join at the playhead.");
      expect(readings).toEqual([
        { kind: "refusal", text: "Nothing to join at the playhead" },
      ]);
      // Does not auto-dismiss after 1200 ms or 2000 ms.
      mock.timers.tick(2500);
      expect(readings).toEqual([
        { kind: "refusal", text: "Nothing to join at the playhead" },
      ]);
      // Dismisses cleanly on next key or pointer press.
      clearHudRefusal(player);
      expect(readings.at(-1)).toBeNull();

      // Replaced cleanly by another HUD event without being swallowed.
      showHudRefusal(player, "V1 is locked.");
      const copied = { kind: "confirmation", text: "Copied 2 clips" } as const;
      showHudAction(player, copied);
      expect(readings.at(-1)).toEqual(copied);
      // clearHudRefusal does not clear non-refusal readings.
      clearHudRefusal(player);
      expect(readings.at(-1)).toEqual(copied);
      mock.timers.tick(1200);
      expect(readings.at(-1)).toBeNull();
    } finally {
      mock.timers.reset();
    }
  }),
);

test(
  "stale async refusals from an earlier epoch are discarded silently",
  withHud((player, _jog, readings) => {
    const epoch = currentRefusalEpoch();
    // Another interaction, dialog focus, or project switch advances the epoch.
    bumpRefusalEpoch();
    expect(showHudRefusal(player, "V1 is locked.", epoch)).toBe(false);
    expect(readings).toEqual([]);

    // A refusal from the current epoch still shows.
    const nextEpoch = currentRefusalEpoch();
    expect(showHudRefusal(player, "V1 is locked.", nextEpoch)).toBe(true);
    expect(readings).toEqual([{ kind: "refusal", text: "V1 is locked" }]);
  }),
);
