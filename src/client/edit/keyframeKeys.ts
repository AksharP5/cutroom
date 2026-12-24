import { isAudioKind, KEYFRAME_PROPERTIES } from "../../shared/timeline/schema";
import type {
  Clip,
  CommandInput,
  KeyframeEase,
} from "../../shared/timeline/schema";
import { tracksOf } from "../../shared/timeline/keyframes";
import type { HeldKey } from "../keymap";
import { keyframeStops } from "../timeline/KeyframeMarks";
import {
  keyframeShift,
  moveKeyframes,
  pickKeyframes,
} from "../timeline/keyframeGroup";
import { keyframeKey } from "../timeline/selection";
import type { KeyframeKey } from "../timeline/selection";
import { editTimeline, useTimeline } from "./timeline";

/** Timeline frames that hold a keyframe inside one of these clips, in order, each once. */
export const keyframeFrames = (clips: readonly Clip[]) =>
  [
    ...new Set(
      clips.flatMap((clip) =>
        keyframeStops(clip).map(([frame]) => clip.start + frame),
      ),
    ),
  ].sort((a, b) => a - b);

/**
 * Ctrl+[ or Ctrl+] sets a keyframe on every property the clip animates. Its first keyframe
 * covers all properties except opacity controlled by the composition's styles. Each keyframe
 * takes the displayed value; an existing keyframe keeps its value and only changes ease.
 */
export function keyAt(
  clip: Clip,
  frame: number,
  ease: KeyframeEase,
): CommandInput[] {
  if (isAudioKind(clip.kind)) return [];
  const tracks = tracksOf(clip);
  const keyed = KEYFRAME_PROPERTIES.filter((property) => tracks[property]);
  // Opacity left to the composition's styles stays theirs: keying it would set it to 100%.
  const first = KEYFRAME_PROPERTIES.filter(
    (property) => property !== "opacity" || clip.opacity !== null,
  );
  return (keyed.length ? keyed : first).map((property) => ({
    type: "setKeyframe",
    clipId: clip.id,
    property,
    frame,
    ease,
  }));
}

/** Removes every keyframe at a clip-local frame, whatever property it keys. */
export const removeAt = (clip: Clip, frame: number): CommandInput[] =>
  (keyframeStops(clip).find(([at]) => at === frame)?.[1] ?? []).map(
    (property) => ({
      type: "removeKeyframe",
      clipId: clip.id,
      property,
      frame,
    }),
  );

type CopiedKeyframe = ReturnType<typeof pickKeyframes>[number];
/** Keyframes as copied, the first of them at frame 0. Copying clips lets them go. */
let copied: CopiedKeyframe[] | null = null;
export const forgetKeyframes = () => {
  copied = null;
};

const count = (keys: ReadonlySet<KeyframeKey>) =>
  keys.size === 1 ? "keyframe" : `${keys.size} keyframes`;

/** Selects keyframes of one clip, which stays selected with them. */
export function selectKeyframes(clip: string, keys: Iterable<KeyframeKey>) {
  const picked = new Set(keys);
  useTimeline.setState(({ selection: { ids } }) => ({
    selection: {
      ids: ids.has(clip) ? ids : new Set([clip]),
      anchor: clip,
      ...(picked.size && { keyframes: { clip, keys: picked } }),
    },
  }));
}

export const toggleKeyframeRows = (clip: string) =>
  useTimeline.setState(({ keyframeRows }) => ({
    keyframeRows: keyframeRows === clip ? null : clip,
  }));

/** The selected keyframes and their clip, or null when none is selected. */
export function selectedKeyframes() {
  const { view, selection } = useTimeline.getState();
  const { keyframes } = selection;
  const clip =
    keyframes?.keys.size &&
    view?.timeline.clips.find(({ id }) => id === keyframes.clip);
  return clip ? { clip, keys: keyframes.keys } : null;
}

export function shiftKeyframesBy(
  projectId: string,
  clip: Clip,
  keys: ReadonlySet<KeyframeKey>,
  by: number,
  held?: HeldKey,
) {
  const shift = keyframeShift(clip, keys, by);
  if (!shift) return;
  void editTimeline(
    projectId,
    { name: `Move ${count(keys)}` },
    () => moveKeyframes(clip, keys, shift),
    undefined,
    () =>
      selectKeyframes(
        clip.id,
        pickKeyframes(clip, keys).map(({ property, frame }) =>
          keyframeKey(property, frame + shift),
        ),
      ),
    undefined,
    held && { held },
  );
}

export const deleteKeyframes = (
  projectId: string,
  clip: Clip,
  keys: ReadonlySet<KeyframeKey>,
) =>
  void editTimeline(projectId, { name: `Delete ${count(keys)}` }, () =>
    pickKeyframes(clip, keys).map(({ property, frame }) => ({
      type: "removeKeyframe",
      clipId: clip.id,
      property,
      frame,
    })),
  );

export function copyKeyframes(clip: Clip, keys: ReadonlySet<KeyframeKey>) {
  const picked = pickKeyframes(clip, keys);
  const first = Math.min(...picked.map(({ frame }) => frame));
  copied = picked.map((keyframe) => ({
    ...keyframe,
    frame: keyframe.frame - first,
  }));
}

/** Pastes copied keyframes onto a clip from a frame of it, over any already there. False when none are copied. */
export function pasteKeyframes(projectId: string, clip: Clip, at: number) {
  if (!copied) return false;
  const pasted = copied.map((keyframe) => ({
    ...keyframe,
    frame: keyframe.frame + at,
  }));
  const keys = new Set(
    pasted.map(({ property, frame }) => keyframeKey(property, frame)),
  );
  void editTimeline(
    projectId,
    { name: `Paste ${count(keys)}` },
    () =>
      pasted.map((keyframe) => ({
        type: "setKeyframe",
        clipId: clip.id,
        ...keyframe,
      })),
    undefined,
    () => {
      useTimeline.setState({ keyframeRows: clip.id });
      selectKeyframes(clip.id, keys);
    },
    undefined,
    { target: { clipIds: [clip.id] } },
  );
  return true;
}
