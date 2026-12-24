import type { TranscriptView } from "../../shared/project";

export type ScriptWord = TranscriptView["words"][number] & {
  index: number;
  replay?: boolean;
};

export type ScriptLine = {
  clip?: TranscriptView["clips"][number];
  start: number | null;
  words: ScriptWord[];
};

const SENTENCE_END = /[.!?…。！？]["'”’)\]]*$/;

export function scriptLines(
  view: TranscriptView,
  layout: "Cuts" | "Paragraphs",
) {
  const first = view.words.findIndex((word) => !word.cut);
  const boundaries = new Set<number>();
  const words: ScriptWord[] = [];
  const cuts: ScriptLine[] = view.clips.map((clip) => {
    const start = words.length;
    boundaries.add(start);
    for (const play of clip.words) {
      if (typeof play !== "number") {
        words.push({
          ...view.words[play.index]!,
          ...play,
          index: words.length,
          replay: true,
        });
        continue;
      }
      for (
        let i = play === first ? 0 : play;
        i <= play || view.words[i]?.cut;
        i++
      )
        words.push({ ...view.words[i]!, index: words.length });
    }
    return { clip, start: clip.start, words: words.slice(start) };
  });
  if (first < 0 && view.words.length) {
    for (const word of view.words) words.push({ ...word, index: words.length });
    cuts.push({ start: null, words });
  }
  if (layout === "Cuts") return { lines: cuts, words };

  const lines: ScriptLine[] = [];
  let characters = 0;
  for (const word of words) {
    const last = lines.at(-1);
    const before = last?.words.at(-1);
    if (
      !last ||
      !before ||
      SENTENCE_END.test(before.text) ||
      (word.timelineStart !== null &&
        before.timelineEnd !== null &&
        word.timelineStart - before.timelineEnd >= 0.8) ||
      (word.start - before.end >= 0.8 &&
        (word.cut || before.cut || characters >= 120)) ||
      (boundaries.has(word.index) && characters >= 200)
    ) {
      lines.push({ start: word.timelineStart, words: [word] });
      characters = 0;
    } else {
      last.words.push(word);
      last.start ??= word.timelineStart;
    }
    characters += word.text.length + 1;
  }
  return { lines, words };
}
