import { createStore } from "zustand/vanilla";
import { z } from "zod";
import { frameTime } from "../../shared/timeline/apply";
import type { Timeline, Track } from "../../shared/timeline/schema";
import { newTrack, nextTrackIndex } from "../../shared/timeline/tracks";
import { voiceoverCommands, voiceoverTrack } from "../../shared/voiceover";
import { ApiError } from "../api";
import {
  afterTimelineEdits,
  compositionName,
  editLeftTimeline,
  editTimeline,
  useTimeline,
} from "../edit/timeline";
import { transport, useTransport } from "../edit/transport";
import { showToast, useWorkspace } from "../workspace";
import { microphoneError, openMicrophone } from "./capture";

type Take = {
  blob: Blob;
  composition: string;
  start: number;
  duration: number;
  file: string | null;
  droppedMs: number;
  notice: string;
};
type State =
  | { kind: "idle" }
  | { kind: "arming" | "armed" | "saving"; track: Track }
  /** Playback was asked for; nothing is kept until the playhead moves. */
  | {
      kind: "starting" | "recording";
      composition: string;
      track: Track;
      start: number;
      loop: boolean;
    }
  | { kind: "save-failed"; track: Track; take: Take };

// Releasing a device cannot resolve a take. Only saving or explicit discard can.
const transitions = {
  idle: { arm: ["arming"], release: ["idle"], dispose: ["idle"] },
  arming: {
    arm: ["arming"],
    ready: ["armed"],
    trackRemoved: ["idle"],
    release: ["idle"],
    dispose: ["idle"],
  },
  armed: {
    arm: ["arming"],
    start: ["starting"],
    trackRemoved: ["idle"],
    release: ["idle"],
    dispose: ["idle"],
  },
  starting: { record: ["recording"], cancel: ["armed"], dispose: ["idle"] },
  recording: { stop: ["saving"], dispose: ["idle"] },
  saving: {
    save: ["saving"],
    settle: ["armed", "idle"],
    failed: ["save-failed"],
    dispose: ["idle"],
  },
  "save-failed": {
    save: ["saving"],
    settle: ["armed", "idle"],
    dispose: ["idle"],
  },
} as const satisfies Record<
  State["kind"],
  Record<string, readonly State["kind"][]>
>;
type Transition = {
  [Kind in keyof typeof transitions]: keyof (typeof transitions)[Kind];
}[keyof typeof transitions];

const trackName = ({ tracks }: Timeline, index: number) => {
  const audio = tracks.filter((track) => track.kind === "audio");
  const at = audio.findIndex((track) => track.index === index);
  return at < 0 ? "a new audio track" : `A${at + 1}`;
};

const UploadSchema = z.object({ files: z.array(z.string()).length(1) });
const DEVICE_KEY = "cutroom.voiceover.input";
const NOTICED_OVERRUN_SECONDS = 0.3;
const STILL_CHECK_MS = 500;
const STILL_CHECKS_TO_STOP = 8;

/** One project owns one armed microphone. Audio samples and meter updates stay outside React. */
export function createVoiceoverSession(projectId: string) {
  const store = createStore(() => ({
    state: { kind: "idle" } as State,
    devices: [] as MediaDeviceInfo[],
    device: localStorage.getItem(DEVICE_KEY) ?? "",
    inputLatency: null as number | null,
    compensation: 0,
    error: "",
    discard: null as "recording" | "unsaved" | null,
  }));
  const get = store.getState;
  const set = store.setState;
  const transition = (event: Transition, state: State) => {
    const from = get().state.kind;
    const allowed: Partial<Record<Transition, readonly State["kind"][]>> =
      transitions[from];
    if (!allowed[event]?.includes(state.kind))
      throw new Error(
        `Invalid voiceover transition: ${from} / ${event} / ${state.kind}`,
      );
    set({ state });
  };
  const settle = (track: Track) =>
    transition(
      "settle",
      microphone ? { kind: "armed", track } : { kind: "idle" },
    );
  let microphone: Awaited<ReturnType<typeof openMicrophone>> | null = null;
  let generation = 0;
  let disposed = false;
  let maxLength = 0;
  let stopTimeline = () => {};
  let stopTransport = () => {};
  let limit: number | undefined;
  let stillness: number | undefined;
  let peak = 0;
  const meters = new Set<(peak: number) => void>();
  let closing = new AbortController();
  const level = (next: number) => {
    peak = next;
    meters.forEach((listener) => listener(next));
  };
  let dismissToast = () => {};
  const notify = (message: string, tone: "error" | "info" = "error") => {
    dismissToast = showToast(message, null, { tone });
  };
  const clearMessage = () => {
    dismissToast();
    set({ error: "" });
  };
  let resolveDiscard: ((discard: boolean) => void) | null = null;
  const confirmDiscard = (discard: "recording" | "unsaved") => {
    set({ discard });
    return new Promise<boolean>((resolve) => {
      resolveDiscard = resolve;
    });
  };
  const answerDiscard = (discard: boolean) => {
    const resolve = resolveDiscard;
    resolveDiscard = null;
    set({ discard: null });
    resolve?.(discard);
  };
  const fail = (error: unknown) => {
    if (!disposed) {
      const message = microphoneError(error);
      set({ error: message });
      notify(message);
    }
  };
  const refreshDevices = async () => {
    const devices = await navigator.mediaDevices?.enumerateDevices();
    if (!disposed)
      set({
        devices:
          devices?.filter((device) => device.kind === "audioinput") ?? [],
      });
  };
  const clearRecording = () => {
    stopTransport();
    stopTransport = () => {};
    clearTimeout(limit);
    clearInterval(stillness);
    transport.followClock(null);
  };

  async function arm(track: Track, device = get().device) {
    if (
      ["starting", "recording", "saving", "save-failed"].includes(
        get().state.kind,
      )
    )
      return;
    releaseMicrophone();
    const attempt = generation;
    if (track.locked || track.kind !== "audio") {
      transition("release", { kind: "idle" });
      set({ error: "Unlock an audio track before arming it." });
      return;
    }
    transition("arm", { kind: "arming", track });
    clearMessage();
    try {
      const opened = await openMicrophone(device, level, () => {
        void (async () => {
          if (disposed || attempt !== generation) return;
          await stop();
          if (disposed || attempt !== generation) return;
          releaseMicrophone();
          if (["arming", "armed"].includes(get().state.kind))
            transition("release", { kind: "idle" });
          fail(
            new Error(
              "The microphone disconnected. Reconnect it and arm the track again.",
            ),
          );
        })();
      });
      if (disposed || attempt !== generation) {
        opened.close();
        return;
      }
      microphone = opened;
      localStorage.setItem(DEVICE_KEY, opened.deviceId);
      transition("ready", { kind: "armed", track });
      clearMessage();
      set({
        device: opened.deviceId,
        inputLatency: opened.inputLatency,
        compensation: opened.compensation,
      });
      await refreshDevices().catch(fail);
    } catch (error) {
      if (attempt !== generation || disposed) return;
      releaseMicrophone();
      transition("release", { kind: "idle" });
      fail(error);
      await refreshDevices().catch(fail);
    }
  }

  function releaseMicrophone() {
    ++generation;
    clearRecording();
    microphone?.close();
    microphone = null;
  }

  function disarm() {
    releaseMicrophone();
    transition("release", { kind: "idle" });
    clearMessage();
  }

  async function start(onRecording = () => {}) {
    const armed = get().state;
    if (armed.kind !== "armed" || !microphone) return;
    try {
      await afterTimelineEdits(projectId, async () => {
        if (disposed || get().state !== armed || !microphone) return;
        const { view, composition } = useTimeline.getState();
        const current =
          view?.timeline.tracks.find(
            (track) => track.index === armed.track.index,
          ) ?? armed.track;
        if (current.locked || current.kind !== "audio")
          throw new Error("Unlock an audio track before recording.");
        transport.dispatch({ type: "stop" });
        const { frame, duration, fps, loop, blocked } = useTransport.getState();
        if (blocked)
          throw new Error("Fix the preview's error, then record over it.");
        if (frame >= duration - 1)
          throw new Error("Move the playhead before the end to record.");
        set({ compensation: microphone.start() });
        useTransport.setState({ loop: false });
        transport.dispatch({ type: "shuttle", dir: "forward", fast: false });
        maxLength = duration - frame;
        const take = { composition, track: armed.track, start: frame, loop };
        transition("start", { kind: "starting", ...take });
        clearMessage();
        let landing = armed.track.index;
        stopTransport = useTransport.subscribe((next, previous) => {
          if (next.starting && get().state.kind === "starting") return;
          if (next.state.kind !== "playing") {
            const reachedEnd =
              previous.frame >= duration - 2 && next.frame === duration - 1;
            void stop(false, reachedEnd ? duration : previous.frame);
            return;
          }
          if (get().state.kind === "starting") {
            if (next.frame <= frame) return;
            const clock = transport.clock();
            if (!clock || clock.time <= frameTime(frame, fps)) return;
            microphone?.alignToPlayback(
              clock.time - frameTime(frame, fps),
              clock.at,
            );
            transport.followClock(clock);
            transition("record", { kind: "recording", ...take });
            // Counts checks, not time: a busy page runs the checks it missed as one.
            let seen = next.frame;
            let still = 0;
            stillness = window.setInterval(() => {
              const { frame } = useTransport.getState();
              still = frame === seen ? still + 1 : 0;
              seen = frame;
              if (still >= STILL_CHECKS_TO_STOP)
                void stop(
                  false,
                  undefined,
                  "Playback stopped, so the recording did too. The take is saved up to there.",
                );
            }, STILL_CHECK_MS);
            onRecording();
          }
          const { view, composition: open } = useTimeline.getState();
          if (view && open === composition && next.frame > frame) {
            // A clip the take has reached moves it off the track it began on.
            const { index } = voiceoverTrack(
              view.timeline,
              armed.track,
              frame,
              next.frame - frame,
            );
            if (index !== landing) {
              landing = index;
              notify(
                `Recording on ${trackName(view.timeline, index)}.`,
                "info",
              );
            }
          }
        });
        // Bound memory and upload size even on very long timelines: at most 173 MB of mono PCM.
        limit = window.setTimeout(() => void stop(), 1800 * 1000);
      });
    } catch (error) {
      fail(error);
    }
  }

  async function save(track: Track, take: Take) {
    transition("save", { kind: "saving", track });
    try {
      if (!take.file) {
        const body = new FormData();
        body.append(
          "file",
          take.blob,
          `voiceover-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}.wav`,
        );
        const response = await fetch(
          `/api/projects/${encodeURIComponent(projectId)}/upload?dir=assets/voiceover`,
          { method: "POST", body, signal: closing.signal },
        );
        if (!response.ok)
          throw new Error(
            `The take could not be saved (${response.status}). Retry or download it.`,
          );
        take.file = UploadSchema.parse(await response.json()).files[0]!;
      }
      if (disposed) return;
      const src = take.file;
      const label = "Record voiceover";
      let landed = track.index;
      const place = (timeline: Timeline) => {
        landed = voiceoverTrack(
          timeline,
          track,
          take.start,
          take.duration,
        ).index;
        return voiceoverCommands(
          timeline,
          track,
          take.start,
          take.duration,
          src,
        );
      };
      const left = useTimeline.getState().composition !== take.composition;
      if (left)
        await editLeftTimeline(projectId, take.composition, label, place).catch(
          (error: unknown) => {
            if (!(error instanceof ApiError) || error.status !== 404)
              throw error;
            throw new Error(
              `${compositionName(take.composition)} was renamed or removed, so the take could not be placed. Download it to keep it.`,
            );
          },
        );
      else if (!(await editTimeline(projectId, label, place)))
        throw new Error(
          "The take is saved, but could not be placed. Retry or download it.",
        );
      settle(track);
      useWorkspace.setState((state) => ({
        mediaRevision: state.mediaRevision + 1,
      }));
      clearMessage();
      const timeline = useTimeline.getState().view?.timeline;
      const notices = [
        left && `Voiceover saved to ${compositionName(take.composition)}.`,
        !left &&
          timeline &&
          landed !== track.index &&
          `Voiceover saved on ${trackName(timeline, landed)}, because ${trackName(timeline, track.index)} had no room for the whole take.`,
        take.notice,
        take.droppedMs && `${take.droppedMs} ms of microphone audio dropped`,
      ].filter(Boolean);
      if (notices.length)
        notify(notices.join(" "), take.droppedMs ? "error" : "info");
    } catch (error) {
      if (disposed) return;
      transition("failed", { kind: "save-failed", track, take });
      fail(error);
    }
  }

  async function stop(discard = false, playedThrough?: number, stopped = "") {
    const recording = get().state;
    if (
      (recording.kind !== "starting" && recording.kind !== "recording") ||
      !microphone
    )
      return;
    clearRecording();
    if (recording.kind === "starting") {
      transition("cancel", { kind: "armed", track: recording.track });
      microphone.cancel();
      transport.dispatch({ type: "stop" });
      useTransport.setState({ loop: recording.loop });
      notify("Stopped before playback started. Nothing was recorded.");
      return;
    }
    transition("stop", { kind: "saving", track: recording.track });
    clearMessage();
    transport.dispatch({ type: "stop" });
    const { frame, fps } = useTransport.getState();
    const played = (playedThrough ?? frame) - recording.start;
    useTransport.setState({ loop: recording.loop });
    try {
      // The microphone times the take: the frame on screen can be an old one on a busy computer.
      const heard = microphone.heard();
      const duration = Math.min(
        maxLength,
        Math.max(1, played, Math.floor((heard * fps.num) / fps.den)),
      );
      const placed = frameTime(duration, fps);
      const captured = await microphone.finish(Math.max(heard, placed));
      if (disposed) return;
      if (discard && (await confirmDiscard("recording"))) {
        if (disposed) return;
        settle(recording.track);
        clearMessage();
        notify("Voiceover take discarded.", "info");
        return;
      }
      if (disposed) return;
      await save(recording.track, {
        ...captured,
        composition: recording.composition,
        duration,
        start: recording.start,
        file: null,
        notice:
          stopped ||
          (heard - placed > NOTICED_OVERRUN_SECONDS
            ? `The timeline ended before you did. The last ${(heard - placed).toFixed(1)} s are in the take's file, past the end of its clip.`
            : ""),
      });
    } catch (error) {
      if (!disposed) {
        settle(recording.track);
        fail(error);
      }
    }
  }

  async function recordUnarmed() {
    const view = useTimeline.getState().view;
    if (!view || disposed) return;
    const { timeline } = view;
    const { frame } = useTransport.getState();
    const first =
      timeline.tracks.find(
        (track) => track.kind === "audio" && !track.locked,
      ) ?? newTrack(nextTrackIndex(timeline.tracks), "audio");
    const track = voiceoverTrack(timeline, first, frame, 1);
    await arm(track);
    await start(() =>
      notify(`Recording on ${trackName(timeline, track.index)}.`, "info"),
    );
  }

  const holdsTake = () =>
    ["recording", "saving", "save-failed"].includes(get().state.kind);

  return {
    store,
    arm,
    stop,
    holdsTake,
    canLeave() {
      if (!holdsTake()) return true;
      const kind = get().state.kind;
      notify(
        kind === "saving"
          ? "Wait for the voiceover take to finish saving."
          : "Save or discard the voiceover take before leaving this project.",
      );
      return false;
    },
    activate() {
      disposed = false;
      closing = new AbortController();
      stopTimeline();
      stopTimeline = useTimeline.subscribe((next, previous) => {
        const state = get().state;
        if (
          next.projectId !== projectId ||
          previous.projectId !== projectId ||
          next.view === previous.view ||
          !next.view ||
          (state.kind !== "arming" && state.kind !== "armed")
        )
          return;
        // An unpersisted A1 placeholder can be armed before any audio track exists.
        const existed = previous.view?.timeline.tracks.some(
          (track) => track.index === state.track.index,
        );
        if (
          !existed ||
          next.view.timeline.tracks.some(
            (track) => track.index === state.track.index,
          )
        )
          return;
        releaseMicrophone();
        transition("trackRemoved", { kind: "idle" });
        clearMessage();
      });
    },
    toggleArm(track: Track) {
      const state = get().state;
      if (state.kind === "armed" && state.track.index === track.index) disarm();
      else void arm(track);
    },
    toggleRecord() {
      if (["starting", "recording"].includes(get().state.kind)) void stop();
      else if (get().state.kind === "idle") void recordUnarmed();
      else if (get().state.kind === "save-failed")
        notify(
          "Save failed. Retry or download the take from Unsaved take before recording again.",
        );
      else if (get().state.kind === "saving")
        notify("Wait for the voiceover take to finish saving.");
      else if (get().state.kind === "arming")
        notify("Wait for the microphone to be ready.");
      else void start();
    },
    answerDiscard,
    retry() {
      const state = get().state;
      if (state.kind !== "save-failed") return;
      clearMessage();
      void save(state.track, state.take);
    },
    async discardUnsaved() {
      const state = get().state;
      if (state.kind !== "save-failed" || get().discard) return;
      if (!(await confirmDiscard("unsaved")) || disposed) return;
      const tracks = useTimeline.getState().view?.timeline.tracks;
      if (!tracks?.some(({ index }) => index === state.track.index))
        releaseMicrophone();
      settle(state.track);
      clearMessage();
      notify("Voiceover take discarded.", "info");
    },
    download() {
      const state = get().state;
      if (state.kind !== "save-failed") return;
      const url = URL.createObjectURL(state.take.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "voiceover.wav";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    subscribeLevel(listener: (peak: number) => void) {
      meters.add(listener);
      listener(peak);
      return () => {
        meters.delete(listener);
      };
    },
    refreshDevices,
    dispose() {
      disposed = true;
      stopTimeline();
      answerDiscard(false);
      dismissToast();
      closing.abort();
      const state = get().state;
      if (state.kind === "starting" || state.kind === "recording") {
        clearRecording();
        transport.dispatch({ type: "stop" });
        useTransport.setState({ loop: state.loop });
      }
      releaseMicrophone();
      transition("dispose", { kind: "idle" });
    },
  };
}

export type VoiceoverSession = ReturnType<typeof createVoiceoverSession>;
