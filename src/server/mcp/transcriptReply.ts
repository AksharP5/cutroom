import { z } from "zod";
import { cueOf } from "../captions/subtitles.ts";
import {
  TranscriptImportedSchema,
  TranscriptEditSchema,
} from "../../shared/project.ts";
import type {
  CutWords,
  TranscriptList,
  TranscriptView,
} from "../../shared/project.ts";
import { findRepeats } from "../../shared/repeats.ts";

export const TranscriptReadSchema = z.object({
  transcriptId: z
    .string()
    .optional()
    .describe("One transcript's ID; omit for all"),
  from: z
    .number()
    .nonnegative()
    .optional()
    .describe("Timeline seconds; words ending after it are returned"),
  to: z
    .number()
    .positive()
    .optional()
    .describe("Timeline seconds; words starting before it are returned"),
  detail: z
    .enum(["auto", "lines", "words"])
    .default("auto")
    .describe("words, lines, or auto: words while they fit in 64 KB"),
});
type Word = TranscriptView["words"][number];
type Range = Pick<z.input<typeof TranscriptReadSchema>, "from" | "to">;

/**
 * An unfiltered read lists every word while their JSON stays under this, about 400 words, and
 * gives lines past it: a 25-minute take's 3,223 words came to 449 KB, four times the 25,000
 * tokens an agent's MCP client takes in one reply.
 */
const WORD_DETAIL_BUDGET = 64 * 1024;
/** A transcription's line breaks at a sentence's end, after a pause this long or at this many words. */
const LINE_PAUSE_SECONDS = 0.8;
const LINE_WORDS = 12;
/** A reply names this many repeats and counts the rest. */
const REPEATS_LISTED = 50;

const seconds = (value: number) => value.toFixed(2);

/**
 * Each word's span on the timeline. A cut word has none, so it sits where restoring it would put
 * it: at the end of the kept word before it, or at the start of the first kept word when none is.
 */
function wordsInRange(words: Word[], { from, to }: Range) {
  if (from === undefined && to === undefined) return words;
  const start = from ?? -Infinity;
  const end = to ?? Infinity;
  const first = words.find((word) => word.timelineStart !== null);
  let previous = first?.timelineStart ?? 0;
  return words.filter(({ timelineStart, timelineEnd }) => {
    if (timelineStart === null || timelineEnd === null)
      return previous >= start && previous < end;
    previous = timelineEnd;
    return (
      timelineStart < end && (timelineEnd > start || timelineStart >= start)
    );
  });
}

/**
 * Subtitle words break where their cues do; transcribed ones at a sentence's end, and at a pause in
 * the recording, so a false start and its retake read apart. Either breaks where the timeline plays
 * a word before the one ahead of it, so every line reads forward.
 */
function lines(words: Word[], selected: Word[]) {
  const grouped: Word[][] = [];
  let played: number | null = null;
  for (const word of words) {
    const line = grouped.at(-1);
    const last = line?.at(-1);
    const cue = cueOf(word.id);
    const breaks =
      !last ||
      (word.timelineStart !== null &&
        played !== null &&
        word.timelineStart < played) ||
      (cue !== undefined
        ? cue !== cueOf(last.id)
        : /[.?!]$/.test(last.text) ||
          word.start - last.end >= LINE_PAUSE_SECONDS ||
          line!.length >= LINE_WORDS);
    if (breaks) {
      grouped.push([word]);
      played = null;
    } else line!.push(word);
    played = word.timelineStart ?? played;
  }
  if (selected === words) return grouped.map(lineText);
  const included = new Set(selected);
  return grouped
    .filter((line) => line.some((word) => included.has(word)))
    .map(lineText);
}

/** `12.40-15.10 cue-5-1..cue-5-7 So [um uh] we keep going`, with cut words in brackets. */
function lineText(line: readonly Word[]) {
  const kept = line.filter((word) => !word.cut);
  const time = kept.length
    ? `${seconds(kept[0]!.timelineStart!)}-${seconds(kept.at(-1)!.timelineEnd!)}`
    : "cut";
  const ids =
    line.length === 1 ? line[0]!.id : `${line[0]!.id}..${line.at(-1)!.id}`;
  const text = line
    .map((word, index) => {
      const opens = word.cut && !line[index - 1]?.cut;
      const closes = word.cut && !line[index + 1]?.cut;
      return `${opens ? "[" : ""}${word.text}${closes ? "]" : ""}`;
    })
    .join(" ");
  return `${time} ${ids} ${text}`;
}

/** Words said twice in a row where they play, as the ids of the first saying. */
function repeatsIn(words: readonly Word[]) {
  const repeats = findRepeats(
    words
      .filter((word) => !word.cut)
      .toSorted((a, b) => a.timelineStart! - b.timelineStart!),
  );
  return {
    ...(repeats.length && {
      repeats: repeats.slice(0, REPEATS_LISTED).map((said) => ({
        at: said[0]!.timelineStart!,
        text: said.map((word) => word.text).join(" "),
        wordIds: said.map((word) => word.id),
      })),
    }),
    ...(repeats.length > REPEATS_LISTED && { repeatCount: repeats.length }),
  };
}

const summary = (transcript: TranscriptView) => ({
  id: transcript.id,
  wordsVersion: transcript.wordsVersion,
  mediaPath: transcript.mediaPath,
  sourceFile: transcript.sourceFile,
  language: transcript.language,
  duration: transcript.duration,
  wordCount: transcript.words.length,
  cutCount: transcript.words.filter((word) => word.cut).length,
});

/**
 * `transcripts_list` for an agent: each transcript's words in a timeline range, as lines or as
 * words. A line reads whole when any of its words is in the range.
 */
export function transcriptsReply(
  list: TranscriptList,
  {
    transcriptId,
    detail = "auto",
    ...range
  }: z.input<typeof TranscriptReadSchema>,
) {
  const transcripts = list.transcripts.filter(
    (transcript) => !transcriptId || transcript.id === transcriptId,
  );
  const read = transcripts.map((transcript) => ({
    transcript,
    words: wordsInRange(transcript.words, range),
  }));
  const words =
    detail === "words" ||
    (detail === "auto" &&
      Buffer.byteLength(JSON.stringify(read.map(({ words }) => words))) <=
        WORD_DETAIL_BUDGET);
  return {
    detail: words ? "words" : "lines",
    transcripts: read.map(({ transcript, words: inRange }) => ({
      ...summary(transcript),
      revision: list.revisions?.[transcript.sourceFile],
      ...repeatsIn(inRange),
      ...(words
        ? { words: inRange }
        : { lines: lines(transcript.words, inRange) }),
    })),
    // A composition whose timeline can't be read leaves out its scripts; this says why.
    ...(list.unreadable.length && { unreadable: list.unreadable }),
  };
}

export function editSummary(
  view: z.output<typeof TranscriptEditSchema>,
  action: CutWords["action"],
) {
  const { removed, revision, notices, left } = view;
  const edit =
    action === "tighten"
      ? {
          tightened: removed.length,
          left,
          removedSeconds:
            Math.round(
              removed.reduce(
                (total, { start, end }) => total + end - start,
                0,
              ) * 1000,
            ) / 1000,
        }
      : { removed };
  return {
    ...summary(view),
    ...edit,
    ...(notices && { notices }),
    revision,
  };
}

/** An import's counts, and whether it replaced the file's words and cleared caption corrections. */
export function importSummary(view: z.output<typeof TranscriptImportedSchema>) {
  const {
    replaced,
    skippedWords,
    captionCorrectionsCleared,
    captionHandEditsReplaced,
  } = view;
  return {
    ...summary(view),
    next: "Keep every take in the transcript. Use transcript_edit to cut or restore words by id, not another import.",
    replaced,
    ...(skippedWords && { skippedWords }),
    captionCorrectionsCleared,
    ...(captionHandEditsReplaced.length && { captionHandEditsReplaced }),
  };
}

// Older servers ignore the requested detail and return the full editor view.
const hasSummary = (result: unknown) =>
  !!result && typeof result === "object" && "wordCount" in result;
export const transcriptImported = (result: unknown) =>
  hasSummary(result)
    ? result
    : importSummary(TranscriptImportedSchema.parse(result));

export const transcriptEdited = (
  result: unknown,
  action: CutWords["action"],
) =>
  hasSummary(result)
    ? result
    : editSummary(TranscriptEditSchema.parse(result), action);
