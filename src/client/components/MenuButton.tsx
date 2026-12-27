import { useRef } from "react";
import type { ReactNode } from "react";
import { closeMenu, openMenu, useMenuOpen } from "./ContextMenu";
import type { MenuItem } from "./menu";

/**
 * A button that opens a menu under it. `items` is read when the menu opens, so its rows show the
 * state of that moment. A second press closes the menu instead of opening it again, and Down
 * opens it from the keyboard.
 */
export function MenuButton({
  label,
  name,
  items,
  search,
  end = false,
  className,
  title,
  tip,
  description,
  children,
}: {
  /** The menu's name. */
  label: string;
  /** The button's name, for a button with no text of its own. */
  name?: string;
  items(): readonly MenuItem[];
  search?: string;
  /** The menu's right edge under the button's right edge, for a button at the end of a row. */
  end?: boolean;
  className?: string;
  title?: string;
  tip?: string;
  /** Read after the button's name, for a state its text only hints at. */
  description?: string;
  children: ReactNode;
}) {
  const open = useMenuOpen(label);
  // The press focuses the button, so it notes what had focus to return it there.
  const focused = useRef<Element | null>(null);
  const show = (
    button: HTMLButtonElement,
    keyboard: boolean,
    before: Element | null,
  ) => openMenu(button, label, items(), keyboard, end, before, { search });
  return (
    <button
      type="button"
      className={className}
      aria-label={name}
      aria-haspopup="menu"
      aria-expanded={open}
      title={title}
      data-tip={tip}
      aria-description={description}
      onPointerDown={() => {
        focused.current = document.activeElement;
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" || open) return;
        event.preventDefault();
        show(event.currentTarget, true, document.activeElement);
      }}
      onClick={(event) => {
        const keyboard = event.detail === 0;
        const before = keyboard ? document.activeElement : focused.current;
        focused.current = null;
        if (open) closeMenu();
        else show(event.currentTarget, keyboard, before);
      }}
    >
      {children}
    </button>
  );
}
