import { HttpError } from "../../shared/errors";
import type { ExportScene } from "../../shared/export";
import { apply, TimelineError } from "../../shared/timeline/apply";
import type { ClipOrigin } from "../../shared/timeline/apply";
import { tracksOf } from "../../shared/timeline/keyframes";
import { angleOf } from "../../shared/timeline/scene";
import { isAudioKind } from "../../shared/timeline/schema";
import { patchComposition, rewriteElements } from "../timeline/composition";
import type {
  AttributeChange,
  ParsedComposition,
} from "../timeline/composition";
import type { MediaFacts } from "../timeline/media";
import { writeClipStyle } from "../timeline/style";

export function sceneExport(
  parsed: ParsedComposition,
  scene: ExportScene,
  frameSize: { width: number; height: number },
  mediaSizes: MediaFacts["sizes"],
  includeOverlays = true,
) {
  const { timeline } = parsed;
  if (!timeline.clips.some((clip) => clip.scene || clip.sceneSteps))
    throw new HttpError(
      400,
      "Set a scene on this timeline before overriding it.",
    );
  const origins = new Map<string, ClipOrigin>();
  // Pictures whose own box the scene replaces, drawn in the frame-filling box it places.
  const boxed = new Set<string>();
  try {
    const placed = apply(
      {
        ...timeline,
        tracks: timeline.tracks.map((track) => ({ ...track, locked: false })),
        clips: timeline.clips.map((clip) => {
          const angle = angleOf(timeline, clip);
          if (!angle) return clip.link ? { ...clip, link: null } : clip;
          // The delivery places every angle by its scene, including pieces placed by hand.
          const { position, scale, crop, ...motion } = tracksOf(clip);
          if (motion.rotation)
            throw new HttpError(
              400,
              `${angle.src.split("/").at(-1)} rotates with keyframes, which a scene can't lay out. Choose As cut, or remove its rotation keyframes.`,
            );
          const { width, height, objectFit, ...style } = clip.style;
          if (width !== undefined || height !== undefined) boxed.add(clip.id);
          return {
            ...clip,
            keyframes: Object.keys(motion).length ? motion : null,
            style: objectFit ? { ...style, objectFit: "contain" } : style,
          };
        }),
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
        .filter((clip) => clip.enabled && clip.hasAudio && !clip.audioMuted)
        .map((clip) => [clip.id, clip]),
    );
    const mute = new Set<string>();
    const clips = placed.clips.flatMap((clip) => {
      if (
        !includeOverlays &&
        (scene === "camera" || scene === "screen") &&
        !isAudioKind(clip.kind) &&
        angleOf(placed, clip)?.role !== scene
      ) {
        const original = sounding.get(clip.id);
        return original
          ? { ...original, link: null, opacity: 0, keyframes: null }
          : [];
      }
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
      html:
        mute.size || boxed.size
          ? rewriteElements(html, ({ id, style }) => {
              const changes: AttributeChange[] = [];
              if (id && mute.has(id))
                changes.push(["muted", ""], ["data-cutroom-muted", null]);
              if (id && boxed.has(id))
                changes.push([
                  "style",
                  writeClipStyle(style, { width: "100%", height: "100%" }),
                ]);
              return changes;
            })
          : html,
    };
  } catch (error) {
    if (error instanceof TimelineError) throw new HttpError(400, error.message);
    throw error;
  }
}
