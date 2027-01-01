import { sameRate } from "../../shared/projectFormat";
import type { ProjectFormat } from "../../shared/projectFormat";
import { clipEnd, normalizeTimeline } from "../../shared/timeline/apply";
import {
  readClipSource,
  resolveClip,
  sourceAtEdge,
} from "../../shared/timeline/clipTiming";
import { TimelineError } from "../../shared/timeline/errors";
import { retimeKeyframes } from "../../shared/timeline/keyframes";
import { clipName } from "../../shared/timeline/labels";
import {
  add,
  attrMicros,
  decodeLocal,
  firstFrame,
  fraction,
  frames,
  micros,
  nearestFrame,
  positionAtSource,
  secondsOf,
  subtract,
} from "../../shared/timeline/piece";
import type { ExactTime } from "../../shared/timeline/piece";
import { mapRegionTiming, shownRegion } from "../../shared/timeline/region";
import {
  ClipSchema,
  emptyTimelineSettings,
  isAudioKind,
} from "../../shared/timeline/schema";
import type {
  Clip,
  TimelineSettings,
  Transition,
} from "../../shared/timeline/schema";
import {
  fitPictureFades,
  framesAfter,
  framesBefore,
} from "../../shared/timeline/transition";
import {
  mediaVersions,
  versionsAtEdge,
  versionStart,
} from "../../shared/timeline/versions";
import {
  compositionSize,
  formatWindows,
  parseComposition,
  patchComposition,
  settingsOf,
  silentVersions,
} from "./composition";
import type { ParsedComposition } from "./composition";
import { elementClip } from "../../shared/timeline/element";

const SHORT_SOUND_SECONDS = 1;

/** Whole microseconds from `to` until `time`, rounded up so a source never starts before its first sample. */
const microsAfter = (time: ExactTime, to: ExactTime) => {
  const { n, d } = subtract(time, to);
  const count = n * 1_000_000n;
  return count > 0n ? (count + d - 1n) / d : count / d;
};

/**
 * How far each source moves earlier. Linked clips, and pieces of one take that play on through a
 * cut, move together.
 */
function sourceShifts(
  placements: readonly {
    clip: Clip;
    sourceStart: ExactTime | false;
    ownShift: bigint | null;
    lead: bigint;
  }[],
) {
  const groups = placements.map((_, index) => index);
  const root = (index: number): number =>
    groups[index] === index ? index : (groups[index] = root(groups[index]!));
  const links = new Map<string, number>();
  const takes = new Map<string, { index: number; starts: number }[]>();
  placements.forEach(({ clip, sourceStart, ownShift }, index) => {
    if (!sourceStart || ownShift !== null) return;
    if (clip.link) {
      const linked = links.get(clip.link);
      if (linked === undefined) links.set(clip.link, index);
      else groups[root(index)] = root(linked);
    }
    const key = JSON.stringify([clip.src, readClipSource(clip).curve]);
    const starts = secondsOf(sourceStart);
    const pieces = takes.get(key);
    const same = pieces?.find(
      (piece) => Math.abs(piece.starts - starts) < 1e-4,
    );
    if (same) groups[root(index)] = root(same.index);
    else if (pieces) pieces.push({ index, starts });
    else takes.set(key, [{ index, starts }]);
  });
  const leads = new Map<number, bigint>();
  placements.forEach(({ lead }, index) => {
    const group = root(index);
    if (lead > (leads.get(group) ?? 0n)) leads.set(group, lead);
  });
  return placements.map(
    ({ ownShift }, index) => ownShift ?? leads.get(root(index)) ?? 0n,
  );
}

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
  ) {
    if (!transition) return null;
    const oldStart = subtract(cut, frames(framesBefore(transition), oldRate));
    const oldEnd = add(cut, frames(framesAfter(transition), oldRate));
    const before = snappedCut - snap(oldStart);
    const after = snap(oldEnd) - snappedCut;
    // A centred transition splits evenly, so the shorter side sets its length.
    const duration =
      transition.alignment === "center"
        ? Math.min(2 * before + 1, 2 * after)
        : before + after;
    const result = { ...transition, duration: Math.max(1, duration) };
    measure(oldStart, snappedCut - framesBefore(result));
    measure(oldEnd, snappedCut + framesAfter(result));
    return result;
  }

  const recordedKey = ({ link, src }: Clip) => JSON.stringify([link, src]);
  const recorded = new Set(
    before.clips
      .filter((clip) => clip.link && !isAudioKind(clip.kind))
      .map(recordedKey),
  );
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
    const start = snap(oldStart);
    const transitionIn = retimeTransition(clip.transitionIn, oldStart, start);
    const first = start - (transitionIn ? framesBefore(transitionIn) : 0);
    const piece = clip.mediaStart !== null && resolveClip(clip, oldRate, true);
    const sourceStart = piece && positionAtSource(piece, micros(0));
    // A video's own sound must keep its sync. Any other sound can move by itself.
    const sound =
      isAudioKind(clip.kind) &&
      !clip.transitionOut &&
      !(clip.link && recorded.has(recordedKey(clip)));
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
    const wholeEnd = sound && remaining === 0n;
    // A short whole sound moves later instead of losing its attack.
    const ownShift =
      wholeEnd &&
      sourceStart &&
      !clip.transitionIn &&
      clip.mediaStart === 0 &&
      secondsOf(frames(clip.duration, oldRate)) <= SHORT_SOUND_SECONDS
        ? microsAfter(sourceStart, frames(start, fps))
        : null;
    const takeStarts = ((mediaVersions(clip.kind) && clip.versions) || []).map(
      (version) =>
        positionAtSource(
          resolveClip(
            { ...clip, mediaStart: versionStart(version, oldRate) },
            oldRate,
            true,
          ),
          micros(0),
        ),
    );
    const lead = [...(sourceStart ? [sourceStart] : []), ...takeStarts]
      .map((time) => microsAfter(time, frames(first, fps)))
      .reduce((most, needed) => (needed > most ? needed : most), 0n);
    return {
      clip,
      window,
      sourceStart,
      sourceEnd,
      remaining,
      wholeEnd,
      ownShift,
      oldStart,
      start,
      transitionIn,
      lead,
    };
  });
  const shifts = sourceShifts(placements);

  let endsWithSound = false;
  const clips = placements.map((placement, index) => {
    const {
      clip,
      window,
      sourceEnd,
      remaining,
      wholeEnd,
      oldStart,
      start,
      transitionIn,
    } = placement;
    const shift = shifts[index]!;
    const name = clipName(clip);
    const oldEnd = subtract(
      window.end,
      frames(clip.transitionOut ? framesAfter(clip.transitionOut) : 0, oldRate),
    );
    const next = placements[index + 1];
    const follower =
      next?.clip.track === clip.track && next.clip.start >= clipEnd(clip)
        ? next
        : undefined;
    let end = snap(oldEnd);
    if (sourceEnd && remaining >= 0n) {
      const last = Number(firstFrame(subtract(sourceEnd, micros(shift)), fps));
      // Keep the last sample of a complete sound unless the next cut needs its frame.
      if (wholeEnd) {
        if (clipEnd(clip) === before.duration) endsWithSound = true;
        end = Math.min(last, follower?.start ?? last);
      } else if (follower?.clip.start !== clipEnd(clip)) {
        end = Math.min(end, last);
      }
    }
    measure(oldStart, start, true);
    measure(oldEnd, end, true);
    if (end <= start)
      throw new TimelineError(
        "out_of_bounds",
        `${name} would be shorter than one frame at the new rate.`,
      );

    const { title } = clip;
    const region = shownRegion(clip);
    if (window.reference && !clip.startRef)
      throw new TimelineError(
        "unsupported",
        `Cannot preserve the referenced start on ${name}.`,
      );
    const authoredStart = subtract(frames(clip.start, oldRate), micros(shift));
    const source = sourceAtEdge(
      clip,
      authoredStart,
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
    const retimed = {
      ...original,
      ...source,
      // A take without its own frame rate counts frames on the project grid.
      ...(clip.versions && {
        versions: versionsAtEdge(
          clip,
          source.mediaStart,
          authoredStart,
          frames(start, fps),
          oldRate,
          fps,
        ),
      }),
      // The source map is stored in whole microseconds.
      mediaStart:
        source.mediaStart !== null && Math.abs(source.mediaStart) <= 1e-6
          ? 0
          : source.mediaStart,
      start,
      duration: end - start,
      fadeIn,
      fadeOut,
      ...(clip.pictureFadeIn && {
        pictureFadeIn: local(clip.pictureFadeIn, 1),
      }),
      ...(clip.pictureFadeOut && {
        pictureFadeOut: local(clip.pictureFadeOut, 1),
      }),
      transitionIn,
      transitionOut: retimeTransition(clip.transitionOut, oldEnd, end),
      keyframes: retimeKeyframes(clip.keyframes, (frame) => {
        const time = add(oldStart, frames(frame, oldRate));
        measure(time, snap(time));
        const position = fraction(
          time.n * BigInt(fps.num),
          time.d * BigInt(fps.den),
        );
        return secondsOf(position) - start;
      }),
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
    if (region?.zoomWindow && retimed.region?.zoomWindow) {
      const { offset, duration } = region.zoomWindow;
      const origin = subtract(oldStart, frames(offset, oldRate));
      const first = snap(origin);
      retimed.region.zoomWindow.offset = start - first;
      retimed.region.zoomWindow.duration =
        snap(add(origin, frames(duration, oldRate))) - first;
    }
    const validated = ClipSchema.safeParse(retimed);
    if (!validated.success)
      throw new TimelineError(
        "unsupported",
        `The timing controls on ${name} cannot fit the new frame grid.`,
      );
    // Rounding can leave two fades a frame too long for the clip together.
    const clipAtRate = fitPictureFades(validated.data);
    const physical = elementClip(clipAtRate, fps);
    if (
      physical.start < 0 ||
      (physical.mediaStart !== null && physical.mediaStart < -1e-6)
    )
      throw new TimelineError(
        "out_of_bounds",
        `${name} needs more media before its start at the new rate.`,
      );
    return clipAtRate;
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

/** A copied composition on another frame grid. Clips outside `copied` are never read, so they may not fit it. */
export function regridClipboard(
  parsed: ParsedComposition,
  copied: ReadonlySet<string>,
  fps: ProjectFormat["fps"],
): ParsedComposition {
  const format = { ...compositionSize(parsed.root), fps };
  const { clips } = parsed.timeline;
  const { timeline } = planFormat(
    {
      ...parsed,
      timeline: {
        ...parsed.timeline,
        clips: clips.filter(({ id }) => copied.has(id)),
      },
    },
    emptyTimelineSettings(),
    parsed.mediaLengths,
    format,
  );
  const planned = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const regridded = {
    ...parsed.timeline,
    fps,
    clips: clips.map((clip) => planned.get(clip.id) ?? clip),
  };
  return parseComposition(
    patchComposition(
      parsed,
      regridded,
      new Map(),
      undefined,
      undefined,
      undefined,
      format,
    ),
    settingsOf(regridded),
    {
      scope: parsed.scope,
      fonts: parsed.fonts,
      mediaLengths: parsed.mediaLengths,
      silentMedia: silentVersions(parsed.timeline),
    },
  );
}
