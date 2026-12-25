import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { parseFpsWithDefault } from "@hyperframes/core";
import { rewriteAssetPath } from "@hyperframes/parsers/asset-paths";
import { defaultTreeAdapter, parseFragment } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { HttpError } from "../../shared/errors";
import { TimelineError } from "../../shared/timeline/apply";
import type { Project } from "../../shared/project";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { fileFingerprint, localMediaPath } from "../../shared/media";
import { imageDeclarationUrls } from "../../shared/variables";
import { CAPTIONS_TRACK_KIND } from "../captions/project";
import {
  compositionMarkup,
  compositionScope,
  compositionSourceOwners,
} from "../timeline/composition";
import type { CompositionScope } from "../timeline/composition";
import { imageOverridesAt, sceneImageReferences } from "./mediaReferences";
import { sceneSources } from "./sceneSources";
import {
  projectPath,
  resolveProjectPath,
  unavailableProjectFile,
} from "./path";
import { freezeExportSource } from "../hyperframes/freezeSources";

export type ClipVersions = Map<string | null, string>;
export const missingSignature = "v3:missing";
const signature = (content: string) =>
  `v3:${createHash("sha256").update(content).digest("hex")}`;

const MAX_SIGNATURE_CACHE = 8_192;
const sliceSignatures = new Map<string, string>();
const combinedSignatures = new Map<string, string>();
const SOURCE_FILE_RE = /\.(?:css|[cm]?[jt]sx?)$/i;
const PLAIN_NUMBER_RE = /^\d+(?:\.\d+)?$/;
const FORBIDDEN_FRAGMENT_RE =
  /<!--|-->|<\/?(?:script|style|link|template)\b|data-composition-(?:variables|id)/i;
const SIMPLE_CLIP_TAGS = new Set([
  "div",
  "video",
  "audio",
  "img",
  "p",
  "span",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "figure",
  "header",
  "footer",
  "aside",
  "canvas",
]);
const STRUCTURAL_CLIP_ATTRS = [
  "id",
  "data-hf-id",
  "data-link",
  "data-cutroom-kind",
  "data-cutroom-look",
  "data-composition-src",
  "data-track-index",
  "data-track",
  "data-end",
  "data-transition-in",
  "data-transition-out",
  "data-playback-rate",
  "data-audio-automation",
] as const;

function cachedSignature(
  store: Map<string, string>,
  key: string,
  payload: () => string,
) {
  const hit = store.get(key);
  if (hit !== undefined) return hit;
  const value = signature(payload());
  if (store.size >= MAX_SIGNATURE_CACHE)
    store.delete(store.keys().next().value!);
  store.set(key, value);
  return value;
}

type ClipSpan = {
  id: string;
  start: number;
  end: number;
  tag: string;
  link: string | null;
  insidePicture: boolean;
  structuralAttrs: Record<string, string | undefined>;
  dataStart: string | undefined;
  dataDuration: string | undefined;
  ownUrls: ReadonlySet<string> | undefined;
};

type IncrementalMeta = {
  spans: ClipSpan[];
  canRetime: boolean;
  fps: number;
};

let nextSourceRevisionId = 1;

type SourceVersions = {
  revisionId: number;
  source: string;
  scope: CompositionScope;
  versions: ClipVersions;
  urls: Map<string | null, Set<string>>;
  /** Each captions clip's file, as its page names it. */
  captions: Map<string, string>;
  incremental?: IncrementalMeta;
  editedFrom?: {
    previousRevisionId: number;
    id: string;
    urlsChanged: boolean;
  };
};
// Reads dominate edits. Retain only the latest parse for eight compositions.
const cache = new Map<string, SourceVersions>();

function references(text: string) {
  return [
    ...text.matchAll(/url\(\s*["']?([^"')]+?)["']?\s*\)/gi),
    // Script-created media has no certain clip owner. Keep it on the composition row.
    ...text.matchAll(
      /["'`]([^"'`\s]+\.(?:png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|aac|flac|woff2?|ttf|otf)(?:[?#][^"'`\s]*)?)["'`]/gi,
    ),
  ].map((match) => match[1]!);
}

function diffRange(before: string, after: string) {
  const minLen = Math.min(before.length, after.length);
  let prefix = 0;
  const CHUNK = 4096;
  while (
    prefix + CHUNK <= minLen &&
    before.slice(prefix, prefix + CHUNK) === after.slice(prefix, prefix + CHUNK)
  )
    prefix += CHUNK;
  while (
    prefix < minLen &&
    before.charCodeAt(prefix) === after.charCodeAt(prefix)
  )
    prefix++;
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix + CHUNK <= maxSuffix &&
    before.slice(before.length - suffix - CHUNK, before.length - suffix) ===
      after.slice(after.length - suffix - CHUNK, after.length - suffix)
  )
    suffix += CHUNK;
  while (
    suffix < maxSuffix &&
    before.charCodeAt(before.length - 1 - suffix) ===
      after.charCodeAt(after.length - 1 - suffix)
  )
    suffix++;
  return {
    oldStart: prefix,
    oldEnd: before.length - suffix,
  };
}

function findContainingSpan(
  spans: readonly ClipSpan[],
  start: number,
  end: number,
) {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid]!;
    if (end <= span.start) hi = mid - 1;
    else if (start >= span.end) lo = mid + 1;
    else return span.start <= start && end <= span.end ? mid : -1;
  }
  return -1;
}

function sameStringSet(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function collectFragmentUrls(
  node: DefaultTreeAdapterTypes.Element,
  isRoot: boolean,
  urls: Set<string>,
): boolean {
  const tag = node.tagName;
  if (
    !isRoot &&
    (tag === "script" ||
      tag === "style" ||
      tag === "link" ||
      tag === "template")
  )
    return false;
  let attrs: Record<string, string> | undefined;
  for (const { name, value } of node.attrs) {
    if (
      !isRoot &&
      (name === "id" ||
        name === "data-start" ||
        name === "data-composition-id" ||
        name === "data-composition-variables")
    )
      return false;
    attrs ??= {};
    if (!(name in attrs)) attrs[name] = value;
  }
  if (attrs) {
    const add = (raw: string | undefined) => {
      if (!raw) return;
      const url = raw.trim();
      if (url && !url.startsWith("#")) urls.add(url);
    };
    add(attrs.src);
    add(attrs.poster);
    if (tag === "img") add(attrs[freezeExportSource]);
    if (attrs.srcset) {
      for (const candidate of attrs.srcset.split(",")) {
        const url = candidate.trim().split(/\s+/)[0];
        if (url) add(url);
      }
    }
    if (attrs.style) for (const url of references(attrs.style)) add(url);
  }
  for (const child of node.childNodes) {
    if (defaultTreeAdapter.isElementNode(child)) {
      if (!collectFragmentUrls(child, false, urls)) return false;
    }
  }
  return true;
}

function tryIncrementalSourceVersions(
  previous: SourceVersions,
  source: string,
  scope: CompositionScope,
): SourceVersions | null {
  const meta = previous.incremental;
  if (!meta || !meta.spans.length) return null;
  const { oldStart, oldEnd } = diffRange(previous.source, source);
  const index = findContainingSpan(meta.spans, oldStart, oldEnd);
  if (index < 0) return null;
  const span = meta.spans[index]!;
  if (span.insidePicture || !SIMPLE_CLIP_TAGS.has(span.tag)) return null;
  const delta = source.length - previous.source.length;
  const newEnd = span.end + delta;
  if (newEnd <= span.start) return null;
  const oldSlice = previous.source.slice(span.start, span.end);
  const newSlice = source.slice(span.start, newEnd);
  if (
    FORBIDDEN_FRAGMENT_RE.test(oldSlice) ||
    FORBIDDEN_FRAGMENT_RE.test(newSlice)
  )
    return null;

  const oldFragment = parseFragment(oldSlice, { sourceCodeLocationInfo: true });
  if (oldFragment.childNodes.length !== 1) return null;
  const oldRoot = oldFragment.childNodes[0]!;
  if (
    !defaultTreeAdapter.isElementNode(oldRoot) ||
    oldRoot.tagName !== span.tag ||
    !collectFragmentUrls(oldRoot, true, new Set())
  )
    return null;

  const fragment = parseFragment(newSlice, { sourceCodeLocationInfo: true });
  if (fragment.childNodes.length !== 1) return null;
  const root = fragment.childNodes[0]!;
  if (!defaultTreeAdapter.isElementNode(root) || root.tagName !== span.tag)
    return null;
  const loc = root.sourceCodeLocation;
  if (!loc || loc.startOffset !== 0 || loc.endOffset !== newSlice.length)
    return null;
  if (span.tag !== "img" && !loc.endTag) return null;

  const attrs: Record<string, string> = {};
  for (const { name, value } of root.attrs) {
    if (!(name in attrs)) attrs[name] = value;
  }
  for (const attr of STRUCTURAL_CLIP_ATTRS) {
    if (attrs[attr] !== span.structuralAttrs[attr]) return null;
  }
  const nextStart = attrs["data-start"];
  const nextDuration = attrs["data-duration"];
  if (nextStart !== span.dataStart || nextDuration !== span.dataDuration) {
    if (!meta.canRetime) return null;
    if (
      !nextStart ||
      !nextDuration ||
      !PLAIN_NUMBER_RE.test(nextStart) ||
      !PLAIN_NUMBER_RE.test(nextDuration) ||
      Number(nextDuration) * meta.fps < 2
    )
      return null;
  }

  const collected = new Set<string>();
  if (!collectFragmentUrls(root, true, collected)) return null;
  const nextOwnUrls = collected.size ? collected : undefined;
  const urlsChanged = !sameStringSet(nextOwnUrls, span.ownUrls);
  let urls = previous.urls;
  if (urlsChanged) {
    if (span.link !== null) return null;
    urls = new Map(previous.urls);
    if (nextOwnUrls) urls.set(span.id, nextOwnUrls);
    else urls.delete(span.id);
  }

  const versions = new Map(previous.versions);
  versions.set(
    span.id,
    cachedSignature(sliceSignatures, newSlice, () => newSlice),
  );
  const spans = meta.spans.map((entry, at) => {
    if (at < index) return entry;
    if (at === index)
      return {
        ...entry,
        end: newEnd,
        dataStart: nextStart,
        dataDuration: nextDuration,
        ownUrls: nextOwnUrls,
      };
    return delta === 0
      ? entry
      : { ...entry, start: entry.start + delta, end: entry.end + delta };
  });
  return {
    revisionId: nextSourceRevisionId++,
    source,
    scope,
    versions,
    urls,
    captions: previous.captions,
    incremental: { ...meta, spans },
    editedFrom: {
      previousRevisionId: previous.revisionId,
      id: span.id,
      urlsChanged,
    },
  };
}

function sourceVersions(source: string, composition: string, cacheKey: string) {
  const scope = compositionScope(composition);
  const previous = cache.get(cacheKey);
  if (previous?.source === source && previous.scope === scope) return previous;
  if (previous && previous.scope === scope) {
    const incremental = tryIncrementalSourceVersions(previous, source, scope);
    if (incremental) {
      cache.delete(cacheKey);
      cache.set(cacheKey, incremental);
      if (cache.size > 8) cache.delete(cache.keys().next().value!);
      return incremental;
    }
  }
  const versions: ClipVersions = new Map();
  const media = new Map<string | null, Set<string>>();
  const captions = new Map<string, string>();
  const add = (id: string | null, value: string) => {
    const url = value.trim();
    if (!url || url.startsWith("#")) return;
    let urls = media.get(id);
    if (!urls) media.set(id, (urls = new Set()));
    urls.add(url);
  };
  let incremental: IncrementalMeta | undefined;
  try {
    const { roots, clips } = compositionSourceOwners(source, scope);
    const { all } = compositionMarkup(source, scope);
    const activeRoot =
      all.find(
        (element) =>
          element.attrs["data-root"] === "true" &&
          element.attrs["data-composition-id"] !== undefined,
      ) ??
      all.find((element) => element.attrs["data-composition-id"] !== undefined);
    const parsedRootFps = parseFpsWithDefault(activeRoot?.attrs["data-fps"]);
    const rootFps = parsedRootFps.ok
      ? parsedRootFps.value.num / parsedRootFps.value.den
      : 30;
    clips.sort((a, b) => a.element.start - b.element.start);
    for (const { id, element } of clips) {
      const src = element.attrs["data-composition-src"];
      if (src && element.attrs["data-track-kind"] === CAPTIONS_TRACK_KIND)
        captions.set(id, src);
    }
    const owners = new Map(clips.map((clip) => [clip.element, clip.id]));
    let canRetime = true;
    const visit = (elements: typeof roots, owner: string | null) => {
      for (const element of elements) {
        const id = owners.get(element) ?? owner;
        const attrs = element.attrs;
        if (canRetime && attrs["data-start"] !== undefined) {
          const s = attrs["data-start"];
          const d = attrs["data-duration"];
          if (
            !PLAIN_NUMBER_RE.test(s) ||
            !d ||
            !PLAIN_NUMBER_RE.test(d) ||
            Number(d) <= 0 ||
            attrs["data-transition-in"] !== undefined ||
            attrs["data-transition-out"] !== undefined
          )
            canRetime = false;
        }
        const tag = element.tag;
        const target =
          tag === "script" || tag === "style" || tag === "link" ? null : id;
        if (attrs.src) add(target, attrs.src);
        if (attrs.poster) add(target, attrs.poster);
        if (attrs["data-composition-variables"])
          for (const url of imageDeclarationUrls(
            attrs["data-composition-variables"],
          ))
            add(null, url);
        if (tag === "img" && attrs[freezeExportSource])
          add(target, attrs[freezeExportSource]);
        if (attrs.srcset)
          for (const candidate of attrs.srcset.split(",")) {
            const url = candidate.trim().split(/\s+/)[0];
            if (url) add(target, url);
          }
        if (attrs.style)
          for (const url of references(attrs.style)) add(id, url);
        if (tag === "link" && attrs.href) add(null, attrs.href);
        if (tag === "script" || tag === "style")
          for (const url of references(
            source.slice(element.openEnd, element.end),
          ))
            add(null, url);
        if (element.children.length) visit(element.children, id);
        if (element.content.length) visit(element.content, id);
      }
    };
    visit(roots, null);
    const ownUrlsBeforeLink = new Map<string, ReadonlySet<string>>();
    for (const { id } of clips) {
      const urls = media.get(id);
      if (urls) ownUrlsBeforeLink.set(id, new Set(urls));
    }
    const linkedAudio = new Map<string, Set<string>>();
    for (const { id, link, kind } of clips) {
      const urls = media.get(id);
      if (!link || !urls || (kind !== "audio" && kind !== "voiceover"))
        continue;
      let group = linkedAudio.get(link);
      if (!group) linkedAudio.set(link, (group = new Set()));
      for (const url of urls) group.add(url);
    }
    for (const { id, link } of clips) {
      const group = link ? linkedAudio.get(link) : undefined;
      if (!group) continue;
      let urls = media.get(id);
      if (!urls) media.set(id, (urls = new Set()));
      for (const url of group) urls.add(url);
    }
    const rest: (string | [string])[] = [];
    let end = 0;
    let nonOverlapping = true;
    const spans: ClipSpan[] = [];
    for (const { id, element, link } of clips) {
      if (element.start < end) nonOverlapping = false;
      const slice = source.slice(element.start, element.end);
      versions.set(
        id,
        cachedSignature(sliceSignatures, slice, () => slice),
      );
      rest.push(source.slice(end, element.start), [id]);
      end = element.end;
      const structuralAttrs: Record<string, string | undefined> = {};
      for (const attr of STRUCTURAL_CLIP_ATTRS)
        structuralAttrs[attr] = element.attrs[attr];
      spans.push({
        id,
        start: element.start,
        end: element.end,
        tag: element.tag,
        link,
        insidePicture: !!element.insidePicture,
        structuralAttrs,
        dataStart: element.attrs["data-start"],
        dataDuration: element.attrs["data-duration"],
        ownUrls: ownUrlsBeforeLink.get(id),
      });
    }
    rest.push(source.slice(end));
    versions.set(null, signature(JSON.stringify(rest)));
    if (nonOverlapping) incremental = { spans, canRetime, fps: rootFps };
  } catch (error) {
    if (!(error instanceof TimelineError)) throw error;
    versions.set(null, signature(source));
    for (const url of references(source)) add(null, url);
  }
  const result: SourceVersions = {
    revisionId: nextSourceRevisionId++,
    source,
    scope,
    versions,
    urls: media,
    captions,
    incremental,
  };
  cache.delete(cacheKey);
  cache.set(cacheKey, result);
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  return result;
}

export function sourceClipVersions(
  source: string,
  composition: string,
  cacheKey = composition,
): ClipVersions {
  return sourceVersions(source, composition, cacheKey).versions;
}

async function readCompositionContent(
  project: Pick<Project, "path">,
  path: string,
) {
  const absolute = await projectPath(project, path);
  const info = await stat(absolute);
  if (!info.isFile() || info.size > 10 * 1024 * 1024)
    throw new HttpError(422, "Choose a text file smaller than 10 MB.");
  const content = await readFile(absolute, "utf8");
  if (content.includes("\0"))
    throw new HttpError(422, "This file is not text.");
  return content;
}

type ResolvedStaticPaths = {
  composition: string;
  paths: Map<string | null, Set<string>>;
  uniqueMedia: string[];
  hasSourceDeps: boolean;
};

const staticPathsCache = new WeakMap<
  Map<string | null, Set<string>>,
  ResolvedStaticPaths
>();

type CachedCompositionVersions = {
  parsed: SourceVersions;
  mediaFiles: Map<string, string>;
  canonicalMedia: Map<string, string>;
  references: Map<string | null, Set<string>>;
  versions: ClipVersions;
};

const compositionCache = new Map<string, CachedCompositionVersions>();

function sameStringMap(
  a: ReadonlyMap<string, string>,
  b: ReadonlyMap<string, string>,
) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

/** Stat each referenced path once per read, shared by every clip using that file. */
export async function compositionVersions(
  project: Pick<Project, "path">,
  composition: string,
  options?: {
    content: string;
    mounted?: boolean;
    resolveScene?: ReturnType<typeof sceneSources>;
    readChanged?: (path: string) => Promise<string | null | undefined>;
  },
) {
  const content =
    options?.content ?? (await readCompositionContent(project, composition));
  const cacheKey = `${project.path}/${composition}`;
  const parsed = sourceVersions(content, composition, cacheKey);
  const canonicalMedia = new Map<string, string>();
  const files = new Map<
    string,
    Promise<{ exists: boolean; fingerprint: string; content?: string }>
  >();
  const file = (path: string) => {
    let pending = files.get(path);
    if (!pending) {
      pending = (async () => {
        const isSource = SOURCE_FILE_RE.test(path);
        const unavailable = {
          exists: false,
          fingerprint: JSON.stringify([path, "missing"]),
        };
        const changed = isSource
          ? await options?.readChanged?.(path)
          : undefined;
        if (changed !== undefined)
          return {
            ...unavailable,
            exists: changed !== null,
            content: changed ?? undefined,
          };
        try {
          const { absolute, path: owned } = await resolveProjectPath(
            project,
            path,
          );
          const info = await stat(absolute);
          if (info.isFile()) canonicalMedia.set(path, owned);
          const fingerprint = fileFingerprint(owned, info);
          if (!isSource || !info.isFile() || info.size > 10 * 1024 * 1024)
            return { exists: true, fingerprint };
          const replacement =
            owned !== path ? await options?.readChanged?.(owned) : undefined;
          if (replacement === null) return unavailable;
          const content = replacement ?? (await readFile(absolute, "utf8"));
          return { exists: true, fingerprint, content };
        } catch (error) {
          if (unavailableProjectFile(error)) return unavailable;
          throw error;
        }
      })();
      files.set(path, pending);
    }
    return pending;
  };
  const localPath = (source: string, url: string) => {
    const path = localMediaPath(source, url);
    return path &&
      path !== "." &&
      !path.startsWith("..") &&
      !path.includes("\0")
      ? path
      : null;
  };
  const authoredPath = async (url: string) => {
    // HyperFrames rebases mounted HTML to the project root, preferring existing siblings.
    const rooted = localPath("index.html", rewriteAssetPath(composition, url));
    const sibling = localPath(
      "index.html",
      rewriteAssetPath(composition, url, () => true),
    );
    return sibling && sibling !== rooted && (await file(sibling)).exists
      ? sibling
      : rooted;
  };

  const canUseStatic =
    !options?.mounted &&
    !options?.readChanged &&
    !content.includes("data-variable-values");

  let paths: Map<string | null, Set<string>>;
  let uniqueMedia: string[];
  let hasSourceDeps = false;

  if (canUseStatic) {
    let resolved = staticPathsCache.get(parsed.urls);
    if (!resolved || resolved.composition !== composition) {
      const resolvedUrls = new Map<string, string | null>();
      for (const clipUrls of parsed.urls.values())
        for (const url of clipUrls)
          if (!resolvedUrls.has(url))
            resolvedUrls.set(url, localPath(composition, url));
      const builtPaths = new Map<string | null, Set<string>>();
      const mediaSet = new Set<string>();
      for (const [id, clipUrls] of parsed.urls) {
        const set = new Set<string>();
        for (const url of clipUrls) {
          const resolvedPath = resolvedUrls.get(url);
          if (resolvedPath != null) {
            set.add(resolvedPath);
            if (SOURCE_FILE_RE.test(resolvedPath)) hasSourceDeps = true;
            else mediaSet.add(resolvedPath);
          }
        }
        builtPaths.set(id, set);
      }
      if (!builtPaths.has(null)) builtPaths.set(null, new Set());
      resolved = {
        composition,
        paths: builtPaths,
        uniqueMedia: [...mediaSet],
        hasSourceDeps,
      };
      if (!hasSourceDeps) staticPathsCache.set(parsed.urls, resolved);
    }
    paths = resolved.paths;
    uniqueMedia = resolved.uniqueMedia;
    hasSourceDeps = resolved.hasSourceDeps;
  } else {
    const resolvedUrls = new Map<string, string | null>();
    const urls = new Set<string>();
    for (const clipUrls of parsed.urls.values())
      for (const url of clipUrls) urls.add(url);
    if (options?.mounted) {
      await Promise.all(
        [...urls].map(async (url) =>
          resolvedUrls.set(url, await authoredPath(url)),
        ),
      );
    } else {
      for (const url of urls)
        resolvedUrls.set(url, localPath(composition, url));
    }
    paths = new Map();
    const mediaSet = new Set<string>();
    for (const [id, clipUrls] of parsed.urls) {
      const set = new Set<string>();
      for (const url of clipUrls) {
        const resolvedPath = resolvedUrls.get(url);
        if (resolvedPath != null) {
          set.add(resolvedPath);
          if (SOURCE_FILE_RE.test(resolvedPath)) hasSourceDeps = true;
          else mediaSet.add(resolvedPath);
        }
      }
      paths.set(id, set);
    }
    if (!paths.has(null)) paths.set(null, new Set());
    uniqueMedia = [...mediaSet];
  }

  if (hasSourceDeps) {
    const shared = paths.get(null)!;
    // Follow local styles/scripts for media URLs, relative to the file declaring them.
    const dependencies = [
      ...new Set([...paths.values()].flatMap((refs) => [...refs])),
    ];
    const mediaSet = new Set(uniqueMedia);
    for (const path of dependencies) {
      if (!SOURCE_FILE_RE.test(path)) continue;
      const { content } = await file(path);
      if (content === undefined) continue;
      for (const url of [
        ...references(content),
        ...[
          ...content.matchAll(
            /(?:import\s*(?:[^"']*?from\s*)?|@import\s*)["']([^"']+)["']/g,
          ),
        ].map((match) => match[1]!),
      ]) {
        const source =
          options?.mounted && url.startsWith("/") ? "index.html" : path;
        const resolved = localPath(source, url);
        if (!resolved || shared.has(resolved)) continue;
        shared.add(resolved);
        dependencies.push(resolved);
        if (!SOURCE_FILE_RE.test(resolved)) mediaSet.add(resolved);
      }
    }
    uniqueMedia = [...mediaSet];
  }

  const mediaFiles = new Map<string, string>();
  const singleMediaJson = new Map<string, string>();
  if (uniqueMedia.length) {
    await Promise.all(
      uniqueMedia.map(async (path) => {
        const { fingerprint } = await file(path);
        mediaFiles.set(path, fingerprint);
        singleMediaJson.set(path, JSON.stringify([fingerprint]));
      }),
    );
  }

  const combineClipMedia = (
    id: string | null,
    refs: ReadonlySet<string> | undefined,
    base: string | undefined,
  ): string | undefined => {
    if (!refs?.size) return base;
    let media: string | undefined;
    if (refs.size === 1) {
      const only = refs.values().next().value!;
      if (!SOURCE_FILE_RE.test(only)) media = singleMediaJson.get(only);
    } else {
      const mediaRefs: string[] = [];
      for (const path of refs)
        if (!SOURCE_FILE_RE.test(path)) mediaRefs.push(path);
      if (mediaRefs.length === 1) {
        media = singleMediaJson.get(mediaRefs[0]!);
      } else if (mediaRefs.length > 1) {
        mediaRefs.sort();
        media = JSON.stringify(mediaRefs.map((path) => mediaFiles.get(path)!));
      }
    }
    if (!media) return base;
    const key = base === undefined ? `\0u\0${media}` : `${base}\0${media}`;
    return cachedSignature(combinedSignatures, key, () =>
      JSON.stringify([base, media]),
    );
  };

  if (canUseStatic && !hasSourceDeps) {
    const cachedComp = compositionCache.get(cacheKey);
    if (
      cachedComp &&
      sameStringMap(cachedComp.mediaFiles, mediaFiles) &&
      sameStringMap(cachedComp.canonicalMedia, canonicalMedia)
    ) {
      if (cachedComp.parsed === parsed) {
        return {
          versions: new Map(cachedComp.versions),
          captions: parsed.captions,
          mediaFiles,
          canonicalMedia,
          references: cachedComp.references,
          sceneImages: new Map<string | number, Set<string>>(),
        };
      }
      if (
        parsed.editedFrom &&
        !parsed.editedFrom.urlsChanged &&
        cachedComp.parsed.revisionId === parsed.editedFrom.previousRevisionId
      ) {
        const editedId = parsed.editedFrom.id;
        const nextVersions = new Map(cachedComp.versions);
        const combined = combineClipMedia(
          editedId,
          paths.get(editedId),
          parsed.versions.get(editedId),
        );
        if (combined !== undefined) nextVersions.set(editedId, combined);
        compositionCache.delete(cacheKey);
        compositionCache.set(cacheKey, {
          parsed,
          mediaFiles,
          canonicalMedia,
          references: paths,
          versions: nextVersions,
        });
        if (compositionCache.size > 8)
          compositionCache.delete(compositionCache.keys().next().value!);
        return {
          versions: new Map(nextVersions),
          captions: parsed.captions,
          mediaFiles,
          canonicalMedia,
          references: paths,
          sceneImages: new Map<string | number, Set<string>>(),
        };
      }
    }
  }

  const versions = new Map(parsed.versions);
  for (const [id, refs] of paths) {
    if (!refs.size) continue;
    const combined = combineClipMedia(id, refs, versions.get(id));
    if (combined !== undefined) versions.set(id, combined);
  }

  if (canUseStatic && !hasSourceDeps) {
    compositionCache.delete(cacheKey);
    compositionCache.set(cacheKey, {
      parsed,
      mediaFiles,
      canonicalMedia,
      references: paths,
      versions: new Map(versions),
    });
    if (compositionCache.size > 8)
      compositionCache.delete(compositionCache.keys().next().value!);
  }

  // Mount overrides use the project root even when the owner has a sibling asset.
  const sceneImages = new Map<string | number, Set<string>>();
  if (content.includes("data-variable-values")) {
    const resolveScene = options?.resolveScene ?? sceneSources(project.path);
    for (const { owner, url } of sceneImageReferences(
      content,
      imageOverridesAt(composition, resolveScene),
    )) {
      const path = localPath("index.html", url);
      if (!path) continue;
      let refs = sceneImages.get(owner);
      if (!refs) sceneImages.set(owner, (refs = new Set()));
      refs.add(path);
    }
    await Promise.all(
      [...sceneImages.values()].flatMap((refs) => [...refs].map(file)),
    );
  }
  return {
    versions,
    captions: parsed.captions,
    mediaFiles,
    canonicalMedia,
    references: paths,
    sceneImages,
  };
}

/** A null id covers every authored byte outside addressable clip elements. */
export async function clipVersions(project: Project, composition: string) {
  return (await compositionVersions(project, composition)).versions;
}

/**
 * `page` is `clipVersions`. `saved` also covers what a timeline keeps outside its page: each
 * captions clip's file, and the timeline's `settings` under the null id.
 */
export async function savedVersions(
  project: Project,
  composition: string,
  settings: TimelineSettings | undefined,
) {
  const { versions: page, captions } = await compositionVersions(
    project,
    composition,
  );
  const saved = new Map(page);
  const include = (id: string | null, content: string) =>
    saved.set(id, signature(`${page.get(id)}\0${content}`));
  for (const [id, src] of captions) {
    const file = localMediaPath(composition, src);
    const content =
      file &&
      (await readCompositionContent(project, file).catch((error: unknown) => {
        if (unavailableProjectFile(error) || error instanceof HttpError)
          return null;
        throw error;
      }));
    if (content) include(id, content);
  }
  if (settings) include(null, JSON.stringify(settings));
  return { page, saved };
}
