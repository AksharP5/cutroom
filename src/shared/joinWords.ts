interface Word {
  id: string;
  text: string;
}

/** The cue an imported subtitle word came from, so captions keep the file's line breaks. */
export const cueOf = (wordId: string) => /^cue-(\d+)-\d+$/.exec(wordId)?.[1];

const UNSPACED =
  "[\\p{scx=Hani}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}\\uff00-\\uff60]";
const ENDS_UNSPACED = new RegExp(`${UNSPACED}$`, "u");
const STARTS_UNSPACED = new RegExp(`^${UNSPACED}`, "u");

/**
 * Whether a space belongs between two words. Chinese, Japanese and Thai, among others, run their
 * words together. An imported subtitle's words were split at its own spaces, so those stay.
 */
export const spaceBetween = (before: Word, after: Word) =>
  cueOf(after.id) !== undefined ||
  !ENDS_UNSPACED.test(before.text) ||
  !STARTS_UNSPACED.test(after.text);

/** Words as they are written in a line. */
export const joinWords = (words: readonly Word[]) =>
  words.reduce(
    (line, word, index) =>
      line +
      (index && spaceBetween(words[index - 1]!, word) ? " " : "") +
      word.text,
    "",
  );
