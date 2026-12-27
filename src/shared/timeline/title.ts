import type { Clip, Fps, Title, TitleEdit } from "./schema";

/** How long a title inserted without a duration shows. */
export const TITLE_SECONDS = 5;
/** Default entrance and exit lengths in seconds, rounded to the timeline's frames. */
const DEFAULT_IN_SECONDS = 0.4;
const DEFAULT_OUT_SECONDS = 0.3;

const framesOf = (seconds: number, fps: Fps) =>
  Math.round((seconds * fps.num) / fps.den);

/**
 * A new title's size: 64 px on 1920x1080, growing with the frame's height until a tall frame's
 * width holds it back, so 1080x1920 gets 104 px.
 */
const titleSize = ({ width, height }: { width: number; height: number }) =>
  Math.max(8, Math.round(Math.min((height * 64) / 1080, (width * 104) / 1080)));

export const defaultTitle = (
  fps: Fps,
  frame = { width: 1920, height: 1080 },
): Title => ({
  position: "lower-left",
  font: null,
  size: titleSize(frame),
  weight: 600,
  italic: false,
  color: "#ffffff",
  align: "left",
  plate: null,
  radius: null,
  shadow: null,
  stroke: null,
  in: { preset: "fade", frames: framesOf(DEFAULT_IN_SECONDS, fps) },
  out: { preset: "fade", frames: framesOf(DEFAULT_OUT_SECONDS, fps) },
});

/** A title with the edit's fields replaced; a motion keeps whichever part the edit leaves out. */
export const editTitle = (title: Title, edit: TitleEdit): Title => ({
  ...title,
  ...edit,
  in: { ...title.in, ...edit.in },
  out: { ...title.out, ...edit.out },
});

/**
 * The two pieces of a title cut in two. The picture runs straight through the cut, so the left
 * piece keeps the entrance, the right piece keeps the exit, and neither animates at the cut.
 */
export const cutTitle = (title: Title): { left: Title; right: Title } => ({
  left: { ...title, out: { ...title.out, preset: "none" } },
  right: { ...title, in: { ...title.in, preset: "none" } },
});

/** Whether two titles hold the same settings, whichever objects carry them. */
export const sameTitle = (a: Title | null, b: Title | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    (Object.keys(a) as (keyof Title)[]).every((key) => {
      const [x, y] = [a[key], b[key]];
      // Settings with parts (motions, shadow, stroke) are flat objects of plain values.
      return typeof x === "object" &&
        x !== null &&
        typeof y === "object" &&
        y !== null
        ? Object.entries(x).every(
            ([part, value]) => Reflect.get(y, part) === value,
          )
        : x === y;
    }));

/** A Cutroom title, including one whose attributes Cutroom cannot read; its look is its own. */
export const isTitle = (clip: Clip) =>
  !!(clip.title || clip.sourceRestrictions?.title);
