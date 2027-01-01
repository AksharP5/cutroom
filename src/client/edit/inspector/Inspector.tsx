import { isAudioKind } from "../../../shared/timeline/schema";
import type { Clip, Fps, Timeline } from "../../../shared/timeline/schema";
import {
  Activity,
  useContext,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { MouseEvent } from "react";
import { create } from "zustand";
import {
  ArrowCounterClockwise,
  CaretRight,
  ClosedCaptioning,
  SidebarSimple,
  Warning,
} from "@phosphor-icons/react";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { clearAudioAutomation, shiftGain } from "../../../shared/timeline/mix";
import { z } from "zod";
import { toFrames } from "../../../shared/timeline/apply";
import { api, json } from "../../api";
import { EditorToolsContext } from "../editorTools";
import { Scopes } from "../scopes/Scopes";
import { trackRows } from "../../timeline/math";
import {
  focusByKeyboard,
  focusPanel,
  keymap,
  reachedByKeyboard,
  returnPointerFocus,
  useKeymap,
} from "../../keymap";
import { showToast, useWorkspace } from "../../workspace";
import {
  compositionName,
  editTimeline,
  loadTimeline,
  useTimeline,
} from "../timeline";
import { NO_CLIP } from "../../../shared/preview";
import { openClip } from "../compositions";
import { useClipParts, useKeptPart } from "../parts";
import { formatTimecode } from "../../../shared/timeline/timecode";
import { TimecodeText } from "../../components/TimecodeText";
import { combinedGainText, inspectorSubject, timingCommands } from "./fields";
import type { TimingField } from "./fields";
import { TransitionSection } from "./TransitionSection";
import { SourceOut, SpeedRows } from "./SpeedRows";
import { hasRamp, takesSpeed } from "../../../shared/timeline/speed";
import { FieldRow, ValueCell, ValueField } from "./ValueField";
import { FxRack } from "./FxRack";
import { AudioGroupRouting } from "./AudioGroupRouting";
import { FadeRow, MuteRow } from "./SoundRows";
import { takesPictureFade } from "../../../shared/timeline/transition";
import { TextField } from "./TextField";
import { LayerTextFields } from "./LayerTextFields";
import { PartSection, PartsList } from "./PartSection";
import { TitleSection } from "./TitleSection";
import { isTitle } from "../../../shared/timeline/title";
import {
  clipName,
  plainWords,
  sourceName,
} from "../../../shared/timeline/labels";
import { BlendRow } from "./BlendRow";
import {
  SharedComposite,
  SharedTitles,
  SharedTransform,
} from "./SharedSections";
import { MaskRows } from "./MaskRows";
import { StyleSection } from "./StyleSection";
import { editStyle } from "../../../shared/timeline/elementStyle";
import { lookCss } from "../../../shared/timeline/transform";
import { canHaveGrade } from "../../../shared/timeline/grade";
import { ColorSection } from "./ColorSection";
import { BackgroundRow } from "./BackgroundRow";
import { canRemoveBackground } from "../../../shared/timeline/background";
import { offlineMediaPath } from "../offlineMedia";
import {
  BindImageVariable,
  BindVariable,
  SceneVariablesSection,
} from "./VariablesSection";
import { TransformFields } from "./TransformFields";
import { MotionSection } from "./MotionSection";
import { RegionSection } from "./RegionSection";
import { valueAt } from "../../../shared/timeline/keyframes";
import {
  KeyframeButton,
  cancelKeyframeDraft,
  commitKeyframe,
  draftKeyframe,
  isKeyed,
  rounded,
  useClipFrame,
} from "./Keyframes";
import { useInspectorChanges } from "../reviewChanges";
import { SelectionSummary } from "./SelectionSummary";
import { SceneSection } from "./SceneSection";
import { SourceSection } from "./SourceSection";
import { ChangeList } from "./ChangeList";
import { stepName } from "../CompositionPath";
import { TimelineOverview } from "./TimelineOverview";
import { transport } from "../transport";
import {
  previewPosition,
  observePosition,
  usePositionWarning,
  useTextWarning,
  cancelPositionPreview,
  commitPositionPreview,
  changedCss,
  commitLookPreview,
  commitTextPreview,
  previewLook,
  previewText,
  usePictureMove,
  useTextEdit,
} from "../preview";

/** Whether this session has shown a ramp in Timing yet. After that, Timing's open state is yours. */
let rampShown = false;

/** A text field or text area, where typing is under way. */
const isField = (target: EventTarget | null) =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

/** A Timing field a key asks for, such as Ctrl+D for Duration, focused once the inspector shows it. */
export const useTimingEdit = create<{ field: "Duration" | "Speed" | null }>(
  () => ({ field: null }),
);

export function InspectorToggle() {
  const open = useWorkspace((state) => state.inspector);
  return (
    <button
      className="edit-icon"
      aria-label="Inspector"
      aria-controls="clip-inspector"
      data-tip="Inspector"
      data-tip-keys={keymap.viewActiveWindowSelectionInspector.keys.join(", ")}
      aria-pressed={open}
      onClick={() => useWorkspace.setState({ inspector: !open })}
    >
      <SidebarSimple size={16} weight={open ? "fill" : "regular"} />
    </button>
  );
}

/** Follows a move made on the picture, so only these two fields render while it lasts. */
function PositionFields({
  projectId,
  clip,
  fps,
  disabled,
}: {
  projectId: string;
  clip: Clip;
  fps: Fps;
  disabled: boolean | undefined;
}) {
  const move = usePictureMove((state) => state.move);
  const local = useClipFrame(clip);
  const keyed = isKeyed(clip, "position");
  const now = valueAt(clip, "position", local);
  const value =
    move?.clipId === clip.id ? move : { x: rounded(now.x), y: rounded(now.y) };
  return (
    <FieldRow
      label="Position"
      disabled={disabled}
      keyframe={
        <KeyframeButton
          projectId={projectId}
          clip={clip}
          property="position"
          disabled={disabled}
        />
      }
      onReset={() =>
        keyed
          ? void commitKeyframe(projectId, clip, "position", local, {
              x: 0,
              y: 0,
            })
          : void editTimeline(projectId, "Reset position", () => [
              { type: "setClip", clipId: clip.id, x: null, y: null },
            ])
      }
    >
      {(["x", "y"] as const).map((axis) => (
        <ValueCell
          key={`${clip.id}:${axis}`}
          axis={axis.toUpperCase()}
          label={`Position ${axis.toUpperCase()}`}
          value={value[axis]}
          initial={0}
          unit="pixels"
          min={-Infinity}
          fps={fps}
          disabled={disabled}
          onPreview={(value) =>
            keyed
              ? draftKeyframe(clip, "position", { ...now, [axis]: value })
              : previewPosition(
                  clip.id,
                  axis === "x" ? value : (clip.x ?? 0),
                  axis === "y" ? value : (clip.y ?? 0),
                )
          }
          onCancel={() =>
            keyed
              ? cancelKeyframeDraft(clip)
              : cancelPositionPreview(clip.id, clip.x ?? 0, clip.y ?? 0)
          }
          onCommit={async (value) => {
            if (value === null) return;
            if (keyed) {
              draftKeyframe(clip, "position", { ...now, [axis]: value });
              await commitKeyframe(projectId, clip, "position", local, {
                ...now,
                [axis]: value,
              });
              return;
            }
            await commitPositionPreview(() =>
              editTimeline(projectId, "Edit position", () => [
                { type: "setClip", clipId: clip.id, [axis]: value },
              ]),
            );
          }}
        />
      ))}
    </FieldRow>
  );
}

/** Static opacity, or the keyframe at the playhead once Opacity has keyframes. */
function OpacityField({
  projectId,
  clip,
  fps,
  disabled,
}: {
  projectId: string;
  clip: Clip;
  fps: Fps;
  disabled: boolean | undefined;
}) {
  const local = useClipFrame(clip);
  const keyed = isKeyed(clip, "opacity");
  return (
    <ValueField
      label="Opacity"
      allowAuto={!keyed}
      max={1}
      bounded
      value={
        keyed ? rounded(valueAt(clip, "opacity", local), true) : clip.opacity
      }
      initial={keyed ? undefined : null}
      half
      disabled={disabled}
      keyframe={
        <KeyframeButton
          projectId={projectId}
          clip={clip}
          property="opacity"
          disabled={disabled}
        />
      }
      onReset={() =>
        keyed
          ? void commitKeyframe(projectId, clip, "opacity", local, 1)
          : void editTimeline(projectId, "Restore source opacity", () => [
              { type: "setClip", clipId: clip.id, opacity: null },
            ])
      }
      unit="percent"
      fps={fps}
      onPreview={
        keyed ? (opacity) => draftKeyframe(clip, "opacity", opacity) : undefined
      }
      onCancel={keyed ? () => cancelKeyframeDraft(clip) : undefined}
      onCommit={(opacity) => {
        if (keyed) {
          if (opacity === null) return;
          void commitKeyframe(projectId, clip, "opacity", local, opacity);
          return;
        }
        void editTimeline(projectId, "Edit opacity", () => [
          { type: "setClip", clipId: clip.id, opacity },
        ]);
      }}
    />
  );
}

function CombinedGain({
  clips,
  tracks,
}: {
  clips: readonly Clip[];
  tracks: Timeline["tracks"];
}) {
  const gains = clips
    .filter((clip) => !clip.trackGainWarning)
    .map(
      (clip) =>
        (clip.volume ?? 1) *
        tracks.find((track) => track.index === clip.track)!.volume,
    );
  const text = combinedGainText(gains);
  if (text === null) return null;
  return (
    <div
      className="inspector-cell inspector-net"
      title="Net gain: clip gain × track gain, before fades and automation. Authored audio groups are excluded."
    >
      <span aria-hidden="true">Net</span>
      <output aria-label="Combined static gain">{text}</output>
    </div>
  );
}

/**
 * A section opened near the panel's foot moves up to show what it holds. A key pressed before it
 * has can already have brought a field into view, and that field stays there.
 */
function showOpenedSection({ target, currentTarget }: MouseEvent) {
  if (!(target instanceof Element)) return;
  const section = target.closest("summary")?.parentElement;
  if (!(section instanceof HTMLDetailsElement) || section.open) return;
  section.addEventListener(
    "toggle",
    () =>
      requestAnimationFrame(() => {
        const focused = document.activeElement;
        if (currentTarget.contains(focused) && isField(focused)) return;
        section.scrollIntoView({ block: "nearest" });
      }),
    { once: true },
  );
}

export function Inspector({
  projectId,
  projectPath,
  projectName,
}: {
  projectId: string;
  projectPath: string;
  projectName: string;
}) {
  const mode = useContext(EditorToolsContext)?.mode;
  const open = useWorkspace((state) => state.inspector);
  const view = useTimeline((state) => state.view);
  const currentSelection = useTimeline((state) => state.selection);
  const selection = useDeferredValue(currentSelection);
  const selectionPending = selection !== currentSelection;
  const fileChanges = useWorkspace((state) => state.fileChanges);
  const fileListingLoaded = useWorkspace((state) =>
    Boolean(view && state.fileListingCompositions[view.composition]),
  );
  const root = useRef<HTMLElement>(null);
  // Keep Changes rows steady while the inspector is in use.
  // A scrub or drag anywhere holds the list until release.
  const [pointerInside, setPointerInside] = useState(false);
  const [fieldFocused, setFieldFocused] = useState(false);
  const gesture = useWorkspace((state) => state.gesture);
  const holdChanges = pointerInside || fieldFocused || gesture;
  useEffect(() => {
    // Native listeners, since React derives enter and leave from over and out. When the hovered
    // control is removed (a cleared mark's button) and the pointer leaves before the next frame,
    // the out event targets the removed node, React never sees it, and the hold would stick.
    const inspector = root.current!;
    const enter = () => setPointerInside(true);
    const leave = () => setPointerInside(false);
    inspector.addEventListener("pointerenter", enter);
    inspector.addEventListener("pointerleave", leave);
    return () => {
      inspector.removeEventListener("pointerenter", enter);
      inspector.removeEventListener("pointerleave", leave);
    };
  }, []);
  // Its panel key opens it first. Focus waits for that render, since a closed inspector is inert.
  const [focusRequests, setFocusRequests] = useState(0);
  useKeymap({
    viewActiveWindowSelectionInspector: () => {
      useWorkspace.setState({ inspector: true });
      setFocusRequests((count) => count + 1);
    },
  });
  useEffect(() => {
    if (focusRequests) focusPanel(root.current);
  }, [focusRequests]);
  const [audioOpen, setAudioOpen] = useState(true);
  const [transformOpen, setTransformOpen] = useState(
    () =>
      window.innerHeight >=
      Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--breakpoint-short",
        ),
      ),
  );
  const [compositeOpen, setCompositeOpen] = useState(true);
  const [textOpen, setTextOpen] = useState(true);
  const [titleOpen, setTitleOpen] = useState(true);
  const [regionOpen, setRegionOpen] = useState(true);
  // Closed until opened, so a text clip's Timing stays in view; the choice then holds.
  const [styleOpen, setStyleOpen] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);
  // The timeline's look keeps its own choice, apart from a clip's Colour.
  const [lookOpen, setLookOpen] = useState(false);
  const [timingOpen, setTimingOpen] = useState(true);
  const [sourceOpen, setSourceOpen] = useState(true);
  useEffect(() => {
    // Timeline presses prevent the browser's usual blur. Commit before they change selection.
    const blur = (event: PointerEvent) => {
      const active = document.activeElement;
      if (
        (active instanceof HTMLInputElement ||
          active instanceof HTMLTextAreaElement) &&
        root.current?.contains(active) &&
        active !== event.target
      )
        active.blur();
    };
    document.addEventListener("pointerdown", blur, true);
    return () => document.removeEventListener("pointerdown", blur, true);
  }, []);
  useEffect(() => {
    if (mode !== "draw" && mode !== "comment") return;
    const width = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue(
        "--breakpoint-drawer",
      ),
    );
    const query = matchMedia(`(width < ${width}px)`);
    const close = () => {
      if (query.matches) useWorkspace.setState({ inspector: false });
    };
    close();
    query.addEventListener("change", close);
    return () => query.removeEventListener("change", close);
  }, [mode]);
  const timeline = view?.timeline;
  const subject = timeline ? inspectorSubject(timeline, selection) : null;
  const clip = subject?.clip;
  const selectedSound =
    timeline?.clips.filter(
      (item) => selection.ids.has(item.id) && item.hasAudio,
    ) ?? [];
  // Several clips that are not one linked subject still share gain, mute and fade fields.
  const sound =
    !subject && selection.ids.size > 1
      ? selectedSound.filter(
          (item) =>
            !timeline?.tracks.find((track) => track.index === item.track)
              ?.locked,
        )
      : [];
  const selected =
    timeline?.clips.filter((item) => selection.ids.has(item.id)) ?? [];
  const pictures = selected.filter(
    (item) =>
      !isAudioKind(item.kind) &&
      !item.adjustment &&
      !timeline?.tracks.find((track) => track.index === item.track)?.locked,
  );
  /** Another selection starts its shared fields afresh. */
  const shared = [...selection.ids].join("|");
  const sources = [
    ...new Set(
      subject?.members.flatMap((item) =>
        item.kind === "video" && item.src !== null ? [item.src] : [],
      ),
    ),
  ];
  const mixedGain = sound.some(
    (item) => (item.volume ?? 1) !== (sound[0]!.volume ?? 1),
  );
  const editSoundGain = (gain: (clip: Clip) => number | null) => {
    const ids = new Set(sound.map((clip) => clip.id));
    // One batch, so the whole selection is one undo step.
    void editTimeline(projectId, "Edit gain", (current) =>
      current.clips.flatMap((clip) => {
        if (!ids.has(clip.id)) return [];
        const volume = gain(clip);
        return volume === (clip.volume ?? 1)
          ? []
          : [{ type: "setClip", clipId: clip.id, volume }];
      }),
    );
  };
  const warning = usePositionWarning((state) => state.warning);
  /** The clip whose parts show, or the composition itself while no clip is selected. */
  const partsOwner =
    clip?.id ?? (timeline && !selection.ids.size ? NO_CLIP : null);
  const pickedPart =
    selection.part && selection.part.clip === partsOwner
      ? selection.part.id
      : null;
  // Plain words hold no parts of their own.
  const graphic =
    clip?.kind === "element" &&
    !clip.adjustment &&
    !isTitle(clip) &&
    (clip.text === null || !!clip.sourceRestrictions?.text);
  const parts = useClipParts({
    projectId,
    composition: view?.composition ?? "",
    clipId:
      open &&
      selection.transition === undefined &&
      (graphic ||
        pickedPart !== null ||
        (!clip && view?.drawsOutsideClips === true))
        ? partsOwner
        : null,
    revision: view?.revision ?? "",
  });
  useKeptPart(partsOwner, selection.part, parts);
  useEffect(() => {
    observePosition(
      pickedPart !== null
        ? partsOwner
        : clip && !isAudioKind(clip.kind)
          ? clip.id
          : null,
      clip?.sourceRestrictions?.text ? null : (clip?.text ?? null),
      clip ?? null,
      pickedPart,
    );
  }, [
    projectId,
    clip?.id,
    pickedPart,
    clip?.text,
    clip?.sourceRestrictions?.text,
    clip?.scaleX,
    clip?.scaleY,
    clip?.rotation,
    JSON.stringify(clip?.crop),
  ]);
  useEffect(() => () => observePosition(null), [projectId]);
  const textEdit = useTextEdit((state) => state.clipId);
  useEffect(() => {
    if (!textEdit || !open || selectionPending) return;
    // A scene's fields load from its file; its Scene variables section takes the request.
    if (clip && textEdit === clip.id && clip.kind === "composition" && clip.src)
      return;
    if (textEdit === partsOwner && pickedPart !== null && !parts.snapshot)
      return;
    // The section opens first; its field exists on the next pass.
    if (textEdit === partsOwner && !textOpen) {
      setTextOpen(true);
      return;
    }
    useTextEdit.setState({ clipId: null });
    if (textEdit !== partsOwner) return;
    const field = root.current?.querySelector<HTMLTextAreaElement>(
      '.inspector-text textarea[aria-label="Text"]',
    );
    // A field that cannot be edited still shows its reason; there is nothing to type into.
    if (!field || field.disabled) return;
    field.focus();
    // Typing replaces the words, so retitling is double-click, type, Enter.
    field.select();
  }, [
    textEdit,
    open,
    selectionPending,
    partsOwner,
    clip?.kind,
    clip?.src,
    textOpen,
    pickedPart,
    parts.snapshot,
  ]);
  // A ramp you can't see is the bug: Timing opens the first time a ramped clip is selected.
  const ramped = !!clip && hasRamp(clip);
  useEffect(() => {
    if (!ramped || rampShown) return;
    rampShown = true;
    setTimingOpen(true);
  }, [ramped]);
  const timingEdit = useTimingEdit((state) => state.field);
  useEffect(() => {
    if (!timingEdit || !open || selectionPending) return;
    if (clip && !timingOpen) {
      setTimingOpen(true);
      return;
    }
    useTimingEdit.setState({ field: null });
    const input = root.current?.querySelector(
      `.inspector-timing input[aria-label="${timingEdit}"]`,
    );
    if (input instanceof HTMLInputElement && !input.disabled)
      return focusByKeyboard(input);
    const what = timingEdit.toLowerCase();
    showToast(
      clip
        ? `This clip has no ${what} to change.`
        : `Select one clip to change its ${what}.`,
      null,
      { tone: "info", transient: true },
    );
  }, [timingEdit, open, selectionPending, clip?.id, timingOpen]);
  useLayoutEffect(() => {
    if (!fieldFocused) return;
    const field = root.current?.querySelector(".inspector-timing input:focus");
    if (field && reachedByKeyboard(field))
      field.scrollIntoView({ block: "nearest" });
  }, [fieldFocused, colorOpen]);
  const textWarning = useTextWarning((state) => state.warning);
  const textWarningFrame =
    textWarning &&
    textWarning.clipId === clip?.id &&
    textWarning.text === clip?.text &&
    timeline
      ? Math.floor(
          (textWarning.time * timeline.fps.num) / timeline.fps.den + 1e-6,
        )
      : null;
  const positionWarning = warning?.clipId === clip?.id ? warning : null;
  const warningFrame =
    positionWarning && timeline
      ? Math.floor(
          (positionWarning.time * timeline.fps.num) / timeline.fps.den + 1e-6,
        )
      : null;
  // A title's look is its own; the Style section is for every other visual clip.
  const titled = !!clip && isTitle(clip);
  const placedByScene = !!clip && (!!clip.scene || !!clip.sceneSteps);
  const name =
    clip &&
    (clip.label?.trim() ||
      (clip.src && sourceName(clip.src)) ||
      (clip.title && clip.textPreview) ||
      (clip.adjustment && clipName(clip)) ||
      plainWords(clip.id));
  const changeClips = subject
    ? subject.members.map((member) => member.id)
    : selection.ids.size > 1
      ? [...selection.ids]
      : undefined;
  const changes =
    useInspectorChanges(
      projectId,
      open && !!timeline && selection.transition === undefined,
      changeClips,
    ) ?? [];
  const changeList = timeline && (
    <ChangeList
      key={selection.anchor}
      projectId={projectId}
      timeline={timeline}
      edits={changes}
      clipIds={changeClips}
      limit={3}
      times={selection.ids.size > 1 && !subject}
      hold={holdChanges}
    />
  );
  const track =
    timeline &&
    clip &&
    trackRows(timeline.tracks, {
      video: 0,
      audio: 0,
      seam: 0,
      divider: 0,
    }).rows.find((row) => row.track.index === clip.track);
  const timing = (field: TimingField, value: number | null) => {
    if (!clip || !timeline || value === null) return;
    void editTimeline(projectId, "Edit timing", (current) =>
      timingCommands(current, clip.id, field, value),
    );
  };
  const textField = clip?.text != null && (
    <TextField
      key={clip.id}
      value={clip.text}
      disabled={track?.track.locked}
      reason={
        parts.snapshot?.parts.some(
          ({ text, reason }) => text !== null && reason === null,
        )
          ? "These words are in several parts. Choose one below to edit it."
          : clip.sourceRestrictions?.text
      }
      onDraft={(text) => previewText(clip.id, text)}
      onCommit={(text) => {
        void commitTextPreview(() =>
          editTimeline(projectId, "Edit text", () => [
            { type: "setClip", clipId: clip.id, text },
          ]),
        );
      }}
    />
  );
  const content = (
    <div
      className="inspector-subject"
      inert={selectionPending}
      onClick={showOpenedSection}
    >
      {timeline && selection.ids.size > 1 && !subject ? (
        <div className="inspector-content">
          <p className="inspector-empty">{selection.ids.size} clips selected</p>
          <SelectionSummary
            clips={timeline.clips.filter((clip) => selection.ids.has(clip.id))}
            fps={timeline.fps}
          />
          <SharedTitles
            key={`${shared}:titles`}
            projectId={projectId}
            clips={pictures.filter(isTitle)}
            fps={timeline.fps}
            fonts={timeline.fonts ?? []}
            open={titleOpen}
            onToggle={setTitleOpen}
          />
          <SceneSection
            projectId={projectId}
            timeline={timeline}
            frame={view!.size}
            clips={selected}
            stretch={selection.scene}
          />
          <SharedTransform
            key={`${shared}:transform`}
            projectId={projectId}
            clips={pictures}
            fps={timeline.fps}
            open={transformOpen}
            onToggle={setTransformOpen}
          />
          <SharedComposite
            key={`${shared}:composite`}
            projectId={projectId}
            clips={pictures}
            fps={timeline.fps}
            open={compositeOpen}
            onToggle={setCompositeOpen}
          />
          {sound.length > 0 && (
            <details
              open={audioOpen}
              onToggle={(event) => setAudioOpen(event.currentTarget.open)}
              className="inspector-section inspector-audio"
            >
              <summary>
                <CaretRight size={10} aria-hidden />
                <span>
                  Audio
                  <span className="inspector-subject-detail">
                    {` · ${sound.length} ${sound.length === 1 ? "clip" : "clips"}`}
                  </span>
                </span>
              </summary>
              <AudioGroupRouting
                key={selectedSound.map(({ id }) => id).join("|")}
                projectId={projectId}
                clips={selectedSound}
                timeline={timeline}
              />
              {sound.some((clip) => clip.trackGainWarning) && (
                <p className="inspector-warning inspector-bus-note" role="note">
                  Track gain does not apply to selected clips with an authored
                  audio group.
                </p>
              )}
              <ValueField
                key={`${selection.anchor}:gain`}
                label="Gain"
                value={mixedGain ? null : (sound[0]!.volume ?? 1)}
                initial={1}
                mixed={mixedGain}
                unit="gain"
                max={MAX_AUDIO_GAIN}
                bounded
                fps={timeline.fps}
                after={<CombinedGain clips={sound} tracks={timeline.tracks} />}
                tip="Gain in dB. Drag the label or use Up/Down to move clips at different levels together. Type a level to set them all."
                shift={{
                  unit: "gain",
                  from: 1,
                  onCommit: (ratio) =>
                    editSoundGain((clip) => shiftGain(clip.volume, ratio)),
                }}
                onCommit={(volume) => editSoundGain(() => volume)}
              />
              <MuteRow projectId={projectId} clips={sound} />
              <FadeRow
                key={`${selection.anchor}:fades`}
                projectId={projectId}
                clips={sound}
                fps={timeline.fps}
              />
            </details>
          )}
          {changeList}
        </div>
      ) : selection.transition !== undefined && timeline ? (
        <TransitionSection
          projectId={projectId}
          timeline={timeline}
          incoming={selection.transition}
        />
      ) : timeline && view && partsOwner && pickedPart !== null ? (
        <PartSection
          projectId={projectId}
          clipId={partsOwner}
          clipName={clip ? name || clip.id : compositionName(view.composition)}
          partId={pickedPart}
          built={selection.part?.built}
          parts={parts}
          fps={timeline.fps}
          fonts={timeline.fonts ?? []}
          textOpen={textOpen}
          onTextToggle={setTextOpen}
        />
      ) : !timeline || !view || !clip ? (
        <TimelineOverview
          projectId={projectId}
          projectPath={projectPath}
          name={view ? stepName(view.composition, projectName) : projectName}
          view={view}
          parts={parts.snapshot?.parts}
          edits={changes}
          hold={holdChanges}
          lookOpen={lookOpen}
          onLookToggle={setLookOpen}
        />
      ) : (
        <div className="inspector-content">
          <div className="inspector-clip" data-kind={clip.kind}>
            <strong title={name || undefined}>{name}</strong>
            <span className="inspector-clip-meta">
              <span>
                {titled
                  ? "Title"
                  : clip.adjustment
                    ? "Adjustment layer"
                    : clip.kind === "element"
                      ? "Text"
                      : clip.kind[0]!.toUpperCase() + clip.kind.slice(1)}{" "}
                on {track?.id}
              </span>
              <time>
                <TimecodeText
                  timecode={formatTimecode(clip.start, timeline.fps)}
                />
              </time>
            </span>
            {clip.captions && (
              <button
                type="button"
                className="text-button inspector-clip-action"
                onClick={() => void openClip(projectId, clip)}
              >
                <ClosedCaptioning size={14} />
                Edit captions
              </button>
            )}
          </div>
          {clip.region && !isAudioKind(clip.kind) && (
            <RegionSection
              projectId={projectId}
              clip={clip}
              region={clip.region}
              fps={timeline.fps}
              disabled={track?.track.locked ?? false}
              open={regionOpen}
              onToggle={setRegionOpen}
            />
          )}
          {/* A scene's own words lead: they are what a placed graphic is for. */}
          {clip.kind === "composition" && clip.src && (
            <SceneVariablesSection
              key={`${projectId}:${view!.composition}:${clip.id}:scene`}
              projectId={projectId}
              composition={view!.composition}
              clipId={clip.id}
              revision={view!.revision}
              disabled={track?.track.locked ?? false}
            />
          )}
          {!isAudioKind(clip.kind) && !clip.adjustment && (
            <MotionSection
              key={`${projectId}:${view!.composition}:${clip.id}`}
              projectId={projectId}
              composition={view!.composition}
              clip={clip}
              revision={view!.revision}
              fps={timeline.fps}
              disabled={track?.track.locked ?? false}
            />
          )}
          {clip.text !== null && (
            <details
              open={textOpen}
              onToggle={(event) => setTextOpen(event.currentTarget.open)}
              className="inspector-section"
            >
              <summary>
                <CaretRight size={10} aria-hidden />
                Text
              </summary>
              {clip.kind === "element" && clip.sourceRestrictions?.text ? (
                <LayerTextFields
                  key={`${projectId}:${view!.composition}:${clip.id}`}
                  clipId={clip.id}
                  parts={parts}
                  disabled={track?.track.locked}
                  fallback={textField}
                />
              ) : (
                textField
              )}
              {textWarningFrame !== null && timeline && (
                <p className="inspector-warning" role="status">
                  <Warning size={14} aria-hidden />
                  <span>
                    {clip.variableBindings?.text
                      ? "The preview shows different words at "
                      : "This clip's script replaces its text at "}
                    {formatTimecode(textWarningFrame, timeline.fps)}.
                  </span>
                </p>
              )}
              {!track?.track.locked && (
                <BindVariable
                  projectId={projectId}
                  clip={clip}
                  name={name || clip.id}
                />
              )}
            </details>
          )}
          {parts.snapshot && (
            <PartsList
              key={`${clip.id}:parts`}
              clipId={clip.id}
              parts={parts.snapshot.parts}
            />
          )}
          {titled && (
            <TitleSection
              projectId={projectId}
              clip={clip}
              fps={timeline.fps}
              fonts={timeline.fonts ?? []}
              disabled={track?.track.locked ?? false}
              open={titleOpen}
              onToggle={setTitleOpen}
            />
          )}
          {clip.kind === "image" && (
            <BindImageVariable
              projectId={projectId}
              clip={clip}
              name={name || clip.id}
              disabled={track?.track.locked ?? false}
            />
          )}
          <SceneSection
            projectId={projectId}
            timeline={timeline}
            frame={view!.size}
            clips={selected}
            stretch={selection.scene}
          />
          {sources.map((src) => (
            <SourceSection
              key={src}
              projectId={projectId}
              timeline={timeline}
              src={src}
              frame={view!.size}
              fps={timeline.fps}
              open={sourceOpen}
              onToggle={setSourceOpen}
            />
          ))}
          {!isAudioKind(clip.kind) && !clip.adjustment && (
            <details
              open={transformOpen}
              onToggle={(event) => setTransformOpen(event.currentTarget.open)}
              className="inspector-section"
            >
              <summary>
                <CaretRight size={10} aria-hidden />
                Transform
              </summary>
              <button
                type="button"
                className="inspector-section-reset"
                aria-label="Reset transform"
                data-tip="Reset transform"
                disabled={
                  [clip.x, clip.y, clip.scaleX, clip.rotation, clip.crop].every(
                    (value) => value === null,
                  ) ||
                  track?.track.locked ||
                  placedByScene
                }
                onClick={() => {
                  // Keyframed rows have no static value; their keyframes stay.
                  const restricted = !!clip.sourceRestrictions?.transform;
                  void editTimeline(projectId, "Reset transform", () => [
                    {
                      type: "setClip",
                      clipId: clip.id,
                      ...(clip.x !== null || clip.y !== null
                        ? { x: null, y: null }
                        : {}),
                      ...(!restricted &&
                        clip.scaleX !== null && { scale: null }),
                      ...(!restricted &&
                        clip.rotation !== null && { rotation: null }),
                      ...(!restricted && clip.crop !== null && { crop: null }),
                    },
                  ]);
                }}
              >
                <ArrowCounterClockwise size={12} aria-hidden />
              </button>
              {placedByScene ? (
                <p className="inspector-reason">Placed by its scene</p>
              ) : (
                <PositionFields
                  projectId={projectId}
                  clip={clip}
                  fps={timeline.fps}
                  disabled={track?.track.locked}
                />
              )}
              {placedByScene ? null : clip.sourceRestrictions?.transform ? (
                <p className="inspector-reason">
                  {clip.sourceRestrictions.transform}
                </p>
              ) : (
                <TransformFields
                  key={clip.id}
                  projectId={projectId}
                  clip={clip}
                  fps={timeline.fps}
                  disabled={track?.track.locked}
                />
              )}
              {warningFrame !== null && (
                <p className="inspector-warning" role="status">
                  <Warning size={14} aria-hidden />
                  <span>
                    This clip's animation overrides{" "}
                    {new Intl.ListFormat("en").format(
                      positionWarning!.properties,
                    )}{" "}
                    at{" "}
                    <button
                      type="button"
                      title="Seek to this frame"
                      onClick={() => transport.seek(warningFrame)}
                    >
                      {formatTimecode(warningFrame, timeline.fps)}
                    </button>
                    .
                  </span>
                </p>
              )}
            </details>
          )}
          {!isAudioKind(clip.kind) && !clip.adjustment && (
            <details
              open={compositeOpen}
              onToggle={(event) => setCompositeOpen(event.currentTarget.open)}
              className="inspector-section"
            >
              <summary>
                <CaretRight size={10} aria-hidden />
                Composite
              </summary>
              <button
                type="button"
                className="inspector-section-reset"
                aria-label="Reset composite"
                data-tip="Reset composite"
                disabled={
                  (clip.opacity === null &&
                    !clip.style.blend &&
                    !clip.style.mask &&
                    !clip.background) ||
                  track?.track.locked
                }
                onClick={() =>
                  void editTimeline(projectId, "Reset composite", () => [
                    {
                      type: "setClip",
                      clipId: clip.id,
                      ...(clip.opacity !== null && { opacity: null }),
                      ...((clip.style.blend || clip.style.mask) && {
                        style: {
                          ...(clip.style.blend && { blend: null }),
                          ...(clip.style.mask && { mask: null }),
                        },
                      }),
                      ...(clip.background && { background: null }),
                      ...(clip.pictureFadeIn && { pictureFadeIn: 0 }),
                      ...(clip.pictureFadeOut && { pictureFadeOut: 0 }),
                    },
                  ])
                }
              >
                <ArrowCounterClockwise size={12} aria-hidden />
              </button>
              <OpacityField
                key={clip.id}
                projectId={projectId}
                clip={clip}
                fps={timeline.fps}
                disabled={track?.track.locked}
              />
              {takesPictureFade(clip) && (
                <FadeRow
                  projectId={projectId}
                  clips={[clip]}
                  fps={timeline.fps}
                  picture
                  disabled={track?.track.locked}
                />
              )}
              <BlendRow
                value={clip.style.blend}
                disabled={track?.track.locked ?? false}
                onChange={(blend) =>
                  void editTimeline(projectId, "Edit blend mode", () => [
                    { type: "setClip", clipId: clip.id, style: { blend } },
                  ])
                }
              />
              {!titled && (
                <MaskRows
                  projectId={projectId}
                  clip={clip}
                  frame={view!.size}
                  fps={timeline.fps}
                  disabled={track?.track.locked ?? false}
                />
              )}
              {canRemoveBackground(clip) && (
                <BackgroundRow
                  key={`${clip.id}:background`}
                  projectId={projectId}
                  clip={clip}
                  disabled={track?.track.locked ?? false}
                  offline={
                    offlineMediaPath(
                      fileChanges,
                      view!.composition,
                      clip.src,
                      fileListingLoaded,
                    ) !== null
                  }
                />
              )}
            </details>
          )}
          {canHaveGrade(clip.kind, clip.adjustment) && (
            <ColorSection
              projectId={projectId}
              composition={view!.composition}
              clip={clip}
              fps={timeline.fps}
              disabled={track?.track.locked ?? false}
              open={colorOpen}
              visible={open}
              onToggle={setColorOpen}
            />
          )}
          {!isAudioKind(clip.kind) && !clip.adjustment && !titled && (
            <StyleSection
              projectId={projectId}
              clip={clip}
              fps={timeline.fps}
              fonts={timeline.fonts ?? []}
              disabled={track?.track.locked ?? false}
              open={styleOpen}
              onToggle={setStyleOpen}
              picture={{ clipId: clip.id, partId: null }}
              onEdit={(style) =>
                void commitLookPreview(() =>
                  editTimeline(projectId, "Edit style", () => [
                    { type: "setClip", clipId: clip.id, style },
                  ]),
                )
              }
              onDraft={(change) =>
                previewLook(
                  clip.id,
                  null,
                  change &&
                    changedCss(
                      lookCss(clip),
                      lookCss({
                        ...clip,
                        style: editStyle(clip.style, change),
                      }),
                    ),
                )
              }
            />
          )}
          {subject?.audio.map((audio, index) => {
            const locked = timeline.tracks.find(
              (track) => track.index === audio.track,
            )?.locked;
            return (
              <details
                key={audio.id}
                open={audioOpen}
                onToggle={(event) => setAudioOpen(event.currentTarget.open)}
                className="inspector-section inspector-audio"
              >
                <summary>
                  <CaretRight size={10} aria-hidden />
                  <span>
                    Audio
                    {subject.audio.length > 1 && (
                      <span className="inspector-subject-detail">
                        {` · ${clipName(audio)}`}
                      </span>
                    )}
                  </span>
                </summary>
                {index === 0 && (
                  <AudioGroupRouting
                    key={selectedSound.map(({ id }) => id).join("|")}
                    projectId={projectId}
                    clips={selectedSound}
                    timeline={timeline}
                  />
                )}
                {audio.trackGainWarning && (
                  <p
                    className="inspector-warning inspector-bus-note"
                    role="note"
                  >
                    Track gain does not apply to this clip's bus.
                  </p>
                )}
                <ValueField
                  key={`${audio.id}:gain`}
                  label="Gain"
                  value={audio.volume ?? 1}
                  initial={1}
                  unit="gain"
                  max={MAX_AUDIO_GAIN}
                  bounded
                  fps={timeline.fps}
                  disabled={locked}
                  after={
                    <CombinedGain clips={[audio]} tracks={timeline.tracks} />
                  }
                  onReset={() =>
                    void editTimeline(projectId, "Reset gain", () => [
                      { type: "setClip", clipId: audio.id, volume: null },
                    ])
                  }
                  onCommit={(volume) => {
                    void editTimeline(projectId, "Edit gain", () => [
                      { type: "setClip", clipId: audio.id, volume },
                    ]);
                  }}
                />
                <MuteRow
                  projectId={projectId}
                  clips={[audio]}
                  disabled={locked}
                />
                <FadeRow
                  projectId={projectId}
                  clips={[audio]}
                  fps={timeline.fps}
                  disabled={locked}
                />
                {audio.sourceRestrictions?.fx && (
                  <p className="inspector-warning" role="note">
                    {audio.sourceRestrictions.fx}
                  </p>
                )}
                <FxRack
                  fx={audio.fx}
                  disabled={locked || !!audio.sourceRestrictions?.fx}
                  onChange={(label, fx) =>
                    void editTimeline(projectId, label, () => [
                      { type: "setClip", clipId: audio.id, fx },
                    ])
                  }
                />
                {clearAudioAutomation(audio.automation) !==
                  audio.automation && (
                  <button
                    className="inspector-clear-automation"
                    disabled={locked}
                    title="Remove this clip's volume and effect automation"
                    onClick={() => {
                      void editTimeline(
                        projectId,
                        "Clear audio automation",
                        () => [
                          {
                            type: "setClip",
                            clipId: audio.id,
                            automation: null,
                          },
                        ],
                      );
                    }}
                  >
                    Clear audio automation
                  </button>
                )}
              </details>
            );
          })}
          <details
            className="inspector-section inspector-timing"
            open={timingOpen}
            onToggle={(event) => setTimingOpen(event.currentTarget.open)}
          >
            <summary>
              <CaretRight size={10} aria-hidden />
              Timing
            </summary>
            <ValueField
              key={`${clip.id}:start`}
              label="Start"
              value={clip.start}
              unit="timecode"
              fps={timeline.fps}
              onCommit={(value) => timing("start", value)}
              after={
                <ValueCell
                  key={`${clip.id}:duration`}
                  axis="Dur"
                  label="Duration"
                  value={clip.duration}
                  unit="timecode"
                  fps={timeline.fps}
                  onCommit={(value) => timing("duration", value)}
                />
              }
            />
            {clip.src !== null && clip.mediaStart !== null && (
              <>
                <FieldRow label="Source">
                  <ValueCell
                    key={`${clip.id}:sourceIn`}
                    axis="In"
                    label="Source in"
                    value={toFrames(clip.mediaStart, timeline.fps)}
                    unit="timecode"
                    fps={timeline.fps}
                    onCommit={(value) => timing("sourceIn", value)}
                  />
                  <SourceOut clip={clip} fps={timeline.fps} />
                </FieldRow>
                {takesSpeed(clip) && (
                  <SpeedRows
                    key={clip.id}
                    projectId={projectId}
                    clip={clip}
                    fps={timeline.fps}
                    disabled={track?.track.locked}
                  />
                )}
              </>
            )}
          </details>
          {changeList}
        </div>
      )}
    </div>
  );
  return (
    <aside
      ref={root}
      id="clip-inspector"
      className="clip-inspector"
      aria-label="Inspector"
      data-open={open}
      inert={!open}
      onClick={returnPointerFocus}
      onFocus={(event) => setFieldFocused(isField(event.target))}
      onBlur={(event) => setFieldFocused(isField(event.relatedTarget))}
    >
      <Activity mode={open ? "visible" : "hidden"}>{content}</Activity>
      <Scopes />
    </aside>
  );
}
