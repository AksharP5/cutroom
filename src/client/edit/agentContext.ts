import type { EditorContext, SelectedClip } from "../../shared/editor";
import { NO_CLIP } from "../../shared/preview";
import type { PictureBox } from "../../shared/preview";
import { clipEnd, frameTime } from "../../shared/timeline/apply";
import { clipName } from "../../shared/timeline/labels";
import type {
  Clip,
  Fps,
  KeyframeProperty,
  TimelineView,
} from "../../shared/timeline/schema";
import { pickKeyframes } from "../timeline/keyframeGroup";
import { clipsAtEditPoint } from "../timeline/selection";
import type { Selection } from "../timeline/selection";
import { placedMedia } from "../timeline/gesture";
import { frameCaptureUrl } from "../review";
import { playheadPlacementFrame } from "./placeMedia";
import { pictureBox } from "./preview";
import { sourcePlayer, sourceRange, useSource } from "./source";
import { useTimeline } from "./timeline";
import { transitionEdit } from "./transitionEdit";
import { useTransport } from "./transport";
import type { TransportState } from "./transport";

const describe = (
  clip: Clip,
  view: TimelineView,
  part: Selection["part"],
): SelectedClip => ({
  id: clip.id,
  name: clipName(clip),
  kind: clip.kind,
  start: frameTime(clip.start, view.timeline.fps),
  end: frameTime(clipEnd(clip), view.timeline.fps),
  ...(part?.clip === clip.id && { part: part.id }),
});

const seconds = (frame: number | null, fps: Fps) =>
  frame === null ? null : frameTime(frame, fps);

function selectedTarget(
  { timeline }: TimelineView,
  { gap, editPoint, transition, scene, keyframes }: Selection,
  linked: boolean,
): EditorContext["selectedTarget"] {
  if (gap)
    return {
      kind: "gap",
      track: gap.track,
      fromFrame: gap.from,
      toFrame: gap.to,
    };
  if (scene) return { kind: "scene", fromFrame: scene.from, toFrame: scene.to };
  if (editPoint) {
    const cut = clipsAtEditPoint(timeline, editPoint);
    if (cut)
      return {
        kind: "editPoint",
        from: cut.from?.id,
        to: cut.to?.id,
        mode: editPoint.mode,
        linked,
      };
  }
  if (transition) {
    const to = timeline.clips.find((clip) => clip.id === transition);
    const cut = to && transitionEdit(timeline, to, linked);
    if (cut)
      return {
        kind: "transition",
        cuts: cut.matches.map(([left, right]) => ({
          from: left.id,
          to: right.id,
          linked: false,
        })),
      };
  }
  if (keyframes) {
    const clip = timeline.clips.find(({ id }) => id === keyframes.clip);
    if (!clip) return;
    const clipFrames: Partial<Record<KeyframeProperty, number[]>> = {};
    for (const { property, frame } of pickKeyframes(clip, keyframes.keys))
      (clipFrames[property] ??= []).push(frame);
    return { kind: "keyframes", clipId: clip.id, clipFrames };
  }
}

/** Capture the edit and visible source when the user sends or queues a message. */
export function editorContext(projectId: string): EditorContext | null {
  const {
    projectId: open,
    view,
    composition,
    selection,
    linkedSelection,
  } = useTimeline.getState();
  if (open !== projectId || view?.composition !== composition) return null;
  const { frame, fps, duration, state, range } = useTransport.getState();
  const clips = selection.ids.size
    ? view.timeline.clips
        .filter((clip) => selection.ids.has(clip.id))
        .map((clip) => describe(clip, view, selection.part))
    : [];
  return {
    currentTime: frameTime(frame, fps),
    sourceViewer: visibleSource(composition),
    duration: frameTime(duration, fps),
    isPlaying: playing(state),
    compositionPath: composition,
    revision: view.revision,
    selectedElementIds: clips.map((clip) => clip.id),
    selectedClips: clips,
    selectedTarget: selectedTarget(view, selection, linkedSelection),
    ...(selection.part?.clip === NO_CLIP && {
      selectedPart: selection.part.id,
    }),
    ...((range.in !== null || range.out !== null) && {
      range: { in: seconds(range.in, fps), out: seconds(range.out, fps) },
    }),
  };
}

const playing = ({ kind }: TransportState) =>
  kind === "playing" || kind === "shuttle";

function visibleSource(composition: string): EditorContext["sourceViewer"] {
  const { shown, file } = useSource.getState();
  const media = shown && sourceRange();
  if (!media) return;
  const { frame, fps, range, state } = sourcePlayer.use.getState();
  const origin = file?.start ?? 0;
  const placed = placedMedia(media, fps, composition);
  return {
    currentTime: origin + frameTime(frame, fps),
    isPlaying: playing(state),
    range: {
      in: range.in === null ? null : origin + frameTime(range.in, fps),
      out: range.out === null ? null : origin + frameTime(range.out, fps),
    },
    placementFrame: playheadPlacementFrame(),
    durationFrames: placed.frames,
    ...(media.library
      ? { libraryItem: media.library.name, startFrame: range.in ?? 0 }
      : {
          path: media.path,
          kind: media.kind,
          src: placed.src,
          mediaStart: media.start ?? 0,
          hasAudio: media.hasAudio,
        }),
  };
}

const tagNames: Record<Clip["kind"], string> = {
  video: "video",
  audio: "audio",
  voiceover: "audio",
  image: "img",
  composition: "div",
  element: "div",
};

/**
 * HyperFrames' selection snapshot for the first selected clip, the shape `hyperframes preview
 * --context` reads from `/api/projects/:id/selection`. Only the clip's own project data goes in.
 */
function selectionSnapshot(
  projectId: string,
  view: TimelineView,
  clip: Clip,
  box: PictureBox | null,
) {
  const { frame, fps } = useTransport.getState();
  const currentTime = frameTime(frame, fps);
  return {
    schemaVersion: 1,
    projectId,
    compositionPath: view.composition,
    sourceFile: view.composition,
    label: clipName(clip),
    tagName: tagNames[clip.kind],
    thumbnailUrl: frameCaptureUrl(projectId, {
      time: currentTime,
      compositionPath: view.composition,
    }),
    currentTime,
    target: { id: clip.id, selector: `#${CSS.escape(clip.id)}` },
    boundingBox: {
      x: box?.x ?? 0,
      y: box?.y ?? 0,
      width: box?.width ?? 0,
      height: box?.height ?? 0,
    },
    textContent: clip.text,
    dataAttributes: {},
    inlineStyles: {},
    computedStyles: {},
    textFields: [],
    capabilities: {},
  };
}

/**
 * Keeps HyperFrames' selection route in step with the timeline selection, so an agent can read
 * what the person selected mid-turn. Returns the unsubscribe.
 */
export function publishSelection(projectId: string) {
  const url = `/api/projects/${encodeURIComponent(projectId)}/selection`;
  let last: string | undefined;
  let request: AbortController | undefined;
  const put = (selection: ReturnType<typeof selectionSnapshot> | null) => {
    const body = JSON.stringify({ selection });
    if (body === last) return;
    last = body;
    request?.abort();
    request = new AbortController();
    // The copy is best effort. The next message carries the editor's own selection too.
    void fetch(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
      signal: request.signal,
      keepalive: selection === null,
    }).catch(() => {});
  };
  let awaitingBox: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let immediate = false;
  const publish = () => {
    immediate = false;
    const { view, selection, projectId: shown } = useTimeline.getState();
    if (shown !== projectId) return;
    const clip = selection.ids.size
      ? view?.timeline.clips.find((item) => selection.ids.has(item.id))
      : null;
    // A settled frame can already be queued when the next drag starts.
    if (clip && pictureBox.drafting(clip.id)) return;
    const current = pictureBox.current();
    const box =
      current && current.clipId === clip?.id && !current.part
        ? current.box
        : null;
    awaitingBox = box ? undefined : clip?.id;
    put(view && clip ? selectionSnapshot(projectId, view, clip, box) : null);
  };
  // Keep the selection itself off the input path. Movement can produce a box every frame:
  // send the first one, then the final position once the playhead has settled.
  const schedule = (when: "now" | "settled") => {
    if (immediate) return;
    immediate = when === "now";
    clearTimeout(timer);
    timer = setTimeout(publish, immediate ? 0 : 80);
  };
  publish();
  const timelineChanged = useTimeline.subscribe((current, before) => {
    if (current.selection !== before.selection || current.view !== before.view)
      schedule("now");
  });
  const boxChanged = pictureBox.subscribe(() => {
    const current = pictureBox.current();
    if (current && pictureBox.drafting(current.clipId)) return;
    if (current?.box && !current.part && current.clipId === awaitingBox)
      schedule("now");
    else if (useTransport.getState().state.kind === "stopped")
      schedule("settled");
  });
  const stopped = useTransport.subscribe(({ state, frame }, before) => {
    if (
      state.kind === "stopped" &&
      (before.state.kind !== "stopped" || frame !== before.frame) &&
      useTimeline.getState().selection.ids.size
    )
      schedule("settled");
  });
  return () => {
    timelineChanged();
    boxChanged();
    stopped();
    clearTimeout(timer);
    put(null);
  };
}
