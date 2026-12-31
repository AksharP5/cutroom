import { posix } from "node:path";
import { fileContentVersion } from "@hyperframes/studio-server";
import type { FileMutationInput } from "@hyperframes/studio-server";
import { HttpError } from "../../shared/errors";
import {
  CaptionLayoutSchema,
  captionText,
  captionedWords,
} from "../../shared/captions";
import type {
  CaptionHandEdit,
  CaptionLayout,
  CaptionStyle,
  Captions,
  CaptionsRange,
  CaptionsView,
} from "../../shared/captions";
import type { Project, Transcript, TranscriptView } from "../../shared/project";
import { localMediaPath } from "../../shared/media";
import { sameRate } from "../../shared/projectFormat";
import {
  canonicalSeconds,
  durationAfter,
  toFrames,
  toSeconds,
} from "../../shared/timeline/apply";
import type {
  Clip,
  Fps,
  Timeline,
  TimelineSettings,
} from "../../shared/timeline/schema";
import {
  emptyTimelineSettings,
  isAudioKind,
} from "../../shared/timeline/schema";
import {
  retimeKeyframes,
  shiftKeyframes,
} from "../../shared/timeline/keyframes";
import { frames, nearestFrame, secondsOf } from "../../shared/timeline/piece";
import { formatTimecode } from "../../shared/timeline/timecode";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import { projectWritePath } from "../projects/path";
import {
  compositionSize,
  compositionWindows,
  patchComposition,
  setElementAttributes,
} from "../timeline/composition";
import type { ParsedComposition } from "../timeline/composition";
import { transcriptView } from "../transcript/cuts";
import type { PlayedTranscript } from "../transcript/cuts";
import { playedTranscript } from "../transcript/played";
import {
  DEFAULT_HEAD,
  SCENES,
  STACKED_CAMERA,
  angleOf,
  sceneLayout,
  scenePlacement,
  scenePartners,
  sceneSpans,
} from "../../shared/timeline/scene";
import type { Box, Scene } from "../../shared/timeline/scene";
import { captionInset } from "../../shared/safeZones";
import {
  clipVisible,
  mixHides,
  mixSilences,
  newTrack,
  nextTrackIndex,
  trackMix,
} from "../../shared/timeline/tracks";
import { readTimeline } from "../timeline/read";
import {
  CaptionTimingError,
  HOLD,
  LINE_HEIGHT,
  PAUSE,
  captionLayout,
  carryChange,
  groupWords,
  handStylesheet,
  readCaptions,
  renderCaptions,
  withStylesheet,
  wordsWhenBroken,
  writtenByCutroom,
} from "./captions";
import type { CaptionsFrame, TimedWord } from "./captions";
import { cueOf } from "./subtitles";

/** The track kind HyperFrames Studio and lint read on a captions host. */
export const CAPTIONS_TRACK_KIND = "captions";

/**
 * What a cut left of a word is not heard when it plays for less than this many seconds, so it is
 * not captioned. A short word that plays whole, such as "a", always is.
 */
const SLIVER = 0.05;

/** A captions clip in a composition and the file it plays. */
export interface PlacedCaptions {
  clipId: string;
  /** Seconds, as the host writes them. */
  start: number;
  duration: number;
  /** Seconds into the captions the clip starts, after a head trim. */
  offset: number;
  file: string;
  content: string;
  version: string;
  captions: Captions;
  frame: CaptionsFrame;
  fileDuration: number;
}

/**
 * Captions files read back, by content version. Every edit to a captioned timeline reads its
 * captions file, and parsing one of a long take costs more than the edit, so the captions Cutroom
 * writes are kept as written and a file is parsed only when something else changed it.
 */
const readBack = new Map<string, ReturnType<typeof readCaptions>>();
const READ_BACK_LIMIT = 16;

function remember(version: string, read: ReturnType<typeof readCaptions>) {
  readBack.delete(version);
  readBack.set(version, read);
  if (readBack.size > READ_BACK_LIMIT)
    readBack.delete(readBack.keys().next().value!);
  return read;
}

const readCaptionsAt = (version: string, content: string, file: string) =>
  readBack.has(version)
    ? remember(version, readBack.get(version)!)
    : remember(version, readCaptions(content, file));

/**
 * The captions clips in a composition: hosts marked as a captions track whose file Cutroom wrote.
 * Strict reads refuse missing or unreadable files. A transcript read reports a bad word delay
 * only when the file belongs to that transcript.
 */
export async function placedCaptions(
  project: Project,
  sourceFile: string,
  source: string | ParsedComposition,
  strict: boolean | "matching" = false,
  transcripts: readonly Transcript[] = [],
): Promise<PlacedCaptions[]> {
  if (typeof source === "string" && !/data-track-kind/i.test(source)) return [];
  const parsed =
    typeof source === "string"
      ? (
          await readTimeline(
            project,
            sourceFile,
            source,
            emptyTimelineSettings(),
          )
        ).parsed
      : source;
  let windows: ReturnType<typeof compositionWindows> | undefined;
  const files = new Map<string, Awaited<ReturnType<typeof readSource>>>();
  const placed: PlacedCaptions[] = [];
  for (const host of parsed.elements.values()) {
    const { attrs } = host;
    const id = attrs.id;
    const src = attrs["data-composition-src"];
    if (attrs["data-track-kind"] !== CAPTIONS_TRACK_KIND || !src || !id)
      continue;
    const file = localMediaPath(sourceFile, src);
    if (!file || file.startsWith("../")) continue;
    const written =
      files.get(file) ?? (await readSource(project, file).catch(() => null));
    let read: ReturnType<typeof readCaptions> = null;
    try {
      read = written && readCaptionsAt(written.version, written.content, file);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (
        error instanceof CaptionTimingError &&
        strict &&
        (strict === true ||
          transcripts.some(({ id }) => id === error.transcriptId))
      )
        throw error;
    }
    if (strict === true && !read)
      throw new HttpError(
        409,
        `The captions file ${file} is missing or was changed outside Cutroom, so it cannot be read back. Undo that change, or remove its captions clip, then try again.`,
      );
    if (!written || !read) continue;
    files.set(file, written);
    let start = Number(attrs["data-start"]);
    if (!Number.isFinite(start)) {
      windows ??= compositionWindows(
        parsed.html,
        parsed.scope,
        parsed.mediaLengths,
      );
      const window = windows.get(host.start);
      if (!window)
        throw new HttpError(
          409,
          `Cannot resolve the start of captions clip ${id}.`,
        );
      start = secondsOf(window.start);
    }
    const item = {
      clipId: id,
      start,
      duration: Number(attrs["data-duration"] ?? 0),
      offset: Number(
        attrs["data-playback-start"] ?? attrs["data-media-start"] ?? 0,
      ),
      file,
      content: written.content,
      version: written.version,
      ...read,
    };
    const transcript =
      !item.captions.layout &&
      transcripts.find(({ id }) => id === item.captions.transcriptId);
    placed.push(
      transcript ? recognizeLayout(item, transcript, parsed.html) : item,
    );
  }
  return placed;
}

export async function generatedCaptionIds(
  project: Project,
  sourceFile: string,
  parsed: ParsedComposition,
) {
  const placed = await placedCaptions(project, sourceFile, parsed);
  return new Set(
    placed.flatMap(({ clipId, content, captions, frame, fileDuration }) =>
      content === renderCaptions(captions, frame, fileDuration, parsed.html)
        ? [clipId]
        : [],
    ),
  );
}

/** The frame and length captions lay out for in a parsed composition, as `timeline` plays it. */
export function captionsFrame(
  parsed: Pick<ParsedComposition, "root" | "rootDurationAuthored">,
  timeline: Timeline,
) {
  return {
    ...compositionSize(parsed.root),
    duration: parsed.rootDurationAuthored
      ? toSeconds(timeline.duration, timeline.fps)
      : Infinity,
  };
}

type CompositionFrame = { fps: Fps } & ReturnType<typeof captionsFrame>;

/** Caption words whose text differs from the transcript's, by word id. */
export function captionEdits(
  captions: Pick<Captions, "edits" | "groups">,
  transcript: Pick<Transcript, "words">,
) {
  const original = new Map(
    transcript.words.map((word) => [word.id, captionText(word.text)]),
  );
  const edits = new Map(
    Object.entries(captions.edits).filter(
      ([id, text]) => original.has(id) && original.get(id) !== text,
    ),
  );
  for (const { words } of captions.groups)
    for (const { id, text } of words) {
      if (!original.has(id)) continue;
      // The displayed text is authoritative for words still present in the file.
      // One with an empty correction shows its own while the word that speaks for it is cut.
      if (original.get(id) !== text) edits.set(id, text);
      else if (edits.get(id)) edits.delete(id);
    }
  return edits;
}

/** Adds a word to those captions show. One with no text of its own is still being said by the word before it. */
function showWord<Word extends TimedWord>(shown: Word[], word: Word) {
  const last = shown.at(-1);
  if (word.text) shown.push(word);
  else if (last && word.start - last.end < PAUSE)
    shown[shown.length - 1] = {
      ...word,
      id: last.id,
      text: last.text,
      start: last.start,
      end: Math.max(last.end, word.end),
    };
  return shown;
}

/**
 * The words a timeline plays, as captions show them, in the order they play. A word with no text of
 * its own shows what was said when the word before it, which shows for both, doesn't play.
 */
const playedWords = (
  view: TranscriptView,
  edits: ReadonlyMap<string, string>,
  duration: number,
  keepsShortWords = true,
) => {
  const joined = new Map<string, { to: string; said: string }>();
  let to = "";
  for (const { id, text } of view.words) {
    const said = captionText(text);
    if (edits.get(id) ?? said) to = id;
    else joined.set(id, { to, said });
  }
  return captionedWords(view)
    .flatMap((word) =>
      // A cut word can keep a sliver where a timeline edit rounded its piece to whole frames.
      word.cut ||
      word.timelineStart === null ||
      word.timelineEnd === null ||
      ((word.scrap || !keepsShortWords) &&
        word.timelineEnd - word.timelineStart < SLIVER)
        ? []
        : [
            {
              id: word.id,
              text: edits.get(word.id) ?? captionText(word.text),
              start: word.timelineStart,
              end: word.timelineEnd,
              cutAwayAt: word.cutAwayAt,
            },
          ],
    )
    .filter((word) => word.start < duration)
    .sort((a, b) => a.start - b.start)
    .reduce<TimedWord[]>((shown, word) => {
      const join = joined.get(word.id);
      return showWord(
        shown,
        join && join.to !== shown.at(-1)?.id
          ? { ...word, text: join.said }
          : word,
      );
    }, []);
};

/**
 * Captions for the transcript's words where they now play, and the frames the clip needs to hold
 * them. Lines end by the composition's end; times inside are from the clip's first frame.
 */
export function layoutCaptions(
  view: TranscriptView,
  style: CaptionStyle,
  edits: ReadonlyMap<string, string>,
  composition: { fps: Fps; width: number; height: number; duration: number },
  wordTransforms: Captions["wordTransforms"] = {},
  layout: CaptionLayout = {},
  keepsShortWords = true,
) {
  const words = playedWords(view, edits, composition.duration, keepsShortWords);
  const groups = groupWords(words, composition, layout).map((group) => ({
    ...group,
    end: Math.min(group.end, composition.duration),
  }));
  const captions: Captions = {
    style,
    font: null,
    transcriptId: view.id,
    edits: Object.fromEntries(edits),
    wordTransforms,
    layout,
    groups: [],
  };
  if (!groups.length) return { captions, placement: null };
  const { fps } = composition;
  // The clip starts on the frame showing the first word and ends after the last line.
  const startFrame = Math.floor((groups[0]!.start * fps.num) / fps.den + 1e-6);
  const endFrame = Math.max(startFrame + 1, toFrames(groups.at(-1)!.end, fps));
  const offset = toSeconds(startFrame, fps);
  const at = (time: number) => canonicalSeconds(Math.max(0, time - offset));
  captions.groups = groups
    .map((group) => ({
      start: at(group.start),
      end: at(group.end),
      ...(group.cutAway && { cutAway: true }),
      words: group.words.map((word) => ({
        id: word.id,
        text: word.text,
        start: at(word.start),
      })),
    }))
    .filter((group) => group.end > group.start);
  return {
    captions,
    placement: { startFrame, durationFrames: endFrame - startFrame },
  };
}

/** The frames captions clips cover on the timeline. */
type CaptionsSpan = Pick<Clip, "start" | "duration">;

/** The frame each of a captions clip's lines starts on. */
export const lineStarts = (
  { start, mediaStart }: Pick<Clip, "start" | "mediaStart">,
  { groups }: Captions,
  fps: Fps,
) =>
  groups.map((group) =>
    Math.floor(
      start + ((group.start - (mediaStart ?? 0)) * fps.num) / fps.den + 1e-6,
    ),
  );

/**
 * The frame a transcript's captions end on. Their last line stays up a moment after its last word,
 * and makes way when a line of another transcript's captions starts in that moment. `others` are the
 * frames those start on.
 */
export function endOfCaptions(
  { start, duration }: CaptionsSpan,
  { captions }: Pick<PlacedCaptions, "captions">,
  others: readonly number[],
  fps: Fps,
) {
  const end = start + duration;
  const last = captions.groups.at(-1)?.words.at(-1);
  if (!last || cueOf(last.id)) return end;
  // The next line starts on the frame its first word begins in, which this word can end in.
  const spoken = end - toFrames(HOLD, fps) - 1;
  return Math.min(
    end,
    ...others.filter((next) => next > start && next >= spoken && next < end),
  );
}

/**
 * The timeline with each transcript's captions off screen when the next one's start, and those
 * that play over another's on a track of their own, since clips on one track cannot overlap.
 */
function separateCaptions(
  timeline: Timeline,
  placed: readonly PlacedCaptions[],
  /** Captions just laid out again, by transcript. */
  laidOut: ReadonlyMap<string, Captions>,
) {
  const items = new Map(placed.map((item) => [item.clipId, item]));
  const captions = timeline.clips
    .flatMap((clip) => {
      const item = items.get(clip.id);
      const locked = timeline.tracks.some(
        (track) => track.index === clip.track && track.locked,
      );
      return item && !locked ? [{ clip, item }] : [];
    })
    .toSorted((a, b) => a.clip.start - b.clip.start);
  const changed = new Map<string, Clip>();
  let { tracks } = timeline;
  const settled: { clip: Clip; transcriptId: string }[] = [];
  for (const { clip, item } of captions) {
    const { transcriptId } = item.captions;
    const others = captions.filter(
      (other) => other.item.captions.transcriptId !== transcriptId,
    );
    const end = endOfCaptions(
      clip,
      item,
      others.flatMap(({ clip, item }) =>
        lineStarts(
          clip,
          laidOut.get(item.captions.transcriptId) ?? item.captions,
          timeline.fps,
        ),
      ),
      timeline.fps,
    );
    const taken = settled.filter(
      (other) =>
        other.transcriptId !== transcriptId &&
        clip.start < other.clip.start + other.clip.duration,
    );
    let { track } = clip;
    if (taken.some((other) => other.clip.track === track)) {
      track = nextTrackIndex(tracks);
      tracks = [
        ...tracks,
        { ...newTrack(track, "video"), name: "Captions", autoSelect: false },
      ];
    }
    const next =
      track === clip.track && end === clip.start + clip.duration
        ? clip
        : { ...clip, track, duration: end - clip.start };
    settled.push({ clip: next, transcriptId });
    if (next !== clip) changed.set(clip.id, next);
  }
  if (!changed.size) return timeline;
  const clips = timeline.clips.map((clip) => changed.get(clip.id) ?? clip);
  return {
    ...timeline,
    tracks,
    clips,
    duration: durationAfter(timeline, clips),
  };
}

type Size = Pick<CaptionsFrame, "width" | "height">;

const sameSize = (a: Size, b: Size) =>
  a.width === b.width && a.height === b.height;

/** Whether two layouts show the same words over the same frames. */
const sameCaptions = (a: Captions, b: Captions) =>
  a.style === b.style &&
  a.groups.length === b.groups.length &&
  a.groups.every((group, index) => {
    const other = b.groups[index]!;
    return (
      Math.abs(group.start - other.start) < 0.001 &&
      Math.abs(group.end - other.end) < 0.001 &&
      group.words.length === other.words.length &&
      group.words.every(
        (word, wordIndex) =>
          word.id === other.words[wordIndex]!.id &&
          word.text === other.words[wordIndex]!.text &&
          Math.abs(word.start - other.words[wordIndex]!.start) < 0.001,
      )
    );
  });

/**
 * Whether captions break and hold their lines as Cutroom does for these words. Captions left
 * behind by an edit still do, though their words have moved since.
 */
function ownLines({ captions, frame }: PlacedCaptions, transcript: Transcript) {
  const written = new Map(
    captions.groups.flatMap(({ words }) =>
      words.map(({ id, text }) => [id, text] as const),
    ),
  );
  const spoken = new Map(
    transcript.words
      .map((word) => ({
        ...word,
        text:
          written.get(word.id) ??
          captions.edits[word.id] ??
          captionText(word.text),
      }))
      .reduce<TimedWord[]>(showWord, [])
      .map((word) => [word.id, word]),
  );
  const texts = new Map(
    transcript.words.map(({ id, text }) => [id, captionText(text)]),
  );
  const timed: TimedWord[] = [];
  const breaks = new Set<TimedWord>();
  for (const { words } of captions.groups)
    for (const [index, word] of words.entries()) {
      const said = spoken.get(word.id);
      if (!said) return false;
      const read = { ...word, end: word.start + said.end - said.start };
      timed.push(read);
      if (index === 0) breaks.add(read);
    }
  // Before 13 December 2026 every frame at least as wide as it is tall fit 42 characters.
  return [
    frame,
    ...(frame.width >= frame.height ? [{ width: 16, height: 9 }] : []),
  ].some((size) => {
    const groups = groupWords(
      wordsWhenBroken(timed, texts, breaks, size, captions.layout),
      size,
      captions.layout,
    );
    return (
      groups.length === captions.groups.length &&
      groups.every((group, index) => {
        const written = captions.groups[index]!;
        return (
          Math.abs(group.start - written.start) < 0.001 &&
          (written.cutAway || Math.abs(group.end - written.end) < 0.001) &&
          group.words.length === written.words.length
        );
      })
    );
  });
}

function recognizeLayout(
  placed: PlacedCaptions,
  transcript: Transcript,
  page: string,
) {
  const { captions, content, frame } = placed;
  const current = captionLayout(captions, frame);
  const bottom = Number(
    /\.caption-stage\{[^}]*bottom:([\d.]+)%/.exec(content)?.[1],
  );
  const fontSize = Number(
    /\.caption-group\{[^}]*font-size:([\d.]+)px/.exec(content)?.[1],
  );
  const layout = CaptionLayoutSchema.safeParse({
    ...(bottom !== current.bottom && { bottom }),
    ...(fontSize !== current.fontSize && { fontSize }),
    ...(!ownLines(placed, transcript) && { lines: current.lines }),
  }).data;
  if (!layout || !Object.keys(layout).length) return placed;
  const candidate = { ...placed, captions: { ...captions, layout } };
  if (layout.lines && !ownLines(candidate, transcript)) layout.hold = true;
  if (
    !ownLines(candidate, transcript) ||
    !writtenByCutroom(content, candidate, page)
  )
    return placed;
  return candidate;
}

/**
 * Captions known to stand as Cutroom laid them out, with the transcript words they were laid out
 * from. Checking a long take's lines again costs more than the rest of an edit.
 */
const asLaidOut = new WeakMap<Captions, Transcript["words"]>();

/**
 * What laying placed captions out again would replace that someone changed by hand. `timeline` is
 * one the captions may have been laid out for: a changed speed or a trimmed word shows only there.
 */
function handEditsOf(
  placed: PlacedCaptions,
  transcript: PlayedTranscript,
  timeline: Timeline,
  composition: CompositionFrame,
  page: string,
): CaptionHandEdit[] {
  if (asLaidOut.get(placed.captions) === transcript.words) return [];
  const ours =
    ownLines(placed, transcript) ||
    // Before 25 December 2026, a short word that played whole was left out too.
    [true, false].some((keepsShortWords) =>
      sameCaptions(
        layoutCaptions(
          transcriptView(transcript, timeline),
          placed.captions.style,
          captionEdits(placed.captions, transcript),
          composition,
          placed.captions.wordTransforms,
          placed.captions.layout,
          keepsShortWords,
        ).captions,
        placed.captions,
      ),
    );
  const edits = [
    ...(ours ? [] : (["lines"] as const)),
    ...(writtenByCutroom(placed.content, placed, page)
      ? []
      : (["styling"] as const)),
  ];
  if (!edits.length) asLaidOut.set(placed.captions, transcript.words);
  return edits;
}

/** What laying any of these captions out again would replace. */
export const handEdits = (
  pieces: readonly PlacedCaptions[],
  ...laidOut: [PlayedTranscript, Timeline, CompositionFrame, string]
) => [
  ...new Set(
    pieces
      .filter(
        ({ file }, index) =>
          pieces.findIndex((piece) => piece.file === file) === index,
      )
      .flatMap((piece) => handEditsOf(piece, ...laidOut)),
  ),
];

/**
 * The first way captions don't show each word the timeline plays, and no other, where it plays, or
 * null when they do. How their lines break, and how long they show around their words, is theirs
 * to choose.
 */
function outOfStep(
  pieces: readonly PlacedCaptions[],
  view: TranscriptView,
  edits: ReadonlyMap<string, string>,
  { fps, duration }: Pick<CompositionFrame, "fps" | "duration">,
): string | null {
  const words = playedWords(view, edits, duration).map((word, index) => ({
    ...word,
    index,
  }));
  const played = new Map<string, typeof words>();
  for (const word of words)
    played.set(word.id, [...(played.get(word.id) ?? []), word]);
  const near = toSeconds(1, fps) / 2;
  const at = (seconds: number) => formatTimecode(toFrames(seconds, fps), fps);
  const shown = new Set<(typeof words)[number]>();
  const ordered = pieces.toSorted((a, b) => a.start - b.start);
  const ends = ordered.map((piece) => piece.start + piece.duration);
  for (const [index, piece] of ordered.entries()) {
    const offset = piece.start - piece.offset;
    for (const group of piece.captions.groups) {
      const from = Math.max(piece.start, offset + group.start);
      if (Math.min(ends[index]!, offset + group.end) - from < 0.001) continue;
      for (const { id, text, start } of group.words) {
        const plays = played.get(id);
        // A line shows all its words, so one the timeline no longer plays is on screen too.
        const shows = offset + start;
        if (!plays) return `"${text}" at ${at(shows)} is not played there.`;
        // A split line's other words belong to the piece that plays them.
        if (shows < piece.start - near || shows >= ends[index]!) continue;
        const word = plays.toSorted(
          (a, b) => Math.abs(shows - a.start) - Math.abs(shows - b.start),
        )[0]!;
        const early = word.start - shows;
        if (Math.abs(early) > near)
          return `"${text}" at ${at(shows)} shows ${Math.round(Math.abs(early) * 1000)} ms ${early > 0 ? "before" : "after"} it is spoken.`;
        if (!shown.has(word) && word.index !== shown.size) {
          const missed = words[shown.size]!;
          return `"${missed.text}", spoken at ${at(missed.start)}, is missing before "${text}".`;
        }
        if (
          word.end > ends[index]! + 2 * near &&
          !pieces.some((next) => Math.abs(next.start - ends[index]!) < near)
        )
          return `"${text}" at ${at(shows)} is cut off by the end of its captions clip.`;
        shown.add(word);
      }
    }
  }
  const missed = words.find((word) => !shown.has(word));
  return missed
    ? `"${missed.text}", spoken at ${at(missed.start)}, is missing.`
    : null;
}

/** Each caption line a piece shows, clipped to its edges and `range`, in seconds from `range.start`. */
function placedLines(
  placed: PlacedCaptions,
  range: { start: number; end: number },
) {
  const offset = placed.start - placed.offset;
  const end = Math.min(
    canonicalSeconds(placed.start + placed.duration),
    range.end,
  );
  return placed.captions.groups.flatMap((group) => {
    const start = Math.max(
      range.start,
      placed.start,
      canonicalSeconds(offset + group.start),
    );
    const stop = Math.min(end, canonicalSeconds(offset + group.end));
    return stop > start
      ? [
          {
            group,
            start: canonicalSeconds(start - range.start),
            end: canonicalSeconds(stop - range.start),
          },
        ]
      : [];
  });
}

const cue = ({
  group,
  start,
  end,
}: ReturnType<typeof placedLines>[number]) => ({
  start,
  end,
  text: group.words.map((word) => word.text).join(" "),
});

/**
 * A transcript's lines across every piece of its captions, clipped to `range`, in seconds from its
 * start. A line a split divides stays one cue while its pieces still meet; moved apart, each part
 * keeps its own time.
 */
function transcriptLines(
  pieces: readonly PlacedCaptions[],
  range = { start: 0, end: Infinity },
) {
  const lines: ReturnType<typeof placedLines> = [];
  for (const piece of pieces.toSorted((a, b) => a.start - b.start)) {
    const [first, ...rest] = placedLines(piece, range);
    const last = lines.at(-1);
    // A piece's end and the next piece's start are rounded separately, so they can sit a microsecond apart.
    const continues =
      first &&
      last &&
      Math.abs(Math.round((first.start - last.end) * 1e6)) <= 1 &&
      first.group.words.length === last.group.words.length &&
      first.group.words.every(
        (word, index) => word.id === last.group.words[index]!.id,
      );
    if (continues) last.end = first.end;
    else if (first) lines.push(first);
    lines.push(...rest);
  }
  return lines.toSorted((a, b) => a.start - b.start);
}

export const transcriptCues = (...placed: Parameters<typeof transcriptLines>) =>
  transcriptLines(...placed).map(cue);

/** A caption character's average width in font sizes: Instrument Sans at caption weight, spaces and padding included. */
const CHARACTER_WIDTH = 0.5;
/** A portrait frame's bottom half holds the camera, with a 1080 by 608 screen resting on it. */
const STACKED_CAPTION_BOTTOM = 82;

/** The part of a scene's camera that captions should clear, with the way to clear it. */
function cameraRegion(
  scene: Scene,
  head: Box,
  frame: Size,
  upright: boolean,
  size?: Size,
) {
  const camera = sceneLayout(scene, upright).camera;
  if (scene === "inset" && camera)
    return {
      where: "the camera inset",
      y: camera.y,
      height: camera.height,
      /** How wide a centred line may be and still pass beside it. */
      room: 2 * (camera.x - 0.5),
    };
  if (camera !== STACKED_CAMERA) return;
  let height = camera.height;
  let centre = camera.y + height / 2;
  if (size) {
    const placed = scenePlacement(scene, "camera", head, size, frame, upright);
    const fit = Math.min(frame.width / size.width, frame.height / size.height);
    height = (size.height * fit * (placed.scaleY ?? 1)) / frame.height;
    centre = 0.5 + (placed.y ?? 0) / frame.height;
  }
  const y = centre + (head.y - 0.5) * height;
  const top = Math.max(y, camera.y);
  return {
    where: "the speaker's face",
    y: top,
    height: Math.min(y + head.height * height, 1) - top,
    room: 0,
  };
}

/** What to tell an agent when caption lines run across the camera inset or the face under a screen, in the scenes given. */
export function cameraNotices(
  pieces: readonly PlacedCaptions[],
  timeline: Timeline,
  scenes: readonly Scene[] = SCENES,
) {
  const partners = scenePartners(timeline);
  const mix = trackMix(timeline);
  const spans = timeline.clips.flatMap((clip) => {
    const angle = angleOf(timeline, clip);
    if (angle?.role !== "camera" || !clipVisible(clip, mix)) return [];
    return sceneSpans(clip)
      .filter(({ scene }) => scenes.includes(scene))
      .flatMap(({ scene, from, to }) =>
        partners(clip, "camera")
          .filter(
            (screen) =>
              screen.start < to && screen.start + screen.duration > from,
          )
          .map((screen) => ({
            scene,
            head: angle.head ?? DEFAULT_HEAD,
            size: angle.size,
            upright: !!clip.portraitLayout,
            start: toSeconds(Math.max(from, screen.start), timeline.fps),
            end: toSeconds(
              Math.min(to, screen.start + screen.duration),
              timeline.fps,
            ),
          })),
      );
  });
  if (!spans.length) return [];
  const files = new Map(pieces.map((piece) => [piece.file, piece]));
  const across = [...files.values()].flatMap(({ file, captions, frame }) => {
    const { bottom, fontSize } = captionLayout(captions, frame);
    const box = 1 - (2 * captionInset(frame).side) / 100;
    const character = (fontSize * CHARACTER_WIDTH) / frame.width;
    const base = 1 - bottom / 100;
    const regions = spans.flatMap(
      ({ scene, head, start, end, size, upright }) => {
        const region = cameraRegion(scene, head, frame, upright, size);
        return region ? [{ ...region, start, end }] : [];
      },
    );
    return transcriptCues(
      pieces.filter((piece) => piece.file === file),
    ).flatMap((line) => {
      const width = line.text.length * character;
      const height =
        (Math.ceil(width / box) * fontSize * LINE_HEIGHT) / frame.height;
      const region = regions.find(
        ({ room, y, height: depth, start, end }) =>
          Math.min(width, box) > room &&
          base > y &&
          base - height < y + depth &&
          line.start < end &&
          line.end > start,
      );
      if (!region) return [];
      const fits = Math.floor(region.room / character);
      const above = Math.ceil((1 - region.y) * 100);
      return [
        {
          ...line,
          where: region.where,
          fix: fits
            ? `layout lines of about ${fits} characters or fewer clear it, or layout bottom ${above} puts every line above it.`
            : `layout bottom ${STACKED_CAPTION_BOTTOM} puts every line in the space above a 16:9 screen.`,
        },
      ];
    });
  });
  across.sort((a, b) => a.start - b.start);
  return [...new Set(across.map(({ where }) => where))].map((where) => {
    const lines = across.filter((line) => line.where === where);
    const [first] = lines;
    const count =
      lines.length === 1
        ? "1 caption line runs"
        : `${lines.length} caption lines run`;
    return `${count} across ${where}, the first at ${first!.start} seconds: "${first!.text}". With captions_edit, ${first!.fix}`;
  });
}

/**
 * The editor's and agents' view of a transcript's captions, with lines in composition time. A
 * `range` in seconds leaves out the lines that show outside it.
 */
export function captionsView(
  [placed, ...rest]: readonly [PlacedCaptions, ...PlacedCaptions[]],
  transcript: PlayedTranscript,
  sourceFile: string,
  parsed: ParsedComposition,
  { from = -Infinity, to = Infinity }: CaptionsRange = {},
): CaptionsView {
  const { html, timeline } = parsed;
  const composition = { fps: timeline.fps, ...captionsFrame(parsed, timeline) };
  const edits = captionEdits(placed.captions, transcript);
  const pieces = [placed, ...rest];
  let stale = true;
  let staleReason: string | null = null;
  try {
    staleReason = pieces.every(({ frame }) => sameSize(frame, composition))
      ? outOfStep(
          pieces,
          transcriptView(transcript, timeline),
          edits,
          composition,
        )
      : "They were made for another picture size.";
    stale = staleReason !== null;
  } catch (error) {
    // A transcript whose clip left the timeline has nothing to follow; its captions stay as written.
    if (!(error instanceof HttpError)) throw error;
  }
  const layout = captionLayout(placed.captions, placed.frame);
  const lines = transcriptLines(pieces);
  const shown = lines.filter(({ start, end }) => start < to && end > from);
  // Lines whose words are all cut show nowhere, so only a range leaves them out.
  if (shown.length < lines.length) {
    const ids = new Set(
      shown.flatMap(({ group }) => group.words.map(({ id }) => id)),
    );
    const inRange = (line: string[]) => line.some((id) => ids.has(id));
    const first = layout.lines.findIndex(inRange);
    layout.lines =
      first < 0
        ? []
        : layout.lines.slice(first, layout.lines.findLastIndex(inRange) + 1);
  }
  const notices = cameraNotices(pieces, timeline);
  return {
    transcriptId: transcript.id,
    sourceFile,
    file: placed.file,
    clipId: placed.clipId,
    style: placed.captions.style,
    font: placed.captions.font,
    fonts: timeline.fonts ?? [],
    layout,
    stale,
    ...(staleReason && { staleReason }),
    handEdits: handEdits(pieces, transcript, timeline, composition, html),
    cues: shown.map(cue),
    edits: Object.fromEntries(edits),
    wordTransforms: placed.captions.wordTransforms,
    ...(notices.length > 0 && { notices }),
  };
}

export async function transcriptPieces(
  project: Project,
  transcript: Transcript,
  source: string | ParsedComposition,
) {
  const placed = await placedCaptions(
    project,
    transcript.sourceFile,
    source,
    "matching",
    [transcript],
  );
  return placed.filter((item) => item.captions.transcriptId === transcript.id);
}

/** A transcript's captions as placed in its composition, or null when it has none. */
export async function transcriptCaptions(
  project: Project,
  transcript: Transcript,
  parsed: ParsedComposition,
  range?: CaptionsRange,
) {
  const [placed, ...pieces] = await transcriptPieces(
    project,
    transcript,
    parsed,
  );
  if (!placed) return null;
  return captionsView(
    [placed, ...pieces],
    await playedTranscript(project, transcript, parsed.timeline.clips),
    transcript.sourceFile,
    parsed,
    range,
  );
}

/**
 * Words' moves at another picture size. Captions are as large as the picture's shorter side makes
 * them, so a moved word keeps its place in the line.
 */
function transformsAt(captions: Captions, ratio: number) {
  if (ratio === 1) return captions.wordTransforms;
  const scaled = (offset: number | undefined) =>
    offset === undefined ? undefined : Number((offset * ratio).toFixed(3));
  return Object.fromEntries(
    Object.entries(captions.wordTransforms).map(([id, { x, y, ...rest }]) => [
      id,
      {
        ...rest,
        ...(x !== undefined && { x: scaled(x) }),
        ...(y !== undefined && { y: scaled(y) }),
      },
    ]),
  );
}

/**
 * The file write that replaces placed captions with `captions`, laid out for `size`. `page` is the
 * timeline they play in.
 */
export async function captionsWrite(
  project: Project,
  placed: PlacedCaptions,
  captions: Captions,
  page: string,
  duration = placed.duration,
  size: Size = placed.frame,
  /** The words `captions` were just laid out from. */
  laidOutFrom?: Transcript["words"],
  /** The stylesheet someone gave the file, to keep instead of Cutroom's. */
  stylesheet?: string,
): Promise<FileMutationInput> {
  const frame = { id: placed.frame.id, width: size.width, height: size.height };
  const ratio =
    Math.min(size.width, size.height) /
    Math.min(placed.frame.width, placed.frame.height);
  const written = {
    ...captions,
    wordTransforms: transformsAt(captions, ratio),
    ...(ratio !== 1 &&
      captions.layout?.fontSize && {
        layout: {
          ...captions.layout,
          fontSize: Number((captions.layout.fontSize * ratio).toFixed(4)),
        },
      }),
  };
  const rendered = renderCaptions(written, frame, duration, page);
  const after =
    stylesheet === undefined ? rendered : withStylesheet(rendered, stylesheet);
  remember(fileContentVersion(after), {
    captions: written,
    frame,
    fileDuration: duration,
  });
  if (laidOutFrom && stylesheet === undefined)
    asLaidOut.set(written, laidOutFrom);
  return {
    sourceFile: placed.file,
    absPath: await projectWritePath(project, placed.file),
    before: placed.content,
    after,
    expectedVersion: placed.version,
  };
}

/** The page with these captions clips' hosts as large as their files now draw. */
export function resizeHosts(
  html: string,
  clipIds: Iterable<string>,
  size: Size,
) {
  for (const id of clipIds)
    html =
      setElementAttributes(html, id, [
        ["data-width", String(size.width)],
        ["data-height", String(size.height)],
      ]) ?? html;
  return html;
}

/**
 * The file write that makes one change to placed captions. A file changed by hand takes only what
 * the change touches, or refuses it where taking it would lose what was changed.
 */
export async function captionsChange(
  project: Project,
  placed: PlacedCaptions,
  captions: Captions,
  page: string,
): Promise<FileMutationInput> {
  const write = await captionsWrite(
    project,
    placed,
    captions,
    page,
    placed.fileDuration,
  );
  if (writtenByCutroom(placed.content, placed, page)) return write;
  const after = carryChange(
    placed.content,
    renderCaptions(placed.captions, placed.frame, placed.fileDuration, page),
    write.after,
  );
  if (after === null)
    throw new HttpError(
      409,
      `${placed.file} was edited by hand where this change would go, so making it would lose that edit. Make the change in the file, or update the captions first, which replaces the edits.`,
    );
  return { ...write, after };
}

/**
 * Where a time in captions `from` falls once they are laid out as `to`: as far from the nearest
 * word start, or end of the captions, that both have, and still between the same two of them.
 */
function followWords(
  from: Captions,
  to: Captions,
  end = {
    was: from.groups.at(-1)?.end ?? 0,
    now: to.groups.at(-1)?.end ?? 0,
  },
) {
  const starts = ({ groups }: Captions) => {
    const times = new Map<string, number[]>();
    for (const { words } of groups)
      for (const { id, start } of words)
        times.set(id, [...(times.get(id) ?? []), start]);
    return times;
  };
  const after = starts(to);
  const anchors = [
    { was: 0, now: 0 },
    ...[...starts(from)]
      .flatMap(([id, times]) =>
        times.flatMap((was, index) => {
          const now = after.get(id)?.[index];
          // A line now starting the captions leaves a fade in from their start its room.
          return now ? [{ was, now }] : [];
        }),
      )
      .sort((a, b) => a.was - b.was),
    end,
  ];
  return (time: number) => {
    const at = anchors.findIndex(({ was }) => was > time);
    const next = anchors.at(at)!;
    const last = anchors.at(at - 1)!;
    if (at < 1) return next.now + time - next.was;
    return time - last.was <= next.was - time
      ? Math.min(last.now + time - last.was, next.now)
      : Math.max(next.now + time - next.was, last.now);
  };
}

/**
 * Where a transcript's captions end if someone trimmed them there: the frame, and the seconds into
 * their file. Captions also make way for another transcript's, which nobody chose.
 */
function trimmedEnd(
  placed: readonly PlacedCaptions[],
  transcriptId: string,
  { clips, fps }: Timeline,
) {
  const pieces = placed.flatMap((item) => {
    const clip = clips.find(({ id }) => id === item.clipId);
    return clip ? [{ clip, captions: item.captions }] : [];
  });
  const last = pieces
    .filter(({ captions }) => captions.transcriptId === transcriptId)
    .toSorted((a, b) => a.clip.start - b.clip.start)
    .at(-1);
  const line = last?.captions.groups.at(-1);
  if (!last || !line || cueOf(line.words.at(-1)!.id)) return null;
  const { start, duration, mediaStart } = last.clip;
  const end = start + duration;
  const inFile = (mediaStart ?? 0) + toSeconds(duration, fps);
  const madeWay = pieces.some(
    ({ clip, captions }) =>
      captions.transcriptId !== transcriptId &&
      lineStarts(clip, captions, fps).includes(end),
  );
  return !madeWay && duration < toFrames(line.end - (mediaStart ?? 0), fps)
    ? { end, inFile }
    : null;
}

/**
 * A transcript's placed captions laid out where its words play in `timeline`: the clips move to
 * hold the lines from their first frame, and the files get the new lines. `files` is empty when
 * the captions already show this layout. Returns null when no captions of this transcript are
 * placed.
 */
export async function followCaptions(
  project: Project,
  transcript: Transcript,
  timeline: Timeline,
  frame: { width: number; height: number; duration: number },
  placedAll: readonly PlacedCaptions[],
  /** The composition's source, which captions with no font take their default from. */
  page: string,
  {
    style,
    layout: settings,
    corrections,
    before,
    previous = timeline,
    replaced,
    rewrite = false,
    keepStylesheets = false,
  }: {
    style?: CaptionStyle;
    layout?: CaptionLayout;
    /** New caption text by word id, over the corrections the captions already hold. */
    corrections?: ReadonlyMap<string, string>;
    /** Clip ids before the edit these captions follow; a captions piece with a new id is its split. */
    before?: ReadonlySet<string>;
    /** The timeline before the edit these captions follow, which may have moved their keyframes. */
    previous?: Timeline;
    /**
     * The words a re-import replaced. Their ids name other words now, so the corrections and
     * transforms kept by those ids go; `cleared` counts the words that had any.
     */
    replaced?: Transcript["words"];
    /** Write the files again even when they show this layout, as hand-edited styling needs. */
    rewrite?: boolean;
    /** Keep the stylesheets someone gave the files. */
    keepStylesheets?: boolean;
  } = {},
): Promise<{
  timeline: Timeline;
  captions: Captions;
  files: FileMutationInput[];
  /** Captions clips whose hosts must take the frame's size, as their files now have it. */
  resized: string[];
  cleared: number;
} | null> {
  const [placed, ...pieces] = placedAll
    .filter((item) => item.captions.transcriptId === transcript.id)
    .toSorted((a, b) => a.start - b.start);
  if (!placed) return null;
  const { fps } = timeline;
  // A duplicated timeline gives each piece of split captions its own file. Every one of them
  // gets the new layout, keeping corrections made in any of them, and its piece follows the
  // words as one clip's pieces do, or it would go on playing the old lines.
  const others = [
    ...new Map(
      pieces
        .filter((piece) => piece.file !== placed.file)
        .map((piece) => [piece.file, piece]),
    ).values(),
  ];
  const cleared = replaced
    ? new Set(
        [placed, ...others].flatMap(({ captions }) => [
          ...captionEdits(captions, { words: replaced }).keys(),
          ...Object.keys(captions.wordTransforms),
        ]),
      ).size
    : 0;
  const edits = replaced
    ? new Map<string, string>()
    : captionEdits(
        {
          groups: [],
          edits: Object.fromEntries([
            ...[...others, placed].flatMap((file) => [
              ...captionEdits(file.captions, transcript),
            ]),
            ...(corrections ?? []),
          ]),
        },
        transcript,
      );
  const view = transcriptView(
    await playedTranscript(project, transcript, timeline.clips),
    timeline,
  );
  const layout = layoutCaptions(
    view,
    style ?? placed.captions.style,
    edits,
    { fps, ...frame },
    replaced ? {} : placed.captions.wordTransforms,
    settings ??
      (replaced
        ? { ...placed.captions.layout, lines: undefined }
        : placed.captions.layout),
  );
  const placement = layout.placement;
  // An edit that opens time inside the captions clip splits it; they follow the words as one clip.
  // A manual split stays: its pieces play the file in step, the first from the first line.
  // A piece left holding only time before the first line or after the last has nothing to show,
  // so it goes.
  const split = new Set<string>();
  const kept = [placed];
  for (const piece of pieces) {
    const start = toFrames(piece.start, fps);
    if (before && !before.has(piece.clipId)) split.add(piece.clipId);
    else if (!placement) kept.push(piece);
    else if (start >= placement.startFrame + placement.durationFrames)
      split.add(piece.clipId);
    else if (start <= placement.startFrame && kept.length === 1)
      split.add(kept.splice(0, 1, piece)[0]!.clipId);
    else kept.push(piece);
  }
  let captionsEnd = placement
    ? placement.startFrame + placement.durationFrames
    : 0;
  const trimmed = replaced
    ? null
    : trimmedEnd(placedAll, transcript.id, previous);
  let fileEnd: { was: number; now: number } | undefined;
  if (placement && trimmed) {
    const spokenEnd = (view: TranscriptView, { duration, fps }: Timeline) =>
      toFrames(
        Math.max(
          ...playedWords(view, edits, toSeconds(duration, fps)).map(
            ({ end }) => end,
          ),
        ),
        fps,
      );
    const after =
      trimmed.end -
      spokenEnd(
        transcriptView(
          await playedTranscript(project, transcript, previous.clips),
          previous,
        ),
        previous,
      );
    // One trimmed into its last word shows it whole again.
    if (after >= 0) {
      const spoken = spokenEnd(view, timeline);
      // A format change snaps the chosen out-point, not the length of the hold.
      const end = sameRate(previous.fps, fps)
        ? spoken + after
        : Math.max(
            spoken,
            Number(nearestFrame(frames(trimmed.end, previous.fps), fps)),
          );
      captionsEnd = Math.min(captionsEnd, end);
      fileEnd = {
        was: trimmed.inFile,
        now: toSeconds(captionsEnd - placement.startFrame, fps),
      };
    }
  }
  // Each piece plays until the next one starts, and the last until the captions end, so a cut
  // and its restore leave every piece as long as it was.
  const spans = new Map(
    placement
      ? kept
          .map((piece, at) => ({
            id: piece.clipId,
            start: at ? toFrames(piece.start, fps) : placement.startFrame,
          }))
          .map((span, at, all) => [
            span.id,
            {
              start: span.start,
              end: all[at + 1]?.start ?? Math.max(span.start + 1, captionsEnd),
            },
          ])
      : [],
  );
  const unchanged =
    !split.size &&
    !replaced &&
    !rewrite &&
    [placed, ...others].every(
      (file) =>
        sameCaptions(layout.captions, file.captions) &&
        sameSize(file.frame, frame),
    ) &&
    kept.every(({ clipId, start, duration, offset }, at) => {
      const span = spans.get(clipId);
      if (!span) return true;
      return (
        Math.abs(start - toSeconds(span.start, fps)) < 0.0005 &&
        Math.abs(duration - toSeconds(span.end - span.start, fps)) < 0.0005 &&
        Math.abs(
          offset -
            (at ? toSeconds(span.start - placement!.startFrame, fps) : 0),
        ) < 0.0005
      );
    });
  const { captions } = layout;
  if (unchanged) return { timeline, captions, files: [], resized: [], cleared };
  const clips = timeline.clips.flatMap((clip) => {
    if (split.has(clip.id)) return [];
    const span = spans.get(clip.id);
    if (!span || !placement) return [clip];
    const mediaStart = canonicalSeconds(
      toSeconds(span.start - placement.startFrame, fps),
    );
    const was = previous.clips.find(({ id }) => id === clip.id);
    const piece = kept.find(({ clipId }) => clipId === clip.id)!;
    const offset = clip.mediaStart ?? 0;
    // Trimming the clip's start moves its keyframes with it, still on the same moments of the file.
    const follow =
      was &&
      clip.keyframes &&
      Bun.deepEquals(
        shiftKeyframes(
          was.keyframes,
          toFrames(offset - (was.mediaStart ?? 0), fps),
        ),
        clip.keyframes,
      ) &&
      followWords(piece.captions, captions, fileEnd);
    return [
      {
        ...clip,
        start: span.start,
        duration: span.end - span.start,
        mediaStart,
        ...(follow && {
          keyframes: retimeKeyframes(clip.keyframes, (frame) =>
            toFrames(follow(offset + toSeconds(frame, fps)) - mediaStart, fps),
          ),
        }),
      },
    ];
  });
  const duration = placement
    ? toSeconds(placement.durationFrames, fps)
    : undefined;
  return {
    // The root keeps its tail after the last clip, as it does when a timeline edit moves the end.
    timeline: { ...timeline, clips, duration: durationAfter(timeline, clips) },
    captions,
    files: (
      await Promise.all(
        [placed, ...others].map((file) =>
          captionsWrite(
            project,
            file,
            { ...layout.captions, font: file.captions.font },
            page,
            duration,
            frame,
            transcript.words,
            keepStylesheets
              ? handStylesheet(file.content, file, page)
              : undefined,
          ),
        ),
      )
    ).filter((file) => file.before !== file.after),
    resized: kept.flatMap((piece) =>
      sameSize(piece.frame, frame) ? [] : [piece.clipId],
    ),
    cleared,
  };
}

/**
 * Rewrites a transcript's placed captions to follow its words where they play now, in the
 * composition `html`, as one write of the composition and the captions files. Returns null when
 * the composition has no readable captions of this transcript.
 */
export async function followTranscript(
  project: Project,
  transcript: Transcript,
  sourceFile: string,
  html: string,
  settings: TimelineSettings,
  options: {
    style?: CaptionStyle;
    replaced?: Transcript["words"];
    layout?: CaptionLayout;
    corrections?: ReadonlyMap<string, string>;
  } = {},
) {
  const { parsed } = await readTimeline(project, sourceFile, html, settings);
  const frame = captionsFrame(parsed, parsed.timeline);
  const { replaced } = options;
  const previous = replaced ? { ...transcript, words: replaced } : transcript;
  const placed = await placedCaptions(
    project,
    sourceFile,
    parsed,
    options.replaced !== undefined,
    [previous],
  );
  const edited = handEdits(
    placed.filter((item) => item.captions.transcriptId === transcript.id),
    await playedTranscript(project, previous, parsed.timeline.clips),
    parsed.timeline,
    { fps: parsed.timeline.fps, ...frame },
    html,
  );
  const followed = await followCaptions(
    project,
    transcript,
    parsed.timeline,
    frame,
    placed,
    html,
    {
      ...options,
      rewrite: edited.length > 0 || !!options.layout || !!options.corrections,
    },
  );
  if (!followed) return null;
  const timeline = separateCaptions(
    followed.timeline,
    placed,
    new Map([[transcript.id, followed.captions]]),
  );
  return {
    /** What was replaced that someone had changed by hand. */
    handEdits: edited,
    html: resizeHosts(
      timeline === parsed.timeline
        ? html
        : patchComposition(parsed, timeline, new Map()),
      followed.resized,
      compositionSize(parsed.root),
    ),
    files: followed.files,
    cleared: followed.cleared,
  };
}

/**
 * Captions that follow a timeline edit of the composition `parsed`, which leaves `timeline`. A
 * transcript's captions follow when the edit changed a clip, track or bus its words could play
 * on, and every track holding them is unlocked with sync lock on, as a ripple would move them.
 * A Script edit's own captions, named in `script.captions`, follow regardless, merging pieces the
 * edit split from the clips `script.before` held.
 *
 * Captions someone changed by hand never follow, as laying them out again would replace those
 * changes, unless only their stylesheet changed, which they keep. `behind` names the files that
 * showed their words where they play until this edit.
 *
 * An edit that gives the picture a new `size` lays every captions file out for it. Captions that
 * can't follow their words keep their lines, and `kept` names the files styled by hand, which
 * stay as they are.
 */
export async function followEdit(
  project: Project,
  transcripts: readonly Transcript[],
  sourceFile: string,
  parsed: ParsedComposition,
  timeline: Timeline,
  {
    script,
    size,
  }: {
    script?: { before: ReadonlySet<string>; captions: ReadonlySet<string> };
    size?: Size;
  } = {},
) {
  const files: FileMutationInput[] = [];
  const resized: string[] = [];
  const kept: string[] = [];
  const behind: string[] = [];
  const result = { timeline, files, resized, kept, behind };
  const own = transcripts.filter(
    (transcript) => transcript.sourceFile === sourceFile,
  );
  if (!own.length && !size) return result;
  // Placed as the edit left them: a ripple shortens or moves the captions clips, and an edit
  // that opens time inside one splits it into pieces that play the same file.
  const byFile = new Map(
    (await placedCaptions(project, sourceFile, parsed, false, own)).map(
      (item) => [item.file, item],
    ),
  );
  const placedIn = ({ clips, fps }: Timeline) =>
    clips.flatMap((clip) => {
      const item =
        clip.kind === "composition" &&
        clip.src !== null &&
        byFile.get(localMediaPath(sourceFile, clip.src) ?? "");
      return item
        ? [
            {
              ...item,
              clipId: clip.id,
              start: toSeconds(clip.start, fps),
              duration: toSeconds(clip.duration, fps),
              offset: clip.mediaStart ?? 0,
            },
          ]
        : [];
    });
  const placed = placedIn(timeline);
  if (!placed.length) return result;
  // The versions a captions clip isn't showing need the new size too, before it shows them.
  if (size)
    for (const item of placed)
      for (const { src } of timeline.clips.find(({ id }) => id === item.clipId)!
        .versions ?? []) {
        const file = localMediaPath(sourceFile, src);
        if (!file || byFile.has(file)) continue;
        // A version that is not captions, or can't be read back, has no lines to lay out.
        const version = await readSource(project, file)
          .then(({ version, content }) => {
            const read = readCaptionsAt(version, content, file);
            return read && { ...item, file, version, content, ...read };
          })
          .catch(() => null);
        if (version) byFile.set(file, version);
      }
  const authored = size
    ? new Set(
        [...byFile.values()].flatMap((item) =>
          writtenByCutroom(item.content, item, parsed.html) ? [] : [item.file],
        ),
      )
    : undefined;
  const frameOf = (timeline: Timeline) => ({
    fps: timeline.fps,
    ...captionsFrame(parsed, timeline),
  });
  const laidOut = new Map<string, Captions>();
  for (const transcript of own) {
    const captions = placed.filter(
      (item) => item.captions.transcriptId === transcript.id,
    );
    if (!captions.length) continue;
    const scripted = captions.some(({ clipId }) =>
      script?.captions.has(clipId),
    );
    const played = await playedTranscript(project, transcript, [
      ...parsed.timeline.clips,
      ...timeline.clips,
    ]);
    // The clips playing the file and the sound linked to them, which can carry its words, each with
    // whether its track and bus let it be seen and heard.
    const plays = ({ clips, ...mixed }: Timeline) => {
      const mix = trackMix(mixed);
      const ofFile = new Set(
        clips.filter((clip) => {
          const path = clip.src && localMediaPath(sourceFile, clip.src);
          return path && (played.files.get(path) ?? path) === played.mediaPath;
        }),
      );
      const links = new Set([...ofFile].flatMap(({ link }) => link ?? []));
      return clips.flatMap((clip) => {
        return ofFile.has(clip) ||
          (isAudioKind(clip.kind) && clip.link && links.has(clip.link))
          ? [
              {
                clip,
                hidden: mixHides(mix, clip),
                silent: mixSilences(mix, clip),
              },
            ]
          : [];
      });
    };
    const playing = plays(timeline);
    if (
      !scripted &&
      (size ? !playing.length : Bun.deepEquals(plays(parsed.timeline), playing))
    )
      continue;
    const edited = handEdits(
      captions,
      played,
      parsed.timeline,
      frameOf(parsed.timeline),
      parsed.html,
    );
    const keepStylesheets =
      edited.length > 0 &&
      !size &&
      !edited.includes("lines") &&
      captions.every(
        (item) =>
          writtenByCutroom(item.content, item, parsed.html) ||
          handStylesheet(item.content, item, parsed.html) !== undefined,
      );
    if (edited.length && !keepStylesheets) {
      const inStep = (timeline: Timeline) =>
        !outOfStep(
          placedIn(timeline).filter(
            (item) => item.captions.transcriptId === transcript.id,
          ),
          transcriptView(played, timeline),
          captionEdits(captions[0]!.captions, transcript),
          frameOf(timeline),
        );
      if (
        !captions.some(({ file }) => authored?.has(file)) &&
        inStep(parsed.timeline) &&
        !inStep(timeline)
      )
        behind.push(...new Set(captions.map(({ file }) => file)));
      continue;
    }
    const held = new Set(
      captions.map(
        ({ clipId }) => timeline.clips.find(({ id }) => id === clipId)!.track,
      ),
    );
    if (
      !scripted &&
      timeline.tracks.some(
        (track) => held.has(track.index) && (track.locked || !track.syncLock),
      )
    )
      continue;
    const followed = await followCaptions(
      project,
      transcript,
      result.timeline,
      { ...captionsFrame(parsed, result.timeline), ...size },
      captions,
      parsed.html,
      {
        before: scripted ? script?.before : undefined,
        previous: parsed.timeline,
        keepStylesheets,
      },
    );
    if (!followed) continue;
    result.timeline = followed.timeline;
    laidOut.set(transcript.id, followed.captions);
    files.push(...followed.files);
    resized.push(...followed.resized);
  }
  result.timeline = separateCaptions(result.timeline, placed, laidOut);
  if (!size) return result;
  const written = new Set(files.map(({ sourceFile }) => sourceFile));
  for (const item of byFile.values()) {
    if (written.has(item.file) || sameSize(item.frame, size)) continue;
    if (authored?.has(item.file)) {
      kept.push(item.file);
      continue;
    }
    files.push(
      await captionsWrite(
        project,
        item,
        item.captions,
        parsed.html,
        item.fileDuration,
        size,
      ),
    );
    resized.push(
      ...placed.flatMap(({ file, clipId }) =>
        file === item.file ? [clipId] : [],
      ),
    );
  }
  return result;
}

/** A new captions file beside `sourceFile`, `compositions/captions.html` unless that is taken. */
export async function createCaptionsFile(
  store: ProjectStore,
  project: Project,
  sourceFile: string,
  html: (id: string) => string,
) {
  const folder = posix.dirname(sourceFile);
  const id = (path: string) => posix.basename(path, ".html");
  const file = await store.createFile(
    project,
    Array.from({ length: 99 }, (_, index) =>
      posix.join(
        folder,
        "compositions",
        `${index ? `captions-${index + 1}` : "captions"}.html`,
      ),
    ),
    (path) => html(id(path)),
  );
  if (!file)
    throw new HttpError(
      409,
      "Too many captions files. Remove unused ones from compositions/.",
    );
  return { id: id(file), file };
}
