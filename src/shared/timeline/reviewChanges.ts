import { EDIT_LABEL_LIMIT, agentLabelOf, joinEditLabels } from "./labels";
import { z } from "zod";
import { ClipEditSchema } from "./schema";
import type { TimelineView } from "./schema";

type ClipEdits = NonNullable<TimelineView["clipEdits"]>;
export const pendingEdit = (edit: ClipEdits[number]) =>
  edit.by === "agent" && !edit.accepted && !edit.resolution;

/** A row spans one batch. Each affected clip keeps its own review record. */
export function ledgerChanges(edits: ClipEdits, clipIds?: ReadonlySet<string>) {
  const groups = new Map<string, ClipEdits>();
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
 * The review list's rows: one per distinct change, counted when it repeats. Edits with no
 * sentence of their own share their file's label, so a file edited five times is one row.
 */
export function reviewRows(edits: ClipEdits) {
  const rows = new Map<string, { id: string; label: string; count: number }>();
  for (const edit of edits) {
    const row = rows.get(edit.label);
    if (row) row.count++;
    else rows.set(edit.label, { id: edit.id, label: edit.label, count: 1 });
  }
  return [...rows.values()];
}

export const InspectorChangeSchema = ClipEditSchema.extend({
  groupId: z.string(),
  more: z.string().nullable(),
  agentLabel: z.string().nullable(),
  details: z.string(),
  revealClipId: z.string().optional(),
});
export type InspectorChange = z.infer<typeof InspectorChangeSchema>;
export const ReviewChangesSchema = z.object({
  hasChanges: z.boolean(),
  compositionChanges: z.array(
    z.object({ id: z.string(), label: z.string(), count: z.number() }),
  ),
});
export const ChangeDetailsInputSchema = z.discriminatedUnion("view", [
  z.object({
    view: z.literal("inspector"),
    clipIds: z.array(z.string()).optional(),
  }),
  z.object({ view: z.literal("review"), includeClips: z.boolean() }),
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
