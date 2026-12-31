import { api } from "../api";
import { fetchPictureSource, mediaAssetUrl } from "../mediaAsset";
import { PipelineResponseSchema } from "../../shared/pipeline";
import type { FootageColour, PipelinePlan } from "../../shared/pipeline";
import type {
  Clip,
  Fps,
  TimelineView,
  Version,
} from "../../shared/timeline/schema";
import {
  activeVersion,
  auditionNeighbours,
  versionSourceAt,
} from "../../shared/timeline/versions";
import { framesBefore } from "../../shared/timeline/transition";
import { angleOf, SCENE_LAYOUT, sceneSpans } from "../../shared/timeline/scene";
import { startReadyAudition, useVersions } from "../edit/versions";
import {
  FOOTAGE_PIXEL_LIMIT,
  footageSourceType,
  localMediaPath,
} from "../../shared/media";
import { isTimelinePath } from "../../shared/sourcePaths";
import {
  useGradeBypass,
  usePreviewGrade,
  usePreviewLook,
  usePreviewPlacement,
  usePreviewRegion,
} from "../edit/preview";
import { acquireGrades } from "./grades";
import { vignetteParameters } from "../../shared/timeline/grade";
import { afterPaint, savedView, useTimeline } from "../edit/timeline";
import { sameValue } from "../edit/anchors";
import {
  linkedVoice,
  type Applied,
  type PreviewRevision,
  type TrackGainPreview,
} from "../../shared/preview";
import { useTransport } from "../edit/transport";
import { pictureDrawn, pictureStalled } from "../edit/playbackLog";
import { scopesShown, tapScopes, useScopes } from "../edit/scopes/scopes";
import { createCompositor, pictureLayer } from "./compositor";
import type { FootagePicture } from "../edit/preview";
import type { DrawGrade, Layer } from "./compositor";
import { SourceDecoder, nextDraw } from "./decoder";
import {
  FragmentedVideoError,
  MediaRouteError,
  openRanges,
  readVideoTrack,
} from "./mp4";
import {
  appearances,
  handBacks,
  clipOwner,
  coversFrame,
  frameLayersAt,
  playingLayersAt,
  scenePlacements,
  waitingForAngle,
} from "./layers";
import type { Appearance, Shown } from "./layers";
import { sourceCache } from "./sources";
import { drawsHtml, usePipeline, type PipelineStill } from "./setting";
import { chromeColourGuess } from "../../shared/videoColour";
import { secondsOf } from "../../shared/timeline/piece";
import type { SourceTime } from "../../shared/timeline/piece";
import { pictureTime } from "../../shared/timeline/pictureSource";
import type { PictureSource } from "../../shared/timeline/pictureSource";
import { useWorkspace } from "../workspace";
import { clipMatteState, useMatteView, useMattes } from "../edit/mattes";
import { matteFrameAt } from "../../shared/matte";
import type { MatteStatus } from "../../shared/matte";

type Plan = Exclude<PipelinePlan, { reason: string }>;

interface Source {
  /**
   * Two decoders of the file: one follows the playhead while the other decodes the opening of
   * the next clip that plays this file, so a cut within one file never waits for a keyframe.
   */
  lanes: [SourceDecoder, SourceDecoder];
  /** The lane drawn from last. */
  playing: SourceDecoder;
  /** The all-intra scrub proxy, whose frame N is the source's frame N, once it exists. */
  proxy: SourceDecoder | null;
  askProxy: () => Promise<void> | null;
  /** The file itself, while a still picture of its smaller editing proxy is shown enlarged. */
  original: SourceDecoder | null;
  /** Draws a frame again from the file itself, once the playhead has rested on it. */
  sharpen: (index: number) => void;
  /** Stops that, and frees the pictures it holds. */
  soften: () => void;
  intrinsic: { width: number; height: number };
  /** The file's pictures as export selects them, or null to show them at their own times. */
  pictures: PictureSource | null;
}

/** The frame a source shows at a media time: the one export writes there. */
const indexAt = (found: Source, asked: number, source?: SourceTime) =>
  found.playing.indexAt(pictureTime(found.pictures, asked, source));

/**
 * A lane can reach a cut by decoding through the gap, but the other may already have the frame.
 * Prefer a cached picture, breaking ties in favor of the lane drawn from last. If neither
 * lane can reach the frame, jump on the other lane to preserve the last pictures for undo,
 * unless it's busy decoding an opening that may never be shown.
 */
const laneFor = (source: Source, index: number) => {
  const other = source.lanes.find((lane) => lane !== source.playing)!;
  const lanes = [source.playing, other];
  return (
    lanes.find((lane) => lane.has(index)) ??
    lanes.find((lane) => lane.reaches(index)) ??
    [other, source.playing].find((lane) => !lane.busy) ??
    other
  );
};

/** Playing, frames of lookahead before a clip comes into view, and its opening frames. */
const LOOKAHEAD = 45;
const OPENING = 12;
/**
 * Playing, how far ahead one more clip may be prepared. An opening far past its keyframe takes
 * longer to decode, so it starts a frame earlier for each frame before it.
 */
const EARLIEST = 180;
/** Frames decoded ahead when the playing decoder goes on across a cut, to cover the skipped ones. */
const RUN_UP = 24;

/**
 * Seconds of a file a cut can skip that its playing decoder always goes on across. Two decoders at
 * work slow each other down on a weak machine, more than their speed so far tells.
 */
const SHORT = 0.75;

/**
 * The cut from one part of a file to a later one, when its playing decoder should go on across it
 * rather than hand over to the other. Going on decodes each frame once. Handing over has both
 * decode the whole way, so it is only for a long cut that would hold the picture otherwise.
 */
const cutAcross = (
  found: Source,
  { layer, after }: Appearance,
  framesLeft: number,
  fps: Fps,
) => {
  if (!after) return null;
  const last = indexAt(found, after.time, after.source());
  const next = indexAt(found, layer.time, layer.source());
  if (next < last) return null;
  const spare = found.lanes.find((lane) => lane !== found.playing)!;
  const held = found.playing.holdAcross(
    { last, next },
    found.playing.room(RUN_UP),
  );
  const other = spare.secondsTo(next) - (framesLeft * fps.den) / fps.num;
  return layer.time - after.time <= SHORT || held <= Math.max(0, other)
    ? { last, next }
    : null;
};
/** At rest, how far ahead the next clip to come into view is prepared: an edit often shows it. */
const NEXT = 300;
const PREPARED = 3;
/**
 * Without a GPU, how long a drag must rest before the footage follows it. Drawing every move there
 * takes several frames each and holds back the clip's outline too.
 */
const REST_MS = 300;

const mediaUrl = (projectId: string, path: string) =>
  `/api/cutroom/projects/${encodeURIComponent(projectId)}/media/source?path=${encodeURIComponent(path)}`;

/** The colours Chrome draws a `<video>` with: its tags, and its guess for those it lacks. */
function colourOf(
  track: Awaited<ReturnType<typeof readVideoTrack>>,
  probe?: FootageColour,
): VideoColorSpaceInit {
  const guess = chromeColourGuess(
    track.height,
    track.codec.startsWith("avc") ? "h264" : "hevc",
  );
  const matrix = probe?.matrix ?? track.colour?.matrix ?? guess;
  const fallback = matrix === "bt709" ? "bt709" : guess;
  return {
    primaries: probe?.primaries ?? track.colour?.primaries ?? fallback,
    transfer: probe?.transfer ?? track.colour?.transfer ?? fallback,
    matrix,
    fullRange: probe?.fullRange ?? track.colour?.fullRange ?? false,
  };
}

async function openSource(
  url: string,
  signal: AbortSignal,
  {
    colour,
    anySize = false,
    allowInitialDelay = false,
  }: {
    colour?: FootageColour;
    anySize?: boolean;
    allowInitialDelay?: boolean;
  } = {},
) {
  const { read, size } = await openRanges(url, signal);
  const track = await readVideoTrack(read, size, { allowInitialDelay });
  if (!anySize && track.width * track.height > FOOTAGE_PIXEL_LIMIT)
    throw new Error(
      `The playing file is ${track.width} × ${track.height}, above the pipeline's 1080p limit.`,
    );
  if (!(await SourceDecoder.supported(track)))
    throw new Error(`This browser cannot decode ${track.codec}.`);
  signal.throwIfAborted();
  const turned = track.rotation % 180 !== 0;
  const width = Math.round(track.width * track.pixelAspect);
  return {
    createDecoder: SourceDecoder.forTrack(
      track,
      read,
      size,
      colourOf(track, colour),
    ),
    intrinsic: {
      width: turned ? track.height : width,
      height: turned ? width : track.height,
    },
  };
}

/** Attaches the pipeline to its canvas for one project. */
export function attachPipeline(
  projectId: string,
  canvas: HTMLCanvasElement,
  /** Over the preview: cutouts above HyperFrames' layers, made on first use. */
  aboveCanvas: HTMLCanvasElement,
  directCanvas: HTMLCanvasElement,
) {
  const closing = new AbortController();
  let compositor: ReturnType<typeof createCompositor> | undefined;
  let aboveCompositor: ReturnType<typeof createCompositor> | null = null;
  /** Whether the canvas over the preview holds a picture to clear. */
  let aboveDrawn = false;
  let aboveContextLost = false;
  /** The draw waiting for a drag to rest. */
  let resting: number | undefined;
  const grades = acquireGrades(projectId);
  /** LUT files the viewer has drawn with. */
  const looks = new Set<string>();
  // A GPU under memory pressure can drop the context; HyperFrames draws until it comes back.
  const contextLost = "the GPU dropped its drawing context";
  canvas.addEventListener(
    "webglcontextlost",
    (event) => {
      event.preventDefault();
      compositor?.dispose();
      stop(contextLost);
    },
    { signal: closing.signal },
  );
  canvas.addEventListener(
    "webglcontextrestored",
    () => {
      compositor = createCompositor(canvas);
      void draw();
    },
    { signal: closing.signal },
  );
  aboveCanvas.addEventListener(
    "webglcontextlost",
    (event) => {
      event.preventDefault();
      aboveContextLost = true;
      aboveCompositor?.dispose();
      aboveCompositor = null;
      if (!aboveCanvas.hidden) stop(contextLost);
      aboveDrawn = false;
    },
    { signal: closing.signal },
  );
  aboveCanvas.addEventListener(
    "webglcontextrestored",
    () => {
      aboveContextLost = false;
      void draw();
    },
    { signal: closing.signal },
  );
  let plan: Plan | null = null;
  let still: PipelineStill | null = null;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  /** The saved source the plan was read from, and the timeline revision it describes. */
  let planned: { source: string; timeline: string; view: TimelineView } | null =
    null;
  let loaded: {
    page: string;
    shown: string | undefined;
    /** The mix the page opened with, which a clip back at its opening level shows again. */
    opened: string | undefined;
    applied: Applied;
    previousClipSource?: string;
    plan: Plan;
    revision: PreviewRevision;
    publish: (picture: FootagePicture | null) => void;
  } | null = null;
  let pending: {
    placement?: TrackGainPreview["binding"];
    revision: PreviewRevision;
    plan: Plan;
  } | null = null;
  let planning: Promise<void> | undefined;
  /**
   * The last planned view, drawn at the playhead while an edit shows an angle the plan never
   * classified, until the edit's document draws its own picture. A failed plan only keeps its reason.
   */
  let holding: {
    view: TimelineView;
    reason: string | null;
    /** The edit moves an angle the old document draws itself, which keeps its old place there. */
    relaid: boolean;
    levelId?: string;
    /** Angles the edit moves that the old document hid: they hold unless the edit's plan draws them. */
    revealed: Set<string>;
    /** A plan arrived meanwhile and is read again once the edit's document is shown. */
    replan: boolean;
    /** The edit's plan cannot draw it first: its file did not open, its picture failed, or it stays native. */
    toDocument: boolean;
    /** The edit's plan, drawing its first picture; until it shows, the old plan is kept to return to. */
    taking?: { plan: Plan; commit: () => void };
  } | null = null;
  let skippedBehind = false;
  const identities = new WeakMap<object, number>();
  let identityCount = 0;
  const identity = (value: object) => {
    let id = identities.get(value);
    if (id === undefined) identities.set(value, (id = ++identityCount));
    return id;
  };
  const viewToHold = (view: TimelineView) => {
    if (!plan || !planned || planned.view.composition !== view.composition) {
      loaded = null;
      pending = null;
      return;
    }
    const known = new Set<string>();
    for (const clip of planned.view.timeline.clips)
      if (
        clip.kind === "video" &&
        clip.src &&
        (Object.hasOwn(plan.drawable, clip.id) ||
          Object.hasOwn(plan.hyperframes, clip.id))
      )
        known.add(clip.src);
    const newAngle = view.timeline.clips.some((clip) => {
      if (!clip.scene || !clip.src || known.has(clip.src)) return false;
      const angle = angleOf(view.timeline, clip);
      return angle && SCENE_LAYOUT[clip.scene][angle.role];
    });
    // The canvas places a changed scene at once, so it may only where it knows the files' sizes and
    // draws every angle of the take: elsewhere the document still shows the old layout, and one
    // half must not move alone.
    const layout = (clip: Clip) =>
      JSON.stringify(
        loaded && (clip.scene || clip.sceneSteps)
          ? [
              clip.scene,
              clip.sceneSteps,
              clip.cameraCloseUp,
              clip.portraitLayout,
              clip.enabled,
              clip.crop,
              clip.x,
              clip.y,
              clip.scaleX,
              clip.scaleY,
            ]
          : [
              clip.scene,
              clip.sceneSteps,
              clip.cameraCloseUp,
              clip.portraitLayout,
            ],
      );
    const before = new Map(
      planned.view.timeline.clips.map((clip) => [clip.id, layout(clip)]),
    );
    const owner = clipOwner(view.timeline, plan);
    const placedAt = scenePlacements(view.timeline, plan);
    const order = new Set(plan.order);
    const revealed = new Set<string>();
    const native = (clip: Clip) => {
      const verdict = owner(clip);
      if (verdict === "hyperframes") return true;
      if (!before.has(clip.id) || order.has(clip.id)) return verdict === null;
      // A known file can switch in alone. A combined shot also needs its partner's new crop.
      if (
        verdict === null ||
        sceneSpans(clip).some(
          ({ scene }) =>
            SCENE_LAYOUT[scene].camera && SCENE_LAYOUT[scene].screen,
        )
      )
        revealed.add(clip.id);
      return false;
    };
    const levelId = loaded?.shown
      ? view.timeline.clips.find((clip, i) => {
          const old = planned?.view.timeline.clips[i];
          return (
            clip.id === old?.id &&
            (!loaded?.applied.clip ||
              old.volume === null ||
              loaded.applied.clip.id === clip.id) &&
            clip.volume !== old.volume &&
            linkedVoice(clip) &&
            linkedVoice(old)
          );
        })?.id
      : undefined;
    const relaid =
      !!levelId ||
      view.timeline.clips.some(
        (clip) =>
          (clip.scene || clip.sceneSteps) &&
          layout(clip) !== before.get(clip.id) &&
          // Only an existing angle can move on the loaded page. A restored piece
          // can inherit its file's placement when the canvas draws both angles.
          ((loaded && before.has(clip.id)) ||
            !placedAt(clip, clip.start) ||
            view.timeline.clips.some(
              (other) =>
                (other === clip ||
                  (other.link !== null &&
                    other.link === clip.link &&
                    angleOf(view.timeline, other))) &&
                native(other),
            )),
      );
    return newAngle || relaid || revealed.size
      ? { view: planned.view, relaid, revealed, levelId }
      : undefined;
  };
  const sourceColours = new Map<string, FootageColour>();
  const explained = new Set<string>();
  const stop = (
    reason: string | null,
    fallback: PipelineStill | null = null,
  ) => {
    // Why the composition stays with HyperFrames, for whoever tries the setting, said once.
    if (
      reason &&
      !closing.signal.aborted &&
      usePipeline.getState().stopped !== reason
    )
      console.info(`[pipeline] off: ${reason}`);
    usePipeline.setState({ active: false, stopped: reason, fallback });
    aboveCanvas.hidden = true;
    skippedBehind = false;
  };

  // The range reader, index and proxies of a local file share one lifetime.
  const paths = new Map<string, string>();
  const pathOf = (src: string) => {
    const known = paths.get(src);
    if (known !== undefined) return known;
    const path = localMediaPath("index.html", src);
    if (path === null)
      throw new Error("Choose footage from the project folder.");
    paths.set(src, path);
    return path;
  };
  function openFootage(revision: string | null | undefined) {
    const controller = new AbortController();
    // A matte belongs to the footage revision that produced it. Each file gets one decoder.
    const mattes = sourceCache(async (url) =>
      (await openSource(url, controller.signal)).createDecoder(),
    );
    return { controller, mattes, revision };
  }
  const lifetimes = new Map<string, ReturnType<typeof openFootage>>();
  const footage = (path: string) => {
    let lifetime = lifetimes.get(path);
    if (!lifetime) {
      lifetime = openFootage(useWorkspace.getState().fileChanges[path]);
      lifetimes.set(path, lifetime);
    }
    return lifetime;
  };

  const forgetMatteFailures = () =>
    [...lifetimes.values()].filter(({ mattes }) => mattes.forgetFailures())
      .length > 0;

  const proxyUrl = (path: string) =>
    `/api/cutroom/projects/${encodeURIComponent(projectId)}/media/proxy?path=${encodeURIComponent(path)}`;
  /** Files whose editing proxy is being made, each asked after again until it exists. */
  const preparing = new Set<AbortSignal>();
  const proxyReady = async (url: string, signal: AbortSignal) => {
    preparing.add(signal);
    try {
      for (;;) {
        const response = await fetch(url, {
          headers: { range: "bytes=0-0" },
          signal,
        });
        await response.body?.cancel();
        if (response.status !== 202) break;
        await new Promise((done) => setTimeout(done, 2000));
      }
      signal.throwIfAborted();
    } finally {
      preparing.delete(signal);
    }
  };
  // A file the server cannot index shows its frames at their own times.
  const pictureSources = sourceCache((path) =>
    fetchPictureSource(
      mediaAssetUrl(projectId, "frames", path),
      footage(path).controller.signal,
    ),
  );
  const media = sourceCache(async (path) => {
    const signal = footage(path).controller.signal;
    const pictures = pictureSources.get(path);
    // A file this browser cannot decode or read, such as HEVC, ProRes or Matroska, plays from
    // its editing proxy: the same frames at the same times. HyperFrames draws until it exists.
    const direct = footageSourceType(path);
    let fromProxy = false;
    const openProxy = async (originalError?: unknown) => {
      signal.throwIfAborted();
      const url = proxyUrl(path);
      fromProxy = true;
      try {
        return await openSource(url, signal, {
          // A rewrapped copy starts when its source does.
          allowInitialDelay:
            /\.mkv$/i.test(path) ||
            originalError instanceof FragmentedVideoError,
        });
      } catch (error) {
        if (!(error instanceof MediaRouteError)) throw error;
        if (error.status !== 202) throw originalError ?? error;
        if (!preparing.has(signal))
          void proxyReady(url, signal).then(
            () => {
              media.forgetFailures();
              sources.forgetFailures();
              void draw();
            },
            () => {},
          );
        throw new Error("a video is being prepared for editing");
      }
    };
    const opened = direct
      ? await openSource(mediaUrl(projectId, path), signal, {
          colour: sourceColours.get(path),
        }).catch(openProxy)
      : await openProxy();
    // A long recording's first scan takes seconds. Draw its frames at their own times until
    // the index comes.
    const ready = await Promise.race([
      pictures,
      new Promise<undefined>((resolve) => setTimeout(resolve, 400)),
    ]);
    signal.throwIfAborted();
    return {
      ...opened,
      canSharpen: fromProxy && !!direct,
      pictures: ready ?? null,
      indexed: pictures,
    };
  });
  const scrubs = sourceCache((path) =>
    openSource(
      `/api/cutroom/projects/${encodeURIComponent(projectId)}/media/scrub?path=${encodeURIComponent(path)}`,
      footage(path).controller.signal,
      { anySize: true },
    ),
  );
  const originals = sourceCache((path) =>
    openSource(mediaUrl(projectId, path), footage(path).controller.signal, {
      colour: sourceColours.get(path),
      anySize: true,
    }),
  );
  const sources = sourceCache(async (path): Promise<Source> => {
    const signal = footage(path).controller.signal;
    const { createDecoder, intrinsic, canSharpen, pictures, indexed } =
      await media.get(path);
    signal.throwIfAborted();
    let askedAt = -Infinity;
    let asking: Promise<void> | null = null;
    const decoder = createDecoder();
    let sharpening: number | undefined;
    const found: Source = {
      lanes: [decoder, createDecoder()],
      playing: decoder,
      proxy: null,
      original: null,
      sharpen(index) {
        if (!canSharpen || found.original?.has(index)) return;
        found.soften();
        const waiting = window.setTimeout(async () => {
          const file = await originals.get(path).catch(() => null);
          if (!file || sharpening !== waiting) return;
          const original = (found.original ??= file.createDecoder("scrub"));
          const frame = await original.frame(index).catch(() => null);
          frame?.close();
          if (frame && found.original === original) void draw();
        }, REST_MS);
        sharpening = waiting;
      },
      soften() {
        clearTimeout(sharpening);
        sharpening = undefined;
        found.original?.close();
        found.original = null;
      },
      intrinsic,
      pictures,
      // A proxy still being made answers 202. Moving seeks use the source until it exists, and
      // a draw that wants it asks again, at most every two seconds.
      askProxy: () => {
        if (
          signal.aborted ||
          found.proxy ||
          asking ||
          performance.now() - askedAt < 2000
        )
          return asking;
        askedAt = performance.now();
        scrubs.forgetFailures();
        asking = scrubs
          .get(path)
          .then(({ createDecoder }) => {
            if (!signal.aborted) found.proxy = createDecoder("scrub");
          })
          .catch(() => {})
          .finally(() => (asking = null));
        return asking;
      },
    };
    opened.set(path, found);
    if (!pictures)
      void indexed.then((late) => {
        if (!late || signal.aborted) return;
        found.pictures = late;
        void draw();
      });
    return found;
  });
  const source = (src: string) => sources.get(pathOf(src));
  /** The sources that are ready to draw. */
  const opened = new Map<string, Source>();

  const closeSource = ({ lanes, proxy, soften }: Source) => {
    for (const lane of lanes) lane.close();
    proxy?.close();
    soften();
  };
  const evictFootage = (path: string) => {
    pictureSources.remove(path);
    media.remove(path);
    scrubs.remove(path);
    originals.remove(path);
    opened.delete(path);
    void sources.remove(path)?.then(closeSource, () => {});
  };
  const discardFootage = (path: string) => {
    const lifetime = lifetimes.get(path);
    if (lifetime) {
      lifetime.controller.abort();
      for (const pending of lifetime.mattes.values())
        void pending.then(
          (decoder) => decoder.close(),
          () => {},
        );
    }
    evictFootage(path);
  };

  /**
   * The matte frame for a picture whose background is removed, once its whole range is made; the
   * original picture shows until then. Null keeps the background.
   */
  const matteFor = (
    view: TimelineView,
    layer: Shown,
    playing: boolean,
  ): Promise<VideoFrame | null> | null => {
    const { projectId: matteProject, status } = useMattes.getState();
    if (matteProject !== projectId) return null;
    const state = clipMatteState(
      status,
      view.composition,
      layer.clip,
      view.timeline.fps,
    );
    if (state?.state !== "ready") return null;
    const entry = status!.mattes.find((entry) => {
      const frame = matteFrameAt(entry, layer.time);
      return (
        entry.src === state.src &&
        frame >= entry.first &&
        frame < entry.first + entry.frames
      );
    });
    // A frame no matte covers, such as one past the clip's handles, shows the original picture;
    // a frame the model found empty shows nothing of the clip.
    if (!entry) return null;
    // The watcher can load a new take before the matte service has seen it.
    // Don't reopen the old mask in the replacement's decoder.
    const { controller, mattes, revision } = footage(entry.src);
    if (revision !== undefined && entry.revision !== revision) return null;
    if (!entry.subject) return Promise.resolve(null);
    const index = matteFrameAt(entry, layer.time) - entry.first;
    const url = mediaAssetUrl(projectId, "source", entry.file, entry.revision);
    return mattes.get(url).then((decoder) => {
      controller.signal.throwIfAborted();
      const at = decoder.indexAt(
        decoder.firstTime + (index + 0.25) / entry.rate,
      );
      const frame = decoder.frame(at);
      // Playing reads on, as the source's lanes do, so no matte frame waits on the decoder.
      if (playing) decoder.prefetch(at + 1, at + decoder.room(8));
      return frame;
    });
  };

  type Prepared = {
    decoder: SourceDecoder;
    intrinsic: { width: number; height: number };
    pictures: PictureSource | null;
  };
  let audition: {
    key: string;
    clip: Clip;
    takes: Map<number, Promise<Prepared>>;
    initial: number;
    hovered: number | null;
    scrub: SourceDecoder | null;
  } | null = null;
  const disposeAudition = () => {
    if (!audition) return;
    audition.scrub?.close();
    audition.scrub = null;
    for (const take of audition.takes.values())
      void take.then(
        ({ decoder }) => decoder.close(),
        () => {},
      );
    const view = useTimeline.getState().view;
    const composition = view?.composition ?? "index.html";
    const used = new Set(
      view?.timeline.clips.map(({ src }) =>
        src ? localMediaPath(composition, src) : null,
      ),
    );
    for (const { src } of audition.clip.versions ?? []) {
      const path = localMediaPath(composition, src);
      if (path !== null && !used.has(path)) evictFootage(path);
    }
    audition = null;
  };
  const auditionTime = (
    clip: Clip,
    version: Version,
    frame: number,
    view: TimelineView,
  ) =>
    versionSourceAt(clip, version, frame, view.timeline.fps) +
    // The runtime seeks just past the frame's start, as HyperFrames does.
    1e-5;
  function prepareAudition(
    view: TimelineView,
    frame: number,
    playing: boolean,
  ) {
    const { open, hovered } = useVersions.getState();
    const { sourceRefusals } = usePipeline.getState();
    const clip = open
      ? view.timeline.clips.find(({ id }) => id === open)
      : undefined;
    if (clip?.kind !== "video" || !clip.versions || !plan?.drawable[clip.id]) {
      disposeAudition();
      return null;
    }
    const key = JSON.stringify([
      open,
      clip.versions.map(({ src, sourceIn, fits, offline }) => [
        src,
        sourceIn,
        fits,
        offline,
        sourceRefusals[src],
      ]),
    ]);
    if (audition?.key !== key) {
      disposeAudition();
      audition = {
        key,
        clip,
        takes: new Map(),
        initial: activeVersion(clip),
        hovered: null,
        scrub: null,
      };
      scrubs.forgetFailures();
      const paths = new Set<string>();
      for (const version of clip.versions) {
        if (
          version.offline ||
          version.fits === false ||
          sourceRefusals[version.src]
        )
          continue;
        const path = localMediaPath(view.composition, version.src);
        if (path === null || paths.has(path)) continue;
        paths.add(path);
        void media.get(path).catch(() => {});
      }
    }
    const warming = audition;
    const changed = hovered !== warming.hovered;
    if (changed) scrubs.forgetFailures();
    warming.hovered = hovered;
    const selected = hovered ?? activeVersion(clip);
    const eligible = clip.versions.flatMap((version, index) =>
      version.fits === false || version.offline || sourceRefusals[version.src]
        ? []
        : [index],
    );
    // Moving one row either way finds its decoder open; the saved take uses the main decoder.
    // Until the first hover, only the next row warms, so it does not compete with a cold take.
    const neighbours = auditionNeighbours(eligible, selected);
    const resident = new Set([
      eligible.includes(selected) ? selected : undefined,
      ...(hovered === null ? neighbours.slice(-1) : neighbours),
    ]);
    // A take's scrub proxy can need encoding; ask only for the takes a move can reach next.
    for (const index of [selected, ...neighbours]) {
      const path = eligible.includes(index)
        ? localMediaPath(view.composition, clip.versions[index]!.src)
        : null;
      if (path !== null) void scrubs.get(path).catch(() => {});
    }
    for (const [index, take] of warming.takes) {
      if (resident.has(index)) continue;
      warming.takes.delete(index);
      void take.then(
        ({ decoder }) => decoder.close(),
        () => {},
      );
    }
    for (const index of resident) {
      if (index === undefined) continue;
      const version = clip.versions[index];
      if (
        !version ||
        version.offline ||
        version.fits === false ||
        index === warming.initial ||
        warming.takes.has(index)
      )
        continue;
      const path = localMediaPath(view.composition, version.src);
      if (path === null) continue;
      const prepared = media
        .get(path)
        .then(({ createDecoder, intrinsic, pictures }) => ({
          decoder: createDecoder("audition"),
          intrinsic,
          pictures,
        }));
      prepared.catch(() => {});
      warming.takes.set(index, prepared);
    }
    const first =
      clip.start - (clip.transitionIn ? framesBefore(clip.transitionIn) : 0);
    const warmAt = playing
      ? Math.max(first, Math.min(frame, clip.start + clip.duration - 1))
      : clip.start;
    for (const [index, pending] of warming.takes) {
      // The selected take's draw asks for its frame first, then prefetches the following frames.
      if (changed && index === selected) continue;
      const version = clip.versions[index]!;
      void pending.then(
        ({ decoder, pictures }) => {
          if (warming !== audition) return;
          const seconds = auditionTime(clip, version, warmAt, view);
          const sourceFrame = decoder.indexAt(pictureTime(pictures, seconds));
          const end = Math.min(
            decoder.frameCount - 1,
            sourceFrame + decoder.room(5) - 1,
          );
          if (!decoder.has(sourceFrame) || !decoder.has(end))
            decoder.prefetch(sourceFrame, end);
        },
        () => {},
      );
    }
    // The original take borrows the main pipeline's decoder whenever another row is shown.
    if (selected !== warming.initial && warming.clip.src) {
      const src = warming.clip.src;
      const original = clip.versions[activeVersion(warming.clip)]!;
      void source(src).then(
        (found) => {
          if (warming !== audition) return;
          const index = indexAt(
            found,
            auditionTime(clip, original, warmAt, view),
          );
          const lane = laneFor(found, index);
          const end = Math.min(lane.frameCount - 1, index + lane.room(5) - 1);
          if (!lane.has(index) || !lane.has(end)) lane.prefetch(index, end);
        },
        () => {},
      );
    }
    const version = clip.versions[selected];
    return version && !version.offline && version.fits !== false
      ? {
          clip,
          version,
          decoder: warming.takes.get(selected),
          refusal: sourceRefusals[version.src],
          warming,
          changed,
        }
      : null;
  }

  async function auditionStandIn(
    path: string,
    indexAt: (proxy: SourceDecoder) => number,
    warming: NonNullable<typeof audition>,
    needed: () => boolean,
  ) {
    const { createDecoder, intrinsic } = await scrubs.get(path);
    if (closing.signal.aborted || audition !== warming || !needed())
      throw new Error("The audition frame was superseded.");
    const proxy = createDecoder("scrub");
    warming.scrub?.close();
    warming.scrub = proxy;
    try {
      const frame = await proxy.frame(indexAt(proxy));
      return { frame, rotation: proxy.rotation, intrinsic };
    } finally {
      if (warming.scrub === proxy) {
        proxy.close();
        warming.scrub = null;
      }
    }
  }

  let footageGeneration = 0;
  const retireFootage = (
    src: string,
    revision = lifetimes.get(src)?.revision,
  ) => {
    footageGeneration++;
    if (
      audition?.clip.versions?.some(
        (version) => localMediaPath("index.html", version.src) === src,
      )
    ) {
      interruptTake?.();
      disposeAudition();
    }
    discardFootage(src);
    lifetimes.set(src, openFootage(revision));
  };
  // The file watcher and the matte job can discover the same take in either order.
  const replaceFootage = (src: string, revision: string | null) => {
    const lifetime = lifetimes.get(src);
    if (!lifetime || lifetime.revision === revision) return false;
    retireFootage(src, revision);
    sourceColours.delete(src);
    return true;
  };
  const matteRevisions = new Map<string, string | null>();
  const refreshMatteFootage = (revisions: MatteStatus["revisions"]) => {
    let changed = false;
    for (const [src, revision] of Object.entries(revisions)) {
      if (matteRevisions.get(src) === revision) continue;
      matteRevisions.set(src, revision);
      if (replaceFootage(src, revision)) changed = true;
    }
    return changed;
  };

  // A pointer move can leave a cold take before its exact frame arrives. Wake only the
  // decoder wait. Canvas uploads share buffers and must still run one at a time.
  let interruptTake: (() => void) | undefined;
  let drawing = false;
  let wanted = false;
  // An unresolved upload owns the canvas buffers until it returns. Hand the picture
  // back to the preview while it waits, and never publish that late frame.
  let blocked: (() => { stage: string; path?: string }) | undefined;
  let drawTimeout: number | undefined;
  // A paused seek has no next playback tick. Watch the draw itself, only while visible.
  const watchDraw = () => {
    clearTimeout(drawTimeout);
    if (!blocked || document.hidden || !usePipeline.getState().active) return;
    const since = performance.now();
    drawTimeout = window.setTimeout(() => {
      if (!blocked || document.hidden || !usePipeline.getState().active) return;
      const { stage, path } = blocked();
      const elapsed = Math.round(performance.now() - since);
      const reason = `Waiting for ${stage} for ${elapsed} ms (last drawn ${canvas.dataset.frame}, playhead ${useTransport.getState().frame})`;
      pictureStalled(reason);
      if (path) retireFootage(path);
      else footageGeneration++;
      wanted = true;
      stop(reason);
    }, 1500);
  };
  document.addEventListener("visibilitychange", watchDraw, {
    signal: closing.signal,
  });
  /** Draws the playhead's frame; a newer request while drawing replaces the one waiting. */
  const draw = async () => {
    wanted = true;
    if (drawing) return;
    drawing = true;
    try {
      // An edit publishes its new timeline and playhead in the same key event.
      // Read them together so decoding does not start at the old playhead.
      await Promise.resolve();
      while (wanted && !closing.signal.aborted) {
        wanted = false;
        const drawingPlan = plan;
        if (!drawingPlan) continue;
        const generation = footageGeneration;
        try {
          await drawFrame(drawingPlan, generation);
        } catch (error) {
          if (
            plan !== drawingPlan ||
            generation !== footageGeneration ||
            closing.signal.aborted
          )
            continue;
          // The edit's first picture failed: the old one stays until the edit's document shows.
          if (holding?.taking) {
            plan = holding.taking.plan;
            holding.taking = undefined;
            holding.toDocument = true;
            changed();
            wanted = true;
            continue;
          }
          stop(error instanceof Error ? error.message : String(error));
        } finally {
          blocked = undefined;
          clearTimeout(drawTimeout);
        }
      }
    } finally {
      drawing = false;
    }
  };

  /** The saved refine, or the one being dragged; Show matte draws it in black and white. */
  const matteLayer = (clip: Clip, frame: VideoFrame) => {
    const { draft, shown } = useMatteView.getState();
    const refine = draft?.clipId === clip.id ? draft : clip.background!;
    return {
      frame,
      shrink: refine.shrink,
      soften: refine.soften,
      show: shown === clip.id,
    };
  };

  const placed = (
    layer: Shown,
    frame: VideoFrame,
    turn: Layer["turn"],
    intrinsic: Source["intrinsic"],
    grade: DrawGrade | null,
    matte: VideoFrame | null,
  ): Layer => {
    const { clip } = layer;
    return {
      frame,
      turn,
      intrinsic,
      fit: layer.fit,
      boxWidth: plan?.boxes?.[clip.id],
      x: clip.x ?? 0,
      y: clip.y ?? 0,
      scaleX: clip.scaleX ?? 1,
      scaleY: clip.scaleY ?? 1,
      rotation: clip.rotation ?? 0,
      crop: clip.crop ?? { top: 0, right: 0, bottom: 0, left: 0 },
      // The region tool sets every zoom aside while a box is aimed.
      zoom: usePreviewRegion.getState().zoomsAside ? null : layer.zoom,
      opacity: layer.opacity,
      blend: clip.style.blend ?? null,
      mask: clip.style.mask ?? null,
      brightness: layer.brightness,
      grade,
      matte: matte && clip.background ? matteLayer(clip, matte) : null,
    };
  };

  const drawFrame = async (drawingPlan: Plan, generation: number) => {
    const isCurrent = () =>
      generation === footageGeneration &&
      plan === drawingPlan &&
      !closing.signal.aborted;
    const { view: current, selection } = useTimeline.getState();
    const { frame, state } = useTransport.getState();
    const view = holding && !holding.taking ? holding.view : current;
    if (!view || !isTimelinePath(view.composition)) return;
    const saved = planned;
    nextDraw();
    const auditionAtDraw = useVersions.getState();
    const alternate = prepareAudition(view, frame, state.kind === "playing");
    const { draft } = usePreviewGrade.getState();
    const { bypass } = useGradeBypass.getState();
    const { position, transform } = usePreviewPlacement.getState();
    const placing = [...position, ...(transform ? [transform] : [])].filter(
      (item) =>
        // A held picture predates the saved edit, which Undo may have since taken back.
        !item.settled ||
        current?.timeline.clips.some(
          (clip) =>
            clip.id === item.clipId &&
            sameValue({ ...clip, ...item.fields }, clip),
        ),
    );
    const layersAt = (at: number) =>
      frameLayersAt(
        view.timeline,
        drawingPlan,
        at,
        drawsHtml,
        draft?.clipId,
        placing.length
          ? (clip) =>
              placing.reduce(
                (placed, item) =>
                  item.clipId === clip.id
                    ? { ...placed, ...item.fields }
                    : placed,
                clip,
              )
          : undefined,
      );
    const shown =
      state.kind === "playing"
        ? playingLayersAt(view.timeline, drawingPlan, frame, layersAt)
        : layersAt(frame);
    // Cutouts over HyperFrames' layers go on the canvas above the preview; the rest below it.
    const layers = shown && [...shown.pictures, ...(shown.above ?? [])];
    const lowerCount = shown?.pictures.length ?? 0;
    if (!shown) {
      stop("the layers at the playhead need to be composited together");
      if (state.kind === "playing") prepare(view, frame, LOOKAHEAD, OPENING);
      return;
    }
    const looking = usePreviewLook.getState();
    if (
      looking.clipId &&
      (!looking.settled || saved?.view.timeline !== current?.timeline) &&
      layers!.some(({ clip }) => clip.id === looking.clipId)
    ) {
      stop("a look is being dragged");
      return;
    }
    if (
      alternate?.refusal &&
      layers!.some(({ clip }) => clip.id === alternate.clip.id)
    ) {
      stop(alternate.refusal);
      return;
    }
    // Parking native video also unloads the other angle, needed again at save or the next cut.
    if (
      preparing.size &&
      state.kind === "playing" &&
      !usePipeline.getState().active &&
      waitingForAngle(view.timeline, frame, layers!, (src) => {
        const path = localMediaPath(view.composition, src);
        if (!path || media.isOpen(path)) return false;
        const file = lifetimes.get(path);
        return !!file && preparing.has(file.controller.signal);
      })
    )
      return;
    let interrupted = false;
    const superseded =
      alternate &&
      new Promise<null>((resolve) => {
        interruptTake = () => {
          interrupted = true;
          resolve(null);
        };
      });
    const moving = state.kind === "scrubbing" || state.kind === "shuttle";
    const playing = state.kind === "playing";
    if (moving || playing) for (const { soften } of opened.values()) soften();
    const { fileChanges } = useWorkspace.getState();
    const textureOf = ({ clip }: Pick<Shown, "clip">) => {
      const editing = draft?.clipId === clip.id;
      const grade = editing ? draft.grade : clip.grade;
      const key =
        grade && !bypass
          ? grades.identify(grade, view.composition, fileChanges, editing)
          : null;
      const vignette =
        !bypass && grade?.details?.vignette
          ? vignetteParameters(grade.details)
          : undefined;
      if (!key) return vignette ? { cube: null, vignette } : null;
      if (key.lutPath) looks.add(key.lutPath);
      return grades.get(key).then((cube) => ({ cube, vignette }));
    };
    const textures = Promise.all(layers!.map(textureOf)).catch(
      (error: unknown) => ({ error }),
    );
    const adjustments =
      !bypass &&
      shown.adjustments?.length &&
      Promise.all(
        shown.adjustments.map(async ({ clip, after }) => {
          const grade = await textureOf({ clip });
          return grade ? { after, grade } : null;
        }),
      ).then(
        (results) => results.filter((item) => item !== null),
        (error: unknown) => ({ error }),
      );
    type Picture = {
      frame: VideoFrame;
      rotation: SourceDecoder["rotation"];
      intrinsic: Source["intrinsic"];
    };
    // Mattes are asked for with the pictures. A clip whose matte is missing or failed to decode
    // shows its original picture; a frame the model found empty shows nothing of the clip.
    const empty = Symbol("empty");
    const matteFrames = Promise.all(
      layers!.map(
        (layer) =>
          matteFor(view, layer, state.kind === "playing")
            ?.then((frame) => frame ?? empty)
            .catch(() => null) ?? null,
      ),
    );
    let arrived = false;
    let hasStandIn = false;
    const pictures = layers!.map((layer) => {
      const selected = alternate?.clip.id === layer.clip.id ? alternate : null;
      const src = selected?.version.src ?? layer.clip.src!;
      const seconds = selected
        ? auditionTime(layer.clip, selected.version, frame, view)
        : layer.time;
      const prepare = async () => {
        if (selected?.decoder) {
          const { decoder, intrinsic, pictures } = await selected.decoder;
          const index = decoder.indexAt(pictureTime(pictures, seconds));
          return { intrinsic, index, lane: decoder, decoder, found: null };
        }
        const found = await source(src);
        if (!found.proxy) void found.askProxy();
        const index = indexAt(
          found,
          seconds,
          selected ? undefined : layer.source(),
        );
        const lane = laneFor(found, index);
        // Moving seeks draw the proxy, whose frame N is the source's frame N.
        const sharp = found.original?.has(index) ? found.original : null;
        const decoder = (moving ? found.proxy : sharp) ?? lane;
        return { intrinsic: found.intrinsic, index, lane, decoder, found };
      };
      let original:
        (Awaited<ReturnType<typeof prepare>> & { cached: boolean }) | undefined;
      let ready = false;
      const requested = prepare().then((picture) => {
        if (interrupted) throw new Error("The audition frame was superseded.");
        const { decoder, index } = picture;
        original = {
          ...picture,
          cached: decoder.has(index) || decoder.reaches(index),
        };
        return {
          ...original,
          request: decoder.frame(index),
        };
      });
      const exact = requested.then(async ({ request, decoder, ...picture }) => {
        const frame = await request;
        ready = true;
        return { ...picture, decoder, rotation: decoder.rotation, frame };
      });
      const path =
        selected?.decoder || selected?.changed
          ? localMediaPath(view.composition, src)
          : null;
      const standIn = async (): Promise<Picture> => {
        const needed = () =>
          !arrived &&
          !interrupted &&
          isCurrent() &&
          auditionAtDraw.open === useVersions.getState().open &&
          auditionAtDraw.hovered === useVersions.getState().hovered;
        if (path && selected?.changed) {
          const pictures = await pictureSources.get(path);
          // The scrub encode can rebase timestamps. Align its first frame to a constant-rate
          // file's first picture. Otherwise keep the ordinal from the original's sample index.
          if (pictures && !("ticks" in pictures.index) && !original?.cached) {
            const offset =
              pictureTime(pictures, seconds) - secondsOf(pictures.index.origin);
            const proxy = await auditionStandIn(
              path,
              (proxy) => proxy.indexAt(proxy.firstTime + offset),
              selected.warming,
              needed,
            );
            return {
              ...proxy,
              intrinsic: original?.intrinsic ?? proxy.intrinsic,
            };
          }
        }
        const { found, index, intrinsic, cached } = await requested;
        if (path && selected && !cached && needed()) {
          const proxy = await auditionStandIn(
            path,
            () => index,
            selected.warming,
            needed,
          );
          return { ...proxy, intrinsic };
        }
        const proxy = !moving && !playing && !cached ? found?.proxy : null;
        if (proxy) {
          hasStandIn = true;
          return {
            intrinsic,
            rotation: proxy.rotation,
            frame: await proxy.frame(index),
          };
        }
        const picture = await exact;
        return { ...picture, frame: picture.frame.clone() };
      };
      return {
        exact,
        standIn,
        waiting: () =>
          ready
            ? null
            : {
                stage: original
                  ? `decoder (source frame ${original.index}, queue ${original.decoder.queueSize})`
                  : "source",
                path: localMediaPath(view.composition, src) ?? undefined,
              },
      };
    });
    const waitingForPicture = () => {
      for (const picture of pictures) {
        const wait = picture.waiting();
        if (wait) return wait;
      }
      return { stage: "picture" };
    };
    blocked = waitingForPicture;
    watchDraw();
    const paint = async (
      frames: Picture[],
      standIn: boolean,
      decoded?: readonly {
        decoder: object;
        found: Source | null;
        index: number;
      }[],
    ) => {
      const target = compositor;
      if (!target) return;
      const canPaint = () => {
        if (interrupted || !isCurrent() || !target.isAvailable()) return false;
        // A seek during decoding, shader linking or upload can leave the preview
        // showing a newer picture. Only take over at the current resting frame.
        if (usePipeline.getState().active) return true;
        const latest = useTransport.getState();
        return (
          latest.frame === frame ||
          (state.kind !== "stopped" && latest.state.kind !== "stopped")
        );
      };
      if (!canPaint()) return;
      blocked = () => ({ stage: "grade" });
      const baked = await textures;
      const effects = adjustments ? await adjustments : undefined;
      if (!canPaint()) return;
      if ("error" in baked) throw baked.error;
      if (effects && "error" in effects) throw effects.error;
      blocked = () => ({ stage: "matte" });
      const matteFrame = await matteFrames;
      if (!canPaint()) return;
      const currentAudition = useVersions.getState();
      if (
        auditionAtDraw.open !== currentAudition.open ||
        auditionAtDraw.hovered !== currentAudition.hovered
      )
        return;
      // An opaque full-frame shot without its own grade needs no intermediate copy.
      const single = effects?.[0];
      const fused =
        single?.after === 1 &&
        lowerCount === 1 &&
        effects!.length === 1 &&
        !single.grade.vignette &&
        !baked[0] &&
        coversFrame(shown.pictures[0]!);
      const drawn = frames.map(({ frame, rotation, intrinsic }, at) => {
        const matte = matteFrame[at];
        // The proxy is stored upright; a phone's file may be stored turned.
        return matte === empty
          ? null
          : placed(
              layers![at]!,
              frame,
              rotation,
              intrinsic,
              fused ? single.grade : baked[at]!,
              matte ?? null,
            );
      });
      const keep = (list: typeof drawn) =>
        list.filter((layer) => layer !== null);
      // At rest, a draw of the same decoded frames, placed and graded the same, repeats the
      // picture on screen: an edit away from the playhead redraws it as its save and plan arrive.
      const picture =
        decoded && state.kind === "stopped"
          ? JSON.stringify([
              lowerCount,
              drawingPlan.background,
              drawingPlan.width,
              drawingPlan.height,
              fused
                ? null
                : effects?.map(({ after, grade }) => [
                    after,
                    grade.cube?.key,
                    grade.vignette,
                  ]),
              drawn.map((layer, at) => {
                if (!layer) return null;
                const { decoder, index } = decoded[at]!;
                return {
                  ...layer,
                  frame: [identity(decoder), index],
                  grade: [layer.grade?.cube?.key, layer.grade?.vignette],
                  matte: layer.matte && {
                    ...layer.matte,
                    frame: identity(layer.matte.frame),
                  },
                };
              }),
            ])
          : undefined;
      blocked = () => ({ stage: "GPU upload" });
      const direct =
        playing &&
        target.software &&
        lowerCount === 1 &&
        drawn.length === 1 &&
        !effects?.length &&
        drawn[0] &&
        (await target.drawDirect(
          directCanvas,
          drawn[0],
          drawingPlan.width,
          drawingPlan.height,
          canPaint,
        ));
      if (!direct && canPaint())
        await target.draw(
          keep(drawn.slice(0, lowerCount)),
          drawingPlan.background ?? "#ffffff",
          drawingPlan.width,
          drawingPlan.height,
          fused ? undefined : effects,
          picture,
        );
      // A lost or retired lower canvas must not start an upload above the preview.
      if (!canPaint()) return;
      const upper = keep(drawn.slice(lowerCount));
      if (upper.length || aboveDrawn) {
        if (aboveContextLost) return stop(contextLost);
        const overlay = (aboveCompositor ??= createCompositor(aboveCanvas));
        if (overlay.isAvailable())
          await overlay.draw(
            upper,
            null,
            drawingPlan.width,
            drawingPlan.height,
            undefined,
            picture,
          );
        if (!canPaint()) return;
        if (!overlay.isAvailable()) return stop(contextLost);
      }
      // Taking over during Play, the first picture decoded from a cold start is already behind
      // the preview's. Skip it once: the next draw starts from the frames decoded on from it.
      if (
        playing &&
        !usePipeline.getState().active &&
        !skippedBehind &&
        useTransport.getState().frame - frame > 1
      ) {
        skippedBehind = true;
        return;
      }
      skippedBehind = false;
      aboveDrawn = upper.length > 0;
      aboveCanvas.toggleAttribute("hidden", !aboveDrawn);
      directCanvas.toggleAttribute("hidden", !direct);
      still =
        state.kind === "stopped" && !standIn
          ? { revision: view.revision, frame }
          : null;
      if (decoded && state.kind === "stopped" && !wanted)
        for (const [at, layer] of drawn.entries()) {
          if (!layer) continue;
          const { found, index } = decoded[at]!;
          const { width, height } = drawingPlan;
          const { box } = pictureLayer("", layer, width, height);
          if ((box.width / width) * canvas.width > layer.intrinsic.width)
            found?.sharpen(index);
        }
      if (loaded && drawingPlan.boxes) {
        const reserved = drawingPlan.boxes;
        loaded.publish({
          frame: standIn ? -1 : frame,
          reserved,
          layers: standIn
            ? []
            : drawn
                .flatMap((layer, index) => {
                  const id = layers![index]!.clip.id;
                  return layer && Object.hasOwn(reserved, id)
                    ? pictureLayer(
                        id,
                        layer,
                        drawingPlan.width,
                        drawingPlan.height,
                      )
                    : [];
                })
                .reverse(),
        });
      }
      changed();
      canvas.dataset.standin = String(standIn);
      canvas.dataset.frame = String(frame);
      pictureDrawn(frame);
      if (holding?.taking && plan === drawingPlan) holding.taking.commit();
      const pictureCanvas = direct ? directCanvas : canvas;
      tapScopes(
        aboveDrawn ? [pictureCanvas, aboveCanvas] : [pictureCanvas],
        playing || state.kind === "shuttle",
      );
      // Which saved source this picture shows, when its plan describes the timeline drawn.
      canvas.dataset.source =
        view.revision === saved?.timeline ? saved.source : "";
      const htmlUngraded = shown.htmlUngraded ?? [];
      const current = usePipeline.getState();
      const shapes = Object.fromEntries(
        drawn.flatMap((layer, at) =>
          layer
            ? [
                [
                  layers![at]!.clip.id,
                  layer.intrinsic.width / layer.intrinsic.height,
                ],
              ]
            : [],
        ),
      );
      if (Object.keys(shapes).some((id) => shapes[id] !== current.shapes[id]))
        usePipeline.setState({ shapes: { ...current.shapes, ...shapes } });
      if (
        !current.active ||
        current.htmlUngraded.join("\0") !== htmlUngraded.join("\0")
      )
        usePipeline.setState({
          active: true,
          stopped: null,
          fallback: null,
          htmlUngraded,
        });
      if (
        state.kind === "stopped" &&
        auditionAtDraw.hovered !== null &&
        alternate &&
        layers!.some(({ clip }) => clip.id === alternate.clip.id)
      )
        startReadyAudition(alternate.clip.id, auditionAtDraw.hovered);
    };
    const settle = async <T extends Picture>(requests: Promise<T>[]) => {
      const frames = await Promise.allSettled(requests);
      const held = frames.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const failed = frames.find((result) => result.status === "rejected");
      if (failed) {
        for (const { frame } of held) frame.close();
        throw failed.reason;
      }
      return held;
    };
    let provisional: Promise<void> | undefined;
    const exact = settle(pictures.map(({ exact }) => exact))
      .finally(() => {
        arrived = true;
      })
      .catch(async (error: unknown) => {
        // Keep the draw loop waiting while a provisional upload owns the compositor's buffers.
        if (provisional) await provisional;
        throw error;
      });
    if (alternate?.decoder || alternate?.changed || (!moving && !playing)) {
      // Paint a scrub-proxy picture if it arrives first. A missing or late proxy can't delay
      // an exact frame, and either path closes the frames it owns.
      void settle(pictures.map(({ standIn }) => standIn())).then(
        async (ready) => {
          try {
            // A stand-in would end a hold whose exact picture can still fail.
            if (
              !arrived &&
              !interrupted &&
              (alternate || !wanted) &&
              !holding?.taking
            ) {
              provisional = paint(ready, true).catch(() => {});
              await provisional;
              // A stand-in can take over from the native preview. Its upload is
              // finished, but the source decoder can still stall at this frame.
              if (!arrived && !interrupted && isCurrent()) {
                blocked = waitingForPicture;
                watchDraw();
              }
            }
          } finally {
            for (const { frame } of ready) frame.close();
          }
        },
        () => {},
      );
    }
    const closeMattes = () =>
      void matteFrames.then((all) => {
        for (const matte of all) if (matte && matte !== empty) matte.close();
      });
    let frames: Awaited<typeof exact> | null = null;
    try {
      try {
        frames = await (superseded ? Promise.race([exact, superseded]) : exact);
      } finally {
        // Even a cancelled read or audition must let an active upload finish.
        interruptTake = undefined;
        if (provisional) await provisional;
      }
      if (!frames) {
        void exact.then(
          (late) => {
            for (const { frame } of late) frame.close();
          },
          () => {},
        );
        return;
      }
      if (hasStandIn && !alternate && wanted) return;
      await paint(frames, false, frames);
    } finally {
      if (frames) for (const { frame } of frames) frame.close();
      closeMattes();
    }
    if (!isCurrent()) return;
    for (const [at, { found, lane, index }] of frames.entries()) {
      if (moving) continue;
      if (found) found.playing = lane;
      const ending =
        playing &&
        found &&
        appearing(view, frame, EARLIEST).find(
          ({ after }) => after?.clip.id === layers![at]!.clip.id,
        );
      const cut = ending
        ? cutAcross(found, ending, ending.frame - frame, view.timeline.fps)
        : null;
      lane.playAcross(cut);
      // Decode on from the frame shown, so Play and repeated keyboard trims start from frames in
      // hand, not from the keyframe.
      lane.prefetch(index + 1, index + lane.room(cut ? RUN_UP : 8));
    }
    if (playing)
      prepare(
        view,
        frame,
        LOOKAHEAD,
        OPENING,
        new Set(frames.map(({ lane }) => lane)),
        // One file on screen leaves its other decoder room. Several share what the machine has.
        new Set(frames.map(({ found }) => found)).size < 2 ||
          frames.every(({ lane }) => lane.keepsUp),
      );
    else if (!moving) prepare(view, frame, NEXT, PREPARED);
  };

  let upcoming: {
    view: TimelineView;
    plan: Plan;
    from: number;
    to: number;
    list: Appearance[];
    handBacks: number[];
  } | null = null;
  const appearing = (view: TimelineView, frame: number, reach: number) => {
    if (!plan) return [];
    if (
      upcoming?.view !== view ||
      upcoming.plan !== plan ||
      frame < upcoming.from ||
      frame + reach > upcoming.to
    ) {
      const to = frame + NEXT;
      upcoming = {
        view,
        plan,
        from: frame,
        to,
        list: appearances(view.timeline, plan, frame, to, drawsHtml),
        handBacks: handBacks(view.timeline, plan, frame, to, drawsHtml),
      };
    }
    return upcoming.list.filter(
      ({ frame: at }) => at > frame && at <= frame + reach,
    );
  };
  /**
   * Decodes the openings of clips that come into view within `span` frames, whether they start
   * or what covered them ends, on the lane the playhead is not on. `drawn` lanes are on screen.
   */
  const prepare = (
    view: TimelineView,
    frame: number,
    span: number,
    count: number,
    drawn: ReadonlySet<SourceDecoder> = new Set(),
    keepsUp = true,
  ) => {
    if (!plan) return;
    const reach = count === OPENING ? EARLIEST : span;
    const openings = appearing(view, frame, reach);
    const handsBackAt =
      upcoming?.handBacks.find((at) => at > frame && at <= frame + LOOKAHEAD) ??
      null;
    if (handsBackAt !== usePipeline.getState().handsBackAt)
      usePipeline.setState({ handsBackAt });
    const sources = new Set<string>();
    const unneeded = new Map<string, SourceDecoder>();
    let preparedGrade = false;
    let earliest: number | null = null;
    for (const appearance of openings) {
      const { frame: at, layer } = appearance;
      const early = at - frame - span;
      if (
        early <= 0 &&
        !preparedGrade &&
        layer.clip.grade &&
        !useGradeBypass.getState().bypass
      ) {
        preparedGrade = true;
        const key = grades.identify(
          layer.clip.grade,
          view.composition,
          useWorkspace.getState().fileChanges,
        );
        if (key) void grades.get(key).catch(() => {});
      }
      const src = layer.clip.src!;
      // Only the next opening of each file: the spare lane holds one.
      if (sources.has(src)) continue;
      const found = opened.get(pathOf(src));
      if (
        count === OPENING &&
        found &&
        cutAcross(found, appearance, at - frame, view.timeline.fps)
      ) {
        const spare = found.lanes.find((lane) => lane !== found.playing)!;
        if (!drawn.has(spare)) unneeded.set(src, spare);
        continue;
      }
      // Early, only the next cut is prepared, in each file that cuts there.
      if (early > 0 && at !== (earliest ??= at)) break;
      // Where the clips on screen barely decode in time, an early opening would only hold them up.
      if (early > 0 && !keepsUp) {
        const spare = found?.lanes.find((lane) => lane !== found.playing);
        if (spare && !drawn.has(spare)) unneeded.set(src, spare);
        continue;
      }
      unneeded.delete(src);
      sources.add(src);
      void source(src)
        .then((found) => {
          const index = indexAt(found, layer.time, layer.source());
          // The playing lane may hold it now, but drops it as the playhead moves on.
          const spare = found.lanes.find((lane) => lane !== found.playing)!;
          if (drawn.has(spare) || early > spare.preroll(index)) return;
          spare.use();
          if (!keepsUp && spare.has(index)) return;
          const opening = spare.room(early > 0 ? PREPARED : count);
          spare.prepare(index, index + opening - 1);
        })
        .catch(() => {});
    }
    for (const spare of unneeded.values()) spare.abandon();
  };

  let planRequest = 0;
  let checkingPlacement = false;
  const refresh = () => (planning = readPlan());
  const readPlan = async () => {
    pending = null;
    checkingPlacement = false;
    const request = ++planRequest;
    const isCurrent = () => request === planRequest && !closing.signal.aborted;
    const view = useTimeline.getState().view;
    // The timeline's first read starts the plan's.
    if (!view) return;
    // Every root-level timeline plays through it; a scene in a folder stays with HyperFrames.
    if (!isTimelinePath(view.composition)) {
      plan = null;
      return stop("only a timeline plays through it, not a scene");
    }
    const giveBack = (reason: string) => {
      if (holding) {
        holding.reason = reason;
        changed();
        return;
      }
      plan = null;
      const keep =
        usePipeline.getState().active && still?.revision === view.revision;
      stop(reason, keep ? still : null);
    };
    let response: ReturnType<typeof PipelineResponseSchema.parse>;
    try {
      const page =
        holding?.relaid &&
        loaded?.shown &&
        (view.revision !== loaded.revision.timeline || loaded.applied.clip)
          ? `&placement=${encodeURIComponent(loaded.page)}&shown=${encodeURIComponent(loaded.shown)}&applied=${encodeURIComponent(JSON.stringify(loaded.applied))}` +
            (holding.levelId
              ? `&level=${encodeURIComponent(holding.levelId)}`
              : "")
          : "";
      checkingPlacement = !!page;
      response = await api(
        `/projects/${encodeURIComponent(projectId)}/pipeline?composition=${encodeURIComponent(view.composition)}${page}`,
        PipelineResponseSchema,
        { signal: closing.signal },
      );
    } catch (error) {
      if (!isCurrent()) return;
      return giveBack(error instanceof Error ? error.message : String(error));
    }
    if (!isCurrent()) return;
    const { plan: next, colours, sourceRefusals: refusals } = response;
    for (const path of response.preparing) {
      const { signal } = footage(path).controller;
      if (!preparing.has(signal))
        void proxyReady(proxyUrl(path), signal).then(refresh, () => {});
    }
    // Which videos HyperFrames keeps, and why, for whoever tries the setting, each said once.
    for (const reason of Object.values(next.hyperframes ?? {}))
      if (!explained.has(reason)) {
        explained.add(reason);
        console.info(`[pipeline] HyperFrames draws a clip: ${reason}`);
      }
    if ("reason" in next) return giveBack(next.reason);
    // Only a plan that draws footage needs a WebGL context and compiled shaders.
    if (!compositor) {
      try {
        compositor = createCompositor(canvas);
      } catch (error) {
        console.warn("GPU footage playback is unavailable:", error);
        return giveBack(error instanceof Error ? error.message : String(error));
      }
    }
    if (
      loaded &&
      planned &&
      next.boxes &&
      plan?.boxes &&
      (holding || !sameValue(next.boxes, plan.boxes)) &&
      view.revision === response.timelineRevision &&
      Object.keys(next.drawable).join("\n") ===
        Object.keys(plan.drawable).join("\n") &&
      Object.keys(next.boxes).join("\n") === Object.keys(plan.boxes).join("\n")
    ) {
      if (holding) holding.replan = true;
      else
        holding = {
          view: planned.view,
          reason: null,
          relaid: true,
          revealed: new Set(),
          replan: true,
          toDocument: false,
        };
      pending = {
        placement:
          response.placement && sameValue(next, loaded.plan)
            ? response.placement
            : undefined,
        revision: {
          source: response.revision,
          timeline: response.timelineRevision,
        },
        plan: next,
      };
      return;
    }
    // The old document still has the previous layout, including for angles it would take back.
    if (
      holding &&
      (holding.relaid ||
        [...holding.revealed].some((id) => !Object.hasOwn(next.drawable, id)) ||
        Object.keys(next.hyperframes).some(
          (id) => plan && Object.hasOwn(plan.drawable, id),
        ))
    ) {
      holding.replan = true;
      holding.toDocument = true;
      changed();
      return;
    }
    sourceColours.clear();
    for (const [src, colour] of Object.entries(colours)) {
      const path = localMediaPath(view.composition, src);
      if (path !== null) sourceColours.set(path, colour);
    }
    // The old picture stays until the canvas can open every angle it now draws; a file still
    // being prepared leaves the edit to its document.
    const revealed = holding?.revealed;
    if (holding && revealed?.size) {
      // A document that takes over first reads the plan again.
      holding.replan = true;
      const paths = new Set(
        view.timeline.clips.flatMap((clip) =>
          revealed.has(clip.id) && clip.src
            ? (localMediaPath(view.composition, clip.src) ?? [])
            : [],
        ),
      );
      const opened = await Promise.all([...paths].map(sources.get)).then(
        () => true,
        () => false,
      );
      if (!isCurrent() || !holding) return;
      if (!opened) {
        holding.toDocument = true;
        changed();
        return;
      }
    }
    const commit = () => {
      holding = null;
      planned = {
        source: response.revision,
        timeline: response.timelineRevision,
        view,
      };
      const drawn = Object.keys(next.drawable);
      const native = Object.keys(next.hyperframes);
      const previous = usePipeline.getState();
      usePipeline.setState({
        drawn:
          drawn.join("\n") === previous.drawn.join("\n")
            ? previous.drawn
            : drawn,
        native:
          native.join("\n") === previous.native.join("\n")
            ? previous.native
            : native,
        sourceRefusals: refusals,
      });
    };
    if (holding && revealed?.size && plan) holding.taking = { plan, commit };
    else commit();
    plan = next;
    // An edit shown while this plan was on its way moved the view past the one it describes.
    const shown = useTimeline.getState().view;
    if (!holding && shown && shown !== view) {
      const held = viewToHold(shown);
      if (held)
        holding = { ...held, reason: null, replan: true, toDocument: false };
    }
    media.forgetFailures();
    sources.forgetFailures();
    forgetMatteFailures();
    // Read the index now: opening one mid-playback costs the clock a few frames.
    for (const clip of view.timeline.clips) {
      if (!clip.enabled || !clip.src || !next.drawable[clip.id]) continue;
      const path = localMediaPath(view.composition, clip.src);
      if (path !== null) void media.get(path).catch(() => {});
    }
    void draw();
  };
  const initialMattes = useMattes.getState();
  if (initialMattes.projectId === projectId)
    refreshMatteFootage(initialMattes.status?.revisions ?? {});
  void refresh();

  const unsubscribe = [
    useVersions.subscribe((state, previous) => {
      if (state.open !== previous.open || state.hovered !== previous.hovered) {
        interruptTake?.();
        queueMicrotask(() => void draw());
      }
    }),
    usePreviewGrade.subscribe(() => void draw()),
    usePreviewRegion.subscribe(() => void draw()),
    usePreviewLook.subscribe((state, previous) => {
      if (
        state.clipId !== previous.clipId ||
        state.settled !== previous.settled
      )
        void draw();
    }),
    usePreviewPlacement.subscribe(({ position, transform }) => {
      clearTimeout(resting);
      const dragging = [...position, transform].some(
        (item) => item && !item.settled,
      );
      if (dragging && compositor?.software)
        resting = window.setTimeout(() => void draw(), REST_MS);
      else void draw();
    }),
    useMatteView.subscribe(() => void draw()),
    // A matte that becomes ready, goes or can be tried again changes the picture; progress alone
    // does not. A matte can be listed before its job ends, and is ready only then.
    useMattes.subscribe((state, previous) => {
      if (state.projectId !== projectId) return;
      // The status is read again when the server comes back, so a cutout that failed is too.
      const retry = forgetMatteFailures();
      if (refreshMatteFootage(state.status?.revisions ?? {}))
        return void refresh();
      const before = previous.projectId === projectId ? previous.status : null;
      const readiness = (status: MatteStatus | null) =>
        JSON.stringify([
          status?.mattes,
          status?.jobs.map(({ id, status }) => [id, status]),
        ]);
      if (retry || readiness(state.status) !== readiness(before)) void draw();
    }),
    useGradeBypass.subscribe(() => void draw()),
    useScopes.subscribe((state, previous) => {
      if (state.open !== previous.open) void draw();
    }),
    useWorkspace.subscribe((state, previous) => {
      if (state.fileChanges !== previous.fileChanges) {
        let replaced = false;
        for (const path of lifetimes.keys()) {
          const version = state.fileChanges[path];
          const before = previous.fileChanges[path];
          if (version === undefined || version === before) continue;
          const firstListing =
            before === undefined &&
            state.mediaRevision === previous.mediaRevision;
          if (!firstListing && replaceFootage(path, version)) replaced = true;
        }
        if (replaced) return void refresh();
        // Drawn now, a look whose version just arrived or changed does not wait for the next edit.
        if (
          [...looks].some(
            (path) => state.fileChanges[path] !== previous.fileChanges[path],
          )
        )
          return void draw();
      }
      if (state.inspector !== previous.inspector && scopesShown()) void draw();
    }),
    useTransport.subscribe((state, previous) => {
      if (state.frame === previous.frame && state.state === previous.state)
        return;
      void draw();
    }),
    useTimeline.subscribe((state, previous) => {
      if (state.view === previous.view) return;
      if (holding?.taking) {
        plan = holding.taking.plan;
        holding.taking = undefined;
      }
      // The edit's document decodes the new angle itself until a plan can take it over.
      const held =
        state.view && usePipeline.getState().active
          ? viewToHold(state.view)
          : undefined;
      // Leaving the new angle, as Undo does, also leaves the plan asked for it.
      if (holding && !held) planRequest++;
      if (holding && held) {
        holding.relaid ||= held.relaid;
        holding.toDocument = false;
        for (const id of held.revealed) holding.revealed.add(id);
      } else
        holding = held
          ? { ...held, reason: null, replan: false, toDocument: false }
          : null;
      // The shown view already holds the edit: draw it once the timeline has shown it, and let
      // the server's plan follow.
      void afterPaint().then(draw);
      if (
        state.view?.revision !== previous.view?.revision ||
        state.view?.composition !== previous.view?.composition
      )
        void refresh();
    }),
  ];
  return {
    get loadedRevision() {
      return loaded?.revision;
    },
    get applied() {
      return loaded?.applied;
    },
    clipHistory(source: string | null) {
      return !!loaded?.applied.clip || loaded?.previousClipSource === source;
    },
    bind(
      revision: PreviewRevision,
      publish: (picture: FootagePicture | null) => void,
      page: string,
      shown: string | undefined,
    ) {
      if (
        !plan?.boxes ||
        !planned ||
        planned.source !== revision.source ||
        planned.timeline !== revision.timeline ||
        planned.view.timeline !== savedView()?.timeline
      )
        return;
      loaded = {
        revision,
        publish,
        plan,
        page,
        shown,
        opened: shown,
        applied: { ...revision, clip: null },
      };
    },
    get checkingPlacement() {
      return checkingPlacement;
    },
    get placement() {
      return pending?.placement;
    },
    get planning() {
      return planning;
    },
    prepareBinding(
      binding: NonNullable<TrackGainPreview["binding"]>,
      fast: boolean,
    ) {
      const view = savedView();
      const { before, after, expected, mix } = binding;
      const placement = fast ? binding : undefined;
      const prior = loaded,
        request = planRequest,
        clip = mix.clip;
      if (
        !prior ||
        !expected ||
        !sameValue(prior.applied, expected) ||
        (clip && prior.shown !== mix.signature) ||
        (prior.applied.clip &&
          (prior.applied.clip.id !== clip?.id ||
            prior.applied.clip.level !== clip.from))
      )
        return;
      if (
        closing.signal.aborted ||
        !usePipeline.getState().active ||
        loaded?.revision.source !== before.source ||
        loaded.revision.timeline !== before.timeline ||
        view?.revision !== after.timeline
      )
        return;
      const matches = (revision?: PreviewRevision) =>
        revision?.source === after.source &&
        revision.timeline === after.timeline;
      const target = matches(planned ?? undefined)
        ? plan
        : matches(pending?.revision)
          ? pending?.plan
          : null;
      if (
        !target?.boxes ||
        (placement &&
          (target !== pending?.plan || pending?.placement !== placement))
      )
        return;
      return () => {
        if (
          loaded !== prior ||
          request !== planRequest ||
          (clip && prior.shown !== mix.signature) ||
          !sameValue(prior.applied, expected) ||
          closing.signal.aborted ||
          !usePipeline.getState().active ||
          savedView()?.revision !== after.timeline ||
          (target !== plan && target !== pending?.plan)
        )
          return false;
        if (clip) {
          prior.shown = clip.next;
          if (clip.from !== clip.to) prior.previousClipSource = expected.source;
        }
        prior.applied = {
          ...after,
          clip:
            clip?.to && clip.next !== prior.opened
              ? { id: clip.id, level: clip.to }
              : null,
        };
        planned = { ...after, view };
        plan = target;
        holding = null;
        pending = null;
        void draw();
        return true;
      };
    },
    get still() {
      return still;
    },
    /** Calls back when a picture is drawn or the held edit is left to its document. Returns the unsubscribe. */
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get holding() {
      return holding !== null;
    },
    /** The saved root file whose picture the canvas draws, once a plan describes the shown view. */
    get drawnSource() {
      if (!usePipeline.getState().active || holding?.toDocument) return;
      const drawn = holding ? pending?.revision : planned;
      return drawn && drawn.timeline === savedView()?.revision
        ? drawn.source
        : undefined;
    },
    /** The root file the last plan drew that saved timeline from. */
    plannedSource(timeline: string) {
      return planned?.timeline === timeline ? planned.source : undefined;
    },
    /** The held edit is drawn first by its document, so the canvas waits for that document. */
    get awaitsDocument() {
      return (
        holding !== null &&
        (holding.relaid || holding.reason !== null || holding.toDocument)
      );
    },
    /** The edit's document draws a picture of its own; it takes over unless a plan did first. */
    release() {
      loaded = null;
      pending = null;
      const held = holding;
      if (!held) return;
      // The old document can stay on screen for the frame the new one is shown in.
      void afterPaint().then(() => {
        if (holding !== held) return;
        holding = null;
        plan = null;
        stop(held.reason);
        if (held.replan) void refresh();
      });
    },
    refreshDependencies() {
      plan = null;
      usePipeline.setState({ active: false });
      void refresh();
    },
    dispose() {
      closing.abort();
      clearTimeout(drawTimeout);
      disposeAudition();
      compositor?.dispose();
      aboveCompositor?.dispose();
      aboveCanvas.hidden = true;
      directCanvas.hidden = true;
      grades.dispose();
      for (const stop of unsubscribe) stop();
      clearTimeout(resting);
      usePipeline.setState({
        active: false,
        stopped: null,
        fallback: null,
        shapes: {},
      });
      for (const path of lifetimes.keys()) discardFootage(path);
      lifetimes.clear();
    },
  };
}
