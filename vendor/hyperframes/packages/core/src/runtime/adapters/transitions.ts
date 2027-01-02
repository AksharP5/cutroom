// Added by Cutroom so a CSS transition doesn't delay what the film itself moves.
import type { RuntimeDeterministicAdapter } from "../types";

type Tween = { duration: () => number; vars: object };

const SHOWN_BY_THE_FILM = ["visibility"];
const PLACED_BY_THE_FILM = [
  "opacity",
  "transform",
  "translate",
  "scale",
  "rotate",
  "clip-path",
  "filter",
];

/** The CSS names of what a tween changes. Its settings are named too, which no transition uses. */
const tweenedNames = (vars: object): string[] =>
  Object.entries(vars).flatMap(([name, value]) => {
    const nested = name === "keyframes" || name === "css" || /^\d/.test(name);
    if (nested) return value && typeof value === "object" ? tweenedNames(value) : [];
    return [name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)];
  });

/**
 * The browser starts a transition at every step of a tween on the same property, and each one begins by
 * showing the old value. It also fades clips in and out of their own times. Transitions of anything else,
 * such as a colour a class sets, stay.
 */
export function createTransitionAdapter(): RuntimeDeterministicAdapter & {
  hasTransitions: () => boolean;
} {
  let found = false;
  const written = new WeakMap<Element, { authored: string; wanted: string; transition: string }>();

  const filmDriven = (element: Element): string[] => {
    const tweens = ((window as { gsap?: { getTweensOf?: (target: Element) => Tween[] } }).gsap
      ?.getTweensOf?.(element) ?? []).filter((tween) => tween.duration() > 0);
    const placed = tweens.length > 0 || element.matches("[data-start], [data-composition-id]");
    return [
      ...SHOWN_BY_THE_FILM,
      ...(placed ? PLACED_BY_THE_FILM : []),
      ...tweens.flatMap(({ vars }) => tweenedNames(vars)),
    ];
  };

  return {
    name: "transitions",
    hasTransitions: () => found,
    discover: () => {
      // Writes and reads of style go in separate passes: a read after each write would lay out the page each time.
      const moving = [...document.querySelectorAll<HTMLElement | SVGElement>("body *")]
        .map((element) => ({ element, style: getComputedStyle(element) }))
        .filter(({ style }) => /[1-9]/.test(style.transitionDuration))
        .map(({ element, style }) => {
          const current = style.transition;
          const known = written.get(element);
          const ours = known?.transition === current;
          const authored = ours ? known.authored : current;
          const driven = new Set(filmDriven(element));
          const wanted = [authored, ...[...driven].map((name) => `${name} 0s`)].join(", ");
          const settled = ours && known.wanted === wanted;
          return { element, style, authored, driven, wanted, settled };
        });
      found = moving.length > 0;
      const changed = moving.filter(({ settled }) => !settled);
      if (changed.length === 0) return;
      for (const { element, wanted } of changed)
        element.style.setProperty("transition", wanted, "important");
      for (const { element, style, authored, wanted } of changed)
        written.set(element, { authored, wanted, transition: style.transition });
      const drivenBy = new Map(changed.map(({ element, driven }) => [element as Element, driven]));
      for (const animation of document.getAnimations()) {
        if (!(animation instanceof CSSTransition)) continue;
        const target = (animation.effect as KeyframeEffect | null)?.target;
        if (target && drivenBy.get(target)?.has(animation.transitionProperty)) animation.cancel();
      }
    },
    seek: () => {},
    pause: () => {},
  };
}
