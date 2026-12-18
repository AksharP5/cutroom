// Modified by Cutroom to declare continuous audio runs and live mixer controls on window.__hf.
import type { RuntimeColorGradingApi } from "./colorGradingApi";
import type { CompositionLengthSource } from "./compositionLength";
import type { PausedVideoFrameProvider } from "./pausedVideoFrames";
import type { RuntimeSeekOptions } from "./types";

export type AudioRun = {
  owner: HTMLAudioElement;
  followers: ReadonlySet<HTMLMediaElement>;
  end: number;
};

/** Media the engine pre-extracts (BeginFrame Chrome cannot play it). Times in seconds; volume 0-1. */
export interface HfMediaElement {
  elementId: string;
  src: string;
  startTime: number;
  endTime: number;
  mediaOffset?: number;
  volume?: number;
  hasAudio?: boolean;
}

/** One shader transition from @hyperframes/shader-transitions, in seconds; no `shader` means a CSS crossfade. */
export interface HfTransitionMeta {
  time: number;
  duration: number;
  shader?: string;
  ease: string;
  fromScene: string;
  toScene: string;
}

/** The engine reads `duration` and calls `seek(time)`, which must draw that time deterministically. */
export interface HfProtocol {
  colorGrading?: RuntimeColorGradingApi;
  onSwallowed?: (label: string, err: unknown) => void;
  seek?: (timeSeconds: number, options?: RuntimeSeekOptions) => void;
  duration?: number;
  lengthSource?: CompositionLengthSource;
  durationSource?: {
    source: "authored" | "derived" | "unresolved";
    seconds: number | null;
    pendingClips: number;
  };
  /** Where the latest animation's first cycle ends, in seconds (not media or the declared length). */
  animationEnd?: () => number | null;
  /** A clip's span on the composition clock, as the renderer resolves it; end is Infinity for the root. */
  clipWindow?: (el: Element) => { start: number; end: number } | null;
  setAudioRun?: (run: AudioRun | null) => void;
  /** Lets media play while the transport is paused, out of the runtime's reach; always release. */
  leasePausedMedia?: (el: HTMLMediaElement) => void;
  releasePausedMedia?: (el: HTMLMediaElement) => void;
  setPausedVideoFrameProvider?: (provider: PausedVideoFrameProvider | null) => void;
  setLoopStart?: (seconds: number | null) => void;
  redraws?: number;
  draftDraws?: (element: Element, part: "translate" | "size" | "rotate") => boolean;
  audioMeter?: {
    start(): void;
    stop(): void;
    read(): {
      master: { l: number; r: number };
      groups: Record<string, { l: number; r: number }>;
    };
    /** Cutroom: a group's fader, or Main's trim when the id is null. */
    fade(groupId: string | null, gain: number): void;
    /** Cutroom: where automation holds each of these groups' faders now. */
    faders(groupIds: string[]): Record<string, number>;
    /** Cutroom: peaks of clips entering a bus, by their track index. */
    pre(): Record<string, { l: number; r: number }>;
    /** Cutroom: disconnect those taps while the mixer is closed. */
    clearPre(): void;
  };
  /** Setup no adapter sees (meshes, shader compiles): runtime and player wait for every promise here. */
  buildReady?: Record<string, PromiseLike<unknown>>;
  media?: HfMediaElement[];
  transitions?: HfTransitionMeta[];
}

declare global {
  interface Window {
    __hf?: HfProtocol;
  }
}
