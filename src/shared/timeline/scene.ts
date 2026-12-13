import type { Clip, Timeline } from "./schema";

export const SCENES = ["camera", "screen", "side", "inset", "half"] as const;
export type Scene = (typeof SCENES)[number];
export const SCENE_NAMES: Record<Scene, string> = {
  camera: "Camera",
  screen: "Screen",
  side: "Side by side",
  inset: "Inset",
  half: "Camera half",
};
export type Role = "camera" | "screen";
type Size = { width: number; height: number };
/** A rectangle as fractions of the frame or of a source picture. */
export type Box = { x: number; y: number; width: number; height: number };

/** Head and headphones in a camera's picture until its source sets its own. */
export const DEFAULT_HEAD: Box = { x: 0.33, y: 0.1, width: 0.34, height: 0.65 };

const FULL: Box = { x: 0, y: 0, width: 1, height: 1 };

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

/** The head box keeps this much room around it when the camera is raised toward 1:1. */
const HEAD_ROOM = 1.1;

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
  head: Box,
  source: Size,
  frame: Size,
): Placement {
  const box = SCENE_LAYOUT[scene][role];
  if (!box) return { enabled: false };
  const fit = Math.min(
    frame.width / source.width,
    frame.height / source.height,
  );
  const picture = { width: source.width * fit, height: source.height * fit };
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
          Math.min(
            1 / fit,
            widthRatio / (head.width * HEAD_ROOM),
            heightRatio / (head.height * HEAD_ROOM),
          ),
        ),
    4,
  );
  const axis = (
    start: number,
    length: number,
    frameLength: number,
    pictureLength: number,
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
      const offset = round(centred, 2);
      const letterbox = round(pictureStart, 2);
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
      2,
    );
    const local = (point: number) => middle + (point - offset - middle) / scale;
    return {
      offset: offset || null,
      before: round(Math.max(0, local(start)), 2),
      after: round(Math.max(0, frameLength - local(start + length)), 2),
    };
  };
  const focus =
    role === "screen"
      ? { x: 0.5, y: 0.5 }
      : { x: head.x + head.width / 2, y: head.y + head.height / 2 };
  const x = axis(target.x, target.width, frame.width, picture.width, focus.x);
  const y = axis(
    target.y,
    target.height,
    frame.height,
    picture.height,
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

/**
 * The angle and scene each synced piece shows: its own scene, or its angle full frame when
 * the other linked angle doesn't overlap. Undefined for a clip without a scene or a role.
 */
export function shownScenes(timeline: Pick<Timeline, "clips" | "sources">) {
  const groups = indexRoleGroups(timeline);
  return (clip: Clip) => {
    const angle = angleOf(timeline, clip);
    if (!clip.scene || !angle) return undefined;
    const group = clip.link ? groups.get(clip.link) : undefined;
    const otherRole: Role = angle.role === "camera" ? "screen" : "camera";
    const scene =
      group &&
      hasOverlap(group[otherRole], clip.start, clip.start + clip.duration)
        ? clip.scene
        : angle.role;
    return { ...angle, scene };
  };
}

function samePlacement(clip: Clip, placed: Placement): boolean {
  if (clip.enabled !== placed.enabled) return false;
  if (!placed.enabled) return true;
  if (
    clip.x !== placed.x ||
    clip.y !== placed.y ||
    clip.scaleX !== placed.scaleX ||
    clip.scaleY !== placed.scaleY
  )
    return false;
  const a = clip.crop;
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

/**
 * Writes every scene's fields into its clips. A piece without an overlapping linked angle
 * shows the angle it has, full frame. A source's stored size wins over `sizes`, measured by the
 * caller; clips whose size is unknown either way are left as they are.
 */
export function placeScenes(
  timeline: Timeline,
  frame?: Size,
  sizes?: ReadonlyMap<string, Size>,
): Timeline {
  const { sources, clips } = timeline;
  if (!frame || !sources) return timeline;
  let hasScene = false;
  for (let i = 0; i < clips.length; i++) {
    if (clips[i]!.scene) {
      hasScene = true;
      break;
    }
  }
  if (!hasScene) return timeline;
  const groups = indexRoleGroups(timeline);
  const placements = new Map<string, Placement>();
  let nextClips: Clip[] | undefined;
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    if (!clip.scene || clip.kind !== "video" || clip.src === null) continue;
    const source = sources[clip.src];
    const role = source?.role;
    if (!role) continue;
    const size = source.size ?? sizes?.get(clip.src);
    if (!size) continue;
    const group = clip.link ? groups.get(clip.link) : undefined;
    const otherRole: Role = role === "camera" ? "screen" : "camera";
    const scene =
      group &&
      hasOverlap(group[otherRole], clip.start, clip.start + clip.duration)
        ? clip.scene
        : role;
    const cacheKey = `${scene}\0${clip.src}`;
    let placed = placements.get(cacheKey);
    if (!placed) {
      placed = scenePlacement(
        scene,
        role,
        source.head ?? DEFAULT_HEAD,
        size,
        frame,
      );
      placements.set(cacheKey, placed);
    }
    if (samePlacement(clip, placed)) continue;
    if (!nextClips) nextClips = clips.slice();
    nextClips[i] = { ...clip, ...placed };
  }
  return nextClips ? { ...timeline, clips: nextClips } : timeline;
}
