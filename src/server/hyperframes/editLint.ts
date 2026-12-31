import type { HyperframeLintFinding } from "@hyperframes/core/lint";
import { hostMediaHeader } from "@hyperframes/parsers/ff-binaries";
import { decodableAudioStream } from "@hyperframes/parsers/media-streams";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, TimelineSettings } from "../../shared/timeline/schema";
import {
  sceneName,
  sceneFlashes,
  scenePlacement,
  shownScenes,
} from "../../shared/timeline/scene";
import { formatTimecode } from "../../shared/timeline/timecode";
import { localMediaPath, mediaKind } from "../../shared/media";
import { RecordingSchema } from "../media/header";
import { mediaPathPattern } from "../media/input";
import { pooled } from "../pooled";
import { projectPath } from "../projects/path";
import { CAPTIONS_TRACK_KIND } from "../captions/project";
import { compositionSize, parseComposition } from "../timeline/composition";

/** Gaps this short are a flash of black or a dropout, never a pause someone meant. */
const SLIVER_FRAMES = 3;
/** A Camera half piece holds the camera full frame until this long before its graphic enters. */
const LEAD_IN_SECONDS = 0.25;

/** Editing warnings for a root timeline and its source files. */
export async function lintEdit(
  html: string,
  file: string,
  settings: TimelineSettings,
  projectDir?: string,
): Promise<HyperframeLintFinding[]> {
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
  const reported = new Set<string>();
  const sound = new Map<string, Clip>();
  for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
    if (projectDir && clip.src && isAudioKind(clip.kind) && clip.enabled) {
      const path = localMediaPath(file, clip.src);
      if (path && !sound.has(path) && mediaKind(path)?.kind === "video")
        sound.set(path, clip);
    }
    if (clip.src?.includes("%")) {
      const path = localMediaPath(file, clip.src);
      if (path && !reported.has(path) && mediaPathPattern(path)) {
        reported.add(path);
        warn(
          "media_path_pattern",
          clip,
          `Remove the % from "${path}" before exporting.`,
          "FFmpeg reads this path as a file pattern. Rename the file in Media or call media_rename.",
        );
      }
    }
    const pieces = byTrack.get(clip.track);
    if (pieces) pieces.push(clip);
    else byTrack.set(clip.track, [clip]);
  }
  if (projectDir && sound.size) {
    const recordings = await pooled([...sound], async ([path, clip]) => {
      const header = await projectPath({ path: projectDir }, path)
        .then(hostMediaHeader)
        .catch(() => undefined);
      // Missing files have their own finding. A failed probe cannot tell us whether sound exists.
      if (!header) return;
      const { streams = [] } = RecordingSchema.parse(JSON.parse(header));
      if (decodableAudioStream(streams) === null) return { path, clip };
    });
    for (const recording of recordings)
      if (recording)
        warn(
          "unreadable_audio",
          recording.clip,
          `The audio clip at ${at(recording.clip.start)} uses "${recording.path}", which has no sound Cutroom can read.`,
          "Use a copy with readable sound. To keep only the picture, unlink and remove the affected audio clips.",
        );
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
  const spans = clips.flatMap((clip) =>
    enabledTracks.has(clip.track)
      ? shown(clip).map((angle) => ({ ...angle, clip }))
      : [],
  );
  const frame = compositionSize(root);
  const cropped = new Map<
    string,
    { first: (typeof spans)[number]; count: number }
  >();
  for (const angle of spans) {
    if (angle.role !== "camera" || !angle.head || !angle.size) continue;
    const { crop, enabled, x, y, scaleX } = scenePlacement(
      angle.scene,
      "camera",
      angle.head,
      angle.size,
      frame,
      !!angle.clip.portraitLayout,
    );
    if (!enabled) continue;
    const fit = Math.min(
      frame.width / angle.size.width,
      frame.height / angle.size.height,
    );
    // The head box in the clip's own pixels, where the picture is fitted and centred, against
    // the part its crop and the frame leave visible.
    const inside = (
      before: number,
      after: number,
      frameLength: number,
      sourceLength: number,
      start: number,
      length: number,
      offset: number,
    ) => {
      const picture = sourceLength * fit;
      const middle = frameLength / 2;
      const seen = (point: number) =>
        middle + (point - offset - middle) / (scaleX ?? 1);
      const edge = (frameLength - picture) / 2;
      return (
        edge + start * picture >= Math.max(before, seen(0)) - 0.5 &&
        edge + (start + length) * picture <=
          Math.min(frameLength - after, seen(frameLength)) + 0.5
      );
    };
    const { top = 0, right = 0, bottom = 0, left = 0 } = crop ?? {};
    const { head, size } = angle;
    if (
      inside(
        left,
        right,
        frame.width,
        size.width,
        head.x,
        head.width,
        x ?? 0,
      ) &&
      inside(
        top,
        bottom,
        frame.height,
        size.height,
        head.y,
        head.height,
        y ?? 0,
      )
    )
      continue;
    const key = `${angle.src}\0${angle.scene}`;
    const known = cropped.get(key);
    if (!known || angle.from < known.first.from)
      cropped.set(key, { first: angle, count: (known?.count ?? 0) + 1 });
    else known.count++;
  }
  for (const { first, count } of cropped.values()) {
    warn(
      "scene_head_cropped",
      first.clip,
      `${sceneName(first.scene, first.clip.portraitLayout ? frame : undefined)} crops the head in ${first.src} on ${count} piece${count === 1 ? "" : "s"}, first at ${at(first.from)}.`,
      "Check the source's head box or use a scene with a wider camera box.",
    );
  }

  for (const { clip, scene, from, to, cut } of sceneFlashes(timeline)) {
    if (!enabledTracks.has(clip.track)) continue;
    const frames = to - from;
    warn(
      "scene_flash",
      clip,
      `${sceneName(scene, clip.portraitLayout ? frame : undefined)} shows for ${frames} frame${frames === 1 ? "" : "s"} beside the cut at ${at(cut)}.`,
      `Set the scene change on the cut, frame ${cut}.`,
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
  const halves = spans
    .filter((angle) => angle.role === "camera" && angle.scene === "half")
    .sort((a, b) => a.clip.track - b.clip.track || a.from - b.from);
  for (const [index, first] of halves.entries()) {
    const { track } = first.clip;
    const joins = (before: (typeof halves)[number], after: typeof before) =>
      before.clip.track === after.clip.track && before.to === after.from;
    if (index > 0 && joins(halves[index - 1]!, first)) continue;
    let last = first;
    for (const next of halves.slice(index + 1)) {
      if (!joins(last, next)) break;
      last = next;
    }
    const entry = Math.min(
      ...graphics
        .filter(
          (graphic) =>
            graphic.track > track &&
            graphic.start < last.to &&
            end(graphic) > first.from,
        )
        .map((graphic) => Math.max(graphic.start, first.from)),
    );
    if (entry - first.from <= leadIn) continue;
    warn(
      "scene_empty_lead_in",
      first.clip,
      Number.isFinite(entry)
        ? `Camera half at ${at(first.from)} waits ${(((entry - first.from) * fps.den) / fps.num).toFixed(2)} s for its graphic.`
        : `Camera half at ${at(first.from)} has no graphic over it.`,
      `Hold the Camera scene until ${LEAD_IN_SECONDS} s before the graphic enters.`,
    );
  }
  return findings;
}
