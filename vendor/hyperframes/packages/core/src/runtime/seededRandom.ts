// Added by Cutroom so a film's random values are the same in the viewer, stills and exports.

export interface SeededRandom {
  /** Starts the numbers over from `key`. */
  seed(key: string | number): void;
  /** Draws from `key` while `run` runs, then carries on where the numbers were. */
  within<T>(key: string | number, run: () => T): T;
  /** The number of the tween about to be made, drawn when its scene asked for it: exports make tweens later. */
  tween?: number;
}

/** What the viewer, stills and exports install; missing in other hosts. */
export const seededRandom = () =>
  (globalThis as { __hfRandom?: SeededRandom }).__hfRandom;

/** Runs before any page script: `Math.random` repeats from the last key it was given (mulberry32). */
export const SEEDED_RANDOM_SCRIPT = String.raw`(function() {
  if (window.__hfRandom) return;
  var state = 0;
  Math.random = function() {
    state = (state + 0x6D2B79F5) | 0;
    var t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  function seed(key) {
    var number = 0;
    if (typeof key === "string") {
      for (var i = 0; i < key.length; i++) number = (Math.imul(number, 31) + key.charCodeAt(i)) | 0;
    } else number = Math.floor(Number(key) || 0) | 0;
    // The offset keeps key 0 from starting at state 0, whose first numbers are poor.
    state = (Math.imul(number, -1640531527) + 0x9E3779B9) | 0;
  }
  seed(0);
  window.__hfRandom = {
    seed: seed,
    within: function(key, run) {
      var before = state;
      seed(key);
      try {
        return run();
      } finally {
        state = before;
      }
    },
  };
})();`;
