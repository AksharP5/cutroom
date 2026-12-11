import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import { X } from "@phosphor-icons/react";
import { focusPanel } from "../keymap";

const closeRequests = new WeakSet<Event>();

/**
 * Closes the dialog that a Cancel or Close button sits in. A pointer press fades it out; a key
 * press closes it at once.
 */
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
  const [closing, setClosing] = useState(false);
  const close = (instant: boolean) => {
    if (closing) return;
    if (instant) onClose();
    else setClosing(true);
  };
  // A caller that refuses the close, such as a dialog that is saving, keeps it open and visible.
  const finish = useEffectEvent(() => {
    onClose();
    setClosing(false);
  });
  useEffect(() => {
    const dialog = ref.current;
    if (!closing || !dialog) return;
    let finished = false;
    const done = (event?: TransitionEvent) => {
      if (finished) return;
      if (
        event &&
        (event.target !== dialog || event.propertyName !== "opacity")
      )
        return;
      finished = true;
      finish();
    };
    const duration = parseFloat(getComputedStyle(dialog).transitionDuration);
    const timer = setTimeout(done, duration * 1000 + 50);
    dialog.addEventListener("transitionend", done);
    return () => {
      clearTimeout(timer);
      dialog.removeEventListener("transitionend", done);
    };
  }, [closing]);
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
      data-closing={closing || undefined}
      inert={closing}
      onCancel={(event) => {
        event.preventDefault();
        close(true);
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
        if (closeRequests.has(event.nativeEvent)) close(event.detail === 0);
        else if (event.target === event.currentTarget) {
          const box = event.currentTarget.getBoundingClientRect();
          if (
            event.clientX < box.left ||
            event.clientX > box.right ||
            event.clientY < box.top ||
            event.clientY > box.bottom
          )
            close(event.detail === 0);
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
