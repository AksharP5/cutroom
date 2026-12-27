/** The keys that press the selection bar's buttons while the focus is in Script. */
const keys = {
  cut: "X",
  listen: "/",
  hide: "H",
  restore: "R",
  tighten: "T",
  clear: "Esc",
} as const;

export const isScriptKey = (combo: string | null) =>
  Object.values<string | null>(keys).includes(combo);

/** Gives a selection bar button its key and names it in the tooltip. */
export const scriptKeys = (action: keyof typeof keys) => ({
  "data-tip-keys": keys[action],
  "aria-keyshortcuts": keys[action] === "Esc" ? "Escape" : keys[action],
});
