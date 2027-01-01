// Modified by Cutroom to keep SVG parts that scene scripts draw apart between scenes.
import { namespaceCollidingSvgIds, rewriteSvgIdReferencesInCss } from "../compiler/svgIdNamespacing";
import {
  SVG_REFERENCE_ALIASES_ATTR,
  readSvgReferenceAliases,
  refreshSvgSelectorAliases,
} from "../compiler/svgSelectorAliases";

/**
 * The compiler gives each scene its own ids for the SVG parts its markup refers to. Parts a script draws or refers to
 * (a mask, a gradient, a `<use>`) only exist once it has run, and the browser resolves a repeated id to the first one
 * on the page: the second half of a cut scene would show through the first half's hidden mask.
 */
export function separateDrawnSvgIds(): void {
  const ids = Array.from(document.querySelectorAll("svg [id]"), (el) => el.id);
  if (new Set(ids).size === ids.length) return;
  const scenes = Array.from(
    document.querySelectorAll("[data-composition-id] [data-composition-id]"),
  );
  namespaceCollidingSvgIds(
    document,
    scenes.map((root) => ({
      root,
      namespace: root.getAttribute("data-composition-id")!,
      exclude: scenes.filter((nested) => nested !== root && root.contains(nested)),
    })),
  );
  const references = readSvgReferenceAliases(document, SVG_REFERENCE_ALIASES_ATTR);
  for (const style of document.querySelectorAll("style")) {
    const css = style.textContent ?? "";
    const rewritten = rewriteSvgIdReferencesInCss(css, new Map(), references);
    if (rewritten !== css) style.textContent = rewritten;
  }
  refreshSvgSelectorAliases();
}
