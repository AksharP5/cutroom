import { canonicalSeconds, clipEnd, mergeRanges } from "./apply";
import { resolveClip } from "./clipTiming";
import { frames, sourceAt, sourceSeconds } from "./piece";
import type { Clip, Fps, SourceRanges, Timeline } from "./schema";
import { hasRamp } from "./speed";
import { frameTime } from "./time";

type Range = readonly [from: number, to: number];

/** The seconds of its file a clip plays between two timeline frames. */
export function playedSource(clip: Clip, from: number, to: number, fps: Fps) {
  const line = hasRamp(clip) ? resolveClip(clip, fps) : null;
  const at = (frame: number) =>
    canonicalSeconds(
      line
        ? sourceSeconds(sourceAt(line, frames(frame, fps)))
        : (clip.mediaStart ?? 0) +
            frameTime(frame - clip.start, fps) * clip.playbackRate,
    );
  return [at(from), at(to)] as const;
}

/** What the timeline plays of `src`, on any track. */
export const playedRanges = (
  clips: readonly Clip[],
  plays: (src: string) => boolean,
  fps: Fps,
) =>
  mergeRanges(
    clips.flatMap((clip) =>
      clip.src !== null && clip.mediaStart !== null && plays(clip.src)
        ? [playedSource(clip, clip.start, clipEnd(clip), fps)]
        : [],
    ),
  );

/** `ranges` without `taken`; both in order and apart. Rounding leaves nothing shorter than `least`. */
export function withoutRanges(
  ranges: readonly Range[],
  taken: readonly Range[],
  least = 0,
): [number, number][] {
  const left: [number, number][] = [];
  let next = 0;
  for (const [start, end] of ranges) {
    let from = start;
    while (next < taken.length && taken[next]![1] <= from) next++;
    for (let at = next; at < taken.length && taken[at]![0] < end; at++) {
      if (taken[at]![0] - from > least) left.push([from, taken[at]![0]]);
      from = Math.max(from, taken[at]![1]);
    }
    if (end - from > least) left.push([from, end]);
  }
  return left;
}

/** The stretches of cut words between the words `played` still plays, one for each run of them. */
export function cutWordRanges(
  words: readonly { start: number; end: number }[],
  played: readonly Range[],
) {
  const cut: [number, number][] = [];
  let next = 0;
  let running = false;
  for (const { start, end } of words.toSorted(
    (a, b) => a.start + a.end - b.start - b.end,
  )) {
    const middle = (start + end) / 2;
    while (next < played.length && played[next]![1] <= middle) {
      next++;
      running = false;
    }
    if (next < played.length && played[next]![0] <= middle) {
      running = false;
      continue;
    }
    const last = cut.at(-1);
    if (running && last) last[1] = Math.max(last[1], end);
    else cut.push([start, end]);
    running = true;
  }
  return cut;
}

/** `timeline.takenByRipple` with what `clips` play between `from` and `to`, for files that have a script. */
export function takeByRipple(
  timeline: Timeline,
  clips: readonly Clip[],
  from: (track: number) => number,
  duration: number,
): SourceRanges | undefined {
  const { cutWords, fps } = timeline;
  if (!cutWords) return timeline.takenByRipple;
  const taken = { ...timeline.takenByRipple };
  for (const clip of clips) {
    if (clip.src === null || clip.mediaStart === null || !cutWords[clip.src])
      continue;
    const start = Math.max(clip.start, from(clip.track));
    const end = Math.min(clipEnd(clip), from(clip.track) + duration);
    if (start < end)
      taken[clip.src] = mergeRanges([
        ...(taken[clip.src] ?? []),
        playedSource(clip, start, end, fps),
      ]);
  }
  return Object.keys(taken).length ? taken : undefined;
}

/** Forgets what a ripple took once it plays again or its file leaves the timeline. */
export function settleTaken(timeline: Timeline): Timeline {
  const { takenByRipple, clips, fps } = timeline;
  if (!takenByRipple) return timeline;
  const halfFrame = fps.den / fps.num / 2;
  const kept = Object.entries(takenByRipple).flatMap(([src, taken]) => {
    const played = playedRanges(clips, (other) => other === src, fps);
    const left = played.length ? withoutRanges(taken, played, halfFrame) : [];
    return left.length ? [[src, left] as const] : [];
  });
  const { takenByRipple: _taken, ...rest } = timeline;
  return kept.length
    ? { ...rest, takenByRipple: Object.fromEntries(kept) }
    : rest;
}

/**
 * For each file with a script, the source a clip that only follows a ripple must not play into:
 * its cut words, with whatever this batch has cut since `before`. `taken` is what a ripple took
 * out of it, which may come back.
 */
export function followerLimits(timeline: Timeline, before: Timeline) {
  const { cutWords, takenByRipple, clips, fps } = timeline;
  return new Map(
    Object.entries(cutWords ?? {}).map(([src, words]) => {
      const plays = (other: string) => other === src;
      const taken = takenByRipple?.[src] ?? [];
      const cut =
        before.clips === clips
          ? words
          : mergeRanges([
              ...words,
              ...withoutRanges(
                playedRanges(before.clips, plays, fps),
                playedRanges(clips, plays, fps),
              ),
            ]);
      return [src, { cut: withoutRanges(cut, taken), taken }] as const;
    }),
  );
}
