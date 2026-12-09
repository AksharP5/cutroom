import { z } from "zod";
import { cueOf } from "../captions/subtitles.ts";
import { TranscriptViewSchema } from "../../shared/project.ts";
import type { TranscriptView } from "../../shared/project.ts";

export const TranscriptDetailSchema = z.enum(["auto", "lines", "words"]);
type Detail = z.infer<typeof TranscriptDetailSchema>;
type Word = TranscriptView["words"][number];
type Range = { from?: number; to?: number };

/**
 * An unfiltered read lists every word while their JSON stays under this, about 400 words, and
 * gives lines past it: a 25-minute take's 3,223 words came to 449 KB, four times the 25,000
 * tokens an agent's MCP client takes in one reply.
 */
const WORD_DETAIL_BUDGET = 64 * 1024;
/** A transcription's line breaks at a sentence's end or at this many words. */
const LINE_WORDS = 12;

const seconds = (value: number) => value.toFixed(2);

/**
 * Each word's span on the timeline. A cut word has none, so it sits where restoring it would put
 * it: at the start of the next word on the timeline.
 */
function placed(words: readonly Word[], duration: number) {
  let next = duration;
  const spans = new Array<{ start: number; end: number }>(words.length);
  for (let index = words.length - 1; index >= 0; index--) {
    const { timelineStart, timelineEnd } = words[index]!;
    spans[index] =
      timelineStart === null || timelineEnd === null
        ? { start: next, end: next }
        : { start: timelineStart, end: timelineEnd };
    next = spans[index]!.start;
  }
  return spans;
}

const within = (
  { start, end }: { start: number; end: number },
  { from = -Infinity, to = Infinity }: Range,
) => start < to && (end > from || start >= from);

/** Subtitle words break where their cues do; transcribed ones at a sentence's end. */
function lines(words: readonly Word[]) {
  const grouped: Word[][] = [];
  for (const word of words) {
    const line = grouped.at(-1);
    const last = line?.at(-1);
    const cue = cueOf(word.id);
    const breaks =
      !last ||
      (cue !== undefined
        ? cue !== cueOf(last.id)
        : /[.?!]$/.test(last.text) || line!.length >= LINE_WORDS);
    if (breaks) grouped.push([word]);
    else line!.push(word);
  }
  return grouped;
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

const summary = (transcript: TranscriptView) => ({
  id: transcript.id,
  mediaPath: transcript.mediaPath,
  sourceFile: transcript.sourceFile,
  elementId: transcript.elementId,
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
  result: unknown,
  {
    transcriptId,
    detail = "auto",
    ...range
  }: Range & {
    transcriptId?: string;
    detail?: Detail;
  },
) {
  const transcripts = z
    .object({ transcripts: z.array(TranscriptViewSchema) })
    .parse(result)
    .transcripts.filter(
      (transcript) => !transcriptId || transcript.id === transcriptId,
    );
  const read = transcripts.map((transcript) => {
    const spans = placed(transcript.words, transcript.duration);
    const shown = new Set(
      transcript.words.filter((_, index) => within(spans[index]!, range)),
    );
    return {
      transcript,
      words: transcript.words.filter((word) => shown.has(word)),
      lines: lines(transcript.words).filter((line) =>
        line.some((word) => shown.has(word)),
      ),
    };
  });
  const words =
    detail === "words" ||
    (detail === "auto" &&
      Buffer.byteLength(JSON.stringify(read.map(({ words }) => words))) <=
        WORD_DETAIL_BUDGET);
  return {
    detail: words ? "words" : "lines",
    transcripts: read.map(({ transcript, words: inRange, lines: inLines }) => ({
      ...summary(transcript),
      ...(words ? { words: inRange } : { lines: inLines.map(lineText) }),
    })),
  };
}

/** What an import or a script cut left: the transcript's counts and length, not its words. */
export const transcriptChange = (result: unknown) =>
  summary(TranscriptViewSchema.parse(result));
