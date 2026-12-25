import type {
  Timeline,
  TimelineChanges,
  TimelineView,
} from "../../shared/timeline/schema";

/** Names exactly what a reader of this timeline holds, for `TIMELINE_VERSION_HEADER`. */
const timelineVersion = (timeline: Timeline) =>
  Bun.hash(JSON.stringify(timeline)).toString(36);

function timelineChanges(before: Timeline, after: Timeline): TimelineChanges {
  const { clips, ...timeline } = after;
  const known = new Map(before.clips.map((clip) => [clip.id, clip]));
  const changed: Timeline["clips"] = [];
  const moved: Record<string, number> = {};
  for (const clip of clips) {
    const was = known.get(clip.id);
    if (!was || !Bun.deepEquals({ ...was, start: clip.start }, clip))
      changed.push(clip);
    else if (was.start !== clip.start) moved[clip.id] = clip.start;
  }
  return { ...timeline, order: clips.map(({ id }) => id), changed, moved };
}

/**
 * A view with its version when the caller sent `TIMELINE_VERSION_HEADER`. A caller that holds
 * `before` gets only what changed since.
 */
export function versionedView(
  view: TimelineView,
  held: string | undefined,
  before?: Timeline,
) {
  if (held === undefined) return view;
  const version = timelineVersion(view.timeline);
  if (!before || held !== timelineVersion(before)) return { ...view, version };
  const { timeline, ...rest } = view;
  return { ...rest, version, changes: timelineChanges(before, timeline) };
}
