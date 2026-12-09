import type { Project } from "../../shared/project";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { readSource } from "../projects/store";
import {
  compositionMarkup,
  compositionScope,
  projectTimeline,
} from "./composition";
import { mediaFacts } from "./media";
import { declaredFonts } from "./titles";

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
  const [facts, inheritedFonts] = await Promise.all([
    mediaFacts(project, composition, markup.sources({ versions: true })),
    composition === "index.html"
      ? []
      : readSource(project, "index.html").then(({ content }) =>
          declaredFonts(content),
        ),
  ]);
  const fonts = new Set([...declaredFonts(html), ...inheritedFonts]);
  return {
    scope,
    facts,
    parsed: projectTimeline(markup, settings, {
      mediaLengths: facts.lengths,
      silentMedia: facts.silent,
      mediaFiles: facts.files,
      fonts,
    }),
  };
}
