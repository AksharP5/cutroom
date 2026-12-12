import {
  VERSIONS_ATTRIBUTE,
  VERSION_INDEX_ATTRIBUTE,
} from "../timeline/versions";
import { transform, transformStyleAttribute } from "lightningcss";
import type { Declaration, Rule, SelectorComponent } from "lightningcss";
import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { Fps } from "../../shared/timeline/schema.ts";
import { emptyTimelineSettings } from "../../shared/timeline/schema.ts";
import { frameTime } from "../../shared/timeline/time.ts";
import { toSeconds } from "../../shared/timeline/apply.ts";
import { BACKGROUND_ATTRIBUTE } from "../../shared/timeline/background.ts";
import { EXPORT_FOLDER } from "../matte/export.ts";
import { GRADE_ATTRIBUTE, readGrade } from "../../shared/timeline/grade.ts";
import type { Grade } from "../../shared/timeline/grade.ts";
import { LOOK_ATTRIBUTE } from "../../shared/timeline/look.ts";
import {
  ADJUSTMENT_ATTRIBUTE,
  REGION_ATTRIBUTE,
  REGION_STYLE_ATTRIBUTE,
  elementSpan,
  regionStyle,
  regionZooms,
  zoomAt,
} from "../../shared/timeline/regionStyle.ts";
import {
  SCENE_ATTRIBUTE,
  parseComposition,
  trackStackingStyle,
} from "../timeline/composition.ts";
import {
  declaredFonts,
  titleStyle,
  TITLE_ATTRIBUTE,
} from "../timeline/titles.ts";
import { staticPageStyle } from "./foregroundTitle.ts";
import { readPosition } from "../timeline/position.ts";
import { readRegion } from "../timeline/regions.ts";
import { readClipStyle } from "../timeline/style.ts";
import {
  TRANSITION_STYLE_ATTRIBUTE,
  transitionStyle,
} from "../timeline/transitions.ts";
import { isGradedAdjustment } from "./adjustmentCapture.ts";
import { coversFrame, visibleRect, wholePixels } from "./directPlacement.ts";
import type {
  DirectPlan,
  DirectPlanRefusal,
  Placement,
  SourceLayer,
  SourceSegment,
} from "./directSchema.ts";

type Frames = DirectPlan["frames"];
type Element = DefaultTreeAdapterTypes.Element;

/** Why the export needs the browser, for the logs; never shown as an error. */
type Refusal = { reason: string };

/** Cutroom's starter page loads GSAP, which does nothing until a script uses it. */
export const LIBRARY_SCRIPTS = new Set(["assets/vendor/gsap.min.js"]);

/**
 * Declarations that may reach the page, body or composition root. A full-frame opaque video
 * covers whatever these paint, so only layout that could move or resize the video is pinned.
 * Custom properties are free too: they paint nothing, and a pinned property that reads one is
 * still checked.
 */
const FREE_PROPERTIES = new Set([
  "box-sizing",
  "color",
  "background",
  "background-color",
  "font",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  "line-height",
  "letter-spacing",
  "z-index",
]);
/**
 * Clips repeat a handful of inline styles, and a plan reads each clip's style several times, so
 * each distinct style is parsed once. A style that fails to parse throws every time.
 */
const parsedStyles = new Map<string, readonly Declaration[]>();
const PARSED_STYLES_KEPT = 4096;
export const declarationsOf = (css: string): readonly Declaration[] => {
  const kept = parsedStyles.get(css);
  if (kept) return kept;
  const found: Declaration[] = [];
  transformStyleAttribute({
    code: Buffer.from(css),
    visitor: {
      Declaration(declaration) {
        found.push(declaration);
      },
    },
  });
  if (parsedStyles.size >= PARSED_STYLES_KEPT) parsedStyles.clear();
  parsedStyles.set(css, Object.freeze(found));
  return found;
};
export const key = (declaration: Declaration) => JSON.stringify(declaration);
export const PINNED = new Set(
  declarationsOf(
    "margin:0;padding:0;width:100%;height:100%;overflow:hidden;position:relative;position:static",
  ).map(key),
);
/** The inline style Cutroom writes on a placed video, in any order. */
const VIDEO_REQUIRED = declarationsOf(
  "position:absolute;inset:0;width:100%;height:100%",
).map(key);
export const VIDEO_FITS = new Map(
  (["contain", "fill", "cover"] as const).map((fit) => [
    key(declarationsOf(`object-fit:${fit}`)[0]!),
    fit,
  ]),
);
/** The inline longhands Cutroom's inspector writes, which `readClipStyle` reads. */
const PLACEMENT_PROPERTIES = new Set([
  "opacity",
  "scale",
  "rotate",
  "clip-path",
]);

/** The Position offset, which the runtime draws as a `translate` of `data-x` less its baseline. */
const POSITION_ATTRIBUTES = [
  "data-x",
  "data-y",
  "data-hf-edit-base-x",
  "data-hf-edit-base-y",
];
/** Attributes a video clip may carry. Sound attributes are inert on a muted element. */
const VIDEO_ATTRIBUTES = new Set([
  "id",
  "src",
  "style",
  "muted",
  "data-start",
  "data-duration",
  "data-track-index",
  "data-media-start",
  "data-link",
  "data-label",
  "data-timeline-label",
  "data-has-audio",
  "data-volume",
  "data-fade-in",
  "data-fade-out",
  "data-cutroom-muted",
  // Script's bookkeeping: the transcript a piece was cut from, for a linked clip its lane, and
  // where a piece's settings began before its first words were cut.
  "data-cutroom-transcript",
  "data-cutroom-partner",
  "data-cutroom-lane",
  "data-cutroom-from",
  // The scene that placed it, which only names the position, scale, crop and enabled written.
  SCENE_ATTRIBUTE,
  VERSIONS_ATTRIBUTE,
  VERSION_INDEX_ATTRIBUTE,
  "data-hf-id",
  ...POSITION_ATTRIBUTES,
]);
/** Attributes Cutroom writes on a placed image. */
const IMAGE_ATTRIBUTES = new Set([
  "id",
  "class",
  "src",
  "style",
  "data-start",
  "data-duration",
  "data-track-index",
  "data-label",
  "data-timeline-label",
  "data-hf-id",
  ...POSITION_ATTRIBUTES,
]);
export const ROOT_ATTRIBUTES = new Set([
  "id",
  "class",
  "data-composition-id",
  "data-no-timeline",
  "data-width",
  "data-height",
  "data-duration",
  "data-fps",
  "data-hf-id",
  "data-fx-chain",
  "data-cutroom-main-gain",
]);

/** Elements that run code, or bring in styles or another document, wherever they sit. */
const ACTIVE_ELEMENTS = new Set([
  "script",
  "style",
  "link",
  "iframe",
  "frame",
  "object",
  "embed",
]);

/**
 * Why something inside the composition could change what any frame shows, or undefined. A script
 * or event handler can rewrite any clip, a nested stylesheet can restyle one, and a frame or
 * plugin draws a document of its own, so none of them may hide inside a clip.
 */
export function activeContent(root: Element): string | undefined {
  const inside = (element: Element): string | undefined => {
    if (ACTIVE_ELEMENTS.has(element.tagName)) return `a <${element.tagName}>`;
    const handler = element.attrs.find((entry) => /^on/i.test(entry.name));
    if (handler) return `an ${handler.name} handler`;
    for (const child of elements(element)) {
      const found = inside(child);
      if (found) return found;
    }
    return undefined;
  };
  for (const clip of elements(root)) {
    const found = inside(clip);
    if (found)
      return `${attribute(clip, "id") ?? "the composition"} has ${found}`;
  }
  return undefined;
}

export const attribute = (element: Element, name: string) =>
  element.attrs.find((entry) => entry.name === name)?.value;
export const elements = (node: DefaultTreeAdapterTypes.ParentNode) =>
  node.childNodes.filter(defaultTreeAdapter.isElementNode);
/** Script marks where a transcript's clip sat with an empty template, which draws nothing. */
export const scriptAnchor = (element: Element) =>
  element.tagName === "template" &&
  attribute(element, "data-cutroom-anchor") !== undefined &&
  !elements((element as DefaultTreeAdapterTypes.Template).content).length;

/** Whether a selector's subject could be this element. Unknown parts count as a match. */
function mayMatch(selector: SelectorComponent[], element: Element) {
  const combinator = selector.findLastIndex(
    (component) => component.type === "combinator",
  );
  const subject = selector.slice(combinator + 1);
  const classes = new Set((attribute(element, "class") ?? "").split(/\s+/));
  return subject.every((component) => {
    switch (component.type) {
      case "type":
        return component.name === element.tagName;
      case "class":
        return classes.has(component.name);
      case "id":
        return component.name === attribute(element, "id");
      case "attribute":
        return attribute(element, component.name) !== undefined;
      default:
        return true;
    }
  });
}

/**
 * Stacking from Cutroom's track layer: z-index by `data-track-index`, unless anything else sets
 * one; and the background declarations that may reach the page, body or composition root.
 */
export type Stacking = {
  trackZ: Map<string, number>;
  authored: boolean;
  backgrounds: { element: Element; declaration: Declaration }[];
};

/** The one `data-track-index` value a track-layer rule selects, found inside its `:where()`. */
function trackOf(selectors: SelectorComponent[][]) {
  const found: string[] = [];
  const walk = (components: SelectorComponent[]) => {
    for (const component of components) {
      if (
        component.type === "attribute" &&
        component.name === "data-track-index" &&
        component.operation?.operator === "equal"
      )
        found.push(component.operation.value);
      if ("selectors" in component && Array.isArray(component.selectors))
        for (const nested of component.selectors)
          walk(Array.isArray(nested) ? nested : [nested]);
    }
  };
  if (selectors.length === 1) walk(selectors[0]!);
  return found.length === 1 ? found[0] : undefined;
}

export function checkStylesheet(
  css: string,
  protectedElements: { element: Element; clip: boolean }[],
  stacking: Stacking,
  pinned: ReadonlySet<string> = PINNED,
  managedAnimations = false,
): string | undefined {
  let refusal: string | undefined;
  const visit = (rules: Rule[], tracks: boolean) => {
    for (const rule of rules) {
      if (refusal) return;
      switch (rule.type) {
        case "media":
        case "supports":
          visit(rule.value.rules ?? [], tracks);
          continue;
        case "layer-block":
          visit(
            rule.value.rules,
            tracks || rule.value.name?.join(".") === "cutroom-tracks",
          );
          continue;
        case "layer-statement":
        case "font-face":
          continue;
        case "keyframes":
          if (
            managedAnimations &&
            /^cutroom-(zoom|fade|dissolve|dip)-/.test(rule.value.name.value)
          )
            refusal = "a stylesheet overrides a Cutroom animation";
          continue;
        case "style":
          break;
        default:
          refusal = `a stylesheet has an @${rule.type} rule`;
          return;
      }
      const { selectors } = rule.value;
      const declarations = rule.value.declarations?.declarations ?? [];
      if (rule.value.declarations?.importantDeclarations?.length) {
        refusal = "a stylesheet uses !important";
        return;
      }
      for (const declaration of declarations) {
        if (declaration.property !== "z-index") continue;
        const track = tracks ? trackOf(selectors) : undefined;
        if (track !== undefined && declaration.value.type === "integer")
          stacking.trackZ.set(track, declaration.value.value);
        else stacking.authored = true;
      }
      for (const { element, clip } of protectedElements) {
        const matching = selectors.filter((selector) =>
          mayMatch(selector, element),
        );
        if (!matching.length) continue;
        if (
          matching.some((selector) =>
            selector.some((component) => component.type === "pseudo-element"),
          )
        ) {
          refusal = `a stylesheet draws a pseudo-element on <${element.tagName}>`;
          return;
        }
        for (const declaration of declarations) {
          const allowed = clip
            ? declaration.property === "box-sizing" ||
              declaration.property === "z-index"
            : FREE_PROPERTIES.has(declaration.property) ||
              (declaration.property === "custom" &&
                declaration.value.name.startsWith("--")) ||
              pinned.has(key(declaration));
          if (!allowed) {
            refusal = `a stylesheet sets ${declaration.property} on <${element.tagName}>`;
            return;
          }
          if (
            declaration.property === "background" ||
            declaration.property === "background-color"
          )
            stacking.backgrounds.push({ element, declaration });
        }
      }
      visit(rule.value.rules ?? [], tracks);
    }
  };
  transform({
    filename: "composition.css",
    code: Buffer.from(css),
    visitor: {
      StyleSheet(sheet) {
        visit(sheet.rules, false);
      },
    },
  });
  return refusal;
}

export const seconds = (value: string | undefined) => {
  if (value === undefined || !/^\s*\d+(\.\d+)?\s*$/.test(value)) return null;
  return Number(value);
};

const TRANSITION_ATTRIBUTE =
  /^data-transition-(in|out)(-duration|-align|-under)?$/;

/** Accept the generated region sheet only when its inputs still match the saved document. */
export function regionFrames(
  html: string,
  css: string,
  root: Element,
  fps: Fps,
  width: number,
  height: number,
) {
  const ids = new Set<string>();
  const uniqueIds = (element: Element): boolean => {
    const id = attribute(element, "id");
    if (id && ids.has(id)) return false;
    if (id) ids.add(id);
    return elements(element).every(uniqueIds);
  };
  if (!uniqueIds(root)) return null;
  try {
    const parsed = parseComposition(html, emptyTimelineSettings());
    // The saved sheet leaves out regions on hidden tracks. The document marks a visual clip on a
    // hidden track, and only those, with `data-cutroom-track-hidden`.
    const hidden = new Set(
      parsed.timeline.clips.flatMap((clip) =>
        parsed.elements.get(clip.id)?.attrs["data-cutroom-track-hidden"] !==
        undefined
          ? [clip.track]
          : [],
      ),
    );
    const timeline = {
      ...parsed.timeline,
      tracks: parsed.timeline.tracks.map((track) =>
        hidden.has(track.index) ? { ...track, enabled: false } : track,
      ),
    };
    if (timeline.fps.num * fps.den !== fps.num * timeline.fps.den) return null;
    const size = { width, height };
    if (regionStyle(timeline, size)?.css !== css) return null;
    const spans = timeline.clips.flatMap(
      ({ id, label, enabled, track, start, duration, region }) =>
        enabled && !hidden.has(track) && region
          ? [
              {
                start,
                end: start + duration,
                zoom: region.effect === "zoom",
                reason:
                  region.effect === "blur"
                    ? `Blur on "${label ?? id}" reads underlying footage`
                    : `${region.effect === "highlight" ? "Highlight" : "Zoom"} on "${label ?? id}" affects underlying footage`,
              },
            ]
          : [],
    );
    const zooms = new Map(
      [...regionZooms(timeline, size)].map(([clip, zoom]) => [
        clip.id,
        { zoom, start: elementSpan(clip).start },
      ]),
    );
    /** Where a zoom puts the picture of clip `id` at `frame`, as the runtime runs it from its element's start. */
    const zoomed = (id: string, frame: number) => {
      const found = zooms.get(id);
      return found
        ? zoomAt(
            found.zoom,
            Math.max(0, frameTime(frame, fps) - toSeconds(found.start, fps)),
            fps,
            size,
          )
        : undefined;
    };
    return { spans, zoomed };
  } catch {
    return null;
  }
}

/** The empty markup Cutroom writes for a colour-only adjustment, the timeline's look included. */
const ADJUSTMENT_ATTRIBUTES = new Set([
  "id",
  "class",
  "data-start",
  "data-duration",
  "data-track-index",
  "data-timeline-label",
  "data-hf-id",
  ADJUSTMENT_ATTRIBUTE,
  GRADE_ATTRIBUTE,
  LOOK_ATTRIBUTE,
]);

/**
 * Plans the frames FFmpeg can draw directly from source, including colour-only adjustments on
 * a composite this planner already knows how to draw. Anything this cannot prove the browser would draw
 * the same way returns a reason instead, and the export uses frame capture.
 */
export function planDirectExport(
  html: string,
  fps: Fps,
  range: Frames | null,
  libraries?: ReadonlySet<string>,
  /** Why a scene needs the whole frame, by host id. */
  scenes?: ReadonlyMap<string, string>,
): DirectPlan | DirectPlanRefusal {
  const document = parse(html);
  const page = elements(document).find((element) => element.tagName === "html");
  const head =
    page && elements(page).find((element) => element.tagName === "head");
  const body =
    page && elements(page).find((element) => element.tagName === "body");
  if (!page || !head || !body)
    return { reason: "the page has no head or body" };
  const toFrame = (time: number) => (time * fps.num) / fps.den;
  /** A boundary the runtime draws from: within a thousandth of a frame counts as on it. */
  const frameAt = (time: number) => {
    const frame = toFrame(time);
    return Math.abs(frame - Math.round(frame)) < 1e-3
      ? Math.round(frame)
      : null;
  };

  const strayText = (node: DefaultTreeAdapterTypes.ParentNode) =>
    node.childNodes.some(
      (child) =>
        defaultTreeAdapter.isTextNode(child) && child.value.trim() !== "",
    );
  const roots = elements(body);
  const root = roots[0];
  if (
    roots.length !== 1 ||
    !root ||
    attribute(root, "data-composition-id") === undefined
  )
    return { reason: "the body holds more than the composition" };
  if (strayText(body) || strayText(root))
    return { reason: "the composition has text outside a clip" };
  const active = activeContent(root);
  if (active) return { reason: active };
  for (const element of [page, body])
    if (element.attrs.some((entry) => entry.name !== "lang"))
      return { reason: `<${element.tagName}> has attributes` };
  const unknownRootAttribute = root.attrs.find(
    (entry) => !ROOT_ATTRIBUTES.has(entry.name),
  );
  if (unknownRootAttribute)
    return { reason: `the composition has ${unknownRootAttribute.name}` };
  const width = Number(attribute(root, "data-width"));
  const height = Number(attribute(root, "data-height"));
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width % 2 ||
    height % 2
  )
    return { reason: "the composition size is not an even number of pixels" };

  const styles: string[] = [];
  let transitions = false;
  let regions = false;
  const effects: (Frames & Refusal)[] = [];
  const zoomSpans: (Frames & Refusal)[] = [];
  let zoomed:
    | ((id: string, frame: number) => ReturnType<typeof zoomAt> | undefined)
    | undefined;
  // Titles, captions and scenes each draw on their own transparent layer over the footage.
  const overlayClips = new Set(
    elements(root).filter(
      (element) =>
        attribute(element, TITLE_ATTRIBUTE) !== undefined ||
        attribute(element, "data-composition-src") !== undefined ||
        attribute(element, "data-composition-id") !== undefined,
    ),
  );
  const titleSheet = overlayClips.size
    ? titleStyle([], declaredFonts(html))
    : undefined;
  const trackLayer =
    "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>";
  const trackSheet =
    titleSheet &&
    trackStackingStyle(
      attribute(root, "data-composition-id")!,
      elements(root).flatMap((element) => {
        const track = Number(attribute(element, "data-track-index"));
        return element.tagName !== "audio" && Number.isInteger(track)
          ? [track]
          : [];
      }),
    );
  let foregroundRefusal: string | undefined;
  for (const element of elements(head)) {
    if (element.tagName === "meta" || element.tagName === "title") continue;
    if (element.tagName === "style") {
      const css = element.childNodes
        .filter(defaultTreeAdapter.isTextNode)
        .map((node) => node.value)
        .join("")
        .trim();
      const marker = element.attrs[0];
      if (element.attrs.length === 1 && marker) {
        if (
          marker.name === TRANSITION_STYLE_ATTRIBUTE &&
          `<style ${marker.name}="${marker.value}">\n${css}\n</style>` ===
            transitionStyle()
        ) {
          transitions = true;
          continue;
        }
        if (marker.name === REGION_STYLE_ATTRIBUTE && marker.value === "1") {
          const sheet = regionFrames(html, css, root, fps, width, height);
          if (sheet) {
            regions = true;
            for (const span of sheet.spans)
              (span.zoom ? zoomSpans : effects).push(span);
            zoomed = sheet.zoomed;
            continue;
          }
        }
      }
      if (titleSheet) {
        const attrs = element.attrs
          .map(({ name, value }) =>
            value ? ` ${name}="${value}"` : ` ${name}`,
          )
          .join("");
        const sheet = `<style${attrs}>${element.childNodes
          .filter(defaultTreeAdapter.isTextNode)
          .map(({ value }) => value)
          .join("")}</style>`;
        if (
          sheet !== titleSheet &&
          sheet !== trackLayer &&
          sheet !== trackSheet &&
          !staticPageStyle(css)
        )
          foregroundRefusal =
            "authored CSS can change how the title and footage draw together";
      }
      styles.push(css);
      continue;
    }
    if (element.tagName === "script") {
      const src = attribute(element, "src");
      if (
        src &&
        libraries?.has(src) &&
        !element.childNodes.length &&
        element.attrs.length === 1
      )
        continue;
      if (src)
        return { reason: `The timeline loads an authored script at "${src}"` };
    }
    return { reason: `the head has a <${element.tagName}>` };
  }

  type Clip = { element: Element; start: number; end: number };
  type PictureLayer = SourceLayer & { clip: Clip };
  const visual: Clip[] = [];
  const dissolves: (Frames &
    Refusal & { element: Element; edge: "in" | "out" })[] = [];
  const adjustments: (Frames & { track: number; grade: Grade })[] = [];
  const pictures: Element[] = [];
  const cutouts = new Set<Element>();
  const colorGroups = new Map<string, string | undefined>();
  const ids = new Set([attribute(root, "id")]);
  const stacking: Stacking = {
    trackZ: new Map(),
    authored: false,
    backgrounds: [],
  };
  let end = 0;
  for (const element of elements(root)) {
    if (scriptAnchor(element)) continue;
    const id = attribute(element, "id");
    const hidden = attribute(element, "data-hidden") !== undefined;
    if (titleSheet) {
      if (id && ids.has(id))
        foregroundRefusal = `"${id}" appears more than once`;
      if (id) ids.add(id);
    }
    if (
      element.tagName === "audio" &&
      (attribute(element, "style") !== undefined ||
        attribute(element, "controls") !== undefined)
    )
      foregroundRefusal = `"${id ?? "Audio"}" can draw on the timeline`;
    if (element.tagName === "hf-audio-group" && element.childNodes.length === 0)
      continue;
    if (
      element.tagName === "hf-color-group" &&
      element.childNodes.length === 0
    ) {
      if (id) colorGroups.set(id, attribute(element, GRADE_ATTRIBUTE));
      continue;
    }
    if (hidden) continue;
    const start = seconds(attribute(element, "data-start"));
    const duration = seconds(attribute(element, "data-duration"));
    if (start === null || duration === null)
      return {
        reason: `${attribute(element, "id") ?? element.tagName} has no fixed start and duration`,
      };
    const first = frameAt(start);
    const last = frameAt(start + duration);
    if (first === null || last === null)
      return {
        reason: `${attribute(element, "id") ?? element.tagName} starts or ends between frames`,
      };
    end = Math.max(end, last);
    if (element.tagName === "audio") continue;
    if (element.tagName === "video" || element.tagName === "img")
      pictures.push(element);
    if (
      element.tagName === "video" &&
      attribute(element, BACKGROUND_ATTRIBUTE) !== undefined &&
      attribute(element, "src")?.startsWith(`${EXPORT_FOLDER}/`)
    )
      cutouts.add(element);
    const layer = attribute(element, ADJUSTMENT_ATTRIBUTE) !== undefined;
    const adjustment = isGradedAdjustment(element);
    const region = attribute(element, REGION_ATTRIBUTE);
    // A zoom layer draws nothing itself: the accepted region sheet moves the pictures below it.
    if (
      layer &&
      !adjustment &&
      (region === undefined ||
        (regions && readRegion(region, fps)?.effect === "zoom"))
    )
      continue;
    if (adjustment) {
      const grade = readGrade(attribute(element, GRADE_ATTRIBUTE));
      const track = Number(attribute(element, "data-track-index"));
      if (
        "restriction" in grade ||
        !Number.isInteger(track) ||
        element.tagName !== "div" ||
        element.childNodes.some(
          (node) => !("value" in node) || node.value.trim(),
        ) ||
        element.attrs.some(({ name }) => !ADJUSTMENT_ATTRIBUTES.has(name))
      ) {
        effects.push({
          start: first,
          end: last,
          reason: `Adjustment "${id ?? "unnamed"}" affects underlying footage`,
        });
      } else if (grade.grade) {
        pictures.push(element);
        adjustments.push({
          start: first,
          end: last,
          track,
          grade: grade.grade,
        });
      }
      continue;
    }
    visual.push({ element, start: first, end: last });
    if (transitions) {
      for (const edge of ["in", "out"] as const) {
        const kind = attribute(element, `data-transition-${edge}`);
        if (kind !== "dissolve" && kind !== "dip") continue;
        if (
          kind === "dissolve" &&
          attribute(element, `data-transition-${edge}-under`) !== undefined
        )
          continue;
        const length = seconds(
          attribute(element, `data-transition-${edge}-duration`),
        );
        // CSS starts the outgoing animation at the element's end minus its duration.
        // If the attribute is not on Cutroom's frame grid, let the browser draw this clip.
        const count = length === null ? null : frameAt(length);
        const reason = `The ${kind} on "${id ?? "a clip"}" needs the whole frame`;
        if (count === null || count > last - first)
          effects.push({ start: first, end: last, reason });
        else if (count > 0) {
          const span =
            edge === "in"
              ? { start: first, end: first + count, reason }
              : { start: last - count, end: last, reason };
          if (kind === "dissolve") dissolves.push({ ...span, element, edge });
          else effects.push(span);
        }
      }
    }
    try {
      if (
        declarationsOf(attribute(element, "style") ?? "").some(
          (declaration) => declaration.property === "z-index",
        )
      )
        stacking.authored = true;
    } catch {
      stacking.authored = true;
    }
  }
  for (const video of pictures)
    if (
      video.tagName === "video" &&
      attribute(video, "muted") === undefined &&
      attribute(video, "data-has-audio") !== "false"
    )
      return { reason: `${attribute(video, "id")} plays its own sound` };

  const declared = seconds(attribute(root, "data-duration"));
  if (declared === null)
    return { reason: "the composition has no fixed length" };
  const durationFrames =
    declared > 0 ? Math.ceil(toFrame(declared) - 1e-3) : end;
  const frames = range ?? { start: 0, end: durationFrames };
  if (frames.end > durationFrames || frames.start >= frames.end)
    return { reason: "the range is outside the composition" };

  const protectedElements = [
    { element: page, clip: false },
    { element: body, clip: false },
    { element: root, clip: false },
    ...pictures.map((element) => ({ element, clip: true })),
  ];
  for (const css of styles) {
    try {
      const refusal = checkStylesheet(
        css,
        protectedElements,
        stacking,
        PINNED,
        regions || transitions,
      );
      if (refusal) return { reason: refusal };
    } catch {
      return { reason: "The timeline has a stylesheet Cutroom could not read" };
    }
  }

  const colour = pageColour(stacking.backgrounds, { page, body });
  // Clips paint by their track layer's z-index, then in document order. Any other z-index
  // could reorder them, so frames with more than one clip then go to the browser.
  const level = (clip: Clip) =>
    stacking.trackZ.get(attribute(clip.element, "data-track-index") ?? "") ?? 0;
  const topmost = (clips: Clip[]) =>
    clips.reduce<Clip | undefined>(
      (above, clip) => (above && level(above) > level(clip) ? above : clip),
      undefined,
    );
  const boundaries = [
    ...new Set([
      frames.start,
      frames.end,
      ...visual
        .flatMap((clip) => [clip.start, clip.end])
        .filter((at) => at > frames.start && at < frames.end),
      ...[...effects, ...zoomSpans, ...adjustments, ...dissolves]
        .flatMap(({ start, end }) => [start, end])
        .filter((at) => at > frames.start && at < frames.end),
    ]),
  ].sort((a, b) => a - b);
  const box = { left: 0, top: 0, right: width, bottom: height, width, height };
  const segments: DirectPlan["segments"] = [];
  let reason: string | undefined;
  for (const [index, start] of boundaries.slice(0, -1).entries()) {
    const end = boundaries[index + 1]!;
    const showing = visual.filter(
      (clip) => clip.start <= start && start < clip.end,
    );
    const top = topmost(showing);
    const activeAdjustments = adjustments.filter(
      (layer) => layer.start <= start && start < layer.end,
    );
    // A cutout can sit on either side of a title. At the bottom it shows the page colour.
    const stacked = showing.toSorted((a, b) => level(a) - level(b));
    const below = stacked.findLastIndex(
      ({ element }, index) =>
        !overlayClips.has(element) && (index === 0 || !cutouts.has(element)),
    );
    const foregrounds = stacked.slice(below + 1);
    const underneath = stacked[below];
    const overlayTracks = foregrounds.map(({ element }) =>
      Number(attribute(element, "data-track-index")),
    );
    const track = Number(top && attribute(top.element, "data-track-index"));
    const underneathTrack = Number(
      underneath && attribute(underneath.element, "data-track-index"),
    );
    const effect = effects.find(
      (span) => span.start <= start && start < span.end,
    );
    const fading = dissolves.filter(
      (span) => span.start <= start && start < span.end,
    );
    const place = (clip: Clip) => {
      const cutout = cutouts.has(clip.element);
      if (cutout) {
        const fade = fading.find((span) => span.element === clip.element);
        if (fade) return fade;
      }
      const placed = placedClip(
        {
          ...clip.element,
          attrs: clip.element.attrs.filter(
            ({ name }) =>
              !(regions && name === REGION_ATTRIBUTE) &&
              !(transitions && TRANSITION_ATTRIBUTE.test(name)),
          ),
        },
        { width, height, beneath: null },
        colorGroups,
        cutout,
      );
      if ("reason" in placed) return placed;
      return {
        src: attribute(clip.element, "src")!,
        mediaStart: seconds(
          attribute(clip.element, "data-media-start") ?? "0",
        )!,
        ...placed,
      };
    };
    // A zoom punches into the full-frame video it magnifies, on either side of a dissolve. A
    // zoomed still, placed clip or title goes to the browser.
    const zooming = zoomSpans.find(
      (span) => span.start <= start && start < span.end,
    );
    const zoomRuns = (clip: Clip) => {
      const id = attribute(clip.element, "id");
      const runs: NonNullable<SourceSegment["zoom"]> = [];
      for (let frame = start; frame < end; frame++) {
        const at = (id && zoomed?.(id, frame)) || { scale: 1, x: 0, y: 0 };
        // Far below a pixel, so a hold is one run however its keyframes round.
        const scale = Number(at.scale.toFixed(6));
        const x = Number(at.x.toFixed(4)) + 0;
        const y = Number(at.y.toFixed(4)) + 0;
        const last = runs.at(-1);
        if (last?.scale === scale && last.x === x && last.y === y)
          last.end = frame + 1;
        else runs.push({ start: frame, end: frame + 1, scale, x, y });
      }
      return runs.some(({ scale, x, y }) => scale !== 1 || x || y)
        ? runs
        : undefined;
    };
    const named = (clip: Clip) =>
      attribute(clip.element, "data-timeline-label") ??
      attribute(clip.element, "id") ??
      clip.element.tagName;
    /**
     * The pictures that show, bottom-up: from the highest down to the first that hides everything
     * beneath it, or over the page colour when none does. A fading picture hides nothing, and nor
     * does a still until the server reads its size. Several pictures draw together only unrotated
     * and opaque, with at most one fading over the ones beneath it, which a colour adjustment
     * grades together.
     */
    const pictureStack = (clips: Clip[]): PictureLayer[] | Refusal => {
      const layers: PictureLayer[] = [];
      let covered = false;
      for (const clip of clips.toReversed()) {
        if (layers.length === 4)
          return { reason: "More than four pictures show at once" };
        const drawn = place(clip);
        if ("reason" in drawn) return drawn;
        const zoom = zooming && zoomRuns(clip);
        if (zoom && (drawn.placement || drawn.still))
          return { reason: `The zoom on "${named(clip)}" needs the browser` };
        const fades = fading.filter((span) => span.element === clip.element);
        // Its dissolves in and out overlap, and the browser runs whichever comes last.
        if (fades.length > 1) return fades[0]!;
        const [fade] = fades;
        layers.unshift({
          clip,
          ...drawn,
          ...(zoom && { zoom }),
          ...(fade && {
            dissolve: {
              start: fade.start,
              frames: fade.end - fade.start,
              edge: fade.edge,
            },
          }),
        });
        const { placement } = drawn;
        covered =
          !fade &&
          !drawn.cutout &&
          !drawn.still &&
          (!placement ||
            coversFrame(
              placement,
              visibleRect(box, placement.crop, box)!,
              box,
            ));
        if (covered) break;
      }
      const [bottom] = layers;
      if (!bottom) return { reason: "No clip covers the frame" };
      const id = (layer: PictureLayer) =>
        attribute(layer.clip.element, "id") ?? "a clip";
      const faded = layers.filter((layer) => layer.dissolve);
      // A dissolve needs a picture beneath it to blend with.
      if (faded.length > 1 || bottom.dissolve)
        return fading.find((span) => span.element === faded[0]!.clip.element)!;
      if (layers.length > 1)
        for (const layer of layers) {
          if (layer.placement?.rotation)
            return { reason: `${id(layer)} is rotated over another picture` };
          if ((layer.placement?.opacity ?? 1) < 1)
            return { reason: `${id(layer)} shows what lies beneath it` };
        }
      if (!covered) {
        if (!colour && !bottom.still)
          return { reason: `${id(bottom)} shows what lies beneath it` };
        bottom.placement = { ...bottom.placement!, beneath: colour };
      }
      if (activeAdjustments.length && layers.length > 1) {
        const tracks = layers.map(({ clip }) =>
          Number(attribute(clip.element, "data-track-index")),
        );
        if (!tracks.every(Number.isInteger))
          return { reason: "A colour adjustment has authored layer order" };
        if (
          activeAdjustments.some(
            (layer) => layer.track > tracks[0]! && layer.track < tracks.at(-1)!,
          )
        )
          return { reason: "A colour adjustment lies between pictures" };
        if (!covered && faded.length)
          return {
            reason:
              "A colour adjustment grades a dissolve over the page colour",
          };
      }
      return layers;
    };
    let overlays: SourceSegment["overlays"];
    let drawn: PictureLayer[] | Refusal;
    if (effect) drawn = effect;
    else if (
      activeAdjustments.length > 0 &&
      (!Number.isInteger(track) || stacking.authored)
    )
      drawn = { reason: "A colour adjustment has authored layer order" };
    else if (!top) drawn = { reason: "No clip covers the frame" };
    else if (showing.length > 1 && stacking.authored)
      drawn = {
        reason: `${showing.map(({ element }) => `"${attribute(element, "id") ?? element.tagName}"`).join(", ")} have authored layer order`,
      };
    // An overlay under an opaque full-frame clip is hidden, like any other lower clip.
    else if (foregrounds.length) {
      // An overlay captured alone over transparency can't blend with the footage beneath it.
      const blends = (element: Element): boolean =>
        /mix-blend-mode|backdrop-filter/.test(
          attribute(element, "style") ?? "",
        ) || elements(element).some(blends);
      const refusal = (element: Element) =>
        scenes?.get(attribute(element, "id") ?? "") ??
        (blends(element) ? "it blends with the picture beneath it" : undefined);
      const backdrop = foregrounds.find(({ element }) => refusal(element));
      const label = named(backdrop ?? foregrounds.at(-1)!);
      const base = pictureStack(stacked.slice(0, below + 1));
      const lowest = Math.min(...overlayTracks);
      const unsupported =
        foregroundRefusal ??
        (backdrop && refusal(backdrop.element)) ??
        (foregrounds.some(({ element }) => !attribute(element, "id"))
          ? "it has no id"
          : undefined) ??
        (!("reason" in base) && base.some((layer) => layer.still)
          ? "it sits over a still"
          : undefined) ??
        (activeAdjustments.length &&
        ![underneathTrack, ...overlayTracks].every(Number.isInteger)
          ? "a colour adjustment has authored layer order"
          : undefined) ??
        (activeAdjustments.some(
          (layer) => layer.track > lowest && layer.track < track,
        )
          ? "a colour adjustment lies between overlays"
          : undefined);
      const blended =
        !("reason" in base) &&
        fading.find(({ element }) =>
          base.some((layer) => layer.clip.element === element),
        );
      if ("reason" in base) drawn = base;
      else if (blended) drawn = blended;
      else if (unsupported)
        drawn = {
          reason: `"${label}" needs the whole frame because ${unsupported}`,
        };
      else {
        drawn = base;
        overlays = [];
        let pictures = base.length;
        for (const clip of foregrounds) {
          const { element } = clip;
          if (!cutouts.has(element)) {
            overlays.push(attribute(element, "id")!);
            continue;
          }
          const cutout = place(clip);
          if ("reason" in cutout) {
            drawn = cutout;
            break;
          }
          if (++pictures > 4) {
            drawn = { reason: "More than four pictures show at once" };
            break;
          }
          overlays.push({
            ...cutout,
            cutout: true,
            clipStart: clip.start,
          });
        }
      }
    } else drawn = pictureStack(stacked);
    // Names the zoomed overlay the browser must draw, since another zoom may cover the frame too.
    const unzoomable =
      zooming && overlays && foregrounds.find((clip) => zoomRuns(clip));
    if (unzoomable)
      drawn = {
        reason: `The zoom on "${named(unzoomable)}" needs the browser`,
      };
    const previous = segments.at(-1);
    if ("reason" in drawn) {
      reason ??= drawn.reason;
      if (previous?.kind === "capture" && previous.reason === drawn.reason)
        previous.end = end;
      else segments.push({ kind: "capture", start, end, reason: drawn.reason });
      continue;
    }
    const { clip: picture, ...layer } = drawn.at(-1)!;
    const under = drawn
      .slice(0, -1)
      .map(({ clip, ...layer }) => ({ ...layer, clipStart: clip.start }));
    // A fully covering picture hides every lower grade, so the grades between it and the title,
    // or above it when there is none, see only that picture. Grades above a title see both.
    const gradesBetween = (floor: number, ceiling: number) => {
      const byTrack = new Map<number, Grade>();
      for (const layer of activeAdjustments)
        if (layer.track > floor && layer.track < ceiling)
          byTrack.set(layer.track, layer.grade);
      return [...byTrack].sort(([a], [b]) => a - b).map(([, grade]) => grade);
    };
    const pictureTrack = overlays ? underneathTrack : track;
    const grades = gradesBetween(
      pictureTrack,
      overlays ? Math.min(...overlayTracks) : Infinity,
    );
    const overTitle = overlays ? gradesBetween(track, Infinity) : [];
    segments.push({
      kind: "source",
      start,
      end,
      ...layer,
      ...(picture.start !== start && { clipStart: picture.start }),
      ...(under.length && { under }),
      ...(overlays && { overlays }),
      ...(grades.length && { adjustments: grades }),
      ...(overTitle.length && { overTitle }),
    });
  }
  if (!segments.some((segment) => segment.kind === "source"))
    return {
      reason: reason ?? "No frame shows a plain video",
      captures: segments.filter((segment) => segment.kind === "capture"),
    };
  return { width, height, durationFrames, frames, segments };
}

/** A `background` or `background-color` that paints one opaque colour, as `#rrggbb`. */
function solidColour(declaration: Declaration) {
  const colour =
    declaration.property === "background-color"
      ? declaration.value
      : declaration.property === "background" &&
          declaration.value.length === 1 &&
          declaration.value[0]!.image.type === "none"
        ? declaration.value[0]!.color
        : undefined;
  if (typeof colour !== "object" || colour.type !== "rgb" || colour.alpha !== 1)
    return null;
  return `#${[colour.r, colour.g, colour.b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The colour the browser paints beneath every clip. Only known when the page or body sets one,
 * since the canvas takes it from them, and every background that may reach the page, body or
 * composition root is that same opaque colour.
 */
export function pageColour(
  found: Stacking["backgrounds"],
  { page, body }: { page: Element; body: Element },
) {
  if (!found.some(({ element }) => element === page || element === body))
    return null;
  const colours = new Set(
    found.map(({ declaration }) => solidColour(declaration)),
  );
  const [colour] = colours;
  return colours.size === 1 && colour ? colour : null;
}

/**
 * A video or image clip as Cutroom places it: a box filling the frame, plus the inspector's
 * Position, Scale, Rotation, Crop and Opacity. A video drawn as a plain copy carries
 * no placement. Whether it covers what lies beneath is the caller's to judge: a still's coverage
 * depends on its size, which the server reads before export.
 */
export function placedClip(
  element: Element,
  frame: { width: number; height: number; beneath: string | null },
  /** The grade of each `<hf-color-group>` in the composition, by id. */
  colorGroups: ReadonlyMap<string, string | undefined>,
  cutout = false,
): Pick<SourceSegment, "still" | "placement" | "grade" | "cutout"> | Refusal {
  const id = attribute(element, "id") ?? "a clip";
  const image = element.tagName === "img";
  if (element.tagName !== "video" && !image)
    return { reason: `${id} is not a video or image` };
  const allowed = image ? IMAGE_ATTRIBUTES : VIDEO_ATTRIBUTES;
  const extra = element.attrs.find(
    (entry) =>
      !allowed.has(entry.name) &&
      !(cutout && entry.name === BACKGROUND_ATTRIBUTE) &&
      entry.name !== GRADE_ATTRIBUTE &&
      !(entry.name === "data-color-group" && colorGroups.has(entry.value)),
  );
  if (extra) return { reason: `${id} has ${extra.name}` };
  // FFmpeg draws the grade as a 3D LUT baked from the same stages the runtime's shader runs.
  const group = attribute(element, "data-color-group");
  const read = readGrade(
    attribute(element, GRADE_ATTRIBUTE) ??
      (group === undefined ? undefined : colorGroups.get(group)),
  );
  if ("restriction" in read)
    return { reason: `${id} has a grade Cutroom cannot bake` };
  const grade = read.grade ? { grade: read.grade } : {};
  if (image && attribute(element, "class") !== "clip")
    return { reason: `${id} has a class of its own` };
  if (elements(element).length) return { reason: `${id} has child elements` };
  const src = attribute(element, "src");
  // The worker checks the path against the project; remote and query URLs go to the browser.
  if (!src || /^[a-z][a-z0-9+.-]*:|^\/\/|[?#]/i.test(src))
    return { reason: `${id} is not a file in the project` };
  if (seconds(attribute(element, "data-media-start") ?? "0") === null)
    return { reason: `${id} has an unreadable media start` };
  let declarations: readonly Declaration[];
  try {
    declarations = declarationsOf(attribute(element, "style") ?? "");
  } catch {
    return { reason: `${id} has an unreadable style` };
  }
  const keys = declarations.map(key);
  if (
    !VIDEO_REQUIRED.every((declaration) => keys.includes(declaration)) ||
    declarations.some(
      (declaration, index) =>
        !VIDEO_REQUIRED.includes(keys[index]!) &&
        !VIDEO_FITS.has(keys[index]!) &&
        !PLACEMENT_PROPERTIES.has(declaration.property),
    )
  )
    return { reason: `${id} is not placed in a box filling the frame` };
  const style = readClipStyle(attribute(element, "style"));
  if (style.restriction)
    return { reason: `${id} has a transform the inspector does not write` };
  if (
    style.opacity === null &&
    declarations.some((declaration) => declaration.property === "opacity")
  )
    return { reason: `${id} has an opacity Cutroom cannot read` };
  const attrs = Object.fromEntries(
    element.attrs.map((entry) => [entry.name, entry.value]),
  );
  const based = (axis: "x" | "y") =>
    attrs[`data-${axis}`] === undefined ||
    attrs[`data-hf-edit-base-${axis}`] !== undefined;
  if (!based("x") || !based("y"))
    return { reason: `${id} has a position without its baseline` };
  const crop = style.crop ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const placement: Placement = {
    x: readPosition(attrs, "x") ?? 0,
    y: readPosition(attrs, "y") ?? 0,
    scaleX: style.scaleX ?? 1,
    scaleY: style.scaleY ?? 1,
    rotation: style.rotation ?? 0,
    crop,
    opacity: style.opacity ?? 1,
    beneath: frame.beneath,
  };
  const box = { left: 0, top: 0, right: frame.width, bottom: frame.height };
  const shown = visibleRect(box, crop, frame);
  if (
    !Object.values(crop).every(Number.isInteger) &&
    (image ||
      attrs[SCENE_ATTRIBUTE] !== "inset" ||
      placement.scaleX > 1 ||
      placement.scaleY > 1 ||
      !shown ||
      shown.right - shown.left < 1 ||
      shown.bottom - shown.top < 1 ||
      !wholePixels(placement, shown, frame))
  )
    return { reason: `${id} crops part of a pixel` };
  const fit =
    declarations
      .map((_, index) => VIDEO_FITS.get(keys[index]!))
      .findLast((value) => value !== undefined) ?? "fill";
  if (image) return { still: { fit }, placement, ...grade };
  const plain =
    placement.x === 0 &&
    placement.y === 0 &&
    placement.scaleX === 1 &&
    placement.scaleY === 1 &&
    placement.rotation === 0 &&
    Object.values(crop).every((edge) => edge === 0) &&
    placement.opacity === 1;
  if (plain && !cutout) return grade;
  // The worker refuses a video whose shape differs from the frame's, so its picture fills the box.
  if (!shown) return { reason: `${id} is cropped away` };
  if (cutout) {
    if (placement.rotation || placement.opacity < 1)
      return { reason: `${id} is a rotated or faded cutout` };
    return { cutout, placement, ...grade };
  }
  return { placement, ...grade };
}
