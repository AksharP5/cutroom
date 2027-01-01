import { resolveClip } from "../../shared/timeline/clipTiming";
import { frames, sourceAt, sourceSeconds } from "../../shared/timeline/piece";
import type { Piece, SourceTime } from "../../shared/timeline/piece";
import { frameTime, toSeconds } from "../../shared/timeline/apply";
import { framesAfter, framesBefore } from "../../shared/timeline/transition";
import {
  elementSpan,
  regionZooms,
  zoomAt,
} from "../../shared/timeline/regionStyle";
import type { Zoom } from "../../shared/timeline/regionStyle";
import { isAudioKind } from "../../shared/timeline/schema";
import { LOOK_ID, lookClip, lookLayer } from "../../shared/timeline/look";
import { angleOf, sceneRuns } from "../../shared/timeline/scene";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import type { PipelinePlan } from "../../shared/pipeline";

type Plan = Exclude<PipelinePlan, { reason: string }>;
type Fit = Plan["drawable"][string];

export interface Shown {
  clip: Clip;
  fit: Fit;
  /** Source seconds the runtime seeks this clip's media to at the frame, read on first use. */
  readonly time: number;
  /**
   * The source time export selects this clip's picture at, exactly. Exact arithmetic, so only
   * a picture that is drawn asks for it, not every frame a lookahead visits.
   */
  source: () => SourceTime;
  /** The clip's own opacity as its transitions animate it. */
  opacity: number;
  brightness: number;
  /** A zoom on the picture at the frame, as `zoomAt` places it; null when nothing zooms it. */
  zoom: ReturnType<typeof zoomAt> | null;
}

type ShownAdjustment = {
  clip: Clip;
  /** Apply after this many pictures have been drawn. */
  after: number;
};

/** Clips are immutable snapshots, so each resolves once per timeline. */
const pieces = new WeakMap<Clip, Piece>();
const zoomsOf = new WeakMap<
  Timeline,
  { plan: Plan; byId: Map<string, Zoom> }
>();
/** Each picture's zoom by clip id, as the timeline's region stylesheet animates it. */
function timelineZooms(timeline: Timeline, plan: Plan) {
  const kept = zoomsOf.get(timeline);
  if (kept?.plan === plan) return kept.byId;
  const byId = new Map(
    [...regionZooms(timeline, plan)].map(([clip, zoom]) => [clip.id, zoom]),
  );
  zoomsOf.set(timeline, { plan, byId });
  return byId;
}
const placementsOf = new WeakMap<
  Timeline,
  { plan: Plan; at: (clip: Clip, frame: number) => Clip | null }
>();
/**
 * A scene clip as it is placed at a frame, from the layout runs its saved placement or keyframes
 * are written from, or null when its files are not measured yet. Each run is one clip, made once.
 */
export function scenePlacements(timeline: Timeline, plan: Plan) {
  const kept = placementsOf.get(timeline);
  if (kept?.plan === plan) return kept.at;
  const runs = sceneRuns(timeline, plan);
  const placed = new WeakMap<Clip, { from: number; clip: Clip }[] | null>();
  const at = (clip: Clip, frame: number) => {
    let pieces = placed.get(clip);
    if (pieces === undefined) {
      try {
        pieces = runs(clip).map(({ frame: from, placement }) => ({
          from,
          clip: {
            ...clip,
            ...placement,
            crop: clip.sceneSteps
              ? placement.crop
              : (clip.crop ?? placement.crop),
          },
        }));
      } catch {
        pieces = null;
      }
      placed.set(clip, pieces);
    }
    const local = frame - clip.start;
    return (
      (pieces?.findLast(({ from }) => from <= local) ?? pieces?.[0])?.clip ??
      null
    );
  };
  placementsOf.set(timeline, { plan, at });
  return at;
}
function clipPiece(clip: Clip, fps: Timeline["fps"]) {
  let piece = pieces.get(clip);
  if (!piece) pieces.set(clip, (piece = resolveClip(clip, fps)));
  return piece;
}

/** The frame a clip's element ends at, which runs on through its transition out. */
const clipEnd = (clip: Clip) =>
  clip.start +
  clip.duration +
  (clip.transitionOut ? framesAfter(clip.transitionOut) : 0);

type FrameLayers = {
  pictures: Shown[];
  /**
   * Cutouts above every HyperFrames layer at the frame, such as a presenter over a title, drawn
   * on the canvas over the preview. Only clips with their background removed go there.
   */
  above?: Shown[];
  adjustments?: ShownAdjustment[];
  /**
   * The adjustments with titles or images beneath them, which show ungraded in the preview above
   * the graded footage, since this browser cannot draw HTML into the canvas that grades.
   */
  htmlUngraded?: string[];
};

type Owner = Fit | "hyperframes";
/**
 * Who draws a video clip: the plan's verdict, or for a piece an edit just made, such as the
 * razor's, the verdict of the clip it came from. Null when neither is known.
 */
export function clipOwner(timeline: Timeline, plan: Plan) {
  const order = new Map(plan.order.map((id, index) => [id, index]));
  const named = (id: string): Owner | undefined => {
    if (Object.hasOwn(plan.drawable, id)) return plan.drawable[id]!;
    if (Object.hasOwn(plan.hyperframes, id)) return "hyperframes";
  };
  return (clip: Clip): Owner | null => {
    const owner = named(clip.id);
    if (owner === "hyperframes") return owner;
    if (clip.sourceRestrictions?.grade) return null;
    if (owner) return owner;
    // A neighbour's fit says nothing about this piece's keyframes.
    if (order.has(clip.id) || clip.keyframes) return null;
    // A piece an edit just made, such as the razor's, draws as the clip it came from until the
    // next plan names it: its neighbour on the track, or else any clip of the file, if they agree.
    const known = timeline.clips.filter(
      (other) => other.src === clip.src && named(other.id),
    );
    const neighbour = known.find(
      (other) =>
        other.track === clip.track &&
        (other.start + other.duration === clip.start ||
          clip.start + clip.duration === other.start),
    );
    if (neighbour) return named(neighbour.id)!;
    const owners = new Set(known.map((other) => named(other.id)!));
    return owners.size === 1 ? [...owners][0]! : null;
  };
}

/**
 * Which drawable video clips show at a frame, bottom first, and how their transitions draw them.
 * HyperFrames draws the plan's other videos above them. Null when a video the plan never
 * classified shows there, or an edit has put one of HyperFrames' videos beneath one of the
 * pipeline's, so the frame needs HyperFrames.
 *
 * A clip's element runs across its transitions: it starts `framesBefore` its first frame and ends
 * `framesAfter` its last. Cutroom's transitions sheet animates it in element-local seconds. A cross
 * dissolve fades only the clip later in the document; a dip takes the picture to black and back.
 */
function layerQuery(
  timeline: Timeline,
  plan: Plan,
  from: number,
  to: number,
  drawsHtml: boolean,
  draftClip?: string,
  drafted?: (clip: Clip) => Clip,
) {
  const { fps } = timeline;
  const zooms = timelineZooms(timeline, plan);
  const placedAt = scenePlacements(timeline, plan);
  const fractional = new Set(plan.fractional);
  const order = new Map(plan.order.map((id, index) => [id, index]));
  const off = new Set(
    timeline.tracks.filter((track) => !track.enabled).map(({ index }) => index),
  );
  const ownerOf = clipOwner(timeline, plan);
  // The lookahead visits every frame in the window. Prepare its metadata and candidate
  // intervals once; ownership still sees the whole timeline, including clips outside it.
  type Candidate = { clip: Clip; first: number; end: number };
  const candidates: Candidate[] = [];
  let adjustmentCandidates: Candidate[] | undefined;
  for (const clip of timeline.clips) {
    if (isAudioKind(clip.kind) || !clip.enabled || off.has(clip.track))
      continue;
    // The timeline rounds a clip's start and duration separately. Leave a frame on either
    // edge of an authored fractional interval for HyperFrames' continuous-time boundary.
    const pad = fractional.has(clip.id) ? 1 : 0;
    const first =
      clip.start -
      (clip.transitionIn ? framesBefore(clip.transitionIn) : 0) -
      pad;
    const end = clipEnd(clip) + pad;
    if (end <= from || first > to) continue;
    if (clip.adjustment) {
      if (clip.grade || clip.id === draftClip) {
        (adjustmentCandidates ??= []).push({ clip, first, end });
        continue;
      }
      if (!clip.region && !clip.sourceRestrictions?.grade) continue;
    }
    candidates.push({ clip, first, end });
  }
  // The look grades like an adjustment layer above every track, over the whole timeline. While its
  // grade is drafted it draws even before the first look is saved.
  const look = draftClip === LOOK_ID ? lookClip(timeline) : lookLayer(timeline);
  if (look && look.duration > from)
    (adjustmentCandidates ??= []).push({
      clip: look,
      first: 0,
      end: look.duration,
    });
  return (frame: number): FrameLayers | null => {
    const shown: (Shown & { level: number; index: number })[] = [];
    const hyperframes: {
      level: number;
      index: number;
      track: number;
      video: boolean;
    }[] = [];
    for (const candidate of candidates) {
      const { first, end } = candidate;
      let { clip } = candidate;
      if (frame < first || frame >= end) continue;
      // A blur or highlight reads the pictures beneath it, which only HyperFrames composites.
      if (
        clip.adjustment &&
        (clip.sourceRestrictions?.grade || clip.region?.effect !== "zoom")
      )
        return null;
      const level = plan.trackZ[String(clip.track)] ?? 0;
      const index = order.get(clip.id) ?? Infinity;
      const fit = clip.kind === "video" ? ownerOf(clip) : "hyperframes";
      if (!fit) return null;
      if (fit === "hyperframes") {
        // What it blends with lies on the pipeline's canvas, which the preview cannot read.
        if (clip.style.blend) return null;
        hyperframes.push({
          level,
          index,
          track: clip.track,
          video: clip.kind === "video",
        });
        continue;
      }
      if (clip.mediaStart === null) return null;
      // A scene places the clip from its file's role and size, ahead of the saved fields that
      // a pending edit has not placed yet, such as a piece the razor just cut.
      if (clip.sceneSteps || (clip.scene && !plan.boxes?.[clip.id])) {
        const placed = placedAt(clip, frame);
        // An angle its layout hides draws nothing there, as the export leaves it out.
        if (placed && !placed.enabled) continue;
        if (placed) clip = placed;
        else if (clip.sceneSteps) return null;
      }
      if (drafted) clip = drafted(clip);
      const partner = (edge: "in" | "out") =>
        timeline.clips.find(
          (other) =>
            other.track === clip.track &&
            (edge === "in"
              ? other.start + other.duration === clip.start &&
                other.transitionOut
              : other.start === clip.start + clip.duration &&
                other.transitionIn),
        );
      // The earlier of a dissolving pair in the document holds; the later one fades.
      const under = (edge: "in" | "out") => {
        const other = partner(edge);
        return (
          !!other &&
          (order.get(clip.id) ?? Infinity) < (order.get(other.id) ?? Infinity)
        );
      };
      // Animations run on the attributes as written, in seconds rounded to six decimals, so a
      // frame exactly halfway through a dip falls on the same side of it as in HyperFrames.
      const local = frameTime(frame, fps) - toSeconds(first, fps);
      const length = toSeconds(end - first, fps);
      const still = clip.opacity ?? 1;
      let opacity = still;
      let brightness = 1;
      const transitionIn = clip.transitionIn;
      if (transitionIn) {
        const duration = toSeconds(transitionIn.duration, fps);
        const progress = local / duration;
        if (progress < 1)
          if (transitionIn.kind === "dip") {
            opacity = progress < 0.5 ? 0 : 1;
            brightness = progress < 0.5 ? 0 : (progress - 0.5) * 2;
          } else if (!under("in")) opacity = still * progress;
      }
      const transitionOut = clip.transitionOut;
      if (transitionOut) {
        const duration = toSeconds(transitionOut.duration, fps);
        const progress = Math.min(1, (local - (length - duration)) / duration);
        if (progress >= 0)
          if (transitionOut.kind === "dip") {
            opacity = progress < 0.5 ? still + (1 - still) * progress * 2 : 0;
            brightness = progress < 0.5 ? 1 - progress * 2 : 0;
          } else if (!under("out")) opacity = still * (1 - progress);
      }
      const { pictureFadeIn, pictureFadeOut } = clip;
      if (pictureFadeIn)
        opacity *= Math.min(1, local / toSeconds(pictureFadeIn, fps));
      if (pictureFadeOut)
        opacity *= Math.min(
          1,
          (length - local) / toSeconds(pictureFadeOut, fps),
        );
      let exact: SourceTime | undefined;
      const source = () =>
        (exact ??= sourceAt(clipPiece(clip, fps), frames(frame, fps)));
      const zoom = zooms.get(clip.id);
      shown.push({
        clip,
        fit,
        get time() {
          // The runtime seeks just past the frame's start, as HyperFrames does.
          return sourceSeconds(source()) + 1e-5;
        },
        source,
        opacity,
        brightness,
        // The runtime runs a clip's animations from its element's start, never before it.
        zoom: zoom
          ? zoomAt(
              zoom,
              Math.max(
                0,
                frameTime(frame, fps) - toSeconds(elementSpan(clip).start, fps),
              ),
              fps,
              plan,
            )
          : null,
        level,
        index,
      });
    }
    const below = (
      a: { level: number; index: number },
      b: { level: number; index: number },
    ) => a.level < b.level || (a.level === b.level && a.index < b.index);
    const sorted = (layers: typeof shown) =>
      layers
        .sort((a, b) => a.level - b.level || a.index - b.index)
        .map(({ level: _level, index: _index, ...rest }) => rest);
    const lower = shown.filter((layer) =>
      hyperframes.every((other) => below(layer, other)),
    );
    const upper = shown.filter((layer) => !lower.includes(layer));
    // A picture between HyperFrames layers, or an uncut or blended one above them, needs HyperFrames.
    if (
      upper.some(
        (layer) =>
          !layer.clip.background ||
          layer.clip.style.blend ||
          hyperframes.some((other) => !below(other, layer)),
      )
    )
      return null;
    const pictures = sorted(lower);
    const above = upper.length ? sorted(upper) : undefined;
    if (!adjustmentCandidates) return { pictures, above };

    let graded: ShownAdjustment[] | undefined;
    let htmlUngraded: string[] | undefined;
    for (const { clip, first, end } of adjustmentCandidates) {
      if (frame < first || frame >= end) continue;
      if (above) return null;
      if (clip.region || fractional.has(clip.id)) return null;
      // An HTML layer beneath the adjustment needs the native compositor where it can grade
      // HTML. Elsewhere a title or image shows ungraded above the graded footage, but a video
      // the pipeline cannot draw leaves the whole frame to HyperFrames, ungraded.
      const beneath = hyperframes.filter((other) => other.track < clip.track);
      if (beneath.length) {
        if (drawsHtml || beneath.some((other) => other.video)) return null;
        (htmlUngraded ??= []).push(clip.id);
      }
      // A stacking order that cannot put the track boundary between two pictures needs it too.
      const next = pictures.findIndex(
        (picture) => picture.clip.track >= clip.track,
      );
      const after = next === -1 ? pictures.length : next;
      if (
        pictures.slice(after).some((picture) => picture.clip.track < clip.track)
      )
        return null;
      (graded ??= []).push({ clip, after });
    }
    graded?.sort((a, b) => a.clip.track - b.clip.track);
    return { pictures, above, adjustments: graded, htmlUngraded };
  };
}

export function shownAt(timeline: Timeline, plan: Plan, frame: number) {
  return (
    layerQuery(timeline, plan, frame, frame, true)(frame)?.pictures ?? null
  );
}

/** An opaque, unblended picture with no exposed edges or removed background covers everything beneath it. */
export function coversFrame({
  clip,
  fit,
  opacity,
  brightness,
}: Pick<Shown, "clip" | "opacity" | "brightness"> & { fit?: Fit }) {
  return (
    opacity === 1 &&
    brightness === 1 &&
    // A cutout or a blend shows what lies beneath it.
    !clip.background &&
    !clip.style.blend &&
    !clip.style.mask &&
    fit !== "contain" &&
    !clip.x &&
    !clip.y &&
    (clip.scaleX ?? 1) >= 1 &&
    (clip.scaleY ?? 1) >= 1 &&
    !clip.rotation &&
    !Object.values(clip.crop ?? {}).some(Boolean)
  );
}

/** Hide pictures and adjustments that an opaque picture fully covers. */
function visible(all: FrameLayers | null): FrameLayers | null {
  if (!all) return null;
  const covering = all.pictures.findLastIndex(coversFrame);
  if (covering <= 0) return all;
  return {
    ...all,
    pictures: all.pictures.slice(covering),
    adjustments: all.adjustments
      ?.filter(({ after }) => after > covering)
      .map(({ clip, after }) => ({ clip, after: after - covering })),
  };
}

export function visibleAt(timeline: Timeline, plan: Plan, frame: number) {
  return frameLayersAt(timeline, plan, frame, true)?.pictures ?? null;
}

export function waitingForAngle(
  timeline: Timeline,
  frame: number,
  layers: Shown[],
  preparing: (src: string) => boolean,
) {
  return layers.some(({ clip }) => {
    if (!clip.link || !(clip.scene || clip.sceneSteps)) return false;
    const angle = angleOf(timeline, clip);
    if (!angle) return false;
    return timeline.clips.some((other) => {
      if (
        other.link !== clip.link ||
        frame < other.start ||
        frame >= other.start + other.duration
      )
        return false;
      const partner = angleOf(timeline, other);
      return partner && partner.role !== angle.role && preparing(partner.src);
    });
  });
}

/**
 * `drawsHtml`: whether the browser can draw HTML into a canvas, as `drawsHtml` in setting.ts.
 * `drafted`: a clip with the placement being dragged on it, which can uncover what lies beneath.
 */
export function frameLayersAt(
  timeline: Timeline,
  plan: Plan,
  frame: number,
  drawsHtml: boolean,
  draftClip?: string,
  drafted?: (clip: Clip) => Clip,
) {
  return visible(
    layerQuery(
      timeline,
      plan,
      frame,
      frame,
      drawsHtml,
      draftClip,
      drafted,
    )(frame),
  );
}

/** The frames in a range from which the preview draws the footage again, after the pipeline did. */
export function handBacks(
  timeline: Timeline,
  plan: Plan,
  from: number,
  to: number,
  drawsHtml: boolean,
): number[] {
  const at = layerQuery(timeline, plan, from, to, drawsHtml);
  const found: number[] = [];
  let drawn = at(from) !== null;
  for (let frame = from + 1; frame <= to; frame++) {
    const draws = at(frame) !== null;
    if (drawn && !draws) found.push(frame);
    drawn = draws;
  }
  return found;
}

/** The page takes its video off up to this many frames before the canvas draws the next picture. */
const HANDOVER = 2;

/**
 * What the canvas draws at a frame during Play. The page and the canvas reach the screen on their
 * own, so beneath a HyperFrames video about to end, the picture that follows it is drawn already.
 */
export function playingLayersAt(
  timeline: Timeline,
  plan: Plan,
  frame: number,
  layersAt: (frame: number) => FrameLayers | null,
) {
  const shown = layersAt(frame);
  if (!shown || shown.above) return shown;
  const ending = timeline.clips.filter((clip) => {
    if (clip.kind !== "video" || !clip.enabled || frame < clip.start)
      return false;
    const left = clipEnd(clip) - frame;
    return left > 0 && left <= HANDOVER;
  });
  if (!ending.length) return shown;
  const ownerOf = clipOwner(timeline, plan);
  const last = ending.find(
    (clip) =>
      ownerOf(clip) === "hyperframes" &&
      timeline.tracks.some(
        ({ index, enabled }) => index === clip.track && enabled,
      ) &&
      !clip.keyframes &&
      !clip.transitionOut &&
      !clip.pictureFadeOut &&
      coversFrame({ clip, opacity: clip.opacity ?? 1, brightness: 1 }),
  );
  if (!last) return shown;
  const next = layersAt(clipEnd(last));
  return next && !next.above ? next : shown;
}

/** A clip that comes into view at `frame`: it starts there, or what covered it ends. */
export interface Appearance {
  frame: number;
  layer: Shown;
  /** The clip of the same file it takes over from, at that clip's last frame. */
  after: Shown | null;
}

/**
 * Every clip that comes into view after `from` and up to `to`, in time order, whether it starts
 * there or a clip above it stops covering it. Each needs its opening decoded before the clock
 * gets there, including the first pipeline frame after a native range.
 */
export function appearances(
  timeline: Timeline,
  plan: Plan,
  from: number,
  to: number,
  drawsHtml: boolean,
): Appearance[] {
  const at = layerQuery(timeline, plan, from, to, drawsHtml);
  const found: Appearance[] = [];
  const start = visible(at(from));
  let before = [...(start?.pictures ?? []), ...(start?.above ?? [])];
  for (let frame = from + 1; frame <= to; frame++) {
    const shown = visible(at(frame));
    const layers = shown && [...shown.pictures, ...(shown.above ?? [])];
    if (!layers) {
      before = [];
      continue;
    }
    const isIn = (list: Shown[], { clip }: Shown) =>
      list.some((other) => other.clip.id === clip.id);
    for (const layer of layers) {
      if (isIn(before, layer)) continue;
      const sameFile = (other: Shown) => other.clip.src === layer.clip.src;
      const after = before.find(
        (other) => sameFile(other) && !isIn(layers, other),
      );
      const alone = layers.filter(sameFile).length === 1;
      found.push({ frame, layer, after: (alone && after) || null });
    }
    before = layers;
  }
  return found;
}
