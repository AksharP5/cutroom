import { CaretRight } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type {
  Clip,
  CommandInput,
  Fps,
  TitleEdit,
} from "../../../shared/timeline/schema";
import {
  cancelPositionsPreview,
  commitPositionPreview,
  previewPositions,
} from "../preview";
import { editTimeline } from "../timeline";
import { BlendRow } from "./BlendRow";
import { FadeRow } from "./SoundRows";
import { takesPictureFade } from "../../../shared/timeline/transition";
import { isKeyed, rounded } from "./Keyframes";
import { TITLE_SIZE, TitleLookRows, titleChange } from "./TitleSection";
import type { TitleLook } from "./TitleSection";
import { FieldRow, SHARED_TIP, ValueCell, ValueField } from "./ValueField";

type ClipEdit = Omit<
  Extract<CommandInput, { type: "setClip" }>,
  "type" | "clipId"
>;
type Property = "position" | "scale" | "rotation" | "opacity";

const LIMITS = {
  scale: { min: 0.01, max: 100 },
  rotation: { min: -3600, max: 3600 },
  opacity: { min: 0, max: 1 },
};
const clamp = (value: number, { min, max }: { min: number; max: number }) =>
  Math.min(max, Math.max(min, value));

/** Why one clip keeps its own value while the rest of the selection changes. */
function keptBy(clip: Clip, property: Property) {
  if (property !== "opacity") {
    if (clip.scene || clip.sceneSteps) return "placed by a scene";
    if (property !== "position" && clip.sourceRestrictions?.transform)
      return "transformed in the source";
  }
  return isKeyed(clip, property) ? "keyframed" : null;
}

/** The value every clip has, or Mixed. */
function common<T>(values: readonly T[]) {
  const [first] = values;
  return first !== undefined && values.every((value) => value === first)
    ? { value: first, mixed: false }
    : { value: null, mixed: values.length > 0 };
}

/** One edit to each clip that can take it, as one undo step. */
const editEach = (
  projectId: string,
  label: string,
  clips: readonly Clip[],
  takes: (clip: Clip) => boolean,
  edit: (clip: Clip) => ClipEdit,
) => {
  const ids = new Set(clips.map(({ id }) => id));
  return editTimeline(projectId, label, (current) =>
    current.clips.flatMap((clip) =>
      ids.has(clip.id) && takes(clip)
        ? [{ type: "setClip", clipId: clip.id, ...edit(clip) }]
        : [],
    ),
  );
};

function SharedSection({
  name,
  clips,
  kept = [],
  open,
  onToggle,
  children,
}: {
  name: string;
  clips: readonly Clip[];
  /** The properties whose rows pass some of the clips by. */
  kept?: readonly Property[];
  open: boolean;
  onToggle(open: boolean): void;
  children: ReactNode;
}) {
  const reasons = new Map<string, number>();
  for (const clip of clips) {
    const own = new Set(kept.map((property) => keptBy(clip, property)));
    for (const reason of own)
      if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return (
    <details
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
      className="inspector-section"
    >
      <summary>
        <CaretRight size={10} aria-hidden />
        <span>
          {name}
          <span className="inspector-subject-detail">
            {` · ${clips.length} ${clips.length === 1 ? "clip" : "clips"}`}
          </span>
        </span>
      </summary>
      {children}
      {reasons.size > 0 && (
        <p className="inspector-reason">
          Unchanged:{" "}
          {[...reasons]
            .map(([reason, count]) => `${count} ${reason}`)
            .join(", ")}
        </p>
      )}
    </details>
  );
}

type SharedProps = {
  projectId: string;
  /** The selected clips with a picture on unlocked tracks. */
  clips: readonly Clip[];
  fps: Fps;
  open: boolean;
  onToggle(open: boolean): void;
};

const NO_VALUE = { text: "-" };

/** Position, Scale and Rotation of several clips. */
export function SharedTransform({
  projectId,
  clips,
  fps,
  open,
  onToggle,
}: SharedProps) {
  if (!clips.length) return null;
  const taking = (property: Property) => (clip: Clip) =>
    keptBy(clip, property) === null;
  const placed = clips.filter(taking("position"));
  const scaled = clips.filter(taking("scale"));
  const turned = clips.filter(taking("rotation"));
  const saved = placed.map(({ id, x, y }) => ({
    clipId: id,
    x: x ?? 0,
    y: y ?? 0,
  }));
  const scale = common(
    scaled.flatMap(({ scaleX, scaleY }) => [scaleX ?? 1, scaleY ?? 1]),
  );
  const rotation = common(turned.map((clip) => clip.rotation ?? 0));
  const editScale = (to: (value: number) => number) =>
    void editEach(projectId, "Edit scale", scaled, taking("scale"), (clip) => {
      const [scaleX, scaleY] = [clip.scaleX ?? 1, clip.scaleY ?? 1].map(
        (value) => rounded(clamp(to(value), LIMITS.scale), true),
      );
      return { scaleX, scaleY };
    });
  const editRotation = (to: (value: number) => number) =>
    void editEach(
      projectId,
      "Edit rotation",
      turned,
      taking("rotation"),
      (clip) => ({
        rotation: rounded(clamp(to(clip.rotation ?? 0), LIMITS.rotation)),
      }),
    );
  return (
    <SharedSection
      name="Transform"
      clips={clips}
      kept={["position", "scale", "rotation"]}
      open={open}
      onToggle={onToggle}
    >
      <FieldRow label="Position" disabled={!placed.length}>
        {(["x", "y"] as const).map((axis) => {
          const { value, mixed } = common(saved.map((clip) => clip[axis]));
          const draft = (to: (value: number) => number) =>
            previewPositions(
              saved.map((clip) => ({ ...clip, [axis]: to(clip[axis]) })),
            );
          const commit = (to: (value: number) => number) => {
            draft(to);
            void commitPositionPreview(() =>
              editEach(
                projectId,
                "Edit position",
                placed,
                taking("position"),
                (clip) => ({ [axis]: to(clip[axis] ?? 0) }),
              ),
            );
          };
          return (
            <ValueCell
              key={axis}
              axis={axis.toUpperCase()}
              label={`Position ${axis.toUpperCase()}`}
              value={value === null ? null : rounded(value)}
              unset={NO_VALUE}
              mixed={mixed}
              initial={0}
              unit="pixels"
              min={-Infinity}
              fps={fps}
              disabled={!placed.length}
              tip={mixed ? SHARED_TIP : undefined}
              onPreview={(value) => draft(() => value)}
              onCancel={() => cancelPositionsPreview(saved)}
              onCommit={(value) => value !== null && commit(() => value)}
              shift={{
                unit: "pixels",
                from: 0,
                onPreview: (by) => draft((value) => value + by),
                onCommit: (by) => commit((value) => value + by),
              }}
            />
          );
        })}
      </FieldRow>
      <ValueField
        label="Scale"
        half
        {...scale}
        unset={NO_VALUE}
        initial={1}
        unit="percent"
        {...LIMITS.scale}
        fps={fps}
        disabled={!scaled.length}
        tip={
          scale.mixed
            ? SHARED_TIP
            : "Scale each clip from its own centre. Drag the label or use Up/Down. Shift for finer steps."
        }
        onCommit={(value) => value !== null && editScale(() => value)}
        shift={{
          unit: "percent",
          from: 1,
          onCommit: (ratio) => editScale((value) => value * ratio),
        }}
      />
      <ValueField
        label="Rotation"
        half
        {...rotation}
        unset={NO_VALUE}
        initial={0}
        unit="degrees"
        {...LIMITS.rotation}
        fps={fps}
        disabled={!turned.length}
        tip={
          rotation.mixed
            ? SHARED_TIP
            : "Degrees clockwise about each clip's centre. Drag the label or use Up/Down. Shift for 10 degrees."
        }
        onCommit={(value) => value !== null && editRotation(() => value)}
        shift={{
          unit: "degrees",
          from: 0,
          onCommit: (by) => editRotation((value) => value + by),
        }}
      />
    </SharedSection>
  );
}

/** Opacity, picture fades and Blend of several clips. */
export function SharedComposite({
  projectId,
  clips,
  fps,
  open,
  onToggle,
}: SharedProps) {
  if (!clips.length) return null;
  const takes = (clip: Clip) => keptBy(clip, "opacity") === null;
  const faded = clips.filter(takes);
  const fading = clips.filter(takesPictureFade);
  const opacity = common(faded.map((clip) => clip.opacity));
  const blend = common(clips.map((clip) => clip.style.blend ?? "normal"));
  const editOpacity = (to: (value: number | null) => number | null) =>
    void editEach(projectId, "Edit opacity", faded, takes, (clip) => ({
      opacity: to(clip.opacity),
    }));
  return (
    <SharedSection
      name="Composite"
      clips={clips}
      kept={["opacity"]}
      open={open}
      onToggle={onToggle}
    >
      <ValueField
        label="Opacity"
        half
        allowAuto
        {...opacity}
        unset={faded.length ? undefined : NO_VALUE}
        initial={null}
        unit="percent"
        {...LIMITS.opacity}
        bounded
        fps={fps}
        disabled={!faded.length}
        tip={opacity.mixed ? SHARED_TIP : undefined}
        onCommit={(value) => editOpacity(() => value)}
        shift={{
          unit: "percent",
          from: 0,
          onCommit: (by) =>
            editOpacity((value) =>
              rounded(clamp((value ?? 1) + by, LIMITS.opacity), true),
            ),
        }}
      />
      {fading.length > 0 && (
        <FadeRow projectId={projectId} clips={fading} fps={fps} picture />
      )}
      <BlendRow
        value={
          blend.value === null || blend.value === "normal"
            ? undefined
            : blend.value
        }
        mixed={blend.mixed}
        disabled={false}
        onChange={(blend) =>
          void editEach(
            projectId,
            "Edit blend mode",
            clips,
            () => true,
            () => ({ style: { blend } }),
          )
        }
      />
    </SharedSection>
  );
}

/** The look of several titles. */
export function SharedTitles({
  projectId,
  clips,
  fps,
  fonts,
  open,
  onToggle,
}: SharedProps & { fonts: readonly string[] }) {
  const titles = clips.flatMap(({ title }) => title ?? []);
  const [first] = titles;
  if (!first) return null;
  const takes = (clip: Clip) => clip.title !== null;
  const shared = (field: keyof TitleLook) =>
    titles.every((title) => title[field] === first[field]);
  const look: TitleLook = {
    ...(shared("font") && { font: first.font }),
    ...(shared("weight") && { weight: first.weight }),
    ...(shared("italic") && { italic: first.italic }),
    ...(shared("size") && { size: first.size }),
    ...(shared("color") && { color: first.color }),
    ...(shared("align") && { align: first.align }),
    ...(shared("position") && { position: first.position }),
  };
  const edit = (title: TitleEdit) =>
    void editEach(projectId, "Edit titles", clips, takes, (clip) =>
      titleChange(clip, title),
    );
  return (
    <SharedSection
      name="Title"
      clips={clips.filter(takes)}
      open={open}
      onToggle={onToggle}
    >
      <TitleLookRows
        projectId={projectId}
        look={look}
        fonts={fonts}
        fps={fps}
        disabled={false}
        onEdit={edit}
        onScale={(ratio) =>
          void editEach(
            projectId,
            "Edit titles",
            clips,
            takes,
            ({ title }) => ({
              title: {
                size: Math.round(clamp((title?.size ?? 0) * ratio, TITLE_SIZE)),
              },
            }),
          )
        }
      />
    </SharedSection>
  );
}
