import { create } from "zustand";

/** The first press plays immediately; only its release depends on how long it was held. */
export const MOMENTARY_SHUTTLE_MS = 400;

const SETTING = "cutroom.holdShuttle";

/** Whether holding L or J for MOMENTARY_SHUTTLE_MS returns to the previous speed on release. */
export const useHoldShuttle = create(() => ({
  enabled:
    typeof localStorage === "undefined"
      ? true
      : localStorage.getItem(SETTING) !== "false",
}));
useHoldShuttle.subscribe(({ enabled }, previous) => {
  if (enabled !== previous.enabled && typeof localStorage !== "undefined")
    localStorage.setItem(SETTING, String(enabled));
});

type Hold<Key, State> = {
  key: Key;
  since: number;
  previous: State;
  applied: State;
};

export function createHoldKey<Key, State>(
  delay: number,
  isEnabled: () => boolean = () => useHoldShuttle.getState().enabled,
) {
  let active: Hold<Key, State> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(timer);
    active = undefined;
  }
  return {
    begin(hold: Hold<Key, State>, onHold: () => void) {
      cancel();
      if (!isEnabled()) return;
      active = hold;
      timer = setTimeout(
        onHold,
        Math.max(0, hold.since + delay - performance.now()),
      );
    },
    previous(key: Key, current: State): State {
      return active && active.key !== key && active.applied === current
        ? active.previous
        : current;
    },
    release(key: Key | undefined, at: number) {
      if (!active || (key !== undefined && active.key !== key)) return;
      const hold = active;
      cancel();
      return { ...hold, qualified: at - hold.since >= delay };
    },
    cancel,
  };
}
