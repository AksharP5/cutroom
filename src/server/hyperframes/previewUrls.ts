import { buildVariablesByCompScript } from "@hyperframes/core/compiler";
import {
  decodeAuthoredAttribute,
  scanHtmlOpeningTags,
} from "@hyperframes/parsers";
import { rewriteSrcsetUrls } from "@hyperframes/parsers/asset-paths";
import {
  parseDeclarations,
  rewriteImageDeclarationUrls,
} from "../../shared/variables";

const URL_ATTRS = new Set([
  "src",
  "href",
  "xlink:href",
  "poster",
  "data",
  "action",
  "formaction",
  "cite",
  "background",
  "data-src",
  "data-composition-src",
  "data-thumbnail-url",
]);

const SRCSET_ATTRS = new Set(["srcset", "imagesrcset"]);

const VARIABLES_DECLARATION_ATTR = "data-composition-variables";
const VARIABLE_VALUES_ATTR = "data-variable-values";
const PREVIEW_VARIABLES_ATTR = "data-hf-preview-variables";
const PREVIEW_VARIABLES_PREFIX = "window.__hfVariables=";
const SCOPED_VARIABLES_PREFIX =
  "window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ";

const RUNTIME_URL = "/api/runtime.js";
const VENDOR_ROOT = "/api/vendor/npm";
const VENDOR_BASE = `${VENDOR_ROOT}/`;
const GSAP_BASE_URL_META = "hyperframes-gsap-base-url";
const GSAP_FALLBACK_ATTR = "data-hf-gsap-fallback";
const EARLY_ERRORS_PREFIX = "(function(){var seen=window.__hfPreviewErrors=";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCssIdentChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 45 ||
    code >= 128
  );
}

function isCssWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function skipCssSpaceAndComments(css: string, position: number): number {
  let i = position;
  while (i < css.length) {
    if (isCssWhitespace(css.charCodeAt(i))) {
      i++;
      continue;
    }
    if (css.charCodeAt(i) === 47 && css.charCodeAt(i + 1) === 42) {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function readCssString(
  css: string,
  quoteIndex: number,
): { end: number; closed: boolean } {
  const quote = css.charCodeAt(quoteIndex);
  let i = quoteIndex + 1;
  while (i < css.length) {
    const code = css.charCodeAt(i);
    if (code === 92) {
      i += css.charCodeAt(i + 1) === 13 && css.charCodeAt(i + 2) === 10 ? 3 : 2;
      continue;
    }
    if (code === quote) return { end: i, closed: true };
    if (code === 10 || code === 13 || code === 12) {
      return { end: i, closed: false };
    }
    i++;
  }
  return { end: css.length, closed: false };
}

function rewriteCssUrls(
  css: string,
  rewriteUrl: (value: string) => string,
): string {
  const parts: string[] = [];
  let written = 0;
  let i = 0;

  while (i < css.length) {
    const code = css.charCodeAt(i);

    if (code === 47 && css.charCodeAt(i + 1) === 42) {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }

    if (code === 34 || code === 39) {
      const { end, closed } = readCssString(css, i);
      i = closed ? end + 1 : end;
      continue;
    }

    if (
      code === 64 &&
      css.slice(i, i + 7).toLowerCase() === "@import" &&
      (i + 7 >= css.length || !isCssIdentChar(css.charCodeAt(i + 7)))
    ) {
      const next = skipCssSpaceAndComments(css, i + 7);
      const nextCode = css.charCodeAt(next);
      if (nextCode === 34 || nextCode === 39) {
        const { end, closed } = readCssString(css, next);
        if (closed) {
          const url = css.slice(next + 1, end);
          const rewritten = rewriteUrl(url);
          if (rewritten !== url) {
            parts.push(css.slice(written, next + 1), rewritten);
            written = end;
          }
          i = end + 1;
          continue;
        }
        i = end;
        continue;
      }
      i = next;
      continue;
    }

    if (
      (code === 117 || code === 85) &&
      (i === 0 || !isCssIdentChar(css.charCodeAt(i - 1))) &&
      css.slice(i, i + 4).toLowerCase() === "url("
    ) {
      let j = i + 4;
      while (j < css.length && isCssWhitespace(css.charCodeAt(j))) j++;
      const argCode = css.charCodeAt(j);
      if (argCode === 34 || argCode === 39) {
        const { end, closed } = readCssString(css, j);
        if (closed) {
          const url = css.slice(j + 1, end);
          const rewritten = rewriteUrl(url);
          if (rewritten !== url) {
            parts.push(css.slice(written, j + 1), rewritten);
            written = end;
          }
          i = end + 1;
          continue;
        }
        i = end;
        continue;
      }
      let end = j;
      while (end < css.length) {
        const c = css.charCodeAt(end);
        if (c === 92 && end + 1 < css.length) {
          end += 2;
          continue;
        }
        if (isCssWhitespace(c) || c === 41 || c === 34 || c === 39) break;
        end++;
      }
      if (end > j) {
        const url = css.slice(j, end);
        const rewritten = rewriteUrl(url);
        if (rewritten !== url) {
          parts.push(css.slice(written, j), rewritten);
          written = end;
        }
      }
      i = end;
      continue;
    }

    i++;
  }

  return parts.length > 0 ? parts.join("") + css.slice(written) : css;
}

interface DeclaredVariableTypes {
  imageIds: Set<string>;
  nonImageIds: Set<string>;
  byComp: Map<string, Map<string, "image" | "other">>;
}

function collectDeclaredVariableTypes(html: string): DeclaredVariableTypes {
  const imageIds = new Set<string>();
  const nonImageIds = new Set<string>();
  const byComp = new Map<string, Map<string, "image" | "other">>();
  for (const { attributes } of scanHtmlOpeningTags(html)) {
    const declAttr = attributes.find(
      (attr) =>
        attr.kind === "value" && attr.name === VARIABLES_DECLARATION_ATTR,
    );
    if (!declAttr || declAttr.kind !== "value") continue;
    const compAttr = attributes.find(
      (attr) => attr.kind === "value" && attr.name === "data-composition-id",
    );
    const compId =
      compAttr && compAttr.kind === "value"
        ? decodeAuthoredAttribute(compAttr.value)
        : undefined;
    const compMap = compId
      ? (byComp.get(compId) ?? new Map<string, "image" | "other">())
      : undefined;
    if (compId && compMap && !byComp.has(compId)) byComp.set(compId, compMap);
    for (const variable of parseDeclarations(
      decodeAuthoredAttribute(declAttr.value),
    )) {
      const kind = variable.type === "image" ? "image" : "other";
      if (kind === "image") imageIds.add(variable.id);
      else nonImageIds.add(variable.id);
      compMap?.set(variable.id, kind);
    }
  }
  return { imageIds, nonImageIds, byComp };
}

function rewriteImportMap(
  raw: string,
  rewriteUrl: (value: string) => string,
  aliases: ReadonlyArray<readonly [string, string]>,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!isRecord(parsed)) return raw;
  let changed = false;
  const rewriteEntries = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    const next: Record<string, unknown> = {};
    for (const [key, target] of Object.entries(value)) {
      const nextKey = rewriteUrl(key);
      const nextTarget =
        typeof target === "string" ? rewriteUrl(target) : target;
      if (nextKey !== key || nextTarget !== target) changed = true;
      next[nextKey] = nextTarget;
    }
    return next;
  };
  const nextMap: Record<string, unknown> = { ...parsed };
  if ("imports" in parsed) {
    const nextImports = rewriteEntries(parsed.imports);
    if (isRecord(nextImports)) {
      for (const [alias, target] of aliases) {
        if (!(alias in nextImports)) {
          nextImports[alias] = target;
          changed = true;
        }
      }
    }
    nextMap.imports = nextImports;
  }
  if ("scopes" in parsed && isRecord(parsed.scopes)) {
    const nextScopes: Record<string, unknown> = {};
    for (const [scope, entries] of Object.entries(parsed.scopes)) {
      const nextScope = rewriteUrl(scope);
      if (nextScope !== scope) changed = true;
      nextScopes[nextScope] = rewriteEntries(entries);
    }
    nextMap.scopes = nextScopes;
  }
  if (!changed) return raw;
  return JSON.stringify(nextMap).replace(/</g, "\\u003c");
}

function rewritePreviewVariablesScript(
  raw: string,
  rewriteMap: (
    values: Record<string, unknown>,
  ) => Record<string, unknown> | null,
): string {
  if (!raw.startsWith(PREVIEW_VARIABLES_PREFIX) || !raw.endsWith(";")) {
    return raw;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(PREVIEW_VARIABLES_PREFIX.length, -1));
  } catch {
    return raw;
  }
  if (!isRecord(parsed)) return raw;
  const next = rewriteMap(parsed);
  if (!next) return raw;
  return `${PREVIEW_VARIABLES_PREFIX}${JSON.stringify(next).replace(/</g, "\\u003c")};`;
}

function rewriteScopedVariablesScript(
  raw: string,
  rewriteMap: (
    values: Record<string, unknown>,
    compId: string,
  ) => Record<string, unknown> | null,
): string {
  if (!raw.startsWith(SCOPED_VARIABLES_PREFIX) || !raw.endsWith(");")) {
    return raw;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(SCOPED_VARIABLES_PREFIX.length, -2));
  } catch {
    return raw;
  }
  if (!isRecord(parsed)) return raw;
  let changed = false;
  const nextByComp: Record<string, Record<string, unknown>> = {};
  for (const [compId, values] of Object.entries(parsed)) {
    if (!isRecord(values)) return raw;
    const next = rewriteMap(values, compId);
    if (next) {
      changed = true;
      nextByComp[compId] = next;
    } else {
      nextByComp[compId] = values;
    }
  }
  if (!changed) return raw;
  return buildVariablesByCompScript(nextByComp) ?? raw;
}

/**
 * Scope preview runtime, vendor, and project asset URLs to an isolated preview
 * prefix without altering visible text content.
 */
export function rewriteIsolatedPreviewUrls(
  html: string,
  projectId: string,
  prefix: string,
): string {
  const previewBase = `/api/projects/${encodeURIComponent(projectId)}/preview/`;
  const hasTargetPrefix = (value: string): boolean =>
    value.includes(previewBase) ||
    value.includes(RUNTIME_URL) ||
    value.includes(VENDOR_ROOT);

  if (!hasTargetPrefix(html)) {
    return html;
  }

  const isolatedPreviewBase = `${prefix}preview/`;
  const isolatedRuntimeUrl = `${prefix}runtime.js`;
  const isolatedVendorRoot = `${prefix}vendor/npm`;
  const isolatedVendorBase = `${isolatedVendorRoot}/`;

  const rewritePreviewUrl = (raw: string): string => {
    const leading = raw.length - raw.trimStart().length;
    const trimmed = raw.slice(leading);
    if (trimmed.startsWith(previewBase)) {
      return `${raw.slice(0, leading)}${isolatedPreviewBase}${trimmed.slice(previewBase.length)}`;
    }
    return raw;
  };

  const rewriteUrl = (raw: string): string => {
    const leading = raw.length - raw.trimStart().length;
    const trimmed = raw.slice(leading);
    if (trimmed.startsWith(previewBase)) {
      return `${raw.slice(0, leading)}${isolatedPreviewBase}${trimmed.slice(previewBase.length)}`;
    }
    if (trimmed.startsWith(VENDOR_BASE)) {
      return `${raw.slice(0, leading)}${isolatedVendorBase}${trimmed.slice(VENDOR_BASE.length)}`;
    }
    if (trimmed.startsWith(RUNTIME_URL)) {
      const rest = trimmed.slice(RUNTIME_URL.length);
      if (rest === "" || /^[?#\s]/.test(rest)) {
        return `${raw.slice(0, leading)}${isolatedRuntimeUrl}${rest}`;
      }
    }
    return raw;
  };

  const rewriteSrcset = (value: string): string =>
    hasTargetPrefix(value) ? rewriteSrcsetUrls(value, rewriteUrl) : value;

  const rewriteCss = (css: string): string =>
    hasTargetPrefix(css) ? rewriteCssUrls(css, rewriteUrl) : css;

  const declaredTypes =
    html.includes(VARIABLES_DECLARATION_ATTR) &&
    (html.includes(PREVIEW_VARIABLES_ATTR) ||
      html.includes(SCOPED_VARIABLES_PREFIX) ||
      html.includes(VARIABLE_VALUES_ATTR))
      ? collectDeclaredVariableTypes(html)
      : null;

  const isKnownNonImageVariable = (key: string, compId?: string): boolean => {
    if (!declaredTypes) return false;
    const scoped = compId
      ? declaredTypes.byComp.get(compId)?.get(key)
      : undefined;
    if (scoped !== undefined) return scoped !== "image";
    if (declaredTypes.imageIds.has(key)) return false;
    return declaredTypes.nonImageIds.has(key);
  };

  const rewriteVariableValues = (
    values: Record<string, unknown>,
    compId?: string,
  ): Record<string, unknown> | null => {
    let changed = false;
    const next: Record<string, unknown> = { ...values };
    for (const [key, value] of Object.entries(values)) {
      if (isKnownNonImageVariable(key, compId)) continue;
      if (typeof value === "string") {
        const rewritten = rewritePreviewUrl(value);
        if (rewritten !== value) {
          next[key] = rewritten;
          changed = true;
        }
      } else if (isRecord(value) && typeof value.url === "string") {
        const rewritten = rewritePreviewUrl(value.url);
        if (rewritten !== value.url) {
          next[key] = { ...value, url: rewritten };
          changed = true;
        }
      }
    }
    return changed ? next : null;
  };

  const importMapAliases: ReadonlyArray<readonly [string, string]> = [
    [previewBase, isolatedPreviewBase],
    [VENDOR_BASE, isolatedVendorBase],
  ];

  const earlyRuntimeToken = `runtime=${JSON.stringify(RUNTIME_URL)}`;
  const earlyRuntimeReplacement = `runtime=${JSON.stringify(isolatedRuntimeUrl)}`;

  let styleBuffer = "";
  let styleChunked = false;
  let scriptKind:
    "none" | "importmap" | "gsap-fallback" | "preview-variables" | "inline" =
    "none";
  let scriptBuffer = "";
  let scriptChunked = false;

  return new HTMLRewriter()
    .on("*", {
      element(el) {
        if (
          el.tagName === "meta" &&
          el.getAttribute("name")?.toLowerCase() === GSAP_BASE_URL_META
        ) {
          const content = el.getAttribute("content");
          if (content !== null) {
            const next =
              content.trim() === VENDOR_ROOT
                ? isolatedVendorRoot
                : rewriteUrl(content);
            if (next !== content) el.setAttribute("content", next);
          }
        }
        for (const [name, value] of [...el.attributes]) {
          if (URL_ATTRS.has(name)) {
            const next = rewriteUrl(value);
            if (next !== value) el.setAttribute(name, next);
          } else if (SRCSET_ATTRS.has(name)) {
            const next = rewriteSrcset(value);
            if (next !== value) el.setAttribute(name, next);
          } else if (name === "style") {
            if (!hasTargetPrefix(value)) continue;
            const decoded = value.includes("&")
              ? decodeAuthoredAttribute(value)
              : value;
            const next = rewriteCss(decoded);
            if (next !== decoded) {
              el.setAttribute("style", next.replaceAll("&", "&amp;"));
            }
          } else if (name === VARIABLES_DECLARATION_ATTR) {
            if (!value.includes(previewBase)) continue;
            const decoded = decodeAuthoredAttribute(value);
            const next = rewriteImageDeclarationUrls(
              decoded,
              rewritePreviewUrl,
            );
            if (next !== decoded) {
              el.setAttribute(name, next.replaceAll("&", "&amp;"));
            }
          } else if (name === VARIABLE_VALUES_ATTR) {
            if (!value.includes(previewBase)) continue;
            const decoded = decodeAuthoredAttribute(value);
            let parsed: unknown;
            try {
              parsed = JSON.parse(decoded);
            } catch {
              continue;
            }
            if (!isRecord(parsed)) continue;
            const compId = el.getAttribute("data-composition-id") ?? undefined;
            const next = rewriteVariableValues(parsed, compId);
            if (next) {
              el.setAttribute(
                name,
                JSON.stringify(next).replaceAll("&", "&amp;"),
              );
            }
          }
        }
      },
    })
    .on("style", {
      element() {
        styleBuffer = "";
        styleChunked = false;
      },
      text(chunk) {
        styleBuffer += chunk.text;
        if (!chunk.lastInTextNode) {
          styleChunked = true;
          chunk.remove();
          return;
        }
        const next = rewriteCss(styleBuffer);
        if (styleChunked || next !== styleBuffer) {
          chunk.replace(next, { html: true });
        }
        styleBuffer = "";
        styleChunked = false;
      },
    })
    .on("script", {
      element(el) {
        scriptBuffer = "";
        scriptChunked = false;
        const type = el.getAttribute("type")?.trim().toLowerCase();
        if (type === "importmap") {
          scriptKind = "importmap";
        } else if (el.hasAttribute(GSAP_FALLBACK_ATTR)) {
          scriptKind = "gsap-fallback";
        } else if (el.hasAttribute(PREVIEW_VARIABLES_ATTR)) {
          scriptKind = "preview-variables";
        } else if (!el.hasAttribute("src")) {
          scriptKind = "inline";
        } else {
          scriptKind = "none";
        }
      },
      text(chunk) {
        if (scriptKind === "none") return;
        scriptBuffer += chunk.text;
        if (!chunk.lastInTextNode) {
          scriptChunked = true;
          chunk.remove();
          return;
        }
        let next = scriptBuffer;
        if (scriptKind === "importmap") {
          next = rewriteImportMap(scriptBuffer, rewriteUrl, importMapAliases);
        } else if (scriptKind === "gsap-fallback") {
          next = scriptBuffer.replaceAll(VENDOR_BASE, isolatedVendorBase);
        } else if (scriptKind === "preview-variables") {
          if (scriptBuffer.includes(previewBase)) {
            next = rewritePreviewVariablesScript(
              scriptBuffer,
              rewriteVariableValues,
            );
          }
        } else if (scriptBuffer.startsWith(EARLY_ERRORS_PREFIX)) {
          next = scriptBuffer.replace(
            earlyRuntimeToken,
            earlyRuntimeReplacement,
          );
        } else if (
          scriptBuffer.startsWith(SCOPED_VARIABLES_PREFIX) &&
          scriptBuffer.includes(previewBase)
        ) {
          next = rewriteScopedVariablesScript(
            scriptBuffer,
            rewriteVariableValues,
          );
        }
        if (scriptChunked || next !== scriptBuffer) {
          chunk.replace(next, { html: true });
        }
        scriptBuffer = "";
        scriptChunked = false;
      },
    })
    .transform(html);
}
