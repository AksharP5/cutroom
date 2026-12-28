import { useEffect, useMemo, useState } from "react";
import { FilmStrip } from "@phosphor-icons/react";
import { isMediaItem } from "../../shared/media";
import { hint, runAction } from "../keymap";
import { hasFiles, mediaDrag, MEDIA_DRAG_TYPE } from "../timeline/mediaDrag";
import type { MediaDrag } from "../timeline/mediaDrag";
import { useWorkspace } from "../workspace";
import { placeLibraryAtPlayhead } from "./library";
import { placeAtPlayhead } from "./placeMedia";
import { useSource } from "./source";
import { useTimeline } from "./timeline";

const showMedia = () => runAction("viewActiveWindowSelectionMediaPoolClips");
const draggedItem = (transfer: DataTransfer) =>
  transfer.types.includes(MEDIA_DRAG_TYPE) ? mediaDrag() : null;

/**
 * The first step of a project with nothing on its timeline, inside the frame its picture will fill.
 * Files drop anywhere on the viewer.
 */
export function EmptyProject({
  box,
  projectId,
}: {
  projectId: string;
  box: { left: number; top: number; width: number; height: number };
}) {
  const empty = useTimeline(
    ({ view }) => view?.timeline.clips.length === 0 && !view.drawsOutsideClips,
  );
  const importMedia = useWorkspace((state) => state.importMedia);
  const agentMissing = useWorkspace(
    (state) => state.agent?.available === false,
  );
  const files = useWorkspace((state) => (empty ? state.fileChanges : null));
  const hasMedia = useMemo(
    () =>
      files &&
      Object.keys(files).some(
        (path) => files[path] !== null && isMediaItem(path),
      ),
    [files],
  );
  const mediaVisible = useWorkspace(
    (state) =>
      state.left &&
      (state.leftLayout === "split" || state.leftPanel === "media"),
  );
  const [dropping, setDropping] = useState<MediaDrag | "files" | null>(null);
  // Escape ends the drag at its source, without a drop or leave in the viewer.
  useEffect(() => {
    if (!dropping) return;
    const clear = () => setDropping(null);
    document.addEventListener("dragend", clear);
    return () => document.removeEventListener("dragend", clear);
  }, [dropping]);
  const sourceShown = useSource((state) => state.shown);
  if (!empty || sourceShown) return null;
  const reveal = hasMedia && !mediaVisible;
  return (
    <section
      className="edit-start"
      aria-label="Start"
      data-dropping={!!dropping || undefined}
      onDragOver={(event) => {
        const item = draggedItem(event.dataTransfer);
        if (!item && !(importMedia && hasFiles(event.dataTransfer))) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDropping(item ?? "files");
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next)))
          setDropping(null);
      }}
      onDrop={(event) => {
        setDropping(null);
        const item = draggedItem(event.dataTransfer);
        if (item) {
          event.preventDefault();
          if (item.library) void placeLibraryAtPlayhead(item.library, "first");
          else void placeAtPlayhead(projectId, item, "first");
          return;
        }
        if (!importMedia || !hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        showMedia();
        importMedia(event.dataTransfer.files);
      }}
    >
      <div className="edit-start-frame" style={box}>
        <FilmStrip className="edit-start-mark" aria-hidden />
        {dropping ? (
          <>
            <h2>
              {dropping === "files" ? "Import to Media" : "Add to timeline"}
            </h2>
            {dropping !== "files" && (
              <p className="edit-start-name">
                <bdi>
                  {dropping.library?.title ?? dropping.path.split("/").at(-1)}
                </bdi>
              </p>
            )}
          </>
        ) : (
          <>
            <h2>{hasMedia ? "Start your timeline" : "Add your footage"}</h2>
            <p>
              {hasMedia
                ? "Drag a clip from Media here or onto the timeline."
                : "Drop files here to import them into Media."}
            </p>
            <div className="edit-start-actions">
              <button
                className="primary-button"
                disabled={!importMedia}
                title={
                  reveal
                    ? hint("viewActiveWindowSelectionMediaPoolClips")
                    : undefined
                }
                onClick={() => {
                  showMedia();
                  if (!reveal) importMedia?.();
                }}
              >
                {reveal ? "Show media" : "Import media"}
              </button>
              <button
                className="secondary-button"
                onClick={() => {
                  useWorkspace.setState({ left: true, leftPanel: "agent" });
                  // With no agent installed the message box is off, and the chat says how to set one up.
                  requestAnimationFrame(() =>
                    document
                      .querySelector<HTMLElement>(
                        agentMissing
                          ? ".chat-empty button"
                          : ".composer textarea",
                      )
                      ?.focus({ focusVisible: true }),
                  );
                }}
              >
                {agentMissing ? "Set up an agent" : "Ask the agent"}
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
