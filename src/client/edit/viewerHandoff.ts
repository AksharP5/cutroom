import type { Transport } from "./transport";

export interface Picture {
  gen: number;
  revision: number;
  width: number;
  height: number;
  shown: number;
  adjustment?: boolean;
  startedForPlay?: true;
}

interface Candidate {
  gen: number;
  deadline: number;
  attempt?: number;
}

const RETRY_BACKOFF = [1_000, 2_000];
export const PLAYBACK_START_LEAD_SECONDS = 0.065;
/** The most a replacement may be ahead of the old sound when it takes over. */
export const HANDOFF_AHEAD_SECONDS = 0.025;
/** Leaves both documents time to schedule the same instant. */
export const HANDOFF_FADE_LEAD_MS = 60;
/** How long a page that did not take over stays silent after it pauses. */
export const HANDOFF_REST_MS = 250;

export type Handoff = (
  | { kind: "showing"; confirmed: Picture | null }
  | {
      kind: "checking";
      confirmed: Picture;
      check: { revision: number; deadline: number };
    }
  | { kind: "loading"; confirmed: Picture | null; candidate: Candidate }
  | {
      kind: "waiting-for-range";
      confirmed: Picture;
      pending: { gen: number; lead: number };
    }
  | {
      kind: "promoting";
      confirmed: Picture | null;
      candidate: Candidate & Picture;
    }
  | {
      kind: "retrying";
      confirmed: Picture | null;
      retry: { gen: number; attempt: number; delay: number };
    }
  | {
      kind: "failed";
      confirmed: Picture | null;
      reason: unknown;
      retryOnStop?: number;
    }
) & {
  /**
   * A document leaving the screen stays mounted and hidden until the parent has painted
   * without it. A playing swap can still send Pause before the old frame leaves.
   */
  retiring?: number;
};

type Event =
  | { type: "check"; revision: number; deadline: number }
  | { type: "mixed"; revision: number }
  | { type: "check-failed"; revision: number; reason: unknown }
  | ({ type: "navigate" } & Candidate)
  | { type: "loaded"; gen: number; deadline: number }
  | { type: "unloaded"; gen: number; deadline: number }
  | { type: "prepared"; picture: Picture }
  | { type: "wait-for-range"; gen: number; lead: number }
  | { type: "painted"; gen: number }
  | {
      type: "failed";
      gen: number;
      reason: unknown;
      timedOut?: boolean;
      retryOnStop?: boolean;
    }
  | { type: "cancelled"; gen: number }
  | { type: "updated"; gen: number; revision: number }
  | { type: "reported" }
  | { type: "retired"; gen: number };

/**
 * Says whether a page asks for a browser process apart from pages that do not. Pages that answer
 * alike share one, where a page starting up holds up the one playing, so a new page takes the
 * opposite of the confirmed page it mounts beside. Its answer never changes, since a new address
 * would reload it.
 */
export function createPageSeparation() {
  const separate = new Map<number, boolean>();
  return (gen: number, confirmed: number | undefined) => {
    const known = separate.get(gen);
    if (known !== undefined) return known;
    const answer =
      confirmed !== undefined && confirmed !== gen && !separate.get(confirmed);
    separate.set(gen, answer);
    return answer;
  };
}

/** Replaces the retained picture only after paint. Stale work has no effect. */
export function transitionHandoff(state: Handoff, event: Event): Handoff {
  if (event.type === "retired") {
    if (state.retiring !== event.gen) return state;
    const next = { ...state };
    delete next.retiring;
    return next;
  }
  const next = advance(state, event);
  if (next === state) return state;
  const dropped =
    state.kind === "promoting" &&
    next.confirmed?.gen !== state.candidate.gen &&
    !(
      (next.kind === "loading" || next.kind === "promoting") &&
      next.candidate.gen === state.candidate.gen
    );
  const retiring = dropped
    ? state.candidate.gen
    : (next.retiring ?? state.retiring);
  return retiring === undefined || next.retiring === retiring
    ? next
    : { ...next, retiring };
}

function advance(
  state: Handoff,
  event: Exclude<Event, { type: "retired" }>,
): Handoff {
  if (event.type === "updated")
    return (state.kind === "showing" ||
      (state.kind === "checking" && state.check.revision === event.revision)) &&
      state.confirmed?.gen === event.gen &&
      // A recheck can finish before the watcher assigns the edit a new revision.
      (event.revision > state.confirmed.revision ||
        (state.kind === "checking" &&
          event.revision === state.confirmed.revision))
      ? {
          kind: "showing",
          confirmed: { ...state.confirmed, revision: event.revision },
        }
      : state;
  if (event.type === "check")
    return state.kind !== "loading" &&
      state.kind !== "promoting" &&
      state.confirmed
      ? {
          kind: "checking",
          confirmed: state.confirmed,
          check: { revision: event.revision, deadline: event.deadline },
        }
      : state;
  if (event.type === "mixed" || event.type === "check-failed") {
    if (state.kind !== "checking" || state.check.revision !== event.revision)
      return state;
    return event.type === "mixed"
      ? { kind: "showing", confirmed: state.confirmed }
      : { kind: "failed", confirmed: state.confirmed, reason: event.reason };
  }
  if (event.type === "navigate") {
    const { type, ...candidate } = event;
    return {
      kind: "loading",
      confirmed: state.confirmed,
      candidate,
    };
  }
  // The confirmed document reloading itself (not a new edit) starts its lifecycle again, so
  // the reloaded document is prepared, painted and reattached to the transport like any other.
  if (event.type === "loaded" || event.type === "unloaded") {
    if (state.kind === "promoting" && state.candidate.gen === event.gen)
      return {
        kind: "loading",
        confirmed: state.confirmed,
        candidate: {
          gen: event.gen,
          deadline: state.candidate.deadline,
          ...(state.candidate.attempt === undefined
            ? {}
            : { attempt: state.candidate.attempt }),
        },
      };
    return (state.kind === "showing" || state.kind === "checking") &&
      state.confirmed?.gen === event.gen
      ? {
          kind: "loading",
          confirmed: state.confirmed,
          candidate: {
            gen: event.gen,
            deadline:
              state.kind === "checking" ? state.check.deadline : event.deadline,
          },
        }
      : state;
  }
  if (event.type === "reported")
    return state.kind === "failed"
      ? { kind: "showing", confirmed: state.confirmed }
      : state;
  if (event.type === "cancelled" && state.kind === "retrying")
    return state.retry.gen === event.gen
      ? { kind: "showing", confirmed: state.confirmed }
      : state;
  if (state.kind !== "loading" && state.kind !== "promoting") return state;
  const gen = event.type === "prepared" ? event.picture.gen : event.gen;
  if (gen !== state.candidate.gen) return state;
  switch (event.type) {
    case "wait-for-range":
      return state.kind === "loading" && state.confirmed
        ? {
            kind: "waiting-for-range",
            confirmed: state.confirmed,
            pending: { gen, lead: event.lead },
          }
        : state;
    case "prepared":
      if (state.kind !== "loading") return state;
      if (event.picture.startedForPlay)
        return {
          kind: "showing",
          confirmed: event.picture,
          retiring: state.confirmed?.gen,
        };
      return {
        ...state,
        kind: "promoting",
        candidate: { ...state.candidate, ...event.picture },
      };
    case "painted":
      return state.kind === "promoting"
        ? { kind: "showing", confirmed: state.candidate }
        : state;
    case "failed": {
      const attempt = state.candidate.attempt ?? 0;
      const delay = RETRY_BACKOFF[attempt];
      if (event.timedOut && delay !== undefined)
        return {
          kind: "retrying",
          confirmed: state.confirmed,
          retry: { gen, attempt: attempt + 1, delay },
        };
      return {
        kind: "failed",
        confirmed: state.confirmed,
        reason: event.reason,
        ...(event.retryOnStop && state.confirmed && state.confirmed.gen !== gen
          ? { retryOnStop: gen }
          : {}),
      };
    }
    case "cancelled":
      return { kind: "showing", confirmed: state.confirmed };
  }
}

/** A wait for the playhead's frame while the picture still shows an earlier one. */
export const LOADING_FRAME = "Loading frame";

/** Keep brief waits out of sight, and clear a visible wait on the ready notification. */
export function createViewerWait(show: (message: string | null) => void) {
  let message: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (next: string | null) => {
    if (message === next) return;
    const wasWaiting = message !== null;
    message = next;
    if (next === null) {
      clearTimeout(timer);
      timer = undefined;
      show(null);
    } else if (!wasWaiting) {
      timer = setTimeout(() => {
        timer = undefined;
        show(message);
      }, 300);
    } else if (timer === undefined) {
      show(next);
    }
  };
}

/** A loading frame dims the player's clock and leaves the picture clear; a notice shows on it. */
export function paintViewerWait(
  label: HTMLElement | null,
  player: Transport,
  message: string | null,
) {
  const loadingFrame = message === LOADING_FRAME;
  if (player.use.getState().loadingFrame !== loadingFrame)
    player.use.setState({ loadingFrame });
  if (!label) return;
  const notice = loadingFrame ? null : message;
  if (notice !== null) label.textContent = notice;
  label.hidden = notice === null;
}
