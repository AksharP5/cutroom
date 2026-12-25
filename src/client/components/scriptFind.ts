import type { ScriptWord } from "./scriptLines";

const plain = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();

function matchesIn(words: readonly ScriptWord[], sought: string) {
  let text = "";
  const wordAt: number[] = [];
  words.forEach((word, index) => {
    const letters = plain(word.text);
    text += letters;
    for (let at = 0; at < letters.length; at++) wordAt.push(index);
  });
  const matches: { words: ScriptWord[]; whole: boolean }[] = [];
  let from = text.indexOf(sought);
  while (from >= 0) {
    const end = from + sought.length;
    const starts = wordAt[from] !== wordAt[from - 1];
    const whole = starts && wordAt[end] !== wordAt[end - 1];
    if (starts)
      matches.push({
        words: words.slice(wordAt[from], wordAt[end - 1]! + 1),
        whole,
      });
    from = text.indexOf(sought, whole ? end : from + 1);
  }
  return matches;
}

/**
 * Words that say one name one or more times, split into each time it is said, or null when they
 * say anything else or a name longer than `most` words. "Cut Room", "cutroom" and "Cut room" are the same name.
 */
export function timesSaid<Word extends { text: string }>(
  words: readonly Word[],
  most: number,
) {
  for (let length = 1; length <= most; length++) {
    const name = plain(
      words
        .slice(0, length)
        .map(({ text }) => text)
        .join(""),
    );
    if (!name || length > words.length) continue;
    const times: Word[][] = [];
    let said = name;
    for (const word of words) {
      const letters = plain(word.text);
      if (letters && said === name) {
        times.push([]);
        said = "";
      }
      said += letters;
      times.at(-1)?.push(word);
      if (!name.startsWith(said)) break;
    }
    if (said === name && times.every(({ length }) => length <= most))
      return times;
  }
  return null;
}

/**
 * Where a script says `query`, ignoring case, accents, punctuation and spacing. Whole words win:
 * "um" finds "Um," but not "umbrella", and "umbr" still finds "umbrella" as it is typed. A phrase
 * matches across words cut from the middle of it.
 */
export function findInScript(words: readonly ScriptWord[], query: string) {
  const sought = plain(query);
  if (!sought) return [];
  const found = new Map(
    [
      ...matchesIn(words, sought),
      ...matchesIn(
        words.filter((word) => !word.cut),
        sought,
      ),
    ].map((match) => [
      `${match.words[0]!.index}:${match.words.at(-1)!.index}`,
      match,
    ]),
  );
  const matches = [...found.values()].sort(
    (a, b) => a.words[0]!.index - b.words[0]!.index,
  );
  const whole = matches.filter((match) => match.whole);
  return (whole.length ? whole : matches).map((match) => match.words);
}
