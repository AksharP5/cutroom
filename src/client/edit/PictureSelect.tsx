import { useEffect, useLayoutEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { NO_CLIP } from "../../shared/preview";
import type {
  PictureBox,
  PictureHit,
  PicturePlane,
} from "../../shared/preview";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import { SNAP_PX } from "../timeline/gesture";
import { isWholePath, movePath } from "../timeline/keyframeGroup";
import {
  clickSelection,
  emptySelection,
  keyframeKey,
} from "../timeline/selection";
import { showToast, useWorkspace } from "../workspace";
import { sameValue } from "./anchors";
import { inspectorSubject, selectedGroup } from "./inspector/fields";
import {
  CORNERS,
  boxAround,
  contains,
  cornerAt,
  dragCorner,
  dragOffset,
  holdOpposite,
  isUpright,
  pickHit,
  planeOf,
  snapLines,
  snapTurn,
  takePath,
  turnBetween,
} from "./pictureDrag";
import type { Corner } from "./pictureDrag";
import { valueAt } from "../../shared/timeline/keyframes";
import {
  cancelPlacement,
  cancelPositions,
  commitKeyframe,
  commitPlacement,
  commitPositions,
  draftPlacement,
  draftPositions,
  isKeyed,
} from "./inspector/Keyframes";
import type { Placement } from "./inspector/Keyframes";
import {
  commitKeyframePreview,
  commitPositionPreview,
  followClips,
  hitPicture,
  watchPicture,
  pictureBox,
  shownClips,
  usePictureMove,
  usePictureTransform,
  usePositionWarning,
  useTextEdit,
} from "./preview";
import { selectKeyframes } from "./keyframeKeys";
import { MotionPath, pathOrigin } from "./MotionPath";
import { selectPart } from "./parts";
import { openHost } from "./compositions";
import { openClipMenu } from "./openClipMenu";
import { showHudAction } from "./hud";
import {
  disarmRecordMove,
  recordMoveCommand,
  startTake,
  TAKE_REACH,
  useRecordMove,
} from "./recordMove";
import type { Take } from "./recordMove";
import { editTimeline, useTimeline } from "./timeline";
import { transport, useTransport } from "./transport";

/** Travel before a press becomes a drag, as on the timeline. */
const DRAG_PX = 3;
const ARROWS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

interface Offset {
  x: number;
  y: number;
}

const covers = (box: PictureBox, frame: { width: number; height: number }) =>
  box.width >= frame.width - 1 && box.height >= frame.height - 1;

/**
 * The preview only knows elements; the timeline says which are clips that can be picked. An
 * adjustment layer covers the whole frame, so a press goes to the picture under it. So does one
 * outside every clip, such as a grain or a vignette, while there is a clip under it.
 */
const pickable = (
  timeline: Timeline,
  hits: readonly PictureHit[],
  frame: { width: number; height: number },
) =>
  hits.filter((hit, index) => {
    if (hit.clipId === NO_CLIP)
      return (
        !covers(hit.box, frame) ||
        !hits
          .slice(index)
          .some(({ clipId, painted }) => painted && clipId !== NO_CLIP)
      );
    const found = timeline.clips.find((item) => item.id === hit.clipId);
    return (
      found &&
      !isAudioKind(found.kind) &&
      !found.adjustment &&
      !timeline.tracks.find((track) => track.index === found.track)?.locked
    );
  });

/** The outline's edges, each from one corner to the next: top, bottom, left and right. */
const EDGES = [
  ["nw", "ne"],
  ["sw", "se"],
  ["nw", "sw"],
  ["ne", "se"],
] as const satisfies readonly (readonly [Corner, Corner])[];
const CORNER_NAMES = ["nw", "ne", "sw", "se"] as const;
const RESIZE = ["ew", "nwse", "ns", "nesw"] as const;
/** How far inside the picture a corner's handles wait while the corner itself is out of view. */
const HANDLE_INSET = 12;

/**
 * Places an outline around a clip: one-pixel edges stretched by transform, so nothing lays out as
 * the box follows playback. They sit just outside the clip and never cover its own pixels.
 */
function placeOutline(element: HTMLElement, box: PictureBox, scale: Offset) {
  const marks = element.children as HTMLCollectionOf<HTMLElement>;
  const plane = planeOf(box);
  if (!isUpright(plane)) {
    [2, 1].forEach((outside, ring) => {
      const corner = outlineCorners(plane, scale, outside);
      EDGES.forEach(([from, to], edge) => {
        const start = corner[from];
        const x = corner[to].x - start.x;
        const y = corner[to].y - start.y;
        marks[ring * 4 + edge]!.style.transform =
          `translate(${start.x}px, ${start.y}px) rotate(${Math.atan2(y, x)}rad) scaleX(${Math.hypot(x, y)})`;
      });
    });
    return;
  }
  const left = Math.round(box.x * scale.x);
  const top = Math.round(box.y * scale.y);
  const width = Math.max(1, Math.round((box.x + box.width) * scale.x) - left);
  const height = Math.max(1, Math.round((box.y + box.height) * scale.y) - top);
  const place = (at: number, l: number, t: number, w: number, h: number) => {
    marks[at]!.style.transform = `translate(${l}px, ${t}px) scaleX(${w})`;
    marks[at + 1]!.style.transform =
      `translate(${l}px, ${t + h - 1}px) scaleX(${w})`;
    marks[at + 2]!.style.transform = `translate(${l}px, ${t}px) scaleY(${h})`;
    marks[at + 3]!.style.transform =
      `translate(${l + w - 1}px, ${t}px) scaleY(${h})`;
  };
  place(0, left - 2, top - 2, width + 4, height + 4);
  place(4, left - 1, top - 1, width + 2, height + 2);
}

/** A clip's corners on the stage, in screen pixels, `outside` it by that many. */
function outlineCorners(plane: PicturePlane, scale: Offset, outside: number) {
  const [a, b, c, d] = plane.matrix;
  const across = Math.hypot(a * scale.x, b * scale.y) || 1;
  const down = Math.hypot(c * scale.x, d * scale.y) || 1;
  const place = (name: Corner) => {
    const at = cornerAt(plane, name);
    const x = (CORNERS[name].x * outside) / across;
    const y = (CORNERS[name].y * outside) / down;
    return {
      x: (at.x + a * x + c * y) * scale.x,
      y: (at.y + b * x + d * y) * scale.y,
    };
  };
  return {
    nw: place("nw"),
    ne: place("ne"),
    sw: place("sw"),
    se: place("se"),
  } satisfies Record<Corner, Offset>;
}

/**
 * Places the corner handles and the turning zones round them. A corner out of view leaves its
 * handles at the nearest edge of the picture, where the clip still shows.
 */
function placeHandles(
  element: HTMLElement,
  box: PictureBox,
  scale: Offset,
  stage: { left: number; top: number; right: number; bottom: number },
  /** The picture's size, in screen pixels. */
  frame: { width: number; height: number },
) {
  const plane = planeOf(box);
  const [a, b] = plane.matrix;
  const turn = Math.atan2(b * scale.y, a * scale.x);
  const corners = outlineCorners(plane, scale, 0);
  const small =
    Math.min(
      Math.hypot(corners.ne.x - corners.nw.x, corners.ne.y - corners.nw.y),
      Math.hypot(corners.sw.x - corners.nw.x, corners.sw.y - corners.nw.y),
    ) < 32;
  element.toggleAttribute("data-small", small);
  for (const name of CORNER_NAMES) {
    const at = corners[name];
    let { x, y } = at;
    if (
      x < stage.left - 1 ||
      x > stage.right + 1 ||
      y < stage.top - 1 ||
      y > stage.bottom + 1
    ) {
      const near = {
        x: Math.min(
          Math.min(stage.right, frame.width) - HANDLE_INSET,
          Math.max(Math.max(stage.left, 0) + HANDLE_INSET, x),
        ),
        y: Math.min(
          Math.min(stage.bottom, frame.height) - HANDLE_INSET,
          Math.max(Math.max(stage.top, 0) + HANDLE_INSET, y),
        ),
      };
      // Just inside, since a corner out of view one way only lands on the clip's own edge.
      const inside = {
        x: (near.x + Math.sign(plane.x * scale.x - near.x)) / scale.x,
        y: (near.y + Math.sign(plane.y * scale.y - near.y)) / scale.y,
      };
      if (contains(box, inside)) ({ x, y } = near);
    }
    const direction = Math.atan2(CORNERS[name].y, CORNERS[name].x) + turn;
    const cursor =
      RESIZE[((Math.round((direction * 4) / Math.PI) % 4) + 4) % 4]!;
    for (const handle of element.querySelectorAll<HTMLElement>(
      `[data-corner="${name}"]`,
    )) {
      handle.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) rotate(${turn}rad)`;
      if (!handle.hasAttribute("data-turn"))
        handle.style.cursor = `${cursor}-resize`;
    }
  }
}

/** The clip-local frame under the playhead, held inside the clip: where a keyframed edit lands. */
const playheadIn = (clip: Clip) =>
  Math.max(
    0,
    Math.min(clip.duration - 1, useTransport.getState().frame - clip.start),
  );

const pathSelected = (clip: Clip) => {
  const { keyframes } = useTimeline.getState().selection;
  return keyframes?.clip === clip.id && isWholePath(clip, keyframes.keys);
};

/** One Position change in flight: where each clip was and where the gesture has put it. */
interface Move {
  timeline: Timeline;
  /** The clip that was grabbed, then any others selected with it, which move by the same step. */
  clips: [Placed, ...Placed[]];
  /** Every Position keyframe is selected, so the whole path moves. */
  path: boolean;
}
interface Placed {
  clip: Clip;
  from: Offset;
  to: Offset;
}

const moveOf = (
  timeline: Timeline,
  [grabbed, ...others]: readonly [Clip, ...Clip[]],
): Move => {
  const place = (clip: Clip) => {
    const from = valueAt(clip, "position", playheadIn(clip));
    return { clip, from, to: from };
  };
  return {
    timeline,
    clips: [place(grabbed), ...others.map(place)],
    path: !others.length && pathSelected(grabbed),
  };
};

/** The pointer at rest over the picture, and what the preview says lies under it. */
interface Hover {
  over: boolean;
  /** Composition pixels. */
  x: number;
  y: number;
  cycle: boolean;
  /** The one question in flight. A press at the same point takes its answer. */
  pending: { x: number; y: number; hits: Promise<PictureHit[]> } | null;
  hits: readonly PictureHit[] | null;
}

/** A handle held down: a corner scales the clip, and the zone outside one turns it. */
interface Shaping {
  pointerId: number;
  kind: "scale" | "turn";
  corner: Corner;
  timeline: Timeline;
  clip: Clip;
  plane: PicturePlane;
  /** Where the pointer was pressed and is now, in composition pixels. */
  press: Offset;
  pointer: Offset;
  /** Degrees the pointer has gone round the clip's centre, past a whole turn too. */
  turned: number;
  keys: { shift: boolean; alt: boolean; bypass: boolean };
  /** The other clips drawn on the picture, once the preview says where. */
  others: PictureBox[];
  from: Placement;
  to: Placement;
}

const heldKeys = (event: {
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}) => ({
  shift: event.shiftKey,
  alt: event.altKey,
  bypass: event.ctrlKey || event.metaKey,
});

interface Press {
  pointerId: number;
  timeline: Timeline;
  composition: string;
  stoppedFrame: number | null;
  /** Where it landed, in screen and composition pixels. */
  client: Offset;
  at: Offset;
  cycle: boolean;
  toggle: boolean;
  /** The point of the selected clip's path that was pressed, and where it lies. */
  point: { clip: Clip; frame: number; box: PictureBox } | null;
  /** Null until the preview answers what lies under the press. */
  hits: PictureHit[] | null;
  latest: {
    client: Offset;
    /** Page time of the event. */
    at: number;
    axis: boolean;
    bypass: boolean;
  };
  /** Pointer-up can leave this press waiting for its hit reply. */
  released: boolean;
  drag:
    | (Move & {
        box: PictureBox | null;
        /** The other clips drawn on the picture, once the preview says where. */
        others: PictureBox[];
        /** Set while the drag records a move. */
        take: Take | null;
      })
    | null;
  /** A drag that began over nothing, or on a locked track, moves nothing. */
  idle: boolean;
}

/**
 * Selection on the picture. The selected clip's box is outlined wherever playback takes it; a
 * click selects what is drawn under it, a drag moves the clip's Position, and arrow keys nudge
 * it while the picture has focus. Moves are drafts in the preview until they commit one edit,
 * the same path as the inspector's Position fields.
 */
export function PictureSelect({
  projectId,
  box,
  frame,
  scale,
  stage,
  active,
  onToggleFullscreen,
}: {
  projectId: string;
  /** The picture's place on the stage, in screen pixels. */
  box: { left: number; top: number; width: number; height: number };
  /** The composition's size in its own pixels. */
  frame: { width: number; height: number };
  /** Screen pixels per composition pixel. */
  scale: Offset;
  /** The part of the stage handles can be pressed in, in screen pixels. */
  stage: { width: number; height: number };
  /** Only the Select tool takes presses and keys; the outline shows with every tool. */
  active: boolean;
  onToggleFullscreen?: () => void;
}) {
  const view = useTimeline((state) => state.view);
  const selection = useTimeline((state) => state.selection);
  const subject = view
    ? (inspectorSubject(view.timeline, selection)?.clip ?? null)
    : null;
  const clip = subject && !isAudioKind(subject.kind) ? subject : null;
  const part =
    selection.part && selection.part.clip === (clip?.id ?? NO_CLIP)
      ? selection.part.id
      : null;
  const locked = Boolean(
    clip &&
    view?.timeline.tracks.find((track) => track.index === clip.track)?.locked,
  );
  const armed = useRecordMove((state) => state.clipId);
  const recording = useRecordMove((state) => state.recording);
  /** Only a clip whose Transform fields can be edited has handles. */
  const shapeable =
    active &&
    !armed &&
    clip !== null &&
    part === null &&
    !locked &&
    !clip.adjustment &&
    !clip.scene &&
    !clip.sceneSteps &&
    !clip.sourceRestrictions?.transform;
  /** Several clips selected at once move together. */
  const group = useTransport(
    useShallow((state) =>
      view ? selectedGroup(view.timeline, selection, state.frame) : [],
    ),
  );
  const latest = useRef({
    projectId,
    frame,
    scale,
    clip,
    group,
    locked,
    active,
  });
  latest.current = { projectId, frame, scale, clip, group, locked, active };
  const visible = useRef({ left: 0, top: 0, right: 0, bottom: 0 });
  visible.current = {
    left: -box.left,
    top: -box.top,
    right: stage.width - box.left,
    bottom: stage.height - box.top,
  };

  const surface = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const groupOutlines = useRef<HTMLDivElement>(null);
  const guides = useRef<HTMLDivElement>(null);
  // Pointer capture retargets dblclick to the surface, so remember handle presses on pointerdown.
  const handlePress = useRef(false);
  const hoverOutline = useRef<HTMLDivElement>(null);
  const press = useRef<Press | null>(null);
  const menuRequest = useRef(0);
  const hover = useRef<Hover>({
    over: false,
    x: 0,
    y: 0,
    cycle: false,
    pending: null,
    hits: null,
  });
  const nudge = useRef<(Move & { keys: Set<string> }) | null>(null);
  const shaping = useRef<Shaping | null>(null);

  const draw = () => {
    const element = outline.current;
    if (!element) return;
    const shown = pictureBox.current();
    const { frame, scale } = latest.current;
    for (const member of (groupOutlines.current?.children ??
      []) as HTMLCollectionOf<HTMLElement>) {
      const box = pictureBox.followed(member.dataset.outlined!);
      member.hidden = !box;
      if (box) placeOutline(member, box, scale);
    }
    // A picture hit publishes before React renders the new selection. Read the same store now
    // so the outline can join that paint rather than waiting for the inspector to render.
    const { view, selection } = useTimeline.getState();
    const clip = view ? inspectorSubject(view.timeline, selection)?.clip : null;
    const box =
      shown?.clipId === (clip?.id ?? selection.part?.clip) &&
      shown?.part === (selection.part?.id ?? null)
        ? shown.box
        : null;
    element.hidden = !box;
    if (!box || !shown) return;
    element.dataset.outlined = shown.clipId;
    placeOutline(element, box, scale);
    placeHandles(element, box, scale, visible.current, {
      width: frame.width * scale.x,
      height: frame.height * scale.y,
    });
  };

  /** The selected clip among those under the pointer, which a press takes ahead of the rest. */
  const selectedUnder = (hits: readonly PictureHit[]) => {
    const { clip, group } = latest.current;
    if (clip) return clip.id;
    const selected = new Set(group.map(({ id }) => id));
    return hits.find(({ clipId }) => selected.has(clipId))?.clipId ?? null;
  };
  /** What a press there acts on, given what is selected. */
  const pick = (
    timeline: Timeline,
    hits: readonly PictureHit[],
    cycle: boolean,
  ) => {
    const found = pickable(timeline, hits, latest.current.frame);
    return pickHit(
      found,
      selectedUnder(found),
      cycle,
      useTimeline.getState().selection.part?.id,
    );
  };
  /** What a press at the resting pointer would act on, or null. */
  const hovered = () => {
    const { over, hits, cycle } = hover.current;
    const { view } = useTimeline.getState();
    if (!latest.current.active || !over || !hits || !view) return null;
    return pick(view.timeline, hits, cycle);
  };
  /** Outlines that clip or part, unless the selection's outline already marks it. */
  const drawHover = () => {
    const element = hoverOutline.current;
    if (!element) return;
    const hit = hovered();
    const { view, selection } = useTimeline.getState();
    const selected =
      selection.part?.clip === NO_CLIP
        ? NO_CLIP
        : view
          ? inspectorSubject(view.timeline, selection)?.clip?.id
          : null;
    // Inside a clip, the pointer is over its parts instead.
    const target =
      hit?.clipId !== selected
        ? latest.current.group.some(({ id }) => id === hit?.clipId)
          ? null
          : hit
        : selection.part && hit?.part?.id !== selection.part.id
          ? hit?.part
          : null;
    element.hidden = !target;
    if (!hit || !target) return;
    element.dataset.outlined = hit.clipId;
    placeOutline(element, target.box, latest.current.scale);
  };
  /** The move cursor says a drag from here moves a clip: the selected one, or the one outlined. */
  const aim = () => {
    const element = surface.current;
    if (
      !element ||
      shaping.current ||
      (press.current && !press.current.released)
    )
      return;
    const shown = pictureBox.current();
    const { clip, locked } = latest.current;
    const { part } = useTimeline.getState().selection;
    // The selected clip's box is already known; any other clip waits for the preview's answer.
    const selected =
      !locked &&
      !part &&
      shown?.box &&
      shown.clipId === clip?.id &&
      contains(shown.box, hover.current);
    const hit = hovered();
    element.style.cursor =
      selected ||
      (hit && hit.clipId !== NO_CLIP && !(part && hit.clipId === clip?.id))
        ? "move"
        : "";
  };
  /** The picture under a resting pointer changed, or a press took over: its answer is stale. */
  const dropHover = () => {
    hover.current.hits = null;
    hover.current.pending = null;
    if (hoverOutline.current) hoverOutline.current.hidden = true;
    aim();
  };
  /** One probe in flight at a time; a pointer that moved on is asked about again. */
  const probe = () => {
    const state = hover.current;
    if (!state.over || state.pending) return;
    const pending = {
      x: state.x,
      y: state.y,
      hits: hitPicture(state.x, state.y),
    };
    state.pending = pending;
    const answer = (hits: PictureHit[] | null) => {
      if (state.pending !== pending) return;
      state.pending = null;
      state.hits = hits;
      drawHover();
      aim();
      if (state.x !== pending.x || state.y !== pending.y) probe();
    };
    void pending.hits.then(answer, () => answer(null));
  };
  useLayoutEffect(() => {
    draw();
    drawHover();
    return pictureBox.subscribe(draw);
  }, [
    clip?.id,
    group,
    part,
    scale.x,
    scale.y,
    box.left,
    box.top,
    stage.width,
    stage.height,
  ]);
  useEffect(() => {
    if (!group.length) return;
    followClips(group.map(({ id }) => id));
    return () => followClips([]);
  }, [group.map(({ id }) => id).join("\n")]);
  // A box found under the pointer is only good for the frame and the edit it was found in.
  useEffect(() => dropHover, [view, frame]);
  useEffect(
    () =>
      watchPicture(() => {
        dropHover();
        if (press.current?.hits && !press.current.drag) end(true);
      }),
    [],
  );
  useEffect(
    () =>
      useTransport.subscribe((state, before) => {
        if (state.frame !== before.frame || state.state !== before.state)
          dropHover();
      }),
    [],
  );

  const showGuides = (lines: { x: number | null; y: number | null } | null) => {
    const [vertical, horizontal] = [
      ...(guides.current?.children ?? []),
    ] as HTMLElement[];
    if (!vertical || !horizontal) return;
    const { frame, scale } = latest.current;
    const x = lines?.x ?? null;
    const y = lines?.y ?? null;
    vertical.hidden = x === null;
    horizontal.hidden = y === null;
    // A line on the far edge still draws inside the picture.
    if (x !== null)
      vertical.style.transform = `translateX(${Math.min(Math.round(x * scale.x), Math.round(frame.width * scale.x) - 1)}px)`;
    if (y !== null)
      horizontal.style.transform = `translateY(${Math.min(Math.round(y * scale.y), Math.round(frame.height * scale.y) - 1)}px)`;
  };

  /** A grab hands the arrow keys to the picture. The handles say so; no focus ring is needed. */
  const grab = () => {
    const element = surface.current;
    if (!element) return;
    element.dataset.grabbed = "";
    element.focus({ preventScroll: true });
  };
  /** The picture follows through the preview's draft path; the inspector shows the numbers. */
  const show = ({ clips }: Move) => {
    draftPositions(clips);
    const [{ clip, to }] = clips;
    usePictureMove.setState({ move: { clipId: clip.id, ...to } });
  };
  const restore = ({ clips }: Move) => {
    cancelPositions(clips);
    usePictureMove.setState({ move: null });
  };
  /** Release and key-up both end here: one command, so one undo step. */
  const commit = (move: Move) => {
    const [{ clip, from, to }] = move.clips;
    if (to.x === from.x && to.y === from.y) {
      restore(move);
      return;
    }
    const { projectId } = latest.current;
    // The timeline already shows the edit, so the fields go straight to the new value.
    usePictureMove.setState({ move: null });
    if (move.path) {
      void commitKeyframePreview(() =>
        editTimeline(
          projectId,
          { name: "Move path" },
          () => movePath(clip, { x: to.x - from.x, y: to.y - from.y }),
          move.timeline,
        ),
      );
      return;
    }
    if (move.clips.length > 1) {
      commitPositions(
        projectId,
        move.timeline,
        move.clips.map(({ clip, to }) => ({
          clip,
          to,
          local: playheadIn(clip),
        })),
      );
      return;
    }
    // A keyframed position saves as the keyframe at the playhead.
    if (isKeyed(clip, "position")) {
      void commitKeyframe(projectId, clip, "position", playheadIn(clip), to);
      return;
    }
    void commitPositionPreview(() =>
      editTimeline(
        projectId,
        "Edit position",
        () => [{ type: "setClip", clipId: clip.id, x: to.x, y: to.y }],
        move.timeline,
      ),
    );
  };

  const guidesFor = (others: PictureBox[]) =>
    snapLines(latest.current.frame, useWorkspace.getState(), others);
  /** A handle drag draws through the same drafts as the inspector's fields. */
  const shape = (current: Shaping) => {
    const { from, clip, plane, corner, keys } = current;
    // An overridden Position moves the picture by some other amount than the offset.
    const snapping =
      useTimeline.getState().snapping &&
      !keys.bypass &&
      !usePositionWarning.getState().warning;
    if (current.kind === "turn")
      current.to = {
        ...from,
        rotation: current.turned
          ? snapTurn(from.rotation + current.turned, keys.shift, snapping)
          : from.rotation,
      };
    else {
      const { by, guides } = dragCorner(
        plane,
        corner,
        {
          x: current.pointer.x - current.press.x,
          y: current.pointer.y - current.press.y,
        },
        {
          free: keys.shift,
          opposite: keys.alt,
          lines: guidesFor(current.others),
          reach: snapping ? SNAP_PX / latest.current.scale.x : 0,
        },
      );
      // An edge held to a line needs the finer step, or rounding lands it beside the line.
      const places = guides.x === null && guides.y === null ? 3 : 5;
      const sized = (from: number, by: number) =>
        Math.min(100, Math.max(0.01, Number((from * by).toFixed(places))));
      const scale = {
        x: sized(from.scale.x, by.x),
        y: sized(from.scale.y, by.y),
      };
      const moved = keys.alt
        ? holdOpposite(plane, corner, {
            x: scale.x / from.scale.x,
            y: scale.y / from.scale.y,
          })
        : { x: 0, y: 0 };
      current.to = {
        ...from,
        scale,
        position: {
          x: Number((from.position.x + moved.x).toFixed(2)),
          y: Number((from.position.y + moved.y).toFixed(2)),
        },
      };
      showGuides(guides);
    }
    draftPlacement(clip, current.to);
    const { scale, rotation, position } = current.to;
    usePictureTransform.setState({
      draft: { clipId: clip.id, scale, rotation },
    });
    usePictureMove.setState({ move: { clipId: clip.id, ...position } });
  };
  /** Release saves one edit, so one undo step; Esc or a lost pointer puts the clip back. */
  const endShape = (cancel: boolean) => {
    const current = shaping.current;
    shaping.current = null;
    if (!current) return;
    const { kind, timeline, clip, from, to } = current;
    useWorkspace.setState({ gesture: false });
    usePictureTransform.setState({ draft: null });
    usePictureMove.setState({ move: null });
    showGuides(null);
    aim();
    if (cancel) return cancelPlacement(clip);
    commitPlacement(
      latest.current.projectId,
      kind === "turn" ? "Edit rotation" : "Edit scale",
      timeline,
      clip,
      playheadIn(clip),
      from,
      to,
    );
  };

  const select = (hit: PictureHit | null, toggle: boolean) => {
    const { view, selection, linkedSelection } = useTimeline.getState();
    // Ctrl on nothing keeps what is selected, as on the timeline.
    if (!view || (!hit && toggle)) return;
    const next = hit
      ? clickSelection(
          view.timeline,
          [],
          selection,
          hit.clipId,
          {
            toggle,
            range: false,
            alone: false,
          },
          linkedSelection,
        )
      : emptySelection;
    useTimeline.setState({ selection: next });
    // The promoted preview just measured this box. Draw it with selection rather than waiting
    // for a second bridge round trip; ordinary observation keeps following it afterward.
    if (hit && inspectorSubject(view.timeline, next)?.clip?.id === hit.clipId)
      pictureBox.publish({ clipId: hit.clipId, part: null, box: hit.box });
  };
  const pickPart = ({ clipId, part, built }: PictureHit) => {
    if (!part) return;
    surface.current?.blur();
    selectPart(clipId, part.id, built);
    pictureBox.publish({ clipId, part: part.id, box: part.box });
  };

  /** Goes to a pressed point's keyframe. A click selects it alone, and a drag keeps it selected. */
  const pickPoint = (
    { clip, frame }: NonNullable<Press["point"]>,
    how: "click" | "add" | "drag",
  ) => {
    const { keyframes } = useTimeline.getState().selection;
    const keys = new Set(keyframes?.clip === clip.id ? keyframes.keys : []);
    const key = keyframeKey("position", frame);
    if (how === "add") {
      if (!keys.delete(key)) keys.add(key);
      selectKeyframes(clip.id, keys);
      return;
    }
    if (how === "click" || !keys.has(key)) selectKeyframes(clip.id, [key]);
    transport.seek(clip.start + frame);
  };

  /** Runs on every pointer event and when the preview answers, whichever comes last. */
  const act = (current: Press) => {
    if (
      press.current !== current ||
      !latest.current.active ||
      !current.hits ||
      current.idle
    )
      return;
    const { scale, clip } = latest.current;
    if (!current.drag) {
      const { client } = current.latest;
      const moved =
        Math.hypot(client.x - current.client.x, client.y - current.client.y) >=
        DRAG_PX;
      if (!moved && !current.released) return;
      const { view } = useTimeline.getState();
      const transport = useTransport.getState();
      // Compare what the timeline contains, not its revision: a confirmed Undo or a refresh
      // brings a new revision with the clips the press already saw.
      if (
        view?.composition !== current.composition ||
        (current.stoppedFrame !== null &&
          (transport.frame !== current.stoppedFrame ||
            transport.state.kind !== "stopped")) ||
        !sameValue(view.timeline, current.timeline)
      ) {
        end(true);
        return;
      }
      const { point } = current;
      const armed = useRecordMove.getState().clipId;
      // A take moves the clip it was readied for, whatever is drawn over it.
      const hit = point
        ? { clipId: point.clip.id, box: point.box, painted: true }
        : armed
          ? (pickable(view.timeline, current.hits, latest.current.frame).find(
              ({ clipId }) => clipId === armed,
            ) ?? null)
          : pick(view.timeline, current.hits, current.cycle);
      if (armed && (!moved || current.released || !hit)) {
        if (current.released) end(true);
        else current.idle = true;
        return;
      }
      if (!moved) {
        end(false);
        if (point) {
          grab();
          pickPoint(
            point,
            current.toggle || current.latest.axis ? "add" : "click",
          );
          return;
        }
        if (
          hit?.part &&
          (hit.clipId === NO_CLIP ||
            (!current.toggle &&
              useTimeline.getState().selection.part?.clip === hit.clipId))
        ) {
          pickPart(hit);
          return;
        }
        // A click that picks something else, or nothing, leaves the arrows with the playhead.
        // The picture takes them once the selected clip itself is grabbed.
        if (
          hit &&
          hit.clipId === clip?.id &&
          !current.toggle &&
          !useTimeline.getState().selection.part
        )
          grab();
        else surface.current?.blur();
        select(hit, current.toggle);
        return;
      }
      const target = current.timeline.clips.find(
        (item) => item.id === hit?.clipId,
      );
      if (!hit || !target) {
        if (current.released) end(false);
        else current.idle = true;
        surface.current?.blur();
        return;
      }
      if (!armed && useTimeline.getState().selection.part?.clip === target.id) {
        if (current.released) end(false);
        else current.idle = true;
        showToast("Press Esc to move the whole clip.", null, {
          tone: "info",
          transient: true,
        });
        return;
      }
      const { group } = latest.current;
      const grouped = group.some(({ id }) => id === target.id);
      if (point) pickPoint(point, "drag");
      else if (!grouped && target.id !== clip?.id) select(hit, false);
      const moving = new Set(grouped ? group.map(({ id }) => id) : []);
      moving.add(target.id);
      const drag: NonNullable<Press["drag"]> = {
        ...moveOf(current.timeline, [
          target,
          ...current.timeline.clips.filter(
            ({ id }) => id !== target.id && moving.has(id),
          ),
        ]),
        box:
          moving.size > 1
            ? boxAround(
                [...moving].flatMap((id) => pictureBox.followed(id) ?? []),
              )
            : hit.box,
        others: [],
        take: null,
      };
      current.drag = drag;
      if (armed) drag.take = startTake(target, () => end(false));
      // Other clips join the snap lines when the preview answers; the drag never waits for them.
      if (!current.released)
        void shownClips().then(
          (shown) => {
            if (press.current?.drag !== drag) return;
            drag.others = shown.flatMap(({ clipId, box }) =>
              moving.has(clipId) ? [] : [box],
            );
            act(current);
          },
          // A preview replaced mid-drag keeps the frame's own lines.
          () => {},
        );
      grab();
      // Like a timeline drag, this one owns Esc while it lasts.
      if (!current.released) useWorkspace.setState({ gesture: true });
    }
    const { drag, latest: pointer } = current;
    const snapping =
      useTimeline.getState().snapping &&
      !drag.take &&
      !pointer.bypass &&
      // An overridden Position moves the picture by some other amount than the offset.
      !usePositionWarning.getState().warning;
    const { dx, dy, guides } = dragOffset(
      {
        x: (pointer.client.x - current.client.x) / scale.x,
        y: (pointer.client.y - current.client.y) / scale.y,
      },
      {
        axis: pointer.axis,
        box: drag.box,
        lines: guidesFor(drag.others),
        reach: snapping ? SNAP_PX / scale.x : 0,
      },
    );
    // A drag leaves the clip on a whole pixel. An axis it did not move keeps a typed fraction.
    // A path moves by whole pixels instead, since the playhead can rest between two keyframes.
    // So do several clips, which keep their places beside each other.
    const together = drag.path || drag.clips.length > 1;
    const placed = (from: number, by: number) => {
      if (!by) return from;
      return together ? from + Math.round(by) : Math.round(from + by);
    };
    for (const clip of drag.clips)
      clip.to = { x: placed(clip.from.x, dx), y: placed(clip.from.y, dy) };
    drag.take?.placed.push({ ...drag.clips[0].to, at: pointer.at });
    show(drag);
    if (current.released) end(false);
    else showGuides(guides);
  };

  const end = (cancel: boolean): void => {
    const current = press.current;
    press.current = null;
    if (!current) return;
    showGuides(null);
    if (!current.drag) {
      // The press dropped the resting pointer's answer; a still pointer needs it for Alt.
      probe();
      return;
    }
    if (!current.released) useWorkspace.setState({ gesture: false });
    if (current.drag.take) endTake(current.drag, current.drag.take, cancel);
    else if (cancel) restore(current.drag);
    else commit(current.drag);
  };
  /** Saves a take as one edit. Esc, or a take too short to move, leaves the clip ready for another. */
  const endTake = (move: Move, take: Take, cancel: boolean) => {
    take.stop();
    const path = takePath(take);
    const last = path.at(-1);
    if (cancel || !last || path.length < 2) {
      restore(move);
      transport.seek(take.start);
      return;
    }
    const { timeline } = move;
    const [{ clip, to }] = move.clips;
    // The clip stays where it was let go.
    Object.assign(last, to);
    transport.seek(last.frame);
    usePictureMove.setState({ move: null });
    disarmRecordMove();
    const { projectId } = latest.current;
    const commit = () =>
      editTimeline(
        projectId,
        "Record move",
        () => [
          recordMoveCommand(
            clip,
            path.map((point) => ({
              ...point,
              frame: point.frame - clip.start,
            })),
            TAKE_REACH / latest.current.scale.x,
          ),
        ],
        timeline,
      );
    void (isKeyed(clip, "position")
      ? commitKeyframePreview(commit)
      : commitPositionPreview(commit));
  };

  const endNudge = (cancel: boolean) => {
    const current = nudge.current;
    nudge.current = null;
    if (!current) return;
    if (cancel) restore(current);
    else commit(current);
  };

  // Esc cancels a drag before any other shortcut hears it. Modifiers redraw a stationary drag.
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.type === "keydown") menuRequest.current++;
      const current = press.current;
      // Alt steps a click down the stack, so a resting pointer shows the clip it would reach.
      if (!current && hover.current.cycle !== event.altKey) {
        hover.current.cycle = event.altKey;
        if (hover.current.hits) drawHover();
        else probe();
      }
      if (
        !current &&
        event.key === "Escape" &&
        event.type === "keydown" &&
        useRecordMove.getState().clipId &&
        event.target instanceof Node &&
        (event.target === document.body ||
          surface.current?.contains(event.target))
      ) {
        event.preventDefault();
        event.stopPropagation();
        disarmRecordMove();
        return;
      }
      const held = shaping.current;
      if (held) {
        if (event.key === "Escape" && event.type === "keydown") {
          event.preventDefault();
          event.stopPropagation();
          endShape(true);
          return;
        }
        // Alt on its own would otherwise take the keyboard to the browser's menu.
        if (event.key === "Alt") event.preventDefault();
        const keys = heldKeys(event);
        if (sameValue(keys, held.keys)) return;
        held.keys = keys;
        shape(held);
        return;
      }
      if (!current || current.idle) return;
      if (event.key === "Escape" && event.type === "keydown") {
        event.preventDefault();
        event.stopPropagation();
        end(true);
        return;
      }
      if (!current.drag || current.released) return;
      current.latest.at = event.timeStamp;
      current.latest.axis = event.shiftKey;
      current.latest.bypass = event.ctrlKey || event.metaKey;
      act(current);
    };
    const blur = () => {
      menuRequest.current++;
      endShape(true);
      end(true);
      endNudge(false);
    };
    // Timeline presses keep focus where it was. The arrows go back to the playhead anyway.
    const leave = (event: PointerEvent) => {
      menuRequest.current++;
      if (press.current?.released) end(true);
      const element = surface.current;
      if (
        element &&
        element === document.activeElement &&
        !(event.target instanceof Node && element.contains(event.target))
      )
        element.blur();
    };
    document.addEventListener("keydown", key, true);
    document.addEventListener("keyup", key, true);
    document.addEventListener("pointerdown", leave, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("keyup", key, true);
      document.removeEventListener("pointerdown", leave, true);
      window.removeEventListener("blur", blur);
      endShape(true);
      end(true);
      endNudge(true);
    };
  }, []);
  // Another tool, or another clip, ends what the last one started.
  useEffect(() => {
    if (active) return;
    endShape(true);
    end(true);
    endNudge(false);
    dropHover();
    surface.current?.blur();
    if (surface.current) {
      delete surface.current.dataset.grabbed;
      surface.current.style.cursor = "";
    }
  }, [active]);
  useEffect(() => () => endNudge(false), [clip?.id ?? selection.ids]);
  useEffect(() => {
    if (armed && (!active || armed !== clip?.id)) disarmRecordMove();
  }, [armed, active, clip?.id]);
  useEffect(() => disarmRecordMove, []);
  useEffect(() => {
    if (!armed) return;
    showHudAction(transport, { kind: "record", recording });
    return () => showHudAction(transport, { kind: "record", recording: null });
  }, [armed, recording]);

  return (
    <div
      ref={surface}
      className="edit-select"
      style={box}
      role="application"
      aria-label="Picture"
      aria-describedby="edit-select-help"
      title={
        active && part !== null
          ? "Click another part to pick it, or double-click this one to edit its words. Esc goes back to the clip."
          : active && clip
            ? `Drag to move, a corner to scale, or just outside a corner to rotate. Click the selected clip again to nudge with arrow keys.${clip.kind !== "element" ? "" : clip.text === null ? " Double-click a part of it to edit that part." : " Double-click to edit its text."}`
            : active && group.length > 1
              ? "Drag to move the selected clips together."
              : undefined
      }
      data-active={active || undefined}
      tabIndex={active ? 0 : -1}
      // Focus is given by hand: only a grab of the selected clip hands the arrows to the picture.
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        const view = useTimeline.getState().view;
        if (
          !active ||
          !view ||
          event.button !== 0 ||
          press.current ||
          shaping.current
        )
          return;
        const handle =
          event.target instanceof Element
            ? event.target.closest<HTMLElement>("[data-corner]")
            : null;
        handlePress.current = handle !== null;
        const { timeline } = view;
        const shown = pictureBox.current();
        if (
          handle &&
          clip &&
          shapeable &&
          shown?.clipId === clip.id &&
          shown.box
        ) {
          const bounds = event.currentTarget.getBoundingClientRect();
          const pointer = {
            x: (event.clientX - bounds.left) / scale.x,
            y: (event.clientY - bounds.top) / scale.y,
          };
          const local = playheadIn(clip);
          const from: Placement = {
            position: valueAt(clip, "position", local),
            scale: valueAt(clip, "scale", local),
            rotation: valueAt(clip, "rotation", local),
          };
          const current: Shaping = {
            pointerId: event.pointerId,
            kind: handle.hasAttribute("data-turn") ? "turn" : "scale",
            corner: CORNER_NAMES.find(
              (name) => name === handle.dataset.corner,
            )!,
            timeline,
            clip,
            plane: planeOf(shown.box),
            press: pointer,
            pointer,
            turned: 0,
            keys: heldKeys(event),
            others: [],
            from,
            to: from,
          };
          dropHover();
          // The capture shows the picture's cursor wherever the pointer goes.
          event.currentTarget.style.cursor = getComputedStyle(handle).cursor;
          event.currentTarget.setPointerCapture(event.pointerId);
          grab();
          useWorkspace.setState({ gesture: true });
          shaping.current = current;
          void shownClips().then(
            (clips) => {
              if (shaping.current !== current) return;
              current.others = clips.flatMap(({ clipId, box }) =>
                clipId === clip.id ? [] : [box],
              );
            },
            // A preview replaced mid-drag keeps the frame's own lines.
            () => {},
          );
          return;
        }
        // A press still ends typing elsewhere, as a click on any other part of the editor does.
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && focused !== event.currentTarget)
          focused.blur();
        const bounds = event.currentTarget.getBoundingClientRect();
        const client = { x: event.clientX, y: event.clientY };
        const at = {
          x: (client.x - bounds.left) / scale.x,
          y: (client.y - bounds.top) / scale.y,
        };
        const pressed =
          event.target instanceof Element
            ? event.target.closest<HTMLElement>("[data-point]")
            : null;
        const origin = clip && pressed && pathOrigin(clip.id);
        let point: Press["point"] = null;
        if (origin) {
          const frame = Number(pressed.dataset.point);
          const { x, y } = valueAt(clip, "position", frame);
          point = {
            clip,
            frame,
            box: { x: origin.x + x, y: origin.y + y, width: 0, height: 0 },
          };
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        const transport = useTransport.getState();
        const current: Press = {
          pointerId: event.pointerId,
          timeline,
          composition: view.composition,
          stoppedFrame:
            transport.state.kind === "stopped" ? transport.frame : null,
          client,
          at,
          cycle: event.altKey,
          toggle: event.ctrlKey || event.metaKey,
          point,
          hits: point && [],
          latest: {
            client,
            at: event.timeStamp,
            axis: event.shiftKey,
            bypass: event.ctrlKey || event.metaKey,
          },
          released: false,
          drag: null,
          idle: false,
        };
        press.current = current;
        // The pointer rested here first, so its question may already be on the way.
        const asked = hover.current.pending;
        dropHover();
        if (point) {
          event.currentTarget.style.cursor = "move";
          return;
        }
        void (
          asked?.x === at.x && asked.y === at.y
            ? asked.hits
            : hitPicture(at.x, at.y)
        )
          .catch((reason) => {
            // An edit just before the press can replace the preview. While the button is held, the
            // new one shows the same clips, so it is asked instead.
            if (press.current !== current || current.released) throw reason;
            return hitPicture(at.x, at.y);
          })
          .then(
            (hits) => {
              current.hits = hits;
              act(current);
            },
            // Nothing can say what was under the press; leave the selection alone.
            () => {
              if (press.current !== current) return;
              end(true);
              surface.current?.blur();
            },
          );
      }}
      onPointerMove={(event) => {
        const held = shaping.current;
        if (held) {
          if (held.pointerId !== event.pointerId) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          const pointer = {
            x: (event.clientX - bounds.left) / scale.x,
            y: (event.clientY - bounds.top) / scale.y,
          };
          const { plane } = held;
          const from = (at: Offset) => ({
            x: at.x - plane.x,
            y: at.y - plane.y,
          });
          held.turned += turnBetween(from(held.pointer), from(pointer));
          held.pointer = pointer;
          held.keys = heldKeys(event);
          shape(held);
          return;
        }
        const current = press.current;
        if (current && current.pointerId !== event.pointerId) return;
        if (!current || current.released) {
          if (!active) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          const state = hover.current;
          state.x = (event.clientX - bounds.left) / scale.x;
          state.y = (event.clientY - bounds.top) / scale.y;
          state.cycle = event.altKey;
          // A playing picture would outrun the preview's answer, so only a still one is asked.
          state.over =
            useTransport.getState().state.kind === "stopped" &&
            !(
              event.target instanceof Element &&
              event.target.closest("[data-corner],[data-point]")
            );
          if (state.over) probe();
          else dropHover();
          aim();
          return;
        }
        current.latest = {
          client: { x: event.clientX, y: event.clientY },
          at: event.timeStamp,
          axis: event.shiftKey,
          bypass: event.ctrlKey || event.metaKey,
        };
        act(current);
      }}
      onPointerLeave={(event) => {
        if (press.current && !press.current.released) return;
        hover.current.over = false;
        dropHover();
        event.currentTarget.style.cursor = "";
      }}
      onDoubleClick={(event) => {
        if (
          !active ||
          event.button !== 0 ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          handlePress.current ||
          (event.target instanceof Element &&
            event.target.closest("[data-corner]") !== null)
        )
          return;
        const bounds = event.currentTarget.getBoundingClientRect();
        // The two clicks selected a clip; when its words are what was clicked, edit them.
        void hitPicture(
          (event.clientX - bounds.left) / scale.x,
          (event.clientY - bounds.top) / scale.y,
        ).then(
          (hits) => {
            const { view, selection } = useTimeline.getState();
            if (selection.part?.clip === NO_CLIP) {
              const loose = hits.find(
                ({ clipId, part }) =>
                  clipId === NO_CLIP && part?.id === selection.part?.id,
              );
              if (loose && covers(loose.box, frame))
                return onToggleFullscreen?.();
              useWorkspace.setState({ inspector: true });
              useTextEdit.setState({ clipId: NO_CLIP });
              return;
            }
            const selected = view
              ? inspectorSubject(view.timeline, selection)?.clip
              : null;
            const matched = selected
              ? hits.find((hit) => hit.clipId === selected.id)
              : undefined;
            if (
              selected &&
              matched?.scene &&
              !selected.captions &&
              openHost(projectId, selected, matched.scene)
            ) {
              useWorkspace.setState({ inspector: true });
              return;
            }
            // The first double-click goes inside a graphic. On a part already picked, it edits its words.
            if (selected && matched?.part && !selected.adjustment) {
              useWorkspace.setState({ inspector: true });
              if (selection.part?.id === matched.part.id)
                useTextEdit.setState({ clipId: selected.id });
              else pickPart(matched);
              return;
            }
            if (selected && selected.text !== null && matched) {
              useWorkspace.setState({ inspector: true });
              useTextEdit.setState({ clipId: selected.id });
              return;
            }
            // Positioned overlays keep selection; full-frame media or empty picture toggles fullscreen.
            if (
              selected &&
              matched?.box &&
              selected.kind !== "video" &&
              selected.kind !== "image" &&
              (matched.box.width < frame.width - 1 ||
                matched.box.height < frame.height - 1)
            )
              return;
            onToggleFullscreen?.();
          },
          // A preview replaced mid-click cannot say what was under it; the clicks still selected.
          () => {},
        );
      }}
      onPointerUp={(event) => {
        if (shaping.current?.pointerId === event.pointerId) endShape(false);
        const current = press.current;
        if (current?.pointerId !== event.pointerId || current.released) return;
        if (current.drag || current.idle) end(false);
        else {
          // An unanswered pick must use the released gesture even if the keys change next.
          current.latest = {
            client: { x: event.clientX, y: event.clientY },
            at: event.timeStamp,
            axis: event.shiftKey,
            bypass: event.ctrlKey || event.metaKey,
          };
          current.released = true;
          act(current);
        }
      }}
      onPointerCancel={(event) => {
        if (shaping.current?.pointerId === event.pointerId) endShape(true);
        if (press.current?.pointerId === event.pointerId) end(true);
      }}
      onLostPointerCapture={(event) => {
        if (shaping.current?.pointerId === event.pointerId) endShape(true);
        // Pointer-up releases capture even while the hit request is still pending.
        const current = press.current;
        if (current?.pointerId === event.pointerId && !current.released)
          end(true);
      }}
      onContextMenu={(event) => {
        const surface = event.currentTarget;
        const bounds = surface.getBoundingClientRect();
        // The menu key opens the menu for the selected clip, by its box on the picture.
        if (event.button < 0) {
          const shown = pictureBox.current();
          const box = shown?.clipId === clip?.id ? shown?.box : null;
          openClipMenu(
            event,
            projectId,
            box
              ? {
                  getBoundingClientRect: () =>
                    new DOMRect(
                      bounds.left + box.x * scale.x,
                      bounds.top + box.y * scale.y,
                      box.width * scale.x,
                      box.height * scale.y,
                    ),
                }
              : surface,
          );
          return;
        }
        // A later press can choose another clip before the preview answers this one.
        event.preventDefault();
        const request = ++menuRequest.current;
        const before = useTimeline.getState();
        const point = {
          button: event.button,
          clientX: event.clientX,
          clientY: event.clientY,
          preventDefault() {},
        };
        const open = (hits: readonly PictureHit[]) => {
          const { view, selection } = useTimeline.getState();
          if (
            request !== menuRequest.current ||
            !surface.isConnected ||
            !latest.current.active ||
            !view ||
            selection !== before.selection ||
            view.composition !== before.view?.composition ||
            !sameValue(view.timeline, before.view.timeline)
          )
            return;
          const hit = pick(view.timeline, hits, false);
          if (hit?.clipId === NO_CLIP) pickPart(hit);
          else if (hit && !selection.ids.has(hit.clipId)) select(hit, false);
          openClipMenu(
            point,
            projectId,
            surface,
            view.timeline.clips.find((item) => item.id === hit?.clipId) ?? null,
          );
        };
        void hitPicture(
          (event.clientX - bounds.left) / scale.x,
          (event.clientY - bounds.top) / scale.y,
        ).then(
          open,
          // A replaced preview cannot tell us what was under the pointer.
          () => {},
        );
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && nudge.current) {
          event.preventDefault();
          event.stopPropagation();
          endNudge(true);
          return;
        }
        const step = ARROWS[event.key];
        const [grabbed, ...others] = clip ? [clip] : group;
        if (
          !step ||
          !active ||
          !grabbed ||
          !view ||
          !event.currentTarget.hasAttribute("data-grabbed") ||
          locked ||
          press.current ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey
        )
          return;
        // The picture has focus, so the arrows move the clip instead of the playhead.
        event.preventDefault();
        const current = (nudge.current ??= {
          ...moveOf(view.timeline, [grabbed, ...others]),
          keys: new Set(),
        });
        current.keys.add(event.key);
        const size = event.shiftKey ? 10 : 1;
        for (const clip of current.clips)
          clip.to = {
            x: Number((clip.to.x + step[0] * size).toFixed(6)),
            y: Number((clip.to.y + step[1] * size).toFixed(6)),
          };
        show(current);
      }}
      onKeyUp={(event) => {
        const current = nudge.current;
        if (!current || !ARROWS[event.key]) return;
        current.keys.delete(event.key);
        // Holding a key, or rolling from one arrow to the next, is one move.
        if (!current.keys.size) endNudge(false);
      }}
      onBlur={(event) => {
        delete event.currentTarget.dataset.grabbed;
        endNudge(false);
      }}
    >
      <span id="edit-select-help" hidden>
        Click a clip to select it. Drag it, or click it again and use the arrow
        keys, to move it. Several selected clips move together. Drag a corner to
        scale it, or just outside a corner to rotate it. Drag a point on its
        path to move that keyframe. Double-click a text clip to edit its words,
        or a part of a graphic or scene to edit that part.
      </span>
      <div ref={guides} className="edit-select-guides" aria-hidden="true">
        <i data-axis="x" hidden />
        <i data-axis="y" hidden />
      </div>
      <div
        ref={hoverOutline}
        className="edit-select-hover"
        aria-hidden="true"
        hidden
      >
        <i />
        <i />
        <i />
        <i />
        <i />
        <i />
        <i />
        <i />
      </div>
      <div ref={groupOutlines} className="edit-select-group" aria-hidden="true">
        {group.map(({ id }) => (
          <div key={id} data-outlined={id} hidden>
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
          </div>
        ))}
      </div>
      <div
        ref={outline}
        className="edit-select-outline"
        data-shapeable={shapeable || undefined}
        aria-hidden="true"
        hidden
      >
        <i />
        <i />
        <i />
        <i />
        <i />
        <i />
        <i />
        <i />
        {CORNER_NAMES.map((name) => (
          <u key={name} data-corner={name} data-turn />
        ))}
        {CORNER_NAMES.map((name) => (
          <b key={name} data-corner={name} />
        ))}
      </div>
      {clip?.keyframes?.position && part === null && !recording && (
        <MotionPath
          clip={clip}
          local={() => playheadIn(clip)}
          scale={scale}
          draggable={active && !armed && !locked}
        />
      )}
    </div>
  );
}
