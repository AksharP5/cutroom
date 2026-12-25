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
 * Captions split over several clips are left out, since the preview draws one line per file.
 */
export async function nearbyCaptions(
  project: Project,
  composition: string,
  { clips, fps }: Timeline,
  times: readonly number[],
): Promise<NearbyCaptions> {
  const placed = clips.flatMap((clip) => {
    const file =
      clip.captions && clip.src && localMediaPath(composition, clip.src);
    return file ? [{ clip, file }] : [];
  });
  const files = await Promise.all(
    placed.map(async ({ clip, file }) => {
      if (placed.filter((other) => other.file === file).length > 1) return [];
      const source = await readSource(project, file).catch(() => null);
      if (!source?.content.includes(` ${CAPTIONS_ATTRIBUTE}=`)) return [];
      const offset = (clip.mediaStart ?? 0) - frameTime(clip.start, fps);
      const lines = [...source.content.matchAll(LINE)].flatMap(
        ([html, start, duration]) => {
          const line = {
            start: Number(start),
            duration: Number(duration),
            html,
          };
          return times.some(
            (time) =>
              line.start <= time + offset + REACH &&
              line.start + line.duration >= time + offset - REACH,
          )
            ? [line]
            : [];
        },
      );
      return [{ file, lines }];
    }),
  );
  return files.flat();
}
