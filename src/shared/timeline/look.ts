import type { Grade, GradeEdit } from "./grade.ts";
import type { Clip, CommandInput, Timeline } from "./schema.ts";

/**
 * The timeline's look is written as an adjustment layer the parser lifts out of clips and tracks:
 * this marker finds it, and the writer keeps it above every track for the timeline's whole length.
 */
export const LOOK_ATTRIBUTE = "data-cutroom-look";
export const LOOK_ID = "cutroom-look";

/** The look's track index: above every track, so it grades titles too. */
export const lookTrack = (timeline: Pick<Timeline, "tracks" | "clips">) =>
  Math.max(
    -1,
    ...timeline.tracks.map(({ index }) => index),
    ...timeline.clips.map(({ track }) => track),
  ) + 1;

/**
 * Whether an adjustment layer can become the look: its grade is all it does, and the timeline has
 * no look yet. To replace a look, reset it first.
 */
export const canBecomeLook = (timeline: Timeline, clip: Clip) =>
  clip.adjustment &&
  clip.id !== LOOK_ID &&
  !!clip.grade &&
  !clip.region &&
  (clip.opacity ?? 1) === 1 &&
  !clip.keyframes &&
  !clip.fadeIn &&
  !clip.fadeOut &&
  !clip.pictureFadeIn &&
  !clip.pictureFadeOut &&
  !clip.transitionIn &&
  !clip.transitionOut &&
  clip.enabled &&
  !timeline.look;

/**
 * The layer's grade becomes the look, which covers the whole timeline, and the layer goes, with
 * its track when nothing else is on it. One batch, so one undo step brings all of it back.
 */
export function layerToLook(timeline: Timeline, clip: Clip): CommandInput[] {
  const alone = !timeline.clips.some(
    (other) => other.id !== clip.id && other.track === clip.track,
  );
  return [
    { type: "setLook", grade: clip.grade },
    { type: "remove", clipIds: [clip.id], ripple: false },
    ...(alone ? [{ type: "removeTrack" as const, index: clip.track }] : []),
  ];
}

/** The look as the adjustment layer it renders as, for code that grades adjustment layers. */
export const lookLayer = (timeline: Timeline): Clip | null =>
  timeline.look ? lookClip(timeline) : null;

/** The look's layer, ungraded when the timeline has no look yet, for the controls that set one. */
export function lookClip(timeline: Timeline): Clip {
  return {
    id: LOOK_ID,
    kind: "element",
    track: lookTrack(timeline),
    start: 0,
    duration: timeline.duration,
    mediaStart: null,
    playbackRate: 1,
    src: null,
    sourceDuration: null,
    hasAudio: false,
    link: null,
    label: null,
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
    adjustment: true,
    style: {},
    fadeIn: 0,
    fadeOut: 0,
    transitionIn: null,
    transitionOut: null,
    automation: null,
    fx: [],
    carve: null,
    grade: timeline.look ?? null,
    background: null,
    enabled: true,
    startRef: null,
  };
}

/**
 * The command that changes the grade colour controls show for `clipId`: the look's, a clip's, or
 * with `src` the source grade of that file.
 */
export const gradeCommand = (
  clipId: string,
  grade: GradeEdit | null,
  src?: string,
): CommandInput =>
  src !== undefined
    ? { type: "setSourceGrade", src, grade }
    : clipId === LOOK_ID
      ? { type: "setLook", grade }
      : { type: "setClip", clipId, grade };

/** The saved grade those controls edit; undefined when the clip is gone. */
export const savedGrade = (
  timeline: Timeline,
  clipId: string,
  src?: string,
): Grade | null | undefined =>
  src !== undefined
    ? (timeline.sourceGrades?.[src] ?? null)
    : clipId === LOOK_ID
      ? (timeline.look ?? null)
      : timeline.clips.find(({ id }) => id === clipId)?.grade;
