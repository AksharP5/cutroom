import { fileContentVersion } from "@hyperframes/studio-server";
import type { Project } from "../../shared/project";
import {
  emptyTimelineSettings,
  TimelineSettingsSchema,
} from "../../shared/timeline/schema";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { scenesWithFootage } from "../projects/sceneSources";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import {
  compositionMarkup,
  compositionScope,
  existingStyleEdits,
  projectTimeline,
  refreshSourceStyles,
} from "./composition";
import { generatedTimelineStyles } from "./joinSource";
import { mediaFacts } from "./media";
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
  const [facts, fonts, footageScenes] = await Promise.all([
    mediaFacts(project, composition, markup.sources({ versions: true })),
    compositionFonts(project, composition, html),
    scenesWithFootage(project.path, composition, markup.scenes()),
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
      fonts,
    }),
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
