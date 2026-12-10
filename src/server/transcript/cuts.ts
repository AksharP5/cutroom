import {
  tightenFrames,
  type Transcript,
  type TranscriptWord,
} from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import {
  apply,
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

const round = (number: number) => Math.round(number * 1_000_000) / 1_000_000;

/** The frame nearest where a source time plays on a clip's line, whether or not the clip reaches it. */
const frameOn = (clip: Clip, source: number, fps: Fps) =>
  Number(nearestFrame(positionAtSource(resolveClip(clip, fps), source), fps));

const middle = (word: TranscriptWord) => (word.start + word.end) / 2;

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
function wordPlaces(transcript: Transcript, timeline: Timeline) {
  const { fps } = timeline;
  // A disabled track plays nothing; a muted or soloed-out one plays no sound.
  const mix = trackMix(timeline);
  const ofFile = timeline.clips.filter(
    (clip) =>
      clip.enabled &&
      !mixHides(mix, clip) &&
      (clip.kind === "video" || isAudioKind(clip.kind)) &&
      clip.mediaStart !== null &&
      clip.src !== null &&
      localMediaPath(transcript.sourceFile, clip.src) === transcript.mediaPath,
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
  /** The frame nearest where a source time plays in a piece. */
  const frameAt = (piece: Placed, source: number) =>
    Math.min(
      piece.clip.start + piece.clip.duration,
      Math.max(
        piece.clip.start,
        Number(nearestFrame(positionAtSource(piece.line, source), fps)),
      ),
    );
  return { pieces, places, shown, at, frameAt };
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
  transcripts: readonly Transcript[],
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
export function transcriptView(transcript: Transcript, timeline: Timeline) {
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
  return {
    ...transcript,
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
 * word on either side keeps or loses its midpoint as the boundary had it.
 */
function quietEdge(
  piece: Placed,
  fps: Fps,
  levels: Levels,
  frame: number,
  boundary: number,
  { after, upTo }: { after: number; upTo: number },
) {
  const levelAt = frameLevels(piece, fps, levels, frame);
  const reach = Math.ceil((QUIET_REACH * fps.num) / fps.den) + 1;
  const candidates = Array.from({ length: reach * 2 + 1 }, (_, index) => {
    const at = frame - reach + index;
    return { at, ...levelAt(at) };
  }).filter(
    ({ at, source }) =>
      at >= piece.clip.start &&
      at <= piece.clip.start + piece.clip.duration &&
      Math.abs(source - boundary) <= QUIET_REACH &&
      source > after &&
      source <= upTo,
  );
  return quietest(candidates, frame, levelAt(frame).db);
}

const leftAlone = (timeline: Timeline, track: number, change: string) =>
  `${trackLabel(timeline, track)} is locked, or has auto-select and sync lock off, so a ripple delete leaves it alone. Change that to ${change}.`;

/**
 * A Script cut as one ripple `removeRanges` over every stretch of the timeline that plays the
 * selected words, each range as this timeline has it.
 *
 * The words go as stretches of source: each run of selected words between kept ones, from the
 * first one's start to the last one's end. The silence between a run and a word already cut goes
 * with it, so words cut one at a time leave no sliver between them. Every piece of the file that
 * plays any of a stretch loses that part, so a word a cold open repeats leaves both places, and a
 * razor inside a word or a pause leaves none of it behind. Selected words already cut change
 * nothing.
 *
 * `removed` is each range in frames, as the timeline is before the cut; `also` marks one the
 * script shows none of these words in, such as the cold open's copy.
 */
export function cutCommands(
  transcript: Transcript,
  timeline: Timeline,
  wordIds: ReadonlySet<string>,
  levels?: Levels,
) {
  const { fps } = timeline;
  const { pieces, places, shown, frameAt } = wordPlaces(transcript, timeline);
  const tracks = rangeTracks(timeline, true);
  /** Selected words that play together, in source time, with the words either side. */
  type Run = {
    from: number;
    to: number;
    words: TranscriptWord[];
    shown: number[];
    before?: TranscriptWord;
    after?: TranscriptWord;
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
        if (cut) run.to = Math.max(run.to, word.start);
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
      };
      runs.push(run);
    }
    run.to = Math.max(run.to, word.end);
    run.words.push(word);
    run.shown.push(index);
    cutBefore = cut ? word : undefined;
    previous = word;
  }
  type Range = { from: number; to: number; also: boolean };
  const stretches = runs.flatMap((run) =>
    pieces
      .filter((piece) => piece.from < run.to && piece.to > run.from)
      .map((piece) => ({
        piece,
        run,
        from: frameAt(piece, run.from),
        to: frameAt(piece, run.to),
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
      } else if (stretch.to > stretch.from) {
        const { from, to, also } = stretch;
        ranges.push({ from, to, also });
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
      stretches.map((stretch) => {
        const { piece, run } = stretch;
        const midpoint = (word: TranscriptWord | undefined, or: number) =>
          word ? middle(word) : or;
        return {
          ...stretch,
          from:
            piece.from < run.from - NEAR
              ? quietEdge(piece, fps, levels, stretch.from, run.from, {
                  after: midpoint(run.before, -Infinity),
                  upTo: midpoint(run.words[0], run.to),
                })
              : stretch.from,
          to:
            piece.to > run.to + NEAR
              ? quietEdge(piece, fps, levels, stretch.to, run.to, {
                  after: midpoint(run.words.at(-1), run.from),
                  upTo: midpoint(run.after, Infinity),
                })
              : stretch.to,
        };
      }),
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
  const commands: CommandInput[] = removed.length
    ? [
        {
          type: "removeRanges",
          ranges: removed.map(({ from, to }) => ({ from, to })),
          ripple: true,
        },
      ]
    : [];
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
  transcript: Transcript,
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
  const commands: CommandInput[] = removed.length
    ? [
        {
          type: "removeRanges",
          ranges: removed.map(({ from, to }) => ({ from, to })),
          ripple: true,
        },
      ]
    : [];
  return { commands, removed };
}

/**
 * A Script restore as engine commands. Each stretch of selected cut words comes back from its
 * neighbour: the kept piece just before the words in source time, or, when none is earlier, the
 * first one after them. When nothing but silence lies between, the neighbour plays on into the
 * words, a ripple trim, and rejoins the piece after it where the file runs on. Otherwise a copy of
 * the neighbour, with its settings, plays them as its own piece, ripple-inserted at its end, or
 * before it when it is the later one. Restoring past a speed ramp is refused, since a ramp has no rate to extend by.
 *
 * A stretch is the selected words in one stretch of source no piece plays, up to a cut word left
 * out of the selection. Stretches are planned latest first, each on the timeline the ones before
 * left, which is what the engine applies the commands to. `newId` names the copies.
 */
export function restoreCommands(
  transcript: Transcript,
  timeline: Timeline,
  wordIds: ReadonlySet<string>,
  newId: (base: string) => string,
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
    const join: CommandInput = {
      type: "join",
      from: id,
      to: next.id,
      skipUnsupportedSource: true,
    };
    try {
      state = apply(state, CommandSchema.parse(join));
    } catch (error) {
      if (error instanceof TimelineError) return;
      throw error;
    }
    commands.push(join);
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
    const neighbour = earlier ?? later;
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
    // Silence touching a kept piece comes back with the words; a cut word left out keeps them apart.
    const apart = (from: number, to: number) =>
      transcript.words.some(
        (word) =>
          !stretch.includes(word) && middle(word) >= from && middle(word) < to,
      );
    const from =
      earlier && !apart(earlier.to, first.start) ? earlier.to : first.start;
    const to = later && !apart(last.end, later.from) ? later.from : last.end;
    // A word that stays cut would be partly heard again.
    const uncut = transcript.words.find(
      (word, index) =>
        !wordIds.has(word.id) &&
        !places[index]!.length &&
        word.start < to &&
        word.end > from,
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
    const { clip } = neighbour;
    const length = frameOn(clip, to, fps) - frameOn(clip, from, fps);
    if (length < 1) continue;
    if (neighbour === earlier && from === earlier.to) {
      run({
        type: "trim",
        clipId: clip.id,
        edge: "end",
        to: clip.start + clip.duration + length,
        ripple: true,
      });
      rejoin(clip.id);
      continue;
    }
    // Media that started with the take at its head lost its own head to the cut.
    const edge = clip.start;
    const startingThere = state.clips.filter(
      (other) => other.start === edge && other.id !== clip.id,
    );
    if (neighbour === later && to === later.from) {
      run({
        type: "trim",
        clipId: clip.id,
        edge: "start",
        to: clip.start - length,
        ripple: true,
      });
      regainHeads(startingThere, edge, length, length);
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
        startingThere,
        edge,
        length,
        frameOn(clip, later.from, fps) - frameOn(clip, from, fps),
      );
  }
  return commands;
}
