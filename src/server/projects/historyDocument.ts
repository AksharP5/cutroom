import { ZodError } from "zod";
import type { ProjectDocument } from "../../shared/project";
import { ProjectDocumentSchema } from "../../shared/project";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import type { Track } from "../../shared/timeline/schema";
import { newTrack } from "../../shared/timeline/tracks";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Value = Json | undefined;
type RecordValue = { [key: string]: Json };

const object = (value: Value): value is RecordValue =>
  value !== undefined &&
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value);

function keyed(value: Value, key: "id" | "index") {
  const rows = new Map<string | number, Json>();
  if (value === undefined) return rows;
  if (!Array.isArray(value)) return;
  for (const row of value) {
    if (!object(row)) return;
    const id = row[key];
    if (typeof id !== "number" && typeof id !== "string") return;
    if (rows.has(id)) return;
    rows.set(id, row);
  }
  return rows;
}

class Overlap extends Error {}

function reverse(
  before: Value,
  after: Value,
  current: Value,
  field?: string,
): Value {
  if (Bun.deepEquals(before, after)) return current;
  if (Bun.deepEquals(current, after)) return before;

  if (
    (before === undefined || object(before)) &&
    (after === undefined || object(after)) &&
    object(current)
  ) {
    const entries = Object.entries(current).filter(
      ([key]) =>
        !Object.hasOwn(after ?? {}, key) && !Object.hasOwn(before ?? {}, key),
    );
    for (const key of new Set([
      ...Object.keys(before ?? {}),
      ...Object.keys(after ?? {}),
    ])) {
      const get = (value: RecordValue | undefined) =>
        value && Object.hasOwn(value, key) ? value[key] : undefined;
      const value = reverse(get(before), get(after), get(current), key);
      if (value !== undefined) entries.push([key, value]);
    }
    return !before && !entries.length ? undefined : Object.fromEntries(entries);
  }

  const key = field === "tracks" ? "index" : "id";
  const b = keyed(before, key);
  const a = keyed(after, key);
  const c = keyed(current, key);
  if (!b || !a || !c || current === undefined) throw new Overlap();
  for (const id of new Set([...b.keys(), ...a.keys()])) {
    const value = reverse(b.get(id), a.get(id), c.get(id));
    if (value === undefined) {
      c.delete(id);
    } else if (c.has(id)) {
      c.set(id, value);
    } else {
      // Restore the row beside the nearest sibling still present.
      const order = [...b.keys()];
      const index = order.indexOf(id);
      const next = order.slice(index + 1).find((key) => c.has(key));
      const entries = [...c];
      entries.splice(
        next === undefined
          ? entries.length
          : entries.findIndex(([key]) => key === next),
        0,
        [id, value],
      );
      c.clear();
      for (const [key, row] of entries) c.set(key, row);
    }
  }
  return !before && !c.size ? undefined : [...c.values()];
}

/**
 * A timeline's first edit saves every track, so a side with none saved had them at their defaults.
 * Fills in the ones both others have, or the edit would claim the whole of each track.
 */
function unsavedTracks(
  saved: readonly Track[],
  other: readonly Track[],
  current: readonly Track[],
) {
  if (saved.length) return [...saved];
  return other.flatMap((track) =>
    current.some(
      ({ index, kind }) => index === track.index && kind === track.kind,
    )
      ? [newTrack(track.index, track.kind)]
      : [],
  );
}

export function reverseDocument(
  before: ProjectDocument,
  after: ProjectDocument,
  current: ProjectDocument,
) {
  try {
    const compositions = new Set(
      [before, after, current].flatMap(({ timelines }) =>
        Object.keys(timelines),
      ),
    );
    const complete = (document: ProjectDocument) => {
      const timelines = { ...document.timelines };
      for (const composition of compositions)
        if (!Object.hasOwn(timelines, composition))
          Object.defineProperty(timelines, composition, {
            value: emptyTimelineSettings(),
            enumerable: true,
            writable: true,
            configurable: true,
          });
      return { ...document, timelines };
    };
    const was = complete(before);
    const written = complete(after);
    const standing = complete(current);
    for (const composition of compositions) {
      const b = was.timelines[composition]!;
      const a = written.timelines[composition]!;
      const { tracks } = standing.timelines[composition]!;
      const changed = tracks.filter(
        (track) => !a.tracks.some((other) => Bun.deepEquals(track, other)),
      );
      was.timelines[composition] = {
        ...b,
        tracks: unsavedTracks(b.tracks, a.tracks, changed),
      };
      written.timelines[composition] = {
        ...a,
        tracks: unsavedTracks(a.tracks, b.tracks, tracks),
      };
    }
    const document = reverse(was, written, standing);
    const parsed = ProjectDocumentSchema.parse(document);
    return `${JSON.stringify(parsed, null, 2)}\n`;
  } catch (error) {
    if (error instanceof Overlap || error instanceof ZodError) return null;
    throw error;
  }
}

type SettingsEdit = { before: ProjectDocument; after: ProjectDocument };

/** The path of each value that differs, with rows named by the key `reverse` matches them on. */
function changedPaths(
  before: Value,
  after: Value,
  path: (string | number)[] = [],
): string[] {
  if (Bun.deepEquals(before, after)) return [];
  const key = path.at(-1) === "tracks" ? "index" : "id";
  const rows = (value: Value) =>
    value === undefined || object(value)
      ? new Map<string | number, Json>(Object.entries(value ?? {}))
      : keyed(value, key);
  const [b, a] = [rows(before), rows(after)];
  if (!b || !a) return [JSON.stringify(path)];
  return [...new Set([...b.keys(), ...a.keys()])].flatMap((name) =>
    changedPaths(b.get(name), a.get(name), [...path, name]),
  );
}

/** The first later edit that set what this one had set, whatever it set it to. */
export function settingsSetAgain<Later extends SettingsEdit>(
  edit: SettingsEdit,
  later: readonly Later[],
) {
  const changes = ({ before, after }: SettingsEdit) => {
    const saved = (one: ProjectDocument, other: ProjectDocument) =>
      Object.fromEntries(
        Object.entries({ ...other.timelines, ...one.timelines }).map(
          ([composition]) => {
            const settings =
              one.timelines[composition] ?? emptyTimelineSettings();
            const tracks = other.timelines[composition]?.tracks ?? [];
            return [
              composition,
              {
                ...settings,
                tracks: unsavedTracks(settings.tracks, tracks, tracks),
              },
            ];
          },
        ),
      );
    return changedPaths(
      { ...before, timelines: saved(before, after) },
      { ...after, timelines: saved(after, before) },
    );
  };
  const set = new Set(changes(edit));
  return later.find((other) => changes(other).some((path) => set.has(path)));
}
