import { fileContentVersion } from "@hyperframes/studio-server";
import type { Project } from "../../shared/project";
import { TimelineSettingsSchema } from "../../shared/timeline/schema";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { localMediaPath } from "../../shared/media";
import { isPinnedGsap } from "../hyperframes/previewTimingPolicy";
import { scenesWithFootage } from "../projects/sceneSources";
import { readSource } from "../projects/store";
import {
  compositionMarkup,
  compositionScope,
  projectTimeline,
} from "./composition";
import type { CompositionMarkup } from "./composition";
import { mediaFacts } from "./media";
import { linkedAddress, linkedFile, linkedIds } from "./splitPage";
import type { LinkedFile, LinkedUses } from "./splitPage";
import { declaredFonts } from "./titles";

/** One revision covers both halves of the timeline: composition HTML and its sidecar settings. */
export const revisionOf = (sourceVersion: string, settings: TimelineSettings) =>
  fileContentVersion(
    `${sourceVersion}\n${JSON.stringify(TimelineSettingsSchema.parse(settings))}`,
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
      silentMedia: facts.silent,
      mediaFiles: facts.files,
      footageScenes,
      linked,
      fonts,
    }),
  };
}

/** What the stylesheets and scripts of the project's own that the page links to do with its elements. */
async function linkedUses(
  project: Project,
  composition: string,
  markup: CompositionMarkup,
): Promise<LinkedUses | undefined> {
  const sources = markup.linkedCode();
  if (!sources.length) return;
  const own = new Set(markup.all.flatMap(({ attrs }) => attrs.id ?? []));
  const files: LinkedFile[] = [];
  const ids = new Map<string, string>();
  const texts = await Promise.all(
    sources.map(async (src) => {
      const path = localMediaPath(composition, src);
      if (path === null) return { src, path };
      const file = await readSource(project, path).catch(() => null);
      return { src, path, text: file?.content };
    }),
  );
  for (const { src, path, text } of texts) {
    if (path === null) files.push(...linkedAddress(src));
    if (path === null || text === undefined || isPinnedGsap(text)) continue;
    const file = linkedFile(path, text);
    files.push(file);
    for (const id of linkedIds(file, text, own))
      if (!ids.has(id)) ids.set(id, path);
  }
  return {
    files,
    ids,
    version: texts
      .map(({ src, text = "" }) => `${src} ${fileContentVersion(text)}`)
      .join(),
  };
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
