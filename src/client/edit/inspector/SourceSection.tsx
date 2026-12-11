import { CaretRight } from "@phosphor-icons/react";
import { clipEnd } from "../../../shared/timeline/apply";
import { DEFAULT_HEAD, placeScenes } from "../../../shared/timeline/scene";
import type { Box } from "../../../shared/timeline/scene";
import type { Fps, Timeline } from "../../../shared/timeline/schema";
import { SelectMenu } from "../../components/SelectMenu";
import {
  cancelPositionPreview,
  cancelTransformPreview,
  commitPositionPreview,
  commitTransformPreview,
  previewPosition,
  previewTransform,
} from "../preview";
import { editTimeline } from "../timeline";
import { transport } from "../transport";
import { FieldRow, ValueCell } from "./ValueField";

const roles = [
  { value: "none", label: "None" },
  { value: "camera", label: "Camera" },
  { value: "screen", label: "Screen" },
] as const;

const cells = [
  ["x", "X"],
  ["y", "Y"],
  ["width", "W"],
  ["height", "H"],
] as const satisfies readonly (readonly [keyof Box, string])[];

/** What a video file is in a synced take, and for a camera where its head sits. */
export function SourceSection({
  projectId,
  timeline,
  src,
  frame,
  fps,
  open,
  onToggle,
}: {
  projectId: string;
  timeline: Timeline;
  src: string;
  /** The picture size, which places the scene piece under the playhead while its edit saves. */
  frame: { width: number; height: number } | undefined;
  fps: Fps;
  open: boolean;
  onToggle(open: boolean): void;
}) {
  const source = timeline.sources?.[src];
  const head = source?.head ?? DEFAULT_HEAD;
  const name = src.split("/").at(-1);
  const piece = () => {
    const at = transport.use.getState().frame;
    return timeline.clips.find(
      (clip) =>
        clip.src === src &&
        clip.kind === "video" &&
        clip.scene &&
        clip.start <= at &&
        at < clipEnd(clip),
    );
  };
  /** Draws the scene piece under the playhead as the server will place it, ahead of the reload. */
  const draft = (next: Box) => {
    const shown = piece();
    if (!shown || !source || !frame) return undefined;
    const placed = placeScenes(
      {
        ...timeline,
        sources: { ...timeline.sources, [src]: { ...source, head: next } },
      },
      frame,
    ).clips.find((clip) => clip.id === shown.id)!;
    previewPosition(shown.id, placed.x ?? 0, placed.y ?? 0);
    previewTransform(shown.id, placed, shown);
    return shown;
  };
  const cancel = () => {
    const shown = piece();
    if (!shown) return;
    cancelPositionPreview(shown.id, shown.x ?? 0, shown.y ?? 0);
    cancelTransformPreview(shown.id, shown);
  };
  const setHead = async (next: Box | null) => {
    const shown = draft(next ?? DEFAULT_HEAD);
    const saved = editTimeline(projectId, "Set head box", () => [
      { type: "setSource", src, head: next },
    ]);
    await Promise.all([
      commitPositionPreview(() => saved),
      shown && commitTransformPreview(shown, () => saved),
    ]);
  };
  return (
    <details
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
      className="inspector-section"
    >
      <summary>
        <CaretRight size={10} aria-hidden />
        <span>
          Source
          <span className="inspector-subject-detail">{` · ${name}`}</span>
        </span>
      </summary>
      <FieldRow label="Role">
        <SelectMenu
          label="Role"
          value={source?.role ?? "none"}
          options={roles}
          onChange={(next) => {
            if (next === (source?.role ?? "none")) return;
            void editTimeline(projectId, "Set role", () => [
              { type: "setSource", src, role: next === "none" ? null : next },
            ]);
          }}
        />
      </FieldRow>
      {source?.role === "camera" && (
        <FieldRow label="Head box" onReset={() => source.head && setHead(null)}>
          {cells.map(([key, axis]) => (
            <ValueCell
              key={`${src}:${key}`}
              axis={axis}
              label={`Head box ${axis}`}
              value={head[key]}
              initial={DEFAULT_HEAD[key]}
              unit="percent"
              min={key === "x" || key === "y" ? 0 : 0.01}
              max={1}
              fps={fps}
              onPreview={(value) => draft({ ...head, [key]: value })}
              onCancel={cancel}
              onCommit={async (value) => {
                if (value !== null) await setHead({ ...head, [key]: value });
              }}
            />
          ))}
        </FieldRow>
      )}
    </details>
  );
}
