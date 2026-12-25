import { create } from "zustand";
import { z } from "zod";
import { ClipSourcesSchema } from "../../../shared/code";
import { SourceSchema } from "../../../shared/project";
import { ApiError, api, json, subscribeProjectEvents } from "../../api";
import { isTimelinePath } from "../../../shared/sourcePaths";
import { removeFile } from "../../removeFile";
import { showToast } from "../../workspace";
import {
  duplicateTimeline,
  leaveDeleted,
  renameTimeline,
} from "../compositions";

/**
 * The code panel's open file. `content` and `version` are the file as last read or saved, which the
 * buffer is compared with and saves against. `load` changes when the buffer must take the file's
 * text; a save only moves the base under the buffer.
 */
export interface CodeFile {
  path: string;
  content: string;
  version: string;
  load: number;
}

export const useCode = create(() => ({
  projectId: null as string | null,
  file: null as CodeFile | null,
  /** The buffer differs from the file it was loaded from. The editor keeps this current. */
  edited: false,
  saving: false,
  /** The file changed or was deleted (`version: null`) on disk while the buffer held edits. */
  outside: null as
    { version: string; content: string } | { version: null } | null,
  /** A place to show: an offset into the file's text at `version`. */
  reveal: null as { offset: number; version: string; id: number } | null,
}));

const get = useCode.getState;
const set = useCode.setState;
let loads = 0;
let reveals = 0;
/** The buffer's text, once the editor has mounted. Before that the buffer is the file. */
let buffer = () => get().file?.content ?? "";
export const attachBuffer = (read: () => string) => {
  buffer = read;
  return () => {
    if (buffer === read) buffer = () => get().file?.content ?? "";
  };
};

/** Reads, saves and outside refreshes run one at a time, so each sees the last one's version. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(task: () => Promise<T>) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

const notice = (text: string) =>
  showToast(text, null, { tone: "info", transient: true });
const fail = (error: unknown) =>
  showToast(error instanceof Error ? error.message : String(error));

const sourceUrl = (projectId: string, path: string) =>
  `/projects/${encodeURIComponent(projectId)}/source?path=${encodeURIComponent(path)}`;

/** The file as it is on disk, or null once it is gone. */
const readFile = (projectId: string, path: string) =>
  api(sourceUrl(projectId, path), SourceSchema).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  });

/** Follows one project's files; returns the cleanup that forgets it. */
export function startCode(projectId: string) {
  set({
    projectId,
    file: null,
    edited: false,
    saving: false,
    outside: null,
    reveal: null,
  });
  const stop = subscribeProjectEvents(projectId, "message", (event) => {
    const change = z
      .object({ changed: z.string() })
      .safeParse(JSON.parse(String(event.data)));
    if (change.success && change.data.changed === get().file?.path)
      void serial(refresh).catch(fail);
  });
  const stopReconnected = subscribeProjectEvents(
    projectId,
    "reconnected",
    () => void serial(refresh).catch(fail),
  );
  return () => {
    stop();
    stopReconnected();
    if (get().projectId === projectId)
      set({ projectId: null, file: null, edited: false });
  };
}

/** Takes an outside change into a clean buffer, and flags it over an edited one. */
async function refresh() {
  const { projectId, file } = get();
  if (!projectId || !file) return;
  const source = await readFile(projectId, file.path);
  if (get().file?.path !== file.path) return;
  if (!source) {
    if (get().edited) set({ outside: { version: null } });
    else set({ file: null, outside: null });
    return;
  }
  if (source.version === get().file?.version) {
    set({ outside: null });
    return;
  }
  if (!get().edited || buffer() === source.content)
    set({ file: { ...source, load: ++loads }, outside: null });
  else set({ outside: { version: source.version, content: source.content } });
}

/**
 * Opens a project file. Unsaved edits to another file are kept; the person chooses to discard
 * them. Resolves whether `path` is open.
 */
export function openFile(path: string, discard = false): Promise<boolean> {
  return serial(async () => {
    const { projectId, file, edited } = get();
    if (!projectId) return false;
    if (file?.path === path) return true;
    if (file && edited && !discard) {
      showToast(
        `Unsaved changes in ${file.path}.`,
        { label: "Discard", run: () => void openFile(path, true) },
        { tone: "info" },
      );
      return false;
    }
    const source = await api(sourceUrl(projectId, path), SourceSchema);
    if (get().projectId !== projectId) return false;
    set({
      file: { ...source, load: ++loads },
      edited: false,
      outside: null,
      reveal: null,
    });
    return true;
  }).catch((error: unknown) => {
    fail(error);
    return false;
  });
}

/** Creates an empty source file, with any missing folders, as one undo step. Resolves its path, or null when refused. */
export async function createFile(path: string) {
  const { projectId } = get();
  if (!projectId) return null;
  try {
    const created = await api(
      `/projects/${encodeURIComponent(projectId)}/source`,
      SourceSchema,
      json("PUT", { path, content: "", expectedVersion: null }),
    );
    return created.path;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409)
      showToast(`${path} already exists.`);
    else fail(error);
    return null;
  }
}

/** Copies a file beside it as "name copy", then "name copy 2" and on, as one undo step. */
export async function duplicateFile(path: string) {
  const { projectId } = get();
  if (!projectId) return;
  if (isTimelinePath(path)) return duplicateTimeline(projectId, path);
  const dot = path.lastIndexOf(".");
  try {
    const { content } = await api(sourceUrl(projectId, path), SourceSchema);
    for (let copy = 1; copy < 100; copy++) {
      const name = `${path.slice(0, dot)} copy${copy > 1 ? ` ${copy}` : ""}${path.slice(dot)}`;
      const taken = await api(
        `/projects/${encodeURIComponent(projectId)}/source`,
        SourceSchema,
        json("PUT", { path: name, content, expectedVersion: null }),
      ).then(
        () => false,
        (error: unknown) => {
          if (error instanceof ApiError && error.status === 409) return true;
          throw error;
        },
      );
      if (!taken) return;
    }
  } catch (error) {
    fail(error);
  }
}

/**
 * Renames a file in its folder, with every reference to it, as one undo step. The open file stays
 * open with its unsaved edits. Resolves its new path, or null when refused.
 */
export function renameFile(path: string, name: string) {
  return serial(async () => {
    const { projectId } = get();
    if (!projectId) return null;
    const extension = path.slice(path.lastIndexOf("."));
    const renamed = /^\.html?$/i.test(extension)
      ? await renameTimeline(projectId, path, name)
      : (
          await api(
            `/projects/${encodeURIComponent(projectId)}/media/rename`,
            z.object({ path: z.string() }),
            json("POST", { path, name: `${name}${extension}` }),
          )
        ).path;
    set(({ file }) => ({
      file: file?.path === path ? { ...file, path: renamed } : file,
    }));
    await refresh();
    return renamed;
  }).catch((error: unknown) => {
    fail(error);
    return null;
  });
}

/**
 * Moves a file to the trash, first resolving its uses when `confirmUsed` is false and it has some.
 * A file with unsaved edits stays until they are saved or discarded.
 */
export function deleteFile(path: string, confirmUsed: boolean) {
  return serial(async () => {
    const { projectId, file } = get();
    if (!projectId || (file?.path === path && !codeCanLeave())) return null;
    const uses = await removeFile(projectId, path, confirmUsed);
    if (uses) return uses;
    if (get().file?.path === path) set({ file: null, outside: null });
    leaveDeleted(projectId, path);
    return null;
  }).catch((error: unknown) => {
    fail(error);
    return null;
  });
}

/**
 * Saves the buffer through the source writer, against the version it was loaded from: one undo
 * step. A file changed since is a conflict to resolve, never overwritten.
 */
export function saveFile(over?: string | null) {
  return serial(async () => {
    const { projectId, file, edited, outside } = get();
    if (!projectId || !file) return;
    // The conflict notice already says what to do.
    if (outside && over === undefined) return;
    if (!edited && over === undefined) return;
    const content = buffer();
    set({ saving: true });
    try {
      const saved = await api(
        `/projects/${encodeURIComponent(projectId)}/source`,
        SourceSchema,
        json("PUT", {
          path: file.path,
          content,
          expectedVersion: over === undefined ? file.version : over,
        }),
      );
      if (get().file?.path !== file.path) return;
      const reload = saved.content !== content && buffer() === content;
      set((state) => ({
        file: state.file && {
          ...state.file,
          ...saved,
          ...(reload && { load: ++loads }),
        },
        outside: null,
      }));
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      await refresh();
    } finally {
      set({ saving: false });
    }
  }).catch(fail);
}

/** Resolves an outside change: take the file as it is now, or save the buffer over it. */
export function resolveOutside(keep: "theirs" | "mine") {
  const { outside } = get();
  if (!outside) return;
  if (keep === "mine") return void saveFile(outside.version);
  set((state) => ({
    file:
      outside.version === null || !state.file
        ? null
        : {
            path: state.file.path,
            content: outside.content,
            version: outside.version,
            load: ++loads,
          },
    edited: false,
    outside: null,
  }));
}

let following = 0;
/** Shows a clip's element in its composition's source, opening that file when it is not open. */
export async function revealClip(composition: string, clipId: string) {
  const id = ++following;
  const { projectId, file } = get();
  if (!projectId) return;
  if (file?.path !== composition && !(await openFile(composition))) return;
  const sources = await api(
    `/projects/${encodeURIComponent(projectId)}/timeline/sources?composition=${encodeURIComponent(composition)}`,
    ClipSourcesSchema,
  ).catch(() => null);
  const offset = sources?.clips[clipId];
  if (id !== following || !sources || offset === undefined) return;
  set({ reveal: { offset, version: sources.version, id: ++reveals } });
}

/** Shows the start of a line (from 1) in a project file, opening the file when it is not open. */
export async function revealLine(path: string, line: number) {
  if (!(await openFile(path))) return;
  const { file } = get();
  if (file?.path !== path) return;
  // Each piece keeps any \r, so the offset counts a CRLF break as two, as server offsets do.
  const offset = file.content
    .split("\n", line - 1)
    .reduce((total, text) => total + text.length + 1, 0);
  set({ reveal: { offset, version: file.version, id: ++reveals } });
}

/** Whether leaving the project keeps no unsaved code; says what to do when it would. */
export function codeCanLeave() {
  const { file, edited } = get();
  if (!file || !edited) return true;
  showToast(
    `Unsaved changes in ${file.path}. Save or discard them first.`,
    {
      label: "Discard",
      // The buffer takes the file back; leaving then goes ahead on the next try.
      run: () => {
        if (get().outside) return resolveOutside("theirs");
        set((state) => ({
          file: state.file && { ...state.file, load: ++loads },
        }));
      },
    },
    { tone: "info" },
  );
  return false;
}
