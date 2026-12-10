import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { isMediaItem, previewMediaPath } from "../../shared/media";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip } from "../../shared/timeline/schema";
import { fileMissing, useWorkspace } from "../workspace";
import { useTimeline } from "./timeline";
import { previewImageSources, useVariables } from "./variables";

const offlinePathsPending = new WeakMap<
  Readonly<Record<string, string | null>>,
  Map<string, Map<string, string | null>>
>();
const offlinePathsLoaded = new WeakMap<
  Readonly<Record<string, string | null>>,
  Map<string, Map<string, string | null>>
>();

export function offlineMediaPath(
  files: Readonly<Record<string, string | null>>,
  composition: string,
  src: string | null,
  listingLoaded: boolean,
) {
  if (!src) return null;
  const offlinePaths = listingLoaded ? offlinePathsLoaded : offlinePathsPending;
  let compositions = offlinePaths.get(files);
  if (!compositions) {
    compositions = new Map();
    offlinePaths.set(files, compositions);
  }
  let sources = compositions.get(composition);
  if (!sources) {
    sources = new Map();
    compositions.set(composition, sources);
  }
  const cached = sources.get(src);
  if (cached !== undefined) return cached;
  const path = previewMediaPath(composition, src, files);
  const offline = path && fileMissing(files, path, listingLoaded) ? path : null;
  sources.set(src, offline);
  return offline;
}

/** The missing file each clip of the open timeline shows, as `[clip, path]` pairs. */
function useOfflineClips(projectId: string) {
  const files = useWorkspace((state) => state.fileChanges);
  const fileListingCompositions = useWorkspace(
    (state) => state.fileListingCompositions,
  );
  const variables = useVariables((current) =>
    current.projectId === projectId ? current.state : null,
  );
  const images = useMemo(() => previewImageSources(variables), [variables]);
  return (state: ReturnType<typeof useTimeline.getState>) => {
    if (state.projectId !== projectId || !state.view) return [];
    const { composition, timeline } = state.view;
    const listingLoaded = Boolean(fileListingCompositions[composition]);
    return timeline.clips.flatMap((clip): [Clip, string][] => {
      const image = clip.variableBindings?.image;
      const override =
        image && variables?.composition === composition
          ? images.get(image)
          : undefined;
      const path = offlineMediaPath(
        files,
        composition,
        override ?? clip.src,
        listingLoaded,
      );
      return path ? [[clip, path]] : [];
    });
  };
}

/** One entry per missing file on the open timeline, at its earliest clip. */
export function useOfflineMedia(projectId: string) {
  const offlineClips = useOfflineClips(projectId);
  return useTimeline(
    useShallow((state) => {
      const sources = new Map<string, Clip>();
      for (const [clip, path] of offlineClips(state)) {
        if (path.startsWith("../") || !isMediaItem(path)) continue;
        const first = sources.get(path);
        if (!first || first.start > clip.start) sources.set(path, clip);
      }
      return sources;
    }),
  );
}

/**
 * The enabled picture clips whose file is missing, by id, with that file's path. As a string
 * inside, so a file change that leaves the same clips offline renders nothing.
 */
export function useOfflinePictures(projectId: string) {
  const offlineClips = useOfflineClips(projectId);
  const key = useTimeline((state) =>
    offlineClips(state)
      .filter(([clip]) => clip.enabled && !isAudioKind(clip.kind))
      .map(([clip, path]) => `${clip.id}\t${path}`)
      .join("\n"),
  );
  return useMemo(
    () =>
      new Map(
        key
          ? key.split("\n").map((line) => {
              const [id, path] = line.split("\t");
              return [id, path] as const;
            })
          : [],
      ),
    [key],
  );
}
