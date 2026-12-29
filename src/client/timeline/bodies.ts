import {
  rampSourceSeconds,
  readClipSource,
} from "../../shared/timeline/clipTiming";
import { localMediaPath, mediaSettings, peakLevels } from "../../shared/media";
import type { AudioTrackRole, Clip, Fps } from "../../shared/timeline/schema";
import { clipEnd } from "../../shared/timeline/apply";
import {
  CLIP_GAP_MIN_WIDTH,
  CAPTION_NAME_MIN_HEIGHT,
  NAME_STRIP_MIN_HEIGHT,
  canvasPixel,
  clipBox,
  clipNamed,
  changedFrames,
  clipRuns,
  pictureSound,
  clipsInRange,
  joinsClipBodies,
  filmTileOffsets,
  frameStep,
  peakLevel,
  waveRanges,
  rowsBetween,
  sourceSecondsPerPixel,
  tileTime,
} from "./math";
import type { FrameRange, Row, TrackClips } from "./math";
import {
  attachTimelineTiles,
  PEAK_CHUNK,
  createTimelineMedia,
  filmTileAt,
} from "./media";
import { volumeLane, waveformScale } from "./mix";
import { clipFades } from "../../shared/timeline/mix";
import type { ViewState } from "./view";
import { clipVisible } from "../../shared/timeline/tracks";
import type { TrackMix } from "../../shared/timeline/tracks";
import type { CaptionLine, CaptionLines } from "./captions";
import type { BeatsOf } from "../../shared/timeline/beats";
import { transport } from "../edit/transport";

export interface BodyScene {
  /** A gesture shows provisional positions until the edit commits. */
  preview?: boolean;
  rows: readonly Row[];
  tracks: ReadonlyMap<number, TrackClips>;
  fps: Fps;
  imageSources: ReadonlyMap<string, string>;
  mix: TrackMix;
  /** Clips whose file is gone. Their boxes say so, and nothing is drawn over them. */
  offline: ReadonlySet<string>;
  /** Dense Fit clips whose backgrounds, as well as their media, are on the canvas. */
  canvasClips: ReadonlySet<string>;
}

export interface CanvasClipBox {
  clip: Clip;
  row: Row;
  left: number;
  right: number;
  width: number;
  top: number;
  height: number;
}

function canvasClipBox(
  clip: Clip,
  row: Row,
  ppf: number,
  shift?: { x: number; y: number },
): CanvasClipBox {
  const { left, right, width } = clipBox(clip, ppf);
  const dx = shift?.x ?? 0;
  return {
    clip,
    row,
    left: left + dx,
    right: right + dx,
    width,
    top: row.top + 1 + (shift?.y ?? 0),
    height: row.height - 2,
  };
}
const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a === b || (a.size === b.size && [...a].every((id) => b.has(id)));

/**
 * The frames to redraw when only clips changed between two scenes, or null when more did.
 */
function redrawnFrames(
  previous: BodyScene,
  next: BodyScene,
  ppf: number,
): FrameRange | null {
  if (
    previous.rows !== next.rows ||
    previous.fps !== next.fps ||
    previous.imageSources !== next.imageSources ||
    previous.mix !== next.mix ||
    previous.offline !== next.offline ||
    !sameIds(previous.canvasClips, next.canvasClips)
  )
    return null;
  return changedFrames(previous.tracks, next.tracks, ppf);
}

export type Bodies = ReturnType<typeof createBodies>;
/** A clip's way from where it was drawn to where it is, as its box takes it. */
export interface Slide {
  id: string;
  x: number;
  y: number;
  duration: number;
  /** Progress at a fraction of the duration, from 0 to 1. */
  ease(time: number): number;
}

/** Waveform columns for one row, by whether their clip is on, and by colour. */
const paths = () => ({
  /** The loudest moments of a column that holds many, under how loud it is throughout. */
  reach: { audio: new Path2D(), video: new Path2D(), voiceover: new Path2D() },
  on: { audio: new Path2D(), video: new Path2D(), voiceover: new Path2D() },
  off: { audio: new Path2D(), video: new Path2D(), voiceover: new Path2D() },
});

/** The view rests this long before single frames are asked for, so a zoom asks once. */
const SETTLE_MS = 150;
/** Scene pictures wait this long after the last change, so dragging an edge asks for one picture. */
const SCENE_SETTLE_MS = 400;
/** Height of the sound strip along the bottom of a video clip's filmstrip. */
const BAND = 12;
const BAND_SCRIM = 0.82;
/** From this much sound in one stored peak, a column is drawn from several of the next finer level. */
const DENSE_SECONDS = 0.1;
const WAVE_REACH = 0.4;
const NO_FADES = { fadeIn: 0, fadeOut: 0 };
/** A caption line narrower than this joins its neighbours, so a zoomed-out lane shows stretches of speech. */
const LINE_MIN = 4;
/** Lines this close at that scale draw as one stretch. */
const LINE_JOIN = 2;
const LINE_INSET = 4;
/** Beats closer than this leave some out, so a song at Fit shows its pulse rather than a solid band. */
const BEAT_GAP = 6;
const bucketSeconds = (level: number) =>
  peakLevels[level]! / mediaSettings.peakSampleRate;

/** The colour family a clip draws in: an audio track's role wins over clip-kind inference. */
export function clipLook(
  clip: Pick<Clip, "kind">,
  pictured: boolean,
  role?: AudioTrackRole | null,
): Clip["kind"] {
  if (role === "dialogue" || role === "voiceover") return "voiceover";
  if (role === "music" || role === "effects") return "audio";
  return pictured ? "voiceover" : clip.kind;
}

/**
 * Draws what is inside clip bodies, filmstrips and waveforms, on one canvas over the lanes. The
 * canvas is two views wide and sits in the scrolling content, so scrolling moves it on the
 * compositor; it is drawn again when the zoom changes, when the view leaves it, and when media
 * arrives. React never renders for any of it.
 *
 * Pictures fill the clip under its rail, with one centred tile below 48px. A run
 * from one source averaging under 6px draws as one
 * filmstrip and one waveform under their rails, so the picture and sound continue across cuts
 * at Fit.
 */
export function createBodies(
  canvas: HTMLCanvasElement,
  projectId: string,
  composition: string,
) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The timeline canvas has no 2D context.");
  const ctx = context;
  const style = getComputedStyle(canvas);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const tokens = {
    rail: parseFloat(token("--stroke-rail")),
    locked: Number(token("--track-locked-opacity")),
    seam: token("--clip-filmstrip-seam"),
    scrim: token("--clip-video-body"),
    nameStrip: parseFloat(token("--size-clip-name")),
    line: token("--clip-comp-head"),
    lineText: token("--clip-comp-text"),
    lineSize: parseFloat(token("--type-lane")),
    beat: token("--clip-beat"),
    lineFamily: token("--font-sans"),
    radius: parseFloat(token("--radius-clip")),
    railColor: {
      video: token("--clip-video"),
      image: token("--clip-image"),
      audio: token("--clip-audio"),
      voiceover: token("--clip-vo"),
      composition: token("--clip-comp"),
      element: token("--clip-comp"),
    } satisfies Record<Clip["kind"], string>,
    body: {
      video: token("--clip-video-body"),
      image: token("--clip-image-body"),
      audio: token("--clip-audio-body"),
      voiceover: token("--clip-vo-body"),
      composition: token("--clip-comp-body"),
      element: token("--clip-comp-body"),
    } satisfies Record<Clip["kind"], string>,
    head: token("--clip-video-head"),
    sceneHead: token("--clip-comp-head"),
    wave: {
      audio: token("--wave-audio"),
      video: token("--wave-video"),
      voiceover: token("--wave-vo"),
    },
    off: {
      filter: token("--clip-disabled-filter"),
      opacity: Number(token("--clip-disabled-opacity")),
    },
  };
  let media = createTimelineMedia(projectId, composition, schedule);
  const detachTiles = attachTimelineTiles(projectId, composition, (src, time) =>
    media.peekTile(src, time),
  );

  let scene: BodyScene | null = null;
  let captions: CaptionLines = new Map();
  let beats: BeatsOf | null = null;
  /**
   * Each caption line's words with the widths of its first word, first two words and so on, in the
   * font they were measured in, and the words it showed last.
   */
  let measured = {
    font: "",
    set: "",
    ellipsis: 0,
    lines: new WeakMap<
      CaptionLine,
      {
        words: string[];
        widths: number[];
        shown: { count: number; text: string };
      }
    >(),
  };
  /** Sound linked to a picture in the scene, drawn as speech. */
  let pictured: ReadonlySet<string> = new Set();
  let view: ViewState | null = null;
  /** The lanes' pixels the canvas covers, and the zoom it was drawn at. */
  let area: { x: FrameRange; y: FrameRange; ppf: number } | null = null;
  /** Frames the last paint could not show yet, for tiles in view. */
  let wanted: { src: string; time: number }[] = [];
  /** Scene pictures the last paint could not show yet, for clips in view. */
  let wantedScenes = new Set<string>();
  let partialScenes = false;
  let asking: ReturnType<typeof setTimeout> | undefined;
  let queued = 0;
  /** Set once the view has rested; a zoom or scroll clears it and stops frame requests. */
  let settled = false;
  let resting: ReturnType<typeof setTimeout> | undefined;
  /** Clips an edit moved, drawn from where they were towards where they are, with their boxes. */
  let slides: (Slide & { at: number })[] = [];
  let held: ReadonlyMap<string, { x: number; y: number }> | null = null;
  let sliding = 0;
  // A pick reads the same positions as the last presented canvas, including any edit slides.
  let displaced: CanvasClipBox[] = [];
  let displacedIds = new Set<string>();

  function slideFrame() {
    const now = Number(document.timeline.currentTime);
    slides = slides.filter((slide) => now - slide.at < slide.duration);
    paint();
    sliding = slides.length ? requestAnimationFrame(slideFrame) : 0;
  }

  /** Asks for what the last paint missed. Scenes wait for playback to stop: drawing one takes a core. */
  function request() {
    media.wantFrames(wanted);
    clearTimeout(asking);
    if (scene?.preview || (!partialScenes && !wantedScenes.size)) {
      media.wantScenes([]);
      return;
    }
    asking = setTimeout(() => {
      if (!settled || transport.use.getState().state.kind !== "stopped") return;
      // A partial paint can leave the previous request for a trimmed or deleted scene behind.
      if (partialScenes) paint();
      media.wantScenes([...wantedScenes]);
    }, SCENE_SETTLE_MS);
  }
  const unfollow = transport.use.subscribe(({ state }, previous) => {
    if (state.kind === previous.state.kind) return;
    if (state.kind !== "stopped") media.wantScenes([]);
    else if (settled) request();
  });

  /** Media arrived: draw it, and ask for the exact frames it makes drawable if the view is at rest. */
  function schedule() {
    queued ||= requestAnimationFrame(() => {
      queued = 0;
      paint();
      if (settled) request();
    });
  }

  /**
   * Two viewports in each direction. Keep the allocation while track heights change.
   */
  function fit({ ppf, frames, rows }: ViewState) {
    const dpr = devicePixelRatio;
    const visible = {
      x: { from: frames.from * ppf, to: frames.to * ppf },
      y: rows,
    };
    // The view is whole pixels; rounding keeps arithmetic noise from changing the size.
    const wide = Math.round(visible.x.to - visible.x.from);
    const tall = Math.round(visible.y.to - visible.y.from);
    return {
      dpr,
      visible,
      width: Math.ceil(wide * 2 * dpr),
      height: Math.ceil(tall * 2 * dpr),
    };
  }
  /** Whether the canvas as drawn still shows everything in a view. */
  const covers = (
    next: ViewState,
    { visible, width, height }: ReturnType<typeof fit>,
  ) =>
    area !== null &&
    area.ppf === next.ppf &&
    canvas.width === width &&
    canvas.height === height &&
    area.x.from <= visible.x.from &&
    area.x.to >= visible.x.to &&
    area.y.from <= visible.y.from &&
    area.y.to >= visible.y.to;
  /** Where a canvas `size` long starts so the visible range sits in its middle. */
  const centred = (visible: FrameRange, size: number, content = Infinity) =>
    Math.max(
      0,
      Math.min(
        Math.floor(visible.from - (size - (visible.to - visible.from)) / 2),
        content - size,
      ),
    );

  /** Draws the scene, or with `only`, redraws just those frames over what is already drawn. */
  function paint(only?: FrameRange) {
    if (!scene || !view || !(view.ppf > 0)) return;
    const { ppf } = view;
    const { fps } = scene;
    const last = scene.rows.at(-1);
    const tracks = last ? last.top + last.height : 0;
    const needed = fit(view);
    const { dpr, visible, width, height } = needed;
    // The canvas stays where it is while it still covers the view.
    const kept = covers(view, needed) ? area : null;
    const left = kept?.x.from ?? centred(visible.x, width / dpr);
    const top = kept?.y.from ?? centred(visible.y, height / dpr, tracks);
    const right = left + width / dpr;
    const bottom = top + height / dpr;
    const originX = Math.round(left * dpr);
    const originY = Math.round(top * dpr);
    const hair = Math.max(1, Math.round(dpr));
    // The device pixel columns to redraw, when only some clips changed on a canvas left in place.
    const columns =
      only && kept && !slides.length && !held
        ? {
            x0: Math.max(
              0,
              Math.floor(only.from * ppf * dpr) - originX - 2 * hair,
            ),
            x1: Math.min(
              width,
              Math.ceil(only.to * ppf * dpr) - originX + 2 * hair,
            ),
          }
        : null;
    if (columns && columns.x1 <= columns.x0) return;
    area = { x: { from: left, to: right }, y: { from: top, to: bottom }, ppf };
    if (columns) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(columns.x0, 0, columns.x1 - columns.x0, height);
      ctx.clip();
      ctx.clearRect(columns.x0, 0, columns.x1 - columns.x0, height);
    } else {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        canvas.style.width = `${width / dpr}px`;
        canvas.style.height = `${height / dpr}px`;
      } else ctx.clearRect(0, 0, width, height);
      canvas.style.transform = `translate(${left}px, ${top}px)`;
    }
    // Frames this paint could not show yet. A partial paint's go first, ahead of the rest's.
    const missing: typeof wanted = [];
    const missingScenes = new Set<string>();
    const now = Number(document.timeline.currentTime);
    // Sum overlapping slides once per paint. A ripple can move every visible clip.
    const offsets = new Map<string, { x: number; y: number }>();
    for (const slide of slides) {
      const left =
        1 -
        slide.ease(Math.max(0, Math.min(1, (now - slide.at) / slide.duration)));
      const offset = offsets.get(slide.id);
      if (offset) {
        offset.x += slide.x * left;
        offset.y += slide.y * left;
      } else {
        offsets.set(slide.id, { x: slide.x * left, y: slide.y * left });
      }
    }
    if (held) {
      for (const [id, shift] of held) {
        const offset = offsets.get(id);
        if (offset) {
          offset.x += shift.x;
          offset.y += shift.y;
        } else {
          offsets.set(id, { x: shift.x, y: shift.y });
        }
      }
    }
    if (!columns) media.beginPaint(settled);
    const look = (clip: Clip, role?: AudioTrackRole | null): Clip["kind"] =>
      clipLook(clip, pictured.has(clip.id), role);
    /** A row's waveform columns by colour, filled once per row. */
    let waves = paths();

    /**
     * A clip's sound between device pixels `x0` and `x1`: speech rises from `y1`, other sound
     * is centred. Embedded sound stays in the strip under its picture.
     * A clip in a run starts at `from`, over the seam its neighbour leaves.
     */
    function wave(
      clip: Clip,
      src: string,
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      strip: boolean,
      role?: AudioTrackRole | null,
      from = x0,
    ) {
      const xa = Math.max(from, 0);
      const xb = Math.min(x1, width);
      if (xb <= xa) return false;
      // The seam plays what the clip's first column does.
      const xr = Math.max(xa, x0);
      const perPixel = sourceSecondsPerPixel(ppf, fps, clip.playbackRate) / dpr;
      const start = clip.mediaStart ?? 0;
      const end = Math.max(xb, xr + 1);
      // A ramp reads each column's edges off the clip's own curve, one entry per edge.
      const ramp = rampSourceSeconds(
        clip,
        fps,
        (xr - x0) / (ppf * dpr),
        sourceSecondsPerPixel(ppf, fps, 1) / dpr,
        end - xr + 1,
      );
      const sourceAt = (x: number) =>
        ramp ? ramp[x - xr]! : start + (x - x0) * perPixel;
      const first = sourceAt(xr);
      const last = sourceAt(end);
      const ranges = waveRanges(clip, first, last);
      const loaded = (level: number, fetch: boolean) => {
        if (level < 0 || level >= peakLevels.length) return false;
        const chunk = bucketSeconds(level) * PEAK_CHUNK;
        let all = true;
        for (const [from, to] of ranges) {
          const stop = Math.ceil(to / chunk);
          for (let at = Math.floor(from / chunk); at < stop; at++)
            all = media.peaks(src, level, at, fetch) !== undefined && all;
        }
        return all;
      };
      const fitted = peakLevel(ramp ? (last - first) / (end - xr) : perPixel);
      // Zoomed out, a column's one peak hides its pauses, so it reads several and shows both.
      const dense = bucketSeconds(fitted) >= DENSE_SECONDS;
      const target = dense ? fitted - 1 : fitted;
      // Until the level for this zoom arrives, a neighbouring one already in memory is drawn.
      const level = loaded(target, true)
        ? target
        : [target + 1, target - 1, target + 2].find((other) =>
            loaded(other, false),
          );
      if (level === undefined) return false;
      const voiceover = role ? role === "voiceover" : clip.kind === "voiceover";
      const dialogue = role
        ? role === "dialogue"
        : clip.kind === "video" || pictured.has(clip.id);
      const tone = voiceover ? "voiceover" : dialogue ? "video" : "audio";
      const floor = strip || voiceover || dialogue;
      // The wave grows and shrinks with the gain line, down to a floor, and tapers under a fade.
      const fades = clip.fadeIn || clip.fadeOut ? clipFades(clip) : NO_FADES;
      const lane = volumeLane(clip);
      const framesPerPixel = 1 / (ppf * dpr);
      const bucketLength = bucketSeconds(level);
      const span = y1 - y0;
      const middle = (y0 + y1) / 2;
      if (strip) {
        const alpha = ctx.globalAlpha;
        ctx.globalAlpha = alpha * BAND_SCRIM;
        ctx.fillStyle = tokens.scrim;
        ctx.fillRect(xa, y0, xb - xa, span);
        ctx.globalAlpha = alpha;
      }
      let held = -1;
      let pairs: Float32Array | undefined;
      const bars = waves[clip.enabled ? "on" : "off"][tone];
      for (let x = xa; x < xb; x++) {
        const column = Math.max(x, x0);
        const left = sourceAt(column);
        const right = sourceAt(column + 1);
        const parts = clip.loop ? waveRanges(clip, left, right) : undefined;
        let low = Infinity;
        let high = -Infinity;
        let sum = 0;
        let count = 0;
        for (let i = 0; i < (parts?.length ?? 1); i++) {
          const part = parts?.[i];
          const from = Math.floor((part?.[0] ?? left) / bucketLength);
          const to = Math.max(
            from + 1,
            Math.floor((part?.[1] ?? right) / bucketLength),
          );
          for (let bucket = from; bucket < to; bucket++) {
            const chunk = Math.floor(bucket / PEAK_CHUNK);
            if (chunk !== held) {
              held = chunk;
              pairs = media.peaks(src, level, chunk, false);
            }
            const at = (bucket - chunk * PEAK_CHUNK) * 2;
            // Past the end of the source.
            if (!pairs || at + 1 >= pairs.length) break;
            if (pairs[at]! < low) low = pairs[at]!;
            if (pairs[at + 1]! > high) high = pairs[at + 1]!;
            sum += Math.max(-pairs[at]!, pairs[at + 1]!);
            count++;
          }
        }
        if (high < low) continue;
        const gain = waveformScale(
          clip,
          fps,
          Math.max(0, x - x0) * framesPerPixel,
          lane,
          fades,
        );
        // A boosted peak stops at the body's edge.
        const top = Math.min(1, high * gain);
        const bottom = Math.max(-1, low * gain);
        const usual = dense ? Math.min(1, (sum / count) * gain) : 1;
        if (floor) {
          const tall = Math.round(Math.max(-bottom, top) * span);
          if (dense && clip.enabled) {
            const body = Math.min(tall, Math.round(usual * span));
            waves.reach[tone].rect(x, y1 - tall, 1, tall - body);
            bars.rect(x, y1 - Math.max(1, body), 1, Math.max(1, body));
            continue;
          }
          bars.rect(x, y1 - Math.max(1, tall), 1, Math.max(1, tall));
          continue;
        }
        const upper = Math.round(middle - top * (span / 2));
        const lower = Math.round(middle - bottom * (span / 2));
        bars.rect(x, upper, 1, Math.max(1, lower - upper));
      }
      return floor;
    }

    /**
     * Pictures in tiles from the left edge of `parts`, cut off at device pixel `x1`: one clip, or
     * a run of clips from one source that touch. Each tile shows what plays under its left edge.
     * With `middle`, a clip narrower than a tile shows the middle of its frame, where the subject
     * of a talking head sits.
     */
    function film(
      parts: readonly Clip[],
      src: string,
      x1: number,
      y0: number,
      y1: number,
      inView: boolean,
      middle: boolean,
    ) {
      const first = parts[0]!;
      const start = first.start * ppf;
      const length = (clipEnd(parts.at(-1)!) - first.start) * ppf;
      const from = left - start;
      const to = Math.min(right - start, length);
      const draw = (
        clip: Clip,
        picture: ImageBitmap,
        sx: number,
        sy: number,
        sw: number,
        sh: number,
        x: number,
        tile: number,
        requireGrade = false,
      ) => {
        const at = Math.round((start + x) * dpr) - originX;
        const wide = Math.round((start + x + tile) * dpr) - originX - at;
        const shown = Math.min(wide, x1 - at);
        if (shown <= 0) return true;
        // In a compact row a single tile can be wider than the source aspect ratio.
        // Crop vertically so the subject keeps its proportions.
        const cropHeight = middle ? Math.min(sh, (sw * (y1 - y0)) / wide) : sh;
        sy += (sh - cropHeight) / 2;
        sh = cropHeight;
        const grade = clip.grade && media.grade(clip.grade);
        const graded = grade
          ? media.grades.tile(
              clip.id,
              picture,
              [sx, sy, sw, sh],
              grade,
              inView &&
                start + x < visible.x.to &&
                start + x + tile > visible.x.from,
            )
          : undefined;
        if (requireGrade && grade && !graded) return false;
        const centred = middle && shown < wide;
        // Without a clip, Chromium can filter the whole canvas for each disabled tile.
        const filtered = ctx.filter !== "none";
        if (filtered) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(at, y0, shown, y1 - y0);
          ctx.clip();
        }
        ctx.drawImage(
          graded ?? picture,
          (graded ? 0 : sx) + (centred ? (sw * (wide - shown)) / wide / 2 : 0),
          graded ? 0 : sy,
          (sw * shown) / wide,
          sh,
          at,
          y0,
          shown,
          y1 - y0,
        );
        // The ground between two narrow clips already parts them.
        if (!centred) {
          ctx.fillStyle = tokens.seam;
          ctx.fillRect(at, y0, hair, y1 - y0);
        }
        if (filtered) ctx.restore();
        return true;
      };
      if (first.kind === "image" || first.kind === "composition") {
        let picture: ImageBitmap | undefined;
        if (first.kind === "image") picture = media.still(src);
        else {
          const scene = media.scene(first, src, fps);
          picture = scene.picture;
          if (
            scene.missing &&
            inView &&
            start < visible.x.to &&
            start + length > visible.x.from
          )
            missingScenes.add(scene.missing);
        }
        if (!picture) return;
        const tile = Math.max(
          1,
          Math.round((((y1 - y0) / dpr) * picture.width) / picture.height),
          middle ? Math.ceil(length) : 1,
        );
        for (const x of filmTileOffsets(tile, from, to))
          draw(first, picture, 0, 0, picture.width, picture.height, x, tile);
        return;
      }
      const strip = media.film(src);
      if (!strip) return;
      const tile = Math.max(
        Math.round((((y1 - y0) / dpr) * strip.tileWidth) / strip.tileHeight),
        middle ? Math.ceil(length) : 1,
      );
      let part = 0;
      for (const x of filmTileOffsets(tile, from, to)) {
        while (
          part < parts.length - 1 &&
          (clipEnd(parts[part]!) - first.start) * ppf <= x
        )
          part++;
        const clip = parts[part]!;
        // Pixels from this clip's own left edge to the tile's.
        const inside = Math.max(0, x - (clip.start - first.start) * ppf);
        const perPixel = sourceSecondsPerPixel(ppf, fps, clip.playbackRate);
        const step = frameStep(tile * perPixel);
        const exact = step < mediaSettings.filmstripInterval;
        // A ramp's tile shows what plays under its left edge, read off the clip's own curve.
        const ramped = !!clip.automation && !!readClipSource(clip).lane;
        const time = tileTime(
          clip,
          inside,
          perPixel,
          step,
          ramped
            ? (x) => rampSourceSeconds(clip, fps, x / ppf, 0, 1)![0]!
            : undefined,
        );
        const frame = exact ? media.frame(src, time) : undefined;
        if (
          frame &&
          draw(
            clip,
            frame,
            0,
            0,
            frame.width,
            frame.height,
            x,
            tile,
            !!clip.grade,
          )
        ) {
          continue;
        }
        if (
          exact &&
          !frame &&
          inView &&
          (clip.sourceDuration === null || time < clip.sourceDuration) &&
          start + x < visible.x.to &&
          start + x + tile > visible.x.from
        )
          missing.push({ src, time });
        // The sprite's tile from before this time stands in until the exact frame arrives.
        const cell = filmTileAt(strip, time);
        const sprite = cell && media.sheet(cell.spriteUrl);
        if (!cell || !sprite) {
          if (frame)
            draw(clip, frame, 0, 0, frame.width, frame.height, x, tile);
          continue;
        }
        draw(clip, sprite, cell.x, cell.y, cell.width, cell.height, x, tile);
      }
    }

    /**
     * A captions clip's lines along the bottom of its body, from device pixel `x0` where the clip
     * starts, each with its words where it is wide enough. Lines too narrow to tell apart join
     * into stretches of speech, so the lane stays quiet zoomed out.
     */
    function lines(
      clip: Clip,
      shown: readonly CaptionLine[],
      x0: number,
      x1: number,
      y0: number,
      y1: number,
    ) {
      const xa = Math.max(x0, 0);
      const xb = Math.min(x1, width);
      if (xb <= xa || y1 <= y0) return;
      const perSecond = (ppf * dpr * fps.num) / fps.den;
      const start = clip.mediaStart ?? 0;
      const at = (seconds: number) =>
        Math.round(x0 + (seconds - start) * perSecond);
      const from = start + (xa - x0) / perSecond;
      const to = start + (xb - x0) / perSecond;
      let low = 0;
      let high = shown.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (shown[middle]!.end <= from) low = middle + 1;
        else high = middle;
      }
      const blocks = new Path2D();
      const worded: { line: CaptionLine; a: number; b: number }[] = [];
      let run: { a: number; b: number } | null = null;
      const close = () => {
        if (run) blocks.rect(run.a, y0, Math.max(hair, run.b - run.a), y1 - y0);
        run = null;
      };
      for (let index = low; index < shown.length; index++) {
        const line = shown[index]!;
        if (line.start >= to) break;
        const a = Math.max(xa, at(line.start));
        const b = Math.min(xb, at(line.end));
        if (b <= a) continue;
        if (b - a < LINE_MIN * dpr) {
          if (run && a - run.b < LINE_JOIN * dpr) run.b = Math.max(run.b, b);
          else {
            close();
            run = { a, b };
          }
          continue;
        }
        close();
        // A hair of body parts a line from the next one when they touch.
        blocks.rect(a, y0, b - a - hair, y1 - y0);
        worded.push({ line, a, b: b - hair });
      }
      close();
      ctx.fillStyle = tokens.line;
      ctx.fill(blocks);
      if (!worded.length || y1 - y0 < tokens.lineSize * dpr * 0.8) return;
      const font = `${tokens.lineSize * dpr}px ${tokens.lineFamily}`;
      // The font is set and measured once, not on every paint of a zoom.
      if (measured.font !== font) {
        ctx.font = font;
        measured = {
          font,
          set: ctx.font,
          ellipsis: ctx.measureText("\u2026").width,
          lines: new WeakMap(),
        };
      } else if (ctx.font !== measured.set) ctx.font = font;
      const { ellipsis } = measured;
      ctx.fillStyle = tokens.lineText;
      ctx.textBaseline = "middle";
      const inset = LINE_INSET * dpr;
      // A line shows as many whole words as fit, and none when its first word does not.
      for (const { line, a, b } of worded) {
        const room = b - a - inset * 2;
        if (room < ellipsis) continue;
        let fit = measured.lines.get(line);
        if (!fit) {
          const words = line.text.split(" ");
          fit = {
            words,
            widths: words.map(
              (_, index) =>
                ctx.measureText(words.slice(0, index + 1).join(" ")).width,
            ),
            shown: { count: words.length, text: line.text },
          };
          measured.lines.set(line, fit);
        }
        const { words, widths } = fit;
        let count = words.length;
        if (widths.at(-1)! > room)
          while (count > 0 && widths[count - 1]! + ellipsis > room) count--;
        if (!count) continue;
        if (fit.shown.count !== count)
          fit.shown = {
            count,
            text:
              count === words.length
                ? line.text
                : `${words.slice(0, count).join(" ")}\u2026`,
          };
        ctx.fillText(fit.shown.text, a + inset, (y0 + y1) / 2);
      }
    }

    // A clip box is at least a CSS pixel wide, so a clip ending a pixel before the columns can
    // still paint into them.
    const frames = columns
      ? {
          from: (columns.x0 + originX) / dpr / ppf - 2 / ppf - 1,
          to: (columns.x1 + originX) / dpr / ppf + 2 / ppf + 1,
        }
      : { from: left / ppf, to: right / ppf };
    const backs = new Map<Clip["kind"], { body: Path2D; rail: Path2D }>();
    displaced = [];
    displacedIds = new Set();
    for (const row of rowsBetween(scene.rows, top, bottom)) {
      const track = scene.tracks.get(row.track.index);
      if (!track) continue;
      const rowRole = row.track.kind === "audio" ? row.track.role : undefined;
      const under = (strip: number) =>
        Math.round((row.top + 1 + strip) * dpr) - originY;
      const bare = under(tokens.rail);
      const y1 = Math.round((row.top + row.height - 1) * dpr) - originY;
      const inView =
        row.top < visible.y.to && row.top + row.height > visible.y.from;
      const alpha = row.track.locked ? tokens.locked : 1;
      ctx.globalAlpha = alpha;
      waves = paths();
      const corners: [number, number][] = [];
      const ticks: { x: number; y0: number; y1: number; strength: number }[] =
        [];
      const rounded = new Path2D();
      /** Cuts a clip's own corners out of the media over it, whose tiles are square. */
      const round = (x0: number, x1: number, y0: number, y1: number) => {
        const r = tokens.radius * dpr;
        const turn = Math.PI / 2;
        for (const [x, y, side, end, from] of [
          [x0, y0, 1, 1, 2 * turn],
          [x1, y0, -1, 1, 3 * turn],
          [x1, y1, -1, -1, 0],
          [x0, y1, 1, -1, turn],
        ] as const) {
          rounded.moveTo(x, y);
          rounded.arc(x + side * r, y + end * r, r, from, from + turn);
          rounded.closePath();
        }
      };
      const strip =
        row.height >= NAME_STRIP_MIN_HEIGHT
          ? Math.round(tokens.nameStrip * dpr)
          : 0;
      /** A clip that is off is grey and dimmed, as its box is. */
      const dim = (off: boolean) => {
        ctx.filter = off ? tokens.off.filter : "none";
        ctx.globalAlpha = alpha * (off ? tokens.off.opacity : 1);
      };
      /** The clip's box as the browser snaps it, including any gap to the next clip. */
      const box = (clip: Clip) => {
        const { left, right } = clipBox(clip, ppf);
        const x0 = Math.round(left * dpr) - originX;
        return {
          x0,
          x1: Math.max(x0 + hair, Math.round(right * dpr) - originX),
        };
      };
      const placedClips = clipsInRange(track, frames);
      if (scene.canvasClips.size)
        for (const clip of placedClips) {
          if (!scene.canvasClips.has(clip.id)) continue;
          const shift = offsets.get(clip.id);
          const placed = canvasClipBox(clip, row, ppf, shift);
          if (shift) {
            displaced.push(placed);
            displacedIds.add(clip.id);
          }
          const x = Math.round(placed.left * dpr) - originX;
          const y = Math.round(placed.top * dpr) - originY;
          const w = Math.max(
            hair,
            Math.round(placed.right * dpr) - originX - x,
          );
          const h =
            Math.round((placed.top + placed.height) * dpr) - originY - y;
          const radius = Math.min(tokens.radius * dpr, w / 2, h / 2);
          const family = look(clip, rowRole);
          const path = backs.get(family) ?? {
            body: new Path2D(),
            rail: new Path2D(),
          };
          backs.set(family, path);
          path.body.roundRect(x, y, w, h, radius);
          const notch =
            clip.duration * ppf < CLIP_GAP_MIN_WIDTH
              ? Math.min(hair, w - hair)
              : 0;
          // Too narrow for its words, a title is a solid mark of its kind.
          if (clip.duration * ppf < CLIP_GAP_MIN_WIDTH && clip.src === null) {
            path.rail.roundRect(x, y, w - notch, h, radius / 2);
            continue;
          }
          path.rail.roundRect(x, y, w - notch, tokens.rail * dpr, [
            radius,
            notch ? 0 : radius,
            0,
            0,
          ]);
        }
      const pictures = (clip: Clip) =>
        row.track.kind === "video" &&
        (clip.kind === "video" || clip.kind === "image");
      // Runs of narrow clips draw as one body until an edit animates a clip on their lane.
      const joined = new Set<Clip>();
      for (const run of track.clips.some((clip) => offsets.has(clip.id))
        ? []
        : clipRuns(track.clips, { bodyScale: ppf })) {
        const { first } = run;
        const { src } = first;
        const pictured = pictures(first);
        if (
          run.end <= frames.from ||
          run.start >= frames.to ||
          src === null ||
          !joinsClipBodies(run, ppf, row.track.kind, scene.offline)
        )
          continue;
        const parts = run.clips.filter(
          (clip) => clipEnd(clip) > frames.from && clip.start < frames.to,
        );
        const boxes = parts.map(box);
        dim(!clipVisible(first, scene.mix));
        // The seams between the boxes take the body's colour: one body under a rail of cuts.
        ctx.fillStyle = tokens.body[look(first, rowRole)];
        for (const [index, { x0 }] of boxes.entries()) {
          joined.add(parts[index]!);
          const previous = boxes[index - 1];
          if (previous && previous.x1 < x0)
            ctx.fillRect(
              previous.x1,
              bare,
              x0 - boxes[index - 1]!.x1,
              y1 - bare,
            );
        }
        const end = boxes.at(-1)!.x1;
        if (pictured) film(run.clips, src, end, bare, y1, inView, false);
        dim(false);
        let leftFloor = pictured;
        let rightFloor = pictured;
        for (const [index, clip] of parts.entries()) {
          if (!clip.hasAudio) continue;
          const floor = wave(
            clipVisible(clip, scene.mix) === clip.enabled
              ? clip
              : { ...clip, enabled: false },
            src,
            boxes[index]!.x0,
            boxes[index]!.x1,
            pictured ? y1 - Math.round(BAND * dpr) : bare,
            y1,
            pictured,
            rowRole,
            boxes[index - 1]?.x1,
          );
          if (floor && index === 0) leftFloor = true;
          if (floor && index === parts.length - 1) rightFloor = true;
        }
        if (leftFloor) corners.push([boxes[0]!.x0, y1]);
        if (rightFloor) corners.push([end - hair, y1]);
      }
      for (const placed of placedClips) {
        if (joined.has(placed) || scene.offline.has(placed.id)) continue;
        const file =
          placed.captions && placed.src
            ? localMediaPath(composition, placed.src)
            : null;
        const shown = file && captions.get(file);
        if (shown) {
          const shift = offsets.get(placed.id);
          const { x0, x1 } = box(
            shift?.x
              ? { ...placed, start: placed.start + shift.x / ppf }
              : placed,
          );
          const down = Math.round((shift?.y ?? 0) * dpr);
          dim(!clipVisible(placed, scene.mix));
          lines(
            placed,
            shown,
            x0,
            x1,
            (row.height < CAPTION_NAME_MIN_HEIGHT
              ? bare
              : under(tokens.rail + tokens.nameStrip)) + down,
            y1 + down,
          );
          dim(false);
          continue;
        }
        const image = placed.variableBindings?.image;
        const src =
          (image ? scene.imageSources.get(image) : undefined) ?? placed.src;
        if (src === null) continue;
        const named = clipNamed(placed.duration, ppf);
        // A scene too narrow for its name is too narrow to tell by its picture.
        const pictured =
          pictures(placed) ||
          (placed.kind === "composition" &&
            !placed.captions &&
            row.track.kind === "video" &&
            named);
        if (!pictured && !placed.hasAudio) continue;
        // A clip an edit moved is drawn where its box is on its way there.
        const shift = offsets.get(placed.id);
        const x = shift?.x ?? 0;
        const enabled = clipVisible(placed, scene.mix);
        const clip =
          x || enabled !== placed.enabled
            ? { ...placed, start: placed.start + x / ppf, enabled }
            : placed;
        const { x0, x1 } = box(clip);
        const down = Math.round((shift?.y ?? 0) * dpr);
        const clipTop = bare + down;
        const clipBottom = y1 + down;
        const wide = clip.duration * ppf >= CLIP_GAP_MIN_WIDTH;
        if (pictured) {
          const head = wide ? strip : 0;
          dim(!clip.enabled);
          if (head) {
            ctx.fillStyle =
              clip.kind === "composition" ? tokens.sceneHead : tokens.head;
            ctx.fillRect(x0, clipTop, x1 - x0, head);
          }
          film([clip], src, x1, clipTop + head, clipBottom, inView, !named);
          dim(false);
        }
        const floor =
          clip.hasAudio &&
          wave(
            clip,
            src,
            x0,
            x1,
            pictured ? clipBottom - Math.round(BAND * dpr) : clipTop,
            clipBottom,
            pictured,
            rowRole,
          );
        if (beats && clip.hasAudio) {
          let last = -Infinity;
          for (const { frame, strength } of beats(placed)) {
            const at = Math.round((frame * ppf + x) * dpr) - originX;
            if (at >= width) break;
            if (at - last < BEAT_GAP * dpr) continue;
            last = at;
            if (at < 0) continue;
            ticks.push({
              x: at,
              y0: clipTop,
              y1: clipBottom,
              strength: clip.enabled ? strength : strength / 2,
            });
          }
        }
        if (!pictured && !floor) continue;
        if (wide)
          round(x0, x1, clipTop - Math.round(tokens.rail * dpr), clipBottom);
        else corners.push([x0, clipBottom], [x1 - hair, clipBottom]);
      }
      ctx.globalAlpha = alpha * WAVE_REACH;
      for (const kind of ["audio", "video", "voiceover"] as const) {
        ctx.fillStyle = tokens.wave[kind];
        ctx.fill(waves.reach[kind]);
      }
      for (const state of ["on", "off"] as const)
        for (const kind of ["audio", "video", "voiceover"] as const) {
          dim(state === "off");
          ctx.fillStyle = tokens.wave[kind];
          ctx.fill(waves[state][kind]);
        }
      dim(false);
      ctx.fillStyle = tokens.beat;
      for (const { x, y0, y1, strength } of ticks) {
        ctx.globalAlpha = alpha * (0.35 + 0.65 * strength);
        ctx.fillRect(x, y0, hair, y1 - y0);
      }
      ctx.globalAlpha = alpha;
      // The clips' rounded bottom corners, which tiles and floor waves would cover.
      for (const [x, y] of corners) ctx.clearRect(x, y - hair, hair, hair);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "destination-out";
      ctx.fill(rounded);
      ctx.globalCompositeOperation = "source-over";
    }
    if (backs.size) {
      // The CSS clip backs sit below the media, including the pixels behind rounded corners.
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "destination-over";
      for (const [kind, path] of backs) {
        ctx.fillStyle = tokens.railColor[kind];
        ctx.fill(path.rail);
        ctx.fillStyle = tokens.body[kind];
        ctx.fill(path.body);
      }
      ctx.restore();
    }
    if (!columns) {
      wanted = missing;
      wantedScenes = missingScenes;
      partialScenes = false;
      media.grades.endPaint();
      return;
    }
    ctx.restore();
    if (missingScenes.size || wantedScenes.size) partialScenes = true;
    wanted = [
      ...missing,
      ...wanted.filter(
        (frame) =>
          !missing.some(
            ({ src, time }) => src === frame.src && time === frame.time,
          ),
      ),
    ];
  }

  function pick({
    clientX,
    clientY,
    toLayer,
    left,
    top,
  }: {
    clientX: number;
    clientY: number;
    toLayer: number;
    left: number;
    top: number;
  }): CanvasClipBox | null {
    if (!scene?.canvasClips.size || !view || !area) return null;
    const x = (clientX - left) * toLayer;
    const y = clientY - top;
    if (
      x < area.x.from - 1 ||
      x >= area.x.to + 1 ||
      y < area.y.from - 1 ||
      y >= area.y.to + 1
    )
      return null;
    const { ppf } = view;
    const dpr = devicePixelRatio;
    const hair = Math.max(1, Math.round(dpr));
    const pixelX = canvasPixel(clientX, left, dpr, toLayer);
    const pixelY = canvasPixel(clientY, top, dpr);
    // A clip owns the device pixels paint() fills for it, so the pointer picks the clip it is over.
    function hitBox(box: CanvasClipBox) {
      const x0 = Math.round(box.left * dpr);
      const x1 = Math.max(x0 + hair, Math.round(box.right * dpr));
      if (
        pixelX < x0 ||
        pixelX >= x1 ||
        pixelY < Math.round(box.top * dpr) ||
        pixelY >= Math.round((box.top + box.height) * dpr)
      )
        return null;
      return box;
    }
    let found: CanvasClipBox | null = null;
    for (const row of rowsBetween(scene.rows, y - 1, y + 1)) {
      const track = scene.tracks.get(row.track.index);
      if (!track) continue;
      // Include a clip whose subpixel span is shorter than its one-pixel minimum box.
      for (const clip of clipsInRange(track, {
        from: (x - 2) / ppf,
        to: (x + 1) / ppf,
      })) {
        if (!scene.canvasClips.has(clip.id) || displacedIds.has(clip.id))
          continue;
        found = hitBox(canvasClipBox(clip, row, ppf)) ?? found;
      }
    }
    // A clip can slide across a different row. It still stacks in its timeline order.
    for (const box of displaced)
      if (
        !found ||
        box.row.top > found.row.top ||
        (box.row === found.row && box.clip.start >= found.clip.start)
      )
        found = hitBox(box) ?? found;
    return found;
  }

  return {
    pick,
    versions(next: Readonly<Record<string, string | null>>) {
      const { mediaChanged, redraw } = media.updateVersions(next);
      if (mediaChanged) {
        media.dispose();
        media = createTimelineMedia(projectId, composition, schedule, next);
      }
      if (!mediaChanged && !redraw) return;
      paint();
      if (settled) request();
    },
    /**
     * Clips an edit moved slide from where they were drawn, `x` and `y` CSS pixels away, as their
     * boxes do. Slides that overlap add up, as the boxes' animations do.
     */
    slide(moves: readonly Slide[], at: number) {
      slides.push(...moves.map((move) => ({ ...move, at })));
      cancelAnimationFrame(sliding);
      slideFrame();
    },
    /** Cancels active slides for `ids`, redrawing their bodies where layout puts them. */
    cancelSlide(ids: ReadonlySet<string>) {
      if (!ids.size || !slides.length) return;
      const before = slides.length;
      slides = slides.filter((slide) => !ids.has(slide.id));
      if (slides.length === before) return;
      if (!slides.length) {
        cancelAnimationFrame(sliding);
        sliding = 0;
      }
      paint();
    },
    /** Holds clips at fixed pixel offsets (e.g. a caught mid-return clip while armed). */
    hold(next: ReadonlyMap<string, { x: number; y: number }> | null) {
      const active = next?.size ? next : null;
      if (held === active) return;
      held = active;
      paint();
    },
    /** Each captions clip's lines, drawn along the bottom of its body. */
    captions(next: CaptionLines) {
      captions = next;
      paint();
    },
    /** The beats each clip plays, drawn as lines through its body. */
    beats(next: BeatsOf | null) {
      if (beats === next) return;
      beats = next;
      paint();
    },
    /** The clips to draw. An edit made while the view rests asks for the frames it uncovers. */
    scene(next: BodyScene) {
      const previous = scene;
      scene = next;
      const sound =
        previous?.tracks === next.tracks
          ? pictured
          : pictureSound(
              [...next.tracks.values()].flatMap(({ clips }) => clips),
            );
      // A drag redraws only the clips it changes; the rest of the canvas already shows them.
      const only =
        previous && view && sameIds(sound, pictured)
          ? redrawnFrames(previous, next, view.ppf)
          : null;
      pictured = sound;
      paint(only ?? undefined);
      if (settled) request();
    },
    /**
     * Follows a zoom, scroll or resize. Cheap while the canvas still covers the view. Frames
     * waiting to be asked for are dropped at once and asked for again when the view rests, so
     * a scroll never works through the queue of a view it has left.
     */
    view(next: ViewState) {
      const covered = covers(next, fit(next));
      view = next;
      settled = false;
      media.grades.pause();
      if (!covered) paint();
      media.wantFrames([]);
      media.wantScenes([]);
      clearTimeout(resting);
      resting = setTimeout(() => {
        settled = true;
        paint();
        request();
      }, SETTLE_MS);
    },
    destroy() {
      detachTiles();
      cancelAnimationFrame(queued);
      cancelAnimationFrame(sliding);
      clearTimeout(resting);
      clearTimeout(asking);
      unfollow();
      media.dispose();
    },
  };
}
