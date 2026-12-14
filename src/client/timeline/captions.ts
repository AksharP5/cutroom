import { useEffect, useRef } from "react";
import { z } from "zod";
import { api, subscribeProjectEvents } from "../api";
import { CaptionsListSchema } from "../components/CaptionControls";
import {
  editsLanding,
  hasPendingTimelineSaves,
  useTimeline,
} from "../edit/timeline";
import { localMediaPath } from "../../shared/media";
import type { Clip } from "../../shared/timeline/schema";

/** One caption line, in seconds of its captions file, so it stays on its words as the clip moves. */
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
 * Reads the lines of the captions clips in `clips` and hands them to `show`. The server keeps
 * only the lines inside a captions clip, so they are read again when a captions file changes and
 * when a captions clip trims or changes length. Moving the clip carries its lines without a read.
 * Other edits, zooming and scrolling read nothing.
 */
export function useCaptionLines(
  projectId: string,
  composition: string,
  clips: readonly Clip[],
  show: (lines: CaptionLines) => void,
) {
  const showRef = useRef(show);
  showRef.current = show;
  const request = useRef(() => {});
  const hosts = clips.filter((clip) => clip.captions && clip.src);
  const files = hosts
    .flatMap((clip) => localMediaPath(composition, clip.src!) ?? [])
    .join("\n");
  const played = hosts
    .map((clip) => `${clip.id} ${clip.duration} ${clip.mediaStart}`)
    .join("\n");

  useEffect(() => {
    if (!files) {
      showRef.current(new Map());
      return;
    }
    const closing = new AbortController();
    const watched = new Set(files.split("\n"));
    const versions = new Map<string, string | null>();
    // Edits on screen, including a held key's, land before a read, so it sees what they made.
    const settled = async () => {
      for (;;) {
        await editsLanding(projectId, composition);
        if (!hasPendingTimelineSaves() || closing.signal.aborted) return;
        await new Promise<void>((resolve) => {
          const stop = useTimeline.subscribe(() => {
            stop();
            resolve();
          });
          closing.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      }
    };
    let reading = false;
    /** Something changed after the read in flight was sent. */
    let stale = false;
    const read = async () => {
      reading = true;
      try {
        for (;;) {
          await settled();
          if (closing.signal.aborted) return;
          stale = false;
          const { captions } = await api(
            `/projects/${projectId}/captions`,
            CaptionsListSchema,
            { signal: closing.signal },
          );
          if (closing.signal.aborted) return;
          if (stale) continue;
          showRef.current(
            new Map(
              captions
                .filter((view) => view.sourceFile === composition)
                .map((view) => [
                  view.clipId,
                  view.cues.map((cue) => ({
                    start: cue.start - view.origin,
                    end: cue.end - view.origin,
                    text: cue.text,
                  })),
                ]),
            ),
          );
          return;
        }
      } finally {
        reading = false;
      }
    };
    request.current = () => {
      if (reading) stale = true;
      else
        void read().catch((error: unknown) => {
          if (!closing.signal.aborted)
            console.warn("Caption lines failed to load", error);
        });
    };
    request.current();
    const stop = subscribeProjectEvents(projectId, "file-change", (event) => {
      const change = FileChangeSchema.safeParse(JSON.parse(event.data)).data;
      if (!change || !watched.has(change.path)) return;
      if (versions.get(change.path) === change.version) return;
      versions.set(change.path, change.version);
      request.current();
    });
    return () => {
      closing.abort();
      stop();
      request.current = () => {};
    };
  }, [projectId, composition, files]);
  useEffect(() => request.current(), [played]);
}
