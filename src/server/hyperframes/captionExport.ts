import { readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { resolvePreviewCompositionSrc } from "@hyperframes/core/compiler";
import { MOTION_BLUR_ATTR } from "@hyperframes/core/motion-blur-settings";
import { defaultTreeAdapter, parse, serializeOuter } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { generatedCaptionChanges } from "../captions/captions";
import { projectPath } from "../projects/path";
import { playedCompositions } from "../projects/sceneSources";
import { transparentLayerStyle } from "../resolve/layers";
import { trackStackingStyle } from "../timeline/composition";
import { writtenTitleStyle } from "../timeline/titles";
import { transitionStyle } from "../timeline/transitions";
import type { ExportOptions } from "../../shared/export";
import { REGION_STYLE_ATTRIBUTE } from "../../shared/timeline/regionStyle";
import type { Fps } from "../../shared/timeline/schema";
import {
  activeContent,
  attribute,
  attributes,
  elements,
  isKeyframeSheet,
  MOTION_BLUR_ATTRIBUTES,
  regionFrames,
  ROOT_ATTRIBUTES,
  scriptAnchor,
} from "./directPlan";
import { staticPageStyle } from "./foregroundTitle";

const HOST_ATTRIBUTES = new Set([
  "id",
  "class",
  "data-composition-id",
  "data-composition-src",
  "data-start",
  "data-duration",
  "data-playback-start",
  "data-media-start",
  "data-track-index",
  "data-track-kind",
  "data-width",
  "data-height",
  "data-timeline-label",
  "data-hf-id",
  "data-hidden",
  "data-cutroom-track-hidden",
]);

type CaptionHost = {
  start: number;
  end: number;
  edges: number[];
  path: string;
  source: string;
};

/** Only files we can reproduce from Cutroom's caption data have predictable picture changes. */
export async function captionExport(
  html: string,
  projectDir: string,
  sources: Record<string, string> | undefined,
  libraries: ReadonlySet<string>,
  fps: Fps,
) {
  if (!html.includes("data-track-kind")) return;
  const page = elements(parse(html)).find(({ tagName }) => tagName === "html");
  const head = page && elements(page).find(({ tagName }) => tagName === "head");
  const body = page && elements(page).find(({ tagName }) => tagName === "body");
  const root = body && elements(body)[0];
  const id = root && attribute(root, "data-composition-id");
  if (
    !page ||
    !head ||
    !body ||
    !root ||
    !id ||
    elements(body).length !== 1 ||
    [body, root].some((node) =>
      node.childNodes.some(
        (child) => defaultTreeAdapter.isTextNode(child) && child.value.trim(),
      ),
    ) ||
    [page, head, body].some((node) =>
      node.attrs.some(({ name }) => name !== "lang"),
    ) ||
    root.attrs.some(
      ({ name }) =>
        !ROOT_ATTRIBUTES.has(name) && !MOTION_BLUR_ATTRIBUTES.has(name),
    ) ||
    activeContent(root)
  )
    return;
  const clips = elements(root);
  const tracks = clips.flatMap((clip) => {
    const track = Number(attribute(clip, "data-track-index"));
    return clip.tagName !== "audio" && Number.isInteger(track) ? [track] : [];
  });
  // A Resolve layer leaves out the timeline's look but keeps the rule for its track.
  for (const [, track] of html.matchAll(
    /\[data-start\]\[data-track-index="(\d+)"\]:not\(audio\)/g,
  ))
    tracks.push(Number(track));
  const knownStyles = new Set([
    `<style data-cutroom-track-layer="">@layer cutroom-tracks;</style>`,
    trackStackingStyle(id, tracks),
    writtenTitleStyle(html, clips.map(attributes), fps),
    transitionStyle(),
    transparentLayerStyle(id),
  ]);
  for (const element of elements(head)) {
    if (
      element.tagName === "title" ||
      (element.tagName === "meta" &&
        attribute(element, "http-equiv") === undefined)
    )
      continue;
    if (
      element.tagName === "script" &&
      element.attrs.length === 1 &&
      !element.childNodes.length &&
      libraries.has(attribute(element, "src") ?? "")
    )
      continue;
    const css = element.childNodes
      .filter(defaultTreeAdapter.isTextNode)
      .map(({ value }) => value)
      .join("");
    // The keyframe sheet animates only clips that carry keyframes, which a host never does. A zoom
    // that takes in the captions captures whole frames, so its sheet never moves their layer.
    if (
      element.tagName === "style" &&
      (knownStyles.has(serializeOuter(element)) ||
        isKeyframeSheet(element, root, fps) ||
        (attribute(element, REGION_STYLE_ATTRIBUTE) === "1" &&
          regionFrames(
            html,
            css.trim(),
            root,
            fps,
            Number(attribute(root, "data-width")),
            Number(attribute(root, "data-height")),
          )) ||
        staticPageStyle(css, false))
    )
      continue;
    return;
  }
  const hosts = new Map<string, CaptionHost>();
  for (const clip of clips) {
    const name = attribute(clip, "id");
    const src = attribute(clip, "data-composition-src");
    if (
      !name ||
      clip.tagName !== "div" ||
      attribute(clip, "class") !== "clip" ||
      attribute(clip, "data-track-kind") !== "captions" ||
      !src ||
      !/^[\w./-]+\.html$/.test(src) ||
      clip.childNodes.length ||
      clip.attrs.some(({ name }) => !HOST_ATTRIBUTES.has(name)) ||
      clips.some((other) => other !== clip && attribute(other, "id") === name)
    )
      continue;
    const times = [
      attribute(clip, "data-start"),
      attribute(clip, "data-duration"),
      attribute(clip, "data-playback-start") ??
        attribute(clip, "data-media-start") ??
        "0",
    ] as const;
    if (times.some((value) => !/^\d+(?:\.\d+)?$/.test(value ?? ""))) continue;
    const start = Number(times[0]);
    const duration = Number(times[1]);
    const offset = Number(times[2]);
    if (![start, duration, offset].every(Number.isFinite) || duration === 0)
      continue;
    try {
      const path = await projectPath({ path: projectDir }, src);
      if (path !== join(projectDir, src)) continue;
      const source = sources?.[path] ?? (await readFile(path, "utf8"));
      const edges = generatedCaptionChanges(
        source,
        html,
        attribute(clip, "data-composition-id"),
      );
      if (!edges) continue;
      hosts.set(name, {
        start,
        end: start + duration,
        edges: edges.map((time) => start - offset + time),
        path,
        source,
      });
    } catch {
      // A source that can't be proved identical still goes through the regular renderer.
    }
  }
  if (!hosts.size) return;
  // Another scene can load CSS or run a script even when its host is hidden.
  const layer =
    !clips.some(
      (clip) =>
        (attribute(clip, "data-composition-src") !== undefined ||
          attribute(clip, "data-composition-id") !== undefined) &&
        !hosts.has(attribute(clip, "id") ?? ""),
    ) &&
    clips.every(
      (clip) =>
        hosts.has(attribute(clip, "id") ?? "") ||
        attribute(clip, "data-hidden") !== undefined ||
        (clip.tagName === "audio" &&
          attribute(clip, "controls") === undefined &&
          attribute(clip, "style") === undefined) ||
        (clip.tagName === "hf-audio-group" && !clip.childNodes.length) ||
        scriptAnchor(clip),
    );
  const visible = clips.flatMap((clip) => {
    const host = hosts.get(attribute(clip, "id") ?? "");
    return host && attribute(clip, "data-hidden") === undefined ? [host] : [];
  });
  return { hosts, layer: layer ? visible : [] };
}

export function captionHolds(
  hosts: readonly Pick<CaptionHost, "start" | "end" | "edges">[],
  range: NonNullable<ExportOptions["range"]>,
  fps: Fps,
) {
  if (fps.num / fps.den > 240) return;
  const frames = new Set([range.start]);
  const add = (frame: number) => {
    if (frame > range.start && frame < range.end) frames.add(frame);
  };
  for (const { start, end, edges } of hosts) {
    for (const time of [start, end, ...edges]) {
      if (time < start || time > end) continue;
      const edge = (time * fps.num) / fps.den;
      // Draw the frame on the clock edge and the settled frame after it. Near an
      // edge the CSS ramp and runtime rounding can both affect which word shows.
      const guard = 0.05;
      const frame = Math.ceil(edge - guard);
      add(frame);
      if (frame - edge < guard) add(frame + 1);
    }
  }
  if (frames.size < range.end - range.start)
    return [...frames].sort((a, b) => a - b);
}

/**
 * What each scene says about drawing it on its own layer, by host id, from its file and the scenes
 * it plays. `refusals` is why it can't: its markup blends with or filters the picture beneath it,
 * or it plays media whose sound the export's own mix would not hear. `scripted` scenes run code, or
 * may through a file they load.
 */
export async function sceneLayers(
  html: string,
  projectDir: string,
  sources: Record<string, string> | undefined,
  /** Generated captions, whose words change colour but never move. */
  captions?: ReadonlyMap<string, CaptionHost>,
) {
  const blurred = html.includes(`${MOTION_BLUR_ATTR.enable}="on"`);
  const refusals = new Map<string, string>();
  const scripted = new Set<string>();
  if (!html.includes("data-composition-src")) return { refusals, scripted };
  const visit = async (node: DefaultTreeAdapterTypes.ParentNode) => {
    for (const element of elements(node)) {
      const id = attribute(element, "id");
      const src = attribute(element, "data-composition-src");
      if (id && src) {
        // Its own scenes draw on the same layer, and their sound is missing from the mix too.
        const selected = resolvePreviewCompositionSrc(
          projectDir,
          "index.html",
          src,
        );
        const files = selected
          ? await playedCompositions(
              projectDir,
              relative(projectDir, selected.file).split(sep).join("/"),
            )
          : [];
        const read = await Promise.all(
          [...files].map((file) =>
            projectPath({ path: projectDir }, file)
              .then((path) => sources?.[path] ?? readFile(path, "utf8"))
              .catch(() => ""),
          ),
        );
        const source = read.join("\n");
        if (
          !source ||
          /<script\b|<iframe\b|\bdata-composition-src\b|[\s"'/]on[a-z]+\s*=/i.test(
            source,
          )
        )
          scripted.add(id);
        if (
          /mix-blend-mode|backdrop-filter|mixBlendMode|backdropFilter/.test(
            source,
          )
        )
          refusals.set(id, "it blends with the picture beneath it");
        else if (/<(audio|video)\b/i.test(source))
          refusals.set(id, "it plays media of its own");
        else if (blurred && !captions?.has(id))
          refusals.set(id, "motion blur can smear what moves in it");
      }
      await visit(element);
    }
  };
  await visit(parse(html));
  return { refusals, scripted };
}
