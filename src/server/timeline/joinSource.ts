import { transform, transformStyleAttribute } from "lightningcss";
import type { Declaration } from "lightningcss";
import {
  isSubCompositionHost,
  parseNumeric,
  parseStartExpression,
} from "@hyperframes/parsers";
import { toSeconds } from "../../shared/timeline/apply";
import type { ClipOrigin } from "../../shared/timeline/apply";
import { elementClip } from "../../shared/timeline/element";
import { styleDeclarations } from "../../shared/timeline/elementStyle";
import { clipName } from "../../shared/timeline/labels";
import {
  REGION_STYLE_ATTRIBUTE,
  regionStyle,
} from "../../shared/timeline/regionStyle";
import { isAudioKind } from "../../shared/timeline/schema";
import type { Clip, Timeline } from "../../shared/timeline/schema";
import {
  clipKeyframeStyle,
  compositionSize,
  SCENE_ATTRIBUTE,
  storedTimeline,
  STEPS,
  scopeElements,
  trackStackingStyle,
} from "./composition";
import type { ParsedComposition } from "./composition";
import { KEYFRAMES_ATTRIBUTE, keyframesAttribute } from "./keyframes";
import { declaredFonts, titleStyle } from "./titles";
import { transitionStyle } from "./transitions";
import { VERSIONS_ATTRIBUTE } from "./versions";
import { writeClipStyle } from "./style";

type SourceElement = ParsedComposition["root"];

const scenePlaced = () => [
  SCENE_ATTRIBUTE,
  STEPS,
  "data-x",
  "data-y",
  "data-hf-edit-base-x",
  "data-hf-edit-base-y",
];

/** Attributes a scene writes from its own value, which the scene fields compare instead. */
function withoutScenePlacement(
  attrs: Record<string, string>,
  clip: Clip,
): Record<string, string> {
  if (!clip.scene && !clip.sceneSteps) return attrs;
  const placed = scenePlaced();
  const rest = Object.fromEntries(
    Object.entries(attrs).filter(
      ([name]) =>
        !placed.includes(name) && (clip.hasAudio || name !== "data-hidden"),
    ),
  );
  const { filter } = styleDeclarations(clip.style);
  const style = writeClipStyle(attrs.style, {
    scale: null,
    "clip-path": null,
    ...(clip.style.shadow && { filter }),
  });
  return style === null ? rest : { ...rest, style };
}

// Only declarations that do not use the pieces' identity, timing, or position in
// the document can take part in a source join. Cutroom's generated sheets are
// checked against their compiler output separately.
export const staticPaintProperties: ReadonlySet<string> = new Set([
  "box-sizing",
  "color",
  "background",
  "background-color",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "width",
  "height",
  "overflow",
  "overflow-x",
  "overflow-y",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  "line-height",
  "letter-spacing",
  "position",
  "inset",
  "top",
  "right",
  "bottom",
  "left",
  "object-fit",
  "object-position",
  "z-index",
  "opacity",
  "scale",
  "translate",
  "rotate",
  "transform",
  "transform-origin",
  "clip-path",
  "border-radius",
  "box-shadow",
  "filter",
  "outline",
  "outline-color",
  "outline-width",
  "outline-style",
  "outline-offset",
  "border",
  "border-color",
  "border-style",
  "border-width",
  "display",
  "visibility",
  "pointer-events",
]);

// Lightning CSS reads properties it has no typed value for, such as object-fit, as custom ones.
const propertyName = (declaration: Declaration) =>
  declaration.property === "custom"
    ? declaration.value.name
    : declaration.property;

/** Stylesheets that match Cutroom's current serializers for this timeline. */
export function generatedTimelineStyles(parsed: ParsedComposition) {
  const { fps, clips } = parsed.timeline;
  const look = parsed.lookElement;
  const regions = regionStyle(parsed.timeline, compositionSize(parsed.root));
  return new Set([
    regions &&
      `<style ${REGION_STYLE_ATTRIBUTE}="1">\n${regions.css}\n</style>`,
    "<style data-cutroom-track-layer>@layer cutroom-tracks;</style>",
    trackStackingStyle(parsed.root.attrs["data-composition-id"]!, [
      ...clips
        .filter((clip) => !isAudioKind(clip.kind))
        .map(({ track }) => track),
      // The look's layer sits above every track, the sidecar's empty ones too, so its element
      // says where; the source may be read without the sidecar.
      ...(look ? [Number(look.attrs["data-track-index"])] : []),
    ]),
    titleStyle(
      clips.flatMap((clip) => clip.title?.font ?? []),
      declaredFonts(parsed.html),
      clips.flatMap(({ title }) => title ?? []),
    ),
    transitionStyle(),
    clipKeyframeStyle(
      storedTimeline(parsed.timeline, compositionSize(parsed.root)).clips,
      fps,
    ),
  ]);
}

/** Refuses stylesheet rules that may observe removing a sibling or changing a clip's attributes. */
function joinStyles(parsed: ParsedComposition, elements: SourceElement[]) {
  const managed = generatedTimelineStyles(parsed);
  const ids = new Set<string>();
  let stable = true;
  for (const element of elements) {
    if (element.tag !== "style") continue;
    if (managed.has(parsed.html.slice(element.start, element.end))) continue;
    try {
      transform({
        filename: "composition.css",
        code: Buffer.from(
          parsed.html.slice(
            element.openEnd,
            parsed.nodes[element.index]?.own[1]?.[0],
          ),
        ),
        visitor: {
          Rule(rule) {
            if (
              ![
                "style",
                "media",
                "supports",
                "font-face",
                "layer-block",
                "layer-statement",
              ].includes(rule.type) ||
              (rule.type === "style" &&
                rule.value.declarations?.importantDeclarations?.some(
                  ({ property }) =>
                    property === "position" || property === "display",
                ))
            )
              stable = false;
          },
          Selector(selector) {
            for (const part of selector) {
              if (part.type === "id") ids.add(part.name);
              else if (
                part.type !== "class" &&
                part.type !== "type" &&
                part.type !== "universal" &&
                !(part.type === "pseudo-class" && part.kind === "root") &&
                !(
                  part.type === "combinator" &&
                  (part.value === "child" || part.value === "descendant")
                )
              )
                stable = false;
            }
          },
          Declaration(declaration) {
            if (!staticPaintProperties.has(propertyName(declaration)))
              stable = false;
          },
          Url({ url }) {
            if (url.startsWith("#")) stable = false;
          },
        },
      });
    } catch {
      stable = false;
    }
  }
  return { stable, ids };
}

const joinWindow = new Set([
  "id",
  "data-hf-id",
  "data-start",
  "data-duration",
  "data-media-start",
  "data-playback-start",
  "data-link",
  "data-sync-origin",
  "data-automation",
  "data-fade-in",
  "data-fade-out",
  KEYFRAMES_ATTRIBUTE,
]);

const rejoinWindow = new Set([
  ...joinWindow,
  "data-end",
  VERSIONS_ATTRIBUTE,
  "data-cutroom-speed-span",
  "data-transition-in",
  "data-transition-in-duration",
  "data-transition-in-align",
  "data-transition-in-under",
  "data-transition-out",
  "data-transition-out-duration",
  "data-transition-out-align",
  "data-transition-out-under",
]);

/**
 * Whether an automatic ripple rejoin can remove `right`'s element without dropping authored HTML
 * or changing stylesheet-dependent presentation (classes, custom attributes, inner markup, CSS ID
 * rules on either piece, unstable/external stylesheets, or start references). Resolves batch-new
 * clips through `origins` and `clipboards` instead of assuming unknown IDs are clones, and lazily
 * indexes document styles and references only when a candidate pair actually matches on attributes.
 */
export function rejoinSourceCheck(
  parsed: ParsedComposition,
  origins?: ReadonlyMap<string, ClipOrigin>,
  clipboards?: ReadonlyMap<string, ParsedComposition>,
) {
  let refs: {
    stable: boolean;
    cssIds: Set<string>;
    startReferences: Set<string>;
  } | null = null;
  const documentRefs = () => {
    if (refs) return refs;
    const elements = scopeElements(parsed.roots, parsed.scope);
    const externalStylesheet = elements.some(
      ({ tag, attrs }) =>
        tag === "link" &&
        attrs.rel?.toLowerCase().split(/\s+/).includes("stylesheet"),
    );
    const css = joinStyles(parsed, elements);
    const startReferences = new Set(
      elements.flatMap(({ attrs }) => {
        const start = parseStartExpression(attrs["data-start"]);
        return start?.kind === "reference" ? [start.refId] : [];
      }),
    );
    refs = {
      stable: !externalStylesheet && css.stable,
      cssIds: css.ids,
      startReferences,
    };
    return refs;
  };
  const sourceOf = (
    id: string,
  ): { doc: ParsedComposition; element: SourceElement } | null => {
    const existing = parsed.elements.get(id);
    if (existing) return { doc: parsed, element: existing };
    const origin = origins?.get(id);
    if (!origin) return null;
    if ("copyOf" in origin) {
      const copied = parsed.elements.get(origin.copyOf);
      return copied ? { doc: parsed, element: copied } : null;
    }
    if ("clipboardId" in origin) {
      const snapshot = clipboards?.get(origin.clipboardId);
      const copied = snapshot?.elements.get(origin.clipId);
      return snapshot && copied ? { doc: snapshot, element: copied } : null;
    }
    return null;
  };
  const attrsOf = (element: SourceElement, clip: Clip) =>
    Object.fromEntries(
      Object.entries(withoutScenePlacement(element.attrs, clip)).filter(
        ([name]) => !rejoinWindow.has(name),
      ),
    );
  return (left: Clip, right: Clip): boolean => {
    const a = sourceOf(left.id);
    const b = sourceOf(right.id);
    if (!a || !b) return false;
    if (
      a.element.tag !== b.element.tag ||
      a.element.inner !== b.element.inner ||
      !a.doc.nodes[a.element.index]?.own[1] ||
      !b.doc.nodes[b.element.index]?.own[1]
    )
      return false;
    if (!Bun.deepEquals(attrsOf(a.element, left), attrsOf(b.element, right)))
      return false;
    const aOrigin = a.element.attrs["data-sync-origin"];
    const bOrigin = b.element.attrs["data-sync-origin"];
    if (
      aOrigin !== bOrigin &&
      !(
        left.link &&
        right.link &&
        aOrigin === left.link &&
        bOrigin === right.link
      )
    )
      return false;
    const { stable, cssIds, startReferences } = documentRefs();
    if (!stable) return false;
    if (startReferences.has(left.id) || startReferences.has(right.id))
      return false;
    if (
      [a.element, b.element].some(
        ({ attrs }) =>
          cssIds.has(attrs.id ?? "") || cssIds.has(attrs["data-hf-id"] ?? ""),
      )
    )
      return false;
    return true;
  };
}

/** Prove that deleting the second source element preserves the media's authored presentation. */
export function joinSourceCheck(
  parsed: ParsedComposition,
  safeMarkup: boolean,
  generatedCaptions?: ReadonlySet<string>,
) {
  const elements = scopeElements(parsed.roots, parsed.scope);
  const css = joinStyles(parsed, elements);
  const startReferences = new Set(
    elements.flatMap(({ attrs }) => {
      const start = parseStartExpression(attrs["data-start"]);
      return start?.kind === "reference" ? [start.refId] : [];
    }),
  );
  const { fps } = parsed.timeline;
  const context = !safeMarkup
    ? "this composition has scripts or active markup that may depend on the cut"
    : parsed.scope !== "document" ||
        elements.some((element) => {
          const id = element.attrs.id;
          return (
            element !== parsed.root &&
            isSubCompositionHost(element) &&
            (!id ||
              !generatedCaptions?.has(id) ||
              parsed.elements.get(id) !== element)
          );
        })
      ? "the source uses a scene whose styles and scripts may depend on the cut"
      : elements.some(
            ({ tag, attrs }) =>
              tag === "link" &&
              attrs.rel?.toLowerCase().split(/\s+/).includes("stylesheet"),
          )
        ? "this composition loads a stylesheet that may depend on the cut"
        : !css.stable
          ? "this composition has styles that may depend on the cut"
          : undefined;

  const saved = new Map(parsed.timeline.clips.map((clip) => [clip.id, clip]));
  const sameWindow = (attrs: SourceElement["attrs"], clip: Clip) => {
    const seconds = (name: string, expected: number, optional = false) =>
      attrs[name] === undefined
        ? optional && expected === 0
        : parseNumeric(attrs[name]) === expected;
    const sourceStart =
      attrs["data-playback-start"] === undefined
        ? "data-media-start"
        : "data-playback-start";
    const automation = attrs["data-automation"];
    return (
      attrs["data-end"] === undefined &&
      seconds("data-start", toSeconds(clip.start, fps)) &&
      seconds("data-duration", toSeconds(clip.duration, fps)) &&
      !(
        attrs["data-media-start"] !== undefined &&
        attrs["data-playback-start"] !== undefined
      ) &&
      (seconds(sourceStart, clip.mediaStart ?? 0, true) ||
        // A sped-up clip's source start written between two frames' source times reads as the
        // nearest one the timeline can hold, a microsecond away. The element still plays as the clip.
        (attrs[sourceStart] !== undefined &&
          saved.get(attrs.id ?? "")?.mediaStart === clip.mediaStart)) &&
      seconds("data-fade-in", toSeconds(clip.fadeIn, fps), true) &&
      seconds("data-fade-out", toSeconds(clip.fadeOut, fps), true) &&
      (attrs[KEYFRAMES_ATTRIBUTE] ?? null) ===
        keyframesAttribute(clip.keyframes, fps) &&
      Bun.deepEquals(
        automation ? JSON.parse(automation) : null,
        clip.automation ? JSON.parse(clip.automation) : null,
      )
    );
  };
  let stored: Timeline | undefined;
  return (pairs: readonly [Clip, Clip][]) => {
    for (const [from, to] of pairs) {
      const refuse = (reason: string) =>
        `Can't join ${clipName(to)} because ${reason}.`;
      const a = parsed.elements.get(from.id);
      const b = parsed.elements.get(to.id);
      if (!a || !b) return refuse("the source pieces must already be saved");
      const at = parsed.root.children.indexOf(a);
      if (
        a.tag !== b.tag ||
        !["video", "audio"].includes(a.tag) ||
        a.inner ||
        b.inner ||
        !parsed.nodes[a.index]?.own[1] ||
        !parsed.nodes[b.index]?.own[1] ||
        !a.attrs.src ||
        !b.attrs.src ||
        at < 0 ||
        parsed.root.children[at + 1] !== b ||
        parsed.html.slice(a.end, b.start).trim()
      )
        return refuse(
          "the source must be adjacent, plain media elements in the same composition",
        );
      const attrsOf = (element: SourceElement, clip: Clip) => {
        const attrs = Object.fromEntries(
          Object.entries(withoutScenePlacement(element.attrs, clip)).filter(
            ([name]) => !joinWindow.has(name),
          ),
        );
        // Compare the gain a preceding setClip will write. Keep untouched source attributes exact.
        if (saved.get(clip.id)?.volume !== clip.volume) {
          if (clip.volume === null) delete attrs["data-volume"];
          else attrs["data-volume"] = String(clip.volume);
        }
        return attrs;
      };
      if (!Bun.deepEquals(attrsOf(a, from), attrsOf(b, to)))
        return refuse(
          "the source elements have different classes, styles, or other attributes",
        );
      if (context) return refuse(context);
      if (
        [a, b].some(
          ({ attrs }) =>
            css.ids.has(attrs.id ?? "") ||
            css.ids.has(attrs["data-hf-id"] ?? ""),
        )
      )
        return refuse("a stylesheet targets one of the source elements by ID");
      if (startReferences.has(from.id) || startReferences.has(to.id))
        return refuse(
          "another element's timing depends on one of these pieces",
        );
      if (
        a.attrs.controls !== undefined ||
        a.attrs["data-fx-chain"] !== undefined
      )
        return refuse(
          "media controls or clip effects may change across the cut",
        );
      const aOrigin = a.attrs["data-sync-origin"];
      const bOrigin = b.attrs["data-sync-origin"];
      if (
        aOrigin !== bOrigin &&
        !(from.link && to.link && aOrigin === from.link && bOrigin === to.link)
      )
        return refuse("the source elements have different sync partners");
      let stable = true;
      let absolute = false;
      try {
        transformStyleAttribute({
          code: Buffer.from(a.attrs.style ?? ""),
          visitor: {
            Declaration(declaration) {
              if (!staticPaintProperties.has(propertyName(declaration)))
                stable = false;
              if (declaration.property === "position")
                absolute =
                  declaration.value.type === "absolute" ||
                  declaration.value.type === "fixed";
            },
            Url({ url }) {
              if (url.startsWith("#")) stable = false;
            },
          },
        });
      } catch {
        stable = false;
      }
      if (!stable || (a.tag === "video" && !absolute))
        return `${clipName(to)} stays split to preserve the layout.`;
      // Each element is checked against the clip it was read as: an earlier command in the batch,
      // such as the ripple trim a Script restore makes before rejoining, may have moved it since.
      const read = (clip: Clip) =>
        (stored ??= storedTimeline(
          parsed.timeline,
          compositionSize(parsed.root),
        )).clips.find(({ id }) => id === clip.id) ?? clip;
      if (!sameWindow(a.attrs, read(from)) || !sameWindow(b.attrs, read(to)))
        return refuse(
          "the source timing, fades, or animation do not match the timeline cut",
        );
    }
  };
}
