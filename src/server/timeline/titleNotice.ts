import { clipEnd, toSeconds } from "../../shared/timeline/apply";
import { valueAt } from "../../shared/timeline/keyframes";
import { DEFAULT_HEAD, angleOf, sceneRuns } from "../../shared/timeline/scene";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { isAudioKind } from "../../shared/timeline/schema";
import { clipVisible, trackMix } from "../../shared/timeline/tracks";
import { LOWER_THIRD_INSET } from "../../shared/safeZones";

type Size = { width: number; height: number };
type Span = { from: number; to: number };

/** A title character's average width in font sizes. */
const CHARACTER_WIDTH = 0.5;
/** The head box leaves room around the face, so a title may reach this share of it across. */
const HEAD_MARGIN = 0.25;

/** Where a stretch of a picture, as fractions of it, sits on the frame along one axis. */
function placed(
  [start, length]: [number, number],
  picture: number,
  whole: number,
  scale: number | null,
  offset: number | null,
): Span {
  const at = (point: number) =>
    whole / 2 + (point - 0.5) * picture * (scale ?? 1) + (offset ?? 0);
  return { from: at(start), to: at(start + length) };
}

const overlap = (a: Span, b: Span) =>
  Math.min(a.to, b.to) - Math.max(a.from, b.from);

/** About where a title's words sit on the frame, as its stylesheet lays them out. */
function titleBox(clip: Clip, at: number, { width, height }: Size) {
  const { size, plate, position } = clip.title!;
  const pad = plate ? { x: 0.6 * size, y: 0.35 * size } : { x: 0, y: 0 };
  const widest = 0.88 * width - 2 * pad.x;
  const lines = (clip.text ?? "")
    .split("\n")
    .map((line) => line.length * CHARACTER_WIDTH * size);
  const across = Math.min(widest, Math.max(...lines)) + 2 * pad.x;
  const rows = lines.reduce(
    (count, line) => count + Math.max(1, Math.ceil(line / widest)),
    0,
  );
  const down = rows * 1.15 * size + 2 * pad.y;
  const moved = valueAt(clip, "position", at - clip.start);
  const left =
    (position === "lower-left"
      ? 0.06 * width
      : position === "lower-right"
        ? 0.94 * width - across
        : (width - across) / 2) + (moved?.x ?? 0);
  const lowest =
    width >= height ? LOWER_THIRD_INSET.wide : LOWER_THIRD_INSET.vertical;
  const top =
    (position === "top"
      ? 0.08 * height
      : position === "center"
        ? (height - down) / 2
        : (1 - lowest / 100) * height - down) + (moved?.y ?? 0);
  return {
    x: { from: left, to: left + across },
    y: { from: top, to: top + down },
  };
}

/** What to tell an agent when titles it set cover the speaker's head in a camera's picture. */
export function titleNotices(
  timeline: Timeline,
  frame: Size,
  titleIds: ReadonlySet<string>,
) {
  const mix = trackMix(timeline);
  const titles = timeline.clips.filter(
    (clip) => clip.title && titleIds.has(clip.id) && clipVisible(clip, mix),
  );
  if (!titles.length) return [];
  const shown = timeline.clips.filter(
    (clip) => !isAudioKind(clip.kind) && clipVisible(clip, mix),
  );
  const runs = sceneRuns(timeline, frame);
  const step = Math.max(1, Math.round(timeline.fps.num / timeline.fps.den / 2));

  const covered = (title: Clip) => {
    const during = shown.filter(
      (clip) => clip.start < clipEnd(title) && clipEnd(clip) > title.start,
    );
    for (let at = title.start; at < clipEnd(title); at += step) {
      const playing = during.filter(
        (clip) =>
          clip.track < title.track && clip.start <= at && at < clipEnd(clip),
      );
      for (const clip of playing) {
        const angle = angleOf(timeline, clip);
        if (angle?.role !== "camera" || !angle.size) continue;
        const { placement } = runs(clip).findLast(
          (run) => clip.start + run.frame <= at,
        )!;
        const hidden = playing.some(
          (above) =>
            above.track > clip.track &&
            (above.kind === "video" || above.kind === "image"),
        );
        if (!placement.enabled || hidden) continue;
        const head = angle.head ?? DEFAULT_HEAD;
        const fit = Math.min(
          frame.width / angle.size.width,
          frame.height / angle.size.height,
        );
        const x = placed(
          [head.x, head.width],
          angle.size.width * fit,
          frame.width,
          placement.scaleX ?? null,
          placement.x ?? null,
        );
        const y = placed(
          [head.y, head.height],
          angle.size.height * fit,
          frame.height,
          placement.scaleY ?? placement.scaleX ?? null,
          placement.y ?? null,
        );
        const box = titleBox(title, at, frame);
        if (
          overlap(box.x, x) > HEAD_MARGIN * (x.to - x.from) &&
          overlap(box.y, y) > 0
        )
          return { at, assumed: !angle.head, src: angle.src };
      }
    }
  };

  const found = titles.flatMap((title) => {
    const cover = covered(title);
    return cover ? [{ title, ...cover }] : [];
  });
  return found.map(
    ({ title, at, assumed, src }) =>
      `"${title.text}" looks to cover the speaker's head at ${toSeconds(at, timeline.fps)} seconds. Check it with timeline_view, and shorten it, break it onto two lines or move it if so.${assumed ? ` The head is taken to be in the middle of ${src}; setSource head says where it is.` : ""}`,
  );
}
