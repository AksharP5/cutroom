import { mediaSettings, previewMediaPath } from "../../../shared/media";
import { clipEnd } from "../../../shared/timeline/apply";
import { resolveClip } from "../../../shared/timeline/clipTiming";
import {
  canHaveGrade,
  editGrade,
  GRADE_PRESETS,
} from "../../../shared/timeline/grade";
import type { Grade } from "../../../shared/timeline/grade";
import {
  frames,
  sourceAt,
  sourceSeconds,
} from "../../../shared/timeline/piece";
import type { Clip, Timeline } from "../../../shared/timeline/schema";
import { clipVisible, trackMix } from "../../../shared/timeline/tracks";
import { mediaUrl } from "../../api";
import { mediaAssetUrl } from "../../mediaAsset";
import { acquireGrades } from "../../pipeline/grades";
import { applyFilmGrade } from "../../timeline/filmGradeLookup";
import { FRAME_POLL_MS, loadPicture } from "../../timeline/media";
import { useWorkspace } from "../../workspace";
import { useTimeline } from "../timeline";
import { useTransport } from "../transport";

/** The clip whose picture a grade on `clip` changes: its own, or the top one under a layer. */
function pictureUnder(timeline: Timeline, clip: Clip, frame: number) {
  if (!clip.adjustment) return clip;
  const mix = trackMix(timeline);
  return timeline.clips
    .filter(
      (other) =>
        canHaveGrade(other.kind, false) &&
        other.track < clip.track &&
        other.start <= frame &&
        frame < clipEnd(other) &&
        clipVisible(other, mix),
    )
    .reduce<Clip | null>(
      (top, other) => (top && top.track > other.track ? top : other),
      null,
    );
}

/**
 * The picture at the playhead, or the clip's nearest frame to it, as each preset would leave it
 * with the rest of `grade` kept. Empty when there is no picture to show.
 */
export async function drawPresets(
  projectId: string,
  clip: Clip,
  grade: Grade | null,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, ImageData>> {
  const drawn = new Map<string, ImageData>();
  const { view } = useTimeline.getState();
  if (!view) return drawn;
  const { composition, timeline } = view;
  const { frame } = useTransport.getState();
  const shown = pictureUnder(timeline, clip, frame);
  if (!shown?.src) return drawn;
  const versions = useWorkspace.getState().fileChanges;
  const path = previewMediaPath(composition, shown.src, versions);
  if (path === null) return drawn;
  const at = Math.max(shown.start, Math.min(frame, clipEnd(shown) - 1));
  const url =
    shown.kind === "image"
      ? mediaUrl(projectId, path, versions[path])
      : `${mediaAssetUrl(projectId, "frame", path, versions[path])}&time=${sourceSeconds(sourceAt(resolveClip(shown, timeline.fps), frames(at, timeline.fps)))}`;
  const image = await loadPicture(url, FRAME_POLL_MS, signal, {
    resizeHeight: mediaSettings.tileHeight,
    resizeQuality: "high",
  });
  if (!image) return drawn;
  const { width, height } = image;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  image.close();
  const picture = context.getImageData(0, 0, width, height);

  const cubes = acquireGrades(projectId);
  const shade = async (pixels: ImageData, look: Grade | null) => {
    const key = look && cubes.identify(look, composition, versions, true);
    if (!key) return pixels;
    const cube = await cubes.get(key);
    const graded = new ImageData(pixels.data.slice(), width, height);
    applyFilmGrade(graded.data, cube.data, cube.size);
    return graded;
  };
  try {
    const beneath =
      shown === clip ? picture : await shade(picture, shown.grade);
    await Promise.all(
      GRADE_PRESETS.map(async ({ id }) => {
        const edited = editGrade(grade, { preset: id });
        if ("grade" in edited)
          drawn.set(id, await shade(beneath, edited.grade));
      }),
    );
  } finally {
    cubes.dispose();
  }
  return drawn;
}
