import { useEffect, useRef } from "react";
import { z } from "zod";
import { api, subscribeProjectEvents } from "../api";
import { CaptionsListSchema } from "../components/CaptionControls";
import { editsLanding, useTimeline } from "../edit/timeline";
import { frameTime } from "../../shared/timeline/time";
import type { Clip } from "../../shared/timeline/schema";

/** One caption line, in seconds of its captions file, so it stays on its words as the clip moves or trims. */
export interface CaptionLine {
  start: number;
  end: number;
  text: string;
}
/** Each captions clip's lines, by clip id. */
export type CaptionLines = ReadonlyMap<string, readonly CaptionLine[]>;

const FileChangeSchema = z.object({
  path: z.string(),
  version: z.string().nullable(),
});

/**
 * Reads the lines of the captions clips in `clips` and hands them to `show`. They are read when
 * the captions clips change and when a captions file does, so edits that leave captions alone,
 * and zooming or scrolling, read nothing.
 */
export function useCaptionLines(
  projectId: string,
  composition: string,
  clips: readonly Clip[],
  show: (lines: CaptionLines) => void,
) {
  const showRef = useRef(show);
  showRef.current = show;
  const hosts = clips
    .flatMap((clip) => (clip.captions ? [`${clip.id}\n${clip.src}`] : []))
    .join("\n");

  useEffect(() => {
    if (!hosts) {
      showRef.current(new Map());
      return;
    }
    const files = new Set(hosts.split("\n").filter((_, index) => index % 2));
    const closing = new AbortController();
    let reading: AbortController | null = null;
    const versions = new Map<string, string | null>();
    const shown = () => {
      const { view } = useTimeline.getState();
      return view?.composition === composition ? view.timeline : null;
    };
    const placements = () =>
      shown()
        ?.clips.filter((clip) => clip.captions)
        .map((clip) => `${clip.id} ${clip.start} ${clip.mediaStart}`)
        .join() ?? "";
    // The lines are in timeline seconds as the server placed the clip, so they are read and placed
    // once the edits on screen have their answers.
    const landed = async () => {
      await editsLanding(projectId, composition);
    };
    const load = async (): Promise<void> => {
      reading?.abort();
      const request = new AbortController();
      reading = request;
      const signal = AbortSignal.any([closing.signal, request.signal]);
      await landed();
      if (signal.aborted) return;
      const sent = placements();
      const { captions } = await api(
        `/projects/${projectId}/captions`,
        CaptionsListSchema,
        { signal },
      );
      await landed();
      if (signal.aborted) return;
      if (placements() !== sent) return load();
      const timeline = shown();
      if (!timeline) return;
      const byId = new Map(timeline.clips.map((clip) => [clip.id, clip]));
      const lines = new Map<string, CaptionLine[]>();
      for (const view of captions) {
        const clip = byId.get(view.clipId);
        if (view.sourceFile !== composition || !clip) continue;
        const offset =
          (clip.mediaStart ?? 0) - frameTime(clip.start, timeline.fps);
        lines.set(
          clip.id,
          view.cues.map((cue) => ({
            start: cue.start + offset,
            end: cue.end + offset,
            text: cue.text,
          })),
        );
      }
      showRef.current(lines);
    };
    const reload = () =>
      void load().catch((error: unknown) => {
        if (!closing.signal.aborted && !reading?.signal.aborted)
          console.warn("Caption lines failed to load", error);
      });
    reload();
    const stop = subscribeProjectEvents(projectId, "file-change", (event) => {
      const change = FileChangeSchema.safeParse(JSON.parse(event.data)).data;
      if (!change || !files.has(change.path)) return;
      if (versions.get(change.path) === change.version) return;
      versions.set(change.path, change.version);
      reload();
    });
    return () => {
      closing.abort();
      stop();
    };
  }, [projectId, composition, hosts]);
}
