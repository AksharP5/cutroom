import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { transform, type Declaration } from "lightningcss";

// Design-system rules for the editor's own stylesheets (src/client), read with Lightning CSS.

type Rgb = { r: number; g: number; b: number };
type Where = { file: string; line: number };

const client = resolve(import.meta.dir, "../src/client");
const at = ({ file, line }: Where, ...rest: string[]) =>
  [`src/client/${file}:${line + 1}`, ...rest].join(" ");

const propertyOf = (declaration: Declaration) =>
  declaration.property === "custom"
    ? declaration.value.name
    : declaration.property === "unparsed"
      ? declaration.value.propertyId.property
      : declaration.property;

// Lightning CSS turns hex, rgb() and hsl() into "rgb"; other spaces, and hsl() or hwb() with a
// `none` component, keep their own channels.
const SPACES = new Set([
  "hsl",
  "hwb",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "srgb",
  "srgb-linear",
  "display-p3",
  "a98-rgb",
  "prophoto-rgb",
  "rec2020",
  "xyz-d50",
  "xyz-d65",
]);

type Colour = { rgb: Rgb } | { space: string };

const coloursIn = (value: unknown): Colour[] => {
  if (typeof value !== "object" || value === null) return [];
  if ("type" in value && typeof value.type === "string") {
    if (
      value.type === "rgb" &&
      "r" in value &&
      "g" in value &&
      "b" in value &&
      typeof value.r === "number" &&
      typeof value.g === "number" &&
      typeof value.b === "number"
    )
      return [{ rgb: { r: value.r, g: value.g, b: value.b } }];
    if (SPACES.has(value.type)) return [{ space: value.type }];
  }
  return Object.values(value).flatMap(coloursIn);
};

const containsIdent = (value: unknown, ident: string): boolean =>
  typeof value === "object" &&
  value !== null &&
  (("type" in value &&
    value.type === "ident" &&
    "value" in value &&
    typeof value.value === "string" &&
    value.value.toLowerCase() === ident) ||
    Object.values(value).some((child) => containsIdent(child, ident)));

const hue = ({ r, g, b }: Rgb) => {
  const max = Math.max(r, g, b);
  const chroma = max - Math.min(r, g, b);
  if (chroma === 0) return null;
  const sector =
    max === r
      ? (g - b) / chroma
      : max === g
        ? (b - r) / chroma + 2
        : (r - g) / chroma + 4;
  return (sector * 60 + 360) % 360;
};

const hex = ({ r, g, b }: Rgb) =>
  "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");

const declarations: (Where & { declaration: Declaration })[] = [];
const keyframes: (Where & { name: string; properties: string[] })[] = [];
const customMedia: { name: string; px: number }[] = [];

for (const file of new Bun.Glob("**/*.css").scanSync(client))
  transform({
    filename: file,
    code: await Bun.file(join(client, file)).bytes(),
    drafts: { customMedia: true },
    visitor: {
      Rule: {
        style({ value: { declarations: block, loc } }) {
          for (const declaration of [
            ...(block?.declarations ?? []),
            ...(block?.importantDeclarations ?? []),
          ])
            declarations.push({ file, line: loc.line, declaration });
        },
        keyframes({ value: { name, keyframes: frames, loc } }) {
          const frameDeclarations = frames.flatMap(
            ({ declarations: block }) => [
              ...(block.declarations ?? []),
              ...(block.importantDeclarations ?? []),
            ],
          );
          for (const declaration of frameDeclarations)
            declarations.push({ file, line: loc.line, declaration });
          keyframes.push({
            file,
            line: loc.line,
            name: name.value,
            properties: frameDeclarations.map(propertyOf),
          });
        },
        "custom-media"({ value: { name, query } }) {
          const condition = query.mediaQueries[0]?.condition;
          if (
            condition?.type === "feature" &&
            condition.value.type === "range" &&
            condition.value.value.type === "length" &&
            condition.value.value.value.type === "value"
          )
            customMedia.push({
              name,
              px: condition.value.value.value.value.value,
            });
        },
      },
    },
  });

const found = declarations.flatMap((entry) =>
  coloursIn(entry.declaration.value).map((colour) => ({
    ...entry,
    property: propertyOf(entry.declaration),
    colour,
  })),
);
const colours = found.flatMap(({ colour, ...entry }) =>
  "rgb" in colour ? [{ ...entry, rgb: colour.rgb }] : [],
);
const inTokens = colours.filter(({ file }) => file === "tokens.css");

test("chrome never uses backdrop-filter, because the picture under it may be playing", () => {
  const blurred = declarations.filter(
    ({ declaration }) => propertyOf(declaration) === "backdrop-filter",
  );
  expect(blurred.map((entry) => at(entry))).toEqual([]);
});

test("chrome animations end: no infinite iteration count", () => {
  const perpetual = declarations.filter(
    ({ declaration }) =>
      (declaration.property === "animation" &&
        declaration.value.some(
          ({ iterationCount }) => iterationCount.type === "infinite",
        )) ||
      (declaration.property === "animation-iteration-count" &&
        declaration.value.some(({ type }) => type === "infinite")) ||
      (declaration.property === "unparsed" &&
        /^animation(-iteration-count)?$/.test(
          declaration.value.propertyId.property,
        ) &&
        containsIdent(declaration.value.value, "infinite")),
  );
  expect(perpetual.map((entry) => at(entry))).toEqual([]);
});

test("chrome keyframes animate only opacity, transforms and custom properties", () => {
  const compositor = /^(opacity|transform|translate|rotate|scale|--.*)$/;
  // The ruler fades an agent span's band once when it is first shown.
  const exceptions: Record<string, string[]> = {
    "tl-agent-span-shown": ["background-color"],
  };
  const painted = keyframes.flatMap((frames) =>
    frames.properties
      .filter(
        (property) =>
          !compositor.test(property) &&
          !exceptions[frames.name]?.includes(property),
      )
      .map((property) => at(frames, frames.name, property)),
  );
  expect(painted).toEqual([]);
});

test("chrome colours are written as hex, rgb() or hsl(), so the hue checks can read them", () => {
  const unreadable = found.flatMap(({ colour, ...entry }) =>
    "space" in colour && entry.file !== "reset.css"
      ? [at(entry, colour.space)]
      : [],
  );
  expect(unreadable).toEqual([]);
});

test("surfaces are neutral grey, so nothing tints the footage", () => {
  const surfaces = inTokens.filter(({ property }) =>
    property.startsWith("--surface-"),
  );
  expect(surfaces.length).toBeGreaterThan(0);
  expect(
    surfaces
      .filter(({ rgb }) => hue(rgb) !== null)
      .map(({ property, rgb }) => `${property} ${hex(rgb)}`),
  ).toEqual([]);
});

test("no chrome colour is yellow; only the grading wheel shows the spectrum", () => {
  const yellow = inTokens.filter(({ property, rgb }) => {
    const h = hue(rgb);
    return property !== "--grade-hues" && h !== null && h >= 30 && h <= 90;
  });
  expect(yellow.map(({ property, rgb }) => `${property} ${hex(rgb)}`)).toEqual(
    [],
  );
});

test("stylesheets other than tokens.css write only greys; a hue comes from a token", () => {
  const hued = colours.filter(
    ({ file, rgb }) =>
      file !== "tokens.css" && file !== "reset.css" && hue(rgb) !== null,
  );
  expect(hued.map((entry) => at(entry, hex(entry.rgb)))).toEqual([]);
});

test("each @custom-media breakpoint has a --breakpoint-* token one pixel past it for script", () => {
  const breakpoints = new Map(
    declarations.flatMap(({ file, declaration }) =>
      file === "tokens.css" && declaration.property === "custom"
        ? [[declaration.value.name, declaration.value.value] as const]
        : [],
    ),
  );
  expect(customMedia.length).toBeGreaterThan(0);
  for (const { name, px } of customMedia)
    expect({
      name,
      token: breakpoints.get(`--breakpoint${name.slice(1)}`),
    }).toEqual({
      name,
      token: [{ type: "length", value: { unit: "px", value: px + 1 } }],
    });
});
