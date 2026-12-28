import type { ReactNode } from "react";
import { keymap } from "../keymap";
import type { Action } from "../keymap";

/**
 * One row of a context menu. A row with a keymap `action` takes its label and key hint from the
 * keymap and runs the handler that key runs, so the menu can never do something else. Its `label`
 * is for an action named by what it does in this project.
 */
export type MenuCommand = (
  | { action: Action; label?: string }
  /** `keys` hints at a key the row's own surface handles, such as F2 on a focused tile. */
  | { label: string; run(): void; keys?: string }
) & {
  disabled?: boolean;
  /** Present on a row that shows a state: a check mark when true. */
  checked?: boolean;
  /** A checked row that is one choice among its neighbours. */
  radio?: boolean;
  /** A small picture of what the row does, before its label. */
  glyph?: ReactNode;
  /** The time and the hidden text are searchable. Adjacent words help identify the passage. */
  passage?: { timecode: string; before?: string; after?: string };
  /** Keep bulk actions out of the results that Enter can run. */
  searchable?: boolean;
};
/** A row that opens its own rows beside it. Menus nest one level deep. */
export interface MenuGroup {
  label: string;
  /** What is chosen among its rows, shown before they open. */
  value?: string;
  items: readonly (MenuCommand | "separator")[];
}
export type MenuEntry = MenuCommand | MenuGroup;
export type MenuItem = MenuEntry | "separator";

/** What a row shows: its label, and the first key bound to its action. */
export const itemText = (item: MenuEntry) =>
  "action" in item
    ? {
        label: item.label ?? keymap[item.action].label,
        keys: keymap[item.action].keys[0],
      }
    : { label: item.label, keys: "keys" in item ? item.keys : undefined };

/** Letters typed within half a second of each other search together. */
export interface MenuSearch {
  text: string;
  at: number;
}

/**
 * Where a key moves focus among a menu's or a listbox's items, from the item at `index`, or -1
 * when none has focus. Arrows wrap, and move by row and column in a grid of `columns`. Home and End
 * jump to the ends, and letters find the next label that starts with what was typed. Null when
 * the key is not one of these.
 */
export function menuStep(
  event: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean },
  labels: readonly string[],
  index: number,
  search: MenuSearch,
  columns = 1,
): number | null {
  const count = labels.length;
  if (!count) return null;
  const last = count - 1;
  const lastRow = last - (last % columns);
  switch (event.key) {
    case "ArrowDown":
      if (index < 0) return 0;
      return index < lastRow
        ? Math.min(index + columns, last)
        : index % columns;
    case "ArrowUp":
      if (index < 0) return last;
      return index < columns
        ? Math.min(lastRow + index, last)
        : index - columns;
    case "ArrowRight":
      return columns > 1 ? (index + 1) % count : null;
    case "ArrowLeft":
      return columns > 1 ? (index <= 0 ? last : index - 1) : null;
    case "Home":
      return 0;
    case "End":
      return count - 1;
  }
  if (
    event.key.length !== 1 ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.key === " "
  )
    return null;
  const now = Date.now();
  search.text =
    (now - search.at < 500 ? search.text : "") + event.key.toLocaleLowerCase();
  search.at = now;
  // The same letter again steps through the labels that start with it.
  const prefix = [...search.text].every((letter) => letter === search.text[0])
    ? search.text[0]!
    : search.text;
  // More letters keep the item they already reached while it still matches.
  const from = prefix.length > 1 ? Math.max(0, index) : index + 1;
  const offset = labels.findIndex((_, offset) =>
    labels[(from + offset) % count]!.toLocaleLowerCase().startsWith(prefix),
  );
  return offset < 0 ? null : (from + offset) % count;
}

/**
 * Closes an open menu on a press or a wheel anywhere outside it, its own trigger included, and
 * returns what stops listening. A primary press belongs to the menu: nothing under the pointer
 * sees it, so dismissing never selects, focuses or seeks. A secondary press and a wheel carry on,
 * so the next context menu opens in the same press.
 */
export function closeOnOutsidePress(menu: HTMLElement, close: () => void) {
  const outside = (event: PointerEvent | WheelEvent) => {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    close();
    if (event.type === "pointerdown" && event.button === 0) swallowPress(event);
  };
  window.addEventListener("pointerdown", outside, true);
  window.addEventListener("wheel", outside, { capture: true, passive: true });
  return () => {
    window.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("wheel", outside, true);
  };
}

/** Ends the exit of any menu still fading out, for a menu that is opening. */
export function endMenuExits() {
  for (const menu of document.querySelectorAll(".select-menu[inert]"))
    menu.setAttribute("data-instant", "");
}

/** Hides the rest of the current press, from the pointerdown being dispatched to its click. */
function swallowPress(down: Event) {
  const types = ["mousedown", "pointerup", "mouseup", "click"];
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    // The click, when there is one, is dispatched in the same task as the release.
    if (event.type === "pointerup") setTimeout(end);
  };
  const end = () => {
    for (const type of types) window.removeEventListener(type, swallow, true);
    window.removeEventListener("pointercancel", end, true);
  };
  swallow(down);
  for (const type of types) window.addEventListener(type, swallow, true);
  window.addEventListener("pointercancel", end, true);
}
