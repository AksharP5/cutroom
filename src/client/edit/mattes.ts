import { create } from "zustand";
import { api, json, subscribeProjectEvents } from "../api";
import { localMediaPath } from "../../shared/media";
import {
  MatteStatusSchema,
  clipMatte,
  clipSourceRange,
} from "../../shared/matte";
import type { MatteStatus } from "../../shared/matte";
import type { Clip, Fps } from "../../shared/timeline/schema";
import { useTimeline } from "./timeline";

/** The open project's matte jobs and mattes, as the server reports them. */
export const useMattes = create<{
  projectId: string | null;
  status: MatteStatus | null;
}>(() => ({ projectId: null, status: null }));

const path = (projectId: string) =>
  `/projects/${encodeURIComponent(projectId)}/mattes`;
const SYNC_MS = 300;

let activeWatch: AbortSignal | null = null;

function receiveStatus(
  projectId: string,
  watch: AbortSignal | null,
  status: MatteStatus,
) {
  const current = useMattes.getState();
  if (watch !== activeWatch || current.projectId !== projectId) return;
  const previous = current.status?.observation;
  if (previous !== undefined && (status.observation ?? -1) <= previous) return;
  useMattes.setState({ status });
}

async function readStatus(projectId: string, url: string, init?: RequestInit) {
  const watch = activeWatch;
  const status = await api(url, MatteStatusSchema, init);
  receiveStatus(projectId, watch, status);
}

/** Asks the server to queue whatever the open timeline's Remove clips lack. */
export function syncMattes(projectId: string) {
  const composition = useTimeline.getState().composition;
  return readStatus(
    projectId,
    `${path(projectId)}/sync?composition=${encodeURIComponent(composition)}`,
    json("POST"),
  );
}

export function stopMatte(projectId: string, job: string) {
  return readStatus(
    projectId,
    `${path(projectId)}/${encodeURIComponent(job)}`,
    json("DELETE"),
  );
}

/** Runs a failed range again. */
export function retryMatte(
  projectId: string,
  request: { src: string; from: number; to: number },
) {
  return readStatus(
    projectId,
    path(projectId),
    json("POST", {
      ...request,
      retry: true,
      composition: useTimeline.getState().composition,
    }),
  );
}

export const downloadMatteModel = () =>
  fetch("/api/cutroom/mattes/model", { method: "POST" });
export const cancelMatteModel = () =>
  fetch("/api/cutroom/mattes/model", { method: "DELETE" });

/**
 * Follows the project's matte events, and after each timeline change that leaves a clip with its
 * background removed, asks for any frames it lacks.
 */
export function watchMattes(projectId: string, signal: AbortSignal) {
  activeWatch = signal;
  useMattes.setState({ projectId, status: null });
  const load = () =>
    void readStatus(projectId, path(projectId), { signal }).catch(() => {});
  load();
  const stopReady = subscribeProjectEvents(projectId, "ready", load);
  const stopEvents = subscribeProjectEvents(projectId, "matte", (event) => {
    const status = MatteStatusSchema.safeParse(JSON.parse(event.data));
    if (status.success) receiveStatus(projectId, signal, status.data);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopTimeline = useTimeline.subscribe((state, previous) => {
    if (state.projectId !== projectId || state.view === previous.view) return;
    // A timeline with no Remove clip, before or after, asks nothing, so most edits cost
    // nothing here. One that just lost its last lets its jobs go.
    const removing = (view: typeof state.view) =>
      view?.timeline.clips.some((clip) => clip.background) ?? false;
    if (!removing(state.view) && !removing(previous.view)) return;
    clearTimeout(timer);
    timer = setTimeout(
      () => void syncMattes(projectId).catch(() => {}),
      SYNC_MS,
    );
  });
  signal.addEventListener("abort", () => {
    stopEvents();
    stopReady();
    stopTimeline();
    clearTimeout(timer);
    if (activeWatch !== signal) return;
    activeWatch = null;
    useMattes.setState({ projectId: null, status: null });
  });
}

/** The source range and matte state of a clip with its background removed; null otherwise. */
export function clipMatteState(
  status: MatteStatus | null,
  composition: string,
  clip: Clip,
  fps: Fps,
) {
  if (!clip.background || !status) return null;
  const range = clipSourceRange(clip, fps);
  const src = range && localMediaPath(composition, clip.src!);
  if (!range || !src) return null;
  return { src, ...range, ...clipMatte(status, src, range.from, range.to) };
}
export type ClipMatteState = NonNullable<ReturnType<typeof clipMatteState>>;

export function useClipMatte(clip: Clip | null | undefined) {
  const status = useMattes((state) => state.status);
  const view = useTimeline((state) => state.view);
  if (!clip || !view) return null;
  return clipMatteState(status, view.composition, clip, view.timeline.fps);
}

/**
 * What the viewer draws ahead of a save: Shrink or Soften while dragged, and the clip whose matte
 * Show matte draws in black and white.
 */
export const useMatteView = create<{
  draft: { clipId: string; shrink: number; soften: number } | null;
  shown: string | null;
}>(() => ({ draft: null, shown: null }));
