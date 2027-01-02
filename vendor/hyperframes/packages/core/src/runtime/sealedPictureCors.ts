// Added by Cutroom so scripts can read the project's own pictures back from a canvas in a sealed document.
import { recordRuntimeAttribute } from "./runtimeAttributes";

// As in `sealedMediaCors`: the document's origin is opaque, so a picture loaded without CORS taints every canvas it is
// drawn to, and WebGL refuses it. The server that made the page answers CORS loads, so its own pictures opt in.

type Picture = HTMLImageElement | SVGImageElement;
const PICTURES = "img, image";

const isPicture = (node: Node): node is Picture =>
  node.nodeName === "IMG" || (node.nodeName === "image" && node instanceof SVGImageElement);

const isHome = (url: string, home: string) =>
  !/^(?:#|data:|blob:)/i.test(url) &&
  URL.canParse(url, home) && new URL(url, home).origin === new URL(home).origin;

function share(picture: Picture, url: string | null, home: string): void {
  if (!url || picture.hasAttribute("crossorigin") || !isHome(url, home)) return;
  picture.setAttribute("crossorigin", "anonymous");
  recordRuntimeAttribute(picture, "crossorigin");
}

const sourceOf = (picture: Picture) =>
  picture.getAttribute("src") ?? picture.getAttribute("href") ?? picture.getAttribute("xlink:href");

/** A script's own picture, which may be drawn without ever joining the page. */
function shareMadePictures(home: string): void {
  const source = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (!source?.set) return;
  const { set } = source;
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...source,
    set(this: HTMLImageElement, url: string) {
      share(this, String(url), home);
      set.call(this, url);
    },
  });
}

function shareStyle(style: CSSStyleDeclaration, home: string): void {
  if (!style.cssText.includes("url(")) return;
  const shared = style.cssText.replace(/url\("((?:[^"\\]|\\.)*)"\)/g, (written, url: string) =>
    isHome(url, home) ? `url("${url}" cross-origin(anonymous))` : written,
  );
  if (shared !== style.cssText) style.cssText = shared;
}

function shareRules(rules: CSSRuleList, home: string): void {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule || rule instanceof CSSKeyframeRule)
      shareStyle(rule.style, home);
    if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList)
      shareRules(rule.cssRules, home);
  }
}

const DRAWS_HTML = "canvas[layoutsubtree], canvas[content]";

/**
 * A canvas that draws HTML leaves out the pictures its styles load without CORS. Chrome 158 keeps using the first load
 * of a picture when its style asks for CORS while that load is still on its way, so this runs before the first one.
 */
function shareDrawnStyles(home: string): void {
  const drawn = document.querySelectorAll(DRAWS_HTML);
  if (!drawn.length) return;
  // A linked stylesheet from the web refuses to have its rules read.
  for (const sheet of document.styleSheets)
    if (sheet.ownerNode instanceof HTMLStyleElement) shareRules(sheet.cssRules, home);
  for (const canvas of drawn)
    for (const element of canvas.querySelectorAll<HTMLElement | SVGElement>('[style*="url("]'))
      shareStyle(element.style, home);
}

/** In a sealed document, loads the page's own pictures with CORS from the start. */
export function corsForSealedPictures(): void {
  if (
    typeof MutationObserver === "undefined" ||
    typeof document === "undefined" ||
    window.origin !== "null"
  )
    return;
  const home = document.baseURI;
  const visit = (node: Node) => {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (isPicture(node)) share(node, sourceOf(node), home);
    else
      for (const picture of (node as Element).querySelectorAll<Picture>(PICTURES))
        share(picture, sourceOf(picture), home);
  };
  const bringsStyles = (node: Node) =>
    node instanceof Element &&
    (node.matches(`:is(${DRAWS_HTML}, style), :is(${DRAWS_HTML}) *`) ||
      node.querySelector(`${DRAWS_HTML}, style`) !== null);
  new MutationObserver((records) => {
    for (const record of records) record.addedNodes.forEach(visit);
    if (records.some(({ addedNodes }) => [...addedNodes].some(bringsStyles))) shareDrawnStyles(home);
  }).observe(document.documentElement, { childList: true, subtree: true });
  visit(document.documentElement);
  shareMadePictures(home);
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", () => shareDrawnStyles(home), { once: true });
  else shareDrawnStyles(home);
}
