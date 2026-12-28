import type { Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { CSS_URL_RE, decodeCssEscapes } from "@hyperframes/parsers/asset-paths";
import { isProjectIgnoredDir } from "@hyperframes/core/project-folders";
import { localMediaPath } from "../../shared/media.ts";
import type { Project } from "../../shared/project";
import { HttpError } from "../../shared/errors.ts";
import { projectSourceTypes } from "../../shared/sourcePaths.ts";
import {
  projectWritePath,
  rootHtmlFiles,
  unavailableProjectFile,
} from "./path.ts";

export function* sourceReferences(source: string, path: string) {
  function* quoted(text: string) {
    for (const match of text.matchAll(/(["'`])([^"'`\r\n]+)\1/g))
      yield match[2]!;
  }
  function* css(text: string) {
    for (const match of text.matchAll(CSS_URL_RE))
      yield decodeCssEscapes(match[2]!);
  }
  if (!/\.(?:html?|svg)$/i.test(path)) {
    yield* quoted(source);
    yield* css(source);
    return;
  }
  function* visit(
    nodes: DefaultTreeAdapterTypes.ChildNode[],
  ): Iterable<string> {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      for (const attr of node.attrs) {
        if (
          [
            "src",
            "href",
            "xlink:href",
            "data-composition-src",
            "poster",
            "data",
          ].includes(attr.name)
        )
          yield attr.value;
        if (attr.name === "style") {
          yield* css(attr.value);
          yield* quoted(attr.value);
        }
        if (attr.name === "srcset")
          for (const entry of attr.value.split(","))
            yield entry.trim().split(/\s+/)[0]!;
        if (
          ["data-variable-values", "data-composition-variables"].includes(
            attr.name,
          )
        )
          yield* quoted(attr.value);
      }
      if (node.tagName === "script" || node.tagName === "style") {
        const text = node.childNodes
          .filter((child) => child.nodeName === "#text")
          .map((child) => ("value" in child ? child.value : ""))
          .join("");
        yield* quoted(text);
        yield* css(text);
      }
      yield* visit(node.childNodes);
      if ("content" in node) yield* visit(node.content.childNodes);
    }
  }
  yield* visit(parse(source).childNodes);
}

/** Only authoring files affect Home. A transcript can contain hundreds of thousands
 * of quoted strings, almost all of them words, word IDs and property names. */
function authoringLinks(source: string, path: string) {
  const links: { linked: string; rooted: string | null }[] = [];
  const seen = new Set<string>();
  for (const url of sourceReferences(source, path)) {
    if (!url.includes(".") && !url.includes("%")) continue;
    const src = url.trim();
    if (seen.has(src)) continue;
    seen.add(src);
    const linked = localMediaPath(path, src);
    if (!linked || !projectSourceTypes.has(extname(linked).toLowerCase()))
      continue;
    links.push({ linked, rooted: localMediaPath("index.html", src) });
  }
  return { links, composition: /data-composition-id\s*=/.test(source) };
}

const parsed = new Map<
  string,
  { version: string; read: Promise<ReturnType<typeof authoringLinks>> }
>();

/** Concurrent windows and agents share the read, but each checks the current file. */
function readLinks(absolute: string, path: string, info: Stats) {
  const version = `${info.dev}:${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${info.size}:${path}`;
  const cached = parsed.get(absolute);
  if (cached?.version === version) return cached.read;
  const read = readFile(absolute, "utf8").then((source) =>
    authoringLinks(source, path),
  );
  parsed.set(absolute, { version, read });
  if (parsed.size > 4096) parsed.delete(parsed.keys().next().value!);
  void read.catch(() => {
    if (parsed.get(absolute)?.read === read) parsed.delete(absolute);
  });
  return read;
}

/** Follow authoring dependencies, never directory listings or media bytes. */
export async function projectEditedAt(project: Project) {
  const visited = new Set<string>();
  let newest: number | undefined;
  /** With `timelines`, a starting file counts only when it is a composition. */
  const follow = async (pending: Set<string>, timelines = false) => {
    const starts = new Set(pending);
    const link = (path: string) => {
      starts.delete(path);
      pending.add(path);
    };
    for (const path of pending) {
      if (path.split("/").some(isProjectIgnoredDir)) continue;
      try {
        const absolute = await projectWritePath(project, path);
        if (visited.has(absolute)) continue;
        visited.add(absolute);
        const info = await stat(absolute);
        if (!info.isFile()) continue;
        if (info.size > 10 * 1024 * 1024) {
          if (!timelines) newest = Math.max(newest ?? -Infinity, info.mtimeMs);
          continue;
        }
        const read = await readLinks(absolute, path, info);
        if (timelines && starts.has(path) && !read.composition) {
          // A timeline read later can still link it.
          visited.delete(absolute);
          pending.delete(path);
          continue;
        }
        newest = Math.max(newest ?? -Infinity, info.mtimeMs);
        for (const { linked, rooted } of read.links) {
          // HyperFrames uses an existing sibling first, then a project-root asset.
          if (rooted && linked !== rooted) {
            try {
              await projectWritePath(project, linked);
            } catch (error) {
              if (error instanceof HttpError && error.status === 403) continue;
              if (!unavailableProjectFile(error)) throw error;
              link(rooted);
              continue;
            }
          }
          link(linked);
        }
      } catch (error) {
        if (!unavailableProjectFile(error)) throw error;
      }
    }
  };
  await follow(new Set(["index.html", "cutroom.json"]));
  // Then every other timeline, a composition at the root, and what it links.
  await follow(
    new Set(await rootHtmlFiles(project).catch((): string[] => [])),
    true,
  );
  return newest === undefined
    ? project.updatedAt
    : new Date(newest).toISOString();
}
