/** A word or phrase as Find compares it: no case, accents, punctuation or spacing. */
export const plain = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();

/** The longest passage a speaker is taken to have started again. */
const REPEAT_WORDS = 8;
export const SENTENCE_END = /[.!?…。！？؟۔।]["'”’)\]」』）]*$/;

/**
 * Words said twice in a row, such as "on the, on the", in words listed as they play. Each match is
 * the first saying, the one to cut. One word that ends a sentence before it is said again, as in
 * "Yes. Yes.", is not a match.
 */
export function findRepeats<Word extends { id: string; text: string }>(
  words: readonly Word[],
) {
  const said = words
    .map((word) => ({ word, text: plain(word.text) }))
    .filter(({ text }) => text);
  const repeats: Word[][] = [];
  for (let from = 0; from < said.length; from++) {
    for (
      let length = Math.min(REPEAT_WORDS, (said.length - from) >> 1);
      length > 0;
      length--
    ) {
      const first = said.slice(from, from + length);
      if (
        !first.every(({ word, text }, at) => {
          const again = said[from + length + at]!;
          return again.text === text && again.word.id !== word.id;
        }) ||
        (length === 1 && SENTENCE_END.test(first[0]!.word.text))
      )
        continue;
      repeats.push(first.map(({ word }) => word));
      from += length - 1;
      break;
    }
  }
  return repeats;
}
