import { z } from "zod";
import { localMediaPath } from "../../shared/media";
import { isTimelinePath } from "../../shared/sourcePaths";
import { clipEnd, toFrames } from "../../shared/timeline/apply";
import { resolveClip } from "../../shared/timeline/clipTiming";
import { frameShowing, frames, sourceAt } from "../../shared/timeline/piece";
import type { Clip, Fps } from "../../shared/timeline/schema";
import { TimelinePlaceSchema } from "../../shared/timeline/view";
import { PreviewRevisionSchema } from "../../shared/preview";
import type { ScenePlace } from "../../shared/preview";
import { emptySelection } from "../timeline/selection";
import type { Selection } from "../timeline/selection";
import { api, json } from "../api";
import { showToast, useWorkspace } from "../workspace";
import { CaptionsFilesSchema } from "../../shared/captions";
import {
  ROOT_COMPOSITION,
  currentCompositionEpoch,
  onCompositionGone,
  onTimelineRenamed,
  showComposition,
  useTimeline,
} from "./timeline";
import { selectPart } from "./parts";
import { pickWhenShown } from "./preview";
import { transport, useTransport } from "./transport";
import { keepPlace, placeOf, readPlaces } from "../timeline/places";

/** Each composition's selection when it was last left, by project. */
const levels = new Map<string, Selection>();
const level = (projectId: string, composition: string) =>
  `${projectId}\n${composition}`;

export const readTimelineRevision = (
  projectId: string,
  composition: string,
  signal?: AbortSignal,
) =>
  api(
    `/projects/${encodeURIComponent(projectId)}/timeline/revision?composition=${encodeURIComponent(composition)}`,
    PreviewRevisionSchema,
    { signal },
  );

/** A timeline picked while its project was still reading which timeline it reopens on. */
let early: { projectId: string; composition: string } | null = null;

// Keepalive: a reload right after a pick still saves it.
const saveOpen = (projectId: string, composition: string) =>
  void api(
    `/projects/${encodeURIComponent(projectId)}/timeline-open`,
    TimelinePathSchema,
    { ...json("PUT", { composition }), keepalive: true },
  ).catch((error: unknown) => console.warn("Open timeline", error));

/**
 * Edits `composition` in the same editor. The level left keeps its playhead and selection for
 * the way back. The playhead goes to `frame` at the composition's rate when given, otherwise
 * where it was left, or the start.
 */
function go(
  projectId: string,
  composition: string,
  parents: readonly string[],
  frame?: (fps: Fps) => number,
  onPositioned?: () => void,
) {
  const state = useTimeline.getState();
  if (state.projectId !== projectId || state.composition === composition)
    return;
  levels.set(level(projectId, state.composition), state.selection);
  // The timeline saves this with its zoom and scroll as it lets the level go. One still loading
  // has not reached the place it was left at, so it keeps that.
  if (state.view)
    keepPlace(projectId, state.composition, {
      frame: useTransport.getState().frame,
    });
  const left = placeOf(projectId, composition)?.frame;
  transport.dispatch({ type: "stop" });
  // The shown document is about to be replaced; the playhead waits for the new one.
  transport.suspend();
  const seek = () => {
    const { composition: open, view } = useTimeline.getState();
    if (open !== composition || !view) return;
    transport.seek(frame?.(view.timeline.fps) ?? left ?? 0);
    onPositioned?.();
  };
  const reading = showComposition(
    projectId,
    composition,
    parents,
    levels.get(level(projectId, composition)) ?? emptySelection,
  );
  const epoch = currentCompositionEpoch();
  const { composition: open, view } = useTimeline.getState();
  const seekNow =
    open === composition &&
    view !== null &&
    (!frame || frame(view.timeline.fps) < view.timeline.duration);
  if (seekNow) seek();
  const opened = seekNow ? undefined : transport.open();
  const positioned = reading
    .then(() => {
      if (!seekNow && currentCompositionEpoch() === epoch) seek();
    })
    .catch((error: unknown) => {
      showToast(error instanceof Error ? error.message : String(error));
    })
    .finally(opened);
  // The project reopens on the timeline last shown.
  if (!parents.length) saveOpen(projectId, composition);
  if (!seekNow) return positioned;
}

const TimelinePathSchema = z.object({ composition: z.string() });

const TimelineOpenSchema = TimelinePathSchema.extend({
  places: z.record(z.string(), TimelinePlaceSchema),
});

/**
 * The timeline a project reopens on: one picked while it was opening, the one last shown, or
 * index.html. Where each timeline was left comes with it, so the timeline opens there.
 */
export const lastTimeline = (projectId: string, signal: AbortSignal) =>
  readPlaces(
    projectId,
    api(
      `/projects/${encodeURIComponent(projectId)}/timeline-open`,
      TimelineOpenSchema,
      { signal },
    ),
  )
    .then(
      ({ composition }) => composition,
      (error: unknown) => {
        if (!signal.aborted) console.warn("Open timeline", error);
        return ROOT_COMPOSITION;
      },
    )
    .then((composition) => {
      if (early?.projectId !== projectId) return composition;
      const picked = early.composition;
      early = null;
      return picked;
    });

/** Copies a timeline beside it in one undo step. The copy shows in the Compositions list. */
export const duplicateTimeline = (projectId: string, composition: string) =>
  void api(
    `/projects/${encodeURIComponent(projectId)}/timelines/duplicate`,
    TimelinePathSchema,
    json("POST", { composition }),
  ).catch((error: unknown) =>
    showToast(error instanceof Error ? error.message : String(error)),
  );

/** Adds an empty timeline in one undo step and opens it. */
export const newTimeline = (projectId: string) =>
  void api(
    `/projects/${encodeURIComponent(projectId)}/timelines`,
    TimelinePathSchema,
    json("POST", {}),
  ).then(
    ({ composition }) => openComposition(projectId, composition),
    (error: unknown) =>
      showToast(error instanceof Error ? error.message : String(error)),
  );

/** Timelines on their way to a new name, by level key: the editor waits for it instead of leaving. */
const renaming = new Set<string>();

/** Renames a timeline or scene in one undo step. The editor keeps showing it under its new name. */
export async function renameTimeline(
  projectId: string,
  composition: string,
  name: string,
) {
  const key = level(projectId, composition);
  renaming.add(key);
  try {
    const base = `/projects/${encodeURIComponent(projectId)}`;
    const renamed = isTimelinePath(composition)
      ? (
          await api(
            `${base}/timelines/rename`,
            TimelinePathSchema,
            json("POST", { composition, name }),
          )
        ).composition
      : (
          await api(
            `${base}/media/rename`,
            z.object({ path: z.string() }),
            json("POST", {
              path: composition,
              name: `${name}${composition.slice(composition.lastIndexOf("."))}`,
            }),
          )
        ).path;
    followTimeline(projectId, composition, renamed);
    return renamed;
  } finally {
    renaming.delete(key);
  }
}

/** Keeps editing a timeline whose file moved, at the same frame and selection. */
function followTimeline(projectId: string, from: string, to: string) {
  const state = useTimeline.getState();
  if (state.projectId !== projectId || from === to) return;
  const left = levels.get(level(projectId, from));
  if (left) levels.set(level(projectId, to), left);
  const place = placeOf(projectId, from);
  if (place) keepPlace(projectId, to, place);
  if (state.parents.includes(from)) {
    useTimeline.setState({
      parents: state.parents.map((path) => (path === from ? to : path)),
    });
    return;
  }
  if (state.composition !== from) return;
  levels.set(level(projectId, to), state.selection);
  keepPlace(projectId, to, { frame: useTransport.getState().frame });
  go(projectId, to, state.parents);
}
onTimelineRenamed(followTimeline);

// A timeline whose file went away, as when its duplication is undone, leaves for the main one.
onCompositionGone((projectId) => {
  if (!renaming.has(level(projectId, useTimeline.getState().composition)))
    go(projectId, ROOT_COMPOSITION, []);
});

/** Goes back to what a composition was opened from, once its file is deleted. */
export function leaveDeleted(projectId: string, path: string) {
  const { composition, parents } = useTimeline.getState();
  const open = [...parents, composition];
  const at = open.indexOf(path);
  if (at >= 0)
    go(
      projectId,
      open[at - 1] ?? ROOT_COMPOSITION,
      open.slice(0, Math.max(0, at - 1)),
    );
}

/** The project file a sub-composition host plays, or null for any other clip. */
export function hostedComposition(clip: Clip, composition: string) {
  return clip.kind === "composition" && clip.src
    ? localMediaPath(composition, clip.src)
    : null;
}

/**
 * Opens the composition a host clip plays, at the frame under the playhead when the playhead is
 * on the clip. False when the clip hosts none.
 */
export function openHost(
  projectId: string,
  clip: Clip,
  /** What was pressed in it, which the open scene shows at the same moment and picks. */
  place?: ScenePlace,
) {
  const { composition, parents, view } = useTimeline.getState();
  const path = hostedComposition(clip, composition);
  if (!path || !view) return false;
  if (path === composition || parents.includes(path)) {
    showToast(`${path} is already open above this one.`, null, {
      tone: "info",
      transient: true,
    });
    return true;
  }
  const at = useTransport.getState().frame;
  // A level opened before keeps its playhead; the first visit starts at the frame the parent shows.
  const first =
    (place || !levels.has(level(projectId, path))) &&
    at >= clip.start &&
    at < clipEnd(clip);
  // The scene's own time the parent shows, read on the scene's grid.
  const scene = first
    ? sourceAt(
        resolveClip(clip, view.timeline.fps),
        frames(at, view.timeline.fps),
      )
    : null;
  if (place)
    pickWhenShown({
      scope: { projectId, composition: path },
      place,
      pick: (part) => {
        const state = useTimeline.getState();
        if (state.projectId === projectId && state.composition === path)
          selectPart(part.clipId, part.id);
      },
    });
  go(
    projectId,
    path,
    [...parents, composition],
    scene === null ? undefined : (fps) => frameShowing(scene, fps),
  );
  return true;
}

let opening = 0;

/**
 * Opens a clip as double-click and Enter do. Captions files Cutroom generated open in Script, whose
 * settings survive the next regeneration; other hosts open their composition. False when the clip
 * hosts none.
 */
export async function openClip(projectId: string, clip: Clip) {
  const request = ++opening;
  if (!clip.captions) return openHost(projectId, clip);
  const { composition } = useTimeline.getState();
  const listed = await api(
    `/projects/${projectId}/captions/files?composition=${encodeURIComponent(composition)}`,
    CaptionsFilesSchema,
  ).catch((error: unknown) => {
    showToast(error instanceof Error ? error.message : String(error));
    return null;
  });
  // A later open, or leaving this composition, wins over an answer that arrives late.
  const state = useTimeline.getState();
  if (
    !listed ||
    request !== opening ||
    state.projectId !== projectId ||
    state.composition !== composition
  )
    return true;
  const file = hostedComposition(clip, composition);
  const generated = listed.files.find((item) => item.file === file);
  if (!generated) return openHost(projectId, clip);
  useWorkspace.setState({
    left: true,
    leftPanel: "script",
    scriptTranscript: generated.transcriptId,
  });
  return true;
}

/** Returns to a composition this one was opened from, by default the one just above. */
export function leaveComposition(projectId: string, to?: string) {
  const { parents } = useTimeline.getState();
  const index = to === undefined ? parents.length - 1 : parents.indexOf(to);
  const target = parents[index];
  if (target === undefined) return false;
  go(projectId, target, parents.slice(0, index));
  return true;
}

/**
 * Opens any composition of the project, from a note or the composition list, at `seconds` when
 * given. A timeline opens in place of the one shown, as its equal. A scene that is not open above
 * this one opens from the timeline being edited.
 */
export function openComposition(
  projectId: string,
  composition: string,
  seconds?: number,
  onPositioned?: () => void,
) {
  const frame =
    seconds === undefined ? undefined : (fps: Fps) => toFrames(seconds, fps);
  const {
    parents,
    composition: open,
    projectId: shown,
  } = useTimeline.getState();
  if (shown !== projectId) {
    if (!isTimelinePath(composition)) return;
    early = { projectId, composition };
    saveOpen(projectId, composition);
    return;
  }
  const index = parents.indexOf(composition);
  const nextParents =
    index >= 0
      ? parents.slice(0, index)
      : isTimelinePath(composition)
        ? []
        : [parents[0] ?? open];
  return go(projectId, composition, nextParents, frame, onPositioned);
}
