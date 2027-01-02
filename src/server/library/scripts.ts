import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { sourceUrl } from "../../shared/media";
import { npmFile } from "./npmFiles";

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

const WEB_ADDRESS = /https:\/\/[^\s"'`()<>]+/g;
const ImportMapSchema = z
  .string()
  .transform((json, context) => {
    try {
      return JSON.parse(json) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "Not JSON" });
      return z.NEVER;
    }
  })
  .pipe(z.strictObject({ imports: z.record(z.string(), z.string()) }));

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
 * An item's HTML with its import map written into the scripts it serves. A page has one import map,
 * which scenes from different items would share, each naming its own release of a package. A map to
 * the item's own files stays, as those files can use its names too.
 */
function withoutImportMap(html: string) {
  const tag =
    /<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/i;
  const found = tag.exec(html);
  if (!found) return html;
  const { success, data } = ImportMapSchema.safeParse(found[1]);
  if (!success) return html;
  const { imports } = data;
  if (!Object.values(imports).every((address) => address.startsWith("https:")))
    return html;
  return html
    .replace(tag, "")
    .replace(
      /(\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"']+)\2/g,
      (written, before: string, quote: string, name: string) => {
        const key = Object.keys(imports)
          .filter(
            (key) =>
              key === name || (key.endsWith("/") && name.startsWith(key)),
          )
          .sort((a, b) => b.length - a.length)[0];
        return key === undefined
          ? written
          : `${before}${quote}${imports[key]}${name.slice(key.length)}${quote}`;
      },
    );
}

/**
 * The network URLs an item's HTML, CSS or script would load: scripts, stylesheets, imports,
 * fonts and fetched data. GSAP's own files and the pinned npm files are left out, since they are
 * copied into the project, and so are Google Fonts. Cutroom's preview sandbox and renderer cannot
 * reach any of the rest.
 */
export function onlineReferences(source: string) {
  const text = withoutImportMap(source);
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
  ].filter(
    (url) =>
      !bundledGsapFile(url) && !npmFile(url) && !fontsAlreadyEmbedded(url),
  );
}

/** An item's HTML with GSAP and the pinned npm files loaded from the project's own copies, and which. */
export function withProjectScripts(html: string, path: string) {
  const vendored = new Set<string>();
  const local = (file: string) => {
    vendored.add(file);
    return sourceUrl(path, `${PROJECT_VENDOR}/${file}`);
  };
  // A scene's script runs in the page at the project's root, whatever folder the scene is in.
  const fromRoot = (file: string) => {
    vendored.add(file);
    return `./${sourceUrl("index.html", `${PROJECT_VENDOR}/${file}`)}`;
  };
  const rewritten = withoutImportMap(html)
    .replace(
      /(<script\b[^>]*>)([\s\S]*?)(?=<\/script)/gi,
      (_, tag: string, code: string) =>
        tag +
        code.replace(WEB_ADDRESS, (address) => {
          const file = npmFile(address);
          return file ? fromRoot(file) : address;
        }),
    )
    .replace(CDN_GSAP, (match, quote: string, file: string) =>
      vendorable(file) ? `${quote}${local(file)}${quote}` : match,
    )
    .replace(WEB_ADDRESS, (address) => {
      const file = npmFile(address);
      return file ? local(file) : address;
    });
  return { html: rewritten, vendored };
}
