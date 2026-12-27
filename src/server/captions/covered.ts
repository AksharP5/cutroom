import type { Clip, Timeline } from "../../shared/timeline/schema";
import { clipEnd } from "../../shared/timeline/apply";
import { clipVisible, trackMix } from "../../shared/timeline/tracks";
import { captionLayout } from "./captions";
import type { PlacedCaptions } from "./project";

type Size = { width: number; height: number };

/** Whether footage, fitted in the frame as Cutroom places it, is drawn over the caption line. */
function drawnOver(
  clip: Clip,
  size: Size | undefined,
  { captions, frame }: PlacedCaptions,
) {
  if (
    (clip.kind !== "video" && clip.kind !== "image") ||
    clip.background ||
    clip.crop ||
    clip.rotation ||
    clip.keyframes ||
    (clip.opacity ?? 1) < 1 ||
    !size
  )
    return false;
  const { bottom, fontSize } = captionLayout(captions, frame);
  // The middle of the lowest line, measured from the middle of the frame.
  const line = frame.height * (0.5 - bottom / 100) - fontSize * 0.625;
  const fits = clip.style.objectFit === "cover" ? Math.max : Math.min;
  const fit = fits(frame.width / size.width, frame.height / size.height);
  return (
    Math.abs(clip.x ?? 0) <= (size.width * fit * (clip.scaleX ?? 1)) / 2 &&
    Math.abs(line - (clip.y ?? 0)) <=
      (size.height * fit * (clip.scaleY ?? 1)) / 2
  );
}

/**
 * The first frame on which one of the `added` clips hides caption words nothing else hides, with
 * the clip and the captions' track.
 */
export function coveredCaptions(
  timeline: Timeline,
  placed: readonly PlacedCaptions[],
  added: ReadonlySet<string>,
  sizes: ReadonlyMap<string, Size>,
) {
  const mix = trackMix(timeline);
  const shown = timeline.clips.filter((clip) => clipVisible(clip, mix));
  const { num, den } = timeline.fps;
  const covered = placed.flatMap((item) => {
    const captions = shown.find(({ id }) => id === item.clipId);
    if (!captions) return [];
    const over = shown.filter(
      (clip) =>
        clip.track > captions.track &&
        drawnOver(clip, sizes.get(clip.src ?? ""), item),
    );
    const others = over
      .filter(({ id }) => !added.has(id))
      .toSorted((a, b) => a.start - b.start);
    return over
      .filter(({ id }) => added.has(id))
      .flatMap((clip) =>
        item.captions.groups.flatMap((group) => {
          const at = (seconds: number) =>
            captions.start + Math.round(((seconds - item.offset) * num) / den);
          let from = Math.max(clip.start, captions.start, at(group.start));
          const to = Math.min(clipEnd(clip), clipEnd(captions), at(group.end));
          for (const other of others)
            if (other.start <= from) from = Math.max(from, clipEnd(other));
          return from < to
            ? [{ clipId: clip.id, track: captions.track, from }]
            : [];
        }),
      );
  });
  return covered.toSorted((a, b) => a.from - b.from)[0];
}
