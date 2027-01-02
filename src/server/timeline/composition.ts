import type { SceneFacts } from "../projects/sceneSources";
import type { ProjectFormat } from "../../shared/projectFormat";
import {
  AudioAutomationError,
  RATE_TARGET,
} from "@hyperframes/core/audio-automation";
import { parseRateLane, sourceTimeAt } from "@hyperframes/core/speed-ramp";
import { z } from "zod";
import {
  isCompositionVariable,
  scanVariableUsage,
} from "@hyperframes/core/variables";
import { withoutAssetRevision } from "@hyperframes/core/preview-quality";
import {
  motionBlurAttributeEdits,
  readMotionBlurSettings,
} from "@hyperframes/core/motion-blur-settings";
import {
  CSS_URL_RE,
  rewriteSrcsetUrls,
} from "@hyperframes/parsers/asset-paths";
import { localMediaPath } from "../../shared/media";
import {
  fontVariableFamily,
  parseSceneVariableValues,
  shapedVariableValue,
  variableDefaultValue,
  VariableError,
} from "../../shared/variables";
import type {
  CompositionVariable,
  VariableBinding,
  VariableValue,
} from "../../shared/variables";
import {
  changedChoices,
  changedWords,
  isWordChoices,
  undoChoices,
  undoWords,
} from "../captions/wordChoices";
import { freezeExportSource } from "../hyperframes/freezeSources";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { readFadeSeconds } from "@hyperframes/core/audio-fade";
import { HF_AUDIO_CARVE_ATTR } from "@hyperframes/core/audio-carve";
import {
  fitPictureFades,
  framesAfter,
  framesBefore,
  takesTransition,
} from "../../shared/timeline/transition";
import { elementClip } from "../../shared/timeline/element";
import {
  isCrossfadeAutomation,
  readPictureFades,
  readTransitions,
  TRANSITION_STYLE_ATTRIBUTE,
  transitionAttributes,
  transitionStyle,
} from "./transitions";
import {
  canonicalText,
  firstTextLine,
  isAudioKind,
  KeyframesSchema,
  MOTION_BLUR_PRESETS,
  SceneStepsSchema,
} from "../../shared/timeline/schema";
import { fpsToFfmpegArg, parseFpsWithDefault } from "@hyperframes/core";
import {
  clipStyle,
  readClipStyle,
  readColourVariable,
  readFontVariable,
  readElementStyle,
  uncutShadow,
  writeClipStyle,
} from "./style";
import { readPosition, positionAttributes } from "./position";
import {
  KEYFRAMES_ATTRIBUTE,
  KEYFRAME_STYLE_ATTRIBUTE,
  croppedShadows,
  keyframeStyle,
  keyframesAttribute,
  readKeyframes,
} from "./keyframes";
import { shiftKeyframes } from "../../shared/timeline/keyframes";
import { sameRegion } from "../../shared/timeline/region";
import {
  ADJUSTMENT_ATTRIBUTE,
  REGION_ATTRIBUTE,
  REGION_STYLE_ATTRIBUTE,
  regionStyle,
  regionZooms,
} from "../../shared/timeline/regionStyle";
import { LOOK_ATTRIBUTE, LOOK_ID, lookTrack } from "../../shared/timeline/look";
import {
  SCENES,
  cameraCloseUps,
  samePlacement,
  sceneRuns,
} from "../../shared/timeline/scene";
import { clipName } from "../../shared/timeline/labels";
import { readRegion, regionAttribute } from "./regions";
import {
  CUTROOM_AUDIO_GROUP_PREFIX,
  offsetAutomation,
  trackGainWarning,
} from "../../shared/timeline/mix";
import {
  mainChain,
  readCarve,
  readFxChain,
  readMain,
  writeFxChain,
} from "../../shared/timeline/fx";
import {
  readVersions,
  rebaseVersions,
  versionAttributes,
  versionChanges,
  VERSIONS_ATTRIBUTE,
  VERSION_INDEX_ATTRIBUTE,
} from "./versions";
import { SCENE_GAIN_ATTRIBUTE } from "../hyperframes/sceneSound";
import { VERSION_SILENT_ATTRIBUTE } from "../hyperframes/silentVersions";
import {
  GRADE_ATTRIBUTE,
  canHaveGrade,
  gradeDefaults,
  mergeGrade,
  readGrade,
  writeGrade,
} from "../../shared/timeline/grade";
import {
  BACKGROUND_ATTRIBUTE,
  readBackground,
  writeBackground,
} from "../../shared/timeline/background";
import { posix } from "node:path";
import {
  mediaVersions,
  updateVersionFits,
  versionMedia,
} from "../../shared/timeline/versions";
import {
  DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS,
  isSubCompositionHost,
  encodeUrlPath,
  isTimedElement,
  parseNumeric,
  readClipTiming,
  readMediaOffsetSeconds,
  readPlaybackRate,
  resolveMediaDuration,
  scanHtmlOpeningTags,
  topLevelElements,
} from "@hyperframes/parsers";
import type { ClipTiming, HtmlOpeningTagSpan } from "@hyperframes/parsers";
import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type {
  ClipPart,
  LayerTextSnapshot,
  LayerTextUpdate,
} from "../../shared/layerText";
import {
  editStyle,
  styleDeclarations,
} from "../../shared/timeline/elementStyle";
import {
  TimelineError,
  canonicalSeconds,
  clipEnd,
  frameTime,
  normalizeTimeline,
  splitRefused,
  toFrames,
  toSeconds,
} from "../../shared/timeline/apply";
import {
  readClipSource,
  resolveClip,
  writeClipSource,
} from "../../shared/timeline/clipTiming";
import {
  attrMicros,
  decimalFraction,
  decode,
  encode,
  firstFrame,
  frames,
  localWindows,
} from "../../shared/timeline/piece";
import type { ExactTime } from "../../shared/timeline/piece";
import {
  cssCarriedOn,
  cssCheck,
  cssPiece,
  hasAnimationRule,
  pageNames,
  pageUses,
  splitCheck,
  splitEdits,
  splitPiece,
} from "./splitPage";
import type {
  LinkedUses,
  PageUses,
  PieceMarkup,
  SplitPiece,
} from "./splitPage";
import type { MovedAnimation } from "./moveAnimation";
import { hasRamp } from "../../shared/timeline/speed";
import type { ClipOrigin } from "../../shared/timeline/apply";
import { mixHides, mixSilences, trackMix } from "../../shared/timeline/tracks";
import type { TrackMix } from "../../shared/timeline/tracks";
import {
  declaredFonts,
  readTitle,
  titleAttributes,
  titleStyle,
} from "./titles";
import type {
  Clip,
  ClipKind,
  Fps,
  InsertClip,
  Timeline,
  Title,
  TimelineSettings,
} from "../../shared/timeline/schema";

/** One element of the source, located by byte offsets so edits can leave everything else untouched. */
interface SourceRange {
  start: number;
  end: number;
  /** The bytes the node itself writes: an element's start and end tags, or a text node's text. */
  own: [number, number][];
}

interface OwnedBytes {
  start: number;
  end: number;
  /** The owning node's index in `nodes`. */
  node: number;
  /** The largest `end` among this range and every range sorted before it. */
  reach: number;
}

export interface SourceElement {
  tag: string;
  attrs: Record<string, string>;
  insidePicture?: true;
  children: SourceElement[];
  text: string;
  /** A `<template>`'s inert content, outside the live tree. */
  content: SourceElement[];
  start: number;
  openEnd: number;
  end: number;
  /** Its position among the located nodes, in tree order. */
  index: number;
  /** Elements and text nodes the spec tree places inside it. */
  inner: number;
  /** The spec tree's child nodes, read only when a clip's words are projected. */
  nodes: DefaultTreeAdapterTypes.ChildNode[];
}

export interface ParsedComposition {
  parseError: boolean;
  html: string;
  timeline: Timeline;
  roots: SourceElement[];
  scope: CompositionScope;
  root: SourceElement;
  rootDurationAuthored: boolean;
  elements: Map<string, SourceElement>;
  /** Clips without an id attribute, which carry a positional stand-in id. */
  anonymous: Set<string>;
  ids: Set<string>;
  scripts: string[];
  scriptsAndStyles: string[];
  /** What the page's scripts and stylesheets do with the ids they name. */
  page: PageUses;
  fonts: ReadonlySet<string>;
  /** Measured source lengths in seconds, by `src`. */
  mediaLengths: ReadonlyMap<string, number>;
  /** Source line breaks stay visible when CSS might preserve them; uncertain cascades refuse edits. */
  textLayout: Map<SourceElement, { preserveLines: boolean; reason?: string }>;
  /** Source range of every element (start tag through end tag) and text node, in tree order. */
  nodes: SourceRange[];
  /**
   * Every node's own bytes, sorted by start. Ranges can overlap: text the parser fosters out of a
   * table merges into the text before it, so that text node's range spans the table's tags.
   */
  owned: OwnedBytes[];
  /** The adjustment layer the timeline's look is written as, outside clips and tracks. */
  lookElement?: SourceElement;
  /** Cutroom's `<hf-color-group>` for each graded source, by the source's path. */
  sourceGradeGroups: Map<string, SourceElement>;
  /** Clips that name no length, so HyperFrames ends them where the composition ends. */
  lengthless: Set<string>;
  /** Some clip names no length and starts after the composition ends, so nothing shows it. */
  offScreen: boolean;
}

/**
 * The HTML spec tree (parse5) with source offsets. Elements the parser implied, such as a missing
 * `<body>`, have no source and their children take their place.
 */
function parseElements(html: string) {
  const nodes: SourceRange[] = [];
  const visit = (children: DefaultTreeAdapterTypes.ChildNode[]) => {
    const elements: SourceElement[] = [];
    let text = "";
    for (const node of children) {
      if (defaultTreeAdapter.isTextNode(node)) {
        text += node.value;
        const location = node.sourceCodeLocation;
        if (location)
          nodes.push({
            start: location.startOffset,
            end: location.endOffset,
            own: [[location.startOffset, location.endOffset]],
          });
        continue;
      }
      if (!defaultTreeAdapter.isElementNode(node)) continue;
      const location = node.sourceCodeLocation;
      if (!location?.startTag) {
        const implied = visit(node.childNodes);
        elements.push(...implied.elements);
        text += implied.text;
        continue;
      }
      const index = nodes.length;
      const { startTag, endTag } = location;
      nodes.push({
        start: location.startOffset,
        end: location.endOffset,
        own: [
          [startTag.startOffset, startTag.endOffset],
          ...(endTag
            ? [[endTag.startOffset, endTag.endOffset] as [number, number]]
            : []),
        ],
      });
      const inert = "content" in node;
      const inside = visit(inert ? node.content.childNodes : node.childNodes);
      const contentText =
        inert || node.tagName === "script" || node.tagName === "style"
          ? ""
          : node.tagName === "br"
            ? "\n"
            : inside.text;
      text += /^(?:div|p|h[1-6]|li|section|article)$/.test(node.tagName)
        ? `\n${contentText}\n`
        : contentText;
      const attrs: Record<string, string> = {};
      for (let i = 0; i < node.attrs.length; i++) {
        const attribute = node.attrs[i]!;
        if (attribute.name === "__proto__")
          Object.defineProperty(attrs, attribute.name, {
            value: attribute.value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        else attrs[attribute.name] = attribute.value;
      }
      elements.push({
        text: contentText,
        tag: node.tagName,
        ...(node.tagName === "img" &&
          node.parentNode?.nodeName === "picture" && { insidePicture: true }),
        attrs,
        children: inert ? [] : inside.elements,
        content: inert ? inside.elements : [],
        start: location.startOffset,
        openEnd: location.startTag.endOffset,
        end: location.endOffset,
        index,
        inner: nodes.length - index - 1,
        nodes: inert ? [] : node.childNodes,
      });
    }
    return { elements, text };
  };
  let parseError = false;
  const document = parse(html, {
    sourceCodeLocationInfo: true,
    onParseError: () => {
      parseError = true;
    },
  });
  const { elements: roots } = visit(document.childNodes);
  const owned: OwnedBytes[] = [];
  for (let index = 0; index < nodes.length; index++) {
    const own = nodes[index]!.own;
    for (let j = 0; j < own.length; j++) {
      const [start, end] = own[j]!;
      owned.push({ start, end, node: index, reach: 0 });
    }
  }
  owned.sort((a, b) => a.start - b.start);
  let reach = 0;
  for (let i = 0; i < owned.length; i++) {
    const range = owned[i]!;
    if (range.end > reach) reach = range.end;
    range.reach = reach;
  }
  return { roots, nodes, owned, parseError, document: new WeakRef(document) };
}

function collectDescendants(
  elements: SourceElement[],
  out: SourceElement[],
  includeTemplates = false,
) {
  for (let i = 0; i < elements.length; i++) {
    const element = elements[i]!;
    out.push(element);
    if (element.children.length)
      collectDescendants(element.children, out, includeTemplates);
    if (includeTemplates && element.content.length)
      collectDescendants(element.content, out, true);
  }
}

function* descendants(
  elements: SourceElement[],
  includeTemplates = false,
): Generator<SourceElement> {
  for (const element of elements) {
    yield element;
    yield* descendants(element.children, includeTemplates);
    if (includeTemplates) yield* descendants(element.content, true);
  }
}

function clipKind(element: SourceElement): ClipKind {
  if (element.tag === "audio")
    return element.attrs["data-cutroom-kind"] === "voiceover"
      ? "voiceover"
      : "audio";
  if (element.tag === "video") return "video";
  if (element.tag === "img") return "image";
  return isSubCompositionHost(element) ? "composition" : "element";
}

function hasVideoAudio({ tag, attrs }: SourceElement) {
  return (
    tag === "video" &&
    (attrs.muted === undefined ||
      attrs["data-cutroom-muted"] !== undefined ||
      attrs[AUDIO_MUTED] !== undefined) &&
    (attrs["data-has-audio"] ?? "true") === "true"
  );
}

const isScene = ({ attrs }: SourceElement) =>
  attrs["data-composition-id"] !== undefined ||
  attrs["data-composition-src"] !== undefined;

/** Whether an element inside this one plays sound. */
const holdsSound = (
  element: SourceElement,
  silent: ReadonlySet<string>,
): boolean =>
  element.children.some(
    (child) =>
      ((child.tag === "audio" || hasVideoAudio(child)) &&
        !silent.has(sourceOf(child) ?? "")) ||
      holdsSound(child, silent),
  );

/**
 * Whether what this element holds has to stay in step when time goes from its middle: a video, a
 * scene that plays footage, or sound with no text beside it. Sound under text is an effect.
 */
const holdsFootage = (
  element: SourceElement,
  scenes: ProjectionOptions["scenes"],
) => {
  const inside = [...descendants(element.children)];
  return (
    inside.some(
      ({ tag, attrs }) =>
        tag === "video" ||
        scenes?.get(attrs["data-composition-src"] ?? "")?.footage,
    ) ||
    (!firstTextLine(element.text) && inside.some(({ tag }) => tag === "audio"))
  );
};

/**
 * The timing changes for what a clip holds when its content moves by `shift` seconds. HyperFrames
 * counts the start of an element inside a clip from the scene's start, not the clip's, and never
 * before 0, so one that would start earlier loses that much from its beginning.
 */
function innerTiming(clip: SourceElement, shift: number) {
  const found: { element: SourceElement; changes: AttributeChange[] }[] = [];
  const visit = (element: SourceElement) => {
    const { tag, attrs } = element;
    const media = tag === "video" || tag === "audio";
    const start =
      attrs["data-start"] === undefined && media
        ? 0
        : parseNumeric(attrs["data-start"]);
    if (start !== null) {
      const next = canonicalSeconds(start + shift);
      const early = Math.max(0, -next);
      const changes: AttributeChange[] = [
        ["data-start", String(Math.max(0, next))],
      ];
      const end = parseNumeric(attrs["data-end"]);
      if (end !== null)
        changes.push([
          "data-end",
          String(Math.max(0, canonicalSeconds(end + shift))),
        ]);
      if (early) {
        const duration = parseNumeric(attrs["data-duration"]);
        if (duration !== null && duration > early)
          changes.push([
            "data-duration",
            String(canonicalSeconds(duration - early)),
          ]);
        if (
          (duration !== null && duration <= early) ||
          (end !== null && end + shift <= 0)
        )
          changes.push(["data-hidden", ""]);
        if (media || isScene(element))
          changes.push([
            attrs["data-playback-start"] === undefined
              ? "data-media-start"
              : "data-playback-start",
            String(
              canonicalSeconds(
                readMediaOffsetSeconds((name) => attrs[name] ?? null) +
                  early * (parseNumeric(attrs["data-playback-rate"]) ?? 1),
              ),
            ),
          ]);
      }
      found.push({ element, changes });
    }
    if (!isScene(element)) element.children.forEach(visit);
  };
  if (shift && !isScene(clip)) clip.children.forEach(visit);
  return found;
}

const AUDIO_MUTED = "data-cutroom-audio-muted";

/**
 * The mute attributes a video wants. Its own mute is a plain `muted`, so a writer that does not
 * know the marker still keeps the sound off; a mute the mix or a hidden clip needs is marked too.
 */
function muteAttributes(
  clip: Clip,
  mix: TrackMix,
  attrs: Readonly<Record<string, string>>,
) {
  const authored =
    attrs.muted !== undefined &&
    attrs["data-cutroom-muted"] === undefined &&
    attrs[AUDIO_MUTED] === undefined;
  const sound = clip.kind === "video" && clip.hasAudio;
  const own = sound && clip.audioMuted === true;
  const off = sound && (!clip.enabled || mixSilences(mix, clip));
  return {
    muted: authored || off,
    "data-cutroom-muted": off && !authored && !own,
    [AUDIO_MUTED]: own,
  };
}

/** A title must have both valid settings and words that can be edited as plain text. */
function readElementTitle(
  element: SourceElement,
  fps: Fps,
  fonts: ReadonlySet<string>,
) {
  const read = readTitle(element.attrs, fps, fonts);
  if (read && "title" in read && !elementText(element)?.plain)
    return {
      reason:
        "This title must contain non-empty plain text. Edit it in the source.",
    };
  return read;
}

const HTML_SPACE = /[\t\n\f\r ]+/g;

/**
 * A text element's words, with `<br>` as a line break. `plain` is false when anything else is
 * inside, such as a `<span>` or a comment, which a text edit would delete.
 */
function elementText(element: SourceElement, preserveLines = false) {
  if (
    element.tag === "svg" ||
    element.tag === "canvas" ||
    element.tag === "iframe"
  )
    return null;
  let plain = true;
  let text = "";
  const visit = (nodes: DefaultTreeAdapterTypes.ChildNode[]) => {
    for (const node of nodes) {
      if (defaultTreeAdapter.isTextNode(node))
        text += node.value.replace(
          preserveLines ? /[\t\f ]+/g : HTML_SPACE,
          " ",
        );
      else if (!defaultTreeAdapter.isElementNode(node)) plain = false;
      else if (node.tagName === "br") text += "\n";
      else {
        plain = false;
        if (["script", "style", "template"].includes(node.tagName)) continue;
        // Shown, never written: neighbouring elements read as separate words.
        text += " ";
        visit(node.childNodes);
        text += " ";
      }
    }
  };
  visit(element.nodes);
  text = canonicalText(text);
  return text ? { text, plain } : null;
}

/**
 * Whether a script writes this element's words: by id in the same statement, through a variable
 * it was read into, or as a GSAP text tween. Scripts that reach it another way are not detected,
 * and a text edit there changes the source the script then overwrites.
 */
export function scriptWritesText(
  scripts: readonly string[],
  id: string,
): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reference = `(?:#${escaped}(?![\\w-])|["'\`]${escaped}["'\`])`;
  const write =
    "(?:textContent|innerText|innerHTML|outerHTML|replaceChildren|insertAdjacentHTML|insertAdjacentText)\\b";
  const direct = new RegExp(`${reference}[^;{}]{0,120}\\.${write}`);
  const tween = new RegExp(
    `${reference}["'\`]?\\s*,\\s*\\{[^}]{0,400}\\b(?:text|scrambleText)\\s*:`,
  );
  const held = new RegExp(
    `(?:const|let|var)\\s+([\\w$]+)\\s*=[^;\\n]{0,160}${reference}`,
    "g",
  );
  return scripts.some(
    (script) =>
      direct.test(script) ||
      tween.test(script) ||
      [...script.matchAll(held)].some(([, name]) =>
        new RegExp(
          `(?<![\\w$.])${name!.replaceAll("$", "\\$")}\\.${write}`,
        ).test(script),
      ),
  );
}

/** A scene whose clip takes its length from the scene's file. */
const namesNoLength = ({ attrs }: SourceElement) =>
  !!attrs["data-composition-src"] &&
  attrs["data-duration"] === undefined &&
  attrs["data-end"] === undefined;

export const sourceOf = (
  element: SourceElement,
  stripAssetRevision = false,
) => {
  const src =
    element.attrs.src ??
    element.children.find((child) => child.tag === "source")?.attrs.src ??
    null;
  return src !== null && stripAssetRevision ? withoutAssetRevision(src) : src;
};

/**
 * How HyperFrames loads a composition file. The project's entry document renders its live tree, as
 * the browser builds it, so `<template>` content there is inert. Any other file is loaded as a
 * sub-composition, whose content is its first live `<template>` holding a composition, or its first
 * live `<template>` when none does, as `resolveSubCompositionContent` in `@hyperframes/parsers` reads
 * it for preview and render.
 */
export type CompositionScope = "document" | "sub-composition";
export const compositionScope = (path: string): CompositionScope =>
  path === "index.html" ? "document" : "sub-composition";

/**
 * The template a sub-composition's content is in. The empty template a Script cut leaves where its
 * take sat (`scriptAnchor` in the export planners) is not a scene, so a duplicated timeline that
 * carries one still reads its live tree.
 */
function sceneTemplate(live: SourceElement[], scope: CompositionScope) {
  if (scope !== "sub-composition") return undefined;
  const templates = live.filter(
    (element) =>
      element.tag === "template" &&
      !(
        element.attrs["data-cutroom-anchor"] !== undefined &&
        !element.content.length
      ),
  );
  return (
    templates.find(({ content }) =>
      [...descendants(content)].some(
        ({ attrs }) => attrs["data-composition-id"] !== undefined,
      ),
    ) ?? templates[0]
  );
}

/** The elements a composition renders in its scope; projection, readback, and media all use it. */
export function scopeElements(
  roots: SourceElement[],
  scope: CompositionScope,
): SourceElement[] {
  const live: SourceElement[] = [];
  collectDescendants(roots, live);
  const template = sceneTemplate(live, scope);
  if (!template) return live;
  const scoped: SourceElement[] = [];
  collectDescendants(template.content, scoped);
  return scoped;
}

/**
 * The source trees of the latest revisions. An edit's readback, review, the next timeline read
 * and the next edit all read the same bytes, so they share one parse. Callers only read a tree.
 */
const markups: Record<CompositionScope, Map<string, CompositionMarkup>> = {
  document: new Map(),
  "sub-composition": new Map(),
};
const MARKUPS_KEPT = 8;

/** Read-only: the preview often needs the same source offsets the track mix just read. */
export function compositionDocument(html: string, scope: CompositionScope) {
  return (
    markups[scope].get(html)?.document.deref() ??
    parse(html, { sourceCodeLocationInfo: true })
  );
}

/** Read a composition's source tree once for media discovery and timeline projection. */
export function compositionMarkup(
  html: string,
  scope: CompositionScope = "document",
): CompositionMarkup {
  const kept = markups[scope];
  const markup = kept.get(html) ?? readMarkup(html, scope);
  // Most recently read last, so the oldest is first to go.
  kept.delete(html);
  kept.set(html, markup);
  if (kept.size > MARKUPS_KEPT) kept.delete(kept.keys().next().value!);
  return markup;
}

function readMarkup(html: string, scope: CompositionScope) {
  const tree = parseElements(html);
  const all = scopeElements(tree.roots, scope);
  const styles: SourceElement[] = [];
  for (let i = 0; i < all.length; i++) {
    const element = all[i]!;
    if (element.tag === "style") styles.push(element);
  }
  const allStyles: SourceElement[] = [];
  const collectStyles = (elements: SourceElement[]) => {
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]!;
      if (element.tag === "style") allStyles.push(element);
      if (element.children.length) collectStyles(element.children);
      if (element.content.length) collectStyles(element.content);
    }
  };
  collectStyles(tree.roots);
  /** The media its clips play, and the scenes whose clips take their length from the scene's file. */
  const sources = ({ images = false, versions = false } = {}) => {
    const urls = new Set<string>();
    for (const element of all) {
      const { tag, attrs } = element;
      if (!images && namesNoLength(element)) {
        urls.add(attrs["data-composition-src"]!);
        continue;
      }
      if (tag !== "video" && tag !== "audio" && !(images && tag === "img"))
        continue;
      const src = sourceOf(element);
      if (src === null) continue;
      urls.add(src);
      const kind = clipKind(element);
      if (!versions || !mediaVersions(kind)) continue;
      const { versions: list = [] } = readVersions(
        kind,
        src,
        element.attrs[VERSIONS_ATTRIBUTE],
        element.attrs[VERSION_INDEX_ATTRIBUTE],
      );
      for (const version of list) urls.add(version.src);
    }
    return [...urls];
  };
  /** The scene files its clips play or list as versions, as authored `src` values. */
  const scenes = () => {
    const urls = new Set<string>();
    for (const { attrs } of all) {
      const src = attrs["data-composition-src"];
      if (!src) continue;
      urls.add(src);
      const { versions = [] } = readVersions(
        "composition",
        src,
        attrs[VERSIONS_ATTRIBUTE],
        attrs[VERSION_INDEX_ATTRIBUTE],
      );
      for (const version of versions) urls.add(version.src);
    }
    return [...urls];
  };
  /** The stylesheets and scripts the page links to, as authored. */
  const linkedCode = () => [
    ...new Set(
      all.flatMap(({ tag, attrs }) =>
        tag === "script" && attrs.src
          ? [attrs.src]
          : tag === "link" &&
              attrs.href &&
              /\bstylesheet\b/i.test(attrs.rel ?? "")
            ? [attrs.href]
            : [],
      ),
    ),
  ];
  return {
    ...tree,
    html,
    scope,
    all,
    styles,
    allStyles,
    sources,
    scenes,
    linkedCode,
  };
}

/** The page's own scripts and stylesheets, without the ones Cutroom writes. */
export const authoredCode = ({ all, html, nodes }: CompositionMarkup) =>
  all.flatMap((element) =>
    element.tag === "script" ||
    (element.tag === "style" &&
      element.attrs["data-cutroom-track-stacking"] === undefined &&
      element.attrs["data-cutroom-titles"] === undefined &&
      element.attrs[TRANSITION_STYLE_ATTRIBUTE] === undefined &&
      element.attrs[KEYFRAME_STYLE_ATTRIBUTE] === undefined &&
      element.attrs[REGION_STYLE_ATTRIBUTE] === undefined)
      ? [
          {
            element,
            text: html.slice(
              element.openEnd,
              nodes[element.index]!.own[1]?.[0] ?? element.end,
            ),
          },
        ]
      : [],
  );

/** Local or remote media references, as authored `src` values. */
export function mediaSources(
  html: string,
  scope: CompositionScope,
  {
    images = false,
    versions = false,
  }: { images?: boolean; versions?: boolean } = {},
): string[] {
  return compositionMarkup(html, scope).sources({ images, versions });
}

export type CompositionMarkup = ReturnType<typeof readMarkup>;

const markupDeclaredFonts = new WeakMap<CompositionMarkup, readonly string[]>();
const parsedMarkups = new WeakMap<ParsedComposition, CompositionMarkup>();

function declaredFontsOf(markup: CompositionMarkup): readonly string[] {
  let cached = markupDeclaredFonts.get(markup);
  if (cached === undefined) {
    cached = declaredFonts(markup.html);
    markupDeclaredFonts.set(markup, cached);
  }
  return cached;
}

/**
 * Reads `data-fps` the way HyperFrames does: absent means 30, and anything `parseFps` rejects,
 * decimals like 29.97 included, is refused rather than projected at a rate the runtime ignores.
 */
function compositionFps(raw: string | undefined): Fps {
  const parsed = parseFpsWithDefault(raw);
  if (parsed.ok) return parsed.value;
  const ignored = `HyperFrames ignores data-fps="${raw}" and plays the composition at 30 fps.`;
  if (parsed.reason !== "ambiguous-decimal")
    throw new TimelineError(
      "unsupported",
      `${ignored} Use a whole number from 1 to 240 or a fraction such as 30000/1001.`,
    );
  const decimal = Number(raw);
  const ntsc = Math.round(decimal * 1.001);
  throw new TimelineError(
    "unsupported",
    ntsc > 1 && Math.abs((ntsc * 1000) / 1001 - decimal) < 0.005
      ? `${ignored} Write the exact rate, data-fps="${ntsc * 1000}/1001".`
      : `${ignored} Write it as a whole number or a fraction.`,
  );
}

/** Shared source-to-clip projection for the timeline and isolated picture bridge. */
function compositionRoot(
  all: SourceElement[],
  scope: CompositionScope,
  rootId?: string,
) {
  const rootOf = (elements: SourceElement[]) =>
    elements.find(
      (element) =>
        element.attrs["data-root"] === "true" &&
        element.attrs["data-composition-id"] !== undefined,
    ) ??
    elements.find(
      (element) => element.attrs["data-composition-id"] !== undefined,
    );
  const root =
    rootId === undefined
      ? rootOf(all)
      : all.find((element) => element.attrs["data-composition-id"] === rootId);
  if (!root)
    throw new TimelineError(
      "unsupported",
      scope === "document"
        ? "This file has no live element with data-composition-id."
        : "This sub-composition has no element with data-composition-id.",
    );
  return root;
}

function resolveElementTimings(
  all: SourceElement[],
  fps: Fps,
  mediaLengths: ReadonlyMap<string, number>,
  stripAssetRevision = false,
) {
  const byId = new Map<string, SourceElement>();
  for (const element of all)
    if (element.attrs.id && !byId.has(element.attrs.id))
      byId.set(element.attrs.id, element);
  const sceneLength = ({ attrs }: SourceElement) =>
    mediaLengths.get(attrs["data-composition-src"] ?? "");
  const lengthOf = (element: SourceElement) => {
    if (element.tag !== "video" && element.tag !== "audio") return null;
    const src = sourceOf(element, stripAssetRevision);
    return src ? (mediaLengths.get(src) ?? null) : null;
  };

  let measured = false;
  const windows = localWindows({
    fps,
    elements: all
      .filter(({ attrs }) => attrs.id || attrs["data-start"] !== undefined)
      .map((element) => {
        const attribute = (name: string) => element.attrs[name] ?? null;
        const read = readClipTiming({ getAttribute: attribute });
        const expression = read.startExpression;
        const start =
          expression?.kind === "reference"
            ? {
                ref: String(byId.get(expression.refId)?.index ?? ""),
                offsetUs: attrMicros(expression.offset),
              }
            : { us: attrMicros(expression?.value ?? 0) };
        const kind = clipKind(element);
        const sourceDurationSeconds =
          read.duration === null || read.duration < 0
            ? lengthOf(element)
            : null;
        measured ||=
          sourceDurationSeconds !== null ||
          (kind === "composition" && namesNoLength(element));
        const naturalSeconds =
          kind === "image"
            ? DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS
            : sourceDurationSeconds !== null &&
                (kind === "video" || isAudioKind(kind))
              ? (resolveMediaDuration({
                  tag: isAudioKind(kind) ? "audio" : "video",
                  authoredDurationSeconds: null,
                  sourceDurationSeconds,
                  mediaStartSeconds: readMediaOffsetSeconds(attribute),
                  playbackRate: readPlaybackRate(attribute),
                }).seconds ?? undefined)
              : kind === "composition"
                ? sceneLength(element)
                : undefined;
        return {
          id: String(element.index),
          element,
          read,
          start,
          naturalSeconds,
          ...(read.duration !== null && {
            durationUs: attrMicros(read.duration),
          }),
          ...(read.durationSource === "legacy-end" &&
            read.end !== null && { endUs: attrMicros(read.end) }),
        };
      }),
  });
  const timings = new Map(
    windows.map(({ el, start, end }) => [
      el.element,
      { ...el.read, begin: start, finish: end },
    ]),
  );
  return { byId, lengthOf, timings, measured };
}

/** The windows known from the page and any measured media lengths, keyed by opening tag offset. */
export function compositionWindows(
  html: string,
  scope: CompositionScope,
  mediaLengths: ReadonlyMap<string, number> = new Map(),
) {
  const { all } = compositionMarkup(html, scope);
  const root = compositionRoot(all, scope);
  const { byId, timings } = resolveElementTimings(
    all,
    compositionFps(root.attrs["data-fps"]),
    mediaLengths,
  );
  const knownStarts = new Map<SourceElement, boolean>();
  function hasKnownStart(element: SourceElement): boolean {
    const cached = knownStarts.get(element);
    if (cached !== undefined) return cached;
    // A cycle cannot establish a start, either.
    knownStarts.set(element, false);
    const expression = timings.get(element)?.startExpression;
    const target =
      expression?.kind === "reference" && byId.get(expression.refId);
    const known =
      expression?.kind !== "reference" ||
      (!!target && !!timings.get(target)?.finish && hasKnownStart(target));
    knownStarts.set(element, known);
    return known;
  }
  return new Map(
    Array.from(timings)
      .filter(([element]) => hasKnownStart(element))
      .map(([element, { begin, finish }]) => [
        element.start,
        { start: begin, end: finish },
      ]),
  );
}

/**
 * Where HyperFrames ends a clip that names no length: the root's length, or else where the clips
 * with a length end, though offline media without a root length has no end to follow.
 */
const lengthlessEnd = (
  rootEnd: number | null,
  clipsEnd: number | null,
  tag: string,
) => rootEnd ?? (tag === "video" || tag === "audio" ? null : clipsEnd);

function projectComposition(
  { scope, all }: CompositionMarkup,
  {
    mediaLengths = new Map(),
    rootId,
    stripAssetRevision = false,
  }: {
    /** A bundled scene instance whose tracks are mixed independently of its parent. */
    rootId?: string;
    /** Measured source lengths in seconds, by `src`. */
    mediaLengths?: ReadonlyMap<string, number>;
    /** Ignore studio preview `?hf-rev=` stamps when resolving source roles and lengths. */
    stripAssetRevision?: boolean;
  } = {},
) {
  const root = compositionRoot(all, scope, rootId);
  const fps = compositionFps(root.attrs["data-fps"]);
  const { byId, lengthOf, timings, measured } = resolveElementTimings(
    all,
    fps,
    mediaLengths,
    stripAssetRevision,
  );
  type Timing = ClipTiming & { begin: ExactTime; finish: ExactTime | null };
  const timing = (element: SourceElement) => timings.get(element)!;

  const rows: {
    id: string;
    element: SourceElement;
    read: Timing;
    start: number;
    end: number;
    edges: ReturnType<typeof readTransitions>;
    lengthless: boolean;
  }[] = [];
  let offScreen = false;
  const clipIds = new Map<SourceElement, string>();
  const used = new Set<string>();
  const anonymous = new Set<string>();
  let synthetic = 0;
  const clips = topLevelElements(root).filter(
    ({ attrs }) =>
      attrs["data-start"] !== undefined && attrs[LOOK_ATTRIBUTE] === undefined,
  );
  // HyperFrames shows a clip that names no length, such as a graphic without data-duration or
  // media whose file is missing, until the composition ends: the root's length, or else where
  // the clips with a length end. It never makes the composition longer.
  const rootSeconds = parseNumeric(root.attrs["data-duration"]);
  const rootEnd =
    rootSeconds !== null && rootSeconds > 0 ? toFrames(rootSeconds, fps) : null;
  const ends = clips.flatMap((element) => {
    const { finish } = timing(element);
    return finish === null ? [] : [Number(firstFrame(finish, fps))];
  });
  const clipsEnd = ends.length ? Math.max(...ends) : null;
  for (const element of clips) {
    const read = timing(element);
    if (read.trackIndex < 0)
      throw new TimelineError(
        "unsupported",
        `Clip ${element.attrs.id || element.attrs["data-hf-id"] || "clip"} has a negative data-track-index.`,
      );
    let start = Number(firstFrame(read.begin, fps));
    // In a root without a length, offline media keeps a fixed stand-in instead, so edits elsewhere
    // can't move its end before its file is back. With no end known, a clip takes HyperFrames'
    // default image length.
    const lengthless = read.finish === null;
    let end =
      read.finish === null
        ? (lengthlessEnd(rootEnd, clipsEnd, element.tag) ??
          start + toFrames(DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS, fps))
        : Number(firstFrame(read.finish, fps));
    // Shorter than a frame is never on screen, and the editor cannot address it. That includes a
    // clip that names no length and starts where the composition has already ended.
    if (end <= start) {
      offScreen ||= lengthless;
      continue;
    }
    // The clip is the element less the media it plays under its transitions.
    let edges = takesTransition({ kind: clipKind(element) })
      ? readTransitions(element.attrs, fps)
      : { in: null, out: null };
    const before = edges.in ? framesBefore(edges.in) : 0;
    const after = edges.out ? framesAfter(edges.out) : 0;
    if (end - start - before - after >= 1) {
      start += before;
      end -= after;
    } else edges = { in: null, out: null };
    // Clips without a unique id get a positional stand-in; edits locate them by offset, not id.
    let id = element.attrs.id || element.attrs["data-hf-id"];
    while (!id || used.has(id) || (id !== element.attrs.id && byId.has(id)))
      id = `clip-${++synthetic}`;
    if (!element.attrs.id) anonymous.add(id);
    used.add(id);
    clipIds.set(element, id);
    rows.push({ id, element, read, start, end, edges, lengthless });
  }

  return {
    root,
    fps,
    byId,
    rows,
    offScreen,
    anonymous,
    clipIds,
    timing,
    lengthOf,
    ownersMatchSource: rootId === undefined && !measured,
  };
}

/** Read physical edges before the timeline projection rounds them up for visibility. */
export function formatWindows(
  parsed: ParsedComposition,
  mediaLengths: ReadonlyMap<string, number>,
) {
  const { root, byId, timing, clipIds } = projectComposition(
    compositionMarkup(parsed.html, parsed.scope),
    { mediaLengths },
  );
  // The look is no clip: the writer fits it to the new length.
  return topLevelElements(root)
    .filter(
      ({ attrs }) =>
        attrs["data-start"] !== undefined &&
        attrs[LOOK_ATTRIBUTE] === undefined,
    )
    .map((element) => {
      const { startExpression, begin, finish } = timing(element);
      const clipId = clipIds.get(element);
      const name =
        element.attrs["data-label"] ?? clipId ?? element.attrs.id ?? "clip";
      const reference = startExpression?.kind === "reference";
      if (!startExpression || (reference && !byId.has(startExpression.refId)))
        throw new TimelineError(
          "unsupported",
          `Cannot change the frame rate of ${name}: its start cannot be resolved.`,
        );
      return { clipId, name, start: begin, end: finish, reference };
    });
}

function sourceOwners(markup: CompositionMarkup) {
  // Review reads the default root without measured lengths. Either can change which clips exist.
  const saved = projections.get(markup);
  if (saved?.ownersMatchSource) return saved.parsed;

  const { rows, anonymous } = projectComposition(markup);
  const elements = new Map<string, SourceElement>();
  for (const row of rows) {
    const { id, element } = row;
    elements.set(id, element);
  }
  return { elements, anonymous };
}

/** Only authored clip owners and their byte ranges are needed to attribute source changes. */
export function compositionSourceOwners(html: string, scope: CompositionScope) {
  const markup = compositionMarkup(html, scope);
  const { elements, anonymous } = sourceOwners(markup);
  const clips = [];
  for (const [id, element] of elements) {
    if (!anonymous.has(id))
      clips.push({
        id,
        element,
        kind: clipKind(element),
        link: element.attrs["data-link"] || null,
      });
  }
  return { roots: markup.roots, clips };
}

/** Timeline identities keyed by source offset; the preview never invents its own clip names. */
export function compositionClipLocations(
  html: string,
  scope: CompositionScope = "document",
  mediaLengths: ReadonlyMap<string, number> = new Map(),
) {
  const markup = compositionMarkup(html, scope);
  const { root, rows } = projectComposition(markup, { mediaLengths });
  const counts = idCounts(markup.all);
  const clips = new Set(rows.map(({ element }) => element));
  const parts = [...clips]
    .filter(isGraphic)
    .concat(root)
    .flatMap((owner) => partsIn(owner, counts, clips));
  return {
    clips: new Map(rows.map(({ id, element }) => [element.start, id])),
    parts: new Map(parts.map(({ id, element }) => [element.start, id])),
  };
}

function idCounts(all: readonly SourceElement[]) {
  const counts = new Map<string, number>();
  for (const { attrs } of all)
    if (attrs.id) counts.set(attrs.id, (counts.get(attrs.id) ?? 0) + 1);
  return counts;
}

const isGraphic = (element: SourceElement) =>
  clipKind(element) === "element" &&
  element.attrs[ADJUSTMENT_ATTRIBUTE] === undefined;

/** Elements that draw nothing of their own. */
const UNDRAWN = new Set([
  "template",
  "script",
  "style",
  "noscript",
  "noembed",
  "noframes",
  "xmp",
  "link",
  "meta",
  "source",
  "track",
  "audio",
  "br",
  "wbr",
  "hf-audio-group",
]);
/** Elements drawn as one picture, whose insides are not HTML boxes. */
const WHOLE = new Set(["svg", "math", "canvas", "iframe"]);

/**
 * The elements inside a graphic, or loose in the composition, that are not clips or scenes of their
 * own, in source order. One is addressed by its id when no other element has it, otherwise by its
 * place in its owner.
 */
function partsIn(
  owner: SourceElement,
  counts: ReadonlyMap<string, number>,
  clips: ReadonlySet<SourceElement>,
) {
  const parts: {
    id: string;
    element: SourceElement;
    depth: number;
    /** A variable writes the words. */
    bound: boolean;
  }[] = [];
  const visit = (
    parent: SourceElement,
    place: string,
    depth: number,
    ancestorBound: boolean,
  ) => {
    for (const [index, element] of parent.children.entries()) {
      if (
        isSubCompositionHost(element) ||
        clips.has(element) ||
        element.attrs[LOOK_ATTRIBUTE] !== undefined ||
        UNDRAWN.has(element.tag)
      )
        continue;
      const at = `${place}${index}`;
      const { id } = element.attrs;
      const bound =
        ancestorBound || element.attrs["data-var-text"] !== undefined;
      parts.push({
        id: id && counts.get(id) === 1 ? id : `@${at}`,
        element,
        depth,
        bound,
      });
      if (!WHOLE.has(element.tag)) visit(element, `${at}.`, depth + 1, bound);
    }
  };
  visit(owner, "", 0, owner.attrs["data-var-text"] !== undefined);
  return parts;
}

/** What a part is called: its own words when it has a few, otherwise its id, class or kind. */
function partName({ tag, attrs }: SourceElement, text: string | null) {
  const words = text?.replace(/\s+/g, " ");
  if (words && words.length <= 60) return words;
  return (
    attrs.id ||
    attrs.class?.trim().split(/\s+/)[0] ||
    (tag === "img" ? "Image" : tag === "svg" ? "Drawing" : "Box")
  );
}

/**
 * Plain authored descendants are addresses within one timed source owner, not timeline clips.
 * With no clip, they are the composition's own elements outside its clips.
 */
export function inspectLayerText(
  html: string,
  composition: string,
  lockedTracks: ReadonlySet<number>,
  clipId: string | undefined,
) {
  const scope = compositionScope(composition);
  const markup = compositionMarkup(html, scope);
  const { all, roots, nodes, owned } = markup;
  const { root, rows } = projectComposition(markup);
  const clip = rows.find(({ id }) => id === clipId);
  if (!clip && clipId !== undefined)
    throw new TimelineError("not_found", `No clip ${clipId}.`);
  const locked = !!clip && lockedTracks.has(clip.read.trackIndex);
  const layers: LayerTextSnapshot["layers"] = [];
  const parts: Omit<ClipPart, "replaced" | "scripted">[] = [];
  const elements = new Map<string, SourceElement>();
  const write = (
    id: string,
    {
      text,
      style,
      opacity,
    }: Pick<LayerTextUpdate, "text" | "style" | "opacity">,
  ) => {
    const element = elements.get(id);
    if (!element)
      throw new TimelineError(
        "unsupported",
        "This part cannot be edited here. Use Source.",
      );
    const read = readElementStyle(element.attrs.style);
    const before: Record<string, string | null> = styleDeclarations(read);
    const after = styleDeclarations(style ? editStyle(read, style) : read);
    const changes = Object.fromEntries(
      Object.entries({
        ...after,
        ...(opacity !== undefined && {
          opacity: opacity === null ? null : String(opacity),
        }),
      }).filter(([name, value]) => value !== before[name]),
    );
    return applyEdits(html, [
      ...(text === undefined ? [] : [textEdit({ html, nodes }, element, text)]),
      ...(Object.keys(changes).length
        ? openingTagEdits(html, element, id, [
            ["style", writeClipStyle(element.attrs.style, changes)],
          ])
        : []),
    ]);
  };
  const scripts: { src: string | null; code: string }[] = [];
  const found = { locked, layers, parts, elements, scripts, write };
  if (clip && (clip.end === null || !isGraphic(clip.element))) return found;

  // HyperFrames can use declarations outside a scene's first template when it compiles it.
  for (const { tag, attrs, openEnd, index } of scope === "sub-composition"
    ? [...all, ...scopeElements(roots, "document")]
    : all)
    if (
      tag === "script" &&
      /^$|javascript$|^module$/i.test(attrs.type?.trim() ?? "")
    )
      scripts.push({
        src: attrs.src ?? null,
        code: html.slice(openEnd, nodes[index]!.own[1]?.[0] ?? openEnd),
      });
  const counts = idCounts(all);
  const restriction = (
    element: SourceElement,
    id: string,
    bound: boolean,
    text: string,
  ) => {
    if (
      clip &&
      (clip.element.attrs.id !== clip.id || counts.get(clip.id) !== 1)
    )
      return "The graphic needs a unique authored ID. Edit it in Source.";
    if (bound) return "A variable controls this text. Edit it in Source.";
    const reason = textMarkupRestriction(nodes, element);
    if (reason) return reason;
    if (!plainLayerRange(nodes, element))
      return "This layer has authored markup. Edit it in Source.";
    const { prefix, suffix } = textRange({ html, nodes }, element);
    const decoded = element.nodes
      .map((node) => (defaultTreeAdapter.isTextNode(node) ? node.value : "\n"))
      .join("");
    // The HTML parser normalizes CRLF in text nodes. The writer keeps the raw outer bytes.
    const exact = decoded.slice(
      prefix.replaceAll("\r\n", "\n").length,
      decoded.length - suffix.replaceAll("\r\n", "\n").length,
    );
    if (exact !== text)
      return "This text has authored spacing the inspector cannot preserve. Edit it in Source.";
    try {
      elementEnd({ nodes, owned }, element, id);
    } catch (error) {
      if (!(error instanceof TimelineError)) throw error;
      return "This layer's markup is misnested. Edit it in Source.";
    }
    return null;
  };
  const seen = new Set<string>();
  for (const { id, element, depth, bound } of partsIn(
    clip?.element ?? root,
    counts,
    new Set(rows.map(({ element }) => element)),
  )) {
    const text = WHOLE.has(element.tag)
      ? null
      : (elementText(element)?.text ?? null);
    const reason = text ? restriction(element, id, bound, text) : null;
    // A box is not its own words when every one of them belongs to a part inside it.
    const own =
      text &&
      element.nodes.some(
        (node) => defaultTreeAdapter.isTextNode(node) && node.value.trim(),
      )
        ? text
        : null;
    elements.set(id, element);
    parts.push({
      id,
      name: partName(element, own),
      tag: element.tag,
      depth,
      text: own,
      reason: own && reason,
      style: readElementStyle(element.attrs.style),
      opacity: readClipStyle(element.attrs.style).opacity,
    });
    const authored = element.attrs.id;
    if (!text || !authored || seen.has(authored)) continue;
    seen.add(authored);
    layers.push({
      id: authored,
      text,
      reason:
        authored === id
          ? reason
          : "This layer ID appears more than once. Edit it in Source.",
    });
  }
  return found;
}

/** Confirm that parsing placed exactly the text and bare line breaks inside these tags. */
function plainLayerRange(nodes: SourceRange[], element: SourceElement) {
  let at = element.openEnd;
  for (const node of element.nodes) {
    const location = node.sourceCodeLocation;
    if (
      (!defaultTreeAdapter.isTextNode(node) &&
        !(
          defaultTreeAdapter.isElementNode(node) &&
          node.tagName === "br" &&
          !node.attrs.length
        )) ||
      location?.startOffset !== at
    )
      return false;
    at = location.endOffset;
  }
  return at === nodes[element.index]!.own[1]?.[0];
}

function readTextLayout(
  html: string,
  all: SourceElement[],
  elements: SourceElement[],
) {
  // CSS selectors, inheritance and external sheets are not a CSS cascade we
  // can resolve in this parser. Keep multiline source visible and refuse uncertain rewrites.
  const sharedWhiteSpace = all.some(
    (element) =>
      ["pre", "textarea"].includes(element.tag) ||
      (element.tag === "style" &&
        /white-space\s*:/i.test(html.slice(element.openEnd, element.end))) ||
      (element.tag === "link" &&
        /\bstylesheet\b/i.test(element.attrs.rel ?? "")),
  );
  const inlineWhiteSpace = all.filter((element) =>
    /white-space\s*:/i.test(element.attrs.style ?? ""),
  );
  const textLayout: ParsedComposition["textLayout"] = new Map();
  for (const element of elements) {
    const preserveLines =
      sharedWhiteSpace ||
      inlineWhiteSpace.length > 0 ||
      ["pre", "textarea"].includes(element.tag);
    const multiline =
      preserveLines && elementText(element, true)?.text.includes("\n");
    const inlinePreLine =
      !sharedWhiteSpace &&
      inlineWhiteSpace.length === 1 &&
      inlineWhiteSpace[0] === element &&
      /(?:^|;)\s*white-space\s*:\s*pre-line\s*(?:!important\s*)?(?:;|$)/i.test(
        element.attrs.style ?? "",
      );
    textLayout.set(element, {
      preserveLines,
      ...(preserveLines &&
        multiline &&
        !inlinePreLine && {
          reason:
            "This text may preserve source line breaks. Edit it in the source.",
        }),
    });
  }
  return textLayout;
}

type ProjectionOptions = {
  /** A bundled scene instance whose tracks are mixed independently of its parent. */
  rootId?: string;
  /** Font faces available from this composition and the project's entry document. */
  fonts?: ReadonlySet<string>;
  /** Measured sizes for camera roles saved before source dimensions were recorded. */
  mediaSizes?: ReadonlyMap<string, { width: number; height: number }>;
  /** Measured source lengths in seconds, by `src`. */
  mediaLengths?: ReadonlyMap<string, number>;
  /** Every `src` that was read and holds no audio stream. */
  silentMedia?: ReadonlySet<string>;
  /** Every `src` found on disk; a take outside it is offline. */
  mediaFiles?: ReadonlySet<string>;
  /** What each scene's file holds, by `src`. */
  scenes?: ReadonlyMap<string, SceneFacts>;
  /** What the project's own files linked from this page do with its elements. */
  linked?: LinkedUses;
  /** Ignore studio preview `?hf-rev=` stamps when projecting compiled preview HTML. */
  stripAssetRevision?: boolean;
};

const legacyRamp = z.object({
  lanes: z.array(
    z.object({
      target: z.string(),
      audioWindow: z
        .object({ mediaStart: z.number().nonnegative(), offset: z.number() })
        .optional(),
    }),
  ),
});

/** Projects composition HTML and its sidecar settings onto the frames the runtime shows. */
export function parseComposition(
  html: string,
  settings: TimelineSettings,
  { scope, ...options }: ProjectionOptions & { scope?: CompositionScope } = {},
): ParsedComposition {
  return projectTimeline(compositionMarkup(html, scope), settings, options);
}

const projections = new WeakMap<
  CompositionMarkup,
  { inputs: string; parsed: ParsedComposition; ownersMatchSource: boolean }
>();

/**
 * The timeline a source tree projects to. Projection is pure, so a tree keeps its latest
 * projection and every reader with the same inputs shares it. Callers only read it.
 */
export function projectTimeline(
  markup: CompositionMarkup,
  settings: TimelineSettings,
  options: ProjectionOptions = {},
): ParsedComposition {
  const sorted = (values: Iterable<string> | undefined) =>
    values && [...values].sort();
  const inputs = JSON.stringify([
    settings,
    options.rootId,
    sorted(options.fonts),
    options.mediaLengths &&
      [...options.mediaLengths].sort(([a], [b]) => (a < b ? -1 : 1)),
    settings.sources &&
      Object.entries(settings.sources).flatMap(([src, source]) =>
        source.role === "camera" && !source.size
          ? [options.mediaSizes?.get(src)]
          : [],
      ),
    sorted(options.silentMedia),
    sorted(options.mediaFiles),
    options.scenes && [...options.scenes].sort(([a], [b]) => (a < b ? -1 : 1)),
    options.linked?.version,
    Boolean(options.stripAssetRevision),
  ]);
  const kept = projections.get(markup);
  if (kept?.inputs === inputs) return kept.parsed;
  const projection = projectMarkup(markup, settings, options);
  projections.set(markup, { inputs, ...projection });
  return projection.parsed;
}

function projectMarkup(
  markup: CompositionMarkup,
  settings: TimelineSettings,
  {
    mediaLengths,
    mediaSizes,
    rootId,
    fonts = new Set(declaredFontsOf(markup)),
    silentMedia = new Set(),
    mediaFiles,
    scenes,
    linked,
    stripAssetRevision = false,
  }: ProjectionOptions,
) {
  const lengths = new Map(mediaLengths);
  const { html, scope, roots, nodes, owned, all } = markup;
  const {
    root,
    fps,
    byId,
    rows,
    offScreen,
    anonymous,
    clipIds,
    timing,
    lengthOf,
    ownersMatchSource,
  } = projectComposition(markup, {
    mediaLengths: lengths,
    rootId,
    stripAssetRevision,
  });
  const textElements: SourceElement[] = [];
  for (let i = 0; i < rows.length; i++) {
    const element = rows[i]!.element;
    if (
      clipKind(element) === "element" &&
      element.attrs[ADJUSTMENT_ATTRIBUTE] === undefined
    )
      textElements.push(element);
  }
  const textLayout = textElements.length
    ? readTextLayout(html, all, textElements)
    : new Map<SourceElement, { preserveLines: boolean; reason?: string }>();
  const groupDeclarations = compositionAudioGroups(root);
  const managedGroups = new Set(
    managedAudioGroups(root).map((bus) => bus.attrs.id),
  );
  const authoredMembers = new Set<SourceElement>();
  const sourceGradeGroups = new Map(
    root.children.flatMap((element) => {
      const src = element.attrs[SOURCE_GRADE_ATTRIBUTE];
      return element.tag === "hf-color-group" && element.attrs.id && src
        ? [[src, element] as const]
        : [];
    }),
  );
  const groupGrades = new Map(
    [...sourceGradeGroups.values()].map((element) => [
      element.attrs.id!,
      readableGrade(element.attrs[GRADE_ATTRIBUTE]),
    ]),
  );
  const MICROS_NUM = 1_000_000;
  const MICROS_BIG = 1_000_000n;
  const fpsNumBig = BigInt(fps.num);
  const fpsDenBig = BigInt(fps.den);
  const frameUs = (fps.den * MICROS_NUM) / fps.num;
  const periodFloors = new Map<number, number>();
  const constantPeriodFloor = (rate: number): number => {
    const cached = periodFloors.get(rate);
    if (cached !== undefined) return cached;
    const r = rate === 1 ? { n: 1n, d: 1n } : decimalFraction(rate);
    const period = (r.n * fpsDenBig * MICROS_BIG) / (r.d * fpsNumBig);
    if (period < 3n)
      throw new RangeError(
        "A source map requires at least three microseconds per frame.",
      );
    const value = Number(period);
    periodFloors.set(rate, value);
    return value;
  };
  const framesElapsedUs = (k: number): number => {
    const num = k * fps.den * MICROS_NUM;
    const rem = num % fps.num;
    const quot = (num - rem) / fps.num;
    if (rem === 0) return quot;
    let a = fps.num;
    let b = (Math.abs(k) * fps.den) % a;
    while (b !== 0) {
      const t = a % b;
      a = b;
      b = t;
    }
    return quot + rem / a / (fps.num / a);
  };
  const fastConstantSource = (
    mediaStart: number,
    rate: number,
    startFrame: number,
  ): number | null => {
    if (Math.abs(startFrame) * fps.den > 4_000_000_000) return null;
    const periodFloor = constantPeriodFloor(rate);
    const storedUs = Math.round(mediaStart * MICROS_NUM) + 0;
    if (!Number.isSafeInteger(storedUs)) return null;
    const startUs = framesElapsedUs(startFrame);
    const period = rate * frameUs;
    const guess = Math.round((rate * startUs - storedUs) / period) + 0;
    if (
      !Number.isSafeInteger(guess) ||
      Math.abs(startFrame - guess) * fps.den > 4_000_000_000
    )
      return null;
    const count = periodFloor - 1;
    const lo = -Math.floor(count / 2);
    const hi = lo + count - 1;
    let bestClamped = 0;
    let bestStep = 0;
    let miss = Infinity;
    for (let delta = 0; delta < 3; delta++) {
      const candidate =
        delta === 0 ? guess : delta === 1 ? guess - 1 : guess + 1;
      const elapsed = framesElapsedUs(startFrame - candidate);
      const step = Math.round(rate * elapsed) + 0;
      const value = storedUs - step;
      if (value >= lo && value <= hi) return storedUs / MICROS_NUM;
      const clamped = value < lo ? lo : hi;
      const distance = Math.abs(value - clamped);
      if (distance < miss) {
        bestClamped = clamped;
        bestStep = step;
        miss = distance;
      }
    }
    return (bestClamped + bestStep) / MICROS_NUM;
  };
  const precomputed = new Map<
    string,
    {
      titleReason?: string;
      transformRestriction?: string;
      fxRestriction?: string;
      gradeRestriction?: string;
    }
  >();
  const clips = rows.map(({ id, element, read, start, end, edges }): Clip => {
    const pictureFades = readPictureFades(element.attrs, fps);
    const kind = clipKind(element);
    const title =
      kind === "element" ? readElementTitle(element, fps, fonts) : null;
    const attribute = (name: string) => element.attrs[name] ?? null;
    const reference =
      read.startExpression?.kind === "reference"
        ? byId.get(read.startExpression.refId)
        : undefined;
    const referenced = reference && clipIds.get(reference);
    const referencedEnd = reference && timing(reference).finish;
    const volume = parseNumeric(element.attrs["data-volume"]);
    const style = readClipStyle(element.attrs.style);
    // Stored at element-local frames; the element starts before the clip under a transition.
    const keyframes = isAudioKind(kind)
      ? null
      : shiftKeyframes(
          readKeyframes(element.attrs[KEYFRAMES_ATTRIBUTE], fps),
          edges.in ? framesBefore(edges.in) : 0,
        );
    const keyed = keyframes ?? {};
    const group = element.attrs["data-audio-group"];
    const authoredGroup = group && !managedGroups.has(group);
    const playbackRate = readPlaybackRate(attribute);
    const silence = element.attrs[VERSION_SILENT_ATTRIBUTE];
    const audioClip = isAudioKind(kind);
    const hasAudio = audioClip ? silence === undefined : hasVideoAudio(element);
    // A silent take also writes muted. Keep the clip's mute only if it was already there.
    const audioMuted = audioClip
      ? element.attrs.muted !== undefined &&
        (silence === undefined || silence === "muted")
      : hasAudio && element.attrs[AUDIO_MUTED] !== undefined;
    const sourceGrade =
      (kind === "video" || kind === "image") &&
      element.attrs[GRADE_ATTRIBUTE] === undefined
        ? groupGrades.get(element.attrs[COLOR_GROUP_ATTRIBUTE] ?? "")
        : null;
    if (authoredGroup && (hasAudio || audioClip)) authoredMembers.add(element);
    const colorVariable = readColourVariable(element.attrs.style);
    const fontVariable = readFontVariable(element.attrs.style);
    const adjustment =
      kind === "element" && element.attrs[ADJUSTMENT_ATTRIBUTE] !== undefined;
    const imageVariable =
      kind === "image" ? element.attrs["data-var-src"] : undefined;
    const src =
      kind === "composition"
        ? (element.attrs["data-composition-src"] ?? null)
        : kind === "element"
          ? null
          : sourceOf(element, stripAssetRevision);
    const list = readVersions(
      kind,
      src,
      element.attrs[VERSIONS_ATTRIBUTE],
      element.attrs[VERSION_INDEX_ATTRIBUTE],
    );
    if (list.versions && mediaVersions(kind))
      list.versions = list.versions.map((version) =>
        versionMedia(version, lengths, silentMedia, mediaFiles),
      );
    const authoredSource = {
      playbackRate,
      mediaStart:
        kind === "video" || isAudioKind(kind) || kind === "composition"
          ? readMediaOffsetSeconds(attribute)
          : null,
      automation: element.attrs["data-automation"] ?? null,
    };
    let source: Pick<Clip, "mediaStart" | "automation"> = {
      ...authoredSource,
      automation: null,
    };
    if (
      authoredSource.mediaStart !== null &&
      authoredSource.automation === null &&
      edges.in === null &&
      read.begin.n * fpsNumBig === BigInt(start) * fpsDenBig * read.begin.d
    ) {
      const fast = fastConstantSource(
        authoredSource.mediaStart,
        playbackRate,
        start,
      );
      if (fast !== null) {
        source = { mediaStart: fast, automation: null };
      } else {
        const decoded = readClipSource(authoredSource);
        const map = decode(decoded.stored, decoded.curve, read.begin, fps);
        source = writeClipSource(
          decoded,
          encode(map, decoded.curve, frames(start, fps), fps),
        );
      }
    } else {
      try {
        const decoded = readClipSource(authoredSource);
        if (authoredSource.mediaStart !== null) {
          let map = decode(decoded.stored, decoded.curve, read.begin, fps);
          // Recover the original intercept of consistent windows from the legacy `audioWindow` ramp format.
          if (
            typeof decoded.curve === "object" &&
            authoredSource.automation?.includes('"audioWindow"')
          ) {
            const legacy = legacyRamp.safeParse(
              JSON.parse(authoredSource.automation),
            );
            const window = legacy.data?.lanes.find(
              ({ target }) => target === RATE_TARGET,
            )?.audioWindow;
            if (window) {
              const zeroSeconds =
                window.mediaStart - sourceTimeAt(decoded.curve, window.offset);
              const atStart =
                zeroSeconds +
                sourceTimeAt(decoded.curve, (decoded.stored.offset ?? 0) / 1e6);
              if (
                Math.abs(atStart * 1e6 - decoded.stored.mediaStart) <=
                1 + 1e-7
              )
                map = { ...map, zero: Number(attrMicros(zeroSeconds)) };
            }
          }
          source = writeClipSource(
            decoded,
            encode(map, decoded.curve, frames(start, fps), fps),
          );
        } else {
          source.automation =
            decoded.parsed &&
            writeClipSource(decoded, decoded.stored).automation;
        }
        if (source.automation)
          source.automation = offsetAutomation(
            source.automation,
            -frameTime(edges.in ? framesBefore(edges.in) : 0, fps),
          );
      } catch (error) {
        if (!(error instanceof AudioAutomationError)) throw error;
        throw new TimelineError(
          "unsupported",
          `Clip ${id} has invalid audio automation. ${error.message}`,
        );
      }
    }
    const rawFx = element.attrs["data-fx-chain"];
    let parsedFx: Clip["fx"] = [];
    let fxError: string | undefined;
    if (rawFx !== undefined) {
      try {
        const readChain = readFxChain(rawFx);
        if (hasAudio || audioClip) parsedFx = readChain;
      } catch (error) {
        fxError = `Its data-fx-chain cannot be read (${error instanceof Error ? error.message : String(error)}). Repair it in the source first.`;
      }
    }
    const rawGrade = element.attrs[GRADE_ATTRIBUTE];
    let parsedGrade: Clip["grade"] = null;
    let gradeExtras: Clip["gradeExtras"];
    let gradeError: string | undefined;
    if (canHaveGrade(kind, adjustment)) {
      if (rawGrade !== undefined) {
        const graded = readGrade(rawGrade, adjustment ? "layer" : "clip");
        if ("grade" in graded) {
          parsedGrade = graded.grade;
          gradeExtras = graded.extras;
        } else {
          parsedGrade = sourceGrade ?? null;
          gradeError = graded.restriction;
        }
      } else {
        parsedGrade = sourceGrade ?? null;
      }
      if (!gradeError) {
        const colorGroup = element.attrs[COLOR_GROUP_ATTRIBUTE];
        if (colorGroup && !groupGrades.has(colorGroup))
          gradeError =
            "It takes its grade from a colour group. Edit the group in the source.";
      }
    }
    const titleReason = title && "reason" in title ? title.reason : undefined;
    const transformRestriction = isAudioKind(kind)
      ? undefined
      : style.restriction;
    const splitRestriction =
      kind === "element" && holdsSound(element, silentMedia)
        ? "It holds sound, which a second piece would play again. Put the sound on its own track in the source first."
        : undefined;
    if (
      titleReason ||
      transformRestriction ||
      fxError ||
      gradeError ||
      splitRestriction
    )
      precomputed.set(id, {
        ...(splitRestriction && { splitRestriction }),
        ...(titleReason && { titleReason }),
        ...(transformRestriction && { transformRestriction }),
        ...(fxError && { fxRestriction: fxError }),
        ...(gradeError && { gradeRestriction: gradeError }),
      });
    const [durationText, rateText, framesText, spanRateText, phaseText] = (
      element.attrs["data-cutroom-speed-span"] ?? ""
    ).split(":");
    const spanFrames = Number(framesText);
    const spanRate = Number(spanRateText);
    const phase = Number(phaseText);
    const speedSpan =
      Number(durationText) === end - start &&
      Number(rateText) === playbackRate &&
      Number.isSafeInteger(spanFrames) &&
      spanFrames > 0 &&
      Number.isFinite(spanRate) &&
      spanRate > 0 &&
      Number.isFinite(phase)
        ? { frames: spanFrames, rate: spanRate, phase }
        : undefined;
    const scene =
      kind === "video"
        ? SCENES.find((name) => name === element.attrs[SCENE_ATTRIBUTE])
        : undefined;
    const steps =
      kind === "video" &&
      element.attrs[SCENE_ATTRIBUTE] === undefined &&
      readSteps(element.attrs[STEPS]);
    const clip: Clip = {
      id,
      track: read.trackIndex,
      kind,
      start,
      duration: end - start,
      ...source,
      playbackRate,
      ...(speedSpan && { speedSpan }),
      src,
      ...(kind === "composition" &&
        src &&
        element.attrs["data-track-kind"] === "captions" && { captions: true }),
      ...(kind === "composition" &&
        element.attrs[INSTANCE_VALUES_ATTRIBUTE] && {
          sceneValues: element.attrs[INSTANCE_VALUES_ATTRIBUTE],
        }),
      sourceDuration: lengthOf(element),
      ...(kind === "composition" &&
        src !== null &&
        scenes?.get(src)?.length && { sceneLength: scenes.get(src)!.length }),
      ...((kind === "video" || isAudioKind(kind)) &&
        element.attrs.loop !== undefined && { loop: true }),
      hasAudio,
      ...(audioMuted && { audioMuted: true }),
      link: element.attrs["data-link"] || null,
      label:
        element.attrs["data-timeline-label"] ??
        element.attrs["data-label"] ??
        null,
      ...(kind === "element" &&
        !adjustment && { textPreview: firstTextLine(element.text) }),
      ...(kind === "element" &&
        holdsFootage(element, scenes) && {
          holdsFootage: true as const,
        }),
      ...(authoredGroup &&
        (hasAudio || audioClip) && {
          authoredAudioGroupId: group,
          trackGainWarning: trackGainWarning(group),
        }),
      volume: volume !== null && volume >= 0 ? volume : null,
      // A keyframed property has no static value: its animation draws over any.
      opacity: keyed.opacity ? null : style.opacity,
      x:
        isAudioKind(kind) || keyed.position
          ? null
          : readPosition(element.attrs, "x"),
      y:
        isAudioKind(kind) || keyed.position
          ? null
          : readPosition(element.attrs, "y"),
      scaleX: isAudioKind(kind) || keyed.scale ? null : style.scaleX,
      scaleY: isAudioKind(kind) || keyed.scale ? null : style.scaleY,
      rotation: isAudioKind(kind) || keyed.rotation ? null : style.rotation,
      crop: isAudioKind(kind) || keyed.crop ? null : style.crop,
      keyframes,
      text:
        kind === "element" && !adjustment
          ? (elementText(element, textLayout.get(element)?.preserveLines)
              ?.text ?? null)
          : null,
      ...((element.attrs["data-var-text"] ||
        colorVariable ||
        fontVariable ||
        imageVariable) && {
        variableBindings: {
          ...(element.attrs["data-var-text"] && {
            text: element.attrs["data-var-text"],
          }),
          ...(colorVariable && { color: colorVariable }),
          ...(fontVariable && { font: fontVariable }),
          ...(imageVariable && { image: imageVariable }),
        },
      }),
      title: title && "title" in title ? title.title : null,
      region: isAudioKind(kind)
        ? null
        : readRegion(element.attrs[REGION_ATTRIBUTE], fps),
      adjustment,
      style: isAudioKind(kind) ? {} : readElementStyle(element.attrs.style),
      // A transition's crossfade is its own, not the clip's fade.
      fadeIn: edges.in
        ? 0
        : toFrames(readFadeSeconds(element.attrs["data-fade-in"]), fps),
      fadeOut: edges.out
        ? 0
        : toFrames(readFadeSeconds(element.attrs["data-fade-out"]), fps),
      ...(pictureFades.in && { pictureFadeIn: pictureFades.in }),
      ...(pictureFades.out && { pictureFadeOut: pictureFades.out }),
      transitionIn: edges.in,
      transitionOut: edges.out,
      fx: parsedFx,
      carve:
        hasAudio || audioClip
          ? readCarve(element.attrs[HF_AUDIO_CARVE_ATTR])
          : null,
      grade: parsedGrade,
      ...(gradeExtras && { gradeExtras }),
      ...(sourceGrade && { gradeFrom: "source" as const }),
      background:
        kind === "video" && !adjustment
          ? readBackground(element.attrs[BACKGROUND_ATTRIBUTE])
          : null,
      ...(scene && { scene }),
      ...(steps && { sceneSteps: steps }),
      ...((scene || steps) &&
        element.attrs[PORTRAIT_LAYOUT] !== undefined && {
          portraitLayout: true,
        }),
      enabled:
        element.attrs["data-hidden"] === undefined ||
        element.attrs["data-cutroom-track-hidden"] !== undefined,
      ...list,
      ...(silence !== undefined && { versionSilent: true }),
      startRef:
        referenced && referencedEnd
          ? {
              clipId: referenced,
              offset: start - Number(firstFrame(referencedEnd, fps)),
            }
          : null,
    };
    // The crossfade envelope is the transitions', not the clip's own automation.
    return fitPictureFades(
      isCrossfadeAutomation(element.attrs["data-automation"], clip, fps)
        ? { ...clip, automation: null }
        : clip,
    );
  });

  const rootDuration = parseNumeric(root.attrs["data-duration"]);
  const rootDurationAuthored = rootDuration !== null && rootDuration > 0;
  const lookElement = topLevelElements(root).find(
    (element) => element.attrs[LOOK_ATTRIBUTE] !== undefined,
  );
  const look = lookElement && readableGrade(lookElement.attrs[GRADE_ATTRIBUTE]);
  const motionBlur = readMotionBlur(root.attrs);
  const main = readMain(
    root.attrs["data-fx-chain"],
    root.attrs[MAIN_GAIN_ATTRIBUTE],
  );
  const soloGroups = new Set(settings.soloAudioGroups);
  const authoredAudioGroups = readAuthoredAudioGroups(
    groupDeclarations,
    all,
    authoredMembers,
    scope,
  ).map((group) =>
    soloGroups.has(group.id) ? { ...group, solo: true } : group,
  );
  const timeline = normalizeTimeline({
    fps,
    duration: rootDurationAuthored
      ? toFrames(rootDuration, fps)
      : clips.reduce(
          (max, clip) => Math.max(max, clip.start + clip.duration),
          0,
        ),
    tracks: settings.tracks,
    clips: adoptLayouts(
      clips,
      settings.sources,
      compositionSize(root),
      mediaSizes,
    ),
    markers: settings.markers.map(({ time, duration, ...marker }) => ({
      ...marker,
      frame: toFrames(time, fps),
      duration: toFrames(duration, fps),
    })),
    range: {
      in: settings.range.in === null ? null : toFrames(settings.range.in, fps),
      out:
        settings.range.out === null ? null : toFrames(settings.range.out, fps),
    },
    ...(authoredAudioGroups.length && { authoredAudioGroups }),
    ...(main && { main }),
    ...(look && { look }),
    ...(motionBlur && { motionBlur }),
    ...(sourceGradeGroups.size && {
      sourceGrades: Object.fromEntries(
        [...sourceGradeGroups].flatMap(([src, element]) => {
          const grade = groupGrades.get(element.attrs.id!);
          return grade ? [[src, grade]] : [];
        }),
      ),
    }),
    ...(settings.sources && { sources: settings.sources }),
    ...(settings.takenByRipple && { takenByRipple: settings.takenByRipple }),
  });
  const authored = authoredCode(markup);
  const parsed: ParsedComposition = {
    parseError: markup.parseError,
    html,
    timeline,
    roots,
    scope,
    root,
    rootDurationAuthored,
    textLayout,
    elements: new Map(rows.map(({ id, element }) => [id, element])),
    lengthless: new Set(
      rows.flatMap(({ id, lengthless }) => (lengthless ? [id] : [])),
    ),
    offScreen,
    anonymous,
    ids: new Set(byId.keys()),
    nodes,
    owned,
    lookElement,
    sourceGradeGroups,
    scripts: all
      .filter((element) => element.tag === "script")
      .map((element) => html.slice(element.openEnd, element.end)),
    scriptsAndStyles: authored.map(({ element }) =>
      html.slice(element.openEnd, element.end),
    ),
    page: pageUses(authored, all, root, linked),
    fonts,
    mediaLengths: lengths,
  };
  parsedMarkups.set(parsed, markup);
  const referencedIds = extractReferencedIds(parsed.scriptsAndStyles);
  const footage = scenes?.size
    ? markup.scenes().filter((src) => scenes.get(src)?.footage)
    : [];
  parsed.timeline = updateVersionFits({
    ...timeline,
    ...(fonts.size > 0 && { fonts: [...fonts] }),
    ...(footage.length > 0 && { footageScenes: footage }),
    clips: timeline.clips.map((clip) => {
      const element = parsed.elements.get(clip.id)!;
      const restrictions = sourceRestrictions(
        parsed,
        clip,
        element,
        precomputed.get(clip.id),
        referencedIds,
      );
      return restrictions
        ? { ...clip, sourceRestrictions: restrictions }
        : clip;
    }),
  });
  return { parsed, ownersMatchSource };
}

export function authoredAudioGroupContent({
  sourceRestriction,
  ...group
}: NonNullable<Timeline["authoredAudioGroups"]>[number]) {
  return group;
}

/** Source restrictions describe the current document; they are not authored timeline content. */
export function timelineContent({
  footageScenes: _footageScenes,
  cutWords: _cutWords,
  ...timeline
}: Timeline) {
  return {
    ...timeline,
    ...(timeline.authoredAudioGroups && {
      authoredAudioGroups: timeline.authoredAudioGroups.map(
        authoredAudioGroupContent,
      ),
    }),
    clips: timeline.clips.map(
      ({
        sourceRestrictions,
        variableBindings,
        holdsFootage: _holdsFootage,
        sceneLength: _sceneLength,
        versions,
        ...clip
      }) => ({
        ...clip,
        ...(versions && {
          versions: versions.map(({ name, src, sourceIn, sourceFps }) => ({
            name,
            src,
            sourceIn,
            sourceFps,
          })),
        }),
      }),
    ),
  };
}

/** Check the physical pieces after serialization, separately from the clip's other edits. */
export function timelineReadbackMatches(written: Timeline, intended: Timeline) {
  const { clips: actual, ...writtenSettings } = timelineContent(written);
  const { clips: expected, ...intendedSettings } = timelineContent(intended);
  if (
    actual.length !== expected.length ||
    !Bun.deepEquals(writtenSettings, intendedSettings)
  )
    return false;

  const comparable = ({
    mediaStart,
    automation,
    ...clip
  }: (typeof actual)[number]) => {
    if (mediaStart === null) return { ...clip, automation, piece: null };
    const fields = { ...clip, mediaStart, automation };
    const { parsed, lane } = readClipSource(fields);
    return {
      ...clip,
      automation: parsed?.lanes.filter((candidate) => candidate !== lane) ?? [],
      piece: resolveClip(fields, written.fps, true),
    };
  };
  return actual.every((clip, index) => {
    const target = expected[index]!;
    return (
      Bun.deepEquals(clip, target) ||
      Bun.deepEquals(comparable(clip), comparable(target))
    );
  });
}

export function settingsOf(timeline: Timeline): TimelineSettings {
  const seconds = (frame: number | null) =>
    frame === null ? null : toSeconds(frame, timeline.fps);
  return {
    tracks: timeline.tracks,
    markers: timeline.markers.map(({ frame, duration, ...marker }) => ({
      ...marker,
      time: toSeconds(frame, timeline.fps),
      duration: toSeconds(duration, timeline.fps),
    })),
    range: { in: seconds(timeline.range.in), out: seconds(timeline.range.out) },
    soloAudioGroups: (timeline.authoredAudioGroups ?? []).flatMap(
      ({ id, solo }) => (solo ? [id] : []),
    ),
    ...(timeline.sources && { sources: timeline.sources }),
    ...(timeline.takenByRipple && { takenByRipple: timeline.takenByRipple }),
  };
}

interface Edit {
  start: number;
  end: number;
  text: string;
}
export type AttributeChange = readonly [name: string, value: string | null];

function escapeAttribute(value: string, quote = '"'): string {
  const escaped = value.replaceAll("&", "&amp;");
  return quote === "'"
    ? escaped.replaceAll("'", "&#39;")
    : escaped.replaceAll('"', "&quot;");
}

function leadingSpace(html: string, at: number): number {
  while (at > 0 && /[\t\n\f\r ]/.test(html[at - 1]!)) at--;
  return at;
}

/**
 * Attribute edits for one element's opening tag, scanning only that tag's bytes. The attribute
 * scanner must find a closed tag matching the parser's offsets, or the tag is not edited.
 */
function openingTagEdits(
  html: string,
  element: SourceElement,
  name: string,
  changes: readonly AttributeChange[],
): Edit[] {
  if (!changes.length) return [];
  const tagHtml = html.slice(element.start, element.openEnd);
  const [span] = scanHtmlOpeningTags(tagHtml);
  if (!span || span.start !== 0 || !span.closed || span.end !== tagHtml.length)
    throw new TimelineError(
      "unsupported",
      `Clip ${name}'s opening tag cannot be edited safely. Edit it in the source instead.`,
    );
  const edits = attributeEdits(span, tagHtml, changes);
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    edit.start += element.start;
    edit.end += element.start;
  }
  return edits;
}

/**
 * Index of the first owned range whose `reach` passes `offset`. No range before it can end after
 * `offset`, and `reach` only grows, so the search is sound even though ends are not sorted.
 */
function firstReachingPast(owned: OwnedBytes[], offset: number): number {
  let low = 0;
  let high = owned.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (owned[middle]!.reach <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The end of an element that owns its source bytes: every start tag, end tag, and text there
 * belongs to its subtree, and its whole subtree is there. Otherwise removing or copying those bytes
 * would take markup the browser places elsewhere, like a `<div>` written inside a `<table>`, text
 * merged into the text before it, or the `</b>` that closes a bold begun outside it.
 */
function elementEnd(
  parsed: Pick<ParsedComposition, "nodes" | "owned">,
  element: SourceElement,
  name: string,
): number {
  const last = element.index + element.inner;
  const { nodes, owned } = parsed;
  let foreign = false;
  for (let i = element.index; i <= last; i++) {
    const node = nodes[i]!;
    if (node.start < element.start || node.end > element.end) {
      foreign = true;
      break;
    }
  }
  // Only ranges from the first that reaches past the element's start, up to its end, can overlap it.
  for (
    let at = firstReachingPast(owned, element.start);
    !foreign && at < owned.length && owned[at]!.start < element.end;
    at++
  ) {
    const range = owned[at]!;
    foreign =
      range.end > element.start &&
      (range.node < element.index || range.node > last);
  }
  if (foreign)
    throw new TimelineError(
      "unsupported",
      `Clip ${name} contains markup the browser places outside it, so it cannot be cut or removed here. Edit it in the source instead.`,
    );
  return element.end;
}

/** Rewrites only the named attributes, keeping their quoting and every other byte. */
function attributeEdits(
  span: HtmlOpeningTagSpan,
  html: string,
  changes: readonly AttributeChange[],
): Edit[] {
  const edits: Edit[] = [];
  let added = "";
  let removed: Set<string> | undefined;
  for (const [name, value] of changes) {
    const attribute = removed?.has(name)
      ? undefined
      : span.attributes.find((item) => item.name === name);
    if (!attribute) {
      if (value !== null) added += ` ${name}="${escapeAttribute(value)}"`;
    } else if (value === null) {
      (removed ??= new Set()).add(name);
      edits.push({
        start: leadingSpace(html, attribute.start),
        end: attribute.end,
        text: "",
      });
    } else if (
      attribute.kind === "value" &&
      (attribute.quote || /^[^\s"'=<>`&]+$/.test(value))
    ) {
      edits.push({
        start: attribute.valueStart,
        end: attribute.valueEnd,
        text: escapeAttribute(value, attribute.quote),
      });
    } else {
      edits.push({
        start: attribute.start,
        end: attribute.end,
        text: `${name}="${escapeAttribute(value)}"`,
      });
    }
  }
  if (added) {
    const at = span.attributes.at(-1)?.end ?? span.start + 1 + span.name.length;
    edits.push({ start: at, end: at, text: added });
  }
  return edits;
}

export function applyEdits(source: string, edits: Edit[]): string {
  let output = "";
  let cursor = 0;
  for (const edit of edits.toSorted(
    (a, b) => a.start - b.start || a.end - b.end,
  )) {
    if (edit.start < cursor) throw new Error("Timeline edits overlap.");
    output += source.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return output + source.slice(cursor);
}

const isManagedAudioGroup = (element: SourceElement) =>
  element.attrs["data-cutroom-track"] !== undefined;
const ROUTED_AUDIO_GROUP = "data-cutroom-audio-group";
export const SCENE_ATTRIBUTE = "data-cutroom-scene";
/** On a piece cut from a clip the page animates: the id of that clip. */
export const CUT_FROM_ATTRIBUTE = "data-cutroom-cut-from";
export const STEPS = "data-cutroom-scene-steps";
export const PORTRAIT_LAYOUT = "data-cutroom-portrait";

function readSteps(text?: string): Clip["sceneSteps"] {
  if (!text) return;
  try {
    const parsed = SceneStepsSchema.safeParse(JSON.parse(text));
    if (parsed.success && JSON.stringify(parsed.data) === text)
      return parsed.data;
  } catch {
    return;
  }
}

const stepsText = (clip: Clip) =>
  clip.sceneSteps ? JSON.stringify(clip.sceneSteps) : null;

const MAX_KEYFRAMES = 1_000;
const NO_CROP = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * A held clip's layout as Hold keyframes on position, scale and crop, one key per run inside the
 * clip, which builds without layout steps draw as ordinary motion. A hidden angle is cropped away
 * from the top, so its own sound keeps playing.
 */
function layoutKeyframes(
  runs: ReturnType<typeof sceneRuns>,
  clip: Clip,
  frame: { width: number; height: number },
) {
  const shown = runs(clip).filter(
    (run) => run.frame >= 0 && run.frame < clip.duration,
  );
  if (shown.length > MAX_KEYFRAMES)
    throw new TimelineError(
      "unsupported",
      `${clipName(clip)} would change layout ${shown.length} times; a clip holds at most ${MAX_KEYFRAMES.toLocaleString("en-US")} changes.`,
    );
  const keys = <V>(value: (p: (typeof shown)[number]["placement"]) => V) =>
    shown.map(({ frame, placement }) => ({
      frame,
      value: value(placement),
      ease: "hold" as const,
    }));
  return KeyframesSchema.parse({
    position: keys((p) => ({ x: p.x ?? 0, y: p.y ?? 0 })),
    scale: keys((p) => ({ x: p.scaleX ?? 1, y: p.scaleY ?? 1 })),
    crop: keys((p) =>
      p.enabled ? (p.crop ?? NO_CROP) : { ...NO_CROP, top: frame.height },
    ),
  });
}

/**
 * The timeline as saved files hold it: each held clip also carries its layout as Hold keyframes on
 * position, scale and crop, compiled from its steps, beside any keyframes of its own.
 */
export function storedTimeline<T extends Pick<Timeline, "clips" | "sources">>(
  timeline: T,
  size: { width: number; height: number },
): T {
  if (!timeline.clips.some((c) => c.sceneSteps)) return timeline;
  const runs = sceneRuns(timeline, size);
  return {
    ...timeline,
    clips: timeline.clips.map((clip) =>
      clip.sceneSteps
        ? {
            ...clip,
            keyframes: {
              ...clip.keyframes,
              ...layoutKeyframes(runs, clip, size),
            },
          }
        : clip,
    ),
  };
}

/**
 * Trusts a saved layout label only while the clip's position, scale and crop keyframes are exactly
 * what it compiles to, then keeps just the clip's own keyframes. Otherwise something else edited
 * that motion, and the clip reads as the ordinary keyframed clip it shows.
 */
function adoptLayouts(
  clips: Clip[],
  sources: Timeline["sources"],
  size: { width: number; height: number },
  measured: ProjectionOptions["mediaSizes"],
): Clip[] {
  if (!clips.some((c) => c.sceneSteps || (c.scene && (c.scaleX ?? 1) > 1)))
    return clips;
  const closeUp = cameraCloseUps(sources, size, measured);
  let runs: ReturnType<typeof sceneRuns> | undefined;
  return clips.map((clip) => {
    if (!clip.sceneSteps) {
      if (!clip.scene || (clip.scaleX ?? 1) <= 1) return clip;
      const close = closeUp(clip.src, clip.portraitLayout);
      return close && samePlacement(clip, close)
        ? { ...clip, cameraCloseUp: true }
        : clip;
    }
    const { position, scale, crop, ...own } = clip.keyframes ?? {};
    const saved = JSON.stringify({ position, scale, crop });
    const matches = (candidate: Clip) => {
      try {
        runs ??= sceneRuns({ clips, sources }, size);
        return saved === JSON.stringify(layoutKeyframes(runs, candidate, size));
      } catch {
        return false;
      }
    };
    const keyframes = Object.keys(own).length ? own : null;
    if (matches(clip)) return { ...clip, keyframes };
    if (closeUp(clip.src, clip.portraitLayout)) {
      const close = { ...clip, cameraCloseUp: true as const, keyframes };
      if (matches(close)) return close;
    }
    const { sceneSteps: _, portraitLayout: _layout, ...plain } = clip;
    return plain;
  });
}
const MAIN_GAIN_ATTRIBUTE = "data-cutroom-main-gain";

const noMotionBlur = readMotionBlurSettings(() => null);
const subtleMotionBlur = { ...noMotionBlur, enabled: true, events: true };
const motionBlurPresets = {
  subtle: subtleMotionBlur,
  strong: { ...subtleMotionBlur, shutterDeg: 720, samples: 64 },
};

function readMotionBlur(attrs: SourceElement["attrs"]): Timeline["motionBlur"] {
  const settings = readMotionBlurSettings((name) => attrs[name] ?? null);
  if (!settings.enabled) return undefined;
  return (
    MOTION_BLUR_PRESETS.find((preset) =>
      Bun.deepEquals(settings, motionBlurPresets[preset]),
    ) ?? "custom"
  );
}

const COLOR_GROUP_ATTRIBUTE = "data-color-group";
/** Marks Cutroom's `<hf-color-group>` for one source file and names the file. */
const SOURCE_GRADE_ATTRIBUTE = "data-cutroom-grade-source";

function audioGroupElements(elements: SourceElement[]) {
  const mountedTemplates = new Set<string>();
  for (const { attrs, children } of elements) {
    if (attrs["data-composition-src"] !== undefined || children.length)
      continue;
    const id = (
      attrs["data-hf-original-composition-id"] ?? attrs["data-composition-id"]
    )?.trim();
    if (id) mountedTemplates.add(`${id}-template`);
  }
  if (!mountedTemplates.size) return elements;
  return [
    ...elements,
    ...elements.flatMap(({ tag, attrs, content }) =>
      tag === "template" && attrs.id && mountedTemplates.has(attrs.id)
        ? [...descendants(content)]
        : [],
    ),
  ];
}

const audioGroupMember = (element: SourceElement) =>
  element.tag === "audio" || hasVideoAudio(element)
    ? element.attrs["data-audio-group"]
    : undefined;

function managedAudioGroups(root: SourceElement): SourceElement[] {
  return root.children.flatMap((element) => {
    if (element.tag === "hf-audio-group" && isManagedAudioGroup(element))
      return [element];
    if (
      isSubCompositionHost(element) ||
      element.attrs["data-start"] !== undefined ||
      element.tag === "template"
    )
      return [];
    return managedAudioGroups(element);
  });
}

/** Only buses in this composition belong to its timeline. */
function compositionAudioGroups(root: SourceElement): SourceElement[] {
  return root.children.flatMap((element) => {
    if (
      isSubCompositionHost(element) ||
      isTimedElement(element) ||
      element.tag === "template"
    )
      return [];
    if (element.tag === "hf-audio-group") return [element];
    return compositionAudioGroups(element);
  });
}

function readAuthoredAudioGroups(
  declarations: readonly SourceElement[],
  all: SourceElement[],
  authoredMembers: ReadonlySet<SourceElement>,
  scope: CompositionScope,
): NonNullable<Timeline["authoredAudioGroups"]> {
  const buses = new Map<string, SourceElement>();
  for (const element of declarations) {
    const id = element.attrs.id;
    if (id && !isManagedAudioGroup(element) && !buses.has(id))
      buses.set(id, element);
  }
  if (!buses.size) return [];
  const duplicates = new Set<string>();
  const externalMembers = new Set<string>();
  let hasExternalScene = false;
  for (const element of audioGroupElements(all)) {
    const { id } = element.attrs;
    const group = audioGroupMember(element);
    if (id && buses.has(id) && buses.get(id) !== element) duplicates.add(id);
    if (element.attrs["data-composition-src"]) hasExternalScene = true;
    // The runtime can resolve a member outside this timeline to a bus inside it.
    if (group && !authoredMembers.has(element)) externalMembers.add(group);
  }
  return [...buses].map(([id, element]) => {
    // Match HyperFrames readAudioGroupVolume, including its parseFloat semantics.
    const gain = Number.parseFloat(element.attrs["data-volume"] ?? "");
    const cutroomGroup =
      id.startsWith(CUTROOM_AUDIO_GROUP_PREFIX) &&
      element.attrs[ROUTED_AUDIO_GROUP] !== undefined;
    const sourceRestriction = duplicates.has(id)
      ? `Audio group ${id} does not have a unique element id. Edit it in the source.`
      : externalMembers.has(id)
        ? `Audio group ${id} has members outside this timeline. Edit it in the source.`
        : !cutroomGroup && (scope === "sub-composition" || hasExternalScene)
          ? `External scenes can share audio group ${id}. Edit its gain in the source.`
          : undefined;
    const fxProblem = fxRestriction(element.attrs["data-fx-chain"]);
    const restriction = sourceRestriction ?? fxProblem;
    return {
      id,
      volume: Number.isFinite(gain) ? gain : 1,
      ...(element.attrs["data-label"] && {
        label: element.attrs["data-label"],
      }),
      muted: element.attrs["data-hidden"] !== undefined,
      solo: false,
      fx: readableFx(element.attrs["data-fx-chain"]),
      automated: Boolean(element.attrs["data-automation"]),
      ...(restriction && { sourceRestriction: restriction }),
    };
  });
}

/** The attribute changes that turn `before` into `after` on `element`. */
function clipChanges(
  before: Clip,
  after: Clip,
  element: SourceElement,
  fps: Fps,
  normalizeTracks: boolean,
  mix: TrackMix,
  rewriteTiming = false,
  incomingHandle = 0,
  /** For a clip that names no length, whether it keeps none: see `implicitLengths`. */
  implicitLength?: boolean,
  /** Its start refers to a clip whose end moves, so it is written as a time. */
  restart = false,
): AttributeChange[] {
  const has = (name: string) => element.attrs[name] !== undefined;
  const changes: AttributeChange[] = [];
  const authoredStart = parseNumeric(element.attrs["data-start"]);
  const authoredAutomation = element.attrs["data-automation"];
  const changedAutomation = before.automation !== after.automation;
  const regrid =
    authoredStart !== null &&
    Number(attrMicros(authoredStart)) !==
      Number(attrMicros(toSeconds(after.start, fps))) &&
    (before.duration !== after.duration ||
      before.mediaStart !== after.mediaStart ||
      before.playbackRate !== after.playbackRate ||
      (changedAutomation && parseRateLane(after.automation) !== null));
  const writeStart =
    rewriteTiming ||
    restart ||
    (after.startRef === null &&
      (before.start !== after.start || before.startRef !== null || regrid));
  const writeAutomation =
    changedAutomation ||
    (writeStart &&
      parseRateLane(after.automation)?.offset !==
        parseRateLane(authoredAutomation)?.offset);
  const removesLegacyWindow =
    writeAutomation && authoredAutomation?.includes('"audioWindow"');
  if (writeStart) {
    const reference = after.startRef;
    const offset = reference ? reference.offset - incomingHandle : 0;
    const expression = reference
      ? reference.clipId +
        (offset
          ? ` ${offset < 0 ? "-" : "+"} ${toSeconds(Math.abs(offset), fps)}`
          : "")
      : String(toSeconds(after.start, fps));
    changes.push(["data-start", expression]);
  }
  if (after.authoredAudioGroupId !== before.authoredAudioGroupId)
    changes.push(["data-audio-group", after.authoredAudioGroupId ?? null]);
  const pinSourceWindow =
    mediaVersions(after.kind) &&
    !has("data-duration") &&
    !has("data-end") &&
    ((!before.versions && after.versions) ||
      before.src !== after.src ||
      before.mediaStart !== after.mediaStart);
  // A new source must keep the same slot even when the old length was inferred from its file.
  if (
    implicitLength === undefined
      ? before.duration !== after.duration || writeStart || pinSourceWindow
      : !implicitLength
  ) {
    changes.push(["data-duration", String(toSeconds(after.duration, fps))]);
    if (has("data-end")) changes.push(["data-end", null]);
  }
  if (
    before.track !== after.track ||
    (normalizeTracks &&
      !isAudioKind(after.kind) &&
      element.attrs["data-track-index"] !== String(after.track))
  ) {
    changes.push(["data-track-index", String(after.track)]);
    if (has("data-layer")) changes.push(["data-layer", null]);
  }
  const mediaStart =
    after.mediaStart === null ? null : canonicalSeconds(after.mediaStart) + 0;
  const authoredMediaStart = canonicalSeconds(
    readMediaOffsetSeconds((name) => element.attrs[name] ?? null),
  );
  if (
    mediaStart !== null &&
    (mediaStart !==
      (before.mediaStart === null
        ? null
        : canonicalSeconds(before.mediaStart)) ||
      ((writeStart || removesLegacyWindow) &&
        authoredMediaStart !== mediaStart))
  )
    changes.push([
      has("data-playback-start") ||
      (!has("data-media-start") && after.kind === "composition")
        ? "data-playback-start"
        : "data-media-start",
      String(mediaStart),
    ]);
  // Recorded against the clip's length: the element less the media it plays under its transitions.
  const speedSpan = (clip: Clip) =>
    clip.speedSpan
      ? [
          clip.duration -
            (clip.transitionIn ? framesBefore(clip.transitionIn) : 0) -
            (clip.transitionOut ? framesAfter(clip.transitionOut) : 0),
          clip.playbackRate,
          clip.speedSpan.frames,
          clip.speedSpan.rate,
          clip.speedSpan.phase,
        ].join(":")
      : null;
  if (speedSpan(before) !== speedSpan(after))
    changes.push(["data-cutroom-speed-span", speedSpan(after)]);
  if ((element.attrs[PORTRAIT_LAYOUT] !== undefined) !== !!after.portraitLayout)
    changes.push([PORTRAIT_LAYOUT, after.portraitLayout ? "" : null]);
  if (before.scene !== after.scene)
    changes.push([SCENE_ATTRIBUTE, after.scene ?? null]);
  // A label that no longer matches its keyframes was dropped on read; the write removes it.
  if ((element.attrs[STEPS] ?? null) !== stepsText(after))
    changes.push([STEPS, stepsText(after)]);
  if (before.playbackRate !== after.playbackRate)
    changes.push(["data-playback-rate", String(after.playbackRate)]);
  if (before.x !== after.x || before.y !== after.y)
    changes.push(...positionAttributes(element.attrs, after));
  const uncut = uncutShadow(element.attrs.style);
  if (
    uncut !== null ||
    before.opacity !== after.opacity ||
    before.scaleX !== after.scaleX ||
    before.scaleY !== after.scaleY ||
    before.rotation !== after.rotation ||
    before.crop !== after.crop ||
    before.style !== after.style
  ) {
    const [styleBefore, styleAfter] = [clipStyle(before), clipStyle(after)];
    const style = Object.fromEntries(
      Object.entries(styleAfter).filter(
        ([property, value]) =>
          styleBefore[property as keyof typeof styleBefore] !== value,
      ),
    );
    if (uncut !== null || Object.keys(style).length)
      changes.push([
        "style",
        writeClipStyle(uncut ?? element.attrs.style, style),
      ]);
  }
  if (rewriteTiming || before.keyframes !== after.keyframes) {
    const keyframes = keyframesAttribute(after.keyframes, fps);
    if (
      rewriteTiming
        ? has(KEYFRAMES_ATTRIBUTE)
        : keyframesAttribute(before.keyframes, fps) !== keyframes
    )
      changes.push([KEYFRAMES_ATTRIBUTE, keyframes]);
  }
  if (before.volume !== after.volume)
    changes.push([
      "data-volume",
      after.volume === null ? null : String(after.volume),
    ]);
  for (const [field, attribute] of [
    ["fadeIn", "data-fade-in"],
    ["fadeOut", "data-fade-out"],
  ] as const)
    if (before[field] !== after[field] || (rewriteTiming && has(attribute)))
      changes.push([
        attribute,
        after[field] ? String(toSeconds(after[field], fps)) : null,
      ]);
  if (writeAutomation) changes.push(["data-automation", after.automation]);
  if (before.grade !== after.grade || before.gradeFrom !== after.gradeFrom) {
    const ownGrade = (clip: Clip) => (clip.gradeFrom ? null : clip.grade);
    if (!Bun.deepEquals(ownGrade(before), ownGrade(after)))
      changes.push([
        GRADE_ATTRIBUTE,
        writeClipGrade(after, element.attrs[GRADE_ATTRIBUTE]),
      ]);
  }
  if (
    before.background !== after.background &&
    !Bun.deepEquals(before.background, after.background)
  )
    changes.push([BACKGROUND_ATTRIBUTE, writeBackground(after.background)]);
  if (before.fx !== after.fx && !Bun.deepEquals(before.fx, after.fx))
    changes.push([
      "data-fx-chain",
      writeFxChain(after.fx, element.attrs["data-fx-chain"]),
    ]);
  if (
    before.carve !== after.carve &&
    !Bun.deepEquals(before.carve, after.carve)
  )
    changes.push([
      HF_AUDIO_CARVE_ATTR,
      after.carve && JSON.stringify(after.carve),
    ]);
  if (before.label !== after.label) {
    if (after.label === null)
      changes.push(["data-timeline-label", null], ["data-label", null]);
    else
      changes.push([
        has("data-label") && !has("data-timeline-label")
          ? "data-label"
          : "data-timeline-label",
        after.label,
      ]);
  }
  if (before.link !== after.link) changes.push(["data-link", after.link]);
  if (
    (before.region !== after.region &&
      !sameRegion(before.region, after.region)) ||
    (rewriteTiming && after.region)
  )
    changes.push([
      REGION_ATTRIBUTE,
      after.region && regionAttribute(after.region, fps),
    ]);
  if (
    after.title &&
    (rewriteTiming ||
      (before.title !== after.title &&
        !Bun.deepEquals(before.title, after.title)))
  ) {
    const written = new Map(
      before.title && !rewriteTiming ? titleAttributes(before.title, fps) : [],
    );
    changes.push(
      ...titleAttributes(after.title, fps).filter(
        ([name, value]) => (written.get(name) ?? null) !== value,
      ),
    );
  }
  const hidden = !after.enabled || mixHides(mix, after);
  const trackHidden = after.enabled && mixHides(mix, after);
  if (has("data-hidden") !== hidden)
    changes.push(["data-hidden", hidden ? "" : null]);
  if (has("data-cutroom-track-hidden") !== trackHidden)
    changes.push(["data-cutroom-track-hidden", trackHidden ? "" : null]);
  // Muting embedded sound must keep the picture visible and preserve the authored mute.
  for (const [name, wanted] of Object.entries(
    muteAttributes(after, mix, element.attrs),
  ))
    if (has(name) !== wanted) changes.push([name, wanted ? "" : null]);
  return changes;
}

/** The words' source offsets, after the whitespace that indents them. */
function textRange(
  parsed: Pick<ParsedComposition, "html" | "nodes">,
  element: SourceElement,
) {
  // The engine refused restricted text before this, so the element has a closing tag.
  const close = parsed.nodes[element.index]!.own[1]!;
  const inner = parsed.html.slice(element.openEnd, close[0]);
  const prefix = /^[\t\n\f\r ]*/.exec(inner)![0];
  const suffix = /[\t\n\f\r ]*$/.exec(inner)![0];
  return {
    start: element.openEnd + prefix.length,
    end: close[0] - suffix.length,
    prefix,
    suffix,
  };
}

/** Replaces a text element's words, keeping the whitespace that indents them in the source. */
function textEdit(
  parsed: Pick<ParsedComposition, "html" | "nodes">,
  element: SourceElement,
  text: string,
): Edit {
  const { start, end } = textRange(parsed, element);
  return { start, end, text: textMarkup(text) };
}

/** The element with an id, in the page itself or else in a template, as a scene's content can be. */
function elementById(html: string, id: string) {
  const { roots } = parseElements(html);
  const named = (item: SourceElement) => item.attrs.id === id;
  return (
    [...descendants(roots)].find(named) ??
    [...descendants(roots, true)].find(named)
  );
}

/**
 * Sets or removes attributes on the element with `id`, rewriting only those attributes' bytes so
 * every other byte of the file stays as written. Null when no element has that id.
 */
export function setElementAttributes(
  html: string,
  id: string,
  changes: readonly AttributeChange[],
): string | null {
  const element = elementById(html, id);
  if (!element) return null;
  return rewriteAttributes(html, element, id, changes);
}

/** Bind only a unique authored id in the currently projected composition. */
export function bindCompositionVariable(
  parsed: ParsedComposition,
  clipId: string,
  to: VariableBinding["to"],
  variableId: string,
  existing = true,
): string {
  const clip = parsed.timeline.clips.find((item) => item.id === clipId);
  const element = parsed.elements.get(clipId);
  const idAttribute =
    to === "image" && !element?.attrs.id ? "data-hf-id" : "id";
  if (!clip || !element || element.attrs[idAttribute] !== clipId)
    throw new TimelineError(
      "unsupported",
      `No clip with authored id ${clipId}.`,
    );
  if (
    scopeElements(parsed.roots, parsed.scope).filter(
      (item) => item.attrs[idAttribute] === clipId,
    ).length !== 1
  )
    throw new TimelineError(
      "unsupported",
      `${clipId} is not a unique element id.`,
    );
  if (
    parsed.timeline.tracks.find((track) => track.index === clip.track)?.locked
  )
    throw new TimelineError("unsupported", `${clipId}'s track is locked.`);
  if (to === "image") {
    if (clip.kind !== "image")
      throw new TimelineError(
        "unsupported",
        "Bind an image variable to an image clip.",
      );
    if (clip.sourceRestrictions?.imageVariable)
      throw new TimelineError(
        "unsupported",
        clip.sourceRestrictions.imageVariable,
      );
    return rewriteAttributes(parsed.html, element, clipId, [
      ["data-var-src", variableId],
    ]);
  }
  if (
    clip.kind !== "element" ||
    clip.title ||
    ((existing || to === "text") &&
      (clip.text === null ||
        clip.text.includes("\n") ||
        clip.sourceRestrictions?.text))
  )
    throw new TimelineError(
      "unsupported",
      "Bind only ordinary text elements with one line of plain words. Titles keep their own settings.",
    );
  if (
    existing &&
    to === "color" &&
    !clip.style.color &&
    !clip.variableBindings?.color
  )
    throw new TimelineError(
      "unsupported",
      "Bind a text colour only when the element has an explicit inline colour.",
    );
  return rewriteAttributes(
    parsed.html,
    element,
    clipId,
    to === "text"
      ? [["data-var-text", variableId]]
      : [
          [
            "style",
            writeClipStyle(
              element.attrs.style,
              to === "font"
                ? { "font-family": `var(--${variableId}), sans-serif` }
                : { color: `var(--${variableId})` },
            )!,
          ],
        ],
  );
}

function rewriteAttributes(
  html: string,
  element: SourceElement,
  name: string,
  changes: readonly AttributeChange[],
) {
  return applyEdits(html, openingTagEdits(html, element, name, changes));
}

/**
 * Changes attributes on any element of the file, templates included, as `change` asks from its
 * written attributes. Every other byte stays as written.
 */
export function rewriteElements(
  html: string,
  change: (attrs: Readonly<Record<string, string>>) => AttributeChange[],
): string {
  const all: SourceElement[] = [];
  collectDescendants(parseElements(html).roots, all, true);
  const edits: Edit[] = [];
  for (let i = 0; i < all.length; i++) {
    const element = all[i]!;
    const changes = change(element.attrs);
    if (changes.length)
      edits.push(
        ...openingTagEdits(
          html,
          element,
          element.attrs.id ?? element.tag,
          changes,
        ),
      );
  }
  return applyEdits(html, edits);
}

/** The attributes of the element with `id`, as written. Null when no element has that id. */
export function elementAttributes(
  html: string,
  id: string,
): Readonly<Record<string, string>> | null {
  return elementById(html, id)?.attrs ?? null;
}

const INSTANCE_VALUES_ATTRIBUTE = "data-variable-values";

export function sceneInstanceSource(parsed: ParsedComposition, clipId: string) {
  const clip = parsed.timeline.clips.find((item) => item.id === clipId);
  const element = parsed.elements.get(clipId);
  if (!clip || !element || clip.kind !== "composition" || !clip.src)
    throw new TimelineError(
      "unsupported",
      "Select a clip that mounts an HTML scene.",
    );
  const idAttribute = element.attrs.id ? "id" : "data-hf-id";
  if (
    element.attrs[idAttribute] !== clipId ||
    scopeElements(parsed.roots, parsed.scope).filter(
      (item) => item.attrs[idAttribute] === clipId,
    ).length !== 1
  )
    throw new TimelineError(
      "unsupported",
      "Give this scene clip a unique element ID in Source before editing its variables.",
    );
  const values = parseSceneVariableValues(
    element.attrs[INSTANCE_VALUES_ATTRIBUTE],
  );
  if (!values)
    throw new VariableError(
      "This scene clip's values are not a JSON object. Fix them in Source first.",
    );
  return {
    src: clip.src,
    compositionId: element.attrs["data-composition-id"],
    originalCompositionId: element.attrs["data-hf-original-composition-id"],
    locked:
      parsed.timeline.tracks.find((track) => track.index === clip.track)
        ?.locked === true,
    values,
    write(next: Record<string, unknown>) {
      return rewriteAttributes(parsed.html, element, clipId, [
        [
          INSTANCE_VALUES_ATTRIBUTE,
          Object.keys(next).length ? JSON.stringify(next) : null,
        ],
      ]);
    },
  };
}

const VARIABLES_ATTRIBUTE = "data-composition-variables";

/** The seconds a scene's rendered root says it runs, or undefined when it names none. */
export function declaredSceneSeconds(html: string, scope: CompositionScope) {
  const root = scopeElements(parseElements(html).roots, scope).find(
    (element) => element.attrs["data-composition-id"] !== undefined,
  );
  const seconds = Number(root?.attrs["data-duration"]);
  return seconds > 0 ? seconds : undefined;
}

/** Live declarations and their source owners, in the order HyperFrames reads them. */
export function sourceVariables(html: string, scope: CompositionScope) {
  const { roots, nodes } = parseElements(html);
  const live = scopeElements(roots, scope);
  const page = roots.find((element) => element.tag === "html");
  const root = live.find(
    (element) => element.attrs["data-composition-id"] !== undefined,
  );
  // A mounted scene inherits its HTML document's defaults, then its rendered root's.
  const carriers = scope === "document" ? live : [...new Set([page, root])];
  const written = carriers.flatMap((element) => {
    const raw = element?.attrs[VARIABLES_ATTRIBUTE];
    if (!element || raw === undefined) return [];
    let items: unknown[] | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      // HyperFrames ignores malformed declarations. Keep their source intact.
    }
    return [{ element, items }];
  });
  const entries = written.flatMap(
    ({ element, items }) =>
      items?.flatMap((item) =>
        isCompositionVariable(item) ? [{ element, items, variable: item }] : [],
      ) ?? [],
  );
  const effective = new Map(entries.map((entry) => [entry.variable.id, entry]));
  const write = (element: SourceElement, items: unknown[]) =>
    rewriteAttributes(html, element, `<${element.tag}>`, [
      [VARIABLES_ATTRIBUTE, JSON.stringify(items)],
    ]);
  return {
    declarations: Array.from(effective.values(), ({ variable }) => variable),
    // Later carriers override earlier defaults. Duplicate IDs in one list are ambiguous.
    matches: (id: string) =>
      effective
        .get(id)
        ?.items.filter(isCompositionVariable)
        .filter((variable) => variable.id === id) ?? [],
    add(variable: CompositionVariable) {
      const first = written[0];
      const owner =
        first?.element ??
        (scope === "document" ? (page ?? root) : (root ?? page));
      if (!owner)
        throw new VariableError(
          "This file has no <html> element or composition root to declare variables on.",
        );
      if (first?.items === null)
        throw new VariableError(
          "data-composition-variables is not a JSON list. Fix it in the source first.",
        );
      return write(owner, [...(first?.items ?? []), variable]);
    },
    setDefault(variable: CompositionVariable, value: VariableValue) {
      const owner = effective.get(variable.id);
      if (owner?.variable !== variable)
        throw new VariableError(`${variable.id} has no live declaration.`);
      const next = shapedVariableValue(variable.type, variable.default, value);
      return write(
        owner.element,
        owner.items.map((item) =>
          item === variable ? { ...variable, default: next } : item,
        ),
      );
    },
    /** Takes out a declaration, leaving its default wherever markup and CSS used it. */
    remove(variable: CompositionVariable) {
      const { id } = variable;
      const shown = String(variableDefaultValue(variable));
      // Quoted, as a clip's own font is written, so the Font menu reads it back.
      const value =
        variable.type === "font" ? `"${fontVariableFamily(shown)}"` : shown;
      const name = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const reference = new RegExp(
        `var\\(\\s*--${name}\\s*(?:,[^()]*(?:\\([^()]*\\)[^()]*)*)?\\)`,
        "g",
      );
      // HyperFrames drops these from a value it puts in CSS, so it cannot end the rule.
      const css = value.replace(/[;{}<>\r\n]/g, "");
      const inline = (source: string) => source.replace(reference, () => css);
      return applyEdits(
        html,
        [
          ...new Set([...written.map(({ element }) => element), ...live]),
        ].flatMap((element): Edit[] => {
          const { tag, attrs, openEnd, end } = element;
          if (tag === "script") {
            const code = html
              .slice(openEnd, end)
              .replace(/<\/script[^>]*>$/i, "");
            if (scanVariableUsage(code).usedIds.includes(id))
              throw new VariableError(
                `A script here reads ${id}. Take it out of the script in Source first.`,
              );
            return [];
          }
          if (tag === "style") {
            const rules = html.slice(openEnd, end);
            return rules.match(reference)
              ? [{ start: openEnd, end, text: inline(rules) }]
              : [];
          }
          const changes: AttributeChange[] = [];
          for (const { items, element: owner } of written) {
            const rest = items?.filter(
              (item) => !isCompositionVariable(item) || item.id !== id,
            );
            if (owner === element && rest?.length !== items?.length)
              changes.push([
                VARIABLES_ATTRIBUTE,
                rest?.length ? JSON.stringify(rest) : null,
              ]);
          }
          if (attrs.style?.match(reference))
            changes.push(["style", inline(attrs.style)]);
          if (attrs["data-var-src"]?.trim() === id)
            changes.push(["data-var-src", null], ["src", value]);
          const edits: Edit[] = [];
          if (attrs["data-var-text"]?.trim() === id) {
            const words = textMarkupRestriction(nodes, element);
            if (words) throw new VariableError(words);
            changes.push(["data-var-text", null]);
            edits.push(textEdit({ html, nodes }, element, value));
          }
          edits.push(
            ...openingTagEdits(html, element, attrs.id ?? tag, changes),
          );
          return edits;
        }),
      );
    },
  };
}

/**
 * Re-applies sidecar mix state without changing authored timing, stacking, or clip ids. `plain`
 * names transition edges to draw without their fade, the clip's picture running on under them.
 */
export function applyTrackMix(
  parsed: ParsedComposition,
  plain: ReadonlyMap<string, readonly ("in" | "out")[]> = new Map(),
  /**
   * For a render of part of the picture that is graded and mixed elsewhere: leaves out the
   * timeline's look and Main, and plays only these scenes, before their tracks' mix.
   */
  scenesHeard?: ReadonlySet<string>,
): string {
  const { html, timeline } = parsed;
  const mix = trackMix(timeline);
  const edits: Edit[] = [];
  const groups = managedAudioGroups(parsed.root);
  const used = new Set([
    ...parsed.ids,
    ...timeline.clips.map((clip) => clip.id),
    ...timeline.clips.flatMap((clip) =>
      clip.authoredAudioGroupId ? [clip.authoredAudioGroupId] : [],
    ),
  ]);
  const memberships = new Map<number, string>();
  const inserted: string[] = [];
  for (const track of timeline.tracks) {
    if (
      track.kind !== "audio" &&
      !timeline.clips.some(
        (clip) => clip.track === track.index && clip.hasAudio,
      )
    )
      continue;
    const group = groups.find(
      (element) => element.attrs["data-cutroom-track"] === String(track.index),
    );
    let id = group?.attrs.id;
    const chain = writeFxChain(track.fx, group?.attrs["data-fx-chain"]);
    if (!id) {
      const base = `cutroom-${parsed.root.attrs["data-composition-id"]}-track-${track.index}`;
      id = base;
      for (let suffix = 2; used.has(id); suffix++) id = `${base}-${suffix}`;
      used.add(id);
      inserted.push(
        `<hf-audio-group id="${escapeAttribute(id)}" data-cutroom-track="${track.index}" data-volume="${track.volume}"${chain ? ` data-fx-chain="${escapeAttribute(chain)}"` : ""}></hf-audio-group>`,
      );
    } else {
      edits.push(
        ...openingTagEdits(html, group!, id, [
          ["data-volume", String(track.volume)],
          ["data-fx-chain", chain],
        ]),
      );
    }
    memberships.set(track.index, id);
  }
  for (const group of groups) {
    if ([...memberships.values()].includes(group.attrs.id!)) continue;
    edits.push({ start: group.start, end: group.end, text: "" });
  }
  if (inserted.length)
    edits.push({
      start: parsed.root.openEnd,
      end: parsed.root.openEnd,
      text: inserted.join("\n"),
    });
  // Adding membership changes HyperFrames' generated identity hash. Preserve existing preview
  // identities when routing is first persisted, so a fader need not replace the playing document.
  const joining = timeline.clips.some((clip) => {
    const attrs = parsed.elements.get(clip.id)!.attrs;
    return (
      clip.hasAudio &&
      !clip.authoredAudioGroupId &&
      attrs.id &&
      !attrs["data-hf-id"] &&
      attrs["data-audio-group"] !== memberships.get(clip.track)
    );
  });
  const identities = joining
    ? (mintJoiningHfIds(parsed) ?? readHfIds(html, parsed.scope))
    : undefined;
  for (const clip of timeline.clips) {
    const element = parsed.elements.get(clip.id)!;
    const changes = clipChanges(clip, clip, element, timeline.fps, false, mix);
    if (clip.kind === "composition") {
      const track = timeline.tracks.find(({ index }) => index === clip.track);
      const heard = scenesHeard?.has(clip.id) ?? !mixSilences(mix, clip);
      const gain = !heard ? 0 : scenesHeard ? 1 : (track?.volume ?? 1);
      if (gain !== 1 || element.attrs[SCENE_GAIN_ATTRIBUTE] !== undefined)
        changes.push([SCENE_GAIN_ATTRIBUTE, gain === 1 ? null : String(gain)]);
    }
    for (const edge of plain.get(clip.id) ?? [])
      changes.push(...transitionAttributes(edge, null, false, timeline.fps));
    if ((clip.hasAudio || clip.versionSilent) && !clip.authoredAudioGroupId) {
      changes.push(["data-audio-group", memberships.get(clip.track)!]);
      if (!element.attrs["data-hf-id"] && identities?.has(clip.id))
        changes.push(["data-hf-id", identities.get(clip.id)!]);
      // Anonymous media needs a stable id for HyperFrames' render group discovery.
      if (parsed.anonymous.has(clip.id)) changes.push(["id", clip.id]);
    } else if (
      !clip.hasAudio &&
      groups.some(
        (group) => group.attrs.id === element.attrs["data-audio-group"],
      )
    ) {
      changes.push(["data-audio-group", null]);
    }
    if (changes.length)
      edits.push(...openingTagEdits(html, element, clip.id, changes));
  }
  if (scenesHeard)
    edits.push(
      ...lookRemoval(parsed),
      ...openingTagEdits(html, parsed.root, "root", [
        ["data-fx-chain", null],
        [MAIN_GAIN_ATTRIBUTE, null],
      ]),
    );
  return applyEdits(html, edits);
}

/** Sidecar settings belong to a file, including every instance of that file in a preview bundle. */
export function mixCompositionInstances(
  html: string,
  settings: TimelineSettings,
  composition: string,
  activeComposition: string,
  mediaLengths: ReadonlyMap<string, number>,
) {
  const canonical = (path: string) =>
    posix.normalize(path.replaceAll("\\", "/")).replace(/^\/+/, "");
  const elements = compositionMarkup(html).all;
  const root =
    elements.find(
      ({ attrs }) =>
        attrs["data-root"] === "true" &&
        attrs["data-composition-id"] !== undefined,
    ) ??
    elements.find(({ attrs }) => attrs["data-composition-id"] !== undefined);
  const ids = elements.flatMap((element) => {
    const { attrs } = element;
    const id = attrs["data-composition-id"];
    const file = attrs["data-composition-file"];
    return id &&
      (file
        ? canonical(file) === canonical(composition)
        : element === root &&
          canonical(activeComposition) === canonical(composition))
      ? [id]
      : [];
  });
  // A compile marks a muted video that does not declare its sound `data-has-audio="false"`. Read
  // that way, a video the mix muted has no sound to mute, and the mix would lift its mute. An
  // authored mute already reads as no sound, so it keeps the mark.
  html = applyEdits(
    html,
    elements.flatMap((element) =>
      element.attrs.muted !== undefined &&
      element.attrs["data-has-audio"] === "false" &&
      hasVideoAudio({
        ...element,
        attrs: { ...element.attrs, "data-has-audio": "true" },
      })
        ? openingTagEdits(html, element, element.attrs.id ?? element.tag, [
            ["data-has-audio", null],
          ])
        : [],
    ),
  );
  for (const rootId of ids)
    html = applyTrackMix(
      parseComposition(html, settings, {
        rootId,
        mediaLengths,
        stripAssetRevision: true,
      }),
    );
  return html;
}

function indentOf(html: string, at: number): string {
  const lineStart = html.lastIndexOf("\n", at - 1) + 1;
  const indent = html.slice(lineStart, at);
  return /^[\t ]*$/.test(indent) ? indent : "";
}

/** Why editing plain words would change the markup or spacing authored around them. */
function textMarkupRestriction(
  nodes: SourceRange[],
  element: SourceElement,
  spacing?: string,
): string | undefined {
  if (!elementText(element)?.plain)
    return "This text has markup inside it. Edit it in the source.";
  if (
    element.tag === "pre" ||
    element.tag === "textarea" ||
    /white-space\s*:\s*(?:pre(?:-wrap)?|break-spaces)(?:\s|;|!|$)/i.test(
      element.attrs.style ?? "",
    )
  )
    return "This text keeps its exact spacing. Edit it in the source.";
  if (spacing) return spacing;
  if (!nodes[element.index]!.own[1])
    return "This element has no closing tag. Edit it in the source.";
}

function textRestriction(
  parsed: ParsedComposition,
  clip: Clip,
  element: SourceElement,
) {
  if (clip.text === null) return undefined;
  const reason = textMarkupRestriction(
    parsed.nodes,
    element,
    parsed.textLayout.get(element)?.reason,
  );
  if (reason) return reason;
  if (element.attrs.id && scriptWritesText(parsed.scripts, element.attrs.id))
    return "A script sets this text. Edit it in the source.";
  return undefined;
}

function writeClipGrade(clip: Clip, original: string | undefined) {
  const edited = writeGrade(clip.gradeFrom ? null : clip.grade);
  return original && clip.gradeExtras
    ? mergeGrade(original, edited, clip.gradeExtras, gradeDefaults)
    : edited;
}

/** A clip's grade, or none when Cutroom cannot read it; `sourceRestrictions.grade` says why. */
const readableGrade = (attribute: string | undefined) => {
  const read = readGrade(attribute, "layer");
  return "grade" in read ? read.grade : null;
};

/** A clip's effects, or none when its chain cannot be read; `sourceRestrictions.fx` says why. */
const readableFx = (attribute: string | undefined) => {
  try {
    return readFxChain(attribute);
  } catch {
    return [];
  }
};

/** Why a clip's authored effect chain cannot be edited, when Cutroom cannot read it. */
function fxRestriction(attribute: string | undefined) {
  try {
    readFxChain(attribute);
    return undefined;
  } catch (error) {
    return `Its data-fx-chain cannot be read (${error instanceof Error ? error.message : String(error)}). Repair it in the source first.`;
  }
}

const SIMPLE_ID = /^[\w-]+$/;

/**
 * Extracts every `[\w-]+` token that appears as `#id` (not followed by `[\w-]`) or between
 * matching quotes (`"id"`, `'id'`, `` `id` ``) in scripts and styles. Splitting per quote
 * character independently guarantees zero false negatives even when quotes nest or comments
 * hold stray apostrophes.
 */
function extractReferencedIds(
  scriptsAndStyles: readonly string[],
): Set<string> {
  const tokens = new Set<string>();
  for (let i = 0; i < scriptsAndStyles.length; i++) {
    const text = scriptsAndStyles[i]!;
    if (!text) continue;
    const hash = /#([\w-]+)/g;
    let match: RegExpExecArray | null;
    while ((match = hash.exec(text)) !== null) tokens.add(match[1]!);
    for (const quote of ['"', "'", "`"]) {
      if (!text.includes(quote)) continue;
      const parts = text.split(quote);
      for (let j = 1; j < parts.length - 1; j++) {
        const part = parts[j]!;
        if (part.length > 0 && SIMPLE_ID.test(part)) tokens.add(part);
      }
    }
  }
  return tokens;
}

function hasDescendantId(element: SourceElement): boolean {
  for (let i = 0; i < element.children.length; i++) {
    const child = element.children[i]!;
    if (child.attrs.id !== undefined || hasDescendantId(child)) return true;
  }
  for (let i = 0; i < element.content.length; i++) {
    const child = element.content[i]!;
    if (child.attrs.id !== undefined || hasDescendantId(child)) return true;
  }
  return false;
}

/** Project source constraints once so browser and server commands make the same decision. */
function sourceRestrictions(
  parsed: ParsedComposition,
  clip: Clip,
  element: SourceElement,
  precomputed:
    | {
        titleReason?: string;
        transformRestriction?: string;
        fxRestriction?: string;
        gradeRestriction?: string;
        splitRestriction?: string;
      }
    | undefined,
  referencedIds: ReadonlySet<string>,
): Clip["sourceRestrictions"] {
  const restrictions = cutAndTextRestrictions(
    parsed,
    clip,
    element,
    referencedIds,
  );
  const title = precomputed?.titleReason;
  const transform = precomputed?.transformRestriction;
  const fx = precomputed?.fxRestriction;
  const grade = precomputed?.gradeRestriction;
  const split = precomputed?.splitRestriction;
  const all = {
    ...(split && { split }),
    ...restrictions,
    ...(title && { title }),
    ...(transform && { transform }),
    ...(fx && { fx }),
    ...(grade && { grade }),
  };
  if (clip.kind === "image") {
    if (element.insidePicture || Object.hasOwn(element.attrs, "srcset"))
      return { ...all, imageVariable: "Edit this responsive image in Source." };
    if (Object.hasOwn(element.attrs, "data-cutroom-freeze-export"))
      return {
        ...all,
        imageVariable: "A paired freeze frame keeps its source for export.",
      };
    if ((element.attrs.id || element.attrs["data-hf-id"]) !== clip.id)
      return {
        ...all,
        imageVariable: "Add an element ID in Source to bind this image.",
      };
  }
  return Object.keys(all).length ? all : undefined;
}

const WORDS_LINE_UP =
  "The page animates it, and words brought back later would no longer line up with that. Cut it in the timeline instead.";
const BOTH_ANIMATE =
  "Cutroom and a CSS rule both set its animation. Splitting it could change the timing of a zoom or other motion.";

/** Whether Cutroom's stylesheets animate a clip: a zoom or other region, a title, a transition or keyframes. */
const ownAnimation = (
  clip: Clip,
  timeline: Timeline,
  size: { width: number; height: number },
) =>
  !!(
    clip.title ||
    clip.keyframes ||
    clip.region ||
    clip.transitionIn ||
    clip.transitionOut ||
    clip.pictureFadeIn ||
    clip.pictureFadeOut
  ) || regionZooms(timeline, size).has(clip);

function cutAndTextRestrictions(
  parsed: ParsedComposition,
  clip: Clip,
  element: SourceElement,
  referencedIds: ReadonlySet<string>,
): Clip["sourceRestrictions"] {
  const text = textRestriction(parsed, clip, element);
  try {
    elementEnd(parsed, element, clip.id);
  } catch (error) {
    if (!(error instanceof TimelineError)) throw error;
    return {
      copy: error.message,
      split: error.message,
      remove: error.message,
      ...(clip.text !== null && {
        text: text ?? "This text's markup is misnested. Edit it in the source.",
      }),
    };
  }
  const authoredId = element.attrs.id;
  const linked = !!authoredId && parsed.page.linked.ids.has(authoredId);
  let referenced = linked;
  if (authoredId && !linked && parsed.scriptsAndStyles.length) {
    if (SIMPLE_ID.test(authoredId)) {
      referenced = referencedIds.has(authoredId);
    } else {
      const escaped = authoredId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const reference = new RegExp(
        `#${escaped}(?![\\w-])|(["'\`])${escaped}\\1`,
      );
      referenced = parsed.scriptsAndStyles.some((item) => reference.test(item));
    }
  }
  if (referenced || hasDescendantId(element)) {
    const check = splitCheck(parsed.page, element);
    const refusal =
      check.refusal ??
      (hasAnimationRule(parsed.page, element) &&
      ownAnimation(clip, parsed.timeline, compositionSize(parsed.root))
        ? BOTH_ANIMATE
        : undefined);
    return {
      ...(refusal && { split: refusal }),
      ...(check.tweened && { words: WORDS_LINE_UP }),
      ownIds: true,
      ...(check.copy && {
        copy: `${
          referenced
            ? `Clip ${clip.id} is styled or animated by its id, so a pasted copy would lose that.`
            : `Clip ${clip.id} contains elements with ids, which a pasted copy would duplicate.`
        } ${check.copy} Edit it in the source instead.`,
      }),
      ...(text && { text }),
    };
  }
  const css = cssCheck(parsed.page, element);
  if (!css.animated && !css.refusal) return text ? { text } : undefined;
  const refusal =
    css.refusal ??
    (css.itself &&
    ownAnimation(clip, parsed.timeline, compositionSize(parsed.root))
      ? BOTH_ANIMATE
      : undefined);
  return refusal || text
    ? { ...(refusal && { split: refusal }), ...(text && { text }) }
    : undefined;
}

function copyMarkup(
  parsed: ParsedComposition,
  template: Clip,
  clip: Clip,
  normalizeTracks: boolean,
  mix: TrackMix,
  under: { in: boolean; out: boolean },
  hosted: (src: string) => HostedComposition,
  implicitLength: boolean | undefined,
  colorGroup: string | undefined,
  shift: number,
  piece: PieceMarkup | null = null,
): string {
  const element = parsed.elements.get(template.id)!;
  const source = parsed.html.slice(
    element.start,
    elementEnd(parsed, element, template.id),
  );
  const [first, ...inner] = scanHtmlOpeningTags(source);
  const origin = element.attrs["data-sync-origin"];
  const timing = new Map(
    innerTiming(element, shift).map(({ element: { start }, changes }) => [
      start - element.start,
      changes,
    ]),
  );
  const changes: AttributeChange[] = [
    ["id", clip.id],
    ["data-hf-id", null],
    ...(!template.authoredAudioGroupId &&
    !clip.authoredAudioGroupId &&
    (template.hasAudio || template.versionSilent)
      ? [["data-audio-group", null] as const]
      : []),
    ...clipChanges(
      elementClip(template, parsed.timeline.fps),
      elementClip(clip, parsed.timeline.fps),
      element,
      parsed.timeline.fps,
      normalizeTracks,
      mix,
      false,
      0,
      implicitLength,
    ),
    ...versionChanges(template, clip, element.attrs, hosted),
    ...transitionChanges(element.attrs, clip, under, parsed.timeline.fps),
    ...(origin !== undefined &&
    clip.link !== null &&
    clip.link !== template.link
      ? [["data-sync-origin", clip.link] as const]
      : []),
    ...(colorGroup !== element.attrs[COLOR_GROUP_ATTRIBUTE]
      ? [[COLOR_GROUP_ATTRIBUTE, colorGroup ?? null] as const]
      : []),
    ...(piece &&
    (template.sourceRestrictions?.words ||
      cssCheck(parsed.page, element).animated)
      ? [
          [
            CUT_FROM_ATTRIBUTE,
            element.attrs[CUT_FROM_ATTRIBUTE] ?? template.id,
          ] as const,
        ]
      : []),
  ];
  if (!piece)
    return applyEdits(source, [
      ...attributeEdits(first!, source, changes),
      ...inner.flatMap((span) =>
        attributeEdits(span, source, [
          ["data-hf-id", null],
          ...(timing.get(span.start) ?? []),
        ]),
      ),
    ]);
  const own = piece.attributes(
    applyAttributeChangesToRecord(element.attrs, changes),
    element.start,
  );
  const replaced = new Set(own.map(([name]) => name));
  return applyEdits(source, [
    ...attributeEdits(first!, source, [
      ...changes.filter(([name]) => !replaced.has(name)),
      ...own,
    ]),
    ...inner.flatMap((span) => {
      const tag = span.name.toLowerCase();
      const attrs = Object.fromEntries(
        span.attributes.map((attribute) => [
          attribute.name,
          attribute.kind === "value" ? attribute.value : "",
        ]),
      );
      const edits = attributeEdits(span, source, [
        ["data-hf-id", null],
        ...(timing.get(span.start) ?? []),
        ...piece.attributes(attrs, element.start + span.start),
      ]);
      if (tag !== "script" && tag !== "style") return edits;
      const length = source.slice(span.end).search(new RegExp(`</${tag}`, "i"));
      const text = source.slice(span.end, span.end + length);
      return [
        ...edits,
        {
          start: span.end,
          end: span.end + length,
          text: piece.content(tag, text),
        },
      ];
    }),
  ]);
}

/** Markup characters in text content; a newline is written as a line break. */
const textMarkup = (text: string) =>
  text
    .split("\n")
    .map((line) =>
      line
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;"),
    )
    .join("<br>");

export const attributeMarkup = (attributes: AttributeChange[]) =>
  attributes
    .map(([name, value]) =>
      value === null ? ` ${name}` : ` ${name}="${escapeAttribute(value)}"`,
    )
    .join("");

/** A new title: a plain text element whose attributes the title stylesheet reads. */
function titleMarkup(clip: Clip, fps: Fps, mix: TrackMix): string {
  const hidden = mixHides(mix, clip);
  return `<div${attributeMarkup([
    ["id", clip.id],
    ["class", "clip"],
    ["data-start", String(toSeconds(clip.start, fps))],
    ["data-duration", String(toSeconds(clip.duration, fps))],
    ["data-track-index", String(clip.track)],
    ...(!clip.enabled || hidden ? [["data-hidden", ""] as const] : []),
    ...(clip.enabled && hidden
      ? [["data-cutroom-track-hidden", ""] as const]
      : []),
    ...positionAttributes({}, clip).filter(
      (attribute) => attribute[1] !== null,
    ),
    ...(writeClipStyle(undefined, clipStyle(clip)) !== null
      ? [["style", writeClipStyle(undefined, clipStyle(clip))!] as const]
      : []),
    ...(clip.label !== null
      ? [["data-timeline-label", clip.label] as const]
      : []),
    ...titleAttributes(clip.title!, fps).filter(
      (attribute): attribute is [string, string] => attribute[1] !== null,
    ),
  ])}>${textMarkup(clip.text!)}</div>`;
}

/**
 * The frame size a region's pixels are measured in: the root's declared size, or HyperFrames'
 * default stage.
 */
export function compositionSize(root: SourceElement) {
  const length = (name: string, fallback: number) => {
    const value = Number.parseFloat(root.attrs[name] ?? "");
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    width: length("data-width", 1920),
    height: length("data-height", 1080),
  };
}

const UNDRAWN_TAGS = new Set([
  "audio",
  "hf-audio-group",
  "hf-color-group",
  "link",
  "meta",
  "noscript",
  "script",
  "style",
  "template",
  "title",
]);

/** Whether the composition has a picture of its own besides its timed clips. */
export function drawsOutsideClips({
  root,
  scripts,
}: Pick<ParsedComposition, "root" | "scripts">) {
  return (
    root.children.some(
      ({ tag, attrs }) =>
        attrs["data-start"] === undefined && !UNDRAWN_TAGS.has(tag),
    ) || scripts.some((script) => /\b(?:createElement|innerHTML)/.test(script))
  );
}

/** A new adjustment layer occupies the frame without drawing a picture of its own. */
function adjustmentMarkup(clip: Clip, fps: Fps, mix: TrackMix): string {
  const hidden = mixHides(mix, clip);
  return `<div${attributeMarkup([
    ["id", clip.id],
    ["class", "clip"],
    [ADJUSTMENT_ATTRIBUTE, ""],
    ["data-start", String(toSeconds(clip.start, fps))],
    ["data-duration", String(toSeconds(clip.duration, fps))],
    ["data-track-index", String(clip.track)],
    ...(!clip.enabled || hidden ? [["data-hidden", ""] as const] : []),
    ...(clip.enabled && hidden
      ? [["data-cutroom-track-hidden", ""] as const]
      : []),
    ...(clip.label !== null
      ? [["data-timeline-label", clip.label] as const]
      : []),
    ...(clip.region
      ? [[REGION_ATTRIBUTE, regionAttribute(clip.region, fps)] as const]
      : []),
    ...(clip.grade
      ? [[GRADE_ATTRIBUTE, writeGrade(clip.grade)!] as const]
      : []),
  ])}></div>`;
}

/** Takes the look's element out of the source, with its line. */
function lookRemoval({
  html,
  lookElement: element,
}: ParsedComposition): Edit[] {
  if (!element) return [];
  const lineStart = html.lastIndexOf("\n", element.start - 1);
  const ownLine =
    lineStart >= 0 && /^[\t ]*$/.test(html.slice(lineStart + 1, element.start));
  return [
    {
      start: ownLine ? lineStart : element.start,
      end: Math.max(element.openEnd, element.end),
      text: "",
    },
  ];
}

/**
 * Keeps the look's adjustment layer above every track for the timeline's whole length, so no edit
 * ever cuts it; writes it with the first look, after the last clip, and removes it with the look.
 */
function lookEdits(
  parsed: ParsedComposition,
  after: Timeline,
  inserts: Map<number, string[]>,
  lastClip: () => readonly [string, SourceElement] | undefined,
  duration: string,
  onEdit?: (
    element: SourceElement,
    changes: readonly AttributeChange[],
  ) => void,
  onRemove?: (element: SourceElement) => void,
  onInsert?: (anchor: SourceElement | null, at: number, markup: string) => void,
): Edit[] {
  const { html, lookElement: element, timeline: before } = parsed;
  // A look the parser could not read stays as written.
  if (!after.look) {
    if (before.look && element) onRemove?.(element);
    return before.look ? lookRemoval(parsed) : [];
  }
  if (element && !before.look) {
    const existing = readGrade(element.attrs[GRADE_ATTRIBUTE], "layer");
    if ("restriction" in existing)
      throw new TimelineError("unsupported", existing.restriction);
  }
  const placement = [
    ["data-start", "0"],
    ["data-duration", duration],
    ["data-track-index", String(lookTrack(after))],
  ] as const;
  const grade = [GRADE_ATTRIBUTE, writeGrade(after.look)!] as const;
  if (!element) {
    if (parsed.ids.has(LOOK_ID))
      throw new TimelineError(
        "duplicate_id",
        `Another element already has id ${LOOK_ID}.`,
      );
    const last = lastClip();
    const at = last
      ? elementEnd(parsed, last[1], last[0])
      : parsed.root.openEnd;
    const indent = last ? indentOf(html, last[1].start) : "";
    const markup = `<div${attributeMarkup([
      ["id", LOOK_ID],
      ["class", "clip"],
      [ADJUSTMENT_ATTRIBUTE, ""],
      [LOOK_ATTRIBUTE, ""],
      ...placement,
      grade,
    ])}></div>`;
    inserts.set(at, [...(inserts.get(at) ?? []), `\n${indent}${markup}`]);
    onInsert?.(last ? last[1] : null, at, markup);
    return [];
  }
  const changes: AttributeChange[] = [
    ...placement.filter(([name, value]) => element.attrs[name] !== value),
    ...(Bun.deepEquals(before.look, after.look) ? [] : [grade]),
  ];
  if (!changes.length) return [];
  onEdit?.(element, changes);
  return openingTagEdits(html, element, element.attrs.id ?? LOOK_ID, changes);
}

/** What a host needs from the composition it plays: the root's id and declared size. */
export interface HostedComposition {
  id: string;
  width: string | null;
  height: string | null;
}

/** A new sub-composition host, written as the documented recipe writes one. */
function hostMarkup(
  clip: Clip,
  hosted: HostedComposition,
  fps: Fps,
  mix: TrackMix,
): string {
  const hidden = mixHides(mix, clip);
  return `<div${attributeMarkup([
    ["id", clip.id],
    ["class", "clip"],
    ["data-composition-id", hosted.id],
    ["data-composition-src", clip.src!],
    ["data-start", String(toSeconds(clip.start, fps))],
    ["data-duration", String(toSeconds(clip.duration, fps))],
    ["data-track-index", String(clip.track)],
    ...(hosted.width !== null ? [["data-width", hosted.width] as const] : []),
    ...(hosted.height !== null
      ? [["data-height", hosted.height] as const]
      : []),
    ...(!clip.enabled || hidden ? [["data-hidden", ""] as const] : []),
    ...(clip.enabled && hidden
      ? [["data-cutroom-track-hidden", ""] as const]
      : []),
    ...(clip.label !== null
      ? [["data-timeline-label", clip.label] as const]
      : []),
    ...versionAttributes(clip),
  ])}></div>`;
}

const fittedMedia =
  "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";

function insertMarkup(
  clip: Clip,
  input: Pick<InsertClip, "src" | "muted">,
  fps: Fps,
  mix: TrackMix,
  transitions: AttributeChange[],
  template?: SourceElement["attrs"],
  exportSrc?: string,
  colorGroup?: string,
): string {
  const authoredStyle = template
    ? (uncutShadow(template.style) ?? template.style)
    : clip.kind === "video" || clip.kind === "image"
      ? fittedMedia
      : undefined;
  const before = clipStyle({
    ...readClipStyle(authoredStyle),
    style: readElementStyle(authoredStyle),
  });
  const styleChanges = Object.fromEntries(
    Object.entries(clipStyle(clip)).filter(
      ([key, value]) => before[key as keyof typeof before] !== value,
    ),
  );
  const style = Object.keys(styleChanges).length
    ? writeClipStyle(authoredStyle, styleChanges)
    : authoredStyle;
  const classes = new Set((template?.class ?? "").split(/\s+/).filter(Boolean));
  if (clip.kind === "image") classes.add("clip");
  const inherited = ["width", "height", "data-color-grading"];
  const keyframes = keyframesAttribute(clip.keyframes, fps);
  const attributes: AttributeChange[] = [
    ["id", clip.id],
    ...(classes.size ? [["class", [...classes].join(" ")] as const] : []),
    ["src", clip.src ?? input.src],
    ...versionAttributes(clip),
    ...(exportSrc ? [[freezeExportSource, exportSrc] as const] : []),
    ...(clip.kind === "voiceover"
      ? [["data-cutroom-kind", "voiceover"] as const]
      : []),
    ...(style ? [["style", style] as const] : []),
    ...inherited.flatMap((name) => {
      const value = template?.[name];
      return value === undefined ? [] : [[name, value] as const];
    }),
    ...(colorGroup ? [[COLOR_GROUP_ATTRIBUTE, colorGroup] as const] : []),
    ...positionAttributes(template ?? {}, clip).filter(
      ([, value]) => value !== null,
    ),
    ...(keyframes ? [[KEYFRAMES_ATTRIBUTE, keyframes] as const] : []),
    ...(clip.region
      ? [[REGION_ATTRIBUTE, regionAttribute(clip.region, fps)] as const]
      : []),
    ["data-start", String(toSeconds(clip.start, fps))],
    ["data-duration", String(toSeconds(clip.duration, fps))],
    ["data-track-index", String(clip.track)],
    ...(clip.link ? [["data-link", clip.link] as const] : []),
    ...(clip.scene ? [[SCENE_ATTRIBUTE, clip.scene] as const] : []),
    ...(clip.portraitLayout ? [[PORTRAIT_LAYOUT, ""] as const] : []),
    ...(clip.sceneSteps ? [[STEPS, stepsText(clip)] as const] : []),
    ...(!clip.enabled || mixHides(mix, clip)
      ? [["data-hidden", ""] as const]
      : []),
    ...(clip.enabled && mixHides(mix, clip)
      ? [["data-cutroom-track-hidden", ""] as const]
      : []),
    ...Object.entries(muteAttributes(clip, mix, {})).flatMap(([name, on]) =>
      on ? [[name, ""] as const] : [],
    ),
    ...(clip.mediaStart
      ? [
          [
            "data-media-start",
            String(canonicalSeconds(clip.mediaStart)),
          ] as const,
        ]
      : []),
    ...(clip.volume !== null
      ? [["data-volume", String(clip.volume)] as const]
      : []),
    ...(clip.authoredAudioGroupId
      ? [["data-audio-group", clip.authoredAudioGroupId] as const]
      : []),
    ...(
      [
        ["fadeIn", "data-fade-in"],
        ["fadeOut", "data-fade-out"],
      ] as const
    ).flatMap(([field, attribute]) =>
      clip[field]
        ? [[attribute, String(toSeconds(clip[field], fps))] as const]
        : [],
    ),
    ...(clip.label !== null
      ? [["data-timeline-label", clip.label] as const]
      : []),
    ...(clip.kind === "video"
      ? [
          input.muted
            ? (["muted", null] as const)
            : (["data-has-audio", String(clip.hasAudio)] as const),
        ]
      : []),
    ...transitions.filter(([, value]) => value !== null),
  ];
  const text = attributeMarkup(attributes);
  const tag =
    clip.kind === "image"
      ? "img"
      : isAudioKind(clip.kind)
        ? "audio"
        : clip.kind;
  return tag === "img" ? `<img${text}>` : `<${tag}${text}></${tag}>`;
}

/** New markup with the settings later commands in the same edit gave its clip. */
function withClipSettings(
  markup: string,
  clip: Clip,
  fps: Fps,
  normalizeTracks: boolean,
  mix: TrackMix,
): string {
  const element = parseElements(markup).roots[0]!;
  const after = elementClip(clip, fps);
  const unset: Clip = {
    ...after,
    mediaStart: after.mediaStart === null ? null : 0,
    playbackRate: 1,
    speedSpan: undefined,
    x: 0,
    y: 0,
    ...readClipStyle(element.attrs.style),
    style: readElementStyle(element.attrs.style),
    keyframes: null,
    region: null,
    volume: null,
    fadeIn: 0,
    fadeOut: 0,
    automation: null,
    grade: null,
    background: null,
    fx: [],
    carve: null,
    link: null,
  };
  return rewriteAttributes(
    markup,
    element,
    clip.id,
    clipChanges(unset, after, element, fps, normalizeTracks, mix).filter(
      ([name]) => name === "style" || element.attrs[name] === undefined,
    ),
  );
}

/** CSS strings must also keep a composition id from closing the HTML style element. */
function cssString(value: string): string {
  return `"${value.replace(/[\0-\x1f\x7f"\\<]/g, (character) => `\\${character.charCodeAt(0).toString(16)} `)}"`;
}

function stylesheetLocation(roots: SourceElement[], scope: CompositionScope) {
  const live = [...descendants(roots)];
  const template = sceneTemplate(live, scope);
  const head = template
    ? undefined
    : live.find((element) => element.tag === "head");
  const html = live.find((element) => element.tag === "html");
  return {
    at:
      template?.openEnd ??
      head?.openEnd ??
      html?.openEnd ??
      roots[0]?.start ??
      0,
    // HyperFrames' preview bundler finds no body content in a scene with a <style> between <html>
    // and <body> but no head, then skips inlining it.
    needsHead:
      !template && !head && (scope === "document" || html !== undefined),
  };
}

/** Scene styles are hoisted after entry styles, so their shared layer must be declared first. */
export function declareTrackLayer(html: string): string {
  const { roots } = parseElements(html);
  const { at, needsHead } = stylesheetLocation(roots, "document");
  const elements = [...descendants(roots, true)];
  const first = elements.find(
    (element) => element.start === at && element.tag === "style",
  );
  if (
    first &&
    (first.attrs["data-cutroom-track-layer"] !== undefined ||
      first.attrs["data-cutroom-track-stacking"] !== undefined)
  )
    return html;
  const text = `<style data-cutroom-track-layer>@layer cutroom-tracks;</style>`;
  return applyEdits(html, [
    ...elements
      .filter(
        (element) =>
          element.tag === "style" &&
          element.attrs["data-cutroom-track-layer"] !== undefined,
      )
      .map((element) => ({ start: element.start, end: element.end, text: "" })),
    {
      start: at,
      end: at,
      text: needsHead ? `<head>${text}</head>\n` : `${text}\n`,
    },
  ]);
}

/** Cutroom's default stacking order for one composition's picture tracks. */
export function trackStackingStyle(
  compositionId: string,
  tracks: Iterable<number>,
) {
  const scope = `[data-composition-id=${cssString(compositionId)}]`;
  const nested = `${scope} :is([data-start],[data-composition-id],[data-composition-src]) *`;
  const rules = [...new Set(tracks)]
    .sort((a, b) => a - b)
    .map(
      (index) =>
        `:where(${scope} [data-start][data-track-index="${index}"]:not(audio):not(${nested})){z-index:${index}}`,
    )
    .join("");
  return `<style data-cutroom-track-stacking="${escapeAttribute(compositionId)}">@layer cutroom-tracks{${rules}}</style>`;
}

export function sourceStackingEdits(html: string, scope: CompositionScope) {
  if (!html.includes("data-cutroom-track-stacking")) return [];
  const { all, styles } = compositionMarkup(html, scope);
  if (!all.some(({ attrs }) => attrs["data-composition-id"] !== undefined))
    return [];
  const root = compositionRoot(all, scope);
  const id = root.attrs["data-composition-id"]!;
  const tracks = new Set<number>();
  for (const { tag, attrs } of topLevelElements(root)) {
    if (tag === "audio" || attrs["data-start"] === undefined) continue;
    const { trackIndex } = readClipTiming({
      getAttribute: (name) => attrs[name] ?? null,
    });
    tracks.add(trackIndex);
  }
  const text = trackStackingStyle(id, tracks);
  return styles.flatMap(({ attrs, start, end }) => {
    if (attrs["data-cutroom-track-stacking"] !== id) return [];
    const block = html.slice(start, end);
    if (block === text) return [];
    const previous = new Set(
      Array.from(block.matchAll(/\{z-index:(\d+)\}/g), (match) =>
        Number(match[1]),
      ),
    );
    if (block !== trackStackingStyle(id, previous)) return [];
    return [
      {
        start,
        end,
        text,
        missing: [...tracks]
          .filter((track) => !previous.has(track))
          .sort((a, b) => a - b),
        unused: [...previous].filter((track) => !tracks.has(track)),
      },
    ];
  });
}

/** Owns the defaults' scope and cascade order. */
function stackingEdits(
  parsed: ParsedComposition,
  after: Timeline,
  previous: ReadonlyMap<string, Clip>,
): Edit[] | null {
  const { html, root } = parsed;
  const compositionId = root.attrs["data-composition-id"]!;
  const allStyles =
    parsedMarkups.get(parsed)?.allStyles ??
    [...descendants(parsed.roots, true)].filter(
      (element) => element.tag === "style",
    );
  const blocks = allStyles.filter(
    (element) => element.attrs["data-cutroom-track-stacking"] === compositionId,
  );
  const placed = after.clips.some((clip) => {
    if (isAudioKind(clip.kind)) return false;
    const prior = previous.get(clip.id);
    return (
      prior === undefined ||
      prior.track !== clip.track ||
      prior.start !== clip.start ||
      prior.duration !== clip.duration
    );
  });
  const lookAt = (timeline: Timeline) =>
    timeline.look ? lookTrack(timeline) : null;
  const look = lookAt(after);
  if (!blocks.length && !placed && look === lookAt(parsed.timeline))
    return null;

  const text = trackStackingStyle(compositionId, [
    ...after.clips
      .filter((clip) => !isAudioKind(clip.kind))
      .map((clip) => clip.track),
    ...(look === null ? [] : [look]),
  ]);
  const { at, needsHead } = stylesheetLocation(parsed.roots, parsed.scope);
  if (blocks.length === 1 && blocks[0]!.start === at && !needsHead)
    return html.slice(at, blocks[0]!.end) === text
      ? []
      : [{ start: at, end: blocks[0]!.end, text }];
  const removed = blocks.map((block) => ({
    start: block.start,
    end: block.end,
    text: "",
  }));
  if (!needsHead)
    return [...removed, { start: at, end: at, text: `${text}\n` }];
  // Browsers already read what sits before <body> as head content, such as the stylesheets an
  // earlier build wrote there, so the new head closes at <body> and keeps them in order.
  const body = parsed.roots
    .find((element) => element.tag === "html")
    ?.children.find((element) => element.tag === "body");
  if (!body || body.start === at)
    return [...removed, { start: at, end: at, text: `<head>${text}</head>\n` }];
  return [
    ...removed,
    { start: at, end: at, text: `<head>${text}` },
    { start: body.start, end: body.start, text: "</head>" },
  ];
}

/**
 * Keeps the title stylesheet current in a composition that has titles: written with the first
 * title, replaced when it differs from this version or the fonts in use, and otherwise left byte
 * for byte.
 */
/**
 * Keeps one Cutroom stylesheet block current: rewritten when stale, deduplicated, and added after
 * the stacking block, which must stay first at its location. Unused blocks are left in place.
 */
function managedStyleEdits(
  parsed: ParsedComposition,
  styles: readonly SourceElement[],
  attribute: string,
  style: string | null,
  /** Remove the block once nothing uses it, for a block whose rules follow the clips. */
  removeUnused = false,
  getLocation?: () => ReturnType<typeof stylesheetLocation>,
): Edit[] {
  if (style === null && !removeUnused) return [];
  const [block, ...extra] = styles.filter(
    (element) => element.attrs[attribute] !== undefined,
  );
  const removed = extra.map(({ start, end }) => ({ start, end, text: "" }));
  if (style === null)
    return block
      ? [
          {
            start: block.start,
            // With the line break written after it.
            end: block.end + (parsed.html[block.end] === "\n" ? 1 : 0),
            text: "",
          },
          ...removed,
        ]
      : removed;
  if (block)
    return parsed.html.slice(block.start, block.end) === style
      ? removed
      : [{ start: block.start, end: block.end, text: style }, ...removed];
  const stacking = styles.find(
    (element) => element.attrs["data-cutroom-track-stacking"] !== undefined,
  );
  if (stacking)
    return [{ start: stacking.end, end: stacking.end, text: `\n${style}` }];
  const { at, needsHead } = getLocation
    ? getLocation()
    : stylesheetLocation(parsed.roots, parsed.scope);
  // A document without a head gets the block beside its root instead of a second implied head.
  const start = needsHead ? parsed.root.start : at;
  return [{ start, end: start, text: `${style}\n` }];
}

/** The authored clip after which a new piece or still is inserted. */
function sourceAnchor(
  origin: ClipOrigin,
  origins: ReadonlyMap<string, ClipOrigin>,
) {
  if ("copyOf" in origin) return origin.copyOf;
  if (!("freeze" in origin)) return;
  const video = origins.get(origin.freeze.clipId);
  return video && "copyOf" in video ? video.copyOf : origin.freeze.clipId;
}

/**
 * Which edges of a dissolve draw under their partner. The clip later in the document is drawn on
 * top and fades; new clips go after every existing one, and a piece right after its source clip.
 */
function dissolveLayers(
  parsed: ParsedComposition,
  after: Timeline,
  origins: ReadonlyMap<string, ClipOrigin>,
) {
  const position = (id: string): number => {
    const element = parsed.elements.get(id);
    if (element) return element.start;
    const origin = origins.get(id);
    const anchor = origin && sourceAnchor(origin, origins);
    const source = anchor ? parsed.elements.get(anchor) : undefined;
    return source ? source.start + 0.5 : Infinity;
  };
  const above = (a: Clip, b: Clip) =>
    position(a.id) - position(b.id) || a.start - b.start;
  const under = new Map<string, { in: boolean; out: boolean }>();
  const flag = (id: string, edge: "in" | "out") =>
    under.set(id, { in: false, out: false, ...under.get(id), [edge]: true });
  const outgoingByCut = new Map<string, Clip>();
  for (let i = 0; i < after.clips.length; i++) {
    const clip = after.clips[i]!;
    if (!clip.transitionOut) continue;
    const cut = `${clip.track}:${clipEnd(clip)}`;
    if (!outgoingByCut.has(cut)) outgoingByCut.set(cut, clip);
  }
  if (outgoingByCut.size) {
    for (let i = 0; i < after.clips.length; i++) {
      const incoming = after.clips[i]!;
      if (incoming.transitionIn?.kind !== "dissolve") continue;
      const outgoing = outgoingByCut.get(`${incoming.track}:${incoming.start}`);
      if (!outgoing) continue;
      if (above(incoming, outgoing) > 0) flag(outgoing.id, "out");
      else flag(incoming.id, "in");
    }
  }
  const NO_UNDER = { in: false, out: false };
  return (id: string) => under.get(id) ?? NO_UNDER;
}

/** The transition attributes an element needs, as changes from what it has. */
function transitionChanges(
  attrs: SourceElement["attrs"],
  clip: Clip,
  under: { in: boolean; out: boolean },
  fps: Fps,
): AttributeChange[] {
  return [
    ...transitionAttributes(
      "in",
      clip.transitionIn,
      under.in,
      fps,
      clip.pictureFadeIn,
    ),
    ...transitionAttributes(
      "out",
      clip.transitionOut,
      under.out,
      fps,
      clip.pictureFadeOut,
    ),
  ].filter(([name, value]) => (attrs[name] ?? null) !== value);
}

/** The stylesheet that draws these clips' keyframes, or null when none needs it. */
export function clipKeyframeStyle(clips: readonly Clip[], fps: Fps) {
  const drawn = clips.flatMap((clip) => {
    if (!clip.keyframes && !clip.style.shadow) return [];
    return {
      id: clip.id,
      [KEYFRAMES_ATTRIBUTE]: keyframesAttribute(
        elementClip(clip, fps).keyframes,
        fps,
      ),
      style: writeClipStyle(undefined, clipStyle(clip)),
      "data-transition-in": clip.transitionIn?.kind,
      "data-transition-out": clip.transitionOut?.kind,
    };
  });
  return keyframeStyle(
    drawn.flatMap((attrs) => attrs[KEYFRAMES_ATTRIBUTE] ?? []),
    fps,
    croppedShadows(drawn),
  );
}

/** The edits that write the stylesheets Cutroom generates from a timeline, as this build writes them. */
function generatedStyleEdits(
  parsed: ParsedComposition,
  timeline: Timeline,
  regions: ReturnType<typeof regionStyle>,
): Edit[] {
  const { clips, fps } = timeline;
  const markup = parsedMarkups.get(parsed);
  const styles =
    markup?.styles ??
    scopeElements(parsed.roots, parsed.scope).filter(
      (element) => element.tag === "style",
    );
  let location: ReturnType<typeof stylesheetLocation> | undefined;
  const getLocation = () =>
    (location ??= stylesheetLocation(parsed.roots, parsed.scope));
  let hasTransition = false;
  const titles: Title[] = [];
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    if (clip.title) titles.push(clip.title);
    if (
      clip.transitionIn ||
      clip.transitionOut ||
      clip.pictureFadeIn ||
      clip.pictureFadeOut
    )
      hasTransition = true;
  }
  const edits: Edit[] = [];
  if (titles.length)
    edits.push(
      ...managedStyleEdits(
        parsed,
        styles,
        "data-cutroom-titles",
        titleStyle(
          titles.flatMap(({ font }) => font ?? []),
          declaredFontsOf(
            markup ?? compositionMarkup(parsed.html, parsed.scope),
          ),
          titles,
        ),
        false,
        getLocation,
      ),
    );
  edits.push(
    ...managedStyleEdits(
      parsed,
      styles,
      TRANSITION_STYLE_ATTRIBUTE,
      hasTransition ? transitionStyle() : null,
      true,
      getLocation,
    ),
    ...managedStyleEdits(
      parsed,
      styles,
      KEYFRAME_STYLE_ATTRIBUTE,
      clipKeyframeStyle(clips, fps),
      true,
      getLocation,
    ),
    ...managedStyleEdits(
      parsed,
      styles,
      REGION_STYLE_ATTRIBUTE,
      regions &&
        `<style ${REGION_STYLE_ATTRIBUTE}="1">\n${regions.css}\n</style>`,
      true,
      getLocation,
    ),
  );
  return edits;
}

export function existingStyleEdits(parsed: ParsedComposition) {
  const size = compositionSize(parsed.root);
  return generatedStyleEdits(
    parsed,
    storedTimeline(parsed.timeline, size),
    regionStyle(parsed.timeline, size),
  ).filter(({ start, end }) => start !== end);
}

export function refreshSourceStyles(
  html: string,
  scope: CompositionScope,
  styles: Edit[] = [],
) {
  const edits = [...styles, ...sourceStackingEdits(html, scope)];
  return edits.length ? applyEdits(html, edits) : null;
}

/**
 * The source with each generated stylesheet it has rewritten as this build writes it for the
 * document's own timeline, or null when every one already matches. A file saved by an earlier
 * build keeps its old sheets until something rewrites them, and the preview, the footage pipeline
 * and the export only trust a sheet this build would write. On read only the sheet text changes,
 * and the style of a clip whose crop cut its shadow off.
 */
export function refreshGeneratedStyles(parsed: ParsedComposition) {
  const uncut = parsed.timeline.clips.flatMap((clip) => {
    const element = parsed.elements.get(clip.id);
    const style = element && uncutShadow(element.attrs.style);
    return style
      ? openingTagEdits(parsed.html, element, clip.id, [["style", style]])
      : [];
  });
  const size = compositionSize(parsed.root);
  const styles = generatedStyleEdits(
    parsed,
    storedTimeline(parsed.timeline, size),
    regionStyle(parsed.timeline, size),
  ).filter(
    ({ start, end, text }) =>
      text &&
      (start !== end ||
        (uncut.length && text.includes(`<style ${KEYFRAME_STYLE_ATTRIBUTE}=`))),
  );
  return refreshSourceStyles(parsed.html, parsed.scope, [...styles, ...uncut]);
}

/**
 * Turns an applied timeline into minimal source edits: changed attributes, removed elements, and
 * new clips. Anonymous clips the edit touches or renumbers get their stand-in id written, so the
 * result reads back with the same ids.
 */
/**
 * Whether each clip that names no length, kept or copied, keeps none in the source: only where
 * HyperFrames would end it exactly where the editor does. The rest get their length written.
 * Without a root length such a clip ends where the clips with one end, so writing one length can
 * move that end for the others; this settles once no more need writing.
 */
function implicitLengths(
  parsed: ParsedComposition,
  after: Timeline,
  origins: ReadonlyMap<string, ClipOrigin>,
  clipboards: ReadonlyMap<string, ParsedComposition>,
): Map<string, boolean> {
  let hasClipboardLengthless = false;
  if (clipboards.size) {
    for (const board of clipboards.values()) {
      if (board.lengthless.size) {
        hasClipboardLengthless = true;
        break;
      }
    }
  }
  if (!parsed.lengthless.size && !hasClipboardLengthless) return new Map();
  const { fps } = after;
  const lengthless = after.clips.filter((clip) => {
    const origin = origins.get(clip.id);
    if (!origin) return parsed.lengthless.has(clip.id);
    if ("copyOf" in origin) return parsed.lengthless.has(origin.copyOf);
    return (
      "clipboardId" in origin &&
      clipboards.get(origin.clipboardId)!.lengthless.has(origin.clipId)
    );
  });
  if (!lengthless.length) return new Map();
  const ids = new Set(lengthless.map((clip) => clip.id));
  const window = (clip: Clip) => {
    const { start, duration } = elementClip(clip, fps);
    return { start, end: start + duration };
  };
  // The root keeps naming a length, unless the edit leaves it at none, which reads as unnamed.
  const rootEnd =
    parsed.rootDurationAuthored && after.duration > 0 ? after.duration : null;
  let clipsEnd: number | null = null;
  for (const clip of after.clips)
    if (!ids.has(clip.id)) clipsEnd = Math.max(clipsEnd ?? 0, window(clip).end);
  const kept = new Map(lengthless.map((clip) => [clip.id, true]));
  for (let settled = false; !settled;) {
    settled = true;
    for (const clip of lengthless) {
      if (!kept.get(clip.id)) continue;
      const { start, end } = window(clip);
      const tag = isAudioKind(clip.kind) ? "audio" : clip.kind;
      const shown =
        lengthlessEnd(rootEnd, clipsEnd, tag) ??
        start + toFrames(DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS, fps);
      if (shown === end) continue;
      kept.set(clip.id, false);
      clipsEnd = Math.max(clipsEnd ?? 0, end);
      settled = false;
    }
  }
  return kept;
}

/**
 * Clips whose start refers to a clip that names no length, which HyperFrames resolves from where
 * that clip starts. When the edit moves it, writes its length or removes it, they take their
 * start as a time instead, so they stay where the editor puts them.
 */
function startsAfterRetimed(
  parsed: ParsedComposition,
  after: Timeline,
  implicit: ReadonlyMap<string, boolean>,
): Set<string> {
  if (!parsed.lengthless.size) return new Set();
  const next = new Map(after.clips.map((clip) => [clip.id, clip]));
  const previous = new Map(
    parsed.timeline.clips.map((clip) => [clip.id, clip]),
  );
  const startOf = (clip: Clip, fps: Fps) => elementClip(clip, fps).start;
  const retimed = (id: string) => {
    const clip = next.get(id);
    return (
      parsed.lengthless.has(id) &&
      (!clip ||
        !implicit.get(id) ||
        startOf(clip, after.fps) !==
          startOf(previous.get(id)!, parsed.timeline.fps))
    );
  };
  return new Set(
    [...parsed.elements].flatMap(([id, element]) => {
      const start = readClipTiming({
        getAttribute: (name) => element.attrs[name] ?? null,
      }).startExpression;
      return next.has(id) && start?.kind === "reference" && retimed(start.refId)
        ? [id]
        : [];
    }),
  );
}

const HF_EXCLUDED_TAGS = new Set([
  "script",
  "style",
  "template",
  "meta",
  "link",
  "noscript",
  "base",
]);

function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function toHfId(hash: number): string {
  const encoded = (hash >>> 0).toString(36);
  const four =
    encoded.length >= 4 ? encoded.slice(-4) : encoded.padStart(4, "0");
  return `hf-${four}`;
}

function ownTextOf(element: SourceElement): string {
  let text = "";
  for (let i = 0; i < element.nodes.length; i++) {
    const node = element.nodes[i]!;
    if (defaultTreeAdapter.isTextNode(node)) text += node.value;
  }
  return text.trim();
}

function mintElementHfId(
  tag: string,
  attrs: Readonly<Record<string, string>>,
  ownText: string,
  assigned: Set<string>,
): string {
  const pairs: string[] = [];
  for (const [name, value] of Object.entries(attrs)) {
    const lower = name.toLowerCase();
    if (!lower.startsWith("data-hf-")) pairs.push(`${lower}\x00${value}`);
  }
  pairs.sort();
  const key = `${tag.toLowerCase()}|${pairs.join("\x01")}|${ownText}`;
  let id = toHfId(fnv1a32(key));
  let dup = 0;
  while (assigned.has(id)) {
    dup += 1;
    if (dup > 10000) {
      id = `hf-${(fnv1a32(key) >>> 0).toString(36)}-${dup}`;
      break;
    }
    id = toHfId(fnv1a32(`${key}#${dup}`));
  }
  assigned.add(id);
  return id;
}

function applyAttributeChangesToRecord(
  attrs: Readonly<Record<string, string>>,
  changes: readonly AttributeChange[],
): Record<string, string> {
  const next: Record<string, string> = { ...attrs };
  for (let i = 0; i < changes.length; i++) {
    const [name, value] = changes[i]!;
    if (value === null) delete next[name];
    else next[name] = value;
  }
  return next;
}

function readHfIds(html: string, scope: CompositionScope) {
  return new Map(
    scopeElements(parseElements(ensureHfIds(html)).roots, scope).flatMap(
      ({ attrs }) =>
        attrs.id && attrs["data-hf-id"]
          ? [[attrs.id, attrs["data-hf-id"]] as const]
          : [],
    ),
  );
}

/** Compute the IDs before a clip joins its audio group. Fall back to readHfIds for unsupported markup. */
function mintJoiningHfIds(
  parsed: ParsedComposition,
  editedAttrs: ReadonlyMap<SourceElement, Record<string, string>> = new Map(),
  removedElements: ReadonlySet<SourceElement> = new Set(),
  insertedAtRootStart: readonly SourceElement[] = [],
  insertedAfter: ReadonlyMap<
    SourceElement,
    readonly SourceElement[]
  > = new Map(),
  editedTextCount = 0,
): Map<string, string> | null {
  if (
    parsed.scope !== "document" ||
    editedTextCount > 0 ||
    parsed.html.includes("\r") ||
    ownTextOf(parsed.root) !== ""
  )
    return null;
  for (const attrs of editedAttrs.values()) {
    for (const value of Object.values(attrs)) {
      if (value.includes("\r")) return null;
    }
  }
  const fragment = !/^(?:<!doctype|<html[\s>/])/i.test(
    parsed.html.replace(/^(?:\s|<!--(?:>|->|[\s\S]*?-->))*/, ""),
  );
  let bodyChildren: readonly SourceElement[];
  if (fragment) {
    bodyChildren = parsed.roots;
  } else {
    const htmlElement = parsed.roots.find((el) => el.tag === "html");
    const bodyElement = htmlElement?.children.find((el) => el.tag === "body");
    if (!bodyElement) return null;
    bodyChildren = bodyElement.children;
  }

  const ordered: {
    element: SourceElement;
    attrs: Readonly<Record<string, string>>;
  }[] = [];
  let visitedAfterBuckets = 0;
  let visitedRoot = false;
  let aborted = false;

  const visitList = (list: readonly SourceElement[], isInserted = false) => {
    for (let i = 0; i < list.length; i++) {
      if (aborted) return;
      const element = list[i]!;
      const isRemoved = !isInserted && removedElements.has(element);
      if (!isRemoved) {
        if (element.tag === "template") {
          const attrs = editedAttrs.get(element) ?? element.attrs;
          if (
            attrs["data-composition-id"] !== undefined ||
            element.content.some(
              (child) => child.attrs["data-composition-id"] !== undefined,
            )
          ) {
            aborted = true;
            return;
          }
        } else {
          const attrs =
            (!isInserted && editedAttrs.get(element)) || element.attrs;
          ordered.push({ element, attrs });
          if (!isInserted && element === parsed.root) {
            visitedRoot = true;
            if (insertedAtRootStart.length)
              visitList(insertedAtRootStart, true);
          }
          if (element.children.length) visitList(element.children, isInserted);
        }
      }
      if (!isInserted) {
        const afterList = insertedAfter.get(element);
        if (afterList) {
          visitedAfterBuckets++;
          visitList(afterList, true);
        }
      }
    }
  };

  visitList(bodyChildren);
  if (
    aborted ||
    visitedAfterBuckets !== insertedAfter.size ||
    (insertedAtRootStart.length > 0 && !visitedRoot)
  )
    return null;

  const assigned = new Set<string>();
  for (let i = 0; i < ordered.length; i++) {
    const existing = ordered[i]!.attrs["data-hf-id"];
    if (existing) assigned.add(existing);
  }
  const identities = new Map<string, string>();
  for (let i = 0; i < ordered.length; i++) {
    const { element, attrs } = ordered[i]!;
    if (HF_EXCLUDED_TAGS.has(element.tag)) continue;
    const existing = attrs["data-hf-id"];
    if (existing) {
      if (attrs.id) identities.set(attrs.id, existing);
      continue;
    }
    const minted = mintElementHfId(
      element.tag,
      attrs,
      ownTextOf(element),
      assigned,
    );
    if (attrs.id) identities.set(attrs.id, minted);
  }
  return identities;
}

const hasAnyTransitionAttr = (attrs: Readonly<Record<string, string>>) =>
  attrs["data-transition-in"] !== undefined ||
  attrs["data-transition-in-duration"] !== undefined ||
  attrs["data-transition-in-align"] !== undefined ||
  attrs["data-transition-in-under"] !== undefined ||
  attrs["data-transition-out"] !== undefined ||
  attrs["data-transition-out-duration"] !== undefined ||
  attrs["data-transition-out-align"] !== undefined ||
  attrs["data-transition-out-under"] !== undefined;

function patchElementTagMarkup(
  markup: string,
  changes: readonly AttributeChange[],
): string {
  if (!changes.length) return markup;
  const [span] = scanHtmlOpeningTags(markup);
  if (!span || !span.closed) return markup;
  return applyEdits(markup, attributeEdits(span, markup, changes));
}

export function patchComposition(
  parsed: ParsedComposition,
  edited: Timeline,
  origins: ReadonlyMap<string, ClipOrigin>,
  clipboards: ReadonlyMap<string, ParsedComposition> = new Map(),
  /** The compositions new hosts play, by `src`. */
  hosted: ReadonlyMap<string, HostedComposition> = new Map(),
  /** Export-colour stills by their authored preview `src`. */
  freezeExports: ReadonlyMap<string, string> = new Map(),
  format?: ProjectFormat,
  /** The media facts the caller reads the written source back with, so the two reads share one projection. */
  _readBack?: Pick<ProjectionOptions, "silentMedia" | "mediaFiles">,
  /** How many seconds each clip's content moved, new pieces from what they were cut or copied from. */
  shifts: ReadonlyMap<string, number> = new Map(),
  /** The page's animation starts that move with their clips. */
  animation: MovedAnimation["edits"] = [],
): string {
  const { html } = parsed;
  for (const c of edited.clips)
    if (
      c.sceneSteps &&
      (c.keyframes?.position || c.keyframes?.scale || c.keyframes?.crop)
    )
      throw new TimelineError(
        "unsupported",
        "This layout needs video without animated geometry.",
      );
  const before = storedTimeline(parsed.timeline, compositionSize(parsed.root));
  const after = storedTimeline(edited, format ?? compositionSize(parsed.root));
  const { fps } = after;
  const rewriteTiming = fps !== before.fps;
  const hostedComposition = (src: string) => {
    const found = hosted.get(src);
    if (!found) throw new Error(`No composition was read for ${src}.`);
    return found;
  };
  const previous = new Map<string, Clip>();
  for (let i = 0; i < before.clips.length; i++) {
    const clip = before.clips[i]!;
    previous.set(clip.id, clip);
  }
  const current = new Map<string, Clip>();
  const newClips: Clip[] = [];
  for (let i = 0; i < after.clips.length; i++) {
    const clip = after.clips[i]!;
    current.set(clip.id, clip);
    if (!previous.has(clip.id)) newClips.push(clip);
  }
  const templates = new Set<string>();
  if (parsed.anonymous.size && origins.size) {
    for (const origin of origins.values())
      if ("copyOf" in origin) templates.add(origin.copyOf);
  }
  let firstRemovedAnonymous = Infinity;
  if (parsed.anonymous.size) {
    for (let i = 0; i < before.clips.length; i++) {
      const clip = before.clips[i]!;
      if (parsed.anonymous.has(clip.id) && !current.has(clip.id)) {
        const start = parsed.elements.get(clip.id)!.start;
        if (start < firstRemovedAnonymous) firstRemovedAnonymous = start;
      }
    }
  }
  const stacking = stackingEdits(parsed, after, previous);
  const mix = trackMix(after);
  const hasRegionClip = after.clips.some((clip) => clip.region !== null);
  const regions = hasRegionClip
    ? regionStyle(after, format ?? compositionSize(parsed.root))
    : null;
  const edits: Edit[] = [
    ...(stacking ?? []),
    ...generatedStyleEdits(parsed, after, regions),
  ];
  const regionClips = regions ? new Set(regions.clips) : null;
  let taken: Set<string> | undefined;
  const sourceGroups = new Map<string, string>();
  if (after.sourceGrades) {
    for (const src of Object.keys(after.sourceGrades)) {
      const existing = parsed.sourceGradeGroups.get(src)?.attrs.id;
      if (existing) {
        sourceGroups.set(src, existing);
        continue;
      }
      taken ??= new Set([...parsed.ids, ...current.keys()]);
      const name = src
        .split("/")
        .at(-1)!
        .replace(/\.[^.]*$/, "")
        .replace(/[^\w-]+/g, "-");
      let id = `grade-${name}`;
      for (let n = 2; taken.has(id); n++) id = `grade-${name}-${n}`;
      taken.add(id);
      sourceGroups.set(src, id);
    }
  }
  const cutroomGroups =
    parsed.sourceGradeGroups.size || sourceGroups.size
      ? new Set([
          ...[...parsed.sourceGradeGroups.values()].map(
            ({ attrs }) => attrs.id,
          ),
          ...sourceGroups.values(),
        ])
      : null;
  /** The colour group a clip's element joins: its file's, unless an authored group holds it. */
  const colorGroupOf = (clip: Clip, currentGroup: string | undefined) =>
    (clip.kind !== "video" && clip.kind !== "image") ||
    clip.sourceRestrictions?.grade ||
    (currentGroup !== undefined && !cutroomGroups?.has(currentGroup))
      ? currentGroup
      : (clip.src !== null && sourceGroups.get(clip.src)) || undefined;
  const under = dissolveLayers(parsed, after, origins);
  const implicit = implicitLengths(parsed, after, origins, clipboards);
  const restarts = startsAfterRetimed(parsed, after, implicit);

  const existingManagedGroups = managedAudioGroups(parsed.root);
  const persistTrackMix =
    after.tracks.some((track) => track.volume !== 1 || track.fx.length) ||
    existingManagedGroups.length > 0;
  const existingManagedGroupIds = new Set<string>();
  for (let i = 0; i < existingManagedGroups.length; i++) {
    const id = existingManagedGroups[i]!.attrs.id;
    if (id) existingManagedGroupIds.add(id);
  }
  const memberships = new Map<number, string>();
  const insertedManagedGroups: string[] = [];
  const trackMixGroupEdits: Edit[] = [];

  if (persistTrackMix) {
    const audioVideoTracks = new Set<number>();
    for (let i = 0; i < after.clips.length; i++) {
      const clip = after.clips[i]!;
      if (clip.hasAudio) audioVideoTracks.add(clip.track);
    }
    let usedIds: Set<string> | undefined;
    const ensureUsedIds = () => {
      if (usedIds) return usedIds;
      usedIds = new Set(parsed.ids);
      for (let i = 0; i < before.clips.length; i++) {
        const clip = before.clips[i]!;
        if (current.has(clip.id)) continue;
        const el = parsed.elements.get(clip.id)!;
        const removed: SourceElement[] = [];
        collectDescendants([el], removed, true);
        for (let j = 0; j < removed.length; j++)
          if (removed[j]!.attrs.id) usedIds.delete(removed[j]!.attrs.id!);
      }
      for (const [src, el] of parsed.sourceGradeGroups)
        if (!after.sourceGrades?.[src] && el.attrs.id)
          usedIds.delete(el.attrs.id);
      if (!after.look && before.look && parsed.lookElement?.attrs.id)
        usedIds.delete(parsed.lookElement.attrs.id);
      if (before.authoredAudioGroups?.length) {
        const nextGroupIds = new Set(
          (after.authoredAudioGroups ?? []).map(({ id }) => id),
        );
        for (const group of before.authoredAudioGroups)
          if (!nextGroupIds.has(group.id)) usedIds.delete(group.id);
      }
      for (let i = 0; i < after.clips.length; i++) {
        const clip = after.clips[i]!;
        usedIds.add(clip.id);
        if (clip.authoredAudioGroupId) usedIds.add(clip.authoredAudioGroupId);
      }
      for (const id of sourceGroups.values()) usedIds.add(id);
      if (after.look && !parsed.lookElement) usedIds.add(LOOK_ID);
      for (const group of after.authoredAudioGroups ?? [])
        usedIds.add(group.id);
      return usedIds;
    };
    const tracksForMix = after.tracks.toSorted((a, b) => a.index - b.index);
    for (let i = 0; i < tracksForMix.length; i++) {
      const track = tracksForMix[i]!;
      if (track.kind !== "audio" && !audioVideoTracks.has(track.index))
        continue;
      const group = existingManagedGroups.find(
        (element) =>
          element.attrs["data-cutroom-track"] === String(track.index),
      );
      let id = group?.attrs.id;
      const chain = writeFxChain(track.fx, group?.attrs["data-fx-chain"]);
      if (!id) {
        const used = ensureUsedIds();
        const base = `cutroom-${parsed.root.attrs["data-composition-id"]}-track-${track.index}`;
        id = base;
        for (let suffix = 2; used.has(id); suffix++) id = `${base}-${suffix}`;
        used.add(id);
        insertedManagedGroups.push(
          `<hf-audio-group id="${escapeAttribute(id)}" data-cutroom-track="${track.index}" data-volume="${track.volume}"${chain ? ` data-fx-chain="${escapeAttribute(chain)}"` : ""}></hf-audio-group>`,
        );
      } else {
        trackMixGroupEdits.push(
          ...openingTagEdits(html, group!, id, [
            ["data-volume", String(track.volume)],
            ["data-fx-chain", chain],
          ]),
        );
      }
      memberships.set(track.index, id);
    }
    const keptGroupIds = new Set(memberships.values());
    for (let i = 0; i < existingManagedGroups.length; i++) {
      const group = existingManagedGroups[i]!;
      if (!keptGroupIds.has(group.attrs.id!))
        trackMixGroupEdits.push({
          start: group.start,
          end: group.end,
          text: "",
        });
    }
  }

  // Track Pass-1 changes when persistTrackMix is active so joining clips can mint exact hf-ids.
  let joining = false;
  let editedTextCount = 0;
  const editedAttrs = persistTrackMix
    ? new Map<SourceElement, Record<string, string>>()
    : null;
  const removedElements = persistTrackMix ? new Set<SourceElement>() : null;
  const insertedAtRootStart: string[] = [];
  const insertedAfterRaw = persistTrackMix
    ? new Map<SourceElement, string[]>()
    : null;
  const recordPass1Attrs = (
    element: SourceElement,
    changes: readonly AttributeChange[],
  ) => {
    if (!editedAttrs || !changes.length) return;
    editedAttrs.set(
      element,
      applyAttributeChangesToRecord(
        editedAttrs.get(element) ?? element.attrs,
        changes,
      ),
    );
  };
  const recordPass1Insert = (anchor: SourceElement | null, markup: string) => {
    if (!persistTrackMix) return;
    if (anchor === null) {
      insertedAtRootStart.push(markup);
    } else {
      const list = insertedAfterRaw!.get(anchor);
      if (list) list.push(markup);
      else insertedAfterRaw!.set(anchor, [markup]);
    }
  };

  interface PendingExistingTrackMix {
    clip: Clip;
    element: SourceElement;
    pass1Changes: AttributeChange[];
    wroteAnonId: boolean;
    audioGroupAfterPass1: string | undefined;
  }
  /** Seconds into a clip's content, as it stood before the edit, that it or a piece of it now starts. */
  const contentStart = (clip: Clip, template: Clip) =>
    toSeconds(clip.start, fps) -
    (shifts.get(clip.id) ?? 0) -
    (parseNumeric(parsed.elements.get(template.id)!.attrs["data-start"]) ??
      toSeconds(template.start, before.fps));
  const copies = new Map<string, Clip[]>();
  const firstShown = new Map<string, number>();
  for (const clip of newClips) {
    const origin = origins.get(clip.id);
    if (origin && "copyOf" in origin)
      copies.set(origin.copyOf, [...(copies.get(origin.copyOf) ?? []), clip]);
  }
  /**
   * Seconds of a clip's CSS animation that play before it or a piece of it starts. A clip that was
   * never cut starts its animation with whichever of them now shows its content first.
   */
  const playedBefore = (clip: Clip, template: Clip) => {
    const start = contentStart(clip, template);
    const { attrs } = parsed.elements.get(template.id)!;
    if (attrs[CUT_FROM_ATTRIBUTE] !== undefined) return start;
    let first = firstShown.get(template.id);
    if (first === undefined) {
      const own = current.get(template.id);
      first = Math.min(
        own ? contentStart(own, template) : 0,
        ...(copies.get(template.id) ?? []).map((copy) =>
          contentStart(copy, template),
        ),
      );
      firstShown.set(template.id, first);
    }
    return start - first;
  };
  const pendingExisting: PendingExistingTrackMix[] = [];
  const removedIds = new Set<string>();
  const normalizeTracks = stacking !== null;

  for (let i = 0; i < before.clips.length; i++) {
    const clip = before.clips[i]!;
    const element = parsed.elements.get(clip.id)!;
    const next = current.get(clip.id);
    if (next) {
      let changes: AttributeChange[] | null = null;
      let wroteAnonId = false;
      if (
        next === clip &&
        !rewriteTiming &&
        !restarts.has(clip.id) &&
        implicit.get(clip.id) !== false &&
        !(
          normalizeTracks &&
          !isAudioKind(clip.kind) &&
          element.attrs["data-track-index"] !== String(clip.track)
        ) &&
        !clip.transitionIn &&
        !clip.transitionOut &&
        !hasAnyTransitionAttr(element.attrs) &&
        colorGroupOf(clip, element.attrs[COLOR_GROUP_ATTRIBUTE]) ===
          element.attrs[COLOR_GROUP_ATTRIBUTE] &&
        !parsed.anonymous.has(clip.id)
      ) {
        const hasHidden = element.attrs["data-hidden"] !== undefined;
        const hasTrackHidden =
          element.attrs["data-cutroom-track-hidden"] !== undefined;
        const hidden = !clip.enabled || mixHides(mix, clip);
        const trackHidden = clip.enabled && mixHides(mix, clip);
        if (
          hasHidden === hidden &&
          hasTrackHidden === trackHidden &&
          Object.entries(muteAttributes(clip, mix, element.attrs)).every(
            ([name, wanted]) => (element.attrs[name] !== undefined) === wanted,
          )
        ) {
          if (!persistTrackMix) continue;
          const audioGroup = element.attrs["data-audio-group"];
          const targetGroup =
            (clip.hasAudio || clip.versionSilent) && !clip.authoredAudioGroupId
              ? memberships.get(clip.track)
              : undefined;
          const needsGroup =
            targetGroup !== undefined
              ? audioGroup !== targetGroup || /[&"'<>`]/.test(targetGroup)
              : !clip.hasAudio &&
                audioGroup !== undefined &&
                existingManagedGroupIds.has(audioGroup);
          const hasId = Boolean(element.attrs.id);
          const lacksHfId =
            (clip.hasAudio || clip.versionSilent) &&
            !clip.authoredAudioGroupId &&
            hasId &&
            !element.attrs["data-hf-id"];
          if (
            clip.hasAudio &&
            !clip.authoredAudioGroupId &&
            hasId &&
            !element.attrs["data-hf-id"] &&
            audioGroup !== targetGroup
          )
            joining = true;
          if (!needsGroup && !lacksHfId) continue;
          pendingExisting.push({
            clip,
            element,
            pass1Changes: [],
            wroteAnonId: false,
            audioGroupAfterPass1: audioGroup,
          });
          continue;
        }
      }
      changes = clipChanges(
        elementClip(clip, before.fps),
        elementClip(next, fps),
        element,
        fps,
        normalizeTracks,
        mix,
        rewriteTiming,
        next.transitionIn ? framesBefore(next.transitionIn) : 0,
        implicit.get(next.id),
        restarts.has(next.id),
      );
      if (
        clip.versions !== next.versions ||
        clip.versionIndex !== next.versionIndex ||
        clip.versionSilent !== next.versionSilent ||
        clip.src !== next.src
      )
        changes.push(
          ...versionChanges(clip, next, element.attrs, hostedComposition),
        );
      if (
        next.transitionIn ||
        next.transitionOut ||
        next.pictureFadeIn ||
        next.pictureFadeOut ||
        hasAnyTransitionAttr(element.attrs)
      )
        changes.push(
          ...transitionChanges(element.attrs, next, under(next.id), fps),
        );
      const colorGroup = colorGroupOf(
        next,
        element.attrs[COLOR_GROUP_ATTRIBUTE],
      );
      if (colorGroup !== element.attrs[COLOR_GROUP_ATTRIBUTE])
        changes.push([COLOR_GROUP_ATTRIBUTE, colorGroup ?? null]);
      if (
        parsed.anonymous.has(clip.id) &&
        (changes.length ||
          templates.has(clip.id) ||
          regionClips?.has(clip.id) ||
          element.start > firstRemovedAnonymous)
      ) {
        changes.push(["id", clip.id]);
        wroteAnonId = true;
      }
      if (
        (copies.has(clip.id) ||
          (element.attrs[CUT_FROM_ATTRIBUTE] !== undefined &&
            next.duration !== clip.duration)) &&
        next.playbackRate === clip.playbackRate &&
        !hasRamp(clip) &&
        !hasRamp(next)
      ) {
        const elapsed = playedBefore(next, clip);
        if (Math.abs(elapsed) > 1e-5) {
          if (element.attrs[CUT_FROM_ATTRIBUTE] === undefined)
            changes.push([CUT_FROM_ATTRIBUTE, clip.id]);
          for (const { element: moved, change } of cssCarriedOn(
            parsed.page,
            element,
            elapsed,
            applyAttributeChangesToRecord(element.attrs, changes).style,
          ))
            if (moved === element)
              changes = [
                ...changes.filter(([name]) => name !== change[0]),
                change,
              ];
            else edits.push(...openingTagEdits(html, moved, clip.id, [change]));
        }
      }
      if (next.text !== null && next.text !== clip.text) {
        edits.push(textEdit(parsed, element, next.text));
        editedTextCount++;
      }
      if (!persistTrackMix) {
        if (changes.length)
          edits.push(...openingTagEdits(html, element, clip.id, changes));
        continue;
      }
      recordPass1Attrs(element, changes);
      const audioGroupAfterPass1 =
        next.authoredAudioGroupId !== clip.authoredAudioGroupId
          ? next.authoredAudioGroupId
          : element.attrs["data-audio-group"];
      const hasIdInOutput = Boolean(element.attrs.id) || wroteAnonId;
      const targetGroup =
        (next.hasAudio || next.versionSilent) && !next.authoredAudioGroupId
          ? memberships.get(next.track)
          : undefined;
      if (
        next.hasAudio &&
        !next.authoredAudioGroupId &&
        hasIdInOutput &&
        !element.attrs["data-hf-id"] &&
        audioGroupAfterPass1 !== targetGroup
      )
        joining = true;
      const needsGroup =
        targetGroup !== undefined
          ? audioGroupAfterPass1 !== targetGroup || /[&"'<>`]/.test(targetGroup)
          : !next.hasAudio &&
            audioGroupAfterPass1 !== undefined &&
            existingManagedGroupIds.has(audioGroupAfterPass1);
      const needsTrackMixAnonId =
        targetGroup !== undefined &&
        parsed.anonymous.has(clip.id) &&
        !wroteAnonId;
      const lacksHfId =
        targetGroup !== undefined &&
        hasIdInOutput &&
        !element.attrs["data-hf-id"];
      if (changes.length || needsGroup || needsTrackMixAnonId || lacksHfId) {
        pendingExisting.push({
          clip: next,
          element,
          pass1Changes: changes,
          wroteAnonId,
          audioGroupAfterPass1,
        });
      }
      continue;
    }
    if (element.attrs.id) removedIds.add(element.attrs.id);
    removedElements?.add(element);
    // Removing an element on its own line also removes the line.
    const lineStart = html.lastIndexOf("\n", element.start - 1);
    const ownLine =
      lineStart >= 0 &&
      /^[\t ]*$/.test(html.slice(lineStart + 1, element.start));
    // An implied end tag leaves trailing whitespace inside the element; it stays in the source.
    edits.push({
      start: ownLine ? lineStart : element.start,
      end: Math.max(
        element.openEnd,
        leadingSpace(html, elementEnd(parsed, element, clip.id)),
      ),
      text: "",
    });
  }

  for (const [id, shift] of shifts) {
    const next = current.get(id);
    const clip = previous.get(id);
    // New words replace everything a text clip holds.
    if (!next || !clip || next.text !== clip.text) continue;
    for (const { element, changes } of innerTiming(
      parsed.elements.get(id)!,
      shift,
    ))
      edits.push(...openingTagEdits(html, element, id, changes));
  }

  const inserts = new Map<number, string[]>();
  const takenIds = new Set([
    ...parsed.ids,
    ...parsed.elements.keys(),
    ...after.clips.map(({ id }) => id),
  ]);
  let computedLastClip: [string, SourceElement] | undefined | null = null;
  const getLastClip = (): [string, SourceElement] | undefined => {
    if (computedLastClip !== null) return computedLastClip;
    let last: [string, SourceElement] | undefined;
    for (const entry of parsed.elements)
      if (!last || entry[1].start > last[1].start) last = entry;
    computedLastClip = last;
    return last;
  };

  interface PendingNewClip {
    at: number;
    insertIndex: number;
    prefix: string;
    markup: string;
    clip: Clip;
    audioGroupAfterPass1: string | undefined;
  }
  const pendingNewClips: PendingNewClip[] = [];
  const pieces: SplitPiece[] = [];

  const refuseNamed = (id: string) => {
    if (pageNames(parsed.page, id))
      throw new TimelineError(
        "unsupported",
        `The page's code already names ${id}. Give the new piece another ID.`,
      );
  };

  if (newClips.length > 1)
    newClips.sort((a, b) => a.start - b.start || a.track - b.track);
  for (let i = 0; i < newClips.length; i++) {
    const clip = newClips[i]!;
    if (parsed.ids.has(clip.id) && !removedIds.has(clip.id))
      throw new TimelineError(
        "duplicate_id",
        `Another element already has id ${clip.id}.`,
      );
    const origin = origins.get(clip.id);
    if (!origin) throw new Error(`Clip ${clip.id} has no origin.`);
    let at: number;
    let anchor: SourceElement | null;
    let prefix: string;
    let markup: string;
    let audioGroupAfterPass1: string | undefined;
    if ("freeze" in origin) {
      const { clipId } = origin.freeze;
      const videoOrigin = origins.get(clipId);
      const sourceId = sourceAnchor(origin, origins)!;
      const template = parsed.elements.get(sourceId);
      const snapshot =
        videoOrigin && "clipboardId" in videoOrigin
          ? clipboards
              .get(videoOrigin.clipboardId)
              ?.elements.get(videoOrigin.clipId)
          : undefined;
      const last = template ? ([sourceId, template] as const) : getLastClip();
      at = last ? elementEnd(parsed, last[1], last[0]) : parsed.root.openEnd;
      anchor = last ? last[1] : null;
      prefix = `\n${last ? indentOf(html, last[1].start) : ""}`;
      const attrs = template?.attrs ??
        snapshot?.attrs ?? { style: fittedMedia };
      markup = insertMarkup(
        elementClip(clip, fps),
        { src: clip.src!, muted: false },
        fps,
        mix,
        transitionChanges({}, clip, under(clip.id), fps),
        // A still keeps the grade its video showed as its own.
        clip.grade && !clip.gradeFrom
          ? {
              ...attrs,
              [GRADE_ATTRIBUTE]: writeClipGrade(clip, attrs[GRADE_ATTRIBUTE])!,
            }
          : attrs,
        freezeExports.get(clip.src!),
        colorGroupOf(clip, attrs[COLOR_GROUP_ATTRIBUTE]),
      );
      audioGroupAfterPass1 = clip.authoredAudioGroupId;
    } else if ("insert" in origin) {
      const last = getLastClip();
      at = last ? elementEnd(parsed, last[1], last[0]) : parsed.root.openEnd;
      anchor = last ? last[1] : null;
      prefix = `\n${last ? indentOf(html, last[1].start) : ""}`;
      const written =
        origin.insert.kind === "title"
          ? titleMarkup(clip, fps, mix)
          : origin.insert.kind === "adjustment"
            ? adjustmentMarkup(clip, fps, mix)
            : origin.insert.kind === "composition"
              ? hostMarkup(clip, hostedComposition(clip.src!), fps, mix)
              : insertMarkup(
                  elementClip(clip, fps),
                  origin.insert,
                  fps,
                  mix,
                  transitionChanges({}, clip, under(clip.id), fps),
                  undefined,
                  freezeExports.get(origin.insert.src),
                  colorGroupOf(clip, undefined),
                );
      markup = withClipSettings(written, clip, fps, normalizeTracks, mix);
      audioGroupAfterPass1 = clip.authoredAudioGroupId;
    } else if ("clipboardId" in origin) {
      const snapshot = clipboards.get(origin.clipboardId)!;
      const template = snapshot.timeline.clips.find(
        (item) => item.id === origin.clipId,
      )!;
      if (template.sourceRestrictions?.copy)
        throw new TimelineError(
          "unsupported",
          template.sourceRestrictions.copy,
        );
      const last = getLastClip();
      at = last ? elementEnd(parsed, last[1], last[0]) : parsed.root.openEnd;
      anchor = last ? last[1] : null;
      prefix = "\n";
      const templateEl = snapshot.elements.get(template.id)!;
      const copied = templateEl.attrs[COLOR_GROUP_ATTRIBUTE];
      // The copy's own source group is resolved again here; only an authored group carries over.
      const colorGroup = colorGroupOf(
        clip,
        [...snapshot.sourceGradeGroups.values()].some(
          ({ attrs }) => attrs.id === copied,
        )
          ? undefined
          : copied,
      );
      const shift = shifts.get(clip.id) ?? 0;
      let piece: SplitPiece | null = null;
      if (template.sourceRestrictions?.ownIds) {
        refuseNamed(clip.id);
        piece = splitPiece(snapshot.page, templateEl, clip.id, takenIds, {
          elapsed: 0,
          shift,
        });
        pieces.push(piece);
      }
      markup = copyMarkup(
        snapshot,
        template,
        clip,
        normalizeTracks,
        mix,
        under(clip.id),
        hostedComposition,
        implicit.get(clip.id),
        colorGroup,
        shift,
        piece,
      );
      audioGroupAfterPass1 =
        clip.authoredAudioGroupId !== template.authoredAudioGroupId
          ? clip.authoredAudioGroupId
          : !template.authoredAudioGroupId &&
              !clip.authoredAudioGroupId &&
              template.hasAudio
            ? undefined
            : templateEl.attrs["data-audio-group"];
    } else {
      const template = previous.get(origin.copyOf)!;
      if (template.sourceRestrictions?.split)
        throw new TimelineError(
          "unsupported",
          splitRefused(template, template.sourceRestrictions.split),
        );
      const element = parsed.elements.get(template.id)!;
      const shift = shifts.get(clip.id) ?? 0;
      const named = !!template.sourceRestrictions?.ownIds;
      const css = cssCheck(parsed.page, element);
      const animated = css.animated || !!template.sourceRestrictions?.words;
      if (named) refuseNamed(clip.id);
      if (
        animated &&
        (clip.playbackRate !== template.playbackRate ||
          hasRamp(clip) ||
          hasRamp(template))
      )
        throw new TimelineError(
          "unsupported",
          splitRefused(
            template,
            "The page animates it, so its speed can't change in the same edit or along the clip.",
          ),
        );
      if (
        (named ? hasAnimationRule(parsed.page, element) : css.itself) &&
        after.clips.some(
          (item) =>
            (item.id === clip.id || item.id === template.id) &&
            ownAnimation(item, after, compositionSize(parsed.root)),
        )
      )
        throw new TimelineError(
          "unsupported",
          splitRefused(template, BOTH_ANIMATE),
        );
      const elapsed = playedBefore(clip, template);
      const piece = named
        ? splitPiece(parsed.page, element, clip.id, takenIds, {
            elapsed,
            shift,
          })
        : null;
      if (piece) pieces.push(piece);
      at = elementEnd(parsed, element, template.id);
      anchor = element;
      prefix = `\n${indentOf(html, element.start)}`;
      const colorGroup = colorGroupOf(
        clip,
        element.attrs[COLOR_GROUP_ATTRIBUTE],
      );
      markup = copyMarkup(
        parsed,
        template,
        clip,
        normalizeTracks,
        mix,
        under(clip.id),
        hostedComposition,
        implicit.get(clip.id),
        colorGroup,
        shifts.get(clip.id) ?? 0,
        piece ??
          (css.animated ? cssPiece(parsed.page, element, elapsed) : undefined),
      );
      audioGroupAfterPass1 =
        clip.authoredAudioGroupId !== template.authoredAudioGroupId
          ? clip.authoredAudioGroupId
          : !template.authoredAudioGroupId &&
              !clip.authoredAudioGroupId &&
              template.hasAudio
            ? undefined
            : element.attrs["data-audio-group"];
    }
    const list = inserts.get(at) ?? [];
    const insertIndex = list.length;
    list.push(`${prefix}${markup}`);
    inserts.set(at, list);
    if (persistTrackMix) {
      recordPass1Insert(anchor, markup);
      const targetGroup =
        (clip.hasAudio || clip.versionSilent) && !clip.authoredAudioGroupId
          ? memberships.get(clip.track)
          : undefined;
      if (
        clip.hasAudio &&
        !clip.authoredAudioGroupId &&
        audioGroupAfterPass1 !== targetGroup
      )
        joining = true;
      if (
        targetGroup !== undefined ||
        (!clip.hasAudio &&
          audioGroupAfterPass1 !== undefined &&
          existingManagedGroupIds.has(audioGroupAfterPass1))
      ) {
        pendingNewClips.push({
          at,
          insertIndex,
          prefix,
          markup,
          clip,
          audioGroupAfterPass1,
        });
      }
    }
  }
  // The look carries the root's own length string: the preview clamps a look that outlasts the
  // root by any rounding, and that mismatch sends every later edit to a full recompile.
  const rootDuration =
    parsed.rootDurationAuthored &&
    !rewriteTiming &&
    after.duration === before.duration
      ? parsed.root.attrs["data-duration"]!
      : String(toSeconds(after.duration, fps));
  edits.push(
    ...lookEdits(
      parsed,
      after,
      inserts,
      getLastClip,
      rootDuration,
      recordPass1Attrs,
      (el) => removedElements?.add(el),
      (anchor, _at, markup) => recordPass1Insert(anchor, markup),
    ),
  );
  for (const [src, element] of parsed.sourceGradeGroups) {
    const grade = after.sourceGrades?.[src];
    if (!grade) {
      removedElements?.add(element);
      const lineStart = html.lastIndexOf("\n", element.start - 1);
      const ownLine =
        lineStart >= 0 &&
        /^[\t ]*$/.test(html.slice(lineStart + 1, element.start));
      edits.push({
        start: ownLine ? lineStart : element.start,
        end: Math.max(element.openEnd, element.end),
        text: "",
      });
    } else if (!Bun.deepEquals(before.sourceGrades?.[src], grade)) {
      const gradeChanges: AttributeChange[] = [
        [GRADE_ATTRIBUTE, writeGrade(grade)],
      ];
      recordPass1Attrs(element, gradeChanges);
      edits.push(
        ...openingTagEdits(html, element, element.attrs.id!, gradeChanges),
      );
    }
  }
  const newGroups = [...sourceGroups].filter(
    ([src]) => !parsed.sourceGradeGroups.has(src),
  );
  if (newGroups.length) {
    const at = parsed.root.openEnd;
    const indent = indentOf(html, parsed.root.start) + "  ";
    const groupTags = newGroups.map(
      ([src, id]) =>
        `<hf-color-group${attributeMarkup([
          ["id", id],
          [SOURCE_GRADE_ATTRIBUTE, src],
          [GRADE_ATTRIBUTE, writeGrade(after.sourceGrades![src]!)!],
        ])}></hf-color-group>`,
    );
    inserts.set(at, [
      ...groupTags.map((tag) => `\n${indent}${tag}`),
      ...(inserts.get(at) ?? []),
    ]);
    if (persistTrackMix) {
      insertedAtRootStart.unshift(...groupTags);
      for (let i = 0; i < pendingNewClips.length; i++)
        if (pendingNewClips[i]!.at === at)
          pendingNewClips[i]!.insertIndex += groupTags.length;
    }
  }

  const previousGroups = new Map(
    before.authoredAudioGroups?.map((group) => [group.id, group]),
  );
  const nextGroups = new Map(
    after.authoredAudioGroups?.map((group) => [group.id, group]),
  );
  const addedGroups = (after.authoredAudioGroups ?? []).filter(
    ({ id }) => !previousGroups.has(id),
  );
  const declarations =
    addedGroups.length || previousGroups.size
      ? compositionAudioGroups(parsed.root).filter(
          (element) => !isManagedAudioGroup(element),
        )
      : [];
  const addedGroupEdits: Edit[] = [];
  if (addedGroups.length) {
    const last = declarations.at(-1);
    const at = last ? last.end : parsed.root.openEnd;
    const indent = last
      ? indentOf(html, last.start)
      : indentOf(html, parsed.root.start) + "  ";
    const rawTags: string[] = [];
    const tags = addedGroups.map((group) => {
      if (parsed.ids.has(group.id))
        throw new TimelineError(
          "duplicate_id",
          `Audio group ID ${group.id} is already in use.`,
        );
      const attributes = attributeMarkup([
        ["id", group.id],
        ...(group.label ? [["data-label", group.label] as const] : []),
        [ROUTED_AUDIO_GROUP, null],
        ["data-volume", String(group.volume)],
        ...(group.muted ? [["data-hidden", null] as const] : []),
        ...(group.fx.length
          ? [["data-fx-chain", writeFxChain(group.fx)] as const]
          : []),
      ]);
      const tag = `<hf-audio-group${attributes}></hf-audio-group>`;
      rawTags.push(tag);
      return `\n${indent}${tag}`;
    });
    addedGroupEdits.push({
      start: at,
      end: at,
      text: tags.join("") + "\n",
    });
    if (persistTrackMix) {
      for (let i = 0; i < rawTags.length; i++)
        recordPass1Insert(last ?? null, rawTags[i]!);
    }
  }
  for (const element of declarations) {
    const id = element.attrs.id;
    const old = id === undefined ? undefined : previousGroups.get(id);
    if (!id || !old || old.sourceRestriction) continue;
    const next = nextGroups.get(id);
    if (!next) {
      if (element.children.length)
        throw new TimelineError(
          "unsupported",
          `Audio group ${id} holds other elements. Remove it in the source.`,
        );
      removedElements?.add(element);
      edits.push({
        start: leadingSpace(html, element.start),
        end: element.end,
        text: "",
      });
      continue;
    }
    const changes: AttributeChange[] = [
      ...(old.label !== next.label
        ? [["data-label", next.label ?? null] as const]
        : []),
      ...(old.volume !== next.volume
        ? [["data-volume", String(next.volume)] as const]
        : []),
      ...(old.muted !== next.muted
        ? [["data-hidden", next.muted ? "" : null] as const]
        : []),
      ...(!Bun.deepEquals(old.fx, next.fx)
        ? [
            [
              "data-fx-chain",
              writeFxChain(next.fx, element.attrs["data-fx-chain"]),
            ] as const,
          ]
        : []),
      ...(old.automated && !next.automated
        ? [["data-automation", null] as const]
        : []),
    ];
    if (changes.length) {
      recordPass1Attrs(element, changes);
      edits.push(...openingTagEdits(html, element, id, changes));
    }
  }

  const rootChanges: AttributeChange[] = [
    ...(format
      ? [
          ["data-width", String(format.width)] as const,
          ["data-height", String(format.height)] as const,
          ["data-fps", fpsToFfmpegArg(fps)] as const,
        ]
      : []),
    // A new project's root starts at 0 until its clips give it a length.
    ...((parsed.rootDurationAuthored ||
      parseNumeric(parsed.root.attrs["data-duration"]) === 0) &&
    rootDuration !== parsed.root.attrs["data-duration"]
      ? [["data-duration", rootDuration] as const]
      : []),
  ];
  if (!Bun.deepEquals(before.main, after.main)) {
    const chain = mainChain(after.main);
    rootChanges.push(
      [
        "data-fx-chain",
        writeFxChain(chain, parsed.root.attrs["data-fx-chain"]),
      ],
      [
        MAIN_GAIN_ATTRIBUTE,
        after.main && after.main.volume !== 1 ? chain.at(-1)!.id : null,
      ],
    );
  }
  if (before.motionBlur !== after.motionBlur && after.motionBlur !== "custom")
    rootChanges.push(
      ...Object.entries(
        motionBlurAttributeEdits(
          after.motionBlur ? motionBlurPresets[after.motionBlur] : noMotionBlur,
        ),
      ),
    );
  if (rootChanges.length) {
    recordPass1Attrs(parsed.root, rootChanges);
    edits.push(...openingTagEdits(html, parsed.root, "root", rootChanges));
  }

  if (persistTrackMix) {
    let identities: Map<string, string> | undefined;
    if (joining) {
      const rootStartNodes = insertedAtRootStart.length
        ? parseElements(insertedAtRootStart.join("\n")).roots
        : [];
      const afterNodes = new Map<SourceElement, SourceElement[]>();
      if (insertedAfterRaw?.size) {
        for (const [anchor, snippets] of insertedAfterRaw)
          afterNodes.set(anchor, parseElements(snippets.join("\n")).roots);
      }
      const fastIdentities = mintJoiningHfIds(
        parsed,
        editedAttrs!,
        removedElements!,
        rootStartNodes,
        afterNodes,
        editedTextCount,
      );
      if (fastIdentities) {
        identities = fastIdentities;
      } else {
        const pass1Edits = [...edits];
        for (let i = 0; i < pendingExisting.length; i++) {
          const item = pendingExisting[i]!;
          if (item.pass1Changes.length)
            pass1Edits.push(
              ...openingTagEdits(
                html,
                item.element,
                item.clip.id,
                item.pass1Changes,
              ),
            );
        }
        for (const [at, texts] of inserts)
          pass1Edits.push({ start: at, end: at, text: texts.join("") });
        pass1Edits.push(...addedGroupEdits);
        const pass1Output = applyEdits(html, pass1Edits);
        identities = readHfIds(pass1Output, parsed.scope);
      }
    }

    for (let i = 0; i < pendingExisting.length; i++) {
      const { clip, element, pass1Changes, wroteAnonId, audioGroupAfterPass1 } =
        pendingExisting[i]!;
      const combined = [...pass1Changes];
      if ((clip.hasAudio || clip.versionSilent) && !clip.authoredAudioGroupId) {
        const groupId = memberships.get(clip.track)!;
        if (audioGroupAfterPass1 !== groupId || /[&"'<>`]/.test(groupId))
          combined.push(["data-audio-group", groupId]);
        if (
          identities &&
          !element.attrs["data-hf-id"] &&
          (Boolean(element.attrs.id) || wroteAnonId) &&
          identities.has(clip.id)
        )
          combined.push(["data-hf-id", identities.get(clip.id)!]);
        if (parsed.anonymous.has(clip.id) && !wroteAnonId)
          combined.push(["id", clip.id]);
      } else if (
        !clip.hasAudio &&
        audioGroupAfterPass1 !== undefined &&
        existingManagedGroupIds.has(audioGroupAfterPass1)
      ) {
        combined.push(["data-audio-group", null]);
      }
      if (combined.length)
        edits.push(...openingTagEdits(html, element, clip.id, combined));
    }

    for (let i = 0; i < pendingNewClips.length; i++) {
      const { at, insertIndex, prefix, markup, clip, audioGroupAfterPass1 } =
        pendingNewClips[i]!;
      const tmChanges: AttributeChange[] = [];
      if ((clip.hasAudio || clip.versionSilent) && !clip.authoredAudioGroupId) {
        tmChanges.push(["data-audio-group", memberships.get(clip.track)!]);
        if (identities?.has(clip.id))
          tmChanges.push(["data-hf-id", identities.get(clip.id)!]);
      } else if (
        !clip.hasAudio &&
        audioGroupAfterPass1 !== undefined &&
        existingManagedGroupIds.has(audioGroupAfterPass1)
      ) {
        tmChanges.push(["data-audio-group", null]);
      }
      if (tmChanges.length)
        inserts.get(at)![insertIndex] =
          `${prefix}${patchElementTagMarkup(markup, tmChanges)}`;
    }

    edits.push(...trackMixGroupEdits);
    if (insertedManagedGroups.length)
      edits.push({
        start: parsed.root.openEnd,
        end: parsed.root.openEnd,
        text: insertedManagedGroups.join("\n"),
      });
  }

  for (const [at, texts] of inserts)
    edits.push({ start: at, end: at, text: texts.join("") });
  edits.push(...addedGroupEdits);

  if (pieces.length) {
    const pageEdits = splitEdits(
      parsed.page,
      pieces,
      before.clips.flatMap(({ id }) =>
        current.has(id) ? [] : [parsed.elements.get(id)!],
      ),
    );
    if (!pageEdits)
      throw new TimelineError(
        "unsupported",
        "This timeline doesn't have the code that styles or animates the copied clips, so a pasted copy would lose that. Copy them again if that code changed.",
      );
    edits.push(...pageEdits);
  }

  const output = applyEdits(html, [...edits, ...animation]);
  // A clip that names no length and starts after the composition ends shows nothing. Once the
  // edit moves that end past its start HyperFrames shows it, which the edit didn't make, so it is
  // refused. The written source decides that, read as any later read will.
  if (parsed.offScreen) {
    const mediaLengths = new Map(parsed.mediaLengths);
    for (const clip of after.clips) {
      for (const version of clip.versions ?? [])
        if (version.sourceDuration && !mediaLengths.has(version.src))
          mediaLengths.set(version.src, version.sourceDuration);
      if (clip.src && clip.sourceDuration && !mediaLengths.has(clip.src))
        mediaLengths.set(clip.src, clip.sourceDuration);
    }
    const ids = new Set(after.clips.map(({ id }) => id));
    const shown = projectComposition(compositionMarkup(output, parsed.scope), {
      mediaLengths,
    }).rows.find((row) => row.lengthless && !ids.has(row.id));
    if (shown)
      throw new TimelineError(
        "unsupported",
        `Clip ${shown.element.attrs.id || shown.element.attrs["data-hf-id"] || "clip"} names no length and starts after the composition ends, so nothing shows it. This edit would bring it on screen; give it a data-duration first.`,
      );
  }
  return output;
}

export const silentVersions = (timeline: Timeline) =>
  new Set(
    timeline.clips.flatMap(({ versions }) =>
      (versions ?? []).flatMap(({ src, silent }) => (silent ? [src] : [])),
    ),
  );

/** A copied element keeps its media paths when pasted into another composition folder. */
export function rebaseClipboard(
  parsed: ParsedComposition,
  from: string,
  to: string,
): ParsedComposition {
  if (posix.dirname(from) === posix.dirname(to)) return parsed;
  const rewrite = (src: string) => {
    if (src.startsWith("#")) return src;
    const path = localMediaPath(from, src);
    if (path === null) return src;
    const suffix = src.slice(
      src.search(/[?#]/) < 0 ? src.length : src.search(/[?#]/),
    );
    return encodeUrlPath(posix.relative(posix.dirname(to), path)) + suffix;
  };
  const edits: Edit[] = [];
  for (const element of descendants(parsed.roots, true)) {
    const changes: AttributeChange[] = [];
    for (const [name, value] of Object.entries(element.attrs)) {
      const next = [
        "src",
        "poster",
        "href",
        "data-composition-src",
        freezeExportSource,
      ].includes(name)
        ? rewrite(value)
        : name === "srcset"
          ? rewriteSrcsetUrls(value, rewrite)
          : name === "style"
            ? value.replace(
                CSS_URL_RE,
                (_, quote: string, url: string) =>
                  `url(${quote}${rewrite(url)}${quote})`,
              )
            : name === VERSIONS_ATTRIBUTE
              ? rebaseVersions(value, rewrite)
              : value;
      if (next !== value) changes.push([name, next]);
    }
    if (changes.length)
      edits.push(
        ...openingTagEdits(parsed.html, element, "clipboard", changes),
      );
  }
  const rebased = parseComposition(
    applyEdits(parsed.html, edits),
    settingsOf(parsed.timeline),
    {
      scope: parsed.scope,
      fonts: parsed.fonts,
      mediaLengths: new Map(
        [...parsed.mediaLengths].map(([src, duration]) => [
          rewrite(src),
          duration,
        ]),
      ),
      silentMedia: new Set([...silentVersions(parsed.timeline)].map(rewrite)),
    },
  );
  return rebased;
}

function historyOutside(
  parsed: CompositionMarkup,
  root: SourceElement,
  clips: SourceElement[],
) {
  const styles = [
    "data-cutroom-track-stacking",
    "data-cutroom-titles",
    TRANSITION_STYLE_ATTRIBUTE,
    KEYFRAME_STYLE_ATTRIBUTE,
    REGION_STYLE_ATTRIBUTE,
  ];
  const generated = parsed.all.filter(
    (element) =>
      element.tag === "style" &&
      styles.some((name) => Object.hasOwn(element.attrs, name)),
  );
  // The normal writer wraps generated styles in a head when the source has none.
  const head = parsed.all.find(
    ({ tag, attrs }) => tag === "head" && !Object.keys(attrs).length,
  );
  const insideHead =
    head &&
    generated.filter(
      (part) => part.start >= head.openEnd && part.end < head.end,
    );
  const headEnd = head && parsed.nodes[head.index]?.own[1]?.[0];
  const wrapper =
    head &&
    headEnd !== undefined &&
    insideHead &&
    /^\s*$/.test(
      applyEdits(
        parsed.html.slice(head.openEnd, headEnd),
        insideHead.map((part) => ({
          start: part.start - head.openEnd,
          end: part.end - head.openEnd,
          text: "",
        })),
      ),
    )
      ? head
      : undefined;
  const closing = parsed.nodes[root.index]?.own[1];
  const parts = [
    ...clips,
    ...generated.filter(
      (part) =>
        !wrapper || part.start < wrapper.start || part.end > wrapper.end,
    ),
    ...(wrapper ? [wrapper] : []),
    {
      start: root.start,
      end: root.openEnd,
      rootBoundary: "open",
    },
    ...(closing
      ? [{ start: closing[0], end: closing[1], rootBoundary: "close" }]
      : []),
  ].sort((a, b) => a.start - b.start);
  if (
    parts.some((part, index) => index > 0 && part.start < parts[index - 1]!.end)
  )
    return null;
  return applyEdits(
    parsed.html,
    parts.map((part) => {
      const { start, end } = part;
      if ("rootBoundary" in part)
        return {
          start,
          end,
          text:
            part.rootBoundary === "open"
              ? `<${root.tag}>\0`
              : `\0</${root.tag}>`,
        };
      const line = parsed.html.lastIndexOf("\n", start - 1) + 1;
      const endsLine = parsed.html[end] === "\n";
      return {
        start:
          endsLine && /^\s*$/.test(parsed.html.slice(line, start))
            ? line
            : start,
        end: end + Number(endsLine),
        text: "",
      };
    }),
  ).replace(/\x00\s+\x00/, "\0\0");
}

/** History compares authored elements before paying for a full timeline projection. */
export function historyComposition(markup: CompositionMarkup) {
  const root = compositionRoot(markup.all, markup.scope);
  const elements = new Map<string, SourceElement>();
  for (const element of topLevelElements(root)) {
    if (element.attrs["data-start"] === undefined) continue;
    const id = element.attrs.id;
    if (!id || elements.has(id)) return null;
    elements.set(id, element);
  }
  const clips = [...elements.values()].sort((a, b) => a.start - b.start);
  return {
    ...markup,
    root,
    elements,
    clips,
    outside: historyOutside(markup, root, clips),
  };
}

type HistoryComposition = NonNullable<ReturnType<typeof historyComposition>>;

const rawClip = (parsed: HistoryComposition, element: SourceElement) =>
  parsed.html.slice(element.start, element.end);
const clipBody = (parsed: HistoryComposition, element: SourceElement) =>
  parsed.html.slice(
    element.openEnd,
    parsed.nodes[element.index]?.own[1]?.[0] ?? element.end,
  );

/** The attributes and caption words an edit set on clips it kept, and whether it set their content. */
export function changedFields(
  before: HistoryComposition,
  after: HistoryComposition,
) {
  return after.clips.flatMap((element) => {
    const id = element.attrs.id ?? "";
    const old = before.elements.get(id);
    if (!old || rawClip(before, old) === rawClip(after, element)) return [];
    const names = [
      ...new Set([...Object.keys(old.attrs), ...Object.keys(element.attrs)]),
    ].filter((name) => old.attrs[name] !== element.attrs[name]);
    const bodies = [clipBody(before, old), clipBody(after, element)] as const;
    const words = bodies[0] !== bodies[1] && changedWords(...bodies);
    if (words) names.push(...words.names);
    const body = words && words.whole;
    return [{ id, names, body, raw: rawClip(after, element) }];
  });
}

/** How much of the start, or with `end` the end, two texts share. */
function sharedLength(a: string, b: string, end = false) {
  let shared = 0;
  let limit = Math.min(a.length, b.length);
  while (shared < limit) {
    const length = Math.ceil((shared + limit) / 2);
    const same = end
      ? a.slice(a.length - length) === b.slice(b.length - length)
      : a.slice(0, length) === b.slice(0, length);
    if (same) shared = length;
    else limit = length - 1;
  }
  return shared;
}

const TIMED = " data-start=";

/** Where the tag starts that holds the attribute at `at`, passing over any < inside its values. */
function tagAround(html: string, at: number) {
  let start = html.lastIndexOf("<", at);
  while (
    start > 0 &&
    !/^<[a-z][^"]*(?:"[^"]*"[^"]*)*$/i.test(html.slice(start, at))
  )
    start = html.lastIndexOf("<", start - 1);
  return start;
}

/** The page's own markup before the root, without the styles Cutroom writes there. */
const authoredHead = (html: string) =>
  html
    .replace(/<style\b[^>]*\bdata-cutroom-[^>]*>[^]*?<\/style>/gi, "")
    .replace(/<\/?head>|\s+/gi, "");

/**
 * What an edit changed: attribute names by clip id, `body` for a clip's content, `clip` for one it
 * added or removed, and `outside` under an empty id for the page around the clips.
 */
export function changesBetween(
  before: HistoryComposition,
  after: HistoryComposition,
) {
  const changes = new Map<string, Set<string>>();
  const page = new Set(
    Object.keys({ ...before.root.attrs, ...after.root.attrs }).filter(
      (name) =>
        name !== "data-duration" &&
        !isWordChoices(name) &&
        before.root.attrs[name] !== after.root.attrs[name],
    ),
  );
  for (const choice of changedChoices(before.root.attrs, after.root.attrs))
    page.add(choice);
  if (before.outside !== after.outside) page.add("outside");
  if (page.size) changes.set("", page);
  for (const { id, names, body } of changedFields(before, after))
    changes.set(id, new Set(body ? [...names, "body"] : names));
  for (const id of new Set([
    ...before.elements.keys(),
    ...after.elements.keys(),
  ]))
    if (before.elements.has(id) !== after.elements.has(id))
      changes.set(id, new Set(["clip"]));
  return changes;
}

/**
 * What an edit changed on a page, or null when that can't be told. Only the clips around the
 * changed text are parsed, so it is quick enough to ask of every edit in a long history.
 */
export function historyChanges(before: string, after: string) {
  const pages = [before, after].map((html) => {
    const root = /<[a-z][^>]*\sdata-composition-id\b[^>]*>/i.exec(html);
    return (
      root && {
        head: html.slice(0, root.index),
        root: root[0],
        rest: html.slice(root.index + root[0].length),
      }
    );
  });
  const [old, edited] = pages;
  if (!old || !edited) return null;
  const from = sharedLength(old.rest, edited.rest);
  const kept = Math.min(
    sharedLength(old.rest, edited.rest, true),
    Math.min(old.rest.length, edited.rest.length) - from,
  );
  const previous = old.rest.lastIndexOf(TIMED, from);
  const first = previous < 0 ? 0 : tagAround(old.rest, previous);
  const suffix = old.rest.slice(old.rest.length - kept);
  let next = suffix.indexOf(TIMED);
  while (next >= 0 && tagAround(suffix, next) < 0)
    next = suffix.indexOf(TIMED, next + 1);
  const unchanged = next < 0 ? 0 : suffix.length - tagAround(suffix, next);
  const [was, now] = [old, edited].map(({ root, rest }) =>
    historyComposition(
      readMarkup(
        root + rest.slice(Math.max(0, first), rest.length - unchanged),
        "document",
      ),
    ),
  );
  if (!was || !now) return null;
  const changes = changesBetween(was, now);
  if (authoredHead(old.head) !== authoredHead(edited.head))
    changes.set("", (changes.get("") ?? new Set()).add("outside"));
  return { changes, before: was, after: now };
}

/** Clips cut from others: the clip each came from, and where the cut left it. */
export type Pieces = Map<string, { source: string; start: number }>;

/** The clips cut from others in one edit. */
export function splitPieces(
  before: HistoryComposition,
  after: HistoryComposition,
) {
  const number = (element: SourceElement, name: string) =>
    parseNumeric(element.attrs[name]) ?? 0;
  const shortened = after.clips.filter((element) => {
    const old = before.elements.get(element.attrs.id ?? "");
    return (
      old && number(element, "data-duration") < number(old, "data-duration")
    );
  });
  const pieces: Pieces = new Map();
  for (const element of after.clips) {
    const id = element.attrs.id ?? "";
    if (before.elements.has(id)) continue;
    // A cut leaves the first part under the clip's own id, so a piece follows it on its track.
    const first = shortened
      .filter(
        (clip) =>
          clip.tag === element.tag &&
          clip.attrs.src === element.attrs.src &&
          clip.attrs["data-track-index"] ===
            element.attrs["data-track-index"] &&
          number(clip, "data-start") < number(element, "data-start"),
      )
      .toSorted((a, b) => number(b, "data-start") - number(a, "data-start"))[0];
    if (first)
      pieces.set(id, {
        source: first.attrs.id ?? "",
        start: number(element, "data-start"),
      });
  }
  return pieces;
}

/**
 * Reverses independent changes to named clips directly in their authored source. A piece cut from
 * one of them since takes back what it still has from the edit. With `animation`,
 * what stands outside the clips stays too, apart from those starts.
 */
export function reverseComposition(
  before: HistoryComposition,
  after: HistoryComposition,
  current: HistoryComposition,
  slid: (id: string) => boolean,
  pieces: Pieces = new Map(),
  animation?: MovedAnimation["edits"],
) {
  // An author can edit freeform markup too. Keep it byte for byte unless its full
  // outside-clip unit may be restored without moving clips.
  const { outside } = before;
  const afterOutside = after.outside;
  const currentOutside = current.outside;
  if (outside === null || afterOutside === null || currentOutside === null)
    return null;
  const restoreOutside = !animation && outside !== afterOutside;
  const order = (parsed: HistoryComposition) =>
    parsed.clips.map((element) => element.attrs.id);
  if (
    restoreOutside &&
    (afterOutside !== currentOutside ||
      !Bun.deepEquals(order(before), order(after)) ||
      !Bun.deepEquals(order(after), order(current)))
  )
    return null;

  const b = before.elements;
  const a = after.elements;
  const c = current.elements;
  const edits: Edit[] = [...(animation ?? [])];
  let structural = restoreOutside || edits.length > 0;
  const restoreAttributes = (
    element: SourceElement,
    changes: AttributeChange[],
  ) => {
    const html = current.html.slice(element.start, element.openEnd);
    const [span] = scanHtmlOpeningTags(html);
    if (!span) return null;
    return attributeEdits(span, html, changes).map((edit) => ({
      ...edit,
      start: edit.start + element.start,
      end: edit.end + element.start,
    }));
  };
  const rootChanges: AttributeChange[] = [];
  for (const name of new Set([
    ...Object.keys(before.root.attrs),
    ...Object.keys(after.root.attrs),
  ])) {
    const original = before.root.attrs[name];
    const written = after.root.attrs[name];
    if (original === written || isWordChoices(name)) continue;
    const standing = current.root.attrs[name];
    if (standing !== written) {
      if (name !== "data-duration") return null;
      const length = parseNumeric(standing);
      const beforeLength = parseNumeric(original);
      const afterLength = parseNumeric(written);
      if (length === null || beforeLength === null || afterLength === null)
        return null;
      rootChanges.push([
        name,
        String(Math.max(0, length + beforeLength - afterLength)),
      ]);
      continue;
    }
    rootChanges.push([name, original ?? null]);
  }
  const rootEdits: Edit[] = [];
  if (rootChanges.length) {
    const changes = restoreAttributes(current.root, rootChanges);
    if (!changes) return null;
    rootEdits.push(...changes);
    structural = true;
  }
  if (changedChoices(before.root.attrs, after.root.attrs).length) {
    const { start, openEnd, attrs } = current.root;
    const html = current.html.slice(start, openEnd);
    const [span] = scanHtmlOpeningTags(html);
    const choices = undoChoices(before.root.attrs, after.root.attrs, attrs);
    if (!span || choices === null) return null;
    for (const attribute of span.attributes)
      if (isWordChoices(attribute.name))
        rootEdits.push({
          start: start + leadingSpace(html, attribute.start),
          end: start + attribute.end,
          text: "",
        });
    const at = start + span.attributes.at(-1)!.end;
    rootEdits.push({ start: at, end: at, text: choices });
  }
  edits.push(...rootEdits);
  const beforeOrdered = before.clips;
  let parents: Map<SourceElement, SourceElement> | undefined;
  const owningElements = () => {
    if (parents) return parents;
    parents = new Map();
    for (const element of before.all)
      for (const child of [...element.children, ...element.content])
        parents.set(child, element);
    return parents;
  };
  const common = (parsed: HistoryComposition) =>
    order(parsed).filter((id) => id && b.has(id) && a.has(id));
  if (!Bun.deepEquals(common(before), common(after))) return null;
  const startOf = ({ attrs }: SourceElement) =>
    parseNumeric(attrs["data-start"]) ?? 0;
  const endOf = (element: SourceElement) =>
    startOf(element) + (parseNumeric(element.attrs["data-duration"]) ?? 0);
  const shift = (from: SourceElement, to: SourceElement) =>
    startOf(to) - startOf(from);
  let cut: Pieces | undefined;
  for (const id of new Set([...b.keys(), ...a.keys()])) {
    const old = b.get(id);
    const edited = a.get(id);
    const now = c.get(id);
    if (old && edited && rawClip(before, old) === rawClip(after, edited))
      continue;
    if (!old && edited) {
      if (!now || edited.tag !== now.tag) return null;
      cut ??= splitPieces(before, after);
      const source = cut.get(id)?.source ?? "";
      const first = a.get(source);
      const whole = c.get(source);
      // Joining a piece back loses nothing when the clip it was cut from changed the same way.
      const joins = (
        value: (parsed: HistoryComposition, element: SourceElement) => unknown,
      ) =>
        value(after, edited) === value(current, now) ||
        (first !== undefined &&
          whole !== undefined &&
          value(after, edited) === value(after, first) &&
          value(current, now) === value(current, whole));
      if (!joins(clipBody)) return null;
      const names = new Set([
        ...Object.keys(edited.attrs),
        ...Object.keys(now.attrs),
      ]);
      names.delete("data-start");
      for (const name of names)
        if (!joins((_, { attrs }) => attrs[name])) return null;
      const moved = shift(edited, now);
      const together =
        first && whole && Math.abs(moved - shift(first, whole)) < 1e-6;
      if (moved && !slid(id) && !together) return null;
      structural = true;
      edits.push({ start: now.start, end: now.end, text: "" });
      continue;
    }
    if (old && !edited) {
      structural = true;
      if (now || currentOutside !== afterOutside) return null;
      // Existing sibling anchors preserve the author's DOM order.
      const parents = owningElements();
      const parent = parents.get(old);
      const standing = beforeOrdered.filter(
        (element) => element !== old && parents.get(element) === parent,
      );
      const next = standing.find(
        (element) => element.start > old.start && c.has(element.attrs.id ?? ""),
      );
      const previous = standing.findLast(
        (element) => element.start < old.start && c.has(element.attrs.id ?? ""),
      );
      const anchor = next ?? previous;
      const actual = anchor && c.get(anchor.attrs.id ?? "");
      if (!actual && parent !== before.root) return null;
      const at = actual
        ? next
          ? actual.start
          : actual.end
        : current.nodes[current.root.index]?.own[1]?.[0];
      if (at === undefined) return null;
      edits.push({ start: at, end: at, text: `${rawClip(before, old)}\n` });
      continue;
    }
    if (
      !old ||
      !edited ||
      !now ||
      old.tag !== edited.tag ||
      edited.tag !== now.tag
    )
      return null;
    const changes: AttributeChange[] = [];
    for (const name of new Set([
      ...Object.keys(old.attrs),
      ...Object.keys(edited.attrs),
    ])) {
      const value = old.attrs[name];
      const written = edited.attrs[name];
      if (value === written) continue;
      if (now.attrs[name] !== written) return null;
      if (
        name !== "data-label" &&
        !(
          name === "style" &&
          [value, written].every(
            (style) =>
              style === undefined ||
              /^\s*opacity:\s*(?:\d*\.)?\d+\s*;?\s*$/i.test(style),
          )
        )
      )
        structural = true;
      changes.push([name, value ?? null]);
    }
    if (changes.length) {
      const attributes = restoreAttributes(now, changes);
      if (!attributes) return null;
      edits.push(...attributes);
    }
    const originalBody = clipBody(before, old);
    const editedBody = clipBody(after, edited);
    if (originalBody !== editedBody) {
      const body = clipBody(current, now);
      const words = undoWords(originalBody, editedBody, body);
      if (words === null && body !== editedBody) return null;
      structural ||=
        words === null &&
        (originalBody.includes("<") || editedBody.includes("<"));
      edits.push({
        start: now.openEnd,
        end: now.openEnd + body.length,
        text: words ?? originalBody,
      });
    }
    const parts = [...pieces].flatMap(([pieceId, { source, start }]) => {
      const piece = source === id && c.get(pieceId);
      return piece ? [{ piece, start }] : [];
    });
    const ends = [endOf(now)];
    for (const { piece, start } of parts.toSorted(
      (one, other) => startOf(one.piece) - startOf(other.piece),
    )) {
      // A ripple slides a piece but leaves it touching the part before it. A move of its own doesn't.
      const follows =
        startOf(piece) === start ||
        ends.some((end) => Math.abs(end - startOf(piece)) < 1e-6);
      if (follows) ends.push(endOf(piece));
      const kept = changes.flatMap(([name, value]): AttributeChange[] => {
        if (name === "data-start")
          return follows
            ? [[name, String(startOf(piece) + shift(edited, old))]]
            : [];
        return piece.attrs[name] === edited.attrs[name] ? [[name, value]] : [];
      });
      const attributes = kept.length ? restoreAttributes(piece, kept) : [];
      if (!attributes) return null;
      edits.push(...attributes);
      if (
        originalBody !== editedBody &&
        clipBody(current, piece) === editedBody
      )
        edits.push({
          start: piece.openEnd,
          end: piece.openEnd + editedBody.length,
          text: originalBody,
        });
    }
  }
  let source = applyEdits(current.html, edits);
  if (restoreOutside) {
    const merged = historyComposition(compositionMarkup(source, current.scope));
    if (!merged) return null;
    const replacements = before.clips.map((element) => {
      const clip = merged.elements.get(element.attrs.id ?? "");
      return (
        clip && {
          start: element.start,
          end: element.end,
          text: rawClip(merged, clip),
        }
      );
    });
    if (replacements.some((edit) => !edit)) return null;
    const standingRoot = current.html.slice(
      current.root.start,
      current.root.openEnd,
    );
    const root = applyEdits(
      standingRoot,
      rootEdits.map((edit) => ({
        ...edit,
        start: edit.start - current.root.start,
        end: edit.end - current.root.start,
      })),
    );
    source = applyEdits(before.html, [
      { start: before.root.start, end: before.root.openEnd, text: root },
      ...replacements.filter((edit) => edit !== undefined),
    ]);
  }
  return { source, structural };
}
