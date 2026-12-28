import { create } from "zustand";
import { z } from "zod";
import {
  COMPONENT_SECONDS,
  LibraryAddedSchema,
  LibraryCatalogSchema,
  libraryTitle,
} from "../../shared/library";
import type {
  LibraryAdd,
  LibraryCatalog,
  LibraryItem,
} from "../../shared/library";
import { toFrames } from "../../shared/timeline/apply";
import { destinationTracks } from "../../shared/timeline/tracks";
import { ApiError, api, json } from "../api";
import type { MediaDrag } from "../timeline/mediaDrag";
import { useViewSettings } from "../timeline/viewSettings";
import { showToast, useWorkspace } from "../workspace";
import { useTextEdit } from "./preview";
import { editCompositionSource, useTimeline } from "./timeline";
import { transport, useTransport } from "./transport";

/**
 * The HyperFrames library as the panel shows it. The list is read the first time the tab opens
 * and kept for the page's life: it is pinned to a registry tag, so it never changes under it.
 */
export const useLibrary = create(() => ({
  status: "idle" as "idle" | "loading" | "ready" | "unreachable",
  catalog: null as LibraryCatalog | null,
  /** Names of the items whose files are on their way into the project. */
  adding: new Set<string>() as ReadonlySet<string>,
  /** Items the open project took files from. */
  used: { projectId: "", names: new Set<string>() as ReadonlySet<string> },
}));

/** Reads the list unless it is loaded; `retry` asks again after it could not be reached. */
export function loadLibrary(retry = false) {
  const { status, catalog } = useLibrary.getState();
  if (status === "loading" || (status === "unreachable" && !retry)) return;
  // A saved list read while offline is read again, in case the network is back.
  if (status === "ready" && !catalog?.offline) return;
  useLibrary.setState({ status: "loading" });
  void api("/library", LibraryCatalogSchema).then(
    (catalog) => useLibrary.setState({ status: "ready", catalog }),
    () =>
      useLibrary.setState(({ catalog }) => ({
        status: catalog ? "ready" : "unreachable",
      })),
  );
}

export function loadUsedLibrary(projectId: string, signal: AbortSignal) {
  void api(
    `/projects/${encodeURIComponent(projectId)}/library/used`,
    z.object({ names: z.array(z.string()) }),
    { signal },
  ).then(
    ({ names }) => {
      if (signal.aborted) return;
      const { used } = useLibrary.getState();
      const next = new Set(names);
      if (
        projectId === used.projectId &&
        next.size === used.names.size &&
        names.every((name) => used.names.has(name))
      )
        return;
      useLibrary.setState({ used: { projectId, names: next } });
    },
    (error: unknown) => {
      if (!signal.aborted) console.warn("Library", error);
    },
  );
}

const setAdding = (name: string, adding: boolean) =>
  useLibrary.setState((state) => {
    const next = new Set(state.adding);
    if (adding) next.add(name);
    else next.delete(name);
    return { adding: next };
  });

export type LibraryPlacement = NonNullable<LibraryAdd["mode"]>;

/** How long an item runs once placed, in the open timeline's frames. */
export function libraryFrames(item: LibraryItem) {
  const { fps } = useTimeline.getState().view?.timeline ?? {
    fps: { num: 30, den: 1 },
  };
  return toFrames(item.duration ?? COMPONENT_SECONDS, fps);
}

/**
 * Watches for key or pointer presses anywhere, from now until the returned
 * function is called; it says whether they did.
 */
function watchOwner() {
  let acted = false;
  const act = () => {
    acted = true;
  };
  window.addEventListener("keydown", act, true);
  window.addEventListener("pointerdown", act, true);
  return () => {
    window.removeEventListener("keydown", act, true);
    window.removeEventListener("pointerdown", act, true);
    return acted;
  };
}

/**
 * Copies the item into the project and places it, as the server's one undo step, in the queue
 * with the timeline's own edits. The new files join the editor's file list before the timeline is
 * read again, so the clip never shows as offline.
 *
 * A first download takes seconds. If a key or pointer was pressed meanwhile, the clip is
 * only placed, leaving their focus, playhead and selection alone. Otherwise it is selected, and
 * one with words opens on its first field with the playhead where the graphic is fully on, so the
 * viewer shows the words as they are typed. Null when it was not placed.
 */
export async function addFromLibrary(
  item: LibraryItem,
  placement: Pick<LibraryAdd, "track" | "at" | "mode" | "duration" | "start">,
) {
  const { projectId, view } = useTimeline.getState();
  if (!projectId || !view) return null;
  const title = libraryTitle(item.title);
  setAdding(item.name, true);
  const acted = watchOwner();
  try {
    const { clipId, textVariables } = await editCompositionSource(
      projectId,
      view.composition,
      async () => {
        const added = await api(
          `/projects/${encodeURIComponent(projectId)}/library`,
          LibraryAddedSchema,
          json("POST", {
            name: item.name,
            composition: view.composition,
            ...placement,
          }),
        );
        useWorkspace.setState(({ fileChanges }) => ({
          fileChanges: { ...fileChanges, ...added.versions },
        }));
        return added;
      },
    );
    if (useTimeline.getState().projectId === projectId)
      useLibrary.setState(({ used }) => ({
        used: {
          projectId,
          names: new Set([
            ...(used.projectId === projectId ? used.names : []),
            item.name,
          ]),
        },
      }));
    if (acted()) return "placed";
    useTimeline.setState({
      selection: { ids: new Set([clipId]), anchor: clipId },
    });
    if (!textVariables.length) return "selected";
    useWorkspace.setState({ inspector: true });
    useTextEdit.setState({ clipId });
    const { fps } = useTimeline.getState().view?.timeline ?? view.timeline;
    const start = placement.start ?? 0;
    const frames = placement.duration ?? libraryFrames(item) - start;
    const on =
      item.fullyOn === undefined
        ? Math.floor(frames / 2)
        : toFrames(item.fullyOn, fps) - start;
    transport.follow(placement.at + Math.max(0, Math.min(frames - 1, on)))();
    return "opened";
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const dismiss = showToast(
      `Couldn't add ${title}. ${error instanceof ApiError && error.status === 502 ? "The download stopped." : raw}`,
      error instanceof ApiError && error.status === 502
        ? {
            label: "Details",
            run: () => {
              dismiss();
              showToast(raw);
            },
          }
        : null,
    );
    return null;
  } finally {
    acted();
    setAdding(item.name, false);
  }
}

/**
 * Places the item at the playhead: on top, over the picture on the first free track above the
 * video destination, as F12 places footage, or inserted or overwritten on the destination itself,
 * as F9 and F10 do. An inserted or overwritten clip moves the playhead to its end, so the next
 * placement follows it; one that opened on its words leaves the playhead on them.
 */
export async function placeLibraryAtPlayhead(
  item: LibraryItem,
  mode: LibraryPlacement,
  /** Frames to place, for a part marked in the source viewer; the item's own length otherwise. */
  frames = libraryFrames(item),
  /** Frames into the item where that part begins, at its In mark. */
  start = 0,
) {
  const timeline = useTimeline.getState().view?.timeline;
  if (!timeline) return;
  const { video, videoEnabled } = destinationTracks(
    timeline.tracks,
    useViewSettings.getState().destinations,
  );
  if (!videoEnabled) {
    showToast("Enable a destination to place this source", null, {
      tone: "info",
      transient: true,
    });
    return;
  }
  const { frame, duration } = useTransport.getState();
  // The playhead stops on the last frame, so from there the clip goes after it, at the end.
  const at = duration > 0 && frame === duration - 1 ? duration : frame;
  const placed = await addFromLibrary(item, {
    track: video.index,
    at,
    mode,
    ...(frames !== libraryFrames(item) && { duration: frames }),
    ...(start > 0 && { start }),
  });
  if (placed === "selected" && mode !== "top") transport.follow(at + frames)();
  return placed;
}

/** The source viewer's entry for a library item: a scene at its own length, not a project file. */
export const librarySource = (item: LibraryItem): MediaDrag => ({
  kind: "composition",
  path: `library:${item.name}`,
  seconds: item.duration ?? COMPONENT_SECONDS,
  hasAudio: false,
  library: item,
});
