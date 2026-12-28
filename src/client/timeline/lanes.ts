import { trackMix } from "../../shared/timeline/tracks";
import {
  drawnPoints,
  envelopeAt,
  volumeLane,
  envelopeHeight,
  drawClipMix,
  gainFromDrag,
  mixBody,
  nameStrip,
} from "./mix";
import type { GainDrag } from "./mix";
import type { BeatsOf } from "../../shared/timeline/beats";
import { audioGainToText, gainTimesLane } from "@hyperframes/core/audio-gain";
import { sampleAutomationLane } from "@hyperframes/core/audio-automation";
import {
  clipFades,
  volumePointGain,
  volumePoints,
} from "../../shared/timeline/mix";
import { isAudioKind } from "../../shared/timeline/schema";
import {
  speedAtFrame,
  speedCurve,
  speedLevel,
  speedPoints,
  takesSpeed,
} from "../../shared/timeline/speed";
import { speedLineTitle, speedPath } from "./ClipSpeed";
import { transport } from "../edit/transport";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent, PointerEvent, RefObject } from "react";
import type {
  Clip,
  CommandInput,
  Fps,
  Timeline,
} from "../../shared/timeline/schema";
import {
  formatTimecode,
  nominal,
  quietTimecode,
} from "../../shared/timeline/timecode";
import { anchorsChanged, editAnchors } from "../edit/anchors";
import { clearEditFrame, previewEditFrame } from "../edit/editFrame";
import type { Bodies, CanvasClipBox } from "./bodies";
import {
  SNAP_PX,
  beginDrag,
  bladePreview,
  cursorForIntent,
  dragPreview,
  dropPreview,
  placedMedia,
  snapDrop,
  idle,
  intentAt,
  pressesClip,
  previewCommands,
  snapTargets,
  step,
} from "./gesture";
import type {
  Drag,
  Gesture,
  Hit,
  Intent,
  Outcome,
  Preview,
  SnapTarget,
  Tool,
} from "./gesture";
import {
  LENGTH_MIN_WIDTH,
  RUN_MAX_WIDTH,
  clipBox,
  CLIP_GAP,
  clipGap,
  clipName,
  clipsByTrack,
  clipsInRange,
  cssMilliseconds,
  pictureSound,
  rowsBetween,
  spanBox,
} from "./math";
import type { Row, RowLayout, TrackClips } from "./math";
import { addFromLibrary } from "../edit/library";
import { clipEnd, toFrames } from "../../shared/timeline/apply";
import { mediaKind, mediaName } from "../../shared/media";
import { useWorkspace } from "../workspace";
import { MEDIA_DRAG_TYPE, hasFiles, mediaDrag } from "./mediaDrag";
import type { MediaFormat } from "./mediaDrag";
import { clipOffset, clipOffsets, slideClips, takeSlide } from "./motion";
import type { Offset } from "./motion";
import {
  clickSelection,
  emptySelection,
  gapSelection,
  marqueeSelection,
  pruneSelection,
} from "./selection";
import type { Selection } from "./selection";
import type { TimelineViewport } from "./view";
import { createClipNames } from "./names";

/** Where files from outside were dropped, before their lengths are known. */
export interface ImportDrop {
  track: Row["track"];
  /** Tracks to add first, for a drop past the edge ones. */
  create: Row["track"][];
  at: number;
  mode: "insert" | "overwrite";
}

/** The ghost's width for files whose length is read only after they are imported. */
const IMPORT_GHOST_PX = 160;

export interface LaneGestureOptions {
  timeline: Timeline;
  /** The open composition, which writes dropped media from its own folder. */
  composition: string;
  rows: readonly Row[];
  newRows: RowLayout["newRows"];
  /** The timeline's clips by track, as the canvas draws them outside a drag. */
  tracks: ReadonlyMap<number, TrackClips>;
  imageSources: ReadonlyMap<string, string>;
  /** Clips whose file is gone. */
  offline: ReadonlySet<string>;
  canvasClips: ReadonlySet<string>;
  selection: Selection;
  linkedSelection: boolean;
  tool: Tool;
  snapping: boolean;
  beats: BeatsOf | null;
  lanes: RefObject<HTMLDivElement | null>;
  viewport: RefObject<TimelineViewport | null>;
  bodies: RefObject<Bodies | null>;
  playhead(): number;
  onSelect(selection: Selection): void;
  /** Makes one undo step; false when the editor refused it and nothing changed. */
  onEdit(
    label: string,
    commands: CommandInput[],
    basis?: Timeline,
    match?: MediaFormat,
  ): boolean;
  /** A press began or ended. While one is under way, Esc cancels it and does nothing else. */
  onGesture(active: boolean): void;
  onTrackDrag(active: boolean): void;
  /** Files from outside landed here: import them, then place them. */
  onImport(files: FileList, drop: ImportDrop): void;
}

/** Pixels between a held edge and its readout; within `READOUT_FLIP` of the right side it flips left. */
const READOUT_GAP = 8;
const READOUT_FLIP = 160;

// A shared name sticks to the visible start of its run. A horizontal transform
// would move it twice once the browser pins it to the edge.
function placeRun(element: HTMLElement, at: Offset | undefined) {
  element.style.marginLeft = at ? `${at.x}px` : "";
  element.style.transform = at?.y ? `translateY(${at.y}px)` : "";
}

const CLIP_TARGETS =
  "[data-clip], [data-clip-label], [data-clip-outline], [data-clip-mix], [data-clip-speed]";
const CLIP_ATTRIBUTES = [
  "data-clip",
  "data-clip-label",
  "data-clip-outline",
  "data-clip-mix",
  "data-clip-speed",
];

const clipsByIdCache = new WeakMap<
  readonly Clip[],
  ReadonlyMap<string, Clip>
>();
const rowsByTrackCache = new WeakMap<
  readonly Row[],
  ReadonlyMap<number, Row>
>();

function clipsById(clips: readonly Clip[]): ReadonlyMap<string, Clip> {
  let map = clipsByIdCache.get(clips);
  if (!map) {
    const next = new Map<string, Clip>();
    for (const clip of clips) {
      if (!next.has(clip.id)) next.set(clip.id, clip);
    }
    clipsByIdCache.set(clips, next);
    map = next;
  }
  return map;
}

function findClipById(clips: readonly Clip[], id: string): Clip | undefined {
  const cached = clipsByIdCache.get(clips);
  if (cached) return cached.get(id);
  return clips.find((clip) => clip.id === id);
}

function rowsByTrack(rows: readonly Row[]): ReadonlyMap<number, Row> {
  let map = rowsByTrackCache.get(rows);
  if (!map) {
    const next = new Map<number, Row>();
    for (const row of rows) {
      if (!next.has(row.track.index)) next.set(row.track.index, row);
    }
    rowsByTrackCache.set(rows, next);
    map = next;
  }
  return map;
}

function clipElementId(element: HTMLElement): string {
  const { clip, clipLabel, clipOutline, clipMix, clipSpeed } = element.dataset;
  return clip ?? clipLabel ?? clipOutline ?? clipMix ?? clipSpeed ?? "";
}

/**
 * First cut on `track` (an edge where one clip ends and another starts at the exact same frame)
 * within 8px of `frame`, preserving track clip order.
 */
function findTransitionCut(
  track: TrackClips | undefined,
  frame: number,
  ppf: number,
): number | undefined {
  if (!track || !track.clips.length) return undefined;
  const { clips, ends } = track;
  const radius = 8 / ppf + 1e-6;
  const minEdge = frame - radius;
  const maxEdge = frame + radius;

  let low = 0;
  let high = clips.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ends[mid]! >= minEdge) high = mid;
    else low = mid + 1;
  }
  const first = low;

  low = first;
  high = clips.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (clips[mid]!.start > maxEdge) high = mid;
    else low = mid + 1;
  }
  const last = low;

  for (let index = first; index < last; index++) {
    const clip = clips[index]!;
    const edge = clip.start + clip.duration;
    if (Math.abs(edge - frame) * ppf > 8) continue;
    if (clips[index + 1]?.start === edge) return edge;
    let searchLow = 0;
    let searchHigh = clips.length;
    while (searchLow < searchHigh) {
      const mid = (searchLow + searchHigh) >> 1;
      if (clips[mid]!.start >= edge) searchHigh = mid;
      else searchLow = mid + 1;
    }
    if (searchLow < clips.length && clips[searchLow]!.start === edge)
      return edge;
  }
  return undefined;
}

interface ClipDomIndex {
  root: HTMLElement;
  byId: Map<string, HTMLElement[]>;
  outlines: Map<HTMLElement, string[]>;
  observer: MutationObserver | null;
  dirty: boolean;
  checkedBase: readonly Clip[] | null;
  orphans: string[];
}

type Placement = Offset & { scale: number; height: number; duration: number };

// Move a selection's outlines together when they share a translation.
// A trim or a split destination can still position each one separately.
function placeOutlineLayers(
  layers: ClipDomIndex["outlines"],
  next: ReadonlyMap<string, Placement> | null,
) {
  const grouped = new Set<HTMLElement>();
  for (const [layer, ids] of layers) {
    const at = ids.length > 1 && next?.get(ids[0]!);
    if (
      next &&
      at &&
      ids.every((id) => {
        const shift = next.get(id);
        return (
          shift?.scale === 1 &&
          shift.x === at.x &&
          shift.y === at.y &&
          shift.height === at.height
        );
      })
    ) {
      grouped.add(layer);
      layer.style.transform = `translate(${at.x}px, ${at.y}px)`;
      layer.style.height = `${at.height}px`;
      layer.toggleAttribute("data-held", true);
    } else if (layer.hasAttribute("data-held")) {
      layer.style.transform = "";
      layer.style.height = "";
      layer.removeAttribute("data-held");
    }
  }
  return grouped;
}

interface SlidingCandidate {
  clip: Clip;
  row: Row;
}

const span = (className: string, text: string) => {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = text;
  return element;
};

/**
 * How far an edge or clip has travelled: frames under a second (`-39f`), timecode with its
 * leading zeros quiet above that.
 */
function deltaReadout(delta: number, fps: Fps) {
  const sign = delta < 0 ? "-" : delta > 0 ? "+" : "";
  const frames = Math.abs(delta);
  const element = span("tl-readout-delta", sign);
  if (frames < nominal(fps)) {
    element.append(`${frames}`, span("tl-readout-quiet", "f"));
    return element;
  }
  const { lead, value } = quietTimecode(formatTimecode(frames, fps));
  element.append(span("tl-readout-quiet", lead), value);
  return element;
}

/** Shift on a gain or speed line is fine adjustment, not a range selection. */
const fine = (intent: Intent | null) =>
  intent?.kind === "gain" ||
  intent?.kind === "speed" ||
  intent?.kind === "speedLine";

/** Whether a press with these modifiers starts `intent` rather than editing the selection. */
function canStart(
  tool: Tool,
  hit: Hit | null,
  intent: Intent | null,
  modifiers: { shiftKey: boolean; toggle: boolean },
): intent is Intent {
  return (
    intent !== null &&
    !(
      hit &&
      tool !== "blade" &&
      (modifiers.toggle || (modifiers.shiftKey && !fine(intent)))
    )
  );
}

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/**
 * Every pointer gesture on the lanes: moving, trimming, rolling and razoring clips, the marquee,
 * and media dropped from the Media panel. While a drag goes on, the clips ride transforms to
 * where the engine would put them and the canvas draws that timeline; nothing reaches React or
 * the server until the release, which sends the edit as one undo step.
 */
export function useLaneGestures(options: LaneGestureOptions) {
  const latest = useRef(options);
  latest.current = options;
  const gesture = useRef<Gesture>(idle);
  const drag = useRef<Drag | null>(null);
  const [moving, setMoving] = useState<Drag | null>(null);
  const preview = useRef<Preview | null>(null);
  /** Where the pointer last was on screen, so a scroll or zoom under it redraws the drag. */
  const pointer = useRef({ x: 0, y: 0, bypass: false });
  /** A held gain line: how far down the lanes its body starts, and the drag that moves it. */
  const gain = useRef<(GainDrag & { top: number }) | null>(null);
  /** A held volume point's clip body: how far down the lanes it starts, and its height. */
  const pointBody = useRef<{ top: number; body: number } | null>(null);
  /** A held speed point or line: how far up it has gone, in percent of its body, and the body. */
  const speedHeld = useRef<{
    travel: number;
    body: number;
    fine: boolean;
    top: number;
    /** Where the playhead was at the press, which a cancelled drag goes back to. */
    playhead: number;
  } | null>(null);
  /** An Alt press on a gain line or point, which a click turns into a point edit. */
  const pointClick = useRef<{ hit: Hit; x: number } | null>(null);
  /** What the last drawn preview was made from; the same input draws nothing again. */
  const drawn = useRef("");
  const marqueeStart = useRef({
    selection: emptySelection,
    additive: false,
    frame: 0,
  });
  /** The gap a press on an empty lane would select if it stays a click. */
  const pressedGap = useRef<Selection | null>(null);
  /** Keep the selection for dragging. Only a click can narrow or clear it. */
  const kept = useRef<string | null>(null);
  /** Transforms as last written, so an unchanged clip is not restyled. */
  const written = useRef(new WeakMap<Element, string>());
  /** Mounted clip DOM nodes indexed by clip id for the active drag, invalidated by DOM mutations. */
  const clipDom = useRef<ClipDomIndex | null>(null);
  /** Clip ids currently hidden by an active preview. */
  const hiddenIds = useRef<Set<string>>(new Set());
  /** Clip ids whose elements picked up a stale transform after an in-place attribute change. */
  const staleStyled = useRef<Set<string>>(new Set());
  /** How far each clip is held from its layout. */
  const placed = useRef<ReadonlyMap<string, Offset>>(new Map());
  /** Clips whose gain line and fades the last preview redrew, so a drag back to its start redraws them too. */
  const remixed = useRef<ReadonlySet<string>>(new Set());
  /** Speed lines a preview has redrawn, to draw back when it ends. */
  const resped = useRef(new Set<string>());
  const hoveredMix = useRef<HTMLElement | null>(null);
  /** A mixer bus strip a clip move would route to on release. */
  const busDrop = useRef<HTMLElement | null>(null);
  /** Whether a bus strip was on screen when this drag began; null before its first move. */
  const busTargets = useRef<boolean | null>(null);
  const hovered = useRef<string | null>(null);
  /** True after a press takes the clip hover highlight away, until the pointer moves or leaves. */
  const hoverSuppressed = useRef(false);
  /** Last pointer client position and modifiers inside the lanes; cleared on pointerleave. */
  const lastPointer = useRef<{
    clientX: number;
    clientY: number;
    shiftKey: boolean;
    toggle: boolean;
  } | null>(null);
  const hoverTransform = useRef("");
  const hoverBox = useRef<HTMLElement>(null);
  /** The hovered clip's label, which shows a name that rests hidden (timeline.css). */
  const hoverLabel = useRef<HTMLElement | null>(null);
  /** The name of a hovered clip that is too narrow for a label of its own. */
  const hoverTag = useRef<HTMLDivElement>(null);
  const [names] = useState(createClipNames);
  /** Snap targets for the blade's hover, made again when the timeline or playhead changes. */
  const hoverTargets = useRef<{
    timeline: Timeline;
    playhead: number;
    beats: BeatsOf | null;
    frames: SnapTarget[];
  } | null>(null);
  const snapLine = useRef<HTMLElement>(null);
  const bladeLine = useRef<HTMLElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLDivElement>(null);
  /** The readout's size, kept by a resize observer so placing it never reads layout. */
  const readoutSize = useRef({ width: 0, height: 0 });
  /** Where the readout was last put, to put it again when its size changes. */
  const readoutPlace = useRef<(() => void) | null>(null);
  /** What the readout says, so an unchanged preview writes nothing. */
  const readoutText = useRef("");
  /** Milliseconds the snap line takes to settle, from `--duration-tick`, read once on mount. */
  const snapSettle = useRef(0);
  /** The frame a pointer move asked for, so a burst of moves draws once. */
  const pending = useRef(0);
  const marquee = useRef<HTMLDivElement>(null);
  const pieces = useRef<HTMLDivElement>(null);
  const destinationRow = useRef<Row | null>(null);
  /** The mix the drawn drag was given, kept while its tracks are, so the canvas redraws only clips. */
  const shownMix = useRef<{
    tracks: Timeline["tracks"];
    groups: Timeline["authoredAudioGroups"];
    mix: ReturnType<typeof trackMix>;
  } | null>(null);

  const view = () => latest.current.viewport.current?.state();
  const frameAt = (clientX: number) =>
    latest.current.viewport.current?.frameAtClient(clientX) ?? 0;
  /** Unrounded frame under `clientX` (unclamped so snap release stays exact past frame 0). */
  const exactFrameAt = (clientX: number) => {
    const ppf = view()?.ppf;
    return ppf ? local(clientX, 0).x / ppf : frameAt(clientX);
  };
  const scrolled = () => {
    const state = view();
    return {
      x: state ? state.frames.from * state.ppf : 0,
      y: state?.rows.from ?? 0,
    };
  };
  const local = (clientX: number, clientY: number) => {
    const at = latest.current.viewport.current?.bounds().lanes;
    if (at) {
      const scroll = scrolled();
      return {
        x: clientX - at.left + scroll.x,
        y: clientY - at.top + scroll.y,
      };
    }
    const box = latest.current.lanes.current?.getBoundingClientRect();
    return { x: clientX - (box?.left ?? 0), y: clientY - (box?.top ?? 0) };
  };
  const rowAt = (clientY: number) => {
    const { y } = local(0, clientY);
    return rowsBetween(latest.current.rows, y, y + 1)[0];
  };
  const rowOf = (track: number | undefined) => {
    if (track === undefined) return undefined;
    return (
      rowsByTrack(latest.current.rows).get(track) ??
      (destinationRow.current && destinationRow.current.track.index === track
        ? destinationRow.current
        : undefined)
    );
  };

  /** Both kinds of drag use the same edge bands; incompatible edges reach track-kind refusal. */
  function destination(kind: Clip["kind"], clientY: number) {
    const { rows, newRows, timeline } = latest.current;
    const first = rows[0]!;
    const last = rows.at(-1)!;
    const { y } = local(0, clientY);
    const above = y < first.top;
    const below = y >= last.top + last.height;
    const creating =
      (above && !isAudioKind(kind)) || (below && isAudioKind(kind));
    const row = creating
      ? newRows[above ? "video" : "audio"]
      : (rowAt(clientY) ??
        (above ? first : (rows.findLast((row) => row.top <= y) ?? last)));
    return {
      row,
      create: creating
        ? [...rows.map((row) => row.track), row.track].filter(
            (track) =>
              !timeline.tracks.some((item) => item.index === track.index),
          )
        : [],
    };
  }

  function dragInput(active: Drag) {
    const { x, y, bypass } = pointer.current;
    const { intent } = active;
    const grabbed =
      intent.kind === "move"
        ? clipsById(active.timeline.clips).get(intent.clipId)
        : undefined;
    const target = grabbed ? destination(grabbed.kind, y) : null;
    destinationRow.current = target?.create.length ? target.row : null;
    if (destinationRow.current) latest.current.onTrackDrag(true);
    return {
      frame: exactFrameAt(x),
      track: target?.row.track.index ?? rowAt(y)?.track.index ?? null,
      create: target?.create,
      reach: reach(bypass),
      snapped: preview.current?.snap?.frame ?? null,
      gain: (intent.kind === "gain" && gain.current) || undefined,
      speed: speedHeld.current ?? undefined,
      level:
        intent.kind === "point" && pointBody.current
          ? {
              at:
                ((local(x, y).y - pointBody.current.top) /
                  pointBody.current.body) *
                100,
              body: pointBody.current.body,
            }
          : undefined,
    };
  }
  /** Frames within which edges snap: none with snapping off or the bypass key held. */
  const reach = (bypass: boolean) => {
    const ppf = view()?.ppf;
    return latest.current.snapping && !bypass && ppf ? SNAP_PX / ppf : 0;
  };

  /** Puts a mark at a frame, on a row when it belongs to one, or hides it. */
  function mark(element: HTMLElement | null, frame: number | null, row?: Row) {
    if (!element) return;
    element.hidden = frame === null;
    if (frame === null) return;
    const x = Math.round(frame * (view()?.ppf ?? 0));
    element.style.transform = `translate(${x}px, ${row?.top ?? 0}px)`;
    if (row) {
      element.dataset.track = row.track.kind;
      element.style.height = `${row.height - 2}px`;
    }
  }

  function isMarkNode(node: Node) {
    return (
      node === readout.current ||
      node === pieces.current ||
      node === ghost.current ||
      node === hoverTag.current
    );
  }

  function hasClipMutation(records: readonly MutationRecord[]) {
    for (const record of records) {
      if (record.type === "attributes") return true;
      if (isMarkNode(record.target)) continue;
      for (const node of record.addedNodes) {
        if (node.nodeType === 1) return true;
      }
      for (const node of record.removedNodes) {
        if (node.nodeType === 1) return true;
      }
    }
    return false;
  }

  function disconnectClipDom() {
    clipDom.current?.observer?.disconnect();
    clipDom.current = null;
  }

  function syncClipDom(root: HTMLElement): ClipDomIndex {
    let state = clipDom.current;
    if (state && state.root !== root) {
      state.observer?.disconnect();
      state = null;
      clipDom.current = null;
    }
    if (state?.observer) {
      const records = state.observer.takeRecords();
      if (records.length && hasClipMutation(records)) state.dirty = true;
    }
    if (state && !state.dirty && state.observer) return state;

    const byId = new Map<string, HTMLElement[]>();
    const outlines = new Map<HTMLElement, string[]>();
    for (const element of root.querySelectorAll<HTMLElement>(CLIP_TARGETS)) {
      const id = clipElementId(element);
      let list = byId.get(id);
      if (!list) {
        list = [];
        byId.set(id, list);
      }
      list.push(element);
      const layer =
        element.dataset.clipOutline !== undefined && element.parentElement;
      if (layer && layer.classList.contains("tl-outlines")) {
        const ids = outlines.get(layer);
        if (ids) ids.push(id);
        else outlines.set(layer, [id]);
      }
      if (element.hidden) hiddenIds.current.add(id);
      if (written.current.get(element) && !placed.current.has(id))
        staleStyled.current.add(id);
    }
    if (!state) {
      const Observer =
        root.ownerDocument?.defaultView?.MutationObserver ??
        globalThis.MutationObserver;
      const nextState: ClipDomIndex = {
        root,
        byId,
        outlines,
        observer: null,
        dirty: !Observer,
        checkedBase: null,
        orphans: [],
      };
      if (Observer) {
        const observer = new Observer((records) => {
          if (hasClipMutation(records)) nextState.dirty = true;
        });
        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: CLIP_ATTRIBUTES,
        });
        nextState.observer = observer;
      }
      clipDom.current = nextState;
      return nextState;
    }
    state.byId = byId;
    state.outlines = outlines;
    state.dirty = false;
    state.checkedBase = null;
    state.orphans = [];
    return state;
  }

  /**
   * Holds caught mid-return clips at their live pixel offsets while armed, before drag preview
   * runs or when React promotes a caught canvas clip into DOM elements.
   */
  function holdOffsets(offsets: ReadonlyMap<string, Offset>) {
    const { lanes, bodies } = latest.current;
    const root = lanes.current;
    placed.current = offsets;
    bodies.current?.hold(offsets);
    if (!root || !offsets.size) return;
    const { byId } = syncClipDom(root);
    for (const [id, at] of offsets) {
      const elements = byId.get(id);
      if (!elements) continue;
      const move = `translate(${at.x}px, ${at.y}px)`;
      for (const element of elements) {
        if ((written.current.get(element) ?? "") === move) continue;
        written.current.set(element, move);
        if (element.dataset.run !== undefined) {
          placeRun(element, at);
          continue;
        }
        element.style.transform = move;
        element.toggleAttribute("data-held", true);
        if (element.dataset.clipLabel === undefined)
          element.style.setProperty("--k", "1");
      }
    }
  }

  /**
   * Holds the mounted clips where `shown` puts them: a transform on each box, name and outline
   * that `base` lays out elsewhere, and the canvas drawn from `shown`. A clip whose length
   * changed is scaled, its name left unscaled.
   */
  function place(
    base: Timeline,
    shown: Timeline,
    cut: Preview["pieces"] = new Map(),
  ) {
    const { lanes, bodies, rows, tracks, timeline } = latest.current;
    const root = lanes.current;
    const visible = view();
    if (!root || !visible?.ppf) return;
    const { ppf, frames } = visible;
    bodies.current?.hold(null);
    const dest = destinationRow.current;
    const shownRows = dest
      ? [...rows, dest].toSorted((a, b) => a.top - b.top)
      : rows;
    const rowMap = rowsByTrack(rows);
    const shownRowOf = (track: number) =>
      rowMap.get(track) ??
      (dest && dest.track.index === track ? dest : undefined);
    const before = clipsById(base.clips);
    const next = new Map<string, Placement>();
    const speedChanged: Clip[] = [];
    const mixChanged: Clip[] = [];
    const remixing = new Set<string>();
    let matchedInBase = 0;

    if (shown !== base) {
      const hasResped = resped.current.size > 0;
      const hasRemixed = remixed.current.size > 0;
      for (const clip of shown.clips) {
        const old = before.get(clip.id);
        if (old) matchedInBase++;
        if (old === clip) {
          if (hasResped && resped.current.has(clip.id)) speedChanged.push(clip);
          if (hasRemixed && remixed.current.has(clip.id)) mixChanged.push(clip);
          continue;
        }
        if (
          old &&
          (old.start !== clip.start ||
            old.track !== clip.track ||
            old.duration !== clip.duration)
        ) {
          const from = shownRowOf(old.track)?.top ?? 0;
          const targetRow = shownRowOf(clip.track);
          next.set(clip.id, {
            x: (clip.start - old.start) * ppf,
            y: (targetRow?.top ?? from) - from,
            scale: clip.duration / old.duration,
            height: targetRow?.height ?? 0,
            duration: clip.duration,
          });
        }
        if (
          old?.automation !== clip.automation ||
          old.duration !== clip.duration ||
          (hasResped && resped.current.has(clip.id))
        )
          speedChanged.push(clip);
        const unchangedMix =
          old?.volume === clip.volume &&
          old.fadeIn === clip.fadeIn &&
          old.fadeOut === clip.fadeOut &&
          old.automation === clip.automation &&
          old.duration === clip.duration;
        if (!unchangedMix) {
          remixing.add(clip.id);
          mixChanged.push(clip);
        } else if (hasRemixed && remixed.current.has(clip.id)) {
          mixChanged.push(clip);
        }
      }
    } else {
      matchedInBase = before.size;
      for (const id of resped.current) {
        const clip = before.get(id);
        if (clip) speedChanged.push(clip);
      }
      for (const id of remixed.current) {
        const clip = before.get(id);
        if (clip) mixChanged.push(clip);
      }
    }

    const updatePlacement =
      shown !== base ||
      next.size > 0 ||
      placed.current.size > 0 ||
      preview.current !== null ||
      hiddenIds.current.size > 0;
    const dom =
      updatePlacement || speedChanged.length > 0 || mixChanged.length > 0
        ? syncClipDom(root)
        : null;

    if (dom && updatePlacement) {
      if (dom.checkedBase !== base.clips) {
        const orphans: string[] = [];
        for (const id of dom.byId.keys()) {
          if (!before.has(id)) orphans.push(id);
        }
        dom.orphans = orphans;
        dom.checkedBase = base.clips;
      }

      const nextHidden = new Set<string>();
      const allBaseSurvive = shown === base || matchedInBase === before.size;
      if (!allBaseSurvive) {
        const shownById = clipsById(shown.clips);
        for (const [id, elements] of dom.byId) {
          if (shownById.has(id)) continue;
          nextHidden.add(id);
          for (const element of elements) {
            if (!element.hidden) element.hidden = true;
          }
        }
      } else if (dom.orphans.length) {
        const shownById = shown === base ? before : clipsById(shown.clips);
        for (const id of dom.orphans) {
          if (shownById.has(id)) continue;
          nextHidden.add(id);
          for (const element of dom.byId.get(id) ?? []) {
            if (!element.hidden) element.hidden = true;
          }
        }
      }
      if (hiddenIds.current.size) {
        for (const id of hiddenIds.current) {
          if (nextHidden.has(id)) continue;
          for (const element of dom.byId.get(id) ?? []) {
            if (element.hidden) element.hidden = false;
          }
        }
      }
      hiddenIds.current = nextHidden;

      const applyPlacement = (
        element: HTMLElement,
        id: string,
        at: Placement | undefined,
      ) => {
        const move = at ? `translate(${at.x}px, ${at.y}px)` : "";
        const held = at ? `${move} scaleX(${at.scale})` : "";
        const last = written.current.get(element) ?? "";
        if (last === held) return;
        written.current.set(element, held);
        if (element.dataset.run !== undefined) return placeRun(element, at);
        const isLabel = element.dataset.clipLabel !== undefined;
        const isOutline = element.dataset.clipOutline !== undefined;
        element.style.transform = isLabel
          ? move
          : isOutline && at
            ? `${move} scaleX(1)`
            : held;
        // An outline is made as wide as the stretched clip, so its sides keep their thickness.
        const outlined = before.get(id);
        const stretched = [last, held].some(
          (text) => text && !text.endsWith(" scaleX(1)"),
        );
        if (isOutline && outlined && stretched) {
          const { width } = spanBox(
            outlined.start,
            outlined.duration,
            clipGap(outlined.duration, ppf),
          );
          element.style.width = at ? `calc(${width} * ${at.scale})` : width;
        }
        if (!isLabel) element.style.height = at ? `${at.height - 2}px` : "";
        element.toggleAttribute("data-held", at !== undefined);
        // An edit's translation follows the held clip's scale.
        if (!isLabel) {
          element.style.setProperty(
            "--k",
            String(isOutline ? 1 : (at?.scale ?? 1)),
          );
          return;
        }
        // A name is not stretched; a shortened clip shows as much of it as still fits.
        element.style.clipPath =
          at && at.scale < 1 ? `inset(0 ${(1 - at.scale) * 100}% 0 0)` : "";
        // The duration is laid out at the length the clip had, so a shorter clip would cut
        // through its digits. It rides the held edge and reads the held length instead.
        const old = before.get(id);
        const resized = at !== undefined && at.scale !== 1;
        if (!old || (!resized && !element.style.getPropertyValue("--grow")))
          return;
        const length = element.querySelector(".tl-length");
        // The value's text node; the quiet zeros before it are a span of their own.
        const text = [...(length?.childNodes ?? [])].find(
          (node) => node.nodeType === Node.TEXT_NODE,
        );
        if (!length || !text) return;
        const duration = resized ? at.duration : old.duration;
        if (resized)
          element.style.setProperty(
            "--grow",
            `${(duration - old.duration) * ppf}px`,
          );
        else element.style.removeProperty("--grow");
        element.toggleAttribute(
          "data-short",
          resized && duration * ppf < LENGTH_MIN_WIDTH,
        );
        // React keeps these text nodes, so their values are written, never replaced.
        const { lead, value } = quietTimecode(
          formatTimecode(duration, shown.fps),
        );
        const quiet = length.querySelector(".timecode-quiet")?.firstChild;
        if (quiet) quiet.nodeValue = lead;
        text.nodeValue = quiet ? value : lead + value;
      };

      const movingClips = drag.current?.intent.kind === "move";
      const grouped = placeOutlineLayers(
        dom.outlines,
        movingClips ? next : null,
      );

      // The timeline keeps extra clips mounted for scrolling. A scroll redraws the drag.
      // Leave those elements at rest when both positions are beyond the same edge.
      const left = frames.from * ppf - 12;
      const right = frames.to * ppf + 12;
      for (const [id, at] of next) {
        const elements = dom.byId.get(id);
        if (!elements) continue;
        const clip = before.get(id)!;
        const x = clip.start * ppf;
        const outside =
          movingClips &&
          ((x > right && x + at.x > right) ||
            (x + clip.duration * ppf < left &&
              x + at.x + at.duration * ppf < left));
        for (const element of elements)
          applyPlacement(
            element,
            id,
            (outside && element.dataset.run === undefined) ||
              (grouped.size && grouped.has(element.parentElement!))
              ? undefined
              : at,
          );
      }
      if (placed.current.size) {
        for (const id of placed.current.keys()) {
          if (next.has(id)) continue;
          for (const element of dom.byId.get(id) ?? [])
            applyPlacement(element, id, undefined);
        }
      }
      if (staleStyled.current.size) {
        for (const id of staleStyled.current) {
          if (next.has(id) || placed.current.has(id)) continue;
          for (const element of dom.byId.get(id) ?? [])
            applyPlacement(element, id, undefined);
        }
        staleStyled.current.clear();
      }
    }

    for (const clip of speedChanged) {
      const old = before.get(clip.id);
      if (old?.automation === clip.automation && old.duration === clip.duration)
        resped.current.delete(clip.id);
      else resped.current.add(clip.id);
      const line = dom?.byId
        .get(clip.id)
        ?.find((element) => element.dataset.clipSpeed !== undefined);
      if (!line) continue;
      const path = speedPath(clip, shown.fps);
      for (const curve of line.querySelectorAll("path"))
        curve.setAttribute("d", path);
      const handles = line.querySelectorAll<HTMLElement>("[data-speed-point]");
      const playhead = latest.current.playhead();
      (speedPoints(clip, shown.fps) ?? []).forEach(
        ({ frame, speed }, index) => {
          const handle = handles[index];
          if (!handle) return;
          const absoluteFrame = clip.start + frame;
          if (Number(handle.dataset.speedFrame) !== absoluteFrame)
            handle.dataset.speedFrame = String(absoluteFrame);
          handle.toggleAttribute("data-on", absoluteFrame === playhead);
          handle.hidden = frame < 0 || frame > clip.duration;
          handle.style.setProperty("--at", `${(frame / clip.duration) * 100}%`);
          handle.style.setProperty("--level", String(speedLevel(speed) * 100));
        },
      );
    }

    for (const clip of mixChanged) {
      const mix = dom?.byId
        .get(clip.id)
        ?.find((element) => element.dataset.clipMix !== undefined);
      if (!mix) continue;
      drawClipMix(mix, clip, shown.fps, shownRowOf(clip.track)?.height ?? 0);
    }
    placed.current = next;
    remixed.current = remixing;

    // Pieces the edit cuts off have no element yet: each gets a box of its clip's kind.
    const boxes = pieces.current;
    const shownByIdForCut = cut.size ? clipsById(shown.clips) : null;
    const made = cut.size
      ? [...cut].flatMap(([id, from]) => {
          const piece = shownByIdForCut!.get(id);
          const source = before.get(from);
          const row = rowOf(piece?.track);
          return piece && source && row ? [{ piece, source, row }] : [];
        })
      : [];
    const pictured = made.length ? pictureSound(shown.clips) : new Set();
    if (boxes)
      for (
        let index = 0;
        index < Math.max(made.length, boxes.children.length);
        index++
      ) {
        const box =
          boxes.children[index] ??
          boxes.appendChild(document.createElement("i"));
        const item = made[index];
        if (!(box instanceof HTMLElement)) continue;
        box.hidden = !item;
        if (!item) continue;
        const { piece, source, row } = item;
        box.className = `tl-clip tl-piece ${source.kind} on-${row.track.kind}${pictured.has(piece.id) ? " pictured" : ""}${source.enabled ? "" : " disabled"}`;
        box.style.height = `${row.height - 2}px`;
        box.style.transform = `translate(${piece.start * ppf}px, ${row.top}px) scaleX(${Math.max(1, piece.duration * ppf - CLIP_GAP)})`;
      }
    bodies.current?.scene({
      preview: shown !== timeline,
      rows: shownRows,
      tracks: shown === timeline ? tracks : clipsByTrack(shown.clips),
      fps: shown.fps,
      imageSources: latest.current.imageSources,
      mix: mixOf(shown),
      offline: latest.current.offline,
      canvasClips: latest.current.canvasClips,
    });
  }

  function mixOf({ tracks, authoredAudioGroups: groups }: Timeline) {
    const kept = shownMix.current;
    if (kept?.tracks === tracks && kept.groups === groups) return kept.mix;
    const mix = trackMix({ tracks, authoredAudioGroups: groups });
    shownMix.current = { tracks, groups, mix };
    return mix;
  }

  /** Reports conflicts against the held destination before pointer geometry can change it. */
  function refuseChanged(base: Timeline, next: Preview) {
    const { timeline } = latest.current;
    if (
      timeline === base ||
      !anchorsChanged(editAnchors(base, next.shown, next.commands), timeline)
    )
      return false;
    // The queue reports the conflict without sending.
    latest.current.onEdit(next.label, next.commands, base);
    return true;
  }

  /** Draws what a drag or drop would do. */
  function render(base: Timeline, next: Preview) {
    preview.current = next;
    if (refuseChanged(base, next)) {
      end("cancel");
      return;
    }
    const { timeline } = latest.current;
    // Keep the commands frozen, but show unrelated agent edits underneath the held drag.
    const over =
      timeline !== base ? previewCommands(timeline, next.commands) : null;
    place(timeline, over?.timeline ?? next.shown, over?.pieces ?? next.pieces);
    markSnap(next.snap?.frame ?? null);
    latest.current.lanes.current?.toggleAttribute("data-refused", !next.valid);
  }

  /**
   * Shows the snap line at a frame, or hides it. The frame it engages it draws at full paper,
   * then settles (feedback.css).
   */
  function markSnap(frame: number | null) {
    const line = snapLine.current;
    if (!line) return;
    const engaged =
      frame !== null && (line.hidden || line.dataset.frame !== `${frame}`);
    mark(line, frame);
    if (frame === null) return;
    line.dataset.frame = `${frame}`;
    const settle = snapSettle.current;
    if (
      engaged &&
      settle &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      // From full paper to the line's own opacity, after one frame at full.
      line.animate([{ opacity: 1, offset: 0 }], {
        duration: settle,
        delay: 16,
        fill: "backwards",
        easing: "ease-out",
      });
  }

  /** Takes every trace of a preview away and returns where it held the clips. */
  function clear() {
    cancelAnimationFrame(pending.current);
    pending.current = 0;
    readoutText.current = "";
    readoutPlace.current = null;
    clearEditFrame();
    const { timeline, lanes } = latest.current;
    const offsets = placed.current;
    if (preview.current || placed.current.size || hiddenIds.current.size)
      place(timeline, timeline);
    else latest.current.bodies.current?.hold(null);
    disconnectClipDom();
    for (const element of [
      snapLine.current,
      bladeLine.current,
      ghost.current,
      readout.current,
      marquee.current,
    ])
      if (element) element.hidden = true;
    lanes.current?.removeAttribute("data-refused");
    preview.current = null;
    destinationRow.current = null;
    gain.current = null;
    pointBody.current = null;
    speedHeld.current = null;
    drawn.current = "";
    return offsets;
  }

  function slidingNear(
    offsets: ReadonlyMap<string, Offset>,
    lx: number,
    ly: number,
    ppf: number,
    pad: number,
  ): SlidingCandidate[] {
    const byId = clipsById(latest.current.timeline.clips);
    const matches: SlidingCandidate[] = [];
    for (const [id, shift] of offsets) {
      const clip = byId.get(id);
      if (!clip) continue;
      const clipRow = rowOf(clip.track);
      if (!clipRow) continue;
      const clipTop = clipRow.top + 1 + shift.y;
      const clipBottom = clipRow.top + clipRow.height - 1 + shift.y;
      if (ly < clipTop - pad || ly > clipBottom + pad) continue;
      const layout = clipBox(clip, ppf);
      const clipLeft = layout.left + shift.x;
      if (lx < clipLeft - pad || lx > clipLeft + layout.width + pad) continue;
      matches.push({ clip, row: clipRow });
    }
    return matches;
  }

  function domClipHitAt(
    clientX: number,
    clientY: number,
    laneOrigin: { left: number; top: number },
    ppf: number,
    seamOnly: boolean,
    activeOffsets?: ReadonlyMap<string, Offset> | null,
    prefiltered?: readonly SlidingCandidate[] | null,
  ): Hit | null {
    const { timeline, rows, tracks, canvasClips, lanes } = latest.current;
    const lx = clientX - laneOrigin.left;
    const ly = clientY - laneOrigin.top;
    const row = rowsBetween(rows, ly, ly + 1)[0];
    const offsets =
      activeOffsets !== undefined ? activeOffsets : clipOffsets(lanes.current);
    let bestHit: Hit | null = null;
    let bestTop = -Infinity;
    const consider = (clip: Clip, clipRow: Row) => {
      if (canvasClips.has(clip.id)) return;
      const layout = clipBox(clip, ppf);
      const shift = offsets?.get(clip.id);
      const clipLeft = layout.left + (shift?.x ?? 0);
      const clipTop = clipRow.top + 1 + (shift?.y ?? 0);
      const clipBottom = clipRow.top + clipRow.height - 1 + (shift?.y ?? 0);
      if (ly < clipTop || ly >= clipBottom) return;
      if (seamOnly) {
        const gap = clipGap(clip.duration, ppf);
        const right = clipLeft + layout.width;
        if (!gap || lx < right || lx >= right + gap) return;
      } else if (lx < clipLeft || lx >= clipLeft + layout.width) {
        return;
      }
      if (
        !bestHit ||
        clipRow.top > bestTop ||
        (clipRow.top === bestTop && clip.start > bestHit.clip.start)
      ) {
        bestTop = clipRow.top;
        bestHit = {
          clip,
          x: lx - clipLeft,
          width: layout.width,
          strip: ly - clipTop < nameStrip(),
        };
      }
    };
    if (row) {
      const track = tracks.get(row.track.index);
      if (track)
        for (const clip of clipsInRange(track, {
          from: (lx - 2) / ppf,
          to: (lx + 1) / ppf,
        }))
          consider(clip, row);
    }
    if (prefiltered) {
      for (const { clip, row: clipRow } of prefiltered) consider(clip, clipRow);
    } else if (offsets) {
      const byId = clipsById(timeline.clips);
      for (const id of offsets.keys()) {
        const clip = byId.get(id);
        const clipRow = clip && rowOf(clip.track);
        if (clip && clipRow) consider(clip, clipRow);
      }
    }
    return bestHit;
  }

  function hitControlAt(
    hit: Hit & { canvasBox?: CanvasClipBox },
    ly: number,
    layer: "speed" | "mix",
  ): Hit & { canvasBox?: CanvasClipBox } {
    const { tool, timeline, selection, lanes } = latest.current;
    if (tool !== "pointer") return hit;
    const row = rowOf(hit.clip.track);
    if (!row || row.track.locked) return hit;
    const width = hit.width;
    const strip = nameStrip();
    const body = mixBody(row.height);
    if (width <= 0 || body <= 0 || hit.clip.duration <= 0) return hit;
    const shift = clipOffset(lanes.current, hit.clip.id);
    const clipTop = row.top + 1 + (shift?.y ?? 0);
    const clipHeight = row.height - 2;
    const yInClip = ly - clipTop;
    const bodyY = yInClip - strip;
    const x = hit.x;
    const { clip } = hit;
    const clamp = (min: number, value: number, max: number) =>
      Math.max(min, Math.min(max, value));
    const inPoint = (px: number, py: number, square: boolean) => {
      const dx = Math.abs(x - px);
      const dy = Math.abs(yInClip - py);
      return square ? dx <= 3.5 && dy <= 3.5 : dx + dy <= 3.5 * Math.SQRT2;
    };
    const nearPolyline = (
      points: readonly { x: number; y: number }[],
      px: number,
      py: number,
      radius: number,
    ) => {
      const limit = radius * radius;
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1]!;
        const b = points[index]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const lengthSq = dx * dx + dy * dy;
        const t =
          lengthSq > 0
            ? clamp(0, ((px - a.x) * dx + (py - a.y) * dy) / lengthSq, 1)
            : 0;
        const cx = a.x + t * dx;
        const cy = a.y + t * dy;
        const distSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (distSq <= limit) return true;
      }
      return false;
    };

    const escapedId = CSS.escape(clip.id);
    const speedEl =
      layer === "speed" && !isAudioKind(clip.kind) && takesSpeed(clip)
        ? lanes.current?.querySelector(`[data-clip-speed="${escapedId}"]`)
        : null;
    if (speedEl) {
      if (speedEl.querySelector("[data-speed-point]")) {
        const points = speedPoints(clip, timeline.fps);
        if (points) {
          for (let index = points.length - 1; index >= 0; index--) {
            const point = points[index]!;
            if (point.frame < 0 || point.frame > clip.duration) continue;
            const px = (point.frame / clip.duration) * width;
            const py = strip + speedLevel(point.speed) * body;
            if (inPoint(px, py, point.ease === "hold"))
              return { ...hit, speed: { point: index } };
          }
        }
      }
      if (
        x >= -1.5 &&
        x <= width + 1.5 &&
        bodyY >= -1.5 &&
        bodyY <= body + 1.5
      ) {
        const polyline = speedCurve(clip, timeline.fps).map(
          ({ frame, speed }) => ({
            x: (frame / clip.duration) * width,
            y: speedLevel(speed) * body,
          }),
        );
        if (nearPolyline(polyline, x, bodyY, 1.5))
          return { ...hit, speed: "line" };
      }
    }

    const mixEl =
      layer === "mix" && clip.hasAudio
        ? lanes.current?.querySelector(`[data-clip-mix="${escapedId}"]`)
        : null;
    if (mixEl) {
      if (!mixEl.hasAttribute("data-handles")) return hit;
      const fades = clipFades(clip);
      const lane = volumeLane(clip);
      const interactive =
        hoveredMix.current === mixEl ||
        hovered.current === clip.id ||
        selection.ids.has(clip.id);
      if (interactive) {
        const handleW = Math.min(8, width);
        const handleH = 9;
        const inset = clamp(0, (width - handleW) / 2, 6);
        const fadeOutRight = clamp(
          inset,
          (fades.fadeOut / clip.duration) * width - handleW,
          width - handleW - inset,
        );
        const fadeOutLeft = width - fadeOutRight - handleW;
        const fadeOutLevel = envelopeHeight(
          clip,
          timeline.fps,
          clip.duration - fades.fadeOut,
          body,
          lane,
          fades,
        );
        const fadeOutTop = clamp(
          strip,
          strip + (body * fadeOutLevel) / 100 - 4,
          clipHeight - handleH,
        );
        if (
          x >= fadeOutLeft &&
          x <= fadeOutLeft + handleW &&
          yInClip >= fadeOutTop &&
          yInClip <= fadeOutTop + handleH
        )
          return { ...hit, mix: "fadeOut" };

        const fadeInLeft = clamp(
          inset,
          (fades.fadeIn / clip.duration) * width - handleW,
          width - handleW - inset,
        );
        const fadeInLevel = envelopeHeight(
          clip,
          timeline.fps,
          fades.fadeIn,
          body,
          lane,
          fades,
        );
        const fadeInTop = clamp(
          strip,
          strip + (body * fadeInLevel) / 100 - 4,
          clipHeight - handleH,
        );
        if (
          x >= fadeInLeft &&
          x <= fadeInLeft + handleW &&
          yInClip >= fadeInTop &&
          yInClip <= fadeInTop + handleH
        )
          return { ...hit, mix: "fadeIn" };
      }

      if (lane) {
        const points = drawnPoints(clip, timeline.fps, body);
        for (let index = points.length - 1; index >= 0; index--) {
          const point = points[index]!;
          if (point.hidden) continue;
          const px = (point.at / 100) * width;
          const py = strip + (body * point.level) / 100;
          if (inPoint(px, py, false)) return { ...hit, mix: { point: index } };
        }
      }
      if (
        x >= -1.5 &&
        x <= width + 1.5 &&
        bodyY >= -1.5 &&
        bodyY <= body + 1.5
      ) {
        const framesPerSecond = timeline.fps.num / timeline.fps.den;
        const times = [
          ...new Set([
            ...(lane
              ? Array.from(
                  { length: 33 },
                  (_, index) => (clip.duration * index) / 32,
                )
              : [0, clip.duration]),
            fades.fadeIn,
            clip.duration - fades.fadeOut,
            ...(lane?.points.map((point) => point.t * framesPerSecond) ?? []),
          ]),
        ]
          .filter((time) => time >= 0 && time <= clip.duration)
          .sort((a, b) => a - b);
        const polyline = times.map((time) => ({
          x: (time / clip.duration) * width,
          y:
            (envelopeHeight(clip, timeline.fps, time, body, lane, fades) /
              100) *
            body,
        }));
        if (nearPolyline(polyline, x, bodyY, 1.5))
          return { ...hit, mix: "gain" };
      }
    }

    return hit;
  }

  function hitAtPoint(
    clientX: number,
    clientY: number,
  ): (Hit & { canvasBox?: CanvasClipBox }) | null {
    const { viewport, bodies, tool, rows, tracks, timeline, lanes } =
      latest.current;
    const bounds = viewport.current?.bounds() ?? null;
    const scroll = bounds ? scrolled() : null;
    const ppf = view()?.ppf;
    if (!bounds || !scroll || !ppf) return null;
    if (
      clientX < bounds.lanes.left ||
      clientX >= bounds.scroller.right ||
      clientY < bounds.lanes.top ||
      clientY >= bounds.scroller.bottom
    )
      return null;
    const laneOrigin = {
      left: bounds.lanes.left - scroll.x,
      top: bounds.lanes.top - scroll.y,
    };
    const lx = clientX - laneOrigin.left;
    const ly = clientY - laneOrigin.top;
    const offsets = clipOffsets(lanes.current);
    const sliding = offsets
      ? slidingNear(offsets, lx, ly, ppf, tool === "pointer" ? 5 : 1)
      : null;
    // Timeline paints every speed layer above mix layers, and both above clip bodies.
    if (tool === "pointer") {
      const nearbyRows = rowsBetween(rows, ly - 5, ly + 5);
      for (const layer of ["speed", "mix"] as const) {
        const checked = new Set<string>();
        const checkControl = (clip: Clip, row: Row) => {
          if (row.track.locked || checked.has(clip.id)) return null;
          checked.add(clip.id);
          const layout = clipBox(clip, ppf);
          const shift = offsets?.get(clip.id);
          const clipLeft = layout.left + (shift?.x ?? 0);
          const clipTop = row.top + 1 + (shift?.y ?? 0);
          const clipBottom = row.top + row.height - 1 + (shift?.y ?? 0);
          if (
            lx < clipLeft - 5 ||
            lx > clipLeft + layout.width + 5 ||
            ly < clipTop - 5 ||
            ly > clipBottom + 5
          )
            return null;
          const tested = hitControlAt(
            {
              clip,
              x: lx - clipLeft,
              width: layout.width,
              strip: ly - clipTop < nameStrip(),
            },
            ly,
            layer,
          );
          return tested.speed !== undefined || tested.mix !== undefined
            ? tested
            : null;
        };
        for (let r = nearbyRows.length - 1; r >= 0; r--) {
          const row = nearbyRows[r]!;
          const track = tracks.get(row.track.index);
          if (!track) continue;
          const nearbyClips = clipsInRange(track, {
            from: (lx - 6) / ppf,
            to: (lx + 6) / ppf,
          });
          for (let c = nearbyClips.length - 1; c >= 0; c--) {
            const hit = checkControl(nearbyClips[c]!, row);
            if (hit) return hit;
          }
        }
        if (sliding) {
          for (const { clip, row: clipRow } of sliding) {
            const hit = checkControl(clip, clipRow);
            if (hit) return hit;
          }
        }
      }
    }
    const toLayer = (viewport.current?.clipsPpf() ?? ppf) / ppf;
    const pickCanvas = (at: number, native: Hit | null) => {
      const box = bodies.current?.pick({
        clientX: laneOrigin.left + (at - laneOrigin.left) * toLayer,
        clientY,
        left: laneOrigin.left,
        top: laneOrigin.top,
      });
      if (!box) return native;
      const row = native && rowOf(native.clip.track);
      if (
        native &&
        (!row ||
          !(
            box.row.top > row.top ||
            (box.row.track.index === row.track.index &&
              box.clip.start > native.clip.start)
          ))
      )
        return native;
      return {
        clip: box.clip,
        x: clientX - (laneOrigin.left + box.left / toLayer),
        width: box.width / toLayer,
        strip: clientY - (laneOrigin.top + box.top) < nameStrip(),
        canvasBox: box,
      };
    };
    const direct = pickCanvas(
      clientX,
      domClipHitAt(clientX, clientY, laneOrigin, ppf, false, offsets, sliding),
    );
    if (direct) return direct;
    return pickCanvas(
      clientX - CLIP_GAP,
      domClipHitAt(clientX, clientY, laneOrigin, ppf, true, offsets, sliding),
    );
  }

  function hitAt(
    event: { target: EventTarget | null; clientX: number; clientY: number },
    retrySeam = true,
  ): (Hit & { canvasBox?: CanvasClipBox }) | null {
    if (!(event.target instanceof Element)) return null;
    const { target, clientX, clientY } = event;
    const { tool, timeline, viewport, bodies, canvasClips, lanes } =
      latest.current;
    const transition = target.closest<HTMLElement>("[data-transition]");
    if (transition) {
      const under = hitAtPoint(clientX, clientY);
      if (!under) return null;
      // In Trim a transition never covers its cut: a press that would roll the cut rolls it.
      const rolls =
        tool === "trim" && intentAt(tool, timeline, under)?.kind === "roll";
      return rolls || pressesClip(under, transition.dataset.transition!)
        ? under
        : null;
    }
    const boxes = "[data-clip], [data-clip-mix], [data-clip-speed]";
    const cached = viewport.current?.bounds().lanes ?? null;
    const scroll = cached ? scrolled() : null;
    const ppf = view()?.ppf;
    const laneOrigin =
      cached && scroll
        ? { left: cached.left - scroll.x, top: cached.top - scroll.y }
        : null;
    const fromElement = (element: HTMLElement | null): Hit | null => {
      const id =
        element?.dataset.clip ??
        element?.dataset.clipMix ??
        element?.dataset.clipSpeed;
      if (!element || !id) return null;
      const clip = clipsById(timeline.clips).get(id);
      if (!clip) return null;
      const row = rowOf(clip.track);
      let left: number;
      let top: number;
      let width: number;
      if (laneOrigin && row && ppf) {
        const layout = clipBox(clip, ppf);
        const shift = clipOffset(lanes.current, clip.id);
        left = laneOrigin.left + layout.left + (shift?.x ?? 0);
        top = laneOrigin.top + row.top + 1 + (shift?.y ?? 0);
        width = layout.width;
      } else {
        const box = element.getBoundingClientRect();
        left = box.left;
        top = box.top;
        width = box.width;
      }
      const handle = target.closest<HTMLElement>("[data-mix]");
      const mix = handle?.dataset.mix;
      const speed = target.closest<HTMLElement>("[data-speed]")?.dataset.speed;
      return {
        clip,
        x: clientX - left,
        width,
        strip: clientY - top < nameStrip(),
        ...(mix === "gain" || mix === "fadeIn" || mix === "fadeOut"
          ? { mix }
          : mix === "point"
            ? { mix: { point: Number(handle?.dataset.point) } }
            : {}),
        ...(speed === "line"
          ? { speed }
          : speed !== undefined
            ? { speed: { point: Number(speed) } }
            : {}),
      };
    };

    const plain = (element: HTMLElement | null) =>
      element?.matches("[data-clip]:not([data-held])");
    const element = target.closest<HTMLElement>(boxes);
    const native = fromElement(element);
    if (!plain(element) && !target.matches(".tl-lane, .tl-lanes"))
      return native;
    const lane =
      laneOrigin ??
      (canvasClips.size ? lanes.current?.getBoundingClientRect() : undefined);
    const pick = (
      at: number,
      element: HTMLElement | null,
      native: Hit | null,
    ) => {
      // Controls take precedence. Ordinary boxes stack in row and start order, even if
      // their one-pixel minimum or a slide puts them over one another.
      if (!lane || (element && !plain(element))) return native;
      const toLayer = ppf ? (viewport.current?.clipsPpf() ?? ppf) / ppf : 1;
      const box = bodies.current?.pick({
        clientX: lane.left + (at - lane.left) * toLayer,
        clientY,
        left: lane.left,
        top: lane.top,
      });
      if (!box) return native;
      const row = native && rowOf(native.clip.track);
      if (
        native &&
        (!row ||
          !(
            box.row.top > row.top ||
            (box.row.track.index === row.track.index &&
              box.clip.start > native.clip.start)
          ))
      )
        return native;
      return {
        clip: box.clip,
        x: clientX - (lane.left + box.left / toLayer),
        width: box.width / toLayer,
        strip: clientY - (lane.top + box.top) < nameStrip(),
        canvasBox: box,
      };
    };
    // A press during the zoom-out-of-Fit handoff can mount DOM boxes before this handler runs,
    // leaving event.target on .tl-lane while canvasClips is already empty.
    const activeOffsets = laneOrigin && ppf ? clipOffsets(lanes.current) : null;
    let sliding: SlidingCandidate[] | null | undefined;
    const slidingCandidates = () => {
      if (sliding !== undefined) return sliding;
      sliding =
        activeOffsets && laneOrigin && ppf
          ? slidingNear(
              activeOffsets,
              clientX - laneOrigin.left,
              clientY - laneOrigin.top,
              ppf,
              1,
            )
          : null;
      return sliding;
    };
    const direct =
      pick(clientX, element, native) ??
      (!native && laneOrigin && ppf
        ? domClipHitAt(
            clientX,
            clientY,
            laneOrigin,
            ppf,
            false,
            activeOffsets,
            slidingCandidates(),
          )
        : null);
    if (direct || !retrySeam) return direct;
    // The box stops short of its slot. Pointer gestures also grab that seam.
    if (laneOrigin && ppf) {
      const seamClip = domClipHitAt(
        clientX,
        clientY,
        laneOrigin,
        ppf,
        true,
        activeOffsets,
        slidingCandidates(),
      );
      return pick(clientX - CLIP_GAP, null, seamClip);
    }
    const seam =
      document
        .elementFromPoint(clientX - CLIP_GAP, clientY)
        ?.closest<HTMLElement>(boxes) ?? null;
    return pick(clientX - CLIP_GAP, seam, fromElement(seam));
  }

  /**
   * The clip a right-click acts on: the one painted under the pointer. Chromium paints a clip box
   * from its nearest CSS pixel but hit-tests its unrounded left edge, so a clip's last painted
   * pixel can hit the next box. The centre of the pointer's CSS pixel lies in the box painting it.
   */
  function menuHitAt(event: {
    target: EventTarget | null;
    clientX: number;
    clientY: number;
  }) {
    const hit = hitAt(event, false);
    const lanesBox = latest.current.viewport.current?.bounds().lanes;
    const ppf = view()?.ppf;
    if (!hit || hit.canvasBox || hit.mix || hit.speed || !lanesBox || !ppf)
      return hit;
    const scroll = scrolled();
    const centre = Math.floor(event.clientX) + 0.5;
    const origin = {
      left: lanesBox.left - scroll.x,
      top: lanesBox.top - scroll.y,
    };
    return domClipHitAt(centre, event.clientY, origin, ppf, false) ?? hit;
  }

  /** The gap under the pointer on an empty lane, as a click there selects it. */
  function gapAtPointer(event: { clientX: number; clientY: number }) {
    const point = local(event.clientX, event.clientY);
    const { rows, timeline } = latest.current;
    const row = rowsBetween(rows, point.y, point.y + 1)[0];
    const ppf = view()?.ppf;
    return row && ppf
      ? gapSelection(timeline, row.track.index, Math.floor(point.x / ppf))
      : null;
  }

  function drawMarquee() {
    const current = gesture.current;
    const box = marquee.current;
    const ppf = view()?.ppf;
    if (current.phase !== "dragging" || !box || !ppf) return;
    const { timeline, rows, selection, onSelect, linkedSelection } =
      latest.current;
    const { frame, selection: original, additive } = marqueeStart.current;
    const origin = { x: frame * ppf, y: current.origin.y };
    const point = local(pointer.current.x, pointer.current.y);
    const left = Math.min(point.x, origin.x);
    const top = Math.min(point.y, origin.y);
    const right = Math.max(point.x, origin.x);
    const bottom = Math.max(point.y, origin.y);
    box.hidden = false;
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${right - left}px`;
    box.style.height = `${bottom - top}px`;
    const next = marqueeSelection(
      timeline,
      rowsBetween(rows, top, bottom).map((row) => row.track.index),
      { from: left / ppf, to: right / ppf },
      additive ? original : emptySelection,
      linkedSelection,
    );
    // A marquee selects clips, even when their IDs match a selection of keyframes or a gap.
    if (selection === original || !sameIds(next.ids, selection.ids))
      onSelect(next);
  }

  /** Draws the drag as the pointer stands: after a pointer move, a scroll, or a zoom under it. */
  function update() {
    const current = gesture.current;
    const active = drag.current;
    const ppf = view()?.ppf;
    if (current.phase !== "dragging" || !ppf) return;
    if (current.intent.kind === "marquee") return drawMarquee();
    if (!active) return;
    if (preview.current && refuseChanged(active.timeline, preview.current)) {
      end("cancel");
      return;
    }
    const { x, y } = pointer.current;
    // Worked out from the press and the viewport's scroll: nothing here reads layout.
    const at = local(x, y);
    let speedPoint: { x: number; y: number } | undefined;
    const input = dragInput(active);
    const key = `${input.frame}:${input.track}:${input.reach}:${input.snapped}:${ppf}:${input.gain?.from}:${input.gain?.dy}:${input.level?.at}:${input.speed?.travel}:${input.speed?.fine}`;
    if (key !== drawn.current) {
      drawn.current = key;
      const next = dragPreview(active, input);
      render(active.timeline, next);
      if (!drag.current) return;
      previewEditFrame(next.shown, active.intent);
      // The playhead rides a held speed point, onto the frame the viewer shows for it.
      const { intent: held } = active;
      if (held.kind === "speed") {
        const clip = findClipById(next.shown.clips, held.clipId);
        const point =
          clip && speedPoints(clip, active.timeline.fps)?.[held.index];
        if (clip && point) {
          transport.seek(clip.start + Math.round(point.frame));
          const body = speedHeld.current;
          if (body)
            speedPoint = {
              x: (clip.start + point.frame) * ppf - point.frame / clip.duration,
              y: body.top + speedLevel(point.speed) * body.body,
            };
        }
      }
      const { intent } = active;
      if (intent.kind === "blade") {
        const clip = clipsById(active.timeline.clips).get(intent.clipId);
        mark(
          bladeLine.current,
          next.valid ? (next.at ?? null) : null,
          rowOf(clip?.track),
        );
      } else if (readout.current) {
        if (next.readout !== undefined) {
          writeReadout(next.readout);
        } else if (intent.kind === "gain") {
          const clip = findClipById(next.shown.clips, intent.clipId);
          writeReadout(audioGainToText(clip!.volume ?? 1));
        } else if (intent.kind === "point") {
          const clip = findClipById(next.shown.clips, intent.clipId);
          const point = volumePoints(clip!.automation, active.timeline.fps)?.[
            intent.index
          ];
          writeReadout(
            point
              ? `${audioGainToText(gainTimesLane(clip!.volume ?? 1, point.gain))} at ${formatTimecode(clip!.start + Math.round(point.frame), active.timeline.fps)}`
              : "",
          );
        } else {
          const clip =
            intent.kind === "trim"
              ? findClipById(next.shown.clips, intent.clipId)
              : undefined;
          writeTravel(next, active.timeline.fps, clip);
        }
        readout.current.hidden = false;
      }
    }
    if (!readout.current || readout.current.hidden) return;
    const { intent } = active;
    if (intent.kind === "speed" && speedHeld.current && !speedPoint) return;
    const edit = preview.current?.shown ?? active.timeline;
    // A trim's or roll's readout rides the held edge, at the top of the clip's body.
    const edge =
      intent.kind === "trim"
        ? findClipById(edit.clips, intent.clipId)
        : intent.kind === "roll"
          ? findClipById(edit.clips, intent.left)
          : undefined;
    if (edge) {
      const frame =
        intent.kind === "trim" && intent.edge === "start"
          ? edge.start + (intent.ripple ? (preview.current?.delta ?? 0) : 0)
          : clipEnd(edge);
      const row = rowOf(edge.track);
      placeReadout(
        { x: frame * ppf, y: (row?.top ?? 0) + nameStrip() + 2 },
        { gap: READOUT_GAP, flip: READOUT_FLIP, line: null },
      );
      return;
    }
    const held =
      intent.kind === "gain"
        ? findClipById(edit.clips, intent.clipId)
        : undefined;
    placeReadout(speedPoint ?? at, {
      gap: 14,
      below: 18,
      line:
        speedPoint?.y ?? (held ? gainLineAt(held, active.timeline.fps) : null),
    });
  }

  /** Sets the readout to plain text. */
  function writeReadout(text: string) {
    const label = readout.current;
    if (!label || readoutText.current === text) return;
    readoutText.current = text;
    label.textContent = text;
    delete label.dataset.limit;
  }

  /**
   * Sets the readout for a drag that moves an edge or clips: how far, the length a trimmed clip
   * will have, and what the edge snapped to, or the limit that stopped it. A refused drag reads
   * only why.
   */
  function writeTravel(next: Preview, fps: Fps, trimmed?: Clip) {
    const label = readout.current;
    const name = next.limit ?? next.snap?.name;
    const reason = next.valid ? undefined : next.limit;
    const text = `${next.delta}:${trimmed?.duration}:${next.limit}:${name}:${reason}`;
    if (!label || readoutText.current === text) return;
    readoutText.current = text;
    if (reason) label.replaceChildren(span("tl-readout-reason", reason));
    else
      label.replaceChildren(
        deltaReadout(next.delta, fps),
        ...(trimmed
          ? [span("tl-readout-quiet", formatTimecode(trimmed.duration, fps))]
          : []),
        ...(name ? [span("tl-readout-name", name)] : []),
      );
    label.toggleAttribute("data-limit", next.limit !== undefined);
  }

  /** The scroller's bottom right corner in the lanes, which the readout stays inside. */
  function scrollerEdge() {
    const corner =
      latest.current.viewport.current?.bounds().scroller ??
      latest.current.lanes.current
        ?.closest(".tl-scroll")
        ?.getBoundingClientRect();
    return corner
      ? local(corner.right, corner.bottom)
      : { x: Infinity, y: Infinity };
  }

  /**
   * Puts the readout `gap` pixels right of a point, or left of it within `flip` pixels of the
   * timeline's right side. Level readouts centre on their line; others sit `below` the point.
   * Its size comes from a resize observer, so nothing here reads layout.
   */
  function placeReadout(
    at: { x: number; y: number },
    {
      gap,
      flip,
      below = 0,
      line,
    }: { gap: number; flip?: number; below?: number; line: number | null },
  ) {
    const place = () => {
      const label = readout.current;
      if (!label) return;
      const { width, height } = readoutSize.current;
      const edge = scrollerEdge();
      const left =
        edge.x - at.x < (flip ?? 0) || at.x + gap + width > edge.x - 8
          ? at.x - gap - width
          : at.x + gap;
      const top = line === null ? at.y + below : line - height / 2;
      label.style.transform = `translate(${left}px, ${Math.min(top, edge.y - height - 8)}px)`;
    };
    readoutPlace.current = place;
    place();
  }

  /** How far down the lanes a held clip's gain line is under the pointer, in pixels. */
  function gainLineAt(clip: Clip, fps: Fps) {
    const held = gain.current;
    if (!held) return null;
    return (
      held.top +
      (envelopeHeight(clip, fps, clipTime(clip), held.body) / 100) * held.body
    );
  }

  /** How many frames into a clip the pointer is. */
  const clipTime = (clip: Clip) =>
    Math.max(
      0,
      Math.min(clip.duration, frameAt(pointer.current.x) - clip.start),
    );

  /** A press on a gain line names its level there at once, before the pointer moves. */
  function holdGain(clip: Clip, fps: Fps, fine: boolean) {
    const curve = curveOf(clip);
    const label = readout.current;
    gain.current = curve
      ? {
          top: local(0, curve.top).y,
          body: curve.height,
          from: clip.volume ?? 1,
          dy: 0,
          fine,
          ...envelopeAt(clip, fps, clipTime(clip)),
        }
      : null;
    const line = gainLineAt(clip, fps);
    if (!label || line === null) return;
    writeReadout(audioGainToText(clip.volume ?? 1));
    label.hidden = false;
    placeReadout(local(pointer.current.x, pointer.current.y), {
      gap: 14,
      line,
    });
  }

  function finish(outcome: Outcome) {
    const { selection, timeline, onSelect, linkedSelection } = latest.current;
    const active = drag.current;
    const bus = busDrop.current?.dataset.busDrop;
    busDrop.current?.removeAttribute("data-drop");
    busDrop.current = null;
    busTargets.current = null;
    const pressed = kept.current;
    const edit = pointClick.current;
    drag.current = null;
    setMoving(null);
    kept.current = null;
    pointClick.current = null;
    latest.current.onGesture(false);
    latest.current.onTrackDrag(false);

    if (!active) {
      // A marquee: a click on an empty lane without a modifier selects the gap there or clears the selection.
      clear();
      const { selection: original, additive } = marqueeStart.current;
      if (outcome === "cancel" && selection !== original)
        onSelect(pruneSelection(timeline, original));
      if (outcome === "click" && !additive) {
        if (pressedGap.current) onSelect(pressedGap.current);
        else if (selection !== emptySelection) onSelect(emptySelection);
      }
      return;
    }
    if (outcome === "click" && edit) {
      clear();
      editPoint(edit.hit, edit.x);
      return;
    }
    if (outcome === "click" && active.intent.kind !== "blade") {
      const offsets = clear();
      if (pressed && selection.ids.has(pressed)) {
        const group = clickSelection(
          timeline,
          [],
          selection,
          pressed,
          { toggle: false, range: false, alone: false },
          linkedSelection,
        );
        const repeat =
          active.intent.kind === "move" &&
          !selection.part &&
          !selection.scene &&
          sameIds(group.ids, selection.ids);
        onSelect(repeat ? emptySelection : group);
      }
      const root = latest.current.lanes.current;
      if (offsets.size && root)
        slideClips(
          root,
          offsets,
          (slides, at) => latest.current.bodies.current?.slide(slides, at),
          () => rehover(),
        );
      return;
    }
    if (outcome === "commit" && bus && active.intent.kind === "move") {
      // Dropped on a bus strip: the clips with sound join it, and nothing moves.
      settle(null);
      const sounding = active.named.filter((clip) => clip.hasAudio);
      latest.current.onEdit(
        "Route audio",
        [
          {
            type: "routeAudioGroup",
            clipIds: (sounding.length ? sounding : active.named).map(
              ({ id }) => id,
            ),
            group: bus,
          },
        ],
        active.timeline,
      );
      latest.current.onTrackDrag(false);
      return;
    }
    // Release always uses the modifiers held now, even without a final pointer move.
    const conflict =
      outcome === "commit" &&
      preview.current !== null &&
      refuseChanged(active.timeline, preview.current);
    const result =
      outcome === "cancel" || conflict
        ? null
        : dragPreview(active, dragInput(active));
    const before = preview.current && speedHeld.current?.playhead;
    settle(result, active.timeline);
    latest.current.onTrackDrag(false);
    // The playhead stays on a speed point where it was let go, on the frame the viewer showed.
    const held = active.intent;
    if (held.kind !== "speed") return;
    if (!result?.valid) {
      if (typeof before === "number") transport.seek(before);
      return;
    }
    const clip = findClipById(result.shown.clips, held.clipId);
    const point = clip && speedPoints(clip, timeline.fps)?.[held.index];
    if (point) transport.seek(clip.start + Math.round(point.frame));
  }

  /** Ends a preview: with its edit when it has one the editor takes, otherwise by going back. */
  function settle(
    result: Preview | null,
    basis?: Timeline,
    match?: MediaFormat,
  ) {
    const { lanes, bodies, onEdit } = latest.current;
    const offsets = clear();
    if (
      result?.valid !== false &&
      result?.commands.length &&
      onEdit(result.label, result.commands, basis, match)
    ) {
      // The clips are where the edit puts them already.
      return;
    }
    // A refused move still asks the editor, which says why in the header.
    if (result && !result.valid) onEdit(result.label, result.commands, basis);
    if (lanes.current)
      slideClips(
        lanes.current,
        offsets,
        (slides, at) => bodies.current?.slide(slides, at),
        () => rehover(),
      );
  }

  /** Move the single overlay without changing layout or repainting the clip bodies. */
  function hoverClip(clip: Clip | null, canvasBox?: CanvasClipBox) {
    if (!clip) latest.current.lanes.current?.removeAttribute("title");
    const element = hoverBox.current;
    if (!element) return;
    const row = clip && rowOf(clip.track);
    const ppf = view()?.ppf;
    const id = clip && row && ppf ? clip.id : null;
    const label = !id
      ? null
      : id === hovered.current && hoverLabel.current?.isConnected
        ? hoverLabel.current
        : (latest.current.lanes.current?.querySelector<HTMLElement>(
            `[data-clip-label="${CSS.escape(id)}"]`,
          ) ?? null);
    if (label !== hoverLabel.current) {
      hoverLabel.current?.removeAttribute("data-hover");
      hoverLabel.current = label;
      label?.setAttribute("data-hover", "");
    }
    if (id !== hovered.current) {
      hovered.current = id;
      element.toggleAttribute("data-hover", id !== null);
    }
    const tag = hoverTag.current;
    // A clip too narrow to point at alone is left to the name of its run.
    const bare =
      !!clip &&
      !!row &&
      !!ppf &&
      !hoverLabel.current?.querySelector(".tl-name") &&
      clip.duration * ppf >= RUN_MAX_WIDTH;
    if (tag && tag.dataset.clipTag !== (bare ? clip.id : undefined)) {
      tag.hidden = !bare;
      if (bare) {
        tag.dataset.clipTag = clip.id;
        tag.dataset.kind = clip.kind;
        tag.className = `tl-label tag hover on-${row.track.kind}`;
        tag.children[0]!.textContent = clipName(clip);
        tag.children[1]!.textContent = formatTimecode(
          clip.duration,
          latest.current.timeline.fps,
        );
      } else delete tag.dataset.clipTag;
    }
    if (tag && !bare) names.hover(tag, null);
    if (!clip || !row || !ppf) return;
    const shift = clipOffset(latest.current.lanes.current, clip.id);
    if (tag && bare) {
      names.hover(tag, clip, shift?.x);
      tag.style.transform = `translate(${clip.start * ppf + (shift?.x ?? 0)}px, ${row.top + (shift?.y ?? 0)}px)`;
    }
    // The clip layer may still be laid out at an earlier zoom while a wheel or pinch stretches it.
    const toLayer = canvasBox
      ? 1
      : (latest.current.viewport.current?.clipsPpf() ?? ppf) / ppf;
    const box = canvasBox ?? clipBox(clip, ppf);
    const left = box.left * toLayer + (canvasBox ? 0 : (shift?.x ?? 0));
    const top =
      (canvasBox?.top ?? row.top + 1) + (canvasBox ? 0 : (shift?.y ?? 0));
    const width = box.width * toLayer;
    const height = canvasBox?.height ?? row.height - 2;
    const transform = `translate(${left}px, ${top}px) scale(${width}, ${height})`;
    if (hoverTransform.current !== transform) {
      hoverTransform.current = transform;
      element.style.transform = transform;
    }
  }

  function clearHover() {
    hoverSuppressed.current = false;
    hoverClip(null);
    hoveredMix.current?.removeAttribute("data-hover");
    hoveredMix.current = null;
    latest.current.lanes.current?.removeAttribute("data-cursor");
    mark(bladeLine.current, null);
    mark(snapLine.current, null);
  }

  /**
   * In Pointer tool, a clip mid-return is caught as a move wherever it is grabbed (including near
   * its visible edge), so catching a flying clip never jumps it home to start an edge trim.
   */
  function intentFor(
    tool: Tool,
    timeline: Timeline,
    hit: Hit | null,
    alone = false,
  ): Intent | null {
    if (
      tool === "pointer" &&
      hit &&
      clipOffset(latest.current.lanes.current, hit.clip.id) &&
      !timeline.tracks.find((track) => track.index === hit.clip.track)?.locked
    )
      return { kind: "move", clipId: hit.clip.id, alone };
    return intentAt(tool, timeline, hit, alone);
  }

  function applyHover(
    hit: (Hit & { canvasBox?: CanvasClipBox }) | null,
    pos: {
      clientX: number;
      clientY: number;
      shiftKey: boolean;
      toggle: boolean;
    },
    target?: EventTarget | null,
    lightHover = true,
  ) {
    const { tool, timeline, lanes, playhead } = latest.current;
    const root = lanes.current;
    if (lightHover) hoverClip(hit?.clip ?? null, hit?.canvasBox);
    const title = hit?.canvasBox ? (hit.clip.label ?? hit.clip.id) : "";
    if (root && root.title !== title) {
      if (title) root.title = title;
      else root.removeAttribute("title");
    }
    if (hit?.speed === "line" && target instanceof SVGElement) {
      const title = target.querySelector("title");
      const frame = Math.max(
        0,
        Math.min(
          hit.clip.duration - 1,
          Math.round((hit.x / hit.width) * hit.clip.duration),
        ),
      );
      const value = speedLineTitle(speedAtFrame(hit.clip, timeline.fps, frame));
      if (title && title.textContent !== value) title.textContent = value;
    }
    const mix = !hit
      ? null
      : hoveredMix.current?.isConnected &&
          hoveredMix.current.dataset.clipMix === hit.clip.id
        ? hoveredMix.current
        : (root?.querySelector<HTMLElement>(
            `[data-clip-mix="${CSS.escape(hit.clip.id)}"]`,
          ) ?? null);
    if (mix !== hoveredMix.current) {
      hoveredMix.current?.removeAttribute("data-hover");
      hoveredMix.current = mix || null;
      hoveredMix.current?.setAttribute("data-hover", "");
    }
    const intent = intentFor(tool, timeline, hit);
    const eligible = canStart(tool, hit, intent, pos) ? intent : null;
    // The pointer and an empty lane keep the default cursor.
    const cursor =
      !eligible || eligible.kind === "move" || eligible.kind === "marquee"
        ? undefined
        : cursorForIntent(eligible);
    if (root && root.dataset.cursor !== cursor) {
      if (cursor) root.dataset.cursor = cursor;
      else delete root.dataset.cursor;
    }
    if (eligible?.kind !== "blade" || !hit) {
      mark(bladeLine.current, null);
      mark(snapLine.current, null);
      return;
    }
    const frame = playhead();
    const { beats } = latest.current;
    if (
      hoverTargets.current?.timeline !== timeline ||
      hoverTargets.current.playhead !== frame ||
      hoverTargets.current.beats !== beats
    )
      hoverTargets.current = {
        timeline,
        playhead: frame,
        beats,
        frames: snapTargets(
          timeline,
          frame,
          undefined,
          undefined,
          undefined,
          undefined,
          beats,
        ),
      };
    const cut = bladePreview(
      timeline,
      hit.clip,
      exactFrameAt(pos.clientX),
      hoverTargets.current.frames,
      reach(pos.toggle),
    );
    mark(
      bladeLine.current,
      cut.valid ? (cut.at ?? null) : null,
      rowOf(hit.clip.track),
    );
    mark(snapLine.current, cut.snap?.frame ?? null);
  }

  function hover(event: PointerEvent) {
    hoverSuppressed.current = false;
    const pos = {
      clientX: event.clientX,
      clientY: event.clientY,
      shiftKey: event.shiftKey,
      toggle: event.ctrlKey || event.metaKey,
    };
    lastPointer.current = pos;
    const hit = hitAt(event);
    latest.current.lanes.current?.toggleAttribute(
      "data-under-transition",
      !!hit &&
        event.target instanceof Element &&
        !!event.target.closest("[data-transition]"),
    );
    applyHover(hit, pos, event.target);
  }

  function rehover() {
    if (gesture.current.phase !== "idle") return;
    const root = latest.current.lanes.current;
    if (!root?.isConnected) return;
    const pos = lastPointer.current;
    if (!pos) {
      clearHover();
      return;
    }
    const bounds = latest.current.viewport.current?.bounds() ?? null;
    if (
      bounds &&
      (pos.clientX < bounds.lanes.left ||
        pos.clientX >= bounds.scroller.right ||
        pos.clientY < bounds.lanes.top ||
        pos.clientY >= bounds.scroller.bottom)
    ) {
      clearHover();
      return;
    }
    applyHover(
      hitAtPoint(pos.clientX, pos.clientY),
      pos,
      undefined,
      !hoverSuppressed.current,
    );
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || gesture.current.phase !== "idle") return;
    lastPointer.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      shiftKey: event.shiftKey,
      toggle: event.ctrlKey || event.metaKey,
    };
    const {
      tool,
      timeline,
      rows,
      selection,
      onSelect,
      onGesture,
      playhead,
      linkedSelection,
    } = latest.current;
    const hit = hitAt(event);
    const point = local(event.clientX, event.clientY);
    hoverSuppressed.current = true;
    hoverClip(null);
    const toggle = event.ctrlKey || event.metaKey;
    const onLine =
      tool === "pointer" &&
      (hit?.mix === "gain" || typeof hit?.mix === "object") &&
      intentFor(tool, timeline, hit) !== null;
    if (onLine && toggle) return editPoint(hit!, event.clientX);
    const onSpeed =
      tool === "pointer" &&
      hit?.speed !== undefined &&
      intentFor(tool, timeline, hit) !== null;
    if (onSpeed && (toggle || event.altKey))
      return editSpeedPoint(hit!, event.clientX);
    // Alt still drags a clip without its partners; only an Alt-click edits points.
    pointClick.current =
      onLine && event.altKey ? { hit: hit!, x: event.clientX } : null;
    const intent = intentFor(
      tool,
      timeline,
      hit,
      event.altKey || !linkedSelection,
    );
    // A press on a selected clip keeps the selection, so several clips drag as one, their gain
    // and fades included.
    const keep =
      hit !== null &&
      (intent?.kind === "move" ||
        intent?.kind === "gain" ||
        intent?.kind === "fade" ||
        intent?.kind === "speedLine") &&
      !toggle &&
      (!event.shiftKey || fine(intent)) &&
      !event.altKey &&
      selection.ids.has(hit.clip.id);
    let selected = selection;
    if (hit && tool !== "blade") {
      if (intent?.kind === "roll")
        selected = {
          ids: new Set([intent.left, intent.right]),
          anchor: hit.clip.id,
        };
      else if (!keep)
        selected = clickSelection(
          timeline,
          rows.map((row) => row.track.index),
          selection,
          hit.clip.id,
          {
            toggle,
            range: event.shiftKey && !fine(intent),
            alone: event.altKey,
          },
          linkedSelection,
        );
      else if (selection.keyframes)
        selected = { ids: selection.ids, anchor: selection.anchor };
      if (selected !== selection) onSelect(selected);
    }
    // Shift on a gain line is fine adjustment; other modified presses edit the selection.
    if (!canStart(tool, hit, intent, { shiftKey: event.shiftKey, toggle }))
      return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointer.current = {
      x: event.clientX,
      y: event.clientY,
      bypass: toggle,
    };
    gesture.current = step(gesture.current, {
      type: "press",
      intent,
      point,
      at: event.timeStamp,
    }).gesture;
    onGesture(true);
    if (intent.kind === "marquee") {
      const modified = toggle || event.shiftKey;
      marqueeStart.current = {
        selection,
        additive: modified,
        frame: exactFrameAt(event.clientX),
      };
      pressedGap.current = modified ? null : gapAtPointer(event);
      return;
    }
    kept.current =
      keep &&
      !selection.keyframes &&
      (intent.kind === "move" || selection.ids.size > 1)
        ? hit.clip.id
        : null;
    const cursor = cursorForIntent(intent);
    if (
      cursor &&
      cursor !== "move" &&
      event.currentTarget.dataset.cursor !== cursor
    )
      event.currentTarget.dataset.cursor = cursor;
    drag.current = beginDrag(
      timeline,
      intent,
      selected.ids,
      exactFrameAt(event.clientX),
      playhead(),
      latest.current.beats,
    );
    const heldIds =
      intent.kind === "move" || intent.kind === "slide"
        ? drag.current.carried.map((clip) => clip.id)
        : intent.kind === "roll"
          ? [intent.left, intent.right]
          : [intent.clipId];
    const caught = takeSlide(latest.current.lanes.current, heldIds, (ids) =>
      latest.current.bodies.current?.cancelSlide(ids),
    );
    if (caught.size) {
      if (intent.kind === "move") {
        const offset = caught.get(intent.clipId);
        const ppf = view()?.ppf;
        if (offset && ppf)
          drag.current = {
            ...drag.current,
            origin: drag.current.origin - offset.x / ppf,
          };
      }
      holdOffsets(caught);
    }
    if (intent.kind === "gain" && hit)
      holdGain(hit.clip, timeline.fps, event.shiftKey);
    if ((intent.kind === "speed" || intent.kind === "speedLine") && hit) {
      const box = latest.current.lanes.current
        ?.querySelector(
          `[data-clip-speed="${CSS.escape(hit.clip.id)}"] .tl-fade-curve`,
        )
        ?.getBoundingClientRect();
      speedHeld.current = box?.height
        ? {
            travel: 0,
            body: box.height,
            fine: event.shiftKey,
            top: local(0, box.top).y,
            playhead: playhead(),
          }
        : null;
    }
    if (intent.kind === "point" && hit) {
      const curve = curveOf(hit.clip);
      pointBody.current = curve
        ? { top: local(0, curve.top).y, body: curve.height }
        : null;
    }
  }

  /**
   * Alt- or Ctrl-click on a gain line adds a volume point there at the level the line has, so
   * the sound does not change; on a point, it deletes the point. Each is one undo step.
   */
  function editPoint(hit: Hit, clientX: number) {
    const { timeline, onEdit } = latest.current;
    const { clip } = hit;
    const points = volumePoints(clip.automation, timeline.fps) ?? [];
    if (typeof hit.mix === "object") {
      const index = hit.mix.point;
      onEdit("Delete volume point", [
        {
          type: "setClip",
          clipId: clip.id,
          automation: {
            volume: points.filter((_, other) => other !== index),
          },
        },
      ]);
      return;
    }
    const frame = Math.max(
      0,
      Math.min(clip.duration, Math.round(frameAt(clientX) - clip.start)),
    );
    if (points.some((point) => Math.round(point.frame) === frame)) return;
    const lane = volumeLane(clip);
    const gain = lane
      ? volumePointGain(
          sampleAutomationLane(
            lane,
            (frame * timeline.fps.den) / timeline.fps.num,
          ),
        )
      : 1;
    onEdit("Add volume point", [
      {
        type: "setClip",
        clipId: clip.id,
        automation: { volume: [...points, { frame, gain }] },
      },
    ]);
  }

  /**
   * Alt- or Ctrl-click on a speed line adds a point there at the speed the line has, so nothing
   * changes until it is dragged; on a point, it removes the point. Each is one undo step.
   */
  function editSpeedPoint(hit: Hit, clientX: number) {
    const { timeline, onEdit } = latest.current;
    const { clip } = hit;
    const { fps } = timeline;
    const points = (speedPoints(clip, fps) ?? []).map(
      ({ frame, speed, ease }) =>
        ease === "custom" ? { frame, speed } : { frame, speed, ease },
    );
    if (typeof hit.speed === "object") {
      const index = hit.speed.point;
      const rest = points.filter((_, other) => other !== index);
      onEdit(
        "Remove speed point",
        rest.length
          ? [{ type: "setSpeed", clipId: clip.id, points: rest }]
          : [
              {
                type: "setSpeed",
                clipId: clip.id,
                speed: points[index]?.speed ?? 1,
              },
            ],
      );
      return;
    }
    const frame = Math.max(
      0,
      Math.min(clip.duration, Math.round(frameAt(clientX) - clip.start)),
    );
    if (points.some((point) => Math.round(point.frame) === frame)) return;
    const speed = Math.round(speedAtFrame(clip, fps, frame) * 1e4) / 1e4;
    onEdit("Add speed point", [
      {
        type: "setSpeed",
        clipId: clip.id,
        points: [...points, { frame, speed }],
      },
    ]);
  }

  /** The box a clip's gain line is drawn in, on screen. */
  const curveOf = (clip: Clip) =>
    latest.current.lanes.current
      ?.querySelector(`[data-clip-mix="${CSS.escape(clip.id)}"] .tl-fade-curve`)
      ?.getBoundingClientRect();

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const previous = gesture.current;
    if (previous.phase === "idle") return hover(event);
    lastPointer.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      shiftKey: event.shiftKey,
      toggle: event.ctrlKey || event.metaKey,
    };
    const next = movePointer(event);
    if (
      previous.phase === "armed" &&
      previous.intent.kind === "move" &&
      next.phase === "dragging"
    )
      event.currentTarget.dataset.cursor = "move";
    // Moves can arrive faster than frames; the drag is drawn once per frame, from the last.
    pending.current ||= requestAnimationFrame(() => {
      pending.current = 0;
      update();
    });
  }

  /** A clip move over a mixer bus strip offers to route its clips there instead. */
  function aimBus(x: number, y: number) {
    if (drag.current?.intent.kind !== "move") return;
    // With the mixer closed a move never hit-tests outside the lanes.
    busTargets.current ??= document.querySelector("[data-bus-drop]") !== null;
    const target = busTargets.current
      ? (document
          .elementFromPoint(x, y)
          ?.closest<HTMLElement>("[data-bus-drop]") ?? null)
      : null;
    if (target === busDrop.current) return;
    busDrop.current?.removeAttribute("data-drop");
    busDrop.current = target;
    target?.setAttribute("data-drop", "");
  }

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const speed = speedHeld.current;
    if (speed) speed.fine = event.shiftKey;
    if (speed)
      speed.travel +=
        ((pointer.current.y - event.clientY) / speed.body) *
        100 *
        (event.shiftKey ? 0.1 : 1);
    const held = gain.current;
    if (held) {
      // Shift changed: the line is taken up again where it is, at the gain it shows, so it
      // neither jumps nor comes away from the pointer. The drag still undoes to where it began.
      if (held.fine !== event.shiftKey) {
        held.from = gainFromDrag(held);
        held.dy = 0;
        held.fine = event.shiftKey;
      }
      held.dy += event.clientY - pointer.current.y;
    }
    pointer.current = {
      x: event.clientX,
      y: event.clientY,
      bypass: event.ctrlKey || event.metaKey,
    };
    const current = step(gesture.current, {
      type: "move",
      point: local(event.clientX, event.clientY),
    }).gesture;
    gesture.current = current;
    // The pointer can be released before the preview draws its first frame.
    const active = drag.current;
    if (
      active &&
      current.phase === "dragging" &&
      (active.intent.kind === "gain" || active.intent.kind === "speedLine") &&
      current.intent.kind === "move"
    ) {
      drag.current = beginDrag(
        active.timeline,
        current.intent,
        new Set(active.named.map((clip) => clip.id)),
        active.origin,
        latest.current.playhead(),
        latest.current.beats,
      );
      gain.current = null;
      speedHeld.current = null;
      latest.current.lanes.current?.setAttribute("data-cursor", "move");
    }
    aimBus(event.clientX, event.clientY);
    return current;
  }

  function end(type: "release" | "cancel", at = 0) {
    const next = step(
      gesture.current,
      type === "release" ? { type, at } : { type },
    );
    gesture.current = next.gesture;
    if (next.outcome) {
      finish(next.outcome);
      rehover();
    }
  }

  // Esc cancels before any other shortcut hears it. Modifier changes redraw a stationary drag or hover.
  useEffect(() => {
    const cancel = () => end("cancel");
    const key = (event: KeyboardEvent) => {
      const modifier =
        event.key === "Shift" ||
        event.key === "Control" ||
        event.key === "Meta";
      if (lastPointer.current && modifier) {
        lastPointer.current = {
          ...lastPointer.current,
          shiftKey: event.shiftKey,
          toggle: event.ctrlKey || event.metaKey,
        };
      }
      if (gesture.current.phase === "idle") {
        if (lastPointer.current && modifier) rehover();
        return;
      }
      if (event.key === "Escape" && event.type === "keydown") {
        event.preventDefault();
        event.stopPropagation();
        if (lastPointer.current) {
          lastPointer.current = {
            ...lastPointer.current,
            shiftKey: event.shiftKey,
            toggle: event.ctrlKey || event.metaKey,
          };
        }
        end("cancel");
        return;
      }
      pointer.current.bypass = event.ctrlKey || event.metaKey;
      update();
    };
    document.addEventListener("keydown", key, true);
    document.addEventListener("keyup", key, true);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("keyup", key, true);
      window.removeEventListener("blur", cancel);
      end("cancel");
      disconnectClipDom();
    };
  }, []);
  // The readout's size, for placing it without reading layout. A new size places it again.
  useEffect(() => {
    snapSettle.current =
      cssMilliseconds(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--duration-tick",
        ),
      ) || 0;
    const label = readout.current;
    if (!label) return;
    const observer = new ResizeObserver(([entry]) => {
      const box = entry?.borderBoxSize[0];
      if (!box) return;
      readoutSize.current = { width: box.inlineSize, height: box.blockSize };
      if (!label.hidden) readoutPlace.current?.();
    });
    observer.observe(label);
    return () => observer.disconnect();
  }, []);
  // Server answers may replace the timeline, but never the gesture's starting point or commands.
  // Also re-applies held offsets when a caught canvas clip is promoted to DOM on pointerdown.
  useLayoutEffect(() => {
    if (gesture.current.phase === "armed" && placed.current.size) {
      holdOffsets(placed.current);
      return;
    }
    drawn.current = "";
    update();
  }, [options.timeline, options.snapping, options.rows, options.canvasClips]);
  // Tool switches, timeline edits, or row changes update the resting cursor without waiting for a move.
  useLayoutEffect(() => {
    if (lastPointer.current) rehover();
  }, [options.tool, options.timeline, options.rows]);

  /** Media over the lanes, as `dropPreview` reads it; null when the drag is not project media. */
  function dropAt(event: DragEvent) {
    const media = mediaDrag();
    if (!media || !event.dataTransfer.types.includes(MEDIA_DRAG_TYPE))
      return null;
    const target = destination(media.kind, event.clientY);
    const { timeline, playhead, rows, newRows, tracks } = latest.current;
    const dragged = placedMedia(
      media,
      timeline.fps,
      latest.current.composition,
    );
    let { row, create } = target;
    let snapping = reach(event.ctrlKey || event.metaKey);
    // The first clip snaps to the start from anywhere, so the video does not open on black.
    let frame = snapping && !timeline.clips.length ? 0 : frameAt(event.clientX);
    // A library transition dropped within 8px of a cut plays over both clips, on the
    // track above: the moment it hides the cut lands there, or its middle.
    const ppf = view()?.ppf;
    const cut =
      media.library?.category === "transitions" && ppf
        ? findTransitionCut(tracks.get(row.track.index), frame, ppf)
        : undefined;
    if (cut !== undefined) {
      const above = rows.find(
        (item) =>
          item.track.kind === "video" &&
          item.track.index === row.track.index + 1,
      );
      row = above ?? newRows.video;
      create = above
        ? []
        : [...rows.map((item) => item.track), row.track].filter(
            (track) =>
              !timeline.tracks.some((item) => item.index === track.index),
          );
      const { library, start = 0 } = media;
      const lead =
        library?.cutAt === undefined
          ? Math.floor(dragged.frames / 2)
          : Math.min(
              dragged.frames,
              Math.max(0, toFrames(library.cutAt - start, timeline.fps)),
            );
      frame = Math.max(0, cut - lead);
      snapping = 0;
    }
    destinationRow.current = create.length ? row : null;
    const mode =
      event.shiftKey && (event.ctrlKey || event.metaKey)
        ? "insert"
        : "overwrite";
    return {
      media: dragged,
      row,
      mode,
      preview: dropPreview(
        timeline,
        dragged,
        row.track,
        frame,
        playhead(),
        snapping,
        create,
        mode,
        latest.current.beats,
      ),
    };
  }

  /** Files from outside over the lanes. A browser gives their types while they are dragged, and their names only once dropped. */
  function filesAt(event: DragEvent): { drop: ImportDrop; row: Row } | null {
    const { dataTransfer } = event;
    if (!hasFiles(dataTransfer) || !useWorkspace.getState().importMedia)
      return null;
    const sound = dataTransfer.files.length
      ? [...dataTransfer.files].every(
          ({ name }) => mediaKind(name)?.kind === "audio",
        )
      : [...dataTransfer.items].every(({ type }) => type.startsWith("audio/"));
    const { timeline, playhead } = latest.current;
    const { row, create } = destination(
      sound ? "audio" : "video",
      event.clientY,
    );
    const command = event.ctrlKey || event.metaKey;
    const snapping = reach(command);
    return {
      row,
      drop: {
        track: row.track,
        create,
        // As for a drag from Media, the first clip snaps to the start from anywhere.
        at:
          snapping && !timeline.clips.length
            ? 0
            : snapDrop(
                timeline,
                frameAt(event.clientX),
                playhead(),
                snapping,
                latest.current.beats,
              ),
        mode: event.shiftKey && command ? "insert" : "overwrite",
      },
    };
  }

  function onFilesOver(
    event: DragEvent,
    { drop, row }: NonNullable<ReturnType<typeof filesAt>>,
  ) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    latest.current.onTrackDrag(true);
    const box = ghost.current;
    if (!box) return;
    const count = event.dataTransfer.items.length;
    box.className = `tl-ghost ${row.track.kind}`;
    box.style.width = `${IMPORT_GHOST_PX}px`;
    box.textContent = `${drop.mode === "insert" ? "Insert" : "Overwrite"}: ${drop.create.length ? `${row.id}: ` : ""}${count === 1 ? "1 file" : `${count} files`}`;
    mark(box, drop.at, row);
    writeReadout(
      drop.mode === "insert"
        ? "Release Ctrl/Cmd+Shift to overwrite"
        : "Ctrl/Cmd+Shift to insert",
    );
    if (readout.current) readout.current.hidden = false;
    placeReadout(local(event.clientX, event.clientY), {
      gap: 14,
      below: 18,
      line: null,
    });
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (hovered.current) hoverClip(null);
    const files = filesAt(event);
    if (files) return onFilesOver(event, files);
    const over = dropAt(event);
    if (!over) return;
    event.preventDefault();
    const { preview: drop, row, media, mode } = over;
    // A refused preview still needs the native drop so the edit can explain why in the header.
    event.dataTransfer.dropEffect = drop ? "copy" : "none";
    const box = ghost.current;
    const ppf = view()?.ppf;
    if (!drop || !row || !box || !ppf) return;
    const key = `${drop.at}:${row.track.index}:${ppf}:${event.shiftKey}:${event.ctrlKey}:${event.metaKey}`;
    if (key === drawn.current) return;
    drawn.current = key;
    render(latest.current.timeline, drop);
    box.className = `tl-ghost ${media.kind}`;
    box.dataset.newTrack = latest.current.rows.some(
      (item) => item.track.index === row.track.index,
    )
      ? "false"
      : "true";
    box.style.width = `${Math.max(1, media.frames * ppf - CLIP_GAP)}px`;
    box.textContent = `${mode === "insert" ? "Insert" : "Overwrite"}: ${box.dataset.newTrack === "true" ? `${row.id}: ` : ""}${mediaName(media.src)}`;
    const hint = readout.current;
    if (hint) {
      if (drop.limit) writeTravel(drop, latest.current.timeline.fps);
      else
        writeReadout(
          mode === "insert"
            ? "Release Ctrl/Cmd+Shift to overwrite"
            : "Ctrl/Cmd+Shift to insert",
        );
      hint.hidden = false;
      placeReadout(local(event.clientX, event.clientY), {
        gap: 14,
        below: 18,
        line: null,
      });
    }
    mark(box, drop.at ?? 0, row);
  }

  // The preview moves clips under the pointer, and each one the drag crosses fires a leave. The
  // lanes and the new-track band above them are one drop area: only a pointer outside both has
  // left, since Chromium sends no dragover to restore the preview until the pointer moves again.
  // A drag that ends anywhere ends the preview.
  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    const lanes = latest.current.lanes.current;
    const band = lanes?.closest(".tl-grid")?.querySelector(".tl-drop-above");
    const inside = [lanes, band].some((area) => {
      const box = area?.getBoundingClientRect();
      return (
        box &&
        event.clientX >= box.left &&
        event.clientX < box.right &&
        event.clientY >= box.top &&
        event.clientY < box.bottom
      );
    });
    const files = hasFiles(event.dataTransfer);
    // A drag from outside has no dragend: leaving for nothing means it was cancelled or left the window.
    if (inside && !(files && !event.relatedTarget)) return;
    clear();
    if (files) latest.current.onTrackDrag(false);
  }
  useEffect(() => {
    const ended = () => clear();
    document.addEventListener("dragend", ended);
    return () => document.removeEventListener("dragend", ended);
  }, []);

  function onDrop(event: DragEvent<HTMLDivElement>) {
    const files = filesAt(event);
    if (files) {
      event.preventDefault();
      clear();
      latest.current.onTrackDrag(false);
      latest.current.onImport(event.dataTransfer.files, files.drop);
      return;
    }
    const drop = dropAt(event)?.preview;
    if (!drop) return;
    event.preventDefault();
    const dragged = mediaDrag();
    const library = dragged?.library;
    if (!library) return settle(drop, undefined, dragged?.format);
    // A Library item is not in the project yet: the server copies its files and places it where
    // the preview showed, in one undo step.
    const insert = drop.commands.find((command) => command.type === "insert");
    clear();
    if (insert?.type === "insert")
      void addFromLibrary(library, {
        track: insert.track,
        at: insert.at,
        mode: insert.mode === "insert" ? "insert" : "overwrite",
        // A part marked in the source viewer is shorter than the item.
        ...(insert.clip.kind === "composition" && {
          duration: insert.clip.duration,
        }),
        // From the source viewer's In mark, the clip plays the item from there.
        ...(dragged.start && {
          start: toFrames(dragged.start, latest.current.timeline.fps),
        }),
      });
  }

  return {
    moving,
    handlers: {
      onPointerDownCapture: (event: PointerEvent<HTMLDivElement>) => {
        if (
          event.button !== 0 ||
          !(event.target instanceof Element) ||
          !event.target.closest("[data-transition]") ||
          !hitAt(event)
        )
          return;
        event.stopPropagation();
        onPointerDown(event);
      },
      onPointerDown,
      onPointerMove,
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
        lastPointer.current = {
          clientX: event.clientX,
          clientY: event.clientY,
          shiftKey: event.shiftKey,
          toggle: event.ctrlKey || event.metaKey,
        };
        if (gesture.current.phase === "idle") return;
        const current = movePointer(event);
        if (current.phase === "dragging" && current.intent.kind === "marquee")
          drawMarquee();
        end("release", event.timeStamp);
      },
      onPointerCancel: () => end("cancel"),
      onLostPointerCapture: () => end("cancel"),
      onPointerLeave: () => {
        lastPointer.current = null;
        if (gesture.current.phase === "idle") clearHover();
      },
      // A browser takes the answer for a newly entered element from this event, not the next move.
      onDragEnter: onDragOver,
      onDragOver,
      onDragLeave,
      onDrop,
    },
    names,
    marks: {
      snapLine,
      bladeLine,
      ghost,
      readout,
      marquee,
      pieces,
      hoverBox,
      hoverTag,
    },
    hitAt,
    menuHitAt,
    gapAtPointer,
    resizeMix(row: HTMLElement, height: number) {
      const { clips, fps } = latest.current.timeline;
      for (const mix of row.querySelectorAll<HTMLElement>(
        "[data-clip-mix][data-envelope]",
      )) {
        const clip = clipsById(clips).get(mix.dataset.clipMix!);
        if (clip) drawClipMix(mix, clip, fps, height);
      }
    },
    /** The view scrolled or zoomed: a drag or resting hover is updated from where the pointer is. */
    refresh(state = view()) {
      if (state) names.refresh(state);
      if (gesture.current.phase === "idle") {
        rehover();
        return;
      }
      if (drag.current?.intent.kind === "move" && drag.current !== moving)
        setMoving(drag.current);
      if (hovered.current)
        hoverClip(
          clipsById(latest.current.timeline.clips).get(hovered.current) ?? null,
        );
      drawn.current = "";
      update();
    },
  };
}
