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
 * The most recent marked batch for these clips, in the agent's words, and how many more there are.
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
  const pending = rows?.filter(pendingEdit).toReversed() ?? [];
  const [first] = pending;
  if (!first) return null;
  const label = first.agentLabel ?? first.label;
  return pending.length > 1 ? `${label} and ${pending.length - 1} more` : label;
}

function useDetails<T>(
  projectId: string,
  visible: boolean,
  input: string,
  schema: z.ZodType<T | undefined>,
  inline?: T,
) {
  const composition = useTimeline((state) => state.composition);
  const owner = useTimeline((state) => state.projectId);
  const [answer, setAnswer] = useState<
    { key: string } & (
      { value: T; error?: never } | { error: string; value?: never }
    )
  >();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([projectId, composition, input, attempt]);
  const receive = useEffectEvent((requestKey: string, value: T | undefined) => {
    if (value !== undefined) {
      if (
        answer?.key === requestKey &&
        JSON.stringify(answer.value) === JSON.stringify(value)
      )
        return;
      setAnswer({ key: requestKey, value });
    } else if (answer?.key === requestKey) {
      setAnswer(undefined);
    }
  });

  const revision = useTimeline((state) => visible && state.reviewRevision);
  const entries = useTimeline((state) => visible && state.view?.reviewEntries);
  const failed = useTimeline((state) => visible && state.failedRead);
  useEffect(() => {
    if (!visible || owner !== projectId || (!entries && !failed)) return;
    if (inline !== undefined) {
      receive(key, inline);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void api(changesPath(projectId, composition), schema, {
      method: "POST",
      body: input,
      signal,
    })
      .then((value) => {
        if (!signal.aborted) receive(key, value);
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          setAnswer({
            key,
            error: error instanceof Error ? error.message : String(error),
          });
      });
    return () => controller.abort();
  }, [
    projectId,
    owner,
    visible,
    input,
    composition,
    schema,
    key,
    revision,
    entries,
    failed,
    inline,
  ]);

  const current = visible && answer?.key === key ? answer : undefined;
  return {
    value: inline ?? current?.value,
    error: current?.error,
    retry: () => setAttempt((n) => n + 1),
  };
}

export function useInspectorChanges(
  projectId: string,
  visible: boolean,
  clipIds: readonly string[] | undefined,
) {
  const failed = useTimeline((state) => state.failedRead !== null);
  const inline = useTimeline(({ inspection, view }) =>
    visible &&
    !failed &&
    clipIds &&
    inspection &&
    view?.reviewEntries === inspection.entries &&
    clipIds.length === inspection.ids.size &&
    clipIds.every((id) => inspection.ids.has(id))
      ? inspection.rows
      : undefined,
  );
  return useDetails(
    projectId,
    visible && !failed,
    JSON.stringify(
      clipIds ? { view: "inspector", clipIds } : { view: "overview" },
    ),
    InspectorChangesSchema,
    inline,
  ).value;
}

/** Marked edits in the open timeline. */
export function useProjectReviewChanges(projectId: string, visible: boolean) {
  return useDetails(
    projectId,
    visible,
    JSON.stringify({ view: "review" }),
    ReviewChangesSchema,
  );
}

/** Clears marks for every clip a row touched, or only `clipIds` where the row was for a selection. */
export const clearChangeMark = (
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
