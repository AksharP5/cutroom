import {
  parseAutomation,
  serializeAutomation,
} from "@hyperframes/core/audio-automation";
import { toFrames, toSeconds } from "../../shared/timeline/apply";
import { crossfadeAutomation } from "../../shared/timeline/element";
import { TransitionSchema } from "../../shared/timeline/schema";
import { CLIP_LENGTH } from "../../shared/timeline/keyframes";
import { KEYFRAME_ANIMATION } from "./keyframes";
import { REGION_ANIMATION } from "../../shared/timeline/regionStyle";
import type { Clip, Fps, Transition } from "../../shared/timeline/schema";

const STYLE_VERSION = "1";
export const TRANSITION_STYLE_ATTRIBUTE = "data-cutroom-transitions";

type Edge = "in" | "out";
const name = (edge: Edge, part = "") => `data-transition-${edge}${part}`;
const selector = `[${name("in")}],[${name("out")}]`;

/**
 * The one stylesheet that draws every transition from its clips' attributes. Each clip's element
 * already runs across the whole transition, so this only ramps the picture in clip-local time:
 * the runtime's CSS adapter seeks these animations in preview and render alike, with no script.
 *
 * A cross dissolve fades only the clip drawn on top, which is the later one in the document, so
 * the earlier one is marked `-under` and holds. A dip takes the outgoing clip to black and hides it
 * halfway, then brings the incoming clip up from black, so their order does not matter. Typed
 * `attr()` needs Chromium 133 or newer. Keyframe names are part of saved projects: bump the
 * version to change them.
 */
const RULES = [
  "@keyframes cutroom-dissolve-in{from{opacity:0}}",
  "@keyframes cutroom-dissolve-out{to{opacity:0}}",
  "@keyframes cutroom-dip-in{0%{opacity:0;filter:brightness(0);animation-timing-function:steps(1,end)}50%{opacity:1;filter:brightness(0)}to{opacity:1;filter:brightness(1)}}",
  "@keyframes cutroom-dip-out{0%{filter:brightness(1)}50%{opacity:1;filter:brightness(0);animation-timing-function:steps(1,start)}to{opacity:0;filter:brightness(0)}}",
  `${selector}{` +
    `--cutroom-transition-length:${CLIP_LENGTH};` +
    "--cutroom-transition-in:0;--cutroom-transition-out:0;" +
    "--cutroom-transition-in-name:none;--cutroom-transition-out-name:none;" +
    // A keyframed clip's own animation comes first, so the transition draws over it.
    `animation-name:${KEYFRAME_ANIMATION.name},var(--cutroom-transition-in-name),var(--cutroom-transition-out-name),${REGION_ANIMATION.name};` +
    `animation-duration:${KEYFRAME_ANIMATION.duration},calc(var(--cutroom-transition-in)*1s),calc(var(--cutroom-transition-out)*1s),${REGION_ANIMATION.duration};` +
    `animation-delay:${KEYFRAME_ANIMATION.delay},0s,calc((var(--cutroom-transition-length) - var(--cutroom-transition-out))*1s),${REGION_ANIMATION.delay};` +
    `animation-iteration-count:${KEYFRAME_ANIMATION.iterations},1,1,${REGION_ANIMATION.iterations};` +
    `animation-fill-mode:${KEYFRAME_ANIMATION.fill},none,forwards,${REGION_ANIMATION.fill};` +
    `animation-timing-function:${KEYFRAME_ANIMATION.timing},linear,linear,${REGION_ANIMATION.timing};` +
    `animation-composition:replace,replace,replace,${REGION_ANIMATION.composition}}`,
  ...(["dissolve", "dip"] as const).flatMap((kind) =>
    (["in", "out"] as const).map(
      (edge) =>
        `[${name(edge)}="${kind}"]${kind === "dissolve" ? `:not([${name(edge, "-under")}])` : ""}{--cutroom-transition-${edge}:attr(${name(edge, "-duration")} type(<number>),0);--cutroom-transition-${edge}-name:cutroom-${kind}-${edge}}`,
    ),
  ),
];

export const TRANSITION_CSS = RULES.join("\n");
export const transitionStyle = () =>
  `<style ${TRANSITION_STYLE_ATTRIBUTE}="${STYLE_VERSION}">\n${TRANSITION_CSS}\n</style>`;

// The runtime seeks every named animation, even on audio without visible controls.
// Tie the generated selector's specificity and keep any following author rules last.
export const HIDDEN_AUDIO_RULE = `\n:where(audio:not([controls])):is(${selector}){animation-name:none}`;
const sheets = [TRANSITION_CSS, RULES.join("\r\n")];
export function previewTransitionCss(
  text: string,
  attributes: ReadonlyMap<string, string>,
) {
  const rules = sheets.find((sheet) => text.includes(sheet));
  if (!rules) return null;
  const prefix = text.slice(0, text.indexOf(rules));
  // The compiler can merge transitions immediately after the single-line stacking sheet.
  const generated = attributes.has("data-cutroom-track-stacking")
    ? /^@layer cutroom-tracks\{[^\r\n/]*\}\s+$/.test(prefix)
    : attributes.get(TRANSITION_STYLE_ATTRIBUTE) === STYLE_VERSION &&
      !prefix.trim();
  if (!generated) return null;
  return {
    text: text.replace(rules, `${rules}${HIDDEN_AUDIO_RULE}`),
    before: prefix,
    after: text.slice(prefix.length + rules.length),
  };
}

type Attributes = Readonly<Record<string, string | undefined>>;

/**
 * A clip's transitions from its element. An edge whose attributes are not ones Cutroom writes is
 * no transition, so the element reads as the clip it is.
 */
export function readTransitions(
  attrs: Attributes,
  fps: Fps,
): Record<Edge, Transition | null> {
  const read = (edge: Edge) => {
    const kind = attrs[name(edge)];
    if (kind === undefined) return null;
    const seconds = attrs[name(edge, "-duration")];
    const parsed = TransitionSchema.safeParse({
      kind,
      duration:
        seconds !== undefined && /^\d+(?:\.\d+)?$/.test(seconds)
          ? toFrames(Number(seconds), fps)
          : Number.NaN,
      alignment: attrs[name(edge, "-align")],
    });
    return parsed.success ? parsed.data : null;
  };
  return { in: read("in"), out: read("out") };
}

/**
 * A clip's picture fades from its element: a dissolve that names no alignment, since no cut
 * holds it. The stylesheet draws it over whatever lies beneath.
 */
export function readPictureFades(attrs: Attributes, fps: Fps) {
  const read = (edge: Edge) => {
    const seconds = attrs[name(edge, "-duration")];
    return attrs[name(edge)] === "dissolve" &&
      attrs[name(edge, "-align")] === undefined &&
      attrs[name(edge, "-under")] === undefined &&
      seconds !== undefined &&
      /^\d+(?:\.\d+)?$/.test(seconds)
      ? toFrames(Number(seconds), fps)
      : 0;
  };
  return { in: read("in"), out: read("out") };
}

/** Every transition attribute of one edge, for its transition or else its picture fade; null removes one. */
export function transitionAttributes(
  edge: Edge,
  transition: Transition | null,
  under: boolean,
  fps: Fps,
  pictureFade = 0,
): [string, string | null][] {
  const length = transition?.duration ?? pictureFade;
  return [
    [name(edge), transition?.kind ?? (pictureFade ? "dissolve" : null)],
    [name(edge, "-duration"), length ? String(toSeconds(length, fps)) : null],
    [name(edge, "-align"), transition?.alignment ?? null],
    [
      name(edge, "-under"),
      transition?.kind === "dissolve" && under ? "" : null,
    ],
  ];
}

/** Whether an element's automation is exactly the crossfade Cutroom writes for its transitions. */
export function isCrossfadeAutomation(
  attribute: string | undefined,
  clip: Clip,
  fps: Fps,
) {
  const generated = crossfadeAutomation(clip, fps);
  if (attribute === undefined || generated === null) return false;
  if (attribute === generated) return true;
  try {
    return serializeAutomation(parseAutomation(attribute)) === generated;
  } catch {
    return false;
  }
}
