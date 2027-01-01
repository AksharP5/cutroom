import type { z } from "zod";
import { withoutFlatHolds } from "./mix";
import {
  KEYFRAME_PROPERTIES,
  KeyframeValueSchemas,
  MAX_KEYFRAMES,
} from "./schema";
import type {
  Clip,
  KeyframeEase,
  KeyframeProperty,
  Keyframes,
  NamedEase,
} from "./schema";
import { styleDeclarations } from "./elementStyle";
import { cropFilter, transformStyle } from "./transform";

export type KeyframeValues = {
  [P in KeyframeProperty]: z.output<(typeof KeyframeValueSchemas)[P]>;
};
export type Keyframe<P extends KeyframeProperty> = {
  frame: number;
  value: KeyframeValues[P];
  ease: KeyframeEase;
};
type Track<P extends KeyframeProperty> = Keyframe<P>[] | undefined;
type Tracks = { [P in KeyframeProperty]?: Track<P> };

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
type Point = KeyframeValues["position"];
const lerpPoint = (a: Point, b: Point, t: number) => ({
  x: lerp(a.x, b.x, t),
  y: lerp(a.y, b.y, t),
});

interface Property<V> {
  /** The value a clip without keyframes shows. */
  read(clip: Clip): V;
  /** The static fields that show `value`, with the identity stored as null. */
  write(value: V): Partial<Clip>;
  mix(a: V, b: V, t: number): V;
}

const PROPERTIES: { [P in KeyframeProperty]: Property<KeyframeValues[P]> } = {
  position: {
    read: (clip) => ({ x: clip.x ?? 0, y: clip.y ?? 0 }),
    write: ({ x, y }) => ({ x: x || null, y: y || null }),
    mix: lerpPoint,
  },
  scale: {
    read: (clip) => ({ x: clip.scaleX ?? 1, y: clip.scaleY ?? 1 }),
    write: ({ x, y }) =>
      x === 1 && y === 1
        ? { scaleX: null, scaleY: null }
        : { scaleX: x, scaleY: y },
    mix: lerpPoint,
  },
  rotation: {
    read: (clip) => clip.rotation ?? 0,
    write: (rotation) => ({ rotation: rotation || null }),
    mix: lerp,
  },
  crop: {
    read: (clip) => clip.crop ?? { top: 0, right: 0, bottom: 0, left: 0 },
    write: (crop) => ({
      crop: Object.values(crop).some(Boolean) ? crop : null,
    }),
    // A curve that overshoots stops at the picture's edge, and opacity at 0 and 1, as they draw.
    mix: (a, b, t) => ({
      top: Math.max(0, lerp(a.top, b.top, t)),
      right: Math.max(0, lerp(a.right, b.right, t)),
      bottom: Math.max(0, lerp(a.bottom, b.bottom, t)),
      left: Math.max(0, lerp(a.left, b.left, t)),
    }),
  },
  opacity: {
    read: (clip) => clip.opacity ?? 1,
    write: (opacity) => ({ opacity }),
    mix: (a, b, t) => Math.max(0, Math.min(1, lerp(a, b, t))),
  },
};

/** Parses one property's keyframe value, typed by the property. */
const PARSERS: {
  [P in KeyframeProperty]: (
    value: unknown,
  ) => z.ZodSafeParseResult<KeyframeValues[P]>;
} = {
  position: KeyframeValueSchemas.position.strict().safeParse,
  scale: KeyframeValueSchemas.scale.strict().safeParse,
  rotation: KeyframeValueSchemas.rotation.safeParse,
  crop: KeyframeValueSchemas.crop.strict().safeParse,
  opacity: KeyframeValueSchemas.opacity.safeParse,
};
export const parseKeyframeValue = <P extends KeyframeProperty>(
  property: P,
  value: unknown,
) => PARSERS[property](value);

/** The static fields each property owns, all null while it has keyframes. */
const CLEARED = {
  position: { x: null, y: null },
  scale: { scaleX: null, scaleY: null },
  rotation: { rotation: null },
  crop: { crop: null },
  opacity: { opacity: null },
} satisfies Record<KeyframeProperty, Partial<Clip>>;

/** CSS easing for each named ease, applied from a keyframe to the next. */
export const EASE_CURVES = {
  linear: [0, 0, 1, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
} as const satisfies Record<
  Exclude<NamedEase, "hold">,
  readonly [number, number, number, number]
>;

/** One axis of a CSS `cubic-bezier` at curve parameter `s`, from that axis's two control points. */
export const bezierAt = (a: number, b: number, s: number) =>
  3 * a * s * (1 - s) ** 2 + 3 * b * s ** 2 * (1 - s) + s ** 3;

/** Where along a CSS `cubic-bezier` time reaches `progress`, as browsers solve it: Newton steps, then bisection. */
export function bezierParameter(
  [x1, , x2]: readonly [number, number, number, number],
  progress: number,
) {
  const slope = (a: number, b: number, s: number) =>
    3 * a * (1 - s) ** 2 + 6 * (b - a) * s * (1 - s) + 3 * (1 - b) * s ** 2;
  let s = progress;
  for (let step = 0; step < 8; step++) {
    const error = bezierAt(x1, x2, s) - progress;
    if (Math.abs(error) < 1e-7) return s;
    const d = slope(x1, x2, s);
    if (Math.abs(d) < 1e-6) break;
    s -= error / d;
  }
  let [low, high] = [0, 1];
  s = progress;
  while (high - low > 1e-7) {
    if (bezierAt(x1, x2, s) < progress) low = s;
    else high = s;
    s = (low + high) / 2;
  }
  return s;
}

/** Progress along a CSS `cubic-bezier`. */
export function cubicBezier(
  curve: readonly [number, number, number, number],
  progress: number,
) {
  return bezierAt(curve[1], curve[3], bezierParameter(curve, progress));
}

const easeProgress = (ease: KeyframeEase, progress: number) =>
  ease === "hold"
    ? 0
    : cubicBezier(
        typeof ease === "string" ? EASE_CURVES[ease] : ease,
        progress,
      );

export const tracksOf = (clip: Pick<Clip, "keyframes">): Tracks =>
  clip.keyframes ?? {};

/** The value a property shows at a clip-local frame: its keyframes interpolated, or its static value. */
export function valueAt<P extends KeyframeProperty>(
  clip: Clip,
  property: P,
  frame: number,
): KeyframeValues[P] {
  const track = tracksOf(clip)[property];
  return track
    ? trackValueAt(property, track, frame)
    : PROPERTIES[property].read(clip);
}

/** Index after the key at this frame, or the slot a new key would take. */
function afterFrame(track: readonly { frame: number }[], frame: number) {
  let low = 0;
  let high = track.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (track[mid]!.frame <= frame) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** What a property's keyframes show at a frame. */
export function trackValueAt<P extends KeyframeProperty>(
  property: P,
  track: Keyframe<P>[],
  frame: number,
): KeyframeValues[P] {
  const next = afterFrame(track, frame);
  if (next === 0) return track[0]!.value;
  if (next === track.length) return track.at(-1)!.value;
  const from = track[next - 1]!;
  const to = track[next]!;
  return PROPERTIES[property].mix(
    from.value,
    to.value,
    easeProgress(from.ease, (frame - from.frame) / (to.frame - from.frame)),
  );
}

/** The ease of a keyframe put in at `frame`, so a held value stays held to the next one. */
const easeInto = (
  track: readonly { frame: number; ease: KeyframeEase }[],
  frame: number,
): KeyframeEase =>
  track.findLast((keyframe) => keyframe.frame <= frame)?.ease === "hold"
    ? "hold"
    : "linear";

/**
 * Keyframes with `by` frames opened at clip-local `frame`: keyframes from there move later, and
 * where keyframes lie on both sides, the value at `frame` holds through the opened time.
 */
export function openKeyframes(
  clip: Clip,
  frame: number,
  by: number,
): Keyframes | null {
  if (!clip.keyframes) return clip.keyframes;
  const open = <P extends KeyframeProperty>(property: P): Tracks => {
    const track = tracksOf(clip)[property];
    if (!track) return {};
    const before = track.filter((keyframe) => keyframe.frame < frame);
    const after = track.filter((keyframe) => keyframe.frame >= frame);
    if (!after.length) return { [property]: track };
    const value = valueAt(clip, property, frame);
    const held: Keyframe<P>[] = before.length
      ? [
          { frame, value, ease: "linear" },
          ...(after[0]!.frame === frame
            ? []
            : [{ frame: frame + by, value, ease: easeInto(track, frame) }]),
        ]
      : [];
    return {
      [property]: [
        ...before,
        ...held,
        ...after.map((keyframe) => ({
          ...keyframe,
          frame: keyframe.frame + by,
        })),
      ],
    };
  };
  return KEYFRAME_PROPERTIES.reduce<Tracks>(
    (tracks, property) => ({ ...tracks, ...open(property) }),
    {},
  );
}

/** Returns undefined if closing the range would change a curve or discard a point. */
export function closeKeyframes(
  clip: Pick<Clip, "keyframes">,
  from: number,
  to: number,
): Keyframes | null | undefined {
  if (!clip.keyframes) return null;
  const close = <P extends KeyframeProperty>(
    property: P,
  ): Tracks | undefined => {
    const track = tracksOf(clip)[property];
    if (!track) return {};
    const next = track.findIndex(({ frame }) => frame >= from);
    if (next < 0) return { [property]: track };
    const before = track[next - 1];
    const after = track[next]!;
    if (
      after.frame < to ||
      (before && JSON.stringify(before.value) !== JSON.stringify(after.value))
    )
      return undefined;
    return {
      [property]: track.map((point, index) =>
        index < next ? point : { ...point, frame: point.frame - (to - from) },
      ),
    };
  };
  const tracks: Tracks = {};
  for (const property of KEYFRAME_PROPERTIES) {
    const shifted = close(property);
    if (!shifted) return undefined;
    Object.assign(tracks, shifted);
  }
  return tracks;
}

/**
 * Whether a cut at `end` left both pieces inside one move between the same two keyframes. Speed
 * changes round each piece's keyframes to whole frames, so their values at the cut can differ.
 */
function sameMove<P extends KeyframeProperty>(
  head: Keyframe<P>[],
  end: number,
  tail: Keyframe<P>[],
) {
  const move = (track: Keyframe<P>[], frame: number) => {
    const next = track.findIndex((keyframe) => keyframe.frame > frame);
    const from = track[next - 1];
    return from && JSON.stringify([from.value, from.ease, track[next]!.value]);
  };
  const across = move(head, end);
  return (
    across !== undefined &&
    across === move(tail, 0) &&
    head.every((keyframe) => keyframe.frame !== end)
  );
}

/**
 * One clip's keyframes from two pieces': the first's before its `end`, holding its values there,
 * then the second's from `at`, both in frames into the first. Where their values differ, or only
 * one has keyframes, each piece keeps its own value up to the join.
 */
export function joinKeyframes(
  first: Clip,
  second: Clip,
  end: number,
  at: number,
): Keyframes | null {
  if (!first.keyframes && !second.keyframes) return null;
  const join = <P extends KeyframeProperty>(property: P): Tracks => {
    const head = tracksOf(first)[property];
    const tail = tracksOf(second)[property];
    if (!head && !tail) return {};
    const opening = valueAt(second, property, 0);
    const carries = head && tail && sameMove(head, end, tail);
    const meets =
      carries ||
      JSON.stringify(valueAt(first, property, end)) === JSON.stringify(opening);
    const holdFrom = meets || at > end ? end : end - 1;
    const held: Keyframe<P>[] =
      meets && at === end
        ? []
        : [
            {
              frame: holdFrom,
              value: valueAt(first, property, holdFrom),
              ease: meets ? easeInto(head ?? [], end) : "hold",
            },
          ];
    const moved = (tail ?? [])
      .filter((keyframe) => keyframe.frame >= 0)
      .map((keyframe) => ({ ...keyframe, frame: keyframe.frame + at }));
    const opens: Keyframe<P>[] =
      moved[0]?.frame === at || carries
        ? []
        : [{ frame: at, value: opening, ease: easeInto(tail ?? [], 0) }];
    return {
      [property]: withoutFlatHolds(
        [
          ...(head ?? []).filter((keyframe) => keyframe.frame < holdFrom),
          ...held,
          ...opens,
          ...moved,
        ],
        [...held, ...opens],
        ({ value }) => JSON.stringify(value),
      ),
    };
  };
  return KEYFRAME_PROPERTIES.reduce<Tracks>(
    (tracks, property) => ({ ...tracks, ...join(property) }),
    {},
  );
}

/** Hold the editor's animated picture values at one clip-local frame. */
export function holdKeyframes(clip: Clip, frame: number): Clip {
  const hold = <P extends KeyframeProperty>(property: P) => {
    if (!tracksOf(clip)[property]) return {};
    const value = parseKeyframeValue(property, valueAt(clip, property, frame));
    return value.success ? PROPERTIES[property].write(value.data) : {};
  };
  return {
    ...clip,
    ...hold("position"),
    ...hold("scale"),
    ...hold("rotation"),
    ...hold("crop"),
    ...hold("opacity"),
    keyframes: null,
  };
}

const withTrack = <P extends KeyframeProperty>(
  clip: Clip,
  property: P,
  track: Track<P>,
): Clip => {
  const tracks: Tracks = { ...tracksOf(clip), [property]: track };
  if (!track) delete tracks[property];
  const keyframes: Keyframes | null = Object.keys(tracks).length
    ? tracks
    : null;
  return { ...clip, ...(track && CLEARED[property]), keyframes };
};

/**
 * The runtime draws a static position through GSAP, which folds the clip's `scale` and `rotate`
 * into its own transform once, at whatever value an animation shows then. So a clip with scale or
 * rotation keyframes keeps its position in keyframes too.
 */
function settle(clip: Clip, frame: number): Clip {
  const tracks = tracksOf(clip);
  if (
    tracks.position ||
    (!tracks.scale && !tracks.rotation) ||
    (clip.x === null && clip.y === null)
  )
    return clip;
  return withTrack(clip, "position", [
    { frame, value: PROPERTIES.position.read(clip), ease: "linear" },
  ]);
}

/** Replace the tracks as a unit, taking over the corresponding static fields. */
export function replaceKeyframes(
  clip: Clip,
  keyframes: Keyframes | null,
): Clip {
  const cleared = {};
  for (const property of KEYFRAME_PROPERTIES)
    if (keyframes?.[property]) Object.assign(cleared, CLEARED[property]);
  return settle({ ...clip, ...cleared, keyframes }, 0);
}

/** Adds the keyframe at `frame`, or replaces the one there. */
export function setKeyframe<P extends KeyframeProperty>(
  clip: Clip,
  property: P,
  frame: number,
  value: KeyframeValues[P],
  ease?: KeyframeEase,
): Clip {
  return setKeyframes(clip, property, [{ frame, ease }], () => value);
}

/** Work on one copy of the row. Each partial edit sees what earlier edits now show at its frame. */
export function setKeyframes<
  P extends KeyframeProperty,
  Point extends { frame: number; ease?: KeyframeEase },
>(
  clip: Clip,
  property: P,
  points: readonly Point[],
  resolve: (point: Point, current: KeyframeValues[P]) => KeyframeValues[P],
): Clip {
  const track = (tracksOf(clip)[property] ?? []).slice();
  for (const point of points) {
    const { frame } = point;
    const next = afterFrame(track, frame);
    const before = track[next - 1];
    const existing = before?.frame === frame ? before : undefined;
    const current =
      existing?.value ??
      (track.length
        ? trackValueAt(property, track, frame)
        : PROPERTIES[property].read(clip));
    const key = {
      frame,
      value: resolve(point, current),
      ease: point.ease ?? existing?.ease ?? "linear",
    };
    if (existing) track[next - 1] = key;
    else track.splice(next, 0, key);
  }
  return settle(withTrack(clip, property, track), points[0]!.frame);
}

export type PathPoint = Point & { frame: number };

/** Points of a path whose straight moves pass within `tolerance` of all the others. */
function thinPath(points: readonly PathPoint[], tolerance: number) {
  const kept = new Set([0, points.length - 1]);
  const spans: [number, number][] = [[0, points.length - 1]];
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [first, last] = span;
    const from = points[first]!;
    const to = points[last]!;
    let far = { index: 0, by: tolerance };
    for (let index = first + 1; index < last; index++) {
      const { frame, x, y } = points[index]!;
      const at = lerpPoint(
        from,
        to,
        (frame - from.frame) / (to.frame - from.frame),
      );
      const by = Math.hypot(x - at.x, y - at.y);
      if (by > far.by) far = { index, by };
    }
    if (!far.index) continue;
    kept.add(far.index);
    spans.push([first, far.index], [far.index, last]);
  }
  return points.filter((_, index) => kept.has(index));
}

/** Position keyframes along `points`, in place of the ones between the first point and the last. */
export function recordMove(
  clip: Clip,
  points: readonly PathPoint[],
  tolerance: number,
): Clip {
  const track = tracksOf(clip).position ?? [];
  const start = points[0]!.frame;
  const end = points.at(-1)!.frame;
  const others = track.filter(({ frame }) => frame < start || frame > end);
  let path = thinPath(points, tolerance);
  for (
    let reach = tolerance || 0.5;
    path.length + others.length > MAX_KEYFRAMES && path.length > 2;
    reach *= 2
  )
    path = thinPath(points, reach);
  return withTrack(
    clip,
    "position",
    [
      ...others,
      ...path.map(({ frame, x, y }) => ({
        frame,
        value: { x, y },
        ease: frame === end ? easeInto(track, end) : ("linear" as const),
      })),
    ].sort((a, b) => a.frame - b.frame),
  );
}

/** The last key removed leaves its value as the static value, in the order requested. */
export function removeKeyframes<P extends KeyframeProperty>(
  clip: Clip,
  property: P,
  frames: readonly number[],
): Clip {
  const track = tracksOf(clip)[property]!;
  const removing = new Set(frames);
  const rest = track.filter(({ frame }) => !removing.has(frame));
  if (rest.length) return withTrack(clip, property, rest);
  const last = track.find(({ frame }) => frame === frames.at(-1))!;
  return {
    ...withTrack(clip, property, undefined),
    ...PROPERTIES[property].write(last.value),
  };
}

/** Shift the selected keys on one track, keeping their values and easing. */
export function moveKeyframes<P extends KeyframeProperty>(
  clip: Clip,
  property: P,
  frames: ReadonlySet<number>,
  by: number,
): Clip {
  const track = tracksOf(clip)[property] ?? [];
  return withTrack(
    clip,
    property,
    track
      .map((keyframe) =>
        frames.has(keyframe.frame)
          ? { ...keyframe, frame: keyframe.frame + by }
          : keyframe,
      )
      .sort((a, b) => a.frame - b.frame),
  );
}

/** The clip with one ease on the keyframes `picked` answers true for. */
export function easeKeyframes(
  clip: Clip,
  picked: (property: KeyframeProperty, frame: number) => boolean,
  ease: KeyframeEase,
): Clip {
  const tracks = tracksOf(clip);
  const eased = <P extends KeyframeProperty>(property: P): Tracks =>
    tracks[property]
      ? {
          [property]: tracks[property].map((keyframe) =>
            picked(property, keyframe.frame) ? { ...keyframe, ease } : keyframe,
          ),
        }
      : {};
  return {
    ...clip,
    keyframes: KEYFRAME_PROPERTIES.reduce<Tracks>(
      (all, property) => ({ ...all, ...eased(property) }),
      {},
    ),
  };
}

/** Keyframes on a clip whose first frame moves `by` frames later in its content. */
export function shiftKeyframes(
  keyframes: Keyframes | null,
  by: number,
): Keyframes | null {
  if (!keyframes || by === 0) return keyframes;
  const tracks: Tracks = keyframes;
  const shift = <P extends KeyframeProperty>(property: P): Tracks =>
    tracks[property]
      ? {
          [property]: tracks[property].map((keyframe) => ({
            ...keyframe,
            frame: keyframe.frame - by,
          })),
        }
      : {};
  return KEYFRAME_PROPERTIES.reduce<Tracks>(
    (shifted, property) => ({ ...shifted, ...shift(property) }),
    {},
  );
}

/**
 * Each key on its nearest whole frame. Keys that would share a frame take the free frames beside
 * it, in order; without enough room, only the ones that fit stay, so the rest keep their times.
 */
function fitToFrames<Key extends { frame: number }>(
  keys: readonly Key[],
  frameOf: (frame: number) => number,
): Key[] {
  const wanted = keys.map((key) => ({ key, at: frameOf(key.frame) }));
  const fitted: Key[] = [];
  for (let first = 0, end = 0; first < wanted.length; first = end) {
    const frame = Math.round(wanted[first]!.at);
    while (end < wanted.length && Math.round(wanted[end]!.at) <= frame) end++;
    const sharing = wanted.slice(first, end);
    const next = end < wanted.length ? Math.round(wanted[end]!.at) : Infinity;
    const room = next - frame;
    const place = (from: number, kept: typeof sharing) =>
      fitted.push(
        ...kept.map(({ key }, index) => ({ ...key, frame: from + index })),
      );
    if (sharing.length <= room) {
      place(frame, sharing);
      continue;
    }
    const last = sharing.at(-1)!;
    if (room > 1) {
      place(frame, [...sharing.slice(0, room - 1), last]);
      continue;
    }
    if (frame > 0 && (fitted.at(-1)?.frame ?? -1) < frame - 1) {
      place(frame - 1, [sharing[0]!, last]);
      continue;
    }
    place(frame, [
      sharing.reduce((nearest, other) =>
        Math.abs(other.at - frame) <= Math.abs(nearest.at - frame)
          ? other
          : nearest,
      ),
    ]);
  }
  return fitted;
}

/** Keyframes for the same media at another speed or frame rate. */
export function retimeKeyframes(
  keyframes: Keyframes | null,
  frameOf: (frame: number) => number,
): Keyframes | null {
  if (!keyframes) return keyframes;
  const tracks: Tracks = keyframes;
  const retime = <P extends KeyframeProperty>(property: P): Tracks =>
    tracks[property]
      ? { [property]: fitToFrames(tracks[property], frameOf) }
      : {};
  return KEYFRAME_PROPERTIES.reduce<Tracks>(
    (retimed, property) => ({ ...retimed, ...retime(property) }),
    {},
  );
}

const CSS: {
  [P in KeyframeProperty]: (
    value: KeyframeValues[P],
    filter?: string,
  ) => [string, string];
} = {
  position: ({ x, y }) => ["translate", `${x}px ${y}px`],
  scale: ({ x, y }) => [
    "scale",
    transformStyle({ scaleX: x, scaleY: y, rotation: null, crop: null }).scale!,
  ],
  rotation: (degrees) => ["rotate", `${degrees}deg`],
  crop: (crop, filter) =>
    filter
      ? ["filter", `${cropFilter(crop)} ${filter}`]
      : [
          "clip-path",
          transformStyle({ scaleX: null, scaleY: null, rotation: null, crop })[
            "clip-path"
          ]!,
        ],
  opacity: (opacity) => ["opacity", String(opacity)],
};
/**
 * The CSS longhand and value that draw a property's value, for the stylesheet and drafts. A crop
 * goes ahead of the clip's shadow when `filter` has one.
 */
export const keyframeCss = <P extends KeyframeProperty>(
  property: P,
  value: KeyframeValues[P],
  filter?: string,
) => CSS[property](value, filter);
/** The shadow and blur of a clip with a shadow, which its keyframed crop is drawn ahead of. */
export const shadowFilter = ({ style }: Pick<Clip, "style">) =>
  (style.shadow && styleDeclarations(style).filter) ?? undefined;

/**
 * A clip's length in seconds. The runtime takes `data-duration` off a nested composition as it
 * loads and keeps the value in its own attribute.
 */
export const CLIP_LENGTH =
  "attr(data-duration type(<number>),attr(data-hf-authored-duration type(<number>),0))";

/**
 * The animation a keyframed clip runs, as one entry of an `animation-*` list. Titles and transitions
 * put it first in theirs, so their fades draw over the keyframed opacity as they do over a static
 * one. It runs from the first keyframe to the last and holds outside them; its iterations are cut
 * at the element's end, so a keyframe a trim left outside the clip never lengthens a composition
 * whose length the runtime infers from its animations.
 */
export const KEYFRAME_ANIMATION = {
  name: "var(--cutroom-keyframes,none)",
  duration: "calc(var(--cutroom-keyframes-span,1)*1s)",
  delay: `calc(min(var(--cutroom-keyframes-at,0),${CLIP_LENGTH})*1s)`,
  iterations: `clamp(0,(${CLIP_LENGTH} - var(--cutroom-keyframes-at,0))/var(--cutroom-keyframes-span,1),1)`,
  fill: "both",
  timing: "linear",
};
