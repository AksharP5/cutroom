import { useEffect, useRef, useState } from "react";
import { MotionSnapshotSchema } from "../../../shared/motion";
import type {
  MotionAddFade,
  MotionChange,
  MotionSnapshot,
  MotionUpdate,
} from "../../../shared/motion";
import type { Fps } from "../../../shared/timeline/schema";
import { api, json } from "../../api";
import { SelectMenu } from "../../components/SelectMenu";
import { showToast, useWorkspace } from "../../workspace";
import {
  afterTimelineEdits,
  editCompositionSource,
  useTimeline,
} from "../timeline";
import { openFile, useCode } from "../code/code";
import { FieldRow, ValueCell } from "./ValueField";

const EASES = [
  "none",
  "power1.in",
  "power1.out",
  "power1.inOut",
  "power2.in",
  "power2.out",
  "power2.inOut",
  "power3.in",
  "power3.out",
  "power3.inOut",
  "sine.inOut",
  "expo.out",
  "back.out(1.7)",
];

/**
 * One clip's authored motion, or the whole file's without a clip. It is saved as source edits in
 * the timeline's queue.
 */
export function useMotion({
  projectId,
  composition,
  clipId,
  revision,
  active,
}: {
  projectId: string;
  composition: string;
  clipId?: string;
  revision: string;
  active: boolean;
}) {
  const [loaded, setLoaded] = useState<{
    projectId: string;
    revision: string;
    renderVersion: string;
    snapshot: MotionSnapshot;
  } | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const editedVersion = useRef<string | null>(null);
  const codeBusy = useCode(
    (state) =>
      state.projectId === projectId &&
      state.file?.path === composition &&
      (state.edited || state.saving),
  );
  const path = `/projects/${encodeURIComponent(projectId)}/motion`;
  useEffect(() => {
    if (!active) return;
    const closing = new AbortController();
    setError("");
    void afterTimelineEdits(
      projectId,
      async () => {
        closing.signal.throwIfAborted();
        return api(
          `${path}?${new URLSearchParams({ composition, ...(clipId === undefined ? {} : { clipId }) })}`,
          MotionSnapshotSchema,
          { signal: closing.signal },
        );
      },
      { waitForRelease: true },
    )
      .then((snapshot) => {
        if (closing.signal.aborted) return;
        const ownEdit = snapshot.version === editedVersion.current;
        editedVersion.current = null;
        // Literal edits keep source order. External source changes start fresh field identities.
        setLoaded((current) => ({
          projectId,
          revision,
          snapshot,
          renderVersion:
            current &&
            (ownEdit || current.snapshot.version === snapshot.version)
              ? current.renderVersion
              : snapshot.version,
        }));
      })
      .catch((error: unknown) => {
        if (!closing.signal.aborted)
          setError(error instanceof Error ? error.message : String(error));
      });
    return () => closing.abort();
  }, [projectId, composition, clipId, revision, reload, active, path]);
  const snapshot =
    loaded?.projectId === projectId &&
    loaded.snapshot.clipId === clipId &&
    loaded.snapshot.composition === composition
      ? loaded.snapshot
      : null;
  const source = async () => {
    if (await openFile(composition)) useWorkspace.setState({ code: true });
  };
  const write = async (
    input:
      | Pick<MotionUpdate, "animationId" | "change">
      | Pick<MotionAddFade, "frame">,
  ) => {
    if (!snapshot || loaded?.revision !== revision || writing.current) return;
    writing.current = true;
    setSaving(true);
    try {
      await editCompositionSource(projectId, composition, async () => {
        const current = useTimeline.getState();
        if (clipId !== undefined && !current.selection.ids.has(clipId))
          throw new Error("The selected clip changed. Inspect motion again.");
        const code = useCode.getState();
        if (
          code.projectId === projectId &&
          code.file?.path === composition &&
          (code.edited || code.saving)
        )
          throw new Error(
            `Save or discard changes in ${composition} before editing motion.`,
          );
        const next = await api(
          path,
          MotionSnapshotSchema,
          json("POST", {
            composition,
            clipId,
            expectedVersion: snapshot.version,
            ...input,
          }),
        );
        editedVersion.current = next.version;
        return next;
      });
    } catch (error) {
      editedVersion.current = null;
      showToast(error instanceof Error ? error.message : String(error));
      setLoaded(null);
      setReload((value) => value + 1);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };
  const commit = (animationId: string, change: MotionChange) =>
    write({ animationId, change });
  return {
    snapshot,
    /** Changes when the source did by other hands, so its fields start fresh. */
    renderVersion: loaded?.renderVersion,
    error,
    retry: () => setReload((value) => value + 1),
    codeBusy,
    blocked: codeBusy || !!snapshot?.reason,
    readOnly: saving || loaded?.revision !== revision,
    source,
    write,
    commit,
  };
}

/** One authored animation's fields. */
export function MotionFields({
  animation,
  index,
  count,
  part = false,
  fps,
  blocked,
  readOnly,
  commit,
}: {
  animation: MotionSnapshot["animations"][number];
  index: number;
  /** How many are listed with it. */
  count: number;
  /** Listed under its part's own row, which already names the target. */
  part?: boolean;
  fps: Fps;
  blocked: boolean;
  readOnly: boolean;
  commit(animationId: string, change: MotionChange): void;
}) {
  return (
    <div className="inspector-motion-tween">
      <h4>
        {[
          animation.method,
          ...(part ? [] : [animation.selector]),
          ...(count > 1 ? [index + 1] : []),
        ].join(" · ")}
      </h4>
      {animation.targets.length > 1 && (
        <p className="inspector-warning" role="note">
          {part
            ? `Edits change ${animation.targets.length === 2 ? "both" : `all ${animation.targets.length}`} elements.`
            : `Edits affect ${animation.targets.join(", ")}.`}
        </p>
      )}
      {animation.reason && (
        <p className="inspector-warning" role="note">
          {animation.reason}
        </p>
      )}
      {(["from", "to"] as const).map((side) =>
        Object.entries(animation[side]).map(([name, value]) => (
          <FieldRow
            key={`${side}:${name}`}
            label={`${side === "from" ? "From" : "To"} ${name}`}
            disabled={blocked || !!animation.reason}
          >
            <ValueCell
              axis={name}
              label={`Motion ${index + 1} ${side} ${name}`}
              value={value}
              unit="number"
              fps={fps}
              min={-Infinity}
              disabled={blocked || !!animation.reason}
              readOnly={readOnly}
              onCommit={(value) => {
                if (value !== null)
                  void commit(animation.id, {
                    kind: "property",
                    side,
                    name,
                    value,
                  });
              }}
            />
          </FieldRow>
        )),
      )}
      {(["position", "duration"] as const).map((kind) => (
        <FieldRow
          key={kind}
          label={kind === "position" ? "Start" : "Duration"}
          disabled={blocked || !!animation.reason || animation[kind] === null}
        >
          {animation[kind] === null ? (
            <span
              className="inspector-field-hint"
              title={
                (kind === "position" && animation.startReason) ||
                "Implicit, computed or absent in source"
              }
            >
              Source
            </span>
          ) : (
            <ValueCell
              axis="s"
              label={`Motion ${index + 1} ${kind}`}
              value={animation[kind]}
              unit="seconds"
              fps={fps}
              disabled={blocked || !!animation.reason}
              readOnly={readOnly}
              onCommit={(value) => {
                if (value !== null) void commit(animation.id, { kind, value });
              }}
            />
          )}
        </FieldRow>
      ))}
      <FieldRow
        label="Ease"
        disabled={blocked || !!animation.reason || animation.ease === null}
      >
        {animation.ease === null ? (
          <span
            className="inspector-field-hint"
            title="Computed or inherited easing stays in source"
          >
            Source
          </span>
        ) : (
          <SelectMenu
            label={`Motion ${index + 1} ease`}
            value={animation.ease}
            options={[...new Set([animation.ease, ...EASES])].map((value) => ({
              value,
              label: value,
            }))}
            disabled={blocked || !!animation.reason}
            readOnly={readOnly}
            onChange={(value) =>
              void commit(animation.id, { kind: "ease", value })
            }
          />
        )}
      </FieldRow>
      {animation.startReason && !animation.reason && (
        <p className="inspector-field-hint">{animation.startReason}</p>
      )}
      {!!animation.sourceOnly.length && (
        <p className="inspector-field-hint">
          Source only: {animation.sourceOnly.join(", ")}.
        </p>
      )}
    </div>
  );
}
