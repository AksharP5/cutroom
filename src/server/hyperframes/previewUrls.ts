import { posix, relative, sep } from "node:path";
import { parseHTML } from "linkedom";
import {
  buildVariablesByCompScript,
  resolveCompositionSrc,
  resolvePreviewCompositionSrc,
} from "@hyperframes/core/compiler";
import { decodeAuthoredAttribute } from "@hyperframes/parsers";
import { GSAP_CDN_VERSION } from "@hyperframes/core/gsap-cdn";
import {
  PREVIEW_ASSET_REVISION_PARAM,
  withoutAssetRevision,
} from "@hyperframes/core/preview-quality";
import {
  decodedUrlPath,
  rewriteSrcsetUrls,
} from "@hyperframes/parsers/asset-paths";
import {
  parseDeclarations,
  rewriteImageDeclarationUrls,
} from "../../shared/variables";
import { bundledGsapFile, CDN_GSAP_URL } from "../library/scripts";
import { sceneMountId } from "../projects/sceneSources";
import { sceneImageIds } from "./imageVariables";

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

function isCssUrlFunction(css: string, i: number): boolean {
  const code = css.charCodeAt(i);
  return (
    (code === 117 || code === 85) &&
    (i === 0 || !isCssIdentChar(css.charCodeAt(i - 1))) &&
    css.slice(i, i + 4).toLowerCase() === "url("
  );
}

function matchImageSetFunction(css: string, i: number): number {
  if (i > 0 && isCssIdentChar(css.charCodeAt(i - 1))) return 0;
  const code = css.charCodeAt(i);
  if (
    (code === 105 || code === 73) &&
    css.slice(i, i + 10).toLowerCase() === "image-set("
  ) {
    return 10;
  }
  if (
    code === 45 &&
    css.slice(i, i + 18).toLowerCase() === "-webkit-image-set("
  ) {
    return 18;
  }
  return 0;
}

function rewriteCssUrlCall(
  css: string,
  start: number,
  written: number,
  rewriteUrl: (value: string) => string,
  parts: string[],
): { nextIndex: number; nextWritten: number } {
  let j = start + 4;
  while (j < css.length && isCssWhitespace(css.charCodeAt(j))) j++;
  const argCode = css.charCodeAt(j);
  if (argCode === 34 || argCode === 39) {
    const { end, closed } = readCssString(css, j);
    if (closed) {
      const url = css.slice(j + 1, end);
      const rewritten = rewriteUrl(url);
      if (rewritten !== url) {
        parts.push(css.slice(written, j + 1), rewritten);
        return { nextIndex: end + 1, nextWritten: end };
      }
      return { nextIndex: end + 1, nextWritten: written };
    }
    return { nextIndex: end, nextWritten: written };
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
      return { nextIndex: end, nextWritten: end };
    }
  }
  return { nextIndex: end, nextWritten: written };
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

    const imageSetLen = matchImageSetFunction(css, i);
    if (imageSetLen > 0) {
      let j = i + imageSetLen;
      let depth = 1;
      while (j < css.length && depth > 0) {
        const c = css.charCodeAt(j);
        if (c === 47 && css.charCodeAt(j + 1) === 42) {
          const end = css.indexOf("*/", j + 2);
          j = end === -1 ? css.length : end + 2;
          continue;
        }
        if (c === 34 || c === 39) {
          const { end, closed } = readCssString(css, j);
          if (closed) {
            if (depth === 1) {
              const url = css.slice(j + 1, end);
              const rewritten = rewriteUrl(url);
              if (rewritten !== url) {
                parts.push(css.slice(written, j + 1), rewritten);
                written = end;
              }
            }
            j = end + 1;
          } else {
            j = end;
          }
          continue;
        }
        if (isCssUrlFunction(css, j)) {
          depth++;
          const result = rewriteCssUrlCall(css, j, written, rewriteUrl, parts);
          j = result.nextIndex;
          written = result.nextWritten;
          continue;
        }
        if (c === 40) {
          depth++;
          j++;
          continue;
        }
        if (c === 41) {
          depth--;
          j++;
          continue;
        }
        j++;
      }
      i = j;
      continue;
    }

    if (isCssUrlFunction(css, i)) {
      const result = rewriteCssUrlCall(css, i, written, rewriteUrl, parts);
      i = result.nextIndex;
      written = result.nextWritten;
      continue;
    }

    i++;
  }

  return parts.length > 0 ? parts.join("") + css.slice(written) : css;
}

interface DeclaredImageVariables {
  rootImageIds: Set<string>;
  imageIdsByComp: Map<string, Set<string>>;
  imageIdsByMount: Map<string, Set<string>>;
}

function applyDeclaredImageIds(target: Set<string>, raw: string): void {
  for (const variable of parseDeclarations(raw)) {
    if (variable.type === "image") target.add(variable.id);
    else target.delete(variable.id);
  }
}

function resolveMountCompositionPath(
  rawSrc: string,
  previewPrefixes: readonly string[],
  projectDir: string | undefined,
  activeCompositionPath: string,
): string | null {
  const trimmed = rawSrc.trim().replace(/[?#].*$/, "");
  if (!trimmed) return null;
  for (const base of previewPrefixes) {
    if (trimmed.startsWith(base)) {
      const rest = trimmed.slice(base.length);
      if (projectDir) {
        const file = resolveCompositionSrc(projectDir, rest);
        return file ? relative(projectDir, file).split(sep).join("/") : null;
      }
      const decoded = decodedUrlPath(rest).replace(/^(?:\.?[\\/])+/, "");
      const normalized = posix.normalize(decoded);
      return normalized.startsWith("../") || normalized === ".."
        ? null
        : normalized;
    }
  }
  if (projectDir) {
    const selected = resolvePreviewCompositionSrc(
      projectDir,
      activeCompositionPath,
      trimmed,
    );
    return selected
      ? relative(projectDir, selected.file).split(sep).join("/")
      : null;
  }
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) return null;
  const decoded = decodedUrlPath(trimmed);
  if (decoded.startsWith("/")) {
    const normalized = posix.normalize(decoded.replace(/^\/+/, ""));
    return normalized.startsWith("../") || normalized === ".."
      ? null
      : normalized;
  }
  const dir = posix.dirname(activeCompositionPath);
  const joined = dir === "." ? decoded : posix.join(dir, decoded);
  const normalized = posix.normalize(joined);
  return normalized.startsWith("../") || normalized === ".."
    ? null
    : normalized;
}

function mountSourceKey(
  compFile: string | undefined,
  rawSrc: string | undefined,
  previewPrefixes: readonly string[],
  projectDir: string | undefined,
  activeCompositionPath: string,
): string | null {
  if (compFile) return compFile;
  if (!rawSrc) return null;
  return (
    resolveMountCompositionPath(
      rawSrc,
      previewPrefixes,
      projectDir,
      activeCompositionPath,
    ) ?? rawSrc
  );
}

function collectDeclaredImageVariables(
  html: string,
  previewPrefixes: readonly string[],
  projectDir?: string,
  activeCompositionPath = "index.html",
): DeclaredImageVariables {
  const rootImageIds = new Set<string>();
  const imageIdsByComp = new Map<string, Set<string>>();
  const imageIdsByMount = new Map<string, Set<string>>();
  const { document } = parseHTML(html);

  const rootCompId =
    document
      .querySelector(
        "[data-composition-id]:not([data-composition-src]):not([data-composition-file])",
      )
      ?.getAttribute("data-composition-id")
      ?.trim() ||
    document
      .querySelector("[data-composition-id]:not([data-composition-src])")
      ?.getAttribute("data-composition-id")
      ?.trim() ||
    undefined;

  if (projectDir) {
    const cache = new Map<string, Iterable<string>>();
    for (const host of document.querySelectorAll(
      "[data-composition-file], [data-composition-src]",
    )) {
      const compId = host.getAttribute("data-composition-id")?.trim();
      const compFile = host.getAttribute("data-composition-file")?.trim();
      const rawSrc = host.getAttribute("data-composition-src")?.trim();
      const composition =
        compFile ||
        (rawSrc
          ? resolveMountCompositionPath(
              rawSrc,
              previewPrefixes,
              projectDir,
              activeCompositionPath,
            )
          : null);
      if (!composition) continue;
      const mountId = compId
        ? sceneMountId(
            compId,
            host.getAttribute("data-hf-original-composition-id") ?? undefined,
          )
        : "";
      const key = JSON.stringify([composition, mountId]);
      let ids = cache.get(key);
      if (!ids) {
        ids = sceneImageIds(projectDir, composition, mountId || undefined);
        cache.set(key, ids);
      }
      imageIdsByMount.set(key, new Set(ids));
      if (compId) imageIdsByComp.set(compId, new Set(ids));
    }
  }

  for (const el of document.querySelectorAll(
    `[${VARIABLES_DECLARATION_ATTR}]`,
  )) {
    const raw = el.getAttribute(VARIABLES_DECLARATION_ATTR);
    if (!raw) continue;
    const mount = el.closest("[data-composition-file], [data-composition-src]");
    if (mount) {
      const compId = mount.getAttribute("data-composition-id")?.trim();
      const compFile = mount.getAttribute("data-composition-file")?.trim();
      const rawSrc = mount.getAttribute("data-composition-src")?.trim();
      const sourcePath = mountSourceKey(
        compFile,
        rawSrc,
        previewPrefixes,
        projectDir,
        activeCompositionPath,
      );
      if (sourcePath) {
        const mountId = compId
          ? sceneMountId(
              compId,
              mount.getAttribute("data-hf-original-composition-id") ??
                undefined,
            )
          : "";
        const key = JSON.stringify([sourcePath, mountId]);
        let set = imageIdsByMount.get(key);
        if (!set) {
          set = new Set<string>();
          imageIdsByMount.set(key, set);
        }
        applyDeclaredImageIds(set, raw);
      }
      if (compId) {
        let set = imageIdsByComp.get(compId);
        if (!set) {
          set = new Set<string>();
          imageIdsByComp.set(compId, set);
        }
        applyDeclaredImageIds(set, raw);
      }
      continue;
    }

    const owner = el.closest("[data-composition-id]");
    const compId = owner?.getAttribute("data-composition-id")?.trim();
    if (compId) {
      let set = imageIdsByComp.get(compId);
      if (!set) {
        set = new Set<string>();
        imageIdsByComp.set(compId, set);
      }
      applyDeclaredImageIds(set, raw);
      if (compId === rootCompId) {
        applyDeclaredImageIds(rootImageIds, raw);
      }
    } else {
      applyDeclaredImageIds(rootImageIds, raw);
      if (rootCompId) {
        let set = imageIdsByComp.get(rootCompId);
        if (!set) {
          set = new Set<string>();
          imageIdsByComp.set(rootCompId, set);
        }
        applyDeclaredImageIds(set, raw);
      }
    }
  }

  return { rootImageIds, imageIdsByComp, imageIdsByMount };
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
      next[key] = nextTarget;
      if (nextKey !== key && !Object.hasOwn(value, nextKey)) {
        next[nextKey] = nextTarget;
      }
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
      const nextEntries = rewriteEntries(entries);
      if (nextScope !== scope) changed = true;
      nextScopes[scope] = nextEntries;
      if (nextScope !== scope && !Object.hasOwn(parsed.scopes, nextScope)) {
        nextScopes[nextScope] = nextEntries;
      }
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
  projectDir?: string,
  activeCompositionPath = "index.html",
): string {
  const previewBase = `/api/projects/${encodeURIComponent(projectId)}/preview/`;
  const legacyIsolatedBase = `/api/projects/${encodeURIComponent(projectId)}/isolated-preview/`;
  const revisionParam = `${PREVIEW_ASSET_REVISION_PARAM}=`;
  const hasTargetPrefix = (value: string): boolean =>
    value.includes(previewBase) ||
    value.includes(legacyIsolatedBase) ||
    value.includes(RUNTIME_URL) ||
    value.includes(VENDOR_ROOT) ||
    value.includes(revisionParam);

  if (!hasTargetPrefix(html) && !CDN_GSAP_URL.test(html)) {
    return html;
  }

  const isolatedPreviewBase = `${prefix}preview/`;
  const isolatedRuntimeUrl = `${prefix}runtime.js`;
  const isolatedVendorRoot = `${prefix}vendor/npm`;
  const isolatedVendorBase = `${isolatedVendorRoot}/`;
  const previewPrefixes = [
    previewBase,
    isolatedPreviewBase,
    legacyIsolatedBase,
  ];

  const rewritePreviewUrl = (raw: string): string => {
    const leading = raw.length - raw.trimStart().length;
    const trimmed = raw.slice(leading);
    if (trimmed.startsWith(previewBase)) {
      return `${raw.slice(0, leading)}${isolatedPreviewBase}${trimmed.slice(previewBase.length)}`;
    }
    if (trimmed.startsWith(legacyIsolatedBase)) {
      return `${raw.slice(0, leading)}${isolatedPreviewBase}${trimmed.slice(legacyIsolatedBase.length)}`;
    }
    return raw;
  };

  const rewriteUrl = (raw: string): string => {
    const leading = raw.length - raw.trimStart().length;
    const trimmed = withoutAssetRevision(raw.slice(leading));
    if (trimmed.startsWith(previewBase)) {
      return `${raw.slice(0, leading)}${isolatedPreviewBase}${trimmed.slice(previewBase.length)}`;
    }
    if (trimmed.startsWith(legacyIsolatedBase)) {
      return `${raw.slice(0, leading)}${isolatedPreviewBase}${trimmed.slice(legacyIsolatedBase.length)}`;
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
    return trimmed === raw.slice(leading)
      ? raw
      : `${raw.slice(0, leading)}${trimmed}`;
  };

  const rewriteSrcset = (value: string): string =>
    hasTargetPrefix(value) ? rewriteSrcsetUrls(value, rewriteUrl) : value;

  const rewriteCss = (css: string): string =>
    hasTargetPrefix(css) ? rewriteCssUrls(css, rewriteUrl) : css;

  const declaredImageVars =
    (html.includes(VARIABLES_DECLARATION_ATTR) ||
      (projectDir !== undefined &&
        (html.includes("data-composition-file") ||
          html.includes("data-composition-src")))) &&
    (html.includes(PREVIEW_VARIABLES_ATTR) ||
      html.includes(SCOPED_VARIABLES_PREFIX) ||
      html.includes(VARIABLE_VALUES_ATTR))
      ? collectDeclaredImageVariables(
          html,
          previewPrefixes,
          projectDir,
          activeCompositionPath,
        )
      : null;

  const rewriteVariableValuesWithImageIds = (
    values: Record<string, unknown>,
    imageIds: ReadonlySet<string> | undefined,
  ): Record<string, unknown> | null => {
    if (!imageIds || imageIds.size === 0) return null;
    let changed = false;
    const next: Record<string, unknown> = { ...values };
    for (const [key, value] of Object.entries(values)) {
      if (!imageIds.has(key)) continue;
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

  const rewriteRootVariableValues = (
    values: Record<string, unknown>,
  ): Record<string, unknown> | null =>
    rewriteVariableValuesWithImageIds(values, declaredImageVars?.rootImageIds);

  const rewriteScopedVariableValues = (
    values: Record<string, unknown>,
    compId: string,
  ): Record<string, unknown> | null =>
    rewriteVariableValuesWithImageIds(
      values,
      declaredImageVars?.imageIdsByComp.get(compId),
    );

  const importMapAliases: ReadonlyArray<readonly [string, string]> = [
    [previewBase, isolatedPreviewBase],
    [VENDOR_BASE, isolatedVendorBase],
    [isolatedVendorBase, isolatedVendorBase],
    // A mounted scene's `../assets/a.js` is the file `assets/a.js` names, loaded once.
    [prefix, isolatedPreviewBase],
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
  const mountStack: Array<ReadonlySet<string> | undefined> = [];

  return new HTMLRewriter()
    .on("*", {
      element(el) {
        const rawCompFile = el.getAttribute("data-composition-file");
        const rawCompSrc = el.getAttribute("data-composition-src");
        const compFile = rawCompFile
          ? (rawCompFile.includes("&")
              ? decodeAuthoredAttribute(rawCompFile)
              : rawCompFile
            ).trim()
          : undefined;
        const rawSrc = rawCompSrc
          ? (rawCompSrc.includes("&")
              ? decodeAuthoredAttribute(rawCompSrc)
              : rawCompSrc
            ).trim()
          : undefined;
        const isMount = Boolean(compFile || rawSrc);
        let hasActiveMount = mountStack.length > 0;
        let activeMountImageIds = mountStack.at(-1);
        if (isMount) {
          const compId = el.getAttribute("data-composition-id")?.trim();
          const sourcePath = mountSourceKey(
            compFile,
            rawSrc,
            previewPrefixes,
            projectDir,
            activeCompositionPath,
          );
          const mountId = compId
            ? sceneMountId(
                compId,
                el.getAttribute("data-hf-original-composition-id") ?? undefined,
              )
            : "";
          const mountImageIds = sourcePath
            ? declaredImageVars?.imageIdsByMount.get(
                JSON.stringify([sourcePath, mountId]),
              )
            : undefined;
          hasActiveMount = true;
          activeMountImageIds = mountImageIds;
          if (!el.selfClosing && el.canHaveContent) {
            mountStack.push(mountImageIds);
            el.onEndTag(() => {
              mountStack.pop();
            });
          }
        }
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
            if (
              !value.includes(previewBase) &&
              !value.includes(legacyIsolatedBase)
            )
              continue;
            const decoded = decodeAuthoredAttribute(value);
            const next = rewriteImageDeclarationUrls(
              decoded,
              rewritePreviewUrl,
            );
            if (next !== decoded) {
              el.setAttribute(name, next.replaceAll("&", "&amp;"));
            }
          } else if (name === VARIABLE_VALUES_ATTR) {
            if (
              !value.includes(previewBase) &&
              !value.includes(legacyIsolatedBase)
            )
              continue;
            const decoded = decodeAuthoredAttribute(value);
            let parsed: unknown;
            try {
              parsed = JSON.parse(decoded);
            } catch {
              continue;
            }
            if (!isRecord(parsed)) continue;
            let imageIds: ReadonlySet<string> | undefined;
            if (hasActiveMount) {
              imageIds = activeMountImageIds;
            } else {
              const compId = el.getAttribute("data-composition-id")?.trim();
              imageIds = compId
                ? declaredImageVars?.imageIdsByComp.get(compId)
                : undefined;
            }
            if (!imageIds) {
              const ownDecl = el.getAttribute(VARIABLES_DECLARATION_ATTR);
              if (ownDecl !== null) {
                const ownSet = new Set<string>();
                applyDeclaredImageIds(ownSet, decodeAuthoredAttribute(ownDecl));
                imageIds = ownSet;
              }
            }
            const next = rewriteVariableValuesWithImageIds(parsed, imageIds);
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
        // The sandbox cannot reach the CDN, and the tag must load before the scripts after it run.
        const gsap = bundledGsapFile(el.getAttribute("src") ?? "");
        if (gsap) {
          el.setAttribute(
            "src",
            `${isolatedVendorBase}gsap@${GSAP_CDN_VERSION}/dist/${gsap}`,
          );
          el.removeAttribute("integrity");
        }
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
              rewriteRootVariableValues,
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
            rewriteScopedVariableValues,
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
