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

export function scenePartners(timeline: Pick<Timeline, "clips" | "sources">) {
  const groups = new Map<string, Record<Role, Clip[]>>();
  for (const clip of timeline.clips) {
    if (!clip.link) continue;
    const role = angleOf(timeline, clip)?.role;
    if (!role) continue;
    const group = groups.get(clip.link) ?? { camera: [], screen: [] };
    group[role].push(clip);
    groups.set(clip.link, group);
  }
  return (clip: Clip, role: Role) => {
    const group = clip.link && groups.get(clip.link);
    if (!group) return [];
    return group[role === "camera" ? "screen" : "camera"].filter(
      (other) =>
        other.start < clip.start + clip.duration &&
        clip.start < other.start + other.duration,
    );
  };
}

/**
 * The angle and scene each synced piece shows: its own scene, or its angle full frame when
 * the other linked angle doesn't overlap. Undefined for a clip without a scene or a role.
 */
export function shownScenes(timeline: Pick<Timeline, "clips" | "sources">) {
  const partners = scenePartners(timeline);
  return (clip: Clip) => {
    const angle = angleOf(timeline, clip);
    if (!clip.scene || !angle) return undefined;
    const scene = partners(clip, angle.role).length ? clip.scene : angle.role;
    return { ...angle, scene };
  };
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
  if (!frame || !timeline.sources || !timeline.clips.some((clip) => clip.scene))
    return timeline;
  const shown = shownScenes(timeline);
  let changed = false;
  const clips = timeline.clips.map((clip) => {
    const angle = shown(clip);
    if (!angle) return clip;
    const { role, head = DEFAULT_HEAD } = angle;
    const size = angle.size ?? sizes?.get(angle.src);
    if (!size) return clip;
    const placed = scenePlacement(angle.scene, role, head, size, frame);
    const next = { ...clip, ...placed };
    if (
      (Object.keys(placed) as (keyof Placement)[]).every(
        (key) => JSON.stringify(clip[key]) === JSON.stringify(next[key]),
      )
    )
      return clip;
    changed = true;
    return next;
  });
  return changed ? { ...timeline, clips } : timeline;
}
