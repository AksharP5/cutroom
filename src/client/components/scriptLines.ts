import type { TranscriptView } from "../../shared/project";

export type ScriptWord = TranscriptView["words"][number] & {
  index: number;
  clipId?: string;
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
  showCutWords = true,
) {
  const first = view.words.findIndex((word) => !word.cut);
  const boundaries = new Set<number>();
  const words: ScriptWord[] = [];
  let playing = 0;
  const cuts: ScriptLine[] = view.clips.map((clip) => {
    const start = words.length;
    playing += clip.words.length;
    boundaries.add(start);
    for (const play of clip.words) {
      if (typeof play !== "number") {
        words.push({
          ...view.words[play.index]!,
          ...play,
          clipId: clip.id,
          index: words.length,
          replay: true,
        });
        continue;
      }
      for (
        let i = showCutWords && play === first ? 0 : play;
        i <= play || (showCutWords && view.words[i]?.cut);
        i++
      )
        words.push({ ...view.words[i]!, clipId: clip.id, index: words.length });
    }
    return { clip, start: clip.start, words: words.slice(start) };
  });
  if (showCutWords && first < 0 && view.words.length) {
    for (const word of view.words) words.push({ ...word, index: words.length });
    cuts.push({ start: null, words });
  }
  if (layout === "Cuts") return { lines: cuts, words, playing };

  const lines: ScriptLine[] = [];
  let characters = 0;
  let kept: ScriptWord | undefined;
  for (const word of words) {
    const last = lines.at(-1);
    const before = last?.words.at(-1);
    if (
      !last ||
      !before ||
      (!word.cut &&
        kept &&
        (SENTENCE_END.test(kept.text) ||
          word.timelineStart! - kept.timelineEnd! >= 0.8 ||
          (word.start - kept.end >= 0.8 && characters >= 120))) ||
      (word.cut &&
        characters >= 120 &&
        (SENTENCE_END.test(before.text) || word.start - before.end >= 0.8)) ||
      (boundaries.has(word.index) && characters >= 200)
    ) {
      lines.push({ start: word.timelineStart, words: [word] });
      characters = 0;
      kept = undefined;
    } else {
      last.words.push(word);
      last.start ??= word.timelineStart;
    }
    if (!word.cut) kept = word;
    characters += word.text.length + 1;
  }
  return { lines, words, playing };
}
