import type { HyperframeLintFinding } from "@hyperframes/core/lint";
import type { Clip, TimelineSettings } from "../../shared/timeline/schema";
import {
  SCENE_NAMES,
  scenePlacement,
  shownScenes,
} from "../../shared/timeline/scene";
import { formatTimecode } from "../../shared/timeline/timecode";
import { CAPTIONS_TRACK_KIND } from "../captions/project";
import { compositionSize, parseComposition } from "../timeline/composition";

/** Gaps this short are a flash of black or a dropout, never a pause someone meant. */
const SLIVER_FRAMES = 3;
/** A Camera half piece holds the camera full frame until this long before its graphic enters. */
const LEAD_IN_SECONDS = 0.25;

/** Editing warnings on a root timeline: slivers between clips and scenes that frame badly. */
export function lintEdit(
  html: string,
  file: string,
  settings: TimelineSettings,
): HyperframeLintFinding[] {
  let parsed: ReturnType<typeof parseComposition>;
  try {
    parsed = parseComposition(html, settings);
  } catch {
    // HyperFrames reports structural errors. Unreadable markup has no edit to judge.
    return [];
  }
  const { timeline, elements, root } = parsed;
  const { fps, clips, tracks } = timeline;
  const at = (frame: number) => formatTimecode(frame, fps);
  const end = (clip: Clip) => clip.start + clip.duration;
  const elementId = (clip: Clip) => elements.get(clip.id)?.attrs.id;
  const warn = (
    code: string,
    clip: Clip,
    message: string,
    fixHint: string,
    related?: Clip,
  ) =>
    findings.push({
      code,
      severity: "warning",
      file,
      elementId: elementId(clip),
      ...(related && { relatedElementId: elementId(related) }),
      message,
      fixHint,
    });
  const findings: HyperframeLintFinding[] = [];
  const byTrack = new Map<number, Clip[]>();
  for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
    const pieces = byTrack.get(clip.track);
    if (pieces) pieces.push(clip);
    else byTrack.set(clip.track, [clip]);
  }
  const enabledTracks = new Map(
    tracks
      .filter((track) => track.enabled)
      .map((track) => [track.index, track]),
  );

  const gaps = new Set<string>();
  for (const [track, pieces] of byTrack) {
    if (!enabledTracks.has(track)) continue;
    let reach = pieces[0]!;
    for (const clip of pieces.slice(1)) {
      const frames = clip.start - end(reach);
      const span = `${end(reach)} ${clip.start}`;
      if (frames >= 1 && frames <= SLIVER_FRAMES && !gaps.has(span)) {
        gaps.add(span);
        warn(
          "sliver_gap",
          clip,
          `${frames} empty frame${frames === 1 ? "" : "s"} at ${at(end(reach))} before this clip.`,
          "Close the gap or extend a clip over it.",
          reach,
        );
      }
      if (end(clip) > end(reach)) reach = clip;
    }
  }

  const shown = shownScenes(timeline);
  const frame = compositionSize(root);
  const cropped = new Map<string, { first: Clip; count: number }>();
  for (const clip of clips) {
    const angle = shown(clip);
    if (angle?.role !== "camera" || !angle.head || !angle.size) continue;
    const { crop, enabled } = scenePlacement(
      angle.scene,
      "camera",
      angle.head,
      angle.size,
      frame,
    );
    if (!enabled || !enabledTracks.has(clip.track)) continue;
    const fit = Math.min(
      frame.width / angle.size.width,
      frame.height / angle.size.height,
    );
    // The head box in the clip's own pixels, where the picture is fitted and centred, against
    // the part its crop leaves visible.
    const inside = (
      before: number,
      after: number,
      frameLength: number,
      sourceLength: number,
      start: number,
      length: number,
    ) => {
      const picture = sourceLength * fit;
      const edge = (frameLength - picture) / 2;
      return (
        edge + start * picture >= before - 0.5 &&
        edge + (start + length) * picture <= frameLength - after + 0.5
      );
    };
    const { top = 0, right = 0, bottom = 0, left = 0 } = crop ?? {};
    const { head, size } = angle;
    if (
      inside(left, right, frame.width, size.width, head.x, head.width) &&
      inside(top, bottom, frame.height, size.height, head.y, head.height)
    )
      continue;
    const key = `${angle.src}\0${angle.scene}`;
    const known = cropped.get(key);
    if (!known || clip.start < known.first.start)
      cropped.set(key, { first: clip, count: (known?.count ?? 0) + 1 });
    else known.count++;
  }
  for (const { first, count } of cropped.values()) {
    const angle = shown(first)!;
    warn(
      "scene_head_cropped",
      first,
      `${SCENE_NAMES[angle.scene]} crops the head in ${angle.src} on ${count} piece${count === 1 ? "" : "s"}, first at ${at(first.start)}.`,
      "Check the source's head box or use a scene with a wider camera box.",
    );
  }

  const graphics = clips.filter(
    (clip) =>
      clip.enabled &&
      !clip.adjustment &&
      enabledTracks.get(clip.track)?.kind === "video" &&
      elements.get(clip.id)?.attrs["data-track-kind"] !== CAPTIONS_TRACK_KIND,
  );
  const leadIn = (LEAD_IN_SECONDS * fps.num) / fps.den;
  for (const [track, pieces] of byTrack) {
    if (!enabledTracks.has(track)) continue;
    const halves = pieces.filter((clip) => {
      const angle = shown(clip);
      return angle?.role === "camera" && angle.scene === "half";
    });
    for (const [index, first] of halves.entries()) {
      if (index > 0 && end(halves[index - 1]!) === first.start) continue;
      let last = first;
      for (const next of halves.slice(index + 1)) {
        if (next.start !== end(last)) break;
        last = next;
      }
      const entry = Math.min(
        ...graphics
          .filter(
            (graphic) =>
              graphic.track > track &&
              graphic.start < end(last) &&
              end(graphic) > first.start,
          )
          .map((graphic) => Math.max(graphic.start, first.start)),
      );
      if (entry - first.start <= leadIn) continue;
      warn(
        "scene_empty_lead_in",
        first,
        Number.isFinite(entry)
          ? `Camera half at ${at(first.start)} waits ${(((entry - first.start) * fps.den) / fps.num).toFixed(2)} s for its graphic.`
          : `Camera half at ${at(first.start)} has no graphic over it.`,
        `Hold the Camera scene until ${LEAD_IN_SECONDS} s before the graphic enters.`,
      );
    }
  }
  return findings;
}
