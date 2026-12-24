import { useEffect, useState } from "react";
import { localMediaPath } from "../../shared/media";
import { clipEnd } from "../../shared/timeline/apply";
import type { Clip } from "../../shared/timeline/schema";
import { editTransform } from "../../shared/timeline/transform";
import { mediaUrl } from "../api";
import { mediaAssetUrl, useMediaProbe } from "../mediaAsset";
import { useWorkspace } from "../workspace";
import { inspectorSubject } from "./inspector/fields";
import {
  commitPositionPreview,
  commitTransformPreview,
  previewPosition,
  previewTransform,
  usePictureCrop,
  usePictureMove,
  usePictureTransform,
} from "./preview";
import { editTimeline, useTimeline } from "./timeline";
import { useTransport } from "./transport";
import "./fill-frame.css";

/** A picture this close to the frame's shape leaves no bars worth filling. */
const SAME_SHAPE = 1.02;
/** Screen pixels between the button and the picture it sits beside. */
const GAP = 8;
const SIZE = { width: 40, height: 24 };

/** Whether the clip still sits as it was placed, or only larger, so filling loses no other work. */
const canFill = (clip: Clip) =>
  (clip.kind === "video" || clip.kind === "image") &&
  clip.style.objectFit === "contain" &&
  clip.style.width === undefined &&
  clip.style.height === undefined &&
  clip.scaleX === clip.scaleY &&
  (clip.scaleX ?? 1) >= 1 &&
  !clip.rotation &&
  clip.crop === null &&
  !clip.scene &&
  !clip.sourceRestrictions?.transform &&
  !clip.keyframes?.position &&
  !clip.keyframes?.scale &&
  !clip.keyframes?.crop &&
  !clip.keyframes?.rotation;

/** A still's width over its height, or null until it is known. */
function useStillShape(url: string | null) {
  const [still, setStill] = useState<{ url: string; shape: number }>();
  useEffect(() => {
    if (!url) return;
    const image = new Image();
    image.onload = () =>
      setStill({ url, shape: image.naturalWidth / image.naturalHeight });
    image.src = url;
    return () => {
      image.onload = null;
    };
  }, [url]);
  return still && still.url === url ? still.shape : null;
}

/**
 * Fill, beside a selected clip whose shape leaves bars in the frame, and Fit once it fills.
 * Filling scales the clip, so the part that shows can still be chosen by dragging the picture.
 */
export function FillFrame({
  projectId,
  box,
  frame,
}: {
  projectId: string;
  /** The picture's place on the stage, in screen pixels. */
  box: { left: number; top: number; width: number; height: number };
  /** The composition's size in its own pixels. */
  frame: { width: number; height: number };
}) {
  const view = useTimeline((state) => state.view);
  const selection = useTimeline((state) => state.selection);
  const subject = view
    ? (inspectorSubject(view.timeline, selection)?.clip ?? null)
    : null;
  const clip =
    subject &&
    canFill(subject) &&
    !view?.timeline.tracks.find((track) => track.index === subject.track)
      ?.locked
      ? subject
      : null;
  const path =
    view && clip?.src ? localMediaPath(view.composition, clip.src) : null;
  const version = useWorkspace((state) =>
    path ? state.fileChanges[path] : null,
  );
  const file = path && version ? { path, version } : null;
  const video = useMediaProbe(
    file && clip?.kind === "video"
      ? mediaAssetUrl(projectId, "probe", file.path, file.version)
      : null,
  )?.video;
  const still = useStillShape(
    file && clip?.kind === "image"
      ? mediaUrl(projectId, file.path, file.version)
      : null,
  );
  const shape = video
    ? (video.width * video.pixelAspect) / video.height
    : still;
  const shown = useTransport(
    ({ frame, state }) =>
      clip !== null &&
      state.kind !== "playing" &&
      clip.start <= frame &&
      frame < clipEnd(clip),
  );
  const moving = usePictureMove((state) => state.move !== null);
  const transforming = usePictureTransform((state) => state.draft !== null);
  const cropping = usePictureCrop((state) => state.clipId !== null);
  if (!clip || !shape || !shown || moving || transforming || cropping)
    return null;

  const frameShape = frame.width / frame.height;
  // The bars are above and below a wide picture, or either side of a tall one.
  const wide = shape > frameShape;
  const cover = wide ? shape / frameShape : frameShape / shape;
  if (cover < SAME_SHAPE) return null;
  const scale = Math.ceil(cover * 1000) / 1000;
  const filled = (clip.scaleX ?? 1) >= scale;

  const beside = wide
    ? {
        x: box.width / 2,
        y: (box.height + box.height / cover) / 2 + GAP + SIZE.height / 2,
      }
    : {
        x: (box.width + box.width / cover) / 2 + GAP + SIZE.width / 2,
        y: box.height / 2,
      };
  const place = {
    left: box.left + Math.min(beside.x, box.width - GAP - SIZE.width / 2),
    top: box.top + Math.min(beside.y, box.height - GAP - SIZE.height / 2),
  };
  const apply = () => {
    const edit = { scale: filled ? null : scale };
    previewPosition(clip.id, 0, 0);
    previewTransform(clip.id, editTransform(clip, edit), clip);
    const saved = editTimeline(
      projectId,
      filled ? "Fit in frame" : "Fill frame",
      () => [{ type: "setClip", clipId: clip.id, ...edit, x: null, y: null }],
    );
    void commitPositionPreview(() => saved);
    void commitTransformPreview(clip, () => saved);
  };
  return (
    <button
      type="button"
      className="edit-fill"
      data-filled={filled || undefined}
      aria-label={filled ? "Fit in frame" : "Fill frame"}
      data-tip={
        filled
          ? "Show the whole picture"
          : "Fill the frame. Drag the picture to choose what shows."
      }
      style={{ ...place, ...SIZE }}
      onClick={apply}
    >
      {filled ? "Fit" : "Fill"}
    </button>
  );
}
