/**
 * Marks the last button or link pressed with the pointer, so its focus ring stays off when a
 * shortcut or a modifier key follows: any key turns the browser's keyboard ring on for whatever
 * has focus. Tab, or an arrow key in a control that moves with arrows, brings rings back.
 */
export function watchPointerFocus() {
  let pressed: Element | null = null;
  const mark = (next: Element | null) => {
    if (next === pressed) return;
    pressed?.removeAttribute("data-pointer-focus");
    pressed = next;
    pressed?.setAttribute("data-pointer-focus", "");
  };
  window.addEventListener(
    "pointerdown",
    ({ target }) =>
      mark(
        target instanceof Element
          ? target.closest("button, a, summary, [role=button]")
          : null,
      ),
    true,
  );
  window.addEventListener(
    "keydown",
    ({ key }) => {
      if (
        key === "Tab" ||
        (key.startsWith("Arrow") &&
          pressed?.matches("[role]:not([role=button])"))
      )
        mark(null);
    },
    true,
  );
}
