import { lstatSync, renameSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  join,
  posix,
  relative,
  sep,
} from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { isProjectIgnoredDir } from "@hyperframes/core/project-folders";
import {
  affectsProjectSignature,
  fileContentVersion,
} from "@hyperframes/studio-server";
import type { FileMutationInput } from "@hyperframes/studio-server";
import type { HistoryWho } from "../history/historyLog";
import type { z } from "zod";
import { sourceIdentity } from "../../local/mediaImport";
import { HttpError } from "../../shared/errors";
import {
  FREEZE_DIR,
  FREEZE_EXPORT_DIR,
  MEDIA_TRASH,
  freezeExportPath,
  inFreezeAssets,
  inMediaTrash,
  isFreezeExport,
  isMediaItem,
  mediaKind,
} from "../../shared/media";
import type {
  MediaTrash,
  MediaRelinkSchema,
  MediaRemoveSchema,
  MediaRenameSchema,
} from "../../shared/media";
import { PROJECT_DOCUMENT_PATH } from "../../shared/project";
import type { Project } from "../../shared/project";
import { protectedPath } from "../../shared/sourcePaths";
import { TimelineError } from "../../shared/timeline/errors";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import { compositionScope, parseComposition } from "../timeline/composition";
import { mediaPathPattern, MEDIA_PATTERN_HINT } from "../media/input";
import { BEAT_NAME_HINT, beatFilePath, canSaveBeats } from "../beats/beats";
import { compositionSources } from "./media";
import { mediaRemoveLabel, mediaTrashPath } from "./mediaTrash";
import {
  isMissing,
  isNameTooLong,
  projectStatePath,
  projectWritePath,
  unavailableProjectFile,
} from "./path";
import { isHistoryPath } from "../history/projectHistory";
import { readHistorySkips, recordHistorySkips } from "./historySkips";
import type { ProjectStore } from "./store";
import { compositionVersions } from "./changes";
import { mediaReferenceRenamer } from "./mediaReferences";
import type { ProjectEntry } from "./mediaReferences";
import { sceneSources } from "./sceneSources";
import { moveSourceMarks } from "./view";
import { freezeCompanion } from "./freezeAssets";

const SOURCE_BYTES = 10 * 1024 * 1024;

const isSource = (path: string) => !protectedPath(path) && !inMediaTrash(path);

/** History undoes a source file from the text it keeps, and any other from where it was moved. */
const moveCategory = (path: string) =>
  isMediaItem(path) ? ("media" as const) : undefined;

/** A Media item or source file. A still's export path is the same item as its preview path. */
async function mediaFile(project: Project, raw: string) {
  const requested = posix.normalize(raw.replaceAll("\\", "/"));
  const path = isFreezeExport(requested)
    ? `${FREEZE_DIR}/${requested.slice(FREEZE_EXPORT_DIR.length + 1)}`
    : requested;
  const companion = await freezeCompanion(project, path);
  if (requested !== path && companion?.path !== requested)
    throw new HttpError(404, "Freeze frame not found.");
  if (path === "index.html" || path === PROJECT_DOCUMENT_PATH)
    throw new HttpError(
      400,
      `The project needs ${path}, so it cannot be renamed or removed.`,
    );
  if (!isMediaItem(path) && !isSource(path))
    throw new HttpError(400, "Choose a video, audio, image, or source file.");
  const absolute = await projectWritePath(project, path, { sourceOnly: false });
  const canonical = relative(await realpath(project.path), absolute).replaceAll(
    "\\",
    "/",
  );
  if (canonical !== path && (inFreezeAssets(path) || inFreezeAssets(canonical)))
    throw new HttpError(403, "Use the freeze frame's Media path.");
  // The file itself moves, never the target of a link.
  const info = await lstat(join(project.path, path), { bigint: true });
  if (!info.isFile())
    throw new HttpError(400, "Choose a video, audio, or image file.");
  return {
    path,
    absolute,
    canonical,
    name: posix.basename(path),
    info,
    companion,
  };
}

const isSameFile = (
  first: BigIntStats | undefined,
  second: BigIntStats | undefined,
) =>
  !!first && !!second && first.dev === second.dev && first.ino === second.ino;

const entryAt = (path: string) =>
  lstat(path, { bigint: true }).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });

/** Count linked clips once, and retain a conservative use for shared CSS/script references. */
export async function mediaUses(project: Project, raw: string) {
  const { path, canonical, companion } = await mediaFile(project, raw);
  if (!isMediaItem(path)) {
    const named = new Map([
      [
        canonical,
        posix.join(
          posix.dirname(canonical),
          `removed ${posix.basename(canonical)}`,
        ),
      ],
    ]);
    return (await referenceEdits(project, named, false)).filter(
      ({ sourceFile }) =>
        sourceFile !== PROJECT_DOCUMENT_PATH &&
        sourceFile !== named.get(canonical),
    ).length;
  }
  const counts = new Map<string, number>();
  const resolveScene = sceneSources(project.path);
  for await (const {
    path: composition,
    canonical: sourceFile,
    content,
    mounted,
  } of compositionSources(project)) {
    const { references, canonicalMedia, sceneImages } =
      await compositionVersions(project, composition, {
        content,
        mounted,
        resolveScene,
      });
    const usesFile = (paths: Set<string> | undefined) =>
      paths &&
      [...paths].some((reference) => {
        const resolved = canonicalMedia.get(reference);
        return (
          resolved === canonical ||
          (companion !== undefined && resolved === companion.path)
        );
      });
    const owners = new Set<string | number>();
    const links = new Map<string, string>();
    try {
      const { timeline } = parseComposition(content, emptyTimelineSettings(), {
        scope: compositionScope(composition),
      });
      for (const clip of timeline.clips) {
        if (clip.link) links.set(clip.id, clip.link);
        if (usesFile(references.get(clip.id))) owners.add(clip.link ?? clip.id);
      }
    } catch (error) {
      if (!(error instanceof TimelineError)) throw error;
    }
    for (const [owner, paths] of sceneImages)
      if (usesFile(paths))
        owners.add(
          typeof owner === "string" ? (links.get(owner) ?? owner) : owner,
        );
    counts.set(
      sourceFile,
      Math.max(
        counts.get(sourceFile) ?? 0,
        owners.size,
        usesFile(references.get(null)) ? 1 : 0,
      ),
    );
  }
  return [...counts.values()].reduce((total, count) => total + count, 0);
}

export async function projectSources(project: Project) {
  const sources: { path: string; absolute: string; before: string }[] = [];
  const entries = new Map<string, ProjectEntry>([[".", "directory"]]);
  const directories = [""];
  for (const directory of directories) {
    for (const entry of await readdir(join(project.path, directory), {
      withFileTypes: true,
    })) {
      const path = posix.join(directory, entry.name);
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.isSymbolicLink() ||
        inMediaTrash(path)
      ) {
        entries.set(path, "unscanned");
        continue;
      }
      if (entry.isDirectory()) {
        entries.set(path, "directory");
        directories.push(path);
      }
      if (!entry.isFile()) continue;
      entries.set(path, "file");
      const absolute = await projectWritePath(project, path).catch(
        (error: unknown) => {
          if (error instanceof HttpError && error.status === 403) return null;
          throw error;
        },
      );
      if (absolute !== null && (await lstat(absolute)).size <= SOURCE_BYTES) {
        sources.push({
          path,
          absolute,
          before: await readFile(absolute, "utf8"),
        });
      }
    }
  }
  return { sources, entries };
}

/** Read only editable sources, resolving references against each source's directory. */
export async function referenceEdits(
  project: Project,
  names: Map<string, string>,
  freeze: boolean,
  /** A renamed file that is gone from disk, whose references still follow. */
  missing?: string,
) {
  const { sources, entries } = await projectSources(project);
  if (missing) entries.set(missing, "file");
  const renameReferences = mediaReferenceRenamer(project, names, entries);
  const edits: FileMutationInput[] = [];
  for (const { path, absolute, before } of sources) {
    const after = await renameReferences(before, path);
    if (after === before) continue;
    if (freeze && !affectsProjectSignature(project.path, absolute))
      throw new HttpError(
        409,
        `Renaming this freeze frame would change ${path} outside project history.`,
      );
    const sourceFile = names.get(path) ?? path;
    edits.push({
      sourceFile,
      absPath:
        sourceFile !== path
          ? await projectWritePath(project, sourceFile, { allowMissing: true })
          : absolute,
      before,
      after,
      expectedVersion: fileContentVersion(before),
    });
  }
  if (freeze) {
    const html = new Map(
      sources
        .filter(({ path }) => /\.html?$/i.test(path))
        .map(({ path, before }) => [path, before]),
    );
    const drafted = new Map(
      edits.map(({ sourceFile, after }) => [sourceFile, after]),
    );
    const readChanged = async (path: string) => drafted.get(path);
    for await (const {
      path,
      canonical,
      content,
      mounted,
    } of compositionSources(project, {
      files: html.keys(),
      readOverride: async (path) => html.get(path),
    })) {
      if (html.has(path) && !path.split("/").some(isProjectIgnoredDir))
        continue;
      const after = drafted.get(canonical) ?? content;
      if ((await renameReferences(content, path)) === after) {
        const { canonicalMedia } = await compositionVersions(project, path, {
          content: after,
          mounted,
          readChanged,
        });
        if (![...canonicalMedia.values()].some((asset) => names.has(asset)))
          continue;
      }
      throw new HttpError(
        409,
        `Renaming this freeze frame would leave a broken reference in ${path}.`,
      );
    }
  }
  return edits;
}

type Move = { absolute: string; destination: string; info: BigIntStats };

/** Renames files, then runs `writeSources`; a failure puts every file back. */
export function moveFiles(moves: Move[], writeSources?: () => void) {
  // A nested project has its own write queue. Check the whole group again
  // after scanning references, with no await between the checks and moves.
  const options = { bigint: true, throwIfNoEntry: false } as const;
  for (const { absolute, destination, info } of moves) {
    const current = lstatSync(absolute, options);
    if (!current || sourceIdentity(current) !== sourceIdentity(info))
      throw new HttpError(
        409,
        `${basename(absolute)} changed. Choose the file again.`,
      );
    const taken = lstatSync(destination, options);
    if (taken && (taken.dev !== info.dev || taken.ino !== info.ino))
      throw new HttpError(
        409,
        `${basename(destination)} already exists in this folder. Choose another name.`,
      );
  }
  const moved: Move[] = [];
  try {
    for (const move of moves) {
      if (move.absolute === move.destination) continue;
      renameSync(move.absolute, move.destination);
      moved.push(move);
    }
    writeSources?.();
  } catch (error) {
    const failures: unknown[] = [];
    for (const { absolute, destination } of moved.reverse()) {
      try {
        renameSync(destination, absolute);
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Could not roll back the media move.",
      );
    throw error;
  }
}

/** A valid recording name may already use the space needed for the .json suffix. */
async function beatFile(project: Project, media: string) {
  const path = beatFilePath(media);
  try {
    const absolute = await projectWritePath(project, path, {
      allowMissing: true,
    });
    return { path, absolute, info: await entryAt(absolute) };
  } catch (error) {
    if (!isNameTooLong(error)) throw error;
  }
}

/** Renames a file in its folder and points every source reference at the new name. */
export async function renameMedia(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof MediaRenameSchema>,
  who?: HistoryWho,
) {
  const file = await mediaFile(project, input.path);
  if (extname(input.name).toLowerCase() !== extname(file.name).toLowerCase())
    throw new HttpError(
      400,
      `Keep the ${extname(file.name)} extension. Renaming does not convert the file.`,
    );
  const path = posix.join(posix.dirname(file.path), input.name);
  if (path === file.path) return { path, sources: [], historyId: undefined };
  if (mediaPathPattern(path))
    throw new HttpError(
      400,
      `That name would prevent export. ${MEDIA_PATTERN_HINT}`,
    );
  const found = await projectWritePath(project, path, {
    allowMissing: true,
    sourceOnly: false,
  });
  // A disk that ignores letter case answers for the new name with the file being renamed.
  const taken = await entryAt(found);
  const recased =
    input.name.toLowerCase() === file.name.toLowerCase() &&
    isSameFile(file.info, taken);
  const absolute = recased ? join(dirname(file.absolute), input.name) : found;
  const exportPath = freezeExportPath(path);
  const exportAbsolute = !exportPath
    ? undefined
    : recased && file.companion
      ? join(dirname(file.companion.absolute), posix.basename(exportPath))
      : await projectStatePath(project, exportPath, true);
  if (
    !recased &&
    (taken || (exportAbsolute && (await entryAt(exportAbsolute))))
  )
    throw new HttpError(
      409,
      `${input.name} already exists in this folder. Choose another name.`,
    );
  const historyPaths = new Set<string>();
  const { value, entry } = await store.mutateWithEntry(
    project,
    `Rename ${file.name} to ${input.name}`,
    async () => {
      const renamed = posix.join(posix.dirname(file.canonical), input.name);
      const names = new Map([[file.canonical, renamed]]);
      const moves: Move[] = [{ ...file, destination: absolute }];
      if (file.companion && exportPath && exportAbsolute) {
        names.set(file.companion.path, exportPath);
        moves.push({ ...file.companion, destination: exportAbsolute });
      }
      const beats = await beatFile(project, file.canonical);
      const target = await beatFile(project, renamed);
      const sameBeats = recased && isSameFile(beats?.info, target?.info);
      if (target?.info && !sameBeats)
        throw new HttpError(
          409,
          `Beats are already saved for ${input.name}. Choose another name.`,
        );
      if (beats?.info) {
        if (!target || !canSaveBeats(renamed))
          throw new HttpError(400, BEAT_NAME_HINT);
        names.set(beats.path, target.path);
        moves.push({
          absolute: beats.absolute,
          info: beats.info,
          destination: sameBeats
            ? join(dirname(beats.absolute), posix.basename(target.path))
            : target.absolute,
        });
      }
      const edits = await referenceEdits(
        project,
        names,
        exportPath !== undefined,
      );
      moveFiles(moves, () => store.writeFiles(project, edits));
      // Only successful moves belong to this edit. A competing file might
      // appear during the scan and must stay in the other editor's history.
      for (const [from, to] of names) {
        historyPaths.add(from);
        historyPaths.add(to);
      }
      await moveSourceMarks(project, file.path, path);
      return { path, sources: edits.map((edit) => edit.sourceFile) };
    },
    who,
    { moves: historyPaths, category: moveCategory(file.path) },
  );
  return { ...value, ...(entry && { historyId: entry.id }) };
}

/**
 * Moves a Media item to where clips look for a missing file, so every reference finds it again.
 * The missing file's name stays. Only a different extension changes it, and the references follow.
 */
export async function relinkMedia(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof MediaRelinkSchema>,
  who?: HistoryWho,
) {
  const missing = posix.normalize(input.missing.replaceAll("\\", "/"));
  const file = await mediaFile(project, input.path);
  // A file imported under the missing name is already in its place.
  if (file.path === missing)
    return { path: missing, sources: [], historyId: undefined };
  const wanted = isMediaItem(missing) && mediaKind(missing);
  if (!wanted || inFreezeAssets(missing) || inFreezeAssets(file.path))
    throw new HttpError(400, "Choose a missing video, audio, or image file.");
  const name = posix.basename(missing);
  const kindName = {
    video: "a video",
    audio: "an audio file",
    image: "an image",
  }[wanted.kind];
  if (mediaKind(file.path)?.kind !== wanted.kind)
    throw new HttpError(
      400,
      `${name} was ${kindName}. Choose ${kindName} to take its place.`,
    );
  const missingFile = await projectWritePath(project, missing, {
    allowMissing: true,
    sourceOnly: false,
  });
  if (await entryAt(missingFile))
    throw new HttpError(409, `${name} is not missing.`);
  const extension = extname(name);
  const path =
    extension.toLowerCase() === extname(file.name).toLowerCase()
      ? missing
      : missing.slice(0, -extension.length) + extname(file.name);
  const absolute = await projectWritePath(project, path, {
    allowMissing: true,
    sourceOnly: false,
  });
  if (path !== missing && path !== file.path && (await entryAt(absolute)))
    throw new HttpError(
      409,
      `${posix.basename(path)} already exists beside ${name}. Rename it first.`,
    );
  // A different extension can leave the replacement in place. Only its references change.
  const moves = absolute === file.absolute ? undefined : new Set<string>();
  const { value, entry } = await store.mutateWithEntry(
    project,
    `Relink ${name}`,
    async () => {
      // Clips that already play the picked file follow it to its new place.
      const names = new Map(
        [missing, file.canonical]
          .filter((from) => from !== path)
          .map((from) => [from, path]),
      );
      const edits = await referenceEdits(project, names, false, missing);
      await mkdirWithinProjectAsync(project.path, dirname(absolute));
      if (path !== missing && lstatSync(missingFile, { throwIfNoEntry: false }))
        throw new HttpError(409, `${name} is not missing.`);
      moveFiles([{ ...file, destination: absolute }], () =>
        store.writeFiles(project, edits),
      );
      moves?.add(file.canonical);
      moves?.add(path);
      return { path, sources: edits.map((edit) => edit.sourceFile) };
    },
    who,
    moves && { moves, category: "media" },
  );
  return { ...value, ...(entry && { historyId: entry.id }) };
}

/**
 * Moves a file into the project's trash in one history step, including its export PNG.
 */
export async function removeMedia(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof MediaRemoveSchema>,
  who?: HistoryWho,
) {
  const file = await mediaFile(project, input.path);
  const historyPaths = new Set<string>();
  const { value, entry } = await store.mutateWithEntry(
    project,
    mediaRemoveLabel(file.path),
    async () => {
      for (let copy = 1; ; copy++) {
        const trash = mediaTrashPath(file.path, copy);
        const absolute = await projectWritePath(project, trash, {
          allowMissing: true,
          sourceOnly: false,
        });
        if (await entryAt(absolute)) continue;
        const moves: Move[] = [{ ...file, destination: absolute }];
        if (file.companion) {
          const destination = await projectWritePath(
            project,
            mediaTrashPath(file.companion.path, copy),
            {
              allowMissing: true,
              sourceOnly: false,
            },
          );
          if (await entryAt(destination)) continue;
          moves.push({ ...file.companion, destination });
        }
        for (const { destination } of moves)
          await mkdirWithinProjectAsync(project.path, dirname(destination));
        moveFiles(moves);
        historyPaths.add(file.canonical);
        historyPaths.add(trash);
        if (file.companion) {
          historyPaths.add(file.companion.path);
          historyPaths.add(mediaTrashPath(file.companion.path, copy));
        }
        return { path: file.path, trash };
      }
    },
    who,
    { moves: historyPaths, category: moveCategory(file.path) },
  );
  return { ...value, ...(entry && { historyId: entry.id }) };
}

/** The files Remove has kept. A `trash` that is a link belongs to something else. */
async function trashedFiles(project: Pick<Project, "path">) {
  const trash = await projectStatePath(project, MEDIA_TRASH).catch(
    (error: unknown) => {
      if (!unavailableProjectFile(error)) throw error;
    },
  );
  if (!trash) return { files: [] };
  const entries = await readdir(trash, {
    recursive: true,
    withFileTypes: true,
  });
  return {
    trash,
    files: entries.flatMap((entry) =>
      entry.isDirectory() ? [] : [join(entry.parentPath, entry.name)],
    ),
  };
}

export async function trashSize(project: Project): Promise<MediaTrash> {
  const { files } = await trashedFiles(project);
  const sizes = await Promise.all(
    files.map(async (file) => (await lstat(file)).size),
  );
  return {
    files: files.length,
    bytes: sizes.reduce((total, size) => total + size, 0),
  };
}

/** Deletes the trash. Undo then passes over the removals it can no longer take back. */
export async function emptyTrash(store: ProjectStore, project: Project) {
  const paths = new Set<string>();
  const { entry } = await store.mutateWithEntry(
    project,
    "Empty trash",
    async (project) => {
      const { trash, files } = await trashedFiles(project);
      if (!trash) return;
      for (const file of files) {
        const path = `${MEDIA_TRASH}/${relative(trash, file).split(sep).join("/")}`;
        if (isHistoryPath(path)) paths.add(path);
      }
      await rm(trash, { recursive: true });
    },
    undefined,
    { moves: paths, category: "media", step: false },
  );
  await store.serializeMutation(project, async () => {
    const history = await store.historyIfAvailable(project);
    if (!history) return;
    const entries = history.list();
    const removals = entries.filter(({ files }) =>
      files.some(
        ({ path, before, after }) =>
          before === null && after !== null && paths.has(path),
      ),
    );
    await recordHistorySkips(
      project,
      await readHistorySkips(project),
      [...removals, ...(entry ? [entry] : [])].map(({ id }) => id),
      entries,
    );
  });
}
