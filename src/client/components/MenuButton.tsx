import { useRef } from "react";
import type { ReactNode } from "react";
import { openMenu, useMenuOpen } from "./ContextMenu";
import type { MenuItem } from "./menu";

/**
 * A button that opens a menu under it. `items` is read when the menu opens, so its rows show the
 * state of that moment. A second press closes the menu instead of opening it again.
 */
export function MenuButton({
  label,
  name,
  items,
  end = false,
  className,
  title,
  children,
}: {
  /** The menu's name. */
  label: string;
  /** The button's name, for a button with no text of its own. */
  name?: string;
  items(): readonly MenuItem[];
  /** The menu's right edge under the button's right edge, for a button at the end of a row. */
  end?: boolean;
  className?: string;
  title?: string;
  children: ReactNode;
}) {
  const open = useMenuOpen(label);
  // A press outside an open menu closes it before the click, so the press decides. The press
  // also focuses the button, so it notes what had focus to return it there.
  const wasOpen = useRef(false);
  const focused = useRef<Element | null>(null);
  return (
    <button
      type="button"
      className={className}
      aria-label={name}
      aria-haspopup="menu"
      aria-expanded={open}
      title={title}
      onPointerDown={() => {
        wasOpen.current = open;
        focused.current = document.activeElement;
      }}
      onClick={(event) => {
        const keyboard = event.detail === 0;
        const close = !keyboard && wasOpen.current;
        const before = keyboard ? document.activeElement : focused.current;
        wasOpen.current = false;
        focused.current = null;
        if (!close)
          openMenu(event.currentTarget, label, items(), keyboard, end, before);
      }}
    >
      {children}
    </button>
  );
}
