import type { ClipBackground } from "../../shared/matte";
import {
  VOLUME_TARGET,
  parseAutomation,
} from "@hyperframes/core/audio-automation";
import { z } from "zod";
import { volumePoints } from "../../shared/timeline/mix";
import { compactFxNode } from "../../shared/timeline/fx";
import {
  versionSeconds,
  versionShortReason,
} from "../../shared/timeline/versions";
import { sceneFlashes, sceneName } from "../../shared/timeline/scene";
import { syncOffsets } from "../../shared/timeline/sync";
import { sourceOutFrame, speedPoints } from "../../shared/timeline/speed";
import { TimelineViewSchema } from "../../shared/timeline/schema";
import type {
  Clip,
  Fps,
  Timeline,
  TimelineView,
  Version,
} from "../../shared/timeline/schema";

export const TimelineReplyFormatSchema = z.enum(["auto", "compact", "legacy"]);
type ReplyFormat = z.infer<typeof TimelineReplyFormatSchema>;
export const TimelineReadSchema = z.object({
  from: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "First frame of interest; clips ending after it are returned. from and to also narrow markers; tracks and the revision cover the whole timeline",
    ),
  to: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Exclusive end frame of interest"),
  tracks: z
    .array(z.number().int().nonnegative())
    .min(1)
    .optional()
    .describe("Track indexes whose clips to return; omit for all"),
  replyFormat: TimelineReplyFormatSchema.default("auto").describe(
    "auto keeps the original shape until the clips pass 64 KiB of JSON; compact omits null fields, playbackRate 1, hasAudio and adjustment false, enabled true, fadeIn and fadeOut 0, style {} and fx [], and keeps authored values such as opacity 1 and volume 0; legacy always includes the original clip fields and whole clip list unless filtered",
  ),
});
type TimelineFilters = Omit<z.infer<typeof TimelineReadSchema>, "replyFormat">;
// The review ledger has additional fields for the editor, such as every frame in a ripple.
const ReadMetadataSchema = TimelineViewSchema.omit({
  timeline: true,
  reviewEntries: true,
});

/** Large unfiltered reads use a summary to stay within MCP client reply limits. */
const CLIP_DETAIL_BUDGET = 64 * 1024;
const fitsClipBudget = (detail: unknown) =>
  Buffer.byteLength(JSON.stringify(detail)) <= CLIP_DETAIL_BUDGET;

/**
 * The timeline as agents read it: a clip's native automation becomes its volume points in
 * frames, as `setClip.automation` writes them, and the names of any other lanes, which can hold
 * hundreds of points. Effects leave out parameters at their defaults. Linked picture and sound
 * that have drifted apart carry their offset, as the timeline's out-of-sync badge shows it.
 */
/** Takes as agents read them: media takes give their In in source seconds. */
export const agentVersions = (versions: readonly Version[], fps: Fps) =>
  versions.map((version) => ({
    name: version.name,
    src: version.src,
    ...(version.sourceIn !== undefined && {
      sourceIn: versionSeconds(version, fps),
      fits: version.fits,
      offline: version.offline,
    }),
  }));

function agentClip(
  original: Clip,
  fps: Fps,
  offset: number | undefined,
  backgrounds?: ReadonlyMap<string, ClipBackground>,
) {
  const { automation, versions, ...rest } = original;
  const ramp = speedPoints(original, fps);
  const clip = {
    ...rest,
    background: rest.background
      ? (backgrounds?.get(rest.id) ?? {
          mode: "remove" as const,
          ...rest.background,
        })
      : null,
    ...(versions && {
      versions: agentVersions(versions, fps),
    }),
    fx: rest.fx.map(compactFxNode),
    ...(offset && { syncOffset: offset }),
    ...(ramp && {
      speed: { points: ramp },
      sourceOut: sourceOutFrame(original, fps),
    }),
  };
  if (!automation) return { ...clip, automation: null };
  const volume = volumePoints(automation, fps);
  const lanes = parseAutomation(automation)
    .lanes.map((lane) => lane.target)
    .filter((target) => target !== VOLUME_TARGET);
  return {
    ...clip,
    automation: {
      ...(volume && { volume }),
      ...(lanes.length && { lanes }),
    },
  };
}

function agentAudioGroups(
  groups: Timeline["authoredAudioGroups"],
  clips: readonly Clip[],
) {
  if (!groups) return undefined;
  const members = new Map<string, number>();
  for (const { authoredAudioGroupId: group } of clips)
    if (group) members.set(group, (members.get(group) ?? 0) + 1);
  return groups.map((group) => ({
    ...group,
    members: members.get(group.id) ?? 0,
    fx: group.fx.map(compactFxNode),
  }));
}

const agentMain = (main: Timeline["main"]) =>
  main ? { ...main, fx: main.fx.map(compactFxNode) } : undefined;

const agentTrack = (track: Timeline["tracks"][number]) => ({
  ...track,
  fx: track.fx.map(compactFxNode),
});

function agentTimelineWithOffsets(
  timeline: Timeline,
  whole: Timeline,
  offsets: ReadonlyMap<string, number>,
  backgrounds?: ReadonlyMap<string, ClipBackground>,
) {
  const main = agentMain(timeline.main);
  const { cutWords: _cutWords, takenByRipple: _taken, ...shown } = timeline;
  return {
    ...shown,
    authoredAudioGroups: agentAudioGroups(
      timeline.authoredAudioGroups,
      whole.clips,
    ),
    ...(main && { main }),
    tracks: timeline.tracks.map(agentTrack),
    clips: timeline.clips.map((original) =>
      agentClip(original, timeline.fps, offsets.get(original.id), backgrounds),
    ),
  };
}

/**
 * A removed background reads `{mode: "remove"}` with its refine and, where the matte's progress was
 * read, its state; a kept one reads null.
 */
export function agentTimeline(
  timeline: Timeline,
  whole = timeline,
  backgrounds?: ReadonlyMap<string, ClipBackground>,
) {
  return agentTimelineWithOffsets(
    timeline,
    whole,
    syncOffsets(whole),
    backgrounds,
  );
}

type AgentClip = ReturnType<typeof agentTimeline>["clips"][number];

/** A complete clip in the compact format. Omit its defaults only in snapshots. */
function compactClip(clip: AgentClip) {
  const {
    id,
    playbackRate,
    hasAudio,
    enabled,
    adjustment,
    fadeIn,
    fadeOut,
    style,
    fx,
    background,
    ...fields
  } = clip;
  return {
    id,
    ...Object.fromEntries(
      Object.entries<unknown>(fields).filter(([, value]) => value != null),
    ),
    ...(playbackRate !== 1 && { playbackRate }),
    ...(hasAudio && { hasAudio }),
    ...(!enabled && { enabled }),
    ...(adjustment && { adjustment }),
    ...(fadeIn !== 0 && { fadeIn }),
    ...(fadeOut !== 0 && { fadeOut }),
    ...(Object.keys(style).length > 0 && { style }),
    ...(fx.length > 0 && { fx }),
    ...(background && { background }),
  };
}

/** A timeline read, with review marks only for the clips and frames it returns. */
export function readTimelineReply(
  view: TimelineView,
  { replyFormat: format, ...filters }: z.infer<typeof TimelineReadSchema>,
  backgrounds?: ReadonlyMap<string, ClipBackground>,
) {
  const { agentChanges, agentMarks, ...rest } = ReadMetadataSchema.parse(view);
  const timeline = readTimeline(view.timeline, filters, format, backgrounds);
  if ("clipSummary" in timeline)
    return {
      ...rest,
      timeline: {
        ...timeline,
        clipSummary: {
          ...timeline.clipSummary,
          agentChangeCount: agentChanges?.length ?? 0,
          agentMarkCount: agentMarks?.length ?? 0,
        },
      },
    };
  const { from = 0, to = Infinity } = filters;
  const returned = new Set(timeline.clips.map(({ id }) => id));
  return {
    agentChanges: agentChanges?.filter((id) => returned.has(id)),
    agentMarks: agentMarks?.filter(({ frame }) => frame >= from && frame < to),
    ...rest,
    timeline,
  };
}

function readTimeline(
  whole: Timeline,
  filters: TimelineFilters,
  format: ReplyFormat,
  backgrounds?: ReadonlyMap<string, ClipBackground>,
) {
  const timeline = agentTimeline(
    filterTimeline(whole, filters),
    whole,
    backgrounds,
  );
  if (
    format === "legacy" ||
    (format === "auto" && fitsClipBudget(timeline.clips))
  )
    return timeline;

  const { clips, ...details } = timeline;
  const { from, to, tracks } = filters;
  const filtered =
    from !== undefined || to !== undefined || tracks !== undefined;
  // Above the default budget, an unfiltered read only needs counts and spans.
  if (filtered || format === "compact") {
    const compact = clips.map(compactClip);
    if (filtered || fitsClipBudget(compact))
      return { ...details, clips: compact };
  }

  const counts = new Map<
    number,
    { clipCount: number; from: number; to: number }
  >();
  for (const { track, start, duration } of clips) {
    const range = counts.get(track);
    if (range) {
      range.clipCount++;
      range.from = Math.min(range.from, start);
      range.to = Math.max(range.to, start + duration);
    } else {
      counts.set(track, { clipCount: 1, from: start, to: start + duration });
    }
  }
  return {
    ...details,
    clipSummary: {
      clipCount: clips.length,
      tracks: timeline.tracks.map(({ index }) => ({
        index,
        ...(counts.get(index) ?? { clipCount: 0, from: null, to: null }),
      })),
      guidance:
        'Clip details are omitted. Call timeline_read with a smaller frame window (from, to) or selected track indexes (tracks), or both. Use replyFormat: "compact" for exact IDs and details with clip defaults omitted.',
    },
  };
}

/** Structural equality matching `JSON.stringify(a) === JSON.stringify(b)` without stringifying. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  )
    return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const av = a[i];
      const bv = b[i];
      if (av === bv) continue;
      if (
        !jsonEqual(av === undefined ? null : av, bv === undefined ? null : bv)
      )
        return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length === 0 && bKeys.length === 0) return true;
  if (aKeys.length === bKeys.length) {
    let sameOrder = true;
    for (let i = 0; i < aKeys.length; i++) {
      const k = aKeys[i]!;
      if (k !== bKeys[i]!) {
        sameOrder = false;
        break;
      }
      const av = aObj[k];
      const bv = bObj[k];
      if (av === bv) continue;
      if (av === undefined || bv === undefined) {
        sameOrder = false;
        break;
      }
      if (!jsonEqual(av, bv)) return false;
    }
    if (sameOrder) return true;
  }
  let ai = 0;
  let bi = 0;
  while (true) {
    while (ai < aKeys.length && aObj[aKeys[ai]!] === undefined) ai++;
    while (bi < bKeys.length && bObj[bKeys[bi]!] === undefined) bi++;
    const aDone = ai === aKeys.length;
    const bDone = bi === bKeys.length;
    if (aDone || bDone) return aDone && bDone;
    const ak = aKeys[ai]!;
    if (ak !== bKeys[bi]!) return false;
    if (!jsonEqual(aObj[ak], bObj[ak])) return false;
    ai++;
    bi++;
  }
}

/** Classifies raw clip differences in one pass so unchanged and shift-only clips skip projection. */
function rawClipRelation(a: Clip, b: Clip): "same" | "start-only" | "changed" {
  if (a === b) return "same";
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length === bKeys.length) {
    let startChanged = false;
    let sameOrder = true;
    for (let i = 0; i < aKeys.length; i++) {
      const k = aKeys[i]!;
      if (k !== bKeys[i]!) {
        sameOrder = false;
        break;
      }
      const av = aObj[k];
      const bv = bObj[k];
      if (av === bv) continue;
      if (k === "start") {
        startChanged = true;
        continue;
      }
      if (av === undefined || bv === undefined) {
        sameOrder = false;
        break;
      }
      if (!jsonEqual(av, bv)) return "changed";
    }
    if (sameOrder) return startChanged ? "start-only" : "same";
  }
  let ai = 0;
  let bi = 0;
  let startChanged = false;
  while (true) {
    while (ai < aKeys.length && aObj[aKeys[ai]!] === undefined) ai++;
    while (bi < bKeys.length && bObj[bKeys[bi]!] === undefined) bi++;
    const aDone = ai === aKeys.length;
    const bDone = bi === bKeys.length;
    if (aDone || bDone) {
      if (!aDone || !bDone) return "changed";
      return startChanged ? "start-only" : "same";
    }
    const ak = aKeys[ai]!;
    if (ak !== bKeys[bi]!) return "changed";
    if (ak === "start") {
      if (aObj[ak] !== bObj[ak]) startChanged = true;
    } else if (!jsonEqual(aObj[ak], bObj[ak])) {
      return "changed";
    }
    ai++;
    bi++;
  }
}

function diffFields<T extends object, K extends keyof T>(
  old: T,
  item: T,
  key: K,
): Record<string, unknown> | null {
  const oldRec = old as Record<string, unknown>;
  const itemRec = item as Record<string, unknown>;
  let fields: Record<string, unknown> | null = null;
  for (const field of Object.keys(oldRec)) {
    const next = itemRec[field];
    if (!jsonEqual(oldRec[field], next)) {
      fields ??= { [key]: item[key] };
      fields[field] = next ?? null;
    }
  }
  for (const field of Object.keys(itemRec)) {
    if (Object.hasOwn(oldRec, field)) continue;
    const next = itemRec[field];
    if (next !== undefined) {
      fields ??= { [key]: item[key] };
      fields[field] = next ?? null;
    }
  }
  return fields;
}

function diff<T extends object, K extends keyof T>(
  before: readonly T[],
  after: readonly T[],
  key: K,
) {
  const previous = new Map(before.map((item) => [item[key], item]));
  const next = new Set(after.map((item) => item[key]));
  const added: T[] = [];
  /** Only the fields that changed, with their new values; a field that went away is null. */
  const changed: Record<string, unknown>[] = [];
  for (const item of after) {
    const old = previous.get(item[key]);
    if (!old) {
      added.push(item);
      continue;
    }
    if (jsonEqual(old, item)) continue;
    const fields = diffFields(old, item, key);
    if (fields) changed.push(fields);
  }
  const removed = before.flatMap((item) =>
    next.has(item[key]) ? [] : [item[key]],
  );
  if (!added.length && !changed.length && !removed.length) return undefined;
  return {
    ...(added.length && { added }),
    ...(changed.length && { changed }),
    ...(removed.length && { removed }),
  };
}

function diffClips(
  before: Timeline,
  after: Timeline,
  beforeById: ReadonlyMap<string, Clip>,
  beforeOffsets: ReadonlyMap<string, number>,
  afterOffsets: ReadonlyMap<string, number>,
  afterProjected?: readonly AgentClip[],
) {
  const afterIds = new Set(after.clips.map((clip) => clip.id));
  const sameFps =
    before.fps.num === after.fps.num && before.fps.den === after.fps.den;
  const added: AgentClip[] = [];
  const changed: Record<string, unknown>[] = [];
  for (let i = 0; i < after.clips.length; i++) {
    const afterClip = after.clips[i]!;
    const beforeClip = beforeById.get(afterClip.id);
    if (!beforeClip) {
      added.push(
        afterProjected
          ? afterProjected[i]!
          : agentClip(afterClip, after.fps, afterOffsets.get(afterClip.id)),
      );
      continue;
    }
    const beforeOffset = beforeOffsets.get(afterClip.id);
    const afterOffset = afterOffsets.get(afterClip.id);
    if (sameFps && beforeOffset === afterOffset) {
      const relation = rawClipRelation(beforeClip, afterClip);
      if (relation === "same") continue;
      if (
        relation === "start-only" &&
        !beforeClip.automation?.includes('"rate"')
      ) {
        changed.push({ id: afterClip.id, start: afterClip.start });
        continue;
      }
    }
    const oldItem = agentClip(beforeClip, before.fps, beforeOffset);
    const newItem = afterProjected
      ? afterProjected[i]!
      : agentClip(afterClip, after.fps, afterOffset);
    if (jsonEqual(oldItem, newItem)) continue;
    const fields = diffFields(oldItem, newItem, "id");
    if (fields) changed.push(fields);
  }
  const removed = before.clips.flatMap((clip) =>
    afterIds.has(clip.id) ? [] : [clip.id],
  );
  if (!added.length && !changed.length && !removed.length) return undefined;
  return {
    ...(added.length && { added }),
    ...(changed.length && { changed }),
    ...(removed.length && { removed }),
  };
}

function compactClipChanges(
  changes: NonNullable<ReturnType<typeof diff<AgentClip, "id">>>,
  beforeById: ReadonlyMap<string, Clip>,
) {
  const shifts = new Map<number, string[]>();
  for (const change of changes.changed ?? []) {
    const { id, start, ...other } = change;
    if (
      typeof id !== "string" ||
      typeof start !== "number" ||
      Object.keys(other).length
    )
      continue;
    const previous = beforeById.get(id)?.start;
    if (previous === undefined) continue;
    const by = start - previous;
    const ids = shifts.get(by);
    if (ids) ids.push(id);
    else shifts.set(by, [id]);
  }
  // A handful of moves is easier to consume as absolute starts.
  const shifted = [...shifts].flatMap(([by, ids]) =>
    ids.length >= 16 ? [{ by, ids }] : [],
  );
  const grouped = new Set(shifted.flatMap(({ ids }) => ids));
  const changed = changes.changed?.filter(
    ({ id }) => typeof id !== "string" || !grouped.has(id),
  );
  return {
    ...(changes.added && { added: changes.added.map(compactClip) }),
    ...(changes.removed && { removed: changes.removed }),
    ...(changed?.length && { changed }),
    ...(shifted.length && { shifted }),
  };
}

// Leave room for the MCP envelope, history ID, and the separate human-readable edit line.
const EDIT_RESULT_BUDGET = 14 * 1024;
const fitsEditBudget = (result: unknown, budget = EDIT_RESULT_BUDGET) => {
  const json = JSON.stringify(result);
  return (
    Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json)) <= budget
  );
};
const counts = (delta?: {
  added?: unknown[];
  changed?: unknown[];
  removed?: unknown[];
}) => ({
  added: delta?.added?.length ?? 0,
  changed: delta?.changed?.length ?? 0,
  removed: delta?.removed?.length ?? 0,
});

/**
 * What a timeline edit changed, so an agent can keep editing without reading the whole
 * timeline again. Added clips are complete, so new razor and insert ids are here.
 */
const EMPTY_OFFSETS: ReadonlyMap<string, number> = new Map();

function syncOffsetsForDiff(
  before: Timeline,
  after: Timeline,
  beforeById: ReadonlyMap<string, Clip>,
): {
  beforeOffsets: ReadonlyMap<string, number>;
  afterOffsets: ReadonlyMap<string, number>;
} {
  if (
    before.fps.num !== after.fps.num ||
    before.fps.den !== after.fps.den ||
    !jsonEqual(before.sources, after.sources)
  ) {
    return {
      beforeOffsets: syncOffsets(before),
      afterOffsets: syncOffsets(after),
    };
  }
  const dirtyLinks = new Set<string>();
  const linkDelta = new Map<string, number>();
  const linkBalance = new Map<string, number>();
  const afterOrder = new Map<string, string[]>();
  for (const afterClip of after.clips) {
    const link = afterClip.link;
    if (link !== null) {
      linkBalance.set(link, (linkBalance.get(link) ?? 0) + 1);
      let order = afterOrder.get(link);
      if (!order) afterOrder.set(link, (order = []));
      order.push(afterClip.id);
    }
    const beforeClip = beforeById.get(afterClip.id);
    if (!beforeClip) {
      if (link !== null) dirtyLinks.add(link);
      continue;
    }
    if (beforeClip.link !== link) {
      if (beforeClip.link !== null) dirtyLinks.add(beforeClip.link);
      if (link !== null) dirtyLinks.add(link);
      continue;
    }
    if (link === null) continue;
    if (
      beforeClip.track !== afterClip.track ||
      beforeClip.src !== afterClip.src ||
      beforeClip.kind !== afterClip.kind ||
      beforeClip.mediaStart !== afterClip.mediaStart ||
      beforeClip.playbackRate !== afterClip.playbackRate ||
      beforeClip.automation !== afterClip.automation
    ) {
      dirtyLinks.add(link);
      continue;
    }
    const delta = afterClip.start - beforeClip.start;
    if (delta !== 0 && beforeClip.automation?.includes('"rate"')) {
      dirtyLinks.add(link);
      continue;
    }
    const seen = linkDelta.get(link);
    if (seen === undefined) linkDelta.set(link, delta);
    else if (seen !== delta) dirtyLinks.add(link);
  }
  const beforeCursor = new Map<string, number>();
  for (const beforeClip of before.clips) {
    const link = beforeClip.link;
    if (link === null) continue;
    const next = (linkBalance.get(link) ?? 0) - 1;
    if (next === 0) linkBalance.delete(link);
    else linkBalance.set(link, next);
    const cursor = beforeCursor.get(link) ?? 0;
    beforeCursor.set(link, cursor + 1);
    if (afterOrder.get(link)?.[cursor] !== beforeClip.id) dirtyLinks.add(link);
  }
  for (const link of linkBalance.keys()) dirtyLinks.add(link);
  if (!dirtyLinks.size)
    return { beforeOffsets: EMPTY_OFFSETS, afterOffsets: EMPTY_OFFSETS };
  const beforeSubset = before.clips.filter(
    (clip) => clip.link !== null && dirtyLinks.has(clip.link),
  );
  const afterSubset = after.clips.filter(
    (clip) => clip.link !== null && dirtyLinks.has(clip.link),
  );
  return {
    beforeOffsets: beforeSubset.length
      ? syncOffsets({ ...before, clips: beforeSubset })
      : EMPTY_OFFSETS,
    afterOffsets: afterSubset.length
      ? syncOffsets({ ...after, clips: afterSubset })
      : EMPTY_OFFSETS,
  };
}

export function editReply(
  before: TimelineView,
  after: TimelineView,
  fullTimeline: boolean,
  format: ReplyFormat = "legacy",
) {
  const beforeById = new Map(
    before.timeline.clips.map((clip) => [clip.id, clip]),
  );
  const { beforeOffsets, afterOffsets } = fullTimeline
    ? {
        beforeOffsets: syncOffsets(before.timeline),
        afterOffsets: syncOffsets(after.timeline),
      }
    : syncOffsetsForDiff(before.timeline, after.timeline, beforeById);
  const timeline = fullTimeline
    ? agentTimelineWithOffsets(after.timeline, after.timeline, afterOffsets)
    : undefined;
  const oldTracks = before.timeline.tracks.map(agentTrack);
  const nextTracks = timeline
    ? timeline.tracks
    : after.timeline.tracks.map(agentTrack);
  const tracks = diff(oldTracks, nextTracks, "index");
  const changedTracks = new Set([
    ...(tracks?.added ?? []).map((track) => track.index),
    ...(tracks?.changed ?? []).map((track) => track.index),
  ]);
  // Track gain skips these clips; their fields do not change when the track's gain does.
  const warnings = changedTracks.size
    ? after.timeline.clips.flatMap(({ id, track, trackGainWarning }) =>
        trackGainWarning && changedTracks.has(track)
          ? [{ clipId: id, warning: trackGainWarning }]
          : [],
      )
    : [];
  const clips = diffClips(
    before.timeline,
    after.timeline,
    beforeById,
    beforeOffsets,
    afterOffsets,
    timeline?.clips,
  );
  const authoredAudioGroups =
    before.timeline.authoredAudioGroups?.length ||
    after.timeline.authoredAudioGroups?.length
      ? diff(
          agentAudioGroups(
            before.timeline.authoredAudioGroups,
            before.timeline.clips,
          ) ?? [],
          (timeline
            ? timeline.authoredAudioGroups
            : agentAudioGroups(
                after.timeline.authoredAudioGroups,
                after.timeline.clips,
              )) ?? [],
          "id",
        )
      : undefined;
  const oldMain = agentMain(before.timeline.main);
  const nextMain = timeline ? timeline.main : agentMain(after.timeline.main);
  const changes = {
    clips,
    tracks,
    markers: diff(before.timeline.markers, after.timeline.markers, "id"),
    authoredAudioGroups,
    ...(!jsonEqual(before.timeline.range, after.timeline.range) && {
      range: after.timeline.range,
    }),
    ...(!jsonEqual(oldMain, nextMain) && {
      main: nextMain ?? null,
    }),
    ...(!jsonEqual(before.timeline.look, after.timeline.look) && {
      look: after.timeline.look ?? null,
    }),
    ...(before.timeline.motionBlur !== after.timeline.motionBlur && {
      motionBlur: after.timeline.motionBlur ?? null,
    }),
    ...(!jsonEqual(
      before.timeline.sourceGrades,
      after.timeline.sourceGrades,
    ) && {
      sourceGrades: after.timeline.sourceGrades ?? {},
    }),
    ...(!jsonEqual(before.timeline.fps, after.timeline.fps) && {
      fps: after.timeline.fps,
    }),
    ...(!jsonEqual(before.size, after.size) && {
      size: after.size,
    }),
    ...(before.timeline.duration !== after.timeline.duration && {
      duration: after.timeline.duration,
    }),
  };
  // Report a take once: when this edit adds it too short or makes it stop fitting.
  for (const clip of after.timeline.clips) {
    if (!clip.versions?.length) continue;
    const previousVersions = beforeById.get(clip.id)?.versions;
    for (const [index, version] of clip.versions.entries()) {
      const was = previousVersions?.[index];
      if (
        !version.offline &&
        version.fits === false &&
        !(was?.src === version.src && was.fits === false)
      )
        warnings.push({
          clipId: clip.id,
          warning: versionShortReason(version, after.timeline.fps),
        });
    }
  }
  // Report a scene change that misses its cut once, on the edit that leaves it there.
  const flashKey = ({ clip, cut }: ReturnType<typeof sceneFlashes>[number]) =>
    `${clip.id} ${cut - clip.start}`;
  const flashes = new Set(sceneFlashes(before.timeline).map(flashKey));
  for (const flash of sceneFlashes(after.timeline)) {
    if (flashes.has(flashKey(flash))) continue;
    const { clip, scene, from, to, cut } = flash;
    const frames = to - from;
    warnings.push({
      clipId: clip.id,
      warning: `${sceneName(scene, after.size)} shows for ${frames} frame${frames === 1 ? "" : "s"} beside the cut at frame ${cut}. Set the scene change on frame ${cut} to avoid a flash.`,
    });
  }
  const result = {
    revision: after.revision,
    composition: after.composition,
    changes,
    ...(after.skippedClips?.length && { skippedClips: after.skippedClips }),
    ...(after.rippleCuts?.length && { rippleCuts: after.rippleCuts }),
    ...(warnings.length && { warnings }),
    ...(after.notices?.length && { notices: after.notices }),
    ...(after.audioTail && { audioTail: after.audioTail }),
    ...(timeline && {
      timeline:
        format === "compact"
          ? { ...timeline, clips: timeline.clips.map(compactClip) }
          : timeline,
      size: after.size,
      agentChanges: after.agentChanges,
      agentMarks: after.agentMarks,
    }),
  };
  if (
    format === "legacy" ||
    (format === "auto" && (fullTimeline || fitsEditBudget(result)))
  )
    return result;

  const compact = {
    ...result,
    changes: {
      ...changes,
      clips: clips && compactClipChanges(clips, beforeById),
    },
  };
  return compact;
}

/**
 * The answer to an agent's edit: what changed from the timeline the edit applied to, bounded for
 * `auto`. A new frame grid and `fullTimeline` answer with the whole timeline.
 */
export function agentEditReply(
  before: TimelineView,
  after: TimelineView,
  format: ReplyFormat,
  fullTimeline: boolean,
  formatChanged: boolean,
) {
  const complete = formatChanged || fullTimeline;
  const delta = editReply(
    before,
    after,
    complete,
    formatChanged ? "legacy" : format,
  );
  return format === "auto" && !complete ? boundedEditReply(delta) : delta;
}

export function boundedEditReply(result: ReturnType<typeof editReply>) {
  if (fitsEditBudget(result)) return result;
  const { changes, skippedClips, warnings, ...metadata } = result;
  const { clips, tracks, markers, authoredAudioGroups, ...values } = changes;
  const shifted = clips && "shifted" in clips ? clips.shifted : undefined;
  const summary = {
    ...metadata,
    ...values,
    changeCounts: {
      clips: {
        ...counts(clips),
        changed:
          (clips?.changed?.length ?? 0) +
          (shifted?.reduce((total, { ids }) => total + ids.length, 0) ?? 0),
      },
      tracks: counts(tracks),
      markers: counts(markers),
      authoredAudioGroups: counts(authoredAudioGroups),
      skippedClips: skippedClips?.length ?? 0,
      warnings: warnings?.length ?? 0,
    },
    guidance:
      "Read affected frame windows or tracks with timeline_read for the saved values and clip IDs.",
  };
  const addedClipIds = clips?.added?.map(({ id }) => id);
  const withFeedback = {
    ...summary,
    skippedClips,
    warnings,
  };
  const bounded = fitsEditBudget(withFeedback) ? withFeedback : summary;
  const withIds = { ...bounded, addedClipIds };
  return addedClipIds && fitsEditBudget(withIds) ? withIds : bounded;
}

/** What a sound edit measured: each clip it set, or the voices it listened to. */
export const MeasureSchema = z.looseObject({
  clips: z
    .array(
      z.looseObject({
        measured: z.number().nullable(),
        reaches: z.number().nullable(),
        volume: z.number(),
      }),
    )
    .optional(),
  voices: z.array(z.string()).optional(),
});
export type Measure = z.infer<typeof MeasureSchema>;

/** The measurement in full, or with counts and ranges for lists that would swamp the reply. */
export function boundedMeasure(measure: Measure) {
  if (fitsEditBudget(measure, EDIT_RESULT_BUDGET / 2)) return measure;
  const { clips = [], voices, ...totals } = measure;
  const range = (key: "measured" | "reaches" | "volume") => {
    const values = clips.flatMap((clip) => clip[key] ?? []);
    return values.length
      ? { min: Math.min(...values), max: Math.max(...values) }
      : null;
  };
  return {
    ...totals,
    ...(voices && { voiceCount: voices.length }),
    ...(clips.length && {
      clipCount: clips.length,
      measured: range("measured"),
      reaches: range("reaches"),
      volume: range("volume"),
    }),
  };
}

/** Clips and markers overlapping the half-open frame range `[from, to)`, on the given tracks. */
function filterTimeline(
  timeline: Timeline,
  { from = 0, to = Infinity, tracks }: TimelineFilters,
): Timeline {
  const overlaps = (start: number, length: number) =>
    start < to && (start + length > from || (length === 0 && start >= from));
  return {
    ...timeline,
    clips: timeline.clips.filter(
      (clip) =>
        (!tracks || tracks.includes(clip.track)) &&
        overlaps(clip.start, clip.duration),
    ),
    markers: timeline.markers.filter((marker) =>
      overlaps(marker.frame, marker.duration),
    ),
  };
}
