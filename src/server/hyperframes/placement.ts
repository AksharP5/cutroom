import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { fileContentVersion } from "@hyperframes/studio-server";
import { parseHTML } from "linkedom";
import { mediaKind } from "../../shared/media";
import type { Project } from "../../shared/project";
import {
  AppliedSchema,
  attenuation,
  linkedVoice,
  type Applied,
  type PreviewRevision,
  type TrackGainPreview,
} from "../../shared/preview";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { sceneRuns } from "../../shared/timeline/scene";
import type { Placement } from "../../shared/timeline/scene";
import { transformStyle } from "../../shared/timeline/transform";
import { mediaFingerprint } from "../media/cacheKeys";
import { canKeepSound } from "../media/service";
import type { MediaService, SoundChecks } from "../media/service";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import { attributeMarkup } from "../timeline/composition";
import { positionAttributes } from "../timeline/position";
import { writeClipStyle } from "../timeline/style";
import type { ParsedComposition } from "../timeline/composition";
import {
  croppedShadows,
  keyframeStyle,
  KEYFRAMES_ATTRIBUTE,
  KEYFRAME_STYLE_ATTRIBUTE,
} from "../timeline/keyframes";
import type { MediaFacts } from "../timeline/media";
import { trackMixStamp } from "../timeline/mix";
import { readTimeline, revisionOf } from "../timeline/read";
import { previewDependencies } from "./previewTiming";
import { previewTimingPolicy } from "./previewTimingPolicy";
import { isGeneratedHfId } from "./hfReferences";
import type { SceneIdentities } from "./sceneLayouts";
import { LAYOUT_ATTRIBUTES } from "./sceneLayouts";
import { soundSrc } from "./soundPreview";

type Span = { key: string; startOffset: number; endOffset: number };

type Input = {
  project: Project;
  parsed: ParsedComposition;
  facts: MediaFacts;
  boxes: Record<string, number>;
  revision: PreviewRevision;
};

/** Where a static scene writes its picture: position offsets, and `scale` and `clip-path` in the style. */
const GEOMETRY = [
  "style",
  "data-x",
  "data-y",
  "data-hf-edit-base-x",
  "data-hf-edit-base-y",
] as const;
const NEUTRAL = { x: null, y: null, scaleX: null, scaleY: null, crop: null };

/** Whether the clip's geometry is exactly what its scene writes, in the form Cutroom writes it. */
function generated(
  attrs: Record<string, string>,
  placed: Omit<Placement, "enabled"> | undefined,
) {
  if (!placed) return false;
  const values = { ...NEUTRAL, ...placed };
  const owned = transformStyle({ ...values, rotation: null });
  const style = attrs.style ?? null;
  const declarations = (text: string | null) =>
    (text ?? "").split("; ").toSorted().join("; ");
  return (
    writeClipStyle(attrs.style, {}) === style &&
    declarations(style) ===
      declarations(
        writeClipStyle(attrs.style, {
          scale: owned.scale,
          "clip-path": owned["clip-path"],
        }),
      ) &&
    positionAttributes({}, values).every(
      ([name, value]) => (attrs[name] ?? null) === value,
    )
  );
}

// Remove only the exact bytes written by the scene editor. Serializing the DOM
// would also erase changes to whitespace, quoting and duplicate attributes.
function placement(
  { project, parsed, boxes }: Input,
  omit?: [number, number],
  restore = "",
) {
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
    html.slice(sheet.start, sheet.end) !==
      keyframeStyle(
        frames,
        timeline.fps,
        croppedShadows(root.children.map(({ attrs }) => attrs)),
      )
  )
    return;
  const clips = new Map(timeline.clips.map((c) => [c.id, c]));
  const runs = sceneRuns(timeline, {
    width: Number(root.attrs["data-width"]),
    height: Number(root.attrs["data-height"]),
  });
  const fixedText = (start: number, end = html.length) =>
    omit && start <= omit[0] && end >= omit[1]
      ? html.slice(start, omit[0]) + restore + html.slice(omit[1], end)
      : html.slice(start, end);
  const fixed = [html.slice(0, sheet.start)],
    moving = new Map<string, string>(),
    geometry = new Map<string, { markup: string; generated: boolean }>();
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
    const located = (keys: readonly string[]) =>
      keys.flatMap((key) => {
        const at = loc.attrs?.[key];
        return at ? [{ key, ...at }] : [];
      });
    const exact = ({ key, startOffset, endOffset }: Span) =>
      html.slice(startOffset - 1, endOffset) ===
      attributeMarkup([[key, attrs[key]]]);
    // A scene's geometry leaves the fixed text only when it is written exactly, so the check
    // below can compare it whole; the rest of the style stays fixed.
    const shape = located(GEOMETRY);
    const cut = shape.every(exact) ? shape : [];
    const style = cut.length
      ? writeClipStyle(attrs.style, { scale: null, "clip-path": null })
      : null;
    const spans = [...located(LAYOUT_ATTRIBUTES), ...cut].sort(
      (a, b) => a.startOffset - b.startOffset,
    );
    let at = source.start,
      rest = "";
    for (const span of spans) {
      if (span.startOffset <= at || !exact(span)) return;
      rest += html.slice(at, span.startOffset - 1);
      if (span.key === "style" && style !== null)
        rest += attributeMarkup([["style", style]]);
      at = span.endOffset;
    }
    const only = steps.length === 1 ? steps[0]!.placement : undefined;
    geometry.set(id, {
      markup: cut
        .map(({ startOffset, endOffset }) =>
          html.slice(startOffset - 1, endOffset),
        )
        .join(""),
      generated:
        cut === shape &&
        generated(
          attrs,
          clip.sceneSteps ? NEUTRAL : only?.enabled ? only : undefined,
        ),
    });
    fixed.push(
      fixedText(cursor, source.start),
      rest + html.slice(at, source.openEnd),
    );
    moving.set(
      id,
      fileContentVersion(html.slice(source.start, source.openEnd)),
    );
    cursor = source.openEnd;
  }
  fixed.push(fixedText(cursor));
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
  return {
    fixed: fileContentVersion(JSON.stringify(fixed)),
    moving,
    ids,
    geometry,
  };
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

export function appliedHint(value: string | null | undefined) {
  if (!value || value.length > 1000) return;
  try {
    return AppliedSchema.parse(JSON.parse(value));
  } catch {
    return;
  }
}

export function clipProjection(
  project: Project,
  parsed: ParsedComposition,
  settings: TimelineSettings,
  previous: Applied,
  base: string,
  shown: string,
  levelId: string,
  kept: string | null | undefined,
  copied: ReadonlySet<string>,
  compiled = false,
) {
  const { html, root } = parsed;
  const held = previous.clip;
  if (parsed.parseError || html.length > 2_000_000 || kept === undefined)
    return;
  if (kept !== null && !attenuation.safeParse(kept).success) return;
  const e = parsed.elements.get(levelId);
  if (!e || e.tag !== "audio" || !root.children.includes(e)) return;
  const {
    id,
    src,
    "data-volume": raw,
    "data-hf-id": hf,
    "data-audio-group": group,
  } = e.attrs;
  const to = raw ?? null,
    from = held?.level ?? kept;
  if (
    id !== levelId ||
    !group ||
    !hf ||
    !src ||
    !e.attrs["data-link"] ||
    !e.attrs["data-automation"] ||
    e.attrs["data-fx-chain"] !== undefined ||
    e.attrs["data-cutroom-version-owner"] !== undefined ||
    e.attrs["data-hidden"] !== undefined ||
    (held ? held.id !== id : to === kept) ||
    (kept !== null && to === null)
  )
    return;
  const marker = (v: string | null) =>
    v === kept
      ? base
      : fileContentVersion(JSON.stringify([base, id, src, hf, group, v]));
  if (shown !== marker(from)) return;
  const attr = (v: string | null) =>
    v === null ? "" : attributeMarkup([["data-volume", v]]);
  const end = e.openEnd - 1,
    start = end - attr(to).length;
  if (html.slice(start, end) !== attr(to)) return;
  const target = parsed.timeline.clips.find((c) => c.id === id);
  if (
    !target ||
    !linkedVoice(target) ||
    (target.volume === null ? null : String(target.volume)) !== to ||
    target.src !== src ||
    target.link !== e.attrs["data-link"]
  )
    return;
  if (from !== to) {
    if (
      revisionOf(project, "index.html", previous.source, settings) !==
        previous.timeline ||
      fileContentVersion(
        html.slice(0, start) + attr(from) + html.slice(end),
      ) !== previous.source
    )
      return;
  } else if (!compiled) return;
  return {
    clip: {
      id,
      hf,
      src: copied.has(src) ? soundSrc(src) : src,
      group,
      from,
      to,
      next: marker(to),
    },
    omit: [start, end] as [number, number],
    kept,
    restore: attr(kept),
  };
}

export type PlacementCheck = (
  input: Input,
  page: string,
  shown: string,
  expected?: Applied,
  levelId?: string,
) => Promise<NonNullable<TrackGainPreview["binding"]> | undefined>;

export async function preparePlacement(
  input: Input,
  { found, outside, composed, referenced }: SceneIdentities,
  soundChecks: SoundChecks,
  copied: ReadonlySet<string>,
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
  const sounds = new Set(copied);
  for (const clip of parsed.timeline.clips)
    if (
      clip.kind === "audio" &&
      clip.src &&
      mediaKind(clip.src)?.kind === "video"
    )
      sounds.add(clip.src);
  if ([...sounds].some((path) => !soundChecks.has(path))) return;
  const files = await mediaState(input);
  // A sub-composition's element ids are minted from its own file, so a clip in this one cannot
  // take or release them; only a mention elsewhere in the page could make one select the clip.
  const shared = (hf: string) =>
    outside.has(hf) ||
    (composed.has(hf) && (!isGeneratedHfId(hf) || referenced.has(hf)));
  // Use the shared projection on the first switch, not while opening a page or
  // replacing one for an unrelated edit. Keep no extra DOM or compiled page.
  let before: ReturnType<typeof placement>;
  // Levels root audio had when the page loaded. The fixed bytes or compiled rest prove the element.
  let levels: Map<string, string> | undefined;
  const level = (id: string) => levels && (levels.get(id) ?? null);
  const check = async (
    target: Input,
    shown: string,
    base: string,
    expected?: Applied,
    levelId?: string,
  ) => {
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
        revisionOf(project, "index.html", src.version, settings) ===
          target.revision.timeline &&
        revisionOf(project, "index.html", revision.source, settings) ===
          revision.timeline &&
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
      levels = new Map(
        loaded.parsed.root.children.flatMap((e) =>
          e.tag === "audio" && e.attrs.id && e.attrs["data-volume"]
            ? [[e.attrs.id, e.attrs["data-volume"]]]
            : [],
        ),
      );
    }
    const id = expected?.clip?.id ?? levelId;
    const projection =
      expected && id
        ? clipProjection(
            project,
            target.parsed,
            settings,
            expected,
            base,
            shown,
            id,
            level(id),
            copied,
          )
        : undefined;
    if (!projection && (expected?.clip || shown !== base)) return false;
    const after = placement(target, projection?.omit, projection?.restore);
    if (!after) return false;
    const clip = projection?.clip;
    if (
      after.fixed !== before.fixed ||
      (clip &&
        (found.get(clip.id) !== clip.hf ||
          after.ids.get(clip.id) !== clip.hf ||
          before.ids.get(clip.id) !== clip.hf))
    )
      return false;
    // A scene switch may rewrite a static clip's geometry only from one generated layout to another.
    for (const [id, shape] of before.geometry) {
      const next = after.geometry.get(id);
      if (
        !next ||
        (shape.markup !== next.markup && !(shape.generated && next.generated))
      )
        return false;
    }
    for (const [id, hf] of before.ids) {
      const next = after.ids.get(id);
      if (!next) return false;
      if (before.moving.get(id) !== after.moving.get(id)) {
        if (
          !before.moving.has(id) ||
          !after.moving.has(id) ||
          shared(hf) ||
          shared(next)
        )
          return false;
      } else if (hf !== next) return false;
    }
    if (!isDeepStrictEqual(await mediaState(target), files)) return false;
    for (const path of sounds)
      if (!canKeepSound(path, await media.soundFormat(project, path)))
        return false;
    if (!(await current())) return false;
    return clip ?? true;
  };
  return Object.assign(check, { level });
}
