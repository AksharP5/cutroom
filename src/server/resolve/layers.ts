import { AsyncLocalStorage } from "node:async_hooks";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { elementBounds } from "../../shared/timeline/clipTiming";
import { sameTransition } from "../../shared/timeline/transition";
import { trackMix } from "../../shared/timeline/tracks";
import type { ParsedComposition } from "../timeline/composition";
import { applyTrackMix } from "../timeline/composition";

/**
 * The composition HTML a layer render draws, by absolute source path. The Resolve export sets it
 * around the render request it makes; nothing a client sends reaches it.
 */
export const layerSources = new AsyncLocalStorage<Record<string, string>>();

/** One video track's clips that Resolve can't open, rendered together with transparency. */
export interface LayerTrack {
  track: number;
  /** Composition frames the render covers, end exclusive. */
  start: number;
  end: number;
  clips: Clip[];
  /** The exported layer includes the picture from lower tracks where its effect needs it. */
  flatten: boolean;
  /**
   * Each clip's transitions into a clip Resolve opens itself. The render runs the clip's picture
   * on, unfaded, under them, so Resolve draws the transition with those frames as handles.
   */
  handles: ReadonlyMap<string, readonly TransitionEdge[]>;
}

export type TransitionEdge = "in" | "out";

/** A layer render takes about ten seconds to start, as long as capturing ten seconds of nothing. */
const LAYER_GAP_SECONDS = 10;

const isZoomLayer = (clip: Clip) =>
  clip.adjustment && clip.region?.effect === "zoom";

/**
 * Render each track's ordinary graphics together, in one file per stretch of nearby clips. An
 * adjustment replaces lower
 * tracks only for its own cut, so render it separately from transparent graphics.
 */
export function layerTracks(
  timeline: Timeline,
  native: ReadonlySet<string>,
): LayerTrack[] {
  const { hidden } = trackMix(timeline);
  const byTrack = new Map<number, Clip[]>();
  const byTrackEnd = new Map<number, Map<number, Clip[]>>();
  const byTrackStart = new Map<number, Map<number, Clip[]>>();
  const addCut = (
    index: Map<number, Map<number, Clip[]>>,
    track: number,
    cut: number,
    clip: Clip,
  ) => {
    let cuts = index.get(track);
    if (!cuts) {
      cuts = new Map();
      index.set(track, cuts);
    }
    let atCut = cuts.get(cut);
    if (!atCut) {
      atCut = [];
      cuts.set(cut, atCut);
    }
    atCut.push(clip);
  };
  const layers: LayerTrack[] = [];
  for (const clip of timeline.clips) {
    if (clip.transitionOut)
      addCut(byTrackEnd, clip.track, clip.start + clip.duration, clip);
    if (clip.transitionIn) addCut(byTrackStart, clip.track, clip.start, clip);
    if (
      isAudioKind(clip.kind) ||
      native.has(clip.id) ||
      (clip.adjustment && !clip.grade && (!clip.region || isZoomLayer(clip))) ||
      !clip.enabled ||
      hidden.has(clip.track)
    )
      continue;
    if (clip.adjustment) {
      layers.push({
        track: clip.track,
        start: clip.start,
        end: clip.start + clip.duration,
        clips: [clip],
        flatten: true,
        handles: new Map(),
      });
      continue;
    }
    const clips = byTrack.get(clip.track);
    if (clips) clips.push(clip);
    else byTrack.set(clip.track, [clip]);
  }
  // Clips further apart than a layer render's startup costs get their own file, so a track
  // of titles minutes apart never captures the empty minutes between them.
  const apart = Math.round(
    (LAYER_GAP_SECONDS * timeline.fps.num) / timeline.fps.den,
  );
  for (const [track, clips] of byTrack) {
    let layer: LayerTrack | undefined;
    for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
      const end = clip.start + clip.duration;
      if (layer && clip.start - layer.end <= apart) {
        layer.clips.push(clip);
        layer.end = Math.max(layer.end, end);
        continue;
      }
      layer = {
        track,
        start: clip.start,
        end,
        clips: [clip],
        flatten: false,
        handles: new Map(),
      };
      layers.push(layer);
    }
  }
  for (const layer of layers) {
    const handles = new Map<string, TransitionEdge[]>();
    let layerClips: ReadonlySet<Clip> | undefined;
    const opens = (clip: Clip, edge: TransitionEdge) => {
      const transition = edge === "in" ? clip.transitionIn : clip.transitionOut;
      if (!transition) return false;
      const cut = edge === "in" ? clip.start : clip.start + clip.duration;
      const candidates = (edge === "in" ? byTrackEnd : byTrackStart)
        .get(clip.track)
        ?.get(cut);
      if (!candidates) return false;
      layerClips ??= new Set(layer.clips);
      // A transition between two clips of one render is drawn into it.
      return candidates.some(
        (other) =>
          !layerClips!.has(other) &&
          sameTransition(
            transition,
            edge === "in" ? other.transitionOut : other.transitionIn,
          ),
      );
    };
    for (const clip of layer.clips) {
      if (!clip.transitionIn && !clip.transitionOut) continue;
      const edges: TransitionEdge[] = [];
      if (opens(clip, "in")) edges.push("in");
      if (opens(clip, "out")) edges.push("out");
      if (!edges.length) continue;
      handles.set(clip.id, edges);
      const bounds = elementBounds(clip);
      if (edges.includes("in"))
        layer.start = Math.min(layer.start, bounds.start);
      if (edges.includes("out")) layer.end = Math.max(layer.end, bounds.end);
    }
    layer.handles = handles;
  }
  return layers.sort((a, b) => a.track - b.track || a.start - b.start);
}

/** A nested timeline or scene, which can have sound of its own. */
export const isScene = (clip: Clip) => clip.kind === "composition";

/**
 * The composition with only one layer showing: that track's clips (and, under a blur or
 * highlight, every track below it) plus the zoom layers that move them. `scenesHeard` are the scenes that keep
 * their sound; nothing else has any.
 */
export function layerHtml(
  parsed: ParsedComposition,
  layer: LayerTrack,
  scenesHeard: ReadonlySet<string> = new Set(),
) {
  const { timeline } = parsed;
  const shown = new Set(layer.clips.map((clip) => clip.id));
  const order = timeline.tracks
    .filter((track) => track.kind === "video")
    .map((track) => track.index)
    .sort((a, b) => a - b);
  const below = (track: number) =>
    layer.flatten && order.indexOf(track) < order.indexOf(layer.track);
  const shows = (clip: Clip) =>
    !isAudioKind(clip.kind) &&
    (shown.has(clip.id) || isZoomLayer(clip) || below(clip.track));
  // An exported grade replaces the lower picture. A timeline backdrop prevents
  // Resolve from blending the same translucent footage a second time.
  const replacesPicture = layer.clips.some(
    (clip) => clip.adjustment && clip.grade,
  );
  // Titles and scenes keep transparency around their own picture.
  const id = parsed.root.attrs["data-composition-id"];
  const clear = replacesPicture
    ? "<style>html{background-color:#000}</style>"
    : transparentLayerStyle(id);
  const html = applyTrackMix(
    {
      ...parsed,
      timeline: {
        ...timeline,
        tracks: timeline.tracks.map((track) => ({
          ...track,
          muted: true,
          solo: false,
        })),
        clips: timeline.clips.map((clip) =>
          shows(clip) ? clip : { ...clip, enabled: false },
        ),
      },
    },
    layer.handles,
    // Resolve grades and mixes the whole timeline itself, so a layer never carries the look or Main.
    scenesHeard,
  );
  return /<\/head>/i.test(html)
    ? html.replace(/<\/head>/i, () => `${clear}</head>`)
    : `${clear}${html}`;
}

/** How far a whole export is, from 5 to 95, when each layer counts by the frames it draws. */
export function layerProgress(
  drawn: readonly number[],
  index: number,
  percent: number,
) {
  const sum = (frames: readonly number[]) =>
    frames.reduce((total, count) => total + count, 0);
  return (
    5 +
    (90 * (sum(drawn.slice(0, index)) + (drawn[index]! * percent) / 100)) /
      sum(drawn)
  );
}

/** A CSS string; `<` is escaped too, so the value can never close the style element. */
const cssString = (value: string) =>
  `"${value.replace(/[\0-\x1f\x7f"\\<]/g, (character) => `\\${character.charCodeAt(0).toString(16)} `)}"`;

export const transparentLayerStyle = (id: string | undefined) =>
  `<style>html,body${id ? `,[data-composition-id=${cssString(id)}]` : ""}{background:transparent!important}</style>`;
