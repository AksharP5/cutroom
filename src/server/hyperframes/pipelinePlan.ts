import { BACKGROUND_ATTRIBUTE } from "../../shared/timeline/background.ts";
import { GRADE_ATTRIBUTE, readGrade } from "../../shared/timeline/grade.ts";
import { LOOK_ATTRIBUTE } from "../../shared/timeline/look.ts";
import {
  REGION_ATTRIBUTE,
  REGION_STYLE_ATTRIBUTE,
} from "../../shared/timeline/regionStyle.ts";
import { transform } from "lightningcss";
import type { Declaration } from "lightningcss";
import { defaultTreeAdapter } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { Fps } from "../../shared/timeline/schema.ts";
import type { PipelinePlan } from "../../shared/pipeline.ts";
import {
  readClipStyle,
  readElementStyle,
  writeClipStyle,
} from "../timeline/style.ts";
import {
  TRANSITION_STYLE_ATTRIBUTE,
  readTransitions,
  transitionStyle,
} from "../timeline/transitions.ts";
import {
  activeContent,
  PINNED,
  ROOT_ATTRIBUTES,
  VIDEO_FITS,
  attribute,
  checkStylesheet,
  declarationsOf,
  elements,
  key,
  pageColour,
  heldPlacements,
  isKeyframeSheet,
  placedClip,
  regionFrames,
  scriptAnchor,
  seconds,
} from "./directPlan.ts";
import type { SceneSteps, Stacking } from "./directPlan.ts";
import { KEYFRAMES_ATTRIBUTE } from "../timeline/keyframes.ts";
import { compositionDocument } from "../timeline/composition.ts";
import type { CompositionScope } from "../timeline/composition.ts";

type Element = DefaultTreeAdapterTypes.Element;

/** The one transitions stylesheet Cutroom writes, which the pipeline draws itself. */
const TRANSITION_RULES = /<style[^>]*>([\s\S]*)<\/style>/
  .exec(transitionStyle())![1]!
  .trim();
const EMPTY_TIMELINE =
  /^(?:window\.__timelines\s*=\s*window\.__timelines\s*\|\|\s*\{\s*\}\s*;\s*)?window\.__timelines\.([\w$]+)\s*=\s*gsap\.timeline\(\s*\{\s*paused\s*:\s*true\s*\}\s*\)\s*;?$/;
const TRANSITION_ATTRIBUTE =
  /^data-transition-(in|out)(-duration|-align|-under)?$/;
/** Speed, which the pipeline reads from the timeline, and automation, which holds speed or sound. */
const SPEED_ATTRIBUTES = new Set([
  "data-playback-rate",
  "data-automation",
  "data-cutroom-speed-span",
]);
/**
 * Effects that blend with whatever lies beneath. Beneath a HyperFrames layer is the pipeline's
 * canvas, which the preview document cannot see, so these must keep their initial values.
 */
const BACKDROP = new Set(["mix-blend-mode", "backdrop-filter"]);
const UNBLENDED = new Set(
  declarationsOf("mix-blend-mode:normal;backdrop-filter:none").map(key),
);
const blends = (declaration: Declaration) => {
  const name =
    declaration.property === "unparsed"
      ? declaration.value.propertyId.property
      : declaration.property === "custom"
        ? declaration.value.name
        : declaration.property;
  return BACKDROP.has(name) && !UNBLENDED.has(key(declaration)) ? name : null;
};
function blendInStylesheet(css: string) {
  let found: string | null = null;
  transform({
    filename: "composition.css",
    code: Buffer.from(css),
    visitor: {
      Declaration(declaration) {
        found ??= blends(declaration);
      },
    },
  });
  return found;
}
/**
 * The first element under `node`, itself included, whose inline style blends. A clip's own blend
 * mode is allowed: the viewer reads it from the timeline, and draws it or leaves the frame to
 * HyperFrames.
 */
function blendInline(node: Element, clip = false): string | null {
  try {
    const style = attribute(node, "style");
    const read = clip && readElementStyle(style).blend;
    const found = declarationsOf(style ?? "")
      .map(blends)
      .find((name) => name && !(read && name === "mix-blend-mode"));
    if (found) return `${attribute(node, "id") ?? node.tagName} sets ${found}`;
  } catch {
    return `${attribute(node, "id") ?? node.tagName} has an unreadable style`;
  }
  const composition = attribute(node, "data-composition-id") !== undefined;
  for (const child of elements(node)) {
    const found = blendInline(child, composition);
    if (found) return found;
  }
  return null;
}

const text = (element: Element) =>
  element.childNodes
    .filter(defaultTreeAdapter.isTextNode)
    .map((node) => node.value)
    .join("");

/**
 * Plans the viewer's footage pipeline with the export classifier's rules: a video clip is
 * drawable when the export could draw it from its source, and the pipeline paints beneath the
 * preview, so every clip HyperFrames draws must lie above every drawable video it overlaps.
 * The client checks that order at the playhead. Page-wide refusals keep the entry on HyperFrames.
 */
export function planPreviewPipeline(
  html: string,
  fps: Fps,
  libraries: ReadonlySet<string> = new Set(),
  footageRefusals: ReadonlyMap<string, string> = new Map(),
  /** The layout steps of each held video, by id, as read back against its keyframes. */
  held: ReadonlyMap<string, SceneSteps> = new Map(),
  boxes?: Record<string, number>,
  /** Which read of `html` to share: the timeline read just parsed these bytes. */
  scope: CompositionScope = "document",
): PipelinePlan {
  const document = compositionDocument(html, scope);
  const page = elements(document).find((element) => element.tagName === "html");
  const head =
    page && elements(page).find((element) => element.tagName === "head");
  const body =
    page && elements(page).find((element) => element.tagName === "body");
  if (!page || !head || !body)
    return { reason: "the page has no head or body" };
  const roots = elements(body);
  const root = roots[0];
  if (!root || attribute(root, "data-composition-id") === undefined)
    return { reason: "the body holds more than the composition" };
  const tail = roots.slice(1);
  if (
    tail.length &&
    (tail.length !== 1 ||
      tail[0]!.tagName !== "script" ||
      tail[0]!.attrs.length !== 0 ||
      !libraries.size ||
      EMPTY_TIMELINE.exec(text(tail[0]!).trim())?.[1] !==
        attribute(root, "data-composition-id"))
  )
    return {
      reason: tail.some((element) => element.tagName === "script")
        ? "the body has a script other than an empty paused GSAP timeline"
        : "the body holds more than the composition",
    };
  for (const element of [page, body])
    if (element.attrs.some((entry) => entry.name !== "lang"))
      return { reason: `<${element.tagName}> has attributes` };
  // A script, stylesheet, frame or event handler anywhere could change any clip.
  const active = activeContent(root);
  if (active) return { reason: active };
  const blended = blendInline(page);
  if (blended) return { reason: blended };
  const unknown = root.attrs.find((entry) => !ROOT_ATTRIBUTES.has(entry.name));
  if (unknown) return { reason: `the composition has ${unknown.name}` };
  const width = Number(attribute(root, "data-width"));
  const height = Number(attribute(root, "data-height"));
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  )
    return { reason: "the composition has no size" };

  const styles: string[] = [];
  let transitionSheet = false;
  let keyframeSheet = false;
  let regions = false;
  for (const element of elements(head)) {
    if (element.tagName === "meta" || element.tagName === "title") continue;
    if (element.tagName === "style") {
      // Cutroom's transitions sheet animates opacity and brightness, which the pipeline draws.
      if (
        attribute(element, TRANSITION_STYLE_ATTRIBUTE) !== undefined &&
        text(element).trim() === TRANSITION_RULES
      ) {
        transitionSheet = true;
        continue;
      }
      // Cutroom's keyframe sheet, which only held layouts may use: the pipeline places them itself.
      if (isKeyframeSheet(element, root, fps)) {
        keyframeSheet = true;
        continue;
      }
      // Cutroom's region sheet, as the timeline writes it: the pipeline draws its zooms and
      // leaves the frames under a blur or highlight to HyperFrames.
      const [marker] = element.attrs;
      if (
        element.attrs.length === 1 &&
        marker?.name === REGION_STYLE_ATTRIBUTE &&
        marker.value === "1" &&
        regionFrames(html, text(element).trim(), root, fps, width, height)
      ) {
        regions = true;
        continue;
      }
      styles.push(text(element));
      continue;
    }
    if (
      element.tagName === "script" &&
      libraries.has(attribute(element, "src") ?? "") &&
      element.childNodes.length === 0 &&
      element.attrs.length === 1
    )
      continue;
    return { reason: `the head has a <${element.tagName}>` };
  }

  const toFrame = (time: number) => (time * fps.num) / fps.den;
  const frameAt = (time: number) => {
    const frame = toFrame(time);
    return Math.abs(frame - Math.round(frame)) < 1e-3
      ? Math.round(frame)
      : null;
  };
  const videos: {
    id: string;
    element: Element;
    first: number | null;
    last: number | null;
  }[] = [];
  const others: Element[] = [];
  const order: string[] = [];
  const fractional: string[] = [];
  /** Videos HyperFrames draws, on top of the pipeline's, and why. */
  const hyperframes: Record<string, string> = Object.create(null);
  const colorGroups = new Map<string, string | undefined>();
  for (const element of elements(root)) {
    if (element.tagName === "hf-audio-group" && element.childNodes.length === 0)
      continue;
    const groupId = attribute(element, "id");
    if (
      element.tagName === "hf-color-group" &&
      element.childNodes.length === 0
    ) {
      if (groupId)
        colorGroups.set(groupId, attribute(element, GRADE_ATTRIBUTE));
      continue;
    }
    if (
      (attribute(element, "data-hidden") !== undefined &&
        !boxes?.[groupId ?? ""]) ||
      element.tagName === "audio" ||
      scriptAnchor(element)
    )
      continue;
    if (attribute(element, "data-no-timeline") !== undefined)
      return {
        reason: `${attribute(element, "id") ?? element.tagName} draws outside the timeline`,
      };
    const start = seconds(attribute(element, "data-start"));
    const duration = seconds(attribute(element, "data-duration"));
    const id = attribute(element, "id") ?? attribute(element, "data-hf-id");
    if (start === null || duration === null || !id)
      return {
        reason: `${id ?? element.tagName} has no fixed start, duration and id`,
      };
    const video = element.tagName === "video";
    if (
      attribute(element, LOOK_ATTRIBUTE) !== undefined &&
      "restriction" in readGrade(attribute(element, GRADE_ATTRIBUTE), "layer")
    )
      return { reason: `The grade on ${id} needs HyperFrames` };
    if (
      attribute(element, KEYFRAMES_ATTRIBUTE) !== undefined &&
      !(video && held.has(id))
    )
      return { reason: `the motion on ${id} needs HyperFrames` };
    const betweenFrames = frameAt(start) === null || frameAt(duration) === null;
    // Native layers keep their authored timing. GPU footage uses whole frames.
    if (video && (betweenFrames || frameAt(start + duration) === null))
      hyperframes[id] = `${id} starts or ends between frames`;
    if (betweenFrames) fractional.push(id);
    order.push(id);
    if (video)
      videos.push({
        id,
        element,
        first: frameAt(start),
        last: frameAt(start + duration),
      });
    else others.push(element);
  }

  // A video the pipeline cannot draw exactly is HyperFrames', as a title is.
  const fits: Record<string, "fill" | "contain" | "cover"> =
    Object.create(null);
  for (const { id, element, first, last } of videos) {
    if (Object.hasOwn(hyperframes, id)) continue;
    const refusal = footageRefusals.get(attribute(element, "src") ?? "");
    if (refusal) {
      hyperframes[id] = `${id} stays in HyperFrames because ${refusal}`;
      continue;
    }
    if (
      attribute(element, "muted") === undefined &&
      attribute(element, "data-has-audio") !== "false"
    ) {
      hyperframes[id] = `${id} plays its own sound`;
      continue;
    }
    // The pipeline draws Cutroom's transitions; the rest of the clip must pass the export's rules.
    const edges = readTransitions(
      Object.fromEntries(
        element.attrs.map((entry) => [entry.name, entry.value]),
      ),
      fps,
    );
    const transitions = element.attrs.filter((entry) =>
      TRANSITION_ATTRIBUTE.test(entry.name),
    );
    if (
      transitions.length &&
      (!transitionSheet ||
        (!edges.in && !edges.out) ||
        (readClipStyle(attribute(element, "style")).opacity ?? 1) !== 1)
    ) {
      hyperframes[id] = `${id} has a transition the pipeline cannot draw`;
      continue;
    }
    const place = (shown: Element) =>
      placedClip(
        {
          ...shown,
          attrs: shown.attrs
            .filter(
              (entry) =>
                !(boxes?.[id] && entry.name === "data-hidden") &&
                !TRANSITION_ATTRIBUTE.test(entry.name) &&
                !SPEED_ATTRIBUTES.has(entry.name) &&
                // The pipeline draws the cutout and the zoom itself.
                entry.name !== BACKGROUND_ATTRIBUTE &&
                !(regions && entry.name === REGION_ATTRIBUTE) &&
                !(entry.name === "class" && entry.value.trim() === "clip"),
            )
            .map((entry) =>
              // The pipeline draws the blend itself.
              entry.name === "style" && readElementStyle(entry.value).blend
                ? {
                    ...entry,
                    value:
                      writeClipStyle(entry.value, { "mix-blend-mode": null }) ??
                      "",
                  }
                : entry,
            ),
        },
        // The pipeline draws whatever lies beneath, so coverage never matters here.
        {
          width,
          height,
          beneath: "#000000",
          previewBox: boxes?.[id],
          coverage: true,
        },
        colorGroups,
      );
    // A held layout is drawable when every interval's placement is, as the export draws it.
    const motion = attribute(element, KEYFRAMES_ATTRIBUTE);
    const steps = held.get(id);
    const parts =
      motion === undefined || !steps
        ? [{ element }]
        : keyframeSheet &&
          first !== null &&
          last !== null &&
          heldPlacements(element, motion, steps, first, last, fps, height);
    if (!parts || (boxes && !parts.length)) {
      hyperframes[id] = `${id} moves in a way the pipeline cannot draw`;
      continue;
    }
    const refused = parts
      .map((part) => place(part.element))
      .find((placed) => "reason" in placed);
    if (refused && "reason" in refused) {
      hyperframes[id] = refused.reason;
      continue;
    }
    fits[id] =
      declarationsOf(attribute(element, "style") ?? "")
        .map((declaration) => VIDEO_FITS.get(key(declaration)))
        .findLast((fit) => fit !== undefined) ?? "fill";
  }

  const stacking: Stacking = {
    trackZ: new Map(),
    authored: false,
    backgrounds: [],
  };
  for (const element of [...videos.map(({ element }) => element), ...others])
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
  // The root may also name its own size in pixels, which is the same box.
  const pinned = new Set([
    ...PINNED,
    ...declarationsOf(`width:${width}px;height:${height}px`).map(key),
  ]);
  const protectedElements = [
    { element: page, clip: false },
    { element: body, clip: false },
    { element: root, clip: false },
    ...videos.map(({ element }) => ({ element, clip: true })),
  ];
  for (const css of styles) {
    const blend = blendInStylesheet(css);
    if (blend) return { reason: `a stylesheet sets ${blend}` };
    const refusal = checkStylesheet(
      css,
      protectedElements,
      stacking,
      pinned,
      regions,
    );
    if (refusal) return { reason: refusal };
  }
  if (stacking.authored)
    return { reason: "a stylesheet or clip sets its own z-index" };
  const background = pageColour(stacking.backgrounds, { page, body });
  if (background === null && stacking.backgrounds.length)
    return { reason: "the page background is not one colour" };

  if (videos.length && !Object.keys(fits).length)
    return {
      reason: "no video clips passed the footage classifier",
      hyperframes,
    };

  if (!videos.length) return { reason: "it has no video to draw" };

  if (boxes) {
    const z = (element: Element) =>
      stacking.trackZ.get(attribute(element, "data-track-index") ?? "") ?? 0;
    const linked = videos.filter(({ id }) => boxes[id]);
    const top = Math.max(...linked.map(({ element }) => z(element)));
    if (
      linked.length !== Object.keys(boxes).length ||
      Object.keys(hyperframes).length ||
      fractional.length ||
      videos.some(
        ({ id, element }) =>
          !Object.hasOwn(fits, id) || (!boxes[id] && z(element) <= top),
      ) ||
      Math.max(...videos.map(({ element }) => z(element))) >=
        Math.min(...others.map(z))
    )
      return { reason: "linked footage does not form one drawable layer" };
  }
  return {
    ...(boxes && { boxes }),
    width,
    height,
    drawable: fits,
    hyperframes,
    order,
    fractional,
    trackZ: Object.fromEntries(stacking.trackZ),
    background,
  };
}
