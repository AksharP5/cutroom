// Each shadow backs the picture with black in its own shape, so a few make any see-through pixel solid.
const SOLID = "drop-shadow(0 0 0 #000) ".repeat(7).trim();

/**
 * Makes each region's blur solid in an exported page. The browser lays a blur over the picture it
 * blurs, so wherever that picture is part clear, as in a fade with nothing beneath it, what the
 * blur hides would show through. The viewer skips this: each shadow costs a pass over the frame.
 */
export const solidBlurs = (html: string) =>
  html.replace(
    /(?<=[{;]\s*backdrop-filter:\s*)blur\([\d.]+px\)(?=[^;{}]*;\s*clip-path:)/g,
    (blur) => `${blur} ${SOLID}`,
  );
