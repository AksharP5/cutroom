import { useEffect, useEffectEvent, useState } from "react";
import { z } from "zod";
import {
  InspectorChangeSchema,
  ReviewChangesSchema,
  pendingEdit,
} from "../../shared/timeline/reviewChanges";
import type { InspectorChange } from "../../shared/timeline/reviewChanges";
import { api, json } from "../api";
import { useTimeline } from "./timeline";

const InspectorChangesSchema = z
  .object({ rows: z.array(InspectorChangeSchema) })
  .transform(({ rows }) => (rows.length ? rows : undefined));

const changesPath = (projectId: string, composition: string) =>
  `/projects/${encodeURIComponent(projectId)}/timeline/changes?composition=${encodeURIComponent(composition)}`;

/**
 * The pending agent batch that Changes lists first for these clips, in the agent's words, with
 * how many more there are. Null when none of them waits for review.
 */
export async function pendingBatchLabel(
  projectId: string,
  composition: string,
  clipIds: readonly string[],
) {
  const rows = await api(
    changesPath(projectId, composition),
    InspectorChangesSchema,
    { method: "POST", body: JSON.stringify({ view: "inspector", clipIds }) },
  );
  // Changes lists the newest first.
  const pending = rows?.filter(pendingEdit).toReversed() ?? [];
  const [first] = pending;
  if (!first) return null;
  const label = first.agentLabel ?? first.label;
  return pending.length > 1 ? `${label} and ${pending.length - 1} more` : label;
}

const EMPTY_ENTRIES: readonly string[] = [];

function useDetails<T>(
  projectId: string,
  visible: boolean,
  input: string,
  schema: z.ZodType<T | undefined>,
) {
  const composition = useTimeline((state) => state.composition);
  // Optimistic timeline updates retain this reference. A settled refresh replaces it,
  // even if only review status changed. An empty list has no entries whose status can change.
  const entries = useTimeline((state) => {
    const list = state.view?.reviewEntries;
    return list ? (list.length ? list : EMPTY_ENTRIES) : undefined;
  });
  const failure = useTimeline((state) => state.failedRead);
  const owner = useTimeline((state) => state.projectId);
  const [answer, setAnswer] = useState<{ key: string; value: T }>();
  const key = JSON.stringify([projectId, composition, input]);
  const receive = useEffectEvent((requestKey: string, value: T | undefined) => {
    if (value !== undefined)
      setAnswer((current) =>
        current?.key === requestKey &&
        JSON.stringify(current.value) === JSON.stringify(value)
          ? current
          : { key: requestKey, value },
      );
    else if (answer?.key === requestKey) setAnswer(undefined);
  });

  useEffect(() => {
    if (!visible || owner !== projectId || (!entries && !failure)) return;
    const controller = new AbortController();
    void api(changesPath(projectId, composition), schema, {
      method: "POST",
      body: input,
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) receive(key, value);
      })
      .catch(() => {
        if (!controller.signal.aborted) receive(key, undefined);
      });
    return () => controller.abort();
  }, [
    projectId,
    owner,
    visible,
    input,
    composition,
    entries,
    failure,
    schema,
    key,
  ]);

  return visible && answer?.key === key ? answer.value : undefined;
}

export function useInspectorChanges(
  projectId: string,
  visible: boolean,
  clipIds: readonly string[] | undefined,
) {
  const failed = useTimeline((state) => state.failedRead !== null);
  return useDetails(
    projectId,
    visible && !failed,
    JSON.stringify({ view: "inspector", clipIds }),
    InspectorChangesSchema,
  );
}

/** The open timeline's agent passes that wait on the owner, for Review and its tab's count. */
export function useProjectReviewChanges(projectId: string, visible: boolean) {
  return useDetails(
    projectId,
    visible,
    JSON.stringify({ view: "review" }),
    ReviewChangesSchema,
  );
}

/** Accepts a row's pass: every clip it touched, or only `clipIds` where the row was for a selection. */
export const acceptChangeRow = (
  projectId: string,
  edit: InspectorChange,
  composition: string,
  clipIds?: readonly string[],
) =>
  api(
    `/projects/${projectId}/review/changes/accept-row`,
    z.object({ ok: z.boolean() }),
    json("POST", { groupId: edit.groupId, composition, clipIds }),
  );
