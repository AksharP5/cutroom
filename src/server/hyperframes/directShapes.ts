import { displaySize, extractMediaMetadata } from "@hyperframes/engine";
import type { VideoMetadata } from "@hyperframes/engine";
import { videoHasAlpha } from "@hyperframes/parsers/media-alpha";
import { pooled } from "../pooled.ts";
import { projectSourcePath } from "../projects/path.ts";
import type { Size } from "./directPlacement.ts";
import type { DirectPlan, DirectPlanRefusal } from "./directSchema.ts";

/** Every video the plan draws from its source, the ones beneath and above the top picture too. */
const videosOf = ({ segments }: DirectPlan) =>
  new Set(
    segments.flatMap((segment) =>
      segment.kind === "source"
        ? [
            segment,
            ...(segment.under ?? []),
            ...(segment.overlays ?? []).filter(
              (layer) => typeof layer !== "string",
            ),
          ].flatMap(({ src, still }) => (still ? [] : [src]))
        : [],
    ),
  );

/** Why only the browser can draw a video, or undefined when FFmpeg can. */
export function browserOnly(
  {
    sampleAspectRatio,
    rotation,
    videoCodec,
    hasAlpha,
    alphaPlaneDecoded,
  }: VideoMetadata,
  cutout = false,
) {
  if (sampleAspectRatio && sampleAspectRatio !== 1)
    return "its pixels are not square";
  // FFmpeg turns each picture as it decodes, in quarter turns as a phone records them.
  if ((rotation ?? 0) % 90) return "it is turned by part of a quarter turn";
  if (cutout)
    return hasAlpha && videoCodec === "prores"
      ? undefined
      : "it is not a cutout Cutroom made";
  if (videoHasAlpha(videoCodec, hasAlpha, alphaPlaneDecoded))
    return "it is see-through";
  return undefined;
}

/**
 * Plans the export knowing which videos only the browser can draw, and the size of each other one
 * whose shape differs from the frame's. Such a video can leave part of the frame uncovered, so
 * finding one plans again, which can bring in videos beneath it. The render worker checks every
 * source, so one that can't be read here is left to it.
 */
export async function planWithShapes(
  plan: (
    shapes: ReadonlyMap<string, Size>,
    refusals: ReadonlyMap<string, string>,
  ) => DirectPlan | DirectPlanRefusal,
  projectDir: string,
) {
  const shapes = new Map<string, Size>();
  const refusals = new Map<string, string>();
  const read = new Set<string>();
  while (true) {
    const planned = plan(shapes, refusals);
    if ("reason" in planned) return planned;
    const known = shapes.size + refusals.size;
    const unread = [...videosOf(planned)].filter((src) => !read.has(src));
    await pooled(unread, async (src) => {
      read.add(src);
      const metadata = await projectSourcePath(projectDir, src)
        .then((path) => extractMediaMetadata(path))
        .catch(() => undefined);
      if (!metadata) return;
      const refusal = browserOnly(metadata);
      if (refusal) {
        refusals.set(src, refusal);
        return;
      }
      const { width, height } = displaySize(metadata);
      if (width * planned.height !== height * planned.width)
        shapes.set(src, { width, height });
    });
    if (shapes.size + refusals.size === known) return planned;
  }
}
