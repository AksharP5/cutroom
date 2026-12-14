import { HttpError } from "../../shared/errors";
import type { ExportScene } from "../../shared/export";
import { apply, TimelineError } from "../../shared/timeline/apply";
import type { ClipOrigin } from "../../shared/timeline/apply";
import { angleOf } from "../../shared/timeline/scene";
import { patchComposition, rewriteElements } from "../timeline/composition";
import type { ParsedComposition } from "../timeline/composition";
import type { MediaFacts } from "../timeline/media";

export function sceneExport(
  parsed: ParsedComposition,
  scene: ExportScene,
  frameSize: { width: number; height: number },
  mediaSizes: MediaFacts["sizes"],
) {
  const { timeline } = parsed;
  if (!timeline.clips.some((clip) => clip.scene || clip.sceneSteps))
    throw new HttpError(
      400,
      "Set a scene on this timeline before overriding it.",
    );
  const origins = new Map<string, ClipOrigin>();
  try {
    const placed = apply(
      {
        ...timeline,
        tracks: timeline.tracks.map((track) => ({ ...track, locked: false })),
        clips: timeline.clips.map((clip) =>
          clip.link && !angleOf(timeline, clip)
            ? { ...clip, link: null }
            : clip,
        ),
      },
      { type: "setScene", from: 0, to: timeline.duration, scene },
      {
        frameSize,
        mediaSizes,
        onCreate: (id, origin) => origins.set(id, origin),
      },
    );
    const sounding = new Map(
      timeline.clips
        .filter(
          (clip) =>
            clip.enabled &&
            clip.hasAudio &&
            !clip.audioMuted &&
            angleOf(timeline, clip),
        )
        .map((clip) => [clip.id, clip]),
    );
    const mute = new Set<string>();
    const clips = placed.clips.flatMap((clip) => {
      if (!clip.hasAudio || !angleOf(placed, clip)) return clip;
      const original = sounding.get(clip.id);
      if (original?.duration === clip.duration)
        return clip.enabled
          ? clip
          : { ...clip, enabled: true, opacity: 0, keyframes: null };
      if (clip.enabled) mute.add(clip.id);
      if (!original) return clip;
      const id = `sound-${crypto.randomUUID()}`;
      origins.set(id, { copyOf: original.id });
      return [
        clip,
        { ...original, id, link: null, opacity: 0, keyframes: null },
      ];
    });
    const html = patchComposition(parsed, { ...placed, clips }, origins);
    return {
      clips,
      html: mute.size
        ? rewriteElements(html, ({ id }) =>
            id && mute.has(id)
              ? [
                  ["muted", ""],
                  ["data-cutroom-muted", null],
                ]
              : [],
          )
        : html,
    };
  } catch (error) {
    if (error instanceof TimelineError) throw new HttpError(400, error.message);
    throw error;
  }
}
