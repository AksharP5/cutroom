import type { BlendMode } from "../src/shared/timeline/elementStyle";

/** Grey 160 over grey 96 in each mode, from the W3C compositing formulas. */
export const MIXED_GREYS: Record<BlendMode, number> = {
  screen: 196,
  add: 255,
  lighten: 160,
  "color-dodge": 255,
  multiply: 60,
  darken: 96,
  "color-burn": 2,
  overlay: 120,
  "soft-light": 111,
  "hard-light": 137,
  difference: 64,
};
