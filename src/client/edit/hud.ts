import type { Direction, Speed, Transport, TransportState } from "./transport";

export type HudReading =
  | { kind: "shuttle"; speed: Speed; dir: Direction }
  | { kind: "hold"; speed: Speed; dir: Direction }
  | { kind: "volume"; muted: boolean };

const HUD_HOLD_MS = 900;

function heldSpeed(state: TransportState): HudReading | null {
  if (state.kind === "playing")
    return { kind: "hold", speed: 1, dir: "forward" };
  if (state.kind === "shuttle")
    return { kind: "hold", speed: state.speed, dir: state.dir };
  return null;
}

export function followTransportHud(
  player: Transport,
  show: (reading: HudReading | null) => void,
): () => void {
  let reading: HudReading | null = null;
  let expires: ReturnType<typeof setTimeout> | undefined;

  function display(next: HudReading | null) {
    clearTimeout(expires);
    reading = next;
    show(next);
    if (
      !next ||
      next.kind === "hold" ||
      (next.kind === "shuttle" && next.speed === 0.5)
    )
      return;

    expires = setTimeout(() => {
      const { state, momentary } = player.use.getState();
      display(
        next.kind === "volume"
          ? momentary
            ? heldSpeed(state)
            : state.kind === "shuttle"
              ? state
              : null
          : null,
      );
    }, HUD_HOLD_MS);
  }

  const unsubscribe = player.use.subscribe(
    ({ state, muted, momentary }, previous) => {
      if (muted !== previous.muted) {
        display({ kind: "volume", muted });
        return;
      }
      if (momentary !== previous.momentary) {
        if (momentary) display(heldSpeed(state));
        else if (reading?.kind === "hold") display(null);
        return;
      }
      if (state === previous.state) return;
      if (state.kind === "shuttle") {
        if (
          previous.state.kind !== "shuttle" ||
          previous.state.speed !== state.speed ||
          previous.state.dir !== state.dir
        )
          display(state);
        return;
      }
      // Half-speed feedback follows the chord. Ordinary shuttle feedback has its own timeout.
      if (
        reading?.kind === "shuttle" &&
        (state.kind !== "stopped" || reading.speed === 0.5)
      )
        display(null);
    },
  );
  const initial = player.use.getState();
  if (initial.momentary) display(heldSpeed(initial.state));

  return () => {
    unsubscribe();
    clearTimeout(expires);
  };
}
