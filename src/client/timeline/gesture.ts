import { audioGainToDb } from "@hyperframes/core/audio-gain";
import { gainFromDrag, laneFromLevel } from "./mix";
import type { BeatsOf } from "../../shared/timeline/beats";
import type { GainDrag } from "./mix";
import { isAudioKind } from "../../shared/timeline/schema";
import { z } from "zod";
import {
  TimelineError,
  applyAll,
  clipEnd,
  normalizeTimeline,
  slideRange,
  slipRange,
  trackLabel,
} from "../../shared/timeline/apply";
import { CommandSchema } from "../../shared/timeline/schema";
import { clipFades, shiftGain, volumePoints } from "../../shared/timeline/mix";
import {
  framesAfterOut,
  framesBeforeIn,
} from "../../shared/timeline/clipTiming";
import {
  limitSpeedPoint,
  speedLevel,
  speedPoints,
  speedProjection,
} from "../../shared/timeline/speed";
import { mediaFrames } from "../../shared/timeline/time";
import { formatTimecode } from "../../shared/timeline/timecode";
import { framesAfter, framesBefore } from "../../shared/timeline/transition";
import { newTrack, shownTracks } from "../../shared/timeline/tracks";
import {
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
} from "@hyperframes/parsers/media-duration";
import type { MediaDrag } from "./mediaDrag";
import { CLIP_EDGE_MIN_WIDTH, CLIP_GAP, CLIP_GAP_MIN_WIDTH } from "./math";
import { sourceUrl } from "../../shared/media";
import type {
  Clip,
  CommandInput,
  Timeline,
  Track,
} from "../../shared/timeline/schema";

/** Pixels the pointer travels before a press becomes a drag. */
export const DRAG_THRESHOLD = 3;
/** Pixels inside a clip's edge that grab the edge instead of the clip. */
const EDGE_PX = 6;
/** Pixels either side of a cut that grab both of its clips, with the Trim tool. */
const ROLL_PX = 4;
/** Pixels within which a dragged edge jumps to a clip edge, the playhead, a marker, or in/out. */
export const SNAP_PX = 8;
/** Pixels a snapped edge must pull away before it lets go, so an edge held near a target never flickers. */
const SNAP_RELEASE_PX = 12;
/** Speeds a held speed point jumps to within `SPEED_SNAP_PX` pixels, as a gain line finds 0 dB. */
const SNAP_SPEEDS = [0.25, 0.5, 1, 2, 4];
const SPEED_SNAP_PX = 3;

/** The timeline's share of the tool state: Draw and Comment leave it on the pointer. */
export type Tool = "pointer" | "trim" | "blade";

export interface Point {
  x: number;
  y: number;
}

/** What a press on the lanes will do if it becomes a drag, decided at the press. */
export type Intent =
  | { kind: "gain"; clipId: string; alone: boolean }
  | { kind: "fade"; clipId: string; edge: "fadeIn" | "fadeOut" }
  /** A volume point, by its index on the clip's volume lane. */
  | { kind: "point"; clipId: string; index: number }
  /** A speed point, by its index on the clip's ramp. */
  | { kind: "speed"; clipId: string; index: number }
  /** A clip's speed line: its constant speed, or the points either side of the press. */
  | { kind: "speedLine"; clipId: string }
  | { kind: "move"; clipId: string; alone: boolean }
  /** `alone` resizes only the pressed kind of the clip's link group; a ripple never goes alone. */
  | {
      kind: "trim";
      clipId: string;
      edge: "start" | "end";
      ripple: boolean;
      alone?: boolean;
    }
  /** `left` ends where `right` starts; the cut between them moves, alone for the pressed kind only. */
  | { kind: "roll"; left: string; right: string; alone?: boolean }
  /** The clip shows another part of its source in the same place. */
  | { kind: "slip"; clipId: string }
  /** The clip moves between its neighbours, which trim to follow. */
  | { kind: "slide"; clipId: string }
  | { kind: "blade"; clipId: string }
  | { kind: "marquee" };

/** What a press holds until it ends: where and when it began, and the furthest it has been on either axis. */
interface Press {
  intent: Intent;
  origin: Point;
  since: number;
  reach: number;
}

/** One pointer gesture: idle > armed > dragging > commit or cancel. */
export type Gesture =
  | { phase: "idle" }
  | ({ phase: "armed" } & Press)
  | ({
      phase: "dragging";
      point: Point;
      /**
       * A gain line shows its gain from the first vertical pixel, before the threshold settles
       * whether the press is a gain drag, a clip move or a click.
       */
      loose: boolean;
    } & Press);

/** `at` is the event's time in milliseconds. */
export type GestureEvent =
  | { type: "press"; intent: Intent; point: Point; at: number }
  | { type: "move"; point: Point }
  | { type: "release"; at: number }
  | { type: "cancel" };

/** A gain press released this soon, having stayed this close on both axes, is a click. */
const CLICK_MS = 250;
const CLICK_REACH = 1;

/**
 * How a gesture ended: `commit` after a drag, `click` when the press never travelled the
 * threshold or only wobbled on a gain line, `cancel` on Esc or a lost pointer. Null while it
 * goes on.
 */
export type Outcome = "commit" | "click" | "cancel" | null;

export const idle: Gesture = { phase: "idle" };

/** The gesture state machine. A second press while one is under way is ignored. */
export function step(
  gesture: Gesture,
  event: GestureEvent,
): { gesture: Gesture; outcome: Outcome } {
  if (gesture.phase === "idle")
    return event.type === "press"
      ? {
          gesture: {
            phase: "armed",
            intent: event.intent,
            origin: event.point,
            since: event.at,
            reach: 0,
          },
          outcome: null,
        }
      : { gesture, outcome: null };
  switch (event.type) {
    case "press":
      return { gesture, outcome: null };
    case "move": {
      const { point } = event;
      // Once the threshold has been passed, coming back inside it changes nothing.
      if (gesture.phase === "dragging" && !gesture.loose)
        return { gesture: { ...gesture, point }, outcome: null };
      const { intent, origin, since } = gesture;
      const across = Math.abs(point.x - origin.x);
      const down = Math.abs(point.y - origin.y);
      const held = {
        intent,
        origin,
        since,
        reach: Math.max(gesture.reach, across, down),
      };
      // At the threshold a gain press that went sideways becomes a move of its clip.
      if (Math.hypot(across, down) >= DRAG_THRESHOLD)
        return {
          gesture: {
            ...held,
            phase: "dragging",
            intent:
              (intent.kind === "gain" || intent.kind === "speedLine") &&
              across > down
                ? {
                    kind: "move",
                    clipId: intent.clipId,
                    alone: "alone" in intent && intent.alone,
                  }
                : intent,
            point,
            loose: false,
          },
          outcome: null,
        };
      const loose =
        gesture.phase === "dragging" ||
        ((intent.kind === "gain" || intent.kind === "speedLine") &&
          down >= 1 &&
          down > across);
      return {
        gesture: loose
          ? { ...held, phase: "dragging", point, loose }
          : { ...held, phase: "armed" },
        outcome: null,
      };
    }
    case "release": {
      if (gesture.phase === "armed") return { gesture: idle, outcome: "click" };
      // A wobble during a click is not a mix change, and neither is a line left where it was.
      const click =
        gesture.loose &&
        ((event.at - gesture.since <= CLICK_MS &&
          gesture.reach <= CLICK_REACH) ||
          gesture.point.y === gesture.origin.y);
      return { gesture: idle, outcome: click ? "click" : "commit" };
    }
    case "cancel":
      return { gesture: idle, outcome: "cancel" };
  }
}

/** A clip under the pointer: `x` pixels from its left edge, in a box `width` pixels wide. */
export interface Hit {
  clip: Clip;
  x: number;
  width: number;
  /** The press is on the clip's name strip, along its top. */
  strip?: boolean;
  mix?: "gain" | "fadeIn" | "fadeOut" | { point: number };
  /** The press is on a speed line, or on one of its points. */
  speed?: "line" | { point: number };
}

/** The width of a clip that stays the clip's to press, however much of it transitions cover. */
const CLIP_PRESS_PX = 12;

/**
 * Whether a press on the transition into `incoming` is on the clip under it instead: the clip is too
 * narrow to share, or its transitions leave it no room of its own.
 */
export function pressesClip({ clip, x, width }: Hit, incoming: string) {
  const { transitionIn, transitionOut } = clip;
  const px = width / clip.duration;
  const leading = transitionIn ? framesAfter(transitionIn) * px : 0;
  const trailing = transitionOut ? framesBefore(transitionOut) * px : 0;
  const [from, other] =
    clip.id === incoming ? [x, trailing] : [width - x, leading];
  const room = width - CLIP_PRESS_PX;
  return from >= Math.max(room / 2, room - other);
}

/**
 * What a press means. The pointer moves a clip by its body and
 * resizes it by an edge. The Trim tool ripples an edge and rolls a cut between two clips; on a
 * body it slips the clip's source, and on the name strip it slides the clip between its
 * neighbours. A clip with no source to slip only selects there. The blade cuts the clip it is on.
 * A press on an empty lane draws a marquee. Null when the press starts nothing, as on a locked
 * track.
 */
export function intentAt(
  tool: Tool,
  timeline: Timeline,
  hit: Hit | null,
  alone = false,
): Intent | null {
  if (!hit) return tool === "blade" ? null : { kind: "marquee" };
  const { clip, x, width } = hit;
  if (timeline.tracks.find((track) => track.index === clip.track)?.locked)
    return null;
  if (tool === "blade") return { kind: "blade", clipId: clip.id };
  // A point on the clip's first or last frame sits on its edge, where it is still the point.
  if (tool === "pointer" && typeof hit.mix === "object" && clip.hasAudio)
    return { kind: "point", clipId: clip.id, index: hit.mix.point };
  if (tool === "pointer" && typeof hit.speed === "object")
    return { kind: "speed", clipId: clip.id, index: hit.speed.point };
  const reach = Math.min(EDGE_PX, width / 3);
  const edge = x < reach ? "start" : x >= width - reach ? "end" : null;
  if (tool === "pointer" && edge && width >= CLIP_EDGE_MIN_WIDTH)
    return {
      kind: "trim",
      clipId: clip.id,
      edge,
      ripple: false,
      ...(alone && { alone }),
    };
  if (tool === "pointer" && hit.speed === "line")
    return { kind: "speedLine", clipId: clip.id };
  if (tool === "pointer" && typeof hit.mix === "string" && clip.hasAudio)
    return hit.mix === "gain"
      ? { kind: "gain", clipId: clip.id, alone }
      : { kind: "fade", clipId: clip.id, edge: hit.mix };
  if (tool === "pointer") return { kind: "move", clipId: clip.id, alone };
  if (!edge)
    return hit.strip
      ? { kind: "slide", clipId: clip.id }
      : clip.mediaStart === null
        ? null
        : { kind: "slip", clipId: clip.id };
  const cut = edge === "start" ? clip.start : clipEnd(clip);
  const neighbour = timeline.clips.find(
    (other) =>
      other.track === clip.track &&
      (edge === "start" ? clipEnd(other) : other.start) === cut &&
      other.id !== clip.id,
  );
  // The box ends short of its cut by the ground between two clips.
  const gap = width >= CLIP_GAP_MIN_WIDTH - CLIP_GAP ? CLIP_GAP : 0;
  if (neighbour && (edge === "start" ? x : width + gap - x) <= ROLL_PX)
    return {
      kind: "roll",
      ...(edge === "start"
        ? { left: neighbour.id, right: clip.id }
        : { left: clip.id, right: neighbour.id }),
      ...(alone && { alone }),
    };
  return { kind: "trim", clipId: clip.id, edge, ripple: true };
}

/** Values of `.tl-lanes[data-cursor]` that match a drag or hover intent. */
export type LaneCursor =
  | "trim-start"
  | "trim-end"
  | "ripple-start"
  | "ripple-end"
  | "roll"
  | "slip"
  | "slide"
  | "blade"
  | "gain"
  | "fade"
  | "point"
  | "speed"
  | "speedLine"
  | "move";

/** Cursor token for an intent, or undefined when the pointer keeps the default cursor. */
export function cursorForIntent(intent: Intent | null): LaneCursor | undefined {
  if (!intent || intent.kind === "marquee") return undefined;
  if (intent.kind === "trim")
    return `${intent.ripple ? "ripple" : "trim"}-${intent.edge}`;
  return intent.kind;
}

/** A frame a dragged edge snaps to, and the name the trim readout gives it. */
export interface SnapTarget {
  frame: number;
  name: string;
  /** A beat in a clip's music, which gives way to every other target in reach. */
  beat?: true;
}

const defaultSnapTargetsCache = new WeakMap<
  Timeline,
  {
    playhead: number;
    beats: BeatsOf | null;
    targets: readonly SnapTarget[];
  }
>();

function computeSnapTargets(
  timeline: Timeline,
  playhead: number,
  beats: BeatsOf | null,
  moving?: ReadonlySet<string>,
  until = Infinity,
  movingEdges?: ReadonlyMap<string, "start" | "end">,
  trackUntil?: ReadonlyMap<number, number>,
): SnapTarget[] {
  const { range } = timeline;
  const named = new Map<number, string>();
  const add = (frame: number, name: string) => {
    if (!named.has(frame)) named.set(frame, name);
  };
  add(playhead, "Playhead");
  if (range.in !== null) add(range.in, "In");
  if (range.out !== null) add(range.out, "Out");
  if (timeline.markers.length) {
    const markers =
      timeline.markers.length > 1
        ? [...timeline.markers].sort((a, b) => a.frame - b.frame)
        : timeline.markers;
    for (let index = 0; index < markers.length; index++) {
      const marker = markers[index]!;
      add(marker.frame, marker.name || `Marker ${index + 1}`);
    }
  }
  const hasMoving = (moving?.size ?? 0) > 0;
  const hasMovingEdges = (movingEdges?.size ?? 0) > 0;
  const hasTrackUntil = (trackUntil?.size ?? 0) > 0;
  for (const clip of timeline.clips) {
    if (hasMoving && moving!.has(clip.id)) continue;
    const cutoff = hasTrackUntil
      ? (trackUntil!.get(clip.track) ?? until)
      : until;
    const skip = hasMovingEdges ? movingEdges!.get(clip.id) : undefined;
    // Follower clips starting at or after the ripple point move with the ripple;
    // preceding clip ends at the ripple point and fixed linked starts stay put.
    const fixedStart = skip === "end" && clip.start === cutoff;
    if (skip !== "start" && (clip.start < cutoff || fixedStart))
      add(clip.start, "Cut");
    if (skip !== "end" && clipEnd(clip) <= cutoff) add(clipEnd(clip), "Cut");
  }
  const targets: SnapTarget[] = [];
  for (const [frame, name] of named) targets.push({ frame, name });
  if (beats)
    for (const clip of timeline.clips) {
      if (moving?.has(clip.id)) continue;
      const cutoff = trackUntil?.get(clip.track) ?? until;
      for (const { frame } of beats(clip)) {
        if (frame >= cutoff) break;
        if (named.has(frame)) continue;
        named.set(frame, "Beat");
        targets.push({ frame, name: "Beat", beat: true });
      }
    }
  return targets.sort((a, b) => a.frame - b.frame);
}

function defaultSnapTargets(
  timeline: Timeline,
  playhead: number,
  beats: BeatsOf | null,
): readonly SnapTarget[] {
  const cached = defaultSnapTargetsCache.get(timeline);
  if (cached && cached.playhead === playhead && cached.beats === beats)
    return cached.targets;
  const targets = computeSnapTargets(timeline, playhead, beats);
  defaultSnapTargetsCache.set(timeline, { playhead, beats, targets });
  return targets;
}

/**
 * Frames a dragged edge snaps to, sorted, one name each: the playhead, in and out, markers, the
 * edges of clips that stay put, and their beats, in that order when they share a frame. `moving` clips are
 * left out, and with `until`, so is every edge after that frame, which a ripple is about to move.
 */
export function snapTargets(
  timeline: Timeline,
  playhead: number,
  moving?: ReadonlySet<string>,
  until = Infinity,
  movingEdges?: ReadonlyMap<string, "start" | "end">,
  trackUntil?: ReadonlyMap<number, number>,
  beats: BeatsOf | null = null,
): SnapTarget[] {
  if (
    (!moving || moving.size === 0) &&
    until === Infinity &&
    (!movingEdges || movingEdges.size === 0) &&
    (!trackUntil || trackUntil.size === 0)
  )
    return defaultSnapTargets(timeline, playhead, beats).slice();
  return computeSnapTargets(
    timeline,
    playhead,
    beats,
    moving,
    until,
    movingEdges,
    trackUntil,
  );
}

/**
 * The smallest shift that puts one of `edges` on a target no more than `reach` frames away,
 * and the target it lands on. `targets` are sorted. Null when nothing is in reach. A beat is
 * chosen only when nothing else is, so music never pulls a clip off the cut beside it.
 *
 * `held` is the frame the drag snapped to last time. It keeps the edge until every edge is more
 * than `SNAP_RELEASE_PX` away, half again `reach`, so a hand held at the edge of reach does not
 * make the edge flicker on and off a target.
 */
export function snap(
  edges: readonly number[],
  targets: readonly SnapTarget[],
  reach: number,
  held: number | null = null,
): { by: number; at: SnapTarget } | null {
  if (reach <= 0) return null;
  let best: { by: number; at: SnapTarget } | null = null;
  let holding = false;
  const consider = (at: SnapTarget, edge: number, within: number) => {
    const by = at.frame - edge;
    if (Math.abs(by) > within + 1e-9) return false;
    if (
      !best ||
      (best.at.beat && !at.beat) ||
      (best.at.beat === at.beat && !holding && Math.abs(by) < Math.abs(best.by))
    )
      best = { by, at };
    return true;
  };
  const index = (frame: number) => {
    let low = 0;
    let high = targets.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (targets[middle]!.frame < frame) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  if (held !== null) {
    const target = targets[index(held)];
    if (target?.frame === held)
      for (const edge of edges)
        consider(target, edge, (reach * SNAP_RELEASE_PX) / SNAP_PX);
    if (best && !target?.beat) return best;
    holding = best !== null;
  }
  for (const edge of edges) {
    const low = index(edge);
    // Past the beats on each side, to the nearest other target.
    for (const step of [-1, 1])
      for (
        let at = step < 0 ? low - 1 : low;
        targets[at] && consider(targets[at]!, edge, reach) && targets[at]!.beat;
        at += step
      );
  }
  return best;
}

/** What a drag would do if it were released now. */
export interface Preview {
  /** The undo step's name. */
  label: string;
  /** The edit, empty when the drag is back where it started. */
  commands: CommandInput[];
  /** The timeline to draw while dragging. For a refused move, the clips where they are held. */
  shown: Timeline;
  /** False when the engine refuses the commands; releasing then changes nothing. */
  valid: boolean;
  /** What the drag snapped to, for the snap line and the readout. */
  snap: SnapTarget | null;
  /**
   * Why a trim or roll stopped short of the pointer, as the readout names it: the end of the
   * clip's media, or the clip it would run into. For a refused move or drop, why it is refused.
   */
  limit?: string;
  /** Frames the dragged edge or clips travelled, for the readout. */
  delta: number;
  /** The frame a razor cuts at or a dropped clip starts on. */
  at?: number;
  /** What a held speed point reads: its speed and frame, or the limit that stopped it. */
  readout?: string;
  /**
   * Clips in `shown` that the edit cuts off others, as when a ripple passes through a music
   * bed, each by the id of the clip it was cut from.
   */
  pieces?: ReadonlyMap<string, string>;
}

const CommandsSchema = z.array(CommandSchema);

type CommandResult =
  | { ok: true; timeline: Timeline; pieces: Map<string, string> }
  | { ok: false; error: TimelineError };

/** Evaluates `commands` once, returning either the preview timeline and pieces or the refusal. */
function tryPreviewCommands(
  timeline: Timeline,
  commands: CommandInput[],
): CommandResult {
  const pieces = new Map<string, string>();
  try {
    return {
      ok: true,
      timeline: applyAll(timeline, CommandsSchema.parse(commands), {
        onCreate: (id, origin) => {
          if ("copyOf" in origin) pieces.set(id, origin.copyOf);
        },
      }),
      pieces,
    };
  } catch (error) {
    if (error instanceof TimelineError) return { ok: false, error };
    throw error;
  }
}

/** The timeline the commands make and the pieces they cut, or null when the engine refuses. */
export function previewCommands(timeline: Timeline, commands: CommandInput[]) {
  const result = tryPreviewCommands(timeline, commands);
  return result.ok
    ? { timeline: result.timeline, pieces: result.pieces }
    : null;
}

/**
 * What stopped an edge, from the engine's refusal of the frame past where it stopped. Growing,
 * an edge meets the end of its media or the clip next to it on `track`; shrinking, it meets only
 * its own other edge, which needs no name.
 */
function limitOf(
  timeline: Timeline,
  error: TimelineError | null,
  {
    track,
    growing,
    edge,
  }: { track: number; growing: boolean; edge: "start" | "end" },
) {
  if (!error) return undefined;
  if (error.code === "overlap")
    return `Clip on ${trackLabel(timeline, error.track ?? track)}`;
  if (error.code === "locked" || error.reason === "locked")
    return `Track ${trackLabel(timeline, error.track ?? track)} locked`;
  if (
    error.code === "out_of_bounds" &&
    error.reason !== "min_duration" &&
    growing
  )
    return edge === "start" ? "Start of media" : "End of media";
  return undefined;
}

/**
 * Why the engine refuses a move or drop onto `track`, as the readout names it: picture or sound
 * on the other kind of track, a locked track, or else the engine's own sentence. `tracks` holds
 * the ones the edit adds, so their lanes are named as they are shown.
 */
function refusalOf(
  tracks: readonly Track[],
  error: TimelineError | null,
  track: number,
) {
  if (!error) return undefined;
  const shown = { tracks: shownTracks(tracks) };
  if (error.code === "track_kind") {
    const audio =
      shown.tracks.find((item) => item.index === track)?.kind === "audio";
    return `${audio ? "Picture" : "Sound"} can't go on ${trackLabel(shown, track)}`;
  }
  if (error.code === "locked" || error.reason === "locked")
    return `${trackLabel(shown, error.track ?? track)} is locked`;
  return error.message;
}

interface BoundedResult {
  to: number;
  limit: string | undefined;
  outcome: CommandResult | undefined;
}

interface BoundedState {
  posWall?: BoundedResult;
  negWall?: BoundedResult;
  last?: { frame: number; result: BoundedResult };
}

function resolveBounded(
  state: BoundedState,
  from: number,
  wanted: number,
  evalAt: (frame: number) => CommandResult,
  ripple: boolean,
  describeLimit: (
    bound: number,
    refused: TimelineError,
    positive: boolean,
  ) => string | undefined,
): BoundedResult {
  if (wanted === from)
    return { to: from, outcome: undefined, limit: undefined };
  if (state.last?.frame === wanted) return state.last.result;

  const positive = wanted > from;
  const wall = positive ? state.posWall : state.negWall;
  if (wall) {
    if (positive ? wanted > wall.to : wanted < wall.to) return wall;
    if (wanted === wall.to) return { ...wall, limit: undefined };
  }

  const allowsRefusal = (error: TimelineError) =>
    ripple && error.reason === "removes_clips";
  const wantedResult = evalAt(wanted);
  if (wantedResult.ok || allowsRefusal(wantedResult.error)) {
    const result = { to: wanted, outcome: wantedResult, limit: undefined };
    state.last = { frame: wanted, result };
    return result;
  }

  let near = from;
  let nearOutcome: CommandResult | undefined;
  let far = wanted;
  let farError: TimelineError = wantedResult.error;
  while (Math.abs(far - near) > 1) {
    const middle = Math.trunc((near + far) / 2);
    const midResult = evalAt(middle);
    if (midResult.ok || allowsRefusal(midResult.error)) {
      near = middle;
      nearOutcome = midResult;
    } else {
      far = middle;
      farError = midResult.error;
    }
  }

  const result = {
    to: near,
    limit: describeLimit(near, farError, positive),
    outcome: nearOutcome,
  };
  if (ripple) state.last = { frame: wanted, result };
  else if (positive) state.posWall = result;
  else state.negWall = result;
  return result;
}

const emptyTracks: readonly Track[] = [];

function sameTrackSpecs(
  a: readonly Track[] | undefined,
  b: readonly Track[] | undefined,
): boolean {
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) {
    const ta = a![i]!;
    const tb = b![i]!;
    if (
      ta.index !== tb.index ||
      ta.kind !== tb.kind ||
      ta.name !== tb.name ||
      ta.locked !== tb.locked
    )
      return false;
  }
  return true;
}

interface MoveMemo {
  by: number;
  trackBy: number;
  create: readonly Track[];
  shown: Timeline;
  valid: boolean;
  limit: string | undefined;
  pieces: Map<string, string> | undefined;
}

interface DragCache {
  clip?: Clip;
  trim?: {
    clip: Clip;
    from: number;
    members: readonly Clip[];
    min: number;
    max: number;
    bounded: BoundedState;
  };
  roll?: {
    left: Clip;
    right?: Clip;
    from: number;
    cuts: readonly { from: string; to: string }[];
    bounded: BoundedState;
  };
  move?: {
    grabbed: Clip;
    floor: number;
    carriedIds: ReadonlySet<string>;
    namedIds: readonly string[];
    sameKindNamedIds: readonly string[];
    sameKindNamedIdSet: ReadonlySet<string>;
    last?: MoveMemo;
  };
  lastSimple?: { key: string; outcome: CommandResult };
  lastSpeedPoint?: {
    frame: number;
    speed: number;
    commands: CommandInput[];
    outcome: CommandResult | undefined;
    delta: number;
    readout: string;
    limited: boolean;
  };
}

const dragCaches = new WeakMap<Drag, DragCache>();

function getDragCache(drag: Drag): DragCache {
  let cache = dragCaches.get(drag);
  if (!cache) {
    cache = {};
    dragCaches.set(drag, cache);
  }
  return cache;
}

const isAudio = (clip: Pick<Clip, "kind">) => isAudioKind(clip.kind);

/**
 * The clip and its partners of the same kind with `edge` on the same frame: what an unlinked
 * resize or roll moves, so a take's angles of that kind stay together.
 */
function sameKindAt(timeline: Timeline, clip: Clip, edge: "start" | "end") {
  const at = (item: Clip) => (edge === "start" ? item.start : clipEnd(item));
  return timeline.clips.filter(
    (item) =>
      item.id === clip.id ||
      (clip.link !== null &&
        item.link === clip.link &&
        isAudio(item) === isAudio(clip) &&
        at(item) === at(clip)),
  );
}

/** A split edit moves only paired cuts in the pressed lanes. An unrelated clip
 * can start where a microphone ends, even when that microphone is linked. */
function splitRoll(
  timeline: Timeline,
  intent: Extract<Intent, { kind: "roll" }>,
) {
  const left = timeline.clips.find((clip) => clip.id === intent.left);
  const right = timeline.clips.find((clip) => clip.id === intent.right);
  if (!left || !right) return;
  const incoming = new Map(
    sameKindAt(timeline, right, "start").map((clip) => [clip.track, clip.id]),
  );
  const cuts = sameKindAt(timeline, left, "end").flatMap((clip) => {
    const to = incoming.get(clip.track);
    return to ? [{ from: clip.id, to }] : [];
  });
  const opposite = (member: Clip) =>
    member.link === null
      ? undefined
      : timeline.clips.find(
          (clip) =>
            clip.link === member.link && isAudio(clip) !== isAudio(member),
        );
  const previous = opposite(left);
  const reference = previous ? clipEnd(previous) : opposite(right)?.start;
  return { cuts, reference };
}

/** A drag under way: the timeline it started from and what it carries, fixed at the press. */
export interface Drag {
  intent: Exclude<Intent, { kind: "marquee" }>;
  timeline: Timeline;
  /** The frame under the pointer at the press. */
  origin: number;
  /**
   * Clips a move carries: the selection, with linked partners unless Alt was held. A slide
   * carries the clip and its partners.
   */
  carried: readonly Clip[];
  /** The selected clips, which a move names and a gain or fade drag sets together. */
  named: readonly Clip[];
  splitRoll?: ReturnType<typeof splitRoll>;
  /** How far a slip or slide can go each way, in frames. */
  range?: { min: number; max: number };
  targets: readonly SnapTarget[];
}

/**
 * The other selected clips a gain or fade drag on `held` also sets. One clip and its linked
 * partners are one selection, and there the drag is the held clip's alone.
 */
function selectedSound({ named, timeline }: Drag, held: Clip) {
  if (named.every((clip) => clip.link !== null && clip.link === held.link))
    return [];
  const locked = new Set(
    timeline.tracks.flatMap((track) => (track.locked ? [track.index] : [])),
  );
  return named.filter(
    (clip) => clip.id !== held.id && clip.hasAudio && !locked.has(clip.track),
  );
}

/** Starts a drag from a press at frame `origin` with `selection` as it stands after the press. */
export function beginDrag(
  timeline: Timeline,
  intent: Drag["intent"],
  selection: ReadonlySet<string>,
  origin: number,
  playhead: number,
  beats: BeatsOf | null = null,
): Drag {
  const named = selection.size
    ? timeline.clips.filter((clip) => selection.has(clip.id))
    : [];
  const links = new Set(named.flatMap((clip) => clip.link ?? []));
  const edited =
    (intent.kind === "slide" || intent.kind === "slip") &&
    timeline.clips.find((clip) => clip.id === intent.clipId);
  const slid = intent.kind === "slide" && edited;
  const carried = slid
    ? timeline.clips.filter(
        (clip) =>
          clip.id === slid.id ||
          (slid.link !== null && clip.link === slid.link),
      )
    : intent.kind !== "move"
      ? []
      : intent.alone
        ? named
        : timeline.clips.filter(
            (clip) =>
              selection.has(clip.id) || (clip.link && links.has(clip.link)),
          );
  // A ripple moves everything after its edit point, so nothing there is a place to snap to.
  // A trim or roll excludes only the moving edges of its clips and linked partners, keeping
  // stationary outer edges (such as an offset linked partner's start or end) eligible.
  let until: number | undefined;
  let trackUntil: Map<number, number> | undefined;
  const moving = new Set(carried.map((clip) => clip.id));
  const movingEdges = new Map<string, "start" | "end">();
  const split =
    intent.kind === "roll" && intent.alone
      ? splitRoll(timeline, intent)
      : undefined;
  const mark = (id: string, edge: "start" | "end") => {
    const prev = movingEdges.get(id);
    if (prev && prev !== edge) moving.add(id);
    else movingEdges.set(id, edge);
  };
  const excludeEdge = (id: string, edge: "start" | "end") => {
    const clip = timeline.clips.find((item) => item.id === id);
    if (!clip) return;
    if (intent.kind === "trim" && intent.alone) {
      for (const member of sameKindAt(timeline, clip, edge))
        mark(member.id, edge);
      return;
    }
    mark(clip.id, edge);
    if (clip.link !== null)
      for (const partner of timeline.clips)
        if (partner.link === clip.link) mark(partner.id, edge);
  };
  if (intent.kind === "trim") {
    const clip = timeline.clips.find((item) => item.id === intent.clipId);
    if (clip && intent.ripple) {
      const point = (item: Clip) =>
        intent.edge === "start" ? item.start : clipEnd(item);
      const ownCutoff = point(clip);
      // Only tracks that participate in the ripple (the edited clip's linked tracks plus
      // unlocked sync-locked followers) move; locked or sync-lock-off tracks stay put.
      trackUntil = new Map<number, number>();
      for (const track of timeline.tracks)
        if (!track.locked && track.syncLock)
          trackUntil.set(track.index, ownCutoff);
      trackUntil.set(clip.track, ownCutoff);
      if (clip.link !== null)
        for (const partner of timeline.clips)
          if (partner.link === clip.link)
            trackUntil.set(partner.track, point(partner));
      if (intent.edge === "start") {
        // Ripple-start keeps clip starts fixed and moves each linked member's end.
        // Exclude those moving ends, plus the dragged clip's own start, while leaving
        // any offset linked partner's stationary start eligible at its own track's ripple point.
        excludeEdge(intent.clipId, "end");
        moving.add(intent.clipId);
      } else {
        excludeEdge(intent.clipId, "end");
      }
    } else {
      excludeEdge(intent.clipId, intent.edge);
    }
  } else if (split) {
    for (const { from, to } of split.cuts) {
      mark(from, "end");
      mark(to, "start");
    }
  } else if (intent.kind === "roll") {
    excludeEdge(intent.left, "end");
    excludeEdge(intent.right, "start");
  }
  return {
    intent,
    timeline,
    origin,
    carried,
    named,
    splitRoll: split,
    // Found once, by trying the edit, so each pointer move only clamps.
    ...(edited && {
      range:
        intent.kind === "slip"
          ? (slipRange(timeline, edited) ?? undefined)
          : slideRange(timeline, [edited]),
    }),
    targets:
      moving.size === 0 &&
      until === undefined &&
      movingEdges.size === 0 &&
      !trackUntil
        ? defaultSnapTargets(timeline, playhead, beats)
        : computeSnapTargets(
            timeline,
            playhead,
            beats,
            moving,
            until,
            movingEdges,
            trackUntil,
          ),
  };
}

export interface DragInput {
  /** Tracks created with this move, in the same undo step. */
  create?: readonly Track[];
  /** How far the pointer has taken a gain line. */
  gain?: GainDrag;
  /** Where a held volume point is, in percent down its clip's body, and the body's height. */
  level?: { at: number; body: number };
  /**
   * How far up a held speed point or line has travelled, in percent of its clip's body, with
   * Shift's steps already ten times finer, the body's height in pixels, and whether Shift is
   * held now, which leaves the speed off the snap list as Shift leaves a gain line off 0 dB.
   */
  speed?: { travel: number; body: number; fine: boolean };
  /** The frame under the pointer. */
  frame: number;
  /** The track of the row under the pointer, or null between rows. */
  track: number | null;
  /** Frames within which edges snap; 0 with snapping off. */
  reach: number;
  /** The frame the last preview snapped to, which the edge keeps until it pulls clear. */
  snapped?: number | null;
}

/** The edit a drag makes with the pointer where `input` says, and the timeline to draw for it. */
export function dragPreview(drag: Drag, input: DragInput): Preview {
  const { intent, timeline, targets } = drag;
  const cache = getDragCache(drag);
  const travel = input.frame - drag.origin;
  const find = (id: string) => {
    const clip = timeline.clips.find((item) => item.id === id);
    if (!clip) throw new Error(`The dragged clip ${id} is gone.`);
    return clip;
  };
  const findPrimary = (id: string) => {
    if (cache.clip && cache.clip.id === id) return cache.clip;
    const clip = find(id);
    cache.clip = clip;
    return clip;
  };
  const still = (label: string, snap: SnapTarget | null = null): Preview => ({
    label,
    commands: [],
    shown: timeline,
    valid: true,
    snap,
    delta: 0,
  });
  const previewFromOutcome = (
    label: string,
    commands: CommandInput[],
    outcome: CommandResult | undefined,
    delta: number,
    snapped: SnapTarget | null,
  ): Preview => {
    if (!commands.length) return still(label, snapped);
    const ok = outcome?.ok ? outcome : null;
    return {
      label,
      commands,
      shown: ok?.timeline ?? timeline,
      valid: ok !== null,
      snap: snapped,
      delta,
      pieces: ok?.pieces,
    };
  };

  const cachedEdit = (
    key: string,
    label: string,
    commands: CommandInput[],
    delta: number,
    snapped: SnapTarget | null,
  ): Preview => {
    if (!commands.length) return still(label, snapped);
    let outcome =
      cache.lastSimple && cache.lastSimple.key === key
        ? cache.lastSimple.outcome
        : undefined;
    if (!outcome) {
      outcome = tryPreviewCommands(timeline, commands);
      cache.lastSimple = { key, outcome };
    }
    return previewFromOutcome(label, commands, outcome, delta, snapped);
  };

  switch (intent.kind) {
    case "gain": {
      const clip = findPrimary(intent.clipId);
      const from = clip.volume ?? 1;
      const volume = input.gain ? gainFromDrag(input.gain) : from;
      return cachedEdit(
        `gain:${volume}`,
        "Clip gain",
        volume === from
          ? []
          : [
              { type: "setClip", clipId: clip.id, volume },
              ...(from > 0
                ? selectedSound(drag, clip).map((other): CommandInput => ({
                    type: "setClip",
                    clipId: other.id,
                    volume: shiftGain(other.volume, volume / from),
                  }))
                : []),
            ],
        volume > 0 ? audioGainToDb(volume) : -60,
        null,
      );
    }
    case "point": {
      const clip = findPrimary(intent.clipId);
      const points = volumePoints(clip.automation, timeline.fps) ?? [];
      const point = points[intent.index];
      if (!point || !input.level) return still("Move volume point");
      // A point stays between its neighbours, a frame from each, and on the clip.
      const before = points[intent.index - 1];
      const after = points[intent.index + 1];
      const low = before ? Math.floor(before.frame) + 1 : 0;
      const high = after ? Math.ceil(after.frame) - 1 : clip.duration;
      const frame =
        travel === 0 || low > high
          ? point.frame
          : Math.max(low, Math.min(high, Math.round(point.frame + travel)));
      const gain = laneFromLevel(
        clip,
        timeline.fps,
        frame,
        input.level.at,
        input.level.body,
      );
      if (frame === point.frame && gain === point.gain)
        return still("Move volume point", null);
      const moved = points.map((each, index) =>
        index === intent.index ? { ...each, frame, gain } : each,
      );
      return cachedEdit(
        `point:${frame}:${gain}`,
        "Move volume point",
        [{ type: "setClip", clipId: clip.id, automation: { volume: moved } }],
        frame - point.frame,
        null,
      );
    }
    case "speed":
    case "speedLine": {
      const clip = findPrimary(intent.clipId);
      const { fps } = timeline;
      const points = speedPoints(clip, fps);
      const held = input.speed;
      // Two decades of speed fill the body.
      const factor = held ? 10 ** ((held.travel / 100) * 2) : 1;
      const snapSpeed = (speed: number) => {
        const free = Math.min(
          MAX_PLAYBACK_RATE,
          Math.max(MIN_PLAYBACK_RATE, speed),
        );
        if (!input.reach || !held || held.fine) return free;
        const near = SNAP_SPEEDS.find(
          (target) =>
            Math.abs(speedLevel(target) - speedLevel(free)) * held.body <=
            SPEED_SNAP_PX,
        );
        return near ?? Math.round(free * 1e4) / 1e4;
      };
      const read = (speed: number, frame: number) =>
        `${Math.round(speed * 100)}% at ${formatTimecode(clip.start + Math.round(frame), fps)}`;
      if (!points) {
        const speed = snapSpeed(clip.playbackRate * factor);
        return {
          ...cachedEdit(
            `speed:${speed}`,
            "Change speed",
            speed === clip.playbackRate
              ? []
              : [{ type: "setSpeed", clipId: clip.id, speed }],
            0,
            null,
          ),
          readout: `${Math.round(speed * 100)}%`,
        };
      }
      const inputs = points.map(({ frame, speed, ease }) =>
        ease === "custom" ? { frame, speed } : { frame, speed, ease },
      );
      if (intent.kind === "speedLine") {
        // The segment under the press moves as one, or the end point beyond the last.
        const local = drag.origin - clip.start;
        const after = points.findIndex((point) => point.frame > local);
        const moved =
          after < 0
            ? [points.length - 1]
            : after === 0
              ? [0]
              : [after - 1, after];
        const next = inputs.map((point, index) =>
          moved.includes(index)
            ? {
                ...point,
                speed:
                  Math.round(
                    Math.min(
                      MAX_PLAYBACK_RATE,
                      Math.max(MIN_PLAYBACK_RATE, point.speed * factor),
                    ) * 1e4,
                  ) / 1e4,
              }
            : point,
        );
        const first = next[moved[0]!]!;
        return {
          ...cachedEdit(
            `speedLine:${factor}`,
            "Move speed line",
            factor === 1
              ? []
              : [{ type: "setSpeed", clipId: clip.id, points: next }],
            0,
            null,
          ),
          readout: read(first.speed, first.frame),
        };
      }
      const point = points[intent.index];
      if (!point) return still("Move speed point");
      // A point stays between its neighbours, a frame from each.
      const before = points[intent.index - 1];
      const after = points[intent.index + 1];
      const low = before
        ? Math.floor(before.frame) + 1
        : Math.min(0, point.frame);
      const high = after
        ? Math.ceil(after.frame) - 1
        : Math.max(clip.duration, point.frame);
      const exact = point.frame + travel;
      const snapped =
        travel === 0 ? null : snap([clip.start + exact], targets, input.reach);
      const target = Math.round(exact + (snapped?.by ?? 0));
      const frame =
        travel === 0 || low > high
          ? point.frame
          : Math.max(low, Math.min(high, target));
      const speed =
        factor === 1 ? point.speed : snapSpeed(point.speed * factor);
      const snapAt = snapped && frame === target ? snapped.at : null;
      const cached = cache.lastSpeedPoint;
      if (cached && cached.frame === frame && cached.speed === speed) {
        return {
          ...previewFromOutcome(
            "Move speed point",
            cached.commands.slice(),
            cached.outcome,
            cached.delta,
            cached.limited ? null : snapAt,
          ),
          readout: cached.readout,
        };
      }
      const pointsAt = inputs.map((each, index) =>
        index === intent.index ? { ...each, frame, speed } : each,
      );
      const evaluate = (next: typeof pointsAt) => {
        const chosen = next[intent.index]!;
        const commands: CommandInput[] =
          chosen.frame === point.frame && chosen.speed === point.speed
            ? []
            : [{ type: "setSpeed", clipId: clip.id, points: next }];
        const outcome = commands.length
          ? tryPreviewCommands(timeline, commands)
          : undefined;
        return {
          commands,
          outcome,
          delta: chosen.frame - point.frame,
          valid: !commands.length || Boolean(outcome?.ok),
        };
      };
      const attempt = evaluate(pointsAt);
      if (!attempt.valid) {
        const limited = limitSpeedPoint(
          speedProjection(clip, timeline.clips, fps),
          pointsAt,
          intent.index,
          point,
          fps,
        );
        if (limited) {
          const clamped = evaluate(limited.points);
          cache.lastSpeedPoint = {
            frame,
            speed,
            commands: clamped.commands,
            outcome: clamped.outcome,
            delta: clamped.delta,
            readout: limited.hint,
            limited: true,
          };
          return {
            ...previewFromOutcome(
              "Move speed point",
              clamped.commands.slice(),
              clamped.outcome,
              clamped.delta,
              null,
            ),
            readout: limited.hint,
          };
        }
      }
      const readout = read(speed, frame);
      cache.lastSpeedPoint = {
        frame,
        speed,
        commands: attempt.commands,
        outcome: attempt.outcome,
        delta: attempt.delta,
        readout,
        limited: false,
      };
      return {
        ...previewFromOutcome(
          "Move speed point",
          attempt.commands.slice(),
          attempt.outcome,
          attempt.delta,
          snapAt,
        ),
        readout,
      };
    }
    case "fade": {
      const clip = findPrimary(intent.clipId);
      const effective = clipFades(clip);
      const other = intent.edge === "fadeIn" ? "fadeOut" : "fadeIn";
      const kept = Math.round(effective[other]);
      const start = Math.round(effective[intent.edge]);
      // The handles meet but never cross, so the runtime never rescales them mid-drag.
      const length = Math.max(
        0,
        Math.min(
          clip.duration - kept,
          Math.round(start + (intent.edge === "fadeIn" ? travel : -travel)),
        ),
      );
      // Fades longer than the clip are scaled by the runtime. Committing the other edge's
      // drawn length keeps that handle in place; an unchanged handle keeps authored lengths.
      const overlong = clip.fadeIn + clip.fadeOut > clip.duration;
      return cachedEdit(
        `fade:${length}`,
        intent.edge === "fadeIn" ? "Fade in" : "Fade out",
        length === start
          ? []
          : [
              {
                type: "setClip",
                clipId: clip.id,
                [intent.edge]: length,
                ...(overlong && { [other]: kept }),
              },
              ...selectedSound(drag, clip)
                .filter(
                  (each) =>
                    !(intent.edge === "fadeIn"
                      ? each.transitionIn
                      : each.transitionOut),
                )
                .map((each): CommandInput => ({
                  type: "setClip",
                  clipId: each.id,
                  [intent.edge]: Math.min(
                    length,
                    Math.max(0, each.duration - each[other]),
                  ),
                })),
            ],
        length,
        null,
      );
    }
    case "move": {
      const { carried, named } = drag;
      let moveCache = cache.move;
      if (!moveCache) {
        const grabbed = findPrimary(intent.clipId);
        let minStart = Infinity;
        const carriedIds = new Set<string>();
        for (const clip of carried) {
          if (clip.start < minStart) minStart = clip.start;
          carriedIds.add(clip.id);
        }
        const grabbedAudio = isAudio(grabbed);
        const namedIds: string[] = [];
        const sameKindNamedIds: string[] = [];
        const sameKindNamedIdSet = new Set<string>();
        for (const clip of named) {
          namedIds.push(clip.id);
          if (isAudio(clip) === grabbedAudio) {
            sameKindNamedIds.push(clip.id);
            sameKindNamedIdSet.add(clip.id);
          }
        }
        moveCache = {
          grabbed,
          floor: -minStart,
          carriedIds,
          namedIds,
          sameKindNamedIds,
          sameKindNamedIdSet,
        };
        cache.move = moveCache;
      }
      const {
        grabbed,
        floor,
        carriedIds,
        namedIds,
        sameKindNamedIds,
        sameKindNamedIdSet,
      } = moveCache;
      const trackBy = input.track === null ? 0 : input.track - grabbed.track;
      // A pixel of drift at Fit can move a shot by seconds. On a track change,
      // keep its time until a sideways drag starts. Ctrl bypasses this snap too.
      const vertical =
        trackBy !== 0 &&
        Math.abs(travel) < (input.reach * DRAG_THRESHOLD) / SNAP_PX;
      const frames = vertical ? 0 : Math.round(travel);
      let hit: ReturnType<typeof snap> = null;
      if (frames !== 0 && input.reach > 0) {
        const edges = new Array<number>(carried.length * 2);
        for (let i = 0; i < carried.length; i++) {
          const clip = carried[i]!;
          edges[i * 2] = clip.start + travel;
          edges[i * 2 + 1] = clipEnd(clip) + travel;
        }
        hit = snap(edges, targets, input.reach, input.snapped);
      }
      const targetBy = hit ? Math.round(travel + hit.by) : frames;
      const by = Math.max(floor, targetBy);
      const snapped = hit && by === targetBy ? hit.at : null;
      if (!by && !trackBy) return still("Move", snapped);
      const create = input.create ?? emptyTracks;
      // Only clips of the grabbed clip's kind change track: picture never lands on an audio track.
      const restrictTrack =
        trackBy !== 0 && sameKindNamedIds.length !== namedIds.length;
      // One command carries the whole selection before clearing any destination frames.
      const commands: CommandInput[] = [
        ...create.map((track): CommandInput => ({
          type: "setTrack",
          index: track.index,
          kind: track.kind,
        })),
        {
          type: "move",
          clipIds: namedIds.slice(),
          by,
          trackBy,
          ...(restrictTrack && {
            trackClipIds: sameKindNamedIds.slice(),
          }),
          mode: "overwrite",
          ...(intent.alone && { linked: false }),
        },
      ];
      const last = moveCache.last;
      if (
        last &&
        last.by === by &&
        last.trackBy === trackBy &&
        sameTrackSpecs(last.create, create)
      ) {
        return {
          label: "Move",
          commands,
          shown: last.shown,
          valid: last.valid,
          limit: last.limit,
          pieces: last.pieces,
          snap: snapped,
          delta: by,
        };
      }
      const outcome = tryPreviewCommands(timeline, commands);
      // Drawn where the pointer holds the clips, whether or not the engine takes them there.
      const shown = outcome.ok
        ? outcome.timeline
        : normalizeTimeline({
            ...timeline,
            clips: timeline.clips.map((clip) =>
              carriedIds.has(clip.id)
                ? {
                    ...clip,
                    start: clip.start + by,
                    track:
                      clip.track +
                      (trackBy && sameKindNamedIdSet.has(clip.id)
                        ? trackBy
                        : 0),
                  }
                : clip,
            ),
          });
      const valid = outcome.ok;
      const limit = outcome.ok
        ? undefined
        : refusalOf(
            create.length ? [...timeline.tracks, ...create] : timeline.tracks,
            outcome.error,
            input.track ?? grabbed.track,
          );
      const pieces = outcome.ok ? outcome.pieces : undefined;
      moveCache.last = {
        by,
        trackBy,
        create: create.length
          ? create.map((track) => ({ ...track }))
          : emptyTracks,
        shown,
        valid,
        limit,
        pieces,
      };
      return {
        label: "Move",
        commands,
        shown,
        valid,
        limit,
        pieces,
        snap: snapped,
        delta: by,
      };
    }
    case "trim": {
      let trimCache = cache.trim;
      if (!trimCache) {
        const clip = findPrimary(intent.clipId);
        const start = intent.edge === "start";
        const from = start ? clip.start : clipEnd(clip);
        let min = intent.ripple && start ? -Infinity : 0;
        let max = Infinity;
        // Reuse the first refused frame beyond the source. A refusal on a following
        // track can clear farther along the drag, so keep trying inside the source.
        if (intent.ripple && !clip.loop && !clip.versionSilent) {
          if (start)
            min = from - Math.max(0, framesBeforeIn(clip, timeline.fps)) - 1;
          else max = from + Math.max(0, framesAfterOut(clip, timeline.fps)) + 1;
        }
        trimCache = {
          clip,
          from,
          min,
          max,
          members: intent.alone
            ? sameKindAt(timeline, clip, intent.edge)
            : [clip],
          bounded: {},
        };
        cache.trim = trimCache;
      }
      const { clip, from, members, bounded } = trimCache;
      const hit = snap([from + travel], targets, input.reach, input.snapped);
      const commands = (to: number): CommandInput[] =>
        members.map((member) => ({
          type: "trim",
          clipId: member.id,
          edge: intent.edge,
          to,
          ripple: intent.ripple,
          ...(intent.alone && { linked: false }),
        }));
      const frame = Math.round(from + travel + (hit?.by ?? 0));
      const wanted = Math.max(trimCache.min, Math.min(trimCache.max, frame));
      // An edge stops at its media or a neighbour. A ripple that would take a whole clip off
      // another track isn't clamped: the edit shows as refused while held and on release.
      const resolved = resolveBounded(
        bounded,
        from,
        wanted,
        (frame) => tryPreviewCommands(timeline, commands(frame)),
        intent.ripple,
        (_bound, error, positive) =>
          limitOf(timeline, error, {
            track: clip.track,
            growing: intent.edge === "start" ? !positive : positive,
            edge: intent.edge,
          }),
      );
      const { to, outcome, limit } = resolved;
      return {
        ...previewFromOutcome(
          intent.ripple ? "Ripple trim" : "Resize",
          to === from ? [] : commands(to),
          outcome,
          to - from,
          hit?.at.frame === to ? hit.at : null,
        ),
        limit,
      };
    }
    case "roll": {
      let rollCache = cache.roll;
      if (!rollCache) {
        const left = findPrimary(intent.left);
        const from = clipEnd(left);
        const cuts = drag.splitRoll?.cuts ?? [
          { from: intent.left, to: intent.right },
        ];
        rollCache = { left, from, cuts, bounded: {} };
        cache.roll = rollCache;
      }
      const { left, from, cuts, bounded } = rollCache;
      const findRight = () => {
        if (!rollCache.right) rollCache.right = find(intent.right);
        return rollCache.right;
      };
      const hit = snap([from + travel], targets, input.reach, input.snapped);
      const commands = (to: number): CommandInput[] =>
        cuts.map((cut) => ({
          type: "roll",
          ...cut,
          by: to - from,
          ...(intent.alone && { linked: false }),
        }));
      const wanted = Math.max(0, Math.round(from + travel + (hit?.by ?? 0)));
      // Rolling right, the left clip runs on into its media while the right one shortens;
      // rolling left, the other way round. The shortening clip stops at one frame.
      const resolved = resolveBounded(
        bounded,
        from,
        wanted,
        (frame) => tryPreviewCommands(timeline, commands(frame)),
        false,
        (bound, error, positive) => {
          const refused = bound + (positive ? 1 : -1);
          const shortened = positive
            ? findRight().duration - (refused - from)
            : left.duration - (from - refused);
          return limitOf(timeline, error, {
            track: left.track,
            growing: shortened >= 1,
            edge: positive ? "end" : "start",
          });
        },
      );
      const { to, outcome, limit } = resolved;
      // Held alone, the readout says how far the sound cut sits from the picture cut it left.
      const reference = drag.splitRoll?.reference;
      const offset =
        reference === undefined
          ? 0
          : (to - reference) * (isAudio(left) ? 1 : -1);
      return {
        ...previewFromOutcome(
          "Roll",
          to === from ? [] : commands(to),
          outcome,
          to - from,
          hit?.at.frame === to ? hit.at : null,
        ),
        limit,
        ...(offset && {
          readout: `Sound ${Math.abs(offset)} f ${offset < 0 ? "early" : "late"}`,
        }),
      };
    }
    case "slip": {
      const clip = findPrimary(intent.clipId);
      const { range } = drag;
      if (!range) return still("Slip");
      // The source follows the pointer: dragging right shows earlier frames. It
      // stops at either end of the source.
      const by = Math.max(range.min, Math.min(range.max, Math.round(-travel)));
      return cachedEdit(
        `slip:${by}`,
        "Slip",
        by ? [{ type: "slip", clipId: clip.id, by }] : [],
        -by,
        null,
      );
    }
    case "slide": {
      const clip = findPrimary(intent.clipId);
      const range = drag.range ?? { min: 0, max: 0 };
      const hit = snap(
        [clip.start + travel, clipEnd(clip) + travel],
        targets,
        input.reach,
        input.snapped,
      );
      // A neighbour that runs out of source or length holds the clip.
      const targetBy = Math.round(travel + (hit?.by ?? 0));
      const by = Math.max(range.min, Math.min(range.max, targetBy));
      return cachedEdit(
        `slide:${by}`,
        "Slide",
        by ? [{ type: "slide", clipIds: [clip.id], by }] : [],
        by,
        hit && by === targetBy ? hit.at : null,
      );
    }
    case "blade":
      return bladePreview(
        timeline,
        findPrimary(intent.clipId),
        input.frame,
        targets,
        input.reach,
      );
  }
}

/** A razor through `clip` at the frame under the pointer, or no edit when that is not inside it. */
export function bladePreview(
  timeline: Timeline,
  clip: Clip,
  frame: number,
  targets: readonly SnapTarget[],
  reach: number,
): Preview {
  const hit = snap([frame], targets, reach);
  const snapped =
    hit && hit.at.frame > clip.start && hit.at.frame < clipEnd(clip);
  const at = snapped ? hit.at.frame : Math.round(frame);
  const inside = at > clip.start && at < clipEnd(clip);
  return {
    label: "Razor",
    commands: inside ? [{ type: "split", at, clipIds: [clip.id] }] : [],
    shown: timeline,
    valid: inside,
    snap: snapped ? hit.at : null,
    delta: 0,
    at,
  };
}

/** Media dragged onto the timeline: a project file and the part of it that plays there. */
export interface DraggedMedia {
  kind: MediaDrag["kind"];
  /** The file as the composition it lands in writes it, from that composition's folder. */
  src: string;
  frames: number;
  /** Seconds into the file where the clip begins. */
  mediaStart?: number;
  hasAudio?: boolean;
}

/** The nearest snap target within `reach` of a drop whose length is not known yet. */
export const snapDrop = (
  timeline: Timeline,
  frame: number,
  playhead: number,
  reach: number,
  beats: BeatsOf | null = null,
) =>
  Math.max(
    0,
    Math.round(
      frame +
        (snap([frame], defaultSnapTargets(timeline, playhead, beats), reach)
          ?.by ?? 0),
    ),
  );

/**
 * Dragged media as the timeline places it: its length in whole frames at the timeline's rate.
 * A marked range is a whole number of frames turned into seconds, which must not round down.
 */
export const placedMedia = (
  media: MediaDrag,
  fps: Timeline["fps"],
  composition: string,
): DraggedMedia => ({
  kind: media.kind,
  src: sourceUrl(composition, media.path),
  frames: Math.max(1, mediaFrames(media.kind, media.seconds, fps)),
  mediaStart: media.start,
  hasAudio: media.hasAudio,
});

interface DropCache {
  at: number;
  trackIndex: number;
  trackKind: Track["kind"];
  mode: "overwrite" | "insert";
  mediaKind: DraggedMedia["kind"];
  mediaSrc: string;
  mediaFrames: number;
  mediaStart: number | undefined;
  mediaHasAudio: boolean | undefined;
  create: readonly Track[];
  shown: Timeline;
  valid: boolean;
  limit: string | undefined;
  pieces: Map<string, string> | undefined;
}

const lastDropCache = new WeakMap<Timeline, DropCache>();

/**
 * Dropping media overwrites its destination. Explicit insert opens auto-select tracks instead.
 * Audio on a video track or picture on an audio track is refused, as the engine refuses it.
 */
export function dropPreview(
  timeline: Timeline,
  media: DraggedMedia,
  track: Pick<Track, "index" | "kind">,
  frame: number,
  playhead: number,
  reach: number,
  create: readonly Track[] = [],
  mode: "overwrite" | "insert" = "overwrite",
  beats: BeatsOf | null = null,
): Preview {
  const hit = snap(
    [frame, frame + media.frames],
    defaultSnapTargets(timeline, playhead, beats),
    reach,
  );
  const targetAt = Math.round(frame + (hit?.by ?? 0));
  const at = Math.max(0, targetAt);
  const added =
    !timeline.tracks.some((item) => item.index === track.index) &&
    !create.some((item) => item.index === track.index);
  const commands: CommandInput[] = [
    ...create.map((item): CommandInput => ({
      type: "setTrack",
      index: item.index,
      kind: item.kind,
    })),
    ...(added
      ? [{ type: "setTrack" as const, index: track.index, kind: track.kind }]
      : []),
    {
      type: "insert",
      mode,
      track: track.index,
      at,
      clip:
        media.kind === "composition"
          ? { kind: "composition", src: media.src, duration: media.frames }
          : {
              kind: media.kind,
              src: media.src,
              duration: media.frames,
              mediaStart: media.mediaStart,
              muted: media.kind === "video" && !media.hasAudio,
            },
    },
  ];
  const snapped = hit && at === targetAt ? hit.at : null;
  const cached = lastDropCache.get(timeline);
  if (
    cached &&
    cached.at === at &&
    cached.trackIndex === track.index &&
    cached.trackKind === track.kind &&
    cached.mode === mode &&
    cached.mediaKind === media.kind &&
    cached.mediaSrc === media.src &&
    cached.mediaFrames === media.frames &&
    cached.mediaStart === media.mediaStart &&
    cached.mediaHasAudio === media.hasAudio &&
    sameTrackSpecs(cached.create, create)
  ) {
    return {
      label: "Add media",
      commands,
      shown: cached.shown,
      valid: cached.valid,
      limit: cached.limit,
      snap: snapped,
      delta: 0,
      at,
      pieces: cached.pieces,
    };
  }
  const fits = (track.kind === "audio") === isAudioKind(media.kind);
  const outcome = tryPreviewCommands(timeline, commands);
  const result = fits && outcome.ok ? outcome : null;
  const shown = result?.timeline ?? timeline;
  const valid = result !== null;
  const limit = result
    ? undefined
    : refusalOf(
        [
          ...timeline.tracks,
          ...create,
          ...(added ? [newTrack(track.index, track.kind)] : []),
        ],
        outcome.ok ? null : outcome.error,
        track.index,
      );
  const pieces = result?.pieces;
  lastDropCache.set(timeline, {
    at,
    trackIndex: track.index,
    trackKind: track.kind,
    mode,
    mediaKind: media.kind,
    mediaSrc: media.src,
    mediaFrames: media.frames,
    mediaStart: media.mediaStart,
    mediaHasAudio: media.hasAudio,
    create: create.length ? create.map((item) => ({ ...item })) : emptyTracks,
    shown,
    valid,
    limit,
    pieces,
  });
  return {
    label: "Add media",
    commands,
    shown,
    valid,
    limit,
    snap: snapped,
    delta: 0,
    at,
    pieces,
  };
}
