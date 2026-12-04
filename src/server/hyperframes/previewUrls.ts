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
  "data-var-src",
  "data-thumbnail-url",
]);

const SRCSET_ATTRS = new Set(["srcset", "imagesrcset"]);

const CSS_URL = /(\burl\(\s*)(?:"([^"]*)"|'([^']*)'|([^"')\s]+))/gi;
const CSS_IMPORT = /(@import\s+)(?:"([^"]*)"|'([^']*)')/gi;

const RUNTIME_URL = "/api/runtime.js";
const VENDOR_ROOT = "/api/vendor/npm";
const VENDOR_BASE = `${VENDOR_ROOT}/`;
const GSAP_BASE_URL_META = "hyperframes-gsap-base-url";
const GSAP_FALLBACK_ATTR = "data-hf-gsap-fallback";
const EARLY_ERRORS_PREFIX = "(function(){var seen=window.__hfPreviewErrors=";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function rewriteImportMap(
  raw: string,
  rewriteUrl: (value: string) => string,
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
    nextMap.imports = rewriteEntries(parsed.imports);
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
  if (
    !html.includes(previewBase) &&
    !html.includes(RUNTIME_URL) &&
    !html.includes(VENDOR_ROOT)
  ) {
    return html;
  }

  const isolatedPreviewBase = `${prefix}preview/`;
  const isolatedRuntimeUrl = `${prefix}runtime.js`;
  const isolatedVendorRoot = `${prefix}vendor/npm`;
  const isolatedVendorBase = `${isolatedVendorRoot}/`;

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
    value.replace(/(^|,\s*)([^\s,]+)/g, (whole, sep: string, url: string) => {
      const next = rewriteUrl(url);
      return next === url ? whole : `${sep}${next}`;
    });

  const rewriteCss = (css: string): string =>
    css
      .replace(
        CSS_URL,
        (whole, open: string, dq?: string, sq?: string, bare?: string) => {
          const url = dq ?? sq ?? bare ?? "";
          const next = rewriteUrl(url);
          if (next === url) return whole;
          if (dq !== undefined) return `${open}"${next}"`;
          if (sq !== undefined) return `${open}'${next}'`;
          return `${open}${next}`;
        },
      )
      .replace(CSS_IMPORT, (whole, open: string, dq?: string, sq?: string) => {
        const url = dq ?? sq ?? "";
        const next = rewriteUrl(url);
        if (next === url) return whole;
        return dq !== undefined ? `${open}"${next}"` : `${open}'${next}'`;
      });

  const earlyRuntimeToken = `runtime=${JSON.stringify(RUNTIME_URL)}`;
  const earlyRuntimeReplacement = `runtime=${JSON.stringify(isolatedRuntimeUrl)}`;

  let styleBuffer = "";
  let styleChunked = false;
  let scriptKind: "none" | "importmap" | "gsap-fallback" | "inline" = "none";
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
            const next = rewriteCss(value);
            if (next !== value) el.setAttribute(name, next);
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
          next = rewriteImportMap(scriptBuffer, rewriteUrl);
        } else if (scriptKind === "gsap-fallback") {
          next = scriptBuffer.replaceAll(VENDOR_BASE, isolatedVendorBase);
        } else if (scriptBuffer.startsWith(EARLY_ERRORS_PREFIX)) {
          next = scriptBuffer.replace(
            earlyRuntimeToken,
            earlyRuntimeReplacement,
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
