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
    grade: timeline.look ?? null,
    background: null,
    enabled: true,
    startRef: null,
  };
}

/** The command that changes the grade colour controls show for `clipId`: the look's or a clip's. */
export const gradeCommand = (
  clipId: string,
  grade: GradeEdit | null,
): CommandInput =>
  clipId === LOOK_ID
    ? { type: "setLook", grade }
    : { type: "setClip", clipId, grade };

/** The saved grade those controls edit; undefined when the clip is gone. */
export const savedGrade = (
  timeline: Timeline,
  clipId: string,
): Grade | null | undefined =>
  clipId === LOOK_ID
    ? (timeline.look ?? null)
    : timeline.clips.find(({ id }) => id === clipId)?.grade;
