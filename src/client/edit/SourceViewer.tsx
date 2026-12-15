import { canAddVersion } from "../../shared/timeline/versions";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { X } from "@phosphor-icons/react";
import { z } from "zod";
import { libraryTitle } from "../../shared/library";
import type { LibraryItem } from "../../shared/library";
import { makesProxy, needsVideoProxy } from "../../shared/media";
import { RuntimeStateSchema } from "../../shared/preview";
import { pictureTime } from "../../shared/timeline/pictureSource";
import type { PictureSource } from "../../shared/timeline/pictureSource";
import { formatTimecode } from "../../shared/timeline/timecode";
import { TimecodeText } from "../components/TimecodeText";
import { mediaUrl } from "../api";
import {
  fetchMediaProbe,
  fetchMediaReady,
  fetchPictureSource,
  mediaAssetUrl,
} from "../mediaAsset";
import { openContextMenu } from "../components/ContextMenu";
import { blurPointerButton, hint, keymap } from "../keymap";
import { createTimelineMedia } from "../timeline/media";
import { MEDIA_DRAG_TYPE, setMediaDrag } from "../timeline/mediaDrag";
import type { MediaDrag } from "../timeline/mediaDrag";
import { reportEditorError, showToast, useWorkspace } from "../workspace";
import {
  closeSource,
  openSourceMarks,
  placeSource,
  setSourceVideoTiming,
  sourcePlayer,
  sourceRange,
  useSource,
} from "./source";
import { addClipVersion, versionMediaTarget } from "./versions";
import { useTimeline } from "./timeline";
import { ScrubMarks, ScrubTrack } from "./TransportBar";
import { SourceStrip, drawFileWave } from "./SourceStrip";
import { ViewerHud } from "./ViewerHud";
import {
  createViewerWait,
  LOADING_FRAME,
  paintViewerWait,
} from "./viewerHandoff";
import type { RuntimePlayer } from "./transport";
import "./viewer-wait.css";

const edits = [
  {
    mode: "insert",
    label: "Insert",
    action: "editInsertOverwriteActionInsert",
  },
  {
    mode: "overwrite",
    label: "Overwrite",
    action: "editInsertOverwriteActionOverwrite",
  },
] as const;
/** A Library item, a lower third or title, usually goes over the picture. */
const onTop = {
  mode: "top",
  label: "Place on top",
  action: "editInsertOverwriteActionPlaceOnTop",
} as const;

/**
 * A seek lands just inside its frame, so a file at the timeline's own rate shows that frame and
 * not the one before it.
 */
const INSIDE_FRAME = 0.001;

/** How long a seek that draws no new frame holds the next one back. */
const PRESENT_MS = 100;

/**
 * A media element as the transport plays it. One seek is on its way to the screen at a time and
 * the newest one asked for waits its turn: Chromium can present the frame of a paused seek after
 * a later seek has finished, which leaves the earlier frame on screen.
 */
function mediaPlayer(
  element: HTMLMediaElement,
  seekPosition: (seconds: number) => number,
  readPosition: () => number,
  onSeekPending?: (pending: boolean) => void,
): RuntimePlayer {
  let waiting: number | null = null;
  let turn = 0;
  let busy = false;
  function go(seconds: number) {
    const mine = ++turn;
    busy = true;
    const shown = () => {
      if (mine !== turn || !busy) return;
      busy = false;
      if (waiting === null) {
        onSeekPending?.(false);
        return;
      }
      const next = waiting;
      waiting = null;
      go(next);
    };
    const video = element instanceof HTMLVideoElement;
    if (video) element.requestVideoFrameCallback(shown);
    element.addEventListener(
      "seeked",
      // Sound has no frame to wait for, and a seek within the frame on screen draws none.
      () => (video ? setTimeout(shown, PRESENT_MS) : shown()),
      { once: true },
    );
    element.currentTime = Math.min(seekPosition(seconds), element.duration);
  }
  return {
    play() {
      onSeekPending?.(false);
      // The playhead may start playing while a paused seek is still painting.
      if (waiting !== null) {
        const next = waiting;
        waiting = null;
        go(next);
      }
      void element.play().catch((error: unknown) => {
        // A pause before playback starts rejects the play it interrupted.
        if (!(error instanceof DOMException && error.name === "AbortError"))
          reportEditorError("viewer", error);
      });
    },
    pause: () => element.pause(),
    seek(seconds) {
      onSeekPending?.(true);
      if (busy) waiting = seconds;
      else go(seconds);
    },
    time: () => waiting ?? readPosition(),
    clock: () => null,
    playing: () => !element.paused && !element.ended,
    setMuted(muted) {
      element.muted = muted;
    },
    setVolume(volume) {
      element.volume = volume;
    },
  };
}

/** A still has no time of its own, so its playhead runs on the clock. */
function stillPlayer(): RuntimePlayer {
  let at = 0;
  let started: number | null = null;
  const time = () =>
    started === null ? at : at + (performance.now() - started) / 1000;
  return {
    play() {
      started ??= performance.now();
    },
    pause() {
      at = time();
      started = null;
    },
    seek(seconds) {
      at = seconds;
      if (started !== null) started = performance.now();
    },
    time,
    clock: () => null,
    playing: () => started !== null,
    setMuted() {},
  };
}

/** The whole file's waveform, drawn when its peaks arrive and when the viewer resizes. */
function Waveform({
  projectId,
  file,
  version,
}: {
  projectId: string;
  file: MediaDrag;
  version: string | null;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const draw = () => {
      const context = element.getContext("2d");
      const width = Math.round(element.clientWidth * devicePixelRatio);
      const height = Math.round(element.clientHeight * devicePixelRatio);
      if (!context || !width || !height) return;
      element.width = width;
      element.height = height;
      context.fillStyle = getComputedStyle(element).color;
      drawFileWave(context, media, file, { x: 0, y: 0, width, height });
    };
    const media = createTimelineMedia(projectId, "index.html", draw, {
      [file.path]: version,
    });
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    return () => {
      observer.disconnect();
      media.dispose();
    };
  }, [projectId, file.path, file.seconds, version]);
  return <canvas ref={canvas} className="edit-source-wave" />;
}

function toggleSourceFullscreen(
  event: MouseEvent<HTMLElement>,
  onToggleFullscreen?: () => void,
) {
  if (
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    (event.target instanceof Element &&
      event.target.closest('button, input, textarea, a, [role="slider"]'))
  )
    return;
  onToggleFullscreen?.();
}

/**
 * The loaded file itself, as a box that drags onto the timeline: a picture or a still fitted to
 * the stage, or a waveform across it. Remounts when the file changes.
 */
function SourceMedia({
  projectId,
  file,
  version,
  onToggleFullscreen,
}: {
  projectId: string;
  file: MediaDrag;
  version: string | null;
  onToggleFullscreen?: () => void;
}) {
  useEffect(
    () => openSourceMarks(projectId, file.path),
    [projectId, file.path, version],
  );
  const media = useRef<HTMLMediaElement | null>(null);
  const hold = (element: HTMLMediaElement | null) => {
    media.current = element;
  };
  /** Width over height, once the file says; a picture fills the stage at that shape. */
  const [shape, setShape] = useState(16 / 9);
  const waitLabel = useRef<HTMLDivElement>(null);
  const src = mediaUrl(projectId, file.path, version);
  const name = file.path.split("/").at(-1);
  const failed = () => {
    closeSource();
    showToast(`${name} could not be opened.`);
  };
  useEffect(() => {
    const element = media.current;
    if (!element) {
      sourcePlayer.attach(stillPlayer());
      return () => sourcePlayer.attach(null);
    }
    const controller = new AbortController();
    const { signal } = controller;
    const video = element instanceof HTMLVideoElement ? element : null;
    const showWait = createViewerWait((message) =>
      paintViewerWait(waitLabel.current, sourcePlayer, message),
    );
    let preparing = false;
    let seeking = false;
    const updateWait = () => {
      if (preparing) {
        showWait("Preparing footage");
        return;
      }
      const { state } = sourcePlayer.use.getState();
      showWait(
        seeking && (state.kind === "stopped" || state.kind === "scrubbing")
          ? LOADING_FRAME
          : null,
      );
    };
    let sourceStart = file.start ?? 0;
    let proxyOffset = 0;
    let pictures: PictureSource | null = null;
    let attached = false;
    const native = !file.codec || !needsVideoProxy(file.codec);
    let canAttach = !video || (native && file.codec !== undefined);
    let confirmed = false;
    const ready = () => {
      if (!canAttach || attached) return;
      // Video length comes from its picture stream. The element still reports audio length.
      if (
        !video &&
        Number.isFinite(element.duration) &&
        element.duration !== file.seconds
      )
        useSource.setState({ file: { ...file, seconds: element.duration } });
      if (video?.videoWidth) setShape(video.videoWidth / video.videoHeight);
      attached = true;
      sourcePlayer.attach(
        mediaPlayer(
          element,
          (seconds) => {
            const source = sourceStart + seconds;
            const asked = source + INSIDE_FRAME;
            const playing =
              sourcePlayer.use.getState().state.kind === "playing";
            const seek = playing ? asked : pictureTime(pictures, asked, source);
            return Math.max(0, seek - proxyOffset);
          },
          () => Math.max(0, element.currentTime + proxyOffset - sourceStart),
          video
            ? (pending) => {
                if (signal.aborted) return;
                seeking = pending;
                updateWait();
              }
            : undefined,
        ),
      );
    };
    if (element.readyState >= element.HAVE_METADATA) ready();
    element.addEventListener("loadedmetadata", ready, { signal });

    if (video) {
      video.addEventListener(
        "loadeddata",
        () => {
          preparing = false;
          updateWait();
        },
        { signal },
      );
      const asset = (kind: string) =>
        mediaAssetUrl(projectId, kind, file.path, version);
      video.addEventListener(
        "error",
        () => {
          if (confirmed) failed();
        },
        { signal },
      );
      if (native) video.src = src;
      const prepare = async () => {
        const probe = await fetchMediaProbe(asset("probe"), signal);
        signal.throwIfAborted();
        if (probe?.video) {
          sourceStart = probe.video.start ?? 0;
          setSourceVideoTiming(probe.video, version);
        }
        if (!probe?.video || !needsVideoProxy(probe.video.codec)) {
          confirmed = canAttach = true;
          if (!native) video.src = src;
          else if (video.error) failed();
          else if (video.readyState >= video.HAVE_METADATA) ready();
          return;
        }
        canAttach = false;
        if (attached) {
          sourcePlayer.attach(null);
          attached = false;
        }
        if (native) {
          video.removeAttribute("src");
          video.load();
        }
        preparing = true;
        seeking = false;
        updateWait();
        const editingProxy = makesProxy(probe.video);
        if (editingProxy) proxyOffset = probe.video.proxyOffset ?? 0;
        void fetchPictureSource(asset("frames"), signal).then((index) => {
          if (!index || signal.aborted) return;
          pictures = index;
          const { state, frame } = sourcePlayer.use.getState();
          if (attached && state.kind === "stopped") sourcePlayer.seek(frame);
        });
        const url = editingProxy
          ? asset(
              video.canPlayType("application/vnd.apple.mpegurl")
                ? "editing-proxy"
                : "proxy",
            )
          : `/api/projects/${encodeURIComponent(projectId)}/isolated-preview?${new URLSearchParams({ source: file.path, v: version ?? "" })}`;
        if (!(await fetchMediaReady(url, signal, 250, "HEAD"))) {
          if (!signal.aborted) failed();
          return;
        }
        if (!signal.aborted) {
          confirmed = canAttach = true;
          video.src = url;
        }
      };
      void prepare().catch((error: unknown) => {
        if (signal.aborted) return;
        console.warn("Source footage could not be prepared", error);
        failed();
      });
    }
    return () => {
      controller.abort();
      showWait(null);
      sourcePlayer.attach(null);
    };
  }, []);
  const pictured = file.kind === "video" || file.kind === "image";
  return (
    <>
      <div
        className="edit-source-media"
        data-kind={pictured ? file.kind : "audio"}
        style={
          pictured
            ? {
                aspectRatio: shape,
                width: `min(100cqw, calc(100cqh * ${shape}))`,
              }
            : undefined
        }
        draggable
        onDragStart={(event) => {
          const range = sourceRange();
          const chip = event.currentTarget.nextElementSibling;
          if (!range || !chip) return;
          if (range.format?.matchSourceVersion !== version)
            range.format = undefined;
          event.dataTransfer.setData(MEDIA_DRAG_TYPE, range.path);
          event.dataTransfer.effectAllowed = "copy";
          // The timeline draws the clip where it will land; the pointer carries only its name.
          event.dataTransfer.setDragImage(chip, 0, 0);
          setMediaDrag(range);
        }}
        onDragEnd={() => setMediaDrag(null)}
        onDoubleClick={
          pictured
            ? (event) => toggleSourceFullscreen(event, onToggleFullscreen)
            : undefined
        }
        onContextMenu={(event) =>
          openContextMenu(
            event,
            "Source",
            [
              ...edits.map(({ action }) => ({ action })),
              "separator",
              { action: "markIn" },
              { action: "markOut" },
              { action: "markResetInOut" },
              "separator",
              { label: "Close source", run: closeSource },
            ],
            event.currentTarget,
          )
        }
      >
        {file.kind === "image" && (
          <img
            src={src}
            alt=""
            draggable={false}
            onLoad={({ currentTarget: image }) =>
              setShape(image.naturalWidth / image.naturalHeight)
            }
            onError={failed}
          />
        )}
        {file.kind === "video" && (
          <>
            <video ref={hold} preload="auto" playsInline />
            <div
              ref={waitLabel}
              className="edit-preparing viewer-wait"
              role="status"
              hidden
            />
          </>
        )}
        {!pictured && (
          <>
            <audio ref={hold} src={src} preload="auto" onError={failed} />
            <Waveform projectId={projectId} file={file} version={version} />
            <ScrubMarks player={sourcePlayer} />
          </>
        )}
        <ViewerHud player={sourcePlayer} />
      </div>
      <span className="edit-source-chip" aria-hidden="true">
        {name}
      </span>
    </>
  );
}

/** The runtime's bridge is up: it says so once, then reports its state as it runs. */
const RuntimeReadySchema = z.object({
  source: z.literal("hf-preview"),
  type: z.enum(["ready", "state"]),
});

const LIBRARY_READY_TIMEOUT = 15_000;

function failLibraryPreview(name: string, reason: string) {
  const item = useSource.getState().file?.library;
  if (item?.name !== name) return;
  closeSource();
  showToast(`${libraryTitle(item.title)} could not be opened. ${reason}`);
}

/**
 * A library item's preview frame as the transport plays it, through the HyperFrames runtime's
 * own control messages. Between the runtime's reports the time runs on the page clock.
 */
function libraryPlayer(
  frame: HTMLIFrameElement,
): RuntimePlayer & { dispose(): void } {
  let at = 0;
  let since: number | null = null;
  const post = (action: string, payload: object = {}) =>
    frame.contentWindow?.postMessage(
      { source: "hf-parent", type: "control", action, ...payload },
      "*",
    );
  // A frame's timestamp can precede the instant playback started, which is no time at all.
  const time = (now = performance.now()) =>
    since === null ? at : at + Math.max(0, now - since) / 1000;
  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== frame.contentWindow) return;
    const state = RuntimeStateSchema.safeParse(event.data);
    if (!state.success) return;
    at = state.data.currentTime;
    since = state.data.isPlaying ? performance.now() : null;
  };
  window.addEventListener("message", receive);
  return {
    play() {
      since ??= performance.now();
      post("play");
    },
    pause() {
      at = time();
      since = null;
      post("pause");
    },
    seek(seconds) {
      at = seconds;
      if (since !== null) since = performance.now();
      post("seek", { timeSeconds: seconds + INSIDE_FRAME, seekMode: "commit" });
    },
    time: (now) => time(now),
    clock: () => null,
    playing: () => since !== null,
    setMuted: (muted) => post("set-muted", { muted }),
    setVolume: (volume) => post("set-volume", { volume }),
    dispose: () => window.removeEventListener("message", receive),
  };
}

/**
 * A library item playing live from Cutroom's cache, at the project's size, in the same sandbox
 * as project previews. Its picture drags onto the timeline like footage.
 */
function LibrarySource({
  item,
  onToggleFullscreen,
}: {
  item: LibraryItem;
  onToggleFullscreen?: () => void;
}) {
  const size = useTimeline((state) => state.view?.size) ?? {
    width: 1920,
    height: 1080,
  };
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const { name } = item;
  const request = `/api/cutroom/library/${encodeURIComponent(name)}/preview?width=${size.width}&height=${size.height}`;
  const [preview, setPreview] = useState<{
    request: string;
    url: string;
  } | null>(null);
  const src = preview?.request === request ? preview.url : null;
  // Building the preview can download the item; a failure closes the source with its reason.
  useEffect(() => {
    const closing = new AbortController();
    fetch(request, { signal: closing.signal })
      .then(async (response) => {
        if (!response.ok)
          throw new Error(
            z.object({ error: z.string() }).safeParse(await response.json())
              .data?.error ?? `The preview failed (${response.status}).`,
          );
        await response.body?.cancel();
        if (!closing.signal.aborted) setPreview({ request, url: response.url });
      })
      .catch((error: unknown) => {
        if (closing.signal.aborted) return;
        failLibraryPreview(
          name,
          error instanceof Error ? error.message : String(error),
        );
      });
    return () => closing.abort();
  }, [name, request]);
  // The frame draws at the project's size and scales to the stage.
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(() =>
      element.style.setProperty(
        "--library-scale",
        String(element.clientWidth / size.width),
      ),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [size.width]);
  // Listen before a cached frame can announce readiness. The download has already finished.
  useLayoutEffect(() => {
    const element = frame.current;
    if (!src || !element) return;
    const player = libraryPlayer(element);
    const ready = (event: MessageEvent<unknown>) => {
      if (
        useSource.getState().file?.library?.name !== name ||
        event.source !== element.contentWindow ||
        !RuntimeReadySchema.safeParse(event.data).success
      )
        return;
      window.clearTimeout(deadline);
      window.removeEventListener("message", ready);
      sourcePlayer.attach(player);
    };
    const deadline = window.setTimeout(() => {
      window.removeEventListener("message", ready);
      failLibraryPreview(name, "The preview did not finish loading.");
    }, LIBRARY_READY_TIMEOUT);
    window.addEventListener("message", ready);
    return () => {
      window.clearTimeout(deadline);
      window.removeEventListener("message", ready);
      sourcePlayer.attach(null);
      player.dispose();
    };
  }, [name, src]);
  const shape = size.width / size.height;
  const title = libraryTitle(item.title);
  return (
    <>
      <div
        ref={box}
        className="edit-source-media library-source"
        data-kind="composition"
        style={{
          aspectRatio: shape,
          width: `min(100cqw, calc(100cqh * ${shape}))`,
        }}
        draggable
        onDragStart={(event) => {
          const range = sourceRange();
          const chip = event.currentTarget.nextElementSibling;
          if (!range || !chip) return;
          event.dataTransfer.setData(MEDIA_DRAG_TYPE, range.path);
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setDragImage(chip, 0, 0);
          setMediaDrag(range);
        }}
        onDragEnd={() => setMediaDrag(null)}
        onDoubleClick={(event) =>
          toggleSourceFullscreen(event, onToggleFullscreen)
        }
      >
        {src && (
          <iframe
            key={src}
            ref={frame}
            src={src}
            title={title}
            sandbox="allow-scripts"
            tabIndex={-1}
            style={{ width: size.width, height: size.height }}
          />
        )}
        <ViewerHud player={sourcePlayer} />
      </div>
      <span className="edit-source-chip" aria-hidden="true">
        {title}
      </span>
    </>
  );
}

/** How much Insert, Overwrite and a drag would place: in to out, or the whole file. */
function PlacedLength() {
  const fps = sourcePlayer.use((state) => state.fps);
  const frames = sourcePlayer.use(
    ({ range, duration }) => (range.out ?? duration) - (range.in ?? 0),
  );
  return (
    <span className="edit-source-length" title="Length to place">
      <TimecodeText timecode={formatTimecode(frames, fps)} />
    </span>
  );
}

/**
 * One media file over the timeline's picture, played and marked with the transport's own keys.
 * Its picture drags onto the timeline as the marked range. The timeline's preview stays loaded
 * underneath, so switching back shows it at once.
 */
export function SourceViewer({
  projectId,
  onToggleFullscreen,
}: {
  projectId: string;
  onToggleFullscreen?: () => void;
}) {
  const file = useSource((state) => state.file);
  const shown = useSource((state) => state.shown);
  const versionClip = useTimeline((state) => {
    const clip = file && versionMediaTarget(state, file.kind);
    return clip && state.view && canAddVersion(clip, state.view.timeline)
      ? clip
      : null;
  });
  const version = useWorkspace((state) =>
    file ? state.fileChanges[file.path] : undefined,
  );
  if (!file)
    return shown ? (
      <div className="edit-source" role="group" aria-label="Source">
        <div className="edit-source-stage">
          <p className="edit-source-empty">Open a file from Media</p>
        </div>
      </div>
    ) : null;
  return (
    <div
      className="edit-source"
      role="group"
      aria-label="Source"
      hidden={!shown}
    >
      <header className="edit-source-head" onClick={blurPointerButton}>
        <span className="edit-source-name" title={file.path}>
          {file.library
            ? libraryTitle(file.library.title)
            : file.path.split("/").at(-1)}
        </span>
        <PlacedLength />
        {file.library && (
          <span className="library-meta" title={file.library.description}>
            {file.library.description}
          </span>
        )}
        <span className="edit-grow" />
        {(file.library ? [...edits, onTop] : edits).map(
          ({ mode, label, action }) => (
            <button
              key={mode}
              className="edit-tool"
              title={hint(action)}
              onClick={() => placeSource(projectId, mode)}
            >
              <span>{label}</span>
              <kbd>{keymap[action].keys[0]}</kbd>
            </button>
          ),
        )}
        <button
          className="edit-tool"
          hidden={!!file.library}
          disabled={!versionClip || version === null}
          onClick={() => {
            const range = sourceRange();
            if (versionClip && range) addClipVersion(versionClip, range);
          }}
        >
          Add version
        </button>
        <button
          className="edit-icon"
          aria-label="Close source"
          data-tip="Close source"
          onClick={closeSource}
        >
          <X size={14} />
        </button>
      </header>
      <div className="edit-source-stage">
        {/* Gone from this name: a rename gives the file its new path, and a listing without it closes
        the source. Asking for it until then would only fail and close the source. */}
        {file.library ? (
          <LibrarySource
            key={file.library.name}
            item={file.library}
            onToggleFullscreen={onToggleFullscreen}
          />
        ) : (
          version !== null && (
            <SourceMedia
              key={`${file.path}:${version}`}
              projectId={projectId}
              file={file}
              version={version ?? null}
              onToggleFullscreen={onToggleFullscreen}
            />
          )
        )}
      </div>
      <ScrubTrack player={sourcePlayer}>
        {file.kind === "video" && !file.library && version !== null && (
          <SourceStrip
            key={`${file.path}:${version}`}
            projectId={projectId}
            file={file}
            version={version ?? null}
          />
        )}
      </ScrubTrack>
    </div>
  );
}
