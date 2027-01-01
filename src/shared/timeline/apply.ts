import { frameTime, mediaFrames, toFrames } from "./time";
import { groupClips } from "./tailShift";
import {
  framesAfterOut,
  framesBeforeIn,
  readClipSource,
  resolveClip,
  retimeClipSource,
  sourceAtEdge,
  writeClipSource,
} from "./clipTiming";
import {
  attrMicros,
  decode,
  encode,
  firstFrame,
  frames,
  micros,
  positionAtSource,
  retimedFrames,
  secondsAtSource,
  secondsOf,
  sourceAt,
  sourceLine,
  sourceSeconds,
  subtract,
} from "./piece";
import type { SourceTime } from "./piece";
import {
  activeVersion,
  fitsVersion,
  mediaVersions,
  updateVersionFits,
  versionFit,
  versionMedia,
  versionOffset,
  versionOwner,
  versionPartners,
  versionShortReason,
  versionStart,
  versionsAtEdge,
} from "./versions";
import {
  firstTextLine,
  isAudioKind,
  MAX_KEYFRAMES,
  MAX_VERSIONS,
  takesFade,
} from "./schema";
import { clipName } from "./labels";
import type {
  Clip,
  ClipChanges,
  Command,
  Fps,
  InsertClip,
  InsertTitle,
  InsertAdjustment,
  InsertComposition,
  KeyframeProperty,
  Timeline,
  Track,
  Transition,
  Version,
} from "./schema";
import {
  TITLE_SECONDS,
  cutTitle,
  defaultTitle,
  editTitle,
  isTitle,
} from "./title";
import {
  LAYER_SECONDS,
  cutRegion,
  defaultRegion,
  editRegion,
  keptZoomWindow,
  rampZoomWindow,
  resizeZoomWindow,
  shownRegion,
} from "./region";
import type { Region, RegionEdit } from "./region";
import { TimelineError } from "./errors";
import { fitFrame } from "./fitFrame";
import {
  clearAudioAutomation,
  closeAutomation,
  clipFades,
  CUTROOM_AUDIO_GROUP_PREFIX,
  joinAutomation,
  openAutomation,
  trackGainWarning,
  retimeAutomation,
  windowMix,
  withVolumePoints,
  withoutFxLanes,
} from "./mix";
import { MAX_FX_NODES, asHfChain } from "./fx";
import type { FxInput, FxNode } from "./fx";
import {
  mintAudioFxNodeId,
  normalizeAudioFxParams,
} from "@hyperframes/core/audio-fx";
import {
  audioFxPresetNodes,
  getAudioFxPreset,
} from "@hyperframes/core/audio-fx-presets";
import { carveBandsToChain } from "@hyperframes/core/audio-carve";
import type { HfCarveBand } from "@hyperframes/core/audio-carve";
import { audioFxJobNode, getAudioFxJob } from "@hyperframes/core/audio-fx-jobs";
import {
  framesAfter,
  framesBefore,
  sameTransition,
  SOUND_FADES,
  takesTransition,
  fitPictureFades,
  pictureFadeRoom,
  takesPictureFade,
  withPictureFades,
} from "./transition";
import { newTrack, nextTrackIndex } from "./tracks";
import {
  followerLimits,
  playedSource,
  settleTaken,
  takeByRipple,
} from "./cutWords";
import { editTransform, hasTransformEdit } from "./transform";
import { editStyle, takesStyleField } from "./elementStyle";
import {
  FREEZE_DIR,
  STILL_SECONDS,
  localMediaPath,
  mediaKind,
  mediaName,
  sourceUrl,
} from "../media";
import type { VideoRange } from "../media";
import {
  fitSlowMoHit,
  hasRamp,
  mostSpeed,
  SPEED_PRESETS,
  speedPoints,
  speedProjection,
  speedSourceLimit,
  takesSpeed,
} from "./speed";
import {
  canHaveGrade,
  editGrade,
  gradeForPaste,
  takesGrade,
  tidyGrade,
} from "./grade";
import { canRemoveBackground, editBackground } from "./background";
import {
  closeKeyframes,
  moveKeyframes,
  recordMove,
  holdKeyframes,
  joinKeyframes,
  openKeyframes,
  parseKeyframeValue,
  removeKeyframes,
  replaceKeyframes,
  setKeyframes,
  retimeKeyframes,
  shiftKeyframes,
  tracksOf,
} from "./keyframes";
import type { KeyframeValues } from "./keyframes";
import {
  angleOf,
  paintScene,
  placeScenes,
  scenePartners,
  sceneSpans,
  holdIfNeeded,
  joinScenes,
  sceneRuns,
  retimeScenes,
  windowScenes,
  resetCameraFraming,
} from "./scene";
import type { Scene } from "./scene";
import { formatTimecode } from "./timecode";
import { withArticle } from "../article";

export { TimelineError } from "./errors";
export type { TimelineErrorCode } from "./errors";

/**
 * Where a clip created by a batch gets its markup: a copy of a clip from the timeline the batch
 * started with, or new media.
 */
export type ClipOrigin =
  | { copyOf: string }
  | {
      freeze: {
        clipId: string;
        src: string;
        media: string;
        path: string;
        /** The source time export shows at the frozen frame. */
        time: SourceTime;
      };
    }
  | {
      insert: InsertClip | InsertTitle | InsertComposition | InsertAdjustment;
    }
  | { clipboardId: string; clipId: string };
type OnCreate = (id: string, origin: ClipOrigin) => void;
/**
 * Names a clip a command creates when the command does not: `base` is the id of the clip a piece
 * is cut from (`from`), or a slug of new media (`from` null). It must return an id not in `taken`.
 */
export type NewId = (
  base: string,
  from: string | null,
  taken: ReadonlySet<string>,
) => string;
/** An edit cut a track outside the command's target: content taken, and clips taken whole. */
type RippleCutObserver = (
  track: number,
  name: string,
  framesRemoved: number,
  clipsRemoved: number,
) => void;

/** Cached per-batch indices updated alongside settled timelines to avoid O(N) rebuilds per command. */
interface BatchState {
  clips: readonly Clip[];
  byId: Map<string, Clip>;
  tracks: readonly Track[];
  trackByIndex: Map<number, Track>;
  locked: Set<number>;
  validated: boolean;
  sourceGrades: Timeline["sourceGrades"];
  hasStartRef: boolean;
  scenesPlaced: boolean;
  contentEnd: number;
}

/** Ids are never reused within a batch, so every created clip has one unambiguous origin. */
interface Batch {
  /** Ripples that moved the picture, which notes and markers follow. */
  ripples: Ripple[];
  /** Every ripple, including one that only moved sound. */
  allRipples: Ripple[];
  composition: string;
  clipboards: ReadonlyMap<string, readonly Clip[]>;
  /** Ids in the timeline and ids the project used before; a new clip takes none of them. */
  reserved: Set<string>;
  retired: ReadonlySet<string>;
  onCreate: OnCreate;
  /** Measured source lengths in seconds, by `src`, for inserted media. */
  mediaLengths: ReadonlyMap<string, number>;
  videoRanges?: ReadonlyMap<string, VideoRange>;
  /** How long each inserted scene plays by itself, in seconds, by `src`. */
  sceneLengths: ReadonlyMap<string, number>;
  /** Every inserted `src` known to hold no audio stream. */
  silentMedia: ReadonlySet<string>;
  mediaRates: ReadonlyMap<string, number>;
  mediaFiles?: ReadonlySet<string>;
  /** Picture sizes by `src`; undefined when the caller has not measured the files. */
  mediaSizes?: ReadonlyMap<string, { width: number; height: number }>;
  /** The composition's frame, which scenes are placed in. */
  frameSize?: { width: number; height: number };
  newId: NewId;
  onSkip: (clip: Clip, reason: string) => void;
  onNotice: (notice: string) => void;
  joinSourceRefusal?: (pairs: readonly [Clip, Clip][]) => string | undefined;
  canRejoin?: (left: Clip, right: Clip) => boolean;
  onRippleCut?: RippleCutObserver;
  onRippleGap?: RippleGapObserver;
  onRippleShorten?: (clip: Clip) => void;
  rippleTakes: ReadonlySet<string>;
  state?: BatchState;
  markerIds?: Set<string>;
  /** The timeline as it was before the batch's first command. */
  before?: Timeline;
}
/**
 * Options for applying commands; `mediaLengths` holds measured source lengths by `src`, and
 * `silentMedia` every `src` known to hold no usable audio stream.
 */
interface ApplyOptions {
  ripples?: Batch["ripples"];
  allRipples?: Batch["allRipples"];
  composition?: string;
  clipboards?: Batch["clipboards"];
  /** Observe each admitted command before the batch is written. */
  onApply?: (before: Timeline, after: Timeline, command: Command) => void;
  /** Source-restricted auto-select razor targets left whole by this batch. */
  onSkip?: Batch["onSkip"];
  /** Feedback when an edit fits within source limits at a different speed. */
  onNotice?: Batch["onNotice"];
  /** The server checks the authored elements for every pair in a linked join. */
  joinSourceRefusal?: Batch["joinSourceRefusal"];
  /** The server checks authored HTML compatibility before an automatic ripple rejoin deletes `right`. */
  canRejoin?: Batch["canRejoin"];
  /** Agent ripples cover every unlocked track. Observe cuts outside the command target. */
  onRippleCut?: RippleCutObserver;
  /** Observe empty frames a lengthening ripple leaves on another track. */
  onRippleGap?: RippleGapObserver;
  onRippleShorten?: Batch["onRippleShorten"];
  /** Clips a ripple range may take whole from a track that only follows through sync lock. */
  rippleTakes?: Batch["rippleTakes"];
  onCreate?: OnCreate;
  mediaLengths?: Batch["mediaLengths"];
  videoRanges?: Batch["videoRanges"];
  sceneLengths?: Batch["sceneLengths"];
  silentMedia?: ReadonlySet<string>;
  mediaRates?: Batch["mediaRates"];
  mediaFiles?: Batch["mediaFiles"];
  mediaSizes?: Batch["mediaSizes"];
  frameSize?: Batch["frameSize"];
  /** Names new clips the commands leave unnamed; `randomClipId` unless a caller needs others. */
  newId?: NewId;
  /** Ids the project used before, maybe undone since. New clips never take them. */
  retired?: ReadonlySet<string>;
}
/** What a command that creates clips needs: the ids in use, how to name a piece, and its origin. */
interface Minting {
  taken: Set<string>;
  onCreate: OnCreate;
  name(base: string, from: string | null): string;
}

const SUFFIX = "abcdefghijklmnopqrstuvwxyz0123456789";
/**
 * A readable id no clip has had: the base without an earlier random suffix, then six random
 * letters or digits (`shot-3-k7q2xa`). Ids that leave the timeline are never handed out again.
 */
export const randomClipId: NewId = (base, from, taken) => {
  const stem = from === null ? base : base.replace(/-[a-z0-9]{6}$/, "");
  for (;;) {
    const letters = [...crypto.getRandomValues(new Uint8Array(6))].map(
      (byte) => SUFFIX[byte % SUFFIX.length],
    );
    const id = `${stem}-${letters.join("")}`;
    if (!taken.has(id)) return id;
  }
};

/**
 * The chain a command asks for, from the one there is. An effect named by an existing id keeps
 * the values it leaves out, so `{ id, type, enabled: false }` bypasses it and nothing else.
 */
function buildFxChain(
  previous: readonly FxNode[],
  inputs: readonly FxInput[],
): FxNode[] {
  const nodes: FxNode[] = [];
  // A new effect takes no id in use before or named later in the command.
  const named = inputs.flatMap((input) =>
    "id" in input && input.id
      ? [{ id: input.id, type: input.type, params: {} }]
      : [],
  );
  const taken = () => {
    const chain = asHfChain([...previous, ...nodes]);
    return { ...chain, nodes: [...chain.nodes, ...named] };
  };
  for (const input of inputs) {
    if ("preset" in input) {
      const preset = getAudioFxPreset(input.preset)!;
      nodes.push(
        ...audioFxPresetNodes(preset, taken()).map((node) => ({
          id: node.id!,
          type: node.type,
          enabled: true,
          label: node.label ?? null,
          preset: preset.id,
          params: node.params ?? {},
        })),
      );
      continue;
    }
    if ("job" in input) {
      const node = audioFxJobNode(getAudioFxJob(input.job)!, taken());
      nodes.push({
        id: node.id!,
        type: node.type,
        enabled: true,
        label: node.label ?? null,
        preset: null,
        params: node.params ?? {},
      });
      continue;
    }
    const id = input.id ?? mintAudioFxNodeId(taken());
    if (nodes.some((node) => node.id === id))
      throw new TimelineError(
        "unsupported",
        `Two effects have the id ${id}. Give each its own.`,
      );
    const kept = previous.find(
      (node) => node.id === id && node.type === input.type,
    );
    nodes.push({
      id,
      type: input.type,
      enabled: input.enabled ?? kept?.enabled ?? true,
      label: input.label !== undefined ? input.label : (kept?.label ?? null),
      preset: kept?.preset ?? null,
      ...(kept?.carve && { carve: true }),
      params: normalizeAudioFxParams(input.type, {
        ...kept?.params,
        ...input.params,
      }),
    });
  }
  if (nodes.length > MAX_FX_NODES)
    throw new TimelineError(
      "unsupported",
      `A chain holds up to ${MAX_FX_NODES} effects.`,
    );
  return nodes;
}

/** The chain with a carve's cuts where the last carve's were, or at its end. */
function carveChain(chain: readonly FxNode[], bands: readonly HfCarveBand[]) {
  const at = chain.findIndex((node) => node.carve);
  const kept = chain.filter((node) => !node.carve);
  const cuts: FxNode[] = [];
  for (const node of carveBandsToChain([...bands]).nodes) {
    const frequency = Number(node.params?.frequency);
    cuts.push({
      id: mintAudioFxNodeId(asHfChain([...kept, ...cuts])),
      type: node.type,
      enabled: true,
      label: `Carve ${frequency < 1000 ? `${frequency} Hz` : `${frequency / 1000} kHz`}`,
      preset: null,
      carve: true,
      params: normalizeAudioFxParams(node.type, node.params),
    });
  }
  const next = kept.toSpliced(at < 0 ? kept.length : at, 0, ...cuts);
  if (next.length > MAX_FX_NODES)
    throw new TimelineError(
      "unsupported",
      `A chain holds up to ${MAX_FX_NODES} effects.`,
    );
  return next;
}

/**
 * Source and timeline seconds are canonical at whole microseconds, as HTML and `cutroom.json` store
 * them. Commands compute source times exactly from frame counts and round only when writing.
 */
export const canonicalSeconds = (value: number) =>
  Math.round(value * 1e6) / 1e6;
const round6 = canonicalSeconds;
export { frameTime, toFrames } from "./time";
/** Frame time rounded to six decimals, as written to HTML and `cutroom.json`. */
export const toSeconds = (frames: number, fps: Fps) =>
  round6(frameTime(frames, fps));
export const clipEnd = (clip: Clip) => clip.start + clip.duration;

/**
 * The root's length once an edit moves where its clips end: the authored tail after the last clip
 * is kept. A root kept shorter than its content never grows on its own. An empty root, and the
 * tail when an edit `fills` it with a new clip, is space to fill.
 */
function rootLength(
  length: number,
  beforeEnd: number,
  afterEnd: number,
  fills: boolean,
) {
  if (length < beforeEnd) return Math.min(length, afterEnd);
  return fills ? Math.max(length, afterEnd) : afterEnd + length - beforeEnd;
}

export function durationAfter(
  before: Timeline,
  clips: readonly Clip[],
  unmoved = before.duration,
) {
  const contentEnd = (list: readonly Clip[]) =>
    list.reduce((end, clip) => Math.max(end, clipEnd(clip)), 0);
  const beforeEnd = contentEnd(before.clips);
  const afterEnd = contentEnd(clips);
  if (afterEnd === beforeEnd) return unmoved;
  return rootLength(before.duration, beforeEnd, afterEnd, !before.clips.length);
}

// Plain clips have no persisted source in-point. Track their window only while observing a batch.
const animationSource = Symbol("animation source offset");
type ObservedClip = Clip & { [animationSource]?: number };
export function animationOrigin(clip: ObservedClip, fps: Fps) {
  if (clip.mediaStart === null)
    return canonicalSeconds(
      frameTime(clip.start, fps) -
        (clip[animationSource] ?? 0) / clip.playbackRate,
    );
  const { stored, curve } = readClipSource(clip);
  const line = sourceLine(stored, curve, frames(clip.start, fps), fps);
  return canonicalSeconds(secondsOf(positionAtSource(line, micros(0))));
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const compareClips = (a: Clip, b: Clip) =>
  a.track - b.track || a.start - b.start || compareText(a.id, b.id);

const compareMarkers = (
  a: Timeline["markers"][number],
  b: Timeline["markers"][number],
) => a.frame - b.frame;

function sortedClips(clips: Clip[]): Clip[] {
  const len = clips.length;
  if (len <= 1) return clips;
  let firstUnsorted = -1;
  for (let i = 1; i < len; i++) {
    if (compareClips(clips[i - 1]!, clips[i]!) > 0) {
      firstUnsorted = i;
      break;
    }
  }
  if (firstUnsorted === -1) return clips;
  // Common case for split/insert: sorted prefix with a few appended clips at the tail.
  if (len - firstUnsorted <= 8) {
    const out = clips.slice(0, firstUnsorted);
    for (let i = firstUnsorted; i < len; i++) {
      const item = clips[i]!;
      let low = 0;
      let high = out.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (compareClips(out[mid]!, item) <= 0) low = mid + 1;
        else high = mid;
      }
      out.splice(low, 0, item);
    }
    return out;
  }
  return clips.toSorted(compareClips);
}

function sortedMarkers(markers: Timeline["markers"]): Timeline["markers"] {
  for (let i = 1; i < markers.length; i++)
    if (compareMarkers(markers[i - 1]!, markers[i]!) > 0)
      return markers.toSorted(compareMarkers);
  return markers;
}

/**
 * Canonical order, so parsed and applied timelines compare equal. Track kinds are stored; a clip
 * landing on a track index that has none yet creates it, audio when every clip there is audio.
 */
export function normalizeTimeline(timeline: Timeline): Timeline {
  let tracksOrdered = true;
  const trackMap = new Map<number, Track>();
  for (let i = 0; i < timeline.tracks.length; i++) {
    const track = timeline.tracks[i]!;
    if (i > 0 && timeline.tracks[i - 1]!.index >= track.index)
      tracksOrdered = false;
    trackMap.set(track.index, track);
  }
  let audioOnly: Map<number, boolean> | undefined;
  for (const clip of timeline.clips) {
    if (!trackMap.has(clip.track)) {
      if (!audioOnly) audioOnly = new Map();
      audioOnly.set(
        clip.track,
        (audioOnly.get(clip.track) ?? true) && isAudioKind(clip.kind),
      );
    }
  }
  let tracks = timeline.tracks;
  if (audioOnly) {
    for (const [index, audio] of audioOnly)
      trackMap.set(index, newTrack(index, audio ? "audio" : "video"));
    tracks = [...trackMap.values()].sort((a, b) => a.index - b.index);
  } else if (!tracksOrdered) {
    tracks = [...trackMap.values()].sort((a, b) => a.index - b.index);
  }
  return {
    ...timeline,
    tracks,
    clips: sortedClips(timeline.clips),
    markers: sortedMarkers(timeline.markers),
  };
}

const usedNames = (timeline: Timeline, retired: ReadonlySet<string>) =>
  new Set([
    ...retired,
    ...(timeline.authoredAudioGroups ?? []).map(({ id }) => id),
    ...timeline.clips.flatMap((clip) =>
      clip.link ? [clip.id, clip.link] : [clip.id],
    ),
  ]);

const SCENE_INVARIANT_COMMANDS = new Set<Command["type"]>([
  "setClip",
  "setClipsEnabled",
  "setClips",
  "setTrack",
  "removeTrack",
  "setMarker",
  "removeMarker",
  "setRange",
  "setMaster",
  "setLook",
  "setMotionBlur",
  "pasteGrade",
  "setSourceGrade",
  "setAudioGroup",
  "routeAudioGroup",
  "removeAudioGroup",
  "setTransition",
  "setTransitions",
  "setKeyframe",
  "setKeyframes",
  "removeKeyframe",
  "removeKeyframes",
  "moveKeyframe",
  "moveKeyframes",
  "renameVersion",
]);

function indexTracks(tracks: readonly Track[]) {
  const trackByIndex = new Map<number, Track>();
  const locked = new Set<number>();
  for (const track of tracks) {
    trackByIndex.set(track.index, track);
    if (track.locked) locked.add(track.index);
  }
  return { trackByIndex, locked };
}

function maxClipEnd(clips: readonly Clip[]) {
  let end = 0;
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    const itemEnd = clip.start + clip.duration;
    if (itemEnd > end) end = itemEnd;
  }
  return end;
}

function syncBatchState(timeline: Timeline, batch: Batch): BatchState {
  const existing = batch.state;
  if (
    existing &&
    existing.clips === timeline.clips &&
    existing.tracks === timeline.tracks
  )
    return existing;
  const byId = new Map<string, Clip>();
  let hasStartRef = false;
  let contentEnd = 0;
  for (const clip of timeline.clips) {
    byId.set(clip.id, clip);
    if (clip.startRef) hasStartRef = true;
    const end = clip.start + clip.duration;
    if (end > contentEnd) contentEnd = end;
  }
  const { trackByIndex, locked } = indexTracks(timeline.tracks);
  const state: BatchState = {
    clips: timeline.clips,
    byId,
    tracks: timeline.tracks,
    trackByIndex,
    locked,
    validated: false,
    sourceGrades: timeline.sourceGrades,
    hasStartRef,
    scenesPlaced: false,
    contentEnd,
  };
  batch.state = state;
  return state;
}

export type Ripple = { at: number; change: number };

export function ripplePosition(
  frame: number,
  ripples: readonly Ripple[],
  end = false,
) {
  let removed = false;
  for (const { at, change } of ripples) {
    if (frame < at || (end && frame === at)) continue;
    if (frame + change < at) {
      removed = true;
      frame = at;
    } else frame += change;
  }
  return { frame, removed };
}

function applyIn(timeline: Timeline, command: Command, batch: Batch) {
  batch.before ??= timeline;
  const state = syncBatchState(timeline, batch);
  const offset = batch.ripples.length;
  let next: Timeline;
  if (command.type === "setPlaybackRate") {
    const selected = new Map<string | Clip, Clip>();
    for (const id of command.clipIds) {
      const clip = state.byId.get(id);
      if (!clip) throw new TimelineError("not_found", `No clip has id ${id}.`);
      const key = clip.link ?? clip;
      if (!selected.has(key)) selected.set(key, clip);
    }
    const { playbackRate } = command;
    const retimed = retimeSequence(timeline, selected, playbackRate, batch);
    if (!retimed) {
      let current = timeline;
      for (const { id } of selected.values())
        current = applyIn(
          current,
          { type: "setTiming", clipId: id, playbackRate },
          batch,
        );
      return current;
    }
    next = retimed;
  } else next = run(timeline, command, batch, state);
  if (next === timeline) return timeline;
  if (offset !== batch.ripples.length) {
    batch.allRipples.push(...batch.ripples.slice(offset));
    const picture = (clip: Clip) =>
      !isAudioKind(clip.kind) &&
      !clip.adjustment &&
      clip.enabled &&
      state.trackByIndex.get(clip.track)?.enabled !== false;
    let unchanged = 0;
    const moved = next.clips.some((clip) => {
      if (!picture(clip)) return false;
      const previous = state.byId.get(clip.id);
      if (previous?.start !== clip.start || previous.duration !== clip.duration)
        return true;
      unchanged++;
      return false;
    });
    if (
      !moved &&
      unchanged &&
      unchanged === timeline.clips.filter(picture).length
    )
      batch.ripples.length = offset;
  }
  if (next.markers.length && offset !== batch.ripples.length) {
    const ripples = batch.ripples.slice(offset);
    const markers = next.markers.map((marker) => {
      const { frame } = ripplePosition(marker.frame, ripples);
      const duration = marker.duration
        ? Math.max(
            0,
            ripplePosition(marker.frame + marker.duration, ripples, true)
              .frame - frame,
          )
        : 0;
      return { ...marker, frame, duration };
    });
    next = { ...next, markers };
  }
  // A clip added after the last one, or without making room for it, shifts nothing.
  const fills =
    (command.type === "insert" || command.type === "paste") &&
    command.mode !== "restore" &&
    (command.mode !== "insert" || command.at >= state.contentEnd);
  const settled = settle(timeline, next, state, fills);
  if (state.scenesPlaced && SCENE_INVARIANT_COMMANDS.has(command.type))
    return settled;
  const placed = placeScenes(
    settled,
    batch.frameSize,
    batch.mediaSizes,
    timeline,
  );
  if (placed !== settled) {
    state.clips = placed.clips;
    for (let i = 0; i < placed.clips.length; i++) {
      const clip = placed.clips[i]!;
      if (clip !== settled.clips[i]) state.byId.set(clip.id, clip);
    }
  }
  state.scenesPlaced = true;
  return placed;
}

/** Applies one command. Auto-select razor skips source-restricted clips; other failures throw a TimelineError. */
export function apply(
  timeline: Timeline,
  command: Command,
  {
    ripples = [],
    allRipples = [],
    composition = "index.html",
    clipboards = new Map(),
    onSkip = () => {},
    onNotice = () => {},
    joinSourceRefusal,
    canRejoin,
    onRippleCut,
    onRippleGap,
    onRippleShorten,
    rippleTakes = new Set(),
    onCreate = () => {},
    mediaLengths = new Map(),
    videoRanges,
    sceneLengths = new Map(),
    silentMedia = new Set(),
    mediaRates = new Map(),
    mediaFiles,
    mediaSizes,
    frameSize,
    newId = randomClipId,
    retired = new Set(),
  }: ApplyOptions = {},
): Timeline {
  const next = applyIn(timeline, command, {
    ripples,
    allRipples,
    composition,
    clipboards,
    reserved: usedNames(timeline, retired),
    retired,
    onSkip,
    onNotice,
    joinSourceRefusal,
    canRejoin,
    onRippleCut,
    onRippleGap,
    onRippleShorten,
    rippleTakes,
    onCreate,
    mediaLengths,
    videoRanges,
    sceneLengths,
    silentMedia,
    mediaRates,
    mediaFiles,
    mediaSizes,
    frameSize,
    newId,
  });
  return next === timeline
    ? timeline
    : settleTaken(updateVersionFits(fitEdges(next)));
}

/** Default a video to the pictures Source places, keeping the file's full length for audio. */
function insertTiming(
  input: InsertClip | InsertTitle | InsertComposition | InsertAdjustment,
  fps: Fps,
  { mediaLengths, videoRanges, sceneLengths, onNotice }: Batch,
) {
  if (input.duration !== undefined) return { duration: input.duration };
  const told = (name: string, frames: number, why: string) => {
    onNotice(
      `${name} was given no duration and takes ${frameCount(frames)}, ${why}.`,
    );
    return { duration: frames };
  };
  const usual = (name: string, seconds: number) =>
    told(name, toFrames(seconds, fps), `the usual ${seconds} seconds`);
  if (input.kind === "title")
    return usual(`Title "${firstTextLine(input.text)}"`, TITLE_SECONDS);
  if (input.kind === "adjustment")
    return usual("The adjustment layer", LAYER_SECONDS);
  const name = mediaName(input.src);
  if (input.kind === "image") return usual(name, STILL_SECONDS);
  const scene = input.kind === "composition";
  const picture =
    input.kind === "video" ? videoRanges?.get(input.src) : undefined;
  const length =
    picture?.out ?? (scene ? sceneLengths : mediaLengths).get(input.src);
  if (!length)
    throw new TimelineError(
      "unsupported",
      `Cutroom could not read how long ${name} is. Give the clip a duration in frames.`,
    );
  if (scene) return told(name, toFrames(length, fps), "its own length");
  const mediaStart = input.mediaStart ?? picture?.in ?? 0;
  const frames = mediaFrames(input.kind, length - mediaStart, fps);
  if (frames < 1)
    throw new TimelineError(
      "out_of_bounds",
      `${picture ? "The picture in " : ""}${name} ends at ${Number(length.toFixed(3))} seconds, so nothing plays from mediaStart ${mediaStart}.`,
    );
  const why = picture
    ? `the picture from ${mediaStart} to ${length} seconds`
    : mediaStart
      ? "the rest of the file from mediaStart"
      : "the whole file";
  return { ...told(name, frames, why), mediaStart };
}

/** Applies a batch atomically: the first failure throws with its command index. */
export function applyAll(
  timeline: Timeline,
  commands: readonly Command[],
  {
    ripples = [],
    allRipples = [],
    composition = "index.html",
    clipboards = new Map(),
    onApply,
    onSkip = () => {},
    onNotice = () => {},
    joinSourceRefusal,
    canRejoin,
    onRippleCut,
    onRippleGap,
    onRippleShorten,
    rippleTakes = new Set(),
    onCreate = () => {},
    mediaLengths = new Map(),
    videoRanges,
    sceneLengths = new Map(),
    silentMedia = new Set(),
    mediaRates = new Map(),
    mediaFiles,
    mediaSizes,
    frameSize,
    newId = randomClipId,
    retired = new Set(),
  }: ApplyOptions = {},
): Timeline {
  const origins = new Map<string, ClipOrigin>();
  const batch: Batch = {
    ripples,
    allRipples,
    composition,
    clipboards,
    reserved: usedNames(timeline, retired),
    retired,
    onSkip,
    onNotice,
    joinSourceRefusal,
    canRejoin,
    onRippleCut,
    onRippleGap,
    onRippleShorten,
    rippleTakes,
    mediaLengths,
    videoRanges,
    sceneLengths,
    silentMedia,
    mediaRates,
    mediaFiles,
    mediaSizes,
    frameSize,
    newId,
    onCreate: (id, origin) => {
      // A copy of a clip made earlier in the batch copies that clip's own origin.
      const resolved =
        ("copyOf" in origin && origins.get(origin.copyOf)) || origin;
      origins.set(id, resolved);
      onCreate(id, resolved);
    },
  };
  // Footage already records its source offset. Keep those clip objects and their cached timing.
  const observed =
    onApply && timeline.clips.some((clip) => clip.mediaStart === null)
      ? {
          ...timeline,
          clips: timeline.clips.map((clip) =>
            clip.mediaStart === null ? { ...clip, [animationSource]: 0 } : clip,
          ),
        }
      : timeline;
  const result = commands.reduce((current, command, index) => {
    try {
      const next = applyIn(current, command, batch);
      onApply?.(current, next, command);
      return next;
    } catch (error) {
      if (!(error instanceof TimelineError)) throw error;
      throw new TimelineError(
        error.code,
        `Command ${index + 1} (${command.type}): ${error.message}`,
        index,
        error.track,
        error.reason,
        error.clipIds,
      );
    }
  }, observed);
  if (result === observed) return timeline;
  // A roll trims both sides of a cut in turn, so transitions are settled once the batch is done.
  const fitted = settleTaken(updateVersionFits(fitEdges(result)));
  if (observed === timeline) return fitted;
  return {
    ...fitted,
    clips: fitted.clips.map((clip: ObservedClip) => {
      if (clip[animationSource] === undefined) return clip;
      const { [animationSource]: _offset, ...written } = clip;
      return written;
    }),
  };
}

function assertManualPlacement(clip: Clip) {
  if (clip.scene || clip.sceneSteps)
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} is placed by its scene. Set the scene to None to place it by hand.`,
    );
}

/** Audio clips belong on audio tracks and everything else on video tracks. */
function assertTrackKind(
  kind: Clip["kind"],
  track: Pick<Track, "index" | "kind"> | undefined,
  name: string,
) {
  if (!track || (track.kind === "audio") === isAudioKind(kind)) return;
  throw new TimelineError(
    "track_kind",
    `Clip ${name} is ${isAudioKind(kind) ? "audio" : "picture"} and track ${track.index} is ${track.kind === "audio" ? "an" : "a"} ${track.kind} track.`,
  );
}

/** The clip with each scene change on the frame that now shows its source, after a speed change. */
function scenesOnSource(clip: Clip, retimed: Clip, fps: Fps): Clip {
  if (!clip.sceneSteps) return retimed;
  const before = resolveClip(clip, fps);
  const after = resolveClip(retimed, fps);
  return {
    ...retimed,
    sceneSteps: retimeScenes(
      clip.sceneSteps,
      (frame) =>
        Number(
          firstFrame(
            positionAtSource(
              after,
              sourceAt(before, frames(clip.start + frame, fps)),
            ),
            fps,
          ),
        ) - retimed.start,
    ),
  };
}

/** A clip on a new speed ramp, with its volume points, effect automation, keyframes and scenes still on the footage. */
function rampedOnSource(clip: Clip, ramped: Clip, fps: Fps): Clip {
  const before = resolveClip(clip, fps);
  const after = resolveClip(ramped, fps);
  const start = frameTime(clip.start, fps);
  const moved = (seconds: number) =>
    secondsAtSource(
      after,
      sourceSeconds(
        sourceAt(before, micros(Math.round((start + seconds) * 1e6))),
      ),
    ) - start;
  return scenesOnSource(
    clip,
    {
      ...ramped,
      automation: retimeAutomation(ramped.automation, moved),
      keyframes: retimeKeyframes(
        clip.keyframes,
        (frame) => (moved(frameTime(frame, fps)) * fps.num) / fps.den,
      ),
    },
    fps,
  );
}

/** The edit that fades this clip's picture. */
function pictureFadeAdvice(clip: Clip) {
  if (clip.title) return "Set the title's entrance and exit";
  if (clip.region) return "Set its effect's in and out with setClip.region";
  if (clip.adjustment) return "Trim the layer to change when its grade shows";
  if (takesPictureFade(clip))
    return "Use pictureFadeIn and pictureFadeOut to fade the picture";
  return "Use opacity keyframes to fade the picture";
}

function refuseSilentFade(
  clip: Clip,
  fades: { fadeIn?: number; fadeOut?: number },
) {
  if ((fades.fadeIn || fades.fadeOut) && !takesFade(clip))
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} has no sound to fade. ${pictureFadeAdvice(clip)}.`,
    );
}

/** A clip with the picture fades a command names, each as long as it asks or refused. */
function editPictureFades(clip: Clip, command: ClipChanges): Clip {
  const { pictureFadeIn, pictureFadeOut } = command;
  if (pictureFadeIn === undefined && pictureFadeOut === undefined) return clip;
  if ((pictureFadeIn || pictureFadeOut) && !takesPictureFade(clip))
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} takes no picture fade. ${isAudioKind(clip.kind) ? "Fade its sound with fadeIn and fadeOut" : pictureFadeAdvice(clip)}.`,
    );
  const faded = withPictureFades(
    clip,
    pictureFadeIn ?? clip.pictureFadeIn,
    pictureFadeOut ?? clip.pictureFadeOut,
  );
  for (const [edge, frames, transition] of [
    ["in", pictureFadeIn, clip.transitionIn],
    ["out", pictureFadeOut, clip.transitionOut],
  ] as const) {
    if (!frames) continue;
    if (transition)
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} has a transition on that edge, which fades it. Change the transition instead.`,
      );
    const room = pictureFadeRoom(faded, edge);
    if (frames > room)
      throw new TimelineError(
        "out_of_bounds",
        room > 0
          ? `Only ${frameCount(room)} of ${clipName(clip)} can fade ${edge} beside its other edge.`
          : `${clipName(clip)} has no frames left to fade ${edge} beside its other edge.`,
      );
  }
  return faded;
}

function editClip(clip: Clip, command: ClipChanges, fps: Fps): Clip {
  const transform = hasTransformEdit(command);
  const animatedTransform =
    command.keyframes &&
    (command.keyframes.position ||
      command.keyframes.scale ||
      command.keyframes.rotation ||
      command.keyframes.crop);
  if (
    isAudioKind(clip.kind) &&
    (command.x !== undefined ||
      command.y !== undefined ||
      transform ||
      command.keyframes)
  )
    throw new TimelineError(
      "unsupported",
      `Audio clips have no ${transform ? "transform" : "position"}.`,
    );
  if (
    command.x !== undefined ||
    command.y !== undefined ||
    command.enabled !== undefined ||
    command.scale !== undefined ||
    command.scaleX !== undefined ||
    command.scaleY !== undefined ||
    command.crop !== undefined ||
    command.keyframes?.position ||
    command.keyframes?.scale ||
    command.keyframes?.rotation ||
    command.keyframes?.crop ||
    command.style?.width !== undefined ||
    command.style?.height !== undefined ||
    command.style?.objectFit !== undefined
  )
    assertManualPlacement(clip);
  if ((transform || animatedTransform) && clip.sourceRestrictions?.transform)
    throw new TimelineError("unsupported", clip.sourceRestrictions.transform);
  const tracks = tracksOf(clip);
  // Scale and rotation keyframes keep the position in keyframes too (see `settle`).
  const keyed = (
    [
      ["position", command.x !== undefined || command.y !== undefined],
      [
        "scale",
        command.scale !== undefined ||
          command.scaleX !== undefined ||
          command.scaleY !== undefined,
      ],
      ["rotation", command.rotation !== undefined],
      ["crop", command.crop !== undefined],
      ["opacity", command.opacity !== undefined],
    ] as const
  ).find(
    ([property, edited]) =>
      edited &&
      (tracks[property] ||
        (property === "position" && (tracks.scale || tracks.rotation))),
  );
  if (keyed && command.keyframes === undefined)
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} animates its ${keyed[0]} with keyframes. Change it with setKeyframe, or remove its keyframes first.`,
    );
  if (command.text !== undefined) {
    if (clip.text === null)
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} has no text to edit.`,
      );
    if (clip.sourceRestrictions?.text)
      throw new TimelineError("unsupported", clip.sourceRestrictions.text);
  }
  if (command.title !== undefined && clip.title === null)
    throw new TimelineError(
      "unsupported",
      clip.sourceRestrictions?.title ??
        `${clipName(clip)} is not a Cutroom title.`,
    );
  if (command.style !== undefined) {
    const refused = Object.keys(command.style).find(
      (field) => !takesStyleField(clip.kind, field),
    );
    const refusal = isAudioKind(clip.kind)
      ? "Audio clips have no style."
      : isTitle(clip) &&
          Object.keys(command.style).some((field) => field !== "blend")
        ? `${clipName(clip)} is a Cutroom title. Change its look with setClip.title.`
        : refused === "objectFit"
          ? `${clipName(clip)} is not a video or image, so it has no fit.`
          : refused
            ? `${clipName(clip)} has no words to style; text style needs a text element.`
            : null;
    if (refusal) throw new TimelineError("unsupported", refusal);
  }
  if (clip.adjustment) {
    const refused = (
      [
        ["position", command.x !== undefined || command.y !== undefined],
        ["transform", transform || command.keyframes],
        ["opacity", command.opacity !== undefined],
        ["style", command.style !== undefined],
      ] as const
    ).find(([, edited]) => edited);
    if (refused)
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} is an adjustment layer, which has no ${refused[0]}. Change its effect with setClip.region.`,
      );
  }
  const region =
    command.region === undefined
      ? clip.region
      : regionFor(clip, command.region, fps);
  if (command.grade !== undefined) {
    if (!canHaveGrade(clip.kind, clip.adjustment))
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} has no colour grade.`,
      );
    if (clip.sourceRestrictions?.grade)
      throw new TimelineError("unsupported", clip.sourceRestrictions.grade);
    if (clip.gradeExtras === "lut" && command.grade?.lut !== undefined)
      throw new TimelineError("unsupported", "Edit this LUT in the source.");
  }
  const graded = command.grade && editGrade(clip.grade, command.grade);
  if (graded && "refusal" in graded)
    throw new TimelineError("unsupported", graded.refusal);
  if (command.background !== undefined) {
    if (!canRemoveBackground(clip))
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} has no background to remove. Only video clips do.`,
      );
    if (command.background && !command.background.mode && !clip.background)
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} keeps its background. Set background.mode to "remove" first.`,
      );
  }
  const processes = command.fx !== undefined || command.carve !== undefined;
  if (processes && !clip.hasAudio)
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} has no sound to process.`,
    );
  if (processes && clip.sourceRestrictions?.fx)
    throw new TimelineError("unsupported", clip.sourceRestrictions.fx);
  if (command.automation?.volume.length && !clip.hasAudio)
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} has no sound to automate.`,
    );
  if (
    command.audioMuted !== undefined &&
    (clip.kind !== "video" || !clip.hasAudio)
  )
    throw new TimelineError(
      "unsupported",
      clip.kind === "video"
        ? `${clipName(clip)} has no sound to mute.`
        : "Mute clip audio applies to a video's own sound. Mute an audio clip's track or set its gain instead.",
    );
  for (const [fade, transition] of [
    [command.fadeIn, clip.transitionIn],
    [command.fadeOut, clip.transitionOut],
  ] as const)
    if (fade && transition)
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} has a transition on that edge, which sets its fade. Change the transition instead.`,
      );
  refuseSilentFade(clip, command);
  const fadeIn = command.fadeIn ?? clip.fadeIn;
  const fadeOut = command.fadeOut ?? clip.fadeOut;
  const fx = command.fx ? buildFxChain(clip.fx, command.fx) : clip.fx;
  const replaced = clip.fx.filter(
    (node) =>
      (command.carve && node.carve) ||
      !fx.some(({ id, type }) => id === node.id && type === node.type),
  );
  const edited = {
    ...clip,
    fadeIn,
    fadeOut,
    ...(command.label !== undefined && { label: command.label }),
    ...(command.volume !== undefined && { volume: command.volume }),
    fx: command.carve ? carveChain(fx, command.carve.bands) : fx,
    ...(command.carve && {
      carve: {
        sources: command.carve.sources,
        strength: command.carve.strength,
        enabled: true,
      },
    }),
    // A replaced effect's lanes go, so a new one minted with its id starts static.
    automation: withoutFxLanes(
      command.automation === undefined
        ? clip.automation
        : command.automation
          ? withVolumePoints(clip.automation, command.automation.volume, fps)
          : clearAudioAutomation(clip.automation),
      new Set(replaced.map(({ id }) => id)),
    ),
    ...(command.x !== undefined && { x: command.x }),
    ...(command.y !== undefined && { y: command.y }),
    ...(transform && editTransform(clip, command)),
    ...(command.text !== undefined && {
      text: command.text,
      textPreview: firstTextLine(command.text),
    }),
    ...(command.opacity !== undefined && {
      opacity: command.opacity,
    }),
    ...(command.title !== undefined &&
      clip.title && {
        title: editTitle(clip.title, command.title),
      }),
    ...(command.style !== undefined && {
      style: editStyle(clip.style, command.style),
    }),
    ...(command.grade !== undefined && {
      grade: graded
        ? graded.grade
        : clip.gradeExtras && clip.grade?.lut
          ? { lut: clip.grade.lut }
          : null,
      gradeFrom: undefined,
    }),
    ...(command.background !== undefined && {
      background: editBackground(clip.background, command.background),
    }),
    ...(command.enabled !== undefined && {
      enabled: command.enabled,
    }),
    region,
  };
  if (command.audioMuted) edited.audioMuted = true;
  if (command.audioMuted === false) delete edited.audioMuted;
  const faded = editPictureFades(edited, command);
  return command.keyframes === undefined
    ? faded
    : replaceKeyframes(faded, command.keyframes);
}

function retimeGroup(
  target: Clip,
  targets: readonly Clip[],
  command: Pick<
    Extract<Command, { type: "setTiming" }>,
    "playbackRate" | "mediaStart"
  >,
  fps: Fps,
) {
  for (const clip of targets) {
    if (clip.mediaStart === null)
      throw new TimelineError(
        "unsupported",
        `Clip ${clip.id} has no source timing.`,
      );
    if (command.playbackRate !== undefined && readClipSource(clip).lane)
      throw new TimelineError(
        "unsupported",
        `Clip ${clip.id} has a speed ramp. Change it with setSpeed.`,
      );
    if (
      takesSpeed(clip) ||
      command.playbackRate === undefined ||
      command.playbackRate === clip.playbackRate
    )
      continue;
    if (command.playbackRate !== 1) throw compositionSpeed(clip);
    // A reset that shortens the clip would ripple-cut what plays beside it.
    if (clip.playbackRate < 1)
      throw new TimelineError(
        "unsupported",
        `Resetting composition ${clip.id} to 100% would shorten it and cut the clips beside it. Trim it to the length you want instead.`,
      );
  }
  const groupStart = Math.min(...targets.map(({ start }) => start));
  const rate = command.playbackRate ?? target.playbackRate;
  const startFor = (clip: Clip) =>
    targets.length === 1 ||
    command.playbackRate === undefined ||
    command.playbackRate === clip.playbackRate
      ? clip.start
      : groupStart +
        Math.max(
          0,
          retimedFrames(
            clip.start - groupStart,
            clip.playbackRate,
            command.playbackRate,
            clip.speedSpan?.phase ?? 0,
          ),
        );
  const selected = readClipSource(target);
  const selectedStart = frames(target.start, fps);
  const previousMap = selected.lane
    ? null
    : decode(selected.stored, target.playbackRate, selectedStart, fps);
  const anchor = frames(
    command.playbackRate !== undefined && command.mediaStart === undefined
      ? groupStart
      : startFor(target),
    fps,
  );
  const editedMap =
    previousMap &&
    decode(
      command.mediaStart === undefined
        ? encode(previousMap, target.playbackRate, anchor, fps)
        : { mediaStart: Number(attrMicros(command.mediaStart)) },
      rate,
      anchor,
      fps,
    );
  const sourceShift =
    command.mediaStart === undefined
      ? 0
      : command.mediaStart - target.mediaStart!;
  return new Map(
    targets.map((clip) => {
      const playbackRate = command.playbackRate ?? clip.playbackRate;
      const speedChanged = playbackRate !== clip.playbackRate;
      const head = clip.start - groupStart;
      const span = clip.speedSpan ?? {
        frames: clip.duration,
        rate: clip.playbackRate,
        phase: 0,
      };
      const phase = targets.length === 1 ? 0 : span.phase;
      const source = readClipSource(clip);
      const current =
        previousMap && !source.lane && clip.playbackRate === target.playbackRate
          ? clip === target
            ? previousMap
            : decode(
                source.stored,
                clip.playbackRate,
                frames(clip.start, fps),
                fps,
              )
          : null;
      const sharesMap =
        current &&
        previousMap &&
        current.c === previousMap.c &&
        current.zero === previousMap.zero;
      // Independently aligned partners keep their phase when their head rounds to a frame.
      const oldOffset = frameTime(head, fps) * clip.playbackRate;
      const mediaStart = clip.mediaStart! + sourceShift;
      let start = startFor(clip);
      let rounding =
        frameTime(start - groupStart, fps) * playbackRate - oldOffset;
      if (
        speedChanged &&
        !sharesMap &&
        mediaStart >= 0 &&
        round6(mediaStart + rounding) < 0
      ) {
        // Use the first feasible frame when rounding down would need media before source zero.
        start += Math.ceil(
          -(mediaStart + rounding) / frameTime(1, fps) / playbackRate,
        );
        rounding =
          frameTime(start - groupStart, fps) * playbackRate - oldOffset;
      }
      const duration = speedChanged
        ? Math.max(
            1,
            groupStart +
              retimedFrames(
                head,
                clip.playbackRate,
                playbackRate,
                phase,
                span,
              ) -
              start,
          )
        : clip.duration;
      const timing =
        sharesMap && editedMap
          ? writeClipSource(
              source,
              encode(editedMap, rate, frames(start, fps), fps),
            )
          : retimeClipSource(
              {
                ...clip,
                mediaStart: mediaStart + rounding,
                playbackRate,
              },
              start,
              fps,
            );
      const resized = {
        ...clip,
        start,
        duration,
        playbackRate,
        ...timing,
        ...(clip.versions && {
          versions: shownVersionAt(clip, timing.mediaStart, fps),
        }),
        ...(speedChanged && {
          speedSpan: {
            ...span,
            phase: round6(
              phase +
                head * clip.playbackRate -
                (start - groupStart) * playbackRate,
            ),
          },
        }),
      };
      // A rounded duration can overrun the source by one frame.
      if (speedChanged && duration > 1 && framesAfterOut(resized, fps) === -1)
        resized.duration -= 1;
      if (speedChanged && takesSpeed(clip)) {
        const scale = clip.playbackRate / playbackRate;
        // A partner's start rounds to a frame, which moves its in-point under the points.
        const by = (mediaStart - resized.mediaStart!) / playbackRate;
        resized.automation = retimeAutomation(
          clip.automation,
          (seconds) => seconds * scale + by,
        );
        resized.keyframes = retimeKeyframes(
          clip.keyframes,
          (frame) => frame * scale + (by * fps.num) / fps.den,
        );
      }
      return [
        clip.id,
        speedChanged ? scenesOnSource(clip, resized, fps) : resized,
      ] as const;
    }),
  );
}

// On an interview cut as consecutive shots, a speed change moves every later shot
// by the same amount. Carry the offset forward once. Overlays and offset partners
// still need the individual ripple edits to decide what gets split.
function retimeSequence(
  timeline: Timeline,
  selected: ReadonlyMap<string | Clip, Clip>,
  playbackRate: number,
  batch: Batch,
): Timeline | undefined {
  if (
    timeline.tracks.some(
      (track) => track.locked || !track.syncLock || !track.enabled,
    )
  )
    return;
  const groups = new Map<string | Clip, Clip[]>();
  const occupied = new Set<number>();
  for (const clip of timeline.clips) {
    if (clip.startRef) return;
    occupied.add(clip.track);
    const key = clip.link ?? clip;
    const group = groups.get(key);
    if (group) group.push(clip);
    else groups.set(key, [clip]);
  }
  const sequence = [...groups.values()].sort(
    (a, b) => a[0]!.start - b[0]!.start,
  );
  const order = selected.values();
  let end = 0;
  for (const group of sequence) {
    const first = group[0]!;
    if (
      first.start < end ||
      group.some(
        (clip) =>
          clip.start !== first.start ||
          clip.duration !== first.duration ||
          clip.playbackRate !== first.playbackRate ||
          clip.scene ||
          clip.sceneSteps,
      )
    )
      return;
    const target = selected.get(first.link ?? first);
    if (
      target &&
      (group.length !== occupied.size ||
        order.next().value !== target ||
        !group.some((clip) => clip.kind === "video" && clip.enabled))
    )
      return;
    end = clipEnd(first);
  }
  if (timeline.duration < end) return;
  let shift = 0;
  const result = new Map<string, Clip>();
  for (const group of sequence) {
    const first = group[0]!;
    const target = selected.get(first.link ?? first);
    const placed = shift
      ? group.map((c) => ({ ...c, start: c.start + shift }))
      : group;
    if (!target) {
      for (const clip of placed) result.set(clip.id, clip);
      continue;
    }
    const at = placed[group.indexOf(target)]!;
    const retimed = retimeGroup(at, placed, { playbackRate }, timeline.fps);
    const change = Math.max(
      ...placed.map((clip) => retimed.get(clip.id)!.duration - clip.duration),
    );
    for (const clip of retimed.values()) result.set(clip.id, clip);
    if (change) {
      batch.ripples.push({ at: clipEnd(at) + Math.min(0, change), change });
      shift += change;
    }
  }
  return {
    ...timeline,
    clips: timeline.clips.map((clip) => result.get(clip.id)!),
  };
}

function run(
  timeline: Timeline,
  command: Exclude<Command, { type: "setPlaybackRate" }>,
  batch: Batch,
  state?: BatchState,
): Timeline {
  const { clips, fps } = timeline;
  const { reserved: taken } = batch;
  // Sync checks compare each surviving piece with its source in this command's input.
  const copies = new Map<string, string>();
  const onCreate: OnCreate = (id, origin) => {
    if ("copyOf" in origin)
      copies.set(id, copies.get(origin.copyOf) ?? origin.copyOf);
    batch.onCreate(id, origin);
  };
  const trackAt = state
    ? (index: number) => state.trackByIndex.get(index)
    : (index: number) => timeline.tracks.find((track) => track.index === index);
  const byId = state
    ? state.byId
    : new Map(clips.map((clip) => [clip.id, clip]));
  const find = (id: string) => {
    const clip = byId.get(id);
    if (!clip) throw new TimelineError("not_found", `No clip has id ${id}.`);
    return clip;
  };
  // Ids the command names for the pieces it cuts, by the clip each is cut from, in cutting order.
  const rawSupplied =
    command.type === "paste" ||
    command.type === "freeze" ||
    command.type === "split" ||
    command.type === "insert" ||
    command.type === "trim" ||
    command.type === "trimPlayhead" ||
    command.type === "remove" ||
    command.type === "removeRange" ||
    command.type === "removeRanges" ||
    command.type === "move" ||
    command.type === "setScene"
      ? command.ids
      : undefined;
  const supplied = rawSupplied
    ? new Map(
        Object.entries(rawSupplied).map(([from, ids]) => [from, [...ids]]),
      )
    : undefined;
  const claim = (id: string) => {
    if (batch.retired.has(id) && !byId.has(id))
      throw new TimelineError(
        "duplicate_id",
        `Id ${id} was used earlier in this project. Name the clip with an id never used before.`,
      );
    if (taken.has(id))
      throw new TimelineError("duplicate_id", `A clip already has id ${id}.`);
    taken.add(id);
    return id;
  };
  const mint: Minting = {
    taken,
    onCreate,
    name: (base, from) =>
      claim(
        (from === null ? undefined : supplied?.get(from)?.shift()) ??
          batch.newId(base, from, taken),
      ),
  };
  switch (command.type) {
    case "setFormat":
      throw new TimelineError(
        "unsupported",
        "Format changes need the composition source.",
      );
    case "move": {
      const named = new Set(command.clipIds.map(find));
      const lifted = command.trackClipIds
        ? new Set(command.trackClipIds.map(find))
        : named;
      for (const clip of lifted)
        if (!named.has(clip))
          throw new TimelineError(
            "unsupported",
            `Clip ${clip.id} must be named in clipIds to change tracks.`,
          );
      if (command.by === 0 && command.trackBy === 0) return timeline;
      const moving = command.linked
        ? new Set(withPartners(clips, [...named]))
        : named;
      if (command.trackBy !== 0)
        for (const clip of lifted) {
          const index = clip.track + command.trackBy;
          const track = trackAt(index);
          // A move never invents a track; the editor and agents create one first.
          if (!track)
            throw new TimelineError(
              "not_found",
              `Track ${index} does not exist, so ${clip.id} cannot move onto it. To create it, add {"type":"setTrack","index":${index},"kind":"${isAudioKind(clip.kind) ? "audio" : "video"}"} before the move in the same batch.`,
            );
          assertTrackKind(clip.kind, track, clip.id);
        }
      let next = clips.map((clip) =>
        moving.has(clip)
          ? {
              ...clip,
              start: clip.start + command.by,
              track: clip.track + (lifted.has(clip) ? command.trackBy : 0),
            }
          : clip,
      );
      if (command.mode === "overwrite") {
        const fixed = new Set([...moving].map((clip) => clip.id));
        const ranges = new Map<number, [number, number][]>();
        for (const clip of next) {
          if (!fixed.has(clip.id)) continue;
          const old = byId.get(clip.id)!;
          if (clip.start === old.start && clip.track === old.track) continue;
          const track = ranges.get(clip.track) ?? [];
          track.push([clip.start, clipEnd(clip)]);
          ranges.set(clip.track, track);
        }
        for (const [track, spans] of ranges)
          next = clearRanges(
            next,
            new Set([track]),
            mergeRanges(spans),
            fps,
            mint,
            fixed,
          );
      }
      return { ...timeline, clips: next };
    }
    case "trim": {
      const target = find(command.clipId);
      if (command.to < 0 && !(command.ripple && command.edge === "start"))
        throw new TimelineError(
          "out_of_bounds",
          "Only a ripple trim of a clip's start can reach before frame 0.",
        );
      const edge = (clip: Clip) =>
        command.edge === "start" ? clip.start : clipEnd(clip);
      const at = edge(target);
      const delta = command.to - at;
      if (delta === 0) return timeline;
      // A linked group is one unit: every partner's same edge moves by the same delta.
      const members = command.linked ? withPartners(clips, [target]) : [target];
      const ids = new Set(members.map((clip) => clip.id));
      const trimmed = clips.map((clip) => {
        if (!ids.has(clip.id)) return clip;
        if (command.edge === "end")
          return windowClip(
            clip,
            clip.start,
            clipEnd(clip) + delta,
            fps,
            "trim",
          );
        return {
          ...windowClip(clip, clip.start + delta, clipEnd(clip), fps, "trim"),
          start: command.ripple ? clip.start : clip.start + delta,
        };
      });
      if (!command.ripple) return { ...timeline, clips: trimmed };
      const change = command.edge === "start" ? -delta : delta;
      batch.ripples.push({
        at: command.edge === "end" && change < 0 ? command.to : at,
        change,
      });
      const edits = new Map(
        members.map((clip) => [clip.track, { at: edge(clip), change }]),
      );
      return rippleTrim(timeline, trimmed, {
        edge: command.edge,
        at,
        edits,
        targets: [target.track],
        fixed: ids,
        mint,
        copies,
        batch,
      });
    }
    case "trimPlayhead": {
      const named = command.clipIds.map(find);
      const { at, edge, ripple, linked } = command;
      const deltas = new Map<string, number>();
      const linkedStarts = new Map<string, number>();
      for (const clip of named) {
        if (
          at < clip.start ||
          at >= clipEnd(clip) ||
          (edge === "end" && at === clip.start)
        )
          throw new TimelineError(
            "out_of_bounds",
            `The playhead must be inside ${clipName(clip)} to trim its ${edge}.`,
          );
        const delta = at - (edge === "start" ? clip.start : clipEnd(clip));
        if (linked && clip.link !== null) {
          if (ripple && edge === "start") {
            const previous = linkedStarts.get(clip.link);
            if (previous !== undefined && previous !== delta)
              throw new TimelineError(
                "unsupported",
                "Ripple trimming these starts would move linked content by different amounts.",
              );
            linkedStarts.set(clip.link, delta);
          }
          for (const partner of clips)
            if (partner.link === clip.link && !deltas.has(partner.id))
              deltas.set(partner.id, delta);
        }
        deltas.set(clip.id, delta);
      }
      const edits = new Map<number, RippleTrimEdit>();
      const trimmed = new Map<string, Clip>();
      for (const [id, delta] of deltas) {
        const clip = find(id);
        const start = edge === "start" ? clip.start + delta : clip.start;
        const end = edge === "end" ? clipEnd(clip) + delta : clipEnd(clip);
        if (delta) {
          const next = windowClip(clip, start, end, fps, "trim");
          trimmed.set(id, ripple ? { ...next, start: clip.start } : next);
        }
        if (!ripple) continue;
        if (edits.has(clip.track))
          throw new TimelineError(
            "unsupported",
            "Ripple trim needs one edit per affected track.",
          );
        edits.set(clip.track, {
          at: edge === "start" ? clip.start : clipEnd(clip),
          change: edge === "start" ? -delta : delta,
        });
      }
      if (!trimmed.size) return timeline;
      const next = clips.map((clip) => trimmed.get(clip.id) ?? clip);
      const first = named[0]!;
      const primaryAt = edge === "start" ? first.start : clipEnd(first);
      if (ripple) {
        const { change } = edits.get(first.track)!;
        if (change)
          batch.ripples.push({
            at: edge === "start" ? first.start : at,
            change,
          });
      }
      if (!ripple) return { ...timeline, clips: next };
      return rippleTrim(timeline, next, {
        edge,
        at: primaryAt,
        edits,
        targets: named.map((clip) => clip.track),
        fixed: new Set(deltas.keys()),
        mint,
        copies,
        batch,
      });
    }
    case "roll":
    case "swap": {
      const from = find(command.from);
      const to = find(command.to);
      if (from.track !== to.track || clipEnd(from) !== to.start)
        throw new TimelineError(
          "unsupported",
          "The two clips must meet on the same track.",
        );
      const outgoing = new Set(
        command.linked ? withPartners(clips, [from]) : [from],
      );
      const incoming = new Set(
        command.linked ? withPartners(clips, [to]) : [to],
      );
      if ([...outgoing].some((clip) => incoming.has(clip)))
        throw new TimelineError(
          "unsupported",
          "The two clips belong to the same linked group.",
        );
      if (command.type === "swap") {
        if (
          [...outgoing, ...incoming].some(
            (clip) => clip.transitionIn || clip.transitionOut,
          )
        )
          throw new TimelineError(
            "unsupported",
            "Remove the transitions touching the clips before swapping them.",
          );
        return {
          ...timeline,
          clips: clips.map((clip) =>
            outgoing.has(clip)
              ? { ...clip, start: clip.start + to.duration }
              : incoming.has(clip)
                ? { ...clip, start: clip.start - from.duration }
                : clip,
          ),
        };
      }
      const { by } = command;
      if (!by) return timeline;
      return {
        ...timeline,
        clips: clips.map((clip) =>
          outgoing.has(clip)
            ? windowClip(clip, clip.start, clipEnd(clip) + by, fps, "trim")
            : incoming.has(clip)
              ? windowClip(clip, clip.start + by, clipEnd(clip), fps, "trim")
              : clip,
        ),
      };
    }
    case "split": {
      const { at } = command;
      const spans = (clip: Clip) => clip.start < at && at < clipEnd(clip);
      let selected: Clip[];
      if (command.clipIds) {
        selected = command.clipIds.map(find);
        const outside = selected.find((clip) => !spans(clip));
        if (outside)
          throw new TimelineError(
            "out_of_bounds",
            `Clip ${outside.id} does not span frame ${at}.`,
          );
      } else {
        const tracks = rangeTracks(timeline, false);
        selected = clips.filter(
          (clip) => tracks.has(clip.track) && spans(clip),
        );
      }
      const targets = withPartners(clips, selected).filter(spans);
      if (!targets.length)
        throw new TimelineError(
          "nothing_to_split",
          `No clip on an unlocked auto-select track spans frame ${at}.`,
        );
      const skipped = skipAutoClips(
        clips,
        new Map(
          targets.flatMap((clip) =>
            clip.sourceRestrictions?.split
              ? [
                  [
                    clip,
                    splitRefused(clip, clip.sourceRestrictions.split),
                  ] as const,
                ]
              : [],
          ),
        ),
        command.clipIds && !command.autoSelect
          ? new Set(targets.map((clip) => clip.id))
          : new Set(),
        batch.onSkip,
      );
      return {
        ...timeline,
        clips: splitClips(
          clips,
          targets.filter((clip) => !skipped.has(clip.id)),
          at,
          fps,
          mint,
          { trackAt },
        ),
      };
    }
    case "freeze": {
      const { at } = command;
      const video = find(command.clipId);
      const { src, mediaStart } = video;
      const media = src && localMediaPath(batch.composition, src);
      if (video.kind !== "video" || !src || !media || mediaStart === null)
        throw new TimelineError(
          "unsupported",
          "Select a clip with a local video source.",
        );
      const replace = command.mode === "replace";
      if (
        at < video.start ||
        (!replace && at === video.start) ||
        at >= clipEnd(video)
      )
        throw new TimelineError(
          "out_of_bounds",
          "Move the playhead inside the video clip to freeze a frame.",
        );
      const linked = withPartners(clips, [video]);
      const spans = (clip: Clip) => clip.start < at && at < clipEnd(clip);
      if (replace && video.sourceRestrictions?.remove)
        throw new TimelineError("unsupported", video.sourceRestrictions.remove);
      const duration = replace
        ? video.duration
        : Math.max(1, Math.round((2 * fps.num) / fps.den));
      const id = command.id ? claim(command.id) : mint.name("freeze", null);
      const path = `${FREEZE_DIR}/${id}.png`;
      const sourceTime = sourceAt(resolveClip(video, fps), frames(at, fps));
      onCreate(id, {
        freeze: {
          clipId: video.id,
          src,
          media,
          path,
          time: sourceTime,
        },
      });
      const transform = replace
        ? video
        : holdKeyframes(video, at - video.start);
      const image: Clip = {
        id,
        track: video.track,
        kind: "image",
        start: replace ? video.start : at,
        duration,
        mediaStart: null,
        playbackRate: 1,
        src: sourceUrl(batch.composition, path),
        sourceDuration: null,
        hasAudio: false,
        link: replace ? video.link : null,
        label: "Freeze",
        volume: null,
        opacity: transform.opacity,
        x: transform.x,
        y: transform.y,
        scaleX: transform.scaleX,
        scaleY: transform.scaleY,
        rotation: transform.rotation,
        crop: transform.crop,
        keyframes: replace ? video.keyframes : null,
        text: null,
        title: null,
        region:
          replace || !video.region
            ? shownRegion(video)
            : { ...video.region, in: 0, out: 0, zoomWindow: undefined },
        adjustment: false,
        style: video.style,
        ...(video.variableBindings && {
          variableBindings: video.variableBindings,
        }),
        fadeIn: replace ? video.fadeIn : 0,
        fadeOut: replace ? video.fadeOut : 0,
        ...(replace && {
          pictureFadeIn: video.pictureFadeIn,
          pictureFadeOut: video.pictureFadeOut,
        }),
        transitionIn: replace ? video.transitionIn : null,
        transitionOut: replace ? video.transitionOut : null,
        automation: null,
        fx: [],
        carve: null,
        // The still is the source's frame, so the same grade draws it as the clip showed it.
        grade: video.grade,
        ...(video.gradeExtras && { gradeExtras: video.gradeExtras }),
        background: null,
        enabled: video.enabled,
        startRef: replace ? video.startRef : null,
      };
      if (replace)
        return {
          ...timeline,
          clips: clips.map((clip) => (clip === video ? image : clip)),
        };
      const own = linked.map((clip) => clip.track);
      const report = rippleObserver(timeline, own, batch.onRippleCut);
      const tracks = rippleTracks(timeline, [video.track]);
      const cutting = withPartners(
        clips,
        clips.filter((clip) => tracks.has(clip.track) && spans(clip)),
      ).filter(spans);
      for (const clip of cutting)
        if (clip.sourceRestrictions?.split) refuseRippleCut(clip, timeline);
      if (report)
        for (const track of new Set(cutting.map((clip) => clip.track)))
          report(track, 0);
      const cut = splitClips(clips, cutting, at, fps, mint);
      const next = shiftAfter(cut, tracks, () => at, duration);
      batch.ripples.push({ at, change: duration });
      assertRippleSync(timeline, next, tracks, copies);
      return {
        ...timeline,
        clips: [...next, image],
      };
    }
    case "remove": {
      const named = command.clipIds.map(find);
      const removing = withPartners(clips, named);
      for (const clip of removing)
        if (clip.sourceRestrictions?.remove)
          throw new TimelineError(
            "unsupported",
            clip.sourceRestrictions.remove,
          );
      const ids = new Set(removing.map((clip) => clip.id));
      const remaining = clips.filter((clip) => !ids.has(clip.id));
      if (!command.ripple) return { ...timeline, clips: remaining };
      const tracks = rippleTracks(
        timeline,
        named.map((clip) => clip.track),
      );
      const ranges = mergeRanges(
        removing.map((clip) => [clip.start, clipEnd(clip)] as const),
      );
      // A target's own track counts too when closing the time cuts another clip on it.
      const report = rippleObserver(timeline, [], batch.onRippleCut);
      // Close the selected intervals once on every participating track. Working right to left
      // keeps earlier ranges in the original timeline's coordinates.
      const whole = new Map<number, Clip[]>();
      const reachedByRange = collectReachedByRange(clips, tracks, ranges);
      for (let i = ranges.length - 1; i >= 0; i--) {
        const [from, to] = ranges[i]!;
        // Linked partners leave with their targets; only other clips count as cuts.
        reportRemovedTime(
          reachedByRange[i]!,
          tracks,
          () => from,
          to - from,
          report,
          ids,
          whole,
        );
      }
      const next = removeTimes(remaining, tracks, ranges, timeline, mint);
      for (const [from, to] of ranges.toReversed())
        batch.ripples.push({ at: from, change: from - to });
      assertRippleSync(timeline, next, tracks, copies);
      refuseWholeRemovals(
        timeline,
        whole,
        "remove",
        longSelected(clips, named, whole),
      );
      return { ...timeline, clips: next };
    }
    case "removeRange":
    case "removeRanges": {
      const marked =
        command.type === "removeRange" ? [command] : command.ranges;
      if (marked.some(({ from, to }) => to <= from))
        throw new TimelineError(
          "out_of_bounds",
          "The range must end after it starts.",
        );
      // Every range is in the timeline's frames before the edit; the last is taken first.
      const ranges = mergeRanges(
        marked.map(({ from, to }) => [from, to] as const),
      );
      const tracks = rangeTracks(timeline, command.ripple);
      const shortened = new Map<number, Set<string>>();
      const shortening: RangeShortening | undefined =
        command.ripple &&
        command.type === "removeRanges" &&
        command.shortenThrough
          ? {
              ids: new Set(command.shortenThrough),
              report: (from, clip) => {
                shortened.set(
                  from,
                  (shortened.get(from) ?? new Set()).add(clip.id),
                );
                batch.onRippleShorten?.(clip);
              },
            }
          : undefined;
      const next = command.ripple
        ? removeTimes(clips, tracks, ranges, timeline, mint, shortening)
        : undefined;
      const reachedByRange = collectReachedByRange(clips, tracks, ranges);
      let linksByLink: Map<string, { clip: Clip; index: number }[]> | undefined;
      const getLinksByLink = () => {
        if (!linksByLink) {
          linksByLink = new Map();
          for (let index = 0; index < clips.length; index++) {
            const clip = clips[index]!;
            if (!clip.link) continue;
            const group = linksByLink.get(clip.link);
            if (group) group.push({ clip, index });
            else linksByLink.set(clip.link, [{ clip, index }]);
          }
        }
        return linksByLink;
      };
      const cut: Clip[] = [];
      const whole = new Map<number, Clip[]>();
      for (let i = ranges.length - 1; i >= 0; i--) {
        const [from, to] = ranges[i]!;
        const reached = reachedByRange[i]!;
        if (!reached.length) continue;
        // A range edit is aimed at the picture: the lowest video track it cuts, with its linked
        // sound, or the lowest track it cuts when it cuts no picture. Every other track it cuts
        // is reported, whether the range is lifted or rippled.
        cut.push(...reached);
        let report: ReportCut | undefined;
        if (batch.onRippleCut) {
          let aimedVideo = Infinity;
          let aimedAny = Infinity;
          for (const clip of reached) {
            if (clip.track < aimedAny) aimedAny = clip.track;
            if (
              clip.track < aimedVideo &&
              trackAt(clip.track)?.kind === "video"
            )
              aimedVideo = clip.track;
          }
          const aimed = aimedVideo < Infinity ? aimedVideo : aimedAny;
          const ownTracks: number[] = [];
          const seenLinks = new Set<string>();
          const byLink = getLinksByLink();
          for (const clip of reached) {
            if (clip.track !== aimed) continue;
            ownTracks.push(clip.track);
            if (clip.link && !seenLinks.has(clip.link)) {
              seenLinks.add(clip.link);
              for (const entry of byLink.get(clip.link) ?? [])
                ownTracks.push(entry.clip.track);
            }
          }
          report = rippleObserver(timeline, ownTracks, batch.onRippleCut);
        }
        if (!command.ripple) {
          let protectedPartner: Clip | undefined;
          let protectedIndex = Infinity;
          const seenLinks = new Set<string>();
          const byLink = getLinksByLink();
          for (const clip of reached) {
            if (!clip.link || seenLinks.has(clip.link)) continue;
            seenLinks.add(clip.link);
            for (const entry of byLink.get(clip.link) ?? []) {
              if (
                !tracks.has(entry.clip.track) &&
                entry.index < protectedIndex
              ) {
                protectedIndex = entry.index;
                protectedPartner = entry.clip;
              }
            }
          }
          if (protectedPartner) {
            const { track } = protectedPartner;
            const locked = trackAt(track)?.locked;
            throw new TimelineError(
              locked ? "locked" : "unsupported",
              `Can't lift the range while linked clip ${protectedPartner.id} is on ${locked ? "locked" : "auto-select-off"} track ${trackLabel(timeline, track)}.`,
            );
          }
          for (const clip of reached) {
            const reason =
              clip.start < from && clipEnd(clip) > to
                ? clip.sourceRestrictions?.split
                : clip.start >= from && clipEnd(clip) <= to
                  ? clip.sourceRestrictions?.remove
                  : undefined;
            if (reason) refuseRippleCut(clip, timeline, "lift");
          }
        }
        reportRemovedTime(
          reached,
          tracks,
          () => from,
          to - from,
          report,
          shortened.get(from),
          whole,
        );
      }
      if (!next)
        return {
          ...timeline,
          clips: clearRanges(clips, tracks, ranges, fps, mint),
        };
      for (const [from, to] of ranges.toReversed())
        batch.ripples.push({ at: from, change: from - to });
      assertRippleSync(timeline, next, tracks, copies);
      // The range is what In and Out mark on auto-select tracks; a track that only follows
      // through sync lock keeps its whole clips. Lifting is offered only when the lift would run.
      const wholeToRefuse = new Map<number, Clip[]>();
      for (const [index, taken] of whole) {
        if (trackAt(index)?.autoSelect) continue;
        const refused = taken.filter((clip) => !batch.rippleTakes.has(clip.id));
        if (refused.length) wholeToRefuse.set(index, refused);
      }
      if (wholeToRefuse.size) {
        const own = rangeTracks(timeline, false);
        const byLink = getLinksByLink();
        const checkedLinks = new Set<string>();
        let lifts = true;
        for (const clip of cut) {
          if (!own.has(clip.track) || !clip.link || checkedLinks.has(clip.link))
            continue;
          checkedLinks.add(clip.link);
          for (const entry of byLink.get(clip.link) ?? []) {
            if (!own.has(entry.clip.track)) {
              lifts = false;
              break;
            }
          }
          if (!lifts) break;
        }
        refuseWholeRemovals(
          timeline,
          wholeToRefuse,
          lifts ? "range" : "linkedRange",
        );
      }
      return { ...timeline, clips: next };
    }
    case "join": {
      const pairs = throughEdits(
        timeline,
        find(command.from),
        find(command.to),
      );
      for (const [from] of pairs)
        if (trackAt(from.track)?.locked)
          throw new TimelineError(
            "locked",
            `Track ${trackLabel(timeline, from.track)} is locked.`,
          );
      const reason = batch.joinSourceRefusal?.(pairs);
      if (reason) {
        if (!command.skipUnsupportedSource)
          throw new TimelineError("unsupported", reason);
        batch.onNotice(reason);
        return timeline;
      }
      const joined = new Map(
        pairs.map(([from, to]) => [from.id, joinedClip(from, to)]),
      );
      const gone = new Set(pairs.map(([, to]) => to.id));
      return {
        ...timeline,
        clips: clips.flatMap((clip) =>
          gone.has(clip.id) ? [] : [joined.get(clip.id) ?? clip],
        ),
      };
    }
    case "closeGap": {
      const track = trackAt(command.track);
      if (!track)
        throw new TimelineError(
          "not_found",
          `Track ${command.track} does not exist.`,
        );
      const name = trackLabel(timeline, track.index);
      if (track.locked)
        throw new TimelineError("locked", `Track ${name} is locked.`);
      const gap = gapAt(timeline, track.index, command.at);
      if (!gap) {
        const inside = clips.find(
          (clip) =>
            clip.track === track.index &&
            clip.start <= command.at &&
            command.at < clipEnd(clip),
        );
        throw new TimelineError(
          "out_of_bounds",
          inside
            ? `Frame ${command.at} on ${name} is inside ${clipName(inside)}, not a gap.`
            : `Nothing follows frame ${command.at} on ${name}, so there is no gap to close.`,
        );
      }
      const tracks = rippleTracks(timeline, [track.index]);
      // Closing a gap requires that the time is empty on every track it ripples.
      const blocking = clips.find(
        (clip) => tracks.has(clip.track) && fillsGap(clip, gap.from, gap.to),
      );
      if (blocking) {
        const other = trackLabel(timeline, blocking.track);
        throw new TimelineError(
          "unsupported",
          `${clipName(blocking)} on ${other} is in the gap. Turn off sync lock on ${other} to close the gap without it.`,
        );
      }
      const next = removeTime(
        clips,
        tracks,
        () => gap.from,
        gap.to - gap.from,
        timeline,
        mint,
      );
      // Nothing is cut, so every clip keeps its id; linked clips must move by the same amount.
      batch.ripples.push({ at: gap.from, change: gap.from - gap.to });
      const shift = (clip: Clip) => clip.start - byId.get(clip.id)!.start;
      for (const [link, group] of groupClips(next, (clip) => clip.link)) {
        if (link === null) continue;
        const clip = group[0]!;
        const delta = shift(clip);
        const stranded = group.find((other) => shift(other) !== delta);
        if (!stranded) continue;
        const other = trackLabel(timeline, delta ? stranded.track : clip.track);
        throw new TimelineError(
          "unsupported",
          `Linked clips of ${clipName(clip)} on ${other} do not ripple, so closing the gap would put them out of sync. Turn on sync lock on ${other}, or unlink them.`,
        );
      }
      return { ...timeline, clips: next };
    }
    case "closeGaps": {
      const { lane, tracks, ranges } = closableGaps(timeline);
      const next = removeTimes(clips, tracks, ranges, timeline, mint);
      const left = laneGaps(next, lane.index);
      const held = left.length ? gapHolders(timeline, next, tracks, left) : "";
      if (!ranges.length)
        throw new TimelineError(
          left.length ? "unsupported" : "out_of_bounds",
          left.length ? held : "There are no gaps to close.",
        );
      if (held) batch.onNotice(held);
      for (const [from, to] of ranges.toReversed())
        batch.ripples.push({ at: from, change: from - to });
      return { ...timeline, clips: next };
    }
    case "slip":
    case "slipClips": {
      const named =
        command.type === "slip"
          ? [find(command.clipId)]
          : [...new Set(command.clipIds)].map(find);
      const missing = named.find((clip) => clip.mediaStart === null);
      if (missing)
        throw new TimelineError(
          "unsupported",
          `${clipName(missing)} has no source to slip.`,
        );
      if (command.by === 0) return timeline;
      const edit = slipEdit(timeline, named, command.linked);
      const name =
        named.length === 1 ? clipName(named[0]!) : "The selected clips";
      return within(timeline, edit, command, (frames, later) =>
        frames
          ? `${name} can slip at most ${frameCount(frames)} ${later ? "later" : "earlier"} in ${named.length === 1 ? "its source" : "their sources"}`
          : `${name} cannot slip ${later ? "later" : "earlier"}`,
      );
    }
    case "slide": {
      const named = command.clipIds.map(find);
      const edit = slideEdit(timeline, named);
      if (command.by === 0) return timeline;
      const name = clipName(named[0]!);
      return within(timeline, edit, command, (frames, later) =>
        frames
          ? `${name} can slide at most ${frameCount(frames)} ${later ? "later" : "earlier"}`
          : `${name} cannot slide ${later ? "later" : "earlier"}`,
      );
    }
    case "link": {
      const named = [...new Set(command.clipIds)].map(find);
      if (named.length < 2)
        throw new TimelineError(
          "unsupported",
          "Linking takes two or more different clips.",
        );
      const members = withPartners(clips, named);
      const [first] = members;
      if (
        first?.link &&
        members.every((clip) => clip.link === first.link) &&
        members.length ===
          clips.filter((clip) => clip.link === first.link).length
      )
        return timeline;
      const link = uniqueName(taken, "lk", 1);
      const ids = new Set(members.map((clip) => clip.id));
      return {
        ...timeline,
        clips: clips.map((clip) =>
          ids.has(clip.id) ? { ...clip, link } : clip,
        ),
      };
    }
    case "unlink": {
      const named = new Set(command.clipIds.map(find));
      const links = new Set([...named].flatMap((clip) => clip.link ?? []));
      if (!links.size) return timeline;
      // A partner left on its own is unlinked too.
      const left = new Map<string, number>();
      for (const clip of clips)
        if (clip.link && links.has(clip.link) && !named.has(clip))
          left.set(clip.link, (left.get(clip.link) ?? 0) + 1);
      return {
        ...timeline,
        clips: clips.map((clip) =>
          clip.link &&
          links.has(clip.link) &&
          (named.has(clip) || (left.get(clip.link) ?? 0) < 2)
            ? { ...clip, link: null }
            : clip,
        ),
      };
    }
    case "insert": {
      const { track, at, mode } = command;
      const input = {
        ...command.clip,
        ...insertTiming(command.clip, fps, batch),
      };
      if (command.linkedAudio && input.kind !== "video")
        throw new TimelineError(
          "track_kind",
          "Only video can have linked audio.",
        );
      const generated = input.kind === "title" || input.kind === "adjustment";
      const sourceName = generated
        ? null
        : (localMediaPath("index.html", input.src) ?? input.src);
      const fileKind =
        sourceName === null ? undefined : mediaKind(sourceName)?.kind;
      if (
        (input.kind === "image" && fileKind === "video") ||
        (input.kind === "video" && fileKind === "image")
      )
        throw new TimelineError(
          "unsupported",
          `${mediaName(input.src)} is ${fileKind === "video" ? "a video" : "an image"}. Insert it as ${fileKind}.`,
        );
      if (
        (input.kind === "audio" || input.kind === "voiceover") &&
        batch.silentMedia.has(input.src)
      )
        throw new TimelineError(
          "unsupported",
          `${mediaName(input.src)} has no audio Cutroom can read. Choose a recording with sound.`,
        );
      // A file name is quoted so it reads as written, never as a clip id.
      assertTrackKind(
        generated ? "element" : input.kind,
        trackAt(track),
        input.id ?? (sourceName === null ? input.kind : `"${sourceName}"`),
      );
      const id =
        input.id === undefined
          ? mint.name(
              generated ? input.kind : slug(input.src, input.kind),
              null,
            )
          : claim(input.id);
      const end = at + input.duration;
      const separate =
        input.kind === "video" &&
        !input.muted &&
        !batch.silentMedia.has(input.src);
      // A named sound track is edited as the picture's is; left out, the sound is routed to room.
      const soundTrack = separate ? command.linkedAudio?.track : undefined;
      if (soundTrack !== undefined && input.kind === "video")
        assertTrackKind("audio", trackAt(soundTrack), `"${sourceName}" sound`);
      let next = clips;
      if (mode === "overwrite")
        next = clearRange(next, track, at, end, fps, mint);
      if (mode === "insert") {
        const own = soundTrack === undefined ? [track] : [track, soundTrack];
        const tracks = rippleTracks(timeline, own);
        const spans = (clip: Clip) => clip.start < at && at < clipEnd(clip);
        const targets = withPartners(
          next,
          next.filter((clip) => tracks.has(clip.track) && spans(clip)),
        ).filter(spans);
        for (const clip of targets)
          if (clip.sourceRestrictions?.split) refuseRippleCut(clip, timeline);
        const report = rippleObserver(timeline, own, batch.onRippleCut);
        if (report)
          for (const track of new Set(targets.map((clip) => clip.track)))
            report(track, 0);
        next = splitClips(next, targets, at, fps, mint);
        next = shiftAfter(next, tracks, () => at, input.duration);
        batch.ripples.push({ at, change: input.duration });
      }
      /** The new clip with nothing set beyond what the input says. */
      const placed = (fields: Pick<Clip, "kind"> & Partial<Clip>): Clip => ({
        id,
        track,
        start: at,
        duration: input.duration,
        mediaStart: null,
        playbackRate: 1,
        src: null,
        sourceDuration: null,
        hasAudio: false,
        link: null,
        label: input.label ?? null,
        volume: null,
        opacity: null,
        x: null,
        y: null,
        scaleX: null,
        scaleY: null,
        rotation: null,
        crop: null,
        keyframes: null,
        text: null,
        title: null,
        region: null,
        adjustment: false,
        style: {},
        fadeIn: 0,
        fadeOut: 0,
        transitionIn: null,
        transitionOut: null,
        automation: null,
        fx: [],
        carve: null,
        grade: null,
        background: null,
        enabled: true,
        startRef: null,
        ...fields,
      });
      if (input.kind === "title") {
        onCreate(id, { insert: input });
        return {
          ...timeline,
          clips: [
            ...next,
            placed({
              kind: "element",
              textPreview: firstTextLine(input.text),
              text: input.text,
              title: editTitle(defaultTitle(fps, batch.frameSize), input.title),
            }),
          ],
        };
      }
      if (input.kind === "adjustment") {
        const region = input.region;
        onCreate(id, { insert: input });
        return {
          ...timeline,
          clips: [
            ...next,
            placed({
              kind: "element",
              adjustment: true,
              region: region
                ? editRegion(defaultRegion(region.effect, fps), region)
                : null,
            }),
          ],
        };
      }
      // A scene plays its composition from the start, as a fresh host does.
      if (input.kind === "composition") {
        onCreate(id, { insert: input });
        const size = batch.mediaSizes?.get(input.src);
        return {
          ...timeline,
          clips: [
            ...next,
            placed({
              kind: "composition",
              mediaStart: 0,
              src: input.src,
              sceneLength: batch.sceneLengths.get(input.src),
              ...(size && batch.frameSize && fitFrame(size, batch.frameSize)),
            }),
          ],
        };
      }
      const video = separate ? { ...input, muted: true } : input;
      onCreate(id, { insert: video });
      const added = placed({
        kind: input.kind,
        mediaStart: input.kind === "image" ? null : (input.mediaStart ?? 0),
        src: input.src,
        sourceDuration:
          input.kind === "image"
            ? null
            : (batch.mediaLengths.get(input.src) ?? null),
        hasAudio:
          isAudioKind(input.kind) ||
          (input.kind === "video" &&
            !video.muted &&
            !batch.silentMedia.has(input.src)),
        link: separate ? id : null,
        volume: input.volume ?? null,
        // New pictures are placed to fit the frame, as the writer places them.
        style:
          input.kind === "video" || input.kind === "image"
            ? { objectFit: "contain" }
            : {},
      });
      let tracks = timeline.tracks;
      let audio: Clip[] = [];
      if (separate) {
        const audioId =
          command.linkedAudio?.id === undefined
            ? mint.name(`${slug(input.src, "audio")}-audio`, null)
            : claim(command.linkedAudio.id);
        const routed =
          soundTrack === undefined
            ? routePictureSound(
                timeline,
                { clips: next, tracks },
                [added],
                added,
                mode === "overwrite",
                copies,
              )
            : {
                tracks,
                track: soundTrack,
                replaceOn: mode === "overwrite" ? [soundTrack] : [],
                preserve: undefined,
              };
        tracks = routed.tracks;
        for (const index of routed.replaceOn)
          next = clearRange(next, index, at, end, fps, mint, routed.preserve);
        onCreate(audioId, { insert: { ...input, kind: "audio", id: audioId } });
        audio = [
          {
            ...added,
            id: audioId,
            kind: "audio",
            track: routed.track,
            hasAudio: true,
            style: {},
          },
        ];
      }
      return {
        ...timeline,
        tracks,
        clips: [...next, added, ...audio],
      };
    }
    case "paste": {
      const source = batch.clipboards.get(command.clipboardId);
      if (!source?.length)
        throw new TimelineError(
          "not_found",
          "The clip clipboard is unavailable. Copy the clips again.",
        );
      for (const clip of source) {
        if (clip.sourceRestrictions?.copy)
          throw new TimelineError(
            "unsupported",
            `${clipName(clip)} can't be copied. ${clip.sourceRestrictions.copy}`,
          );
        assertTrackKind(clip.kind, trackAt(clip.track), clip.id);
      }
      // Reserve clipboard names too, even when a cut removed their source clips.
      for (const clip of source) {
        taken.add(clip.id);
        if (clip.link) taken.add(clip.link);
      }
      const start = Math.min(...source.map((clip) => clip.start));
      const duration = Math.max(...source.map(clipEnd)) - start;
      const links = new Map<string, string>();
      const added = source.map((clip): Clip => {
        const id = mint.name(clip.id, clip.id);
        if (clip.link && !links.has(clip.link))
          links.set(clip.link, uniqueName(taken, "lk", 1));
        onCreate(id, { clipboardId: command.clipboardId, clipId: clip.id });
        const { authoredAudioGroupId, trackGainWarning, ...copy } = clip;
        const dropGroup =
          authoredAudioGroupId?.startsWith(CUTROOM_AUDIO_GROUP_PREFIX) &&
          !timeline.authoredAudioGroups?.some(
            (group) => group.id === authoredAudioGroupId,
          );
        return {
          ...(dropGroup ? copy : clip),
          id,
          start: command.at + clip.start - start,
          link: clip.link ? links.get(clip.link)! : null,
          startRef: null,
        };
      });
      let next = clips;
      if (command.mode === "overwrite") {
        const pictures = added.filter((clip) => !isAudioKind(clip.kind));
        const sound = added.filter((clip) => isAudioKind(clip.kind));
        const byLink = groupClips(pictures, (picture) => picture.link);
        const placed = [...pictures];
        const linked: { clip: Clip; partners: Clip[] }[] = [];
        for (const clip of sound) {
          const partners = clip.link && byLink.get(clip.link);
          if (partners) linked.push({ clip, partners });
          else placed.push(clip);
        }
        // Keep the pasted group outside the cutter so it cannot erase its own copies.
        const append = command.at >= (state?.contentEnd ?? maxClipEnd(clips));
        if (!append)
          for (const clip of placed)
            next = clearRange(
              next,
              clip.track,
              clip.start,
              clipEnd(clip),
              fps,
              mint,
            );
        // A different composition may not have the picture or standalone audio tracks yet.
        const base = [...next, ...placed];
        let tracks = normalizeTimeline({ ...timeline, clips: base }).tracks;
        // Past the last clip, consecutive linked voices all fit the same free
        // track. Choose it once, still reserving music and respecting locks.
        const first = linked[0];
        if (
          append &&
          first &&
          linked.every(
            ({ clip, partners }, i) =>
              (!i || clip.start >= clipEnd(linked[i - 1]!.clip)) &&
              partners.some((picture) => picture.kind === "video"),
          )
        ) {
          const routed = routePictureSound(
            timeline,
            { clips: base, tracks },
            first.partners,
            first.clip,
            false,
            copies,
          );
          for (const { clip } of linked)
            base.push({ ...clip, track: routed.track });
          return { ...timeline, tracks: routed.tracks, clips: base };
        }
        for (const { clip, partners } of linked) {
          const routed = routePictureSound(
            timeline,
            { clips: [...next, ...placed], tracks },
            partners,
            clip,
            true,
            copies,
          );
          tracks = routed.tracks;
          for (const index of routed.replaceOn)
            next = clearRange(
              next,
              index,
              clip.start,
              clipEnd(clip),
              fps,
              mint,
              routed.preserve,
            );
          placed.push({ ...clip, track: routed.track });
        }
        return { ...timeline, tracks, clips: [...next, ...placed] };
      }
      const own = source.map((clip) => clip.track);
      const tracks = rippleTracks(timeline, own);
      if (command.mode === "restore") {
        const joined = new Map<string, string>();
        next = openTime(
          next,
          tracks,
          () => command.at,
          duration,
          timeline,
          mint,
          new Set(),
          rippleObserver(timeline, own, batch.onRippleCut),
          gapObserver(timeline, own, batch),
          joined,
          batch.canRejoin,
          new Map(),
          new Set(own),
        );
        assertLinksInStep(clips, next, tracks, copies, joined, fps, "paste");
        batch.ripples.push({ at: command.at, change: duration });
        assertRippleSync(timeline, next, tracks, copies);
        return { ...timeline, clips: [...next, ...added] };
      }
      const spans = (clip: Clip) =>
        clip.start < command.at && command.at < clipEnd(clip);
      const targets = withPartners(
        next,
        next.filter((clip) => tracks.has(clip.track) && spans(clip)),
      ).filter(spans);
      for (const clip of targets)
        if (clip.sourceRestrictions?.split) refuseRippleCut(clip, timeline);
      const report = rippleObserver(timeline, own, batch.onRippleCut);
      if (report)
        for (const track of new Set(targets.map((clip) => clip.track)))
          report(track, 0);
      next = splitClips(next, targets, command.at, fps, mint);
      next = shiftAfter(next, tracks, () => command.at, duration);
      batch.ripples.push({ at: command.at, change: duration });
      assertRippleSync(timeline, next, tracks, copies);
      return { ...timeline, clips: [...next, ...added] };
    }
    case "setTransition":
    case "setTransitions": {
      const cuts = command.type === "setTransition" ? [command] : command.cuts;
      const changed = new Map<string, Clip>();
      for (const { from: fromId, to: toId, transition } of cuts) {
        const from = changed.get(fromId) ?? find(fromId);
        const to = changed.get(toId) ?? find(toId);
        if (from.track !== to.track || clipEnd(from) !== to.start)
          throw new TimelineError(
            "unsupported",
            `${clipName(from)} does not end where ${clipName(to)} starts on the same track.`,
          );
        for (const clip of [from, to])
          if (!takesTransition(clip))
            throw new TimelineError(
              "unsupported",
              `Transitions join video, image, audio and composition clips, and ${clipName(clip)} is not one.`,
            );
        const pairs =
          command.type === "setTransition" && command.linked
            ? linkedCuts(clips, from, to)
            : [[from, to] as const];
        for (const [outgoing, incoming] of pairs) {
          if (transition) {
            const room = transitionRoom(
              fps,
              outgoing,
              incoming,
              transition.alignment,
            );
            if (transition.duration > room.frames)
              throw new TimelineError(
                "out_of_bounds",
                room.frames
                  ? `Only ${room.frames} ${room.frames === 1 ? "frame fits" : "frames fit"} at this cut: ${room.reason}.`
                  : `No transition fits at this cut: ${room.reason}.`,
              );
          }
          changed.set(outgoing.id, {
            ...outgoing,
            transitionOut: transition,
            ...(transition && { fadeOut: 0, pictureFadeOut: undefined }),
          });
          changed.set(incoming.id, {
            ...incoming,
            transitionIn: transition,
            ...(transition && { fadeIn: 0, pictureFadeIn: undefined }),
          });
        }
      }
      for (const fade of command.type === "setTransitions"
        ? command.fades
        : []) {
        const clip = changed.get(fade.clipId) ?? find(fade.clipId);
        refuseSilentFade(clip, fade);
        if (
          (fade.fadeIn && clip.transitionIn) ||
          (fade.fadeOut && clip.transitionOut)
        )
          throw new TimelineError(
            "unsupported",
            `${clipName(clip)} has a transition on that edge, which sets its fade. Change the transition instead.`,
          );
        changed.set(clip.id, {
          ...clip,
          fadeIn: fade.fadeIn ?? clip.fadeIn,
          fadeOut: fade.fadeOut ?? clip.fadeOut,
        });
      }
      return {
        ...timeline,
        clips: clips.map((clip) => changed.get(clip.id) ?? clip),
      };
    }
    case "setSpeed": {
      const target = find(command.clipId);
      const targets =
        command.linked === false ? [target] : withPartners(clips, [target]);
      for (const clip of targets)
        if (clip.mediaStart === null)
          throw new TimelineError(
            "unsupported",
            `Clip ${clip.id} has no source timing.`,
          );
      const scene = targets.find((clip) => !takesSpeed(clip));
      if (scene && (command.points || command.preset || command.speed !== 1))
        throw compositionSpeed(scene);
      const at = command.at ?? Math.floor(target.duration / 2);
      if (command.preset === "slow-mo-hit" && (at < 0 || at >= target.duration))
        throw new TimelineError(
          "out_of_bounds",
          `Clip ${target.id}'s hit frame ${at} is outside the clip. Choose 0 to ${target.duration - 1}.`,
        );
      const { speed } = command;
      // A constant clip's speed resizes it, as the Speed field always has.
      if (speed !== undefined && !targets.some(hasRamp))
        return run(
          timeline,
          {
            type: "setTiming",
            clipId: target.id,
            playbackRate: speed,
            linked: command.linked,
          },
          batch,
          state,
        );
      const preset = SPEED_PRESETS.find(({ id }) => id === command.preset);
      const presetPoints = preset?.shape(target.duration, at, fps);
      if (
        preset &&
        presetPoints?.some(
          ({ frame }, index) =>
            index > 0 && frame <= presetPoints[index - 1]!.frame,
        )
      )
        throw new TimelineError(
          "unsupported",
          `Clip ${target.id} is too short for the ${preset.label} preset.`,
        );
      const points = command.points ?? presetPoints;
      const hit = preset?.id === "slow-mo-hit" ? target.start + at : undefined;
      const project = speedProjection(target, targets, fps, hit);
      const fitted =
        hit === undefined
          ? { clips: project(points ?? speed!) }
          : fitSlowMoHit(project, points!, at, fps);
      if (fitted.notice) batch.onNotice(fitted.notice);
      for (const clip of fitted.clips) {
        const limit = speedSourceLimit(clip, fps);
        if (limit === "before")
          throw new TimelineError(
            "out_of_bounds",
            `Clip ${clip.id}'s speed would start it before its source media. Slip the source later.`,
          );
        if (limit === null || clip.sourceDuration === null) continue;
        const line = resolveClip(clip, fps);
        const ends =
          Number(
            firstFrame(
              positionAtSource(line, micros(attrMicros(clip.sourceDuration))),
              fps,
            ),
          ) - clip.start;
        const old = speedPoints(target, fps);
        // Name the most the edited point can take, or else the fastest point's.
        const points = command.points;
        const changedAt =
          points && old?.length === points.length
            ? points.findIndex(
                (point, index) =>
                  point.frame !== old[index]!.frame ||
                  point.speed !== old[index]!.speed,
              )
            : -1;
        const edited = !points
          ? -1
          : changedAt >= 0
            ? changedAt
            : points.reduce(
                (best, point, index) =>
                  point.speed > points[best]!.speed ? index : best,
                0,
              );
        const most =
          edited >= 0 && clip.id === target.id
            ? mostSpeed(target, points!, edited, fps)
            : null;
        throw new TimelineError(
          "out_of_bounds",
          `Clip ${clip.id}'s speed runs past the end of its source at frame ${clip.start + ends}` +
            (most !== null
              ? `; the most the point at frame ${target.start + points![edited]!.frame} can take is ${Math.round(most * 100)}%.`
              : ". Lower the speed or slip the source earlier."),
        );
      }
      const changed = new Map(
        fitted.clips.map((clip) => [
          clip.id,
          clip.versions
            ? { ...clip, versions: shownVersionAt(clip, clip.mediaStart, fps) }
            : clip,
        ]),
      );
      return {
        ...timeline,
        clips: clips.map((clip) => {
          const retimed = changed.get(clip.id);
          if (!retimed) return clip;
          return takesSpeed(clip)
            ? rampedOnSource(clip, retimed, fps)
            : retimed;
        }),
      };
    }
    case "setTiming": {
      const target = find(command.clipId);
      const group = withPartners(clips, [target]);
      const targets = command.linked === false ? [target] : group;
      const fixed = new Set(group.map(({ id }) => id));
      const changed = retimeGroup(target, targets, command, fps);
      const retimed = clips.map((clip) => changed.get(clip.id) ?? clip);
      // Move following clips together by enough to clear every retimed partner's tail.
      const change = Math.max(
        ...targets.map(
          (clip) => clipEnd(changed.get(clip.id)!) - clipEnd(clip),
        ),
      );
      if (!change) return { ...timeline, clips: retimed };
      const overlay = liesOver(targets, clips);
      const blocked =
        overlay &&
        change > 0 &&
        [...changed.values()].find((clip) =>
          retimed.some(
            (other) =>
              other !== clip &&
              other.track === clip.track &&
              overlaps(clip, other),
          ),
        );
      if (overlay && !blocked) return { ...timeline, clips: retimed };
      batch.ripples.push({ at: clipEnd(target) + Math.min(0, change), change });

      const edges = new Map(targets.map((clip) => [clip.track, clipEnd(clip)]));
      const editPoint = (track: number) => edges.get(track) ?? clipEnd(target);
      const own = [...edges.keys()];
      const tracks = rippleTracks(timeline, [target.track]);
      const report = rippleObserver(timeline, own, batch.onRippleCut);
      const gap = gapObserver(timeline, own, batch);
      const joined = new Map<string, string>();
      const whole =
        change < 0
          ? reportRemovedTime(
              retimed,
              tracks,
              (track) => editPoint(track) + change,
              -change,
              report,
              fixed,
            )
          : new Map<number, Clip[]>();
      const next =
        change < 0
          ? removeTime(
              retimed,
              tracks,
              (track) => editPoint(track) + change,
              -change,
              timeline,
              mint,
              fixed,
            )
          : openTime(
              retimed,
              tracks,
              editPoint,
              change,
              timeline,
              mint,
              fixed,
              report,
              gap,
              joined,
              batch.canRejoin,
              followerLimits(timeline, batch.before ?? timeline),
            );
      if (change > 0)
        assertLinksInStep(
          retimed,
          next,
          tracks,
          copies,
          joined,
          timeline.fps,
          "speed change",
        );
      assertRippleSync(
        timeline,
        next,
        tracks,
        copies,
        undefined,
        command.linked === false ? target.id : undefined,
      );
      refuseWholeRemovals(timeline, whole, "trim");
      if (blocked) {
        const opened = timeline.tracks.filter(
          ({ index }) =>
            tracks.has(index) &&
            !own.includes(index) &&
            clips.some(
              (clip) =>
                clip.track === index && clipEnd(clip) > editPoint(index),
            ),
        );
        if (opened.length)
          batch.onNotice(
            `${clipName(blocked)} had no room to grow on ${trackName(timeline, blocked.track)}, so this also opened ${Number(frameTime(change, fps).toFixed(1))} s on ${opened.map(({ index }) => trackName(timeline, index)).join(", ")}.`,
          );
      }
      gap.tell();
      return {
        ...timeline,
        clips: next,
        ...(change < 0 && {
          takenByRipple: takeByRipple(
            timeline,
            retimed.filter(
              ({ id, track }) => tracks.has(track) && !fixed.has(id),
            ),
            (track) => editPoint(track) + change,
            -change,
          ),
        }),
      };
    }
    case "setClipsEnabled": {
      const targets = new Set(command.clipIds.map(find));
      for (const clip of targets) assertManualPlacement(clip);
      return {
        ...timeline,
        clips: clips.map((clip) =>
          targets.has(clip) && clip.enabled !== command.enabled
            ? { ...clip, enabled: command.enabled }
            : clip,
        ),
      };
    }
    case "setClip": {
      const target = find(command.clipId);
      return {
        ...timeline,
        clips: clips.map((clip) =>
          clip === target ? editClip(clip, command, fps) : clip,
        ),
      };
    }
    case "setClips": {
      const targets = new Set(command.clipIds.map(find));
      return {
        ...timeline,
        clips: clips.map((clip) =>
          targets.has(clip) ? editClip(clip, command, fps) : clip,
        ),
      };
    }
    case "setKeyframe":
    case "setKeyframes":
    case "removeKeyframe":
    case "removeKeyframes":
    case "moveKeyframe":
    case "moveKeyframes":
    case "recordMove": {
      const target = find(command.clipId);
      const property =
        command.type === "recordMove" ? "position" : command.property;
      if (isAudioKind(target.kind) || target.adjustment)
        throw new TimelineError(
          "unsupported",
          `${target.adjustment ? `${clipName(target)} is an adjustment layer, which has` : "Audio clips have"} no ${property} to keyframe.`,
        );
      if (property !== "opacity" && target.sourceRestrictions?.transform)
        throw new TimelineError(
          "unsupported",
          target.sourceRestrictions.transform,
        );
      if (property !== "opacity") assertManualPlacement(target);
      const keyframes = tracksOf(target)[property] ?? [];
      const occupied =
        "frames" in command || command.type === "setKeyframes"
          ? new Set(keyframes.map(({ frame }) => frame))
          : undefined;
      const at = (frame: number) =>
        occupied?.has(frame) ??
        keyframes.some((keyframe) => keyframe.frame === frame);
      const inside = (frame: number) => {
        if (frame < 0 || frame >= target.duration)
          throw new TimelineError(
            "out_of_bounds",
            `Frame ${frame} is outside ${clipName(target)}, which runs from frame 0 to ${target.duration - 1}.`,
          );
      };
      const edited = (() => {
        if (command.type === "recordMove") {
          inside(command.points[0]!.frame);
          inside(command.points.at(-1)!.frame);
          return recordMove(target, command.points, command.tolerance);
        }
        if (command.type === "setKeyframe" || command.type === "setKeyframes") {
          const points =
            command.type === "setKeyframe" ? [command] : command.points;
          let count = keyframes.length;
          for (const { frame } of points) {
            if (at(frame)) continue;
            inside(frame);
            if (++count > MAX_KEYFRAMES)
              throw new TimelineError(
                "unsupported",
                `${clipName(target)} holds at most ${MAX_KEYFRAMES.toLocaleString("en-US")} ${property} keyframes.`,
              );
          }
          return setKeyframes(target, property, points, (point, current) =>
            keyframeValue(property, current, point.value),
          );
        }
        const frames = "frames" in command ? command.frames : [command.frame];
        for (const frame of frames)
          if (!at(frame))
            throw new TimelineError(
              "not_found",
              `${clipName(target)} has no ${property} keyframe at frame ${frame}.`,
            );
        if (
          command.type === "removeKeyframe" ||
          command.type === "removeKeyframes"
        )
          return removeKeyframes(target, property, frames);
        const by =
          command.type === "moveKeyframes"
            ? command.by
            : command.to - command.frame;
        if (!by) return target;
        const moving = new Set(frames);
        for (const frame of moving) {
          const to = frame + by;
          inside(to);
          if (!moving.has(to) && at(to))
            throw new TimelineError(
              "overlap",
              `${clipName(target)} already has ${withArticle(property)} keyframe at frame ${to}.`,
            );
        }
        return moveKeyframes(target, property, moving, by);
      })();
      if (edited === target) return timeline;
      return {
        ...timeline,
        clips: clips.map((clip) => (clip === target ? edited : clip)),
      };
    }
    case "setTrack": {
      if (command.kind !== undefined)
        for (const clip of clips)
          if (clip.track === command.index)
            assertTrackKind(
              clip.kind,
              { index: command.index, kind: command.kind },
              clip.id,
            );
      const current =
        timeline.tracks.find((track) => track.index === command.index) ??
        newTrack(command.index, command.kind ?? "video");
      const kind = command.kind ?? current.kind;
      if (kind !== "audio" && command.solo)
        throw new TimelineError("track_kind", "Solo requires an audio track.");
      if (
        kind !== "audio" &&
        command.role !== undefined &&
        command.role !== null
      )
        throw new TimelineError(
          "track_kind",
          "Track role requires an audio track.",
        );
      const nextRole =
        kind !== "audio"
          ? undefined
          : command.role === undefined
            ? current.role
            : (command.role ?? undefined);
      const { role: _previousRole, ...base } = current;
      return {
        ...timeline,
        tracks: [
          ...timeline.tracks.filter((track) => track !== current),
          {
            ...base,
            ...(command.kind !== undefined && { kind: command.kind }),
            ...(command.name !== undefined && { name: command.name }),
            ...(nextRole !== undefined && { role: nextRole }),
            ...(command.locked !== undefined && { locked: command.locked }),
            ...(command.autoSelect !== undefined && {
              autoSelect: command.autoSelect,
            }),
            ...(command.syncLock !== undefined && {
              syncLock: command.syncLock,
            }),
            ...(command.enabled !== undefined && { enabled: command.enabled }),
            ...(command.muted !== undefined && { muted: command.muted }),
            solo: kind === "audio" && (command.solo ?? current.solo),
            ...(command.volume !== undefined && { volume: command.volume }),
            ...(command.fx !== undefined && {
              fx: buildFxChain(current.fx, command.fx),
            }),
          },
        ],
      };
    }
    case "routeAudioGroup": {
      const selected = new Set(command.clipIds.map(find));
      for (const clip of selected) {
        if (trackAt(clip.track)?.locked)
          throw new TimelineError("locked", `Track ${clip.track} is locked.`);
        if (!clip.hasAudio)
          throw new TimelineError(
            "unsupported",
            `${clipName(clip)} has no sound.`,
          );
      }
      let groups = timeline.authoredAudioGroups ?? [];
      const target = command.group;
      let id = typeof target === "string" ? target : null;
      if (target && typeof target !== "string") {
        // The renderer falls back to matching bare IDs across scenes. Keep bus
        // IDs independent of labels and use UUIDs even across unrelated projects.
        do {
          id = CUTROOM_AUDIO_GROUP_PREFIX + crypto.randomUUID();
        } while (taken.has(id));
        taken.add(id);
        groups = [
          ...groups,
          {
            id,
            label: target.label,
            volume: target.volume ?? 1,
            muted: false,
            solo: false,
            fx: [],
            automated: false,
          },
        ];
      } else if (target) {
        const group = groups.find(({ id }) => id === target);
        if (!group)
          throw new TimelineError(
            "not_found",
            `No audio group has ID ${target}.`,
          );
        if (group.sourceRestriction)
          throw new TimelineError("unsupported", group.sourceRestriction);
      }
      return {
        ...timeline,
        ...(groups.length && { authoredAudioGroups: groups }),
        clips: clips.map((clip) => {
          if (
            !selected.has(clip) ||
            clip.authoredAudioGroupId === (id ?? undefined)
          )
            return clip;
          const {
            authoredAudioGroupId: _group,
            trackGainWarning: _warning,
            ...rest
          } = clip;
          return id
            ? {
                ...rest,
                authoredAudioGroupId: id,
                trackGainWarning: trackGainWarning(id),
              }
            : rest;
        }),
      };
    }
    case "setAudioGroup":
    case "removeAudioGroup": {
      const groups = timeline.authoredAudioGroups ?? [];
      let groupId = command.group;
      if (command.type === "setAudioGroup" && command.clipId !== undefined) {
        const target = find(command.clipId);
        if (
          command.expectedGroupId !== undefined &&
          target.authoredAudioGroupId !== command.expectedGroupId
        )
          throw new TimelineError(
            "unsupported",
            `${clipName(target)} changed audio groups. Check its group before editing it.`,
          );
        groupId = target.authoredAudioGroupId;
        if (!groups.some(({ id }) => id === groupId))
          throw new TimelineError(
            "unsupported",
            `${clipName(target)} has no editable authored audio group.`,
          );
      }
      const group = groups.find(({ id }) => id === groupId);
      if (!group)
        throw new TimelineError(
          "not_found",
          `No audio group has ID ${groupId}.`,
        );
      if (group.sourceRestriction)
        throw new TimelineError("unsupported", group.sourceRestriction);
      const lockedTracks = new Set(
        timeline.tracks
          .filter(({ locked }) => locked)
          .map(({ index }) => index),
      );
      const locked = clips.find(
        (clip) =>
          clip.authoredAudioGroupId === group.id &&
          lockedTracks.has(clip.track),
      );
      if (locked)
        throw new TimelineError("locked", `Track ${locked.track} is locked.`);
      if (command.type === "removeAudioGroup") {
        const rest = groups.filter((entry) => entry !== group);
        const { authoredAudioGroups: _, ...others } = timeline;
        return {
          ...others,
          ...(rest.length && { authoredAudioGroups: rest }),
          clips: clips.map((clip) => {
            if (clip.authoredAudioGroupId !== group.id) return clip;
            const {
              authoredAudioGroupId: _group,
              trackGainWarning: _warning,
              ...track
            } = clip;
            return track;
          }),
        };
      }
      const next = {
        ...group,
        ...(command.label !== undefined && { label: command.label }),
        ...(command.volume !== undefined && { volume: command.volume }),
        ...(command.muted !== undefined && { muted: command.muted }),
        ...(command.solo !== undefined && { solo: command.solo }),
        ...(command.fx !== undefined && {
          fx: buildFxChain(group.fx, command.fx),
        }),
        ...(command.automation === null && { automated: false }),
      };
      if (JSON.stringify(next) === JSON.stringify(group)) return timeline;
      return {
        ...timeline,
        authoredAudioGroups: groups.map((entry) =>
          entry === group ? next : entry,
        ),
      };
    }
    case "setMaster": {
      if (command.volume === undefined && command.fx === undefined)
        return timeline;
      if (command.fx === undefined && timeline.main?.sourceRestriction)
        throw new TimelineError("unsupported", timeline.main.sourceRestriction);
      const current = timeline.main ?? { volume: 1, fx: [] };
      const main = {
        volume: command.volume ?? current.volume,
        fx:
          command.fx === undefined
            ? current.fx
            : buildFxChain(current.fx, command.fx),
      };
      const { main: _, ...rest } = timeline;
      return main.volume === 1 && !main.fx.length ? rest : { ...rest, main };
    }
    case "setLook": {
      const edited =
        command.grade === null
          ? { grade: null }
          : editGrade(timeline.look ?? null, command.grade);
      if ("refusal" in edited)
        throw new TimelineError("unsupported", edited.refusal);
      const { look: _, ...rest } = timeline;
      return edited.grade ? { ...rest, look: edited.grade } : rest;
    }
    case "setMotionBlur": {
      const { motionBlur: _, ...rest } = timeline;
      return command.motionBlur === "off"
        ? rest
        : { ...rest, motionBlur: command.motionBlur };
    }
    case "pasteGrade": {
      const selected = new Set(command.clipIds.map(find));
      const grade = command.grade && tidyGrade(command.grade);
      return {
        ...timeline,
        clips: clips.map((clip) => {
          if (!selected.has(clip)) return clip;
          if (!takesGrade(clip))
            throw new TimelineError(
              "unsupported",
              clip.sourceRestrictions?.grade ??
                `${clipName(clip)} has no colour grade.`,
            );
          return {
            ...clip,
            grade: gradeForPaste(clip, grade),
            gradeFrom: undefined,
          };
        }),
      };
    }
    case "setSourceGrade": {
      const { src } = command;
      if (
        !timeline.clips.some(
          (clip) =>
            (clip.kind === "video" || clip.kind === "image") &&
            clip.src === src,
        )
      )
        throw new TimelineError(
          "not_found",
          `No video or image clip plays ${src}.`,
        );
      const edited =
        command.grade === null
          ? { grade: null }
          : editGrade(timeline.sourceGrades?.[src] ?? null, command.grade);
      if ("refusal" in edited)
        throw new TimelineError("unsupported", edited.refusal);
      const { [src]: _, ...others } = timeline.sourceGrades ?? {};
      const sourceGrades = edited.grade
        ? { ...timeline.sourceGrades, [src]: edited.grade }
        : others;
      const { sourceGrades: __, ...rest } = timeline;
      return {
        ...rest,
        ...(Object.keys(sourceGrades).length && { sourceGrades }),
        clips: timeline.clips.map((clip) =>
          clip.gradeFrom && clip.src === src
            ? { ...clip, grade: edited.grade }
            : clip,
        ),
      };
    }
    case "removeTrack": {
      const track = timeline.tracks.find(
        (track) => track.index === command.index,
      );
      if (!track)
        throw new TimelineError(
          "not_found",
          `Track ${command.index} not found.`,
        );
      if (track.locked)
        throw new TimelineError("locked", `Track ${track.index} is locked.`);
      if (clips.some((clip) => clip.track === track.index))
        throw new TimelineError(
          "unsupported",
          `Track ${track.index} is not empty. Remove its clips first.`,
        );
      return {
        ...timeline,
        tracks: timeline.tracks.filter((item) => item !== track),
      };
    }
    case "setMarker": {
      let id = command.id;
      if (id === undefined) {
        batch.markerIds ??= new Set(
          timeline.markers.map((marker) => marker.id),
        );
        id = uniqueName(batch.markerIds, "marker", 1);
      } else batch.markerIds?.add(id);
      // Only the given fields change, so an edit never reverts someone else's newer ones.
      const index =
        command.id === undefined
          ? -1
          : timeline.markers.findIndex((marker) => marker.id === id);
      const current = timeline.markers[index] ?? {
        id,
        frame: command.frame,
        duration: 0,
        name: "",
        note: "",
        color: "blue" as const,
      };
      const frame = command.frame ?? current.frame;
      if (frame === undefined)
        throw new TimelineError("unsupported", "A new marker needs a frame.");
      const marker = {
        id,
        frame,
        duration: command.duration ?? current.duration,
        name: command.name ?? current.name,
        note: command.note ?? current.note,
        color: command.color ?? current.color,
      };
      if (index >= 0)
        return { ...timeline, markers: timeline.markers.with(index, marker) };
      // Keep chapters on the same frame in insertion order without sorting the whole ruler.
      const last = timeline.markers.findLastIndex(
        (other) => other.frame <= frame,
      );
      return {
        ...timeline,
        markers: timeline.markers.toSpliced(last + 1, 0, marker),
      };
    }
    case "removeMarker": {
      // uniqueName assumes a growing set. A removed marker frees its number.
      batch.markerIds = undefined;
      if (!timeline.markers.some((marker) => marker.id === command.id))
        throw new TimelineError("not_found", `No marker has id ${command.id}.`);
      return {
        ...timeline,
        markers: timeline.markers.filter((marker) => marker.id !== command.id),
      };
    }
    case "setVersions":
    case "addVersion":
    case "renameVersion":
    case "setVersion":
    case "keepVersion":
      return editVersions(timeline, find(command.clipId), command, batch);
    case "setRange": {
      const range = {
        in: command.in === undefined ? timeline.range.in : command.in,
        out: command.out === undefined ? timeline.range.out : command.out,
      };
      if (range.in !== null && range.out !== null && range.out <= range.in)
        throw new TimelineError(
          "out_of_bounds",
          "The out point must follow the in point.",
        );
      return { ...timeline, range };
    }
    case "setSource": {
      const open = (clip: Clip) => !trackAt(clip.track)?.locked;
      const { [command.src]: current, ...others } = timeline.sources ?? {};
      const take = command.take === undefined ? current?.take : command.take;
      const role = command.role === undefined ? current?.role : command.role;
      const runs =
        !role && batch.frameSize
          ? sceneRuns(timeline, batch.frameSize, batch.mediaSizes)
          : undefined;
      const head = command.head === undefined ? current?.head : command.head;
      const size = batch.mediaSizes?.get(command.src) ?? current?.size;
      // The editor sets a role before the server has measured the file; the server's answer brings the size.
      if (role && !size && batch.mediaSizes)
        throw new TimelineError(
          "unsupported",
          `${mediaName(command.src)} has no picture, so it cannot be the camera or the screen.`,
        );
      const sources =
        take || role
          ? {
              ...others,
              [command.src]: {
                ...(take && { take }),
                ...(role && {
                  role,
                  ...(head && { head }),
                  ...(size && { size }),
                }),
              },
            }
          : others;
      const { sources: _, ...rest } = timeline;
      const kept = Object.keys(sources).length ? { ...rest, sources } : rest;
      if (role && (command.head !== undefined || role !== current?.role))
        kept.clips = resetCameraFraming(kept.clips, command.src);
      // A file's pieces start on Camera when it becomes an angle, and are handed back, placed as
      // they stand, when it stops being one.
      const scene = (clip: Clip) =>
        !role ? null : open(clip) && !sceneRefusal(clip) ? "camera" : undefined;
      const next =
        !role === !current?.role
          ? kept
          : {
              ...kept,
              clips: kept.clips.map((clip) => {
                const to =
                  clip.src === command.src && clip.kind === "video"
                    ? scene(clip)
                    : undefined;
                if (to === undefined) return clip;
                if (!to && clip.sceneSteps) {
                  if (!runs)
                    throw new TimelineError(
                      "unsupported",
                      "A frame size is required to release a layout.",
                    );
                  return {
                    ...clip,
                    sceneSteps: runs(clip).map(({ frame, placement }) => ({
                      frame,
                      value: placement,
                    })),
                  };
                }
                return paintScene(
                  clip,
                  clip.start,
                  clipEnd(clip),
                  to,
                  runs,
                  batch.frameSize,
                );
              }),
            };
      return role === current?.role || !take
        ? next
        : cameraAbove(next, take.id);
    }
    case "setScene": {
      const { from, to, scene } = command;
      const open = (clip: Clip) => !trackAt(clip.track)?.locked;
      const angle = (clip: Clip) => open(clip) && !!angleOf(timeline, clip);
      const angles = clips.filter(
        (c) => angle(c) && c.start < to && clipEnd(c) > from,
      );
      if (!angles.length)
        throw new TimelineError(
          "not_found",
          `No synced camera or screen clip between ${formatTimecode(from, fps)} and ${formatTimecode(to, fps)}.`,
        );
      const partners = scenePartners(timeline);
      const changed = new Map<string, Clip>();
      const runs =
        !scene && batch.frameSize
          ? sceneRuns(timeline, batch.frameSize, batch.mediaSizes)
          : undefined;
      for (const clip of angles) {
        const refusal = sceneRefusal(clip);
        if (scene && refusal) throw new TimelineError("unsupported", refusal);
        const { role } = angleOf(timeline, clip)!;
        if (
          scene === "inset" &&
          role === "camera" &&
          partners(clip, role).some(
            (other) =>
              open(other) &&
              other.track > clip.track &&
              other.start < to &&
              clipEnd(other) > from,
          )
        )
          throw new TimelineError(
            "unsupported",
            "Inset needs the camera above the screen.",
          );
        changed.set(
          clip.id,
          holdIfNeeded(
            paintScene(clip, from, to, scene, runs, batch.frameSize),
            timeline,
            partners,
          ),
        );
      }
      const next = {
        ...timeline,
        clips: clips.map((clip) => changed.get(clip.id) ?? clip),
      };
      // A held layout is saved as keyframes placed for each file's size, so the file keeps the
      // sizes the server measured for angles set before sizes were recorded.
      const { mediaSizes } = batch;
      if (!mediaSizes || ![...changed.values()].some((c) => c.sceneSteps))
        return next;
      return {
        ...next,
        sources: Object.fromEntries(
          Object.entries(timeline.sources ?? {}).map(([src, source]) => {
            const size = mediaSizes.get(src);
            return [
              src,
              source.role && !source.size && size
                ? { ...source, size }
                : source,
            ];
          }),
        ),
      };
    }
  }
}

/** An unchanged span stays playable. A loop may also change length if it still has source to repeat. */
function keepsPlayableSource(a: Clip, b: Clip, fps: Fps) {
  if (
    a.mediaStart !== b.mediaStart ||
    a.playbackRate !== b.playbackRate ||
    a.sourceDuration !== b.sourceDuration ||
    a.versionSilent !== b.versionSilent
  )
    return false;
  if (a.duration === b.duration && a.automation === b.automation) return true;
  if (!a.loop || !b.loop || a.src !== b.src) return false;
  // Volume points and fades share automation with speed ramps. Only speed changes the source timing.
  if (
    a.automation !== b.automation &&
    JSON.stringify(readClipSource(a).lane) !==
      JSON.stringify(readClipSource(b).lane)
  )
    return false;
  return b.duration + framesAfterOut(b, fps) > 0;
}

/** Validates the result of a command and settles derived state: references, duration, and order. */
/** Why a clip cannot take a scene, or null when it can. */
function sceneRefusal(clip: Clip) {
  if (clip.sourceRestrictions?.transform)
    return clip.sourceRestrictions.transform;
  const { position, scale, crop } = tracksOf(clip);
  if (position || scale || crop)
    return `${clipName(clip)} has keyframed motion. Remove it or leave its scene at None.`;
  const { width, height, objectFit } = clip.style;
  if (
    width !== undefined ||
    height !== undefined ||
    (objectFit !== undefined && objectFit !== "contain")
  )
    return `${clipName(clip)} has its own box or fit. Reset its box and set its fit to Contain, or leave its scene at None.`;
  return null;
}

/**
 * When a take's camera pictures sit on the track below its screen pictures and those two tracks
 * hold nothing else, the tracks trade pieces so the camera is above, as sync places them.
 */
function cameraAbove(timeline: Timeline, take: string): Timeline {
  const srcs = (role: string) =>
    Object.entries(timeline.sources ?? {}).flatMap(([src, source]) =>
      source.take?.id === take && source.role === role ? [src] : [],
    );
  const [camera, ...cameras] = srcs("camera");
  const [screen, ...screens] = srcs("screen");
  if (!camera || !screen || cameras.length || screens.length) return timeline;
  const trackOf = (src: string) => {
    const tracks = new Set(
      timeline.clips.flatMap((clip) =>
        clip.src === src && clip.kind === "video" ? [clip.track] : [],
      ),
    );
    const [track] = tracks;
    return tracks.size === 1 &&
      !timeline.tracks.find(({ index }) => index === track)?.locked
      ? track
      : undefined;
  };
  const lower = trackOf(camera);
  const upper = trackOf(screen);
  if (
    lower === undefined ||
    upper === undefined ||
    lower >= upper ||
    timeline.clips.some(
      (clip) =>
        (clip.track === lower && clip.src !== camera) ||
        (clip.track === upper && clip.src !== screen),
    )
  )
    return timeline;
  return {
    ...timeline,
    clips: timeline.clips.map((clip) =>
      clip.track === lower
        ? { ...clip, track: upper }
        : clip.track === upper
          ? { ...clip, track: lower }
          : clip,
    ),
  };
}

function validateClipBounds(clip: Clip) {
  if (clip.duration < 1)
    throw new TimelineError(
      "out_of_bounds",
      `Clip ${clip.id} would be shorter than one frame.`,
      undefined,
      clip.track,
      "min_duration",
    );
  if (clip.start < 0)
    throw new TimelineError(
      "out_of_bounds",
      `Clip ${clip.id} would start before the timeline.`,
    );
  if (clip.track < 0)
    throw new TimelineError(
      "out_of_bounds",
      `Clip ${clip.id} would move above the first track.`,
    );
  if (clip.mediaStart !== null && round6(clip.mediaStart) < 0)
    throw new TimelineError(
      "out_of_bounds",
      `Clip ${clip.id} would start before its source media.`,
    );
}

/** Fast conservative guard before calling exact BigInt `framesAfterOut`. */
function runsPastSource(clip: Clip, fps: Fps): boolean {
  if (
    clip.sourceDuration === null ||
    clip.mediaStart === null ||
    clip.versionSilent
  )
    return false;
  if (
    clip.mediaStart >= 0 &&
    clip.mediaStart < 1e7 &&
    clip.sourceDuration < 1e7 &&
    (!clip.automation || !hasRamp(clip))
  ) {
    const margin = Math.max(
      0.05,
      ((2 * fps.den) / fps.num) * clip.playbackRate,
    );
    if (
      clip.mediaStart +
        ((clip.duration * fps.den) / fps.num) * clip.playbackRate +
        margin <
      clip.sourceDuration
    )
      return false;
  }
  return framesAfterOut(clip, fps) < 0;
}

function validateChangedClip(
  clip: Clip,
  old: Clip | undefined,
  fps: Fps,
  locked: ReadonlySet<number>,
  moved: Set<string>,
) {
  const placementChanged =
    !old ||
    old.start !== clip.start ||
    old.duration !== clip.duration ||
    old.track !== clip.track;
  const needsSourceCheck =
    clip.sourceDuration !== null &&
    clip.mediaStart !== null &&
    !clip.versionSilent &&
    !(old && keepsPlayableSource(old, clip, fps));
  const needsLockCheck =
    locked.has(clip.track) || (old !== undefined && locked.has(old.track));
  if (!placementChanged) {
    if (!needsSourceCheck && !needsLockCheck) return;
    if (JSON.stringify(old) === JSON.stringify(clip)) return;
  }
  if (
    needsSourceCheck &&
    // The frames the runtime shows before the source runs out.
    runsPastSource(clip, fps)
  )
    throw new TimelineError(
      "out_of_bounds",
      `Clip ${clip.id} would run past the end of its source media.`,
    );
  if (needsLockCheck) {
    const track = locked.has(clip.track) ? clip.track : old!.track;
    throw new TimelineError(
      "locked",
      `Track ${track} is locked.`,
      undefined,
      track,
    );
  }
  if (placementChanged) moved.add(clip.id);
}

function clearBrokenStartRefs(
  clips: Clip[],
  current: ReadonlyMap<string, Clip>,
): { clips: Clip[]; hasStartRef: boolean; cleared: Clip[] } {
  let next: Clip[] | undefined;
  let hasStartRef = false;
  const cleared: Clip[] = [];
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    if (!clip.startRef) continue;
    const target = current.get(clip.startRef.clipId);
    if (target && clip.start === clipEnd(target) + clip.startRef.offset) {
      hasStartRef = true;
      continue;
    }
    if (!next) next = clips.slice();
    const updated = { ...clip, startRef: null };
    next[i] = updated;
    cleared.push(updated);
  }
  return { clips: next ?? clips, hasStartRef, cleared };
}

function settle(
  before: Timeline,
  edited: Timeline,
  state?: BatchState,
  fills = false,
): Timeline {
  const locked =
    state && edited.tracks === state.tracks
      ? state.locked
      : (() => {
          const set = new Set<number>();
          for (const track of before.tracks)
            if (track.locked) set.add(track.index);
          for (const track of edited.tracks)
            if (track.locked) set.add(track.index);
          return set;
        })();

  // Fast incremental path for commands inside a validated batch that preserve prefix clip order
  // (e.g. setClip, move, trim, split, insert, setTransition, setKeyframe).
  if (
    state &&
    state.validated &&
    edited.sourceGrades === state.sourceGrades &&
    edited.clips.length >= before.clips.length
  ) {
    const beforeClips = before.clips;
    const rawClips = edited.clips;
    const beforeLen = beforeClips.length;
    const afterLen = rawClips.length;
    if (rawClips === beforeClips) {
      const normalized =
        edited.tracks === before.tracks && edited.markers === before.markers
          ? edited
          : normalizeTimeline(edited);
      if (normalized.tracks !== state.tracks) {
        const indexed = indexTracks(normalized.tracks);
        state.tracks = normalized.tracks;
        state.trackByIndex = indexed.trackByIndex;
        state.locked = indexed.locked;
      }
      state.clips = normalized.clips;
      return normalized;
    }
    let afterClips = rawClips;
    let copied = false;
    const moved = new Set<string>();
    const updated: Clip[] = [];
    let maxOldMovedEnd = 0;
    let maxNewMovedEnd = 0;
    let fallback = false;
    for (let i = 0; i < beforeLen; i++) {
      const old = beforeClips[i]!;
      const raw = rawClips[i]!;
      if (raw === old) continue;
      if (raw.id !== old.id) {
        fallback = true;
        break;
      }
      const clip = followSourceGrade(raw, edited.sourceGrades);
      if (clip !== raw) {
        if (!copied) {
          afterClips = rawClips.slice();
          copied = true;
        }
        afterClips[i] = clip;
      }
      validateClipBounds(clip);
      validateChangedClip(clip, old, edited.fps, locked, moved);
      const oldEnd = clipEnd(old);
      const newEnd = clipEnd(clip);
      if (oldEnd > maxOldMovedEnd) maxOldMovedEnd = oldEnd;
      if (newEnd > maxNewMovedEnd) maxNewMovedEnd = newEnd;
      updated.push(clip);
    }
    if (!fallback) {
      for (let i = beforeLen; i < afterLen; i++) {
        const raw = rawClips[i]!;
        if (state.byId.has(raw.id)) {
          fallback = true;
          break;
        }
        const clip = followSourceGrade(raw, edited.sourceGrades);
        if (clip !== raw) {
          if (!copied) {
            afterClips = rawClips.slice();
            copied = true;
          }
          afterClips[i] = clip;
        }
        validateClipBounds(clip);
        validateChangedClip(clip, undefined, edited.fps, locked, moved);
        const newEnd = clipEnd(clip);
        if (newEnd > maxNewMovedEnd) maxNewMovedEnd = newEnd;
        updated.push(clip);
      }
    }
    if (!fallback) {
      const overlap = findOverlap(afterClips, moved);
      if (overlap)
        throw new TimelineError(
          "overlap",
          `Clip ${overlap.clip.id} would overlap ${overlap.other.id} on track ${overlap.clip.track}.`,
          undefined,
          overlap.clip.track,
        );
      for (const clip of updated) state.byId.set(clip.id, clip);
      const beforeEnd = state.contentEnd;
      let afterEnd = beforeEnd;
      if (moved.size > 0) {
        if (maxNewMovedEnd > beforeEnd) afterEnd = maxNewMovedEnd;
        else if (maxOldMovedEnd >= beforeEnd) afterEnd = maxClipEnd(afterClips);
      }
      let duration = edited.duration;
      if (afterEnd !== beforeEnd)
        duration = rootLength(
          before.duration,
          beforeEnd,
          afterEnd,
          fills || !beforeLen,
        );
      state.contentEnd = afterEnd;
      let finalClips = afterClips;
      if (state.hasStartRef || updated.some((clip) => clip.startRef !== null)) {
        const refResult = clearBrokenStartRefs(afterClips, state.byId);
        finalClips = refResult.clips;
        state.hasStartRef = refResult.hasStartRef;
        for (const clip of refResult.cleared) state.byId.set(clip.id, clip);
      }
      const needsNormalize =
        moved.size > 0 ||
        edited.tracks !== before.tracks ||
        edited.markers !== before.markers;
      const settled = needsNormalize
        ? normalizeTimeline({ ...edited, duration, clips: finalClips })
        : { ...edited, duration, clips: finalClips };
      if (settled.tracks !== state.tracks) {
        const indexed = indexTracks(settled.tracks);
        state.tracks = settled.tracks;
        state.trackByIndex = indexed.trackByIndex;
        state.locked = indexed.locked;
      }
      state.clips = settled.clips;
      return settled;
    }
  }

  // Effective grades first, so a source grade obeys the same locks as a clip's own.
  let gradedClips = edited.clips;
  let gradedCopied = false;
  for (let i = 0; i < edited.clips.length; i++) {
    const raw = edited.clips[i]!;
    const graded = followSourceGrade(raw, edited.sourceGrades);
    if (graded !== raw) {
      if (!gradedCopied) {
        gradedClips = edited.clips.slice();
        gradedCopied = true;
      }
      gradedClips[i] = graded;
    }
  }
  const previous = state
    ? state.byId
    : new Map(before.clips.map((clip) => [clip.id, clip]));
  const current = new Map<string, Clip>();
  const moved = new Set<string>();
  let hasStartRef = false;
  for (const clip of gradedClips) {
    current.set(clip.id, clip);
    if (clip.startRef) hasStartRef = true;
    validateClipBounds(clip);
    const old = previous.get(clip.id);
    if (old === clip) continue;
    validateChangedClip(clip, old, edited.fps, locked, moved);
  }
  if (locked.size > 0) {
    for (const clip of before.clips)
      if (!current.has(clip.id) && locked.has(clip.track))
        throw new TimelineError(
          "locked",
          `Track ${clip.track} is locked.`,
          undefined,
          clip.track,
        );
  }
  const overlap = findOverlap(gradedClips, moved);
  if (overlap)
    throw new TimelineError(
      "overlap",
      `Clip ${overlap.clip.id} would overlap ${overlap.other.id} on track ${overlap.clip.track}.`,
      undefined,
      overlap.clip.track,
    );
  let finalClips = gradedClips;
  if (hasStartRef) {
    const refResult = clearBrokenStartRefs(gradedClips, current);
    finalClips = refResult.clips;
    hasStartRef = refResult.hasStartRef;
    for (const clip of refResult.cleared) current.set(clip.id, clip);
  }
  const afterEnd = maxClipEnd(gradedClips);
  const beforeEnd = state ? state.contentEnd : maxClipEnd(before.clips);
  let duration = edited.duration;
  if (afterEnd !== beforeEnd)
    duration = rootLength(
      before.duration,
      beforeEnd,
      afterEnd,
      fills || !before.clips.length,
    );
  const settled = normalizeTimeline({
    ...edited,
    duration,
    clips: finalClips,
  });
  if (state) {
    state.clips = settled.clips;
    state.byId = current;
    if (settled.tracks !== state.tracks) {
      const indexed = indexTracks(settled.tracks);
      state.tracks = settled.tracks;
      state.trackByIndex = indexed.trackByIndex;
      state.locked = indexed.locked;
    }
    state.validated = true;
    state.sourceGrades = settled.sourceGrades;
    state.hasStartRef = hasStartRef;
    state.contentEnd = afterEnd;
  }
  return settled;
}

/** A clip with no grade of its own takes its file's source grade, and loses it with the source grade. */
function followSourceGrade(clip: Clip, grades: Timeline["sourceGrades"]): Clip {
  const source =
    (clip.kind === "video" || clip.kind === "image") &&
    clip.src !== null &&
    !clip.sourceRestrictions?.grade
      ? grades?.[clip.src]
      : undefined;
  if (clip.gradeFrom) {
    // A pasted clip or a switched version can carry another source grade's value.
    if (source)
      return clip.grade === source ||
        JSON.stringify(clip.grade) === JSON.stringify(source)
        ? clip
        : { ...clip, grade: source };
    const { gradeFrom: _, ...own } = clip;
    return { ...own, grade: null };
  }
  return source && clip.grade === null && !clip.gradeExtras
    ? { ...clip, grade: source, gradeFrom: "source" }
    : clip;
}

function editVersions(
  timeline: Timeline,
  target: Clip,
  command: Extract<
    Command,
    {
      type:
        | "setVersions"
        | "addVersion"
        | "renameVersion"
        | "setVersion"
        | "keepVersion";
    }
  >,
  batch: Batch,
): Timeline {
  const { clips, fps } = timeline;
  const media = mediaVersions(target.kind);
  if (target.kind === "element" || (!media && command.type === "addVersion"))
    throw new TimelineError(
      "unsupported",
      "This clip does not hold media versions.",
    );
  const owner = versionOwner(clips, target);
  if (target !== owner)
    throw new TimelineError(
      "unsupported",
      `Edit versions on the linked picture, ${clipName(owner)}.`,
    );
  const partners = versionPartners(clips, target);
  const active = activeVersion(target);
  let versions = target.versions;
  let index = active;
  const take = (version: Version) => {
    if (
      !fitsVersion(target.kind, version.src) ||
      (!media && version.sourceIn !== undefined)
    )
      throw new TimelineError(
        "unsupported",
        `"${version.src}" is not a source for ${withArticle(target.kind)} version.`,
      );
    if (!media) return version;
    const rated = {
      ...version,
      ...(batch.mediaRates.has(version.src) && {
        sourceFps: batch.mediaRates.get(version.src),
      }),
    };
    const start =
      version.src === target.src
        ? target.mediaStart
        : batch.videoRanges?.get(version.src)?.in;
    return versionMedia(
      {
        ...rated,
        sourceIn: versionOffset(rated, version.sourceIn ?? start ?? 0, fps),
      },
      batch.mediaLengths,
      batch.silentMedia,
      batch.mediaFiles,
    );
  };

  switch (command.type) {
    case "setVersions":
      versions = command.versions.map(take);
      if (
        !media &&
        new Set(versions.map(({ src }) => src)).size !== versions.length
      )
        throw new TimelineError(
          "unsupported",
          "Each scene or image version needs its own file.",
        );
      index = command.active;
      if (media && versions[index]) {
        const requested = versionFit(target, partners, versions[index], fps);
        if (!requested.fits || requested.offline) {
          const available = versions.findIndex((version) => {
            const status = versionFit(target, partners, version, fps);
            return status.fits && !status.offline;
          });
          if (available >= 0) index = available;
        }
      }
      break;
    case "addVersion": {
      if (!target.src)
        throw new TimelineError(
          "unsupported",
          "This clip has no source to copy.",
        );
      if (versions && versions.length >= MAX_VERSIONS)
        throw new TimelineError(
          "unsupported",
          `A clip holds at most ${MAX_VERSIONS} versions.`,
        );
      const first = take({ name: "Take 1", src: target.src });
      first.sourceDuration ??= target.sourceDuration ?? undefined;
      const list = versions ?? [first];
      const shown = list[active >= 0 ? active : 0]!;
      const base = command.version?.name ?? "Take";
      let name = command.version ? base : `Take ${list.length + 1}`;
      for (
        let suffix = list.length + 1;
        list.some((version) => version.name === name);
        suffix++
      )
        name = `${base.slice(0, 55)} ${suffix + 1}`;
      const added = command.version
        ? take({ ...command.version, name })
        : { ...shown, name };
      if (command.version && command.sourceSeconds !== undefined)
        added.sourceIn = versionOffset(added, command.sourceSeconds, fps);
      versions = [...list, added];
      const status = versionFit(target, partners, added, fps);
      index =
        status.fits && !status.offline ? list.length : Math.max(0, active);
      break;
    }
    case "renameVersion":
      if (!versions?.[command.version])
        throw new TimelineError(
          "not_found",
          "There is no version at that index.",
        );
      if (
        versions.some(
          ({ name }, i) => i !== command.version && name === command.name,
        )
      )
        throw new TimelineError(
          "unsupported",
          "Each version needs its own name.",
        );
      return {
        ...timeline,
        clips: clips.map((clip) =>
          clip === target
            ? {
                ...clip,
                versions: versions!.map((version, i) =>
                  i === command.version
                    ? { ...version, name: command.name }
                    : version,
                ),
              }
            : clip,
        ),
      };
    case "setVersion":
    case "keepVersion":
      index = command.version ?? active;
  }

  const version = versions?.[index];
  if (!version)
    throw new TimelineError(
      "not_found",
      `Clip ${target.id} has ${versions?.length ?? 0} versions. There is no version at that index.`,
    );
  if (
    media &&
    (index !== active || command.type === "setVersions") &&
    command.type !== "addVersion"
  ) {
    const status = versionFit(target, partners, version, fps);
    if (status.offline)
      throw new TimelineError("not_found", `${status.name} is offline.`);
    if (!status.fits)
      throw new TimelineError("out_of_bounds", versionShortReason(status, fps));
  }
  const start = versionStart(version, fps);
  const unchanged = command.type !== "setVersions" && index === active;
  const switchSource = (clip: Clip, partner: boolean): Clip => {
    if (unchanged || (command.type === "addVersion" && index === 0))
      return clip;
    const { versionSilent: _silent, ...rest } = clip;
    const silent = Boolean(partner && version.silent);
    return {
      ...rest,
      src: version.src,
      ...(media && {
        mediaStart: partner
          ? start + (clip.mediaStart ?? 0) - (target.mediaStart ?? 0)
          : start,
        sourceDuration:
          version.sourceDuration ??
          (version.src === clip.src ? clip.sourceDuration : null),
        ...(partner && { hasAudio: !silent }),
        ...(silent && { versionSilent: true }),
      }),
    };
  };
  return {
    ...timeline,
    clips: clips.map((clip) => {
      if (clip !== target)
        return partners.includes(clip) ? switchSource(clip, true) : clip;
      const {
        versions: _dropped,
        versionIndex: _index,
        ...next
      } = switchSource(clip, false);
      return command.type === "keepVersion"
        ? next
        : {
            ...next,
            versions,
            ...(media && { versionIndex: index }),
          };
    }),
  };
}

/** The shown take's in-point follows the clip's own; Timing and slip change only that take. */
function shownVersionAt(clip: Clip, mediaStart: number | null, fps: Fps) {
  const active = activeVersion(clip);
  if (mediaStart === null || !clip.versions || !mediaVersions(clip.kind))
    return clip.versions;
  return clip.versions.map((version, i) =>
    i === active
      ? { ...version, sourceIn: versionOffset(version, mediaStart, fps) }
      : version,
  );
}

/** Drops and clipboard pastes replace only the overwritten picture's sound, otherwise use room. */
function routePictureSound(
  before: Timeline,
  current: Pick<Timeline, "clips" | "tracks">,
  pictures: readonly Clip[],
  sound: Clip,
  overwrite: boolean,
  copies: ReadonlyMap<string, string>,
) {
  const { clips } = before;
  let { tracks } = current;
  const at = sound.start;
  const end = clipEnd(sound);
  // Read links before clearing picture: a full overwrite can remove the partner's link.
  const overwrittenLinks = new Set(
    overwrite
      ? clips
          .filter(
            (clip) =>
              clip.kind === "video" &&
              pictures.some(
                (picture) =>
                  clip.track === picture.track &&
                  clip.start < clipEnd(picture) &&
                  clipEnd(clip) > picture.start,
              ),
          )
          .flatMap((clip) => clip.link ?? [])
      : [],
  );
  const partners = clips.filter(
    (clip) =>
      isAudioKind(clip.kind) &&
      clip.link !== null &&
      overwrittenLinks.has(clip.link),
  );
  const partnerTracks = tracks.filter(({ index }) =>
    partners.some((clip) => clip.track === index),
  );
  const replaceOn = partnerTracks.map(({ index }) => index);
  const locked = partnerTracks.find((track) => track.locked);
  if (locked)
    throw new TimelineError(
      "locked",
      `Track ${locked.index} is locked.`,
      undefined,
      locked.index,
    );
  // An L- or J-cut can reach the next voice on the same track. Replace
  // only the original partners, including pieces split earlier in this paste.
  const replaceable = new Set(partners.map((clip) => clip.id));
  const kept = current.clips.filter(
    (clip) =>
      replaceOn.includes(clip.track) &&
      clip.start < end &&
      clipEnd(clip) > at &&
      !replaceable.has(copies.get(clip.id) ?? clip.id),
  );
  const preserve = new Set(kept.map((clip) => clip.id));
  const partner = replaceOn.find((index) =>
    kept.every((clip) => clip.track !== index),
  );
  if (partner !== undefined)
    return { tracks, track: partner, replaceOn, preserve };
  // Classify from the input: an overwrite can remove the original picture entirely.
  const existing = [...clips, ...current.clips];
  const pictureLinks = new Set(
    existing
      .filter((clip) => clip.kind === "video" && clip.link !== null)
      .map((clip) => clip.link),
  );
  let destination = tracks.find(
    (candidate) =>
      candidate.kind === "audio" &&
      !candidate.locked &&
      existing.every(
        (clip) =>
          clip.track !== candidate.index ||
          (clip.link !== null && pictureLinks.has(clip.link)),
      ) &&
      !current.clips.some(
        (clip) =>
          clip.track === candidate.index &&
          clip.start < end &&
          clipEnd(clip) > at,
      ),
  );
  if (!destination) {
    destination = newTrack(
      Math.max(
        ...pictures.map((picture) => picture.track + 1),
        nextTrackIndex(tracks),
      ),
      "audio",
    );
    tracks = [...tracks, destination];
  }
  return {
    tracks,
    track: destination.index,
    replaceOn,
    preserve,
  };
}

/** Only clips a command moved are checked, so overlaps already in the HTML stay editable. */
function findOverlap(
  clips: Clip[],
  moved: ReadonlySet<string>,
): { clip: Clip; other: Clip } | null {
  if (!moved.size) return null;
  const byTrack = new Map<number, { list: Clip[]; sorted: boolean }>();
  for (const clip of clips)
    if (moved.has(clip.id) && !byTrack.has(clip.track))
      byTrack.set(clip.track, { list: [], sorted: true });
  for (const clip of clips) {
    const entry = byTrack.get(clip.track);
    if (!entry) continue;
    const { list } = entry;
    if (list.length > 0 && list[list.length - 1]!.start > clip.start)
      entry.sorted = false;
    list.push(clip);
  }
  for (const { list, sorted } of byTrack.values()) {
    let last: Clip | undefined;
    let lastMoved: Clip | undefined;
    if (!sorted) list.sort((a, b) => a.start - b.start);
    for (const clip of list) {
      const other = moved.has(clip.id) ? last : lastMoved;
      if (other && clip.start < clipEnd(other)) return { clip, other };
      if (!last || clipEnd(clip) > clipEnd(last)) last = clip;
      if (
        moved.has(clip.id) &&
        (!lastMoved || clipEnd(clip) > clipEnd(lastMoved))
      )
        lastMoved = clip;
    }
  }
  return null;
}

/** Linked clips (`data-link`) are edited as one. */
function withPartners(clips: Clip[], selected: Clip[]): Clip[] {
  const ids = new Set(selected.map((clip) => clip.id));
  const links = new Set(
    selected.flatMap((clip) => (clip.link ? [clip.link] : [])),
  );
  return clips.filter(
    (clip) => ids.has(clip.id) || (clip.link !== null && links.has(clip.link)),
  );
}

/** Auto-select razor may leave a source-restricted clip whole, including its linked group. */
function skipAutoClips(
  clips: Clip[],
  reasons: ReadonlyMap<Clip, string>,
  explicit: ReadonlySet<string>,
  onSkip: Batch["onSkip"],
): Set<string> {
  const skipped = new Set<string>();
  for (const [clip, reason] of reasons) {
    const group = withPartners(clips, [clip]);
    if (group.some((member) => explicit.has(member.id)))
      throw new TimelineError("unsupported", reason);
    for (const member of group) {
      if (skipped.has(member.id)) continue;
      skipped.add(member.id);
      onSkip(member, reason);
    }
  }
  return skipped;
}

/** A marked range targets the unlocked auto-select tracks. Ripples also move their followers. */
export function rangeTracks(timeline: Timeline, ripple: boolean): Set<number> {
  const own = timeline.tracks
    .filter((track) => track.autoSelect && !track.locked)
    .map((track) => track.index);
  return ripple ? rippleTracks(timeline, own) : new Set(own);
}

/** Sync lock admits following tracks. A locked track cannot be a target or a follower. */
export function rippleTracks(timeline: Timeline, own: number[]): Set<number> {
  const tracks = new Set(own);
  for (const { index, locked, syncLock } of timeline.tracks) {
    if (locked) tracks.delete(index);
    else if (syncLock) tracks.add(index);
  }
  return tracks;
}

/**
 * Whether every picture among `targets` plays over a video or a scene, as B-roll does over a
 * talking head. A still, title or shape under main footage is only its background.
 */
function liesOver(targets: Clip[], clips: Clip[]): boolean {
  const pictures = targets.filter((clip) => !isAudioKind(clip.kind));
  return (
    pictures.length > 0 &&
    pictures.every((clip) =>
      clips.some(
        (under) =>
          under.track < clip.track &&
          (under.kind === "video" || under.kind === "composition") &&
          !targets.includes(under) &&
          overlaps(under, clip),
      ),
    )
  );
}

const overlaps = (a: Clip, b: Clip) =>
  a.start < clipEnd(b) && b.start < clipEnd(a);

type ReportCut = (
  track: number,
  framesRemoved: number,
  clipsRemoved?: number,
) => void;

function rippleObserver(
  timeline: Timeline,
  own: number[],
  observe?: RippleCutObserver,
): ReportCut | undefined {
  if (!observe) return;
  const targets = new Set(own);
  return (index, framesRemoved, clipsRemoved = 0) => {
    const track = timeline.tracks.find((track) => track.index === index);
    if (track && !track.locked && !targets.has(index))
      observe(
        index,
        track.name || trackLabel(timeline, index),
        framesRemoved,
        clipsRemoved,
      );
  };
}

type ReportGap = (track: number, frames: number, words: boolean) => void;

/**
 * Reports empty frames an edit left on a track other than its own, by the track's name. `tell`
 * gives one notice for the tracks left empty in place of cut words.
 */
function gapObserver(
  timeline: Timeline,
  own: readonly number[],
  { onRippleGap, onNotice }: Pick<Batch, "onRippleGap" | "onNotice">,
) {
  const silenced = new Map<number, number>();
  const report: ReportGap = (index, frames, words) => {
    if (words) silenced.set(index, frames);
    const track = timeline.tracks.find((track) => track.index === index);
    onRippleGap?.(index, track?.name || trackLabel(timeline, index), frames);
  };
  const tell = () => {
    if (!silenced.size) return;
    const names = [...silenced.keys()].map((index) =>
      trackName(timeline, index),
    );
    const seconds = frameTime(Math.max(...silenced.values()), timeline.fps);
    onNotice(
      `This left ${names.join(", ")} empty for ${Number(seconds.toFixed(1))} s, where cut words would have come back.`,
    );
  };
  return { own, report, tell };
}

/** First range that ends past this frame, or ranges.length. Ends must be sorted. */
export function firstRangeEndingAfter(
  ranges: readonly (readonly [number, number])[],
  frame: number,
) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid]![1] <= frame) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Maps each sorted disjoint range to the clips on `tracks` that overlap it, preserving `clips`
 * order inside every bucket in O(N log R + K).
 */
function collectReachedByRange(
  clips: readonly Clip[],
  tracks: ReadonlySet<number>,
  ranges: readonly (readonly [number, number])[],
): Clip[][] {
  const reached: Clip[][] = Array.from({ length: ranges.length }, () => []);
  if (!ranges.length) return reached;
  for (const clip of clips) {
    if (!tracks.has(clip.track)) continue;
    const end = clipEnd(clip);
    const first = firstRangeEndingAfter(ranges, clip.start);
    for (let i = first; i < ranges.length && ranges[i]![0] < end; i++)
      reached[i]!.push(clip);
  }
  return reached;
}

/**
 * Reports the time removed on each track, where a place is one interval on a track, including when
 * it crosses an existing edit point. Returns `whole`, the clips the time takes off whole by track;
 * pass the same map to collect across several calls.
 */
function reportRemovedTime(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  from: (track: number) => number,
  duration: number,
  report?: ReportCut,
  fixed?: ReadonlySet<string>,
  whole = new Map<number, Clip[]>(),
) {
  const removed = new Map<number, [number, number][]>();
  for (const clip of clips) {
    if (!tracks.has(clip.track) || fixed?.has(clip.id)) continue;
    const start = from(clip.track);
    const first = Math.max(start, clip.start);
    const last = Math.min(start + duration, clipEnd(clip));
    if (last <= first) continue;
    const intervals = removed.get(clip.track);
    if (intervals) intervals.push([first, last]);
    else removed.set(clip.track, [[first, last]]);
    if (first === clip.start && last === clipEnd(clip)) {
      const list = whole.get(clip.track);
      if (list) list.push(clip);
      else whole.set(clip.track, [clip]);
    }
  }
  if (report)
    for (const [track, intervals] of removed)
      report(
        track,
        mergeRanges(intervals).reduce(
          (sum, [start, end]) => sum + end - start,
          0,
        ),
        whole.get(track)?.length,
      );
  return whole;
}

/** What to do instead, after "Would also remove N clips on V2." */
const removalAdvice = {
  remove: (them: string) => `Select ${them} too, or lift with X.`,
  trim: (them: string) =>
    `Lift ${them} with X first, or move ${them} out of the way.`,
  range: () => "Turn on auto select there, or lift with X.",
  /** A lift refuses too while a range clip's linked partner is on such a track. */
  linkedRange: () => "Turn on auto select there.",
};

/**
 * The selected clips, each with its linked partners, that a ripple delete removes other clips for:
 * a music bed or an adjustment layer over many shots, selected with a shorter clip. One is long
 * when an unselected clip it would remove lies within its span and outside the time the selected
 * clips that remove nothing on their own cover. Empty unless the selection also holds such a clip,
 * and empty when a clip in the way lies within that time, since deselecting would not clear it.
 */
function longSelected(
  clips: Clip[],
  named: readonly Clip[],
  whole: ReadonlyMap<number, readonly Clip[]>,
): Clip[][] {
  if (!whole.size || named.length < 2) return [];
  const removed = [...whole.values()].flat();
  const groups = [
    ...new Map(
      named.map((clip) => [
        clip.link ?? clip.id,
        [
          clip,
          ...withPartners(clips, [clip]).filter((other) => other !== clip),
        ],
      ]),
    ).values(),
  ].map((members) => ({
    members,
    from: Math.min(...members.map((clip) => clip.start)),
    to: Math.max(...members.map(clipEnd)),
  }));
  const within = (clip: Clip, [from, to]: readonly [number, number]) =>
    from <= clip.start && clipEnd(clip) <= to;
  const holds = (group: (typeof groups)[number]) =>
    removed.filter((clip) => within(clip, [group.from, group.to]));
  const short = mergeRanges(
    groups
      .filter((group) => !holds(group).length)
      .map(({ from, to }) => [from, to] as const),
  );
  // Deselecting the long clips would still be refused for a clip in the way within the rest.
  if (removed.some((clip) => short.some((range) => within(clip, range))))
    return [];
  const long = groups.filter((group) =>
    holds(group).some((clip) => !short.some((range) => within(clip, range))),
  );
  return long.length < groups.length ? long.map(({ members }) => members) : [];
}

/**
 * A ripple never takes a whole clip off a track unless that clip was what it was asked to remove:
 * `whole` holds the others by track, and any refuses the edit, naming their tracks and carrying
 * their ids, so the editor marks them and an agent can act on them. Clips the ripple only splits or
 * shortens are cut as before. When `long` selected clips are why, the refusal names and marks those
 * instead, since deselecting them is the fix.
 */
function refuseWholeRemovals(
  timeline: Timeline,
  whole: ReadonlyMap<number, readonly Clip[]>,
  advice: keyof typeof removalAdvice,
  long: readonly (readonly Clip[])[] = [],
) {
  if (!whole.size) return;
  const track = (index: number) =>
    timeline.tracks.find((track) => track.index === index);
  const audio = (index: number) => Number(track(index)?.kind === "audio");
  const names = [...whole.keys()]
    .toSorted((a, b) => audio(a) - audio(b) || a - b)
    .map((index) => track(index)?.name || trackLabel(timeline, index));
  const count = [...whole.values()].flat().length;
  const removes = `Would also remove ${count} clip${count === 1 ? "" : "s"} on ${names.join(", ")}`;
  const [first, second, third] = long.map(([clip]) => clipName(clip!));
  const because = third
    ? `${long.length} long clips are selected`
    : second
      ? `${first} and ${second} are selected`
      : `${first} is selected`;
  throw new TimelineError(
    "unsupported",
    long.length
      ? `${removes}, because ${because}. Deselect ${long.length === 1 ? "it" : "them"} to ripple delete the rest.`
      : `${removes}. ${removalAdvice[advice](count === 1 ? "it" : "them")}`,
    undefined,
    undefined,
    long.length ? "long_selected" : "removes_clips",
    (long.length ? long.flat() : [...whole.values()].flat()).map(
      (clip) => clip.id,
    ),
  );
}

/**
 * Insert ripple: clips at or after the edit point move by `delta`, and a
 * linked group moves whole when any member does. A partner it pulls must land in free space.
 */
function shiftAfter(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  editPoint: (track: number) => number,
  delta: number,
  fixed: ReadonlySet<string> = new Set(),
): Clip[] {
  const qualifies = (clip: Clip) =>
    !fixed.has(clip.id) &&
    tracks.has(clip.track) &&
    clip.start >= editPoint(clip.track);
  const links = new Set(
    clips.filter(qualifies).flatMap((clip) => (clip.link ? [clip.link] : [])),
  );
  const pulled = new Set<string>();
  const next = clips.map((clip) => {
    if (fixed.has(clip.id)) return clip;
    if (!qualifies(clip)) {
      if (clip.link === null || !links.has(clip.link)) return clip;
      pulled.add(clip.id);
    }
    return { ...clip, start: clip.start + delta };
  });
  const overlap = findOverlap(next, pulled);
  const blocked =
    next.find((clip) => pulled.has(clip.id) && clip.start < 0) ??
    (overlap && (pulled.has(overlap.clip.id) ? overlap.clip : overlap.other));
  if (blocked)
    throw new TimelineError(
      "unsupported",
      `Linked clips ${next
        .filter((clip) => clip.link === blocked.link)
        .map((clip) => clip.id)
        .join(
          ", ",
        )} cannot move together here without leaving the timeline or overlapping another clip.`,
    );
  return next;
}

/** A track as its header names it: V1 for the first video track, A2 for the second audio one. */
export function trackLabel(timeline: Pick<Timeline, "tracks">, index: number) {
  const kind = timeline.tracks.find((track) => track.index === index)!.kind;
  const number = timeline.tracks.filter(
    (track) => track.kind === kind && track.index <= index,
  ).length;
  return `${kind === "audio" ? "A" : "V"}${number}`;
}

export const trackName = (timeline: Timeline, index: number) =>
  timeline.tracks.find((track) => track.index === index)?.name ||
  trackLabel(timeline, index);

const frameCount = (frames: number) =>
  `${frames} ${frames === 1 ? "frame" : "frames"}`;

/**
 * The empty time around `frame` on a track: from the end of the clip before it, or the timeline's
 * start, to the start of the clip after it. Null inside a clip and after a track's last clip,
 * which is not a gap.
 */
export function gapAt(
  timeline: Pick<Timeline, "clips">,
  track: number,
  frame: number,
): { from: number; to: number } | null {
  let from = 0;
  let to = Infinity;
  for (const clip of timeline.clips) {
    if (clip.track !== track) continue;
    const end = clipEnd(clip);
    if (clip.start <= frame && frame < end) return null;
    if (end <= frame) from = Math.max(from, end);
    else to = Math.min(to, clip.start);
  }
  return to === Infinity ? null : { from, to };
}

/**
 * Whether a clip keeps a gap open. Captions run over the whole video and follow the words, so they
 * only do when the gap holds all of them.
 */
const fillsGap = (clip: Clip, from: number, to: number) =>
  clip.start < to &&
  clipEnd(clip) > from &&
  (!clip.captions || (clip.start >= from && clipEnd(clip) <= to));

/** The empty time before and between `clips`, in order. */
function emptyRanges(clips: readonly Clip[]) {
  const ranges: (readonly [number, number])[] = [];
  let end = 0;
  for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
    if (clip.start > end) ranges.push([end, clip.start]);
    end = Math.max(end, clipEnd(clip));
  }
  return ranges;
}

const laneGaps = (clips: readonly Clip[], track: number) =>
  emptyRanges(clips.filter((clip) => clip.track === track));

/**
 * The time `closeGaps` takes out: where nothing plays on the lowest picture track, or the lowest
 * sound track without one, nor on any track that ripples with it. A gap stays when closing it
 * would move linked clips by different amounts.
 */
export function closableGaps(timeline: Timeline) {
  const { clips } = timeline;
  const used = new Set(clips.map((clip) => clip.track));
  const lane = timeline.tracks
    .filter((track) => used.has(track.index))
    .sort(
      (a, b) =>
        Number(a.kind === "audio") - Number(b.kind === "audio") ||
        a.index - b.index,
    )[0];
  if (!lane)
    throw new TimelineError("out_of_bounds", "There are no gaps to close.");
  if (lane.locked)
    throw new TimelineError(
      "locked",
      `Track ${trackLabel(timeline, lane.index)} is locked.`,
    );
  const tracks = rippleTracks(timeline, [lane.index]);
  const moving = clips.filter((clip) => tracks.has(clip.track));
  const captions = moving.filter((clip) => clip.captions);
  const links = new Map<string, { first: number; last: number }>();
  for (const { link, start } of moving) {
    if (!link) continue;
    const group = links.get(link);
    links.set(link, {
      first: Math.min(group?.first ?? start, start),
      last: Math.max(group?.last ?? start, start),
    });
  }
  for (const { link, track } of clips) {
    const group = link && !tracks.has(track) && links.get(link);
    if (group) group.first = 0;
  }
  const apart = [...links.values()].filter(({ first, last }) => first < last);
  const ranges = emptyRanges(moving.filter((clip) => !clip.captions)).filter(
    ([from, to]) =>
      !captions.some((clip) => fillsGap(clip, from, to)) &&
      !apart.some(({ first, last }) => first < to && to <= last),
  );
  return { lane, tracks, ranges };
}

/** Says which tracks keep the gaps left in `clips` open. */
function gapHolders(
  timeline: Timeline,
  clips: readonly Clip[],
  tracks: ReadonlySet<number>,
  left: readonly (readonly [number, number])[],
) {
  const holding = new Set<number>();
  for (const clip of clips)
    if (
      tracks.has(clip.track) &&
      left.some(([from, to]) => fillsGap(clip, from, to))
    )
      holding.add(clip.track);
  const gaps = `${left.length} gap${left.length === 1 ? "" : "s"}`;
  if (!holding.size)
    return `Left ${gaps} that would put linked clips out of sync.`;
  const names = [...holding]
    .sort((a, b) => a - b)
    .map((track) => trackLabel(timeline, track))
    .join(", ");
  return `Left ${gaps} with clips on ${names}. Turn off sync lock on a track to close gaps without it.`;
}

interface OneParamEdit {
  edit: (by: number) => Timeline;
  probe: (by: number) => TimelineError | null;
  estimate: (sign: 1 | -1) => number;
}

interface UntouchedTrackIndex {
  clips: Clip[];
  maxEnd: number[];
}

function indexUntouchedTrack(clips: Clip[]): UntouchedTrackIndex {
  clips.sort((a, b) => a.start - b.start);
  const maxEnd = new Array<number>(clips.length);
  let running = -Infinity;
  for (let i = 0; i < clips.length; i++) {
    const end = clipEnd(clips[i]!);
    if (end > running) running = end;
    maxEnd[i] = running;
  }
  return { clips, maxEnd };
}

function overlapsUntouched(
  index: UntouchedTrackIndex,
  start: number,
  end: number,
): boolean {
  const { clips, maxEnd } = index;
  let low = 0;
  let high = clips.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (clips[mid]!.start < end) low = mid + 1;
    else high = mid;
  }
  return low > 0 && maxEnd[low - 1]! > start;
}

function makeScopedProbe(
  before: Timeline,
  edit: (by: number) => Timeline,
  affectedEntries: readonly { index: number; clip: Clip }[],
  affectedIds: ReadonlySet<string>,
  transform: (clip: Clip, by: number) => Clip,
  movesPlacement: boolean,
  untouchedByTrack: ReadonlyMap<number, UntouchedTrackIndex>,
): (by: number) => TimelineError | null {
  // Fall back to full attempt if the input timeline already violates bounds or has unsynced source grades.
  for (const clip of before.clips) {
    if (
      !affectedIds.has(clip.id) &&
      (clip.duration < 1 ||
        clip.start < 0 ||
        clip.track < 0 ||
        (clip.mediaStart !== null && round6(clip.mediaStart) < 0))
    )
      return (by) => attempt(before, edit(by));
    if (followSourceGrade(clip, before.sourceGrades) !== clip)
      return (by) => attempt(before, edit(by));
  }
  const locked = new Set<number>();
  for (const track of before.tracks) if (track.locked) locked.add(track.index);
  const affectedTracks = new Set<number>();
  let hasTransitions = false;
  for (const { clip } of affectedEntries) {
    affectedTracks.add(clip.track);
    if (clip.transitionIn || clip.transitionOut) hasTransitions = true;
  }
  let untouchedOutByTrackEnd:
    Map<string, { index: number; clip: Clip }[]> | undefined;
  let untouchedInByTrackStart:
    Map<string, { index: number; clip: Clip }[]> | undefined;
  let wasRoomCache: Map<string, number> | undefined;
  let previousById: Map<string, Clip> | undefined;
  if (hasTransitions) {
    untouchedOutByTrackEnd = new Map();
    untouchedInByTrackStart = new Map();
    wasRoomCache = new Map();
    previousById = new Map();
    for (let index = 0; index < before.clips.length; index++) {
      const clip = before.clips[index]!;
      previousById.set(clip.id, clip);
      if (affectedIds.has(clip.id) || !affectedTracks.has(clip.track)) continue;
      if (clip.transitionOut) {
        const key = `${clip.track}:${clipEnd(clip)}`;
        const list = untouchedOutByTrackEnd.get(key);
        if (list) list.push({ index, clip });
        else untouchedOutByTrackEnd.set(key, [{ index, clip }]);
      }
      if (clip.transitionIn) {
        const key = `${clip.track}:${clip.start}`;
        const list = untouchedInByTrackStart.get(key);
        if (list) list.push({ index, clip });
        else untouchedInByTrackStart.set(key, [{ index, clip }]);
      }
    }
  }
  return (by: number): TimelineError | null => {
    try {
      const edited: { index: number; old: Clip; clip: Clip }[] = new Array(
        affectedEntries.length,
      );
      for (let i = 0; i < affectedEntries.length; i++) {
        const entry = affectedEntries[i]!;
        edited[i] = {
          index: entry.index,
          old: entry.clip,
          clip: transform(entry.clip, by),
        };
      }
      if (hasTransitions) {
        const editedOutByTrackEnd = new Map<
          string,
          { index: number; clip: Clip }[]
        >();
        const incomingCandidates: { index: number; clip: Clip }[] = [];
        const seenIncoming = new Set<number>();
        for (const entry of edited) {
          if (entry.clip.transitionOut) {
            const key = `${entry.clip.track}:${clipEnd(entry.clip)}`;
            const list = editedOutByTrackEnd.get(key);
            if (list) list.push({ index: entry.index, clip: entry.clip });
            else
              editedOutByTrackEnd.set(key, [
                { index: entry.index, clip: entry.clip },
              ]);
            const untouchedIn = untouchedInByTrackStart!.get(key);
            if (untouchedIn)
              for (const item of untouchedIn)
                if (!seenIncoming.has(item.index)) {
                  seenIncoming.add(item.index);
                  incomingCandidates.push(item);
                }
          }
          if (entry.clip.transitionIn && !seenIncoming.has(entry.index)) {
            seenIncoming.add(entry.index);
            incomingCandidates.push({ index: entry.index, clip: entry.clip });
          }
        }
        if (incomingCandidates.length > 1)
          incomingCandidates.sort((a, b) => a.index - b.index);
        for (const { clip: incoming } of incomingCandidates) {
          const transition = incoming.transitionIn;
          if (!transition) continue;
          const key = `${incoming.track}:${incoming.start}`;
          let outgoing: Clip | undefined;
          let outgoingIndex = Infinity;
          for (const bucket of [
            editedOutByTrackEnd.get(key),
            untouchedOutByTrackEnd!.get(key),
          ]) {
            if (!bucket) continue;
            for (const item of bucket) {
              if (
                item.index < outgoingIndex &&
                item.clip.id !== incoming.id &&
                sameTransition(item.clip.transitionOut, transition)
              ) {
                outgoingIndex = item.index;
                outgoing = item.clip;
              }
            }
          }
          if (!outgoing) continue;
          const wasOut = previousById!.get(outgoing.id);
          const wasIn = previousById!.get(incoming.id);
          if (wasOut === outgoing && wasIn === incoming) continue;
          const room = transitionRoom(
            before.fps,
            outgoing,
            incoming,
            transition.alignment,
          );
          if (room.frames >= transition.duration) continue;
          if (wasOut && wasIn) {
            const cacheKey = `${outgoing.id}\0${incoming.id}`;
            let wasFrames = wasRoomCache!.get(cacheKey);
            if (wasFrames === undefined) {
              wasFrames = transitionRoom(
                before.fps,
                wasOut,
                wasIn,
                transition.alignment,
              ).frames;
              wasRoomCache!.set(cacheKey, wasFrames);
            }
            if (wasFrames < transition.duration) continue;
          }
          return new TimelineError(
            "out_of_bounds",
            `The ${transition.duration}-frame transition between ${clipName(outgoing)} and ${clipName(incoming)} would not fit, since ${room.reason}.`,
          );
        }
      }
      const moved = new Set<string>();
      for (const { old, clip } of edited) {
        validateClipBounds(clip);
        if (old === clip) continue;
        validateChangedClip(clip, old, before.fps, locked, moved);
      }
      if (movesPlacement && moved.size > 0) {
        for (const track of affectedTracks) {
          const onTrack: Clip[] = [];
          for (const { clip } of edited)
            if (clip.track === track) onTrack.push(clip);
          if (!onTrack.length) continue;
          const untouched = untouchedByTrack.get(track);
          for (let i = 0; i < onTrack.length; i++) {
            const clip = onTrack[i]!;
            const isMoved = moved.has(clip.id);
            const end = clipEnd(clip);
            if (
              isMoved &&
              untouched &&
              overlapsUntouched(untouched, clip.start, end)
            )
              return new TimelineError(
                "overlap",
                `Clip ${clip.id} would overlap another clip on track ${track}.`,
                undefined,
                track,
              );
            for (let j = i + 1; j < onTrack.length; j++) {
              const other = onTrack[j]!;
              if (
                (isMoved || moved.has(other.id)) &&
                clip.start < clipEnd(other) &&
                other.start < end
              )
                return new TimelineError(
                  "overlap",
                  `Clip ${clip.id} would overlap ${other.id} on track ${track}.`,
                  undefined,
                  track,
                );
            }
          }
        }
      }
      return null;
    } catch (error) {
      if (error instanceof TimelineError) return error;
      throw error;
    }
  };
}

/**
 * Slip each selected clip and any linked partners with a source just once.
 * Both edges move together, so keyframes and volume points follow their content as in a trim.
 */
function slipEdit(
  timeline: Timeline,
  named: Clip[],
  linked: boolean,
): OneParamEdit {
  const members = new Set(
    (linked ? withPartners(timeline.clips, named) : named).filter(
      (member) => member.mediaStart !== null,
    ),
  );
  const affectedEntries: { index: number; clip: Clip }[] = [];
  const affectedIds = new Set<string>();
  for (let index = 0; index < timeline.clips.length; index++) {
    const member = timeline.clips[index]!;
    if (!members.has(member)) continue;
    affectedEntries.push({ index, clip: member });
    affectedIds.add(member.id);
  }
  const transform = (member: Clip, by: number): Clip => ({
    ...windowClip(
      member,
      member.start + by,
      clipEnd(member) + by,
      timeline.fps,
      "trim",
      true,
    ),
    start: member.start,
  });
  const edit = (by: number): Timeline => ({
    ...timeline,
    clips: timeline.clips.map((member) =>
      members.has(member) ? transform(member, by) : member,
    ),
  });
  const locked = new Set(
    timeline.tracks.filter((track) => track.locked).map((track) => track.index),
  );
  const estimate = (sign: 1 | -1) => {
    let limit = Infinity;
    for (const { clip: member } of affectedEntries) {
      if (locked.has(member.track)) return 0;
      if (sign === -1) {
        let avail = framesBeforeIn(member, timeline.fps);
        if (member.transitionIn) {
          const { alignment, duration } = member.transitionIn;
          const needed =
            alignment === "start"
              ? 0
              : alignment === "end"
                ? duration
                : Math.floor(duration / 2);
          avail -= needed;
        }
        if (avail < limit) limit = avail;
      } else {
        let avail = framesAfterOut(member, timeline.fps);
        if (member.transitionOut) {
          const { alignment, duration } = member.transitionOut;
          const needed =
            alignment === "end"
              ? 0
              : alignment === "start"
                ? duration
                : Math.ceil(duration / 2);
          avail -= needed;
        }
        if (avail < limit) limit = avail;
      }
    }
    return Math.max(0, limit);
  };
  const probe = makeScopedProbe(
    timeline,
    edit,
    affectedEntries,
    affectedIds,
    transform,
    false,
    new Map(),
  );
  return { edit, probe, estimate };
}

/**
 * A slide as a function of its frames. The named clips and their partners move as one block,
 * keeping their source. On each of their tracks the clip ending where the block starts and the
 * clip starting where it ends trim to follow, and so do those neighbours' linked partners, as a
 * trim moves a partner's edge with its own. A gap beside the block shrinks or grows instead. A clip
 * that would trim on both sides lies inside the block, which is refused.
 */
function slideEdit(timeline: Timeline, named: Clip[]): OneParamEdit {
  const { clips, fps } = timeline;
  const byLink = new Map<string, Clip[]>();
  const byTrack = new Map<number, Clip[]>();
  for (const clip of clips) {
    if (clip.link) {
      const group = byLink.get(clip.link);
      if (group) group.push(clip);
      else byLink.set(clip.link, [clip]);
    }
    const list = byTrack.get(clip.track);
    if (list) list.push(clip);
    else byTrack.set(clip.track, [clip]);
  }
  const addPartners = (seed: readonly Clip[], target: Set<string>) => {
    for (const clip of seed) {
      target.add(clip.id);
      if (clip.link)
        for (const partner of byLink.get(clip.link) ?? [])
          target.add(partner.id);
    }
  };
  const members = new Set<string>();
  addPartners(named, members);
  const starts = new Set<string>();
  const ends = new Set<string>();
  for (const member of clips) {
    if (!members.has(member.id)) continue;
    const trackClips = byTrack.get(member.track) ?? [];
    let left: Clip | undefined;
    let right: Clip | undefined;
    const memberEnd = clipEnd(member);
    for (const other of trackClips) {
      if (members.has(other.id)) continue;
      if (!left && clipEnd(other) === member.start) left = other;
      if (!right && other.start === memberEnd) right = other;
      if (left && right) break;
    }
    if (left) addPartners([left], ends);
    if (right) addPartners([right], starts);
  }
  const inside = clips.find((clip) => starts.has(clip.id) && ends.has(clip.id));
  if (inside)
    throw new TimelineError(
      "unsupported",
      `${clipName(inside)} is between clips that slide, so they cannot slide as one block. Select it too, or slide them apart.`,
    );
  const affectedIds = new Set<string>([...members, ...starts, ...ends]);
  const affectedEntries: { index: number; clip: Clip }[] = [];
  const affectedTracks = new Set<number>();
  for (let index = 0; index < clips.length; index++) {
    const clip = clips[index]!;
    if (!affectedIds.has(clip.id)) continue;
    affectedEntries.push({ index, clip });
    affectedTracks.add(clip.track);
  }
  const untouchedByTrack = new Map<number, UntouchedTrackIndex>();
  for (const track of affectedTracks) {
    const untouched = (byTrack.get(track) ?? []).filter(
      (clip) => !affectedIds.has(clip.id),
    );
    if (untouched.length)
      untouchedByTrack.set(track, indexUntouchedTrack(untouched));
  }
  const transform = (clip: Clip, by: number): Clip =>
    members.has(clip.id)
      ? { ...clip, start: clip.start + by }
      : windowClip(
          clip,
          clip.start + (starts.has(clip.id) ? by : 0),
          clipEnd(clip) + (ends.has(clip.id) ? by : 0),
          fps,
          "trim",
        );
  const edit = (by: number): Timeline => ({
    ...timeline,
    clips: clips.map((clip) =>
      affectedIds.has(clip.id) ? transform(clip, by) : clip,
    ),
  });
  const locked = new Set(
    timeline.tracks.filter((track) => track.locked).map((track) => track.index),
  );
  const estimate = (sign: 1 | -1) => {
    let limit = Infinity;
    for (const { clip } of affectedEntries) {
      if (locked.has(clip.track)) return 0;
      const isMember = members.has(clip.id);
      const isStart = starts.has(clip.id);
      const isEnd = ends.has(clip.id);
      const untouched = untouchedByTrack.get(clip.track);
      if (sign === -1) {
        if (isMember || isStart) {
          if (clip.start < limit) limit = clip.start;
          if (untouched) {
            let low = 0;
            let high = untouched.clips.length;
            while (low < high) {
              const mid = (low + high) >> 1;
              if (untouched.clips[mid]!.start < clip.start) low = mid + 1;
              else high = mid;
            }
            if (low > 0) {
              const gap = clip.start - untouched.maxEnd[low - 1]!;
              if (gap < limit) limit = gap;
            }
          }
        }
        if (isStart && clip.mediaStart !== null && !clip.versionSilent) {
          const avail = framesBeforeIn(clip, fps);
          if (avail < limit) limit = avail;
        }
        if (isEnd) {
          const avail = clip.duration - 1;
          if (avail < limit) limit = avail;
        }
      } else {
        if (isMember || isEnd) {
          const end = clipEnd(clip);
          if (untouched) {
            let low = 0;
            let high = untouched.clips.length;
            while (low < high) {
              const mid = (low + high) >> 1;
              if (untouched.clips[mid]!.start < end) low = mid + 1;
              else high = mid;
            }
            if (low < untouched.clips.length) {
              const gap = untouched.clips[low]!.start - end;
              if (gap < limit) limit = gap;
            }
          }
        }
        if (isStart) {
          const avail = clip.duration - 1;
          if (avail < limit) limit = avail;
        }
        if (
          isEnd &&
          clip.sourceDuration !== null &&
          clip.mediaStart !== null &&
          !clip.versionSilent
        ) {
          const avail = framesAfterOut(clip, fps);
          if (avail < limit) limit = avail;
        }
      }
    }
    return Math.max(0, limit);
  };
  const probe = makeScopedProbe(
    timeline,
    edit,
    affectedEntries,
    affectedIds,
    transform,
    true,
    untouchedByTrack,
  );
  return { edit, probe, estimate };
}

/**
 * Refuses an edit that would shorten an existing transition. An already short transition is
 * left to fit as it can.
 */
function assertTransitionsFit(before: Timeline, after: Timeline) {
  let hasIncoming = false;
  for (const clip of after.clips) {
    if (clip.transitionIn) {
      hasIncoming = true;
      break;
    }
  }
  if (!hasIncoming) return;
  const ends = new Map<string, Clip[]>();
  for (const clip of after.clips) {
    if (!clip.transitionOut) continue;
    const key = `${clip.track}:${clipEnd(clip)}`;
    const bucket = ends.get(key);
    if (bucket) bucket.push(clip);
    else ends.set(key, [clip]);
  }
  if (!ends.size) return;
  let previous: Map<string, Clip> | undefined;
  for (const incoming of after.clips) {
    const transition = incoming.transitionIn;
    if (!transition) continue;
    const outgoing = ends
      .get(`${incoming.track}:${incoming.start}`)
      ?.find(
        (clip) =>
          clip.id !== incoming.id &&
          sameTransition(clip.transitionOut, transition),
      );
    if (!outgoing) continue;
    if (!previous)
      previous = new Map(before.clips.map((clip) => [clip.id, clip]));
    const wasOut = previous.get(outgoing.id);
    const wasIn = previous.get(incoming.id);
    if (wasOut === outgoing && wasIn === incoming) continue;
    const room = transitionRoom(
      after.fps,
      outgoing,
      incoming,
      transition.alignment,
    );
    if (room.frames >= transition.duration) continue;
    if (
      wasOut &&
      wasIn &&
      transitionRoom(before.fps, wasOut, wasIn, transition.alignment).frames <
        transition.duration
    )
      continue;
    throw new TimelineError(
      "out_of_bounds",
      `The ${transition.duration}-frame transition between ${clipName(outgoing)} and ${clipName(incoming)} would not fit, since ${room.reason}.`,
    );
  }
}

/** An edit's result as the engine takes it, or the refusal. */
function attempt(before: Timeline, after: Timeline) {
  try {
    assertTransitionsFit(before, after);
    settle(before, after);
    return null;
  } catch (error) {
    if (error instanceof TimelineError) return error;
    throw error;
  }
}

/** Refusals that say there is no more room; any other, such as a locked track, is not a limit. */
const outOfRoom = (error: TimelineError) =>
  error.code === "out_of_bounds" || error.code === "overlap";

const MAX_REACH = 1 << 24;

/**
 * How many frames a one-parameter edit can go in one direction before the engine refuses it,
 * seeded by an analytical estimate and verified through the scoped engine probe.
 */
function reachSide(plan: OneParamEdit, sign: 1 | -1) {
  const { probe } = plan;
  const firstError = probe(sign);
  if (firstError) return { frames: 0, error: firstError };
  const est = plan.estimate(sign);
  let fits = 1;
  let fails = 0;
  let error: TimelineError | null = null;
  if (!Number.isFinite(est)) {
    error = probe(sign * MAX_REACH);
    if (!error) return { frames: Infinity, error: null };
    fails = MAX_REACH;
  } else {
    const hint = Math.min(Math.max(1, Math.floor(est)), MAX_REACH);
    const hintError = hint === 1 ? null : probe(sign * hint);
    if (!hintError) {
      if (hint === MAX_REACH) return { frames: Infinity, error: null };
      fits = hint;
      const nextError = probe(sign * (hint + 1));
      if (nextError) return { frames: hint, error: nextError };
      fits = hint + 1;
      for (let step = 1; fits < MAX_REACH; step *= 2) {
        const candidate = Math.min(MAX_REACH, fits + step);
        error = probe(sign * candidate);
        if (error) {
          fails = candidate;
          break;
        }
        fits = candidate;
      }
      if (!error) return { frames: Infinity, error: null };
    } else {
      fails = hint;
      error = hintError;
      if (hint > 2) {
        const prevError = probe(sign * (hint - 1));
        if (!prevError) return { frames: hint - 1, error };
        fails = hint - 1;
        error = prevError;
      }
    }
  }
  while (fails - fits > 1) {
    const middle = (fits + fails) >> 1;
    const refusal = probe(sign * middle);
    if (refusal) {
      fails = middle;
      error = refusal;
    } else fits = middle;
  }
  return { frames: fits, error };
}

/** Applies a slip or slide, or refuses it with how far it can go and what stops it there. */
function within(
  before: Timeline,
  plan: OneParamEdit,
  { type, by }: Extract<Command, { type: "slip" | "slipClips" | "slide" }>,
  describe: (frames: number, later: boolean) => string,
) {
  const after = plan.edit(by);
  const refusal = attempt(before, after);
  if (refusal && !outOfRoom(refusal)) throw refusal;
  const sign: 1 | -1 = by > 0 ? 1 : -1;
  // A legal slip result is always reachable, but a slide can land clear past a neighbour.
  if (!refusal && (type !== "slide" || Math.abs(by) <= plan.estimate(sign)))
    return after;
  const side = reachSide(plan, sign);
  const error = side.error ?? refusal;
  if (!error || (!refusal && Math.abs(by) <= side.frames)) return after;
  // Run full attempt once at the exact boundary to guarantee identical refusal messaging.
  const exactError = Number.isFinite(side.frames)
    ? (attempt(before, plan.edit(sign * (side.frames + 1))) ?? error)
    : error;
  if (!outOfRoom(exactError)) throw exactError;
  const reason = exactError.message.replace(/\.$/, "");
  const limit = reason.charAt(0).toLowerCase() + reason.slice(1);
  throw new TimelineError(
    "out_of_bounds",
    side.frames
      ? `${describe(side.frames, by > 0)}: then ${limit}.`
      : `${describe(0, by > 0)}: ${limit}.`,
  );
}

const range = (plan: OneParamEdit) => {
  const earlier = reachSide(plan, -1);
  const later = reachSide(plan, 1);
  return { min: 0 - earlier.frames, max: later.frames };
};

/**
 * How far a clip can slip, in frames: negative shows earlier source. With `linked`, partners that
 * play a source slip too and limit it. Null when the clip has no source to slip.
 */
export function slipRange(timeline: Timeline, clip: Clip, linked = true) {
  if (clip.mediaStart === null) return null;
  return range(slipEdit(timeline, [clip], linked));
}

/** How far clips can slide as one block, in frames; none when they cannot form one. */
export function slideRange(timeline: Timeline, clips: Clip[]) {
  try {
    return range(slideEdit(timeline, clips));
  } catch (error) {
    if (error instanceof TimelineError) return { min: 0, max: 0 };
    throw error;
  }
}

/** Names the clip a split was refused for, and what stops it. */
export const splitRefused = (clip: Clip, reason: string) =>
  `${clipName(clip)} can't be split. ${reason}`;

function refuseRippleCut(
  clip: Clip,
  timeline: Timeline,
  edit: "ripple" | "lift" = "ripple",
): never {
  const track = trackLabel(timeline, clip.track);
  throw new TimelineError(
    "unsupported",
    `${clipName(clip)} on ${track} can't be cut here. ${clip.sourceRestrictions?.split ? `${clip.sourceRestrictions.split} ` : ""}Turn off ${edit === "lift" ? "auto-select" : "sync lock"} on ${track} to ${edit} without it.`,
  );
}

interface RippleTrimEdit {
  at: number;
  change: number;
}

/** Ripple the time opened or removed by one or more trimmed edges. */
function rippleTrim(
  timeline: Timeline,
  clips: Clip[],
  {
    edge,
    at,
    edits,
    targets,
    fixed,
    mint,
    copies,
    batch,
  }: {
    edge: "start" | "end";
    at: number;
    edits: ReadonlyMap<number, RippleTrimEdit>;
    targets: number[];
    fixed: ReadonlySet<string>;
    mint: Minting;
    copies: ReadonlyMap<string, string>;
    batch: Batch;
  },
): Timeline {
  const own = [...edits.keys()];
  const tracks = rippleTracks(timeline, targets);
  const report = rippleObserver(timeline, own, batch.onRippleCut);
  const gap = gapObserver(timeline, own, batch);
  const limits = followerLimits(timeline, batch.before ?? timeline);
  let { takenByRipple } = timeline;
  const groups = new Map<number, Set<number>>();
  for (const [track, { change }] of edits) {
    const group = groups.get(change) ?? new Set<number>();
    if (tracks.has(track)) group.add(track);
    groups.set(change, group);
  }
  const mixed = groups.size > 1;
  const cutStart = ({ at, change }: RippleTrimEdit) =>
    edge === "end" ? at + change : at;
  if (mixed) {
    const earliest = Math.min(
      ...[...edits.values()].filter(({ change }) => change).map(cutStart),
    );
    if (
      timeline.clips.some(
        (clip) =>
          tracks.has(clip.track) &&
          !edits.has(clip.track) &&
          clipEnd(clip) > earliest,
      )
    )
      throw new TimelineError(
        "unsupported",
        "These trims remove different lengths. Turn off sync lock on the other tracks to ripple them independently.",
      );
  }
  let next = clips;
  const whole = new Map<number, Clip[]>();
  const joined = new Map<string, string>();
  for (const [change, group] of groups) {
    if (change === 0) continue;
    const participating = mixed ? group : tracks;
    const editPoint = (track: number) => edits.get(track) ?? { at, change };
    const before = next;
    if (change < 0) {
      const from = (track: number) => cutStart(editPoint(track));
      reportRemovedTime(
        next,
        participating,
        from,
        -change,
        report,
        fixed,
        whole,
      );
      takenByRipple = takeByRipple(
        { ...timeline, takenByRipple },
        next.filter(
          ({ id, track }) => participating.has(track) && !fixed.has(id),
        ),
        from,
        -change,
      );
    }
    next =
      change < 0
        ? removeTime(
            next,
            participating,
            (track) => cutStart(editPoint(track)),
            -change,
            timeline,
            mint,
            fixed,
          )
        : openTime(
            next,
            participating,
            (track) => editPoint(track).at,
            change,
            timeline,
            mint,
            fixed,
            report,
            gap,
            joined,
            batch.canRejoin,
            limits,
          );
    if (change > 0)
      assertLinksInStep(
        timeline.clips,
        next,
        participating,
        copies,
        joined,
        timeline.fps,
      );
    if (mixed)
      assertRippleSync(
        { ...timeline, clips: before },
        next,
        participating,
        copies,
        "independent trims",
      );
  }
  assertRippleSync(timeline, next, tracks, copies);
  refuseWholeRemovals(timeline, whole, "trim");
  gap.tell();
  return { ...timeline, clips: next, takenByRipple };
}

/**
 * Linked clips on the ripple's `tracks` still play in step after it put time in: wherever two
 * partners played together in `before`, the timeline as it was, the clips that now play those
 * frames moved their source by the same frames, whether or not they still meet. A clip's frames now
 * play in its pieces, `copies` of it, or in the clip it rejoined, as `joined` records.
 */
function assertLinksInStep(
  before: readonly Clip[],
  after: readonly Clip[],
  tracks: ReadonlySet<number>,
  copies: ReadonlyMap<string, string>,
  joined: ReadonlyMap<string, string>,
  fps: Fps,
  edit = "trim",
) {
  const frame = secondsOf(frames(1, fps));
  // Where a moment of the old clip's source plays now, less where it played.
  const moved = (old: Clip, clip: Clip) => {
    if (old.mediaStart === null || clip.mediaStart === null) return;
    if (
      clip.mediaStart === old.mediaStart &&
      clip.playbackRate === old.playbackRate &&
      !hasRamp(clip) &&
      !hasRamp(old)
    )
      return (clip.start - old.start) * frame;
    const start = frames(clip.start, fps);
    const source = sourceAt(resolveClip(clip, fps), start);
    return secondsOf(
      subtract(start, positionAtSource(resolveClip(old, fps), source)),
    );
  };
  // If every partner moved equally, no overlap can have drifted. Only build
  // the piece index for splits, joins or differing offsets.
  if (!copies.size && !joined.size && before.length === after.length) {
    const shifts = new Map<string, number>();
    const together = before.every((old, i) => {
      if (!old.link || !tracks.has(old.track)) return true;
      const clip = after[i]!;
      if (old.id !== clip.id) return false;
      const by = moved(old, clip);
      if (by === undefined) return true;
      const previous = shifts.get(old.link);
      if (previous !== undefined) return previous === by;
      shifts.set(old.link, by);
      return true;
    });
    if (together) return;
  }
  const pieces = new Map<string, Clip[]>();
  for (const clip of after) {
    const origin = copies.get(clip.id) ?? clip.id;
    const list = pieces.get(origin);
    if (list) list.push(clip);
    else pieces.set(origin, [clip]);
  }
  const playing = (old: Clip) => {
    let id = old.id;
    while (!pieces.has(id) && joined.has(id)) id = joined.get(id)!;
    return pieces.get(id) ?? [];
  };
  // Each piece with where its frames played before, in frames.
  type Piece = { clip: Clip; by: number; from: number; to: number };
  const links = new Map<string, Piece[]>();
  for (const old of before) {
    if (!old.link || !tracks.has(old.track)) continue;
    for (const clip of playing(old)) {
      const by = moved(old, clip);
      if (by === undefined) continue;
      // Whole frames, and only those the clip played before: frames a trim added played nowhere.
      const frames = Math.round(by / frame);
      const piece = {
        clip,
        by,
        from: Math.max(old.start, clip.start - frames),
        to: Math.min(clipEnd(old), clipEnd(clip) - frames),
      };
      const list = links.get(old.link);
      if (list) list.push(piece);
      else links.set(old.link, [piece]);
    }
  }
  for (const group of links.values())
    for (const a of group)
      for (const b of group)
        if (
          a.from < b.to &&
          b.from < a.to &&
          Math.abs(a.by - b.by) >= frame / 2
        )
          throw new TimelineError(
            "unsupported",
            `Rippling this ${edit} would put ${clipName(a.clip)} out of step with ${clipName(b.clip)}, which is linked to it.`,
          );
}

/** Remove an interval on participating tracks, refusing cuts the source cannot represent. */
function removeTime(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  from: (track: number) => number,
  duration: number,
  timeline: Timeline,
  mint: Minting,
  fixed: ReadonlySet<string> = new Set(),
  shortening?: RangeShortening,
): Clip[] {
  return cutTime(
    clips,
    tracks,
    from,
    duration,
    timeline,
    mint,
    fixed,
    shortening,
  ).map((clip) =>
    !fixed.has(clip.id) &&
    tracks.has(clip.track) &&
    clip.start >= from(clip.track) + duration
      ? { ...clip, start: clip.start - duration }
      : clip,
  );
}

const compositionSpeed = (clip: Clip) =>
  new TimelineError(
    "unsupported",
    `Clip ${clip.id} is a composition. Speed changes video and audio only; trim it to change its length.`,
  );

/**
 * Graphics have no video or audio source frames to preserve after a gap, so time taken out of
 * their middle shortens them. An adjustment layer is cut, as its effect is timed to the footage below.
 */
const shortensThrough = (
  clip: Clip,
  footageScenes: Timeline["footageScenes"],
) =>
  clip.kind === "image" ||
  (clip.kind === "composition" &&
    !(clip.src !== null && footageScenes?.includes(clip.src))) ||
  (clip.kind === "element" && !clip.adjustment && !clip.holdsFootage);

type RangeShortening = {
  ids: ReadonlySet<string>;
  report: (from: number, clip: Clip) => void;
};

/** The clips a range shortens at their tails, with the envelopes they are left with. */
function shortenedTails(
  clips: readonly Clip[],
  tracks: ReadonlySet<number>,
  from: (track: number) => number,
  duration: number,
  fps: Fps,
  ids: ReadonlySet<string>,
) {
  const trim = new Map<string, Pick<Clip, "keyframes" | "automation">>();
  const spliceLinks = new Set<string>();
  for (const clip of clips) {
    const at = from(clip.track);
    const ripples = tracks.has(clip.track);
    if (
      ids.has(clip.id) &&
      ripples &&
      !hasRamp(clip) &&
      clip.start < at &&
      clipEnd(clip) > at + duration
    ) {
      const first = at - clip.start;
      const keyframes = closeKeyframes(clip, first, first + duration);
      const automation = closeAutomation(
        clip.automation,
        first,
        first + duration,
        fps,
      );
      if (keyframes !== undefined && automation !== undefined) {
        trim.set(clip.id, { keyframes, automation });
        continue;
      }
    }
    if (
      clip.link &&
      clipEnd(clip) > at &&
      (ripples || clip.start < at + duration)
    )
      spliceLinks.add(clip.link);
  }
  for (const clip of clips)
    if (clip.link && spliceLinks.has(clip.link)) trim.delete(clip.id);
  return trim;
}

/** The clips a ripple would cut in two to take out a range, rather than shorten. */
export function cutInTwo(
  clips: readonly Clip[],
  { from, to }: { from: number; to: number },
  timeline: Timeline,
  tracks: ReadonlySet<number>,
  shortenThrough: ReadonlySet<string>,
) {
  const trim = shortenedTails(
    clips,
    tracks,
    () => from,
    to - from,
    timeline.fps,
    shortenThrough,
  );
  return clips.filter(
    (clip) =>
      tracks.has(clip.track) &&
      clip.start < from &&
      clipEnd(clip) > to &&
      !trim.has(clip.id) &&
      !shortensThrough(clip, timeline.footageScenes),
  );
}

/** Clips by end, latest first: a binary max-heap. */
class EndHeap {
  private readonly items: Clip[] = [];
  constructor(clips: readonly Clip[]) {
    for (const clip of clips) this.push(clip);
  }
  peek(): Clip | undefined {
    return this.items[0];
  }
  push(clip: Clip) {
    const { items } = this;
    let index = items.push(clip) - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (clipEnd(items[parent]!) >= clipEnd(clip)) break;
      items[index] = items[parent]!;
      index = parent;
    }
    items[index] = clip;
  }
  pop() {
    const { items } = this;
    const last = items.pop();
    if (!items.length || !last) return;
    let index = 0;
    for (;;) {
      const left = index * 2 + 1;
      if (left >= items.length) break;
      const right = left + 1;
      const child =
        right < items.length && clipEnd(items[right]!) > clipEnd(items[left]!)
          ? right
          : left;
      if (clipEnd(items[child]!) <= clipEnd(last)) break;
      items[index] = items[child]!;
      index = child;
    }
    items[index] = last;
  }
}

/**
 * Ripple deletes `ranges`, sorted and apart in the original timeline's frames, exactly as
 * `removeTime` for each from the last back. Taken right to left, a range reaches only clips that
 * no later range moved, so each range cuts just the clips it reaches and every clip after one
 * moves once at the end, instead of every later clip being copied once per range. Linked partners
 * after the range temporarily enter `cutTime` at their shifted coordinates so `regroupLinks` sees
 * the exact overlap graph that `removeTime` one at a time produces, including for shortened clips
 * and partners on non-rippling tracks.
 */
function removeTimes(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  ranges: readonly (readonly [number, number])[],
  timeline: Timeline,
  mint: Minting,
  shortening?: RangeShortening,
): Clip[] {
  if (!ranges.length) return clips;
  // Equal-length dissolves on either side of a removed shot belong to
  // separate cuts. Clear their exposed edges before the ripple brings them together.
  if (clips.some((clip) => clip.transitionIn || clip.transitionOut)) {
    const boundaries = new Set(ranges.flat());
    clips = clips.map((clip) => {
      if (!tracks.has(clip.track)) return clip;
      const dropIn = clip.transitionIn && boundaries.has(clip.start);
      const dropOut = clip.transitionOut && boundaries.has(clipEnd(clip));
      return dropIn || dropOut
        ? {
            ...clip,
            ...(dropIn && { transitionIn: null }),
            ...(dropOut && { transitionOut: null }),
          }
        : clip;
    });
  }
  if (ranges.length === 1) {
    const [from, to] = ranges[0]!;
    return removeTime(
      clips,
      tracks,
      () => from,
      to - from,
      timeline,
      mint,
      undefined,
      shortening,
    );
  }
  // Prefix sums of removed durations so any clip's shift from ranges [afterIndex..] is O(log R).
  const ends = new Array<number>(ranges.length);
  const before = new Array<number>(ranges.length + 1);
  before[0] = 0;
  for (let i = 0; i < ranges.length; i++) {
    const [from, to] = ranges[i]!;
    ends[i] = to;
    before[i + 1] = before[i]! + to - from;
  }
  const shiftAt = (start: number, afterIndex: number) => {
    let low = afterIndex;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (ends[middle]! <= start) low = middle + 1;
      else high = middle;
    }
    return before[low]! - before[afterIndex]!;
  };
  // The order a range at a time leaves the clips in: as they were, with new pieces after them.
  const order = new Map<string, number>();
  const live = new Map<string, Clip>();
  const linked = new Map<string, Set<string>>();
  const join = ({ id, link }: Clip) => {
    if (!link) return;
    let group = linked.get(link);
    if (!group) {
      group = new Set();
      linked.set(link, group);
    }
    group.add(id);
  };
  const rippling: Clip[] = [];
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    order.set(clip.id, i);
    live.set(clip.id, clip);
    join(clip);
    if (tracks.has(clip.track)) rippling.push(clip);
  }
  // Clips that ripple, latest end first. A range reaches those ending after its start; one that
  // starts at or after the range's end is past every range still to come.
  const ending = new EndHeap(rippling);
  for (let k = ranges.length - 1; k >= 0; k--) {
    const [from, to] = ranges[k]!;
    const reached: Clip[] = [];
    for (
      let clip = ending.peek();
      clip && clipEnd(clip) > from;
      clip = ending.peek()
    ) {
      ending.pop();
      // An earlier cut replaced it.
      if (live.get(clip.id) !== clip) continue;
      if (clip.start < to) reached.push(clip);
    }
    if (!reached.length) continue;
    const ids = new Set<string>();
    for (const clip of reached) {
      ids.add(clip.id);
      if (clip.link) for (const id of linked.get(clip.link) ?? []) ids.add(id);
    }
    const pool = [...ids]
      .map((id) => live.get(id)!)
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    // Project later rippling partners to their exact post-later-ranges coordinates for link regrouping.
    let shiftedMeta:
      Map<string, { shift: number; original: Clip; shifted: Clip }> | undefined;
    const cutInput = pool.map((clip) => {
      if (!tracks.has(clip.track) || clip.start < to) return clip;
      const shift = shiftAt(clip.start, k + 1);
      if (!shift) return clip;
      const shifted = { ...clip, start: clip.start - shift };
      if (!shiftedMeta) shiftedMeta = new Map();
      shiftedMeta.set(clip.id, { shift, original: clip, shifted });
      return shifted;
    });
    const cut = cutTime(
      cutInput,
      tracks,
      () => from,
      to - from,
      timeline,
      mint,
      undefined,
      shortening,
    );
    for (const clip of pool) {
      if (clip.link) linked.get(clip.link)!.delete(clip.id);
      live.delete(clip.id);
    }
    for (const raw of cut) {
      const meta = shiftedMeta?.get(raw.id);
      const clip = !meta
        ? raw
        : raw === meta.shifted
          ? meta.original
          : { ...raw, start: raw.start + meta.shift };
      if (!order.has(clip.id)) order.set(clip.id, order.size);
      live.set(clip.id, clip);
      join(clip);
      if (tracks.has(clip.track) && clip.start < from) ending.push(clip);
    }
  }
  // Each clip moves left by the ranges that end at or before its start.
  return [...live.values()]
    .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
    .map((clip) => {
      if (!tracks.has(clip.track)) return clip;
      const shift = shiftAt(clip.start, 0);
      return shift ? { ...clip, start: clip.start - shift } : clip;
    });
}

/** Cuts an interval out of participating tracks without moving what follows it. */
function cutTime(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  from: (track: number) => number,
  duration: number,
  timeline: Timeline,
  mint: Minting,
  fixed: ReadonlySet<string> = new Set(),
  shortening?: RangeShortening,
): Clip[] {
  const spans = (clip: Clip) =>
    clip.start < from(clip.track) &&
    clipEnd(clip) > from(clip.track) + duration;
  const trim: ReturnType<typeof shortenedTails> = shortening
    ? shortenedTails(
        clips,
        tracks,
        from,
        duration,
        timeline.fps,
        shortening.ids,
      )
    : new Map();
  const shortened = new Set<string>();
  for (const clip of clips) {
    const start = from(clip.track),
      end = start + duration;
    if (
      fixed.has(clip.id) ||
      !tracks.has(clip.track) ||
      clip.start >= end ||
      clipEnd(clip) <= start
    )
      continue;
    if (
      trim.has(clip.id) ||
      (spans(clip) && shortensThrough(clip, timeline.footageScenes))
    ) {
      shortened.add(clip.id);
      continue;
    }
    const reason = spans(clip)
      ? clip.sourceRestrictions?.split
      : clip.start >= start && clipEnd(clip) <= end
        ? clip.sourceRestrictions?.remove
        : undefined;
    if (reason) refuseRippleCut(clip, timeline);
  }
  const fixedClips = clips.filter((clip) => fixed.has(clip.id));
  let next = clips.filter((clip) => !fixed.has(clip.id));
  // Keep the original span through link regrouping so it joins both surviving media pieces.
  for (const track of tracks)
    next = clearRange(
      next,
      track,
      from(track),
      from(track) + duration,
      timeline.fps,
      mint,
      shortened,
    );
  return [
    ...fixedClips,
    ...next.map((clip) => {
      if (!shortened.has(clip.id)) return clip;
      const { fps } = timeline;
      const shorter = windowClip(
        clip,
        clip.start,
        clipEnd(clip) - duration,
        fps,
        "trim",
      );
      const envelopes = trim.get(clip.id);
      if (!envelopes) return shorter;
      shortening?.report(from(clip.track), clip);
      return { ...shorter, ...envelopes };
    }),
  ];
}

/** An edit opened time on a track whose clips ran through the edit point, leaving empty frames. */
type RippleGapObserver = (track: number, name: string, frames: number) => void;

/** Clips that are pieces of one clip: one file, the same settings, whatever their timing and envelopes. */
function samePiece(a: Clip, b: Clip): boolean {
  if (a.src === null || a.src !== b.src || a.track !== b.track) return false;
  const settings = (clip: Clip) =>
    JSON.stringify(
      canonical({
        ...clip,
        id: null,
        link: null,
        start: null,
        sceneSteps: null,
        cameraCloseUp: null,
        duration: null,
        mediaStart: null,
        keyframes: null,
        automation: null,
        fadeIn: null,
        fadeOut: null,
        pictureFadeIn: null,
        pictureFadeOut: null,
        transitionIn: null,
        transitionOut: null,
        startRef: null,
        speedSpan: null,
        sourceRestrictions: null,
        versions: null,
      }),
    );
  return settings(a) === settings(b);
}

/**
 * Whether `right`'s version list continues `left`'s across `gap` missing frames: same takes and
 * metadata, with each take's in-point matching `versionsAtEdge` within a microsecond.
 */
function sameVersions(left: Clip, right: Clip, gap: number, fps: Fps): boolean {
  if (!left.versions && !right.versions) return true;
  if (
    !left.versions ||
    !right.versions ||
    left.versions.length !== right.versions.length
  )
    return false;
  const expected = versionsAtEdge(
    left,
    right.mediaStart,
    frames(left.start, fps),
    frames(clipEnd(left) + gap, fps),
    fps,
  )!;
  const media = mediaVersions(left.kind);
  const meta = ({ fits: _f, shortBy: _s, sourceIn: _i, ...rest }: Version) =>
    rest;
  return expected.every((version, index) => {
    const other = right.versions![index]!;
    if (
      JSON.stringify(canonical(meta(version))) !==
      JSON.stringify(canonical(meta(other)))
    )
      return false;
    return media
      ? Math.abs(versionStart(version, fps) - versionStart(other, fps)) <= 1e-6
      : version.sourceIn === other.sourceIn;
  });
}

/**
 * Puts `duration` frames back at `at` on tracks that follow, the way an editor expects a restored
 * cut to look:
 * - A clip ending at `at` whose next piece on its track picks up `g` frames later in the same
 *   source, as a cut leaves a music bed, plays on for up to `g` of those frames.
 * - A clip playing across `at` stays one clip and gets longer: graphics by `duration`, media by as
 *   much source as no later piece of its file plays, up to its file's end. Its volume points and
 *   keyframes after `at` move later with the clips around them.
 * - Clips from `at` on move later, opening time.
 * A clip whose source now reaches its next piece's becomes one clip with it, playing on through
 * any frames still between them. Speed-ramped clips neither lengthen nor rejoin. Empty frames left
 * between clips are reported.
 */
function restoreTime(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  at: number,
  duration: number,
  timeline: Timeline,
  fixed: ReadonlySet<string>,
  report?: (track: number, frames: number) => void,
  held: ReadonlySet<string> = new Set(),
  joined?: Map<string, string>,
  canRejoin?: Batch["canRejoin"],
): Clip[] {
  const { fps } = timeline;
  const follows = (clip: Clip) =>
    !fixed.has(clip.id) && tracks.has(clip.track) && !hasRamp(clip);
  const rejoins = new Map<string, string>();
  const restored = clips.map((clip) => {
    if (!tracks.has(clip.track) || fixed.has(clip.id)) return clip;
    if (clip.start >= at) return { ...clip, start: clip.start + duration };
    const on = !held.has(clip.id)
      ? playOn(clip, clips, at, duration, fps, follows, canRejoin)
      : undefined;
    if (!on) return clip;
    const { room, after } = on;
    if (on.rejoins && !held.has(after!.next.id))
      rejoins.set(after!.next.id, clip.id);
    const end = clipEnd(clip);
    if (end === at)
      return windowClip(clip, clip.start, end + room, fps, "trim");
    if (!room) return clip;
    const longer = windowClip(clip, clip.start, end + room, fps, "trim");
    // Points move only as far as the clip grew, so a fade at its end stays there.
    return {
      ...longer,
      automation: openAutomation(
        longer.automation,
        frameTime(at - clip.start, fps),
        frameTime(room, fps),
      ),
      keyframes: openKeyframes(longer, at - clip.start, room),
    };
  });
  let next = restored;
  if (rejoins.size) {
    const byId = new Map(restored.map((clip) => [clip.id, clip]));
    for (const [right, left] of rejoins) {
      byId.set(
        left,
        rejoined(byId.get(left)!, byId.get(right)!, [...byId.values()], fps),
      );
      byId.delete(right);
      joined?.set(right, left);
    }
    next = [...byId.values()];
  }
  if (report)
    for (const track of tracks) {
      const own = (clips: Clip[]) =>
        clips.filter((clip) => clip.track === track && !fixed.has(clip.id));
      const covered = (clips: Clip[]) =>
        mergeRanges(
          own(clips).map((clip) => [clip.start, clipEnd(clip)] as const),
        );
      // Where the track should still play: time that ran through `at` runs through the frames
      // put back, and the rest moves with them or stays.
      const expected = covered(clips).map(([start, end]): [number, number] =>
        start >= at
          ? [start + duration, end + duration]
          : end > at
            ? [start, end + duration]
            : [start, end],
      );
      // So does a hole at `at` between two pieces of one file, such as a bed trimmed since the cut.
      const ending = own(clips)
        .filter((clip) => clipEnd(clip) <= at)
        .reduce<Clip | undefined>(
          (last, clip) =>
            last && clipEnd(last) >= clipEnd(clip) ? last : clip,
          undefined,
        );
      const starting = own(clips)
        .filter((clip) => clip.start >= at)
        .reduce<Clip | undefined>(
          (first, clip) => (first && first.start <= clip.start ? first : clip),
          undefined,
        );
      if (
        ending?.src &&
        ending.src === starting?.src &&
        !own(clips).some((clip) => clip.start < at && clipEnd(clip) > at)
      )
        expected.push([at, at + duration]);
      // Empty frames between the track's clips where it should play.
      const after = covered(next);
      let empty = 0;
      const wanted = mergeRanges(expected);
      for (const [index, [to]] of after.entries()) {
        const from = index ? after[index - 1]![1] : to;
        for (const [start, end] of wanted)
          empty += Math.max(0, Math.min(to, end) - Math.max(from, start));
      }
      if (empty) report(track, empty);
    }
  return next;
}

/**
 * How a clip on a track that follows plays on when `duration` frames go in at `at` (see
 * `restoreTime`): by `room` frames, and into the next piece of its file when the source between
 * them is what it plays. A clip that ends at `at` plays on only into such a piece.
 */
function playOn(
  clip: Clip,
  clips: readonly Clip[],
  at: number,
  duration: number,
  fps: Fps,
  follows: (clip: Clip) => boolean,
  canRejoin?: Batch["canRejoin"],
) {
  const end = clipEnd(clip);
  if (clip.start >= at || end < at || !follows(clip)) return;
  // Frames of source between the clip's out point and where its next piece picks up.
  const next = clips.find(
    (other) =>
      other.start === end &&
      other.mediaStart !== null &&
      follows(other) &&
      samePiece(clip, other),
  );
  const gap =
    next && clip.mediaStart !== null
      ? Number(
          firstFrame(
            positionAtSource(
              resolveClip(clip, fps),
              micros(attrMicros(next.mediaStart!)),
            ),
            fps,
          ),
        ) - end
      : 0;
  const after =
    next &&
    gap > 0 &&
    sameVersions(clip, next, gap, fps) &&
    !clip.sourceRestrictions?.ownIds &&
    !next.sourceRestrictions?.ownIds &&
    !next.sourceRestrictions?.remove &&
    (!canRejoin || canRejoin(clip, next))
      ? { next, gap }
      : undefined;
  if (end === at && !after) return;
  const room =
    clip.mediaStart === null || clip.loop
      ? duration
      : Math.min(duration, unplayedSource(clip, clips, fps));
  return { room, after, rejoins: after?.gap === room };
}

/**
 * What putting time in at a ripple's edge does to a clip on a track the ripple moves. Linked clips
 * play in step only when they all have the same outcome, by the same frames.
 */
type Outcome =
  /** Its frames stay where they are and it doesn't grow. */
  | { kind: "untouched" }
  /** It grows by `frames` at its end, its frames staying where they are. */
  | { kind: "playsOn"; frames: number }
  /** It joins the piece before it, its frames moving later by `frames`, and plays on `fill` more. */
  | { kind: "rejoins"; frames: number; fill: number }
  /** Its frames from the edge on move later by all of the added time, cut there when it crosses. */
  | { kind: "moves" }
  /** The clip the edit lengthens, which no partner on a track that follows can match. */
  | { kind: "trimmed" };

function sameOutcome(a: Outcome, b: Outcome): boolean {
  switch (a.kind) {
    case "trimmed":
      return false;
    case "untouched":
    case "moves":
      return b.kind === a.kind;
    case "playsOn":
      return b.kind === "playsOn" && b.frames === a.frames;
    case "rejoins":
      return b.kind === "rejoins" && b.frames === a.frames && b.fill === a.fill;
  }
}

/**
 * Clips that open time as a cut does, split at the edge with the later piece moved, instead of
 * playing on: a speed-ramped clip, which has no rate to play on at; one with a dissolve out that
 * can't play on all the way, which would lose it; one `stopped` before cut words; one on a track in
 * `taken`, where other clips fill the time; and every clip in a linked group whose outcomes differ,
 * so linked clips always move together.
 */
function heldBack(
  clips: readonly Clip[],
  tracks: ReadonlySet<number>,
  at: (track: number) => number,
  duration: number,
  fps: Fps,
  fixed: ReadonlySet<string>,
  stopped: ReadonlySet<string>,
  canRejoin?: Batch["canRejoin"],
  taken: ReadonlySet<number> = new Set(),
) {
  const follows = (clip: Clip) =>
    !fixed.has(clip.id) && tracks.has(clip.track) && !hasRamp(clip);
  const plans = new Map<Clip, NonNullable<ReturnType<typeof playOn>>>();
  for (const clip of clips) {
    const on = playOn(
      clip,
      clips,
      at(clip.track),
      duration,
      fps,
      follows,
      canRejoin,
    );
    if (on) plans.set(clip, on);
  }
  const crosses = (clip: Clip) =>
    clip.start < at(clip.track) && at(clip.track) < clipEnd(clip);
  const held = new Set(
    clips
      .filter((clip) => {
        if (!tracks.has(clip.track) || fixed.has(clip.id)) return false;
        if (stopped.has(clip.id)) return true;
        if (hasRamp(clip)) return crosses(clip);
        const on = plans.get(clip);
        if (taken.has(clip.track)) return !!on;
        return on && clip.transitionOut && crosses(clip) && on.room < duration;
      })
      .map((clip) => clip.id),
  );
  const rightOf = new Map<Clip, Clip>();
  const leftOf = new Map<Clip, Clip>();
  for (const [left, on] of plans)
    if (on.rejoins) {
      rightOf.set(left, on.after!.next);
      leftOf.set(on.after!.next, left);
    }
  const outcome = (clip: Clip): Outcome => {
    if (fixed.has(clip.id)) return { kind: "trimmed" };
    if (!tracks.has(clip.track)) return { kind: "untouched" };
    const point = at(clip.track);
    if (held.has(clip.id))
      return clipEnd(clip) > point ? { kind: "moves" } : { kind: "untouched" };
    if (clip.start >= point) {
      const left = leftOf.get(clip);
      if (!left || held.has(left.id)) return { kind: "moves" };
      const frames = plans.get(left)!.after!.gap;
      const fill = Math.min(
        duration - frames,
        unplayedSource(clip, clips, fps),
      );
      return { kind: "rejoins", frames, fill };
    }
    const room = plans.get(clip)?.room;
    return room ? { kind: "playsOn", frames: room } : { kind: "untouched" };
  };
  const groups = new Map<string, Clip[]>();
  for (const clip of clips) {
    if (!clip.link) continue;
    const group = groups.get(clip.link);
    if (group) group.push(clip);
    else groups.set(clip.link, [clip]);
  }
  const unsettled = [...groups.keys()];
  while (unsettled.length) {
    const group = groups.get(unsettled.pop()!)!;
    const [first, ...rest] = group.map(outcome);
    if (rest.every((other) => sameOutcome(first!, other))) continue;
    for (const clip of group) {
      if (fixed.has(clip.id) || !tracks.has(clip.track) || held.has(clip.id))
        continue;
      held.add(clip.id);
      // A piece this one would have rejoined now moves instead, which its own group must match.
      const right = rightOf.get(clip);
      if (right?.link) unsettled.push(right.link);
    }
  }
  return held;
}

/**
 * Frames of source a clip has after its out point before its file ends or reaches source a later
 * piece of the same file on its track already plays, so playing on never repeats a moment. A file
 * of unknown length, such as one offline, runs only as far as such a piece shows it does.
 */
function unplayedSource(clip: Clip, clips: readonly Clip[], fps: Fps) {
  const line = resolveClip(clip, fps);
  const frameOf = (source: SourceTime) =>
    Number(firstFrame(positionAtSource(line, source), fps)) - clipEnd(clip);
  const room = clips.reduce(
    (room, other) => {
      if (
        other === clip ||
        other.src !== clip.src ||
        other.track !== clip.track ||
        other.start < clip.start ||
        other.mediaStart === null
      )
        return room;
      const piece = resolveClip(other, fps);
      const from = frameOf(sourceAt(piece, frames(other.start, fps)));
      const to = frameOf(sourceAt(piece, frames(clipEnd(other), fps)));
      return to <= 0 ? room : Math.min(room, Math.max(0, from));
    },
    Math.max(0, framesAfterOut(clip, fps)),
  );
  return Number.isFinite(room) ? room : 0;
}

/**
 * Two pieces of one clip as one again. The first's source reaches the second's, and it plays on
 * through any frames between them, as far as fresh source allows (see `unplayedSource`); the
 * second's volume points and keyframes stay where they are on the timeline.
 */
function rejoined(
  left: Clip,
  right: Clip,
  clips: readonly Clip[],
  fps: Fps,
): Clip {
  const between = right.start - clipEnd(left);
  const one = joinedClip(left, right);
  if (!between) {
    const tail = windowClip(one, right.start, clipEnd(right), fps);
    const same = (field: "automation" | "keyframes") =>
      JSON.stringify(canonical(tail[field])) ===
      JSON.stringify(canonical(right[field]));
    // A volume point or keyframe added to either piece since the cut keeps its place.
    if (same("automation") && same("keyframes")) return one;
  }
  return {
    ...one,
    duration:
      one.duration +
      (left.mediaStart === null || left.loop
        ? between
        : Math.min(between, unplayedSource(right, clips, fps))),
    automation: joinAutomation(
      left,
      right,
      left.duration,
      right.start - left.start,
      fps,
    ),
    keyframes: joinKeyframes(
      left,
      right,
      left.duration,
      right.start - left.start,
    ),
  };
}

/** How many frames an earlier ripple took from a clip beside its start or its end. */
function framesTaken(
  clip: Clip,
  side: "start" | "end",
  fps: Fps,
  limits: ReturnType<typeof followerLimits>,
) {
  const taken = clip.src === null ? undefined : limits.get(clip.src)?.taken;
  if (!taken?.length || clip.mediaStart === null || clip.loop) return 0;
  const edge = side === "start" ? clip.start : clipEnd(clip);
  const [from, next] = playedSource(clip, edge, edge + 1, fps);
  const frame = next - from;
  const beside = side === "start" ? from - frame / 2 : from + frame / 2;
  const range = taken.find(([start, end]) => start < beside && end > beside);
  if (!range) return 0;
  return Math.round(
    (side === "start" ? from - range[0] : range[1] - from) / frame,
  );
}

/**
 * How many of the `duration` frames put in at a ripple's edge a clip that plays on (see `playOn`)
 * can take before it reaches words cut from its file: as many as an earlier ripple took from it
 * there, or else all or none. It stops where it meets its next piece, whose own source comes next.
 */
function framesBeforeCutWords(
  clip: Clip,
  { room, after }: NonNullable<ReturnType<typeof playOn>>,
  duration: number,
  fps: Fps,
  limits: ReturnType<typeof followerLimits>,
) {
  const limit = clip.src === null ? undefined : limits.get(clip.src);
  const reach = Math.min(room, after?.gap ?? Infinity);
  if (!limit || !reach || clip.mediaStart === null || clip.loop)
    return duration;
  const end = clipEnd(clip);
  const [from, to] = playedSource(clip, end, end + reach, fps);
  const frame = (to - from) / reach;
  const taken = framesTaken(clip, "end", fps, limits);
  if (taken) return Math.min(reach, taken);
  const reaches = limit.cut.some(
    ([start, stop]) => start < to - frame / 2 && stop > from + frame / 2,
  );
  if (reaches) return 0;
  return after?.gap === reach ? reach : duration;
}

/**
 * Lengthening a clip with ripple (a trim or speed change) puts time in at the old edge as a
 * restored cut does (see `restoreTime`): a clip playing across it plays on, and two pieces of one
 * clip meet again. Clips `heldBack` keeps from playing on are cut there instead, and their later
 * pieces move. A clip that would reach cut words plays on only as far as an earlier ripple took,
 * then the piece after it gets back what that ripple took from its start, and the rest stays empty.
 */
function openTime(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  at: (track: number) => number,
  duration: number,
  timeline: Timeline,
  mint: Minting,
  fixed: ReadonlySet<string>,
  report: ReportCut | undefined,
  gap: ReturnType<typeof gapObserver>,
  joined: Map<string, string>,
  sourceCanRejoin: Batch["canRejoin"],
  limits: ReturnType<typeof followerLimits>,
  taken?: ReadonlySet<number>,
): Clip[] {
  const { fps } = timeline;
  const follows = (clip: Clip) =>
    !fixed.has(clip.id) && tracks.has(clip.track) && !hasRamp(clip);
  const cutTracks = new Set<number>();
  const empty = new Map<number, number>();
  const silenced = new Set<number>();
  let next = clips;
  for (let opened = 0; opened < duration;) {
    // All tracks in this step check their linked angles before any of them moves.
    const beforeStep = { ...timeline, clips: next };
    const canRejoin = (left: Clip, right: Clip) =>
      compatibleFraming(beforeStep, left, right) &&
      (!sourceCanRejoin || sourceCanRejoin(left, right));
    const point = (track: number) => at(track) + opened;
    let step = duration - opened;
    const stopped = new Set<string>();
    const resumed = new Set<string>();
    const resumedTracks = new Set<number>();
    if (limits.size) {
      for (const clip of next) {
        if (!follows(clip) || clip.start !== point(clip.track)) continue;
        const before = next.find(
          (other) =>
            other.track === clip.track &&
            clipEnd(other) === clip.start &&
            !fixed.has(other.id),
        );
        const taken = framesTaken(clip, "start", fps, limits);
        if (!before || !taken || framesTaken(before, "end", fps, limits))
          continue;
        step = Math.min(step, taken);
        for (const other of next) {
          if (other !== clip && (!clip.link || other.link !== clip.link))
            continue;
          if (!follows(other) || other.start !== point(other.track)) continue;
          resumed.add(other.id);
          resumedTracks.add(other.track);
        }
      }
      for (const clip of next) {
        if (
          resumedTracks.has(clip.track) &&
          clipEnd(clip) === point(clip.track)
        ) {
          stopped.add(clip.id);
          continue;
        }
        const on = playOn(
          clip,
          next,
          point(clip.track),
          duration - opened,
          fps,
          follows,
          canRejoin,
        );
        if (!on) continue;
        const frames = framesBeforeCutWords(
          clip,
          on,
          duration - opened,
          fps,
          limits,
        );
        if (frames) step = Math.min(step, frames);
        else {
          stopped.add(clip.id);
          silenced.add(clip.track);
        }
      }
    }
    const held = heldBack(
      next,
      tracks,
      point,
      step,
      fps,
      fixed,
      stopped,
      canRejoin,
      taken,
    );
    if (held.size)
      for (const track of tracks) {
        const edge = point(track);
        const cut = next.filter(
          (clip) =>
            held.has(clip.id) &&
            clip.track === track &&
            clip.start < edge &&
            edge < clipEnd(clip),
        );
        for (const clip of cut)
          if (clip.sourceRestrictions?.split) refuseRippleCut(clip, timeline);
        if (cut.length) cutTracks.add(track);
        next = splitClips(next, cut, edge, fps, mint);
      }
    for (const track of tracks)
      next = restoreTime(
        next,
        new Set([track]),
        point(track),
        step,
        timeline,
        fixed,
        gap.own.includes(track) || resumedTracks.has(track)
          ? undefined
          : (index, frames) =>
              empty.set(index, (empty.get(index) ?? 0) + frames),
        held,
        joined,
        canRejoin,
      );
    if (resumed.size)
      next = next.map((clip) =>
        resumed.has(clip.id)
          ? windowClip(clip, clip.start - step, clipEnd(clip), fps, "trim")
          : clip,
      );
    opened += step;
  }
  for (const track of cutTracks) report?.(track, 0);
  for (const [track, frames] of empty)
    gap.report(track, frames, silenced.has(track));
  return next;
}

/** Protected clips stay unchanged; a link cannot pull one into a ripple. */
function assertRippleSync(
  before: Timeline,
  clips: Clip[],
  tracks: ReadonlySet<number>,
  copies: ReadonlyMap<string, string>,
  mode?: "independent trims",
  independentClipId?: string,
) {
  const protectedTracks = new Map<number, Track>();
  for (const track of before.tracks)
    if (!tracks.has(track.index)) protectedTracks.set(track.index, track);
  if (!protectedTracks.size) return;
  const protectedClips: { clip: Clip; track: Track }[] = [];
  const protectedLinks = new Set<string>();
  for (const clip of before.clips) {
    const track = protectedTracks.get(clip.track);
    if (!track) continue;
    protectedClips.push({ clip, track });
    if (clip.link) protectedLinks.add(clip.link);
  }
  if (!protectedClips.length) return;
  const current = new Map<string, Clip>();
  for (const clip of clips) current.set(clip.id, clip);
  const shifted = new Map<string, Clip[]>();
  const removedLinks = new Set<string>();
  if (protectedLinks.size > 0) {
    const previous = new Map<string, Clip>();
    for (const clip of before.clips) previous.set(clip.id, clip);
    const surviving = new Set<string>();
    const { fps } = before;
    for (const clip of clips) {
      const original = copies.get(clip.id) ?? clip.id;
      surviving.add(original);
      const old = previous.get(original);
      if (
        !old?.link ||
        !protectedLinks.has(old.link) ||
        old.id === independentClipId ||
        old === clip
      )
        continue;
      if (old.mediaStart === null && clip.mediaStart === null) continue;
      const line = resolveClip(old, fps);
      const now = resolveClip(clip, fps);
      if (
        line.c === now.c &&
        line.tau === now.tau &&
        line.zero === now.zero &&
        (line.curve === now.curve ||
          JSON.stringify(line.curve) === JSON.stringify(now.curve))
      )
        continue;
      const partners = shifted.get(old.link);
      if (partners) partners.push(clip);
      else shifted.set(old.link, [clip]);
    }
    for (const clip of before.clips)
      if (
        clip.link &&
        protectedLinks.has(clip.link) &&
        tracks.has(clip.track) &&
        !surviving.has(clip.id)
      )
        removedLinks.add(clip.link);
  }
  for (const { clip, track } of protectedClips) {
    const now = current.get(clip.id);
    const changed =
      now !== clip && JSON.stringify(clip) !== JSON.stringify(now);
    const outOfSync =
      clip.link &&
      shifted
        .get(clip.link)
        ?.some(
          (partner) =>
            mode === "independent trims" ||
            (partner.start < clipEnd(clip) && clipEnd(partner) > clip.start),
        );
    if (!changed && !outOfSync && !(clip.link && removedLinks.has(clip.link)))
      continue;
    if (mode === "independent trims" && track.syncLock && !track.locked)
      throw new TimelineError(
        "unsupported",
        `Rippling these trims would move linked clips of ${clipName(clip)} by different amounts.`,
      );
    throw new TimelineError(
      track.locked && !clip.link ? "locked" : "unsupported",
      `Clip ${clip.id} is on ${track.locked ? "a locked" : "a sync-lock-off"} track, so the ripple cannot preserve sync.`,
      undefined,
      track.locked ? clip.track : undefined,
      track.locked ? "locked" : undefined,
    );
  }
}

/** A keyframe's value from a command: its fields over what the clip shows at that frame. */
function keyframeValue<P extends KeyframeProperty>(
  property: P,
  current: KeyframeValues[P],
  value: Extract<Command, { type: "setKeyframe" }>["value"],
): KeyframeValues[P] {
  const parsed = parseKeyframeValue(
    property,
    value === undefined
      ? current
      : typeof value === "object" && typeof current === "object"
        ? { ...current, ...value }
        : value,
  );
  if (!parsed.success)
    throw new TimelineError(
      "unsupported",
      `That is not ${property === "opacity" ? "an" : "a"} ${property} value: ${parsed.error.issues[0]?.message ?? "invalid"}. position and scale take {x, y}, crop takes {top, right, bottom, left}, rotation and opacity take a number.`,
    );
  return parsed.data;
}

/** Source geometry is shared; edge trims and internal cuts have different fade semantics. */
function windowClip(
  clip: ObservedClip,
  start: number,
  end: number,
  fps: Fps,
  mode: "trim" | "cut" = "cut",
  slip = false,
): Clip {
  const duration = end - start;
  if (duration <= 0) return { ...clip, start, duration };
  const mix = windowMix(
    takesFade(clip) ? clip : { ...clip, fadeIn: 0, fadeOut: 0 },
    start - clip.start,
    duration,
    fps,
    mode,
  );
  const { speedSpan, ...original } = clip;
  const region = shownRegion(clip);
  const fpsKey = `${fps.num}/${fps.den}`;
  const unchangedStart =
    start === clip.start &&
    mix.automation === undefined &&
    (clip.mediaStart === null || canonicalClips.get(clip) === fpsKey);
  const edge = unchangedStart
    ? { mediaStart: clip.mediaStart, automation: clip.automation }
    : sourceAtEdge(
        { ...clip, ...mix },
        frames(clip.start, fps),
        frames(start, fps),
        fps,
      );
  const result: Clip = {
    ...original,
    ...(duration === clip.duration && speedSpan && { speedSpan }),
    ...mix,
    start,
    duration,
    ...edge,
    ...(clip.versions && {
      versions: slip
        ? shownVersionAt(clip, edge.mediaStart, fps)
        : versionsAtEdge(
            { ...clip, ...mix },
            edge.mediaStart,
            frames(clip.start, fps),
            frames(start, fps),
            fps,
          ),
    }),
    // Keyframes stay on the frames of content they animate.
    keyframes: shiftKeyframes(clip.keyframes, start - clip.start),
    ...windowScenes(clip, start - clip.start, end - clip.start, false),
    ...(region?.zoomWindow &&
      duration !== clip.duration && {
        region: {
          ...region,
          zoomWindow: resizeZoomWindow(
            region.zoomWindow,
            { start: clip.start, end: clipEnd(clip) },
            { start, end },
            region.out,
          ),
        },
      }),
    // A piece cut from a clip keeps a transition or a fade only on an edge it still has.
    ...(mode === "cut" &&
      start !== clip.start && {
        transitionIn: null,
        pictureFadeIn: undefined,
      }),
    ...(mode === "cut" &&
      end !== clipEnd(clip) && {
        transitionOut: null,
        pictureFadeOut: undefined,
      }),
    ...(clip[animationSource] !== undefined && {
      [animationSource]:
        clip[animationSource] +
        frameTime(start - clip.start, fps) * clip.playbackRate,
    }),
  };
  if (result.mediaStart !== null) canonicalClips.set(result, fpsKey);
  return result;
}

/** A split can leave the close-up on just one piece. Reuniting them must not zoom a wide
 * shot on the other piece, including a camera that fills in when the screen has a gap. */
function compatibleFraming(timeline: Timeline, left: Clip, right: Clip) {
  if (left.cameraCloseUp === right.cameraCloseUp) return true;
  const other = left.cameraCloseUp ? right : left;
  // A trim keeps layout changes beyond either edge so the shot can be extended again.
  if (
    other.scene === "camera" ||
    other.sceneSteps?.some(({ value }) => value === "camera")
  )
    return false;
  const screens = mergeRanges(
    scenePartners(timeline)(other, "camera").map((c) => [c.start, clipEnd(c)]),
  );
  return sceneSpans(other).every(({ from, to }) =>
    screens.some(([start, end]) => start <= from && end >= to),
  );
}

const joinedClip = (from: Clip, to: Clip): Clip => ({
  ...from,
  ...joinScenes(from, to),
  ...(to.cameraCloseUp && { cameraCloseUp: true }),
  duration: from.duration + to.duration,
  fadeOut: to.fadeOut,
  pictureFadeOut: to.pictureFadeOut,
  transitionOut: to.transitionOut,
});

/** A value with its object keys in order and undefined fields dropped, to compare clips. */
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, field]) => field !== undefined)
            .toSorted(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, field]) => [key, canonical(field)]),
        )
      : value;

/** A scene derives these fields; the scene itself is compared instead. */
const placedBy = (clip: Clip) =>
  (clip.scene || clip.sceneSteps) && {
    cameraCloseUp: null,
    ...(!clip.hasAudio && { enabled: null }),
    x: null,
    y: null,
    scaleX: null,
    scaleY: null,
    crop: null,
  };

/**
 * Whether two adjacent pieces are one clip razored: the joined clip, razored at the cut, gives
 * back both pieces, source offsets within a microsecond. Returns why not, or null.
 */
function notThroughEdit(from: Clip, to: Clip, fps: Fps): string | null {
  if (from.src === null || from.mediaStart === null || from.src !== to.src)
    return "they are not pieces of one file";
  if (hasRamp(from) || hasRamp(to)) return "one has a speed ramp";
  if (
    from.fadeOut ||
    to.fadeIn ||
    from.pictureFadeOut ||
    to.pictureFadeIn ||
    from.transitionOut ||
    to.transitionIn
  )
    return "there is a fade or transition at the cut";
  // A razor leaves the first piece the whole clip's keyframes and volume points, so the joined
  // clip carries them, and they must still continue into the second piece unchanged.
  const whole = joinedClip(from, to);
  const same = (piece: Clip, original: Clip, animated = true) =>
    piece.mediaStart !== null &&
    original.mediaStart !== null &&
    Math.abs(piece.mediaStart - original.mediaStart) <= 1e-6 &&
    JSON.stringify(
      canonical({
        ...piece,
        id: original.id,
        link: original.link,
        startRef: original.startRef,
        mediaStart: 0,
        sourceRestrictions: undefined,
        ...(!animated && { keyframes: null, automation: null }),
        ...placedBy(original),
      }),
    ) ===
      JSON.stringify(
        canonical({
          ...original,
          ...placedBy(original),
          mediaStart: 0,
          sourceRestrictions: undefined,
          ...(!animated && { keyframes: null, automation: null }),
        }),
      );
  const pieces = (animated: boolean) =>
    same(
      {
        ...windowClip(whole, from.start, to.start, fps),
        ...windowScenes(whole, 0, from.duration, true),
      },
      from,
      animated,
    ) &&
    same(
      {
        ...windowClip(whole, to.start, clipEnd(to), fps),
        ...windowScenes(whole, from.duration, whole.duration, true),
      },
      to,
      animated,
    );
  if (pieces(true)) return null;
  return pieces(false)
    ? "their keyframes or volume points were changed after the cut"
    : "the second does not pick up the source where the first ends, or a setting differs";
}

/** The cut to join and its linked partners' cuts, all through edits, or a refusal saying why. */
function throughEdits(timeline: Timeline, from: Clip, to: Clip) {
  const { clips, fps } = timeline;
  if (from.track !== to.track || clipEnd(from) !== to.start)
    throw new TimelineError(
      "unsupported",
      `${clipName(to)} does not start where ${clipName(from)} ends.`,
    );
  const pairs = linkedCuts(clips, from, to);
  const members = (link: string | null) =>
    link === null ? 1 : clips.filter((clip) => clip.link === link).length;
  if (members(from.link) !== pairs.length || members(to.link) !== pairs.length)
    throw new TimelineError(
      "unsupported",
      `Can't join ${clipName(from)}: its linked clips are not cut at the same frame.`,
    );
  for (const [left, right] of pairs) {
    const reason = compatibleFraming(timeline, left, right)
      ? notThroughEdit(left, right, fps)
      : "their Camera framing differs";
    const names =
      clipName(left) === clipName(right)
        ? `these pieces of ${clipName(left)}`
        : `${clipName(left)} and ${clipName(right)}`;
    if (reason)
      throw new TimelineError("unsupported", `Can't join ${names}: ${reason}.`);
  }
  return pairs;
}

/** The cut itself, then each pair of linked partners meeting at the same frame on one track. */
export function linkedCuts(
  clips: Clip[],
  from: Clip,
  to: Clip,
): [Clip, Clip][] {
  const cut = clipEnd(from);
  const partners = (clip: Clip) =>
    clip.link === null
      ? []
      : clips.filter(
          (item) =>
            item.link === clip.link &&
            item.id !== from.id &&
            item.id !== to.id &&
            takesTransition(item),
        );
  const incoming = partners(to);
  return [
    [from, to],
    ...partners(from).flatMap((outgoing): [Clip, Clip][] => {
      const partner = incoming.find(
        (clip) =>
          clip.track === outgoing.track &&
          clip.start === cut &&
          clipEnd(outgoing) === cut,
      );
      return partner ? [[outgoing, partner]] : [];
    }),
  ];
}

/**
 * The longest transition with this alignment that fits a cut, and what limits it: media past the
 * outgoing clip's out point and before the incoming clip's in point, each clip's length beside its
 * other transition or fade, and the start of the timeline.
 */
export function transitionRoom(
  fps: Fps,
  from: Clip,
  to: Clip,
  alignment: Transition["alignment"],
): { frames: number; reason: string } {
  const count = (frames: number) =>
    `${frames} ${frames === 1 ? "frame" : "frames"}`;
  const limit = (limits: [number, () => string][]) => {
    const [frames, reason] = limits.reduce((least, next) =>
      next[0] < least[0] ? next : least,
    );
    return { frames: Math.max(0, frames), reason };
  };
  const inSide = from.transitionIn
    ? framesAfter(from.transitionIn)
    : Math.max(
        from.hasAudio ? clipFades(from).fadeIn : 0,
        from.pictureFadeIn ?? 0,
      );
  const outSide = to.transitionOut
    ? framesBefore(to.transitionOut)
    : Math.max(to.hasAudio ? clipFades(to).fadeOut : 0, to.pictureFadeOut ?? 0);
  const beforeIn = framesBeforeIn(to, fps);
  const afterOut =
    from.sceneLength === undefined
      ? framesAfterOut(from, fps)
      : framesAfterOut({ ...from, sourceDuration: from.sceneLength }, fps);
  const before = limit([
    [
      beforeIn,
      () =>
        `${clipName(to)} has ${count(beforeIn)} of media before its in point`,
    ],
    [
      from.duration - inSide,
      () =>
        inSide
          ? `${clipName(from)} has ${count(from.duration - inSide)} beside its ${from.transitionIn ? "other transition" : "fade in"}`
          : `${clipName(from)} is ${count(from.duration)} long`,
    ],
    [to.start, () => `the cut is ${count(to.start)} from the timeline start`],
  ]);
  const after = limit([
    [
      afterOut,
      () =>
        `${clipName(from)} has ${count(afterOut)} of media after its out point`,
    ],
    [
      to.duration - outSide,
      () =>
        outSide
          ? `${clipName(to)} has ${count(to.duration - outSide)} beside its ${to.transitionOut ? "other transition" : "fade out"}`
          : `${clipName(to)} is ${count(to.duration)} long`,
    ],
  ]);
  const side =
    alignment === "start"
      ? { frames: after.frames, limit: after }
      : alignment === "end"
        ? { frames: before.frames, limit: before }
        : 2 * before.frames + 1 <= 2 * after.frames
          ? { frames: 2 * before.frames + 1, limit: before }
          : { frames: 2 * after.frames, limit: after };
  return { frames: side.frames, reason: side.limit.reason() };
}

/** The longest transition that fits a cut and, when linked, every linked cut beside it. */
export function cutRoom(
  timeline: Timeline,
  from: Clip,
  to: Clip,
  alignment: Transition["alignment"],
  linked = true,
) {
  return (linked ? linkedCuts(timeline.clips, from, to) : [[from, to]])
    .map(([outgoing, incoming]) =>
      transitionRoom(timeline.fps, outgoing, incoming, alignment),
    )
    .reduce((least, next) => (next.frames < least.frames ? next : least));
}

/**
 * How a new transition sits on a cut: centred, or on the side that has media to play when the other
 * has none, such as into a scene that plays from its first frame.
 */
export function placeTransition(
  roomAt: (alignment: Transition["alignment"]) => {
    frames: number;
    reason: string;
  },
) {
  const [centred, ...sides] = (["center", "start", "end"] as const).map(
    (alignment) => ({ alignment, ...roomAt(alignment) }),
  );
  // One centred frame is all after the cut, so it says nothing of the media before it.
  if (centred!.frames > 1) return centred!;
  return sides.reduce(
    (best, next) => (next.frames > best.frames ? next : best),
    centred!,
  );
}

type TransitionCut = Extract<
  Command,
  { type: "setTransitions" }
>["cuts"][number];
export type TransitionScope = Track["kind"] | "both";

/**
 * Default centred transitions at the cuts whose two clips were selected, in timeline order: one
 * second on picture, `fades.cross` frames on sound, none where a sound clip runs straight on into
 * more of itself. A cut that already has a transition or a fade on either side is kept as it is.
 * A selected sound clip whose start or end touches nothing fades in or out too.
 */
export function planBatchTransitions(
  { tracks, clips, fps }: Timeline,
  selected: ReadonlySet<string>,
  scope: TransitionScope,
  fades = SOUND_FADES,
) {
  const enabled = new Map(
    tracks
      .filter(
        (track) => !track.locked && (scope === "both" || track.kind === scope),
      )
      .map((track) => [
        track.index,
        {
          starts: new Set<number>(),
          ends: new Set<number>(),
          selectedEnds: new Map<number, Clip>(),
        },
      ]),
  );
  const selectedIds =
    scope === "both"
      ? new Set(
          withPartners(
            clips,
            clips.filter(
              (clip) => enabled.has(clip.track) && selected.has(clip.id),
            ),
          ).map(({ id }) => id),
        )
      : selected;
  const second = toFrames(1, fps);
  const cuts: TransitionCut[] = [];
  let skipped = 0;
  let shortened = 0;
  let kept = 0;
  let continued = 0;
  const continues = (from: Clip, to: Clip) =>
    from.src !== null &&
    from.src === to.src &&
    from.playbackRate === to.playbackRate &&
    !hasRamp(from) &&
    !hasRamp(to) &&
    to.mediaStart !== null &&
    Math.abs(
      (sourceAtEdge(from, frames(from.start, fps), frames(to.start, fps), fps)
        .mediaStart ?? NaN) - to.mediaStart,
    ) <= 1e-6;
  for (const to of clips) {
    const track = enabled.get(to.track);
    if (!track) continue;
    const end = clipEnd(to);
    // An unselected neighbour still closes the sound edge.
    if (scope !== "video") {
      track.starts.add(to.start);
      track.ends.add(end);
    }
    if (!selectedIds.has(to.id) || !takesTransition(to)) continue;
    const ends = track.selectedEnds;
    const from = ends.get(to.start);
    const sound = isAudioKind(to.kind);
    if (
      !from ||
      from.transitionOut ||
      to.transitionIn ||
      from.fadeOut ||
      to.fadeIn ||
      from.pictureFadeOut ||
      to.pictureFadeIn
    ) {
      if (from) kept++;
      ends.set(end, to);
      continue;
    }
    const requested = sound ? fades.cross : second;
    if (!requested || (sound && continues(from, to))) {
      if (requested) continued++;
      ends.set(end, to);
      continue;
    }
    const room = placeTransition((alignment) =>
      transitionRoom(fps, from, to, alignment),
    );
    const duration = Math.min(requested, room.frames);
    if (duration <= 0) {
      skipped++;
      ends.set(end, to);
      continue;
    }
    if (duration < requested) shortened++;
    const transition = {
      kind: "dissolve",
      duration,
      alignment: room.alignment,
    } as const;
    cuts.push({ from: from.id, to: to.id, transition });
    // The following cut has to fit alongside this one on the shared clip.
    ends.set(end, {
      ...to,
      transitionIn: transition,
      fadeIn: 0,
    });
  }
  const plannedIn = new Map(cuts.map((cut) => [cut.to, cut.transition]));
  const plannedOut = new Map(cuts.map((cut) => [cut.from, cut.transition]));
  const edgeFades = clips.flatMap((clip) => {
    const track = enabled.get(clip.track);
    if (!track || !selectedIds.has(clip.id) || !isAudioKind(clip.kind))
      return [];
    // A fade only takes the frames the transition at the clip's other end leaves free.
    const transitionIn = clip.transitionIn ?? plannedIn.get(clip.id);
    const transitionOut = clip.transitionOut ?? plannedOut.get(clip.id);
    const fit = (frames: number, beside: number) =>
      Math.min(frames, clip.duration - beside) || undefined;
    const fadeIn =
      fades.in && !clip.fadeIn && !track.ends.has(clip.start)
        ? fit(fades.in, transitionOut ? framesBefore(transitionOut) : 0)
        : undefined;
    const fadeOut =
      fades.out && !clip.fadeOut && !track.starts.has(clipEnd(clip))
        ? fit(fades.out, transitionIn ? framesAfter(transitionIn) : 0)
        : undefined;
    return fadeIn || fadeOut ? [{ clipId: clip.id, fadeIn, fadeOut }] : [];
  });
  return {
    cuts,
    edgeFades,
    kept,
    continued,
    skipped,
    shortened,
    fadesIn: edgeFades.filter(({ fadeIn }) => fadeIn).length,
    fadesOut: edgeFades.filter(({ fadeOut }) => fadeOut).length,
  };
}

/** Picture fades make room for a transition at the clip's other end before it has to shorten. */
function fitEdges(timeline: Timeline): Timeline {
  const clips = timeline.clips.map(fitPictureFades);
  return fitTransitions(
    clips.every((clip, index) => clip === timeline.clips[index])
      ? timeline
      : { ...timeline, clips },
  );
}

/**
 * A transition stays on a cut while both of its edges still meet there; a clip moved away or
 * deleted takes it with it. One that no longer fits shortens to the longest that does, earliest
 * cut first, and goes when nothing fits.
 */
function fitTransitions(timeline: Timeline): Timeline {
  if (!timeline.clips.some((clip) => clip.transitionIn || clip.transitionOut))
    return timeline;
  const byId = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const ends = new Map<string, Clip[]>();
  for (const clip of timeline.clips) {
    if (!clip.transitionOut || !takesTransition(clip)) continue;
    const key = `${clip.track}:${clipEnd(clip)}`;
    const items = ends.get(key) ?? [];
    items.push(clip);
    ends.set(key, items);
  }
  const cuts: [string, string][] = [];
  const outgoingIds = new Set<string>();
  const incomingIds = new Set<string>();
  for (const incoming of timeline.clips) {
    if (!incoming.transitionIn || !takesTransition(incoming)) continue;
    const outgoing = ends
      .get(`${incoming.track}:${incoming.start}`)
      ?.find(
        (clip) =>
          clip.id !== incoming.id &&
          sameTransition(clip.transitionOut, incoming.transitionIn),
      );
    if (!outgoing) continue;
    cuts.push([outgoing.id, incoming.id]);
    outgoingIds.add(outgoing.id);
    incomingIds.add(incoming.id);
  }
  const set = (id: string, edges: Partial<Clip>) =>
    byId.set(id, { ...byId.get(id)!, ...edges });
  for (const clip of timeline.clips) {
    const unpaired = {
      ...(clip.transitionIn &&
        !incomingIds.has(clip.id) && {
          transitionIn: null,
        }),
      ...(clip.transitionOut &&
        !outgoingIds.has(clip.id) && {
          transitionOut: null,
        }),
    };
    if (Object.keys(unpaired).length) set(clip.id, unpaired);
  }
  for (const [outgoingId, incomingId] of cuts.toSorted(
    ([a], [b]) =>
      byId.get(a)!.track - byId.get(b)!.track ||
      byId.get(a)!.start - byId.get(b)!.start,
  )) {
    const outgoing = byId.get(outgoingId)!;
    const incoming = byId.get(incomingId)!;
    const transition = incoming.transitionIn!;
    const { frames } = transitionRoom(
      timeline.fps,
      outgoing,
      incoming,
      transition.alignment,
    );
    const fitted =
      transition.duration <= frames
        ? transition
        : frames > 0
          ? { ...transition, duration: frames }
          : null;
    if (fitted !== transition) {
      set(outgoingId, { transitionOut: fitted });
      set(incomingId, { transitionIn: fitted });
    }
  }
  // A start written as a reference to another clip cannot also begin before the cut.
  for (const clip of byId.values())
    if (clip.startRef && clip.transitionIn && framesBefore(clip.transitionIn))
      set(clip.id, { startRef: null });
  const clips = timeline.clips.map((clip) => byId.get(clip.id)!);
  return clips.every((clip, index) => clip === timeline.clips[index])
    ? timeline
    : { ...timeline, clips };
}

const canonicalClips = new WeakMap<Clip, string>();

/** The timeline as it reads back once written: source offsets at their canonical microsecond. */
export function canonicalTimeline(timeline: Timeline): Timeline {
  const fpsKey = `${timeline.fps.num}/${timeline.fps.den}`;
  let changed = false;
  const clips = timeline.clips.map((clip) => {
    if (clip.mediaStart === null || canonicalClips.get(clip) === fpsKey)
      return clip;
    const retimed = retimeClipSource(clip, clip.start, timeline.fps);
    if (
      retimed.mediaStart === clip.mediaStart &&
      retimed.automation === clip.automation
    ) {
      canonicalClips.set(clip, fpsKey);
      return clip;
    }
    changed = true;
    const next = { ...clip, ...retimed };
    canonicalClips.set(next, fpsKey);
    return next;
  });
  return changed ? { ...timeline, clips } : timeline;
}

/**
 * Cuts each target at `at`; right halves are new clips. Afterwards each linked group is regrouped
 * by time: pieces that overlap stay linked, the earliest such group keeps the link, later ones get
 * a new link, and a piece that overlaps no partner is unlinked.
 */
/**
 * A clip's region after a `setClip.region` edit: a zoom fits any visual clip, while blur and
 * highlight draw over the picture below, which only an adjustment layer has.
 */
function regionFor(
  clip: Clip,
  edit: RegionEdit | null,
  fps: Fps,
): Region | null {
  if (edit === null) return null;
  if (isAudioKind(clip.kind))
    throw new TimelineError("unsupported", "Audio clips have no picture.");
  const effect = edit.effect ?? clip.region?.effect;
  if (!effect)
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} has no region yet. Name its effect: zoom, blur or highlight.`,
    );
  if (effect !== "zoom" && !clip.adjustment)
    throw new TimelineError(
      "unsupported",
      `A ${effect} draws over the picture below it, so it needs an adjustment layer: insert a clip of kind "adjustment" above ${clipName(clip)}.`,
    );
  const base =
    clip.region && clip.region.effect === effect
      ? clip.region
      : {
          ...defaultRegion(effect, fps),
          ...(clip.region && { box: clip.region.box }),
        };
  const next = editRegion(base, edit);
  const window = base.zoomWindow && shownRegion(clip)?.zoomWindow;
  if (!window || next.zoomWindow) return next;
  const zoomWindow = rampZoomWindow(
    window,
    { start: clip.start, end: clipEnd(clip) },
    base,
    next,
  );
  return zoomWindow
    ? { ...next, zoomWindow: keptZoomWindow(zoomWindow, clip) }
    : next;
}

function splitClips(
  clips: Clip[],
  targets: Clip[],
  at: number,
  fps: Fps,
  { taken, onCreate, name }: Minting,
  razor?: { trackAt: (index: number) => Track | undefined },
): Clip[] {
  if (!targets.length) return clips;
  for (const clip of targets)
    if (clip.sourceRestrictions?.split)
      throw new TimelineError(
        "unsupported",
        splitRefused(clip, clip.sourceRestrictions.split),
      );
  const regionPiece = (clip: Clip, side: "left" | "right") => {
    const region = shownRegion(clip);
    if (!region) return null;
    if (!razor || clip.adjustment) return cutRegion(region, side);
    const takenOver = () =>
      clips.some(
        (layer) =>
          layer.adjustment &&
          layer.track > clip.track &&
          layer.start >= clip.start &&
          layer.start < at &&
          layer.region?.effect === "zoom" &&
          layer.region.box.width < 1 &&
          layer.enabled &&
          razor.trackAt(layer.track)?.enabled !== false,
      );
    return cutRegion(region, side, {
      offset: at - clip.start,
      duration: clip.duration,
      takenOver,
    });
  };
  const rights = targets.map((clip): Clip => {
    const id = name(clip.id, clip.id);
    onCreate(id, { copyOf: clip.id });
    return {
      ...windowClip(clip, at, clipEnd(clip), fps),
      ...windowScenes(clip, at - clip.start, clip.duration, true),
      id,
      startRef: null,
      ...(clip.title && { title: cutTitle(clip.title).right }),
      region: regionPiece(clip, "right"),
    };
  });
  const ids = new Set(targets.map((clip) => clip.id));
  const cut = [
    ...clips.map((clip) =>
      ids.has(clip.id)
        ? {
            ...windowClip(clip, clip.start, at, fps),
            ...windowScenes(clip, 0, at - clip.start, true),
            ...(clip.title && { title: cutTitle(clip.title).left }),
            region: regionPiece(clip, "left"),
          }
        : clip,
    ),
    ...rights,
  ];
  return regroupLinks(
    cut,
    new Set(targets.flatMap((clip) => clip.link ?? [])),
    taken,
  );
}

/** Keep affected pieces linked only within their surviving overlap groups. */
function regroupLinks(
  clips: Clip[],
  links: ReadonlySet<string>,
  taken: Set<string>,
): Clip[] {
  if (!links.size) return clips;
  const relinked = new Map<string, string | null>();
  for (const link of links) {
    const components = overlapping(clips.filter((clip) => clip.link === link));
    let kept = false;
    for (const component of components) {
      const next =
        component.length < 2 ? null : kept ? uniqueName(taken, "lk", 1) : link;
      if (next === link) kept = true;
      for (const clip of component) relinked.set(clip.id, next);
    }
  }
  return clips.map((clip) =>
    relinked.has(clip.id) && relinked.get(clip.id) !== clip.link
      ? { ...clip, link: relinked.get(clip.id)! }
      : clip,
  );
}

/** Clips grouped by overlapping time, earliest group first. */
function overlapping(clips: Clip[]): Clip[][] {
  const components: Clip[][] = [];
  let end = -Infinity;
  for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
    if (clip.start < end) components.at(-1)!.push(clip);
    else components.push([clip]);
    end = clip.start < end ? Math.max(end, clipEnd(clip)) : clipEnd(clip);
  }
  return components;
}

/** Removes `[from, to)` from one track, cutting clips at the boundaries. Linked partners elsewhere stay whole. */
function clearRange(
  clips: Clip[],
  track: number,
  from: number,
  to: number,
  fps: Fps,
  mint: Minting,
  fixed: ReadonlySet<string> = new Set(),
): Clip[] {
  const overlaps = (clip: Clip) =>
    !fixed.has(clip.id) && clip.start < to && clipEnd(clip) > from;
  const targets = clips.filter(
    (clip) => clip.track === track && overlaps(clip),
  );
  if (!targets.length) return clips;
  for (const clip of targets)
    if (
      clip.start >= from &&
      clipEnd(clip) <= to &&
      clip.sourceRestrictions?.remove
    )
      throw new TimelineError("unsupported", clip.sourceRestrictions.remove);
  // Only a clip with surviving material on both sides needs a copy.
  const next = splitClips(
    clips,
    targets.filter((clip) => clip.start < from && clipEnd(clip) > to),
    to,
    fps,
    mint,
  );
  const cut = next.flatMap((clip) => {
    if (clip.track !== track || !overlaps(clip)) return [clip];
    if (clip.start < from) return [windowClip(clip, clip.start, from, fps)];
    if (clipEnd(clip) <= to) return [];
    return [windowClip(clip, to, clipEnd(clip), fps)];
  });
  return regroupLinks(
    cut,
    new Set(targets.flatMap((clip) => clip.link ?? [])),
    mint.taken,
  );
}

/**
 * Lifts sorted disjoint `ranges` across `tracks`, matching `clearRange` per `(range, track)` from
 * the last range back while only copying the clips overlapping each range and their linked partners.
 */
function clearRanges(
  clips: Clip[],
  tracks: ReadonlySet<number>,
  ranges: readonly (readonly [number, number])[],
  fps: Fps,
  mint: Minting,
  fixed?: ReadonlySet<string>,
): Clip[] {
  if (!ranges.length || !tracks.size) return clips;
  if (ranges.length === 1) {
    let lifted = clips;
    const [from, to] = ranges[0]!;
    for (const track of tracks)
      lifted = clearRange(lifted, track, from, to, fps, mint, fixed);
    return lifted;
  }
  const order = new Map<string, number>();
  const live = new Map<string, Clip>();
  const linked = new Map<string, Set<string>>();
  const join = ({ id, link }: Clip) => {
    if (!link) return;
    let group = linked.get(link);
    if (!group) {
      group = new Set();
      linked.set(link, group);
    }
    group.add(id);
  };
  const canCut = (clip: Clip) => tracks.has(clip.track) && !fixed?.has(clip.id);
  const active: Clip[] = [];
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    order.set(clip.id, i);
    live.set(clip.id, clip);
    join(clip);
    if (canCut(clip)) active.push(clip);
  }
  const ending = new EndHeap(active);
  for (let k = ranges.length - 1; k >= 0; k--) {
    const [from, to] = ranges[k]!;
    const reachedByTrack = new Map<number, string[]>();
    for (
      let clip = ending.peek();
      clip && clipEnd(clip) > from;
      clip = ending.peek()
    ) {
      ending.pop();
      if (live.get(clip.id) !== clip) continue;
      if (clip.start < to) {
        const list = reachedByTrack.get(clip.track);
        if (list) list.push(clip.id);
        else reachedByTrack.set(clip.track, [clip.id]);
      }
    }
    if (!reachedByTrack.size) continue;
    for (const track of tracks) {
      const reachedIds = reachedByTrack.get(track);
      if (!reachedIds?.length) continue;
      const ids = new Set<string>();
      for (const id of reachedIds) {
        const clip = live.get(id);
        if (!clip) continue;
        ids.add(id);
        if (clip.link)
          for (const partnerId of linked.get(clip.link) ?? [])
            ids.add(partnerId);
      }
      if (!ids.size) continue;
      const pool = [...ids]
        .map((id) => live.get(id)!)
        .sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      const cut = clearRange(pool, track, from, to, fps, mint, fixed);
      for (const clip of pool) {
        if (clip.link) linked.get(clip.link)!.delete(clip.id);
        live.delete(clip.id);
      }
      for (const clip of cut) {
        if (!order.has(clip.id)) order.set(clip.id, order.size);
        live.set(clip.id, clip);
        join(clip);
        if (canCut(clip) && clip.start < from) ending.push(clip);
      }
    }
  }
  return [...live.values()].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

export function mergeRanges(
  ranges: (readonly [number, number])[],
): [number, number][] {
  const merged: [number, number][] = [];
  for (const [start, end] of ranges.toSorted((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** Each set's next number to try per base. A set only grows, so every name below it is taken. */
const nextNames = new WeakMap<Set<string>, Map<string, number>>();

function uniqueName(taken: Set<string>, base: string, first: number): string {
  const next = nextNames.get(taken) ?? new Map<string, number>();
  nextNames.set(taken, next);
  let n = Math.max(first, next.get(base) ?? first);
  let name = `${base}-${n++}`;
  while (taken.has(name)) name = `${base}-${n++}`;
  taken.add(name);
  next.set(base, n);
  return name;
}

function slug(src: string, fallback: string): string {
  const name = src.split(/[?#]/, 1)[0]!.split("/").at(-1) ?? "";
  return (
    name
      .replace(/\.[^.]*$/, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 60)
      .replace(/^-|-$/g, "") || fallback
  );
}

/** Snapshot a selection with its linked partners; copies must own their source bytes. */
export function copyClips(timeline: Timeline, ids: readonly string[]): Clip[] {
  const byId = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const named = ids.map((id) => {
    const clip = byId.get(id);
    if (!clip) throw new TimelineError("not_found", `No clip has id ${id}.`);
    return clip;
  });
  const clips = withPartners(timeline.clips, named);
  for (const clip of clips)
    if (clip.sourceRestrictions?.copy)
      throw new TimelineError(
        "unsupported",
        `${clipName(clip)} can't be copied. ${clip.sourceRestrictions.copy}`,
      );
  return clips;
}
