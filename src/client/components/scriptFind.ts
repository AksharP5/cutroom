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
