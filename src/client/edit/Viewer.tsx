import { PROJECT_DOCUMENT_PATH } from "../../shared/project";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { flushSync } from "react-dom";
import { MAX_FX_TAIL_SECONDS } from "@hyperframes/core/audio-fx-tail";
import {
  PREVIEW_FRAME_TIMEOUT,
  PREVIEW_TIMING_TIMEOUT_MS,
  SEPARATE_PAGE_PARAM,
  TrackGainPreviewSchema,
} from "../../shared/preview";
import { PREVIEW_GRACE_MS } from "../../shared/eventStream";
import { subscribeProjectEvents } from "../api";
import { sameValue } from "./anchors";
import type {
  ExpectedLine,
  PreviewSounds,
  TrackGainPreview,
} from "../../shared/preview";
import type { EditorMode } from "../../shared/editor";
import type { ReviewItem } from "../../shared/review";
import { frameTime } from "../../shared/timeline/apply";
import { isAudioKind } from "../../shared/timeline/schema";
import type { AudioGroup, Timeline, Track } from "../../shared/timeline/schema";
import type { FxNode } from "../../shared/timeline/fx";
import { mixSilences, trackMix } from "../../shared/timeline/tracks";
import { formatTimecode } from "../../shared/timeline/timecode";
import {
  compositionFps,
  NO_COMPOSITION_ROOT,
  reportEditorError,
  showToast,
  useWorkspace,
} from "../workspace";
import { useProjectNotes } from "./noteStore";
import type { ScriptRevision } from "./noteStore";
import { POPOVER_WIDTH } from "./notes";
import { NoteLayer } from "./NoteLayer";
import { RegionLayer } from "./RegionLayer";
import { FillFrame } from "./FillFrame";
import { PictureSelect } from "./PictureSelect";
import { ProgrammeRail } from "./ProgrammeRail";
import { ViewerGuides } from "./ViewerGuides";
import { ViewerHud } from "./ViewerHud";
import {
  afterEditBurst,
  editsLanding,
  hasPendingTimelineSaves,
  loadTimeline,
  readOutsideEdit,
  readPreviewRevision,
  ROOT_COMPOSITION,
  savedView,
  useTimeline,
} from "./timeline";
import { emptySelection } from "../timeline/selection";
import type { SaveNote } from "./NoteLayer";
import { transport, useTransport } from "./transport";
import { captionLinesAt, savedCaptionLines } from "./nearbyCaptions";
import { EmptyProject } from "./EmptyProject";
import { useSource } from "./source";
import { actionFor } from "../keymap";
import { preparedAt, usePreparation } from "./preparation";
import { recordPlayback } from "./playbackLog";
import { connectPreview, usePreparing } from "./preview";
import { previewRefresh } from "./previewRefresh";
import { previewVariablesQuery, useVariables } from "./variables";
import {
  auditionClip,
  auditionQuery,
  startReadyAudition,
  useVersions,
} from "./versions";
import {
  createPageSeparation,
  createViewerWait,
  HANDOFF_AHEAD_SECONDS,
  HANDOFF_FADE_LEAD_MS,
  HANDOFF_REST_MS,
  LOADING_FRAME,
  paintViewerWait,
  PLAYBACK_START_LEAD_SECONDS,
  transitionHandoff,
} from "./viewerHandoff";
import { editPicture, followEditPicture } from "./editFrame";
import { followSilence } from "./silence";
import { previewSettled } from "../lint";
import { usePipeline } from "../pipeline/setting";
import type { attachPipeline } from "../pipeline/pipeline";

import "./viewer-wait.css";

/** Fit, or a percentage where 100 shows one composition pixel per CSS pixel. */
export type Zoom = "fit" | number;
export const ZOOM_STEPS = [50, 100, 200, 400] as const;
const MAX_ZOOM = 400;
// Chromium reports a pinch as Ctrl+wheel steps of -100 * ln(scale), so this follows the
// fingers exactly. A mouse wheel notch is 100 or more; capping it makes a notch about 1.27x.
const WHEEL_STEP = 24;
const CENTRE = { x: 0.5, y: 0.5 };

/**
 * The picture's offset along one stage axis. A picture that fits is centred; a larger one
 * puts `focus` (0 to 1 across the picture) at the middle without uncovering either edge.
 */
function place(start: number, end: number, size: number, focus: number) {
  if (size <= end - start) return Math.floor((start + end - size) / 2);
  return Math.round(
    Math.min(start, Math.max(end - size, (start + end) / 2 - focus * size)),
  );
}

/** Includes live verification, navigation, preparation, and the first fully visible paint. */
const READY_TIMEOUT = 15_000;
const PIPELINE_DRAW_TIMEOUT = 1_000;
/** Send only the sounds near the playhead, even for a feature-length timeline. */
const EXPECTED_SECONDS = 8;

function delayMs(chain: readonly FxNode[] | undefined) {
  let ms = 0;
  for (const { enabled, type, params } of chain ?? [])
    if (enabled && type === "delay" && Number(params.mix) > 0)
      ms += Number(params.time);
  return ms;
}

/** Each path needs time to fill its delays before a new page can take over the sound. */
function activeDelayMs(timeline: Timeline, frame: number) {
  const mix = trackMix(timeline);
  let longest = 0;
  for (const clip of timeline.clips) {
    if (
      !clip.hasAudio ||
      !clip.enabled ||
      clip.start >= frame ||
      clip.start + clip.duration <= frame ||
      mixSilences(mix, clip)
    )
      continue;
    const bus = clip.authoredAudioGroupId
      ? timeline.authoredAudioGroups?.find(
          ({ id }) => id === clip.authoredAudioGroupId,
        )
      : timeline.tracks.find(({ index }) => index === clip.track);
    if (bus?.muted) continue;
    longest = Math.max(longest, delayMs(clip.fx) + delayMs(bus?.fx));
  }
  return Math.min(
    MAX_FX_TAIL_SECONDS * 1000,
    longest + delayMs(timeline.main?.fx),
  );
}

/** A visual-only save can leave the native player with exactly the right audio. */
function nativeSoundMatches(before: Timeline, after: Timeline, from: number) {
  const sounds = (clip: Timeline["clips"][number]) =>
    clip.hasAudio || isAudioKind(clip.kind) || clip.kind === "composition";
  const old = before.clips.filter(sounds);
  const next = after.clips.filter(sounds);
  // A newly recorded take behind the playhead cannot be heard on a forward pass.
  if (!old.length)
    return next.every(
      (clip) => clip.kind === "voiceover" && clip.start + clip.duration <= from,
    );
  if (
    old.some((clip) => clip.kind === "composition") ||
    !sameValue(old, next) ||
    !sameValue(before.fps, after.fps) ||
    !sameValue(before.main, after.main) ||
    !sameValue(before.authoredAudioGroups, after.authoredAudioGroups)
  )
    return false;
  const used = new Set(old.map((clip) => clip.track));
  const mixed = (track: Timeline["tracks"][number]) =>
    track.kind === "audio" || used.has(track.index);
  return sameValue(before.tracks.filter(mixed), after.tracks.filter(mixed));
}

/** The mixer sends these controls straight to the playing page, ahead of the save. */
function liveMixChange(before: Timeline, after: Timeline) {
  const fixed = ({ muted, solo, volume, ...rest }: Track | AudioGroup) => rest;
  const withoutMix = ({ main, ...timeline }: Timeline) => {
    const { volume, ...output } = main ?? { fx: [] };
    return {
      ...timeline,
      tracks: timeline.tracks.map(fixed),
      authoredAudioGroups: timeline.authoredAudioGroups?.map(fixed),
      main: output,
    };
  };
  return sameValue(withoutMix(before), withoutMix(after));
}

/** How long a page can play an edit whose graphics it does not have yet, before its replacement. */
const STALE_GRAPHICS_SECONDS = 2;
/** How long Play lets the open page answer whether it can take an edit in place. */
const UPDATE_PATIENCE_MS = 350;

/** A saved timeline and the clips the canvas drew of it; the page draws the others. */
type DrawnTimeline = { timeline: Timeline; drawn: readonly string[] };

/** Whether an edit left alone every picture the page itself draws soon after `from`. */
function pageGraphicsMatch(
  before: DrawnTimeline,
  after: DrawnTimeline,
  from: number,
) {
  const { fps } = after.timeline;
  const until = from + (STALE_GRAPHICS_SECONDS * fps.num) / fps.den;
  const graphics = ({ timeline: { clips, tracks }, drawn }: DrawnTimeline) => {
    const onCanvas = new Set(drawn);
    const hidden = new Set(
      tracks.filter(({ enabled }) => !enabled).map(({ index }) => index),
    );
    return clips
      .filter(
        (clip) =>
          clip.enabled &&
          !hidden.has(clip.track) &&
          !isAudioKind(clip.kind) &&
          clip.start < until &&
          clip.start + clip.duration > from &&
          !onCanvas.has(clip.id),
      )
      .toSorted((a, b) => a.id.localeCompare(b.id));
  };
  return (
    sameValue(before.timeline.fps, fps) &&
    sameValue(graphics(before), graphics(after))
  );
}

/**
 * Warm one candidate over the last confirmed picture. Only a visible paint can
 * confirm its replacement; a failed or superseded candidate is retired.
 */
export function Viewer({
  projectId,
  composition,
  change,
  scriptRevision,
  zoom,
  onZoom,
  mode,
  fullscreen,
  notes,
  onOpenNote,
  onSaveNote,
  onToggleFullscreen,
}: {
  projectId: string;
  /** The composition to show: the project's root, or a sub-composition opened from it. */
  composition: string;
  /** The preview watcher owns invalidation, including edits from other tabs and disk. */
  change: {
    revision: number;
    path: string;
    version: string | null;
    /** The last change to a file other than the timeline's own, such as a stylesheet or captions. */
    outsideTimeline: number;
  };
  scriptRevision: ScriptRevision;
  zoom: Zoom;
  onZoom(zoom: Zoom): void;
  mode: EditorMode;
  fullscreen: boolean;
  notes: readonly ReviewItem[];
  onOpenNote(id: string): void;
  onSaveNote: SaveNote;
  onToggleFullscreen(): void;
}) {
  const documentId = useRef(crypto.randomUUID());
  const { revision } = change;
  const shownRevision = useRef(revision);
  shownRevision.current = revision;
  const stage = useRef<HTMLDivElement>(null);
  const sourceShown = useSource((state) => state.shown);
  const editLabels = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const show = () => {
      const element = editLabels.current;
      if (!element) return;
      const labels = editPicture()?.labels ?? [];
      element.hidden = labels.length !== 2;
      element.querySelectorAll("span").forEach((child, index) => {
        child.textContent = (labels[index] ?? "").replace(" ", "\n");
      });
    };
    show();
    return followEditPicture(show);
  }, []);
  const connections = useRef(
    new Map<number, ReturnType<typeof connectPreview>>(),
  );
  // The footage pipeline draws the videos beneath the preview while it is active.
  const pipelineCanvas = useRef<HTMLCanvasElement>(null);
  const directCanvas = useRef<HTMLCanvasElement>(null);
  // Over the preview: cutouts above a title or graphic, such as a presenter over words.
  const pipelineAbove = useRef<HTMLCanvasElement>(null);
  const pipeline = useRef<ReturnType<typeof attachPipeline>>(null);
  const pipelineEnabled = usePipeline((state) => state.enabled);
  const copies = usePreparing((state) => state.copies);
  const footagePending = usePreparing((state) => state.footagePending);
  const preparation = usePreparation((state) => state.progress);
  const footageMade = footagePending
    ? preparedAt(preparation, transport.use.getState().frame)
    : null;
  const pipelineActive = usePipeline((state) => state.active);
  const pipelineDrawn = usePipeline((state) => state.drawn);
  const pipelineNative = usePipeline((state) => state.native);
  useEffect(() => {
    const canvas = pipelineCanvas.current;
    const above = pipelineAbove.current;
    const direct = directCanvas.current;
    if (!pipelineEnabled || !canvas || !above || !direct) return;
    // Loaded only once the setting is on.
    let gone = false;
    void import("../pipeline/pipeline")
      .then(({ attachPipeline }) => {
        if (!gone)
          pipeline.current = attachPipeline(projectId, canvas, above, direct);
      })
      .catch((error: unknown) => {
        if (gone) return;
        console.warn("GPU footage playback is unavailable:", error);
        usePipeline.setState({
          stopped: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      gone = true;
      pipeline.current?.dispose();
      pipeline.current = null;
    };
  }, [projectId, pipelineEnabled]);
  useEffect(() => recordPlayback(projectId), [projectId]);
  useEffect(() => followSilence(projectId), [projectId]);
  useEffect(() => {
    let lastActivity = -Infinity;
    const closing = new AbortController();
    // Encoding previews waits while the viewer needs the processor.
    const active = () => {
      const now = performance.now();
      if (now - lastActivity < 1000) return;
      lastActivity = now;
      void fetch("/api/cutroom/media/viewer-active", {
        method: "POST",
        signal: closing.signal,
      }).catch(() => {});
    };
    const unsubscribe = useTransport.subscribe((state, previous) => {
      if (state.frame === previous.frame && state.state === previous.state)
        return;
      if (state.state.kind === "stopped" && !usePipeline.getState().active)
        return;
      active();
    });
    const listening = { capture: true, signal: closing.signal };
    window.addEventListener(
      "pointermove",
      ({ buttons }) => {
        if (buttons) active();
      },
      listening,
    );
    window.addEventListener(
      "keydown",
      ({ repeat }) => {
        if (repeat) active();
      },
      listening,
    );
    return () => {
      unsubscribe();
      closing.abort();
    };
  }, [projectId]);
  useEffect(() => {
    // A saved GSAP file can stop being the pinned library without changing the timeline.
    if (revision && /(?:^|\/)gsap\.min\.js$/i.test(change.path))
      pipeline.current?.refreshDependencies();
  }, [revision, change.path]);
  const draftId = useProjectNotes(
    (state) => state.projects[projectId]?.draft?.id,
  );
  const drawing = useProjectNotes(
    (state) => !!state.projects[projectId]?.draft?.strokes.length,
  );
  const attached = useRef<ReturnType<typeof connectPreview> | null>(null);
  const [roomFor, setRoomFor] = useState<string | null>(null);
  const reserveNote = drawing && roomFor === draftId;
  const generation = useRef(0);
  const latest = useRef(0);
  const starting = useRef<{ gen: number; attempt: AbortController } | null>(
    null,
  );
  /** A document loaded during a footage hold ends it once it is the confirmed picture. */
  const releasesHold = useRef<number | null>(null);
  const [audioReady, setAudioReady] = useState<number | null>(null);
  const audioSwap = useRef<{ gen: number; previous: number } | null>(null);
  const nativeRampDocuments = useRef(new Set<number>());
  const [separateFrom] = useState(createPageSeparation);
  const [mixedRevision, setMixedRevision] = useState<number | null>(null);
  const [footage, setFootage] = useState<{
    gen: number;
    revision: number;
    source: string;
  } | null>(null);
  const checking = useRef<AbortController | null>(null);
  const unconfirmedClipPage = useRef<number | null>(null);
  const loadingRevision = useRef<{ gen: number; revision: number } | null>(
    null,
  );
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [focus, setFocus] = useState(CENTRE);
  if (zoom === "fit" && focus !== CENTRE) setFocus(CENTRE);
  const [hand, setHand] = useState<"grab" | "grabbing" | null>(null);
  const hovered = useRef(false);
  const spaceHeld = useRef(false);
  const panned = useRef(false);
  const pan = useRef<{
    id: number;
    x: number;
    y: number;
    focus: { x: number; y: number };
  } | null>(null);
  const [handoff, transition] = useReducer(transitionHandoff, {
    kind: "showing",
    confirmed: null,
  });
  const candidate =
    handoff.kind === "loading" || handoff.kind === "promoting"
      ? handoff.candidate
      : null;
  const live =
    handoff.kind === "promoting" &&
    audioSwap.current?.gen !== handoff.candidate.gen
      ? handoff.candidate
      : handoff.confirmed;
  const timelineSize = useTimeline(({ view }) =>
    live ? undefined : view?.size,
  );
  const fallback = usePipeline((state) => state.fallback);
  const still = fallback === "unavailable" ? null : fallback;
  const sameTimeline = useTimeline(
    ({ view }) => still !== null && still.revision === view?.revision,
  );
  const keepCanvas = useTransport(
    ({ frame }) => sameTimeline && frame === still?.frame,
  );
  const retained =
    footage && footage.gen === handoff.confirmed?.gen ? footage : null;
  const needsPage = !!retained && (!pipelineEnabled || !pipelineActive);
  const currentDocument = retained
    ? !needsPage && retained.revision === revision
    : handoff.confirmed?.revision === revision || mixedRevision === revision;
  const parked =
    retained || (fallback && !currentDocument) ? handoff.confirmed?.gen : null;
  const replacement = useRef<ReturnType<
    typeof Promise.withResolvers<boolean>
  > | null>(null);
  const restoring =
    keepCanvas && currentDocument ? handoff.confirmed?.gen : null;
  const previewsParked = useRef(false);
  /** The page is loading the footage the canvas drew, and shows it beneath itself until then. */
  const [handingBack, setHandingBack] = useState(false);
  useLayoutEffect(() => {
    const send = () => {
      previewsParked.current = pipelineActive;
      for (const [gen, connection] of connections.current) {
        if (gen === parked || gen === handoff.retiring) continue;
        // The retiring plan must not park a camera the new document has just drawn.
        if (
          pipelineActive &&
          gen === releasesHold.current &&
          pipeline.current?.holding
        )
          continue;
        if (gen === restoring) connection.pipeline(true, [], pipelineDrawn);
        else connection.pipeline(pipelineActive, pipelineDrawn, pipelineNative);
      }
    };
    if (!pipelineActive && previewsParked.current)
      setHandingBack(useTransport.getState().state.kind !== "playing");
    if (!pipelineActive || previewsParked.current) return send();
    // The preview is a separate document whose frames reach the screen on their own. Parking its
    // videos within a frame of first showing the canvas can blank the viewer before the canvas
    // appears, so they keep drawing until the canvas has been on screen for a frame.
    let request = requestAnimationFrame(() => {
      request = requestAnimationFrame(send);
    });
    return () => cancelAnimationFrame(request);
  }, [
    pipelineActive,
    pipelineDrawn,
    pipelineNative,
    parked,
    restoring,
    handoff.retiring,
  ]);

  useLayoutEffect(() => {
    const element = stage.current;
    if (!handingBack || !element) return;
    const update = () => {
      const pending = element.querySelector(
        "iframe[data-live][data-seek-pending]",
      );
      if (!pending || useTransport.getState().state.kind === "playing")
        setHandingBack(false);
    };
    const observer = new MutationObserver(update);
    observer.observe(element, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-seek-pending", "data-live"],
    });
    const unsubscribe = useTransport.subscribe(update);
    update();
    return () => {
      observer.disconnect();
      unsubscribe();
    };
  }, [handingBack]);

  useEffect(() => {
    const picture = handoff.confirmed;
    const preview = picture && connections.current.get(picture.gen);
    if (!preview || !pipelineActive) return;
    const send = (frame: number | null) =>
      preview.handBack(
        frame === null ? null : frameTime(frame, useTransport.getState().fps),
      );
    send(usePipeline.getState().handsBackAt);
    return usePipeline.subscribe(({ active, handsBackAt }, previous) => {
      // Once it has handed back, the videos loaded for it are the ones on screen.
      if (active && handsBackAt !== previous.handsBackAt) send(handsBackAt);
    });
  }, [pipelineActive, handoff.confirmed]);

  const waitLabel = useRef<HTMLDivElement>(null);
  const [showWait] = useState(() =>
    createViewerWait((message) =>
      paintViewerWait(waitLabel.current, transport, message),
    ),
  );
  useLayoutEffect(() => () => showWait(null), [showWait]);

  const preparationMessage =
    copies && copies.ready < copies.total
      ? copies.failed
        ? "Footage could not be prepared"
        : `Preparing footage ${Math.floor(copies.progress * 100)}%`
      : footagePending
        ? footageMade === null
          ? "Preparing footage"
          : `Preparing footage ${Math.floor(footageMade * 100)}%`
        : handoff.kind === "waiting-for-range"
          ? "Preview updates when you stop or extend playback"
          : handoff.kind === "retrying" || candidate?.attempt
            ? "Preparing preview"
            : null;

  const waitingForScript = useRef<ReturnType<
    typeof Promise.withResolvers<boolean>
  > | null>(null);
  const scriptReady = useRef(0);
  // A Script edit holds Play for the whole saved preview. A separate audio
  // read or a scene-only update can't satisfy it.
  const needsScriptPreview = useEffectEvent(
    () => scriptRevision === "saving" || scriptRevision > scriptReady.current,
  );
  const failedRevision = useRef(0);
  const timelineError = useWorkspace((state) => state.editorErrors.timeline);
  // Readiness follows acknowledgments and painted pixels without rendering React per frame.
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const update = () => {
      const { frame, state, fps } = useTransport.getState();
      const preview = element.querySelector("iframe[data-live]");
      const canvas = pipelineCanvas.current;
      const canvasShows =
        canvas?.dataset.frame === String(frame) &&
        canvas.dataset.standin === "false";
      const pendingScript =
        scriptRevision !== "saving" && scriptRevision > scriptReady.current;
      const canvasMatches =
        !pendingScript ||
        !pipelineActive ||
        (pipeline.current?.still?.revision ===
          useTimeline.getState().view?.revision &&
          !!canvas?.dataset.source &&
          (change.path !== composition ||
            !change.version ||
            canvas.dataset.source === change.version));
      const ready =
        handoff.kind === "showing" &&
        currentDocument &&
        preview !== null &&
        !preview.hasAttribute("data-seek-pending") &&
        preview.getAttribute("data-standin") !== "true" &&
        (!pipelineActive || state.kind !== "stopped" || canvasShows) &&
        (!pendingScript || !timelineError) &&
        canvasMatches;
      if (handoff.kind === "failed") failedRevision.current = revision;
      if (pendingScript && revision >= scriptRevision) {
        if (ready || failedRevision.current === revision) {
          if (ready) scriptReady.current = revision;
          waitingForScript.current?.resolve(ready);
          waitingForScript.current = null;
        }
      }
      if (fallback && ready) usePipeline.setState({ fallback: null });
      else if (still && handoff.kind === "failed")
        usePipeline.setState({ fallback: "unavailable" });
      // The preview confirms an edit's document a few hundred milliseconds after the canvas
      // draws it. A canvas drawn from the composition's latest saved bytes already holds the edit;
      // one from before it, such as an agent's edit the timeline has not read yet, does not.
      const canvasCurrent =
        pipelineActive &&
        state.kind === "stopped" &&
        canvasShows &&
        change.path === composition &&
        change.version !== null &&
        canvas.dataset.source === change.version;
      if (ready || handoff.kind === "failed") {
        replacement.current?.resolve(ready);
        replacement.current = null;
        previewSettled(projectId);
      }
      if (needsPage)
        showWait(
          handoff.kind === "failed"
            ? "Preview unavailable"
            : "Preparing preview",
        );
      else if (ready || canvasCurrent) showWait(null);
      else if (fallback === "unavailable") showWait("Preview unavailable");
      else if (preparationMessage) showWait(preparationMessage);
      else if (fallback && !keepCanvas) showWait("Preparing preview");
      else if (
        state.kind === "stopped" &&
        handoff.confirmed &&
        (fallback ||
          handoff.kind === "loading" ||
          handoff.kind === "promoting" ||
          preview?.hasAttribute("data-seek-pending") ||
          preview?.getAttribute("data-standin") === "true" ||
          pipelineActive)
      )
        showWait(LOADING_FRAME);
      else showWait(null);

      if (!ready) element.removeAttribute("data-preview-ready");
      else if (element.getAttribute("data-preview-ready") !== String(revision))
        element.setAttribute("data-preview-ready", String(revision));
    };
    const observer = new MutationObserver(update);
    observer.observe(element, {
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-seek-pending",
        "data-frame",
        "data-standin",
        "data-source",
        "data-live",
      ],
    });
    const unsubscribe = useTransport.subscribe(update);
    update();
    return () => {
      observer.disconnect();
      unsubscribe();
    };
  }, [
    handoff,
    scriptRevision,
    timelineError,
    change,
    composition,
    currentDocument,
    needsPage,
    fallback,
    keepCanvas,
    pipelineActive,
    preparationMessage,
    showWait,
    projectId,
  ]);

  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      // Placed within the frame that resized the stage, so the picture never paints off its place.
      flushSync(() => setStageSize({ width, height }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const shownHandoff = useRef(handoff);
  const timingEligible = useRef(false);
  const [timingReady, setTimingReady] = useState<number | null>(null);
  useLayoutEffect(() => {
    const gen = handoff.confirmed?.gen;
    if (!gen || gen !== timingReady || retained) return;
    const page = connections.current.get(gen);
    if (!pipelineActive) {
      page?.showFootage(null);
      return;
    }
    if (page?.linked)
      pipeline.current?.bind(
        page.linked,
        page.showFootage,
        `${documentId.current}-${gen}`,
        page.placementMix,
      );
  }, [handoff.confirmed, timingReady, pipelineActive, pipelineDrawn, retained]);
  const owner = useRef({ retained, needsPage, change, currentDocument });
  useLayoutEffect(() => {
    owner.current = { retained, needsPage, change, currentDocument };
  }, [retained, needsPage, change, currentDocument]);
  const settled = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    shownHandoff.current = handoff;
    if (handoff.kind !== "loading" && handoff.kind !== "promoting") {
      settled.current?.();
      settled.current = null;
    }
  }, [handoff]);
  const waitForPicture = () =>
    new Promise<void>((resolve) => {
      const { kind } = shownHandoff.current;
      if (kind !== "loading" && kind !== "promoting") resolve();
      else settled.current = resolve;
    });
  /** Settles once the server has said whether the page that connected last takes edits in place. */
  const authorizing = useRef<Promise<void> | null>(null);
  /** Called when the page being loaded connects, before it is shown. */
  const connected = useRef<(() => void) | null>(null);
  /**
   * Waits for the project's first page and says whether it can take an edit made while it loads.
   * Loading another page in its stead would start the wait again. The canvas has to cover it, as
   * the page shows the picture from before the edit.
   */
  const openingPageTakesEdit = async (signal: AbortSignal) => {
    const gen = latest.current;
    if (
      !pipeline.current ||
      shownHandoff.current.confirmed ||
      documentCompositions.current.get(gen) !== ROOT_COMPOSITION
    )
      return false;
    const kept = await new Promise<boolean>((resolve) => {
      const check = () => {
        const { active, stopped } = usePipeline.getState();
        if (
          signal.aborted ||
          stopped !== null ||
          useTransport.getState().state.kind !== "stopped" ||
          (!active && connections.current.has(gen))
        )
          done(false);
      };
      const stops = [
        usePipeline.subscribe(check),
        useTransport.subscribe(check),
      ];
      const done = (kept: boolean) => {
        for (const stop of stops) stop();
        signal.removeEventListener("abort", check);
        connected.current = null;
        resolve(kept);
      };
      signal.addEventListener("abort", check);
      connected.current = check;
      check();
      // An edit saved while the server compiled the page leaves it unable to take edits.
      void fetch(
        `/api/projects/${encodeURIComponent(projectId)}/isolated-preview?document=${documentId.current}-${gen}&cutroom-status=1`,
        { signal },
      )
        .then((response) => response.json())
        .then((status) => {
          if (!z.object({ allowed: z.boolean() }).parse(status).allowed)
            done(false);
        })
        .catch(() => done(false));
      void waitForPicture().then(() => done(!!shownHandoff.current.confirmed));
    });
    if (kept) await authorizing.current;
    return kept;
  };
  /**
   * A stopped pipeline draws a saved edit from footage it reads from the server, and reading the
   * edit's document keeps a long timeline's server busy, so the picture goes first. Ends as soon as
   * the pipeline cannot draw it: it needs that document first, it stops, playback or a seek starts,
   * or a newer view replaces it.
   */
  const pipelineDrawsEdit = (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const attached = pipeline.current;
      const revision = useTimeline.getState().view?.revision;
      const { frame, state } = useTransport.getState();
      if (
        !attached ||
        !revision ||
        !usePipeline.getState().active ||
        state.kind !== "stopped" ||
        attached.still?.revision === revision ||
        attached.awaitsDocument
      )
        return resolve();
      const stops = [
        attached.onChange(() => {
          if (attached.still?.revision === revision || attached.awaitsDocument)
            done();
        }),
        usePipeline.subscribe(({ active }) => {
          if (!active) done();
        }),
        useTransport.subscribe((now) => {
          if (now.state.kind !== "stopped" || now.frame !== frame) done();
        }),
        useTimeline.subscribe(({ view }) => {
          if (view?.revision !== revision) done();
        }),
      ];
      const timer = window.setTimeout(done, PIPELINE_DRAW_TIMEOUT);
      signal.addEventListener("abort", done, { once: true });
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        for (const stop of stops) stop();
        resolve();
      }
    });
  /**
   * Documents from before the playhead's last move with an edit, and the frame each keeps.
   * Any other frame of a document that predates the edit can be the wrong picture.
   */
  const pins = useRef(new Map<number, number>());
  const frameFor = (gen: number) =>
    pins.current.get(gen) ?? useTransport.getState().frame;
  useEffect(
    () =>
      useTransport.subscribe((state, previous) => {
        if (!state.held) return pins.current.clear();
        if (
          state.held !== "saving" ||
          (previous.held === "saving" && state.frame === previous.frame)
        )
          return;
        const first = shownHandoff.current.confirmed?.gen ?? 1;
        for (let gen = first; gen <= latest.current; gen++)
          if (!pins.current.has(gen)) pins.current.set(gen, previous.frame);
      }),
    [],
  );
  /** Until the server has an edit that moved the playhead, the preview read can predate it. */
  const editSaved = () =>
    new Promise<void>((resolve) => {
      if (useTransport.getState().held !== "saving") return resolve();
      const stop = useTransport.subscribe(({ held }) => {
        if (held === "saving") return;
        stop();
        resolve();
      });
    });
  const refresh = useRef<ReturnType<
    typeof previewRefresh<typeof change>
  > | null>(null);
  /** Settles once the open page has refused the latest edit, so only its replacement shows it whole. */
  const refusal = useRef(Promise.withResolvers<void>());
  /** The composition each document shows, fixed when it is requested. */
  const shownComposition = useRef(composition);
  shownComposition.current = composition;
  const documentCompositions = useRef(new Map<number, string>());
  /** The revision each document was loaded for, before any update in place. */
  const loadedRevisions = useRef(new Map<number, number>());
  /**
   * The latest change the root's bytes may not show: one to another file, or one that arrived
   * in the same render as a later change, so its file is unknown.
   */
  const otherFileChanged = useRef(0);
  /** Each root save's file version, by revision. */
  const rootVersions = useRef(new Map<number, string>());
  const seenChange = useRef(revision);
  const latestChange = useRef(change);
  latestChange.current = change;
  /** The variable overrides each document was requested with, as HyperFrames' query. */
  const documentVariables = useRef(new Map<number, string>());
  /** The clip whose versions each document carries, to switch them within a frame. */
  const documentAuditions = useRef(new Map<number, string | null>());
  const compositing = window.cutroomDesktop?.gpuCompositing;
  const previewQuery = (gen: number) => {
    const shown = documentCompositions.current.get(gen) ?? ROOT_COMPOSITION;
    return `${
      shown === ROOT_COMPOSITION
        ? ""
        : `&composition=${encodeURIComponent(shown)}`
    }${documentVariables.current.get(gen) ?? ""}${auditionQuery(
      documentAuditions.current.get(gen) ?? null,
    )}${nativeRampDocuments.current.has(gen) ? "&cutroom-native-ramp=1" : ""}`;
  };
  // A late video can cover the restored frame. Without footage, keep the document reload
  // required by changes such as an incompatible title stylesheet. A prepared candidate already
  // covers the picture, so it only gives way to a document still showing the newly saved bytes,
  // as after an Undo; any other picture would step back before the next one arrives.
  const discardSuperseded = (gen: number) => {
    const { confirmed } = handoff;
    if (
      candidate?.gen !== gen ||
      latest.current !== gen ||
      !confirmed ||
      confirmed.gen === gen ||
      (handoff.kind === "promoting" &&
        (retained ||
          confirmed.revision !== loadedRevisions.current.get(confirmed.gen) ||
          (mixedRevision ?? 0) > confirmed.revision ||
          otherFileChanged.current > confirmed.revision ||
          change.path !== ROOT_COMPOSITION ||
          documentCompositions.current.get(confirmed.gen) !==
            ROOT_COMPOSITION ||
          !change.version ||
          connections.current.get(confirmed.gen)?.saved?.source !==
            change.version)) ||
      audioSwap.current?.gen === gen ||
      loadingRevision.current?.revision === revision ||
      useTransport.getState().state.kind !== "stopped" ||
      previewQuery(gen) !== previewQuery(confirmed.gen) ||
      !useTimeline
        .getState()
        .view?.timeline.clips.some((clip) => clip.kind === "video")
    )
      return false;
    latest.current = confirmed.gen;
    loadingRevision.current = null;
    const eligible = !!connections.current.get(confirmed.gen)?.timingAllowed;
    timingEligible.current = eligible;
    setTimingReady(eligible ? confirmed.gen : null);
    transition({ type: "cancelled", gen });
    return true;
  };
  const reload = (
    revision: number,
    deadline = performance.now() + READY_TIMEOUT,
    audio?: { previous: number } | "native",
    attempt?: number,
  ) => {
    starting.current?.attempt.abort();
    latest.current = ++generation.current;
    audioSwap.current =
      audio && audio !== "native"
        ? { gen: latest.current, previous: audio.previous }
        : null;
    if (audio === "native") nativeRampDocuments.current.add(latest.current);
    documentCompositions.current.set(latest.current, shownComposition.current);
    documentVariables.current.set(
      latest.current,
      previewVariablesQuery(shownComposition.current),
    );
    documentAuditions.current.set(latest.current, auditionClip());
    loadingRevision.current = { gen: latest.current, revision };
    transition({ type: "navigate", gen: latest.current, deadline, attempt });
  };
  const canPromote = (gen: number) => {
    const audio = audioSwap.current;
    const transport = useTransport.getState();
    if (
      audio?.gen !== gen ||
      (transport.state.kind === "stopped" && !transport.held)
    )
      return true;
    // Keep the same running player if Play arrives while the prepared document warms.
    audioSwap.current = null;
    setAudioReady(audio.previous);
    transition({ type: "cancelled", gen });
    return false;
  };
  useLayoutEffect(() => {
    if (!candidate || audioSwap.current?.gen !== candidate.gen) return;
    if (!canPromote(candidate.gen)) return;
    return useTransport.subscribe(() => {
      canPromote(candidate.gen);
    });
  }, [candidate?.gen]);
  useEffect(() => {
    if (
      audioReady === null ||
      handoff.kind !== "showing" ||
      handoff.confirmed?.gen !== audioReady
    )
      return;
    const apply = () => {
      const state = useTransport.getState();
      if (
        state.state.kind !== "stopped" ||
        state.held ||
        checking.current ||
        editPicture()
      )
        return;
      setAudioReady(null);
      stop();
      reload(shownRevision.current, undefined, { previous: audioReady });
    };
    const stop = useTransport.subscribe(apply);
    apply();
    return stop;
  }, [audioReady, handoff]);
  useLayoutEffect(() => {
    const closing = new AbortController();
    refresh.current = previewRefresh(
      async (change, isLatest) => {
        refusal.current = Promise.withResolvers();
        await afterEditBurst(projectId, shownComposition.current);
        await editSaved();
        if (!pipeline.current?.loadedRevision)
          await pipelineDrawsEdit(closing.signal);
        if (
          !(await openingPageTakesEdit(closing.signal)) &&
          timingEligible.current &&
          useTransport.getState().state.kind === "stopped"
        )
          await waitForPicture();
        if (closing.signal.aborted || !isLatest()) return;
        const readyDeadline = performance.now() + READY_TIMEOUT;
        const state = shownHandoff.current;
        const picture =
          state.kind !== "loading" && state.kind !== "promoting"
            ? state.confirmed
            : null;
        const preview = picture && connections.current.get(picture.gen);
        const attempt = new AbortController();
        checking.current = attempt;
        const signal = AbortSignal.any([closing.signal, attempt.signal]);
        const timer = window.setTimeout(
          () => {
            transition({
              type: "check-failed",
              revision: change.revision,
              reason: new Error(
                "The preview did not finish loading or drawing in time.",
              ),
            });
            attempt.abort();
          },
          Math.max(0, readyDeadline - performance.now()),
        );
        if (picture)
          transition({
            type: "check",
            revision: change.revision,
            deadline: readyDeadline,
          });
        try {
          const { kind } = useTransport.getState().state;
          // Without the footage pipeline a playing page can take an edit further ahead.
          const native = !usePipeline.getState().active;
          const playing =
            kind === "playing" &&
            native &&
            (change.path === ROOT_COMPOSITION ||
              change.path === PROJECT_DOCUMENT_PATH);
          // A layout update can move the pictures already on the page, never add or remove clips.
          const before = previousView.current;
          const clipCountChanged =
            before &&
            lastSaved.current &&
            preview?.saved?.timeline === before.revision &&
            lastSaved.current.clips.length !== before.timeline.clips.length;
          if (
            preview &&
            change.path === ROOT_COMPOSITION &&
            (playing || (kind === "stopped" && native && !editPicture())) &&
            !clipCountChanged &&
            !needsScriptPreview() &&
            documentCompositions.current.get(picture.gen) ===
              ROOT_COMPOSITION &&
            !owner.current.retained
          ) {
            const shown = await preview
              .showScenes(change.version, signal)
              .catch((reason: unknown) => {
                console.debug("The scenes need a fresh document:", reason);
                return false;
              });
            if (signal.aborted || !isLatest()) return;
            if (shown) {
              setMixedRevision(change.revision);
              transition({ type: "mixed", revision: change.revision });
              reportEditorError("viewer", null);
              if (!playing)
                await preview
                  .confirmScenes(signal)
                  .catch((reason: unknown) =>
                    console.debug(
                      "The next edit needs a fresh document:",
                      reason,
                    ),
                  );
              return;
            }
          }
          if (
            picture &&
            unconfirmedClipPage.current !== picture.gen &&
            preview?.timingAllowed &&
            !owner.current.retained &&
            !pipeline.current?.holding &&
            // A scene's own file can change with the root, as captions do with a ripple; the
            // page swaps the scene in place, or refuses and reloads.
            (/\.html?$/i.test(change.path) ||
              change.path === PROJECT_DOCUMENT_PATH) &&
            documentCompositions.current.get(picture.gen) ===
              ROOT_COMPOSITION &&
            (kind === "stopped" || playing) &&
            !editPicture()
          ) {
            const timing = new AbortController();
            const timingSignal = AbortSignal.any([signal, timing.signal]);
            const timingTimer = window.setTimeout(
              () => timing.abort(),
              PREVIEW_TIMING_TIMEOUT_MS,
            );
            let started = false;
            const stop = useTransport.subscribe((state) => {
              // The page finishes an update it has started, even once Play stops waiting for it.
              if (started && (playing || state.state.kind === "playing"))
                return;
              // It finishes one before the playhead moves too.
              if (
                state.state.kind !== kind &&
                (playing || state.state.kind !== "scrubbing")
              )
                timing.abort();
            });
            const landed = async () => {
              const landing = editsLanding(projectId, shownComposition.current);
              if (!landing) return false;
              await new Promise((resolve) => {
                timingSignal.addEventListener("abort", resolve, { once: true });
                void landing.then(resolve);
              });
              return true;
            };
            try {
              if (
                await preview.updateTiming(
                  playing
                    ? null
                    : () => {
                        const { frame, fps } = useTransport.getState();
                        return frameTime(frame, fps);
                      },
                  timingSignal,
                  isLatest,
                  landed,
                  () => {
                    started = true;
                    // A newer edit waits for an update the page has started. Abandoning
                    // it would let the page finish it while refusing the next one.
                    if (checking.current === attempt) checking.current = null;
                  },
                )
              ) {
                // The page shows the edit at the playhead, so this document is current.
                pins.current.delete(picture.gen);
                showCaptionLine.current?.();
                transition({
                  type: "updated",
                  gen: picture.gen,
                  revision: change.revision,
                });
              }
              return;
            } catch (reason) {
              console.debug("Preview timing fell back to reload:", reason);
              if (!preview.timingAllowed) {
                timingEligible.current = false;
                setTimingReady(null);
              }
              if (signal.aborted || !isLatest()) return;
            } finally {
              clearTimeout(timingTimer);
              stop();
              // Only the page's update runs to its end. A newer edit still aborts the
              // reload or gain check this attempt falls back to.
              checking.current ??= attempt;
            }
          }
          refusal.current.resolve();
          let pictureAndSoundChanged = false;
          if (
            preview &&
            (preview.beneath ||
              useTransport.getState().state.kind === "playing")
          ) {
            const joined = joinSavedSounds();
            // An Undo first takes back the sounds it undoes, so the check can keep this page.
            if (preview.beneath) await joined;
            if (signal.aborted || !isLatest()) return;
            if (
              joined &&
              (/\.html?$/i.test(change.path) ||
                change.path === PROJECT_DOCUMENT_PATH)
            ) {
              // The playing page can already be reading this save. An outside edit may
              // have reached disk first, so only share the exact source we were sent.
              const read = soundRead.current;
              const saved =
                change.path === ROOT_COMPOSITION &&
                change.version &&
                read?.preview === preview &&
                read.revision === savedView()?.revision
                  ? await read.sounds
                  : null;
              if (signal.aborted || !isLatest()) return;
              const sounds =
                saved &&
                saved === preview.savedSounds &&
                saved.version === change.version
                  ? saved
                  : await preview.readSounds();
              if (signal.aborted || !isLatest()) return;
              // When the saved picture and sound both changed, a fader or scene
              // layout alone cannot update the page. The sound still goes ahead.
              pictureAndSoundChanged =
                sounds?.mix === null &&
                change.path === ROOT_COMPOSITION &&
                sounds.version === change.version &&
                !preview.linked &&
                sounds.signature !==
                  (preview.beneath?.signature ?? preview.state.mixSignature);
              if (sounds?.mix) {
                await joined;
                if (sounds.version !== pipeline.current?.drawnSource) {
                  await readOutsideEdit(projectId);
                  await pipeline.current?.planning;
                }
                if (signal.aborted || !isLatest()) return;
                if (mayHear(picture.gen, preview, sounds))
                  await preview.joinSounds(sounds).catch(() => false);
                // The page plays the whole edit now, so no other page has to replace it.
                if (
                  sounds.version === pipeline.current?.drawnSource &&
                  mayTakeSounds(picture.gen) &&
                  !pipeline.current.holding &&
                  (await preview.mix(sounds.mix, signal).catch(() => false))
                ) {
                  if (signal.aborted || !isLatest()) return;
                  setMixedRevision(change.revision);
                  transition({ type: "mixed", revision: change.revision });
                  reportEditorError("viewer", null);
                  return;
                }
                if (signal.aborted || !isLatest()) return;
              }
            }
          }
          if (
            preview &&
            !pictureAndSoundChanged &&
            unconfirmedClipPage.current !== picture.gen &&
            (/\.html?$/i.test(change.path) ||
              change.path === PROJECT_DOCUMENT_PATH)
          ) {
            // While playing over the footage pipeline, a scene key can keep this page and its sound.
            const shownMix = preview.state.mixSignature;
            const linked =
              preview.linked &&
              pipeline.current?.loadedRevision === preview.linked;
            const live =
              shownMix &&
              (shownMix.startsWith("timing:") ||
                (usePipeline.getState().active &&
                  (linked ||
                    (useTransport.getState().state.kind === "playing" &&
                      !pipeline.current?.holding))))
                ? `&cutroom-layout=${documentId.current}-${picture.gen}&cutroom-shown=${encodeURIComponent(shownMix)}` +
                  (linked
                    ? `&cutroom-applied=${encodeURIComponent(JSON.stringify(pipeline.current?.applied))}`
                    : "")
                : "";
            try {
              const waitForPlan = () =>
                Promise.race([
                  pipeline.current?.planning,
                  new Promise<void>((resolve) =>
                    signal.addEventListener("abort", () => resolve(), {
                      once: true,
                    }),
                  ),
                ]);
              const retain = async (
                binding: NonNullable<TrackGainPreview["binding"]>,
                placement: boolean,
              ) => {
                if (
                  !linked ||
                  !live ||
                  binding.page !== `${documentId.current}-${picture.gen}` ||
                  binding.mix.signature !== shownMix ||
                  (change.path === ROOT_COMPOSITION
                    ? change.version !== binding.after.source
                    : change.path !== PROJECT_DOCUMENT_PATH)
                )
                  return;
                if (savedView()?.revision !== binding.after.timeline)
                  await readPreviewRevision(
                    projectId,
                    binding.after.timeline,
                    signal,
                  );
                if (signal.aborted || !isLatest()) return;
                if (!placement) await waitForPlan();
                const current = (signature = shownMix) =>
                  !signal.aborted &&
                  isLatest() &&
                  preview.state.mixSignature === signature &&
                  connections.current.get(picture.gen) === preview &&
                  shownHandoff.current.confirmed?.gen === picture.gen &&
                  pipeline.current?.loadedRevision === preview.linked;
                const commit = pipeline.current?.prepareBinding(
                  binding,
                  placement,
                );
                if (!commit || !current()) return;
                if (binding.mix.clip) unconfirmedClipPage.current = picture.gen;
                const applied = await preview.mix(
                  binding.mix,
                  signal,
                  placement,
                );
                if (applied && current(binding.mix.clip?.next) && commit()) {
                  unconfirmedClipPage.current = null;
                  setFootage({
                    gen: picture.gen,
                    revision: change.revision,
                    source: binding.after.source,
                  });
                  transition({ type: "mixed", revision: change.revision });
                  reportEditorError("viewer", null);
                  return true;
                }
                if (!applied && current()) unconfirmedClipPage.current = null;
                if (unconfirmedClipPage.current === picture.gen)
                  throw Error("The saved clip was superseded.");
              };

              if (
                linked &&
                live &&
                change.path === ROOT_COMPOSITION &&
                pipeline.current?.clipHistory(change.version)
              ) {
                await editsLanding(projectId, ROOT_COMPOSITION);
                if (signal.aborted || !isLatest()) return;
              }
              if (
                linked &&
                live &&
                change.path === ROOT_COMPOSITION &&
                change.version !== pipeline.current?.applied?.source &&
                savedView()?.revision === pipeline.current?.applied?.timeline
              ) {
                // An outside edit, such as an agent's: once the timeline shows it, the
                // pipeline can check its placement before the slower compiled check.
                await readOutsideEdit(projectId);
                if (signal.aborted || !isLatest()) return;
              }
              if (
                linked &&
                live &&
                change.path === ROOT_COMPOSITION &&
                pipeline.current?.checkingPlacement &&
                !previewQuery(picture.gen)
              ) {
                await waitForPlan();
                if (signal.aborted || !isLatest()) return;
                const placement = pipeline.current?.placement;
                if (placement && (await retain(placement, true))) return;
                if (signal.aborted || !isLatest()) return;
              }
              const response = await fetch(
                `/api/projects/${encodeURIComponent(projectId)}/isolated-preview?cutroom-mix=1&v=${change.revision}${previewQuery(picture.gen)}${live}`,
                { signal: AbortSignal.any([signal, preview.signal]) },
              );
              if (!response.ok)
                throw new Error(
                  `The preview could not be updated (HTTP ${response.status}).`,
                );
              const snapshot = TrackGainPreviewSchema.parse(
                await response.json(),
              );
              if (signal.aborted || !isLatest()) return;
              if (snapshot.signature === preview.beneath?.signature) {
                await editsLanding(projectId, ROOT_COMPOSITION);
                await joinSavedSounds();
                if (signal.aborted || !isLatest()) return;
              }
              if (
                snapshot.binding &&
                (owner.current.retained || snapshot.signature !== shownMix) &&
                (await retain(snapshot.binding, false))
              )
                return;
              if (signal.aborted || !isLatest()) return;
              if (
                !owner.current.retained &&
                !pipeline.current?.holding &&
                ((await preview.layout(snapshot, signal)) ||
                  (await preview.mix(snapshot, signal)))
              ) {
                if (signal.aborted || !isLatest()) return;
                setMixedRevision(change.revision);
                transition({ type: "mixed", revision: change.revision });
                reportEditorError("viewer", null);
                return;
              }
            } catch (reason) {
              if (
                unconfirmedClipPage.current === picture.gen &&
                isLatest() &&
                !closing.signal.aborted
              ) {
                reload(change.revision);
                return;
              }
              if (!signal.aborted && isLatest())
                transition({
                  type: "check-failed",
                  revision: change.revision,
                  reason,
                });
              return;
            }
          }
          // A document requested now must come from after the edit.
          await editSaved();
          if (!isLatest() || signal.aborted) return;
          reload(change.revision, readyDeadline);
        } finally {
          clearTimeout(timer);
          if (checking.current === attempt) checking.current = null;
        }
        if (
          !timingEligible.current ||
          useTransport.getState().state.kind !== "stopped"
        )
          return;
        // A newer invalidation replaces the pending destination while navigation runs.
        await new Promise<void>((resolve) => {
          settled.current = resolve;
        });
      },
      (reason) => reportEditorError("viewer", reason),
    );
    reload(shownRevision.current);
    return () => {
      closing.abort();
      checking.current?.abort();
      refresh.current?.dispose();
      replacement.current?.resolve(false);
      replacement.current = null;
      settled.current?.();
      settled.current = null;
    };
  }, []);
  /** The root file version a confirmed page shows: its latest root save, or the bytes it loaded. */
  const shownRootVersion = (confirmed: { gen: number; revision: number }) => {
    const shown = retained
      ? retained.revision
      : Math.max(confirmed.revision, mixedRevision ?? 0);
    const last = [...rootVersions.current].findLast(([at]) => at <= shown);
    return last
      ? last[1]
      : connections.current.get(confirmed.gen)?.saved?.source;
  };
  const mayTakeSounds = (gen: number) =>
    shownHandoff.current.confirmed?.gen === gen &&
    documentCompositions.current.get(gen) === ROOT_COMPOSITION &&
    unconfirmedClipPage.current !== gen &&
    !owner.current.retained;
  /** Whether a page may take saved sounds: the canvas must draw that same saved edit already. */
  const mayHear = <Sounds extends Pick<PreviewSounds, "version" | "signature">>(
    gen: number,
    preview: ReturnType<typeof connectPreview>,
    sounds: Sounds | null | undefined,
  ): sounds is Sounds =>
    !!sounds &&
    (sounds.version !== preview.heard ||
      sounds.signature !== preview.state.mixSignature) &&
    sounds.version === pipeline.current?.drawnSource &&
    mayTakeSounds(gen);
  const joining = useRef<{
    preview: ReturnType<typeof connectPreview>;
    revision: string;
    done: Promise<void>;
  } | null>(null);
  /** The timeline as last saved, whose clips the page most likely has. */
  const lastSaved = useRef<Timeline | null>(null);
  const previousView = useRef<ReturnType<typeof savedView>>(null);
  /** The timeline a page played before it took newer sounds. */
  const beneathTimeline = useRef<{
    preview: ReturnType<typeof connectPreview>;
    timeline: Timeline;
  } | null>(null);
  /** The timelines open pages show, by root file. An edit outside the timeline forgets them. */
  const drawnTimelines = useRef(new Map<string, DrawnTimeline>());
  const soundRead = useRef<{
    preview: ReturnType<typeof connectPreview>;
    revision: string;
    sounds: ReturnType<ReturnType<typeof connectPreview>["readSounds"]>;
  } | null>(null);
  /** Reads the shown edit's sounds for a page, once per saved edit. */
  const readSavedSounds = (preview: ReturnType<typeof connectPreview>) => {
    const revision = savedView()?.revision;
    const last = soundRead.current;
    if (last && last.preview === preview && last.revision === revision)
      return last.sounds;
    const sounds = preview.readSounds();
    soundRead.current = revision ? { preview, revision, sounds } : null;
    return sounds;
  };
  /**
   * Gives the page that has the transport the shown edit's sounds, once it is saved and the canvas
   * draws it. Its replacement takes longer than playback can take to reach the edit.
   */
  const joinSavedSounds = () => {
    const shown = shownPreview();
    const revision = useTimeline.getState().view?.revision;
    if (!shown || !revision || !usePipeline.getState().active) return;
    const { gen, preview } = shown;
    if (
      joining.current?.preview === preview &&
      joining.current.revision === revision
    )
      return joining.current.done;
    const played = beneathTimeline.current;
    const undone =
      preview.beneath &&
      played?.preview === preview &&
      sameValue(savedView()?.timeline, played.timeline);
    // An Undo's sounds may be loading already.
    if (!undone) preview.dropLoadingSounds();
    const join = async () => {
      const read = readSavedSounds(preview);
      await pipeline.current?.planning;
      // An Undo needs no read: the page still holds what it played before.
      const { beneath } = preview;
      const own = beneathTimeline.current;
      if (
        own?.preview === preview &&
        sameValue(savedView()?.timeline.tracks, own.timeline.tracks) &&
        mayHear(gen, preview, beneath) &&
        (await preview.joinSounds(beneath).catch(() => false))
      )
        return;
      let sounds = await read;
      await pipeline.current?.planning;
      if (sounds && sounds.version !== pipeline.current?.drawnSource) {
        // An outside edit, such as an agent's, that the timeline has yet to show.
        await readOutsideEdit(projectId);
        await pipeline.current?.planning;
        sounds = await readSavedSounds(preview);
      }
      if (mayHear(gen, preview, sounds))
        await preview.joinSounds(sounds).catch((reason) => {
          console.debug("The preview kept its sounds:", reason);
        });
    };
    const done = join();
    joining.current = { preview, revision, done };
    return done;
  };
  /**
   * Resolves once the open page can play an edit it does not have: the canvas draws the saved
   * picture, the page can take the saved sounds, and its own graphics near the playhead have not
   * changed. Its replacement then loads during playback. Stays pending when only the replacement
   * will do.
   */
  const openPagePlaysEdit = async (
    gen: number,
    preview: ReturnType<typeof connectPreview>,
    signal: AbortSignal,
  ) => {
    await Promise.race([
      refusal.current.promise,
      new Promise((resolve) => setTimeout(resolve, UPDATE_PATIENCE_MS)),
    ]);
    const plays = async () => {
      const sounds = await readSavedSounds(preview);
      await pipeline.current?.planning;
      const view = savedView();
      const shown = drawnTimelines.current.get(preview.shownSource ?? "");
      const page = shownHandoff.current.confirmed;
      return (
        !!sounds &&
        !!view &&
        !!shown &&
        !!page &&
        latestChange.current.outsideTimeline <= page.revision &&
        sounds.version === pipeline.current?.drawnSource &&
        !pipeline.current.holding &&
        mayTakeSounds(gen) &&
        pageGraphicsMatch(
          shown,
          { timeline: view.timeline, drawn: usePipeline.getState().drawn },
          useTransport.getState().frame,
        )
      );
    };
    await pipeline.current?.planning;
    const { path, version } = latestChange.current;
    // An outside edit, such as an agent's, that the timeline may have yet to show.
    if (path !== ROOT_COMPOSITION || version !== pipeline.current?.drawnSource)
      await readOutsideEdit(projectId);
    if (signal.aborted || !(await plays())) await new Promise(() => {});
  };
  const shownPreview = () => {
    const gen = shownHandoff.current.confirmed?.gen;
    const preview = gen !== undefined && connections.current.get(gen);
    return preview ? { gen, preview } : null;
  };
  // The page takes an edit after the canvas has drawn it, so the edit's caption line goes ahead
  // with the picture.
  const showCaptionLine = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    let last: {
      preview: ReturnType<typeof connectPreview>;
      lines: string;
    } | null = null;
    const show = () => {
      const { byRevision } = savedCaptionLines.getState();
      if (!last && !byRevision.size) return;
      const preview =
        shownPreview()?.preview ?? connections.current.get(latest.current);
      if (last && last.preview !== preview) last = null;
      if (!preview) return;
      const { frame, state } = useTransport.getState();
      const view = savedView();
      const still = pipeline.current?.still;
      const stopped = state.kind === "stopped" && usePipeline.getState().active;
      // The last picture and its line stay until the canvas draws the next one.
      if (
        stopped &&
        (!view || still?.revision !== view.revision || still.frame !== frame)
      )
        return;
      const captions =
        stopped &&
        view &&
        preview.shownSource !== pipeline.current?.drawnSource &&
        byRevision.get(view.revision);
      const lines = (captions && captionLinesAt(captions, view, frame)) || [];
      const next = JSON.stringify(lines);
      if (next === (last?.lines ?? "[]")) return;
      last = lines.length ? { preview, lines: next } : null;
      preview.showCaptionLines(lines);
    };
    const stops = [
      savedCaptionLines.subscribe(show),
      useTransport.subscribe(show),
      usePipeline.subscribe(show),
    ];
    let attached: typeof pipeline.current = null;
    const follow = () => {
      if (attached === pipeline.current) return;
      attached = pipeline.current;
      if (attached) stops.push(attached.onChange(show));
    };
    stops.push(usePipeline.subscribe(follow));
    follow();
    showCaptionLine.current = show;
    return () => {
      showCaptionLine.current = null;
      for (const stop of stops) stop();
    };
  }, [projectId]);
  /** Lets the playing page drop the sounds an edit took away before the edit is saved. */
  const shownSounds = (
    gen: number,
    starting: boolean,
  ): ExpectedLine | undefined => {
    const preview = connections.current.get(gen);
    const { view } = useTimeline.getState();
    if (
      !preview ||
      !view ||
      !usePipeline.getState().active ||
      !mayTakeSounds(gen) ||
      (savedView() &&
        preview.heard &&
        pipeline.current?.plannedSource(view.revision) === preview.heard)
    )
      return;
    // A paused refresh can take longer than Play waits. Its saved sounds may be ready already.
    const sounds = preview.savedSounds;
    if (starting && mayHear(gen, preview, sounds))
      void preview.joinSounds(sounds).catch(() => {});
    const { clips, fps } = view.timeline;
    const rate = fps.num / fps.den;
    const { frame } = useTransport.getState();
    const until = frame + EXPECTED_SECONDS * rate;
    const saved = lastSaved.current?.clips ?? clips;
    const alike = (clip: (typeof clips)[number]) => {
      let fallback: string | undefined;
      for (const other of saved) {
        if (
          !isAudioKind(other.kind) ||
          other.src !== clip.src ||
          other.track !== clip.track ||
          other.volume !== clip.volume ||
          other.playbackRate !== clip.playbackRate
        )
          continue;
        if (other.id === clip.id) return other.id;
        fallback ??= other.id;
      }
      return fallback;
    };
    return {
      sounds: clips
        .filter(
          ({ kind, enabled, start, duration }) =>
            enabled &&
            isAudioKind(kind) &&
            start + duration > frame - rate &&
            start < until,
        )
        .map((clip) => ({
          id: clip.id,
          like: alike(clip),
          start: frameTime(clip.start, fps),
          duration: frameTime(clip.duration, fps),
          mediaStart: clip.mediaStart ?? 0,
          rate: clip.playbackRate,
        })),
      until: frameTime(until, fps),
    };
  };
  // Playback may be about to reach a saved cut, so its sounds do not wait for the file's event.
  useLayoutEffect(() => {
    let last = savedView();
    let nativeEdit: number | null = null;
    /** An Undo's sounds went ahead of its answer, which may still refuse it. */
    let ahead = false;
    const keepOwn = () => {
      const preview = shownPreview()?.preview;
      if (
        preview &&
        !preview.beneath &&
        last &&
        pipeline.current?.plannedSource(last.revision) === preview.heard
      )
        beneathTimeline.current = { preview, timeline: last.timeline };
    };
    const goBack = () => {
      const shown = shownPreview();
      if (!shown) return;
      const { gen, preview } = shown;
      const { beneath } = preview;
      if (!beneath) return keepOwn();
      const own = beneathTimeline.current;
      const view = useTimeline.getState().view;
      if (
        ahead ||
        own?.preview !== preview ||
        !view ||
        useTransport.getState().state.kind !== "playing" ||
        !mayTakeSounds(gen) ||
        !sameValue(view.timeline, own.timeline)
      )
        return;
      ahead = true;
      joining.current = null;
      void preview.joinSounds(beneath).catch(() => {});
    };
    return useTimeline.subscribe((now, before) => {
      const view = savedView();
      if (now.view && now.view.timeline !== before.view?.timeline) {
        const playing = useTransport.getState().state.kind === "playing";
        if (usePipeline.getState().active) {
          if (playing) shownPreview()?.preview.expectSounds();
        } else if (
          !view &&
          before.view &&
          now.composition === before.composition &&
          !nativeSoundMatches(before.view.timeline, now.view.timeline, 0)
        ) {
          nativeEdit = shownRevision.current;
          // The native page cannot remix a cut. Undo registers its save just after showing it.
          if (
            playing &&
            !liveMixChange(before.view.timeline, now.view.timeline)
          )
            queueMicrotask(() => {
              if (hasPendingTimelineSaves()) transport.waitForEdit();
            });
        }
      }
      if (view && nativeEdit !== null) {
        // The save can beat its file event. Recheck the page before a queued Play runs.
        if (
          nativeEdit === shownRevision.current &&
          view.revision !== last?.revision &&
          !usePipeline.getState().active
        )
          refresh.current?.push({
            revision: nativeEdit,
            path: view.composition,
            version: null,
            outsideTimeline: latestChange.current.outsideTimeline,
          });
        nativeEdit = null;
      }
      if (view) lastSaved.current = view.timeline;
      if (!view) return goBack();
      const { clips, tracks } = view.timeline;
      const edited =
        ahead ||
        (!!last &&
          !(
            sameValue(clips, last.timeline.clips) &&
            sameValue(tracks, last.timeline.tracks)
          ));
      ahead = false;
      if (edited) {
        const source = last && pipeline.current?.plannedSource(last.revision);
        if (last && source) {
          const shown = new Set(
            [...connections.current.values()].map((page) => page.shownSource),
          );
          for (const old of drawnTimelines.current.keys())
            if (!shown.has(old)) drawnTimelines.current.delete(old);
          drawnTimelines.current.set(source, {
            timeline: last.timeline,
            drawn: usePipeline.getState().drawn,
          });
        }
        keepOwn();
        previousView.current = last;
      } else if (view.revision !== last?.revision)
        drawnTimelines.current.clear();
      last = view;
      if (!edited || !usePipeline.getState().active) return;
      // Paused, the whole update shows the edit. Play may not wait for it to end.
      if (useTransport.getState().state.kind !== "playing") {
        if (needsScriptPreview()) return;
        const shown = shownPreview();
        if (shown) void readSavedSounds(shown.preview);
      }
      // The canvas starts planning the same view as this store settles.
      else queueMicrotask(() => void joinSavedSounds());
    });
  }, [projectId]);
  useLayoutEffect(() => {
    if (!change.revision) return;
    if (change.path !== ROOT_COMPOSITION || revision > seenChange.current + 1)
      otherFileChanged.current = revision;
    seenChange.current = revision;
    if (change.path === ROOT_COMPOSITION && change.version)
      rootVersions.current.set(revision, change.version);
    if (loadingRevision.current?.revision !== revision) {
      const pending = starting.current;
      pending?.attempt.abort();
      if (pending) transition({ type: "cancelled", gen: pending.gen });
      else if (candidate?.attempt)
        transition({ type: "cancelled", gen: candidate.gen });
      else if (candidate && connections.current.has(candidate.gen))
        discardSuperseded(candidate.gen);
      else if (
        candidate &&
        handoff.confirmed &&
        handoff.confirmed.gen !== candidate.gen &&
        otherFileChanged.current <= handoff.confirmed.revision &&
        change.path === ROOT_COMPOSITION &&
        !!change.version &&
        change.version === shownRootVersion(handoff.confirmed) &&
        latest.current === candidate.gen &&
        audioSwap.current?.gen !== candidate.gen &&
        !needsPage &&
        useTransport.getState().state.kind === "playing" &&
        previewQuery(candidate.gen) === previewQuery(handoff.confirmed.gen)
      ) {
        // A save back to the root bytes the playing page shows, as an Undo of the edit whose
        // replacement has not connected yet, lets that replacement go: the save is checked
        // against the playing page instead of loading two more pages. Any other save keeps it,
        // and so does a change to another file, which the root's bytes cannot show.
        latest.current = handoff.confirmed.gen;
        loadingRevision.current = null;
        transition({ type: "cancelled", gen: candidate.gen });
      }
    }
    checking.current?.abort();
    refresh.current?.push(change);
  }, [change]);
  const loadRequiredPage = () => {
    const { kind } = shownHandoff.current;
    if (
      !refresh.current?.busy() &&
      (kind === "showing" || kind === "failed" || kind === "waiting-for-range")
    )
      reload(shownRevision.current);
  };
  useLayoutEffect(() => {
    if (needsPage) loadRequiredPage();
  }, [needsPage]);
  useLayoutEffect(() => {
    const closing = new AbortController();
    transport.waitToStart((quick, next) => {
      if (needsScriptPreview()) {
        if (
          failedRevision.current === shownRevision.current &&
          scriptRevision !== "saving"
        ) {
          failedRevision.current = 0;
          reload(shownRevision.current);
        }
        const start = (waitingForScript.current ??=
          Promise.withResolvers<boolean>());
        if (
          scriptRevision === "saving" ||
          !useWorkspace.getState().editorErrors.timeline
        )
          return { required: start.promise };
        return {
          required: loadTimeline(projectId, closing.signal).then(() =>
            closing.signal.aborted ||
            useWorkspace.getState().editorErrors.timeline
              ? false
              : start.promise,
          ),
        };
      }
      // Shuttling reads the timeline, independent of the preview's audio.
      if (next.kind === "shuttle") return null;
      if (owner.current.needsPage) {
        const wait = (replacement.current ??= Promise.withResolvers<boolean>());
        loadRequiredPage();
        return { required: wait.promise };
      }
      const native = !usePipeline.getState().active;
      if (!native && (quick || !timingEligible.current)) return null;
      const saving = editsLanding(projectId, shownComposition.current);
      const { confirmed } = shownHandoff.current;
      const stale = native && confirmed && !owner.current.currentDocument;
      if (!saving && !refresh.current?.busy() && !stale) return null;
      // Reuse only the exact page and mix that preceded this save. A failed picture
      // refresh must not silence playback, or let sound from an older cut through.
      const before = previousView.current;
      const after = savedView();
      if (
        native &&
        !saving &&
        before &&
        after &&
        before.composition === after.composition
      ) {
        const preview = shownPreview()?.preview;
        const { frame, loop, span, duration } = useTransport.getState();
        const from =
          !quick && !loop && !span && frame < duration - 1 ? frame : 0;
        if (
          preview?.saved?.timeline === before.revision &&
          preview.heard === preview.saved.source &&
          !preview.beneath &&
          nativeSoundMatches(before.timeline, after.timeline, from)
        )
          return null;
      }
      // A native player cannot play a moved sound separately from its picture.
      if (native) {
        const editedPage = async () => {
          await saving;
          await refresh.current?.idle();
          if (closing.signal.aborted) return false;
          const page = shownHandoff.current;
          if (page.kind === "failed") return false;
          if (page.kind === "showing" && owner.current.currentDocument)
            return true;
          const wait = (replacement.current ??=
            Promise.withResolvers<boolean>());
          if (page.kind === "waiting-for-range" || page.kind === "showing")
            loadRequiredPage();
          return wait.promise;
        };
        return { required: editedPage() };
      }
      return (async () => {
        await saving;
        const shown = shownPreview();
        if (!shown || !usePipeline.getState().active) {
          await refresh.current?.idle();
          return;
        }
        void readSavedSounds(shown.preview);
        await Promise.race([
          refresh.current?.idle(),
          openPagePlaysEdit(shown.gen, shown.preview, closing.signal),
        ]);
      })();
    });
    if (scriptRevision === "saving") transport.waitForEdit();
    return () => {
      closing.abort();
      transport.waitToStart(null);
    };
  }, [projectId, scriptRevision]);
  // HyperFrames reads variables once as a document starts, so new overrides need a new document.
  // It loads over the last picture, as an edit's reload does.
  useEffect(
    () =>
      useVariables.subscribe(() => {
        const requested = documentVariables.current.get(latest.current);
        if (
          requested === undefined ||
          requested === previewVariablesQuery(shownComposition.current)
        )
          return;
        checking.current?.abort();
        reload(shownRevision.current);
      }),
    [],
  );
  // The server may have retired the playing document during a long disconnect.
  useEffect(
    () =>
      subscribeProjectEvents(projectId, "reconnected", ({ data }) => {
        if (Number(data) < PREVIEW_GRACE_MS) return;
        checking.current?.abort();
        reload(shownRevision.current);
      }),
    [projectId],
  );
  // The browser's Back button can bring this page back from memory with its preview shut down.
  useEffect(() => {
    const show = ({ persisted }: PageTransitionEvent) => {
      if (!persisted) return;
      transport.dispatch({ type: "stop" });
      checking.current?.abort();
      reload(shownRevision.current);
    };
    window.addEventListener("pageshow", show);
    return () => window.removeEventListener("pageshow", show);
  }, []);
  // A clip's versions load with a new document, over the last picture, when its list opens or
  // it is selected; switching between them afterwards needs no load.
  useEffect(() => {
    const check = () => {
      const requested = documentAuditions.current.get(latest.current);
      const wanted = auditionClip();
      // Takes no longer needed stay until the next reload that happens anyway.
      if (requested === undefined || requested === wanted || wanted === null)
        return;
      checking.current?.abort();
      reload(shownRevision.current);
    };
    const stopVersions = useVersions.subscribe(check);
    const stopTimeline = useTimeline.subscribe(check);
    return () => {
      stopVersions();
      stopTimeline();
    };
  }, []);
  useEffect(() => {
    const clipId = live ? documentAuditions.current.get(live.gen) : null;
    useVersions.setState({
      loaded: live && clipId ? { clipId, gen: live.gen } : null,
    });
    if (live && live.gen === handoff.confirmed?.gen)
      startReadyAudition(clipId ?? null);
  }, [live, handoff.confirmed]);
  // Opening a composition loads its document over the last picture, as an edit's reload does.
  const opened = useRef(composition);
  useLayoutEffect(() => {
    if (opened.current === composition) return;
    opened.current = composition;
    checking.current?.abort();
    reload(change.revision);
  }, [composition]);

  useLayoutEffect(() => {
    for (const [gen, connection] of connections.current) {
      if (
        gen === handoff.confirmed?.gen ||
        gen === candidate?.gen ||
        gen === handoff.retiring
      )
        continue;
      connection.dispose();
      connections.current.delete(gen);
    }
  }, [handoff.confirmed, candidate, handoff.retiring]);

  useLayoutEffect(() => {
    if (live) connections.current.get(live.gen)?.present();
  }, [live]);

  // A promoted candidate covers the retained picture before it owns playback, so it must
  // draw each frame the playhead is parked on, unless it predates an edit that moved the
  // playhead. The retained document keeps the transport, and with it the sound, until the
  // candidate is confirmed: it can still fail or be replaced.
  useLayoutEffect(() => {
    if (handoff.kind !== "promoting") return;
    const { gen, shown } = handoff.candidate;
    const { player } = connections.current.get(gen) ?? {};
    if (!player) return;
    const show = () =>
      player.seek(frameTime(frameFor(gen), useTransport.getState().fps));
    if (
      useTransport.getState().state.kind !== "playing" &&
      frameFor(gen) !== shown
    )
      show();
    return useTransport.subscribe((state, previous) => {
      if (state.state.kind === "playing" || pins.current.has(gen)) return;
      if (state.frame !== previous.frame || previous.state.kind === "playing")
        show();
    });
  }, [handoff]);

  useEffect(() => {
    if (!candidate) return;
    const timer = window.setTimeout(
      () => {
        const startup = starting.current;
        const waitingForPlay = startup?.gen === candidate.gen;
        if (waitingForPlay) startup.attempt.abort();
        failHandoff(
          candidate.gen,
          new Error(
            waitingForPlay
              ? "The replacement preview did not confirm playback in time."
              : "The preview did not finish loading or drawing in time.",
          ),
          !waitingForPlay,
        );
      },
      Math.max(0, candidate.deadline - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [candidate?.gen, candidate?.deadline]);

  useEffect(() => {
    const gen = handoff.retiring;
    if (gen === undefined) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => transition({ type: "retired", gen }));
    });
    return () => cancelAnimationFrame(frame);
  }, [handoff.retiring]);

  useLayoutEffect(() => {
    if (handoff.kind !== "retrying") return;
    const { gen, attempt, delay } = handoff.retry;
    const loading = loadingRevision.current;
    const requestedRevision =
      loading?.gen === gen
        ? loading.revision
        : handoff.confirmed?.gen === gen
          ? handoff.confirmed.revision
          : undefined;
    if (gen !== latest.current || requestedRevision !== revision) {
      transition({ type: "cancelled", gen });
      return;
    }
    const timer = window.setTimeout(() => {
      if (gen !== latest.current || requestedRevision !== shownRevision.current)
        return;
      const audio =
        audioSwap.current?.gen === gen
          ? { previous: audioSwap.current.previous }
          : nativeRampDocuments.current.has(gen)
            ? "native"
            : undefined;
      reload(requestedRevision, undefined, audio, attempt);
    }, delay);
    return () => clearTimeout(timer);
  }, [handoff, revision, composition]);

  useLayoutEffect(() => {
    if (handoff.confirmed) return transport.block(false);
    if (handoff.kind !== "showing") transport.block(handoff.kind === "failed");
  }, [handoff]);

  const failHandoff = (
    gen: number,
    reason: unknown,
    timedOut = reason instanceof Error &&
      reason.message === PREVIEW_FRAME_TIMEOUT,
  ) =>
    transition({
      type: "failed",
      gen,
      reason,
      timedOut,
      retryOnStop: useTransport.getState().state.kind === "playing",
    });

  useEffect(() => {
    if (handoff.kind !== "failed" && handoff.kind !== "waiting-for-range")
      return;
    if (handoff.kind === "failed") {
      reportEditorError("viewer", handoff.reason);
      if (needsPage) transport.attach(null);
    }
    const retryGen =
      handoff.kind === "waiting-for-range"
        ? handoff.pending.gen
        : handoff.retryOnStop;
    const requested = loadingRevision.current;
    if (!requested || requested.gen !== retryGen) {
      if (!needsPage || handoff.kind !== "failed")
        transition({ type: "reported" });
      return;
    }
    // The saved edit still needs a picture. A fresh parked preview does not need
    // to start playback or catch the running owner's clock.
    const retry = ({
      state,
      held,
      fps,
    }: ReturnType<typeof useTransport.getState>) => {
      if (
        held ||
        shownHandoff.current !== handoff ||
        requested.gen !== latest.current ||
        requested.revision !== shownRevision.current
      )
        return;
      if (state.kind !== "stopped") {
        if (handoff.kind !== "waiting-for-range" || state.kind !== "playing")
          return;
        const { first, end } = transport.playBounds();
        if (frameTime(end - first - 1, fps) <= handoff.pending.lead) return;
      }
      reload(requested.revision);
    };
    const unsubscribe = useTransport.subscribe(retry);
    retry(useTransport.getState());
    return unsubscribe;
  }, [handoff]);

  const reloading = !!candidate && candidate.gen === handoff.confirmed?.gen;
  useLayoutEffect(() => {
    if (reloading) transport.suspend();
  }, [reloading]);

  useLayoutEffect(() => {
    if (handoff.kind !== "promoting") return;
    const { candidate } = handoff;
    const preview = connections.current.get(candidate.gen);
    if (!preview) return;
    // Warmup kept the candidate almost transparent. Confirm the fully visible document, then
    // let the parent paint before retiring the last confirmed picture.
    void (async () => {
      await preview.painted();
      preview.signal.throwIfAborted();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      preview.signal.throwIfAborted();
      if (!canPromote(candidate.gen)) return;
      transition({ type: "painted", gen: candidate.gen });
    })().catch((reason: unknown) => {
      if (!preview.signal.aborted) failHandoff(candidate.gen, reason);
    });
  }, [handoff]);

  useLayoutEffect(() => {
    if (handoff.confirmed && handoff.confirmed.gen === releasesHold.current)
      pipeline.current?.release();
  }, [handoff.confirmed]);

  useLayoutEffect(() => {
    if (fallback || needsPage) {
      if (attached.current?.player.playing()) attached.current.player.pause();
      attached.current = null;
      transport.suspend();
      return;
    }
    const picture = handoff.confirmed;
    if (!picture) return;
    const preview = connections.current.get(picture.gen);
    if (!preview) return;
    if (audioSwap.current?.gen === picture.gen) audioSwap.current = null;
    if (loadingRevision.current?.gen === picture.gen)
      loadingRevision.current = null;
    useWorkspace.setState({
      composition: {
        fps: compositionFps(preview.state.fps),
        width: picture.width,
        height: picture.height,
      },
    });
    if (attached.current !== preview) {
      transport.attach(preview.player, picture.shown, picture.startedForPlay);
      attached.current = preview;
    }
    reportEditorError("viewer", null);
  }, [handoff.confirmed, fallback, needsPage]);

  useEffect(
    () => () => {
      for (const connection of connections.current.values())
        connection.dispose();
      connections.current.clear();
      transport.attach(null);
      reportEditorError("viewer", null);
      useWorkspace.setState({ composition: null });
    },
    [],
  );

  const load = async (gen: number, frame: HTMLIFrameElement) => {
    if (gen !== latest.current || !frame.isConnected) return;
    if (discardSuperseded(gen)) return;
    const useAuthoredAudio = () => {
      const shown = shownHandoff.current.confirmed;
      if (gen !== latest.current && shown?.gen !== gen) return;
      if (audioSwap.current?.gen === gen) {
        audioSwap.current = null;
        loadingRevision.current = null;
        transition({ type: "cancelled", gen });
        return;
      }
      const loading = loadingRevision.current;
      const revision =
        loading?.gen === gen || shown?.gen === gen
          ? (loading?.revision ?? shown?.revision)
          : undefined;
      if (revision === undefined) return;
      if (
        shown?.gen === gen &&
        useTransport.getState().state.kind === "playing"
      ) {
        transport.dispatch({ type: "stop" });
        showToast("Playback paused. Reloading the original audio.");
      }
      const state = shownHandoff.current;
      const attempt =
        (state.kind === "loading" || state.kind === "promoting") &&
        state.candidate.gen === gen
          ? state.candidate.attempt
          : undefined;
      reload(revision, undefined, "native", attempt);
    };
    const preview = connectPreview(frame, {
      shownSounds: (starting) => shownSounds(gen, starting),
      mixScope: {
        projectId,
        composition: documentCompositions.current.get(gen) ?? ROOT_COMPOSITION,
      },
      onUnload: () => {
        transition({
          type: "unloaded",
          gen,
          deadline: performance.now() + READY_TIMEOUT,
        });
      },
      onRampFailure: useAuthoredAudio,
    });
    const reloaded = connections.current.has(gen);
    connections.current.get(gen)?.dispose();
    connections.current.set(gen, preview);
    connected.current?.();
    try {
      const inspection = await preview.inspect();
      preview.resize();
      // A pending footage-pipeline reply can keep inspection out of transport state.
      if (inspection.audioPending) {
        void preview
          .waitForAudio()
          .then((ready) => {
            if (ready && gen === latest.current && !preview.signal.aborted)
              setAudioReady(gen);
          })
          .catch((error: unknown) => {
            if (!preview.signal.aborted)
              console.debug("Preview audio could not be prepared:", error);
          });
      }
      showCaptionLine.current?.();
      const { active, drawn, native } = usePipeline.getState();
      const holding = pipeline.current?.holding;
      if (active && !holding) preview.pipeline(true, drawn, native);
      const resume = () => {
        settled.current?.();
        settled.current = null;
      };
      if (!reloaded && (preview.hasTimingHint || owner.current.retained)) {
        // A bridge hint can start authorization, never grant it. Painting does not wait.
        const permission = preview.authorizeTiming();
        if (owner.current.retained) await permission;
        authorizing.current = permission.catch(() => {});
        void permission
          .then(() => {
            if (gen !== latest.current || preview.signal.aborted) return;
            timingEligible.current = preview.timingAllowed;
            setTimingReady(preview.timingAllowed ? gen : null);
            if (!timingEligible.current) resume();
          })
          .catch(() => {
            if (gen === latest.current) {
              timingEligible.current = false;
              setTimingReady(null);
              resume();
            }
          });
      } else {
        timingEligible.current = false;
        setTimingReady(null);
        resume();
      }
      while (!preview.state.ready || preview.state.error) {
        if (preview.state.error)
          throw new Error(
            `The preview failed to start: ${preview.state.error}`,
          );
        await new Promise((resolve) => setTimeout(resolve, 50));
        preview.signal.throwIfAborted();
        if (gen !== latest.current) return;
        await preview.inspect();
      }
      if (!preview.state.root) throw new Error(NO_COMPOSITION_ROOT);
      if (preview.state.rampPrepared) {
        const available = await preview.checkRampAudio().then(
          () => true,
          (error: unknown) => {
            if (!preview.signal.aborted)
              console.warn("Could not open prepared ramp audio:", error);
            return false;
          },
        );
        preview.signal.throwIfAborted();
        if (gen !== latest.current) return;
        if (!available) {
          useAuthoredAudio();
          return;
        }
      }
      preview.signal.throwIfAborted();
      if (gen !== latest.current) return;
      const { player } = preview;
      const matches = () => {
        const { retained, change } = owner.current;
        if (
          !retained ||
          documentCompositions.current.get(gen) !== ROOT_COMPOSITION
        )
          return true;
        const saved = preview.saved;
        return (
          !!saved &&
          saved.timeline === savedView()?.revision &&
          (change.path !== ROOT_COMPOSITION ||
            !change.version ||
            saved.source === change.version) &&
          (retained.revision !== change.revision ||
            retained.source === saved.source)
        );
      };
      if (
        unconfirmedClipPage.current === shownHandoff.current.confirmed?.gen &&
        preview.saved &&
        !matches()
      ) {
        await readPreviewRevision(
          projectId,
          preview.saved.timeline,
          preview.signal,
        );
        if (preview.signal.aborted || gen !== latest.current) return;
      }
      if (!matches())
        throw new Error("The saved picture changed while loading.");
      let shown = -1;
      /** Seeks until the frame painted is the latest one asked for. False once superseded. */
      const showLatest = async () => {
        while (shown !== frameFor(gen)) {
          shown = frameFor(gen);
          player.seek(frameTime(shown, useTransport.getState().fps));
          await preview.painted();
          preview.signal.throwIfAborted();
          if (gen !== latest.current) return false;
          if (useTransport.getState().state.kind !== "stopped") break;
        }
        return true;
      };
      const started = performance.now();
      if (!(await showLatest())) return;
      let seekSeconds = (performance.now() - started) / 1000;
      await preview.activate();
      preview.signal.throwIfAborted();
      if (gen !== latest.current) return;
      const prepare = (startedForPlay?: true) => {
        if (!matches())
          throw new Error("The saved picture changed while loading.");
        releasesHold.current = holding ? gen : null;
        const { width, height, adjustment } = preview.state;
        const revision =
          loadingRevision.current?.gen === gen
            ? loadingRevision.current.revision
            : (shownHandoff.current.confirmed?.revision ?? 0);
        loadedRevisions.current.set(gen, revision);
        transition({
          type: "prepared",
          picture: {
            gen,
            revision,
            width,
            height,
            shown,
            adjustment,
            startedForPlay,
          },
        });
      };
      const outgoing = attached.current;
      const { confirmed } = shownHandoff.current;
      // Another timeline's page is not what Play started, so it has no clock to take over from.
      if (
        outgoing &&
        outgoing !== preview &&
        !outgoing.signal.aborted &&
        confirmed &&
        documentCompositions.current.get(confirmed.gen) ===
          documentCompositions.current.get(gen)
      ) {
        // Start the candidate from a painted frame ahead of playback. The old
        // document owns the picture, clock and audio until the candidate is running.
        const currentDocument = () => {
          const state = shownHandoff.current;
          return (
            state.kind === "loading" &&
            state.candidate.gen === gen &&
            performance.now() < state.candidate.deadline &&
            gen === latest.current &&
            // A parked reload can carry newer variable overrides than the visible
            // preview. Let it paint before the queued source refresh checks timing.
            (useTransport.getState().state.kind !== "playing" ||
              loadingRevision.current?.revision === shownRevision.current) &&
            !preview.signal.aborted
          );
        };
        const warming = () =>
          currentDocument() &&
          !outgoing.signal.aborted &&
          attached.current === outgoing;
        const nextFrame = () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          );
        let missedLead = 0;
        let startupLead = PLAYBACK_START_LEAD_SECONDS;
        while (warming() && useTransport.getState().state.kind === "playing") {
          if (editPicture()) {
            await nextFrame();
            continue;
          }
          // A seek here can move sound the new document is still placing for the first time.
          // Pause, a seek or a loop makes the wait irrelevant.
          const moved = new AbortController();
          const playingPass = useTransport.getState().state;
          const stopWatching = useTransport.subscribe((next, previous) => {
            if (next.state !== playingPass || next.frame < previous.frame)
              moved.abort();
          });
          const settling = AbortSignal.any([
            moved.signal,
            outgoing.signal,
            preview.signal,
          ]);
          try {
            await preview.settleAudio(settling);
          } catch (reason) {
            if (!settling.aborted) throw reason;
          } finally {
            stopWatching();
          }
          if (!warming() || useTransport.getState().state.kind !== "playing")
            continue;
          const { fps, state, loop, span } = useTransport.getState();
          const { first, end } = transport.playBounds();
          // Even the last frame is too close to the start for a running swap.
          // Keep the revision pending without spending attempts on this range.
          if (frameTime(end - first - 1, fps) <= startupLead) {
            transition({ type: "wait-for-range", gen, lead: startupLead });
            return;
          }
          const samePass = () => {
            const now = useTransport.getState();
            const bounds = transport.playBounds();
            return (
              warming() &&
              now.state === state &&
              now.fps === fps &&
              now.loop === loop &&
              now.span === span &&
              bounds.first === first &&
              bounds.end === end &&
              !editPicture()
            );
          };
          const outgoingTime = outgoing.playingTime();
          if (outgoingTime === null) {
            await nextFrame();
            continue;
          }
          const lead = Math.max(seekSeconds + startupLead + 0.065, missedLead);
          const target = Math.min(
            Math.ceil(((outgoingTime + lead) * fps.num) / fps.den),
            end - 1,
          );
          const time = frameTime(target, fps);
          if (time <= outgoingTime + startupLead) {
            await nextFrame();
            continue;
          }
          const seekingAt = performance.now();
          shown = -1;
          const painted = await preview.seekPainted(time);
          seekSeconds = (performance.now() - seekingAt) / 1000;
          if (!samePass() || painted === null) continue;
          if (Math.abs(painted - time) > 0.0001)
            throw new Error("The preview did not draw the handoff frame.");
          shown = target;
          // The replacement starts itself when the old clock reaches the prepared frame
          // less its startup, so this page's busy main thread cannot make it late.
          const playing = outgoing.playingTime();
          if (playing === null) continue;
          const early = time - startupLead - playing;
          if (early < 0) {
            missedLead = lead - early;
            continue;
          }
          missedLead = 0;
          if (!canPromote(gen)) return;
          const attempt = new AbortController();
          const signal = AbortSignal.any([
            attempt.signal,
            outgoing.signal,
            preview.signal,
          ]);
          starting.current = { gen, attempt };
          const unsubscribe = useTransport.subscribe((next, previous) => {
            if (!samePass() || next.frame < previous.frame) attempt.abort();
          });
          let silencing = false;
          let committed = false;
          try {
            let started = await preview.startForHandoff(
              signal,
              performance.timeOrigin + performance.now() + early * 1000,
            );
            signal.throwIfAborted();
            const now = () => performance.timeOrigin + performance.now();
            const playingTime = () =>
              started.time + (now() - started.at) / 1000;
            const beforeRangeEnd = () =>
              preview.player.playing() && playingTime() < frameTime(end, fps);
            // Only keep hearing the old page while the new one fills its delays
            // if the old page is already playing the saved edit.
            const view = savedView();
            if (
              view &&
              preview.saved?.timeline === view.revision &&
              outgoing.heard === preview.saved.source
            ) {
              const delay = activeDelayMs(view.timeline, target);
              const needed = startupLead + delay / 1000;
              if (frameTime(end - first - 1, fps) <= needed && samePass()) {
                transition({ type: "wait-for-range", gen, lead: needed });
                return;
              }
              const ready = started.at + delay;
              while (now() < ready && samePass() && beforeRangeEnd()) {
                await nextFrame();
                signal.throwIfAborted();
              }
            }
            if (!samePass() || !beforeRangeEnd()) continue;
            // Read both clocks at the same instant. Without a running old clock, as while it
            // buffers, the replacement cannot be shown to have caught up.
            const missedBy = () => {
              const outgoingTime = outgoing.playingTime();
              return outgoingTime === null
                ? null
                : Math.max(
                    outgoingTime,
                    frameTime(useTransport.getState().frame, fps),
                  ) - playingTime();
            };
            const fellBehind = (late: number | null) => {
              if (late === null) return true;
              if (late <= 0) return false;
              startupLead += late + 0.016;
              if (startupLead > 0.25)
                throw new Error(
                  "The replacement preview fell behind playback.",
                );
              return true;
            };
            // Heard ahead of the old sound, the replacement would skip some of it.
            for (let tries = 0; tries < 4; tries += 1) {
              const late = missedBy();
              if (late === null || (late <= 0 && late > -HANDOFF_AHEAD_SECONDS))
                break;
              // Changing speed costs a moment of its own, so aim for the most it may be ahead.
              const by = late + HANDOFF_AHEAD_SECONDS;
              if (Math.abs(by) >= 0.5) break;
              started = await preview.nudge(by, signal);
              signal.throwIfAborted();
              if (!samePass() || !beforeRangeEnd()) break;
            }
            if (!samePass() || !beforeRangeEnd() || fellBehind(missedBy()))
              continue;
            preview.player.setVolume?.(useTransport.getState().volume);
            // Only a replacement still caught up once it is heard is shown.
            silencing = true;
            const at = now() + HANDOFF_FADE_LEAD_MS;
            const fading = AbortSignal.any([signal, AbortSignal.timeout(500)]);
            await Promise.all([
              outgoing.fadeSound(0, at, fading),
              preview.fadeSound(1, at, fading),
            ]);
            signal.throwIfAborted();
            if (!samePass() || !beforeRangeEnd() || fellBehind(missedBy()))
              continue;
            shown = Math.max(
              target,
              Math.floor((playingTime() * fps.num) / fps.den),
            );
            flushSync(() => prepare(true));
            committed = attached.current === preview;
            return;
          } catch (reason) {
            if (!signal.aborted) throw reason;
          } finally {
            unsubscribe();
            if (starting.current?.attempt === attempt) starting.current = null;
            if (!committed) {
              shown = -1;
              preview.player.pause();
              const now = performance.timeOrigin + performance.now();
              const restore = (page: typeof preview, at: number) =>
                page.fadeSound(1, at).catch((reason: unknown) => {
                  console.debug("The preview kept its sound down:", reason);
                });
              if (silencing) void restore(outgoing, now);
              // What a paused page still had to play stays unheard.
              void restore(preview, now + HANDOFF_REST_MS);
            }
          }
        }
        if (!currentDocument()) {
          if (
            gen === latest.current &&
            loadingRevision.current?.revision !== shownRevision.current
          )
            transition({ type: "cancelled", gen });
          return;
        }
      }
      // Activation waits for a paint, and a parked playhead can be moved meanwhile.
      if (
        useTransport.getState().state.kind === "stopped" &&
        !(await showLatest())
      )
        return;
      if (canPromote(gen)) prepare();
    } catch (reason) {
      if (preview.signal.aborted || gen !== latest.current) return;
      failHandoff(gen, reason);
    }
  };

  const fit = live ?? timelineSize ?? { width: 1920, height: 1080 };
  const fitScale = fullscreen
    ? Math.min(stageSize.width / fit.width, stageSize.height / fit.height)
    : Math.min(
        (stageSize.width - (reserveNote ? POPOVER_WIDTH + 48 : 24)) / fit.width,
        (stageSize.height - 12) / fit.height,
      );
  const zoomed = typeof zoom === "number" && !reserveNote;
  const scale = zoomed ? zoom / 100 : fitScale;
  const width = Math.max(0, Math.floor(fit.width * scale));
  const height = Math.max(0, Math.floor(fit.height * scale));
  useLayoutEffect(() => {
    for (const connection of connections.current.values()) connection.resize();
  }, [width, height, fit.width, fit.height]);
  const top = fullscreen ? 0 : 12;
  const box = {
    width,
    height,
    left:
      reserveNote && !fullscreen
        ? 12
        : place(0, stageSize.width, width, focus.x),
    top: place(top, stageSize.height, height, focus.y),
  };
  const shownView = {
    box,
    top,
    stageSize,
    fit,
    fitScale,
    scale,
    zoomed,
    onZoom,
    // NoteLayer, which takes typed keys while a draft is open, is not mounted in fullscreen.
    noteTyping: !!draftId && !fullscreen,
  };
  const view = useRef(shownView);
  view.current = shownView;

  // Ctrl+wheel and pinch zoom about the pointer, one step per frame.
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    let wheel: { factor: number; x: number; y: number } | null = null;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = Math.max(-WHEEL_STEP, Math.min(WHEEL_STEP, event.deltaY));
      const pending = wheel;
      wheel = {
        factor: Math.exp(-delta / 100) * (pending?.factor ?? 1),
        x: event.clientX,
        y: event.clientY,
      };
      if (pending) return;
      requestAnimationFrame(() => {
        if (!wheel) return;
        const { factor, x, y } = wheel;
        wheel = null;
        const { box, top, stageSize, fit, fitScale, scale, onZoom } =
          view.current;
        const next = Math.min(MAX_ZOOM / 100, scale * factor);
        if (next <= fitScale) return onZoom("fit");
        if (
          !(box.width > 0) ||
          !(box.height > 0) ||
          !(fit.width > 0) ||
          !(fit.height > 0) ||
          !(next > 0)
        )
          return;
        const origin = element.getBoundingClientRect();
        const px = x - origin.left;
        const py = y - origin.top;
        setFocus({
          x:
            (px - box.left) / box.width +
            (stageSize.width / 2 - px) / (fit.width * next),
          y:
            (py - box.top) / box.height +
            ((top + stageSize.height) / 2 - py) / (fit.height * next),
        });
        onZoom(next * 100);
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  // Over a zoomed picture Space is the hand: playback toggles on release, unless it panned.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== "Space") return;
      if (spaceHeld.current) return event.preventDefault();
      if (
        !view.current.zoomed ||
        !hovered.current ||
        view.current.noteTyping ||
        useSource.getState().shown ||
        actionFor(event) !== "controlPlayToggle"
      )
        return;
      event.preventDefault();
      spaceHeld.current = true;
      panned.current = false;
      setHand("grab");
    };
    const release = () => {
      spaceHeld.current = false;
      if (!pan.current) setHand(null);
    };
    const leave = () => {
      pan.current = null;
      release();
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== "Space" || !spaceHeld.current) return;
      release();
      if (!panned.current) transport.dispatch({ type: "toggle" });
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", leave);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", leave);
    };
  }, []);
  const endPan = (event: React.PointerEvent) => {
    if (pan.current?.id !== event.pointerId) return;
    pan.current = null;
    setHand(spaceHeld.current ? "grab" : null);
  };
  const railWidth = Math.min(
    Math.max(0, Math.floor(stageSize.width) - 24),
    Math.max(480, box.width),
  );
  const railLeft = Math.max(
    12,
    Math.min(
      box.left - Math.floor((railWidth - box.width) / 2),
      Math.floor(stageSize.width) - 12 - railWidth,
    ),
  );
  const armed = mode === "draw" || mode === "comment";
  // The next candidate mounts once a dropped one has left: never more than two documents.
  // Moving an iframe reloads its document, so the slots keep mount order through retirement.
  const slots = [
    ...new Set([handoff.confirmed?.gen, handoff.retiring ?? candidate?.gen]),
  ]
    .filter((gen): gen is number => gen != null)
    .sort((a, b) => a - b);

  const handlePictureDoubleClick = (
    event: React.MouseEvent<HTMLDivElement>,
  ) => {
    if (
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      mode === "draw" ||
      mode === "comment" ||
      mode === "region"
    )
      return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        'button, input, textarea, a, [role="slider"], [data-corner], .edit-note-pin, .edit-note-popover, .fs-controls',
      )
    )
      return;
    onToggleFullscreen();
  };

  return (
    <div
      ref={stage}
      inert={sourceShown}
      className={
        fullscreen ? "edit-stage" : "edit-stage edit-stage-with-programme"
      }
      data-handoff={handoff.kind}
      // A captured pan takes its cursor from the stage, not the overlay under the pointer.
      style={hand ? { cursor: hand } : undefined}
      onPointerEnter={() => (hovered.current = true)}
      onPointerLeave={() => (hovered.current = false)}
      onPointerDownCapture={(event) => {
        if (
          !zoomed ||
          !(width > 0) ||
          !(height > 0) ||
          !(event.button === 1 || (event.button === 0 && spaceHeld.current))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        pan.current = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          focus: {
            x: (stageSize.width / 2 - box.left) / width,
            y: ((top + stageSize.height) / 2 - box.top) / height,
          },
        };
        panned.current = true;
        setHand("grabbing");
      }}
      onPointerMove={(event) => {
        const start = pan.current;
        if (start?.id !== event.pointerId || !(width > 0) || !(height > 0))
          return;
        setFocus({
          x: start.focus.x - (event.clientX - start.x) / width,
          y: start.focus.y - (event.clientY - start.y) / height,
        });
      }}
      onPointerUp={endPan}
      onPointerCancel={endPan}
      onLostPointerCapture={endPan}
      // A press on the stage around the picture selects nothing.
      onPointerDown={(event) => {
        if (
          mode === "select" &&
          !fullscreen &&
          event.button === 0 &&
          event.target === event.currentTarget
        )
          useTimeline.setState({ selection: emptySelection });
      }}
      onDoubleClick={(event) => {
        if (fullscreen && event.target === event.currentTarget)
          handlePictureDoubleClick(event);
      }}
      data-preview-timing-ready={timingReady === live?.gen || undefined}
      data-pipeline={
        pipelineEnabled ? (pipelineActive ? "on" : "off") : undefined
      }
    >
      <div
        className="edit-picture"
        data-armed={(armed && !fullscreen) || undefined}
        data-empty={!live || undefined}
        data-fullscreen={fullscreen || undefined}
        style={box}
        onDoubleClick={handlePictureDoubleClick}
      >
        <canvas
          ref={pipelineCanvas}
          className="edit-pipeline"
          hidden={!pipelineActive && !keepCanvas && !handingBack}
        />
        <canvas ref={directCanvas} className="edit-direct" hidden />
        {slots.map((gen) => {
          const retained =
            handoff.kind === "promoting" &&
            live?.gen === candidate?.gen &&
            gen === handoff.confirmed?.gen &&
            gen !== candidate?.gen;
          const size = gen === handoff.confirmed?.gen ? handoff.confirmed : fit;
          // At a cut Chromium can crop a video to the unscaled iframe. Enlarge the
          // page in whole steps to keep clip coordinates exact, then scale down.
          const scaleX = width / size.width;
          const scaleY = height / size.height;
          // Without GPU compositing it also draws a backdrop filter from the wrong place inside
          // a scaled iframe, so zoom the page all the way instead.
          const pageZoom =
            compositing === "0"
              ? scaleX
              : Math.ceil(Math.max(1, scaleX, scaleY));
          return (
            <iframe
              key={gen}
              className="edit-frame"
              title="Composition preview"
              tabIndex={-1}
              sandbox="allow-scripts"
              allow="autoplay"
              src={`/api/projects/${encodeURIComponent(projectId)}/isolated-preview?v=${gen}&document=${documentId.current}-${gen}${compositing ? `&cutroom-gpu=${compositing}` : ""}${previewQuery(gen)}${separateFrom(gen, handoff.confirmed?.gen) ? `&${SEPARATE_PAGE_PARAM}=1` : ""}`}
              data-live={gen === live?.gen || undefined}
              data-held={Boolean(retained) || undefined}
              data-retiring={gen === handoff.retiring || undefined}
              style={{
                visibility:
                  needsPage && gen === handoff.confirmed?.gen
                    ? "hidden"
                    : undefined,
                width: size.width,
                height: size.height,
                zoom: pageZoom,
                transform: `scale(${scaleX / pageZoom}, ${scaleY / pageZoom})`,
              }}
              onLoad={(event) => {
                transition({
                  type: "loaded",
                  gen,
                  deadline: performance.now() + READY_TIMEOUT,
                });
                void load(gen, event.currentTarget);
              }}
            />
          );
        })}
        <canvas ref={pipelineAbove} className="edit-pipeline-above" hidden />
        <div
          ref={waitLabel}
          className="edit-preparing viewer-wait"
          role="status"
          hidden
        />
        <div ref={editLabels} className="edit-edge-labels" hidden>
          <div>
            <span />
          </div>
          <div>
            <span />
          </div>
        </div>
        <ViewerHud player={transport} />
      </div>
      {!fullscreen && (
        <ProgrammeRail
          top={Math.min(box.top + box.height, stageSize.height)}
          left={railLeft}
          width={railWidth}
          stageWidth={stageSize.width}
        />
      )}
      {live && width > 0 && <ViewerGuides box={box} frame={live} />}
      {live && width > 0 && !fullscreen && (
        <PictureSelect
          projectId={projectId}
          box={box}
          frame={live}
          scale={{ x: width / live.width, y: height / live.height }}
          stage={{
            width: stageSize.width,
            // The rail lies over what reaches below the picture.
            height: Math.min(box.top + box.height, stageSize.height),
          }}
          active={mode === "select"}
          onToggleFullscreen={onToggleFullscreen}
        />
      )}
      {live && width > 0 && !fullscreen && mode === "select" && (
        <FillFrame projectId={projectId} box={box} frame={live} />
      )}
      {live && width > 0 && !fullscreen && mode === "region" && (
        <RegionLayer projectId={projectId} box={box} frame={live} />
      )}
      {!fullscreen && (
        <NoteLayer
          projectId={projectId}
          stageSize={stageSize}
          onNeedsRoom={() => {
            if (draftId) setRoomFor(draftId);
          }}
          box={box}
          mode={mode}
          notes={notes}
          onOpenNote={onOpenNote}
          onSave={onSaveNote}
        />
      )}
      {live && width > 0 && !fullscreen && (
        <EmptyProject projectId={projectId} box={box} />
      )}
      {hand && (
        <div
          className="edit-hand"
          data-grabbing={hand === "grabbing" || undefined}
        />
      )}
    </div>
  );
}
