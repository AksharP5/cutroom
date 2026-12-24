import {
  Crop as CropIcon,
  LinkSimple,
  LinkSimpleBreak,
} from "@phosphor-icons/react";
import { useContext, useState } from "react";
import type {
  Clip,
  CommandInput,
  Fps,
  KeyframeProperty,
} from "../../../shared/timeline/schema";
import { editTransform } from "../../../shared/timeline/transform";
import { valueAt } from "../../../shared/timeline/keyframes";
import type { KeyframeValues } from "../../../shared/timeline/keyframes";
import { EditorToolsContext } from "../editorTools";
import { editTimeline } from "../timeline";
import { useTransport } from "../transport";
import {
  cancelTransformPreview,
  commitTransformPreview,
  cropOnPicture,
  previewTransform,
  usePictureCrop,
  usePictureTransform,
} from "../preview";
import { FieldRow, ValueCell, ValueField } from "./ValueField";
import type { FieldUnit } from "./fields";
import {
  KeyframeButton,
  cancelKeyframeDraft,
  commitKeyframe,
  draftKeyframe,
  isKeyed,
  rounded,
  useClipFrame,
} from "./Keyframes";

type Edit = Pick<
  Extract<CommandInput, { type: "setClip" }>,
  "scale" | "scaleX" | "scaleY" | "rotation" | "crop"
>;

/** Scale, Rotation and Crop. Drags and held keys draw on the picture; release saves one step. */
export function TransformFields({
  projectId,
  clip,
  fps,
  disabled,
}: {
  projectId: string;
  clip: Clip;
  fps: Fps;
  disabled: boolean | undefined;
}) {
  const local = useClipFrame(clip);
  const scaleNow = valueAt(clip, "scale", local);
  const [linked, setLinked] = useState(scaleNow.x === scaleNow.y);
  const tools = useContext(EditorToolsContext);
  const cropping = usePictureCrop((state) => state.clipId === clip.id);
  const drawn = useTransport(
    ({ frame }) => frame >= clip.start && frame < clip.start + clip.duration,
  );
  // A drag on the picture's handles shows here while it lasts.
  const gesture = usePictureTransform((state) =>
    state.draft?.clipId === clip.id ? state.draft : null,
  );
  const scaleShown = gesture?.scale ?? scaleNow;
  const shown = {
    x: rounded(scaleShown.x, true),
    y: rounded(scaleShown.y, true),
  };
  const reset =
    <P extends KeyframeProperty>(
      label: string,
      edit: Edit,
      property: P,
      identity: KeyframeValues[P],
    ) =>
    () =>
      isKeyed(clip, property)
        ? void commitKeyframe(projectId, clip, property, local, identity)
        : void editTimeline(projectId, label, () => [
            { type: "setClip", clipId: clip.id, ...edit },
          ]);
  /**
   * A field's handlers: a static value drafts and saves through `setClip`, a keyframed one as the
   * keyframe at the playhead.
   */
  const props = <P extends KeyframeProperty>(
    label: string,
    value: number,
    initial: number,
    unit: FieldUnit,
    edit: (value: number) => Edit,
    limits: { min: number; max: number; tip: string },
    property: P,
    keyframe: (value: number) => KeyframeValues[P],
  ) => {
    const keyed = isKeyed(clip, property);
    /** The crop drawn over a clip shown whole follows its fields. */
    const follow = (next: number | null) => {
      if (property === "crop")
        usePictureTransform.setState({
          draft:
            next === null
              ? null
              : { clipId: clip.id, [property]: keyframe(next) },
        });
    };
    return {
      label,
      value,
      // A keyed value is one you set, so it never recedes as a default.
      initial: keyed ? undefined : initial,
      unit,
      fps,
      disabled,
      ...limits,
      onPreview: (next: number) => {
        follow(next);
        if (keyed) draftKeyframe(clip, property, keyframe(next));
        else previewTransform(clip.id, editTransform(clip, edit(next)), clip);
      },
      onCancel: () => {
        follow(null);
        if (keyed) cancelKeyframeDraft(clip);
        else cancelTransformPreview(clip.id, clip);
      },
      onCommit: async (next: number | null) => {
        follow(null);
        if (next === null) return;
        if (keyed) {
          draftKeyframe(clip, property, keyframe(next));
          await commitKeyframe(
            projectId,
            clip,
            property,
            local,
            keyframe(next),
          );
          return;
        }
        // A typed value draws at once, as a drag does, while the saved document loads.
        previewTransform(clip.id, editTransform(clip, edit(next)), clip);
        await commitTransformPreview(clip, () =>
          editTimeline(projectId, `Edit ${label.toLowerCase()}`, () => [
            { type: "setClip", clipId: clip.id, ...edit(next) },
          ]),
        );
      },
    };
  };
  const rotation = valueAt(clip, "rotation", local);
  const cropNow = valueAt(clip, "crop", local);
  const diamond = (property: KeyframeProperty) => (
    <KeyframeButton
      projectId={projectId}
      clip={clip}
      property={property}
      disabled={disabled}
    />
  );
  const scale = {
    min: 0.01,
    max: 100,
    tip: "Scale from the clip's centre. Drag the letter or use Up/Down. Shift for finer steps.",
  };
  const crop = {
    min: 0,
    max: 20000,
    tip: "Pixels cut from this edge of the clip. Drag the letter or use Up/Down. Shift for 10 pixels.",
  };
  return (
    <>
      <FieldRow
        label="Scale"
        disabled={disabled}
        onReset={reset("Reset scale", { scale: null }, "scale", { x: 1, y: 1 })}
        keyframe={diamond("scale")}
        extra={
          <button
            type="button"
            aria-label="Link scale axes"
            aria-pressed={linked}
            data-tip={
              linked ? "Scale both axes together" : "Scale each axis alone"
            }
            disabled={disabled}
            onClick={() => setLinked(!linked)}
          >
            {linked ? (
              <LinkSimple size={12} aria-hidden />
            ) : (
              <LinkSimpleBreak size={12} aria-hidden />
            )}
          </button>
        }
      >
        {(["X", "Y"] as const).map((axis) => (
          <ValueCell
            key={axis}
            axis={axis}
            {...props(
              `Scale ${axis}`,
              shown[axis === "X" ? "x" : "y"],
              1,
              "percent",
              (value) =>
                linked ? { scale: value } : { [`scale${axis}`]: value },
              scale,
              "scale",
              (value) =>
                linked
                  ? { x: value, y: value }
                  : { ...scaleNow, [axis === "X" ? "x" : "y"]: value },
            )}
          />
        ))}
      </FieldRow>
      <ValueField
        {...props(
          "Rotation",
          rounded(gesture?.rotation ?? rotation),
          0,
          "degrees",
          (value) => ({ rotation: value }),
          {
            min: -3600,
            max: 3600,
            tip: "Degrees clockwise about the clip's centre. Drag the label or use Up/Down. Shift for 10 degrees.",
          },
          "rotation",
          (value) => value,
        )}
        keyframe={diamond("rotation")}
        onReset={reset("Reset rotation", { rotation: null }, "rotation", 0)}
        half
      />
      <FieldRow
        label="Crop"
        disabled={disabled}
        onReset={reset("Reset crop", { crop: null }, "crop", {
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
        })}
        keyframe={diamond("crop")}
        extra={
          <button
            type="button"
            aria-label="Crop on the picture"
            aria-pressed={cropping}
            data-cropping={cropping || undefined}
            data-tip={
              cropping
                ? "Finish cropping"
                : drawn
                  ? "Crop on the picture"
                  : "Move the playhead over the clip to crop it"
            }
            disabled={disabled || !(drawn || cropping)}
            onClick={() => {
              tools?.setMode("select");
              cropOnPicture(cropping ? null : clip.id);
            }}
          >
            <CropIcon
              size={12}
              weight={cropping ? "bold" : "regular"}
              aria-hidden
            />
          </button>
        }
      >
        {(["left", "top", "right", "bottom"] as const).map((edge) => (
          <ValueCell
            key={edge}
            axis={edge[0]!.toUpperCase()}
            {...props(
              `Crop ${edge[0]!.toUpperCase()}${edge.slice(1)}`,
              rounded(cropNow[edge]),
              0,
              "pixels",
              (value) => ({ crop: { [edge]: value } }),
              crop,
              "crop",
              (value) => ({ ...cropNow, [edge]: value }),
            )}
            live={rounded((gesture?.crop ?? cropNow)[edge])}
            bare
          />
        ))}
      </FieldRow>
    </>
  );
}
