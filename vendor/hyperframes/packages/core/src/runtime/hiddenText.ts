// Added by Cutroom so animated text starts from what its scene wrote.
/**
 * GSAP reads what a text tween starts from with `innerText`, which is empty for an element out of view.
 * It reads while the film still hides the scene, so the getter gives a hidden element's text instead.
 */
export function readHiddenText(): void {
  const innerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "innerText");
  if (!innerText?.get) return;
  const { get } = innerText;
  Object.defineProperty(HTMLElement.prototype, "innerText", {
    ...innerText,
    get(this: HTMLElement) {
      const text: string = get.call(this);
      return text || this.checkVisibility({ visibilityProperty: true }) ? text : this.textContent;
    },
  });
}
