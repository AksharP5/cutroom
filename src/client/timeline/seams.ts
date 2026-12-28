import { create } from "zustand";
import { firstRangeEndingAfter } from "../../shared/timeline/apply";
import type { Clip, Command, Timeline } from "../../shared/timeline/schema";

/** A lane an edit changed, and the frame its mark goes at. */
export interface Seam {
  track: number;
  frame: number;
}

interface Marks {
  projectId: string;
  composition: string;
  /** Counts the edits that drew marks, so each draws anew and its fade starts again. */
  edit: number;
  seams: Seam[];
}

/** The marks of the last keyboard edit, Undo or Redo, until their fade ends. */
export const useSeams = create<{ marks: Marks | null }>(() => ({
  marks: null,
}));
let edits = 0;

/** Draws `seams` on `composition`'s lanes. */
export function showSeams(
  projectId: string,
  composition: string,
  seams: readonly Seam[],
) {
  if (!seams.length) return;
  useSeams.setState({
    marks: { projectId, composition, edit: ++edits, seams: [...seams] },
  });
}

/** Takes the marks of edit `edit` away once they have faded, unless a newer edit drew its own. */
export function endSeams(edit: number) {
  if (useSeams.getState().marks?.edit === edit)
    useSeams.setState({ marks: null });
}

const end = (clip: Clip) => clip.start + clip.duration;

/** The clips a command names. */
function namedBy(command: Command): string[] {
  if ("clipIds" in command) return command.clipIds ?? [];
  if ("clipId" in command && command.clipId !== undefined)
    return [command.clipId];
  if (
    command.type === "roll" ||
    command.type === "join" ||
    command.type === "swap" ||
    command.type === "setTransition"
  )
    return [command.from, command.to];
  return [];
}

/** `ids` and every clip linked to one of them, in either timeline. */
function withPartners(ids: Iterable<string>, timelines: readonly Timeline[]) {
  const named = new Set(ids);
  for (const timeline of timelines) {
    const links = new Set(
      timeline.clips.flatMap((clip) =>
        named.has(clip.id) && clip.link ? [clip.link] : [],
      ),
    );
    for (const clip of timeline.clips)
      if (clip.link && links.has(clip.link)) named.add(clip.id);
  }
  return named;
}

/** The empty frames around `at` on `track`, or null when a clip covers it. */
function gapAt(timeline: Timeline, track: number, at: number) {
  const lane = timeline.clips.filter((clip) => clip.track === track);
  if (lane.some((clip) => clip.start <= at && at < end(clip))) return null;
  const from = Math.max(0, ...lane.filter((clip) => end(clip) <= at).map(end));
  const to = Math.min(
    ...lane.filter((clip) => clip.start > at).map((clip) => clip.start),
  );
  return Number.isFinite(to) && to > from ? { from, to } : null;
}

/** The latest frame any clip of `timeline` reaches. */
const length = (timeline: Timeline) => Math.max(0, ...timeline.clips.map(end));

/**
 * Where `commands` changed each lane from `before` to `after`: one frame per lane. Time a ripple
 * or range delete removed marks, at its start, each lane whose material in it the edit changed,
 * so a locked lane, or a lane whose clips only moved up, is left alone. Elsewhere a clip marks
 * where it changed: a cut, a trimmed end, a clip added or taken out, or the place a clip the
 * commands named moved to. The same commands mark their Undo and Redo, read the other way.
 */
export function seamsOf(
  before: Timeline,
  after: Timeline,
  commands: readonly Command[],
): Seam[] {
  const seams = new Map<number, number>();
  const mark = (track: number, frame: number) =>
    seams.set(track, Math.min(frame, seams.get(track) ?? Infinity));
  const timelines = [before, after];
  const named = withPartners(commands.flatMap(namedBy), timelines);
  const handled = new Set<string>();
  const counterparts = new Map(
    timelines.map((timeline) => [
      timeline,
      new Map(
        (timeline === before ? after : before).clips.map((clip) => [
          clip.id,
          clip,
        ]),
      ),
    ]),
  );
  const changed = (timeline: Timeline, clip: Clip) => {
    const other = counterparts.get(timeline)!.get(clip.id);
    return (
      !other ||
      other.start !== clip.start ||
      other.duration !== clip.duration ||
      other.track !== clip.track ||
      other.mediaStart !== clip.mediaStart
    );
  };

  const markCuts = (timeline: Timeline, ranges: [number, number][]) => {
    // The first cut reaching each clip wins. A range inside an earlier one
    // cannot win, so the remaining ranges are sorted by both start and end.
    const candidates: [number, number][] = [];
    for (const range of ranges.sort(([a], [b]) => a - b))
      if (range[1] > (candidates.at(-1)?.[1] ?? -Infinity))
        candidates.push(range);
    if (!candidates.length) return;
    for (const clip of timeline.clips) {
      const range = candidates[firstRangeEndingAfter(candidates, clip.start)];
      if (range && range[0] < end(clip) && changed(timeline, clip)) {
        mark(clip.track, range[0]);
        handled.add(clip.id);
      }
    }
  };
  for (const command of commands) {
    if (command.type === "remove" && command.ripple) {
      const ids =
        commands.length === 1
          ? named
          : withPartners(command.clipIds, timelines);
      // The removed clips are in `before` for the edit and in `after` for its Undo.
      const timeline = before.clips.some((clip) => ids.has(clip.id))
        ? before
        : after;
      const ranges: [number, number][] = [];
      for (const clip of timeline.clips)
        if (ids.has(clip.id)) ranges.push([clip.start, end(clip)]);
      markCuts(timeline, ranges);
    }
    // A range is cut out of the longer timeline: the edit's before, or its Undo's after.
    if (command.type === "removeRange" || command.type === "removeRanges") {
      const ranges =
        command.type === "removeRange" ? [command] : command.ranges;
      markCuts(
        length(after) > length(before) ? after : before,
        ranges.map(({ from, to }) => [from, to]),
      );
    }
    if (command.type === "closeGap")
      for (const timeline of timelines) {
        const gap = gapAt(timeline, command.track, command.at);
        if (gap) {
          mark(command.track, gap.from);
          markCuts(timeline, [[gap.from, gap.to]]);
          break;
        }
      }
  }

  const previous = new Map(before.clips.map((clip) => [clip.id, clip]));
  for (const clip of after.clips) {
    const old = previous.get(clip.id);
    previous.delete(clip.id);
    if (old === clip || handled.has(clip.id)) continue;
    if (!old) {
      mark(clip.track, clip.start);
      continue;
    }
    const moved = old.start !== clip.start || old.track !== clip.track;
    const reshaped =
      old.duration !== clip.duration || old.mediaStart !== clip.mediaStart;
    if (!reshaped) {
      // A clip only carried along by the edit is not where it landed.
      if (moved && named.has(clip.id)) mark(clip.track, clip.start);
      continue;
    }
    if (old.start !== clip.start)
      mark(clip.track, Math.min(old.start, clip.start));
    else if (old.mediaStart !== clip.mediaStart) mark(clip.track, clip.start);
    else mark(clip.track, Math.min(end(old), end(clip)));
  }
  for (const gone of previous.values())
    if (!handled.has(gone.id)) mark(gone.track, gone.start);
  return [...seams].map(([track, frame]) => ({ track, frame }));
}
