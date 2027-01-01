/** A noun with "a" or "an", as it is said aloud: SRT and MP4 start with a vowel sound. */
export const withArticle = (noun: string) =>
  `${/^(?:[aeiou]|SRT|MP4)/i.test(noun) ? "an" : "a"} ${noun}`;
