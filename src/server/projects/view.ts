import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { writeFileAtomically } from "../atomicWrite";
import type { Project } from "../../shared/project";
import { ExportLoudnessSchema } from "../../shared/export";
import type { ExportLoudness } from "../../shared/export";
import {
  SourceMarksSchema,
  SourceIdentitySchema,
  emptySourceMarks,
  TimelinePlaceSchema,
  TimelineViewSettingsSchema,
  emptyTimelineViewSettings,
} from "../../shared/timeline/view";
import type {
  SourceIdentity,
  SourceMarksSave,
  TimelinePlace,
  TimelineViewSettings,
} from "../../shared/timeline/view";
import { isMissing, projectPath, projectStatePath } from "./path";

export const VIEW_PATH = ".cutroom/view.json";
const SourceEntrySchema = SourceMarksSchema.safeExtend({
  // Legacy entries lack duration; their next mark save supplies it.
  identity: SourceIdentitySchema.extend({
    duration: SourceIdentitySchema.shape.duration.nullable(),
  }),
});
const ViewFileSchema = z.object({
  timelines: z.record(z.string(), TimelineViewSettingsSchema),
  sources: z.record(z.string(), SourceEntrySchema),
  /** Where each timeline was left, so the project reopens there. */
  places: z.record(z.string(), TimelinePlaceSchema),
  /** The timeline the project reopens on. */
  open: z.string().optional(),
  /** The Export dialog's loudness target; absent for Off. */
  exportLoudness: ExportLoudnessSchema.optional(),
});
type Views = z.infer<typeof ViewFileSchema>;
const records = z.record(z.string(), z.unknown());
const legacyKey = z.tuple([
  z.string(),
  z.number().int().nonnegative(),
  z.number(),
]);

function preferenceAt<T>(entries: Record<string, T>, path: string) {
  return Object.hasOwn(entries, path) ? entries[path] : undefined;
}

async function readViews(project: Project): Promise<Views> {
  const raw = await projectStatePath(project, VIEW_PATH, true)
    .then((path) => readFile(path, "utf8"))
    .catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
  let json: unknown = null;
  try {
    if (raw !== null) json = JSON.parse(raw);
  } catch {
    /* Truncated preferences use defaults. */
  }
  const sections = records.safeParse(json);
  const timelines = new Map<string, TimelineViewSettings>();
  const sources = new Map<string, z.infer<typeof SourceEntrySchema>>();
  const entries = (value: unknown) =>
    Object.entries(records.safeParse(value).data ?? {});
  for (const [path, value] of entries(sections.data?.timelines)) {
    const parsed = TimelineViewSettingsSchema.safeParse(value);
    if (parsed.success) timelines.set(path, parsed.data);
  }
  const places = new Map<string, TimelinePlace>();
  for (const [path, value] of entries(sections.data?.places)) {
    const parsed = TimelinePlaceSchema.safeParse(value);
    if (parsed.success) places.set(path, parsed.data);
  }
  for (const [path, value] of entries(sections.data?.sources)) {
    const parsed = SourceEntrySchema.safeParse(value);
    if (parsed.success) {
      sources.set(path, parsed.data);
      continue;
    }
    // Migrate old [path,size,mtime] keys without discarding valid marks or retaining every version.
    let key: unknown = null;
    try {
      key = JSON.parse(path);
    } catch {
      continue;
    }
    const legacy = legacyKey.safeParse(key);
    const marks = SourceMarksSchema.safeParse(value);
    if (legacy.success && marks.success)
      sources.set(legacy.data[0], {
        ...marks.data,
        identity: { size: legacy.data[1], duration: null },
      });
  }
  const open = z.string().safeParse(sections.data?.open);
  const exportLoudness = ExportLoudnessSchema.safeParse(
    sections.data?.exportLoudness,
  );
  return {
    timelines: Object.fromEntries(timelines),
    sources: Object.fromEntries(sources),
    places: Object.fromEntries(places),
    ...(open.success && { open: open.data }),
    ...(exportLoudness.success && { exportLoudness: exportLoudness.data }),
  };
}

/** View preferences share one atomic write queue, outside content history and review. */
export function createProjectViewStore() {
  const scheduled = new Map<
    string,
    {
      updates: Views;
      timer: ReturnType<typeof setTimeout> | null;
      completion: ReturnType<typeof Promise.withResolvers<void>>;
    }
  >();
  const writes = new Map<string, Promise<void>>();
  const write = (project: Project, update: (current: Views) => Views) => {
    const completion = (writes.get(project.id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const current = await readViews(project);
        const value = update(current);
        if (value === current) return;
        await mkdirWithinProjectAsync(
          project.path,
          await projectStatePath(project, ".cutroom", true),
        );
        const path = await projectStatePath(project, VIEW_PATH, true);
        await writeFileAtomically(
          path,
          `${JSON.stringify(value, null, 2)}\n`,
          0o600,
        );
      });
    writes.set(project.id, completion);
    const finished = () => {
      if (writes.get(project.id) === completion) writes.delete(project.id);
    };
    void completion.then(finished, finished);
    return completion;
  };
  const flush = (project: Project) => {
    const pending = scheduled.get(project.id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    scheduled.delete(project.id);
    void write(project, (current) => ({
      ...current,
      timelines: { ...current.timelines, ...pending.updates.timelines },
      sources: { ...current.sources, ...pending.updates.sources },
      places: { ...current.places, ...pending.updates.places },
    })).then(pending.completion.resolve, pending.completion.reject);
  };
  const save = (project: Project, updates: Views) => {
    let batch = scheduled.get(project.id);
    if (!batch) {
      batch = {
        updates: { timelines: {}, sources: {}, places: {} },
        timer: null,
        completion: Promise.withResolvers<void>(),
      };
      scheduled.set(project.id, batch);
    }
    if (batch.timer) clearTimeout(batch.timer);
    batch.updates = {
      timelines: { ...batch.updates.timelines, ...updates.timelines },
      sources: { ...batch.updates.sources, ...updates.sources },
      places: { ...batch.updates.places, ...updates.places },
    };
    batch.timer = setTimeout(() => flush(project), 150);
    return batch.completion.promise;
  };
  return {
    async read(project: Project, composition: string) {
      await writes.get(project.id);
      return (
        preferenceAt(
          scheduled.get(project.id)?.updates.timelines ?? {},
          composition,
        ) ??
        preferenceAt((await readViews(project)).timelines, composition) ??
        emptyTimelineViewSettings()
      );
    },
    save(
      project: Project,
      composition: string,
      settings: TimelineViewSettings,
    ) {
      return save(project, {
        timelines: { [composition]: settings },
        sources: {},
        places: {},
      });
    },
    /** Changes a timeline's settings in the write queue, so changes made at once all land. */
    async update(
      project: Project,
      composition: string,
      change: (current: TimelineViewSettings) => TimelineViewSettings,
    ) {
      flush(project);
      let settings = emptyTimelineViewSettings();
      await write(project, (current) => {
        settings = change(
          preferenceAt(current.timelines, composition) ?? settings,
        );
        return {
          ...current,
          timelines: { ...current.timelines, [composition]: settings },
        };
      });
      return settings;
    },
    /** Where each timeline was left, including places still waiting to be written. */
    async readPlaces(project: Project) {
      await writes.get(project.id);
      return {
        ...(await readViews(project)).places,
        ...scheduled.get(project.id)?.updates.places,
      };
    },
    savePlace(project: Project, composition: string, place: TimelinePlace) {
      return save(project, {
        timelines: {},
        sources: {},
        places: { [composition]: place },
      });
    },
    async readSource(
      project: Project,
      path: string,
      identity: SourceIdentity,
      fileDuration?: number,
    ) {
      await writes.get(project.id);
      const entry =
        preferenceAt(scheduled.get(project.id)?.updates.sources ?? {}, path) ??
        preferenceAt((await readViews(project)).sources, path);
      // Before delayed recordings included their lead, marks stored the container length.
      return entry?.identity.size === identity.size &&
        (entry.identity.duration === null ||
          entry.identity.duration === fileDuration ||
          entry.identity.duration === identity.duration)
        ? { in: entry.in, out: entry.out }
        : emptySourceMarks();
    },
    /** Gives `to` the view settings and place `from` has, as a duplicated timeline starts. */
    copyTimeline(project: Project, from: string, to: string) {
      flush(project);
      return write(project, (current) => {
        const settings = preferenceAt(current.timelines, from);
        const place = preferenceAt(current.places, from);
        if (!settings && !place) return current;
        return {
          ...current,
          ...(settings && {
            timelines: { ...current.timelines, [to]: settings },
          }),
          ...(place && { places: { ...current.places, [to]: place } }),
        };
      });
    },
    /** Moves a renamed timeline's view settings, place, and the project's reopening on it, to its new path. */
    moveTimeline(project: Project, from: string, to: string) {
      flush(project);
      return write(project, (current) => {
        const settings = preferenceAt(current.timelines, from);
        const place = preferenceAt(current.places, from);
        if (!settings && !place && current.open !== from) return current;
        const timelines = { ...current.timelines };
        delete timelines[from];
        if (settings) timelines[to] = settings;
        const places = { ...current.places };
        delete places[from];
        if (place) places[to] = place;
        return {
          ...current,
          timelines,
          places,
          ...(current.open === from && { open: to }),
        };
      });
    },
    /** Drops the view settings and place of a timeline whose file is gone, as when its duplicate is undone. */
    forgetTimeline(project: Project, path: string) {
      flush(project);
      return write(project, (current) => {
        if (
          !preferenceAt(current.timelines, path) &&
          !preferenceAt(current.places, path)
        )
          return current;
        const timelines = { ...current.timelines };
        delete timelines[path];
        const places = { ...current.places };
        delete places[path];
        return { ...current, timelines, places };
      });
    },
    async readOpen(project: Project) {
      await writes.get(project.id);
      return (await readViews(project)).open;
    },
    saveOpen(project: Project, composition: string) {
      return write(project, (current) =>
        current.open === composition
          ? current
          : { ...current, open: composition },
      );
    },
    async readExportLoudness(project: Project) {
      await writes.get(project.id);
      return (await readViews(project)).exportLoudness ?? null;
    },
    saveExportLoudness(project: Project, loudness: ExportLoudness | null) {
      return write(project, (current) =>
        (current.exportLoudness ?? null) === loudness
          ? current
          : { ...current, exportLoudness: loudness ?? undefined },
      );
    },
    saveSource(project: Project, path: string, entry: SourceMarksSave) {
      return save(project, {
        timelines: {},
        sources: { [path]: entry },
        places: {},
      });
    },
    moveSource(project: Project, from: string, to: string) {
      if (from === to) return Promise.resolve();
      flush(project);
      return write(project, (current) => {
        const entry = preferenceAt(current.sources, from);
        if (!entry && !preferenceAt(current.sources, to)) return current;
        const sources = { ...current.sources };
        if (entry) sources[to] = entry;
        else delete sources[to];
        delete sources[from];
        return { ...current, sources };
      });
    },
  };
}
export const projectViews = createProjectViewStore();

/** Call after a successful media rename. Pending mark saves are included in the same queue. */
export async function moveSourceMarks(
  project: Project,
  from: string,
  to: string,
) {
  await projectPath(project, from, true);
  await projectPath(project, to);
  const canonical = (path: string) =>
    posix.normalize(path.replaceAll("\\", "/"));
  await projectViews.moveSource(project, canonical(from), canonical(to));
}
