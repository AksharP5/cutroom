import { sameRate } from "../../shared/projectFormat";
import { frames, nearestFrame } from "../../shared/timeline/piece";
import { create } from "zustand";
import { frameTime } from "../../shared/timeline/apply";
import type { Fps, Timeline } from "../../shared/timeline/schema";
import type { PlaybackClock } from "../../shared/preview";

export type Direction = "forward" | "reverse";
/** Half speed is K held with J or L; the rest are J and L pressed again. */
export type Speed = 0.5 | 1 | 2 | 4 | 8;
export type TransportState =
  | { kind: "stopped" }
  | { kind: "playing" }
  | { kind: "shuttle"; dir: Direction; speed: Speed }
  | { kind: "scrubbing" };
export type TransportEvent =
  /** L or 4 forward, J or 3 reverse; `fast` is Shift. */
  | { type: "shuttle"; dir: Direction; fast: boolean }
  /** K held with J or L held: half speed that way. */
  | { type: "slow"; dir: Direction }
  | { type: "toggle" }
  | { type: "stop" }
  | { type: "scrub" }
  | { type: "release" };

const stopped: TransportState = { kind: "stopped" };
const START_WAIT_MS = 1000;
type StartWait = (
  quick: boolean,
  next: TransportState,
) => Promise<void> | { required: Promise<boolean> } | null;
type Pass = { first: number; end: number; back: number };
type Hold = false | "saving" | "saved";
const doubled: Record<Speed, Speed> = { 0.5: 1, 1: 2, 2: 4, 4: 8, 8: 8 };

/**
 * Shuttle speed: each press in the playing direction doubles the speed up to 8x, the other
 * direction drops to 1x, and Shift starts at 4x. Plain 1x forward is `playing`, never a shuttle.
 */
export function transition(
  state: TransportState,
  event: TransportEvent,
): TransportState {
  switch (event.type) {
    case "stop":
      return stopped;
    case "toggle":
      return state.kind === "stopped" ? { kind: "playing" } : stopped;
    case "scrub":
      return { kind: "scrubbing" };
    case "slow":
      return { kind: "shuttle", dir: event.dir, speed: 0.5 };
    case "release":
      return state.kind === "scrubbing" ? stopped : state;
    case "shuttle": {
      const moving =
        state.kind === "playing"
          ? { dir: "forward", speed: 1 as Speed }
          : state.kind === "shuttle"
            ? state
            : null;
      const next =
        moving?.dir === event.dir ? doubled[moving.speed] : (1 as Speed);
      const speed = event.fast && next < 4 ? 4 : next;
      return event.dir === "forward" && speed === 1
        ? { kind: "playing" }
        : { kind: "shuttle", dir: event.dir, speed };
    }
  }
}

/** Timeline frames per real frame: negative in reverse, zero when still. */
export function velocity(state: TransportState): number {
  if (state.kind === "playing") return 1;
  if (state.kind !== "shuttle") return 0;
  return state.dir === "forward" ? state.speed : -state.speed;
}

/** The HyperFrames runtime inside the live preview frame. */
export interface RuntimePlayer {
  play(): void;
  pause(): void;
  /**
   * Shows the frame at `seconds`. While the playhead is `moving` (a scrub or shuttle), a player
   * may show a quicker stand-in picture first, as long as the exact frame replaces it at rest.
   */
  seek(seconds: number, moving?: boolean): void;
  /** While paused, draw the latest exact frame even if steps arrive faster than it decodes. */
  step?(seconds: number): void;
  /**
   * Stops playback on the frame at `seconds`, or on the later one it shows by the time it stops,
   * up to `last`. `later` hears how many frames later.
   */
  settle?(
    seconds: number,
    stop: { last: number; step: number },
    later: (frames: number) => void,
  ): void;
  /** Seconds on the runtime's own clock, which leads at 1x so audio stays in sync. */
  time(at?: DOMHighResTimeStamp): number;
  /** Continuous playback time paired with the instant it was observed in the preview. */
  clock(): PlaybackClock | null;
  status?(): { buffering: boolean; seeking: boolean; runtimeTime: number };
  /** The exact paused frame is ready to play without seeking again. */
  canResume?(seconds: number): boolean;
  /** Runs playback on from `clock` at 1x, waiting for no media, until called with null. */
  followClock?(clock: PlaybackClock | null): void;
  /** False once the runtime stops by itself at the end of the composition. */
  playing(): boolean;
  setMuted(muted: boolean): void;
  setVolume?(volume: number): void;
}

/** Maps a press or captured drag to a frame within the cut. */
export function frameAtScrubPointer(
  x: number,
  { left, width }: Pick<DOMRectReadOnly, "left" | "width">,
  duration: number,
): number {
  if (!(width > 0) || !(duration > 0) || !Number.isFinite(x - left)) return 0;
  return Math.max(
    0,
    Math.min(duration - 1, Math.floor(((x - left) / width) * duration)),
  );
}

/** What a transport plays: a timeline, or one source file. */
export type Playable = Pick<Timeline, "fps" | "duration" | "range">;

/**
 * A playhead over one thing that plays. React reads `state`, `loop`, and `muted` through `use`;
 * anything that follows the frame (playhead, timecode) subscribes with `use.subscribe` and writes
 * to the DOM directly.
 */
export function createTransport({ holdForwardOnClockCorrection = false } = {}) {
  const use = create(() => ({
    state: stopped as TransportState,
    momentary: false,
    frame: 0,
    fps: { num: 30, den: 1 } as Fps,
    /** Frames in what plays; the last frame is `duration - 1`. */
    duration: 0,
    /** In and out marks; out is exclusive. */
    range: { in: null, out: null } as Timeline["range"],
    loop: false,
    /** A span that playback loops over in place of the marks, such as a clip being auditioned. */
    span: null as { first: number; end: number } | null,
    muted: false,
    /** Monitor output level, 0 to 1. Independent of clip or track gain. */
    volume: 1,
    /**
     * The playhead last moved with an edit, and the documents from before the edit still show
     * the frame they showed. Until the edit is `saved`, anything read from disk can predate it
     * too. Any playback or seek paints the playhead's frame again.
     */
    held: false as Hold,
    /** The viewer still shows an earlier picture while the playhead's frame loads. */
    loadingFrame: false,
    /** Play was pressed and waits, for the timeline or for an edit; Play again takes it back. */
    starting: false,
    /** The preview failed before it showed anything, so nothing plays until one loads. */
    blocked: false,
    /** An explicit seek can bring the current frame back into view after a pan. */
    seeks: 0,
    /** Counts frame steps, so a step's sound can follow it. */
    steps: 0,
    /** A preview can finish a few frames past Pause. This is still playback, not a seek. */
    corrections: 0,
  }));

  const get = use.getState;
  const set = use.setState;
  let player: RuntimePlayer | null = null;
  let followed: PlaybackClock | null = null;
  let tick = 0;
  let following: { cut: boolean } | undefined;
  let commandId = 0;
  let origin = { frame: 0, at: 0 };
  let lastVolume = 1;
  /** One pass of Play Around: plays `first` to `end`, then the playhead goes back to `back`. */
  let around: Pass | null = null;
  /** What Play from rest waits for, such as an edit the picture is still taking. */
  let ready: StartWait | null = null;
  /** The start waiting on `ready`, until it runs or any other transport change replaces it. */
  let waiting: { next: TransportState; pass?: Pass } | null = null;
  /** Set while the timeline is still being read. Placing the playhead then keeps a waiting start. */
  let opening: object | null = null;
  let observer: ((now: number, stall?: string) => void) | null = null;
  let lastTick = 0;
  let waitingSince = 0;
  let retried = false;

  const endWait = () => {
    waiting = null;
    if (get().starting) set({ starting: false });
  };
  const cancelStart = () => {
    if (!opening) endWait();
  };
  const clamp = (frame: number) =>
    Number.isFinite(frame)
      ? Math.max(0, Math.min(get().duration - 1, frame))
      : 0;
  const show = (frame: number) => {
    const { state, fps } = get();
    player?.seek(
      frameTime(frame, fps),
      state.kind === "scrubbing" || state.kind === "shuttle",
    );
  };
  /** The frame on screen at a runtime time. */
  const frameAt = (seconds: number) => {
    const { fps } = get();
    return Math.floor((seconds * fps.num) / fps.den + 1e-6);
  };

  /** Playback wraps inside the range while loop is on, and otherwise runs the whole length. */
  function bounds() {
    const { loop, range, duration, span } = get();
    if (around) return around;
    if (span) return { first: span.first, end: Math.min(span.end, duration) };
    if (loop) {
      const first = range.in ?? 0;
      const end = Math.min(range.out ?? duration, duration);
      // A ripple can leave both marks past the end. Keep them for Undo.
      if (first < end) return { first, end };
    }
    return { first: 0, end: duration };
  }

  function park(frame: number, held: Hold = false, seeks = get().seeks) {
    cancelStart();
    around = null;
    cancelAnimationFrame(tick);
    player?.pause();
    set({ state: stopped, frame, held, momentary: false, seeks });
    if (!held) show(frame);
  }

  function restart(frame: number, resume = false) {
    waitingSince = 0;
    retried = false;
    origin = { frame, at: performance.now() };
    set({ frame });
    if (!resume) show(frame);
    if (get().state.kind === "playing") player?.play();
  }

  function advance(now: number) {
    const { state, fps, frame: previousFrame } = get();
    const speed = velocity(state);
    if (!speed) return;
    const { first, end } = bounds();
    const runtime = state.kind === "playing" ? player : null;
    let frame = runtime
      ? frameAt(runtime.time(now))
      : origin.frame +
        Math.trunc(
          ((Math.max(0, now - origin.at) / 1000) * speed * fps.num) / fps.den,
        );
    if (runtime) {
      // At 23.976 and 29.97 the runtime's end time floors to the last frame, one short of the
      // engine's exclusive end, so the runtime stopping by itself there is the end.
      if (!runtime.playing() && frame >= end - 1) frame = end;
      // While the runtime catches up to its projected time, keep the last frame on screen.
      if (holdForwardOnClockCorrection) frame = Math.max(previousFrame, frame);
    }
    const loops = get().loop || get().span !== null;
    // Loop repeats Play Around; otherwise one pass returns the playhead.
    if (frame >= end && around && !get().loop) return park(clamp(around.back));
    if (frame >= end || frame < first) {
      if (!loops) return park(frame >= end ? end - 1 : first);
      restart(speed > 0 ? first : end - 1);
    } else if (frame !== previousFrame) {
      set({ frame });
      if (state.kind !== "playing") show(frame);
    }
    // A suspended window has no display ticks. Only recover a clock that stood still
    // through continuous visible playback, once until the playhead moves again.
    const visible = typeof document === "undefined" || !document.hidden;
    if (
      !runtime ||
      frame !== previousFrame ||
      !visible ||
      now - lastTick > 1000 ||
      // Seeking again would restart the read that the preview is waiting for.
      runtime.status?.().buffering
    ) {
      waitingSince = 0;
      retried = false;
    } else if (!waitingSince) waitingSince = now;
    lastTick = now;
    const retry =
      runtime &&
      waitingSince &&
      !retried &&
      !followed &&
      now - waitingSince >= Math.max(2000, (2000 * fps.den) / fps.num);
    observer?.(now, retry ? "Restarted stalled preview clock" : undefined);
    if (retry) {
      restart(previousFrame);
      retried = true;
    }
    tick = requestAnimationFrame(advance);
  }

  function run(
    next: TransportState,
    settleWithin?: { first: number; end: number },
  ) {
    const { state: previous, duration, frame: shown, blocked } = get();
    if (!duration || (blocked && velocity(next))) return endWait();
    waiting = null;
    // Read the runtime before pausing: its last clock message can trail the picture.
    let frame = shown;
    if (previous.kind === "playing" && player) {
      frame = Math.max(shown, frameAt(player.time(performance.now())));
      // The clock can cross the exclusive Out mark before the next playback tick wraps it.
      frame =
        settleWithin && settleWithin.first < settleWithin.end
          ? Math.max(settleWithin.first, Math.min(settleWithin.end - 1, frame))
          : clamp(frame);
    }
    cancelAnimationFrame(tick);
    const speed = velocity(next);
    const settles = !speed && previous.kind === "playing" && player?.settle;
    const resume =
      previous.kind === "stopped" &&
      next.kind === "playing" &&
      !get().held &&
      !get().loadingFrame &&
      player?.canResume?.(frameTime(frame, get().fps));
    if (!settles && !resume) player?.pause();
    // Record subscribes while Play waits. Report the start and the end of the wait together.
    set({ state: next, frame, held: false, momentary: false, starting: false });
    if (!speed) {
      if (!settles) return show(frame);
      const last =
        settleWithin && settleWithin.first < settleWithin.end
          ? Math.max(frame, settleWithin.end - 1)
          : duration - 1;
      const { fps } = get();
      settles(
        frameTime(frame, fps),
        { last: frameTime(last, fps), step: frameTime(1, fps) },
        (frames) => {
          if (get().state === next && get().frame === frame)
            set({ frame: frame + frames, corrections: get().corrections + 1 });
        },
      );
      return;
    }
    const { first, end } = bounds();
    // Playing forward from the last frame starts over; outside a looped range, play enters it.
    const start =
      frame >= first && frame < end
        ? speed > 0 && frame === end - 1
          ? first
          : frame
        : speed > 0
          ? first
          : end - 1;
    restart(start, resume && start === frame);
    if (player) tick = requestAnimationFrame(advance);
  }

  /** Space can wait briefly for a refresh. Every start needs a playable edit. */
  function start(next: TransportState, quick: boolean, pass?: Pass) {
    const play = () => {
      if (pass) {
        park(clamp(pass.first));
        around = pass;
      }
      run(next);
    };
    const wait = ready?.(quick, next);
    if (!wait || (quick && !("required" in wait))) return play();
    if (pass && get().state.kind !== "stopped") park(get().frame);
    const pending = (waiting = { next, pass });
    set({ starting: true });
    const result =
      "required" in wait
        ? wait.required
        : Promise.race([
            wait.catch(() => {}),
            new Promise<void>((resolve) => setTimeout(resolve, START_WAIT_MS)),
          ]);
    void result.then((allowed) => {
      if (waiting !== pending) return;
      if (allowed === false) return endWait();
      play();
    });
  }

  const transport = {
    use,
    /** A held shuttle key can be released before the preview is ready. */
    get requestedState() {
      return waiting?.next ?? get().state;
    },
    /** A pending jump must yield even to a seek while paused or Play waiting for an edit. */
    get commandId() {
      return commandId;
    },
    clock: () => player?.clock() ?? null,
    playbackStatus() {
      const clock = player?.clock();
      return {
        ...player?.status?.(),
        runtimePlaying: player?.playing(),
        clockAgeMs: clock
          ? Math.max(
              0,
              Math.round(performance.timeOrigin + performance.now() - clock.at),
            )
          : null,
      };
    },
    /** Playback keeps time with `clock`, through a new document too, until called with null. */
    followClock(clock: PlaybackClock | null) {
      if (followed === clock) return;
      followed = clock;
      player?.followClock?.(clock);
    },
    playBounds: bounds,
    /**
     * Where a shuttle's playhead is at page time `at`, in frames between whole ones; the frame
     * shown is this rounded toward the start. Null unless shuttling.
     */
    shuttlePosition(at: number) {
      const { state, fps } = get();
      if (state.kind !== "shuttle") return null;
      return (
        origin.frame +
        ((Math.max(0, at - origin.at) / 1000) * velocity(state) * fps.num) /
          fps.den
      );
    },
    dispatch(event: TransportEvent) {
      commandId++;
      // Space again before a waiting start runs takes it back.
      if (waiting && event.type === "toggle") return endWait();
      if (opening && (event.type === "toggle" || event.type === "shuttle")) {
        waiting = { next: transition(waiting?.next ?? stopped, event) };
        set({ starting: true });
        return;
      }
      const { state, loop, range, span } = get();
      const next = transition(waiting?.next ?? state, event);
      const settlingMarkedLoop =
        state.kind === "playing" &&
        next.kind === "stopped" &&
        loop &&
        !around &&
        !span &&
        (range.in !== null || range.out !== null)
          ? bounds()
          : undefined;
      around = null;
      if (!velocity(state) && velocity(next))
        return start(next, event.type !== "toggle");
      run(next, settlingMarkedLoop);
    },
    /** Ordinary refreshes get one second. A required edit must be playable or cancel the start. */
    waitToStart(next: StartWait | null) {
      ready = next;
    },
    /** An edit can supersede both the current mix and a start waiting for an earlier edit. */
    waitForEdit() {
      if (opening) return;
      if (waiting) return start(waiting.next, true, waiting.pass);
      const { state } = get();
      if (!velocity(state)) return;
      run(stopped);
      start(state, true);
    },
    cancelStart,
    /**
     * A timeline is about to be read, so Play waits for it, and one already waiting still does.
     * Call the returned function once the timeline is read and the playhead is where it was left.
     */
    open() {
      const id = (opening = {});
      return () => {
        if (opening !== id) return;
        opening = null;
        if (!waiting) return;
        start(waiting.next, waiting.next.kind === "shuttle", waiting.pass);
      };
    },
    /** The project is closing: nothing pressed in it plays in the next one. */
    close() {
      opening = null;
      endWait();
      set({ blocked: false });
    },
    /** The preview failed with nothing to show, or a new one is loading. */
    block(blocked: boolean) {
      if (blocked) park(get().frame);
      if (get().blocked !== blocked) set({ blocked });
    },
    /** Calls `next` on every display frame of playback, once the playhead has moved. */
    observe(next: typeof observer) {
      observer = next;
    },
    setMomentary(momentary: boolean) {
      if (get().momentary !== momentary) set({ momentary });
    },
    /** Restores the speed from before a temporary shuttle, at the current playhead. */
    restoreSpeed(previous: TransportState) {
      if (previous.kind === "scrubbing") return transport.setMomentary(false);
      if (!velocity(get().state) && velocity(previous))
        return start(previous, true);
      run(previous);
    },
    /**
     * Plays `first` to `end` and restores the playhead, or repeats while Loop is on.
     * Pressing again restarts the pass. Any other playback or seek ends it where it is.
     */
    playAround(first: number, end: number) {
      const { frame, duration, blocked } = get();
      if (!duration || blocked) return;
      commandId++;
      const pass = around ?? {
        first: clamp(first),
        end: Math.min(Math.max(end, first + 1), duration),
        back: frame,
      };
      start({ kind: "playing" }, true, pass);
    },
    /** Moves the playhead and stops playback; the latest seek wins. */
    seek(frame: number) {
      commandId++;
      if (get().state.kind === "scrubbing") {
        set({ frame: clamp(frame) });
        show(get().frame);
        return;
      }
      park(clamp(frame), false, get().seeks + 1);
    },
    /**
     * Moves the playhead with an edit, such as Q's ripple trim or a placement, and stops.
     * The document on screen predates the edit, so any other frame of it can be the wrong
     * picture: it keeps the one it shows until the edited document draws the new frame.
     * Call the returned function once the server has answered the edit.
     */
    follow(frame: number) {
      commandId++;
      const edit = { cut: false };
      following = edit;
      park(clamp(frame), "saving");
      return () => {
        if (edit === following && get().held === "saving")
          set({ held: "saved" });
      };
    },
    /** Pin the old picture until a word cut tells us where its edge landed. */
    followCut(frame: number) {
      const { state, held } = get();
      // A new Script cut can arrive while the previous picture is still catching up.
      if (
        (held === "saving" && !following?.cut) ||
        state.kind !== "stopped" ||
        get().frame !== frame
      )
        return;
      commandId++;
      const edit = { cut: true };
      following = edit;
      set({ held: "saving" });
      return (splice?: number) => {
        if (edit !== following || get().held !== "saving") return;
        if (splice === undefined || splice === frame) set({ held: false });
        else set({ held: "saved", frame: clamp(splice) });
      };
    },
    step(frames: number) {
      const { frame, state, held, seeks, steps, fps } = get();
      const next = clamp(frame + frames);
      if (state.kind === "stopped" && !held && !waiting && !player?.playing()) {
        // A panned timeline still needs to reveal the playhead at either end.
        if (next === frame && !player?.status?.().seeking) {
          commandId++;
          set({ seeks: seeks + 1 });
          return;
        }
        if (player?.step) {
          commandId++;
          set({
            frame: next,
            seeks: seeks + 1,
            steps: steps + Number(next !== frame),
          });
          player.step(frameTime(next, fps));
          return;
        }
      }
      transport.seek(next);
      if (next !== frame) set({ steps: get().steps + 1 });
    },
    /** Seeks while a pointer drags the playhead; `release` ends it. */
    scrub(frame: number) {
      if (get().state.kind !== "scrubbing")
        transport.dispatch({ type: "scrub" });
      transport.seek(frame);
    },
    release() {
      transport.dispatch({ type: "release" });
    },
    toggleLoop() {
      set({ loop: !get().loop });
    },
    /** Loops playback over `span` until it is cleared with null; the marks stay as they are. */
    loopSpan(span: { first: number; end: number } | null) {
      set({ span });
    },
    toggleMute() {
      const { muted, volume } = get();
      if (muted && volume === 0) {
        const restored = lastVolume > 0 ? lastVolume : 1;
        set({ muted: false, volume: restored });
        player?.setVolume?.(restored);
        player?.setMuted(false);
        return;
      }
      set({ muted: !muted });
      player?.setMuted(!muted);
    },
    setVolume(value: number) {
      const next = Math.max(0, Math.min(1, Math.round(value * 100) / 100));
      if (next > 0) lastVolume = next;
      const muted = next === 0;
      const before = get();
      if (before.volume === next && before.muted === muted) return;
      set({ volume: next, muted });
      player?.setVolume?.(next);
      player?.setMuted(muted);
    },
    /** Takes the frame rate, length, and marks; keeps the playhead inside the new length. */
    setTimeline({ fps, duration, range }: Playable) {
      const before = get();
      if (!sameRate(before.fps, fps)) {
        const snap = (frame: number) =>
          Number(nearestFrame(frames(frame, before.fps), fps));
        set({ fps, duration, range, span: null });
        transport.seek(snap(before.frame));
        return;
      }
      if (around && around.end > duration) around.end = duration;
      set({ fps, duration, range });
      if (get().frame >= duration) {
        if (before.held === "saving") set({ frame: clamp(duration - 1) });
        else transport.seek(duration - 1);
      }
    },
    /** The document is gone. Keep the latest playback intent until its replacement attaches. */
    suspend() {
      cancelAnimationFrame(tick);
      player = null;
    },
    /**
     * Hands the playhead to a newly loaded player, which already shows frame `shown`. While
     * the playhead is held, a document from before the edit keeps that frame. `startedForPlay`
     * means `next` is already playing and the outgoing player was muted for the handoff.
     */
    attach(next: RuntimePlayer | null, shown?: number, startedForPlay = false) {
      const previous = player;
      // A playing handoff already silenced the old document. Previews can share a busy process,
      // where the new document's level would otherwise wait behind the old one's pause.
      const handoff =
        startedForPlay &&
        next !== null &&
        next !== previous &&
        get().state.kind === "playing";
      if (!handoff) previous?.pause();
      if (followed && next !== previous) {
        previous?.followClock?.(null);
        next?.followClock?.(followed);
      }
      player = next;
      if (!next) return park(get().frame);
      next.setVolume?.(get().volume);
      next.setMuted(get().muted);
      if (handoff) previous?.pause();
      const { state, frame, held } = get();
      if (startedForPlay && state.kind === "playing" && shown !== undefined) {
        set({ frame: Math.max(frame, shown) });
      } else if (velocity(state) || (shown !== frame && !held)) restart(frame);
      if (velocity(state)) {
        cancelAnimationFrame(tick);
        tick = requestAnimationFrame(advance);
      }
    },
  };
  return transport;
}
export type Transport = ReturnType<typeof createTransport>;

/** The timeline's playhead. */
export const transport = createTransport({
  holdForwardOnClockCorrection: true,
});
export const useTransport = transport.use;
