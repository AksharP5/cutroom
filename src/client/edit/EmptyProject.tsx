import { useState } from "react";
import type { DragEvent } from "react";
import { FilmStrip } from "@phosphor-icons/react";
import { useWorkspace } from "../workspace";
import { useSource } from "./source";
import { useTimeline } from "./timeline";

const showMedia = () =>
  useWorkspace.setState((state) =>
    state.leftLayout === "focus"
      ? { left: true, leftPanel: "media" }
      : { left: true },
  );

const hasFiles = (event: DragEvent) =>
  event.dataTransfer.types.includes("Files");

/**
 * The first step of a project with nothing on its timeline, inside the frame its picture will fill.
 * Files drop anywhere on the viewer.
 */
export function EmptyProject({
  box,
}: {
  box: { left: number; top: number; width: number; height: number };
}) {
  const empty = useTimeline(
    ({ view }) => view?.timeline.clips.length === 0 && !view.drawsOutsideClips,
  );
  const importMedia = useWorkspace((state) => state.importMedia);
  const agentMissing = useWorkspace(
    (state) => state.agent?.available === false,
  );
  const [dropping, setDropping] = useState(false);
  const sourceShown = useSource((state) => state.shown);
  if (!empty || sourceShown) return null;
  return (
    <section
      className="edit-start"
      aria-label="Start"
      data-dropping={dropping || undefined}
      onDragOver={(event) => {
        if (!importMedia || !hasFiles(event)) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next)))
          setDropping(false);
      }}
      onDrop={(event) => {
        if (!importMedia || !hasFiles(event)) return;
        event.preventDefault();
        setDropping(false);
        showMedia();
        importMedia(event.dataTransfer.files);
      }}
    >
      <div className="edit-start-frame" style={box}>
        <FilmStrip className="edit-start-mark" aria-hidden />
        <h2>Add your footage</h2>
        <p>Drop files here, then drag them from Media to the timeline.</p>
        <div className="edit-start-actions">
          <button
            className="primary-button"
            disabled={!importMedia}
            onClick={() => {
              showMedia();
              importMedia?.();
            }}
          >
            Import media
          </button>
          <button
            className="secondary-button"
            onClick={() => {
              useWorkspace.setState({ left: true, leftPanel: "agent" });
              // With no agent installed the message box is off, and the chat says how to set one up.
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLElement>(
                    agentMissing ? ".chat-empty button" : ".composer textarea",
                  )
                  ?.focus({ focusVisible: true }),
              );
            }}
          >
            {agentMissing ? "Set up an agent" : "Ask the agent"}
          </button>
        </div>
      </div>
    </section>
  );
}
