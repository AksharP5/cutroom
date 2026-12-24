import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import type { Clip, Fps, Timeline } from "../../../shared/timeline/schema";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { durationLabel } from "../../home";
import { TimecodeText } from "../../components/TimecodeText";
import { clickSelection } from "../../timeline/selection";
import { showToast } from "../../workspace";
import { showSource } from "../source";
import { loadTimeline, stepHistory, useTimeline } from "../timeline";
import { transport } from "../transport";
import { acceptChangeRow } from "../reviewChanges";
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
  heading,
  shortTime = false,
  limit,
  times = true,
  hold,
}: {
  projectId: string;
  timeline: Timeline;
  edits: InspectorChange[];
  clipIds?: readonly string[];
  /** Overrides the section title (for example, "Yours" in the project overview). */
  heading?: string;
  /** Formats row positions as short m:ss instead of full timecode. */
  shortTime?: boolean;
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
  const [open, setOpen] = useState(true);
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
  // While agent work waits, the section is what needs you: it says so, counts that work and lists
  // it first. Settled rows follow under their own head.
  const waiting = rows.filter(pendingEdit).length;
  const pending = shown.filter(pendingEdit);
  const settled = shown.filter((edit) => !pendingEdit(edit));
  const clips = new Map<string | undefined, Timeline["clips"][number]>(
    timeline.clips.map((clip) => [clip.id, clip]),
  );
  const accept = async (edit: InspectorChange) => {
    setAccepting(edit.id);
    const { signal } = closing.current;
    try {
      await acceptChangeRow(
        projectId,
        edit,
        useTimeline.getState().composition,
        clipIds,
      );
      await loadTimeline(projectId, signal);
    } catch (error) {
      if (!signal.aborted)
        showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setAccepting(null);
    }
  };
  const row = (edit: InspectorChange) => {
    // A removed clip keeps its history, but there is nothing left to show.
    const clip = clips.get(edit.revealClipId);
    return (
      <ChangeRow
        key={edit.id}
        projectId={projectId}
        edit={edit}
        clip={clip}
        fps={times ? timeline.fps : undefined}
        shortTime={shortTime}
        accepting={accepting !== null}
        onAccept={() => void accept(edit)}
        onReveal={
          clip &&
          (() => revealClip(timeline, clip.id, edit.frame ?? clip.start))
        }
      />
    );
  };
  return (
    <details
      className="inspector-section inspector-history"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <CaretRight size={10} aria-hidden />
        {/* Still a heading inside the disclosure, so the section stays one step away by heading. */}
        <h3 className="inspector-history-heading">
          {heading ?? (waiting ? "To review" : "Changes")}{" "}
          <span className="inspector-count">{waiting || rows.length}</span>
        </h3>
      </summary>
      <ol className="inspector-changes">
        {(waiting ? pending : shown).map(row)}
      </ol>
      {waiting > 0 && settled.length > 0 && (
        <>
          <h4 className="inspector-subhead">Changes</h4>
          <ol className="inspector-changes">{settled.map(row)}</ol>
        </>
      )}
      {(expanded || shown.length < rows.length) && (
        <button
          className="inspector-show-all"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : `Show all (${rows.length})`}
        </button>
      )}
    </details>
  );
}

/** Seeks to a change and selects its clip, as a click on that clip would. */
export function revealClip(timeline: Timeline, clipId: string, frame: number) {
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
}

/**
 * One change: verb first, or an agent's pass in its own words with its name and what it touched.
 * Agent work keeps its Undo, and its Accept while it waits. The inspector and Review share it.
 */
export function ChangeRow({
  projectId,
  edit,
  clip,
  fps,
  shortTime = false,
  accepting,
  settled,
  onAccept,
  onUndo,
  onReveal,
}: {
  projectId: string;
  edit: InspectorChange;
  /** The clip whose time the row shows. */
  clip?: Clip;
  /** Shows a human edit's time at this rate; left out where every row is the same clip. */
  fps?: Fps;
  /** Formats row positions as short m:ss instead of full timecode. */
  shortTime?: boolean;
  accepting: boolean;
  /**
   * A row that left review while held in place: what became of it, shown where its actions were,
   * so a second click there acts on nothing.
   */
  settled?: string;
  onAccept(): void;
  onUndo?(): void;
  /** Shows the change on the timeline; without it the row is text. */
  onReveal?(): void;
}) {
  // A settled row keeps the height it had with its actions, so the rows below stay put.
  const item = useRef<HTMLLIElement>(null);
  const pendingHeight = useRef(0);
  const waiting = pendingEdit(edit);
  // Undo is busy while it is sent and, once it lands, until a refreshed list brings a new row:
  // the same change is gone, and a redone one arrives as a new row that can be undone again.
  const [undoing, setUndoing] = useState<InspectorChange | "sending" | null>(
    null,
  );
  const undoBusy = undoing === "sending" || undoing === edit;
  useLayoutEffect(() => {
    const li = item.current!;
    if (settled !== undefined)
      li.style.minHeight = `${pendingHeight.current}px`;
    else if (waiting) {
      li.style.minHeight = "";
      pendingHeight.current = li.offsetHeight;
    }
  });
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
  const name = edit.agentName ?? "Agent";
  // The first line is what changed, so the clip and time survive a narrow panel. The second
  // carries the rest of the batch and, for agent work, whose it was, so an accepted row still
  // says so. An agent that described its pass is titled by those words instead.
  const detail =
    edit.by === "human" ? (
      edit.more
    ) : said ? (
      <>
        {name}
        {": "}
        {summary}
        {edit.more && ` ${edit.more}`}
      </>
    ) : (
      [edit.more, name].filter(Boolean).join(" · ")
    );
  const text = (
    <>
      <span className="inspector-change-text">
        {said ? <strong>{said}</strong> : summary}
      </span>
      {edit.by === "human" && clip && fps && (
        <time>
          {shortTime ? (
            durationLabel(((edit.frame ?? clip.start) * fps.den) / fps.num)
          ) : (
            <TimecodeText
              timecode={formatTimecode(edit.frame ?? clip.start, fps)}
            />
          )}
        </time>
      )}
      {detail && <span className="inspector-change-detail">{detail}</span>}
    </>
  );
  return (
    <li
      ref={item}
      data-by={edit.by}
      data-pending={(settled === undefined && waiting) || undefined}
    >
      {onReveal ? (
        <button
          type="button"
          className="inspector-change"
          title={title}
          onClick={onReveal}
        >
          {text}
        </button>
      ) : (
        <span className="inspector-change" title={title}>
          {text}
        </span>
      )}
      {settled === undefined && edit.by === "agent" && edit.historyId && (
        <button
          className="inspector-undo"
          aria-label={`Undo ${edit.label}`}
          aria-disabled={undoBusy}
          onClick={() => {
            if (undoBusy) return;
            setUndoing("sending");
            onUndo?.();
            stepHistory(projectId, "undo", edit.historyId)
              .then((landed) => setUndoing(landed ? edit : null))
              .catch((error: unknown) => {
                setUndoing(null);
                showToast(
                  error instanceof Error ? error.message : String(error),
                );
              });
          }}
        >
          Undo
        </button>
      )}
      {/* Accepted agent work loses its rule and says so; your own edits say nothing. */}
      {settled !== undefined ? (
        settled && <small>{settled}</small>
      ) : edit.by === "human" ? null : edit.accepted ? (
        <small>Accepted</small>
      ) : !waiting ? (
        <small>
          {edit.resolution === "owner" ? "Edited by you" : "Source changed"}
        </small>
      ) : (
        // Busy rather than disabled, so a keyboard Accept keeps its focus while it saves.
        <button
          className="inspector-accept"
          aria-disabled={accepting}
          onClick={() => {
            if (!accepting) onAccept();
          }}
          onKeyDown={(event) => {
            if (event.repeat && event.key === "Enter") event.preventDefault();
          }}
        >
          Accept
        </button>
      )}
    </li>
  );
}
