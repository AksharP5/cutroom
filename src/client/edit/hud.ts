import type { Direction, Speed, Transport, TransportState } from "./transport";

type Step = {
  kind: "step";
  from: number;
  to: number;
  framesPerUnit: number;
  unit: "f" | "s";
};
type Confirmation = { kind: "confirmation"; text: string };

export type HudReading =
  | { kind: "shuttle"; speed: Speed; dir: Direction }
  | { kind: "hold"; speed: Speed; dir: Direction }
  | { kind: "volume"; muted: boolean; volume: number }
  | { kind: "step"; amount: number; unit: Step["unit"] }
  | Confirmation;

const HUD_HOLD_MS = 900;
const CONFIRM_HOLD_MS = 1200;
const STEP_CHAIN_MS = 700;
const actionListeners = new WeakMap<
  Transport,
  (action: Step | Confirmation) => void
>();

export function showHudAction(player: Transport, action: Step | Confirmation) {
  actionListeners.get(player)?.(action);
}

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
  let steps: (Step & { time: number; count: number }) | undefined;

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

    expires = setTimeout(
      () => {
        const { state, momentary } = player.use.getState();
        if (momentary) {
          display(heldSpeed(state));
          return;
        }
        display(
          state.kind === "shuttle" &&
            (next.kind === "volume" ||
              (next.kind !== "shuttle" && state.speed === 0.5))
            ? state
            : null,
        );
      },
      next.kind === "confirmation" ? CONFIRM_HOLD_MS : HUD_HOLD_MS,
    );
  }

  actionListeners.set(player, (action) => {
    if (action.kind === "confirmation") {
      steps = undefined;
      display(action);
      return;
    }
    const time = performance.now();
    const previous =
      steps?.unit === action.unit &&
      steps.framesPerUnit === action.framesPerUnit &&
      steps.to === action.from &&
      time - steps.time < STEP_CHAIN_MS
        ? steps
        : undefined;
    const from = previous?.from ?? action.from;
    const count = (previous?.count ?? 0) + 1;
    steps = { ...action, from, time, count };
    const amount = (action.to - from) / action.framesPerUnit;
    if (amount !== 0 && (action.unit === "s" || count > 1))
      display({ kind: "step", amount, unit: action.unit });
    else if (reading?.kind === "step") display(null);
  });

  const unsubscribe = player.use.subscribe(
    ({ state, muted, volume, momentary }, previous) => {
      if (muted !== previous.muted || volume !== previous.volume) {
        display({ kind: "volume", muted, volume });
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
    actionListeners.delete(player);
    unsubscribe();
    clearTimeout(expires);
  };
}
