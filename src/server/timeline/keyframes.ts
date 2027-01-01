import { toFrames, toSeconds } from "../../shared/timeline/apply";
import {
  KEYFRAME_EASES,
  KEYFRAME_PROPERTIES,
  KeyframesSchema,
} from "../../shared/timeline/schema";
import type {
  Fps,
  KeyframeEase,
  KeyframeProperty,
  Keyframes,
  NamedEase,
} from "../../shared/timeline/schema";
import {
  KEYFRAME_ANIMATION,
  keyframeCss,
  trackValueAt,
  tracksOf,
} from "../../shared/timeline/keyframes";
import { byId, REGION_ANIMATION } from "../../shared/timeline/regionStyle";
import { styleDeclarations } from "../../shared/timeline/elementStyle";
import { cropFilter } from "../../shared/timeline/transform";
import { readClipStyle, readElementStyle } from "./style";

export { KEYFRAME_ANIMATION };
import type { KeyframeValues } from "../../shared/timeline/keyframes";

/** A clip's keyframes, in element-local seconds. The stylesheet below draws them. */
export const KEYFRAMES_ATTRIBUTE = "data-cutroom-keyframes";
export const KEYFRAME_STYLE_ATTRIBUTE = "data-cutroom-keyframe-style";
const STYLE_VERSION = "1";

/** Each value's numbers in the attribute, in order, and back. */
const FORMATS: {
  [P in KeyframeProperty]: {
    numbers(value: KeyframeValues[P]): number[];
    value(numbers: number[]): unknown;
  };
} = {
  position: {
    numbers: ({ x, y }) => [x, y],
    value: ([x, y]) => ({ x, y }),
  },
  scale: {
    numbers: ({ x, y }) => [x, y],
    value: ([x, y]) => ({ x, y }),
  },
  rotation: {
    numbers: (degrees) => [degrees],
    value: ([degrees]) => degrees,
  },
  crop: {
    numbers: ({ top, right, bottom, left }) => [top, right, bottom, left],
    value: ([top, right, bottom, left]) => ({ top, right, bottom, left }),
  },
  opacity: {
    numbers: (opacity) => [opacity],
    value: ([opacity]) => opacity,
  },
};
const ARITY: Record<KeyframeProperty, number> = {
  position: 2,
  scale: 2,
  rotation: 1,
  crop: 4,
  opacity: 1,
};

/** The attribute for keyframes at element-local frames; null for none. */
export function keyframesAttribute(
  keyframes: Keyframes | null,
  fps: Fps,
): string | null {
  if (!keyframes) return null;
  const tracks = tracksOf({ keyframes });
  const track = <P extends KeyframeProperty>(property: P) =>
    tracks[property]?.map(({ frame, value, ease }) =>
      [
        toSeconds(frame, fps),
        ...FORMATS[property].numbers(value),
        ...(ease === "linear" ? [] : [String(ease)]),
      ].join(" "),
    );
  return (
    KEYFRAME_PROPERTIES.flatMap((property) => {
      const keyframes = track(property);
      return keyframes ? [`${property} ${keyframes.join(", ")}`] : [];
    }).join("; ") || null
  );
}

const numeric = (token: string) =>
  /^-?\d+(?:\.\d+)?$/.test(token) ? Number(token) : Number.NaN;

/**
 * Keyframes at element-local frames from the attribute, or null when it is absent or is not one
 * Cutroom writes. Every value passes the schema, so only numbers and known eases reach CSS.
 */
export function readKeyframes(
  attribute: string | undefined,
  fps: Fps,
): Keyframes | null {
  if (attribute === undefined) return null;
  const tracks: Record<string, unknown[]> = {};
  for (const part of attribute.split("; ")) {
    const [, name, list] = /^([a-z]+) (.+)$/.exec(part) ?? [];
    const property = KEYFRAME_PROPERTIES.find((known) => known === name);
    if (!property || !list || tracks[property]) return null;
    tracks[property] = list.split(", ").map((keyframe) => {
      const tokens = keyframe.split(" ");
      const last = tokens.at(-1)!;
      const ease =
        KEYFRAME_EASES.find((known) => known === last) ??
        (last.includes(",") ? last.split(",").map(numeric) : undefined);
      if (ease) tokens.pop();
      const [seconds, ...numbers] = tokens.map(numeric);
      return {
        frame: seconds === undefined ? Number.NaN : toFrames(seconds, fps),
        value:
          numbers.length === ARITY[property]
            ? FORMATS[property].value(numbers)
            : null,
        ease: ease ?? "linear",
      };
    });
  }
  const parsed = KeyframesSchema.safeParse(tracks);
  return parsed.success && Object.keys(parsed.data).length ? parsed.data : null;
}

const TIMING = {
  linear: "linear",
  "ease-in": "ease-in",
  "ease-out": "ease-out",
  "ease-in-out": "ease-in-out",
  hold: "steps(1,end)",
} satisfies Record<NamedEase, string>;
const timing = (ease: KeyframeEase) =>
  typeof ease === "string" ? TIMING[ease] : `cubic-bezier(${ease})`;

// A zoom over the clip runs after its keyframes, adding onto the position they draw.
const BASE_RULE =
  `:where([${KEYFRAMES_ATTRIBUTE}]){` +
  `animation-name:${KEYFRAME_ANIMATION.name},${REGION_ANIMATION.name};` +
  `animation-duration:${KEYFRAME_ANIMATION.duration},${REGION_ANIMATION.duration};` +
  `animation-delay:${KEYFRAME_ANIMATION.delay},${REGION_ANIMATION.delay};` +
  `animation-iteration-count:${KEYFRAME_ANIMATION.iterations},${REGION_ANIMATION.iterations};` +
  `animation-fill-mode:${KEYFRAME_ANIMATION.fill},${REGION_ANIMATION.fill};` +
  `animation-timing-function:${KEYFRAME_ANIMATION.timing},${REGION_ANIMATION.timing};` +
  `animation-composition:replace,${REGION_ANIMATION.composition}}`;

const number = (value: number) => String(Number(value.toFixed(6)) + 0);
/** Seconds by which a held value gives way before the next keyframe's time. */
const HOLD_LEAD = 2e-6;

type Attributes = Readonly<Record<string, string | null | undefined>>;
/** A clip cropped ahead of its shadow whose crop or brightness the stylesheet animates. */
interface CroppedShadow {
  id: string;
  /** Its crop's filter, unless keyframes move the crop. */
  crop: string | null;
  /** Its keyframes, when they move the crop. */
  motion: string | null;
  /** Its shadow and blur. */
  shadow: string;
  dips: (keyof typeof DIPS)[];
}

/** The clips among these elements whose cropped shadow the stylesheet animates, in id order. */
export const croppedShadows = (elements: Iterable<Attributes>) =>
  [...elements]
    .flatMap((attrs): CroppedShadow[] => {
      const { id } = attrs;
      const inline = attrs["style"] ?? undefined;
      if (!id || !inline?.includes("drop-shadow(")) return [];
      const style = readElementStyle(inline);
      const { filter: shadow } = styleDeclarations(style);
      if (!style.shadow || !shadow) return [];
      const keyframes = attrs[KEYFRAMES_ATTRIBUTE];
      const motion =
        keyframes && /(?:^|; )crop /.test(keyframes) ? keyframes : null;
      const { crop } = readClipStyle(inline);
      const dips = (["in", "out"] as const).filter(
        (edge) => attrs[`data-transition-${edge}`] === "dip",
      );
      return motion || (dips.length && crop)
        ? [{ id, crop: crop && cropFilter(crop), motion, shadow, dips }]
        : [];
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));

/** `adjustmentCapture` sets a crop of its own, as the canvas it draws clips in needs one. */
const CROPPED =
  "var(--cutroom-crop-inside,var(--cutroom-crop)) var(--cutroom-shadow)";
const DIMMED = `from,to{filter:${CROPPED} brightness(var(--cutroom-dim))}`;
/**
 * The transitions' dips for a clip cropped by a filter, which a dip's own filter would replace.
 * A list with a `url()` can't ease either, so its brightness is a number that can.
 */
const DIPS = {
  in: `@keyframes cutroom-dip-in-cropped{0%{opacity:0;animation-timing-function:steps(1,end)}50%,to{opacity:1}0%,50%{--cutroom-dim:0}to{--cutroom-dim:1}${DIMMED}}`,
  out: `@keyframes cutroom-dip-out-cropped{50%{opacity:1;animation-timing-function:steps(1,start)}to{opacity:0}0%{--cutroom-dim:1}50%,to{--cutroom-dim:0}${DIMMED}}`,
};

function croppedShadowRules(clips: readonly CroppedShadow[], fps: Fps) {
  const edges = (["in", "out"] as const).filter((edge) =>
    clips.some(({ dips }) => dips.includes(edge)),
  );
  return [
    ...(edges.length
      ? [
          '@property --cutroom-dim{syntax:"<number>";inherits:false;initial-value:1}',
          ...edges.map((edge) => DIPS[edge]),
        ]
      : []),
    ...clips.flatMap(({ id, crop, motion, shadow, dips }) => [
      `${byId(id)}{${crop ? `--cutroom-crop:${crop};` : ""}--cutroom-shadow:${shadow}}`,
      ...dips.map(
        (edge) =>
          `${byId(id)}[data-transition-${edge}="dip"]{--cutroom-transition-${edge}-name:cutroom-dip-${edge}-cropped}`,
      ),
      ...[motion && keyframeRules(motion, fps, id)].filter((rule) => !!rule),
    ]),
  ];
}

/** A filter can't ease between two crops, so each frame of an eased crop holds its own. */
function steppedCrop(track: NonNullable<Keyframes["crop"]>) {
  return track.flatMap((keyframe, index) => {
    const next = track[index + 1];
    const held = { ...keyframe, ease: "hold" as const };
    if (!next || keyframe.ease === "hold") return [held];
    return Array.from({ length: next.frame - keyframe.frame }, (_, offset) => {
      const frame = keyframe.frame + offset;
      const { top, right, bottom, left } = trackValueAt("crop", track, frame);
      const value = {
        top: Number(top.toFixed(2)),
        right: Number(right.toFixed(2)),
        bottom: Number(bottom.toFixed(2)),
        left: Number(left.toFixed(2)),
      };
      return { ...held, frame, value };
    }).filter(
      ({ value }, at, all) =>
        !at || JSON.stringify(value) !== JSON.stringify(all[at - 1]!.value),
    );
  });
}

/** One attribute value's rules: its custom properties and its `@keyframes`. */
function keyframeRules(
  attribute: string,
  fps: Fps,
  /** The one clip to draw these for, its crop ahead of its shadow, instead of every clip. */
  shadowed?: string,
): string | null {
  const keyframes = readKeyframes(attribute, fps);
  if (!keyframes) return null;
  const tracks = tracksOf({ keyframes });
  if (shadowed && tracks.crop) tracks.crop = steppedCrop(tracks.crop);
  const frames = KEYFRAME_PROPERTIES.flatMap(
    (property) => tracks[property]?.map((keyframe) => keyframe.frame) ?? [],
  );
  const at = toSeconds(Math.min(...frames), fps);
  const span = toSeconds(Math.max(...frames), fps) - at || 1;
  const offset = (frame: number) =>
    `${number(((toSeconds(frame, fps) - at) / span) * 100)}%`;
  // A seek to a keyframe's frame lands within a microsecond of its offset, on either side, so a
  // held value gives way a little earlier and stays to the keyframe itself. Frames of an export at
  // another rate stay outside that lead, and ten decimals keep it on long clips.
  const precise = (seconds: number) =>
    `${Number((((seconds - at) / span) * 100).toFixed(10)) + 0}%`;
  const held = (frame: number) =>
    `${precise(toSeconds(frame, fps) - HOLD_LEAD)},${precise(toSeconds(frame, fps))}`;
  const blocks = <P extends KeyframeProperty>(
    property: P,
    css = (value: KeyframeValues[P]) => keyframeCss(property, value).join(":"),
  ) => {
    const track = tracks[property];
    if (!track) return [];
    const [first, last] = [track[0]!, track.at(-1)!];
    // Each property holds its first and last value over the whole animation.
    return [
      ...(toSeconds(first.frame, fps) > at ? [`0%{${css(first.value)}}`] : []),
      ...track.map(
        (keyframe, index) =>
          `${track[index - 1]?.ease === "hold" ? held(keyframe.frame) : offset(keyframe.frame)}{${css(keyframe.value)};animation-timing-function:${timing(keyframe.ease)}}`,
      ),
      ...(toSeconds(last.frame, fps) < at + span
        ? [`100%{${css(last.value)}}`]
        : []),
    ];
  };
  const name = `cutroom-keyframes-${shadowed ? "cropped-" : ""}${Bun.hash(attribute).toString(36)}`;
  const selector = `${shadowed ? byId(shadowed) : ""}[${KEYFRAMES_ATTRIBUTE}="${attribute}"]`;
  const drawn = KEYFRAME_PROPERTIES.flatMap((property) =>
    shadowed && property === "crop"
      ? [
          ...blocks("crop", (crop) => `--cutroom-crop:${cropFilter(crop)}`),
          `from,to{filter:${CROPPED}}`,
        ]
      : blocks(property),
  );
  // The attribute holds only numbers, property and ease names, spaces, commas and semicolons.
  return (
    `${selector}{--cutroom-keyframes:${name};--cutroom-keyframes-at:${number(at)};--cutroom-keyframes-span:${number(span)}}\n` +
    `@keyframes ${name}{${drawn.join("")}}`
  );
}

/** The stylesheet block that draws these attribute values, or null when no clip has keyframes. */
export function keyframeStyle(
  attributes: Iterable<string>,
  fps: Fps,
  shadows: readonly CroppedShadow[] = [],
): string | null {
  const rules = [...new Set(attributes)]
    .sort()
    .flatMap((attribute) => keyframeRules(attribute, fps) ?? []);
  const cropped = croppedShadowRules(shadows, fps);
  if (!rules.length && !cropped.length) return null;
  return `<style ${KEYFRAME_STYLE_ATTRIBUTE}="${STYLE_VERSION}">\n${[...(rules.length ? [BASE_RULE] : []), ...rules, ...cropped].join("\n")}\n</style>`;
}
