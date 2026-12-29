import { clipEnd, gapAt } from "../../shared/timeline/apply";
import { isAudioKind, KEYFRAME_PROPERTIES } from "../../shared/timeline/schema";
import type {
  Clip,
  KeyframeProperty,
  Timeline,
} from "../../shared/timeline/schema";
import { destinationTracks } from "../../shared/timeline/tracks";
import type { TimelineViewSettings } from "../../shared/timeline/view";
import type { FrameRange } from "./math";

/** One keyframe of a clip: its property and clip-local frame. */
export type KeyframeKey = `${KeyframeProperty}:${number}`;
export const keyframeKey = (
  property: KeyframeProperty,
  frame: number,
): KeyframeKey => `${property}:${frame}`;

export interface Selection {
  ids: ReadonlySet<string>;
  /** The clip a Shift-click range starts from: the last clip clicked without Shift. */
  anchor: string | null;
  /** A selected transition, named by the clip it leads into. It is selected alone. */
  transition?: string;
  /** A selected gap between clips on a track, which Delete closes. It is selected alone. */
  gap?: Gap;
  /** A selected cut, gap edge or end of a track. */
  editPoint?: EditPoint;
  /**
   * A stretch picked on the scene strip, which the scene keys set instead of its whole clips, and
   * those clips as they were then.
   */
  scene?: FrameRange & { clips: readonly Clip[] };
  /** Keyframes of one selected clip, which Delete, copy, paste and nudge act on instead of it. */
  keyframes?: { clip: string; keys: ReadonlySet<KeyframeKey> };
  /** Delete must not fall through to these marks when another edit clears the selection. */
  protectedRange?: Timeline["range"];
  /**
   * An element inside the one selected graphic, or one outside every clip under `NO_CLIP`, which
   * the inspector and the picture show instead. `built` says a script made what was pressed in it.
   */
  part?: { clip: string; id: string; built?: true };
}

export interface EditPoint {
  from?: string;
  to?: string;
  mode: "start" | "end" | "roll";
}

export function clipsAtEditPoint(timeline: Timeline, point: EditPoint) {
  const from =
    point.from && timeline.clips.find((clip) => clip.id === point.from);
  const to = point.to && timeline.clips.find((clip) => clip.id === point.to);
  if (from && to && clipEnd(from) === to.start && from.track === to.track)
    return { from, to };
  // A one-sided trim can leave a gap. Keep the chosen side selected for the next press.
  if (point.mode === "end" && from) return { from, to: undefined };
  if (point.mode === "start" && to) return { from: undefined, to };
  return null;
}

/** The frames a selection covers: its clips, gap, or cut. Null when nothing is selected. */
export function selectedSpan(
  timeline: Timeline,
  { ids, gap, editPoint, scene }: Selection,
): FrameRange | null {
  if (gap) return { from: gap.from, to: gap.to };
  if (scene) return scene;
  if (editPoint) {
    const sides = clipsAtEditPoint(timeline, editPoint);
    const at = sides?.to?.start ?? (sides?.from && clipEnd(sides.from));
    return at === undefined ? null : { from: at, to: at };
  }
  const clips = timeline.clips.filter((clip) => ids.has(clip.id));
  if (!clips.length) return null;
  return {
    from: Math.min(...clips.map((clip) => clip.start)),
    to: Math.max(...clips.map(clipEnd)),
  };
}

/** Find the nearest edge on the enabled picture destination, or on the sound destination. */
export function nearestEditPoint(
  timeline: Timeline,
  frame: number,
  chosen: TimelineViewSettings["destinations"],
): EditPoint | null {
  const { video, audio, videoEnabled, audioEnabled } = destinationTracks(
    timeline.tracks,
    chosen,
  );
  const track = [
    ...(videoEnabled ? [video] : []),
    ...(audioEnabled ? [audio] : []),
  ].find(
    ({ locked, index }) =>
      !locked && timeline.clips.some((clip) => clip.track === index),
  );
  if (!track) return null;
  let nearest: {
    distance: number;
    clip: Clip;
    edge: "start" | "end";
  } | null = null;
  for (const clip of timeline.clips) {
    if (clip.track !== track.index) continue;
    for (const edge of ["start", "end"] as const) {
      const distance = Math.abs(
        frame - (edge === "start" ? clip.start : clipEnd(clip)),
      );
      if (!nearest || distance < nearest.distance)
        nearest = { distance, clip, edge };
    }
  }
  if (!nearest) return null;
  const { clip, edge } = nearest;
  const other = timeline.clips.find(
    (item) =>
      item.track === clip.track &&
      item.id !== clip.id &&
      (edge === "start"
        ? clipEnd(item) === clip.start
        : item.start === clipEnd(clip)),
  );
  return {
    from: edge === "end" ? clip.id : other?.id,
    to: edge === "start" ? clip.id : other?.id,
    mode: other ? "roll" : edge,
  };
}

export function selectedEditEdges(
  timeline: Timeline,
  point: EditPoint,
  linked: boolean,
) {
  const sides = clipsAtEditPoint(timeline, point);
  if (!sides) return [];
  return (["end", "start"] as const).flatMap((edge) => {
    if (point.mode !== "roll" && point.mode !== edge) return [];
    const clip = edge === "end" ? sides.from : sides.to;
    if (!clip) return [];
    const clips =
      linked && clip.link
        ? timeline.clips.filter((item) => item.link === clip.link)
        : [clip];
    return clips.map((item) => ({
      id: item.id,
      track: item.track,
      edge,
      frame: edge === "start" ? item.start : clipEnd(item),
    }));
  });
}

export interface Gap {
  track: number;
  from: number;
  to: number;
}

/**
 * The gap a click on an empty lane selects: the empty time between two clips, or
 * before a track's first clip. Null after the last clip and on a locked track.
 */
export function gapSelection(
  timeline: Timeline,
  track: number,
  frame: number,
): Selection | null {
  if (lockedTracks(timeline).has(track)) return null;
  const gap = gapAt(timeline, track, frame);
  return gap ? { ids: new Set(), anchor: null, gap: { track, ...gap } } : null;
}
export const emptySelection: Selection = { ids: new Set(), anchor: null };

/** A clip, transition, edit point or gap takes Delete before the marked range. */
export function hasEditTarget({ ids, gap, transition, editPoint }: Selection) {
  return (
    ids.size > 0 ||
    gap !== undefined ||
    transition !== undefined ||
    editPoint !== undefined
  );
}

export function lostSelection({ range }: Timeline): Selection {
  return range.in !== null && range.out !== null
    ? { ...emptySelection, protectedRange: range }
    : emptySelection;
}

/**
 * Where each gap starts on unlocked tracks with auto-select on, in order: the empty time before a
 * track's first clip or between two clips, as a click on an empty lane selects it.
 */
export function gapStarts(timeline: Timeline) {
  const starts = new Set<number>();
  for (const track of timeline.tracks) {
    if (!track.autoSelect || track.locked) continue;
    let end = 0;
    for (const clip of timeline.clips
      .filter((clip) => clip.track === track.index)
      .toSorted((a, b) => a.start - b.start)) {
      if (clip.start > end) starts.add(end);
      end = Math.max(end, clipEnd(clip));
    }
  }
  return [...starts].toSorted((a, b) => a - b);
}

export interface ClickModifiers {
  /** Ctrl or Cmd: add or remove the clip. */
  toggle: boolean;
  /** Shift: select everything between the anchor and the clip. */
  range: boolean;
  /** Alt: leave linked clips out. */
  alone: boolean;
}

const lockedTracks = (timeline: Timeline) =>
  new Set(
    timeline.tracks.filter((track) => track.locked).map((track) => track.index),
  );

/** Clips on locked tracks cannot be selected. */
const selectable = (timeline: Timeline) => {
  const locked = lockedTracks(timeline);
  return timeline.clips.filter((clip) => !locked.has(clip.track));
};

const withLinked = (clips: readonly Clip[], picked: readonly Clip[]) => {
  const links = new Set(picked.flatMap((clip) => clip.link ?? []));
  const ids = new Set(picked.map((clip) => clip.id));
  return clips
    .filter((clip) => ids.has(clip.id) || (clip.link && links.has(clip.link)))
    .map((clip) => clip.id);
};

const touches = (clip: Clip, { from, to }: FrameRange) =>
  clip.start < to && clipEnd(clip) > from;

/**
 * A click on a clip. `order` lists track indexes top to bottom as displayed, so a Shift-click
 * covers the tracks between the anchor and the clip.
 */
export function clickSelection(
  timeline: Timeline,
  order: readonly number[],
  current: Selection,
  id: string,
  { toggle, range, alone }: ClickModifiers,
  linked = true,
): Selection {
  const clips = selectable(timeline);
  const clip = clips.find((item) => item.id === id);
  if (!clip) return current;
  const anchor = clips.find((item) => item.id === current.anchor);
  if (range && anchor) {
    const rows = [order.indexOf(anchor.track), order.indexOf(clip.track)];
    const tracks = new Set(
      order.slice(Math.min(...rows), Math.max(...rows) + 1),
    );
    const span = {
      from: Math.min(anchor.start, clip.start),
      to: Math.max(clipEnd(anchor), clipEnd(clip)),
    };
    const picked = clips.filter(
      (item) => tracks.has(item.track) && touches(item, span),
    );
    return {
      ids: new Set(
        linked && !alone
          ? withLinked(clips, picked)
          : picked.map(({ id }) => id),
      ),
      anchor: anchor.id,
    };
  }
  const group = alone || !linked ? [clip.id] : withLinked(clips, [clip]);
  if (!toggle) return { ids: new Set(group), anchor: clip.id };
  const ids = new Set(current.ids);
  for (const member of group)
    if (current.ids.has(clip.id)) ids.delete(member);
    else ids.add(member);
  return { ids, anchor: clip.id };
}

/** Clips a marquee touches on the given tracks, added to `base` when a modifier is held. */
export function marqueeSelection(
  timeline: Timeline,
  tracks: readonly number[],
  range: FrameRange,
  base: Selection = emptySelection,
  linked = true,
): Selection {
  const clips = selectable(timeline);
  const inside = clips.filter(
    (clip) => tracks.includes(clip.track) && touches(clip, range),
  );
  return {
    ids: new Set([
      ...base.ids,
      ...(linked ? withLinked(clips, inside) : inside.map(({ id }) => id)),
    ]),
    anchor: base.anchor,
  };
}

/** Select All includes every unlocked track, regardless of auto-select or linked partners. */
export function selectAll(timeline: Timeline): Selection {
  return {
    ids: new Set(selectable(timeline).map((clip) => clip.id)),
    anchor: null,
  };
}

const autoSelectTracks = (timeline: Timeline) =>
  new Set(
    timeline.tracks
      .filter((track) => track.autoSelect && !track.locked)
      .map((track) => track.index),
  );

/**
 * The clips under the playhead on unlocked tracks with auto-select on: picture from V1 up, then
 * audio, then adjustment layers from the lowest track up. An adjustment layer has no picture of
 * its own, so it is first only when nothing else is there. Q, W and E act on the first of them
 * when nothing is selected there.
 */
export function autoSelectAt(timeline: Timeline, frame: number) {
  const editable = autoSelectTracks(timeline);
  return timeline.clips
    .filter(
      (clip) =>
        editable.has(clip.track) &&
        touches(clip, { from: frame, to: frame + 1 }),
    )
    .toSorted(
      (a, b) =>
        Number(a.adjustment) - Number(b.adjustment) ||
        Number(isAudioKind(a.kind)) - Number(isAudioKind(b.kind)) ||
        a.track - b.track,
    );
}

/**
 * Shift+V: the clip Q and W would act on, with its linked partners, and every other clip under the
 * playhead whose linked group starts and ends within their span, with that group. A clip reaching
 * past it, such as a music bed or an adjustment layer over several shots, stays out, and so does a
 * clip whose linked sound runs past it, so Shift+X cuts them at the range as W does.
 */
export function selectionAtPlayhead(
  timeline: Timeline,
  frame: number,
): Selection {
  const under = autoSelectAt(timeline, frame);
  const [primary] = under;
  if (!primary) return emptySelection;
  const tracks = autoSelectTracks(timeline);
  const clips = timeline.clips.filter((clip) => tracks.has(clip.track));
  const group = (clip: Clip) => {
    const ids = new Set(withLinked(clips, [clip]));
    return clips.filter(({ id }) => ids.has(id));
  };
  const members = group(primary);
  const from = Math.min(...members.map((clip) => clip.start));
  const to = Math.max(...members.map(clipEnd));
  return {
    ids: new Set(
      under.flatMap((clip) => {
        const linked = group(clip);
        return linked.every(
          (member) => member.start >= from && clipEnd(member) <= to,
        )
          ? linked.map(({ id }) => id)
          : [];
      }),
    ),
    anchor: null,
  };
}

/** Start-based selection includes the playhead boundary in either direction, without linked expansion. */
export function selectionFromPlayhead(
  timeline: Timeline,
  frame: number,
  direction: "forward" | "backward",
  allTracks = false,
): Selection {
  const tracks = new Set(
    timeline.tracks
      .filter((track) => !track.locked && (allTracks || track.autoSelect))
      .map((track) => track.index),
  );
  return {
    ids: new Set(
      timeline.clips
        .filter(
          (clip) =>
            tracks.has(clip.track) &&
            (direction === "forward"
              ? clip.start >= frame
              : clip.start <= frame),
        )
        .map((clip) => clip.id),
    ),
    anchor: null,
  };
}

/** Drops ids of clips that no longer exist or sit on a track that was locked since. */
export function pruneSelection(
  timeline: Timeline,
  current: Selection,
): Selection {
  const { gap, editPoint, protectedRange } = current;
  if (protectedRange)
    return protectedRange.in === timeline.range.in &&
      protectedRange.out === timeline.range.out
      ? current
      : emptySelection;
  if (editPoint) {
    const sides = clipsAtEditPoint(timeline, editPoint);
    const track = sides?.from?.track ?? sides?.to?.track;
    return sides &&
      !timeline.tracks.some((item) => item.index === track && item.locked)
      ? current
      : emptySelection;
  }
  if (gap) {
    const now = gapSelection(timeline, gap.track, gap.from)?.gap;
    return now?.from === gap.from && now.to === gap.to
      ? current
      : emptySelection;
  }
  if (current.transition !== undefined)
    return selectable(timeline).some(
      (clip) => clip.id === current.transition && clip.transitionIn,
    )
      ? current
      : emptySelection;
  if (current.scene) {
    const { from, to, clips } = current.scene;
    const now = clips.map(({ id }) =>
      timeline.clips.find((clip) => clip.id === id),
    );
    const shift = (now[0]?.start ?? 0) - (clips[0]?.start ?? 0);
    // The stretch moves with its clips. Once they are cut or trimmed its frames are other footage.
    if (
      now.some(
        (clip, index) =>
          clip?.duration !== clips[index]!.duration ||
          clip.start !== clips[index]!.start + shift,
      )
    )
      return emptySelection;
    if (shift)
      return pruneSelection(timeline, {
        ...current,
        scene: {
          from: from + shift,
          to: to + shift,
          clips: now.flatMap((clip) => clip ?? []),
        },
      });
  }
  const ids = new Set(
    selectable(timeline)
      .filter((clip) => current.ids.has(clip.id))
      .map((clip) => clip.id),
  );
  const { keyframes, part } = current;
  if (keyframes && !ids.has(keyframes.clip)) return lostSelection(timeline);
  const clip =
    keyframes && timeline.clips.find(({ id }) => id === keyframes.clip);
  const keys = new Set<KeyframeKey>();
  if (clip && clip.keyframes) {
    let trimmed = false;
    for (const property of KEYFRAME_PROPERTIES) {
      for (const { frame } of clip.keyframes[property] ?? []) {
        const key = keyframeKey(property, frame);
        if (!keyframes.keys.has(key)) continue;
        if (frame >= 0 && frame < clip.duration) keys.add(key);
        else trimmed = true;
      }
    }
    // Delete must not fall through to the clip when a trim hid the whole selection.
    if (trimmed && !keys.size) return lostSelection(timeline);
  }
  if (
    ids.size === current.ids.size &&
    keys.size === (keyframes?.keys.size ?? 0)
  )
    return current;
  return {
    ids,
    anchor: current.anchor && ids.has(current.anchor) ? current.anchor : null,
    ...(keyframes && keys.size && { keyframes: { ...keyframes, keys } }),
    ...(part && ids.has(part.clip) && { part }),
  };
}
