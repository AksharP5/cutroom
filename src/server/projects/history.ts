import { STUDIO_SIGNATURE_MANIFEST_PATHS } from "@hyperframes/studio-server";
import { HistoryRefusedError } from "../history/projectHistory";
import type {
  HistoryEntry,
  HistoryFileChange,
  HistoryWho,
} from "../history/historyLog";
import type {
  HistoryListItem,
  ProjectHistory,
} from "../history/projectHistory";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { z } from "zod";
import { HttpError } from "../../shared/errors";
import { CaptionTimesSchema } from "../../shared/captionLines";
import {
  inFreezeAssets,
  inMediaTrash,
  isFreezeExport,
  isMediaItem,
  localMediaPath,
} from "../../shared/media";
import {
  PROJECT_DOCUMENT_PATH,
  ProjectDocumentSchema,
  emptyProjectDocument,
} from "../../shared/project";
import type { HistoryPageSchema, Project } from "../../shared/project";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import { shownLabel } from "../../shared/timeline/labels";
import { protectedPath } from "../../shared/sourcePaths";
import { reverseComposition } from "../timeline/composition";
import { ownerWho } from "./historyActor";
import type { historyActor } from "./historyActor";
import { reverseDocument, settingsSetAgain } from "./historyDocument";
import {
  piecesSince,
  reverseTimeline,
  setAgain,
  timelineReplayCache,
} from "./historyTimeline";
import { sceneElements } from "./sceneSources";
import { mediaRemoveLabel } from "./mediaTrash";
import { projectPath, projectWritePath } from "./path";
import { readHistorySkips, recordHistorySkips } from "./historySkips";
import type { ReviewService } from "./review";
import { HISTORY_UNAVAILABLE } from "./store";

export const HistoryRequestSchema = z.strictObject({
  entryId: z.string().min(1).max(128).optional(),
  expectedEntryId: z.string().min(1).max(128).nullable().optional(),
  skip: z.literal(true).optional(),
  requestId: z.uuid().optional(),
  withEntries: z.array(z.string().min(1).max(128)).min(1).max(100).optional(),
  composition: z.string().min(1).max(1024).optional(),
  captionTimes: CaptionTimesSchema,
});

type Direction = "undo" | "redo";
type Entry = HistoryListItem;

const isOwner = (who: HistoryWho) => who.key === ownerWho.key;

function belongsTo(entry: Entry, who: HistoryWho) {
  if (!who.key || entry.who.kind !== who.kind) return false;
  if (isOwner(who)) return true;
  return entry.who.key === who.key;
}

/** History stores the owner as "You", which is only true when the owner is asking. */
const authorName = (author: HistoryWho, caller: HistoryWho) =>
  author.kind === "person" && !isOwner(caller) ? "The owner" : author.name;

function actorName(author: HistoryWho, caller: HistoryWho) {
  if (author.key && author.kind === caller.kind && author.key === caller.key)
    return "You";
  return author.kind === "agent" &&
    caller.kind === "agent" &&
    author.name === caller.name &&
    author.key !== caller.key
    ? `Another ${author.name} session`
    : authorName(author, caller);
}

function isMediaOperation(entry: Entry) {
  if (entry.who.kind === "outside") return false;
  const mediaPath = (path: string) => isMediaItem(path) || isFreezeExport(path);
  const moved = entry.files.filter(
    ({ path, before, after }) =>
      (before === null || after === null) &&
      (mediaPath(path) || inMediaTrash(path)),
  );
  const pairs = (
    source: Entry["files"][number],
    destination: Entry["files"][number],
  ) =>
    source.before !== null &&
    source.after === null &&
    destination.before === null &&
    destination.after === source.before &&
    mediaPath(source.path) &&
    (inMediaTrash(destination.path)
      ? entry.category === "media" ||
        isFreezeExport(source.path) ||
        entry.label === mediaRemoveLabel(source.path)
      : mediaPath(destination.path) &&
        (entry.category === "media" ||
          (dirname(destination.path) === dirname(source.path) &&
            entry.label.startsWith("Rename "))));
  return (
    moved.length >= 2 &&
    moved.every((file) =>
      moved.some((other) => pairs(file, other) || pairs(other, file)),
    )
  );
}

function isImport(entry: Entry) {
  return (
    entry.category === "import" ||
    (entry.files.length > 0 &&
      entry.files.every(
        ({ path, before, after }) =>
          isMediaItem(path) && before === null && after !== null,
      ))
  );
}

function editable(entry: Entry) {
  if (
    entry.who.kind === "outside" ||
    isImport(entry) ||
    entry.incomplete ||
    !entry.files.length ||
    entry.restoredTo ||
    entry.undoes
  )
    return false;
  if (entry.category === "media") return isMediaOperation(entry);
  return (
    isMediaOperation(entry) ||
    entry.files.every(
      ({ path, before }) =>
        !protectedPath(path) ||
        // A library item's assets, which its add created.
        (entry.category === "library" &&
          before === null &&
          !protectedPath(path, false)) ||
        (before === null && /^luts\/match(?:-[a-z0-9-]+)?\.cube$/.test(path)) ||
        inFreezeAssets(path) ||
        /^assets\/fonts\/[^/]+\.(?:woff2?|[ot]tf)$/i.test(path),
    )
  );
}

export function historyCandidate(
  entries: readonly Entry[],
  direction: Direction,
  who: HistoryWho,
  skipped?: ReadonlySet<string>,
) {
  let byId: Map<string, Entry> | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.restoredTo) return;
    if (skipped?.has(entry.id)) continue;
    if (!entry.undoes) {
      if (
        !belongsTo(entry, who) ||
        !(editable(entry) || (entry.incomplete && !isImport(entry)))
      )
        continue;
      if (direction === "redo") return;
      if (!entry.undone) return entry;
      continue;
    }
    if (
      direction === "redo" &&
      !entry.undone &&
      (entry.replay === "ordinary" ||
        (isOwner(who) && entry.replay !== undefined)) &&
      belongsTo(entry, who)
    ) {
      byId ??= new Map(entries.map((item) => [item.id, item]));
      const original = byId.get(entry.undoes);
      if (
        original?.undone &&
        editable(original) &&
        (isOwner(who) || belongsTo(original, who))
      )
        return entry;
    }
  }
}

export async function historySummary(
  project: Project,
  entries: readonly Entry[] | undefined,
  who: HistoryWho,
  view?: z.output<typeof HistoryPageSchema> | "editor",
) {
  const page = view === "editor" ? undefined : view;
  if (!entries)
    return {
      historyUnavailable: HISTORY_UNAVAILABLE,
      entries: [],
      canUndo: false,
      canRedo: false,
      nextUndo: null,
      nextRedo: null,
      nextBefore: page ? null : undefined,
    };
  const end = page?.before
    ? entries.findIndex(({ id }) => id === page.before)
    : entries.length;
  if (end < 0)
    throw new HttpError(
      400,
      "History cursor not found. Read the newest page again.",
    );
  const start = page ? Math.max(0, end - page.limit) : 0;
  const skipped = isOwner(who) ? await readHistorySkips(project) : undefined;
  const undo = historyCandidate(entries, "undo", who, skipped);
  const redo = historyCandidate(entries, "redo", who, skipped);
  const controls = {
    canUndo: !!undo,
    canRedo: !!redo,
    nextUndo: undo ? { id: undo.id, label: undo.label } : null,
    nextRedo: redo
      ? {
          id: redo.id,
          label:
            entries.find(({ id }) => id === redo.undoes)?.label ?? redo.label,
        }
      : null,
  };
  // A press queued behind other Undos can reach an older edit beyond any one page.
  if (view === "editor")
    return {
      ...controls,
      entries: entries.map(({ id, undone, undoes }) => ({
        id,
        undone,
        undoes,
        ...(skipped?.has(id) && { skipped: true }),
      })),
    };
  return {
    ...controls,
    entries: entries.slice(start, end).map((entry) => {
      const { who: author, requestId: _requestId, ...details } = entry;
      const display = { kind: author.kind, name: authorName(author, who) };
      const label = isImport(entry)
        ? `${author.kind === "outside" ? "Added" : "Imported"} ${entry.files.length} ${entry.files.length === 1 ? "file" : "files"}`
        : entry.label;
      const status = {
        label,
        author: display,
        mine: belongsTo(entry, who),
        step: !skipped?.has(entry.id) && editable(entry),
      };
      if (page)
        return {
          id: entry.id,
          endedAt: entry.endedAt,
          fileCount: entry.files.length,
          undone: entry.undone,
          undoes: entry.undoes,
          restoredTo: entry.restoredTo,
          category: entry.category,
          ...status,
        };
      return {
        ...details,
        ...status,
        who: display,
        ...(skipped?.has(entry.id) && { skipped: true }),
      };
    }),
    ...(page && { nextBefore: start > 0 ? entries[start]!.id : null }),
  };
}

type Blocker = {
  id: string;
  label: string;
  author: { kind: HistoryWho["kind"]; name: string };
};

class ReplayConflict extends HttpError {
  constructor(
    message: string,
    readonly conflict: {
      files: string[];
      newer: string[];
      blocking?: Blocker[];
      undoTogether?: { entryId: string; withEntries: string[] };
      skipEntryId?: string;
    },
  ) {
    super(409, message);
  }
}

class ReplaySnapshotChanged extends Error {}

class HistoryAdvanced extends HttpError {
  constructor() {
    super(409, "The next history action changed. Use Undo or Redo again.");
  }
}

/** Compositions one search for the edits in the way may parse. */
const GROUP_PLAN_STEPS = 80;

const appSidecars = new Set([
  ...STUDIO_SIGNATURE_MANIFEST_PATHS,
  ".media/manifest.jsonl",
]);

async function validatePaths(project: Project, entry: Entry) {
  for (const { path } of entry.files) {
    if (appSidecars.has(path)) {
      const absolute = await projectPath(project, path, true);
      if (
        relative(await realpath(project.path), absolute)
          .split(sep)
          .join("/") === path
      )
        continue;
    }
    await projectWritePath(project, path, {
      sourceOnly: false,
      allowMissing: true,
    });
  }
}

/**
 * The files a timeline step made, moved or rewrote: a duplicate's copy and captions files, a new
 * timeline, or a renamed one at both names and the timelines that play it. cutroom.json is left
 * out, since its changes merge with later ones.
 */
const madeFiles = (entry: Entry) =>
  new Set(
    entry.files
      .filter(({ path }) => path !== PROJECT_DOCUMENT_PATH)
      .map(({ path }) => path),
  );

/**
 * Later entries that mount a file `original` made, by an HTML file they wrote naming it. Only a
 * timeline step asks: anything else that mounts a new scene is caught by the files it shares.
 */
async function mountingEntries(
  entries: readonly Entry[],
  original: Entry,
  text: (hash: string) => Promise<string>,
) {
  if (original.category !== "timeline") return new Set<string>();
  const names = [...madeFiles(original)].flatMap((path) => [
    path,
    encodeURI(path),
  ]);
  const later = entries.slice(entries.indexOf(original) + 1);
  const mounting = await Promise.all(
    later.map(async (entry) => {
      for (const { path, after } of entry.files)
        if (/\.html?$/i.test(path) && after) {
          const source = await text(after);
          if (names.some((name) => source.includes(name))) return [entry.id];
        }
      return [];
    }),
  );
  return new Set(mounting.flat());
}

/** Where each entry sits, and the edit it applies, undoes or redoes. */
function lineage(entries: readonly Entry[]) {
  const byId = new Map<string, { index: number; root: Entry; entry: Entry }>();
  for (const [index, entry] of entries.entries())
    byId.set(entry.id, {
      index,
      root: (entry.undoes && byId.get(entry.undoes)?.root) || entry,
      entry,
    });
  return byId;
}

function relatedEdits(
  entries: readonly Entry[],
  target: Entry,
  original: Entry,
  direction: Direction,
  mounting: ReadonlySet<string> = new Set(),
) {
  const byId = lineage(entries);
  const redoOf = (entry: Entry) =>
    entry.undoes && byId.get(entry.undoes)?.entry.undoes;
  const activeRedo =
    direction === "undo" &&
    entries.findLast((entry) => !entry.undone && redoOf(entry) === original.id);
  const anchor = byId.get((activeRedo || target).id)!.index;
  const paths = new Set(target.files.map(({ path }) => path));
  const structural =
    original.category !== "text" && original.category !== "marker";
  const conflicts = entries.slice(anchor + 1).flatMap((entry) => {
    const { root } = byId.get(entry.id)!;
    if (entry.undone || root.id === original.id) return [];
    if (entry.incomplete)
      return [
        { entry, files: entry.files.length ? entry.files : target.files },
      ];
    // A later edit and its undo cancel. An undo of earlier content can still conflict.
    if (entry.undoes) {
      const originalIndex = byId.get(root.id)!.index;
      const reversesReplay = redoOf(entry);
      if (!reversesReplay && originalIndex > anchor) return [];
      if (
        reversesReplay &&
        originalIndex <= anchor &&
        byId.get(entry.undoes)!.index > anchor
      )
        return [];
    }
    // A timeline step relates only to edits of the files it made and to edits that mount them.
    if (original.category === "timeline") {
      const made = madeFiles(original);
      const files = entry.files.filter(
        ({ path }) =>
          made.has(path) || (mounting.has(entry.id) && /\.html?$/i.test(path)),
      );
      return files.length ? [{ entry, files }] : [];
    }
    const category = root.category;
    const files = entry.files.filter(({ path, before, after }) => {
      if (paths.has(path)) return true;
      if (inMediaTrash(path)) return false;
      if (category === "marker")
        return (
          structural &&
          path === PROJECT_DOCUMENT_PATH &&
          target.files.some(({ path }) => /\.html?$/i.test(path))
        );
      if (category === "text") return false;
      if (original.category === "marker") return /\.html?$/i.test(path);
      if (!structural) return false;
      return (
        !protectedPath(path) ||
        (before !== null && before !== after && isMediaItem(path))
      );
    });
    return files.length ? [{ entry, files }] : [];
  });
  return conflicts;
}

type ReplayStep = {
  id: string;
  replay: NonNullable<HistoryEntry["replay"]>;
  files: HistoryFileChange[];
};

function replayCache(project: Project, history: ProjectHistory) {
  const sources = new Map<string, Promise<string>>();
  const text = (hash: string, bytes?: Buffer) => {
    let source = sources.get(hash);
    if (!source) {
      source = (bytes ? Promise.resolve(bytes) : history.readBlob(hash)).then(
        (blob) => blob.toString("utf8"),
      );
      sources.set(hash, source);
    }
    return source;
  };
  const documents = new Map<
    string,
    Promise<ReturnType<typeof ProjectDocumentSchema.safeParse> | undefined>
  >();
  const document = (hash: string, bytes?: Buffer) => {
    let parsed = documents.get(hash);
    if (!parsed) {
      parsed = text(hash, bytes).then((source) => {
        try {
          return ProjectDocumentSchema.safeParse(JSON.parse(source));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      });
      documents.set(hash, parsed);
    }
    return parsed;
  };
  // A group search replans the same file inverses many times. Keyed by the hashes and settings they read.
  const reversals = new Map<
    string,
    | { source: string; structural: boolean; content?: Buffer; hash?: string }
    | { clips: string[][] }
    | null
  >();
  const timeline = timelineReplayCache();
  /** What an edit changed on a page, or null when that can't be told. */
  const changes = async ({ before, after }: Entry["files"][number]) =>
    before && after
      ? timeline.changes(await text(before), await text(after))
      : null;
  const entries = history.list();
  const byId = lineage(entries);
  return {
    entries,
    /** Every undo, and each redo of an edit that was undone again: none of them sets a value of its own. */
    undos: new Set(
      entries.flatMap(({ id, undoes }) =>
        undoes && (!byId.get(undoes)?.entry.undoes || byId.get(id)!.root.undone)
          ? [id]
          : [],
      ),
    ),
    text,
    document,
    timeline,
    reversals,
    changes,
    scenes: (path: string) => (sources: string[]) =>
      sceneElements(project.path, path, sources),
  };
}

function replayPlan(
  cache: ReturnType<typeof replayCache>,
  currentHash: (path: string) => string | null,
) {
  const blobs = new Map<string, Buffer>();
  const current = new Map<string, string | null>();
  const steps: ReplayStep[] = [];
  const hashOf = (path: string) =>
    current.has(path) ? current.get(path)! : currentHash(path);
  const text = (hash: string) => cache.text(hash, blobs.get(hash));
  const remember = (source: string) => {
    const content = Buffer.from(source);
    const hash = createHash("sha256").update(content).digest("hex");
    blobs.set(hash, content);
    return hash;
  };
  return {
    steps,
    blobs,
    async add(
      target: Entry,
      original: Entry,
      replay: ReplayStep["replay"],
      later: ReturnType<typeof relatedEdits>,
    ) {
      const changes: HistoryFileChange[] = [];
      const document = target.files.find(
        ({ path }) => path === PROJECT_DOCUMENT_PATH,
      );
      const currentDocument = hashOf(PROJECT_DOCUMENT_PATH);
      let restoredDocument = document ? document.before : currentDocument;
      const conflict = new Set<string>();
      const clips: string[][] = [];
      let setAgainBy: Entry | undefined;
      const checkedReferences = new Set<string>();
      const movingMedia = isMediaOperation(original);
      if (
        movingMedia ||
        target.files.some(
          ({ path, before }) =>
            before === null &&
            /\.(?:html?|css|[cm]?[jt]s|svg|vtt|woff2?|[ot]tf)$/i.test(path),
        )
      ) {
        for (const row of later)
          for (const { path } of row.files) conflict.add(path);
      }
      if (document) {
        const read = async (hash: string | null) => {
          const value = hash
            ? await cache.document(hash, blobs.get(hash))
            : undefined;
          return value?.success ? value.data : undefined;
        };
        const versions = async (file: HistoryFileChange, entry: Entry) => {
          const [before, after] = await Promise.all([
            read(file.before),
            read(file.after),
          ]);
          return before && after ? { before, after, entry } : undefined;
        };
        const newer = later.flatMap(({ entry, files }) => {
          if (cache.undos.has(entry.id) || entry.who.kind === "outside")
            return [];
          const file = files.find(({ path }) => path === document.path);
          if (!file) return [];
          return entry.incomplete ? [undefined] : [versions(file, entry)];
        });
        const [edit, current, edits] = await Promise.all([
          versions(document, target),
          read(currentDocument),
          Promise.all(newer),
        ]);
        const known = edits.filter((version) => version !== undefined);
        // Returning to the same settings still claims any that later edits changed along the way.
        setAgainBy = edit && settingsSetAgain(edit, known)?.entry;
        if (document.after === currentDocument) {
          if (
            edits.length &&
            (movingMedia || !edit || known.length < edits.length || setAgainBy)
          )
            conflict.add(document.path);
        } else {
          const merged =
            !movingMedia && edit && current && !setAgainBy
              ? reverseDocument(edit.before, edit.after, current)
              : null;
          if (merged !== null) restoredDocument = remember(merged);
          else conflict.add(document.path);
        }
      }
      const settingsClash = conflict.has(PROJECT_DOCUMENT_PATH);
      for (const file of target.files) {
        const standing = hashOf(file.path);
        let restored = file.before;
        if (file === document) {
          restored = restoredDocument;
        } else if (
          !movingMedia &&
          /\.html?$/i.test(file.path) &&
          file.before &&
          file.after &&
          standing &&
          (standing !== file.after ||
            Boolean(document && document.after !== currentDocument) ||
            later.some((row) =>
              row.files.some(({ path }) => path === PROJECT_DOCUMENT_PATH),
            ))
        ) {
          const readDocument = async (hash: string | null) =>
            hash
              ? cache.document(hash, blobs.get(hash))
              : { success: true as const, data: emptyProjectDocument() };
          const settings = async (hash: string | null) => {
            const value = await readDocument(hash).catch((error: unknown) => {
              if (error instanceof SyntaxError) return;
              throw error;
            });
            return value?.success
              ? (value.data.timelines[file.path] ?? emptyTimelineSettings())
              : null;
          };
          // An HTML-only entry has no before/after sidecar hashes. Use the first later sidecar's before state.
          const standingAtEdit = later
            .flatMap(({ entry }) => entry.files)
            .find(({ path }) => path === PROJECT_DOCUMENT_PATH);
          const priorDocument = standingAtEdit
            ? standingAtEdit.before
            : currentDocument;
          const [before, after, current, result] = await Promise.all([
            settings(document ? document.before : priorDocument),
            settings(document ? document.after : priorDocument),
            settings(currentDocument),
            settings(restoredDocument),
          ]);
          if (!before || !after || !current || !result) {
            conflict.add(file.path);
            continue;
          }
          const [old, written, now] = await Promise.all([
            text(file.before),
            text(file.after),
            text(standing),
          ]);
          const at = cache.entries.findIndex(({ id }) => id === target.id);
          const editsSince = cache.entries
            .slice(at + 1)
            .flatMap(({ files, undone, undoes }) => {
              const newer = files.find(({ path }) => path === file.path);
              return newer?.before && newer.after && !undone && !undoes
                ? [{ before: newer.before, after: newer.after }]
                : [];
            });
          const pieces = await piecesSince(
            cache.timeline,
            file.path,
            { after: written, current: now },
            editsSince,
            text,
          );
          const key = JSON.stringify([
            file.path,
            file.before,
            file.after,
            standing,
            before,
            after,
            current,
            result,
            [...pieces],
          ]);
          let merged = cache.reversals.get(key);
          if (merged === undefined) {
            merged = await reverseTimeline(
              cache.timeline,
              file.path,
              { before: old, after: written, current: now },
              { before, after, current, restored: result },
              pieces,
              cache.scenes(file.path),
            );
            cache.reversals.set(key, merged);
          }
          const versions = later.flatMap(({ entry, files }) => {
            const newer = files.find(({ path }) => path === file.path);
            if (cache.undos.has(entry.id) || entry.who.kind === "outside")
              return [];
            if (!newer?.before || !newer.after) return [];
            return [{ before: newer.before, after: newer.after }];
          });
          if (merged && "clips" in merged) clips.push(...merged.clips);
          if (
            merged === null ||
            "clips" in merged ||
            (await setAgain(
              cache.timeline,
              file.path,
              { before: old, after: written, current: now },
              after,
              versions,
              text,
            ))
          ) {
            conflict.add(file.path);
            if (
              later.some(({ files }) =>
                files.some(({ path }) => path === PROJECT_DOCUMENT_PATH),
              )
            )
              conflict.add(PROJECT_DOCUMENT_PATH);
            continue;
          }
          if (merged.source === old) restored = file.before;
          else {
            merged.content ??= Buffer.from(merged.source);
            merged.hash ??= createHash("sha256")
              .update(merged.content)
              .digest("hex");
            blobs.set(merged.hash, merged.content);
            restored = merged.hash;
          }
          if (!merged.structural) checkedReferences.add(file.path);
        } else if (standing !== file.after) {
          conflict.add(file.path);
        } else if (/\.html?$/i.test(file.path)) {
          // Later writes can return the same bytes. Compare their versions with
          // the authored inverse so a write to another clip does not claim it.
          for (const { entry, files } of later) {
            if (cache.undos.has(entry.id) || entry.who.kind === "outside")
              continue;
            const newer = files.find(({ path }) => path === file.path);
            if (!newer) continue;
            if (
              movingMedia ||
              entry.incomplete ||
              !file.before ||
              !file.after ||
              !newer.before ||
              !newer.after
            ) {
              conflict.add(file.path);
              break;
            }
            const [before, after, ...versions] = await Promise.all(
              [file.before, file.after, newer.before, newer.after].map(
                async (hash) =>
                  cache.timeline.structure(file.path, await text(hash)),
              ),
            );
            if (
              !before ||
              !after ||
              (versions.some(
                (version) =>
                  !version ||
                  !reverseComposition(before, after, version, () => false),
              ) &&
                // Those versions can hold an edit undone since, so ask what this one changed itself.
                (before.outside === null ||
                  after.outside === null ||
                  sharesChange(
                    await cache.changes(file),
                    await cache.changes(newer),
                  )))
            ) {
              conflict.add(file.path);
              break;
            }
          }
        }
        if (restored !== standing)
          changes.push({ path: file.path, before: standing, after: restored });
      }
      if (conflict.size)
        return { files: [...conflict], clips, settingsClash, setAgainBy };
      for (const file of later.length ? changes : []) {
        if (
          !file.after ||
          !/\.html?$/i.test(file.path) ||
          checkedReferences.has(file.path)
        )
          continue;
        const media = async (hash: string) => {
          const source = await text(hash);
          return cache.timeline.media(file.path, source);
        };
        const previous = new Set(file.before ? await media(file.before) : []);
        for (const reference of await media(file.after)) {
          if (previous.has(reference)) continue;
          const path = localMediaPath(file.path, reference);
          const rootPath =
            file.path.includes("/") && !reference.startsWith("../")
              ? localMediaPath("index.html", reference)
              : null;
          const exists = (candidate: string) =>
            (
              changes.find((change) => change.path === candidate) ?? {
                after: hashOf(candidate),
              }
            ).after !== null;
          if (path && !exists(path) && !(rootPath && exists(rootPath)))
            return {
              files: [file.path, path],
              clips,
              settingsClash,
              setAgainBy,
            };
        }
      }
      for (const change of changes) current.set(change.path, change.after);
      steps.push({ id: target.id, replay, files: changes });
      return null;
    },
  };
}

type Changes = Awaited<ReturnType<ReturnType<typeof replayCache>["changes"]>>;

/** Whether two edits changed the same part of a page, or that can't be told. */
const sharesChange = (one: Changes, other: Changes) =>
  !one ||
  !other ||
  [...other].some(([id, names]) => {
    const mine = one.get(id);
    return (
      !!mine &&
      (mine.has("clip") ||
        names.has("clip") ||
        [...names].some((name) => mine.has(name)))
    );
  });

type Conflict = NonNullable<
  Awaited<ReturnType<ReturnType<typeof replayPlan>["add"]>>
>;

/** What a clip's place on the timeline is made of, as `historyChanges` names it. */
const PLACE =
  /^(?:clip|data-(?:start|duration|track-index|link|transition-.*))$/;

/**
 * The later edits that changed what `step` changed, or a clip its undo would collide with. Each is
 * marked with whether the step is sure to stay blocked while that edit stands.
 */
async function editsInTheWay(
  cache: ReturnType<typeof replayCache>,
  step: Entry,
  later: ReturnType<typeof relatedEdits>,
  { files, clips, settingsClash, setAgainBy }: Conflict,
) {
  const found = new Map<Entry, boolean>();
  const add = (entry: Entry, sure = false) =>
    found.set(entry, sure || found.get(entry) === true);
  const moves: Entry[] = [];
  for (const path of files) {
    const own = step.files.find((file) => file.path === path);
    const rows = later.flatMap(({ entry, files }) => {
      const file = files.find((file) => file.path === path);
      return file ? [{ entry, file }] : [];
    });
    if (path === PROJECT_DOCUMENT_PATH) {
      if (!settingsClash) continue;
      const read = async (hash: string | null | undefined) => {
        const document = hash ? await cache.document(hash) : undefined;
        return document?.success ? document.data : undefined;
      };
      const before = await read(own?.before);
      const after = await read(own?.after);
      const works = async (hash: string | null) => {
        const standing = await read(hash);
        return (
          !!before &&
          !!after &&
          !!standing &&
          reverseDocument(before, after, standing) !== null
        );
      };
      // Without an edit that set them again, only the last one to break the undo counts.
      let broke = rows.find(({ entry }) => entry === setAgainBy)?.entry;
      for (const { entry, file } of broke ? [] : rows)
        if ((await works(file.before)) && !(await works(file.after)))
          broke = entry;
      if (broke) add(broke, true);
      continue;
    }
    if (!own || !/\.html?$/i.test(path)) {
      for (const { entry } of rows) add(entry);
      continue;
    }
    const changed = await cache.changes(own);
    const cuts =
      !!changed && [...changed.values()].some((names) => names.has("clip"));
    // An edit is surely in the way when no other one changed the same start or collision.
    const sharing = new Map<string | string[], Entry[]>();
    const share = (key: string | string[], entry: Entry) =>
      sharing.set(key, [...(sharing.get(key) ?? []), entry]);
    for (const { entry, file } of rows) {
      const changes = await cache.changes(file);
      if (!changed || !changes) {
        add(entry);
        continue;
      }
      for (const [id, names] of changes) {
        const mine = changed.get(id);
        if (!mine) continue;
        const shared = [...names].filter((name) => mine.has(name));
        if (id && names.has("clip")) add(entry, true);
        else if (shared.length === 1 && shared[0] === "data-start")
          share(id, entry);
        else if (shared.length) add(entry, !shared.includes("outside"));
        // A cut shortens a clip, and is only joined again when its pieces still match.
        else if (mine.has("clip") || (cuts && mine.has("data-duration")))
          add(entry);
      }
      const places = new Map(
        [...changes].filter(([, names]) =>
          [...names].some((name) => PLACE.test(name)),
        ),
      );
      if (places.size) moves.push(entry);
      for (const collision of clips) {
        const placed = collision.flatMap((id) => places.get(id) ?? []);
        // A clip it added can be a piece of one that was already in the way.
        if (placed.some((names) => names.has("clip"))) add(entry);
        if (placed.length) share(collision, entry);
      }
    }
    for (const entries of sharing.values())
      for (const entry of entries)
        add(entry, entries.length === 1 && !found.has(entry));
  }
  if (!found.size) for (const entry of moves) add(entry);
  // An edit that changed the page around its clips can need every later one undone.
  if (!found.size)
    for (const row of later)
      if (row.files.some(({ path }) => files.includes(path))) add(row.entry);
  return found;
}

type Actor = ReturnType<typeof historyActor>;

export async function replayHistory(
  reviews: ReviewService,
  project: Project,
  actor: Actor,
  direction: Direction,
  input: z.output<typeof HistoryRequestSchema>,
  published?: Parameters<ProjectHistory["revert"]>[2]["published"],
) {
  const { who } = actor;
  let label: string | undefined;
  let originalId: string | undefined;
  let kept: Entry[] = [];
  let newest: Entry | undefined;
  let skipEntryId: string | undefined;
  let skippedEdit: { id: string; label: string } | undefined;
  try {
    const result = await reviews.replayHistory(
      project,
      actor.review,
      direction,
      async (history) => {
        const requestId =
          input.requestId &&
          `${direction}:${input.entryId ?? ""}:${input.requestId}`;
        const skipped = isOwner(who)
          ? await readHistorySkips(project)
          : new Set<string>();
        for (let attempt = 0; ; attempt++) {
          await history.checkpoint();
          const entries = history.list();
          const head = entries.at(-1)?.id;
          const files = history.peek(head ?? "start") ?? {};
          const inspected = new Map<string, string | null>();
          const currentHash = (path: string) => {
            const hash = Object.hasOwn(files, path) ? files[path]! : null;
            inspected.set(path, hash);
            return hash;
          };
          const prepare = async () => {
            if (input.withEntries && (direction !== "undo" || !input.entryId))
              throw new HttpError(
                409,
                "Undoing edits together needs the entryId of the edit to undo.",
              );
            const next = historyCandidate(entries, direction, who, skipped);
            if (
              input.expectedEntryId !== undefined &&
              input.expectedEntryId !== (next?.id ?? null)
            )
              throw new HistoryAdvanced();
            if (
              input.skip &&
              (!isOwner(who) ||
                direction !== "undo" ||
                input.entryId !== next?.id ||
                input.withEntries)
            )
              throw new HistoryAdvanced();
            const target = input.entryId
              ? entries.find(({ id }) => id === input.entryId)
              : next;
            newest = entries.findLast(
              (entry) => !entry.undone && !entry.undoes,
            );
            if (!target && !input.entryId) return;
            const original =
              direction === "undo"
                ? target
                : entries.find(({ id }) => id === target?.undoes);
            if (
              !target ||
              !original ||
              target.undone ||
              (direction === "redo" && !original.undone) ||
              entries
                .slice(entries.indexOf(original) + 1)
                .some((entry) => entry.restoredTo)
            )
              throw new HttpError(
                409,
                "The selected history action is no longer available.",
              );
            const ordinaryOwnerUndo =
              isOwner(who) &&
              direction === "undo" &&
              input.entryId === undefined &&
              next?.id === target.id;
            skipEntryId = ordinaryOwnerUndo ? target.id : undefined;
            const skip = skipEntryId ? { skipEntryId } : {};
            if (input.skip) {
              await recordHistorySkips(project, skipped, [target.id], entries);
              skipped.add(target.id);
              const after = historyCandidate(entries, "undo", who, skipped);
              skippedEdit = {
                id: target.id,
                label: after
                  ? `Kept ${target.label}. Undo takes back ${after.label} next.`
                  : `Kept ${target.label}. Nothing older of yours to undo.`,
              };
              return;
            }
            if (original.incomplete) {
              throw new ReplayConflict(
                `Can't ${direction} ${original.label}. History did not capture all of its file changes.`,
                { files: [], newer: [], ...skip },
              );
            }
            if (
              !isOwner(who) &&
              (!belongsTo(original, who) ||
                (direction === "redo" && !belongsTo(target, who)))
            )
              throw new HttpError(
                409,
                "This history action isn't available to this editor.",
              );
            await validatePaths(project, target);
            if (!editable(original))
              throw new HttpError(
                409,
                "This history action isn't available to this editor.",
              );
            label = original.label;
            originalId = original.id;
            const cache = replayCache(project, history);
            const plan = replayPlan(cache, currentHash);
            const replay =
              !input.entryId || next?.id === target.id
                ? "ordinary"
                : "explicit";
            const mounting = await mountingEntries(entries, original, (hash) =>
              cache.text(hash),
            );
            const later = relatedEdits(
              entries,
              target,
              original,
              direction,
              mounting,
            );
            const conflict = await plan.add(target, original, replay, later);
            if (!conflict) {
              if (input.withEntries)
                throw new HttpError(
                  409,
                  "The edits in the way changed. Use Undo again.",
                );
              kept = entries
                .slice(entries.indexOf(target) + 1)
                .filter(
                  (entry) =>
                    !entry.undone && editable(entry) && !belongsTo(entry, who),
                );
              return plan;
            }
            const byId = lineage(entries);
            const rootOf = (entry: Entry) => byId.get(entry.id)!.root;
            /** Where a standing edit was last applied: by its own entry or its latest redo. */
            const appliedAt = (edit: Entry) =>
              entries.findLastIndex((entry) => rootOf(entry) === edit);
            const positionOf = (entry: Entry) =>
              rootOf(entry).undone
                ? entries.indexOf(entry)
                : appliedAt(rootOf(entry));
            const describe = ({ id, label, who: author }: Entry) => ({
              id,
              label,
              author: { kind: author.kind, name: authorName(author, who) },
            });
            const canGroup = (entry: Entry) =>
              editable(entry) &&
              (isOwner(who) || belongsTo(entry, who)) &&
              !isMediaOperation(entry) &&
              entry.files.every(
                ({ before, after, path }) =>
                  before !== null &&
                  after !== null &&
                  !protectedPath(path) &&
                  !isMediaItem(path),
              );
            // The search is bounded by parsed compositions, not time, so a loaded machine finds the same group.
            let steps = GROUP_PLAN_STEPS;
            const validated = new Set<string>();
            /**
             * Undoes the selected edits, newest first, then the target, against a virtual project.
             * Inverses are cached by the files they read. Undefined once the search is out of steps.
             */
            const planGroup = async (selected: ReadonlySet<Entry>) => {
              const combined = replayPlan(cache, currentHash);
              const reverted = new Set<Entry>();
              const order = [...selected].toSorted(
                (a, b) => appliedAt(b) - appliedAt(a),
              );
              for (const edit of [...order, target]) {
                if (steps <= 0) return;
                if (edit !== target && !validated.has(edit.id)) {
                  await validatePaths(project, edit);
                  validated.add(edit.id);
                }
                const active = entries.filter(
                  (entry) => !reverted.has(rootOf(entry)),
                );
                const rows =
                  edit === target
                    ? relatedEdits(
                        active,
                        target,
                        original,
                        direction,
                        mounting,
                      )
                    : relatedEdits(active, edit, edit, "undo");
                const computed = cache.timeline.parsed();
                const conflict = await combined.add(
                  edit,
                  edit === target ? original : edit,
                  "group",
                  rows,
                );
                steps -= cache.timeline.parsed() - computed;
                if (conflict) return { edit, rows, conflict };
                reverted.add(edit);
              }
              return { combined };
            };
            const groupable = direction === "undo" && canGroup(original);
            if (input.withEntries) {
              // The user confirmed this exact group, so plan it once instead of searching again.
              const confirmed = input.withEntries.flatMap(
                (id) => entries.find((entry) => entry.id === id) ?? [],
              );
              const attempt =
                groupable &&
                confirmed.length === input.withEntries.length &&
                confirmed.every(
                  (entry) =>
                    !entry.undone &&
                    appliedAt(entry) > appliedAt(original) &&
                    canGroup(entry),
                )
                  ? await planGroup(new Set(confirmed))
                  : undefined;
              const planned = attempt?.combined?.steps
                .slice(0, -1)
                .map(({ id }) => id);
              if (
                attempt?.combined &&
                Bun.deepEquals(planned, input.withEntries)
              )
                return attempt.combined;
              throw new HttpError(
                409,
                "The edits in the way changed. Use Undo again.",
              );
            }
            let together: ReturnType<typeof replayPlan> | undefined;
            let timedOut = false;
            const inTheWay = new Set<Entry>();
            const selected = new Set<Entry>();
            /** The edits that can't be undone while each of these stands. */
            const needed = new Map<Entry, Set<Entry>>();
            const isSure = (edit: Entry) =>
              [...(needed.get(edit) ?? [])].some(
                (other) => other === target || selected.has(other),
              );
            const canUndo = (entry: Entry) =>
              !rootOf(entry).undone && editable(rootOf(entry));
            let blocked: NonNullable<Awaited<ReturnType<typeof planGroup>>> = {
              edit: target,
              rows: later,
              conflict,
            };
            const ruledOut = new Set<Entry>();
            let named: Entry[] | undefined;
            while (blocked.conflict) {
              const stuck = blocked.edit;
              const found = await editsInTheWay(
                cache,
                stuck,
                blocked.rows.filter(
                  ({ entry }) =>
                    !ruledOut.has(rootOf(entry)) &&
                    !selected.has(rootOf(entry)),
                ),
                blocked.conflict,
              );
              const all = [...found.keys()];
              const sure = all.filter((entry) => found.get(entry));
              const unsure = all.filter(canUndo);
              // An older edit that was redone since is rarely in the way, and undoing it can add a conflict.
              const newer = unsure.filter(
                (entry) =>
                  byId.get(rootOf(entry).id)!.index >
                  byId.get(rootOf(stuck).id)!.index,
              );
              const next =
                [sure, newer, unsure, all].find((entries) => entries.length) ??
                [];
              const end = next.findIndex((entry) => !canUndo(entry)) + 1;
              for (const entry of end ? next.slice(0, end) : next) {
                const edit = rootOf(entry);
                inTheWay.add(edit.undone ? entry : edit);
                if (!canUndo(entry)) continue;
                selected.add(edit);
                if (sure.length)
                  needed.set(edit, (needed.get(edit) ?? new Set()).add(stuck));
              }
              if (end || !next.length) {
                // Others were only tried. When nothing is left to undo first, the edit that started it is named.
                const names = [...inTheWay].toSorted(
                  (a, b) => positionOf(a) - positionOf(b),
                );
                named ??= end
                  ? names.filter((entry) => !canUndo(entry) || isSure(entry))
                  : names.slice(0, 1);
                if (end && !sure.length) {
                  // None of these can be undone, and one of the others may be in the way instead.
                  for (const entry of next) ruledOut.add(rootOf(entry));
                  continue;
                }
                if (stuck === target || isSure(stuck)) break;
                // The edit that can't be undone may not be in the way at all.
                ruledOut.add(stuck);
                selected.delete(stuck);
              }
              const attempt =
                selected.size <= steps ? await planGroup(selected) : undefined;
              if (!attempt) {
                timedOut = true;
                break;
              }
              blocked = attempt;
            }
            if (blocked.combined) {
              let { combined } = blocked;
              // Changing the same clip doesn't always put an edit in the way, so try without the
              // unsure ones, oldest first. Leaving one out can free another.
              for (let left = 0; left !== selected.size;) {
                left = selected.size;
                for (const edit of [...selected].toSorted(
                  (a, b) => appliedAt(a) - appliedAt(b),
                )) {
                  if (!selected.has(edit) || isSure(edit)) continue;
                  // One it stood in the way of may have been undone only for its sake.
                  const kept = new Set(selected);
                  let attempt: Awaited<ReturnType<typeof planGroup>>;
                  let blocked: Entry | undefined = edit;
                  while (blocked && blocked !== target) {
                    kept.delete(blocked);
                    attempt = kept.size ? await planGroup(kept) : undefined;
                    blocked = attempt?.edit;
                  }
                  if (!attempt?.combined) continue;
                  combined = attempt.combined;
                  for (const other of selected)
                    if (!kept.has(other)) selected.delete(other);
                }
              }
              named = [...selected].toSorted(
                (a, b) => appliedAt(a) - appliedAt(b),
              );
              if (groupable && named.every(canGroup)) together = combined;
            }
            const ids = together?.steps.slice(0, -1).map(({ id }) => id);
            const blockers = named ?? [...inTheWay];
            const latest = blockers.at(-1);
            throw new ReplayConflict(
              timedOut
                ? `Can't ${direction} ${shownLabel(original.label)} by itself. Too many related edits depend on it.`
                : isMediaOperation(original)
                  ? `Can't ${direction} ${original.label}. The project changed since. You can move the file from Media.`
                  : latest
                    ? `Can't ${direction} ${shownLabel(original.label)} by itself. ${actorName(latest.who, who)} made a related edit: ${shownLabel(latest.label)}.`
                    : `Can't ${direction} ${shownLabel(original.label)}. Newer changes affect ${conflict.files.join(", ")}.`,
              {
                files: conflict.files,
                newer: blockers.map(({ id }) => id),
                blocking: blockers.map(describe),
                ...(ids?.length
                  ? { undoTogether: { entryId: target.id, withEntries: ids } }
                  : skip),
              },
            );
          };
          // The engine handles retrying an already committed request. No calculation is needed for it.
          const repeated =
            requestId &&
            entries.some(
              (entry) =>
                entry.requestId === requestId && entry.who.key === who.key,
            );
          const plan = repeated ? undefined : await prepare();
          if (!plan && !repeated) return { ok: true as const, entry: null };
          try {
            const result = await history.revert(
              who,
              (standing, hash) => {
                if (
                  standing.length !== entries.length ||
                  standing.at(-1)?.id !== head ||
                  [...inspected].some(([path, seen]) => hash(path) !== seen)
                )
                  throw new ReplaySnapshotChanged();
                return plan;
              },
              { requestId, writeToken: crypto.randomUUID(), published },
            );
            if (result.ok && result.repeated && direction === "redo") {
              const undoId = result.entry?.undoes;
              originalId = history
                .list()
                .find(({ id }) => id === undoId)?.undoes;
            }
            return result;
          } catch (error) {
            if (!(error instanceof ReplaySnapshotChanged)) throw error;
            if (attempt > 0) throw new HistoryAdvanced();
            kept = [];
          }
        }
      },
    );
    if (!result.ok) {
      throw new ReplayConflict(
        `Can't ${direction} ${label}. Newer edits changed ${result.conflict.files.join(", ")}.`,
        result.conflict,
      );
    }
    const entry = result.entry;
    return {
      ok: true as const,
      entry: entry && {
        id: entry.id,
        label: entry.label,
        undoes: entry.undoes,
        who: { kind: entry.who.kind, name: entry.who.name },
        files: entry.files,
      },
      action: direction,
      skipped: skippedEdit,
      ...(!entry &&
        !skippedEdit && {
          message:
            newest && !belongsTo(newest, who)
              ? `Nothing of yours to ${direction}. ${actorName(newest.who, who)} made the last change.`
              : `Nothing of yours to ${direction}.`,
        }),
      ...(result.removedNotes.length && {
        removedNotes: result.removedNotes.map(({ id }) => id),
        notesBefore: result.notesBefore,
      }),
      ...(kept.length &&
        entry && {
          kept: {
            count: kept.length,
            authors: [
              ...new Set(kept.map((entry) => authorName(entry.who, who))),
            ],
          },
        }),
      originalId:
        originalId ?? (direction === "undo" ? entry?.undoes : undefined),
    };
  } catch (error) {
    if (error instanceof HistoryAdvanced)
      return {
        ok: false as const,
        error: error.message,
        code: "history-advanced",
      };
    if (error instanceof ReplayConflict)
      return {
        ok: false as const,
        error: error.message,
        conflict: error.conflict,
      };
    if (
      skipEntryId &&
      !input.skip &&
      (error instanceof HistoryRefusedError ||
        (error instanceof HttpError && error.status === 409))
    )
      return {
        ok: false as const,
        error: error.message,
        conflict: { files: [], newer: [], skipEntryId },
      };
    if (error instanceof HistoryRefusedError)
      throw new HttpError(409, error.message);
    throw error;
  }
}
