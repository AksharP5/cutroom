import {
  parseGsapScriptAcorn,
  parseGsapScriptAcornForWrite,
} from "@hyperframes/parsers/gsap-parser-acorn";
import { simple } from "acorn-walk";
import type { Expression, MemberExpression, Super } from "acorn";
import { parseHTML } from "linkedom";
import { canonicalSeconds } from "../../shared/timeline/apply";
import type { ClipOrigin } from "../../shared/timeline/apply";
import { clipName } from "../../shared/timeline/labels";
import type { AnimationLeftBehind, Clip } from "../../shared/timeline/schema";
import type { ParsedComposition } from "./composition";

type SourceElement = ParsedComposition["roots"][number];
type ParsedAnimation = ReturnType<
  typeof parseGsapScriptAcorn
>["animations"][number];

const GSAP_CALL =
  /\bgsap\s*(?:\.\s*(?:timeline|to|from|fromTo|set)|\[\s*["'](?:timeline|to|from|fromTo|set)["']\s*\])\s*\(/;
const TWEEN_CALL =
  /(?:\.\s*(?:to|from|fromTo|set)|\[\s*["'](?:to|from|fromTo|set)["']\s*\])\s*\(/;
const SIMPLE_SELECTOR_TOKEN = /^[#.][\w-]+$/;
const NON_SIMPLE_QUOTED_ID = /[^ -~]|["'`]/;
const ANONYMOUS_ATTRS = [
  "data-start",
  "data-duration",
  "data-track-index",
  "src",
] as const;
// Elements where parse5 and linkedom can disagree on live descendants or raw-text parsing.
const FALLBACK_TAGS = new Set([
  "noscript",
  "iframe",
  "noembed",
  "noframes",
  "table",
  "plaintext",
  "select",
  "form",
]);
const FOREIGN_TAGS = new Set(["svg", "math"]);
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const EMPTY_ANIMATIONS: readonly ParsedAnimation[] = [];
const SCRIPT_CACHE_MAX = 32;
const SCRIPT_CACHE_MAX_BYTES = 512_000;

interface ScriptTokenIndex {
  readonly selectorTokens: ReadonlySet<string>;
  readonly quotedTokens: ReadonlySet<string>;
}

interface CachedScript {
  readonly hasGsapCall: boolean;
  readonly hasTweenCall: boolean;
  animations?: readonly ParsedAnimation[];
  tokens?: ScriptTokenIndex;
}

const scriptCache = new Map<string, CachedScript>();

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isSimpleQuotedId = (id: string) =>
  id.length > 0 && id.length <= 256 && !NON_SIMPLE_QUOTED_ID.test(id);

function getScriptEntry(
  text: string,
  local: Map<string, CachedScript>,
): CachedScript {
  const existing = local.get(text);
  if (existing) return existing;
  if (text.length <= SCRIPT_CACHE_MAX_BYTES) {
    const cached = scriptCache.get(text);
    if (cached) {
      scriptCache.delete(text);
      scriptCache.set(text, cached);
      local.set(text, cached);
      return cached;
    }
  }
  const entry: CachedScript = {
    hasGsapCall: GSAP_CALL.test(text),
    hasTweenCall: TWEEN_CALL.test(text),
  };
  local.set(text, entry);
  if (text.length <= SCRIPT_CACHE_MAX_BYTES) {
    scriptCache.set(text, entry);
    if (scriptCache.size > SCRIPT_CACHE_MAX)
      scriptCache.delete(scriptCache.keys().next().value!);
  }
  return entry;
}

function getScriptAnimations(
  text: string,
  local: Map<string, CachedScript>,
): readonly ParsedAnimation[] {
  if (!text) return EMPTY_ANIMATIONS;
  const entry = getScriptEntry(text, local);
  if (entry.animations !== undefined) return entry.animations;
  const collected: ParsedAnimation[] = [];
  let current = text;
  while (current) {
    const parsed = parseGsapScriptAcorn(current);
    for (const animation of parsed.animations) {
      if (!animation.global) collected.push(animation);
    }
    if (
      parsed.multipleTimelines &&
      parsed.postamble &&
      parsed.postamble.length < current.length
    ) {
      current = parsed.postamble;
    } else {
      break;
    }
  }
  entry.animations = collected;
  return collected;
}

function getScriptTokens(text: string, entry: CachedScript): ScriptTokenIndex {
  if (entry.tokens) return entry.tokens;
  const lower = text.toLowerCase();
  const selectorTokens = new Set<string>();
  const selectorRe = /[#.][\w-]+/g;
  for (
    let match = selectorRe.exec(lower);
    match;
    match = selectorRe.exec(lower)
  ) {
    selectorTokens.add(match[0]);
  }
  const quotedTokens = new Set<string>();
  const quoteRe = /["'`]/g;
  let prev = -1;
  for (let match = quoteRe.exec(lower); match; match = quoteRe.exec(lower)) {
    if (prev !== -1) {
      const len = match.index - prev - 1;
      if (len > 0 && len <= 256)
        quotedTokens.add(lower.slice(prev + 1, match.index));
    }
    prev = match.index;
  }
  entry.tokens = { selectorTokens, quotedTokens };
  return entry.tokens;
}

interface SourceScript {
  readonly hasSrc: boolean;
  readonly src: string | null;
  readonly inlineText: string;
}

interface FastTreeInfo {
  readonly scripts: SourceScript[];
  readonly idsByLower: Map<string, SourceElement[]>;
  readonly anonymousTimed: SourceElement[];
}

function findFirstTemplate(
  source: ParsedComposition,
  elements: readonly SourceElement[],
  enclosingCompId: string | null,
  inForeign: boolean,
):
  | {
      kind: "found";
      template: SourceElement;
      compId: string | null;
      inForeign: boolean;
    }
  | { kind: "missing" }
  | { kind: "fallback" } {
  for (const el of elements) {
    if (FALLBACK_TAGS.has(el.tag)) return { kind: "fallback" };
    let nextCompId = enclosingCompId;
    if (Object.hasOwn(el.attrs, "data-composition-id")) {
      if (
        !source.html.slice(el.start, el.openEnd).includes("data-composition-id")
      )
        return { kind: "fallback" };
      nextCompId = el.attrs["data-composition-id"]!;
    }
    if (el.tag === "template") {
      if (inForeign) return { kind: "fallback" };
      return { kind: "found", template: el, compId: nextCompId, inForeign };
    }
    if (el.children.length) {
      const result = findFirstTemplate(
        source,
        el.children,
        nextCompId,
        inForeign || FOREIGN_TAGS.has(el.tag),
      );
      if (result.kind !== "missing") return result;
    }
  }
  return { kind: "missing" };
}

function collectSourceTree(
  source: ParsedComposition,
  wantedIds: ReadonlySet<string>,
  hasAnonymousCandidate: boolean,
): FastTreeInfo | null {
  let scopedRoots: readonly SourceElement[] = source.roots;
  let initialCompId: string | null = null;
  let initialForeign = false;
  if (source.scope === "sub-composition") {
    const found = findFirstTemplate(source, source.roots, null, false);
    if (found.kind === "fallback") return null;
    if (found.kind === "found") {
      scopedRoots = found.template.content;
      initialCompId = found.compId;
      initialForeign = found.inForeign;
    }
  }
  const rootCompId = source.root.attrs["data-composition-id"];
  const scripts: SourceScript[] = [];
  const idsByLower = new Map<string, SourceElement[]>();
  const anonymousTimed: SourceElement[] = [];

  const visit = (
    elements: readonly SourceElement[],
    enclosingCompId: string | null,
    inForeign: boolean,
    enclosingEnd: number,
  ): boolean => {
    for (const el of elements) {
      if (FALLBACK_TAGS.has(el.tag)) return false;
      let nextCompId = enclosingCompId;
      if (Object.hasOwn(el.attrs, "data-composition-id")) {
        if (
          !source.html
            .slice(el.start, el.openEnd)
            .includes("data-composition-id")
        )
          return false;
        nextCompId = el.attrs["data-composition-id"]!;
      }
      if (el.tag === "script") {
        if (inForeign || el.start >= enclosingEnd) return false;
        const own = source.nodes[el.index]?.own;
        if (!own || own.length < 2 || own[1]![0] < el.openEnd) return false;
        if (nextCompId === null || nextCompId === rootCompId) {
          const hasSrc = Object.hasOwn(el.attrs, "src");
          const src = el.attrs.src || null;
          const inlineText = src
            ? ""
            : source.html.slice(el.openEnd, own[1]![0]);
          if (inlineText && /<\/script/i.test(inlineText)) return false;
          scripts.push({
            hasSrc,
            src,
            inlineText,
          });
        }
      }
      if (wantedIds.size && Object.hasOwn(el.attrs, "id")) {
        const lowerId = el.attrs.id!.toLowerCase();
        if (wantedIds.has(lowerId)) {
          const list = idsByLower.get(lowerId);
          if (list) list.push(el);
          else idsByLower.set(lowerId, [el]);
        }
      }
      if (
        hasAnonymousCandidate &&
        Object.hasOwn(el.attrs, "data-start") &&
        !el.attrs.id
      ) {
        anonymousTimed.push(el);
      }
      if (el.children.length) {
        const childEnd =
          el.end > 0 ? Math.min(enclosingEnd, el.end) : enclosingEnd;
        if (
          !visit(
            el.children,
            nextCompId,
            inForeign || FOREIGN_TAGS.has(el.tag),
            childEnd,
          )
        )
          return false;
      }
    }
    return true;
  };

  if (!visit(scopedRoots, initialCompId, initialForeign, Infinity)) return null;
  return { scripts, idsByLower, anonymousTimed };
}

interface CandidateTokens {
  readonly simpleSelectors: Set<string>;
  readonly simpleQuoted: Set<string>;
  readonly fallbackRegexes: RegExp[];
}

function collectCandidateTokens(
  source: ParsedComposition,
  pending: readonly { sourceId: string }[],
  treeInfo: FastTreeInfo,
): CandidateTokens | null {
  const out: CandidateTokens = {
    simpleSelectors: new Set(),
    simpleQuoted: new Set(),
    fallbackRegexes: [],
  };
  const visited = new Set<SourceElement>();
  const seenFallback = new Set<string>();
  const addSelectorToken = (token: string) => {
    if (SIMPLE_SELECTOR_TOKEN.test(token)) {
      out.simpleSelectors.add(token.toLowerCase());
      return;
    }
    const key = `s:${token.toLowerCase()}`;
    if (seenFallback.has(key)) return;
    seenFallback.add(key);
    out.fallbackRegexes.push(
      new RegExp(`${escapeRegex(token)}(?![\\w-])`, "i"),
    );
  };
  const addElementTokens = (element: SourceElement): boolean => {
    if (visited.has(element)) return true;
    visited.add(element);
    if (FOREIGN_TAGS.has(element.tag)) return false;
    if (!VOID_TAGS.has(element.tag)) {
      const own = source.nodes[element.index]?.own;
      if (!own || own.length < 2) return false;
    }
    if (element.attrs.id) addSelectorToken(`#${element.attrs.id}`);
    const className = element.attrs.class;
    if (className) {
      for (const name of className.split(/[\t\n\f\r ]+/)) {
        if (name) addSelectorToken(`.${name}`);
      }
    }
    for (const child of element.children) {
      if (!addElementTokens(child)) return false;
    }
    return true;
  };
  for (const candidate of pending) {
    const element = source.elements.get(candidate.sourceId);
    if (!element) continue;
    const authored = element.attrs.id;
    const nodes = authored
      ? (treeInfo.idsByLower.get(authored.toLowerCase()) ?? [])
      : treeInfo.anonymousTimed.filter(
          (node) =>
            node.tag === element.tag &&
            ANONYMOUS_ATTRS.every(
              (name) => node.attrs[name] === element.attrs[name],
            ),
        );
    for (const node of nodes) {
      if (!addElementTokens(node)) return null;
    }
    if (authored) {
      if (isSimpleQuotedId(authored)) {
        out.simpleQuoted.add(authored.toLowerCase());
      } else {
        const key = `q:${authored.toLowerCase()}`;
        if (!seenFallback.has(key)) {
          seenFallback.add(key);
          out.fallbackRegexes.push(
            new RegExp(`["'\x60]${escapeRegex(authored)}["'\x60]`, "i"),
          );
        }
      }
    }
  }
  return out;
}

function candidateTokensMatchScript(
  tokens: CandidateTokens,
  text: string,
  entry: CachedScript,
): boolean {
  if (tokens.simpleSelectors.size || tokens.simpleQuoted.size) {
    const index = getScriptTokens(text, entry);
    for (const token of tokens.simpleSelectors) {
      if (index.selectorTokens.has(token)) return true;
    }
    for (const id of tokens.simpleQuoted) {
      if (index.quotedTokens.has(id)) return true;
    }
  }
  for (const regex of tokens.fallbackRegexes) {
    if (regex.test(text)) return true;
  }
  return false;
}

/** Inspect authored animation only. Nothing returned here can change a script. */
export async function animationFeedback(
  before: ParsedComposition,
  after: ParsedComposition,
  shifts: ReadonlyMap<string, number>,
  origins: ReadonlyMap<string, ClipOrigin>,
  snapshots: ReadonlyMap<string, ParsedComposition>,
  readExternal: (src: string) => Promise<string | null>,
): Promise<AnimationLeftBehind[]> {
  const previous = new Map(
    before.timeline.clips.map((clip) => [clip.id, clip]),
  );
  type Candidate = { clip: Clip; sourceId: string };
  const contexts = new Map<ParsedComposition, Candidate[]>();
  const add = (source: ParsedComposition, candidate: Candidate) => {
    const candidates = contexts.get(source) ?? [];
    candidates.push(candidate);
    contexts.set(source, candidates);
  };
  for (const clip of after.timeline.clips) {
    const attrs = after.elements.get(clip.id)?.attrs;
    if (
      clip.kind === "composition" ||
      attrs?.["data-composition-id"] !== undefined ||
      attrs?.["data-composition-src"] !== undefined
    )
      continue;
    const old = previous.get(clip.id);
    if (old && !canonicalSeconds(shifts.get(clip.id) ?? 0)) continue;
    const origin = origins.get(clip.id);
    if (old) add(before, { clip, sourceId: old.id });
    else if (origin && "copyOf" in origin) {
      const source = previous.get(origin.copyOf);
      if (source) add(before, { clip, sourceId: source.id });
    } else if (origin && "clipboardId" in origin) {
      const snapshot = snapshots.get(origin.clipboardId)!;
      const source = snapshot.timeline.clips.find(
        (item) => item.id === origin.clipId,
      )!;
      add(snapshot, { clip, sourceId: source.id });
    }
    // A new element or pasted program can introduce an animation match after the edit too.
    add(after, {
      clip,
      sourceId: clip.id,
    });
  }
  const warnings = new Map<string, AnimationLeftBehind>();
  const localScripts = new Map<string, CachedScript>();
  const external = new Map<string, Promise<string | null>>();
  const loadExternal = (src: string) => {
    let loaded = external.get(src);
    if (!loaded) {
      loaded = readExternal(src);
      external.set(src, loaded);
    }
    return loaded;
  };
  for (const [source, candidates] of contexts) {
    const pending = candidates.filter(({ clip }) => !warnings.has(clip.id));
    if (!pending.length || !/<script\b/i.test(source.html)) continue;
    const wantedIds = new Set<string>();
    let hasAnonymousCandidate = false;
    for (const candidate of pending) {
      const element = source.elements.get(candidate.sourceId);
      if (!element) continue;
      if (element.attrs.id) wantedIds.add(element.attrs.id.toLowerCase());
      else hasAnonymousCandidate = true;
    }
    const treeInfo = collectSourceTree(
      source,
      wantedIds,
      hasAnonymousCandidate,
    );
    if (treeInfo) {
      if (!treeInfo.scripts.length) continue;
      const loadedScripts = await Promise.all(
        treeInfo.scripts.map(async (script) =>
          script.src
            ? ((await loadExternal(script.src)) ?? "")
            : script.inlineText,
        ),
      );
      let anyGsapCall = false;
      let anyTweenCall = false;
      let hasTweens = false;
      let candidateTokens: CandidateTokens | null = null;
      for (let i = 0; i < loadedScripts.length; i++) {
        const text = loadedScripts[i]!;
        const entry = getScriptEntry(text, localScripts);
        if (entry.hasGsapCall) anyGsapCall = true;
        if (entry.hasTweenCall) anyTweenCall = true;
        if (anyGsapCall && anyTweenCall) {
          hasTweens = true;
          break;
        }
        const isExternal = treeInfo.scripts[i]!.hasSrc;
        let shouldParse = !isExternal || entry.hasGsapCall;
        if (!shouldParse) {
          if (entry.animations !== undefined && entry.animations.length === 0)
            continue;
          if (candidateTokens === null) {
            const collected = collectCandidateTokens(source, pending, treeInfo);
            if (!collected) {
              hasTweens = true;
              break;
            }
            candidateTokens = collected;
          }
          shouldParse = candidateTokensMatchScript(
            candidateTokens,
            text,
            entry,
          );
        }
        if (shouldParse && getScriptAnimations(text, localScripts).length > 0) {
          hasTweens = true;
          break;
        }
      }
      if (!hasTweens) continue;
    }
    const { document } = parseHTML(source.html);
    const root =
      source.scope === "sub-composition"
        ? (document.querySelector("template") ?? document)
        : document;
    const ids = new Map<string, Element[]>();
    for (const node of root.querySelectorAll("[id]")) {
      const id = node.id.toLowerCase();
      ids.set(id, [...(ids.get(id) ?? []), node]);
    }
    const owners = new Map<Element, Candidate[]>();
    const hints = new Map<Candidate, RegExp>();
    for (const candidate of pending) {
      const element = source.elements.get(candidate.sourceId);
      if (!element) continue;
      const authored = element.attrs.id;
      const nodes = authored
        ? (ids.get(authored.toLowerCase()) ?? [])
        : Array.from(root.querySelectorAll("[data-start]")).filter(
            (node) =>
              !node.id &&
              node.tagName.toLowerCase() === element.tag &&
              ANONYMOUS_ATTRS.every(
                (name) =>
                  (node.getAttribute(name) ?? undefined) ===
                  element.attrs[name],
              ),
          );
      const tokens = new Set<string>();
      for (const node of nodes) {
        owners.set(node, [...(owners.get(node) ?? []), candidate]);
        for (const descendant of [
          node,
          ...node.querySelectorAll("[id], [class]"),
        ]) {
          if (descendant.id) tokens.add(`#${descendant.id}`);
          for (const name of (descendant.getAttribute("class") ?? "").split(
            /[\t\n\f\r ]+/,
          ))
            if (name) tokens.add(`.${name}`);
        }
      }
      const selectors = [...tokens].map(
        (token) => `${escapeRegex(token)}(?![\\w-])`,
      );
      if (authored) selectors.push(`["'\x60]${escapeRegex(authored)}["'\x60]`);
      if (selectors.length)
        hints.set(candidate, new RegExp(selectors.join("|"), "i"));
    }
    const scriptNodes = Array.from(root.querySelectorAll("script")).filter(
      (node) => {
        const host = node.closest("[data-composition-id]");
        return (
          !host ||
          host.getAttribute("data-composition-id") ===
            source.root.attrs["data-composition-id"]
        );
      },
    );
    const scripts = await Promise.all(
      scriptNodes.map(async (node) => {
        const src = node.getAttribute("src");
        if (!src) return node.textContent ?? "";
        return (await loadExternal(src)) ?? "";
      }),
    );
    const animations: ParsedAnimation[] = [];
    const inspected: string[] = [];
    let anyGsapCall = false;
    let anyTweenCall = false;
    for (const [index, text] of scripts.entries()) {
      const entry = getScriptEntry(text, localScripts);
      if (entry.hasGsapCall) anyGsapCall = true;
      if (entry.hasTweenCall) anyTweenCall = true;
      if (
        !scriptNodes[index]!.hasAttribute("src") ||
        entry.hasGsapCall ||
        [...hints.values()].some((hint) => hint.test(text))
      ) {
        inspected.push(text);
        animations.push(...getScriptAnimations(text, localScripts));
      }
    }
    const hasTweens = animations.length > 0 || (anyGsapCall && anyTweenCall);
    if (!hasTweens) continue;
    const matched = new Set<Candidate>();
    const targets = new Map<string, Element[]>();
    let dynamic = false;
    const match = (selector: string) => {
      if (!targets.has(selector)) {
        const direct = /^#([\w-]+)$/.exec(selector);
        try {
          targets.set(
            selector,
            direct
              ? (ids.get(direct[1].toLowerCase()) ?? [])
              : Array.from(root.querySelectorAll(selector)),
          );
        } catch {
          targets.set(selector, []);
        }
      }
      for (const target of targets.get(selector)!)
        for (let node: Element | null = target; node; node = node.parentElement)
          for (const candidate of owners.get(node) ?? [])
            matched.add(candidate);
    };
    for (const animation of animations) {
      const selector = animation.targetSelector;
      match(selector);
      // A compiler-created media id is absent from authored DOM, so prefer a nudge to silence.
      if (
        !targets.get(selector)!.length &&
        /#hf-(?:video|audio)-\d+/.test(selector)
      )
        dynamic = true;
    }
    // The upstream inspector does not expand every receiver form. Inspect unmatched targets
    // as whole literals; only expression targets may use loose source references.
    const loose: string[] = [];
    if (pending.some((candidate) => !matched.has(candidate))) {
      const parsed = inspected.map((text) => ({
        text,
        tree: parseGsapScriptAcornForWrite(text),
      }));
      const timelines = new Set<string>();
      const memberName = (node: MemberExpression) =>
        !node.computed && node.property.type === "Identifier"
          ? node.property.name
          : node.computed &&
              node.property.type === "Literal" &&
              typeof node.property.value === "string"
            ? node.property.value
            : null;
      const receiver = (node: Expression | Super): boolean => {
        if (node.type === "Identifier")
          return node.name === "gsap" || timelines.has(node.name);
        if (node.type === "MemberExpression")
          return (
            (node.object.type === "Identifier" &&
              node.object.name === "window" &&
              memberName(node) === "gsap") ||
            (node.object.type === "MemberExpression" &&
              memberName(node.object) === "__timelines")
          );
        if (
          node.type === "CallExpression" &&
          node.callee.type === "MemberExpression"
        )
          return receiver(node.callee.object);
        return false;
      };
      // Timeline declarations can be in an earlier inline or local script.
      for (const { tree } of parsed) {
        if (!tree) continue;
        simple(tree.ast, {
          VariableDeclarator(node) {
            if (
              node.id.type === "Identifier" &&
              node.init &&
              receiver(node.init)
            )
              timelines.add(node.id.name);
          },
          AssignmentExpression(node) {
            if (node.left.type === "Identifier" && receiver(node.right))
              timelines.add(node.left.name);
          },
        });
      }
      for (const { text, tree } of parsed) {
        if (!tree) continue;
        const literals = new Map<string, string>();
        simple(tree.ast, {
          VariableDeclaration(node) {
            if (node.kind !== "const") return;
            for (const declaration of node.declarations)
              if (
                declaration.id.type === "Identifier" &&
                declaration.init?.type === "Literal" &&
                typeof declaration.init.value === "string"
              )
                literals.set(declaration.id.name, declaration.init.value);
          },
        });
        let unresolvedTarget = false;
        const masked: { start: number; end: number }[] = [];
        simple(tree.ast, {
          TemplateLiteral(node) {
            if (!node.expressions.length) masked.push(node);
          },
          Literal(node) {
            if (typeof node.value === "string" && /[#.]/.test(node.value))
              masked.push(node);
          },
          CallExpression(node) {
            const callee = node.callee;
            if (
              callee.type !== "MemberExpression" ||
              !["to", "from", "fromTo", "set"].includes(
                memberName(callee) ?? "",
              ) ||
              !receiver(callee.object)
            )
              return;
            const target = node.arguments[0];
            const selector =
              target?.type === "Literal" && typeof target.value === "string"
                ? target.value
                : target?.type === "TemplateLiteral" &&
                    !target.expressions.length
                  ? target.quasis[0].value.cooked
                  : target?.type === "Identifier"
                    ? literals.get(target.name)
                    : null;
            if (typeof selector === "string") match(selector);
            else {
              unresolvedTarget = true;
            }
          },
        });
        if (
          unresolvedTarget &&
          animations.some((animation) => animation.hasUnresolvedSelector)
        )
          dynamic = true;
        if (unresolvedTarget) {
          let code = text;
          for (const span of masked.toSorted((a, b) => b.start - a.start))
            code =
              code.slice(0, span.start) +
              " ".repeat(span.end - span.start) +
              code.slice(span.end);
          loose.push(code);
        }
      }
    }
    for (const candidate of pending) {
      if (
        !matched.has(candidate) &&
        !dynamic &&
        !loose.some((text) => hints.get(candidate)?.test(text))
      )
        continue;
      warnings.set(candidate.clip.id, {
        clipId: candidate.clip.id,
        label: clipName(candidate.clip),
      });
    }
  }
  return [...warnings.values()];
}
