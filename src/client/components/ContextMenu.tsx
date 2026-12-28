import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, Ref } from "react";
import { CaretRight, Check, MagnifyingGlass } from "@phosphor-icons/react";
import { create } from "zustand";
import {
  comboOf,
  menuFocusTarget,
  restoreMenuFocus,
  runAction,
} from "../keymap";
import { showToast } from "../workspace";
import { closeOnOutsidePress, endMenuExits, itemText, menuStep } from "./menu";
import type { MenuItem } from "./menu";
import "./select-menu.css";

/** Space kept between the menu and the window's edge. */
const MARGIN = 8;
const ANCHOR_GAP = 2;

interface OpenMenu {
  id: number;
  label: string;
  items: readonly MenuItem[];
  /** Opened by the menu key or Shift+F10: the first row takes focus. */
  keyboard: boolean;
  x: number;
  y: number;
  /** Where the menu's bottom edge goes when it does not fit below `y`. */
  above: number;
  /** The menu's right edge goes at `x`, for a button at the end of a row. */
  end?: boolean;
  /** What had focus, which gets it back when the menu closes by key or by choosing a row. */
  restore: HTMLElement | null;
  options: MenuOptions;
}
interface MenuOptions {
  /** The opener keeps its own shortcuts active and takes focus again after a pointer menu. */
  localKeys?: boolean;
  /** A short selection the menu can clear without moving far from the opener. */
  selection?: Pick<DOMRect, "top" | "bottom">;
  /** Names the search field for a list too long to read through. */
  search?: string;
  /** Runs once Esc has closed the menu and focus is back. */
  onEscape?(): void;
}

const useContextMenu = create(() => ({
  menu: null as OpenMenu | null,
  /** Closed by the pointer and fading out, until it ends or another menu opens. */
  leaving: false,
}));

/**
 * Opens a menu for a `contextmenu` event: at the pointer for a right-click, or hanging from
 * `anchor` for the menu key and Shift+F10, which the browser reports with no button.
 */
export function openContextMenu(
  event: {
    preventDefault(): void;
    button: number;
    clientX: number;
    clientY: number;
  },
  label: string,
  items: readonly MenuItem[],
  anchor: Pick<Element, "getBoundingClientRect">,
) {
  event.preventDefault();
  const keyboard = event.button < 0;
  if (keyboard) return openMenu(anchor, label, items, true);
  show(label, items, false, {
    x: event.clientX,
    y: event.clientY,
    above: event.clientY,
  });
}

/**
 * Opens a menu hanging from a button, under its start or, with `end`, under its end. Opened
 * from the keyboard, its first row takes focus.
 */
export function openMenu(
  anchor: Pick<Element, "getBoundingClientRect">,
  label: string,
  items: readonly MenuItem[],
  keyboard: boolean,
  end = false,
  /** What had focus before the press that opens the menu, which focuses its button. */
  focused = document.activeElement,
  options: MenuOptions = {},
) {
  const box = anchor.getBoundingClientRect();
  show(
    label,
    items,
    keyboard,
    {
      x: end ? box.right : box.left,
      y: box.bottom + ANCHOR_GAP,
      above: box.top - ANCHOR_GAP,
      end,
    },
    focused,
    options,
  );
}

function show(
  label: string,
  items: readonly MenuItem[],
  keyboard: boolean,
  place: Pick<OpenMenu, "x" | "y" | "above" | "end">,
  focused = document.activeElement,
  options: MenuOptions = {},
) {
  endMenuExits();
  useContextMenu.setState(({ menu }) => ({
    menu: {
      id: (menu?.id ?? 0) + 1,
      label,
      items,
      keyboard,
      ...place,
      restore: menuFocusTarget(focused, !keyboard && !options.localKeys),
      options,
    },
    leaving: false,
  }));
}

/** Keep the menu in place when a command changes, and close it if its target disappeared. */
export function refreshMenu(label: string, items: () => readonly MenuItem[]) {
  const { menu, leaving } = useContextMenu.getState();
  if (menu?.label !== label || leaving) return;
  const next = items();
  if (!next.length) return close(true);
  useContextMenu.setState({ menu: { ...menu, items: next } });
}

/** Whether the menu named `label` is open, for its button's `aria-expanded`. */
export const useMenuOpen = (label: string) =>
  useContextMenu((state) => state.menu?.label === label && !state.leaving);

/** Shows a file or folder in the system's file manager. Null in a browser, which has no way to. */
export function revealAction(path: string): (() => void) | null {
  const desktop = window.cutroomDesktop;
  if (!desktop) return null;
  return () =>
    void desktop
      .reveal(path)
      .catch((error: unknown) =>
        showToast(error instanceof Error ? error.message : String(error)),
      );
}

/** The desktop's row for showing a file or folder in the file manager; a browser has none. */
export function revealRows(path: string): MenuItem[] {
  const run = revealAction(path);
  return run ? [{ label: "Reveal in folder", run }] : [];
}

/** Closes the open menu and gives focus back to what had it. */
export const closeMenu = () => close(true);

function close(restore: boolean, byPointer = false) {
  const { menu, leaving } = useContextMenu.getState();
  if (!menu || leaving) return;
  useContextMenu.setState(byPointer ? { leaving: true } : { menu: null });
  if (restore) restoreMenuFocus(menu.restore);
}

/** How long the pointer rests on a row before a submenu opens or closes. */
const HOVER_DELAY = 160;

interface Point {
  x: number;
  y: number;
}

/**
 * Whether the pointer, moving from `from` to `at`, is heading into `box`: inside the triangle from
 * where it was to the box's near edge. A diagonal path to a submenu crosses other rows on the way.
 */
function aims(from: Point, at: Point, box: DOMRect) {
  if (from.x === at.x && from.y === at.y) return false;
  const x = from.x <= box.left ? box.left : box.right;
  const side = (a: Point, b: Point) =>
    (b.x - a.x) * (at.y - a.y) - (b.y - a.y) * (at.x - a.x);
  const top = { x, y: box.top };
  const bottom = { x, y: box.bottom };
  const sides = [side(from, top), side(top, bottom), side(bottom, from)];
  return (
    sides.every((value) => value >= 0) || sides.every((value) => value <= 0)
  );
}

/** Keep a match near the start of a long passage, in front of the row's ellipsis. */
function passageText(text: string, needle: string) {
  if (!needle) return text;
  const at = text.toLocaleLowerCase().indexOf(needle);
  if (at < 0) return text;
  const space = at > 12 ? text.indexOf(" ", at - 12) : -1;
  const start = at <= 12 ? 0 : space >= 0 && space < at ? space + 1 : at;
  return (
    <>
      {start > 0 && "… "}
      {text.slice(start, at)}
      <mark>{text.slice(at, at + needle.length)}</mark>
      {text.slice(at + needle.length)}
    </>
  );
}

function Menu({ menu, leaving }: { menu: OpenMenu; leaving: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const subRoot = useRef<HTMLDivElement>(null);
  const search = useRef({ text: "", at: 0 });
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle
    ? menu.items.filter((item) => {
        if (item === "separator") return false;
        if ("searchable" in item && item.searchable === false) return false;
        return (
          ("passage" in item && item.passage?.timecode.includes(needle)) ||
          itemText(item).label.toLocaleLowerCase().includes(needle)
        );
      })
    : menu.items;
  /** The open submenu, by its row's index in `menu.items`. */
  const [sub, setSub] = useState<{ index: number; keyboard: boolean } | null>(
    null,
  );
  /** The row the pointer last settled toward: a group's index, or null for any other row. */
  const hover = useRef<{ index: number | null; timer?: number }>({
    index: null,
  });
  const pointer = useRef<Point>({ x: 0, y: 0 });
  const rows = (list: HTMLElement | null) => [
    ...(list?.querySelectorAll<HTMLButtonElement>(
      ":scope > button:not(:disabled)",
    ) ?? []),
  ];
  const subRow = (index: number) =>
    root.current?.querySelector<HTMLButtonElement>(
      `:scope > button[data-sub="${index}"]`,
    );
  const settleOn = (index: number | null) => {
    clearTimeout(hover.current.timer);
    hover.current = { index };
  };
  /** Opens or closes the submenu from a key; letters typed before search the other list no more. */
  const toggle = (index: number | null) => {
    settleOn(index);
    search.current = { text: "", at: 0 };
    setSub(index === null ? null : { index, keyboard: true });
  };
  /**
   * Opens a group's submenu, or closes the open one, once the pointer rests on a row. While it is
   * still travelling toward the open submenu it waits, and reaching the submenu cancels.
   */
  const intend = (index: number | null) => {
    if (hover.current.index === index) return;
    clearTimeout(hover.current.timer);
    let from = { ...pointer.current };
    const settle = () => {
      const at = pointer.current;
      const open = subRoot.current?.getBoundingClientRect();
      if (open && aims(from, at, open)) {
        from = { ...at };
        hover.current.timer = window.setTimeout(settle, HOVER_DELAY);
        return;
      }
      setSub((shown) =>
        index === null
          ? null
          : shown?.index === index
            ? shown
            : { index, keyboard: false },
      );
    };
    hover.current = { index, timer: window.setTimeout(settle, HOVER_DELAY) };
  };
  useEffect(() => () => clearTimeout(hover.current.timer), []);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    element.showPopover();
    const { offsetWidth: width, offsetHeight: height } = element;
    const left = Math.max(
      MARGIN,
      Math.min(menu.end ? menu.x - width : menu.x, innerWidth - width - MARGIN),
    );
    let below = menu.y + height + MARGIN <= innerHeight;
    let top = below ? menu.y : Math.max(MARGIN, menu.above - height);
    const { selection } = menu.options;
    if (selection) {
      const after = selection.bottom + ANCHOR_GAP;
      const before = selection.top - ANCHOR_GAP;
      const down =
        after + height + MARGIN <= innerHeight ? after - menu.y : Infinity;
      const up = before - height >= MARGIN ? menu.above - before : Infinity;
      // For a long selection keep the commands within a menu's reach of the clicked word.
      if (Math.min(down, up) <= height) {
        below = down <= up;
        top = below ? after : before - height;
      }
    }
    element.style.left = `${left}px`;
    // A search above its opener keeps its field at that edge as the list gets shorter.
    if (!below && menu.options.search && height + MARGIN <= menu.above) {
      element.setAttribute("data-above", "");
      element.style.top = "auto";
      element.style.bottom = `${innerHeight - menu.above}px`;
    } else element.style.top = `${top}px`;
    // It grows from the pointer, or from the edge that meets its anchor.
    const clamp = (value: number, size: number) =>
      Math.max(0, Math.min(value, size));
    element.style.transformOrigin = `${clamp(menu.x - left, width)}px ${clamp((below ? menu.y : menu.above) - top, height)}px`;
    // Opened by the pointer, nothing shows a focus ring until a key moves through the rows.
    (field.current ?? ((menu.keyboard && rows(element)[0]) || element)).focus({
      preventScroll: true,
      focusVisible: menu.keyboard,
    });
  }, [menu.id, menu.items.length]);
  useLayoutEffect(() => {
    // A keyboard menu opened during a save has no enabled row to focus yet.
    if (menu.keyboard && document.activeElement === root.current)
      rows(root.current)[0]?.focus({ preventScroll: true, focusVisible: true });
  }, [menu.keyboard, menu.items]);
  useLayoutEffect(() => {
    const element = subRoot.current;
    const row = sub && subRow(sub.index);
    if (!element || !row || !root.current) return;
    element.showPopover();
    const { offsetWidth: width, offsetHeight: height } = element;
    const parent = root.current.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const inset = parseFloat(getComputedStyle(element).paddingTop);
    // Beside the menu, overlapping its edge by the padding so the rows line up and the pointer
    // never crosses a gap; on the other side when the window's edge is near.
    const right = parent.right - inset + width + MARGIN <= innerWidth;
    const left = Math.max(
      MARGIN,
      Math.min(
        right ? parent.right - inset : parent.left + inset - width,
        innerWidth - width - MARGIN,
      ),
    );
    const top = Math.max(
      MARGIN,
      Math.min(box.top - inset, innerHeight - height - MARGIN),
    );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    element.style.transformOrigin = `${right ? "left" : "right"} ${box.top - top}px`;
    if (sub.keyboard)
      rows(element)[0]?.focus({ preventScroll: true, focusVisible: true });
  }, [sub]);
  useLayoutEffect(() => {
    if (!leaving) return;
    // A submenu the pointer was about to open stays shut while the menu fades out.
    clearTimeout(hover.current.timer);
    subRoot.current?.hidePopover();
    root.current?.hidePopover();
  }, [leaving]);
  useEffect(() => {
    const element = root.current;
    if (leaving || !element) return;
    const leave = () => close(false);
    // A right press opens its menu before the release, so the popover's own light dismiss
    // would close it again on that release. The menu closes itself instead. The submenu sits
    // inside the menu's element, so a press on it is not outside.
    const stop = closeOnOutsidePress(element, () => close(true, true));
    window.addEventListener("blur", leave);
    window.addEventListener("resize", leave);
    return () => {
      stop();
      window.removeEventListener("blur", leave);
      window.removeEventListener("resize", leave);
    };
  }, [leaving]);
  /** Moves focus among a list's rows for an arrow, Home, End or letter key; true when it did. */
  const step = (
    event: KeyboardEvent<HTMLDivElement>,
    list: HTMLElement | null,
  ) => {
    const items = rows(list);
    const next = menuStep(
      event,
      items.map((item) => item.dataset.label ?? ""),
      items.findIndex((item) => item === document.activeElement),
      search.current,
    );
    if (next === null) return false;
    event.preventDefault();
    items[next]?.focus({ preventScroll: true });
    items[next]?.scrollIntoView({ block: "nearest" });
    return true;
  };
  const list = (
    items: readonly MenuItem[],
    props: {
      ref: Ref<HTMLDivElement>;
      label: string;
      keyboard: boolean;
      /** The menu itself rather than its submenu: its rows open and close the submenu. */
      top: boolean;
    },
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void,
    children?: ReactNode,
  ) => {
    const commands = items.filter((item) => item !== "separator");
    const glyphs = commands.some((item) => "glyph" in item && item.glyph);
    const checks = commands.some(
      (item) => "checked" in item && item.checked !== undefined,
    );
    return (
      <div
        ref={props.ref}
        className="select-menu context-menu"
        role="menu"
        aria-label={props.label}
        popover="manual"
        tabIndex={-1}
        inert={leaving}
        data-instant={(props.keyboard && !leaving) || undefined}
        data-checks={checks || undefined}
        data-glyphs={glyphs || undefined}
        data-search={(props.top && menu.options.search) || undefined}
        data-timed={
          (props.top &&
            menu.items.some(
              (item) => item !== "separator" && "passage" in item,
            )) ||
          undefined
        }
        data-shortcuts={menu.options.localKeys || undefined}
        onContextMenu={(event) => event.preventDefault()}
        onPointerMove={(event) => {
          pointer.current = { x: event.clientX, y: event.clientY };
        }}
        onPointerEnter={
          props.top ? undefined : () => settleOn(sub?.index ?? null)
        }
        onKeyDown={(event) => {
          // The menu takes every key while it is open; none reaches the editor's shortcuts.
          event.stopPropagation();
          if (event.key === "Tab") {
            event.preventDefault();
            close(true);
            return;
          }
          onKeyDown(event);
        }}
      >
        {props.top && menu.options.search && (
          <label className="context-menu-search">
            <MagnifyingGlass aria-hidden size={14} />
            <input
              ref={field}
              type="search"
              aria-label={menu.options.search}
              placeholder={menu.options.search}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                root.current?.scrollTo({ top: 0 });
              }}
            />
          </label>
        )}
        {!items.length && <p className="context-menu-empty">No matches</p>}
        {items.map((item, index) => {
          if (item === "separator") return <hr key={index} />;
          const { label, keys } = itemText(item);
          const group = "items" in item;
          const passage = group ? undefined : item.passage;
          const context =
            passage && (passage.before || passage.after)
              ? [passage.before, label, passage.after].filter(Boolean).join(" ")
              : undefined;
          const open = group && sub?.index === index;
          // A group with nothing it can do is dimmed and skipped like any unavailable row.
          const disabled = group
            ? item.items.every((row) => row === "separator" || row.disabled)
            : item.disabled;
          return (
            <button
              key={index}
              type="button"
              role={
                group || item.checked === undefined
                  ? "menuitem"
                  : item.radio
                    ? "menuitemradio"
                    : "menuitemcheckbox"
              }
              aria-checked={group ? undefined : item.checked}
              aria-haspopup={group ? "menu" : undefined}
              aria-expanded={group ? open : undefined}
              aria-label={group && item.value ? label : undefined}
              aria-description={group ? item.value : context}
              aria-keyshortcuts={keys?.replace("Ctrl", "Control")}
              data-label={label}
              data-sub={group ? index : undefined}
              disabled={disabled}
              aria-disabled={disabled || undefined}
              tabIndex={-1}
              // The row under the pointer is the focused row, so there is one highlight, not two.
              onPointerMove={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                  focusVisible: false,
                })
              }
              onPointerEnter={
                props.top
                  ? () => intend(group && !disabled ? index : null)
                  : undefined
              }
              onClick={(event) => {
                if (group) {
                  settleOn(index);
                  setSub({ index, keyboard: event.detail === 0 });
                  return;
                }
                close(true, event.detail > 0);
                if ("action" in item) runAction(item.action);
                else item.run();
              }}
            >
              {checks && (
                <span className="context-menu-check" aria-hidden="true">
                  {!group && item.checked && <Check size={12} weight="bold" />}
                </span>
              )}
              {glyphs &&
                ((!group && item.glyph) || <span aria-hidden="true" />)}
              {passage && (
                <span className="context-menu-time">{passage.timecode}</span>
              )}
              <span className="context-menu-label">
                {passage?.before && (
                  <>
                    <span aria-hidden="true" className="context-menu-before">
                      {passage.before}
                    </span>{" "}
                  </>
                )}
                {passage ? passageText(label, needle) : label}
                {passage?.after && (
                  <span aria-hidden="true" className="context-menu-after">
                    {" "}
                    {passage.after}
                  </span>
                )}
              </span>
              {group ? (
                <span className="context-menu-group">
                  {item.value}
                  <CaretRight size={12} aria-hidden="true" />
                </span>
              ) : (
                keys && <kbd aria-hidden="true">{keys}</kbd>
              )}
            </button>
          );
        })}
        {children}
      </div>
    );
  };
  const open = sub && shown[sub.index];
  return list(
    shown,
    { ref: root, label: menu.label, keyboard: menu.keyboard, top: true },
    (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
        menu.options.onEscape?.();
        return;
      }
      if (menu.options.localKeys && !event.nativeEvent.isComposing) {
        const combo = comboOf(event)?.replace("Ctrl", "Control");
        const command =
          combo &&
          rows(root.current).find(
            (button) => button.getAttribute("aria-keyshortcuts") === combo,
          );
        if (command) {
          event.preventDefault();
          if (!event.repeat) command.click();
          return;
        }
      }
      const focused = document.activeElement;
      if (field.current && focused === field.current) {
        if (event.key === "Enter" && needle) {
          event.preventDefault();
          rows(root.current)[0]?.click();
          return;
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      } else if (
        field.current &&
        // Typing anywhere in the list goes on with the search, and Up from its first row returns.
        ((event.key.length === 1 &&
          event.key !== " " &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey) ||
          event.key === "Backspace" ||
          (event.key === "ArrowUp" && focused === rows(root.current)[0]))
      ) {
        if (event.key === "ArrowUp") event.preventDefault();
        field.current.focus();
        return;
      }
      if (
        ["ArrowRight", "Enter", " "].includes(event.key) &&
        focused instanceof HTMLButtonElement &&
        focused.dataset.sub !== undefined
      ) {
        event.preventDefault();
        toggle(Number(focused.dataset.sub));
        return;
      }
      if (step(event, root.current)) {
        settleOn(null);
        setSub(null);
      }
    },
    open && open !== "separator" && "items" in open
      ? list(
          open.items,
          {
            ref: subRoot,
            label: open.label,
            keyboard: sub.keyboard,
            top: false,
          },
          (event) => {
            if (event.key === "Escape" || event.key === "ArrowLeft") {
              event.preventDefault();
              const row = subRow(sub.index);
              toggle(null);
              row?.focus({ preventScroll: true, focusVisible: true });
              return;
            }
            step(event, subRoot.current);
          },
        )
      : undefined,
  );
}

/** The one context menu, mounted once by the shell and opened with `openContextMenu`. */
export function ContextMenuHost() {
  const { menu, leaving } = useContextMenu();
  return menu && <Menu key={menu.id} menu={menu} leaving={leaving} />;
}
