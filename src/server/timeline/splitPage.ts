import {
  decodeCssIdentifierAt,
  escapeCssAttributeValue,
  escapeCssIdentifier,
  replaceSelectorIdTokens,
  selectorIdTokens,
} from "@hyperframes/core/compiler/selector-id-tokens";
import { parseStartExpression } from "@hyperframes/parsers/composition-contract";
import { parseCss } from "@hyperframes/parsers/postcss";
import { bundledGsapFile } from "../library/scripts";
import type { AttributeChange, SourceElement } from "./composition";
import {
  pieceScript,
  plainScript,
  sceneScript,
  scriptAnimationCss,
  seconds,
} from "./splitScript";
import type {
  PlainScript,
  Renames,
  ScriptLookup,
  ScriptTween,
} from "./splitScript";

/**
 * Splitting a clip the page's code names. The second piece only plays as the clip did when Cutroom
 * can follow everything that might reach the clip, so a clip is split when all of it is of a known
 * plain kind and refused otherwise.
 */
const UNREAD_SCRIPT =
  "A script on this page uses code Cutroom can't follow, such as a loop or a function.";
const FOUND_BY_ID = "A script finds it by its ID.";
const MOVED_BY_OTHERS =
  "A script also finds it by something other than its ID.";
const TIMED_BY_OTHERS =
  "Its animation is timed from another animation, or from a label placed after one.";
const OVERLAP = "Two animations move the same part of it at once.";
const VARYING_VALUES = "Its animation uses more than plain numbers and text.";
const OTHER_TIMELINE =
  "Its animation runs on a timeline Cutroom can't carry on.";
const LATE_SET = "A gsap.set on it comes after an animation it starts from.";
const UNREAD_STYLE = "Cutroom can't read all of this page's styles.";
const UNREAD_ANIMATION =
  "A style on this page, or one its script adds, sets a CSS animation Cutroom can't read, which might be on it.";
const BESIDE_OTHERS =
  "A style rule or animation picks it, or a clip beside it, by its place or attributes.";
const RELATIVE_STYLE =
  "Its styles use counters, transitions or names that a second piece would change.";
const CSS_ANIMATION =
  "Its CSS animation can't be carried on from the middle in a second piece.";
const SHARED_URL = "A style draws it with an element inside it, by url(#…).";
const POINTED_AT = "Something else on the page points at it by its ID.";
const HANDLER = "It has an inline event handler.";
const HOLDS = "It holds an element Cutroom can't copy with its behaviour.";
const REACHES_OUT =
  "It is a scene written in this page, and its script does more than animate it.";
const NESTED_SCENE = "It holds another scene.";
const TIMED_INSIDE =
  "It holds video, sound or an element with a start time of its own.";
const CSS_AND_SCRIPT =
  "A CSS animation and the script both move the same part of it.";

/** One element's part of a selector, such as `.card:hover`. */
export interface Compound {
  /** How it follows the part before it: "" for the first. */
  joined: "" | " " | ">" | "+" | "~";
  tag: string | null;
  ids: string[];
  classes: string[];
  scene: string | null;
  /** Whether it asks about attributes a second piece changes. */
  attributes: boolean;
  /** Whether it asks where the element sits. */
  placed: boolean;
}

interface NamedSelector {
  selector: string;
  /** Null when Cutroom can't read it. */
  parts: Compound[] | null;
}

/** A style rule's selector that starts or delays a CSS animation. */
interface AnimatedSelector extends NamedSelector {
  pseudo: boolean;
  /** Each animation's delay in seconds, or null when a second piece can't set its own. */
  delays: number[] | null;
  /** Whether it applies when a page is drawn, unlike a rule for print or reduced motion. */
  shown: boolean;
  /** The words of its animations, their names among them. Empty when it only turns animation off. */
  words: string[];
}

interface StyleUses {
  /** The selectors that name an id, and where each one's rule ends its selector list. */
  named: Map<string, (NamedSelector & { end: number })[]>;
  scenes: Map<string, (NamedSelector & { end: number })[]>;
  /** Selectors that ask about more than tags, classes and ids. */
  placed: NamedSelector[];
  /** Selectors whose rules set something that depends on the elements around. */
  relative: NamedSelector[];
  /** Ids drawn with, as in `fill: url(#dots)`. */
  urls: Set<string>;
  /** Whether it imports a stylesheet other than web fonts. */
  imports: boolean;
}

/** What a stylesheet animates, read even where the rest of it can't be followed. */
interface SheetAnimation {
  animated: AnimatedSelector[];
  /** What each `@keyframes` changes, written as scripts write it. */
  keyframes: Map<string, string[]>;
  /** Whether it animates something Cutroom can't tell. */
  unread: boolean;
}

interface Sheet {
  /** Null when Cutroom can't follow it. */
  uses: StyleUses | null;
  animation: SheetAnimation;
}

/** A project file or web address the page links to, read as far as Cutroom can. */
export interface LinkedFile {
  path: string;
  style?: Sheet;
  script?: PlainScript | null;
}

/** What the project's own files linked from the page do. */
export interface LinkedUses {
  files: readonly LinkedFile[];
  /** The page's ids they name, by the file's path. */
  ids: ReadonlyMap<string, string>;
  /** Changes whenever what is linked does. */
  version: string;
}

interface PageBlock<Uses> {
  /** Null for a linked file. */
  element: SourceElement | null;
  text: string;
  path: string | null;
  /** Null when Cutroom can't follow it. */
  uses: Uses | null;
}

/** What the page's scripts and stylesheets do with its elements. */
export interface PageUses {
  scripts: PageBlock<PlainScript>[];
  styles: (PageBlock<StyleUses> & Sheet)[];
  linked: LinkedUses;
  root: SourceElement;
  elements: readonly SourceElement[];
}

const withoutParens = (selector: string) => {
  let depth = 0;
  let out = "";
  for (const char of selector) {
    if (char === "(") depth++;
    if (!depth) out += char;
    if (char === ")") depth--;
  }
  return out;
};

/** A selector list's own commas, not those inside brackets or quotes. */
export function selectorsOf(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    const char = list[i]!;
    if (char === "\\") i++;
    else if (quote) quote = char === quote ? "" : quote;
    else if (char === '"' || char === "'") quote = char;
    else if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (char === "," && !depth) {
      parts.push(list.slice(from, i).trim());
      from = i + 1;
    }
  }
  return [...parts, list.slice(from).trim()];
}

const STEADY =
  /^:(?:root|hover|focus|focus-visible|focus-within|active|link|visited|:?before|:?after|:?first-line|:?first-letter|:selection|:marker|:placeholder|:backdrop)$/i;

/** Reads a selector's parts, or gives null where it uses something Cutroom doesn't read. */
export function partsOf(selector: string): Compound[] | null {
  const parts: Compound[] = [];
  let joined: Compound["joined"] = "";
  let part: Compound | null = null;
  const open = () => {
    if (part) return part;
    part = {
      joined,
      tag: null,
      ids: [],
      classes: [],
      scene: null,
      attributes: false,
      placed: joined === "+" || joined === "~",
    };
    parts.push(part);
    return part;
  };
  for (let i = 0; i < selector.length;) {
    const char = selector[i]!;
    const space = /^\s*([>+~])\s*|^\s+/.exec(selector.slice(i));
    if (space) {
      i += space[0].length;
      if (part) joined = (space[1] ?? " ") as Compound["joined"];
      else if (space[1]) return null;
      part = null;
      continue;
    }
    if (char === "*") {
      open();
      i++;
    } else if (char === "#" || char === ".") {
      const name = decodeCssIdentifierAt(selector, i + 1);
      if (!name) return null;
      open()[char === "#" ? "ids" : "classes"].push(name.value);
      i = name.end;
    } else if (char === "[") {
      const close = /^\[(?:[^\]"']|"[^"]*"|'[^']*')*\]/.exec(selector.slice(i));
      if (!close) return null;
      const scene =
        /^\[\s*data-composition-id\s*=\s*(?:"([^"\\]*)"|'([^'\\]*)')\s*\]$/.exec(
          close[0],
        );
      if (scene) open().scene = scene[1] ?? scene[2]!;
      else open().attributes = true;
      i += close[0].length;
    } else if (char === ":") {
      const pseudo = /^::?[\w-]+/.exec(selector.slice(i));
      if (!pseudo) return null;
      i += pseudo[0].length;
      if (/^:has$/i.test(pseudo[0])) return null;
      if (selector[i] === "(") {
        const inside = selector.slice(i).length;
        const rest = withoutParens(selector.slice(i)).length;
        let depth = 0;
        let end = i;
        do {
          if (selector[end] === "(") depth++;
          if (selector[end] === ")") depth--;
          end++;
        } while (depth && end < selector.length);
        const words = selector.slice(i + 1, end - 1);
        if (
          !/^:(?:is|where|not)$/i.test(pseudo[0]) ||
          !/^[\w\s.,-]*$/.test(words) ||
          inside === rest
        ) {
          open().placed = true;
          open().attributes = true;
        }
        i = end;
      } else if (/^:root$/i.test(pseudo[0])) open().tag = "html";
      else if (!STEADY.test(pseudo[0])) open().placed = true;
      else open();
    } else {
      const name = decodeCssIdentifierAt(selector, i);
      if (!name || part) return null;
      open().tag = name.value.toLowerCase();
      i = name.end;
    }
  }
  return parts.length && part ? parts : null;
}

/** Whether a part could pick an element, reading only what can rule it out for sure. */
export const mayPick = (
  part: Compound,
  { tag, attrs }: Pick<SourceElement, "tag" | "attrs">,
) => {
  if (part.tag && part.tag !== tag.toLowerCase()) return false;
  if (part.scene !== null && part.scene !== attrs["data-composition-id"])
    return false;
  if (part.ids.some((id) => id !== attrs.id)) return false;
  if (!part.classes.length) return true;
  const classes = (attrs.class ?? "").split(/\s+/);
  return part.classes.every((name) => classes.includes(name));
};
const picks = ({ parts }: NamedSelector, element: SourceElement) =>
  !parts || mayPick(parts.at(-1)!, element);

/** Whether a selector picks an element where it sits, by everything Cutroom reads of it. */
export function picksHere(
  page: PageUses,
  { parts }: Pick<NamedSelector, "parts">,
  element: SourceElement,
): boolean {
  if (!parts) return true;
  const { parents } = indexOf(page);
  const matches = (index: number, at: SourceElement): boolean => {
    const part = parts[index]!;
    if (!mayPick(part, at)) return false;
    if (!index || part.joined === "+" || part.joined === "~") return true;
    let parent = parents.get(at);
    if (part.joined === ">") return !!parent && matches(index - 1, parent);
    for (; parent; parent = parents.get(parent))
      if (matches(index - 1, parent)) return true;
    return false;
  };
  return matches(parts.length - 1, element);
}

const animationDelays = (value: string): number[] | null =>
  /var\(|calc\(|env\(|inherit/i.test(value)
    ? null
    : withoutParens(value)
        .split(",")
        .map((animation) => {
          const times = animation.match(/(?<![\w.-])[-+]?[\d.]+m?s\b/gi) ?? [];
          const delay = times[1] ?? "0s";
          return Number.parseFloat(delay) / (/ms$/i.test(delay) ? 1000 : 1);
        });

const unquoted = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, "$2");
/** A CSS property as a script names it. */
const scriptName = (property: string) => {
  const name = property
    .toLowerCase()
    .replace(/^-(?:webkit|moz)-/, "")
    .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return /^(?:translate|rotate|scale|offset\w*)$/.test(name)
    ? "transform"
    : name;
};

const WEB_FONTS = /^https:\/\/fonts\.googleapis\.com\//;
/** Properties whose effect depends on which other elements there are, or on when the element appears. */
const RELATIVE =
  /^(?:counter-|transition|view-transition|anchor-|position-anchor|container|timeline-scope|scroll-timeline|view-timeline)/;

type StyleNode = NonNullable<ReturnType<typeof parseCss>["nodes"]>[number];
type StyleRule = Extract<StyleNode, { type: "rule" }>;

/** Stands for what a script works out in the CSS it adds. */
const WORKED_OUT = "cutroom-worked-out";

/** The selectors a rule has once those of the rules around it are written in. */
function fullSelectors(rule: StyleRule): string[] {
  const own = selectorsOf(rule.selector);
  let around = rule.parent;
  while (around?.type === "atrule") around = around.parent as typeof around;
  if (around?.type !== "rule") return own;
  return fullSelectors(around as StyleRule).flatMap((outer) =>
    own.map((selector) =>
      selector.includes("&")
        ? selector.replaceAll("&", outer)
        : `${outer} ${selector}`,
    ),
  );
}

const unreadSheet = (unread: boolean): Sheet => ({
  uses: null,
  animation: { animated: [], keyframes: new Map(), unread },
});

function readStyle(css: string): Sheet {
  const animation: SheetAnimation = {
    animated: [],
    keyframes: new Map(),
    unread: false,
  };
  const uses: StyleUses = {
    named: new Map(),
    scenes: new Map(),
    placed: [],
    relative: [],
    urls: new Set(
      [...css.matchAll(/url\(\s*["']?#([^"')\s]+)/gi)].map(([, id]) => id!),
    ),
    imports: false,
  };
  const add = <Entry>(
    map: Map<string, Entry[]>,
    name: string,
    entry: Entry,
  ) => {
    const list = map.get(name);
    if (list) list.push(entry);
    else map.set(name, [entry]);
  };
  try {
    const root = parseCss(css);
    let read = true;
    root.walkAtRules((rule) => {
      if (/^import$/i.test(rule.name)) {
        const from = /^(?:url\(\s*)?["']?([^"')\s]+)/i.exec(rule.params)?.[1];
        if (!WEB_FONTS.test(from ?? "")) uses.imports = true;
      }
      if (/^scope$/i.test(rule.name)) read = false;
      if (/keyframes$/i.test(rule.name))
        rule.walkDecls(({ prop }) =>
          add(animation.keyframes, unquoted(rule.params), scriptName(prop)),
        );
    });
    root.walkRules((rule) => {
      const { parent } = rule;
      if (
        parent?.type === "atrule" &&
        "name" in parent &&
        /keyframes$/i.test(parent.name)
      )
        return;
      if (parent?.type === "rule") read = false;
      const list = rule.raws.selector?.raw ?? rule.selector;
      const end = rule.source!.start!.offset + list.length;
      let relative = false;
      let delays: number[] | null | undefined;
      let fixed = false;
      const words: string[] = [];
      const visit = (node: StyleNode) => {
        // A condition written inside a rule holds declarations of its own.
        if (node.type === "atrule") {
          const inner = words.length;
          node.each(visit);
          if (words.length > inner) fixed = true;
        }
        if (node.type !== "decl") return;
        const property = node.prop.toLowerCase().replace(/^-webkit-/, "");
        if (RELATIVE.test(property) && !/^none$/i.test(node.value))
          relative = true;
        if (!property.startsWith("animation")) return;
        if (
          node.value.includes(WORKED_OUT) ||
          node.important ||
          /^animation-(?:timeline|range)/.test(property)
        )
          fixed = true;
        if (/^animation(?:-name)?$/.test(property))
          words.push(
            ...(node.value.match(/"[^"]*"|'[^']*'|[^\s,]+/g) ?? [])
              .filter((word) => !/^none$/i.test(word))
              .map(unquoted),
          );
        if (property === "animation") delays = animationDelays(node.value);
        else if (property === "animation-delay")
          delays = animationDelays(
            node.value
              .split(",")
              .map((delay) => `0s ${delay}`)
              .join(","),
          );
        else delays ??= delays === null ? null : [0];
      };
      rule.each(visit);
      let shown = true;
      for (let at = rule.parent; at?.type === "atrule"; at = at.parent) {
        if (!("name" in at) || !/^(media|supports|container)$/i.test(at.name))
          continue;
        if (
          /^(?:only\s+)?(?:all|screen)$/i.test(
            String("params" in at && at.params).trim(),
          )
        )
          continue;
        if (words.length) fixed = true;
        if (
          /^(?:print|\(\s*prefers-reduced-motion(?:\s*:\s*reduce)?\s*\))$/i.test(
            String("params" in at && at.params).trim(),
          )
        )
          shown = false;
      }
      for (const selector of selectorsOf(rule.selector)) {
        const parts = partsOf(selector);
        const entry = { selector, parts, end };
        for (const id of new Set(selectorIdTokens(selector)))
          add(uses.named, id, entry);
        if (!parts || parts.some((part) => part.placed || part.attributes))
          uses.placed.push(entry);
        for (const { scene } of parts ?? [])
          if (scene !== null) add(uses.scenes, scene, entry);
        if (relative) uses.relative.push(entry);
      }
      if (delays !== undefined)
        for (const selector of fullSelectors(rule))
          animation.animated.push({
            selector,
            parts: selector.includes(WORKED_OUT) ? null : partsOf(selector),
            pseudo: /:(?:before|after)\b/i.test(selector),
            delays: fixed ? null : delays,
            shown,
            words,
          });
    });
    return { uses: read ? uses : null, animation };
  } catch {
    return unreadSheet(/animation|keyframes/i.test(css));
  }
}

const styles = new Map<string, Sheet>();
const STYLES_KEPT = 32;
function sheetOf(css: string) {
  const known = styles.get(css);
  if (known !== undefined) return known;
  const uses = readStyle(css);
  styles.set(css, uses);
  if (styles.size > STYLES_KEPT) styles.delete(styles.keys().next().value!);
  return uses;
}

/** The stylesheet a script adds to animate the page, when it does. */
function addedSheet(code: string): Sheet | undefined {
  const css = scriptAnimationCss(code, WORKED_OUT);
  return css === undefined || css === ""
    ? undefined
    : css === null
      ? unreadSheet(true)
      : sheetOf(css);
}

/** Reads a stylesheet or script of the project's own that the page links to. */
export const linkedFile = (path: string, text: string): LinkedFile =>
  /\.css$/i.test(path)
    ? { path, style: sheetOf(text) }
    : { path, script: plainScript(text), style: addedSheet(text) };

/** A stylesheet of the page's that can't be read, such as one on the web. */
export const missingSheet = (path: string): LinkedFile => ({
  path,
  style: unreadSheet(false),
});

/** The stylesheets a stylesheet imports, without web fonts, and how each one's rules apply. */
export function importedSheets(css: string) {
  if (!/@import/i.test(css)) return [];
  const found: { src: string; applied: (text: string) => string }[] = [];
  try {
    parseCss(css).walkAtRules(/^import$/i, ({ params }) => {
      const [written, double, single, bare] =
        /^(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)?/i.exec(
          params,
        ) ?? [];
      const src = double ?? single ?? bare;
      if (!written || !src || WEB_FONTS.test(src)) return;
      const condition = params
        .slice(written.length)
        .replace(/^\s*layer(?:\([^)]*\))?/i, "")
        .trim();
      found.push({
        src,
        applied: (text) =>
          condition
            ? `@${/^supports\(/i.test(condition) ? "supports" : "media"} ${condition.replace(/^supports/i, "")} {\n${text}\n}`
            : text,
      });
    });
  } catch {
    return [];
  }
  return found;
}

const isData = ({ type = "" }: SourceElement["attrs"]) =>
  /json|importmap/i.test(type);
const scriptUses = ({ type }: SourceElement["attrs"], text: string) =>
  type === "module" ? null : plainScript(text);

/** What the page links to from the web, where only GSAP and web fonts are known. */
export const linkedAddress = (url: string): LinkedFile[] =>
  WEB_FONTS.test(url) || bundledGsapFile(url)
    ? []
    : [{ path: url, script: null }];

/** Which of the page's ids a linked file names, or puts together from a fixed beginning. */
export function linkedIds(
  { style, script }: LinkedFile,
  text: string,
  own: Iterable<string>,
): string[] {
  const named = script === undefined ? style?.uses?.named : undefined;
  const names = named
    ? new Set(named.keys())
    : new Set(
        [...text.matchAll(/#([\w-]+)|(["'`])([\w-]+)\2/g)].map(
          ([, hash, , quoted]) => hash ?? quoted!,
        ),
      );
  const beginnings = named
    ? []
    : [...text.matchAll(/["'`]#?([\w-]*[-_])(?:["'`]\s*\+|\$\{)/g)].map(
        ([, beginning]) => beginning!,
      );
  return [...own].filter(
    (id) => names.has(id) || beginnings.some((start) => id.startsWith(start)),
  );
}

type PageCode = readonly { element: SourceElement; text: string }[];

/** Reads the scripts and stylesheets written in a page that hosts this one. */
export const hostCode = (path: string, code: PageCode): LinkedFile[] =>
  code.flatMap(({ element: { tag, attrs }, text }): LinkedFile[] =>
    attrs.src !== undefined || !text.trim()
      ? []
      : tag === "style"
        ? [{ path, style: sheetOf(text) }]
        : isData(attrs)
          ? []
          : [
              {
                path,
                script: scriptUses(attrs, text),
                style: addedSheet(text),
              },
            ],
  );

/** Reads the page's authored script and style elements. */
export function pageUses(
  authored: PageCode,
  elements: readonly SourceElement[],
  root: SourceElement,
  linked: LinkedUses = { files: [], ids: new Map(), version: "" },
): PageUses {
  const page: PageUses = { scripts: [], styles: [], linked, root, elements };
  for (const { element, text } of authored) {
    const { tag, attrs } = element;
    if (attrs.src !== undefined || !text.trim()) continue;
    if (tag === "style")
      page.styles.push({ element, text, path: null, ...sheetOf(text) });
    else if (!isData(attrs)) {
      // Preview pages include the entire player. Parse a script only when an edit needs its targets.
      let uses: PlainScript | null | undefined;
      page.scripts.push({
        element,
        text,
        path: null,
        get uses() {
          if (uses === undefined) uses = scriptUses(attrs, text);
          return uses;
        },
      });
      const added = addedSheet(text);
      if (added)
        page.styles.push({ element: null, text: "", path: null, ...added });
    }
  }
  for (const { path, style, script } of linked.files) {
    if (style) page.styles.push({ element: null, text: "", path, ...style });
    if (script !== undefined)
      page.scripts.push({ element: null, text: "", path, uses: script });
  }
  return page;
}

export const inside = (element: SourceElement | null, clip: SourceElement) =>
  !!element && element.start >= clip.start && element.end <= clip.end;

function within(clip: SourceElement): SourceElement[] {
  const found: SourceElement[] = [];
  const visit = (element: SourceElement) => {
    found.push(element);
    element.children.forEach(visit);
    element.content.forEach(visit);
  };
  visit(clip);
  return found;
}

const isScene = (element: SourceElement) =>
  element.attrs["data-composition-id"] !== undefined &&
  element.attrs["data-composition-src"] === undefined &&
  element.children.length > 0;

function renamed(selector: string, { ids, scene }: Renames) {
  const next = replaceSelectorIdTokens(
    selector,
    [...ids.keys()],
    (id) => `#${escapeCssIdentifier(ids.get(id)!)}`,
  );
  return scene
    ? next.replaceAll(
        /\[\s*data-composition-id\s*=\s*(?:"([^"\\]*)"|'([^'\\]*)')\s*\]/g,
        (whole, double?: string, single?: string) =>
          (double ?? single) === scene.from
            ? `[data-composition-id="${escapeCssAttributeValue(scene.to)}"]`
            : whole,
      )
    : next;
}

const ID_LISTS = new Set([
  "for",
  "headers",
  "list",
  "form",
  "aria-labelledby",
  "aria-describedby",
  "aria-controls",
  "aria-owns",
  "aria-activedescendant",
  "aria-details",
  "aria-errormessage",
  "aria-flowto",
]);

/** An attribute that points at an element inside the clip, pointed at the piece's own. */
function pointAtPiece(
  name: string,
  value: string,
  ids: ReadonlyMap<string, string>,
): string {
  if (ID_LISTS.has(name))
    return value.replace(/\S+/g, (id) => ids.get(id) ?? id);
  if ((name === "href" || name === "xlink:href") && value.startsWith("#")) {
    const id = ids.get(value.slice(1));
    return id ? `#${id}` : value;
  }
  if (name === "data-start") {
    const start = parseStartExpression(value);
    const id = start?.kind === "reference" && ids.get(start.refId);
    return id ? value.replace(start.refId, id) : value;
  }
  // An SVG animation that starts or ends with another one.
  if (name === "begin" || name === "end")
    return value.replace(
      /(^|;)(\s*)([^\s;.]+)(?=\.)/g,
      (whole, before: string, space: string, id: string) =>
        ids.has(id) ? `${before}${space}${ids.get(id)}` : whole,
    );
  return value.replace(
    /url\(\s*(["']?)#([^"')\s]+)\1\s*\)/g,
    (whole, quote: string, id: string) =>
      ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : whole,
  );
}

/** What the page looks elements up by, sorted once so each clip only meets what might concern it. */
interface PageIndex {
  siblings: ReadonlyMap<SourceElement, readonly SourceElement[]>;
  parents: ReadonlyMap<SourceElement, SourceElement>;
  /** Script lookups by each id they name, and the ones whose own part names none. */
  byId: Map<string, PageLookup[]>;
  loose: PageLookup[];
  /** Selectors that ask about places or attributes, with what each part could pick. */
  placed: NamedSelector[];
  /** Attributes that point at an id, by that id. */
  pointers: Map<string, SourceElement[]>;
}
interface PageLookup extends NamedSelector {
  lookup: ScriptLookup;
  script: PlainScript;
  element: SourceElement | null;
}
const indexes = new WeakMap<PageUses, PageIndex>();

export function indexOf(page: PageUses): PageIndex {
  const known = indexes.get(page);
  if (known) return known;
  let siblings: PageIndex["siblings"] | undefined;
  let parents: PageIndex["parents"] | undefined;
  const index: PageIndex = {
    get siblings() {
      return (siblings ??= new Map(
        page.elements.flatMap(({ children }) =>
          children.map((child) => [child, children] as const),
        ),
      ));
    },
    get parents() {
      return (parents ??= new Map(
        page.elements.flatMap((parent) =>
          [...parent.children, ...parent.content].map(
            (child) => [child, parent] as const,
          ),
        ),
      ));
    },
    byId: new Map(),
    loose: [],
    placed: page.styles.flatMap(({ uses }) => uses?.placed ?? []),
    pointers: new Map(),
  };
  const add = <Entry>(
    map: Map<string, Entry[]>,
    name: string,
    entry: Entry,
  ) => {
    const list = map.get(name);
    if (list) list.push(entry);
    else map.set(name, [entry]);
  };
  for (const element of page.elements) {
    for (const name in element.attrs) {
      const value = element.attrs[name]!;
      if (ID_LISTS.has(name))
        for (const id of value.split(/\s+/)) add(index.pointers, id, element);
      else if (name.startsWith("on"))
        for (const [id] of value.matchAll(/[\w-]+/g))
          add(index.pointers, id, element);
      else if (value.includes("#"))
        for (const [, id] of value.matchAll(/#([^"')\s,;]+)/g))
          add(index.pointers, id!, element);
    }
  }
  for (const { element, uses } of page.scripts)
    for (const lookup of uses?.lookups ?? [])
      for (const selector of selectorsOf(lookup.selector)) {
        const parts = partsOf(selector);
        const entry = { selector, parts, lookup, script: uses!, element };
        for (const id of new Set(selectorIdTokens(selector)))
          add(index.byId, id, entry);
        if (!parts?.at(-1)!.ids.length) index.loose.push(entry);
        if (!parts || parts.some((part) => part.placed || part.attributes))
          index.placed.push(entry);
      }
  indexes.set(page, index);
  return index;
}

/** The tweens that move something in the clip by an id in it, and the scripts they are in. */
function tweensOf(page: PageUses, clip: SourceElement, ids: readonly string[]) {
  const { byId } = indexOf(page);
  const found = new Set<PageLookup>();
  for (const id of ids)
    for (const entry of byId.get(id) ?? [])
      if (!inside(entry.element, clip)) found.add(entry);
  return [...found];
}

const animationsOf = (page: PageUses, element: SourceElement) =>
  page.styles.flatMap(({ animation }) =>
    animation.animated.filter((rule) => picksHere(page, rule, element)),
  );

export const hasAnimationRule = (page: PageUses, element: SourceElement) =>
  page.styles.some(({ animation }) =>
    animation.animated.some((rule) => picks(rule, element)),
  );

const idsIn = (elements: readonly SourceElement[]) =>
  elements.flatMap(({ attrs }) => (attrs.id ? [attrs.id] : []));

/** The CSS animation delays the page's stylesheets give an element: null for no animation, a reason when they can't be told. */
function delaysOf(
  page: PageUses,
  element: SourceElement,
): number[] | string | null {
  const rules = animationsOf(page, element).filter(({ shown }) => shown);
  const style = element.attrs.style ?? "";
  const own =
    /^(?:(?!animation)[^])*animation-delay\s*:([^;]*)(?:(?!animation)[^])*$/i.exec(
      style,
    );
  if (/animation/i.test(style) && !own) return CSS_ANIMATION;
  if (rules.every(({ delays, words }) => delays && !words.length)) return null;
  const rule = rules[0]!;
  if (rules.length > 1 || rule.pseudo) return CSS_ANIMATION;
  return (
    (own && rule.delays
      ? animationDelays(
          own[1]!
            .split(",")
            .map((delay) => `0s ${delay}`)
            .join(","),
        )
      : rule.delays) ?? CSS_ANIMATION
  );
}

const TRANSFORM = /^(?:[xyz]$|[xy]Percent|scale|rotat|skew|transform$)/;
const SIDES = /^(?:left|top|right|bottom)$/;
/** Whether what one tween moves is part of what another does, as margin is of marginTop. */
function sharesProperty(
  a: readonly string[],
  b: readonly string[],
  starts = false,
) {
  return a.some((one) =>
    b.some((other) => {
      const [x, y] = [one, other].map((name) =>
        name.startsWith("rotat") ? "rotation" : name,
      ) as [string, string];
      const transforms = TRANSFORM.test(x) && TRANSFORM.test(y);
      return (
        x.startsWith(y) ||
        y.startsWith(x) ||
        (transforms && (starts || [x, y].includes("transform"))) ||
        ([x, y].includes("inset") && SIDES.test(x === "inset" ? y : x))
      );
    }),
  );
}

/** Whether two tweens meet on one element: how GSAP blends them depends on how it gets to a frame. */
const overlap = (
  a: PageLookup,
  b: PageLookup,
  elements: readonly SourceElement[],
) => {
  const [one, other] = [a.lookup.tween!, b.lookup.tween!];
  return (
    one !== other &&
    one.position! < other.position! + other.length &&
    other.position! < one.position! + one.length &&
    // GSAP keeps every transform of an element in one value, which a from tween starts by writing.
    sharesProperty(
      one.properties,
      other.properties,
      [one, other].some(({ method }) => method.startsWith("from")),
    ) &&
    elements.some((element) => picks(a, element) && picks(b, element))
  );
};

/** Why a script stops the clip from being split, or undefined when copies of its tweens play the same. */
function scriptRefusal(
  page: PageUses,
  clip: SourceElement,
  elements: readonly SourceElement[],
  ids: readonly string[],
  whole: boolean,
): string | undefined {
  for (const { element, path, uses } of page.scripts)
    if (!uses && !inside(element, clip))
      return path
        ? `Cutroom can't follow ${path}, which might change it.`
        : UNREAD_SCRIPT;
  const { loose } = indexOf(page);
  if (
    loose.some(
      (entry) =>
        !inside(entry.element, clip) &&
        !entry.parts?.some((part) => part.ids.some((id) => ids.includes(id))) &&
        elements.some((element) => picks(entry, element)),
    )
  )
    return MOVED_BY_OTHERS;
  let started: number | undefined;
  let clock: unknown;
  const found = tweensOf(page, clip, ids);
  for (const { lookup, script, element } of found) {
    const { tween } = lookup;
    if (!tween || !element) return FOUND_BY_ID;
    if (!tween.values || script.defaults === "other") return VARYING_VALUES;
    if (tween.position === null) return TIMED_BY_OTHERS;
    if (tween.global) {
      if (started !== undefined && lookup.start > started) return LATE_SET;
      continue;
    }
    if (
      script.registered.length !== 1 ||
      script.registered[0]!.name !== page.root.attrs["data-composition-id"] ||
      (clock && clock !== tween.clock)
    )
      return OTHER_TIMELINE;
    clock = tween.clock;
    if (tween.method.startsWith("from"))
      started = Math.min(started ?? Infinity, lookup.start);
  }
  if (whole) return;
  for (const element of elements) {
    const words = animationsOf(page, element).flatMap((rule) => rule.words);
    const moved = page.styles.flatMap(({ animation }) =>
      words.flatMap((word) => animation.keyframes.get(word) ?? []),
    );
    if (
      moved.length &&
      found.some(
        (entry) =>
          picks(entry, element) &&
          sharesProperty(entry.lookup.tween!.properties, moved),
      )
    )
      return CSS_AND_SCRIPT;
  }
  const timed = found
    .filter(({ lookup }) => !lookup.tween!.global)
    .sort((a, b) => a.lookup.tween!.position! - b.lookup.tween!.position!);
  for (const [index, one] of timed.entries())
    for (const other of timed.slice(index + 1)) {
      const { position, length } = one.lookup.tween!;
      if (other.lookup.tween!.position! >= position! + length) break;
      if (overlap(one, other, elements)) return OVERLAP;
    }
}

/** Why a stylesheet stops the clip from being split. */
function styleRefusal(
  page: PageUses,
  clip: SourceElement,
  elements: readonly SourceElement[],
  ids: readonly string[],
): string | undefined {
  for (const { path, uses } of page.styles) {
    if (!uses) return UNREAD_STYLE;
    if (uses.imports && !page.linked.version)
      return `${path ?? "A style on this page"} imports another stylesheet, which might style it.`;
    if (path && ids.some((id) => uses.named.has(id)))
      return `${path} names its ID.`;
    if (ids.some((id) => uses.urls.has(id))) return SHARED_URL;
    if (
      uses.relative.some((rule) => elements.some((item) => picks(rule, item)))
    )
      return RELATIVE_STYLE;
  }
}

/** Whether a new clip beside this one could change what a selector picks. */
function placeRefusal(
  page: PageUses,
  clip: SourceElement,
  elements: readonly SourceElement[],
): string | undefined {
  const index = indexOf(page);
  if (!index.placed.length) return;
  const beside = index.siblings.get(clip) ?? [clip];
  const changes = ({ parts }: NamedSelector) =>
    !parts ||
    parts.some(
      (part, index) =>
        (part.attributes &&
          elements.some((element) => mayPick(part, element))) ||
        (part.placed &&
          beside.some((element) => mayPick(part, element)) &&
          (!["+", "~"].includes(part.joined) ||
            beside.some((element) => mayPick(parts[index - 1]!, element)))),
    );
  return index.placed.some(changes) ? BESIDE_OTHERS : undefined;
}

/** Why the clip's own markup stops it from being split. */
function markupRefusal(
  page: PageUses,
  clip: SourceElement,
  elements: readonly SourceElement[],
  ids: readonly string[],
  whole: boolean,
): string | undefined {
  const { pointers } = indexOf(page);
  for (const id of ids)
    if (pointers.get(id)?.some((element) => !inside(element, clip)))
      return POINTED_AT;
  const itself = new Map(ids.map((id) => [id, "\0"]));
  for (const element of elements) {
    const { tag, attrs } = element;
    if (/^(?:input|template)$/i.test(tag)) return HOLDS;
    for (const [name, value] of Object.entries(attrs)) {
      if (name.startsWith("on")) return HANDLER;
      if (
        value.includes("#") &&
        [...pointAtPiece(name, value, itself).matchAll(/#([^"')\s,;]+)/g)].some(
          ([, id]) => itself.has(id!),
        )
      )
        return HOLDS;
    }
    if (element === clip) continue;
    if (isScene(element) || attrs["data-composition-src"] !== undefined)
      return NESTED_SCENE;
    if (
      !whole &&
      !isScene(clip) &&
      (tag === "video" || tag === "audio" || attrs["data-start"] !== undefined)
    )
      return TIMED_INSIDE;
    if (tag === "script" && !isScene(clip)) return HOLDS;
  }
}

/**
 * What a second clip made from one the page's code names would lose, or change on the rest of the
 * page. A `whole` copy plays from its start, so its animation never has to be carried on.
 */
function pieceRefusal(
  page: PageUses,
  clip: SourceElement,
  elements: readonly SourceElement[],
  ids: readonly string[],
  whole: boolean,
): string | undefined {
  const linked = ids.find((id) => page.linked.ids.has(id));
  const scene = clip.attrs["data-composition-id"] ?? "";
  const unchanged: Renames = {
    ids: new Map(ids.map((id) => [id, id])),
    scene: { from: scene, to: scene },
  };
  return (
    (linked !== undefined
      ? `${page.linked.ids.get(linked)} names ${linked === clip.attrs.id ? "its ID" : `the ID ${linked} inside it`}.`
      : undefined) ??
    styleRefusal(page, clip, elements, ids) ??
    scriptRefusal(page, clip, elements, ids, whole) ??
    placeRefusal(page, clip, elements) ??
    markupRefusal(page, clip, elements, ids, whole) ??
    (whole
      ? undefined
      : elements
          .map((element) => delaysOf(page, element))
          .find((delays) => typeof delays === "string")) ??
    // An element with timing of its own starts its CSS animation then, not when the clip does.
    (!whole &&
    elements.some(
      (element) =>
        element !== clip &&
        element.attrs["data-start"] !== undefined &&
        within(element).some((item) => delaysOf(page, item)),
    )
      ? CSS_ANIMATION
      : undefined) ??
    (isScene(clip) &&
    page.scripts.some(
      ({ element, text }) =>
        inside(element, clip) && sceneScript(text, unchanged, renamed) === null,
    )
      ? REACHES_OUT
      : undefined)
  );
}

/** What stops a clip the page's code names from being split or copied, and what animates it. */
export function splitCheck(
  page: PageUses,
  clip: SourceElement,
): {
  refusal?: string;
  /** What stops a whole copy of it. */
  copy?: string;
  /** Whether a script moves it or anything in it. */
  tweened: boolean;
} {
  const elements = within(clip);
  const ids = idsIn(elements);
  const refusal = pieceRefusal(page, clip, elements, ids, false);
  const copy = refusal && pieceRefusal(page, clip, elements, ids, true);
  return {
    ...(refusal && { refusal }),
    ...(copy && { copy }),
    tweened: tweensOf(page, clip, ids).some(
      ({ lookup }) => lookup.tween && !lookup.tween.global,
    ),
  };
}

/** How a new piece's own markup differs from the clip it was cut from. */
export interface PieceMarkup {
  /** Changes to one element of the piece's markup, beside the ones every copy gets. */
  attributes(
    attrs: Readonly<Record<string, string>>,
    /** Where the element it was copied from starts. */
    start: number,
  ): AttributeChange[];
  /** The piece's own copy of a script or stylesheet inside the clip. */
  content(tag: string, text: string): string;
}

/** One new piece of a clip whose look or animation depends on its ids. */
export interface SplitPiece extends PieceMarkup {
  /** The page `clip` is in: for a pasted clip, the one it was copied from. */
  page: PageUses;
  clip: SourceElement;
  renames: Renames;
  /** Seconds the piece plays later than the content it was cut from. */
  shift: number;
}

const MAY_MOVE = /\.(?:gif|apng|webp|avif|svg)(?:[?#]|$)/i;

/** Whether an element plays by itself from its clip's start: an image whose file may move, or an SVG with animations in it. */
const playsItself = (element: SourceElement) =>
  element.tag === "img"
    ? MAY_MOVE.test(element.attrs.src ?? "")
    : element.tag === "svg" &&
      within(element).some(({ tag }) => /^(?:animate|set$)/i.test(tag));

const animatedPages = new WeakMap<PageUses, boolean>();
/** Whether CSS animates anything on the page, so clips on most pages skip looking. */
function animatesInCss(page: PageUses) {
  const known = animatedPages.get(page);
  if (known !== undefined) return known;
  const animates =
    page.styles.some(({ animation }) =>
      animation.animated.some(({ words }) => words.length),
    ) ||
    page.elements.some(({ attrs }) => /animation/i.test(attrs.style ?? ""));
  animatedPages.set(page, animates);
  return animates;
}

/** The elements that count what they do by themselves from the clip's start. */
function onClipTime(clip: SourceElement) {
  const found: SourceElement[] = [];
  const visit = (element: SourceElement) => {
    if (element !== clip && element.attrs["data-start"] !== undefined) return;
    found.push(element);
    element.children.forEach(visit);
    element.content.forEach(visit);
  };
  visit(clip);
  return found;
}

/** The delays of the CSS animations that count from the clip's start, by where each element starts. */
const clipDelays = (page: PageUses, clip: SourceElement) =>
  new Map(
    (animatesInCss(page) ? onClipTime(clip) : []).flatMap((element) => {
      const own = delaysOf(page, element);
      return own ? [[element.start, own] as const] : [];
    }),
  );

/** What moves a clip by itself: whether anything does, and what stops a split of one the page's code doesn't name. */
export function cssCheck(page: PageUses, clip: SourceElement) {
  const delays = clipDelays(page, clip);
  return {
    animated: delays.size > 0 || onClipTime(clip).some(playsItself),
    /** Whether CSS moves the clip's own element, which Cutroom's motion does too. */
    itself: delays.has(clip.start),
    refusal:
      [...delays.values()].find((delay) => typeof delay === "string") ??
      (clip.tag !== "audio" &&
      page.styles.some(({ animation }) => animation.unread)
        ? UNREAD_ANIMATION
        : undefined),
  };
}

/** The second piece of a clip the page's code doesn't name, with what moves in it carried on. */
export function cssPiece(
  page: PageUses,
  clip: SourceElement,
  elapsed: number,
): PieceMarkup {
  const delays = clipDelays(page, clip);
  const playing = new Set(
    onClipTime(clip)
      .filter(playsItself)
      .map(({ start }) => start),
  );
  return {
    attributes: (attrs, start) => {
      if (!elapsed) return [];
      const own = delays.get(start);
      return [
        ...(Array.isArray(own)
          ? [carriedDelay(attrs.style, own, elapsed)]
          : []),
        ...(playing.has(start) ? [carriedPlay(attrs, elapsed)] : []),
      ];
    },
    content: (_, text) => text,
  };
}

/** The changes that carry on what moves in a clip once its own start shows a later or earlier moment of it. */
export const cssCarriedOn = (
  page: PageUses,
  clip: SourceElement,
  elapsed: number,
  /** The clip's own style after the edit. */
  style: string | undefined,
) => {
  const delays = clipDelays(page, clip);
  return onClipTime(clip).flatMap((element) => {
    const own = delays.get(element.start);
    return [
      ...(Array.isArray(own)
        ? [
            {
              element,
              change: carriedDelay(
                element === clip ? style : element.attrs.style,
                own,
                elapsed,
              ),
            },
          ]
        : []),
      ...(playsItself(element)
        ? [{ element, change: carriedPlay(element.attrs, elapsed) }]
        : []),
    ];
  });
};

// Just past the cut: rounding must not leave a frame short of the moment it lands on.
const justPast = (elapsed: number) => Math.ceil((elapsed + 1e-6) * 1e6) / 1e6;

/** The offset that starts an image or SVG as far in as it had played. */
const carriedPlay = (
  attrs: Readonly<Record<string, string>>,
  elapsed: number,
): AttributeChange => [
  "data-media-start",
  `${seconds((Number.parseFloat(attrs["data-media-start"] ?? "0") || 0) + justPast(elapsed))}`,
];

/** The style that starts an element's animations as far in as they had played. */
function carriedDelay(
  authored = "",
  delays: readonly number[],
  elapsed: number,
): AttributeChange {
  const played = justPast(elapsed);
  const style = authored
    .replace(/(^|;)\s*animation-delay\s*:[^;]*/gi, "$1")
    .replace(/[;\s]+$/, "");
  const delay = delays.map((value) => `${seconds(value - played)}s`).join(", ");
  return ["style", `${style ? `${style}; ` : ""}animation-delay: ${delay}`];
}

/** Whether the page's code already names an id, so no new piece can take it. */
export const pageNames = (page: PageUses, id: string) =>
  indexOf(page).byId.has(id) ||
  page.styles.some(({ uses }) => uses?.named.has(id));

/** Plans the second piece of a clip `splitCheck` allows. */
export function splitPiece(
  page: PageUses,
  clip: SourceElement,
  newId: string,
  /** Every id in use, which the piece adds its own to. */
  taken: Set<string>,
  /** Seconds between the clip's start and where the piece's content sat, and how far it then moved. */
  { elapsed, shift }: { elapsed: number; shift: number },
): SplitPiece {
  const own = clip.attrs.id;
  const elements = within(clip);
  const carried = cssPiece(page, clip, elapsed);
  const tail = /[a-z0-9]{6}$/.exec(newId)?.[0] ?? newId;
  taken.add(newId);
  const name = (base: string) => {
    const stem = `${base.replace(/-[a-z0-9]{6}$/, "")}-${tail}`;
    let next = stem;
    for (let n = 2; taken.has(next); n++) next = `${stem}-${n}`;
    taken.add(next);
    return next;
  };
  const ids = new Map(
    idsIn(elements).map((id) => [id, id === own ? newId : name(id)]),
  );
  const from = clip.attrs["data-composition-id"];
  const renames: Renames = {
    ids,
    scene: isScene(clip) && from ? { from, to: name(from) } : null,
  };
  return {
    page,
    clip,
    renames,
    shift,
    attributes(attrs, start) {
      const isClip = start === clip.start;
      const changes: AttributeChange[] = [];
      for (const [attribute, value] of Object.entries(attrs)) {
        const next =
          attribute === "id" && !isClip
            ? (ids.get(value) ?? value)
            : pointAtPiece(attribute, value, ids);
        if (next !== value) changes.push([attribute, next]);
      }
      if (isClip && renames.scene)
        changes.push(["data-composition-id", renames.scene.to]);
      return [...changes, ...carried.attributes(attrs, start)];
    },
    content(tag, text) {
      if (tag === "script") return sceneScript(text, renames, renamed) ?? text;
      const { uses } = sheetOf(text);
      if (!uses) return text;
      const root = parseCss(text);
      root.walkRules((rule) => {
        const next = renamed(rule.selector, renames);
        if (next !== rule.selector) rule.selector = next;
      });
      return root.toString();
    },
  };
}

/** Whether two scripts write the same timeline, so one can hold tweens copied from the other. */
const sameTimeline = (a: PlainScript, b: PlainScript) =>
  a.timelineVar === b.timelineVar &&
  a.defaults === b.defaults &&
  a.registered.map(({ name }) => name).join() ===
    b.registered.map(({ name }) => name).join();

const rulesNaming = (uses: StyleUses, { ids, scene }: Renames) => [
  ...[...ids.keys()].flatMap((id) => uses.named.get(id) ?? []),
  ...((scene && uses.scenes.get(scene.from)) ?? []),
];

/** A rule's declarations as written, from where its selector list ends. */
const declarations = (text: string, end: number) =>
  text.slice(end, text.indexOf("}", end)).trim();

/**
 * What the page's scripts and stylesheets gain so each new piece looks and moves as its clip did.
 * Null when a pasted clip's styles or script are not on this page.
 */
export function splitEdits(
  page: PageUses,
  pieces: readonly SplitPiece[],
  removed: readonly SourceElement[],
) {
  const kept = (element: SourceElement | null): element is SourceElement =>
    !!element && !removed.some((clip) => inside(element, clip));
  const scripts = page.scripts.flatMap(({ element, uses }) =>
    uses && kept(element) ? [{ element, uses, added: "" }] : [],
  );
  const styles = page.styles.flatMap(({ element, uses, text }) =>
    uses && kept(element)
      ? [{ element, uses, text, added: new Map<number, Set<string>>() }]
      : [],
  );
  for (const { page: from, clip, renames, shift } of pieces) {
    const own = from === page;
    const lookups = tweensOf(from, clip, [...renames.ids.keys()]);
    for (const { element, uses } of from.scripts) {
      if (!uses || !element || inside(element, clip)) continue;
      const targets = new Map<ScriptTween, string[]>();
      for (const { lookup, selector, element: source } of lookups)
        if (source === element && lookup.tween)
          targets.set(lookup.tween, [
            ...(targets.get(lookup.tween) ?? []),
            renamed(selector, renames),
          ]);
      const tweens = uses.tweens.flatMap((tween) => {
        const selectors = targets.get(tween);
        return selectors ? [{ tween, selector: selectors.join(", ") }] : [];
      });
      if (!tweens.length) continue;
      const script = scripts.find((script) =>
        own ? script.element === element : sameTimeline(script.uses, uses),
      );
      if (script) script.added += pieceScript(script.uses, { tweens, shift });
      else if (!own) return null;
    }
    for (const { element, uses, text } of from.styles) {
      if (!uses || !element || inside(element, clip)) continue;
      for (const rule of rulesNaming(uses, renames)) {
        const found = styles.flatMap((style) =>
          own
            ? style.element === element
              ? [{ style, end: rule.end }]
              : []
            : rulesNaming(style.uses, renames)
                .filter(
                  ({ selector, end }) =>
                    selector === rule.selector &&
                    declarations(style.text, end) ===
                      declarations(text, rule.end),
                )
                .map(({ end }) => ({ style, end })),
        );
        if (!found.length && !own) return null;
        for (const { style, end } of found) {
          const list = style.added.get(end) ?? new Set();
          list.add(renamed(rule.selector, renames));
          style.added.set(end, list);
        }
      }
    }
  }
  return [
    ...scripts.flatMap(({ element, uses, added: text }) => {
      const at = element.openEnd + uses.end;
      return text ? [{ start: at, end: at, text }] : [];
    }),
    ...styles.flatMap(({ element, text, added }) =>
      [...added].map(([end, selectors]) => {
        const line = text.lastIndexOf("\n", end - 1) + 1;
        const indent = /^[\t ]*/.exec(text.slice(line))![0];
        return {
          start: element.openEnd + end,
          end: element.openEnd + end,
          text: [...selectors]
            .map((selector) => `,\n${indent}${selector}`)
            .join(""),
        };
      }),
    ),
  ];
}
