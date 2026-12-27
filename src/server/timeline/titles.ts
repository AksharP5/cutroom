import { toFrames, toSeconds } from "../../shared/timeline/apply";
import { transform } from "lightningcss";
import { TitleSchema } from "../../shared/timeline/schema";
import type { Fps, Title } from "../../shared/timeline/schema";
import { PROJECT_FONT } from "../../shared/fonts";
import { KEYFRAME_ANIMATION } from "./keyframes";
import { REGION_ANIMATION } from "../../shared/timeline/regionStyle";
import { cornersCss } from "../../shared/timeline/elementStyle";
import { LOWER_THIRD_INSET } from "../../shared/safeZones";
import { readCorners } from "./style";

/** Marks an element as a Cutroom title; the value is the attribute format's version. */
export const TITLE_ATTRIBUTE = "data-cutroom-title";
const TITLE_VERSION = "1";

/**
 * The one stylesheet that turns a title's attributes into its layout, look and motion. It reads
 * the clip's own `data-duration`, so a trim keeps the exit on the last frame without a rewrite,
 * and it holds no script: the runtime's CSS adapter seeks these animations in clip-local time in
 * preview and render alike. Typed `attr()` needs Chromium 133 or newer.
 *
 * Motion is on `transform`, `opacity` and `clip-path`; Position offsets use `translate`, so the
 * two compose. Keyframe names are part of saved projects: bump the version to change them.
 */
const LOWER_THIRD = `bottom:calc(${LOWER_THIRD_INSET.vertical}% + ${LOWER_THIRD_INSET.wide - LOWER_THIRD_INSET.vertical}% * var(--cutroom-title-wide,1))`;
const TITLE_RULES = [
  "@keyframes cutroom-title-fade-in{from{opacity:0}}",
  "@keyframes cutroom-title-fade-out{to{opacity:0}}",
  "@keyframes cutroom-title-slide-in{from{opacity:0;transform:translateY(var(--cutroom-title-travel))}to{transform:none}}",
  "@keyframes cutroom-title-slide-out{from{transform:none}to{opacity:0;transform:translateY(var(--cutroom-title-travel))}}",
  "@keyframes cutroom-title-scale-in{from{opacity:0;transform:scale(.9)}to{transform:none}}",
  "@keyframes cutroom-title-scale-out{from{transform:none}to{opacity:0;transform:scale(.9)}}",
  // A wipe's edges reach past the box by the shadow and stroke, so neither is cut while it runs.
  "@keyframes cutroom-title-wipe-in{from{clip-path:inset(var(--cutroom-title-reach) calc(100% - var(--cutroom-title-reach)) var(--cutroom-title-reach) var(--cutroom-title-reach))}to{clip-path:inset(var(--cutroom-title-reach))}}",
  "@keyframes cutroom-title-wipe-out{from{clip-path:inset(var(--cutroom-title-reach))}to{clip-path:inset(var(--cutroom-title-reach) var(--cutroom-title-reach) var(--cutroom-title-reach) calc(100% - var(--cutroom-title-reach)))}}",
  `[${TITLE_ATTRIBUTE}]{` +
    "position:absolute;margin:0;width:fit-content;max-width:88%;line-height:1.15;" +
    "font-size:attr(data-title-size type(<length>),64px);" +
    "font-weight:attr(data-title-weight type(<number>),600);" +
    "color:attr(data-title-color type(<color>),#fff);" +
    "--cutroom-title-travel:.6em;" +
    // Zero without a shadow or stroke, so a plain title's wipe clips to its box as it always has.
    "--cutroom-title-reach:calc(-1*(var(--cutroom-title-shadow-reach,0px) + var(--cutroom-title-stroke-reach,0px)));" +
    "--cutroom-title-length:attr(data-duration type(<number>),0);" +
    "--cutroom-title-in:0;--cutroom-title-out:0;" +
    "--cutroom-title-in-name:none;--cutroom-title-out-name:none;" +
    // An entrance and exit longer than the clip shrink together, as audio fades do.
    "--cutroom-title-fit:min(1,var(--cutroom-title-length)/max(var(--cutroom-title-in) + var(--cutroom-title-out),.001));" +
    // A keyframed title's own animation comes first, so the entrance and exit draw over it.
    `animation-name:${KEYFRAME_ANIMATION.name},var(--cutroom-title-in-name),var(--cutroom-title-out-name),${REGION_ANIMATION.name};` +
    `animation-duration:${KEYFRAME_ANIMATION.duration},calc(var(--cutroom-title-in)*var(--cutroom-title-fit)*1s),calc(var(--cutroom-title-out)*var(--cutroom-title-fit)*1s),${REGION_ANIMATION.duration};` +
    `animation-delay:${KEYFRAME_ANIMATION.delay},0s,calc((var(--cutroom-title-length) - var(--cutroom-title-out)*var(--cutroom-title-fit))*1s),${REGION_ANIMATION.delay};` +
    `animation-iteration-count:${KEYFRAME_ANIMATION.iterations},1,1,${REGION_ANIMATION.iterations};` +
    `animation-fill-mode:${KEYFRAME_ANIMATION.fill},backwards,forwards,${REGION_ANIMATION.fill};` +
    `animation-timing-function:${KEYFRAME_ANIMATION.timing},cubic-bezier(.16,1,.3,1),cubic-bezier(.7,0,.84,0),${REGION_ANIMATION.timing};` +
    `animation-composition:replace,replace,replace,${REGION_ANIMATION.composition}}`,
  "[data-title-plate]{background:attr(data-title-plate type(<color>));padding:.35em .6em;border-radius:.1em}",
  "[data-title-shadow]{text-shadow:0 .06em attr(data-title-shadow-blur type(<length>),0px) attr(data-title-shadow type(<color>),#000);--cutroom-title-shadow-reach:calc(attr(data-title-shadow-blur type(<length>),0px) + .06em)}",
  // The stroke is painted under the letters, so its outer half is the outline the user set.
  "[data-title-stroke]{-webkit-text-stroke:calc(2*attr(data-title-stroke-width type(<length>),0px)) attr(data-title-stroke type(<color>),#000);paint-order:stroke fill;--cutroom-title-stroke-reach:attr(data-title-stroke-width type(<length>),0px)}",
  '[data-title-align="center"]{text-align:center}',
  '[data-title-align="right"]{text-align:right}',
  // 1 inside a wide or square composition and 0 inside a vertical one.
  "[data-composition-id][data-width][data-height]{--cutroom-title-wide:clamp(0,attr(data-width type(<number>)) - attr(data-height type(<number>)) + 1,1)}",
  `[data-title-position="lower-left"]{left:6%;${LOWER_THIRD}}`,
  `[data-title-position="lower-center"]{left:0;right:0;${LOWER_THIRD};margin-inline:auto}`,
  `[data-title-position="lower-right"]{right:6%;${LOWER_THIRD}}`,
  '[data-title-position="center"]{inset:0;margin:auto;height:fit-content}',
  '[data-title-position="top"]{left:0;right:0;top:8%;margin-inline:auto;--cutroom-title-travel:-.6em}',
  ...(["fade", "slide", "scale", "wipe"] as const).flatMap((preset) => [
    `[data-title-in="${preset}"]{--cutroom-title-in:attr(data-title-in-duration type(<number>),0);--cutroom-title-in-name:cutroom-title-${preset}-in}`,
    `[data-title-out="${preset}"]{--cutroom-title-out:attr(data-title-out-duration type(<number>),0);--cutroom-title-out-name:cutroom-title-${preset}-out}`,
  ]),
];

/**
 * Rules only a title that uses them brings, so a sheet written before they existed still matches
 * the one Cutroom writes for the same titles, which the fast export checks.
 */
const USED_RULES = [
  {
    used: (title: Title) => title.italic,
    css: "[data-title-italic]{font-style:italic}",
  },
  {
    used: (title: Title) => title.radius !== null,
    css: "[data-title-radius]{border-radius:attr(data-title-radius type(<length>+),0px)}",
  },
];

/**
 * The stylesheet block for a composition whose titles use `fonts`. Each family gets a literal
 * rule, because HyperFrames resolves the fonts a render needs from `font-family` values it can
 * read. A family passed the title schema, so it holds no quote, backslash or markup.
 */
export const titleStyle = (
  fonts: Iterable<string>,
  declared: readonly string[] = [],
  titles: readonly Title[] = [],
) =>
  `<style data-cutroom-titles="${TITLE_VERSION}">\n${[
    ...TITLE_RULES,
    ...USED_RULES.flatMap(({ used, css }) => (titles.some(used) ? [css] : [])),
    `[${TITLE_ATTRIBUTE}]{font-family:${defaultFontFamily(declared)}}`,
    ...[...new Set(fonts)]
      .sort()
      .map(
        (font) =>
          `[data-title-font="${font}"]{font-family:"${font}",sans-serif}`,
      ),
  ].join("\n")}\n</style>`;

type Attributes = Readonly<Record<string, string | undefined>>;

const pixels = (value: string | undefined) =>
  value && /^\d+px$/.test(value) ? Number.parseInt(value, 10) : value;

const seconds = (value: string | undefined, fps: Fps) =>
  value !== undefined && /^\d+(?:\.\d+)?$/.test(value)
    ? toFrames(Number(value), fps)
    : Number.NaN;

const FIELD_ATTRIBUTES: Record<string, string> = {
  position: "data-title-position",
  font: "data-title-font",
  size: "data-title-size",
  weight: "data-title-weight",
  italic: "data-title-italic",
  color: "data-title-color",
  align: "data-title-align",
  plate: "data-title-plate",
  radius: "data-title-radius",
  shadow: "data-title-shadow",
  "shadow.color": "data-title-shadow",
  "shadow.blur": "data-title-shadow-blur",
  stroke: "data-title-stroke",
  "stroke.color": "data-title-stroke",
  "stroke.width": "data-title-stroke-width",
  "in.preset": "data-title-in",
  "in.frames": "data-title-in-duration",
  "out.preset": "data-title-out",
  "out.frames": "data-title-out-duration",
};

/**
 * A title's settings from its element, or why they cannot be read. An element is a title only when
 * every attribute passes the same schema commands do, so a hand-edited value never reaches the
 * inspector or a later write.
 */
export function readTitle(
  attrs: Attributes,
  fps: Fps,
  fonts: ReadonlySet<string>,
): { title: Title } | { reason: string } | null {
  if (attrs[TITLE_ATTRIBUTE] === undefined) return null;
  const weight = attrs["data-title-weight"];
  const radius = attrs["data-title-radius"];
  const shadow = attrs["data-title-shadow"];
  const stroke = attrs["data-title-stroke"];
  const parsed = TitleSchema.safeParse({
    position: attrs["data-title-position"],
    font: attrs["data-title-font"] ?? null,
    size: pixels(attrs["data-title-size"]),
    weight: weight && /^\d+$/.test(weight) ? Number(weight) : weight,
    italic: attrs["data-title-italic"] !== undefined,
    color: attrs["data-title-color"],
    align: attrs["data-title-align"],
    plate: attrs["data-title-plate"] ?? null,
    radius: radius === undefined ? null : readCorners(radius),
    shadow:
      shadow === undefined
        ? null
        : { color: shadow, blur: pixels(attrs["data-title-shadow-blur"]) },
    stroke:
      stroke === undefined
        ? null
        : { color: stroke, width: pixels(attrs["data-title-stroke-width"]) },
    in: {
      preset: attrs["data-title-in"],
      frames: seconds(attrs["data-title-in-duration"], fps),
    },
    out: {
      preset: attrs["data-title-out"],
      frames: seconds(attrs["data-title-out-duration"], fps),
    },
  });
  if (parsed.success) {
    const font = parsed.data.font;
    if (font !== null && !fonts.has(font))
      return { reason: undeclaredFontReason(font, fonts) };
    return { title: parsed.data };
  }
  const attribute =
    FIELD_ATTRIBUTES[parsed.error.issues[0]!.path.join(".")] ?? TITLE_ATTRIBUTE;
  return {
    reason: `This title's ${attribute} is ${attrs[attribute] === undefined ? "missing" : "not a value Cutroom writes"}. Edit it in the source.`,
  };
}

export const undeclaredFontReason = (
  font: string,
  declared: ReadonlySet<string>,
) =>
  declared.size
    ? `No @font-face rule in this project declares "${font}". Declared fonts: ${[...declared].join(", ")}.`
    : `No @font-face rule in this project declares "${font}", or any other font. Leave the font unset.`;

/** Every attribute of a title, in the order a new title is written. Null removes one. */
export function titleAttributes(
  title: Title,
  fps: Fps,
): [name: string, value: string | null][] {
  return [
    [TITLE_ATTRIBUTE, TITLE_VERSION],
    ["data-title-position", title.position],
    ["data-title-font", title.font],
    ["data-title-size", `${title.size}px`],
    ["data-title-weight", String(title.weight)],
    ["data-title-italic", title.italic ? "" : null],
    ["data-title-color", title.color],
    ["data-title-align", title.align],
    ["data-title-plate", title.plate],
    [
      "data-title-radius",
      title.radius === null ? null : cornersCss(title.radius),
    ],
    ["data-title-shadow", title.shadow?.color ?? null],
    ["data-title-shadow-blur", title.shadow ? `${title.shadow.blur}px` : null],
    ["data-title-stroke", title.stroke?.color ?? null],
    [
      "data-title-stroke-width",
      title.stroke ? `${title.stroke.width}px` : null,
    ],
    ["data-title-in", title.in.preset],
    ["data-title-in-duration", String(toSeconds(title.in.frames, fps))],
    ["data-title-out", title.out.preset],
    ["data-title-out-duration", String(toSeconds(title.out.frames, fps))],
  ];
}

/** The stylesheet block Cutroom writes for a document whose top-level clips have these attributes. */
export function writtenTitleStyle(
  html: string,
  clips: readonly Attributes[],
  fps: Fps,
) {
  const declared = declaredFonts(html);
  const known = new Set(declared);
  const titles = clips.flatMap((attrs) => {
    const read = readTitle(attrs, fps, known);
    return read && "title" in read ? [read.title] : [];
  });
  return titleStyle(
    titles.flatMap(({ font }) => font ?? []),
    declared,
    titles,
  );
}

/** Font families a document's own `@font-face` rules declare. */
export function declaredFonts(html: string): string[] {
  const families = new Set<string>();
  for (const [, style] of html.matchAll(
    /<style\b[^>]*>([\s\S]*?)<\/style>/gi,
  )) {
    if (!/@font-face/i.test(style!)) continue;
    try {
      transform({
        filename: "title-fonts.css",
        code: Buffer.from(style!),
        errorRecovery: true,
        visitor: {
          Rule(rule) {
            if (rule.type !== "font-face") return;
            for (const property of rule.value.properties)
              if (property.type === "font-family") families.add(property.value);
          },
        },
      });
    } catch {
      // Unparseable authored CSS cannot establish a font declaration.
    }
  }
  return [...families];
}

export const defaultFontFamily = (declared: readonly string[]) =>
  declared.includes(PROJECT_FONT)
    ? `"${PROJECT_FONT}",sans-serif`
    : "Inter,system-ui,sans-serif";
