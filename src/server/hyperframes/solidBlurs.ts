const SOLID = "cutroom-solid-blur";

/**
 * A filter that backs a picture with black in its own shape, so any see-through pixel turns solid.
 * `adjustmentCapture` also uses it, serialized into the page.
 */
export const solidFilter = (id: string) =>
  `<svg width="0" height="0" style="position:absolute"><filter id="${id}" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 128 0" result="back"/><feMerge><feMergeNode in="back"/><feMergeNode in="SourceGraphic"/></feMerge></filter></svg>`;

/**
 * Makes each region's blur solid in an exported page. The browser lays a blur over the picture it
 * blurs, so wherever that picture is part clear, as in a fade with nothing beneath it, what the
 * blur hides would show through. The filter sits in the page because one loaded from a URL could
 * miss the first frames.
 */
export function solidBlurs(html: string) {
  const solid = html.replace(
    /(?<=[{;]\s*backdrop-filter:\s*)blur\([\d.]+px\)(?=[^;{}]*;\s*clip-path:)/g,
    (blur) => `${blur} url(#${SOLID})`,
  );
  if (solid === html) return html;
  const end = solid.toLowerCase().lastIndexOf("</body>");
  return end < 0
    ? solid + solidFilter(SOLID)
    : solid.slice(0, end) + solidFilter(SOLID) + solid.slice(end);
}
