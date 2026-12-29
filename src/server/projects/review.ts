import { isTimelinePath } from "../../shared/sourcePaths";
import { playedCompositions } from "./sceneSources";
import { randomUUID } from "node:crypto";
import type { HistoryEntry, HistoryWho } from "../history/historyLog";
import type { HistoryResult, ProjectHistory } from "../history/projectHistory";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  AnnotationInputSchema,
  AnnotationPatchSchema,
} from "../../shared/project";
import type {
  Annotation,
  Project,
  ProjectDocument,
} from "../../shared/project";
import {
  NoteContentSchema,
  REVIEW_LEDGER_PATH,
  REVIEW_STATE_PATH,
  ReviewStateSchema,
  migrateLegacyStatus,
  transition,
  unfinishedStatuses,
} from "../../shared/review";
import type {
  Review,
  ReviewAction,
  ReviewActor,
  ReviewAddSchema,
  ReviewItem,
  ReviewTurn,
} from "../../shared/review";
import { pendingEdit } from "../../shared/timeline/reviewChanges";
import type {
  AcceptRowSchema,
  PlacedEdit,
} from "../../shared/timeline/reviewChanges";
import { HttpError } from "../../shared/errors";
import { ProjectDocumentError, isMissing, reportEditWarning } from "./store";
import type { ProjectStore } from "./store";
import { compositionVersions, missingSignature } from "./changes";
import type { ClipVersions } from "./changes";
import {
  changedParts,
  readSaved,
  savedParts,
  versionTarget,
} from "./savedParts";
import type { Saved } from "./savedParts";
import { projectStatePath, projectWritePath } from "./path";
import { posix } from "node:path";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { inMediaTrash, isMediaItem } from "../../shared/media";
import { moveSourceMarks, projectViews } from "./view";
import { agentSessionKey, isExternalHistoryCredential } from "./historyActor";
import {
  LedgerSchema,
  LegacyEditSchema,
  acceptMembers,
  activeEntries,
  appendEdit,
  compositionsOf,
  describeMember,
  memberId,
  members,
  migrateLedger,
  pending,
  pendingBaselines,
  sourceResolved,
  entryMarks,
  projectedMarks,
} from "./reviewLedger";
import type { Entry, Ledger, Member, Movement } from "./reviewLedger";
import { shownLabel } from "../../shared/timeline/labels";
import type { AgentMark, CutMark } from "../../shared/timeline/schema";
import { fileContentVersion } from "@hyperframes/studio-server";
import { rememberTimelineWrite } from "../timeline/watch";

const items = z.array(
  ReviewStateSchema.extend({
    id: z.string(),
    // What was submitted, so a request survives its content being undone.
    content: NoteContentSchema.optional(),
    // Captures arrive after commit and stay outside content history and review transitions.
    framePath: NoteContentSchema.shape.framePath,
  }),
);
/**
 * review.json stays at version 1, which every build reads. Builds before the compact ledger keep
 * their own rows in `clipEdits`; this build moves any it finds into the ledger file.
 */
const ReviewFileSchema = z.object({
  schemaVersion: z.literal(1),
  clipEdits: z.array(LegacyEditSchema).default([]),
  changes: z
    .array(
      z.object({
        composition: z.string(),
        clipId: z.string(),
        signature: z.string(),
        noteIds: z.array(z.string()),
      }),
    )
    .default([]),
  items,
});
/** Written only by builds of this ledger before it moved to its own file. */
const CombinedFileSchema = z.object({
  schemaVersion: z.literal(2),
  ledger: LedgerSchema,
  items,
});
const LedgerFileSchema = z.object({
  schemaVersion: z.literal(1),
  ledger: LedgerSchema,
});
type ReviewFile = { items: z.infer<typeof items>; ledger: Ledger };

/**
 * review.json's notes alone, for a project copy: rows an older build kept for the ledger point at
 * history the copy does not have. Null when the file cannot be read, so the copy keeps its bytes.
 */
export function reviewNotesOnly(raw: string) {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const file = ReviewFileSchema.safeParse(json);
  const combined = CombinedFileSchema.safeParse(json);
  const notes = file.success
    ? file.data.items
    : combined.success
      ? combined.data.items
      : null;
  return notes && `${JSON.stringify({ schemaVersion: 1, items: notes })}\n`;
}

function writableLedger({ targets, edits, movements }: Ledger): Ledger {
  return {
    targets: targets.map((target) => ({
      ...target,
      baselines: [...target.baselines],
    })),
    edits: [...edits],
    movements,
  };
}

/** Who changed a sent note's content, and how: "by undo", "outside Cutroom", and so on. */
type Cause = { actor: ReviewActor; how: string };

/** Review status is unreadable. Only review actions stop; transcripts and chat keep working. */
export class ReviewFileError extends HttpError {
  constructor(path = REVIEW_STATE_PATH) {
    super(
      422,
      `Review status in ${path} is unreadable. Repair the file to keep reviewing; until then no note changes status and undo, redo, and restore are blocked so no sent request is lost.`,
    );
  }
}

export function reviewPosition(position: Annotation["position"]) {
  if (!position) return;
  const { time, endTime, footageRemoved } = position;
  return { time, endTime, footageRemoved };
}

export function addAnnotation(
  store: ProjectStore,
  project: Project,
  input: z.output<typeof AnnotationInputSchema>,
  who?: HistoryWho,
) {
  return store.mutateWithEntry(
    project,
    input.kind === "drawing" ? "Add drawing" : "Add comment",
    async () => {
      const document = await store.document(project);
      if (input.id && document.annotations.some((note) => note.id === input.id))
        throw new HttpError(409, "A note with this id already exists.");
      const now = new Date().toISOString();
      const annotation = {
        ...input,
        id: input.id ?? randomUUID(),
        createdAt: now,
        updatedAt: now,
      };
      document.annotations.push(annotation);
      await store.writeDocument(project, document);
      return annotation;
    },
    who,
  );
}

function find(items: ReviewItem[], id: string) {
  const item = items.find((candidate) => candidate.id === id);
  if (!item) throw new HttpError(404, "Review note not found.");
  return item;
}

/**
 * The single owner of review state. Every change to a note's status, and every change to a
 * note's content that could race one (delete, edit, undo, redo), runs in one queue per project.
 */
export function createReviewService(store: ProjectStore) {
  const turns = new Map<string, { turn: ReviewTurn; assets?: AssetSnapshot }>();
  const queues = new Map<string, Promise<unknown>>();
  // An outside claim belongs to one MCP session, and expires on server restart.
  const external: ReviewTurn = {
    id: `external:${randomUUID()}`,
    kind: "external",
  };
  const outside: Cause = {
    actor: { kind: "agent", turn: external },
    how: "outside Cutroom",
  };

  const serialize = <T>(project: Project, work: () => Promise<T>) =>
    store.track(async () => {
      const pending = (queues.get(project.id) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => {
          store.assertCurrentFolder(project);
          return work();
        });
      queues.set(project.id, pending);
      try {
        return await pending;
      } finally {
        if (queues.get(project.id) === pending) queues.delete(project.id);
      }
    });

  // Leave the disk files authoritative. Reuse parsing only while their actual bytes match.
  const snapshots = new Map<
    string,
    { raw: string | null; ledgerRaw: string | null; state: ReviewFile }
  >();
  // Only a live save can vouch for which clips an edit carried along, and how far. Losing the
  // snapshot drops this evidence rather than guessing from another revision.
  const shiftedByEdit = new WeakMap<CutMark[], ReadonlyMap<string, number>>();
  const remember = (
    project: Project,
    raw: string | null,
    ledgerRaw: string | null,
    state: ReviewFile,
  ) => {
    snapshots.delete(project.path);
    snapshots.set(project.path, { raw, ledgerRaw, state });
    if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!);
  };
  const readOptional = (path: string) =>
    readFile(path, "utf8").catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });

  async function atomicWrite(
    project: Project,
    path: string,
    raw: string,
    origin?: string,
  ) {
    store.assertCurrentFolder(project);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, raw, { mode: 0o600, flag: "wx" });
      store.assertCurrentFolder(project);
      await rename(temporary, path);
      rememberTimelineWrite(path, () => fileContentVersion(raw), origin);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** Writes the ledger, when it changed, before review.json, so a rerun finds moved rows already there. */
  const writeState = async (
    project: Project,
    state: ReviewFile,
    origin?: string,
  ) => {
    store.assertCurrentFolder(project);
    const known = snapshots.get(project.path);
    const writeLedger = known?.state.ledger !== state.ledger;
    const raw =
      known && known.raw !== null && known.state.items === state.items
        ? known.raw
        : JSON.stringify({
            schemaVersion: 1,
            clipEdits: [],
            items: state.items,
          }) + "\n";
    const writeItems = known?.raw !== raw;
    if (writeLedger || writeItems)
      await mkdirWithinProjectAsync(
        project.path,
        await projectStatePath(project, ".cutroom", true),
      );
    let ledgerRaw = known?.ledgerRaw ?? null;
    if (writeLedger) {
      ledgerRaw =
        JSON.stringify({ schemaVersion: 1, ledger: state.ledger }) + "\n";
      await atomicWrite(
        project,
        await projectStatePath(project, REVIEW_LEDGER_PATH, true),
        ledgerRaw,
        origin,
      );
    }
    if (writeItems)
      await atomicWrite(
        project,
        await projectStatePath(project, REVIEW_STATE_PATH, true),
        raw,
        origin,
      );
    remember(project, raw, ledgerRaw, state);
  };

  const parse = <T>(
    schema: z.ZodType<T>,
    raw: string,
    path: string,
  ): T | undefined => {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ReviewFileError(path);
    }
    return schema.safeParse(json).data;
  };

  const readState = async (project: Project): Promise<ReviewFile> => {
    const [path, ledgerPath] = await Promise.all([
      projectStatePath(project, REVIEW_STATE_PATH, true),
      projectStatePath(project, REVIEW_LEDGER_PATH, true),
    ]);
    const [raw, ledgerRaw] = await Promise.all([
      readOptional(path),
      readOptional(ledgerPath),
    ]);
    const cached = snapshots.get(project.path);
    if (cached && cached.raw === raw && cached.ledgerRaw === ledgerRaw)
      return cached.state;
    const empty: Ledger = { targets: [], edits: [] };
    const saved =
      ledgerRaw === null
        ? empty
        : parse(LedgerFileSchema, ledgerRaw, REVIEW_LEDGER_PATH)?.ledger;
    if (!saved) throw new ReviewFileError(REVIEW_LEDGER_PATH);
    if (raw === null) {
      const state = { items: [], ledger: saved };
      remember(project, raw, ledgerRaw, state);
      return state;
    }
    const file = parse(ReviewFileSchema, raw, REVIEW_STATE_PATH);
    if (file && !file.clipEdits.length && !file.changes.length) {
      const state = { items: file.items, ledger: saved };
      remember(project, raw, ledgerRaw, state);
      return state;
    }
    const combined = file
      ? undefined
      : parse(CombinedFileSchema, raw, REVIEW_STATE_PATH);
    if (!file && !combined) throw new ReviewFileError();
    // Rows an earlier build kept in review.json join the ledger once: rows already moved keep
    // their ids, so a migration interrupted between the two writes is not repeated.
    const state: ReviewFile = file
      ? {
          items: file.items,
          ledger: migrateLedger(
            file.clipEdits,
            file.changes,
            writableLedger(saved),
          ),
        }
      : {
          items: combined!.items,
          ledger: ledgerRaw ? saved : combined!.ledger,
        };
    // Keep the bytes from before the first move. Later moves bring only an older build's own rows,
    // so one backup is enough and round trips between builds add no files.
    const backup = await projectStatePath(
      project,
      ".cutroom/review.v1.json",
      true,
    );
    if ((await readOptional(backup)) === null)
      await atomicWrite(project, backup, raw);
    // An older build rewrote the files. The previous snapshot cannot skip either migration write.
    snapshots.delete(project.path);
    await writeState(project, state);
    return state;
  };

  /**
   * The one place review status is derived and saved. Joins live note content with review.json in
   * the saved order, applies `change`, and persists the result, so a read never shows a transition
   * that is not saved. Once a note is sent, review.json's copy is the request: if its live content is
   * removed or no longer matches, the note becomes withdrawn, credited to `cause`.
   * Only call inside `serialize`.
   */
  const reconcileState = async (
    project: Project,
    cause = outside,
    change: (
      items: ReviewItem[],
      document: ProjectDocument,
      edits: readonly Entry[],
    ) => ReviewItem[] = (items) => items,
  ) => {
    // Review state first: an unreadable review.json must always win over an unreadable
    // cutroom.json, or history could run when it should be blocked.
    const state = await readState(project);
    const document = await store.document(project);
    const currentTurn = turns.get(project.id)?.turn.id;
    const annotations = new Map(
      document.annotations.map(({ status, position, ...content }) => [
        content.id,
        { content, status, position },
      ]),
    );
    const frames = new Map(
      state.items.map((item) => [item.id, item.framePath]),
    );
    const stored = new Set(state.items.map((item) => item.id));
    const entries = [
      ...state.items.flatMap((entry) => {
        const found = annotations.get(entry.id)?.content;
        const request =
          entry.review.status === "open" ? found : (entry.content ?? found);
        return request ? [{ ...entry, request, found }] : [];
      }),
      ...[...annotations.values()]
        .filter(({ content }) => !stored.has(content.id))
        .map(({ content, status }) => ({
          review: migrateLegacyStatus(status, content.updatedAt),
          instructions: [],
          request: content,
          found: content,
        })),
    ];
    const items = entries.map(
      ({ review, instructions, request, found }): ReviewItem => {
        const current = { review, instructions };
        const drift = !found
          ? "Removed"
          : sameContent(found, request)
            ? null
            : "Changed";
        const sent =
          review.status !== "open" &&
          unfinishedStatuses.some((status) => status === review.status);
        if (drift && sent)
          return {
            ...request,
            ...transition(
              current,
              { type: "withdraw", reason: `${drift} ${cause.how}` },
              cause.actor,
            ),
          };
        // A claim whose run has ended (finished, crashed, or a previous server) returns to the queue.
        if (
          review.status === "working" &&
          review.turnId !== currentTurn &&
          review.turnId !== external.id &&
          !review.turnId.startsWith(`${external.id}:`)
        )
          return {
            ...request,
            ...transition(
              current,
              { type: "release" },
              { kind: "agent", turn: external },
            ),
          };
        return { ...request, ...current };
      },
    );
    // A refused change still saves what reconciling found, without the refused change.
    let refusal: { error: unknown } | undefined;
    let next = items;
    try {
      next = change(items, document, state.ledger.edits);
    } catch (error) {
      refusal = { error };
    }
    const visible = new Set(next.map((item) => item.id));
    const acceptedNotes = new Set(
      next
        .filter((item) => item.review.status === "accepted")
        .map((item) => item.id),
    );
    const selections = new Map<Entry, Set<number>>();
    if (acceptedNotes.size) {
      for (const entry of state.ledger.edits) {
        if (
          entry.by !== "agent" ||
          entry.accepted === true ||
          !entry.noteIds.length ||
          !entry.noteIds.every((id) => acceptedNotes.has(id))
        )
          continue;
        const ordinals = new Set<number>();
        for (const member of members(state.ledger, entry))
          if (!member.accepted) ordinals.add(member.ordinal);
        if (ordinals.size) selections.set(entry, ordinals);
      }
    }
    const ledger = selections.size
      ? writableLedger(state.ledger)
      : state.ledger;
    acceptMembers(ledger, selections);
    const savedItems: ReviewFile["items"] = [
      ...next.map(({ review, instructions, ...content }) => ({
        id: content.id,
        review,
        instructions,
        ...(frames.get(content.id) && { framePath: frames.get(content.id) }),
        ...(review.status !== "open" && { content }),
      })),
      // Drafts removed by undo keep their entry in case redo brings them back.
      ...state.items.filter((item) => !visible.has(item.id)),
    ];
    const written = { ...state, ledger, items: savedItems };
    // Parsed and built objects can order their keys differently.
    if (ledger !== state.ledger || !sameContent(savedItems, state.items))
      await writeState(project, written);
    if (refusal) throw refusal.error;
    return {
      state: written,
      items: next.map((item) => {
        const framePath = frames.get(item.id);
        const position = annotations.get(item.id)?.position;
        return {
          ...item,
          ...reviewPosition(position),
          ...(framePath && { framePath }),
        };
      }),
    };
  };
  const reconcile = async (...args: Parameters<typeof reconcileState>) =>
    (await reconcileState(...args)).items;

  const update = (project: Project, change: Parameters<typeof reconcile>[2]) =>
    serialize(project, () => reconcile(project, outside, change));

  const noteRevision = (
    project: Project,
    id: string,
    edits: readonly Entry[],
  ) => {
    const history = store.readHistory(project)?.list();
    if (!history?.length) return;
    const linked = new Set<string>();
    for (const edit of edits)
      if (edit.historyId && edit.noteIds.includes(id))
        linked.add(edit.historyId);

    // Work outside the review ledger still uses the latest project entry.
    if (!linked.size) return history.at(-1)?.id;
    return history.findLast((entry) => !entry.undone && linked.has(entry.id))
      ?.id;
  };

  /** Changes a draft's content. Submitted notes only change through review actions. */
  const changeDraft = (
    project: Project,
    id: string,
    label: string,
    change: (annotations: Annotation[], index: number) => Annotation[],
    who?: HistoryWho,
  ) =>
    serialize(project, async () => {
      const [item] = (await reconcile(project)).filter(
        (candidate) => candidate.id === id,
      );
      if (item && item.review.status !== "open")
        throw new HttpError(
          409,
          "This note has been sent. Withdraw it instead, so the reason is recorded.",
        );
      return store.mutate(
        project,
        label,
        async () => {
          const document = await store.document(project);
          const index = document.annotations.findIndex(
            (annotation) => annotation.id === id,
          );
          if (index < 0) throw new HttpError(404, "Annotation not found.");
          document.annotations = change(document.annotations, index);
          await store.writeDocument(project, document);
          const saved = document.annotations.find(
            (annotation) => annotation.id === id,
          );
          if (!saved) return;
          const { position, ...note } = saved;
          return { ...note, ...reviewPosition(position) };
        },
        who,
      );
    });

  /**
   * The agent behind a request. A conversation's token only acts on the project whose run it
   * belongs to, while that run is active; anything else is refused rather than guessed.
   */
  const authorize = (token: string | undefined, projectId?: string) => {
    if (
      token === undefined ||
      token === "external" ||
      isExternalHistoryCredential(token)
    )
      return;
    const turn =
      projectId === undefined
        ? [...turns.values()].find(
            ({ turn }) => turn.kind === "message" && turn.token === token,
          )?.turn
        : turns.get(projectId)?.turn;
    if (turn?.kind !== "message" || turn.token !== token)
      throw new HttpError(409, "No Cutroom run is active for this project.");
    return turn;
  };
  const agent = (
    project: Project,
    token: string | undefined,
  ): Extract<ReviewActor, { kind: "agent" }> => {
    const turn = authorize(token, project.id);
    if (token && isExternalHistoryCredential(token))
      return {
        kind: "agent",
        turn: { ...external, id: `${external.id}:${agentSessionKey(token)}` },
      };
    return { kind: "agent", turn: turn ?? external };
  };

  /** Project the active history onto the ledger. Undo changes visibility, never approval. */
  const readLedger = async (project: Project, ledger: Ledger) => {
    const history = await store.historyIfAvailable(project);
    if (!history)
      return {
        history,
        // Only show rows we can verify without knowing which entries were undone.
        entries: ledger.edits.filter((entry) => entry.historyId === undefined),
        movements: ledger.movements?.filter(
          (step) => step.historyId === undefined,
        ),
      };
    const undone = new Set(
      history
        .list()
        .filter((entry) => entry.undone)
        .map((entry) => entry.id),
    );
    return {
      history,
      entries: [...activeEntries(ledger, undone)],
      movements: ledger.movements?.filter(
        (step) => !step.historyId || !undone.has(step.historyId),
      ),
    };
  };

  type ChangedComposition = {
    composition: string;
    before: ClipVersions;
    after: ClipVersions;
    changed: Set<string | null>;
    baselines?: ClipVersions;
  };
  const recordEdits = async (
    project: Project,
    state: ReviewFile,
    changes: ChangedComposition[],
    actor: ReviewActor | undefined,
    noteIds: string[],
    entry: HistoryEntry | null,
    label?: string,
    batchLabels?: string[],
    origin?: string,
    frame?: number,
    marks?: CutMark[],
    cut: string[] = [],
    movement?: Movement,
  ) => {
    const ledger = writableLedger(state.ledger);
    const entryMarks = marks?.length ? marks : undefined;
    appendEdit(
      ledger,
      {
        historyId: entry?.id,
        label: entry?.label ?? "Edited source",
        frame: entryMarks?.[0]?.frame ?? frame,
        marks: entryMarks,
        cut: cut.length ? cut : undefined,
        at: new Date().toISOString(),
        by: actor ? "agent" : "human",
        agentName: actor
          ? ((actor.kind === "agent" ? actor.turn.name : undefined) ??
            (entry?.who.kind === "agent" ? entry.who.name : "Agent"))
          : undefined,
        noteIds,
      },
      changes.flatMap(({ composition, before, after, changed, baselines }) =>
        [...changed].map((key) => {
          const target = versionTarget(key);
          return {
            composition,
            ...target,
            label:
              target.clipId === null
                ? (label ?? `Edited ${composition} composition`)
                : undefined,
            before: actor
              ? (baselines?.get(key) ?? before.get(key) ?? missingSignature)
              : undefined,
            after: actor ? (after.get(key) ?? missingSignature) : undefined,
            accepted: !actor,
          };
        }),
      ),
      batchLabels,
      movement && { ...movement, composition: changes[0]!.composition },
    );
    await writeState(project, { ...state, ledger }, origin);
  };

  type AssetSnapshot = Map<
    string,
    Awaited<ReturnType<typeof compositionVersions>>
  >;
  const readAssets = async (project: Project): Promise<AssetSnapshot> => {
    const snapshot: AssetSnapshot = new Map();
    const directories = [""];
    for (const directory of directories) {
      for (const entry of await readdir(`${project.path}/${directory}`, {
        withFileTypes: true,
      })) {
        if (
          entry.name.startsWith(".") ||
          ["node_modules", "renders"].includes(entry.name)
        )
          continue;
        const path = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) directories.push(path);
        else if (entry.isFile() && /\.html?$/i.test(entry.name))
          snapshot.set(path, await compositionVersions(project, path));
      }
    }
    return snapshot;
  };
  /**
   * `sources` records every changed clip, for both direct and agent edits.
   * Otherwise only replaced files count, and only for an agent: watchers cannot tell manual
   * source saves from agent saves.
   */
  const recordAssets = async (
    project: Project,
    before: AssetSnapshot,
    after: AssetSnapshot,
    actor: Extract<ReviewActor, { kind: "agent" }> | undefined,
    sources = false,
    commit?: { id: string | undefined },
  ) => {
    if (!actor && !sources) return;
    const changes = [...after].flatMap(([path, next]) => {
      const previous = before.get(path);
      if (!previous) return [];
      // A reference being authored is a source edit. Compare files already referenced before
      // this revision, so owner source edits cannot turn into agent asset replacements.
      const changed = new Set(
        sources
          ? [...previous.versions.keys(), ...next.versions.keys()].filter(
              (id) => previous.versions.get(id) !== next.versions.get(id),
            )
          : [...next.references]
              .filter(([, paths]) =>
                [...paths].some(
                  (path) =>
                    previous.mediaFiles.has(path) &&
                    next.mediaFiles.has(path) &&
                    previous.mediaFiles.get(path) !== next.mediaFiles.get(path),
                ),
              )
              .map(([id]) => id),
      );
      return changed.size ? [{ path, previous, next, changed }] : [];
    });
    if (!changes.length) return;
    const { items, state } = await reconcileState(project);
    const { history, entries } = await readLedger(project, state.ledger);
    const entry = commit
      ? history?.list().find(({ id }) => id === commit.id)
      : history &&
        (await store.serializeMutation(project, async () => {
          // A checkpoint closes open windows. Wait for admitted app writes to finish first.
          await history.checkpoint();
          return history.list().at(-1);
        }));
    const noteIds = actor
      ? items
          .filter(
            (item) =>
              item.review.status === "working" &&
              item.review.turnId === actor.turn.id,
          )
          .map((item) => item.id)
      : [];
    await recordEdits(
      project,
      state,
      changes.map(({ path, previous, next, changed }) => ({
        composition: path,
        before: previous.versions,
        after: next.versions,
        changed,
        baselines: actor
          ? pendingBaselines(state.ledger, entries, path, next.versions)
          : undefined,
      })),
      actor,
      noteIds,
      entry ?? null,
    );
  };
  const observeAssets = (project: Project) => {
    // Only a running conversation can claim direct file writes. Its first scan
    // establishes the baseline and its last scan catches writes still in flight.
    const active = turns.get(project.id);
    if (!active) return Promise.resolve();
    return serialize(project, async () => {
      const after = await readAssets(project);
      if (active.assets)
        await recordAssets(project, active.assets, after, {
          kind: "agent",
          turn: active.turn,
        });
      active.assets = after;
    });
  };

  const savedFor = async (
    project: Project,
    composition: string,
    captions: ReadonlyMap<string, string>,
  ) =>
    readSaved(
      project,
      composition,
      captions,
      (await store.document(project)).timelines[composition],
    );
  const versionsFor = async (
    project: Project,
    ledger: Ledger,
    paths: Iterable<string>,
  ) =>
    new Map(
      await Promise.all(
        [...paths].map(async (path) => {
          const { versions, captions } = await compositionVersions(
            project,
            path,
          );
          const parts = ledger.targets.some(
            ({ composition, part }) =>
              composition === path && part !== undefined,
          )
            ? savedParts(await savedFor(project, path, captions))
            : [];
          return [path, new Map([...versions, ...parts])] as const;
        }),
      ),
    );

  type ChangeScope = "summary" | "all" | "human" | "review";
  const clipChanges = async (
    project: Project,
    composition: string,
    scope: ChangeScope,
    keys?: ReadonlySet<string>,
    includeShifts = false,
  ) => {
    const detail = scope !== "summary";
    try {
      const {
        state: { ledger },
      } = await reconcileState(project);
      const path = posix.normalize(composition.replaceAll("\\", "/"));
      const { entries: active, movements } = await readLedger(project, ledger);
      // The unselected Inspector shows only "Yours". Skip resolving agent
      // changes against the source and expanding all the clips they touched.
      const entries =
        scope === "human"
          ? active.filter((entry) => entry.by === "human")
          : active;
      const paths = new Set<string>();
      // The timeline only needs source signatures from its own composition.
      for (const entry of entries) {
        if (keys || entry.by !== "agent" || entry.accepted === true) continue;
        for (const composition of compositionsOf(ledger, entry))
          if (detail || composition === path) paths.add(composition);
      }
      const versions = await versionsFor(project, ledger, paths);
      const agentChanges = new Set<string>();
      const agentMarks: AgentMark[] = [];
      const steps =
        movements?.filter((step) => step.composition === path) ?? [];
      const projected =
        keys || scope === "human" ? undefined : projectedMarks(entries, steps);
      const split = new Map<string, number>();
      for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i]!;
        for (const [parent, child] of step.splits)
          if (
            !split.has(parent) &&
            (split.has(child) || versions.get(path)?.has(child))
          )
            split.set(parent, step.number);
      }
      let position = 0;
      const advance = (through: number) => {
        while (position < steps.length && steps[position]!.number <= through) {
          const step = steps[position++]!;
          for (const [original, child] of step.splits)
            if (agentChanges.has(original)) agentChanges.add(child);
          for (const id of step.removed) agentChanges.delete(id);
        }
      };
      const reviewEntries: string[] = [];
      const humanShifts = new Map<string, number>();
      const clipEdits: PlacedEdit[] = [];
      const latest = new Map<string | null, PlacedEdit>();
      const compositions = new Map<string, PlacedEdit>();
      // Another timeline is an equal, so its edits are listed only where this one plays it.
      let played: Promise<Set<string>> | undefined;
      for (const entry of entries) {
        if (keys && !keys.has(entry.id)) continue;
        const local = compositionsOf(ledger, entry).has(path);
        if (local) reviewEntries.push(entry.id);
        if (includeShifts && local && entry.marks) {
          for (const [id, by] of shiftedByEdit.get(entry.marks) ?? [])
            humanShifts.set(id, (humanShifts.get(id) ?? 0) + by);
        }
        if (
          !detail &&
          (!local || entry.by !== "agent" || entry.accepted === true)
        )
          continue;
        const projectMarks =
          local && entry.by === "agent" && entry.accepted !== true;
        if (projectMarks) advance(entry.through ?? 0);
        const cutMarks =
          (projectMarks && projected?.get(entry)) || entryMarks(entry);
        let frames =
          scope === "review" && projectMarks
            ? cutMarks.map(({ frame }) => frame)
            : undefined;
        let marked = false;
        for (const member of members(ledger, entry)) {
          const { composition, clipId } = member.target;
          if (keys) {
            if (composition === path)
              latest.set(clipId, describeMember(member, false));
            continue;
          }
          if (
            !detail &&
            (composition !== path ||
              (clipId === null && cutMarks.length === 0) ||
              (clipId !== null &&
                agentChanges.has(clipId) &&
                (marked || !cutMarks.length)))
          )
            continue;
          const unresolved = pending(member);
          const resolved =
            unresolved &&
            !(
              composition === path &&
              clipId !== null &&
              (split.get(clipId) ?? 0) > (entry.through ?? 0)
            ) &&
            sourceResolved(member, versions.get(composition));
          if (composition === path) {
            if (unresolved && !resolved) {
              // A clip the ripple only cut is marked by its cut frame, not its length.
              if (clipId !== null && !entry.cut?.includes(clipId))
                agentChanges.add(clipId);
              if (!marked) {
                marked = true;
                const label = shownLabel(entry.label);
                for (const mark of cutMarks)
                  agentMarks.push({ ...mark, label });
              }
            }
            if (detail) {
              const row: PlacedEdit = describeMember(member, resolved);
              if (projectMarks && row.frame !== undefined) {
                row.frame = cutMarks[0]?.frame;
                // Review groups a history entry into one row. Carry its cuts
                // once, on the first member that still needs review.
                if (frames && pendingEdit(row)) {
                  row.frames = frames;
                  if (entry.historyId) frames = undefined;
                }
              }
              clipEdits.push(row);
            }
            continue;
          }
          if (
            isTimelinePath(composition) &&
            !(await (played ??= playedCompositions(project.path, path))).has(
              composition,
            )
          )
            continue;
          const key = JSON.stringify([
            entry.historyId ?? memberId(member),
            composition,
          ]);
          if (!compositions.has(key) || (unresolved && !resolved))
            compositions.set(key, {
              ...describeMember(member, resolved),
              batchLabels: undefined,
              clipId: null,
              label: `Edited ${composition} composition`,
            });
        }
      }
      advance(Infinity);
      return {
        agentChanges: [...agentChanges],
        agentMarks: agentMarks.toSorted((a, b) => a.frame - b.frame),
        reviewEntries,
        ...(humanShifts.size && { humanShifts: [...humanShifts] }),
        ...(detail && {
          clipEdits: keys
            ? [...latest.values()]
            : [...clipEdits, ...compositions.values()],
        }),
      };
    } catch (error) {
      if (error instanceof ReviewFileError)
        return {
          agentChanges: [],
          agentMarks: [],
          reviewEntries: [],
          ...(detail && { clipEdits: [] }),
        };
      throw error;
    }
  };

  /**
   * Moves what review keeps outside history for a timeline whose file moved: the copy of each sent
   * note, so the note does not read as changed, and the clips agents edited there. The timeline's
   * view settings follow too. Only call inside `serialize`.
   */
  const moveTimelineState = async (
    project: Project,
    from: string,
    to: string,
  ) => {
    await projectViews.moveTimeline(project, from, to);
    const state = await readState(project);
    const items = state.items.map((item) =>
      item.content?.compositionPath === from
        ? { ...item, content: { ...item.content, compositionPath: to } }
        : item,
    );
    const ledger = state.ledger.targets.some(
      ({ composition }) => composition === from,
    )
      ? {
          targets: state.ledger.targets.map((target) => ({
            ...target,
            composition: target.composition === from ? to : target.composition,
            baselines: [...target.baselines],
          })),
          // New entries, since what each one touched is cached by entry.
          edits: state.ledger.edits.map((edit) => ({ ...edit })),
          movements: state.ledger.movements?.map((step) =>
            step.composition === from ? { ...step, composition: to } : step,
          ),
        }
      : state.ledger;
    if (ledger !== state.ledger || !sameContent(items, state.items))
      await writeState(project, { items, ledger });
  };

  return {
    agent,
    authorize,
    observeAssets,
    /** API asset writers retain their request identity even during an agent turn. */
    editAssets: <T>(
      project: Project,
      token: string | undefined,
      work: () => Promise<T>,
      options: {
        sources?: boolean;
        historyId?: (result: T) => string | undefined;
      } = {},
    ) => {
      const active = turns.get(project.id);
      return serialize(project, async () => {
        authorize(token, project.id);
        if (!active && token === undefined && !options.sources) return work();
        const before = await readAssets(project);
        if (active?.assets)
          await recordAssets(project, active.assets, before, {
            kind: "agent",
            turn: active.turn,
          });
        const result = await work();
        const after = await readAssets(project);
        await recordAssets(
          project,
          before,
          after,
          token === undefined ? undefined : agent(project, token),
          options.sources,
          options.historyId && { id: options.historyId(result) },
        );
        if (active) active.assets = after;
        return result;
      });
    },
    /**
     * Renames a timeline with `work` and moves its review state and view settings to the new path.
     * Unreadable review state refuses first, since the rename could not carry it.
     */
    renameTimeline: <T extends { composition: string }>(
      project: Project,
      token: string | undefined,
      from: string,
      work: () => Promise<T>,
    ) =>
      serialize(project, async () => {
        authorize(token, project.id);
        await readState(project);
        const result = await work();
        if (result.composition !== from)
          await moveTimelineState(project, from, result.composition);
        return result;
      }),
    /** Source and timeline edits share the review queue, so accepting cannot race attribution. */
    editComposition: <T>(
      project: Project,
      composition: string,
      token: string | undefined,
      work: () => Promise<{ value: T; entry: HistoryEntry | null }>,
      noteId?: string,
      options: {
        create?: boolean;
        label?: string | ((result: T) => string);
        batchLabels?: (result: T) => string[] | undefined;
        frame?: (result: T) => number | undefined;
        marks?: (result: T) => CutMark[] | undefined;
        movement?: (result: T) => Movement | undefined;
        /** Clips the edit only carried along, and by how many frames. */
        shiftedClips?: (result: T) => ReadonlyMap<string, number> | undefined;
        unchangedClipIds?: (result: T) => ReadonlySet<string>;
        cutClipIds?: (result: T) => ReadonlySet<string>;
        /** Attach the review state before another edit can enter the project queue. */
        withSummary?: (
          result: T,
          summary: Awaited<ReturnType<typeof clipChanges>>,
        ) => T;
        origin?: string;
      } = {},
    ) =>
      serialize(project, async () => {
        authorize(token, project.id);
        await projectWritePath(project, composition, {
          allowMissing: options.create,
        });
        composition = posix.normalize(composition.replaceAll("\\", "/"));
        const finish = async (value: T) =>
          options.withSummary
            ? options.withSummary(
                value,
                await clipChanges(project, composition, "summary"),
              )
            : value;
        let review: Awaited<ReturnType<typeof reconcileState>>;
        let before: ClipVersions = new Map();
        let savedBefore: Saved | undefined;
        try {
          review = await reconcileState(project);
          if (!options.create) {
            const read = await compositionVersions(project, composition);
            before = read.versions;
            if (token !== undefined)
              savedBefore = await savedFor(project, composition, read.captions);
          }
        } catch (error) {
          // Broken review metadata cannot stop repairing source or using the timeline.
          if (
            error instanceof ReviewFileError ||
            error instanceof ProjectDocumentError
          )
            return finish((await work()).value);
          throw error;
        }
        const actor = token === undefined ? undefined : agent(project, token);
        const claimed = actor
          ? review.items.filter(
              (item) =>
                item.review.status === "working" &&
                item.review.turnId === actor.turn.id,
            )
          : [];
        if (noteId !== undefined && !claimed.some((item) => item.id === noteId))
          throw new HttpError(
            409,
            "The edit's note must be claimed by this run.",
          );
        if (claimed.length > 1 && noteId === undefined)
          throw new HttpError(
            409,
            "Pass noteId to identify which claimed note this edit addresses.",
          );
        const noteIds =
          noteId === undefined ? claimed.map((item) => item.id) : [noteId];
        const { state } = review;
        const entries = actor
          ? (await readLedger(project, state.ledger)).entries
          : [];
        const { value, entry } = await work();
        try {
          const { versions: after, captions } = await compositionVersions(
            project,
            composition,
          );
          const changed = new Set<string | null>();
          for (const [id, sig] of after)
            if (before.get(id) !== sig) changed.add(id);
          for (const id of before.keys()) if (!after.has(id)) changed.add(id);
          // Caption words, markers and track settings are saved outside the page.
          if (savedBefore && !changed.size) {
            const saved = await savedFor(project, composition, captions);
            if (!Bun.deepEquals(savedBefore, saved)) {
              const partsBefore = savedParts(savedBefore);
              const partsAfter = savedParts(saved);
              for (const key of changedParts(partsBefore, partsAfter))
                changed.add(key);
              for (const [key, version] of partsBefore)
                before.set(key, version);
              for (const [key, version] of partsAfter) after.set(key, version);
            }
          }
          const shifted = options.shiftedClips?.(value);
          for (const id of shifted?.keys() ?? []) changed.delete(id);
          for (const id of options.unchangedClipIds?.(value) ?? [])
            changed.delete(id);
          const movement = options.movement?.(value);
          if (
            !changed.size &&
            (!movement ||
              !state.ledger.edits.some(
                (edit) => edit.by === "agent" && edit.accepted !== true,
              ))
          )
            return finish(value);
          const cutClipIds = options.cutClipIds?.(value);
          const cut = [...changed].filter(
            (id): id is string => id !== null && !!cutClipIds?.has(id),
          );
          const marks = options.marks?.(value);
          if (!actor && shifted && marks) shiftedByEdit.set(marks, shifted);
          await recordEdits(
            project,
            state,
            [
              {
                composition,
                before,
                after,
                changed,
                baselines: pendingBaselines(
                  state.ledger,
                  entries,
                  composition,
                  before,
                ),
              },
            ],
            actor,
            noteIds,
            entry,
            typeof options.label === "function"
              ? options.label(value)
              : options.label,
            options.batchLabels?.(value),
            options.origin,
            options.frame?.(value),
            marks,
            cut,
            movement,
          );
        } catch (error) {
          reportEditWarning(
            "Saved, but Cutroom could not record the review changes.",
            error,
          );
        }
        return finish(value);
      }),
    clipChanges: (project: Project, composition: string) =>
      serialize(project, async () => {
        const { clipEdits = [], agentChanges } = await clipChanges(
          project,
          composition,
          "all",
        );
        return { clipEdits, agentChanges };
      }),
    changeDetails: (project: Project, composition: string) =>
      serialize(
        project,
        async () =>
          (await clipChanges(project, composition, "review")).clipEdits ?? [],
      ),
    entryChanges: (
      project: Project,
      composition: string,
      entries: ReadonlySet<string>,
      includeShifts = false,
    ) =>
      serialize(project, async () => {
        const { clipEdits = [], humanShifts } = await clipChanges(
          project,
          composition,
          "all",
          entries,
          includeShifts,
        );
        return { clipEdits, humanShifts };
      }),
    changeSummary: (project: Project, composition: string) =>
      serialize(project, () => clipChanges(project, composition, "summary")),
    /** The projection and its attribution must describe the same admitted source edits. */
    readComposition: <T extends object>(
      project: Project,
      composition: string,
      read: () => Promise<T>,
      scope: ChangeScope = "all",
    ) =>
      serialize(project, async () => ({
        ...(await read()),
        ...(await clipChanges(project, composition, scope)),
      })),
    acceptChanges: (
      project: Project,
      editId?: string,
      composition?: string,
      row?: z.infer<typeof AcceptRowSchema>,
    ) =>
      serialize(project, async () => {
        let inRow: ((member: Member) => boolean) | undefined;
        if (row) {
          const { clipEdits = [] } = await clipChanges(
            project,
            row.composition,
            "all",
          );
          const selected =
            row.clipIds === undefined ? undefined : new Set(row.clipIds);
          const edits = clipEdits.filter(
            (edit) =>
              (edit.historyId ?? edit.id) === row.groupId &&
              (!selected ||
                (edit.clipId !== null && selected.has(edit.clipId))) &&
              pendingEdit(edit),
          );
          if (!edits.length) return 0;
          const ids = new Set(edits.map((edit) => edit.id));
          // Another composition's clips share one row, which carries the id of only one of them.
          const shared = new Set(
            edits.flatMap(({ composition }) =>
              composition === row.composition ? [] : [composition],
            ),
          );
          inRow = (member) =>
            ids.has(memberId(member)) ||
            (member.entry.historyId === row.groupId &&
              shared.has(member.target.composition));
        }
        const { state } = await reconcileState(project);
        const ledger = writableLedger(state.ledger);
        const { entries } = await readLedger(project, ledger);
        const paths = new Set<string>();
        for (const entry of entries) {
          if (
            editId === undefined &&
            (entry.by !== "agent" || entry.accepted === true)
          )
            continue;
          if (
            composition !== undefined &&
            !compositionsOf(ledger, entry).has(composition)
          )
            continue;
          for (const member of members(ledger, entry)) {
            if (editId !== undefined && memberId(member) !== editId) continue;
            if (inRow && !inRow(member)) continue;
            if (
              composition !== undefined &&
              member.target.composition !== composition
            )
              continue;
            if (member.accepted) {
              if (editId !== undefined) return;
              continue;
            }
            paths.add(member.target.composition);
          }
        }
        const versions = await versionsFor(project, ledger, paths);
        const selections = new Map<Entry, Set<number>>();
        // Accept All also settles rows whose clip is back as it was before the agent, such as a clip
        // an agent made and later removed. They show nothing to accept, but unsettled they would
        // stay in the ledger forever.
        const settled = new Map<Entry, Set<number>>();
        const all = editId === undefined && !inRow;
        let count = 0;
        for (const entry of entries) {
          if (entry.by !== "agent" || entry.accepted === true) continue;
          for (const member of members(ledger, entry)) {
            const { composition: path } = member.target;
            if (
              !pending(member) ||
              !versions.has(path) ||
              (editId !== undefined && memberId(member) !== editId) ||
              (inRow && !inRow(member))
            )
              continue;
            if (sourceResolved(member, versions.get(path))) {
              if (all)
                settled.set(
                  entry,
                  (settled.get(entry) ?? new Set()).add(member.ordinal),
                );
              continue;
            }
            const selected = selections.get(entry);
            if (selected) selected.add(member.ordinal);
            else selections.set(entry, new Set([member.ordinal]));
            count++;
          }
        }
        if (editId !== undefined && count === 0)
          throw new HttpError(409, "This change is no longer pending review.");
        if (count || settled.size) {
          acceptMembers(ledger, selections, settled);
          await writeState(project, { ...state, ledger });
        }
        return count;
      }),
    /** Waits for in-flight review changes, so a read never shows an undo half done. */
    list: (project: Project) => serialize(project, () => reconcile(project)),
    /** An attachment may arrive after the note was sent, accepted, or undone. It changes no request. */
    attachFrame: (project: Project, id: string, framePath: string) =>
      serialize(project, async () => {
        await reconcile(project);
        const state = await readState(project);
        if (!state.items.some((item) => item.id === id))
          throw new HttpError(404, "Review note not found.");
        await writeState(project, {
          ...state,
          items: state.items.map((item) =>
            item.id === id ? { ...item, framePath } : item,
          ),
        });
      }),
    async act(
      project: Project,
      id: string,
      action: ReviewAction,
      actor: ReviewActor,
      expectedReview?: Review,
    ) {
      const items = await update(project, (items, document, edits) => {
        const stamped =
          action.type === "complete" && action.revision === undefined
            ? { ...action, revision: noteRevision(project, id, edits) }
            : action;
        const {
          review,
          instructions: _instructions,
          ...request
        } = find(items, id);
        if (expectedReview && !sameContent(review, expectedReview))
          throw new HttpError(
            409,
            "This note changed. Check the latest version before trying again.",
          );
        const found = document.annotations.find(
          (annotation) => annotation.id === id,
        );
        // Restoring re-queues what was sent, so the live note must match it again.
        if (stamped.type === "restore") {
          const {
            status: _status,
            position: _position,
            ...content
          } = found ?? {};
          if (!found || !sameContent(content, request))
            throw new HttpError(
              409,
              "This note's content was removed or changed. Redo it before restoring the request.",
            );
        }
        return items.map((item) =>
          item.id === id
            ? { ...item, ...transition(item, stamped, actor) }
            : item,
        );
      });
      return find(items, id);
    },
    reorder: (
      project: Project,
      noteId: string,
      beforeId: string | null,
      actor: ReviewActor,
    ) =>
      update(project, (items) => {
        if (actor.kind === "agent" && actor.turn.kind !== "external")
          throw new HttpError(409, "Only the owner can reorder the queue.");
        const item = find(items, noteId);
        if (!unfinishedStatuses.some((status) => status === item.review.status))
          throw new HttpError(409, "Only unfinished notes can be reordered.");
        if (noteId === beforeId) return items;
        if (
          beforeId !== null &&
          !unfinishedStatuses.some(
            (status) => status === find(items, beforeId).review.status,
          )
        )
          throw new HttpError(409, "Move before an unfinished note.");
        const rest = items.filter((candidate) => candidate.id !== noteId);
        const at =
          beforeId === null
            ? rest.length
            : rest.findIndex((candidate) => candidate.id === beforeId);
        return [...rest.slice(0, at), item, ...rest.slice(at)];
      }),
    /** An agent's new request skips the draft state: it is already part of the work queue. */
    add: (
      project: Project,
      input: z.output<typeof ReviewAddSchema>,
      token: string | undefined,
      who?: HistoryWho,
    ) =>
      serialize(project, async () => {
        // Checked in the queue, so the run cannot end between the check and the add.
        agent(project, token);
        const { value: annotation } = await addAnnotation(
          store,
          project,
          AnnotationInputSchema.parse({ ...input, kind: "comment" }),
          who,
        );
        const items = await reconcile(project, outside, (items) =>
          items.map((item) =>
            item.id === annotation.id
              ? {
                  ...item,
                  review: { status: "queued", updatedAt: annotation.createdAt },
                }
              : item,
          ),
        );
        return find(items, annotation.id);
      }),
    edit: (
      project: Project,
      id: string,
      patch: z.output<typeof AnnotationPatchSchema>,
      who?: HistoryWho,
    ) =>
      changeDraft(
        project,
        id,
        "Update comment",
        (annotations, index) =>
          annotations.map((annotation, at) => {
            if (at !== index) return annotation;
            const next = {
              ...annotation,
              ...patch,
              updatedAt: new Date().toISOString(),
            };
            if (
              annotation.position &&
              (patch.time !== undefined ||
                patch.endTime !== undefined ||
                patch.compositionPath !== undefined)
            ) {
              next.time = patch.time ?? annotation.position.time;
              next.endTime = patch.endTime ?? annotation.position.endTime;
              delete next.position;
            }
            return next;
          }),
        who,
      ),
    remove: (project: Project, id: string, who?: HistoryWho) =>
      changeDraft(
        project,
        id,
        "Remove comment",
        (annotations, index) =>
          annotations.filter((_annotation, at) => at !== index),
        who,
      ),
    /** Reconcile sent notes under the same locks used by normal project edits. */
    replayHistory(
      project: Project,
      actor: ReviewActor,
      direction: "undo" | "redo",
      replay: (history: ProjectHistory) => Promise<HistoryResult>,
    ) {
      const unlessUnreadable = (error: unknown) => {
        if (!(error instanceof ProjectDocumentError)) throw error;
      };
      return serialize(project, () =>
        store.serializeMutation(project, async () => {
          const before = await reconcile(project).catch(unlessUnreadable);
          const result = await replay(await store.history(project));
          if (result.ok && result.entry && !result.repeated) {
            const { files } = result.entry;
            for (const file of files) {
              if (
                !isMediaItem(file.path) ||
                file.before === null ||
                file.after !== null
              )
                continue;
              const moved = files.find(
                (next) =>
                  next.before === null &&
                  next.after === file.before &&
                  isMediaItem(next.path),
              );
              if (moved) await moveSourceMarks(project, file.path, moved.path);
            }
            // A timeline renamed back or again takes its review state and view settings along.
            for (const file of files) {
              if (
                !isTimelinePath(file.path) ||
                file.before === null ||
                file.after !== null
              )
                continue;
              const moved = files.find(
                (next) =>
                  next.before === null &&
                  next.after === file.before &&
                  isTimelinePath(next.path),
              );
              if (moved)
                await moveTimelineState(project, file.path, moved.path).catch(
                  (error: unknown) => {
                    if (!(error instanceof ReviewFileError)) throw error;
                  },
                );
            }
          }
          const after = await reconcile(project, {
            actor,
            how: `by ${direction}`,
          }).catch(unlessUnreadable);
          const remaining = new Set(after?.map(({ id }) => id));
          const removedNotes =
            direction === "undo" && before && after
              ? before.filter(({ id }) => !remaining.has(id))
              : [];
          return {
            ...result,
            removedNotes,
            notesBefore: removedNotes.length ? before : undefined,
          };
        }),
      );
    },
    /**
     * Posting a message queues the new notes and returns the digest the agent reconciles first.
     * Call `end` when the run finishes, fails, or is cancelled so its claimed notes return to the queue.
     */
    async beginTurn(
      project: Project,
      turn: ReviewTurn,
      resuming?: readonly string[],
    ) {
      if (turns.has(project.id))
        throw new HttpError(
          409,
          "A conversation in this project is already working. Stop it or wait for it to finish.",
        );
      const active = { turn };
      turns.set(project.id, active);
      let ended = false;
      const end = async () => {
        if (ended) return;
        ended = true;
        const observed = observeAssets(project);
        if (turns.get(project.id) === active) turns.delete(project.id);
        try {
          await observed;
        } finally {
          await update(project, (items) => items);
        }
      };
      const human: ReviewActor = { kind: "human" };
      try {
        await observeAssets(project);
        const submitted = new Set(resuming);
        const items = await update(project, (items) =>
          items.map((item) => {
            if (item.review.status !== "open") return item;
            submitted.add(item.id);
            return { ...item, ...transition(item, { type: "send" }, human) };
          }),
        );
        return {
          digest: reviewDigest(project, items),
          submitted: items.filter(
            (item) => submitted.has(item.id) && item.review.status === "queued",
          ),
          end,
        };
      } catch (error) {
        if (error instanceof ReviewFileError)
          return {
            submitted: [],
            digest: `Review notes are unavailable: ${error.message} Do not change review status this turn.`,
            end,
          };
        ended = true;
        turns.delete(project.id);
        throw error;
      }
    },
  };
}

export type ReviewService = ReturnType<typeof createReviewService>;

function oneLine(value: string, limit = 160) {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** A compact view of every unfinished note, sent with each message so earlier requests are never forgotten. */
export function reviewDigest(project: Project, items: ReviewItem[]) {
  const unfinished = items.filter((item) =>
    unfinishedStatuses.some((status) => status === item.review.status),
  );
  if (!unfinished.length) return null;
  const lines = unfinished.map((item, index) => {
    const where = [
      `${item.time.toFixed(2)}s`,
      item.endTime !== undefined && `to ${item.endTime.toFixed(2)}s`,
      item.footageRemoved && "(footage removed, at the join)",
      item.compositionPath,
      item.elementId && `#${item.elementId}`,
      item.framePath && `frame ${item.framePath}`,
    ]
      .filter(Boolean)
      .join(" ");
    const review = item.review;
    const details = [
      ...item.instructions.map(
        (instruction) => `Owner added: ${oneLine(instruction.text)}`,
      ),
      review.status === "blocked" && `You asked: ${oneLine(review.question)}`,
      review.status === "done" &&
        `You noted: ${oneLine(review.note)} Awaiting the owner's review.`,
    ].filter((detail) => detail !== false);
    return [
      `${index + 1}. [${review.status}] ${item.id} · ${item.kind} at ${where} · "${oneLine(item.body)}"`,
      ...details.map((detail) => `   ${detail}`),
    ].join("\n");
  });
  return [
    `Review queue for project ${project.id}: ${unfinished.length} unfinished ${unfinished.length === 1 ? "note" : "notes"} in the owner's order.`,
    ...lines,
    "Reconcile this message with the queue before anything else. Newer intent wins: when the message cancels or replaces a note, call review_withdraw with a short reason instead of doing it (for a replacement, add the new request with review_add and pass its ID as replacedBy). If the message answers a blocked note, call review_claim with that answer and continue. Then work through the queued notes in order: review_claim when you start one, review_complete with a short note when it is finished, and review_block with a question when you need the owner. Notes you do not finish stay queued; never drop one silently. Use review_list for drawings and full detail.",
  ].join("\n");
}

/** Compares note content regardless of key order, as saved by different files. */
function sameContent(a: object, b: object) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b) && a.length === 0 && b.length === 0)
    return true;
  const canonical = (value: object) =>
    JSON.stringify(value, (_key, inner: unknown) =>
      inner && typeof inner === "object" && !Array.isArray(inner)
        ? Object.fromEntries(
            Object.entries(inner).sort(([x], [y]) => x.localeCompare(y)),
          )
        : inner,
    );
  return canonical(a) === canonical(b);
}
