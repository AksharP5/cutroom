import type { Direction, Speed, Transport } from "./transport";

export type HudReading =
  | { kind: "shuttle"; speed: Speed; dir: Direction }
  | { kind: "volume"; muted: boolean };

export const HUD_HOLD_MS = 900;

export function followTransportHud(
  player: Transport,
  show: (reading: HudReading | null) => void,
): () => void {
  return player.use.subscribe(({ state, muted }, previous) => {
    if (muted !== previous.muted) {
      show({ kind: "volume", muted });
      return;
    }
    if (state === previous.state) return;
    if (state.kind === "shuttle") {
      if (
        previous.state.kind !== "shuttle" ||
        previous.state.speed !== state.speed ||
        previous.state.dir !== state.dir
      )
        show({ kind: "shuttle", speed: state.speed, dir: state.dir });
      return;
    }
    // Half-speed feedback follows the chord. Ordinary shuttle feedback has its own timeout.
    if (
      state.kind !== "stopped" ||
      (previous.state.kind === "shuttle" && previous.state.speed === 0.5)
    )
      show(null);
  });
}
