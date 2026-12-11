import {
  tightenFrames,
  type Transcript,
  type TranscriptWord,
} from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import {
  apply,
  clipEnd,
  mergeRanges,
  rangeTracks,
  toSeconds,
  trackLabel,
} from "../../shared/timeline/apply";
import { resolveClip } from "../../shared/timeline/clipTiming";
import { clipName } from "../../shared/timeline/labels";
import {
  decimalFraction,
  firstFrame,
  frames,
  nearestFrame,
  positionAtSource,
  secondsAtSource,
  secondsOf,
  sourceAt,
  sourceSeconds,
  subtract,
} from "../../shared/timeline/piece";
import type { ExactTime, SourceTime } from "../../shared/timeline/piece";
import { CommandSchema, isAudioKind } from "../../shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  CutMark,
  Fps,
  Timeline,
} from "../../shared/timeline/schema";
import { TimelineError } from "../../shared/timeline/errors";
import { hasRamp } from "../../shared/timeline/speed";
import { formatTimecode } from "../../shared/timeline/timecode";
import { mixHides, mixSilences, trackMix } from "../../shared/timeline/tracks";
import type { Levels } from "../media/levels";
import type { CutEdge, CutNote } from "./cutNotes";

const round = (number: number) => Math.round(number * 1_000_000) / 1_000_000;

/** The frame nearest where a source time plays on a clip's line, whether or not the clip reaches it. */
const frameOn = (clip: Clip, source: number, fps: Fps) =>
  Number(nearestFrame(positionAtSource(resolveClip(clip, fps), source), fps));

const middle = (word: TranscriptWord) => (word.start + word.end) / 2;

/**
 * A transcript with the file each name its timeline's clips use plays, by the path it owns, so a
 * clip that plays a file through a link plays the same file.
 */
export type PlayedTranscript = Transcript & {
  files: ReadonlyMap<string, string>;
};

/** The file a clip plays, by the path it owns. */
const fileOf = (clip: Clip, transcript: PlayedTranscript) => {
  const path =
    clip.src === null ? null : localMediaPath(transcript.sourceFile, clip.src);
  return path === null ? null : (transcript.files.get(path) ?? path);
};

const ofTranscriptFile = (clip: Clip, transcript: PlayedTranscript) =>
  fileOf(clip, transcript) === transcript.mediaPath;

/** Floats order times; two within a microsecond are ordered by their exact values, so rounding never decides. */
const NEAR = 1e-6;
const sign = (time: ExactTime) => (time.n < 0n ? -1 : time.n > 0n ? 1 : 0);

/** Below zero when a source time comes before `seconds`, such as a word's midpoint. */
const sourceVs = (time: SourceTime, seconds: number) => {
  const float = sourceSeconds(time) - seconds;
  return typeof time === "number" || Math.abs(float) > NEAR
    ? float
    : sign(subtract(time, decimalFraction(seconds)));
};

/** Words in source order, keeping their index in the transcript. */
const inSourceOrder = (transcript: Transcript) =>
  transcript.words
    .map((word, index) => ({ word, index }))
    .sort((a, b) => a.word.start - b.word.start);

/**
 * Where each of a transcript's words plays on the timeline. Every piece of the transcript's file
 * counts, however it got there. A word plays wherever a piece plays its midpoint, earliest first,
 * and is cut when no piece does.
 *
 * `shown` is the place the script shows each word. A word that plays at several places, such as
 * one a cold open repeats, shows at the soonest one at or after the word before it, so the script
 * reads on through the take; with none after, at its earliest.
 */
function wordPlaces(transcript: PlayedTranscript, timeline: Timeline) {
  const { fps } = timeline;
  // A disabled track plays nothing; a muted or soloed-out one plays no sound.
  const mix = trackMix(timeline);
  const ofFile = timeline.clips.filter(
    (clip) =>
      clip.enabled &&
      !mixHides(mix, clip) &&
      (clip.kind === "video" || isAudioKind(clip.kind)) &&
      clip.mediaStart !== null &&
      ofTranscriptFile(clip, transcript),
  );
  // Words are heard where the file's sound plays and the mix lets it through. A muted picture
  // plays them only when the file is heard nowhere, as when a separate recording carries it.
  const heard = ofFile.filter(
    (clip) => clip.hasAudio && !mixSilences(mix, clip),
  );
  const pieces = (heard.length ? heard : ofFile)
    .map((clip) => {
      const line = resolveClip(clip, fps);
      const start = frames(clip.start, fps);
      const end = frames(clip.start + clip.duration, fps);
      const source = { from: sourceAt(line, start), to: sourceAt(line, end) };
      return {
        clip,
        line,
        source,
        from: sourceSeconds(source.from),
        to: sourceSeconds(source.to),
        start: secondsOf(start),
        end: secondsOf(end),
      };
    })
    .sort((a, b) => a.from - b.from);
  type Placed = (typeof pieces)[number];
  // Sweep the words by midpoint, keeping the pieces whose source spans it.
  const order = transcript.words
    .map((word, index) => ({ at: middle(word), index }))
    .sort((a, b) => a.at - b.at);
  type Playing = { piece: Placed; source: number; time: number };
  const playing = transcript.words.map(() => [] as Playing[]);
  const later = (a: Playing, b: Playing) => {
    const float = a.time - b.time;
    return Math.abs(float) > NEAR
      ? float
      : sign(
          subtract(
            positionAtSource(a.piece.line, a.source),
            positionAtSource(b.piece.line, b.source),
          ),
        );
  };
  const spanning: Placed[] = [];
  let next = 0;
  for (const { at, index } of order) {
    while (next < pieces.length && sourceVs(pieces[next]!.source.from, at) <= 0)
      spanning.push(pieces[next++]!);
    for (let item = spanning.length - 1; item >= 0; item--) {
      const piece = spanning[item]!;
      if (sourceVs(piece.source.to, at) <= 0) {
        spanning.splice(item, 1);
        continue;
      }
      playing[index]!.push({
        piece,
        source: at,
        time: secondsAtSource(piece.line, at),
      });
    }
    playing[index]!.sort(later);
  }
  const places = playing.map((word) => word.map(({ piece }) => piece));
  const shown: (Placed | undefined)[] = [];
  let previous: Playing | undefined;
  for (const { index } of inSourceOrder(transcript)) {
    const place =
      playing[index]!.find(
        (place) => !previous || later(place, previous) >= 0,
      ) ?? playing[index]![0];
    if (place) previous = place;
    shown[index] = place?.piece;
  }
  // Pieces that play straight on from one another, as a razor leaves them.
  const byStart = new Map(
    pieces.map((piece) => [`${piece.clip.track}:${piece.clip.start}`, piece]),
  );
  const playsOnInto = new Map<Placed, Placed>();
  const playsOnFrom = new Map<Placed, Placed>();
  for (const piece of pieces) {
    const after = byStart.get(
      `${piece.clip.track}:${piece.clip.start + piece.clip.duration}`,
    );
    if (!after || Math.abs(after.from - piece.to) > NEAR) continue;
    playsOnInto.set(piece, after);
    playsOnFrom.set(after, piece);
  }
  /**
   * Where a source time plays, in timeline seconds: in a piece, or the pieces it plays straight
   * on through, so a word a razor splits keeps its own times.
   */
  const at = (piece: Placed, source: number) => {
    let playing = piece;
    while (source < playing.from && playsOnFrom.has(playing))
      playing = playsOnFrom.get(playing)!;
    while (source > playing.to && playsOnInto.has(playing))
      playing = playsOnInto.get(playing)!;
    return round(
      Math.min(
        playing.end,
        Math.max(playing.start, secondsAtSource(playing.line, source)),
      ),
    );
  };
  /** The frames a piece plays along with the pieces it plays straight on through. */
  const reach = (piece: Placed) => {
    let first = piece;
    let last = piece;
    while (playsOnFrom.has(first)) first = playsOnFrom.get(first)!;
    while (playsOnInto.has(last)) last = playsOnInto.get(last)!;
    return {
      start: first.clip.start,
      end: last.clip.start + last.clip.duration,
    };
  };
  /** The frame nearest where a source time plays in a piece. */
  const frameAt = (piece: Placed, source: number) =>
    Math.min(
      piece.clip.start + piece.clip.duration,
      Math.max(
        piece.clip.start,
        Number(nearestFrame(positionAtSource(piece.line, source), fps)),
      ),
    );
  return { pieces, places, shown, at, frameAt, reach };
}

type Places = ReturnType<typeof wordPlaces>;
type Placed = Places["pieces"][number];

const WORDS_LIMIT = 60;

/**
 * Where a ripple delete of `ranges` (in `before`'s frames) leaves review marks: one per merged
 * range, at its start less the ranges closed before it, with the frames it removed and the
 * script words it cut. A word is cut by a range wherever its midpoint plays in it, so a word a
 * cold open repeats is named at both cuts, and picture and sound playing it together name it once.
 */
export function cutMarks(
  ranges: readonly { from: number; to: number }[],
  before: Timeline,
  transcripts: readonly PlayedTranscript[],
): CutMark[] {
  const merged = mergeRanges(
    ranges.map(
      ({ from, to }) => [from, Math.min(to, before.duration)] as const,
    ),
  ).filter(([from, to]) => to > from);
  const seconds = merged.map(([from, to]) => [
    toSeconds(from, before.fps),
    toSeconds(to, before.fps),
  ]);
  const cut = merged.map(() => new Map<TranscriptWord, number>());
  // Speech on a track the ripple leaves alone still plays.
  const tracks = rangeTracks(before, true);
  for (const transcript of transcripts) {
    const { places } = wordPlaces(transcript, before);
    transcript.words.forEach((word, index) => {
      for (const piece of places[index]!) {
        if (!tracks.has(piece.clip.track)) continue;
        const at = secondsAtSource(piece.line, middle(word));
        const range = seconds.findIndex(
          ([from, to]) => at >= from! && at < to!,
        );
        if (range >= 0 && !cut[range]!.has(word)) cut[range]!.set(word, at);
      }
    });
  }
  let closed = 0;
  return merged.map(([from, to], index) => {
    const frame = from - closed;
    closed += to - from;
    const texts = [...cut[index]!]
      .toSorted(([, a], [, b]) => a - b)
      .map(([word]) => word.text.trim())
      .filter(Boolean);
    let words = texts[0]?.slice(0, WORDS_LIMIT) ?? "";
    for (const text of texts.slice(1)) {
      if (words.length + 1 + text.length > WORDS_LIMIT) break;
      words += ` ${text}`;
    }
    if (words && words !== texts.join(" ")) words += "…";
    return { frame, length: to - from, ...(words && { words }) };
  });
}

/** A transcript's words as the timeline plays them, each at the place the script shows it. */
export function transcriptView(
  transcript: PlayedTranscript,
  timeline: Timeline,
) {
  const { pieces, shown, at } = wordPlaces(transcript, timeline);
  const words = transcript.words.map((word, index) => {
    const piece = shown[index];
    if (!piece)
      return { ...word, cut: true, timelineStart: null, timelineEnd: null };
    return {
      ...word,
      cut: false,
      timelineStart: at(piece, word.start),
      timelineEnd: at(piece, word.end),
    };
  });
  // Pieces stacked at one place, such as a picture and its sound, play that stretch once.
  let duration = 0;
  let reached = -Infinity;
  for (const piece of pieces.toSorted((a, b) => a.start - b.start)) {
    duration += Math.max(0, piece.end - Math.max(piece.start, reached));
    reached = Math.max(reached, piece.end);
  }
  const { files: _files, ...stored } = transcript;
  return {
    ...stored,
    start: pieces.length
      ? Math.min(...pieces.map((piece) => piece.start))
      : null,
    words,
    duration: round(duration),
  };
}

/** How far from a word boundary a cut's edge looks for quiet, the window it listens to, and how much quieter counts. */
const QUIET_REACH = 0.12;
const QUIET_WINDOW = 0.01;
const QUIET_DB = 3;

/** The sound around each frame of a piece, as source seconds and the peak over `QUIET_WINDOW`. */
function frameLevels(piece: Placed, fps: Fps, levels: Levels, frame: number) {
  // A constant speed plays source in step with frames, which spares an exact lookup per frame.
  const base = sourceSeconds(sourceAt(piece.line, frames(frame, fps)));
  const { line } = piece.line;
  const perFrame =
    line.kind === "exact" ? (secondsOf(line.rate) * fps.den) / fps.num : null;
  return (at: number) => {
    const source =
      perFrame === null
        ? sourceSeconds(sourceAt(piece.line, frames(at, fps)))
        : base + perFrame * (at - frame);
    return {
      source,
      db: levels.peak(source - QUIET_WINDOW / 2, source + QUIET_WINDOW / 2),
    };
  };
}

/**
 * Of candidate positions in order, `origin` when it is about as quiet as the quietest; otherwise
 * the middle of the run of about-as-quiet positions nearest it.
 */
function quietest(
  candidates: readonly { at: number; db: number }[],
  origin: number,
  originDb: number,
) {
  if (!candidates.length) return origin;
  const floor = Math.min(...candidates.map(({ db }) => db)) + QUIET_DB;
  if (originDb <= floor) return origin;
  let best: typeof candidates = [];
  let current: (typeof candidates)[number][] = [];
  const distance = (group: typeof candidates) =>
    Math.min(...group.map(({ at }) => Math.abs(at - origin)));
  for (const candidate of [...candidates, undefined]) {
    if (
      candidate &&
      candidate.db <= floor &&
      (!current.length || candidate.at === current.at(-1)!.at + 1)
    ) {
      current.push(candidate);
      continue;
    }
    if (current.length && (!best.length || distance(current) < distance(best)))
      best = current;
    current = candidate && candidate.db <= floor ? [candidate] : [];
  }
  return best[Math.floor((best.length - 1) / 2)]!.at;
}

/**
 * A cut edge's frame, moved off sound: where the word boundary at `boundary` (source seconds)
 * lands on sound, the edge goes to the quietest frame within `QUIET_REACH` of it, by
 * `quietest`. The edge stays after the midpoint `after` and at or before `upTo`, so each
 * word on either side keeps or loses its midpoint as the boundary had it, and on frames `within`.
 */
function quietEdge(
  piece: Placed,
  fps: Fps,
  levels: Levels,
  frame: number,
  boundary: number,
  { after, upTo }: { after: number; upTo: number },
  within: [number, number],
) {
  const levelAt = frameLevels(piece, fps, levels, frame);
  const reach = Math.ceil((QUIET_REACH * fps.num) / fps.den) + 1;
  const candidates = Array.from({ length: reach * 2 + 1 }, (_, index) => {
    const at = frame - reach + index;
    return { at, ...levelAt(at) };
  }).filter(
    ({ at, source }) =>
      at >= within[0] &&
      at <= within[1] &&
      Math.abs(source - boundary) <= QUIET_REACH &&
      source > after &&
      source <= upTo,
  );
  return quietest(candidates, frame, levelAt(frame).db);
}

/**
 * The frame on a piece's line where a cut of \`word\` leaves its edge facing \`kept\`, the word
 * across the pause from it: the word's own time, moved to quiet as a cut moves it, whether or not
 * the piece reaches that frame.
 */
function cutEdge(
  piece: Placed,
  fps: Fps,
  word: TranscriptWord,
  kept: TranscriptWord,
  levels: Levels | undefined,
) {
  const keptLater = middle(kept) > middle(word);
  const boundary = keptLater ? word.end : word.start;
  const frame = Number(
    nearestFrame(positionAtSource(piece.line, boundary), fps),
  );
  if (!levels) return frame;
  return quietEdge(
    piece,
    fps,
    levels,
    frame,
    boundary,
    keptLater
      ? { after: middle(word), upTo: middle(kept) }
      : { after: middle(kept), upTo: middle(word) },
    [-Infinity, Infinity],
  );
}

const leftAlone = (timeline: Timeline, track: number, change: string) =>
  `${trackLabel(timeline, track)} is locked, or has auto-select and sync lock off, so a ripple delete leaves it alone. Change that to ${change}.`;

function scriptRanges(
  transcript: PlayedTranscript,
  timeline: Timeline,
  ranges: { from: number; to: number }[],
): CommandInput[] {
  if (!ranges.length) return [];
  const { fps } = timeline;
  const spans = (clips: Clip[]) =>
    mergeRanges(clips.map((clip) => [clip.start, clipEnd(clip)] as const));
  // Where a ripple cut closed up a clip: the frame its next piece starts on, and the frames of
  // source skipped there.
  const seams = (clips: Clip[]) => {
    const starts = new Map(
      clips.map((clip) => [`${clip.track}:${clip.start}`, clip]),
    );
    return new Map(
      clips.flatMap((before) => {
        const after = starts.get(`${before.track}:${clipEnd(before)}`);
        if (!after || before.mediaStart === null || after.mediaStart === null)
          return [];
        const end = sourceAt(
          resolveClip(before, fps),
          frames(clipEnd(before), fps),
        );
        const skipped = after.start - frameOn(after, sourceSeconds(end), fps);
        return skipped > 0 ? [[after.start, skipped] as const] : [];
      }),
    );
  };
  const takeClips = timeline.clips.filter((clip) =>
    ofTranscriptFile(clip, transcript),
  );
  const takeSpans = spans(takeClips);
  const takeSeams = seams(takeClips);
  const takeFrames =
    takeSpans.reduce((sum, [from, to]) => sum + to - from, 0) +
    [...takeSeams.values()].reduce((sum, skipped) => sum + skipped, 0);
  // A file whose picture plays over most of the take, counting what earlier cuts took out of
  // both, was recorded alongside it, as a screen recording or a second camera is, so it cuts in
  // sync with the words like the take itself.
  const pictures = timeline.clips.filter(({ kind }) => kind === "video");
  const alongside = new Set(
    [...new Set(pictures.map((clip) => fileOf(clip, transcript)))].filter(
      (file) => {
        if (file === null) return false;
        const clips = pictures.filter(
          (clip) => fileOf(clip, transcript) === file,
        );
        const overlap = spans(clips).reduce(
          (sum, [from, to]) =>
            sum +
            takeSpans.reduce(
              (covered, [start, end]) =>
                covered +
                Math.max(0, Math.min(to, end) - Math.max(from, start)),
              0,
            ),
          0,
        );
        const cut = [...seams(clips).keys()].reduce(
          (sum, frame) => sum + (takeSeams.get(frame) ?? 0),
          0,
        );
        return (overlap + cut) * 2 > takeFrames;
      },
    ),
  );
  const take = timeline.clips.filter(
    (clip) =>
      ofTranscriptFile(clip, transcript) ||
      alongside.has(fileOf(clip, transcript)),
  );
  const takeIds = new Set(take.map(({ id }) => id));
  const takeLinks = new Set(take.flatMap(({ link }) => (link ? [link] : [])));
  const tracks = rangeTracks(timeline, true);
  const shortenThrough = timeline.clips
    .filter(
      (clip) =>
        tracks.has(clip.track) &&
        (clip.kind === "video" || isAudioKind(clip.kind)) &&
        !takeIds.has(clip.id) &&
        (clip.link === null || !takeLinks.has(clip.link)) &&
        !hasRamp(clip),
    )
    .map(({ id }) => id);
  return [
    {
      type: "removeRanges",
      ranges: ranges.map(({ from, to }) => ({ from, to })),
      ripple: true,
      ...(shortenThrough.length && { shortenThrough }),
    },
  ];
}

/**
 * A Script cut as one ripple `removeRanges` over every stretch of the timeline that plays the
 * selected words, each range as this timeline has it.
 *
 * The words go as stretches of source: each run of selected words between kept ones, from the
 * first one's start to the last one's end. The pause between a run and a word already cut goes
 * with it where a piece plays it from that word's own cut edge, so words cut one at a time leave
 * no sliver between them. A piece that starts or ends partway into the pause keeps what it plays
 * of it, since Restore could not tell where that edge was. Every piece of the file that
 * plays any of a stretch loses that part, so a word a cold open repeats leaves both places, and a
 * razor inside a word or a pause leaves none of it behind. Selected words already cut change
 * nothing.
 *
 * `removed` is each range in frames, as the timeline is before the cut, with the ids of the words
 * it takes; `also` marks one the script shows none of these words in, such as the cold open's copy.
 */
export function cutCommands(
  transcript: PlayedTranscript,
  timeline: Timeline,
  wordIds: ReadonlySet<string>,
  levels?: Levels,
) {
  const { fps } = timeline;
  const { pieces, places, shown, frameAt, reach } = wordPlaces(
    transcript,
    timeline,
  );
  const tracks = rangeTracks(timeline, true);
  /** Selected words that play together, in source time, with the words either side. */
  type Run = {
    from: number;
    to: number;
    words: TranscriptWord[];
    shown: number[];
    before?: TranscriptWord;
    after?: TranscriptWord;
    /** The word beside the run on that side, when it is already cut. */
    cutBefore?: TranscriptWord;
    cutAfter?: TranscriptWord;
  };
  const runs: Run[] = [];
  let run: Run | undefined;
  let cutBefore: TranscriptWord | undefined;
  let previous: TranscriptWord | undefined;
  for (const { word, index } of inSourceOrder(transcript)) {
    const cut = !places[index]!.length;
    if (!wordIds.has(word.id)) {
      if (run) {
        run.after = word;
        if (cut) {
          run.to = Math.max(run.to, word.start);
          run.cutAfter = word;
        }
      }
      run = undefined;
      cutBefore = cut ? word : undefined;
      previous = word;
      continue;
    }
    if (!run) {
      run = {
        from: cutBefore?.end ?? word.start,
        to: word.end,
        words: [],
        shown: [],
        before: previous,
        cutBefore,
      };
      runs.push(run);
    }
    run.to = Math.max(run.to, word.end);
    run.words.push(word);
    run.shown.push(index);
    cutBefore = cut ? word : undefined;
    previous = word;
  }
  type Range = { from: number; to: number; also: boolean; words: Set<string> };
  /**
   * A run's frames in a piece. Beside a cut word, the edge goes to where a cut of that word left
   * the piece, or stays at the run's own word when the piece's edge lies partway into the pause.
   * Quiet never moves an edge onto the piece's own first or last frame, which would erase it.
   * Razors are not edges: the pieces a razor leaves count as one.
   */
  const edges = (piece: Placed, run: Run, quiet?: Levels) => {
    const start = piece.clip.start;
    const end = start + piece.clip.duration;
    const whole = reach(piece);
    const first = run.words[0]!;
    const last = run.words.at(-1)!;
    const midpoint = (word: TranscriptWord | undefined, or: number) =>
      word ? middle(word) : or;
    const own = (
      boundary: number,
      reaches: boolean,
      bounds: { after: number; upTo: number },
    ) => {
      const frame = frameAt(piece, boundary);
      if (!quiet || !reaches) return frame;
      const moved = quietEdge(piece, fps, quiet, frame, boundary, bounds, [
        start,
        end,
      ]);
      return (moved === whole.start || moved === whole.end) && moved !== frame
        ? frame
        : moved;
    };
    const before =
      run.cutBefore && cutEdge(piece, fps, run.cutBefore, first, quiet);
    const after =
      run.cutAfter && cutEdge(piece, fps, run.cutAfter, last, quiet);
    return {
      from:
        before !== undefined && before >= whole.start
          ? Math.min(end, Math.max(start, before))
          : own(first.start, piece.from < first.start - NEAR, {
              after: midpoint(run.before, -Infinity),
              upTo: middle(first),
            }),
      to:
        after !== undefined && after <= whole.end
          ? Math.max(start, Math.min(end, after))
          : own(last.end, piece.to > last.end + NEAR, {
              after: middle(last),
              upTo: midpoint(run.after, Infinity),
            }),
    };
  };
  const stretches = runs.flatMap((run) =>
    pieces
      .filter((piece) => piece.from < run.to && piece.to > run.from)
      .map((piece) => ({
        piece,
        run,
        ...edges(piece, run),
        also: !run.shown.some((index) => shown[index] === piece),
      }))
      .filter(({ from, to }) => to > from),
  );
  const merge = (list: typeof stretches) => {
    const ranges: Range[] = [];
    for (const stretch of list.toSorted((a, b) => a.from - b.from)) {
      const last = ranges.at(-1);
      if (last && stretch.from <= last.to) {
        last.to = Math.max(last.to, stretch.to);
        last.also &&= stretch.also;
        for (const word of stretch.run.words) last.words.add(word.id);
      } else if (stretch.to > stretch.from) {
        const { from, to, also, run } = stretch;
        ranges.push({
          from,
          to,
          also,
          words: new Set(run.words.map(({ id }) => id)),
        });
      }
    }
    return ranges;
  };
  // Kept words are checked against the cut their own times make; quiet edges then move within
  // the words' midpoints, and are used only if every word is still cut or kept as it was.
  const timed = merge(stretches);
  const quiet =
    levels &&
    merge(
      stretches.map((stretch) => ({
        ...stretch,
        ...edges(stretch.piece, stretch.run, levels),
      })),
    );
  const keepsScript = (ranges: Range[]) => {
    const seconds = ranges.map(({ from, to }) => ({
      from: secondsOf(frames(from, fps)),
      to: secondsOf(frames(to, fps)),
    }));
    /** Whether a time is cut, or null when it is too close to an edge to call either way. */
    const cutAt = (at: number) => {
      let low = 0;
      let high = seconds.length;
      while (low < high) {
        const half = (low + high) >> 1;
        if (seconds[half]!.from <= at + NEAR) low = half + 1;
        else high = half;
      }
      const range = seconds[low - 1];
      const next = seconds[low];
      if (
        (range &&
          (Math.abs(at - range.from) <= NEAR ||
            Math.abs(at - range.to) <= NEAR)) ||
        (next && Math.abs(at - next.from) <= NEAR)
      )
        return null;
      return !!range && at < range.to;
    };
    return transcript.words.every((word, index) =>
      places[index]!.every(
        (piece) =>
          cutAt(secondsAtSource(piece.line, middle(word))) ===
          wordIds.has(word.id),
      ),
    );
  };
  const removed = quiet && keepsScript(quiet) ? quiet : timed;
  // The cut takes each piece's linked picture or sound with it. A clip refuses the cuts a razor
  // or ripple delete would refuse it for: inside it, or all of it. Say why, not the ripple's reason.
  for (const { clip: cut } of new Set(stretches.map(({ piece }) => piece)))
    for (const clip of timeline.clips.filter(
      (clip) => clip === cut || (cut.link !== null && clip.link === cut.link),
    )) {
      if (!tracks.has(clip.track))
        throw new HttpError(
          422,
          leftAlone(timeline, clip.track, "cut these words"),
        );
      const end = clip.start + clip.duration;
      for (const { from, to } of removed) {
        const refused =
          clip.start < from && end > to
            ? clip.sourceRestrictions?.copy
            : clip.start >= from && end <= to
              ? clip.sourceRestrictions?.remove
              : undefined;
        if (refused) throw new HttpError(422, refused);
      }
    }
  // A kept word that shares a frame with a cut stretch would lose some of its sound. Only one
  // within a frame of a cut can, so only those take exact frames.
  const frame = secondsOf(frames(1, timeline.fps));
  const near = timed.map(({ from, to }) => ({
    from: secondsOf(frames(from, timeline.fps)) - frame,
    to: secondsOf(frames(to, timeline.fps)) + frame,
  }));
  const cutPieces = [...new Set(stretches.map(({ piece }) => piece))];
  for (const [index, word] of transcript.words.entries()) {
    if (wordIds.has(word.id) || !places[index]!.length) continue;
    // Any piece the cut changes, as well as the ones that count the word as playing.
    for (const piece of new Set([
      ...places[index]!,
      ...cutPieces.filter(
        (piece) => piece.from < word.end && piece.to > word.start,
      ),
    ])) {
      const start = secondsAtSource(piece.line, word.start);
      const end = secondsAtSource(piece.line, word.end);
      if (!near.some((range) => start < range.to && end > range.from)) continue;
      const from = frameAt(piece, word.start);
      const to = frameAt(piece, word.end);
      if (timed.some((range) => from < range.to && to > range.from))
        throw new HttpError(
          422,
          `Cut would remove audio from the kept word "${word.text}". Select the overlapping words together.`,
        );
    }
  }
  const commands = scriptRanges(transcript, timeline, removed);
  return { commands, removed };
}

/**
 * Pause tightening as one ripple `removeRanges`: every pause longer than `leave` seconds, between
 * two neighbouring placed words as the timeline plays them, loses whole frames until `leave` is
 * left within a frame, from its middle, so the silence it keeps sits evenly either side. With
 * `wordIds`, only the pauses between two of those words. Two words whose stretch holds the
 * midpoint of another word that plays, such as a sentence moved between them, have no pause.
 * Where an edge lands on sound, the stretch slides whole to the quietest place in the pause.
 * Tightening again changes nothing.
 */
export function tightenCommands(
  transcript: PlayedTranscript,
  timeline: Timeline,
  leave: number,
  wordIds?: ReadonlySet<string>,
  levels?: Levels,
) {
  const { fps } = timeline;
  const rate = fps.num / fps.den;
  const { places, shown, at } = wordPlaces(transcript, timeline);
  const placed = transcript.words.flatMap((word, index) => {
    const piece = shown[index];
    return piece
      ? [
          {
            word,
            piece,
            start: at(piece, word.start),
            end: at(piece, word.end),
          },
        ]
      : [];
  });
  // Where every word plays its midpoint: a pause has none inside it.
  const midpoints = transcript.words
    .flatMap((word, index) =>
      places[index]!.map((piece) => secondsAtSource(piece.line, middle(word))),
    )
    .sort((a, b) => a - b);
  const holdsMidpoint = (from: number, to: number) => {
    let low = 0;
    let high = midpoints.length;
    while (low < high) {
      const half = (low + high) >> 1;
      if (midpoints[half]! <= from + NEAR) low = half + 1;
      else high = half;
    }
    return low < midpoints.length && midpoints[low]! < to - NEAR;
  };
  const reach = Math.floor(QUIET_REACH * rate);
  const candidates: { from: number; to: number; clips: Clip[] }[] = [];
  for (const [index, before] of placed.entries()) {
    const after = placed[index + 1];
    if (!after) break;
    if (wordIds && !(wordIds.has(before.word.id) && wordIds.has(after.word.id)))
      continue;
    const pause = after.start - before.end;
    const count = tightenFrames(pause, leave, rate);
    if (count <= 0 || holdsMidpoint(before.end, after.start)) continue;
    const from = Math.round((before.end + (pause - count / rate) / 2) * rate);
    // Sliding whole, not edge by edge, keeps `leave` exact, so tightening again changes nothing.
    let slide = 0;
    if (levels) {
      const level = (piece: Placed, frame: number) =>
        frame >= piece.clip.start &&
        frame <= piece.clip.start + piece.clip.duration
          ? frameLevels(piece, fps, levels, frame)
          : null;
      const left = level(before.piece, from) ?? level(after.piece, from);
      const right =
        level(after.piece, from + count) ?? level(before.piece, from + count);
      const db = (offset: number) =>
        Math.max(
          left?.(from + offset).db ?? -Infinity,
          right?.(from + count + offset).db ?? -Infinity,
        );
      const lowest = Math.max(
        -reach,
        Math.ceil(before.end * rate - NEAR) - from,
      );
      const highest = Math.min(
        reach,
        Math.floor(after.start * rate + NEAR) - from - count,
      );
      const offsets = Array.from(
        { length: Math.max(0, highest - lowest + 1) },
        (_, step) => ({ at: lowest + step, db: db(lowest + step) }),
      );
      slide = quietest(offsets, 0, db(0));
    }
    candidates.push({
      from: from + slide,
      to: from + slide + count,
      clips: [before.piece.clip, after.piece.clip],
    });
  }
  // Words play in source order, but a moved passage plays them out of timeline order.
  type Range = { from: number; to: number; also: boolean };
  const removed: Range[] = [];
  const tracks = rangeTracks(timeline, true);
  for (const { from, to, clips } of candidates.toSorted(
    (a, b) => a.from - b.from,
  )) {
    const last = removed.at(-1);
    if (last && from < last.to) continue;
    for (const cut of clips)
      for (const clip of timeline.clips)
        if (
          (clip === cut || (cut.link !== null && clip.link === cut.link)) &&
          !tracks.has(clip.track)
        )
          throw new HttpError(
            422,
            leftAlone(timeline, clip.track, "tighten these pauses"),
          );
    removed.push({ from, to, also: false });
  }
  const commands = scriptRanges(transcript, timeline, removed);
  return { commands, removed };
}

/**
 * The clip edges a Script cut trimmed, for Restore to give back: a clip with one edge inside a
 * range the cut removed, such as a piece that played only part of a word, or a title, B-roll or bed
 * that started or ended inside the cut. Each note keeps the clip as the cut left it. `skip` names
 * clips that follow the words by other means, such as captions.
 */
export function cutEdges(
  before: Timeline,
  after: Timeline,
  removed: ReturnType<typeof cutCommands>["removed"],
  skip: ReadonlySet<string>,
) {
  const tracks = rangeTracks(before, true);
  const cut = new Map(after.clips.map((clip) => [clip.id, clip]));
  /** Frames the whole cut took from a clip, across every range. */
  const taken = (clip: Clip) =>
    removed.reduce(
      (sum, { from, to }) =>
        sum +
        Math.max(
          0,
          Math.min(to, clip.start + clip.duration) - Math.max(from, clip.start),
        ),
      0,
    );
  return removed
    .filter(({ also }) => !also)
    .map(({ from, to, words }) => ({
      words: [...words],
      edges: before.clips.flatMap((clip): CutEdge[] => {
        if (!tracks.has(clip.track) || skip.has(clip.id)) return [];
        const end = clip.start + clip.duration;
        const edge =
          clip.start < from && from < end && end <= to
            ? ({ edge: "end", frames: end - from } as const)
            : from <= clip.start && clip.start < to && to < end
              ? ({ edge: "start", frames: to - clip.start } as const)
              : undefined;
        const left = cut.get(clip.id);
        if (!edge || left?.duration !== clip.duration - taken(clip)) return [];
        // Where a razor's two pieces meet inside the cut, the cut took both sides of the join.
        const at = edge.edge === "end" ? end : clip.start;
        const joined =
          from < at &&
          at < to &&
          before.clips.some(
            (other) =>
              other.track === clip.track &&
              (edge.edge === "end"
                ? other.start === at
                : other.start + other.duration === at),
          );
        if (joined) return [];
        return [
          {
            clipId: clip.id,
            ...edge,
            duration: left.duration,
            mediaStart: left.mediaStart,
            playbackRate: left.playbackRate,
          },
        ];
      }),
    }))
    .filter(({ edges }) => edges.length);
}

/**
 * A Script restore as engine commands, the inverse of a cut. Each stretch of selected cut words
 * comes back with the silence beside it: up to a kept piece it touches, or up to the edge a cut of
 * the cut word beside it leaves. The piece it touches plays on into the words, a ripple trim: the
 * kept piece just before them in source time, which rejoins the piece after it where the file runs
 * on, or else the first one after them. Otherwise a copy of the nearest piece, with its settings,
 * plays them as its own piece, ripple-inserted at its end, or before it when it is the later one.
 * Restoring past a speed ramp is refused, since a ramp has no rate to extend by.
 *
 * A stretch is the selected words in one stretch of source no piece plays, up to a cut word left
 * out of the selection. Stretches are planned latest first, each on the timeline the ones before
 * left, which is what the engine applies the commands to. `newId` names the copies.
 */
export function restoreCommands(
  transcript: PlayedTranscript,
  timeline: Timeline,
  wordIds: ReadonlySet<string>,
  newId: (base: string) => string,
  levels?: Levels,
  notes: readonly CutNote[] = [],
): CommandInput[] {
  const { fps } = timeline;
  const { pieces, places } = wordPlaces(transcript, timeline);
  /** The stretch of source no piece plays around a time, by where the pieces either side leave off. */
  const gap = (at: number) => [
    Math.max(
      -1,
      ...pieces.filter((piece) => piece.to <= at).map((piece) => piece.to),
    ),
    Math.min(
      Infinity,
      ...pieces.filter((piece) => piece.from >= at).map((piece) => piece.from),
    ),
  ];
  const stretches: TranscriptWord[][] = [];
  let open: { words: TranscriptWord[]; gap: number[] } | undefined;
  for (const { word, index } of inSourceOrder(transcript)) {
    if (!wordIds.has(word.id) || places[index]!.length) {
      open = undefined;
      continue;
    }
    const around = gap(middle(word));
    if (open && Bun.deepEquals(open.gap, around)) open.words.push(word);
    else {
      open = { words: [word], gap: around };
      stretches.push(open.words);
    }
  }
  let state = timeline;
  const commands: CommandInput[] = [];
  // The engine refusing a step refuses the restore, saying why.
  const run = (command: CommandInput) => {
    try {
      state = apply(state, CommandSchema.parse(command));
    } catch (error) {
      throw error instanceof TimelineError
        ? new HttpError(422, error.message)
        : error;
    }
    commands.push(command);
  };
  const find = (id: string) => state.clips.find((clip) => clip.id === id)!;
  const ofFile = (clip: Clip) => ofTranscriptFile(clip, transcript);
  /** A piece of the script's file, or a clip linked to one, which lengthening the piece moves. */
  const ofTake = (clip: Clip) =>
    ofFile(clip) ||
    (clip.link !== null &&
      state.clips.some((other) => other.link === clip.link && ofFile(other)));
  /** Runs a step the restore can do without, such as a join the engine refuses. */
  const attempt = (command: CommandInput) => {
    try {
      state = apply(state, CommandSchema.parse(command));
    } catch (error) {
      if (error instanceof TimelineError) return;
      throw error;
    }
    commands.push(command);
  };
  /**
   * Joins a clip with the piece after it on its track where its file runs on, as Join Clips does.
   * Pieces Join Clips refuses, such as ones whose gain differs, stay two pieces.
   */
  const rejoin = (id: string) => {
    const clip = find(id);
    const end = clip.start + clip.duration;
    const next = state.clips.find(
      (other) =>
        other.track === clip.track &&
        other.start === end &&
        other.src === clip.src &&
        other.id !== clip.id,
    );
    if (!next) return;
    attempt({
      type: "join",
      from: id,
      to: next.id,
      skipUnsupportedSource: true,
    });
  };
  /** Ripple-inserts a copy of `clip` at `at`, its start or end, playing `length` frames. */
  const copy = (clip: Clip, at: "start" | "end", length: number) => {
    const end = clip.start + clip.duration;
    run({
      type: "trim",
      clipId: clip.id,
      edge: at,
      to: at === "end" ? end + length : clip.start - length,
      ripple: true,
    });
    const cutAt = at === "end" ? end : clip.start + length;
    // The piece cut off gets a new id: at the end it is the copy, at the start the clip itself.
    const ids = Object.fromEntries(
      state.clips
        .filter(
          (other) =>
            other.id === clip.id ||
            (clip.link !== null && other.link === clip.link),
        )
        .filter(
          (other) =>
            other.start < cutAt && cutAt < other.start + other.duration,
        )
        .map((other) => [other.id, [newId(other.id)]]),
    );
    run({ type: "split", at: cutAt, clipIds: [clip.id], ids });
    return at === "end" ? ids[clip.id]![0]! : clip.id;
  };
  /**
   * Gives back the head a cut took from media that started at `edge` with the take, such as a
   * music bed, which the restore pushed `length` frames later. As the take does, it plays from
   * `gap` frames earlier in its source: one clip again when the words reach the take's next piece
   * (`gap` is `length`), otherwise a piece of its own that restoring the words between rejoins.
   */
  const regainHeads = (
    startingThere: Clip[],
    edge: number,
    length: number,
    gap: number,
  ) => {
    // A piece the trim joined to the one before it played on and is gone.
    const ids = new Set(startingThere.map(({ id }) => id));
    const moved = state.clips.filter(
      (other) =>
        ids.has(other.id) &&
        other.start === edge + length &&
        other.mediaStart !== null &&
        !hasRamp(other),
    );
    const done = new Set<string>();
    for (const other of moved) {
      if (done.has(other.id)) continue;
      const group = state.clips.filter(
        (partner) =>
          partner === other ||
          (other.link !== null && partner.link === other.link),
      );
      for (const partner of group) done.add(partner.id);
      if (group.some((partner) => !moved.includes(partner))) continue;
      // Frames of source before each one's in point.
      const room = Math.min(
        ...group.map((partner) =>
          partner.loop
            ? Infinity
            : partner.start -
              Number(
                firstFrame(positionAtSource(resolveClip(partner, fps), 0), fps),
              ),
        ),
      );
      // Frames of free track before each one: a piece that ends at the edge can play on into the
      // trim, and then what was there before the cut is already playing.
      const free = Math.min(
        ...group.map(
          (partner) =>
            partner.start -
            Math.max(
              0,
              ...state.clips
                .filter(
                  (before) =>
                    before.track === partner.track &&
                    before.start < partner.start,
                )
                .map((before) => before.start + before.duration),
            ),
        ),
      );
      if (gap === length) {
        const back = Math.min(room, free, length);
        if (back > 0)
          run({
            type: "trim",
            clipId: other.id,
            edge: "start",
            to: other.start - back,
          });
        continue;
      }
      if (room < gap || free < length) continue;
      run({ type: "trim", clipId: other.id, edge: "start", to: edge });
      run({
        type: "split",
        at: edge + length,
        clipIds: [other.id],
        ids: Object.fromEntries(
          group.map((partner) => [partner.id, [newId(partner.id)]]),
        ),
      });
      run({ type: "slip", clipId: other.id, by: length - gap });
    }
  };
  /**
   * Whether a noted clip is as the cut left it when this restore starts. Stretches restore latest
   * first, so an earlier one still finds the edge it noted where the cut left it.
   */
  const intact = (edge: CutEdge) => {
    const clip = timeline.clips.find(({ id }) => id === edge.clipId);
    return (
      clip !== undefined &&
      clip.duration === edge.duration &&
      clip.playbackRate === edge.playbackRate &&
      (clip.mediaStart === null || edge.mediaStart === null
        ? clip.mediaStart === edge.mediaStart
        : Math.abs(clip.mediaStart - edge.mediaStart) <= NEAR)
    );
  };
  const order = inSourceOrder(transcript);
  for (const stretch of stretches.toReversed()) {
    const first = stretch[0]!;
    const last = stretch.at(-1)!;
    const { pieces, shown } = wordPlaces(transcript, state);
    // Where the script shows the nearest kept word on a side: of two pieces that leave off at the
    // same moment, such as the take and a cold open's copy, the words come back beside that one.
    const shownBeside = (words: typeof order) =>
      words.map(({ index }) => shown[index]).find((piece) => piece);
    const at = order.findIndex(({ word }) => word === first);
    const before = shownBeside(order.slice(0, at).toReversed());
    const after = shownBeside(order.slice(at + stretch.length));
    const nearest = (
      side: Placed[],
      edge: (piece: Placed) => number,
      beside: Placed | undefined,
    ) =>
      side.reduce<Placed | undefined>((best, piece) => {
        if (!best || edge(piece) < edge(best)) return piece;
        if (edge(piece) > edge(best) || best === beside) return best;
        return piece === beside || piece.start < best.start ? piece : best;
      }, undefined);
    const earlier = nearest(
      pieces.filter((piece) => sourceVs(piece.source.to, middle(first)) <= 0),
      (piece) => -piece.to,
      before,
    );
    const later = nearest(
      pieces.filter((piece) => sourceVs(piece.source.from, middle(last)) >= 0),
      (piece) => piece.from,
      after,
    );
    // Silence touching a kept piece comes back with the words; a cut word left out keeps them apart.
    const apart = (from: number, to: number) =>
      transcript.words.some(
        (word) =>
          !stretch.includes(word) && middle(word) >= from && middle(word) < to,
      );
    const touchesEarlier =
      earlier && !apart(earlier.to, first.start) ? earlier : undefined;
    const touchesLater =
      later && !apart(last.end, later.from) ? later : undefined;
    const neighbour = touchesEarlier ?? touchesLater ?? earlier ?? later;
    if (!neighbour)
      throw new HttpError(
        422,
        "None of this take's file is on the timeline, so its words have nowhere to come back to. Place the file again to restore them.",
      );
    // Lengthening the neighbour lengthens its linked picture or sound too.
    const ramped = state.clips.find(
      (clip) =>
        (clip.id === neighbour.clip.id ||
          (neighbour.clip.link !== null &&
            clip.link === neighbour.clip.link)) &&
        hasRamp(clip),
    );
    if (ramped)
      throw new HttpError(
        422,
        `Restoring "${first.text}" would lengthen ${clipName(ramped)}, which has a speed ramp. Remove the ramp, or trim the clip on the timeline.`,
      );
    const { clip } = neighbour;
    /**
     * Where the words come back to beside a word left out: the edge a cut of it leaves, when it
     * is cut, in source seconds. `quiet` moves that edge as the cut did.
     */
    const beside = (
      entry: (typeof order)[number] | undefined,
      word: TranscriptWord,
      own: number,
      outer: (own: number, edge: number) => number,
      quiet: Levels | undefined,
    ) => {
      if (!entry || places[entry.index]!.length) return own;
      const frame = cutEdge(neighbour, fps, entry.word, word, quiet);
      return outer(
        own,
        sourceSeconds(sourceAt(neighbour.line, frames(frame, fps))),
      );
    };
    const span = (quiet: Levels | undefined) => ({
      from:
        touchesEarlier?.to ??
        beside(order[at - 1], first, first.start, Math.min, quiet),
      to:
        touchesLater?.from ??
        beside(order[at + stretch.length], last, last.end, Math.max, quiet),
    });
    const { from, to } = span(levels);
    // A word that stays cut would be partly heard again, judged by word times in frames.
    const timed = span(undefined);
    const frameOf = (source: number) => frameOn(clip, source, fps);
    const uncut = transcript.words.find(
      (word, index) =>
        !wordIds.has(word.id) &&
        !places[index]!.length &&
        frameOf(word.start) < frameOf(timed.to) &&
        frameOf(word.end) > frameOf(timed.from),
    );
    if (uncut) {
      const restored =
        stretch.find(
          (word) => word.start < uncut.end && word.end > uncut.start,
        ) ?? first;
      throw new HttpError(
        422,
        `Restoring "${restored.text}" would bring back part of "${uncut.text}", which stays cut. Select the overlapping words together.`,
      );
    }
    // Where the words come back when they touch a kept piece, and the edges the cut that took
    // exactly these words noted there, while each clip is still as that cut left it.
    const point = touchesEarlier
      ? clip.start + clip.duration
      : touchesLater
        ? clip.start
        : undefined;
    const ids = new Set(stretch.map(({ id }) => id));
    const noted = notes
      .filter(
        ({ words }) =>
          words.length === ids.size && words.every((id) => ids.has(id)),
      )
      .flatMap(({ edges }) => edges)
      .filter((edge) => {
        const now = state.clips.find((other) => other.id === edge.clipId);
        return (
          point !== undefined &&
          now !== undefined &&
          intact(edge) &&
          (edge.edge === "end" ? now.start + now.duration : now.start) === point
        );
      });
    // Between two kept pieces the words fill the gap exactly; beside a cut word, the piece gets
    // back what the cut took from its edge.
    const own =
      touchesEarlier && touchesLater
        ? undefined
        : noted.find(
            (edge) =>
              edge.clipId === clip.id &&
              edge.edge === (touchesEarlier ? "end" : "start"),
          );
    const length =
      own?.frames ?? frameOn(clip, to, fps) - frameOn(clip, from, fps);
    if (length < 1) continue;
    /** Gives back the edges the cut noted on other media, such as a title that started inside it. */
    const lengths = new Map(
      state.clips.map(({ id, duration }) => [id, duration]),
    );
    const regainEdges = (at: number) => {
      for (const edge of noted) {
        const now = state.clips.find((other) => other.id === edge.clipId);
        if (
          !now ||
          ofTake(now) ||
          now.duration !== lengths.get(now.id) ||
          edge.frames > length
        )
          continue;
        attempt({
          type: "trim",
          clipId: edge.clipId,
          edge: edge.edge,
          to:
            edge.edge === "end" ? at + edge.frames : at + length - edge.frames,
        });
      }
    };
    if (touchesEarlier) {
      const end = clip.start + clip.duration;
      run({
        type: "trim",
        clipId: clip.id,
        edge: "end",
        to: end + length,
        ripple: true,
      });
      rejoin(clip.id);
      regainEdges(end);
      continue;
    }
    // Media that started with the take at its head lost its own head to the cut.
    const edge = clip.start;
    const startingThere = state.clips.filter(
      (other) => other.start === edge && other.id !== clip.id,
    );
    // An edge the cut noted comes back as noted, not as a head regained.
    const headless = startingThere.filter(
      (other) => !noted.some(({ clipId }) => clipId === other.id),
    );
    if (touchesLater) {
      // The words come back at the head of the piece after them, so media the cut took there, such
      // as a bed's head, comes back on that piece too, not by playing on the piece before it.
      const endingThere = state.clips.filter(
        (other) =>
          other.start + other.duration === edge &&
          startingThere.some(
            (next) => next.track === other.track && next.src === other.src,
          ),
      );
      run({
        type: "trim",
        clipId: clip.id,
        edge: "start",
        to: clip.start - length,
        ripple: true,
      });
      for (const { id, track } of endingThere) {
        const ender = state.clips.find((other) => other.id === id);
        const apart = startingThere.some(
          (next) =>
            next.track === track &&
            state.clips.some((other) => other.id === next.id),
        );
        if (ender && apart && ender.start + ender.duration > edge)
          run({ type: "trim", clipId: id, edge: "end", to: edge });
      }
      regainHeads(headless, edge, length, length);
      regainEdges(edge);
      continue;
    }
    const id = copy(clip, neighbour === earlier ? "end" : "start", length);
    const piece = find(id);
    // The copy stays its own piece: Join Clips joins only pieces already saved.
    run({
      type: "slip",
      clipId: id,
      by: frameOn(piece, from, fps) - piece.start,
    });
    if (neighbour === later)
      regainHeads(
        headless,
        edge,
        length,
        frameOn(clip, later.from, fps) - frameOn(clip, from, fps),
      );
  }
  return commands;
}
