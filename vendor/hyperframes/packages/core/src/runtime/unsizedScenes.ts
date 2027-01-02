// Added by Cutroom so a scene without a size measures the film's size in its script.
import { findRootCompositionElement, parseLayoutDimension } from "./compositionDimension";
import { isParked } from "./sceneWindow";

/** Writes ahead of the page's first scripts what the runtime's layout writes after them, so they measure that box. */
export function layOutUnsizedScenes(): void {
  const film = findRootCompositionElement();
  const width = parseLayoutDimension(film?.getAttribute("data-width"));
  const height = parseLayoutDimension(film?.getAttribute("data-height"));
  if (!film || width === null || height === null) return;
  const scenes = Array.from(film.children).filter(
    (el): el is HTMLElement =>
      el.matches("[data-composition-id][data-start]:not([data-width], [data-height])") &&
      !isParked(el),
  );
  if (scenes.length === 0) return;
  film.style.position ||= "relative";
  film.style.width = `${width}px`;
  film.style.height = `${height}px`;
  for (const { style } of scenes.filter(
    (el) => !["absolute", "fixed"].includes(getComputedStyle(el).position),
  ))
    style.position = "absolute";
  for (const side of ["width", "height"] as const)
    for (const { style } of scenes.filter(
      (el) => !el.style[side] && getComputedStyle(el)[side] === "0px",
    ))
      style[side] = "100%";
}
