import { transform } from "lightningcss";
import { defaultTreeAdapter, parse, serialize } from "parse5";
import type { Selector } from "lightningcss";
import type { DefaultTreeAdapterTypes } from "parse5";
import { layerHtml } from "../resolve/layers.ts";
import { parseComposition } from "../timeline/composition.ts";
import {
  declaredFonts,
  readTitle,
  titleAttributes,
} from "../timeline/titles.ts";
import { emptyTimelineSettings } from "../../shared/timeline/schema.ts";
import type { Fps } from "../../shared/timeline/schema.ts";
import { frameTime } from "../../shared/timeline/time.ts";

type Element = DefaultTreeAdapterTypes.Element;
export function foregroundId(
  element: Element,
  fps: Fps,
  fonts: ReadonlySet<string>,
): string | undefined {
  const attrs = Object.fromEntries(
    element.attrs.map(({ name, value }) => [name, value]),
  );
  if (
    element.tagName !== "div" ||
    attrs.class !== "clip" ||
    !attrs.id ||
    // Cutroom writes a title's line breaks as bare `<br>`; anything else is authored markup.
    !element.childNodes.every(
      (node) =>
        defaultTreeAdapter.isTextNode(node) ||
        (defaultTreeAdapter.isElementNode(node) &&
          node.tagName === "br" &&
          !node.attrs.length &&
          !node.childNodes.length),
    ) ||
    !element.childNodes.some(
      (node) => defaultTreeAdapter.isTextNode(node) && node.value.trim(),
    )
  )
    return;
  const read = readTitle(attrs, fps, fonts);
  if (!read || "reason" in read) return;
  const fields = new Set([
    "id",
    "class",
    "data-start",
    "data-duration",
    "data-track-index",
    "data-timeline-label",
    "data-hf-id",
  ]);
  for (const [name, value] of titleAttributes(read.title, fps)) {
    if ((attrs[name] ?? null) !== value) return;
    fields.add(name);
  }
  if (element.attrs.every(({ name }) => fields.has(name))) return attrs.id;
}

/** Attributes a clip keeps when it is captured alone. */
const KEPT_ATTRIBUTES = new Set(["id", "class", "data-composition-id"]);

/** Whether a selector matches the same elements once every other clip is removed. */
const matchesAlone = (selector: Selector) =>
  selector.every((part) => {
    switch (part.type) {
      case "universal":
      case "type":
      case "class":
      case "id":
        return true;
      case "attribute":
        return KEPT_ATTRIBUTES.has(part.name);
      case "combinator":
        return part.value === "descendant" || part.value === "child";
      default:
        return false;
    }
  });

/** Properties that draw with the picture beneath, or show a clip outside its own time. */
const REACHES_OUT = /^(mix-blend-mode|(-webkit-)?backdrop-filter|visibility)$/;

/** Only page styles that draw a clip the same with the other clips removed. The caller
 * also checks which declarations may affect the page and the source video. */
export function staticPageStyle(css: string, allowDynamicStyles = true) {
  let safe = true;
  try {
    transform({
      filename: "timeline.css",
      code: Buffer.from(css),
      visitor: {
        Declaration(declaration) {
          const { property } = declaration;
          const name =
            property === "unparsed"
              ? declaration.value.propertyId.property
              : property === "custom"
                ? declaration.value.name
                : property;
          if (REACHES_OUT.test(name)) safe = false;
          // Custom declarations can override the caption clock, and var() values
          // that read it are unparsed. Neither is safe to hold between word edges.
          if (
            !allowDynamicStyles &&
            (property === "custom" ||
              property === "unparsed" ||
              /^(animation|transition)(-|$)/.test(property))
          )
            safe = false;
        },
        Rule(rule) {
          if (rule.type === "font-face") return;
          if (
            rule.type !== "style" ||
            rule.value.rules?.length ||
            !rule.value.selectors.every(matchesAlone)
          )
            safe = false;
        },
      },
    });
  } catch {
    return false;
  }
  return safe;
}

/**
 * The timeline with only one clip on it, for capture over transparency. A `scripted` scene keeps
 * the library the timeline loads, which its scripts may use. Anything else captures faster
 * without it.
 */
export function foregroundDocument(
  html: string,
  id: string,
  duration: number,
  fps: Fps,
  scripted = false,
) {
  const document = parse(html);
  const children = (node: DefaultTreeAdapterTypes.ParentNode) =>
    node.childNodes.filter(defaultTreeAdapter.isElementNode);
  const page = children(document).find(({ tagName }) => tagName === "html")!;
  const head = children(page).find(({ tagName }) => tagName === "head")!;
  const body = children(page).find(({ tagName }) => tagName === "body")!;
  const root = children(body)[0]!;
  // Layer export leaves other clips in the DOM. Detach them before preparing the
  // alpha render so the producer has no source footage to load or extract.
  for (const element of children(root))
    if (!element.attrs.some(({ name, value }) => name === "id" && value === id))
      defaultTreeAdapter.detachNode(element);
  if (!scripted)
    for (const element of children(head))
      if (element.tagName === "script") defaultTreeAdapter.detachNode(element);
  // The browser draws whole frames wherever motion blur changes the picture.
  root.attrs = root.attrs.filter(
    ({ name }) => !name.startsWith("data-motion-blur"),
  );
  root.attrs.find(({ name }) => name === "data-duration")!.value = String(
    frameTime(duration, fps),
  );
  const parsed = parseComposition(serialize(document), emptyTimelineSettings());
  const clip = parsed.timeline.clips.find((clip) => clip.id === id);
  if (!clip) throw new Error(`Clip "${id}" could not be isolated for capture.`);
  return layerHtml(parsed, {
    track: clip.track,
    start: clip.start,
    end: clip.start + clip.duration,
    clips: [clip],
    flatten: false,
    handles: new Map(),
  });
}

/**
 * Whether a managed title is entering or leaving at each of its frames. Undefined for any other
 * element, and for a title whose font isn't one of the document's own `fonts`.
 */
export function titleChanges(
  element: Element,
  fps: Fps,
  fonts: ReadonlySet<string>,
) {
  if (!foregroundId(element, fps, fonts)) return;
  const attrs = Object.fromEntries(
    element.attrs.map(({ name, value }) => [name, value]),
  );
  const duration = Number(attrs["data-duration"]);
  const entrance = Number(attrs["data-title-in-duration"]);
  const exit = Number(attrs["data-title-out-duration"]);
  // The stylesheet shrinks an entrance and exit longer than the clip together.
  const fit = Math.min(1, duration / Math.max(entrance + exit, 0.001));
  const frame = fps.den / fps.num;
  const entering = Math.ceil((entrance * fit) / frame);
  const exiting = Math.floor((duration - exit * fit) / frame);
  return (index: number) => index <= entering || index >= exiting;
}

/**
 * A managed title's span and the times its picture changes, in composition seconds: each frame of
 * its entrance and exit. Between them it holds, so one captured frame covers the rest.
 */
export function titleMotion(html: string, id: string, fps: Fps) {
  const find = (
    node: DefaultTreeAdapterTypes.ParentNode,
  ): Element | undefined => {
    for (const child of node.childNodes) {
      if (!defaultTreeAdapter.isElementNode(child)) continue;
      if (child.attrs.some(({ name, value }) => name === "id" && value === id))
        return child;
      const found = find(child);
      if (found) return found;
    }
  };
  const element = find(parse(html));
  const changes =
    element && titleChanges(element, fps, new Set(declaredFonts(html)));
  if (!changes) return;
  const attrs = Object.fromEntries(
    element.attrs.map(({ name, value }) => [name, value]),
  );
  const start = Number(attrs["data-start"]);
  const duration = Number(attrs["data-duration"]);
  const frame = fps.den / fps.num;
  const edges = Array.from({ length: Math.round(duration / frame) }).flatMap(
    (_, index) => (changes(index) ? [start + index * frame] : []),
  );
  return { start, end: start + duration, edges };
}
