import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { CaretDown } from "@phosphor-icons/react";
import { closeOnOutsidePress, endMenuExits, menuStep } from "./menu";
import { menuFocusTarget, restoreMenuFocus } from "../keymap";
import "./select-menu.css";

/** The viewer's popover picker, shared by fields and compact toolbar controls. */
export function SelectMenu<const Value extends string>({
  id,
  label,
  placeholder,
  value,
  unset,
  options,
  onChange,
  onOpen,
  columns = 1,
  disabled = false,
  readOnly = false,
  className = "",
  title,
}: {
  id?: string;
  label: string;
  placeholder?: string;
  value: Value;
  /** What the empty choice stands for now, which the trigger shows dimmed and the menu beside it. */
  unset?: string;
  options: readonly {
    value: Value;
    label: string;
    hint?: string;
    picture?: ReactNode;
  }[];
  onChange(value: Value): void;
  onOpen?(): void;
  /** Lay the options out as a grid of pictures this many wide. */
  columns?: number;
  disabled?: boolean;
  /** Keep the trigger in keyboard navigation while a saved value is pending. */
  readOnly?: boolean;
  className?: string;
  title?: string;
}) {
  const uid = useId();
  const menuId = `${uid}-list`;
  const anchor = `--select-${uid.replace(/[^a-zA-Z0-9-]/g, "")}`;
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const search = useRef({ text: "", at: 0 });
  const returnFocus = useRef(false);
  const restore = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (disabled || readOnly) {
      menu.current?.hidePopover();
      return;
    }
    // Selecting a conversation or model briefly disables its trigger while it loads.
    if (returnFocus.current && document.activeElement === document.body)
      restoreMenuFocus(restore.current);
    returnFocus.current = false;
  }, [disabled, open, readOnly]);
  useEffect(() => {
    if (!open || !menu.current) return;
    return closeOnOutsidePress(menu.current, () => close(true));
  }, [open]);
  const focus = (index: number) => {
    const items =
      menu.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    items?.[index]?.focus({ preventScroll: true });
    items?.[index]?.scrollIntoView({ block: "nearest" });
  };
  const close = (byPointer = false) => {
    const list = menu.current;
    if (!list) return;
    returnFocus.current = true;
    list.toggleAttribute("data-instant", !byPointer);
    list.inert = byPointer;
    list.hidePopover();
    restoreMenuFocus(restore.current);
  };
  const show = (byKey: boolean) => {
    const list = menu.current;
    if (readOnly || !list || !trigger.current) return;
    onOpen?.();
    endMenuExits();
    list.toggleAttribute("data-instant", byKey);
    list.inert = false;
    list.showPopover();
    // The menu grows from the trigger's edge, wherever anchoring placed it. Both boxes are
    // compared untransformed: the trigger is scaled by its press and the list by its entrance.
    const { offsetWidth, offsetHeight } = trigger.current;
    const from = trigger.current.getBoundingClientRect();
    const left = from.left + (from.width - offsetWidth) / 2;
    const top = from.top + (from.height - offsetHeight) / 2;
    list.style.transformOrigin = `${list.offsetLeft < left ? "right" : "left"} ${list.offsetTop < top ? "bottom" : "top"}`;
    focus(
      Math.max(
        0,
        options.findIndex((option) => option.value === value),
      ),
    );
  };
  return (
    <>
      <button
        ref={trigger}
        id={id}
        type="button"
        value={value}
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-readonly={readOnly || undefined}
        aria-controls={menuId}
        className={`select-trigger ${className}`}
        data-unset={(value === "" && unset) || undefined}
        aria-description={value === "" && unset ? "Not set here" : undefined}
        style={{ anchorName: anchor }}
        title={title}
        disabled={disabled || !options.length}
        popoverTarget={menuId}
        onPointerDown={() => {
          if (!open)
            restore.current = menuFocusTarget(document.activeElement, true);
        }}
        onClick={(event) => {
          event.preventDefault();
          if (readOnly) return;
          if (menu.current?.matches(":popover-open")) close();
          else {
            // Enter and Space click with no detail: the keyboard opened it.
            if (!event.detail) restore.current = trigger.current;
            show(!event.detail);
          }
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          restore.current = trigger.current;
          show(true);
        }}
      >
        <span>
          {(value === "" && unset) ||
            (options.find((option) => option.value === value)?.label ??
              placeholder)}
        </span>
        <CaretDown size={10} />
      </button>
      <div
        ref={menu}
        id={menuId}
        className="select-menu"
        style={{ positionAnchor: anchor, "--columns": columns }}
        data-grid={columns > 1 || undefined}
        role="listbox"
        aria-label={`${label} options`}
        popover="auto"
        onToggle={(event) => {
          const opening = event.newState === "open";
          setOpen(opening);
          search.current = { text: "", at: 0 };
          if (
            !opening &&
            (document.activeElement === document.body ||
              document.activeElement === trigger.current ||
              menu.current?.contains(document.activeElement))
          )
            restoreMenuFocus(restore.current);
        }}
        onKeyDown={(event) => {
          const index = options.findIndex(
            (_, index) =>
              menu.current?.children[index] === document.activeElement,
          );
          if (event.key === "Escape" || event.key === "Tab") {
            if (event.key === "Escape") event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          const next = menuStep(
            event,
            options.map((option) => option.label),
            index,
            search.current,
            columns,
          );
          if (next === null) return;
          event.preventDefault();
          event.stopPropagation();
          focus(next);
        }}
      >
        {options.map((option) => {
          const hint = (option.value === "" && unset) || option.hint;
          return (
            <button
              type="button"
              key={option.value}
              role="option"
              aria-description={hint}
              aria-selected={value === option.value}
              tabIndex={-1}
              onClick={(event) => {
                if (!readOnly && option.value !== value) onChange(option.value);
                close(event.detail > 0);
              }}
            >
              {option.picture}
              {option.label}
              {hint && (
                <span className="select-hint" aria-hidden>
                  {hint}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
