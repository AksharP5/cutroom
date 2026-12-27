import type { EditorContext, SelectedClip } from "../../shared/editor";
import { NO_CLIP } from "../../shared/preview";
import { clipEnd, frameTime } from "../../shared/timeline/apply";
import { clipName } from "../../shared/timeline/labels";
import type { Clip, Fps, TimelineView } from "../../shared/timeline/schema";
import type { Selection } from "../timeline/selection";
import { frameCaptureUrl } from "../review";
import { pictureBox } from "./preview";
import { useTimeline } from "./timeline";
import { useTransport } from "./transport";

const selectedClips = (view: TimelineView) => {
  const { ids } = useTimeline.getState().selection;
  return view.timeline.clips.filter((clip) => ids.has(clip.id));
};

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

/** What the agent is told about the editor with each message: the open composition, the clips selected in it, and the In and Out marks. */
export function editorContext(): EditorContext {
  const { frame, fps, duration, state, range } = useTransport.getState();
  const { view, composition, selection } = useTimeline.getState();
  const clips = view
    ? selectedClips(view).map((clip) => describe(clip, view, selection.part))
    : [];
  return {
    currentTime: frameTime(frame, fps),
    duration: frameTime(duration, fps),
    isPlaying: state.kind !== "stopped",
    compositionPath: composition,
    selectedElementIds: clips.map((clip) => clip.id),
    selectedClips: clips,
    ...(selection.part?.clip === NO_CLIP && {
      selectedPart: selection.part.id,
    }),
    ...((range.in !== null || range.out !== null) && {
      range: { in: seconds(range.in, fps), out: seconds(range.out, fps) },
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
function selectionSnapshot(projectId: string) {
  const { view } = useTimeline.getState();
  const clip = view && selectedClips(view)[0];
  if (!view || !clip) return null;
  const { frame, fps } = useTransport.getState();
  const currentTime = frameTime(frame, fps);
  const shown = pictureBox.current();
  const box = shown?.clipId === clip.id && !shown.part ? shown.box : null;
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
  let request = new AbortController();
  // Each message carries the selection already; this copy is best effort, so a failed or
  // superseded write is dropped.
  const put = (selection: ReturnType<typeof selectionSnapshot>) =>
    fetch(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ selection }),
      signal: request.signal,
      keepalive: selection === null,
    }).catch(() => {});
  // The viewer reports a clip's box just after it is selected, then on every frame it moves.
  // Only the first report matters, so the box is listened to only while one is missing.
  let awaitingBox = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const publish = () => {
    const { view, selection, projectId: shown } = useTimeline.getState();
    if (shown !== projectId) return;
    const primary = view && selectedClips(view)[0];
    const shownBox = pictureBox.current();
    const boxed =
      shownBox?.box != null &&
      !shownBox.part &&
      shownBox.clipId === primary?.id;
    awaitingBox = primary != null && !boxed;
    const key = `${view?.composition}\n${boxed}\n${[...selection.ids].join("\n")}`;
    if (key === last) return;
    last = key;
    request.abort();
    request = new AbortController();
    void put(selectionSnapshot(projectId));
  };
  // Off the input path: a selection paints first, then the copy is sent.
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(publish, 0);
  };
  publish();
  const timelineChanged = useTimeline.subscribe(schedule);
  const boxChanged = pictureBox.subscribe(() => {
    if (awaitingBox) schedule();
  });
  return () => {
    timelineChanged();
    boxChanged();
    clearTimeout(timer);
    request.abort();
    request = new AbortController();
    void put(null);
  };
}
