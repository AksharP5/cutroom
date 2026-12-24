import {
  escapeCssAttributeValue,
  escapeCssIdentifier,
  parseAttributeSelector,
  replaceSelectorAttributeTokens,
  replaceSelectorIdTokens,
  selectorIdTokens,
} from "@hyperframes/core/compiler/selector-id-tokens";
import { parseStartExpression } from "@hyperframes/parsers/composition-contract";
import { parseCss } from "@hyperframes/parsers/postcss";
import type {
  AttributeChange,
  ParsedComposition,
  SourceElement,
} from "./composition";
import {
  sceneScript,
  scriptRefusal,
  scriptUses,
  seconds,
  tweenEdits,
} from "./splitScript";
import type { PieceTweens, ScriptUses, TweenUse } from "./splitScript";

const BESIDE_OTHERS =
  "A style rule or animation picks it by its place beside other elements.";
const INSIDE_PSEUDO =
  "A style rule or animation names its ID inside another condition, such as :not().";
const BY_ID_ATTRIBUTE = "A style rule matches its id attribute.";
const CSS_ANIMATION =
  "Its CSS animation can't be carried on from the middle in a second piece.";
const REACHES_OUT =
  "It is a scene written in this page, and its script reaches outside it.";
const NESTED_SCENE = "It holds another scene written in this page.";

interface NamedSelector {
  selector: string;
  /** Where its rule's selector list ends. */
  end: number;
}

/** A rule that starts or delays a CSS animation, by the element its selector picks. */
export interface AnimatedRule {
  tag: string | null;
  ids: string[];
  classes: string[];
  pseudo: boolean;
  /** Each animation's delay in seconds, or null when the rule leaves it to a variable. */
  delays: number[] | null;
}

interface StyleUses {
  named: Map<string, NamedSelector[]>;
  scenes: Map<string, NamedSelector[]>;
  refusals: Map<string, string>;
  animated: AnimatedRule[];
}

interface PageBlock<Uses> {
  element: SourceElement;
  text: string;
  /** Null when Cutroom can't read the block. */
  uses: Uses | null;
}

/** What the page's own scripts and stylesheets do with the ids they name. */
export interface PageUses {
  scripts: PageBlock<ScriptUses>[];
  styles: PageBlock<StyleUses>[];
  /** Every id something names, by which most clips are left alone. */
  named: ReadonlySet<string>;
  linked: LinkedUses;
}

/** What the project's own files linked from the page do with its elements. */
export interface LinkedUses {
  /** The ids they name, by the file's path. */
  ids: ReadonlyMap<string, string>;
  animated: readonly AnimatedRule[];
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

/** Why a selector that names `id` would not pick a second element in the same way. */
function selectorRefusal(
  selector: string,
  id: string,
  isClip: boolean,
): string | undefined {
  const plain = withoutParens(selector);
  const count = (text: string) =>
    selectorIdTokens(text).filter((token) => token === id).length;
  if (count(plain) !== count(selector)) return INSIDE_PSEUDO;
  if (!isClip) return;
  const compounds = plain
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s*([>+~])\s*/g, "$1")
    .split(/(?=[\s>+~])/);
  for (const compound of compounds)
    if (
      selectorIdTokens(compound).includes(id) &&
      (compound.startsWith("+") ||
        /:(?:first|last|only)-(?:child|of-type)|:nth-/.test(compound))
    )
      return BESIDE_OTHERS;
}

const animationDelays = (value: string): number[] | null =>
  /var\(|calc\(|env\(/i.test(value)
    ? null
    : withoutParens(value)
        .split(",")
        .map((animation) => {
          const times = animation.match(/(?<![\w.-])[-+]?[\d.]+m?s\b/gi) ?? [];
          const delay = times[1] ?? "0s";
          return Number.parseFloat(delay) / (/ms$/i.test(delay) ? 1000 : 1);
        });

function readStyle(css: string): StyleUses | null {
  const uses: StyleUses = {
    named: new Map(),
    scenes: new Map(),
    refusals: new Map(),
    animated: [],
  };
  const add = (
    map: Map<string, NamedSelector[]>,
    name: string,
    entry: NamedSelector,
  ) => {
    const list = map.get(name);
    if (list) list.push(entry);
    else map.set(name, [entry]);
  };
  try {
    const root = parseCss(css);
    root.walkAtRules((rule) => {
      if (rule.params.includes("#"))
        for (const id of selectorIdTokens(rule.params.replace(/[()]/g, " ")))
          uses.refusals.set(id, INSIDE_PSEUDO);
    });
    root.walkRules((rule) => {
      const { parent } = rule;
      if (
        parent?.type === "atrule" &&
        "name" in parent &&
        /keyframes$/i.test(parent.name)
      )
        return;
      const list = rule.raws.selector?.raw ?? rule.selector;
      const end = rule.source!.start!.offset + list.length;
      const selectors = selectorsOf(rule.selector);
      for (const selector of selectors) {
        const entry = { selector, end };
        for (const id of new Set(selectorIdTokens(selector)))
          add(uses.named, id, entry);
        if (!selector.includes("[")) continue;
        replaceSelectorAttributeTokens(selector, (predicate) => {
          const attribute = parseAttributeSelector(predicate);
          if (attribute?.name === "data-composition-id")
            add(uses.scenes, attribute.value, entry);
          if (attribute?.name === "id" && /^[~$]?=$/.test(attribute.operator))
            uses.refusals.set(attribute.value, BY_ID_ATTRIBUTE);
          return predicate;
        });
      }
      let delays: number[] | null | undefined;
      rule.each((node) => {
        if (node.type !== "decl") return;
        const property = node.prop.toLowerCase().replace(/^-webkit-/, "");
        if (property === "animation-name") delays ??= [0];
        if (property === "animation") delays = animationDelays(node.value);
        if (property === "animation-delay")
          delays = animationDelays(
            node.value
              .split(",")
              .map((delay) => `0s ${delay}`)
              .join(","),
          );
        if (delays && node.important && property.startsWith("animation"))
          delays = null;
      });
      if (delays === undefined) return;
      for (const selector of selectors) {
        const compound = withoutParens(selector)
          .replace(/\[[^\]]*\]/g, "")
          .trim()
          .split(/[\s>+~]+/)
          .at(-1)!;
        uses.animated.push({
          tag: /^[a-z][\w-]*/i.exec(compound)?.[0].toLowerCase() ?? null,
          ids: selectorIdTokens(compound),
          classes: [...compound.matchAll(/\.([\w-]+)/g)].map(
            ([, name]) => name!,
          ),
          pseudo: /:(?:before|after)\b/i.test(compound),
          delays,
        });
      }
    });
  } catch {
    return null;
  }
  return uses;
}

const styles = new Map<string, StyleUses | null>();
const STYLES_KEPT = 32;
function styleUses(css: string) {
  const known = styles.get(css);
  if (known !== undefined) return known;
  const uses = readStyle(css);
  styles.set(css, uses);
  if (styles.size > STYLES_KEPT) styles.delete(styles.keys().next().value!);
  return uses;
}

/** The ids a linked stylesheet or script names, and the CSS animations it starts. */
export function linkedFile(
  file: string,
  text: string,
): { ids: Iterable<string>; animated: readonly AnimatedRule[] } {
  if (/\.css$/i.test(file)) {
    const uses = styleUses(text);
    return uses
      ? {
          ids: [...uses.named.keys(), ...uses.refusals.keys()],
          animated: uses.animated,
        }
      : { ids: words(text), animated: [] };
  }
  const uses = scriptUses(text);
  return {
    ids: uses
      ? [
          ...uses.tweens.keys(),
          ...uses.refusals.keys(),
          ...(uses.computedLookup ? uses.words : []),
        ]
      : words(text),
    animated: [],
  };
}

const words = (text: string) =>
  [...text.matchAll(/#([\w-]+)|(["'`])([\w-]+)\2/g)].map(
    ([, hash, , quoted]) => hash ?? quoted!,
  );

/** Reads the page's authored script and style elements. */
export function pageUses(
  elements: readonly SourceElement[],
  textOf: (element: SourceElement) => string,
  linked: LinkedUses = { ids: new Map(), animated: [] },
): PageUses {
  const page: PageUses & { named: Set<string> } = {
    scripts: [],
    styles: [],
    named: new Set(linked.ids.keys()),
    linked,
  };
  const name = (names: Iterable<string>) => {
    for (const id of names) page.named.add(id);
  };
  for (const element of elements) {
    const text = textOf(element);
    if (!text.trim()) continue;
    if (element.tag === "style") {
      const uses = styleUses(text);
      page.styles.push({ element, text, uses });
      if (uses) {
        name(uses.named.keys());
        name(uses.refusals.keys());
      } else name(words(text));
      continue;
    }
    if (/json|importmap/i.test(element.attrs.type ?? "")) continue;
    const uses = scriptUses(text);
    page.scripts.push({ element, text, uses });
    if (!uses) {
      name(words(text));
      continue;
    }
    name(uses.tweens.keys());
    name(uses.refusals.keys());
    if (uses.computedLookup) name(uses.words);
  }
  return page;
}

const inside = (element: SourceElement, clip: SourceElement) =>
  element.start >= clip.start && element.end <= clip.end;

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

interface Renames {
  ids: ReadonlyMap<string, string>;
  scene: { from: string; to: string } | null;
}

function renamed(selector: string, { ids, scene }: Renames) {
  const next = replaceSelectorIdTokens(
    selector,
    [...ids.keys()],
    (id) => `#${escapeCssIdentifier(ids.get(id)!)}`,
  );
  if (!scene || !next.includes("[")) return next;
  return replaceSelectorAttributeTokens(next, (predicate) => {
    const attribute = parseAttributeSelector(predicate);
    return attribute?.name === "data-composition-id" &&
      attribute.operator === "=" &&
      attribute.value === scene.from
      ? `[data-composition-id="${escapeCssAttributeValue(scene.to)}"]`
      : predicate;
  });
}

/** A selector list's members that name something in the clip, for its second piece. */
const forPiece = (list: string, renames: Renames) =>
  selectorsOf(list).flatMap((selector) => {
    const next = renamed(selector, renames);
    return next === selector ? [] : [next];
  });

/** The CSS animation delays an element's stylesheets give it: null for no animation, a reason when they can't be told. */
function delaysOf(
  page: PageUses,
  { tag, attrs }: Pick<SourceElement, "tag" | "attrs">,
): number[] | string | null {
  const classes = new Set((attrs.class ?? "").split(/\s+/));
  const rules = [
    ...page.linked.animated,
    ...page.styles.flatMap(({ uses }) => uses?.animated ?? []),
  ].filter(
    (rule) =>
      (!rule.tag || rule.tag === tag) &&
      rule.ids.every((id) => id === attrs.id) &&
      rule.classes.every((name) => classes.has(name)),
  );
  const own = /(?:^|;)\s*animation-delay\s*:([^;]*)/i.exec(attrs.style ?? "");
  if (!rules.length && !/(?:^|;)\s*animation/i.test(attrs.style ?? ""))
    return null;
  const [rule] = rules;
  if (rules.length !== 1 || rule!.pseudo) return CSS_ANIMATION;
  const delays = own
    ? animationDelays(
        own[1]!
          .split(",")
          .map((delay) => `0s ${delay}`)
          .join(","),
      )
    : rule!.delays;
  return delays ?? CSS_ANIMATION;
}

/** What a clip's second piece has to take over, or null when nothing depends on its ids. */
function dependentIds(page: PageUses, clip: SourceElement) {
  const own = clip.attrs.id;
  const named = !!own && page.named.has(own);
  if (!named && !clip.children.length && !clip.content.length) return null;
  const elements = within(clip);
  const inner = elements
    .slice(1)
    .flatMap(({ attrs }) => (attrs.id ? [attrs.id] : []));
  if (!named && !inner.length) return null;
  return { elements, ids: [...(own ? [own] : []), ...inner] };
}

/** Why a clip can't be split, when a second piece would not play as the clip does. */
export function splitRefusal(
  page: PageUses,
  clip: SourceElement,
): string | undefined {
  const depends = dependentIds(page, clip);
  if (!depends) return;
  const { elements, ids } = depends;
  const own = clip.attrs.id;
  const scene = isScene(clip) ? clip.attrs["data-composition-id"]! : null;
  for (const id of ids) {
    const file = page.linked.ids.get(id);
    if (file)
      return `${file} names ${id === own ? "its ID" : `the ID ${id} inside it`}.`;
  }
  for (const { element, text, uses } of page.scripts) {
    if (inside(element, clip)) continue;
    if (!uses) {
      const named = new Set(words(text));
      if (ids.some((id) => named.has(id)))
        return "A script Cutroom can't read names its ID.";
      continue;
    }
    const refusal = scriptRefusal(uses, ids);
    if (refusal) return refusal;
    for (const id of ids)
      for (const { selector } of uses.tweens.get(id) ?? []) {
        const reason = selectorRefusal(selector, id, id === own);
        if (reason) return reason;
      }
  }
  for (const { text, uses } of page.styles) {
    if (!uses) {
      const named = new Set(words(text));
      if (ids.some((id) => named.has(id)))
        return "A stylesheet Cutroom can't read names its ID.";
      continue;
    }
    for (const id of ids) {
      const refusal = uses.refusals.get(id);
      if (refusal) return refusal;
      for (const { selector } of uses.named.get(id) ?? []) {
        const reason = selectorRefusal(selector, id, id === own);
        if (reason) return reason;
      }
    }
  }
  for (const element of elements) {
    const delays = delaysOf(page, element);
    if (typeof delays === "string") return delays;
    if (element === clip) continue;
    if (isScene(element)) return NESTED_SCENE;
    // An element with timing of its own starts its CSS animation then, not when the clip does.
    if (
      element.attrs["data-start"] !== undefined &&
      within(element).some((item) => delaysOf(page, item))
    )
      return CSS_ANIMATION;
  }
  const renames = {
    ids: new Map(ids.map((id) => [id, id])),
    scene: scene === null ? null : { from: scene, to: scene },
  };
  for (const { element, text } of page.scripts)
    if (inside(element, clip) && sceneScript(text, renames, renamed) === null)
      return REACHES_OUT;
}

/** One new piece of a clip whose look or animation depends on its ids. */
export interface SplitPiece {
  clip: SourceElement;
  renames: Renames;
  /** Seconds the piece plays later than the content it was cut from. */
  shift: number;
  /** Changes to one element of the piece's markup, beside the ones every copy gets. */
  attributes(
    tag: string,
    attrs: Readonly<Record<string, string>>,
    isClip: boolean,
  ): AttributeChange[];
  /** The piece's own copy of a script or stylesheet inside the clip. */
  content(tag: string, text: string): string;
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
  return value.replace(
    /url\(\s*(["']?)#([^"')\s]+)\1\s*\)/g,
    (whole, quote: string, id: string) =>
      ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : whole,
  );
}

/** Plans a new piece, or null when it needs nothing beyond the clip's own markup. */
export function splitPiece(
  {
    page,
    ids: taken,
    elements: clips,
  }: Pick<ParsedComposition, "page" | "ids" | "elements">,
  clip: SourceElement,
  newId: string,
  /** Seconds between the clip's start and where the piece's content sat, and how far it then moved. */
  { elapsed, shift }: { elapsed: number; shift: number },
): SplitPiece | null {
  const depends = dependentIds(page, clip);
  if (!depends) return null;
  const own = clip.attrs.id;
  // Just past the cut: rounding must not leave a frame short of the keyframe it lands on.
  const played = Math.ceil((elapsed + 1e-6) * 1e6) / 1e6;
  const tail = /[a-z0-9]{6}$/.exec(newId)?.[0] ?? newId;
  const used = new Set([newId]);
  const name = (base: string) => {
    const stem = `${base.replace(/-[a-z0-9]{6}$/, "")}-${tail}`;
    let next = stem;
    for (let n = 2; taken.has(next) || used.has(next) || clips.has(next); n++)
      next = `${stem}-${n}`;
    used.add(next);
    return next;
  };
  const ids = new Map(
    depends.ids.map((id) => [id, id === own ? newId : name(id)]),
  );
  const from = clip.attrs["data-composition-id"];
  const renames: Renames = {
    ids,
    scene: isScene(clip) && from ? { from, to: name(from) } : null,
  };
  return {
    clip,
    renames,
    shift,
    attributes(tag, attrs, isClip) {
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
      const delays = delaysOf(page, {
        tag,
        attrs: isClip && own ? { ...attrs, id: own } : attrs,
      });
      if (elapsed && Array.isArray(delays)) {
        const style = (attrs.style ?? "")
          .replace(/(^|;)\s*animation-delay\s*:[^;]*/gi, "$1")
          .replace(/[;\s]+$/, "");
        const delay = delays
          .map((value) => `${seconds(value - played)}s`)
          .join(", ");
        changes.push([
          "style",
          `${style ? `${style}; ` : ""}animation-delay: ${delay}`,
        ]);
      }
      return changes;
    },
    content(tag, text) {
      if (tag === "script") return sceneScript(text, renames, renamed) ?? text;
      const uses = styleUses(text);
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

/** What the page's scripts and stylesheets gain so each new piece looks and moves as its clip did. */
export function splitEdits(
  page: PageUses,
  pieces: readonly SplitPiece[],
  removed: readonly SourceElement[],
) {
  const edits: { start: number; end: number; text: string }[] = [];
  const kept = (element: SourceElement) =>
    !removed.some((clip) => inside(element, clip));
  for (const { element, uses } of page.scripts) {
    if (!uses || !kept(element)) continue;
    const copies: PieceTweens[] = [];
    for (const { clip, renames, shift } of pieces) {
      if (inside(element, clip)) continue;
      const tweens = new Set<TweenUse>();
      for (const id of renames.ids.keys())
        for (const tween of uses.tweens.get(id) ?? []) tweens.add(tween);
      if (tweens.size)
        copies.push({
          tweens: [...tweens].sort((a, b) => a.order - b.order),
          target: (selector) => forPiece(selector, renames).join(", "),
          shift,
        });
    }
    for (const edit of tweenEdits(uses, copies))
      edits.push({
        start: element.openEnd + edit.start,
        end: element.openEnd + edit.end,
        text: edit.text,
      });
  }
  for (const { element, uses, text } of page.styles) {
    if (!uses || !kept(element)) continue;
    const added = new Map<number, Set<string>>();
    for (const { clip, renames } of pieces) {
      if (inside(element, clip)) continue;
      const named = [...renames.ids.keys()].flatMap(
        (id) => uses.named.get(id) ?? [],
      );
      if (renames.scene)
        named.push(...(uses.scenes.get(renames.scene.from) ?? []));
      for (const { selector, end } of named) {
        const list = added.get(end) ?? new Set();
        list.add(renamed(selector, renames));
        added.set(end, list);
      }
    }
    for (const [end, selectors] of added) {
      const line = text.lastIndexOf("\n", end - 1) + 1;
      const indent = /^[\t ]*/.exec(text.slice(line))![0];
      edits.push({
        start: element.openEnd + end,
        end: element.openEnd + end,
        text: [...selectors]
          .map((selector) => `,\n${indent}${selector}`)
          .join(""),
      });
    }
  }
  return edits;
}
