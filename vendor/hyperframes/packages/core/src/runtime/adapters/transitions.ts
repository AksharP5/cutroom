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
  const written = new WeakMap<Element, { authored: string; transition: string }>();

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
      const moving = [...document.querySelectorAll<HTMLElement | SVGElement>("body *")]
        .map((element) => ({ element, style: getComputedStyle(element) }))
        .filter(({ style }) => /[1-9]/.test(style.transitionDuration))
        .map(({ element, style }) => ({ element, current: style.transition }));
      found = moving.length > 0;
      for (const { element, current } of moving) {
        const known = written.get(element);
        const authored = known?.transition === current ? known.authored : current;
        const driven = [...new Set(filmDriven(element))];
        element.style.setProperty(
          "transition",
          [authored, ...driven.map((name) => `${name} 0s`)].join(", "),
          "important",
        );
        const transition = getComputedStyle(element).transition;
        if (transition === current) continue;
        written.set(element, { authored, transition });
        for (const animation of element.getAnimations()) {
          if (
            animation instanceof CSSTransition &&
            driven.includes(animation.transitionProperty)
          )
            animation.cancel();
        }
      }
    },
    seek: () => {},
    pause: () => {},
  };
}
