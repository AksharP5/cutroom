import { create } from "zustand";
import { mediaKind, sourceUrl, VideoRangeSchema } from "../../shared/media";
import { clipName } from "../../shared/timeline/labels";
import type { Clip } from "../../shared/timeline/schema";
import { frameTime } from "../../shared/timeline/time";
import {
  activeVersion,
  canAddVersion,
  mediaVersions,
  versionOwner,
  versionPartners,
} from "../../shared/timeline/versions";
import { usePipeline } from "../pipeline/setting";
import { auditionPicture } from "./preview";
import { editTimeline, stillOpen, useTimeline } from "./timeline";
import { transport, useTransport } from "./transport";
import { PLAYBACK_START_LEAD_SECONDS } from "./viewerHandoff";
import { api } from "../api";
import { SourceViewSchema } from "../../shared/timeline/view";
import { showToast } from "../workspace";
import type { MediaDrag } from "../timeline/mediaDrag";

export function versionMediaTarget(
  state: ReturnType<typeof useTimeline.getState>,
  kind: MediaDrag["kind"],
) {
  if (!state.view || kind === "image") return undefined;
  const { clips } = state.view.timeline;
  const ofKind = clips.filter(
    (clip) =>
      state.selection.ids.has(clip.id) &&
      (kind === "video"
        ? clip.kind === "video"
        : clip.kind === "audio" || clip.kind === "voiceover") &&
      versionOwner(clips, clip) === clip,
  );
  return ofKind.length === 1 &&
    state.selection.ids.size ===
      1 +
        versionPartners(clips, ofKind[0]!).filter(({ id }) =>
          state.selection.ids.has(id),
        ).length
    ? ofKind[0]
    : undefined;
}

export function addClipVersion(
  clip: Clip,
  file?: Pick<MediaDrag, "path" | "start">,
) {
  const { projectId, view } = useTimeline.getState();
  if (!projectId || !view || !canAddVersion(clip, view.timeline)) return;
  const leaf = file?.path.split("/").at(-1);
  const name = leaf
    ?.slice(0, leaf.lastIndexOf("."))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  void editTimeline(projectId, `Added a version to ${clipName(clip)}`, () => [
    {
      type: "addVersion",
      clipId: clip.id,
      ...(file && {
        version: {
          name: name || leaf || "Take",
          src: sourceUrl(view.composition, file.path),
        },
        sourceSeconds: file.start ?? 0,
      }),
    },
  ]);
}

const SourceInfoSchema = SourceViewSchema.safeExtend({
  videoRange: VideoRangeSchema.optional(),
});

export async function addMediaVersion(
  projectId: string,
  clip: Clip,
  path: string,
) {
  const { composition } = useTimeline.getState();
  try {
    const marks = await api(
      `/projects/${encodeURIComponent(projectId)}/source-marks?path=${encodeURIComponent(path)}`,
      SourceInfoSchema,
    );
    if (!stillOpen(composition)) return;
    const state = useTimeline.getState();
    const kind = mediaKind(path)?.kind;
    if (
      state.projectId === projectId &&
      kind &&
      versionMediaTarget(state, kind)?.id === clip.id
    )
      addClipVersion(clip, {
        path,
        start: marks.in ?? marks.videoRange?.in ?? 0,
      });
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  }
}

/**
 * The preview can audition the versions of one clip. While its list is open, media keeps the
 * saved take, the shown take and the rows either side of it loaded. The document carrying them
 * starts loading when the pointer reaches the clip's versions button, and a selected title or
 * scene is prepared the same way. The compiler builds the active version as export does.
 */
export const useVersions = create(() => ({
  /** The clip whose versions list is open. */
  open: null as string | null,
  /** The clip whose versions button the pointer rests on, so its list is likely to open. */
  primed: null as string | null,
  /** The version the pointer or keys rest on in that list, which the picture plays. */
  hovered: null as number | null,
  /** The clip whose versions the shown document carries, and that document. */
  loaded: null as { clipId: string; gen: number } | null,
}));

const findClip = (id: string | null) =>
  id === null
    ? undefined
    : useTimeline
        .getState()
        .view?.timeline.clips.find((clip) => clip.id === id);

/** The clip whose versions the next preview document should carry, or null. */
export function auditionClip(): string | null {
  const { open, primed } = useVersions.getState();
  if (open ?? primed) return open ?? primed;
  const { selection } = useTimeline.getState();
  if (selection.ids.size !== 1) return null;
  const [id = null] = selection.ids;
  const clip = findClip(id);
  return clip?.versions && !mediaVersions(clip.kind) ? id : null;
}

/** The preview query that asks for a document carrying `clipId`'s versions. */
export const auditionQuery = (clipId: string | null) =>
  clipId === null ? "" : `&cutroom-audition=${encodeURIComponent(clipId)}`;

/** Where the playhead was before the list started playing a clip, to return to. */
let returnTo: {
  frame: number;
  playing: boolean;
  waitingFor?: { clipId: string; shortLoop: boolean };
} | null = null;

/** An audition uses the playhead temporarily, without moving the timeline under its menu. */
export function isAuditioning() {
  return returnTo !== null;
}

let shown: string | null = null;
/** Shows the hovered version, or the active one, in a document that carries them. */
function showVersion() {
  const { loaded, open, hovered } = useVersions.getState();
  const clip = findClip(loaded?.clipId ?? null);
  if (!loaded || !clip?.versions) return;
  const listed = open === clip.id;
  const index = listed && hovered !== null ? hovered : activeVersion(clip);
  const key = `${loaded.gen}:${clip.id}:${index}:${listed}`;
  if (key === shown) return;
  shown = key;
  auditionPicture(index, listed);
}
useVersions.subscribe(showVersion);
useTimeline.subscribe(showVersion);

/** Starts a cold audition when the preview owns playback or the GPU paints the current take. */
export function startReadyAudition(
  clipId: string | null,
  paintedTake?: number,
) {
  const { open, hovered } = useVersions.getState();
  const waiting = returnTo?.waitingFor;
  if (
    !returnTo ||
    !waiting ||
    waiting.clipId !== clipId ||
    open !== clipId ||
    hovered === null ||
    (paintedTake !== undefined &&
      (waiting.shortLoop || hovered !== paintedTake))
  )
    return;
  delete returnTo.waitingFor;
  if (useTransport.getState().state.kind === "stopped")
    transport.dispatch({ type: "toggle" });
}

function stopAudition() {
  useVersions.setState({ hovered: null });
  if (!returnTo) return;
  const prior = returnTo;
  transport.loopSpan(null);
  if (!prior.playing) transport.dispatch({ type: "stop" });
  transport.seek(prior.frame);
  if (prior.playing && useTransport.getState().state.kind === "stopped")
    transport.dispatch({ type: "toggle" });
  returnTo = null;
}

/** Plays `clip` in a loop showing version `index`, or with null stops and returns. */
export function hoverVersion(clip: Clip, index: number | null) {
  if (index === null) {
    stopAudition();
    return;
  }
  useVersions.setState({ hovered: index });
  if (returnTo !== null) return;
  const { frame, state, fps } = useTransport.getState();
  returnTo = { frame, playing: state.kind === "playing" };
  const { active, drawn, sourceRefusals } = usePipeline.getState();
  const source = clip.versions?.[index]?.src;
  const pipelineDrawsTake =
    active &&
    drawn.includes(clip.id) &&
    source !== undefined &&
    !sourceRefusals[source];
  // When paused, a cold native take can wait without starting the outgoing preview.
  // A loaded footage pipeline can draw a supported take immediately.
  const shortLoop =
    frameTime(clip.duration - 1, fps) <= PLAYBACK_START_LEAD_SECONDS;
  const waitForPreview =
    useVersions.getState().loaded?.clipId !== clip.id &&
    ((state.kind === "stopped" && !pipelineDrawsTake) || shortLoop);
  if (waitForPreview) returnTo.waitingFor = { clipId: clip.id, shortLoop };
  transport.loopSpan({ first: clip.start, end: clip.start + clip.duration });
  transport.seek(clip.start);
  if (!waitForPreview && useTransport.getState().state.kind === "stopped")
    transport.dispatch({ type: "toggle" });
}

let priming: ReturnType<typeof setTimeout> | undefined;
/**
 * Start loading a clip's versions once the pointer rests on its button, or stop with null. A
 * pointer passing over the button loads nothing, and leaving it never reloads the preview: the
 * loaded takes stay until the next reload that happens anyway.
 */
export function primeVersions(clipId: string | null) {
  clearTimeout(priming);
  if (clipId === null) {
    if (useVersions.getState().primed !== null)
      useVersions.setState({ primed: null });
    return;
  }
  priming = setTimeout(() => {
    if (useVersions.getState().primed !== clipId)
      useVersions.setState({ primed: clipId });
  }, 150);
}

export function openVersions(clipId: string) {
  useVersions.setState({ open: clipId, hovered: null });
}

export function closeVersions() {
  stopAudition();
  useVersions.setState({ open: null, hovered: null, primed: null });
}
