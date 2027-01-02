// Modified by Cutroom to infer durations from one page-wide animation snapshot per pass, to seek hidden animations to the microsecond, to keep a finished animation in place when it plays, to drive ::before and ::after animations on their element's clip time, to take over animations a selector starts after discovery, to hold every animation of a clip a backward seek shows again, to keep the time of a cut scene, and to hold every animation until the first seek, however long the page takes to open.
import type { RuntimeDeterministicAdapter } from "../types";
import { swallow } from "../diagnostics";
import { isHtmlElement, isSvgGraphicsElement } from "../domRealm";
import { holdAnimationAt } from "./_holdAnimationAt";

// "" is the element itself.
const PSEUDO_ELEMENTS = ["", "::before", "::after"] as const;
type PseudoElement = (typeof PSEUDO_ELEMENTS)[number];

const HOLD_ATTR = "data-hf-animation-hold";

/**
 * Holds the page's CSS animations at their start until the adapter first seeks them. They run on the
 * page's own clock, and one that ends while a slow page opens leaves getAnimations(), where no seek
 * can reach it. Call it before the body is parsed.
 */
export function holdCssAnimationsUntilFirstSeek(): void {
  const style = document.createElement("style");
  style.setAttribute(HOLD_ATTR, "");
  style.textContent = "*,::before,::after{animation-play-state:paused!important}";
  (document.head ?? document.documentElement).append(style);
}

export function createCssAdapter(params?: {
  resolveStartSeconds?: (element: Element) => number;
}): RuntimeDeterministicAdapter & {
  ownsAnimation: (animation: Animation) => boolean;
  hasEntries: () => boolean;
} {
  let entries: Array<{
    el: HTMLElement | SVGGraphicsElement;
    pseudo: PseudoElement;
    baseDelay: string;
    basePlayState: string;
    cycleSeconds: number;
    delays: number[];
    handles?: Animation[];
  }> = [];
  let entriesByElement = new Map<Element, typeof entries>();
  let held = true;

  const safeGetAnimations = (
    source: Document | Element,
    read = () => source.getAnimations(),
  ): Animation[] => {
    if (typeof source.getAnimations !== "function") return [];
    try {
      return read();
    } catch {
      return [];
    }
  };

  const readLiveAnimations = (
    pageAnimations?: () => Animation[],
    cssOnly = true,
  ): Map<Element, Animation[]> => {
    const byElement = new Map<Element, Animation[]>();
    const canTellCss = cssOnly && typeof CSSAnimation !== "undefined";
    for (const animation of safeGetAnimations(document, pageAnimations)) {
      if (canTellCss && !(animation instanceof CSSAnimation)) continue;
      const effect = animation.effect as KeyframeEffect | null;
      if (!effect?.target) continue;
      const list = byElement.get(effect.target);
      if (list) list.push(animation);
      else byElement.set(effect.target, [animation]);
    }
    return byElement;
  };

  const liveFor = (live: Map<Element, Animation[]>, entry: (typeof entries)[number]) =>
    (live.get(entry.el) ?? []).filter(
      (animation) =>
        ((animation.effect as KeyframeEffect).pseudoElement ?? "") === entry.pseudo,
    );

  // A finished no-fill animation leaves the scan but stays; a write revives a cancelled (idle) one.
  const keepHandles = (known: Animation[] = [], scanned: Animation[] = []): Animation[] => [
    ...scanned,
    ...known.filter((animation) => !scanned.includes(animation) && animation.playState !== "idle"),
  ];

  const resolveEntryStartSeconds = (el: Element): number => {
    if (params?.resolveStartSeconds) return params.resolveStartSeconds(el);
    const clip = el.closest("[data-start]");
    return Number.parseFloat(clip?.getAttribute("data-start") ?? "0") || 0;
  };

  // Computed lists pair by index, repeating the shorter; unlike getAnimations(), they outlive display:none.
  const readAnimationTimes = (style: CSSStyleDeclaration) => {
    const seconds = (list: string | undefined) =>
      (list || "")
        .split(",")
        .map((v) => Number.parseFloat(v) / (v.trim().endsWith("ms") ? 1000 : 1));
    const durations = seconds(style.animationDuration);
    const delays = seconds(style.animationDelay);
    const names = style.animationName.split(",");
    let cycleSeconds = 0;
    names.forEach((name, i) => {
      if (name.trim() === "none") return;
      const cycle = delays[i % delays.length]! + durations[i % durations.length]!;
      if (cycle > cycleSeconds) cycleSeconds = cycle;
    });
    return { cycleSeconds, delays: names.map((_, i) => delays[i % delays.length] || 0) };
  };

  /**
   * End time (seconds, relative to composition start) for one WAAPI
   * animation handle. `endSeconds` is set only when the timing is readable
   * AND finite; `unbounded` is true when a timing was read but its endTime
   * is Infinity/NaN (an infinite iteration count the caller can't
   * auto-infer a duration from) — distinct from "no timing available at
   * all" (both fields absent), which callers should simply skip.
   */
  const inferAnimationEndSeconds = (
    animation: Animation,
    startSeconds: number,
  ): { endSeconds?: number; unbounded?: true } => {
    let timing: ComputedEffectTiming | null = null;
    try {
      timing = animation.effect?.getComputedTiming?.() ?? null;
    } catch (err) {
      swallow("runtime.adapters.css.site5", err);
    }
    if (!timing) return {};
    const endTimeMs = Number(timing.endTime);
    if (!Number.isFinite(endTimeMs)) return { unbounded: true };
    return { endSeconds: startSeconds + endTimeMs / 1000 };
  };

  const playAnimations = (animations: Animation[]) => {
    for (const animation of animations) {
      try {
        // play() rewinds a finished animation to its start, showing its first keyframe
        // until the next seek; the clock alone places it.
        const time = animation.currentTime;
        animation.play();
        if (time !== null && animation.currentTime !== time) animation.currentTime = time;
      } catch (err) {
        // ignore animation edge-cases
        swallow("runtime.adapters.css.site3", err);
      }
    }
  };

  const pauseAnimations = (animations: Animation[]) => {
    for (const animation of animations) {
      try {
        animation.pause();
      } catch (err) {
        // ignore animation edge-cases
        swallow("runtime.adapters.css.site4", err);
      }
    }
  };

  // Inline styles are the element's own; a pseudo-element's animation never reads them.
  const restoreInlineStyles = (entry: (typeof entries)[number]) => {
    if (entry.pseudo) return;
    if (entry.baseDelay) {
      if (entry.el.style.animationDelay !== entry.baseDelay) {
        entry.el.style.animationDelay = entry.baseDelay;
      }
    } else if (entry.el.style.animationDelay) {
      entry.el.style.removeProperty("animation-delay");
    }
    if (entry.basePlayState) {
      if (entry.el.style.animationPlayState !== entry.basePlayState) {
        entry.el.style.animationPlayState = entry.basePlayState;
      }
    } else if (entry.el.style.animationPlayState) {
      entry.el.style.removeProperty("animation-play-state");
    }
  };

  const addEntry = (
    el: HTMLElement | SVGGraphicsElement,
    pseudo: PseudoElement,
    handles?: Animation[],
  ) => {
    const style = window.getComputedStyle(el, pseudo || null);
    if (!style.animationName || style.animationName === "none") return;
    const entry = {
      el,
      pseudo,
      baseDelay: pseudo ? "" : el.style.animationDelay || "",
      basePlayState: pseudo ? "" : el.style.animationPlayState || "",
      ...readAnimationTimes(style),
      handles,
    };
    entries.push(entry);
    const list = entriesByElement.get(el);
    if (list) list.push(entry);
    else entriesByElement.set(el, [entry]);
  };

  // A selector that starts matching mid-composition (a clip that hides, a class a timeline sets)
  // creates its animation after discovery; the page snapshot is the only place it shows up.
  const adoptLateAnimations = (live: Map<Element, Animation[]>) => {
    for (const [target, animations] of live) {
      if (!isHtmlElement(target) && !isSvgGraphicsElement(target)) continue;
      for (const animation of animations) {
        const name = (animation.effect as KeyframeEffect).pseudoElement ?? "";
        const pseudo = PSEUDO_ELEMENTS.find((known) => known === name);
        if (pseudo === undefined) continue;
        if (entriesByElement.get(target)?.some((entry) => entry.pseudo === pseudo)) continue;
        addEntry(target, pseudo);
      }
    }
  };

  const ownsAnimation = (animation: Animation) => {
    if (typeof CSSAnimation === "undefined" || !(animation instanceof CSSAnimation)) return false;
    const effect = animation.effect as KeyframeEffect | null;
    if (!effect?.target) return false;
    const pseudo = effect.pseudoElement ?? "";
    return !!entriesByElement.get(effect.target)?.some((entry) => entry.pseudo === pseudo);
  };

  return {
    name: "css",
    ownsAnimation,
    hasEntries: () => entries.length > 0,
    discover: () => {
      // A fallback seek's inline delay must not be read back as the authored one.
      for (const entry of entries) restoreInlineStyles(entry);
      const known = entriesByElement;
      entries = [];
      entriesByElement = new Map();
      const all = document.querySelectorAll("*");
      for (const rawEl of all) {
        if (!isHtmlElement(rawEl) && !isSvgGraphicsElement(rawEl)) continue;
        // A pseudo-element animates only while its element shows; its computed style lasts.
        for (const pseudo of PSEUDO_ELEMENTS) {
          addEntry(rawEl, pseudo, known.get(rawEl)?.find((old) => old.pseudo === pseudo)?.handles);
        }
      }
    },
    getAnimationCycleEndSeconds: () => {
      let end = 0;
      for (const entry of entries) {
        if (!entry.el.isConnected || entry.cycleSeconds <= 0) continue;
        end = Math.max(end, resolveEntryStartSeconds(entry.el) + entry.cycleSeconds);
      }
      return end > 0 ? end : null;
    },
    getInferredDurationSeconds: (pageAnimations) => {
      // One page-wide snapshot, grouped by target, instead of a getAnimations() per element.
      const live = readLiveAnimations(pageAnimations, false);
      let maxEndSeconds = 0;
      for (const entry of entries) {
        if (!entry.el.isConnected) continue;
        const start = resolveEntryStartSeconds(entry.el);
        for (const animation of liveFor(live, entry)) {
          const result = inferAnimationEndSeconds(animation, start);
          // Unbounded (Infinity/NaN endTime) animations are skipped here —
          // they never contribute to maxEndSeconds. A finite animation
          // elsewhere on the composition still supplies a valid duration
          // signal; only fall through to null when nothing finite was found.
          if (result.endSeconds != null) maxEndSeconds = Math.max(maxEndSeconds, result.endSeconds);
        }
      }
      return maxEndSeconds > 0 ? maxEndSeconds : null;
    },
    seek: (ctx) => {
      const time = Number(ctx.time) || 0;
      const live = readLiveAnimations(ctx.pageAnimations);
      adoptLateAnimations(live);
      // All playState/currentTime reads before any write: each read flushes the style a write dirties.
      const toSeek: Array<{
        entry: (typeof entries)[number];
        localTimeMs: number;
        handlesToUpdate: Array<{ animation: Animation; paused: boolean }>;
      }> = [];
      for (const entry of entries) {
        entry.handles = keepHandles(entry.handles, liveFor(live, entry));
        if (!entry.el.isConnected) continue;
        const start = resolveEntryStartSeconds(entry.el);
        const localTimeMs = Math.max(0, time - start) * 1000;
        if (entry.handles?.length) {
          const handlesToUpdate: Array<{ animation: Animation; paused: boolean }> = [];
          for (const animation of entry.handles) {
            // The hold pauses from CSS; only a pause from script lasts once it is gone.
            const paused = !held && animation.playState === "paused" && !animation.pending;
            const current = Number(animation.currentTime);
            if (!paused || current !== localTimeMs) {
              handlesToUpdate.push({ animation, paused });
            }
          }
          if (
            handlesToUpdate.length > 0 ||
            (!entry.pseudo && entry.el.style.animationDelay !== entry.baseDelay)
          ) {
            toSeek.push({ entry, localTimeMs, handlesToUpdate });
          }
          continue;
        }
        // A hidden element draws no pseudo-element; its animation starts when it shows.
        if (entry.pseudo) continue;
        toSeek.push({ entry, localTimeMs, handlesToUpdate: [] });
      }
      // The delay a hidden clip was left with can start an animation already finished, so the scan
      // misses it. Under its own delay it is listed again.
      const shownAgain = toSeek.filter(
        ({ entry }) =>
          entry.handles?.length &&
          !entry.pseudo &&
          entry.el.style.animationDelay !== entry.baseDelay,
      );
      for (const { entry } of shownAgain) restoreInlineStyles(entry);
      for (const { entry, handlesToUpdate } of shownAgain) {
        for (const animation of safeGetAnimations(entry.el)) {
          if (typeof CSSAnimation !== "undefined" && !(animation instanceof CSSAnimation)) continue;
          if (entry.handles!.includes(animation)) continue;
          entry.handles!.push(animation);
          handlesToUpdate.push({ animation, paused: false });
        }
      }
      for (const { entry, localTimeMs, handlesToUpdate } of toSeek) {
        if (entry.handles?.length) {
          for (const { animation, paused } of handlesToUpdate) {
            holdAnimationAt(
              animation,
              localTimeMs,
              "runtime.adapters.css.site1",
              "runtime.adapters.css.site2",
              paused,
            );
          }
          continue;
        }

        // No live CSSAnimation (no WAAPI, a hidden clip): pause keeps this pose for the next one.
        if (entry.el.style.animationPlayState !== "paused") {
          entry.el.style.animationPlayState = "paused";
        }
        const nextDelay = entry.delays
          .map((delay) => `${Number((delay - localTimeMs / 1000).toFixed(6))}s`)
          .join(", ");
        if (entry.el.style.animationDelay !== nextDelay) {
          entry.el.style.animationDelay = nextDelay;
        }
      }
      if (held) {
        held = false;
        document.querySelectorAll(`style[${HOLD_ATTR}]`).forEach((style) => style.remove());
      }
    },
    pause: (ctx) => {
      const live = readLiveAnimations(ctx?.pageAnimations);
      const toPause: Array<{ entry: (typeof entries)[number]; animations: Animation[] }> = [];
      for (const entry of entries) {
        if (!entry.el.isConnected) continue;
        const animations = keepHandles(entry.handles, liveFor(live, entry));
        entry.handles = animations;
        if (animations.length === 0) continue;
        toPause.push({
          entry,
          animations: animations.filter(
            (animation) => animation.playState !== "paused" || animation.pending,
          ),
        });
      }
      for (const { entry, animations } of toPause) {
        if (animations.length > 0) pauseAnimations(animations);
        restoreInlineStyles(entry);
      }
    },
    play: () => {
      const live = readLiveAnimations();
      for (const entry of entries) {
        if (!entry.el.isConnected) continue;
        restoreInlineStyles(entry);
        playAnimations(liveFor(live, entry));
      }
    },
    revert: () => {
      entries = [];
      entriesByElement = new Map();
    },
  };
}
