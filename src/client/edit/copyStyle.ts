import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, CommandInput, Title } from "../../shared/timeline/schema";
import {
  ElementStyleEditSchema,
  takesStyleField,
} from "../../shared/timeline/elementStyle";
import type { ElementStyle } from "../../shared/timeline/elementStyle";
import { localMediaPath, sourceUrl } from "../../shared/media";
import { isTitle } from "../../shared/timeline/title";
import { editTimeline, useTimeline } from "./timeline";

/**
 * The look last copied in each project, since fonts belong to a project: a title's settings, or
 * another visual clip's style. Each pastes onto clips of its own sort.
 */
type Copied =
  | { title: Title }
  | {
      style: ElementStyle;
      /** The composition whose folder an image fill's path starts from. */
      composition: string;
    };
const copies = new Map<string, Copied>();

/** Which sort of clip a paste can restyle, or null when nothing was copied. */
export function copiedStyle(projectId: string) {
  const copied = copies.get(projectId);
  return copied ? ("title" in copied ? "title" : "style") : null;
}

export function copyStyle(projectId: string, clip: Clip) {
  if (clip.title) copies.set(projectId, { title: clip.title });
  else if (!isTitle(clip) && !isAudioKind(clip.kind))
    copies.set(projectId, {
      style: clip.style,
      composition: useTimeline.getState().composition,
    });
}

/** The style with an image fill's path written from another composition's folder. */
function rebased(style: ElementStyle, from: string, to: string): ElementStyle {
  const { fill } = style;
  if (typeof fill !== "object" || !("src" in fill)) return style;
  const path = localMediaPath(from, fill.src);
  return path === null
    ? style
    : { ...style, fill: { ...fill, src: sourceUrl(to, path) } };
}

/**
 * Gives every clip in `clipIds` of the copied sort the copied look in one undo step; words and
 * timing stay. A style replaces the clip's own, leaving out fields its kind cannot take.
 */
export function pasteStyle(projectId: string, clipIds: Iterable<string>) {
  const copied = copies.get(projectId);
  if (!copied) return;
  const ids = new Set(clipIds);
  const look =
    "style" in copied
      ? rebased(
          copied.style,
          copied.composition,
          useTimeline.getState().composition,
        )
      : {};
  void editTimeline(projectId, "Paste style", (timeline) =>
    timeline.clips.flatMap((clip): CommandInput[] => {
      if (!ids.has(clip.id)) return [];
      if ("title" in copied)
        return clip.title
          ? [{ type: "setClip", clipId: clip.id, title: copied.title }]
          : [];
      if (isTitle(clip) || isAudioKind(clip.kind)) return [];
      const style = ElementStyleEditSchema.parse({
        ...Object.fromEntries(
          Object.keys(clip.style).map((key) => [key, null]),
        ),
        ...Object.fromEntries(
          Object.entries(look).filter(([field]) =>
            takesStyleField(clip.kind, field),
          ),
        ),
      });
      return [{ type: "setClip", clipId: clip.id, style }];
    }),
  );
}
