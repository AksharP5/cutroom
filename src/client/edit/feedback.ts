import type {
  Clip,
  Command,
  CutMark,
  Timeline,
  TimelineView,
} from "../../shared/timeline/schema";
import { clipName } from "../../shared/timeline/labels";

/**
 * Names what an overwrite took. A clip replaced whole is always named. One that lost only part
 * of itself is named when new material was placed over it; a moved clip's drag showed where it
 * was going.
 */
export function overwriteFeedback(
  before: Timeline,
  after: Timeline,
  commands: readonly Command[],
) {
  const overwrites = commands.filter(
    (command) =>
      (command.type === "insert" ||
        command.type === "paste" ||
        command.type === "move") &&
      command.mode === "overwrite",
  );
  if (!overwrites.length) return "";
  const kept = new Map(after.clips.map((clip) => [clip.id, clip]));
  const whole = new Set(
    before.clips.filter((clip) => !kept.has(clip.id)).map(clipName),
  );
  // Whichever side survives a cut keeps the clip's id, so a shorter clip lost material.
  const cut = overwrites.some((command) => command.type !== "move")
    ? before.clips.filter(
        (clip) =>
          (kept.get(clip.id)?.duration ?? clip.duration) < clip.duration,
      )
    : [];
  const names = [
    ...whole,
    ...new Set(
      cut
        .map(clipName)
        .filter((name) => !whole.has(name))
        .map((name) => `part of ${name}`),
    ),
  ];
  if (!names.length) return "";
  const detail =
    names.length < 3
      ? names.join(" and ")
      : `${names[0]} and ${names.length - 1} others`;
  return `Replaced ${detail}.`;
}

/**
 * The transitions a range delete removed or shortened, which can go unseen. Clips it took whole
 * off other tracks are reported by `RemovedClips`.
 */
export function rangeFeedback(
  before: Timeline,
  after: Timeline,
  commands: readonly Command[],
) {
  if (!commands.some((command) => command.type === "removeRange")) return "";
  const next = new Map(after.clips.map((clip) => [clip.id, clip]));
  let removed = 0;
  let shortened = 0;
  for (const clip of before.clips) {
    if (!clip.transitionIn) continue;
    const left = next.get(clip.id)?.transitionIn;
    if (!left) removed++;
    else if (left.duration < clip.transitionIn.duration) shortened++;
  }
  const transitions = (count: number) =>
    count === 1 ? "a transition" : `${count} transitions`;
  return [
    removed && `Removed ${transitions(removed)}.`,
    shortened && `Shortened ${transitions(shortened)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Whole clips a ripple took off tracks it was not aimed at, such as a title inside a range delete,
 * as counts by track index. Only the engine's ripple reports fill it: clips that are split,
 * shortened or moved on a sync-locked track are what the edit says, so they never count.
 */
export type RemovedClips = Map<number, { name: string; count: number }>;

/** The engine's `onRippleCut`, counting into `removed`. */
export const countRemovedClips =
  (removed: RemovedClips) =>
  (track: number, name: string, _framesRemoved: number, clips: number) => {
    if (clips)
      removed.set(track, {
        name,
        count: (removed.get(track)?.count ?? 0) + clips,
      });
  };

/** "Also removed 3 clips on V2, Music.", picture tracks first. */
export function removedNotice(removed: RemovedClips, timeline: Timeline) {
  const audio = (index: number) =>
    Number(
      timeline.tracks.find((track) => track.index === index)?.kind !== "video",
    );
  const tracks = [...removed]
    .toSorted(([a], [b]) => audio(a) - audio(b) || a - b)
    .map(([, { name }]) => name);
  if (!tracks.length) return "";
  const count = [...removed.values()].reduce(
    (sum, { count }) => sum + count,
    0,
  );
  return `Also removed ${count} clip${count === 1 ? "" : "s"} on ${tracks.join(", ")}.`;
}

function clipContent(
  { sourceRestrictions, ...clip }: Clip,
  start = clip.start,
) {
  clip.start = start;
  return JSON.stringify(clip);
}

/** Compare confirmed projections, never the optimistic preview or the playback clock. */
export function outsideChanges(
  before: TimelineView,
  after: TimelineView & {
    humanCuts?: { clipIds: string[]; marks: CutMark[] }[];
  },
  clipsOnly = false,
) {
  const known = new Set(before.clipEdits?.map((edit) => edit.id));
  const edits = after.clipEdits?.filter((edit) => !known.has(edit.id)) ?? [];
  const authors = new Map(
    edits
      .filter((edit) => edit.composition === after.composition)
      .map((edit) => [edit.clipId, edit]),
  );
  const previous = new Map(
    before.timeline.clips.map((clip) => [clip.id, clip]),
  );
  const next = new Map(after.timeline.clips.map((clip) => [clip.id, clip]));
  const changes = new Map<string, "moved" | "added" | "deleted" | "updated">();
  const starts = new Map<string, number>();
  // The ledger drops old rows. An Undo inside the retained history, however,
  // means the new cuts alone cannot account for the difference.
  const prior = before.reviewEntries ?? [];
  const active = after.reviewEntries ?? [];
  const offset = prior.length ? prior.indexOf(active[0]!) : 0;
  if (
    after.humanCuts &&
    offset >= 0 &&
    prior.slice(offset).every((id, i) => active[i] === id)
  ) {
    for (const { clipIds, marks } of after.humanCuts)
      for (const id of clipIds) {
        let start = starts.get(id) ?? previous.get(id)?.start;
        if (start === undefined) continue;
        for (const { frame, length } of marks)
          if (length && start >= frame + length) start -= length;
        starts.set(id, start);
      }
  }
  for (const [id, clip] of previous) {
    const to = next.get(id);
    if (!to) {
      changes.set(id, "deleted");
      continue;
    }
    const start =
      clip.start !== to.start && !authors.has(id)
        ? (starts.get(id) ?? clip.start)
        : clip.start;
    if (clipContent(clip, start) !== clipContent(to))
      changes.set(
        id,
        to.start !== start || to.track !== clip.track ? "moved" : "updated",
      );
  }
  for (const id of next.keys()) if (!previous.has(id)) changes.set(id, "added");
  // Watcher reads can observe an owner source save or import before its UI receipt arrives.
  // Keep those attributed edits silent without dropping unrelated agent or disk changes.
  for (const id of changes.keys())
    if (authors.get(id)?.by === "human") changes.delete(id);
  const settingsChanged =
    !clipsOnly &&
    authors.get(null)?.by !== "human" &&
    JSON.stringify({ ...before.timeline, clips: [] }) !==
      JSON.stringify({ ...after.timeline, clips: [] });
  const timelineChanged = changes.size > 0 || settingsChanged;
  const changedAuthors = [
    ...[...changes.keys()].map((id) => authors.get(id)),
    ...(settingsChanged ? [authors.get(null)] : []),
  ];
  const names = changedAuthors.map((edit) =>
    edit?.by === "agent" ? (edit.agentName ?? "Agent") : undefined,
  );
  const actor =
    names.length && names.every((name) => name && name === names[0])
      ? names[0]!
      : "Outside edit";
  return { changes, timelineChanged, actor };
}

export function outsideMessage(
  changes: ReadonlyMap<string, string>,
  actors: ReadonlySet<string>,
) {
  const actor = actors.size === 1 ? [...actors][0] : "Outside edit";
  const kinds = new Set(changes.values());
  const verb = kinds.size === 1 ? [...kinds][0] : "updated";
  return changes.size
    ? `${actor} ${verb} ${changes.size} clip${changes.size === 1 ? "" : "s"}.`
    : `${actor} updated timeline.`;
}
