// Modified by Cutroom to declare continuous audio runs, live mixer controls and saved sounds that
// join a playing mix on window.__hf.
import type { RuntimeColorGradingApi } from "./colorGradingApi";
import type { CompositionLengthSource } from "./compositionLength";
import type { PausedVideoFrameProvider } from "./pausedVideoFrames";
import type { RuntimeSeekOptions } from "./types";

export type AudioRun = {
  owner: HTMLAudioElement;
  followers: ReadonlySet<HTMLMediaElement>;
  end: number;
};

/** Saved sounds for a page that may be playing. Null values remove an attribute. */
export type SoundUpdate = {
  removed: HTMLAudioElement[];
  /** `place` puts the element on the page. */
  added: { element: HTMLAudioElement; place(): void }[];
  changed: { element: HTMLAudioElement; values: Record<string, string | null> }[];
  /** Saved pieces that a playing element goes on through, cut from it with nothing else changed. */
  covered: { element: HTMLAudioElement; values: Record<string, string | null> }[];
  /** The audio run once these apply, when one plays. */
  run: AudioRun | null;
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
  /**
   * Cutroom: takes saved sounds in one step. What plays now is neither stopped nor seeked, so while
   * playing it refuses, changing nothing, unless all of it stays the same for `steadySeconds`. With 0
   * a sound that moved stops at once, so what replaces it should already roll. With null it takes them
   * whatever plays, restarting the mix where the playhead is.
   */
  joinSounds?: (update: SoundUpdate, steadySeconds: number | null) => boolean;
  /** Captures a sound for the mix and plays it unheard until it joins; false when it cannot. */
  rollSound?: (el: HTMLMediaElement) => boolean;
  /** Cutroom: only these sounds of the mix are not heard, until the next call. */
  silenceSounds?: (els: ReadonlySet<HTMLMediaElement>) => void;
  /** Cutroom: lets a rolling sound be heard in the mix before it joins the page, or stops that. */
  hearSound?: (el: HTMLMediaElement, heard: boolean) => void;
  /** Which position in a rolling file is reaching the mixer, including any delay for an early start. */
  soundTime?: (el: HTMLMediaElement) => number;
  /** Lets media play while the transport is paused, out of the runtime's reach; always release. */
  leasePausedMedia?: (el: HTMLMediaElement) => void;
  releasePausedMedia?: (el: HTMLMediaElement) => void;
  /** Cutroom: fades all of the page's sound, heard from page time `at`; false when it cannot. */
  fadePage?: (level: 0 | 1, at: number) => boolean;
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
    /** Cutroom: mutes a group without moving its fader. */
    silence(groupId: string, silent: boolean): void;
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
