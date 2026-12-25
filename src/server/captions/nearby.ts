import type { NearbyCaptions } from "../../shared/captionLines";
import { localMediaPath } from "../../shared/media";
import type { Project } from "../../shared/project";
import type { Timeline } from "../../shared/timeline/schema";
import { frameTime } from "../../shared/timeline/time";
import { readSource } from "../projects/store";
import { CAPTIONS_ATTRIBUTE } from "./captions";

/** Seconds either way: enough to go on to the next words to cut before the preview has this edit. */
const REACH = 30;
const LINE =
  /<div id="[^"]*" class="caption-group clip" data-start="([\d.]+)" data-duration="([\d.]+)"[^>]*>.*?<\/div>/gs;

/**
 * The caption lines `timeline` plays near `times`, straight from the captions files. The preview
 * shows them with an edit's first picture, before it has the whole of a long take's captions.
 */
export async function nearbyCaptions(
  project: Project,
  composition: string,
  { clips, fps }: Timeline,
  times: readonly number[],
): Promise<NearbyCaptions> {
  // Clips razored from one keep its place in the file, so they ask for the same seconds.
  const asked = new Map<string, Map<string, [number, number]>>();
  for (const { captions, src, start, duration, mediaStart } of clips) {
    const file = captions && src && localMediaPath(composition, src);
    if (!file) continue;
    const spans = asked.get(file) ?? new Map<string, [number, number]>();
    asked.set(file, spans);
    const from = frameTime(start, fps);
    for (const time of times) {
      if (from > time + REACH || from + frameTime(duration, fps) < time - REACH)
        continue;
      const at = time - from + (mediaStart ?? 0);
      spans.set(at.toFixed(3), [at - REACH, at + REACH]);
    }
  }
  const files = await Promise.all(
    [...asked].map(async ([file, near]) => {
      const spans = [...near.values()];
      if (!spans.length) return [];
      const source = await readSource(project, file).catch(() => null);
      if (!source?.content.includes(` ${CAPTIONS_ATTRIBUTE}=`)) return [];
      const lines = [...source.content.matchAll(LINE)].flatMap(
        ([html, from, length]) => {
          const start = Number(from);
          const duration = Number(length);
          return spans.some(
            ([first, last]) => start <= last && start + duration >= first,
          )
            ? [{ start, duration, html }]
            : [];
        },
      );
      return [{ file, spans, lines }];
    }),
  );
  return files.flat();
}
