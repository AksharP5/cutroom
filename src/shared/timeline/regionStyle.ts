import { isAudioKind } from "./schema";
import type { Clip, Fps, Timeline } from "./schema";
import {
  KEYFRAME_ANIMATION,
  bezierAt,
  bezierParameter,
  cubicBezier,
} from "./keyframes";
import { REGION_EASE_CURVES, shownRegion } from "./region";
import type { Region } from "./region";
import { framesAfter, framesBefore, takesTransition } from "./transition";

/** A clip's region, as JSON with its ramps in seconds. */
export const REGION_ATTRIBUTE = "data-cutroom-region";
/** Marks an adjustment layer: an empty clip whose region draws over the tracks below it. */
export const ADJUSTMENT_ATTRIBUTE = "data-cutroom-adjustment";
export const REGION_STYLE_ATTRIBUTE = "data-cutroom-region-style";

/**
 * A zoom moves each picture it magnifies toward the viewer, through the `translate` longhand
 * added onto whatever the clip's own position and keyframes draw, under a perspective on the
 * picture's parent. Depth scales a picture about the perspective origin whatever its own place,
 * size or rotation, so one rule zooms a full-frame recording, a moved inset and a whole scene alike.
 */
const PERSPECTIVE = 1000;

/**
 * The animations every clip with a region runs after its own: an adjustment layer's fade in and
 * out, then the zoom of the picture it belongs to. Keyframes, titles and transitions list these
 * last, so a zoom adds onto their motion instead of replacing it.
 */
export const REGION_ANIMATION = {
  name: "var(--cutroom-fade,none),var(--cutroom-zoom,none)",
  duration: "var(--cutroom-fade-duration,1s),var(--cutroom-zoom-duration,1s)",
  delay: "0s,var(--cutroom-zoom-delay,0s)",
  iterations: "1,var(--cutroom-zoom-iterations,1)",
  fill: "both,both",
  timing: "linear,linear",
  composition: "replace,add",
};

const rounded = (value: number) => Number(value.toFixed(6)) + 0;
const number = (value: number) => String(rounded(value));
/** A frame count in seconds as the stylesheet writes it, rounded to six decimals. */
const secondsOf = (frames: number, fps: Fps) =>
  rounded((frames * fps.den) / fps.num);
const seconds = (frames: number, fps: Fps) => `${secondsOf(frames, fps)}s`;

/** A CSS string; `<` is escaped too, so an id can never close the style element. */
const cssString = (value: string) =>
  `"${value.replace(/[\0-\x1f\x7f"\\<]/g, (character) => `\\${character.charCodeAt(0).toString(16)} `)}"`;
export const byId = (id: string) => `[id=${cssString(id)}]`;

/** A short stable name for generated keyframes. */
function hash(text: string) {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return (value >>> 0).toString(36);
}

/** The frames an element plays: a clip under a transition starts before its cut and ends after. */
export function elementSpan(clip: Clip) {
  const before =
    takesTransition(clip) && clip.transitionIn
      ? framesBefore(clip.transitionIn)
      : 0;
  const after =
    takesTransition(clip) && clip.transitionOut
      ? framesAfter(clip.transitionOut)
      : 0;
  return {
    start: clip.start - before,
    end: clip.start + clip.duration + after,
  };
}

interface Segment {
  /** Frames from the start of the animation, end exclusive. */
  start: number;
  end: number;
  region: Region;
}
/** How a keyframe eases to the next: straight, held until the next, or along an ease's curve. */
type Curve = readonly [x1: number, y1: number, x2: number, y2: number];
type Timing = "linear" | "step" | Curve;
interface Key<Value> {
  frame: number;
  value: Value;
  timing: Timing;
}

const easing = (region: Region) => REGION_EASE_CURVES[region.ease];
const cssTiming = (timing: Timing) =>
  timing === "linear"
    ? "linear"
    : timing === "step"
      ? "steps(1,end)"
      : `cubic-bezier(${timing.join(",")})`;

/**
 * Keyframes that show `on` through each segment, eased in over its first `in` frames and out over
 * its last `out`, and `off` elsewhere. Where a ramp is 0 the value changes on that frame, and the
 * frame before holds the old one. Where two segments overlap, the later one takes over at its start.
 *
 * The keys start at the first segment's start. A value that cuts changes half a frame before its
 * frame, so seconds rounded to six decimals never move it onto a neighbouring frame. With `lead`,
 * a first segment that cuts in starts the keys a frame before it, so an animation filled
 * backwards from its first key shows `off` until the cut; without it, the first key is `on`.
 * A ramp that would end on the frame of a cut keeps its curve up to the frame before the cut,
 * where `mix` blends the value it reaches.
 */
function piecewise<Value>(
  segments: Segment[],
  off: Value,
  on: (region: Region) => Value,
  mix: (from: Value, to: Value, progress: number) => Value,
  lead = false,
): Key<Value>[] {
  const sorted = segments.toSorted((a, b) => a.start - b.start);
  const keys: Key<Value>[] = [
    { frame: sorted[0]!.start, value: off, timing: "linear" },
  ];
  const last = () => keys.at(-1)!;
  const hold = (frame: number) => {
    if (frame > last().frame)
      keys.push({ frame, value: last().value, timing: "linear" });
  };
  const ramp = (frame: number, value: Value, timing: Timing) => {
    last().timing = timing;
    keys.push({ frame, value, timing: "linear" });
  };
  const jump = (frame: number, value: Value) => {
    if (lead && keys.length === 1 && frame === last().frame) last().frame--;
    const from = keys.at(-2);
    if (from && typeof from.timing !== "string" && last().frame === frame) {
      const to = keys.pop()!;
      const share = (frame - 1 - from.frame) / (frame - from.frame);
      if (share > 0) {
        const [timing, progress] = curveUpTo(from.timing, share);
        from.timing = timing;
        keys.push({
          frame: frame - 1,
          value: mix(from.value, to.value, progress),
          timing: "linear",
        });
      }
    }
    if (frame - 0.5 <= last().frame) {
      last().value = value;
      return;
    }
    hold(frame - 1);
    last().timing = "step";
    keys.push({ frame: frame - 0.5, value, timing: "linear" });
  };
  sorted.forEach(({ start, end: own, region }, index) => {
    const end = Math.min(own, sorted[index + 1]?.start ?? own);
    if (end <= start) return;
    const value = on(region);
    const length = own - start;
    const rampOut = Math.min(region.out, length);
    // Without a ramp out, the effect reaches full strength before its last frame.
    const rampIn = Math.min(region.in, length - rampOut - (rampOut ? 0 : 1));
    if (rampIn > 0 && start + rampIn <= end) {
      hold(start);
      ramp(start + rampIn, value, easing(region));
    } else jump(start, value);
    if (end === own && rampOut > 0) {
      hold(own - rampOut);
      ramp(own, off, easing(region));
      return;
    }
    hold(end - 1);
    jump(end, off);
  });
  return keys;
}

/** The part of a curve up to `share` of its run, as a curve of its own, and the progress it reaches. */
function curveUpTo(curve: Curve, share: number): [Curve, number] {
  const [x1, y1, x2, y2] = curve;
  const s = bezierParameter(curve, share);
  const end = bezierAt(x1, x2, s);
  const reached = bezierAt(y1, y2, s);
  // The first piece of the curve split at s, scaled to run from 0 to 1 on both axes.
  const piece = (a: number, b: number, scale: number): [number, number] => [
    rounded((s * a) / scale),
    rounded((s * (2 * (1 - s) * a + s * b)) / scale),
  ];
  const [ax, bx] = piece(x1, x2, end);
  const [ay, by] = piece(y1, y2, reached);
  return [[ax, ay, bx, by], reached];
}

/** Where a keyframe sits in its animation, as the stylesheet writes it: a rounded percentage. */
const percent = (frame: number, length: number) =>
  rounded((frame / length) * 100);

function keyframes(prefix: string, keys: Key<string>[], property: string) {
  const length = keys.at(-1)!.frame || 1;
  const body = keys
    .map(
      (key) =>
        `${percent(key.frame, length)}%{${property}:${key.value};animation-timing-function:${cssTiming(key.timing)}}`,
    )
    .join("");
  const name = `${prefix}-${hash(body)}`;
  return { name, length, rule: `@keyframes ${name}{${body}}` };
}

type Translate = readonly [x: number, y: number, z: number];

const mixTranslate = (
  [x, y, z]: Translate,
  [toX, toY, toZ]: Translate,
  progress: number,
): Translate => [
  x + (toX - x) * progress,
  y + (toY - y) * progress,
  z + (toZ - z) * progress,
];

/** The `translate` that zooms a picture so the region's box fills a frame of this size. */
function zoomTranslate(
  region: Region,
  size: { width: number; height: number },
): Translate {
  const { x, y, width } = region.box;
  const share = 1 - width;
  return [
    rounded((size.width / 2) * share - x * size.width),
    rounded((size.height / 2) * share - y * size.height),
    rounded(PERSPECTIVE * share),
  ];
}
const cssTranslate = ([x, y, z]: Translate) =>
  `${number(x)}px ${number(y)}px ${number(z)}px`;

const px = (value: number) => `${number(value)}px`;

/** A rounded rectangle as path commands, its corners no rounder than half its shorter side. */
function roundedRect(x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2);
  const n = (value: number) => number(value);
  if (!radius) return `M${n(x)} ${n(y)}H${n(x + w)}V${n(y + h)}H${n(x)}Z`;
  const arc = (toX: number, toY: number) =>
    `A${n(radius)} ${n(radius)} 0 0 1 ${n(toX)} ${n(toY)}`;
  return (
    `M${n(x + radius)} ${n(y)}H${n(x + w - radius)}${arc(x + w, y + radius)}` +
    `V${n(y + h - radius)}${arc(x + w - radius, y + h)}` +
    `H${n(x + radius)}${arc(x, y + h - radius)}` +
    `V${n(y + radius)}${arc(x + radius, y)}Z`
  );
}

/**
 * Where a blur or highlight draws: the box, or everything outside it. A sharp edge is a clip path
 * with rounded corners; a feathered one is a pair of gradients across the box's edges, whose
 * product also softens the corners (Chromium drops a backdrop's mask under a clip path). Both are
 * drawn with the element, never loaded, so the first frame a capture takes already has them.
 */
function regionShape(region: Region, size: { width: number; height: number }) {
  const { width: W, height: H } = size;
  const x = region.box.x * W;
  const y = region.box.y * H;
  const w = region.box.width * W;
  const h = region.box.height * H;
  const outside = region.effect === "highlight" || region.area === "outside";
  const half = region.feather / 2;
  if (half) {
    // Soft from half the feather outside each edge to half inside it.
    const ramp = (from: number, to: number, direction: string) =>
      `linear-gradient(${direction},transparent ${px(from - half)},#000 ${px(from + half)},#000 ${px(to - half)},transparent ${px(to + half)})`;
    const box = `${ramp(y, y + h, "to bottom")},${ramp(x, x + w, "to right")}`;
    return outside
      ? `clip-path:none;mask-image:linear-gradient(#000,#000),${box};mask-composite:exclude,intersect`
      : `clip-path:none;mask-image:${box};mask-composite:intersect`;
  }
  return outside
    ? `clip-path:path(evenodd,"M0 0H${number(W)}V${number(H)}H0Z${roundedRect(x, y, w, h, region.radius)}");mask-image:none`
    : `clip-path:inset(${px(y)} ${px(W - x - w)} ${px(H - y - h)} ${px(x)} round ${px(region.radius)});mask-image:none`;
}

function backdrop(region: Region) {
  const filters = [
    ...(region.blur ? [`blur(${number(region.blur)}px)`] : []),
    ...(region.effect === "highlight" && region.dim
      ? [`brightness(${number(1 - region.dim)})`]
      : []),
  ];
  return filters.length ? filters.join(" ") : "none";
}

/** The declarations that draw a blur or highlight on its adjustment layer. */
export const regionLook = (
  region: Region,
  size: { width: number; height: number },
) =>
  `backdrop-filter:${backdrop(region)};${regionShape(region, size)};mask-size:100% 100%;mask-repeat:no-repeat`;

/** A blur or highlight drawn on one adjustment layer, as the editor drafts it. */
export const regionDraftRule = (
  id: string,
  region: Region,
  size: { width: number; height: number },
) => `${byId(id)}{${regionLook(region, size)}}`;

/** Sets every zoom aside, so the whole frame shows while a box is aimed. */
export const ZOOMS_ASIDE = "*{--cutroom-zoom:none!important}";

/** Whether a clip draws on screen at all. */
const shown = (clip: Clip, timeline: Pick<Timeline, "tracks">) =>
  clip.enabled &&
  !isAudioKind(clip.kind) &&
  timeline.tracks.find((track) => track.index === clip.track)?.enabled !==
    false;

/** One picture's zoom: its `translate` keyframes, which run from `first` frames into its element. */
export interface Zoom {
  keys: Key<Translate>[];
  first: number;
  /** Frames in one iteration of the animation. */
  length: number;
  /** The share of that iteration that runs before the element ends. */
  iterations: number;
}

/**
 * The frames whose zooms shape a picture: its element's, and for a split piece the rest of its own
 * zoom, so a zoom over a neighbouring piece cuts its curve short as it would on the whole clip.
 */
export function zoomReach(clip: Clip) {
  const span = elementSpan(clip);
  const window = !clip.adjustment && shownRegion(clip)?.zoomWindow;
  if (!window) return span;
  const start = clip.start - window.offset;
  return {
    start: Math.min(span.start, start),
    end: Math.max(span.end, start + window.duration),
  };
}

export function zoomSegment(source: Clip, region: Region, start: number) {
  const window = !source.adjustment && shownRegion(source)?.zoomWindow;
  if (!window) return { start, end: start + source.duration, region };
  return {
    start: start - window.offset,
    end: start - window.offset + window.duration,
    region: { ...region, in: window.in, out: window.out },
  };
}

/** Every picture a zoom magnifies, its own or an adjustment layer's above it, with its animation. */
export function regionZooms(
  timeline: Pick<Timeline, "clips" | "tracks">,
  size: { width: number; height: number },
): Map<Clip, Zoom> {
  const visible = timeline.clips.filter((clip) => shown(clip, timeline));
  const segmentsOf = new Map<Clip, Segment[]>();
  for (const source of visible) {
    const { region } = source;
    if (region?.effect !== "zoom" || region.box.width >= 1) continue;
    const range = zoomSegment(source, region, source.start);
    const targets = source.adjustment
      ? visible.filter((clip) => {
          const reach = zoomReach(clip);
          return (
            clip.track < source.track &&
            reach.start < range.end &&
            range.start < reach.end
          );
        })
      : [source];
    for (const target of targets) {
      const span = elementSpan(target);
      segmentsOf.set(target, [
        ...(segmentsOf.get(target) ?? []),
        {
          start: range.start - span.start,
          end: range.end - span.start,
          region: range.region,
        },
      ]);
    }
  }
  const zooms = new Map<Clip, Zoom>();
  for (const [target, segments] of segmentsOf) {
    // One animation per picture, over all its zooms, delayed to its first key: it may start
    // before the clip does, and its iterations stop at the clip's end, so it never lengthens the
    // composition. The fill mode draws the first key before the delay, so it is always unzoomed.
    const frames = piecewise(
      segments,
      [0, 0, 0] as Translate,
      (region) => zoomTranslate(region, size),
      mixTranslate,
      true,
    );
    const first = frames[0]!.frame;
    const keys = frames.map((key) => ({ ...key, frame: key.frame - first }));
    const length = keys.at(-1)!.frame || 1;
    const span = elementSpan(target);
    const iterations = Math.min(
      1,
      Math.max(0, (span.end - span.start - first) / length),
    );
    zooms.set(target, { keys, first, length, iterations });
  }
  return zooms;
}

/**
 * Where a zoom puts its picture at `local` seconds into the picture's element, as the browser runs
 * the stylesheet's animation and projects the picture through its parent's perspective: scaled by
 * `scale` about the top left of the frame, then moved by `x` and `y`. A crop of the box, scaled to
 * fill the frame, once a ramp completes.
 */
export function zoomAt(
  zoom: Zoom,
  local: number,
  fps: Fps,
  size: { width: number; height: number },
) {
  const duration = secondsOf(zoom.length, fps);
  // The fill mode is both: the first key holds before the delay, the last reached one after the end.
  const progress =
    Math.min(
      Math.max(local - secondsOf(zoom.first, fps), 0),
      duration * rounded(zoom.iterations),
    ) / duration;
  const [x, y, z] = valueAt(zoom, progress, mixTranslate);
  const scale = PERSPECTIVE / (PERSPECTIVE - z);
  return {
    scale,
    x: (size.width / 2) * (1 - scale) + scale * x,
    y: (size.height / 2) * (1 - scale) + scale * y,
  };
}

/** What an animation shows at `progress` through its `length` frames, from its keys as the stylesheet writes them. */
function valueAt<Value>(
  { keys, length }: { keys: Key<Value>[]; length: number },
  progress: number,
  mix: (from: Value, to: Value, progress: number) => Value,
) {
  const offset = (key: Key<Value>) => percent(key.frame, length) / 100;
  const after = keys.findIndex(
    (key, index) => index > 0 && offset(key) > progress,
  );
  const to = keys[after === -1 ? keys.length - 1 : after]!;
  const from = keys[Math.max(0, keys.indexOf(to) - 1)]!;
  const span = offset(to) - offset(from);
  const part = span > 0 ? (progress - offset(from)) / span : 1;
  const eased =
    from.timing === "linear"
      ? part
      : from.timing === "step"
        ? part >= 1
          ? 1
          : 0
        : cubicBezier(from.timing, part);
  return mix(from.value, to.value, eased);
}

const mixOpacity = (from: number, to: number, progress: number) =>
  from + (to - from) * progress;

/** The opacity keyframes of a blur or highlight that lasts `duration` frames, or null at full strength throughout. */
const regionFade = (region: Region, duration: number) =>
  region.in || region.out
    ? piecewise(
        [{ start: 0, end: duration, region }],
        0,
        () => 1,
        (from, to, progress) => rounded(mixOpacity(from, to, progress)),
      )
    : null;

/** The opacity of a blur or highlight at `frame` of its `duration` frames. */
export function regionOpacity(region: Region, duration: number, frame: number) {
  const keys = regionFade(region, duration);
  if (!keys) return 1;
  const length = keys.at(-1)!.frame || 1;
  return valueAt({ keys, length }, Math.min(1, frame / length), mixOpacity);
}

/**
 * The stylesheet that draws every region on the timeline, or null when it has none. Every value
 * in it is a number from a validated region, an ease's curve, or an escaped clip id.
 */
export function regionStyle(
  timeline: Pick<Timeline, "clips" | "tracks" | "fps">,
  size: { width: number; height: number },
): { css: string; clips: string[] } | null {
  const { clips, fps } = timeline;
  const visible = clips.filter((clip) => shown(clip, timeline));
  const rules: string[] = [];
  const animated: Clip[] = [];
  for (const source of visible) {
    const { region } = source;
    if (!region || region.effect === "zoom" || !source.adjustment) continue;
    const keys = regionFade(region, source.duration);
    const fade =
      keys &&
      keyframes(
        "cutroom-fade",
        keys.map((key) => ({ ...key, value: number(key.value) })),
        "opacity",
      );
    if (fade) rules.push(fade.rule);
    rules.push(
      `${byId(source.id)}{${regionLook(region, size)}${fade ? `;--cutroom-fade:${fade.name};--cutroom-fade-duration:${seconds(fade.length, fps)}` : ""}}`,
    );
    animated.push(source);
  }
  const zooms = regionZooms(timeline, size);
  for (const [target, { keys, first, length, iterations }] of zooms) {
    const zoom = keyframes(
      "cutroom-zoom",
      keys.map((key) => ({ ...key, value: cssTranslate(key.value) })),
      "translate",
    );
    rules.push(
      zoom.rule,
      `${byId(target.id)}{--cutroom-zoom:${zoom.name};--cutroom-zoom-duration:${seconds(length, fps)};--cutroom-zoom-delay:${seconds(first, fps)};--cutroom-zoom-iterations:${number(iterations)}}`,
    );
    animated.push(target);
  }
  if (!rules.length) return null;
  const ids = [...new Set(animated)].map((clip) => clip.id);
  const zoomed = [...zooms.keys()].map((clip) => byId(clip.id));
  const parent = `:has(> :is(${zoomed.join(",")}))`;
  const css = [
    `[${ADJUSTMENT_ATTRIBUTE}]{position:absolute;inset:0;pointer-events:none}`,
    ...(zoomed.length
      ? [`${parent}{perspective:${PERSPECTIVE}px;perspective-origin:50% 50%}`]
      : []),
    // Perspective makes its element a group of its own, so a blend inside it no longer reaches the
    // page colour unless the group paints that colour too.
    ...(zoomed.length && visible.some((clip) => clip.style?.blend)
      ? [`:where(${parent}){background-color:inherit}`]
      : []),
    ...(animated.length
      ? [
          // A clip's keyframes run first, as their own stylesheet lists them.
          `:where(${ids.map(byId).join(",")}){` +
            `animation-name:${KEYFRAME_ANIMATION.name},${REGION_ANIMATION.name};` +
            `animation-duration:${KEYFRAME_ANIMATION.duration},${REGION_ANIMATION.duration};` +
            `animation-delay:${KEYFRAME_ANIMATION.delay},${REGION_ANIMATION.delay};` +
            `animation-iteration-count:${KEYFRAME_ANIMATION.iterations},${REGION_ANIMATION.iterations};` +
            `animation-fill-mode:${KEYFRAME_ANIMATION.fill},${REGION_ANIMATION.fill};` +
            `animation-timing-function:${KEYFRAME_ANIMATION.timing},${REGION_ANIMATION.timing};` +
            `animation-composition:replace,${REGION_ANIMATION.composition}}`,
        ]
      : []),
    ...rules,
  ].join("\n");
  return { css, clips: ids };
}
