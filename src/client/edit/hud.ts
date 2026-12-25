import type { Direction, Speed, Transport, TransportState } from "./transport";

type Step = {
  kind: "step";
  from: number;
  to: number;
  framesPerUnit: number;
  unit: "f" | "s";
};
type Confirmation = { kind: "confirmation"; text: string };
type Refusal = { kind: "refusal"; text: string };
/** A clip ready to record a move, or recording one. */
type Recording = { kind: "record"; recording: boolean };
/** Null ends a recording's reading, which otherwise stays up between the others. */
type HudAction =
  | Step
  | Confirmation
  | Refusal
  | Recording
  | { kind: "record"; recording: null };

export type HudReading =
  | { kind: "shuttle"; speed: Speed; dir: Direction }
  | { kind: "hold"; speed: Speed; dir: Direction }
  | { kind: "volume"; muted: boolean; volume: number }
  | { kind: "step"; amount: number; unit: Step["unit"] }
  | Recording
  | Confirmation
  | Refusal;

const HUD_HOLD_MS = 900;
const CONFIRM_HOLD_MS = 1200;
const STEP_CHAIN_MS = 700;
const actionListeners = new WeakMap<Transport, (action: HudAction) => void>();
const clearRefusalListeners = new WeakMap<
  Transport,
  (event?: { timeStamp: number }) => void
>();

let refusalEpoch = 0;
const heldKeyEpochs = new Map<string, number>();
const heldKeyId = (event: { code: string; key: string }) =>
  event.code || event.key.toLowerCase();

/** Monotonic epoch for keyboard refusals; incremented on new input, focus shifts, and context changes. */
export function currentRefusalEpoch() {
  return refusalEpoch;
}

/** Invalidates any in-flight async refusal from an earlier interaction or editor context. */
export function bumpRefusalEpoch() {
  return ++refusalEpoch;
}

/** Anchors the refusal epoch of an initial non-repeat key press for subsequent repeats of that hold. */
export function recordHeldKeyEpoch(event: { code: string; key: string }) {
  heldKeyEpochs.set(heldKeyId(event), refusalEpoch);
}

/** Clears the recorded epoch for a released key, or all keys when focus leaves the window. */
export function clearHeldKeyEpoch(event?: { code: string; key: string }) {
  if (event) heldKeyEpochs.delete(heldKeyId(event));
  else heldKeyEpochs.clear();
}

/** Returns the refusal epoch of the initial press that started this key hold, if still held. */
export function heldKeyEpoch(event: { code: string; key: string }) {
  return heldKeyEpochs.get(heldKeyId(event));
}

/** Refusals in the HUD read as a plain clause with no trailing full stop. */
export function formatRefusalText(message: string) {
  return message.trim().replace(/\.+$/, "");
}

export function showHudAction(player: Transport, action: HudAction) {
  actionListeners.get(player)?.(action);
}

export function showHudRefusal(
  player: Transport,
  message: string,
  epoch?: number,
): boolean {
  if (epoch !== undefined && epoch !== refusalEpoch) return false;
  const text = formatRefusalText(message);
  if (!text) return false;
  showHudAction(player, { kind: "refusal", text });
  return true;
}

export function clearHudRefusal(
  player: Transport,
  event?: { timeStamp: number },
) {
  clearRefusalListeners.get(player)?.(event);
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
  let standing: Recording | null = null;
  let refusedAt = 0;
  let expires: ReturnType<typeof setTimeout> | undefined;
  let steps: (Step & { time: number; count: number }) | undefined;

  function display(wanted: HudReading | null) {
    const next = wanted ?? standing;
    clearTimeout(expires);
    reading = next;
    if (next?.kind === "refusal") refusedAt = performance.now();
    show(next);
    if (
      !next ||
      next.kind === "hold" ||
      next.kind === "record" ||
      next.kind === "refusal" ||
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

  clearRefusalListeners.set(player, (event) => {
    if (reading?.kind !== "refusal") return;
    if (event && refusedAt >= event.timeStamp) return;
    const { state, momentary } = player.use.getState();
    if (momentary) {
      display(heldSpeed(state));
      return;
    }
    display(state.kind === "shuttle" && state.speed === 0.5 ? state : null);
  });

  actionListeners.set(player, (action) => {
    if (action.kind === "record") {
      const { recording } = action;
      standing = recording === null ? null : { kind: "record", recording };
      display(null);
      return;
    }
    if (action.kind === "confirmation") {
      steps = undefined;
      display(action);
      return;
    }
    if (action.kind === "refusal") {
      const text = formatRefusalText(action.text);
      if (!text) return;
      steps = undefined;
      display({ kind: "refusal", text });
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
    clearRefusalListeners.delete(player);
    unsubscribe();
    clearTimeout(expires);
  };
}
