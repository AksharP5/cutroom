import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  checkSubCompositionUsability,
  parseHTMLContent,
  planCompositionAssembly,
  resolvePreviewCompositionSrc,
} from "@hyperframes/core/compiler";
import { resolveSubCompositionContent } from "@hyperframes/parsers/sub-composition-validity";
import { readProjectFile } from "@hyperframes/parsers/asset-resolution";
import { rewriteAssetPath } from "@hyperframes/parsers/asset-paths";
import {
  decodeAuthoredAttribute,
  encodeUrlPath,
  scanHtmlOpeningTags,
} from "@hyperframes/parsers";
import { parseDeclarations } from "../../shared/variables.ts";
import { isTimelinePath } from "../../shared/sourcePaths.ts";
import { cachedSource } from "./cachedSource.ts";
import { rootHtmlFiles } from "./path.ts";

/** Both compilers read the document defaults, then the root selected by the mount. */
export function mountedSceneVariables(html: string, compositionId: string) {
  const document = parseHTMLContent(html);
  const { contentHtml, hasTemplate } = resolveSubCompositionContent(
    html,
    document,
  );
  const { variableDefaultCarriers } = planCompositionAssembly({
    contentNode: parseHTMLContent(contentHtml),
    documentElement: document.documentElement,
    hasTemplate,
    compositionId,
  });
  const byId = new Map<string, ReturnType<typeof parseDeclarations>>();
  for (const carrier of variableDefaultCarriers) {
    const entries = new Map<string, ReturnType<typeof parseDeclarations>>();
    for (const variable of parseDeclarations(
      carrier.getAttribute("data-composition-variables") ?? undefined,
    )) {
      const matches = entries.get(variable.id);
      if (matches) matches.push(variable);
      else entries.set(variable.id, [variable]);
    }
    for (const [id, matches] of entries) byId.set(id, matches);
  }
  return {
    declarations: [...byId.values()].flatMap((matches) => matches.slice(-1)),
    matches: (id: string) => byId.get(id) ?? [],
  };
}

export function sceneMountId(id: string | undefined, original?: string) {
  return id?.trim() ? (original || id).trim() : "";
}

/** Cache each physical scene and root selection for one operation. */
export function sceneSources(projectDir: string) {
  const cache = new Map<string, ReturnType<typeof readScene>>();
  function readScene(file: string, id: string) {
    const source = readProjectFile(file);
    if (
      source.kind !== "file" ||
      !checkSubCompositionUsability(source.text, parseHTMLContent).ok
    )
      return;
    return { html: source.text, ...mountedSceneVariables(source.text, id) };
  }
  return (owner: string, src: string, id: string) => {
    if (!id) return;
    const selected = resolvePreviewCompositionSrc(projectDir, owner, src);
    if (!selected || !/\.html?$/i.test(selected.file)) return;
    const key = JSON.stringify([selected.file, id]);
    if (!cache.has(key)) cache.set(key, readScene(selected.file, id));
    const scene = cache.get(key);
    if (scene)
      return {
        ...scene,
        path: relative(projectDir, selected.file).split(sep).join("/"),
        renderable: selected.renderable,
      };
  };
}

/**
 * Studio's standalone preview loads its children from the project URL in the browser. Export
 * reads every path from the project root, so it names only scenes found in the owner's folder.
 */
export function rebasePreviewSceneSources(
  html: string,
  projectDir: string,
  owner: string,
  { siblingsOnly = false } = {},
) {
  if (!html.includes("data-composition-src")) return html;
  const parts: string[] = [];
  let end = 0;
  for (const { attributes } of scanHtmlOpeningTags(html)) {
    const attr = attributes.find(({ name }) => name === "data-composition-src");
    if (attr?.kind !== "value") continue;
    const src = decodeAuthoredAttribute(attr.value);
    const selected = resolvePreviewCompositionSrc(projectDir, owner, src);
    if (
      !selected ||
      (siblingsOnly && selected.renderable) ||
      !existsSync(selected.file)
    )
      continue;
    const path = encodeUrlPath(
      relative(projectDir, selected.file).split(sep).join("/"),
    );
    if (path === src) continue;
    parts.push(html.slice(end, attr.valueStart), path);
    end = attr.valueEnd;
  }
  return end ? parts.join("") + html.slice(end) : html;
}

/**
 * The runtime resolves a fetched scene's plain relative paths from the page, not the scene.
 * Stylesheet links are the exception: it resolves those from the scene's own URL.
 */
export function rebaseSceneMediaSources(
  html: string,
  projectDir: string,
  scene: string,
) {
  if (!scene.includes("/")) return html;
  const parts: string[] = [];
  let end = 0;
  for (const { name, attributes } of scanHtmlOpeningTags(html)) {
    if (name === "link") continue;
    for (const attr of attributes) {
      if (
        attr.kind !== "value" ||
        (attr.name !== "src" && attr.name !== "href")
      )
        continue;
      const value = decodeAuthoredAttribute(attr.value).trim();
      const next = rewriteAssetPath(scene, value, (path) =>
        existsSync(join(projectDir, path)),
      );
      if (next === value) continue;
      const quote = attr.quote || '"';
      const encoded = next
        .replaceAll("&", "&amp;")
        .replaceAll(quote, quote === '"' ? "&quot;" : "&#39;");
      parts.push(
        html.slice(end, attr.valueStart),
        attr.quote ? encoded : `${quote}${encoded}${quote}`,
      );
      end = attr.valueEnd;
    }
  }
  return end ? parts.join("") + html.slice(end) : html;
}

interface SceneContents {
  /** What its own `data-composition-src` attributes name, as written. */
  sources: string[];
  /** Whether its own markup plays a video or audio file. */
  footage: boolean;
  /** The length its root declares, in seconds. */
  length?: number;
}

const readScene = cachedSource((html): SceneContents => {
  const sources = new Set<string>();
  let footage = false;
  let root = false;
  let length: number | undefined;
  for (const { name, attributes } of scanHtmlOpeningTags(html)) {
    if (name === "video" || name === "audio") footage = true;
    const attr = (name: string) => {
      const found = attributes.find((item) => item.name === name);
      return found?.kind === "value"
        ? decodeAuthoredAttribute(found.value)
        : undefined;
    };
    const src = attr("data-composition-src");
    if (src !== undefined) sources.add(src);
    if (root || attr("data-composition-id") === undefined) continue;
    root = true;
    const seconds = Number(attr("data-duration"));
    if (seconds > 0 && Number.isFinite(seconds)) length = seconds;
  }
  return { sources: [...sources], footage, length };
});

/** What `path` holds itself; nothing when the file is missing or unreadable. */
async function sceneContents(
  projectDir: string,
  path: string,
): Promise<SceneContents> {
  const absolute = join(projectDir, path);
  const info = await stat(absolute).catch(() => null);
  if (!info?.isFile()) return { sources: [], footage: false };
  return readScene(absolute, path, info).catch(() => ({
    sources: [],
    footage: false,
  }));
}

/** The project files `path` mounts directly. Which file a source names depends on what exists now. */
async function sceneMounts(projectDir: string, path: string) {
  const { sources } = await sceneContents(projectDir, path);
  return sources.flatMap((src) => {
    const selected = resolvePreviewCompositionSrc(projectDir, path, src);
    return selected
      ? [relative(projectDir, selected.file).split(sep).join("/")]
      : [];
  });
}

/** The compositions `composition` plays, itself included, through its scenes and theirs. */
export async function playedCompositions(
  projectDir: string,
  composition: string,
) {
  const played = new Set<string>();
  const visit = async (path: string): Promise<void> => {
    if (played.has(path)) return;
    played.add(path);
    for (const mounted of await sceneMounts(projectDir, path))
      await visit(mounted);
  };
  await visit(composition);
  return played;
}

/** The pages that play `composition`, through their scenes too. */
export async function compositionHosts(
  projectDir: string,
  composition: string,
) {
  const pages = new Set(await rootHtmlFiles({ path: projectDir }));
  const parents = new Map<string, string[]>();
  for (const path of pages) {
    if (path === composition) continue;
    for (const child of await sceneMounts(projectDir, path)) {
      pages.add(child);
      const hosts = parents.get(child) ?? [];
      hosts.push(path);
      parents.set(child, hosts);
    }
  }
  const hosts = new Set(parents.get(composition));
  for (const child of hosts)
    for (const parent of parents.get(child) ?? []) hosts.add(parent);
  return [...hosts];
}

/** One opening tag of a scene, read only for what a selector can ask about it. */
export interface SceneElement {
  tag: string;
  attrs: Record<string, string>;
}

/** The elements of each scene `owner` names by `src`, and of the scenes inside it. */
export async function sceneElements(
  projectDir: string,
  owner: string,
  sources: readonly string[],
) {
  const found = await Promise.all(
    sources.map(async (src) => {
      const selected = resolvePreviewCompositionSrc(projectDir, owner, src);
      if (!selected) return [src, []] as const;
      const path = relative(projectDir, selected.file).split(sep).join("/");
      const pages = await Promise.all(
        [...(await playedCompositions(projectDir, path))].map((played) =>
          readFile(join(projectDir, played), "utf8").catch(() => ""),
        ),
      );
      const elements = pages.flatMap((html) =>
        scanHtmlOpeningTags(html).map(({ name, attributes }): SceneElement => ({
          tag: name,
          attrs: Object.fromEntries(
            attributes.flatMap((attr) =>
              attr.kind === "value"
                ? [[attr.name, decodeAuthoredAttribute(attr.value)]]
                : [],
            ),
          ),
        })),
      );
      return [src, elements] as const;
    }),
  );
  return new Map<string, readonly SceneElement[]>(found);
}

export interface SceneFacts {
  /** Whether it plays video or audio, through its own scenes too. */
  footage: boolean;
  /** The length its root declares, in seconds. */
  length?: number;
}

/** What the scenes `owner` names by `src` hold, for those that can be found. */
export async function sceneFacts(
  projectDir: string,
  owner: string,
  sources: readonly string[],
) {
  const found = await Promise.all(
    sources.map(async (src) => {
      const selected = resolvePreviewCompositionSrc(projectDir, owner, src);
      if (!selected) return [];
      const path = relative(projectDir, selected.file).split(sep).join("/");
      const { length } = await sceneContents(projectDir, path);
      const facts = { footage: false, length };
      for (const played of await playedCompositions(projectDir, path))
        facts.footage ||= (await sceneContents(projectDir, played)).footage;
      return [[src, facts] as const];
    }),
  );
  return new Map<string, SceneFacts>(found.flat());
}

/**
 * The compositions a change to `path` shows in, from what HyperFrames reports, which follows
 * mounts from index.html only: every other timeline that plays it is added. A timeline it does
 * not reach is one nothing mounts, so a change to it affects only itself. Null means any.
 */
export async function affectedCompositions(
  projectDir: string,
  path: string,
  fromIndex: readonly string[] | null,
) {
  if (fromIndex === null) return isTimelinePath(path) ? [path] : null;
  const others = (await rootHtmlFiles({ path: projectDir })).filter(
    (timeline) => timeline !== "index.html" && !fromIndex.includes(timeline),
  );
  const playing = await Promise.all(
    others.map(async (timeline) =>
      (await playedCompositions(projectDir, timeline)).has(path)
        ? [timeline]
        : [],
    ),
  );
  return [...fromIndex, ...playing.flat()];
}
