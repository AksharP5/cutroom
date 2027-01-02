// Added by Cutroom so an animated SVG used as an image can be drawn as it looks at any time.
import { swallow } from "./diagnostics";

const SVG = "http://www.w3.org/2000/svg";
const MAY_MOVE = /<(?:\w+:)?(?:animate|set)|animation/i;
const ANIMATIONS = "animate, animateTransform, animateMotion, set";
const KEYFRAME_FIELDS = new Set(["offset", "computedOffset", "easing", "composite"]);

export interface MovingDrawing {
  /** The SVG as it looks `time` seconds after it starts, with nothing left to move. */
  at: (time: number) => string;
  close: () => void;
}

/** An image runs no scripts, so its copy in the page may not either. */
function removeScripts(svg: SVGSVGElement) {
  for (const element of [svg, ...svg.querySelectorAll("*")]) {
    if (
      element.namespaceURI !== SVG ||
      element.localName === "script" ||
      element.localName === "foreignObject"
    ) {
      element.remove();
      continue;
    }
    for (const { name } of [...element.attributes])
      if (/^on/i.test(name)) element.removeAttribute(name);
  }
}

const matrixText = ({ a, b, c, d, e, f }: DOMMatrix) => `matrix(${[a, b, c, d, e, f].join(" ")})`;

function attributeText(value: unknown): string | null {
  if (typeof value === "number" || typeof value === "string") return String(value);
  if (value instanceof SVGLength) return value.valueAsString;
  if (value instanceof SVGNumber) return String(value.value);
  if (value instanceof SVGTransform) return matrixText(value.matrix);
  if (!value || typeof value !== "object") return null;
  if ("numberOfItems" in value)
    return Array.from(value as unknown as ArrayLike<unknown>, attributeText).join(" ");
  const box = value as Partial<DOMRect>;
  if (box.width !== undefined) return [box.x, box.y, box.width, box.height].join(" ");
  if (box.x !== undefined) return `${box.x},${box.y}`;
  return null;
}

/** What an animated attribute holds now, or null for one the element's style holds instead. */
function shownAttribute(element: SVGElement, name: string): string | null {
  const fields = element as unknown as Record<string, { animVal?: unknown } | undefined>;
  if (name === "points") return attributeText(fields["animatedPoints"]);
  if (name === "class") return attributeText(fields["className"]?.animVal);
  const pair = [fields[`${name}X`], fields[`${name}Y`]];
  if (pair[0] && pair[1]) return pair.map((value) => attributeText(value!.animVal)).join(" ");
  // Its number is the browser's own, not what the file writes.
  if (fields[name] instanceof SVGAnimatedEnumeration) return null;
  return attributeText(fields[name]?.animVal);
}

/** The transform between an element and the one it is in, along with any motion path. */
function shownTransform(element: SVGGraphicsElement): string | null {
  let parent = element.parentElement;
  while (parent && !(parent instanceof SVGGraphicsElement)) parent = parent.parentElement;
  const own = element.getCTM();
  const outer = parent?.getCTM();
  if (!own || !outer || outer.a * outer.d === outer.b * outer.c) return null;
  return matrixText(DOMMatrix.fromMatrix(outer).inverse().multiply(own));
}

/** Null for an SVG that holds still. */
export function readMovingDrawing(text: string): MovingDrawing | null {
  if (!MAY_MOVE.test(text)) return null;
  const drawn = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
  if (!(drawn instanceof SVGSVGElement)) return null;
  const live = document.importNode(drawn, true);
  const drawnFor = new Map<Element, SVGElement>();
  const originals = [drawn, ...drawn.querySelectorAll("*")];
  for (const [index, element] of [live, ...live.querySelectorAll("*")].entries())
    drawnFor.set(element, originals[index] as SVGElement);
  removeScripts(live);

  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "all:initial!important;position:fixed!important;width:0!important;height:0!important;overflow:hidden!important;pointer-events:none!important";
  const shadow = host.attachShadow({ mode: "open" });
  live.style.setProperty("width", "1000px", "important");
  live.style.setProperty("height", "1000px", "important");
  shadow.append(live);
  document.documentElement.append(host);
  live.pauseAnimations();

  const attributes = new Map<SVGElement, Set<string>>();
  const styles = new Map<SVGElement, Set<string>>();
  const note = (moving: typeof attributes, element: SVGElement, name: string) => {
    const names = moving.get(element) ?? new Set();
    moving.set(element, names.add(name));
  };
  for (const animation of live.querySelectorAll<SVGAnimationElement>(ANIMATIONS)) {
    const target = animation.targetElement;
    if (!target) continue;
    const name =
      animation.localName === "animateMotion"
        ? "transform"
        : animation.getAttribute("attributeName");
    if (name) note(attributes, target, name);
  }
  const animations = shadow.getAnimations();
  for (const animation of animations) {
    animation.pause();
    const effect = animation.effect;
    if (!(effect instanceof KeyframeEffect) || !(effect.target instanceof SVGElement)) continue;
    for (const keyframe of effect.getKeyframes())
      for (const field of Object.keys(keyframe)) {
        if (KEYFRAME_FIELDS.has(field)) continue;
        const name = field === "cssOffset" ? "offset" : field;
        note(
          styles,
          effect.target,
          name.startsWith("--") ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
        );
      }
  }
  if (!attributes.size && !styles.size) {
    host.remove();
    return null;
  }

  for (const element of drawn.querySelectorAll(ANIMATIONS)) element.remove();
  for (const element of styles.keys())
    drawnFor.get(element)!.style.setProperty("animation", "none", "important");

  const writeStyle = (element: SVGElement, name: string) =>
    drawnFor
      .get(element)!
      .style.setProperty(name, getComputedStyle(element).getPropertyValue(name), "important");

  return {
    at(time) {
      live.setCurrentTime(time);
      for (const animation of animations) animation.currentTime = time * 1000;
      for (const [element, names] of styles) for (const name of names) writeStyle(element, name);
      for (const [element, names] of attributes)
        for (const name of names) {
          const copy = drawnFor.get(element)!;
          if (name === "transform" && element instanceof SVGGraphicsElement) {
            const transform = shownTransform(element);
            if (transform === null) continue;
            // It already holds every other way the element is moved.
            copy.style.cssText += `;transform:${transform.replaceAll(" ", ",")}!important;transform-origin:0 0!important;transform-box:view-box!important;translate:none!important;rotate:none!important;scale:none!important;offset:none!important`;
            continue;
          }
          try {
            const shown = shownAttribute(element, name);
            if (shown === null) writeStyle(element, name);
            else copy.setAttribute(name, shown);
          } catch (error) {
            swallow("runtime.movingDrawing.attribute", error);
          }
        }
      return new XMLSerializer().serializeToString(drawn);
    },
    close: () => host.remove(),
  };
}
