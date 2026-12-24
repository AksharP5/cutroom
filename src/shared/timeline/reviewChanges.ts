import { EDIT_LABEL_LIMIT, agentLabelOf, joinEditLabels } from "./labels";
import { z } from "zod";
import { ClipEditSchema } from "./schema";
import type { Clip, TimelineView } from "./schema";

type ClipEdits = NonNullable<TimelineView["clipEdits"]>;
export const pendingEdit = (edit: ClipEdits[number]) =>
  edit.by === "agent" && !edit.accepted && !edit.resolution;

/** An edit with every frame its cuts closed at now. */
export type PlacedEdit = ClipEdits[number] & { frames?: number[] };

/** A row spans one batch. Each affected clip keeps its own review record. */
export function ledgerChanges<T extends ClipEdits[number]>(
  edits: readonly T[],
  clipIds?: ReadonlySet<string>,
) {
  const groups = new Map<string, T[]>();
  const batchLabels = new Map<string, string[]>();

  for (const edit of edits) {
    const key = edit.historyId ?? edit.id;
    if (edit.batchLabels) batchLabels.set(key, edit.batchLabels);
    if (clipIds && (edit.clipId === null || !clipIds.has(edit.clipId)))
      continue;
    const group = groups.get(key);
    if (group) group.push(edit);
    else groups.set(key, [edit]);
  }
  return [...groups].map(([key, members]) => {
    // Keep partially accepted or superseded groups actionable until all pending work is reviewed.
    const edit =
      members.find(pendingEdit) ??
      members.find((edit) => edit.resolution) ??
      members[0]!;
    const raw = clipIds
      ? [...new Set(members.map((member) => member.label))].join("; ")
      : (members.find((member) => member.clipId === null) ?? members[0]!).label;
    const saved = batchLabels.get(key);
    const factual = saved ? joinEditLabels(saved, "Edited timeline") : null;
    // Saved command text can contain the same punctuation as the old summary format.
    const tail =
      factual && raw.startsWith(factual) ? raw.slice(factual.length) : raw;
    const agent = agentLabelOf(tail);
    const summary = agent
      ? raw.slice(0, raw.length - tail.length + agent.summary.length)
      : raw;
    // Older rows only have the bounded history label, which may end mid-batch.
    const labels = saved ?? summary.split("; ");
    const more =
      labels.length < 2
        ? null
        : !saved && Array.from(summary).length === EDIT_LABEL_LIMIT
          ? "and more"
          : `and ${labels.length - 1} more`;
    return {
      ...edit,
      groupId: key,
      id: members[0]!.id,
      label: labels[0] ?? raw,
      more,
      /** The agent's own words for the batch, which title its row. */
      agentLabel: agent?.words ?? null,
      details: saved
        ? [...saved, agent && `Agent label: "${agent.words}"`]
            .filter(Boolean)
            .join("\n")
        : raw,
      members,
    };
  });
}

/**
 * Agent passes still waiting for review: pending edits grouped by the history entry that
 * made them, one row per pass however many clips it touched.
 */
export const pendingPasses = <T extends ClipEdits[number]>(
  edits: readonly T[],
) => ledgerChanges(edits.filter(pendingEdit));

export const InspectorChangeSchema = ClipEditSchema.extend({
  groupId: z.string(),
  more: z.string().nullable(),
  agentLabel: z.string().nullable(),
  details: z.string(),
  revealClipId: z.string().optional(),
});
export type InspectorChange = z.infer<typeof InspectorChangeSchema>;

export const ReviewPassSchema = InspectorChangeSchema.extend({
  /** Every clip the pass changed. */
  clipIds: z.array(z.string()),
  /** Every frame the pass closed a cut at. */
  frames: z.array(z.number().int().nonnegative()),
});
export type ReviewPass = z.infer<typeof ReviewPassSchema>;

/** Where a pass can be looked at now: its cuts, or else each start its clips have, in order. */
export function passStops(
  { clipIds, frames }: Pick<ReviewPass, "clipIds" | "frames">,
  clips: readonly Pick<Clip, "id" | "start">[],
): { frame: number; clipId?: string }[] {
  if (frames.length)
    return [...new Set(frames)]
      .sort((a, b) => a - b)
      .map((frame) => ({ frame }));
  const changed = new Set(clipIds);
  const starts = new Map<number, string>();
  for (const { id, start } of clips)
    if (changed.has(id) && !starts.has(start)) starts.set(start, id);
  return [...starts]
    .sort(([a], [b]) => a - b)
    .map(([frame, clipId]) => ({ frame, clipId }));
}

export const ReviewChangesSchema = z.object({
  /** Any agent edit waits, including one made for a note. */
  hasChanges: z.boolean(),
  /** Passes that wait for review, except those waiting as a note still in play: they count as the note. */
  pending: z.number().int().nonnegative(),
  changes: z.array(ReviewPassSchema),
});
export type ReviewChanges = z.infer<typeof ReviewChangesSchema>;
export const ChangeDetailsInputSchema = z.discriminatedUnion("view", [
  z.object({
    view: z.literal("inspector"),
    clipIds: z.array(z.string()).optional(),
  }),
  z.object({ view: z.literal("review") }),
]);
export const AcceptRowSchema = z.object({
  groupId: z.string(),
  composition: z.string(),
  clipIds: z.array(z.string()).optional(),
});

/** `limit` recent rows, making room for every pending agent edit even when it is older. */
export function shownChanges<T extends ClipEdits[number]>(
  edits: T[],
  expanded: boolean,
  limit: number,
): T[] {
  const recent = edits.toReversed();
  if (expanded) return recent;
  let slots = Math.max(0, limit - edits.filter(pendingEdit).length);
  return recent.filter((edit) => pendingEdit(edit) || slots-- > 0);
}
