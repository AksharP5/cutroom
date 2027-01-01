import { VersionsBadge } from "./VersionsBadge";
import { SCENE_HEIGHT, SceneStrip, sceneRuns } from "./SceneStrip";
import { syncOffsets } from "../../shared/timeline/sync";
import { setRowHeight, useTrackResize } from "./heights";
import { MIN_TRACK_HEIGHT, MAX_TRACK_HEIGHT } from "../../shared/timeline/view";
import type { TimelineViewSettings } from "../../shared/timeline/view";
import { showToast, useAgentEditsVisible, useWorkspace } from "../workspace";
import { offlineMediaPath } from "../edit/offlineMedia";
import { openMenu } from "../components/ContextMenu";
import { isWebAddress } from "../../shared/media";
import { clipVideoPath, usePreparation } from "../edit/preparation";
import { previewImageSources, useVariables } from "../edit/variables";
import { isAuditioning } from "../edit/versions";
import { isAudioKind } from "../../shared/timeline/schema";
import { voiceoverTrack } from "../../shared/voiceover";
import { ClipMix, mixBody } from "./mix";
import { PictureFades } from "./PictureFades";
import { takesPictureFade } from "../../shared/timeline/transition";
import { ClipSpeed, useSpeedShown } from "./ClipSpeed";
import { hasRamp, takesSpeed } from "../../shared/timeline/speed";
import { TrackGain } from "./TrackGain";
import { getAudioFxDef } from "@hyperframes/core/audio-fx";
import { AudioMeters } from "./meters";
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  KeyboardEvent,
  MouseEvent,
  PointerEvent,
  ReactNode,
  RefObject,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  ArrowsLeftRight,
  CaretRight,
  CursorClick,
  Eye,
  EyeSlash,
  LockSimple,
  LockSimpleOpen,
} from "@phosphor-icons/react";
import type {
  AgentMark,
  Clip,
  Fps,
  Marker,
  Timeline as TimelineData,
  Track,
} from "../../shared/timeline/schema";
import {
  audioTrackRoleLabels,
  clipVisible,
  trackMix,
} from "../../shared/timeline/tracks";
import { rangeTracks } from "../../shared/timeline/apply";
import {
  FULL_HEADER_HEIGHT,
  LABEL_SPACING,
  LENGTH_MIN_WIDTH,
  NAME_MIN_WIDTH,
  PREPARING_MIN_WIDTH,
  MAX_PPF,
  clipName,
  clipFitsCanvas,
  clipWidthZoom,
  clipWidthZooms,
  agentSpans,
  clusterMarks,
  markerGroups,
  marksLabel,
  CLIP_GAP,
  CLIP_GAP_MIN_WIDTH,
  CLIP_EDGE_MIN_WIDTH,
  rowLabels,
  labelHeight,
  CLIP_LABEL_MIN_WIDTH,
  clipGap,
  clipRuns,
  pictureSound,
  clipsByTrack,
  clipsInRange,
  joinsClipBodies,
  majorTicks,
  rulerLabel,
  mountedRange,
  rowsBetween,
  SPAN,
  sliderToZoom,
  spanBox,
  tickStep,
  timelineFrames,
  trackName,
  trackRows,
  zoomToSlider,
} from "./math";
import type {
  AgentSpan,
  ClipRun,
  FrameRange,
  Row,
  RowSizes,
  TickStep,
} from "./math";
import { clipLook, createBodies } from "./bodies";
import { beatsIn } from "../../shared/timeline/beats";
import { useBeats } from "../edit/beats";
import { useCaptionLines } from "./captions";
import type { Bodies } from "./bodies";
import type { Tool } from "./gesture";
import { TransitionLength, TransitionMark } from "./TransitionMark";
import { KeyframeMarks } from "./KeyframeMarks";
import {
  KEYFRAME_ROW,
  KeyframeRowNames,
  KeyframeRows,
  animatedProperties,
  useKeyframeRows,
} from "./KeyframeRows";
import { toggleKeyframeRows } from "../edit/keyframeKeys";
import { useLaneGestures } from "./lanes";
import { mediaDrag, subscribeMediaDrag } from "./mediaDrag";
import { syncMotion } from "./motion";
import type { LaneGestureOptions } from "./lanes";
import type { ClipNames } from "./names";
import { hasEditTarget, selectedEditEdges, selectedSpan } from "./selection";
import type { Selection } from "./selection";
import { createViewport } from "./view";
import { endSeams, useSeams } from "./seams";
import { endRefusal, useRefusals } from "./refusals";
import {
  programmeViewport,
  publishProgrammeViewport,
} from "./programmeViewport";
import type { TimelineViewport } from "./view";
import { leavePlace, placeOf } from "./places";
import { formatTimecode } from "../../shared/timeline/timecode";
import { TimecodeText } from "../components/TimecodeText";
import { blurPointerButton, hint, keymap, useKeymap } from "../keymap";
import { FramePreview } from "../edit/FramePreview";
import type { FramePreviewControl } from "../edit/FramePreview";
import { stillOpen, useTimeline } from "../edit/timeline";
import { MatteBars } from "./MatteBars";
import {
  SKIM_PREVIEW_HEIGHT,
  SKIM_PREVIEW_WIDTH,
  createSkimController,
} from "./skim";
import type { RulerGeometry, SkimController } from "./skim";
import "./timeline.css";
import "./cursors.css";
import "./feedback.css";

declare module "react" {
  interface CSSProperties {
    [property: `--${string}`]: string | number;
  }
}

/** The transport as the timeline needs it. The playhead follows it without rendering React. */
export interface TimelineClock {
  frame(): number;
  /** The way playback runs: 1 forward, -1 in reverse, 0 when stopped or scrubbing. */
  direction(): 1 | 0 | -1;
  /** Frame changes and explicit seeks call the listener. Playback can start on the same frame. */
  subscribe(listener: () => void, onStart?: () => void): () => void;
}
export interface TimelinePin {
  id: string;
  /** The note's number, as Review and the picture show it. */
  number: number;
  frame: number;
  state: "queued" | "working" | "review" | "accepted";
}
export interface TimelineProps {
  timeline: TimelineData;
  /** The open mixer, which takes the meter column's place and width from the lanes. */
  mixer?: ReactNode;
  /** The bar's place for the zoom slider. */
  zoomSlot?: HTMLElement | null;
  viewSettings: TimelineViewSettings;
  /** Shown across a timeline without clips. */
  empty: ReactNode;
  onViewSettings(settings: TimelineViewSettings): void;
  /** The index of the track of each kind that media placed without a drag goes to. */
  destinations: Record<Track["kind"], number | null>;
  /** A track's code was clicked: it becomes the destination for its kind. */
  onDestination(track: Track): void;
  /** The composition's size, which names its scenes. */
  frameSize?: { width: number; height: number };
  /** Where the clips' media is read from: filmstrips and waveforms come from this project's cache. */
  source: { projectId: string; composition: string };
  clock: TimelineClock;
  /** Review notes shown on the ruler's top edge. */
  pins: readonly TimelinePin[];
  /** Clips to highlight while inspecting agent edits. */
  agentChanges?: ReadonlySet<string>;
  agentMarks?: readonly AgentMark[];
  /** Jump to a cut or select the changed clips. */
  onOpenAgentSpan?(span: AgentSpan): void;
  /** What the agent said of a span's work, for its tooltip. */
  agentSpanLabel?(span: AgentSpan): Promise<string | null>;
  selection: Selection;
  linkedSelection?: boolean;
  onSelect(selection: Selection): void;
  /** What a press on a clip does: move and resize, ripple and roll, or razor. */
  tool: Tool;
  /** Dragged edges jump to clip edges, the playhead, markers, and in and out. */
  snapping: boolean;
  /** A drag or drop ended in an edit: one undo step. */
  onEdit: LaneGestureOptions["onEdit"];
  onImport: LaneGestureOptions["onImport"];
  onGesture: LaneGestureOptions["onGesture"];
  /** A click on a marker or pin. */
  onSeek(frame: number): void;
  onOpenMarker?(marker: Marker, anchor: { x: number; y: number }): void;
  /** The pointer is down on the ruler; called for the press and every move until `onScrubEnd`. */
  onScrub(frame: number): void;
  onScrubEnd(): void;
  /**
   * A track button was pressed. The track may be an empty one the timeline does not hold yet;
   * its index and kind are what it is shown as.
   */
  onToggleTrack(
    track: Track,
    setting:
      "locked" | "autoSelect" | "syncLock" | "enabled" | "muted" | "solo",
  ): void;
  onRenameTrack(track: Track, name: string): void;
  /** A track's gain was set from its header, as linear gain. */
  onTrackGain(track: Track, volume: number): void;
  /** Open a track's effects. */
  onTrackFx(track: Track): void;
  /**
   * A right-click or the menu key on a track header, or on the empty space under the headers.
   * `anchor` is the header, which a menu opened from the keyboard hangs from.
   */
  onTrackMenu(event: MouseEvent, anchor: Element, row: Row | null): void;
  /** A right-click in the lanes, on a clip or on empty space. */
  onClipMenu(
    event: MouseEvent,
    anchor: Element,
    clip: Clip | null,
    gap: Selection | null,
  ): void;
  /** A right-click on a transition, or the clip it leads into. */
  onTransitionMenu(event: MouseEvent, anchor: Element, clip: Clip): void;
  /** A right-click on the ruler, once the playhead is there, or on one of its markers. */
  onRulerMenu(event: MouseEvent, anchor: Element, marker: Marker | null): void;
  /** A double-clicked clip, which opens the composition it hosts. */
  onOpenClip?(clip: Clip): void;
  recording?: { track: Track; start: number } | null;
  audioControls?(
    track: Track,
    id: string,
    part: "buttons" | "input",
  ): ReactNode;
  /** A pin was clicked; the playhead has already been sent to its frame. */
  onOpenPin(id: string): void;
}

/** One press of a zoom button or arrow key. */
const ZOOM_STEP = 1.5;

const pinLabels = {
  queued: "queued",
  working: "in progress",
  review: "ready to review",
  accepted: "accepted",
} as const satisfies Record<TimelinePin["state"], string>;

/** A clip's fade handles, speed points and keyframes show once it is this wide. */
const MARKS_MIN_WIDTH = 28;
/** A press on a span that travels this far scrubs instead of opening it. */
const SPAN_CLICK_SLOP = 3;
const NO_CANVAS_CLIPS: ReadonlySet<string> = new Set();

interface Mounted {
  frames: FrameRange;
  rows: FrameRange;
  step: TickStep;
  /** Marks use quarter-octave steps so they do not mount again on every wheel event. */
  marksPpf: number;
  widthPpf: number;
  fitPpf: number;
}

function readSizes(): {
  rows: RowSizes;
  /** The ruler and its seam, over the lanes in the same scroller. */
  ruler: number;
  compact: number;
  tall: { video: number; audio: number };
  /** A ruler tick's width: ticks closer than this overlap. */
  tick: number;
  marker: number;
} {
  const style = getComputedStyle(document.documentElement);
  const px = (token: string) => parseFloat(style.getPropertyValue(token));
  return {
    rows: {
      video: px("--size-track-video"),
      audio: px("--size-track-audio"),
      seam: px("--stroke-hair"),
      divider: px("--stroke-rail"),
    },
    ruler: px("--size-ruler") + px("--stroke-hair"),
    compact: px("--size-track-compact"),
    tall: {
      video: px("--size-track-video-tall"),
      audio: px("--size-track-audio-tall"),
    },
    tick: px("--size-agent-tick"),
    marker: px("--size-marker-w"),
  };
}

const fromWeb = ({ src, variableBindings }: Clip) =>
  !variableBindings?.image && src !== null && isWebAddress(src);

const ClipBody = memo(function ClipBody({
  clip,
  row,
  gap,
  narrowSound,
  selected,
  offline,
  preparing,
  pictured,
}: {
  clip: Clip;
  row: Row;
  gap: number;
  narrowSound: boolean;
  selected: boolean;
  offline: boolean;
  /** Sound linked to a picture, drawn in its picture's colours. */
  pictured: boolean;
  /** Its footage is being prepared: the slot of the timeline's variables holding how far. */
  preparing: number | undefined;
}) {
  const look = clipLook(
    clip,
    pictured,
    row.track.kind === "audio" ? row.track.role : undefined,
  );
  return (
    <div
      className={`tl-clip ${clip.kind} on-${row.track.kind}${pictured ? " pictured" : ""}${clip.title ? " titled" : ""}${gap ? "" : " notched"}${offline ? " offline" : ""}${row.track.locked ? " locked" : ""}${clip.enabled ? "" : " disabled"}${selected ? " selected" : ""}${preparing === undefined ? "" : " preparing"}`}
      data-clip={clip.id}
      data-look={look}
      data-narrow-sound={narrowSound || undefined}
      title={clip.label ?? clip.id}
      style={{
        ...spanBox(clip.start, clip.duration, gap),
        top: 0,
        ...(preparing !== undefined && {
          "--prepared": `var(--prepared-${preparing})`,
        }),
      }}
    />
  );
});

/** Drawn over the clip bodies' canvas, so the outline and its brackets stay whole on a filmstrip. */
const ClipOutline = memo(function ClipOutline({
  clip,
  row,
  gap,
  multiple,
}: {
  clip: Clip;
  row: Row;
  gap: number;
  multiple: boolean;
}) {
  return (
    <i
      className={`tl-selected on-${row.track.kind}`}
      data-media={clip.src !== null || undefined}
      data-compact={(multiple && !gap && clip.src !== null) || undefined}
      data-clip-outline={clip.id}
      style={{ ...spanBox(clip.start, clip.duration, gap), top: 0 }}
    />
  );
});

const ClipLabel = memo(function ClipLabel({
  names,
  clip,
  row,
  fps,
  timed,
  tag = false,
  hideName,
  selected,
  offline,
  synced,
  offset,
  preparing,
  opened,
}: {
  clip: Clip;
  row: Row;
  fps: Fps;
  /** Whether the clip can get wide enough to show its duration before labels are mounted again. */
  timed: boolean;
  /** A selected clip too narrow for a name: its name and duration hang from its left edge. */
  tag?: boolean;
  hideName: boolean;
  selected: boolean;
  offline: boolean;
  /** Sound right under its own picture, which already names it: shown on hover or selection. */
  synced: boolean;
  /** Frames this clip has drifted from its linked picture or sound. */
  offset: number | undefined;
  /** As on its body: where its duration goes, it says how far its footage is prepared. */
  preparing: number | undefined;
  /** Whether its keyframe rows show. */
  opened: boolean;
  names?: ClipNames;
}) {
  const end = clip.start + clip.duration;
  const disclosure = clip.keyframes && (
    <button
      type="button"
      className="tl-disclosure"
      tabIndex={-1}
      aria-label="Keyframes"
      aria-expanded={opened}
      data-tip={opened ? "Hide keyframes" : "Show keyframes"}
      data-tip-keys={keymap.cutroomKeyframes.keys.join(", ")}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={() => toggleKeyframeRows(clip.id)}
    >
      <CaretRight weight="bold" aria-hidden />
    </button>
  );
  const name = clipName(clip);
  const className = `tl-label on-${row.track.kind}${timed ? " timed" : ""}${tag ? " tag" : ""}${row.track.locked ? " locked" : ""}${clip.enabled ? "" : " disabled"}${selected ? " selected" : ""}${offline ? " offline" : ""}${synced ? " synced" : ""}`;
  const { left, width } = spanBox(clip.start, clip.duration, CLIP_GAP);
  // A tag is as wide as its words.
  const style = { left, ...(!tag && { width }), top: 0 };
  // A title has no name strip: its words are its body.
  if (clip.title) {
    const [first = name, second] = (clip.text ?? name).split("\n");
    return (
      <div
        className={`${className} titled`}
        data-clip-label={clip.id}
        data-kind={clip.kind}
        style={style}
      >
        {[first, second].map(
          (line, index) =>
            line && (
              <span
                key={index}
                className="tl-name"
                data-unscaled
                style={{ "--f": clip.start, "--e": end }}
              >
                {index === 0 && disclosure}
                {line}
              </span>
            ),
        )}
      </div>
    );
  }
  return (
    <div
      ref={names ? (node) => names.follow(node, clip) : undefined}
      className={className}
      data-media={clip.src !== null || undefined}
      data-captions={!!clip.captions || undefined}
      data-clip-label={clip.id}
      data-kind={clip.kind}
      style={style}
    >
      {!hideName && (
        <span
          className="tl-name"
          data-unscaled
          style={
            tag ? { "--f": clip.start } : { "--f": clip.start, "--e": end }
          }
        >
          {disclosure}
          {name}
        </span>
      )}
      {offset !== undefined && (
        <span
          className="tl-sync"
          data-sync={offset}
          title={`Out of sync by ${Math.abs(offset)} ${Math.abs(offset) === 1 ? "frame" : "frames"}`}
        >
          {offset > 0 ? `+${offset}` : offset}
        </span>
      )}
      {clip.textPreview && clip.textPreview !== name && (
        <span className="tl-text-line">
          <span
            className="tl-name tl-text"
            data-unscaled
            style={{ "--f": clip.start, "--e": end }}
            title={clip.textPreview}
          >
            {clip.textPreview}
          </span>
        </span>
      )}
      {clip.versions && (
        <VersionsBadge
          clip={{ ...clip, versions: clip.versions }}
          fps={fps}
          locked={row.track.locked}
        />
      )}
      {offline && (
        <span className="tl-text-line tl-offline">Media offline</span>
      )}
      {fromWeb(clip) && (
        <span className="tl-text-line tl-offline">Not downloaded</span>
      )}
      {timed &&
        (preparing === undefined ? (
          <TimecodeText
            className="tl-length"
            data-unscaled
            style={{ "--f": tag ? clip.start : end }}
            timecode={formatTimecode(clip.duration, fps)}
          />
        ) : (
          <span
            className="tl-length tl-preparing"
            data-unscaled
            style={{
              "--f": tag ? clip.start : end,
              "--made": `var(--prepared-percent-${preparing})`,
            }}
          />
        ))}
    </div>
  );
});

/** Longer than any mark's fade, which ends only a mark on a track in view. */
const MARK_MS = 1000;

/**
 * A 3 px paper line where the last keyboard edit, Undo or Redo changed each lane, faded by CSS.
 * The marks go once their fade ends, so a later project or composition never shows them.
 */
const SeamMarks = memo(function SeamMarks({
  projectId,
  composition,
  rows,
}: {
  projectId: string;
  composition: string;
  rows: readonly Row[];
}) {
  const marks = useSeams((state) => state.marks);
  const shown =
    marks?.projectId === projectId && marks.composition === composition;
  // Marks never wait for a timeline to come back, nor for a track to scroll into view.
  useEffect(() => {
    if (!marks) return;
    if (!shown) return endSeams(marks.edit);
    const timer = setTimeout(() => endSeams(marks.edit), MARK_MS);
    return () => clearTimeout(timer);
  }, [marks, shown]);
  useEffect(
    () => () => {
      const left = useSeams.getState().marks;
      if (left) endSeams(left.edit);
    },
    [],
  );
  if (!marks || !shown) return null;
  const { edit, seams } = marks;
  return seams.map(({ track, frame }) => {
    const row = rows.find((row) => row.track.index === track);
    return (
      row && (
        <i
          key={`${edit}:${track}`}
          className="tl-seam"
          data-seam={track}
          aria-hidden
          style={{
            left: spanBox(frame, 0).left,
            top: row.top,
            height: row.height,
          }}
          onAnimationEnd={() => endSeams(edit)}
        />
      )
    );
  });
});

/**
 * A 1 px danger outline with 2 px bracket ends on the clip or edge a refused key acted on.
 * On at once, held 400 ms, faded over 200 ms (600 ms / 100 ms with reduced motion). No shake.
 */
const RefusalMarks = memo(function RefusalMarks({
  projectId,
  composition,
  rows,
  zoom,
}: {
  projectId: string;
  composition: string;
  rows: readonly Row[];
  zoom: number;
}) {
  const refusal = useRefusals((state) => state.refusal);
  const shown =
    refusal?.projectId === projectId && refusal.composition === composition;
  useEffect(() => {
    if (!refusal) return;
    if (!shown) return endRefusal(refusal.id);
    const timer = setTimeout(() => endRefusal(refusal.id), MARK_MS);
    return () => clearTimeout(timer);
  }, [refusal, shown]);
  useEffect(
    () => () => {
      const left = useRefusals.getState().refusal;
      if (left) endRefusal(left.id);
    },
    [],
  );
  if (!refusal || !shown) return null;
  const { id, marks } = refusal;
  return marks.map((mark) => {
    const row = rows.find((item) => item.track.index === mark.track);
    if (!row) return null;
    if (mark.kind === "edge")
      return (
        <i
          key={`${id}:edge:${mark.id}:${mark.edge}`}
          className={`tl-edit-edge ${mark.edge} tl-refused-edge`}
          data-refused-edge={`${mark.id}:${mark.edge}`}
          aria-hidden
          style={{
            "--s": mark.frame,
            top: row.top + 1,
            height: row.height - 2,
          }}
          onAnimationEnd={() => endRefusal(id)}
        />
      );
    return (
      <i
        key={`${id}:${mark.clipId}`}
        className="tl-selected tl-refused"
        data-refused-clip={mark.clipId}
        aria-hidden
        style={{
          ...spanBox(mark.start, mark.duration, clipGap(mark.duration, zoom)),
          top: row.top,
          height: row.height - 2,
        }}
        onAnimationEnd={() => endRefusal(id)}
      />
    );
  });
});

/** A source's name stays at the visible left edge of its run. */
const RunLabel = memo(function RunLabel({
  run,
  row,
  selected,
  names,
  namedClip,
  showCount,
  offline,
  preparing,
}: {
  run: ClipRun;
  row: Row;
  selected: boolean;
  names: ClipNames;
  namedClip: Clip | undefined;
  showCount: boolean;
  offline: boolean;
  /** As on a clip's label: its footage is being prepared, and the run says how far. */
  preparing: number | undefined;
}) {
  return (
    <div
      className={`tl-label run on-${row.track.kind}${selected ? " selected" : ""}${row.track.locked ? " locked" : ""}${run.clips.some((clip) => clip.enabled) ? "" : " disabled"}${offline ? " offline" : ""}`}
      ref={(node) => names.follow(node, { run, selected: namedClip })}
      data-run={run.first.id}
      data-clip-label={selected ? run.first.id : undefined}
      data-kind={run.first.kind}
      style={{ ...spanBox(run.start, run.end - run.start), top: 0 }}
    >
      <span
        className="tl-name"
        data-unscaled
        style={{ "--f": run.start, "--e": run.end }}
      >
        <span className="tl-run-source">{clipName(run.first)}</span>{" "}
        {offline ? (
          <span className="tl-count">Offline</span>
        ) : fromWeb(run.first) ? (
          <span className="tl-count">Not downloaded</span>
        ) : showCount && run.clips.length > 1 ? (
          <span className="tl-count tl-run-count">
            <span className="tl-count-num">{run.clips.length}</span> clips
          </span>
        ) : null}
        {preparing !== undefined && (
          <span
            className="tl-count tl-preparing"
            style={{ "--made": `var(--prepared-percent-${preparing})` }}
          />
        )}
      </span>
    </div>
  );
});

const Ruler = memo(function Ruler({
  frames,
  step,
  fps,
  end,
  markers,
  pins,
  spans,
  ppf,
  tickWidth,
  markerWidth,
  range,
  labels,
  onSeek,
  onOpenPin,
  onOpenMarker,
  onOpenSpan,
  describeSpan,
}: {
  /** The element holding the timecode labels, which the view writes its scroll offset to. */
  labels: RefObject<HTMLDivElement | null>;
  frames: FrameRange;
  step: TickStep;
  fps: Fps;
  end: number;
  markers: readonly Marker[];
  pins: readonly TimelinePin[];
  spans: readonly AgentSpan[];
  /** Pixels per frame of the mounted marks, which decides how a span draws. */
  ppf: number;
  tickWidth: number;
  markerWidth: number;
  range: TimelineData["range"];
  onSeek(frame: number): void;
  onOpenPin(id: string): void;
  onOpenMarker?: TimelineProps["onOpenMarker"];
  onOpenSpan?(span: AgentSpan): void;
  describeSpan(span: AgentSpan): Promise<string>;
}) {
  const [described, setDescribed] = useState<{
    span: AgentSpan;
    title: string;
  }>();
  // Each Show fades its span once, now or when the scroll mounts it. Read here, not passed down,
  // so a Show redraws the ruler alone and not the whole timeline.
  const inspecting = useAgentEditsVisible();
  const reveal = useTimeline((state) => state.reveal);
  const [flash, setFlash] = useState<FrameRange | null>(null);
  const [revealed, setRevealed] = useState(reveal);
  if (reveal !== revealed) {
    setRevealed(reveal);
    setFlash(reveal?.quiet ? null : reveal);
  }
  // Leave a hit width between cut marks so the ruler stays usable when zoomed out.
  // Group before culling to keep the same cuts together while scrolling.
  const drawn = useMemo(
    () => (inspecting ? clusterMarks(spans, (2 * tickWidth) / ppf) : spans),
    [inspecting, spans, tickWidth, ppf],
  );
  // Outside Review, Show and the change shortcuts briefly reveal just their target.
  const highlighted = (span: AgentSpan) =>
    flash &&
    (span.clips.length
      ? flash.from === span.from && flash.to === span.to
      : flash.from === flash.to &&
        span.from <= flash.from &&
        flash.from <= span.to);
  const inView =
    !inspecting && !flash
      ? []
      : drawn.filter(
          (span) =>
            span.to >= frames.from &&
            span.from <= frames.to &&
            (inspecting || highlighted(span)),
        );
  const wide = (span: AgentSpan) =>
    span.clips.length > 0 && (span.to - span.from) * ppf >= tickWidth;
  const spanKey = (span: AgentSpan) =>
    span.clips.length ? span.clips.join(" ") : `frame:${span.from}`;
  const spanButton = (span: AgentSpan, tick: boolean) => (
    <button
      key={spanKey(span)}
      className={`tl-agent-span${tick ? " tick" : ""}${highlighted(span) ? " shown" : ""}`}
      data-agent-span={spanKey(span)}
      data-unscaled={tick || undefined}
      style={
        tick
          ? { "--f": (span.from + span.to) / 2 }
          : { "--f": span.from, "--d": span.to - span.from }
      }
      title={
        !span.clips.length
          ? marksLabel(span.marks, fps)
          : described?.span === span
            ? described.title
            : `${span.clips.length} clip${span.clips.length === 1 ? "" : "s"}`
      }
      onPointerEnter={() => {
        if (span.clips.length && described?.span !== span)
          void describeSpan(span).then((title) =>
            setDescribed({ span, title }),
          );
      }}
      // The ruler takes a press and opens a span on a still click; this is Enter and Space.
      onClick={(event) => {
        if (event.detail === 0) onOpenSpan?.(span);
      }}
      onAnimationEnd={() => setFlash(null)}
    />
  );
  const ticks = majorTicks(frames, step.major);
  const minors = step.minor ? step.major / step.minor : 0;
  const shown = (frame: number) => frame >= frames.from && frame < frames.to;
  const marked = range.in !== null || range.out !== null;
  const from = range.in ?? 0;
  function pickMarker(
    group: Marker[],
    event: MouseEvent<HTMLButtonElement>,
    edit: boolean,
  ) {
    event.preventDefault();
    event.stopPropagation();
    const button = event.currentTarget;
    const box = button.getBoundingClientRect();
    const { projectId, composition } = useTimeline.getState();
    openMenu(
      button,
      edit ? "Edit marker" : "Go to marker",
      group.map((item) => ({
        label: [item.name || "Marker", item.note].filter(Boolean).join(" · "),
        passage: { timecode: formatTimecode(item.frame, fps) },
        run() {
          const current = useTimeline.getState();
          if (
            current.projectId !== projectId ||
            current.composition !== composition
          )
            return;
          const cue = current.view?.timeline.markers.find(
            ({ id }) => id === item.id,
          );
          if (!cue) return;
          onSeek(cue.frame);
          if (edit) onOpenMarker?.(cue, { x: box.left, y: box.bottom });
        },
      })),
      event.detail === 0,
      false,
      button,
      group.length > 8
        ? { search: edit ? "Find a marker to edit" : "Find a marker" }
        : {},
    );
  }

  const flags = useMemo(
    () => markerGroups(markers, (markerWidth * 1.5) / ppf),
    [markers, markerWidth, ppf],
  );
  return (
    <>
      <div className="tl-time">
        <div className="tl-scaled">
          {marked && (
            <i
              className="tl-range"
              style={{ "--f": from, "--d": (range.out ?? end) - from }}
            />
          )}
          {inView.filter(wide).map((span) => spanButton(span, false))}
          {ticks.map((frame) => (
            <span
              key={frame}
              className="tl-tick"
              style={{ "--f": frame, "--step": step.major }}
            >
              {Array.from({ length: Math.max(0, minors - 1) }, (_, index) => (
                <i key={index} style={{ "--n": (index + 1) / minors }} />
              ))}
            </span>
          ))}
        </div>
        <div className="tl-tick-labels" ref={labels}>
          {ticks.map((frame) => (
            <span
              key={frame}
              className="tl-tick-label"
              data-unscaled
              style={{ "--f": frame }}
            >
              {rulerLabel(frame, fps, step.major)}
            </span>
          ))}
        </div>
      </div>
      {range.in !== null && (
        <i
          className="tl-bracket in"
          data-unscaled
          style={{ "--f": range.in }}
        />
      )}
      {range.out !== null && (
        <i
          className="tl-bracket out"
          data-unscaled
          style={{ "--f": range.out }}
        />
      )}
      {range.in !== null && range.out !== null && (
        <TimecodeText
          className="tl-range-length"
          data-unscaled
          style={{ "--f": range.out }}
          timecode={formatTimecode(range.out - range.in, fps)}
        />
      )}
      {flags.map((group, index) => {
        const marker = group[0]!;
        const { frame } = marker;
        if (!shown(frame)) return null;
        const next = Math.min(
          flags[index + 1]?.[0]?.frame ?? end * 2,
          range.in !== null && range.in > frame ? range.in : Infinity,
          range.out !== null && range.out > frame ? range.out : Infinity,
        );
        const stack = group.length > 1;
        return (
          <div
            key={frame}
            className="tl-marker-group"
            data-unscaled
            style={{ "--f": frame, "--next": next }}
          >
            {stack ? (
              <button
                className={`tl-marker tl-marker-stack ${marker.color}`}
                aria-haspopup="menu"
                aria-label={`${group.length} markers from ${formatTimecode(frame, fps)}`}
                title={`${group.length} markers. Click to jump, right-click to edit.`}
                onClick={(event) => pickMarker(group, event, false)}
                onContextMenu={(event) => pickMarker(group, event, true)}
              >
                <span>{group.length}</span>
              </button>
            ) : (
              <button
                className={`tl-marker ${marker.color}`}
                data-marker={marker.id}
                title={[marker.name, marker.note, "Double-click to edit"]
                  .filter(Boolean)
                  .join("\n")}
                aria-label={`Marker ${marker.name || formatTimecode(marker.frame, fps)}`}
                onClick={() => onSeek(marker.frame)}
                onDoubleClick={(event) => {
                  const box = event.currentTarget.getBoundingClientRect();
                  onOpenMarker?.(marker, { x: box.left, y: box.bottom });
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  const box = event.currentTarget.getBoundingClientRect();
                  onOpenMarker?.(marker, { x: box.left, y: box.bottom });
                }}
              >
                {marker.name && <span>{marker.name}</span>}
              </button>
            )}
          </div>
        );
      })}
      {inView
        .filter((span) => !wide(span))
        .map((span) => spanButton(span, true))}
      {pins
        .filter((pin) => shown(pin.frame))
        .map((pin) => (
          <button
            key={pin.id}
            className={`tl-pin ${pin.state}`}
            data-unscaled
            style={{ "--f": pin.frame }}
            data-tip={`Note ${pin.number}`}
            // An empty title keeps the ruler's own hint off the pin.
            title=""
            aria-label={`Review note ${pin.number} at ${formatTimecode(pin.frame, fps)}, ${pinLabels[pin.state]}`}
            onClick={() => {
              onSeek(pin.frame);
              onOpenPin(pin.id);
            }}
          />
        ))}
    </>
  );
});

const TRACK_SWITCHES = [
  "locked",
  "autoSelect",
  "syncLock",
  "enabled",
  "muted",
  "solo",
] as const satisfies readonly (keyof Track)[];
/** How long a switch that changed stays lit, so a toggle made from the keyboard or a menu shows. */
const FLASH_MS = 600;

/**
 * The switches whose setting just changed, as `index:setting`. A header shows its default-state
 * buttons only while pointed at or focused, so a toggle from the menu would otherwise go unseen.
 */
function useSwitchFlash(rows: readonly Row[], timeline: string) {
  const previous = useRef({ timeline, tracks: new Map<number, Track>() });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [flash, setFlash] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    // Another timeline's tracks are not these ones changed.
    const before =
      previous.current.timeline === timeline
        ? previous.current.tracks
        : new Map<number, Track>();
    const changed = rows.flatMap(({ track }) => {
      const was = before.get(track.index);
      return was
        ? TRACK_SWITCHES.filter(
            (setting) => was[setting] !== track[setting],
          ).map((setting) => `${track.index}:${setting}`)
        : [];
    });
    previous.current = {
      timeline,
      tracks: new Map(rows.map(({ track }) => [track.index, track])),
    };
    if (!changed.length) return;
    setFlash(new Set(changed));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFlash(new Set()), FLASH_MS);
  }, [rows, timeline]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (track: Track, setting: (typeof TRACK_SWITCHES)[number]) =>
    flash.has(`${track.index}:${setting}`) || undefined;
}

const TrackHeads = memo(function TrackHeads({
  timeline,
  rows,
  destinations,
  onDestination,
  onToggleTrack,
  onRenameTrack,
  onTrackGain,
  onTrackFx,
  onGesture,
  audioControls,
  resize,
  onHeight,
}: {
  /** Which timeline the rows are of. */
  timeline: string;
  rows: readonly Row[];
  destinations: TimelineProps["destinations"];
  onDestination: TimelineProps["onDestination"];
  onToggleTrack: TimelineProps["onToggleTrack"];
  onRenameTrack: TimelineProps["onRenameTrack"];
  onTrackGain: TimelineProps["onTrackGain"];
  onTrackFx: TimelineProps["onTrackFx"];
  onGesture: TimelineProps["onGesture"];
  audioControls: TimelineProps["audioControls"];
  resize: ReturnType<typeof useTrackResize>;
  onHeight(row: Row, height: number): void;
}) {
  const flashing = useSwitchFlash(rows, timeline);
  return rows.map((row) => {
    const { track, id, top, height } = row;
    const roleLabel =
      track.kind === "audio" && track.role
        ? audioTrackRoleLabels[track.role]
        : null;
    const name = trackName(row);
    const fallbackName =
      roleLabel ??
      `${track.kind === "video" ? "Video" : "Audio"} ${id.slice(1)}`;
    const headLabel =
      track.name &&
      roleLabel &&
      track.name.toLowerCase() !== roleLabel.toLowerCase()
        ? `${id}: ${name}, ${roleLabel}`
        : `${id}: ${name}`;
    const destination = destinations[track.kind] === track.index;
    const bypassed = track.fx.every((node) => !node.enabled);
    const compact = height < FULL_HEADER_HEIGHT;
    const compactAudio = compact && track.kind === "audio";
    const autoSelect = `Auto-select ${track.autoSelect ? "on" : "off"}`;
    const syncLock = `Sync lock ${track.syncLock ? "on" : "off"}`;
    const trackMenu = `${track.locked ? "Locked. " : ""}${autoSelect}, ${syncLock}`;
    const excluded = track.locked
      ? "Track locked"
      : !track.autoSelect && !track.syncLock
        ? "Skips marked cuts and ripples from other tracks"
        : null;
    const targetHint =
      excluded ??
      (track.autoSelect
        ? "Edits without a selection target this track"
        : "Sync lock still includes this track in ripples");
    const rippleHint =
      excluded ??
      (track.syncLock
        ? "Follows ripple edits on other tracks"
        : "Auto-select still includes this track in marked cuts");
    return (
      <div
        key={track.index}
        className={`tl-head ${track.kind}`}
        role="group"
        aria-label={headLabel}
        data-row={track.index}
        data-compact={compact ? "" : undefined}
        style={{ top, height: height + 1 }}
      >
        <div className="tl-head-title">
          <button
            className="tl-head-id"
            aria-label={`${id} destination`}
            aria-pressed={destination}
            data-tip={`${name}: ${destination ? "turn off" : "choose"} ${id} for Insert and Overwrite`}
            onClick={() => onDestination(track)}
          >
            {id}
          </button>
          <label
            className="tl-head-name-field"
            data-tip={
              compact
                ? `${name}: ${trackMenu}. Right-click for track menu`
                : undefined
            }
            data-tip-keys={compact ? "Shift+F10" : undefined}
          >
            <input
              key={`${track.index}:${track.name}`}
              className="tl-head-name"
              aria-label={`Name ${id}`}
              title={compact ? undefined : "Rename track"}
              aria-description={
                compact ? `${trackMenu}. Shift+F10 for track menu` : undefined
              }
              maxLength={200}
              defaultValue={track.name ?? ""}
              placeholder={fallbackName}
              onFocus={(event) => event.currentTarget.select()}
              onBlur={(event) => {
                const name = event.currentTarget.value.trim();
                if (name !== (track.name ?? "")) onRenameTrack(track, name);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape")
                  event.currentTarget.value = track.name ?? "";
                if (event.key === "Enter" || event.key === "Escape")
                  event.currentTarget.blur();
              }}
            />
            {compactAudio &&
              (!track.autoSelect || (track.locked && !track.syncLock)) && (
                <span className="tl-head-status" aria-hidden="true">
                  {!track.autoSelect && <s>Auto</s>}
                  {track.locked && !track.syncLock && (
                    <LockSimple size={11} weight="fill" />
                  )}
                </span>
              )}
          </label>
          {track.kind === "audio" && (
            <TrackGain
              track={track}
              id={id}
              body={mixBody(height)}
              onCommit={(volume) => onTrackGain(track, volume)}
              onGesture={onGesture}
            />
          )}
        </div>
        <div className="tl-head-buttons" onClick={blurPointerButton}>
          <button
            className={`tl-track-button optional track-lock${track.locked ? " exception" : ""}`}
            data-flash={flashing(track, "locked")}
            aria-label={`Lock ${id}`}
            aria-pressed={track.locked}
            data-tip={track.locked ? "Unlock track" : "Lock track"}
            onClick={() => onToggleTrack(track, "locked")}
          >
            {track.locked ? (
              <LockSimple size={13} weight="fill" />
            ) : (
              <LockSimpleOpen size={13} />
            )}
          </button>
          <button
            className={`tl-track-button optional auto-select${track.autoSelect ? "" : " struck"}`}
            data-flash={flashing(track, "autoSelect")}
            aria-label={`Auto-select ${id}`}
            aria-pressed={track.autoSelect}
            aria-description={targetHint}
            data-tip={`${autoSelect}. ${targetHint}`}
            onClick={() => onToggleTrack(track, "autoSelect")}
          >
            <CursorClick
              size={13}
              weight={track.autoSelect ? "fill" : "regular"}
            />
          </button>
          <button
            className={`tl-track-button optional sync-lock${track.syncLock ? "" : " exception struck"}`}
            data-flash={flashing(track, "syncLock")}
            aria-label={`Sync lock ${id}`}
            aria-pressed={track.syncLock}
            aria-description={rippleHint}
            data-tip={`${syncLock}. ${rippleHint}`}
            onClick={() => onToggleTrack(track, "syncLock")}
          >
            <ArrowsLeftRight size={13} />
          </button>
          {track.kind === "video" ? (
            <button
              className={`tl-track-button optional${track.enabled ? "" : " exception"}`}
              data-flash={flashing(track, "enabled")}
              aria-label={`Enable ${id}`}
              aria-pressed={track.enabled}
              data-tip={
                track.enabled ? "Disable video track" : "Enable video track"
              }
              onClick={() => onToggleTrack(track, "enabled")}
            >
              {track.enabled ? (
                <Eye size={13} />
              ) : (
                <EyeSlash size={13} weight="fill" />
              )}
            </button>
          ) : (
            <>
              <button
                className={`tl-track-button optional${track.muted ? " exception" : ""}`}
                data-flash={flashing(track, "muted")}
                aria-label={`Mute ${id}`}
                aria-pressed={track.muted}
                data-tip="Mute track"
                onClick={() => onToggleTrack(track, "muted")}
              >
                M
              </button>
              <button
                className={`tl-track-button optional${track.solo ? " exception" : ""}`}
                data-flash={flashing(track, "solo")}
                aria-label={`Solo ${id}`}
                aria-pressed={track.solo}
                data-tip="Solo track (also in export)"
                onClick={() => onToggleTrack(track, "solo")}
              >
                S
              </button>
              {audioControls?.(track, id, "buttons")}
              {audioControls?.(track, id, "input")}
            </>
          )}
          {track.fx.length > 0 && (
            <button
              className={`tl-track-fx${bypassed ? " bypassed" : ""}`}
              aria-label={`Effects on ${id}${bypassed ? ", all bypassed" : ""}`}
              data-tip={track.fx
                .map(
                  (node) =>
                    `${node.label ?? getAudioFxDef(node.type)?.label ?? node.type}${node.enabled ? "" : " (bypassed)"}`,
                )
                .join(", ")}
              onClick={() => onTrackFx(track)}
            >
              FX
            </button>
          )}
        </div>
        <div
          className="tl-track-resize"
          role="separator"
          aria-label={`Height ${id}`}
          aria-orientation="horizontal"
          aria-valuemin={MIN_TRACK_HEIGHT}
          aria-valuemax={MAX_TRACK_HEIGHT}
          aria-valuenow={height}
          tabIndex={0}
          title="Drag to resize track. Arrow keys adjust height."
          onPointerDown={(event) => resize.start(event, row)}
          onKeyDown={(event) => {
            const change =
              event.key === "ArrowUp" ? -4 : event.key === "ArrowDown" ? 4 : 0;
            if (!change && event.key !== "Home" && event.key !== "End") return;
            event.preventDefault();
            event.stopPropagation();
            onHeight(
              row,
              event.key === "Home"
                ? MIN_TRACK_HEIGHT
                : event.key === "End"
                  ? MAX_TRACK_HEIGHT
                  : Math.max(
                      MIN_TRACK_HEIGHT,
                      Math.min(MAX_TRACK_HEIGHT, height + change),
                    ),
            );
          }}
        />
      </div>
    );
  });
});

/**
 * The timeline read view: ruler, track headers, clips, markers, review pins and the playhead.
 * Scrolling and zooming write to the DOM directly; React renders only when the view leaves the
 * range of frames and rows it has mounted.
 */
export function Timeline({
  timeline,
  frameSize,
  zoomSlot,
  viewSettings,
  empty,
  onViewSettings,
  destinations,
  onDestination,
  source,
  clock,
  pins,
  agentChanges,
  agentMarks,
  onOpenAgentSpan,
  agentSpanLabel,
  selection,
  linkedSelection = true,
  onSelect,
  tool,
  snapping,
  onEdit,
  onImport,
  onGesture,
  onSeek,
  onScrub,
  onScrubEnd,
  onToggleTrack,
  audioControls,
  recording,
  onRenameTrack,
  onTrackGain,
  onTrackFx,
  onTrackMenu,
  onClipMenu,
  onTransitionMenu,
  onRulerMenu,
  onOpenPin,
  onOpenMarker,
  onOpenClip,
  mixer,
}: TimelineProps) {
  const [takeTrack, setTakeTrack] = useState<Track | null>(null);
  const mixerOpen = mixer !== undefined;
  const mixerWas = useRef(mixerOpen);
  // The mixer takes its width from the lanes without rescaling them: the frames stay put.
  useLayoutEffect(() => {
    if (mixerWas.current !== mixerOpen) viewport.current?.hold();
    mixerWas.current = mixerOpen;
  }, [mixerOpen]);
  useLayoutEffect(() => {
    if (!recording) {
      setTakeTrack(null);
      return;
    }
    let index: number | undefined;
    const write = () => {
      const destination = voiceoverTrack(
        timeline,
        recording.track,
        recording.start,
        Math.max(1, clock.frame() - recording.start),
      );
      if (destination.index === index) return;
      index = destination.index;
      setTakeTrack(destination);
    };
    write();
    return clock.subscribe(write);
  }, [timeline, recording, clock]);
  const ghost =
    recording &&
    takeTrack &&
    takeTrack.index !== recording.track.index &&
    !timeline.tracks.some((track) => track.index === takeTrack.index)
      ? takeTrack.index
      : undefined;
  const shownTracks = useMemo(
    () =>
      recording &&
      takeTrack &&
      !timeline.tracks.some((track) => track.index === takeTrack.index)
        ? [...timeline.tracks, takeTrack]
        : timeline.tracks,
    [timeline.tracks, takeTrack, recording],
  );
  const [sizes] = useState(readSizes);
  const [mounted, setMounted] = useState<Mounted | null>(null);
  /** The ruler's marks while a stretched zoom leaves the clips laid out for an earlier one. */
  const [rulerMarks, setRulerMarks] = useState<Pick<
    Mounted,
    "frames" | "step" | "marksPpf"
  > | null>(null);
  /** The height the lanes have below the ruler, which spare track height is shared from. */
  const [room, setRoom] = useState(0);
  const roomShown = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLDivElement>(null);
  // The slider shows in the bar. It is rendered into one host that moves there, so it keeps its
  // thumb when the bar moves into fullscreen and back.
  const zoomHost = useMemo(() => document.createElement("div"), []);
  useLayoutEffect(() => {
    zoomSlot?.append(zoomHost);
    return () => zoomHost.remove();
  }, [zoomSlot, zoomHost]);
  const zoomThumb = useRef<HTMLElement>(null);
  const playhead = useRef<HTMLElement>(null);
  const playheadHead = useRef<HTMLElement>(null);
  const takeRegion = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tickLabels = useRef<HTMLDivElement>(null);
  const bodies = useRef<Bodies | null>(null);
  const lanes = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const skimPreview = useRef<FramePreviewControl>(null);
  const skimRulerLine = useRef<HTMLElement>(null);
  const skimLaneLine = useRef<HTMLElement>(null);
  const skimController = useRef<SkimController | null>(null);
  const rulerGeom = useRef<RulerGeometry | null>(null);
  const viewport = useRef<TimelineViewport | null>(null);
  const scrubbing = useRef<{
    pointerId: number;
    moves: AbortController;
    frame: number | null;
    /** Where the pointer went down and where it is now. */
    pressedX: number;
    x: number;
    /** The next step of a drag held at an edge. */
    step: number;
    steppedAt: number | null;
    /** A press that began on an agent span opens it unless the pointer travels. */
    press: { span: AgentSpan; x: number; y: number } | null;
  } | null>(null);
  useEffect(
    () => () => {
      scrubbing.current?.moves.abort();
      cancelAnimationFrame(scrubbing.current?.step ?? 0);
    },
    [],
  );

  const { fps } = timeline;
  const beatFiles = useBeats(({ files }) => files);
  const { num, den } = fps;
  const beats = useMemo(
    () => beatsIn(beatFiles, source.composition, { num, den }),
    [beatFiles, source.composition, num, den],
  );
  const frames = timelineFrames(timeline);
  const totalFramesRef = useRef(frames);
  totalFramesRef.current = frames;
  const footage = timeline.clips.some(
    (clip) => !clip.title && !clip.adjustment,
  );
  const readRulerGeometry = useCallback((): RulerGeometry | null => {
    const scrollEl = scroller.current;
    const headEl = header.current;
    const rulerEl = ruler.current;
    const view = viewport.current;
    if (!scrollEl || !headEl || !rulerEl || !view) return null;
    const scrollRect = scrollEl.getBoundingClientRect();
    const headWidth = headEl.getBoundingClientRect().width;
    const rulerTop = rulerEl.getBoundingClientRect().top;
    const width = scrollEl.clientWidth - headWidth;
    const { ppf } = view.state();
    if (width <= 0 || ppf <= 0) return null;
    const next: RulerGeometry = {
      left: scrollRect.left + headWidth,
      top: rulerTop,
      width,
      scrollLeft: scrollEl.scrollLeft,
      ppf,
    };
    rulerGeom.current = next;
    return next;
  }, []);
  const syncSkimLines = useCallback((_frame: number, x: number) => {
    const transform = `translate3d(${x}px, 0, 0)`;
    const rulerLine = skimRulerLine.current;
    const laneLine = skimLaneLine.current;
    if (rulerLine) {
      rulerLine.style.transform = transform;
      if (!rulerLine.hasAttribute("data-visible")) {
        delete rulerLine.dataset.instant;
        rulerLine.dataset.visible = "";
      }
    }
    if (laneLine) {
      laneLine.style.transform = transform;
      if (!laneLine.hasAttribute("data-visible")) {
        delete laneLine.dataset.instant;
        laneLine.dataset.visible = "";
      }
    }
  }, []);
  const hideSkimLines = useCallback((immediately: boolean) => {
    const rulerLine = skimRulerLine.current;
    const laneLine = skimLaneLine.current;
    if (rulerLine) {
      rulerLine.toggleAttribute("data-instant", immediately);
      delete rulerLine.dataset.visible;
    }
    if (laneLine) {
      laneLine.toggleAttribute("data-instant", immediately);
      delete laneLine.dataset.visible;
    }
  }, []);
  useLayoutEffect(() => {
    const controller = createSkimController({
      onShow(pos) {
        skimPreview.current?.point(pos.frame, pos.lineX, {
          cardX: pos.cardX,
          cardBottomY: pos.cardBottomY,
          roomWidth: pos.roomWidth,
          leftRoom: pos.leftRoom,
          rightRoom: pos.rightRoom,
          clamp: pos.clamp,
        });
      },
      onHide(immediately) {
        skimPreview.current?.hide(immediately);
      },
    });
    skimController.current = controller;
    const scrollEl = scroller.current;
    const headEl = header.current;
    const rulerEl = ruler.current;
    const events = new AbortController();
    const { signal } = events;
    const dismiss = () => controller.dismiss(true);
    window.addEventListener("keydown", dismiss, { capture: true, signal });
    window.addEventListener("pointerdown", dismiss, { capture: true, signal });
    window.addEventListener("dragstart", dismiss, { capture: true, signal });
    window.addEventListener("blur", dismiss, { signal });
    const onScroll = () => {
      if (!rulerGeom.current || !scrollEl || !viewport.current) return;
      const prev = rulerGeom.current;
      const scrollLeft = scrollEl.scrollLeft;
      const ppf = viewport.current.state().ppf;
      const next: RulerGeometry = {
        ...prev,
        scrollLeft,
        ppf,
      };
      rulerGeom.current = next;
      if (scrollLeft !== prev.scrollLeft || ppf !== prev.ppf)
        controller.dismiss(true);
      controller.updateGeometry(next, totalFramesRef.current);
    };
    scrollEl?.addEventListener("scroll", onScroll, { passive: true, signal });
    const resized = new ResizeObserver(() => {
      if (!rulerGeom.current) return;
      const next = readRulerGeometry();
      if (next) controller.updateGeometry(next, totalFramesRef.current);
    });
    if (scrollEl) resized.observe(scrollEl);
    if (headEl) resized.observe(headEl);
    if (rulerEl) resized.observe(rulerEl);
    return () => {
      resized.disconnect();
      events.abort();
      controller.leave();
      skimController.current = null;
      rulerGeom.current = null;
    };
  }, [readRulerGeometry]);
  useLayoutEffect(() => {
    skimController.current?.updateTotalFrames(frames);
  }, [frames]);
  const [trackDrag, setTrackDrag] = useState(false);
  const draggingMedia =
    useSyncExternalStore(subscribeMediaDrag, mediaDrag) !== null;
  const scenes = useMemo(() => sceneRuns(timeline), [timeline]);
  const sceneHeight = scenes.length ? SCENE_HEIGHT : 0;
  // A keyframe menu can outlive the clip and frame it opened on.
  const editKeyframes = useCallback<LaneGestureOptions["onEdit"]>(
    (label, commands) =>
      stillOpen(source.composition) && onEdit(label, commands, timeline),
    [source.composition, onEdit, timeline],
  );
  const keyframed = useKeyframeRows(timeline.clips);
  const keyframedTrack = keyframed?.track;
  const keyframedHeight = keyframed
    ? animatedProperties(keyframed).length * KEYFRAME_ROW
    : 0;
  const rowSizes = useMemo(
    () => ({
      ...sizes.rows,
      ...(viewSettings.density === "compact"
        ? { video: sizes.compact, audio: sizes.compact }
        : viewSettings.density === "tall"
          ? sizes.tall
          : {}),
      heights: viewSettings.heights,
      // Clip moves reveal the bands when the pointer reaches an edge.
      dropZones: draggingMedia || trackDrag,
      // Compact and Tall are explicit choices, so only the default density fits the room.
      ...(viewSettings.density === "normal" && room > 0
        ? {
            // The last track's resize handle hangs a pixel below the room, which would scroll.
            fill: { height: room - sceneHeight - 1, compact: sizes.compact },
          }
        : {}),
      ...(keyframedTrack !== undefined && {
        under: { track: keyframedTrack, height: keyframedHeight },
      }),
    }),
    [
      sizes,
      viewSettings,
      draggingMedia,
      trackDrag,
      room,
      sceneHeight,
      keyframedTrack,
      keyframedHeight,
    ],
  );
  const layout = useMemo(
    () => trackRows(shownTracks, rowSizes),
    [shownTracks, rowSizes],
  );
  const tracks = useMemo(() => clipsByTrack(timeline.clips), [timeline.clips]);
  const spans = useMemo(
    () =>
      agentChanges?.size || agentMarks?.length
        ? agentSpans(timeline.clips, agentChanges ?? new Set(), agentMarks)
        : [],
    [timeline.clips, agentChanges, agentMarks],
  );
  // Which videos are being prepared changes rarely, so clips render again only then. How far
  // each has come changes every second and goes to the grid's variables, which clips read.
  const preparingPaths = usePreparation((state) =>
    [...state.progress.keys()].join("\n"),
  );
  const preparingSlots = useMemo(
    () =>
      new Map(
        preparingPaths
          ? preparingPaths.split("\n").map((path, slot) => [path, slot])
          : [],
      ),
    [preparingPaths],
  );
  const preparingSlot = (clip: Clip) => {
    if (!preparingSlots.size) return undefined;
    const path = clipVideoPath(source.composition, clip);
    return path === null ? undefined : preparingSlots.get(path);
  };
  useEffect(() => {
    const show = ({ progress }: { progress: ReadonlyMap<string, number> }) => {
      for (const [path, made] of progress) {
        const slot = preparingSlots.get(path);
        if (slot === undefined) continue;
        grid.current?.style.setProperty(`--prepared-${slot}`, String(made));
        grid.current?.style.setProperty(
          `--prepared-percent-${slot}`,
          String(Math.floor(made * 100)),
        );
      }
    };
    show(usePreparation.getState());
    return usePreparation.subscribe(show);
  }, [preparingSlots]);
  const runs = useMemo(
    () =>
      new Map(
        [...tracks].map(([index, track]) => [index, clipRuns(track.clips)]),
      ),
    [tracks],
  );
  const namedByRun = useMemo(
    () =>
      new Set(
        [...runs.values()].flatMap((trackRuns) =>
          trackRuns.flatMap((run) => run.clips.map(({ id }) => id)),
        ),
      ),
    [runs],
  );
  const { widthZooms, shortest } = useMemo(() => {
    const stops = new Set(clipWidthZooms(timeline.clips, CLIP_GAP_MIN_WIDTH));
    let shortest = Infinity;
    for (const clip of timeline.clips) {
      shortest = Math.min(shortest, clip.duration);
      stops.add(CLIP_EDGE_MIN_WIDTH / clip.duration);
      stops.add(CLIP_LABEL_MIN_WIDTH / clip.duration);
    }
    for (const trackRuns of runs.values())
      for (const run of trackRuns) {
        const frames = run.end - run.start;
        stops.add(CLIP_LABEL_MIN_WIDTH / frames);
        stops.add((NAME_MIN_WIDTH * run.clips.length) / frames);
      }
    return {
      widthZooms: [...stops].sort((left, right) => left - right),
      shortest,
    };
  }, [timeline.clips, runs]);
  const latestWidthZooms = useRef(widthZooms);
  latestWidthZooms.current = widthZooms;
  const hasImageBindings = useMemo(
    () =>
      timeline.clips.some(
        (clip) => clip.kind === "image" && clip.variableBindings?.image,
      ),
    [timeline.clips],
  );
  const variables = useVariables(({ projectId, state }) =>
    hasImageBindings &&
    projectId === source.projectId &&
    state?.composition === source.composition
      ? state
      : null,
  );
  const { tracks: timelineTracks, authoredAudioGroups } = timeline;
  const mix = useMemo(
    () => trackMix({ tracks: timelineTracks, authoredAudioGroups }),
    [timelineTracks, authoredAudioGroups],
  );
  const imageSources = useMemo(
    () => previewImageSources(variables),
    [variables],
  );
  // As a string, so a file change that leaves the same clips offline renders nothing.
  const offlineIds = useWorkspace(
    ({ fileChanges, fileListingCompositions }) => {
      const listingLoaded = Boolean(
        fileListingCompositions[source.composition],
      );
      return timeline.clips
        .filter((clip) => {
          const image = clip.variableBindings?.image;
          const src = (image ? imageSources.get(image) : undefined) ?? clip.src;
          return offlineMediaPath(
            fileChanges,
            source.composition,
            src,
            listingLoaded,
          );
        })
        .map((clip) => clip.id)
        .join("\n");
    },
  );
  const offline = useMemo(() => new Set(offlineIds.split("\n")), [offlineIds]);
  const speedShown = useSpeedShown((state) => state.ids);
  const offsets = useMemo(
    () =>
      syncOffsets({
        clips: timeline.clips,
        fps: timeline.fps,
        sources: timeline.sources,
      }),
    [timeline.clips, timeline.fps, timeline.sources],
  );
  const synced = useMemo(() => {
    const pictures = new Map(
      timeline.clips
        .filter((clip) => clip.link && !isAudioKind(clip.kind))
        .map((clip) => [clip.link, clip]),
    );
    const matches = new Map<string, Clip>();
    for (const clip of timeline.clips) {
      const picture =
        clip.link && isAudioKind(clip.kind) && pictures.get(clip.link);
      if (
        picture &&
        picture.start === clip.start &&
        picture.duration === clip.duration
      )
        matches.set(clip.id, picture);
    }
    return matches;
  }, [timeline.clips]);
  const pictured = useMemo(
    () => pictureSound(timeline.clips),
    [timeline.clips],
  );
  const viewState = viewport.current?.state();
  const bodyScale = mounted?.fitPpf || viewport.current?.clipsPpf() || 0;
  const settledFit = mounted?.fitPpf ? undefined : viewState?.fit;
  const eligibleCanvasClips = useMemo(() => {
    if (!bodyScale || !clipFitsCanvas(shortest, bodyScale, settledFit))
      return NO_CANVAS_CLIPS;
    const ids = new Set<string>();
    for (const row of layout.rows) {
      const track = tracks.get(row.track.index);
      if (!track || row.track.locked) continue;
      for (const run of clipRuns(track.clips, { bodyScale })) {
        if (!joinsClipBodies(run, bodyScale, row.track.kind, offline)) continue;
        for (const clip of run.clips) {
          if (
            clipFitsCanvas(clip.duration, bodyScale, settledFit) &&
            clipVisible(clip, mix) &&
            !clip.title &&
            !clip.transitionIn &&
            !clip.transitionOut &&
            !clip.background &&
            !hasRamp(clip) &&
            !speedShown.has(clip.id) &&
            !offline.has(clip.id)
          )
            ids.add(clip.id);
        }
      }
    }
    return ids.size ? ids : NO_CANVAS_CLIPS;
  }, [
    bodyScale,
    settledFit,
    shortest,
    layout.rows,
    tracks,
    offline,
    mix,
    speedShown,
  ]);
  // The anchor and its linked partners need their live boxes if caught mid-return.
  // Promoting neighbours too can give the next clip the same pixel at Fit.
  const canvasClips = useMemo(() => {
    const anchor = selection.anchor;
    if (!anchor || !eligibleCanvasClips.size) return eligibleCanvasClips;
    const link = timeline.clips.find((clip) => clip.id === anchor)?.link;
    const ids = new Set(eligibleCanvasClips);
    ids.delete(anchor);
    if (link)
      for (const clip of timeline.clips)
        if (clip.link === link && selection.ids.has(clip.id))
          ids.delete(clip.id);
    if (ids.size === eligibleCanvasClips.size) return eligibleCanvasClips;
    return ids.size ? ids : NO_CANVAS_CLIPS;
  }, [eligibleCanvasClips, selection.anchor, selection.ids, timeline.clips]);
  const fitsVertically = layout.height <= room - sceneHeight;
  const [resizeRoom, setResizeRoom] = useState<{
    above: number;
    below: number;
  } | null>(null);
  const resize = useTrackResize({
    root: grid,
    tracks: shownTracks,
    sizes: rowSizes,
    layout,
    settings: viewSettings,
    save: onViewSettings,
    // Rows can enter either edge during a resize. The mounted window already
    // reaches past the bottom of the lanes by the ruler and scene strip.
    reserve: (height) =>
      setResizeRoom(
        height !== null && !fitsVertically
          ? {
              above: MAX_TRACK_HEIGHT - height,
              below: Math.max(
                0,
                height - MIN_TRACK_HEIGHT - sizes.ruler - sceneHeight,
              ),
            }
          : null,
      ),
    resizeMix: (element, height) => gestures.resizeMix(element, height),
    draw: (next) => {
      const view = viewport.current?.state();
      if (view) bodies.current?.view(view);
      bodies.current?.scene({
        rows: next.rows,
        tracks,
        fps,
        imageSources,
        mix,
        offline,
        canvasClips,
      });
    },
  });
  const editEdges = useMemo(
    () =>
      selection.editPoint
        ? selectedEditEdges(timeline, selection.editPoint, linkedSelection)
        : [],
    [timeline, selection.editPoint, linkedSelection],
  );
  const gestures = useLaneGestures({
    timeline,
    composition: source.composition,
    rows: layout.rows,
    newRows: layout.newRows,
    tracks,
    imageSources,
    offline,
    canvasClips,
    selection,
    linkedSelection,
    tool,
    snapping,
    beats,
    lanes,
    viewport,
    bodies,
    playhead: clock.frame,
    onSelect,
    onEdit,
    onImport,
    onGesture,
    onTrackDrag: setTrackDrag,
  });
  const { moving } = gestures;
  const refreshDrag = useRef(gestures.refresh);
  refreshDrag.current = gestures.refresh;

  useLayoutEffect(() => {
    if (!canvas.current) return;
    const created = createBodies(
      canvas.current,
      source.projectId,
      source.composition,
    );
    bodies.current = created;
    created.versions(useWorkspace.getState().fileChanges);
    const unsubscribe = useWorkspace.subscribe(({ fileChanges }, previous) => {
      if (fileChanges !== previous.fileChanges) created.versions(fileChanges);
    });
    const view = viewport.current?.state();
    if (view) created.view(view);
    return () => {
      unsubscribe();
      created.destroy();
      bodies.current = null;
    };
  }, [source.projectId, source.composition]);
  useCaptionLines(
    source.projectId,
    source.composition,
    timeline.clips,
    (lines) => bodies.current?.captions(lines),
  );
  useLayoutEffect(() => {
    bodies.current?.beats(beats);
  }, [source.projectId, source.composition, beats]);
  useLayoutEffect(() => {
    bodies.current?.scene({
      rows: layout.rows,
      tracks,
      fps,
      imageSources,
      mix,
      offline,
      canvasClips,
    });
    // A newly available edge destination needs the held filmstrip redrawn.
    if (trackDrag) refreshDrag.current();
  }, [
    source.projectId,
    source.composition,
    layout,
    tracks,
    fps,
    imageSources,
    mix,
    offline,
    canvasClips,
    trackDrag,
  ]);
  useLayoutEffect(() => {
    resize.refresh();
    syncMotion(lanes.current);
    if (moving) refreshDrag.current();
  }, [mounted, canvasClips, layout.rows, timeline, speedShown, moving]);

  // The timeline shown, and where it was left when another project, a reload or a hidden window
  // takes it away. Declared before the viewport so its cleanup runs while the viewport exists.
  const shownComposition = useRef<string | null>(null);
  useLayoutEffect(() => {
    const keep = (keepalive: boolean) => {
      const view = viewport.current;
      const composition = shownComposition.current;
      if (view && composition)
        leavePlace(
          source.projectId,
          composition,
          { frame: clock.frame(), ...view.placement() },
          keepalive,
        );
    };
    // A reload or a closed window hides the page first, so this one event covers them.
    const hidden = () => {
      if (document.visibilityState === "hidden") keep(true);
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      keep(false);
    };
  }, [source.projectId, clock]);

  useLayoutEffect(() => {
    if (!scroller.current || !grid.current || !header.current) return;
    const created = createViewport(
      scroller.current,
      grid.current,
      header.current,
      clock.frame,
      (flush, zooming = false, stretching = false) => {
        const state = created.state();
        publishProgrammeViewport({
          ...state.frames,
          fitted: state.ppf === state.fit,
          zooming,
        });
        if (!stretching) bodies.current?.view(state);
        // Scrolls call this too; only a new height renders.
        const height = Math.max(
          0,
          Math.round(state.rows.to - state.rows.from) - sizes.ruler,
        );
        if (height !== roomShown.current) {
          roomShown.current = height;
          setRoom(height);
        }
        // Labels start 4px right of their ticks.
        tickLabels.current?.style.setProperty(
          "--cut",
          String(state.frames.from - 4 / state.ppf),
        );
        tickLabels.current?.style.setProperty(
          "--cut-end",
          String(state.frames.to - LABEL_SPACING / state.ppf),
        );
        const position = zoomToSlider(state.ppf, state.fit);
        zoomThumb.current?.style.setProperty("--zoom", String(position));
        slider.current?.setAttribute(
          "aria-valuenow",
          String(Math.round(position * 100)),
        );
        const step = tickStep(state.ppf, state.fps);
        const marksPpf = 2 ** (Math.ceil(Math.log2(state.ppf) * 4) / 4);
        if (stretching)
          setRulerMarks((current) => {
            const frames = mountedRange(current?.frames ?? null, state.frames);
            return current &&
              current.frames === frames &&
              current.step.major === step.major &&
              current.marksPpf === marksPpf
              ? current
              : { frames, step, marksPpf };
          });
        const update = () => {
          setRulerMarks(null);
          setMounted((current) => {
            const next = {
              frames: mountedRange(current?.frames ?? null, state.frames),
              rows: mountedRange(current?.rows ?? null, state.rows),
              step,
              marksPpf,
              widthPpf: clipWidthZoom(latestWidthZooms.current, state.ppf),
              fitPpf: created.fittedScale(),
            };
            return current &&
              current.frames === next.frames &&
              current.rows === next.rows &&
              current.step.major === next.step.major &&
              current.marksPpf === next.marksPpf &&
              current.widthPpf === next.widthPpf &&
              current.fitPpf === next.fitPpf
              ? current
              : next;
          });
        };
        // A stretched zoom leaves the clips for when it rests.
        if (!stretching) {
          if (flush) flushSync(update);
          else update();
        }
        if (rulerGeom.current) {
          const prev = rulerGeom.current;
          const scrollLeft = Math.round(state.frames.from * state.ppf);
          const moved =
            scrollLeft !== prev.scrollLeft || state.ppf !== prev.ppf;
          rulerGeom.current = {
            ...prev,
            scrollLeft,
            ppf: state.ppf,
          };
          if (moved) skimController.current?.dismiss(true);
          skimController.current?.updateGeometry(
            rulerGeom.current,
            totalFramesRef.current,
          );
        }
        refreshDrag.current(state);
      },
      () => skimController.current?.dismiss(true),
    );
    viewport.current = created;
    return () => {
      created.destroy();
      programmeViewport.setState(null, true);
      viewport.current = null;
    };
  }, [sizes, clock]);

  // Each composition opens at the zoom and scroll it was left at, also after a reload. Kept
  // before the new timeline is measured, while the viewport still holds the one being left.
  useLayoutEffect(() => {
    const view = viewport.current;
    const left = shownComposition.current;
    if (!view || left === source.composition) return;
    if (left !== null) leavePlace(source.projectId, left, view.placement());
    shownComposition.current = source.composition;
    view.measure({
      frames,
      fps: { num: fps.num, den: fps.den },
      footage,
    });
    view.place(
      placeOf(source.projectId, source.composition) ?? null,
      clock.frame(),
    );
  }, [source.projectId, source.composition]);
  useLayoutEffect(() => {
    viewport.current?.measure({
      frames,
      fps: { num: fps.num, den: fps.den },
      footage,
    });
  }, [frames, fps.num, fps.den, footage]);
  useEffect(
    () =>
      useTimeline.subscribe(({ reveal }, prior) => {
        if (reveal && reveal !== prior.reveal) viewport.current?.reveal(reveal);
      }),
    [],
  );
  // The tooltip: what the agent said, then where, then how many clips.
  const describeSpan = useCallback(
    async (span: AgentSpan) => {
      const ids = new Set(span.clips);
      const onTracks = new Set(
        timeline.clips
          .filter(({ id }) => ids.has(id))
          .map(({ track }) => track),
      );
      const label = await agentSpanLabel?.(span).catch((error: unknown) => {
        console.warn("Could not read the agent's label for a span", error);
        return null;
      });
      return [
        label,
        layout.rows
          .filter(({ track }) => onTracks.has(track.index))
          .map(trackName)
          .join(", "),
        span.clips.length
          ? `${span.clips.length} clip${span.clips.length === 1 ? "" : "s"}`
          : null,
      ]
        .filter(Boolean)
        .join(". ");
    },
    [timeline.clips, layout.rows, agentSpanLabel],
  );

  // Speed handles change when the visible clips change. Playback only has to check
  // those handles, including any that a drag has moved since the last render.
  const speedHandles = useRef<NodeListOf<HTMLElement> | undefined>(undefined);
  const markSpeedPlayhead = useCallback((frame: number) => {
    for (const point of speedHandles.current ?? [])
      point.toggleAttribute(
        "data-on",
        Number(point.dataset.speedFrame) === frame,
      );
  }, []);

  useLayoutEffect(() => {
    speedHandles.current =
      lanes.current?.querySelectorAll<HTMLElement>("[data-speed-frame]");
    markSpeedPlayhead(clock.frame());
  }, [clock, timeline, mounted, speedShown, markSpeedPlayhead]);

  useEffect(() => {
    const write = () => {
      const frame = clock.frame();
      playhead.current?.style.setProperty("--f", String(frame));
      playheadHead.current?.style.setProperty("--f", String(frame));
      markSpeedPlayhead(frame);
      // A switch of timeline seeks before the view is the new timeline's; the old one stays put.
      if (
        !scrubbing.current &&
        !isAuditioning() &&
        useTimeline.getState().composition === shownComposition.current
      )
        viewport.current?.follow(frame, clock.direction());
    };
    write();
    return clock.subscribe(write, () => viewport.current?.resumeFollow());
  }, [clock, markSpeedPlayhead]);

  useEffect(() => {
    if (!recording) return;
    const write = () => {
      if (takeRegion.current)
        takeRegion.current.style.transform = `scaleX(${Math.max(0, clock.frame() - recording.start) / Math.max(1, frames)})`;
    };
    write();
    return clock.subscribe(write);
  }, [clock, recording, frames, takeTrack]);

  function zoomTo(position: number, animate: boolean) {
    const view = viewport.current;
    if (!view) return;
    view.zoomTo(sliderToZoom(position, view.state().fit), animate);
  }
  function sliderPosition(event: PointerEvent<HTMLDivElement>) {
    const track = event.currentTarget.getBoundingClientRect();
    const thumb =
      event.currentTarget.firstElementChild?.getBoundingClientRect().width ?? 0;
    return (event.clientX - track.left - thumb / 2) / (track.width - thumb);
  }
  function stepZoom(factor: number) {
    const view = viewport.current;
    view?.zoomTo(view.state().ppf * factor);
  }
  useKeymap({
    viewZoomSubZoomIn: () => stepZoom(ZOOM_STEP),
    viewZoomSubZoomOut: () => stepZoom(1 / ZOOM_STEP),
    viewZoomSubZoomToFit: () => viewport.current?.toggleFit(),
    cutroomZoomToSelection: () => {
      const span = selectedSpan(timeline, selection);
      if (span) viewport.current?.zoomToRange(span);
      else
        showToast("Select clips to zoom to.", null, {
          tone: "info",
          transient: true,
        });
    },
  });
  function zoomKey(event: KeyboardEvent) {
    const view = viewport.current;
    if (!view) return;
    const { ppf, fit } = view.state();
    const targets: Record<string, number> = {
      ArrowRight: ppf * ZOOM_STEP,
      ArrowUp: ppf * ZOOM_STEP,
      ArrowLeft: ppf / ZOOM_STEP,
      ArrowDown: ppf / ZOOM_STEP,
      Home: fit,
      End: MAX_PPF,
    };
    const target = targets[event.key];
    if (target === undefined) return;
    // The transport binds the same keys; on the slider they zoom and nothing else.
    event.preventDefault();
    event.stopPropagation();
    view.zoomTo(target);
  }

  function scrub(seconds = 0) {
    const drag = scrubbing.current;
    const at = drag && viewport.current?.dragTo(drag.x, drag.pressedX, seconds);
    if (!at) return;
    if (at.scrolling && !drag.step) {
      drag.step = requestAnimationFrame((now) => {
        drag.step = 0;
        // A stall scrolls no further than a tenth of a second, so the playhead never leaps.
        const seconds = Math.min(0.1, (now - (drag.steppedAt ?? now)) / 1000);
        drag.steppedAt = now;
        scrollScrub(seconds);
      });
    } else if (!at.scrolling) drag.steppedAt = null;
    const frame = Math.min(frames, at.frame);
    if (drag.frame === frame) return;
    drag.frame = frame;
    onScrub(frame);
  }
  const scrollScrub = useEffectEvent(scrub);
  function pointScrub(event: globalThis.PointerEvent) {
    const drag = scrubbing.current;
    if (drag?.pointerId !== event.pointerId) return;
    const press = drag.press;
    if (
      press &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) >=
        SPAN_CLICK_SLOP
    )
      drag.press = null;
    drag.x = event.clientX;
    scrub();
  }
  const moveScrub = useEffectEvent((event: Event) => {
    if (event instanceof globalThis.PointerEvent) pointScrub(event);
  });
  function endScrub(pointerId: number) {
    const drag = scrubbing.current;
    if (drag?.pointerId !== pointerId) return;
    scrubbing.current = null;
    drag.moves.abort();
    cancelAnimationFrame(drag.step);
    onScrubEnd();
    return drag.press;
  }

  const zoom = clipWidthZoom(widthZooms, viewState?.ppf ?? 0);
  const namedByPicture = (run: ClipRun) => {
    const picture = synced.get(run.first.id);
    if (!picture || picture.src !== run.first.src) return false;
    return (
      runs
        .get(picture.track)
        ?.some(
          (other) =>
            other.first.src === picture.src &&
            other.start === run.start &&
            other.end === run.end,
        ) &&
      run.clips.every((clip) => synced.get(clip.id)?.track === picture.track)
    );
  };
  const rows = mounted
    ? rowsBetween(
        layout.rows,
        // Expanding a track can start a scroll even if every track originally fit.
        fitsVertically ? 0 : mounted.rows.from - (resizeRoom?.above ?? 0),
        mounted.rows.to + (resizeRoom?.below ?? 0),
      )
    : [];
  // In to Out on the lanes X lifts from, and fainter on those only Shift+X closes through sync
  // lock. A selection takes the keys instead, as in keys.ts.
  const { in: markIn, out: markOut } = timeline.range;
  const wash =
    markIn !== null &&
    markOut !== null &&
    !selection.protectedRange &&
    !hasEditTarget(selection)
      ? {
          lift: rangeTracks(timeline, false),
          close: rangeTracks(timeline, true),
          from: markIn,
          to: markOut,
        }
      : null;
  const keyframedRow = layout.rows.find(
    ({ track }) => track.index === keyframedTrack,
  );
  const keyframesTop = keyframedRow
    ? keyframedRow.top + keyframedRow.height + rowSizes.seam
    : 0;
  const headRows =
    ghost === undefined
      ? rows
      : rows.filter((row) => row.track.index !== ghost);
  // The destination can be several screens from the pressed clips. Query both
  // windows without walking the track or mounting everything in between them.
  const carried = useMemo(
    () => moving && clipsByTrack(moving.carried),
    [moving],
  );
  const span = mounted ? mounted.frames.to - mounted.frames.from : 0;
  const held = moving && {
    from: moving.origin - span,
    to: moving.origin + span,
  };
  const clips = mounted
    ? rows.flatMap((row) => {
        const track = tracks.get(row.track.index);
        if (!track) return [];
        const visible = clipsInRange(track, mounted.frames);
        const picked = carried?.get(row.track.index);
        if (picked && held) {
          for (const clip of clipsInRange(picked, held)) {
            if (
              clip.start >= mounted.frames.to ||
              clip.start + clip.duration <= mounted.frames.from
            )
              visible.push(clip);
          }
        }
        return visible.map((clip) => ({
          clip:
            clipVisible(clip, mix) === clip.enabled
              ? clip
              : { ...clip, enabled: false },
          row,
        }));
      })
    : [];

  const soleOnTrack = new Map<number, Clip | null>();
  for (const { clip } of clips) {
    if (!selection.ids.has(clip.id)) continue;
    soleOnTrack.set(clip.track, soleOnTrack.has(clip.track) ? null : clip);
  }
  const soleSelected = (clip: Clip) => {
    if (soleOnTrack.get(clip.track)?.id !== clip.id) return false;
    if (clip.title || clip.textPreview || clip.versions || offsets.has(clip.id))
      return false;
    const picture = synced.get(clip.id);
    return !(
      picture &&
      picture.src === clip.src &&
      selection.ids.has(picture.id)
    );
  };

  const selectedInRun = (run: ClipRun) => {
    const clip = soleOnTrack.get(run.first.track);
    if (
      clip &&
      clip.start > run.start &&
      clip.start < run.end &&
      soleSelected(clip)
    )
      return clip;
  };

  function openLaneMenu(event: MouseEvent<HTMLDivElement>, clip: Clip | null) {
    // A second button must not interrupt a drag.
    if (useWorkspace.getState().gesture) {
      event.preventDefault();
      return;
    }
    // A locked clip cannot become the selection. Its clip menu would edit the previous selection.
    const row =
      clip && layout.rows.find(({ track }) => track.index === clip.track);
    if (row?.track.locked) return onTrackMenu(event, event.currentTarget, row);
    onClipMenu(
      event,
      event.currentTarget,
      clip,
      clip ? null : gestures.gapAtPointer(event),
    );
  }

  return (
    <div className="tl" style={{ "--span": SPAN }}>
      <div className="tl-scroll" ref={scroller}>
        <div
          className="tl-grid"
          ref={grid}
          data-scenes={scenes.length || undefined}
          style={{ "--frames": frames, "--scene-height": `${sceneHeight}px` }}
        >
          <div className="tl-corner" ref={header}>
            {scenes.length > 0 && <div className="tl-scene-head">Scenes</div>}
            {createPortal(
              <div
                className="tl-zoom"
                ref={slider}
                role="slider"
                tabIndex={0}
                aria-label="Zoom"
                aria-valuemin={0}
                aria-valuemax={100}
                title={`Timeline zoom. Drag to zoom. Double-click to fit (${keymap.viewZoomSubZoomToFit.keys.join(", ")}).`}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  // A press beside the thumb travels there; a drag follows the pointer directly.
                  if (event.target === event.currentTarget)
                    zoomTo(sliderPosition(event), true);
                }}
                onPointerMove={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId))
                    zoomTo(sliderPosition(event), false);
                }}
                onDoubleClick={() => viewport.current?.fit()}
                onKeyDown={zoomKey}
              >
                <i ref={zoomThumb} className="tl-zoom-thumb" />
              </div>,
              zoomHost,
            )}
          </div>
          <div
            className="tl-ruler"
            ref={ruler}
            title="Click or drag to move the playhead. Middle-drag to pan."
            onPointerEnter={(event) => {
              if (
                event.pointerType === "touch" ||
                scrubbing.current ||
                event.buttons !== 0
              )
                return;
              if (
                !window.matchMedia("(hover: hover) and (pointer: fine)").matches
              )
                return;
              const geom = readRulerGeometry();
              if (geom)
                skimController.current?.enter(event.clientX, geom, frames);
            }}
            onPointerMove={(event) => {
              if (
                event.pointerType === "touch" ||
                scrubbing.current ||
                event.buttons !== 0
              )
                return;
              skimController.current?.move(event.clientX);
            }}
            onPointerLeave={() => {
              skimController.current?.leave();
            }}
            onPointerDown={(event) => {
              skimController.current?.dismiss(true);
              if (
                event.button !== 0 ||
                scrubbing.current ||
                !(event.target instanceof Element) ||
                event.target.closest("button:not([data-agent-span])")
              )
                return;
              const pressed =
                event.target.closest<HTMLElement>("[data-agent-span]")?.dataset
                  .agentSpan;
              const span = spans.find(
                (item) =>
                  (item.clips.length
                    ? item.clips.join(" ")
                    : `frame:${item.from}`) === pressed,
              );
              const { currentTarget: ruler, pointerId } = event;
              ruler.setPointerCapture(pointerId);
              const moves = new AbortController();
              scrubbing.current = {
                pointerId,
                moves,
                frame: null,
                pressedX: event.clientX,
                x: event.clientX,
                step: 0,
                steppedAt: null,
                press: span
                  ? { span, x: event.clientX, y: event.clientY }
                  : null,
              };
              // Chromium holds pointermove for the next frame. Sound can use the
              // pointer sample as soon as it arrives, while this drag owns it.
              ruler.addEventListener(
                "onpointerrawupdate" in ruler
                  ? "pointerrawupdate"
                  : "pointermove",
                moveScrub,
                { passive: true, signal: moves.signal },
              );
              scrub();
            }}
            onPointerUp={(event) => {
              pointScrub(event.nativeEvent);
              const press = endScrub(event.pointerId);
              if (press) onOpenAgentSpan?.(press.span);
            }}
            onPointerCancel={(event) => endScrub(event.pointerId)}
            onLostPointerCapture={(event) => endScrub(event.pointerId)}
            onContextMenu={(event) => {
              event.preventDefault();
              if (scrubbing.current) return;
              const flag =
                event.target instanceof Element
                  ? event.target.closest<HTMLElement>("[data-marker]")
                  : null;
              const marker = timeline.markers.find(
                ({ id }) => id === flag?.dataset.marker,
              );
              const at = viewport.current?.frameAtClient(event.clientX);
              if (!marker && at !== undefined && event.button >= 0) onSeek(at);
              onRulerMenu(event, flag ?? event.currentTarget, marker ?? null);
            }}
          >
            {(draggingMedia || trackDrag) && (
              <div
                className="tl-drop-above"
                aria-label="New video track"
                onDragEnter={gestures.handlers.onDragEnter}
                onDragOver={gestures.handlers.onDragOver}
                onDragLeave={gestures.handlers.onDragLeave}
                onDrop={gestures.handlers.onDrop}
              />
            )}
            {mounted && (
              <Ruler
                frames={(rulerMarks ?? mounted).frames}
                step={(rulerMarks ?? mounted).step}
                fps={fps}
                end={frames}
                markers={timeline.markers}
                pins={pins}
                spans={spans}
                ppf={(rulerMarks ?? mounted).marksPpf}
                tickWidth={sizes.tick}
                markerWidth={sizes.marker}
                range={timeline.range}
                labels={tickLabels}
                onSeek={onSeek}
                onOpenPin={onOpenPin}
                onOpenMarker={onOpenMarker}
                onOpenSpan={onOpenAgentSpan}
                describeSpan={describeSpan}
              />
            )}
            <i
              className="tl-skim-line tl-skim-ruler-line"
              ref={skimRulerLine}
              aria-hidden="true"
            />
            <i className="tl-playhead-head" ref={playheadHead} data-unscaled />
          </div>
          {scenes.length > 0 && (
            <SceneStrip
              timeline={timeline}
              frame={frameSize}
              runs={scenes}
              linked={linkedSelection}
              clock={clock}
              selected={selection.scene}
              onSelect={onSelect}
            />
          )}
          <div
            className="tl-heads"
            style={{ minHeight: layout.height }}
            onPointerMove={resize.move}
            onPointerUp={(event) => resize.finish(true, event.pointerId)}
            onPointerCancel={(event) => resize.finish(false, event.pointerId)}
            onLostPointerCapture={(event) =>
              resize.finish(false, event.pointerId)
            }
            onPointerDownCapture={(event) => {
              // A secondary press opens the track menu, never its rename field.
              if (event.button === 2) event.preventDefault();
            }}
            onContextMenu={(event) => {
              const head =
                event.target instanceof Element
                  ? event.target.closest<HTMLElement>(".tl-head[data-row]")
                  : null;
              onTrackMenu(
                event,
                head ?? event.currentTarget,
                headRows.find(
                  (row) => row.track.index === Number(head?.dataset.row),
                ) ?? null,
              );
            }}
          >
            <TrackHeads
              timeline={`${source.projectId}/${source.composition}`}
              rows={headRows}
              destinations={destinations}
              onDestination={onDestination}
              onToggleTrack={onToggleTrack}
              onRenameTrack={onRenameTrack}
              onTrackGain={onTrackGain}
              onTrackFx={onTrackFx}
              onGesture={onGesture}
              audioControls={audioControls}
              resize={resize}
              onHeight={(row, height) =>
                onViewSettings({
                  ...viewSettings,
                  heights: setRowHeight(layout, rowSizes, row, height),
                })
              }
            />
            {rows
              .filter((row) => row.track.index === ghost)
              .map((row) => (
                <div
                  key={row.track.index}
                  className="tl-head audio vo-ghost-head"
                  data-row={row.track.index}
                  style={{ top: row.top, height: row.height + 1 }}
                  aria-label={`New audio lane ${row.id}`}
                >
                  <div className="tl-head-title">
                    <span className="tl-head-id">{row.id}</span>
                    <span>Voiceover</span>
                  </div>
                </div>
              ))}
            {keyframed && (
              <KeyframeRowNames clip={keyframed} top={keyframesTop} />
            )}
            <i className="tl-divider" style={{ top: layout.dividerTop }} />
          </div>
          <div
            className="tl-lanes"
            ref={lanes}
            style={{ minHeight: layout.height }}
            data-tool={tool}
            {...gestures.handlers}
            onDoubleClick={(event) => {
              if (event.button !== 0) return;
              // A press captures the pointer on the lanes; pick what is still at the pointer.
              const hit = gestures.hitAt(
                {
                  clientX: event.clientX,
                  clientY: event.clientY,
                  target: document.elementFromPoint(
                    event.clientX,
                    event.clientY,
                  ),
                },
                false,
              );
              if (hit && !hit.mix && !hit.speed) onOpenClip?.(hit.clip);
            }}
            onContextMenuCapture={(event) => {
              if (
                event.button < 0 ||
                !(event.target instanceof Element) ||
                !event.target.closest("[data-transition]")
              )
                return;
              const clip = gestures.menuHitAt(event)?.clip;
              if (!clip) return;
              event.stopPropagation();
              openLaneMenu(event, clip);
            }}
            onContextMenu={(event) => {
              if (event.button < 0) return;
              openLaneMenu(event, gestures.menuHitAt(event)?.clip ?? null);
            }}
          >
            {rows.map((row) => (
              <i
                key={row.track.index}
                className={`tl-lane ${row.track.kind}`}
                data-row={row.track.index}
                style={{ top: row.top, height: row.height + 1 }}
              />
            ))}
            <i className="tl-divider" style={{ top: layout.dividerTop }} />
            <div className="tl-time">
              <div className="tl-scaled">
                {rows.map((row) => (
                  <div
                    className="tl-row tl-clip-row"
                    onPointerOver={(event) => {
                      if (event.target instanceof HTMLElement)
                        event.target.setAttribute("data-cursor-target", "");
                    }}
                    onPointerOut={(event) => {
                      if (event.target instanceof HTMLElement)
                        event.target.removeAttribute("data-cursor-target");
                    }}
                    key={row.track.index}
                    data-row={row.track.index}
                    style={{ top: row.top, height: row.height }}
                  >
                    {clips
                      .filter(
                        ({ clip, row: placed }) =>
                          placed === row && !canvasClips.has(clip.id),
                      )
                      .map(({ clip }) => (
                        <ClipBody
                          key={clip.id}
                          clip={clip}
                          row={row}
                          gap={clipGap(clip.duration, zoom)}
                          narrowSound={
                            row.track.kind === "audio" &&
                            zoom < CLIP_EDGE_MIN_WIDTH / clip.duration &&
                            !namedByRun.has(clip.id)
                          }
                          selected={selection.ids.has(clip.id)}
                          offline={offline.has(clip.id)}
                          preparing={preparingSlot(clip)}
                          pictured={pictured.has(clip.id)}
                        />
                      ))}
                  </div>
                ))}
                <canvas className="tl-bodies" ref={canvas}>
                  {/* The canvas fallback keeps each mounted clip's description in the accessibility tree. */}
                  {canvasClips.size > 0 &&
                    clips
                      .filter(({ clip }) => canvasClips.has(clip.id))
                      .map(({ clip }) => (
                        <span
                          key={clip.id}
                          title={clip.label ?? clip.id}
                          data-clip-description={clip.id}
                        />
                      ))}
                </canvas>
                <i
                  className="tl-hover"
                  ref={gestures.marks.hoverBox}
                  aria-hidden
                />
                {recording &&
                  layout.rows
                    .filter((row) => row.track.index === takeTrack?.index)
                    .map((row) => (
                      <div
                        key={row.track.index}
                        className="tl-row"
                        data-row={row.track.index}
                        style={{ top: row.top, height: row.height }}
                      >
                        <i
                          className="vo-take-region"
                          ref={takeRegion}
                          aria-label="Recording voiceover take"
                          style={{
                            "--s": recording.start,
                            "--d": Math.max(1, frames),
                          }}
                        />
                      </div>
                    ))}
                {rows.map((row) => {
                  const rowClips = clips.filter((item) => item.row === row);
                  return (
                    <div
                      className="tl-row"
                      key={row.track.index}
                      data-row={row.track.index}
                      data-labels={rowLabels(row)}
                      style={{ top: row.top, height: row.height }}
                    >
                      {wash?.close.has(row.track.index) && (
                        <i
                          className={`tl-range-wash${wash.lift.has(row.track.index) ? "" : " follow"}`}
                          style={{
                            "--s": wash.from,
                            "--d": wash.to - wash.from,
                          }}
                        />
                      )}
                      {rowClips
                        .filter(
                          ({ clip }) =>
                            clip.hasAudio &&
                            mounted &&
                            clip.duration * mounted.marksPpf >=
                              CLIP_GAP_MIN_WIDTH,
                        )
                        .map(({ clip, row }) => (
                          <ClipMix
                            key={clip.id}
                            clip={clip}
                            row={row}
                            fps={timeline.fps}
                            selected={selection.ids.has(clip.id)}
                            handles={
                              clip.duration * mounted!.marksPpf >=
                              MARKS_MIN_WIDTH
                            }
                          />
                        ))}
                      {rowClips
                        .filter(
                          ({ clip }) =>
                            !isAudioKind(clip.kind) &&
                            takesSpeed(clip) &&
                            (hasRamp(clip) || speedShown.has(clip.id)),
                        )
                        .map(({ clip, row }) => (
                          <ClipSpeed
                            key={`speed:${clip.id}`}
                            clip={clip}
                            row={row}
                            fps={timeline.fps}
                            points={
                              !!mounted &&
                              clip.duration * mounted.marksPpf >=
                                MARKS_MIN_WIDTH
                            }
                          />
                        ))}
                      {rowClips
                        .filter(
                          ({ clip }) =>
                            (clip.pictureFadeIn ||
                              clip.pictureFadeOut ||
                              selection.ids.has(clip.id)) &&
                            takesPictureFade(clip) &&
                            mounted &&
                            clip.duration * mounted.marksPpf >=
                              CLIP_GAP_MIN_WIDTH,
                        )
                        .map(({ clip }) => (
                          <PictureFades
                            key={`picture-fades:${clip.id}`}
                            timeline={timeline}
                            clip={clip}
                            selection={selection.ids}
                            handles={
                              tool === "pointer" &&
                              !row.track.locked &&
                              selection.ids.has(clip.id) &&
                              clip.duration * mounted!.marksPpf >=
                                MARKS_MIN_WIDTH
                            }
                            frameAt={(x) =>
                              viewport.current?.frameAtClient(x) ?? 0
                            }
                            onGesture={onGesture}
                            onEdit={onEdit}
                          />
                        ))}
                      {rowClips.map(
                        ({ clip }) =>
                          clip.transitionIn && (
                            <TransitionMark
                              key={`transition:${clip.id}`}
                              timeline={timeline}
                              clip={clip}
                              transition={clip.transitionIn}
                              linked={linkedSelection}
                              track={row.track.kind}
                              selected={selection.transition === clip.id}
                              frameAt={(x) =>
                                viewport.current?.frameAtClient(x) ?? 0
                              }
                              onSelect={() =>
                                onSelect({
                                  ids: new Set(),
                                  anchor: null,
                                  transition: clip.id,
                                })
                              }
                              onMenu={(event) =>
                                onTransitionMenu(
                                  event,
                                  event.currentTarget,
                                  clip,
                                )
                              }
                              onGesture={onGesture}
                              onEdit={(commands, basis) =>
                                onEdit("Transition length", commands, basis)
                              }
                            />
                          ),
                      )}
                      {selection.gap?.track === row.track.index && (
                        <i
                          className="tl-gap"
                          data-gap={`${selection.gap.from}-${selection.gap.to}`}
                          style={{
                            "--s": selection.gap.from,
                            "--d": selection.gap.to - selection.gap.from,
                          }}
                        />
                      )}
                      {editEdges
                        .filter((edge) => edge.track === row.track.index)
                        .map((edge) => (
                          <i
                            key={`${edge.id}:${edge.edge}`}
                            className={`tl-edit-edge ${edge.edge}`}
                            data-edit-edge={`${edge.id}:${edge.edge}`}
                            data-frame={edge.frame}
                            style={{ "--s": edge.frame }}
                          />
                        ))}
                      {rowClips.some(({ clip }) => clip.background) && (
                        <MatteBars
                          clips={rowClips
                            .filter(({ clip }) => clip.background)
                            .map(({ clip }) => clip)}
                          timeline={timeline}
                          composition={source.composition}
                        />
                      )}
                      {/* Brackets sit above the transitions they may cross. */}
                      {soleOnTrack.has(row.track.index) && (
                        <div className="tl-outlines">
                          {rowClips.map(
                            ({ clip, row }) =>
                              selection.ids.has(clip.id) && (
                                <ClipOutline
                                  key={clip.id}
                                  clip={clip}
                                  row={row}
                                  gap={clipGap(clip.duration, zoom)}
                                  multiple={
                                    soleOnTrack.get(clip.track) === null
                                  }
                                />
                              ),
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                <SeamMarks
                  projectId={source.projectId}
                  composition={source.composition}
                  rows={rows}
                />
                <RefusalMarks
                  projectId={source.projectId}
                  composition={source.composition}
                  rows={rows}
                  zoom={zoom}
                />
              </div>
              <div className="tl-names">
                {rows.map((row) => (
                  <div
                    className="tl-row"
                    key={row.track.index}
                    data-row={row.track.index}
                    data-labels={rowLabels(row)}
                    style={{
                      top: row.top,
                      height: row.height,
                      "--label-height": labelHeight(row),
                    }}
                  >
                    {mounted &&
                      runs
                        .get(row.track.index)
                        ?.filter(
                          (run) =>
                            ((run.start < mounted.frames.to &&
                              run.end > mounted.frames.from) ||
                              (held &&
                                run.start < held.to &&
                                run.end > held.from &&
                                selection.ids.has(run.first.id))) &&
                            zoom >=
                              CLIP_LABEL_MIN_WIDTH / (run.end - run.start) &&
                            !namedByPicture(run) &&
                            !soleSelected(run.first),
                        )
                        .map((run) => (
                          <RunLabel
                            key={run.first.id}
                            run={run}
                            names={gestures.names}
                            namedClip={selectedInRun(run)}
                            selected={run.clips.every((clip) =>
                              selection.ids.has(clip.id),
                            )}
                            row={row}
                            showCount={
                              zoom <
                              (NAME_MIN_WIDTH * run.clips.length) /
                                (run.end - run.start)
                            }
                            offline={offline.has(run.first.id)}
                            preparing={preparingSlot(run.first)}
                          />
                        ))}
                    {mounted &&
                      clips
                        .filter((item) => item.row === row)
                        .map(({ clip, row }) => {
                          const selected = selection.ids.has(clip.id);
                          const picture = synced.get(clip.id);
                          const inRun = namedByRun.has(clip.id);
                          const sole = soleSelected(clip);
                          const wide =
                            zoom >= CLIP_LABEL_MIN_WIDTH / clip.duration;
                          const named = (sole || (!inRun && !picture)) && wide;
                          const tag = sole && !wide;
                          const offset = offsets.get(clip.id);
                          const offlineClip = offline.has(clip.id);
                          // The name strip does not control title text, sync, or version badges.
                          const metadata =
                            clip.duration * mounted.marksPpf >=
                              MARKS_MIN_WIDTH &&
                            (clip.title ||
                              clip.textPreview ||
                              clip.versions ||
                              offset !== undefined ||
                              (offlineClip && !inRun));
                          return (
                            (named || tag || metadata) && (
                              <ClipLabel
                                key={clip.id}
                                clip={clip}
                                row={row}
                                fps={fps}
                                timed={
                                  tag ||
                                  clip.duration * mounted.marksPpf >=
                                    (preparingSlot(clip) === undefined
                                      ? LENGTH_MIN_WIDTH
                                      : PREPARING_MIN_WIDTH)
                                }
                                tag={tag}
                                names={tag ? gestures.names : undefined}
                                hideName={!named && !tag}
                                selected={selected}
                                offline={offlineClip}
                                synced={!!picture}
                                offset={offset}
                                preparing={preparingSlot(clip)}
                                opened={clip.id === keyframed?.id}
                              />
                            )
                          );
                        })}
                    {mounted &&
                      clips
                        .filter(
                          (item) =>
                            item.row === row &&
                            item.clip.keyframes !== null &&
                            item.clip.id !== keyframed?.id &&
                            item.clip.duration * mounted.marksPpf >=
                              MARKS_MIN_WIDTH,
                        )
                        .map(({ clip }) => (
                          <KeyframeMarks
                            key={`keyframes:${clip.id}`}
                            timeline={timeline}
                            clip={clip}
                            selected={selection.ids.has(clip.id)}
                            frameAt={(x) =>
                              viewport.current?.frameAtClient(x) ?? 0
                            }
                            onSeek={onSeek}
                            onEdit={editKeyframes}
                            onGesture={onGesture}
                          />
                        ))}
                    {clips
                      .filter((item) => item.row === row)
                      .map(
                        ({ clip }) =>
                          clip.transitionIn && (
                            <TransitionLength
                              key={`transition:${clip.id}`}
                              clip={clip}
                              transition={clip.transitionIn}
                              track={row.track.kind}
                              fps={fps}
                              selected={selection.transition === clip.id}
                            />
                          ),
                      )}
                  </div>
                ))}
                {keyframed && mounted && (
                  <KeyframeRows
                    key={keyframed.id}
                    projectId={source.projectId}
                    clip={keyframed}
                    top={keyframesTop}
                    fps={fps}
                    locked={!!keyframedRow?.track.locked}
                    frames={mounted.frames}
                    keys={
                      selection.keyframes?.clip === keyframed.id
                        ? selection.keyframes.keys
                        : undefined
                    }
                    snapping={snapping}
                    playhead={clock.frame}
                    onSeek={onSeek}
                    onEdit={editKeyframes}
                    onGesture={onGesture}
                  />
                )}
                <div
                  className="tl-label tag hover"
                  ref={gestures.marks.hoverTag}
                  hidden
                >
                  <span className="tl-name" />
                  <span className="tl-length" />
                </div>
              </div>
            </div>
            {timeline.clips.length === 0 && (
              <p className="tl-empty">
                <span>{empty}</span>
              </p>
            )}
            {[timeline.range.in, timeline.range.out].map(
              (frame, index) =>
                frame !== null && (
                  <i
                    key={index}
                    className="tl-range-line"
                    data-unscaled
                    style={{ "--f": frame }}
                  />
                ),
            )}
            <i
              className="tl-skim-line tl-skim-lane-line"
              ref={skimLaneLine}
              aria-hidden="true"
            />
            <i className="tl-playhead" ref={playhead} data-unscaled />
            <div className="tl-pieces" ref={gestures.marks.pieces} />
            <div className="tl-ghost" ref={gestures.marks.ghost} hidden />
            <i className="tl-blade" ref={gestures.marks.bladeLine} hidden />
            <i className="tl-snap" ref={gestures.marks.snapLine} hidden />
            <div className="tl-marquee" ref={gestures.marks.marquee} hidden />
            <div className="tl-readout" ref={gestures.marks.readout} hidden />
          </div>
        </div>
      </div>
      {mixer ?? <AudioMeters />}
      <FramePreview
        key={JSON.stringify([source.projectId, source.composition])}
        control={skimPreview}
        projectId={source.projectId}
        composition={source.composition}
        timeline={timeline}
        width={SKIM_PREVIEW_WIDTH}
        height={SKIM_PREVIEW_HEIGHT}
        dwellMs={0}
        portal
        showPointer={false}
        dismissOnKey={false}
        positionClassName="tl-skim-preview"
        onRender={syncSkimLines}
        onHide={hideSkimLines}
      />
    </div>
  );
}
