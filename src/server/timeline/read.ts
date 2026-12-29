import { fileContentVersion } from "@hyperframes/studio-server";
import type { Project } from "../../shared/project";
import {
  emptyTimelineSettings,
  TimelineSettingsSchema,
} from "../../shared/timeline/schema";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { localMediaPath } from "../../shared/media";
import { isPinnedGsap } from "../hyperframes/previewTimingPolicy";
import { compositionHosts, scenesWithFootage } from "../projects/sceneSources";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import {
  authoredCode,
  compositionMarkup,
  compositionScope,
  existingStyleEdits,
  projectTimeline,
  refreshSourceStyles,
} from "./composition";
import type { CompositionMarkup } from "./composition";
import { generatedTimelineStyles } from "./joinSource";
import { mediaFacts } from "./media";
import {
  hostCode,
  importedSheets,
  linkedAddress,
  linkedFile,
  linkedIds,
  missingSheet,
} from "./splitPage";
import type { LinkedFile, LinkedUses } from "./splitPage";
import { declaredFonts } from "./titles";

export async function sourceWithCurrentStyles(
  store: ProjectStore,
  project: Project,
  path: string,
  html: string,
  before?: string,
) {
  if (!/\.html?$/i.test(path)) return html;
  const scope = compositionScope(path);
  if (
    !before ||
    !/<style data-cutroom-(titles|keyframe-style|region-style)=/.test(html)
  )
    return refreshSourceStyles(html, scope) ?? html;
  const { timelines } = await store.document(project);
  const settings = timelines[path] ?? emptyTimelineSettings();
  const edited = await readTimeline(project, path, html, settings);
  const edits = existingStyleEdits(edited.parsed);
  if (!edits.length) return refreshSourceStyles(html, scope) ?? html;
  const original = await readTimeline(project, path, before, settings);
  const known = generatedTimelineStyles(original.parsed);
  const generated = edits.filter(({ start, end }) =>
    known.has(html.slice(start, end).trimEnd().replaceAll("\r\n", "\n")),
  );
  return refreshSourceStyles(html, scope, generated) ?? html;
}

/** Timeline copies share clip IDs, HTML and settings. A revision belongs to one copy. */
export const revisionOf = (
  project: Project,
  composition: string,
  sourceVersion: string,
  settings: TimelineSettings,
) =>
  fileContentVersion(
    JSON.stringify([
      project.id,
      composition,
      sourceVersion,
      TimelineSettingsSchema.parse(settings),
    ]),
  );

/**
 * A composition's timeline as the editor reads it: the same media facts, fonts and track
 * settings. Every reader projects through this, so they agree and share one cached projection.
 */
export async function readTimeline(
  project: Project,
  composition: string,
  html: string,
  settings: TimelineSettings,
) {
  // One scope for reading, media discovery, and the readback after an edit.
  const scope = compositionScope(composition);
  const markup = compositionMarkup(html, scope);
  const [facts, fonts, footageScenes, linked] = await Promise.all([
    mediaFacts(project, composition, markup.sources({ versions: true })),
    compositionFonts(project, composition, html),
    scenesWithFootage(project.path, composition, markup.scenes()),
    linkedUses(project, composition, markup),
  ]);
  return {
    scope,
    facts,
    footageScenes,
    parsed: projectTimeline(markup, settings, {
      mediaLengths: facts.lengths,
      mediaSizes: facts.sizes,
      silentMedia: facts.silent,
      mediaFiles: facts.files,
      footageScenes,
      linked,
      fonts,
    }),
  };
}

/**
 * What reaches the page's elements from outside it: the stylesheets and scripts it links to, the
 * pages that play it, and what those link to.
 */
async function linkedUses(
  project: Project,
  composition: string,
  markup: CompositionMarkup,
): Promise<LinkedUses | undefined> {
  const load = (path: string) => readSource(project, path).catch(() => null);
  const files: LinkedFile[] = [];
  const versions: string[] = [];
  const pages = [{ path: composition, markup }];
  for (const path of await compositionHosts(project.path, composition)) {
    const source = await load(path);
    versions.push(`${path} ${source?.version ?? "unreadable"}`);
    if (!source) {
      files.push({ path, script: null });
      continue;
    }
    const host = compositionMarkup(source.content, compositionScope(path));
    pages.push({ path, markup: host });
    files.push(...hostCode(path, authoredCode(host)));
  }
  const links = await Promise.all(
    pages.flatMap((page) =>
      page.markup.linkedCode().map(async (src) => {
        const path = localMediaPath(page.path, src);
        if (path === null) return { src };
        let source = await load(path);
        if (!source && page.path.includes("/") && !/^(\.\.\/|\/)/.test(src)) {
          const root = localMediaPath("index.html", src);
          if (root && root !== path) source = await load(root);
        }
        return { src, path, source, own: page.path === composition };
      }),
    ),
  );
  interface Sheet {
    path: string;
    css: string;
    own: boolean;
    applied: (text: string) => string;
  }
  const sheets: Sheet[] = [
    ...pages.flatMap((page) =>
      authoredCode(page.markup).flatMap(({ element, text }) =>
        element.tag === "style"
          ? [
              {
                path: page.path,
                css: text,
                own: page.path === composition,
                applied: (css: string) => css,
              },
            ]
          : [],
      ),
    ),
    ...links.flatMap(({ source, own = false }) =>
      source && /\.css$/i.test(source.path)
        ? [
            {
              path: source.path,
              css: source.content,
              own,
              applied: (css: string) => css,
            },
          ]
        : [],
    ),
  ];
  const imported: (Sheet & { version: string })[] = [];
  const seen = new Set<string>();
  // Sheets a loop adds are read in turn, so what an imported one imports is followed too.
  for (const sheet of sheets)
    for (const { src, applied } of importedSheets(sheet.css)) {
      const path = localMediaPath(sheet.path, src);
      const key = `${path ?? src} ${sheet.own} ${applied("")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const source = path === null ? null : await load(path);
      if (!source) {
        versions.push(`${path ?? src} unreadable`);
        files.push(missingSheet(path ?? src));
        continue;
      }
      const next = {
        path: source.path,
        css: source.content,
        own: sheet.own,
        applied: (css: string) => sheet.applied(applied(css)),
        version: source.version,
      };
      sheets.push(next);
      imported.push(next);
    }
  if (!versions.length && !links.length && !imported.length) return;
  const own = new Set(markup.all.flatMap(({ attrs }) => attrs.id ?? []));
  const ids = new Map<string, string>();
  for (const link of links) {
    if (link.path === undefined) {
      versions.push(link.src);
      files.push(...linkedAddress(link.src));
      continue;
    }
    const { source, path } = link;
    if (!source) {
      versions.push(`${path} unreadable`);
      files.push({ path, script: null });
      continue;
    }
    versions.push(`${source.path} ${source.version}`);
    if (isPinnedGsap(source.content)) continue;
    const file = linkedFile(source.path, source.content);
    files.push(file);
    if (!link.own || source.path !== path) continue;
    for (const id of linkedIds(file, source.content, own))
      if (!ids.has(id)) ids.set(id, path);
  }
  for (const { path, css, own: ofPage, applied, version } of imported) {
    versions.push(`${path} ${version}`);
    const file = linkedFile(path, applied(css));
    files.push(file);
    if (!ofPage) continue;
    for (const id of linkedIds(file, css, own))
      if (!ids.has(id)) ids.set(id, path);
  }
  return { files, ids, version: versions.join() };
}

/** Families a composition can use: its own `@font-face` rules and those of index.html. */
export async function compositionFonts(
  project: Project,
  composition: string,
  html: string,
) {
  const inherited =
    composition === "index.html"
      ? []
      : declaredFonts((await readSource(project, "index.html")).content);
  return new Set([...declaredFonts(html), ...inherited]);
}
