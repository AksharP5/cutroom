import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { Timeline } from "../../../shared/timeline/schema";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { TimecodeText } from "../../components/TimecodeText";
import { api, json } from "../../api";
import { clickSelection } from "../../timeline/selection";
import { showToast } from "../../workspace";
import { showSource } from "../source";
import { loadTimeline, stepHistory, useTimeline } from "../timeline";
import { transport } from "../transport";
import {
  pendingEdit,
  shownChanges,
} from "../../../shared/timeline/reviewChanges";
import type { InspectorChange } from "../../../shared/timeline/reviewChanges";

/**
 * What changed, newest first: one row per change, verb first. A row seeks to its clip and selects
 * it; agent work waiting for review keeps its Accept.
 */
export function ChangeList({
  projectId,
  timeline,
  edits,
  clipIds,
  limit,
  times = true,
  hold,
}: {
  projectId: string;
  timeline: Timeline;
  edits: InspectorChange[];
  clipIds?: readonly string[];
  /** Rows shown before "Show all"; pending agent work is always shown. */
  limit: number;
  /** Each row's clip start, or the frame its change is at. Left out where every row is the same clip. */
  times?: boolean;
  /**
   * Keep the rows that are showing, so nothing moves under a pointer or a field in use. Rows
   * still update in place; new ones arrive together once the hold ends.
   */
  hold: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [accepting, setAccepting] = useState<string | null>(null);
  // Closing the project cancels a pending reload, like the timeline's own read.
  const closing = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    closing.current = controller;
    return () => controller.abort();
  }, [projectId]);
  // The rows showing when the hold began; rows still update in place from `edits`.
  const [held, setHeld] = useState<InspectorChange[] | null>(null);
  if (hold && !held) setHeld(edits);
  if (!hold && held) setHeld(null);
  const latest = new Map(edits.map((edit) => [edit.id, edit]));
  const rows =
    hold && held ? held.map((edit) => latest.get(edit.id) ?? edit) : edits;
  if (!rows.length) return null;
  const shown = shownChanges(rows, expanded, limit);
  // While agent work waits, the section is what needs you: it says so and counts that work.
  const waiting = rows.filter(pendingEdit).length;
  const clips = new Map<string | undefined, Timeline["clips"][number]>(
    timeline.clips.map((clip) => [clip.id, clip]),
  );
  const accept = async (edit: InspectorChange) => {
    setAccepting(edit.id);
    const { signal } = closing.current;
    try {
      await api(
        `/projects/${projectId}/review/changes/accept-row`,
        z.object({ ok: z.boolean() }),
        json("POST", {
          groupId: edit.groupId,
          composition: useTimeline.getState().composition,
          clipIds,
        }),
      );
      await loadTimeline(projectId, signal);
    } catch (error) {
      if (!signal.aborted)
        showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setAccepting(null);
    }
  };
  const reveal = (clipId: string, frame: number) => {
    showSource(false);
    transport.seek(frame);
    useTimeline.setState(({ selection, linkedSelection }) => ({
      selection: clickSelection(
        timeline,
        [],
        selection,
        clipId,
        {
          toggle: false,
          range: false,
          alone: false,
        },
        linkedSelection,
      ),
    }));
  };
  return (
    <section className="inspector-section inspector-history">
      <h3>
        {waiting ? "To review" : "Changes"}{" "}
        <span className="inspector-count">{waiting || rows.length}</span>
      </h3>
      <ol className="inspector-changes">
        {shown.map((edit) => {
          // A removed clip keeps its history, but there is nothing left to show.
          const clip = clips.get(edit.revealClipId);
          const [verb, ...rest] = edit.label.split(" ");
          const title = [
            edit.details,
            edit.by === "agent" && (edit.agentName ?? "Agent"),
            edit.at &&
              new Date(edit.at).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
          ]
            .filter(Boolean)
            .join("\n");
          const summary = (
            <>
              <strong>{verb}</strong>{" "}
              {rest
                .join(" ")
                .split(/(\d{2}:\d{2}:\d{2}:\d{2}|\d+(?:\.\d+)?%?)/g)
                .map((part, index) =>
                  index % 2 ? (
                    <span className="inspector-number" key={index}>
                      {part}
                    </span>
                  ) : (
                    part
                  ),
                )}
            </>
          );
          const said = edit.by === "agent" ? edit.agentLabel : null;
          // Agent work is titled by what the agent said it was doing. Its second line keeps the
          // agent's name and what it touched, so an accepted row still says whose it was.
          const text = (
            <>
              <span className="inspector-change-text">
                {said ? <strong>{said}</strong> : summary}
              </span>
              {!said && edit.more && (
                <span className="inspector-change-more">{edit.more}</span>
              )}
              {edit.by === "human" && clip && times && (
                <time>
                  <TimecodeText
                    timecode={formatTimecode(
                      edit.frame ?? clip.start,
                      timeline.fps,
                    )}
                  />
                </time>
              )}
              {edit.by === "agent" && (
                <span className="inspector-change-detail">
                  {edit.agentName ?? "Agent"}
                  {said && (
                    <>
                      {": "}
                      {summary}
                      {edit.more && ` ${edit.more}`}
                    </>
                  )}
                </span>
              )}
            </>
          );
          return (
            <li
              key={edit.id}
              data-by={edit.by}
              data-pending={pendingEdit(edit) || undefined}
            >
              {clip ? (
                <button
                  type="button"
                  className="inspector-change"
                  title={title}
                  onClick={() => reveal(clip.id, edit.frame ?? clip.start)}
                >
                  {text}
                </button>
              ) : (
                <span className="inspector-change" title={title}>
                  {text}
                </span>
              )}
              {edit.by === "agent" && edit.historyId && (
                <button
                  className="inspector-undo"
                  aria-label={`Undo ${edit.label}`}
                  onClick={() =>
                    void stepHistory(projectId, "undo", edit.historyId).catch(
                      (error: unknown) =>
                        showToast(
                          error instanceof Error
                            ? error.message
                            : String(error),
                        ),
                    )
                  }
                >
                  Undo
                </button>
              )}
              {/* Accepted agent work loses its rule and says so; your own edits say nothing. */}
              {edit.by === "human" ? null : edit.accepted ? (
                <small>Accepted</small>
              ) : !pendingEdit(edit) ? (
                <small>
                  {edit.resolution === "owner"
                    ? "Edited by you"
                    : "Source changed"}
                </small>
              ) : (
                <button
                  className="inspector-accept"
                  disabled={accepting !== null}
                  onClick={() => void accept(edit)}
                >
                  Accept
                </button>
              )}
            </li>
          );
        })}
      </ol>
      {(expanded || shown.length < rows.length) && (
        <button
          className="inspector-show-all"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : `Show all (${rows.length})`}
        </button>
      )}
    </section>
  );
}
