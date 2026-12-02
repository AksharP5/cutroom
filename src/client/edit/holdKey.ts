/** The first press plays immediately; only its release depends on how long it was held. */
export const MOMENTARY_SHUTTLE_MS = 400;

type Hold<Key, State> = {
  key: Key;
  since: number;
  previous: State;
  applied: State;
};

export function createHoldKey<Key, State>(delay: number) {
  let active: Hold<Key, State> | undefined;

  return {
    begin(hold: Hold<Key, State>) {
      active = hold;
    },
    previous(key: Key, current: State): State {
      return active && active.key !== key && active.applied === current
        ? active.previous
        : current;
    },
    release(key: Key | undefined, at: number): Hold<Key, State> | undefined {
      if (!active || (key !== undefined && active.key !== key)) return;
      const hold = active;
      active = undefined;
      if (at - hold.since >= delay) return hold;
    },
    cancel() {
      active = undefined;
    },
  };
}
