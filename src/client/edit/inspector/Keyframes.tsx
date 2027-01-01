import type {
  Clip,
  CommandInput,
  KeyframeProperty,
  Timeline,
} from "../../../shared/timeline/schema";
import {
  keyframeCss,
  shadowFilter,
  tracksOf,
} from "../../../shared/timeline/keyframes";
import type { KeyframeValues } from "../../../shared/timeline/keyframes";
import { editTimeline } from "../timeline";
import {
  cancelPositionPreview,
  cancelPositionsPreview,
  cancelTransformPreview,
  commitKeyframePreview,
  commitPositionPreview,
  commitTransformPreview,
  previewKeyframe,
  previewKeyframes,
  previewPosition,
  previewPositions,
  previewTransform,
} from "../preview";
import { editTransform } from "../../../shared/timeline/transform";
import { useTransport } from "../transport";
import { withArticle } from "../../../shared/article";

const NAMES = {
  position: "Position",
  scale: "Scale",
  rotation: "Rotation",
  crop: "Crop",
  opacity: "Opacity",
} satisfies Record<KeyframeProperty, string>;

/**
 * The clip-local frame a keyframed clip's fields show: the playhead's, held inside the clip. Only a
 * clip with keyframes follows the playhead, so a static clip's fields never re-render with it.
 */
export function useClipFrame(clip: Clip) {
  const keyed = clip.keyframes !== null;
  const frame = useTransport((state) => (keyed ? state.frame : clip.start));
  return Math.max(0, Math.min(clip.duration - 1, frame - clip.start));
}

/** An in-between value as a field shows it: hundredths, or hundredths of a percent. */
export const rounded = (value: number, percent = false) =>
  Number(value.toFixed(percent ? 4 : 2));

/** Whether an edit to a property saves as a keyframe. Scale and Rotation keyframes key Position too. */
export const isKeyed = (clip: Clip, property: KeyframeProperty) => {
  const { [property]: track, scale, rotation } = tracksOf(clip);
  return !!track || (property === "position" && !!(scale || rotation));
};

/** Draws a keyframed property's value on the picture before it saves. */
export const draftKeyframe = <P extends KeyframeProperty>(
  clip: Clip,
  property: P,
  value: KeyframeValues[P],
) => {
  const [name, css] = keyframeCss(property, value, shadowFilter(clip));
  previewKeyframe(clip.id, { [name]: css });
};

interface Offset {
  x: number;
  y: number;
}
const byKeyed = <Placed extends { clip: Clip }>(placed: readonly Placed[]) =>
  [
    placed.filter(({ clip }) => isKeyed(clip, "position")),
    placed.filter(({ clip }) => !isKeyed(clip, "position")),
  ] as const;

/** Draws a move of one or more clips, each as its Position will save. */
export function draftPositions(placed: readonly { clip: Clip; to: Offset }[]) {
  const [keyed, free] = byKeyed(placed);
  if (keyed.length)
    previewKeyframes(
      keyed.map(({ clip, to }) => {
        const [name, css] = keyframeCss("position", to);
        return { clipId: clip.id, style: { [name]: css } };
      }),
    );
  if (free.length)
    previewPositions(free.map(({ clip, to }) => ({ clipId: clip.id, ...to })));
}

export function cancelPositions(
  placed: readonly { clip: Clip; from: Offset }[],
) {
  const [keyed, free] = byKeyed(placed);
  if (keyed.length)
    previewKeyframes(
      keyed.map(({ clip }) => ({ clipId: clip.id, style: null })),
    );
  if (free.length)
    cancelPositionsPreview(
      free.map(({ clip, from }) => ({ clipId: clip.id, ...from })),
    );
}

/** Saves a move of several clips as one edit, so one undo step. */
export function commitPositions(
  projectId: string,
  timeline: Timeline,
  placed: readonly { clip: Clip; to: Offset; local: number }[],
) {
  const [keyed, free] = byKeyed(placed);
  const saved = editTimeline(
    projectId,
    { name: `Move ${placed.length} clips` },
    () => [
      ...keyed.map(({ clip, to, local }) => ({
        type: "setKeyframe" as const,
        clipId: clip.id,
        property: "position" as const,
        frame: local,
        value: to,
      })),
      ...free.map(({ clip, to }) => ({
        type: "setClip" as const,
        clipId: clip.id,
        ...to,
      })),
    ],
    timeline,
  );
  const commit = () => saved;
  if (keyed.length) void commitKeyframePreview(commit);
  if (free.length) void commitPositionPreview(commit);
}

/**
 * Draws several of a clip's values at once, each as it will save: a keyframed property as the
 * keyframe at the playhead, any other as the clip's own.
 */
export function draftPlacement(clip: Clip, to: Placement) {
  const keyed: Record<string, string> = {};
  const key = <P extends keyof Placement>(
    property: P,
    value: KeyframeValues[P],
  ) => {
    if (!isKeyed(clip, property)) return;
    const [name, css] = keyframeCss(property, value, shadowFilter(clip));
    keyed[name] = css;
  };
  key("position", to.position);
  key("scale", to.scale);
  key("rotation", to.rotation);
  if (Object.keys(keyed).length) previewKeyframe(clip.id, keyed);
  if (!isKeyed(clip, "position"))
    previewPosition(clip.id, to.position.x, to.position.y);
  previewTransform(
    clip.id,
    editTransform(clip, {
      ...(!isKeyed(clip, "scale") && {
        scaleX: to.scale.x,
        scaleY: to.scale.y,
      }),
      ...(!isKeyed(clip, "rotation") && { rotation: to.rotation }),
    }),
    clip,
  );
}
export type Placement = Pick<KeyframeValues, "position" | "scale" | "rotation">;

export function cancelPlacement(clip: Clip) {
  if (clip.keyframes) previewKeyframe(clip.id, null);
  if (!isKeyed(clip, "position"))
    cancelPositionPreview(clip.id, clip.x ?? 0, clip.y ?? 0);
  cancelTransformPreview(clip.id, clip);
}

/** Saves what `draftPlacement` drew as one edit, so one undo step. */
export function commitPlacement(
  projectId: string,
  label: string,
  timeline: Timeline,
  clip: Clip,
  local: number,
  from: Placement,
  to: Placement,
) {
  const commands: CommandInput[] = [];
  const save = <P extends keyof Placement>(
    property: P,
    fields: Pick<
      Extract<CommandInput, { type: "setClip" }>,
      "x" | "y" | "scale" | "scaleX" | "scaleY" | "rotation"
    >,
  ) => {
    if (JSON.stringify(to[property]) === JSON.stringify(from[property])) return;
    commands.push(
      isKeyed(clip, property)
        ? {
            type: "setKeyframe",
            clipId: clip.id,
            property,
            frame: local,
            value: to[property],
          }
        : { type: "setClip", clipId: clip.id, ...fields },
    );
  };
  const { position, scale, rotation } = to;
  save(
    "scale",
    scale.x === scale.y
      ? { scale: scale.x }
      : { scaleX: scale.x, scaleY: scale.y },
  );
  save("rotation", { rotation });
  save("position", position);
  if (!commands.length) return cancelPlacement(clip);
  const saved = editTimeline(projectId, label, () => commands, timeline);
  const commit = () => saved;
  if (clip.keyframes) void commitKeyframePreview(commit);
  if (!isKeyed(clip, "position")) void commitPositionPreview(commit);
  void commitTransformPreview(clip, commit);
}

export const cancelKeyframeDraft = (clip: Clip) =>
  previewKeyframe(clip.id, null);

/** Saves a keyframed property's value as the keyframe at the playhead, adding one if none is there. */
export const commitKeyframe = <P extends KeyframeProperty>(
  projectId: string,
  clip: Clip,
  property: P,
  local: number,
  value: KeyframeValues[P],
) =>
  commitKeyframePreview(() =>
    editTimeline(
      projectId,
      `Edit ${NAMES[property].toLowerCase()} keyframe`,
      () => [
        { type: "setKeyframe", clipId: clip.id, property, frame: local, value },
      ],
    ),
  );

/**
 * A row's keyframe diamond: hollow while the property is static, outlined once it has keyframes,
 * filled on a keyframe. A press adds a keyframe at the playhead with the value shown, or removes
 * the one there.
 */
export function KeyframeButton({
  projectId,
  clip,
  property,
  disabled,
}: {
  projectId: string;
  clip: Clip;
  property: KeyframeProperty;
  disabled: boolean | undefined;
}) {
  const track = tracksOf(clip)[property];
  // Renders only when the playhead crosses a keyframe or the clip's edges, never per frame.
  const state = useTransport(({ frame }) => {
    const local = frame - clip.start;
    if (local < 0 || local >= clip.duration) return "outside";
    if (!track) return "off";
    return track.some((keyframe) => keyframe.frame === local) ? "on" : "keyed";
  });
  const inside = state !== "outside";
  const on = state === "on";
  const name = NAMES[property];
  return (
    <button
      type="button"
      className="inspector-keyframe"
      data-state={on ? "on" : track ? "keyed" : "off"}
      aria-label={`${name} keyframe`}
      aria-pressed={on}
      data-tip={
        !inside
          ? "Move the playhead over the clip to set a keyframe"
          : on
            ? `Remove the ${name.toLowerCase()} keyframe here`
            : `Add ${withArticle(name.toLowerCase())} keyframe here`
      }
      disabled={disabled || !inside}
      onClick={(event) => {
        // A press inside a row label would otherwise start that label's scrub.
        event.stopPropagation();
        const local = useTransport.getState().frame - clip.start;
        void editTimeline(
          projectId,
          on
            ? `Remove ${name.toLowerCase()} keyframe`
            : `Add ${name.toLowerCase()} keyframe`,
          () => [
            on
              ? {
                  type: "removeKeyframe",
                  clipId: clip.id,
                  property,
                  frame: local,
                }
              : {
                  type: "setKeyframe",
                  clipId: clip.id,
                  property,
                  frame: local,
                },
          ],
        );
      }}
      onPointerDown={(event) => event.stopPropagation()}
    />
  );
}
