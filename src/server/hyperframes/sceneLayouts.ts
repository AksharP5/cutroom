import { createHash } from "node:crypto";
import { parse, serialize } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parseFpsWithDefault } from "@hyperframes/core";
import {
  KEYFRAME_STYLE_ATTRIBUTE,
  KEYFRAMES_ATTRIBUTE,
  croppedShadows,
  keyframeStyle,
} from "../timeline/keyframes";
import type { SceneLayoutUpdate, TrackGainPreview } from "../../shared/preview";
import type { TimelineSettings } from "../../shared/timeline/schema";
import type { ParsedComposition } from "../timeline/composition";
import { writeClipStyle } from "../timeline/style";
import { hfReferences } from "./hfReferences";

/** What a scene layout writes on a clip. The element's identity hashes its markup, so it follows. */
export const LAYOUT_ATTRIBUTES = [
  KEYFRAMES_ATTRIBUTE,
  "data-cutroom-scene",
  "data-cutroom-scene-steps",
  "data-cutroom-portrait",
  "data-hidden",
] as const;
const POSITION = [
  "data-x",
  "data-y",
  "data-hf-edit-base-x",
  "data-hf-edit-base-y",
] as const;
/** The inline properties a scene covering a whole clip writes. */
const PLACED = { scale: null, "clip-path": null };
const NAMES = [...LAYOUT_ATTRIBUTES, ...POSITION, "style", "data-hf-id"];

export type SceneIdentities = {
  /** Each clip id's element id, as first served. */
  found: Map<string, string>;
  /** Element ids of everything but the linked clips, minted from the page's own file. */
  outside: Set<string>;
  /** Element ids a sub-composition file contributes, minted from that file alone. */
  composed: Set<string>;
  /** Generated ids the page mentions outside its data-hf-id attributes. */
  referenced: Set<string>;
};
type Values = Record<string, string | null>;
export type SceneLayouts = NonNullable<ReturnType<typeof sceneLayouts>>;

/**
 * A served page split into its clips' scene layouts and everything else, or null when its
 * keyframe rules are not exactly the block its clips' keyframes generate.
 */
export function sceneLayouts(
  html: string,
  linked?: {
    boxes: Record<string, number>;
    clip?: TrackGainPreview["clip"];
    /** The clip's level in the loaded page, which the comparison puts back. */
    kept?: string | null;
    identities?: SceneIdentities;
    elements: ParsedComposition["elements"];
    gains: TrackGainPreview["gains"];
    tracks: TimelineSettings["tracks"];
  },
) {
  const document = parse(html);
  const elements: DefaultTreeAdapterTypes.Element[] = [];
  const visit = (node: DefaultTreeAdapterTypes.ParentNode) => {
    // Where the sheet was, the head keeps the line break around it, which shows nothing.
    if (!linked && "tagName" in node && node.tagName === "head")
      node.childNodes = node.childNodes.filter(
        (child) => !("value" in child) || child.value.trim(),
      );
    // The project's manifests hash the page's own content, layouts included.
    node.childNodes = node.childNodes.filter(
      (child) =>
        !(
          "tagName" in child &&
          child.tagName === "meta" &&
          child.attrs.some(
            ({ name, value }) =>
              name === "name" &&
              ["hyperframes-project-signature", "hf-scene-parts"].includes(
                value,
              ),
          )
        ),
    );
    for (const child of node.childNodes)
      if ("tagName" in child) {
        elements.push(child);
        visit(child);
      }
  };
  visit(document);
  const value = (element: DefaultTreeAdapterTypes.Element, name: string) =>
    element.attrs.find((attr) => attr.name === name)?.value ?? null;
  const inCompositionFile = (element: DefaultTreeAdapterTypes.Element) => {
    for (
      let node = element.parentNode;
      node && "attrs" in node;
      node = node.parentNode
    )
      if (value(node, "data-composition-file") !== null) return true;
    return false;
  };
  if (linked?.identities)
    for (const id of hfReferences(html).mentioned())
      linked.identities.referenced.add(id);
  const root = elements.find((element) =>
    element.attrs.some((attr) => attr.name === "data-composition-id"),
  );
  const fps = parseFpsWithDefault(
    root && (value(root, "data-fps") ?? undefined),
  );
  if (!fps.ok) return null;
  const keyframes: string[] = [];
  const clips = new Map<string, Values>();
  const faders = new Set<number>();
  let matched = false;
  for (const element of elements) {
    const layout = value(element, KEYFRAMES_ATTRIBUTE);
    const id = value(element, "id");
    if (linked) {
      const clip = linked.clip;
      if (
        clip &&
        (id === clip.id ||
          value(element, "data-hf-cutroom-clip-id") === clip.id ||
          value(element, "data-hf-id") === clip.hf)
      ) {
        const original = linked.elements.get(clip.id);
        if (
          matched ||
          !original ||
          element.parentNode !== root ||
          element.tagName !== "audio" ||
          id !== clip.id ||
          value(element, "data-hf-id") !== clip.hf ||
          value(element, "data-hf-cutroom-clip-id") !== id ||
          value(element, "data-hf-render-id") !== id ||
          value(element, "data-hf-group-render-id") !== clip.group ||
          value(element, "data-audio-group") !== clip.group ||
          value(element, "src") !== clip.src ||
          value(element, "data-volume") !== clip.to ||
          value(element, "data-automation") !==
            original.attrs["data-automation"] ||
          value(element, "data-link") !== original.attrs["data-link"] ||
          value(element, "data-fx-chain") !== null ||
          value(element, "data-cutroom-version-owner") !== null
        )
          return null;
        matched = true;
        const kept = linked.kept ?? null;
        element.attrs =
          kept === null
            ? element.attrs.filter((a) => a.name !== "data-volume")
            : element.attrs.map((a) =>
                a.name === "data-volume" ? { ...a, value: kept } : a,
              );
      }
      if (linked.identities) {
        const hf = value(element, "data-hf-id");
        if (hf) {
          const { found, outside, composed } = linked.identities;
          if (id && !found.has(id)) found.set(id, hf);
          if (!id || !Object.hasOwn(linked.boxes, id))
            (inCompositionFile(element) ? composed : outside).add(hf);
        }
      }
      if (element.tagName === "hf-audio-group" && element.parentNode === root) {
        const index = value(element, "data-cutroom-track");
        const track = linked.tracks.find((t) => String(t.index) === index);
        const gain = linked.gains.find((g) => g.id === id);
        if (
          track &&
          gain &&
          track.volume === gain.volume &&
          value(element, "data-volume") === String(gain.volume)
        ) {
          if (faders.has(track.index)) return null;
          faders.add(track.index);
          element.attrs = element.attrs.filter(
            ({ name }) => name !== "data-volume" && name !== "data-hf-id",
          );
        }
      }
      if (!id || !Object.hasOwn(linked.boxes, id)) {
        if (layout !== null) return null;
        continue;
      }
      const source = linked.elements.get(id);
      if (
        !source ||
        element.tagName !== "video" ||
        element.parentNode !== root ||
        value(element, "muted") === null
      )
        return null;
      const placement: string[] = ["style", ...POSITION];
      for (const name of [...placement, ...LAYOUT_ATTRIBUTES])
        if (value(element, name) !== (source.attrs[name] ?? null)) return null;
      element.attrs = element.attrs.filter(
        ({ name }) => !placement.includes(name),
      );
    }
    if (layout !== null) keyframes.push(layout);
    if (!LAYOUT_ATTRIBUTES.some((name) => value(element, name) !== null))
      continue;
    if (!id || clips.has(id)) return null;
    const rest = writeClipStyle(value(element, "style") ?? undefined, PLACED);
    clips.set(
      id,
      Object.fromEntries(NAMES.map((name) => [name, value(element, name)])),
    );
    element.attrs = element.attrs.flatMap((attr) =>
      attr.name === "style"
        ? rest === null
          ? []
          : [{ ...attr, value: rest }]
        : NAMES.includes(attr.name)
          ? []
          : [attr],
    );
  }
  if (
    linked &&
    ((linked.clip && !matched) ||
      clips.size !== Object.keys(linked.boxes).length)
  )
    return null;
  // The source keeps the generated sheet as its own element. The compiler trims each head sheet
  // and joins them with a blank line into the first one.
  const shadows = croppedShadows(
    elements.map((element) =>
      Object.fromEntries(element.attrs.map(({ name, value }) => [name, value])),
    ),
  );
  // A layout written in place can't rewrite the crop a shadow follows.
  if (shadows.some(({ motion }) => motion)) return null;
  const style = keyframeStyle(keyframes, fps.value, shadows);
  if (style) {
    const block = style
      .slice(style.indexOf(">") + 1, style.lastIndexOf("<"))
      .trim();
    const removed = elements.some((element) => {
      if (element.tagName !== "style") return false;
      const [text, ...rest] = element.childNodes;
      if (!text || rest.length || !("value" in text)) return false;
      if (
        !linked &&
        element.attrs.some(({ name }) => name === KEYFRAME_STYLE_ATTRIBUTE) &&
        text.value.trim() === block
      ) {
        const parent = element.parentNode;
        if (parent)
          parent.childNodes = parent.childNodes.filter(
            (node) => node !== element,
          );
        return true;
      }
      const without = [`${block}\n\n`, `\n\n${block}`].find((part) =>
        text.value.includes(part),
      );
      if (without)
        text.value = text.value.replace(without, linked ? "/* layout */" : "");
      return without !== undefined;
    });
    if (!removed) return null;
  }
  return {
    rest: createHash("sha256").update(serialize(document)).digest("hex"),
    faders,
    clips,
    fps: fps.value,
  };
}

/**
 * The writes that take a page from `shown` to `next` when they differ only in their clips' scene
 * layouts, with the generated rules for each keyframes value written; null when they differ
 * in anything else, or not at all.
 */
export function sceneLayoutUpdate(
  shown: SceneLayouts,
  next: SceneLayouts,
): SceneLayoutUpdate | null {
  // A clip that gains or loses a layout also changes the markup outside it.
  if (shown.rest !== next.rest) return null;
  const clips: Record<string, Values> = {};
  for (const [id, after] of next.clips) {
    const before = shown.clips.get(id);
    if (!before) return null;
    if (NAMES.every((name) => before[name] === after[name])) continue;
    const { "data-hf-id": minted = null, ...values } = after;
    // A saved file names no element ids, so its page keeps the ones it was served with.
    clips[id] = minted === null ? values : after;
  }
  if (!Object.keys(clips).length) return null;
  // Alone, a value generates the base rule every value shares, then its own rules.
  const blocks = new Map<string, string[]>();
  for (const values of Object.values(clips)) {
    const value = values[KEYFRAMES_ATTRIBUTE];
    const lines = value && keyframeStyle([value], next.fps)?.split("\n");
    if (value && lines) blocks.set(value, lines.slice(1, -1));
  }
  const [base = ""] = blocks.values().next().value ?? [];
  return {
    clips,
    base,
    rules: Object.fromEntries(
      [...blocks].map(([value, [, ...rules]]) => [value, rules.join("\n")]),
    ),
  };
}
