import {
  parseSourceDocument,
  STUDIO_SIGNATURE_MANIFEST_PATHS,
} from "@hyperframes/studio-server";
import { scopeCssToComposition } from "@hyperframes/core/compiler";
import { readClipTiming } from "@hyperframes/parsers";
import { isPinnedGsap, unfingerprinted } from "./previewTimingPolicy";
import { lstat, readdir, readFile } from "node:fs/promises";
import { isAtomicTempPath } from "@hyperframes/core/atomic-file";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import {
  defaultTreeAdapter,
  parse,
  parseFragment,
  serialize,
  serializeOuter,
} from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parseFpsWithDefault } from "@hyperframes/core";
import {
  decodeLocal,
  fraction,
  secondsOf,
  subtract,
  windowEnd,
} from "../../shared/timeline/piece";
import { authoredWindow } from "../../shared/timeline/placedMedia";
import type { Fps, Title } from "../../shared/timeline/schema";
import { canonicalText } from "../../shared/timeline/schema";
import {
  declaredFonts,
  readTitle,
  TITLE_ATTRIBUTE,
  titleAttributes,
  titleStyle,
} from "../timeline/titles";
import { defaultTitle } from "../../shared/timeline/title";
import type { PreviewTiming } from "../../shared/preview";
import { LOOK_ATTRIBUTE } from "../../shared/timeline/look";
import { GRADE_ATTRIBUTE } from "../../shared/timeline/grade";
import { REGION_STYLE_ATTRIBUTE } from "../../shared/timeline/regionStyle";
import { trackStackingStyle } from "../timeline/composition";
import { starterTimelineCssVersions } from "../projects/store";
import { HIDDEN_AUDIO_RULE } from "../timeline/transitions";
import { soundSrc } from "./soundPreview";
import { hfReferences, isGeneratedHfId } from "./hfReferences";
import { z } from "zod";
import type { Project } from "../../shared/project";
import { CaptionsSchema } from "../../shared/captions";
import { placedCaptions } from "../captions/project";
import { captionAppearance, renderCaptions } from "../captions/captions";

/**
 * A first cut adds track rules ahead of the starter sheet. The compiler merges
 * sheets at the first one's position, so that would reload the playing page.
 * A lone video has nothing to stack against. Give its preview the same rule
 * up front, leaving the file and any authored layer order alone.
 */
export function prepareFootagePreview(document: Document) {
  const sheet = document.head.querySelector("style");
  const stage = document.body.firstElementChild;
  if (
    !sheet ||
    sheet.hasAttributes() ||
    !starterTimelineCssVersions.includes(
      sheet.textContent?.trimStart() ?? "",
    ) ||
    !stage?.matches(
      'main#main.stage[data-composition-id="main"][data-no-timeline]:only-child',
    ) ||
    document.querySelector(
      "link, style ~ style, body style, [data-composition-src]",
    )
  )
    return;
  let video: Element | undefined;
  for (const clip of stage.children) {
    if (clip.matches("audio:not([controls])")) continue;
    if (video || !clip.matches("video[data-start][data-track-index]")) return;
    video = clip;
  }
  if (!video) return;
  const { trackIndex } = readClipTiming(video);
  document.head.insertAdjacentHTML(
    "afterbegin",
    trackStackingStyle("main", [trackIndex]) + "\n",
  );
}

/** HyperFrames' marks of a scene's parts and their manifest in a preview document. */
const SCENE_PART_ATTR = "data-hf-scene";
const SCENE_NO_SWAP_ATTR = "data-hf-scene-no-swap";
const SCENE_PARTS_META = "hf-scene-parts";
const SceneHashesSchema = z.object({
  scenes: z.record(z.string(), z.string()),
});

const TITLE_RULE = "[data-cutroom-title]{";

/** Only these attributes are re-read by the pinned runtime's timing observer. */
const timingAttributes = [
  "data-start",
  "data-duration",
  "data-end",
  "data-media-start",
  "data-playback-start",
  "data-playback-rate",
] as const;

/** Validate the owned title contract before masking any saved values or generating CSS. */
function titleContract(
  document: DefaultTreeAdapterTypes.Document,
  html: string,
  isReferenced: (id: string) => boolean,
  sceneTitles: boolean,
) {
  const elements: DefaultTreeAdapterTypes.Element[] = [];
  const collect = (nodes: DefaultTreeAdapterTypes.ChildNode[]) => {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      elements.push(node);
      // Inert templates and mounted scenes are not part of the owned title contract.
      collect(node.childNodes);
    }
  };
  collect(document.childNodes);
  const attribute = (node: DefaultTreeAdapterTypes.Element, name: string) =>
    node.attrs.find((attr) => attr.name === name)?.value;
  const roots = elements.filter(
    (node) =>
      attribute(node, "data-composition-id") !== undefined &&
      !(sceneTitles && attribute(node, "data-composition-src") !== undefined),
  );
  const titles = elements.filter(
    (node) => attribute(node, "data-cutroom-title") !== undefined,
  );
  const styles = elements.filter(
    (node) =>
      node.tagName === "style" &&
      attribute(node, "data-cutroom-titles") !== undefined,
  );
  const titleData = new Map<
    DefaultTreeAdapterTypes.Element,
    NonNullable<PreviewTiming["clips"][number]["title"]>
  >();
  let expectedStyles: string[] = [];
  // Taking out the last title leaves its stylesheet in the file.
  if (roots.length === 1 && (titles.length || html.includes(TITLE_RULE))) {
    const fps = parseFpsWithDefault(attribute(roots[0]!, "data-fps"));
    const declared = declaredFonts(html);
    const fonts = new Set(declared);
    const read: Title[] = [];
    for (const node of titles) {
      const attrs = Object.fromEntries(
        node.attrs.map(({ name, value }) => [name, value]),
      );
      const result = fps.ok && readTitle(attrs, fps.value, fonts);
      if (
        !result ||
        !("title" in result) ||
        attrs["data-cutroom-title"] !== "1" ||
        !attrs["data-hf-cutroom-clip-id"] ||
        attrs["data-composition-id"] !== undefined ||
        attrs["data-composition-src"] !== undefined ||
        node.childNodes.some(
          (child) =>
            child.nodeName !== "#text" &&
            !(
              "tagName" in child &&
              child.tagName === "br" &&
              child.attrs.every(
                ({ name, value }) =>
                  name === "data-hf-id" && !isReferenced(value),
              )
            ),
        )
      )
        break;
      const text = node.childNodes.map((child) =>
        "value" in child
          ? child.value
          : {
              br:
                "attrs" in child
                  ? (child.attrs.find(({ name }) => name === "data-hf-id")
                      ?.value ?? null)
                  : null,
            },
      );
      if (
        !canonicalText(
          text.map((part) => (typeof part === "string" ? part : "\n")).join(""),
        )
      )
        break;
      read.push(result.title);
      // Keep the decoded strings from the actual saved/compiled document, including exact
      // seconds and text-node boundaries. Validation never regenerates or rounds a live value.
      titleData.set(node, {
        attributes: titleAttributes(result.title, fps.value)
          .filter(([name]) => name !== "data-cutroom-title")
          .map(([name]) => [name, attrs[name] ?? null]),
        text,
      });
    }
    if (titleData.size === titles.length) {
      const used = read.flatMap(({ font }) => font ?? []);
      expectedStyles = [declared, []].map((declared) =>
        titleStyle(used, declared, read),
      );
    } else titleData.clear();
  }
  return { titleData, expectedStyles, styles, elements };
}

/** Compare the compiled document, including scripts, styles and nested compositions.
 * Only numeric timing and validated Cutroom title data on identified leaf clips may differ,
 * along with the top-level composition's length. A clip with no clip or composition inside
 * it can also come and go: it leaves the structure, and its place, its other attributes and
 * its markup travel with the snapshot so a loaded document can add or remove it exactly.
 */
export function previewTiming(
  html: string,
  dependencies = "",
  /** The source's zoom stylesheet text, which the compiler merges into another stylesheet. */
  regionCss: string | null = null,
) {
  return servedTiming(html, dependencies, regionCss).timing;
}

/** A served document's timing, and the markup of each scene it can swap in place. */
export function servedTiming(
  html: string,
  dependencies: string,
  regionCss: string | null,
) {
  return timingOf(parse(html), html, dependencies, regionCss);
}

/**
 * Takes the parts of each scene the runtime can swap in place out of `document`, leaving a
 * marker where each part was. A scene swaps when the document's scene manifest lists it, its
 * parts are one host and its styles, and the host holds no video, audio or script and is not
 * marked against swapping; any other scene stays in the structure.
 */
function takeSwappableScenes(document: DefaultTreeAdapterTypes.Document) {
  const parts = new Map<string, DefaultTreeAdapterTypes.Element[]>();
  let manifest: string | undefined;
  const visit = (node: DefaultTreeAdapterTypes.ParentNode) => {
    for (const child of node.childNodes) {
      if (!("tagName" in child)) continue;
      const attrs = new Map(
        child.attrs.map(({ name, value }) => [name, value]),
      );
      const scene = attrs.get(SCENE_PART_ATTR);
      if (child.tagName === "meta" && attrs.get("name") === SCENE_PARTS_META)
        manifest = attrs.get("content");
      if (scene !== undefined)
        parts.set(scene, [...(parts.get(scene) ?? []), child]);
      else visit(child);
    }
  };
  visit(document);
  // Without a manifest the runtime cannot swap, so every scene stays structure.
  const hashes = (() => {
    try {
      return SceneHashesSchema.safeParse(JSON.parse(manifest ?? "null")).data
        ?.scenes;
    } catch {
      return undefined;
    }
  })();
  const holds = (
    node: DefaultTreeAdapterTypes.Element,
    tags: string[],
  ): boolean =>
    node.childNodes.some(
      (child) =>
        "tagName" in child &&
        (tags.includes(child.tagName) || holds(child, tags)),
    );
  const scenes = new Map<
    string,
    { hash: string; file: string | undefined; parts: string[] }
  >();
  /** The marker left where each scene's host was. */
  const markers = new Map<
    DefaultTreeAdapterTypes.ChildNode,
    DefaultTreeAdapterTypes.Element
  >();
  for (const [name, elements] of parts) {
    const hosts = elements.filter((element) => element.tagName !== "style");
    const host = hosts[0];
    const hash = hashes?.[name];
    if (
      !host ||
      hash === undefined ||
      hosts.length !== 1 ||
      host.attrs.some(({ name }) => name === SCENE_NO_SWAP_ATTR) ||
      holds(host, ["video", "audio", "script"])
    )
      continue;
    scenes.set(name, {
      hash,
      file: host.attrs.find(({ name }) => name === "data-composition-file")
        ?.value,
      parts: elements.map((element) => serializeOuter(element)),
    });
    for (const element of elements) {
      const parent = element.parentNode!;
      const marker = defaultTreeAdapter.createCommentNode(`hf-scene:${name}`);
      marker.parentNode = parent;
      parent.childNodes[parent.childNodes.indexOf(element)] = marker;
      if (element === host) markers.set(marker, host);
    }
  }
  return { scenes, markers };
}

/** The text of the zoom stylesheet a source holds, as Cutroom writes it. */
export function sourceRegionCss(source: string) {
  return (
    new RegExp(
      `<style ${REGION_STYLE_ATTRIBUTE}="1">\n([\\s\\S]*?)\n</style>`,
    ).exec(source)?.[1] ?? null
  );
}

function timingOf(
  document: DefaultTreeAdapterTypes.Document,
  html: string,
  dependencies: string,
  regionCss: string | null,
  /** Reads titles beside a source's scenes, which a compiled page has already taken out. */
  sceneTitles = false,
): {
  timing: PreviewTiming;
  sceneParts: ReadonlyMap<string, string>;
} {
  const { scenes: swappable, markers: sceneHosts } =
    takeSwappableScenes(document);
  const clips: PreviewTiming["clips"] = [];
  const isReferenced = hfReferences(html).has;
  const { titleData, expectedStyles, styles, elements } = titleContract(
    document,
    html,
    isReferenced,
    sceneTitles,
  );
  // The compiler may merge the owned rules into an adjacent stylesheet. Match only
  // the exact generated CSS, once, and retain everything around it in the structure hash.
  const allStyles = elements.filter((node) => node.tagName === "style");
  // The compiler can hoist Instrument Sans from a scene that the title's source didn't declare.
  const expectedCss = [...new Set(expectedStyles)].map((style) =>
    style.slice(style.indexOf(">") + 1, -"</style>".length).trim(),
  );
  const matches = expectedCss.length
    ? allStyles.flatMap((node) => {
        const content = serialize(node);
        return expectedCss.flatMap((css) =>
          content.includes(css) ? [{ css, content, node }] : [],
        );
      })
    : [];
  const {
    css,
    content,
    node: managedStyle,
  } = matches.length === 1 ? matches[0]! : {};
  const allowed = Boolean(
    css &&
    managedStyle &&
    content &&
    content.indexOf(css) === content.lastIndexOf(css) &&
    styles.length <= 1 &&
    (!styles.length || styles[0] === managedStyle) &&
    managedStyle.attrs.every(
      ({ name, value }) =>
        name === "data-cutroom-track-stacking" ||
        (name === "data-cutroom-titles" && value === "1"),
    ),
  );
  if (!allowed) titleData.clear();
  // Exactly once in the whole document, or it stays structure.
  const regionStyles = regionCss
    ? allStyles.filter((node) => serialize(node).includes(regionCss))
    : [];
  const regionContent =
    regionStyles.length === 1 && serialize(regionStyles[0]!);
  const regionStyle =
    regionContent &&
    regionContent.indexOf(regionCss!) === regionContent.lastIndexOf(regionCss!)
      ? regionCss
      : null;
  const attribute = (node: DefaultTreeAdapterTypes.Element, name: string) =>
    node.attrs.find((attr) => attr.name === name)?.value;
  const validTiming = (value: string | undefined) =>
    value === undefined ||
    (value.trim() !== "" &&
      Number.isFinite(Number(value)) &&
      Number(value) >= 0);
  // The first composition in document order is the top-level one.
  const root = elements.find(
    (node) => attribute(node, "data-composition-id") !== undefined,
  );
  const duration = (root && attribute(root, "data-duration")) ?? null;
  // A new track adds one rule to Cutroom's stacking rules and an empty one loses it. Exactly the
  // generated rules, once in the document, travel with the timing so the page swaps them in place.
  const compositionId = root && attribute(root, "data-composition-id");
  const stackingStyles = allStyles.filter(
    (node) => attribute(node, "data-cutroom-track-stacking") !== undefined,
  );
  const trackStyle = (() => {
    const stacking = stackingStyles[0];
    if (
      !stacking ||
      stackingStyles.length !== 1 ||
      compositionId === undefined ||
      attribute(stacking, "data-cutroom-track-stacking") !== compositionId
    )
      return null;
    const text = serialize(stacking);
    const start = text.indexOf("@layer cutroom-tracks{");
    let end = start;
    for (let depth = 0; start >= 0 && end < text.length; end++) {
      if (text[end] === "{") depth++;
      if (text[end] === "}" && --depth === 0) break;
    }
    const rules = text.slice(start, end + 1);
    const generated = trackStackingStyle(
      compositionId,
      Array.from(rules.matchAll(/\[data-track-index="(\d+)"\]/g), ([, index]) =>
        Number(index),
      ),
    );
    return start >= 0 &&
      generated.slice(generated.indexOf(">") + 1, -"</style>".length) ===
        rules &&
      text.indexOf(rules) === text.lastIndexOf(rules)
      ? rules
      : null;
  })();
  // Right after the stacking rules, the title rules can come with the first title and go with it.
  // They carry the space before them, so taking them out leaves the sheet as it was without them.
  const rulesEnd =
    allowed && trackStyle && managedStyle === stackingStyles[0]
      ? content!.indexOf(trackStyle) + trackStyle.length
      : null;
  const titleLead =
    rulesEnd === null ? null : content!.slice(rulesEnd, content!.indexOf(css!));
  const followsTracks = titleLead !== null && /^\s*$/.test(titleLead);
  const sheet = allowed ? (followsTracks ? titleLead : "") + css! : null;
  if (root && validTiming(duration ?? undefined))
    root.attrs = root.attrs.filter(({ name }) => name !== "data-duration");
  // The look lasts as long as the timeline, so its length changes with most edits, like the root's.
  const looks = elements.filter(
    (node) => attribute(node, LOOK_ATTRIBUTE) !== undefined,
  );
  const authoredLook =
    looks.length === 1 ? attribute(looks[0]!, "data-duration") : undefined;
  const lookDuration =
    authoredLook !== undefined && validTiming(authoredLook)
      ? authoredLook
      : null;
  if (lookDuration !== null)
    looks[0]!.attrs = looks[0]!.attrs.map((attr) =>
      attr.name === "data-duration" ? { ...attr, value: "timing" } : attr,
    );
  const isClip = (node: DefaultTreeAdapterTypes.Element) =>
    attribute(node, "data-hf-cutroom-clip-id") !== undefined &&
    attribute(node, "data-composition-id") === undefined &&
    attribute(node, "data-composition-src") === undefined;
  // Styles and document metadata inside a clip affect other elements, so that clip is structure.
  const nested = (node: DefaultTreeAdapterTypes.Element): boolean =>
    node.childNodes.some(
      (child) =>
        "tagName" in child &&
        (["style", "link", "meta", "base"].includes(child.tagName) ||
          attribute(child, "data-hf-cutroom-clip-id") !== undefined ||
          attribute(child, "data-composition-id") !== undefined ||
          attribute(child, "data-composition-src") !== undefined ||
          nested(child) ||
          ("content" in child && child.content.childNodes.length > 0)),
    );
  // Markup is read before normalization: it is what the loaded document must receive.
  const movable = new Map<DefaultTreeAdapterTypes.Element, string>();
  for (const node of elements)
    if (
      isClip(node) &&
      timingAttributes.every((name) => validTiming(attribute(node, name))) &&
      !nested(node)
    )
      movable.set(node, serializeOuter(node));
  const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  // Generated HF ids include timing in their hash. Retain any id referenced by
  // scripts/CSS/markup; changing one of those must still reload the document.
  const clipNodes: DefaultTreeAdapterTypes.Element[] = [];
  const maybeAdjustment = html.includes("data-cutroom-adjustment");
  let hasAdjustment = false;
  const visit = (nodes: DefaultTreeAdapterTypes.ChildNode[]) => {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]));
      hasAdjustment ||= maybeAdjustment && attrs.has("data-cutroom-adjustment");
      const id = attrs.get("data-hf-cutroom-clip-id");
      if (id && isClip(node)) {
        const values = {
          "data-start": attrs.get("data-start") ?? null,
          "data-duration": attrs.get("data-duration") ?? null,
          "data-end": attrs.get("data-end") ?? null,
          "data-media-start": attrs.get("data-media-start") ?? null,
          "data-playback-start": attrs.get("data-playback-start") ?? null,
          "data-playback-rate": attrs.get("data-playback-rate") ?? null,
        };
        // References and malformed timing require the full runtime initialization path.
        if (
          Object.values(values).every((value) =>
            validTiming(value ?? undefined),
          )
        ) {
          const title = titleData.get(node) ?? null;
          clipNodes.push(node);
          clips.push({
            id,
            values,
            title,
            slot: null,
            body: null,
            space: "",
            html: movable.get(node) ?? null,
          });
          node.attrs = node.attrs.filter(
            ({ name }) =>
              !timingAttributes.some((attribute) => attribute === name) &&
              !title?.attributes.some(([attribute]) => attribute === name),
          );
          if (title) node.childNodes = [];
        }
      }
      // Sound draws nothing, and a title's motion leaves this rule out of the page.
      if (node.tagName === "style")
        for (const child of node.childNodes)
          if ("value" in child)
            child.value = child.value.replace(HIDDEN_AUDIO_RULE, "");
      if (sheet && node === managedStyle) {
        for (const child of node.childNodes)
          if ("value" in child)
            child.value = child.value.replace(
              sheet,
              followsTracks ? "" : "/*cutroom-titles*/",
            );
      }
      if (trackStyle && node === stackingStyles[0]) {
        for (const child of node.childNodes)
          if ("value" in child)
            child.value = child.value.replace(trackStyle, "");
      }
      if (regionStyle && node === regionStyles[0]) {
        for (const child of node.childNodes)
          if ("value" in child)
            child.value = child.value.replace(regionStyle, "");
      }
      // Track gains travel with each timing update, so a fader change is not structure.
      if (node.tagName === "hf-audio-group" && attrs.has("data-cutroom-track"))
        node.attrs = node.attrs.filter(({ name }) => name !== "data-volume");
      if (
        node.tagName === "meta" &&
        (attrs.get("name") === "hyperframes-project-signature" ||
          attrs.get("name") === SCENE_PARTS_META)
      )
        node.attrs = node.attrs.filter(({ name }) => name !== "content");
      const hfId = attrs.get("data-hf-id");
      if (hfId && !isReferenced(hfId))
        node.attrs = node.attrs.filter(({ name }) => name !== "data-hf-id");
      if (node.tagName === "head")
        node.childNodes = node.childNodes.filter(
          (child) =>
            !(
              "value" in child &&
              child.nodeName === "#text" &&
              !child.value.trim()
            ),
        );
      // Attribute insertion/order and whitespace around an attribute are not structure.
      node.attrs.sort((a, b) => a.name.localeCompare(b.name));
      visit(node.childNodes);
      if ("content" in node) visit(node.content.childNodes);
    }
  };
  visit(document.childNodes);
  // Take each movable clip, and whitespace just before it, out of the structure. What
  // remains around it is structure, so the clip's place is its parent and the gap it fills.
  const places = new Map<
    DefaultTreeAdapterTypes.Element,
    {
      parent: DefaultTreeAdapterTypes.ParentNode;
      gap: number;
      space: string;
      follows: string | undefined;
    }
  >();
  // New clips are written after every other child, so the first one after generated captions or a
  // scene has no clip beside it. The host it follows is the one structure it can be placed by.
  let byClipId: Map<string, DefaultTreeAdapterTypes.Element[]> | undefined;
  const hostBefore = (node: DefaultTreeAdapterTypes.ChildNode | undefined) => {
    const host = node && ("tagName" in node ? node : sceneHosts.get(node));
    const id = host && attribute(host, "data-hf-cutroom-clip-id");
    if (!host || !id) return undefined;
    if (!byClipId) {
      byClipId = new Map();
      for (const element of elements) {
        const elementId = attribute(element, "data-hf-cutroom-clip-id");
        if (!elementId) continue;
        const same = byClipId.get(elementId);
        if (same) same.push(element);
        else byClipId.set(elementId, [element]);
      }
    }
    return (byClipId.get(id) ?? []).every((element) => element === host)
      ? id
      : undefined;
  };
  for (const parent of new Set(
    [...movable.keys()].map((node) => node.parentNode!),
  )) {
    const kept: DefaultTreeAdapterTypes.ChildNode[] = [];
    let space = "";
    for (const [index, child] of parent.childNodes.entries()) {
      const next = parent.childNodes[index + 1];
      if (
        "value" in child &&
        /^[\t\n\f\r ]+$/.test(child.value) &&
        next &&
        "tagName" in next &&
        movable.has(next)
      ) {
        space = child.value;
        continue;
      }
      if ("tagName" in child && movable.has(child)) {
        places.set(child, {
          parent,
          gap: kept.length,
          space,
          follows: hostBefore(kept.at(-1)),
        });
        space = "";
        continue;
      }
      kept.push(child);
    }
    parent.childNodes = kept;
  }
  const order = new Map<DefaultTreeAdapterTypes.ParentNode, number>();
  const number = (nodes: DefaultTreeAdapterTypes.ChildNode[]) => {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      order.set(node, order.size);
      number(node.childNodes);
    }
  };
  number(document.childNodes);
  for (const [index, node] of clipNodes.entries()) {
    const place = places.get(node);
    if (place)
      clips[index] = {
        ...clips[index]!,
        slot: `${order.get(place.parent)}:${place.gap}`,
        body: hash(serializeOuter(node)),
        space: place.space,
        ...(place.follows && { follows: place.follows }),
      };
  }
  // A live document must install capture when its first adjustment arrives.
  // A swappable scene's own file is its served parts, which its hash covers.
  const files = new Set([...swappable.values()].map(({ file }) => file));
  const structure = hash(
    dependencies
      .split("\n")
      .filter((entry) => !files.has(entry.slice(0, entry.indexOf("\0"))))
      .join("\n") +
      serialize(document) +
      (hasAdjustment ? "\0adjustment" : ""),
  );
  const scenes = Object.fromEntries(
    [...swappable].map(([name, { hash }]) => [name, hash]),
  );
  return {
    timing: {
      structure,
      revision: hash(
        structure +
          JSON.stringify(clips) +
          JSON.stringify([sheet, regionStyle, trackStyle]) +
          JSON.stringify([duration, lookDuration]) +
          JSON.stringify(scenes),
      ),
      clips,
      titleStyle: sheet,
      regionStyle,
      trackStyle,
      duration,
      lookDuration,
      scenes,
    },
    sceneParts: new Map(
      [...swappable].map(([name, { parts }]) => [name, parts.join("")]),
    ),
  };
}

/**
 * Hand the runtime each element's own window as export reads it: on the grid of the file that
 * wrote it, with `data-duration` before `data-end`. A reference start is left for the runtime.
 */
export function snappedPreviewWindow(
  attributes: ReadonlyMap<string, string>,
  inheritedFps: Fps,
) {
  const rate = attributes.get("data-fps");
  const parsed = rate === undefined ? null : parseFpsWithDefault(rate);
  const fps = parsed?.ok ? parsed.value : inheritedFps;
  const changes: [string, number][] = [];
  if (!attributes.has("data-start"))
    return { fps, start: NaN, end: NaN, changes };
  const authored = authoredWindow({
    getAttribute: (name) => attributes.get(name) ?? null,
  });
  const { start: at } = authored;
  if (!("us" in at)) return { fps, start: NaN, end: NaN, changes };
  const decoded = decodeLocal(at.us, fps);
  const exactStart = decoded.n < 0n ? fraction(0n) : decoded;
  const exactEnd = windowEnd(authored, exactStart, fps);
  const start = secondsOf(exactStart);
  const end = exactEnd ? secondsOf(exactEnd) : Infinity;
  const duration = exactEnd
    ? secondsOf(subtract(exactEnd, exactStart))
    : Infinity;
  for (const [name, value] of [
    ["data-start", start],
    ["data-duration", duration],
    ["data-end", end],
  ] as const) {
    const written = attributes.get(name);
    if (
      written !== undefined &&
      Number.isFinite(value) &&
      Number(written) !== value
    )
      changes.push([name, value]);
  }
  return { fps, start, end, changes };
}

/**
 * What a compile adds to a clip from its id, track, media and document, never from its timing.
 * A clip cut from another gets the same, with its own id.
 */
const compiledContext = new Set([
  "id",
  "data-hf-cutroom-clip-id",
  "data-hf-render-id",
  "data-hf-id",
  "data-has-audio",
  "data-audio-group",
  "crossorigin",
  "preload",
]);
const identities = ["id", "data-hf-cutroom-clip-id", "data-hf-render-id"];
/** A cut gives each linked group's right halves their own; neither compile nor runtime reads them. */
const labels = ["data-link", "data-sync-origin"];
const isTiming = (name: string) =>
  timingAttributes.some((attribute) => attribute === name);
/** What a title's snapshot carries in place of its body, like timing: the writer's own list. */
const titleNames = new Set(
  titleAttributes(defaultTitle({ num: 30, den: 1 }), { num: 30, den: 1 })
    .map(([name]) => name)
    .filter((name) => name !== TITLE_ATTRIBUTE),
);
const titleElement = (node: DefaultTreeAdapterTypes.Element) =>
  node.attrs.some(({ name }) => name === TITLE_ATTRIBUTE);
/** A sound's fades: levels the runtime reads from the element, never a CSS animation. */
const soundFades =
  /^data-(?:automation|fade-(?:in|out)|transition-(?:in|out)(?:-duration|-align|-under)?)$/;
const hiddenSound = (node: DefaultTreeAdapterTypes.Element) =>
  node.tagName === "audio" && !attributeOf(node, "controls");
/** Settings of a footage clip that a compile passes on exactly as they are written. */
const footageSettings = new Set([
  "data-volume",
  "data-hidden",
  "data-cutroom-track-hidden",
  "data-timeline-label",
  "data-fx-chain",
  "data-fx-carve",
  "data-x",
  "data-y",
  "data-hf-edit-base-x",
  "data-hf-edit-base-y",
]);
/** Whether an attribute is a setting each piece of a cut clip has its own value of. */
const ownSettings = (node: DefaultTreeAdapterTypes.Element) => {
  if (titleElement(node)) return (name: string) => titleNames.has(name);
  if (!["audio", "video", "img"].includes(node.tagName)) return () => false;
  const sound = hiddenSound(node);
  // A compile can rewrite the paths a style or a grade names. A LUT added to the project keeps its.
  const style = !/url\(|var\(/i.test(attributeOf(node, "style")?.value ?? "");
  const grade = /^(?!.*"lut")|"lut":\{"src":"luts\/[\w-]+\.cube"/.test(
    attributeOf(node, GRADE_ATTRIBUTE)?.value ?? "",
  );
  return (name: string) =>
    footageSettings.has(name) ||
    (sound && soundFades.test(name)) ||
    (style && name === "style") ||
    (grade && name === GRADE_ATTRIBUTE);
};

/**
 * A clip's authored markup without its id, labels and timing, nor its own settings: equal for a
 * clip and the pieces cut from it, whose transitions a cut turns off at the cut.
 */
function shapeOf(node: DefaultTreeAdapterTypes.Element) {
  const own = ownSettings(node);
  return serializeOuter({
    ...node,
    attrs: node.attrs
      .filter(
        ({ name }) =>
          name !== "id" &&
          name !== "data-hf-id" &&
          !labels.includes(name) &&
          !isTiming(name) &&
          !own(name),
      )
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
}

const attributeOf = (node: DefaultTreeAdapterTypes.Element, name: string) =>
  node.attrs.find((entry) => entry.name === name);

/** Relative starts and inferred spans can change when a neighbour moves. */
function authoredWindowIsPlain(node: DefaultTreeAdapterTypes.Element) {
  const start = attributeOf(node, "data-start")?.value.trim();
  const duration = attributeOf(node, "data-duration")?.value.trim();
  return (
    !!start &&
    !!duration &&
    Number(start) >= 0 &&
    Number(duration) > 0 &&
    Number.isFinite(Number(start)) &&
    Number.isFinite(Number(duration))
  );
}

/** Writes a clip's window as a compiled preview serves it; false when only a compile can say. */
export function compiledWindow(
  node: DefaultTreeAdapterTypes.Element,
  fps: Fps,
) {
  if (!authoredWindowIsPlain(node)) return false;
  // The compiler fills the end of a media window when it has an authored duration.
  if (
    !attributeOf(node, "data-end") &&
    (node.tagName === "video" || node.tagName === "audio")
  )
    node.attrs.push({
      name: "data-end",
      value: String(
        Number(attributeOf(node, "data-start")!.value) +
          Number(attributeOf(node, "data-duration")!.value),
      ),
    });
  const { changes } = snappedPreviewWindow(
    new Map(node.attrs.map(({ name, value }) => [name, value])),
    fps,
  );
  for (const [name, value] of changes)
    attributeOf(node, name)!.value = String(value);
  return true;
}

export interface SourceTimingRead {
  timing: PreviewTiming;
  /** The page's clips by their shape. */
  shapes: ReadonlyMap<string, readonly string[]>;
  /** IDs the mixer preserved on disk when it routed media to a track. */
  pinned: ReadonlyMap<string, string>;
  /** The words of a plain title or the fade attributes of a sound, separate from its shape. */
  content: ReadonlyMap<string, string>;
  /**
   * Which approved clips can supply this clip's compiled markup, and the HF id
   * a compile would give it. An edit to words or fades reuses the clip itself.
   */
  pieces: ReadonlyMap<string, { of: readonly string[]; hfId: string }>;
  /** Whether a new clip draws a transition, which the preview adds only through animation discovery. */
  animated: boolean;
}

/**
 * An optional faster read for a single authored root with explicit clip IDs. Use the
 * same structural comparison as compiled timing, but mask only the clips the compiler
 * identified in the already approved preview, and the new clips cut from one of them:
 * a razor's piece, or the tail of a clip a ripple delete closes through.
 */
export function previewSourceTiming(
  html: string,
  clipIds: ReadonlySet<string>,
  /** The approved preview's read, to recognize cuts and changes to words or fades. */
  approved?: SourceTimingRead,
  /** Whether the approved preview read its titles, which this must agree with. */
  titled = false,
): SourceTimingRead | null {
  const stamps = html.match(/\bdata-hf-id\s*=/gi)?.length ?? 0;
  const referenced = stamps ? hfReferences(html).mentioned() : null;
  const pinned = new Map<string, string>();
  const seen = new Set<string>();
  const document = parse(html);
  const attribute = attributeOf;
  const children = (node: DefaultTreeAdapterTypes.ParentNode) =>
    node.childNodes.filter(
      (child): child is DefaultTreeAdapterTypes.Element => "tagName" in child,
    );
  const page = children(document).find((node) => node.tagName === "html");
  const body = page && children(page).find((node) => node.tagName === "body");
  const roots = body && children(body);
  const root = roots?.[0];
  if (!root || roots.length !== 1 || !attribute(root, "data-composition-id"))
    return null;
  const rate = parseFpsWithDefault(attribute(root, "data-fps")?.value);
  if (!rate.ok) return null;
  const fps = rate.value;
  const shapes = new Map<string, string[]>();
  const content = new Map<string, string>();
  const pieces = new Map<string, { of: readonly string[]; hfId: string }>();
  let animated = false;
  for (const node of children(root)) {
    const id = attribute(node, "id")?.value;
    const scene = attribute(node, "data-composition-src") !== undefined;
    const named = attribute(node, "data-composition-id") !== undefined;
    // A scene from a file stays structure in a host with its own composition id, as a compile
    // leaves that host.
    if (scene !== named) return null;
    if (!id) continue;
    if (!scene) {
      // A line break has its own compiler-generated identity. Only plain
      // titles can share their compiled markup across different words.
      const plainTitle =
        titled &&
        titleElement(node) &&
        node.childNodes.every((child) => child.nodeName === "#text");
      const shape = shapeOf(plainTitle ? { ...node, childNodes: [] } : node);
      if (plainTitle) content.set(id, serialize(node));
      const known = clipIds.has(id);
      // A fader saves the clip's generated identity. A restored piece can have
      // its own, but an existing clip must still name the same element.
      const stamp = attribute(node, "data-hf-id")?.value;
      if (known && approved && approved.pinned.get(id) !== stamp) return null;
      if (stamp !== undefined) {
        if (
          (node.tagName !== "audio" && node.tagName !== "video") ||
          !isGeneratedHfId(stamp) ||
          referenced?.has(stamp) ||
          seen.has(stamp)
        )
          return null;
        seen.add(stamp);
        pinned.set(id, stamp);
      }
      if (known) {
        const same = shapes.get(shape);
        if (same) same.push(id);
        else shapes.set(shape, [id]);
      } else
        animated ||=
          !hiddenSound(node) &&
          node.attrs.some(({ name }) => name.startsWith("data-transition-"));
      const own = ownSettings(node);
      const settings = plainTitle
        ? []
        : node.attrs.filter(({ name }) => own(name));
      if (settings.length)
        content.set(
          id,
          JSON.stringify(settings.map(({ name, value }) => [name, value])),
        );
      if (
        !known ||
        (approved && approved.content.get(id) !== content.get(id))
      ) {
        const matches = approved?.shapes.get(shape);
        // Changing words or fades must not mask a change to the clip's shape.
        if (known && !matches?.includes(id)) return null;
        const of = known ? [id] : matches;
        // A piece with nested elements would share their HF ids with its source.
        if (
          of === undefined ||
          node.childNodes.some((child) => "tagName" in child)
        )
          continue;
        const hfId =
          stamp ??
          /\sdata-hf-id="([^"]+)"/.exec(ensureHfIds(serializeOuter(node)))?.[1];
        if (!hfId) continue;
        pieces.set(id, { of, hfId });
      }
    }
    if (attribute(node, "data-hf-cutroom-clip-id")) return null;
    if (!(scene ? authoredWindowIsPlain(node) : compiledWindow(node, fps)))
      return null;
    if (scene) continue;
    node.attrs.push({ name: "data-hf-cutroom-clip-id", value: id });
  }
  // Stamps elsewhere in the document still need the compiler.
  if (pinned.size !== stamps) return null;
  return {
    pinned,
    timing: timingOf(document, html, "", sourceRegionCss(html), titled).timing,
    shapes,
    content,
    pieces,
    animated,
  };
}
type TimingClip = PreviewTiming["clips"][number];

/**
 * The served clip a piece cut from `source` would compile to: the source's served markup with
 * the piece's id, timing, HF id and own settings. Null unless the compile added only context to
 * the source.
 */
function servedPiece(
  authored: TimingClip,
  served: TimingClip,
  piece: TimingClip,
  hfId: string,
  document: string,
): TimingClip | null {
  const title = piece.title;
  if (
    !authored.html ||
    !served.html ||
    !piece.html ||
    !authored.title !== !title ||
    !served.title !== !title
  )
    return null;
  const element = (html: string) => {
    const [node, ...rest] = parseFragment(html).childNodes;
    return node && "tagName" in node && !rest.length ? node : null;
  };
  const source = element(authored.html);
  const node = element(served.html);
  const own = element(piece.html);
  if (!source || !node || !own || serialize(source) !== serialize(node))
    return null;
  if (title) node.childNodes = own.childNodes;
  else if (serialize(own) !== serialize(node)) return null;
  // A fade can change on the original sound. Only that clip can keep an
  // existing ID. A new piece must not take an ID the document already uses.
  const keepsId =
    served.id === piece.id &&
    attributeOf(own, "data-hf-id")?.value === hfId &&
    attributeOf(node, "data-hf-id")?.value === hfId;
  if (!keepsId && document.includes(hfId)) return null;
  // A piece's settings are its own, read or not: a cut turns off the transition there.
  const setting = ownSettings(own);
  const written = new Map(source.attrs.map(({ name, value }) => [name, value]));
  if (
    node.attrs.some(
      ({ name, value }) =>
        !isTiming(name) &&
        written.get(name) !== value &&
        !compiledContext.has(name) &&
        !(
          name === "data-hf-group-render-id" &&
          value === written.get("data-audio-group")
        ) &&
        // The piece plays the sound copy its twin does.
        !(name === "src" && value === soundSrc(written.get(name) ?? "")),
    ) ||
    [...written.keys()].some(
      (name) => !node.attrs.some((attribute) => attribute.name === name),
    ) ||
    node.attrs.some(
      ({ name, value }) => identities.includes(name) && value !== served.id,
    )
  )
    return null;
  node.attrs = node.attrs.flatMap(({ name, value }) => {
    if (labels.includes(name) || setting(name)) return [];
    if (name === "data-hf-id") return [{ name, value: hfId }];
    if (identities.includes(name)) return [{ name, value: piece.id }];
    if (!isTiming(name)) return [{ name, value }];
    const next = piece.values[name as keyof TimingClip["values"]];
    return next === null || next === undefined ? [] : [{ name, value: next }];
  });
  for (const name of timingAttributes) {
    const value = piece.values[name];
    if (
      value != null &&
      !node.attrs.some((attribute) => attribute.name === name)
    )
      node.attrs.push({ name, value });
  }
  node.attrs.push(
    ...own.attrs.filter(({ name }) => labels.includes(name) || setting(name)),
  );
  // The same masking a compiled document gets, so the piece's body matches a fresh preview's. A
  // title's body is the rest of it: a compile carries its settings and words as its title.
  const masked = title
    ? {
        ...node,
        attrs: node.attrs.filter(({ name }) => !titleNames.has(name)),
        childNodes: [],
      }
    : node;
  const [compiled] = previewTiming(
    `<main data-composition-id="piece">${serializeOuter(masked)}</main>`,
  ).clips;
  if (!compiled?.body || compiled.id !== piece.id) return null;
  return {
    ...served,
    id: piece.id,
    space: piece.space,
    values: piece.values,
    title,
    body: compiled.body,
    html: serializeOuter(node),
  };
}

export function updatePreviewSourceTiming(
  before: PreviewTiming,
  after: SourceTimingRead,
  compiled: PreviewTiming,
  /** The approved preview's served document. */
  served: string,
): PreviewTiming | null {
  const { timing } = after;
  if (
    before.structure !== timing.structure ||
    before.titleStyle !== timing.titleStyle ||
    before.trackStyle !== timing.trackStyle ||
    // The compiler copies the zoom stylesheet's text, so the new text is what it would serve.
    before.regionStyle !== compiled.regionStyle ||
    before.duration !== compiled.duration ||
    before.lookDuration !== compiled.lookDuration ||
    before.clips.length !== compiled.clips.length
  )
    return null;
  const indices = new Map(before.clips.map(({ id }, index) => [id, index]));
  const clips: PreviewTiming["clips"] = [];
  let last = -1;
  const minted = new Set<string>();
  for (const next of timing.clips) {
    const piece = after.pieces.get(next.id);
    const of = piece?.of.find(
      (id) => before.clips[indices.get(id) ?? -1]?.slot === next.slot,
    );
    const index = indices.get(piece ? (of ?? "") : next.id);
    const old = index === undefined ? undefined : before.clips[index];
    const source = index === undefined ? undefined : compiled.clips[index];
    if (
      !old ||
      !source ||
      old.id !== source.id ||
      old.slot !== next.slot ||
      // The compiler leaves the space before a clip alone, so a piece brings its own.
      (piece ? old.space !== source.space : old.space !== next.space) ||
      !timingAttributes.every(
        (name) => old.values[name] === source.values[name],
      )
    )
      return null;
    if (piece) {
      // The compiler would mint two equal HF ids differently.
      if (minted.has(piece.hfId)) return null;
      minted.add(piece.hfId);
      const cut = servedPiece(old, source, next, piece.hfId, served);
      if (!cut) return null;
      clips.push(cut);
      continue;
    }
    // Plain text changes went through servedPiece. Other titles need the
    // compiled HF ids of their line breaks.
    if (
      index! <= last ||
      old.body !== next.body ||
      JSON.stringify(old.title?.text) !== JSON.stringify(next.title?.text) ||
      !source.title !== !next.title
    )
      return null;
    last = index!;
    clips.push({
      ...source,
      values: next.values,
      title: next.title &&
        source.title && {
          ...source.title,
          attributes: next.title.attributes,
        },
    });
  }
  if (before.revision === timing.revision) return compiled;
  return {
    ...compiled,
    duration: timing.duration,
    lookDuration: timing.lookDuration,
    regionStyle: timing.regionStyle,
    clips,
    revision: createHash("sha256")
      .update(compiled.structure + timing.revision)
      .digest("hex"),
  };
}

export function fingerprint(path: string, ...parts: (string | Uint8Array)[]) {
  const digest = createHash("sha256");
  for (const part of parts) digest.update(part);
  return `${path}\0${digest.digest("hex")}`;
}

/** Both files must be exactly what Cutroom writes for the same words, timing and edits. */
export async function captionStyleUpdate(
  project: Project,
  page: string,
  prior: {
    dependencies: string;
    compiled: PreviewTiming;
    sceneParts: ReadonlyMap<string, string>;
  },
  dependencies: string,
  shown: ReadonlySet<string>,
) {
  for (const item of await placedCaptions(project, "index.html", page)) {
    const { file, content, captions, frame, fileDuration, version } = item;
    const name = frame.id;
    const base = prior.compiled.scenes[name];
    const parts = prior.sceneParts.get(name);
    if (
      !parts ||
      !base ||
      ![...shown].some(
        (hash) => hash === base || hash.startsWith(`${base}:`),
      ) ||
      Object.entries(prior.compiled.scenes).some(
        ([id, hash]) => id !== name && !shown.has(hash),
      )
    )
      continue;
    const { document } = parseSourceDocument(parts);
    const host = document.querySelector("[data-composition-file]");
    const root = host?.querySelector(
      ":scope > [data-hf-inner-root][data-cutroom-captions]",
    );
    if (!root || host?.getAttribute("data-composition-file") !== file) continue;
    const rawLayout = root.getAttribute("data-caption-layout");
    let layout: unknown;
    try {
      if (rawLayout !== null) layout = JSON.parse(rawLayout);
    } catch {
      continue;
    }
    const appearance = CaptionsSchema.pick({
      style: true,
      font: true,
      layout: true,
    }).safeParse({
      style: root.getAttribute("data-caption-style"),
      font: root.getAttribute("data-caption-font"),
      layout,
    }).data;
    if (!appearance) continue;
    const previous = { ...captions, ...appearance };
    const original = renderCaptions(previous, frame, fileDuration, page);
    const entry = (text: string) =>
      fingerprint(file, `${Buffer.byteLength(text)}\0`, text);
    const files = prior.dependencies.split("\n");
    const index = files.indexOf(entry(original));
    if (
      index < 0 ||
      content !== renderCaptions(captions, frame, fileDuration, page)
    )
      continue;
    files[index] = entry(content);
    if (files.join("\n") !== dependencies) continue;
    const scoped = (css: string) =>
      scopeCssToComposition(css, name, undefined, undefined, {
        scopeRootSelectors: true,
      });
    if (
      document.querySelector("style")?.textContent !==
      scoped(captionAppearance(previous, frame, page).css)
    )
      continue;
    const { css, preload } = captionAppearance(captions, frame, page);
    return {
      name,
      hash: content === original ? base : `${base}:${version}`,
      css: scoped(css),
      preload,
      style: captions.style,
      font: captions.font,
      layout: captions.layout ? JSON.stringify(captions.layout) : null,
    };
  }
}

/** A project file, with its text left to read: `identity` is null for text. */
type ProjectFile = { path: string; size: number; identity: string | null };

/** The project's files, without app state, history and `composition` itself. */
async function projectFiles(
  dir: string,
  composition: string,
  relative = "",
): Promise<ProjectFile[]> {
  const entries = await readdir(join(dir, relative), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const found = await Promise.all(
    entries.map(async (entry): Promise<ProjectFile[]> => {
      if (unfingerprinted(entry.name)) return [];
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      // An atomic write's temp sibling is renamed over its file mid-scan; the file itself is hashed.
      if (
        path === composition ||
        path === "cutroom.json" ||
        isAtomicTempPath(entry.name)
      )
        return [];
      if (entry.isDirectory()) return projectFiles(dir, composition, path);
      if (!entry.isFile()) return [];
      const info = await Bun.file(join(dir, path)).stat();
      const text = TEXT_FILE.test(path) && info.size <= 2_000_000;
      return [
        {
          path,
          size: info.size,
          identity: text
            ? null
            : `${info.mtimeMs}:${info.ctimeMs}:${info.ino}:${info.dev}`,
        },
      ];
    }),
  );
  return found.flat();
}

/** Fingerprints of the hidden manifests that affect compiled animation and are not ordinary app state. */
async function studioManifests(dir: string) {
  const fingerprints: string[] = [];
  for (const path of STUDIO_SIGNATURE_MANIFEST_PATHS) {
    const info = await lstat(join(dir, path)).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return null;
      throw error;
    });
    if (info?.isFile())
      fingerprints.push(fingerprint(path, await readFile(join(dir, path))));
  }
  return fingerprints;
}

/** App state/history must not invalidate timing; every other project file does.
 * An unavailable fingerprint disables live timing without blocking a full preview.
 */
export async function previewDependencies(dir: string, composition: string) {
  try {
    const fingerprints: string[] = [];
    // Text is read one file at a time, so memory stays bounded by the largest file.
    for (const { path, size, identity } of await projectFiles(dir, composition))
      fingerprints.push(
        fingerprint(
          path,
          `${size}\0`,
          identity ?? (await readFile(join(dir, path))),
        ),
      );
    fingerprints.push(...(await studioManifests(dir)));
    return fingerprints.join("\n");
  } catch (error) {
    console.warn(
      "Preview timing fingerprint unavailable; using document reload.",
      error,
    );
    return null;
  }
}

const ENTITIES: Record<string, string> = {
  "&quot;": '"',
  "&#34;": '"',
  "&apos;": "'",
  "&#39;": "'",
  "&amp;": "&",
};

/**
 * The file names some text mentions, and the starts of paths a script finishes itself, by folder.
 * `any` when it puts the folder together too, so it could mean any file.
 */
function mentions(source: string) {
  const text = source.replace(
    /&(?:quot|apos|amp|#34|#39);/g,
    (entity) => ENTITIES[entity]!,
  );
  const names = new Set<string>();
  for (const part of text.split(/[/\\"'`()?#<>=\n]+/)) {
    names.add(part.trim());
    // A srcset lists its files between spaces and commas.
    if (/[\s,]/.test(part))
      for (const name of part.split(/[\s,]+/)) names.add(name);
  }
  for (const name of names)
    if (name.includes("%"))
      try {
        names.add(decodeURIComponent(name));
      } catch {
        // Not an encoded name.
      }
  const inFolder = text.matchAll(/([^/"'`\s(]+)\/([^/"'`$\s.]*)(?=["'`$])/g);
  const atRoot = text.matchAll(/["'`]()([\w-]+)(?:\$\{|["']\s*\+)/g);
  return {
    names,
    unfinished: [...inFolder, ...atRoot].map(([, folder, start]) => ({
      folder: folder!,
      start: start!,
    })),
    any: /\}\/(?![/*])|["'`]\/["'`$]/.test(text),
  };
}

const TEXT_FILE = /\.(html?|css|m?[jt]sx?|json|svg|srt|vtt)$/i;
const DOCUMENT = /\.(md|txt|log|pdf|docx?)$/i;

/**
 * Fingerprints of the files an export of `composition` can load: those its source names, and the
 * ones they name in turn. A script can put a name together, so files it could mean count too.
 * Notes, backups, other timelines and unused media do not.
 */
export async function exportDependencies(
  dir: string,
  composition: string,
  source: string,
) {
  const fingerprints: string[] = [];
  let rest = await projectFiles(dir, composition);
  const texts = [source];
  let unread = false;
  for (const text of texts) {
    const { names, unfinished, any } = mentions(text);
    const left: ProjectFile[] = [];
    for (const file of rest) {
      const { path, size, identity } = file;
      const parts = ["", ...path.split("/")];
      const loads =
        names.has(parts.at(-1)!) ||
        ((any || unread) && !DOCUMENT.test(path)) ||
        unfinished.some(({ folder, start }) =>
          parts.some(
            (part, at) =>
              part === folder && parts[at + 1]?.startsWith(start) === true,
          ),
        );
      if (!loads) {
        left.push(file);
        continue;
      }
      const content = identity ?? (await readFile(join(dir, path), "utf8"));
      fingerprints.push(fingerprint(path, `${size}\0`, content));
      if (identity === null) {
        if (!isPinnedGsap(content)) texts.push(content);
      } else if (TEXT_FILE.test(path) && !unread) {
        // Too long to read, so what it names is unknown.
        unread = true;
        texts.push("");
      }
    }
    rest = left;
  }
  return [...fingerprints.sort(), ...(await studioManifests(dir))].join("\n");
}
