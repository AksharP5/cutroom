import type { Direction, Speed, Transport } from "./transport";

export type HudReading =
  | { kind: "shuttle"; speed: Speed; dir: Direction }
  | { kind: "volume"; muted: boolean };

const HUD_HOLD_MS = 900;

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
    if (!next || (next.kind === "shuttle" && next.speed === 0.5)) return;

    expires = setTimeout(() => {
      const { state } = player.use.getState();
      display(
        next.kind === "volume" && state.kind === "shuttle" ? state : null,
      );
    }, HUD_HOLD_MS);
  }

  const unsubscribe = player.use.subscribe(({ state, muted }, previous) => {
    if (muted !== previous.muted) {
      display({ kind: "volume", muted });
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
  });

  return () => {
    unsubscribe();
    clearTimeout(expires);
  };
}
