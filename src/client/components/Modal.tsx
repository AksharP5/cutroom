import { useEffect, useId, useRef } from "react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import { X } from "@phosphor-icons/react";
import { focusPanel } from "../keymap";

const closeRequests = new WeakSet<Event>();

/** Closes the dialog that a Cancel or Close button sits in. */
export function closeModal(event: MouseEvent) {
  closeRequests.add(event.nativeEvent);
}

export function Modal({
  title,
  children,
  onClose,
  wide = false,
  className = "",
  initialFocus,
}: {
  title: ReactNode;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
  initialFocus?: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      const topDialog = [...document.querySelectorAll("dialog[open]")].at(-1);
      if (
        !(opener instanceof HTMLElement) ||
        !opener.isConnected ||
        (topDialog && !topDialog.contains(opener))
      )
        return;
      opener.focus({ preventScroll: true });
      // A panel its panel key focused stops being focusable when it loses focus.
      if (document.activeElement !== opener && !opener.matches(":disabled"))
        focusPanel(opener);
    };
  }, [initialFocus]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className={`modal ${wide ? "modal-wide" : ""} ${className}`.trim()}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      // Files dragged over a dialog are its own: the app behind it neither opens Media nor imports them.
      onDragEnter={(event) => event.stopPropagation()}
      onDragOver={(event) => {
        if (
          event.defaultPrevented ||
          !event.dataTransfer.types.includes("Files")
        )
          return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Tab" ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey
        )
          return;
        const controls = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            "button, a[href], input, select, textarea, [tabindex]",
          ),
        ].filter(
          (control) =>
            control.tabIndex >= 0 &&
            !control.matches(":disabled") &&
            control.checkVisibility(),
        );
        const first = controls[0];
        const last = controls.at(-1);
        const target =
          event.shiftKey && document.activeElement === first
            ? last
            : !event.shiftKey && document.activeElement === last
              ? first
              : null;
        if (!target) return;
        event.preventDefault();
        target.focus();
      }}
      onClick={(event) => {
        if (closeRequests.has(event.nativeEvent)) onClose();
        else if (event.target === event.currentTarget) {
          const box = event.currentTarget.getBoundingClientRect();
          if (
            event.clientX < box.left ||
            event.clientX > box.right ||
            event.clientY < box.top ||
            event.clientY > box.bottom
          )
            onClose();
        }
      }}
    >
      <div className="modal-heading">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon-button modal-close"
          aria-label="Close dialog"
          onClick={closeModal}
        >
          <X size={14} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
