import { CommandSchema, isAudioKind } from "../../shared/timeline/schema";
import {
  apply,
  clipEnd,
  cutRoom,
  placeTransition,
  mergeRanges,
  planBatchTransitions,
  toFrames,
} from "../../shared/timeline/apply";
import {
  pictureFadeRoom,
  SOUND_FADES,
  takesPictureFade,
  takesTransition,
} from "../../shared/timeline/transition";
import { resolveClip } from "../../shared/timeline/clipTiming";
import { frameShowing, frames, sourceAt } from "../../shared/timeline/piece";
import { TimelineError } from "../../shared/timeline/errors";
import { clipVisible, trackMix } from "../../shared/timeline/tracks";
import { activeVersion } from "../../shared/timeline/versions";
import { hasRamp } from "../../shared/timeline/speed";
import {
  portraitScene,
  sceneLayout,
  angleOf,
  sceneAt,
  shownScenes,
} from "../../shared/timeline/scene";
import type { Scene } from "../../shared/timeline/scene";
import type {
  Clip,
  CommandInput,
  Timeline,
  TimelineView,
} from "../../shared/timeline/schema";
import type { Action } from "../keymap";
import { coversFrame } from "../pipeline/layers";
import type { MediaDrag } from "../timeline/mediaDrag";
import { autoSelectAt, clipsAtEditPoint } from "../timeline/selection";
import type { EditPoint, Gap } from "../timeline/selection";
import type { FrameRange } from "../timeline/math";
import { showHudAction } from "./hud";
import type { Transport } from "./transport";
import { closingTime } from "./talk";
import { transitionEdit } from "./transitionEdit";

export function stepWithHud(
  player: Transport,
  direction: -1 | 1,
  unit: "f" | "s",
) {
  const { frame: from, fps } = player.use.getState();
  const framesPerUnit = unit === "f" ? 1 : Math.round(fps.num / fps.den);
  player.step(direction * framesPerUnit);
  const { frame: to } = player.use.getState();
  if (from !== to)
    showHudAction(player, { kind: "step", from, to, framesPerUnit, unit });
}

/** Omit the untouched point so a retry preserves a newer mark from another editor. */
export function markCommands(
  current: Timeline["range"],
  next: Timeline["range"],
): CommandInput[] {
  if (current.in === next.in && current.out === next.out) return [];
  return [
    {
      type: "setRange",
      ...(current.in !== next.in && { in: next.in }),
      ...(current.out !== next.out && { out: next.out }),
    },
  ];
}

/** What an editing key acts on, read when the key is pressed. */
export interface EditTarget {
  /** Selected clip ids; clips on locked tracks are never selected. */
  selection: ReadonlySet<string>;
  /** The frame under the playhead. */
  frame: number;
  /** A selected transition, named by the clip it leads into. */
  transition?: string;
  editPoint?: EditPoint;
  linked?: boolean;
  /** A selected gap, which Delete and Backspace close. */
  gap?: Gap;
  /** A stretch picked on the scene strip, which the scene keys set in place of its clips. */
  scene?: FrameRange;
  frameSize?: TimelineView["size"];
  /** Tracks a notice already named for having their sound cut. */
  told?: ReadonlySet<number>;
  /** With the Trim tool, what comma and period do to the selected clips, switched with S. */
  trim?: "slip" | "slide";
}

type Note = (text: string, tracks?: readonly number[]) => void;

interface EditKey {
  /** The undo step's name. */
  label: string;
  /** `note` says what the edit left out, shown once it lands, and the tracks it names. */
  commands(timeline: Timeline, target: EditTarget, note?: Note): CommandInput[];
}

const spans = (clip: Clip, frame: number) =>
  clip.start <= frame && frame < clipEnd(clip);

/**
 * The selected clips in the timeline an edit is built from, which may be the server's, newer than
 * the view they were selected in. A clip id names one clip for good, so a selected clip is there
 * or gone, as after a quick second X or an agent's delete.
 */
const selectedIn = (timeline: Timeline, { selection }: EditTarget) =>
  timeline.clips.filter((clip) => selection.has(clip.id));

/**
 * The clips Q, W, E, Shift+[ and Shift+] act on: the selected clips under the playhead, or when none
 * is, the clips under it on unlocked tracks with auto-select on, ordered as autoSelectAt orders them.
 */
function underPlayhead(timeline: Timeline, target: EditTarget) {
  const { frame } = target;
  const selected = selectedIn(timeline, target).filter((clip) =>
    spans(clip, frame),
  );
  if (selected.length) return selected;
  return autoSelectAt(timeline, frame);
}

/**
 * A ripple trim moves one edit point and keeps its following tracks in sync, so Q and W trim one
 * clip with its linked partners: the first clip under the playhead.
 */
const trimToPlayhead =
  (edge: "start" | "end") =>
  (timeline: Timeline, target: EditTarget): CommandInput[] => {
    const [clip] = underPlayhead(timeline, target);
    // At a cut the playhead is on the incoming clip's first frame, so W would leave none of it.
    if (clip && edge === "end" && target.frame === clip.start)
      throw new TimelineError(
        "out_of_bounds",
        "Nothing to trim at a clip's first frame. Step in, or ripple delete the clip.",
        undefined,
        undefined,
        undefined,
        [clip.id],
      );
    return clip
      ? [
          {
            type: "trim",
            clipId: clip.id,
            edge,
            to: target.frame,
            ripple: true,
            ...(target.linked === false && { linked: false }),
          },
        ]
      : [];
  };

const trimAllToPlayhead =
  (edge: "start" | "end") =>
  (timeline: Timeline, target: EditTarget): CommandInput[] => {
    const clipIds = underPlayhead(timeline, target)
      .filter((clip) => edge === "start" || clip.start < target.frame)
      .map(({ id }) => id);
    if (!clipIds.length) return [];
    return [
      {
        type: "trimPlayhead",
        clipIds,
        edge,
        at: target.frame,
        ripple: target.trim !== undefined,
        ...(target.linked === false && { linked: false }),
      },
    ];
  };

export const freezeAt = (
  clip: Clip,
  at: number,
  mode?: "replace",
): CommandInput => ({
  type: "freeze",
  clipId: clip.id,
  at,
  ...(mode && { mode }),
});

const swapWith =
  (direction: "before" | "after") =>
  (timeline: Timeline, target: EditTarget): CommandInput[] => {
    const selected = selectedIn(timeline, target);
    const [clip, ...others] = onePerLink(selected);
    if (!clip || others.length)
      throw new TimelineError(
        "unsupported",
        "Select one clip to swap with its neighbour.",
        undefined,
        undefined,
        undefined,
        selected.map((item) => item.id),
      );
    const neighbour = timeline.clips.find(
      (item) =>
        item.track === clip.track &&
        (direction === "after"
          ? item.start === clipEnd(clip)
          : clipEnd(item) === clip.start),
    );
    if (!neighbour)
      throw new TimelineError(
        "not_found",
        `No clip meets the selected clip ${direction === "after" ? "on the right" : "on the left"}.`,
        undefined,
        undefined,
        undefined,
        [clip.id],
      );
    const [from, to] =
      direction === "after" ? [clip, neighbour] : [neighbour, clip];
    return [
      {
        type: "swap",
        from: from.id,
        to: to.id,
        ...(target.linked === false && { linked: false }),
      },
    ];
  };

function trimEditPoint(
  timeline: Timeline,
  point: EditPoint,
  by: number,
  { linked, trim }: EditTarget,
): CommandInput[] {
  const cut = clipsAtEditPoint(timeline, point);
  const alone = linked === false ? { linked: false } : {};
  if (point.mode === "roll" && cut?.from && cut.to)
    return [{ type: "roll", from: cut.from.id, to: cut.to.id, by, ...alone }];
  const clip = point.mode === "start" ? cut?.to : cut?.from;
  if (point.mode === "roll" || !clip)
    throw new TimelineError(
      "not_found",
      "The selected edit point has changed. Press V to select it again.",
      undefined,
      undefined,
      undefined,
      [],
    );
  const to = (point.mode === "start" ? clip.start : clipEnd(clip)) + by;
  if (to < 0 && !(point.mode === "start" && trim !== undefined))
    throw new TimelineError(
      "out_of_bounds",
      "The trim would start before the timeline.",
    );
  return [
    {
      type: "trim",
      clipId: clip.id,
      edge: point.mode,
      to,
      ripple: trim !== undefined,
      ...alone,
    },
  ];
}

/** Synced camera and screen pictures, and every clip linked to one, such as their sound. */
function selectedRuns(timeline: Timeline, clips: readonly Clip[]) {
  const links = new Set(
    timeline.clips.flatMap((clip) =>
      clip.link && angleOf(timeline, clip) ? [clip.link] : [],
    ),
  );
  const pieces = clips.filter(
    (clip) =>
      !!angleOf(timeline, clip) || (clip.link !== null && links.has(clip.link)),
  );
  return {
    runs: mergeRanges(pieces.map((clip) => [clip.start, clipEnd(clip)])),
    onlySynced: pieces.length === clips.length,
  };
}

function editableAngles(timeline: Timeline) {
  const locked = new Set(
    timeline.tracks.filter((track) => track.locked).map((track) => track.index),
  );
  return timeline.clips.filter(
    (clip) => !locked.has(clip.track) && angleOf(timeline, clip),
  );
}

export function selectedScenes(
  timeline: Timeline,
  clips: readonly Clip[],
  stretch?: FrameRange,
  frameSize?: TimelineView["size"],
) {
  const { runs, onlySynced } = stretch
    ? { runs: [[stretch.from, stretch.to] as const], onlySynced: true }
    : selectedRuns(timeline, clips);
  const scenes = new Set<Scene | null>();
  let originalLayout = false;
  let optionsSize = frameSize;
  if (runs.length)
    for (const clip of editableAngles(timeline))
      for (const [from, to] of runs) {
        const start = Math.max(from, clip.start);
        const end = Math.min(to, clipEnd(clip));
        if (start >= end) continue;
        if ((clip.scene || clip.sceneSteps) && !clip.portraitLayout) {
          originalLayout = true;
          if (start > clip.start || end < clipEnd(clip))
            optionsSize = undefined;
        }
        scenes.add(sceneAt(clip, start) ?? null);
        for (const { frame, value } of clip.sceneSteps ?? [])
          if (clip.start + frame > start && clip.start + frame < end)
            scenes.add(typeof value === "string" ? value : null);
      }
  const [first] = scenes;
  const previous =
    originalLayout &&
    scenes.size === 1 &&
    portraitScene(first ?? null, optionsSize);
  return { scenes, onlySynced, previous, optionsSize };
}

/**
 * The scene keys, the inspector's Scene and the clip menu's scene rows: every run of selected
 * synced pieces, or with none selected, from the playhead to the end of the run of equal scenes on
 * the camera's pieces, so taps during playback paint forward. One batch, so one undo step.
 */
export function sceneCommands(
  timeline: Timeline,
  target: EditTarget,
  scene: Scene | null,
): CommandInput[] {
  const angles = editableAngles(timeline);
  const newLayout = portraitScene(scene, target.frameSize);
  const settled = (from: number, to: number) =>
    angles.every(
      (clip) =>
        clip.start >= to ||
        clipEnd(clip) <= from ||
        ((sceneAt(clip, Math.max(clip.start, from)) ?? null) === scene &&
          !(
            newLayout &&
            !clip.portraitLayout &&
            from <= clip.start &&
            to >= clipEnd(clip)
          ) &&
          !clip.sceneSteps?.some(
            (step) =>
              step.frame > 0 &&
              step.frame < clip.duration &&
              clip.start + step.frame > from &&
              clip.start + step.frame < to,
          )),
    );
  const { runs } = target.scene
    ? { runs: [[target.scene.from, target.scene.to] as const] }
    : selectedRuns(timeline, selectedIn(timeline, target));
  if (runs.length) {
    return runs
      .filter(([from, to]) => !settled(from, to))
      .map(([from, to]) => ({ type: "setScene", from, to, scene }));
  }
  const { frame } = target;
  const camera = (clip: Clip) => angleOf(timeline, clip)?.role === "camera";
  const cameras = timeline.clips.filter(camera);
  const lead = cameras.find((clip) => spans(clip, frame));
  if (!lead)
    throw new TimelineError(
      "not_found",
      "Move the playhead onto a camera clip to set its scene.",
      undefined,
      undefined,
      undefined,
      [],
    );
  const current = sceneAt(lead, frame) ?? null;
  const runEnd = (clip: Clip) =>
    Math.min(
      clipEnd(clip),
      clip.start +
        (clip.sceneSteps?.find(
          (step) => step.frame > 0 && clip.start + step.frame > frame,
        )?.frame ?? clip.duration),
    );
  let to = runEnd(lead);
  for (const clip of cameras.toSorted((a, b) => a.start - b.start))
    if (
      clip.src === lead.src &&
      clip.start === to &&
      (sceneAt(clip, to) ?? null) === current
    )
      to = runEnd(clip);
  return settled(frame, to)
    ? []
    : [{ type: "setScene", from: frame, to, scene }];
}

/**
 * Where an editing key leaves the playhead. Q and W park on the new edit point, showing the first
 * frame after the cut; a range delete parks on its In point.
 */
export function editedPlayhead(
  timeline: Timeline,
  commands: readonly CommandInput[],
) {
  const [command] = commands;
  if (command?.type === "removeRange") return command.from;
  if (command?.type === "roll")
    return timeline.clips.find((clip) => clip.id === command.to)?.start ?? null;
  if (
    !command ||
    (command.type !== "trim" && command.type !== "trimPlayhead") ||
    !command.ripple
  )
    return null;
  const id =
    command.type === "trimPlayhead" ? command.clipIds[0] : command.clipId;
  const clip = timeline.clips.find((clip) => clip.id === id);
  if (!clip) return null;
  return command.edge === "start" ? clip.start : clipEnd(clip);
}

/**
 * Razors the clips under the playhead as shown when the key is pressed, named one by one, so a
 * later agent edit can never widen the cut. With none, the engine refuses the unscoped razor in
 * the browser with its own reason, and nothing is sent.
 */
const razor = (timeline: Timeline, target: EditTarget): CommandInput[] => {
  const targets = underPlayhead(timeline, target);
  const clips = targets.filter((clip) => clip.start < target.frame);
  if (targets.length && !clips.length) return [];
  return [
    {
      type: "split",
      at: target.frame,
      ...(!clips.some((clip) => target.selection.has(clip.id)) && {
        autoSelect: true,
      }),
      ...(clips.length && { clipIds: clips.map((clip) => clip.id) }),
    },
  ];
};

const removeSelection =
  (ripple: boolean) =>
  (timeline: Timeline, target: EditTarget, note?: Note): CommandInput[] => {
    // A selected gap closes with either key.
    if (target.gap)
      return [
        { type: "closeGap", track: target.gap.track, at: target.gap.from },
      ];
    // A selected transition is what Delete and Backspace remove.
    if (target.transition !== undefined) {
      const to = timeline.clips.find((clip) => clip.id === target.transition);
      const selected = to && transitionEdit(timeline, to, target.linked);
      return selected?.commands(null) ?? [];
    }
    if (target.selection.size || target.editPoint) {
      const clipIds = selectedIn(timeline, target).map((clip) => clip.id);
      if (!clipIds.length) return [];
      if (!ripple) return [{ type: "remove", clipIds, ripple }];
      const closing = closingTime(timeline, clipIds, target.told);
      if (closing.notice) note?.(closing.notice, closing.tracks);
      return [{ type: "remove", clipIds, ripple: closing.ripple }];
    }
    // With nothing selected, the edit takes In to Out off the auto-select tracks and clears the marks.
    const { in: from, out: to } = timeline.range;
    if (from === null && to === null) return [];
    if (to === null)
      throw new TimelineError(
        "unsupported",
        "Mark an Out point.",
        undefined,
        undefined,
        undefined,
        [],
      );
    if (from === null)
      throw new TimelineError(
        "unsupported",
        "Mark an In point.",
        undefined,
        undefined,
        undefined,
        [],
      );
    return [
      { type: "removeRange", from, to, ripple },
      { type: "setRange", in: null, out: null },
    ];
  };

/** The selected clips, one from each linked group, for edits that include the partners. */
function onePerLink(clips: readonly Clip[]) {
  const links = new Set<string>();
  return clips.filter((clip) => {
    if (clip.link === null) return true;
    if (links.has(clip.link)) return false;
    links.add(clip.link);
    return true;
  });
}

function slipSelection(
  clips: Clip[],
  by: number,
  linked = true,
): CommandInput[] {
  if (!clips.length) return [];
  const ids = (linked ? onePerLink(clips) : clips).map((clip) => clip.id);
  const options = { by, ...(!linked && { linked }) };
  return ids.length === 1
    ? [{ type: "slip", clipId: ids[0]!, ...options }]
    : [{ type: "slipClips", clipIds: ids, ...options }];
}

/**
 * Nudge moves the selected clips and their linked partners, overwriting what they land on. With
 * the Trim tool it slips each of them, or slides them as one block: a slip moves
 * the picture the way the key points, so period shows earlier source.
 */
const nudge =
  (by: number) =>
  (timeline: Timeline, target: EditTarget): CommandInput[] => {
    if (target.editPoint)
      return trimEditPoint(timeline, target.editPoint, by, target);
    const selected = selectedIn(timeline, target);
    // The selection slides as one block, so clips next to each other move together.
    if (target.trim === "slide")
      return selected.length
        ? [{ type: "slide", clipIds: selected.map((clip) => clip.id), by }]
        : [];
    if (target.trim === "slip") {
      const sourced = selected.filter((clip) => clip.mediaStart !== null);
      // With nothing to slip, the engine says why about the first clip.
      const clips = sourced.length ? sourced : selected.slice(0, 1);
      return slipSelection(clips, -by, target.linked);
    }
    const clipIds = selected.map((clip) => clip.id);
    return clipIds.length
      ? [
          {
            type: "move",
            clipIds,
            by,
            ...(target.linked === false && { linked: false }),
          },
        ]
      : [];
  };

/** Alt+comma and Alt+period slip the selected sound alone, out of sync with its picture. */
const slipSound =
  (by: number) =>
  (timeline: Timeline, target: EditTarget): CommandInput[] =>
    slipSelection(
      selectedIn(timeline, target).filter(
        (clip) => isAudioKind(clip.kind) && clip.mediaStart !== null,
      ),
      -by,
      false,
    );

/** Ctrl+Alt+L unlinks the selected clips when any is linked, otherwise links them. */
const toggleLink = (timeline: Timeline, target: EditTarget): CommandInput[] => {
  const clips = selectedIn(timeline, target);
  const clipIds = clips.map((clip) => clip.id);
  if (clips.some((clip) => clip.link !== null))
    return [{ type: "unlink", clipIds }];
  if (clipIds.length < 2)
    throw new TimelineError(
      "unsupported",
      "Select two or more clips to link.",
      undefined,
      undefined,
      undefined,
      clipIds,
    );
  return [{ type: "link", clipIds }];
};

/**
 * Moves the selected clips to the next track of their kind as the headers stack them: up is a
 * higher video track or a lower audio track. Clips with no track there stay, and a move never
 * covers another clip. The track furthest along moves first, so selected neighbours make way.
 */
const moveTrack =
  (up: boolean) =>
  (timeline: Timeline, target: EditTarget): CommandInput[] => {
    const groups = new Map<number, string[]>();
    for (const clip of selectedIn(timeline, target))
      groups.set(clip.track, [...(groups.get(clip.track) ?? []), clip.id]);
    if (!groups.size) return [];
    const moves = [...groups].flatMap(([index, clipIds]) => {
      const track = timeline.tracks.find((track) => track.index === index);
      if (!track) return [];
      const ofKind = timeline.tracks
        .filter(({ kind }) => kind === track.kind)
        .toSorted((a, b) => a.index - b.index);
      const step = (track.kind === "video") === up ? 1 : -1;
      const place = ofKind.indexOf(track) + step;
      const to = ofKind[place];
      return to
        ? [{ order: place * step, clipIds, trackBy: to.index - index }]
        : [];
    });
    if (!moves.length)
      throw new TimelineError(
        "out_of_bounds",
        `No track ${up ? "above" : "below"} the selected clips.`,
        undefined,
        undefined,
        undefined,
        [...groups.values()].flat(),
      );
    return moves
      .toSorted((a, b) => b.order - a.order)
      .map(({ clipIds, trackBy }) => ({
        type: "move",
        clipIds,
        trackBy,
        mode: "place",
      }));
  };

/** How many sides of a picture cut can be seen: not hidden by the scene, nor under a full-frame video. */
function sidesOnShow(timeline: Timeline) {
  const mix = trackMix(timeline);
  const scenes = shownScenes(timeline);
  const shownAt = (clip: Clip, frame: number) => {
    if (!clipVisible(clip, mix)) return null;
    const layout = scenes(clip).find(
      ({ from, to }) => from <= frame && frame < to,
    );
    const box =
      layout && sceneLayout(layout.scene, !!clip.portraitLayout)[layout.role];
    if (box === null) return null;
    return {
      covers:
        clip.kind === "video" &&
        (!box || (box.width === 1 && box.height === 1)) &&
        coversFrame({ clip, opacity: clip.opacity ?? 1, brightness: 1 }),
    };
  };
  const onShow = (clip: Clip, frame: number) =>
    !!shownAt(clip, frame) &&
    !timeline.clips.some(
      (over) =>
        over.track > clip.track &&
        spans(over, frame) &&
        shownAt(over, frame)?.covers,
    );
  return ({ from, to }: { from: Clip; to: Clip }) =>
    Number(onShow(from, to.start - 1)) + Number(onShow(to, to.start));
}

/**
 * Whether Ctrl+T, Alt+T and Shift+T take every cut between the selected clips instead of the one
 * nearest the playhead: the selection holds more than one clip or linked group, or for Shift+T
 * two or more sound clips, such as a synced camera and screen take.
 */
export function batchesTransitions(
  timeline: Timeline,
  target: EditTarget,
  scope: "both" | "video" | "audio",
) {
  const selected = selectedIn(timeline, target);
  return (
    onePerLink(selected).length > 1 ||
    (scope === "audio" &&
      selected.filter((clip) => isAudioKind(clip.kind)).length > 1)
  );
}

interface OpenEdge {
  clip: Clip;
  edge: "in" | "out";
  at: number;
}

/** The selected picture's edge nearest the playhead that meets no clip a transition could join. */
function openEdge(timeline: Timeline, target: EditTarget): OpenEdge | null {
  const tracks = new Set(
    timeline.tracks
      .filter((track) => track.autoSelect && !track.locked)
      .map(({ index }) => index),
  );
  const edges = timeline.clips.flatMap((clip): OpenEdge[] => {
    if (
      !target.selection.has(clip.id) ||
      !takesPictureFade(clip) ||
      !tracks.has(clip.track)
    )
      return [];
    const meets = (edge: "in" | "out") =>
      timeline.clips.some(
        (other) =>
          other.track === clip.track &&
          takesTransition(other) &&
          (edge === "in"
            ? clipEnd(other) === clip.start
            : other.start === clipEnd(clip)),
      );
    return [
      ...(meets("in") ? [] : [{ clip, edge: "in" as const, at: clip.start }]),
      ...(meets("out")
        ? []
        : [{ clip, edge: "out" as const, at: clipEnd(clip) }]),
    ];
  });
  return (
    edges.toSorted(
      (a, b) => Math.abs(a.at - target.frame) - Math.abs(b.at - target.frame),
    )[0] ?? null
  );
}

/** A one-second picture fade at an open edge, and with `sound` the short fade Shift+T gives it. */
function fadeEdge(
  timeline: Timeline,
  { clip, edge, at }: OpenEdge,
  sound: boolean,
): { commands: CommandInput[]; note: string | null } {
  const second = toFrames(1, timeline.fps);
  const length = Math.min(second, pictureFadeRoom(clip, edge));
  if (length < 1)
    throw new TimelineError(
      "out_of_bounds",
      `No fade fits at this edge beside the one at the clip's other end.`,
      undefined,
      undefined,
      undefined,
      [clip.id],
    );
  const field = edge === "in" ? "fadeIn" : "fadeOut";
  const locked = new Set(
    timeline.tracks.flatMap((track) => (track.locked ? [track.index] : [])),
  );
  const heard = sound
    ? timeline.clips.filter(
        (other) =>
          (other.id === clip.id || (clip.link && other.link === clip.link)) &&
          other.hasAudio &&
          !locked.has(other.track) &&
          !other[field] &&
          !(edge === "in" ? other.transitionIn : other.transitionOut) &&
          (edge === "in" ? other.start : clipEnd(other)) === at &&
          !timeline.clips.some(
            (next) =>
              next.track === other.track &&
              (edge === "in" ? clipEnd(next) : next.start) === at,
          ),
      )
    : [];
  return {
    commands: [
      {
        type: "setClip",
        clipId: clip.id,
        [edge === "in" ? "pictureFadeIn" : "pictureFadeOut"]: length,
      },
      ...heard.map((other): CommandInput => ({
        type: "setClip",
        clipId: other.id,
        [field]: Math.min(SOUND_FADES[edge], other.duration),
      })),
    ],
    note:
      length < second
        ? `Shortened to ${length} ${length === 1 ? "frame" : "frames"}: that is all the clip has beside its other edge.`
        : null,
  };
}

/**
 * Ctrl+T, Alt+T and Shift+T: a one-second cross dissolve, centred on the cut nearest the playhead
 * between two clips on unlocked auto-select tracks, or touching the selected clips when there are
 * some. A selected picture's edge that meets no clip fades instead when it is nearer. Where picture cuts share that frame, the one on show takes it. Ctrl+T takes a picture cut first and its linked sound with it; Alt+T only picture, Shift+T
 * only sound, as a 2-frame crossfade. Multiple selected clips take every cut between them, and
 * selected sound fades in and out where it touches nothing. Where the media runs short it takes the longest that fits and says so.
 */
export function addTransition(
  timeline: Timeline,
  target: EditTarget,
  scope: "both" | "video" | "audio",
): { commands: CommandInput[]; note: string | null } {
  const scopedSelected = () =>
    selectedIn(timeline, target)
      .filter(
        (clip) =>
          scope === "both" || (scope === "audio") === isAudioKind(clip.kind),
      )
      .map((clip) => clip.id);
  if (batchesTransitions(timeline, target, scope)) {
    const { cuts, edgeFades, kept, continued, skipped, shortened } =
      planBatchTransitions(timeline, target.selection, scope);
    if (!cuts.length && !edgeFades.length && !skipped && !kept && !continued)
      throw new TimelineError(
        "not_found",
        "No cuts between selected clips on the requested tracks.",
        undefined,
        undefined,
        undefined,
        scopedSelected(),
      );
    if (!cuts.length && !edgeFades.length && !kept && !continued)
      throw new TimelineError(
        "out_of_bounds",
        `${skipped} selected ${skipped === 1 ? "cut had" : "cuts had"} too little media for a transition.`,
        undefined,
        undefined,
        undefined,
        scopedSelected(),
      );
    const note = [
      kept &&
        `Kept ${kept} existing ${kept === 1 ? "transition or fade" : "transitions or fades"}.`,
      skipped &&
        `${skipped} ${skipped === 1 ? "cut had" : "cuts had"} too little media for a transition.`,
      shortened &&
        `${shortened} ${shortened === 1 ? "transition was" : "transitions were"} shortened to fit.`,
    ]
      .filter(Boolean)
      .join(" ");
    return {
      commands:
        cuts.length || edgeFades.length
          ? [{ type: "setTransitions", cuts, fades: edgeFades }]
          : [],
      note: note || null,
    };
  }
  const tracks = new Map(
    timeline.tracks
      .filter(
        (track) =>
          track.autoSelect &&
          !track.locked &&
          (scope === "both" || track.kind === scope),
      )
      .map((track) => [
        track.index,
        { kind: track.kind, ends: new Map<number, Clip>() },
      ]),
  );
  // An authored overlap can put more than one clip at an edge. Keep the first.
  for (const clip of timeline.clips) {
    const track = tracks.get(clip.track);
    if (!track || !takesTransition(clip)) continue;
    const end = clipEnd(clip);
    if (!track.ends.has(end)) track.ends.set(end, clip);
  }
  const cuts = timeline.clips.flatMap((to) => {
    const track = tracks.get(to.track);
    const from = track?.ends.get(to.start);
    if (!track || !from || !takesTransition(to)) return [];
    if (
      target.selection.size &&
      !target.selection.has(from.id) &&
      !target.selection.has(to.id)
    )
      return [];
    return [{ from, to, video: track.kind === "video" }];
  });
  const [nearest, ...others] = cuts.toSorted(
    (a, b) =>
      Math.abs(a.to.start - target.frame) -
        Math.abs(b.to.start - target.frame) ||
      Number(b.video) - Number(a.video) ||
      a.to.track - b.to.track,
  );
  const open = scope === "audio" ? null : openEdge(timeline, target);
  if (
    open &&
    (!nearest ||
      Math.abs(open.at - target.frame) <
        Math.abs(nearest.to.start - target.frame))
  )
    return fadeEdge(timeline, open, scope === "both");
  const sharing = others.filter(
    ({ to, video }) => video && to.start === nearest?.to.start,
  );
  let cut = nearest;
  if (nearest?.video && sharing.length) {
    const sides = sidesOnShow(timeline);
    [cut] = [nearest, ...sharing].toSorted((a, b) => sides(b) - sides(a));
  }
  if (!cut)
    throw new TimelineError(
      "not_found",
      `No cut between two ${scope === "audio" ? "sound clips" : scope === "video" ? "picture clips" : "clips"} to put a transition on${target.selection.size ? " at the selected clips" : ""}.`,
      undefined,
      undefined,
      undefined,
      scopedSelected(),
    );
  const linked = scope === "both";
  const { from, to } = cut;
  const room = placeTransition((alignment) =>
    cutRoom(timeline, from, to, alignment, linked),
  );
  if (room.frames < 1)
    throw new TimelineError(
      "out_of_bounds",
      `No transition fits at this cut: ${room.reason}.`,
      undefined,
      undefined,
      undefined,
      [cut.from.id, cut.to.id],
    );
  const requested =
    scope === "audio" ? SOUND_FADES.cross : toFrames(1, timeline.fps);
  const duration = Math.min(requested, room.frames);
  return {
    commands: [
      {
        type: "setTransition",
        from: cut.from.id,
        to: cut.to.id,
        linked,
        transition: {
          kind: cut.to.transitionIn?.kind ?? "dissolve",
          duration,
          alignment: room.alignment,
        },
      },
    ],
    note:
      duration < requested
        ? `Shortened to ${duration} ${duration === 1 ? "frame" : "frames"}: ${room.reason}.`
        : null,
  };
}

/**
 * The source file and frame under the playhead, for match frame: from the selected clip under it,
 * or else the top picture, then the first sound, on unlocked auto-select tracks.
 */
export function matchFrame(
  timeline: Timeline,
  target: EditTarget,
): { file: MediaDrag; frame: number } | null {
  const media = underPlayhead(timeline, target).flatMap((clip) => {
    const { kind, src, mediaStart, sourceDuration } = clip;
    if (
      (kind !== "video" && kind !== "audio" && kind !== "voiceover") ||
      src === null ||
      mediaStart === null ||
      sourceDuration === null
    )
      return [];
    // The source viewer's frame that shows the picture export shows under the playhead.
    const frame = Math.min(
      toFrames(sourceDuration, timeline.fps) - 1,
      frameShowing(
        sourceAt(
          resolveClip(clip, timeline.fps),
          frames(target.frame, timeline.fps),
        ),
        timeline.fps,
      ),
    );
    return [
      {
        id: clip.id,
        file: {
          kind,
          path: src,
          seconds: sourceDuration,
          hasAudio:
            clip.hasAudio ||
            (clip.link !== null &&
              timeline.clips.some(
                (partner) =>
                  partner.link === clip.link &&
                  partner.src === src &&
                  partner.hasAudio,
              )),
        },
        frame,
      },
    ];
  });
  return (
    media.find(({ id }) => target.selection.has(id)) ??
    media.findLast(({ file }) => file.kind === "video") ??
    media[0] ??
    null
  );
}

/**
 * The clip whose version the bracket shortcuts change: a selected clip with versions under the playhead, or
 * else the topmost clip with versions there.
 */
export function versionTarget(timeline: Timeline, target: EditTarget) {
  const under = timeline.clips.filter(
    (clip) => clip.versions && spans(clip, target.frame),
  );
  return (
    under.find((clip) => target.selection.has(clip.id)) ??
    under.toSorted((a, b) => b.track - a.track)[0]
  );
}

const cycleVersion =
  (by: number) =>
  (timeline: Timeline, target: EditTarget): CommandInput[] => {
    const clip = versionTarget(timeline, target);
    if (!clip?.versions) return [];
    const count = clip.versions.length;
    const active = activeVersion(clip);
    for (let step = 1; step < count; step++) {
      const version = (active + by * step + count) % count;
      const candidate = clip.versions[version]!;
      if (candidate.fits !== false && !candidate.offline)
        return [{ type: "setVersion", clipId: clip.id, version }];
    }
    return [];
  };

/**
 * Alt+\ joins a through edit: the selected cut, cuts between selected clips, or else the
 * cut at the playhead on unlocked auto-select tracks. The engine takes linked partners along and
 * says why when the pieces do not continue each other. Of several cuts, those that join do, and
 * the note names the rest; when none does, the first reason refuses the key.
 */
const join = (
  timeline: Timeline,
  target: EditTarget,
  note?: (text: string) => void,
): CommandInput[] => {
  const point =
    target.editPoint && clipsAtEditPoint(timeline, target.editPoint);
  const selected = selectedIn(timeline, target);
  const candidates = point
    ? [point.to].filter((clip) => clip !== undefined)
    : selected.length
      ? selected
      : autoSelectAt(timeline, target.frame).filter(
          (clip) => clip.start === target.frame,
        );
  // The engine joins linked partners with their clip, so each linked group is named once.
  const links = new Set<string>();
  // Join right to left so each cut still has both of its pieces when we reach it.
  const commands = candidates
    .sort((a, b) => b.start - a.start)
    .flatMap((to): Extract<CommandInput, { type: "join" }>[] => {
      const from = timeline.clips.find(
        (clip) =>
          clip.track === to.track &&
          clipEnd(clip) === to.start &&
          (point
            ? clip.id === point.from?.id
            : !selected.length || target.selection.has(clip.id)),
      );
      if (!from || (to.link !== null && links.has(to.link))) return [];
      if (to.link !== null) links.add(to.link);
      return [{ type: "join", from: from.id, to: to.id }];
    });
  if (!commands.length)
    throw new TimelineError(
      "not_found",
      "Nothing to join. Select a cut between two pieces of a clip, or put the playhead on it.",
      undefined,
      undefined,
      undefined,
      [],
    );
  let joined = timeline;
  const refusals: TimelineError[] = [];
  const joins = commands.filter((command) => {
    try {
      joined = apply(joined, CommandSchema.parse(command));
      return true;
    } catch (error) {
      if (!(error instanceof TimelineError)) throw error;
      refusals.push(error);
      return false;
    }
  });
  if (!joins.length) {
    const first = refusals[0]!;
    throw new TimelineError(
      first.code,
      first.message,
      first.command,
      first.track,
      first.reason,
      commands.flatMap(({ from, to }) => [from, to]),
    );
  }
  if (refusals.length)
    note?.(refusals.map((refusal) => refusal.message).join(" "));
  return joins.length > 1
    ? joins.map((command) => ({ ...command, skipUnsupportedSource: true }))
    : joins;
};

/** Clips with a speed to reset: a ramp, or a constant speed other than 100%. */
export const resettable = (clips: readonly Clip[]) =>
  clips.filter(
    (clip) =>
      clip.mediaStart !== null && (clip.playbackRate !== 1 || hasRamp(clip)),
  );

/** The timeline edits bound to keys. Each press is one batch, so one undo step. */
export const editKeys = {
  trimRippleStartToPlayhead: {
    label: "Ripple trim start",
    commands: trimToPlayhead("start"),
  },
  trimRippleEndToPlayhead: {
    label: "Ripple trim end",
    commands: trimToPlayhead("end"),
  },
  clipFreezeFrame: {
    label: "Freeze frame",
    commands: (timeline, target) => {
      const clip = underPlayhead(timeline, target).find(
        (clip) => clip.kind === "video",
      );
      if (!clip)
        throw new TimelineError(
          "not_found",
          "Move the playhead inside a video clip to freeze a frame.",
          undefined,
          undefined,
          undefined,
          [],
        );
      return [freezeAt(clip, target.frame, "replace")];
    },
  },
  clipResetRetime: {
    label: "Reset speed",
    commands: (timeline, target) => {
      const clips = onePerLink(resettable(selectedIn(timeline, target)));
      const ramps = new Set<string>();
      if (clips.length > 1)
        for (const clip of timeline.clips)
          if (clip.link && hasRamp(clip)) ramps.add(clip.link);
      // Preserve ripple order. A ramp on either partner needs setSpeed.
      const commands: CommandInput[] = [];
      for (const clip of clips) {
        const ramp = clip.link ? ramps.has(clip.link) : hasRamp(clip);
        if (clips.length === 1 || ramp) {
          commands.push({ type: "setSpeed", clipId: clip.id, speed: 1 });
          continue;
        }
        const last = commands.at(-1);
        if (last?.type === "setPlaybackRate") last.clipIds.push(clip.id);
        else
          commands.push({
            type: "setPlaybackRate",
            clipIds: [clip.id],
            playbackRate: 1,
          });
      }
      return commands;
    },
  },
  editNudgeTrimStepTrimStart: {
    label: "Trim start",
    commands: trimAllToPlayhead("start"),
  },
  editNudgeTrimStepTrimEnd: {
    label: "Trim end",
    commands: trimAllToPlayhead("end"),
  },
  editNudgeSwapEditReverse: {
    label: "Swap clips",
    commands: swapWith("before"),
  },
  editNudgeSwapEditForward: {
    label: "Swap clips",
    commands: swapWith("after"),
  },
  editBladeRazor: { label: "Razor", commands: razor },
  editM2SplitClip: { label: "Split", commands: razor },
  editM2JoinClip: { label: "Join clips", commands: join },
  editBackspace: { label: "Lift", commands: removeSelection(false) },
  editDelete: { label: "Ripple delete", commands: removeSelection(true) },
  editClipEnabled: {
    label: "Turn clips on or off",
    commands: (timeline, target) => {
      const on: string[] = [];
      const off: string[] = [];
      for (const clip of selectedIn(timeline, target))
        (clip.enabled ? off : on).push(clip.id);
      const commands: CommandInput[] = [];
      if (off.length)
        commands.push({
          type: "setClipsEnabled",
          clipIds: off,
          enabled: false,
        });
      if (on.length)
        commands.push({ type: "setClipsEnabled", clipIds: on, enabled: true });
      return commands;
    },
  },
  cutroomNextVersion: { label: "Show next version", commands: cycleVersion(1) },
  cutroomPreviousVersion: {
    label: "Show previous version",
    commands: cycleVersion(-1),
  },
  editNudgeTrimStepNudgeReverse: { label: "Nudge", commands: nudge(-1) },
  editNudgeTrimStepNudgeForward: { label: "Nudge", commands: nudge(1) },
  editNudgeTrimStepTrimMultiFrameLeft: { label: "Nudge", commands: nudge(-5) },
  editNudgeTrimStepTrimMultiFrameRight: { label: "Nudge", commands: nudge(5) },
  editSlipAudioOneFrameReverse: {
    label: "Slip sound",
    commands: slipSound(-1),
  },
  editSlipAudioOneFrameForward: {
    label: "Slip sound",
    commands: slipSound(1),
  },
  editLink: { label: "Link clips", commands: toggleLink },
  editMoveClipsUp: { label: "Move clips up", commands: moveTrack(true) },
  editMoveClipsDown: { label: "Move clips down", commands: moveTrack(false) },
  cutroomSceneCamera: {
    label: "Set scene",
    commands: (timeline, target) => sceneCommands(timeline, target, "camera"),
  },
  cutroomSceneScreen: {
    label: "Set scene",
    commands: (timeline, target) => sceneCommands(timeline, target, "screen"),
  },
  cutroomSceneSide: {
    label: "Set scene",
    commands: (timeline, target) => sceneCommands(timeline, target, "side"),
  },
  cutroomSceneInset: {
    label: "Set scene",
    commands: (timeline, target) => sceneCommands(timeline, target, "inset"),
  },
  cutroomSceneHalf: {
    label: "Set scene",
    commands: (timeline, target) => sceneCommands(timeline, target, "half"),
  },
  cutroomSceneNone: {
    label: "Set scene",
    commands: (timeline, target) => sceneCommands(timeline, target, null),
  },
  markMarkerAdd: {
    label: "Add marker",
    commands: ({ markers }, { frame }) =>
      markers.some((marker) => marker.frame === frame)
        ? []
        : [
            {
              type: "setMarker",
              // A queued edit must still name this marker if another tab adds one first.
              id: `marker-${crypto.randomUUID()}`,
              frame,
              name: `Marker ${markers.length + 1}`,
            },
          ],
  },
} satisfies Partial<Record<Action, EditKey>>;
