import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Play, Stop } from "@phosphor-icons/react";
import { AUDIO_SAMPLE_RATE } from "../../shared/timeline/piece";
import { sourcePlayer } from "../edit/source";
import { transport } from "../edit/transport";
import { blurPointerButton } from "../keymap";
import { waitForRetry } from "../mediaAsset";
import { loadChunk } from "../scrubAudio/chunks";
import { CHUNK_SAMPLES } from "../scrubAudio/render";
import { refreshMenu } from "./ContextMenu";
import { SCRIPT_WORD_MENU, scriptKeys, scriptWordMenu } from "./scriptKeys";

type Passage = { start: number; end: number };

/** Stop the extra context at hidden speech. Overlapping timestamps never trim the word itself. */
function withContext(word: Passage, hidden: readonly (readonly Passage[])[]) {
  let start = word.start - 0.75;
  let end = word.end + 0.75;
  for (const run of hidden) {
    for (const other of run) {
      if (other.start < word.start) start = Math.max(start, other.end);
      if (other.end > word.end) end = Math.min(end, other.start);
    }
  }
  return { start: Math.min(start, word.start), end: Math.max(end, word.end) };
}

/** Read only selected samples and keep at most one source chunk in memory. */
async function* audioBuffers(
  context: AudioContext,
  projectId: string,
  path: string,
  passages: readonly Passage[],
  signal: AbortSignal,
) {
  const source = { path, version: "" };
  let cached: { index: number; samples: Int16Array } | undefined;
  let buffer = context.createBuffer(1, CHUNK_SAMPLES, AUDIO_SAMPLE_RATE);
  let samples = buffer.getChannelData(0);
  let copied = 0;
  for (const { start, end } of passages) {
    const first = Math.max(0, Math.round(start * AUDIO_SAMPLE_RATE));
    const last = Math.round(end * AUDIO_SAMPLE_RATE);
    for (let at = first; at < last;) {
      const index = Math.floor(at / CHUNK_SAMPLES);
      // Start before the next read when we have a second of speech to cover a retry.
      if (
        copied === samples.length ||
        (cached?.index !== index && copied >= AUDIO_SAMPLE_RATE)
      ) {
        yield { buffer, duration: copied / AUDIO_SAMPLE_RATE };
        buffer = context.createBuffer(1, CHUNK_SAMPLES, AUDIO_SAMPLE_RATE);
        samples = buffer.getChannelData(0);
        copied = 0;
      }
      if (cached?.index !== index) {
        const chunk = { source, index };
        let part = await loadChunk(projectId, chunk, signal);
        for (let retry = 0; part.kind === "pending" && retry < 3; retry++) {
          await waitForRetry(1000, signal);
          part = await loadChunk(projectId, chunk, signal);
        }
        signal.throwIfAborted();
        if (part.kind === "pending")
          throw new Error("Audio is still being prepared. Try again shortly.");
        if (part.kind === "silent")
          throw new Error("The recording has no playable audio.");
        cached = { index, samples: part.samples };
      }
      const offset = at % CHUNK_SAMPLES;
      const count = Math.min(
        last - at,
        cached.samples.length - offset,
        samples.length - copied,
      );
      if (count <= 0) break;
      for (let i = 0; i < count; i++)
        samples[copied++] = cached.samples[offset + i]! / 32768;
      at += count;
    }
  }
  if (copied) yield { buffer, duration: copied / AUDIO_SAMPLE_RATE };
}

/** Play the selected speech from the recording without moving the edited timeline. */
export function ListenToCut({
  projectId,
  path,
  passages,
  hidden,
  single,
  disabled,
  onError,
}: {
  projectId: string;
  path: string;
  passages: readonly Passage[];
  hidden: readonly (readonly Passage[])[];
  single: boolean;
  disabled: boolean;
  onError: (message: string) => void;
}) {
  const [playing, setPlaying] = useState(false);
  const current = useRef<AbortController | null>(null);
  const control = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    refreshMenu(SCRIPT_WORD_MENU, () =>
      scriptWordMenu(control.current!.closest(".script-panel")!),
    );
  }, [playing]);
  const stop = () => {
    current.current?.abort();
    current.current = null;
    setPlaying(false);
  };
  useEffect(() => () => current.current?.abort(), []);
  useEffect(() => {
    if (disabled) stop();
  }, [disabled]);

  async function listen() {
    if (current.current) return stop();
    const session = new AbortController();
    current.current = session;
    const { signal } = session;
    setPlaying(true);
    onError("");
    try {
      const context = new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE });
      const volume = context.createGain();
      const monitor = () => {
        const state = transport.use.getState();
        volume.gain.value = state.muted ? 0 : state.volume;
      };
      // Listen and either viewer can take over from each other, even during a pending start.
      for (const player of [transport, sourcePlayer]) {
        const { state, starting } = player.use.getState();
        if (starting || state.kind !== "stopped")
          player.dispatch({ type: "stop" });
        const unsubscribe = player.use.subscribe((next, before) => {
          if (
            next.starting ||
            next.state.kind !== "stopped" ||
            next.frame !== before.frame
          )
            stop();
          else monitor();
        });
        signal.addEventListener("abort", unsubscribe, { once: true });
      }
      monitor();
      signal.addEventListener(
        "abort",
        () => {
          void context.close();
        },
        { once: true },
      );
      // Set the first start and the next boundary on a stopped clock. Otherwise the audio
      // thread can start the first node late and play its tail over the next word.
      await context.suspend();
      signal.throwIfAborted();
      const ranges = single ? [withContext(passages[0]!, hidden)] : passages;
      volume.connect(context.destination);
      // Keep just one buffer scheduled ahead, even when the selection spans hours.
      let previous: Promise<void> | undefined;
      let next = 0;
      for await (const { buffer, duration } of audioBuffers(
        context,
        projectId,
        path,
        ranges,
        signal,
      )) {
        signal.throwIfAborted();
        const node = context.createBufferSource();
        node.buffer = buffer;
        node.connect(volume);
        const ended = new Promise<void>((resolve) => {
          const finish = () => {
            signal.removeEventListener("abort", finish);
            resolve();
          };
          node.onended = finish;
          signal.addEventListener("abort", finish, { once: true });
        });
        const at = Math.max(next, context.currentTime);
        node.start(at, 0, duration);
        next = at + duration;
        if (previous) await previous;
        else await context.resume();
        signal.throwIfAborted();
        previous = ended;
      }
      if (!previous)
        throw new Error("The selection is past the end of the recording.");
      await previous;
      if (!signal.aborted) stop();
    } catch (error) {
      if (signal.aborted) return;
      stop();
      onError(error instanceof Error ? error.message : String(error));
    }
  }
  return (
    <button
      ref={control}
      className="text-button script-listen"
      disabled={disabled}
      onClick={(event) => {
        blurPointerButton(event);
        void listen();
      }}
      data-tip={
        playing
          ? "Stop listening"
          : single
            ? "Hear this word in the original recording with context"
            : "Hear the selection in the original recording"
      }
      {...scriptKeys("listen")}
    >
      {playing ? <Stop size={13} /> : <Play size={13} />}
      <span>{playing ? "Stop" : "Listen"}</span>
    </button>
  );
}
