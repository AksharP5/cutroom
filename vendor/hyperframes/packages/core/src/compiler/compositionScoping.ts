// Modified by Cutroom to give each scene's `hf-seek` listeners and GPU clocks the scene's own time,
// so a scene never takes the timeline of the film or of another copy that shares its id, and so a
// scene that fits itself to its clip is told how far into its own time it plays, and to keep the GSAP
// defaults a scene sets to that scene, to keep a scene's `*` rules to that scene, and
// to play each scene's own `@keyframes` when another scene uses the same name, and to let a scene's
// script find the scene through `document.currentScript`, and to give each scene's script random values
// of its own that repeat, and to give a scene's module scripts the scene's own document and GSAP, and
// each copy of a scene the values it put on the page itself.
import { fnv1a32 } from "../canary";
import { getSvgSelectorAliasesScript } from "../generated/svg-selector-aliases-inline";
import postcss, { type AtRule, type Node, type Rule } from "postcss";
import { parseCss as parseProjectCss } from "@hyperframes/parsers/postcss";
import { escapeCssIdentifier, replaceSelectorIdTokens } from "./selectorIdTokens";
import { SCENE_PARTS_META } from "../sceneParts";

const AUTHORED_ROOT_ID_ATTR = "data-hf-authored-id";
const INNER_ROOT_ATTR = "data-hf-inner-root";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeCssAttributeValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/</g, "\\3c ");
}

function getAuthoredRootIdSelectorForms(authoredRootId: string): string[] {
  const trimmed = authoredRootId.trim();
  if (!trimmed) return [];
  return Array.from(new Set([trimmed, escapeCssIdentifier(trimmed)])).filter(Boolean);
}

function replaceAuthoredRootIdSelectors(
  selector: string,
  authoredRootId: string,
  replacement: string,
): string {
  const forms = getAuthoredRootIdSelectorForms(authoredRootId);
  return replaceSelectorIdTokens(selector, forms, () => replacement);
}

function normalizeAuthoredRootIdSelector(selector: string, authoredRootId?: string | null): string {
  const trimmed = authoredRootId?.trim();
  if (!trimmed) return selector;
  return replaceAuthoredRootIdSelectors(
    selector,
    trimmed,
    `[${AUTHORED_ROOT_ID_ATTR}="${escapeCssAttributeValue(trimmed)}"]`,
  );
}

/** The composition's own box: the host when it renders content directly, or the
 *  flattened inner root when one is preserved below the host. Used both for a
 *  bare composition-root selector and for remapped document-level selectors.
 *  Relies on `:has()` (Chrome 105 / Safari 15.4 / Firefox 121) — an existing
 *  baseline for the bare-root case, noted here for new callers. */
function compositionBoxSelector(scope: string): string {
  return `${scope}:not(:has([${INNER_ROOT_ATTR}])), ${scope} > [${INNER_ROOT_ATTR}]`;
}

function dropRootCompositionIdAttr(
  selector: string,
  authoredRootId: string | null | undefined,
  compositionId: string,
): string {
  const trimmed = authoredRootId?.trim();
  if (!trimmed) return selector;
  const authored = escapeRegExp(`[${AUTHORED_ROOT_ID_ATTR}="${escapeCssAttributeValue(trimmed)}"]`);
  const quotedCompId = escapeRegExp(compositionId);
  const comp = String.raw`\[\s*data-composition-id\s*=\s*(?:"${quotedCompId}"|'${quotedCompId}')\s*\]`;
  return selector.replace(new RegExp(`(${authored})${comp}|${comp}(${authored})`, "g"), "$1$2");
}

function scopeSelector(
  selector: string,
  scope: string,
  compositionId: string,
  authoredRootId?: string | null,
  compoundAuthoredRoot?: boolean,
  scopeRootSelectors?: boolean,
): string {
  const authored = normalizeAuthoredRootIdSelector(selector, authoredRootId);
  const wrapperAlone = dropRootCompositionIdAttr(authored, authoredRootId, compositionId);
  const scopeOnce = (text: string) =>
    scopeSelectorOnce(
      text,
      scope,
      compositionId,
      authoredRootId,
      compoundAuthoredRoot,
      scopeRootSelectors,
    );
  if (wrapperAlone === authored) return scopeOnce(selector);
  // A named host carries the id, the preserved inner root the authored id; an anonymous host's wrapper carries both.
  return `${scopeOnce(authored).trim()}, ${scopeOnce(wrapperAlone).trim()}`;
}

function scopeSelectorOnce(
  selector: string,
  scope: string,
  compositionId: string,
  authoredRootId?: string | null,
  compoundAuthoredRoot?: boolean,
  scopeRootSelectors?: boolean,
): string {
  const selectorWithoutAuthoredRootId = normalizeAuthoredRootIdSelector(selector, authoredRootId);
  const selectorWithoutRootTiming = normalizeCompositionRootSelector(
    selectorWithoutAuthoredRootId,
    scope,
    compositionId,
  );
  const trimmed = selectorWithoutRootTiming.trim();
  if (!trimmed) return selector;
  if (trimmed === "*") {
    // `:where` keeps the weight `*` has, none, so the scene's own rules still win over its reset.
    return scopeRootSelectors ? `:where(${scope}, ${scope} *)` : selector;
  }
  if (/^(html|body|:root)$/i.test(trimmed)) {
    // A mounted/inlined sub-comp's document-level selectors must not style the
    // PARENT (a sub-comp `body { width/height/overflow }` would clobber the host
    // <body> and clip the preview/render). Remap to the comp's own box. A
    // top-level compile (scopeRootSelectors falsy) legitimately owns the document.
    //
    // Coverage is intentionally BARE-only: compound forms (`body.dark`,
    // `body[data-theme]`, `body:hover`, `html body`, `:root .x`) fall through to
    // general scoping below. That is byte-identical to pre-fix behavior — those
    // selectors never matched the parent <body> (it has no data-composition-id),
    // so there was no clobber to fix. The bare forms are the ones that actually
    // caused the parent-body clobber, which is what this remap targets.
    return scopeRootSelectors ? compositionBoxSelector(scope) : selector;
  }
  // Authored-root patterns must follow the renamed instance, not require a nested root.
  const compositionIdPattern = new RegExp(
    `\\[\\s*data-composition-id\\s*[\\^\\*\\$]?=\\s*(["'])${escapeRegExp(compositionId)}\\1\\s*\\]`,
    "g",
  );
  if (compositionIdPattern.test(trimmed)) {
    const isRootBoxSelector = trimmed.replace(compositionIdPattern, "").trim() === "";
    if (isRootBoxSelector) {
      // A bare root selector styles the composition's own box (flex/grid/
      // position/padding). When flattenInnerRoot preserves the authored root
      // as a wrapper below `scope` (see prepareFlattenedInnerRoot), that
      // wrapper is the element real children are laid out in, not `scope`
      // itself, so the box styling must land there instead. It must land on
      // exactly one of the two: applying it to both compounds any additive
      // property (padding, margin, non-zero transform) since the wrapper
      // sits nested inside the host and would inherit the effect twice.
      return compositionBoxSelector(scope);
    }
    return selectorWithoutRootTiming.replace(compositionIdPattern, () => scope);
  }
  const leading = selectorWithoutRootTiming.slice(
    0,
    selectorWithoutRootTiming.length - selectorWithoutRootTiming.trimStart().length,
  );
  const trailing = selectorWithoutRootTiming.slice(selectorWithoutRootTiming.trimEnd().length);
  if (compoundAuthoredRoot) {
    const authoredRootAttr = authoredRootId
      ? `[${AUTHORED_ROOT_ID_ATTR}="${escapeCssAttributeValue(authoredRootId)}"]`
      : null;
    if (authoredRootAttr && trimmed.startsWith(authoredRootAttr)) {
      const rest = trimmed.slice(authoredRootAttr.length);
      return `${leading}${scope}${authoredRootAttr}${rest}${trailing}`;
    }
  }
  return `${leading}${scope} ${trimmed}${trailing}`;
}

function normalizeCompositionRootSelector(
  selector: string,
  scope: string,
  compositionId: string,
): string {
  const quotedCompId = escapeRegExp(compositionId);
  const compAttr = String.raw`\[\s*data-composition-id\s*=\s*(?:"${quotedCompId}"|'${quotedCompId}')\s*\]`;
  const firstTimingAttr = String.raw`\[\s*data-(?:start|duration)\s*=\s*(?:"[^"]*"|'[^']*')\s*\]`;
  const timingAttr = String.raw`\s*${firstTimingAttr}`;
  const rootThenTiming = selector.replace(
    new RegExp(`${compAttr}(?:${timingAttr})+`, "g"),
    () => scope,
  );

  // A pattern that needs the root at the end starts again at every attribute and space of a run with no root.
  const timingRunThenMaybeRoot = new RegExp(
    `${firstTimingAttr}(?:${timingAttr})*(${compAttr})?`,
    "g",
  );
  let scoped = "";
  let kept = 0;
  for (const run of rootThenTiming.matchAll(timingRunThenMaybeRoot)) {
    const rootFollows = run[1] !== undefined;
    if (!rootFollows) continue;
    let replaceFrom = run.index;
    while (replaceFrom > kept && rootThenTiming[replaceFrom - 1]?.trim() === "") {
      replaceFrom -= 1;
    }
    scoped += rootThenTiming.slice(kept, replaceFrom) + scope;
    kept = run.index + run[0].length;
  }
  return kept === 0 ? rootThenTiming : scoped + rootThenTiming.slice(kept);
}

const GLOBAL_AT_RULES = new Set(["keyframes", "-webkit-keyframes", "font-face"]);

function isAtRuleNode(node: Node["parent"]): node is AtRule {
  return node?.type === "atrule";
}

function isInsideGlobalAtRule(rule: Rule): boolean {
  let current: Node["parent"] = rule.parent;
  while (current) {
    if (isAtRuleNode(current) && GLOBAL_AT_RULES.has(current.name.toLowerCase())) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/**
 * A Rule nested inside another Rule (CSS Nesting Module Level 1) already
 * inherits scope from its parent's `&` prefix at match time — re-applying
 * the composition scope to the nested selector produces
 * `<scope> <scope> .child`, which matches nothing when the composition
 * root only appears once in the DOM. Only top-level rules get scoped;
 * their nested descendants inherit the scope naturally via CSS nesting.
 * See #2721 for the reproducer that motivated this.
 */
function isNestedInsideAnotherRule(rule: Rule): boolean {
  let current: Node["parent"] = rule.parent;
  while (current) {
    if (current.type === "rule") return true;
    current = current.parent;
  }
  return false;
}

type ScopeOptions = {
  compoundAuthoredRoot?: boolean;
  scopeRootSelectors?: boolean;
  /** Told the sheet's size, an upper bound for each rule before it is scoped, then the correction. */
  charge?: (bytes: number) => void;
};

export function scopeCssToComposition(
  css: string,
  compositionId: string,
  scopeSelectorOverride?: string,
  authoredRootId?: string | null,
  options?: ScopeOptions,
): string {
  const trimmedCompositionId = compositionId.trim();
  if (!css || !trimmedCompositionId) return css;
  const scope =
    scopeSelectorOverride ||
    `[data-composition-id="${escapeCssAttributeValue(trimmedCompositionId)}"]`;
  const root = parseCss(css);
  return root
    ? scopeParsedCss(root, css.length, scope, trimmedCompositionId, authoredRootId, options)
    : "";
}

/** Up to two forms per selector, each with the scope per id mention plus twice, and an attribute per `#`. */
function scopedSelectorsBound(
  selectors: readonly string[],
  scope: string,
  authoredRootId: string | null | undefined,
): number {
  const authoredAttribute = 26 + 2 * (authoredRootId?.trim().length ?? 0);
  let bound = 0;
  for (const selector of selectors) {
    const mentions = selector.split("data-composition-id").length - 1;
    const hashes = selector.split("#").length - 1;
    const form = selector.length + hashes * authoredAttribute + (mentions + 2) * scope.length + 64;
    bound += 2 * form + 2;
  }
  return bound;
}

function parseCss(css: string): postcss.Root | null {
  try {
    return parseProjectCss(css);
  } catch {
    return null;
  }
}

function forEachScopedRule(root: postcss.Root, visit: (rule: Rule) => void): void {
  root.walkRules((rule) => {
    if (isInsideGlobalAtRule(rule)) return;
    if (isNestedInsideAnotherRule(rule)) return;
    visit(rule);
  });
}

const KEYFRAMES = /^(-webkit-)?keyframes$/i;
const ANIMATION_NAME = /^(-webkit-)?animation(-name)?$/i;
// In `animation`, each of these is read as another part of the shorthand before it is read as a name.
const ANIMATION_KEYWORDS =
  /^(none|auto|ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|infinite|normal|reverse|alternate|alternate-reverse|forwards|backwards|both|running|paused|initial|inherit|unset|revert|revert-layer)$/i;

/**
 * `@keyframes` names belong to the page, so the last scene to use a name would animate every scene that does.
 * A sheet's own rules play a copy named for what it contains; the authored name stays for styles and scripts
 * elsewhere that use it.
 */
function playOwnKeyframes(root: postcss.Root, charge: ScopeOptions["charge"]): void {
  const own = new Map<string, AtRule[]>();
  root.walkAtRules(KEYFRAMES, (rule) => {
    const name = rule.params.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (!/^[\w-]+$/.test(name) || ANIMATION_KEYWORDS.test(name)) return;
    own.set(name, [...(own.get(name) ?? []), rule]);
  });
  if (own.size === 0) return;
  const copies = new Map<string, string>();
  const names = new RegExp(`(?<![\\w-])(?:${[...own.keys()].join("|")})(?![\\w-])`, "g");
  root.walkDecls(ANIMATION_NAME, (decl) => {
    const authored = decl.value.length;
    decl.value = decl.value.replace(names, (name) => {
      const copy =
        copies.get(name) ?? `${name}-${fnv1a32(own.get(name)!.join("")).toString(16)}`;
      copies.set(name, copy);
      return copy;
    });
    charge?.(decl.value.length - authored);
  });
  for (const [name, copy] of copies) {
    for (const rule of own.get(name)!) {
      charge?.(rule.toString().length + copy.length);
      rule.after(rule.clone({ params: copy }));
    }
  }
}

function scopeParsedCss(
  root: postcss.Root,
  cssLength: number,
  scope: string,
  compositionId: string,
  authoredRootId: string | null | undefined,
  options: ScopeOptions | undefined,
): string {
  const charge = options?.charge;
  charge?.(cssLength);
  forEachScopedRule(root, (rule) => {
    const authored = rule.selector.length;
    const selectors = rule.selectors;
    // postcss re-joins the list with the first separator in the authored selector.
    const separator = selectors.length > 1 ? (rule.selector.match(/,\s*/)?.[0].length ?? 1) : 0;
    const reserved = charge
      ? scopedSelectorsBound(selectors, scope, authoredRootId) + (selectors.length - 1) * separator
      : 0;
    charge?.(reserved);
    rule.selectors = selectors.map((selector) =>
      scopeSelector(
        selector,
        scope,
        compositionId,
        authoredRootId,
        options?.compoundAuthoredRoot,
        options?.scopeRootSelectors,
      ),
    );
    charge?.(rule.selector.length - authored - reserved);
  });
  if (options?.scopeRootSelectors) playOwnKeyframes(root, charge);
  return root.toResult({ map: false }).css;
}

// Shaped like every scope it stands in for, so each selector test treats the two alike; its only `[` is
// its first character, so no occurrence of it overlaps another or the text around it.
const PLACEHOLDER_ID = "hf-scope-placeholder";
const PLACEHOLDER_SCOPE = `[data-composition-id="${PLACEHOLDER_ID}"]`;
// No quote, bracket, backslash, space or `$` (a String.replace pattern): such a scope lands verbatim.
const PLAIN_ID = /^[\w.:-]+$/;
const PLAIN_SCOPE = /^\[data-composition-id="([\w.:-]+)"\]$/;

/** `scopeCssToComposition` for sheets mounted many times: each sheet is scoped once around a
 * placeholder scope, which each mount's own scope then replaces. */
export function createCompositionCssScoper(): typeof scopeCssToComposition {
  const templates = new Map<string, string | null>();
  return (css, compositionId, scopeSelectorOverride, authoredRootId, options) => {
    const trimmedId = compositionId.trim();
    const scope = scopeSelectorOverride ?? "";
    const scopeId = PLAIN_SCOPE.exec(scope)?.[1];
    if (
      !scopeId ||
      scopeId === trimmedId ||
      !PLAIN_ID.test(trimmedId) ||
      trimmedId === PLACEHOLDER_ID
    )
      return scopeCssToComposition(
        css,
        compositionId,
        scopeSelectorOverride,
        authoredRootId,
        options,
      );
    const key = JSON.stringify([
      trimmedId,
      authoredRootId ?? null,
      Boolean(options?.compoundAuthoredRoot),
      Boolean(options?.scopeRootSelectors),
      css,
    ]);
    let template = templates.get(key);
    if (template === undefined) {
      template = scopeTemplate(css, trimmedId, authoredRootId, options);
      templates.set(key, template);
    }
    if (template === null) {
      return scopeCssToComposition(
        css,
        compositionId,
        scopeSelectorOverride,
        authoredRootId,
        options,
      );
    }
    const pieces = template.split(PLACEHOLDER_SCOPE);
    options?.charge?.(
      template.length + (pieces.length - 1) * (scope.length - PLACEHOLDER_SCOPE.length),
    );
    return pieces.join(scope);
  };
}

/** Null when the placeholder is already in the sheet, or a selector keeps its raw text (it holds a comment). */
function scopeTemplate(
  css: string,
  compositionId: string,
  authoredRootId: string | null | undefined,
  options: ScopeOptions | undefined,
): string | null {
  if (css.includes(PLACEHOLDER_SCOPE)) return null;
  if (!css) return css;
  const root = parseCss(css);
  if (!root) return "";
  let rawSelector = false;
  forEachScopedRule(root, (rule) => {
    rawSelector ||= Boolean(rule.raws.selector);
  });
  return rawSelector
    ? null
    : // The cached template stays in memory for the render, so it is charged as well as each join.
      scopeParsedCss(root, css.length, PLACEHOLDER_SCOPE, compositionId, authoredRootId, options);
}

function isFontFaceAtRule(node: { type: string; name?: string }): node is AtRule {
  return node.type === "atrule" && (node as AtRule).name.toLowerCase() === "font-face";
}

function fontFaceKey(atRule: AtRule): string {
  const decls: string[] = [];
  atRule.walkDecls((decl) => {
    // Collapse whitespace outside quoted strings only: "A  B" and "A B" name different families.
    const value = decl.value.replace(
      /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\s+/g,
      (_m, str) => str ?? " ",
    );
    decls.push(
      `${decl.prop.trim().toLowerCase()}:${value.trim()}${decl.important ? "!important" : ""}`,
    );
  });
  return decls.join(";");
}

/** Drops repeats of an identical `@font-face` across the given style texts, keeping the last copy:
 * the last matching rule is the one the browser uses, so a rule in between never gains precedence. */
export const dedupeFontFaceRules = (styleTexts: string[]): string[] => dropFontFaces(styleTexts);

export function hoistFontFaceRules(styleTexts: string[]): { styles: string[]; faces: string[] } {
  const faces: string[] = [];
  return { styles: dropFontFaces(styleTexts, faces), faces };
}

function dropFontFaces(styleTexts: string[], hoisted?: string[]): string[] {
  const seen = new Set<string>();
  return [...styleTexts]
    .reverse()
    .map((css) => {
      if (!css || !/@font-face/i.test(css)) return css;
      let root: postcss.Root;
      try {
        root = parseProjectCss(css);
      } catch {
        return css; // unparseable text ships as authored and takes no part
      }
      let changed = false;
      for (const node of [...(root.nodes ?? [])].reverse()) {
        if (!isFontFaceAtRule(node)) continue;
        const key = fontFaceKey(node);
        if (!seen.has(key)) {
          seen.add(key);
          if (!hoisted) continue;
          hoisted.unshift(node.toString());
        }
        node.remove();
        changed = true;
      }
      return changed ? root.toResult({ map: false }).css : css;
    })
    .reverse();
}

/**
 * Serialize a value as a JS literal safe to emit inside a `<script>` element.
 *
 * `<script>` is a RAW TEXT element: HTML serialization does not escape its
 * content, and the tokenizer ends the element at the first `</script` — in any
 * string, comment or regex context. `JSON.stringify` escapes `"` and `\` but
 * neither `<` nor `/`, so any dynamic literal carrying `</script>` would close
 * the element early and have the remainder parsed as markup. Rewriting every
 * `<` to `<` removes the only byte that can start a closing tag, and is
 * transparent to both `JSON.parse` and the JS string grammar, so the value the
 * runtime reads is unchanged.
 *
 * Every dynamic literal in an emitted script body must go through here: a
 * per-value guard on this surface has already been missed once, since the
 * composition id reaches the emitted script through four separate literals.
 */
function jsonScriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

const SCOPED_HYPERFRAMES_EXPRESSION = `!__hfBaseHyperframes
    ? __hfBaseHyperframes
    : Object.assign({}, __hfBaseHyperframes, {
        assetUrl: function(path) {
          var page = window.document.baseURI;
          return new URL(path, __hfCompositionSrc ? new URL(__hfCompositionSrc, page) : page).href;
        },
        getVariables: function() {
          var byComp = window.__hfVariablesByComp;
          var scoped = byComp && __hfTimelineCompId ? byComp[__hfTimelineCompId] : null;
          return scoped ? Object.assign({}, scoped) : {};
        },
      })`;

export const AUTHORED_SOURCE_BEGIN = "/*hf-authored-begin*/";
export const AUTHORED_SOURCE_END = "/*hf-authored-end*/";

const SCOPED_RUNTIME_ATTR = "data-hf-scoped-runtime";

export interface WrapScopedScriptOptions {
  sharedRuntime?: boolean;
}

let cachedScopedRuntimeScript: string | null = null;

function buildScopedRuntimeInstallerExpression(): string {
  const authoredRootAttrLiteral = jsonScriptLiteral(AUTHORED_ROOT_ID_ATTR);
  const scenePartsSelectorLiteral = jsonScriptLiteral(`meta[name="${SCENE_PARTS_META}"]`);
  const timingSelectorPatternLiteral = jsonScriptLiteral(
    String.raw`\s*\[\s*data-(?:start|duration)\s*=\s*(?:"[^"]*"|'[^']*')\s*\]`,
  );
  const aliasScript = getSvgSelectorAliasesScript().replace(/<\/(script)/gi, "<\\/$1");
  return `function(window, __hfBaseGsap, __hfCompId, __hfTimelineCompId, __hfErrorLabel, __hfScopeOverride, __hfAuthoredRootId, __hfCompositionSrc, __hfAuthoredFn) {
  if (!window.__hfSvgSelectorAliases) {
    (function(window){ ${aliasScript} })(window);
  }
  var __hfAuthoredRootAttr = ${authoredRootAttrLiteral};
  var __hfEscapeAttr = function(value) {
    return (value + "").replace(/\\\\/g, "\\\\\\\\").replace(/"/g, "\\\\\\"");
  };
  var __hfEscapeRegExp = function(value) {
    return (value + "").replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
  };
  var __hfRootSelector = __hfScopeOverride || (__hfCompId
    ? '[data-composition-id="' + __hfEscapeAttr(__hfCompId) + '"]'
    : "");
  var __hfRoot = null;
  var __hfEscComp = __hfEscapeRegExp(__hfCompId);
  var __hfRootSelectorPattern = '\\\\[\\\\s*data-composition-id\\\\s*=\\\\s*(?:"' + __hfEscComp + '"|\\'' + __hfEscComp + '\\')\\\\s*\\\\]';
  var __hfEscTlComp = __hfEscapeRegExp(__hfTimelineCompId);
  var __hfTimelineRootSelectorPattern = '\\\\[\\\\s*data-composition-id\\\\s*=\\\\s*(?:"' + __hfEscTlComp + '"|\\'' + __hfEscTlComp + '\\')\\\\s*\\\\]';
  var __hfTimingSelectorPattern = ${timingSelectorPatternLiteral};
  var __hfAuthoredRootSelector = __hfAuthoredRootId
    ? "[" + __hfAuthoredRootAttr + '="' + __hfEscapeAttr(__hfAuthoredRootId) + '"]'
    : "";
  var __hfAuthoredRootEntries = __hfAuthoredRootSelector
    ? [{ id: __hfAuthoredRootId, replacement: __hfAuthoredRootSelector }]
    : [];
  var __hfRootSelectorText = function() { return __hfRootSelector; };
  var __hfNormalizeSelector = function(selector) {
    if (!__hfCompId || typeof selector !== "string") return selector;
    var normalized = selector
      .replace(new RegExp(__hfRootSelectorPattern + '(?:' + __hfTimingSelectorPattern + ')+', 'g'), __hfRootSelectorText)
      .replace(new RegExp('(?:' + __hfTimingSelectorPattern + ')+' + __hfRootSelectorPattern, 'g'), __hfRootSelectorText)
      .replace(new RegExp(__hfRootSelectorPattern, 'g'), __hfRootSelectorText);
    if (__hfTimelineCompId !== __hfCompId) {
      normalized = normalized.replace(new RegExp(__hfTimelineRootSelectorPattern, 'g'), __hfRootSelectorText);
    }
    return window.__hfSvgSelectorAliases.rewrite(normalized, __hfAuthoredRootEntries);
  };
  var __hfFindRoot = function() {
    if (!__hfRoot && __hfRootSelector) {
      __hfRoot = window.document.querySelector(__hfRootSelector);
    }
    return __hfRoot;
  };
  var __hfContains = function(node) {
    var root = __hfFindRoot();
    return !root || node === root || root.contains(node);
  };
  var __hfQueryAll = function(selector) {
    var root = __hfFindRoot();
    if (!root || typeof selector !== "string") {
      return window.document.querySelectorAll(selector);
    }
    return Array.prototype.filter.call(window.document.querySelectorAll(__hfNormalizeSelector(selector)), function(node) {
      return __hfContains(node);
    });
  };
  var __hfQueryOne = function(selector) {
    var matches = __hfQueryAll(selector);
    return matches[0] || null;
  };
  var __hfGetElementById = function(id) {
    var found = window.document.getElementById(id);
    if (found && __hfContains(found)) return found;
    var root = __hfFindRoot();
    if (!root) return found || null;
    var idValue = id + "";
    if (__hfAuthoredRootId && __hfAuthoredRootId === idValue && root.getAttribute && root.getAttribute(__hfAuthoredRootAttr) === idValue) {
      return root;
    }
    if (root.id === idValue) return root;
    if (typeof root.querySelector !== "function") return null;
    try {
      var authoredRootMatch = root.querySelector('[' + __hfAuthoredRootAttr + '="' + __hfEscapeAttr(idValue) + '"]');
      if (authoredRootMatch) return authoredRootMatch;
    } catch {}
    if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") {
      try {
        return root.querySelector("#" + CSS.escape(idValue)) || null;
      } catch {}
    }
    try {
      return root.querySelector('[id="' + __hfEscapeAttr(idValue) + '"]') || null;
    } catch {}
    return null;
  };
  // A scene's scripts run at the end of the page. To the scene they sit last inside it, as written.
  var __hfPlacedScripts = new WeakMap();
  var __hfPlacedScript = function(script) {
    var root = __hfFindRoot();
    if (!script || !root || root.contains(script)) return script;
    if (!__hfPlacedScripts.has(script)) __hfPlacedScripts.set(script, new Proxy(script, {
      get: function(target, prop) {
        if (prop === "parentElement" || prop === "parentNode") return root;
        if (prop === "previousElementSibling") return root.lastElementChild;
        if (prop === "nextElementSibling") return null;
        if (prop === "closest") {
          return function(selector) {
            var normalized = __hfNormalizeSelector(selector);
            return target.matches(normalized) ? target : root.closest(normalized);
          };
        }
        var value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
      set: function(target, prop, value) { return Reflect.set(target, prop, value, target); },
    }));
    return __hfPlacedScripts.get(script);
  };
  var __hfScopedDocument = typeof Proxy === "function"
    ? new Proxy(window.document, {
        get: function(target, prop) {
          if (prop === "currentScript") return __hfPlacedScript(target.currentScript);
          if (prop === "querySelector") return __hfQueryOne;
          if (prop === "querySelectorAll") return __hfQueryAll;
          if (prop === "getElementById") return __hfGetElementById;
          var value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
        set: function(target, prop, value) { return Reflect.set(target, prop, value, target); },
      })
    : window.document;
  var __hfTimelineRegistryProxy = null;
  var __hfNameIsTaken = function() {
    return window.document.querySelector('[data-composition-id="' + __hfEscapeAttr(__hfCompId) + '"]') !== null;
  };
  var __hfGetTimelineRegistry = function() {
    window.__timelines = window.__timelines || {};
    if (!__hfCompId || __hfCompId === __hfTimelineCompId || typeof Proxy !== "function") {
      return window.__timelines;
    }
    if (!__hfTimelineRegistryProxy) {
      __hfTimelineRegistryProxy = new Proxy(window.__timelines, {
        get: function(target, prop) {
          if (prop !== __hfCompId) {
            return Reflect.get(target, prop, target);
          }
          var runtimeValue = Reflect.get(target, __hfTimelineCompId, target);
          if (runtimeValue !== undefined || __hfNameIsTaken()) return runtimeValue;
          var authoredValue = Reflect.get(target, prop, target);
          var isAnotherCopys = Object.keys(target).some(function(id) {
            return id !== prop && target[id] === authoredValue;
          });
          return isAnotherCopys ? undefined : authoredValue;
        },
        set: function(target, prop, value) {
          if (prop !== __hfCompId) {
            return Reflect.set(target, prop, value, target);
          }
          var authoredValue = Reflect.get(target, __hfCompId, target);
          var ownsAuthored =
            authoredValue === undefined ||
            authoredValue === Reflect.get(target, __hfTimelineCompId, target);
          var runtimeSet = Reflect.set(target, __hfTimelineCompId, value, target);
          if (!ownsAuthored || __hfNameIsTaken()) return runtimeSet;
          return Reflect.set(target, __hfCompId, value, target) && runtimeSet;
        },
      });
    }
    return __hfTimelineRegistryProxy;
  };
  var __hfBaseHyperframes = window.__hyperframes;
  var __hfScopedHyperframes = ${SCOPED_HYPERFRAMES_EXPRESSION};
  var __hfSceneTime = function(time) {
    var clock = window.__hfSceneClock && window.__hfSceneClock(__hfTimelineCompId, time);
    return clock || { time: time, showing: true };
  };
  var __hfSceneSeekListeners = new Map();
  var __hfSceneSeekListener = function(listener) {
    if (!listener || __hfSceneSeekListeners.has(listener)) return __hfSceneSeekListeners.get(listener);
    var drawn;
    var own = function(event) {
      var clock = __hfSceneTime(event.detail.time);
      if (!clock.showing && drawn === clock.time) return;
      drawn = clock.time;
      if (window.__hfRandom) window.__hfRandom.seed(Math.round(clock.time * 1000));
      var seek = new CustomEvent("hf-seek", { detail: Object.assign({}, event.detail, { time: clock.time }) });
      if (typeof listener === "function") listener.call(window, seek);
      else listener.handleEvent(seek);
    };
    __hfSceneSeekListeners.set(listener, own);
    return own;
  };
  var __hfListening = function(method) {
    return function(type, listener, options) {
      return window[method](type, type === "hf-seek" ? __hfSceneSeekListener(listener) : listener, options);
    };
  };
  var __hfSceneWindow = {
    addEventListener: __hfListening("addEventListener"),
    removeEventListener: __hfListening("removeEventListener"),
  };
  // Copies of a scene set the same names on the page. Each reads them as if it were the only one.
  var __hfScenes = (window.__hfSceneGlobals = window.__hfSceneGlobals || {});
  var __hfCopies = (__hfScenes[__hfCompId] = __hfScenes[__hfCompId] || { before: {}, set: {}, registries: {} });
  var __hfOwnGlobals = (__hfCopies.set[__hfTimelineCompId] = __hfCopies.set[__hfTimelineCompId] || {});
  var __hfReadGlobal = function(prop) {
    var value = Reflect.get(window, prop, window);
    if (!Object.hasOwn(__hfCopies.before, prop)) return value;
    if (Object.hasOwn(__hfOwnGlobals, prop) && __hfOwnGlobals[prop] === value) return value;
    var isAnotherCopys = Object.values(__hfCopies.set).some(function(globals) {
      return Object.hasOwn(globals, prop) && globals[prop] === value;
    });
    if (!isAnotherCopys) return value;
    return (Object.hasOwn(__hfOwnGlobals, prop) ? __hfOwnGlobals : __hfCopies.before)[prop];
  };
  var __hfScopedWindow = typeof Proxy === "function"
    ? new Proxy(window, {
        get: function(target, prop) {
          if (prop === "__timelines") {
            var registry = __hfCopies.registries[__hfTimelineCompId];
            return registry ? registry.get.call(window) : __hfGetTimelineRegistry();
          }
          if (prop === "__hyperframes") return __hfScopedHyperframes;
          if (Object.hasOwn(__hfSceneWindow, prop)) return __hfSceneWindow[prop];
          if (prop === "__hfThreeTime" || prop === "__hfTypegpuTime") {
            return target[prop] === undefined ? undefined : __hfSceneTime(target[prop]).time;
          }
          var value = __hfReadGlobal(prop);
          if (prop === "gsap" && value === __hfBaseGsap) return __hfScopedGsap;
          return typeof value === "function" && value.prototype === undefined
            ? value.bind(target)
            : value;
        },
        set: function(target, prop, value) {
          if (prop === "__timelines") {
            var registry = __hfCopies.registries[__hfTimelineCompId];
            if (registry) {
              if (registry.set) registry.set.call(window, value);
              return true;
            }
            if (value === __hfTimelineRegistryProxy) return true;
            target.__timelines = value || {};
            __hfTimelineRegistryProxy = null;
            return true;
          }
          // The runtime's own lists, such as __hfLottie, which every scene adds to.
          if (/^__hf[A-Za-z0-9]*$/.test(String(prop))) return Reflect.set(target, prop, value, target);
          if (!Object.hasOwn(__hfCopies.before, prop)) __hfCopies.before[prop] = target[prop];
          __hfOwnGlobals[prop] = value;
          return Reflect.set(target, prop, value, target);
        },
        // A scene that watches the registry watches what it registers itself.
        defineProperty: function(target, prop, descriptor) {
          if (prop !== "__timelines" || !descriptor.get || !descriptor.configurable) {
            return Reflect.defineProperty(target, prop, descriptor);
          }
          __hfCopies.registries[__hfTimelineCompId] = descriptor;
          return true;
        },
      })
    : window;
  var __hfResolveGsapTarget = function(target) {
    if (typeof target !== "string" && !Array.isArray(target)) return target;
    var resolved = typeof target === "string" ? __hfQueryAll(target) : target.reduce(function(acc, item) {
      if (typeof item === "string") {
        return acc.concat(Array.prototype.slice.call(__hfQueryAll(item)));
      }
      acc.push(item);
      return acc;
    }, []);
    if (!resolved.length) {
      var originalTarget = String(target);
      resolved = [];
      resolved.toString = function() { return originalTarget; };
    }
    return resolved;
  };
  var __hfScopeTimeline = function(timeline) {
    if (!timeline || timeline.__hfScopedCompositionRoot === __hfFindRoot()) return timeline;
    ["to", "from", "fromTo", "set"].forEach(function(method) {
      var original = timeline[method];
      if (typeof original !== "function") return;
      timeline[method] = function(target) {
        var args = Array.prototype.slice.call(arguments);
        args[0] = __hfResolveGsapTarget(target);
        return original.apply(timeline, args);
      };
    });
    try {
      Object.defineProperty(timeline, "__hfScopedCompositionRoot", {
        value: __hfFindRoot(),
        configurable: true,
      });
    } catch {}
    return timeline;
  };
  // GSAP keeps one set of defaults for the page. Those a scene sets apply only to what it creates.
  var __hfOwnDefaults = {};
  var __hfWithOwnDefaults = function(run) {
    var names = Object.keys(__hfOwnDefaults);
    if (!names.length) return run();
    var shared = __hfBaseGsap.defaults();
    var before = Object.assign({}, shared);
    __hfBaseGsap.defaults(__hfOwnDefaults);
    try {
      return run();
    } finally {
      names.forEach(function(name) {
        if (name in before) shared[name] = before[name];
        else delete shared[name];
      });
    }
  };
  var __hfGsapTargetMethods = ["to", "from", "fromTo", "set", "quickTo", "quickSetter", "getTweensOf", "killTweensOf"];
  var __hfScopedGsap = !__hfBaseGsap || typeof Proxy !== "function"
    ? __hfBaseGsap
    : new Proxy(__hfBaseGsap, {
        get: function(target, prop) {
          if (prop === "timeline") {
            return function(vars) {
              var defaults = Object.assign({}, __hfOwnDefaults, vars && vars.defaults);
              return __hfScopeTimeline(target.timeline(Object.assign({}, vars, { defaults: defaults })));
            };
          }
          if (prop === "defaults") {
            return function(value) {
              Object.assign(__hfOwnDefaults, value);
              return __hfWithOwnDefaults(function() { return Object.assign({}, target.defaults()); });
            };
          }
          if (__hfGsapTargetMethods.includes(prop)) {
            return function(firstArg) {
              var args = Array.prototype.slice.call(arguments);
              args[0] = __hfResolveGsapTarget(firstArg);
              return __hfWithOwnDefaults(function() { return target[prop].apply(target, args); });
            };
          }
          if (prop === "getProperty") {
            return function(element, property, unit, uncache) {
              return target.getProperty(typeof element === "string" ? __hfQueryOne(element) : element, property, unit, uncache);
            };
          }
          if (prop === "utils" && target.utils && typeof Proxy === "function") {
            return new Proxy(target.utils, {
              get: function(utilsTarget, utilsProp) {
                if (utilsProp === "toArray") {
                  return function(firstArg) {
                    var args = Array.prototype.slice.call(arguments);
                    args[0] = __hfResolveGsapTarget(firstArg);
                    return utilsTarget.toArray.apply(utilsTarget, args);
                  };
                }
                if (utilsProp === "selector") {
                  return function(base) {
                    var baseEl = typeof base === "string" ? __hfQueryOne(base) : base;
                    var root = baseEl || __hfFindRoot();
                    return function(selector) {
                      if (!root || typeof selector !== "string") return [];
                      return Array.prototype.filter.call(
                        window.document.querySelectorAll(__hfNormalizeSelector(selector)),
                        function(node) {
                          return node === root || (typeof root.contains === "function" && root.contains(node));
                        },
                      );
                    };
                  };
                }
                var value = Reflect.get(utilsTarget, utilsProp, utilsTarget);
                return typeof value === "function" ? value.bind(utilsTarget) : value;
              },
            });
          }
          var value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
  // How far into its own time a mounted scene plays. Pieces of a cut scene that still meet play as one.
  var __hfOwnLength = function(host) {
    var read = function(el, name, otherwise) {
      var value = parseFloat(el.getAttribute(name));
      return Number.isFinite(value) ? value : otherwise;
    };
    var pieceOf = function(el) {
      var start = read(el, "data-start", NaN);
      var length = read(el, "data-duration", NaN);
      var from = read(el, "data-playback-start", read(el, "data-media-start", 0));
      return {
        file: el.getAttribute("data-composition-file"),
        start: start,
        end: start + length,
        from: from,
        to: from + length * read(el, "data-playback-rate", 1),
      };
    };
    var last = pieceOf(host);
    if (!last.file) return last.to;
    var pieces = Array.from(window.document.querySelectorAll("[data-composition-file]"), pieceOf);
    for (var next = last; next; ) {
      last = next;
      next = pieces.find(function(piece) {
        return piece.file === last.file && piece.to > last.to &&
          Math.abs(piece.start - last.end) < 0.001 && Math.abs(piece.from - last.to) < 0.001;
      });
    }
    return last.to;
  };
  var __hfRun = function() {
    var report = window.__hfScriptState;
    if (typeof report === "function") report("start", __hfCompositionSrc || "index.html");
    var host = __hfFindRoot();
    var ownLength = host && host.hasAttribute("data-duration") ? __hfOwnLength(host) : NaN;
    if (Number.isFinite(ownLength)) {
      var dataset = host.dataset;
      host.getAttribute = function(name) {
        return name === "data-duration" ? String(ownLength) : Element.prototype.getAttribute.call(host, name);
      };
      Object.defineProperty(host, "dataset", {
        configurable: true,
        value: new Proxy(dataset, {
          get: function(_, name) { return name === "duration" ? String(ownLength) : dataset[name]; },
        }),
      });
    }
    // By file, so both halves of a cut scene place the same things in the same spots.
    if (window.__hfRandom) window.__hfRandom.seed(__hfCompositionSrc || __hfCompId);
    try {
      __hfAuthoredFn.call(window, __hfScopedDocument, __hfScopedGsap, __hfScopedWindow, __hfScopedHyperframes);
    } catch (_err) {
      console.error(__hfErrorLabel, __hfCompId, _err);
    } finally {
      if (host) {
        delete host.getAttribute;
        delete host.dataset;
      }
      if (typeof report === "function") report("finish", __hfCompositionSrc || "index.html");
    }
  };
  var __hfRecordAnimations = function(run) {
    if (window.__hfSceneAnimations === undefined) {
      window.__hfSceneAnimations = window.document.querySelector(${scenePartsSelectorLiteral})
        ? {}
        : null;
    }
    var byComp = window.__hfSceneAnimations;
    var globalTimeline = __hfBaseGsap && __hfBaseGsap.globalTimeline;
    if (!byComp || !globalTimeline || !__hfTimelineCompId) return run();
    var before = new Set(globalTimeline.getChildren(false));
    var autoRemove = globalTimeline.autoRemoveChildren;
    globalTimeline.autoRemoveChildren = false;
    run();
    globalTimeline.autoRemoveChildren = autoRemove;
    var recorded = (byComp[__hfTimelineCompId] = byComp[__hfTimelineCompId] || []);
    globalTimeline.getChildren(false).forEach(function(animation) {
      if (before.has(animation)) return;
      recorded.push(animation);
      if (autoRemove && !animation.getChildren && animation.totalProgress() === 1) globalTimeline.remove(animation);
    });
  };
  // A tween looks its ease up by name when it first plays; by then another scene may have taken the name.
  var __hfKeepOwnEases = function(run) {
    var globalTimeline = __hfBaseGsap && __hfBaseGsap.globalTimeline;
    if (!globalTimeline) return run();
    var before = new Set(globalTimeline.getChildren());
    var names = new Set();
    var registerEase = __hfBaseGsap.registerEase;
    __hfBaseGsap.registerEase = function(name, ease) {
      names.add(name);
      return registerEase(name, ease);
    };
    run();
    __hfBaseGsap.registerEase = registerEase;
    if (!names.size) return;
    globalTimeline.getChildren().forEach(function(animation) {
      var ease = animation.vars.ease;
      if (before.has(animation) || typeof ease !== "string" || !names.has(ease.split("(")[0])) return;
      animation.vars.ease = __hfBaseGsap.parseEase(ease);
    });
  };
  __hfFindRoot();
  __hfRecordAnimations(function() { __hfKeepOwnEases(__hfRun); });
}`;
}

export function buildScopedCompositionRuntimeScript(): string {
  if (cachedScopedRuntimeScript === null) {
    cachedScopedRuntimeScript = `(function(){if(!window.__hfRunScopedComposition){window.__hfRunScopedComposition=${buildScopedRuntimeInstallerExpression()};}})();\n${AUTHORED_SOURCE_BEGIN}${AUTHORED_SOURCE_END}`;
  }
  return cachedScopedRuntimeScript;
}

export function emitScopedCompositionRuntimeScript(document: Document): void {
  if (!document.head) return;
  if (document.head.querySelector(`script[${SCOPED_RUNTIME_ATTR}]`)) return;
  const script = document.createElement("script");
  script.setAttribute(SCOPED_RUNTIME_ATTR, "1");
  script.textContent = buildScopedCompositionRuntimeScript();
  document.head.appendChild(script);
}

/** Also true for a name declared in a smaller scope: declaring one twice stops the whole script. */
function mayDeclare(source: string, name: string): boolean {
  return [
    String.raw`\bimport\b(?!\s*\.)[^;"'(]*\b${name}\b`,
    String.raw`\b(?:function\s*\*?|class)\s*${name}\b`,
    String.raw`\b(?:const|let|var)\s+(?:[\w$\s,]*,\s*)?${name}\b`,
    String.raw`\b(?:const|let|var)\s*[{[](?:(?![}\]]\s*=)[^;])*?\b${name}\b`,
    String.raw`,\s*${name}\s*=(?![=>])`,
  ].some((pattern) => new RegExp(pattern).test(source));
}

type SceneOfScript =
  Parameters<typeof wrapScopedCompositionScript> extends [string, ...infer Scene] ? Scene : never;

/** A module's imports keep it from being wrapped in a function, so its scene's names are declared ahead of it. */
export function scopedModulePrelude(source: string, ...scene: SceneOfScript): string {
  const names = ["document", "gsap", "window", "__hyperframes"].filter(
    (name) => !mayDeclare(source, name),
  );
  return `const { ${names.join(", ")} } = (function(window, gsap) {
  var __hfScene;
${wrapScopedCompositionScript("__hfScene = { document, gsap, window, __hyperframes };", ...scene)}
  return __hfScene;
})(globalThis, globalThis.gsap);
`;
}

export function wrapScopedCompositionScript(
  source: string,
  compositionId: string,
  errorLabel = "[HyperFrames] composition script error:",
  scopeSelectorOverride?: string,
  timelineCompositionId = compositionId,
  authoredRootId?: string | null,
  compositionSrc?: string | null,
  options?: WrapScopedScriptOptions,
): string {
  const compositionIdLiteral = jsonScriptLiteral(compositionId);
  const timelineCompositionIdLiteral = jsonScriptLiteral(timelineCompositionId);
  const errorLabelLiteral = jsonScriptLiteral(errorLabel);
  const authoredRootIdLiteral = jsonScriptLiteral(authoredRootId?.trim() || null);
  const scopeSelectorLiteral = jsonScriptLiteral(scopeSelectorOverride ?? null);
  const compositionSrcLiteral = jsonScriptLiteral(compositionSrc?.trim() || null);
  const escapedSource = source.replace(/<\/(script)/gi, "<\\/$1");
  const ensureRunner = options?.sharedRuntime
    ? ""
    : `  if (!window.__hfRunScopedComposition) { window.__hfRunScopedComposition = ${buildScopedRuntimeInstallerExpression()}; }\n`;
  return `(function(){
${ensureRunner}  var __hfCompId = ${compositionIdLiteral};
  var __hfTimelineCompId = ${timelineCompositionIdLiteral};
  var __hfCompositionSrc = ${compositionSrcLiteral};
  window.__hfRunScopedComposition(window, typeof gsap === "undefined" ? window.gsap : gsap, __hfCompId, __hfTimelineCompId, ${errorLabelLiteral}, ${scopeSelectorLiteral}, ${authoredRootIdLiteral}, __hfCompositionSrc, (function(document, gsap, window, __hyperframes) {
${AUTHORED_SOURCE_BEGIN}
${escapedSource}
${AUTHORED_SOURCE_END}
  }));
})();`;
}

export function wrapInlineScriptWithErrorBoundary(source: string, errorLabel: string): string {
  return `(function(){ try { Function(${jsonScriptLiteral(source)}).call(window); } catch (_err) { console.error(${jsonScriptLiteral(errorLabel)}, _err); } })();`;
}

/**
 * Build the statement that populates `window.__hfVariablesByComp` — the table
 * the scoped `getVariables` above reads. Returns `null` when there are no
 * per-instance values.
 *
 * The WRITER lives next to the READER (the scoped `getVariables` in
 * `wrapScopedCompositionScript`) on purpose: every compile path that wraps the
 * reader MUST also emit this writer before the sub-comp scripts run. The
 * render compiler (`htmlCompiler`) inlined the reader scripts but never emitted
 * the writer while the preview bundler (`htmlBundler`) did, so
 * `getVariables()` returned `{}` only during render — parametrized sub-comps
 * silently shipped blank/default text in the final MP4 while snapshot QA passed
 * (issue #2064). Both callers now share this one builder so they can't drift.
 *
 * Values, keys and composition ids are all attacker-reachable, so the whole
 * table goes through `jsonScriptLiteral` — see there for why.
 */
export function buildVariablesByCompScript(
  variablesByComp: Record<string, Record<string, unknown>>,
): string | null {
  if (!variablesByComp || Object.keys(variablesByComp).length === 0) return null;
  const json = jsonScriptLiteral(variablesByComp);
  return `window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ${json});`;
}

/** Writes the table in <head>, so it exists before the composition scripts, which wait for web fonts. */
export function emitVariablesByCompScript(
  document: Document,
  variablesByComp: Record<string, Record<string, unknown>>,
): void {
  const text = buildVariablesByCompScript(variablesByComp);
  if (!text || !document.head) return;
  const script = document.createElement("script");
  script.textContent = text;
  document.head.appendChild(script);
}
