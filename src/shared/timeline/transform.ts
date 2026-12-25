import { styleDeclarations } from "./elementStyle";
import type { Clip, Command } from "./schema";

type SetClip = Extract<Command, { type: "setClip" }>;

type Crop = NonNullable<Clip["crop"]>;
const UNPLACED = { scaleX: null, scaleY: null, rotation: null };

export type ClipTransform = Pick<
  Clip,
  "scaleX" | "scaleY" | "rotation" | "crop"
>;
type TransformEdit = Pick<
  SetClip,
  "scale" | "scaleX" | "scaleY" | "rotation" | "crop"
>;

/** The inline CSS longhands Cutroom owns for a clip's transform; null leaves one unset. */
export const transformStyle = ({
  scaleX,
  scaleY,
  rotation,
  crop,
}: ClipTransform) => ({
  scale:
    scaleX === null || scaleY === null
      ? null
      : scaleX === scaleY
        ? String(scaleX)
        : `${scaleX} ${scaleY}`,
  rotate: rotation === null ? null : `${rotation}deg`,
  "clip-path":
    crop === null
      ? null
      : `inset(${crop.top}px ${crop.right}px ${crop.bottom}px ${crop.left}px)`,
});

/** The filter that `cropFilter` writes, percent-encoded so it needs no quotes in CSS or HTML. */
const cropSvg = (right: string, bottom: string, left: string, top: string) =>
  "<svg xmlns='http://www.w3.org/2000/svg'>" +
  "<filter id='crop' x='0' y='0' width='1' height='1' color-interpolation-filters='sRGB'>" +
  `<feFlood result='box'/><feOffset dx='${right}' dy='${bottom}'/>` +
  "<feComposite in='SourceGraphic' operator='in' result='cut'/>" +
  `<feOffset in='box' dx='${left}' dy='${top}'/>` +
  "<feComposite in='cut' operator='in'/></filter></svg>";
export const cropFilterOf = (...edges: Parameters<typeof cropSvg>) =>
  `url(data:image/svg+xml,${cropSvg(...edges).replace(
    /[<>#' ]/g,
    (character) =>
      `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  )}#crop)`;
/** A crop as the first of a clip's filters: the box, less what each edge trims. */
export const cropFilter = ({ top, right, bottom, left }: Crop) =>
  cropFilterOf(
    String(0 - right),
    String(0 - bottom),
    String(left),
    String(top),
  );

/**
 * The crop, shadow and blur a clip draws. CSS clips an element after filtering it, which would cut
 * its shadow off with the crop, so a clip with both is cropped by a filter ahead of the shadow.
 */
export function cropAndFilter({
  crop,
  style,
}: Pick<Clip, "crop" | "style">): Record<
  "clip-path" | "filter",
  string | null
> {
  const { filter } = styleDeclarations(style);
  return crop && style.shadow
    ? { "clip-path": null, filter: `${cropFilter(crop)} ${filter}` }
    : {
        "clip-path": transformStyle({ ...UNPLACED, crop })["clip-path"],
        filter,
      };
}

/** The inline CSS that draws a clip's style, with its crop where a shadow moves it. */
export const lookCss = (
  clip: Pick<Clip, "crop" | "style">,
): Record<string, string | null> => ({
  ...styleDeclarations(clip.style),
  ...cropAndFilter(clip),
});

/**
 * Applies a `setClip` transform change. The identity is stored as null, so a clip at 100%,
 * 0° and no crop carries no inline style, and one axis set alone leaves the other at 1.
 */
export function editTransform(
  clip: ClipTransform,
  edit: TransformEdit,
): ClipTransform {
  const scaleX =
    (edit.scaleX !== undefined
      ? edit.scaleX
      : edit.scale !== undefined
        ? edit.scale
        : clip.scaleX) ?? 1;
  const scaleY =
    (edit.scaleY !== undefined
      ? edit.scaleY
      : edit.scale !== undefined
        ? edit.scale
        : clip.scaleY) ?? 1;
  const base = clip.crop ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const crop =
    edit.crop === undefined
      ? clip.crop
      : edit.crop && {
          top: edit.crop.top ?? base.top,
          right: edit.crop.right ?? base.right,
          bottom: edit.crop.bottom ?? base.bottom,
          left: edit.crop.left ?? base.left,
        };
  const rotation = edit.rotation !== undefined ? edit.rotation : clip.rotation;
  return {
    ...(scaleX === 1 && scaleY === 1
      ? { scaleX: null, scaleY: null }
      : { scaleX, scaleY }),
    rotation: rotation || null,
    crop: crop && Object.values(crop).some(Boolean) ? crop : null,
  };
}

export const hasTransformEdit = (edit: TransformEdit) =>
  edit.scale !== undefined ||
  edit.scaleX !== undefined ||
  edit.scaleY !== undefined ||
  edit.rotation !== undefined ||
  edit.crop !== undefined;

/**
 * A draft relative to the saved values. Once GSAP parses an element it folds the saved
 * longhands into its own transform, so a preview draws only the difference on top.
 */
export function relativeTransformStyle(
  draft: ClipTransform,
  saved: ClipTransform,
) {
  const scaleX = (draft.scaleX ?? 1) / (saved.scaleX ?? 1);
  const scaleY = (draft.scaleY ?? 1) / (saved.scaleY ?? 1);
  const unscaled = scaleX === 1 && scaleY === 1;
  return transformStyle({
    scaleX: unscaled ? null : scaleX,
    scaleY: unscaled ? null : scaleY,
    rotation: (draft.rotation ?? 0) - (saved.rotation ?? 0) || null,
    crop: draft.crop,
  });
}
export type TransformStyle = ReturnType<typeof transformStyle>;
