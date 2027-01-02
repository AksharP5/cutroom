// Added by Cutroom so `scroll-behavior: smooth` doesn't delay a scroll the film animates.

/** Smooth scrolling starts over at every step of a tween, so an export would never scroll at all. */
export function scrollAtOnce(): void {
  const style = document.createElement("style");
  style.textContent = "*{scroll-behavior:auto!important}";
  (document.head ?? document.documentElement).append(style);
}
