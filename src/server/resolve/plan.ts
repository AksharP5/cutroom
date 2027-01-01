import { basename } from "node:path";
import {
  VOLUME_TARGET,
  gainedVolume,
  parseAutomation,
  sampleAutomationLane,
} from "@hyperframes/core/audio-automation";
import { clampFadesToDuration } from "@hyperframes/core/audio-fade";
import { getAudioFxDef } from "@hyperframes/core/audio-fx";
import { parseRateLane } from "@hyperframes/core/speed-ramp";
import { mediaName } from "../../shared/media";
import { mainChain } from "../../shared/timeline/fx";
import type { FxNode } from "../../shared/timeline/fx";
import { cubicBezier, valueAt } from "../../shared/timeline/keyframes";
import type { KeyframeValues } from "../../shared/timeline/keyframes";
import { BLEND_MODES } from "../../shared/timeline/elementStyle";
import { colourOnly } from "../../shared/timeline/grade";
import type { Grade } from "../../shared/timeline/grade";
import { REGION_EASE_CURVES } from "../../shared/timeline/region";
import type { Region } from "../../shared/timeline/region";
import { zoomReach, zoomSegment } from "../../shared/timeline/regionStyle";
import { elementBounds, resolveClip } from "../../shared/timeline/clipTiming";
import {
  AUDIO_SAMPLE_RATE,
  frames,
  pictureAt,
  soundSource,
  sourceAt,
  sourceSeconds,
} from "../../shared/timeline/piece";
import { isAudioKind } from "../../shared/timeline/schema";
import type {
  AudioTrackRole,
  Clip,
  Fps,
  KeyframeEase,
  KeyframeProperty,
  Marker,
  Timeline,
  Transition,
} from "../../shared/timeline/schema";
import { formatTimecode } from "../../shared/timeline/timecode";
import { mixSilences, trackMix } from "../../shared/timeline/tracks";
import { framesBefore, sameTransition } from "../../shared/timeline/transition";
import {
  add,
  element,
  fcpxmlDocument,
  fileUrl,
  framesAt,
  rational,
} from "./fcpxml";
import type { Element, Rational } from "./fcpxml";
import type { MediaFacts } from "./probe";
import { oneLine } from "./text";

/**
 * A clip's media as the planner reads it: a probed video or audio file, or a still image. `sound`
 * stands in for a file's sound when Resolve needs a WAV copy.
 */
export type ClipMedia =
  | { kind: "file"; facts: MediaFacts; sound?: MediaFacts }
  | { kind: "still"; path: string };
type FileMedia = Extract<ClipMedia, { kind: "file" }>;

const mediaPath = (media: ClipMedia) =>
  media.kind === "file" ? media.facts.path : media.path;

/** The file a clip's sound is read from. */
const soundOf = (media: FileMedia): FileMedia => ({
  kind: "file",
  facts: media.sound ?? media.facts,
});

export interface PlanInput {
  name: string;
  timeline: Timeline;
  size: { width: number; height: number };
  /** Local media for each clip that has it, by clip id. */
  media: ReadonlyMap<string, ClipMedia>;
  /** Clips rendered into a layer, whose zooms are already drawn. */
  baked?: ReadonlySet<string>;
}

interface GradeTarget extends ClipTarget {
  grade: Grade;
}

interface TransitionTarget extends ClipTarget {
  transition: Transition;
  /** Cutroom uses linear fades when one of these sounds has authored automation. */
  linear?: boolean;
}

interface ClipTarget {
  kind: "video" | "audio";
  track: number;
  start: number;
  end: number;
  label: string;
  source: string;
}

interface RetimeTarget extends ClipTarget {
  percent: number;
}

interface FadeTarget extends ClipTarget {
  fadeIn: number;
  fadeOut: number;
}

interface TrackTarget {
  kind: ClipTarget["kind"];
  index: number;
  empty: boolean;
  name: string | null;
  locked: boolean;
  syncLock: boolean;
}

export interface Plan {
  placements: (ClipTarget & { audioChannels?: number })[];
  grades: GradeTarget[];
  transitions: TransitionTarget[];
  retimes: RetimeTarget[];
  fades: FadeTarget[];
  links: ClipTarget[][];
  tracks: TrackTarget[];
  timelineMarkers: Marker[];
  /** Absolute file paths used by the FCPXML's media resources. */
  mediaPaths: string[];
  fcpxml: string;
  /** Resolve's marker EDL, or null when the timeline has no markers. */
  markers: string | null;
  /** Plain sentences naming what Resolve will not show as Cutroom does. */
  notes: string[];
}

/** Resolve reads FCPXML's position and crop in hundredths of the frame's height. */
const heightPercent = (pixels: number, height: number) =>
  (pixels / height) * 100;

/** The CSS perspective Cutroom zooms under; see regionStyle. */
const PERSPECTIVE = 1000;

/** Resolve's floor for clip volume. */
const SILENCE_DB = -96;
const decibels = (gain: number) =>
  gain > 0 ? Math.max(SILENCE_DB, 20 * Math.log10(gain)) : SILENCE_DB;

/** Resolve's names for Cutroom's transitions; FCPXML names Final Cut's effect by its uid. */
const TRANSITIONS = {
  dissolve: {
    name: "Cross Dissolve",
    uid: "FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265",
  },
  dip: {
    name: "Fade To Color",
    uid: "FxPlug:1F8A3B6C-3C1C-4F8C-A73F-35F4C1D1D7C1",
  },
} as const;

export const resolveMarkerColor: Record<Marker["color"], string> = {
  blue: "Blue",
  cyan: "Cyan",
  green: "Green",
  yellow: "Yellow",
  red: "Red",
  pink: "Pink",
  purple: "Purple",
};

interface Zoom {
  /** Clip-local frames, end exclusive. */
  start: number;
  end: number;
  region: Region;
}

/**
 * How far a zoom has eased in at a frame of its span, as Cutroom's stylesheet animates it. Cut off
 * by the next zoom at `cut`, it starts at full strength when its ramp in can't finish, and holds
 * instead of ramping out.
 */
function zoomProgress(
  { start, end, region }: Zoom,
  frame: number,
  cut: number,
) {
  const length = end - start;
  const at = frame - start;
  if (at < 0 || frame >= cut) return 0;
  const curve = REGION_EASE_CURVES[region.ease];
  const rampOut = Math.min(region.out, length);
  const rampIn = Math.min(region.in, length - rampOut - (rampOut ? 0 : 1));
  if (rampIn > 0 && at < rampIn && start + rampIn <= cut)
    return cubicBezier(curve, at / rampIn);
  if (cut === end && rampOut > 0 && at > length - rampOut)
    return 1 - cubicBezier(curve, (at - (length - rampOut)) / rampOut);
  return 1;
}

/**
 * The zoom at a clip-local frame as a scale about the frame's centre and a translation applied
 * before it, the same perspective `translate` Cutroom draws. A later zoom ends the earlier one.
 */
function zoomAt(
  zooms: readonly Zoom[],
  frame: number,
  size: PlanInput["size"],
) {
  const index = zooms.findLastIndex((zoom) => zoom.start <= frame);
  if (index === -1) return { scale: 1, x: 0, y: 0 };
  const zoom = zooms[index]!;
  const cut = Math.min(zoom.end, zooms[index + 1]?.start ?? zoom.end);
  const progress = zoomProgress(zoom, frame, cut);
  const { x, y, width } = zoom.region.box;
  const share = 1 - width;
  const depth = PERSPECTIVE * share * progress;
  return {
    scale: PERSPECTIVE / (PERSPECTIVE - depth),
    x: ((size.width / 2) * share - x * size.width) * progress,
    y: ((size.height / 2) * share - y * size.height) * progress,
  };
}

/**
 * Values at every frame, keeping only the frames where the motion bends: every frame dropped
 * lies on the straight line between the keys around it, so linear keys redraw each frame exactly.
 */
export function simplify<V>(
  values: readonly V[],
  numbers: (value: V) => number[],
  tolerance = 1e-4,
): { frame: number; value: V }[] {
  const points = values.map(numbers);
  const length = values.length;
  if (length <= 2) {
    const kept = [0];
    if (length > 1) kept.push(length - 1);
    return kept.map((frame) => ({ frame, value: values[frame]! }));
  }

  const dims = points[0]!.length;
  const kept = [0];
  if (dims === 0) {
    kept.push(length - 1);
    return kept.map((frame) => ({ frame, value: values[frame]! }));
  }

  // Per-dimension slope-cone bounds from anchor `from`, plus conservative inner bounds
  // (`safeLo`/`safeHi`) that absorb IEEE-754 rounding. Fast accepts prove every interior frame
  // passes; witness checks reject in O(1); only boundary ties fall back to an exact scan.
  const lo = new Float64Array(dims);
  const hi = new Float64Array(dims);
  const safeLo = new Float64Array(dims);
  const safeHi = new Float64Array(dims);
  const loIdx = new Int32Array(dims);
  const hiIdx = new Int32Array(dims);
  const reset = () => {
    lo.fill(-Infinity);
    hi.fill(Infinity);
    safeLo.fill(-Infinity);
    safeHi.fill(Infinity);
    loIdx.fill(-1);
    hiIdx.fill(-1);
  };
  reset();

  const matchesFrame = (from: number, to: number, frame: number) => {
    const share = (frame - from) / (to - from);
    const pFrom = points[from]!;
    const pTo = points[to]!;
    const pFrame = points[frame]!;
    for (let j = 0; j < dims; j++) {
      if (
        !(
          Math.abs(pFrom[j]! + (pTo[j]! - pFrom[j]!) * share - pFrame[j]!) <=
          tolerance
        )
      )
        return false;
    }
    return true;
  };

  const straight = (from: number, to: number) => {
    for (let frame = from + 1; frame < to; frame++) {
      if (!matchesFrame(from, to, frame)) return false;
    }
    return true;
  };

  let from = 0;
  let pFrom = points[0]!;
  let sawNonFinite = false;
  for (let j = 0; j < dims; j++) {
    if (!Number.isFinite(pFrom[j]!)) {
      sawNonFinite = true;
      break;
    }
  }
  const finiteTolerance = Number.isFinite(tolerance) && tolerance >= 0;

  for (let to = 2; to < length; to++) {
    const mid = to - 1;
    const pMid = points[mid]!;
    const pTo = points[to]!;
    const df = mid - from;
    const dt = to - from;
    let ambiguous = !finiteTolerance || sawNonFinite;
    let failed = false;

    for (let j = 0; j < dims; j++) {
      const a = pFrom[j]!;
      const b = pMid[j]!;
      const c = pTo[j]!;
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const diffMid = b - a;
        const rawLo = (diffMid - tolerance) / df;
        const rawHi = (diffMid + tolerance) / df;
        const midErr =
          (8 * Number.EPSILON * (Math.abs(a) + Math.abs(b) + tolerance)) / df +
          4 * Number.MIN_VALUE;
        if (rawLo > lo[j]!) {
          lo[j] = rawLo;
          loIdx[j] = mid;
        }
        if (rawHi < hi[j]!) {
          hi[j] = rawHi;
          hiIdx[j] = mid;
        }
        const tightenedLo = rawLo + midErr;
        if (tightenedLo > safeLo[j]!) safeLo[j] = tightenedLo;
        const tightenedHi = rawHi - midErr;
        if (tightenedHi < safeHi[j]!) safeHi[j] = tightenedHi;
      } else {
        sawNonFinite = true;
        ambiguous = true;
      }

      if (!Number.isFinite(c) || !Number.isFinite(a)) {
        ambiguous = true;
        continue;
      }
      const slope = (c - a) / dt;
      const toErr =
        (8 * Number.EPSILON * Math.abs(c - a)) / dt + 4 * Number.MIN_VALUE;
      if (
        Number.isFinite(slope) &&
        Number.isFinite(toErr) &&
        Number.isFinite(safeLo[j]!) &&
        Number.isFinite(safeHi[j]!) &&
        slope >= safeLo[j]! + toErr &&
        slope <= safeHi[j]! - toErr
      ) {
        continue;
      }
      const wLo = loIdx[j]!;
      if (
        wLo >= 0 &&
        slope < safeLo[j]! + toErr &&
        !matchesFrame(from, to, wLo)
      ) {
        failed = true;
        break;
      }
      const wHi = hiIdx[j]!;
      if (
        wHi >= 0 &&
        slope > safeHi[j]! - toErr &&
        !matchesFrame(from, to, wHi)
      ) {
        failed = true;
        break;
      }
      ambiguous = true;
    }

    if (failed || (ambiguous && !straight(from, to))) {
      kept.push(mid);
      from = mid;
      pFrom = pMid;
      reset();
      sawNonFinite = false;
      for (let j = 0; j < dims; j++) {
        if (!Number.isFinite(pFrom[j]!)) {
          sawNonFinite = true;
          break;
        }
      }
    }
  }

  kept.push(length - 1);
  return kept.map((frame) => ({ frame, value: values[frame]! }));
}

type VolumeProfile =
  | { kind: "flat"; amount: string | null }
  | { kind: "animated"; initial: string; keys: Key<number>[] };

interface Context {
  input: PlanInput;
  fps: Fps;
  notes: string[];
  assets: Element[];
  mediaPaths: Set<string>;
  formats: Element[];
  assetIds: Map<string, string>;
  formatIds: Map<string, string>;
  /** Resolve's audio lanes, A1 first, by key. */
  audioLanes: Map<string, number>;
  /** Clip-local zooms on each clip, from its own region and adjustment layers above it. */
  zooms: Map<string, Zoom[]>;
  hidden: ReadonlySet<number>;
  muted: ReadonlySet<number>;
  /** Whether Cutroom's mix silences a clip: its track, a solo, or its bus's mute. */
  silent(clip: Clip): boolean;
  trackNames: Map<number, string>;
  tracksByIndex: ReadonlyMap<number, Timeline["tracks"][number]>;
  audioGroupsById: ReadonlyMap<
    string,
    NonNullable<Timeline["authoredAudioGroups"]>[number]
  >;
  mainGainEffects: readonly FxNode[];
  volumeProfiles: Map<Clip, VolumeProfile>;
}

const nextId = (context: Context) =>
  `r${context.assets.length + context.formats.length + 2}`;

function formatFor(context: Context, video: MediaFacts["video"]) {
  const key = video
    ? `${video.rate.num}/${video.rate.den} ${video.width}x${video.height}`
    : "still";
  let id = context.formatIds.get(key);
  if (id) return id;
  id = nextId(context);
  context.formatIds.set(key, id);
  context.formats.push(
    element("format", {
      id,
      frameDuration: video
        ? rational(video.rate.den, video.rate.num)
        : undefined,
      width: video?.width ?? context.input.size.width,
      height: video?.height ?? context.input.size.height,
    }),
  );
  return id;
}

/** The asset for a file: with its picture and sound, or its picture or sound alone. */
function assetFor(
  context: Context,
  media: ClipMedia,
  role: "all" | "picture" | "sound",
) {
  const path = mediaPath(media);
  const key = `${role} ${path}`;
  let id = context.assetIds.get(key);
  if (id) return id;
  const facts = media.kind === "file" ? media.facts : null;
  const video = role === "sound" ? null : (facts?.video ?? null);
  const audio = role === "picture" ? null : (facts?.audio ?? null);
  const format =
    media.kind === "still" || video ? formatFor(context, video) : undefined;
  id = nextId(context);
  context.assetIds.set(key, id);
  context.mediaPaths.add(path);
  context.assets.push(
    element(
      "asset",
      {
        id,
        name: basename(path),
        start: sourceOrigin(media),
        duration:
          media.kind === "still"
            ? rational(0)
            : rational(Math.round(media.facts.duration * 1e6), 1e6),
        hasVideo: media.kind === "still" || video ? 1 : 0,
        hasAudio: audio ? 1 : 0,
        format,
        audioSources: audio ? 1 : undefined,
        audioChannels: audio?.channels,
        audioRate: audio?.sampleRate,
      },
      [element("media-rep", { kind: "original-media", src: fileUrl(path) })],
    ),
  );
  return id;
}

/** Where Resolve numbers a file's frames from: its timecode, or zero. */
const sourceOrigin = (media: ClipMedia): Rational =>
  media.kind === "file" && media.facts.video
    ? framesAt(media.facts.video.timecode, media.facts.video.rate)
    : rational(0);

/**
 * The source a clip starts at in Resolve: the picture export shows at its first frame, counted
 * on Resolve's frame grid, or for sound alone the source sample the mixer reads first.
 */
function sourceStart(clip: Clip, media: ClipMedia, fps: Fps): Rational {
  if (media.kind === "still") return rational(0);
  const piece = resolveClip(clip, fps);
  const { video, audio } = media.facts;
  if (video) {
    const ordinal = pictureAt(
      video.pictures,
      sourceAt(piece, frames(clip.start, fps)),
    );
    const lead = video.lead && "frames" in video.lead ? video.lead.frames : 0;
    return add(
      sourceOrigin(media),
      framesAt(lead + Number(ordinal ?? 0n), video.rate),
    );
  }
  const rate = audio?.sampleRate ?? AUDIO_SAMPLE_RATE;
  const { start } = soundSource(piece);
  return rational(Math.round(sourceSeconds(start) * rate), rate);
}

/** Resolve keeps keys at their full-source offsets when the script changes speed. */
function keyOrigin(clip: Clip, media: ClipMedia, start: Rational): Rational {
  if (clip.playbackRate === 1) return start;
  const origin = sourceOrigin(media);
  const elapsed = add(start, rational(-origin.num, origin.den));
  const seconds = Number(elapsed.num) / Number(elapsed.den) / clip.playbackRate;
  return add(origin, rational(Math.round(seconds * 1e6), 1e6));
}

/** What Resolve and the summary call a clip. */
export const label = (clip: Clip) =>
  clip.label ?? clip.textPreview ?? (clip.src ? mediaName(clip.src) : clip.id);

const where = (context: Context, clip: Clip) =>
  `"${oneLine(label(clip))}" at ${formatTimecode(clip.start, context.fps)} on ${context.trackNames.get(clip.track) ?? "its track"}`;

/** Keyframe values in FCPXML's units, as numbers for comparison and as attribute text. */
const PROPERTY_TEXT = {
  position: (value: KeyframeValues["position"], height: number) =>
    `${num(heightPercent(value.x, height))} ${num(-heightPercent(value.y, height))}`,
  scale: (value: KeyframeValues["scale"]) => `${num(value.x)} ${num(value.y)}`,
  rotation: (value: number) => num(-value),
  opacity: (value: number) => num(value),
} as const;
const num = (value: number) => String(Number(value.toFixed(6)) + 0);

type Picture = Omit<KeyframeValues, "crop"> & { crop: KeyframeValues["crop"] };

/** What a clip draws at a clip-local frame, its zooms included. */
function drawnAt(context: Context, clip: Clip, frame: number): Picture {
  const zoom = zoomAt(
    context.zooms.get(clip.id) ?? [],
    frame,
    context.input.size,
  );
  const position = valueAt(clip, "position", frame);
  const scale = valueAt(clip, "scale", frame);
  return {
    position: {
      x: zoom.scale * (position.x + zoom.x),
      y: zoom.scale * (position.y + zoom.y),
    },
    scale: { x: zoom.scale * scale.x, y: zoom.scale * scale.y },
    rotation: valueAt(clip, "rotation", frame),
    crop: valueAt(clip, "crop", frame),
    opacity: valueAt(clip, "opacity", frame),
  };
}

const NUMBERS: {
  [P in KeyframeProperty]: (value: KeyframeValues[P]) => number[];
} = {
  position: (value) => [value.x, value.y],
  scale: (value) => [value.x, value.y],
  rotation: (value) => [value],
  crop: (value) => [value.top, value.right, value.bottom, value.left],
  opacity: (value) => [value],
};

type Key<V> = { frame: number; value: V };

/**
 * A key's time, a hundredth of a frame late: Resolve rounds key times down in floating point, so
 * a key exactly on an NTSC frame (226 frames is 7.540866... s) can land on the frame before.
 */
const keyTime = (origin: Rational, frame: number, fps: Fps) =>
  add(
    origin,
    rational(
      (BigInt(frame) * 100n + 1n) * BigInt(fps.den),
      BigInt(fps.num) * 100n,
    ),
  );

/**
 * One property's linear keys: the clip's own keyframes when its motion is linear or held, which
 * Resolve draws the same way, otherwise every frame the motion bends on. CSS's cubic-bezier eases
 * and Cutroom's zooms have no exact Resolve ease, so they are drawn frame by frame.
 */
function keysOf<P extends KeyframeProperty>(
  context: Context,
  clip: Clip,
  property: P,
): Key<KeyframeValues[P]>[] | null {
  const own = clip.keyframes?.[property] as
    | { frame: number; value: KeyframeValues[P]; ease: KeyframeEase }[]
    | undefined;
  const zoomed =
    (property === "position" || property === "scale") &&
    (context.zooms.get(clip.id)?.length ?? 0) > 0;
  if (!own && !zoomed) return null;
  const native =
    own &&
    !zoomed &&
    own.every(
      (key, index) =>
        key.frame >= 0 &&
        (key.ease === "linear" ||
          key.ease === "hold" ||
          index === own.length - 1),
    );
  if (native)
    return own.flatMap(({ frame, value, ease }, index) => {
      const next = own[index + 1];
      return ease === "hold" && next && next.frame - 1 > frame
        ? [
            { frame, value },
            { frame: next.frame - 1, value },
          ]
        : [{ frame, value }];
    });
  const zooms = context.zooms.get(clip.id) ?? [];
  const { size } = context.input;
  const values = new Array<KeyframeValues[P]>(clip.duration);
  if (property === "position") {
    const staticPosition = own ? null : valueAt(clip, "position", 0);
    for (let frame = 0; frame < clip.duration; frame++) {
      const zoom = zoomAt(zooms, frame, size);
      const position = staticPosition ?? valueAt(clip, "position", frame);
      values[frame] = {
        x: zoom.scale * (position.x + zoom.x),
        y: zoom.scale * (position.y + zoom.y),
      } as KeyframeValues[P];
    }
  } else if (property === "scale") {
    const staticScale = own ? null : valueAt(clip, "scale", 0);
    for (let frame = 0; frame < clip.duration; frame++) {
      const zoom = zoomAt(zooms, frame, size);
      const scale = staticScale ?? valueAt(clip, "scale", frame);
      values[frame] = {
        x: zoom.scale * scale.x,
        y: zoom.scale * scale.y,
      } as KeyframeValues[P];
    }
  } else {
    for (let frame = 0; frame < clip.duration; frame++) {
      values[frame] = valueAt(clip, property, frame);
    }
  }
  return simplify(values, NUMBERS[property]);
}

/** A `<param>` animating one property, with times in the clip's own (source) time. */
function animation<V>(
  name: string,
  keys: Key<V>[],
  text: (value: V) => string,
  origin: Rational,
  fps: Fps,
) {
  return element("param", { name, value: text(keys[0]!.value) }, [
    element(
      "keyframeAnimation",
      {},
      keys.map((key) =>
        element("keyframe", {
          time: keyTime(origin, key.frame, fps),
          value: text(key.value),
        }),
      ),
    ),
  ]);
}

const UNSUPPORTED_STYLES = [
  ["fill", "background fill"],
  ["border", "border"],
  ["borderRadius", "corner radius"],
  ["shadow", "drop shadow"],
  ["blur", "blur"],
  ["width", "box width"],
  ["height", "box height"],
  ["mask", "mask"],
] as const;

/** The crop, conform, transform and opacity adjustments that place a picture as Cutroom does. */
function pictureAdjustments(
  context: Context,
  clip: Clip,
  origin: Rational,
): Element[] {
  const { fps } = context;
  const { height } = context.input.size;
  const first = drawnAt(context, clip, 0);
  const adjustments: Element[] = [];

  const crop = keysOf(context, clip, "crop");
  const edges = ["left", "right", "top", "bottom"] as const;
  if (crop || edges.some((edge) => first.crop[edge])) {
    adjustments.push(
      element("adjust-crop", { mode: "trim" }, [
        element(
          "trim-rect",
          Object.fromEntries(
            edges.map((edge) => [
              edge,
              num(heightPercent(first.crop[edge], height)),
            ]),
          ),
          crop
            ? edges.map((edge) =>
                animation(
                  edge,
                  crop,
                  (value) => num(heightPercent(value[edge], height)),
                  origin,
                  fps,
                ),
              )
            : [],
        ),
      ]),
    );
  }

  const fit = clip.style.objectFit;
  if (fit === "fill" || fit === "none" || fit === "scale-down")
    context.notes.push(
      `${where(context, clip)} uses the CSS fit mode "${fit}". Match its framing in Resolve's Transform and Scaling controls using the Cutroom picture as a reference.`,
    );
  adjustments.push(
    element("adjust-conform", {
      type: fit === "cover" || fit === "fill" ? "fill" : "fit",
    }),
  );

  const position = keysOf(context, clip, "position");
  const scale = keysOf(context, clip, "scale");
  const rotation = keysOf(context, clip, "rotation");
  const transformed =
    position ||
    scale ||
    rotation ||
    first.position.x ||
    first.position.y ||
    first.scale.x !== 1 ||
    first.scale.y !== 1 ||
    first.rotation;
  const toPosition = (value: KeyframeValues["position"]) =>
    PROPERTY_TEXT.position(value, height);
  if (transformed)
    adjustments.push(
      element(
        "adjust-transform",
        {
          position: toPosition(first.position),
          scale: PROPERTY_TEXT.scale(first.scale),
          rotation: first.rotation
            ? PROPERTY_TEXT.rotation(first.rotation)
            : undefined,
        },
        [
          ...(position
            ? [animation("position", position, toPosition, origin, fps)]
            : []),
          ...(scale
            ? [animation("scale", scale, PROPERTY_TEXT.scale, origin, fps)]
            : []),
          ...(rotation
            ? [
                animation(
                  "rotation",
                  rotation,
                  PROPERTY_TEXT.rotation,
                  origin,
                  fps,
                ),
              ]
            : []),
        ],
      ),
    );

  const opacity = keysOf(context, clip, "opacity");
  if (opacity || first.opacity !== 1)
    adjustments.push(
      element(
        "adjust-blend",
        { amount: num(first.opacity) },
        opacity
          ? [animation("amount", opacity, PROPERTY_TEXT.opacity, origin, fps)]
          : [],
      ),
    );

  if (clip.style.blend)
    context.notes.push(
      `Set the Composite Mode of ${where(context, clip)} to ${BLEND_MODES[clip.style.blend].label} in Resolve's Inspector.`,
    );
  let unsupported: string[] | undefined;
  for (const [field, name] of UNSUPPORTED_STYLES) {
    if (clip.style[field] === undefined) continue;
    unsupported ??= [];
    unsupported.push(`${name} ${JSON.stringify(clip.style[field])}`);
  }
  if (unsupported)
    context.notes.push(
      `Rebuild the inline styling on ${where(context, clip)} in Fusion. ${unsupported.join(", ")}.`,
    );
  return adjustments;
}

type GainCurve =
  | { constant: true; gain: number }
  | { constant: false; sample: (frame: number) => number };

/** The sound level a clip plays at a clip-local frame, in linear gain. */
function gainCurve(context: Context, clip: Clip): GainCurve {
  const { fps } = context;
  const track = context.tracksByIndex.get(clip.track);
  const trackGain = clip.trackGainWarning ? 1 : (track?.volume ?? 1);
  const group = clip.authoredAudioGroupId
    ? context.audioGroupsById.get(clip.authoredAudioGroupId)
    : undefined;
  const groupGain = group?.volume ?? 1;
  const lanes = clip.automation ? parseAutomation(clip.automation).lanes : [];
  const lane = lanes.find((entry) => entry.target === VOLUME_TARGET);
  const clipEffects = gainEffects(clip.fx);
  const clipEffectLanes = clipEffects.map((effect) => ({
    effect,
    lane: lanes.find((entry) => entry.target === `fx.${effect.id}.gain`),
  }));
  const trackEffects = gainEffects(
    clip.trackGainWarning ? [] : (track?.fx ?? []),
  );
  const groupEffects = gainEffects(group?.fx ?? []);
  const mainEffects = context.mainGainEffects;
  if (!lane && clipEffectLanes.every((entry) => !entry.lane)) {
    let fxDb = 0;
    for (const effect of clipEffects) fxDb += Number(effect.params.gain ?? 0);
    for (const effect of trackEffects) fxDb += Number(effect.params.gain ?? 0);
    for (const effect of groupEffects) fxDb += Number(effect.params.gain ?? 0);
    for (const effect of mainEffects) fxDb += Number(effect.params.gain ?? 0);
    return {
      constant: true,
      gain: (clip.volume ?? 1) * trackGain * groupGain * 10 ** (fxDb / 20),
    };
  }
  const effects = [
    ...clipEffectLanes,
    ...trackEffects.map((effect) => ({ effect, lane: undefined })),
    ...groupEffects.map((effect) => ({ effect, lane: undefined })),
    ...mainEffects.map((effect) => ({ effect, lane: undefined })),
  ];
  const seconds = (frames: number) => (frames * fps.den) / fps.num;
  return {
    constant: false,
    sample: (frame: number) => {
      const time = seconds(frame);
      const level = lane
        ? gainedVolume(sampleAutomationLane(lane, time), clip.volume ?? 1)
        : (clip.volume ?? 1);
      const fxDb = effects.reduce((sum, entry) => {
        const gain = entry.lane
          ? sampleAutomationLane(entry.lane, time)
          : Number(entry.effect.params.gain ?? 0);
        return sum + gain;
      }, 0);
      return level * trackGain * groupGain * 10 ** (fxDb / 20);
    },
  };
}

/** A chain of gain stages can be folded into editable clip volume without changing its sound. */
function gainEffects(chain: readonly FxNode[]) {
  const enabled = chain.filter((effect) => effect.enabled);
  return enabled.every((effect) => effect.type === "gain") ? enabled : [];
}

function effectNotes(chain: readonly FxNode[]) {
  const enabled = chain.filter((effect) => effect.enabled);
  if (enabled.every((effect) => effect.type === "gain")) return "";
  return enabled
    .map((effect) => {
      const definition = getAudioFxDef(effect.type);
      const params = definition?.params.map(
        (param) =>
          `${param.label} ${effect.params[param.key] ?? param.default}${param.kind === "number" && param.unit ? ` ${param.unit}` : ""}`,
      );
      return `${definition?.label ?? effect.type}${params?.length ? ` (${params.join(", ")})` : ""}`;
    })
    .join(", ");
}

function volumeProfile(context: Context, clip: Clip): VolumeProfile {
  const cached = context.volumeProfiles.get(clip);
  if (cached) return cached;
  const curve = gainCurve(context, clip);
  let profile: VolumeProfile;
  if (curve.constant) {
    const level0 = decibels(curve.gain);
    if (Number.isFinite(level0)) {
      profile = {
        kind: "flat",
        amount: Math.abs(level0) < 0.01 ? null : `${num(level0)}dB`,
      };
      context.volumeProfiles.set(clip, profile);
      return profile;
    }
  }
  const sample = curve.constant ? () => curve.gain : curve.sample;
  const levels = new Array<number>(clip.duration + 1);
  const first = decibels(sample(0));
  levels[0] = first;
  let varies = !(Math.abs(first - first) < 0.01);
  for (let frame = 1; frame <= clip.duration; frame++) {
    const level = decibels(sample(frame));
    levels[frame] = level;
    if (!varies && !(Math.abs(level - first) < 0.01)) varies = true;
  }
  if (!varies) {
    profile = {
      kind: "flat",
      amount: Math.abs(first) < 0.01 ? null : `${num(first)}dB`,
    };
  } else {
    // Keys where the level bends by more than a hundredth of a decibel.
    profile = {
      kind: "animated",
      initial: `${num(first)}dB`,
      keys: simplify(levels, (level) => [level], 0.01),
    };
  }
  context.volumeProfiles.set(clip, profile);
  return profile;
}

/** Clip volume, with keys where it changes, so Resolve plays the same level at every frame. */
function volumeAdjustment(context: Context, clip: Clip, origin: Rational) {
  const profile = volumeProfile(context, clip);
  if (profile.kind === "flat")
    return profile.amount
      ? [element("adjust-volume", { amount: profile.amount })]
      : [];
  return [
    element("adjust-volume", { amount: profile.initial }, [
      element("param", { name: "amount", value: profile.initial }, [
        element(
          "keyframeAnimation",
          {},
          profile.keys.map((key) =>
            element("keyframe", {
              time: keyTime(origin, key.frame, context.fps),
              value: `${num(key.value)}dB`,
            }),
          ),
        ),
      ]),
    ]),
  ];
}

/** Every clip that draws a native picture: video and still images Resolve opens. */
function isPicture(
  clip: Clip,
  media: ClipMedia | undefined,
): media is ClipMedia {
  if (!media) return false;
  if (clip.kind === "image") return media.kind === "still";
  return (
    clip.kind === "video" && media.kind === "file" && media.facts.video !== null
  );
}

export function isSound(
  clip: Clip,
  media: ClipMedia | undefined,
): media is FileMedia {
  return (
    isAudioKind(clip.kind) &&
    !clip.versionSilent &&
    media?.kind === "file" &&
    media.facts.audio !== null
  );
}

/**
 * A picture or sound on a speed ramp. The native Resolve speed command sets one constant rate per
 * clip, so the export renders these as they play in Cutroom.
 */
export const isSpeedRamped = (clip: Clip) =>
  clip.src !== null &&
  (clip.kind === "video" || (isAudioKind(clip.kind) && !clip.versionSilent)) &&
  parseRateLane(clip.automation) !== null;

/** Resolve a timeline as Cutroom shows it: an FCPXML document and its markers. */
export function planResolveTimeline(input: PlanInput): Plan {
  const { timeline, size } = input;
  const { fps } = timeline;
  const tracks = timeline.tracks.toSorted((a, b) => a.index - b.index);
  const tracksByIndex = new Map(tracks.map((track) => [track.index, track]));
  const audioGroupsById = new Map(
    (timeline.authoredAudioGroups ?? []).map((group) => [group.id, group]),
  );
  const kindOf = (index: number, clip: Clip) =>
    tracksByIndex.get(index)?.kind ??
    (isAudioKind(clip.kind) ? "audio" : "video");
  const videoTracks = [
    ...new Set([
      ...tracks
        .filter((track) => track.kind === "video")
        .map((track) => track.index),
      ...timeline.clips
        .filter((clip) => kindOf(clip.track, clip) === "video")
        .map((clip) => clip.track),
    ]),
  ].sort((a, b) => a - b);
  const videoTrackOrder = new Map(
    videoTracks.map((index, order) => [index, order]),
  );
  const audioTracks = [
    ...new Set([
      ...tracks
        .filter((track) => track.kind === "audio")
        .map((track) => track.index),
      ...timeline.clips
        .filter((clip) => kindOf(clip.track, clip) === "audio")
        .map((clip) => clip.track),
    ]),
  ].sort((a, b) => a - b);
  const trackNames = new Map([
    ...videoTracks.map((index, order) => [index, `V${order + 1}`] as const),
    ...audioTracks.map((index, order) => [index, `A${order + 1}`] as const),
  ]);
  const mix = trackMix(timeline);
  const mutedGroups = new Set(
    (timeline.authoredAudioGroups ?? []).flatMap(({ id, muted }) =>
      muted ? [id] : [],
    ),
  );
  const mainEffects = mainChain(timeline.main);
  const context: Context = {
    input,
    fps,
    notes: [],
    assets: [],
    mediaPaths: new Set(),
    formats: [],
    assetIds: new Map(),
    formatIds: new Map(),
    audioLanes: new Map(),
    zooms: new Map(),
    hidden: mix.hidden,
    muted: mix.muted,
    silent: (clip) =>
      mixSilences(mix, clip) ||
      (clip.authoredAudioGroupId !== undefined &&
        mutedGroups.has(clip.authoredAudioGroupId)),
    trackNames,
    tracksByIndex,
    audioGroupsById,
    mainGainEffects: gainEffects(mainEffects),
    volumeProfiles: new Map(),
  };
  const media = (clip: Clip) => input.media.get(clip.id);
  const pictures = timeline.clips.filter((clip) =>
    isPicture(clip, media(clip)),
  );
  const pictureSet = new Set(pictures);
  const timelineMarkers: Marker[] = [];
  const markedFrames = new Set<number>();
  for (const marker of timeline.markers) {
    if (markedFrames.has(marker.frame)) {
      context.notes.push(
        `Resolve allows one marker per frame. Move the marker "${oneLine(marker.name) || "Marker"}" at ${formatTimecode(marker.frame, fps)} to a free frame in Cutroom and export again.`,
      );
      continue;
    }
    markedFrames.add(marker.frame);
    timelineMarkers.push(marker);
  }
  const sounds = timeline.clips.filter((clip) => isSound(clip, media(clip)));
  const soundSet = new Set(sounds);
  const embedded = pictures.filter((clip) => {
    if (clip.kind !== "video" || !clip.hasAudio) return false;
    const file = media(clip);
    return file?.kind === "file" && soundOf(file).facts.audio !== null;
  });
  const embeddedSet = new Set(embedded);
  const hasTransition = (clip: Clip) =>
    clip.transitionIn !== null || clip.transitionOut !== null;
  /** A scene's sound comes from its layer with its fades already in it. */
  const inLayer = (clip: Clip) =>
    clip.kind === "video" && clip.hasAudio && !!input.baked?.has(clip.id);
  /** That sound plays past the cut, as far as its fade runs. */
  const played = (clip: Clip): Clip => {
    if (!inLayer(clip) || !hasTransition(clip)) return clip;
    const { start, end } = elementBounds(clip);
    return {
      ...clip,
      start,
      duration: end - start,
      mediaStart:
        (clip.mediaStart ?? 0) - ((clip.start - start) * fps.den) / fps.num,
      transitionIn: null,
      transitionOut: null,
    };
  };
  const audible = [...sounds, ...embedded];
  const audibleSet = new Set(audible);

  // Resolve sorts audio lanes from the lowest up, so A1 is the deepest lane.
  const soundTracks = [
    ...new Set(
      [...audioTracks, ...sounds.map((clip) => clip.track)].map(
        (index) => `audio ${index}`,
      ),
    ),
    ...[...new Set(embedded.map((clip) => clip.track))]
      .sort((a, b) => a - b)
      .flatMap((index) => {
        const clips = embedded.filter((clip) => clip.track === index);
        // A scene's fade can overlap the sound of the clip beside it.
        return [
          ...(clips.some((clip) => !inLayer(clip)) ? [`video ${index}`] : []),
          ...(clips.some(inLayer) ? [`layer ${index}`] : []),
        ];
      }),
  ];
  soundTracks.forEach((key, order) =>
    context.audioLanes.set(key, -(soundTracks.length - order)),
  );
  const laneOfSound = (clip: Clip) =>
    context.audioLanes.get(
      `${isAudioKind(clip.kind) ? "audio" : inLayer(clip) ? "layer" : "video"} ${clip.track}`,
    )!;
  const fileUrls = new Map<string, string>();
  const urlOf = (path: string) => {
    let url = fileUrls.get(path);
    if (url === undefined) {
      url = fileUrl(path);
      fileUrls.set(path, url);
    }
    return url;
  };
  const target = (
    clip: Clip,
    kind: ClipTarget["kind"],
    track: number,
    source: ClipMedia,
  ): ClipTarget => ({
    kind,
    track,
    start: clip.start,
    end: clip.start + clip.duration,
    label: oneLine(label(clip)),
    source: urlOf(mediaPath(source)),
  });
  const pictureTarget = (clip: Clip) =>
    target(
      clip,
      "video",
      (videoTrackOrder.get(clip.track) ?? -1) + 1,
      media(clip)!,
    );
  const soundTarget = (clip: Clip) =>
    target(
      played(clip),
      "audio",
      soundTracks.length + laneOfSound(clip) + 1,
      soundOf(media(clip) as FileMedia),
    );
  const pictureTracks = new Set(pictures.map((clip) => clip.track));
  const soundClipTracks = new Set(sounds.map((clip) => clip.track));
  const targetTracks: TrackTarget[] = [];
  const trackTarget = (
    kind: TrackTarget["kind"],
    index: number,
    track: number,
    empty: boolean,
  ) => {
    const source = tracksByIndex.get(track);
    if (empty || source?.name || source?.locked || source?.syncLock === false)
      targetTracks.push({
        kind,
        index,
        empty,
        name: source?.name ?? null,
        locked: source?.locked ?? false,
        syncLock: source?.syncLock ?? true,
      });
  };
  for (const [order, track] of videoTracks.entries()) {
    // Resolve creates V1 for the primary storyline even when it contains only gaps.
    trackTarget(
      "video",
      order + 1,
      track,
      order > 0 && !pictureTracks.has(track),
    );
  }
  for (const [order, track] of audioTracks.entries()) {
    // With no sound at all, Resolve starts with an empty A1.
    const defaultTrack = order === 0 && !sounds.length && !embedded.length;
    trackTarget(
      "audio",
      order + 1,
      track,
      !defaultTrack && !soundClipTracks.has(track),
    );
  }

  let zoomCandidates:
    { clip: Clip; order: number; start: number; end: number }[] | undefined;
  const addZoom = (targetId: string, zoom: Zoom) => {
    let list = context.zooms.get(targetId);
    if (!list) {
      list = [];
      context.zooms.set(targetId, list);
    }
    list.push(zoom);
  };
  for (const source of timeline.clips) {
    if (source.region?.effect !== "zoom" || source.region.box.width >= 1)
      continue;
    if (!source.enabled || context.hidden.has(source.track)) continue;
    if (!source.adjustment) {
      addZoom(source.id, zoomSegment(source, source.region, 0));
      continue;
    }
    const range = { start: source.start, end: source.start + source.duration };
    zoomCandidates ??= timeline.clips.flatMap((clip) => {
      if (isAudioKind(clip.kind) || input.baked?.has(clip.id)) return [];
      const reach = zoomReach(clip);
      return [
        {
          clip,
          order: videoTrackOrder.get(clip.track) ?? -1,
          start: reach.start,
          end: reach.end,
        },
      ];
    });
    const sourceOrder = videoTrackOrder.get(source.track) ?? -1;
    for (const candidate of zoomCandidates) {
      if (
        candidate.clip.track !== source.track &&
        candidate.order < sourceOrder &&
        candidate.start < range.end &&
        range.start < candidate.end
      ) {
        addZoom(candidate.clip.id, {
          start: range.start - candidate.clip.start,
          end: range.end - candidate.clip.start,
          region: source.region,
        });
      }
    }
  }

  for (const zooms of context.zooms.values())
    zooms.sort((a, b) => a.start - b.start);

  const notCarried = timeline.clips.filter(
    (clip) =>
      !pictureSet.has(clip) &&
      !soundSet.has(clip) &&
      // A sound clip of a file without sound plays silence in Cutroom too.
      !(isAudioKind(clip.kind) && media(clip)) &&
      !(clip.adjustment && clip.region?.effect === "zoom"),
  );
  for (const clip of notCarried)
    context.notes.push(
      clip.adjustment
        ? `The ${clip.region?.effect ?? "adjustment"} layer ${where(context, clip)} is not carried.`
        : `${where(context, clip)} is not carried: Resolve can't open it as media.`,
    );
  const activeAudioGroups = new Set<string>();
  for (const clip of [...embedded, ...sounds]) {
    if (clip.authoredAudioGroupId !== undefined)
      activeAudioGroups.add(clip.authoredAudioGroupId);
    const effects = effectNotes(clip.fx);
    if (effects)
      context.notes.push(
        `Rebuild these effects for ${where(context, clip)} in Fairlight, in this order. ${effects}.`,
      );
  }
  for (const track of tracks) {
    const effects = effectNotes(track.fx);
    if (effects)
      context.notes.push(
        `Rebuild these track effects for ${trackNames.get(track.index)} in Fairlight, in this order. ${effects}.`,
      );
  }
  const masterEffects = effectNotes(mainEffects);
  if (masterEffects)
    context.notes.push(
      `Rebuild these effects on the main Fairlight bus, in this order. ${masterEffects}.`,
    );
  for (const group of timeline.authoredAudioGroups ?? []) {
    if (!activeAudioGroups.has(group.id)) continue;
    const name = `"${oneLine(group.label ?? group.id)}" bus`;
    if (group.muted) {
      context.notes.push(
        `The ${name} is muted in Cutroom, so its clips are disabled.`,
      );
      continue;
    }
    const effects = effectNotes(group.fx);
    if (effects)
      context.notes.push(
        `Rebuild these effects on the ${name} in Fairlight, in this order, and route its clips through it. ${effects}.`,
      );
    if (group.volume !== 1 || gainEffects(group.fx).length)
      context.notes.push(
        `The ${name} gain is in its member clips’ volume. Route those clips through a Fairlight bus at 0 dB to adjust them together.`,
      );
    if (group.automated)
      context.notes.push(
        `The ${name} automation is not carried. Its clips play at the bus's static gain; draw the automation on a Fairlight bus.`,
      );
  }
  const tracksWithClips = new Set<number>();
  const tracksWithSilentClips = new Set<number>();
  for (const clip of timeline.clips) {
    tracksWithClips.add(clip.track);
    if (context.muted.has(clip.track) && context.silent(clip))
      tracksWithSilentClips.add(clip.track);
  }
  for (const index of videoTracks)
    if (context.hidden.has(index) && tracksWithClips.has(index))
      context.notes.push(
        `${trackNames.get(index)} is hidden in Cutroom, so its clips are disabled.`,
      );
  for (const index of audioTracks)
    if (context.muted.has(index) && tracksWithSilentClips.has(index))
      context.notes.push(
        `${trackNames.get(index)} is muted in Cutroom, so its clips are disabled.`,
      );

  // Retimed picture and sound get their own edits so the importer can set their speed.
  const retimed = (clip: Clip) => clip.playbackRate !== 1;
  // Resolve drops keyframes written inside a <video>, the one element whose sound it links, so an
  // animated picture is an <asset-clip> and its sound a clip of its own.
  const animated = (clip: Clip) =>
    Object.keys(clip.keyframes ?? {}).length > 0 ||
    (context.zooms.get(clip.id)?.length ?? 0) > 0;
  const varies = (clip: Clip) =>
    volumeProfile(context, clip).kind === "animated";
  const separatedCache = new Map<Clip, boolean>();
  const separate = (clip: Clip) => {
    const cached = separatedCache.get(clip);
    if (cached !== undefined) return cached;
    const result =
      retimed(clip) ||
      animated(clip) ||
      (embeddedSet.has(clip) && (hasTransition(clip) || varies(clip)));
    separatedCache.set(clip, result);
    return result;
  };
  const picturesByLink = new Map<string, Clip[]>();
  for (const clip of pictures) {
    if (!clip.link) continue;
    let list = picturesByLink.get(clip.link);
    if (!list) {
      list = [];
      picturesByLink.set(clip.link, list);
    }
    list.push(clip);
  }
  const linkablePictureByLink = new Map<string, Clip | null>();
  const linkablePicture = (link: string) => {
    const cached = linkablePictureByLink.get(link);
    if (cached !== undefined) return cached;
    const found =
      picturesByLink.get(link)?.find((clip) => !separate(clip)) ?? null;
    linkablePictureByLink.set(link, found);
    return found;
  };
  const linkedTo = new Map<Clip, Clip[]>();
  const linked = new Set<Clip>();
  for (const sound of sounds) {
    if (!sound.link || retimed(sound) || hasTransition(sound) || varies(sound))
      continue;
    const picture = linkablePicture(sound.link);
    if (!picture) continue;
    let group = linkedTo.get(picture);
    if (!group) {
      group = [];
      linkedTo.set(picture, group);
    }
    group.push(sound);
    linked.add(sound);
  }

  const FCPXML_AUDIO_ROLES: Record<AudioTrackRole, string> = {
    dialogue: "dialogue",
    voiceover: "dialogue.voiceover",
    music: "music",
    effects: "effects",
  };
  const audioRoleOf = (clip: Clip) => {
    const track = tracksByIndex.get(clip.track);
    const role = track?.kind === "audio" ? track.role : undefined;
    return role ? FCPXML_AUDIO_ROLES[role] : "dialogue";
  };

  /** A sound clip as a child of its picture. Resolve places these at sequence time. */
  const soundChild = (clip: Clip, file: FileMedia) => {
    const mediaOf = soundOf(file);
    const start = sourceStart(clip, mediaOf, fps);
    const audible = clip.enabled && !context.silent(clip);
    return element(
      "audio",
      {
        ref: assetFor(context, mediaOf, "all"),
        lane: laneOfSound(clip),
        offset: framesAt(clip.start, fps),
        start,
        duration: framesAt(clip.duration, fps),
        enabled: audible ? undefined : 0,
        role: audioRoleOf(clip),
      },
      volumeAdjustment(context, clip, start),
    );
  };

  /** A picture clip with its linked and embedded sound. */
  const pictureElement = (
    clip: Clip,
    attach: { lane?: number; offset: Rational },
    start = sourceStart(clip, media(clip)!, fps),
  ) => {
    const own = media(clip)!;
    const visible = clip.enabled && !context.hidden.has(clip.track);
    const children = pictureAdjustments(
      context,
      clip,
      keyOrigin(clip, own, start),
    );
    if (separate(clip))
      return element(
        "asset-clip",
        {
          ref: assetFor(context, own, "picture"),
          lane: attach.lane,
          name: label(clip),
          offset: attach.offset,
          start,
          duration: framesAt(clip.duration, fps),
          enabled: visible ? undefined : 0,
        },
        children,
      );
    if (embeddedSet.has(clip) && own.kind === "file")
      children.push(soundChild(clip, own));
    for (const sound of linkedTo.get(clip) ?? [])
      children.push(soundChild(sound, media(sound) as FileMedia));
    return element(
      "video",
      {
        ref: assetFor(context, own, "all"),
        lane: attach.lane,
        name: label(clip),
        offset: attach.offset,
        start,
        duration: framesAt(clip.duration, fps),
        enabled: visible ? undefined : 0,
      },
      children,
    );
  };

  const effects: Element[] = [];
  const effectFor = (effect: { name: string; uid: string }) => {
    const found = effects.find((entry) => entry.attributes.uid === effect.uid);
    if (found) return String(found.attributes.id);
    const id = `e${effects.length + 1}`;
    effects.push(element("effect", { id, name: effect.name, uid: effect.uid }));
    return id;
  };

  // The primary storyline is V1, with gaps where it is empty, so transitions on it carry.
  const v1 = videoTracks[0];
  const spineClips = pictures
    .filter((clip) => clip.track === v1)
    .sort((a, b) => a.start - b.start);
  let end = timeline.duration;
  for (const clip of timeline.clips)
    end = Math.max(end, clip.start + clip.duration);
  interface Slot {
    start: number;
    end: number;
    node: Element;
    /** The time the slot's children count from. */
    origin: Rational;
  }
  const slots: Slot[] = [];
  let slotsPartitioned = true;
  const pushSlot = (slot: Slot) => {
    const prev = slots.at(-1);
    if (slot.start > slot.end || (prev && slot.start < prev.end))
      slotsPartitioned = false;
    slots.push(slot);
  };
  const spine: Element[] = [];
  const gap = (from: number, to: number) => {
    const node = element("gap", {
      name: "Gap",
      offset: framesAt(from, fps),
      start: rational(0),
      duration: framesAt(to - from, fps),
    });
    pushSlot({
      start: from,
      end: to,
      node,
      origin: framesAt(-from, fps),
    });
    spine.push(node);
  };
  let cursor = 0;
  spineClips.forEach((clip, index) => {
    if (clip.start > cursor) gap(cursor, clip.start);
    const start = sourceStart(clip, media(clip)!, fps);
    const node = pictureElement(
      clip,
      { offset: framesAt(clip.start, fps) },
      start,
    );
    pushSlot({
      start: clip.start,
      end: clip.start + clip.duration,
      node,
      origin: add(start, framesAt(-clip.start, fps)),
    });
    spine.push(node);
    cursor = clip.start + clip.duration;
    const next = spineClips[index + 1];
    const transition = clip.transitionOut;
    if (
      transition &&
      next &&
      next.start === cursor &&
      sameTransition(transition, next.transitionIn) &&
      !retimed(clip) &&
      !retimed(next)
    ) {
      const effect = TRANSITIONS[transition.kind];
      spine.push(
        element(
          "transition",
          {
            name: effect.name,
            offset: framesAt(cursor - framesBefore(transition), fps),
            duration: framesAt(transition.duration, fps),
          },
          [
            element("filter-video", {
              ref: effectFor(effect),
              name: effect.name,
            }),
          ],
        ),
      );
    }
  });
  if (end > cursor) gap(cursor, end);

  let pictureByTrackStart: Map<number, Map<number, Clip>> | undefined;
  const transitions = pictures.flatMap((clip): TransitionTarget[] => {
    const transition = clip.transitionOut;
    if (!transition) return [];
    if (!pictureByTrackStart) {
      pictureByTrackStart = new Map();
      for (const other of pictures) {
        let byStart = pictureByTrackStart.get(other.track);
        if (!byStart) {
          byStart = new Map();
          pictureByTrackStart.set(other.track, byStart);
        }
        if (!byStart.has(other.start)) byStart.set(other.start, other);
      }
    }
    const cut = clip.start + clip.duration;
    const next = pictureByTrackStart.get(clip.track)?.get(cut);
    if (!next || !sameTransition(transition, next.transitionIn)) {
      context.notes.push(
        `The transition after ${where(context, clip)} needs both source clips. Restore the missing media in Cutroom and export again.`,
      );
      return [];
    }
    if (clip.track === v1 && !retimed(clip) && !retimed(next)) return [];
    return [{ ...pictureTarget(clip), transition }];
  });
  const audioClips = timeline.clips.filter(
    (clip) =>
      clip.hasAudio &&
      (clip.kind === "video" || isAudioKind(clip.kind)) &&
      !inLayer(clip),
  );
  let audioByTrackStart: Map<number, Map<number, Clip[]>> | undefined;
  const incoming = new Set<Clip>();
  for (const clip of audioClips) {
    const transition = clip.transitionOut;
    if (!transition) continue;
    if (!audioByTrackStart) {
      audioByTrackStart = new Map();
      for (const other of audioClips) {
        if (!other.transitionIn) continue;
        let byStart = audioByTrackStart.get(other.track);
        if (!byStart) {
          byStart = new Map();
          audioByTrackStart.set(other.track, byStart);
        }
        let list = byStart.get(other.start);
        if (!list) {
          list = [];
          byStart.set(other.start, list);
        }
        list.push(other);
      }
    }
    const cut = clip.start + clip.duration;
    const next = audioByTrackStart
      .get(clip.track)
      ?.get(cut)
      ?.find((other) => sameTransition(transition, other.transitionIn));
    if (next) incoming.add(next);
    const clipAudible = audibleSet.has(clip);
    const whereSound = clipAudible
      ? `A${soundTarget(clip).track} at ${formatTimecode(cut, fps)}`
      : `${where(context, clip)} ending at ${formatTimecode(cut, fps)}`;
    const linear = clip.automation !== null;
    if (
      next &&
      clipAudible &&
      audibleSet.has(next) &&
      clip.enabled &&
      next.enabled &&
      !context.silent(clip) &&
      linear === (next.automation !== null)
    ) {
      transitions.push({ ...soundTarget(clip), transition, linear });
    } else {
      context.notes.push(
        `Rebuild the ${transition.duration}-frame audio fade at ${whereSound} in Fairlight. Extend the audio into the transition and fade the existing sides. Use a straight fade on a side with clip automation and an equal-power fade on the other sides.`,
      );
    }
  }
  for (const clip of audioClips) {
    if (clip.transitionIn && !incoming.has(clip))
      context.notes.push(
        `Rebuild the ${clip.transitionIn.duration}-frame audio fade before ${where(context, clip)} in Fairlight. Extend the incoming audio into the transition and fade it in.`,
      );
  }
  const equalPowerCuts = transitions
    .filter(({ kind, linear }) => kind === "audio" && !linear)
    .map(({ track, end }) => `A${track} at ${formatTimecode(end, fps)}`);
  if (equalPowerCuts.length)
    context.notes.push(
      `Resolve uses its own equal-power fade curve on ${equalPowerCuts.join(", ")}. For Cutroom’s curve, overlap the clips on separate Fairlight tracks and use clip volume keyframes to match the original fade.`,
    );

  const slotFor = (at: number) => {
    if (!slotsPartitioned)
      return (
        slots.find((entry) => entry.start <= at && at < entry.end) ??
        slots.findLast((entry) => entry.start <= at) ??
        slots[0]!
      );
    let low = 0;
    let high = slots.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (slots[mid]!.start <= at) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found >= 0 ? slots[found]! : slots[0]!;
  };

  /** Connected clips hang off the spine slot under their first frame. */
  const attach = (clip: Clip, node: (offset: Rational) => Element) => {
    const slot = slotFor(clip.start);
    slot.node.children.push(node(add(slot.origin, framesAt(clip.start, fps))));
  };

  for (const clip of pictures) {
    if (clip.track === v1) continue;
    attach(clip, (offset) =>
      pictureElement(clip, { lane: pictureTarget(clip).track - 1, offset }),
    );
  }
  const separatedEmbedded = embedded.filter(separate);
  const loose = [
    ...sounds.filter((clip) => !linked.has(clip)),
    ...separatedEmbedded,
  ];
  for (const clip of loose.map(played)) {
    const own = soundOf(media(clip) as FileMedia);
    const start = sourceStart(clip, own, fps);
    const audible = clip.enabled && !context.silent(clip);
    attach(clip, (offset) =>
      element(
        "asset-clip",
        {
          ref: assetFor(context, own, "sound"),
          lane: laneOfSound(clip),
          name: label(clip),
          offset,
          start,
          duration: framesAt(clip.duration, fps),
          enabled: audible ? undefined : 0,
          audioRole: audioRoleOf(clip),
        },
        volumeAdjustment(context, clip, keyOrigin(clip, own, start)),
      ),
    );
  }
  const retimes = [
    ...pictures
      .filter(retimed)
      .map((clip) => [clip, pictureTarget(clip)] as const),
    ...loose.filter(retimed).map((clip) => [clip, soundTarget(clip)] as const),
  ].map(([clip, placement]) => ({
    ...placement,
    percent: Number(num(clip.playbackRate * 100)),
  }));
  const separateLinks = new Set(
    loose.flatMap((clip) => (clip.link ? [clip.link] : [])),
  );
  const linkAudioByLink = new Map<string, Clip[]>();
  const addLinkAudio = (clip: Clip) => {
    if (!clip.link) return;
    let list = linkAudioByLink.get(clip.link);
    if (!list) {
      list = [];
      linkAudioByLink.set(clip.link, list);
    }
    list.push(clip);
  };
  for (const clip of sounds) addLinkAudio(clip);
  for (const clip of separatedEmbedded) addLinkAudio(clip);
  const links: ClipTarget[][] = [];
  for (const link of separateLinks) {
    const video = picturesByLink.get(link);
    if (!video?.length) continue;
    const audio = linkAudioByLink.get(link) ?? [];
    links.push([...video.map(pictureTarget), ...audio.map(soundTarget)]);
  }
  for (const clip of separatedEmbedded) {
    if (!clip.link) links.push([pictureTarget(clip), soundTarget(clip)]);
  }
  let mediaEnd = 0;
  for (const clip of pictures)
    mediaEnd = Math.max(mediaEnd, clip.start + clip.duration);
  for (const clip of sounds)
    mediaEnd = Math.max(mediaEnd, clip.start + clip.duration);
  if (mediaEnd < end)
    context.notes.push(
      `Resolve may trim the empty tail after ${formatTimecode(mediaEnd, fps)}. Extend a black generator to ${formatTimecode(end, fps)} to restore that time.`,
    );
  const graded = pictures.filter(({ id }) => !input.baked?.has(id));
  // A clip that shows is drawn into a layer with its vignette, so only hidden ones reach here.
  if (graded.some(({ grade }) => grade?.details?.vignette))
    context.notes.push(
      "The vignette on clips that are turned off, or on a hidden track, is not carried. Add it in Resolve if you turn them on.",
    );

  const sequenceFormat = element("format", {
    id: "r1",
    frameDuration: rational(fps.den, fps.num),
    width: size.width,
    height: size.height,
  });
  const root = element("fcpxml", { version: "1.11" }, [
    element("resources", {}, [
      sequenceFormat,
      ...context.formats,
      ...context.assets,
      ...effects,
    ]),
    element("library", {}, [
      element("event", { name: input.name }, [
        element("project", { name: input.name }, [
          element(
            "sequence",
            {
              format: "r1",
              duration: framesAt(end, fps),
              tcStart: rational(0),
              tcFormat: "NDF",
              audioLayout: "stereo",
              audioRate: "48k",
            },
            [element("spine", {}, spine)],
          ),
        ]),
      ]),
    ]),
  ]);
  return {
    fcpxml: fcpxmlDocument(root),
    markers: markerList(input.name, timelineMarkers, fps),
    timelineMarkers,
    mediaPaths: [...context.mediaPaths],
    placements: [
      ...pictures.map(pictureTarget),
      ...audible.map((clip) => ({
        ...soundTarget(clip),
        audioChannels: soundOf(media(clip) as FileMedia).facts.audio?.channels,
      })),
    ],
    transitions,
    retimes,
    fades: [
      ...pictures.flatMap((clip) =>
        clip.pictureFadeIn || clip.pictureFadeOut
          ? [
              {
                ...pictureTarget(clip),
                fadeIn: clip.pictureFadeIn ?? 0,
                fadeOut: clip.pictureFadeOut ?? 0,
              },
            ]
          : [],
      ),
      ...audible.flatMap((clip) =>
        clip.fadeIn || clip.fadeOut
          ? [
              {
                ...soundTarget(clip),
                ...clampFadesToDuration(clip, clip.duration),
              },
            ]
          : [],
      ),
    ],
    links,
    tracks: targetTracks,
    notes: context.notes,
    grades: graded.flatMap((clip) => {
      const grade = clip.grade && colourOnly(clip.grade);
      return grade ? [{ ...pictureTarget(clip), grade }] : [];
    }),
  };
}

/**
 * Markers as the EDL Resolve reads from the timeline's Media Pool context menu. FCPXML
 * markers do not survive Resolve's import, so they travel beside the timeline.
 */
export function markerList(name: string, markers: readonly Marker[], fps: Fps) {
  if (!markers.length) return null;
  const line = (text: string) => oneLine(text.replaceAll("|", " "));
  const events = markers
    .toSorted((a, b) => a.frame - b.frame)
    .map((marker, index) => {
      const at = formatTimecode(marker.frame, fps);
      const out = formatTimecode(marker.frame + 1, fps);
      const number = String(index + 1).padStart(3, "0");
      return [
        `${number}  001      V     C        ${at} ${out} ${at} ${out}  `,
        ` |C:ResolveColor${resolveMarkerColor[marker.color]} |M:${line(marker.name) || " "} |D:${Math.max(1, marker.duration)}`,
        "",
      ].join("\n");
    });
  return `TITLE: ${line(name)}\nFCM: NON-DROP FRAME\n\n${events.join("\n")}`;
}
