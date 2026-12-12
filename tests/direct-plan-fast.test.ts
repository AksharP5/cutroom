import { expect, test } from "bun:test";
import { transform } from "lightningcss";
import type { Declaration, Rule, SelectorComponent } from "lightningcss";
import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { applyAll, canonicalTimeline } from "../src/shared/timeline/apply";
import type { ClipOrigin } from "../src/shared/timeline/apply";
import {
  CommandSchema,
  emptyTimelineSettings,
} from "../src/shared/timeline/schema";
import type { CommandInput, Fps } from "../src/shared/timeline/schema";
import { BACKGROUND_ATTRIBUTE } from "../src/shared/timeline/background";
import { EXPORT_FOLDER } from "../src/server/matte/export";
import { GRADE_ATTRIBUTE, readGrade } from "../src/shared/timeline/grade";
import type { Grade } from "../src/shared/timeline/grade";
import { LOOK_ATTRIBUTE } from "../src/shared/timeline/look";
import {
  ADJUSTMENT_ATTRIBUTE,
  REGION_ATTRIBUTE,
  REGION_STYLE_ATTRIBUTE,
} from "../src/shared/timeline/regionStyle";
import { readRegion } from "../src/server/timeline/regions";
import {
  parseComposition,
  patchComposition,
  trackStackingStyle,
} from "../src/server/timeline/composition";
import {
  TITLE_ATTRIBUTE,
  declaredFonts,
  titleAttributes,
  titleStyle,
} from "../src/server/timeline/titles";
import { defaultTitle } from "../src/shared/timeline/title";
import {
  TRANSITION_STYLE_ATTRIBUTE,
  transitionStyle,
} from "../src/server/timeline/transitions";
import { isGradedAdjustment } from "../src/server/hyperframes/adjustmentCapture";
import {
  coversFrame,
  visibleRect,
} from "../src/server/hyperframes/directPlacement";
import {
  LIBRARY_SCRIPTS,
  PINNED,
  ROOT_ATTRIBUTES,
  activeContent,
  attribute,
  checkStylesheet,
  declarationsOf,
  elements,
  key,
  pageColour,
  placedClip,
  planDirectExport,
  regionFrames,
  scriptAnchor,
  seconds,
} from "../src/server/hyperframes/directPlan";
import type { Stacking } from "../src/server/hyperframes/directPlan";
import {
  DirectPlanSchema,
  type DirectPlan,
  type DirectPlanRefusal,
  type SourceLayer,
  type SourceSegment,
} from "../src/server/hyperframes/directSchema";
import { staticPageStyle } from "../src/server/hyperframes/foregroundTitle";
import { countingIds } from "./clip-ids";

type Element = DefaultTreeAdapterTypes.Element;
type Frames = DirectPlan["frames"];
type Refusal = { reason: string };

const fps: Fps = { num: 30, den: 1 };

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

const TRANSITION_ATTRIBUTE =
  /^data-transition-(in|out)(-duration|-align|-under)?$/;

function referenceMayMatch(selector: SelectorComponent[], element: Element) {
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

function referenceTrackOf(selectors: SelectorComponent[][]) {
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

/** Reference linear O(R * N) stylesheet checker matching pre-optimization semantics. */
function referenceCheckStylesheet(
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
        const track = tracks ? referenceTrackOf(selectors) : undefined;
        if (track !== undefined && declaration.value.type === "integer")
          stacking.trackZ.set(track, declaration.value.value);
        else stacking.authored = true;
      }
      for (const { element, clip } of protectedElements) {
        const matching = selectors.filter((selector) =>
          referenceMayMatch(selector, element),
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

/** Reference O(B * N) linear-scan planner used as differential oracle. */
function referencePlanDirectExport(
  html: string,
  rate: Fps,
  range: Frames | null,
  libraries?: ReadonlySet<string>,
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
  const toFrame = (time: number) => (time * rate.num) / rate.den;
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
    | ((
        id: string,
        frame: number,
      ) => { scale: number; x: number; y: number } | undefined)
    | undefined;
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
          const sheet = regionFrames(html, css, root, rate, width, height);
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
    if (
      layer &&
      !adjustment &&
      (region === undefined ||
        (regions && readRegion(region, rate)?.effect === "zoom"))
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
      const refusal = referenceCheckStylesheet(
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
    const stacked = showing.toSorted((a, b) => level(a) - level(b));
    const below = stacked.findLastIndex(
      ({ element }, i) =>
        !overlayClips.has(element) && (i === 0 || !cutouts.has(element)),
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
    const zooming = zoomSpans.find(
      (span) => span.start <= start && start < span.end,
    );
    const zoomRuns = (clip: Clip) => {
      const id = attribute(clip.element, "id");
      const runs: NonNullable<SourceSegment["zoom"]> = [];
      for (let frame = start; frame < end; frame++) {
        const at = (id && zoomed?.(id, frame)) || { scale: 1, x: 0, y: 0 };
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
    else if (foregrounds.length) {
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

function edit(html: string, commands: CommandInput[]) {
  const parsed = parseComposition(html, emptyTimelineSettings());
  const origins = new Map<string, ClipOrigin>();
  const timeline = canonicalTimeline(
    applyAll(
      parsed.timeline,
      commands.map((command) => CommandSchema.parse(command)),
      {
        onCreate: (id, origin) => origins.set(id, origin),
        newId: countingIds,
      },
    ),
  );
  return patchComposition(parsed, timeline, origins);
}

const titleAttrs = titleAttributes(defaultTitle(fps), fps)
  .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
  .join("");

function videoTag(
  id: string,
  startSec: number,
  durationSec: number,
  track: number,
  extra = "",
  style = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover",
) {
  return `<video id="${id}" src="${id}.mp4" muted data-start="${startSec}" data-duration="${durationSec}" data-media-start="0" data-track-index="${track}" style="${style}"${extra}></video>`;
}

function imageTag(
  id: string,
  startSec: number,
  durationSec: number,
  track: number,
  style = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain",
) {
  return `<img id="${id}" class="clip" src="${id}.png" data-start="${startSec}" data-duration="${durationSec}" data-track-index="${track}" style="${style}">`;
}

function titleTag(
  id: string,
  startSec: number,
  durationSec: number,
  track: number,
  extra = "",
) {
  return `<div id="${id}" class="clip" data-start="${startSec}" data-duration="${durationSec}" data-track-index="${track}"${titleAttrs}${extra}>${id}</div>`;
}

function pageHtml({
  duration,
  head = "",
  body,
  width = 1920,
  height = 1080,
}: {
  duration: number;
  head?: string;
  body: string;
  width?: number;
  height?: number;
}) {
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#101010}*{box-sizing:border-box}</style>${head}</head><body><main id="main" data-composition-id="main" data-width="${width}" data-height="${height}" data-duration="${duration}" class="stage main-stage">${body}</main></body></html>`;
}

function assertPlanParity(
  html: string,
  range: Frames | null = null,
  libraries: ReadonlySet<string> | undefined = LIBRARY_SCRIPTS,
  scenes?: ReadonlyMap<string, string>,
) {
  const actual = planDirectExport(html, fps, range, libraries, scenes);
  const expected = referencePlanDirectExport(
    html,
    fps,
    range,
    libraries,
    scenes,
  );
  expect(actual).toEqual(expected);
  if (!("reason" in actual)) DirectPlanSchema.parse(actual);
  return actual;
}

test("checkStylesheet matches reference across tag, id, class, attribute, :is, :where, :not, universal, combinator, nested and pseudo-element selectors", () => {
  const html = pageHtml({
    duration: 4,
    body: [
      videoTag("v1", 0, 2, 0),
      videoTag("v2", 2, 2, 1, ' data-label="hero"'),
      imageTag("img1", 0, 2, 2),
      `<div id="adj1" class="clip grade-layer" data-start="0" data-duration="2" data-track-index="3" data-cutroom-adjustment data-color-grading="{&quot;adjust&quot;:{&quot;contrast&quot;:0.1}}"></div>`,
    ].join(""),
  });
  const doc = parse(html);
  const page = elements(doc).find((el) => el.tagName === "html")!;
  const body = elements(page).find((el) => el.tagName === "body")!;
  const root = elements(body)[0]!;
  const clips = elements(root);
  const protectedElements = [
    { element: page, clip: false },
    { element: body, clip: false },
    { element: root, clip: false },
    ...clips.map((element) => ({ element, clip: true })),
  ];

  const stylesheets = [
    // Allowed / no-op rules
    `html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #112233; }`,
    `* { box-sizing: border-box; }`,
    `#missing { opacity: 0.2; }`,
    `.missing { transform: scale(2); }`,
    `.clip.missing { opacity: 0.5; }`,
    `#v1#v2 { opacity: 0.5; }`,
    `video.missing { filter: blur(2px); }`,
    `[data-cutroom-title] { position: absolute; opacity: 0.5; }`,
    `[data-title-plate] { background: red; padding: 8px; }`,
    `@layer cutroom-tracks { :where([data-composition-id="main"] [data-start][data-track-index="0"]:not(audio)) { z-index: 0; } :where([data-composition-id="main"] [data-start][data-track-index="1"]:not(audio)) { z-index: 1; } }`,
    `main { --custom-token: 12px; color: #fff; background-color: #112233; }`,
    // Tag refusals
    `video { opacity: 0.5; }`,
    `img { border-radius: 4px; }`,
    `main { transform: translateX(10px); }`,
    `html { filter: invert(1); }`,
    `body { border: 1px solid red; }`,
    // Id refusals
    `#v1 { opacity: 0.5; }`,
    `#v2 { filter: blur(4px); }`,
    `#img1 { transform: scale(0.9); }`,
    `#main { transform: rotate(1deg); }`,
    // Class refusals (single & multi-class)
    `.clip { opacity: 0.8; }`,
    `.clip.grade-layer { opacity: 0.8; }`,
    `.stage { padding: 10px; }`,
    `.stage.main-stage { border: 2px solid #fff; }`,
    // Attribute refusals
    `[data-label] { opacity: 0.5; }`,
    `[data-label="hero"] { filter: contrast(2); }`,
    `[src] { opacity: 0.5; }`,
    `[data-composition-id][data-width][data-height] { padding: 4px; }`,
    `[data-composition-id][data-width][data-height] { --cutroom-title-wide: 1; }`,
    // Complex conservative selectors: :is, :where, :not, :has, universal, combinators
    `:is(video, img) { opacity: 0.5; }`,
    `:is(.nonexistent, #also-missing) { opacity: 0.5; }`,
    `:where(video) { opacity: 0.5; }`,
    `:not(.nonexistent) { opacity: 0.5; }`,
    `video:not(#v1) { opacity: 0.5; }`,
    `.stage:has(video) { border: 1px solid red; }`,
    `* { opacity: 0.9; }`,
    `* { background: #000; }`,
    `body > main { transform: scale(1.1); }`,
    `main video { opacity: 0.5; }`,
    `video + img { opacity: 0.5; }`,
    `div ~ video { filter: blur(1px); }`,
    // Pseudo-element refusals (single & multi-selector)
    `main::before { content: ""; }`,
    `video::after { content: ""; }`,
    `.missing::before { content: ""; }`,
    `#missing, main::before { z-index: 1; }`,
    `#v1, html::after { box-sizing: border-box; }`,
    // Multi-selector ordering (must report earliest protectedElement)
    `#v2, #v1 { opacity: 0.5; }`,
    `img, video, main { transform: scale(2); }`,
    `body, html { background: #111; transform: scale(2); }`,
    `html, body { background: #111; background-color: #222; }`,
    // Nested CSS, @media, @supports, !important, authored z-index
    `@media (min-width: 1px) { #v2 { opacity: 0.4; } }`,
    `@supports (display: grid) { .stage { background-color: #333; } }`,
    `main { & video { opacity: 0.5; } }`,
    `main { &.stage { border: 1px solid red; } }`,
    `.other { z-index: 5; }`,
    `video { z-index: 2; }`,
    `html { margin: 0 !important; }`,
    // Managed animation override
    `@keyframes cutroom-zoom-1 { from { transform: scale(1); } }`,
  ];

  for (const managedAnimations of [false, true]) {
    for (const css of stylesheets) {
      const actualStacking: Stacking = {
        trackZ: new Map(),
        authored: false,
        backgrounds: [],
      };
      const expectedStacking: Stacking = {
        trackZ: new Map(),
        authored: false,
        backgrounds: [],
      };
      const actual = checkStylesheet(
        css,
        protectedElements,
        actualStacking,
        PINNED,
        managedAnimations,
      );
      const expected = referenceCheckStylesheet(
        css,
        protectedElements,
        expectedStacking,
        PINNED,
        managedAnimations,
      );
      expect(actual).toEqual(expected);
      expect(actualStacking).toEqual(expectedStacking);
    }
  }
});

test("multi-track timeline with videos, images, titles, cutouts, dissolves, dips, adjustments, zooms and fallback reasons matches reference", () => {
  const grade = (prop: string, value: number) =>
    `data-color-grading="{&quot;adjust&quot;:{&quot;${prop}&quot;:${value}}}"`;
  const adjustmentTag = (
    id: string,
    startSec: number,
    durationSec: number,
    track: number,
    prop: string,
    value: number,
  ) =>
    `<div id="${id}" class="clip" data-start="${startSec}" data-duration="${durationSec}" data-track-index="${track}" data-cutroom-adjustment ${grade(prop, value)}></div>`;

  // Rich multi-track scenario covering:
  // - Track 0: full-duration background video + placed inset video + cross-dissolve + dip
  // - Track 1: adjustment layer below overlays + duplicate-track adjustment override
  // - Track 2: image still + cutout over title + plain video covering lower tracks
  // - Track 3: managed titles (including one with blend mode, one without id) + scene
  // - Track 4: over-title adjustment layer
  const body = [
    videoTag("bg", 0, 12, 0, ` ${grade("contrast", 0.1)}`),
    videoTag(
      "inset",
      1,
      4,
      1,
      ' data-x="40" data-y="20" data-hf-edit-base-x="0" data-hf-edit-base-y="0"',
      "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;scale:0.5 0.5",
    ),
    videoTag(
      "dissolve-in",
      5,
      3,
      1,
      ' data-transition-in="dissolve" data-transition-in-duration="0.5"',
    ),
    videoTag(
      "dip-clip",
      8,
      2,
      1,
      ' data-transition-out="dip" data-transition-out-duration="0.5"',
    ),
    imageTag("still1", 10, 2, 1),
    adjustmentTag("adj-low-1", 0, 6, 2, "temperature", 0.1),
    adjustmentTag("adj-low-2", 2, 4, 2, "temperature", 0.25),
    titleTag("t1", 0.5, 2.5, 3),
    titleTag("t-blend", 3.5, 1, 3, ' style="mix-blend-mode:difference"'),
    `<video id="cutout1" src="${EXPORT_FOLDER}/cutout1.mp4" muted data-start="6" data-duration="2" data-media-start="0" data-track-index="4" ${BACKGROUND_ATTRIBUTE}="remove" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`,
    titleTag("t2", 6.5, 1, 3),
    `<div id="scene1" data-composition-src="compositions/scene.html" data-start="7" data-duration="1" data-track-index="3"></div>`,
    adjustmentTag("adj-over", 0, 12, 5, "saturation", 0.15),
  ].join("");

  const html = pageHtml({
    duration: 12,
    head: [
      "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
      trackStackingStyle("main", [0, 1, 2, 3, 4, 5]),
      titleStyle([]),
      transitionStyle(),
    ].join(""),
    body,
  });

  // Full range
  const full = assertPlanParity(
    html,
    null,
    LIBRARY_SCRIPTS,
    new Map([["scene1", "it blends with the picture beneath it"]]),
  );
  expect("segments" in full).toBe(true);

  // Sub-ranges slicing across clip/overlay/dissolve boundaries
  assertPlanParity(html, { start: 15, end: 180 });
  assertPlanParity(html, { start: 150, end: 330 });

  // Authored z-index refusal must preserve exact document order of clip names
  const authoredOrderHtml = pageHtml({
    duration: 2,
    head: "<style>.x{z-index:2}</style>",
    body: [
      videoTag("first", 0, 2, 2),
      videoTag("second", 0, 2, 0),
      videoTag("third", 0, 2, 1),
    ].join(""),
  });
  const authoredPlan = assertPlanParity(authoredOrderHtml);
  expect(authoredPlan).toMatchObject({
    reason: '"first", "second", "third" have authored layer order',
  });

  // Same-level document-order tie-breaking without track stacking
  const tieBreakHtml = pageHtml({
    duration: 4,
    body: [
      videoTag("early", 0, 4, 3),
      videoTag("late", 1, 2, 0),
      videoTag("latest", 1.5, 1, 1),
    ].join(""),
  });
  assertPlanParity(tieBreakHtml);

  // Zoom on full-frame video, placed clip, and title
  const zoomBase = pageHtml({
    duration: 3,
    head: [
      "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
      trackStackingStyle("main", [0, 1, 2]),
      titleStyle([]),
    ].join(""),
    body: [videoTag("talk", 0, 3, 0), titleTag("caption", 1, 1, 2)].join(""),
  });
  const zoomBox = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 };
  assertPlanParity(
    edit(zoomBase, [
      {
        type: "setClip",
        clipId: "talk",
        region: { effect: "zoom", box: zoomBox },
      },
    ]),
  );
  assertPlanParity(
    edit(zoomBase, [
      {
        type: "insert",
        track: 3,
        at: 0,
        clip: {
          kind: "adjustment",
          id: "push",
          duration: 90,
          region: { effect: "zoom", box: zoomBox },
        },
      },
    ]),
  );
});

test("memoized placedClip keeps beneath isolated when a clip is uncovered in one segment and covered in another", () => {
  // Placed video `p` (scale 0.5) is uncovered over page colour #101010 for [0, 30),
  // then sits above full-frame `bg` for [30, 60) where `p.placement.beneath` must stay null.
  const html = pageHtml({
    duration: 2,
    head: trackStackingStyle("main", [0, 1]),
    body: [
      videoTag("bg", 1, 1, 0),
      videoTag(
        "p",
        0,
        2,
        1,
        "",
        "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;scale:0.5 0.5",
      ),
    ].join(""),
  });
  const plan = assertPlanParity(html);
  expect("segments" in plan).toBe(true);
  if ("reason" in plan) return;
  expect(plan.segments).toHaveLength(2);
  const [first, second] = plan.segments;
  expect(first?.kind).toBe("source");
  expect(second?.kind).toBe("source");
  if (first?.kind === "source" && second?.kind === "source") {
    expect(first.placement?.beneath).toBe("#101010");
    expect(second.placement?.beneath).toBeNull();
  }
});

test("background video under 500 overlays + 50 CSS rules and 1,000-clip timelines match reference exactly", () => {
  // 1) 1,000 plain video clips
  const plainVideosHtml = pageHtml({
    duration: 1000,
    head: [
      "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
      trackStackingStyle("main", [0]),
    ].join(""),
    body: Array.from({ length: 1000 }, (_, i) =>
      videoTag(`v-${i}`, i, 1, 0),
    ).join(""),
  });
  const plainPlan = assertPlanParity(plainVideosHtml);
  expect("segments" in plainPlan).toBe(true);
  if ("segments" in plainPlan) expect(plainPlan.segments).toHaveLength(1000);

  // 2) 1,000 video clips + 200 titles with Cutroom's titleStyle
  const titlesHtml = pageHtml({
    duration: 1000,
    head: [
      "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
      trackStackingStyle("main", [0, 1]),
      titleStyle([]),
    ].join(""),
    body: [
      ...Array.from({ length: 1000 }, (_, i) => videoTag(`v-${i}`, i, 1, 0)),
      ...Array.from({ length: 200 }, (_, i) =>
        titleTag(`t-${i}`, i * 5 + 0.2, 0.4, 1),
      ),
    ].join(""),
  });
  const titlesPlan = assertPlanParity(titlesHtml);
  expect("segments" in titlesPlan).toBe(true);
  if ("segments" in titlesPlan)
    expect(titlesPlan.segments.length).toBeGreaterThan(1200);

  // 3) Background video + video clips + 500 overlays + 50 CSS rules (and clean-CSS variant)
  const overlays: string[] = [];
  for (let index = 0; index < 500; index++) {
    const startSec = index * 0.5;
    overlays.push(titleTag(`ov-${index}`, startSec, 0.2, 2));
  }
  const extraRules = Array.from(
    { length: 50 },
    (_, i) => `.unused-rule-${i} { opacity: 0.5; transform: scale(1.1); }`,
  ).join("\n");
  const bgBody = [
    videoTag(
      "bg",
      0,
      250,
      0,
      "",
      "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;scale:0.9 0.9",
    ),
    ...Array.from({ length: 100 }, (_, i) =>
      videoTag(`v-${i}`, i * 2.5, 1.5, 1),
    ),
    ...overlays,
  ].join("");
  const bgWithCssHtml = pageHtml({
    duration: 250,
    head: [
      "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
      trackStackingStyle("main", [0, 1, 2]),
      titleStyle([]),
      `<style>${extraRules}</style>`,
    ].join(""),
    body: bgBody,
  });
  const bgWithCssPlan = assertPlanParity(bgWithCssHtml);
  expect("segments" in bgWithCssPlan).toBe(true);
  if ("segments" in bgWithCssPlan)
    expect(bgWithCssPlan.segments.length).toBe(1000);

  const bgCleanHtml = pageHtml({
    duration: 250,
    head: [
      "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
      trackStackingStyle("main", [0, 1, 2]),
      titleStyle([]),
    ].join(""),
    body: bgBody,
  });
  const bgCleanPlan = assertPlanParity(bgCleanHtml);
  expect("segments" in bgCleanPlan).toBe(true);
  if ("segments" in bgCleanPlan) {
    expect(bgCleanPlan.segments.length).toBe(1000);
    expect(
      bgCleanPlan.segments.some(
        (segment) => segment.kind === "source" && Boolean(segment.overlays),
      ),
    ).toBe(true);
  }
});

test("randomized multi-track timelines match reference planner across 25 seeds", () => {
  let state = 0x5eed1234;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const int = (min: number, max: number) =>
    min + Math.floor(rand() * (max - min + 1));

  for (let seed = 0; seed < 25; seed++) {
    const durationSec = 20;
    const parts: string[] = [];
    const tracks = new Set<number>([0, 1, 2, 3, 4]);
    const clipCount = int(12, 30);
    for (let i = 0; i < clipCount; i++) {
      const startFrame = int(0, durationSec * 30 - 30);
      const durFrames = int(10, Math.min(180, durationSec * 30 - startFrame));
      const startSec = Number((startFrame / 30).toFixed(6));
      const durSec = Number((durFrames / 30).toFixed(6));
      const track = int(0, 4);
      tracks.add(track);
      const kind = rand();
      if (kind < 0.45) {
        const placed = rand() < 0.3;
        const style = placed
          ? "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;scale:0.6 0.6"
          : "position:absolute;inset:0;width:100%;height:100%;object-fit:cover";
        const transition =
          rand() < 0.2
            ? ' data-transition-in="dissolve" data-transition-in-duration="0.2"'
            : rand() < 0.1
              ? ' data-transition-out="dip" data-transition-out-duration="0.2"'
              : "";
        parts.push(
          videoTag(`v${seed}_${i}`, startSec, durSec, track, transition, style),
        );
      } else if (kind < 0.6) {
        parts.push(imageTag(`img${seed}_${i}`, startSec, durSec, track));
      } else if (kind < 0.8) {
        parts.push(titleTag(`t${seed}_${i}`, startSec, durSec, track));
      } else {
        const temp = Number(((int(-3, 3) || 1) / 10).toFixed(2));
        parts.push(
          `<div id="adj${seed}_${i}" class="clip" data-start="${startSec}" data-duration="${durSec}" data-track-index="${track}" data-cutroom-adjustment data-color-grading="{&quot;adjust&quot;:{&quot;temperature&quot;:${temp}}}"></div>`,
        );
      }
    }
    const html = pageHtml({
      duration: durationSec,
      head: [
        "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
        trackStackingStyle("main", [...tracks]),
        titleStyle([]),
        transitionStyle(),
      ].join(""),
      body: parts.join(""),
    });
    assertPlanParity(html);
  }
});
