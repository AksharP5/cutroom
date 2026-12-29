import { isAudioKind, KEYFRAME_PROPERTIES } from "../../shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  KeyframeEase,
  KeyframeProperty,
} from "../../shared/timeline/schema";
import { tracksOf, valueAt } from "../../shared/timeline/keyframes";
import { keyframeKey } from "./selection";
import type { KeyframeKey } from "./selection";

/** A selected picture can receive keyframes only at a frame it actually shows. */
export function keyframeTarget(
  clips: readonly Clip[],
  frame: number,
  preferred?: string | null,
) {
  const pictures = clips.filter(
    (clip) =>
      !isAudioKind(clip.kind) &&
      clip.start <= frame &&
      frame < clip.start + clip.duration,
  );
  return pictures.find((clip) => clip.id === preferred) ?? pictures[0];
}

/** The clip's keyframes these keys name, by property and then frame. */
export const pickKeyframes = (clip: Clip, keys: ReadonlySet<KeyframeKey>) =>
  KEYFRAME_PROPERTIES.flatMap((property) =>
    (tracksOf(clip)[property] ?? [])
      .filter(({ frame }) => keys.has(keyframeKey(property, frame)))
      .map(({ frame, value, ease }) => ({ property, frame, value, ease })),
  );

/** The keys of a property's keyframes inside the clip. */
export const keysOf = (clip: Clip, property: KeyframeProperty) =>
  (tracksOf(clip)[property] ?? [])
    .filter(({ frame }) => frame >= 0 && frame < clip.duration)
    .map(({ frame }) => keyframeKey(property, frame));

/**
 * Where Position takes a clip while it plays: its keyframes inside the clip, and where the clip
 * starts or ends between two of them, those spots. Empty when it has no two.
 */
export function positionPath(clip: Clip) {
  const track = tracksOf(clip).position ?? [];
  const last = clip.duration - 1;
  const spot = (frame: number) => ({
    frame,
    value: valueAt(clip, "position", frame),
    ease: track.findLast((keyframe) => keyframe.frame <= frame)!.ease,
    keyed: false,
  });
  const inside = track
    .filter(({ frame }) => frame >= 0 && frame <= last)
    .map((keyframe) => ({ ...keyframe, keyed: true }));
  const path = [
    ...(track.some(({ frame }) => frame < 0) && inside[0]?.frame !== 0
      ? [spot(0)]
      : []),
    ...inside,
    ...(track.some(({ frame }) => frame > last) &&
    track[0]!.frame < last &&
    inside.at(-1)?.frame !== last
      ? [spot(last)]
      : []),
  ];
  return path.length > 1 ? path : [];
}

/** The furthest these keyframes can move together towards `by`: inside the clip and off the keyframes that stay. */
export function keyframeShift(
  clip: Clip,
  keys: ReadonlySet<KeyframeKey>,
  by: number,
) {
  const moving = pickKeyframes(clip, keys);
  if (!moving.length) return 0;
  const frames = moving.map(({ frame }) => frame);
  const staying = new Set(
    KEYFRAME_PROPERTIES.flatMap((property) => keysOf(clip, property)).filter(
      (key) => !keys.has(key),
    ),
  );
  let shift = Math.max(
    0 - Math.min(...frames),
    Math.min(clip.duration - 1 - Math.max(...frames), by),
  );
  const back = shift > 0 ? -1 : 1;
  while (
    shift !== 0 &&
    moving.some(({ property, frame }) =>
      staying.has(keyframeKey(property, frame + shift)),
    )
  )
    shift += back;
  return shift;
}

/** Whether these keys hold a clip's whole path: every Position keyframe inside it, and two or more. */
export function isWholePath(clip: Clip, keys: ReadonlySet<KeyframeKey>) {
  const path = keysOf(clip, "position");
  return path.length > 1 && path.every((key) => keys.has(key));
}

type Point = Omit<
  Extract<CommandInput, { type: "setKeyframe" }>,
  "type" | "clipId"
>;
type Place = Pick<Point, "property" | "frame">;

/** One command per row keeps a selection of up to 1,000 keys per property in one edit. */
function rowsOf<T extends Place>(keys: readonly T[]) {
  const rows = new Map<KeyframeProperty, T[]>();
  for (const key of keys) {
    const row = rows.get(key.property);
    if (row) row.push(key);
    else rows.set(key.property, [key]);
  }
  return rows;
}

export function setKeyframes(
  clipId: string,
  keys: readonly Point[],
): CommandInput[] {
  return Array.from(rowsOf(keys), ([property, row]): CommandInput => {
    const points = row.map(({ property: _property, ...point }) => point);
    return points.length === 1
      ? { type: "setKeyframe", clipId, property, ...points[0]! }
      : { type: "setKeyframes", clipId, property, points };
  });
}

export const setKeyframeEase = (
  clipId: string,
  keys: readonly Place[],
  ease: KeyframeEase,
) =>
  setKeyframes(
    clipId,
    keys.map(({ property, frame }) => ({ property, frame, ease })),
  );

export function removeKeyframes(
  clipId: string,
  keys: readonly Place[],
): CommandInput[] {
  return Array.from(rowsOf(keys), ([property, row]): CommandInput =>
    row.length === 1
      ? { type: "removeKeyframe", clipId, property, frame: row[0]!.frame }
      : {
          type: "removeKeyframes",
          clipId,
          property,
          frames: row.map(({ frame }) => frame),
        },
  );
}

/** Every Position keyframe moved across the picture by one step, those a trim left outside the clip too. */
export const movePath = (
  clip: Clip,
  by: { x: number; y: number },
): CommandInput[] =>
  setKeyframes(
    clip.id,
    (tracksOf(clip).position ?? []).map(({ frame, value }) => ({
      property: "position",
      frame,
      value: { x: value.x + by.x, y: value.y + by.y },
    })),
  );

/** Move each row in one operation, so a key can land on a frame another one is leaving. */
export function moveKeyframes(
  clip: Clip,
  keys: ReadonlySet<KeyframeKey>,
  by: number,
): CommandInput[] {
  const picked = pickKeyframes(clip, keys).sort((a, b) =>
    by > 0 ? b.frame - a.frame : a.frame - b.frame,
  );
  return Array.from(rowsOf(picked), ([property, row]): CommandInput => {
    const clipId = clip.id;
    if (row.length === 1) {
      const frame = row[0]!.frame;
      return { type: "moveKeyframe", clipId, property, frame, to: frame + by };
    }
    return {
      type: "moveKeyframes",
      clipId,
      property,
      frames: row.map(({ frame }) => frame),
      by,
    };
  });
}
