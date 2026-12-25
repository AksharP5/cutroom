import { useEffect, useMemo, useRef, useState } from "react";
import { Microphone, Record, Stop } from "@phosphor-icons/react";
import { useStore } from "zustand";
import type { audioLevels } from "../edit/levels";
import { AudioMeters } from "../timeline/meters";
import type { Track } from "../../shared/timeline/schema";
import {
  actionFor,
  comboOf,
  hint,
  isTyping,
  keymap,
  useKeymap,
} from "../keymap";
import { closeModal, Modal } from "../components/Modal";
import { SelectMenu } from "../components/SelectMenu";
import { useWorkspace } from "../workspace";
import { createVoiceoverSession } from "./session";
import type { VoiceoverSession } from "./session";
import "./voiceover.css";

export function useVoiceover(projectId: string) {
  const session = useMemo(() => createVoiceoverSession(projectId), [projectId]);
  useEffect(() => {
    session.activate();
    useWorkspace.setState({ beforeProjectChange: session.canLeave });
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (session.canLeave()) return;
      event.preventDefault();
      event.returnValue = "";
      void window.cutroomDesktop?.closeHeld(
        session.store.getState().state.kind === "saving"
          ? "Wait for the voiceover take to finish saving before closing Cutroom."
          : "Save or discard the voiceover take before closing Cutroom.",
      );
    };
    const press = (event: KeyboardEvent) => {
      const { state } = session.store.getState();
      if (state.kind !== "starting" && state.kind !== "recording") return;
      const combo = comboOf(event);
      if (
        ["Esc", "Space", ...keymap.cutroomRecordVoiceover.keys, "K"].includes(
          combo ?? "",
        )
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) void session.stop(combo === "Esc");
        return;
      }
      // Editing or shuttling during a take changes what is being narrated.
      if (!isTyping(event.target) && actionFor(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", press, true);
    window.addEventListener("beforeunload", beforeUnload);
    const devices = () => void session.refreshDevices().catch(() => {});
    navigator.mediaDevices?.addEventListener("devicechange", devices);
    return () => {
      window.removeEventListener("keydown", press, true);
      window.removeEventListener("beforeunload", beforeUnload);
      useWorkspace.setState({ beforeProjectChange: null });
      navigator.mediaDevices?.removeEventListener("devicechange", devices);
      session.dispose();
    };
  }, [session]);
  useKeymap({ cutroomRecordVoiceover: session.toggleRecord });
  return session;
}

function InputLevel({ session }: { session: VoiceoverSession }) {
  const source = useMemo(
    () => ({
      subscribe(listener: Parameters<typeof audioLevels.subscribe>[0]) {
        return session.subscribeLevel((peak) =>
          listener({ l: peak, r: peak, playing: true }),
        );
      },
    }),
    [session],
  );
  return <AudioMeters source={source} compact label="Microphone input level" />;
}

/** The armed track's own record control: neutral until a take is running. */
function RecordButton({ session }: { session: VoiceoverSession }) {
  const state = useStore(session.store, ({ state }) => state);
  const recording = state.kind === "recording";
  const running = recording || state.kind === "starting";
  const discard = useStore(session.store, ({ discard }) => discard);
  const button = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (discard === "recording") returnFocus.current = true;
    if (state.kind === "save-failed") returnFocus.current = false;
    if (
      returnFocus.current &&
      (state.kind === "armed" || state.kind === "idle")
    ) {
      returnFocus.current = false;
      button.current?.focus({ preventScroll: true });
    }
  }, [discard, state.kind]);
  return (
    <button
      ref={button}
      className={`vo-record${recording ? " recording" : ""}`}
      aria-label={running ? "Stop voiceover" : "Record voiceover"}
      aria-pressed={running}
      disabled={state.kind === "arming" || state.kind === "saving"}
      data-tip={keymap.cutroomRecordVoiceover.label}
      data-tip-keys={keymap.cutroomRecordVoiceover.keys.join(", ")}
      onClick={session.toggleRecord}
    >
      {running ? (
        <Stop size={12} weight="fill" />
      ) : (
        <Record size={12} weight="fill" />
      )}
    </button>
  );
}

/** Asks before a take stopped with Esc is thrown away. Mounted with the editor, wherever the take was started. */
export function DiscardRecording({ session }: { session: VoiceoverSession }) {
  return <DiscardTake session={session} source="recording" />;
}

function DiscardTake({
  session,
  source,
}: {
  session: VoiceoverSession;
  source: "recording" | "unsaved";
}) {
  const discard = useStore(session.store, ({ discard }) => discard);
  const keepButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (discard === source) keepButton.current?.focus({ preventScroll: true });
  }, [discard, source]);
  if (discard !== source) return null;
  const keep = () => session.answerDiscard(false);
  return (
    <Modal title="Discard voiceover take?" onClose={keep}>
      <p className="vo-discard-message">
        {source === "recording"
          ? "Discard this recording or save it to the timeline."
          : "This take has not been saved. Discarding it cannot be undone."}
      </p>
      <footer className="modal-actions">
        <button
          ref={keepButton}
          className="secondary-button"
          onClick={closeModal}
        >
          {source === "recording" ? "Save take" : "Keep take"}
        </button>
        <button
          className="secondary-button vo-discard"
          onClick={() => session.answerDiscard(true)}
        >
          Discard take
        </button>
      </footer>
    </Modal>
  );
}

function TakeActions({ session }: { session: VoiceoverSession }) {
  const [discarding, setDiscarding] = useState(false);
  return (
    <>
      <div className="vo-actions">
        <button className="primary-button" onClick={session.retry}>
          Retry save
        </button>
        <button className="secondary-button" onClick={session.download}>
          Download take
        </button>
        <button
          className="secondary-button vo-discard"
          onClick={() => {
            setDiscarding(true);
            void session.discardUnsaved().finally(() => setDiscarding(false));
          }}
        >
          Discard take
        </button>
      </div>
      {discarding && <DiscardTake session={session} source="unsaved" />}
    </>
  );
}

/** Its track may not exist yet, or not on the open timeline, so a take is recovered from here too. */
export function UnsavedTake({ session }: { session: VoiceoverSession }) {
  const { state, error } = useStore(session.store);
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ right: 0, top: 0 });
  if (state.kind !== "save-failed") return null;
  return (
    <>
      <button
        className="text-button vo-discard"
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setPosition({
            right: window.innerWidth - box.right,
            top: box.bottom + 4,
          });
          panel.current?.showPopover();
          panel.current
            ?.querySelector("button")
            ?.focus({ preventScroll: true });
        }}
      >
        Unsaved take
      </button>
      <div
        ref={panel}
        popover="auto"
        role="dialog"
        aria-label="Unsaved voiceover take"
        className="vo-input-panel"
        style={position}
      >
        <strong>Unsaved voiceover take</strong>
        {error && <p role="alert">{error}</p>}
        <TakeActions session={session} />
      </div>
    </>
  );
}

export function VoiceoverRecordMark({
  session,
}: {
  session: VoiceoverSession;
}) {
  const kind = useStore(session.store, ({ state }) => state.kind);
  if (kind !== "starting" && kind !== "recording") return null;
  return (
    <span className={`vo-record-mark ${kind}`} role="status">
      {kind === "recording" && <Record size={12} weight="fill" />}
      {kind === "recording" ? "Recording" : "Starting"}
    </span>
  );
}

export function VoiceoverHeader({
  session,
  track,
  id,
  part,
}: {
  session: VoiceoverSession;
  track: Track;
  id: string;
  part: "buttons" | "input";
}) {
  const { state, devices, device, error, inputLatency, compensation } =
    useStore(session.store);
  const active = state.kind !== "idle" && state.track.index === track.index;
  const starting = active && state.kind === "starting";
  const recording = active && state.kind === "recording";
  const busy =
    state.kind === "starting" ||
    state.kind === "recording" ||
    state.kind === "saving" ||
    state.kind === "arming" ||
    state.kind === "save-failed";
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const openPanel = () => {
    const box = input.current?.getBoundingClientRect();
    if (!box) return;
    setPosition({ left: box.right, top: Math.max(4, box.top - 240) });
    panel.current?.showPopover();
    const target = panel.current?.querySelector<HTMLButtonElement>(
      ".select-trigger:not(:disabled), .primary-button:not(:disabled)",
    );
    (target ?? panel.current)?.focus({ preventScroll: true });
    void session.refreshDevices().catch(() => {});
  };
  useEffect(() => {
    if (part === "input" && active && state.kind === "save-failed") openPanel();
  }, [part, active, state.kind]);
  if (part === "buttons")
    return (
      <button
        className={`tl-track-button vo-arm${active ? " armed" : ""}`}
        aria-label={`Arm ${id}`}
        aria-pressed={active}
        data-tip="Arm microphone track"
        disabled={(!active && track.locked) || busy}
        onClick={() => session.toggleArm(track)}
      >
        R
      </button>
    );
  return (
    <>
      <button
        ref={input}
        className={`vo-input${active && state.kind === "save-failed" ? " vo-recover" : ""}`}
        aria-label={`Microphone input ${id}`}
        data-tip={
          state.kind === "save-failed" && active
            ? "Recover voiceover take"
            : "Choose microphone"
        }
        onClick={openPanel}
      >
        <Microphone size={12} />
      </button>
      {active && <RecordButton session={session} />}
      <div
        ref={panel}
        popover="auto"
        role="dialog"
        aria-label={`Voiceover ${id}`}
        tabIndex={-1}
        className="vo-input-panel"
        style={position}
      >
        <strong>
          Voiceover {id}
          {recording ? " · Recording" : starting ? " · Starting" : ""}
        </strong>
        <label>
          Input
          <SelectMenu
            label="Voiceover input device"
            value={device}
            disabled={busy}
            onChange={(value) => void session.arm(track, value)}
            options={[
              { value: "", label: "System default" },
              ...(device && !devices.some((input) => input.deviceId === device)
                ? [{ value: device, label: "Saved input unavailable" }]
                : []),
              ...devices
                .filter((input) => input.deviceId)
                .map((input, index) => ({
                  value: input.deviceId,
                  label: input.label || `Microphone ${index + 1}`,
                })),
            ]}
          />
          {active && <InputLevel session={session} />}
        </label>
        {active && (
          <p title="Input delay plus playback output delay, removed from the beginning of the take.">
            {inputLatency === null
              ? "Input delay unavailable"
              : `Input delay ${Math.round(inputLatency * 1000)} ms`}
            <br />
            Sync offset {Math.round(compensation * 1000)} ms
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {active && state.kind === "save-failed" ? (
          <TakeActions session={session} />
        ) : (
          <button
            className="primary-button"
            title={hint("cutroomRecordVoiceover")}
            disabled={busy && !starting && !recording}
            onClick={() => {
              if (active) session.toggleRecord();
              else session.toggleArm(track);
            }}
          >
            {recording
              ? "Stop and save"
              : starting
                ? "Stop"
                : active
                  ? "Record"
                  : "Arm track"}
            {active && !starting && !recording && (
              <kbd>{keymap.cutroomRecordVoiceover.keys[0]}</kbd>
            )}
          </button>
        )}
      </div>
    </>
  );
}
