import { fileURLToPath } from "node:url";
import {
  compositionDiagnosticsScript,
  compositionScriptSources,
} from "./diagnostics";
import type { DiagnosticWindow } from "./diagnostics";
import type { RampWindow } from "./rampPreview";
import { parse } from "parse5";
import { parseHTML } from "linkedom";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import {
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
} from "@hyperframes/parsers/media-duration";
import type { DefaultTreeAdapterTypes } from "parse5";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { SEEDED_RANDOM_SCRIPT } from "@hyperframes/core/runtime/seeded-random";
import {
  compositionClipLocations,
  compositionDocument,
} from "../timeline/composition";
import type { CompositionScope } from "../timeline/composition";
import { previewTransitionCss } from "../timeline/transitions";
import { TimelineError } from "../../shared/timeline/apply";
import { gradeDefaults, mergeGrade } from "../../shared/timeline/grade";
import { canonicalText } from "../../shared/timeline/schema";
import { SOFTWARE_RENDERER, smpte170mFilter } from "../../shared/videoColour";
import { useFreezeExportSources } from "./freezeSources";
import { servedTiming, snappedPreviewWindow } from "./previewTiming";
import { PREVIEW_FRAME_TIMEOUT } from "../../shared/preview";
import type {
  EarlyPause,
  ExpectedLine,
  ExpectedSound,
  PreviewSound,
  PreviewTiming,
} from "../../shared/preview";
import type { PcmPlan } from "./pcmPreview";
import { safeMediaStyles } from "./rampPreview";
import {
  croppedShadows,
  KEYFRAMES_ATTRIBUTE,
  keyframeStyle,
} from "../timeline/keyframes";
import type { EditFrame } from "../../shared/preview";
import { adjustmentCapture } from "./adjustmentCapture";
import { solidFilter } from "./solidBlurs";
import { structureMarkup } from "./structureMarkup";
import { spanIndex } from "../../shared/timeline/spanIndex";
import type { Fps } from "../../shared/timeline/schema";
import { hostInPointSeconds } from "@hyperframes/core/media-timing";
import {
  HOST_ATTRIBUTES,
  placedKey,
  placedMedia,
  startAtPlayed,
} from "../../shared/timeline/placedMedia";
import { pictureTable } from "../../shared/timeline/pictureSource";
import type { viewerPictures } from "../../shared/timeline/pictureSource";
import type {
  PictureSource,
  PictureTable,
} from "../../shared/timeline/pictureSource";

// The bridge selects pictures with the same module export uses, bundled once for the browser.
const pictureBuild = await Bun.build({
  entrypoints: [
    fileURLToPath(new URL("./previewPictures.ts", import.meta.url)),
  ],
  target: "browser",
  format: "iife",
  minify: true,
});
if (!pictureBuild.success)
  throw new AggregateError(
    pictureBuild.logs,
    "The preview's picture selection did not build.",
  );
const pictureScript = await pictureBuild.outputs[0]!.text();
if (/<\/script|<!--/i.test(pictureScript))
  throw new Error("The preview's picture selection cannot be inlined.");
const PICTURES = `(() => { const key = Symbol.for("cutroom.viewerPictures"); const value = Reflect.get(globalThis, key); Reflect.deleteProperty(globalThis, key); return value; })()`;

type AudioRun = {
  owner: HTMLAudioElement;
  followers: ReadonlySet<HTMLMediaElement>;
  end: number;
};

interface PreviewWindow extends DiagnosticWindow {
  /** HyperFrames' codec facts for the project's media, by root-relative path. */
  __HF_MEDIA_CODEC_MAP__?: Record<string, { browserHostile?: boolean }>;
  CSSNumericValue: {
    parse(value: string): {
      toSum(): { values: Iterable<{ unit: string; value: number }> };
    };
  };
  gsap?: {
    ticker?: { tick?: () => void };
    getProperty(element: Element, property: string): unknown;
    getTweensOf?(target: Element): {
      progress(): number;
      vars: Record<string, unknown> & { startAt?: Record<string, unknown> };
    }[];
  };
  __hf?: Window["__hf"] & {
    /** Fades all of the page's sound, heard from page time `at`; false when it cannot. */
    fadePage?: (level: 0 | 1, at: number) => boolean;
    /** The runtime's resolved window of a clip, in composition seconds. */
    clipWindow?: (element: Element) => { start: number; end: number } | null;
    setAudioRun?: (run: AudioRun | null) => void;
    /** Captures a sound for the mix and plays it unheard until it joins. */
    rollSound?: (element: HTMLAudioElement) => boolean;
    /** Only these sounds of the mix are not heard, until the next call. */
    silenceSounds?: (elements: ReadonlySet<HTMLAudioElement>) => void;
    /** Lets a rolling sound be heard in the mix before it joins, or stops that. */
    hearSound?: (element: HTMLAudioElement, heard: boolean) => void;
    soundTime?: (element: HTMLAudioElement) => number;
    joinSounds?: (
      update: {
        removed: HTMLAudioElement[];
        added: { element: HTMLAudioElement; place(): void }[];
        changed: {
          element: HTMLAudioElement;
          values: Record<string, string | null>;
        }[];
        covered: {
          element: HTMLAudioElement;
          values: Record<string, string | null>;
        }[];
        run: AudioRun | null;
      },
      steadySeconds: number | null,
    ) => boolean;
    audioMeter?: {
      start(): void;
      stop(): void;
      read(): {
        master: { l: number; r: number };
        groups: Record<string, { l: number; r: number }>;
      };
      /** Cutroom's adapter: a group's fader, or Main's trim when the id is null. */
      fade(id: string | null, gain: number): void;
      /** Mutes a group without moving its fader. */
      silence(id: string, silent: boolean): void;
      /** Where automation holds each of these groups' faders now. */
      faders(ids: string[]): Record<string, number>;
      /** Peaks of clips entering a bus, by their track index. */
      pre(): Record<string, { l: number; r: number }>;
      /** Disconnect those taps while the mixer is closed. */
      clearPre(): void;
    };
    /** HyperFrames' colour grading: graded pictures, and a compare that shows their source. */
    colorGrading?: {
      isGraded(target: Element): boolean;
      setGrading(target: Element, grade: null): boolean;
      setCompare(
        target: Element,
        compare: {
          enabled: boolean;
          position: number;
          softness: number;
          lineWidth: number;
        },
      ): boolean;
      refresh(clip?: Element): number;
      redraw(): void;
      waitForActiveLuts(): Promise<number>;
    };
  };
  __cutroomParkedMedia?: ReadonlyMap<HTMLMediaElement, unknown>;
  __cutroomEditMedia?: ReadonlyMap<HTMLMediaElement, unknown>;
  __cutroomCapturedPictures?: ReadonlyMap<Element, HTMLCanvasElement>;
  __cutroomPlayedColours?: (
    video: HTMLVideoElement,
  ) => HTMLCanvasElement | null;
  __cutroomRefreshAudition?: () => void;
  __cutroomAuditionResident?: (
    media: HTMLMediaElement,
    needed: boolean,
  ) => boolean;
  __cutroomShowAudition?: (
    video: HTMLVideoElement,
    show: () => boolean,
    current: () => boolean,
  ) => void;
  __player?: {
    play(): void;
    pause(): void;
    seek(
      time: number,
      options?: { keepPlaying: boolean },
    ): void | Promise<void>;
    renderSeek(time: number): void;
    getTime(): number;
    isPlaying(): boolean;
  };
  __cutroomSeekFrame?: (time: number) => Promise<void>;
  /** Lays the page out at a time without waiting for its videos. Draw nothing from it. */
  __cutroomLayOutFrame?: (time: number) => Promise<void>;
  /** Replaced each time the runtime lays out the composition's clips again. */
  __clipManifest?: unknown;
  __hfForceTimelineRebind?: () => void;
  __hfDiscoverAdapters?: () => void;
  __hfApplyPositionEdit?: (element: HTMLElement) => void;
  /** Swaps changed scenes in from a document of their parts and its scene manifest. */
  __hfSwapScenes?: (html: string) => Promise<void>;
  /** Without `videoFrames`, it settles everything except native video decodes. */
  __hfWaitForSeekCompletion?: (options?: {
    videoFrames?: boolean;
  }) => Promise<void>;
}

type LiveClip = Pick<
  PreviewTiming["clips"][number],
  "id" | "slot" | "body" | "space" | "follows"
>;

/**
 * How a loaded document becomes a saved one in place, or why it must reload. Both lists
 * come from the server. Clips that stay keep their place, their other attributes and their
 * order. A clip that changed otherwise is removed and added again. Removed clips leave
 * with the whitespace they own; each added clip goes next to a neighbour that stays, or
 * that was added before it, in its gap. A gap with no clip that stays reloads, unless the
 * server proved the element it follows: the first clip added there goes right after it.
 * Runs inside the preview too, so it uses nothing outside itself.
 */
export function liveUpdatePlan(
  current: readonly LiveClip[],
  next: readonly LiveClip[],
):
  | {
      remove: string[];
      insert: { id: string; after: string | null; before: string | null }[];
    }
  | { refuse: string } {
  const before = new Map(current.map((clip) => [clip.id, clip]));
  const listed = new Set(next.map((clip) => clip.id));
  if (before.size !== current.length || listed.size !== next.length)
    return { refuse: "The preview clips are ambiguous." };
  const stays = (clip: LiveClip) => {
    const old = before.get(clip.id);
    return (
      !!old &&
      old.slot === clip.slot &&
      old.body === clip.body &&
      old.space === clip.space
    );
  };
  const kept = new Set(next.filter(stays).map((clip) => clip.id));
  const removed = current.filter((clip) => !kept.has(clip.id));
  const added = next.filter((clip) => !kept.has(clip.id));
  if ([...removed, ...added].some((clip) => clip.slot === null))
    return { refuse: "This clip is part of the document's structure." };
  const retained = next.filter((clip) => kept.has(clip.id));
  if (
    current
      .filter((clip) => kept.has(clip.id))
      .some((clip, index) => clip.id !== retained[index]!.id)
  )
    return { refuse: "The clips changed order." };
  const firstInGap = new Map<string | null, number>();
  for (const [index, clip] of next.entries())
    if (kept.has(clip.id) && !firstInGap.has(clip.slot))
      firstInGap.set(clip.slot, index);
  const after: { id: string; after: string; before: null }[] = [];
  const ahead: { id: string; after: null; before: string }[] = [];
  for (const [index, clip] of next.entries()) {
    if (kept.has(clip.id)) continue;
    const first = firstInGap.get(clip.slot);
    if (first === undefined) {
      if (!clip.follows || before.has(clip.follows) || listed.has(clip.follows))
        return { refuse: "Added clips need a fresh document." };
      firstInGap.set(clip.slot, index);
      after.push({ id: clip.id, after: clip.follows, before: null });
      continue;
    }
    // Clips in one gap are adjacent, so the neighbour in the list is the one in the page.
    if (index > first)
      after.push({ id: clip.id, after: next[index - 1]!.id, before: null });
    else ahead.push({ id: clip.id, after: null, before: next[index + 1]!.id });
  }
  // After a neighbour in list order; before one in reverse, so each anchor exists.
  return {
    remove: removed.map((clip) => clip.id),
    insert: [...after, ...ahead.reverse()],
  };
}

/** The editor's offline sign, as `--clip-offline-body`, `--text-primary` and `--text-secondary` in tokens.css. */
export const OFFLINE_SIGN = {
  body: "#141414",
  edge: "#ededed",
  words: "#ededed",
  name: "#b8b8b8",
};

/** Runs inside the opaque preview. The only commands affect its own picture and playback. */
function installPreviewBridge(
  plan: typeof liveUpdatePlan,
  merge: typeof mergeGrade,
  gradeFields: typeof gradeDefaults,
  structure: typeof structureMarkup,
  /** Export's picture rule, from the bundled `pictureSource` module. */
  pictures: typeof viewerPictures,
  createAdjustmentCapture: (() => ReturnType<typeof adjustmentCapture>) | null,
  /**
   * The pinned runtime's playback-rate bounds, so the bridge clamps rates as it does, and one
   * gain stage's ceiling, which a fader set in place must stay under.
   */
  [minRate, maxRate, maxGain]: [number, number, number],
  softwareRenderer: RegExp,
  canvasColourFilter: string,
  texts: [string, string[]][],
  initialTiming:
    | (Pick<
        PreviewTiming,
        | "structure"
        | "revision"
        | "titleStyle"
        | "trackStyle"
        | "regionStyle"
        | "duration"
        | "scenes"
      > & {
        clips: (LiveClip & {
          titleAttributes: string[] | null;
          animated: boolean;
        })[];
      })
    | null,
  audioPending: boolean,
  rampWindows: RampWindow[],
  /** Every placed video of this document, to select its resting picture as export does. */
  initialPictures: PictureTable | null,
  frameTimeoutMessage: string,
  /** Whether this document was served for a frame capture rather than the viewer. */
  capturePage: boolean,
  canReplaceAudio: boolean,
  /** The colours of the editor's offline sign, from its design tokens. */
  offlineSign: typeof OFFLINE_SIGN,
) {
  // A page given its own process also gains shared memory, which project code must not see on
  // some previews and not others, nor in an export. A Permissions-Policy does not withhold it.
  if (crossOriginIsolated) {
    Object.defineProperty(globalThis, "crossOriginIsolated", { value: false });
    Reflect.deleteProperty(globalThis, "SharedArrayBuffer");
    Reflect.deleteProperty(
      Performance.prototype,
      "measureUserAgentSpecificMemory",
    );
  }
  const adjustment = createAdjustmentCapture?.();
  const adjustmentState = adjustment && { adjustment: true };
  const rampFiles = new Map(
    rampWindows.map(([src, duration, onDemand]) => [
      src,
      { duration, onDemand },
    ]),
  );
  const animatedTitles = new Set<string>();
  const titleAnimations = new Map<string, Set<Animation>>();
  let timingRevision = initialTiming?.revision;
  let timingStructure = initialTiming?.structure;
  let timingScenes = initialTiming?.scenes ?? {};
  let titleStyle = initialTiming?.titleStyle;
  let trackStyle = initialTiming?.trackStyle;
  let regionStyle = initialTiming?.regionStyle;
  // The clips and length of the document as last confirmed; edits can add and remove clips.
  let liveClips = initialTiming?.clips ?? [];
  /**
   * Media this document removed, by clip id and the hash of its other attributes. Undo and
   * turning a clip back on add the same clip again; reusing its element keeps the media it
   * already loaded, where a new element would load it from scratch.
   */
  const removedMedia = new Map<string, HTMLMediaElement>();
  let updatingTiming = false;
  /** The moves of the playhead that arrived during a timing update, which finishes first. */
  let heldMoves: MessageEvent<unknown>[] | null = null;
  let confirmedStructure: string | null = null;
  // The bridge runs inside the page, so it names HyperFrames' attributes itself.
  const GRADE_ATTRIBUTE = "data-color-grading";
  /** HyperFrames paints the next video behind a mask before its cut; it does not show yet. */
  const isShown = (element: Element, options: CheckVisibilityOptions) =>
    !element.hasAttribute("data-hf-paints-early") &&
    element.checkVisibility(options);
  /**
   * The saved `data-color-grading` of each clip with a grade draft showing. HyperFrames' runtime
   * watches the attribute and redraws the clip; the structure comparison reads the saved value.
   */
  const gradeSaved = new Map<Element, string | null>();
  /** The saved words of each text clip whose field is being typed in. */
  const savedWords = new Map<Element, ChildNode[]>();
  // Attribute writes made by the pinned runtime for a parent seek or playback may change
  // visibility. Remember their exact before/after values without cloning per frame. The
  // runtime can apply a seek after its images decode, so the record runs until it settles.
  // An outside write before or after that must still fail the DOM comparison.
  const seekAttributes = new Map<
    Element,
    Map<string, { before: string | null; after: string | null }>
  >();
  let seekDiverged = false;
  let seekGeneration = 0;
  let recording = false;
  const recordSeek = (records: MutationRecord[]) => {
    const seen = new Map<Element, Set<string>>();
    for (const record of records) {
      const element = record.target;
      const name = record.attributeName;
      if (!(element instanceof Element) || !name) continue;
      // Decoded-frame handoff flags and canvases can finish asynchronously and are
      // already excluded from the divergence comparison below.
      if (
        (element === document.documentElement &&
          (name === "data-hf-preview-seek-hold" ||
            name === "data-cutroom-media-corrections")) ||
        (element.tagName === "VIDEO" &&
          (name === "data-cutroom-held" ||
            name === "data-cutroom-flow" ||
            name === "data-cutroom-sd")) ||
        name === "data-cutroom-offline" ||
        name === "data-hf-upcoming" ||
        (element instanceof HTMLMediaElement && name === "preload") ||
        element.matches(
          "[data-cutroom-video-hold], [data-cutroom-edit-frame], [data-hf-color-grading-canvas]",
        ) ||
        (element.matches("hf-audio-group[data-cutroom-track]") &&
          name === "data-volume")
      )
        continue;
      const names = seen.get(element) ?? new Set<string>();
      if (names.has(name)) continue;
      names.add(name);
      seen.set(element, names);
      // Only a scene's place is compared.
      if (element.closest("[data-hf-scene]")) continue;
      const attributes =
        seekAttributes.get(element) ??
        new Map<string, { before: string | null; after: string | null }>();
      const prior = attributes.get(name);
      if (prior && prior.after !== record.oldValue) seekDiverged = true;
      attributes.set(name, {
        before: prior ? prior.before : record.oldValue,
        after: element.getAttribute(name),
      });
      seekAttributes.set(element, attributes);
    }
  };
  // Records delivered after a seek returns reach the callback; the rest are taken directly.
  const seekMutations = new MutationObserver(recordSeek);
  const flushSeek = () => recordSeek(seekMutations.takeRecords());
  /** Ends the current record, so the bridge's own writes that follow are not the seek's. */
  const stopRecording = () => {
    flushSeek();
    seekMutations.disconnect();
    recording = false;
    seekGeneration += 1;
  };
  /** Starts recording the runtime's writes, for a seek or for playback. */
  const recordRuntime = () => {
    if (!initialTiming || confirmedStructure === null) return null;
    seekMutations.observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeOldValue: true,
    });
    recording = true;
    return ++seekGeneration;
  };
  /** Resolves once scenes have drawn the last seek. The viewer reports one that fails and shows the rest. */
  const scenesDrawn: typeof win.__hfWaitForSeekCompletion = async (options) => {
    const drawn = win.__hfWaitForSeekCompletion?.(options);
    await (capturePage ? drawn : drawn?.catch(reportError));
  };
  /** Ends the record once the runtime has drawn the frame it is settling on. */
  const settleRecording = (generation: number) => {
    // The runtime keeps the old clips visible until the new ones have decoded a frame.
    const settled = win.__hfWaitForSeekCompletion?.();
    if (!settled) {
      if (generation === seekGeneration) stopRecording();
      return;
    }
    void settled
      .catch(() => {})
      .then(() => new Promise((resolve) => requestAnimationFrame(resolve)))
      .then(() => {
        if (generation === seekGeneration) stopRecording();
      });
  };
  /** Resolves once the runtime has laid out its clips again since it published `manifest`. */
  const layoutPass = (manifest: unknown) =>
    new Promise<void>((resolve, reject) => {
      const deadline = performance.now() + 1000;
      const check = () => {
        if (retired) reject(new Error("The preview document was retired."));
        else if (win.__clipManifest !== manifest) resolve();
        else if (performance.now() > deadline)
          reject(new Error("The runtime did not lay out the added clips."));
        else requestAnimationFrame(check);
      };
      check();
    });
  const seekRuntime = (time: number) => {
    // A seek must not take a second still of a video the bridge already holds.
    for (const { canvas } of holds.values())
      canvas.removeAttribute("data-cutroom-settled-hold");
    const generation = recordRuntime();
    try {
      const pending = win.__player?.seek(time);
      // A seek cancels Play unless the runtime ignores it at a pending native start's own time.
      if (playRequested && (pending || !runtimeHold())) {
        playRequested = false;
        syncAudioResidency();
      }
    } finally {
      if (generation !== null) {
        flushSeek();
        settleRecording(generation);
      }
    }
  };
  const sceneManifest = (next: Record<string, string>) => {
    const meta = document.querySelector('meta[name="hf-scene-parts"]');
    const live: unknown = JSON.parse(meta?.getAttribute("content") ?? "null");
    if (
      !meta ||
      !live ||
      typeof live !== "object" ||
      !("scenes" in live) ||
      !live.scenes ||
      typeof live.scenes !== "object"
    )
      throw new Error("The preview scenes cannot be swapped.");
    return {
      meta,
      scenes: live.scenes,
      content: JSON.stringify({ ...live, scenes: { ...live.scenes, ...next } }),
    };
  };
  /** Faders a saved gain sets in place: Cutroom's track buses and buses without automation. */
  const FADERS =
    "hf-audio-group[id]:is([data-cutroom-track], :not([data-automation]))";
  /** Matches `trackGainPreview`: a bus's level must be within one gain stage, +12 dB. */
  const isFader = (element: Element) => {
    if (!element.matches(FADERS)) return false;
    if (element.hasAttribute("data-cutroom-track")) return true;
    const level = Number(element.getAttribute("data-volume") ?? 1);
    return level >= 0 && level <= maxGain;
  };
  const faders = (root: ParentNode) =>
    [...root.querySelectorAll(FADERS)].filter(isFader);
  const liveStructure = () => {
    flushSeek();
    if (seekDiverged)
      throw new Error("The live preview changed between seeks.");
    for (const element of gradeSaved.keys())
      if (!element.isConnected) gradeSaved.delete(element);
    for (const [element, attributes] of seekAttributes) {
      // An edit removed it; nothing of it remains to compare.
      if (!element.isConnected) {
        seekAttributes.delete(element);
        continue;
      }
      for (const [name, { after }] of attributes)
        if (element.getAttribute(name) !== after)
          throw new Error(`The live preview attribute ${name} changed.`);
    }
    // The runtime marks clips it loads ahead whenever it likes; a mark is never an edit.
    const seeks = new Map(seekAttributes);
    for (const marked of document.querySelectorAll("[data-hf-upcoming]"))
      seeks.set(
        marked,
        new Map(seeks.get(marked)).set("data-hf-upcoming", {
          before: null,
          after: null,
        }),
      );
    // A run's owner plays a stand-in for the file it names.
    if (audioRun)
      seeks.set(
        audioRun.owner,
        new Map(seeks.get(audioRun.owner)).set("src", {
          before: audioRun.src,
          after: null,
        }),
      );
    // Words being typed and looks being tried are not saved, so the comparison reads the saved ones.
    const typed = [...savedWords].map(([element, saved]) => {
      const nodes = [...element.childNodes];
      element.replaceChildren(...saved);
      return () => element.replaceChildren(...nodes);
    });
    for (const [element, look] of [...lookDrafts]) {
      const style = element.getAttribute("style");
      liftLook(element);
      typed.push(() => {
        restoreStyle(element, style);
        lookDrafts.set(element, look);
      });
    }
    try {
      return structure(document.documentElement, {
        omit: lookStandIn,
        grades: gradeSaved,
        seeks,
        gradeAttribute: GRADE_ATTRIBUTE,
        maxGain,
      });
    } finally {
      for (const show of typed) show();
    }
  };
  const sourceTexts = new Map(texts);
  const titleNodes = (element: Element) =>
    [...element.childNodes].map((node) =>
      node.nodeType === Node.TEXT_NODE
        ? (node.nodeValue ?? "")
        : {
            br:
              node instanceof Element ? node.getAttribute("data-hf-id") : null,
          },
    );
  const canonicalWords = (text: string) =>
    text
      .split(/\r\n?|\n/)
      .map((line) => line.replace(/[\t\f ]+/g, " ").replace(/^ | $/g, ""))
      .join("\n")
      .replace(/^\n+|\n+$/g, "");
  /** Validates a transform style message from the editor: each longhand is a string or null. */
  const transformCss = (value: unknown): TransformCss | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const css: TransformCss = { scale: null, rotate: null, "clip-path": null };
    for (const property of ["scale", "rotate", "clip-path"] as const) {
      const item: unknown = Reflect.get(value, property);
      if (item !== null && typeof item !== "string") return undefined;
      css[property] = item;
    }
    const filter: unknown = Reflect.get(value, "filter");
    if (filter === null || typeof filter === "string") css.filter = filter;
    return css;
  };
  const clipElement = (id: string) =>
    document.querySelector(`[data-hf-cutroom-clip-id="${CSS.escape(id)}"]`);
  const ownerOf = (element: Element) =>
    element
      .closest("[data-hf-cutroom-clip-id]")
      ?.getAttribute("data-hf-cutroom-clip-id") ?? "cutroom-composition";
  const partElement = (clipId: string, part: string) =>
    [
      ...document.querySelectorAll(
        `[data-hf-cutroom-part="${CSS.escape(part)}"]`,
      ),
    ].find((element) => ownerOf(element) === clipId) ?? null;
  /**
   * The elements a scene's file holds, in its order, whether a clip plays it or it is open on its
   * own. What scripts add later has no stamp.
   */
  const sceneElements = (host: Element) => {
    const inside = [...host.querySelectorAll("[data-hf-id]")];
    return host.hasAttribute("data-hf-cutroom-clip-id")
      ? inside
      : [host, ...inside];
  };
  /**
   * The look is lifted out of clips, so it has no clip marker. Before the first look is saved, its
   * draft grades a stand-in layer above every track that the saved document replaces.
   */
  let lookStandIn: HTMLElement | null = null;
  /** Caption lines of a saved edit shown over this page's own until it takes that edit. */
  const captionLines = new Set<Element>();
  const captionLineSheet = new CSSStyleSheet();
  captionLineSheet.replaceSync(
    ".caption-stage:has(> [data-cutroom-caption-line]) > :not([data-cutroom-caption-line]){visibility:hidden!important}",
  );
  const gradeElement = (clipId: string, create = false) => {
    if (clipId !== "cutroom-look") return clipElement(clipId);
    const look = document.querySelector("[data-cutroom-look]");
    const root = document.querySelector("[data-composition-id]");
    if (look || !create || !root) return look;
    const tracks = [...root.querySelectorAll("[data-track-index]")].map(
      (element) => Number(element.getAttribute("data-track-index")) || 0,
    );
    lookStandIn = document.createElement("div");
    for (const [name, value] of [
      ["data-cutroom-adjustment", ""],
      ["data-cutroom-look", ""],
      ["data-start", "0"],
      ["data-duration", root.getAttribute("data-duration") ?? "0"],
      ["data-track-index", String(Math.max(-1, ...tracks) + 1)],
    ])
      lookStandIn.setAttribute(name, value);
    lookStandIn.style.cssText = "position:absolute;inset:0;pointer-events:none";
    root.append(lookStandIn);
    return lookStandIn;
  };
  /** Resolves every fader in this document, or null when the set differs. */
  const trackGains = (gains: unknown) => {
    if (!Array.isArray(gains)) return null;
    const changes: { element: Element; volume: string }[] = [];
    for (const gain of gains) {
      if (
        !gain ||
        typeof gain !== "object" ||
        !("id" in gain) ||
        typeof gain.id !== "string" ||
        !("volume" in gain) ||
        typeof gain.volume !== "number" ||
        !Number.isFinite(gain.volume) ||
        gain.volume < 0
      )
        return null;
      const element = document.getElementById(gain.id);
      if (!element || !isFader(element)) return null;
      changes.push({ element, volume: String(gain.volume) });
    }
    return new Set(changes.map(({ element }) => element)).size ===
      faders(document).length
      ? changes
      : null;
  };
  const win = window as PreviewWindow;
  // Finished entrance effects disappear from getAnimations(), but the pinned runtime
  // can still retain their handles. Collect them before the parent's first seek.
  const rememberTitleAnimations = (pageAnimations?: Animation[]) => {
    if (
      !initialTiming ||
      !win.__player ||
      !liveClips.some((clip) => clip.titleAttributes)
    )
      return;
    const byTarget = new Map<Element, Animation[]>();
    for (const animation of pageAnimations ?? document.getAnimations()) {
      const effect = animation.effect;
      // Match Element.getAnimations() without its per-element style flush.
      if (
        !(effect instanceof KeyframeEffect) ||
        !effect.target ||
        effect.pseudoElement
      )
        continue;
      const animations = byTarget.get(effect.target);
      if (animations) animations.push(animation);
      else byTarget.set(effect.target, [animation]);
    }
    for (const clip of liveClips) {
      if (!clip.titleAttributes) continue;
      const element = clipElement(clip.id);
      if (!element) continue;
      const handles = titleAnimations.get(clip.id) ?? new Set<Animation>();
      for (const animation of byTarget.get(element) ?? [])
        handles.add(animation);
      titleAnimations.set(clip.id, handles);
    }
  };
  const positions = new Map<
    HTMLElement | SVGElement,
    { translate: string; priority: string; base: string; x: number; y: number }
  >();
  let positionFrame = 0;
  type PositionDraft = { clipId: string; x: number | null; y: number | null };
  /** The clips of the last move, drawn together. */
  let positionDraft: PositionDraft[] = [];
  const positionOf = (data: unknown): PositionDraft | null => {
    if (typeof data !== "object" || data === null) return null;
    if (!("clipId" in data) || typeof data.clipId !== "string") return null;
    if (!("x" in data) || !("y" in data)) return null;
    const { clipId, x, y } = data;
    if (x !== null && !(typeof x === "number" && Number.isFinite(x)))
      return null;
    if (y !== null && !(typeof y === "number" && Number.isFinite(y)))
      return null;
    return { clipId, x, y };
  };
  const splitTranslate = (value: string) => {
    const parts: string[] = [];
    let depth = 0;
    let part = "";
    for (const char of value) {
      if (char === "(") depth++;
      if (char === ")") depth--;
      if (/\s/.test(char) && depth === 0) {
        if (part) parts.push(part);
        part = "";
      } else part += char;
    }
    if (part) parts.push(part);
    return parts;
  };
  const writePositions = () => {
    positionFrame = 0;
    if (!positionDraft.length) return;
    for (const draft of positionDraft) writePosition(draft);
    scheduleBox();
    clearTimeout(observationTimer);
    if (observedClip)
      observationTimer = window.setTimeout(scheduleObservation, 350);
  };
  const writePosition = (draft: PositionDraft) => {
    const element = clipElement(draft.clipId);
    if (!(element instanceof HTMLElement || element instanceof SVGElement))
      return;
    let original = positions.get(element);
    if (!original) {
      win.gsap?.getProperty(element, "x");
      const number = (name: string) =>
        Number.parseFloat(element.getAttribute(name) ?? "0") || 0;
      original = {
        translate: element.style.getPropertyValue("translate"),
        priority: element.style.getPropertyPriority("translate"),
        base: getComputedStyle(element).translate,
        x: element.hasAttribute("data-hf-edit-base-x")
          ? number("data-x") - number("data-hf-edit-base-x")
          : 0,
        y: element.hasAttribute("data-hf-edit-base-y")
          ? number("data-y") - number("data-hf-edit-base-y")
          : 0,
      };
      positions.set(element, original);
    }
    let translate = original.translate;
    if (draft.x !== null && draft.y !== null) {
      const parts = splitTranslate(
        original.base === "none" ? "" : original.base,
      );
      translate = `calc(${parts[0] ?? "0px"} + ${draft.x - original.x}px) calc(${parts[1] ?? "0px"} + ${draft.y - original.y}px)${parts[2] ? ` ${parts[2]}` : ""}`;
    }
    // The parked video is represented by its held canvas. Both share the same style.
    element.style.setProperty("translate", translate, original.priority);
    if (element instanceof HTMLVideoElement)
      holds
        .get(element)
        ?.canvas.style.setProperty("translate", translate, original.priority);
    if (draft.x === null) positions.delete(element);
  };
  /** A clip with a shadow drafts its filter too, which draws the crop ahead of the shadow. */
  type TransformCss = Record<
    "scale" | "rotate" | "clip-path",
    string | null
  > & {
    filter?: string | null;
  };
  const transformProperties = [
    "scale",
    "rotate",
    "clip-path",
    "filter",
  ] as const;
  const transforms = new Map<
    HTMLElement | SVGElement,
    Record<keyof TransformCss, { value: string; priority: string }>
  >();
  let transformFrame = 0;
  let transformDraft: {
    clipId: string;
    style: TransformCss | null;
    /** The same draft relative to the saved values, which GSAP folded into its transform. */
    onGsap: TransformCss;
  } | null = null;
  const setTransform = (
    element: HTMLElement | SVGElement,
    property: keyof TransformCss,
    value: string,
    priority: string,
  ) => {
    // The parked video is represented by its held canvas. Both share the same style.
    for (const target of [
      element,
      element instanceof HTMLVideoElement ? holds.get(element)?.canvas : null,
    ])
      if (value) target?.style.setProperty(property, value, priority);
      else target?.style.removeProperty(property);
  };
  const restoreTransform = (element: HTMLElement | SVGElement) => {
    const original = transforms.get(element);
    if (!original) return;
    for (const property of transformProperties)
      setTransform(
        element,
        property,
        original[property].value,
        original[property].priority,
      );
    transforms.delete(element);
  };
  const writeTransform = () => {
    transformFrame = 0;
    const draft = transformDraft;
    if (!draft) return;
    const element = clipElement(draft.clipId);
    if (!(element instanceof HTMLElement || element instanceof SVGElement))
      return;
    if (!draft.style) restoreTransform(element);
    else {
      let original = transforms.get(element);
      if (!original) {
        // Parse now, as Position drafts do, so GSAP folds only the saved values into its
        // transform and never a draft. It leaves each longhand at "none".
        win.gsap?.getProperty(element, "x");
        original = {
          scale: { value: "", priority: "" },
          rotate: { value: "", priority: "" },
          "clip-path": { value: "", priority: "" },
          filter: { value: "", priority: "" },
        };
        for (const property of transformProperties)
          original[property] = {
            value: element.style.getPropertyValue(property),
            priority: element.style.getPropertyPriority(property),
          };
        transforms.set(element, original);
      }
      for (const property of transformProperties) {
        if (draft.style[property] === undefined) continue;
        const folded =
          "_gsap" in element && (property === "scale" || property === "rotate");
        setTransform(
          element,
          property,
          (folded ? draft.onGsap[property] : draft.style[property]) ??
            (folded ? "none" : ""),
          original[property].priority,
        );
      }
    }
    scheduleBox();
    clearTimeout(observationTimer);
    if (observedClip)
      observationTimer = window.setTimeout(scheduleObservation, 350);
  };
  /**
   * A keyframed property's draft. Its animation draws over inline styles, so the draft is written
   * as important, which outranks animations, and GSAP never parses the clip to fold it.
   */
  const keyframeProperties = [
    "translate",
    "scale",
    "rotate",
    "clip-path",
    "filter",
    "opacity",
  ] as const;
  const keyframeOriginals = new Map<
    HTMLElement | SVGElement,
    Map<string, { value: string; priority: string }>
  >();
  const writeKeyframe = (clipId: string, style: Map<string, string> | null) => {
    const element = clipElement(clipId);
    if (!(element instanceof HTMLElement || element instanceof SVGElement))
      return;
    const original = keyframeOriginals.get(element) ?? new Map();
    keyframeOriginals.set(element, original);
    for (const property of style?.keys() ?? [])
      if (!original.has(property))
        original.set(property, {
          value: element.style.getPropertyValue(property),
          priority: element.style.getPropertyPriority(property),
        });
    for (const [property, saved] of original) {
      const value = style?.get(property);
      for (const target of [
        element,
        element instanceof HTMLVideoElement ? holds.get(element)?.canvas : null,
      ]) {
        if (value !== undefined)
          target?.style.setProperty(property, value, "important");
        else if (saved.value)
          target?.style.setProperty(property, saved.value, saved.priority);
        else target?.style.removeProperty(property);
      }
    }
    if (!style) keyframeOriginals.delete(element);
    scheduleBox();
  };
  /** Each clip or part whose look is being drafted, with its inline style before and since. */
  const lookDrafts = new Map<
    Element,
    {
      saved: string | null;
      drafted: string | null;
      properties: Map<string, { value: string; priority: string }>;
    }
  >();
  /** A parked video is represented by its held canvas, which copies the video's computed look. */
  const copyLook = (
    element: HTMLElement | SVGElement,
    properties: Iterable<string>,
  ) => {
    const canvas =
      element instanceof HTMLVideoElement && holds.get(element)?.canvas;
    if (!canvas) return;
    const style = getComputedStyle(element);
    for (const property of properties)
      canvas.style.setProperty(property, style.getPropertyValue(property));
  };
  /** Puts back the look an element had before its draft. */
  const liftLook = (element: Element) => {
    if (!(element instanceof HTMLElement || element instanceof SVGElement))
      return;
    const look = lookDrafts.get(element);
    if (!look) return;
    lookDrafts.delete(element);
    // The runtime can place or animate the clip while a draft shows; those declarations stay.
    if (element.getAttribute("style") === look.drafted)
      restoreStyle(element, look.saved);
    else
      for (const [property, { value, priority }] of look.properties)
        if (value) element.style.setProperty(property, value, priority);
        else element.style.removeProperty(property);
    copyLook(element, look.properties.keys());
  };
  const writeLook = (
    clipId: string,
    partId: string | null,
    style: Map<string, string | null> | null,
  ) => {
    const element =
      partId === null ? clipElement(clipId) : partElement(clipId, partId);
    if (!(element instanceof HTMLElement || element instanceof SVGElement))
      return;
    liftLook(element);
    if (style) {
      const properties = new Map(
        [...style].flatMap(([property, value]) => {
          cssProbe.cssText = "";
          cssProbe.setProperty(property, value || "inherit");
          return [property, ...cssProbe].map(
            (name) =>
              [
                name,
                {
                  value: element.style.getPropertyValue(name),
                  priority: element.style.getPropertyPriority(name),
                },
              ] as const,
          );
        }),
      );
      cssProbe.cssText = "";
      const saved = element.getAttribute("style");
      for (const [property, value] of style)
        element.style.setProperty(property, value);
      lookDrafts.set(element, {
        saved,
        drafted: element.getAttribute("style"),
        properties,
      });
      copyLook(element, properties.keys());
    }
    scheduleBox();
  };
  const writeWords = (
    clipId: string,
    text: string | null,
    layerId: string | undefined,
  ) => {
    const element = layerId
      ? partElement(clipId, layerId)
      : clipElement(clipId);
    if (!element) return;
    const saved = savedWords.get(element) ?? [...element.childNodes];
    if (text === null) {
      if (savedWords.delete(element)) element.replaceChildren(...saved);
    } else {
      // Words inside other markup are edited in the source, so their field is read-only.
      if (
        !saved.every(
          (node) =>
            node.nodeType === Node.TEXT_NODE || node instanceof HTMLBRElement,
        )
      )
        return;
      savedWords.set(element, saved);
      element.replaceChildren(
        ...text
          .split("\n")
          .flatMap((line, index) =>
            index ? [document.createElement("br"), line] : [line],
          ),
      );
    }
    scheduleBox();
  };
  /**
   * Region CSS the editor draws over the saved stylesheet while a box is dragged. It comes last in
   * the head, so its rules win over the saved ones they repeat.
   */
  let regionDraft: HTMLStyleElement | null = null;
  const writeRegion = (css: string | null) => {
    if (css === null) {
      regionDraft?.remove();
      regionDraft = null;
      return;
    }
    regionDraft ??= document.createElement("style");
    regionDraft.setAttribute("data-cutroom-region-draft", "");
    if (regionDraft.textContent !== css) regionDraft.textContent = css;
    if (regionDraft !== document.head.lastElementChild)
      document.head.append(regionDraft);
  };
  const writeGradeDraft = (
    clipId: string,
    attribute: string | null,
    restore: boolean,
    extras: unknown,
  ) => {
    const element = gradeElement(clipId, !restore);
    if (!element) return;
    if (restore && element === lookStandIn) {
      gradeSaved.delete(element);
      element.remove();
      lookStandIn = null;
      return;
    }
    if (!gradeSaved.has(element)) {
      if (restore) return;
      gradeSaved.set(element, element.getAttribute(GRADE_ATTRIBUTE));
    }
    const original = gradeSaved.get(element);
    const value = restore
      ? original!
      : original &&
          (extras === "settings" || extras === "effect" || extras === "lut")
        ? merge(original, attribute, extras, gradeFields)
        : attribute;
    if (restore) gradeSaved.delete(element);
    if (element.getAttribute(GRADE_ATTRIBUTE) === value) return;
    if (value === null) element.removeAttribute(GRADE_ATTRIBUTE);
    else element.setAttribute(GRADE_ATTRIBUTE, value);
    const video = element instanceof HTMLVideoElement ? element : null;
    if (video && parked.has(video)) return;
    // Let the runtime's graded canvas replace the held copy while a grade is active.
    if (video && value !== null && holds.has(video)) removeHold(video);
    // Draw the changed clip now. The runtime skips its duplicate attribute notification.
    const grading = win.__hf?.colorGrading;
    grading?.refresh(element);
    if (!video || grading?.isGraded(video) || win.__player?.isPlaying()) return;
    // Native video and the held frame can decode untagged colour differently. Restore
    // the hold after any pending seek, provided the video is still showing its source.
    const version = pictureVersion;
    const ungraded = () =>
      video.isConnected && !parked.has(video) && !grading?.isGraded(video);
    picture = picture.then(() => {
      if (
        !holds.has(video) &&
        isShown(video, { checkOpacity: true, checkVisibilityCSS: true })
      )
        return holdPaused(version, ungraded);
    });
    void picture.catch(reportFrameFailure);
  };
  /** Before/after: every graded picture shows its source, through the runtime's own compare. */
  let gradeBypass = false;
  const writeGradeBypass = () => {
    const grading = win.__hf?.colorGrading;
    if (!grading) return;
    for (const element of document.querySelectorAll(`[${GRADE_ATTRIBUTE}]`)) {
      if (element instanceof HTMLVideoElement && parked.has(element)) continue;
      grading.setCompare(element, {
        enabled: gradeBypass,
        position: 1,
        softness: 0,
        lineWidth: 0,
      });
    }
  };
  const drawGradeDraft = (
    clipId: string,
    attribute: string | null,
    restore: boolean,
    extras: unknown,
  ) => {
    const target = gradeElement(clipId);
    writeGradeDraft(clipId, attribute, restore, extras);
    if (
      adjustment &&
      (target ?? gradeElement(clipId))?.hasAttribute("data-cutroom-adjustment")
    )
      adjustment.changed();
    if (target instanceof HTMLVideoElement && parked.has(target)) return;
    if (gradeBypass) writeGradeBypass();
  };
  let observedClip: string | null = null;
  /** The part of the observed clip whose box is followed instead of the clip's. */
  let observedPart: string | null = null;
  let observedText: string | null = null;
  /** The clip's saved transform longhands, which the warning compares while no draft shows. */
  let observedTransform: TransformCss | null = null;
  const cssProbe = document.createElement("div").style;
  /** Numbers and words of two values agree once the browser serializes both the same way:
   * `inset(0px 8px 0px 8px)` computes as `inset(0px 8px)`, and `scale: 2` reads as `2 2`. */
  const sameCss = (
    property: string,
    computed: string,
    saved: string,
  ): boolean => {
    const serialize = (value: string) => {
      cssProbe.setProperty(property, value);
      return cssProbe.getPropertyValue(property) || value;
    };
    const actual = serialize(computed);
    const expected = serialize(saved);
    const numbers = (value: string) => {
      const found = (
        value.match(/-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/gi) ?? []
      ).map(Number);
      return found.length === 1 && !/[a-z(]/i.test(value)
        ? [found[0]!, found[0]!]
        : found;
    };
    const words = (value: string) =>
      value
        .replace(/-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/gi, "#")
        .replace(/\s+/g, " ");
    const [a, b] = [numbers(actual), numbers(expected)];
    return (
      words(actual) === words(expected) &&
      a.length === b.length &&
      a.every((value, index) => Math.abs(value - b[index]!) < 0.0001)
    );
  };
  /** Which saved or drafted transform longhands the composition's own styles or animation replace. */
  const overriddenTransform = (
    element: HTMLElement | SVGElement,
    picture: Element,
  ) => {
    const expected =
      transformDraft?.clipId === observedClip
        ? transformDraft.style
        : observedTransform;
    if (!expected) return [];
    const style = getComputedStyle(picture);
    // GSAP folds the longhands into its own transform once it parses the element, so there
    // only a tween that writes scale or rotation can replace them.
    const tweens =
      "_gsap" in element ? (win.gsap?.getTweensOf?.(element) ?? []) : null;
    const keys = {
      scale: ["scale", "scaleX", "scaleY", "transform"],
      rotate: ["rotation", "rotate", "rotationZ", "rotateZ", "transform"],
    };
    const names = { scale: "Scale", rotate: "Rotation", "clip-path": "Crop" };
    return transformProperties.flatMap((property) => {
      if (property === "filter") return [];
      const value = expected[property];
      if (value === null) return [];
      if (tweens && property !== "clip-path")
        return tweens.some(
          (tween) =>
            keys[property].some(
              (key) => key in tween.vars || key in (tween.vars.startAt ?? {}),
            ) &&
            (tween.progress() > 0 ||
              Boolean(tween.vars.runBackwards || tween.vars.startAt)),
        )
          ? [names[property]]
          : [];
      return sameCss(property, style.getPropertyValue(property), value)
        ? []
        : [names[property]];
    });
  };
  const checkText = () => {
    if (!observedClip || observedText === null) return;
    // A saved edit can be observed before its replacement document is promoted. Only compare
    // against the document containing that source, never the held picture of an earlier edit.
    if (!sourceTexts.get(observedClip)?.includes(observedText)) return;
    const element = clipElement(observedClip);
    if (!element || savedWords.has(element)) return;
    // Read the painted text nodes rather than innerText's CSS text-transform result: a
    // capitalized title still contains the committed words. Keep authored <br> boundaries.
    const preserveLines = /^(?:pre|pre-wrap|pre-line|break-spaces)$/.test(
      getComputedStyle(element).whiteSpace,
    );
    const words = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.nodeValue ?? "";
        return preserveLines ? text : text.replace(/[\t\n\f\r ]+/g, " ");
      }
      if (node instanceof HTMLElement && node.tagName === "BR") return "\n";
      return [...node.childNodes].map(words).join("");
    };
    const rendered = canonicalWords(words(element));
    parent.postMessage(
      {
        source: "cutroom-preview",
        type: "text-warning",
        clipId: observedClip,
        text: observedText,
        time: win.__player?.getTime() ?? 0,
        overridden:
          isShown(element, { checkVisibilityCSS: true }) &&
          rendered !== observedText,
      },
      "*",
    );
  };
  let observationTimer = 0;
  let observingPosition = false;
  let observationFrame = 0;
  let foldedClip: string | null = null;
  // This self-contained iframe script cannot import core's composeTranslate and its
  // private helpers. Compare the same baseline + pixel delta as numeric CSS sums,
  // preserving percentages, without adding a layout probe to the document.
  const translateMatches = (
    original: string,
    x: number,
    y: number,
    actual: string,
    style: CSSStyleDeclaration,
  ) => {
    const baseline = splitTranslate(original === "none" ? "" : original);
    const current = splitTranslate(actual === "none" ? "" : actual);
    const lengths = (value: string) => {
      const result = new Map<string, number>();
      for (const term of win.CSSNumericValue.parse(value).toSum().values) {
        let { unit, value } = term;
        if (unit === "em" || unit === "rem") {
          value *= Number.parseFloat(
            unit === "em"
              ? style.fontSize
              : getComputedStyle(document.documentElement).fontSize,
          );
          unit = "px";
        }
        result.set(unit, (result.get(unit) ?? 0) + value);
      }
      return result;
    };
    try {
      return [x, y, 0].every((delta, axis) => {
        const expected = lengths(baseline[axis] ?? "0px");
        expected.set("px", (expected.get("px") ?? 0) + delta);
        const rendered = lengths(current[axis] ?? "0px");
        return [...new Set([...expected.keys(), ...rendered.keys()])].every(
          (unit) =>
            Math.abs((expected.get(unit) ?? 0) - (rendered.get(unit) ?? 0)) <
            0.0001,
        );
      });
    } catch {
      // CSS math that Typed OM cannot resolve is not evidence that Position holds.
      return false;
    }
  };
  const checkPosition = (foldedId?: string | null) => {
    observingPosition = false;
    if (!observedClip) return;
    performance.mark("cutroom:position-observation:start");
    try {
      const element = clipElement(observedClip);
      if (!(element instanceof HTMLElement || element instanceof SVGElement))
        return;
      const number = (name: string) =>
        Number.parseFloat(element.getAttribute(name) ?? "0") || 0;
      const draft = positionDraft.find(({ clipId }) => clipId === observedClip);
      const edited =
        element.hasAttribute("data-hf-edit-base-x") ||
        element.hasAttribute("data-hf-edit-base-y");
      const x =
        draft?.x ??
        (edited ? number("data-x") - number("data-hf-edit-base-x") : 0);
      const y =
        draft?.y ??
        (edited ? number("data-y") - number("data-hf-edit-base-y") : 0);
      const transformed = Object.values(
        (transformDraft?.clipId === observedClip
          ? transformDraft.style
          : observedTransform) ?? {},
      ).some((value) => value !== null);
      observingPosition = Boolean(x || y) || transformed;
      let overridden = false;
      const picture =
        element instanceof HTMLVideoElement
          ? (holds.get(element)?.canvas ?? element)
          : element;
      if ((x || y) && isShown(picture, { checkVisibilityCSS: true })) {
        const style = getComputedStyle(picture);
        const saved = positions.get(element);
        const original =
          saved?.base ??
          element.getAttribute("data-hf-edit-original-translate") ??
          "none";
        const dx = saved ? x - saved.x : x;
        const dy = saved ? y - saved.y : y;
        overridden = !translateMatches(
          original,
          dx,
          dy,
          style.translate,
          style,
        );
        if (foldedId && element.getAttribute("data-hf-id") === foldedId)
          overridden = true;
        // `translate` composes outside the clip's own scale, rotate and transform, so only
        // zoom on the clip itself changes the offset; any ancestor transform does too.
        overridden ||=
          style.zoom !== "normal" &&
          Math.abs(Number.parseFloat(style.zoom) - 1) > 0.000001;
        for (
          let ancestor = picture.parentElement;
          ancestor && !overridden;
          ancestor = ancestor.parentElement
        ) {
          const css = getComputedStyle(ancestor);
          const matrix = new DOMMatrixReadOnly(
            css.transform === "none" ? undefined : css.transform,
          );
          const linear = [
            matrix.m11 - 1,
            matrix.m12,
            matrix.m13,
            matrix.m14,
            matrix.m21,
            matrix.m22 - 1,
            matrix.m23,
            matrix.m24,
            matrix.m31,
            matrix.m32,
            matrix.m33 - 1,
            matrix.m34,
            matrix.m44 - 1,
          ];
          overridden =
            linear.some((value) => Math.abs(value) > 0.000001) ||
            (css.zoom !== "normal" &&
              Math.abs(Number.parseFloat(css.zoom) - 1) > 0.000001) ||
            (css.scale !== "none" &&
              css.scale
                .split(/\s+/)
                .some(
                  (value) =>
                    Math.abs(
                      Number.parseFloat(value) /
                        (value.endsWith("%") ? 100 : 1) -
                        1,
                    ) > 0.000001,
                )) ||
            (css.rotate !== "none" &&
              Math.abs(
                Number.parseFloat(css.rotate.split(/\s+/).at(-1)!) % 360,
              ) > 0.000001);
        }
      }
      parent.postMessage(
        {
          source: "cutroom-preview",
          type: "position-warning",
          clipId: observedClip,
          time: win.__player?.getTime() ?? 0,
          overridden: [
            ...(overridden ? ["Position"] : []),
            ...(transformed && isShown(picture, { checkVisibilityCSS: true })
              ? overriddenTransform(element, picture)
              : []),
          ],
        },
        "*",
      );
    } finally {
      performance.measure(
        "cutroom:position-observation",
        "cutroom:position-observation:start",
      );
      performance.clearMarks("cutroom:position-observation:start");
      performance.clearMeasures("cutroom:position-observation");
    }
  };
  const scheduleObservation = (foldedId?: string | null) => {
    if (foldedId) foldedClip = foldedId;
    if (!observedClip) {
      cancelAnimationFrame(observationFrame);
      observationFrame = 0;
      clearTimeout(observationTimer);
      observingPosition = false;
      foldedClip = null;
      return;
    }
    if (observationFrame) return;
    const frame = requestAnimationFrame(() => {
      const version = pictureVersion;
      void picture.then(
        () => {
          if (observationFrame !== frame) return;
          observationFrame = 0;
          // Check again after a newer seek settles, or after a draft still waiting for its
          // frame reaches the picture: until then the draft and the picture disagree.
          if (version !== pictureVersion || positionFrame || transformFrame) {
            scheduleObservation();
            return;
          }
          checkText();
          checkPosition(foldedClip);
          postLook();
          foldedClip = null;
          observePlaying();
        },
        () => {
          // The owning seek/paint request reports picture failures.
          if (observationFrame === frame) observationFrame = 0;
        },
      );
    });
    observationFrame = frame;
  };
  const observePlaying = () => {
    clearTimeout(observationTimer);
    if (
      !observedClip ||
      (!observingPosition && observedText === null) ||
      !win.__player?.isPlaying()
    )
      return;
    observationTimer = window.setTimeout(() => {
      scheduleObservation();
    }, 350);
  };
  type Plane = {
    x: number;
    y: number;
    matrix: [number, number, number, number];
    width: number;
    height: number;
    bars: [number, number];
  };
  type Box = {
    x: number;
    y: number;
    width: number;
    height: number;
    plane?: Plane;
  };
  /** An element's transform with every ancestor's, without their origins: right but for its place. */
  const transformOf = (
    element: Element,
    styleOf: (element: Element) => CSSStyleDeclaration,
  ) => {
    let matrix = new DOMMatrix();
    for (let node: Element | null = element; node; node = node.parentElement) {
      const css = styleOf(node);
      let transform = new DOMMatrix(
        css.transform === "none" ? undefined : css.transform,
      );
      if (css.scale !== "none") {
        const scales = css.scale
          .split(/\s+/)
          .map(
            (value) =>
              Number.parseFloat(value) / (value.endsWith("%") ? 100 : 1),
          );
        transform = new DOMMatrix()
          .scale(scales[0]!, scales[1] ?? scales[0]!)
          .multiply(transform);
      }
      if (css.rotate !== "none") {
        const angle = css.rotate.split(/\s+/).at(-1)!;
        const degrees =
          Number.parseFloat(angle) *
          (angle.endsWith("grad")
            ? 0.9
            : angle.endsWith("rad")
              ? 180 / Math.PI
              : angle.endsWith("turn")
                ? 360
                : 1);
        transform = new DOMMatrix().rotate(degrees).multiply(transform);
      }
      const zoom = css.zoom === "normal" ? 1 : Number.parseFloat(css.zoom);
      matrix = new DOMMatrix().scale(zoom).multiply(transform).multiply(matrix);
    }
    return matrix;
  };
  /** The share of a fitted video or image that is empty at each side, and above and below. */
  const barsOf = (element: HTMLElement): [number, number] => {
    const drawn =
      element instanceof HTMLVideoElement
        ? pipelineActive && drawnByPipeline(element)
          ? { width: pipelineShapes.get(clipId(element) ?? ""), height: 1 }
          : { width: element.videoWidth, height: element.videoHeight }
        : element instanceof HTMLImageElement
          ? { width: element.naturalWidth, height: element.naturalHeight }
          : element instanceof HTMLCanvasElement
            ? element
            : null;
    if (!drawn?.width || !drawn.height) return [0, 0];
    const { objectFit, objectPosition } = getComputedStyle(element);
    if (objectFit !== "contain" || objectPosition !== "50% 50%") return [0, 0];
    const { offsetWidth: width, offsetHeight: height } = element;
    const scale = Math.min(width / drawn.width, height / drawn.height);
    return [
      Math.max(0, (width - drawn.width * scale) / 2),
      Math.max(0, (height - drawn.height * scale) / 2),
    ];
  };
  /**
   * Null when the element has no box, is scaled to nothing, or its box is not where its CSS turns
   * say it is.
   */
  const planeOf = (element: Element, rect: DOMRect): Plane | null => {
    if (!(element instanceof HTMLElement)) return null;
    const { offsetWidth: width, offsetHeight: height } = element;
    if (!width || !height) return null;
    const { a, b, c, d, m13, m14, m23, m24 } = transformOf(
      element,
      getComputedStyle,
    );
    // Tilted out of the page, the picture and its box no longer share a centre.
    if (m13 || m14 || m23 || m24) return null;
    if (a * d === b * c) return null;
    const across = Math.abs(a) * width + Math.abs(c) * height;
    const down = Math.abs(b) * width + Math.abs(d) * height;
    // Layout rounds offsetWidth and offsetHeight, by up to half of one of the clip's pixels.
    if (
      Math.abs(across - rect.width) > 1 + Math.abs(a) + Math.abs(c) ||
      Math.abs(down - rect.height) > 1 + Math.abs(b) + Math.abs(d)
    )
      return null;
    return {
      x: (rect.left + rect.right) / 2,
      y: (rect.top + rect.bottom) / 2,
      matrix: [a, b, c, d],
      width,
      height,
      bars: barsOf(element),
    };
  };
  /** A clip's box in composition pixels: the iframe's viewport is the composition's frame. */
  const boxOf = (element: Element, opaque = false): Box | null => {
    const picture =
      element instanceof HTMLVideoElement
        ? (holds.get(element)?.canvas ?? element)
        : element;
    if (
      !isShown(picture, {
        checkVisibilityCSS: true,
        checkOpacity: opaque,
      })
    )
      return null;
    const rect = picture.getBoundingClientRect();
    const plane = planeOf(picture, rect);
    if (plane) {
      const [a, b, c, d] = plane.matrix.map(Math.abs) as Plane["matrix"];
      const across = 2 * (a * plane.bars[0] + c * plane.bars[1]);
      const down = 2 * (b * plane.bars[0] + d * plane.bars[1]);
      const width = rect.width - across;
      const height = rect.height - down;
      // Layout rounds the bars, which can leave nothing of a picture under a pixel wide.
      if (width > 0 && height > 0)
        return {
          x: rect.left + across / 2,
          y: rect.top + down / 2,
          width,
          height,
          plane,
        };
    }
    let { left, top, right, bottom } = rect;
    if (right <= left || bottom <= top) {
      // A clip that only positions its children has no box of its own.
      left = top = Infinity;
      right = bottom = -Infinity;
      for (const child of picture.querySelectorAll("*")) {
        const rect = child.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        left = Math.min(left, rect.left);
        top = Math.min(top, rect.top);
        right = Math.max(right, rect.right);
        bottom = Math.max(bottom, rect.bottom);
      }
      if (right <= left) return null;
    }
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  /** The clip's Position as drawn, or undefined where the picture shows it scaled or turned. */
  const offsetOf = (element: Element) => {
    if (
      element.parentElement &&
      !transformOf(element.parentElement, getComputedStyle).isIdentity
    )
      return undefined;
    const { translate } = getComputedStyle(element);
    if (translate === "none") return { x: 0, y: 0 };
    const steps = translate.split(" ");
    // A zoom moves the picture toward the viewer, so its translate has a third step.
    if (steps.length > 2 || steps.some((step) => !step.endsWith("px")))
      return undefined;
    const [x, y = 0] = steps.map(Number.parseFloat);
    return { x: x!, y };
  };
  /** The observed clip, or each of several selected ones, with what was last sent for it. */
  const boxClips = new Map<
    string,
    { element: Element | null; posted: string | null }
  >();
  const boxElements = () =>
    [...boxClips.values()].flatMap(({ element }) => element ?? []);
  /** Tells the editor where those clips are. Only a moved or resized box is sent. */
  const postBoxes = () => {
    const start = performance.now();
    const moved = [...boxClips].flatMap(([clipId, clip]) => {
      const shown = clip.element && boxOf(clip.element);
      const box = shown && { ...shown, offset: offsetOf(clip.element!) };
      const key = JSON.stringify(box);
      if (key === clip.posted) return [];
      clip.posted = key;
      return [{ clipId, box }];
    });
    performance.measure("cutroom:clip-box", { start, end: performance.now() });
    performance.clearMeasures("cutroom:clip-box");
    for (const { clipId, box } of moved)
      parent.postMessage(
        {
          source: "cutroom-preview",
          type: "clip-box",
          clipId,
          partId: clipId === observedClip ? observedPart : null,
          box,
        },
        "*",
      );
  };
  let boxFrame = 0;
  let boxAnimations: Animation[] = [];
  const scheduleBox = () => {
    if (boxClips.size && !boxFrame) boxFrame = requestAnimationFrame(followBox);
  };
  const boxAncestors = () => {
    const ancestors = new Set<Element>();
    for (const element of boxElements())
      for (
        let ancestor = element.parentElement;
        ancestor;
        ancestor = ancestor.parentElement
      )
        ancestors.add(ancestor);
    return ancestors;
  };
  // Only CSS/Web Animations need continuous reads. GSAP and script changes invalidate the
  // cached box through mutations, so a stationary clip does no work per playback frame.
  const refreshBoxAnimations = () => {
    boxAnimations = boxElements().flatMap((element) =>
      element.getAnimations({ subtree: true }),
    );
    for (const ancestor of boxAncestors())
      boxAnimations.push(...ancestor.getAnimations());
    scheduleBox();
  };
  const followBox = () => {
    const frame = boxFrame;
    const version = pictureVersion;
    // A seek may still be replacing the held video. Read the settled picture once, with
    // the other geometry reads, instead of flushing layout between its style writes.
    void picture.then(
      () => {
        if (boxFrame !== frame) return;
        boxFrame = 0;
        if (version !== pictureVersion || positionFrame || transformFrame) {
          scheduleBox();
          return;
        }
        postBoxes();
        postLook();
        if (
          boxAnimations.some((animation) => animation.playState === "running")
        )
          scheduleBox();
      },
      () => {
        // The owning seek/paint request reports picture failures.
        if (boxFrame === frame) boxFrame = 0;
      },
    );
  };
  /** What the Style section shows for a field the clip leaves to the page's own styles. */
  const lookProperties = [
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "letter-spacing",
    "line-height",
    "color",
    "text-align",
    "direction",
    "text-transform",
    "-webkit-text-stroke-width",
    "-webkit-text-stroke-color",
    "paint-order",
    "background-color",
    "background-image",
    "border-top-width",
    "border-top-color",
    "outline-width",
    "outline-style",
    "outline-color",
    "border-top-left-radius",
    "border-top-right-radius",
    "border-bottom-right-radius",
    "border-bottom-left-radius",
    "filter",
    "width",
    "height",
    "object-fit",
  ];
  let postedLook = "";
  /** Playback can change a look on every frame, so the editor hears where it comes to rest. */
  const postLook = () => {
    const element = observedClip && boxClips.get(observedClip)?.element;
    // An edit can take the element out for a moment, when it has no styles to read.
    if (
      !element ||
      !element.isConnected ||
      lookDrafts.has(element) ||
      win.__player?.isPlaying()
    )
      return;
    const style = getComputedStyle(element);
    const look = Object.fromEntries(
      lookProperties.map((name) => [name, style.getPropertyValue(name)]),
    );
    const key = JSON.stringify([observedClip, observedPart, look]);
    if (key === postedLook) return;
    postedLook = key;
    parent.postMessage(
      {
        source: "cutroom-preview",
        type: "clip-look",
        clipId: observedClip,
        partId: observedPart,
        look,
      },
      "*",
    );
  };
  const boxMutations = new MutationObserver((records) => {
    if (
      records.some(
        (record) =>
          record.type !== "attributes" ||
          record.oldValue !==
            (record.target as Element).getAttribute(record.attributeName!),
      )
    )
      scheduleBox();
  });
  const boxResize = new ResizeObserver(scheduleBox);
  const observeBoxes = (clipIds: readonly string[]) => {
    boxMutations.disconnect();
    boxResize.disconnect();
    cancelAnimationFrame(boxFrame);
    boxFrame = 0;
    boxAnimations = [];
    boxClips.clear();
    for (const clipId of clipIds) {
      boxClips.set(clipId, {
        element:
          observedPart && clipId === observedClip
            ? partElement(clipId, observedPart)
            : clipElement(clipId),
        posted: null,
      });
    }
    for (const ancestor of boxAncestors())
      boxMutations.observe(ancestor, {
        attributes: true,
        attributeOldValue: true,
      });
    // Last, since a clip can hold another and a second look at an element replaces the first.
    for (const element of boxElements()) {
      boxMutations.observe(element, {
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        childList: true,
        characterData: true,
      });
      boxResize.observe(element);
    }
    refreshBoxAnimations();
  };
  // Delayed CSS animations and transitions can start without changing an inline attribute.
  for (const event of [
    "animationstart",
    "animationend",
    "animationcancel",
    "transitionrun",
    "transitionend",
    "transitioncancel",
  ])
    document.addEventListener(
      event,
      (event) => {
        const target = event.target;
        if (
          target instanceof Element &&
          boxElements().some(
            (element) => element.contains(target) || target.contains(element),
          )
        )
          refreshBoxAnimations();
      },
      true,
    );
  addEventListener("resize", scheduleBox);
  /** Recover local border coordinates from the complete affine transform, including ancestors.
   * Layout offsets and transform origins only translate the quad; its bounding box anchors it.
   */
  const localPoint = (
    element: Element,
    x: number,
    y: number,
    styleOf: (element: Element) => CSSStyleDeclaration,
  ) => {
    const style = styleOf(element);
    const number = (name: string) =>
      Number.parseFloat(style.getPropertyValue(name)) || 0;
    const extra = (axis: "width" | "height") =>
      style.boxSizing === "border-box"
        ? 0
        : (axis === "width" ? ["left", "right"] : ["top", "bottom"]).reduce(
            (sum, side) =>
              sum + number(`padding-${side}`) + number(`border-${side}-width`),
            0,
          );
    const width = number("width") + extra("width");
    const height = number("height") + extra("height");
    const matrix = transformOf(element, styleOf);
    // Translations are supplied by the painted rect, so retain only the combined linear part.
    const linear = new DOMMatrix([
      matrix.a,
      matrix.b,
      matrix.c,
      matrix.d,
      0,
      0,
    ]);
    const corners = [
      [0, 0],
      [width, 0],
      [0, height],
      [width, height],
    ].map(([x, y]) => linear.transformPoint({ x, y }));
    const rect = element.getBoundingClientRect();
    const point = linear.inverse().transformPoint({
      x: x - rect.left + Math.min(...corners.map((point) => point.x)),
      y: y - rect.top + Math.min(...corners.map((point) => point.y)),
    });
    return { x: point.x, y: point.y, width, height };
  };
  const paintsAt = (
    element: Element,
    x: number,
    y: number,
    styleOf: (element: Element) => CSSStyleDeclaration,
  ) => {
    if (!isShown(element, { checkOpacity: true })) return false;
    if (
      element instanceof HTMLImageElement ||
      element instanceof HTMLVideoElement ||
      element instanceof HTMLCanvasElement ||
      element instanceof HTMLInputElement ||
      element instanceof HTMLButtonElement ||
      (element instanceof SVGElement && !(element instanceof SVGSVGElement))
    )
      return true;
    for (const pseudo of [undefined, "::before", "::after"]) {
      const style = pseudo
        ? getComputedStyle(element, pseudo)
        : styleOf(element);
      if (pseudo && (style.content === "none" || style.content === "normal"))
        continue;
      if (
        style.backgroundImage !== "none" ||
        !/^(?:transparent|rgba\(.+,\s*0\)|.+\/\s*0\))$/.test(
          style.backgroundColor,
        )
      )
        return true;
      // A transparent box can still paint its border. Its empty centre stays click-through.
      if (!pseudo) {
        const borders = ["left", "right", "top", "bottom"].flatMap((side) => {
          const width = Number.parseFloat(
            style.getPropertyValue(`border-${side}-width`),
          );
          return width > 0 &&
            !["none", "hidden"].includes(
              style.getPropertyValue(`border-${side}-style`),
            ) &&
            !/^(?:transparent|rgba\(.+,\s*0\)|.+\/\s*0\))$/.test(
              style.getPropertyValue(`border-${side}-color`),
            )
            ? [{ side, width }]
            : [];
        });
        if (borders.length) {
          const point = localPoint(element, x, y, styleOf);
          if (
            point.x >= 0 &&
            point.x <= point.width &&
            point.y >= 0 &&
            point.y <= point.height
          )
            for (const { side, width } of borders) {
              const distance =
                side === "left"
                  ? point.x
                  : side === "right"
                    ? point.width - point.x
                    : side === "top"
                      ? point.y
                      : point.height - point.y;
              if (distance <= width) return true;
            }
        }
      }
    }
    const range = document.createRange();
    for (const node of element.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue?.trim()) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects())
        if (
          x >= rect.left &&
          x < rect.right &&
          y >= rect.top &&
          y < rect.bottom
        )
          return true;
    }
    return false;
  };
  // After setting an inline property, Chromium's removeAttribute can leave style="" behind; toggleAttribute doesn't.
  const restoreStyle = (element: Element, style: string | null) => {
    if (style === null) element.toggleAttribute("style", false);
    else element.setAttribute("style", style);
  };
  /**
   * The clips under a point, topmost first, as the timeline names them: the outermost timed
   * element inside the root. `painted` is false where only a clip's empty box covers the point.
   * Elements outside every clip are found where they paint, each as itself.
   */
  const clipsAt = (x: number, y: number) => {
    const root = document.querySelector("[data-composition-id]");
    const hits = new Map<
      Element,
      {
        painted: boolean;
        part: Element | null;
        built: boolean;
        scene: { index: number; tag: string } | null;
      }
    >();
    const placeIn = (clip: Element, source: Element) => {
      if (!clip.hasAttribute("data-composition-id")) return null;
      const place = source.closest("[data-hf-id]");
      // A variable's words change on the clip, for this copy of the scene alone.
      if (!place || source.closest("[data-var-text]")) return null;
      // On what fills the frame, a double-click still toggles full screen.
      const box = boxOf(place);
      const frame = root && boxOf(root);
      if (
        !box ||
        !frame ||
        (box.width >= frame.width - 1 && box.height >= frame.height - 1)
      )
        return null;
      const index = sceneElements(clip).indexOf(place);
      return index < 0 ? null : { index, tag: place.localName };
    };
    const styles = new Map<Element, CSSStyleDeclaration>();
    const styleOf = (element: Element) => {
      let style = styles.get(element);
      if (!style) {
        style = getComputedStyle(element);
        styles.set(element, style);
      }
      return style;
    };
    // Only the editor requests hits. Restore authored styles synchronously, before any
    // composition script, observer, paint or capture can see a different pointer-events value.
    const overrides: {
      element: HTMLElement | SVGElement;
      style: string | null;
    }[] = [];
    try {
      // Most timeline clips are display:none. Only inspect styles on the visible tree, and
      // override only elements whose authored pointer-events would hide them from the hit test.
      // This avoids invalidating styles on all 500 clips twice for every press.
      for (const element of root?.querySelectorAll("*") ?? []) {
        if (
          !(element instanceof HTMLElement || element instanceof SVGElement) ||
          !isShown(element, { checkVisibilityCSS: true }) ||
          styleOf(element).pointerEvents !== "none"
        )
          continue;
        overrides.push({
          element,
          style: element.getAttribute("style"),
        });
      }
      for (const { element } of overrides)
        element.style.setProperty("pointer-events", "auto", "important");
      for (const element of document.elementsFromPoint(x, y)) {
        if (!root?.contains(element) || element === root) continue;
        if (element.hasAttribute("data-cutroom-edit-frame")) continue;
        const source = element.hasAttribute("data-cutroom-video-hold")
          ? element.previousElementSibling
          : element;
        if (!source) continue;
        const clip = source.closest("[data-hf-cutroom-clip-id]");
        const part = source.closest("[data-hf-cutroom-part]");
        const key = clip ?? part;
        if (!key || hits.get(key)?.painted) continue;
        const painted = paintsAt(element, x, y, styleOf);
        if (!clip && !painted) continue;
        hits.set(key, {
          painted,
          part: painted && part && key.contains(part) ? part : null,
          built: painted && !!part && !source.hasAttribute("data-hf-id"),
          scene: painted && clip ? placeIn(clip, source) : null,
        });
      }
      return [...hits].flatMap(([clip, { painted, part, built, scene }]) => {
        const box = boxOf(clip);
        const partBox = part && boxOf(part);
        // The bars beside a fitted picture are not part of it, so what lies under them is hit.
        const media =
          clip instanceof HTMLVideoElement || clip instanceof HTMLImageElement;
        const plane = media ? box?.plane : undefined;
        const point =
          plane &&
          new DOMMatrix([...plane.matrix, plane.x, plane.y])
            .inverse()
            .transformPoint({ x, y });
        const inside =
          !point ||
          (Math.abs(point.x) < plane.width / 2 - plane.bars[0] &&
            Math.abs(point.y) < plane.height / 2 - plane.bars[1]);
        return box && inside
          ? [
              {
                clipId: ownerOf(clip),
                painted,
                ...(built && { built }),
                ...(scene && { scene }),
                ...(partBox && {
                  part: {
                    id: part.getAttribute("data-hf-cutroom-part")!,
                    box: partBox,
                  },
                }),
                box,
              },
            ]
          : [];
      });
    } finally {
      for (const { element, style } of overrides) restoreStyle(element, style);
    }
  };
  let metering = false;
  let stripMetering = false;
  let animation = 0;
  /**
   * The editor asked to play and has not paused. The runtime stops its own clock while a clip it
   * needs is still loading and restarts it without a message, so the loop that posts the clock
   * runs on this rather than on the runtime, and the posts come back when the hold ends.
   */
  let playRequested = false;
  /** A replacement's start waiting for its page time. Pause and seek cancel it. */
  let scheduledStart: AbortController | null = null;
  /** A group's mixer strip: `track:<index>` for a Cutroom track bus, `bus:<id>` for a bus. */
  const stripOf = (id: string) => {
    const group = document.getElementById(id);
    if (group?.tagName.toLowerCase() !== "hf-audio-group") return null;
    const track = group.getAttribute("data-cutroom-track");
    return track === null ? `bus:${id}` : `track:${track}`;
  };
  /** The group a strip's key names, or null for Main. */
  const groupOf = (strip: string) => {
    const [kind, key = ""] = strip.split(/:(.*)/s);
    if (kind === "bus") return key;
    if (kind !== "track") return null;
    return document.querySelector(
      `hf-audio-group[data-cutroom-track="${CSS.escape(key)}"]`,
    )?.id;
  };
  const levels = () => {
    if (!metering) return;
    const meter = win.__hf?.audioMeter;
    meter?.start();
    const read = win.__player?.isPlaying() ? meter?.read() : null;
    const level = read?.master;
    let details;
    if (stripMetering && meter && read) {
      const strips: Record<string, { l: number; r: number }> = {};
      for (const [id, group] of Object.entries(read.groups)) {
        const strip = stripOf(id);
        if (strip) strips[strip] = group;
      }
      // A track's clips that play through buses still show on the track's strip.
      for (const [track, level] of Object.entries(meter.pre())) {
        const shown = strips[`track:${track}`];
        strips[`track:${track}`] = shown
          ? { l: Math.max(shown.l, level.l), r: Math.max(shown.r, level.r) }
          : level;
      }
      const automated = [
        ...document.querySelectorAll(
          "hf-audio-group[data-automation]:not([data-cutroom-track])",
        ),
      ].map((group) => group.id);
      details = {
        strips,
        ...(automated.length && { faders: meter.faders(automated) }),
      };
    }
    if (win.__player?.isPlaying())
      parent.postMessage(
        {
          source: "cutroom-preview",
          type: "clock",
          time: win.__player.getTime(),
          at: performance.timeOrigin + performance.now(),
        },
        "*",
      );
    parent.postMessage(
      {
        source: "cutroom-preview",
        type: "levels",
        playing: Boolean(win.__player?.isPlaying()),
        l: level?.l ?? 0,
        r: level?.r ?? 0,
        ...details,
      },
      "*",
    );
    if (playRequested || win.__player?.isPlaying())
      animation = requestAnimationFrame(levels);
    else {
      animation = 0;
      meter?.stop();
    }
  };
  const state = () => {
    const root = document.querySelector("[data-composition-id]");
    const size = (name: string, fallback: number) => {
      const value = Number(root?.getAttribute(name));
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    return {
      ...adjustmentState,
      audioPending,
      rampPrepared: rampFiles.size > 0,
      mixSignature:
        document
          .querySelector('meta[name="cutroom-mix-signature"]')
          ?.getAttribute("content") ?? undefined,
      ready: Boolean(win.__player),
      root: Boolean(root),
      // A scene that rejected its own setup is reported, and the film plays on around it.
      error:
        win.__hfStartupError && !win.__hfBuildReadyRejection
          ? (win.__cutroomReadDiagnostics?.() ?? [])
              .map(({ file, message }) => `${file}: ${message}`)
              .join("\n") || String(win.__hfStartupError)
          : null,
      width: size("data-width", 1920),
      height: size("data-height", 1080),
      fps: root?.getAttribute("data-fps") ?? null,
      time: Number(win.__player?.getTime() ?? 0),
      playing: Boolean(win.__player?.isPlaying()),
    };
  };
  /** Every clip drawn on the picture, with its box: what a dragged clip can snap to. */
  const shownClips = () =>
    [...document.querySelectorAll("[data-hf-cutroom-clip-id]")].flatMap(
      (element) => {
        const box = boxOf(element, true);
        return box
          ? [{ clipId: element.getAttribute("data-hf-cutroom-clip-id")!, box }]
          : [];
      },
    );
  const reply = (
    id?: string,
    error?: string,
    {
      hits,
      boxes,
      part,
      mixApplied,
    }: {
      hits?: ReturnType<typeof clipsAt>;
      boxes?: ReturnType<typeof shownClips>;
      part?: { clipId: string; id: string } | null;
      mixApplied?: boolean;
    } = {},
  ) => {
    const diagnostics = win.__cutroomReadDiagnostics?.();
    parent.postMessage(
      {
        source: "cutroom-preview",
        id,
        state: state(),
        at: performance.timeOrigin + performance.now(),
        ...(timingRevision ? { timingRevision, timingScenes } : {}),
        error,
        hits,
        boxes,
        part,
        mixApplied,
        ...(diagnostics?.length ? { diagnostics } : {}),
      },
      "*",
    );
  };
  const nextPaint = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  const paint = adjustment
    ? () => {
        adjustment.update();
        return nextPaint();
      }
    : nextPaint;
  const holds = new Map<
    HTMLVideoElement,
    {
      canvas: HTMLCanvasElement;
      frame: VideoFrame;
      display: string;
      source?: string;
      /** The video loaded its file again, which may have changed, since this frame was drawn. */
      reloaded?: boolean;
      cancelPlayback?: () => void;
      timer?: number;
    }
  >();
  /** Videos a live update added, hidden until their first frame is held or they play. */
  const pendingVideos = new Set<HTMLVideoElement>();
  const FRAME_TIMEOUT = 8_000;
  /** How long an angle shown during playback may take to draw before the old one goes anyway. */
  const REVEAL_TIMEOUT = 1_500;
  /** How long a paused picture waits for a source's picture index before holding without it. */
  const PICTURES_WAIT_MS = 400;
  /** How long a moving playhead must rest before the sources decode its exact frame. */
  const SCRUB_REST_MS = 60;
  let retired = false;
  let pictureVersion = 0;
  let seeks = 0;
  let lastPlay: string | null = null;
  let earlyPause: string | null = null;
  const frameStatus = (error: string | null) =>
    parent.postMessage(
      { source: "cutroom-preview", type: "frame-status", error },
      "*",
    );
  const reportFrameFailure = (error: unknown) =>
    frameStatus(error instanceof Error ? error.message : String(error));
  /** The picture version whose source frames, rather than scrub proxies, are on screen. */
  let exactVersion = -1;
  let picture = Promise.resolve();
  let editCanvas: HTMLCanvasElement | null = null;
  let editFrames: VideoFrame[] = [];
  const editPreloads = new Map<HTMLVideoElement, string | null>();
  win.__cutroomEditMedia = editPreloads;
  const clearEditPicture = () => {
    editCanvas?.remove();
    editCanvas = null;
    for (const frame of editFrames) frame.close();
    editFrames = [];
    for (const [video, preload] of editPreloads) {
      sourceSeeks.delete(video);
      if (preload === null) video.removeAttribute("preload");
      else video.setAttribute("preload", preload);
      if (pipelineActive && needsNoFile(video)) park(video);
    }
    editPreloads.clear();
  };
  /** Seeks the edges' sources together and captures their frames, or null when superseded. */
  const captureEdges = async (
    edges: EditFrame[],
    version: number,
    deadline: number,
  ): Promise<(VideoFrame | HTMLImageElement)[] | null> => {
    const sources = await Promise.all(
      edges.map(async (edge) => {
        const element = clipElement(edge.clipId);
        if (!(
          element instanceof HTMLVideoElement ||
          element instanceof HTMLImageElement
        ))
          throw new Error(
            `The preview cannot show the edit frame for ${edge.clipId}.`,
          );
        if (element instanceof HTMLVideoElement) {
          element.pause();
          if (!editPreloads.has(element))
            editPreloads.set(element, element.getAttribute("preload"));
          // The edit canvas needs real source pixels even when GPU playback owns the clip.
          unpark(element, false);
          element.preload = "auto";
          if (
            !element.readyState &&
            element.networkState !== HTMLMediaElement.NETWORK_LOADING
          )
            element.load();
          while (!element.readyState) {
            if (retired || version !== pictureVersion) return element;
            if (element.error) throw new Error(element.error.message);
            if (performance.now() > deadline)
              throw new Error(
                "The preview did not load the edit source in time.",
              );
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => resolve()),
            );
          }
          // With the runtime's media-element lead, at the place export's frame shows.
          await loadPictures(element);
          if (retired || version !== pictureVersion) return element;
          sourceSeeks.add(element);
          element.currentTime = edge.time + 0.00001;
        }
        return element;
      }),
    );
    const frames: (VideoFrame | HTMLImageElement)[] = [];
    for (;;) {
      if (retired || version !== pictureVersion) return null;
      if (performance.now() > deadline)
        throw new Error("The preview did not draw the edit frame in time.");
      if (
        sources.some((source) =>
          source instanceof HTMLVideoElement
            ? source.seeking || source.readyState < 2
            : !source.complete || !source.naturalWidth,
        )
      ) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        continue;
      }
      try {
        for (const source of sources)
          frames.push(
            source instanceof HTMLVideoElement
              ? new VideoFrame(source)
              : source,
          );
        break;
      } catch (error) {
        for (const frame of frames)
          if (frame instanceof VideoFrame) frame.close();
        frames.length = 0;
        if (!(
          error instanceof DOMException && error.name === "InvalidStateError"
        ))
          throw error;
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      }
    }
    return frames;
  };

  const showEditPicture = async (edges: EditFrame[], version: number) => {
    // Reuse the document's source elements, even beyond their saved trim windows.
    // The runtime is paused; its normal seek restores all media on release.
    await scenesDrawn();
    const deadline = performance.now() + FRAME_TIMEOUT;
    // One element shows one frame at a time, so a slip's in and out of the same clip are
    // decoded in turn; different clips still seek together.
    const rounds: EditFrame[][] = [];
    for (const edge of edges) {
      const round = rounds.find(
        (each) => !each.some((other) => other.clipId === edge.clipId),
      );
      if (round) round.push(edge);
      else rounds.push([edge]);
    }
    const frames: (VideoFrame | HTMLImageElement)[] = [];
    try {
      for (const round of rounds) {
        const captured = await captureEdges(round, version, deadline);
        if (!captured) return;
        // Put each frame back in the order the edges asked for.
        for (const [index, frame] of captured.entries())
          frames[edges.indexOf(round[index]!)] = frame;
      }
      const { width, height } = state();
      const canvas = editCanvas ?? document.createElement("canvas");
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      canvas.dataset.cutroomEditFrame = "";
      canvas.dataset.count = String(frames.length);
      canvas.style.cssText =
        "position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;pointer-events:none";
      const context = canvas.getContext("2d");
      if (!context)
        throw new Error("The preview could not hold the edit frame.");
      context.fillRect(0, 0, width, height);
      frames.forEach((frame, index) => {
        const w =
          frame instanceof VideoFrame ? frame.displayWidth : frame.naturalWidth;
        const h =
          frame instanceof VideoFrame
            ? frame.displayHeight
            : frame.naturalHeight;
        const panel = width / frames.length;
        const scale = Math.min(panel / w, height / h);
        context.drawImage(
          frame,
          index * panel + (panel - w * scale) / 2,
          (height - h * scale) / 2,
          w * scale,
          h * scale,
        );
      });
      if (!editCanvas) document.body.append(canvas);
      editCanvas = canvas;
      for (const frame of editFrames) frame.close();
      editFrames = frames.filter(
        (frame): frame is VideoFrame => frame instanceof VideoFrame,
      );
      frames.length = 0;
      frameStatus(null);
    } finally {
      for (const frame of frames)
        if (frame instanceof VideoFrame) frame.close();
    }
  };
  // Footage pipeline: the parent draws the root videos it names beneath this document. Those
  // videos stay in the DOM the runtime and the live-update checks compare, but never load: their
  // media properties answer as a ready, seeked element. A constructed sheet, outside the DOM, hides
  // them and clears the page's background so the parent's picture shows through. Every other
  // video plays and draws here as usual, on top.
  const ROOT_COMPOSITION =
    "[data-composition-id]:not([data-composition-id] [data-composition-id])";
  const pipelineSheet = new CSSStyleSheet();
  /** Keyframe rules for scene layouts taken in place during Play, by keyframes value. */
  const liveLayoutSheet = new CSSStyleSheet();
  const liveLayoutRules = new Map<string, string>();
  let liveLayoutBase = "";
  let pipelineActive = false;
  let pipelineDrawn = new Set<string>();
  /** Width over height of the videos the pipeline draws, whose elements here are empty. */
  let pipelineShapes = new Map<string, number>();
  /** A video's timeline id: its id, or HyperFrames' own when it has none. */
  const clipId = (media: HTMLMediaElement) =>
    media.getAttribute("data-cutroom-version-owner") ??
    media.getAttribute("id") ??
    media.getAttribute("data-hf-id");
  const drawnByPipeline = (media: HTMLMediaElement) =>
    pipelineDrawn.has(clipId(media) ?? "");
  /** A video on a track that is off shows nothing, so Play must not wait for its file either. */
  const needsNoFile = (video: HTMLVideoElement) =>
    drawnByPipeline(video) || video.hasAttribute("data-hidden");
  /** The page's own colour scheme and text colour, read before the sheet below overrides them. */
  let authoredScheme: { colorScheme: string; color: string } | undefined;
  const writePipelineSheet = () => {
    if (!authoredScheme) {
      const { colorScheme, color } = getComputedStyle(document.documentElement);
      authoredScheme = { colorScheme, color };
    }
    // Ids reach the selector escaped, as CSS strings.
    const drawn = [...pipelineDrawn].flatMap((id) => [
      `[id="${CSS.escape(id)}"]`,
      `:not([id])[data-hf-id="${CSS.escape(id)}"]`,
      `[data-cutroom-version-owner="${CSS.escape(id)}"]`,
    ]);
    // A document whose colour scheme differs from its frame's gets an opaque backdrop, so the root
    // takes the frame's light scheme and the body keeps the page's own.
    // Mask the video without changing its authored opacity, which still controls picture hits.
    pipelineSheet.replaceSync(
      `:root { color-scheme: light !important; } :where(:root) { color: ${authoredScheme.color}; } :where(body) { color-scheme: ${authoredScheme.colorScheme}; }` +
        `html, body, ${ROOT_COMPOSITION} { background: transparent !important; }` +
        (pipelineActive && drawn.length
          ? `${ROOT_COMPOSITION} > video:is(${drawn.join(", ")}) { filter: opacity(0) !important; }`
          : ""),
    );
  };
  /** Parked media, and whether parking released media the element had loaded. */
  const parked = new Map<
    HTMLMediaElement,
    {
      released: boolean;
      preload: HTMLMediaElement["preload"];
      asked: boolean;
      /** The time close ahead it loaded for behind the stand-in, which the pipeline cannot draw. */
      early?: number;
    }
  >();
  win.__cutroomParkedMedia = parked;
  // Chromium can report HAVE_ENOUGH_DATA even for a WAV with no PCM payload.
  const invalidRamp = (audio: HTMLAudioElement, duration: number) =>
    audio.error !== null ||
    (audio.readyState >= HTMLMediaElement.HAVE_METADATA &&
      (!Number.isFinite(audio.duration) ||
        Math.abs(audio.duration - duration) > 0.00005));
  let audioFailed = false;
  const useAuthoredAudio = () => {
    if (retired || audioFailed) return;
    audioFailed = true;
    parent.postMessage(
      { source: "cutroom-preview", type: "ramp-audio-failed" },
      "*",
    );
  };
  const watchRamp = (audio: EventTarget | null) => {
    if (
      retired ||
      audioFailed ||
      !(audio instanceof HTMLAudioElement) ||
      parked.has(audio)
    )
      return;
    const duration = rampFiles.get(audio.getAttribute("src") ?? "")?.duration;
    if (duration !== undefined && invalidRamp(audio, duration))
      useAuthoredAudio();
  };
  if (rampFiles.size) {
    const inspectRamp = (event: Event) => watchRamp(event.target);
    document.addEventListener("loadedmetadata", inspectRamp, true);
    document.addEventListener("durationchange", inspectRamp, true);
    document.addEventListener("error", inspectRamp, true);
  }
  const loadRamp = (
    audio: HTMLAudioElement,
    duration: number,
    signal: AbortSignal,
  ) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const events = [
        "loadedmetadata",
        "loadeddata",
        "progress",
        "canplay",
        "error",
      ];
      const finish = (error?: Error) => {
        for (const name of events) audio.removeEventListener(name, inspect);
        signal.removeEventListener("abort", timeout);
        if (error) reject(error);
        else resolve();
      };
      const failure = () =>
        new Error("Prepared ramp audio could not be loaded.");
      const timeout = () => finish(failure());
      const inspect = () => {
        if (parked.has(audio) || invalidRamp(audio, duration))
          finish(failure());
        else if (
          audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          audio.buffered.length > 0
        )
          finish();
      };
      for (const name of events) audio.addEventListener(name, inspect);
      signal.addEventListener("abort", timeout, { once: true });
      audio.preload = "auto";
      if (
        audio.networkState === HTMLMediaElement.NETWORK_IDLE &&
        !audio.buffered.length
      )
        audio.load();
      inspect();
    });
  /** How long after a hand-back a clip still to come loads with the one on screen. */
  const HAND_BACK_SECONDS = 1;
  const PARKED = [
    "currentTime",
    "readyState",
    "networkState",
    "seeking",
    "paused",
    "preload",
    "play",
    "pause",
    "load",
  ];
  const park = (media: HTMLMediaElement) => {
    if (parked.has(media)) return;
    if (media instanceof HTMLVideoElement) deferredSeeks.delete(media);
    // While "playing", the time runs on like a real element's, so the runtime sees no drift.
    let time = mediaTime.get.call(media);
    let paused = true;
    let playedAt = 0;
    const now = () =>
      paused
        ? time
        : time + ((performance.now() - playedAt) / 1000) * media.playbackRate;
    // An element that already loaded gives its media back; its src stays in the DOM.
    const released =
      media.readyState > HTMLMediaElement.HAVE_NOTHING ||
      media.networkState === HTMLMediaElement.NETWORK_LOADING;
    if (released) {
      media.pause();
      media.srcObject = new MediaStream();
    }
    const entry = { released, preload: media.preload, asked: false };
    parked.set(media, entry);
    if (media instanceof HTMLVideoElement) {
      if (holds.has(media)) removeHold(media);
      const grading = win.__hf?.colorGrading;
      if (grading?.isGraded(media)) grading.setGrading(media, null);
    }
    const value = (get: () => unknown) => ({ configurable: true, get });
    Object.defineProperties(media, {
      currentTime: {
        configurable: true,
        get: now,
        set: (next: number) => {
          time = next;
          playedAt = performance.now();
        },
      },
      readyState: value(() => HTMLMediaElement.HAVE_ENOUGH_DATA),
      networkState: value(() => HTMLMediaElement.NETWORK_IDLE),
      seeking: value(() => false),
      paused: value(() => paused),
      // Keep the runtime's preload window up to date without opening a decoder.
      preload: {
        configurable: true,
        get: () => entry.preload,
        set: (preload: HTMLMediaElement["preload"]) => {
          entry.preload = preload;
        },
      },
      play: {
        configurable: true,
        value: () => {
          entry.asked = true;
          if (paused) {
            paused = false;
            playedAt = performance.now();
          }
          return Promise.resolve();
        },
      },
      pause: {
        configurable: true,
        value: () => {
          time = now();
          paused = true;
        },
      },
      load: { configurable: true, value: () => {} },
    });
  };
  const unpark = (media: HTMLMediaElement, load: boolean) => {
    const entry = parked.get(media);
    if (!entry) return;
    // Where the runtime put it while parked.
    const time = media.currentTime;
    const paused = media.paused;
    parked.delete(media);
    for (const name of PARKED) Reflect.deleteProperty(media, name);
    media.preload = load ? "auto" : entry.preload;
    if (entry.released && entry.early === undefined) media.srcObject = null;
    // Load where the runtime will want it, its media start for a clip still to come, so the
    // cut never waits for a seek.
    if (load) {
      const time = expectedMediaTime(media);
      if (time !== null) mediaTime.set.call(media, time);
    } else if (
      media instanceof HTMLVideoElement &&
      media.isConnected &&
      paused &&
      // Playback starts it from the frame it loaded at; seeking it again would stop for that.
      !(entry.early !== undefined && win.__player?.isPlaying())
    )
      // A video given back rests where the runtime put it, placed by its frame grid like any
      // paused seek. The runtime takes it as already there: within its tolerance it would not
      // seek again, and a grid that came while it was parked never placed it.
      mediaTime.set.call(media, time);
    if (rampFiles.size) watchRamp(media);
    // The runtime waits for a play it asked of the stand-in to answer before asking again. The
    // element is paused, as a real one would report once that request ended.
    if (entry.asked && media.paused) media.dispatchEvent(new Event("pause"));
    // The runtime gives up waiting for the copy of a file the browser cannot play while it is
    // parked. The error it answers by asking for that copy came before then, or was ignored.
    if (media.error) media.dispatchEvent(new Event("error"));
  };
  const nativePreload = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    "preload",
  )!;
  let handBack: number | null = null;
  /**
   * A parked video takes a while to load its file again, and playback would stop for it. Load the
   * ones on screen where the pipeline hands back, or soon after, resting where they will play from.
   */
  const loadForHandBack = () => {
    for (const [media, entry] of parked) {
      if (!(media instanceof HTMLVideoElement)) continue;
      const clip = win.__hf?.clipWindow?.(media);
      const at =
        handBack !== null &&
        clip &&
        pipelineActive &&
        drawnByPipeline(media) &&
        clip.start < handBack + HAND_BACK_SECONDS &&
        clip.end > handBack
          ? handBack
          : undefined;
      if (at === entry.early) continue;
      const loaded = entry.early !== undefined;
      entry.early = at;
      if (at === undefined) {
        media.srcObject = new MediaStream();
        entry.released = true;
        continue;
      }
      if (!loaded) {
        nativePreload.set!.call(media, "auto");
        if (entry.released) media.srcObject = null;
      }
      const time = expectedMediaTime(media, at);
      if (time !== null) mediaTime.set.call(media, time);
    }
  };
  // Inert alternates still have timing attributes. Park them so the runtime neither opens
  // a decoder nor waits for a first picture from a file this row is not using.
  win.__cutroomAuditionResident = (media, needed) => {
    const resident =
      needed &&
      !(
        pipelineActive &&
        media instanceof HTMLVideoElement &&
        drawnByPipeline(media)
      );
    if (resident) unpark(media, false);
    else park(media);
    return resident;
  };

  const rootMedia = <Kind extends "video" | "audio">(kind: Kind) =>
    document.querySelectorAll<HTMLElementTagNameMap[Kind]>(
      `${ROOT_COMPOSITION} > ${kind}`,
    );
  /** `src` is the file its owner names while it plays the run's own. */
  let audioRun: (AudioRun & { src: string; release(): void }) | null = null;
  const bindAudioRun = async () => {
    const setRun = win.__hf?.setAudioRun;
    const query = new URL(location.href).searchParams;
    const doc = query.get("document");
    if (
      audioFailed ||
      query.has("cutroom-native-ramp") ||
      !canReplaceAudio ||
      !setRun ||
      !doc ||
      !timingRevision ||
      !confirmedStructure ||
      audioRun ||
      playRequested ||
      capturePage ||
      !capability
    )
      return;
    const revision = timingRevision;
    const before = seeks;
    const audio = [...rootMedia("audio")];
    for (const owner of audio) {
      const src = owner.getAttribute("src");
      if (
        !src ||
        !/^[^?#]+(?:\.wav|\.mkv\?cutroom-sound=1)$/i.test(src) ||
        Number(owner.dataset.start) !== 0 ||
        owner.muted
      )
        continue;
      const track = audio.filter(
        (el) => el.dataset.trackIndex === owner.dataset.trackIndex,
      );
      if (
        track.length < 2 ||
        track[0] !== owner ||
        track.some((el) => el.getAttribute("src") !== src)
      )
        continue;
      const group = document.getElementById(owner.dataset.audioGroup ?? "");
      if (
        !group ||
        group.tagName !== "HF-AUDIO-GROUP" ||
        group.dataset.cutroomTrack !== owner.dataset.trackIndex ||
        group.matches(
          "[data-automation],[data-fx-chain],[data-hidden],[data-muted]",
        )
      )
        continue;
      const url = new URL(owner.src);
      if (
        url.origin !== location.origin ||
        !url.pathname.startsWith(`${capability}preview/`)
      )
        continue;
      url.searchParams.set("document", doc);
      url.searchParams.set("cutroom-pcm-plan", revision);
      const plan: PcmPlan | null = await fetch(url)
        .then((response) => (response.status === 200 ? response.json() : null))
        .catch(() => null);
      if (!plan || plan.pieces.length !== track.length) continue;
      if (
        retired ||
        playRequested ||
        before !== seeks ||
        revision !== timingRevision ||
        audioRun ||
        confirmedStructure !== liveStructure()
      )
        return;
      // The server accepts a saved time within half a microsecond (0.024 samples) of its sample. The
      // page reads it and adds start and length in floating point, which moves a time under a million
      // seconds by far less than 0.0001 samples, so half a microsecond plus that still names it.
      const at = (seconds: number, sample: number) =>
        Math.abs(seconds * 48000 - sample) <= 0.0241;
      for (const [i, el] of track.entries()) {
        const piece = plan.pieces[i]!;
        const clip = win.__hf?.clipWindow?.(el);
        if (
          !clip ||
          el.dataset.hfCutroomClipId !== piece.id ||
          !at(clip.start, piece.start) ||
          !at(clip.end, piece.end) ||
          !at(Number(el.dataset.mediaStart ?? 0), piece.from) ||
          Number(el.dataset.volume ?? 1) !== (piece.gain ?? 1) ||
          Number(el.dataset.fadeIn ?? 0) !== (piece.fades?.fadeIn ?? 0) ||
          Number(el.dataset.fadeOut ?? 0) !== (piece.fades?.fadeOut ?? 0) ||
          el.dataset.audioGroup !== group.id ||
          el.muted ||
          el.loop
        )
          return;
      }
      url.searchParams.delete("cutroom-pcm-plan");
      url.searchParams.set("cutroom-pcm", plan.key);
      const followers = new Set(track.slice(1));
      stopRecording();
      for (const follower of followers) park(follower);
      owner.addEventListener("error", useAuthoredAudio, { once: true });
      owner.src = url.href;
      unpark(owner, false);
      audioRun = {
        owner,
        src,
        followers,
        end: plan.pieces.at(-1)!.end / 48000,
        release() {
          owner.removeEventListener("error", useAuthoredAudio);
          owner.pause();
          setRun(null);
          if (owner.getAttribute("src") !== url.href)
            throw new Error("The preview audio source changed.");
          if (pipelineActive) park(owner);
          owner.setAttribute("src", src);
          audioRun = null;
          if (!pipelineActive)
            for (const follower of followers) unpark(follower, false);
        },
      };
      setRun(audioRun);
      return;
    }
  };
  /** What followed each sound this page let go, so an Undo puts it back in its place. */
  const soundPlaces = new Map<string, ChildNode | null>();
  /** What this page played before it took newer sounds, for an Undo. */
  let soundsBeneath: { signature: string; sounds: PreviewSound[] } | null =
    null;
  /** The mix an Undo took this page back from, which a refused Undo returns to. */
  let undoneMix: string | null = null;
  /** Those of them this page no longer has, loaded where an Undo would play them. */
  const spareSounds = new Map<string, HTMLAudioElement>();
  /** Sounds rolling unheard until they join, which nothing else may seek. */
  let rollingSounds: ReadonlyMap<string, HTMLAudioElement> = new Map();
  /** Those already rolling for an edit the timeline shows, before its save says how they play. */
  let earlySounds = new Map<string, HTMLAudioElement>();
  /** Rolling sounds that are heard already, in place of what the edit took away. */
  const heardEarly = new Set<HTMLAudioElement>();
  const quietEarly = (audio: HTMLAudioElement) => {
    if (heardEarly.delete(audio)) win.__hf?.hearSound?.(audio, false);
  };
  /** A sound's element in a document of its own, where it loads nothing. */
  const parseMarkup = ({ id, values, html }: PreviewSound) => {
    const template = document.createElement("template");
    template.innerHTML = html;
    const made = template.content.firstElementChild;
    if (
      made?.localName !== "audio" ||
      template.content.childNodes.length !== 1 ||
      clipId(made as HTMLAudioElement) !== id
    )
      return null;
    for (const [name, value] of Object.entries(values))
      if (value !== null) made.setAttribute(name, value);
    return made as HTMLAudioElement;
  };
  const parseSound = (sound: PreviewSound) => {
    const parsed = parseMarkup(sound);
    return parsed && document.importNode(parsed, true);
  };
  const playedSounds = (names: readonly string[]): PreviewSound[] =>
    [...rootMedia("audio")].map((element) => ({
      id: clipId(element)!,
      values: Object.fromEntries(
        names.map((name) => [name, element.getAttribute(name)]),
      ) as PreviewSound["values"],
      html: element.outerHTML,
    }));
  /** How long after now a playing page must sound the same with an edit as without it. */
  const STEADY_SECONDS = 0.5;
  /**
   * Plays the saved timeline's sounds from here on, without stopping what plays. False, with
   * nothing changed, when the page must keep its own. An edit behind the playhead changes what is
   * heard now, so it `mayRestart` the mix. A `loaded` sound replaces the page's own.
   */
  const joinSounds = (
    sounds: readonly PreviewSound[],
    mayRestart: boolean,
    loaded: ReadonlyMap<string, HTMLAudioElement>,
  ) => {
    const root = document.querySelector(ROOT_COMPOSITION);
    const join = win.__hf?.joinSounds;
    const audio = [...rootMedia("audio")];
    const current = new Map(audio.map((element) => [clipId(element), element]));
    if (
      !root ||
      !join ||
      current.has(null) ||
      current.size !== audio.length ||
      audio.some((element) =>
        element.hasAttribute("data-cutroom-version-owner"),
      )
    )
      return false;
    const time = win.__player?.getTime() ?? 0;
    const endOf = (values: PreviewSound["values"]) =>
      Number(values["data-start"]) + Number(values["data-duration"]);
    // A cut at or behind the playhead leaves its later piece to the element already playing it.
    const covered: {
      element: HTMLAudioElement;
      values: PreviewSound["values"];
    }[] = [];
    const coveredIds = new Set<string>();
    const joinedValues = new Map<string, PreviewSound["values"]>();
    for (const { id, values } of sounds) {
      const element = current.get(id);
      if (!element) continue;
      // A joined file stops at its splice. Extending the tag for one of
      // its clips cannot make the file play the restored words after it.
      if (element === audioRun?.owner || audioRun?.followers.has(element))
        continue;
      const start = Number(element.dataset.start);
      let end = endOf(values);
      if (
        element.dataset.start !== values["data-start"] ||
        (element.dataset.mediaStart ?? null) !== values["data-media-start"] ||
        element.hasAttribute("data-playback-rate") ||
        time < start ||
        time >= start + Number(element.dataset.duration) ||
        end >= time + STEADY_SECONDS
      )
        continue;
      let last: PreviewSound["values"] | undefined;
      while (end < time + STEADY_SECONDS) {
        const piece = sounds.find((sound) => {
          if (
            current.has(sound.id) ||
            coveredIds.has(sound.id) ||
            Math.abs(Number(sound.values["data-start"]) - end) > 0.0001 ||
            Math.abs(
              Number(sound.values["data-media-start"] ?? 0) -
                Number(values["data-media-start"] ?? 0) -
                (Number(sound.values["data-start"]) - start),
            ) > 0.0001 ||
            sound.values["data-fade-in"]
          )
            return false;
          const markup = parseSound(sound);
          return (
            !!markup &&
            [
              "src",
              "data-track-index",
              "data-audio-group",
              "data-volume",
              "data-fx-chain",
              "data-playback-rate",
              "data-hidden",
            ].every(
              (name) =>
                markup.getAttribute(name) === element.getAttribute(name),
            )
          );
        });
        if (!piece) break;
        coveredIds.add(piece.id);
        covered.push({ element, values: piece.values });
        last = piece.values;
        end = endOf(last);
      }
      if (last)
        joinedValues.set(id, {
          ...values,
          "data-duration": String(end - start),
          "data-end": String(end),
          "data-automation": element.getAttribute("data-automation"),
          "data-fade-out": last["data-fade-out"],
        });
    }
    const changed: {
      element: HTMLAudioElement;
      values: Record<string, string | null>;
    }[] = [];
    const added: { element: HTMLAudioElement; place(): void }[] = [];
    const next = new Map<HTMLAudioElement, PreviewSound["values"]>();
    let previous: HTMLAudioElement | undefined;
    for (const { id, values: saved, html } of sounds) {
      if (coveredIds.has(id)) continue;
      const values = joinedValues.get(id) ?? saved;
      let element = loaded.has(id) ? undefined : current.get(id);
      if (element) {
        const old = element;
        const differ = Object.entries(values).filter(
          ([name, value]) => old.getAttribute(name) !== value,
        );
        if (differ.length)
          changed.push({ element, values: Object.fromEntries(differ) });
      } else {
        const made =
          loaded.get(id) ??
          ((mayRestart && spareSounds.get(id)) ||
            parseSound({ id, values, html }));
        if (!made) return false;
        element = made;
        const before = previous;
        added.push({
          element: made,
          place() {
            const place = soundPlaces.get(id);
            if (place?.parentNode === root) place.before(made);
            else if (before) before.after(made);
            else root.append(made);
          },
        });
      }
      next.set(element, values);
      previous = element;
    }
    const removed = audio.filter((element) => !next.has(element));
    // A run plays its clips as one file, which holds only while each keeps its place in it.
    let run = audioRun;
    if (run) {
      const kept: HTMLMediaElement[] = [];
      let end = 0;
      const level = next.get(run.owner);
      for (const element of [run.owner, ...run.followers]) {
        const values = next.get(element as HTMLAudioElement);
        if (
          !values ||
          element.getAttribute("data-volume") !== values["data-volume"] ||
          values["data-hidden"] !== level?.["data-hidden"] ||
          element.getAttribute("data-fade-in") !== values["data-fade-in"] ||
          element.getAttribute("data-fade-out") !== values["data-fade-out"] ||
          (values["data-fade-out"] &&
            element.dataset.duration !== values["data-duration"]) ||
          element.dataset.start !== values["data-start"] ||
          (element.dataset.mediaStart ?? null) !== values["data-media-start"]
        )
          break;
        kept.push(element);
        const window = win.__hf?.clipWindow?.(element);
        if (!window) return false;
        const cut = Number(values["data-duration"]);
        const same = element.dataset.duration === values["data-duration"];
        end = same ? window.end : Math.min(window.end, window.start + cut);
        if (!same) break;
      }
      // The owner still points to the old mix. A restart can drop it only if
      // the edit also replaces the element, or its baked gain plays twice.
      if (!kept.length && (!mayRestart || next.has(run.owner))) return false;
      run = kept.length
        ? { ...run, followers: new Set(kept.slice(1)), end }
        : null;
    }
    const wasRecording = recording;
    if (wasRecording) stopRecording();
    // A new sound the playhead is near loads now; the runtime takes a parked one as loaded.
    for (const { element } of added)
      if (pipelineActive && Number(element.dataset.start) >= time + AUDIO_AHEAD)
        park(element);
      else element.preload = "auto";
    const places = removed.map(
      (element) => [clipId(element)!, element.nextSibling] as const,
    );
    // Without the pipeline nothing else gives back the sounds a run stood in for.
    const back = pipelineActive
      ? []
      : audio.filter(
          (element) =>
            parked.has(element) &&
            next.has(element) &&
            !run?.followers.has(element),
        );
    for (const element of back) {
      const clip = win.__hf?.clipWindow?.(element);
      unpark(element, !clip || nearPlayhead(clip.start, clip.end, time));
    }
    const update = { removed, added, changed, covered, run };
    const joined =
      join(update, STEADY_SECONDS) ||
      (mayRestart && (join(update, 0) || join(update, null)));
    if (joined) {
      audioRun = run;
      for (const [id, place] of places) soundPlaces.set(id, place);
      for (const { element } of added) spareSounds.delete(clipId(element)!);
      residentAudio(false);
      // Media near the playhead rests where its clip will start, so its cut never waits for a seek.
      for (const { element } of [...changed, ...added]) {
        const time = expectedMediaTime(element);
        if (
          element.paused &&
          !parked.has(element) &&
          time !== null &&
          Math.abs(element.currentTime - time) > 0.001
        )
          element.currentTime = time;
      }
      for (const element of removed) parked.delete(element);
    } else {
      for (const { element } of added) parked.delete(element);
      for (const element of back) park(element);
    }
    if (wasRecording) recordRuntime();
    return joined;
  };
  /** The newest request to take sounds, which an older one still loading gives way to. */
  let soundRequest = 0;
  /** What that request asks for, so asking for it again waits instead of loading it again. */
  let takingSounds: { signature: unknown; done: Promise<boolean> } | null =
    null;
  /** Stops sounds loaded away from the page and gives back their connections, unless they joined it. */
  const unload = (loaded: ReadonlyMap<string, HTMLAudioElement>) => {
    for (const audio of loaded.values()) {
      if (audio.isConnected) continue;
      quietEarly(audio);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
  };
  const soundReady = (audio: HTMLAudioElement) =>
    !audio.seeking && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  /**
   * Loads the new sounds playback is about to reach, away from the page: the runtime stops its
   * clock at a sound that is not loaded. Null when playback gets there first or a newer request
   * arrives, and the page keeps the sounds it has.
   */
  const loadNewSounds = async (sounds: readonly PreviewSound[]) => {
    const request = soundRequest;
    const loaded = new Map<string, HTMLAudioElement>();
    if (!playRequested) return loaded;
    const time = () => win.__player?.getTime() ?? 0;
    const present = new Set([...rootMedia("audio")].map(clipId));
    const from = time() + STEADY_SECONDS;
    let first = Infinity;
    for (const sound of sounds) {
      const start = Number(sound.values["data-start"]);
      if (present.has(sound.id) || start < from || start >= from + AUDIO_AHEAD)
        continue;
      const made = parseSound(sound);
      if (!made) continue;
      made.preload = "auto";
      made.currentTime = Number(sound.values["data-media-start"] ?? 0);
      loaded.set(sound.id, made);
      first = Math.min(first, start);
    }
    const ready = (audio: HTMLAudioElement) =>
      audio.error !== null || soundReady(audio);
    while (playRequested && ![...loaded.values()].every(ready)) {
      if (
        retired ||
        request !== soundRequest ||
        time() + STEADY_SECONDS >= first
      ) {
        unload(loaded);
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (request === soundRequest) return loaded;
    unload(loaded);
    return null;
  };
  const soundTime = (audio: HTMLAudioElement) =>
    win.__hf?.soundTime?.(audio) ?? audio.currentTime;
  /** How far ahead of playback a sound rests before it starts, which gives a loaded one time to seek. */
  const ROLL_LEAD = 0.05;
  /** The same for one that missed its start, and how soon a coming sound has to be ready. */
  const RESTART_LEAD = 0.3;
  /** Book both sides of an upcoming splice before a busy page can miss the cut. */
  const CUE_LEAD = 0.15;
  const followsRun = (audio: HTMLAudioElement, start: number) =>
    audioRun?.end === start &&
    audioRun.owner.dataset.trackIndex === audio.dataset.trackIndex;
  /** How far a rolling sound may be off the playhead when it joins. */
  const IN_STEP = 0.03;
  /** The same while it is brought closer, heard already: a gap is far easier to hear than this. */
  const HEARD_STEP = 0.1;
  /** How long playback may run on while a restart's sounds load, before the fresh page takes over. */
  const RESTART_LIMIT = 5;
  /**
   * Loads the sounds an edit behind the playhead moved, away from the page, and returns once those
   * heard now play along, unheard, so the restart never waits for them. Null when they never do or a
   * newer request arrives.
   */
  const loadMovedSounds = async (
    sounds: readonly PreviewSound[],
    latest: () => boolean,
    loaded = new Map<string, HTMLAudioElement>(),
  ) => {
    const time = () => win.__player?.getTime() ?? 0;
    const began = time();
    const current = new Map(
      [...rootMedia("audio")].map((element) => [clipId(element), element]),
    );
    const moved = sounds.flatMap((sound) => {
      const { id, values } = sound;
      const element = current.get(id);
      const start = Number(values["data-start"]);
      const end = start + Number(values["data-duration"]);
      const playedEnd =
        Number(element?.dataset.start) + Number(element?.dataset.duration);
      const inRun =
        !!element &&
        (audioRun?.owner === element || audioRun?.followers.has(element));
      // One that grows from an end already played, or from its place in a run, cannot play on.
      const plays =
        element?.dataset.start === values["data-start"] &&
        (element.dataset.mediaStart ?? null) === values["data-media-start"] &&
        (end <= playedEnd ||
          (!inRun && playedEnd > began + STEADY_SECONDS + RESTART_LEAD));
      return plays || end <= began || start >= began + AUDIO_AHEAD
        ? []
        : [{ sound, start, end }];
    });
    if (!moved.length) return loaded;
    // Each load holds one of the browser's few connections, so only what is about to play loads.
    const load = (sound: PreviewSound, at: number) => {
      const early =
        loaded !== earlySounds && takeEarlySound(sound, earlySounds);
      if (early) {
        early.preload = "auto";
        loaded.set(sound.id, early);
        return early;
      }
      const audio = spareSounds.get(sound.id) ?? parseSound(sound);
      if (!audio || !win.__hf?.rollSound?.(audio)) return null;
      spareSounds.delete(sound.id);
      audio.preload = "auto";
      restBeneath(audio, sound, at);
      loaded.set(sound.id, audio);
      // A cut can be closer than the next timer tick when the first seek finishes.
      if (expected) {
        if (soundReady(audio)) silenceGone();
        else audio.addEventListener("canplay", silenceGone, { once: true });
      }
      return audio;
    };
    const placed = new Set<HTMLAudioElement>();
    const inPlace = ({ sound, start, end }: (typeof moved)[number]) => {
      const now = time();
      if (end <= now || start > now + STEADY_SECONDS + RESTART_LEAD)
        return true;
      const audio =
        loaded.get(sound.id) ??
        load(sound, start > now ? start : now + IN_STEP);
      if (!audio) return false;
      if (audio.error) return true;
      if (!soundReady(audio)) return false;
      // Keep the sound booked against the joined file's own clock through
      // the splice, even if the save comes back just before it.
      if (start > now) return !expected || !followsRun(audio, start);
      const rate = Number(audio.getAttribute("data-playback-rate") ?? 1);
      const late =
        now -
        start -
        (soundTime(audio) - Number(sound.values["data-media-start"] ?? 0)) /
          rate;
      // Loaded, a sound skips ahead much faster than its first part took to arrive.
      if (audio.paused && Math.abs(late) > ROLL_LEAD && !placed.has(audio)) {
        placed.add(audio);
        restBeneath(audio, sound, now + ROLL_LEAD);
        return false;
      }
      if (Math.abs(late) > RESTART_LEAD * 2) {
        audio.pause();
        restBeneath(audio, sound, now + RESTART_LEAD);
        return false;
      }
      if (audio.paused) {
        if (late >= 0) {
          void audio.play().catch(() => {});
          if (expected) silenceGone();
        }
        return false;
      }
      // The media clock moves in blocks. Chasing its jitter can interrupt the first word.
      const inStep = Math.abs(late) < IN_STEP;
      const speed = inStep
        ? rate
        : rate * Math.min(2, Math.max(0.5, 1 + late * 5));
      if (audio.playbackRate !== speed) audio.playbackRate = speed;
      return inStep;
    };
    while (
      !retired &&
      playRequested &&
      latest() &&
      (loaded === earlySounds || time() <= began + RESTART_LIMIT)
    ) {
      // An early sound is played for as long as its save takes, past the start of the next one too.
      if (moved.map(inPlace).every(Boolean) && loaded !== earlySounds)
        return loaded;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    unload(loaded);
    return null;
  };
  /** A sound that rolls early, once its saved edit plays the same part of it there. */
  const takeEarlySound = (
    sound: PreviewSound,
    rolling: Map<string, HTMLAudioElement>,
  ) => {
    const audio = rolling.get(sound.id);
    const saved = audio && parseMarkup(sound);
    if (
      !saved ||
      saved.getAttribute("src") !== audio.getAttribute("src") ||
      ["data-start", "data-media-start", "data-playback-rate"].some(
        (name) =>
          Math.abs(
            Number(saved.getAttribute(name)) - Number(audio.getAttribute(name)),
          ) > SAME_PLACE,
      )
    )
      return null;
    rolling.delete(sound.id);
    for (const { name } of [...audio.attributes])
      if (!saved.hasAttribute(name)) audio.removeAttribute(name);
    for (const { name, value } of saved.attributes)
      if (audio.getAttribute(name) !== value) audio.setAttribute(name, value);
    return audio;
  };
  /** How far apart two clips' times may be, in seconds, and still be the same. */
  const SAME_PLACE = 0.01;
  /** What the shown timeline plays near the playhead, from before its save until the page has it. */
  let expected: {
    sounds: (ExpectedSound & {
      src: string | null | undefined;
      track: string | undefined;
    })[];
    from: number;
    until: number;
    audio: HTMLAudioElement[];
    silenced?: ReadonlySet<HTMLAudioElement>;
    timer?: number;
  } | null = null;
  const srcOf = (element: HTMLAudioElement | undefined) =>
    element && audioRun?.owner === element
      ? audioRun.src
      : element?.getAttribute("src");
  /** Whether an element plays the same moment of the same file as a sound of the shown timeline. */
  const playsSound = (
    element: HTMLAudioElement,
    sound: NonNullable<typeof expected>["sounds"][number],
    time: number,
  ) => {
    const start = Number(element.dataset.start);
    const at = Math.max(time, start);
    const rate = Number(element.dataset.playbackRate ?? 1);
    const from = start - Number(element.dataset.mediaStart ?? 0) / rate;
    return (
      (sound.src
        ? sound.src === srcOf(element) &&
          sound.track === element.dataset.trackIndex
        : sound.id === clipId(element)) &&
      sound.rate === rate &&
      sound.start <= at + SAME_PLACE &&
      at < sound.start + sound.duration &&
      Math.abs(sound.start - sound.mediaStart / rate - from) < SAME_PLACE
    );
  };
  /** Silences what plays only in the timeline before the edit, and lets what plays instead be heard. */
  const silenceGone = () => {
    if (!expected) return;
    const time = win.__player?.getTime() ?? 0;
    if (
      retired ||
      !pipelineActive ||
      time < expected.from ||
      time > expected.until
    ) {
      forgetExpected();
      return;
    }
    const { sounds, audio } = expected;
    // One WAV element plays the whole joined track. Past the first cut, the clip
    // under the playhead tells us which part of the recording that element plays.
    const run = audioRun;
    const piece =
      run &&
      audio.find(
        (element) =>
          run.followers.has(element) &&
          time >= Number(element.dataset.start) &&
          time < endOfSound(element),
      );
    const placement = (element: HTMLAudioElement) =>
      piece && element === run?.owner ? piece : element;
    const gone = new Set(
      audio.filter(
        (element) =>
          !sounds.some((sound) => playsSound(placement(element), sound, time)),
      ),
    );
    expected.silenced = gone;
    win.__hf?.silenceSounds?.(gone);
    for (const [id, element] of [...earlySounds, ...rollingSounds]) {
      const sound = sounds.find((sound) => sound.id === id);
      if (!sound) {
        quietEarly(element);
        continue;
      }
      const cue =
        time < sound.start &&
        sound.start - time <= CUE_LEAD &&
        soundReady(element);
      const at = cue ? sound.start : time;
      const heard =
        !!win.__player?.isPlaying() &&
        !element.isConnected &&
        (cue || !element.paused) &&
        !element.seeking &&
        !element.hasAttribute("data-automation") &&
        !element.hasAttribute("data-cutroom-version-owner") &&
        at >= sound.start &&
        at < sound.start + sound.duration &&
        Math.abs(
          (soundTime(element) - sound.mediaStart) / sound.rate -
            (element.paused ? 0 : time - sound.start),
        ) < HEARD_STEP &&
        !audio.some(
          (playing) =>
            at >= Number(playing.dataset.start) &&
            at < endOfSound(playing) &&
            playsSound(placement(playing), sound, at),
        );
      if (!heard) quietEarly(element);
      else if (!heardEarly.has(element)) {
        heardEarly.add(element);
        win.__hf?.hearSound?.(element, true);
        if (cue && element.paused)
          void element.play().catch(() => quietEarly(element));
      }
    }
    return gone.size ? gone : undefined;
  };
  /** When an element's sound ends, which for a run's owner is the end of the run. */
  const endOfSound = (element: HTMLAudioElement) =>
    element === audioRun?.owner
      ? audioRun.end
      : Number(element.dataset.start) + Number(element.dataset.duration);
  /** The page's sounds near the playhead, whose place in the timeline alone says what they play. */
  const placedSounds = (from: number, until: number) =>
    [...rootMedia("audio")].filter(
      (element) =>
        Number(element.dataset.start) < until &&
        endOfSound(element) > from &&
        !element.hasAttribute("data-cutroom-version-owner") &&
        !element.dataset.automation?.includes('"rate"'),
    );
  const forgetExpected = () => {
    if (expected) clearInterval(expected.timer);
    expected = null;
    unload(earlySounds);
    earlySounds = new Map();
    win.__hf?.silenceSounds?.(new Set());
  };
  // A paused playhead cannot cross a cut. Keep the mute, but stop polling the audio graph.
  const syncExpectedTimer = () => {
    if (!expected) return;
    if (playRequested && pipelineActive && !retired)
      expected.timer ??= window.setInterval(silenceGone, 15);
    else {
      clearInterval(expected.timer);
      expected.timer = undefined;
      heardEarly.forEach(quietEarly);
    }
  };
  /** Stops what the shown timeline no longer plays, and gets what it plays instead ready. */
  const expectSounds = (line: ExpectedLine | undefined) => {
    const run = audioRun;
    const pending = expected?.silenced?.size;
    prepareSounds(line);
    // A new cut can shorten the joined stream. Undo can need its old players again.
    if (run !== audioRun || pending) residentAudio(false);
  };
  const prepareSounds = (line: ExpectedLine | undefined) => {
    if (!line) {
      if (expected) forgetExpected();
      return;
    }
    const { sounds, until } = line;
    const rolling = earlySounds;
    earlySounds = new Map();
    forgetExpected();
    const early = earlySounds;
    if (!pipelineActive || retired || rampFiles.size) {
      unload(rolling);
      return;
    }
    const time = win.__player?.getTime() ?? 0;
    const page = new Map(
      [...rootMedia("audio")].map((element) => [clipId(element), element]),
    );
    const from = time - STEADY_SECONDS;
    expected = {
      sounds: sounds.map((sound) => {
        // Synced copies of a take can have different gain or be disabled separately.
        const source = page.get(sound.id) ?? page.get(sound.like ?? "");
        return {
          ...sound,
          src: srcOf(source),
          track: source?.dataset.trackIndex,
        };
      }),
      from,
      until,
      audio: placedSounds(from, until),
    };
    // A picture-only edit leaves the mix alone. No timers or spare media are needed.
    if (
      expected.audio.length === sounds.length &&
      expected.sounds.every((sound) => {
        const element = page.get(sound.id);
        return (
          element &&
          Math.abs(Number(element.dataset.start) - sound.start) < SAME_PLACE &&
          Math.abs(sound.start + sound.duration - endOfSound(element)) <
            SAME_PLACE &&
          playsSound(element, sound, Math.max(time, sound.start))
        );
      })
    ) {
      expected = null;
      unload(rolling);
      return;
    }
    const gone = silenceGone();
    if (!expected) {
      unload(rolling);
      return;
    }
    // One joined stream has one audio gate. Return the affected clips to the
    // mixer now so it can close that gate on the cut, even during a slow save.
    const run = audioRun;
    if (run && gone) {
      const change = expected.audio.find(
        (element) =>
          gone.has(element) &&
          run.followers.has(element) &&
          Number(element.dataset.start) > time,
      );
      if (change) {
        const followers = new Set<HTMLMediaElement>();
        for (const element of run.followers) {
          if (element === change) break;
          followers.add(element);
        }
        const next = { ...run, followers, end: Number(change.dataset.start) };
        if (
          win.__hf?.joinSounds?.(
            { added: [], removed: [], covered: [], changed: [], run: next },
            0,
          )
        )
          audioRun = next;
      }
    }
    syncExpectedTimer();
    const ready = expected.sounds.flatMap(
      ({ id, like, src, start, duration, mediaStart }): PreviewSound[] => {
        const twin = page.get(like ?? "");
        if (!twin || !src) return [];
        const template = document.createElement("template");
        template.innerHTML = twin.outerHTML;
        const copy = template.content.firstElementChild!;
        copy.id = id;
        copy.setAttribute("src", src);
        return [
          {
            id,
            html: copy.outerHTML,
            values: {
              "data-start": String(start),
              "data-duration": String(duration),
              "data-end": String(start + duration),
              "data-media-start": String(mediaStart),
            } as PreviewSound["values"],
          },
        ];
      },
    );
    // The save repeats what the edit showed, and what rolls for it already goes on.
    for (const sound of ready) {
      const audio = takeEarlySound(sound, rolling);
      if (audio) early.set(sound.id, audio);
    }
    unload(rolling);
    if (playRequested)
      void loadMovedSounds(ready, () => early === earlySounds, early);
  };
  /** A start a frame before a splice can leave less time than the first seek needs. */
  const waitForSplice = () => {
    if (!expected || !audioRun) return;
    const lead = audioRun.end - (win.__player?.getTime() ?? 0);
    if (lead <= 0 || lead > CUE_LEAD) return;
    const next = [...earlySounds.values()].find((el) =>
      followsRun(el, Number(el.dataset.start)),
    );
    if (!next || next.error || soundReady(next)) return;
    const signal = AbortSignal.timeout(ROLL_LEAD * 1000);
    return new Promise<void>((resolve) => {
      const done = () => resolve();
      signal.addEventListener("abort", done, { once: true });
      for (const event of ["canplay", "error", "emptied"])
        next.addEventListener(event, done, { signal });
    });
  };
  /** Takes the sounds a request names, or those an Undo goes back to; false when the page keeps its own. */
  const takeSounds = async (data: object, signature: unknown) => {
    const request = (soundRequest += 1);
    const loaded =
      "sounds" in data &&
      Array.isArray(data.sounds) &&
      pipelineActive &&
      signature !== undoneMix
        ? await loadNewSounds(data.sounds as PreviewSound[])
        : new Map<string, HTMLAudioElement>();
    const shown = state().mixSignature;
    const sounds =
      "sounds" in data && Array.isArray(data.sounds)
        ? (data.sounds as PreviewSound[])
        : signature === soundsBeneath?.signature
          ? soundsBeneath?.sounds
          : undefined;
    const names = Object.keys(sounds?.[0]?.values ?? {});
    const before =
      soundsBeneath ??
      (typeof shown === "string" && names.length
        ? { signature: shown, sounds: playedSounds(names) }
        : null);
    const goesBack =
      signature === soundsBeneath?.signature || signature === undoneMix;
    const take = (
      loaded: ReadonlyMap<string, HTMLAudioElement> | null,
      mayRestart: boolean,
    ) =>
      !!sounds &&
      !!loaded &&
      pipelineActive &&
      !updatingTiming &&
      !rampFiles.size &&
      !audioFailed &&
      confirmedStructure !== null &&
      "shown" in data &&
      data.shown === state().mixSignature &&
      typeof signature === "string" &&
      joinSounds(sounds, mayRestart, loaded);
    let applied = take(loaded, goesBack && !playRequested);
    if (!applied && sounds && playRequested && request === soundRequest) {
      const moved = new Map<string, HTMLAudioElement>();
      rollingSounds = moved;
      // From here on the saved edit says what to load.
      const early = earlySounds;
      earlySounds = new Map(early);
      early.clear();
      const rolls = await loadMovedSounds(
        sounds,
        () => request === soundRequest,
        moved,
      );
      if (request === soundRequest)
        applied = take(rolls ?? (goesBack ? loaded : null), true);
      if (applied) {
        for (const audio of moved.values()) heardEarly.delete(audio);
      } else if (
        rolls &&
        expected &&
        playRequested &&
        request === soundRequest
      ) {
        // A fresh page must take over. Keep playing the edit while it loads.
        for (const [id, audio] of moved) {
          if (earlySounds.has(id)) continue;
          earlySounds.set(id, audio);
          moved.delete(id);
        }
        expectSounds(expected);
      }
      unload(moved);
      if (rollingSounds === moved) rollingSounds = new Map();
    }
    if (applied && expected) {
      // A newer edit may wait behind this one.
      expected.audio = placedSounds(expected.from, expected.until);
      if (!silenceGone()) forgetExpected();
    }
    if (loaded) unload(loaded);
    if (applied) {
      const wentBack = before?.signature === signature;
      soundsBeneath = wentBack ? null : before;
      undoneMix = wentBack && typeof shown === "string" ? shown : null;
      residentAudio(false);
      document
        .querySelector('meta[name="cutroom-mix-signature"]')
        ?.setAttribute("content", String(signature));
    }
    return applied;
  };
  /** Sound near the playhead stays loaded; the rest waits until the playhead comes near. */
  const AUDIO_BEHIND = 2;
  const AUDIO_AHEAD = 8;
  const nearPlayhead = (start: number, end: number, time: number) =>
    end > time - AUDIO_BEHIND && start < time + AUDIO_AHEAD;
  /** The sounds an Undo would play near the playhead, by clip. */
  const nearBeneath = (time: number) =>
    new Map(
      soundsBeneath?.sounds
        .filter(({ values }) => {
          const start = Number(values["data-start"]);
          return nearPlayhead(
            start,
            start + Number(values["data-duration"]),
            time,
          );
        })
        .map((sound) => [sound.id, sound]),
    );
  /** Rests a sound where an Undo now would play it from, which also loads what follows. */
  const restBeneath = (
    element: HTMLAudioElement,
    { values }: PreviewSound,
    time: number,
  ) => {
    const at =
      Number(values["data-media-start"] ?? 0) +
      Math.max(0, time - Number(values["data-start"])) *
        Number(element.getAttribute("data-playback-rate") ?? 1);
    const loading =
      element.seeking ||
      (element.networkState === HTMLMediaElement.NETWORK_LOADING &&
        element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA);
    if (!loading && Math.abs(element.currentTime - at) > 0.001)
      element.currentTime = at;
  };
  /**
   * Keeps the sounds an Undo brings back loaded. The server is busy with the edit's new page then,
   * so a sound that had to load would stay silent for as long as that takes.
   */
  const keepSpareSounds = (
    beneath: ReturnType<typeof nearBeneath>,
    time: number,
  ) => {
    for (const [id, spare] of spareSounds)
      if (!beneath.has(id)) {
        spare.removeAttribute("src");
        spare.load();
        spareSounds.delete(id);
      }
    if (!beneath.size) return;
    const present = new Set([...rootMedia("audio")].map(clipId));
    for (const [id, sound] of beneath) {
      if (present.has(id) || rollingSounds.has(id) || earlySounds.has(id))
        continue;
      let spare = spareSounds.get(id);
      if (!spare) {
        const made = parseSound(sound);
        if (!made) continue;
        made.preload = "auto";
        spareSounds.set(id, made);
        spare = made;
      }
      restBeneath(spare, sound, time);
    }
  };
  const residentAudio = (moving: boolean) => {
    if (!pipelineActive) return;
    const time = win.__player?.getTime() ?? 0;
    const beneath = nearBeneath(time);
    if (!moving) keepSpareSounds(beneath, time);
    for (const audio of rootMedia("audio")) {
      // A moving playhead can park a sound, but only a resting one can bring it back.
      if (moving && parked.has(audio)) continue;
      if (
        audioRun &&
        (audio === audioRun.owner || audioRun.followers.has(audio))
      )
        continue;
      if (audio.hasAttribute("data-cutroom-version-owner")) continue;
      const clip = win.__hf?.clipWindow?.(audio);
      const under = beneath.size ? beneath.get(clipId(audio)!) : undefined;
      const near = !clip || nearPlayhead(clip.start, clip.end, time) || !!under;
      if (!near) park(audio);
      // A moving playhead loads nothing new; it rests or plays soon enough.
      else if (!moving) {
        // Don't make the replacement sound compete for a connection with
        // the deleted clip or the old copy of the sound that moved.
        if (expected?.silenced?.has(audio) && parked.has(audio)) continue;
        unpark(audio, true);
        if (under && clip && clip.end <= time && audio.paused)
          restBeneath(audio, under, time);
      }
    }
  };
  let residency: number | undefined;
  const syncAudioResidency = () => {
    syncExpectedTimer();
    if (pipelineActive && playRequested && !retired) {
      residency ??= window.setInterval(() => residentAudio(false), 1000);
    } else {
      clearInterval(residency);
      residency = undefined;
    }
  };
  // The runtime may replace one video in place when a source edit changes its grade, even
  // though the plan still names the same clip. Park the replacement and release the old entry.
  const pipelineMedia = new MutationObserver((records) => {
    for (const { addedNodes, removedNodes } of records) {
      for (const node of removedNodes)
        if (node instanceof HTMLVideoElement && !node.isConnected)
          unpark(node, false);
      for (const node of addedNodes)
        if (
          node instanceof HTMLVideoElement &&
          node.isConnected &&
          needsNoFile(node)
        )
          park(node);
    }
  });
  /** Parks the videos the pipeline draws and gives back the rest; true when one comes back. */
  const parkRootVideos = () => {
    if (!pipelineActive) return false;
    let released = false;
    for (const video of rootMedia("video"))
      if (needsNoFile(video) && !editPreloads.has(video)) park(video);
      else if (parked.has(video)) {
        unpark(video, false);
        released = true;
      }
    loadForHandBack();
    return released;
  };
  /** Whether the editor's canvas shows beneath what this page draws. */
  const showBeneath = (shown: boolean) => {
    const sheets = document.adoptedStyleSheets.filter(
      (sheet) => sheet !== pipelineSheet,
    );
    document.adoptedStyleSheets = shown ? [...sheets, pipelineSheet] : sheets;
  };
  /** True when media comes back, so the runtime must seek again for it to load and draw. */
  const setPipeline = (
    active: boolean,
    drawn: Set<string>,
    seeThrough = active,
  ) => {
    if (active)
      adjustment?.setOwnership(
        gradeBypass,
        document.querySelector(ROOT_COMPOSITION),
      );
    pipelineActive = active;
    pipelineDrawn = drawn;
    writePipelineSheet();
    showBeneath(seeThrough);
    syncAudioResidency();
    pipelineMedia.disconnect();
    if (active) {
      const root = document.querySelector(ROOT_COMPOSITION);
      if (root) pipelineMedia.observe(root, { childList: true });
      const released = parkRootVideos();
      if (document.querySelector(`video[${GRADE_ATTRIBUTE}]`)) {
        win.__hf?.colorGrading?.refresh();
        if (released && gradeBypass) writeGradeBypass();
      }
      residentAudio(false);
      win.__cutroomRefreshAudition?.();
      return released;
    }
    const released = parked.size > 0;
    for (const media of [...parked.keys()]) unpark(media, false);
    if (released && document.querySelector(`video[${GRADE_ATTRIBUTE}]`)) {
      win.__hf?.colorGrading?.refresh();
      if (gradeBypass) writeGradeBypass();
    }
    win.__cutroomRefreshAudition?.();
    adjustment?.setOwnership(gradeBypass, null);
    return released;
  };
  const holdStyle = document.createElement("style");
  holdStyle.textContent =
    // Chromium leaves a video's corners square under a zoom's perspective unless the element that
    // rounds them is drawn on a surface of its own, which any filter gives it.
    `:where(:root:has([data-cutroom-region*='"zoom"']) :is(video, :has(video))[style*="border-radius"]) { filter: brightness(1); }` +
    // A graded picture is converted before its grade, and its canvas copies this filter.
    `:where(video[data-cutroom-sd]:not([data-hf-color-grading-source-hidden])) { filter: ${canvasColourFilter}; }` +
    // Keep Chromium painting the video beneath the still. A hidden video can report
    // a decoded frame before its layer is ready to take over on Play. One pixel is enough, and
    // blending the whole masked video on a computer without a GPU would delay that frame.
    "video[data-cutroom-held]:has(+canvas:is([data-cutroom-playback-hold], [data-cutroom-settled-hold])) { mask-image: linear-gradient(transparent, transparent) !important; clip-path: inset(0 calc(100% - 1px) calc(100% - 1px) 0) !important; }" +
    "video[data-cutroom-held]:not(:has(+canvas:is([data-cutroom-playback-hold], [data-cutroom-settled-hold]))) { visibility: hidden !important; }" +
    "video[data-cutroom-held][data-cutroom-flow] { position: absolute !important; }" +
    // While a video seeks, the runtime shows a still copy and sets the video to display:none,
    // which cancels its transition animations. Its CSS adapter keeps their handles and its next
    // pause revives them beside the new ones, so each hold composes the fade once more. Hidden
    // in place, the video keeps its one animation per edge.
    "video[data-hf-seek-video]:is([data-transition-in], [data-transition-out]) { display: block !important; visibility: hidden !important; }";
  document.head.append(holdStyle);
  const cancelRelease = (video: HTMLVideoElement) => {
    const hold = holds.get(video);
    if (!hold) return;
    hold.cancelPlayback?.();
    clearTimeout(hold.timer);
    delete hold.cancelPlayback;
    delete hold.timer;
    hold.canvas.removeAttribute("data-cutroom-playback-hold");
    hold.canvas.removeAttribute("data-cutroom-settled-hold");
  };
  const removeHold = (video: HTMLVideoElement) => {
    cancelRelease(video);
    const hold = holds.get(video);
    if (hold) {
      hold.canvas.remove();
      // Detached canvases can still retain their backing pixels.
      hold.canvas.width = 0;
      hold.canvas.height = 0;
      hold.frame.close();
    }
    holds.delete(video);
    video.removeAttribute("data-cutroom-held");
    video.removeAttribute("data-cutroom-flow");
  };
  const captureFrames = (
    videos: HTMLVideoElement[],
    samples: Map<HTMLVideoElement, ProxySample>,
    expected: ReadonlyMap<
      HTMLVideoElement,
      { ordinal: bigint; source: PictureSource }
    >,
    wrong: Set<HTMLVideoElement>,
  ) => {
    const frames = new Map<HTMLVideoElement, VideoFrame>();
    try {
      for (const video of videos) {
        const frame = new VideoFrame(video);
        frames.set(video, frame);
        const picture = expected.get(video);
        if (
          picture &&
          pictures.presentedPicture(picture.source.index, frame.timestamp) !==
            picture.ordinal
        ) {
          wrong.add(video);
          for (const frame of frames.values()) frame.close();
          return null;
        }
        // Chromium can settle its seek clock while both APIs still carry the old picture.
        const sample = samples.get(video);
        const decoded = decodedSeeks.get(video);
        const presented = decoded?.timestamp;
        const confirmed = sample ? decoded?.confirmed : undefined;
        if (
          (sample && Math.abs(frame.timestamp - sample.start * 1e6) > 2) ||
          // Capture's source index already proved this picture. The compositor's callback
          // can still report the previous frame when a headless page reuses a decoder.
          (decoded &&
            !(capturePage && picture) &&
            !(
              presented !== undefined &&
              Math.abs(frame.timestamp - presented) <= 1
            ) &&
            !(
              confirmed !== undefined &&
              Math.abs(frame.timestamp - confirmed) <= 1
            ))
        ) {
          for (const frame of frames.values()) frame.close();
          return null;
        }
      }
      for (const video of videos) {
        const decoded = decodedSeeks.get(video);
        if (decoded) decoded.confirmed = frames.get(video)!.timestamp;
        if (decoded?.callback !== undefined) {
          cancelVideoFrame.call(video, decoded.callback);
          delete decoded.callback;
        }
      }
      return frames;
    } catch (error) {
      for (const frame of frames.values()) frame.close();
      if (error instanceof DOMException && error.name === "InvalidStateError")
        return null;
      throw error;
    }
  };
  // Chromium converts the primaries of a native video layer only with hardware compositing.
  const compositing = new URL(location.href).searchParams.get("cutroom-gpu");
  let managedPlayback = compositing === null ? undefined : compositing === "1";
  const managedNativeVideo = () => {
    if (managedPlayback !== undefined) return managedPlayback;
    // Outside the desktop app only check when a native video needs a colour conversion.
    const gl = new OffscreenCanvas(1, 1).getContext("webgl2");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    managedPlayback =
      !!gl &&
      !!info &&
      !softwareRenderer.test(
        String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)),
      );
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return managedPlayback;
  };
  /** Whether a video has standard-definition primaries, or null while it has no picture to read. */
  const isSd = (video: HTMLVideoElement) => {
    let frame: VideoFrame;
    try {
      frame = new VideoFrame(video);
    } catch (error) {
      if (
        error instanceof DOMException &&
        (error.name === "InvalidStateError" || error.name === "SecurityError")
      )
        return null;
      throw error;
    }
    const sd = frame.colorSpace.primaries === "smpte170m";
    frame.close();
    return sd;
  };
  // A software video layer does not perform the primaries conversion of a
  // hardware one. Keep the colour of its live picture in step with its hold.
  const nativeColour = (event: Event) => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    if (video.readyState < 2) {
      video.removeAttribute("data-cutroom-sd");
      return;
    }
    if (managedPlayback || !video.videoWidth) return;
    const sd = isSd(video);
    if (sd === null) return;
    video.toggleAttribute("data-cutroom-sd", sd && !managedNativeVideo());
  };
  const playedColours = new WeakMap<
    HTMLVideoElement,
    { source: string; canvas: HTMLCanvasElement | null }
  >();
  // WebGL reads a standard-definition video without converting its primaries, as a canvas does.
  win.__cutroomPlayedColours = (video) => {
    let played = playedColours.get(video);
    if (played?.source !== video.currentSrc) {
      const sd = isSd(video);
      if (sd === null) return null;
      played = {
        source: video.currentSrc,
        canvas: sd ? document.createElement("canvas") : null,
      };
      playedColours.set(video, played);
    }
    const { canvas } = played;
    if (!canvas) return null;
    if (canvas.width !== video.videoWidth) canvas.width = video.videoWidth;
    if (canvas.height !== video.videoHeight) canvas.height = video.videoHeight;
    const context = canvas.getContext("2d")!;
    context.filter = canvasColourFilter;
    context.globalCompositeOperation = "copy";
    context.drawImage(video, 0, 0);
    return canvas;
  };
  if (!capturePage && !managedPlayback) {
    for (const type of ["loadeddata", "emptied"])
      document.addEventListener(type, nativeColour, true);
  }
  /** Draws `frame` in place of `video`; the hold then owns the frame. */
  const showHold = (
    video: HTMLVideoElement,
    frame: VideoFrame,
    proxy: boolean,
  ) => {
    // The pipeline can take ownership while a native seek is waiting for a decoded frame.
    if (parked.has(video)) {
      frame.close();
      return;
    }
    cancelRelease(video);
    const previous = holds.get(video);
    video.removeAttribute("data-cutroom-held");
    try {
      const style = getComputedStyle(video);
      const canvas = previous?.canvas ?? document.createElement("canvas");
      canvas.setAttribute("data-cutroom-video-hold", "");
      const positioned =
        style.position === "absolute" || style.position === "fixed";
      const fixed: Record<string, string> = {
        "pointer-events": "none",
        ...(positioned ? { right: "auto", bottom: "auto" } : {}),
        // The hold converts its decoded frame before it is scaled. Copying
        // the live video's fallback filter would convert it again after scaling.
        ...(style.filter === canvasColourFilter ? { filter: "none" } : {}),
      };
      // Writing only what changed keeps a scrub's redraws free of style invalidation.
      for (const name of style) {
        if (/^(animation|transition)/.test(name)) continue;
        const value = fixed[name] ?? style.getPropertyValue(name);
        if (canvas.style.getPropertyValue(name) !== value)
          canvas.style.setProperty(name, value);
      }
      if (canvas.style.animation !== "none") canvas.style.animation = "none";
      if (canvas.style.transition !== "none") canvas.style.transition = "none";
      // Keep the source aspect ratio so the browser applies object-fit and
      // object-position exactly as it does to the replaced video element.
      const sourceWidth = video.videoWidth || frame.displayWidth;
      const sourceHeight = video.videoHeight || frame.displayHeight;
      let a = sourceWidth;
      let b = sourceHeight;
      while (b) [a, b] = [b, a % b];
      const unitWidth = sourceWidth / a;
      const unitHeight = sourceHeight / a;
      const scale = Math.min(
        a,
        Math.max(
          1,
          Math.ceil(
            devicePixelRatio *
              Math.max(
                video.clientWidth / unitWidth,
                video.clientHeight / unitHeight,
              ),
          ),
        ),
      );
      // Where object-fit ignores intrinsic size, a proxy frame keeps its own size and
      // the compositor scales it like the source.
      const own =
        proxy && ["fill", "contain", "cover"].includes(style.objectFit);
      const width = own
        ? frame.displayWidth
        : style.objectFit === "none"
          ? sourceWidth
          : unitWidth * scale;
      const height = own
        ? frame.displayHeight
        : style.objectFit === "none"
          ? sourceHeight
          : unitHeight * scale;
      // The editor asks for the picture at rest again right before Play. Drawing a 4K frame over
      // itself would hold up the first frames of playback.
      const drawn =
        !proxy &&
        previous?.source === video.currentSrc &&
        !previous.reloaded &&
        previous.frame.timestamp === frame.timestamp &&
        canvas.width === width &&
        canvas.height === height;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      // The canvas takes the video's place in flow, including flex/grid
      // layout and paint order. The hidden native video keeps decoding.
      if (!positioned) video.setAttribute("data-cutroom-flow", "");
      const context = canvas.getContext("2d");
      if (!context)
        throw new Error("The preview could not hold the video frame.");
      if (!drawn) {
        if (!proxy) context.clearRect(0, 0, canvas.width, canvas.height);
        context.filter =
          frame.colorSpace.primaries === "smpte170m"
            ? canvasColourFilter
            : "none";
        context.drawImage(frame, 0, 0, canvas.width, canvas.height);
      }
      if (video.nextElementSibling !== canvas) video.after(canvas);
      previous?.frame.close();
      holds.set(video, {
        canvas,
        frame,
        display: canvas.style.display,
        // A decoded editing proxy uses its own timestamps here, just like the callback.
        // A separate scrub proxy or an exported still has no comparable timestamp.
        source:
          proxy || captureFromSource(video) ? undefined : video.currentSrc,
      });
      canvas.toggleAttribute("data-cutroom-proxy", proxy);
      canvas.toggleAttribute(
        "data-cutroom-settled-hold",
        !proxy && !capturePage,
      );
    } finally {
      const hold = holds.get(video);
      if (hold) {
        video.setAttribute("data-cutroom-held", "");
        hold.canvas.style.setProperty("display", hold.display);
      }
    }
  };
  const browserHostile = (video: HTMLVideoElement) => {
    let path = new URL(video.currentSrc || video.src, location.href).pathname;
    try {
      path = decodeURIComponent(
        path.replace(/%(?![\da-f]{2})/gi, encodeURIComponent),
      );
    } catch {
      // An address that is not UTF-8 is compared as written.
    }
    return Object.entries(win.__HF_MEDIA_CODEC_MAP__ ?? {}).some(
      ([media, facts]) => facts.browserHostile && path.endsWith(media),
    );
  };
  /**
   * Paused editing proxies whose time falls in a piece the server has not made yet. On a busy
   * machine that can take minutes, so the picture goes ahead without them, as it does before the
   * proxy exists, and each one's frame is held when its piece comes.
   */
  const unmade = new Set<HTMLVideoElement>();
  /** Videos whose file the preview server no longer has. The picture goes ahead without them. */
  const offline = new WeakSet<HTMLVideoElement>();
  let offlineStyle: HTMLStyleElement | null = null;
  const onTheWeb = (media: HTMLVideoElement | HTMLImageElement) =>
    /^(?:https?:)?\/\//i.test(media.getAttribute("src") ?? "") &&
    new URL(media.src).origin !== new URL(document.baseURI).origin;
  /**
   * Draws the editor's offline sign on the video or picture itself, at its own layer, so the clips
   * above it still composite over it and its timing, opacity and transform still apply.
   */
  const signOffline = (media: HTMLVideoElement | HTMLImageElement) => {
    const root =
      document.querySelector('[data-composition-id][data-root="true"]') ??
      document.querySelector("[data-composition-id]");
    const width = Number(root?.getAttribute("data-width")) || 1920;
    const height = Number(root?.getAttribute("data-height")) || 1080;
    if (!offlineStyle) {
      offlineStyle = document.createElement("style");
      offlineStyle.textContent = `[data-cutroom-offline]{background-color:${offlineSign.body}!important;box-shadow:inset 0 0 0 ${Math.max(1, Math.round(width / 960))}px ${offlineSign.edge}!important;}img[data-cutroom-offline]{content:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E")!important;}`;
      document.head.append(offlineStyle);
    }
    const id = String(offlineStyle.childNodes.length);
    media.setAttribute("data-cutroom-offline", id);
    let name = (media.getAttribute("src") ?? "").split("/").at(-1) ?? "";
    try {
      name = decodeURIComponent(name);
    } catch {
      // A name with a bare % shows as written.
    }
    const shown =
      name.length > 40 ? `${name.slice(0, 19)}\u2026${name.slice(-19)}` : name;
    const text = shown.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 64"><g font-family="Inter, system-ui, sans-serif" text-anchor="middle"><text x="240" y="26" font-size="24" font-weight="600" fill="${offlineSign.words}">${onTheWeb(media) ? "Not downloaded" : "Media offline"}</text><text x="240" y="54" font-size="20" fill="${offlineSign.name}">${text}</text></g></svg>`;
    offlineStyle.append(
      `[data-cutroom-offline="${id}"]{background:url("data:image/svg+xml,${encodeURIComponent(svg)}") center/min(90%,${Math.max(width, height) / 2}px) auto no-repeat ${offlineSign.body}!important;}`,
    );
  };
  /** Whether a video is one of the open timeline's own clips, not a mounted scene's. */
  const timelineClip = (video: HTMLVideoElement) =>
    video.hasAttribute("data-hf-cutroom-clip-id") &&
    video.parentElement?.closest("[data-composition-id]") ===
      (document.querySelector('[data-composition-id][data-root="true"]') ??
        document.querySelector("[data-composition-id]"));
  /**
   * Sets failed videos aside when their file is gone, and rejects for any other failure, such as
   * a file that is present but cannot be decoded. A capture sets aside only the open timeline's
   * own clips, the ones the server can name beside the frame; a scene's missing file fails it.
   */
  const setAsideOffline = async (
    videos: Iterable<HTMLVideoElement>,
    failure: (src: string | null) => string,
  ) => {
    for (const video of videos) {
      const web = onTheWeb(video);
      const response = web
        ? null
        : await fetch(video.currentSrc, { method: "HEAD" }).catch(() => null);
      const named = timelineClip(video);
      if (web && capturePage && !named)
        throw new Error(
          `${failure(video.getAttribute("src"))} It is on the web, which the preview never loads. Download it into the project first.`,
        );
      if (!web && (response?.status !== 404 || (capturePage && !named)))
        throw new Error(failure(video.getAttribute("src")));
      offline.add(video);
      if (!capturePage) signOffline(video);
    }
  };
  /** A picture on the web is signed whatever stopped it; a project's own only when its file is gone. */
  const signPicture = async (picture: HTMLImageElement) => {
    const url = URL.parse(picture.currentSrc || picture.src, location.href);
    if (!url || !/^https?:$/.test(url.protocol)) return;
    if (url.origin === location.origin) {
      const response = await fetch(url, { method: "HEAD" }).catch(() => null);
      if (response?.status !== 404) return;
    }
    if (picture.isConnected && picture.complete && !picture.naturalWidth)
      signOffline(picture);
  };
  // A clip that fails while it is hidden or during playback is signed as soon as it fails, not at
  // the next paused picture, which reports any failure other than a missing file.
  if (!capturePage) {
    document.addEventListener(
      "error",
      (event) => {
        const media = event.target;
        if (media instanceof HTMLImageElement) return void signPicture(media);
        if (!(media instanceof HTMLVideoElement) || offline.has(media)) return;
        void setAsideOffline([media], () => "").catch(() => {});
      },
      true,
    );
    document.addEventListener(
      "load",
      ({ target }) => {
        if (target instanceof HTMLImageElement)
          target.removeAttribute("data-cutroom-offline");
      },
      true,
    );
  }
  const runtimeHold = () =>
    document.documentElement.hasAttribute("data-hf-preview-seek-hold");
  const hasPendingFootage = (visible?: HTMLVideoElement[]) =>
    unmade.size > 0 &&
    // Until the runtime commits the seek, visibility still describes the old picture.
    (runtimeHold() ||
      (visible ?? visibleVideos(true)).some((video) => unmade.has(video)));
  let footagePending = false;
  /** Tells the editor whether the picture lacks a frame that is still being made. */
  const reportUnmade = () => {
    const pending = hasPendingFootage();
    if (footagePending === pending) return;
    footagePending = pending;
    parent.postMessage(
      {
        source: "cutroom-preview",
        type: "footage-pending",
        pending: footagePending,
      },
      "*",
    );
  };
  // A paused seek checks the picture before and after several asynchronous waits. Reuse only
  // the list of elements. Their visibility, grading, parking and readiness can all change in place.
  let videoList: HTMLVideoElement[] | undefined;
  const forgetVideos = () => {
    videoTree.disconnect();
    videoList = undefined;
  };
  const videoTree = new MutationObserver(forgetVideos);
  const documentVideos = () => {
    // A scene can replace a video and seek again before the observer callback runs.
    if (videoList && !videoTree.takeRecords().length) return videoList;
    const videos = Array.from(document.querySelectorAll("video"));
    if (!retired) {
      videoTree.observe(document, { childList: true, subtree: true });
      videoList = videos;
    }
    return videos;
  };
  const waitingFor = (video: HTMLVideoElement) =>
    video.seeking || video.readyState < 2
      ? pictureTarget(video, mediaTime.get.call(video))
      : null;
  /**
   * Asks once per time whether each waiting editing proxy's piece is made, and forgets videos
   * that left the picture while they waited.
   */
  const askedPieces = new WeakMap<HTMLVideoElement, number>();
  const showingStill = (video: HTMLVideoElement) =>
    video.hasAttribute("data-hf-preview-still");
  const findUnmade = () => {
    for (const video of unmade)
      if (
        !video.isConnected ||
        video.preload === "none" ||
        (!showingStill(video) && waitingFor(video) === null)
      )
        unmade.delete(video);
    for (const video of documentVideos()) {
      if (video.preload === "none" || unmade.has(video)) continue;
      if (showingStill(video)) {
        unmade.add(video);
        reportUnmade();
        continue;
      }
      const target = waitingFor(video);
      if (target === null) continue;
      const path = editingProxyPath(video);
      if (
        !path ||
        askedPieces.get(video) === target ||
        cachedSamples(path, target)?.made
      )
        continue;
      askedPieces.set(video, target);
      loadSamples(path, target).then(
        (page) => {
          const now = waitingFor(video);
          if (
            !page ||
            page.made ||
            now === null ||
            (page.from !== null && now < page.from) ||
            (page.to !== null && now >= page.to)
          )
            return;
          unmade.add(video);
          reportUnmade();
        },
        () => {
          // The paused picture request reports a failed sample lookup.
        },
      );
    }
  };
  for (const type of ["seeked", "loadeddata", "hf-preview-still-ended"])
    document.addEventListener(
      type,
      (event) => {
        const video = event.target;
        if (
          !(video instanceof HTMLVideoElement) ||
          !unmade.has(video) ||
          showingStill(video) ||
          video.seeking ||
          (video.readyState < 2 && type !== "hf-preview-still-ended") ||
          Math.abs(
            nativeTime.get!.call(video) -
              (asked.get(video)?.at ?? nativeTime.get!.call(video)),
          ) > 1e-3
        )
          return;
        unmade.delete(video);
        if (win.__player?.isPlaying()) reportUnmade();
        else void refreshPicture().catch(reportFrameFailure);
      },
      true,
    );
  /** The editor can carry on while an unsupported source's editing proxy is made. */
  const awaitingProxy = (video: HTMLVideoElement) =>
    unmade.has(video) ||
    (!!(video.error || (video.readyState && !video.videoWidth)) &&
      browserHostile(video));
  /** An export cuts out the open timeline's own clips. */
  const cutsOut = (video: HTMLVideoElement) =>
    video.hasAttribute("data-cutroom-matte") && timelineClip(video);
  const captureFromSource = (video: HTMLVideoElement) =>
    capturePage &&
    (browserHostile(video) || cutsOut(video)) &&
    scrubPath(video) !== null;
  const canCaptureVideo = (video: HTMLVideoElement) =>
    captureFromSource(video) || !awaitingProxy(video);
  document.addEventListener(
    "loadedmetadata",
    (event) => {
      const video = event.target;
      if (
        !(video instanceof HTMLVideoElement) ||
        !video.hasAttribute("data-cutroom-version-owner") ||
        video.hasAttribute("data-cutroom-shown") ||
        parked.has(video) ||
        win.__player?.isPlaying()
      )
        return;
      const start = Number(video.getAttribute("data-media-start") ?? 0);
      const at = expectedMediaTime(video) ?? start;
      if (Math.abs(video.currentTime - at) > 1e-4)
        video.currentTime = at + 1e-5;
    },
    true,
  );
  const visibleVideos = (includePending = false, graded = false) => {
    const hidden = new Set([
      ...holds.keys(),
      ...deferredSeeks.keys(),
      ...pendingVideos,
    ]);
    for (const video of hidden) video.removeAttribute("data-cutroom-held");
    const videos = documentVideos().filter(
      (video) =>
        !parked.has(video) &&
        (!pipelineActive || !drawnByPipeline(video)) &&
        !offline.has(video) &&
        (video.hasAttribute("data-hf-color-grading-source-hidden") ||
          !!win.__hf?.colorGrading?.isGraded(video)) === graded &&
        isShown(video, {
          checkOpacity: true,
          checkVisibilityCSS: true,
        }) &&
        (includePending || canCaptureVideo(video)),
    );
    for (const video of hidden) video.setAttribute("data-cutroom-held", "");
    return videos;
  };
  const clipRate = (video: HTMLMediaElement) => {
    const authored = Number.parseFloat(
      video.getAttribute("data-playback-rate") ?? "",
    );
    const given =
      Number.isFinite(authored) && authored > 0
        ? authored
        : video.defaultPlaybackRate;
    return Number.isFinite(given) && given > 0
      ? Math.max(minRate, Math.min(maxRate, given))
      : 1;
  };
  /**
   * Where the runtime places a constant-rate video's media at the playhead, from its own
   * resolved clip window. Null when it cannot be known here, such as for speed ramps.
   */
  const expectedMediaTime = (
    video: HTMLMediaElement,
    time = win.__player?.getTime(),
  ) => {
    const clip = win.__hf?.clipWindow?.(video);
    const automation = video.getAttribute("data-automation");
    // The runtime's root: the composition marked as root, or else the first one.
    const marked = document.querySelector(
      '[data-composition-id][data-root="true"]',
    );
    const root =
      marked instanceof HTMLElement
        ? marked
        : document.querySelector("[data-composition-id]");
    // Only the root composition's clips are timed against the player's clock.
    if (
      !clip ||
      time === undefined ||
      video.closest("[data-composition-id]") !== root ||
      video.loop ||
      (automation !== null && /"target"\s*:\s*"(?!volume")/.test(automation))
    )
      return null;
    // Read exactly as the runtime reads them: an offset is a whole non-negative number,
    // the playback start before the media start; a rate is clamped to its bounds.
    const offset = (name: string) => {
      const value = video.getAttribute(name);
      if (value === null || value.trim() === "") return null;
      const number = Number(value);
      return Number.isFinite(number) && number >= 0 ? number : null;
    };
    const start =
      offset("data-playback-start") ?? offset("data-media-start") ?? 0;
    const media =
      start +
      clipRate(video) * Math.max(0, Math.min(time, clip.end) - clip.start);
    return Number.isFinite(video.duration)
      ? Math.min(media, video.duration)
      : media;
  };
  const isStop = (stop: unknown): stop is { last: number; step: number } =>
    !!stop &&
    typeof stop === "object" &&
    "last" in stop &&
    typeof stop.last === "number" &&
    "step" in stop &&
    typeof stop.step === "number";
  /** The timeline time of each playing video's picture, which can be ahead of the playhead's. */
  const picturesAt = (time: number) =>
    [...document.querySelectorAll("video")].flatMap((video) => {
      if (video.paused || video.seeking || video.readyState < 2) return [];
      const expected = expectedMediaTime(video, time);
      if (expected === null || getComputedStyle(video).visibility !== "visible")
        return [];
      try {
        const frame = new VideoFrame(video);
        const lead = frame.timestamp / 1e6 - expected;
        frame.close();
        return lead < 0.5 ? [time + lead / clipRate(video)] : [];
      } catch {
        // Without a picture to read, the playhead's time stands.
        return [];
      }
    });
  const holdPaused = async (version: number, shouldHold = () => true) => {
    const current = () =>
      version === pictureVersion && !win.__player?.isPlaying() && shouldHold();
    if (!current()) return;
    if (typeof win.__hfWaitForSeekCompletion !== "function")
      throw new Error("The preview cannot confirm that it drew the frame.");
    let timer = 0;
    const corrected = new Set<HTMLVideoElement>();
    const reseated = new Set<HTMLVideoElement>();
    try {
      await Promise.race([
        (async () => {
          // The capture draws unsupported local sources from their exact indexed picture.
          // Waiting for the runtime's pending whole-video proxy would hold every frame behind it,
          // and so would an editing proxy's piece that is still being made.
          findUnmade();
          let settled = false;
          const unmadeFound = (async () => {
            while (current() && !settled && !unmade.size) {
              findUnmade();
              await new Promise((resolve) => requestAnimationFrame(resolve));
            }
          })();
          const layout = scenesDrawn(
            capturePage ? { videoFrames: false } : undefined,
          );
          try {
            await Promise.race([
              layout,
              unmadeFound.then(() =>
                settled || !current()
                  ? undefined
                  : scenesDrawn({ videoFrames: false }),
              ),
            ]);
          } finally {
            settled = true;
          }
          if (!current()) return;
          if (unmade.size && runtimeHold()) {
            reportUnmade();
            void layout.then(
              () => {
                if (current() && !runtimeHold())
                  void refreshPicture().catch(reportFrameFailure);
              },
              (reason) => {
                if (current()) reportFrameFailure(reason);
              },
            );
            return;
          }
          for (;;) {
            if (!current()) return;
            // Capture skips the runtime's frame waits, and the runtime shows its previous
            // picture in place of each video it is still seeking until that seek lands.
            if (capturePage && runtimeHold()) {
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => resolve()),
              );
              continue;
            }
            const showing = visibleVideos();
            const originals = capturePage
              ? showing.filter(captureFromSource)
              : [];
            const videos = originals.length
              ? showing.filter((video) => !originals.includes(video))
              : showing;
            // A graded video shows through the runtime's grading canvas, which keeps the last
            // picture the video presented. It must rest on its own picture too.
            const graded = visibleVideos(false, true);
            const gradedOriginals = graded.filter(captureFromSource);
            const placed = [
              ...videos,
              ...graded.filter((video) => !captureFromSource(video)),
            ];
            const failed = placed.filter((video) => video.error);
            if (failed.length) {
              await setAsideOffline(
                failed,
                (src) => `The preview could not load ${src}.`,
              );
              continue;
            }
            if (placed.some((video) => video.readyState < 2 || video.seeking)) {
              findUnmade();
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => resolve()),
              );
              continue;
            }
            // Pictures are selected by each source's index, which a new source reads first.
            // A long recording's first scan takes seconds: hold the runtime's picture meanwhile,
            // and the index's arrival moves it to export's.
            // A capture is written once, so it waits for the index instead.
            const indexed = Promise.all(placed.map(loadPictures));
            await (capturePage
              ? indexed
              : Promise.race([
                  indexed,
                  new Promise((resolve) =>
                    setTimeout(resolve, PICTURES_WAIT_MS),
                  ),
                ]));
            if (!current()) return;
            // The footage pipeline can take a video while its index loads; it no longer shows
            // natively, so look again at which videos do before checking where they rest.
            let nowVisible = visibleVideos(true);
            let nowShowing = nowVisible.filter(canCaptureVideo);
            if (
              nowShowing.length !== showing.length ||
              nowShowing.some((video, index) => video !== showing[index])
            )
              continue;
            // An index that just came moved its videos; their frames are on the way.
            if (placed.some((video) => video.seeking)) continue;
            // A video the runtime has not moved to this time would be held at its old frame,
            // for instance one that came back into view while its seek stalled, or one a step
            // of a frame moved less than the runtime's 20 ms tolerance at 50 fps and above.
            // Move it. Each video is moved at most once for this picture; if it is still off
            // once that seek has settled, the runtime's own placement stands.
            // A video with a placed piece rests on the picture export writes, whatever time the
            // runtime gave it; it keeps reporting the runtime's time.
            const stale = placed.flatMap((video) => {
              if (corrected.has(video)) return [];
              const native = nativeTime.get!.call(video);
              const rest = editingProxyPath(video)
                ? null
                : restingPicture(video);
              if (rest)
                return restsOn(video, rest)
                  ? []
                  : [{ video, time: mediaTime.get.call(video) }];
              const expected = expectedMediaTime(video);
              const time =
                expected === null
                  ? restingPicture(video) && mediaTime.get.call(video)
                  : expected + 1e-5;
              return time !== null &&
                Math.abs(native - pausedPosition(video, time)) > 1e-4
                ? [{ video, time }]
                : [];
            });
            if (stale.length) {
              for (const { video, time } of stale) {
                corrected.add(video);
                mediaTime.set.call(video, time);
              }
              const root = document.documentElement;
              root.setAttribute(
                "data-cutroom-media-corrections",
                String(
                  Number(root.getAttribute("data-cutroom-media-corrections")) +
                    stale.length,
                ),
              );
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => resolve()),
              );
              continue;
            }
            // A native element can paint nothing despite reporting HAVE_CURRENT_DATA.
            // Acquire every decoded frame before replacing any displayed picture.
            const samples = new Map<HTMLVideoElement, ProxySample>();
            await Promise.all(
              videos.map(async (video) => {
                const sample = await proxySampleAt(
                  video,
                  pictureTarget(video, mediaTime.get.call(video)),
                );
                if (sample) samples.set(video, sample);
              }),
            );
            if (!current()) return;
            // The footage pipeline can park a video while its sample table loads; capturing a
            // parked element's empty MediaStream throws a tainted-source error in Chromium.
            nowVisible = visibleVideos(true);
            nowShowing = nowVisible.filter(canCaptureVideo);
            if (
              nowShowing.length !== showing.length ||
              nowShowing.some((video, index) => video !== showing[index])
            )
              continue;
            if (videos.some((video) => video.seeking)) continue;
            // Each source file's own pictures must be the ones export writes. Chromium can show
            // another picture at a seek, as FFmpeg can before an open-GOP keyframe.
            const expected = new Map<
              HTMLVideoElement,
              NonNullable<ReturnType<typeof restingPicture>>
            >();
            for (const video of videos) {
              const rest = editingProxyPath(video)
                ? null
                : restingPicture(video);
              if (rest) expected.set(video, rest);
            }
            const wrong = new Set<HTMLVideoElement>();
            const frames = captureFrames(videos, samples, expected, wrong);
            if (!frames) {
              // Seek a video showing another picture again, once; until it shows the right one
              // the picture is not held, and the seek times out with an error.
              for (const video of wrong) {
                if (reseated.has(video)) continue;
                reseated.add(video);
                const rest = restingPicture(video);
                if (rest)
                  seekMedia(
                    video,
                    mediaTime.get.call(video),
                    clampMediaTime(video, rest.at),
                  );
              }
              // An editing proxy playing from its pieces has no frame to give after it loads
              // until it is sought, even to where it is. Seek each such video once.
              for (const video of videos) {
                if (corrected.has(video) || wrong.has(video)) continue;
                try {
                  new VideoFrame(video).close();
                } catch {
                  corrected.add(video);
                  mediaTime.set.call(video, mediaTime.get.call(video));
                }
              }
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => resolve()),
              );
              continue;
            }
            try {
              const gradedPictures = new Map<Element, HTMLCanvasElement>();
              if (originals.length || gradedOriginals.length) {
                const captured = await Promise.allSettled([
                  ...originals.map(async (video) => {
                    frames.set(video, await captureSourceFrame(video));
                  }),
                  ...gradedOriginals.map(async (video) => {
                    const frame = await captureSourceFrame(video);
                    const canvas = document.createElement("canvas");
                    canvas.width = frame.displayWidth;
                    canvas.height = frame.displayHeight;
                    const context = canvas.getContext("2d")!;
                    if (frame.colorSpace.primaries === "smpte170m")
                      context.filter = canvasColourFilter;
                    context.drawImage(frame, 0, 0);
                    frame.close();
                    gradedPictures.set(video, canvas);
                  }),
                ]);
                const failed = captured.find(
                  (result) => result.status === "rejected",
                );
                if (failed) throw failed.reason;
              }
              if (!current()) return;
              win.__cutroomCapturedPictures = gradedPictures;
              // Pending footage can hold its last frame only while it belongs in the picture.
              for (const [video] of holds) {
                if (
                  !nowShowing.includes(video) &&
                  !(unmade.has(video) && nowVisible.includes(video))
                )
                  removeHold(video);
              }
              for (const [video, frame] of frames) {
                showHold(video, frame, false);
                frames.delete(video);
              }
              // The runtime decides whether an added video that has no frame here shows.
              const grading = win.__hf?.colorGrading;
              let redrawGrade = gradedPictures.size > 0;
              for (const video of pendingVideos) {
                pendingVideos.delete(video);
                if (holds.has(video)) continue;
                video.removeAttribute("data-cutroom-held");
                redrawGrade ||= grading?.isGraded(video) ?? false;
              }
              // A canvas can inherit the temporary hidden state while its video loads.
              // A paused source has no next frame to update the canvas's visibility.
              if (redrawGrade) grading?.redraw();
              exactVersion = version;
              frameStatus(null);
              if (footagePending && !hasPendingFootage(nowVisible)) {
                await paint();
                if (!current()) return;
              }
              reportUnmade();
            } finally {
              for (const frame of frames.values()) frame.close();
            }
            return;
          }
        })(),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(
            () => reject(new Error(frameTimeoutMessage)),
            FRAME_TIMEOUT,
          );
        }),
      ]);
    } catch (error) {
      if (!current()) return;
      pictureVersion += 1;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  // Scrub proxies: a small all-intra copy of each source, whose frames a moving playhead
  // draws until the source decodes the exact frame. Paths are the project's, as the media
  // service names them; the capability prefix is this document's.
  const capability = /^\/api\/isolated\/[^/]+\//.exec(location.pathname)?.[0];
  type ScrubSource = {
    key?: string;
    failed?: boolean;
    proxy?: HTMLVideoElement;
    lookup?: Promise<boolean>;
    retryAfter?: number;
    used: number;
  };
  const scrubSources = new Map<string, ScrubSource>();
  const scrubSource = (path: string) => {
    let source = scrubSources.get(path);
    if (!source) {
      source = { used: 0 };
      scrubSources.set(path, source);
    }
    return source;
  };
  const scrubPath = (video: HTMLVideoElement) => {
    if (!capability) return null;
    const url = new URL(
      video.dataset.cutroomVersionSrc || video.currentSrc || video.src,
      document.baseURI,
    );
    const preview = `${capability}preview/`;
    if (url.origin !== location.origin || !url.pathname.startsWith(preview))
      return null;
    const path = url.pathname.slice(preview.length);
    if (!path || path.startsWith("comp/")) return null;
    try {
      return path.split("/").map(decodeURIComponent).join("/");
    } catch {
      return null;
    }
  };
  const SCRUB_RETRY_MS = 2000;
  // True means the proxy is being made and discovery should check it again.
  const lookupScrub = (path: string, source: ScrubSource) => {
    if (source.key || source.failed || retired) return false;
    if (source.retryAfter && performance.now() < source.retryAfter) return true;
    source.lookup ??= (async () => {
      const response = await fetch(
        `${capability}scrub?path=${encodeURIComponent(path)}`,
      );
      if (response.status === 202) {
        await response.arrayBuffer().catch(() => {});
        source.retryAfter = performance.now() + SCRUB_RETRY_MS;
        return true;
      }
      const body: unknown =
        response.status === 200 ? await response.json() : null;
      if (
        body &&
        typeof body === "object" &&
        "key" in body &&
        typeof body.key === "string" &&
        /^[a-f0-9]{64}$/.test(body.key)
      )
        source.key = body.key;
      else source.failed = true;
      return false;
    })()
      .catch(() => {
        source.failed = true;
        return false;
      })
      .finally(() => delete source.lookup);
    return source.lookup;
  };
  let discovering = false;
  /** Asks for every source's proxy, which also starts making the missing ones. */
  const discoverScrubs = () => {
    if (discovering || !capability) return;
    discovering = true;
    void (async () => {
      try {
        for (let pending = true; pending && !retired;) {
          pending = false;
          // Cuts from the same file share one pending job and one poll per pass.
          const checked = new Set<string>();
          for (const video of documentVideos()) {
            const path = scrubPath(video);
            if (!path || checked.has(path)) continue;
            checked.add(path);
            const source = scrubSource(path);
            if (source.key || source.failed) continue;
            if (await lookupScrub(path, source)) pending = true;
          }
          if (pending)
            await new Promise((resolve) => setTimeout(resolve, SCRUB_RETRY_MS));
        }
      } finally {
        discovering = false;
      }
    })();
  };
  const releaseProxy = (source: { proxy?: HTMLVideoElement }) => {
    source.proxy?.removeAttribute("src");
    source.proxy?.load();
    delete source.proxy;
  };
  /** A loaded proxy for a source, or null when it is unknown, missing or slow to load. */
  const proxyFor = async (
    video: HTMLVideoElement,
    auditionNeedsProxy?: () => boolean,
  ) => {
    const path = scrubPath(video);
    if (!path) return null;
    let source = scrubSources.get(path);
    if (auditionNeedsProxy && !source?.key) {
      source ??= scrubSource(path);
      await lookupScrub(path, source);
    } else if (!source) discoverScrubs();
    if (!source?.key || retired || auditionNeedsProxy?.() === false)
      return null;
    source.used = performance.now();
    if (source.proxy?.error) {
      releaseProxy(source);
      source.failed = true;
      delete source.key;
      return null;
    }
    if (!source.proxy) {
      const proxy = document.createElement("video");
      // CORS keeps the opaque document allowed to read its frames.
      proxy.crossOrigin = "anonymous";
      proxy.muted = true;
      proxy.preload = "auto";
      proxy.src = `${capability}scrub/${source.key}`;
      source.proxy = proxy;
      // Each element holds a decoder; keep the four most recently drawn.
      const loaded = [...scrubSources.values()]
        .filter((other) => other.proxy)
        .sort((a, b) => b.used - a.used);
      for (const other of loaded.slice(4)) releaseProxy(other);
    }
    const proxy = source.proxy;
    // A new document's first scrub waits briefly rather than seeking a source cold.
    const deadline = performance.now() + 250;
    while (proxy.readyState < 2 && !proxy.error && performance.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return proxy.readyState >= 2 ? proxy : null;
  };
  /** Each source's picture index, by project path, once the server has read it. */
  const pictureSources = new Map<string, Promise<PictureSource | null>>();
  const knownSources = new Map<string, PictureSource | null>();
  /** Reads a video's picture index once; null when it has none or the server cannot read it. */
  const loadPictures = (video: HTMLVideoElement) => {
    const path = scrubPath(video);
    if (!path) return Promise.resolve(null);
    let pending = pictureSources.get(path);
    if (!pending) {
      pending = fetch(`${capability}frames?path=${encodeURIComponent(path)}`)
        .then((response) => (response.ok ? response.json() : null))
        .then((body: unknown) => pictures.readPictureSource(body))
        .catch(() => null)
        .then((found) => {
          knownSources.set(path, found);
          // A paused video placed before the index came moves to export's picture, keeping
          // the time the runtime asked for. A capture moves one still seeking once that seek
          // lands: seeking again while Chromium reads a Matroska file's cues makes it scan the
          // file from its start, which takes seconds deep into a long recording.
          let moved = false;
          if (found)
            for (const video of documentVideos()) {
              if (
                scrubPath(video) !== path ||
                !video.paused ||
                parked.has(video) ||
                deferredSeeks.has(video) ||
                (capturePage && video.seeking)
              )
                continue;
              const rest = restingPicture(video);
              const native = nativeTime.get!.call(video);
              if (
                rest
                  ? editingProxyPath(video) || !restsOn(video, rest)
                  : video.readyState > 0 && !asked.has(video)
              ) {
                mediaTime.set.call(
                  video,
                  rest ? mediaTime.get.call(video) : native,
                );
                moved = true;
              }
            }
          // The index refines the same picture, so don't invalidate a draw waiting for it.
          if (moved && !win.__player?.isPlaying()) {
            const version = pictureVersion;
            picture = picture.then(() => holdPaused(version));
            void picture.catch(reportFrameFailure);
          }
          return found;
        });
      pictureSources.set(path, pending);
    }
    return pending;
  };
  let pictureTable = initialPictures;
  const resolvedSlots = new WeakMap<
    PictureTable["videos"][string],
    {
      source: PictureSource;
      piece: ReturnType<typeof pictures.slotPiece> | null;
    }
  >();
  /** Seeks to a source time rather than the playhead's picture, such as an edit frame's edge. */
  const sourceSeeks = new WeakSet<HTMLMediaElement>();
  /**
   * The picture export writes at the playhead for a video's piece, and where a paused video
   * shows it. The runtime's own time only triggers the seek: for a speed ramp or a loop it can
   * name a different picture. Null when the video has no placed piece or no picture index, or
   * the playhead is outside its piece.
   */
  const restingPicture = (media: HTMLMediaElement) => {
    if (
      !(media instanceof HTMLVideoElement) ||
      !pictureTable ||
      sourceSeeks.has(media)
    )
      return null;
    const path = scrubPath(media);
    const source = path ? knownSources.get(path) : null;
    const id = media.getAttribute("data-hf-render-id") || media.id;
    const slot = Object.hasOwn(pictureTable.videos, id)
      ? pictureTable.videos[id]!
      : null;
    const time = win.__player?.getTime();
    if (!source || !slot || time === undefined) return null;
    const { fps } = pictureTable;
    let resolved = resolvedSlots.get(slot);
    if (resolved?.source !== source) {
      let piece = null;
      try {
        piece = pictures.slotPiece(id, slot, fps, source.end);
      } catch (error) {
        // The runtime's seek goes on; the viewer says once why its picture may differ.
        reportFrameFailure(error);
      }
      resolved = { source, piece };
      resolvedSlots.set(slot, resolved);
    }
    if (!resolved.piece) return null;
    const ordinal = pictures.framePicture(
      resolved.piece,
      source.index,
      Math.round((time * fps.num) / fps.den),
      fps,
    );
    return ordinal === null
      ? null
      : {
          ordinal,
          source,
          at: pictures.pictureSeek(source.index, ordinal),
        };
  };
  /**
   * Where a paused video is put to show the picture export shows at source `time`, which the
   * runtime and the edit frames ask for with HyperFrames' 10 microsecond lead. Without an
   * index, the time itself.
   */
  const framePosition = (media: HTMLMediaElement, time: number) => {
    const path = media instanceof HTMLVideoElement ? scrubPath(media) : null;
    const source = path ? knownSources.get(path) : null;
    const ordinal = source && pictures.timePicture(source.index, time);
    return source && ordinal != null
      ? pictures.pictureSeek(source.index, ordinal)
      : time;
  };
  /** Where a paused seek to `time` goes: the playhead's picture, else `time`'s. */
  const pictureTarget = (media: HTMLMediaElement, time: number) =>
    restingPicture(media)?.at ?? framePosition(media, time);
  type ProxySample = { start: number; next?: number };
  type SamplePage = {
    path: string;
    from: number | null;
    to: number | null;
    times: number[];
    /** Whether the server has made the piece. A made piece stays made. */
    made: boolean;
  };
  const samplePages: SamplePage[] = [];
  const otherProxies = new Set<string>();
  const sampleRequests = new Map<string, Promise<SamplePage | null>>();
  const editingProxyPath = (video: HTMLVideoElement) => {
    const url = new URL(video.currentSrc || video.src, location.href);
    if (
      url.searchParams.get("hf-proxy") !== "h264" ||
      [...url.searchParams.keys()].some(
        (key) => key !== "hf-proxy" && key !== "hf-proxy-retry",
      )
    )
      return null;
    const path = scrubPath(video);
    return path && !otherProxies.has(path) ? path : null;
  };
  const cachedSamples = (path: string, at: number) =>
    samplePages.find(
      (page) =>
        page.path === path &&
        (page.from === null || at >= page.from) &&
        (page.to === null || at < page.to),
    );
  const loadSamples = (path: string, at: number) => {
    const query = new URLSearchParams({ path, at: String(at) }).toString();
    let request = sampleRequests.get(query);
    if (request) return request;
    request = (async () => {
      const response = await fetch(`${capability}proxy-samples?${query}`);
      if (response.status === 204) {
        otherProxies.add(path);
        return null;
      }
      if (!response.ok)
        throw new Error(
          "The preview could not read the editing proxy's frame times.",
        );
      const body: unknown = await response.json();
      if (
        !body ||
        typeof body !== "object" ||
        !("from" in body) ||
        !("to" in body) ||
        !(
          body.from === null ||
          (typeof body.from === "number" && Number.isFinite(body.from))
        ) ||
        !(
          body.to === null ||
          (typeof body.to === "number" && Number.isFinite(body.to))
        ) ||
        !("times" in body) ||
        !Array.isArray(body.times) ||
        !body.times.length ||
        !body.times.every(
          (time: unknown) => typeof time === "number" && Number.isFinite(time),
        ) ||
        !("made" in body) ||
        typeof body.made !== "boolean"
      )
        throw new Error("The editing proxy has invalid frame times.");
      const known = samplePages.find(
        (page) => page.path === path && page.from === body.from,
      );
      if (known) {
        known.made ||= body.made;
        return known;
      }
      const page = {
        path,
        from: body.from,
        to: body.to,
        times: body.times,
        made: body.made,
      };
      samplePages.push(page);
      if (samplePages.length > 8) samplePages.shift();
      return page;
    })().finally(() => sampleRequests.delete(query));
    sampleRequests.set(query, request);
    return request;
  };
  const sampleAt = (page: SamplePage, at: number): ProxySample => {
    // Every sample holds until its successor, including the last sample in a video with
    // a longer audio track. Allow for the conversion between packet ticks and microseconds.
    const index = Math.max(
      0,
      page.times.findLastIndex((time) => time <= at + 1e-6),
    );
    return { start: page.times[index]!, next: page.times[index + 1] };
  };
  const proxySampleAt = async (video: HTMLVideoElement, at: number) => {
    const path = editingProxyPath(video);
    if (!path) return null;
    const page = cachedSamples(path, at) ?? (await loadSamples(path, at));
    return page && sampleAt(page, at);
  };
  const samplePosition = (sample: ProxySample, target: number) => {
    // Stay in the first half of the interval for HLS players that seek to the nearest
    // sample. For the last sample, seek within the picture even if audio extends past it.
    const lead = Math.min(
      0.002,
      ((sample.next ?? Infinity) - sample.start) / 4,
    );
    const firstHalf =
      sample.next === undefined
        ? sample.start + lead
        : (sample.start + sample.next) / 2 - lead;
    return Math.max(sample.start + lead, Math.min(target, firstHalf));
  };
  const captureSourceFrame = async (video: HTMLVideoElement) => {
    const path = scrubPath(video);
    const source = path ? await loadPictures(video) : null;
    const rest = restingPicture(video);
    const ordinal =
      rest?.ordinal ??
      (source && pictures.timePicture(source.index, mediaTime.get.call(video)));
    if (!path || ordinal === null)
      throw new Error(
        "The preview could not find the source picture to capture.",
      );
    const query = new URLSearchParams({ path, ordinal: String(ordinal) });
    if (cutsOut(video)) {
      const from = Number(video.dataset.mediaStart ?? 0) || 0;
      const played =
        Number(video.dataset.duration) *
        Number(video.dataset.playbackRate ?? 1);
      query.set("background", video.dataset.cutroomMatte!);
      query.set("at", String(rest?.at ?? mediaTime.get.call(video)));
      query.set("from", String(from));
      query.set("to", String(from + played));
    }
    const response = await fetch(`${capability}capture-picture?${query}`, {
      signal: AbortSignal.timeout(FRAME_TIMEOUT),
    });
    if (!response.ok)
      throw new Error(`Could not capture ${path}: ${await response.text()}`);
    // A VideoFrame multiplies its picture's colour by its alpha when it draws.
    const bitmap = await createImageBitmap(await response.blob(), {
      premultiplyAlpha: "none",
    });
    try {
      return new VideoFrame(bitmap, { timestamp: 0 });
    } finally {
      bitmap.close();
    }
  };
  const clampMediaTime = (media: HTMLMediaElement, target: number) =>
    Math.min(
      target,
      Number.isFinite(media.duration) ? media.duration : Infinity,
    );
  const pausedPosition = (video: HTMLVideoElement, time: number) => {
    const target = pictureTarget(video, time);
    const path = editingProxyPath(video);
    const page = path ? cachedSamples(path, target) : undefined;
    return clampMediaTime(
      video,
      page ? samplePosition(sampleAt(page, target), target) : target,
    );
  };
  const nativeTime = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    "currentTime",
  )!;
  /**
   * Whether a paused video shows its resting picture where it sits: at the picture's placed
   * position, as the media clock reads it back, or past the last picture's, where the runtime
   * holds the tail. Elsewhere inside a picture on the index's grid is not enough: Matroska rounds
   * each picture's start to the millisecond, so the browser can still show a neighbour there.
   */
  const restsOn = (
    video: HTMLVideoElement,
    rest: NonNullable<ReturnType<typeof restingPicture>>,
  ) => {
    const native = nativeTime.get!.call(video);
    const at = clampMediaTime(video, rest.at);
    if (Math.abs(native - at) <= 1e-4) return true;
    const { index } = rest.source;
    const last =
      "ticks" in index ? BigInt(index.ticks.length - 1) : index.count - 1n;
    return rest.ordinal === last && native > at;
  };
  // The runtime later wraps these APIs to report its cached paused pictures too.
  const requestVideoFrame =
    HTMLVideoElement.prototype.requestVideoFrameCallback;
  const cancelVideoFrame = HTMLVideoElement.prototype.cancelVideoFrameCallback;
  const decodedSeeks = new Map<
    HTMLVideoElement,
    { callback?: number; timestamp?: number; confirmed?: number }
  >();
  const forgetDecodedSeek = (video: HTMLVideoElement) => {
    const previous = decodedSeeks.get(video);
    if (previous?.callback !== undefined)
      cancelVideoFrame.call(video, previous.callback);
    decodedSeeks.delete(video);
  };
  const expectDecodedSeek = (video: HTMLVideoElement) => {
    const confirmed = decodedSeeks.get(video)?.confirmed;
    forgetDecodedSeek(video);
    const decoded: {
      callback?: number;
      timestamp?: number;
      confirmed?: number;
    } = { confirmed };
    decodedSeeks.set(video, decoded);
    const presented: VideoFrameRequestCallback = (_now, frame) => {
      if (decodedSeeks.get(video) !== decoded) return;
      decoded.timestamp = frame.mediaTime * 1e6;
      // Presentation can precede seeked. Keep observing until capture confirms the frame.
      decoded.callback = requestVideoFrame.call(video, presented);
    };
    // Register before setting currentTime so even a cached frame's presentation is observed.
    decoded.callback = requestVideoFrame.call(video, presented);
  };
  document.addEventListener(
    "emptied",
    (event) => {
      if (event.target instanceof HTMLVideoElement) {
        forgetDecodedSeek(event.target);
        asked.delete(event.target);
        const hold = holds.get(event.target);
        if (hold) hold.reloaded = true;
        if (!showingStill(event.target) && unmade.delete(event.target))
          reportUnmade();
      }
    },
    true,
  );
  /** The time a paused video was asked for, while it rests where that time's frame shows. */
  const asked = new WeakMap<HTMLMediaElement, { time: number; at: number }>();
  const seekMedia = (media: HTMLMediaElement, time: number, at: number) => {
    const entry = { time, at };
    asked.set(media, entry);
    if (
      media instanceof HTMLVideoElement &&
      media.paused &&
      Math.abs(nativeTime.get!.call(media) - at) > 1e-6
    )
      expectDecodedSeek(media);
    nativeTime.set!.call(media, at);
    return entry;
  };
  /**
   * Every video's `currentTime`: a paused seek goes to where export's frame shows, and reads
   * back as the time asked for until the video moves, so the runtime sees its own time.
   */
  const mediaTime = {
    get(this: HTMLMediaElement): number {
      const at: number = nativeTime.get!.call(this);
      const entry = asked.get(this);
      // Chromium's clock keeps whole microseconds, and a few positions lose another or two.
      return entry && Math.abs(at - entry.at) < 1e-5 ? entry.time : at;
    },
    set(this: HTMLMediaElement, time: number) {
      if (this instanceof HTMLVideoElement) void loadPictures(this);
      if (!(this instanceof HTMLVideoElement) || !this.paused) {
        const entry = seekMedia(this, time, clampMediaTime(this, time));
        if (entry.at === time) asked.delete(this);
        return;
      }
      const path = editingProxyPath(this);
      const rest = restingPicture(this);
      // A source already placed on the picture stays: seeking there again presents no new frame.
      // An editing proxy goes to the sample of that picture, below.
      const target =
        rest && !path && !this.seeking && restsOn(this, rest)
          ? nativeTime.get!.call(this)
          : (rest?.at ?? framePosition(this, time));
      const page = path ? cachedSamples(path, target) : undefined;
      const position = page
        ? samplePosition(sampleAt(page, target), target)
        : target;
      const entry = seekMedia(this, time, clampMediaTime(this, position));
      if (entry.at === time && !path) asked.delete(this);
      if (!path || page) return;
      const source = this.currentSrc || this.src;
      // While an uncached piece starts loading, read its timestamps in parallel. If the
      // target is in the audio tail, reposition even if the native seek never completes.
      void loadSamples(path, target)
        .then((page) => {
          if (
            !page ||
            retired ||
            deferredSeeks.has(this) ||
            asked.get(this) !== entry ||
            (this.currentSrc || this.src) !== source ||
            !this.paused
          )
            return;
          const at = clampMediaTime(
            this,
            samplePosition(sampleAt(page, target), target),
          );
          if (Math.abs(at - entry.at) > 1e-6) seekMedia(this, time, at);
        })
        .catch(() => {
          // The paused picture request reports a failed sample lookup.
        });
    },
  };
  Object.defineProperty(HTMLVideoElement.prototype, "currentTime", {
    configurable: true,
    enumerable: true,
    ...mediaTime,
  });
  // While proxies stand in, the sources seek only once the playhead rests. An abandoned
  // seek still decodes up to a whole GOP, which starves the proxies' decoder.
  const deferredSeeks = new Map<HTMLVideoElement, number>();
  let deferring = false;
  const unsuppress = (video: HTMLVideoElement) => {
    if (!holds.has(video) && !pendingVideos.has(video))
      video.removeAttribute("data-cutroom-held");
  };
  /** Sources with a loaded proxy defer their seeks; the rest seek as usual. */
  const deferSeeks = (video: HTMLVideoElement) => {
    if (Object.hasOwn(video, "currentTime")) return;
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => deferredSeeks.get(video) ?? mediaTime.get.call(video),
      set: (time: number) => {
        const path = deferring ? scrubPath(video) : null;
        const proxy = path ? scrubSources.get(path)?.proxy : undefined;
        if (proxy && proxy.readyState >= 2 && !proxy.error) {
          deferredSeeks.set(video, time);
          // Its last decoded frame is from another time; hide it until a proxy covers it.
          video.setAttribute("data-cutroom-held", "");
          return;
        }
        if (deferredSeeks.delete(video)) unsuppress(video);
        mediaTime.set.call(video, time);
      },
    });
  };
  const applySeeks = () => {
    for (const [video, time] of deferredSeeks) {
      deferredSeeks.delete(video);
      unsuppress(video);
      mediaTime.set.call(video, time);
    }
  };
  /**
   * Draws every visible video from its proxy at the time the runtime gave the source.
   * False when a visible video has no proxy ready, so the caller waits for exact frames.
   */
  const showScrubPicture = async (version: number) => {
    await scenesDrawn({ videoFrames: false });
    // The runtime shows the last picture until each newly active clip has loaded, so
    // only then does visibility name the clips at this time.
    const deadline = performance.now() + 1000;
    while (runtimeHold()) {
      if (version !== pictureVersion) return true;
      if (performance.now() > deadline) return false;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    if (version !== pictureVersion) return true;
    const videos = visibleVideos();
    const proxies = await Promise.all(
      videos.map((video) => (video.readyState ? proxyFor(video) : null)),
    );
    if (version !== pictureVersion) return true;
    if (!videos.length || proxies.some((proxy) => !proxy)) return false;
    const frames = new Map<HTMLVideoElement, VideoFrame>();
    try {
      for (const [index, video] of videos.entries()) {
        const proxy = proxies[index]!;
        // Its frames are the source's, so it shows the source's frame from the same place.
        // Media clocks keep microseconds, far finer than any frame.
        const at = framePosition(video, video.currentTime);
        if (Math.abs(proxy.currentTime - at) > 1e-4) proxy.currentTime = at;
        const seeked = performance.now() + 1000;
        while (proxy.seeking) {
          if (version !== pictureVersion) return true;
          if (proxy.error || performance.now() > seeked) return false;
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              proxy.removeEventListener("seeked", done);
              proxy.removeEventListener("error", done);
              resolve();
            };
            const timer = setTimeout(done, 100);
            proxy.addEventListener("seeked", done);
            proxy.addEventListener("error", done);
          });
        }
        if (version !== pictureVersion) return true;
        frames.set(video, new VideoFrame(proxy));
      }
      // An exact picture that landed first stays.
      if (version !== pictureVersion || exactVersion === version) return true;
      for (const [video] of holds)
        if (!videos.includes(video)) removeHold(video);
      for (const [video, frame] of frames) {
        showHold(video, frame, true);
        frames.delete(video);
      }
      return true;
    } finally {
      for (const frame of frames.values()) frame.close();
    }
  };
  const refreshPicture = () => {
    const version = ++pictureVersion;
    for (const video of holds.keys()) cancelRelease(video);
    picture = holdPaused(version);
    return picture;
  };
  // The thumbnail browser has no parent player. It still needs the editor's exact paused seek.
  win.__cutroomSeekFrame = async (time) => {
    win.__player?.pause();
    seekRuntime(time);
    win.gsap?.ticker?.tick?.();
    let drawing = refreshPicture();
    for (;;) {
      await drawing;
      if (drawing === picture) break;
      drawing = picture;
    }
    // Screenshots use Chromium's native colour conversion for videos it can decode.
    // Keep the indexed original in place for a source Chromium cannot decode.
    await paint();
    for (const video of holds.keys()) {
      if (!captureFromSource(video)) removeHold(video);
    }
    await win.__hf?.colorGrading?.waitForActiveLuts();
    await adjustment?.render(time);
    // A visible video with no decoded, held or graded picture would screenshot as empty.
    const blank = [...visibleVideos(true), ...visibleVideos(true, true)].find(
      (video) =>
        !holds.has(video) &&
        !video.hasAttribute("data-hf-color-grading-source-hidden") &&
        (video.readyState < 2 || !video.videoWidth),
    );
    if (blank)
      throw new Error(
        `The capture has no picture for ${(scrubPath(blank) ?? blank.currentSrc) || "a video without a source"} at ${time.toFixed(3)} s.`,
      );
  };
  win.__cutroomLayOutFrame = async (time) => {
    win.__player?.pause();
    // An ordinary seek keeps the last picture's clips until the new ones have their media.
    win.__player?.renderSeek(time);
    win.gsap?.ticker?.tick?.();
    await win.__hfWaitForSeekCompletion?.({ videoFrames: false });
    // An image takes up its space once it has loaded, and can move the text beside it.
    const loading = Array.from(document.images)
      .filter((image) => !image.complete && image.checkVisibility())
      .map((image) => image.decode().catch(() => {}));
    await Promise.race([
      Promise.all(loading),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    await paint();
  };
  const atSourceTail = (video: HTMLVideoElement) =>
    !video.error &&
    !video.loop &&
    Number.isFinite(video.duration) &&
    expectedMediaTime(video) === video.duration;
  /** Confirm one playing picture without sending per-frame messages to the viewer. */
  const waitForPlayback = async (
    version: number,
    startedAt: number,
    time: number,
    initialVideos: HTMLVideoElement[],
  ) => {
    const player = win.__player;
    if (!player) throw new Error("The replacement preview has no player.");
    const frames = new WeakMap<HTMLVideoElement, string>();
    const callbacks = new Map<HTMLVideoElement, number>();
    const ready = (video: HTMLVideoElement) => {
      if (video.readyState < 2 || video.seeking) return false;
      const hold = holds.get(video);
      if (hold && atSourceTail(video)) return true; // A finite source can show its last decoded picture through an authored tail.
      if (!callbacks.has(video)) {
        const watch: VideoFrameRequestCallback = (_now, frame) => {
          if (
            frame.presentationTime >= startedAt &&
            !video.paused &&
            !video.seeking &&
            video.readyState >= 2
          )
            frames.set(video, video.currentSrc);
          callbacks.set(video, requestVideoFrame.call(video, watch));
        };
        callbacks.set(video, requestVideoFrame.call(video, watch));
      }
      return !hold && !video.paused && frames.get(video) === video.currentSrc;
    };
    try {
      let painted = false;
      for (;;) {
        if (retired || version !== pictureVersion)
          throw new Error("The replacement playback was cancelled.");
        if (performance.now() - startedAt > FRAME_TIMEOUT)
          throw new Error(
            "The replacement preview did not start playing in time.",
          );
        // Check the initial videos for errors even if the runtime hid them when they failed.
        const failed = new Set(
          [...initialVideos, ...visibleVideos(true)].filter(
            (video) => video.error && !offline.has(video),
          ),
        );
        if (failed.size) {
          await setAsideOffline(
            failed,
            (src) => `The replacement preview could not play ${src}.`,
          );
          continue;
        }
        let showing =
          player.isPlaying() && player.getTime() > time && !runtimeHold();
        // Footage can enter or leave across the first few playing frames.
        for (const video of visibleVideos(true))
          showing = ready(video) && showing;
        if (showing) {
          if (painted) return;
          painted = true;
          await paint();
        } else {
          painted = false;
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          );
        }
      }
    } finally {
      for (const [video, callback] of callbacks)
        cancelVideoFrame.call(video, callback);
    }
  };
  const releasePlaying = (video: HTMLVideoElement) => {
    const hold = holds.get(video);
    if (!hold || hold.cancelPlayback) return;
    const handoff = hold.canvas.hasAttribute("data-cutroom-playback-hold");
    const request = handoff
      ? requestVideoFrame
      : video.requestVideoFrameCallback;
    const cancel = handoff ? cancelVideoFrame : video.cancelVideoFrameCallback;
    let after = performance.now();
    let source = hold.source;
    let clipFrame = 0;
    const clip = win.__hf?.clipWindow?.(video);
    const tailSource =
      clip && Number.isFinite(clip.end) && atSourceTail(video)
        ? hold.source
        : undefined;
    const advance = () => {
      after = performance.now();
    };
    const emptied = () => {
      source = undefined;
      advance();
    };
    if (handoff) {
      video.addEventListener("seeking", advance);
      video.addEventListener("emptied", emptied);
    }
    const finish = () => {
      removeHold(video);
      if (holds.size === 0) {
        const version = pictureVersion;
        void paint().then(() => {
          if (version === pictureVersion && win.__player?.isPlaying())
            frameStatus(null);
        });
      }
    };
    // An ended source can still supply its clip's tail. A restart can also
    // leave the clip backwards, without the video ever presenting again.
    const checkWindow = () => {
      const player = win.__player;
      if (player?.isPlaying() && clip && !runtimeHold()) {
        const time = player.getTime();
        if (time < clip.start || time >= clip.end) return finish();
      }
      clipFrame = requestAnimationFrame(checkWindow);
    };
    if (clip && (clip.start > 0 || Number.isFinite(clip.end)))
      clipFrame = requestAnimationFrame(checkWindow);
    const presented: VideoFrameRequestCallback = (_now, frame) => {
      if (retired || holds.get(video) !== hold) return;
      if (!video.isConnected) {
        removeHold(video);
        return;
      }
      const playing = !video.paused && win.__player?.isPlaying();
      if (handoff) {
        const sameSource = source && source === video.currentSrc;
        const floor = hold.frame.timestamp;
        // A native source loop can cross its end on the first playing frame.
        const wrapped = video.loop && nativeTime.get!.call(video) * 1e6 < floor;
        const beforeHeldFrame = frame.mediaTime * 1e6 + 1 < floor;
        if (
          !playing ||
          video.readyState < 2 ||
          video.seeking ||
          frame.presentationTime < after ||
          (sameSource && beforeHeldFrame !== wrapped)
        ) {
          callback = request.call(video, presented);
          return;
        }
      } else if (!playing) {
        if (win.__player?.isPlaying())
          callback = request.call(video, presented);
        else cancelRelease(video);
        return;
      }
      finish();
    };
    let callback = request.call(video, presented);
    hold.cancelPlayback = () => {
      cancel.call(video, callback);
      cancelAnimationFrame(clipFrame);
      if (handoff) {
        video.removeEventListener("seeking", advance);
        video.removeEventListener("emptied", emptied);
      }
    };
    // Keep observing the video after the timeout so a late frame can replace the hold.
    hold.timer = window.setTimeout(() => {
      if (tailSource && tailSource === video.currentSrc && atSourceTail(video))
        return;
      frameStatus("The preview did not supply a playback frame in time.");
    }, FRAME_TIMEOUT);
  };
  /**
   * A warm decoder can show immediately. While a new decoder seeks, the first picture of
   * the slot can come from the same all-intra proxy that scrubbing uses.
   */
  win.__cutroomShowAudition = (video, show, current) => {
    const ready = () => video.readyState >= 2 && !video.seeking;
    if (retired || drawAuditionWithoutHold(video)) {
      show();
      return;
    }
    if (ready()) {
      show();
      releasePlaying(video);
      return;
    }
    let shown = false;
    const reveal = () => {
      if (retired || shown) return false;
      shown = true;
      video.removeEventListener("seeked", exact);
      video.removeEventListener("loadeddata", exact);
      video.removeEventListener("error", reveal);
      return show();
    };
    const exact = () => {
      if (ready()) reveal();
    };
    video.addEventListener("seeked", exact);
    video.addEventListener("loadeddata", exact);
    video.addEventListener("error", reveal, { once: true });
    const waiting = () => !retired && !shown && current();
    void proxyFor(video, () => waiting() && !ready() && !parked.has(video))
      .then((proxy) => {
        if (!proxy || !waiting()) return;
        const start = Number(video.getAttribute("data-media-start") ?? "0");
        const at = framePosition(video, start + 1e-5);
        const atTarget = () => Math.abs(proxy.currentTime - at) <= 1e-4;
        const path = scrubPath(video);
        const source = path ? knownSources.get(path) : null;
        const draw = () => {
          if (!waiting()) return;
          if (ready()) return exact();
          if (proxy.error || proxy.seeking || !atTarget()) return;
          try {
            const frame = new VideoFrame(proxy);
            // Chromium can end the proxy's seek while it still holds the previous picture.
            if (
              source &&
              pictures.presentedPicture(source.index, frame.timestamp) !==
                pictures.timePicture(source.index, at)
            ) {
              frame.close();
              requestVideoFrame.call(proxy, draw);
              return;
            }
            if (!reveal()) return frame.close();
            showHold(video, frame, true);
            releasePlaying(video);
          } catch {}
        };
        if (atTarget() && !proxy.seeking) draw();
        else {
          proxy.addEventListener("seeked", draw, { once: true });
          if (!atTarget()) proxy.currentTime = at;
        }
      })
      .catch(() => {});
  };
  const drawAuditionWithoutHold = (video: HTMLVideoElement) =>
    parked.has(video) || video.hasAttribute("data-cutroom-shown");

  document.addEventListener(
    "play",
    (event) => {
      if (!retired && event.target instanceof HTMLVideoElement) {
        if (!event.target.paused) forgetDecodedSeek(event.target);
        if (pendingVideos.delete(event.target) && !holds.has(event.target))
          event.target.removeAttribute("data-cutroom-held");
        releasePlaying(event.target);
      }
    },
    true,
  );
  addEventListener("pagehide", () => {
    retired = true;
    forgetExpected();
    syncAudioResidency();
    seekMutations.disconnect();
    seekAttributes.clear();
    parent.postMessage({ source: "cutroom-preview", type: "unloaded" }, "*");
    pictureVersion += 1;
    clearTimeout(observationTimer);
    cancelAnimationFrame(observationFrame);
    observationFrame = 0;
    cancelAnimationFrame(boxFrame);
    boxFrame = 0;
    boxMutations.disconnect();
    boxResize.disconnect();
    pipelineMedia.disconnect();
    forgetVideos();
    // The parent compositor can still show this document while retiring its iframe.
    // Release decoding resources without erasing the last painted picture.
    for (const frame of editFrames) frame.close();
    editFrames = [];
    for (const [video, hold] of holds) {
      cancelRelease(video);
      hold.frame.close();
    }
    holds.clear();
    for (const video of decodedSeeks.keys()) forgetDecodedSeek(video);
    for (const media of document.querySelectorAll<HTMLMediaElement>(
      "video, audio",
    )) {
      media.pause();
      media.removeAttribute("src");
      media.load();
    }
  });
  /** Sends the runtime a control and returns once it has acted. */
  const control = (action: string, payload: object) =>
    win.dispatchEvent(
      new MessageEvent("message", {
        source: win,
        data: { source: "hf-parent", type: "control", action, ...payload },
      }),
    );
  const setPlaybackVolume = (volume: number) =>
    control("set-volume", { volume });
  const mutePlayback = (muted: boolean) => control("set-muted", { muted });
  const pageTime = () => performance.timeOrigin + performance.now();
  let fades = 0;
  /** The change of speed that brings this page into step with the one it replaces. */
  let nudging: { timer: number; reject: (reason: Error) => void } | null = null;
  const endNudge = () => {
    if (!nudging) return;
    clearTimeout(nudging.timer);
    nudging.reject(new Error("The replacement playback was cancelled."));
    nudging = null;
    control("set-playback-rate", { playbackRate: 1 });
  };
  const captionDraft = new CSSStyleSheet();
  const pausePlayback = () => {
    scheduledStart?.abort();
    endNudge();
    playRequested = false;
    win.__player?.pause();
    syncAudioResidency();
  };
  const receive = (event: MessageEvent<unknown>) => {
    if (
      retired ||
      event.source !== parent ||
      !event.data ||
      typeof event.data !== "object"
    )
      return;
    const data = event.data;
    if (
      !("source" in data) ||
      data.source !== "cutroom-viewer" ||
      !("id" in data) ||
      typeof data.id !== "string" ||
      !("action" in data)
    )
      return;
    const id = data.id;
    if (data.action === "display-scale") {
      if (
        adjustment &&
        "scale" in data &&
        typeof data.scale === "number" &&
        Number.isFinite(data.scale) &&
        data.scale > 0 &&
        data.scale <= 1
      )
        adjustment.resize(data.scale);
      return;
    }
    // What the timeline shows comes in here, ahead of the messages that wait behind its drawing.
    if (data.action === "line") {
      const [line] = event.ports;
      if (line)
        line.onmessage = ({
          data,
        }: MessageEvent<ExpectedLine | EarlyPause | undefined>) => {
          if (retired) return;
          if (data && "pause" in data) {
            // The port can overtake Play or arrive after a newer one. The ordered
            // Pause still owns the picture and reply in either case.
            if (playRequested && data.play === lastPlay) {
              pausePlayback();
              earlyPause = data.pause;
            }
            return;
          }
          expectSounds(data);
        };
      return;
    }
    // A mixer fader on its way, or a mute or solo: heard now, before it is saved. It never moves
    // the playhead.
    if (data.action === "mix-draft") {
      if (!("strip" in data) || typeof data.strip !== "string") return;
      const group = groupOf(data.strip);
      if ("silent" in data && typeof data.silent === "boolean") {
        if (group) win.__hf?.audioMeter?.silence(group, data.silent);
        return;
      }
      if (
        !("volume" in data) ||
        typeof data.volume !== "number" ||
        !Number.isFinite(data.volume) ||
        data.volume < 0
      )
        return;
      if (group) win.__hf?.audioMeter?.fade(group, data.volume);
      if (data.strip !== "main") return;
      // Main's draft is its whole gain. This document already plays its saved Main gain, the
      // last gain on the root's chain that `data-cutroom-main-gain` names (`readMain`), so the
      // trim after the chain makes up the difference.
      let saved = 1;
      const root = document.querySelector("[data-composition-id]");
      try {
        const nodes: unknown = JSON.parse(
          root?.getAttribute("data-fx-chain") ?? "",
        ).nodes;
        const last: unknown = Array.isArray(nodes) ? nodes.at(-1) : null;
        if (
          last &&
          typeof last === "object" &&
          Reflect.get(last, "id") ===
            root?.getAttribute("data-cutroom-main-gain") &&
          Reflect.get(last, "type") === "gain" &&
          Reflect.get(last, "enabled") !== false
        )
          saved =
            10 **
            (Number(
              Reflect.get(Reflect.get(last, "params") ?? {}, "gain") ?? 0,
            ) /
              20);
      } catch {
        // No readable chain: no saved Main gain either.
      }
      if (Number.isFinite(saved) && saved > 0)
        win.__hf?.audioMeter?.fade(null, data.volume / saved);
      return;
    }
    if (
      heldMoves &&
      (data.action === "seek" ||
        (data.action === "pause" &&
          !playRequested &&
          !win.__player?.isPlaying()) ||
        // What follows a held move waits behind it.
        (heldMoves.length &&
          (data.action === "pause" || data.action === "play")))
    ) {
      heldMoves.push(event);
      return;
    }
    // A playing page takes an update at once, wherever a move leaves it.
    const updates =
      data.action === "timing" &&
      !heldMoves &&
      !("time" in data && data.time === null);
    if (updates) heldMoves = [];
    let resumeAdjustment: (() => boolean) | undefined;
    let releasedAudio = false;
    let loadedSounds: ReadonlyMap<string, HTMLAudioElement> | null = null;
    const scrub =
      data.action === "seek" && "scrub" in data && data.scrub === true;
    // Every other command starts from the playhead's true time.
    if (!scrub && data.action !== "paint") applySeeks();
    void (async () => {
      switch (data.action) {
        case "caption-box": {
          if (
            !("transcriptId" in data) ||
            typeof data.transcriptId !== "string"
          )
            break;
          const clipId = data.transcriptId;
          const selector = `[data-caption-transcript="${CSS.escape(clipId)}"]`;
          const boxes = [
            ...document.querySelectorAll(
              `${selector} .caption-group:not([data-hf-clip-hidden]) .caption-word`,
            ),
          ].flatMap((word) => {
            const box = boxOf(word, true);
            return box ? [{ clipId, box }] : [];
          });
          return reply(id, undefined, { boxes });
        }
        case "caption-layout": {
          if (
            !("transcriptId" in data) ||
            typeof data.transcriptId !== "string" ||
            !("bottom" in data) ||
            !("fontSize" in data)
          )
            break;
          const selector = `[data-caption-transcript="${CSS.escape(data.transcriptId)}"]`;
          if (!document.adoptedStyleSheets.includes(captionDraft))
            document.adoptedStyleSheets.push(captionDraft);
          captionDraft.replaceSync(
            (typeof data.bottom === "number"
              ? `${selector} .caption-stage{bottom:${data.bottom}%!important}`
              : "") +
              (typeof data.fontSize === "number"
                ? `${selector} .caption-group{font-size:${data.fontSize}px!important}`
                : ""),
          );
          if ("color" in data && typeof data.color === "string") {
            const index = captionDraft.insertRule(
              `${selector} .caption-word{}`,
            );
            const rule = captionDraft.cssRules[index];
            if (rule instanceof CSSStyleRule) {
              rule.style.setProperty("color", data.color, "important");
              if (
                "backgroundColor" in data &&
                typeof data.backgroundColor === "string"
              )
                rule.style.setProperty(
                  "background-color",
                  data.backgroundColor,
                  "important",
                );
            }
          }
          return;
        }
        case "caption-lines": {
          if (!("lines" in data) || !Array.isArray(data.lines)) break;
          for (const line of captionLines) line.remove();
          captionLines.clear();
          if (!document.adoptedStyleSheets.includes(captionLineSheet))
            document.adoptedStyleSheets.push(captionLineSheet);
          const lines: unknown[] = data.lines;
          for (const line of lines) {
            if (
              !line ||
              typeof line !== "object" ||
              !("file" in line) ||
              typeof line.file !== "string" ||
              !("html" in line) ||
              !("at" in line) ||
              typeof line.at !== "number"
            )
              continue;
            const template = document.createElement("template");
            if (typeof line.html === "string") template.innerHTML = line.html;
            const group = template.content.firstElementChild;
            const shown =
              group instanceof HTMLElement
                ? document.importNode(group, true)
                : document.createElement("div");
            // The runtime neither times this line nor seeks its clock.
            for (const name of ["id", "data-start", "data-duration"])
              shown.removeAttribute(name);
            shown.classList.remove("clip");
            shown.setAttribute("data-cutroom-caption-line", "");
            shown.style.setProperty("animation", "none");
            shown.style.setProperty("--cutroom-caption-t", `${line.at}s`);
            // A file razored into several clips has a stage in each, and the edit can have moved
            // which of them is at the playhead. This page shows one of them at a time.
            for (const stage of document.querySelectorAll(
              `[data-composition-file="${CSS.escape(line.file)}"] .caption-stage`,
            )) {
              const copy = document.importNode(shown, true);
              stage.append(copy);
              captionLines.add(copy);
            }
          }
          return;
        }
        case "caption-font": {
          if (
            !("name" in data) ||
            typeof data.name !== "string" ||
            !("preload" in data) ||
            typeof data.preload !== "string" ||
            win.__player?.isPlaying()
          )
            throw new Error("Cannot prepare the paused caption.");
          const text = document.querySelector(
            `[data-hf-scene="${CSS.escape(data.name)}"] .caption-group:not([data-hf-clip-hidden])`,
          )?.textContent;
          if (text) await document.fonts.load(data.preload, text);
          break;
        }
        case "layout": {
          // A stopped page's last seek may still be writing, and its record must end first.
          if (recording && !pipelineActive && !win.__player?.isPlaying()) {
            await win.__hfWaitForSeekCompletion?.().catch(() => {});
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
          // Scene layouts change in place only on silent videos, so nothing audible moves. The
          // footage pipeline draws its own; without it this page moves the ones it shows.
          const clips =
            "clips" in data && data.clips && typeof data.clips === "object"
              ? Object.entries(data.clips)
              : [];
          const layouts = new Map<
            HTMLVideoElement,
            Map<string, string | null>
          >();
          const names = [
            "data-cutroom-keyframes",
            "data-cutroom-scene",
            "data-cutroom-scene-steps",
            "data-cutroom-portrait",
            "data-hidden",
            "data-hf-id",
            "data-x",
            "data-y",
            "data-hf-edit-base-x",
            "data-hf-edit-base-y",
            "style",
          ];
          const native = !pipelineActive;
          const applyPosition = win.__hfApplyPositionEdit;
          const allowed = (
            element: Element | null,
          ): element is HTMLVideoElement =>
            element instanceof HTMLVideoElement &&
            (native || (parked.has(element) && drawnByPipeline(element))) &&
            element.hasAttribute("muted") &&
            !element.hasAttribute("data-cutroom-audio-muted");
          for (const [clipId, values] of clips) {
            const element = document.getElementById(clipId);
            if (!allowed(element) || !values || typeof values !== "object") {
              layouts.clear();
              break;
            }
            layouts.set(
              element,
              new Map(
                Object.entries(values).flatMap(
                  ([name, value]): [string, string | null][] =>
                    names.includes(name) &&
                    (value === null || typeof value === "string")
                      ? [[name, value]]
                      : [],
                ),
              ),
            );
          }
          if (
            !applyPosition ||
            updatingTiming ||
            transforms.size ||
            positions.size ||
            !layouts.size ||
            !("shown" in data) ||
            data.shown !== state().mixSignature ||
            !("base" in data) ||
            typeof data.base !== "string" ||
            !("rules" in data) ||
            !data.rules ||
            typeof data.rules !== "object" ||
            Object.values(data.rules).some(
              (rule) => typeof rule !== "string",
            ) ||
            !("mixSignature" in data) ||
            typeof data.mixSignature !== "string"
          ) {
            reply(id, undefined, { mixApplied: false });
            return;
          }
          const still = native && !!win.__player && !win.__player.isPlaying();
          /** The document's structure now, or null once something else has changed it. */
          const currentStructure = () => {
            const resume = adjustment?.suspend();
            try {
              return liveStructure();
            } catch {
              return null;
            } finally {
              resume?.();
            }
          };
          const confirmed =
            still &&
            confirmedStructure !== null &&
            currentStructure() === confirmedStructure;
          if (still) stopRecording();
          for (const [value, rule] of Object.entries(data.rules))
            liveLayoutRules.set(value, String(rule));
          const place = (element: HTMLVideoElement) => {
            for (const [name, value] of layouts.get(element)!)
              if (name === "style") {
                // The runtime adds its own inline values, and GSAP folds the placement into a
                // transform. Put back the saved placement, for both to read as on a fresh page.
                const saved = document.createElement("video");
                saved.style.cssText = value ?? "";
                for (const property of [
                  "transform",
                  "translate",
                  "scale",
                  "rotate",
                  "clip-path",
                ])
                  element.style.setProperty(
                    property,
                    saved.style.getPropertyValue(property),
                  );
                element.removeAttribute("data-hf-edit-original-translate");
                Reflect.deleteProperty(element, "_gsap");
              } else if (value === null) element.removeAttribute(name);
              else element.setAttribute(name, value);
            if (element.hasAttribute("data-hf-edit-base-x"))
              applyPosition(element);
            // While playing, the runtime decides a clip again at its edges or once its visibility
            // was changed, so the next tick shows the ones that were hidden.
            element.style.removeProperty("visibility");
          };
          const writeSheet = () => {
            liveLayoutSheet.replaceSync(
              [liveLayoutBase, ...liveLayoutRules.values()].join("\n"),
            );
            if (!document.adoptedStyleSheets.includes(liveLayoutSheet))
              document.adoptedStyleSheets = [
                ...document.adoptedStyleSheets,
                liveLayoutSheet,
              ];
          };
          liveLayoutBase ||= data.base;
          // The pipeline, or sounds that joined over it, can take the page while an angle loads
          // or draws. A fresh page follows then.
          const superseded = () =>
            updatingTiming ||
            pipelineActive === native ||
            data.shown !== state().mixSignature;
          // An angle this page starts to show draws unseen first, so the old one stays until
          // the new one has a picture.
          const time = win.__player?.getTime() ?? 0;
          const revealed = native
            ? [...layouts].flatMap(([element, values]) => {
                const clip = win.__hf?.clipWindow?.(element);
                return element.hasAttribute("data-hidden") &&
                  values.get("data-hidden") === null &&
                  clip &&
                  clip.start <= time &&
                  time < clip.end
                  ? [element]
                  : [];
              })
            : [];
          if (revealed.length) {
            const deadline = performance.now() + REVEAL_TIMEOUT;
            // Loaded while still hidden, so playback never waits for them, and named as edit media
            // so the runtime doesn't unload them again.
            for (const element of revealed) {
              editPreloads.set(element, element.getAttribute("preload"));
              const at = element.readyState ? null : expectedMediaTime(element);
              element.preload = "auto";
              if (at !== null) element.currentTime = at;
            }
            while (
              revealed.some((element) => element.readyState < 3) &&
              performance.now() < deadline
            )
              await new Promise((resolve) => requestAnimationFrame(resolve));
            if (superseded()) {
              for (const element of revealed) {
                const preload = editPreloads.get(element) ?? null;
                if (preload === null) element.removeAttribute("preload");
                else element.setAttribute("preload", preload);
                editPreloads.delete(element);
              }
              reply(id, undefined, { mixApplied: false });
              return;
            }
            writeSheet();
            const masks = revealed.map((element) => {
              const mask = element.style.getPropertyValue("mask-image");
              element.style.setProperty(
                "mask-image",
                "linear-gradient(transparent, transparent)",
              );
              place(element);
              editPreloads.delete(element);
              return () => element.style.setProperty("mask-image", mask);
            });
            await Promise.race([
              Promise.all(
                revealed.map(
                  (element) =>
                    new Promise<void>((resolve) =>
                      requestVideoFrame.call(element, () => resolve()),
                    ),
                ),
              ),
              new Promise((resolve) =>
                setTimeout(resolve, deadline - performance.now()),
              ),
            ]);
            for (const unmask of masks) unmask();
            if (superseded()) {
              reply(id, undefined, { mixApplied: false });
              return;
            }
          }
          for (const element of layouts.keys())
            if (!revealed.includes(element)) place(element);
          // The sheet holds only the values clips show now; the page's own holds the loaded ones.
          const shown = new Set(
            [...document.querySelectorAll("[data-cutroom-keyframes]")].map(
              (element) => element.getAttribute("data-cutroom-keyframes"),
            ),
          );
          for (const value of liveLayoutRules.keys())
            if (!shown.has(value)) liveLayoutRules.delete(value);
          writeSheet();
          // Animations follow their new keyframes; media and their sound are left alone.
          win.__hfDiscoverAdapters?.();
          document
            .querySelector('meta[name="cutroom-mix-signature"]')
            ?.setAttribute("content", data.mixSignature);
          if (still && !win.__player!.isPlaying()) {
            stopRecording();
            seekAttributes.clear();
            seekRuntime(win.__player!.getTime());
            if (confirmed)
              confirmedStructure = currentStructure() ?? confirmedStructure;
            let drawing = refreshPicture();
            for (;;) {
              await drawing;
              await paint();
              if (drawing === picture) break;
              drawing = picture;
            }
            clearEditPicture();
          }
          reply(id, undefined, { mixApplied: true });
          return;
        }
        case "laid-out": {
          // The server read this timing from the source whose layouts the page shows, so only the
          // generated rules and the clips' own markup differ from what it was approved with.
          const timing =
            "timing" in data && data.timing && typeof data.timing === "object"
              ? (data.timing as PreviewTiming)
              : null;
          const known = new Map(liveClips.map((clip) => [clip.id, clip]));
          if (
            !timing ||
            updatingTiming ||
            !("shown" in data) ||
            data.shown !== state().mixSignature ||
            !("expectedRevision" in data) ||
            data.expectedRevision !== timingRevision ||
            timing.titleStyle !== titleStyle ||
            timing.trackStyle !== trackStyle ||
            timing.regionStyle !== regionStyle ||
            JSON.stringify(timing.scenes) !== JSON.stringify(timingScenes) ||
            timing.clips.length !== liveClips.length ||
            timing.clips.some(({ id }) => !known.has(id))
          )
            throw new Error("The preview document changed.");
          timingStructure = timing.structure;
          timingRevision = timing.revision;
          liveClips = timing.clips.map(
            ({ id, slot, body, space, follows }) => ({
              ...known.get(id)!,
              slot,
              body,
              space,
              ...(follows && { follows }),
            }),
          );
          break;
        }
        case "sounds": {
          const signature = "signature" in data ? data.signature : null;
          if (!takingSounds || takingSounds.signature !== signature)
            takingSounds = { signature, done: takeSounds(data, signature) };
          const taking = takingSounds;
          const applied = await taking.done.finally(() => {
            if (takingSounds === taking) takingSounds = null;
          });
          reply(id, undefined, { mixApplied: applied });
          return;
        }
        case "track-gains": {
          const changes = "gains" in data ? trackGains(data.gains) : null;
          if (
            !("signature" in data) ||
            data.signature !== state().mixSignature ||
            !("draftClipIds" in data) ||
            !Array.isArray(data.draftClipIds) ||
            !changes
          ) {
            reply(id, undefined, { mixApplied: false });
            return;
          }
          const drafted = new Set<unknown>(data.draftClipIds);
          if (
            ("verifyOnly" in data && data.verifyOnly) ||
            ("clip" in data && data.clip)
          ) {
            const verified = () => {
              const levels = win.__hf?.audioMeter?.faders(
                changes.map(({ element }) => element.id),
              );
              return (
                !retired &&
                !transforms.size &&
                !positions.size &&
                changes.every(
                  ({ element, volume }) =>
                    element.getAttribute("data-volume") === volume &&
                    levels?.[element.id] === Math.fround(Number(volume)),
                )
              );
            };
            if ("clip" in data && data.clip) {
              const clip = data.clip;
              const meta = document.querySelector(
                'meta[name="cutroom-mix-signature"]',
              );
              if (
                !pipelineActive ||
                retired ||
                !meta ||
                transforms.size ||
                positions.size ||
                transformDraft ||
                positionDraft.length ||
                typeof clip !== "object" ||
                !("id" in clip) ||
                typeof clip.id !== "string" ||
                !("hf" in clip) ||
                !("src" in clip) ||
                !("group" in clip) ||
                !("next" in clip) ||
                typeof clip.next !== "string" ||
                !("from" in clip) ||
                !("to" in clip) ||
                !(
                  clip.to === null ||
                  (typeof clip.to === "string" &&
                    Number(clip.to) > 0 &&
                    Number(clip.to) < 1)
                )
              )
                return reply(id, undefined, { mixApplied: false });
              if (typeof clip.hf !== "string" || typeof clip.group !== "string")
                return reply(id, undefined, { mixApplied: false });
              const key = CSS.escape(clip.id);
              const matches = document.querySelectorAll(
                `[id="${key}"],[data-hf-cutroom-clip-id="${key}"],[data-hf-render-id="${key}"],[data-hf-id="${CSS.escape(clip.hf)}"]`,
              );
              const audio = matches[0];
              if (
                matches.length !== 1 ||
                !(audio instanceof HTMLAudioElement) ||
                !audio.isConnected ||
                audio.error ||
                audioRun?.owner === audio ||
                audioRun?.followers.has(audio) ||
                typeof clip.src !== "string" ||
                !/^assets\/[\w.-]+\.mkv(?:\?cutroom-sound=1)?$/i.test(
                  clip.src,
                ) ||
                !audio.parentElement?.matches(ROOT_COMPOSITION) ||
                audio.id !== clip.id ||
                audio.dataset.hfCutroomClipId !== clip.id ||
                audio.dataset.hfId !== clip.hf ||
                audio.dataset.hfRenderId !== clip.id ||
                audio.dataset.audioGroup !== clip.group ||
                audio.dataset.hfGroupRenderId !== clip.group ||
                audio.getAttribute("src") !== clip.src ||
                !changes.some((c) => c.element.id === clip.group) ||
                !audio.dataset.automation ||
                audio.hasAttribute("data-cutroom-version-owner") ||
                audio.hasAttribute("data-fx-chain") ||
                audio.getAttribute("data-volume") !== clip.from ||
                (clip.to !== clip.from && !verified())
              )
                return reply(id, undefined, { mixApplied: false });
              if (clip.to !== clip.from) {
                if (clip.to === null) audio.removeAttribute("data-volume");
                else audio.setAttribute("data-volume", clip.to);
              } else if (!("verifyOnly" in data && data.verifyOnly)) {
                for (const { element, volume } of changes)
                  if (element.getAttribute("data-volume") !== volume)
                    element.setAttribute("data-volume", volume);
                await nextPaint();
              }
              if (
                !verified() ||
                !audio.isConnected ||
                audio.getAttribute("data-volume") !== clip.to ||
                meta.getAttribute("content") !== data.signature
              )
                throw Error(
                  "The playing mix did not confirm the saved change.",
                );
              meta.setAttribute("content", clip.next);
            }
            reply(id, undefined, { mixApplied: verified() });
            return;
          }
          for (const { element, volume } of changes)
            if (element.getAttribute("data-volume") !== volume)
              element.setAttribute("data-volume", volume);
          // Undo can return to this document before a committed draft is replaced.
          // Restore its canonical styles, retaining any current gesture.
          if (transforms.size) {
            if (!drafted.has(transformDraft?.clipId)) {
              cancelAnimationFrame(transformFrame);
              transformFrame = 0;
              transformDraft = null;
            }
            let restored = false;
            for (const element of [...transforms.keys()]) {
              if (drafted.has(element.getAttribute("data-hf-cutroom-clip-id")))
                continue;
              restoreTransform(element);
              restored = true;
            }
            if (restored && !positions.size) {
              scheduleObservation();
              scheduleBox();
              await paint();
            }
          }
          let unkeyed = false;
          for (const element of [...keyframeOriginals.keys()]) {
            const clipId = element.getAttribute("data-hf-cutroom-clip-id");
            if (!clipId || drafted.has(clipId)) continue;
            writeKeyframe(clipId, null);
            unkeyed = true;
          }
          if (unkeyed) await paint();
          const gradeDraft =
            "gradeDraftClipId" in data ? data.gradeDraftClipId : null;
          for (const element of [...gradeSaved.keys()]) {
            const clipId = element.hasAttribute("data-cutroom-look")
              ? "cutroom-look"
              : element.getAttribute("data-hf-cutroom-clip-id");
            if (clipId && clipId !== gradeDraft)
              drawGradeDraft(clipId, null, true, null);
          }
          if (positions.size) {
            if (!positionDraft.some(({ clipId }) => drafted.has(clipId))) {
              cancelAnimationFrame(positionFrame);
              positionFrame = 0;
              positionDraft = [];
            }
            let restored = false;
            for (const [element, original] of positions) {
              if (drafted.has(element.getAttribute("data-hf-cutroom-clip-id")))
                continue;
              element.style.setProperty(
                "translate",
                original.translate,
                original.priority,
              );
              if (element instanceof HTMLVideoElement)
                holds
                  .get(element)
                  ?.canvas.style.setProperty(
                    "translate",
                    original.translate,
                    original.priority,
                  );
              positions.delete(element);
              restored = true;
            }
            if (restored) {
              scheduleObservation();
              scheduleBox();
              await paint();
            }
          }
          reply(id, undefined, { mixApplied: true });
          return;
        }
        case "observe-position":
          if (
            !("clipId" in data) ||
            !(data.clipId === null || typeof data.clipId === "string")
          )
            return;
          if (
            !("text" in data) ||
            !(data.text === null || typeof data.text === "string")
          )
            return;
          observedClip = data.clipId;
          observedPart =
            "partId" in data && typeof data.partId === "string"
              ? data.partId
              : null;
          observedText = data.text;
          observedTransform =
            ("transform" in data ? transformCss(data.transform) : null) ?? null;
          postedLook = "";
          observeBoxes([
            ...(data.clipId === null ? [] : [data.clipId]),
            ...("followed" in data && Array.isArray(data.followed)
              ? data.followed.filter((clipId) => typeof clipId === "string")
              : []),
          ]);
          scheduleObservation();
          break;
        case "boxes":
          {
            const start = performance.now();
            const boxes = shownClips();
            performance.measure("cutroom:picture-boxes", {
              start,
              end: performance.now(),
            });
            performance.clearMeasures("cutroom:picture-boxes");
            reply(id, undefined, { boxes });
          }
          break;
        case "hit":
          if (
            !("x" in data) ||
            typeof data.x !== "number" ||
            !Number.isFinite(data.x) ||
            !("y" in data) ||
            typeof data.y !== "number" ||
            !Number.isFinite(data.y)
          )
            return;
          {
            const start = performance.now();
            const hits = clipsAt(data.x, data.y);
            performance.measure("cutroom:picture-hit", {
              start,
              end: performance.now(),
            });
            performance.clearMeasures("cutroom:picture-hit");
            reply(id, undefined, { hits });
          }
          return;
        case "part-at":
          if (
            !("index" in data) ||
            typeof data.index !== "number" ||
            !("tag" in data)
          )
            return;
          {
            const root = document.querySelector("[data-composition-id]");
            const place = root && sceneElements(root)[data.index];
            const part =
              place?.localName === data.tag
                ? place?.closest("[data-hf-cutroom-part]")
                : null;
            reply(id, undefined, {
              part: part
                ? {
                    clipId: ownerOf(part),
                    id: part.getAttribute("data-hf-cutroom-part")!,
                  }
                : null,
            });
          }
          return;
        case "position-fold":
          if (
            "hfId" in data &&
            (data.hfId === null || typeof data.hfId === "string")
          )
            scheduleObservation(data.hfId);
          return;
        case "grade": {
          if (
            !("clipId" in data) ||
            typeof data.clipId !== "string" ||
            !("attribute" in data) ||
            !(data.attribute === null || typeof data.attribute === "string") ||
            !("restore" in data) ||
            typeof data.restore !== "boolean"
          )
            return;
          drawGradeDraft(
            data.clipId,
            data.attribute,
            data.restore,
            "extras" in data && data.extras,
          );
          return;
        }
        case "grade-bypass": {
          if (!("bypass" in data) || typeof data.bypass !== "boolean") return;
          gradeBypass = data.bypass;
          writeGradeBypass();
          adjustment?.setOwnership(
            gradeBypass,
            pipelineActive ? document.querySelector(ROOT_COMPOSITION) : null,
          );
          return;
        }
        case "keyframe": {
          if (!("clipId" in data) || typeof data.clipId !== "string") return;
          if (!("style" in data)) return;
          if (data.style === null) return writeKeyframe(data.clipId, null);
          if (typeof data.style !== "object") return;
          const style = new Map<string, string>();
          for (const property of keyframeProperties) {
            const value: unknown = Reflect.get(data.style, property);
            if (typeof value === "string") style.set(property, value);
          }
          writeKeyframe(data.clipId, style);
          return;
        }
        case "text": {
          if (
            !("clipId" in data) ||
            typeof data.clipId !== "string" ||
            !("text" in data) ||
            !(data.text === null || typeof data.text === "string")
          )
            return;
          writeWords(
            data.clipId,
            data.text,
            "layerId" in data && typeof data.layerId === "string"
              ? data.layerId
              : undefined,
          );
          return;
        }
        case "look": {
          if (
            !("clipId" in data) ||
            typeof data.clipId !== "string" ||
            !("partId" in data) ||
            !(data.partId === null || typeof data.partId === "string") ||
            !("style" in data) ||
            typeof data.style !== "object"
          )
            return;
          writeLook(
            data.clipId,
            data.partId,
            data.style &&
              new Map(
                Object.entries(data.style).filter(
                  (entry): entry is [string, string | null] =>
                    entry[1] === null || typeof entry[1] === "string",
                ),
              ),
          );
          return;
        }
        case "region": {
          if (
            !("css" in data) ||
            !(data.css === null || typeof data.css === "string") ||
            !("seek" in data) ||
            typeof data.seek !== "boolean"
          )
            return;
          writeRegion(data.css);
          adjustment?.update();
          // A zoom set aside or brought back is a new CSS animation: seek it to the frame shown,
          // which also redraws held video frames at their new place.
          if (data.seek && win.__player && !win.__player.isPlaying()) {
            seekRuntime(win.__player.getTime());
            await refreshPicture().catch(reportFrameFailure);
          }
          scheduleBox();
          return;
        }
        case "transform": {
          if (!("clipId" in data) || typeof data.clipId !== "string") return;
          const style =
            "style" in data
              ? data.style === null
                ? null
                : transformCss(data.style)
              : undefined;
          const onGsap =
            "onGsap" in data ? transformCss(data.onGsap) : undefined;
          if (style === undefined || !onGsap) return;
          transformDraft = { clipId: data.clipId, style, onGsap };
          if (!transformFrame)
            transformFrame = requestAnimationFrame(writeTransform);
          return;
        }
        case "position": {
          const others =
            "others" in data && Array.isArray(data.others) ? data.others : [];
          const draft = [data, ...others].flatMap(
            (clip) => positionOf(clip) ?? [],
          );
          if (!draft.length) return;
          positionDraft = draft;
          if (!positionFrame)
            positionFrame = requestAnimationFrame(writePositions);
          return;
        }
        case "timing": {
          // A playing page has no time to draw: it takes the edit wherever playback is.
          const playing = "time" in data && data.time === null;
          const sounds =
            playing && "sounds" in data && Array.isArray(data.sounds)
              ? (data.sounds as PreviewSound[])
              : [];
          if (playing) {
            soundRequest += 1;
            loadedSounds = await loadNewSounds(sounds);
            if (
              !loadedSounds ||
              pipelineActive ||
              audioFailed ||
              document.querySelector("[data-cutroom-adjustment]")
            )
              throw new Error("The playing preview cannot take this edit.");
          }
          const playBefore = lastPlay;
          // A seek still settling belongs to its record, including its late writes.
          if (recording && !playing) {
            await win.__hfWaitForSeekCompletion?.().catch(() => {});
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
          if (
            updatingTiming ||
            !win.__player ||
            win.__player.isPlaying() !== playing
          )
            throw new Error("Playback started or stopped during the update.");
          if (!initialTiming || confirmedStructure === null)
            throw new Error(
              "The live preview document changed or requires a reload.",
            );
          // The capture canvases temporarily own the lower clips. Restore their
          // original parent and whitespace before verifying or applying a patch.
          if (!playing) resumeAdjustment = adjustment?.suspend();
          if (audioRun && !playing) {
            stopRecording();
            audioRun.release();
            releasedAudio = true;
          }
          if (liveStructure() !== confirmedStructure)
            throw new Error(
              "The live preview document changed or requires a reload.",
            );
          if (
            !("expectedRevision" in data) ||
            data.expectedRevision !== timingRevision ||
            !("time" in data) ||
            (data.time !== null &&
              (typeof data.time !== "number" ||
                !Number.isFinite(data.time) ||
                data.time < 0))
          )
            throw new Error("The preview timing revision changed.");
          if (
            "caption" in data &&
            data.caption &&
            typeof data.caption === "object"
          ) {
            const caption = data.caption;
            if (
              !("name" in caption) ||
              typeof caption.name !== "string" ||
              !("hash" in caption) ||
              typeof caption.hash !== "string" ||
              !("css" in caption) ||
              typeof caption.css !== "string" ||
              !("style" in caption) ||
              typeof caption.style !== "string" ||
              !("font" in caption) ||
              !(caption.font === null || typeof caption.font === "string") ||
              !("layout" in caption) ||
              !(
                caption.layout === null || typeof caption.layout === "string"
              ) ||
              !win.__hfDiscoverAdapters
            )
              throw new Error("The caption preview changed.");
            const scene = `[data-hf-scene="${CSS.escape(caption.name)}"]`;
            const sheet = document.querySelector(`style${scene}`);
            const root = document.querySelector(
              `${scene} > [data-hf-inner-root][data-cutroom-captions]`,
            );
            const file = root?.parentElement?.getAttribute(
              "data-composition-file",
            );
            const next = { ...timingScenes, [caption.name]: caption.hash };
            const { meta, content, scenes } = sceneManifest(next);
            if (
              !sheet ||
              !root ||
              !file ||
              document.querySelectorAll(
                `[data-composition-file="${CSS.escape(file)}"]`,
              ).length !== 1 ||
              Reflect.get(scenes, caption.name) !== timingScenes[caption.name]
            )
              throw new Error("The caption scene changed.");
            stopRecording();
            seekAttributes.clear();
            sheet.textContent = caption.css;
            root.setAttribute("data-caption-style", caption.style);
            if (caption.layout === null)
              root.removeAttribute("data-caption-layout");
            else root.setAttribute("data-caption-layout", caption.layout);
            if (!("keepCaptionDraft" in data && data.keepCaptionDraft === true))
              captionDraft.replaceSync("");
            if (caption.font === null)
              root.removeAttribute("data-caption-font");
            else root.setAttribute("data-caption-font", caption.font);
            meta.setAttribute("content", content);
            document
              .querySelector('meta[name="cutroom-mix-signature"]')
              ?.removeAttribute("content");
            win.__hfDiscoverAdapters();
            seekRuntime(win.__player.getTime());
            confirmedStructure = liveStructure();
            timingScenes = next;
            await bindAudioRun();
            resumeAdjustment?.();
            await paint();
            break;
          }
          if (
            !("timing" in data) ||
            !data.timing ||
            typeof data.timing !== "object" ||
            !("mixSignature" in data) ||
            typeof data.mixSignature !== "string" ||
            !("gains" in data)
          )
            throw new Error("The preview timing revision changed.");
          // The parent validates the server snapshot. Check again at the isolated boundary,
          // then resolve every target before changing any linked partner.
          const timing = data.timing;
          if (
            !("structure" in timing) ||
            timing.structure !== timingStructure ||
            !("revision" in timing) ||
            typeof timing.revision !== "string" ||
            !("clips" in timing) ||
            !Array.isArray(timing.clips) ||
            !("titleStyle" in timing) ||
            !("duration" in timing) ||
            !(
              timing.duration === null || typeof timing.duration === "string"
            ) ||
            !("lookDuration" in timing) ||
            !(
              timing.lookDuration === null ||
              typeof timing.lookDuration === "string"
            )
          )
            throw new Error("The preview document changed.");
          const nextRevision = timing.revision;
          const nextDuration = timing.duration;
          const nextLookDuration = timing.lookDuration;
          // A scene the runtime can swap is not structure: each changed one arrives with its
          // served parts and is swapped in once the clips have their new timing.
          const nextScenes: Record<string, string> = {};
          const sceneParts =
            "scenes" in data && data.scenes && typeof data.scenes === "object"
              ? data.scenes
              : {};
          const shownNames = Object.keys(timingScenes);
          const swapScenes = win.__hfSwapScenes;
          if (
            !("scenes" in timing) ||
            !timing.scenes ||
            typeof timing.scenes !== "object" ||
            Object.keys(timing.scenes).length !== shownNames.length
          )
            throw new Error("The preview document changed.");
          for (const name of shownNames) {
            const hash: unknown = Reflect.get(timing.scenes, name);
            if (typeof hash !== "string")
              throw new Error("The preview document changed.");
            nextScenes[name] = hash;
          }
          const draft = captionDraft.cssRules[0];
          const sceneSwaps = shownNames.flatMap((name) => {
            if (nextScenes[name] === timingScenes[name]) return [];
            const parts: unknown = Reflect.get(sceneParts, name);
            if (typeof parts !== "string" || !swapScenes)
              throw new Error("The preview document changed.");
            return [parts];
          });
          const looks = document.querySelectorAll("[data-cutroom-look]");
          const look = looks.length === 1 ? looks[0] : undefined;
          if (nextLookDuration !== null && !look)
            throw new Error("The preview document changed.");
          const nextTitleStyle = timing.titleStyle;
          if (!(nextTitleStyle === null || typeof nextTitleStyle === "string"))
            throw new Error("The title stylesheet changed.");
          // The first title brings its stylesheet and taking it out removes it. The structure
          // matches only when the stylesheet sits right after the track rules.
          const retitle = (nextTitleStyle === null) !== (titleStyle === null);
          const writes: {
            id: string;
            element: Element;
            values: [string, string | null][];
            text:
              | NonNullable<PreviewTiming["clips"][number]["title"]>["text"]
              | null;
          }[] = [];
          const styles = [...document.querySelectorAll("style")].filter(
            (style) =>
              titleStyle !== null &&
              titleStyle !== undefined &&
              style.textContent?.includes(titleStyle),
          );
          if (titleStyle !== null && styles.length !== 1)
            throw new Error("The title stylesheet changed.");
          const nextTrackStyle =
            "trackStyle" in timing ? timing.trackStyle : undefined;
          const trackSheets = [...document.querySelectorAll("style")].filter(
            (style) => trackStyle && style.textContent?.includes(trackStyle),
          );
          if (
            !(nextTrackStyle === null || typeof nextTrackStyle === "string") ||
            (nextTrackStyle === null) !== (trackStyle === null) ||
            (trackStyle !== null && trackSheets.length !== 1)
          )
            throw new Error("The track stylesheet changed.");
          const managedRules =
            (trackStyle ?? "") + (retitle ? (titleStyle ?? "") : "");
          if (
            retitle &&
            !(trackStyle && trackSheets[0]!.textContent!.includes(managedRules))
          )
            throw new Error("The title stylesheet changed.");
          const restack = nextTrackStyle !== trackStyle;
          // A rule that comes or goes may only style the clips that come and go with it: the
          // runtime reads a clip's stacking as it arrives, as a fresh document's would be.
          const restacked = (() => {
            if (!restack) return [];
            const rules = (css: string) => {
              const sheet = new CSSStyleSheet();
              sheet.replaceSync(css);
              const found = new Map<string, string>();
              const collect = (list: CSSRuleList) => {
                for (const rule of list)
                  if (rule instanceof CSSStyleRule)
                    found.set(rule.cssText, rule.selectorText);
                  else if (rule instanceof CSSGroupingRule)
                    collect(rule.cssRules);
              };
              collect(sheet.cssRules);
              return found;
            };
            const [old, next] = [rules(trackStyle!), rules(nextTrackStyle!)];
            return [
              ...[...old].filter(([text]) => !next.has(text)),
              ...[...next].filter(([text]) => !old.has(text)),
            ].map(([, selector]) => selector);
          })();
          const nextRegionStyle =
            "regionStyle" in timing ? timing.regionStyle : undefined;
          const regionSheets = [...document.querySelectorAll("style")].filter(
            (style) => regionStyle && style.textContent?.includes(regionStyle),
          );
          if (
            !(
              nextRegionStyle === null || typeof nextRegionStyle === "string"
            ) ||
            (nextRegionStyle === null) !== (regionStyle === null) ||
            (regionStyle !== null && regionSheets.length !== 1)
          )
            throw new Error("The zoom stylesheet changed.");
          // A punch-in's new timing reaches the runtime only through its discovery.
          const rezoom = nextRegionStyle !== regionStyle;
          if (rezoom && !win.__hfDiscoverAdapters)
            throw new Error("This edit needs animation discovery.");
          // Every clip either stylesheet zooms; one with an escaped id starts a zoom the check
          // for started animations refuses.
          const zoomed = new Set(
            rezoom
              ? [regionStyle!, nextRegionStyle!].flatMap((sheet) =>
                  [...sheet.matchAll(/\[id="([^"\\]*)"\]/g)].map(
                    ([, id]) => id!,
                  ),
                )
              : [],
          );
          const elements = new Map<string, Element>();
          for (const element of document.querySelectorAll(
            "[data-hf-cutroom-clip-id]",
          )) {
            const id = element.getAttribute("data-hf-cutroom-clip-id")!;
            if (elements.has(id))
              throw new Error("The preview clip is ambiguous.");
            elements.set(id, element);
          }
          const attributes = [
            "data-start",
            "data-duration",
            "data-end",
            "data-media-start",
            "data-playback-start",
            "data-playback-rate",
          ];
          const clips: unknown[] = timing.clips;
          const markup = new Map<string, unknown>();
          const incoming = clips.map((clip): LiveClip => {
            if (
              !clip ||
              typeof clip !== "object" ||
              !("id" in clip) ||
              typeof clip.id !== "string" ||
              !("slot" in clip) ||
              !(clip.slot === null || typeof clip.slot === "string") ||
              !("body" in clip) ||
              !(clip.body === null || typeof clip.body === "string") ||
              !("space" in clip) ||
              typeof clip.space !== "string" ||
              ("follows" in clip &&
                clip.follows !== undefined &&
                typeof clip.follows !== "string")
            )
              throw new Error("The preview clips changed.");
            markup.set(clip.id, Reflect.get(clip, "html"));
            return {
              id: clip.id,
              slot: clip.slot,
              body: clip.body,
              space: clip.space,
              ...("follows" in clip && typeof clip.follows === "string"
                ? { follows: clip.follows }
                : {}),
            };
          });
          if (
            playing &&
            (sceneSwaps.length ||
              rezoom ||
              restack ||
              nextTitleStyle !== titleStyle)
          )
            throw new Error("The playing preview cannot take this edit.");
          const change = plan(liveClips, incoming);
          if ("refuse" in change) throw new Error(change.refuse);
          const previous = new Map(liveClips.map((clip) => [clip.id, clip]));
          const spaces = new Map(incoming.map(({ id, space }) => [id, space]));
          const bodies = new Map(incoming.map(({ id, body }) => [id, body]));
          // A removed clip goes with the whitespace before it. Check both before any write.
          const ownSpace = (element: Element | undefined, space: string) => {
            const before = element?.previousSibling;
            if (
              !element ||
              (space && !(before instanceof Text && before.data === space))
            )
              throw new Error("The preview clip is missing.");
            return space ? before! : null;
          };
          const replaced = new Set(change.insert.map(({ id }) => id));
          const removals = change.remove.map((id) => {
            const element = elements.get(id);
            const space = ownSpace(element, previous.get(id)!.space);
            // Its new markup would be animated too, and only discovery finds that.
            if (
              replaced.has(id) &&
              !zoomed.has(id) &&
              element!.getAnimations({ subtree: true }).length
            )
              throw new Error("This clip needs animation discovery.");
            return { id, element: element!, space };
          });
          const removed = new Set(change.remove);
          for (const selector of restacked)
            for (const element of document.querySelectorAll(selector))
              if (
                !removed.has(element.getAttribute("data-hf-cutroom-clip-id")!)
              )
                throw new Error("A track's stacking changed under its clips.");
          // Added clips come from saved markup, parsed inertly.
          const added = new Map<string, Element>();
          const applyPosition = win.__hfApplyPositionEdit;
          const placed: HTMLElement[] = [];
          const animatedInserts = new Set<Element>();
          const inserts = change.insert.map(({ id, after, before }) => {
            const html = markup.get(id);
            const template = document.createElement("template");
            if (typeof html === "string") template.innerHTML = html;
            const parsed = template.content.firstElementChild;
            const reuse = removedMedia.get(`${id}\0${bodies.get(id)}`);
            // Created in this document, so media choose and load their source here: one
            // made in the inert template stays without a source until something resets it.
            const element =
              reuse?.localName === parsed?.localName &&
              parsed?.childElementCount === 0
                ? reuse
                : parsed && document.importNode(parsed, true);
            const anchor = after ?? before!;
            if (
              !element ||
              template.content.childNodes.length !== 1 ||
              element.getAttribute("data-hf-cutroom-clip-id") !== id ||
              !(
                added.has(anchor) ||
                (elements.has(anchor) && !removed.has(anchor))
              )
            )
              throw new Error("The added clip cannot be placed.");
            if (
              element.hasAttribute("data-x") ||
              element.hasAttribute("data-y")
            ) {
              if (
                !applyPosition ||
                !(element instanceof HTMLElement) ||
                !element.hasAttribute("data-hf-edit-base-x") ||
                !element.hasAttribute("data-hf-edit-base-y")
              )
                throw new Error("A positioned clip needs a fresh document.");
              placed.push(element);
            }
            if (
              element.hasAttribute("data-var-src") ||
              element.querySelector("[data-var-src]")
            )
              throw new Error(
                "A variable-bound source needs a fresh document.",
              );
            // A sound's fades are levels the runtime reads; its rules keep them out of CSS.
            if (
              !(element instanceof HTMLAudioElement && !element.controls) &&
              [...element.attributes].some(({ name }) =>
                name.startsWith("data-transition-"),
              )
            )
              throw new Error("This clip needs animation discovery.");
            const motion = ["data-title-in", "data-title-out"]
              .map((name) => element.getAttribute(name))
              .filter((value) => value !== null && value !== "none");
            // The runtime's adapters find a new title's entrance and exit on request.
            // Scaled titles keep the canonical reload: see the edit check below.
            if (
              motion.length &&
              (!win.__hfDiscoverAdapters || motion.includes("scale"))
            )
              throw new Error("This clip needs animation discovery.");
            if (motion.length) animatedInserts.add(element);
            added.set(id, element);
            return { id, element, parsed: parsed!, after, before };
          });
          const root = document.querySelector("[data-composition-id]");
          if (!root) throw new Error("The preview composition is missing.");
          const records = new Map<
            string,
            { titleAttributes: string[] | null; animated: boolean }
          >();
          for (const [index, clip] of clips.entries()) {
            if (
              !clip ||
              typeof clip !== "object" ||
              !("values" in clip) ||
              !clip.values ||
              typeof clip.values !== "object"
            )
              throw new Error("The preview clips changed.");
            const { id } = incoming[index]!;
            const element = added.get(id) ?? elements.get(id);
            if (!element) throw new Error("The preview clip is missing.");
            const values: [string, string | null][] = [];
            for (const name of attributes) {
              const value: unknown = Reflect.get(clip.values, name);
              if (
                value !== null &&
                (typeof value !== "string" ||
                  value.trim() === "" ||
                  !Number.isFinite(Number(value)) ||
                  Number(value) < 0)
              )
                throw new Error("Invalid preview timing.");
              values.push([name, value]);
            }
            const title: unknown = Reflect.get(clip, "title");
            const expected = added.has(id)
              ? {
                  titleAttributes:
                    title &&
                    typeof title === "object" &&
                    "attributes" in title &&
                    Array.isArray(title.attributes)
                      ? title.attributes.map((pair: unknown) =>
                          Array.isArray(pair) ? String(pair[0]) : "",
                        )
                      : null,
                  animated: animatedInserts.has(element),
                }
              : previous.get(id)!;
            records.set(id, expected);
            let text:
              | NonNullable<PreviewTiming["clips"][number]["title"]>["text"]
              | null = null;
            if (expected.titleAttributes) {
              if (
                !title ||
                typeof title !== "object" ||
                !("attributes" in title) ||
                !Array.isArray(title.attributes) ||
                title.attributes.length !== expected.titleAttributes.length ||
                !("text" in title) ||
                !Array.isArray(title.text) ||
                !title.text.every(
                  (part): part is string | { br: string | null } =>
                    typeof part === "string" ||
                    (part !== null &&
                      typeof part === "object" &&
                      "br" in part &&
                      (part.br === null || typeof part.br === "string")),
                )
              )
                throw new Error("Invalid preview title.");
              for (const [index, pair] of title.attributes.entries()) {
                if (
                  !Array.isArray(pair) ||
                  pair.length !== 2 ||
                  pair[0] !== expected.titleAttributes[index] ||
                  !(pair[1] === null || typeof pair[1] === "string")
                )
                  throw new Error("Invalid preview title attributes.");
                values.push([pair[0], pair[1]]);
              }
              // The pinned CSS adapter discovers animated elements at initialization.
              // A title loaded with both directions None needs that fresh discovery.
              if (
                !animatedTitles.has(id) &&
                !animatedInserts.has(element) &&
                values.some(
                  ([name, value]) =>
                    (name === "data-title-in" || name === "data-title-out") &&
                    value !== "none",
                )
              )
                throw new Error("This title needs animation discovery.");
              // Scaled titles can paint different pixels even when their computed
              // state matches a fresh load. Keep those edits on the canonical reload path.
              const changed =
                savedWords.has(element) ||
                lookDrafts.has(element) ||
                values.some(
                  ([name, value]) => element.getAttribute(name) !== value,
                ) ||
                JSON.stringify(titleNodes(element)) !==
                  JSON.stringify(title.text) ||
                nextTitleStyle !== titleStyle;
              if (
                changed &&
                values.some(
                  ([name, value]) =>
                    (name === "data-title-in" || name === "data-title-out") &&
                    (value === "scale" ||
                      element.getAttribute(name) === "scale"),
                )
              )
                throw new Error("Scale titles require fresh rasterization.");
              text = title.text;
            } else if (title !== null)
              throw new Error("The preview titles changed.");
            writes.push({ id, element, values, text });
          }
          if (playing) {
            // The picture must play on as it was for as long as the sound does.
            const now = win.__player.getTime();
            const soon = now + STEADY_SECONDS;
            /** What a clip shows until `soon`, or null when it shows nothing. */
            const shown = (read: (name: string) => string | null) => {
              const start = Number(read("data-start"));
              const end = start + Number(read("data-duration"));
              return start < soon && end > now
                ? [
                    start,
                    Math.min(end, soon),
                    read("data-media-start"),
                    read("data-playback-start"),
                    read("data-playback-rate"),
                  ].join()
                : null;
            };
            const old = (element: Element) =>
              shown((name) => element.getAttribute(name));
            if (
              animatedInserts.size ||
              removals.some(
                ({ element }) =>
                  !(element instanceof HTMLAudioElement) && old(element),
              ) ||
              writes.some(({ id, element, values }) => {
                if (element instanceof HTMLAudioElement) return false;
                const next = new Map(values);
                return (
                  shown((name) => next.get(name) ?? null) !==
                    (added.has(id) ? null : old(element)) ||
                  // A title's entrance and exit play from styles read as the page loads.
                  (!added.has(id) &&
                    !!previous.get(id)!.titleAttributes &&
                    values.some(
                      ([name, value]) =>
                        name !== "data-start" &&
                        name !== "data-end" &&
                        element.getAttribute(name) !== value,
                    ))
                );
              })
            )
              throw new Error("The playing preview cannot take this edit.");
          }
          const gains = trackGains(data.gains);
          if (!gains) throw new Error("The preview track gains changed.");
          const evictedAudio: HTMLAudioElement[] = [];
          const forgetMedia = (key: string) => {
            const media = removedMedia.get(key);
            if (media instanceof HTMLAudioElement) evictedAudio.push(media);
            removedMedia.delete(key);
          };
          updatingTiming = true;
          try {
            stopRecording();
            if (loadedSounds) {
              if (!joinSounds(sounds, false, loadedSounds))
                throw new Error("The playing preview cannot take this edit.");
              for (const element of rootMedia("audio")) {
                const id = clipId(element)!;
                if (added.has(id)) added.set(id, element);
              }
            }
            seekAttributes.clear();
            const beforeAnimations = document.getAnimations();
            rememberTitleAnimations(beforeAnimations);
            // Each write records its inverse, so a refused result leaves the page as it was
            // before anything paints. Reading animations here also settles the old styles.
            const undo: (() => void)[] = [];
            const write = (
              element: Element,
              name: string,
              value: string | null,
            ) => {
              const old = element.getAttribute(name);
              if (old === value) return false;
              undo.push(() =>
                old === null
                  ? element.removeAttribute(name)
                  : element.setAttribute(name, old),
              );
              if (value === null) element.removeAttribute(name);
              else element.setAttribute(name, value);
              return true;
            };
            const running = new Set(beforeAnimations);
            // Synchronous writes are one MutationObserver batch to the runtime.
            for (const { id, element, space } of removals) {
              // The sounds have joined already.
              if (playing && element instanceof HTMLAudioElement) {
                space?.remove();
                continue;
              }
              const parent = element.parentNode!;
              const next = element.nextSibling;
              undo.push(() => {
                parent.insertBefore(element, next);
                if (space) element.before(space);
              });
              // A removed video's held picture stays until the new frame replaces it.
              space?.remove();
              element.remove();
              if (element instanceof HTMLMediaElement) {
                const key = `${id}\0${previous.get(id)!.body}`;
                forgetMedia(key);
                removedMedia.set(key, element);
                if (removedMedia.size > 8)
                  forgetMedia(removedMedia.keys().next().value!);
              }
              sourceTexts.delete(id);
              titleAnimations.delete(id);
              animatedTitles.delete(id);
              if (element instanceof HTMLVideoElement) {
                deferredSeeks.delete(element);
                forgetDecodedSeek(element);
              }
              if (
                element instanceof HTMLElement ||
                element instanceof SVGElement
              ) {
                positions.delete(element);
                transforms.delete(element);
              }
            }
            const live = (id: string) => added.get(id) ?? elements.get(id)!;
            for (const { id, element, parsed, after, before } of inserts) {
              if (playing && element instanceof HTMLAudioElement) {
                const space = spaces.get(id);
                if (space) added.get(id)!.before(space);
                continue;
              }
              // A reused element takes exactly the saved markup's attributes.
              if (element !== parsed && element.ownerDocument === document) {
                forgetMedia(`${id}\0${bodies.get(id)}`);
                for (const { name } of [...element.attributes])
                  if (!parsed.hasAttribute(name)) write(element, name, null);
                for (const { name, value } of parsed.attributes)
                  write(element, name, value);
              }
              const space = spaces.get(id)!;
              const nodes = space
                ? [document.createTextNode(space), element]
                : [element];
              // A shown track or a switch can add hundreds of clips. Leave those away from the
              // playhead to the preload window.
              if (
                data.time !== null &&
                element instanceof HTMLMediaElement &&
                Number(element.dataset.start) <= data.time &&
                Number(element.dataset.start) +
                  Number(element.dataset.duration) >
                  data.time
              )
                write(element, "preload", "auto");
              // A new video stays hidden until its first decoded frame is held.
              if (!playing && element instanceof HTMLVideoElement) {
                write(element, "data-cutroom-held", "");
                pendingVideos.add(element);
                undo.push(() => pendingVideos.delete(element));
              }
              undo.push(() => {
                for (const node of nodes) node.remove();
              });
              if (after) {
                let anchor: Element = live(after);
                while (
                  anchor.nextElementSibling?.matches(
                    "[data-cutroom-video-hold], [data-cutroom-edit-frame]",
                  ) &&
                  anchor.nextSibling === anchor.nextElementSibling
                )
                  anchor = anchor.nextElementSibling;
                anchor.after(...nodes);
              } else {
                const anchor = live(before!);
                (ownSpace(anchor, spaces.get(before!)!) ?? anchor).before(
                  ...nodes,
                );
              }
              const text = [...element.childNodes]
                .map((node) =>
                  node.nodeType === Node.TEXT_NODE
                    ? (node.nodeValue ?? "")
                    : node instanceof HTMLBRElement
                      ? "\n"
                      : "",
                )
                .join("");
              sourceTexts.set(id, [
                canonicalWords(text),
                canonicalWords(text.replace(/[\t\n\f\r ]+/g, " ")),
              ]);
            }
            for (const element of placed) applyPosition!(element);
            const durationChanged = write(root, "data-duration", nextDuration);
            if (nextLookDuration !== null)
              write(look!, "data-duration", nextLookDuration);
            // The runtime positions clips it has not laid out yet on its next layout pass,
            // at most three times a second. Wait for it so its writes join this document
            // before it is drawn, rather than changing it after it is confirmed.
            const manifest = inserts.length ? win.__clipManifest : undefined;
            // An added title's animations start now; they are recreated with the edited ones,
            // as are a punch-in's when the zoom stylesheet changes.
            const reanimated = new Set<Element>(animatedInserts);
            for (const { id, values, text } of writes) {
              const element = live(id);
              for (const [name, value] of values)
                if (write(element, name, value) && text && !playing)
                  reanimated.add(element);
              if (text) {
                savedWords.delete(element);
                liftLook(element);
                const current = titleNodes(element);
                if (JSON.stringify(current) !== JSON.stringify(text)) {
                  const old = [...element.childNodes];
                  undo.push(() => element.replaceChildren(...old));
                  element.replaceChildren(
                    ...text.map((part) => {
                      if (typeof part === "string")
                        return document.createTextNode(part);
                      const br = document.createElement("br");
                      if (part.br !== null)
                        br.setAttribute("data-hf-id", part.br);
                      return br;
                    }),
                  );
                  if (!playing) reanimated.add(element);
                }
                sourceTexts.set(id, [
                  canonicalWords(
                    text
                      .map((part) => (typeof part === "string" ? part : "\n"))
                      .join(""),
                  ),
                  canonicalWords(
                    text
                      .map((part) =>
                        typeof part !== "string"
                          ? "\n"
                          : part.replace(/[\t\n\f\r ]+/g, " "),
                      )
                      .join(""),
                  ),
                ]);
              }
            }
            for (const { element, volume } of gains)
              write(element, "data-volume", volume);
            if (titleStyle && nextTitleStyle && nextTitleStyle !== titleStyle) {
              const style = styles[0]!;
              const old = style.textContent;
              undo.push(() => (style.textContent = old));
              // A replacer function keeps $-sequences in the CSS literal.
              style.textContent = style.textContent!.replace(
                titleStyle,
                () => nextTitleStyle,
              );
              for (const { element, text } of writes)
                if (text) reanimated.add(element);
            }
            if (restack || retitle) {
              const style = trackSheets[0]!;
              const old = style.textContent!;
              undo.push(() => (style.textContent = old));
              style.textContent = old.replace(
                managedRules,
                () => nextTrackStyle! + (retitle ? (nextTitleStyle ?? "") : ""),
              );
            }
            if (rezoom) {
              const style = regionSheets[0]!;
              const old = style.textContent!;
              undo.push(() => (style.textContent = old));
              style.textContent = old.replace(
                regionStyle!,
                () => nextRegionStyle!,
              );
              for (const id of zoomed) {
                const element = document.getElementById(id);
                if (element) reanimated.add(element);
              }
            }
            // The runtime finds CSS animations and transitions only when a document loads.
            // Authored rules such as :has() or :nth-child() can start one on any element when
            // clips come and go, and it would run in real time. Only changed titles, which are
            // recreated below, may start one.
            const pageAnimations = document.getAnimations();
            const started = pageAnimations.filter((animation) => {
              if (running.has(animation)) return false;
              const target =
                animation.effect instanceof KeyframeEffect
                  ? animation.effect.target
                  : null;
              return ![...reanimated].some(
                (title) => target && title.contains(target),
              );
            });
            if (started.length) {
              for (const step of undo.reverse()) step();
              for (const animation of document.getAnimations())
                if (!running.has(animation)) animation.cancel();
              throw new Error("This edit needs animation discovery.");
            }
            // Undo can replace the element without changing the selected clip ID.
            if (replaced.size || removed.size) {
              const watched = [...boxClips.keys()];
              if (watched.some((id) => replaced.has(id) || removed.has(id)))
                observeBoxes(watched);
            }
            // Resolve new font metrics before recreating animation effects.
            for (const element of reanimated) element.getBoundingClientRect();
            // With no title to recreate, nothing has run since that read.
            rememberTitleAnimations(
              reanimated.size ? undefined : pageAnimations,
            );
            if (reanimated.size) await document.fonts.ready;
            // Recreate the changed titles' and punch-ins' CSS animations before seeking. The
            // pinned adapter retains handles across name/rule changes and can revive canceled
            // effects, so merely setting new attributes can leave two entrances composed.
            const canceled: Promise<void>[] = [];
            const retiredAnimations: Animation[] = [];
            if (reanimated.size) {
              // Each step runs for every title at once: one layout and one animation query
              // each, rather than one per title, which at a thousand clips cost a frame or more.
              const animationsOf = () => {
                const of = new Map<Element, Animation[]>();
                for (const animation of document.getAnimations()) {
                  const effect = animation.effect;
                  // Keyed by the element a pseudo-element belongs to, so the check below sees it;
                  // element.getAnimations() leaves pseudo-elements out.
                  if (!(effect instanceof KeyframeEffect) || !effect.target)
                    continue;
                  of.set(effect.target, [
                    ...(of.get(effect.target) ?? []),
                    animation,
                  ]);
                }
                return of;
              };
              const current = animationsOf();
              const refreshed = [...reanimated].map((element) => {
                if (!(
                  element instanceof HTMLElement ||
                  element instanceof SVGElement
                ))
                  throw new Error("The title cannot refresh its animations.");
                const clipId = element.getAttribute("data-hf-cutroom-clip-id")!;
                const animations = [
                  ...new Set([
                    ...(titleAnimations.get(clipId) ?? []),
                    ...(current.get(element) ?? []),
                  ]),
                ].filter((animation) => animation.playState !== "idle");
                if (
                  animations.some(
                    (animation) =>
                      animation.effect instanceof KeyframeEffect &&
                      animation.effect.pseudoElement,
                  ) ||
                  [...element.querySelectorAll("br")].some((br) =>
                    getComputedStyle(br)
                      .animationName.split(",")
                      .some((name) => name.trim() !== "none"),
                  )
                )
                  throw new Error("This title needs animation discovery.");
                for (const animation of animations) {
                  retiredAnimations.push(animation);
                  canceled.push(
                    new Promise<void>((resolve) =>
                      animation.addEventListener("cancel", () => resolve(), {
                        once: true,
                      }),
                    ),
                  );
                }
                return {
                  element,
                  clipId,
                  animations,
                  style: element.getAttribute("style"),
                };
              });
              for (const { element } of refreshed)
                element.style.setProperty(
                  "animation-name",
                  "none",
                  "important",
                );
              document.documentElement.getBoundingClientRect();
              const disabled = animationsOf();
              for (const { element, animations, style } of refreshed) {
                for (const animation of [
                  ...animations,
                  ...(disabled.get(element) ?? []),
                ])
                  animation.cancel();
                restoreStyle(element, style);
              }
              // Flush the replacement animations before the runtime seeks them.
              document.documentElement.getBoundingClientRect();
              const replaced = animationsOf();
              for (const { element, clipId } of refreshed)
                titleAnimations.set(clipId, new Set(replaced.get(element)));
            }
            // The WAAPI adapter drops cached handles on the browser's cancel event,
            // which arrives after microtasks. Seeking earlier can revive the old effects.
            await Promise.all(canceled);
            if (
              retiredAnimations.some(
                (animation) => animation.playState !== "idle",
              )
            )
              throw new Error("The title animations did not retire.");
            // Let the runtime invalidate its descriptor cache before seeking.
            await Promise.resolve();
            // The player clamps seeks to its clock's duration. Waiting for Play to
            // refresh that clock would land the first seek at the previous end.
            if (durationChanged) win.__hfForceTimelineRebind?.();
            const accept = (structure: string) => {
              const ids = new Set(incoming.map(({ id }) => id));
              if (
                [...document.querySelectorAll("[data-hf-cutroom-clip-id]")]
                  .map((element) =>
                    element.getAttribute("data-hf-cutroom-clip-id")!,
                  )
                  .filter((id) => ids.has(id))
                  .join("\0") !== incoming.map(({ id }) => id).join("\0")
              )
                throw new Error("The preview clips are out of order.");
              confirmedStructure = structure;
              liveClips = incoming.map((clip) => ({
                ...records.get(clip.id)!,
                ...clip,
              }));
              timingRevision = nextRevision;
              timingScenes = nextScenes;
              titleStyle = nextTitleStyle;
              trackStyle = nextTrackStyle;
              regionStyle = nextRegionStyle;
            };
            if (playing) {
              pictureTable = pictures.readPictureTable(
                "pictures" in data ? data.pictures : null,
              );
              document
                .querySelector('meta[name="cutroom-mix-signature"]')
                ?.setAttribute("content", data.mixSignature);
              accept(liveStructure());
              scheduleObservation();
              scheduleBox();
              break;
            }
            if (inserts.length) await layoutPass(manifest);
            // Discovery outside a scene swap does not rejoin playback, so it would leave the
            // CSS animations paused. Timing updates start paused; refuse one that is not.
            if (animatedInserts.size || rezoom) {
              if (win.__player.isPlaying())
                throw new Error("The preview timing update was superseded.");
              win.__hfDiscoverAdapters!();
            }
            if (swapScenes && sceneSwaps.length) {
              // The server matched everything outside the scenes, and the clips now have its
              // timing, so the swap may keep the page's own hash of the rest of the film.
              const manifest = sceneManifest(nextScenes)
                .content.replaceAll("&", "&amp;")
                .replaceAll('"', "&quot;");
              await swapScenes(
                `<!doctype html><html><head><meta name="hf-scene-parts" content="${manifest}"></head><body>${sceneSwaps.join("")}</body></html>`,
              );
              if (
                draft &&
                draft === captionDraft.cssRules[0] &&
                "keepCaptionDraft" in data &&
                data.keepCaptionDraft === false
              )
                captionDraft.replaceSync("");
            }
            // The table of the timing just written; without one, the runtime's times stand.
            pictureTable = pictures.readPictureTable(
              "pictures" in data ? data.pictures : null,
            );
            // Play waits only so long for an update. One that has started takes the edit where it is.
            if (win.__player.isPlaying())
              win.__player.seek(win.__player.getTime(), { keepPlaying: true });
            else if (data.time !== null) seekRuntime(data.time);
            document
              .querySelector('meta[name="cutroom-mix-signature"]')
              ?.setAttribute("content", data.mixSignature);
            const expectedStructure = liveStructure();
            let drawing = win.__player.isPlaying()
              ? undefined
              : refreshPicture();
            for (;;) {
              await drawing;
              await paint();
              // Handing a clip to or from the footage canvas draws this same frame again.
              if (!drawing || drawing === picture) break;
              drawing = picture;
            }
            if (
              retired ||
              // Playback draws its own picture of an edit the page already has.
              (lastPlay === playBefore && win.__player.isPlaying())
            )
              throw new Error("The preview timing update was superseded.");
            clearEditPicture();
            if (liveStructure() !== expectedStructure)
              throw new Error("The live preview changed while drawing.");
            accept(expectedStructure);
            for (const element of animatedInserts)
              animatedTitles.add(
                element.getAttribute("data-hf-cutroom-clip-id")!,
              );
            parkRootVideos();
            const graded = resumeAdjustment?.();
            resumeAdjustment = undefined;
            if (graded) await paint();
            await bindAudioRun();
            scheduleObservation();
            scheduleBox();
          } finally {
            for (const audio of evictedAudio)
              if (!audio.isConnected) parked.delete(audio);
            updatingTiming = false;
            if (playing) recordRuntime();
          }
          break;
        }
        case "inspect":
          rememberTitleAnimations();
          break;
        case "picture-shapes":
          if (!("shapes" in data) || !data.shapes) return;
          pipelineShapes = new Map(Object.entries(data.shapes));
          scheduleBox();
          return;
        case "hand-back":
          if (
            !("time" in data) ||
            (data.time !== null && typeof data.time !== "number")
          )
            return;
          handBack = data.time;
          loadForHandBack();
          return;
        case "pipeline": {
          const nativeIds = "native" in data ? data.native : undefined;
          if (
            !("active" in data) ||
            typeof data.active !== "boolean" ||
            !("drawn" in data) ||
            !Array.isArray(data.drawn) ||
            !data.drawn.every((id) => typeof id === "string") ||
            (nativeIds !== undefined &&
              (!Array.isArray(nativeIds) ||
                !nativeIds.every((id) => typeof id === "string")))
          )
            return;
          const drawn = new Set<string>(data.drawn);
          if (data.active && Array.isArray(nativeIds)) {
            const native = new Set<string>(nativeIds);
            // A retained document can still contain a clip deleted from the new plan.
            // Keep it parked until this document leaves, or the plan puts it on HyperFrames.
            for (const video of rootMedia("video")) {
              const id = clipId(video);
              if (id !== null && pipelineDrawn.has(id) && !native.has(id))
                drawn.add(id);
            }
          }
          if (
            data.active === pipelineActive &&
            drawn.size === pipelineDrawn.size &&
            [...drawn].every((id) => pipelineDrawn.has(id))
          ) {
            await picture;
            await paint();
            break;
          }
          const atRest = !win.__player?.isPlaying() && !playRequested;
          try {
            // The runtime took the parked videos as seeked; seek again so they load and draw. A
            // Play still waiting to start syncs them as its clock starts, and a seek would cancel
            // it. Until they have loaded, the canvas's last picture shows in their place.
            if (
              setPipeline(data.active, drawn, data.active || atRest) &&
              atRest
            ) {
              seekRuntime(win.__player?.getTime() ?? 0);
              await refreshPicture();
            }
            // Parking does not replace a seek already drawing the remaining native videos.
            for (let drawing; drawing !== picture;) {
              drawing = picture;
              await drawing;
            }
          } finally {
            if (!pipelineActive) showBeneath(false);
          }
          await paint();
          break;
        }
        case "cancel-edit":
          // Let the one pending seek finish without painting a stale edge. The queued
          // playhead seek then restores the picture, even when the source is still loading.
          pictureVersion += 1;
          return;
        case "meter": {
          if (!("enabled" in data) || typeof data.enabled !== "boolean") return;
          metering = data.enabled;
          const showStrips =
            metering && "strips" in data && data.strips === true;
          if (metering && stripMetering && !showStrips)
            win.__hf?.audioMeter?.clearPre();
          stripMetering = showStrips;
          cancelAnimationFrame(animation);
          animation = 0;
          if (metering) levels();
          else win.__hf?.audioMeter?.stop();
          break;
        }
        case "play": {
          scheduledStart?.abort();
          endNudge();
          if ("handoff" in data && data.handoff === true) {
            fades += 1;
            // Muted elements would play silence into the mix and misreport where they are.
            if (!win.__hf?.fadePage?.(0, pageTime())) mutePlayback(true);
          }
          const at = "at" in data ? data.at : undefined;
          if (typeof at === "number") {
            const scheduled = new AbortController();
            scheduledStart = scheduled;
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(
                resolve,
                at - performance.timeOrigin - performance.now(),
              );
              scheduled.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(new Error("The replacement playback was cancelled."));
              });
            });
            if (scheduledStart === scheduled) scheduledStart = null;
          }
          const startup =
            "handoff" in data && data.handoff === true
              ? {
                  time: win.__player?.getTime() ?? 0,
                  at: performance.now(),
                  videos: visibleVideos(true),
                }
              : null;
          clearEditPicture();
          pictureVersion += 1;
          lastPlay = id;
          for (const video of holds.keys()) releasePlaying(video);
          // Playback changes which clips show, as seeks do.
          recordRuntime();
          residentAudio(false);
          playRequested = true;
          if ("expected" in data)
            expectSounds(data.expected as ExpectedLine | undefined);
          const waiting = waitForSplice();
          if (waiting) {
            const before = seeks;
            await waiting;
            if (
              retired ||
              !playRequested ||
              lastPlay !== id ||
              before !== seeks
            )
              break;
          }
          win.__player?.play();
          if (expected) silenceGone();
          adjustment?.play(() => playRequested);
          syncAudioResidency();
          observePlaying();
          refreshBoxAnimations();
          if (metering && !animation) levels();
          if (startup)
            await waitForPlayback(
              pictureVersion,
              startup.at,
              startup.time,
              startup.videos,
            );
          break;
        }
        case "pause":
          if (earlyPause !== id) pausePlayback();
          earlyPause = null;
          cancelAnimationFrame(animation);
          animation = 0;
          if (metering) levels();
          await refreshPicture();
          settleRecording(seekGeneration);
          clearTimeout(observationTimer);
          scheduleObservation();
          scheduleBox();
          break;
        case "seek":
          if (
            !("time" in data) ||
            typeof data.time !== "number" ||
            !Number.isFinite(data.time) ||
            data.time < 0
          )
            return;
          seeks += 1;
          scheduledStart?.abort();
          endNudge();
          for (const [video, hold] of holds)
            if (hold.canvas.hasAttribute("data-cutroom-playback-hold"))
              cancelRelease(video);
          if ("edit" in data && Array.isArray(data.edit) && data.edit.length) {
            const edges: EditFrame[] = [];
            if (data.edit.length > 2) return;
            for (const edge of data.edit) {
              if (
                !edge ||
                typeof edge !== "object" ||
                !("clipId" in edge) ||
                typeof edge.clipId !== "string" ||
                !("time" in edge) ||
                typeof edge.time !== "number" ||
                !Number.isFinite(edge.time) ||
                edge.time < 0
              )
                return;
              edges.push({ clipId: edge.clipId, time: edge.time });
            }
            playRequested = false;
            win.__player?.pause();
            syncAudioResidency();
            const version = ++pictureVersion;
            picture = showEditPicture(edges, version);
            await picture;
            break;
          }
          if (scrub && !win.__player?.isPlaying()) {
            // A moving playhead answers once proxies show its frame. If no newer seek
            // arrives meanwhile, the sources then seek and their exact frames replace them.
            const version = ++pictureVersion;
            for (const video of documentVideos()) deferSeeks(video);
            deferring = true;
            try {
              seekRuntime(data.time);
            } finally {
              deferring = false;
            }
            residentAudio(true);
            if (await showScrubPicture(version).catch(() => false)) {
              if (version === pictureVersion) clearEditPicture();
              picture = new Promise((resolve) =>
                setTimeout(resolve, SCRUB_REST_MS),
              ).then(async () => {
                if (version !== pictureVersion) return;
                residentAudio(false);
                applySeeks();
                const restored = refreshPicture();
                const exact = pictureVersion;
                await restored;
                if (exact === pictureVersion) clearEditPicture();
              });
              picture.catch(reportFrameFailure);
            } else if (version === pictureVersion) {
              applySeeks();
              const restored = refreshPicture();
              const exact = pictureVersion;
              await restored;
              if (exact === pictureVersion) clearEditPicture();
            }
            scheduleObservation();
            scheduleBox();
            break;
          }
          let rest = data.time;
          if ("stop" in data && isStop(data.stop)) {
            playRequested = false;
            syncAudioResidency();
            const player = win.__player;
            // HyperFrames' own pause would first show the frame its clock is in, which can be
            // later than the last one shown.
            if (!player?.isPlaying()) player?.pause();
            else {
              const { last, step } = data.stop;
              const at = player.getTime();
              const reached = Math.min(last, Math.max(at, ...picturesAt(at)));
              const frames = Math.floor((reached - rest) / step + 0.05);
              if (frames > 0) {
                rest += frames * step;
                parent.postMessage(
                  {
                    source: "cutroom-preview",
                    type: "stopped-later",
                    id,
                    frames,
                  },
                  "*",
                );
              }
            }
          }
          seekRuntime(rest);
          residentAudio(false);
          const paused = !win.__player?.isPlaying();
          if (paused) {
            const restored = refreshPicture();
            const version = pictureVersion;
            await restored;
            if (version === pictureVersion) {
              clearEditPicture();
              // Prepare the native layer while the old document still owns the viewer.
              if ("handoff" in data && data.handoff === true)
                for (const hold of holds.values())
                  hold.canvas.setAttribute("data-cutroom-playback-hold", "");
            }
          }
          scheduleObservation();
          scheduleBox();
          if (paused) await paint();
          break;
        case "settle-audio": {
          // Chromium can read a cold file from its start to reach a seek redirected
          // before the first one finishes. Let first positions land before a handoff moves them.
          // Sound still to come rests at its media start, which a handoff does not move.
          const events = ["seeked", "loadedmetadata", "error", "emptied"];
          const seeking = () => {
            const time = win.__player?.getTime() ?? 0;
            return [...rootMedia("audio")].some((audio) => {
              const clip = win.__hf?.clipWindow?.(audio);
              return (
                !parked.has(audio) &&
                !audio.error &&
                (!clip || (clip.start <= time && time < clip.end)) &&
                (audio.seeking ||
                  (audio.readyState === HTMLMediaElement.HAVE_NOTHING &&
                    audio.networkState === HTMLMediaElement.NETWORK_LOADING))
              );
            });
          };
          while (!retired && seeking())
            await new Promise<void>((resolve) => {
              const changed = () => {
                for (const name of events)
                  document.removeEventListener(name, changed, true);
                resolve();
              };
              for (const name of events)
                document.addEventListener(name, changed, true);
            });
          break;
        }
        case "fade": {
          if (
            !("level" in data) ||
            (data.level !== 0 && data.level !== 1) ||
            !("at" in data) ||
            typeof data.at !== "number" ||
            !Number.isFinite(data.at) ||
            !("muted" in data) ||
            typeof data.muted !== "boolean"
          )
            return;
          const { level, at, muted } = data;
          const fade = (fades += 1);
          const faded = win.__hf?.fadePage?.(level, at);
          // Nothing is heard before `at`, so the monitor may take its level now.
          if (faded && level === 1) mutePlayback(muted);
          await new Promise((resolve) => setTimeout(resolve, at - pageTime()));
          if (!faded && fade === fades) mutePlayback(level === 0 || muted);
          break;
        }
        case "nudge": {
          if (
            !("seconds" in data) ||
            typeof data.seconds !== "number" ||
            !(Math.abs(data.seconds) < 1)
          )
            return;
          const { seconds } = data;
          endNudge();
          control("set-playback-rate", {
            playbackRate: seconds < 0 ? 0.5 : 1.5,
          });
          await new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(
              () => {
                resolve();
                endNudge();
              },
              Math.abs(seconds) * 2000,
            );
            nudging = { timer, reject };
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          break;
        }
        case "mute":
          if (!("muted" in data) || typeof data.muted !== "boolean") return;
          mutePlayback(data.muted);
          break;
        case "volume":
          if (
            !("volume" in data) ||
            typeof data.volume !== "number" ||
            !Number.isFinite(data.volume)
          )
            return;
          setPlaybackVolume(Math.max(0, Math.min(1, data.volume)));
          break;
        case "check-ramp": {
          const deadline = AbortSignal.timeout(4000);
          const time = win.__player?.getTime() ?? 0;
          const loaded = new Set<string>();
          for (const audio of document.querySelectorAll<HTMLAudioElement>(
            "audio[src]",
          )) {
            const src = audio.getAttribute("src") ?? "";
            const file = rampFiles.get(src);
            if (!file) continue;
            const { duration, onDemand } = file;
            if (onDemand) {
              // Only wait for the playhead's preload window. watchRamp checks distant files
              // as they come into range.
              const clip = win.__hf?.clipWindow?.(audio);
              if (clip && !nearPlayhead(clip.start, clip.end, time)) {
                loaded.add(src);
                continue;
              }
            }
            if (parked.has(audio)) {
              // Keep distant clips parked. Validate their WAV with one temporary
              // decoder at a time instead of trusting the parked ready-state shim.
              if (loaded.has(src)) continue;
              const probe = new Audio();
              probe.crossOrigin = "anonymous";
              probe.preload = "auto";
              probe.src = src;
              try {
                await loadRamp(probe, duration, deadline);
              } finally {
                probe.removeAttribute("src");
                probe.load();
              }
            } else {
              await loadRamp(audio, duration, deadline);
            }
            loaded.add(src);
          }
          if (loaded.size !== rampFiles.size)
            throw new Error("A prepared ramp audio clip is missing.");
          break;
        }
        case "paint":
          discoverScrubs();
          await picture;
          await paint();
          if (initialTiming && confirmedStructure === null) {
            // A seek sent before the structure is confirmed, such as reopening a timeline at the
            // frame it was left on, is not recorded. Its late writes would read as an edit.
            // A proxy still already stands in for missing frames. Wait for layout and
            // authored changes without putting the viewer behind the decoder again.
            await win
              .__hfWaitForSeekCompletion?.(
                hasPendingFootage() ? { videoFrames: false } : undefined,
              )
              .catch(() => {});
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
          if (initialTiming && confirmedStructure === null) {
            for (const clip of liveClips) {
              if (!clip.animated) continue;
              const element = clipElement(clip.id);
              if (
                element &&
                getComputedStyle(element)
                  .animationName.split(",")
                  .some((name) => name.trim() !== "none")
              )
                if (
                  getComputedStyle(element)
                    .animationName.split(",")
                    .filter((name) => name.trim() !== "none")
                    .every((name) =>
                      [...(titleAnimations.get(clip.id) ?? [])].some(
                        (animation) =>
                          animation instanceof CSSAnimation &&
                          animation.animationName === name.trim(),
                      ),
                    )
                )
                  animatedTitles.add(clip.id);
            }
            const resume = adjustment?.suspend();
            try {
              confirmedStructure = liveStructure();
              await bindAudioRun();
            } finally {
              resume?.();
            }
          }
          scheduleObservation();
          scheduleBox();
          break;
        default:
          return;
      }
      if (releasedAudio) residentAudio(false);
      if (loadedSounds) unload(loadedSounds);
      reply(id);
    })()
      .catch((error: unknown) => {
        if (releasedAudio) residentAudio(false);
        if (loadedSounds) unload(loadedSounds);
        resumeAdjustment?.();
        reply(id, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!updates) return;
        const moves = heldMoves ?? [];
        heldMoves = null;
        for (const move of moves) receive(move);
      });
  };
  addEventListener("message", receive);
}

const CLIP_IDENTITY = "data-hf-cutroom-clip-id";
/** An element inside a graphic, by the address `inspectLayerText` gives it. */
const PART_IDENTITY = "data-hf-cutroom-part";

/** Bind the source timeline's identities before compilation's generated HF ids can rename them.
 * The compiler and this adapter use the same HF stamping function. Our data-hf marker is excluded
 * from its content hash, so it cannot change the runtime's identities or animation targets.
 */
export function withPreviewClipIdentities(
  html: string,
  source = html,
  scope: CompositionScope = "document",
  mediaLengths: ReadonlyMap<string, number> = new Map(),
) {
  let locations: ReturnType<typeof compositionClipLocations>;
  try {
    locations = compositionClipLocations(source, scope, mediaLengths);
  } catch (error) {
    // Unsupported timelines still have a viewable picture, but no selectable timeline clips.
    if (!(error instanceof TimelineError)) throw error;
    return html;
  }
  const visit = (
    nodes: DefaultTreeAdapterTypes.ChildNode[],
    read: (node: DefaultTreeAdapterTypes.Element) => void,
  ) => {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      read(node);
      visit(node.childNodes, read);
      if ("content" in node) visit(node.content.childNodes, read);
    }
  };
  const mark = (
    html: string,
    identify: (
      node: DefaultTreeAdapterTypes.Element,
    ) => readonly [name: string, id: string] | undefined,
  ) => {
    const edits: { at: number; end: number; text: string }[] = [];
    visit(compositionDocument(html, scope).childNodes, (node) => {
      const identity = identify(node);
      const start = node.sourceCodeLocation?.startTag;
      if (!identity || !start) return;
      const [name, id] = identity;
      const existing = node.sourceCodeLocation?.attrs?.[name];
      const at = start.startOffset + node.tagName.length + 1;
      const value = id
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;");
      edits.push({
        at: existing?.startOffset ?? at,
        end: existing?.endOffset ?? at,
        text: `${existing ? "" : " "}${name}="${value}"`,
      });
    });
    return applyPreviewEdits(html, edits);
  };
  const marked = mark(source, (node) => {
    const at = node.sourceCodeLocation?.startOffset ?? -1;
    const clip = locations.clips.get(at);
    if (clip !== undefined) return [CLIP_IDENTITY, clip];
    const part = locations.parts.get(at);
    return part === undefined ? undefined : [PART_IDENTITY, part];
  });
  if (source === html) return marked;
  const identities = new Map<
    string,
    (readonly [name: string, id: string] | undefined)[]
  >();
  visit(parse(ensureHfIds(marked)).childNodes, (node) => {
    const attribute = (wanted: string) =>
      node.attrs.find(({ name }) => name === wanted);
    const hfId = attribute("data-hf-id")?.value;
    if (hfId) {
      const identity = attribute(CLIP_IDENTITY) ?? attribute(PART_IDENTITY);
      const matches = identities.get(hfId) ?? [];
      matches.push(identity && [identity.name, identity.value]);
      identities.set(hfId, matches);
    }
  });
  return mark(ensureHfIds(html), (node) =>
    identities
      .get(node.attrs.find(({ name }) => name === "data-hf-id")?.value ?? "")
      ?.shift(),
  );
}

type PreviewEdit = { at: number; end: number; text: string };

function applyPreviewEdits(html: string, edits: PreviewEdit[]) {
  const chunks: string[] = [];
  let cursor = 0;
  for (const { at, end, text } of edits.sort((a, b) => a.at - b.at)) {
    chunks.push(html.slice(cursor, at), text);
    cursor = end;
  }
  chunks.push(html.slice(cursor));
  return chunks.join("");
}

/**
 * Edits that make served markup play as export does: frame-snapped clip windows, loops that
 * restart where a trimmed mount opens, and media the opaque frame can route through Web Audio.
 * Pages and the scene files their runtime fetches both get them; only pages get the bridge.
 */
function servedMarkupEdits(
  html: string,
  document: DefaultTreeAdapterTypes.Document,
  visitElement?: (
    node: DefaultTreeAdapterTypes.Element,
    attributes: Map<string, string>,
  ) => void,
) {
  const edits: PreviewEdit[] = [];
  const writeTiming = (
    node: DefaultTreeAdapterTypes.Element,
    changes: readonly (readonly [string, string | number])[],
  ) => {
    for (const [name, value] of changes) {
      const location = node.sourceCodeLocation?.attrs?.[name];
      const text = `${name}="${String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;
      if (location)
        edits.push({ at: location.startOffset, end: location.endOffset, text });
      // A baked fade can give a clip automation it did not have.
      else if (node.sourceCodeLocation?.startTag) {
        const at =
          node.sourceCodeLocation.startTag.startOffset +
          node.tagName.length +
          1;
        edits.push({ at, end: at, text: ` ${text}` });
      }
    }
  };
  // The opaque frame needs CORS media for Web Audio, including gain above unity and its level tap.
  // Only the served preview changes; project source and its producer input stay untouched.
  const visit = (
    nodes: DefaultTreeAdapterTypes.ChildNode[],
    fps: Fps = { num: 30, den: 1 },
    trimmed = false,
  ) => {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      const timing = new Map(
        node.attrs.map(({ name, value }) => [name, value]),
      );
      const getAttribute = (name: string) => timing.get(name) ?? null;
      const inTrimmedMount =
        trimmed ||
        (node.attrs.some(({ name }) => HOST_ATTRIBUTES.includes(name)) &&
          hostInPointSeconds({ getAttribute }) > 0);
      visitElement?.(node, timing);
      const {
        fps: nodeFps,
        start,
        end,
        changes,
      } = snappedPreviewWindow(timing, fps);
      if (
        inTrimmedMount &&
        timing.has("loop") &&
        (node.tagName === "audio" || node.tagName === "video")
      )
        loops.push({ node, changes });
      else writeTiming(node, changes);
      if (node.tagName === "audio" || node.tagName === "video") {
        const tag = node.sourceCodeLocation?.startTag;
        if (tag) {
          let attributes = timing.has("crossorigin")
            ? ""
            : ' crossorigin="anonymous"';
          // Chromium can select media before the runtime's preload window is installed.
          // The runtime raises preload for the active and upcoming clips itself.
          if (
            start >= 0 &&
            Number.isFinite(end) &&
            end > start &&
            !timing.has("preload") &&
            !timing.has("autoplay")
          )
            attributes += ' preload="none"';
          if (attributes) {
            const at = tag.startOffset + node.tagName.length + 1;
            edits.push({ at, end: at, text: attributes });
          }
        }
      }
      visit(node.childNodes, nodeFps, inTrimmedMount);
      if ("content" in node)
        visit(node.content.childNodes, nodeFps, inTrimmedMount);
    }
  };
  const loops: {
    node: DefaultTreeAdapterTypes.Element;
    changes: readonly (readonly [string, string | number])[];
  }[] = [];
  visit(document.childNodes);
  // Export's placement of the document's media, read once for the loops and the pictures.
  const placement =
    loops.length || html.includes("<video") ? placedMedia(html) : null;
  // The runtime counts a loop from the element's own start. Export restarts it where a
  // trimmed mount lets it through, so the served loop starts there.
  if (placement && loops.length) {
    const { placed } = placement;
    for (const { node, changes } of loops) {
      const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]));
      const item = placed.get(
        placedKey(node.tagName, {
          getAttribute: (name) => attrs.get(name) ?? null,
        }),
      );
      const played =
        item && startAtPlayed(item, (name) => attrs.get(name) ?? null);
      writeTiming(node, played?.length ? played : changes);
    }
  }
  return { edits, placement };
}

/** A scene file a page's runtime fetches: the page's media and timing treatment, but no bridge. */
export function previewScene(html: string) {
  const { edits } = servedMarkupEdits(
    html,
    parse(html, { sourceCodeLocationInfo: true }),
  );
  return applyPreviewEdits(html, edits);
}

/** CSS that could start an animation or transition after discovery, or bring in more that could. */
const MAY_ANIMATE = /animation|transition|@import|\\/i;

export function previewDocument(
  html: string,
  composition = "index.html",
  dependencies: string | null = null,
  mixSignature?: string,
  audioPending = false,
  rampWindows: RampWindow[] = [],
  capture = false,
  /** The source's zoom stylesheet text, so its timing can change in place. */
  regionCss: string | null = null,
  /** Whether the page's scenes were inlined, or are left for the runtime to fetch. */
  bundled = true,
) {
  html = useFreezeExportSources(html);
  if (!html.includes("data-hf-cutroom-clip-id="))
    html = withPreviewClipIdentities(html);
  const document = parse(html, { sourceCodeLocationInfo: true });
  const root = document.childNodes.find((node) => node.nodeName === "html");
  const head =
    root && "childNodes" in root
      ? root.childNodes.find((node) => node.nodeName === "head")
      : undefined;
  const location = head && "tagName" in head ? head.sourceCodeLocation : null;
  const offset = location?.startTag?.endOffset ?? html.length;
  const sourceTexts: [string, string[]][] = [];
  const styles: string[] = [];
  let externalStyle = false;
  const hiddenAudio: PreviewEdit[] = [];
  let authoredMotion = false;
  // Style text outside Cutroom's transition rules, each part from the top level of its sheet.
  const authoredCss: string[] = [];
  const keyframes: string[] = [];
  const clips: Record<string, string>[] = [];
  const rates: Fps[] = [];
  const { sources, edits: scriptEdits } = compositionScriptSources(
    document,
    composition,
  );
  const { edits, placement } = servedMarkupEdits(
    html,
    document,
    (node, timing) => {
      if (node.tagName === "style") {
        const text = node.childNodes
          .map((child) => ("value" in child ? child.value : ""))
          .join("");
        styles.push(text);
        const { startOffset: at = 0, endOffset: end = 0 } =
          node.childNodes[0]?.sourceCodeLocation ?? {};
        const preview =
          node.parentNode === head
            ? previewTransitionCss(html.slice(at, end), timing)
            : null;
        if (preview) hiddenAudio.push({ at, end, text: preview.text });
        authoredCss.push(
          ...(preview ? [preview.before, preview.after] : [text]),
        );
      }
      const keyframed = timing.get(KEYFRAMES_ATTRIBUTE);
      if (keyframed !== undefined) keyframes.push(keyframed);
      if (timing.get("style")?.includes("drop-shadow("))
        clips.push(Object.fromEntries(timing));
      if (timing.has("data-composition-id"))
        rates.push(snappedPreviewWindow(timing, { num: 30, den: 1 }).fps);
      authoredMotion ||=
        MAY_ANIMATE.test(timing.get("style") ?? "") ||
        timing.has("data-composition-src");
      if (
        node.tagName === "link" &&
        /(?:^|\s)stylesheet(?:\s|$)/i.test(timing.get("rel") ?? "")
      )
        externalStyle = true;
      const id = timing.get("data-hf-cutroom-clip-id");
      if (id && timing.has("data-start")) {
        const text = node.childNodes
          .map((child) =>
            "value" in child
              ? child.value
              : "tagName" in child && child.tagName === "br"
                ? "\n"
                : "",
          )
          .join("");
        sourceTexts.push([
          id,
          [
            canonicalText(text),
            canonicalText(
              node.childNodes
                .map((child) =>
                  "value" in child
                    ? child.value.replace(/[\t\n\f\r ]+/g, " ")
                    : "tagName" in child && child.tagName === "br"
                      ? "\n"
                      : "",
                )
                .join(""),
            ),
          ],
        ]);
      }
    },
  );
  for (const { offset, end, text } of scriptEdits)
    edits.push({ at: offset, end, text });
  // Once discovery finds no CSS animation, the runtime stops looking for ones that start later.
  // Keep the hidden audio's unless live timing rules out scripts and no authored CSS could start one.
  // Cutroom's keyframe sheet, alone or merged after them, animates only clips with keyframes.
  const sheet =
    rates[0] && keyframeStyle(keyframes, rates[0], croppedShadows(clips));
  const generated = sheet?.slice(
    sheet.indexOf("\n") + 1,
    sheet.lastIndexOf("\n"),
  );
  const motion =
    authoredMotion ||
    authoredCss.some((css) => {
      const start = css.trimStart();
      return MAY_ANIMATE.test(
        generated && start.startsWith(generated)
          ? start.slice(generated.length)
          : css,
      );
    });
  if (dependencies !== null && !capture && !externalStyle && !motion)
    edits.push(...hiddenAudio);
  const normalized = applyPreviewEdits(html, edits);
  const served =
    dependencies === null
      ? null
      : servedTiming(normalized, dependencies, regionCss);
  const timing = served?.timing ?? null;
  const pictures =
    placement && html.includes("<video")
      ? pictureTable(placement.placed, placement.fps)
      : null;
  // Escape '<' so authored words cannot terminate the bridge's script element.
  const args = JSON.stringify([
    smpte170mFilter,
    sourceTexts,
    timing && {
      ...timing,
      clips: timing.clips.map(({ id, title, slot, body, space, follows }) => ({
        id,
        slot,
        body,
        space,
        follows,
        titleAttributes: title?.attributes.map(([name]) => name) ?? null,
        animated: Boolean(
          title?.attributes.some(
            ([name, value]) =>
              (name === "data-title-in" || name === "data-title-out") &&
              value !== "none",
          ),
        ),
      })),
    },
    audioPending,
    rampWindows,
    pictures,
    PREVIEW_FRAME_TIMEOUT,
    capture,
    !!timing &&
      /\.wav|\.mkv\?cutroom-sound=1/i.test(html) &&
      safeMediaStyles(styles, externalStyle).audio,
    OFFLINE_SIGN,
  ]).replaceAll("<", "\\u003c");
  // Every composition's first look is drafted before it is saved, so every preview has the controller.
  const createAdjustment = `() => (${adjustmentCapture.toString()})(${spanIndex.toString()},${solidFilter.toString()})`;
  const bridge = `${mixSignature ? `<meta name="cutroom-mix-signature" content="${mixSignature}">` : ""}${compositionDiagnosticsScript(composition, sources, bundled)}<script>${SEEDED_RANDOM_SCRIPT}${pictureScript};(${installPreviewBridge.toString()})(${liveUpdatePlan.toString()}, ${mergeGrade.toString()}, ${JSON.stringify(gradeDefaults)}, ${structureMarkup.toString()}, ${PICTURES}, ${createAdjustment}, ${JSON.stringify([MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE, MAX_AUDIO_GAIN])}, ${SOFTWARE_RENDERER}, ...${args});</script>`;
  // All normalization edits are in the body or attributes after the head's opening tag.
  const insertion = location?.startTag ? offset : normalized.length;
  return {
    html: normalized.slice(0, insertion) + bridge + normalized.slice(insertion),
    timing,
    sceneParts: served?.sceneParts ?? new Map<string, string>(),
    pictures,
  };
}

/** Parse the served document for later live updates, so the first edit does not wait for it. */
export function prepareLivePictures(served: {
  html: string;
  document?: Document;
}) {
  if (served.html.includes("<video"))
    served.document ??= parseHTML(served.html).document;
}

/**
 * The picture table after a live timing update, without compiling again: the served document
 * with the update's timing values written in, placed again. Every update writes every clip's
 * values, so the document is parsed once and rewritten in place.
 */
export function livePictureTable(
  served: { html: string; document?: Document },
  timing: PreviewTiming,
) {
  if (!served.html.includes("<video")) return null;
  const document = (served.document ??= parseHTML(served.html).document);
  const elements = new Map(
    Array.from(
      document.querySelectorAll("[data-hf-cutroom-clip-id]"),
      (element) => [element.getAttribute("data-hf-cutroom-clip-id")!, element],
    ),
  );
  // A clip the update removed leaves the document; it comes back as a piece if undone. A named
  // scene's host is structure, never in the timing, and stays.
  const ids = new Set(timing.clips.map(({ id }) => id));
  const root = document.querySelector("[data-composition-id]");
  for (const [id, element] of elements)
    if (
      !ids.has(id) &&
      element.parentElement === root &&
      !element.hasAttribute("data-composition-id")
    ) {
      element.remove();
      elements.delete(id);
    }
  // A piece cut in place joins the document beside its nearest neighbour, as in the preview.
  for (const [index, { id, html }] of timing.clips.entries()) {
    if (elements.has(id) || !html) continue;
    const template = document.createElement("template");
    template.innerHTML = html;
    const added = template.content.firstElementChild;
    const before = timing.clips
      .slice(0, index)
      .findLast((clip) => elements.has(clip.id));
    const after = timing.clips
      .slice(index + 1)
      .find((clip) => elements.has(clip.id));
    if (!added || !(before || after)) continue;
    if (before) elements.get(before.id)!.after(added);
    else elements.get(after!.id)!.before(added);
    elements.set(id, added);
  }
  for (const { id, values } of timing.clips) {
    const element = elements.get(id);
    if (!element) continue;
    for (const [name, value] of Object.entries(values))
      if (value === null) element.removeAttribute(name);
      else element.setAttribute(name, value);
  }
  const { placed, fps } = placedMedia(document);
  return pictureTable(placed, fps);
}

export function withPreviewBridge(html: string, composition = "index.html") {
  return previewDocument(html, composition).html;
}
