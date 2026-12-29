import {
  applyAll,
  clipEnd,
  firstRangeEndingAfter,
  mergeRanges,
  TimelineError,
} from "../../shared/timeline/apply";
import { CommandSchema } from "../../shared/timeline/schema";
import { groupClips } from "../../shared/timeline/tailShift";
import type {
  Clip,
  CommandInput,
  Marker,
  Timeline,
} from "../../shared/timeline/schema";

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  )
    return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  return (
    Object.keys(a).every((key) =>
      sameValue(Reflect.get(a, key), Reflect.get(b, key)),
    ) &&
    Object.keys(b).every(
      (key) => Object.hasOwn(a, key) || Reflect.get(b, key) === undefined,
    )
  );
}

/**
 * `next`, with each clip and setting that has not changed since `shown` kept as the same object, so
 * only what an edit touched renders and draws again.
 */
export function keepUnchanged(shown: Timeline, next: Timeline): Timeline {
  const known = new Map(shown.clips.map((clip) => [clip.id, clip]));
  const kept = {
    ...next,
    clips: next.clips.map((clip) => {
      const before = known.get(clip.id);
      return before && sameValue(before, clip) ? before : clip;
    }),
  };
  for (const key of Object.keys(kept))
    if (sameValue(Reflect.get(shown, key), Reflect.get(kept, key)))
      Reflect.set(kept, key, Reflect.get(shown, key));
  return sameValue(shown, kept) ? shown : kept;
}

function sameClip(seen: Clip, clip: Clip | undefined) {
  if (seen === clip) return true;
  if (!clip) return false;
  // The server stores source offsets to the microsecond.
  const from = seen.mediaStart;
  const to = clip.mediaStart;
  if (
    from !== to &&
    (from === null || to === null || Math.abs(from - to) > 1e-6)
  )
    return false;
  return (
    Object.keys(seen).every(
      (key) =>
        key === "mediaStart" ||
        sameValue(Reflect.get(seen, key), Reflect.get(clip, key)),
    ) &&
    Object.keys(clip).every(
      (key) => Object.hasOwn(seen, key) || Reflect.get(clip, key) === undefined,
    )
  );
}

type Destination = { track: number; ranges: [number, number][] };

function occupants(timeline: Timeline, { track, ranges }: Destination) {
  return timeline.clips.filter((clip) => {
    if (clip.track !== track) return false;
    const next = ranges[firstRangeEndingAfter(ranges, clip.start)];
    return next && clipEnd(clip) > next[0];
  });
}

/** These edits can change time outside their named clips and overwrite destinations. */
function changesNeighborTiming(command: CommandInput) {
  return (
    command.type === "removeRange" ||
    command.type === "removeRanges" ||
    ("ripple" in command && command.ripple) ||
    command.type === "closeGap" ||
    command.type === "closeGaps" ||
    command.type === "setPlaybackRate" ||
    (command.type === "setTiming" && command.playbackRate !== undefined) ||
    (command.type === "setSpeed" && command.speed !== undefined) ||
    (command.type === "freeze" && command.mode !== "replace") ||
    (command.type === "insert" && command.mode === "insert") ||
    (command.type === "paste" &&
      (command.mode === "insert" || command.mode === "restore"))
  );
}

type MarkerTarget = { marker: Marker; type: "setMarker" | "removeMarker" };

export const markerChangedReason =
  "This marker changed. Check it before trying again.";

// An agent can remove a marker and give a new one the same ID. A rename can
// follow its cue to a new frame, but deletion would discard every changed field.
export function markerChanged(
  timeline: Timeline,
  { marker, type }: MarkerTarget,
) {
  const current = timeline.markers.find(({ id }) => id === marker.id);
  return type === "removeMarker"
    ? !sameValue(marker, current)
    : current?.name !== marker.name;
}

/** Changed clips and the occupancy of overwrite destinations, including empty ranges. */
export function editAnchors(
  before: Timeline,
  after: Timeline,
  commands: readonly CommandInput[],
) {
  const destinations: (Destination & { clips: Clip[] })[] = [];
  const targetsOnRuler: { markers?: MarkerTarget[] } = {};
  // A no-op on the original clip can overwrite a newer value on retry.
  const targets = new Set(
    commands.flatMap((command) => {
      if (command.type === "removeMarker" || command.type === "setMarker") {
        const marker = before.markers.find(({ id }) => id === command.id);
        if (marker)
          (targetsOnRuler.markers ??= []).push({ marker, type: command.type });
        return [];
      }
      if ("clipId" in command && command.clipId) return [command.clipId];
      if ("clipIds" in command) return command.clipIds ?? [];
      if (
        command.type === "roll" ||
        command.type === "swap" ||
        command.type === "join" ||
        command.type === "setTransition"
      )
        return [command.from, command.to];
      if (command.type === "setTransitions")
        return [
          ...command.cuts.flatMap(({ from, to }) => [from, to]),
          ...(command.fades ?? []).map(({ clipId }) => clipId),
        ];
      return [];
    }),
  );
  const [command] = commands;
  if (commands.length === 1 && command?.type === "setRange")
    return {
      clips: [],
      destinations,
      marks: {
        in: command.in === undefined ? undefined : before.range.in,
        out: command.out === undefined ? undefined : before.range.out,
      },
    };
  const rangeEdit = commands.some(changesNeighborTiming)
    ? { before, commands, changed: new Map<string, Clip | undefined>() }
    : undefined;
  if (!rangeEdit && !targets.size && before.clips === after.clips)
    return { clips: [], destinations, ...targetsOnRuler };
  const clips = new Map(after.clips.map((clip) => [clip.id, clip]));
  const placed: Clip[] = [];
  if (
    commands.some(
      (command) =>
        command.type === "paste" ||
        (command.type === "insert" && command.mode === "overwrite"),
    )
  ) {
    const previous = new Set(before.clips.map((clip) => clip.id));
    for (const clip of after.clips)
      if (!previous.has(clip.id)) placed.push(clip);
  }
  for (const command of commands) {
    if (command.type !== "move" || command.mode === "place") continue;
    const named = new Set(command.clipIds);
    const links = new Set(
      command.linked === false
        ? []
        : before.clips
            .filter((clip) => named.has(clip.id))
            .flatMap((clip) => clip.link ?? []),
    );
    for (const old of before.clips) {
      if (!named.has(old.id) && !(old.link && links.has(old.link))) continue;
      const moved = clips.get(old.id);
      if (!moved || (moved.start === old.start && moved.track === old.track))
        continue;
      placed.push(moved);
    }
  }
  // sameClip checks position, so one check per occupant covers every interval
  // it crosses. Leave the gaps between clips open for other edits.
  for (const [track, group] of groupClips(placed, (clip) => clip.track)) {
    const destination = {
      track,
      ranges: mergeRanges(group.map((clip) => [clip.start, clipEnd(clip)])),
    };
    destinations.push({
      ...destination,
      clips: occupants(before, destination),
    });
  }
  const anchored = before.clips.filter((clip) => {
    const next = clips.get(clip.id);
    if (sameClip(clip, next)) return targets.has(clip.id);
    rangeEdit?.changed.set(clip.id, next);
    return true;
  });
  return {
    clips: anchored,
    destinations,
    ...targetsOnRuler,
    ...(rangeEdit && { rangeEdit }),
  };
}

/** Refuse changed clips or destination occupancy before replaying a frozen edit. */
export function anchorsChanged(
  anchors: ReturnType<typeof editAnchors>,
  timeline: Timeline,
  options?: Pick<
    NonNullable<Parameters<typeof applyAll>[2]>,
    "clipboards" | "composition" | "frameSize"
  >,
) {
  const { marks } = anchors;
  if (marks)
    return (
      (marks.in !== undefined && marks.in !== timeline.range.in) ||
      (marks.out !== undefined && marks.out !== timeline.range.out)
    );
  const range = anchors.rangeEdit;
  if (anchors.markers?.some((target) => markerChanged(timeline, target)))
    return true;
  if (!range && !anchors.clips.length && !anchors.destinations.length)
    return false;
  // History reads can bring just a new marker in a fresh copy of the timeline.
  if (
    range?.before === timeline ||
    (range &&
      range.before.clips.length === timeline.clips.length &&
      sameValue({ ...range.before, markers: timeline.markers }, timeline))
  )
    return false;
  const clips = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  if (anchors.clips.some((seen) => !sameClip(seen, clips.get(seen.id))))
    return true;
  if (
    anchors.destinations.some(
      (destination) =>
        occupants(timeline, destination).length !== destination.clips.length ||
        destination.clips.some((clip) => !sameClip(clip, clips.get(clip.id))),
    )
  )
    return true;
  if (!range) return false;
  if (
    range.commands.some(({ type }) => type === "setRange") &&
    !sameValue(range.before.range, timeline.range)
  )
    return true;
  // A retry can reach new clips, or move the same ones farther if a gap grew.
  try {
    const result = applyAll(
      timeline,
      range.commands.map((command) => CommandSchema.parse(command)),
      options,
    );
    const after = new Map(result.clips.map((clip) => [clip.id, clip]));
    return timeline.clips.some((clip) => {
      const expected = range.changed.has(clip.id)
        ? range.changed.get(clip.id)
        : clip;
      return expected
        ? !sameClip(expected, after.get(clip.id))
        : after.has(clip.id);
    });
  } catch (error) {
    if (error instanceof TimelineError) return true;
    throw error;
  }
}

/**
 * What an Undo of the edit from `restored` to `edited` should show when other editors changed
 * the timeline to `current` since, or null when their changes meet the edit: the same clips,
 * markers or settings, or anything from where the edit moved clips onward, which covers a
 * restored clip's place. The engine decides; this paints its likely answer before it arrives.
 */
export function undoOver(
  edited: Timeline,
  restored: Timeline,
  current: Timeline,
): Timeline | null {
  const settings = ({ clips: _clips, markers: _markers, ...rest }: Timeline) =>
    rest;
  const [from, to, now] = [edited, restored, current].map(settings);
  const rest = sameValue(from, to) ? now : sameValue(from, now) ? to : null;
  if (!rest) return null;
  /** Every version of each item that differs between `a` and `b`, keyed by id. */
  const changes = <T extends { id: string }>(
    a: readonly T[],
    b: readonly T[],
    same: (x: T, y: T | undefined) => boolean,
  ) => {
    const earlier = new Map(a.map((item) => [item.id, item]));
    const later = new Map(b.map((item) => [item.id, item]));
    const changed = new Map<string, T[]>();
    for (const [id, item] of earlier)
      if (!same(item, later.get(id))) changed.set(id, [item]);
    for (const [id, item] of later) {
      const before = earlier.get(id);
      if (!before || !same(before, item))
        changed.set(id, [...(changed.get(id) ?? []), item]);
    }
    return changed;
  };
  const undoneClips = changes(edited.clips, restored.clips, sameClip);
  const otherClips = changes(edited.clips, current.clips, sameClip);
  const undoneMarkers = changes(edited.markers, restored.markers, sameValue);
  const otherMarkers = changes(edited.markers, current.markers, sameValue);
  if (
    [...undoneClips.keys()].some((id) => otherClips.has(id)) ||
    [...undoneMarkers.keys()].some((id) => otherMarkers.has(id))
  )
    return null;
  // A ripple shifts what follows it, so a later change there depends on the edit.
  const moved = [...undoneClips.values()].filter(
    (versions) =>
      versions.length < 2 ||
      versions[0]!.start !== versions[1]!.start ||
      versions[0]!.duration !== versions[1]!.duration ||
      versions[0]!.track !== versions[1]!.track,
  );
  const boundary = Math.min(...moved.flat().map((clip) => clip.start));
  const others = [...otherClips.values()].flat();
  if (
    others.some((clip) => clipEnd(clip) > boundary) ||
    [...otherMarkers.values()].flat().some(({ frame }) => frame >= boundary)
  )
    return null;
  return {
    ...rest,
    clips: [
      ...current.clips.filter(({ id }) => !undoneClips.has(id)),
      ...restored.clips.filter(({ id }) => undoneClips.has(id)),
    ],
    markers: [
      ...current.markers.filter(({ id }) => !undoneMarkers.has(id)),
      ...restored.markers.filter(({ id }) => undoneMarkers.has(id)),
    ],
  };
}
