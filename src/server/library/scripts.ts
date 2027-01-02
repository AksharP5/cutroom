import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceUrl } from "../../shared/media";

/** Where Cutroom projects keep GSAP and its plugins, which preview and export load offline. */
export const PROJECT_VENDOR = "assets/vendor";

/** The pinned GSAP build's own files: its core and every plugin it ships. */
export const gsapDist = dirname(
  fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
);

/** GSAP 3 at the web addresses its own docs, registry items and stock examples use, which Cutroom ships. */
export const CDN_GSAP_URL =
  /(?:https:)?\/\/(?:(?:cdn\.jsdelivr\.net\/npm|unpkg\.com)\/gsap(?:@(?:3[\d.]*|latest))?\/dist|cdnjs\.cloudflare\.com\/ajax\/libs\/gsap\/3[\d.]*)\/([A-Za-z0-9]+(?:\.min)?\.js)/;
const CDN_GSAP = new RegExp(`(["'])${CDN_GSAP_URL.source}\\1`, "g");
const CDN_GSAP_ONLY = new RegExp(`^${CDN_GSAP_URL.source}$`);

const vendorable = (file: string) => existsSync(join(gsapDist, file));

/** The bundled GSAP file a CDN GSAP URL names, when Cutroom ships it. */
export function bundledGsapFile(url: string) {
  const file = CDN_GSAP_ONLY.exec(url.trim())?.[1];
  return file && vendorable(file) ? file : undefined;
}

/** Google Fonts text families, which preview and export embed. Its icon fonts are not. */
export function fontsAlreadyEmbedded(address: string) {
  const url = URL.parse(address, "https://fonts.googleapis.com");
  return (
    url?.hostname === "fonts.googleapis.com" &&
    /^\/css2?$/.test(url.pathname) &&
    !url.searchParams
      .getAll("family")
      .some((family) => /(?:^|\|)Material (?:Icons|Symbols)/.test(family))
  );
}

/**
 * The network URLs an item's HTML, CSS or script would load: scripts, stylesheets, imports,
 * fonts and fetched data. GSAP's own files are left out, since they are copied into the project,
 * and so are Google Fonts. Cutroom's preview sandbox and renderer cannot reach any of the rest.
 */
export function onlineReferences(text: string) {
  const patterns = [
    /<script\b[^>]*\bsrc\s*=\s*["']((?:https?:)?\/\/[^"']+)/gi,
    /@import\s+(?:url\(\s*)?["']?((?:https?:)?\/\/[^"')\s;]+)/gi,
    /\burl\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi,
    /\bfrom\s+["']((?:https?:)?\/\/[^"']+)/g,
    /\bimport\(\s*["']((?:https?:)?\/\/[^"']+)/g,
    /\bfetch\(\s*["']((?:https?:)?\/\/[^"']+)/g,
  ];
  const links = [...text.matchAll(/<link\b[^>]*>/gi)]
    .map(([tag]) => tag)
    .filter((tag) => !/\brel\s*=\s*["']?(?:preconnect|dns-prefetch)/i.test(tag))
    .flatMap(
      (tag) =>
        /\bhref\s*=\s*["']((?:https?:)?\/\/[^"']+)/i.exec(tag)?.[1] ?? [],
    );
  return [
    ...new Set([
      ...patterns.flatMap((pattern) =>
        [...text.matchAll(pattern)].map((match) => match[1]!),
      ),
      ...links,
    ]),
  ].filter((url) => !bundledGsapFile(url) && !fontsAlreadyEmbedded(url));
}

/** An item's HTML with GSAP and its plugins loaded from the project's own copies, and which. */
export function withProjectScripts(html: string, path: string) {
  const vendored = new Set<string>();
  const rewritten = html.replace(
    CDN_GSAP,
    (match, quote: string, file: string) => {
      if (!vendorable(file)) return match;
      vendored.add(file);
      return `${quote}${sourceUrl(path, `${PROJECT_VENDOR}/${file}`)}${quote}`;
    },
  );
  return { html: rewritten, vendored };
}
