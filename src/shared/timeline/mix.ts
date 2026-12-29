import {
  HF_AUDIO_AUTOMATION_VERSION,
  MAX_AUTOMATION_POINTS,
  RATE_TARGET,
  VOLUME_TARGET,
  gainedVolume,
  isBentSegment,
  parseAutomation,
  parseAutomationTarget,
  sampleAutomationLane,
  serializeAutomation,
} from "@hyperframes/core/audio-automation";
import type { HfAutomationLane } from "@hyperframes/core/audio-automation";
import { clampFadesToDuration } from "@hyperframes/core/audio-fade";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { AUDIO_SAMPLE_RATE, frames, sampleOf } from "./piece.ts";
import { TimelineError } from "./errors.ts";
import type { z } from "zod";
import type { Clip, Fps, VolumePointSchema } from "./schema.ts";

export const CUTROOM_AUDIO_GROUP_PREFIX = "cutroom-bus-";

export const trackGainWarning = (group: string) =>
  `Track gain does not apply to this clip because it belongs to authored audio group "${group}".`;

const microseconds = (seconds: number) => Math.round(seconds * 1e6) / 1e6;
// A 48 kHz sample is exactly 125 sixths of a microsecond. Keep that precision
// so repeated cuts write the same keys as one cut and the pieces still join.
const audioTime = (seconds: number) =>
  Math.round(seconds * 6_000_000) / 6_000_000;
const frameSeconds = (frames: number, fps: Fps) =>
  microseconds((frames * fps.den) / fps.num);
const AUTOMATION_TICKS = 1_000;
const automationFrame = (seconds: number, fps: Fps) =>
  Math.round(((seconds * fps.num) / fps.den) * AUTOMATION_TICKS) /
  AUTOMATION_TICKS;

/**
 * Straight runs from `start` to `end` that follow `value` within `tolerance`, ending on `end`.
 * The point at `start` is the caller's.
 */
export function linearRun(
  value: (time: number) => number,
  start: number,
  end: number,
  tolerance = 0.0001,
  depth = 0,
): HfAutomationLane["points"] {
  const middle = (start + end) / 2;
  if (
    depth < 12 &&
    [0.25, 0.5, 0.75].some(
      (fraction) =>
        Math.abs(
          value(start + (end - start) * fraction) -
            (value(start) + (value(end) - value(start)) * fraction),
        ) > tolerance,
    )
  )
    return [
      ...linearRun(value, start, middle, tolerance, depth + 1),
      ...linearRun(value, middle, end, tolerance, depth + 1),
    ];
  return [{ t: end, v: value(end) }];
}

/**
 * A lane on a clip that starts `offset` seconds later in its source: its points move earlier, and
 * where the new start falls inside a segment, the rest of that segment keeps its shape. A negative
 * offset only moves them later.
 */
function startLaneAt(
  lane: HfAutomationLane,
  offset: number,
  round = microseconds,
): HfAutomationLane {
  const moved = lane.points.map((point) => ({
    ...point,
    t: round(point.t - offset),
  }));
  const kept = moved.filter((point) => point.t >= 0);
  const crossing = moved.findLast((point) => point.t < 0);
  if (!crossing || kept[0]?.t === 0) return { ...lane, points: kept };
  const value = (time: number) => sampleAutomationLane(lane, time + offset);
  const next = kept[0];
  const head = { t: 0, v: value(0) };
  const points = !next
    ? [head, ...kept]
    : crossing.ease === "hold"
      ? [{ ...head, ease: crossing.ease }, ...kept]
      : crossing.ease || isBentSegment(crossing)
        ? [head, ...linearRun(value, 0, next.t).slice(0, -1), ...kept]
        : [head, ...kept];
  if (points.length > MAX_AUTOMATION_POINTS)
    throw new TimelineError(
      "unsupported",
      "The cut would exceed HyperFrames' automation limit.",
    );
  return { ...lane, points };
}

/**
 * Clip-local automation re-timed for an element that starts `seconds` earlier than the clip, as
 * one does under a transition. A negative value reads such an element's automation back.
 */
export function offsetAutomation(automation: string, seconds: number) {
  if (!seconds) return automation;
  const parsed = parseAutomation(automation);
  return serializeAutomation({
    ...parsed,
    lanes: parsed.lanes.map((lane) =>
      lane.target === RATE_TARGET ? lane : startLaneAt(lane, -seconds),
    ),
  });
}

/**
 * Automation for the same media at another speed: `timeOf` gives each point's new time in seconds.
 */
export function retimeAutomation(
  automation: string | null,
  timeOf: (seconds: number) => number,
) {
  if (!automation) return automation;
  const parsed = parseAutomation(automation);
  return serializeAutomation({
    ...parsed,
    lanes: parsed.lanes.map((lane) =>
      lane.target === RATE_TARGET
        ? lane
        : startLaneAt(
            {
              ...lane,
              points: lane.points.map((point) => ({
                ...point,
                t: microseconds(timeOf(point.t)),
              })),
            },
            0,
          ),
    ),
  });
}

/** The level at `at`, held on from there where the lane's own point before it holds. */
const levelInto = (lane: HfAutomationLane, at: number) => ({
  v: sampleAutomationLane(lane, at),
  ...(lane.points.findLast((point) => point.t <= at)?.ease === "hold" && {
    ease: "hold" as const,
  }),
});

/**
 * Automation with `by` seconds opened at clip-local `at`: points from there move later, and where
 * points lie on both sides, the level at `at` holds through the opened time. Speed stays.
 */
export function openAutomation(
  automation: string | null,
  at: number,
  by: number,
) {
  if (!automation) return automation;
  const parsed = parseAutomation(automation);
  return serializeAutomation({
    ...parsed,
    lanes: parsed.lanes.map((lane) => {
      const before = lane.points.filter((point) => point.t < at);
      const after = lane.points.filter((point) => point.t >= at);
      if (lane.target === RATE_TARGET || !after.length) return lane;
      const value = (time: number) => sampleAutomationLane(lane, time);
      const v = value(at);
      const last = before.at(-1);
      const next = after[0]!;
      if (last && next.t > at && last.ease !== "hold" && isBentSegment(last)) {
        // Cut inside a curve: straight runs keep the shape of both parts.
        const points = [
          ...before.slice(0, -1),
          { t: last.t, v: last.v },
          ...linearRun(value, last.t, at),
          { t: microseconds(at + by), v },
          ...[...linearRun(value, at, next.t).slice(0, -1), ...after].map(
            (point) => ({ ...point, t: microseconds(point.t + by) }),
          ),
        ];
        if (points.length > MAX_AUTOMATION_POINTS)
          throw new TimelineError(
            "unsupported",
            "The edit would exceed HyperFrames' automation limit.",
          );
        return { ...lane, points };
      }
      const held = before.length
        ? [
            { t: at, v },
            ...(next.t === at ? [] : [{ ...levelInto(lane, at), t: at + by }]),
          ]
        : [];
      return {
        ...lane,
        points: withoutFlatHolds(
          [
            ...before,
            ...held,
            ...after.map((point) => ({
              ...point,
              t: microseconds(point.t + by),
            })),
          ],
          held,
          (point) => point.v,
        ),
      };
    }),
  });
}

/** Returns undefined if the range cannot close without changing its automation. */
export function closeAutomation(
  automation: string | null,
  from: number,
  to: number,
  fps: Fps,
) {
  if (!automation) return automation;
  const parsed = parseAutomation(automation);
  const lanes: HfAutomationLane[] = [];
  for (const lane of parsed.lanes) {
    const next =
      lane.target === RATE_TARGET
        ? -1
        : lane.points.findIndex(({ t }) => automationFrame(t, fps) >= from);
    if (next < 0) {
      lanes.push(lane);
      continue;
    }
    const before = lane.points[next - 1];
    const after = lane.points[next]!;
    if (
      automationFrame(after.t, fps) < to ||
      (before && (before.v !== after.v || isBentSegment(before)))
    )
      return undefined;
    const seconds = ((to - from) * fps.den) / fps.num;
    const points = lane.points.map((point, index) =>
      index < next ? point : { ...point, t: microseconds(point.t - seconds) },
    );
    if (
      points.some(
        ({ t }, index) =>
          index > 0 &&
          automationFrame(t, fps) <= automationFrame(points[index - 1]!.t, fps),
      )
    )
      return undefined;
    lanes.push({ ...lane, points });
  }
  return serializeAutomation({ ...parsed, lanes });
}

/**
 * Drops each of `holds` where the level is already flat through it, so opening and joining time
 * over and over adds no points the user would have to drag. The user's own points all stay.
 */
export function withoutFlatHolds<Point>(
  points: Point[],
  holds: readonly Point[],
  level: (point: Point) => string | number,
) {
  return points.filter((point, index) => {
    if (!holds.includes(point)) return true;
    const before = points[index - 1];
    const after = points[index + 1];
    // The level holds past a lane's first and last points; a lane's only point stays.
    return (
      (before === undefined && after === undefined) ||
      (before !== undefined && level(before) !== level(point)) ||
      (after !== undefined && level(after) !== level(point))
    );
  });
}

type LanePoint = HfAutomationLane["points"][number];

/** The level a clip without points for `target` plays at, or undefined for an effect it lacks. */
function levelWithoutPoints(clip: Pick<Clip, "fx">, target: string) {
  const parsed = parseAutomationTarget(target);
  if (parsed?.kind !== "fx") return 1;
  const value = clip.fx.find((node) => node.id === parsed.nodeId)?.params[
    parsed.param
  ];
  return typeof value === "number" ? value : undefined;
}

/**
 * One clip's automation from two pieces': the first's up to its `end`, holding its level there,
 * then the second's from `at`, both in frames into the first. Where their levels differ, or only
 * one has points, each piece keeps its own level up to the join.
 */
export function joinAutomation(
  first: Pick<Clip, "automation" | "fx">,
  second: Pick<Clip, "automation" | "fx">,
  end: number,
  at: number,
  fps: Fps,
) {
  const automation = first.automation ?? second.automation;
  if (!automation) return null;
  const lanes = (clip: Pick<Clip, "automation">) =>
    clip.automation ? parseAutomation(clip.automation).lanes : [];
  const [heads, tails] = [lanes(first), lanes(second)];
  const targets = new Set([...heads, ...tails].map((lane) => lane.target));
  const [endTime, atTime] = [frameSeconds(end, fps), frameSeconds(at, fps)];
  return serializeAutomation({
    ...parseAutomation(automation),
    lanes: [...targets].map((target) => {
      const head = heads.find((lane) => lane.target === target);
      const tail = tails.find((lane) => lane.target === target);
      const lane = (head ?? tail)!;
      const still =
        levelWithoutPoints(first, target) ??
        sampleAutomationLane(lane, head ? endTime : 0);
      const closing = head ? sampleAutomationLane(head, endTime) : still;
      const opening = tail ? sampleAutomationLane(tail, 0) : still;
      const meets = Math.abs(closing - opening) < 0.001;
      const holdFrom = meets || at > end ? endTime : frameSeconds(end - 1, fps);
      const held: LanePoint[] =
        meets && at === end
          ? []
          : [
              {
                ...(head ? levelInto(head, holdFrom) : { v: still }),
                ...(!meets && { ease: "hold" as const }),
                t: holdFrom,
              },
            ];
      const opens: LanePoint[] =
        tail?.points[0]?.t === 0 || (head && tail && meets)
          ? []
          : [{ ...(tail ? levelInto(tail, 0) : { v: still }), t: atTime }];
      const moved =
        tail?.points.map((point) => ({
          ...point,
          t: microseconds(point.t + atTime),
        })) ?? [];
      // A cut writes a point at the start of the piece after it, to hold its level there.
      const edge = head && tail?.points[0]?.t === 0 ? moved.slice(0, 1) : [];
      return {
        ...lane,
        points: withoutFlatHolds(
          [
            ...(head?.points.filter((point) => point.t < holdFrom) ?? []),
            ...held,
            ...opens,
            ...moved,
          ],
          [...held, ...opens, ...edge],
          (point) => point.v,
        ),
      };
    }),
  });
}

/** A point on a clip's volume lane: clip-local frames, and linear gain on top of the clip's gain. */
export type VolumePoint = z.infer<typeof VolumePointSchema>;

/** A volume point's gain to six places, without rounding +12 dB above its limit. */
export const volumePointGain = (gain: number) =>
  Math.min(MAX_AUDIO_GAIN, Math.round(gain * 1e6) / 1e6);

/** A clip's gain moved by a ratio, up to +12 dB. A silent clip stays silent. */
export const shiftGain = (volume: number | null, ratio: number) =>
  Math.min(MAX_AUDIO_GAIN, (volume ?? 1) * ratio);

/** Keep both keys when a cut or a tight bend puts two levels on one rounded tick. */
function volumeFrame(points: readonly LanePoint[], index: number, fps: Fps) {
  const time = points[index]!.t;
  const frame = automationFrame(time, fps);
  const previous = points[index - 1];
  const next = points[index + 1];
  return (previous && automationFrame(previous.t, fps) === frame) ||
    (next && automationFrame(next.t, fps) === frame)
    ? (time * fps.num) / fps.den
    : frame;
}

/** The clip's volume lane as points, or null when it has none. */
export function volumePoints(
  automation: string | null,
  fps: Fps,
): VolumePoint[] | null {
  if (!automation) return null;
  const lane = parseAutomation(automation).lanes.find(
    (entry) => entry.target === VOLUME_TARGET,
  );
  return (
    lane?.points.map((point, index) => {
      const frame = volumeFrame(lane.points, index, fps);
      const gain = volumePointGain(point.v);
      // Both the editor and agents write back the full lane when changing one point.
      const keep =
        isBentSegment(point) ||
        frameSeconds(frame, fps) !== point.t ||
        gain !== point.v;
      return keep ? { frame, gain, shapeFrom: index } : { frame, gain };
    }) ?? null
  );
}

/**
 * Replace the volume lane, leaving effects and speed intact. A plain frame and gain start a
 * straight run. Point edits can keep the original shape and precision through shapeFrom.
 */
export function withVolumePoints(
  automation: string | null,
  points: readonly VolumePoint[],
  fps: Fps,
) {
  const parsed = automation
    ? parseAutomation(automation)
    : { version: HF_AUDIO_AUTOMATION_VERSION, lanes: [] };
  const source = parsed.lanes.find(
    (lane) => lane.target === VOLUME_TARGET,
  )?.points;
  const ordered = points.toSorted((a, b) => a.frame - b.frame);
  const timed = ordered.map(({ frame, gain, shapeFrom }) => {
    const t = frameSeconds(frame, fps);
    if (shapeFrom === undefined) return { t, v: gain };
    const prior = source?.[shapeFrom];
    if (!source || !prior)
      throw new TimelineError(
        "unsupported",
        "The volume point to copy is missing.",
      );
    return {
      ...prior,
      t: volumeFrame(source, shapeFrom, fps) === frame ? prior.t : t,
      v: volumePointGain(prior.v) === gain ? prior.v : gain,
    };
  });
  if (
    timed.some(
      (point, index) =>
        index &&
        (point.t <= timed[index - 1]!.t ||
          ordered[index]!.frame === ordered[index - 1]!.frame),
    )
  )
    throw new TimelineError(
      "unsupported",
      "Two volume points share a frame. Give each its own frame.",
    );
  const lanes = [
    ...parsed.lanes.filter((lane) => lane.target !== VOLUME_TARGET),
    ...(timed.length ? [{ target: VOLUME_TARGET, points: timed }] : []),
  ];
  return lanes.length ? serializeAutomation({ ...parsed, lanes }) : null;
}

/** Clip speed governs media timing, even though HyperFrames stores it beside the mix lanes. */
export function clearAudioAutomation(automation: string | null) {
  if (!automation) return null;
  const parsed = parseAutomation(automation);
  const lanes = parsed.lanes.filter((lane) => lane.target === RATE_TARGET);
  if (lanes.length === parsed.lanes.length) return automation;
  if (!lanes.length) return null;
  return serializeAutomation({ ...parsed, lanes });
}

/** Automation without the lanes of removed effects, so a new effect minted with one of their ids starts clean. */
export function withoutFxLanes(
  automation: string | null,
  ids: ReadonlySet<string>,
) {
  if (!automation || !ids.size) return automation;
  const parsed = parseAutomation(automation);
  const lanes = parsed.lanes.filter((lane) => {
    const target = parseAutomationTarget(lane.target);
    return target?.kind !== "fx" || !ids.has(target.nodeId);
  });
  if (lanes.length === parsed.lanes.length) return automation;
  return lanes.length ? serializeAutomation({ ...parsed, lanes }) : null;
}

/** Effective fades, in frames, using the same proportional clamp as preview and render. */
export function clipFades(clip: Pick<Clip, "fadeIn" | "fadeOut" | "duration">) {
  return clampFadesToDuration(clip, clip.duration);
}

/** Trims keep edge fades; cuts preserve the source envelope across their internal edge. */
export function windowMix(
  clip: Pick<
    Clip,
    "start" | "fadeIn" | "fadeOut" | "duration" | "automation" | "volume"
  >,
  from: number,
  duration: number,
  fps: Fps,
  mode: "trim" | "cut",
): { fadeIn?: number; fadeOut?: number; automation?: string | null } {
  if (mode === "trim" && (from === 0 || !clip.automation)) return {};
  const { fadeIn, fadeOut } =
    mode === "cut" ? clipFades(clip) : { fadeIn: 0, fadeOut: 0 };
  const to = from + duration;
  // A scaled fade must be baked: retaining its authored length would rescale it to the cut piece.
  const nextIn =
    from <= 0 && fadeIn === clip.fadeIn && fadeIn <= duration ? fadeIn : 0;
  const nextOut =
    to >= clip.duration &&
    fadeOut === clip.fadeOut &&
    fadeOut <= duration - nextIn
      ? fadeOut
      : 0;
  const seconds = (frames: number) => frameSeconds(frames, fps);
  const offset = seconds(from);
  const automation = clip.automation
    ? parseAutomation(clip.automation)
    : { version: HF_AUDIO_AUTOMATION_VERSION, lanes: [] };
  const volume = automation.lanes.find((lane) => lane.target === VOLUME_TARGET);
  // A Hold can change by the full gain between two samples. Move it by the
  // whole samples the mixer took off the front, including the start's rounding.
  const held =
    from !== 0 &&
    volume?.points.some(
      (point, index, points) =>
        point.ease === "hold" && index + 1 < points.length,
    );
  const volumeOffset = held
    ? Number(
        sampleOf(frames(clip.start + from, fps)) -
          sampleOf(frames(clip.start, fps)),
      ) / AUDIO_SAMPLE_RATE
    : offset;
  const volumeTime = (t: number) =>
    held ? audioTime(t - volumeOffset) : t - offset;
  // Retain the source ramp beyond a cut so extension cannot hold a partial level.
  const length = Math.max(
    seconds(clip.duration - from),
    volumeTime(volume?.points.at(-1)?.t ?? 0),
  );
  const partialIn = fadeIn > 0 && nextIn === 0 && from < fadeIn;
  const partialOut =
    fadeOut > 0 && nextOut === 0 && to > clip.duration - fadeOut;
  const residual = (time: number) => {
    const frame = (time * fps.num) / fps.den;
    const head = partialIn
      ? Math.max(0, Math.min(1, (from + frame) / fadeIn))
      : 1;
    const tail = partialOut
      ? Math.max(0, Math.min(1, (clip.duration - from - frame) / fadeOut))
      : 1;
    return head * tail;
  };
  // Known limit: a head trim loses earlier clip-local points; restoring them needs source-anchored keyframes.
  const lanes = automation.lanes.map((lane) =>
    from === 0 || lane.target === RATE_TARGET
      ? lane
      : lane === volume && held
        ? startLaneAt(lane, volumeOffset, audioTime)
        : startLaneAt(lane, offset),
  );
  if (partialIn || partialOut) {
    // A shifted key and the fade knee can round to different microseconds
    // on the same editor tick. Keep the authored key in that case.
    const knees = new Map(
      [
        0,
        length,
        seconds(fadeIn - from),
        seconds(clip.duration - fadeOut - from),
      ]
        .filter((time) => time >= 0 && time <= length)
        .map((time) => [automationFrame(time, fps), time]),
    );
    const steps = new Map<number, number>();
    const times: number[] = [];
    const keys = volume?.points ?? [];
    for (const [index, point] of keys.entries()) {
      const time = volumeTime(point.t);
      if (time < 0 || time > length) continue;
      knees.delete(automationFrame(time, fps));
      times.push(time);
      const prior = keys[index - 1];
      if (prior?.ease === "hold" && prior.v !== point.v)
        steps.set(time, point.v);
    }
    times.push(...knees.values());
    times.sort((a, b) => a - b);
    const value = (time: number) => {
      const lane =
        steps.get(time) ??
        (volume ? sampleAutomationLane(volume, time + volumeOffset) : 1);
      const gain = clip.volume ?? 1;
      return (
        (gain > 0 ? gainedVolume(lane, gain) / gain : lane) * residual(time)
      );
    };
    const points: HfAutomationLane["points"] = [{ t: 0, v: value(0) }];
    // Native fades alone are linear. Existing volume curves may need extra breakpoints after multiplication.
    for (const end of times) {
      if (end === 0) continue;
      const start = points.at(-1)!;
      if (!steps.has(end)) {
        points.push(...linearRun(value, start.t, end));
        continue;
      }
      // A Hold stays flat until the jump unless the native fade is still moving.
      // Follow the fade to the last distinct position the volume editor can save.
      const prior = automationFrame(end, fps) - 1 / AUTOMATION_TICKS;
      const edge = Math.min(end - 1e-6, frameSeconds(prior, fps));
      if (automationFrame(edge, fps) > automationFrame(start.t, fps)) {
        const level = value(edge);
        if (level !== start.v) points.push({ t: edge, v: level });
      }
      points.at(-1)!.ease = "hold";
      points.push({ t: end, v: value(end) });
    }
    if (points.length > MAX_AUTOMATION_POINTS)
      throw new TimelineError(
        "unsupported",
        "The cut would exceed HyperFrames' volume automation limit.",
      );
    const lane = { target: VOLUME_TARGET, points };
    const index = lanes.findIndex((entry) => entry.target === VOLUME_TARGET);
    if (index < 0) lanes.push(lane);
    else lanes[index] = lane;
  }
  return {
    ...(mode === "cut" && { fadeIn: nextIn, fadeOut: nextOut }),
    automation: lanes.length
      ? serializeAutomation({ ...automation, lanes })
      : null,
  };
}

/**
 * `automation` with `level` multiplied into its volume lane, for a clip `length` seconds long.
 * `turns` are the times `level` changes direction. All times are the clip's own seconds.
 */
export function scaledAutomation(
  automation: string | null,
  length: number,
  turns: readonly number[],
  level: (time: number) => number,
): string | null {
  const parsed = automation
    ? parseAutomation(automation)
    : { version: HF_AUDIO_AUTOMATION_VERSION, lanes: [] };
  const volume = parsed.lanes.find(({ target }) => target === VOLUME_TARGET);
  const times = [
    ...new Set(
      [0, ...turns, ...(volume?.points.map(({ t }) => t) ?? []), length].map(
        microseconds,
      ),
    ),
  ]
    .filter((time) => time >= 0 && time <= length)
    .sort((a, b) => a - b);
  const middles = times.slice(1).map((time, i) => (times[i]! + time) / 2);
  if ([...times, ...middles].every((time) => level(time) === 1))
    return automation;
  const value = (time: number) =>
    (volume ? sampleAutomationLane(volume, time) : 1) * level(time);
  const curved = [{ t: times[0]!, v: value(times[0]!) }];
  for (let index = 1; index < times.length; index++)
    curved.push(...linearRun(value, times[index - 1]!, times[index]!));
  const points =
    curved.length > MAX_AUTOMATION_POINTS
      ? times.slice(-MAX_AUTOMATION_POINTS).map((t) => ({ t, v: value(t) }))
      : curved;
  return serializeAutomation({
    ...parsed,
    lanes: [
      ...parsed.lanes.filter((lane) => lane !== volume),
      { target: VOLUME_TARGET, points },
    ],
  });
}

/** Fades in seconds, clip-local automation and linear gain: what HyperFrames reads from a clip. */
export type ClipMix = {
  fadeIn: number;
  fadeOut: number;
  automation: string | null;
  volume: number | null;
};

const MICROSECOND_GRID: Fps = { num: 1_000_000, den: 1 };

/**
 * A clip's mix once something above it, such as a trimmed mount, lets it through `head` seconds
 * after its own start. Fades and lanes stay clip-local, as a cut leaves them: a fade-in already
 * under way is baked into the volume lane at the level it has reached, and lanes move earlier.
 * The tail is untouched. Null when nothing is cut or the bake would exceed HyperFrames' limits.
 */
export function mixFromHead(
  mix: ClipMix,
  head: number,
  length: number,
): ClipMix | null {
  const from = Math.round(head * 1e6);
  const duration = Math.round(length * 1e6);
  if (from <= 0 || from >= duration) return null;
  try {
    const cut = windowMix(
      {
        start: 0,
        fadeIn: Math.round(mix.fadeIn * 1e6),
        fadeOut: Math.round(mix.fadeOut * 1e6),
        duration,
        automation: mix.automation,
        volume: mix.volume,
      },
      from,
      duration - from,
      MICROSECOND_GRID,
      "cut",
    );
    return {
      fadeIn: (cut.fadeIn ?? 0) / 1e6,
      fadeOut: (cut.fadeOut ?? 0) / 1e6,
      automation: cut.automation ?? mix.automation,
      volume: mix.volume,
    };
  } catch (error) {
    if (error instanceof TimelineError) return null;
    throw error;
  }
}
