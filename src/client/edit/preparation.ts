import { z } from "zod";
import { create } from "zustand";
import { api } from "../api";
import { localMediaPath } from "../../shared/media";
import { JobStateSchema } from "../../shared/jobs";
import type { Clip } from "../../shared/timeline/schema";
import { useTimeline } from "./timeline";

const SourcesSchema = z.object({
  media: z.array(
    z.object({ mediaPath: z.string(), proxy: JobStateSchema.optional() }),
  ),
  nextOffset: z.number().nullable(),
});
const POLL_MS = 1000;

/**
 * Videos whose editing proxy is still being made, by project path, with how much of it is made.
 * Empty once every proxy is done, so nothing reads or draws it the rest of the time.
 */
export const usePreparation = create<{
  progress: ReadonlyMap<string, number>;
}>(() => ({ progress: new Map() }));

/** The project path a clip's media plays from, when it is a video that can need a proxy. */
export const clipVideoPath = (composition: string, clip: Clip) =>
  clip.kind === "video" && clip.src
    ? localMediaPath(composition, clip.src)
    : null;

/**
 * Asks the server how far each of the project's videos is prepared, once when the timeline's
 * videos change and every second while any is still being prepared.
 */
export function watchPreparation(projectId: string, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  /** The timeline's videos changed during a read, which may not have seen them. */
  let stale = false;
  /**
   * Videos whose proxy has reported running. Until the server probes a video it reports a queued
   * job even for one that plays as it is, so a queued video shows only once it has run.
   */
  const started = new Set<string>();
  const videos = () => {
    const { view, composition } = useTimeline.getState();
    return {
      composition,
      paths: new Set(
        view?.timeline.clips.flatMap(
          (clip) => clipVideoPath(composition, clip) ?? [],
        ),
      ),
    };
  };
  const read = async (): Promise<void> => {
    clearTimeout(timer);
    if (signal.aborted) return;
    if (reading) {
      stale = true;
      return;
    }
    reading = true;
    stale = false;
    // Asking about a video starts its proxy, so ask only about the open timeline's.
    const { composition, paths } = videos();
    const progress = new Map<string, number>();
    let pending = false;
    try {
      for (
        let offset: number | null = paths.size ? 0 : null;
        offset !== null;
      ) {
        const page: z.infer<typeof SourcesSchema> = await api(
          `/projects/${encodeURIComponent(projectId)}/media/sources?${new URLSearchParams({ composition, limit: "100", offset: String(offset) })}`,
          SourcesSchema,
          { signal },
        );
        for (const { mediaPath, proxy } of page.media) {
          if (!paths.has(mediaPath)) continue;
          if (proxy?.status !== "queued" && proxy?.status !== "running")
            continue;
          pending = true;
          if (proxy.status === "running") started.add(mediaPath);
          if (started.has(mediaPath)) progress.set(mediaPath, proxy.progress);
        }
        offset = page.nextOffset;
      }
    } catch {
      // A failed read changes nothing shown; the next one tries again.
      if (!signal.aborted) timer = setTimeout(() => void read(), POLL_MS);
      return;
    } finally {
      reading = false;
    }
    if (signal.aborted) return;
    if (stale) return read();
    const shown = usePreparation.getState().progress;
    if (
      progress.size !== shown.size ||
      [...progress].some(([path, made]) => shown.get(path) !== made)
    )
      usePreparation.setState({ progress });
    // A video still queued is read again too, so it shows once it runs.
    if (pending) timer = setTimeout(() => void read(), POLL_MS);
  };
  const key = () => {
    const { composition, paths } = videos();
    return [composition, ...[...paths].sort()].join("\n");
  };
  let watched = key();
  void read();
  const stop = useTimeline.subscribe((state, previous) => {
    if (state.projectId !== projectId || state.view === previous.view) return;
    const next = key();
    if (next === watched) return;
    watched = next;
    void read();
  });
  signal.addEventListener("abort", () => {
    stop();
    clearTimeout(timer);
    usePreparation.setState({ progress: new Map() });
  });
}

/** How much of the footage at a frame is prepared: the least of its videos still being made. */
export function preparedAt(
  progress: ReadonlyMap<string, number>,
  frame: number,
): number | null {
  if (!progress.size) return null;
  const { view, composition } = useTimeline.getState();
  let least: number | null = null;
  for (const clip of view?.timeline.clips ?? []) {
    if (frame < clip.start || frame >= clip.start + clip.duration) continue;
    const path = clipVideoPath(composition, clip);
    const made = path === null ? undefined : progress.get(path);
    if (made !== undefined) least = Math.min(least ?? 1, made);
  }
  return least;
}
