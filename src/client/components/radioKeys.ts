import type { KeyboardEvent } from "react";

const STEPS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowUp: -1,
  ArrowRight: 1,
  ArrowDown: 1,
};

/** Browse choices without committing a change until the user presses Space or Enter. */
export function focusRadio(event: KeyboardEvent<HTMLElement>) {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const radios = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      "[role=radio]:not(:disabled)",
    ),
  ];
  const current = radios.findIndex((radio) => radio === event.target);
  if (current < 0) return;
  const step = STEPS[event.key];
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? radios.length - 1
        : step === undefined
          ? null
          : (current + step + radios.length) % radios.length;
  if (next === null) return;
  event.preventDefault();
  if (next === current) return;
  radios[next]!.focus();
  return radios[next];
}

/** Like a native radio group, select the choice as focus moves. */
export function moveRadio(event: KeyboardEvent<HTMLElement>) {
  focusRadio(event)?.click();
}
