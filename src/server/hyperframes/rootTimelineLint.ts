import type { HyperframeLintFinding } from "@hyperframes/core/lint";
import { transform, transformStyleAttribute } from "lightningcss";
import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { PROJECT_FONT_DIR } from "../../shared/fonts";
import { isTimelinePath } from "../../shared/sourcePaths";
import {
  fontFamily,
  styleDeclarations,
} from "../../shared/timeline/elementStyle";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import { REGION_STYLE_ATTRIBUTE } from "../../shared/timeline/regionStyle";
import { bundledGsapFile } from "../library/scripts";
import { starterTimelineCssVersions } from "../projects/store";
import {
  compositionScope,
  parseComposition,
  sourceStackingEdits,
} from "../timeline/composition";
import {
  generatedTimelineStyles,
  staticPaintProperties,
} from "../timeline/joinSource";
import { KEYFRAME_STYLE_ATTRIBUTE } from "../timeline/keyframes";
import { TRANSITION_STYLE_ATTRIBUTE } from "../timeline/transitions";
import { VERSION_SILENT_ATTRIBUTE } from "./silentVersions";

const compiledStyleMarkers = new Set([
  "data-cutroom-titles",
  TRANSITION_STYLE_ATTRIBUTE,
  KEYFRAME_STYLE_ATTRIBUTE,
  REGION_STYLE_ATTRIBUTE,
  "data-cutroom-track-layer",
  "data-cutroom-track-stacking",
]);

const inlineProperties = new Set([
  ...staticPaintProperties,
  ...Object.keys(styleDeclarations({})),
  "font",
  "white-space",
]);

const bootstrap = "assets/vendor/gsap.min.js";

const minify = (css: string) =>
  transform({
    filename: "timeline.css",
    code: Buffer.from(css),
    minify: true,
  }).code.toString();
const starters = new Set(starterTimelineCssVersions.map(minify));

function isTimelineStylesheet(css: string, projectFonts: boolean): boolean {
  try {
    const normalized = minify(css);
    if (!normalized || starters.has(normalized)) return true;
    if (!projectFonts) return false;
    let fontsOnly = true;
    transform({
      filename: "timeline.css",
      code: Buffer.from(css),
      visitor: {
        Rule(rule) {
          if (rule.type !== "font-face") fontsOnly = false;
        },
        Url({ url }) {
          if (!url.startsWith(`${PROJECT_FONT_DIR}/`)) fontsOnly = false;
        },
      },
    });
    return fontsOnly;
  } catch {
    return false;
  }
}

function unsupportedInlineStyle(css: string): string | undefined {
  let unsupported: string | undefined;
  try {
    transformStyleAttribute({
      code: Buffer.from(css),
      visitor: {
        Declaration(declaration) {
          const property =
            declaration.property === "unparsed"
              ? declaration.value.propertyId.property
              : declaration.property === "custom"
                ? declaration.value.name
                : declaration.property;
          if (!inlineProperties.has(property)) unsupported ??= property;
        },
      },
    });
    return unsupported;
  } catch {
    return "invalid CSS";
  }
}

function* elements(
  parent: DefaultTreeAdapterTypes.ParentNode,
): Iterable<DefaultTreeAdapterTypes.Element> {
  for (const node of parent.childNodes) {
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    yield node;
    if (node.tagName === "template" && "content" in node)
      yield* elements(node.content);
    else yield* elements(node);
  }
}

/** Nested scenes share track ordering, but may use their own CSS and scripts. */
export function lintRootTimeline(
  html: string,
  file: string,
): HyperframeLintFinding[] {
  const stacking = sourceStackingEdits(html, compositionScope(file));
  const findings: HyperframeLintFinding[] = stacking.map(
    ({ start, missing, unused }) => ({
      code: "stale_track_stacking",
      severity: "warning",
      file,
      line: html.slice(0, start).split("\n").length,
      message: missing.length
        ? `No stacking rule for data-track-index ${missing.join(", ")}. Clips on these tracks may appear behind lower tracks.`
        : `Stacking rules refer to unused data-track-index values: ${unused.join(", ")}.`,
      fixHint:
        "Open this timeline or save the file in Cutroom to refresh the track order.",
    }),
  );
  if (!isTimelinePath(file)) return findings;
  const source = [
    ...elements(
      parse(html, {
        sourceCodeLocationInfo: true,
        scriptingEnabled: false,
      }),
    ),
  ];
  let generated: ReturnType<typeof generatedTimelineStyles> | undefined;
  const managedStyles = () => {
    if (generated) return generated;
    try {
      // Alternate timelines can use fonts declared in index.html. Here we only compare
      // the generated CSS to the literals it would write for their title attributes.
      const fonts = source.flatMap(({ attrs }) =>
        attrs.flatMap(({ name, value }) =>
          name === "data-title-font" && fontFamily.safeParse(value).success
            ? [value]
            : [],
        ),
      );
      const parsed = parseComposition(html, emptyTimelineSettings(), {
        fonts: new Set(fonts),
      });
      // Track visibility survives in source even when the sidecar settings are absent.
      const hidden = new Set(
        parsed.timeline.clips.flatMap(({ id, track }) =>
          parsed.elements.get(id)?.attrs["data-cutroom-track-hidden"] !==
          undefined
            ? [track]
            : [],
        ),
      );
      return (generated = generatedTimelineStyles({
        ...parsed,
        timeline: {
          ...parsed.timeline,
          tracks: parsed.timeline.tracks.map((track) =>
            hidden.has(track.index) ? { ...track, enabled: false } : track,
          ),
        },
      }));
    } catch {
      // HyperFrames reports structural errors. Unreadable markup has no derived styles.
      return (generated = new Set());
    }
  };

  const inlineStyles = new Map<string, string | undefined>();
  for (const { tagName, attrs, sourceCodeLocation: location } of source) {
    if (!location) continue;
    const values = Object.fromEntries(
      attrs.map(({ name, value }) => [name, value]),
    );
    const note = (
      kind: "script" | "handler" | "stylesheet" | "inline_style",
      message: string,
      fixHint: string,
      line = location.startLine,
    ) =>
      findings.push({
        code: `cutroom_root_timeline_${kind}`,
        severity: "info",
        file,
        line,
        elementId: values.id,
        message,
        fixHint,
      });
    const silent =
      tagName === "video"
        ? values["data-has-audio"] === "false" &&
          values[VERSION_SILENT_ATTRIBUTE] === undefined
        : tagName !== "audio" && values["data-composition-src"] === undefined;
    const fade = ["data-fade-in", "data-fade-out"].find(
      (name) => Number(values[name]) > 0,
    );
    if (silent && fade)
      findings.push({
        code: "fade_without_sound",
        severity: "warning",
        file,
        line: location.attrs?.[fade]?.startLine ?? location.startLine,
        elementId: values.id,
        message: `${fade} fades sound only, and this clip has none, so its picture does not fade.`,
        fixHint:
          "Fade the picture with opacity keyframes, or set a title's entrance and exit.",
      });
    const content =
      tagName === "style" || tagName === "script"
        ? html
            .slice(
              location.startTag?.endOffset,
              location.endTag?.startOffset ?? location.endOffset,
            )
            .trim()
        : "";
    if (tagName === "script") {
      // This conventional bootstrap slot is also used by the offline scene authoring recipe.
      const src = values.src ?? "";
      const loadsGsap =
        src.replace(/^\.\//, "") === bootstrap ||
        bundledGsapFile(src) === "gsap.min.js";
      if (!loadsGsap || content)
        note(
          "script",
          "Move custom JavaScript into a scene file.",
          "Save the script with its markup under compositions/ and place the scene as a clip on this timeline.",
        );
    }
    if (
      (tagName === "link" &&
        values.rel?.toLowerCase().split(/\s+/).includes("stylesheet")) ||
      (tagName === "style" &&
        content &&
        !stacking.some(({ start }) => start === location.startOffset) &&
        !(
          attrs.some(({ name }) => compiledStyleMarkers.has(name)) &&
          managedStyles().has(
            html
              .slice(location.startOffset, location.endOffset)
              .replaceAll("\r\n", "\n"),
          )
        ) &&
        !isTimelineStylesheet(
          content,
          values["data-cutroom-fonts"] !== undefined,
        ))
    ) {
      note(
        "stylesheet",
        "Move custom stylesheets into a scene file.",
        "Use the timeline inspector for clip styling, or put this stylesheet with the markup it styles under compositions/.",
      );
    }
    for (const { name, value } of attrs) {
      const line = location.attrs?.[name]?.startLine;
      if (
        /^on[a-z]/i.test(name) ||
        (["href", "src", "action", "formaction"].includes(name) &&
          /^javascript:/i.test(value.replace(/[\u0000-\u0020]/g, "")))
      ) {
        note(
          "handler",
          `Move JavaScript in the ${name} attribute into a scene file.`,
          "Put the element and its event handler in a scene under compositions/.",
          line,
        );
      }
      if (name !== "style") continue;
      if (!inlineStyles.has(value))
        inlineStyles.set(value, unsupportedInlineStyle(value));
      const unsupported = inlineStyles.get(value);
      if (unsupported)
        note(
          "inline_style",
          `Move custom inline CSS (${unsupported}) into a scene file.`,
          "Use the timeline inspector for clip style and motion, or put the element and its CSS in a scene under compositions/.",
          line,
        );
    }
  }
  return findings.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}
