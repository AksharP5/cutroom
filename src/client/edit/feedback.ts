import type {
  Clip,
  Command,
  Timeline,
  TimelineView,
} from "../../shared/timeline/schema";
import { formatTimecode } from "../../shared/timeline/timecode";
import { clipName } from "../../shared/timeline/labels";
import {
  clipEnd,
  gapAt,
  rangeTracks,
  trackLabel,
} from "../../shared/timeline/apply";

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
 * A key refused because a step is missing, such as marking an Out point: one neutral sentence
 * saying what to do, not an error.
 */
export class EditHint extends Error {}

/**
 * What a range delete cut besides the picture, so nothing is lost unseen: every other track it cut,
 * such as B-roll, a title or a music bed, and the transitions it removed or shortened. The picture
 * is the lowest video track it cut, with the sound linked to it; cutting only those is silent.
 */
export function rangeFeedback(
  before: Timeline,
  after: Timeline,
  commands: readonly Command[],
) {
  const named = new Set<number>();
  for (const command of commands) {
    if (command.type !== "removeRange") continue;
    const tracks = rangeTracks(before, command.ripple);
    const cut = before.clips.filter(
      (clip) =>
        tracks.has(clip.track) &&
        clip.start < command.to &&
        clipEnd(clip) > command.from,
    );
    const video = new Set(
      before.tracks
        .filter((track) => track.kind === "video")
        .map((track) => track.index),
    );
    const picture = Math.min(
      ...cut.flatMap((clip) => (video.has(clip.track) ? [clip.track] : [])),
    );
    const links = new Set(
      cut.flatMap((clip) =>
        clip.track === picture && clip.link ? [clip.link] : [],
      ),
    );
    for (const clip of cut)
      if (clip.track !== picture && !(clip.link && links.has(clip.link)))
        named.add(clip.track);
  }
  const tracks = before.tracks
    .filter((track) => named.has(track.index))
    .toSorted(
      (a, b) =>
        Number(a.kind !== "video") - Number(b.kind !== "video") ||
        a.index - b.index,
    )
    .map((track) => track.name || trackLabel(before, track.index));
  const next = new Map(after.clips.map((clip) => [clip.id, clip]));
  let removed = 0;
  let shortened = 0;
  if (commands.some((command) => command.type === "removeRange"))
    for (const clip of before.clips) {
      if (!clip.transitionIn) continue;
      const left = next.get(clip.id)?.transitionIn;
      if (!left) removed++;
      else if (left.duration < clip.transitionIn.duration) shortened++;
    }
  const transitions = (count: number) =>
    count === 1 ? "a transition" : `${count} transitions`;
  return [
    tracks.length &&
      `Also cut ${tracks.length > 1 ? `${tracks.slice(0, -1).join(", ")} and ${tracks.at(-1)}` : tracks[0]}.`,
    removed && `Removed ${transitions(removed)}.`,
    shortened && `Shortened ${transitions(shortened)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Report actual ripple consequences. Same-track followers alone are an obvious, silent edit. */
export function rippleFeedback(
  before: Timeline,
  after: Timeline,
  commands: readonly Command[],
  clipboards: ReadonlyMap<string, readonly Clip[]>,
) {
  const targetTracks = new Set<number>();
  let frames = 0;
  let ripple = false;
  for (const command of commands) {
    if (command.type === "trim" && command.ripple) {
      ripple = true;
      const clip = before.clips.find((clip) => clip.id === command.clipId)!;
      targetTracks.add(clip.track);
      frames +=
        command.edge === "start"
          ? clip.start - command.to
          : command.to - clip.start - clip.duration;
    }
    if (command.type === "remove" && command.ripple) {
      ripple = true;
      const targets = before.clips.filter((clip) =>
        command.clipIds.includes(clip.id),
      );
      const links = new Set(
        targets.flatMap((clip) => (clip.link ? [clip.link] : [])),
      );
      const clips = before.clips.filter(
        (clip) => targets.includes(clip) || (clip.link && links.has(clip.link)),
      );
      for (const clip of before.clips)
        if (command.clipIds.includes(clip.id)) targetTracks.add(clip.track);
      let end = 0;
      for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
        frames -= Math.max(
          0,
          clip.start + clip.duration - Math.max(end, clip.start),
        );
        end = Math.max(end, clip.start + clip.duration);
      }
    }
    if (command.type === "closeGap") {
      const gap = gapAt(before, command.track, command.at);
      if (!gap) continue;
      ripple = true;
      targetTracks.add(command.track);
      frames -= gap.to - gap.from;
    }
    if (command.type === "insert" && command.mode === "insert") {
      ripple = true;
      targetTracks.add(command.track);
      if (command.linkedAudio?.track !== undefined)
        targetTracks.add(command.linkedAudio.track);
      frames += command.clip.duration;
    }
    if (command.type === "paste" && command.mode === "insert") {
      ripple = true;
      const clips = clipboards.get(command.clipboardId) ?? [];
      for (const clip of clips) targetTracks.add(clip.track);
      if (clips.length)
        frames +=
          Math.max(...clips.map((clip) => clip.start + clip.duration)) -
          Math.min(...clips.map((clip) => clip.start));
    }
  }
  if (!ripple) return "";
  const next = new Map(after.clips.map((clip) => [clip.id, clip]));
  const tracks = new Set<number>();
  let deleted = 0;
  for (const clip of before.clips) {
    const to = next.get(clip.id);
    if (!to) deleted++;
    if (
      !to ||
      to.start !== clip.start ||
      to.duration !== clip.duration ||
      to.track !== clip.track
    ) {
      tracks.add(clip.track);
      if (to) tracks.add(to.track);
    }
  }
  if (!deleted && ![...tracks].some((track) => !targetTracks.has(track)))
    return "";
  // An insert can open time on followers while adding its target on a previously empty track.
  const previousIds = new Set(before.clips.map((clip) => clip.id));
  for (const clip of after.clips)
    if (!previousIds.has(clip.id)) tracks.add(clip.track);
  const time = formatTimecode(Math.abs(frames), before.fps).replace(
    /^00:(?:00:)?/,
    "",
  );
  const detail = deleted
    ? `${deleted} clip${deleted === 1 ? "" : "s"} deleted.`
    : "";
  return [
    frames
      ? `${frames < 0 ? "Removed" : "Inserted"} ${time} ${frames < 0 ? "from" : "on"} ${tracks.size} track${tracks.size === 1 ? "" : "s"}.`
      : "Ripple edited timeline.",
    detail,
  ]
    .filter(Boolean)
    .join(" ");
}

function clipContent({ sourceRestrictions, ...clip }: Clip) {
  return JSON.stringify(clip);
}

/** Compare confirmed projections, never the optimistic preview or the playback clock. */
export function outsideChanges(
  before: TimelineView,
  after: TimelineView,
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
  for (const [id, clip] of previous) {
    const to = next.get(id);
    if (!to) changes.set(id, "deleted");
    else if (clipContent(clip) !== clipContent(to))
      changes.set(
        id,
        to.start !== clip.start || to.track !== clip.track
          ? "moved"
          : "updated",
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
