/** The keys that press the selection bar's buttons while the focus is in Script. */
const keys = {
  cut: "X",
  listen: "/",
  hide: "H",
  restore: "R",
  tighten: "T",
  clear: "Esc",
} as const;

export const isScriptKey = (
  combo: string | null,
): combo is (typeof keys)[keyof typeof keys] =>
  Object.values<string | null>(keys).includes(combo);

/** Gives a selection bar button its key and names it in the tooltip. */
export const scriptKeys = (action: keyof typeof keys) => ({
  "data-tip-keys": keys[action],
  "aria-keyshortcuts": keys[action] === "Esc" ? "Escape" : keys[action],
});

export function scriptButton(panel: Element, key: string) {
  return panel.querySelector<HTMLButtonElement>(
    `.script-selection-bar [data-tip-keys="${key}"]`,
  );
}

export function scriptWordMenu(panel: Element) {
  return [keys.hide, keys.cut, keys.restore, keys.listen].flatMap((key) => {
    const button = scriptButton(panel, key);
    if (!button) return [];
    return [
      {
        label: button.textContent!,
        keys: key,
        disabled: button.disabled,
        run: () => button.click(),
      },
    ];
  });
}
