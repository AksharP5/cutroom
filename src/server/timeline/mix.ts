import { resolve } from "node:path";
import type { Project, ProjectDocument } from "../../shared/project";
import { HttpError } from "../../shared/errors";
import { canonicalProjectPath } from "../projects/path";
import { playedCompositions } from "../projects/sceneSources";
import { isMissing, readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import {
  applyTrackMix,
  compositionMarkup,
  compositionScope,
  mediaSources,
  mixCompositionInstances,
  parseComposition,
} from "./composition";
import { mediaFacts } from "./media";
import type { Track } from "../../shared/timeline/schema";

const hasTrackMix = ({ enabled, muted, solo, volume, fx }: Track) =>
  !enabled || muted || solo || volume !== 1 || fx.length > 0;

/** Only settings the preview projects onto the composition. */
export function trackMixStamp(
  document: ProjectDocument,
  ignoreLevelsOn?: string,
) {
  const compositions = Object.entries(document.timelines).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify(
    compositions.flatMap(([composition, settings]) => {
      const tracks = (
        composition === ignoreLevelsOn
          ? settings.tracks.map((track) => ({ ...track, volume: 1 }))
          : settings.tracks
      )
        .filter(hasTrackMix)
        .map(({ index, kind, enabled, muted, solo, volume, fx }) => [
          index,
          kind,
          enabled,
          muted,
          solo,
          volume,
          fx,
        ]);
      const { soloAudioGroups: solo } = settings;
      return tracks.length || solo.length
        ? [[composition, tracks, ...(solo.length ? [solo] : [])]]
        : [];
    }),
  );
}

/** Mix state is projected on read, so outside writes need no follow-up command or history entry. */
export async function readTrackMix(
  store: ProjectStore,
  project: Project,
  entry: string | ReadonlySet<string> = "index.html",
  overrides?: Record<string, string>,
) {
  const { timelines } = await store.document(project);
  if (!Object.keys(timelines).length) return [];
  const played =
    typeof entry === "string"
      ? await playedCompositions(project.path, entry)
      : entry;
  const sources = await mixSources(project, timelines, played, overrides);
  return sources.map((source) => {
    const parsed = parseComposition(source.html, source.settings, {
      scope: compositionScope(source.composition),
      mediaLengths: source.lengths,
    });
    return { ...source, html: applyTrackMix(parsed) };
  });
}

/** The compiler has already mounted these scenes. The active timeline gets its own mix last. */
export async function mixMountedScenes(
  html: string,
  project: Project,
  active: string,
  timelines: ProjectDocument["timelines"],
) {
  const files = new Set<string>();
  for (const { attrs } of compositionMarkup(html).all) {
    const file = attrs["data-composition-file"];
    if (file && attrs["data-composition-id"])
      files.add(canonicalProjectPath(file));
  }
  files.delete(canonicalProjectPath(active));
  if (!files.size) return html;
  for (const source of await mixSources(project, timelines, files)) {
    html = mixCompositionInstances(
      html,
      source.settings,
      source.composition,
      active,
      source.lengths,
    );
  }
  return html;
}

async function mixSources(
  project: Project,
  timelines: ProjectDocument["timelines"],
  played: ReadonlySet<string>,
  overrides?: Record<string, string>,
) {
  const entries = Object.entries(timelines).filter(([path]) =>
    played.has(canonicalProjectPath(path)),
  );
  const sources = await Promise.all(
    entries.map(async ([composition, settings]) => {
      const path = resolve(project.path, composition);
      const html =
        overrides?.[path] ??
        (await readSource(project, composition)
          .then(({ content }) => content)
          .catch((error: unknown) => {
            if (
              isMissing(error) ||
              (error instanceof HttpError && error.status === 404)
            )
              return null;
            throw error;
          }));
      if (!html) return null;
      if (
        !settings.tracks.some(hasTrackMix) &&
        !settings.soloAudioGroups.length &&
        !/data-cutroom-(track(?:-hidden)?|muted)\b/.test(html)
      )
        return null;
      const scope = compositionScope(composition);
      const { lengths } = await mediaFacts(
        project,
        composition,
        mediaSources(html, scope),
      );
      return { path, settings, lengths, composition, html };
    }),
  );
  return sources.filter((source) => source !== null);
}
