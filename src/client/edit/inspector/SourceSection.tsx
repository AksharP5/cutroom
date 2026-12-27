import { CaretRight } from "@phosphor-icons/react";
import { useRef } from "react";
import { clipEnd } from "../../../shared/timeline/apply";
import { mediaName } from "../../../shared/media";
import {
  DEFAULT_HEAD,
  placeScenes,
  resetCameraFraming,
} from "../../../shared/timeline/scene";
import type { Box } from "../../../shared/timeline/scene";
import type { Clip, Fps, Timeline } from "../../../shared/timeline/schema";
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

/** Each side of the box, with the one it shares the picture's length with. */
const cells = [
  ["x", "X", "width"],
  ["y", "Y", "height"],
  ["width", "W", "x"],
  ["height", "H", "y"],
] as const satisfies readonly (readonly [keyof Box, string, keyof Box])[];

/** What is left of the picture beside `side`, in hundredths of a percent. */
const room = (side: number) => Math.floor((1 - side) * 1e4 + 1e-6) / 1e4;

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
  const framed =
    source?.head ||
    timeline.clips.some((clip) => clip.src === src && clip.cameraCloseUp);
  const name = mediaName(src);
  const previewed = useRef<Clip | undefined>(undefined);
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
  const cancel = () => {
    const shown = previewed.current;
    if (!shown) return;
    previewed.current = undefined;
    cancelPositionPreview(shown.id, shown.x ?? 0, shown.y ?? 0);
    cancelTransformPreview(shown.id, shown);
  };
  /** Draws the scene piece under the playhead as the server will place it, ahead of the reload. */
  const draft = (next: Box | undefined) => {
    const shown = piece();
    if (shown?.id !== previewed.current?.id) cancel();
    if (!shown || !source || !frame) return undefined;
    previewed.current = shown;
    const placed = placeScenes(
      {
        ...timeline,
        clips: next ? timeline.clips : resetCameraFraming(timeline.clips, src),
        sources: { ...timeline.sources, [src]: { ...source, head: next } },
      },
      frame,
    ).clips.find((clip) => clip.id === shown.id)!;
    previewPosition(shown.id, placed.x ?? 0, placed.y ?? 0);
    previewTransform(shown.id, placed, shown);
    return shown;
  };
  const setHead = async (next: Box | null) => {
    const shown = draft(next ?? undefined);
    previewed.current = undefined;
    const saved = editTimeline(projectId, "Set head box", () => [
      { type: "setSource", src, head: next },
    ]);
    if (!shown) return saved;
    await Promise.all([
      commitPositionPreview(() => saved),
      commitTransformPreview(shown, () => saved),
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
        <FieldRow
          label="Head box"
          onReset={framed ? () => setHead(null) : undefined}
        >
          {cells.map(([key, axis, other]) => (
            <ValueCell
              key={`${src}:${key}`}
              axis={axis}
              label={`Head box ${axis}`}
              value={head[key]}
              initial={framed ? undefined : DEFAULT_HEAD[key]}
              unit="percent"
              min={key === "x" || key === "y" ? 0 : 0.01}
              max={room(head[other])}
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
