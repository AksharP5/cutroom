import { useEffect, useRef, useState } from "react";
import { LayerTextSnapshotSchema } from "../../shared/layerText";
import type {
  ClipPart,
  LayerTextSnapshot,
  LayerTextUpdate,
} from "../../shared/layerText";
import { NO_CLIP } from "../../shared/preview";
import { editStyle } from "../../shared/timeline/elementStyle";
import { api, json } from "../api";
import { emptySelection } from "../timeline/selection";
import { showToast } from "../workspace";
import { useCode } from "./code/code";
import {
  afterTimelineEdits,
  editCompositionSource,
  useTimeline,
} from "./timeline";

/**
 * Selects an element inside the selected graphic, or one outside every clip under `NO_CLIP`; null
 * goes back to the whole clip.
 */
export const selectPart = (clip: string, id: string | null, built?: true) =>
  useTimeline.setState(({ selection: { ids, anchor } }) => ({
    selection: {
      ...(clip === NO_CLIP
        ? emptySelection
        : {
            ids: ids.has(clip) ? ids : new Set([clip]),
            anchor: ids.has(clip) ? anchor : clip,
          }),
      ...(id !== null && { part: { clip, id, ...(built && { built }) } }),
    },
  }));

/** One change to a part: its words, its look or its opacity. */
export type PartChange = Pick<LayerTextUpdate, "text" | "style" | "opacity">;

const changed = (
  snapshot: LayerTextSnapshot,
  partId: string,
  { text, style, opacity }: PartChange,
): LayerTextSnapshot => ({
  ...snapshot,
  layers: snapshot.layers.map((layer) =>
    layer.id === partId && text !== undefined ? { ...layer, text } : layer,
  ),
  parts: snapshot.parts.map((part) =>
    part.id === partId
      ? {
          ...part,
          ...(text !== undefined && { text }),
          ...(style && { style: editStyle(part.style, style) }),
          ...(opacity !== undefined && { opacity }),
        }
      : part,
  ),
});

/**
 * Whether `id` names the same element in both lists. A part without an ID of its own is addressed by
 * its place, which another element takes when one is added, removed or moved before it. `reworded`
 * also accepts new words, as long as nothing in the graphic moved.
 */
export function samePart(
  before: LayerTextSnapshot,
  after: LayerTextSnapshot,
  id: string,
  reworded = false,
) {
  const was = before.parts.find((part) => part.id === id);
  const is = after.parts.find((part) => part.id === id);
  if (!was || !is || was.tag !== is.tag) return false;
  const alike = ({ tag, name, text }: ClipPart) =>
    tag === was.tag && name === was.name && text === was.text;
  const placed = id.startsWith("@");
  const still =
    before.parts.length === after.parts.length &&
    before.parts.every(
      ({ id, tag }, index) =>
        after.parts[index]!.id === id && after.parts[index]!.tag === tag,
    );
  if (!alike(is))
    return reworded && (!placed || (still && !after.parts.some(alike)));
  return (
    !placed ||
    still ||
    [before, after].every(({ parts }) => parts.filter(alike).length === 1)
  );
}

/** Goes back to the clip when the picked part is gone or another element has taken its place. */
export function useKeptPart(
  clipId: string | null,
  part: { clip: string; id: string } | undefined,
  { snapshot, current }: Pick<ClipParts, "snapshot" | "current">,
) {
  const shown = useRef<{ part: typeof part; snapshot: LayerTextSnapshot }>(
    undefined,
  );
  useEffect(() => {
    if (!part || part.clip !== clipId || !current || !snapshot) return;
    const before =
      shown.current?.part === part ? shown.current.snapshot : snapshot;
    shown.current = { part, snapshot };
    if (samePart(before, snapshot, part.id, true)) return;
    showToast("This part changed. Pick it again to edit it.");
    selectPart(part.clip, null);
  }, [clipId, part, snapshot, current]);
}

/** What is inside a graphic, or outside every clip for `NO_CLIP`, and the edits to it. */
export function useClipParts({
  projectId,
  composition,
  clipId,
  revision,
}: {
  projectId: string;
  composition: string;
  clipId: string | null;
  revision: string;
}) {
  const [loaded, setLoaded] = useState<{
    revision: string;
    snapshot: LayerTextSnapshot;
  }>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  /** Edits not answered yet. Their result is already shown, so a read made before them is old. */
  const saving = useRef(0);
  /** What the server last said is inside the graphic, without edits still on their way. */
  const answered = useRef<LayerTextSnapshot>(undefined);
  const path = `/projects/${encodeURIComponent(projectId)}/layer-text`;
  const owner: Record<string, string> =
    clipId === null || clipId === NO_CLIP ? {} : { clipId };
  const query =
    clipId === null
      ? null
      : `${path}?${new URLSearchParams({ composition, ...owner })}`;
  const codeBusy = useCode(
    (state) =>
      state.projectId === projectId &&
      state.file?.path === composition &&
      (state.edited || state.saving),
  );
  useEffect(() => {
    setError("");
    if (query === null) return;
    const controller = new AbortController();
    void afterTimelineEdits(
      projectId,
      () => {
        controller.signal.throwIfAborted();
        return api(query, LayerTextSnapshotSchema, {
          signal: controller.signal,
        });
      },
      { waitForRelease: true },
    )
      .then((snapshot) => {
        if (controller.signal.aborted || saving.current) return;
        answered.current = snapshot;
        setLoaded({ revision, snapshot });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : String(error));
      });
    return () => controller.abort();
  }, [projectId, query, reload, revision]);

  const retry = () => setReload((value) => value + 1);
  const snapshot =
    loaded &&
    (loaded.snapshot.clipId ?? NO_CLIP) === clipId &&
    loaded.snapshot.composition === composition
      ? loaded.snapshot
      : undefined;
  const save = async (partId: string, change: PartChange) => {
    if (query === null) return false;
    const picked = useTimeline.getState().selection.part;
    saving.current++;
    setLoaded(
      (current) =>
        current && {
          ...current,
          snapshot: changed(current.snapshot, partId, change),
        },
    );
    try {
      const next = await editCompositionSource(
        projectId,
        composition,
        async () => {
          const code = useCode.getState();
          if (
            code.projectId === projectId &&
            code.file?.path === composition &&
            (code.edited || code.saving)
          )
            throw new Error(
              "Save or discard Source changes before editing this part.",
            );
          // The file may have changed elsewhere while the words were typed.
          const fresh = await api(query, LayerTextSnapshotSchema);
          if (!answered.current || !samePart(answered.current, fresh, partId)) {
            // Drop the stale selection before the reload can replace the save error.
            if (
              picked?.id === partId &&
              picked.clip === clipId &&
              useTimeline.getState().selection.part === picked
            )
              selectPart(picked.clip, null);
            throw new Error(
              "Not saved. This part changed. Pick it again to edit it.",
            );
          }
          return api(
            path,
            LayerTextSnapshotSchema,
            json("POST", {
              composition,
              ...owner,
              expectedVersion: fresh.version,
              layerId: partId,
              ...change,
            }),
          );
        },
      );
      answered.current = next;
      if (saving.current === 1)
        setLoaded({
          revision: useTimeline.getState().view?.revision ?? revision,
          snapshot: next,
        });
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
      setLoaded(undefined);
      retry();
      return false;
    } finally {
      saving.current--;
    }
  };
  return {
    snapshot,
    /** Whether the snapshot is of the timeline as it stands. */
    current: loaded?.revision === revision && !saving.current,
    error,
    retry,
    codeBusy,
    save,
  };
}
export type ClipParts = ReturnType<typeof useClipParts>;
