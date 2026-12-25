import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { exactAudioRead, extractAudioMetadata } from "@hyperframes/engine";
import type { TranscriptWord } from "../../shared/project";
import { localMediaInputOptions } from "../media/input";
import type { Levels } from "../media/levels";
import type { TranscribeTask } from "../media/protocol";

type Gap = NonNullable<TranscribeTask["gaps"]>[number];

export function audibleGaps(words: TranscriptWord[], levels: Levels) {
  const gaps: Gap[] = [];
  let start = 0;
  let before: string | undefined;
  const check = (end: number, after?: string) => {
    if (end - start < 0.25) return;
    const from = start + 0.08;
    const to = end - 0.08;
    if (levels.peak(from, to) > -45) gaps.push({ start, end, before, after });
  };
  for (const word of words) {
    check(Math.min(word.start, levels.duration), word.text);
    if (word.end > start) {
      start = word.end;
      before = word.text;
    }
  }
  check(levels.duration);
  return gaps;
}

const spelling = (text: string) =>
  text.toLowerCase().replace(/[\p{P}\s]/gu, "");

export async function missingWords(
  path: string,
  scratch: string,
  gaps: Gap[],
  signal: AbortSignal,
  listen: (
    file: string,
    progress: (through: number) => number,
  ) => Promise<TranscriptWord[]>,
) {
  const windows: (Gap & { gaps: Gap[] })[] = [];
  for (const gap of gaps) {
    const last = windows.at(-1);
    if (last && gap.start - last.end <= 6) {
      last.end = gap.end + 1;
      last.gaps.push(gap);
    } else {
      windows.push({
        start: Math.max(0, gap.start - 1),
        end: gap.end + 1,
        gaps: [gap],
      });
    }
  }
  const metadata = await extractAudioMetadata(path);
  const seconds = windows.reduce((sum, { start, end }) => sum + end - start, 0);
  const file = join(scratch, "speech.wav");
  const added: TranscriptWord[] = [];
  let elapsed = 0;
  for (const window of windows) {
    signal.throwIfAborted();
    const duration = window.end - window.start;
    const read = exactAudioRead(window.start, duration, metadata);
    const child = Bun.spawn(
      [
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-y",
        ...localMediaInputOptions,
        ...read.input,
        "-i",
        path,
        "-vn",
        "-af",
        read.filter,
        "-ac",
        "1",
        "-ar",
        "16000",
        file,
      ],
      { signal, stdout: "ignore", stderr: "pipe" },
    );
    const [error, code] = await Promise.all([
      new Response(child.stderr).text(),
      child.exited,
    ]);
    signal.throwIfAborted();
    if (code !== 0)
      throw new Error(`Could not read the recording: ${error.trim() || code}`);
    const heard = await listen(
      file,
      // Adding the windows up in another order can round to just over the whole.
      (through) =>
        Math.min(1, (elapsed + Math.min(through, duration)) / seconds),
    ).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "no_words"
      )
        return [];
      throw error;
    });
    elapsed += duration;
    const sourceTime = (seconds: number) =>
      Math.round((window.start + seconds) * 1e6) / 1e6;
    let i = 0;
    for (const word of heard) {
      const start = sourceTime(word.start);
      const end = sourceTime(word.end);
      const middle = (start + end) / 2;
      while (window.gaps[i] && window.gaps[i]!.end <= middle) i++;
      const gap = window.gaps[i];
      if (!gap) break;
      if (middle <= gap.start || end <= start) continue;
      if (
        (start < gap.start &&
          gap.before &&
          spelling(gap.before) === spelling(word.text)) ||
        (end > gap.end &&
          gap.after &&
          spelling(gap.after) === spelling(word.text))
      )
        continue;
      added.push({
        id: randomUUID(),
        text: word.text,
        start: Math.max(start, gap.start),
        end: Math.min(end, gap.end),
      });
    }
  }
  return added;
}
