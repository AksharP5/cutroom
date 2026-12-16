import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { fileContentVersion } from "@hyperframes/studio-server";
import { parseHTML } from "linkedom";
import { mediaKind } from "../../shared/media";
import type { Project } from "../../shared/project";
import type { PreviewRevision, TrackGainPreview } from "../../shared/preview";
import { sceneRuns } from "../../shared/timeline/scene";
import { mediaFingerprint } from "../media/cacheKeys";
import type { MediaService, OriginalSounds } from "../media/service";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import { attributeMarkup } from "../timeline/composition";
import type { ParsedComposition } from "../timeline/composition";
import {
  keyframeStyle,
  KEYFRAMES_ATTRIBUTE,
  KEYFRAME_STYLE_ATTRIBUTE,
} from "../timeline/keyframes";
import type { MediaFacts } from "../timeline/media";
import { trackMixStamp } from "../timeline/mix";
import { readTimeline, revisionOf } from "../timeline/read";
import { previewDependencies } from "./previewTiming";
import { previewTimingPolicy } from "./previewTimingPolicy";
import type { SceneIdentities } from "./sceneLayouts";
import { LAYOUT_ATTRIBUTES } from "./sceneLayouts";

type Input = {
  project: Project;
  parsed: ParsedComposition;
  facts: MediaFacts;
  boxes: Record<string, number>;
  revision: PreviewRevision;
};

// Remove only the exact bytes written by the scene editor. Serializing the DOM
// would also erase changes to whitespace, quoting and duplicate attributes.
function placement({ project, parsed, boxes }: Input) {
  const { html, roots, root, timeline } = parsed;
  if (parsed.parseError || html.length > 2_000_000) return;
  const policy = previewTimingPolicy(project.path);
  policy.read(join(project.path, "index.html"), html);
  if (policy.contract() !== "attributes") return;
  const [sheet, ...extra] = roots[0].children[0].children.filter(
    (e) => e.tag === "style" && e.attrs[KEYFRAME_STYLE_ATTRIBUTE] !== undefined,
  );
  const frames = root.children.flatMap(
    (e) => e.attrs[KEYFRAMES_ATTRIBUTE] ?? [],
  );
  if (
    !sheet ||
    extra.length ||
    html.slice(sheet.start, sheet.end) !== keyframeStyle(frames, timeline.fps)
  )
    return;
  const clips = new Map(timeline.clips.map((c) => [c.id, c]));
  const runs = sceneRuns(timeline, {
    width: Number(root.attrs["data-width"]),
    height: Number(root.attrs["data-height"]),
  });
  const fixed = [html.slice(0, sheet.start)],
    moving = new Map<string, string>();
  let cursor = sheet.end;
  for (const node of root.nodes) {
    if (!("tagName" in node)) continue;
    const id = node.attrs.find((a) => a.name === "id")?.value;
    const loc = node.sourceCodeLocation;
    if (!id || !loc?.startTag) return;
    for (const { name, value } of node.attrs)
      if (
        ["data-start", "data-duration", "data-media-start"].includes(name) &&
        !/^\d+(\.\d+)?$/.test(value)
      )
        return;
    if (!Object.hasOwn(boxes, id)) continue;
    const clip = clips.get(id),
      source = parsed.elements.get(id);
    if (
      !clip ||
      !source ||
      source.start !== loc.startOffset ||
      source.start < cursor
    )
      return;
    const attrs = source.attrs,
      steps = runs(clip);
    if (
      steps.some((r) => typeof r.value !== "string") ||
      (attrs["data-hidden"] === undefined) !==
        steps.some((r) => r.placement.enabled) ||
      (attrs["data-hidden"] ?? "") !== "" ||
      (attrs["data-cutroom-scene"] ?? null) !== (clip.scene ?? null) ||
      attrs["data-cutroom-scene-steps"] !== JSON.stringify(clip.sceneSteps)
    )
      return;
    const spans = LAYOUT_ATTRIBUTES.flatMap((key) => {
      const at = loc.attrs?.[key];
      return at ? [{ key, ...at }] : [];
    }).sort((a, b) => a.startOffset - b.startOffset);
    let at = source.start,
      rest = "";
    for (const { startOffset, endOffset, key } of spans) {
      if (
        startOffset <= at ||
        html.slice(startOffset - 1, endOffset) !==
          attributeMarkup([[key, attrs[key]]])
      )
        return;
      rest += html.slice(at, startOffset - 1);
      at = endOffset;
    }
    fixed.push(
      html.slice(cursor, source.start),
      rest + html.slice(at, source.openEnd),
    );
    moving.set(
      id,
      fileContentVersion(html.slice(source.start, source.openEnd)),
    );
    cursor = source.openEnd;
  }
  fixed.push(html.slice(cursor));
  const ids = new Map<string, string>();
  for (const node of parseHTML(ensureHfIds(html)).document.querySelectorAll(
    "main > *",
  )) {
    const hf = node.getAttribute("data-hf-id");
    if (!node.id || ids.has(node.id) || !hf) return;
    ids.set(node.id, hf);
  }
  if (
    ids.size !== root.children.length ||
    new Set(ids.values()).size !== ids.size ||
    moving.size !== Object.keys(boxes).length
  )
    return;
  return { fixed: fileContentVersion(JSON.stringify(fixed)), moving, ids };
}

async function mediaState({ project, parsed, facts }: Input) {
  const paths = new Set(
    parsed.timeline.clips.flatMap((c) =>
      (c.kind === "video" || c.kind === "audio") && c.src ? [c.src] : [],
    ),
  );
  return Promise.all(
    [...paths].map(async (path) => {
      const file = join(project.path, path);
      if (
        !/^assets\/[\w.-]+$/.test(path) ||
        !facts.files.has(path) ||
        !facts.lengths.has(path) ||
        (await realpath(file)) !== file
      )
        throw new Error("Unverified source");
      return mediaFingerprint(file, await stat(file, { bigint: true }));
    }),
  );
}

export type PlacementCheck = (
  input: Input,
  page: string,
  shown: string,
) => Promise<NonNullable<TrackGainPreview["binding"]> | undefined>;

export async function preparePlacement(
  input: Input,
  { found, outside }: SceneIdentities,
  originals: OriginalSounds,
  dependencies: string,
  mixStamp: string,
  store: ProjectStore,
  media: MediaService,
) {
  const { project, parsed, facts, boxes, revision } = input;
  const { html } = parsed;
  if (
    parsed.parseError ||
    html.length > 2_000_000 ||
    facts.footageRefusals.size
  )
    return;
  const sounds = new Set(
    parsed.timeline.clips.flatMap((c) =>
      c.kind === "audio" && c.src && mediaKind(c.src)?.kind === "video"
        ? [c.src]
        : [],
    ),
  );
  if ([...sounds].some((path) => !originals.has(path))) return;
  const files = await mediaState(input);
  // Use the shared projection on the first switch, not while opening a page or
  // replacing one for an unrelated edit. Keep no extra DOM or compiled page.
  let before: ReturnType<typeof placement>;
  return async (target: Input) => {
    if (
      target.project.id !== project.id ||
      target.project.path !== project.path ||
      !isDeepStrictEqual(target.boxes, boxes) ||
      !isDeepStrictEqual(target.facts, facts)
    )
      return false;
    const current = async () => {
      const [src, doc, deps] = await Promise.all([
        readSource(project),
        store.document(project),
        previewDependencies(project.path, "index.html"),
      ]);
      const settings = doc.timelines["index.html"];
      if (
        settings &&
        src.version === target.revision.source &&
        revisionOf(src.version, settings) === target.revision.timeline &&
        revisionOf(revision.source, settings) === revision.timeline &&
        trackMixStamp(doc) === mixStamp &&
        dependencies === deps
      )
        return settings;
    };
    const settings = await current();
    if (!settings) return false;
    if (!before) {
      const loaded = await readTimeline(project, "index.html", html, settings);
      const checked = placement({
        project,
        revision,
        boxes,
        facts,
        parsed: loaded.parsed,
      });
      if (!checked || !isDeepStrictEqual(loaded.facts, facts)) return false;
      for (const [id, hf] of checked.ids)
        if (found.get(id) !== hf) return false;
      before = checked;
    }
    const after = placement(target);
    if (!after || after.fixed !== before.fixed) return false;
    for (const [id, hf] of before.ids) {
      const next = after.ids.get(id);
      if (!next) return false;
      if (before.moving.get(id) !== after.moving.get(id)) {
        if (
          !before.moving.has(id) ||
          !after.moving.has(id) ||
          outside.has(hf) ||
          outside.has(next)
        )
          return false;
      } else if (hf !== next) return false;
    }
    if (!isDeepStrictEqual(await mediaState(target), files)) return false;
    for (const path of sounds)
      if ((await media.soundFormat(project, path)) !== null) return false;
    return !!(await current());
  };
}
