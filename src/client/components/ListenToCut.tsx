import { useEffect, useRef, useState } from "react";
import { Play, Stop } from "@phosphor-icons/react";
import { AUDIO_SAMPLE_RATE } from "../../shared/timeline/piece";
import { transport } from "../edit/transport";
import { loadChunk } from "../scrubAudio/chunks";
import { CHUNK_SAMPLES } from "../scrubAudio/render";

/** Play the original recording around the selected word, independently of its edited timeline. */
export function ListenToCut({
  projectId,
  path,
  start,
  end,
  onError,
}: {
  projectId: string;
  path: string;
  start: number;
  end: number;
  onError: (message: string) => void;
}) {
  const [playing, setPlaying] = useState(false);
  const current = useRef<AbortController | null>(null);
  const stop = () => {
    current.current?.abort();
    current.current = null;
    setPlaying(false);
  };
  useEffect(() => () => current.current?.abort(), []);

  async function listen() {
    if (current.current) return stop();
    if (transport.use.getState().state.kind !== "stopped")
      transport.dispatch({ type: "stop" });
    const session = new AbortController();
    current.current = session;
    const { signal } = session;
    setPlaying(true);
    onError("");
    try {
      const context = new AudioContext();
      const volume = context.createGain();
      const monitor = () => {
        const state = transport.use.getState();
        volume.gain.value = state.muted ? 0 : state.volume;
      };
      monitor();
      const unsubscribe = transport.use.subscribe((state, before) => {
        if (state.state.kind !== "stopped" || state.frame !== before.frame)
          stop();
        else monitor();
      });
      signal.addEventListener(
        "abort",
        () => {
          unsubscribe();
          void context.close();
        },
        { once: true },
      );
      await context.resume();
      signal.throwIfAborted();
      const first = Math.max(0, Math.floor((start - 0.75) * AUDIO_SAMPLE_RATE));
      const last = Math.ceil(
        (Math.min(end, start + 8) + 0.75) * AUDIO_SAMPLE_RATE,
      );
      const buffer = context.createBuffer(1, last - first, AUDIO_SAMPLE_RATE);
      const samples = buffer.getChannelData(0);
      let copied = 0;
      for (
        let index = Math.floor(first / CHUNK_SAMPLES);
        index * CHUNK_SAMPLES < last;
        index++
      ) {
        const part = await loadChunk(
          projectId,
          { source: { path, version: "" }, index },
          signal,
        );
        signal.throwIfAborted();
        if (part.kind === "pending")
          throw new Error("Audio is still being prepared. Try again shortly.");
        if (part.kind === "silent")
          throw new Error("The recording has no playable audio.");
        for (
          let i = Math.max(0, first - index * CHUNK_SAMPLES);
          i < part.samples.length && copied < samples.length;
          i++
        )
          samples[copied++] = part.samples[i]! / 32768;
        if (part.samples.length < CHUNK_SAMPLES) break;
      }
      if (!copied)
        throw new Error("The word is past the end of the recording.");
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(volume).connect(context.destination);
      node.onended = () => {
        if (!signal.aborted) stop();
      };
      node.start(0, 0, copied / AUDIO_SAMPLE_RATE);
    } catch (error) {
      if (signal.aborted) return;
      stop();
      onError(error instanceof Error ? error.message : String(error));
    }
  }
  return (
    <button
      className="text-button"
      onClick={() => void listen()}
      data-tip={
        playing
          ? "Stop listening"
          : "Hear this word in the original recording with context"
      }
    >
      {playing ? <Stop size={13} /> : <Play size={13} />}
      {playing ? "Stop" : "Listen"}
    </button>
  );
}
