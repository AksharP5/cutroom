import { mediaSettings, peakLevels } from "../../shared/media";
import { wrapSource } from "../../shared/timeline/piece";
import { clipEnd } from "../../shared/timeline/apply";
import type {
  AgentMark,
  Marker,
  Clip,
  Fps,
  Timeline,
  Track,
} from "../../shared/timeline/schema";
import { durationLabel } from "../home";
import {
  audioTrackRoleLabels,
  newTrack,
  nextTrackIndex,
  shownTracks,
} from "../../shared/timeline/tracks";
import { nominal } from "../../shared/timeline/timecode";

const FLOOR = 10 ** (-48 / 20);

/**
 * Peak height as a fraction of the body. A square root lifts speech well clear of the floor while
 * loud music keeps visible dynamics, which a straight dB scale flattens into a solid band. Below
 * -48 dB is drawn as silence, and 10% headroom keeps full-scale peaks off the body edges.
 */
export function waveformPeak(amplitude: number) {
  const level = Math.min(1, Math.abs(amplitude));
  if (level < FLOOR) return 0;
  return Math.sign(amplitude) * Math.sqrt(level) * 0.9;
}

/** A CSS time in milliseconds. Built CSS is minified, which writes `220ms` as `.22s`. */
export const cssMilliseconds = (time: string) =>
  parseFloat(time) * (time.trim().endsWith("ms") ? 1 : 1000);

const CSS_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;
const CSS_PERCENT = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)%$/i;

/**
 * A CSS `cubic-bezier()` or `linear()` easing as a function from time to progress, both 0 to 1,
 * so the canvas and JS-driven clip slides move in step with the same easing token. Anything else
 * is linear.
 */
export function cssEasing(easing: string): (time: number) => number {
  const trimmed = easing.trim();
  const linear = /^linear\(([^)]*)\)$/i.exec(trimmed)?.[1];
  if (linear !== undefined) {
    const entries = linear.split(",");
    const stops: { output: number; input: number | null }[] = [];
    let valid = entries.length >= 2;
    for (const raw of entries) {
      if (!valid) break;
      const parts = raw.trim().split(/\s+/).filter(Boolean);
      if (parts.length < 1 || parts.length > 3) {
        valid = false;
        break;
      }
      let outputToken: string;
      let percentTokens: string[];
      if (CSS_NUMBER.test(parts[0]!)) {
        outputToken = parts[0]!;
        percentTokens = parts.slice(1);
      } else if (parts.length >= 2 && CSS_NUMBER.test(parts.at(-1)!)) {
        outputToken = parts.at(-1)!;
        percentTokens = parts.slice(0, -1);
      } else {
        valid = false;
        break;
      }
      const output = Number(outputToken);
      if (!Number.isFinite(output)) {
        valid = false;
        break;
      }
      if (!percentTokens.length) {
        stops.push({ output, input: null });
        continue;
      }
      for (const token of percentTokens) {
        const match = CSS_PERCENT.exec(token);
        if (!match) {
          valid = false;
          break;
        }
        stops.push({ output, input: Number(match[1]) / 100 });
      }
      if (!valid) break;
    }
    if (valid && stops.length >= 2) {
      if (stops[0]!.input === null) stops[0]!.input = 0;
      const last = stops.at(-1)!;
      if (last.input === null) last.input = 1;
      let max = -Infinity;
      for (const stop of stops) {
        if (stop.input === null) continue;
        if (stop.input < max) stop.input = max;
        else max = stop.input;
      }
      for (let i = 0; i < stops.length; i++) {
        if (stops[i]!.input !== null) continue;
        let end = i + 1;
        while (end < stops.length && stops[end]!.input === null) end++;
        const from = stops[i - 1]!.input!;
        const to = stops[end]!.input!;
        const span = end - (i - 1);
        for (let k = i; k < end; k++)
          stops[k]!.input = from + ((to - from) * (k - (i - 1))) / span;
        i = end;
      }
      const resolved = stops as { output: number; input: number }[];
      const extrapolate = (
        a: { output: number; input: number },
        b: { output: number; input: number },
        fallback: number,
        time: number,
      ) =>
        b.input === a.input
          ? fallback
          : a.output +
            ((time - a.input) / (b.input - a.input)) * (b.output - a.output);
      return (time) => {
        const first = resolved[0]!;
        if (time < first.input)
          return extrapolate(first, resolved[1]!, first.output, time);
        const tail = resolved.at(-1)!;
        if (time > tail.input)
          return extrapolate(resolved.at(-2)!, tail, tail.output, time);
        if (time === tail.input) return tail.output;
        let low = 0;
        let high = resolved.length - 1;
        while (low + 1 < high) {
          const mid = (low + high) >> 1;
          if (resolved[mid]!.input <= time) low = mid;
          else high = mid;
        }
        const a = resolved[low]!;
        const b = resolved[low + 1]!;
        if (b.input === a.input) return b.output;
        return (
          a.output +
          ((time - a.input) / (b.input - a.input)) * (b.output - a.output)
        );
      };
    }
    return (time) => time;
  }
  const points = /^cubic-bezier\(([^)]*)\)$/
    .exec(trimmed)?.[1]
    ?.split(",")
    .map(Number);
  if (points?.length !== 4 || points.some((value) => !Number.isFinite(value)))
    return (time) => time;
  const [x1, y1, x2, y2] = points as [number, number, number, number];
  const curve = (a: number, b: number, t: number) =>
    3 * a * t * (1 - t) ** 2 + 3 * b * t ** 2 * (1 - t) + t ** 3;
  return (time) => {
    if (time <= 0) return 0;
    if (time >= 1) return 1;
    // x rises with t on any CSS curve, so halving finds the t at this time.
    let low = 0;
    let high = 1;
    for (let step = 0; step < 24; step++) {
      const mid = (low + high) / 2;
      if (curve(x1, x2, mid) < time) low = mid;
      else high = mid;
    }
    return curve(y1, y2, (low + high) / 2);
  };
}

export { clipName } from "../../shared/timeline/labels";

/**
 * The frames .tl-time is wide. A large basis avoids subpixel rounding at Fit; at 32 px a frame it
 * stays below Chromium's 2^25 px layout limit. It is a coordinate scale, not a limit on length.
 */
export const SPAN = 1_000_000;

/**
 * The left and width that place a box drawn for a clip, `start` and `duration` in frames, in
 * percent of .tl-time. `gap` px are left free at its end. A ripple moves hundreds of these boxes
 * at once: a changed `left` only moves a box, where a changed custom property restyles it from
 * scratch and lays out its contents again.
 */
export const spanBox = (start: number, duration: number, gap = 0) => ({
  left: `${(start / SPAN) * 100}%`,
  width: gap
    ? `calc(${(duration / SPAN) * 100}% - ${gap}px)`
    : `${(duration / SPAN) * 100}%`,
});

/** The closest zoom: one frame is this many pixels wide. */
export const MAX_PPF = 32;
/** Ruler labels never sit closer than this many pixels. */
export const LABEL_SPACING = 96;
/** A clip shows its duration once it is this wide. */
export const LENGTH_MIN_WIDTH = 200;
/**
 * A clip whose footage is being prepared says how far from this width, below its duration's, so
 * a cut's shorter clips show it.
 */
export const PREPARING_MIN_WIDTH = 140;
/** A clip shows its own name once it is this wide. Narrower, it is picture and sound alone. */
export const NAME_MIN_WIDTH = 48;
/** A run or standalone clip shows a name from this width. */
export const CLIP_LABEL_MIN_WIDTH = 60;
/** The minimum width of a clip box in CSS pixels. */
const CLIP_MIN_WIDTH = 1;
/** Each edge and the body between them need at least one pixel to grab. */
export const CLIP_EDGE_MIN_WIDTH = 3;
/** Below this width the cut is a notch in the rail, with the body drawn to the cut. */
export const CLIP_GAP_MIN_WIDTH = 16;
/** Ground between two clips at a cut. */
export const CLIP_GAP = 2;
/** Ground kept under the last track, where a dropped file makes a new audio track. */
const DROP_ROOM = 16;
/** From this height a picture sits under its clip's name instead of behind it. */
export const NAME_STRIP_MIN_HEIGHT = 52;
export const CAPTION_NAME_MIN_HEIGHT = 34;
/** A same-source run averaging below this width draws as one body. */
export const RUN_MAX_WIDTH = 6;
/** Room kept after the last frame when the whole timeline is fitted. */
const FIT_TAIL = 32;

/** Frames the timeline spans: its duration, or the end of a clip that runs past it. */
export const timelineFrames = (timeline: Timeline) =>
  timeline.clips.reduce(
    (end, clip) => Math.max(end, clipEnd(clip)),
    timeline.duration,
  );

/** The widest zoom: every frame visible. An empty timeline shows ten seconds. */
export const fitPpf = (frames: number, width: number, fps: Fps) =>
  Math.min(
    MAX_PPF,
    Math.max(1, width - FIT_TAIL) / (frames || nominal(fps) * 10),
  );

export const clampPpf = (ppf: number, fit: number) =>
  Math.min(MAX_PPF, Math.max(fit, ppf));

/** Zoom slider position, 0 at fit and 1 at the closest zoom, logarithmic between. */
export const zoomToSlider = (ppf: number, fit: number) =>
  fit >= MAX_PPF
    ? 1
    : Math.max(0, Math.min(1, Math.log(ppf / fit) / Math.log(MAX_PPF / fit)));
export const sliderToZoom = (position: number, fit: number) =>
  fit * (MAX_PPF / fit) ** Math.min(1, Math.max(0, position));

/** The frame under a pixel offset from the left edge of the visible lanes. */
export const frameAt = (x: number, scroll: number, ppf: number) =>
  Math.max(0, Math.round((x + scroll) / ppf));

/**
 * Drag speed in pixels per second. One view per second at the edge and up to four beyond it.
 * Only scroll toward an edge the pointer has moved toward since the press.
 */
export function dragScrollSpeed(
  at: number,
  from: number,
  size: number,
  edge = 32,
) {
  const out =
    at < from
      ? Math.min(0, at - edge)
      : at > from
        ? Math.max(0, at - (size - edge))
        : 0;
  return size * Math.max(-4, Math.min(4, out / edge));
}

/** The scroll offset that keeps `frame` (fractional) under pixel `x` at a zoom. */
export const scrollForAnchor = (frame: number, x: number, ppf: number) =>
  Math.max(0, frame * ppf - x);

/**
 * The scroll offset the next zoom step starts from. A scroller keeps whole pixels, and at a wide
 * zoom one pixel is many frames, so reading its offset back would move the anchor a little on
 * every step. The exact offset last asked for is kept while the scroller still sits on it; once
 * the scroller is somewhere else (the person scrolled, or it hit its bounds), its offset wins.
 */
export const settledScroll = (exact: number, native: number) =>
  Math.abs(native - exact) < 1 ? exact : native;

/** Playback pages when the playhead is past PAGE_AT of the view and lands it at PAGE_TO. */
const PAGE_AT = 0.9;
const PAGE_TO = 0.1;

/**
 * Where paging should put the playhead, in pixels from the left of the view, or null to leave the
 * view alone. `x` is the playhead's offset in a view `width` wide and `direction` the way
 * playback runs: 1 forward, -1 in reverse. Forward playback pages once the playhead is 90% across
 * and when it is left of the view, as after a loop wraps to the in point; reverse mirrors that.
 * The direction is the transport's, not the last frame change, so a wrap is not read as a turn.
 */
export function pageTarget(
  x: number,
  width: number,
  direction: 1 | -1,
): number | null {
  if (direction > 0)
    return x >= width * PAGE_AT || x < 0 ? width * PAGE_TO : null;
  return x <= width * PAGE_TO || x > width ? width * PAGE_AT : null;
}

export interface TickStep {
  /** Frames between labelled ticks. */
  major: number;
  /** Frames between unlabelled ticks, or null when the major step has no even division. */
  minor: number | null;
}

/**
 * The smallest of 1f, 2f, 5f, 10f, 1s, 2s, 5s, 10s, 30s, 1m, 5m, 10m, 30m, 1h that keeps ruler
 * labels 96px apart. Above an hour, double the step until it fits. Minor ticks use the largest
 * earlier step that splits it into 4 to 12 parts,
 * or failing that into any whole number of parts.
 */
export function tickStep(ppf: number, fps: Fps): TickStep {
  const base = nominal(fps);
  const steps = [
    1,
    2,
    5,
    10,
    ...[1, 2, 5, 10, 30, 60, 300, 600, 1800, 3600].map(
      (seconds) => seconds * base,
    ),
  ].filter((step, index, all) => index === 0 || step > all[index - 1]!);
  const hour = steps.at(-1)!;
  const major =
    steps.find((step) => step * ppf >= LABEL_SPACING) ??
    hour * 2 ** Math.ceil(Math.log2(LABEL_SPACING / (hour * ppf)));
  const divisors = steps.filter((step) => step < major && major % step === 0);
  const minor =
    divisors.findLast((step) => major / step >= 4 && major / step <= 12) ??
    divisors.at(-1);
  return { major, minor: minor ?? null };
}

/** The ruler uses nominal timecode time, abbreviated to its current precision. */
export function rulerLabel(frame: number, fps: Fps, major: number) {
  const rate = nominal(fps);
  const seconds = Math.floor(frame / rate);
  const hours = Math.floor(seconds / 3600);
  const pad = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(seconds / 60) % 60;
  const clock = `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(seconds % 60)}`;
  return major < rate ? `${clock} ${pad(frame % rate)}f` : clock;
}

/** Below this a track header uses the compact layout. */
export const FULL_HEADER_HEIGHT = 40;

export interface Row {
  track: Track;
  /** `V1`, `A2`: numbered away from the divider. */
  id: string;
  top: number;
  height: number;
}
/** A track's name on its head, its audio role, or its kind and number until it has one. */
export const trackName = ({ track, id }: Row) =>
  track.name ??
  (track.kind === "audio" && track.role
    ? audioTrackRoleLabels[track.role]
    : `${track.kind === "video" ? "Video" : "Audio"} ${id.slice(1)}`);

/**
 * How the default density shares the timeline's height: V1 and A1 come first, then the other
 * picture tracks, then the other sound. Each lane grows from `min` towards `max` by its `weight`.
 */
const lanes = {
  picture: { min: 46, max: 128, weight: 3 },
  dialogue: { min: 46, max: 104, weight: 2.4 },
  video: { min: 32, max: 64, weight: 1.2 },
  audio: { min: 32, max: 56, weight: 0.8 },
};

function shareHeight(
  shares: readonly { min: number; max: number; weight: number }[],
  height: number,
): number[] {
  const heights = shares.map(({ min }) => min);
  let spare = height - heights.reduce((total, min) => total + min, 0);
  let growing = shares.map((_, index) => index);
  while (spare > 0 && growing.length) {
    const weight = growing.reduce(
      (total, index) => total + shares[index]!.weight,
      0,
    );
    const each = spare / weight;
    const full = growing.filter(
      (index) =>
        shares[index]!.max - heights[index]! <= each * shares[index]!.weight,
    );
    // A lane that reaches its limit hands what it cannot use to the rest.
    for (const index of full.length ? full : growing) {
      const { max, weight } = shares[index]!;
      const grown = full.length ? max : heights[index]! + each * weight;
      spare -= grown - heights[index]!;
      heights[index] = grown;
    }
    if (!full.length) break;
    growing = growing.filter((index) => !full.includes(index));
  }
  return heights.map(Math.floor);
}

export interface RowSizes {
  video: number;
  audio: number;
  /** Seam under every lane. */
  seam: number;
  divider: number;
  dropZones?: boolean;
  heights?: Readonly<Record<string, number>>;
  /** Normal density shares this height between the lanes that have none of their own. */
  fill?: { height: number; compact: number };
  /** Room kept under one track's lane, for its open clip's keyframe rows. */
  under?: { track: number; height: number };
}
export interface RowLayout {
  rows: Row[];
  newRows: Record<Track["kind"], Row>;
  dividerTop: number;
  height: number;
}

/**
 * Video tracks stack upward from the divider and audio tracks downward. There is always at least
 * one of each: a kind with no track yet shows an empty one on the first free index, so an empty
 * timeline is V1 over A1.
 */
export function trackRows(
  tracks: readonly Track[],
  sizes: RowSizes,
): RowLayout {
  const all = shownTracks(tracks);
  const video = all.filter((track) => track.kind === "video");
  const audio = all.filter((track) => track.kind === "audio");
  const nextIndex = nextTrackIndex(all);
  const { fill, heights, under } = sizes;
  const videoHeight = heights?.[nextIndex] ?? fill?.compact ?? sizes.video;
  const audioHeight = heights?.[nextIndex] ?? fill?.compact ?? sizes.audio;
  const mainVideo = video[0]!;
  const mainAudio = audio[0]!;
  const shared = new Map<Track, number>();
  if (fill) {
    const free = all.filter((track) => !heights?.[track.index]);
    const saved = all.reduce(
      (total, track) => total + (heights?.[track.index] ?? 0),
      0,
    );
    const shares = shareHeight(
      free.map((track) =>
        track === mainVideo
          ? lanes.picture
          : track === mainAudio
            ? lanes.dialogue
            : lanes[track.kind],
      ),
      fill.height -
        all.length * sizes.seam -
        sizes.divider -
        saved -
        DROP_ROOM -
        (under?.height ?? 0),
    );
    for (const [index, track] of free.entries())
      shared.set(track, shares[index]!);
  }
  const height = (track: Track) =>
    heights?.[track.index] ??
    shared.get(track) ??
    (track.kind === "video" ? sizes.video : sizes.audio);
  const spanOf = (track: Track) =>
    height(track) +
    sizes.seam +
    (track.index === under?.track ? under.height : 0);
  const rows: Row[] = [];
  // The upper drop target overlays the ruler. Its preview occupies the future top row.
  let top = 0;
  for (const [index, track] of video.toReversed().entries()) {
    rows.push({
      track,
      id: `V${video.length - index}`,
      top,
      height: height(track),
    });
    top += spanOf(track);
  }
  const dividerTop = top;
  top += sizes.divider;
  for (const [index, track] of audio.entries()) {
    rows.push({
      track,
      id: `A${index + 1}`,
      top,
      height: height(track),
    });
    top += spanOf(track);
  }
  return {
    rows,
    newRows: {
      video: {
        track: newTrack(nextIndex, "video"),
        id: "New video track",
        top: 0,
        height: videoHeight,
      },
      audio: {
        track: newTrack(nextIndex, "audio"),
        id: "New audio track",
        top,
        height: audioHeight,
      },
    },
    dividerTop,
    height: top + (sizes.dropZones ? audioHeight + sizes.seam : 0),
  };
}

/** Rows that touch a vertical span. */
export const rowsBetween = (
  rows: readonly Row[],
  top: number,
  bottom: number,
) => rows.filter((row) => row.top < bottom && row.top + row.height > top);

export interface FrameRange {
  from: number;
  to: number;
}

/**
 * The frame range to keep mounted. The mounted range is kept while it covers what is visible and
 * is at most four times as long, so scrolling and zooming re-render only when they leave it.
 */
export function mountedRange(
  mounted: FrameRange | null,
  visible: FrameRange,
): FrameRange {
  const span = visible.to - visible.from;
  if (
    mounted &&
    mounted.from <= visible.from &&
    mounted.to >= visible.to &&
    mounted.to - mounted.from <= span * 4
  )
    return mounted;
  return {
    from: Math.max(0, Math.floor(visible.from - span / 2)),
    to: Math.ceil(visible.to + span / 2),
  };
}

/** Zooms at which clips reach the given width, in ascending order. */
export function clipWidthZooms(
  clips: readonly Clip[],
  width = NAME_MIN_WIDTH,
): number[] {
  return [...new Set(clips.map((clip) => width / clip.duration))].sort(
    (a, b) => a - b,
  );
}

/** The most recent clip width threshold, even during continuous zoom. */
export function clipWidthZoom(stops: readonly number[], ppf: number): number {
  let from = 0;
  let to = stops.length;
  while (from < to) {
    const at = Math.floor((from + to) / 2);
    if (stops[at]! <= ppf) from = at + 1;
    else to = at;
  }
  return stops[from - 1] ?? 0;
}

export const clipNamed = (duration: number, ppf: number) =>
  ppf >= NAME_MIN_WIDTH / duration;

/** Position of a clip's CSS box before device-pixel snapping or the viewport's zoom animation. */
export const clipGap = (duration: number, ppf: number) =>
  ppf >= CLIP_GAP_MIN_WIDTH / duration ? CLIP_GAP : 0;

/**
 * At Fit and during its handoff, the canvas can draw joined clips too narrow to trim.
 * Afterward keep just the clips that were subpixel at Fit until their edges are usable.
 */
export function clipFitsCanvas(
  duration: number,
  ppf: number,
  settledFit?: number,
) {
  return (
    ppf < CLIP_EDGE_MIN_WIDTH / duration &&
    (settledFit === undefined || settledFit < CLIP_MIN_WIDTH / duration)
  );
}

export function clipBox(clip: Pick<Clip, "start" | "duration">, ppf: number) {
  const left = clip.start * ppf;
  const gap = clipGap(clip.duration, ppf);
  return {
    left,
    width: Math.max(CLIP_MIN_WIDTH, clip.duration * ppf - gap),
    // Use the same frame as the next clip's left edge. Adding the width can lose a pixel at a tie.
    right: Math.max(
      left + CLIP_MIN_WIDTH,
      (clip.start + clip.duration) * ppf - gap,
    ),
  };
}

/** Snap the lane's origin before mapping a screen coordinate into the stretched canvas. */
export function canvasPixel(
  client: number,
  origin: number,
  dpr: number,
  toLayer = 1,
) {
  return Math.floor((client * dpr - Math.round(origin * dpr)) * toLayer);
}

export interface ClipRun {
  first: Clip;
  clips: readonly Clip[];
  start: number;
  end: number;
}

/**
 * Stretches of two or more adjacent clips from one file. With a scale, only the clips
 * narrow enough to share a picture or wave are considered. Overlapping clips stay separate.
 */
export function clipRuns(
  clips: readonly Clip[],
  options?: { bodyScale: number },
): ClipRun[] {
  const ppf = options?.bodyScale;
  const runs: ClipRun[] = [];
  let parts: Clip[] = [];
  let previousEnd = -Infinity;
  const close = () => {
    const first = parts[0];
    if (first && parts.length > 1)
      runs.push({
        first,
        clips: parts,
        start: first.start,
        end: clipEnd(parts.at(-1)!),
      });
    parts = [];
  };
  for (const [index, clip] of clips.entries()) {
    const end = clipEnd(clip);
    const overlaps =
      clip.start < previousEnd || end > (clips[index + 1]?.start ?? Infinity);
    previousEnd = Math.max(previousEnd, end);
    if (
      overlaps ||
      clip.src === null ||
      clip.variableBindings?.image ||
      (ppf !== undefined && clipNamed(clip.duration, ppf))
    ) {
      close();
      continue;
    }
    const last = parts.at(-1);
    if (
      last &&
      (last.src !== clip.src ||
        last.kind !== clip.kind ||
        (ppf !== undefined &&
          (last.hasAudio !== clip.hasAudio ||
            last.enabled !== clip.enabled ||
            last.authoredAudioGroupId !== clip.authoredAudioGroupId)) ||
        clipEnd(last) !== clip.start)
    )
      close();
    parts.push(clip);
  }
  close();
  return runs;
}

/** Runs whose picture or waveform joins across their individual clip boxes. */
export function joinsClipBodies(
  run: ClipRun,
  ppf: number,
  kind: Track["kind"],
  offline: ReadonlySet<string>,
) {
  const { first } = run;
  return (
    (run.end - run.start) * ppf < RUN_MAX_WIDTH * run.clips.length &&
    !offline.has(first.id) &&
    ((kind === "video" && (first.kind === "video" || first.kind === "image")) ||
      first.hasAudio)
  );
}

export interface TrackClips {
  clips: readonly Clip[];
  /** `ends[i]` is the latest end among `clips[0..i]`, so overlapping clips are still found. */
  ends: readonly number[];
}

/**
 * The frames whose drawing differs between two sets of tracks: each added, removed or changed
 * clip, and any run of narrow clips drawn as one body that holds one. Clips an edit leaves alone
 * keep their objects. Empty when no clip changed. Null, for a full redraw, when the tracks
 * themselves differ, when a changed track has overlapping clips, whose runs can regroup beyond
 * the changed ones, or when a changed clip or a run holding one is graded, whose tiles bake as a
 * whole view.
 */
export function changedFrames(
  before: ReadonlyMap<number, TrackClips>,
  after: ReadonlyMap<number, TrackClips>,
  ppf: number,
): FrameRange | null {
  if (before.size !== after.size) return null;
  const overlaps = ({ clips, ends }: TrackClips) =>
    clips.some((clip, index) => index > 0 && clip.start < ends[index - 1]!);
  let from = Infinity;
  let to = -Infinity;
  for (const [index, track] of after) {
    const previous = before.get(index);
    if (!previous) return null;
    const { clips } = track;
    const old = previous.clips;
    if (old === clips) continue;
    const kept = new Set(old);
    const changed = new Set(clips.filter((clip) => !kept.delete(clip)));
    for (const clip of kept) changed.add(clip);
    if (!changed.size) continue;
    if (overlaps(previous) || overlaps(track)) return null;
    for (const clip of changed) {
      if (clip.grade) return null;
      from = Math.min(from, clip.start);
      to = Math.max(to, clipEnd(clip));
    }
    for (const run of [
      ...clipRuns(old, { bodyScale: ppf }),
      ...clipRuns(clips, { bodyScale: ppf }),
    ])
      if (run.clips.some((clip) => changed.has(clip))) {
        if (run.clips.some((clip) => clip.grade)) return null;
        from = Math.min(from, run.start);
        to = Math.max(to, run.end);
      }
  }
  return { from, to };
}

/** An agent edit on the ruler, covering changed clips or a cut. */
export interface AgentSpan {
  from: number;
  to: number;
  clips: string[];
  /** The cuts a span without clips marks. */
  marks: AgentMark[];
}

/**
 * Agent edits on the ruler: one per run of changed clips that meet or
 * overlap, on any track. A span never crosses time where no changed clip plays, so it never
 * claims footage the agent left alone.
 */
export function agentSpans(
  clips: readonly Clip[],
  changed: ReadonlySet<string>,
  marks?: readonly AgentMark[],
): AgentSpan[] {
  const spans: AgentSpan[] = [];
  for (const clip of clips
    .filter((clip) => changed.has(clip.id))
    .toSorted((a, b) => a.start - b.start)) {
    const last = spans.at(-1);
    if (last && clip.start <= last.to) {
      last.to = Math.max(last.to, clipEnd(clip));
      last.clips.push(clip.id);
    } else
      spans.push({
        from: clip.start,
        to: clipEnd(clip),
        clips: [clip.id],
        marks: [],
      });
  }
  if (marks?.length) {
    const changedSpans = spans.length;
    const atFrame = new Map<number, AgentSpan>();
    for (const mark of marks) {
      const at = mark.frame;
      const known = atFrame.get(at);
      if (known) {
        known.marks.push(mark);
        continue;
      }
      // A cut that says what it took out shows even within changed clips; a bare frame adds nothing there.
      if (
        mark.length === undefined &&
        spans
          .slice(0, changedSpans)
          .some((span) => span.from <= at && at <= span.to)
      )
        continue;
      const span = { from: at, to: at, clips: [], marks: [mark] };
      atFrame.set(at, span);
      spans.push(span);
    }
    spans.sort((a, b) => a.from - b.from);
  }
  return spans;
}

/** Group only overlapping flags. Cap each group at six hit widths so a dense run stays navigable. */
export function markerGroups(markers: readonly Marker[], spacing: number) {
  const groups: Marker[][] = [];
  let group: Marker[] | undefined;
  for (const marker of markers) {
    if (
      group &&
      marker.frame - group.at(-1)!.frame < spacing &&
      marker.frame - group[0]!.frame < spacing * 6
    )
      group.push(marker);
    else {
      group = [marker];
      groups.push(group);
    }
  }
  return groups;
}

/**
 * Cut marks closer than `within` frames to the first of their run, drawn as one mark standing
 * for them all. Measuring from the run's first keeps a long row of close cuts from chaining.
 */
export function clusterMarks(
  spans: readonly AgentSpan[],
  within: number,
): AgentSpan[] {
  const drawn: AgentSpan[] = [];
  let run: AgentSpan | undefined;
  for (const span of spans) {
    if (span.clips.length) drawn.push(span);
    else if (run && span.from - run.from < within) {
      run.to = span.to;
      run.marks.push(...span.marks);
    } else {
      run = { ...span, marks: [...span.marks] };
      drawn.push(run);
    }
  }
  return drawn;
}

/** How long a cut is, as its mark's label reads it. */
function cutLength(frames: number, fps: Fps) {
  const seconds = (frames * fps.den) / fps.num;
  if (seconds < 0.1) return `${frames} frame${frames === 1 ? "" : "s"}`;
  return seconds < 60 ? `${seconds.toFixed(1)} s` : durationLabel(seconds);
}

/**
 * A cut mark's hover label: the edit's label, how long the cut is and the words it took, as
 * `Cut every pause · 0.4 s · "um,"`. Several cuts read their count and total length.
 */
export function marksLabel(marks: readonly AgentMark[], fps: Fps) {
  const [first, ...rest] = marks;
  if (!first) return "";
  if (!rest.length)
    return [
      first.label,
      first.length && cutLength(first.length, fps),
      first.words && `"${first.words}"`,
    ]
      .filter(Boolean)
      .join(" · ");
  const lengths = marks.flatMap(({ length }) => (length ? [length] : []));
  const whole = lengths.length === marks.length;
  return [
    rest.every(({ label }) => label === first.label) && first.label,
    `${marks.length} ${whole ? "cuts" : "edits"}`,
    whole &&
      cutLength(
        lengths.reduce((sum, length) => sum + length, 0),
        fps,
      ),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Sound clips linked to a video clip: the speech recorded with a picture, drawn as speech. */
export function pictureSound(clips: readonly Clip[]) {
  const links = new Set(
    clips
      .filter((clip) => clip.link && clip.kind === "video")
      .map((clip) => clip.link),
  );
  return new Set(
    clips
      .filter((clip) => clip.kind === "audio" && links.has(clip.link))
      .map((clip) => clip.id),
  );
}

/** Each track's clips in start order, as the timeline projection already sorts them. */
export function clipsByTrack(clips: readonly Clip[]): Map<number, TrackClips> {
  const tracks = new Map<number, { clips: Clip[]; ends: number[] }>();
  for (const clip of clips) {
    const track = tracks.get(clip.track) ?? { clips: [], ends: [] };
    tracks.set(clip.track, track);
    track.clips.push(clip);
    track.ends.push(Math.max(track.ends.at(-1) ?? 0, clipEnd(clip)));
  }
  return tracks;
}

function firstIndex(length: number, passes: (index: number) => boolean) {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (passes(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** The clips of one track that touch `[from, to)`. */
export function clipsInRange(
  { clips, ends }: TrackClips,
  { from, to }: FrameRange,
): Clip[] {
  const first = firstIndex(clips.length, (index) => ends[index]! > from);
  const last = firstIndex(clips.length, (index) => clips[index]!.start >= to);
  return clips.slice(first, last).filter((clip) => clipEnd(clip) > from);
}

/** Seconds of source media under one pixel of a clip. */
export const sourceSecondsPerPixel = (
  ppf: number,
  fps: Fps,
  playbackRate: number,
) => (fps.den / fps.num / ppf) * playbackRate;

type DrawnSource = Pick<Clip, "mediaStart" | "sourceDuration" | "loop">;

// The floating-point remainder of an exact lap can sit just short of the end.
function loopOffset(offset: number, length: number) {
  const at = wrapSource(offset, 0, length);
  return length - at < 1e-9 ? 0 : at;
}

/** A waveform column or viewport can straddle the source end. Read each side of the loop once. */
export function waveRanges(
  clip: DrawnSource,
  from: number,
  to: number,
): [number, number][] {
  const end = clip.sourceDuration;
  const start = clip.mediaStart ?? 0;
  if (!clip.loop || end === null || end <= start || to <= end)
    return [[from, to]];
  const length = end - start;
  const span = to - from;
  if (span >= length) return [[start, end]];
  const first = start + loopOffset(from - start, length);
  const last = first + span;
  return last - end > 1e-9
    ? [
        [first, end],
        [start, start + (last - end)],
      ]
    : [[first, Math.min(last, end)]];
}

/**
 * The waveform level to draw at a zoom: the coarsest whose buckets are no longer than one pixel,
 * so every pixel column has a minimum and maximum of its own. The finest level when even its
 * buckets are longer than a pixel.
 */
export const peakLevel = (secondsPerPixel: number) =>
  Math.max(
    0,
    peakLevels.findLastIndex(
      (samples) => samples / mediaSettings.peakSampleRate <= secondsPerPixel,
    ),
  );

/**
 * Seconds between the source frames a filmstrip shows. The sprite holds one frame per
 * `filmstripInterval`; when a tile covers less than that, the interval halves until neighbouring
 * tiles get frames of their own. Zooms that share a step share their frames.
 */
export function frameStep(tileSeconds: number): number {
  let step: number = mediaSettings.filmstripInterval;
  while (step > tileSeconds) step /= 2;
  return step;
}

/** Tile positions touching the visible range, anchored to the start of a clip or run. */
export function* filmTileOffsets(width: number, from: number, to: number) {
  for (
    let x = Math.max(0, Math.floor(from / width)) * width;
    x < to;
    x += width
  )
    yield x;
}

/** The source seconds of the frame a tile shows when its left edge is `x` pixels into a clip. */
export function tileTime(
  clip: DrawnSource,
  x: number,
  secondsPerPixel: number,
  step: number,
  sourceAt?: (x: number) => number,
) {
  const mediaStart = clip.mediaStart ?? 0;
  // An offset a hair under a step, from the division, belongs to that step.
  const offset = sourceAt ? sourceAt(x) - mediaStart : x * secondsPerPixel;
  const length =
    clip.loop && clip.sourceDuration ? clip.sourceDuration - mediaStart : 0;
  const at = length > 0 ? loopOffset(offset, length) : offset;
  return mediaStart + Math.floor(at / step + 1e-6) * step;
}

/** Frames of the labelled ruler ticks that fall in a range. */
export function majorTicks({ from, to }: FrameRange, major: number): number[] {
  const first = Math.floor(from / major) * major;
  return Array.from(
    { length: Math.max(0, Math.ceil((to - first) / major)) },
    (_, index) => first + index * major,
  );
}

/** Labels and selection follow the same height thresholds as the filmstrip and captions. */
export function rowLabels({ track, height }: Row) {
  if (height < CAPTION_NAME_MIN_HEIGHT) return "compact";
  return track.kind === "video" && height >= NAME_STRIP_MIN_HEIGHT
    ? "strip"
    : "overlay";
}

/** Text needs the exact height only while its second line is squeezed. */
export const labelHeight = (row: Row) =>
  `${Math.min(row.height, CAPTION_NAME_MIN_HEIGHT)}px`;
