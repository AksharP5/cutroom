import { sameRate } from "../../shared/projectFormat";
import { z } from "zod";
import { create } from "zustand";
import {
  TimelineError,
  apply,
  applyAll,
  canonicalTimeline,
  copyClips,
  randomClipId,
} from "../../shared/timeline/apply";
import { putUnderCaptions } from "../../shared/timeline/tracks";
import { clipsAtRate } from "../../shared/timeline/frameRate";
import type { ClipOrigin } from "../../shared/timeline/apply";
import { isTimelineErrorCode } from "../../shared/timeline/errors";
import { InspectorChangeSchema } from "../../shared/timeline/reviewChanges";
import type { InspectorChange } from "../../shared/timeline/reviewChanges";
import {
  AnimationFeedbackSchema,
  EDIT_HISTORY_HEADER,
  EDITOR_HISTORY_HEADER,
  GROUPED_EDIT_HEADER,
  TAB_ORIGIN_HEADER,
  TIMELINE_SAVE_ECHO_HEADER,
  CommandSchema,
  CLIPBOARD_PROJECTS,
  ClipboardSchema,
  TimelineViewSchema,
} from "../../shared/timeline/schema";
import type {
  Clip,
  Command,
  CommandInput,
  Timeline,
  TimelineView,
} from "../../shared/timeline/schema";
import {
  ApiError,
  api,
  json,
  onCommittedEntry,
  onEditWarning,
  tabOrigin,
} from "../api";
import type { ReadCache } from "../api";
import { agentSpans, clipName, trackRows } from "../timeline/math";
import type { FrameRange } from "../timeline/math";
import {
  keyframeTarget,
  pickKeyframes,
  setKeyframes,
} from "../timeline/keyframeGroup";
import {
  emptySelection,
  hasEditTarget,
  keyframeKey,
  lostSelection,
  pruneSelection,
} from "../timeline/selection";
import type { KeyframeKey, Selection } from "../timeline/selection";
import { reportEditorError, showToast, useWorkspace } from "../workspace";
import { formatTimecode } from "../../shared/timeline/timecode";
import { pasteAttributes } from "./pasteAttributes";
import {
  anchorsChanged,
  editAnchors,
  keepUnchanged,
  markerChangedReason,
  sameValue,
  undoOver,
} from "./anchors";
import {
  outsideChanges,
  outsideMessage,
  overwriteFeedback,
  countRemovedClips,
  rangeFeedback,
  removedNotice,
} from "./feedback";
import type { RemovedClips } from "./feedback";
import { editLabel, shownLabel } from "../../shared/timeline/labels";
import { isMediaItem, inMediaTrash } from "../../shared/media";
import { isTimelinePath } from "../../shared/sourcePaths";
import { ReviewItemSchema } from "../../shared/review";
import { seamsOf, showSeams } from "../timeline/seams";
import {
  clearRefusalMarks,
  refusalTargets,
  showRefusalMarks,
} from "../timeline/refusals";
import type { RefusalTargetInput } from "../timeline/refusals";
import {
  bumpRefusalEpoch,
  clearHudRefusal,
  currentRefusalEpoch,
  heldKeyEpoch,
  showHudRefusal,
} from "./hud";
import { closingTime } from "./talk";
import { transport, useTransport } from "./transport";
import { keepCaptionLines } from "./nearbyCaptions";
import { NearbyCaptionsSchema } from "../../shared/captionLines";
import { frameTime } from "../../shared/timeline/time";
import {
  dismissAnimationFeedback,
  showAnimationFeedback,
} from "./animationFeedback";
import { noteNumbers } from "../review";
import {
  dispatchNote,
  hasQueuedNoteChange,
  queueHistoryStep,
  queueNoteChange,
  savingScript,
  unobservedNoteHistory,
} from "./noteStore";
import { sameHeldKey } from "../keymap";
import type { HeldKey } from "../keymap";

/** The project's main timeline. */
export const ROOT_COMPOSITION = "index.html";

/** A composition as the Compositions list names it: index.html in full, others by file name. */
export const compositionName = (path: string) =>
  path === ROOT_COMPOSITION
    ? path
    : (path.split("/").at(-1) ?? path).replace(/\.html?$/i, "");

type Clipboard =
  | (z.infer<typeof ClipboardSchema> & {
      sourceId: string;
      fps: Timeline["fps"];
    })
  | ReturnType<typeof pickKeyframes>;
const clipboardByProject = new Map<string, Clipboard>();
const copiedClips = (
  { clips, fps }: Pick<Exclude<Clipboard, readonly unknown[]>, "clips" | "fps">,
  to: Timeline["fps"],
) => (sameRate(fps, to) ? clips : clipsAtRate(clips, fps, to));
// The edit queue only needs a snapshot while it is applying or replaying a paste.
const clipboards = new Map<string, readonly Clip[]>();
let clipboardTask = Promise.resolve();

const HistoryTargetSchema = z.object({ id: z.string(), label: z.string() });
const HistorySchema = z.object({
  historyUnavailable: z.string().optional(),
  canUndo: z.boolean(),
  canRedo: z.boolean(),
  nextUndo: HistoryTargetSchema.nullable(),
  nextRedo: HistoryTargetSchema.nullable(),
  entries: z.array(
    z.object({
      id: z.string(),
      undone: z.boolean(),
      undoes: z.string().optional(),
      /** If declined with Skip, Undo and Redo pass over it. */
      skipped: z.literal(true).optional(),
    }),
  ),
});
const emptyHistory: z.infer<typeof HistorySchema> = {
  canUndo: false,
  canRedo: false,
  nextUndo: null,
  nextRedo: null,
  entries: [],
};
const pendingEditHistory = { ...emptyHistory, canUndo: true };
let confirmedHistory = emptyHistory;
let unobservedTimelineHistory:
  { projectId: string; entryId: string } | undefined;
// Any owner write here, not only a timeline command, is the next Undo before history is read again.
/** Entries this tab wrote in the open project. A queued Undo may reach them before a press saw them. */
const committedHere = new Set<string>();
/** Undo presses waiting behind a note save, Script cut or source edit take the last entry this tab commits first. */
const awaitingReceipt = new Set<{ projectId: string; entryId?: string }>();
onCommittedEntry((projectId, entryId) => {
  for (const press of awaitingReceipt)
    if (press.projectId === projectId) press.entryId = entryId;
  if (useTimeline.getState().projectId !== projectId) return;
  committedHere.add(entryId);
  unobservedNoteHistory.delete(projectId);
  unobservedTimelineHistory = { projectId, entryId };
});
onEditWarning((projectId, warning) => {
  if (useTimeline.getState().projectId === projectId)
    showToast(warning, null, { tone: "info" });
});
const historyControls = (projectId: string) =>
  !confirmedHistory.historyUnavailable &&
  pending.some((edit) => edit.projectId === projectId)
    ? pendingEditHistory
    : confirmedHistory;
const TimelineEditsSchema = TimelineViewSchema.pick({ clipEdits: true }).extend(
  {
    humanShifts: z.array(z.tuple([z.string(), z.number()])).optional(),
  },
);
export function readReviewEntries(
  projectId: string,
  composition: string,
  entries: readonly string[],
  {
    signal,
    includeShifts,
  }: { signal?: AbortSignal; includeShifts?: boolean } = {},
) {
  return api(`${project(projectId)}/review/changes`, TimelineEditsSchema, {
    ...json("POST", { composition, entries, includeShifts }),
    signal,
  });
}
const HistoryReplaySchema = z.object({
  entry: z
    .object({
      id: z.string(),
      label: z.string(),
      files: z.array(
        z.object({
          path: z.string(),
          before: z.string().nullable(),
          after: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  view: TimelineViewSchema.nullish(),
  nearbyCaptions: NearbyCaptionsSchema.optional(),
  history: HistorySchema.optional(),
  message: z.string().optional(),
  skipped: z.object({ id: z.string(), label: z.string() }).optional(),
  kept: z
    .object({ count: z.number(), authors: z.array(z.string()) })
    .optional(),
  removedNotes: z.array(z.string()).optional(),
  notesBefore: z.array(ReviewItemSchema).optional(),
  /** The timelines the step changed, by file or by their settings. */
  timelines: z.array(z.string()).optional(),
  markersOnly: z.literal(true).optional(),
});
const UndoTogetherSchema = z.object({
  entryId: z.string(),
  withEntries: z.array(z.string()),
});
const HistoryConflictSchema = z.object({
  conflict: z.object({
    undoTogether: UndoTogetherSchema.optional(),
    skipEntryId: z.string().optional(),
    blocking: z
      .array(z.object({ author: z.object({ name: z.string() }) }))
      .optional(),
  }),
});
const historyPictures = new Map<
  string,
  { from: TimelineView; to: TimelineView; replay?: boolean }
>();

/** The commands of each keyboard edit, by history entry, so its Undo and Redo mark the same lanes. */
const seamReceipts = new Map<string, readonly Command[]>();

function rememberSeams(id: string, commands: readonly Command[]) {
  seamReceipts.set(id, commands);
  if (seamReceipts.size > 50)
    seamReceipts.delete(seamReceipts.keys().next().value!);
}

/** Marks the lanes a step of a keyboard edit changed, read from that edit's commands. */
function markStep(
  projectId: string,
  target: string | null | undefined,
  before: TimelineView | null | undefined,
  after: TimelineView | null | undefined,
) {
  markSeams(
    projectId,
    target ? seamReceipts.get(target) : undefined,
    before,
    after,
  );
}

function markSeams(
  projectId: string,
  commands: readonly Command[] | null | undefined,
  before: TimelineView | null | undefined,
  after: TimelineView | null | undefined,
) {
  if (!commands || !before || !after) return;
  if (before.composition !== after.composition) return;
  showSeams(
    projectId,
    after.composition,
    seamsOf(before.timeline, after.timeline, commands),
  );
}

/**
 * An Undo or Redo the engine has not answered yet, shown from the timelines around the edit it
 * takes back. Like a pending edit, it is reapplied over every newer answer until its own arrives.
 */
interface ShownStep {
  projectId: string;
  from: TimelineView;
  to: TimelineView;
  pressed: number;
}
/** Shown steps in press order. */
let stepsShown: ShownStep[] = [];
/** Counts edits and Undo and Redo presses, so a shown step goes under the edits made after it. */
let presses = 0;

function addStep(step: ShownStep) {
  stepsShown = [...stepsShown, step].sort((a, b) => a.pressed - b.pressed);
}

function dropStep(step: ShownStep) {
  stepsShown = stepsShown.filter((shown) => shown !== step);
}

/** Shows `target`'s step at once when its edit is remembered and later edits left it alone. */
function showStep(projectId: string, target: string, pressed: number) {
  const picture = historyPictures.get(target);
  if (!picture || confirmed?.projectId !== projectId) return null;
  // An unsaved edit made before the press may be what it takes back.
  if (
    pending.some(
      (edit) =>
        edit.projectId === projectId &&
        edit.pressed < pressed &&
        edit.undoneBy === undefined,
    )
  )
    return null;
  const before = shown(projectId);
  const step = { projectId, ...picture, pressed };
  addStep(step);
  const view = shown(projectId);
  if (view?.timeline === before?.timeline) {
    dropStep(step);
    return null;
  }
  useTimeline.setState({ view });
  markStep(projectId, target, before, view);
  return step;
}

/** An Undo or Redo pressed and not finished, with the entry it takes once that is known. */
interface QueuedStep {
  projectId: string;
  step: "undo" | "redo";
  known: boolean;
  target?: string;
  /** The edit it was pressed on while that saved, whose entry it takes. */
  takes?: Edit;
}
let queuedSteps: QueuedStep[] = [];

/**
 * The entry a press behind other Undo or Redo presses will take, from the history the editor
 * last read and the entries those presses take. Only a step in the same direction, after presses
 * whose entries are all known, over remembered edits of this tab, is predicted.
 */
function predictStep(projectId: string, step: "undo" | "redo") {
  const ahead = queuedSteps.filter((queued) => queued.projectId === projectId);
  if (ahead.some((queued) => queued.step !== step || !queued.known))
    return null;
  if (
    unobservedNoteHistory.has(projectId) ||
    pending.some(
      (edit) => edit.projectId === projectId && edit.undoneBy === undefined,
    )
  )
    return null;
  const taken = new Set(
    ahead.map(({ target, takes }) => target ?? takes?.historyId),
  );
  const { entries } = confirmedHistory;
  const own =
    unobservedTimelineHistory?.projectId === projectId
      ? unobservedTimelineHistory.entryId
      : undefined;
  // History read before this tab's newest edit misses it and may miss others saved just before
  // it. Each of those starts from the revision the one before it saved.
  // Walking only towards older edits ends even when an edit put back an earlier revision.
  if (own && !entries.some(({ id }) => id === own)) {
    if (step !== "undo") return null;
    let later: TimelineView | undefined;
    let listed = false;
    for (const [id, { from, to, replay }] of [...historyPictures].reverse()) {
      if (
        later
          ? replay ||
            from.composition !== later.composition ||
            from.revision !== later.revision
          : id !== own
      )
        continue;
      listed = entries.some((entry) => entry.id === id);
      if (listed) break;
      if (!taken.has(id)) return id;
      later = to;
    }
    if (!listed) return null;
  }
  let byId: Map<string, (typeof entries)[number]> | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (taken.has(entry.id) || entry.skipped) continue;
    if (step === "undo") {
      if (entry.undoes || entry.undone) continue;
      return historyPictures.has(entry.id) ? entry.id : null;
    }
    // A live edit after the undone ones ends Redo.
    if (!entry.undoes) {
      if (entry.undone) continue;
      return null;
    }
    if (entry.undone) continue;
    byId ??= new Map(entries.map((item) => [item.id, item]));
    const original = byId.get(entry.undoes);
    if (!original || original.undoes || !original.undone) continue;
    return historyPictures.has(entry.id) ? entry.id : null;
  }
  return null;
}

function rememberHistoryPicture(
  id: string,
  from: TimelineView,
  to: TimelineView,
  replay = false,
) {
  historyPictures.set(id, { from, to, replay });
  if (historyPictures.size > 50)
    historyPictures.delete(historyPictures.keys().next().value!);
}

function showHistoryChanges() {
  useTimeline.setState({ selection: emptySelection });
  useWorkspace.setState({ inspector: true });
}

interface Inspection {
  ids: ReadonlySet<string>;
  rows: InspectorChange[];
  entries: TimelineView["reviewEntries"];
}

/** The engine's timeline for the open composition, shared by the viewer, transport, and timeline. */
export const useTimeline = create(() => ({
  /** The project the views belong to; a read for another project is dropped. */
  projectId: null as string | null,
  /** The composition being edited; a read of another composition is dropped. */
  composition: ROOT_COMPOSITION,
  /** The compositions it was opened from, the root first. */
  parents: [] as readonly string[],
  /** The engine's last answer with the edits it has not answered yet applied on top. */
  view: null as TimelineView | null,
  /** Review can still show pending edits when authored source cannot produce a timeline. */
  failedRead: null as ApiError | null,
  /** Bumped on settled server reads so Review refreshes even when the open composition's view is unchanged. */
  reviewRevision: 0,
  inspection: null as Inspection | null,
  history: emptyHistory,
  /** Selected clip ids. A clip id names one clip for good, so an id is that clip or gone. */
  selection: emptySelection as Selection,
  /** The clip opened to show a row for each property it animates. Session state. */
  keyframeRows: null as string | null,
  /** Dragged edges snap to clip edges, the playhead, markers, and in and out. Session state. */
  snapping: true,
  /** Whether selection expands to a clip’s linked partners. Session state. */
  linkedSelection: true,
  /** What the Trim tool's comma and period do, switched with S. Session state. */
  trimKeys: "slip" as "slip" | "slide",
  /**
   * Frames the timeline should bring into view, a new object per request. `quiet` leaves the
   * agent's span there unmarked.
   */
  reveal: null as (FrameRange & { quiet?: true }) | null,
}));

export const measurementChanged =
  "The timeline changed during audio analysis. Try again.";

/** An edit as the user made it: commands built once, from the view they saw. */
interface Edit {
  projectId: string;
  composition: string;
  label: string;
  /** A mix depends on clips it never changes, such as the voice over a music bed. */
  measuredRevision?: string;
  /** Sent as they are, with every new piece named, so the server makes exactly what was shown. */
  commands: Command[];
  fps: Timeline["fps"];
  /** Clip ids the commands name. */
  uses: ReadonlySet<string>;
  /** Ids of the pieces the commands make. */
  creates: ReadonlySet<string>;
  /**
   * Changed clips and overwrite destination occupancy as shown, including empty ranges.
   * An edit only means the same thing while both remain unchanged.
   */
  anchors: ReturnType<typeof editAnchors>;
  gesture: boolean;
  held?: boolean;
  /** Made by a key, so it and its Undo and Redo mark the lanes they changed. */
  keyed?: boolean;
  /** Refusal epoch of the key press (or latest dropped dependent key press) that owns this edit. */
  epoch?: number;
  grouped?: boolean;
  failure: string | null;
  /** Resolves when this save has left the queue, including when it was refused. */
  saved: Promise<void>;
  /** The frame that shows the edit has been drawn. */
  onScreen: Promise<void>;
  /** Set when an edit that made a clip this one names was refused; it is taken back with that one. */
  dropped: boolean;
  /** Orders the edit among Undo and Redo presses. */
  pressed: number;
  /** The Undo press that takes this edit back while it saves. The edit is hidden from then on. */
  undoneBy?: number;
  /** The history entry its save recorded. */
  historyId?: string;
}

const project = (projectId: string) =>
  `/projects/${encodeURIComponent(projectId)}`;

let queue = Promise.resolve();
let compositionRequest = 0;
let pendingNavigation: { request: number; projectId: string } | null = null;
/** The open editor's lifetime, which its file events read the timeline under. */
let editorSignal: AbortSignal | undefined;

/** Monotonic count of timeline and composition opens, so async work from an earlier visit drops. */
export function currentCompositionEpoch() {
  return compositionRequest;
}

/** True while a navigation to an uncached composition is still loading and not yet shown. */
export function isNavigatingComposition(projectId: string) {
  return (
    pendingNavigation !== null &&
    pendingNavigation.request === compositionRequest &&
    pendingNavigation.projectId === projectId
  );
}
/** The engine's last answer for the open composition, which the shown view starts from. */
let confirmed: { projectId: string; view: TimelineView } | null = null;
export function savedView() {
  const { view } = useTimeline.getState();
  return view &&
    confirmed?.view.timeline === view.timeline &&
    confirmed.view.revision === view.revision
    ? view
    : null;
}
/** Tracks a notice named for having their sound cut, by composition, while the project is open. */
const toldTracks = new Map<string, Set<number>>();
export const tracksTold = (composition: string): ReadonlySet<number> =>
  toldTracks.get(composition) ?? new Set();

/** Says what an accepted edit left out or cut, and remembers the tracks it names. */
export function showEditNote(
  composition: string,
  notice: string,
  tracks: readonly number[] = [],
) {
  toldTracks.set(composition, new Set([...tracksTold(composition), ...tracks]));
  showToast(notice, null, { tone: "info", transient: true });
}
/** Only this tab's uninterrupted In/Out saves may carry a first-drop offer forward. */
let rangeEdits: { from: string; to: string } | undefined;
/** Each composition's last answer in the open project, so returning to one shows it at once. */
const answers = new Map<string, TimelineView>();
const EditorReadSchema = TimelineViewSchema.extend({
  inspector: z.array(InspectorChangeSchema).optional(),
});
let timelineReads: ReadCache<{
  view: TimelineView;
  inspector: InspectorChange[] | undefined;
}> = {};
let historyReads: ReadCache<typeof emptyHistory> = {};
/** Edits shown already and not yet answered, oldest first. */
let pending: Edit[] = [];
const pendingHistory = new Map<string, Set<Promise<unknown>>>();

type RepeatedCommand = Extract<
  Command,
  { type: "move" | "roll" | "slide" | "slip" | "slipClips" | "trim" }
>;

type OnEditApplied = (
  timeline: Timeline,
  commands: readonly Command[],
  origins: ReadonlyMap<string, ClipOrigin>,
  /** The same edit on the timeline at the press, before any outside changes. */
  projected: Timeline,
) => void;

/** A held key can edit the same targets repeatedly before saving on release. */
interface HeldEdit {
  edit: Edit;
  physicalKey: HeldKey;
  key: string;
  before: Timeline;
  after: Timeline;
  combined: RepeatedCommand[];
  onApply: OnEditApplied | undefined;
  updateFeedback: (
    commands: readonly Command[],
    before: Timeline,
    after: Timeline,
    removed: RemovedClips,
  ) => void;
  invalidated: boolean;
  start: () => void;
  result: Promise<boolean>;
}

let heldEdit: HeldEdit | null = null;

export function hasPendingTimelineSaves() {
  return pending.length > 0 || pendingHistory.size > 0;
}

export function finishHeldEdit(physicalKey?: HeldKey) {
  const hold = heldEdit;
  if (!hold || (physicalKey && !sameHeldKey(hold.physicalKey, physicalKey)))
    return;
  heldEdit = null;
  try {
    const { before, after, edit, combined } = hold;
    if (edit.commands.length === combined.length) return;
    edit.grouped = true;
    edit.label = editLabel(
      combined,
      before,
      edit.label,
      "history",
      useTimeline.getState().view?.size,
    );
    edit.anchors = editAnchors(before, after, edit.commands);

    let created = false;
    const removed: RemovedClips = new Map();
    const projected = applyAll(before, combined, {
      clipboards,
      composition: edit.composition,
      frameSize: useTimeline.getState().view?.size,
      onCreate: () => {
        created = true;
      },
      onRippleCut: countRemovedClips(removed),
    });
    hold.updateFeedback(combined, before, after, removed);
    // An overwrite or source boundary can give merged commands a different result.
    if (
      !created &&
      JSON.stringify(canonicalTimeline(projected)) ===
        JSON.stringify(canonicalTimeline(after))
    )
      edit.commands = combined;
  } catch (error) {
    if (!(error instanceof TimelineError)) throw error;
    // The queued steps were admitted separately. Keep them when their sum is refused.
  } finally {
    hold.start();
  }
}

function repeatedEdit(physicalKey: string, commands: Command[]) {
  const eligible = (command: Command): command is RepeatedCommand =>
    command.type === "move" ||
    command.type === "roll" ||
    command.type === "slide" ||
    command.type === "slip" ||
    command.type === "slipClips" ||
    command.type === "trim";
  if (!commands.every(eligible)) return;
  const targets = commands.map((command) => {
    if (command.type === "trim") {
      const { to, ...target } = command;
      return target;
    }
    const { by, ...target } = command;
    return target;
  });
  return { key: JSON.stringify([physicalKey, targets]), commands };
}

/** The header toast this queue last showed, cleared by the next edit that lands. */
let lastToast = "";
let dismissRipple = () => {};
/** What the saves of a burst cut beyond their targets, told once the burst lands. */
let queuedNotice: {
  removed: RemovedClips;
  extras: string[];
  /** Each history entry that made part of the notice, with the revision it saved. */
  edits: Map<string, string | undefined>;
} | null = null;
let shownOutside: { target?: string; dismiss: () => void } | undefined;
let rippleRevision: string | null = null;
let historyHead: string | undefined;
let rippleHistory: string | undefined;
let outsideTimer: ReturnType<typeof setTimeout> | undefined;
let outsideStarted = 0;
let outsideClips = new Map<string, string>();
let outsideFrames = new Set<number>();
let outsideActors = new Set<string>();
let outsideTarget: string | null | undefined;
let outsideTargetAuthor: string | undefined;

function dismissOutside() {
  shownOutside?.dismiss();
  shownOutside = undefined;
}

function clearOutsideNotice() {
  clearTimeout(outsideTimer);
  outsideStarted = 0;
  outsideClips = new Map();
  outsideFrames = new Set();
  outsideActors = new Set();
  outsideTarget = undefined;
  outsideTargetAuthor = undefined;
}

let refusedAt = 0;
let refused = "";

function isRefusal(error?: unknown) {
  return (
    error === undefined ||
    error instanceof TimelineError ||
    (error instanceof ApiError &&
      error.status === 422 &&
      isTimelineErrorCode(error.code))
  );
}

/**
 * A refused non-keyboard edit answers in one neutral sentence that leaves on its own, or sooner
 * at the next press or key. Anything else failed: it shows red and stays until something
 * replaces it.
 */
function showRefusal(error?: unknown) {
  const refusal = isRefusal(error);
  refusedAt = performance.now();
  refused = refusal ? lastToast : "";
  showToast(lastToast, null, {
    tone: refusal ? "info" : "error",
    transient: refusal,
  });
}

/**
 * A refusal answers the press that made it. The next shortcut or press answers for itself,
 * so it clears one shown before that event began, even when a control's own listener ran first.
 */
export function clearRefusal(event: Event) {
  const { toast } = useWorkspace.getState();
  if (toast && toast === refused && refusedAt < event.timeStamp) showToast("");
}

function canShowKeyRefusal(
  projectId: string,
  composition: string | undefined,
  epoch: number,
) {
  if (epoch !== currentRefusalEpoch()) return false;
  const current = useTimeline.getState();
  if (current.projectId !== projectId) return false;
  if (composition !== undefined && current.view?.composition !== composition)
    return false;
  if (typeof document !== "undefined") {
    if (document.querySelector("dialog[open]")) return false;
    if (
      document.activeElement instanceof Element &&
      document.activeElement.closest(
        "input, textarea, select, [contenteditable]:not([contenteditable=false]), dialog, [role=dialog]",
      )
    )
      return false;
  }
  return true;
}

/**
 * Shows a keyboard refusal in the viewer HUD and marks its target clips/edges (or clears any
 * previous refusal marks when targetless), discarding stale async refusals silently.
 */
export function showKeyRefusal(
  projectId: string,
  composition: string | undefined,
  message: string,
  options?: {
    epoch?: number;
    timeline?: Timeline;
    target?: RefusalTargetInput;
  },
): boolean {
  const epoch = options?.epoch ?? currentRefusalEpoch();
  if (!canShowKeyRefusal(projectId, composition, epoch)) return false;
  if (!showHudRefusal(transport, message, epoch)) return false;
  bumpRefusalEpoch();
  if (composition !== undefined && options?.timeline && options.target) {
    showRefusalMarks(
      projectId,
      composition,
      refusalTargets(options.timeline, options.target),
    );
  } else {
    clearRefusalMarks();
  }
  return true;
}

const heldEditRefusal = "An agent changed those clips first.";

function invalidateHeldEdit(hold: HeldEdit | null) {
  if (!hold) return;
  hold.invalidated = true;
  if (hold.edit.keyed) {
    showKeyRefusal(
      hold.edit.projectId,
      hold.edit.composition,
      heldEditRefusal,
      {
        epoch: hold.edit.epoch,
        timeline: hold.before,
        target: { commands: hold.edit.commands },
      },
    );
    return;
  }
  lastToast = heldEditRefusal;
  showRefusal();
}

async function noticeOutside(
  projectId: string,
  before: TimelineView,
  after: TimelineView,
  { signal, clipsOnly }: { signal?: AbortSignal; clipsOnly?: boolean } = {},
) {
  let change = outsideChanges(before, after, clipsOnly);
  if (!change.timelineChanged) return;
  const known = new Set(before.reviewEntries);
  const entries = after.reviewEntries?.filter((entry) => !known.has(entry));
  const details = entries?.length
    ? await readReviewEntries(projectId, after.composition, entries, {
        signal,
        includeShifts: true,
      }).catch(() => null)
    : null;
  if (signal?.aborted || !isOpen(projectId, after.composition)) return;
  if (details?.clipEdits)
    change = outsideChanges(before, { ...after, ...details }, clipsOnly);
  if (!change.timelineChanged) return;
  if (!outsideStarted) outsideStarted = Date.now();
  for (const [id, kind] of change.changes) outsideClips.set(id, kind);
  const priorFrames = new Set(before.agentMarks?.map(({ frame }) => frame));
  for (const { frame } of after.agentMarks ?? [])
    if (!priorFrames.has(frame)) outsideFrames.add(frame);
  for (const edit of details?.clipEdits ?? [])
    if (edit.by === "agent" && edit.frame !== undefined)
      outsideFrames.add(edit.frame);
  outsideActors.add(change.actor);
  const added = new Map(
    details?.clipEdits
      ?.filter(({ by }) => by === "agent")
      .map(({ historyId, agentName }) => [historyId, agentName]),
  );
  const [[id, author] = []] = added;
  outsideTarget =
    added.size === 1 &&
    id &&
    (outsideTarget === undefined || outsideTarget === id)
      ? id
      : null;
  outsideTargetAuthor = author;
  clearTimeout(outsideTimer);
  // Wait for 700 ms of quiet, but report a continuous stream at least every two seconds.
  outsideTimer = setTimeout(
    () => {
      const id = outsideTarget;
      const author = outsideTargetAuthor;
      const changed = new Set(outsideClips.keys());
      const frames = new Set(outsideFrames);
      // The first span of agent work waiting for review that this notice's clips or cut frames are in.
      const span = () => {
        const view = useTimeline.getState().view;
        if (!view) return undefined;
        const all = agentSpans(
          view.timeline.clips,
          new Set(view.agentChanges),
          view.agentMarks,
        );
        return (
          all.find(({ clips }) => clips.some((clip) => changed.has(clip))) ??
          all.find(({ clips, from }) => clips.length === 0 && frames.has(from))
        );
      };
      const dismiss = showToast(
        outsideMessage(outsideClips, outsideActors),
        [
          ...(span()
            ? [
                {
                  label: "Show",
                  run: () => {
                    const shown = span();
                    if (shown)
                      useTimeline.setState({
                        reveal: { from: shown.from, to: shown.to },
                      });
                  },
                },
              ]
            : []),
          ...(id
            ? [
                {
                  label: `Undo ${author ?? "agent"}'s edit`,
                  run: () => {
                    dismissOutside();
                    void stepHistory(projectId, "undo", id).catch(
                      (error: unknown) => reportEditorError("timeline", error),
                    );
                  },
                },
              ]
            : []),
        ],
        { tone: "info", transient: true, priority: "background" },
      );
      shownOutside = { target: id ?? undefined, dismiss };
      clearOutsideNotice();
    },
    Math.max(0, Math.min(700, 2000 - (Date.now() - outsideStarted))),
  );
}

/** The timeline a history step moved: its file gone from one name and the same file at another. */
function renamedTimeline(
  files: readonly {
    path: string;
    before: string | null;
    after: string | null;
  }[],
) {
  for (const removed of files) {
    if (!isTimelinePath(removed.path) || !removed.before || removed.after)
      continue;
    const added = files.find(
      ({ path, before, after }) =>
        isTimelinePath(path) && before === null && after === removed.before,
    );
    if (added) return { from: removed.path, to: added.path };
  }
  return undefined;
}

let compositionGone: ((projectId: string) => void) | undefined;
/** What the editor does when the open timeline's file is gone; navigation sets it. */
export function onCompositionGone(listener: (projectId: string) => void) {
  compositionGone = listener;
}

type Renamed = (projectId: string, from: string, to: string) => void;
let timelineRenamed: Renamed | undefined;
/** What the editor does when undo or redo renames a timeline; navigation sets it. */
export function onTimelineRenamed(listener: Renamed) {
  timelineRenamed = listener;
}

/** Opens a project at `composition`, dropping what was shown for the last one. */
export function openTimeline(
  projectId: string,
  signal?: AbortSignal,
  composition = ROOT_COMPOSITION,
) {
  compositionRequest++;
  pendingNavigation = null;
  editorSignal = signal;
  dismissAnimationFeedback();
  bumpRefusalEpoch();
  clearRefusalMarks();
  clearHudRefusal(transport);
  confirmed = null;
  rangeEdits = undefined;
  answers.clear();
  timelineReads = {};
  historyReads = {};
  toldTracks.clear();
  historyPictures.clear();
  stepsShown = [];
  pending = [];
  queuedNotice = null;
  clearOutsideNotice();
  dismissRipple();
  dismissOutside();
  rippleRevision = null;
  historyHead = undefined;
  confirmedHistory = emptyHistory;
  unobservedTimelineHistory = undefined;
  committedHere.clear();
  useTimeline.setState({
    projectId,
    composition,
    parents: [],
    view: null,
    failedRead: null,
    history: emptyHistory,
    selection: emptySelection,
    keyframeRows: null,
    reveal: null,
  });
  signal?.addEventListener(
    "abort",
    () => {
      dismissAnimationFeedback();
      clearOutsideNotice();
      dismissRipple();
      dismissOutside();
      useTimeline.setState({
        projectId: null,
        view: null,
        failedRead: null,
        history: emptyHistory,
        selection: emptySelection,
      });
    },
    { once: true },
  );
}

/**
 * Resolves once the browser has drawn the frame being prepared, or at once in a hidden page,
 * which draws nothing. A key's save is sent at once and its answer read after this, so reading
 * it never delays the frame that shows the edit.
 */
export const afterPaint = () =>
  new Promise<void>((resolve) => {
    const done = () => {
      document.removeEventListener("visibilitychange", done);
      resolve();
    };
    if (document.visibilityState === "hidden") return done();
    document.addEventListener("visibilitychange", done);
    requestAnimationFrame(() => setTimeout(done));
  });

/**
 * Reads, edits, undo, and redo run one at a time. Each step starts from the view the previous one
 * left, so quick key presses never send a stale revision and a slow read never lands over a
 * newer view.
 */
function enqueue<T>(step: () => Promise<T>) {
  finishHeldEdit();
  return serialize(step);
}

function serialize<T>(step: () => Promise<T>) {
  const run = queue.then(step);
  queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * Resolves once every edit, undo and redo of this composition sent so far has its answer; null
 * when none is on its way. A key held to repeat an edit saves on release, so it is not waited for.
 */
export function editsLanding(projectId: string, composition: string) {
  const sending = () => [
    ...pending
      .filter(
        (edit) =>
          edit !== heldEdit?.edit &&
          edit.projectId === projectId &&
          edit.composition === composition,
      )
      .map((edit) => edit.saved),
    ...(pendingHistory.get(projectId) ?? []),
  ];
  if (!sending().length) return null;
  return (async () => {
    for (let writes = sending(); writes.length; writes = sending())
      await Promise.allSettled(writes);
  })();
}

/** A preview of an intermediate save would compete with the remaining writes in a burst. */
export async function afterEditBurst(projectId: string, composition: string) {
  for (;;) {
    const writes: Promise<unknown>[] = pending
      .filter(
        (edit) =>
          edit !== heldEdit?.edit &&
          edit.projectId === projectId &&
          edit.composition === composition,
      )
      .map((edit) => edit.saved);
    const history = pendingHistory.get(projectId);
    if (history && history.size > 1) writes.push(...history);
    if (!writes.length) return;
    await Promise.allSettled(writes);
  }
}

/** Runs a source operation after the timeline edits already on screen have landed. */
export function afterTimelineEdits<T>(
  projectId: string,
  start: () => Promise<T>,
  { passiveRead = false } = {},
) {
  const edits = pending.filter((edit) => edit.projectId === projectId);
  const run = async () => {
    if (useTimeline.getState().projectId !== projectId)
      throw new Error("The open project changed. Try again.");
    // Inspectors read what is on disk even when the edit was refused. A write
    // or export needs the edit the user saw to have succeeded.
    if (!passiveRead)
      for (const edit of edits) if (edit.failure) throw new Error(edit.failure);
    return start();
  };
  if (!passiveRead) return enqueue(run);
  // A passive inspector read must leave the hold alone. Wait outside the queue so the
  // eventual keyup can enqueue the save the read needs.
  return Promise.all(edits.map((edit) => edit.saved)).then(() =>
    serialize(run),
  );
}

/** Reserve the export's place in both queues before later edits can join either one. */
export function afterExportEdits<T>(
  projectId: string,
  start: (view: TimelineView) => Promise<T>,
) {
  const script = savingScript.get(projectId);
  const { composition } = useTimeline.getState();
  return queueHistoryStep(projectId, async (changes) => {
    await clipboardTask;
    return afterTimelineEdits(projectId, async () => {
      await script;
      // Share the Script refresh. Waiting for its queued turn here would hold
      // that same queue, so take the read directly as Undo does.
      if (script && editorSignal && isOpen(projectId, composition))
        void refreshTimeline(projectId, editorSignal, composition, {
          saveLanded: true,
        });
      await changes;
      const refresh = takeDueRead();
      await refresh;
      if (
        (script && !refresh) ||
        unobservedTimelineHistory?.projectId === projectId
      )
        await read(projectId, undefined, false, composition);
      const view = confirmed?.view;
      if (view?.composition !== composition || !isOpen(projectId, composition))
        throw new Error("The open composition changed. Export it again.");
      const error = useWorkspace.getState().editorErrors.timeline;
      if (error) throw new Error(error);
      return start(view);
    });
  });
}

/**
 * A source inspector edit shares queue order and history refresh with timeline edits. An Undo
 * pressed before it answers waits for it, so it takes back this edit.
 */
export function editCompositionSource<T>(
  projectId: string,
  composition: string,
  edit: () => Promise<T>,
) {
  // Joining the timeline queue now keeps this edit ahead of timeline edits made after it.
  const saved = afterTimelineEdits(projectId, async () => {
    if (!isOpen(projectId, composition))
      throw new Error("The open composition changed. Inspect motion again.");
    const result = await edit();
    await read(projectId, undefined, false, composition);
    return result;
  });
  return queueNoteChange(projectId, () => saved);
}

export function revisionAfterMarks(revision: string) {
  const current = confirmed?.view.revision;
  if (current === revision) return revision;
  if (rangeEdits?.from === revision && rangeEdits.to === current)
    return current;
  throw new Error(
    "The timeline changed. Check the project format before matching.",
  );
}

/**
 * Applies commands to the view the user sees, naming every piece they cut with an id no clip has
 * had, in the commands' own `ids` lists. Commands apply one at a time, so each is named by itself.
 */
function name(
  commands: Command[],
  timeline: Timeline,
  composition: string,
  frameSize: TimelineView["size"],
  onRippleCut?: ReturnType<typeof countRemovedClips>,
) {
  let current = timeline;
  const creates = new Set<string>();
  const origins = new Map<string, ClipOrigin>();
  const named = commands.map((command): Command => {
    // Positional edits can cut new pieces, including moves that overwrite a spanning clip.
    if (
      command.type !== "paste" &&
      command.type !== "freeze" &&
      command.type !== "split" &&
      command.type !== "insert" &&
      command.type !== "trim" &&
      command.type !== "trimPlayhead" &&
      command.type !== "remove" &&
      command.type !== "removeRange" &&
      command.type !== "move" &&
      command.type !== "setScene"
    ) {
      current = apply(current, command, { frameSize, onRippleCut });
      return command;
    }
    const ids: Record<string, string[]> = { ...command.ids };
    let stillId = command.type === "freeze" ? command.id : undefined;
    let clipId = command.type === "insert" ? command.clip.id : undefined;
    let audioId =
      command.type === "insert" ? command.linkedAudio?.id : undefined;
    current = apply(current, command, {
      composition,
      clipboards,
      frameSize,
      onRippleCut,
      onCreate: (id, origin) => {
        creates.add(id);
        origins.set(id, origin);
        if (command.type === "freeze" && "freeze" in origin) stillId = id;
        if (command.type !== "insert" || !("insert" in origin)) return;
        if (origin.insert.kind === command.clip.kind) clipId = id;
        else audioId = id;
      },
      newId: (base, from, taken) => {
        const id = randomClipId(base, from, taken);
        creates.add(id);
        if (from !== null) ids[from] = [...(ids[from] ?? []), id];
        return id;
      },
    });
    return command.type === "insert"
      ? {
          ...command,
          ids,
          clip: { ...command.clip, id: clipId },
          ...(audioId !== undefined && {
            linkedAudio: { ...command.linkedAudio, id: audioId },
          }),
        }
      : command.type === "freeze"
        ? { ...command, id: stillId, ids }
        : { ...command, ids };
  });
  return { commands: named, creates, origins, timeline: current };
}

function needsServerProjection(commands: readonly Command[]) {
  return commands.some(
    (command) =>
      command.type === "join" ||
      (command.type === "routeAudioGroup" &&
        command.group !== null &&
        typeof command.group !== "string") ||
      (command.type === "addVersion" && command.version !== undefined),
  );
}

/**
 * Reapply pending edits that still fit the server's last answer. New groups need their saved
 * IDs, and a take from a new file needs its measured length before it can be shown.
 */
function shown(projectId: string): TimelineView | null {
  if (confirmed?.projectId !== projectId) return null;
  const { view } = confirmed;
  const steps = stepsShown.filter(
    (step) =>
      step.projectId === projectId &&
      step.from.composition === view.composition,
  );
  let stepped = 0;
  let stepping = false;
  let size = view.size;
  // Each step goes under the edits made after its press, which were made on top of it.
  const applySteps = (current: Timeline, before: number) => {
    for (
      ;
      stepped < steps.length && steps[stepped]!.pressed < before;
      stepped++
    ) {
      const { from, to } = steps[stepped]!;
      const next =
        current === from.timeline ||
        (from.revision === view.revision && current === view.timeline)
          ? to.timeline
          : undoOver(from.timeline, to.timeline, current);
      if (!next) continue;
      current = next;
      stepping = true;
      if (
        from.size?.width !== to.size?.width ||
        from.size?.height !== to.size?.height
      )
        size = to.size;
    }
    return current;
  };
  let timeline = view.timeline;
  for (const edit of pending) {
    if (edit.projectId !== projectId || edit.composition !== view.composition)
      continue;
    timeline = applySteps(timeline, edit.pressed);
    if (edit.undoneBy !== undefined) continue;
    const current = timeline;
    const hold = heldEdit?.edit === edit ? heldEdit : null;
    if (hold?.invalidated) continue;
    if (hold?.before === current) {
      timeline = hold.after;
      continue;
    }
    if (hold)
      edit.anchors = editAnchors(hold.before, hold.after, edit.commands);
    const options = {
      clipboards,
      composition: edit.composition,
      frameSize: size,
    };
    if (
      (edit.measuredRevision !== undefined &&
        edit.measuredRevision !== view.revision) ||
      needsServerProjection(edit.commands) ||
      !sameRate(edit.fps, current.fps) ||
      anchorsChanged(edit.anchors, current, options)
    ) {
      invalidateHeldEdit(hold);
      continue;
    }
    try {
      timeline = applyAll(current, edit.commands, options);
      if (hold) {
        hold.before = current;
        hold.after = timeline;
      }
    } catch (error) {
      if (!(error instanceof TimelineError)) throw error;
      invalidateHeldEdit(hold);
    }
  }
  timeline = applySteps(timeline, Infinity);
  if (stepping) return { ...view, timeline, size };
  return timeline === view.timeline ? view : { ...view, timeline };
}

/** An answer that keeps the clips it did not change as the timeline on screen holds them. */
function answered(projectId: string, view: TimelineView): TimelineView {
  const { view: seen, projectId: open } = useTimeline.getState();
  if (open !== projectId || seen?.composition !== view.composition) return view;
  return { ...view, timeline: keepUnchanged(seen.timeline, view.timeline) };
}

/** Whether the editor shows this project and composition, so an answer for them may be shown. */
function isOpen(projectId: string, composition: string) {
  const state = useTimeline.getState();
  return state.projectId === projectId && state.composition === composition;
}

/** Whether the timeline that slow work began on is still open. If not, says why it wasn't applied. */
export function stillOpen(composition: string, outcome = "Nothing changed") {
  if (useTimeline.getState().composition === composition) return true;
  showToast(
    `${outcome} because ${compositionName(composition)} is no longer open. Open it and try again.`,
  );
  return false;
}

const readHistory = (projectId: string, signal?: AbortSignal) =>
  api(`${project(projectId)}/history`, HistorySchema, {
    signal,
    headers: { [EDITOR_HISTORY_HEADER]: "1" },
    reuse: historyReads,
  });

/** Keep a refresh from redirecting Delete to a replacement key, its clip or the marked range. */
function refreshedSelection(
  before: Timeline,
  after: Timeline,
  selection: Selection,
) {
  if (before === after) return selection;
  const picked = selection.keyframes;
  if (!picked) {
    const kept = pruneSelection(after, selection);
    return hasEditTarget(kept) ? kept : lostSelection(after);
  }
  const was = before.clips.find(({ id }) => id === picked.clip);
  const now = after.clips.find(({ id }) => id === picked.clip);
  if (!was || !now) return lostSelection(after);
  if (was === now && before.tracks === after.tracks) return selection;
  // On a head trim even identical adjacent values can swap into the picked frames.
  // Clearing just the keys would send the next Delete to their parent clip.
  if (
    (was.duration !== now.duration &&
      !sameValue(was.keyframes, now.keyframes)) ||
    !sameValue(pickKeyframes(was, picked.keys), pickKeyframes(now, picked.keys))
  )
    return lostSelection(after);
  return pruneSelection(after, selection);
}

/** Shows the engine's last answer, `confirmed`, with the undo history that came with it. */
function settle(
  projectId: string,
  view: TimelineView,
  history: z.infer<typeof HistorySchema>,
  inspection: Inspection | null = null,
) {
  historyHead = history.entries.findLast((entry) => !entry.undone)?.id;
  // Another editor can undo the change while its notice is waiting or on screen.
  const undone = (id: string) =>
    history.entries.findLast((entry) => entry.id === id)?.undone;
  if (outsideTarget && undone(outsideTarget)) clearOutsideNotice();
  if (shownOutside?.target && undone(shownOutside.target)) dismissOutside();
  if (
    rippleRevision &&
    (rippleRevision !== view.revision || rippleHistory !== historyHead)
  ) {
    dismissRipple();
    rippleRevision = null;
  }
  const note = unobservedNoteHistory.get(projectId);
  if (note && history.entries.some(({ id }) => id === note))
    unobservedNoteHistory.delete(projectId);
  if (
    unobservedTimelineHistory?.projectId === projectId &&
    history.entries.some(({ id }) => id === unobservedTimelineHistory?.entryId)
  )
    unobservedTimelineHistory = undefined;
  if (
    confirmedHistory.entries.length !== history.entries.length ||
    !sameValue(confirmedHistory, history)
  )
    confirmedHistory = history;
  const nextView = shown(projectId);
  const nextHistory = historyControls(projectId);
  useTimeline.setState((state) => ({
    ...(state.view !== nextView && { view: nextView }),
    ...(state.view &&
      nextView &&
      hasEditTarget(state.selection) && {
        selection: refreshedSelection(
          state.view.timeline,
          nextView.timeline,
          state.selection,
        ),
      }),
    ...(state.history !== nextHistory && { history: nextHistory }),
    ...(state.failedRead !== null && { failedRead: null }),
    reviewRevision: state.reviewRevision + 1,
    inspection,
  }));
  // The engine read this timeline, so an earlier refusal no longer stands.
  reportEditorError("timeline", null);
}

type OnTimelineRead = (
  revision: string,
  history: z.infer<typeof HistorySchema>,
) => void;

async function read(
  projectId: string,
  signal?: AbortSignal,
  notify = true,
  composition = useTimeline.getState().composition,
  {
    select,
    onRead,
  }: {
    select?: (view: TimelineView | null) => void;
    onRead?: OnTimelineRead;
  } = {},
) {
  const historyRead = readHistory(projectId, signal);
  const query = new URLSearchParams();
  if (composition !== ROOT_COMPOSITION) query.set("composition", composition);
  // Outside edits and the selected clips' Changes rows must land together. Large
  // selections still use the POST so clip IDs cannot overflow the request URL.
  const { selection } = useTimeline.getState();
  if (
    notify &&
    !unobservedTimelineHistory &&
    isOpen(projectId, composition) &&
    useWorkspace.getState().inspector &&
    !selection.transition
  ) {
    for (const id of selection.ids) query.append("inspect", id);
    if (query.toString().length > 4096) query.delete("inspect");
  }
  const [{ view, inspector }, history] = await Promise.all([
    api(
      `${project(projectId)}/timeline${query.size ? `?${query}` : ""}`,
      // Cache the reconciled view. Revalidation then skips the walk over every
      // clip and keeps unchanged objects shared with the timeline on screen.
      EditorReadSchema.transform(({ inspector, ...answer }) => ({
        view: answered(projectId, answer),
        inspector,
      })),
      { signal, reuse: timelineReads },
    ).catch(async (error: unknown) => {
      if (error instanceof ApiError && error.status === 422) {
        const history = await historyRead.catch(() => null);
        if (!signal?.aborted) select?.(null);
        if (!signal?.aborted && isOpen(projectId, composition)) {
          if (history) {
            historyHead = history.entries.findLast(
              (entry) => !entry.undone,
            )?.id;
            confirmedHistory = history;
          }
          useTimeline.setState((state) => ({
            history: historyControls(projectId),
            failedRead: error,
            reviewRevision: state.reviewRevision + 1,
          }));
        }
      }
      throw error;
    }),
    historyRead,
  ]);
  if (signal?.aborted || useTimeline.getState().projectId !== projectId)
    return view;
  answers.set(view.composition, view);
  select?.(view);
  if (!isOpen(projectId, view.composition)) return view;
  let notice: Promise<void> | undefined;
  if (
    confirmed?.view.composition === view.composition &&
    confirmed.view.revision !== view.revision &&
    notify
  ) {
    const head = history.entries.findIndex(({ id }) => id === historyHead);
    const newer = history.entries.slice(head + 1);
    const replayOnly =
      head >= 0 && newer.length && newer.every(({ undoes }) => undoes);
    if (!replayOnly)
      notice = noticeOutside(projectId, confirmed.view, view, { signal });
  }
  const unchangedView =
    confirmed?.projectId === projectId &&
    confirmed.view.composition === view.composition &&
    confirmed.view.revision === view.revision &&
    !view.reviewEntries?.length &&
    !confirmed.view.reviewEntries?.length &&
    sameValue(confirmed.view, view);
  confirmed = { projectId, view: unchangedView ? confirmed!.view : view };
  settle(
    projectId,
    confirmed.view,
    history,
    inspector && {
      ids: selection.ids,
      rows: inspector,
      entries: view.reviewEntries,
    },
  );
  onRead?.(view.revision, history);
  // Keep notices in edit order without holding the saved picture for the author's name.
  if (notice) await notice;
  return view;
}

/**
 * Compositions seen before show their last projection while a read catches up. A first read can
 * open the source and picture even if there is no valid timeline for it.
 */
export function showComposition(
  projectId: string,
  composition: string,
  parents: readonly string[],
  selection: Selection,
) {
  const request = ++compositionRequest;
  bumpRefusalEpoch();
  const current = () =>
    request === compositionRequest &&
    useTimeline.getState().projectId === projectId;
  const show = (view: TimelineView | null) => {
    if (!current()) return;
    if (pendingNavigation?.request === request) pendingNavigation = null;
    confirmed = view ? { projectId, view } : null;
    bumpRefusalEpoch();
    clearRefusalMarks();
    clearHudRefusal(transport);
    dismissRipple();
    rippleRevision = null;
    useTimeline.setState({
      composition,
      parents,
      selection,
      view: shown(projectId),
      failedRead: null,
    });
    if (view) reportEditorError("timeline", null);
  };
  const known = answers.get(composition);
  pendingNavigation = known ? null : { request, projectId };
  if (known) show(known);
  return enqueue(async () => {
    if (!current()) {
      if (pendingNavigation?.request === request) pendingNavigation = null;
      return;
    }
    try {
      await read(projectId, undefined, false, composition, {
        select: known ? undefined : show,
      });
    } catch (error) {
      if (!current()) return;
      if (!(error instanceof ApiError && error.status === 422)) throw error;
      reportEditorError("timeline", error);
    } finally {
      if (pendingNavigation?.request === request) pendingNavigation = null;
    }
  });
}

/** A projection failure belongs to the composition read when the queued refresh starts. */
async function refreshOpenTimeline(
  projectId: string,
  signal?: AbortSignal,
  notify = true,
  onRead?: OnTimelineRead,
) {
  if (signal?.aborted || useTimeline.getState().projectId !== projectId) return;
  const { composition, parents } = useTimeline.getState();
  try {
    await read(projectId, signal, notify, composition, { onRead });
  } catch (error) {
    if (signal?.aborted || !isOpen(projectId, composition)) return;
    if (
      error instanceof ApiError &&
      error.status === 404 &&
      composition !== ROOT_COMPOSITION &&
      !parents.length
    )
      return compositionGone?.(projectId);
    reportEditorError("timeline", error);
  }
}

export const loadTimeline = (projectId: string, signal: AbortSignal) =>
  enqueue(() => refreshOpenTimeline(projectId, signal));

/** A compiled edit can arrive before the file watcher's read of the same save. */
export function readPreviewRevision(
  projectId: string,
  revision: string,
  signal: AbortSignal,
) {
  return serialize(async () => {
    if (savedView()?.revision !== revision && !hasPendingTimelineSaves())
      await refreshOpenTimeline(projectId, signal);
  });
}

/**
 * An outside edit's preview event can arrive before the file watcher's events for the same
 * save, which include the history it records. It joins their quiet period, so they share one read.
 */
export const readOutsideEdit = (projectId: string) =>
  editorSignal && refreshTimeline(projectId, editorSignal, ROOT_COMPOSITION);

/** The first file event gives related events time to join the same read. */
const REFRESH_QUIET_MS = 100;
/** A read of outside changes runs before the next queued Undo or Redo, so a burst cannot starve it. */
let dueRead: (() => Promise<void>) | null = null;
function takeDueRead() {
  const read = dueRead;
  dueRead = null;
  return read?.();
}

let refresh: {
  signal: AbortSignal;
  onRead?: OnTimelineRead;
  prioritize: () => void;
  endQuiet: () => void;
  done: Promise<void>;
} | null = null;

/**
 * Read after queued saves. Outside changes still show during an unsaved hold. Once this tab's own
 * save has landed there is nothing left to gather, so the read skips the quiet period, even one
 * a file event already started.
 */
export function refreshTimeline(
  projectId: string,
  signal: AbortSignal,
  changed?: string,
  {
    saveLanded = false,
    onRead,
  }: { saveLanded?: boolean; onRead?: OnTimelineRead } = {},
) {
  const affectsTimeline =
    changed === useTimeline.getState().composition ||
    changed === ROOT_COMPOSITION;
  if (refresh?.signal === signal) {
    if (onRead) refresh.onRead = onRead;
    if (affectsTimeline) refresh.prioritize();
    if (saveLanded) refresh.endQuiet();
    return refresh.done;
  }
  const priority = Promise.withResolvers<void>();
  if (affectsTimeline) priority.resolve();
  const quiet = Promise.withResolvers<void>();
  if (saveLanded) quiet.resolve();
  else setTimeout(quiet.resolve, REFRESH_QUIET_MS);
  const next = {
    signal,
    onRead,
    prioritize: priority.resolve,
    endQuiet: quiet.resolve,
    done: quiet.promise.then(async () => {
      // History steps join the timeline queue one at a time. Let the presses already
      // waiting share this read, unless a change to the timeline source needs to be compared
      // before a later replay response takes it as part of its baseline.
      const steps = pendingHistory.get(projectId);
      if (steps && steps.size > 1)
        await Promise.race([Promise.allSettled(steps), priority.promise]);
      let reading: Promise<void> | undefined;
      const read = () =>
        (reading ??= (async () => {
          if (refresh === next) refresh = null;
          await refreshOpenTimeline(projectId, signal, true, next.onRead);
        })());
      const earlier = dueRead;
      const due = async () => {
        await earlier?.();
        await read();
      };
      dueRead = due;
      await serialize(read).finally(() => {
        if (dueRead === due) dueRead = null;
      });
    }),
  };
  refresh = next;
  return next.done;
}

/**
 * Sends an edit's commands as they were made. When someone else edited first the revision is
 * stale, so the server is read and the same commands are sent again; they still apply when the
 * other edit left their clips alone, as with a marker after an agent's marker.
 */
async function send(edit: Edit) {
  // Someone else's edit got there first: a refusal to try again, not a failure.
  const changed = new TimelineError(
    "unsupported",
    edit.anchors.marks
      ? "The In/Out range changed. Set the mark again."
      : `An agent changed those clips first.${edit.gesture ? "" : " Press it again."}`,
  );
  for (const retry of [false, true]) {
    const base =
      !retry &&
      confirmed?.projectId === edit.projectId &&
      confirmed.view.composition === edit.composition
        ? confirmed.view
        : await read(edit.projectId, undefined, true, edit.composition);
    if (
      edit.measuredRevision !== undefined &&
      edit.measuredRevision !== base.revision
    )
      throw new TimelineError("unsupported", measurementChanged);
    // A cut at absolute frames only means the same cut while the clips it names are where the
    // user saw them; an agent may have moved them since, whether or not the revision is stale.
    if (!sameRate(edit.fps, base.timeline.fps))
      throw new TimelineError(
        "unsupported",
        "The frame rate changed. Make the edit again.",
      );
    if (
      anchorsChanged(edit.anchors, base.timeline, {
        clipboards,
        composition: base.composition,
        frameSize: base.size,
      })
    ) {
      if (
        edit.commands.some(
          ({ type }) => type === "setMarker" || type === "removeMarker",
        )
      )
        throw new TimelineError("unsupported", markerChangedReason);
      throw changed;
    }
    try {
      let historyId: string | undefined;
      const request = json("POST", {
        composition: base.composition,
        expectedRevision: base.revision,
        label: edit.label,
        commands: edit.commands,
      });
      // An in-flight held edit may need to finish after the tab closes.
      if (
        edit.held &&
        typeof request.body === "string" &&
        new TextEncoder().encode(request.body).length <= 64 * 1024
      )
        request.keepalive = true;
      const saved = await api(
        `${project(edit.projectId)}/commands`,
        TimelineViewSchema,
        {
          ...request,
          headers: {
            [TAB_ORIGIN_HEADER]: tabOrigin,
            ...(edit.grouped && { [GROUPED_EDIT_HEADER]: "1" }),
            ...(base.composition === ROOT_COMPOSITION && {
              [TIMELINE_SAVE_ECHO_HEADER]: "1",
            }),
          },
          readAfter: edit.onScreen,
        },
        (headers) => {
          historyId = headers.get(EDIT_HISTORY_HEADER) ?? undefined;
        },
      );
      const result = answered(edit.projectId, saved);
      if (useTimeline.getState().projectId === edit.projectId) {
        answers.set(result.composition, result);
        if (historyId) {
          unobservedTimelineHistory = {
            projectId: edit.projectId,
            entryId: historyId,
          };
          rememberHistoryPicture(historyId, result, base);
        }
      }
      if (isOpen(edit.projectId, result.composition)) {
        rangeEdits = edit.commands.every(({ type }) => type === "setRange")
          ? {
              from:
                rangeEdits?.to === base.revision
                  ? rangeEdits.from
                  : base.revision,
              to: result.revision,
            }
          : undefined;
        confirmed = { projectId: edit.projectId, view: result };
      }
      return { ...result, historyId };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.status === 409 && !retry) continue;
      if (error.status === 409)
        throw new TimelineError(
          "unsupported",
          "An agent edited first. Press it again.",
        );
      // After someone else's edit, the engine refusing commands that applied to the view the
      // user saw means the clips changed. Checks only the server makes, such as exact readback,
      // keep their own reason.
      if (retry && error.status === 422 && error.code !== "unsupported")
        throw changed;
      throw error;
    }
  }
}

/**
 * When an edit is refused, the pieces it would have made never exist. Queued edits that name
 * them, and edits that name those edits' pieces, are taken back with it, and the pieces leave the
 * selection. The editor chose those ids, so the set is exact.
 */
function dropDependents(refused: Edit) {
  const gone = new Set(refused.creates);
  for (const edit of pending) {
    if (edit === refused || ![...edit.uses].some((id) => gone.has(id)))
      continue;
    edit.dropped = true;
    if (
      edit.epoch !== undefined &&
      (refused.epoch === undefined || edit.epoch > refused.epoch)
    )
      refused.epoch = edit.epoch;
    for (const id of edit.creates) gone.add(id);
  }
  pending = pending.filter((edit) => edit !== refused && !edit.dropped);
  const { selection } = useTimeline.getState();
  if (![...selection.ids].some((id) => gone.has(id))) return;
  const ids = new Set([...selection.ids].filter((id) => !gone.has(id)));
  useTimeline.setState({
    selection: {
      ids,
      anchor:
        selection.anchor && ids.has(selection.anchor) ? selection.anchor : null,
    },
  });
}

const noSizes = { video: 0, audio: 0, seam: 0, divider: 0 };
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The engine's reason in the editor's terms: tracks as V1 and A1, frames as timecode, and clips by
 * the names the timeline shows. MCP clients keep the engine's own text.
 */
export function humanReason(message: string, timeline: Timeline) {
  const text = message.replace(/^Command \d+ \(\w+\): /, "");
  const rows = trackRows(timeline.tracks, noSizes).rows;
  const tracksByName = new Map<string, Set<number>>();
  for (const clip of timeline.clips) {
    const name = clipName(clip);
    const tracks = tracksByName.get(name) ?? new Set<number>();
    tracks.add(clip.track);
    tracksByName.set(name, tracks);
  }
  const names = new Map(
    timeline.clips.map((clip) => {
      const name = clipName(clip);
      const row = rows.find((row) => row.track.index === clip.track);
      const place =
        tracksByName.get(name)!.size > 1 && row ? ` on ${row.id}` : "";
      return [clip.id, { name, place }] as const;
    }),
  );
  const ids = [...names.keys()].sort((a, b) => b.length - a.length);
  // One pass, so nothing inside a name is read as an id, a track or a frame.
  const pattern = new RegExp(
    `${
      ids.length
        ? `(?<![\\w.-])(?<id>${ids.map(escaped).join("|")})(?![\\w-]|\\.[\\w.-])(?: on track (?<on>\\d+))?|`
        : ""
    }\\b[Tt]rack (?<track>\\d+)\\b|\\bframe (?<frame>\\d+)\\b`,
    "g",
  );
  const trackId = (index: string) =>
    rows.find((row) => row.track.index === Number(index))?.id;
  // Quoted text is a file name as written: shown without its quotes, never searched.
  return text
    .split(/("[^"]*")/)
    .map((part) =>
      part.startsWith('"')
        ? part.slice(1, -1)
        : part.replace(pattern, (whole, ...match) => {
            const { id, on, track, frame }: Record<string, string | undefined> =
              match.at(-1);
            if (id) {
              const { name, place } = names.get(id)!;
              return (
                name + (on ? ` on ${trackId(on) ?? `track ${on}`}` : place)
              );
            }
            if (track) return trackId(track) ?? whole;
            return frame ? formatTimecode(Number(frame), timeline.fps) : whole;
          }),
    )
    .join("");
}

/** What a notice offers to put right in place of Undo. */
type NoticeFix = Pick<TimelineView, "audioTail" | "coversCaptions">;

/**
 * Says what a burst's saves removed beyond their targets, once its last save lands, after any
 * report of the save that ended it. A refusal or failure shown during the burst keeps its place
 * and tone, and the notice follows it. Undo is offered only while the one edit that made the
 * notice is still the top of history, and never beside a failure.
 */
function tellBurst(
  projectId: string,
  report = "",
  followed = "",
  { audioTail, coversCaptions }: NoticeFix = {},
) {
  const queued = queuedNotice;
  queuedNotice = null;
  const notice = [
    report,
    queued &&
      confirmed &&
      removedNotice(queued.removed, confirmed.view.timeline),
    ...(queued?.extras ?? []),
  ]
    .filter(Boolean)
    .join(" ");
  const { toast, toastTone } = useWorkspace.getState();
  if (!notice) {
    if (followed && lastToast === followed && toast === followed) showToast("");
    return;
  }
  const failure = toastTone === "error" && toast !== refused;
  const standing =
    toast &&
    toast === lastToast &&
    toast !== followed &&
    (toast === refused || failure);
  const [only] = queued?.edits.size === 1 ? queued.edits : [];
  const [id, at] = only ?? [];
  const undoable =
    !(standing && failure) &&
    id !== undefined &&
    !pending.length &&
    id === historyHead &&
    at === confirmed?.view.revision;
  rippleRevision = undoable ? (at ?? null) : null;
  rippleHistory = undoable ? id : undefined;
  const message = standing ? `${toast} ${notice}` : notice;
  if (standing) {
    lastToast = message;
    if (!failure) refused = message;
  } else if (report) lastToast = message;
  dismissRipple = showToast(
    message,
    undoable
      ? {
          label: audioTail
            ? "Trim to picture"
            : coversCaptions
              ? "Put under captions"
              : "Undo",
          run: () => {
            dismissRipple();
            if (
              confirmed?.view.revision !== at ||
              historyHead !== id ||
              pending.length
            )
              return;
            if (coversCaptions && !audioTail)
              return void editTimeline(
                projectId,
                { name: "Put under captions" },
                (timeline) => {
                  const clip = timeline.clips.find(
                    ({ id }) => id === coversCaptions.clipId,
                  );
                  return clip
                    ? putUnderCaptions(timeline, clip, coversCaptions.track)
                    : [];
                },
              );
            if (!audioTail)
              return void stepHistory(projectId, "undo", id).catch(
                (error: unknown) =>
                  showToast(
                    error instanceof Error ? error.message : String(error),
                  ),
              );
            void editTimeline(projectId, { name: "Trim to picture" }, () =>
              audioTail.clipIds.map((clipId) => ({
                type: "trim",
                clipId,
                edge: "end",
                to: audioTail.pictureEnd,
                linked: false,
              })),
            );
          },
        }
      : null,
    {
      tone: standing && failure ? "error" : "info",
      transient: !report && !standing,
    },
  );
}

/**
 * Makes one undo step from the commands `build` returns for the timeline the user sees. They are
 * built once, here: a key acts on what was on screen when it was pressed, never on what a
 * rebuild against newer server state would pick. The shared engine previews edits whose IDs are
 * already known, then the server's answer settles them. A refusal says why in the header.
 */
export async function editTimeline(
  projectId: string,
  /** Named after the commands, falling back to `label`. `{ name }` names a whole command, such as Even out levels, whose commands are its details. */
  label: string | { name: string },
  build:
    | ((timeline: Timeline) => CommandInput[])
    | { commands: Command[]; revision: string },
  /** A mouse gesture keeps the timeline it was pressed on, even across server answers. */
  basis?: Timeline,
  /** Runs with the accepted optimistic edit, before another key can act on it. */
  onApply?: OnEditApplied,
  onCommit?: (view: TimelineView) => void,
  /** The edit came from a key: it marks the lanes it changed, and refusals go to the HUD. `held` joins a repeated key. */
  key?: { held?: HeldKey; target?: RefusalTargetInput; epoch?: number },
) {
  const heldKey = key?.held;
  const epoch =
    key?.epoch ??
    (heldKey?.repeat ? (heldKeyEpoch(heldKey) ?? -1) : currentRefusalEpoch());
  const { view, projectId: open } = useTimeline.getState();
  if (!view || open !== projectId) return false;
  if (
    heldKey &&
    heldEdit?.invalidated &&
    sameHeldKey(heldEdit.physicalKey, heldKey)
  )
    return false;
  // A success clears the refusal this edit followed, never one shown while it was saving.
  const followed = lastToast;
  let edit: Edit | null = null;
  let draft: HeldEdit | undefined;
  let builtCommands: Command[] | undefined;
  let accepted = false;
  const saved = Promise.withResolvers<void>();
  const outcome = heldKey ? Promise.withResolvers<boolean>() : null;
  try {
    const from = basis ?? view.timeline;
    if (!sameRate(from.fps, view.timeline.fps))
      throw new TimelineError(
        "unsupported",
        "The frame rate changed. Make the edit again.",
      );
    const measuredRevision =
      typeof build === "function" ? undefined : build.revision;
    if (
      measuredRevision !== undefined &&
      measuredRevision !== savedView()?.revision
    )
      throw new TimelineError("unsupported", measurementChanged);
    const input =
      typeof build === "function"
        ? z.array(CommandSchema).parse(build(from))
        : build.commands;
    if (!input.length) return false;
    builtCommands = input;
    let removed: RemovedClips = new Map();
    const named = name(
      input,
      from,
      view.composition,
      view.size,
      from === view.timeline ? countRemovedClips(removed) : undefined,
    );
    const { commands, creates } = named;
    const repetition =
      heldKey && basis === undefined && !creates.size
        ? repeatedEdit(heldKey.code || heldKey.key, commands)
        : undefined;
    const group = heldEdit;
    if (
      repetition &&
      group?.key === repetition.key &&
      group.edit.projectId === projectId &&
      group.edit.composition === view.composition &&
      group.after === from &&
      group.edit.commands.length + commands.length <= 1000
    ) {
      group.edit.commands.push(...commands);
      group.combined = repetition.commands.map((step, index) => {
        const previous = group.combined[index]!;
        if (
          step.type === "trim" &&
          previous.type === "trim" &&
          step.ripple &&
          step.edge === "start"
        ) {
          // A ripple keeps the incoming edge in place, so each target
          // measures another step from the same frame.
          const clip = from.clips.find(({ id }) => id === step.clipId)!;
          return { ...step, to: previous.to + (step.to - clip.start) };
        }
        return step.type === "trim" || previous.type === "trim"
          ? step
          : { ...step, by: previous.by + step.by };
      });
      group.after = named.timeline;
      useTimeline.setState({
        view: { ...view, timeline: named.timeline },
        history: pendingEditHistory,
      });
      showSeams(
        projectId,
        view.composition,
        seamsOf(from, named.timeline, commands),
      );
      group.onApply?.(named.timeline, commands, named.origins, named.timeline);
      return await group.result;
    }
    const anchors = editAnchors(from, named.timeline, commands);
    const options = {
      clipboards,
      composition: view.composition,
      frameSize: view.size,
    };
    if (
      from !== view.timeline &&
      anchorsChanged(anchors, view.timeline, options)
    )
      throw new TimelineError(
        "unsupported",
        "An agent changed those clips first.",
      );
    const timeline =
      from === view.timeline
        ? named.timeline
        : applyAll(view.timeline, commands, {
            ...options,
            onRippleCut: countRemovedClips(removed),
          });
    edit = {
      projectId,
      composition: view.composition,
      label:
        typeof label === "string"
          ? editLabel(commands, from, label, "history", view.size)
          : label.name,
      commands,
      measuredRevision,
      fps: from.fps,
      uses: new Set(
        commands.flatMap((command) =>
          "clipIds" in command
            ? (command.clipIds ?? [])
            : "clipId" in command && command.clipId !== undefined
              ? [command.clipId]
              : command.type === "setTransition" ||
                  command.type === "roll" ||
                  command.type === "join" ||
                  command.type === "swap"
                ? [command.from, command.to]
                : command.type === "setTransitions"
                  ? [
                      ...command.cuts.flatMap(({ from, to }) => [from, to]),
                      ...(command.fades ?? []).map(({ clipId }) => clipId),
                    ]
                  : [],
        ),
      ),
      creates,
      anchors,
      gesture: basis !== undefined,
      held: repetition !== undefined,
      keyed: !!key,
      ...(key && { epoch }),
      failure: null,
      saved: saved.promise,
      onScreen: afterPaint(),
      dropped: false,
      pressed: ++presses,
    };
    const made = edit;
    dismissRipple();
    rippleRevision = null;
    let feedback = "";
    const updateFeedback = (
      commands: readonly Command[],
      before: Timeline,
      after: Timeline,
      clips: RemovedClips,
    ) => {
      removed = clips;
      feedback =
        overwriteFeedback(before, after, commands) ||
        rangeFeedback(before, after, commands);
    };
    updateFeedback(commands, view.timeline, timeline, removed);
    // Keep the shown view until a new group has its ID or a new file has been measured.
    pending.push(made);
    const shownAtOnce = !needsServerProjection(commands);
    useTimeline.setState((state) => ({
      ...(shownAtOnce && {
        view: { ...view, timeline },
        selection: pruneSelection(timeline, state.selection),
      }),
      history: pendingEditHistory,
    }));
    if (key && shownAtOnce)
      showSeams(
        projectId,
        view.composition,
        seamsOf(view.timeline, timeline, commands),
      );
    onApply?.(timeline, commands, named.origins, named.timeline);
    let report = "";
    let noticed = false;
    let fix: NoticeFix = {};
    let revision: string | undefined;
    let historyId: string | undefined;
    const commit = async () => {
      // An edit that made a clip this one names was refused, and both were taken back.
      if (made.dropped) return;
      try {
        if (draft?.invalidated)
          throw new TimelineError("unsupported", heldEditRefusal);
        const result = await send(made);
        fix = {
          audioTail: result?.audioTail,
          coversCaptions: result?.coversCaptions,
        };
        revision = result?.revision;
        historyId = result?.historyId;
        if (result?.skippedClips?.length) {
          const current = new Map(
            result.timeline.clips.map((clip) => [clip.id, clip]),
          );
          const count = from.clips.filter((clip) => {
            const next = current.get(clip.id);
            return (
              !next ||
              clip.start !== next.start ||
              clip.duration !== next.duration
            );
          }).length;
          const verb = commands.every((command) => command.type === "split")
            ? "Cut"
            : "Edited";
          const names = result.skippedClips.map(
            (clip) =>
              clip.label ??
              clipName(from.clips.find((item) => item.id === clip.clipId)!),
          );
          report = `${count ? `${verb} ${count} clip${count === 1 ? "" : "s"}. ` : ""}${names.join(", ")} left whole.`;
        }
        if (result?.notices?.length) {
          noticed = true;
          report = [report, ...result.notices].filter(Boolean).join(" ");
        }
        accepted = true;
      } catch (error) {
        made.failure = humanReason(
          error instanceof Error ? error.message : String(error),
          from,
        );
        // Before the next edit runs, the queue forgets this one and the edits that named its
        // pieces, and reads what the server holds.
        dropDependents(made);
        await refreshOpenTimeline(projectId);
        throw error;
      }
      pending = pending.filter((item) => item !== made);
      made.historyId = historyId;
      if (key && historyId) rememberSeams(historyId, made.commands);
      // An Undo pressed while this saved keeps it hidden until the Undo answers.
      if (made.undoneBy !== undefined && historyId) {
        const picture = historyPictures.get(historyId);
        if (picture) addStep({ projectId, ...picture, pressed: made.undoneBy });
        useTimeline.setState({ view: shown(projectId) });
      }
      // The next saved edit can already use this answer's revision. The visible timeline
      // has the rest of the burst applied, so only its last edit needs a history read and
      // a new projection. Read immediately if the server differed from the optimistic edit.
      const more = () =>
        pending.some(
          (item) =>
            item.projectId === projectId &&
            item.composition === made.composition,
        );
      const reconcile = report || needsServerProjection(made.commands);
      if (more() && !reconcile) return;
      const history = await readHistory(projectId);
      if (confirmed?.projectId === projectId && (!more() || reconcile))
        settle(projectId, confirmed.view, history);
      if (
        confirmed &&
        confirmed.projectId === projectId &&
        confirmed.view.revision === revision
      )
        onCommit?.(confirmed.view);
    };
    let save: Promise<void>;
    if (heldKey && repetition && outcome) {
      finishHeldEdit();
      const write = Promise.withResolvers<void>();
      made.commands = [...commands];
      draft = heldEdit = {
        edit: made,
        physicalKey: heldKey,
        key: repetition.key,
        before: from,
        after: timeline,
        combined: repetition.commands,
        onApply,
        updateFeedback,
        invalidated: false,
        start: () => {
          void serialize(commit).then(write.resolve, write.reject);
        },
        result: outcome.promise,
      };
      save = write.promise;
    } else {
      save = enqueue(commit);
    }
    await save;
    if (made.dropped || useTimeline.getState().projectId !== projectId)
      return accepted;
    if (removed.size || feedback || noticed) {
      queuedNotice ??= { removed: new Map(), extras: [], edits: new Map() };
      for (const [track, { name, count }] of removed)
        queuedNotice.removed.set(track, {
          name,
          count: (queuedNotice.removed.get(track)?.count ?? 0) + count,
        });
      if (feedback) queuedNotice.extras.push(feedback);
      if (historyId) queuedNotice.edits.set(historyId, revision);
    }
    // A burst speaks once, when its last save lands.
    if (pending.length && !report) return accepted;
    tellBurst(projectId, report, followed, fix);
    return accepted;
  } catch (error) {
    if (edit) pending = pending.filter((item) => item !== edit);
    if (useTimeline.getState().projectId !== projectId) return false;
    const shownView = shown(projectId);
    useTimeline.setState({
      ...(shownView && { view: shownView }),
      history: historyControls(projectId),
    });
    // The edit was already undone.
    if (edit?.undoneBy !== undefined) return accepted;
    const reason = humanReason(
      error instanceof Error ? error.message : String(error),
      view.timeline,
    );
    if (key && isRefusal(error)) {
      if (!draft?.invalidated) {
        const clipIds =
          error instanceof TimelineError ? error.clipIds : undefined;
        showKeyRefusal(projectId, view.composition, reason, {
          epoch: edit?.epoch ?? epoch,
          timeline: shownView?.timeline ?? view.timeline,
          target: {
            ...key.target,
            ...(clipIds !== undefined && { clipIds }),
            commands: builtCommands,
          },
        });
      }
      if (!pending.length) tellBurst(projectId);
      return accepted;
    }
    lastToast = reason;
    if (!draft?.invalidated || useWorkspace.getState().toast !== lastToast)
      showRefusal(error);
    if (!pending.length) tellBurst(projectId);
    return accepted;
  } finally {
    saved.resolve();
    outcome?.resolve(accepted);
  }
}

/** Edits a timeline the editor has left, as one undo step. Throws when the edit is refused. */
export function editLeftTimeline(
  projectId: string,
  composition: string,
  label: string,
  build: (timeline: Timeline) => CommandInput[],
) {
  return enqueue(async () => {
    const { timeline, revision, size } = await read(
      projectId,
      undefined,
      true,
      composition,
    );
    const commands = z.array(CommandSchema).parse(build(timeline));
    await api(`${project(projectId)}/commands`, TimelineViewSchema, {
      ...json("POST", {
        composition,
        expectedRevision: revision,
        label: editLabel(commands, timeline, label, "history", size),
        commands,
      }),
      headers: { [TAB_ORIGIN_HEADER]: tabOrigin },
    });
    await refreshOpenTimeline(projectId, undefined, false);
  });
}

/** Resolves true once the step lands; a refusal shows its toast and resolves otherwise. */
export function stepHistory(
  projectId: string,
  step: "undo" | "redo",
  expectedHistoryId?: string,
  withEntries?: string[],
  skip?: true,
): Promise<boolean | undefined> {
  if (
    useTimeline.getState().projectId === projectId &&
    confirmedHistory.historyUnavailable
  )
    return Promise.resolve(false);
  // A cut or paste still waiting for its copy has made no edit yet, and this press follows it.
  if (clipboardEditing?.projectId === projectId && !expectedHistoryId)
    return clipboardEditing.made.then(() => stepHistory(projectId, step));

  const nextId = (history: typeof emptyHistory) =>
    (step === "undo" ? history.nextUndo : history.nextRedo)?.id ?? null;
  // A press targets the history shown at that moment. Steps behind a local save or
  // a previous press bind to the answer from that queued operation.
  const priorStep = pendingHistory.has(projectId);
  const notePending = !priorStep && hasQueuedNoteChange(projectId);
  const editPending = pending.some((edit) => edit.projectId === projectId);
  const observed = confirmedHistory;
  // This tab's newest write is the next Undo until history is read again.
  const ownNext = (history: typeof emptyHistory) =>
    (step === "undo"
      ? (unobservedNoteHistory.get(projectId) ??
        (unobservedTimelineHistory?.projectId === projectId
          ? unobservedTimelineHistory.entryId
          : undefined))
      : undefined) ?? nextId(history);
  const seen = ownNext(observed);
  // A refresh can mark the write as observed before this press runs, so its entry is kept here.
  const ownWrite =
    notePending && step === "undo"
      ? { projectId, entryId: ownNext(emptyHistory) ?? undefined }
      : undefined;
  if (ownWrite) awaitingReceipt.add(ownWrite);
  const pressed = ++presses;
  // An Undo pressed while this tab's newest edit saves takes back that edit. It hides at once, so
  // the next edit is made on the expected timeline.
  const latest = pending.findLast((edit) => edit.projectId === projectId);
  const takes =
    step === "undo" &&
    !expectedHistoryId &&
    !withEntries &&
    !skip &&
    !notePending &&
    latest?.undoneBy === undefined &&
    latest !== heldEdit?.edit
      ? latest
      : undefined;
  if (takes) {
    takes.undoneBy = pressed;
    const before = useTimeline.getState().view;
    useTimeline.setState({ view: shown(projectId) });
    if (takes.keyed)
      markSeams(projectId, takes.commands, before, useTimeline.getState().view);
  }
  // A press with nothing ahead of it shows at once, even while a read of another editor's change
  // holds the queue. A press behind other steps shows at once when the entry it takes is clear.
  const early =
    takes || notePending || withEntries || skip
      ? null
      : !priorStep && !editPending
        ? (expectedHistoryId ?? seen)
        : expectedHistoryId
          ? null
          : predictStep(projectId, step);
  const press: QueuedStep = {
    projectId,
    step,
    known: !!takes || early !== null,
    ...(early && { target: early }),
    ...(takes && { takes }),
  };
  queuedSteps = [...queuedSteps, press];
  let painted = early ? showStep(projectId, early, pressed) : null;
  const onScreen = afterPaint();
  const unshow = () => {
    if (painted && stepsShown.includes(painted)) {
      dropStep(painted);
      useTimeline.setState({ view: shown(projectId) });
    }
    painted = null;
  };
  const run = queueHistoryStep(projectId, (noteChanges) => {
    // Entries committed after the writes it waited for, such as a slower earlier edit's, are not its target.
    if (ownWrite) void noteChanges.then(() => awaitingReceipt.delete(ownWrite));
    return clipboardTask.then(() =>
      enqueue(async () => {
        await noteChanges;
        await takeDueRead();
        dismissRipple();
        rippleRevision = null;
        // The edit this press took back was refused, so there is nothing left to undo.
        if (takes && (takes.failure !== null || takes.dropped)) return;
        // Without its entry, the server's next Undo would be the edit before it.
        if (takes && !takes.historyId) {
          useTimeline.setState({ view: shown(projectId) });
          showToast(
            "That edit wasn't recorded in history, so Undo can't take it back.",
            null,
            { tone: "info" },
          );
          return;
        }
        if (takes)
          painted =
            stepsShown.find(
              (shown) =>
                shown.projectId === projectId && shown.pressed === pressed,
            ) ?? null;
        const open = useTimeline.getState();
        const here = open.projectId === projectId;
        // An edit this press waited behind has saved by now, and its entry is the target.
        const queued = ownNext(confirmedHistory);
        // A preceding step can reveal an older entry, but a new entry from another
        // tab must not become the target of a keypress already in the queue.
        const followQueue =
          (priorStep || editPending) &&
          (queued === null ||
            committedHere.has(queued) ||
            observed.entries.some(({ id }) => id === queued));
        const target =
          expectedHistoryId ??
          takes?.historyId ??
          (notePending
            ? ownWrite
              ? // A write that made no entry leaves the one this press saw, never one another tab added.
                (ownWrite.entryId ?? seen)
              : nextId(await readHistory(projectId))
            : followQueue
              ? queued
              : seen);
        press.known = true;
        if (target) press.target = target;
        const standing = here ? confirmed?.view : undefined;
        // The press showed the step it expected. The queue settles which step this is.
        if (painted && painted.from !== historyPictures.get(target ?? "")?.from)
          unshow();
        if (!painted && here && !withEntries && !skip && target)
          painted = showStep(projectId, target, pressed);

        let replay: z.output<typeof HistoryReplaySchema>;
        try {
          const { fps, frame } = useTransport.getState();
          const request = json("POST", {
            captionTimes: here ? [frameTime(frame, fps)] : undefined,
            entryId: expectedHistoryId,
            expectedEntryId:
              expectedHistoryId === undefined ? target : undefined,
            requestId: crypto.randomUUID(),
            composition: here ? open.composition : undefined,
            withEntries,
            skip,
          });
          // A step already sent finishes if the tab closes; the unload guard covers queued ones.
          if (
            typeof request.body === "string" &&
            new TextEncoder().encode(request.body).length <= 64 * 1024
          )
            request.keepalive = true;
          replay = await api(
            `${project(projectId)}/history/${step}`,
            HistoryReplaySchema,
            {
              ...request,
              headers: {
                [TAB_ORIGIN_HEADER]: tabOrigin,
                [EDITOR_HISTORY_HEADER]: "1",
              },
              readAfter: onScreen,
            },
          );
        } catch (error) {
          unshow();
          if (useTimeline.getState().projectId !== projectId) throw error;
          if (!(error instanceof ApiError) || error.status !== 409) {
            // The step may have landed and its file event may have been recognized as our own.
            await refreshOpenTimeline(projectId);
            throw error;
          }
          const refusal = HistoryConflictSchema.safeParse(error.body);
          const conflict = refusal.success ? refusal.data.conflict : undefined;
          const group = conflict?.undoTogether;
          const skipEntryId = conflict?.skipEntryId;
          const authors = [
            ...new Set(conflict?.blocking?.map(({ author }) => author.name)),
          ];
          if (error.code === "history-advanced") {
            if (target === unobservedNoteHistory.get(projectId))
              unobservedNoteHistory.delete(projectId);
            if (
              unobservedTimelineHistory?.projectId === projectId &&
              unobservedTimelineHistory.entryId === target
            )
              unobservedTimelineHistory = undefined;
            await refreshOpenTimeline(projectId, undefined, false);
          }
          const edits = group?.withEntries.length === 1 ? "edit" : "edits";
          const dismiss = showToast(
            group && authors.length
              ? `${error.message} This also takes back ${authors.length === 1 && authors[0] === "You" ? `your ${edits}` : `the ${edits} by ${authors.join(", ")}`}.`
              : error.message,
            group
              ? {
                  label:
                    group.withEntries.length === 1
                      ? "Undo both"
                      : `Undo all ${group.withEntries.length + 1}`,
                  run: () => {
                    dismiss();
                    void stepHistory(
                      projectId,
                      "undo",
                      group.entryId,
                      group.withEntries,
                    ).catch((error: unknown) =>
                      reportEditorError("timeline", error),
                    );
                  },
                }
              : skipEntryId
                ? {
                    label: "Skip",
                    run: () => {
                      dismiss();
                      void stepHistory(
                        projectId,
                        "undo",
                        skipEntryId,
                        undefined,
                        true,
                      ).catch((error: unknown) =>
                        reportEditorError("timeline", error),
                      );
                    },
                  }
                : step === "redo"
                  ? { label: "Show changes", run: showHistoryChanges }
                  : null,
            { tone: "info" },
          );
          return;
        }
        const { entry, history } = replay;
        const view = replay.view && answered(projectId, replay.view);
        // The answer replaces the step it showed.
        if (painted) dropStep(painted);
        if (replay.skipped) {
          if (here && isOpen(projectId, open.composition)) {
            if (history && standing) settle(projectId, standing, history);
            else await refreshOpenTimeline(projectId, undefined, false);
            showToast(replay.skipped.label, null, { tone: "info" });
          }
          return;
        }
        if (!entry) {
          if (painted) useTimeline.setState({ view: shown(projectId) });
          if (useTimeline.getState().projectId === projectId)
            showToast(
              replay.message ?? `Nothing of yours to ${step}.`,
              { label: "Show changes", run: showHistoryChanges },
              { tone: "info" },
            );
          return;
        }
        // A Redo pressed before this Undo answered can follow its new entry.
        if (step === "undo" && useTimeline.getState().projectId === projectId)
          committedHere.add(entry.id);
        // A timeline renamed back or again stays open under its name now.
        const moved = renamedTimeline(entry.files);
        if (moved) timelineRenamed?.(projectId, moved.from, moved.to);
        // A marker-only replay can return a newer clip without writing it.
        if (
          replay.markersOnly &&
          view &&
          history &&
          standing?.composition === view.composition &&
          isOpen(projectId, view.composition)
        )
          await noticeOutside(projectId, standing, view, { clipsOnly: true });
        // Its Redo, or the Undo of that Redo, marks the lanes the same edit changed.
        const receipt = target && seamReceipts.get(target);
        if (receipt) rememberSeams(entry.id, receipt);
        if (view && history && isOpen(projectId, view.composition)) {
          const before = useTimeline.getState().view;
          answers.set(view.composition, view);
          if (replay.nearbyCaptions)
            keepCaptionLines(view.revision, replay.nearbyCaptions);
          confirmed = { projectId, view };
          if (painted && standing) {
            const before = replay.markersOnly
              ? {
                  ...view,
                  timeline: {
                    ...view.timeline,
                    markers: standing.timeline.markers,
                  },
                }
              : standing;
            rememberHistoryPicture(entry.id, view, before, true);
          }
          settle(projectId, view, history);
          if (!painted)
            markStep(projectId, target, before, useTimeline.getState().view);
        } else {
          await refreshOpenTimeline(projectId, undefined, false);
        }
        if (replay.removedNotes?.length)
          dispatchNote(projectId, {
            type: "landed",
            ids: new Set(replay.removedNotes),
          });
        if (useTimeline.getState().projectId !== projectId) return true;
        const redo = {
          label: "Redo",
          run: () => {
            showToast("");
            void stepHistory(projectId, "redo", entry.id).catch(
              (error: unknown) => reportEditorError("timeline", error),
            );
          },
        };
        // History is project-wide; a step in another timeline says which one.
        const showing = useTimeline.getState().composition;
        const landed = replay.timelines ?? [];
        const elsewhere =
          landed.length && !landed.includes(showing)
            ? `${entry.label.replace(/^(Undid|Redid): /, "$1 ")} in ${compositionName(landed[0]!)}.`
            : null;
        // A step that adds, removes or renames a timeline names it, since the editor may move.
        const made = entry.files.find(
          ({ path, before, after }) =>
            isTimelinePath(path) && (before === null) !== (after === null),
        );
        const timelineNotice = moved
          ? `Renamed ${compositionName(moved.from)}${step === "undo" ? " back" : ""} to ${compositionName(moved.to)}.`
          : made
            ? `${entry.label.replace(/^(Undid|Redid): /, "$1 ")}.`
            : null;
        const first = replay.removedNotes?.[0];
        if (first && replay.notesBefore) {
          showToast(
            `Note ${noteNumbers(replay.notesBefore).get(first)} removed ·`,
            redo,
            { tone: "info" },
          );
        } else if (step === "undo") {
          const standing = entry.files.find(
            ({ path, before, after }) =>
              isMediaItem(path) && before === null && after,
          );
          const removed =
            standing &&
            entry.files.find(
              ({ before, after }) =>
                before === standing.after && after === null,
            );
          if (standing && removed) {
            const name = standing.path.split("/").at(-1);
            const from = removed.path.split("/").at(-1);
            showToast(
              inMediaTrash(removed.path)
                ? `Restored ${name} to Media.`
                : entry.label.startsWith("Undid: Relink ")
                  ? `${entry.label.slice("Undid: Relink ".length)} is missing again. ${name} is still in Media.`
                  : `Renamed ${from} back to ${name}.`,
              redo,
              { tone: "info" },
            );
          } else if (replay.kept) {
            const { count, authors } = replay.kept;
            showToast(
              `Undid ${shownLabel(entry.label.replace(/^Undid: /, ""))}. Kept ${count} later ${count === 1 ? "edit" : "edits"} by ${authors.join(", ")}.`,
              redo,
              { tone: "info" },
            );
          } else if (timelineNotice ?? elsewhere)
            showToast(timelineNotice ?? elsewhere!, redo, { tone: "info" });
        } else if (timelineNotice ?? elsewhere)
          showToast(timelineNotice ?? elsewhere!, null, { tone: "info" });
        return true;
      }),
    );
  });
  let history = pendingHistory.get(projectId);
  if (!history) {
    history = new Set();
    pendingHistory.set(projectId, history);
  }
  history.add(run);
  const release = () => {
    unshow();
    queuedSteps = queuedSteps.filter((queued) => queued !== press);
    history.delete(run);
    if (!history.size) pendingHistory.delete(projectId);
  };
  void run.then(release, release);
  return run;
}

function keepClipboard(projectId: string, item: Clipboard) {
  clipboardByProject.delete(projectId);
  clipboardByProject.set(projectId, item);
  if (clipboardByProject.size > CLIPBOARD_PROJECTS)
    clipboardByProject.delete(clipboardByProject.keys().next().value!);
}

export function clipboardKind(projectId: string) {
  const item = clipboardByProject.get(projectId);
  return !item ? false : Array.isArray(item) ? "keyframes" : "clips";
}

/** Copy in press order, even if an earlier clip copy is still waiting on the server. */
export function copyKeyframes(
  projectId: string,
  clip: Clip,
  keys: ReadonlySet<KeyframeKey>,
) {
  const picked = pickKeyframes(clip, keys);
  const first = Math.min(...picked.map(({ frame }) => frame));
  const copied = picked.map((key) => ({ ...key, frame: key.frame - first }));
  clipboardTask = clipboardTask.then(() => {
    keepClipboard(projectId, copied);
  });
}

/** The last cut or paste, from its press until its edit is on screen or refused. */
let clipboardEditing: {
  projectId: string;
  made: Promise<void>;
  batch: { composition: string; expected: Timeline | undefined };
} | null = null;

/** Clipboard keys serialize copy/cut/paste, including a paste pressed before copy has answered. */
export function clipboardEdit(
  projectId: string,
  action: "copy" | "cut" | "rippleCut" | "overwrite" | "insert" | "attributes",
  at: number,
  onCopied?: (count: number) => void,
) {
  const { selection, view, composition } = useTimeline.getState();
  const epoch = currentRefusalEpoch();
  const clipIds = [...selection.ids];
  const seen = view?.timeline;
  const afterEnd = !!seen?.duration && at === seen.duration;
  const playheadCommand = transport.commandId;
  const made = Promise.withResolvers<void>();
  const batch =
    clipboardEditing?.projectId === projectId &&
    clipboardEditing.batch.composition === composition
      ? clipboardEditing.batch
      : { composition, expected: seen };
  if (action !== "copy") {
    const editing = { projectId, made: made.promise, batch };
    clipboardEditing = editing;
    void made.promise.then(() => {
      if (clipboardEditing === editing) clipboardEditing = null;
    });
  }
  let projected: Timeline | undefined;
  const edit: typeof editTimeline = async (...args) => {
    const saved = editTimeline(...args);
    made.resolve();
    const accepted = await saved;
    // Carry earlier cuts and pastes into later presses, without treating a
    // different editor's changes as part of the destination the user saw.
    if (accepted && projected) batch.expected = projected;
    return accepted;
  };
  clipboardTask = clipboardTask
    .then(async () => {
      if (action === "copy" || action === "cut" || action === "rippleCut") {
        if (!seen) return;
        if (!clipIds.length) {
          if (action === "rippleCut")
            showKeyRefusal(
              projectId,
              composition,
              "Select clips to ripple cut.",
              { epoch },
            );
          return;
        }
        const targets = copyClips(seen, clipIds);
        const { ripple, notice, tracks } =
          action === "rippleCut"
            ? closingTime(seen, clipIds, tracksTold(composition))
            : { ripple: false };
        const remove = { type: "remove", clipIds, ripple } as const;
        const cut = async () =>
          stillOpen(composition) &&
          edit(
            projectId,
            action === "cut" ? "Cut clips" : "Ripple cut clips",
            () => [remove],
            batch.expected,
            (_timeline, _commands, _origins, result) => {
              projected = result;
            },
            undefined,
            { epoch, target: { selection: selection.ids, frame: at } },
          );
        // A cut the engine refuses answers as that refused key and leaves the clipboard as it was.
        if (action !== "copy") {
          try {
            apply(seen, CommandSchema.parse(remove));
          } catch (error) {
            if (!(error instanceof TimelineError)) throw error;
            await cut();
            return;
          }
        }
        const copied = await enqueue(async () => {
          const view = await read(projectId, undefined, true, composition);
          if (
            anchorsChanged({ clips: targets, destinations: [] }, view.timeline)
          )
            throw new TimelineError(
              "unsupported",
              "An agent changed those clips first. Copy them again.",
              undefined,
              undefined,
              undefined,
              clipIds,
            );
          return api(
            `${project(projectId)}/timeline/copy`,
            ClipboardSchema,
            json("POST", {
              composition: view.composition,
              expectedRevision: view.revision,
              clipIds,
            }),
          );
        });
        const keep = () => {
          keepClipboard(projectId, {
            ...copied,
            sourceId:
              selection.anchor && selection.ids.has(selection.anchor)
                ? selection.anchor
                : clipIds[0]!,
            fps: seen.fps,
          });
        };
        if (action === "copy") {
          keep();
          if (useTimeline.getState().projectId === projectId)
            onCopied?.(copied.clips.length);
          return;
        }
        // A cut the server refuses, say after an agent's edit, keeps the earlier clipboard too.
        if (!(await cut())) return;
        keep();
        if (notice && isOpen(projectId, composition))
          showEditNote(composition, notice, tracks);
        return;
      }
      const item = clipboardByProject.get(projectId);
      if (!item) {
        showKeyRefusal(projectId, composition, "Copy clips before pasting.", {
          epoch,
        });
        return;
      }
      if (!stillOpen(composition)) return;
      if (Array.isArray(item)) {
        if (action !== "overwrite") {
          showKeyRefusal(
            projectId,
            composition,
            action === "insert"
              ? "Copy clips before inserting."
              : "Copy a clip before pasting attributes.",
            { epoch },
          );
          return;
        }
        // Clip paste appends from the last frame. Keyframes belong on that frame itself.
        const frame = afterEnd ? at - 1 : at;
        const clip =
          seen &&
          keyframeTarget(
            seen.clips.filter((clip) => selection.ids.has(clip.id)),
            frame,
            selection.keyframes?.clip ?? selection.anchor,
          );
        if (!clip) {
          showKeyRefusal(
            projectId,
            composition,
            "Select a picture clip at the playhead to paste keyframes.",
            { epoch },
          );
          return;
        }
        const pasted = item.map((key) => ({
          ...key,
          frame: key.frame + frame - clip.start,
        }));
        const keys = new Set(
          pasted.map(({ property, frame }) => keyframeKey(property, frame)),
        );
        await edit(
          projectId,
          {
            name:
              keys.size === 1
                ? "Paste keyframe"
                : `Paste ${keys.size} keyframes`,
          },
          () => setKeyframes(clip.id, pasted),
          seen,
          () =>
            useTimeline.setState({
              keyframeRows: clip.id,
              selection: {
                ids: selection.ids,
                anchor: clip.id,
                keyframes: { clip: clip.id, keys },
              },
            }),
          undefined,
          { epoch, target: { clipIds: [clip.id] } },
        );
        return;
      }
      if (action === "attributes") {
        let skippedSpeed = 0;
        let noChanges = false;
        const accepted = await edit(
          projectId,
          "Paste attributes",
          (timeline) => {
            const result = pasteAttributes(
              timeline,
              copiedClips(item, timeline.fps),
              item.sourceId,
              selection.ids,
            );
            skippedSpeed = result.skippedSpeed;
            noChanges = result.commands.length === 0;
            return result.commands;
          },
          undefined,
          undefined,
          undefined,
          { epoch, target: { selection: selection.ids, frame: at } },
        );
        if (skippedSpeed && (accepted || noChanges))
          showToast(
            "Speed skipped where the copied clip or a destination has a speed ramp or a linked composition.",
            null,
            { tone: "info", transient: true },
          );
        return;
      }
      const { frame, duration } = useTransport.getState();
      // An earlier queued paste can have advanced End. A later seek wins.
      const followEnd =
        afterEnd &&
        (transport.commandId === playheadCommand || frame === duration - 1);
      let saved = () => {};
      await edit(
        projectId,
        "Pasted clips",
        // End follows the timeline, including earlier pastes queued behind the same copy.
        (timeline) => {
          clipboards.set(item.id, copiedClips(item, timeline.fps));
          return [
            {
              type: "paste",
              clipboardId: item.id,
              at: afterEnd ? timeline.duration : at,
              mode: action,
            },
          ];
        },
        afterEnd ? undefined : batch.expected,
        (timeline, _commands, origins, result) => {
          if (!afterEnd) projected = result;
          // The playhead stays at the end, so another paste goes after this one.
          if (followEnd) saved = transport.follow(timeline.duration);
          if (epoch !== currentRefusalEpoch()) return;
          // Destination heads and tails are new pieces too; select only the clipboard copies.
          const ids = new Set(
            [...origins].flatMap(([id, origin]) =>
              "clipboardId" in origin ? [id] : [],
            ),
          );
          useTimeline.setState({
            selection: { ids, anchor: [...ids][0] ?? null },
          });
        },
        undefined,
        { epoch, target: { frame: at } },
      ).finally(() => {
        clipboards.delete(item.id);
        saved();
      });
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (
        isRefusal(error) ||
        (error instanceof ApiError && error.status === 422)
      ) {
        const targetIds =
          error instanceof TimelineError ? error.clipIds : undefined;
        showKeyRefusal(
          projectId,
          composition,
          seen ? humanReason(message, seen) : message,
          {
            epoch,
            timeline: seen,
            target:
              targetIds !== undefined
                ? { clipIds: targetIds }
                : action === "overwrite" || action === "insert"
                  ? { clipIds: [] }
                  : { selection: selection.ids },
          },
        );
        return;
      }
      showToast(message);
    })
    .finally(made.resolve);
}

/** Only this tab's edits may show feedback through the live project event. */
export function receiveAnimationFeedback(
  projectId: string,
  data: unknown,
  signal: AbortSignal,
) {
  const feedback = AnimationFeedbackSchema.parse(data);
  if (feedback.origin !== tabOrigin) return;
  void queue.then(() => {
    if (!signal.aborted && useTimeline.getState().projectId === projectId)
      showAnimationFeedback(projectId, feedback);
  });
}
