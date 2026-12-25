import { displaySize, extractMediaMetadata } from "@hyperframes/engine";
import { pooled } from "../pooled.ts";
import { projectPath } from "../projects/path.ts";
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

/**
 * Plans the export knowing the size of each video whose shape differs from the frame's. Such a
 * video can leave part of the frame uncovered, so finding one plans again, which can bring in
 * videos beneath it. The render worker checks every source, so one that can't be read here is left
 * to it.
 */
export async function planWithShapes(
  plan: (shapes: ReadonlyMap<string, Size>) => DirectPlan | DirectPlanRefusal,
  projectDir: string,
) {
  const shapes = new Map<string, Size>();
  const read = new Set<string>();
  while (true) {
    const planned = plan(shapes);
    if ("reason" in planned) return planned;
    const known = shapes.size;
    const unread = [...videosOf(planned)].filter((src) => !read.has(src));
    await pooled(unread, async (src) => {
      read.add(src);
      const metadata = await Promise.resolve()
        .then(() => projectPath({ path: projectDir }, decodeURIComponent(src)))
        .then((path) => extractMediaMetadata(path))
        .catch(() => undefined);
      if (!metadata) return;
      const { width, height } = displaySize(metadata);
      if (width * planned.height !== height * planned.width)
        shapes.set(src, { width, height });
    });
    if (shapes.size === known) return planned;
  }
}
