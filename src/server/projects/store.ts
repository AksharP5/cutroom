import { historyCache } from "../history/historyCache";
import { followFolder, movedFrom } from "../history/historyId";
import {
  guardedPublication,
  matchesProjectFolder,
  pinProjectFolder,
} from "../history/projectFolder";
import {
  HistoryClosedError,
  openProjectHistory,
  readProjectHistory,
  type HistoryWrite,
} from "../history/projectHistory";
import { fpsToFfmpegArg } from "@hyperframes/core";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { isUtf8 } from "node:buffer";
import { readFileSync, statSync, type Stats } from "node:fs";
import { projectEditedAt } from "./edited";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { ownerWho } from "./historyActor";
import {
  copyFile,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import {
  affectsProjectSignature,
  applyFileMutations,
  fileContentVersion,
} from "@hyperframes/studio-server";
import type { FileMutationInput } from "@hyperframes/studio-server";
import { HistoryLogReadError } from "../history/historyLog";
import type { HistoryEntry, HistoryWho } from "../history/historyLog";
import { z } from "zod";
import {
  CreateProjectSchema,
  ProjectDocumentSchema,
  ProjectNameSchema,
  ProjectSchema,
  emptyProjectDocument,
  PROJECT_DOCUMENT_PATH,
} from "../../shared/project";
import type {
  CreateProjectInput,
  Project,
  ProjectDocument,
} from "../../shared/project";
import { writeFileAtomically } from "../atomicWrite";
import { HttpError } from "../../shared/errors";
import { PROJECT_FONT } from "../../shared/fonts";
import { guardFreezeHistory } from "./freezeHistory";
import { rememberTimelineWrite } from "../timeline/watch";
import { guardSceneRemoval } from "./historyDependencies";
import {
  isMissing,
  projectPath,
  projectWritePath,
  unavailableProjectFile,
} from "./path";

export const HISTORY_UNAVAILABLE =
  "Undo is unavailable because Cutroom could not read the project history log.";

export { isMissing, projectPath } from "./path";

const RegistrySchema = z.object({
  schemaVersion: z.literal(1),
  projects: z.array(ProjectSchema),
});

/** cutroom.json cannot be read. Project history can still restore it. */
export class ProjectDocumentError extends HttpError {
  constructor(detail: string) {
    super(
      422,
      `cutroom.json ${detail}. Restore it from project history before editing.`,
    );
  }
}

export class ProjectFolderChangedError extends HttpError {
  constructor() {
    super(
      409,
      "The project folder changed. Reopen the project before editing.",
    );
  }
}

export async function readSource(
  project: Pick<Project, "path">,
  path = "index.html",
) {
  const absolute = await projectPath(project, path);
  const info = await stat(absolute);
  if (!info.isFile() || info.size > 10 * 1024 * 1024)
    throw new HttpError(422, "Choose a text file smaller than 10 MB.");
  const content = await readFile(absolute, "utf8");
  if (content.includes("\0"))
    throw new HttpError(422, "This file is not text.");
  return { path, content, version: fileContentVersion(content) };
}

/** Reading a file that is not UTF-8 replaces its other letters, so writing that text back would lose them. */
export function requireUtf8(path: string, absolute: string, content?: string) {
  if (content !== undefined && !content.includes("\uFFFD")) return;
  if (isUtf8(readFileSync(absolute))) return;
  throw new HttpError(
    422,
    `${path} is not saved as UTF-8, so editing it here would damage its accented letters. Save it as UTF-8 in a text editor, then try again.`,
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Open-licence fonts every new project carries and declares, so a title's Font menu has real
 * choices and export finds the same faces. Each file sits beside its licence in `assets/fonts`.
 */
const PROJECT_FONTS = [
  {
    family: PROJECT_FONT,
    file: "InstrumentSans-var.woff2",
    source: new URL(
      "../../client/fonts/InstrumentSans-var.woff2",
      import.meta.url,
    ),
    license: "INSTRUMENT-SANS.txt",
    axes: "font-weight: 400 700;\n  font-stretch: 75% 100%;",
  },
  {
    family: "Oswald",
    file: "Oswald-var.woff2",
    source: new URL("fonts/Oswald-var.woff2", import.meta.url),
    license: "OSWALD.txt",
    axes: "font-weight: 200 700;",
  },
  {
    family: "Fraunces",
    file: "Fraunces-var.woff2",
    source: new URL("fonts/Fraunces-var.woff2", import.meta.url),
    license: "FRAUNCES.txt",
    axes: "font-weight: 100 900;",
  },
  {
    family: "Martian Mono",
    file: "MartianMono-var.woff2",
    source: new URL("fonts/MartianMono-var.woff2", import.meta.url),
    license: "MARTIAN-MONO.txt",
    axes: "font-weight: 100 800;\n  font-stretch: 75% 112.5%;",
  },
] as const;

type PageFormat = Pick<
  z.infer<typeof CreateProjectSchema>,
  "name" | "width" | "height" | "fps" | "duration"
>;

/** The stylesheet a fresh timeline carries, including the bundled fonts. */
const timelineCss = (background: string) => `${PROJECT_FONTS.map(
  (font) => `@font-face {
  font-family: "${font.family}";
  src: url("assets/fonts/${font.file}") format("woff2");
  ${font.axes}
  font-style: normal;
  font-display: block;
}
`,
).join("")}* { box-sizing: border-box; }
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
body { color: #ededed; background: ${background}; font-family: "${PROJECT_FONT}", system-ui, sans-serif; }
.stage { position: relative; width: 100%; height: 100%; overflow: hidden; }
`;

/** A new project starts on a black frame, so nothing is lit before footage arrives. */
export const starterTimelineCss = timelineCss("#000");
/** Every stylesheet a new project has started with: a project made before a change is still unedited. */
export const starterTimelineCssVersions = [
  starterTimelineCss,
  timelineCss("#111111"),
];

/** A timeline page with the project's fonts and styles, holding `clips`: empty for a new timeline or project. */
export function timelinePage(input: PageFormat, clips = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><title>${escapeHtml(input.name)}</title>
<script src="assets/vendor/gsap.min.js"></script>
<style>
${starterTimelineCss}</style></head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${input.width}" data-height="${input.height}" data-fps="${fpsToFfmpegArg(input.fps)}" data-duration="${input.duration}" class="stage">
${clips}</main></body></html>\n`;
}

/** A project folder's name stem, from its display name. */
export const projectSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "project";

/** Start at the folder names. When they match, use the nearest parents that tell them apart. */
function projectFolders(projects: readonly Project[]) {
  const groups = new Map<string, Project[]>();
  for (const project of projects) {
    const group = groups.get(project.name);
    if (group) group.push(project);
    else groups.set(project.name, [project]);
  }
  const folders = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const paths = group.map(({ path, name, id }) => {
      const parts = path.split(sep);
      const suffix = id.slice(0, 8);
      if (parts.at(-1) === `${projectSlug(name)}-${suffix}`)
        parts[parts.length - 1] = suffix;
      return parts;
    });
    while (
      paths.every(
        (parts) => parts.length > 1 && parts.at(-1) === paths[0]!.at(-1),
      )
    )
      for (const parts of paths) parts.pop();
    let depth = 1;
    let labels = paths.map((parts) => parts.at(-1)!);
    while (
      new Set(labels).size < group.length &&
      paths.some((parts) => parts.length > depth)
    ) {
      depth++;
      labels = paths.map((parts) => parts.slice(-depth).join(sep));
    }
    group.forEach((project, index) =>
      folders.set(project.id, labels[index] || project.path),
    );
  }
  return folders;
}

type EditReceipt = { id?: string; warnings: string[] };
const editReceipt = new AsyncLocalStorage<EditReceipt>();

/** Collects the history entry and bookkeeping warnings for this request's saved edits. */
export async function trackEditReceipt(run: () => Promise<void>) {
  const receipt: EditReceipt = { warnings: [] };
  await editReceipt.run(receipt, run);
  return receipt;
}

export function reportEditWarning(warning: string, error: unknown) {
  console.warn(warning, error instanceof Error ? error.message : String(error));
  editReceipt.getStore()?.warnings.push(warning);
}

export async function createProjectStore(options: {
  dataDir: string;
  projectsDir?: string;
}) {
  const dataDir = resolve(options.dataDir);
  const projectsDir = resolve(options.projectsDir ?? join(dataDir, "projects"));
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  const registryPath = join(dataDir, "projects.json");
  const historyRoot = join(dataDir, "history");
  let projects: Project[] = await readFile(registryPath, "utf8")
    .then((raw) => RegistrySchema.parse(JSON.parse(raw)).projects)
    .catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
  const histories = historyCache((projectDir) =>
    openProjectHistory({
      projectDir,
      historyRoot,
      undoScope: "everyone",
      onError: (error) =>
        console.warn(
          "Cutroom history:",
          error instanceof Error ? error.message : String(error),
        ),
      beforeReplay: async (changes, readBlob, context) => {
        await guardFreezeHistory(
          { path: projectDir },
          changes,
          readBlob,
          context,
        );
        if (context.replay)
          await guardSceneRemoval({ path: projectDir }, changes, readBlob);
      },
      // A moved folder or a deleted .hyperframes/history-id looks like a gone project.
      // Undo history is removed on request, never on a timer.
      pruneGoneProjectsBudgetMs: 0,
    }),
  );
  const documentReads = new WeakMap<ProjectDocument, string | null>();
  // Readers may change the document they get, so each gets its own copy of the validated one. The
  // copies share each transcript's words, which are replaced whole and never changed in place.
  type Validated = { raw: string; value: ProjectDocument };
  const documents = new Map<string, Validated>();
  const queues = new Map<string, Promise<unknown>>();
  const operations = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  const track = <T>(change: () => Promise<T>): Promise<T> => {
    if (closing)
      return Promise.reject(
        new HttpError(503, "The project store is shutting down."),
      );
    const pending = change();
    operations.add(pending);
    void pending.then(
      () => operations.delete(pending),
      () => operations.delete(pending),
    );
    return pending;
  };
  let registryQueue: Promise<unknown> = Promise.resolve();
  // The check for an existing folder and its registration must be one operation.
  // Keep the last saved list readable while the next one is being written.
  const editRegistry = <T>(change: () => Promise<T>) => {
    const pending = registryQueue.then(change);
    registryQueue = pending.catch(() => undefined);
    return pending;
  };
  const saveRegistry = async (next: Project[]) => {
    await writeFileAtomically(
      registryPath,
      `${JSON.stringify({ schemaVersion: 1, projects: next }, null, 2)}\n`,
      0o600,
    );
    projects = next;
  };
  const registryListeners = new Set<(project: Project | null) => void>();
  let folders = projectFolders(projects);
  const notifyRegistry = (changed: Project | null) => {
    folders = projectFolders(projects);
    for (const listener of registryListeners) listener(changed);
  };
  const saveProject = async (project: Project) => {
    const index = projects.findIndex((item) => item.id === project.id);
    const previous = projects[index];
    await saveRegistry(
      index < 0 ? [...projects, project] : projects.with(index, project),
    );
    if (previous?.name !== project.name || previous.path !== project.path)
      notifyRegistry(project);
    return project;
  };
  const find = (id: string) => {
    const project = projects.find((item) => item.id === id);
    if (!project) throw new HttpError(404, "Project not found.");
    return project;
  };
  const requireFolder = async (path: string) => {
    const folder = await stat(path).catch((error: unknown) => {
      if (unavailableProjectFile(error)) return null;
      throw new HttpError(
        500,
        `The project folder could not be opened. ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (!folder?.isDirectory())
      throw new HttpError(404, "The project folder was not found.");
    return folder;
  };
  // A request can wait in several queues. A later lookup at the same path must not
  // replace the folder identity that the waiting request saw.
  const folderReads = new WeakMap<Project, Stats>();
  const get = async (id: string) => {
    const project = { ...find(id) };
    folderReads.set(project, await requireFolder(project.path));
    return project;
  };
  const assertCurrentFolder = (project: Project) => {
    const folder = folderReads.get(project);
    if (
      find(project.id).path !== project.path ||
      (folder && !matchesProjectFolder(project.path, folder))
    )
      throw new ProjectFolderChangedError();
  };
  /** An existing folder that can be a project, by its real path. */
  const compositionFolder = async (input: string) => {
    if (!isAbsolute(input))
      throw new HttpError(400, "Choose an absolute project folder path.");
    const path = await realpath(input).catch(() => {
      throw new HttpError(404, "The project folder does not exist.");
    });
    const info = await stat(join(path, "index.html")).catch(() => null);
    if (!info?.isFile())
      throw new HttpError(
        422,
        "This folder needs an index.html HyperFrames composition.",
      );
    return path;
  };
  const folderGone = (path: string) =>
    requireFolder(path).then(() => false, unavailableProjectFile);
  const registeredAt = async (path: string) => {
    const exact = projects.find((item) => item.path === path);
    if (exact) return exact;
    // Older projects created under a linked directory kept the link in their path.
    // Only check a matching project folder on disk. Imports already use real paths.
    const folder = basename(path);
    const previous = projects.find(
      (item) =>
        folder.endsWith(`-${item.id.slice(0, 8)}`) &&
        basename(item.path) === folder,
    );
    if (!previous || (await folderGone(previous.path))) return;
    if ((await realpath(previous.path)) === path) return previous;
  };
  /** Points a project whose folder is gone at the folder's new place, keeping its id and so its chats. */
  const relocate = async (project: Project, path: string) => {
    const from = project.path;
    const opened = histories.peek(from);
    histories.forget(from);
    documents.delete(from);
    await opened?.then((history) => history?.close()).catch(() => {});
    const moved = await followFolder(from, path, historyRoot, () =>
      saveProject({ ...project, path }),
    );
    if (!moved)
      throw new HttpError(
        409,
        `That folder is another project, not "${project.name}". Use Open folder to open it.`,
      );
    return moved;
  };
  const historyForDir = (dir: string) =>
    histories.get(dir).catch(async (error: unknown) => {
      // A folder can move between project lookup and opening its history.
      if (error instanceof HistoryClosedError || unavailableProjectFile(error))
        await requireFolder(dir);
      if (!(error instanceof HistoryLogReadError)) throw error;
      console.warn("Cutroom history:", error.message);
      return null;
    });
  const historyIfAvailable = (project: Project) => historyForDir(project.path);
  const history = async (project: Project) => {
    const opened = await historyIfAvailable(project);
    assertCurrentFolder(project);
    if (!opened) throw new HttpError(503, HISTORY_UNAVAILABLE);
    return opened;
  };
  const serializeMutation = <T>(project: Project, change: () => Promise<T>) =>
    track(async () => {
      const previous = queues.get(project.path) ?? Promise.resolve();
      const pending = previous
        .catch(() => undefined)
        .then(() => {
          assertCurrentFolder(project);
          return change();
        });
      queues.set(project.path, pending);
      try {
        return await pending;
      } finally {
        if (queues.get(project.path) === pending) queues.delete(project.path);
      }
    });
  const ownWrites = new AsyncLocalStorage<{
    root: string;
    directory: string;
    check: () => void;
    changes: Map<string, HistoryWrite[]>;
  }>();
  const recordedHash = (content: string | Uint8Array) =>
    createHash("sha256").update(content).digest("hex");
  const captureWrite = (
    absolute: string,
    before: string | null,
    content: string | Uint8Array,
  ) => {
    const scope = ownWrites.getStore();
    if (!scope) return;
    const pinned =
      process.platform === "linux" &&
      absolute.startsWith(scope.directory + sep);
    const path = relative(pinned ? scope.directory : scope.root, absolute)
      .split(sep)
      .join("/");
    const changes = scope.changes.get(path) ?? [];
    changes.push({
      before,
      after: recordedHash(content),
      content:
        pinned &&
        typeof content === "string" &&
        (before !== null || affectsProjectSignature(scope.directory, absolute))
          ? content
          : undefined,
    });
    scope.changes.set(path, changes);
  };
  const captureHistoryCreation = (
    absolute: string,
    content: string | Uint8Array,
  ) => captureWrite(absolute, null, content);
  /**
   * Writes a new file at the first of `paths` nobody has, never over an existing one, as part of
   * the running mutation's history entry. Null when every path is taken.
   */
  const createFile = async (
    project: Project,
    paths: Iterable<string>,
    content: (path: string) => string,
  ) => {
    for (const path of paths) {
      const absolute = await projectWritePath(project, path, {
        allowMissing: true,
      });
      ownWrites.getStore()?.check();
      await mkdirWithinProjectAsync(project.path, dirname(absolute));
      const text = content(path);
      ownWrites.getStore()?.check();
      const written = await writeFile(absolute, text, { flag: "wx" }).then(
        () => true,
        (error: unknown) => {
          if (!(error instanceof Error && "code" in error)) throw error;
          if (error.code === "EEXIST") return false;
          if (error.code === "ENAMETOOLONG")
            throw new HttpError(400, "That name is too long for a file.");
          throw error;
        },
      );
      if (!written) continue;
      captureHistoryCreation(absolute, text);
      return path;
    }
    return null;
  };
  const mutateWithEntry = async <T>(
    project: Project,
    label: string,
    change: (project: Project) => Promise<T>,
    who: HistoryWho = ownerWho,
    options?: {
      moves?: ReadonlySet<string>;
      category?: HistoryEntry["category"];
      /** The entry's label once the change is done, when what it did changes how it reads. */
      relabel?: () => string;
      /** False for a change Undo cannot take back, so the editor never offers it next. */
      step?: false;
    },
  ) => {
    const folder = pinProjectFolder(project.path);
    return serializeMutation(project, async () => {
      if (!folder.current()) throw new ProjectFolderChangedError();
      const ledger = await historyIfAvailable(project);
      const scope: NonNullable<ReturnType<typeof ownWrites.getStore>> = {
        root: await realpath(project.path),
        directory: folder.path,
        check: () => {
          if (!folder.current() || ledger?.replacedAtPath())
            throw new ProjectFolderChangedError();
        },
        changes: new Map(),
      };
      let finished = false;
      const window = await ledger?.beginWindow(who, label, {
        idleMs: Infinity,
        writes: scope.changes,
        accepts: (path, before, after) => {
          if (options?.moves?.has(path)) return true;
          const changes = scope.changes.get(path);
          if (!changes) return false;
          for (let index = changes.length - 1; index >= 0; index--) {
            const written = changes[index]!;
            if (written.after !== after) continue;
            if (written.before === before) return true;
            after = written.before;
          }
          return false;
        },
        category: options?.category,
        incomplete: (recorded) => {
          if (!finished && !recorded.size) return false;
          for (const [path, changes] of scope.changes) {
            // A moved file rewritten in place starts from nothing at its new path.
            if (options?.moves?.has(path)) continue;
            const before = changes[0]?.before;
            const after = changes.at(-1)?.after;
            if (before === after) continue;
            const file = recorded.get(path);
            if (!file || file.before !== before || file.after !== after)
              return true;
          }
          return (
            !!options?.moves &&
            [...options.moves].some((path) => !recorded.has(path))
          );
        },
      });
      let value: T;
      let entry: HistoryEntry | null;
      try {
        scope.check();
        value = await ownWrites.run(scope, change, {
          ...project,
          path: folder.path,
        });
        finished = true;
        if (options?.relabel) window?.relabel(options.relabel());
      } finally {
        entry = !window
          ? null
          : await window.close().catch((error: unknown) => {
              if (ledger?.replacedAtPath()) return null;
              const recorded = ledger
                ?.list()
                .find(({ id }) => id === window.id);
              if (finished) {
                reportEditWarning(
                  recorded
                    ? "Saved, but Cutroom could not finish maintaining Undo history."
                    : "Saved, but this edit could not be recorded in Undo history.",
                  error,
                );
              } else {
                console.warn(
                  "Cutroom could not close the edit's history window:",
                  error,
                );
              }
              return recorded ?? null;
            });
      }
      scope.check();
      const updatedAt = new Date().toISOString();
      await editRegistry(() =>
        saveProject({ ...find(project.id), updatedAt }),
      ).catch((error: unknown) =>
        console.warn(
          "Cutroom could not update the project registry after saving an edit:",
          error instanceof Error ? error.message : String(error),
        ),
      );
      return { value, entry };
    })
      .finally(folder.close)
      .then((result) => {
        const committed = editReceipt.getStore();
        // Ordinary Undo skips imports, so they never become the editor's next target.
        if (
          committed &&
          result.entry &&
          result.entry.category !== "import" &&
          options?.step !== false
        )
          committed.id = result.entry.id;
        return result;
      });
  };
  const mutate = <T>(
    project: Project,
    label: string,
    change: () => Promise<T>,
    who?: HistoryWho,
  ) => mutateWithEntry(project, label, change, who).then(({ value }) => value);
  const document = async (project: Project): Promise<ProjectDocument> => {
    const raw = await readFile(
      await projectWritePath(project, PROJECT_DOCUMENT_PATH, {
        allowMissing: true,
      }),
      "utf8",
    ).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    const previous = documents.get(project.path);
    documents.delete(project.path);
    if (raw === null) {
      const value = emptyProjectDocument();
      documentReads.set(value, null);
      return value;
    }
    if (previous?.raw === raw) {
      documents.set(project.path, previous);
      return copyDocument(previous);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ProjectDocumentError("is not valid JSON");
    }
    const parsed = ProjectDocumentSchema.safeParse(json);
    if (!parsed.success) {
      const { path, message } = parsed.error.issues[0]!;
      throw new ProjectDocumentError(
        `is invalid at ${z.core.toDotPath(path) || "its top level"} (${message})`,
      );
    }
    const known = new Map(
      previous?.value.transcripts.map(({ id, words }) => [id, words]),
    );
    for (const transcript of parsed.data.transcripts) {
      const words = known.get(transcript.id);
      if (Bun.deepEquals(words, transcript.words)) transcript.words = words!;
    }
    // Keep the latest document even for a very long recording. Bound the others by
    // both project count and serialized size so a shelf of large scripts can age out.
    let characters = raw.length;
    for (const entry of documents.values()) characters += entry.raw.length;
    for (const [path, entry] of documents) {
      if (documents.size < 8 && characters <= 16 * 1024 * 1024) break;
      documents.delete(path);
      characters -= entry.raw.length;
    }
    const validated = { raw, value: parsed.data };
    documents.set(project.path, validated);
    return copyDocument(validated);
  };
  const copyDocument = ({ raw, value }: Validated) => {
    const { transcripts, ...rest } = value;
    const copy: ProjectDocument = {
      ...structuredClone(rest),
      transcripts: transcripts.map(({ words, ...transcript }) => ({
        ...structuredClone(transcript),
        words,
      })),
    };
    documentReads.set(copy, raw);
    return copy;
  };
  const documentMutation = async (
    project: Project,
    value: ProjectDocument,
  ): Promise<FileMutationInput> => {
    const absolute = await projectWritePath(project, PROJECT_DOCUMENT_PATH, {
      allowMissing: true,
    });
    let before = documentReads.get(value);
    if (before === undefined)
      throw new Error("Read the project document before changing it.");
    if (before === null) {
      before = `${JSON.stringify(emptyProjectDocument(), null, 2)}\n`;
      await writeFile(absolute, before, { flag: "wx" }).catch(
        (error: unknown) => {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "EEXIST"
          )
            throw new HttpError(
              409,
              "Project metadata changed outside the editor. Refresh before saving.",
            );
          throw error;
        },
      );
      captureHistoryCreation(absolute, before);
    }
    return {
      sourceFile: PROJECT_DOCUMENT_PATH,
      absPath: absolute,
      before,
      after: `${JSON.stringify(value, null, 2)}\n`,
      expectedVersion: fileContentVersion(before),
    };
  };
  const writeFiles = (
    project: Project,
    mutations: FileMutationInput[],
    origin?: string,
  ) => {
    try {
      const capture = ownWrites.getStore();
      capture?.check();
      const directory = capture?.directory ?? project.path;
      const files =
        capture && project.path !== directory
          ? mutations.map((mutation) => {
              const path = relative(capture.root, mutation.absPath);
              if (
                isAbsolute(path) ||
                path === ".." ||
                path.startsWith(`..${sep}`)
              )
                throw new HttpError(403, "That path is outside the project.");
              return { ...mutation, absPath: join(directory, path) };
            })
          : mutations;
      for (const { sourceFile, absPath, before, after } of files)
        if (after !== before) requireUtf8(sourceFile, absPath, before);
      const applied = applyFileMutations(
        directory,
        files,
        undefined,
        capture && process.platform !== "linux"
          ? (path, content) => {
              capture.check();
              replaceFileAtomically(
                path,
                content,
                statSync(path).mode,
                guardedPublication(capture.check),
              );
            }
          : undefined,
      );
      for (const [index, file] of applied.entries()) {
        if (!file.changed) continue;
        const { absPath } = files[index]!;
        const notified =
          capture && process.platform === "linux"
            ? join(capture.root, relative(directory, absPath))
            : absPath;
        rememberTimelineWrite(notified, () => file.version, origin);
        if (capture)
          captureWrite(absPath, recordedHash(file.before), file.after);
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "file changed since the timeline was read"
      )
        throw new HttpError(
          409,
          "Project files changed outside the editor. Refresh before saving.",
        );
      throw error;
    }
  };
  const writeDocument = async (
    project: Project,
    value: ProjectDocument,
    additional: FileMutationInput[] = [],
    origin?: string,
  ) => {
    ProjectDocumentSchema.parse(value);
    const mutation = await documentMutation(project, value);
    writeFiles(project, [...additional, mutation], origin);
    documentReads.set(value, mutation.after);
  };
  return {
    dataDir,
    projectsDir,
    /** Registry snapshot without reading project files for Home's edit dates. */
    registered: () => projects.map((project) => ({ ...project })),
    folderHint: (id: string) => folders.get(id),
    /** A project joined or changed on Home, or one left the list. */
    subscribeRegistry(listener: (project: Project | null) => void) {
      registryListeners.add(listener);
      return () => registryListeners.delete(listener);
    },
    list: async () => {
      const current = await Promise.all(
        projects.map(async (project) => ({
          ...project,
          folderHint: folders.get(project.id),
          // One folder that cannot be read leaves the rest of the list whole.
          updatedAt: await projectEditedAt(project).catch((error: unknown) => {
            console.warn(
              `Cutroom could not read when "${project.name}" was last edited:`,
              error instanceof Error ? error.message : String(error),
            );
            return project.updatedAt;
          }),
        })),
      );
      return current.sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) ||
          b.createdAt.localeCompare(a.createdAt),
      );
    },
    get,
    assertCurrentFolder,
    history,
    historyIfAvailable,
    readHistory: (project: Project) => {
      try {
        return readProjectHistory({
          projectDir: project.path,
          historyRoot,
        });
      } catch (error) {
        if (!(error instanceof HistoryLogReadError)) throw error;
        return null;
      }
    },
    historyForDir,
    mutate,
    mutateWithEntry,
    captureHistoryCreation,
    createFile,
    track,
    serializeMutation,
    document,
    writeDocument,
    writeFiles,
    async create(raw: CreateProjectInput) {
      return track(async () => {
        const input = CreateProjectSchema.parse(raw);
        const id = randomUUID();
        const path = join(
          await realpath(projectsDir),
          `${projectSlug(input.name)}-${id.slice(0, 8)}`,
        );
        await mkdir(path);
        const fonts = join(path, "assets", "fonts");
        await mkdir(fonts, { recursive: true });
        await Promise.all(
          PROJECT_FONTS.flatMap((font) => [
            copyFile(font.source, join(fonts, font.file)),
            copyFile(
              new URL(`../../../licenses/${font.license}`, import.meta.url),
              join(fonts, font.file.replace("-var.woff2", "-LICENSE.txt")),
            ),
          ]),
        );
        const vendor = join(path, "assets", "vendor");
        await mkdir(vendor);
        // Keep the distribution's license notice with the project, including offline exports.
        await copyFile(
          Bun.resolveSync("gsap/dist/gsap.min.js", import.meta.dir),
          join(vendor, "gsap.min.js"),
        );
        await writeFile(
          join(path, PROJECT_DOCUMENT_PATH),
          `${JSON.stringify(emptyProjectDocument(), null, 2)}\n`,
        );
        const now = new Date().toISOString();
        const project: Project = {
          id,
          name: input.name,
          path,
          createdAt: now,
          updatedAt: now,
        };
        // Once index.html exists, another agent can import the folder.
        return editRegistry(async () => {
          // No declared length: the first clips set it, as they do once every clip is deleted.
          await writeFile(
            join(path, "index.html"),
            timelinePage({ ...input, duration: input.duration ?? 0 }),
          );
          return saveProject(project);
        });
      });
    },
    async importProject(input: { path: string; name?: string }) {
      return track(async () => {
        const path = await compositionFolder(input.path);
        return editRegistry(async () => {
          const existing = await registeredAt(path);
          if (existing) return existing;
          const from = movedFrom(path, historyRoot);
          const moved = projects.find((project) => project.path === from);
          if (moved && (await folderGone(moved.path)))
            return relocate(moved, path);
          const now = new Date().toISOString();
          const project: Project = {
            id: randomUUID(),
            name: input.name ?? basename(path),
            path,
            createdAt: now,
            updatedAt: now,
          };
          return saveProject(project);
        });
      });
    },
    /** Follows a project whose folder is gone to the folder its owner names. */
    async relocate(id: string, folder: string) {
      return track(async () => {
        const path = await compositionFolder(folder);
        return editRegistry(async () => {
          const project = find(id);
          const taken = await registeredAt(path);
          if (taken?.id === id) return project;
          if (!(await folderGone(project.path)))
            throw new HttpError(
              409,
              `"${project.name}" is still at ${project.path}.`,
            );
          if (taken)
            throw new HttpError(
              409,
              taken.name === project.name
                ? `Another project uses this folder. Find “${basename(project.path)}” in its new location.`
                : `This folder belongs to “${taken.name}”. Choose the folder you moved.`,
            );
          return relocate(project, path);
        });
      });
    },
    /** Changes only the display name. The folder, its history and every agent keep their keys. */
    async rename(id: string, name: string) {
      return track(() =>
        editRegistry(() =>
          saveProject({ ...find(id), name: ProjectNameSchema.parse(name) }),
        ),
      );
    },
    /**
     * Takes a project off the list and leaves its folder and history on disk, so importing the
     * folder again brings the history back. `busy` names work that must finish first.
     */
    async remove(id: string, busy: (project: Project) => string | undefined) {
      return track(async () => {
        const project = find(id);
        // Edits already admitted finish first; later ones find no project.
        return serializeMutation(project, () =>
          editRegistry(async () => {
            const current = find(id);
            if (current.path !== project.path)
              throw new ProjectFolderChangedError();
            const reason = busy(current);
            if (reason) throw new HttpError(409, reason);
            await saveRegistry(projects.filter((item) => item.id !== id));
            notifyRegistry(null);
            const opened = histories.peek(current.path);
            histories.forget(current.path);
            documents.delete(current.path);
            await opened?.then((history) => history?.close());
            return current;
          }),
        );
      });
    },
    close() {
      closing ??= (async () => {
        await Promise.allSettled([...operations]);
        await registryQueue;
        await histories.closeAll();
        documents.clear();
      })();
      return closing;
    },
  };
}

export type ProjectStore = Awaited<ReturnType<typeof createProjectStore>>;
