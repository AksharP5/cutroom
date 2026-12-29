import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowCounterClockwise,
  ArrowUp,
  ArrowDown,
  ArrowUpRight,
  CaretRight,
  ImageSquare,
  Queue,
  Trash,
  X,
} from "@phosphor-icons/react";
import { z } from "zod";
import { createStore, useStore } from "zustand";
import type { StoreApi } from "zustand";
import type {
  HumanReviewActionSchema,
  ReviewItem,
  ReviewStatus,
} from "../../shared/review";
import { unfinishedStatuses } from "../../shared/review";
import { FpsSchema } from "../../shared/timeline/schema";
import type { Timeline } from "../../shared/timeline/schema";
import { clipName } from "../../shared/timeline/labels";
import { formatTimecode } from "../../shared/timeline/timecode";
import { api, frameTimecode, subscribeProjectEvents } from "../api";
import {
  noteNumbers,
  readCurrentReviewFrame,
  toReviewStatuses,
} from "../review";
import { sameValue } from "../edit/anchors";
import { loadTimeline, useTimeline } from "../edit/timeline";
import {
  clearChangeMark,
  useProjectReviewChanges,
} from "../edit/reviewChanges";
import { useWorkspace } from "../workspace";
import { showSource } from "../edit/source";
import { transport } from "../edit/transport";
import { passStops } from "../../shared/timeline/reviewChanges";
import type { ReviewPass } from "../../shared/timeline/reviewChanges";
import { ChangeRow, revealClip } from "../edit/inspector/ChangeList";
import {
  blurPointerButton,
  focusByKeyboard,
  reachedByKeyboard,
} from "../keymap";
import { Modal } from "./Modal";
import { TimecodeText } from "./TimecodeText";

type HumanAction = z.input<typeof HumanReviewActionSchema>;
const groups = [
  ["To review", toReviewStatuses],
  ["Queued", ["queued"]],
  ["Working", ["working"]],
  ["New", ["open"]],
  ["Accepted", ["accepted"]],
  ["Withdrawn", ["withdrawn"]],
] as const satisfies ReadonlyArray<
  readonly [string, ReadonlyArray<ReviewStatus>]
>;
const FileChangeSchema = z.object({ path: z.string() });
const timelineFpsSchema = z.object({
  timeline: z.object({ fps: FpsSchema }),
});

/** `index.html#title-card` reads as "Title card". */
function elementName(id: string) {
  const name = id.split("#").at(-1)?.replace(/[-_]+/g, " ").trim() ?? "";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function instructionText(instruction: ReviewItem["instructions"][number]) {
  return `${
    instruction.source === "chat"
      ? "You answered in chat: "
      : instruction.by === "external"
        ? "An outside agent added for you: "
        : "You added: "
  }${instruction.text}`;
}

/** The agent's answer, question, or withdrawal, when the note has one. */
function agentWord({ review }: ReviewItem) {
  if (review.status === "blocked") return `Agent asks: ${review.question}`;
  if (review.status === "done") return review.note;
  if (review.status !== "withdrawn") return null;
  return `${
    {
      human: "You withdrew it: ",
      agent: "Agent withdrew it: ",
      external: "An outside agent withdrew it: ",
    }[review.by]
  }${review.reason}`;
}

/** A row's last line: the agent's latest word, or else your latest instruction. */
function outcome(item: ReviewItem) {
  const instruction = item.instructions.at(-1);
  return agentWord(item) ?? (instruction ? instructionText(instruction) : null);
}

function ReviewOutcome({ text }: { text: string }) {
  const id = useId();
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const element = paragraph.current;
    if (!element || expanded) return;
    const observer = new ResizeObserver(() =>
      setClipped(element.scrollHeight > element.clientHeight),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <div className="review-row-outcome">
      <p id={id} ref={paragraph} data-expanded={expanded || undefined}>
        {text}
      </p>
      {(clipped || expanded) && (
        <button
          className="text-button review-outcome-toggle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
          // Space presses this toggle rather than reaching the editor's play shortcut.
          onKeyDown={(event) => {
            if (event.key === " ") event.stopPropagation();
          }}
        >
          {expanded ? "Less" : "More"}
        </button>
      )}
    </div>
  );
}

function NoteThumbnail({ src, timecode }: { src?: string; timecode: string }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <>
      {!loaded && <ImageSquare size={14} aria-label="Frame unavailable" />}
      {src && (
        <img
          loading="lazy"
          src={src}
          alt={`Annotated frame at ${timecode}`}
          data-loaded={loaded || undefined}
          onLoad={() => setLoaded(true)}
          onError={() => setLoaded(false)}
        />
      )}
    </>
  );
}

type CurrentFrame =
  | { status: "loading" }
  | { status: "ready"; src: string }
  | { status: "failed"; error: string };

function ReviewFrames({
  projectId,
  item,
  annotated,
}: {
  projectId: string;
  item: ReviewItem;
  annotated: string;
}) {
  const id = useId();
  const request = useRef<AbortController>(null);
  const [current, setCurrent] = useState<CurrentFrame | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  function showCurrentFrame() {
    request.current?.abort();
    if (current?.status === "ready" || current?.status === "loading") {
      setCurrent(null);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setCurrent({ status: "loading" });
    void readCurrentReviewFrame(projectId, item, signal)
      .then((image) => {
        signal.throwIfAborted();
        const src = URL.createObjectURL(image);
        signal.addEventListener("abort", () => URL.revokeObjectURL(src), {
          once: true,
        });
        setCurrent({ status: "ready", src });
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          setCurrent({
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
      });
  }

  return (
    <div className="review-frame-grid">
      <figure>
        <figcaption>
          Annotated frame
          <button
            className="secondary-button"
            aria-controls={id}
            aria-expanded={current !== null}
            onClick={showCurrentFrame}
          >
            {current
              ? {
                  loading: "Cancel capture",
                  ready: "Hide current frame",
                  failed: "Try again",
                }[current.status]
              : "View current frame"}
          </button>
        </figcaption>
        <img className="review-full-frame" src={annotated} alt={item.body} />
      </figure>
      <figure id={id} hidden={!current}>
        <figcaption>Current timeline</figcaption>
        {current?.status === "loading" && (
          <p role="status">Capturing current frame…</p>
        )}
        {current?.status === "failed" && (
          <p className="inline-error" role="alert">
            {current.error}
          </p>
        )}
        {current?.status === "ready" && (
          <img
            className="review-full-frame"
            src={current.src}
            alt="Current frame at the saved timestamp"
            onError={() => {
              request.current?.abort();
              setCurrent({
                status: "failed",
                error: "The current frame could not be displayed.",
              });
            }}
          />
        )}
      </figure>
    </div>
  );
}

/**
 * Each note's timecode uses its own composition's frame rate, so opening another
 * composition never changes it. Unknown rates show no timecode rather than a guess.
 * While Review shows, a rate is read again whenever its file changes or the server comes back.
 */
function useNoteFps(projectId: string, items: ReviewItem[], visible: boolean) {
  const [rates, setRates] = useState(new Map<string, number | Error>());
  const open = useTimeline((state) => state.view?.composition);
  const openFps = useTimeline(
    (state) =>
      state.view && state.view.timeline.fps.num / state.view.timeline.fps.den,
  );
  const others = [...new Set(items.map((item) => item.compositionPath))]
    .filter((path) => path !== open)
    .join("\n");
  useEffect(() => {
    if (!visible || !others) return;
    let cancelled = false;
    const read = (path: string) =>
      void api(
        `/projects/${projectId}/timeline?composition=${encodeURIComponent(path)}`,
        timelineFpsSchema,
      )
        .then(
          ({ timeline: { fps } }) => fps.num / fps.den,
          // An unreadable composition shows no timecode rather than a guessed rate.
          (error: unknown) =>
            error instanceof Error ? error : new Error(String(error)),
        )
        .then((rate) => {
          if (!cancelled)
            setRates((current) =>
              // A file that goes missing keeps the rate it had.
              rate instanceof Error && typeof current.get(path) === "number"
                ? current
                : new Map(current).set(path, rate),
            );
        });
    const paths = others.split("\n");
    paths.forEach(read);
    const stops = [
      subscribeProjectEvents(projectId, "ready", () => paths.forEach(read)),
      subscribeProjectEvents(projectId, "file-change", (event) => {
        const { path } = FileChangeSchema.parse(JSON.parse(event.data));
        if (paths.includes(path)) read(path);
      }),
    ];
    return () => {
      cancelled = true;
      stops.forEach((stop) => stop());
    };
  }, [projectId, visible, others]);
  return (item: ReviewItem) =>
    item.compositionPath === open && openFps
      ? openFps
      : rates.get(item.compositionPath);
}

function noteTimecode(item: ReviewItem, rate: number | Error | undefined) {
  return typeof rate === "number" ? frameTimecode(item.time, rate) : "";
}

// A cut at the very end marks the frame after the last one.
const reviewFrame = (frame: number, duration: number) =>
  Math.min(frame, Math.max(0, duration - 1));

/** Moves to the pass's next place after the playhead, and from its last back to its first. */
function showNextStop(timeline: Timeline, stops: ReturnType<typeof passStops>) {
  const { frame: playhead, duration } = transport.use.getState();
  const next =
    stops.find(({ frame }) => reviewFrame(frame, duration) > playhead) ??
    stops[0]!;
  const frame = reviewFrame(next.frame, duration);
  if (next.clipId) return revealClip(timeline, next.clipId, frame);
  showSource(false);
  transport.seek(frame);
  useTimeline.setState({ reveal: { from: frame, to: frame } });
}

type Answer = {
  review: Extract<ReviewItem["review"], { status: "blocked" | "done" }>;
  note: string;
  sending?: boolean;
};
type ActOnNote = (item: ReviewItem, action: HumanAction) => Promise<void>;

function ReviewActions({
  item,
  answers,
  onAct,
  run,
}: {
  item: ReviewItem;
  answers: StoreApi<Map<string, Answer>>;
  onAct: ActOnNote;
  run: (action: () => Promise<void>) => Promise<void>;
}) {
  const { id, review } = item;
  const answer = useStore(answers, (all) => all.get(id));
  const opener = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const reply = answer?.review.status === "blocked";
  const changed = answer && !sameValue(answer.review, review);
  const held = !!answer?.note.trim();
  useEffect(() => {
    if (!held) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.returnValue = "";
      void window.cutroomDesktop?.closeHeld(
        "Send or cancel your answer to the agent before closing Cutroom.",
      );
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [held]);

  function setAnswer(next?: Answer) {
    const all = new Map(answers.getState());
    if (next) all.set(id, next);
    else all.delete(id);
    answers.setState(all, true);
  }

  function open() {
    if (
      answer?.sending ||
      (review.status !== "blocked" && review.status !== "done")
    )
      return;
    if (!answer || changed) setAnswer({ review, note: answer?.note ?? "" });
    field.current?.focus();
  }

  function cancel() {
    if (answer?.sending) return;
    setAnswer();
    opener.current?.focus();
  }

  const canSubmit = held && !answer?.sending && !changed;
  return (
    <>
      {review.status === "done" && (
        <div className="review-row-decide">
          <button
            className="text-button"
            disabled={answer?.sending}
            onClick={() => void run(() => onAct(item, { type: "accept" }))}
          >
            Accept
          </button>
          <button ref={opener} className="text-button quiet" onClick={open}>
            Reject
          </button>
        </div>
      )}
      {review.status === "blocked" && (
        <div className="review-row-decide">
          <button ref={opener} className="text-button" onClick={open}>
            Answer
          </button>
        </div>
      )}
      {answer && (!changed || held) && (
        <form
          className="review-answer"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            setAnswer({ ...answer, sending: true });
            void run(async () => {
              try {
                await onAct(item, {
                  type: reply ? "reply" : "reject",
                  note: answer.note,
                });
                setAnswer();
              } catch (error) {
                setAnswer(answer);
                throw error;
              }
            });
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }}
        >
          {changed && !answer.sending && (
            <p role="status">
              {review.status === "blocked"
                ? "The question changed. Choose Answer to reuse your draft."
                : review.status === "done"
                  ? "The result changed. Choose Reject to reuse your draft."
                  : "This note changed. Your draft was not sent."}
            </p>
          )}
          <textarea
            ref={field}
            autoFocus={!changed}
            aria-label={
              reply ? "Answer the agent" : "What still needs to change?"
            }
            placeholder={reply ? "Your answer" : "What still needs to change?"}
            value={answer.note}
            readOnly={changed || answer.sending}
            onChange={(event) =>
              setAnswer({ ...answer, note: event.target.value })
            }
            rows={2}
          />
          <div>
            <button
              type="button"
              className="secondary-button"
              onClick={cancel}
              disabled={answer.sending}
            >
              {changed && !answer.sending ? "Discard draft" : "Cancel"}
            </button>
            {(review.status === "blocked" || review.status === "done") && (
              <button
                className="primary-button"
                disabled={!canSubmit}
                aria-busy={answer.sending}
              >
                {reply ? "Reply" : "Send back"}
              </button>
            )}
          </div>
        </form>
      )}
    </>
  );
}

export function ReviewPanel({
  projectId,
  visible,
  items,
  reviewError,
  onSeek,
  onAct,
  onDelete,
  onReorder,
  onClearMarks,
  onSend,
}: {
  projectId: string;
  visible: boolean;
  items: ReviewItem[];
  reviewError?: string;
  onSeek: (item: ReviewItem) => void;
  onAct: ActOnNote;
  onDelete: (item: ReviewItem) => Promise<void>;
  onReorder: (noteId: string, beforeId: string | null) => Promise<void>;
  onClearMarks: () => Promise<void>;
  onSend: () => void;
}) {
  const view = useTimeline((state) => state.view);
  const {
    value: reviewChanges,
    error: editsError,
    retry,
  } = useProjectReviewChanges(projectId, visible);
  const changes = reviewChanges?.changes ?? [];
  const expanded = useWorkspace((state) => state.agentEditsExpanded);
  const [clearing, setClearing] = useState(false);
  // Hold the list steady while it is in use so a second click cannot undo another edit.
  const panel = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const hold = visible && expanded && (pointerInside || focusInside);
  const composition = useTimeline((state) => state.composition);
  const [heldRows, setHeldRows] = useState<{
    composition: string;
    passes: ReviewPass[];
  } | null>(null);
  const setHeld = (passes: ReviewPass[]) =>
    setHeldRows({ composition, passes });
  const held = heldRows?.passes;
  const [outcomes, setOutcomes] = useState(new Map<string, string>());
  if (heldRows && (!hold || heldRows.composition !== composition)) {
    setHeldRows(null);
    setOutcomes(new Map());
  } else if (hold && !held && reviewChanges) setHeld(changes);
  const settle = (groupIds: string[], outcome: string) =>
    setOutcomes((current) => {
      const next = new Map(current);
      for (const id of groupIds) next.set(id, outcome);
      return next;
    });
  useEffect(() => {
    // Native listeners, like the inspector's: React never sees the events of a removed node.
    const element = panel.current!;
    const enter = () => setPointerInside(true);
    const leave = () => setPointerInside(false);
    // A click leaves focus on note controls, so only focus the keyboard brought holds the rows.
    const focusIn = (event: FocusEvent) =>
      setFocusInside(reachedByKeyboard(event.target as Element));
    // A click on the control that already has focus fires no focusin, so a press ends that hold.
    const press = () => setFocusInside(false);
    const focusOut = (event: FocusEvent) => {
      if (element.contains(event.relatedTarget as Node | null)) return;
      const target = event.target as HTMLElement;
      const row = target.closest("li");
      // Removal blurs before the node leaves, so wait for the commit to tell it from a move.
      queueMicrotask(() => {
        if (
          target.isConnected ||
          !reachedByKeyboard(target) ||
          document.activeElement !== document.body
        )
          return setFocusInside(false);
        // Keep keyboard focus in the list when a row loses its buttons.
        const rows = row?.parentElement ? [...row.parentElement.children] : [];
        const at = rows.findIndex((li) => li === row);
        const clear = [...rows.slice(at + 1), ...rows.slice(0, at).toReversed()]
          .map((li) => li.querySelector<HTMLElement>(".inspector-clear"))
          .find(Boolean);
        const next = clear ?? toggle.current;
        if (next?.isConnected) focusByKeyboard(next);
        else setFocusInside(false);
      });
    };
    element.addEventListener("pointerenter", enter);
    element.addEventListener("pointerleave", leave);
    element.addEventListener("focusin", focusIn);
    element.addEventListener("pointerdown", press);
    element.addEventListener("focusout", focusOut);
    return () => {
      element.removeEventListener("pointerenter", enter);
      element.removeEventListener("pointerleave", leave);
      element.removeEventListener("focusin", focusIn);
      element.removeEventListener("pointerdown", press);
      element.removeEventListener("focusout", focusOut);
    };
  }, []);
  const live = new Map(
    expanded ? changes.map((change) => [change.groupId, change]) : [],
  );
  const shown = held ?? changes;
  const hasEdits = changes.length > 0 || shown.length > 0;
  const arrived = held
    ? changes.filter(
        ({ groupId }) => !held.some((row) => row.groupId === groupId),
      )
    : [];
  const waitingNew = arrived.length > 0;
  // Leaving the project cancels a reload after clearing a mark.
  const closing = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    closing.current = controller;
    return () => controller.abort();
  }, [projectId]);
  const noteFps = useNoteFps(projectId, items, visible);
  const [error, setError] = useState("");
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const details = items.find((item) => item.id === detailsId);
  // Drafts follow a note between status groups. Typing only updates that note.
  const [answers] = useState(() =>
    createStore(() => new Map<string, Answer>()),
  );
  const fresh = items.filter((item) => item.review.status === "open");
  const queued = items.filter((item) =>
    unfinishedStatuses.some((status) => status === item.review.status),
  );
  const accepted = items.filter((item) => item.review.status === "accepted");
  const number = noteNumbers(items);
  const frameUrl = (path: string) =>
    `/api/cutroom/projects/${projectId}/attachments/${encodeURIComponent(path.split("/").at(-1) ?? "")}`;
  const timecode = (item: ReviewItem) => noteTimecode(item, noteFps(item));

  async function run(action: () => Promise<void>) {
    setError("");
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }
  function row(item: ReviewItem) {
    const status = item.review.status;
    const result = outcome(item);
    const clip =
      view?.composition === item.compositionPath
        ? view.timeline.clips.find(
            ({ id }) => id === item.elementId?.split("#").at(-1),
          )
        : undefined;
    const name = item.elementId
      ? (clip?.label ??
        (clip?.adjustment ? clipName(clip) : elementName(item.elementId)))
      : "Picture";
    const at = queued.findIndex((candidate) => candidate.id === item.id);
    return (
      <article
        className="review-row"
        id={`review-note-${item.id}`}
        data-status={status}
        key={item.id}
      >
        <span className="note-pin" data-status={status}>
          {number.get(item.id)}
        </span>
        <div className="review-row-text">
          <div className="review-row-meta">
            <button
              className="note-seek mono"
              title={(() => {
                const rate = noteFps(item);
                return rate instanceof Error
                  ? `Go to this moment. Its frame rate could not be read: ${rate.message}`
                  : "Go to this moment";
              })()}
              onClick={() => onSeek(item)}
            >
              <TimecodeText timecode={timecode(item)} />
            </button>
            <span className="note-element" title={name}>
              {name}
            </span>
            <div className="review-row-actions">
              {at >= 0 && (
                <>
                  <button
                    className="icon-button"
                    aria-label="Move note up"
                    data-tip="Move note up"
                    disabled={at === 0}
                    onClick={() =>
                      void run(() => onReorder(item.id, queued[at - 1]!.id))
                    }
                  >
                    <ArrowUp />
                  </button>
                  <button
                    className="icon-button"
                    aria-label="Move note down"
                    data-tip="Move note down"
                    disabled={at === queued.length - 1}
                    onClick={() =>
                      void run(() =>
                        onReorder(item.id, queued[at + 2]?.id ?? null),
                      )
                    }
                  >
                    <ArrowDown />
                  </button>
                </>
              )}
              {status === "withdrawn" && (
                <button
                  className="icon-button"
                  aria-label="Restore to queue"
                  data-tip="Restore to queue"
                  onClick={() =>
                    void run(() => onAct(item, { type: "restore" }))
                  }
                >
                  <ArrowCounterClockwise />
                </button>
              )}
              {status === "working" && (
                <button
                  className="icon-button"
                  aria-label="Return to queue"
                  data-tip="Return to queue"
                  onClick={() =>
                    void run(() => onAct(item, { type: "release" }))
                  }
                >
                  <Queue />
                </button>
              )}
              {status !== "withdrawn" && status !== "accepted" && (
                <button
                  className="icon-button"
                  aria-label="Withdraw"
                  data-tip="Withdraw"
                  onClick={() =>
                    void run(() =>
                      onAct(item, {
                        type: "withdraw",
                        reason: "Withdrawn in Review.",
                      }),
                    )
                  }
                >
                  <X />
                </button>
              )}
              {status === "open" && (
                <button
                  className="icon-button"
                  aria-label="Delete note"
                  data-tip="Delete"
                  onClick={() => void run(() => onDelete(item))}
                >
                  <Trash />
                </button>
              )}
            </div>
          </div>
          <p className="review-row-body" title={item.body}>
            {item.body}
          </p>
          {item.footageRemoved && (
            <span className="note-element">Footage removed</span>
          )}
        </div>
        <button
          className="note-thumb"
          aria-label={item.framePath ? "View annotated frame" : "View note"}
          title="Note details"
          onClick={() => setDetailsId(item.id)}
        >
          <NoteThumbnail
            key={item.framePath}
            src={item.framePath ? frameUrl(item.framePath) : undefined}
            timecode={timecode(item)}
          />
        </button>
        {result && <ReviewOutcome text={result} />}
        <ReviewActions item={item} answers={answers} onAct={onAct} run={run} />
      </article>
    );
  }

  return (
    <section className="review-panel" aria-label="Review notes" ref={panel}>
      {(error || reviewError) && (
        <p className="inline-error" role="alert">
          {error || reviewError}
        </p>
      )}
      {items.length === accepted.length &&
        reviewChanges &&
        !hasEdits &&
        !reviewError && (
          <div className="small-empty">
            <p>Nothing to review</p>
          </div>
        )}
      {groups.map(([title, statuses]) => {
        const members = items.filter((item) =>
          statuses.some((status) => status === item.review.status),
        );
        if (!members.length) return null;
        return (
          <section
            className="review-group"
            key={title}
            aria-label={`${title} notes`}
          >
            <header className="review-group-head">
              <h3>
                {title} <span className="mono">{members.length}</span>
              </h3>
            </header>
            {members.map(row)}
            {title === "New" && (
              <div className="review-send">
                <button className="secondary-button" onClick={onSend}>
                  Use {fresh.length} {fresh.length === 1 ? "note" : "notes"} in
                  chat
                  <ArrowUpRight size={15} />
                </button>
              </div>
            )}
          </section>
        );
      })}
      {editsError && !reviewError && (
        <div className="small-empty review-read-error">
          <p role="alert">Couldn't load agent edits. {editsError}</p>
          <button className="secondary-button" onClick={retry}>
            Try again
          </button>
        </div>
      )}
      {reviewChanges && hasEdits && (
        <section>
          <header
            className="review-group-head review-edit-head"
            onClick={blurPointerButton}
          >
            <button
              className="agent-edits-toggle"
              ref={toggle}
              aria-expanded={expanded}
              aria-description={
                changes.length === 1
                  ? "1 marked edit"
                  : `${changes.length} marked edits`
              }
              onClick={() =>
                useWorkspace.setState({ agentEditsExpanded: !expanded })
              }
            >
              <CaretRight size={11} aria-hidden />
              Agent edits
              <span aria-hidden="true" className="mono">
                {changes.length}
              </span>
            </button>
            {waitingNew && (
              <button
                className="text-button review-arrivals"
                aria-label={`Show ${arrived.length} new`}
                onClick={(event) => {
                  const keyboard = !event.detail;
                  setHeld(changes);
                  if (keyboard)
                    requestAnimationFrame(() =>
                      focusByKeyboard(
                        panel.current?.querySelector<HTMLElement>(
                          ".review-changes .inspector-clear",
                        ),
                      ),
                    );
                }}
              >
                <span>Show</span> {arrived.length} new
              </button>
            )}
            {expanded && changes.length > 0 && (
              <button
                className="text-button"
                aria-disabled={waitingNew}
                title={
                  waitingNew
                    ? "Show the new edits before clearing all marks"
                    : "Clear agent marks across all timelines in this project and keep the edits"
                }
                onClick={() => {
                  if (waitingNew) return;
                  void run(async () => {
                    await onClearMarks();
                    settle(
                      shown.map(({ groupId }) => groupId),
                      "Cleared",
                    );
                  });
                }}
              >
                Clear all marks
              </button>
            )}
          </header>
          {expanded && shown.length > 0 && (
            <ol
              className="inspector-changes review-changes"
              aria-label="Agent changes"
              onClick={blurPointerButton}
            >
              {shown.toReversed().map((row) => {
                const pass = live.get(row.groupId);
                const edit = pass ?? row;
                // What the pass removed has nothing to show, nor has a pass on another timeline.
                const stops =
                  view?.composition === edit.composition
                    ? passStops(edit, view.timeline.clips)
                    : [];
                const first = stops.at(0);
                return (
                  <ChangeRow
                    key={row.groupId}
                    projectId={projectId}
                    edit={edit}
                    firstStop={
                      view && first
                        ? {
                            timecode: formatTimecode(
                              reviewFrame(first.frame, view.timeline.duration),
                              view.timeline.fps,
                            ),
                            reveal: () => showNextStop(view.timeline, [first]),
                          }
                        : undefined
                    }
                    onReveal={
                      view && stops.length
                        ? () => showNextStop(view.timeline, stops)
                        : undefined
                    }
                    // An Undo can be refused, so show it only once the row is gone.
                    settled={
                      pass
                        ? outcomes.get(row.groupId) === "Cleared"
                          ? "Cleared"
                          : undefined
                        : (outcomes.get(row.groupId) ?? "Resolved")
                    }
                    clearing={clearing}
                    onUndo={() => settle([row.groupId], "Undone")}
                    onClear={() =>
                      void run(async () => {
                        setClearing(true);
                        try {
                          await clearChangeMark(
                            projectId,
                            edit,
                            useTimeline.getState().composition,
                          );
                          settle([row.groupId], "Cleared");
                        } finally {
                          setClearing(false);
                        }
                        await loadTimeline(projectId, closing.current.signal);
                      })
                    }
                  />
                );
              })}
            </ol>
          )}
        </section>
      )}
      {visible && details && (
        <Modal
          title={
            <>
              Review at{" "}
              <span className="mono">
                <TimecodeText timecode={timecode(details)} />
              </span>
            </>
          }
          onClose={() => setDetailsId(null)}
          wide={Boolean(details.framePath)}
        >
          {details.framePath &&
            (details.review.status === "done" ||
            details.review.status === "accepted" ? (
              <ReviewFrames
                key={JSON.stringify([
                  details.id,
                  details.compositionPath,
                  details.time,
                  details.framePath,
                ])}
                projectId={projectId}
                item={details}
                annotated={frameUrl(details.framePath)}
              />
            ) : (
              <img
                className="review-full-frame"
                src={frameUrl(details.framePath)}
                alt={details.body}
              />
            ))}
          <div className="review-full-note">
            {details.footageRemoved && (
              <p>Footage removed. This note is at the join.</p>
            )}
            <p>{details.body}</p>
            {details.instructions.length > 0 && (
              <ol className="review-history" aria-label="Your instructions">
                {details.instructions.map((instruction) => (
                  <li key={instruction.at}>{instructionText(instruction)}</li>
                ))}
              </ol>
            )}
            {agentWord(details) && (
              <p className="review-full-outcome">{agentWord(details)}</p>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}
