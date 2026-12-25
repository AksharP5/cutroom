import {
  animationOrigin,
  canonicalSeconds,
  clipEnd,
  TimelineError,
} from "../../shared/timeline/apply";
import { frameTime } from "../../shared/timeline/time";
import type {
  Clip,
  Timeline,
  TimelineSettings,
} from "../../shared/timeline/schema";
import {
  groupClips,
  tailShift,
  tailShifts,
} from "../../shared/timeline/tailShift";
import { moveAnimation } from "../timeline/moveAnimation";
import type { ParsedComposition } from "../timeline/composition";
import type { SceneElement } from "./sceneSources";
import {
  changedFields,
  applyEdits,
  compositionMarkup,
  compositionScope,
  historyComposition,
  projectTimeline,
  patchComposition,
  reverseComposition,
  splitPieces,
} from "../timeline/composition";
import type { Pieces } from "../timeline/composition";

function timingChanged(before: Clip, after: Clip) {
  return (
    before.start !== after.start ||
    before.duration !== after.duration ||
    before.track !== after.track
  );
}

function timingConflict(before: Timeline, after: Timeline, current: Timeline) {
  const b = new Map(before.clips.map((clip) => [clip.id, clip]));
  const a = new Map(after.clips.map((clip) => [clip.id, clip]));
  const c = new Map(current.clips.map((clip) => [clip.id, clip]));
  const boundary = tailShift(before.clips, after.clips);
  if (boundary !== Infinity) {
    for (const clip of current.clips) {
      const previous = a.get(clip.id);
      if (
        (!previous || timingChanged(previous, clip)) &&
        Math.max(clip.start, previous?.start ?? 0) >= boundary
      )
        return true;
    }
    if (after.clips.some((clip) => clip.start >= boundary && !c.has(clip.id)))
      return true;
    const markers = new Map(after.markers.map(({ id, frame }) => [id, frame]));
    if (
      current.markers.some(
        ({ id, frame }) => frame >= boundary && markers.get(id) !== frame,
      )
    )
      return true;
  }
  const laterShift = tailShift(after.clips, current.clips);
  return (
    laterShift !== Infinity &&
    [...b.values()].some((clip) => {
      const edited = a.get(clip.id);
      return (
        clip.start >= laterShift &&
        (!edited || clip.start !== edited.start || clip.track !== edited.track)
      );
    })
  );
}

/** Clips that only moved along with a ripple on their track. */
function slidClips(before: readonly Clip[], after: readonly Clip[]) {
  const later = new Map(after.map((clip) => [clip.id, clip]));
  const shifts = tailShifts(before, after);
  return new Set(
    before
      .filter((clip) => {
        const shift = shifts.get(clip.track);
        const next = later.get(clip.id);
        return (
          shift &&
          next &&
          clip.start >= shift.from &&
          next.track === clip.track &&
          next.start - clip.start === shift.delta
        );
      })
      .map((clip) => clip.id),
  );
}

/** Only violations newly introduced by the inverse are unsafe. */
function timingProblems(timeline: Timeline) {
  const problems = new Set<string>();
  for (const track of groupClips(
    timeline.clips,
    (clip) => clip.track,
  ).values()) {
    const active: Clip[] = [];
    const ordered = track.toSorted((a, b) => a.start - b.start);
    const outgoing = new Set(
      track.filter((clip) => clip.transitionOut).map(clipEnd),
    );
    const incoming = new Set(
      track.filter((clip) => clip.transitionIn).map((clip) => clip.start),
    );
    for (const clip of ordered) {
      for (let i = active.length - 1; i >= 0; i--) {
        const other = active[i]!;
        if (clipEnd(other) <= clip.start) active.splice(i, 1);
        else problems.add(JSON.stringify([clip.id, other.id].sort()));
      }
      active.push(clip);
      if (clip.transitionIn && !outgoing.has(clip.start))
        problems.add(`in:${clip.id}`);
      if (clip.transitionOut && !incoming.has(clipEnd(clip)))
        problems.add(`out:${clip.id}`);
    }
  }
  for (const group of groupClips(
    timeline.clips,
    (clip) => clip.link,
  ).values()) {
    if (!group[0]?.link) continue;
    for (const [index, clip] of group.entries())
      for (const other of group.slice(index + 1))
        if (clip.start !== other.start || clipEnd(clip) !== clipEnd(other))
          problems.add(`link:${JSON.stringify([clip.id, other.id].sort())}`);
  }
  return problems;
}

export function timelineReplayCache() {
  const trees = new Map<string, ReturnType<typeof compositionMarkup>>();
  const markup = (path: string, source: string) => {
    const key = `${path}\0${source}`;
    let tree = trees.get(key);
    if (!tree) {
      tree = compositionMarkup(source, compositionScope(path));
      trees.set(key, tree);
    }
    return tree;
  };
  const structures = new Map<string, ReturnType<typeof historyComposition>>();
  const projections = new Map<string, ReturnType<typeof projectTimeline>>();
  const structure = (path: string, source: string) => {
    const key = `${path}\0${source}`;
    if (!structures.has(key))
      structures.set(key, historyComposition(markup(path, source)));
    return structures.get(key) ?? null;
  };
  const project = (
    path: string,
    source: string,
    settings: TimelineSettings,
  ) => {
    const key = `${path}\0${JSON.stringify(settings)}\0${source}`;
    let projection = projections.get(key);
    if (!projection) {
      projection = projectTimeline(markup(path, source), settings);
      projections.set(key, projection);
    }
    return projection;
  };
  // Keyed by the clips' own source, then by the version's hash. A group search asks again for each plan.
  const unchanged = new Map<string, Map<string, boolean>>();
  const holds = (clips: readonly string[], hash: string, source: string) => {
    const key = clips.join("\0");
    let versions = unchanged.get(key);
    if (!versions) unchanged.set(key, (versions = new Map()));
    let held = versions.get(hash);
    if (held === undefined) {
      let at = 0;
      held = clips.every((clip) => (at = source.indexOf(clip, at)) >= 0);
      versions.set(hash, held);
    }
    return held;
  };
  return {
    structure,
    project,
    parsed: () => trees.size,
    holds,
    media: (path: string, source: string) =>
      markup(path, source).sources({ images: true, versions: true }),
  };
}

/** Clips cut by `later` edits, each with the clip in `after` it came from. */
export async function piecesSince(
  cache: ReturnType<typeof timelineReplayCache>,
  path: string,
  sources: { after: string; current: string },
  later: readonly { before: string; after: string }[],
  text: (hash: string) => Promise<string>,
) {
  const pieces: Pieces = new Map();
  const after = cache.structure(path, sources.after);
  const current = cache.structure(path, sources.current);
  if (!after || !current || !later.length) return pieces;
  const named = new Map<string, Set<string>>();
  const idsIn = async (version: string) => {
    let ids = named.get(version);
    if (!ids) {
      const matches = (await text(version)).matchAll(/\sid="([^"]*)"/g);
      ids = new Set(Array.from(matches, ([, id]) => id!));
      named.set(version, ids);
    }
    return ids;
  };
  const cuts = new Map<string, Pieces>();
  const cutsIn = async (edit: (typeof later)[number]) => {
    let made = cuts.get(edit.after);
    if (!made) {
      const was = cache.structure(path, await text(edit.before));
      const now = cache.structure(path, await text(edit.after));
      made = was && now ? splitPieces(was, now) : new Map();
      cuts.set(edit.after, made);
    }
    return made;
  };
  const sourceOf = async (id: string): Promise<string | undefined> => {
    if (after.elements.has(id)) return id;
    const known = pieces.get(id);
    if (known) return known.source;
    // Ids are never used twice, so the clip is in every version from the one that made it.
    let first = 0;
    for (let end = later.length; first < end;) {
      const middle = (first + end) >> 1;
      if ((await idsIn(later[middle]!.after)).has(id)) end = middle;
      else first = middle + 1;
    }
    const edit = later[first];
    const piece = edit && (await cutsIn(edit)).get(id);
    const source = piece && (await sourceOf(piece.source));
    if (source) pieces.set(id, { source, start: piece.start });
    return source;
  };
  for (const id of current.elements.keys())
    if (!after.elements.has(id)) await sourceOf(id);
  return pieces;
}

type Scenes = ReadonlyMap<string, readonly SceneElement[]>;

/** Moves the page's animation along with clips that go to their places in `to`. */
function followClips(from: ParsedComposition, to: Timeline, scenes: Scenes) {
  const standing = new Map(from.timeline.clips.map((clip) => [clip.id, clip]));
  const shifts = new Map<string, number>();
  for (const clip of to.clips) {
    const old = standing.get(clip.id);
    if (!old) continue;
    const by = canonicalSeconds(
      animationOrigin(clip, to.fps) - animationOrigin(old, from.timeline.fps),
    );
    if (!by) continue;
    // Both ends are rounded to a millionth, so their distance can be one off.
    const slid =
      Math.abs(by - frameTime(clip.start - old.start, to.fps)) < 1e-5;
    if (old.duration !== clip.duration || !slid) return null;
    shifts.set(clip.id, by);
  }
  const animation = moveAnimation(from, to, {
    shifts,
    moved: new Set(shifts.keys()),
    split: new Set(),
    pasted: [],
    scenes,
  });
  return animation.behind && { ...animation, behind: animation.behind, shifts };
}

/** A page's text without how a number is written, or the space the first edit takes out around a new head. */
const plain = (text: string | null | undefined) =>
  text
    ?.replace(/\d*\.?\d+/g, (number) => String(Number(number)))
    .replace(/(<html\b[^>]*>)\s+(?=<body\b)/i, "$1");

export async function reverseTimeline(
  cache: ReturnType<typeof timelineReplayCache>,
  path: string,
  sources: { before: string; after: string; current: string },
  settings: {
    before: TimelineSettings;
    after: TimelineSettings;
    current: TimelineSettings;
    restored: TimelineSettings;
  },
  pieces: Pieces,
  scenesOf: (sources: string[]) => Promise<Scenes>,
) {
  try {
    const project = (state: "before" | "after" | "current") =>
      cache.project(path, sources[state], settings[state]);
    let moved: Set<string> | undefined;
    const slid = (id: string) => {
      moved ??= slidClips(
        project("after").timeline.clips,
        project("current").timeline.clips,
      );
      return moved.has(id);
    };
    if (
      sources.after === sources.current &&
      Bun.deepEquals(settings.after, settings.current)
    )
      return { source: sources.before, structural: true };
    const before = cache.structure(path, sources.before);
    const after = cache.structure(path, sources.after);
    const current = cache.structure(path, sources.current);
    if (!before || !after || !current) return null;
    /**
     * A move writes its clips' new animation starts into the page's script, so a later one changes
     * the same script. The move is still undone by moving its clips and their animation back, when
     * that is all the edit changed there.
     */
    const moveBack = async () => {
      const kept = reverseComposition(before, after, current, slid, pieces, []);
      if (!kept) return null;
      const written = project("after");
      const standing = project("current");
      const scenes = await scenesOf([
        ...new Set(
          standing.page.elements.flatMap(
            ({ attrs }) => attrs["data-composition-src"] ?? [],
          ),
        ),
      ]);
      const own = followClips(written, project("before").timeline, scenes);
      const undone = own && applyEdits(written.html, own.edits);
      if (
        !undone ||
        plain(cache.structure(path, undone)?.outside) !== plain(before.outside)
      )
        return null;
      const back = followClips(
        standing,
        cache.project(path, kept.source, settings.restored).timeline,
        scenes,
      );
      if (
        !back ||
        [...back.shifts.keys()].some(
          (id) => back.behind.has(id) && !own.behind.has(id),
        )
      )
        return null;
      return reverseComposition(
        before,
        after,
        current,
        slid,
        pieces,
        back.edits,
      );
    };
    const scriptsDiffer =
      before.outside !== after.outside && after.outside !== current.outside;
    const merged =
      sources.after === sources.current
        ? { source: sources.before, structural: true }
        : scriptsDiffer
          ? await moveBack()
          : reverseComposition(before, after, current, slid, pieces);
    if (!merged || !merged.structural) return merged;
    const standing = project("current").timeline;
    if (
      timingConflict(
        project("before").timeline,
        project("after").timeline,
        standing,
      )
    )
      return null;
    const restored = cache.project(path, merged.source, settings.restored);
    const existing = timingProblems(standing);
    for (const problem of timingProblems(restored.timeline))
      if (!existing.has(problem)) return null;
    return {
      source: patchComposition(restored, restored.timeline, new Map()),
      structural: true,
    };
  } catch (error) {
    if (error instanceof TimelineError) return null;
    throw error;
  }
}

/**
 * Whether a later edit set a value this edit had set on the same clip. The merge compares only
 * where the clip ended up, which misses one set to something else and back.
 */
export async function setAgain(
  cache: ReturnType<typeof timelineReplayCache>,
  path: string,
  sources: { before: string; after: string },
  settings: TimelineSettings,
  later: readonly { before: string; after: string }[],
  text: (hash: string) => Promise<string>,
) {
  const before = cache.structure(path, sources.before);
  const after = cache.structure(path, sources.after);
  if (!before || !after) return false;
  /** A ripple moves the clips after it along, which doesn't set their place. */
  const slidBetween = (from: string, to: string) =>
    slidClips(
      cache.project(path, from, settings).timeline.clips,
      cache.project(path, to, settings).timeline.clips,
    );
  let fields = changedFields(before, after);
  if (fields.some(({ names }) => names.includes("data-start"))) {
    const slid = slidBetween(sources.before, sources.after);
    fields = fields.map((field) =>
      slid.has(field.id)
        ? { ...field, names: field.names.filter((n) => n !== "data-start") }
        : field,
    );
  }
  fields = fields.filter(({ names, body }) => names.length || body);
  if (!fields.length) return false;
  let clips = fields.map(({ raw }) => raw);
  for (const version of later) {
    const [old, written] = await Promise.all([
      text(version.before),
      text(version.after),
    ]);
    if (
      cache.holds(clips, version.before, old) &&
      cache.holds(clips, version.after, written)
    )
      continue;
    const was = cache.structure(path, old);
    const now = cache.structure(path, written);
    if (!was || !now) continue;
    const changes = new Map(
      changedFields(was, now).map((change) => [change.id, change]),
    );
    let slid: Set<string> | undefined;
    for (const { id, names, body } of fields) {
      if (was.elements.has(id) !== now.elements.has(id)) return true;
      const change = changes.get(id);
      if (!change) continue;
      if (body && change.body) return true;
      const again = names.filter((name) => change.names.includes(name));
      if (again.some((name) => name !== "data-start")) return true;
      if (again.length && !(slid ??= slidBetween(old, written)).has(id))
        return true;
    }
    clips = fields.flatMap(({ id }) => {
      const element = now.elements.get(id);
      return element ? [now.html.slice(element.start, element.end)] : [];
    });
  }
  return false;
}
