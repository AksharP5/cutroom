import { fileContentVersion } from "@hyperframes/studio-server";
import {
  MAX_TRANSCRIPT_WORDS,
  roundTranscriptTime,
  TIGHTEN_LEAVE,
  tightenFrames,
  type TightenEdges,
  type Transcript,
  type TranscriptView,
  type TranscriptWord,
} from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import {
  apply,
  applyAll,
  clipEnd,
  cutInTwo,
  mergeRanges,
  rangeTracks,
  splitRefused,
  toSeconds,
  trackLabel,
} from "../../shared/timeline/apply";
import { framesAfterOut, resolveClip } from "../../shared/timeline/clipTiming";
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
  wrapSource,
} from "../../shared/timeline/piece";
import type { ExactTime, SourceTime } from "../../shared/timeline/piece";
import {
  CommandSchema,
  isAudioKind,
  takesFade,
} from "../../shared/timeline/schema";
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
import type { Levels, Sound } from "../media/levels";
import { CUT_FROM_ATTRIBUTE } from "../timeline/composition";
import type { ParsedComposition } from "../timeline/composition";
import type { CutEdge, CutNote, CutTake } from "./cutNotes";

/** The frame nearest where a source time plays on a clip's line, whether or not the clip reaches it. */
const frameOn = (clip: Clip, source: number, fps: Fps) =>
  Number(nearestFrame(positionAtSource(resolveClip(clip, fps), source), fps));

const middle = (word: TranscriptWord) => (word.start + word.end) / 2;

/** The word heard last: one that starts earlier can play on past the words after it. */
const lastHeard = (last: TranscriptWord | undefined, word: TranscriptWord) =>
  !last || word.end >= last.end ? word : last;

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
function inSourceOrder(transcript: Transcript) {
  const { words } = transcript;
  let sorted = true;
  for (let i = 1; i < words.length; i++) {
    if (words[i - 1]!.start > words[i]!.start) {
      sorted = false;
      break;
    }
  }
  const ordered = words.map((word, index) => ({ word, index }));
  return sorted ? ordered : ordered.sort((a, b) => a.word.start - b.word.start);
}

/** Clips grouped by link id, preserving timeline clip order. */
function groupByLink(clips: readonly Clip[]) {
  const byLink = new Map<string, Clip[]>();
  for (const clip of clips) {
    if (clip.link === null) continue;
    const group = byLink.get(clip.link);
    if (group) group.push(clip);
    else byLink.set(clip.link, [clip]);
  }
  return byLink;
}

/** Whether any range in a monotonic-endpoint list satisfies `start < range.to && end > range.from`. */
function hasOverlap(
  ranges: readonly { from: number; to: number }[],
  start: number,
  end: number,
) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ranges[mid]!.to <= start) low = mid + 1;
    else high = mid;
  }
  return low < ranges.length && end > ranges[low]!.from;
}

/** Overlap index over items sorted by `from` ascending; visits overlapping items in array order. */
function createIntervalIndex<T extends { from: number; to: number }>(
  items: readonly T[],
) {
  const count = items.length;
  let size = 1;
  while (size < count) size <<= 1;
  const maxTo = new Float64Array(size * 2);
  maxTo.fill(-Infinity);
  for (let i = 0; i < count; i++) maxTo[size + i] = items[i]!.to;
  for (let i = size - 1; i >= 1; i--) {
    const left = maxTo[i << 1]!;
    const right = maxTo[(i << 1) | 1]!;
    maxTo[i] = left > right ? left : right;
  }
  return {
    forEachOverlap(from: number, to: number, visit: (item: T) => void) {
      if (!count) return;
      let low = 0;
      let high = count;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (items[mid]!.from < to) low = mid + 1;
        else high = mid;
      }
      const limit = low;
      if (limit === 0) return;
      const walk = (node: number, left: number, right: number) => {
        if (left >= limit || !(maxTo[node]! > from)) return;
        if (node >= size) {
          visit(items[node - size]!);
          return;
        }
        const mid = (left + right) >>> 1;
        walk(node << 1, left, mid);
        if (mid < limit) walk((node << 1) | 1, mid, right);
      };
      walk(1, 0, size);
    },
  };
}

/** Total overlap between two sorted disjoint `[from, to]` lists. */
function overlapLength(
  a: readonly (readonly [number, number])[],
  b: readonly (readonly [number, number])[],
) {
  let total = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const [aFrom, aTo] = a[i]!;
    const [bFrom, bTo] = b[j]!;
    const start = aFrom > bFrom ? aFrom : bFrom;
    const end = aTo < bTo ? aTo : bTo;
    if (end > start) total += end - start;
    if (aTo < bTo) i++;
    else j++;
  }
  return total;
}

/**
 * The clips a file's words play in. `heard` are those whose own sound the mix lets through. A clip
 * without one still carries its words while the sound of another recording linked to it plays, such
 * as a separate microphone, whether or not its picture shows; of a picture and its sound that do so
 * together, the longer one counts. Only when no clip is heard either way do the pictures the file
 * plays count, including those a scene hides.
 */
function speechClips(timeline: Timeline, ofFile: (clip: Clip) => boolean) {
  // A disabled track plays nothing; a muted or soloed-out one plays no sound.
  const mix = trackMix(timeline);
  const sounds = (clip: Clip) =>
    clip.enabled &&
    clip.hasAudio &&
    !mixHides(mix, clip) &&
    !mixSilences(mix, clip);
  const own: Clip[] = [];
  const recordings: Clip[] = [];
  for (const clip of timeline.clips) {
    if (
      (clip.kind === "video" || isAudioKind(clip.kind)) &&
      clip.mediaStart !== null &&
      ofFile(clip)
    )
      own.push(clip);
    else if (clip.link !== null && isAudioKind(clip.kind) && sounds(clip))
      recordings.push(clip);
  }
  const heard = own.filter(sounds);
  const chosen = [...heard];
  if (recordings.length) {
    const recorded = groupByLink(recordings);
    const taken = groupByLink(heard);
    const over = (clip: Clip) => (other: Clip) =>
      other.start < clipEnd(clip) && clip.start < clipEnd(other);
    for (const clip of own.toSorted(
      (a, b) =>
        b.duration - a.duration ||
        Number(isAudioKind(a.kind)) - Number(isAudioKind(b.kind)),
    )) {
      if (
        clip.link === null ||
        !recorded.get(clip.link)?.some(over(clip)) ||
        taken.get(clip.link)?.some(over(clip))
      )
        continue;
      chosen.push(clip);
      taken.set(clip.link, [...(taken.get(clip.link) ?? []), clip]);
    }
  }
  return {
    heard,
    clips: chosen.length
      ? chosen
      : own.filter(
          (clip) =>
            !mixHides(mix, clip) &&
            (clip.enabled || (!clip.hasAudio && !!clip.scene)),
        ),
  };
}

/** Only the file's own audio can verify a gap against its waveform. */
export function takeAudible(transcript: PlayedTranscript, timeline: Timeline) {
  return (
    speechClips(timeline, (clip) => ofTranscriptFile(clip, transcript)).heard
      .length > 0
  );
}

/** Active timeline pieces playing `transcript`'s file, sorted by source start. */
function collectPieces(transcript: PlayedTranscript, timeline: Timeline) {
  const { fps } = timeline;
  const { heard, clips } = speechClips(timeline, (clip) =>
    ofTranscriptFile(clip, transcript),
  );
  const pieces = clips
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
  return { pieces, audible: heard.length > 0 };
}

type Placed = ReturnType<typeof collectPieces>["pieces"][number];

/** Trimming the In point of a loop changes which audio plays on every subsequent pass. */
const repeats = ({ clip, source }: Pick<Placed, "clip" | "source">) =>
  clip.loop &&
  (clip.sourceDuration === null ||
    sourceVs(source.to, clip.sourceDuration) > 0);

function refuseLoop(clip: Clip): never {
  throw new HttpError(
    422,
    `Script can't edit the loop in "${clipName(clip)}". Use a separate timeline clip for each repeat.`,
  );
}

/** Places every word of `transcript` across `pieces`, computing all playing pieces and the shown piece. */
function placeWords(
  transcript: Transcript,
  pieces: readonly Placed[],
  sourceOrder?: ReturnType<typeof inSourceOrder>,
) {
  // Sweep the words by midpoint, keeping the pieces whose source spans it.
  const order = transcript.words.map((word, index) => ({
    at: middle(word),
    index,
  }));
  let ordered = true;
  for (let i = 1; i < order.length; i++) {
    if (order[i - 1]!.at > order[i]!.at) {
      ordered = false;
      break;
    }
  }
  if (!ordered) order.sort((a, b) => a.at - b.at);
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
  const cutAt: (number | undefined)[] = [];
  let preceding: Placed | undefined;
  let next = 0;
  for (const { at, index } of order) {
    while (next < pieces.length && sourceVs(pieces[next]!.source.from, at) <= 0)
      spanning.push(pieces[next++]!);
    for (let item = spanning.length - 1; item >= 0; item--) {
      const piece = spanning[item]!;
      if (
        sourceVs(piece.source.to, at) <= 0 ||
        (piece.clip.loop &&
          piece.clip.sourceDuration !== null &&
          at >= piece.clip.sourceDuration)
      ) {
        if (!preceding || piece.to > preceding.to) preceding = piece;
        spanning.splice(item, 1);
        continue;
      }
      playing[index]!.push({
        piece,
        source: at,
        time: secondsAtSource(piece.line, at),
      });
    }
    if (playing[index]!.length > 1) playing[index]!.sort(later);
    // Use the clip edge, including any room tone after the preceding word.
    if (!playing[index]!.length)
      cutAt[index] = preceding?.end ?? pieces[next]?.start;
  }
  const places = playing.map((word) => word.map(({ piece }) => piece));
  const shown: (Placed | undefined)[] = [];
  let previous: Playing | undefined;
  for (const { index } of sourceOrder ?? inSourceOrder(transcript)) {
    const place =
      playing[index]!.find(
        (place) => !previous || later(place, previous) >= 0,
      ) ?? playing[index]![0];
    if (place) previous = place;
    shown[index] = place?.piece;
  }
  return { places, playing, shown, cutAt };
}

/**
 * Where each of a transcript's words plays on the timeline. Every piece of the transcript's file
 * counts, however it got there. A word plays wherever a piece plays its midpoint, earliest first,
 * and is cut when no piece does.
 *
 * `shown` is the place the script shows each word. A word that plays at several places, such as
 * one a cold open repeats, shows at the soonest one at or after the word before it, so the script
 * reads on through the take; with none after, at its earliest.
 */
function wordPlaces(
  transcript: PlayedTranscript,
  timeline: Timeline,
  sourceOrder?: ReturnType<typeof inSourceOrder>,
) {
  const { fps } = timeline;
  const { pieces, audible } = collectPieces(transcript, timeline);
  const { places, playing, shown, cutAt } = placeWords(
    transcript,
    pieces,
    sourceOrder,
  );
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
    return roundTranscriptTime(
      Math.min(
        playing.end,
        Math.max(playing.start, secondsAtSource(playing.line, source)),
      ),
    );
  };
  type Reach = { start: number; end: number; from: number; to: number };
  const reachCache = new Map<Placed, Reach>();
  /** The frames, and seconds of source, a piece plays with the pieces it plays straight on through. */
  const reach = (piece: Placed) => {
    const cached = reachCache.get(piece);
    if (cached) return cached;
    let first = piece;
    let last = piece;
    while (playsOnFrom.has(first)) first = playsOnFrom.get(first)!;
    while (playsOnInto.has(last)) last = playsOnInto.get(last)!;
    const span = {
      start: first.clip.start,
      end: last.clip.start + last.clip.duration,
      from: first.from,
      to: last.to,
    };
    let cur: Placed | undefined = first;
    while (cur) {
      reachCache.set(cur, span);
      if (cur === last) break;
      cur = playsOnInto.get(cur);
    }
    return span;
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
  return { pieces, audible, places, playing, shown, cutAt, at, frameAt, reach };
}

/**
 * Whether another clip plays between two pieces, where the take itself doesn't: a title, or the
 * other side of an interview. The words either side of it have no pause between them.
 */
function takeBreaks(timeline: Timeline, pieces: readonly Placed[]) {
  const mix = trackMix(timeline);
  const take = mergeRanges(
    pieces.map(({ clip }) => [clip.start, clipEnd(clip)] as const),
  ).map(([from, to]) => ({ from, to }));
  const inserts = timeline.clips
    .filter(
      (clip) =>
        clip.enabled &&
        !mixHides(mix, clip) &&
        !hasOverlap(take, clip.start, clipEnd(clip)),
    )
    .sort((a, b) => a.start - b.start);
  const holdsInsert = (from: number, to: number) => {
    let low = 0;
    let high = inserts.length;
    while (low < high) {
      const half = (low + high) >> 1;
      if (inserts[half]!.start < from) low = half + 1;
      else high = half;
    }
    for (; low < inserts.length && inserts[low]!.start < to; low++)
      if (clipEnd(inserts[low]!) <= to) return true;
    return false;
  };
  return { take, mix, holdsInsert };
}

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
  if (!merged.length) return [];
  const seconds = merged.map(
    ([from, to]) =>
      [toSeconds(from, before.fps), toSeconds(to, before.fps)] as const,
  );
  const count = seconds.length;
  const cut = merged.map(() => new Map<TranscriptWord, number>());
  // Speech on a track the ripple leaves alone still plays.
  const tracks = rangeTracks(before, true);
  let cursor = 0;
  const findRange = (at: number) => {
    if (cursor < count) {
      const [from, to] = seconds[cursor]!;
      if (at < from) {
        if (cursor === 0 || at >= seconds[cursor - 1]![1]) return -1;
      } else if (at < to) {
        return cursor;
      } else if (cursor + 1 < count && at < seconds[cursor + 1]![0]) {
        cursor++;
        return -1;
      }
    } else if (at >= seconds[count - 1]![1]) {
      return -1;
    }
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (seconds[mid]![1] <= at) low = mid + 1;
      else high = mid;
    }
    cursor = low;
    return low < count && at >= seconds[low]![0] ? low : -1;
  };
  for (const transcript of transcripts) {
    const { playing } = wordPlaces(transcript, before);
    cursor = 0;
    for (let index = 0; index < transcript.words.length; index++) {
      const wordPlaying = playing[index]!;
      if (!wordPlaying.length) continue;
      const word = transcript.words[index]!;
      for (const { piece, time: at } of wordPlaying) {
        if (!tracks.has(piece.clip.track)) continue;
        const range = findRange(at);
        if (range >= 0 && !cut[range]!.has(word)) cut[range]!.set(word, at);
      }
    }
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

/** Check only the audio still on the timeline. A gap can span several cuts or playback rates. */
function pauseSound(pieces: readonly Placed[], levels: Levels) {
  const audible = (from: number, to: number) => levels.peak(from, to) > -40;
  const spans = createIntervalIndex(
    pieces
      .map((piece) => ({ from: piece.start, to: piece.end, piece }))
      .sort((a, b) => a.from - b.from),
  );
  return (start: number, end: number) => {
    // Allow the same word timing error that a cut can slide past. Always check the middle third.
    const margin = Math.min(QUIET_REACH, (end - start) / 3);
    const left = start + margin;
    const right = end - margin;
    let sound = false;
    spans.forEachOverlap(left, right, ({ piece, from, to }) => {
      if (sound) return;
      const { line } = piece.line;
      const source = (time: number) =>
        line.kind === "exact"
          ? piece.from + (time - from) * secondsOf(line.rate)
          : sourceSeconds(sourceAt(piece.line, decimalFraction(time)));
      const a = source(Math.max(left, from));
      const b = source(Math.min(right, to));
      const out = piece.clip.loop ? piece.clip.sourceDuration : null;
      if (out === null || out <= piece.from || b <= out) {
        sound = audible(a, b);
        return;
      }
      // A window shorter than one pass can cross the wrap only once.
      const period = out - piece.from;
      const span = b - a;
      if (span >= period) {
        sound = audible(piece.from, out);
        return;
      }
      const wrapped = wrapSource(a, piece.from, period);
      const first = out - wrapped < NEAR ? piece.from : wrapped;
      const last = first + span;
      sound =
        audible(first, Math.min(last, out)) ||
        (last > out + NEAR && audible(piece.from, last - period));
    });
    return sound;
  };
}

// The project store shares the word array across timeline edits and replaces it whole on import.
const versions = new WeakMap<Transcript["words"], string>();
export function wordsVersion(words: Transcript["words"]) {
  const known = versions.get(words);
  if (known) return known;
  const version = fileContentVersion(JSON.stringify(words));
  versions.set(words, version);
  return version;
}

/** A transcript's words as the timeline plays them, each at the place the script shows it. */
export function transcriptView(
  transcript: PlayedTranscript,
  timeline: Timeline,
  sound?: Sound,
) {
  const { pieces, audible, places, shown, cutAt, at, reach } = wordPlaces(
    transcript,
    timeline,
  );
  const { take, mix, holdsInsert } = takeBreaks(timeline, pieces);
  const ordered = pieces.toSorted((a, b) => a.start - b.start);
  const clips = ordered.map<TranscriptView["clips"][number]>((piece) => ({
    id: piece.clip.id,
    start: piece.start,
    timecode: formatTimecode(piece.clip.start, timeline.fps),
    words: [],
  }));
  const byId = new Map(clips.map((clip) => [clip.id, clip]));
  const hasSound =
    audible && sound && "levels" in sound
      ? pauseSound(pieces, sound.levels)
      : undefined;
  const rate = timeline.fps.num / timeline.fps.den;
  let hasGap = false;
  let previous: Placed | undefined;
  let previousEnd = Infinity;
  const placed = (piece: Placed, word: TranscriptWord, offset = 0) => {
    const whole = reach(piece);
    const stop =
      piece.clip.loop && piece.clip.sourceDuration !== null
        ? Math.min(word.end, piece.clip.sourceDuration)
        : word.end;
    const start = offset
      ? Math.max(word.start, piece.from) + offset
      : word.start;
    const end = offset ? Math.min(stop + offset, piece.to) : stop;
    const heard = Math.min(end, whole.to) - Math.max(start, whole.from);
    return {
      timelineStart: at(piece, start),
      timelineEnd: at(piece, end),
      ...(heard < (word.end - word.start) / 4 && { scrap: true }),
    };
  };
  const words = transcript.words.map<TranscriptView["words"][number]>(
    (word, index) => {
      const piece = shown[index];
      if (!piece)
        return {
          ...word,
          cut: true,
          cutAt: cutAt[index],
          timelineStart: null,
          timelineEnd: null,
        };
      const afterInsert =
        !!previous &&
        previous !== piece &&
        holdsInsert(reach(previous).end, reach(piece).start);
      const position = placed(piece, word);
      const gap =
        !afterInsert &&
        tightenFrames(
          position.timelineStart - previousEnd,
          TIGHTEN_LEAVE.min,
          rate,
        ) > 0;
      hasGap ||= gap;
      const soundBefore =
        gap && hasSound?.(previousEnd, position.timelineStart);
      previousEnd = position.timelineEnd;
      previous = piece;
      for (const play of places[index]!) {
        byId
          .get(play.clip.id)!
          .words.push(
            play === piece ? index : { index, ...placed(play, word) },
          );
      }
      return {
        ...word,
        cut: false,
        ...position,
        ...(afterInsert && { afterInsert }),
        ...(soundBefore && { soundBefore }),
      };
    },
  );
  let duration = 0;
  let reached = -Infinity;
  let remaining = MAX_TRANSCRIPT_WORDS;
  let firstPassOnly = false;
  for (const piece of ordered) {
    // A picture and its sound play a stretch once.
    duration += Math.max(0, piece.end - Math.max(piece.start, reached));
    reached = Math.max(reached, piece.end);
    if (!repeats(piece)) continue;
    // Each pass advances by the tail of the recording in source seconds,
    // so the same line places repeated words through a speed change.
    const plays = byId.get(piece.clip.id)!.words;
    const count = plays.length;
    if (!count) continue;
    const period = (piece.clip.sourceDuration ?? 0) - piece.from;
    const passes =
      period > 0 ? Math.ceil((piece.to - piece.from) / period) - 1 : Infinity;
    // An unmeasured file or a tiny sample loop must not expand without bound.
    if (passes * count > remaining) {
      firstPassOnly = true;
      continue;
    }
    for (let pass = 1; pass <= passes; pass++) {
      const offset = pass * period;
      for (let i = 0; i < count; i++) {
        const play = plays[i]!;
        const index = typeof play === "number" ? play : play.index;
        const word = transcript.words[index]!;
        if (sourceVs(piece.source.to, middle(word) + offset) <= 0) continue;
        plays.push({ index, ...placed(piece, word, offset) });
      }
    }
    remaining -= plays.length - count;
  }
  // The last word before each break in the file's play, and the first clip heard there.
  if (take.length > 1) {
    const heard = timeline.clips
      .filter(
        (clip) => clip.enabled && clip.hasAudio && !mixSilences(mix, clip),
      )
      .map(({ start }) => start)
      .sort((a, b) => a - b);
    const stretches = new Map<Placed, number>();
    let stretch = 0;
    for (const piece of ordered) {
      while (take[stretch]!.to <= piece.clip.start) stretch++;
      stretches.set(piece, stretch);
    }
    const last: (typeof words)[number][] = [];
    for (const [index, word] of words.entries()) {
      const piece = shown[index];
      if (!piece) continue;
      const at = stretches.get(piece)!;
      if (!last[at] || word.timelineEnd! > last[at].timelineEnd!)
        last[at] = word;
    }
    let soundIndex = 0;
    for (const [at, word] of last.entries()) {
      const back = take[at + 1]?.from;
      if (!word || back === undefined) continue;
      while (soundIndex < heard.length && heard[soundIndex]! < take[at]!.to)
        soundIndex++;
      const next = heard[soundIndex];
      if (next !== undefined && next < back)
        word.cutAwayAt = toSeconds(next, timeline.fps);
    }
  }
  const { files: _files, ...stored } = transcript;
  return {
    ...stored,
    wordsVersion: wordsVersion(transcript.words),
    ...(firstPassOnly && { firstPassOnly: true as const }),
    clips,
    start: clips[0]?.start ?? null,
    end: ordered.length ? reached : null,
    audible,
    ...(hasGap &&
    audible &&
    sound &&
    "missing" in sound &&
    sound.missing === "peaks building"
      ? { checkingPauses: true }
      : {}),
    words,
    duration: roundTranscriptTime(duration),
  };
}

/** How far from a word boundary a cut's edge looks for quiet, the window it listens to, and how much quieter counts. */
const QUIET_REACH = 0.12;
const QUIET_WINDOW = 0.01;
const QUIET_DB = 3;

/** A long gap between words isn't evidence that the whole pause belonged to either one. */
const recordingBreak = (a: TranscriptWord, b: TranscriptWord) =>
  a.start - b.end >= 2 || b.start - a.end >= 2;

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

/** The B-roll, music and other media a Script cut shortens at their tails, rather than cut in two. */
function shortenedMedia(transcript: PlayedTranscript, timeline: Timeline) {
  const { fps } = timeline;
  const spans = (clips: Clip[]) =>
    mergeRanges(clips.map((clip) => [clip.start, clipEnd(clip)] as const));
  // Where a ripple cut closed up a clip: the frame its next piece starts on, and the frames of
  // source skipped there.
  const seams = (clips: Clip[]) => {
    const starts = new Map(
      clips.map((clip) => [`${clip.track}:${clip.start}`, clip]),
    );
    const resolved = new Map<Clip, ReturnType<typeof resolveClip>>();
    const lineOf = (clip: Clip) => {
      let line = resolved.get(clip);
      if (!line) {
        line = resolveClip(clip, fps);
        resolved.set(clip, line);
      }
      return line;
    };
    const result = new Map<number, number>();
    for (const before of clips) {
      const after = starts.get(`${before.track}:${clipEnd(before)}`);
      if (!after || before.mediaStart === null || after.mediaStart === null)
        continue;
      const end = sourceAt(lineOf(before), frames(clipEnd(before), fps));
      const skipped =
        after.start -
        Number(
          nearestFrame(
            positionAtSource(lineOf(after), sourceSeconds(end)),
            fps,
          ),
        );
      if (skipped > 0) result.set(after.start, skipped);
    }
    return result;
  };
  const clipFile = new Map<Clip, string | null>();
  const takeClips: Clip[] = [];
  const picturesByFile = new Map<string, Clip[]>();
  for (const clip of timeline.clips) {
    const file = fileOf(clip, transcript);
    clipFile.set(clip, file);
    if (file === transcript.mediaPath) takeClips.push(clip);
    else if (clip.kind === "video" && file !== null) {
      const group = picturesByFile.get(file);
      if (group) group.push(clip);
      else picturesByFile.set(file, [clip]);
    }
  }
  // A file whose picture plays over most of the take, counting what earlier cuts took out of
  // both, was recorded alongside it, as a screen recording or a second camera is, so it cuts in
  // sync with the words like the take itself.
  const alongside = new Set<string>();
  if (picturesByFile.size) {
    const takeSpans = spans(takeClips);
    const takeSpansFrames = takeSpans.reduce(
      (sum, [from, to]) => sum + to - from,
      0,
    );
    let takeSeams: Map<number, number> | undefined;
    let takeFrames: number | undefined;
    const ensureTakeSeams = () => {
      if (takeSeams) return { takeSeams, takeFrames: takeFrames! };
      takeSeams = seams(takeClips);
      let skippedTotal = 0;
      for (const skipped of takeSeams.values()) skippedTotal += skipped;
      takeFrames = takeSpansFrames + skippedTotal;
      return { takeSeams, takeFrames };
    };
    for (const [file, clips] of picturesByFile) {
      const overlap = overlapLength(spans(clips), takeSpans);
      const clipSeams = seams(clips);
      // Every seam adds positive frames to `takeFrames`, so a file with no seams and <= half the
      // take's played span cannot cover more than half of the take.
      if (!clipSeams.size && overlap * 2 <= takeSpansFrames) continue;
      const { takeSeams: resolvedSeams, takeFrames: resolvedFrames } =
        ensureTakeSeams();
      let cut = 0;
      for (const frame of clipSeams.keys())
        cut += resolvedSeams.get(frame) ?? 0;
      if ((overlap + cut) * 2 > resolvedFrames) alongside.add(file);
    }
  }
  const takeIds = new Set<string>();
  const takeLinks = new Set<string>();
  for (const clip of timeline.clips) {
    const file = clipFile.get(clip) ?? null;
    if (
      file === transcript.mediaPath ||
      (file !== null && alongside.has(file))
    ) {
      takeIds.add(clip.id);
      if (clip.link !== null) takeLinks.add(clip.link);
    }
  }
  const tracks = rangeTracks(timeline, true);
  return timeline.clips
    .filter(
      (clip) =>
        tracks.has(clip.track) &&
        (clip.kind === "video" || isAudioKind(clip.kind)) &&
        !takeIds.has(clip.id) &&
        (clip.link === null || !takeLinks.has(clip.link)) &&
        !hasRamp(clip),
    )
    .map(({ id }) => id);
}

/** Silence shorter than this, left with no words by a cut, only flashes past. */
const SCRAP = 0.5;

function scriptRanges(
  transcript: PlayedTranscript,
  timeline: Timeline,
  pieces: readonly Placed[],
  ranges: { from: number; to: number }[],
): CommandInput[] {
  if (!ranges.length) return [];
  const loops = pieces.filter(repeats);
  if (loops.length) {
    const changes = createIntervalIndex(ranges);
    for (const { clip } of loops)
      changes.forEachOverlap(clip.start, clipEnd(clip), () => refuseLoop(clip));
  }
  const shortenThrough = shortenedMedia(transcript, timeline);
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
 * no sliver between them. Where a piece starts or ends partway into the pause, as Tighten leaves
 * it, what it plays of the pause goes too when it is shorter than `SCRAP`. Every piece of the file that
 * plays any of a stretch loses that part, so a word a cold open repeats leaves both places, and a
 * razor inside a word or a pause leaves none of it behind. Selected words already cut change
 * nothing.
 *
 * `removed` is each range in frames, as the timeline is before the cut, with the ids of the words
 * it takes; `also` marks one the script shows none of these words in, such as the cold open's copy.
 * `silences` notes where each piece the cut took the start or end of played from or to, by the word
 * beside that edge, for Restore to give back.
 */
export function cutCommands(
  transcript: PlayedTranscript,
  timeline: Timeline,
  wordIds: ReadonlySet<string>,
  levels?: Levels,
) {
  const { fps } = timeline;
  const sourceOrder = inSourceOrder(transcript);
  const { pieces, places, playing, shown, frameAt, reach } = wordPlaces(
    transcript,
    timeline,
    sourceOrder,
  );
  const tracks = rangeTracks(timeline, true);
  const byLink = groupByLink(timeline.clips);
  const linked = (clip: Clip) =>
    clip.link === null ? [clip] : (byLink.get(clip.link) ?? [clip]);
  // With no words left, what remains is where Restore brings them back.
  const keepsWords = transcript.words.some(
    (word, index) => places[index]!.length > 0 && !wordIds.has(word.id),
  );
  /** Selected words that play together, in source time, with the words either side. */
  type Run = {
    from: number;
    to: number;
    words: TranscriptWord[];
    /** The words that still played, which the cut takes. */
    taken: Set<string>;
    last: TranscriptWord;
    shownPieces: Set<Placed>;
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
  for (const { word, index } of sourceOrder) {
    const cut = !places[index]!.length;
    if (!wordIds.has(word.id)) {
      // A cut word inside a longer one is no edge of the words around it.
      if (cut && previous && word.end <= previous.end) continue;
      if (run) {
        run.after = word;
        if (cut) {
          run.to = Math.max(run.to, word.start);
          run.cutAfter = word;
        }
      }
      run = undefined;
      cutBefore = cut ? word : undefined;
      previous = lastHeard(previous, word);
      continue;
    }
    if (!run) {
      run = {
        from: Math.min(cutBefore?.end ?? word.start, word.start),
        to: word.end,
        words: [],
        taken: new Set(),
        last: word,
        shownPieces: new Set(),
        before: previous,
        cutBefore,
      };
      runs.push(run);
    }
    run.to = Math.max(run.to, word.end);
    run.words.push(word);
    if (!cut) run.taken.add(word.id);
    run.last = lastHeard(run.last, word);
    const shownPiece = shown[index];
    if (shownPiece) run.shownPieces.add(shownPiece);
    cutBefore = cut ? word : undefined;
    previous = lastHeard(previous, word);
  }
  type Range = { from: number; to: number; also: boolean; words: Set<string> };
  /**
   * A run's frames in a piece. Beside a cut word, the edge goes to where a cut of that word left
   * the piece, or stays at the run's own word when the piece's edge lies partway into the pause.
   * A cut word that overlaps the run leaves no pause there, only a scrap of itself.
   * Quiet never moves an edge onto the piece's own first or last frame, which would erase it.
   * Razors are not edges: the pieces a razor leaves count as one.
   */
  const edges = (piece: Placed, run: Run, quiet?: Levels) => {
    const start = piece.clip.start;
    const end = start + piece.clip.duration;
    const whole = reach(piece);
    const first = run.words[0]!;
    const { last } = run;
    const overlapsBefore =
      !!run.cutBefore && run.cutBefore.end > first.start + NEAR;
    const overlapsAfter =
      !!run.cutAfter && run.cutAfter.start < last.end - NEAR;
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
      run.cutBefore && !overlapsBefore
        ? cutEdge(piece, fps, run.cutBefore, first, quiet)
        : undefined;
    const after =
      run.cutAfter && !overlapsAfter
        ? cutEdge(piece, fps, run.cutAfter, last, quiet)
        : undefined;
    const scrap = (frames: number) =>
      keepsWords &&
      toSeconds(frames, fps) < SCRAP &&
      !linked(piece.clip).some((clip) => clip.sourceRestrictions);
    // A take that opens on its recording's own first frame keeps it, and its clip.
    const takesStart =
      (run.before
        ? overlapsBefore || run.before.end <= whole.from + NEAR
        : whole.from > toSeconds(1, fps) + NEAR) &&
      scrap(frameAt(piece, first.start) - whole.start);
    const takesEnd =
      (overlapsAfter || (run.after?.start ?? Infinity) >= whole.to - NEAR) &&
      scrap(whole.end - frameAt(piece, last.end));
    return {
      from: takesStart
        ? whole.start
        : before !== undefined && before >= whole.start
          ? Math.min(end, Math.max(start, before))
          : own(first.start, piece.from < first.start - NEAR, {
              after: midpoint(run.before, -Infinity),
              upTo: middle(first),
            }),
      to: takesEnd
        ? whole.end
        : after !== undefined && after <= whole.end
          ? Math.max(start, Math.min(end, after))
          : own(last.end, piece.to > last.end + NEAR, {
              after: middle(last),
              upTo: midpoint(run.after, Infinity),
            }),
    };
  };
  const pieceIndex = createIntervalIndex(pieces);
  const stretches: {
    piece: Placed;
    run: Run;
    from: number;
    to: number;
    also: boolean;
  }[] = [];
  for (const run of runs) {
    pieceIndex.forEachOverlap(run.from, run.to, (piece) => {
      const { from, to } = edges(piece, run);
      if (to > from)
        stretches.push({
          piece,
          run,
          from,
          to,
          also: !run.shownPieces.has(piece),
        });
    });
  }
  const merge = (list: typeof stretches) => {
    const ranges: Range[] = [];
    for (const stretch of list.toSorted((a, b) => a.from - b.from)) {
      const last = ranges.at(-1);
      if (last && stretch.from <= last.to) {
        last.to = Math.max(last.to, stretch.to);
        last.also &&= stretch.also;
        for (const id of stretch.run.taken) last.words.add(id);
      } else if (stretch.to > stretch.from) {
        const { from, to, also, run } = stretch;
        ranges.push({
          from,
          to,
          also,
          words: new Set(run.taken),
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
      playing[index]!.every(({ time }) => cutAt(time) === wordIds.has(word.id)),
    );
  };
  const removed = quiet && keepsScript(quiet) ? quiet : timed;
  // The cut takes each piece's linked picture or sound with it. A clip refuses the cuts a razor
  // or ripple delete would refuse it for: inside it, or all of it. Say why, not the ripple's reason.
  const cutPieceSet = new Set(stretches.map(({ piece }) => piece));
  const checkedClips = new Set<Clip>();
  for (const { clip: cut } of cutPieceSet) {
    for (const clip of linked(cut)) {
      if (checkedClips.has(clip)) continue;
      checkedClips.add(clip);
      if (!tracks.has(clip.track))
        throw new HttpError(
          422,
          leftAlone(timeline, clip.track, "cut these words"),
        );
      const restrictions = clip.sourceRestrictions;
      if (!restrictions?.split && !restrictions?.remove) continue;
      const end = clip.start + clip.duration;
      let low = 0;
      let high = removed.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (removed[mid]!.to <= clip.start) low = mid + 1;
        else high = mid;
      }
      for (let i = low; i < removed.length; i++) {
        const { from, to } = removed[i]!;
        if (from >= end) break;
        const refused =
          clip.start < from && end > to
            ? restrictions.split && splitRefused(clip, restrictions.split)
            : clip.start >= from && end <= to
              ? restrictions.remove
              : undefined;
        if (refused) throw new HttpError(422, refused);
      }
    }
  }
  // A kept word that shares a frame with a cut stretch would lose some of its sound. Only one
  // within a frame of a cut can, so only those take exact frames.
  if (timed.length) {
    const frame = secondsOf(frames(1, timeline.fps));
    const near = timed.map(({ from, to }) => ({
      from: secondsOf(frames(from, timeline.fps)) - frame,
      to: secondsOf(frames(to, timeline.fps)) + frame,
    }));
    const cutPieces = pieces.filter((piece) => cutPieceSet.has(piece));
    const cutPieceIndex = createIntervalIndex(cutPieces);
    const checkKeptPiece = (piece: Placed, word: TranscriptWord) => {
      const start = secondsAtSource(piece.line, word.start);
      const end = secondsAtSource(piece.line, word.end);
      if (!hasOverlap(near, start, end)) return;
      const from = frameAt(piece, word.start);
      const to = frameAt(piece, word.end);
      if (hasOverlap(timed, from, to))
        throw new HttpError(
          422,
          `Cut would remove audio from the kept word "${word.text}". Select the overlapping words together.`,
        );
    };
    for (let index = 0; index < transcript.words.length; index++) {
      const word = transcript.words[index]!;
      const wordPlacesList = places[index]!;
      if (wordIds.has(word.id) || !wordPlacesList.length) continue;
      // Any piece the cut changes, as well as the ones that count the word as playing.
      for (const piece of wordPlacesList) checkKeptPiece(piece, word);
      cutPieceIndex.forEachOverlap(word.start, word.end, (piece) => {
        if (!wordPlacesList.includes(piece)) checkKeptPiece(piece, word);
      });
    }
  }
  type Taken = { word: TranscriptWord; piece: Placed; at: number };
  const taken = new Map<
    ReturnType<typeof reach>,
    { first: Taken; last: Taken }
  >();
  for (const [at, { word, index }] of sourceOrder.entries()) {
    const piece = shown[index];
    if (!piece || !wordIds.has(word.id)) continue;
    const whole = reach(piece);
    const before = taken.get(whole);
    const last = lastHeard(before?.last.word, word);
    taken.set(whole, {
      first: before?.first ?? { word, piece, at },
      last: { word: last, piece, at },
    });
  }
  const covered = (frame: number) => hasOverlap(removed, frame, frame + 1);
  // Restore can infer an earlier cut's edge across a short pause. Across a
  // recording break it needs a note to give back the full pause we took.
  const leftByCut = ({ word, piece }: Taken, beside: number, frame: number) => {
    const next = sourceOrder[beside];
    return (
      next !== undefined &&
      !places[next.index]!.length &&
      !recordingBreak(word, next.word) &&
      [levels, undefined].some(
        (quiet) => cutEdge(piece, fps, next.word, word, quiet) === frame,
      )
    );
  };
  const silences = [...taken].flatMap(([whole, { first, last }]): CutNote[] => [
    ...(covered(whole.start) && !leftByCut(first, first.at - 1, whole.start)
      ? [
          {
            words: [first.word.id],
            edges: [],
            from: Math.min(whole.from, first.word.start),
          },
        ]
      : []),
    ...(covered(whole.end - 1) && !leftByCut(last, last.at + 1, whole.end)
      ? [
          {
            words: [last.word.id],
            edges: [],
            to: Math.max(whole.to, last.word.end),
          },
        ]
      : []),
  ]);
  const commands = scriptRanges(transcript, timeline, pieces, removed);
  return { commands, removed, silences };
}

/**
 * Finds the clips that stop Script from taking a stretch out of the timeline: ones it would cut in
 * two that can't be, and pieces of a clip the page animates that would move apart.
 */
export function uncuttableClips(
  { timeline, elements }: ParsedComposition,
  transcript: PlayedTranscript,
): (from: number, to: number) => Clip[] {
  const held = ({ sourceRestrictions }: Clip) =>
    !!(sourceRestrictions?.split ?? sourceRestrictions?.words);
  const holding = timeline.clips.filter(held);
  if (!holding.length) return () => [];
  const byLink = groupByLink(timeline.clips);
  const nearby = [
    ...new Set(
      holding.flatMap((clip) =>
        clip.link === null ? [clip] : (byLink.get(clip.link) ?? [clip]),
      ),
    ),
  ];
  const tracks = rangeTracks(timeline, true);
  const shortened = new Set(shortenedMedia(transcript, timeline));
  const pieces = new Map<string, Clip[]>();
  for (const clip of holding) {
    if (!clip.sourceRestrictions?.words) continue;
    const whole = elements.get(clip.id)?.attrs[CUT_FROM_ATTRIBUTE] ?? clip.id;
    pieces.set(whole, [...(pieces.get(whole) ?? []), clip]);
  }
  const apart = [...pieces.values()].filter((group) => group.length > 1);
  return (from, to) => {
    const moves = (clip: Clip) => tracks.has(clip.track) && from <= clip.start;
    return [
      ...cutInTwo(nearby, { from, to }, timeline, tracks, shortened).filter(
        held,
      ),
      ...apart.flatMap((group) =>
        group.some(moves) && !group.every(moves) ? [group[0]!] : [],
      ),
    ];
  };
}

/**
 * Pause tightening as one ripple `removeRanges`: every pause longer than `leave` seconds, between
 * two neighbouring placed words as the timeline plays them, loses whole frames until `leave` is
 * left within a frame, from its middle, so the silence it keeps sits evenly either side. With
 * `wordIds`, only the pauses between two of those words. Two words whose stretch holds the
 * midpoint of another word that plays, such as a sentence moved between them, have no pause, nor
 * do two with another clip between them or audible sound in the middle of their gap.
 * Where the pause already has a cut in it, the stretch takes in that cut. Where an edge lands on
 * sound, the stretch slides whole to the quietest place in the pause. Tightening again changes nothing.
 * `uncuttable` gives the clips that stop a stretch from going, and `left` lists the pauses kept for one.
 */
export function tightenCommands(
  transcript: PlayedTranscript,
  timeline: Timeline,
  leave: number,
  wordIds?: ReadonlySet<string>,
  levels?: Levels,
  edges?: TightenEdges,
  uncuttable: ReturnType<typeof uncuttableClips> = () => [],
) {
  const { fps } = timeline;
  const rate = fps.num / fps.den;
  const {
    pieces,
    places,
    playing,
    shown,
    at,
    reach: playsThrough,
    audible,
  } = wordPlaces(transcript, timeline);
  const hasSound = audible && levels ? pauseSound(pieces, levels) : undefined;
  const { holdsInsert } = takeBreaks(timeline, pieces);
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
  const midpoints = playing
    .flatMap((entries) => entries.map(({ time }) => time))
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
  if (edges?.length && !wordIds && placed.length) {
    let first = Infinity;
    let last = -Infinity;
    for (const [index, plays] of places.entries()) {
      const word = transcript.words[index]!;
      for (const piece of plays) {
        first = Math.min(first, at(piece, word.start));
        last = Math.max(last, at(piece, word.end));
      }
    }
    const start = pieces.reduce(
      (time, piece) => Math.min(time, piece.clip.start),
      Infinity,
    );
    const end = pieces.reduce(
      (time, piece) => Math.max(time, piece.clip.start + piece.clip.duration),
      0,
    );
    const opening = tightenFrames(first - start / rate, leave, rate);
    const ending = tightenFrames(end / rate - last, leave, rate);
    if (edges.includes("opening") && opening > 0)
      candidates.push({
        from: start,
        to: start + opening,
        clips: pieces
          .filter((piece) => piece.start < first)
          .map((piece) => piece.clip),
      });
    if (edges.includes("ending") && ending > 0)
      candidates.push({
        from: end - ending,
        to: end,
        clips: pieces
          .filter((piece) => piece.end > last)
          .map((piece) => piece.clip),
      });
  }
  for (const [index, before] of placed.entries()) {
    const after = placed[index + 1];
    if (!after) break;
    if (
      holdsInsert(
        playsThrough(before.piece).end,
        playsThrough(after.piece).start,
      )
    )
      continue;
    if (wordIds && !(wordIds.has(before.word.id) && wordIds.has(after.word.id)))
      continue;
    const pause = after.start - before.end;
    const over = tightenFrames(pause, leave, rate);
    if (
      over <= 0 ||
      holdsMidpoint(before.end, after.start) ||
      hasSound?.(before.end, after.start)
    )
      continue;
    // Where the pause already has cuts in it, the stretch covers them, so none of the silence it
    // keeps flashes past as a clip of its own. One more frame still leaves `leave` within a frame.
    const firstCut = playsThrough(before.piece).end;
    const lastCut = playsThrough(after.piece).start;
    const covers = firstCut <= lastCut && lastCut - firstCut <= over + 1;
    const count = covers ? Math.max(over, lastCut - firstCut) : over;
    const evenly = Math.round((before.end + (pause - count / rate) / 2) * rate);
    const earliest = covers ? lastCut - count : -Infinity;
    const latest = covers ? firstCut : Infinity;
    const from = Math.min(latest, Math.max(earliest, evenly));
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
        earliest - from,
      );
      const highest = Math.min(
        reach,
        Math.floor(after.start * rate + NEAR) - from - count,
        latest - from,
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
  const left: Clip[][] = [];
  const tracks = rangeTracks(timeline, true);
  const byLink = groupByLink(timeline.clips);
  const checkedClips = new Set<Clip>();
  for (const { from, to, clips } of candidates.toSorted(
    (a, b) => a.from - b.from,
  )) {
    const last = removed.at(-1);
    if (last && from < last.to) continue;
    const stopping = uncuttable(from, to);
    if (stopping.length) {
      left.push(stopping);
      continue;
    }
    for (const cut of clips) {
      const group = cut.link === null ? [cut] : (byLink.get(cut.link) ?? [cut]);
      for (const clip of group) {
        if (checkedClips.has(clip)) continue;
        checkedClips.add(clip);
        if (!tracks.has(clip.track))
          throw new HttpError(
            422,
            leftAlone(timeline, clip.track, "tighten these pauses"),
          );
      }
    }
    removed.push({ from, to, also: false });
  }
  const commands = scriptRanges(transcript, timeline, pieces, removed);
  return { commands, removed, left };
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
  if (!removed.length) return [];
  const tracks = rangeTracks(before, true);
  const cut = new Map(after.clips.map((clip) => [clip.id, clip]));
  const startsByTrack = new Map<number, Set<number>>();
  const endsByTrack = new Map<number, Set<number>>();
  for (const clip of before.clips) {
    let starts = startsByTrack.get(clip.track);
    if (!starts) {
      starts = new Set();
      startsByTrack.set(clip.track, starts);
    }
    starts.add(clip.start);
    let ends = endsByTrack.get(clip.track);
    if (!ends) {
      ends = new Set();
      endsByTrack.set(clip.track, ends);
    }
    ends.add(clip.start + clip.duration);
  }
  const isJoined = (clip: Clip, edge: "start" | "end", at: number) =>
    edge === "end"
      ? (startsByTrack.get(clip.track)?.has(at) ?? false)
      : (endsByTrack.get(clip.track)?.has(at) ?? false);

  let sortedDisjoint = true;
  for (let i = 0; i < removed.length; i++) {
    const { from, to } = removed[i]!;
    if (!(from < to) || (i > 0 && removed[i - 1]!.to > from)) {
      sortedDisjoint = false;
      break;
    }
  }

  if (sortedDisjoint) {
    const prefix = new Float64Array(removed.length + 1);
    for (let i = 0; i < removed.length; i++) {
      prefix[i + 1] = prefix[i]! + (removed[i]!.to - removed[i]!.from);
    }
    const takenBefore = (x: number) => {
      let low = 0;
      let high = removed.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (removed[mid]!.to <= x) low = mid + 1;
        else high = mid;
      }
      let total = prefix[low]!;
      if (low < removed.length && removed[low]!.from < x)
        total += x - removed[low]!.from;
      return total;
    };
    const visible = removed.filter(({ also, words }) => !also && words.size);
    if (!visible.length) return [];
    const edgesByRange: CutEdge[][] = visible.map(() => []);
    for (const clip of before.clips) {
      if (!tracks.has(clip.track) || skip.has(clip.id)) continue;
      const left = cut.get(clip.id);
      if (!left || left.duration >= clip.duration) continue;
      const end = clip.start + clip.duration;
      const removedFrames = takenBefore(end) - takenBefore(clip.start);
      if (left.duration !== clip.duration - removedFrames) continue;

      let low = 0;
      let high = visible.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (visible[mid]!.to < end) low = mid + 1;
        else high = mid;
      }
      if (low < visible.length) {
        const { from, to } = visible[low]!;
        if (
          clip.start < from &&
          from < end &&
          end <= to &&
          !(from < end && end < to && isJoined(clip, "end", end))
        ) {
          edgesByRange[low]!.push({
            clipId: clip.id,
            edge: "end",
            frames: end - from,
            duration: left.duration,
            mediaStart: left.mediaStart,
            playbackRate: left.playbackRate,
          });
        }
      }

      low = 0;
      high = visible.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (visible[mid]!.to <= clip.start) low = mid + 1;
        else high = mid;
      }
      if (low < visible.length) {
        const { from, to } = visible[low]!;
        if (
          from <= clip.start &&
          clip.start < to &&
          to < end &&
          !(
            from < clip.start &&
            clip.start < to &&
            isJoined(clip, "start", clip.start)
          )
        ) {
          edgesByRange[low]!.push({
            clipId: clip.id,
            edge: "start",
            frames: to - clip.start,
            duration: left.duration,
            mediaStart: left.mediaStart,
            playbackRate: left.playbackRate,
          });
        }
      }
    }
    const result: { words: string[]; edges: CutEdge[] }[] = [];
    for (let i = 0; i < visible.length; i++) {
      const edges = edgesByRange[i]!;
      if (edges.length) result.push({ words: [...visible[i]!.words], edges });
    }
    return result;
  }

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
    .filter(({ also, words }) => !also && words.size)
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
        const joined = from < at && at < to && isJoined(clip, edge.edge, at);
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

/** Says how many pauses Tighten kept, and which clips it kept them for. */
export function pausesLeft(left: readonly Clip[][]) {
  const names = [...new Set(left.flat().map(clipName))];
  const shown =
    names.length > 3
      ? [...names.slice(0, 2), `${names.length - 2} more`]
      : names;
  return `Left ${left.length} ${left.length === 1 ? "pause" : "pauses"} as ${left.length === 1 ? "it was" : "they were"}, because ${new Intl.ListFormat("en").format(shown)} can't be cut there.`;
}

/**
 * Refuses an edit that would cut a clip the page animates, or move one piece of it away from
 * another: the animation stays where it was.
 */
export function keepAnimatedPieces(
  { timeline, elements }: ParsedComposition,
  {
    shifts,
    splitClipIds,
  }: {
    shifts: ReadonlyMap<string, number>;
    splitClipIds: ReadonlySet<string>;
  },
) {
  const moved = new Map<string, number>();
  for (const clip of timeline.clips) {
    if (!clip.sourceRestrictions?.words) continue;
    if (splitClipIds.has(clip.id))
      throw new HttpError(
        422,
        splitRefused(clip, clip.sourceRestrictions.words),
      );
    const whole = elements.get(clip.id)?.attrs[CUT_FROM_ATTRIBUTE] ?? clip.id;
    const shift = shifts.get(clip.id) ?? 0;
    // Each piece's distance is between two times rounded to a millionth, so equal ones can differ
    // by that much. A frame is thousands of times more.
    if (Math.abs(shift - (moved.get(whole) ?? shift)) > 2e-6)
      throw new HttpError(
        422,
        `Script can't change the words at a cut in ${clipName(clip)}. The page animates it, so the piece after the cut would fall out of step. Edit it in the timeline instead.`,
      );
    moved.set(whole, shift);
  }
}

/** Whether a clip is still as the cut that noted its edge left it. */
const asNoted = (clip: Clip | undefined, edge: CutEdge) =>
  clip !== undefined &&
  clip.duration === edge.duration &&
  clip.playbackRate === edge.playbackRate &&
  (clip.mediaStart === null || edge.mediaStart === null
    ? clip.mediaStart === edge.mediaStart
    : Math.abs(clip.mediaStart - edge.mediaStart) <= NEAR);

/** Whether any of a transcript's file plays, so Restore has a piece to bring words back beside. */
export const takePlays = (transcript: PlayedTranscript, timeline: Timeline) =>
  collectPieces(transcript, timeline).pieces.length > 0;

/** Where a cut that left none of the take's file playing took its clips from. */
export function takenPlaces(
  transcript: PlayedTranscript,
  before: Timeline,
  after: Timeline,
  removed: ReturnType<typeof cutCommands>["removed"],
): CutTake["places"] {
  const left = new Set(after.clips.map(({ id }) => id));
  const byLink = groupByLink(before.clips);
  const gone = before.clips.filter(
    (clip) =>
      !left.has(clip.id) &&
      [clip, ...(clip.link === null ? [] : (byLink.get(clip.link) ?? []))].some(
        (other) => ofTranscriptFile(other, transcript),
      ),
  );
  let closed = 0;
  return removed.flatMap(({ from, to }) => {
    const at = from - closed;
    closed += to - from;
    const clips = gone.filter(({ start }) => from <= start && start < to);
    if (!clips.length) return [];
    const tracks = new Set(clips.map(({ track }) => track));
    const beside = after.clips.filter(({ track }) => tracks.has(track));
    return [
      {
        clipIds: clips.map(({ id }) => id),
        at,
        before: beside.find((clip) => clipEnd(clip) === at)?.id,
        after: beside.find((clip) => clip.start === at)?.id,
      },
    ];
  });
}

/**
 * A Script restore of a take with nothing left on the timeline. The clips that played the words go
 * back where the cut took them from, with their settings and on their tracks, and the words left
 * out of the selection are cut again. Words the take had lost before then come back beside those,
 * as `restoreCommands` brings back any. `cut` is what the second cut took, for its own notes.
 */
export function restoreTake(
  transcript: PlayedTranscript,
  timeline: Timeline,
  wordIds: ReadonlySet<string>,
  newId: (base: string) => string,
  saved: { clips: readonly Clip[]; places: CutTake["places"] },
  levels?: Levels,
  notes: readonly CutNote[] = [],
) {
  const { fps } = timeline;
  const places = saved.places.map((place, index) => ({
    ...place,
    id: `take-${index}`,
    clips: saved.clips.filter(({ id }) => place.clipIds.includes(id)),
  }));
  const played = new Map(
    places.map((place) => [
      place,
      collectPieces(transcript, { ...timeline, clips: place.clips }).pieces,
    ]),
  );
  const holds = (place: (typeof places)[number], word: TranscriptWord) =>
    played
      .get(place)!
      .some(
        ({ source }) =>
          sourceVs(source.from, middle(word)) <= 0 &&
          sourceVs(source.to, middle(word)) > 0,
      );
  const wanted = transcript.words.filter(({ id }) => wordIds.has(id));
  let chosen = places.filter((place) =>
    wanted.some((word) => holds(place, word)),
  );
  if (!chosen.length) {
    const at = middle(wanted[0]!);
    const away = (place: (typeof places)[number]) =>
      Math.min(
        ...played
          .get(place)!
          .map(({ from, to }) => Math.max(from - at, at - to)),
      );
    chosen = places
      .toSorted((a, b) => away(a) - away(b))
      .slice(0, 1)
      .filter((place) => played.get(place)!.length);
  }
  const commands: CommandInput[] = [];
  const clipboards = new Map(places.map(({ id, clips }) => [id, clips]));
  let state = timeline;
  const run = (added: CommandInput[]) => {
    try {
      state = applyAll(
        state,
        added.map((command) => CommandSchema.parse(command)),
        { clipboards },
      );
    } catch (error) {
      throw error instanceof TimelineError
        ? new HttpError(422, error.message)
        : error;
    }
    commands.push(...added);
  };
  for (const place of chosen.toReversed()) {
    const find = (id: string | undefined) =>
      state.clips.find((clip) => clip.id === id);
    const before = find(place.before);
    const at = before
      ? clipEnd(before)
      : (find(place.after)?.start ?? Math.min(place.at, state.duration));
    const start = Math.min(...place.clips.map((clip) => clip.start));
    const length = Math.max(...place.clips.map(clipEnd)) - start;
    const edges = notes
      .filter(({ words }) =>
        words.every((id) =>
          transcript.words.some((word) => word.id === id && holds(place, word)),
        ),
      )
      .flatMap(({ edges }) => edges)
      .filter((edge) => {
        const clip = find(edge.clipId);
        return (
          clip &&
          asNoted(clip, edge) &&
          edge.frames <= length &&
          (edge.edge === "end" ? clipEnd(clip) : clip.start) === at
        );
      });
    run([
      {
        type: "paste",
        clipboardId: place.id,
        at,
        mode: "restore",
        ids: Object.fromEntries(place.clips.map(({ id }) => [id, [newId(id)]])),
      },
    ]);
    // Media the cut trimmed here, such as a title that started inside it, gets its edge back.
    for (const { clipId, edge, frames } of edges)
      try {
        run([
          {
            type: "trim",
            clipId,
            edge,
            to: edge === "end" ? at + frames : at + length - frames,
          },
        ]);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
      }
  }
  const plays = () => {
    const { places } = wordPlaces(transcript, state);
    return new Set(
      transcript.words.flatMap(({ id }, index) =>
        places[index]!.length ? [id] : [],
      ),
    );
  };
  const back = plays();
  const missing = new Set([...wordIds].filter((id) => !back.has(id)));
  if (missing.size)
    run(restoreCommands(transcript, state, missing, newId, levels, notes));
  const extra = new Set([...plays()].filter((id) => !wordIds.has(id)));
  if (!extra.size) return { commands, clipboards, cut: undefined };
  const before = state;
  const cut = cutCommands(transcript, state, extra, levels);
  commands.push(...cut.commands);
  return { commands, clipboards, cut: { ...cut, before, wordIds: extra } };
}

/**
 * A Script restore as engine commands, the inverse of a cut. Each stretch of selected cut words
 * comes back with the silence beside it, up to a kept piece it touches or the adjacent cut word.
 * Across recording breaks only a cut note can restore the whole pause beside a cut word.
 * The piece it touches plays on into the words, a ripple trim: the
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
  const order = inSourceOrder(transcript);
  const { pieces, places } = wordPlaces(transcript, timeline, order);
  const pieceTos = Float64Array.from(pieces, (piece) => piece.to).sort();
  /** The stretch of source no piece plays around a time, by where the pieces either side leave off. */
  const gapFrom = (at: number) => {
    let low = 0;
    let high = pieceTos.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (pieceTos[mid]! <= at) low = mid + 1;
      else high = mid;
    }
    return low > 0 ? Math.max(-1, pieceTos[low - 1]!) : -1;
  };
  const gapTo = (at: number) => {
    let low = 0;
    let high = pieces.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (pieces[mid]!.from < at) low = mid + 1;
      else high = mid;
    }
    return low < pieces.length ? pieces[low]!.from : Infinity;
  };
  // Where the pieces a cut took the start or end of played from and to, by the word beside the edge.
  const startsAt = new Map<string, number>();
  const endsAt = new Map<string, number>();
  for (const { words, from, to } of notes) {
    if (from !== undefined) startsAt.set(words[0]!, from);
    if (to !== undefined) endsAt.set(words[0]!, to);
  }
  const stretches: {
    words: TranscriptWord[];
    last: TranscriptWord;
    at: number;
    from: number;
    to: number;
  }[] = [];
  let open: (typeof stretches)[number] | undefined;
  for (let orderIndex = 0; orderIndex < order.length; orderIndex++) {
    const { word, index } = order[orderIndex]!;
    if (!wordIds.has(word.id) || places[index]!.length) {
      open = undefined;
      continue;
    }
    const mid = middle(word);
    const from = gapFrom(mid);
    const to = gapTo(mid);
    if (
      open &&
      open.from === from &&
      open.to === to &&
      !startsAt.has(word.id) &&
      mid < (endsAt.get(open.last.id) ?? Infinity)
    ) {
      open.words.push(word);
      open.last = lastHeard(open.last, word);
    } else {
      open = { words: [word], last: word, at: orderIndex, from, to };
      stretches.push(open);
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
  /** Runs a step the restore can do without, such as a join, and says whether the engine took it. */
  const attempt = (command: CommandInput) => {
    try {
      state = apply(state, CommandSchema.parse(command));
    } catch (error) {
      if (error instanceof TimelineError) return false;
      throw error;
    }
    commands.push(command);
    return true;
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
    const before = state.clips;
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
    // A split normally leaves continuous sound. This copy slips to another part
    // of the recording, so keep the old edge fade and mirror it across the join.
    for (const original of before) {
      const right = ids[original.id]?.[0];
      const fade = at === "end" ? original.fadeOut : original.fadeIn;
      if (!right || !fade || !takesFade(original)) continue;
      run({ type: "setClip", clipId: original.id, fadeOut: fade });
      run({ type: "setClip", clipId: right, fadeIn: fade });
    }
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
  const timelineById = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const intact = (edge: CutEdge) =>
    asNoted(timelineById.get(edge.clipId), edge);
  const byMiddle = transcript.words.map((word) => ({
    word,
    mid: middle(word),
  }));
  let middlesSorted = true;
  for (let i = 1; i < byMiddle.length; i++) {
    if (byMiddle[i - 1]!.mid > byMiddle[i]!.mid) {
      middlesSorted = false;
      break;
    }
  }
  if (!middlesSorted) byMiddle.sort((a, b) => a.mid - b.mid);
  const apart = (
    from: number,
    to: number,
    stretchSet: ReadonlySet<TranscriptWord>,
  ) => {
    let low = 0;
    let high = byMiddle.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (byMiddle[mid]!.mid < from) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < byMiddle.length && byMiddle[i]!.mid < to; i++) {
      if (!stretchSet.has(byMiddle[i]!.word)) return true;
    }
    return false;
  };
  const remainingCut = transcript.words
    .flatMap((word, index) =>
      !wordIds.has(word.id) && !places[index]!.length
        ? [{ word, index, from: word.start, to: word.end }]
        : [],
    )
    .sort((a, b) => a.from - b.from);
  const remainingCutIndex = createIntervalIndex(remainingCut);
  const noteKey = (ids: readonly string[]) => JSON.stringify([...ids].sort());
  const notesByKey = new Map<string, CutEdge[]>();
  const duplicateWordNotes: CutNote[] = [];
  for (const note of notes) {
    const unique = new Set(note.words);
    if (unique.size !== note.words.length) {
      duplicateWordNotes.push(note);
      continue;
    }
    const key = noteKey(note.words);
    const list = notesByKey.get(key);
    if (list) list.push(...note.edges);
    else notesByKey.set(key, [...note.edges]);
  }
  const ofFileBySrc = new Map<string, boolean>();
  const isTranscriptClip = (clip: Clip) => {
    if (clip.src === null) return false;
    let match = ofFileBySrc.get(clip.src);
    if (match === undefined) {
      match = ofTranscriptFile(clip, transcript);
      ofFileBySrc.set(clip.src, match);
    }
    return match;
  };
  type SourceBounds = {
    source: { from: SourceTime; to: SourceTime };
    from: number;
    to: number;
  };
  const boundsKey = (clip: Clip) =>
    `${clip.duration}|${clip.mediaStart}|${clip.playbackRate}|${clip.automation ?? ""}|${clip.loop ? 1 : 0}`;
  const boundsCache = new Map<string, SourceBounds>();
  for (const piece of pieces) {
    boundsCache.set(boundsKey(piece.clip), {
      source: piece.source,
      from: piece.from,
      to: piece.to,
    });
  }
  const boundsOf = (clip: Clip): SourceBounds => {
    const key = boundsKey(clip);
    let cached = boundsCache.get(key);
    if (!cached) {
      const line = resolveClip(clip, fps);
      const source = {
        from: sourceAt(line, frames(clip.start, fps)),
        to: sourceAt(line, frames(clip.start + clip.duration, fps)),
      };
      cached = {
        source,
        from: sourceSeconds(source.from),
        to: sourceSeconds(source.to),
      };
      boundsCache.set(key, cached);
    }
    return cached;
  };
  type LightPiece = SourceBounds & { clip: Clip };
  const activePieces = (current: Timeline): LightPiece[] =>
    speechClips(current, isTranscriptClip)
      .clips.map((clip) => ({ clip, ...boundsOf(clip) }))
      .sort((a, b) => a.from - b.from);
  const materializePiece = (light: LightPiece): Placed => {
    const { clip, source, from, to } = light;
    const line = resolveClip(clip, fps);
    return {
      clip,
      line,
      source,
      from,
      to,
      start: secondsOf(frames(clip.start, fps)),
      end: secondsOf(frames(clip.start + clip.duration, fps)),
    };
  };
  /** The pieces either side of a stretch, and the ones it touches. */
  const around = ({ words: stretch, last, at }: (typeof stretches)[number]) => {
    const first = stretch[0]!;
    const stretchSet = new Set(stretch);
    const currentPieces = activePieces(state);
    let cachedShown: (Placed | undefined)[] | undefined;
    const getShown = () =>
      (cachedShown ??= placeWords(
        transcript,
        currentPieces.map(materializePiece),
        order,
      ).shown);
    // Where the script shows the nearest kept word on a side: of two pieces that leave off at the
    // same moment, such as the take and a cold open's copy, the words come back beside that one.
    const shownBeside = (from: number, step: -1 | 1) => {
      const shown = getShown();
      for (let i = from; i >= 0 && i < order.length; i += step) {
        const piece = shown[order[i]!.index];
        if (piece) return piece.clip;
      }
      return undefined;
    };
    const nearest = (
      side: LightPiece[],
      edge: (piece: LightPiece) => number,
      beside: () => Clip | undefined,
    ) => {
      if (!side.length) return undefined;
      let bestEdge = Infinity;
      let bestPiece: LightPiece | undefined;
      let tied = false;
      for (const piece of side) {
        const value = edge(piece);
        if (value < bestEdge) {
          bestEdge = value;
          bestPiece = piece;
          tied = false;
        } else if (value === bestEdge) {
          tied = true;
        }
      }
      if (!tied) return bestPiece;
      const target = beside();
      return side.reduce<LightPiece | undefined>((best, piece) => {
        if (!best || edge(piece) < edge(best)) return piece;
        if (edge(piece) > edge(best) || best.clip === target) return best;
        return piece.clip === target || piece.clip.start < best.clip.start
          ? piece
          : best;
      }, undefined);
    };
    const firstMid = middle(first);
    const lastMid = middle(last);
    const earlier = nearest(
      currentPieces.filter((piece) => sourceVs(piece.source.to, firstMid) <= 0),
      (piece) => -piece.to,
      () => shownBeside(at - 1, -1),
    );
    const later = nearest(
      currentPieces.filter(
        (piece) => sourceVs(piece.source.from, lastMid) >= 0,
      ),
      (piece) => piece.from,
      () => shownBeside(at + stretch.length, 1),
    );
    // Silence touching a kept piece comes back with the words; a cut word left out keeps them apart.
    // So does silence that was not playing when the cut took them.
    const startAt = startsAt.get(first.id);
    const endAt = endsAt.get(last.id);
    const halfFrame = (piece: LightPiece) =>
      (toSeconds(1, fps) / 2) * piece.clip.playbackRate;
    const touchesEarlier =
      earlier &&
      (startAt === undefined || earlier.to > startAt - halfFrame(earlier)) &&
      !apart(earlier.to, first.start, stretchSet)
        ? earlier
        : undefined;
    const touchesLater =
      later &&
      (endAt === undefined || later.from < endAt + halfFrame(later)) &&
      !apart(last.end, later.from, stretchSet)
        ? later
        : undefined;
    return {
      stretchSet,
      earlier,
      later,
      startAt,
      endAt,
      touchesEarlier,
      touchesLater,
    };
  };
  // Cuts made off the frame grid leave the pieces part of a frame apart in the file, which would show a
  // picture twice or skip one where they meet again. Each picks up a whole number of frames on from
  // the piece before it. Starts written to the microsecond can sit two apart and still meet.
  const align = (clip: Clip, from: number) => {
    const frame = secondsOf(frames(1, fps)) * clip.playbackRate;
    const own = boundsOf(clip);
    const off = own.from - from - Math.round((own.from - from) / frame) * frame;
    if (Math.abs(off) <= 2 * NEAR || hasRamp(clip)) return;
    if (repeats({ clip, source: own.source })) refuseLoop(clip);
    const next = state.clips.find(
      (other) =>
        other.track === clip.track &&
        other.src === clip.src &&
        other.start === clip.start + clip.duration &&
        Math.abs(boundsOf(other).from - own.to) <= 2 * NEAR,
    );
    const pickUp = (mediaStart: number) =>
      attempt({ type: "setTiming", clipId: clip.id, mediaStart });
    // The file can lack the part of a frame a later start takes at its end.
    if (!pickUp(own.from - off) && !(off < 0 && pickUp(own.from - off - frame)))
      return;
    if (next) align(next, boundsOf(find(clip.id)).to);
  };
  const offGrid = pieces.some(({ clip, from }) => {
    const frame = secondsOf(frames(1, fps)) * clip.playbackRate;
    const apart = (from - pieces[0]!.from) / frame;
    return Math.abs(apart - Math.round(apart)) * frame > 2 * NEAR;
  });
  if (offGrid)
    for (const stretch of stretches) {
      const { touchesEarlier, touchesLater } = around(stretch);
      if (
        touchesEarlier &&
        touchesLater &&
        touchesEarlier.clip.track === touchesLater.clip.track &&
        touchesEarlier.clip.start + touchesEarlier.clip.duration ===
          touchesLater.clip.start &&
        touchesEarlier.clip.playbackRate === touchesLater.clip.playbackRate
      )
        align(touchesLater.clip, touchesEarlier.to);
    }
  for (const entry of stretches.toReversed()) {
    const { words: stretch, last, at } = entry;
    const first = stretch[0]!;
    const {
      stretchSet,
      earlier,
      later,
      startAt,
      endAt,
      touchesEarlier,
      touchesLater,
    } = around(entry);
    const neighbourLight = touchesEarlier ?? touchesLater ?? earlier ?? later;
    if (!neighbourLight)
      throw new HttpError(
        422,
        "None of this take's file is on the timeline, so its words have nowhere to come back to. Place the file again to restore them.",
      );
    if (repeats(neighbourLight)) refuseLoop(neighbourLight.clip);
    const neighbour = materializePiece(neighbourLight);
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
      if (recordingBreak(word, entry.word))
        return word.start > entry.word.end
          ? own - QUIET_REACH
          : own + QUIET_REACH;
      const frame = cutEdge(neighbour, fps, entry.word, word, quiet);
      return outer(
        own,
        sourceSeconds(sourceAt(neighbour.line, frames(frame, fps))),
      );
    };
    const span = (quiet: Levels | undefined) => ({
      from:
        touchesEarlier?.to ??
        startAt ??
        beside(order[at - 1], first, first.start, Math.min, quiet),
      to:
        touchesLater?.from ??
        endAt ??
        beside(order[at + stretch.length], last, last.end, Math.max, quiet),
    });
    const { from, to } = span(levels);
    // A word that stays cut would be partly heard again, judged by word times in frames.
    const timed = span(undefined);
    const clipLine = resolveClip(clip, fps);
    const frameOf = (source: number) =>
      Number(nearestFrame(positionAtSource(clipLine, source), fps));
    let uncut: TranscriptWord | undefined;
    if (remainingCut.length) {
      const fromFrame = frameOf(timed.from);
      const toFrame = frameOf(timed.to);
      const minEnd = sourceSeconds(
        sourceAt(clipLine, frames(fromFrame - 1, fps)),
      );
      const maxStart = sourceSeconds(
        sourceAt(clipLine, frames(toFrame + 1, fps)),
      );
      let bestIndex = Infinity;
      remainingCutIndex.forEachOverlap(minEnd, maxStart, ({ word, index }) => {
        if (
          index < bestIndex &&
          frameOf(word.start) < toFrame &&
          frameOf(word.end) > fromFrame
        ) {
          bestIndex = index;
          uncut = word;
        }
      });
    }
    const foundUncut: TranscriptWord | undefined = uncut;
    if (foundUncut) {
      const restored =
        stretch.find(
          (word) => word.start < foundUncut.end && word.end > foundUncut.start,
        ) ?? first;
      throw new HttpError(
        422,
        `Restoring "${restored.text}" would bring back part of "${foundUncut.text}", which stays cut. Select the overlapping words together.`,
      );
    }
    // Where the words come back when they touch a kept piece, and the edges the cut that took
    // exactly these words noted there, while each clip is still as that cut left it.
    const point = touchesEarlier
      ? clip.start + clip.duration
      : touchesLater
        ? clip.start
        : startAt === undefined && endAt === undefined
          ? undefined
          : neighbourLight === earlier
            ? clip.start + clip.duration
            : clip.start;
    const ids = new Set(stretch.map(({ id }) => id));
    const candidateEdges: CutEdge[] = [];
    if (point !== undefined) {
      const keyed = notesByKey.get(noteKey([...ids]));
      if (keyed) candidateEdges.push(...keyed);
      for (const note of duplicateWordNotes) {
        if (
          note.words.length === ids.size &&
          note.words.every((id) => ids.has(id))
        )
          candidateEdges.push(...note.edges);
      }
    }
    const stateById = candidateEdges.length
      ? new Map(state.clips.map((other) => [other.id, other]))
      : undefined;
    const noted = candidateEdges.filter((edge) => {
      const now = stateById!.get(edge.clipId);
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
    // A transcript can end its last word after the file does.
    const mediaEnd = clipEnd(clip) + framesAfterOut(clip, fps);
    const length =
      own?.frames ??
      Math.min(frameOn(clip, to, fps), mediaEnd) - frameOn(clip, from, fps);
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
    const id = copy(clip, neighbourLight === earlier ? "end" : "start", length);
    const piece = find(id);
    // The copy stays its own piece: Join Clips joins only pieces already saved.
    run({
      type: "slip",
      clipId: id,
      by: frameOn(piece, from, fps) - piece.start,
    });
    if (neighbourLight === later)
      regainHeads(
        headless,
        edge,
        length,
        frameOn(clip, later.from, fps) - frameOn(clip, from, fps),
      );
    if (point !== undefined) regainEdges(point);
  }
  return commands;
}
