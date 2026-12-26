import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { OFFLINE_SIGN } from "../src/server/hyperframes/previewBridge";

// Every colour pair the interface relies on, measured from tokens.css itself (WCAG 2.x).
// Text needs 4.5:1 and a mark needs 3:1. Alpha tokens are composited over the surfaces they sit on.

type Rgb = readonly [number, number, number];
type Colour = { rgb: Rgb; alpha: number };

const css = readFileSync(
  new URL("../src/client/tokens.css", import.meta.url),
  "utf8",
);
const root = css.slice(
  css.indexOf(":root {"),
  css.indexOf("@media (prefers-reduced-motion"),
);
const tokens = new Map(
  [...root.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map(([, name, value]) => [
    name,
    value.trim(),
  ]),
);

const colour = (name: string): Colour => {
  let value = tokens.get(name) ?? name;
  // Follow var(--other) aliases, such as --clip-image: var(--clip-video).
  let alias: RegExpMatchArray | null;
  while ((alias = value.match(/^var\((--[\w-]+)\)$/)))
    value = tokens.get(alias[1]) ?? "";
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const [r, g, b] = [0, 2, 4].map((i) =>
      parseInt(hex[1].slice(i, i + 2), 16),
    );
    return { rgb: [r, g, b], alpha: 1 };
  }
  const rgb = value.match(/^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+))?\)$/);
  if (rgb)
    return { rgb: [+rgb[1], +rgb[2], +rgb[3]], alpha: Number(rgb[4] ?? 1) };
  throw new Error(`${name} is not a colour: ${value}`);
};

// Composites each layer over the next; the last must be opaque.
const flatten = (layers: readonly string[]): Rgb => {
  const [base, ...above] = layers.map(colour).reverse();
  if (base.alpha !== 1) throw new Error(`${layers.at(-1)} is not opaque`);
  return above.reduce<Rgb>((below, { rgb, alpha }) => {
    const mix = (i: 0 | 1 | 2) =>
      Math.round(rgb[i] * alpha + below[i] * (1 - alpha));
    return [mix(0), mix(1), mix(2)];
  }, base.rgb);
};

const linear = (channel: number) => {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: Rgb) =>
  0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a: Rgb, b: Rgb) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

const white = "#ffffff";
const surfaces = {
  well: ["--surface-ground"],
  panel: ["--surface-panel"],
  raised: ["--surface-raised"],
  float: ["--surface-float"],
  active: ["--surface-active"],
  "panel hovered": ["--overlay-hover", "--surface-panel"],
  "float hovered": ["--overlay-hover", "--surface-float"],
  "panel pressed": ["--overlay-press", "--surface-panel"],
  "active hovered": ["--overlay-hover", "--surface-active"],
  "the HUD over a white frame": ["--surface-hud", white],
  "the HUD over black": ["--surface-hud", "#000000"],
  "a name backing over a white frame": ["--clip-name-backing", white],
} satisfies Record<string, readonly string[]>;
type Surface = keyof typeof surfaces;

const TEXT = 4.5;
const MARK = 3;
const plain = ["well", "panel", "raised", "float"] as const;
const backings = [
  ...plain,
  "active",
  "panel hovered",
  "float hovered",
  "panel pressed",
  "active hovered",
] as const;

type Pair = readonly [
  foreground: string,
  on: Surface | readonly string[],
  needs: number,
];
const on = (foreground: string, needs: number, under: readonly Surface[]) =>
  under.map((surface): Pair => [foreground, surface, needs]);

const clipBodies = [
  "--clip-video-body",
  "--clip-audio-body",
  "--clip-vo-body",
  "--clip-comp-body",
] as const;
const clipHeads = [
  "--clip-video-head",
  "--clip-audio-head",
  "--clip-vo-head",
  "--clip-comp-head",
] as const;

const pairs: Pair[] = [
  ...on("--text-primary", TEXT, backings),
  ...on("--text-secondary", TEXT, backings),
  // Tertiary lifts to secondary on a hovered, pressed or active backing, so it is measured at rest only.
  ...on("--text-tertiary", TEXT, plain),
  ...on("--text-quiet", MARK, plain),
  ...on("--glyph", MARK, [...plain, "panel hovered"]),

  ...on("--human", TEXT, ["well", "panel", "float"]),
  ...on("--agent", TEXT, plain),
  ["--agent-ruler", ["--range-band", "--surface-ground"], MARK],
  ["--agent-cut", ["--agent-ruler"], MARK],
  ...on("--playhead", MARK, ["well", "panel", "float"]),
  ...on("--danger", TEXT, plain),
  ["--on-human", ["--human"], TEXT],
  ["--on-agent", ["--agent"], TEXT],
  ["--on-selection", ["--selection"], TEXT],
  ["--on-selection-meta", ["--selection"], TEXT],
  ["--on-selection-quiet", ["--selection"], MARK],
  ["--human", ["--range-wash", "--surface-ground"], MARK],
  ["--human", ["--range-band", "--surface-ground"], MARK],
  ["--range-line", "well", MARK],
  // The ring of the panel that has the keys: focus is never colour alone.
  ["--panel-ring-focus", "well", MARK],
  ["--panel-ring-focus", "panel", MARK],

  ...on("--text-primary", TEXT, [
    "the HUD over a white frame",
    "the HUD over black",
  ]),
  ...on("--text-secondary", TEXT, ["the HUD over a white frame"]),
  ...on("--text-tertiary", TEXT, ["the HUD over a white frame"]),
  ["--clip-head-meta", "the HUD over a white frame", TEXT],
  ...on("--text-quiet", MARK, ["the HUD over a white frame"]),
  ...on("--danger", TEXT, ["the HUD over a white frame"]),
  ...on("--agent", TEXT, ["the HUD over a white frame"]),
  ...on("--text-primary", TEXT, ["a name backing over a white frame"]),
  ...on("--text-secondary", TEXT, ["a name backing over a white frame"]),

  // Clip colours. A rail on the lanes, a wave on its body, a name on its strip.
  ...["--clip-video", "--clip-audio", "--clip-vo", "--clip-comp"].map(
    (rail): Pair => [rail, "well", MARK],
  ),
  // Dialogue is drawn as speech: its wave on the speech body.
  ["--wave-video", ["--clip-vo-body"], MARK],
  ["--wave-vo", ["--clip-vo-body"], MARK],
  ["--wave-audio", ["--clip-audio-body"], MARK],
  ["--clip-comp-text", ["--clip-comp-body"], TEXT],
  ...clipBodies.flatMap((body): Pair[] => [
    ["--clip-head-text", [body], TEXT],
    ["--playhead", [body], MARK],
    ["--selection", [body], TEXT],
  ]),
  ...clipHeads.flatMap((head): Pair[] => [
    ["--clip-head-text", [head], TEXT],
    ["--clip-head-meta", [head], TEXT],
  ]),
  ["--danger", ["--clip-offline-body"], TEXT],
  ["--text-primary", ["--clip-offline-body"], TEXT],
  ["--text-secondary", ["--clip-offline-body"], TEXT],
  ...["grey", "green", "violet", "rose", "teal"].flatMap((marker) =>
    on(`--marker-${marker}`, TEXT, ["well"]),
  ),
  ["--programme-played", "well", MARK],
  ["--programme-track", "well", MARK],
  ["--text-tertiary", ["--programme-window", "--surface-ground"], MARK],
  ["--meter-on", ["--meter-off"], MARK],
];

describe("token contrast", () => {
  test.each(
    pairs.map(([fg, under, needs]) => {
      const layers = typeof under === "string" ? surfaces[under] : under;
      return [
        fg,
        typeof under === "string" ? under : under.join(" on "),
        needs,
        layers,
      ] as const;
    }),
  )("%s on %s reaches %d:1", (fg, _surface, needs, layers) => {
    expect(
      contrast(flatten([fg, ...layers]), flatten(layers)),
    ).toBeGreaterThanOrEqual(needs);
  });
});

// The preview document has no tokens.css, so the bridge carries the offline sign's colours.
test("the viewer's offline sign uses the offline clip tokens", () => {
  expect(tokens.get("--clip-offline-body")).toBe(OFFLINE_SIGN.body);
  expect(tokens.get("--text-primary")).toBe(OFFLINE_SIGN.edge);
  expect(tokens.get("--text-primary")).toBe(OFFLINE_SIGN.words);
  expect(tokens.get("--text-secondary")).toBe(OFFLINE_SIGN.name);
});
