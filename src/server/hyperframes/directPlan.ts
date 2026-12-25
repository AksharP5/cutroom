import {
  VERSIONS_ATTRIBUTE,
  VERSION_INDEX_ATTRIBUTE,
} from "../timeline/versions";
import { transform, transformStyleAttribute } from "lightningcss";
import type { Declaration, Rule, SelectorComponent } from "lightningcss";
import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { Fps } from "../../shared/timeline/schema.ts";
import { emptyTimelineSettings } from "../../shared/timeline/schema.ts";
import { frameTime } from "../../shared/timeline/time.ts";
import { toSeconds } from "../../shared/timeline/apply.ts";
import { BACKGROUND_ATTRIBUTE } from "../../shared/timeline/background.ts";
import { EXPORT_FOLDER } from "../matte/export.ts";
import {
  colourOnly,
  GRADE_ATTRIBUTE,
  needsGradeCapture,
  readGrade,
} from "../../shared/timeline/grade.ts";
import type { Grade } from "../../shared/timeline/grade.ts";
import { LOOK_ATTRIBUTE } from "../../shared/timeline/look.ts";
import {
  ADJUSTMENT_ATTRIBUTE,
  REGION_ATTRIBUTE,
  REGION_STYLE_ATTRIBUTE,
  elementSpan,
  regionStyle,
  regionZooms,
  zoomAt,
} from "../../shared/timeline/regionStyle.ts";
import {
  SCENE_ATTRIBUTE,
  STEPS,
  parseComposition,
  trackStackingStyle,
} from "../timeline/composition.ts";
import {
  declaredFonts,
  titleStyle,
  TITLE_ATTRIBUTE,
} from "../timeline/titles.ts";
import { staticPageStyle } from "./foregroundTitle.ts";
import { readPosition } from "../timeline/position.ts";
import { readRegion } from "../timeline/regions.ts";
import {
  readClipStyle,
  readElementStyle,
  writeClipStyle,
} from "../timeline/style.ts";
import {
  KEYFRAMES_ATTRIBUTE,
  KEYFRAME_STYLE_ATTRIBUTE,
  keyframeStyle,
  keyframesAttribute,
  readKeyframes,
} from "../timeline/keyframes.ts";
import { keyframeCss, trackValueAt } from "../../shared/timeline/keyframes.ts";
import type { Clip } from "../../shared/timeline/schema.ts";
import {
  TRANSITION_STYLE_ATTRIBUTE,
  transitionStyle,
} from "../timeline/transitions.ts";
import { isGradedAdjustment } from "./adjustmentCapture.ts";
import {
  contentRect,
  coversFrame,
  cropSize,
  visibleRect,
  wholePixels,
} from "./directPlacement.ts";
import type { Size } from "./directPlacement.ts";
import type {
  DirectPlan,
  DirectPlanRefusal,
  Placement,
  SourceLayer,
  SourceSegment,
} from "./directSchema.ts";

type Frames = DirectPlan["frames"];
type Element = DefaultTreeAdapterTypes.Element;

/** Why the export needs the browser, for the logs; never shown as an error. */
type Refusal = { reason: string };

/** Cutroom's starter page loads GSAP, which does nothing until a script uses it. */
export const LIBRARY_SCRIPTS = new Set(["assets/vendor/gsap.min.js"]);

/**
 * Declarations that may reach the page, body or composition root. A full-frame opaque video
 * covers whatever these paint, so only layout that could move or resize the video is pinned.
 * Custom properties are free too: they paint nothing, and a pinned property that reads one is
 * still checked.
 */
const FREE_PROPERTIES = new Set([
  "box-sizing",
  "color",
  "background",
  "background-color",
  "font",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  "line-height",
  "letter-spacing",
  "z-index",
]);
/**
 * Clips repeat a handful of inline styles, and a plan reads each clip's style several times, so
 * each distinct style is parsed once. A style that fails to parse throws every time.
 */
type ParsedStyle = {
  readonly declarations: readonly Declaration[];
  readonly keys: readonly string[];
  /** The inline z-index, or null when it isn't a whole number the plan can order by. */
  readonly zIndex: number | null | undefined;
  readonly hasOpacity: boolean;
};
const parsedStyles = new Map<string, ParsedStyle>();
const PARSED_STYLES_KEPT = 4096;
export const key = (declaration: Declaration) => JSON.stringify(declaration);
function parseStyle(css: string): ParsedStyle {
  const kept = parsedStyles.get(css);
  if (kept) return kept;
  const found: Declaration[] = [];
  transformStyleAttribute({
    code: Buffer.from(css),
    visitor: {
      Declaration(declaration) {
        found.push(declaration);
      },
    },
  });
  const declarations = Object.freeze(found);
  const keys = Object.freeze(declarations.map(key));
  const parsed: ParsedStyle = Object.freeze({
    declarations,
    keys,
    zIndex: declarations.reduce<ParsedStyle["zIndex"]>(
      (found, declaration) =>
        declaration.property !== "z-index"
          ? found
          : declaration.value.type === "integer" && declaration.value.value >= 0
            ? declaration.value.value
            : null,
      undefined,
    ),
    hasOpacity: declarations.some(
      (declaration) => declaration.property === "opacity",
    ),
  });
  if (parsedStyles.size >= PARSED_STYLES_KEPT) parsedStyles.clear();
  parsedStyles.set(css, parsed);
  return parsed;
}
export const declarationsOf = (css: string): readonly Declaration[] =>
  parseStyle(css).declarations;
const PINNED = declarationsOf(
  "margin:0;padding:0;width:100%;height:100%;overflow:hidden;position:relative;position:static",
).map(key);
export const VIDEO_FITS = new Map(
  (["contain", "fill", "cover"] as const).map((fit) => [
    key(declarationsOf(`object-fit:${fit}`)[0]!),
    fit,
  ]),
);
type Side = "position" | "left" | "top" | "width" | "height";
/** What each declaration settles of a box that fills the frame. */
const FILLS: readonly (readonly [string, readonly Side[]])[] = [
  ["position:absolute", ["position"]],
  ["inset:0", ["left", "top"]],
  ["left:0", ["left"]],
  ["top:0", ["top"]],
  ["width:100%", ["width"]],
  ["height:100%", ["height"]],
];
/**
 * The declarations that may size a page, and the ones that may place a clip over the whole frame.
 * Cutroom writes the frame's size as 100%. HyperFrames writes the same box in pixels.
 */
type FrameStyles = {
  readonly pinned: ReadonlySet<string>;
  readonly fills: ReadonlyMap<string, readonly Side[]>;
  /** The CSS of each declaration a stylesheet may place a clip with. */
  readonly css: ReadonlyMap<string, string>;
};
const frameStyles = new Map<string, FrameStyles>();
function stylesFor({ width, height }: Size): FrameStyles {
  const name = `${width}x${height}`;
  const kept = frameStyles.get(name);
  if (kept) return kept;
  const boxes = [
    ...FILLS,
    [`width:${width}px`, ["width"]],
    [`height:${height}px`, ["height"]],
  ] as const;
  const keyOf = (css: string) => key(declarationsOf(css)[0]!);
  const styles = {
    pinned: new Set([
      ...PINNED,
      ...declarationsOf(`width:${width}px;height:${height}px`).map(key),
    ]),
    fills: new Map(boxes.map(([css, sides]) => [keyOf(css), sides])),
    css: new Map([
      ...boxes.map(([css]) => [keyOf(css), css] as const),
      ...[...VIDEO_FITS].map(
        ([name, fit]) => [name, `object-fit:${fit}`] as const,
      ),
    ]),
  };
  frameStyles.set(name, styles);
  return styles;
}
/** The inline longhands Cutroom's inspector writes, which `readClipStyle` reads. */
const PLACEMENT_PROPERTIES = new Set([
  "opacity",
  "scale",
  "rotate",
  "clip-path",
]);

type ClipStyleValidation = {
  readonly boxFilling: boolean;
  readonly hasOpacity: boolean;
  readonly fit: "contain" | "fill" | "cover";
};
const validatedClipStyles = new Map<string, ClipStyleValidation>();
function validateClipStyle(css: string, frame: Size): ClipStyleValidation {
  const name = `${frame.width}x${frame.height};${css}`;
  const kept = validatedClipStyles.get(name);
  if (kept) return kept;
  const { fills } = stylesFor(frame);
  const { declarations, keys, hasOpacity } = parseStyle(css);
  const sides = new Set(
    keys.flatMap((declaration) => fills.get(declaration) ?? []),
  );
  const boxFilling =
    sides.size === 5 &&
    declarations.every(
      (declaration, index) =>
        fills.has(keys[index]!) ||
        VIDEO_FITS.has(keys[index]!) ||
        declaration.property === "z-index" ||
        PLACEMENT_PROPERTIES.has(declaration.property),
    );
  let fit: "contain" | "fill" | "cover" = "fill";
  for (let index = keys.length - 1; index >= 0; index--) {
    const found = VIDEO_FITS.get(keys[index]!);
    if (found !== undefined) {
      fit = found;
      break;
    }
  }
  const result: ClipStyleValidation = Object.freeze({
    boxFilling,
    hasOpacity,
    fit,
  });
  if (validatedClipStyles.size >= PARSED_STYLES_KEPT)
    validatedClipStyles.clear();
  validatedClipStyles.set(name, result);
  return result;
}

/** The Position offset, which the runtime draws as a `translate` of `data-x` less its baseline. */
const POSITION_ATTRIBUTES = [
  "data-x",
  "data-y",
  "data-hf-edit-base-x",
  "data-hf-edit-base-y",
];
/** Attributes a video clip may carry. Sound attributes are inert on a muted element. */
const VIDEO_ATTRIBUTES = new Set([
  "id",
  "src",
  "class",
  "style",
  "muted",
  "playsinline",
  "data-start",
  "data-duration",
  "data-track-index",
  "data-media-start",
  "data-link",
  "data-label",
  "data-timeline-label",
  "data-has-audio",
  "data-volume",
  "data-fade-in",
  "data-fade-out",
  "data-cutroom-muted",
  "data-cutroom-audio-muted",
  // Script's bookkeeping: the transcript a piece was cut from, for a linked clip its lane, and
  // where a piece's settings began before its first words were cut.
  "data-cutroom-transcript",
  "data-cutroom-partner",
  "data-cutroom-lane",
  "data-cutroom-from",
  // The scene that placed it, which only names the position, scale, crop and enabled written.
  SCENE_ATTRIBUTE,
  VERSIONS_ATTRIBUTE,
  VERSION_INDEX_ATTRIBUTE,
  "data-hf-id",
  ...POSITION_ATTRIBUTES,
]);
/** Attributes Cutroom writes on a placed image. */
const IMAGE_ATTRIBUTES = new Set([
  "id",
  "class",
  "src",
  "style",
  "data-start",
  "data-duration",
  "data-track-index",
  "data-label",
  "data-timeline-label",
  "data-hf-id",
  ...POSITION_ATTRIBUTES,
]);
const ROOT_ATTRIBUTES = new Set([
  "id",
  "class",
  "data-composition-id",
  "data-no-timeline",
  "data-width",
  "data-height",
  "data-duration",
  "data-fps",
  "data-hf-id",
  "data-fx-chain",
  "data-cutroom-main-gain",
]);

/** An attribute on the composition that could change its picture. HyperFrames starts every one at 0. */
export const unknownRootAttribute = (root: Element) =>
  root.attrs.find(
    ({ name, value }) =>
      !ROOT_ATTRIBUTES.has(name) &&
      !(name === "data-start" && seconds(value) === 0),
  );

/** Elements that run code, or bring in styles or another document, wherever they sit. */
const ACTIVE_ELEMENTS = new Set([
  "script",
  "style",
  "link",
  "iframe",
  "frame",
  "object",
  "embed",
]);

/**
 * Why something inside the composition could change what any frame shows, or undefined. A script
 * or event handler can rewrite any clip, a nested stylesheet can restyle one, and a frame or
 * plugin draws a document of its own, so none of them may hide inside a clip.
 */
export function activeContent(root: Element): string | undefined {
  const inside = (element: Element): string | undefined => {
    if (ACTIVE_ELEMENTS.has(element.tagName)) return `a <${element.tagName}>`;
    const handler = element.attrs.find((entry) => /^on/i.test(entry.name));
    if (handler) return `an ${handler.name} handler`;
    for (const child of elements(element)) {
      const found = inside(child);
      if (found) return found;
    }
    return undefined;
  };
  for (const clip of elements(root)) {
    const found = inside(clip);
    if (found)
      return `${attribute(clip, "id") ?? "the composition"} has ${found}`;
  }
  return undefined;
}

export const attribute = (element: Element, name: string) =>
  element.attrs.find((entry) => entry.name === name)?.value;
export const elements = (node: DefaultTreeAdapterTypes.ParentNode) =>
  node.childNodes.filter(defaultTreeAdapter.isElementNode);
/** Script marks where a transcript's clip sat with an empty template, which draws nothing. */
export const scriptAnchor = (element: Element) =>
  element.tagName === "template" &&
  attribute(element, "data-cutroom-anchor") !== undefined &&
  !elements((element as DefaultTreeAdapterTypes.Template).content).length;

type CompiledSelector = {
  readonly impossible: boolean;
  /** Matches exactly the elements its parts name, with nothing left unread. */
  readonly exact: boolean;
  readonly tag: string | null;
  readonly id: string | null;
  readonly classes: readonly string[];
  readonly attrs: readonly string[];
  readonly hasPseudoElement: boolean;
};

/** Pre-extract a selector's subject compound constraints. Unknown parts remain unconstrained. */
function compileSelector(selector: SelectorComponent[]): CompiledSelector {
  let combinator = -1;
  let hasPseudoElement = false;
  for (let index = 0; index < selector.length; index++) {
    const component = selector[index]!;
    if (component.type === "combinator") combinator = index;
    else if (component.type === "pseudo-element") hasPseudoElement = true;
  }
  let impossible = false;
  let exact = combinator === -1;
  let tag: string | null = null;
  let id: string | null = null;
  const classes: string[] = [];
  const attrs: string[] = [];
  for (let index = combinator + 1; index < selector.length; index++) {
    const component = selector[index]!;
    switch (component.type) {
      case "type":
        if (tag !== null && tag !== component.name) impossible = true;
        else tag = component.name;
        break;
      case "id":
        if (id !== null && id !== component.name) impossible = true;
        else id = component.name;
        break;
      case "class":
        classes.push(component.name);
        break;
      case "attribute":
        attrs.push(component.name);
        break;
      case "universal":
        break;
      default:
        exact = false;
        break;
    }
    if (component.type === "attribute") exact = false;
  }
  return { impossible, exact, tag, id, classes, attrs, hasPseudoElement };
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

type IndexedProtected = {
  readonly element: Element;
  readonly clip: boolean;
  readonly index: number;
  readonly id: string | undefined;
  readonly classes: ReadonlySet<string>;
};

function pushIndex(
  map: Map<string, IndexedProtected[]>,
  bucketKey: string,
  entry: IndexedProtected,
) {
  const list = map.get(bucketKey);
  if (!list) {
    map.set(bucketKey, [entry]);
    return;
  }
  if (list.at(-1) !== entry) list.push(entry);
}

type ProtectedIndex = {
  readonly all: readonly IndexedProtected[];
  readonly nonClips: readonly IndexedProtected[];
  readonly clips: readonly IndexedProtected[];
  byTag(tag: string): readonly IndexedProtected[] | undefined;
  byId(id: string): readonly IndexedProtected[] | undefined;
  byClass(cls: string): readonly IndexedProtected[] | undefined;
  byAttr(attr: string): readonly IndexedProtected[] | undefined;
};

function indexProtectedElements(
  protectedElements: readonly { element: Element; clip: boolean }[],
): ProtectedIndex {
  const all: IndexedProtected[] = [];
  const nonClips: IndexedProtected[] = [];
  const clips: IndexedProtected[] = [];

  for (let index = 0; index < protectedElements.length; index++) {
    const { element, clip } = protectedElements[index]!;
    let id: string | undefined;
    let classAttr: string | undefined;
    for (const attr of element.attrs) {
      if (attr.name === "id" && id === undefined) id = attr.value;
      else if (attr.name === "class" && classAttr === undefined)
        classAttr = attr.value;
    }
    let classes: ReadonlySet<string> = EMPTY_STRING_SET;
    if (classAttr) {
      const parsed = new Set<string>();
      for (const token of classAttr.split(/\s+/)) {
        if (token) parsed.add(token);
      }
      if (parsed.size > 0) classes = parsed;
    }
    const entry: IndexedProtected = { element, clip, index, id, classes };
    all.push(entry);
    if (clip) clips.push(entry);
    else nonClips.push(entry);
  }

  let byTagCache: Map<string, IndexedProtected[]> | undefined;
  let byIdCache: Map<string, IndexedProtected[]> | undefined;
  let byClassCache: Map<string, IndexedProtected[]> | undefined;
  let byAttrCache: Map<string, IndexedProtected[]> | undefined;

  return {
    all,
    nonClips,
    clips,
    byTag(tag) {
      if (!byTagCache) {
        byTagCache = new Map();
        for (const entry of all)
          pushIndex(byTagCache, entry.element.tagName, entry);
      }
      return byTagCache.get(tag);
    },
    byId(id) {
      if (!byIdCache) {
        byIdCache = new Map();
        for (const entry of all) {
          if (entry.id !== undefined) pushIndex(byIdCache, entry.id, entry);
        }
      }
      return byIdCache.get(id);
    },
    byClass(cls) {
      if (!byClassCache) {
        byClassCache = new Map();
        for (const entry of all) {
          for (const name of entry.classes)
            pushIndex(byClassCache, name, entry);
        }
      }
      return byClassCache.get(cls);
    },
    byAttr(attr) {
      if (!byAttrCache) {
        byAttrCache = new Map();
        for (const entry of all) {
          for (const { name } of entry.element.attrs)
            pushIndex(byAttrCache, name, entry);
        }
      }
      return byAttrCache.get(attr);
    },
  };
}

function matchesCompiled(
  selector: CompiledSelector,
  entry: IndexedProtected,
): boolean {
  if (selector.impossible) return false;
  if (selector.tag !== null && selector.tag !== entry.element.tagName)
    return false;
  if (selector.id !== null && selector.id !== entry.id) return false;
  for (const cls of selector.classes) {
    if (!entry.classes.has(cls)) return false;
  }
  for (const attr of selector.attrs) {
    if (attribute(entry.element, attr) === undefined) return false;
  }
  return true;
}

function candidatesFor(
  selector: CompiledSelector,
  index: ProtectedIndex,
  checkClip: boolean,
  checkPage: boolean,
): readonly IndexedProtected[] {
  if (selector.impossible || (!checkClip && !checkPage)) return [];
  let best: readonly IndexedProtected[] =
    checkClip && checkPage
      ? index.all
      : checkClip
        ? index.clips
        : index.nonClips;
  if (best.length === 0) return best;
  if (selector.id !== null) {
    const bucket = index.byId(selector.id);
    if (!bucket) return [];
    if (bucket.length < best.length) best = bucket;
  }
  if (selector.tag !== null) {
    const bucket = index.byTag(selector.tag);
    if (!bucket) return [];
    if (bucket.length < best.length) best = bucket;
  }
  for (const cls of selector.classes) {
    const bucket = index.byClass(cls);
    if (!bucket) return [];
    if (bucket.length < best.length) best = bucket;
  }
  for (const attr of selector.attrs) {
    const bucket = index.byAttr(attr);
    if (!bucket) return [];
    if (bucket.length < best.length) best = bucket;
  }
  return best;
}

/**
 * Stacking from Cutroom's track layer: z-index by `data-track-index`, unless anything else sets
 * one; and the background declarations that may reach the page, body or composition root.
 */
export type Stacking = {
  trackZ: Map<string, number>;
  authored: boolean;
  backgrounds: { element: Element; declaration: Declaration }[];
  /** What the page's stylesheets place each clip with, beneath its inline style. */
  placed: Map<Element, Set<string>>;
};

export const newStacking = (): Stacking => ({
  trackZ: new Map(),
  authored: false,
  backgrounds: [],
  placed: new Map(),
});

/** A clip with the placement its page's stylesheets give it written before its inline style. */
export function placedByPage(
  element: Element,
  { placed }: Stacking,
  authored = element,
): Element {
  const rules = placed.get(authored);
  if (!rules) return element;
  const style = [...rules, attribute(element, "style") ?? ""].join(";");
  return {
    ...element,
    attrs: [
      ...element.attrs.filter(({ name }) => name !== "style"),
      { name: "style", value: style },
    ],
  };
}

/**
 * The z-index a clip sets inline, which wins over its track's, or null for one whose order the
 * plan can't read. Only a video or image is known to be positioned, so only its z-index counts.
 */
export function inlineLevel(element: Element) {
  try {
    const { zIndex } = parseStyle(attribute(element, "style") ?? "");
    return zIndex !== undefined &&
      element.tagName !== "video" &&
      element.tagName !== "img"
      ? null
      : zIndex;
  } catch {
    return null;
  }
}

/** The one `data-track-index` value a track-layer rule selects, found inside its `:where()`. */
function trackOf(selectors: SelectorComponent[][]) {
  const found: string[] = [];
  const walk = (components: SelectorComponent[]) => {
    for (const component of components) {
      if (
        component.type === "attribute" &&
        component.name === "data-track-index" &&
        component.operation?.operator === "equal"
      )
        found.push(component.operation.value);
      if ("selectors" in component && Array.isArray(component.selectors))
        for (const nested of component.selectors)
          walk(Array.isArray(nested) ? nested : [nested]);
    }
  };
  if (selectors.length === 1) walk(selectors[0]!);
  return found.length === 1 ? found[0] : undefined;
}

export function checkStylesheet(
  css: string,
  protectedElements: { element: Element; clip: boolean }[],
  stacking: Stacking,
  frame: Size,
  managedAnimations = false,
): string | undefined {
  return checkStylesheetIndexed(
    css,
    indexProtectedElements(protectedElements),
    stacking,
    stylesFor(frame),
    managedAnimations,
  );
}

function checkStylesheetIndexed(
  css: string,
  protectedIndex: ProtectedIndex,
  stacking: Stacking,
  { pinned, css: placements }: FrameStyles,
  managedAnimations: boolean,
): string | undefined {
  let refusal: string | undefined;
  /** Keeps a rule's placement for a video or image it surely matches, unless two rules disagree. */
  const placesClip = (
    entry: IndexedProtected,
    placement: readonly string[],
    selectors: readonly { compiled: CompiledSelector }[],
  ) => {
    const { element } = entry;
    if (
      (element.tagName !== "video" && element.tagName !== "img") ||
      !selectors.some(
        ({ compiled }) => compiled.exact && matchesCompiled(compiled, entry),
      )
    )
      return false;
    const placed = stacking.placed.get(element) ?? new Set();
    for (const css of placement) placed.add(css);
    stacking.placed.set(element, placed);
    return (
      [...placed].filter((css) => css.startsWith("object-fit:")).length < 2
    );
  };
  const visit = (rules: Rule[], tracks: boolean, always: boolean) => {
    for (const rule of rules) {
      if (refusal) return;
      switch (rule.type) {
        case "media":
        case "supports":
          visit(rule.value.rules ?? [], tracks, false);
          continue;
        case "layer-block":
          visit(
            rule.value.rules,
            tracks || rule.value.name?.join(".") === "cutroom-tracks",
            false,
          );
          continue;
        case "layer-statement":
        case "font-face":
          continue;
        case "keyframes":
          if (
            managedAnimations &&
            /^cutroom-(zoom|fade|dissolve|dip)-/.test(rule.value.name.value)
          )
            refusal = "a stylesheet overrides a Cutroom animation";
          continue;
        case "style":
          break;
        default:
          refusal = `a stylesheet has an @${rule.type} rule`;
          return;
      }
      const { selectors } = rule.value;
      const declarations = rule.value.declarations?.declarations ?? [];
      if (rule.value.declarations?.importantDeclarations?.length) {
        refusal = "a stylesheet uses !important";
        return;
      }
      for (const declaration of declarations) {
        if (declaration.property !== "z-index") continue;
        const track = tracks ? trackOf(selectors) : undefined;
        if (track !== undefined && declaration.value.type === "integer")
          stacking.trackZ.set(track, declaration.value.value);
        else stacking.authored = true;
      }
      let clipForbidden: string | undefined;
      let pageForbidden: string | undefined;
      const pageBackgrounds: Declaration[] = [];
      // A rule that always applies may place a clip the way its own inline style could.
      let clipPlacement: string[] | undefined = always ? [] : undefined;
      for (const declaration of declarations) {
        if (
          declaration.property !== "box-sizing" &&
          declaration.property !== "z-index"
        ) {
          clipForbidden ??= declaration.property;
          const placement = placements.get(key(declaration));
          if (placement === undefined) clipPlacement = undefined;
          else clipPlacement?.push(placement);
        }
        if (pageForbidden === undefined) {
          const allowed =
            FREE_PROPERTIES.has(declaration.property) ||
            (declaration.property === "custom" &&
              declaration.value.name.startsWith("--")) ||
            pinned.has(key(declaration));
          if (!allowed) {
            pageForbidden = declaration.property;
          } else if (
            declaration.property === "background" ||
            declaration.property === "background-color"
          ) {
            pageBackgrounds.push(declaration);
          }
        }
      }
      const clipRelevant = clipForbidden !== undefined;
      const pageRelevant =
        pageForbidden !== undefined || pageBackgrounds.length > 0;
      const activeSelectors: {
        compiled: CompiledSelector;
        candidates: readonly IndexedProtected[];
      }[] = [];
      let totalCandidates = 0;
      let scanAll = false;
      for (const selector of selectors) {
        const compiled = compileSelector(selector);
        const checkClip = clipRelevant || compiled.hasPseudoElement;
        const checkPage = pageRelevant || compiled.hasPseudoElement;
        const candidates = candidatesFor(
          compiled,
          protectedIndex,
          checkClip,
          checkPage,
        );
        if (candidates.length === 0) continue;
        activeSelectors.push({ compiled, candidates });
        if (candidates === protectedIndex.all) scanAll = true;
        totalCandidates += candidates.length;
      }
      const checkCandidate = (
        entry: IndexedProtected,
        matchedPseudo: boolean,
      ): boolean => {
        if (matchedPseudo) {
          refusal = `a stylesheet draws a pseudo-element on <${entry.element.tagName}>`;
          return true;
        }
        if (entry.clip) {
          if (clipForbidden !== undefined) {
            if (
              clipPlacement &&
              placesClip(entry, clipPlacement, activeSelectors)
            )
              return false;
            refusal = `a stylesheet sets ${clipForbidden} on <${entry.element.tagName}>`;
            return true;
          }
          return false;
        }
        for (const declaration of pageBackgrounds) {
          stacking.backgrounds.push({ element: entry.element, declaration });
        }
        if (pageForbidden !== undefined) {
          refusal = `a stylesheet sets ${pageForbidden} on <${entry.element.tagName}>`;
          return true;
        }
        return false;
      };
      if (activeSelectors.length === 1) {
        const { compiled, candidates } = activeSelectors[0]!;
        for (const entry of candidates) {
          if (!matchesCompiled(compiled, entry)) continue;
          if (checkCandidate(entry, compiled.hasPseudoElement)) return;
        }
      } else if (activeSelectors.length > 1) {
        if (scanAll || totalCandidates >= protectedIndex.all.length) {
          for (const entry of protectedIndex.all) {
            let matched = false;
            let matchedPseudo = false;
            for (const { compiled } of activeSelectors) {
              if (!matchesCompiled(compiled, entry)) continue;
              matched = true;
              if (compiled.hasPseudoElement) {
                matchedPseudo = true;
                break;
              }
            }
            if (matched && checkCandidate(entry, matchedPseudo)) return;
          }
        } else {
          const matched = new Map<IndexedProtected, boolean>();
          for (const { compiled, candidates } of activeSelectors) {
            for (const entry of candidates) {
              if (!matchesCompiled(compiled, entry)) continue;
              const previous = matched.get(entry);
              if (
                previous === undefined ||
                (!previous && compiled.hasPseudoElement)
              )
                matched.set(entry, compiled.hasPseudoElement);
            }
          }
          if (matched.size === 1) {
            const [[entry, matchedPseudo]] = matched;
            if (checkCandidate(entry!, matchedPseudo!)) return;
          } else if (matched.size > 1) {
            const ordered = [...matched].sort(
              (a, b) => a[0].index - b[0].index,
            );
            for (const [entry, matchedPseudo] of ordered) {
              if (checkCandidate(entry, matchedPseudo)) return;
            }
          }
        }
      }
      visit(rule.value.rules ?? [], tracks, false);
    }
  };
  transform({
    filename: "composition.css",
    code: Buffer.from(css),
    visitor: {
      StyleSheet(sheet) {
        visit(sheet.rules, false, true);
      },
    },
  });
  return refusal;
}

/**
 * Sweeps `[start, end)` spans across monotonically increasing boundaries, keeping active items in
 * `compare` order (breaking ties by original input order).
 */
function createIntervalSweep<T extends { start: number; end: number }>(
  items: readonly T[],
  rangeStart: number,
  rangeEnd: number,
  compare?: (a: T, b: T) => number,
): (at: number) => readonly T[] {
  type Entry = { item: T; order: number };
  const relevant: Entry[] = [];
  for (let order = 0; order < items.length; order++) {
    const item = items[order]!;
    if (item.start < item.end && item.end > rangeStart && item.start < rangeEnd)
      relevant.push({ item, order });
  }
  if (relevant.length === 0) {
    const empty: readonly T[] = [];
    return () => empty;
  }
  const orderEntries = compare
    ? (a: Entry, b: Entry) => compare(a.item, b.item) || a.order - b.order
    : (a: Entry, b: Entry) => a.order - b.order;
  const byStart = relevant.toSorted((a, b) => a.item.start - b.item.start);
  const byEnd = relevant.toSorted((a, b) => a.item.end - b.item.end);
  const activeEntries: Entry[] = [];
  const active: T[] = [];
  let addCursor = 0;
  let removeCursor = 0;

  const findIndex = (entry: Entry) => {
    let low = 0;
    let high = activeEntries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (orderEntries(activeEntries[mid]!, entry) < 0) low = mid + 1;
      else high = mid;
    }
    return low;
  };

  return (at: number) => {
    while (addCursor < byStart.length && byStart[addCursor]!.item.start <= at) {
      const entry = byStart[addCursor++]!;
      if (entry.item.end > at) {
        const index = findIndex(entry);
        activeEntries.splice(index, 0, entry);
        active.splice(index, 0, entry.item);
      }
    }
    while (removeCursor < byEnd.length && byEnd[removeCursor]!.item.end <= at) {
      const entry = byEnd[removeCursor++]!;
      const index = findIndex(entry);
      if (activeEntries[index] === entry) {
        activeEntries.splice(index, 1);
        active.splice(index, 1);
      }
    }
    return active;
  };
}

export const seconds = (value: string | undefined) => {
  if (value === undefined || !/^\s*\d+(\.\d+)?\s*$/.test(value)) return null;
  return Number(value);
};

const TRANSITION_ATTRIBUTE =
  /^data-transition-(in|out)(-duration|-align|-under)?$/;

/** Accept the generated region sheet only when its inputs still match the saved document. */
export function regionFrames(
  html: string,
  css: string,
  root: Element,
  fps: Fps,
  width: number,
  height: number,
) {
  const ids = new Set<string>();
  const uniqueIds = (element: Element): boolean => {
    const id = attribute(element, "id");
    if (id && ids.has(id)) return false;
    if (id) ids.add(id);
    return elements(element).every(uniqueIds);
  };
  if (!uniqueIds(root)) return null;
  try {
    const parsed = parseComposition(html, emptyTimelineSettings());
    // The saved sheet leaves out regions on hidden tracks. The document marks a visual clip on a
    // hidden track, and only those, with `data-cutroom-track-hidden`.
    const hidden = new Set(
      parsed.timeline.clips.flatMap((clip) =>
        parsed.elements.get(clip.id)?.attrs["data-cutroom-track-hidden"] !==
        undefined
          ? [clip.track]
          : [],
      ),
    );
    const timeline = {
      ...parsed.timeline,
      tracks: parsed.timeline.tracks.map((track) =>
        hidden.has(track.index) ? { ...track, enabled: false } : track,
      ),
    };
    if (timeline.fps.num * fps.den !== fps.num * timeline.fps.den) return null;
    const size = { width, height };
    if (regionStyle(timeline, size)?.css !== css) return null;
    const spans = timeline.clips.flatMap(
      ({ id, label, enabled, track, start, duration, region }) =>
        enabled && !hidden.has(track) && region
          ? [
              {
                start,
                end: start + duration,
                zoom: region.effect === "zoom",
                reason:
                  region.effect === "blur"
                    ? `Blur on "${label ?? id}" reads underlying footage`
                    : `${region.effect === "highlight" ? "Highlight" : "Zoom"} on "${label ?? id}" affects underlying footage`,
              },
            ]
          : [],
    );
    const zooms = new Map(
      [...regionZooms(timeline, size)].map(([clip, zoom]) => [
        clip.id,
        { zoom, start: elementSpan(clip).start },
      ]),
    );
    /** Where a zoom puts the picture of clip `id` at `frame`, as the runtime runs it from its element's start. */
    const zoomed = (id: string, frame: number) => {
      const found = zooms.get(id);
      return found
        ? zoomAt(
            found.zoom,
            Math.max(0, frameTime(frame, fps) - toSeconds(found.start, fps)),
            fps,
            size,
          )
        : undefined;
    };
    return { spans, zoomed };
  } catch {
    return null;
  }
}

const activeGrade = (grade: Grade | null) =>
  grade?.details && !grade.details.vignette ? colourOnly(grade) : grade;

/** The empty markup Cutroom writes for a colour-only adjustment, the timeline's look included. */
const ADJUSTMENT_ATTRIBUTES = new Set([
  "id",
  "class",
  "data-start",
  "data-duration",
  "data-track-index",
  "data-timeline-label",
  "data-hf-id",
  ADJUSTMENT_ATTRIBUTE,
  GRADE_ATTRIBUTE,
  LOOK_ATTRIBUTE,
]);

/**
 * Plans the frames FFmpeg can draw directly from source, including colour-only adjustments on
 * a composite this planner already knows how to draw. Anything this cannot prove the browser would draw
 * the same way returns a reason instead, and the export uses frame capture.
 */
export function planDirectExport(
  html: string,
  fps: Fps,
  range: Frames | null,
  libraries?: ReadonlySet<string>,
  /** Why a scene needs the whole frame, by host id. */
  scenes?: ReadonlyMap<string, string>,
  /** The layout steps of each held video, by id, as read back against its keyframes. */
  held?: ReadonlyMap<string, SceneSteps>,
  /** The pixel size of each video whose shape differs from the frame's, by `src`. */
  shapes?: ReadonlyMap<string, Size>,
): DirectPlan | DirectPlanRefusal {
  const document = parse(html);
  const page = elements(document).find((element) => element.tagName === "html");
  const head =
    page && elements(page).find((element) => element.tagName === "head");
  const body =
    page && elements(page).find((element) => element.tagName === "body");
  if (!page || !head || !body)
    return { reason: "the page has no head or body" };
  const toFrame = (time: number) => (time * fps.num) / fps.den;
  /** A boundary the runtime draws from: within a thousandth of a frame counts as on it. */
  const frameAt = (time: number) => {
    const frame = toFrame(time);
    return Math.abs(frame - Math.round(frame)) < 1e-3
      ? Math.round(frame)
      : null;
  };

  const strayText = (node: DefaultTreeAdapterTypes.ParentNode) =>
    node.childNodes.some(
      (child) =>
        defaultTreeAdapter.isTextNode(child) && child.value.trim() !== "",
    );
  const roots = elements(body);
  const root = roots[0];
  if (
    roots.length !== 1 ||
    !root ||
    attribute(root, "data-composition-id") === undefined
  )
    return { reason: "the body holds more than the composition" };
  if (strayText(body) || strayText(root))
    return { reason: "the composition has text outside a clip" };
  const active = activeContent(root);
  if (active) return { reason: active };
  for (const element of [page, body])
    if (element.attrs.some((entry) => entry.name !== "lang"))
      return { reason: `<${element.tagName}> has attributes` };
  const unknown = unknownRootAttribute(root);
  if (unknown) return { reason: `the composition has ${unknown.name}` };
  const width = Number(attribute(root, "data-width"));
  const height = Number(attribute(root, "data-height"));
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width % 2 ||
    height % 2
  )
    return { reason: "the composition size is not an even number of pixels" };

  const styles: string[] = [];
  let transitions = false;
  let regions = false;
  let keyframed = false;
  const effects: (Frames & Refusal)[] = [];
  const zoomSpans: (Frames & Refusal)[] = [];
  let zoomed:
    | ((id: string, frame: number) => ReturnType<typeof zoomAt> | undefined)
    | undefined;
  // Titles, captions and scenes each draw on their own transparent layer over the footage.
  const rootElements = elements(root);
  const overlayClips = new Set(
    rootElements.filter(
      (element) =>
        attribute(element, TITLE_ATTRIBUTE) !== undefined ||
        attribute(element, "data-composition-src") !== undefined ||
        attribute(element, "data-composition-id") !== undefined,
    ),
  );
  const titleSheet = overlayClips.size
    ? titleStyle([], declaredFonts(html))
    : undefined;
  const trackLayer =
    "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>";
  const trackSheet =
    titleSheet &&
    trackStackingStyle(
      attribute(root, "data-composition-id")!,
      rootElements.flatMap((element) => {
        const track = Number(attribute(element, "data-track-index"));
        return element.tagName !== "audio" && Number.isInteger(track)
          ? [track]
          : [];
      }),
    );
  let foregroundRefusal: string | undefined;
  for (const element of elements(head)) {
    if (element.tagName === "meta" || element.tagName === "title") continue;
    if (element.tagName === "style") {
      const css = element.childNodes
        .filter(defaultTreeAdapter.isTextNode)
        .map((node) => node.value)
        .join("")
        .trim();
      const marker = element.attrs[0];
      if (element.attrs.length === 1 && marker) {
        if (
          marker.name === TRANSITION_STYLE_ATTRIBUTE &&
          `<style ${marker.name}="${marker.value}">\n${css}\n</style>` ===
            transitionStyle()
        ) {
          transitions = true;
          continue;
        }
        if (isKeyframeSheet(element, root, fps)) {
          keyframed = true;
          continue;
        }
        if (marker.name === REGION_STYLE_ATTRIBUTE && marker.value === "1") {
          const sheet = regionFrames(html, css, root, fps, width, height);
          if (sheet) {
            regions = true;
            for (const span of sheet.spans)
              (span.zoom ? zoomSpans : effects).push(span);
            zoomed = sheet.zoomed;
            continue;
          }
        }
      }
      if (titleSheet) {
        const attrs = element.attrs
          .map(({ name, value }) =>
            value ? ` ${name}="${value}"` : ` ${name}`,
          )
          .join("");
        const sheet = `<style${attrs}>${element.childNodes
          .filter(defaultTreeAdapter.isTextNode)
          .map(({ value }) => value)
          .join("")}</style>`;
        if (
          sheet !== titleSheet &&
          sheet !== trackLayer &&
          sheet !== trackSheet &&
          !staticPageStyle(css)
        )
          foregroundRefusal =
            "authored CSS can change how the title and footage draw together";
      }
      styles.push(css);
      continue;
    }
    if (element.tagName === "script") {
      const src = attribute(element, "src");
      if (
        src &&
        libraries?.has(src) &&
        !element.childNodes.length &&
        element.attrs.length === 1
      )
        continue;
      if (src)
        return { reason: `The timeline loads an authored script at "${src}"` };
    }
    return { reason: `the head has a <${element.tagName}>` };
  }

  type Clip = {
    element: Element;
    /** The clip as the page writes it. A placement within it gets an `element` of its own. */
    source: Element;
    start: number;
    end: number;
    order: number;
    level: number;
    /** Where the clip starts, when this entry is one held placement within it. */
    origin: number;
    /** The seconds already played when it first shows, for a clip starting between frames. */
    lead: number;
    track: number;
    trackAttr: string;
    /** Where its own keyframes put its picture at a frame. */
    punch?: (frame: number) => Punch;
    id: string | undefined;
    name: string;
    overlay: boolean;
    cutout: boolean;
  };
  type PictureLayer = SourceLayer & { clip: Clip };
  const visual: Clip[] = [];
  const dissolves: (Frames &
    Refusal & { element: Element; edge: "in" | "out" })[] = [];
  const adjustments: (Frames & { track: number; grade: Grade })[] = [];
  const pictures: Element[] = [];
  const cutouts = new Set<Element>();
  const colorGroups = new Map<string, string | undefined>();
  const ids = new Set([attribute(root, "id")]);
  const stacking = newStacking();
  const declared = seconds(attribute(root, "data-duration"));
  if (declared === null)
    return { reason: "the composition has no fixed length" };
  let end = 0;
  for (const element of rootElements) {
    if (scriptAnchor(element)) continue;
    const id = attribute(element, "id");
    const hidden = attribute(element, "data-hidden") !== undefined;
    if (titleSheet) {
      if (id && ids.has(id))
        foregroundRefusal = `"${id}" appears more than once`;
      if (id) ids.add(id);
    }
    if (
      element.tagName === "audio" &&
      (attribute(element, "style") !== undefined ||
        attribute(element, "controls") !== undefined)
    )
      foregroundRefusal = `"${id ?? "Audio"}" can draw on the timeline`;
    if (element.tagName === "hf-audio-group" && element.childNodes.length === 0)
      continue;
    if (
      element.tagName === "hf-color-group" &&
      element.childNodes.length === 0
    ) {
      if (id) colorGroups.set(id, attribute(element, GRADE_ATTRIBUTE));
      continue;
    }
    if (hidden) continue;
    const start = seconds(attribute(element, "data-start"));
    const duration = seconds(attribute(element, "data-duration"));
    if (start === null || duration === null)
      return {
        reason: `${attribute(element, "id") ?? element.tagName} has no fixed start and duration`,
      };
    // A plain clip starting between frames first shows on the next one, already partway in.
    const plain =
      !regions &&
      (element.tagName === "video" || element.tagName === "img") &&
      !element.attrs.some(
        ({ name }) =>
          name === KEYFRAMES_ATTRIBUTE ||
          name === BACKGROUND_ATTRIBUTE ||
          TRANSITION_ATTRIBUTE.test(name),
      );
    const between =
      frameAt(start) === null || frameAt(start + duration) === null
        ? `${id ?? element.tagName} starts or ends between frames`
        : undefined;
    if (between && !declared) return { reason: between };
    const first =
      frameAt(start) ??
      (plain ? Math.ceil(toFrame(start)) : Math.floor(toFrame(start)));
    const last =
      frameAt(start + duration) ?? Math.ceil(toFrame(start + duration));
    const lead =
      frameAt(start) === null ? (first * fps.den) / fps.num - start : 0;
    end = Math.max(end, last);
    if (element.tagName === "audio") continue;
    if (between && !plain)
      effects.push({ start: first, end: last, reason: between });
    const motion = keyframed
      ? attribute(element, KEYFRAMES_ATTRIBUTE)
      : undefined;
    const steps = id === undefined ? undefined : held?.get(id);
    if (element.tagName === "video" || element.tagName === "img")
      pictures.push(element);
    if (
      element.tagName === "video" &&
      attribute(element, BACKGROUND_ATTRIBUTE) !== undefined &&
      attribute(element, "src")?.startsWith(`${EXPORT_FOLDER}/`)
    )
      cutouts.add(element);
    const layer = attribute(element, ADJUSTMENT_ATTRIBUTE) !== undefined;
    const adjustment = isGradedAdjustment(element);
    const region = attribute(element, REGION_ATTRIBUTE);
    // A zoom layer draws nothing itself: the accepted region sheet moves the pictures below it.
    if (
      layer &&
      !adjustment &&
      (region === undefined ||
        (regions && readRegion(region, fps)?.effect === "zoom"))
    )
      continue;
    if (adjustment) {
      const grade = readGrade(attribute(element, GRADE_ATTRIBUTE), "layer");
      const track = Number(attribute(element, "data-track-index"));
      if (
        "restriction" in grade ||
        !Number.isInteger(track) ||
        element.tagName !== "div" ||
        element.childNodes.some(
          (node) => !("value" in node) || node.value.trim(),
        ) ||
        element.attrs.some(({ name }) => !ADJUSTMENT_ATTRIBUTES.has(name))
      ) {
        effects.push({
          start: first,
          end: last,
          reason: `Adjustment "${id ?? "unnamed"}" affects underlying footage`,
        });
      } else {
        const active = activeGrade(grade.grade);
        if (!active) continue;
        pictures.push(element);
        adjustments.push({
          start: first,
          end: last,
          track,
          grade: active,
        });
      }
      continue;
    }
    const trackAttr = attribute(element, "data-track-index");
    const name =
      attribute(element, "data-timeline-label") ?? id ?? element.tagName;
    // An overlay plays its keyframes on its own layer.
    const overlay = overlayClips.has(element);
    const whole = [{ element, start: first, end: last }];
    const punched =
      motion !== undefined && !overlay && !steps
        ? punchIn(element, motion, first, last, fps, { width, height })
        : null;
    const parts =
      motion === undefined || overlay
        ? whole
        : steps
          ? element.tagName === "video" &&
            heldPlacements(element, motion, steps, first, last, fps, height)
          : punched && [{ ...punched, start: first, end: last }];
    if (!parts)
      effects.push({
        start: first,
        end: last,
        reason: `The motion on "${name}" needs the browser`,
      });
    for (const part of parts || whole)
      visual.push({
        ...part,
        source: element,
        origin: first,
        lead,
        order: visual.length,
        level: 0,
        track: Number(trackAttr),
        trackAttr: trackAttr ?? "",
        id,
        name,
        overlay,
        cutout: cutouts.has(element),
      });
    if (transitions) {
      for (const edge of ["in", "out"] as const) {
        const kind = attribute(element, `data-transition-${edge}`);
        if (kind !== "dissolve" && kind !== "dip") continue;
        if (
          kind === "dissolve" &&
          attribute(element, `data-transition-${edge}-under`) !== undefined
        )
          continue;
        const length = seconds(
          attribute(element, `data-transition-${edge}-duration`),
        );
        // CSS starts the outgoing animation at the element's end minus its duration.
        // If the attribute is not on Cutroom's frame grid, let the browser draw this clip.
        const count = length === null ? null : frameAt(length);
        const reason = `The ${kind} on "${id ?? "a clip"}" needs the whole frame`;
        if (count === null || count > last - first)
          effects.push({ start: first, end: last, reason });
        else if (count > 0) {
          const span =
            edge === "in"
              ? { start: first, end: first + count, reason }
              : { start: last - count, end: last, reason };
          if (kind === "dissolve") dissolves.push({ ...span, element, edge });
          else effects.push(span);
        }
      }
    }
    if (inlineLevel(element) === null) stacking.authored = true;
  }
  for (const video of pictures)
    if (
      video.tagName === "video" &&
      attribute(video, "muted") === undefined &&
      attribute(video, "data-has-audio") !== "false"
    )
      return { reason: `${attribute(video, "id")} plays its own sound` };

  const durationFrames =
    declared > 0 ? Math.ceil(toFrame(declared) - 1e-3) : end;
  const frames = range ?? { start: 0, end: durationFrames };
  if (frames.end > durationFrames || frames.start >= frames.end)
    return { reason: "the range is outside the composition" };

  const protectedIndex = indexProtectedElements([
    { element: page, clip: false },
    { element: body, clip: false },
    { element: root, clip: false },
    ...pictures.map((element) => ({ element, clip: true })),
  ]);
  for (const css of styles) {
    try {
      const refusal = checkStylesheetIndexed(
        css,
        protectedIndex,
        stacking,
        stylesFor({ width, height }),
        regions || transitions,
      );
      if (refusal) return { reason: refusal };
    } catch {
      return { reason: "The timeline has a stylesheet Cutroom could not read" };
    }
  }

  const colour = pageColour(stacking.backgrounds, { page, body });
  // Clips paint by their track layer's z-index, then in document order. Any other z-index
  // could reorder them, so frames with more than one clip then go to the browser.
  for (const clip of visual) {
    clip.level =
      inlineLevel(clip.source) ?? stacking.trackZ.get(clip.trackAttr) ?? 0;
  }
  const boundarySet = new Set<number>([frames.start, frames.end]);
  const addBoundaries = (spans: readonly { start: number; end: number }[]) => {
    for (const span of spans) {
      if (span.start > frames.start && span.start < frames.end)
        boundarySet.add(span.start);
      if (span.end > frames.start && span.end < frames.end)
        boundarySet.add(span.end);
    }
  };
  addBoundaries(visual);
  addBoundaries(effects);
  addBoundaries(zoomSpans);
  addBoundaries(adjustments);
  addBoundaries(dissolves);
  const boundaries = [...boundarySet].sort((a, b) => a - b);

  const advanceVisual = createIntervalSweep(
    visual,
    frames.start,
    frames.end,
    (a, b) => a.level - b.level,
  );
  const advanceAdjustments = createIntervalSweep(
    adjustments,
    frames.start,
    frames.end,
  );
  const advanceEffects = createIntervalSweep(effects, frames.start, frames.end);
  const advanceDissolves = createIntervalSweep(
    dissolves,
    frames.start,
    frames.end,
  );
  const advanceZooms = createIntervalSweep(zoomSpans, frames.start, frames.end);

  type PlacedClipResult =
    | (PlacedPicture & {
        src: string;
        mediaStart: number;
      })
    | Refusal;
  const placedCache = new Map<Element, PlacedClipResult>();
  const basePlacement = (clip: Clip): PlacedClipResult => {
    const kept = placedCache.get(clip.element);
    if (kept) return kept;
    const shown = placedByPage(clip.element, stacking, clip.source);
    const element =
      regions || transitions
        ? {
            ...shown,
            attrs: shown.attrs.filter(
              ({ name }) =>
                !(regions && name === REGION_ATTRIBUTE) &&
                !(transitions && TRANSITION_ATTRIBUTE.test(name)),
            ),
          }
        : shown;
    const placed = placedClip(
      element,
      {
        width,
        height,
        beneath: null,
        shape: shapes?.get(attribute(clip.element, "src") ?? ""),
      },
      colorGroups,
      clip.cutout,
    );
    const result: PlacedClipResult =
      "reason" in placed
        ? placed
        : {
            src: attribute(clip.element, "src")!,
            mediaStart:
              seconds(attribute(clip.element, "data-media-start") ?? "0")! +
              clip.lead,
            ...placed,
          };
    placedCache.set(clip.element, result);
    return result;
  };
  const blendCache = new Map<Element, boolean>();
  const blends = (element: Element): boolean => {
    const kept = blendCache.get(element);
    if (kept !== undefined) return kept;
    const result =
      /mix-blend-mode|backdrop-filter/.test(
        attribute(element, "style") ?? "",
      ) || elements(element).some(blends);
    blendCache.set(element, result);
    return result;
  };

  const box = { left: 0, top: 0, right: width, bottom: height, width, height };
  const segments: DirectPlan["segments"] = [];
  let reason: string | undefined;
  for (let index = 0; index < boundaries.length - 1; index++) {
    const start = boundaries[index]!;
    const end = boundaries[index + 1]!;
    // A cutout can sit on either side of a title. At the bottom it shows the page colour.
    const stacked = advanceVisual(start);
    const top = stacked.at(-1);
    const activeAdjustments = advanceAdjustments(start);
    let below = -1;
    for (let position = stacked.length - 1; position >= 0; position--) {
      const clip = stacked[position]!;
      if (!clip.overlay && (position === 0 || !clip.cutout)) {
        below = position;
        break;
      }
    }
    const hasForegrounds = below < stacked.length - 1;
    const foregrounds = hasForegrounds ? stacked.slice(below + 1) : [];
    const underneath = below >= 0 ? stacked[below] : undefined;
    const overlayTracks = hasForegrounds
      ? foregrounds.map((clip) => clip.track)
      : [];
    const track = top ? top.track : Number.NaN;
    const underneathTrack = underneath ? underneath.track : Number.NaN;
    const effect = advanceEffects(start)[0];
    const fading = advanceDissolves(start);
    const place = (clip: Clip): PlacedClipResult => {
      if (clip.cutout && fading.length > 0) {
        const fade = fading.find((span) => span.element === clip.source);
        if (fade) return fade;
      }
      return basePlacement(clip);
    };
    // A zoom punches into the full-frame video it magnifies, on either side of a dissolve. A
    // zoomed still, placed clip or title goes to the browser.
    const zooming = advanceZooms(start)[0];
    const regionZoom = (clip: Clip) =>
      zoomRuns((frame) => clip.id && zoomed?.(clip.id, frame));
    const zoomRuns = (punchAt: (frame: number) => Punch | "" | undefined) => {
      const runs: NonNullable<SourceSegment["zoom"]> = [];
      for (let frame = start; frame < end; frame++) {
        const at = punchAt(frame) || { scale: 1, x: 0, y: 0 };
        // Far below a pixel, so a hold is one run however its keyframes round.
        const scale = Number(at.scale.toFixed(6));
        const x = Number(at.x.toFixed(4)) + 0;
        const y = Number(at.y.toFixed(4)) + 0;
        const last = runs.at(-1);
        if (last?.scale === scale && last.x === x && last.y === y)
          last.end = frame + 1;
        else runs.push({ start: frame, end: frame + 1, scale, x, y });
      }
      return runs.some(({ scale, x, y }) => scale !== 1 || x || y)
        ? runs
        : undefined;
    };
    /**
     * The pictures that show, bottom-up: from the highest down to the first that hides everything
     * beneath it, or over the page colour when none does. A fading or blended picture hides nothing,
     * and nor does a still until the server reads its size. Several pictures draw together only unrotated
     * and opaque or blended, with at most one fading over the ones beneath it, which a colour adjustment
     * grades together.
     */
    const pictureStack = (
      clips: readonly Clip[],
      count: number,
    ): PictureLayer[] | Refusal => {
      const layers: PictureLayer[] = [];
      let covered = false;
      for (let position = count - 1; position >= 0; position--) {
        const clip = clips[position]!;
        if (layers.length === 4)
          return { reason: "More than four pictures show at once" };
        const drawn = place(clip);
        if ("reason" in drawn) return drawn;
        const region = zooming && regionZoom(clip);
        if (region && (drawn.placement || drawn.still || clip.punch))
          return { reason: `The zoom on "${clip.name}" needs the browser` };
        if (clip.punch && drawn.placement)
          return { reason: `The motion on "${clip.name}" needs the browser` };
        const zoom = clip.punch ? zoomRuns(clip.punch) : region;
        let fade: (typeof fading)[number] | undefined;
        if (fading.length > 0) {
          for (const span of fading) {
            if (span.element !== clip.source) continue;
            // Its dissolves in and out overlap, and the browser runs whichever comes last.
            if (fade) return fade;
            fade = span;
          }
        }
        layers.unshift({
          clip,
          ...drawn,
          ...(zoom && { zoom }),
          ...(fade && {
            dissolve: {
              start: fade.start,
              frames: fade.end - fade.start,
              edge: fade.edge,
            },
          }),
        });
        const { placement, shape } = drawn;
        const content = shape ? contentRect(shape.fit, shape, box) : box;
        covered =
          !fade &&
          !drawn.cutout &&
          !drawn.still &&
          !drawn.blend &&
          (!placement ||
            coversFrame(
              placement,
              visibleRect(content, placement.crop, box)!,
              box,
            ));
        if (covered) break;
      }
      const [bottom] = layers;
      if (!bottom) return { reason: "No clip covers the frame" };
      const id = (layer: PictureLayer) => layer.clip.id ?? "a clip";
      const faded = layers.filter((layer) => layer.dissolve);
      // A dissolve needs a picture beneath it to blend with.
      if (faded.length > 1 || bottom.dissolve)
        return fading.find((span) => span.element === faded[0]!.clip.source)!;
      if (layers.length > 1)
        for (const layer of layers) {
          if (layer.placement?.rotation)
            return { reason: `${id(layer)} is rotated over another picture` };
          if ((layer.placement?.opacity ?? 1) < 1 && !layer.blend)
            return { reason: `${id(layer)} shows what lies beneath it` };
        }
      // A blend reads finished pictures: a fade in the stack, or a grade that skips the page
      // colour, would have to be drawn before it.
      const blended = layers.find((layer) => layer.blend);
      if (
        blended &&
        (bottom.blend ||
          faded.length ||
          (!covered && activeAdjustments.length > 0))
      )
        return { reason: `${id(blended)} blends with the picture beneath it` };
      if (!covered) {
        if (!colour && !bottom.still)
          return { reason: `${id(bottom)} shows what lies beneath it` };
        bottom.placement = { ...bottom.placement!, beneath: colour };
      }
      if (activeAdjustments.length && layers.length > 1) {
        const tracks = layers.map(({ clip }) => clip.track);
        if (!tracks.every(Number.isInteger))
          return { reason: "A colour adjustment has authored layer order" };
        if (
          activeAdjustments.some(
            (layer) => layer.track > tracks[0]! && layer.track < tracks.at(-1)!,
          )
        )
          return { reason: "A colour adjustment lies between pictures" };
        if (!covered && faded.length)
          return {
            reason:
              "A colour adjustment grades a dissolve over the page colour",
          };
      }
      return layers;
    };
    let overlays: SourceSegment["overlays"];
    let drawn: PictureLayer[] | Refusal;
    if (effect) drawn = effect;
    else if (
      activeAdjustments.length > 0 &&
      (!Number.isInteger(track) ||
        stacking.authored ||
        stacked.some(({ source }) => inlineLevel(source) !== undefined))
    )
      drawn = { reason: "A colour adjustment has authored layer order" };
    else if (!top) drawn = { reason: "No clip covers the frame" };
    else if (stacked.length > 1 && stacking.authored)
      drawn = {
        reason: `${stacked
          .toSorted((a, b) => a.order - b.order)
          .map(({ id, element }) => `"${id ?? element.tagName}"`)
          .join(", ")} have authored layer order`,
      };
    // An overlay under an opaque full-frame clip is hidden, like any other lower clip.
    else if (hasForegrounds) {
      // An overlay captured alone over transparency can't blend with the footage beneath it.
      const overlayRefusal = (clip: Clip) =>
        scenes?.get(clip.id ?? "") ??
        (blends(clip.element)
          ? "it blends with the picture beneath it"
          : undefined);
      const backdrop = foregrounds.find((clip) => overlayRefusal(clip));
      const label = (backdrop ?? foregrounds.at(-1)!).name;
      const base = pictureStack(stacked, below + 1);
      const lowest = Math.min(...overlayTracks);
      const unsupported =
        foregroundRefusal ??
        (backdrop && overlayRefusal(backdrop)) ??
        (foregrounds.some((clip) => !clip.id) ? "it has no id" : undefined) ??
        (!("reason" in base) && base.some((layer) => layer.still)
          ? "it sits over a still"
          : undefined) ??
        (activeAdjustments.length &&
        ![underneathTrack, ...overlayTracks].every(Number.isInteger)
          ? "a colour adjustment has authored layer order"
          : undefined) ??
        (activeAdjustments.some(
          (layer) => layer.track > lowest && layer.track < track,
        )
          ? "a colour adjustment lies between overlays"
          : undefined);
      const blended =
        !("reason" in base) &&
        fading.length > 0 &&
        fading.find(({ element }) =>
          base.some((layer) => layer.clip.source === element),
        );
      if ("reason" in base) drawn = base;
      else if (blended) drawn = blended;
      else if (unsupported)
        drawn = {
          reason: `"${label}" needs the whole frame because ${unsupported}`,
        };
      else {
        drawn = base;
        overlays = [];
        let pictures = base.length;
        for (const clip of foregrounds) {
          if (!clip.cutout) {
            overlays.push(clip.id!);
            continue;
          }
          const cutout = place(clip);
          if ("reason" in cutout) {
            drawn = cutout;
            break;
          }
          if (++pictures > 4) {
            drawn = { reason: "More than four pictures show at once" };
            break;
          }
          overlays.push({
            ...cutout,
            cutout: true,
            clipStart: clip.origin,
          });
        }
      }
    } else drawn = pictureStack(stacked, stacked.length);
    // Names the zoomed overlay the browser must draw, since another zoom may cover the frame too.
    const unzoomable =
      zooming && overlays && foregrounds.find((clip) => regionZoom(clip));
    if (unzoomable)
      drawn = {
        reason: `The zoom on "${unzoomable.name}" needs the browser`,
      };
    const capture = (why: string) => {
      const previous = segments.at(-1);
      reason ??= why;
      if (previous?.kind === "capture" && previous.reason === why)
        previous.end = end;
      else segments.push({ kind: "capture", start, end, reason: why });
    };
    if ("reason" in drawn) {
      capture(drawn.reason);
      continue;
    }
    const { clip: picture, ...layer } = drawn.at(-1)!;
    const under =
      drawn.length > 1
        ? drawn
            .slice(0, -1)
            .map(({ clip, ...layer }) => ({ ...layer, clipStart: clip.origin }))
        : [];
    // A fully covering picture hides every lower grade, so the grades between it and the title,
    // or above it when there is none, see only that picture. Grades above a title see both.
    const gradesBetween = (floor: number, ceiling: number) => {
      if (activeAdjustments.length === 0) return [];
      const byTrack = new Map<number, Grade>();
      for (const layer of activeAdjustments)
        if (layer.track > floor && layer.track < ceiling)
          byTrack.set(layer.track, layer.grade);
      return [...byTrack].sort(([a], [b]) => a - b).map(([, grade]) => grade);
    };
    const pictureTrack = overlays ? underneathTrack : track;
    const grades = gradesBetween(
      pictureTrack,
      overlays ? Math.min(...overlayTracks) : Infinity,
    );
    const overTitle = overlays ? gradesBetween(track, Infinity) : [];
    const last = grades.at(-1) ?? layer.grade;
    const vignette = last?.details?.vignette ? last.details : undefined;
    if (
      drawn.some(({ grade }) => grade?.details?.vignette && grade !== last) ||
      grades.some((grade) => grade.details?.vignette && grade !== last) ||
      overTitle.some((grade) => grade.details?.vignette) ||
      overlays?.some(
        (item) => typeof item !== "string" && item.grade?.details?.vignette,
      ) ||
      (vignette &&
        (under.length ||
          overlays ||
          layer.placement ||
          layer.shape ||
          layer.zoom ||
          layer.dissolve ||
          layer.still ||
          layer.cutout))
    ) {
      capture("The vignette needs the composited picture");
      continue;
    }
    if (vignette && last) {
      const colour = colourOnly(last);
      if (layer.grade === last) {
        if (colour) layer.grade = colour;
        else delete layer.grade;
      } else {
        grades.pop();
        if (colour) grades.push(colour);
      }
    }
    segments.push({
      kind: "source",
      start,
      end,
      ...layer,
      ...(vignette && { vignette }),
      ...(picture.origin !== start && { clipStart: picture.origin }),
      ...(under.length && { under }),
      ...(overlays && { overlays }),
      ...(grades.length && { adjustments: grades }),
      ...(overTitle.length && { overTitle }),
    });
  }
  if (!segments.some((segment) => segment.kind === "source"))
    return {
      reason: reason ?? "No frame shows a plain video",
      captures: segments.filter((segment) => segment.kind === "capture"),
    };
  return { width, height, durationFrames, frames, segments };
}

/** Whether `style` is Cutroom's keyframe sheet exactly as the root's clips generate it. */
export function isKeyframeSheet(style: Element, root: Element, fps: Fps) {
  const [marker] = style.attrs;
  if (style.attrs.length !== 1 || marker?.name !== KEYFRAME_STYLE_ATTRIBUTE)
    return false;
  const css = style.childNodes
    .filter(defaultTreeAdapter.isTextNode)
    .map((node) => node.value)
    .join("")
    .trim();
  return (
    `<style ${marker.name}="${marker.value}">\n${css}\n</style>` ===
    keyframeStyle(
      elements(root).flatMap(
        (element) => attribute(element, KEYFRAMES_ATTRIBUTE) ?? [],
      ),
      fps,
    )
  );
}

/** A full-frame picture scaled about the frame's top left, then moved by `x` and `y` pixels. */
type Punch = Pick<ReturnType<typeof zoomAt>, "scale" | "x" | "y">;

/**
 * A full-frame video whose keyframes only punch in, by position and an even scale that keep the
 * frame covered, as the clip without them and where they put its picture at each frame. Null for
 * any other motion.
 */
function punchIn(
  element: Element,
  motion: string,
  first: number,
  last: number,
  fps: Fps,
  frame: Size,
) {
  if (element.tagName !== "video") return null;
  const keyframes = readKeyframes(motion, fps);
  if (!keyframes || keyframesAttribute(keyframes, fps) !== motion) return null;
  const { position, scale, ...other } = keyframes;
  // A clip placed another way too needs more than a punch-in.
  if (
    Object.keys(other).length ||
    readClipStyle(attribute(element, "style") ?? "").scaleX !== null ||
    attribute(element, "data-x") !== undefined ||
    attribute(element, "data-y") !== undefined
  )
    return null;
  const punch = (at: number): Punch => {
    const local = at - first;
    const { x, y } = position
      ? trackValueAt("position", position, local)
      : { x: 0, y: 0 };
    const size = scale ? trackValueAt("scale", scale, local).x : 1;
    // The browser scales about the frame's centre.
    return {
      scale: size,
      x: x + (frame.width / 2) * (1 - size),
      y: y + (frame.height / 2) * (1 - size),
    };
  };
  if (scale?.some(({ value }) => value.x !== value.y)) return null;
  const short = 1e-6;
  for (let at = first; at < last; at++) {
    const { scale, x, y } = punch(at);
    if (
      Math.max(x, y) > short ||
      x + frame.width * (scale - 1) < -short ||
      y + frame.height * (scale - 1) < -short
    )
      return null;
  }
  return {
    element: {
      ...element,
      attrs: element.attrs.filter(({ name }) => name !== KEYFRAMES_ATTRIBUTE),
    },
    punch,
  };
}

const HELD = new Set(["position", "scale", "crop"]);
export type SceneSteps = NonNullable<Clip["sceneSteps"]>;

/**
 * A held video, whose only motion is the Hold keyframes on position, scale and crop its layout
 * compiles to, as the clip in each interval between its keyframes with that interval's placement
 * written statically, leaving out intervals cropped away entirely. Null for any other motion.
 */
export function heldPlacements(
  element: Element,
  motion: string,
  steps: SceneSteps,
  first: number,
  last: number,
  fps: Fps,
  height: number,
) {
  const keyframes = readKeyframes(motion, fps);
  if (!keyframes || keyframesAttribute(keyframes, fps) !== motion) return null;
  const tracks = Object.entries(keyframes);
  if (
    tracks.some(
      ([property, track]) =>
        !HELD.has(property) ||
        track.slice(0, -1).some(({ ease }) => ease !== "hold"),
    )
  )
    return null;
  const style = attribute(element, "style") ?? "";
  const still = readClipStyle(style);
  if (
    still.scaleX !== null ||
    still.crop !== null ||
    still.rotation !== null ||
    attribute(element, "data-x") !== undefined ||
    attribute(element, "data-y") !== undefined
  )
    return null;
  const at = <T extends { frame: number }>(list: readonly T[], frame: number) =>
    list.findLast((entry) => entry.frame <= frame) ?? list[0]!;
  const changes = [
    ...new Set([
      0,
      ...tracks.flatMap(([, track]) => track.map((k) => k.frame)),
    ]),
  ]
    .filter((frame) => frame >= 0 && frame < last - first)
    .sort((a, b) => a - b);
  const kept = element.attrs.filter(
    ({ name }) =>
      name !== KEYFRAMES_ATTRIBUTE && name !== STEPS && name !== "style",
  );
  return changes.flatMap((frame, index) => {
    const position = keyframes.position && at(keyframes.position, frame).value;
    const scale = keyframes.scale && at(keyframes.scale, frame).value;
    const crop = keyframes.crop && at(keyframes.crop, frame).value;
    if (crop && crop.top + crop.bottom >= height) return [];
    // The interval's scene decides how its crop may round, as a scene clip's does.
    const scene = at(steps, frame).value;
    const placed = [
      style,
      ...(scale ? [keyframeCss("scale", scale).join(": ")] : []),
      ...(crop ? [keyframeCss("crop", crop).join(": ")] : []),
    ]
      .filter(Boolean)
      .join("; ");
    return [
      {
        element: {
          ...element,
          attrs: [
            ...kept,
            { name: "style", value: placed },
            ...(position
              ? [
                  { name: "data-x", value: String(position.x) },
                  { name: "data-hf-edit-base-x", value: "0" },
                  { name: "data-y", value: String(position.y) },
                  { name: "data-hf-edit-base-y", value: "0" },
                ]
              : []),
            ...(typeof scene === "string"
              ? [{ name: SCENE_ATTRIBUTE, value: scene }]
              : []),
          ],
        },
        start: first + frame,
        end: first + (changes[index + 1] ?? last - first),
      },
    ];
  });
}

/** A `background` or `background-color` that paints one opaque colour, as `#rrggbb`. */
function solidColour(declaration: Declaration) {
  const colour =
    declaration.property === "background-color"
      ? declaration.value
      : declaration.property === "background" &&
          declaration.value.length === 1 &&
          declaration.value[0]!.image.type === "none"
        ? declaration.value[0]!.color
        : undefined;
  if (typeof colour !== "object" || colour.type !== "rgb" || colour.alpha !== 1)
    return null;
  return `#${[colour.r, colour.g, colour.b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The colour the browser paints beneath every clip. Only known when the page or body sets one,
 * since the canvas takes it from them, and every background that may reach the page, body or
 * composition root is that same opaque colour.
 */
export function pageColour(
  found: Stacking["backgrounds"],
  { page, body }: { page: Element; body: Element },
) {
  if (!found.some(({ element }) => element === page || element === body))
    return null;
  const colours = new Set(
    found.map(({ declaration }) => solidColour(declaration)),
  );
  const [colour] = colours;
  return colours.size === 1 && colour ? colour : null;
}

type PlacedPicture = Pick<
  SourceSegment,
  "still" | "shape" | "placement" | "grade" | "cutout" | "blend"
>;

/**
 * A video or image clip as Cutroom places it: a box filling the frame, plus the inspector's
 * Position, Scale, Rotation, Crop and Opacity. A video drawn as a plain copy carries
 * no placement. Whether it covers what lies beneath is the caller's to judge: a still's coverage
 * depends on its size, which the server reads before export.
 */
export function placedClip(
  element: Element,
  frame: {
    width: number;
    height: number;
    beneath: string | null;
    previewBox?: number;
    /** The preview canvas weighs each pixel by how much of it a crop covers. */
    coverage?: boolean;
    /** A video's pixel size, when its shape differs from the frame's. */
    shape?: Size;
  },
  /** The grade of each `<hf-color-group>` in the composition, by id. */
  colorGroups: ReadonlyMap<string, string | undefined>,
  cutout = false,
): PlacedPicture | Refusal {
  const attrs: Record<string, string> = Object.create(null);
  for (const entry of element.attrs) {
    if (attrs[entry.name] === undefined) attrs[entry.name] = entry.value;
  }
  const id = attrs["id"] ?? "a clip";
  const image = element.tagName === "img";
  if (element.tagName !== "video" && !image)
    return { reason: `${id} is not a video or image` };
  const allowed = image ? IMAGE_ATTRIBUTES : VIDEO_ATTRIBUTES;
  const extra = element.attrs.find(
    (entry) =>
      !allowed.has(entry.name) &&
      !(cutout && entry.name === BACKGROUND_ATTRIBUTE) &&
      entry.name !== GRADE_ATTRIBUTE &&
      !(entry.name === "data-color-group" && colorGroups.has(entry.value)),
  );
  if (extra) return { reason: `${id} has ${extra.name}` };
  const group = attrs["data-color-group"];
  const read = readGrade(
    attrs[GRADE_ATTRIBUTE] ??
      (group === undefined ? undefined : colorGroups.get(group)),
  );
  if ("restriction" in read || needsGradeCapture(read.extras))
    return { reason: `${id} has a grade Cutroom cannot bake` };
  const active = activeGrade(read.grade);
  const grade = active ? { grade: active } : {};
  if ((attrs["class"] ?? (image ? "" : "clip")).trim() !== "clip")
    return { reason: `${id} has a class of its own` };
  if (element.childNodes.some(defaultTreeAdapter.isElementNode))
    return { reason: `${id} has child elements` };
  const src = attrs["src"];
  // The worker checks the path against the project; remote and query URLs go to the browser.
  if (!src || /^[a-z][a-z0-9+.-]*:|^\/\/|[?#]/i.test(src))
    return { reason: `${id} is not a file in the project` };
  if (seconds(attrs["data-media-start"] ?? "0") === null)
    return { reason: `${id} has an unreadable media start` };
  const { blend } = readElementStyle(attrs["style"]);
  if (blend && cutout) return { reason: `${id} is a blended cutout` };
  const styleAttr = blend
    ? (writeClipStyle(attrs["style"], { "mix-blend-mode": null }) ?? undefined)
    : attrs["style"];
  let validated: ClipStyleValidation;
  try {
    validated = validateClipStyle(
      frame.previewBox
        ? (styleAttr ?? "").replace(/width:\s*[\d.]+%/, "width:100%")
        : (styleAttr ?? ""),
      frame,
    );
  } catch {
    return { reason: `${id} has an unreadable style` };
  }
  if (!validated.boxFilling)
    return { reason: `${id} is not placed in a box filling the frame` };
  const style = readClipStyle(styleAttr);
  if (style.restriction)
    return { reason: `${id} has a transform the inspector does not write` };
  if (style.opacity === null && validated.hasOpacity)
    return { reason: `${id} has an opacity Cutroom cannot read` };
  const based = (axis: "x" | "y") =>
    attrs[`data-${axis}`] === undefined ||
    attrs[`data-hf-edit-base-${axis}`] !== undefined;
  if (!based("x") || !based("y"))
    return { reason: `${id} has a position without its baseline` };
  const crop = style.crop ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const placement: Placement = {
    x: readPosition(attrs, "x") ?? 0,
    y: readPosition(attrs, "y") ?? 0,
    scaleX: style.scaleX ?? 1,
    scaleY: style.scaleY ?? 1,
    rotation: style.rotation ?? 0,
    crop,
    opacity: style.opacity ?? 1,
    beneath: frame.beneath,
  };
  const box = {
    left: 0,
    top: 0,
    right: frame.previewBox ?? frame.width,
    bottom: frame.height,
  };
  const { fit } = validated;
  const shape = frame.shape && !image ? { fit, ...frame.shape } : undefined;
  const content = shape ? contentRect(fit, shape, frame) : box;
  const shown = visibleRect(content, crop, {
    width: box.right,
    height: frame.height,
  });
  if (
    !frame.previewBox &&
    !(frame.coverage && !image && placement.rotation === 0) &&
    !Object.values(crop).every(Number.isInteger) &&
    (image ||
      attrs[SCENE_ATTRIBUTE] !== "inset" ||
      placement.scaleX > 1 ||
      placement.scaleY > 1 ||
      !shown ||
      shown.right - shown.left < 1 ||
      shown.bottom - shown.top < 1 ||
      !wholePixels(placement, shown, frame))
  )
    return { reason: `${id} crops part of a pixel` };
  const fitted = shape && fit !== "fill" ? shape : undefined;
  if (fitted && shown && !cropSize(content, shown, fitted, placement))
    return { reason: `${id} crops part of a pixel` };
  const mixed = blend && { blend };
  if (image) return { still: { fit }, placement, ...mixed, ...grade };
  const plain =
    placement.x === 0 &&
    placement.y === 0 &&
    placement.scaleX === 1 &&
    placement.scaleY === 1 &&
    placement.rotation === 0 &&
    Object.values(crop).every((edge) => edge === 0) &&
    placement.opacity === 1;
  const drawn = { ...(shape && { shape }), ...mixed, ...grade };
  if (plain && !cutout && !fitted && !blend) return drawn;
  if (!shown && !frame.previewBox) return { reason: `${id} is cropped away` };
  if (cutout) {
    if (placement.rotation || placement.opacity < 1)
      return { reason: `${id} is a rotated or faded cutout` };
    return { cutout, placement, ...drawn };
  }
  return { placement, ...drawn };
}
