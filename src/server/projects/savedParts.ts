import { isDeepStrictEqual } from "node:util";
import {
  decodeAuthoredAttribute,
  scanHtmlOpeningTags,
} from "@hyperframes/parsers";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import type { Project } from "../../shared/project";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { newTrack } from "../../shared/timeline/tracks";
import { CAPTIONS_ATTRIBUTE } from "../captions/captions";
import { readCompositionContent, signature } from "./changes";
import type { ClipVersions } from "./changes";
import { unavailableProjectFile } from "./path";

/** What a timeline keeps outside its page: its settings, and the file each captions clip plays. */
export type Saved = {
  settings: TimelineSettings | undefined;
  captions: Map<string, string>;
};

const SEPARATOR = "\0";
const FILE = "file";

/** Where a version is kept: a clip's page source under its id, and anything else under its part. */
export const versionKey = (clipId: string | null, part?: string) =>
  part === undefined ? clipId : `${clipId ?? ""}${SEPARATOR}${part}`;

export function versionTarget(key: string | null): {
  clipId: string | null;
  part?: string;
} {
  const at = key?.indexOf(SEPARATOR) ?? -1;
  if (key === null || at === -1) return { clipId: key };
  return { clipId: key.slice(0, at) || null, part: key.slice(at + 1) };
}

export async function readSaved(
  project: Project,
  composition: string,
  hosts: ReadonlyMap<string, string>,
  settings: TimelineSettings | undefined,
): Promise<Saved> {
  const captions = new Map<string, string>();
  for (const [id, src] of hosts) {
    const path = localMediaPath(composition, src);
    const content =
      path &&
      (await readCompositionContent(project, path).catch((error: unknown) => {
        if (unavailableProjectFile(error) || error instanceof HttpError)
          return null;
        throw error;
      }));
    if (content) captions.set(id, content);
  }
  return { settings, captions };
}

/** The choices a captions file records on its root, one part for each word's text or placement. */
function captionParts(html: string) {
  const parts = new Map<string, string>([[FILE, html]]);
  const root = new RegExp(`<div\\b[^>]*\\b${CAPTIONS_ATTRIBUTE}=[^>]*>`).exec(
    html,
  );
  if (!root) return parts;
  for (const attribute of scanHtmlOpeningTags(root[0])[0]!.attributes) {
    const { name } = attribute;
    if (!name.startsWith("data-caption-") || attribute.kind !== "value")
      continue;
    const text = decodeAuthoredAttribute(attribute.value);
    if (!name.startsWith("data-caption-word-")) {
      parts.set(name, text);
      continue;
    }
    try {
      for (const [word, choice] of Object.entries(JSON.parse(text)))
        parts.set(`${name}:${word}`, JSON.stringify(choice));
    } catch {
      parts.set(name, text);
    }
  }
  return parts;
}

/** In and Out are left out: they mark where someone is working, not a change to the video. */
function settingParts(settings: TimelineSettings) {
  const parts = new Map<string, string>();
  for (const { id, ...marker } of settings.markers)
    parts.set(`marker:${id}`, JSON.stringify(marker));
  for (const track of settings.tracks) {
    // The first saved edit writes every track, so only what differs from a new one counts.
    const usual = new Map(Object.entries(newTrack(track.index, track.kind)));
    for (const [name, value] of Object.entries(track))
      if (!isDeepStrictEqual(value, usual.get(name)))
        parts.set(`track:${track.index}:${name}`, JSON.stringify(value));
  }
  for (const id of settings.soloAudioGroups) parts.set(`solo:${id}`, "true");
  for (const [src, source] of Object.entries(settings.sources ?? {}))
    parts.set(`source:${src}`, JSON.stringify(source));
  return parts;
}

export function savedParts({ settings, captions }: Saved) {
  const versions: ClipVersions = new Map();
  const add = (clipId: string | null, parts: ReadonlyMap<string, string>) => {
    for (const [part, value] of parts)
      versions.set(versionKey(clipId, part), signature(value));
  };
  if (settings) add(null, settingParts(settings));
  for (const [id, html] of captions) add(id, captionParts(html));
  return versions;
}

/** The parts an edit changed. A captions file counts as a whole only when no choice in it changed. */
export function changedParts(before: ClipVersions, after: ClipVersions) {
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => before.get(key) !== after.get(key))
    .map((key) => ({ key, ...versionTarget(key) }));
  return changed
    .filter(
      ({ clipId, part }) =>
        part !== FILE ||
        !changed.some(
          (other) => other.clipId === clipId && other.part !== FILE,
        ),
    )
    .map(({ key }) => key);
}
