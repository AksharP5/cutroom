import { useEffect } from "react";
import { create } from "zustand";
import { z } from "zod";
import {
  BEATS_DIRECTORY,
  BeatFilesSchema,
  ClipBeatsSchema,
} from "../../shared/timeline/beats";
import type { Beat, BeatsEdit } from "../../shared/timeline/beats";
import { clipName } from "../../shared/timeline/labels";
import type { Clip } from "../../shared/timeline/schema";
import { ApiError, api, json, subscribeProjectEvents } from "../api";
import { showToast } from "../workspace";
import { afterTimelineEdits } from "./timeline";

/** Each media file's beats, by its path in the open project. */
export const useBeats = create<{
  files: ReadonlyMap<string, readonly Beat[]>;
}>(() => ({ files: new Map() }));

const FileChangeSchema = z.object({ path: z.string() });

/** Keeps the project's beats read, again whenever a beat file changes. */
export function useProjectBeats(projectId: string) {
  useEffect(() => {
    const closing = new AbortController();
    let latest = 0;
    const read = async () => {
      const sent = ++latest;
      const { files } = await api(
        `/projects/${encodeURIComponent(projectId)}/beats`,
        BeatFilesSchema,
        { signal: closing.signal },
      );
      if (sent === latest && !closing.signal.aborted)
        useBeats.setState({
          files: new Map(files.map(({ path, beats }) => [path, beats])),
        });
    };
    const request = () =>
      void read().catch((error: unknown) => {
        if (!closing.signal.aborted)
          console.warn("Beats failed to load", error);
      });
    request();
    const stop = subscribeProjectEvents(projectId, "file-change", (event) => {
      const change = FileChangeSchema.safeParse(JSON.parse(event.data)).data;
      if (change?.path.startsWith(`${BEATS_DIRECTORY}/`)) request();
    });
    return () => {
      closing.abort();
      stop();
      useBeats.setState({ files: new Map() });
    };
  }, [projectId]);
}

/** Finds, adds or removes beats in the music `clip` plays, as one undo step. */
export async function editBeats(
  projectId: string,
  composition: string,
  clip: Clip,
  edit: BeatsEdit["edit"],
) {
  const finding = edit.action === "find";
  const dismiss = finding
    ? showToast(`Finding beats in ${clipName(clip)}…`, null, { tone: "info" })
    : () => {};
  try {
    // Finding beats takes seconds, so it waits for the clip to be saved without holding later edits.
    await afterTimelineEdits(projectId, async () => {});
    const { count, bpm, steady } = await api(
      `/projects/${encodeURIComponent(projectId)}/beats?composition=${encodeURIComponent(composition)}`,
      ClipBeatsSchema,
      json("POST", { clipId: clip.id, edit }),
    );
    dismiss();
    if (finding)
      showToast(
        steady
          ? `Found ${count} beats at ${Math.round(bpm ?? 0)} BPM.`
          : `Found ${count} beats at about ${Math.round(bpm ?? 0)} BPM. Check that they fit.`,
        null,
        { tone: "info", transient: true },
      );
  } catch (error) {
    dismiss();
    if (!(error instanceof ApiError)) throw error;
    showToast(error.message);
  }
}
