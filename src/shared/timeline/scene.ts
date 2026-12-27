import type { Clip, Timeline } from "./schema";
import { TimelineError } from "./errors.ts";

export const SCENES = ["camera", "screen", "side", "inset", "half"] as const;
export type Scene = (typeof SCENES)[number];
type Steps = NonNullable<Clip["sceneSteps"]>;

function frozen({ enabled, x, y, scaleX, scaleY, crop }: Clip) {
  return { enabled, x, y, scaleX, scaleY, crop };
}

function values(clip: Clip): Steps {
  return clip.sceneSteps ?? [{ frame: 0, value: clip.scene ?? frozen(clip) }];
}

function valueAt(steps: Steps, local: number) {
  return (steps.findLast((step) => step.frame <= local) ?? steps[0]!).value;
}

export function sceneAt(clip: Clip, frame: number) {
  const value = clip.sceneSteps
    ? valueAt(clip.sceneSteps, frame - clip.start)
    : clip.scene;
  return typeof value === "string" ? value : undefined;
}

/** The scene of each stretch of a clip, in timeline frames; stretches released to a frozen placement have none. */
export function sceneSpans(clip: Clip) {
  const steps = values(clip);
  return steps.flatMap(({ frame, value }, i) => {
    const from = clip.start + Math.max(0, frame);
    const to =
      clip.start +
      Math.min(clip.duration, steps[i + 1]?.frame ?? clip.duration);
    return to > from && typeof value === "string"
      ? [{ from, to, scene: value }]
      : [];
  });
}

function compact(steps: Steps) {
  return steps.filter(
    ({ value }, i) =>
      !i || JSON.stringify(value) !== JSON.stringify(steps[i - 1]!.value),
  );
}

const neutral = { x: null, y: null, scaleX: null, scaleY: null, crop: null };
const NO_CROP = { top: 0, right: 0, bottom: 0, left: 0 };

function withValues(clip: Clip, values: Steps): Clip {
  const { scene: _, sceneSteps: __, ...rest } = clip;
  const sceneSteps = compact(values);
  const first = sceneSteps[0]!.value;
  if (sceneSteps.length === 1) {
    if (typeof first === "string") return { ...rest, scene: first };
    if (!clip.hasAudio || first.enabled === clip.enabled) {
      const { portraitLayout: _layout, ...free } = withoutCloseUp(rest);
      return { ...free, ...first };
    }
  }
  return {
    ...rest,
    ...neutral,
    enabled: !clip.hasAudio || clip.enabled,
    sceneSteps,
  };
}

/**
 * A clip no scene owns any more keeps the picture its layout gave it as ordinary motion the user
 * can edit: the placement itself, or Hold keyframes on position, scale and crop when it changes
 * inside the clip. A hidden angle is cropped away, as in a held layout, so its sound keeps playing.
 */
export function released(clip: Clip, frame: Size): Clip {
  const steps = clip.sceneSteps;
  if (!steps || steps.some(({ value }) => typeof value === "string"))
    return clip;
  const placements = compact([
    { frame: 0, value: valueAt(steps, 0) },
    ...steps.filter((s) => s.frame > 0 && s.frame < clip.duration),
  ]).flatMap(({ frame, value }) =>
    typeof value === "string" ? [] : [{ frame, value }],
  );
  const crop = (p: Placement) =>
    p.enabled ? (p.crop ?? null) : { ...NO_CROP, top: frame.height };
  const {
    sceneSteps: _,
    portraitLayout: _layout,
    ...rest
  } = withoutCloseUp(clip);
  if (placements.length === 1) {
    const only = placements[0]!.value;
    return { ...rest, ...only, enabled: rest.enabled, crop: crop(only) };
  }
  const keys = <V>(value: (p: Placement) => V) =>
    placements.map(({ frame, value: p }) => ({
      frame,
      value: value(p),
      ease: "hold" as const,
    }));
  return {
    ...rest,
    keyframes: {
      ...rest.keyframes,
      position: keys((p) => ({ x: p.x ?? 0, y: p.y ?? 0 })),
      scale: keys((p) => ({ x: p.scaleX ?? 1, y: p.scaleY ?? 1 })),
      crop: keys((p) => crop(p) ?? NO_CROP),
    },
  };
}

/** A uniform scene stays the scalar attribute older builds read. */
function held(steps: Steps): Pick<Clip, "scene" | "sceneSteps"> {
  const kept = compact(steps);
  const only = kept.length === 1 ? kept[0]!.value : undefined;
  return typeof only === "string"
    ? { scene: only, sceneSteps: undefined }
    : { scene: undefined, sceneSteps: kept };
}

export function windowScenes(
  clip: Clip,
  offset: number,
  end: number,
  split: boolean,
) {
  if (!clip.sceneSteps) return {};
  const steps = clip.sceneSteps;
  if (split && offset > 0)
    return held([
      { frame: 0, value: valueAt(steps, offset) },
      ...steps
        .filter((s) => s.frame > offset)
        .map((s) => ({ ...s, frame: s.frame - offset })),
    ]);
  const kept = steps
    .filter((s) => !split || s.frame < end)
    .map(({ frame, value }, i) => ({
      frame: i ? frame - offset : Math.min(0, frame - offset),
      value,
    }));
  return split ? held(kept) : { sceneSteps: kept };
}

/**
 * Moves each step to the first frame that samples the source moment it starts on. A step no frame
 * samples shares its frame with the next step, which then shows there.
 */
export function retimeScenes(
  steps: Steps,
  frameOf: (frame: number) => number,
): Steps {
  const moved = steps.map(({ frame, value }, i) => ({
    frame: i ? frameOf(frame) : Math.min(0, frameOf(frame)),
    value,
  }));
  return moved.filter(
    ({ frame }, i) => i === moved.length - 1 || frame < moved[i + 1]!.frame,
  );
}

export function joinScenes(left: Clip, right: Clip) {
  if (!left.sceneSteps && !right.sceneSteps) return {};
  const offset = right.start - left.start;
  const joined = held([
    ...values(left).filter((s) => s.frame < offset),
    { frame: offset, value: valueAt(values(right), 0) },
    ...values(right)
      .filter((s) => s.frame > 0)
      .map((s) => ({ ...s, frame: s.frame + offset })),
  ]);
  return joined.sceneSteps
    ? { ...joined, ...neutral, enabled: !left.hasAudio || left.enabled }
    : joined;
}

export function sceneRuns(
  timeline: Pick<Timeline, "clips" | "sources">,
  frame: Size,
  sizes?: ReadonlyMap<string, Size>,
) {
  const partners = scenePartners(timeline);
  return (clip: Clip) => {
    const angle = angleOf(timeline, clip);
    const size = angle && (angle.size ?? sizes?.get(angle.src));
    const others = angle ? partners(clip, angle.role) : [];
    const steps = values(clip);
    const boundaries = new Set([
      0,
      ...steps.map((s) => s.frame),
      ...others
        .flatMap((c) => [
          c.start - clip.start,
          c.start + c.duration - clip.start,
        ])
        .filter((f) => f > 0 && f < clip.duration),
    ]);
    return [...boundaries]
      .sort((a, b) => a - b)
      .map((local) => {
        const value = valueAt(steps, local);
        if (typeof value !== "string")
          return { frame: local, value, placement: value };
        if (!angle || !size)
          throw new TimelineError(
            "unsupported",
            "Measure the camera and screen before changing their layout.",
          );
        const at = clip.start + local;
        const effective = others.some(
          (c) => c.start <= at && at < c.start + c.duration,
        )
          ? value
          : angle.role;
        const placement = scenePlacement(
          effective,
          angle.role,
          angle.head ?? (clip.cameraCloseUp ? DEFAULT_HEAD : undefined),
          size,
          frame,
          !!clip.portraitLayout,
        );
        return {
          frame: local,
          value,
          placement: {
            enabled: placement.enabled,
            x: placement.x ?? null,
            y: placement.y ?? null,
            scaleX: placement.scaleX ?? null,
            scaleY: placement.scaleY ?? null,
            crop: placement.crop ?? null,
          },
        };
      });
  };
}

function asHeld(clip: Clip): Clip {
  const { scene, ...rest } = clip;
  return {
    ...rest,
    ...neutral,
    enabled: !clip.hasAudio || clip.enabled,
    sceneSteps: [{ frame: 0, value: scene! }],
  };
}

/**
 * A scalar scene that cannot be written as one placement: the other angle covers only part of
 * the clip, or the clip's own sound would be switched with its picture.
 */
export function holdIfNeeded(
  clip: Clip,
  timeline: Pick<Timeline, "clips" | "sources">,
  partners: ReturnType<typeof scenePartners>,
): Clip {
  const angle = angleOf(timeline, clip);
  if (!clip.scene || !angle) return clip;
  const others = partners(clip, angle.role);
  const end = clip.start + clip.duration;
  const partial =
    others.length > 0 &&
    !others.some((c) => c.start <= clip.start && c.start + c.duration >= end);
  const shown = others.length ? clip.scene : angle.role;
  return partial ||
    (clip.hasAudio && (!clip.enabled || !SCENE_LAYOUT[shown][angle.role]))
    ? asHeld(clip)
    : clip;
}

export function paintScene(
  clip: Clip,
  from: number,
  to: number,
  scene: Scene | null,
  runs: ReturnType<typeof sceneRuns> | undefined,
  frame: Size | undefined,
): Clip {
  if (!scene && !clip.scene && !clip.sceneSteps) return clip;
  const start = Math.max(0, from - clip.start);
  const end = Math.min(clip.duration, to - clip.start);
  // A partial edit on an old portrait clip must not reframe the untouched part.
  if (
    scene &&
    frame &&
    portrait(frame) &&
    ((!clip.scene && !clip.sceneSteps) || (!start && end === clip.duration))
  )
    clip = { ...clip, portraitLayout: true };
  if (!clip.sceneSteps && !start && end === clip.duration) {
    const { scene: _, ...rest } = withoutCloseUp(clip);
    if (scene) return { ...rest, scene };
    const { portraitLayout: _layout, ...free } = rest;
    return free;
  }
  const steps = values(clip);
  const changes: Steps = [];
  if (scene) changes.push({ frame: start, value: scene });
  else {
    if (!runs)
      throw new TimelineError(
        "unsupported",
        "A frame size is required to release a layout.",
      );
    const placed = runs(clip);
    changes.push({
      frame: start,
      value: placed.findLast((s) => s.frame <= start)!.placement,
    });
    for (const run of placed)
      if (run.frame > start && run.frame < end)
        changes.push({ frame: run.frame, value: run.placement });
  }
  return withValues(
    scene && !start && end === clip.duration ? withoutCloseUp(clip) : clip,
    [
      ...steps.filter((s) => s.frame < start),
      ...changes,
      ...(end < clip.duration || steps.some((s) => s.frame >= end)
        ? [{ frame: end, value: valueAt(steps, end) }]
        : []),
      ...steps.filter((s) => s.frame > end),
    ],
  );
}
export const SCENE_NAMES: Record<Scene, string> = {
  camera: "Camera",
  screen: "Screen",
  side: "Side by side",
  inset: "Inset",
  half: "Camera half",
};
/** A scene's name on a frame of this shape: a portrait frame stacks the two angles. */
export const sceneName = (scene: Scene, frame: Size | undefined) =>
  scene === "side" && frame && portrait(frame)
    ? "Screen above camera"
    : SCENE_NAMES[scene];
export type Role = "camera" | "screen";
type Size = { width: number; height: number };
/** A rectangle as fractions of the frame or of a source picture. */
export type Box = { x: number; y: number; width: number; height: number };

/** Head and headphones in a camera's picture until its source sets its own. */
export const DEFAULT_HEAD: Box = { x: 0.33, y: 0.1, width: 0.34, height: 0.65 };

const FULL: Box = { x: 0, y: 0, width: 1, height: 1 };
/** The camera's half of a portrait frame. */
export const STACKED_CAMERA: Box = { x: 0, y: 0.5, width: 1, height: 0.5 };

const portrait = (frame: Size) => frame.height > frame.width;

/**
 * Where each angle of a scene sits, as fractions of the frame; null hides it. At 1920 by 1080,
 * Inset is a 480 by 360 box 40 px in from the right and bottom edges.
 */
export const SCENE_LAYOUT: Record<Scene, Record<Role, Box | null>> = {
  camera: { camera: FULL, screen: null },
  screen: { camera: null, screen: FULL },
  side: {
    camera: { x: 2 / 3, y: 0, width: 1 / 3, height: 1 },
    screen: { x: 0, y: 0, width: 2 / 3, height: 1 },
  },
  inset: {
    camera: {
      x: 1400 / 1920,
      y: 680 / 1080,
      width: 480 / 1920,
      height: 360 / 1080,
    },
    screen: FULL,
  },
  half: { camera: { x: 0.5, y: 0, width: 0.5, height: 1 }, screen: null },
};

/**
 * The scenes a portrait frame lays out its own way. The camera has the bottom half, and the screen
 * rests on it, which leaves the space over a wide capture at the top for captions and titles.
 */
const PORTRAIT_LAYOUT: Partial<typeof SCENE_LAYOUT> = {
  side: { camera: STACKED_CAMERA, screen: { ...FULL, height: 0.5 } },
  inset: {
    camera: {
      x: 560 / 1080,
      y: 1020 / 1920,
      width: 480 / 1080,
      height: 360 / 1920,
    },
    screen: FULL,
  },
  half: { camera: STACKED_CAMERA, screen: null },
};

export const portraitScene = (scene: Scene | null, frame?: Size) =>
  !!(scene && frame && portrait(frame) && PORTRAIT_LAYOUT[scene]);

export const sceneLayout = (scene: Scene, upright: boolean) =>
  (upright && PORTRAIT_LAYOUT[scene]) || SCENE_LAYOUT[scene];

/** The head box keeps this much room around it when the camera is raised toward 1:1. */
const HEAD_ROOM = 1.1;

/** The decimals a scene saves its scale, and its position and crop in pixels, to. */
export const SCALE_DECIMALS = 4;
export const PIXEL_DECIMALS = 2;

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const round = (value: number, decimals: number) =>
  Number(value.toFixed(decimals)) + 0;

export type Placement = Pick<Clip, "enabled"> &
  Partial<Pick<Clip, "x" | "y" | "scaleX" | "scaleY" | "crop">>;

/**
 * The clip fields that show one angle of a scene. A video element fills the frame and fits its
 * source inside it; crop trims the element's own box, scale is about its centre and x and y move
 * it after. The screen fits its box whole, centred. The camera covers its box, raised toward one
 * source pixel per frame pixel while the head box with room to spare still fits, and centred on
 * the head as far as the box stays covered. A hidden angle only turns off.
 */
export function scenePlacement(
  scene: Scene,
  role: Role,
  head: Box | undefined,
  source: Size,
  frame: Size,
  upright = portrait(frame),
): Placement {
  const box = sceneLayout(scene, upright)[role];
  if (!box) return { enabled: false };
  // A full-frame camera without a chosen subject needs no push-in, even on a smaller timeline.
  head ??= scene === "camera" ? FULL : DEFAULT_HEAD;
  const fit = Math.min(
    frame.width / source.width,
    frame.height / source.height,
  );
  // Few sources fit an upright frame on whole pixels, so it takes the ones the browser rounds to.
  const fitted = (length: number, frameLength: number) =>
    upright
      ? frameLength - 2 * Math.round((frameLength - length * fit) / 2)
      : length * fit;
  const picture = {
    width: fitted(source.width, frame.width),
    height: fitted(source.height, frame.height),
  };
  const target = {
    x: box.x * frame.width,
    y: box.y * frame.height,
    width: box.width * frame.width,
    height: box.height * frame.height,
  };
  const widthRatio = target.width / picture.width;
  const heightRatio = target.height / picture.height;
  const scale = round(
    role === "screen"
      ? Math.min(widthRatio, heightRatio)
      : Math.max(
          Math.max(widthRatio, heightRatio),
          // Over a portrait frame's bottom half, the camera's whole height already shows it large.
          box === STACKED_CAMERA
            ? 0
            : Math.min(
                1 / fit,
                widthRatio / (head.width * HEAD_ROOM),
                heightRatio / (head.height * HEAD_ROOM),
              ),
        ),
    SCALE_DECIMALS,
  );
  const axis = (
    start: number,
    length: number,
    frameLength: number,
    pictureLength: number,
    sourceLength: number,
    focus: number,
  ) => {
    const middle = frameLength / 2;
    const pictureStart = (frameLength - pictureLength) / 2;
    const scaled = (point: number) => scale * (point - middle);
    const centred =
      start +
      length / 2 -
      middle -
      scaled(pictureStart + focus * pictureLength);
    if (role === "screen") {
      const offset = round(centred, PIXEL_DECIMALS);
      const letterbox = round(pictureStart, PIXEL_DECIMALS);
      return { offset: offset || null, before: letterbox, after: letterbox };
    }
    // The camera's picture keeps its edges outside the box, so the crop is the box itself.
    const offset = round(
      Math.min(
        start - middle - scaled(pictureStart),
        Math.max(
          start + length - middle - scaled(pictureStart + pictureLength),
          centred,
        ),
      ),
      PIXEL_DECIMALS,
    );
    const local = (point: number) => middle + (point - offset - middle) / scale;
    if (upright && start + length === frameLength) {
      // A crop on whole pixels of both the picture and its source exports from the source. An edge
      // on the frame's own edge may crop past it, where nothing shows.
      const step = pictureLength / gcd(pictureLength, sourceLength);
      const inside = (length: number) =>
        pictureStart +
        Math.max(0, Math.floor((length - pictureStart) / step + 0.01) * step);
      const before = inside(local(start));
      const placed = start
        ? round(start - middle - scaled(before), PIXEL_DECIMALS)
        : offset;
      // Phone dimensions can share only one or two whole-pixel steps with the fitted picture.
      // Keep the intended framing when snapping the divider would move the subject.
      if (Math.abs(placed - offset) <= 1) {
        const end = middle + (frameLength - placed - middle) / scale;
        return {
          offset: placed || null,
          before,
          after: inside(frameLength - end),
        };
      }
    }
    return {
      offset: offset || null,
      before: round(Math.max(0, local(start)), PIXEL_DECIMALS),
      after: round(
        Math.max(0, frameLength - local(start + length)),
        PIXEL_DECIMALS,
      ),
    };
  };
  const focus =
    role === "screen"
      ? { x: 0.5, y: 0.5 }
      : { x: head.x + head.width / 2, y: head.y + head.height / 2 };
  const x = axis(
    target.x,
    target.width,
    frame.width,
    picture.width,
    source.width,
    focus.x,
  );
  const height = picture.height * scale;
  // The screen of a stacked pair rests on the camera under it.
  const rests = role === "screen" && scene === "side" && upright;
  const y = axis(
    rests ? target.y + target.height - height : target.y,
    rests ? height : target.height,
    frame.height,
    picture.height,
    source.height,
    focus.y,
  );
  const crop = {
    top: y.before,
    right: x.after,
    bottom: y.after,
    left: x.before,
  };
  return {
    enabled: true,
    x: x.offset,
    y: y.offset,
    scaleX: scale === 1 ? null : scale,
    scaleY: scale === 1 ? null : scale,
    crop: Object.values(crop).some(Boolean) ? crop : null,
  };
}

/** A video clip's source with its file name, when the source is the camera or the screen. */
export function angleOf(
  { sources }: Pick<Timeline, "sources">,
  { kind, src }: Pick<Clip, "kind" | "src">,
) {
  if (kind !== "video" || src === null) return undefined;
  const source = sources?.[src];
  return source?.role && { ...source, src, role: source.role };
}

type RoleIntervalIndex = {
  clips: Clip[];
  sorted?: { clips: Clip[]; maxEnd: number[] };
};

function indexRoleGroups(timeline: Pick<Timeline, "clips" | "sources">) {
  const { sources } = timeline;
  const groups = new Map<string, Record<Role, RoleIntervalIndex>>();
  if (!sources) return groups;
  for (const clip of timeline.clips) {
    if (!clip.link || clip.kind !== "video" || clip.src === null) continue;
    const role = sources[clip.src]?.role;
    if (!role) continue;
    let group = groups.get(clip.link);
    if (!group) {
      group = { camera: { clips: [] }, screen: { clips: [] } };
      groups.set(clip.link, group);
    }
    group[role].clips.push(clip);
  }
  return groups;
}

function hasOverlap(index: RoleIntervalIndex, start: number, end: number) {
  const { clips } = index;
  const len = clips.length;
  if (len === 0) return false;
  if (len <= 8) {
    for (let i = 0; i < len; i++) {
      const other = clips[i]!;
      if (other.start < end && start < other.start + other.duration)
        return true;
    }
    return false;
  }
  let sorted = index.sorted;
  if (!sorted) {
    const ordered = clips.toSorted((a, b) => a.start - b.start);
    const maxEnd = new Array<number>(len);
    let running = -Infinity;
    for (let i = 0; i < len; i++) {
      const item = ordered[i]!;
      const itemEnd = item.start + item.duration;
      if (itemEnd > running) running = itemEnd;
      maxEnd[i] = running;
    }
    sorted = { clips: ordered, maxEnd };
    index.sorted = sorted;
  }
  // Last clip starting before `end`; any overlap must lie at or before it.
  let low = 0;
  let high = len;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted.clips[mid]!.start < end) low = mid + 1;
    else high = mid;
  }
  return low > 0 && sorted.maxEnd[low - 1]! > start;
}

export function scenePartners(timeline: Pick<Timeline, "clips" | "sources">) {
  const groups = indexRoleGroups(timeline);
  return (clip: Clip, role: Role) => {
    const group = clip.link && groups.get(clip.link);
    if (!group) return [];
    const end = clip.start + clip.duration;
    return group[role === "camera" ? "screen" : "camera"].clips.filter(
      (other) => other.start < end && clip.start < other.start + other.duration,
    );
  };
}

/** Each stretch of a synced clip's scenes as it shows: the angle alone, full frame, where its partner is missing. */
export function shownScenes(timeline: Pick<Timeline, "clips" | "sources">) {
  const groups = indexRoleGroups(timeline);
  return (clip: Clip) => {
    const angle = angleOf(timeline, clip);
    if (!angle) return [];
    const group = clip.link ? groups.get(clip.link) : undefined;
    const otherRole: Role = angle.role === "camera" ? "screen" : "camera";
    return sceneSpans(clip).map(({ from, to, scene }) => ({
      ...angle,
      from,
      to,
      scene:
        group && hasOverlap(group[otherRole], from, to) ? scene : angle.role,
    }));
  };
}

/** A layout this short beside a cut is a flash, not a shot someone meant. */
const FLASH_FRAMES = 3;

/**
 * Layouts that show for a few frames between a cut and a scene change that misses it, on the camera,
 * whose screen changes with it. `cut` is the frame the change belongs on.
 */
export function sceneFlashes(timeline: Pick<Timeline, "clips" | "sources">) {
  const shown = shownScenes(timeline);
  return timeline.clips.flatMap((clip) => {
    const spans = clip.sceneSteps ? shown(clip) : [];
    return [
      { span: spans[0], next: spans[1], cut: clip.start },
      {
        span: spans.at(-1),
        next: spans.at(-2),
        cut: clip.start + clip.duration,
      },
    ].flatMap(({ span, next, cut }) =>
      span?.role === "camera" &&
      next &&
      span.scene !== next.scene &&
      (span.from === cut || span.to === cut) &&
      span.to - span.from <= FLASH_FRAMES
        ? [{ clip, scene: span.scene, from: span.from, to: span.to, cut }]
        : [],
    );
  });
}

export function samePlacement(clip: Placement, placed: Placement): boolean {
  if (clip.enabled !== placed.enabled) return false;
  if (!placed.enabled) return true;
  if (
    clip.x !== placed.x ||
    clip.y !== placed.y ||
    clip.scaleX !== placed.scaleX ||
    clip.scaleY !== placed.scaleY
  )
    return false;
  const a = clip.crop ?? null;
  const b = placed.crop ?? null;
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.top === b.top &&
    a.right === b.right &&
    a.bottom === b.bottom &&
    a.left === b.left
  );
}

/** A file's old automatic Camera placement, only when visibly different from today's. */
export function cameraCloseUps(
  sources: Timeline["sources"],
  frame: Size,
  measured?: ReadonlyMap<string, Size>,
) {
  const byFile = new Map<string, Placement | null>();
  return (src: string | null, upright = false) => {
    if (!src) return;
    const key = upright ? `portrait\0${src}` : src;
    const known = byFile.get(key);
    if (known !== undefined) return known;
    const source = sources?.[src];
    if (source?.role !== "camera" || source.head) return;
    const size = source.size ?? measured?.get(src);
    if (!size) return;
    const close = scenePlacement(
      "camera",
      "camera",
      DEFAULT_HEAD,
      size,
      frame,
      upright,
    );
    const wide = scenePlacement(
      "camera",
      "camera",
      undefined,
      size,
      frame,
      upright,
    );
    const placement = samePlacement(close, wide) ? null : close;
    byFile.set(key, placement);
    return placement;
  };
}

function withoutCloseUp(clip: Clip): Clip {
  if (!clip.cameraCloseUp) return clip;
  const { cameraCloseUp: _, ...rest } = clip;
  return rest;
}

/** Setting or resetting a head box replaces the framing of every Camera shot from that source. */
export function resetCameraFraming(clips: Clip[], src: string) {
  return clips.some((clip) => clip.cameraCloseUp && clip.src === src)
    ? clips.map((clip) => (clip.src === src ? withoutCloseUp(clip) : clip))
    : clips;
}

/**
 * Writes every scene's fields into its clips. A piece without an overlapping linked angle
 * shows the angle it has, full frame. A source's stored size wins over `sizes`, measured by the
 * caller; clips whose size is unknown either way are left as they are. Given the timeline `before`
 * an edit, a Side by side camera the edit left alone can keep a crop edited in source.
 */
export function placeScenes(
  timeline: Timeline,
  frame?: Size,
  sizes?: ReadonlyMap<string, Size>,
  before?: Timeline,
  previousFrame?: Size,
): Timeline {
  const { sources, clips } = timeline;
  if (!frame) return timeline;
  let hasScene = false;
  for (let i = 0; i < clips.length; i++) {
    if (clips[i]!.scene || clips[i]!.sceneSteps) {
      hasScene = true;
      break;
    }
  }
  if (!hasScene) return timeline;
  const partners = scenePartners(timeline);
  const placements = new Map<string, Placement>();
  const closeUp = cameraCloseUps(sources, frame, sizes);
  let runs: ReturnType<typeof sceneRuns> | undefined;
  // A layout that shows an angle hidden with its own sound keeps that sound off by muting it.
  const shown = (clip: Clip): Clip =>
    clip.hasAudio &&
    !clip.enabled &&
    (runs ??= sceneRuns(timeline, frame, sizes))(clip).some(
      ({ placement }) => placement.enabled,
    )
      ? { ...clip, enabled: true, audioMuted: true }
      : clip;
  let untouched: Set<Clip> | undefined;
  /**
   * A Side by side camera this edit left alone keeps a crop edited in source while everything
   * else about the pair is still the layout's: its own position and scale, and each screen beside
   * it placed exactly as Side places it. A camera's preset crop follows from its position, scale,
   * box and the frame, so a stale frame or layout would show in the screen's placement.
   */
  const keepsCrop = (clip: Clip, placed: Placement, others: Clip[]) =>
    !!before &&
    samePlacement({ ...clip, crop: placed.crop }, placed) &&
    others.every((other) => {
      const size =
        other.src === null
          ? undefined
          : (sources?.[other.src]?.size ?? sizes?.get(other.src));
      return (
        other.scene === "side" &&
        !other.sceneSteps &&
        !!size &&
        samePlacement(
          other,
          scenePlacement(
            "side",
            "screen",
            DEFAULT_HEAD,
            size,
            frame,
            !!other.portraitLayout,
          ),
        )
      );
    }) &&
    (untouched ??= new Set(before.clips)).has(clip);
  let nextClips: Clip[] | undefined;
  const replace = (i: number, clip: Clip) => {
    if (!nextClips) nextClips = clips.slice();
    nextClips[i] = clip;
  };
  for (let i = 0; i < clips.length; i++) {
    let clip = clips[i]!;
    if (
      previousFrame &&
      portrait(previousFrame) !== portrait(frame) &&
      (clip.scene || clip.sceneSteps)
    ) {
      const { portraitLayout: _, ...rest } = clip;
      clip = portrait(frame) ? { ...rest, portraitLayout: true } : rest;
      replace(i, clip);
    }
    // A split or trim can leave only the other layouts on a piece. The close-up belongs
    // to the saved picture, so it must not follow a piece that no longer shows it.
    if (clip.cameraCloseUp) {
      const close = closeUp(clip.src, clip.portraitLayout);
      if (
        !close ||
        (clip.scene !== "camera" &&
          !(runs ??= sceneRuns(timeline, frame, sizes))(clip).some(
            ({ frame: local, value, placement }) =>
              local >= 0 &&
              local < clip.duration &&
              typeof value === "string" &&
              samePlacement(placement, close),
          ))
      ) {
        clip = withoutCloseUp(clip);
        replace(i, clip);
      }
    }
    // A layout held as one scene goes back to the scene itself once nothing needs it held.
    const kept = clip.sceneSteps && compact(clip.sceneSteps);
    const only =
      kept?.length === 1 && typeof kept[0]!.value === "string"
        ? kept[0]!.value
        : undefined;
    if (clip.sceneSteps && !only) {
      const free = released(shown(clip), frame);
      if (free !== clip) replace(i, free);
      continue;
    }
    const sceneOf = only ?? clip.scene;
    if (!sceneOf || clip.kind !== "video" || clip.src === null) continue;
    const source = sources?.[clip.src];
    const role = source?.role;
    if (!role) continue;
    const size = source.size ?? sizes?.get(clip.src);
    if (!size) continue;
    const others = partners(clip, role);
    const scene = others.length ? sceneOf : role;
    const end = clip.start + clip.duration;
    // Where the other angle covers only part of the clip, the angle shown alone fills the frame
    // there, and a scene never turns sound off: both are drawn by a held layout.
    if (
      (others.length &&
        !others.some(
          (c) => c.start <= clip.start && c.start + c.duration >= end,
        )) ||
      (clip.hasAudio && clip.enabled && !SCENE_LAYOUT[scene][role])
    ) {
      if (!only) replace(i, asHeld(clip));
      continue;
    }
    const { sceneSteps: _, ...rest } = clip;
    const scalar = only ? { ...rest, scene: only } : clip;
    const cacheKey = `${scene}\0${clip.portraitLayout ?? false}\0${clip.src}`;
    let placed =
      clip.cameraCloseUp && scene === "camera"
        ? closeUp(clip.src, clip.portraitLayout)
        : placements.get(cacheKey);
    if (!placed) {
      placed = scenePlacement(
        scene,
        role,
        source.head,
        size,
        frame,
        !!clip.portraitLayout,
      );
      placements.set(cacheKey, placed);
    }
    if (!only && samePlacement(clip, placed)) continue;
    if (
      !only &&
      role === "camera" &&
      scene === "side" &&
      keepsCrop(clip, placed, others)
    )
      continue;
    replace(i, {
      ...scalar,
      ...placed,
      ...(clip.hasAudio &&
        !clip.enabled &&
        placed.enabled && { audioMuted: true as const }),
    });
  }
  return nextClips ? { ...timeline, clips: nextClips } : timeline;
}
