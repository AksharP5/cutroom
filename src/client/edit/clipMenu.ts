import { keyframeTarget } from "../timeline/keyframeGroup";
import type { clipboardKind } from "./timeline";
import { useSpeedShown } from "../timeline/ClipSpeed";
import { hasRamp } from "../../shared/timeline/speed";
import { resettable, selectedScenes } from "./keys";
import { sceneName } from "../../shared/timeline/scene";
import type { Scene } from "../../shared/timeline/scene";
import type { Action } from "../keymap";
import { clipEnd } from "../../shared/timeline/apply";
import type {
  Clip,
  Timeline,
  TimelineView,
} from "../../shared/timeline/schema";
import type { MenuCommand, MenuGroup, MenuItem } from "../components/menu";
import { isAudioKind } from "../../shared/timeline/schema";
import {
  canAddVersion,
  mediaVersions,
  versionOwner,
} from "../../shared/timeline/versions";
import { isTitle } from "../../shared/timeline/title";
import { takesGrade } from "../../shared/timeline/grade";
import { canRemoveBackground } from "../../shared/timeline/background";
import { canBecomeLook } from "../../shared/timeline/look";
import type { BeatsEdit, BeatsOf } from "../../shared/timeline/beats";

const sceneRows: [Action, Scene | null][] = [
  ["cutroomSceneCamera", "camera"],
  ["cutroomSceneScreen", "screen"],
  ["cutroomSceneSide", "side"],
  ["cutroomSceneInset", "inset"],
  ["cutroomSceneHalf", "half"],
  ["cutroomSceneNone", null],
];

/**
 * The clip menu, shared by the timeline, the picture and the menu key. Its edits are keymap
 * actions, so each acts on the selection exactly as its key does; a right-click selects first.
 * Everyday edits sit at the top; speed, scenes, sound and look open beside their group's row.
 */
export function clipMenuItems({
  gap,
  timeline,
  size,
  selection,
  frame,
  clipboard,
  copiedStyle,
  inspector,
  onReveal,
  onInspector,
  onCopyStyle,
  onPasteStyle,
  copiedGrade,
  onCopyGrade,
  onPasteGrade,
  onMakeLook,
  onDuck,
  onCarve,
  onNormalize,
  onSync,
  beats,
  onBeats,
  onFreeze,
  onAddVersion,
  onBackground,
  clicked,
  keyframeRows,
}: {
  /** The selected gap, which takes the place of selected clips. */
  gap?: { close(): void; closeAll(): void };
  timeline: Timeline;
  size?: TimelineView["size"];
  selection: ReadonlySet<string>;
  /** The frame under the playhead. */
  frame: number;
  clipboard: ReturnType<typeof clipboardKind>;
  /** The sort of clip whose look was copied in this project: a title, or any other visual clip. */
  copiedStyle: "title" | "style" | null;
  inspector: boolean;
  /** Shows the clip's file in Media; null when the clip has no file listed there. */
  onReveal: (() => void) | null;
  onInspector(): void;
  onCopyStyle(clip: Clip): void;
  onPasteStyle(clips: Clip[]): void;
  /** A grade has been copied in this project. */
  copiedGrade: boolean;
  onCopyGrade(clip: Clip): void;
  onPasteGrade(clips: Clip[]): void;
  /** Turns an adjustment layer's grade into the timeline's look. */
  onMakeLook(clip: Clip): void;
  /** Ducks the clips under the voice: the clips selected on other tracks, or every voice over them. */
  onDuck(beds: Clip[], voices: Clip[]): void;
  /** Cuts the clips in the bands the same voices speak in. */
  onCarve(beds: Clip[], voices: Clip[]): void;
  /** Sets clip gains to even out levels or reach -16 LUFS. */
  onNormalize(clips: Clip[], mode?: "even"): void;
  /** Lines up the clips' files by their sound and links them. */
  onSync(clips: Clip[]): void;
  /** The beats a clip plays, or null when no music in the project has any. */
  beats: BeatsOf | null;
  /** Finds, adds or removes beats in the music a clip plays. */
  onBeats(clip: Clip, edit: BeatsEdit["edit"]): void;
  onFreeze(clip: Clip, frame: number): void;
  onAddVersion(clip: Clip): void;
  /** Removes or keeps the background of every video clip among the selection. */
  onBackground(clips: Clip[], remove: boolean): void;
  /** The clip a right-click landed on. Duck under voice lowers the selected clips on its track. */
  clicked?: Clip;
  /** The clip whose keyframe rows show. */
  keyframeRows?: string | null;
}): MenuItem[] {
  const clips = timeline.clips.filter((clip) => selection.has(clip.id));
  const none = clips.length === 0;
  const canPaste =
    clipboard === "clips" ||
    (clipboard === "keyframes" && !!keyframeTarget(clips, frame));
  // A title carries its title settings; any other picture its inline style.
  const styled = clips.filter(
    (clip) => !isAudioKind(clip.kind) && (clip.title || !isTitle(clip)),
  );
  const pastable = styled.filter(
    (clip) => (copiedStyle === "title") === !!clip.title,
  );
  const graded = clips.filter(takesGrade);
  const layer = clips.length === 1 && clips[0]!.adjustment ? clips[0] : null;
  const sound = clips.filter((clip) => clip.hasAudio);
  const pictures = clips.filter((clip) => clip.kind === "video");
  const freeze =
    clicked?.kind === "video"
      ? clicked
      : clicked
        ? undefined
        : pictures.length === 1
          ? pictures[0]
          : undefined;
  const matteable = clips.filter(canRemoveBackground);
  const removing = matteable.some((clip) => !clip.background);
  const versioned = clicked ?? (clips.length === 1 ? clips[0] : undefined);
  const { scenes, previous, optionsSize } = selectedScenes(
    timeline,
    clips,
    undefined,
    size,
  );
  const versionClip = versioned && versionOwner(timeline.clips, versioned);
  const bed = sound.find((clip) => clip.id === clicked?.id) ?? sound[0];
  const bedBeats = (bed && beats?.(bed)) ?? [];
  const onBeat = bedBeats.some((beat) => beat.frame === frame);
  const beds = sound.filter((clip) => clip.track === bed?.track);
  const voices = sound.filter((clip) => clip.track !== bed?.track);
  const speed: MenuCommand[] = [
    ...(pictures.length || sound.length
      ? [
          {
            action: "clipRetimeControls" as const,
            disabled: !pictures.length,
            checked:
              pictures.length > 0 &&
              pictures.every(
                (clip) =>
                  hasRamp(clip) || useSpeedShown.getState().ids.has(clip.id),
              ),
          },
          {
            action: "clipResetRetime" as const,
            disabled: !resettable(clips).length,
          },
        ]
      : []),
    ...(freeze
      ? [
          {
            label: "Freeze frame",
            disabled:
              !freeze.src || frame <= freeze.start || frame >= clipEnd(freeze),
            run: () => onFreeze(freeze, frame),
          },
        ]
      : []),
  ];
  // Sound has no look, so style rows appear only for pictures.
  const look: MenuCommand[] = [
    ...(styled.length
      ? [
          {
            label: "Copy style",
            run: () => onCopyStyle(styled[0]!),
            disabled: styled.length !== 1,
          },
          {
            label: "Paste style",
            run: () => onPasteStyle(pastable),
            disabled: !copiedStyle || !pastable.length,
          },
        ]
      : []),
    ...(graded.length
      ? [
          {
            label: "Copy grade",
            run: () => onCopyGrade(graded[0]!),
            disabled: graded.length !== 1,
          },
          {
            label: "Paste grade",
            run: () => onPasteGrade(graded),
            disabled: !copiedGrade,
          },
          ...(layer
            ? [
                {
                  label: "Make this the look",
                  run: () => onMakeLook(layer),
                  disabled: !canBecomeLook(timeline, layer),
                },
              ]
            : []),
        ]
      : []),
    ...(matteable.length
      ? [
          {
            label: removing ? "Remove background" : "Keep background",
            run: () =>
              onBackground(
                matteable.filter((clip) => !clip.background === removing),
                removing,
              ),
          },
        ]
      : []),
  ];
  const groups: MenuGroup[] = [
    { label: "Speed", items: speed },
    {
      label: "Scene",
      items: scenes.size
        ? sceneRows.map(([action, scene]) => ({
            action,
            ...(scene && { label: `${sceneName(scene, optionsSize)} scene` }),
            radio: true,
            checked: !previous && scenes.size === 1 && scenes.has(scene),
          }))
        : [],
    },
    {
      label: "Audio",
      items: bed
        ? [
            {
              label: voices.length
                ? "Duck under the selected voice"
                : "Duck under voice",
              run: () => onDuck(beds, voices),
            },
            {
              label: voices.length
                ? "Carve under the selected voice"
                : "Carve under voice",
              run: () => onCarve(beds, voices),
            },
            {
              label: "Even out levels",
              run: () => onNormalize(sound, "even"),
            },
            {
              label: "Normalize loudness to -16 LUFS",
              run: () => onNormalize(sound),
            },
          ]
        : [],
    },
    {
      label: "Beats",
      items: bed
        ? [
            {
              label: "Find beats",
              run: () => onBeats(bed, { action: "find" }),
            },
            {
              label: onBeat
                ? "Remove beat at playhead"
                : "Add beat at playhead",
              disabled: frame < bed.start || frame >= clipEnd(bed),
              run: () =>
                onBeats(bed, {
                  action: onBeat ? "remove" : "add",
                  frames: [frame],
                }),
            },
            {
              label: "Remove all beats",
              disabled: !bedBeats.length,
              run: () => onBeats(bed, { action: "clear" }),
            },
          ]
        : [],
    },
    { label: "Look", items: look },
  ].filter((group) => group.items.length > 0);
  // On empty space, only what needs no clip.
  if (none)
    return [
      ...(gap
        ? [
            { label: "Close gap", run: gap.close },
            { label: "Close all gaps", run: gap.closeAll },
            "separator" as const,
          ]
        : []),
      { action: "editPaste", disabled: !canPaste },
      { action: "editPasteInsert", disabled: clipboard !== "clips" },
      "separator",
      { action: "editSelectClipsSelectTrackAfter" },
      { action: "cutroomAddTitle" },
      "separator",
      { label: "Inspector", run: onInspector, checked: inspector },
    ];
  return [
    { action: "editCut" },
    { action: "editCopy" },
    { action: "editPaste", disabled: !canPaste },
    { action: "editPasteAttributes", disabled: clipboard !== "clips" },
    { action: "editPasteInsert", disabled: clipboard !== "clips" },
    "separator",
    {
      action: "editM2SplitClip",
      // With no selected clip under the playhead the key cuts other tracks' clips instead.
      disabled: !clips.some(
        (clip) => clip.start < frame && frame < clipEnd(clip),
      ),
    },
    { action: "editBackspace" },
    { action: "editDelete" },
    { action: "editClipEnabled" },
    "separator",
    {
      action: "editLink",
      disabled: clips.length < 2 && !clips.some((clip) => clip.link),
      checked: clips.some((clip) => clip.link !== null),
    },
    ...(new Set(clips.map((clip) => clip.track)).size > 1 &&
    new Set(clips.flatMap((clip) => clip.src ?? [])).size > 1
      ? [{ label: "Sync by sound", run: () => onSync(clips) }]
      : []),
    ...(clips.length === 1 &&
    !isAudioKind(clips[0]!.kind) &&
    !clips[0]!.adjustment
      ? [{ action: "cutroomRecordMove" as const }]
      : []),
    ...(clips.some((clip) => clip.keyframes)
      ? [
          {
            action: "cutroomKeyframes" as const,
            checked: clips.some(({ id }) => id === keyframeRows),
          },
        ]
      : []),
    ...(versionClip && mediaVersions(versionClip.kind)
      ? [
          {
            label: "Add version",
            run: () => onAddVersion(versionClip),
            disabled: !canAddVersion(versionClip, timeline),
          },
        ]
      : []),
    ...(groups.length ? ["separator" as const, ...groups] : []),
    "separator",
    { action: "editSelectClipsSelectTrackAfter" },
    { action: "cutroomAddTitle" },
    "separator",
    {
      label: "Reveal media",
      run: () => onReveal?.(),
      disabled: !onReveal,
    },
    { label: "Inspector", run: onInspector, checked: inspector },
  ];
}
