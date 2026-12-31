import { sameRate } from "../../shared/projectFormat";
import type { ProjectFormat } from "../../shared/projectFormat";
import { clipEnd, normalizeTimeline } from "../../shared/timeline/apply";
import { resolveClip, sourceAtEdge } from "../../shared/timeline/clipTiming";
import { TimelineError } from "../../shared/timeline/errors";
import { clipName } from "../../shared/timeline/labels";
import {
  add,
  attrMicros,
  decodeLocal,
  firstFrame,
  frames,
  micros,
  nearestFrame,
  positionAtSource,
  secondsOf,
  subtract,
} from "../../shared/timeline/piece";
import type { ExactTime } from "../../shared/timeline/piece";
import { shownRegion } from "../../shared/timeline/region";
import {
  ClipSchema,
  isAudioKind,
  TransitionSchema,
} from "../../shared/timeline/schema";
import type {
  TimelineSettings,
  Transition,
} from "../../shared/timeline/schema";
import { framesAfter, framesBefore } from "../../shared/timeline/transition";
import { versionsAtEdge } from "../../shared/timeline/versions";
import { formatWindows } from "./composition";
import { mapRegionTiming } from "./regions";
import type { ParsedComposition } from "./composition";
import { elementClip } from "../../shared/timeline/element";

export function planFormat(
  parsed: ParsedComposition,
  settings: TimelineSettings,
  lengths: ReadonlyMap<string, number>,
  format: ProjectFormat,
) {
  const before = parsed.timeline;
  const { fps } = format;
  const oldRate = before.fps;
  const preview = { movedEdges: 0, maxShiftMs: 0 };
  if (sameRate(oldRate, fps)) return { timeline: before, preview };

  const snap = (time: ExactTime) => Number(nearestFrame(time, fps));
  const authored = (seconds: number | string) =>
    decodeLocal(attrMicros(seconds), oldRate);
  const windows = new Map(
    formatWindows(parsed, lengths).map(
      ({ clipId, name, start, end, reference }) => {
        if (clipId === undefined || end === null)
          throw new TimelineError(
            "unsupported",
            `Cannot represent ${name} on the new frame grid.`,
          );
        return [clipId, { start, end, reference }];
      },
    ),
  );

  function measure(time: ExactTime, frame: number, clipEdge = false) {
    const shift = subtract(frames(frame, fps), time);
    if (shift.n) {
      if (clipEdge) preview.movedEdges++;
      preview.maxShiftMs = Math.max(
        preview.maxShiftMs,
        Math.abs(secondsOf(shift)) * 1000,
      );
    }
    return frame;
  }

  const local = (count: number, minimum = 0) => {
    const time = frames(count, oldRate);
    return measure(time, Math.max(minimum, snap(time)));
  };

  function retimeTransition(
    transition: Transition | null,
    cut: ExactTime,
    snappedCut: number,
    name: string,
  ) {
    if (!transition) return null;
    const oldStart = subtract(cut, frames(framesBefore(transition), oldRate));
    const oldEnd = add(cut, frames(framesAfter(transition), oldRate));
    const before = snappedCut - measure(oldStart, snap(oldStart));
    const after = measure(oldEnd, snap(oldEnd)) - snappedCut;
    const result = TransitionSchema.safeParse({
      ...transition,
      duration: before + after,
    });
    if (
      !result.success ||
      framesBefore(result.data) !== before ||
      framesAfter(result.data) !== after
    )
      throw new TimelineError(
        "unsupported",
        `The transition on ${name} cannot fit the new frame grid.`,
      );
    return result.data;
  }

  const placements = before.clips.map((clip) => {
    const window = windows.get(clip.id);
    if (!window)
      throw new TimelineError(
        "unsupported",
        `Cannot read the edges of ${clipName(clip)}.`,
      );
    const handle = frames(
      clip.transitionIn ? framesBefore(clip.transitionIn) : 0,
      oldRate,
    );
    const oldStart = add(window.start, handle);
    let start = snap(oldStart);
    const piece = clip.mediaStart !== null && resolveClip(clip, oldRate, true);
    const sourceStart = piece && positionAtSource(piece, micros(-1));
    if (sourceStart && subtract(frames(start, fps), sourceStart).n < 0n)
      start++;
    return { clip, window, piece, oldStart, start };
  });

  let endsWithSound = false;
  const clips = placements.map((placement, index) => {
    const { clip, window, piece, oldStart, start } = placement;
    const name = clipName(clip);
    const oldEnd = subtract(
      window.end,
      frames(clip.transitionOut ? framesAfter(clip.transitionOut) : 0, oldRate),
    );
    const sound = isAudioKind(clip.kind) && !clip.link && !clip.transitionOut;
    const sourceEnd =
      piece &&
      clip.sourceDuration !== null &&
      parsed.elements.get(clip.id)?.attrs.loop === undefined &&
      positionAtSource(
        piece,
        micros(attrMicros(clip.sourceDuration) + (sound ? 0n : 1n)),
      );
    // The old grid could show the last partial source frame. Fit that
    // interval to the new grid, while keeping intentional source overhangs.
    const remaining = sourceEnd
      ? firstFrame(sourceEnd, oldRate) - firstFrame(window.end, oldRate)
      : -1n;
    const soundEnd =
      sound && sourceEnd && remaining === 0n
        ? Number(firstFrame(sourceEnd, fps))
        : null;
    const playableEnd = soundEnd === null && remaining >= 0n && sourceEnd;
    let end = soundEnd ?? snap(oldEnd);
    // Keep the last sample of a complete sound unless the next cut needs its frame.
    if (soundEnd !== null) {
      if (clipEnd(clip) === before.duration) endsWithSound = true;
      const next = placements[index + 1];
      if (next?.clip.track === clip.track && next.clip.start >= clipEnd(clip))
        end = Math.min(end, next.start);
    } else if (playableEnd && subtract(frames(end, fps), playableEnd).n > 0n) {
      const nearest = snap(playableEnd);
      end =
        subtract(frames(nearest, fps), playableEnd).n > 0n
          ? nearest - 1
          : nearest;
    }
    measure(oldStart, start, true);
    measure(oldEnd, end, true);
    if (end <= start)
      throw new TimelineError(
        "out_of_bounds",
        `${name} would be shorter than one frame at the new rate.`,
      );

    const { keyframes, title } = clip;
    const region = shownRegion(clip);
    if (window.reference && !clip.startRef)
      throw new TimelineError(
        "unsupported",
        `Cannot preserve the referenced start on ${name}.`,
      );
    const source = sourceAtEdge(
      clip,
      frames(clip.start, oldRate),
      frames(start, fps),
      oldRate,
      fps,
    );
    // The speed span records a prior edit in units of the old frame grid.
    const { speedSpan: _speedSpan, ...original } = clip;
    const fadeIn = local(clip.fadeIn, clip.fadeIn > 0 ? 1 : 0);
    const fadeOut = local(clip.fadeOut, clip.fadeOut > 0 ? 1 : 0);
    if (fadeIn)
      measure(add(oldStart, frames(clip.fadeIn, oldRate)), start + fadeIn);
    if (fadeOut)
      measure(subtract(oldEnd, frames(clip.fadeOut, oldRate)), end - fadeOut);
    const next = {
      ...original,
      ...source,
      // A take without its own frame rate counts frames on the project grid.
      ...(clip.versions && {
        versions: versionsAtEdge(
          clip,
          source.mediaStart,
          frames(clip.start, oldRate),
          frames(start, fps),
          oldRate,
          fps,
        ),
      }),
      // The source map is stored in whole microseconds.
      mediaStart:
        source.mediaStart !== null && source.mediaStart >= -1e-6
          ? Math.max(0, source.mediaStart)
          : source.mediaStart,
      start,
      duration: end - start,
      fadeIn,
      fadeOut,
      transitionIn: retimeTransition(clip.transitionIn, oldStart, start, name),
      transitionOut: retimeTransition(clip.transitionOut, oldEnd, end, name),
      keyframes:
        keyframes &&
        Object.fromEntries(
          Object.entries(keyframes).map(([property, points]) => {
            let previousFrame: number | undefined;
            return [
              property,
              points.map((point, index) => {
                const time = add(oldStart, frames(point.frame, oldRate));
                const frame = measure(time, snap(time)) - start;
                if (previousFrame === frame)
                  throw new TimelineError(
                    "unsupported",
                    `${name} has ${property} keyframes at clip frames ${points[index - 1]!.frame} and ${point.frame} that both land on frame ${frame} at the new rate.`,
                  );
                previousFrame = frame;
                return { ...point, frame };
              }),
            ];
          }),
        ),
      ...(clip.sceneSteps && {
        sceneSteps: clip.sceneSteps.map((step, index, steps) => {
          const time = add(oldStart, frames(step.frame, oldRate));
          const frame = measure(time, snap(time)) - start;
          if (
            index &&
            frame <=
              snap(add(oldStart, frames(steps[index - 1]!.frame, oldRate))) -
                start
          )
            throw new TimelineError(
              "unsupported",
              `${name} changes layout at clip frames ${steps[index - 1]!.frame} and ${step.frame} that both land on frame ${frame} at the new rate.`,
            );
          return { ...step, frame };
        }),
      }),
      region: region && mapRegionTiming(region, local),
      title: title && {
        ...title,
        in: { ...title.in, frames: local(title.in.frames) },
        out: { ...title.out, frames: local(title.out.frames) },
      },
    };
    if (region?.zoomWindow && next.region?.zoomWindow) {
      const { offset, duration } = region.zoomWindow;
      const origin = subtract(oldStart, frames(offset, oldRate));
      const first = snap(origin);
      next.region.zoomWindow.offset = start - first;
      next.region.zoomWindow.duration =
        snap(add(origin, frames(duration, oldRate))) - first;
    }
    const validated = ClipSchema.safeParse(next);
    if (!validated.success)
      throw new TimelineError(
        "unsupported",
        `The timing controls on ${name} cannot fit the new frame grid.`,
      );
    const physical = elementClip(validated.data, fps);
    if (
      physical.start < 0 ||
      (physical.mediaStart !== null && physical.mediaStart < -1e-6)
    )
      throw new TimelineError(
        "out_of_bounds",
        `${name} needs more media before its start at the new rate.`,
      );
    if (
      playableEnd &&
      subtract(frames(physical.start + physical.duration, fps), playableEnd).n >
        0n
    )
      throw new TimelineError(
        "out_of_bounds",
        `The transition on ${name} needs more media after its end at the new rate.`,
      );
    return validated.data;
  });

  const clipsById = new Map(clips.map((clip) => [clip.id, clip]));
  const retimed = clips.map((clip) => {
    if (!clip.startRef) return clip;
    const target = clipsById.get(clip.startRef.clipId);
    if (!target)
      throw new TimelineError(
        "unsupported",
        `Cannot preserve the referenced start on ${clipName(clip)}.`,
      );
    const targetEnd =
      target.start +
      target.duration +
      (target.transitionOut ? framesAfter(target.transitionOut) : 0);
    return {
      ...clip,
      startRef: { clipId: target.id, offset: clip.start - targetEnd },
    };
  });

  const mark = (time: number | null) => {
    if (time === null) return null;
    const position = authored(time);
    return measure(position, snap(position));
  };
  const { in: inPoint, out: outPoint } = settings.range;
  const range = { in: mark(inPoint), out: mark(outPoint) };
  if (range.in !== null && range.out !== null && range.out <= range.in)
    throw new TimelineError(
      "out_of_bounds",
      "In and Out would land on the same frame.",
    );
  // Follow a final sound in both directions, preserving an authored gap or cutoff.
  const followsSound =
    endsWithSound &&
    before.clips.every((clip) => clipEnd(clip) <= before.duration);
  const duration =
    parsed.rootDurationAuthored && !followsSound
      ? snap(authored(parsed.root.attrs["data-duration"]!))
      : clips.reduce((end, clip) => Math.max(end, clipEnd(clip)), 0);
  if (parsed.rootDurationAuthored && duration === 0)
    throw new TimelineError(
      "out_of_bounds",
      "The composition would be shorter than one frame at the new rate.",
    );
  const markers = settings.markers.map(({ time, duration, ...marker }) => {
    const start = authored(time);
    const end = add(start, authored(duration));
    const frame = measure(start, snap(start));
    return {
      ...marker,
      frame,
      duration: measure(end, snap(end)) - frame,
    };
  });
  return {
    timeline: normalizeTimeline({
      ...before,
      fps,
      clips: retimed,
      duration,
      range,
      markers,
    }),
    preview,
  };
}
