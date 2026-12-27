import type { TranscriptView } from "../../shared/project";
import { SENTENCE_END } from "../../shared/repeats";

export type ScriptWord = TranscriptView["words"][number] & {
  index: number;
  clipId?: string;
  replay?: boolean;
};

/** Imports can reuse word IDs. A timeline edit leaves the source text and times alone. */
export function sameSourceWord(a: ScriptWord, b: ScriptWord) {
  return (
    a.id === b.id && a.text === b.text && a.start === b.start && a.end === b.end
  );
}

export type ScriptLine = {
  clip?: TranscriptView["clips"][number];
  start: number | null;
  words: ScriptWord[];
};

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
        words.push({
          ...view.words[i]!,
          clipId: clip.id,
          index: words.length,
        });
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

type Script = ReturnType<typeof scriptLines>;

/**
 * A word edit can split or merge timeline clips without changing a single word on the page.
 * Keep the breaks the reader saw, but use the live words and times. A razor, a reorder or
 * switching layouts starts a fresh layout.
 */
export function keepWordRows(
  before: Script,
  next: Script,
  layout: "Cuts" | "Paragraphs",
  clipCountChanged: boolean,
): Script {
  if (before.words.length !== next.words.length) return next;
  let edited = false;
  for (const word of next.words) {
    const prior = before.words[word.index]!;
    if (!sameSourceWord(prior, word) || prior.replay !== word.replay)
      return next;
    edited ||= prior.cut !== word.cut;
  }
  // A save can give the new clips permanent IDs. Only a new split or join changes the rows.
  if (!edited && clipCountChanged) return next;
  const clips = new Map(next.lines.map(({ clip }) => [clip?.id, clip]));
  const lines: ScriptLine[] = [];
  for (const row of before.lines) {
    const first = row.words[0];
    if (!first) {
      const clip = clips.get(row.clip?.id);
      if (clip && !clip.words.length)
        lines.push({ clip, start: clip.start, words: [] });
      continue;
    }
    const words = next.words.slice(first.index, first.index + row.words.length);
    const live = words.find((word) => !word.cut);
    const clip = layout === "Cuts" && live ? clips.get(live.clipId) : undefined;
    // A merged clip gets just one clickable time.
    if (clip) clips.delete(clip.id);
    lines.push({
      words,
      clip,
      start:
        clip?.start ??
        (layout === "Paragraphs" ? (live?.timelineStart ?? null) : null),
    });
  }
  return { ...next, lines };
}

/** Keep page positions for layout. Selection and playback use contiguous visible positions. */
export function visibleScript(script: Script, hidden: ReadonlySet<string>) {
  const words: ScriptWord[] = [];
  const lines: ScriptLine[] = [];
  const positions: number[] = [];
  for (const line of script.lines) {
    const start = words.length;
    for (const word of line.words) {
      if (hidden.has(word.id)) continue;
      positions[word.index] = words.length;
      words.push(
        word.index === words.length ? word : { ...word, index: words.length },
      );
    }
    if (start !== words.length || !line.words.length) lines.push(line);
  }
  return { lines, words, playing: script.playing, positions };
}

/**
 * A long line's words in pieces short enough to draw one at a time. Each starts a new row on
 * screen, so a piece ends with a sentence, or at the longest pause where there is none.
 */
export function wordRuns(words: readonly ScriptWord[]) {
  const runs: ScriptWord[][] = [];
  let from = 0;
  while (words.length - from > 120) {
    let end = -1;
    let longest = -Infinity;
    for (let at = from + 60; at < from + 120; at++) {
      if (SENTENCE_END.test(words[at]!.text)) {
        end = at;
        break;
      }
      const pause = words[at + 1]!.start - words[at]!.end;
      if (pause <= longest) continue;
      longest = pause;
      end = at;
    }
    runs.push(words.slice(from, end + 1));
    from = end + 1;
  }
  runs.push(words.slice(from));
  return runs;
}
