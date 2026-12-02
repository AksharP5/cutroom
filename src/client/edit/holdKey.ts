/** The first press plays immediately; only its release depends on how long it was held. */
export const MOMENTARY_SHUTTLE_MS = 400;

export function createHoldKey<Key>(delay: number) {
  let active: { key: Key; restore: () => void; since: number } | undefined;

  return {
    begin(key: Key, since: number, restore: () => void) {
      active = { key, restore, since };
    },
    release(key?: Key) {
      if (!active || (key !== undefined && active.key !== key)) return;
      const { since, restore } = active;
      active = undefined;
      if (performance.now() - since >= delay) restore();
    },
    cancel() {
      active = undefined;
    },
  };
}
