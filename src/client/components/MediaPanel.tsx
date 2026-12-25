import { canAddVersion } from "../../shared/timeline/versions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  FolderOpen,
  MagnifyingGlass,
  Plus,
  Waveform,
} from "@phosphor-icons/react";
import { z } from "zod";
import {
  MEDIA_TRASH,
  MediaImportResultSchema,
  MediaTrashSchema,
  isHeic,
  isMediaItem,
  mediaKind,
  mediaKinds,
  mediaSearch,
  needsVideoProxy,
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
import { RunningWorkSchema } from "../../shared/project";
import { api, json, mediaUrl, reportCommittedEntry } from "../api";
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
  currentCompositionEpoch,
  isNavigatingComposition,
  loadTimeline,
  stepHistory,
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

// Every row selects one number, so a timeline edit only renders the rows whose counts changed.
const usedMediaByTimeline = new WeakMap<
  TimelineView,
  {
    files: ReturnType<typeof useWorkspace.getState>["fileChanges"];
    counts: ReadonlyMap<string, number>;
  }
>();

function usedMediaCount(view: TimelineView, name: string) {
  const files = useWorkspace.getState().fileChanges;
  const cached = usedMediaByTimeline.get(view);
  if (cached?.files === files) return cached.counts.get(name) ?? 0;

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
  return counts.get(name) ?? 0;
}

/** The timeline's cached JPEG is enough for a row, even if its editing proxy is still being made. */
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
function MediaRow({
  projectId,
  projectPath,
  path,
  kind,
  offline,
  tabbable,
  onFocus,
  renaming,
  onRename,
  onRenameCommit,
  onRenameCancel,
  onRemove,
  onRelink,
}: {
  projectId: string;
  /** The project's folder on disk, for the desktop's file manager. */
  projectPath: string;
  path: string;
  kind: (typeof mediaKinds)[number]["kind"];
  offline: boolean;
  /** One row is in the tab order; the arrow keys move between rows. */
  tabbable: boolean;
  onFocus(): void;
  renaming: boolean;
  onRename(): void;
  /** The new name without its extension; `key` when Enter asked for it. */
  onRenameCommit(stem: string, by: "key" | "blur"): Promise<boolean>;
  onRenameCancel(): void;
  onRemove(): void;
  /** Asks for the file to put back; only while this one is offline. */
  onRelink(): void;
}) {
  const uses = useTimeline((state) =>
    state.projectId === projectId && state.view
      ? usedMediaCount(state.view, path)
      : 0,
  );
  const [audioDuration, setAudioDuration] = useState<number | null>(null);
  // How much of the file's editing copy is made, while it is being made. The row redraws only
  // when its own whole percent changes.
  const percent = usePreparation((state) => {
    const made = state.progress.get(path);
    return made === undefined ? null : Math.floor(made * 100);
  });
  // Decoders start only for rows that have been on screen.
  const row = useRef<HTMLLIElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = row.current;
    if (!element || seen) return;
    // One callback can carry several entries, such as a hidden panel's and then the shown one's.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen]);
  const changed = useWorkspace((state) => state.fileChanges[path]);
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
    if (offline) return onRelink();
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
        if (event.target === event.currentTarget) onFocus();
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
                    { label: "Find missing file…", run: onRelink },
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
            { label: "Rename", run: onRename },
            { label: "Remove", run: onRemove },
            ...(reveal.length ? ["separator" as const, ...reveal] : []),
          ],
          event.currentTarget,
        );
      }}
    >
      <span className="media-thumb" aria-hidden="true">
        {video &&
          (needsVideoProxy(video.codec) ? (
            <VideoFrameThumbnail key={thumbnail} url={thumbnail} />
          ) : (
            <video src={`${src}#t=0.1`} preload="metadata" muted playsInline />
          ))}
        {!gone && kind === "audio" && (
          <>
            <Waveform size={14} />
            {seen && (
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
          onCommit={onRenameCommit}
          onCancel={() => {
            // Focus moves first: the row takes the keys back as the field closes.
            if (row.current?.contains(document.activeElement))
              focusByKeyboard(row.current);
            onRenameCancel();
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
}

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
  const libraryCatalog = useLibrary((state) => state.catalog);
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
  const panel = useRef<HTMLElement>(null);
  // Its panel key lands on the list's current file, or on Import while there is none.
  // A hidden Media shows first, so its key always lands on a visible row.
  const reveal = () =>
    flushSync(() =>
      useWorkspace.setState((state) =>
        state.leftLayout === "focus"
          ? { left: true, leftPanel: "media" }
          : { left: true },
      ),
    );
  useKeymap({
    viewActiveWindowSelectionEffects: () => {
      reveal();
      openLibrary();
      setLibraryFocus((count) => count + 1);
    },
    viewActiveWindowSelectionMediaPoolClips: () => {
      reveal();
      if (showing === "library") setView("media");
      focusMediaRow(
        panel.current?.querySelector<HTMLElement>('.media-row[tabindex="0"]') ??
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
    const row =
      path === null
        ? null
        : list.current?.querySelector<HTMLElement>(
            `[data-path="${CSS.escape(path)}"]`,
          );
    focusMediaRow(row ?? search.current ?? importButton.current);
  }, [media]);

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
      if (!confirmUsed) {
        const { uses } = await api(
          `${cutroomUrl}/media/uses?path=${encodeURIComponent(path)}`,
          z.object({ uses: z.number() }),
        );
        if (uses) return setUsed({ path, uses, keyboard });
      }
      const response = await fetch(`/api/cutroom${cutroomUrl}/media/remove`, {
        ...json("POST", { path, confirmUsed }),
        headers: { "content-type": "application/json" },
      });
      const body: unknown = await response.json();
      const asked = z.object({ uses: z.number().positive() }).safeParse(body);
      if (response.status === 409 && asked.success && !confirmUsed) {
        setUsed({ path, uses: asked.data.uses, keyboard });
        return;
      }
      if (!response.ok)
        throw new Error(
          z.object({ error: z.string() }).safeParse(body).data?.error ??
            `The file could not be removed (${response.status}).`,
        );
      reportCommittedEntry(`${cutroomUrl}/media/remove`, response.headers);
      if (useSource.getState().file?.path === path) closeSource();
      if (keyboard) focusNext.current = neighbour ?? null;
      // A remove history could not record still moved the file; it just has no Undo.
      const { historyId } = z
        .object({ historyId: z.string().optional() })
        .parse(body);
      const dismiss = showToast(
        `Moved ${fileName(path)} to the project's ${MEDIA_TRASH} folder.`,
        historyId
          ? {
              label: "Undo",
              run: () => {
                dismiss();
                void stepHistory(projectId, "undo", historyId).catch(
                  (error: unknown) =>
                    showToast(
                      error instanceof Error ? error.message : String(error),
                    ),
                );
              },
            }
          : null,
        { tone: "info", transient: true },
      );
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
      if (text && place) reveal();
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
      ref={panel}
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
        {showing === "library" && libraryCatalog?.offline && (
          <span
            className="library-status"
            title={offlineReason(libraryCatalog.savedAt)}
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
            Cutroom needs FFmpeg to read video and export. Install it with your
            package manager.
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
        {showing === "library" ? null : showing === "compositions" &&
          compositions ? (
          <CompositionList projectId={projectId} paths={compositions} />
        ) : query.trim() && visibleMedia?.length === 0 ? (
          <div className="media-empty" role="status">
            No matching media
          </div>
        ) : media?.length === 0 ? (
          <div className="media-invite">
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
            {visibleMedia?.map(({ path, kind }) => (
              <MediaRow
                key={path}
                projectId={projectId}
                projectPath={projectPath}
                path={path}
                kind={kind}
                offline={offline.has(path)}
                tabbable={path === tabbable}
                onFocus={() => {
                  setFocused(path);
                }}
                renaming={path === renaming}
                onRename={() => setRenaming(path)}
                onRenameCommit={(stem, by) => rename(path, stem, by)}
                onRenameCancel={() => setRenaming(undefined)}
                onRemove={() => void remove(path)}
                onRelink={() => findMissing(path)}
              />
            ))}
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
        <Modal
          title={`Remove ${fileName(used.path)}?`}
          onClose={() => setUsed(undefined)}
          initialFocus={keepButton}
        >
          <p className="media-confirm">
            {`This file has ${used.uses} ${used.uses === 1 ? "use" : "uses"} in the project. Removing it leaves existing clips and references offline until you undo.`}
          </p>
          <footer className="modal-actions">
            <button
              ref={keepButton}
              className="secondary-button"
              onClick={closeModal}
            >
              Keep file
            </button>
            <button
              className="secondary-button media-confirm-remove"
              onClick={() => {
                setUsed(undefined);
                void remove(used.path, used.keyboard, true);
              }}
            >
              Remove
            </button>
          </footer>
        </Modal>
      )}
    </section>
  );
}
