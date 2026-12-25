import { z } from "zod";

/** The attributes on a captions file's root that hold a choice for each word, in the order they are written. */
const WORD_CHOICES = [
  "data-caption-word-edits",
  "data-caption-word-transforms",
] as const;

type Attributes = Readonly<Record<string, string | undefined>>;
type Choices = Record<string, unknown>;

export const isWordChoices = (name: string) =>
  WORD_CHOICES.some((choice) => choice === name);

export const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** The markup of the root's word choices: each word's own text, and its placement. */
export const wordChoices = (
  ...choices: [edits: Choices, transforms: Choices]
) =>
  WORD_CHOICES.map((name, index) =>
    Object.keys(choices[index]!).length
      ? ` ${name}="${escapeHtml(JSON.stringify(choices[index]))}"`
      : "",
  ).join("");

const ChoicesSchema = z.record(z.string(), z.unknown());

function readChoices(value = "{}") {
  try {
    const { data } = ChoicesSchema.safeParse(JSON.parse(value));
    return data && new Map(Object.entries(data));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

/** Each word an edit chose for, by attribute, or the whole attribute when it can't be read. */
export function changedChoices(before: Attributes, after: Attributes) {
  return WORD_CHOICES.flatMap((name) => {
    if (before[name] === after[name]) return [];
    const [old, edited] = [readChoices(before[name]), readChoices(after[name])];
    if (!old || !edited) return [name];
    return [...new Set([...old.keys(), ...edited.keys()])]
      .filter((word) => !Bun.deepEquals(old.get(word), edited.get(word)))
      .map((word) => `${name}:${word}`);
  });
}

/**
 * The root's word choices with one edit's taken back and every other word's kept, or null when a
 * word it chose for has changed since.
 */
export function undoChoices(
  before: Attributes,
  after: Attributes,
  current: Attributes,
) {
  const choices: Choices[] = [];
  // Placements are in the picture's pixels, so one made at another size can't be mixed in.
  const resized = ["data-width", "data-height"].some(
    (side) => before[side] !== after[side] || after[side] !== current[side],
  );
  for (const name of WORD_CHOICES) {
    if (
      resized &&
      name === "data-caption-word-transforms" &&
      before[name] !== after[name] &&
      current[name] !== after[name]
    )
      return null;
    const [old, edited, standing] = [before, after, current].map((attributes) =>
      readChoices(attributes[name]),
    );
    if (!old || !edited || !standing) return null;
    for (const word of new Set([...old.keys(), ...edited.keys()])) {
      const [was, written] = [old.get(word), edited.get(word)];
      if (Bun.deepEquals(was, written)) continue;
      if (!Bun.deepEquals(standing.get(word), written)) return null;
      if (was === undefined) standing.delete(word);
      else standing.set(word, was);
    }
    choices.push(Object.fromEntries(standing));
  }
  return wordChoices(choices[0]!, choices[1]!);
}

/** A caption line's markup in parts. A word's text and its placement each have a name. */
function lineParts(line: string) {
  let word: string | undefined;
  return line.split(/(<[^>]*>)/).map((markup) => {
    const opened = /^<[^>]*\sdata-word-id="([^"]*)"/.exec(markup)?.[1];
    if (opened !== undefined) {
      word = opened;
      return { name: `place:${word}`, markup };
    }
    if (markup.startsWith("</")) word = undefined;
    const name =
      word === undefined || markup.startsWith("<") ? undefined : `text:${word}`;
    return { name, markup };
  });
}

type LineParts = ReturnType<typeof lineParts>;

/** Whether two versions of a line show the same words, whatever each one's text and placement. */
const sameWords = (a: LineParts, b: LineParts) =>
  a.length === b.length &&
  a.every(
    ({ name, markup }, index) =>
      name === b[index]!.name &&
      (name !== undefined || markup === b[index]!.markup),
  );

/** What an edit changed in a caption line: some of its words, or with `whole` the line itself. */
export function changedWords(before: string, after: string) {
  const [old, edited] = [lineParts(before), lineParts(after)];
  const whole = !sameWords(old, edited);
  const changed = whole
    ? [...old, ...edited]
    : edited.filter(({ markup }, index) => markup !== old[index]!.markup);
  return { whole, names: changed.flatMap(({ name }) => name ?? []) };
}

/** A caption line with one edit's words taken back, or null when they or the line changed since. */
export function undoWords(before: string, after: string, current: string) {
  const [old, edited, standing] = [before, after, current].map(lineParts);
  if (!sameWords(old!, edited!) || !sameWords(edited!, standing!)) return null;
  let line = "";
  for (const [index, { markup }] of standing!.entries()) {
    const [was, written] = [old![index]!.markup, edited![index]!.markup];
    if (was !== written && markup !== written) return null;
    line += was === written ? markup : was;
  }
  return line;
}
