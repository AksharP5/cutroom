import { useEffect, useRef } from "react";
import { z } from "zod";
import { api, subscribeProjectEvents } from "../api";
import { CaptionsFilesSchema } from "../../shared/captions";
import { localMediaPath } from "../../shared/media";
import type { Clip } from "../../shared/timeline/schema";

/** One caption line, in seconds of its captions file. */
export interface CaptionLine {
  start: number;
  end: number;
  text: string;
}
/** Each captions file's lines, by project path. */
export type CaptionLines = ReadonlyMap<string, readonly CaptionLine[]>;

const FileChangeSchema = z.object({
  path: z.string(),
  version: z.string().nullable(),
});

/**
 * Reads the lines of the captions files that the captions clips in `clips` play, and hands them
 * to `show`. Every clip playing a file draws its lines from its own source in, so moving,
 * trimming or splitting a captions clip reads nothing. They are read again only when one of those
 * files changes.
 */
export function useCaptionLines(
  projectId: string,
  composition: string,
  clips: readonly Clip[],
  show: (lines: CaptionLines) => void,
) {
  const showRef = useRef(show);
  showRef.current = show;
  const files = [
    ...new Set(
      clips.flatMap((clip) =>
        clip.captions && clip.src
          ? (localMediaPath(composition, clip.src) ?? [])
          : [],
      ),
    ),
  ]
    .sort()
    .join("\n");

  useEffect(() => {
    if (!files) {
      showRef.current(new Map());
      return;
    }
    const closing = new AbortController();
    const watched = new Set(files.split("\n"));
    const versions = new Map<string, string | null>();
    let reading = false;
    /** A file changed after the read in flight was sent. */
    let stale = false;
    const read = async () => {
      reading = true;
      try {
        do {
          stale = false;
          const { files } = await api(
            `/projects/${projectId}/captions/files?composition=${encodeURIComponent(composition)}`,
            CaptionsFilesSchema,
            { signal: closing.signal },
          );
          if (closing.signal.aborted) return;
          if (!stale)
            showRef.current(
              new Map(files.map(({ file, lines }) => [file, lines])),
            );
        } while (stale);
      } finally {
        reading = false;
      }
    };
    const request = () => {
      if (reading) stale = true;
      else
        void read().catch((error: unknown) => {
          if (!closing.signal.aborted)
            console.warn("Caption lines failed to load", error);
        });
    };
    request();
    const stop = subscribeProjectEvents(projectId, "file-change", (event) => {
      const change = FileChangeSchema.safeParse(JSON.parse(event.data)).data;
      if (!change || !watched.has(change.path)) return;
      if (versions.get(change.path) === change.version) return;
      versions.set(change.path, change.version);
      request();
    });
    return () => {
      closing.abort();
      stop();
    };
  }, [projectId, composition, files]);
}
