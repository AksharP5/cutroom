import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { STUDIO_MOTION_PATH } from "@hyperframes/studio-server";
import type { Project } from "../../shared/project";
import { needsGradeCapture } from "../../shared/timeline/grade";
import { scenePartners } from "../../shared/timeline/scene";
import { transformStyle } from "../../shared/timeline/transform";
import { titleAttributes } from "../timeline/titles";
import { isMissing, starterTimelineCss } from "../projects/store";
import { generatedCaptionIds } from "../captions/project";
import { generatedTimelineStyles } from "../timeline/joinSource";
import type { ParsedComposition } from "../timeline/composition";
import type { MediaFacts } from "../timeline/media";

const common = "id data-start data-duration data-track-index".split(" ");
const audio = new Set([
  ...common,
  ..."src data-link data-media-start data-fade-in data-fade-out data-automation data-fx-chain data-transition-in data-transition-out data-transition-in-duration data-transition-out-duration data-transition-in-align data-transition-out-align data-transition-out-under data-audio-group data-hf-id data-volume".split(
    " ",
  ),
]);
const group = new Set([
  "id",
  "data-cutroom-track",
  "data-volume",
  "data-fx-chain",
]);
const captions = new Set([
  ...common,
  "class",
  "data-composition-id",
  "data-composition-src",
  "data-width",
  "data-height",
  "data-timeline-label",
  "data-track-kind",
]);

/** Only the generated page can leave hidden footage in place without changing another layer's CSS. */
export async function linkedBoxes(
  project: Project,
  parsed: ParsedComposition,
  sizes: MediaFacts["sizes"],
) {
  const { timeline, root, roots, html } = parsed;
  if (
    !timeline.clips.some(
      (c) => c.kind === "video" && c.link && (c.scene || c.sceneSteps),
    ) ||
    timeline.look ||
    timeline.tracks.some((t) => !t.enabled)
  )
    return;
  const [page] = roots;
  const [head, body] = page?.children ?? [];
  if (
    roots.length !== 1 ||
    page?.tag !== "html" ||
    page.children.length !== 2 ||
    head?.tag !== "head" ||
    body?.tag !== "body" ||
    body.children.length !== 1 ||
    body.children[0] !== root ||
    root.tag !== "main" ||
    root.attrs.class !== "stage" ||
    root.attrs.id !== "main" ||
    root.attrs["data-composition-id"] !== "main" ||
    root.attrs.style !== undefined ||
    Object.keys(head.attrs).length
  )
    return;
  if (
    [page, head, body, root].some((n) =>
      n.nodes.some((child) => "value" in child && child.value.trim()),
    )
  )
    return;
  const sheets = generatedTimelineStyles(parsed);
  const starter = `<style>\n${starterTimelineCss}</style>`;
  sheets.add(starter);
  for (const node of head.children) {
    const markup = html.slice(node.start, node.end);
    if (node.tag === "style" && sheets.delete(markup)) continue;
    if (
      markup === '<meta charset="UTF-8">' ||
      markup === '<script src="assets/vendor/gsap.min.js"></script>' ||
      (node.tag === "title" && !Object.keys(node.attrs).length)
    )
      continue;
    return;
  }
  if (sheets.has(starter)) return;
  // Studio motion can select another layer by an angle's scene attributes.
  if (
    await lstat(join(project.path, STUDIO_MOTION_PATH)).catch(
      (error: unknown) => !isMissing(error),
    )
  )
    return;
  const generated = await generatedCaptionIds(project, "index.html", parsed);
  const clips = new Map(timeline.clips.map((c) => [c.id, c]));
  const partners = scenePartners(timeline);
  const ids = new Set<string>();
  const boxes: Record<string, number> = Object.create(null);
  for (const node of root.children) {
    const { attrs, tag } = node;
    const id = attrs.id;
    if (!id || ids.has(id) || node.children.length || node.content.length)
      return;
    ids.add(id);
    const clip = clips.get(id);
    if (tag !== "video") {
      let allowed: Set<string> | undefined;
      if (tag === "hf-audio-group") allowed = group;
      if (tag === "audio" && clip?.kind === "audio") allowed = audio;
      if (tag === "div" && attrs.class === "clip") {
        if (generated.has(id)) allowed = captions;
        if (clip?.title) {
          const written = titleAttributes(clip.title, timeline.fps);
          if (written.some(([key, value]) => (attrs[key] ?? null) !== value))
            return;
          allowed = new Set([
            ...common,
            "class",
            ...written.map(([key]) => key),
          ]);
        }
      }
      if (!allowed || Object.keys(attrs).some((k) => !allowed.has(k))) return;
      continue;
    }
    if (
      clip?.kind !== "video" ||
      !clip.src ||
      !sizes.has(clip.src) ||
      clip.mediaStart === null ||
      clip.hasAudio ||
      clip.keyframes ||
      clip.background ||
      clip.versions ||
      clip.transitionIn ||
      clip.transitionOut ||
      clip.pictureFadeIn ||
      clip.pictureFadeOut ||
      clip.rotation ||
      clip.opacity !== null ||
      clip.style.mask ||
      clip.sourceRestrictions?.grade ||
      needsGradeCapture(clip.gradeExtras) ||
      clip.grade?.details?.vignette ||
      attrs["data-hf-id"] !== undefined
    )
      return;
    if (!clip.link) {
      if (!clip.enabled || clip.scene || clip.sceneSteps) return;
      continue;
    }
    const source = timeline.sources?.[clip.src],
      size = sizes.get(clip.src)!;
    if (
      !source?.role ||
      source.size?.width !== size.width ||
      source.size.height !== size.height ||
      partners(clip, source.role).length !== 1 ||
      (!clip.scene && !clip.sceneSteps) ||
      attrs.muted === undefined
    )
      return;
    const match =
      /^position:absolute;\s*inset:0;\s*width:(\d+(?:\.\d+)?)%;\s*height:100%;\s*object-fit:contain/.exec(
        attrs.style ?? "",
      );
    const percent = Number(match?.[1]);
    if (!match || !(percent > 0 && percent <= 100)) return;
    const fixed = Object.entries(transformStyle(clip))
      .flatMap(([name, value]) => (value === null ? [] : `; ${name}: ${value}`))
      .join("");
    if (attrs.style !== match[0] + fixed) return;
    for (const axis of ["x", "y"]) {
      const offset = attrs[`data-${axis}`],
        base = attrs[`data-hf-edit-base-${axis}`];
      if (
        (offset !== undefined || base !== undefined) &&
        (base !== "0" || offset !== String(clip[axis === "x" ? "x" : "y"] ?? 0))
      )
        return;
    }
    boxes[id] = (Number(root.attrs["data-width"]) * percent) / 100;
  }
  return boxes;
}
