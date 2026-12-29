import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { extname, posix } from "node:path";
import type { z } from "zod";
import { HttpError } from "../../shared/errors";
import { sourceUrl } from "../../shared/media";
import type { MediaRenameSchema } from "../../shared/media";
import { isTimelinePath } from "../../shared/sourcePaths";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import {
  NEW_TIMELINE_SECONDS,
  PROJECT_DOCUMENT_PATH,
  ProjectDocumentSchema,
  TIMELINE_NAME_BYTES,
} from "../../shared/project";
import type {
  DuplicateTimelineSchema,
  NewTimelineSchema,
  Project,
  ProjectDocument,
  RenameTimelineSchema,
} from "../../shared/project";
import type { HistoryFileChange, HistoryWho } from "../history/historyLog";
import type { ProjectHistory } from "../history/projectHistory";
import { copyCaptions } from "../captions/captions";
import { readCutNotes, writeCutNotes } from "../transcript/cutNotes";
import { createCaptionsFile, placedCaptions } from "../captions/project";
import {
  compositionSize,
  parseComposition,
  rewriteElements,
} from "../timeline/composition";
import type { AttributeChange } from "../timeline/composition";
import { moveFiles, referenceEdits } from "./mediaFiles";
import {
  canonicalProjectPath,
  isMissing,
  projectPath,
  projectWritePath,
  rootHtmlFiles,
} from "./path";
import { readSource, requireUtf8, timelinePage } from "./store";
import type { ProjectStore } from "./store";
import { projectViews } from "./view";

const TRANSCRIPT_ATTRIBUTES = [
  "data-cutroom-transcript",
  "data-cutroom-anchor",
  "data-cutroom-partner",
] as const;

/**
 * A file name any desktop file system accepts, without its extension, short enough in bytes that
 * a copy number and `.html` still fit in 255.
 */
const fileName = (name: string) => {
  const safe =
    name
      .replace(/\.html?$/i, "")
      .replace(/[<>:"/\\|?*]/g, "-")
      .replace(/^[.\s]+|[.\s]+$/g, "") || "Timeline";
  let fitted = "";
  for (const character of safe) {
    if (Buffer.byteLength(fitted + character) > TIMELINE_NAME_BYTES) break;
    fitted += character;
  }
  return fitted.trimEnd();
};

/** `name.html`, then `name 2.html` and on, for a new file that never takes an existing one's place. */
const numbered = (name: string, first = 1) =>
  Array.from(
    { length: 999 },
    (_, index) =>
      `${index + first > 1 ? `${name} ${index + first}` : name}.html`,
  );

export const timelineName = (project: Project, path: string) =>
  path === "index.html" ? project.name : path.replace(/\.html?$/i, "");

/**
 * Copies a timeline beside it in one history step: the file, its tracks, markers and range in
 * cutroom.json, and its transcripts and their captions under new ids, so Script and captions edit
 * the copy alone. Clip ids stay as they are: every per-clip record is keyed by composition too.
 * Track heights and destinations follow outside history, like any view preference.
 */
export async function duplicateTimeline(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof DuplicateTimelineSchema>,
  who?: HistoryWho,
) {
  const source = canonicalProjectPath(input.composition);
  if (!isTimelinePath(source))
    throw new HttpError(
      400,
      "Choose a timeline: an .html file at the project root.",
    );
  const name = fileName(input.name ?? `${timelineName(project, source)} copy`);
  const { value: composition, entry } = await store.mutateWithEntry(
    project,
    `Duplicate ${timelineName(project, source)}`,
    async (project) => {
      const { content } = await readSource(project, source);
      requireUtf8(source, await projectPath(project, source), content);
      const document = await store.document(project);
      const transcripts = new Map(
        document.transcripts
          .filter((transcript) => transcript.sourceFile === source)
          .map((transcript) => [transcript.id, randomUUID()]),
      );
      // Captions follow one transcript, so the copy's transcripts get their own captions files.
      const hosts = new Map<string, string>();
      for (const placed of transcripts.size
        ? await placedCaptions(project, source, content)
        : []) {
        const transcriptId = transcripts.get(placed.captions.transcriptId);
        if (!transcriptId) continue;
        const { content: captions } = await readSource(project, placed.file);
        const { file } = await createCaptionsFile(
          store,
          project,
          source,
          (id) => copyCaptions(captions, id, transcriptId)!,
        );
        hosts.set(placed.clipId, sourceUrl(source, file));
      }
      const rewrite = (html: string) =>
        transcripts.size
          ? rewriteElements(html, (attrs) => {
              const changes: AttributeChange[] = [];
              for (const attribute of TRANSCRIPT_ATTRIBUTES) {
                const id = transcripts.get(attrs[attribute] ?? "");
                if (id) changes.push([attribute, id]);
              }
              const captions = attrs.id && hosts.get(attrs.id);
              if (captions && attrs["data-composition-src"] !== undefined)
                changes.push(["data-composition-src", captions]);
              return changes;
            })
          : html;
      const html = rewrite(content);
      const path = await store.createFile(project, numbered(name), () => html);
      if (!path)
        throw new HttpError(409, `Too many timelines are named ${name}.`);
      const settings = document.timelines[source];
      if (settings || transcripts.size) {
        if (settings) document.timelines[path] = structuredClone(settings);
        for (const transcript of document.transcripts.filter(({ id }) =>
          transcripts.has(id),
        ))
          document.transcripts.push({
            ...structuredClone(transcript),
            id: transcripts.get(transcript.id)!,
            sourceFile: path,
          });
        await store.writeDocument(project, document);
      }
      // Clip and word ids stay as they are, so the copy's scripts keep their cut notes.
      const notes = await readCutNotes(project);
      const copied = [...transcripts].filter(([id]) => notes[id]);
      if (copied.length)
        await writeCutNotes(project, {
          ...notes,
          ...Object.fromEntries(
            copied.map(([from, to]) => [to, structuredClone(notes[from]!)]),
          ),
        });
      return path;
    },
    who,
    { category: "timeline" },
  );
  await projectViews.copyTimeline(project, source, composition);
  return { composition, ...(entry && { historyId: entry.id }) };
}

/**
 * Renames a timeline's file in one history step, carrying everything keyed by its path along:
 * its tracks, markers and range, its transcripts and its review notes in cutroom.json, and any
 * other timeline that plays it as a scene. Review state and view settings outside history move in
 * the review service, after this and whenever undo or redo moves the file.
 */
export async function renameTimeline(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof RenameTimelineSchema>,
  who?: HistoryWho,
) {
  const source = canonicalProjectPath(input.composition);
  if (source === "index.html")
    throw new HttpError(
      400,
      "index.html is the main timeline and is named after the project. Rename the project instead.",
    );
  if (!isTimelinePath(source))
    throw new HttpError(
      400,
      "Choose a timeline: an .html file at the project root.",
    );
  const path = `${fileName(input.name)}${extname(source)}`;
  return moveComposition(store, project, source, path, who);
}

/** Renames a scene in its folder, as `renameTimeline` does a timeline. */
export async function renameScene(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof MediaRenameSchema>,
  who?: HistoryWho,
) {
  const source = canonicalProjectPath(input.path);
  if (isTimelinePath(source))
    throw new HttpError(400, "Rename a timeline with Rename timeline.");
  if (extname(input.name).toLowerCase() !== extname(source).toLowerCase())
    throw new HttpError(400, `Keep the ${extname(source)} extension.`);
  const path = posix.join(posix.dirname(source), input.name);
  return moveComposition(store, project, source, path, who);
}

async function moveComposition(
  store: ProjectStore,
  project: Project,
  source: string,
  path: string,
  who?: HistoryWho,
) {
  const absolute = await projectWritePath(project, source);
  if (path === source) return { composition: source };
  const destination = await projectWritePath(project, path, {
    allowMissing: true,
  });
  const historyPaths = new Set<string>();
  const { entry } = await store.mutateWithEntry(
    project,
    `Rename ${timelineName(project, source)} to ${timelineName(project, path)}`,
    async () => {
      // Checked inside the mutation, since a rename replaces whatever file has the name. The
      // same file under another case, on a disk that ignores case, is the timeline itself.
      const [taken, current] = await Promise.all([
        lstat(destination, { bigint: true }).catch((error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        }),
        lstat(absolute, { bigint: true }),
      ]);
      if (taken && (taken.ino !== current.ino || taken.dev !== current.dev))
        throw new HttpError(
          409,
          `A timeline or file named ${path} already exists. Choose another name.`,
        );
      const document = await store.document(project);
      // cutroom.json is rekeyed by its fields below, not by every string that names the file.
      const edits = (
        await referenceEdits(project, new Map([[source, path]]), false)
      ).filter(({ sourceFile }) => sourceFile !== PROJECT_DOCUMENT_PATH);
      moveFiles([{ absolute, destination, info: current }], () =>
        store.writeFiles(project, edits),
      );
      historyPaths.add(source);
      historyPaths.add(path);
      if (moveDocument(document, source, path))
        await store.writeDocument(project, document);
    },
    who,
    { moves: historyPaths, category: "timeline" },
  );
  return { composition: path, ...(entry && { historyId: entry.id }) };
}

/** Rekeys a timeline's records in cutroom.json from one path to another; false when it has none. */
function moveDocument(document: ProjectDocument, from: string, to: string) {
  let moved = false;
  const settings = document.timelines[from];
  if (settings) {
    delete document.timelines[from];
    document.timelines[to] = settings;
    moved = true;
  }
  for (const transcript of document.transcripts)
    if (transcript.sourceFile === from) {
      transcript.sourceFile = to;
      moved = true;
    }
  for (const annotation of document.annotations)
    if (annotation.compositionPath === from) {
      annotation.compositionPath = to;
      moved = true;
    }
  return moved;
}

/**
 * Adds an empty timeline beside the others in one history step, at the main timeline's picture
 * size and frame rate and a new project's length, named "Timeline 2", "Timeline 3" and on unless
 * `input` names it.
 */
export async function createTimeline(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof NewTimelineSchema>,
  who?: HistoryWho,
) {
  // index.html is the first timeline, so the first new one is Timeline 2.
  const candidates =
    input.name === undefined
      ? numbered("Timeline", 2)
      : numbered(fileName(input.name));
  const taken = new Set(
    (await rootHtmlFiles(project)).map((file) => file.toLowerCase()),
  );
  // Named up front for its undo step; a timeline made meanwhile moves it on by a number.
  const first = candidates.findIndex((file) => !taken.has(file.toLowerCase()));
  if (first < 0) throw new HttpError(409, "Too many timelines have that name.");
  const { value: composition, entry } = await store.mutateWithEntry(
    project,
    `Create ${candidates[first]!.replace(/\.html$/, "")}`,
    async () => {
      const { root, timeline } = parseComposition(
        (await readSource(project, "index.html")).content,
        emptyTimelineSettings(),
      );
      const path = await store.createFile(
        project,
        candidates.slice(first),
        (file) =>
          timelinePage({
            name: file.replace(/\.html$/, ""),
            ...compositionSize(root),
            fps: timeline.fps,
            duration: NEW_TIMELINE_SECONDS,
          }),
      );
      if (!path) throw new HttpError(409, "Too many timelines have that name.");
      return path;
    },
    who,
    { category: "timeline" },
  );
  return { composition, ...(entry && { historyId: entry.id }) };
}

/**
 * The timelines a history step changed, through their file or their settings in cutroom.json.
 * A timeline the step creates or removes is left out: it is that step's subject, not where it lands.
 * Marker-only writes can carry clip changes in a replay snapshot without causing them.
 */
export async function timelineReplayEffects(
  history: Pick<ProjectHistory, "readBlob">,
  files: readonly HistoryFileChange[],
) {
  const appeared = new Set(
    files
      .filter(
        ({ path, before, after }) => isTimelinePath(path) && !(before && after),
      )
      .map(({ path }) => path),
  );
  const changed = new Set(
    files
      .filter(
        ({ path, before, after }) => isTimelinePath(path) && before && after,
      )
      .map(({ path }) => path),
  );
  const document = async (hash: string | null) =>
    hash === null
      ? undefined
      : ProjectDocumentSchema.safeParse(
          await history
            .readBlob(hash)
            .then((blob) => JSON.parse(blob.toString("utf8")) as unknown)
            .catch(() => null),
        ).data;
  let markersOnly = false;
  for (const { path, before, after } of files) {
    if (path !== PROJECT_DOCUMENT_PATH) continue;
    const [previous, next] = await Promise.all([
      document(before),
      document(after),
    ]);
    const { timelines: was = {}, ...previousFields } = previous ?? {};
    const { timelines: now = {}, ...nextFields } = next ?? {};
    let onlyMarkers =
      files.length === 1 &&
      previous !== undefined &&
      next !== undefined &&
      Bun.deepEquals(previousFields, nextFields);
    let changedMarkers = false;
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (Bun.deepEquals(was[key], now[key])) continue;
      if (!appeared.has(key)) changed.add(key);
      if (!onlyMarkers) continue;
      const { markers: oldMarkers, ...oldSettings } =
        was[key] ?? emptyTimelineSettings();
      const { markers: newMarkers, ...newSettings } =
        now[key] ?? emptyTimelineSettings();
      onlyMarkers = Bun.deepEquals(oldSettings, newSettings);
      changedMarkers ||= !Bun.deepEquals(oldMarkers, newMarkers);
    }
    markersOnly = onlyMarkers && changedMarkers;
  }
  return {
    timelines: [...changed],
    ...(markersOnly && { markersOnly: true as const }),
  };
}
