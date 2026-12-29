import { canAddVersion } from "../../shared/timeline/versions";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";
import {
  FolderOpen,
  MagnifyingGlass,
  Plus,
  Waveform,
} from "@phosphor-icons/react";
import { z } from "zod";
import { useShallow } from "zustand/react/shallow";
import {
  MEDIA_TRASH,
  MediaImportResultSchema,
  MediaTrashSchema,
  isHeic,
  isMediaItem,
  mediaKind,
  mediaKinds,
  mediaSearch,
  previewMediaPath,
} from "../../shared/media";
import type {
  MediaImportResult,
  MediaInfo,
  MediaTrash,
} from "../../shared/media";
import type { TimelineView } from "../../shared/timeline/schema";
import { trackLabel } from "../../shared/timeline/apply";
import { destinationTracks, shownTracks } from "../../shared/timeline/tracks";
import { PROJECT_DOCUMENT_PATH, RunningWorkSchema } from "../../shared/project";
import {
  announceMissedChange,
  api,
  json,
  mediaUrl,
  subscribeProjectEvents,
} from "../api";
import {
  fetchMediaReady,
  fetchMediaVersion,
  mediaAssetUrl,
  resolveMediaProbe,
  useMediaProbeEntry,
} from "../mediaAsset";
import { useOfflineMedia } from "../edit/offlineMedia";
import { usePreparation } from "../edit/preparation";
import { newTimeline } from "../edit/compositions";
import { formatBytes } from "../edit/RendersList";
import { placeAtPlayhead, playheadPlacementFrame } from "../edit/placeMedia";
import { addMediaVersion, versionMediaTarget } from "../edit/versions";
import { clipName } from "../../shared/timeline/labels";
import {
  closeSource,
  currentSourceEpoch,
  openSource,
  useSource,
} from "../edit/source";
import {
  ROOT_COMPOSITION,
  currentCompositionEpoch,
  isNavigatingComposition,
  loadTimeline,
  useTimeline,
} from "../edit/timeline";
import { durationLabel, listStep } from "../home";
import {
  actionFor,
  focusByKeyboard,
  hint,
  keymap,
  reachedByKeyboard,
  useKeymap,
} from "../keymap";
import {
  MEDIA_DRAG_TYPE,
  hasFiles,
  STILL_SECONDS,
  mediaFormat,
  setMediaDrag,
} from "../timeline/mediaDrag";
import type { MediaDrag } from "../timeline/mediaDrag";
import { useViewSettings } from "../timeline/viewSettings";
import { ConfirmRemove, removeFile } from "../removeFile";
import { showToast, useWorkspace } from "../workspace";
import { openContextMenu, revealRows } from "./ContextMenu";
import { closeModal, Modal } from "./Modal";
import { CompositionList, useCompositions } from "./CompositionList";
import { LibraryList, offlineReason } from "./LibraryList";
import { useLibrary } from "../edit/library";
import { RenameField } from "./RenameField";

const acceptedFiles = [
  ...mediaKinds.flatMap(({ extensions }) => extensions),
  "heic",
  "heif",
]
  .map((extension) => `.${extension}`)
  .join(",");
const importable = (name: string) => isHeic(name) || !!mediaKind(name);
const UPLOAD_BYTES = 500 * 1024 * 1024;
const STILL_IMPORTING =
  "Still importing. Drop the next files when it finishes.";
const UPLOAD_LIMIT =
  "Browser imports are limited to 500 MB at a time. Use the Cutroom desktop app for larger files.";

const projectFilesSchema = z.object({
  files: z.array(z.string()),
  fileVersions: z.record(z.string(), z.string().nullable()),
});
const uploadSchema = MediaImportResultSchema.extend({
  skipped: z.array(z.string()).default([]),
});
const unsupportedNote = (files: File[]) =>
  `${files.map((file) => file.name).join(", ")} ${files.length === 1 ? "is in a format" : "are in formats"} Cutroom cannot use. Convert video to MP4 or MOV, sound to WAV or MP3, and pictures to PNG or JPEG`;

const fileName = (path: string) => path.split("/").at(-1) ?? path;
let openRequest = 0;
let placementScope = "";
let placementQueue = Promise.resolve();
let queuedPlacements = 0;

function isFreshVersion(
  current: Awaited<ReturnType<typeof fetchMediaVersion>>,
  fileVersion: string | null | undefined,
  probeEtag: string | null,
) {
  if (!current?.version) return false;
  if (fileVersion !== undefined && current.version !== fileVersion)
    return false;
  if (probeEtag !== null && current.probeEtag !== probeEtag) return false;
  return true;
}

function focusMediaRow(element: HTMLElement | null | undefined) {
  focusByKeyboard(element);
  element?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// Count once per edit. In nested compositions a new file can change which path a clip uses.
const usedMediaByTimeline = new WeakMap<
  TimelineView,
  {
    files: ReturnType<typeof useWorkspace.getState>["fileChanges"];
    counts: ReadonlyMap<string, number>;
  }
>();

function usedMediaCounts(view: TimelineView) {
  const files = useWorkspace.getState().fileChanges;
  const cached = usedMediaByTimeline.get(view);
  if (cached?.files === files) return cached.counts;

  const counts = new Map<string, number>();
  // A cut repeats a few sources across hundreds of clips; each is resolved once.
  const paths = new Map<string, string | null>();
  for (const clip of view.timeline.clips) {
    const sources = clip.versions?.length
      ? new Set([clip.src, ...clip.versions.map(({ src }) => src)])
      : [clip.src];
    for (const source of sources) {
      if (!source) continue;
      let path = paths.get(source);
      if (path === undefined) {
        path = previewMediaPath(view.composition, source, files);
        paths.set(source, path);
      }
      if (path) counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  usedMediaByTimeline.set(view, { files, counts });
  return counts;
}

/** Keep a small still for each row without retaining a player for every file visited. */
function VideoFrameThumbnail({ url }: { url: string }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    void fetchMediaReady(url, signal, 200, "GET", 1000)
      .then((response) => response?.blob())
      .then((blob) => {
        if (!blob || signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) console.warn("Media thumbnail failed", error);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);
  return src && <img src={src} alt="" />;
}

/** One row: a thumbnail, the file name, and its length read from the file itself. */
const MediaRow = memo(function MediaRow({
  projectId,
  projectPath,
  path,
  kind,
  offline,
  changed,
  uses,
  tabbable,
  renaming,
  actions,
}: {
  projectId: string;
  /** The project's folder on disk, for the desktop's file manager. */
  projectPath: string;
  path: string;
  kind: (typeof mediaKinds)[number]["kind"];
  offline: boolean;
  changed: string | null | undefined;
  uses: number;
  /** One row is in the tab order; the arrow keys move between rows. */
  tabbable: boolean;
  renaming: boolean;
  actions: RefObject<{
    setFocused(path: string): void;
    setRenaming(path: string | undefined): void;
    rename(path: string, stem: string, by: "key" | "blur"): Promise<boolean>;
    remove(path: string): Promise<void>;
    findMissing(path: string): void;
  }>;
}) {
  const [audioDuration, setAudioDuration] = useState<number | null>(null);
  // How much of the file's editing copy is made, while it is being made. The row redraws only
  // when its own whole percent changes.
  const percent = usePreparation((state) => {
    const made = state.progress.get(path);
    return made === undefined ? null : Math.floor(made * 100);
  });
  // Fetch metadata only for rows that have been on screen.
  const row = useRef<HTMLLIElement>(null);
  const [seenVersion, setSeenVersion] = useState<string>();
  const seen = changed !== undefined && seenVersion === changed;
  useEffect(() => {
    const element = row.current;
    if (!element || kind === "image" || seen || !changed || offline) return;
    // Start the first screen immediately. While scrolling, skip rows that
    // leave again before their metadata would arrive.
    let initial = true;
    let pending: number | undefined;
    const observer = new IntersectionObserver((entries) => {
      clearTimeout(pending);
      if (entries.at(-1)?.isIntersecting) {
        if (initial) setSeenVersion(changed);
        else pending = window.setTimeout(() => setSeenVersion(changed), 90);
      }
      initial = false;
    });
    observer.observe(element);
    return () => {
      clearTimeout(pending);
      observer.disconnect();
    };
  }, [kind, seen, changed, offline]);
  // The file left this name, by a rename or a move, before the list read it again: asking for
  // it now would only show a broken picture until the row goes.
  const gone = offline || changed === null;
  const prepared = gone ? null : percent;
  useEffect(() => setAudioDuration(null), [changed]);
  const probeUrl =
    !gone && kind === "video"
      ? mediaAssetUrl(projectId, "probe", path, changed)
      : null;
  const { current: probeEntry, latestRef: probeEntryRef } = useMediaProbeEntry(
    seen ? probeUrl : null,
  );
  const probe =
    probeEntry === undefined ? undefined : (probeEntry?.info ?? null);
  const goneRef = useRef(gone);
  goneRef.current = gone;
  const video = probe?.video;
  const duration = video?.duration ?? audioDuration;
  const src = mediaUrl(projectId, path, changed);
  const thumbnail = mediaAssetUrl(projectId, "thumbnail", path, changed);
  // Placement uses the original's length even while its picture is being made.
  const placeable = !gone && (kind === "image" || (duration ?? 0) > 0);
  const pendingProbe = !gone && kind === "video" && probe === undefined;
  const dragFromProbe = (info: MediaInfo | null | undefined): MediaDrag => {
    const probed = info?.video;
    return {
      kind,
      path,
      seconds: probed?.duration ?? audioDuration ?? STILL_SECONDS,
      start: probed?.start,
      codec: probed?.codec,
      hasAudio: kind === "audio" || info?.channels !== undefined,
      format: mediaFormat(probed, changed),
    };
  };
  const dragged = () => dragFromProbe(probe);
  const tell = (problem: string) => {
    if (useTimeline.getState().projectId === projectId)
      showToast(`${fileName(path)} ${problem}`);
  };
  const resolveDragged = async (): Promise<{
    item: MediaDrag;
    fileVersion: string | null | undefined;
    probeEtag: string | null;
  } | null> => {
    if (goneRef.current) return null;
    const fileVersion = useWorkspace.getState().fileChanges[path];
    if (fileVersion === null || fileVersion !== changed) return null;
    const latestProbe =
      probeUrl && probeEntryRef.current.url === probeUrl
        ? probeEntryRef.current.entry
        : undefined;
    if (placeable)
      return {
        item: dragged(),
        fileVersion,
        probeEtag: latestProbe?.etag ?? null,
      };
    if (latestProbe === undefined && (!pendingProbe || !probeUrl)) return null;
    const probed =
      latestProbe === undefined && probeUrl
        ? await resolveMediaProbe(probeUrl)
        : latestProbe;
    const timeline = useTimeline.getState();
    if (
      goneRef.current ||
      timeline.projectId !== projectId ||
      !timeline.view ||
      useWorkspace.getState().fileChanges[path] !== fileVersion
    )
      return null;
    if (!probed?.info.video || !(probed.info.video.duration > 0)) {
      tell("could not be read.");
      return null;
    }
    return {
      item: dragFromProbe(probed.info),
      fileVersion,
      probeEtag: probed.etag,
    };
  };
  const isUnchanged = async (
    resolved: NonNullable<Awaited<ReturnType<typeof resolveDragged>>>,
  ) => {
    const version = await fetchMediaVersion(projectId, path);
    if (isFreshVersion(version, resolved.fileVersion, resolved.probeEtag))
      return true;
    tell(
      version?.version
        ? "changed while Cutroom was reading it. Try again."
        : "could not be read.",
    );
    return false;
  };
  // The source viewer needs a timeline: its playhead counts the timeline's frames.
  const open = () => {
    if (offline) return actions.current.findMissing(path);
    const timeline = useTimeline.getState();
    if (!timeline.view || isNavigatingComposition(projectId)) return;
    if (placeable) {
      if (
        goneRef.current ||
        useWorkspace.getState().fileChanges[path] !== changed
      )
        return;
      openRequest++;
      openSource(dragged());
      // The transport keys go to the source now, not to moving through the list.
      row.current?.blur();
      return;
    }
    if (!pendingProbe) return;
    const request = ++openRequest;
    const sourceEpoch = currentSourceEpoch();
    const navEpoch = currentCompositionEpoch();
    const composition = timeline.view.composition;
    void resolveDragged().then(async (resolved) => {
      if (!resolved || request !== openRequest) return;
      const isLive = () => {
        if (
          request !== openRequest ||
          goneRef.current ||
          isNavigatingComposition(projectId) ||
          useWorkspace.getState().fileChanges[path] !== resolved.fileVersion ||
          currentSourceEpoch() !== sourceEpoch
        )
          return false;
        const current = useTimeline.getState();
        return (
          current.projectId === projectId &&
          currentCompositionEpoch() === navEpoch &&
          current.view?.composition === composition &&
          current.composition === composition
        );
      };
      if (!isLive()) return;
      if (!(await isUnchanged(resolved)) || !isLive()) return;
      openSource(resolved.item);
      row.current?.blur();
    });
  };
  return (
    <li
      className="media-row"
      aria-label={path}
      title={
        offline
          ? `${path} is missing. Double-click to find it.`
          : uses
            ? `${path} · Used by ${uses} ${uses === 1 ? "clip" : "clips"}`
            : path
      }
      data-used={uses || undefined}
      data-kind={kind}
      data-offline={offline || undefined}
      data-path={path}
      ref={row}
      tabIndex={tabbable ? 0 : -1}
      onFocus={(event) => {
        if (event.target === event.currentTarget)
          actions.current.setFocused(path);
      }}
      draggable={placeable && !renaming}
      onDragStart={(event) => {
        if (!placeable) return event.preventDefault();
        event.dataTransfer.setData(MEDIA_DRAG_TYPE, path);
        event.dataTransfer.effectAllowed = "copy";
        setMediaDrag(dragged());
      }}
      onDragEnd={() => setMediaDrag(null)}
      onDoubleClick={open}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target === event.currentTarget) {
          event.preventDefault();
          open();
        }
      }}
      onContextMenu={(event) => {
        if (gone)
          return openContextMenu(
            event,
            path,
            [
              ...(offline
                ? [
                    {
                      label: "Find missing file…",
                      run: () => actions.current.findMissing(path),
                    },
                    "separator" as const,
                  ]
                : []),
              {
                label: "Copy path",
                run: () =>
                  void navigator.clipboard.writeText(`${projectPath}/${path}`),
              },
            ],
            event.currentTarget,
          );
        // Needs the file's length and a timeline to put it on.
        const state = useTimeline.getState();
        const unplaceable = !(placeable || pendingProbe) || !state.view;
        const destinations = useViewSettings.getState().destinations;
        const tracks = shownTracks(state.view?.timeline.tracks ?? []);
        const { video, audio, videoEnabled, audioEnabled } = destinationTracks(
          tracks,
          destinations,
        );
        const targets = [
          kind !== "audio" &&
            videoEnabled &&
            trackLabel({ tracks }, video.index),
          audioEnabled &&
            (dragged().hasAudio || pendingProbe) &&
            trackLabel({ tracks }, audio.index),
        ].filter(Boolean);
        const where =
          !unplaceable && targets.length ? ` · ${targets.join(" + ")}` : "";
        const place = (mode: "insert" | "overwrite" | "top") => {
          const timeline = useTimeline.getState();
          if (!timeline.view || isNavigatingComposition(projectId)) return;
          const at = playheadPlacementFrame();
          const navEpoch = currentCompositionEpoch();
          const composition = timeline.view.composition;
          const scope = `${projectId}:${navEpoch}:${composition}`;
          if (scope !== placementScope) {
            placementScope = scope;
            placementQueue = Promise.resolve();
            queuedPlacements = 0;
          }
          if (placeable && queuedPlacements === 0) {
            if (
              goneRef.current ||
              useWorkspace.getState().fileChanges[path] !== changed
            )
              return;
            void placeAtPlayhead(
              projectId,
              dragged(),
              mode,
              undefined,
              undefined,
              { at, destinations },
            );
            return;
          }
          const pending = resolveDragged();
          queuedPlacements++;
          placementQueue = placementQueue
            .then(async () => {
              const resolved = await pending;
              if (!resolved) return;
              const isLive = () => {
                if (
                  goneRef.current ||
                  isNavigatingComposition(projectId) ||
                  useWorkspace.getState().fileChanges[path] !==
                    resolved.fileVersion
                )
                  return false;
                const current = useTimeline.getState();
                return (
                  current.projectId === projectId &&
                  currentCompositionEpoch() === navEpoch &&
                  current.view?.composition === composition &&
                  current.composition === composition
                );
              };
              if (!isLive()) return;
              if (!(await isUnchanged(resolved)) || !isLive()) return;
              await placeAtPlayhead(
                projectId,
                resolved.item,
                mode,
                undefined,
                undefined,
                { at, destinations },
              );
            })
            .catch((error: unknown) => {
              console.warn("Media placement failed", error);
            })
            .finally(() => {
              if (placementScope === scope) queuedPlacements--;
            });
        };
        const reveal = revealRows(`${projectPath}/${path}`);
        const target = versionMediaTarget(state, kind);
        openContextMenu(
          event,
          path,
          [
            {
              label: "Open in source viewer",
              disabled: unplaceable,
              run: open,
            },
            "separator",
            {
              label: `Insert at playhead${where}`,
              disabled: unplaceable,
              run: () => place("insert"),
            },
            {
              label:
                kind === "audio" ? "Place on a free track" : "Place on top",
              disabled: unplaceable,
              run: () => place("top"),
            },
            {
              label: `Overwrite at playhead${where}`,
              disabled: unplaceable,
              run: () => place("overwrite"),
            },
            "separator",
            ...(target && state.view
              ? [
                  {
                    label: `Add as version of ${clipName(target)}`,
                    disabled:
                      gone || !canAddVersion(target, state.view.timeline),
                    run: () => void addMediaVersion(projectId, target, path),
                  },
                ]
              : []),
            { label: "Rename", run: () => actions.current.setRenaming(path) },
            { label: "Remove", run: () => void actions.current.remove(path) },
            ...(reveal.length ? ["separator" as const, ...reveal] : []),
          ],
          event.currentTarget,
        );
      }}
    >
      <span className="media-thumb" aria-hidden="true">
        {video && <VideoFrameThumbnail key={thumbnail} url={thumbnail} />}
        {!gone && kind === "audio" && (
          <>
            <Waveform size={14} />
            {seen && audioDuration === null && (
              <audio
                src={src}
                preload="metadata"
                onLoadedMetadata={({ currentTarget }) => {
                  if (Number.isFinite(currentTarget.duration))
                    setAudioDuration(currentTarget.duration);
                }}
              />
            )}
          </>
        )}
        {kind === "image" && !gone && <img src={src} alt="" loading="lazy" />}
      </span>
      {renaming && !gone ? (
        <RenameField
          name={fileName(path)}
          onCommit={(stem, by) => actions.current.rename(path, stem, by)}
          onCancel={() => {
            // Focus moves first: the row takes the keys back as the field closes.
            if (row.current?.contains(document.activeElement))
              focusByKeyboard(row.current);
            actions.current.setRenaming(undefined);
          }}
        />
      ) : (
        <span className="media-name media-filename">
          <bdi dir="ltr">{fileName(path)}</bdi>
        </span>
      )}
      {prepared !== null && (
        <span
          className="media-prepared"
          aria-hidden="true"
          style={{ "--prepared": prepared / 100 }}
        />
      )}
      <span
        className="media-duration mono"
        data-preparing={prepared !== null || undefined}
      >
        {offline
          ? "Offline"
          : prepared !== null
            ? `${prepared}%`
            : kind === "image"
              ? "Still"
              : duration !== null && durationLabel(duration)}
      </span>
    </li>
  );
});

export function MediaPanel({
  projectId,
  projectPath,
}: {
  projectId: string;
  projectPath: string;
}) {
  // Read here rather than in the shell, so a burst of file events re-renders only this panel.
  const revision = useWorkspace((state) => state.mediaRevision);
  const [listedMedia, setListedMedia] = useState<
    { path: string; kind: (typeof mediaKinds)[number]["kind"] }[] | null
  >(null);
  const offline = useOfflineMedia(projectId);
  const media = useMemo(() => {
    if (!listedMedia || !offline.size) return listedMedia;
    const paths = new Map(listedMedia.map((item) => [item.path, item]));
    for (const path of offline.keys()) {
      const type = mediaKind(path);
      if (type) paths.set(path, { path, kind: type.kind });
    }
    return [...paths.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [listedMedia, offline]);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const visibleMedia = useMemo(() => {
    if (!query.trim()) return media;
    const matches = mediaSearch(query);
    return media?.filter(({ path }) => matches(path));
  }, [media, query]);
  const [focused, setFocused] = useState<string>();
  const tabbable = visibleMedia?.some((item) => item.path === focused)
    ? focused
    : visibleMedia?.[0]?.path;
  const [dragging, setDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [copyProgress, setCopyProgress] = useState<number>();
  const [cancelling, setCancelling] = useState(false);
  const nativeImport = useRef<string | undefined>(undefined);
  const desktop = window.cutroomDesktop;
  const compositions = useCompositions(projectId);
  // The list is the timeline bin, so it is there from the project's first timeline.
  const [view, setView] = useState<"media" | "compositions" | "library">(
    "media",
  );
  const showing =
    view === "compositions" && !compositions?.length ? "media" : view;
  // The Library reads nothing until it is first opened, then keeps its search and scroll.
  const [libraryOpened, setLibraryOpened] = useState(false);
  const librarySearch = useRef<HTMLInputElement>(null);
  /** Counts Ctrl+6 presses; the list takes focus for each once its rows are drawn. */
  const [libraryFocus, setLibraryFocus] = useState(0);
  const offlineLibrary = useLibrary(({ catalog }) =>
    catalog?.offline ? catalog.savedAt : null,
  );
  const openLibrary = () => {
    setView("library");
    setLibraryOpened(true);
  };
  const [message, setMessage] = useState("");
  const [renaming, setRenaming] = useState<string>();
  /** A file the timeline still uses, waiting for a reply. */
  const [used, setUsed] = useState<{
    path: string;
    uses: number;
    keyboard: boolean;
  }>();
  const [trash, setTrash] = useState<MediaTrash>();
  const [emptying, setEmptying] = useState(false);
  const keepButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  /** The row that takes focus once the list shows it: a renamed file, or a removed one's neighbour. */
  const focusNext = useRef<string | null>(undefined);
  const changes = useRef(Promise.resolve());
  const pendingRename = useRef<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  // Its panel key lands on the list's current file, or on Import while there is none.
  // A hidden Media shows first, so its key always lands on a visible row.
  const reveal = (tab: "media" | "library") =>
    flushSync(() => {
      useWorkspace.setState((state) =>
        state.leftLayout === "focus"
          ? { left: true, leftPanel: "media" }
          : { left: true },
      );
      if (tab === "library") openLibrary();
      else setView("media");
    });
  useKeymap({
    viewActiveWindowSelectionEffects: () => {
      reveal("library");
      setLibraryFocus((count) => count + 1);
    },
    viewActiveWindowSelectionMediaPoolClips: () => {
      reveal("media");
      focusMediaRow(
        list.current?.querySelector<HTMLElement>('.media-row[tabindex="0"]') ??
          search.current ??
          importButton.current,
      );
    },
  });
  const projectUrl = `/api/projects/${encodeURIComponent(projectId)}`;
  const composition = useTimeline((state) =>
    state.projectId === projectId ? state.composition : "index.html",
  );
  const cutroomUrl = `/projects/${encodeURIComponent(projectId)}`;

  const [ffmpeg, setFfmpeg] = useState<"ready" | "missing" | "checking">(
    "ready",
  );
  const readFfmpeg = () =>
    api("/status", z.object({ ffmpeg: z.boolean() })).then(
      (status) => status.ffmpeg,
    );
  useEffect(() => {
    void readFfmpeg()
      .then((found) => setFfmpeg(found ? "ready" : "missing"))
      .catch((error: unknown) => console.warn("Status failed", error));
  }, []);
  const checkFfmpeg = async () => {
    setFfmpeg("checking");
    const found = await readFfmpeg().catch(() => false);
    // Lengths, pictures and waveforms that failed without FFmpeg are all read again.
    if (found) window.location.reload();
    else setFfmpeg("missing");
  };

  const latestLoad = useRef(0);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const loaded = useRef(false);
  /** The files of the last listing, to tell which ones a new listing no longer has. */
  const listed = useRef({ projectUrl, files: [] as string[] });
  /** The versions this tab had when its events stopped, before its own changes were listed. */
  const dropped = useRef(useWorkspace.getState().fileChanges);
  const reconnected = useRef(false);
  useEffect(() => {
    const stopDropped = subscribeProjectEvents(projectId, "dropped", () => {
      dropped.current = useWorkspace.getState().fileChanges;
    });
    const stopReconnected = subscribeProjectEvents(
      projectId,
      "reconnected",
      () => {
        reconnected.current = true;
        useWorkspace.setState((state) => ({
          mediaRevision: state.mediaRevision + 1,
        }));
      },
    );
    return () => {
      stopDropped();
      stopReconnected();
    };
  }, [projectId]);

  const load = useCallback(async () => {
    const id = ++latestLoad.current;
    const response = await fetch(
      `${projectUrl}?${new URLSearchParams({ mediaComposition: composition })}`,
    );
    if (id !== latestLoad.current) return;
    if (!response.ok)
      throw new Error(`The project media could not load (${response.status}).`);
    const { files, fileVersions } = projectFilesSchema.parse(
      await response.json(),
    );
    if (!active.current || id !== latestLoad.current) return;
    loaded.current = true;
    // A file that left the listing is gone, as the watcher will say. Saying so here keeps a
    // clip that still names it from asking the server for it before the timeline catches up.
    useWorkspace.setState(({ fileChanges, fileListingCompositions }) => ({
      fileChanges: {
        ...Object.fromEntries(
          [
            ...(listed.current.projectUrl === projectUrl
              ? listed.current.files
              : []),
            ...Object.keys(fileChanges).filter(
              (path) => fileChanges[path] === null,
            ),
          ]
            .filter((path) => !(path in fileVersions))
            .map((path) => [path, null]),
        ),
        ...fileVersions,
      },
      fileListingCompositions: fileListingCompositions[composition]
        ? fileListingCompositions
        : { ...fileListingCompositions, [composition]: true },
    }));
    listed.current = { projectUrl, files };
    if (reconnected.current) {
      reconnected.current = false;
      const known = dropped.current;
      for (const [path, version] of Object.entries(
        useWorkspace.getState().fileChanges,
      ))
        // The timeline's own files are compared by its revision.
        if (
          known[path] !== version &&
          ![composition, ROOT_COMPOSITION, PROJECT_DOCUMENT_PATH].includes(path)
        )
          announceMissedChange(projectId, path, version);
    }
    const source = useSource.getState().file;
    if (
      source &&
      !source.library &&
      source.path !== pendingRename.current &&
      !files.includes(source.path)
    )
      closeSource();
    setListedMedia(
      files
        .flatMap((path) => {
          const type = isMediaItem(path) && mediaKind(path);
          return type && typeof fileVersions[path] === "string"
            ? [{ path, kind: type.kind }]
            : [];
        })
        .sort((a, b) => a.path.localeCompare(b.path)),
    );
  }, [projectUrl, composition]);

  useEffect(() => {
    // A bulk copy reports each file; one trailing reload covers the burst.
    const timer = setTimeout(
      () =>
        void load().catch((error: unknown) =>
          setMessage(error instanceof Error ? error.message : String(error)),
        ),
      loaded.current ? 150 : 0,
    );
    return () => clearTimeout(timer);
  }, [load, revision]);

  useEffect(() => {
    const request = new AbortController();
    const timer = setTimeout(
      () =>
        void api(`${cutroomUrl}/media/trash`, MediaTrashSchema, {
          signal: request.signal,
        })
          .then(setTrash)
          .catch((error: unknown) => {
            if (!request.signal.aborted)
              console.warn("The trash size could not be read", error);
          }),
      150,
    );
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [cutroomUrl, revision]);

  useEffect(() => {
    const path = focusNext.current;
    if (
      path === undefined ||
      (path !== null && !media?.some((item) => item.path === path))
    )
      return;
    focusNext.current = undefined;
    if (showing !== "media") {
      // A keyboard rename or removal finished after the owner switched tabs.
      setFocused(path ?? undefined);
      return;
    }
    const row =
      path === null
        ? null
        : list.current?.querySelector<HTMLElement>(
            `[data-path="${CSS.escape(path)}"]`,
          );
    focusMediaRow(row ?? search.current ?? importButton.current);
  }, [media, showing]);

  const failed = (error: unknown) =>
    setMessage(error instanceof Error ? error.message : String(error));

  /** One file action at a time, each ending with the list read again. */
  function change(work: () => Promise<void>) {
    const next = changes.current.then(async () => {
      setMessage("");
      await work();
      await load();
    });
    changes.current = next.catch(() => {});
    return next;
  }

  /** False when the name was refused after Enter, which leaves the field open to correct. */
  function rename(path: string, stem: string, by: "key" | "blur") {
    const current = fileName(path);
    const name = `${stem}${current.slice(current.lastIndexOf("."))}`;
    return change(async () => {
      // The watcher can list the new name before the command tells us what it is.
      pendingRename.current = path;
      const renamed = await api(
        `${cutroomUrl}/media/rename`,
        z.object({ path: z.string() }),
        json("POST", { path, name }),
      ).catch((error: unknown) => {
        pendingRename.current = null;
        if (
          useSource.getState().file?.path === path &&
          !listed.current.files.includes(path)
        )
          closeSource();
        throw error;
      });
      pendingRename.current = null;
      useSource.setState(({ file }) => ({
        file: file?.path === path ? { ...file, path: renamed.path } : file,
      }));
      if (by === "key") focusNext.current = renamed.path;
      setRenaming(undefined);
    }).then(
      () => true,
      (error: unknown) => {
        failed(error);
        // A name left by clicking away is dropped with its refusal shown.
        if (by === "blur") setRenaming(undefined);
        return by === "blur";
      },
    );
  }

  /**
   * `keyboard` when the row was reached by keyboard: the next row then takes focus, so the keys
   * keep working down the list. After a click they stay the timeline's.
   */
  async function remove(
    path: string,
    keyboard = document.activeElement instanceof HTMLElement &&
      document.activeElement.dataset.path === path &&
      reachedByKeyboard(document.activeElement),
    confirmUsed = false,
  ) {
    const index = visibleMedia?.findIndex((item) => item.path === path) ?? -1;
    const neighbour =
      visibleMedia?.[index + 1]?.path ?? visibleMedia?.[index - 1]?.path;
    await change(async () => {
      // A second Delete on the row waits for the first, which took the file.
      if (!listed.current.files.includes(path)) return;
      const uses = await removeFile(projectId, path, confirmUsed);
      if (uses) return setUsed({ path, uses, keyboard });
      if (useSource.getState().file?.path === path) closeSource();
      if (keyboard) focusNext.current = neighbour ?? null;
    }).catch(failed);
  }

  function emptyTrash() {
    return change(async () => {
      setTrash(
        await api(
          `${cutroomUrl}/media/trash`,
          MediaTrashSchema,
          json("DELETE"),
        ),
      );
      // Undo now passes over the removals, so its next step is read again.
      await loadTimeline(projectId, new AbortController().signal);
    }).catch(failed);
  }

  function findMissing(path: string) {
    const kind = mediaKind(path);
    if (!kind) return;
    const input = document.createElement("input");
    input.type = "file";
    input.onchange = () => relink(path, input.files);
    input.accept = kind.extensions
      .map((extension) => `.${extension}`)
      .join(",");
    input.click();
  }

  /** Imports the chosen file, then puts it where the clips look for the missing one. */
  function relink(missing: string, list: FileList | null) {
    void importFiles(list, (paths) =>
      change(async () => {
        const path = paths[0];
        if (!path) return;
        await api(
          `${cutroomUrl}/media/relink`,
          z.object({ path: z.string() }),
          json("POST", { missing, path }),
        );
      }).catch(failed),
    );
  }

  /** With `place`, Media comes forward only to show a problem or an import that takes a while. */
  async function importFiles(
    list: FileList | null,
    place?: (paths: string[]) => Promise<unknown>,
  ) {
    const tell = (text: string) => {
      setMessage(text);
      if (text && place) reveal("media");
    };
    const files = [...(list ?? [])];
    const unsupported = files.filter((file) => !importable(file.name));
    const media = files.filter((file) => importable(file.name));
    if (!media.length) {
      if (unsupported.length)
        tell(`Not imported. ${unsupportedNote(unsupported)}.`);
      return;
    }
    if (importing || nativeImport.current) {
      tell(STILL_IMPORTING);
      return;
    }
    // A browser upload rejected by the server can surface as a reset, not a 413.
    if (
      !desktop &&
      media.reduce((total, file) => total + file.size, 0) > UPLOAD_BYTES
    ) {
      tell(UPLOAD_LIMIT);
      return;
    }
    setImporting(true);
    setMessage("");
    const slow = place && setTimeout(reveal, 1000);
    try {
      const refused = unsupported.length ? [unsupportedNote(unsupported)] : [];
      let result: MediaImportResult | null;
      if (desktop) {
        const id = crypto.randomUUID();
        nativeImport.current = id;
        result = await desktop.importMedia(
          id,
          projectId,
          media,
          ({ copied, total }) =>
            setCopyProgress(Math.floor((100 * copied) / total)),
        );
        if (!result) {
          tell("Import cancelled.");
          return;
        }
      } else {
        const body = new FormData();
        for (const file of media) body.append("file", file);
        const response = await fetch(`${projectUrl}/upload?dir=assets`, {
          method: "POST",
          body,
        });
        if (response.status === 413) throw new Error(UPLOAD_LIMIT);
        const value: unknown = await response.json().catch(() => null);
        if (!response.ok)
          throw new Error(
            z.object({ error: z.string() }).safeParse(value).data?.error ??
              `The import failed (${response.status}).`,
          );
        const upload = uploadSchema.parse(value);
        refused.push(...upload.skipped.map((name) => `${name} is too large`));
        result = upload;
      }
      refused.push(
        ...(result.invalid ?? []).map((item) => `${item.name}: ${item.reason}`),
      );
      if (refused.length) tell(`Not imported. ${refused.join(". ")}.`);
      await load();
      if (result.files.length) await place?.(result.files);
    } catch (error) {
      tell(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(slow);
      nativeImport.current = undefined;
      setCopyProgress(undefined);
      setCancelling(false);
      setImporting(false);
      setMessage((current) => (current === STILL_IMPORTING ? "" : current));
    }
  }

  // An import goes on when its window closes; the next window shows it until it ends.
  useEffect(() => {
    if (!desktop) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let found = false;
    async function follow() {
      const { mediaImport } = await api(
        `${cutroomUrl}/running`,
        RunningWorkSchema,
        { signal: request.signal },
      );
      if (request.signal.aborted) return;
      if (mediaImport && (found || !nativeImport.current)) {
        found = true;
        nativeImport.current = mediaImport.id;
        setImporting(true);
        const { copied, total } = mediaImport;
        if (copied !== undefined && total)
          setCopyProgress(Math.floor((100 * copied) / total));
        timer = setTimeout(() => void follow().catch(end), 500);
        return;
      }
      if (found) end();
    }
    function end() {
      if (!found) return;
      found = false;
      nativeImport.current = undefined;
      setCopyProgress(undefined);
      setCancelling(false);
      setImporting(false);
    }
    void follow().catch(end);
    return () => {
      request.abort();
      clearTimeout(timer);
      end();
    };
  }, [desktop, cutroomUrl]);

  // Rows keep their thumbnails and metadata between tabs. Menu actions use the
  // current listing and composition even when the row itself hasn't changed.
  const actions = { setFocused, setRenaming, rename, remove, findMissing };
  const rowActions = useRef(actions);
  rowActions.current = actions;
  const fileChanges = useWorkspace((state) => state.fileChanges);
  const counts = useTimeline(
    useShallow((state) =>
      state.projectId === projectId && state.view
        ? usedMediaCounts(state.view)
        : null,
    ),
  );
  const rows = useMemo(
    () =>
      visibleMedia?.map(({ path, kind }) => (
        <MediaRow
          key={path}
          projectId={projectId}
          projectPath={projectPath}
          path={path}
          kind={kind}
          offline={offline.has(path)}
          changed={fileChanges[path]}
          uses={counts?.get(path) ?? 0}
          tabbable={path === tabbable}
          renaming={path === renaming}
          actions={rowActions}
        />
      )),
    [
      projectId,
      projectPath,
      visibleMedia,
      offline,
      fileChanges,
      counts,
      tabbable,
      renaming,
    ],
  );
  const takeFiles = useRef(importFiles);
  takeFiles.current = importFiles;
  useEffect(() => {
    const importMedia = (
      files?: FileList,
      place?: (paths: string[]) => Promise<unknown>,
    ) => {
      if (files) void takeFiles.current(files, place);
      else picker.current?.click();
    };
    useWorkspace.setState({ importMedia });
    return () =>
      useWorkspace.setState((state) =>
        state.importMedia === importMedia ? { importMedia: null } : {},
      );
  }, []);

  useEffect(() => {
    if (searchOpen && showing === "media") search.current?.focus();
  }, [searchOpen, showing]);

  return (
    <section
      className="media-panel"
      aria-label="Media"
      data-dragging={dragging || undefined}
      onDragOver={(event) => {
        if (!hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next)))
          setDragging(false);
      }}
      onDrop={(event) => {
        if (!hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDragging(false);
        void importFiles(event.dataTransfer.files);
      }}
    >
      <header className="panel-header">
        <h2 className="panel-views">
          {(
            [
              ["media", "Media"],
              ...(compositions?.length
                ? ([["compositions", "Compositions"]] as const)
                : []),
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              className="panel-view"
              aria-pressed={showing === value}
              onClick={() => setView(value)}
            >
              {label}
            </button>
          ))}
          <button
            className="panel-view"
            aria-pressed={showing === "library"}
            title={hint("viewActiveWindowSelectionEffects")}
            onClick={openLibrary}
          >
            Library
          </button>
        </h2>
        {showing === "library" && offlineLibrary && (
          <span
            className="library-status"
            title={offlineReason(offlineLibrary)}
          >
            Offline
          </span>
        )}
        {showing !== "library" && (
          <div className="panel-header-actions">
            <button
              ref={searchButton}
              className="icon-button"
              aria-label="Search media"
              data-tip="Search media"
              aria-expanded={searchOpen || !!query}
              aria-pressed={searchOpen || !!query}
              hidden={showing !== "media"}
              onClick={() => {
                if (searchOpen || query) {
                  setQuery("");
                  setSearchOpen(false);
                } else {
                  setSearchOpen(true);
                }
              }}
            >
              <MagnifyingGlass />
            </button>
            <button
              ref={importButton}
              className="icon-button"
              aria-label="Import media"
              data-tip="Import media"
              disabled={importing}
              hidden={showing !== "media"}
              onClick={() => picker.current?.click()}
            >
              <Plus />
            </button>
            <button
              className="icon-button"
              aria-label="New timeline"
              data-tip={keymap.fileNewTimeline.label}
              data-tip-keys={keymap.fileNewTimeline.keys.join(", ")}
              hidden={showing !== "compositions"}
              onClick={() => newTimeline(projectId)}
            >
              <Plus />
            </button>
          </div>
        )}
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          accept={acceptedFiles}
          onChange={(event) => {
            void importFiles(event.target.files);
            event.target.value = "";
          }}
        />
      </header>
      {importing && (
        <div className="media-import-status">
          <span role="status">
            {cancelling
              ? "Cancelling import"
              : copyProgress === undefined || copyProgress === 100
                ? "Importing media"
                : `Copying media ${copyProgress}%`}
          </span>
          {desktop && copyProgress !== undefined && copyProgress < 100 && (
            <button
              className="text-button"
              disabled={cancelling}
              onClick={() => {
                const id = nativeImport.current;
                if (!id) return;
                setCancelling(true);
                void desktop
                  .cancelMediaImport(projectId, id)
                  .catch((error: unknown) => {
                    setCancelling(false);
                    failed(error);
                  });
              }}
            >
              Cancel import
            </button>
          )}
        </div>
      )}
      {ffmpeg !== "ready" && (
        <div className="media-import-status" role="status">
          <span>
            Cutroom needs FFmpeg 5.1 or newer and ffprobe to read and export
            video.
          </span>
          <button
            className="text-button"
            disabled={ffmpeg === "checking"}
            onClick={() => void checkFfmpeg()}
          >
            Check again
          </button>
        </div>
      )}
      {message && (
        <p className="media-message" role="alert">
          {message}
        </p>
      )}
      <div className="media-body">
        {libraryOpened && (
          <LibraryList
            projectId={projectId}
            hidden={showing !== "library"}
            search={librarySearch}
            focusRequest={libraryFocus}
          />
        )}
        {showing === "media" && (searchOpen || !!query) && (
          <div className="media-search">
            <MagnifyingGlass aria-hidden />
            <input
              ref={search}
              type="search"
              aria-label="Search media"
              placeholder="Search media"
              spellCheck={false}
              autoComplete="off"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (query) {
                    setQuery("");
                  } else {
                    setSearchOpen(false);
                    focusByKeyboard(searchButton.current);
                  }
                }
                if (event.key === "ArrowDown") {
                  const first =
                    list.current?.querySelector<HTMLElement>(".media-row");
                  if (!first) return;
                  event.preventDefault();
                  focusMediaRow(first);
                }
              }}
            />
          </div>
        )}
        {showing === "compositions" && compositions && (
          <CompositionList projectId={projectId} paths={compositions} />
        )}
        {query.trim() && visibleMedia?.length === 0 ? (
          <div
            className="media-empty"
            role="status"
            hidden={showing !== "media"}
          >
            No matching media
          </div>
        ) : media?.length === 0 ? (
          <div className="media-invite" hidden={showing !== "media"}>
            {!importing && (
              <>
                <span>Drop footage here.</span>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => picker.current?.click()}
                >
                  <FolderOpen />
                  Import
                </button>
              </>
            )}
          </div>
        ) : (
          <ul
            className="media-list"
            hidden={showing !== "media"}
            ref={list}
            onKeyDown={(event) => {
              if (
                !(event.target instanceof HTMLElement) ||
                !event.target.matches(".media-row") ||
                !reachedByKeyboard(event.target)
              )
                return;
              const action = actionFor(event.nativeEvent);
              const path = event.target.dataset.path;
              if (
                (action === "editBackspace" || action === "editDelete") &&
                path !== undefined
              ) {
                event.preventDefault();
                const row = event.target.getBoundingClientRect();
                const viewport = event.currentTarget.getBoundingClientRect();
                if (row.bottom <= viewport.top || row.top >= viewport.bottom) {
                  focusMediaRow(event.target);
                  return;
                }
                if (!offline.has(path)) void remove(path, true);
                return;
              }
              if (
                event.key === "ArrowLeft" ||
                event.key === "ArrowRight" ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey
              )
                return;
              const rows = [
                ...event.currentTarget.querySelectorAll<HTMLElement>(
                  ".media-row",
                ),
              ];
              const next = listStep(
                event.key,
                rows.indexOf(event.target),
                rows.length,
              );
              if (next === null) return;
              event.preventDefault();
              focusMediaRow(rows[next]);
            }}
          >
            {rows}
          </ul>
        )}
      </div>
      {showing === "media" && !!trash?.files && (
        <div className="media-trash">
          <span>
            Trash <span className="mono">{formatBytes(trash.bytes)}</span>
          </span>
          <button
            className="text-button quiet"
            aria-label="Empty trash"
            onClick={() => setEmptying(true)}
          >
            Empty
          </button>
        </div>
      )}
      {emptying && trash && (
        <Modal
          title="Empty trash?"
          onClose={() => setEmptying(false)}
          initialFocus={keepButton}
        >
          <p className="media-confirm">
            {`This deletes ${trash.files === 1 ? "1 file" : `${trash.files} files`} (${formatBytes(trash.bytes)}) from the project's ${MEDIA_TRASH} folder. Undo cannot bring ${trash.files === 1 ? "it" : "them"} back.`}
          </p>
          <footer className="modal-actions">
            <button
              ref={keepButton}
              className="secondary-button"
              onClick={closeModal}
            >
              Keep files
            </button>
            <button
              className="secondary-button media-confirm-remove"
              onClick={() => {
                setEmptying(false);
                void emptyTrash();
              }}
            >
              Empty trash
            </button>
          </footer>
        </Modal>
      )}
      {used && (
        <ConfirmRemove
          path={used.path}
          uses={used.uses}
          onClose={() => setUsed(undefined)}
          onRemove={() => void remove(used.path, used.keyboard, true)}
        />
      )}
    </section>
  );
}
