import { useEffect, useRef } from "react";
import { resolvePresetKeys } from "./resolvePresetKeys";
import type { MouseEvent, PointerEvent } from "react";

/** The shortcut sheet's groups, in an order that fills its three columns evenly. */
export const areas = [
  "Tools",
  "Playback",
  "Marks",
  "Playhead",
  "Select",
  "Edit",
  "Tracks",
  "Panels",
  "View",
] as const;

export type Binding = {
  area: (typeof areas)[number];
  label: string;
  keys: readonly string[];
  repeat?: boolean;
  /** The keys are one run, as Alt+1 to Alt+8 are, and the handler is told which was pressed. */
  series?: boolean;
  /** Also answers from a text field, as a way out of it. Dialogs and menus still keep the keys. */
  fields?: boolean;
};

/** Destination shortcuts cover the first eight tracks of a kind. */
const digits = [1, 2, 3, 4, 5, 6, 7, 8] as const;

/**
 * This table drives the key handlers,
 * button tooltips, menu items, the shortcut sheet, and the table in `docs/keyboard.md`. Combos
 * list modifiers as Ctrl, Alt, Shift.
 */
export const keymap = {
  workspacePrimaryWorkspaceDeliver: {
    area: "View",
    label: "Export",
    keys: ["Shift+8"],
  },
  fileProjectManager: { area: "View", label: "Projects", keys: ["Shift+1"] },
  fileNewTimeline: { area: "View", label: "New timeline", keys: ["Ctrl+N"] },
  editPointer: { area: "Tools", label: "Select", keys: ["A"] },
  editTrim: { area: "Tools", label: "Trim", keys: ["T"] },
  editBlade: { area: "Tools", label: "Blade", keys: ["B"] },
  cutroomRegion: { area: "Tools", label: "Zoom and highlight", keys: ["H"] },
  cutroomDraw: { area: "Tools", label: "Draw", keys: ["D"] },
  cutroomComment: { area: "Tools", label: "Comment", keys: ["C"] },
  controlPlayToggle: {
    area: "Playback",
    label: "Play or stop",
    keys: ["Space"],
  },
  cutroomRecordVoiceover: {
    area: "Playback",
    label: "Record or stop voiceover",
    keys: ["Ctrl+Alt+Shift+V"],
  },
  controlPlayForward: {
    area: "Playback",
    label: "Play forward, faster on repeat",
    keys: ["L", "4"],
  },
  controlPlayReverse: {
    area: "Playback",
    label: "Play reverse, faster on repeat",
    keys: ["J", "3"],
  },
  controlFastForward: {
    area: "Playback",
    label: "Play forward at 4x",
    keys: ["Shift+L"],
  },
  controlFastReverse: {
    area: "Playback",
    label: "Play reverse at 4x",
    keys: ["Shift+J"],
  },
  controlStop: { area: "Playback", label: "Stop", keys: ["K"] },
  controlPlayAroundToPlayAroundCurrentSelection: {
    area: "Playback",
    label: "Play around the selection or playhead",
    keys: ["/"],
  },
  controlPlayAroundToPlayAroundCurrentClip: {
    area: "Playback",
    label: "Play around the clip under the playhead",
    keys: ["Shift+/"],
  },
  controlStepReverse: {
    area: "Playhead",
    label: "Previous frame",
    keys: ["Left"],
    repeat: true,
  },
  controlStepForward: {
    area: "Playhead",
    label: "Next frame",
    keys: ["Right"],
    repeat: true,
  },
  controlLargeStepReverse: {
    area: "Playhead",
    label: "Back one second",
    keys: ["Shift+Left"],
    repeat: true,
  },
  controlLargeStepForward: {
    area: "Playhead",
    label: "Forward one second",
    keys: ["Shift+Right"],
    repeat: true,
  },
  controlClipPrev: {
    area: "Playhead",
    label: "Previous edit",
    keys: ["Up"],
    repeat: true,
  },
  controlClipNext: {
    area: "Playhead",
    label: "Next edit",
    keys: ["Down"],
    repeat: true,
  },
  controlKeyframePrev: {
    area: "Playhead",
    label: "Previous keyframe",
    keys: ["["],
    repeat: true,
  },
  controlKeyframeNext: {
    area: "Playhead",
    label: "Next keyframe",
    keys: ["]"],
    repeat: true,
  },
  controlMarkersPrev: {
    area: "Playhead",
    label: "Previous marker",
    keys: ["Shift+Up"],
    repeat: true,
  },
  controlMarkersNext: {
    area: "Playhead",
    label: "Next marker",
    keys: ["Shift+Down"],
    repeat: true,
  },
  controlGapPrev: {
    area: "Playhead",
    label: "Previous gap",
    keys: ["Ctrl+Alt+;"],
    repeat: true,
  },
  controlGapNext: {
    area: "Playhead",
    label: "Next gap",
    keys: ["Ctrl+Alt+'"],
    repeat: true,
  },
  cutroomPreviousAgentChange: {
    area: "Playhead",
    label: "Previous agent change",
    keys: ["Alt+;"],
    repeat: true,
  },
  cutroomNextAgentChange: {
    area: "Playhead",
    label: "Next agent change",
    keys: ["Alt+'"],
    repeat: true,
  },
  controlTimelineStart: {
    area: "Playhead",
    label: "Timeline start",
    keys: ["Home"],
  },
  controlTimelineEnd: {
    area: "Playhead",
    label: "Timeline end",
    keys: ["End"],
  },
  controlFirstFrame: { area: "Playhead", label: "First frame", keys: [";"] },
  controlLastFrame: { area: "Playhead", label: "Last frame", keys: ["'"] },
  controlGotoTimecode: {
    area: "Playhead",
    label: "Go to a time",
    keys: ["="],
  },
  markIn: { area: "Marks", label: "Mark in", keys: ["I"] },
  markOut: { area: "Marks", label: "Mark out", keys: ["O"] },
  markResetIn: { area: "Marks", label: "Clear in", keys: ["Alt+I"] },
  markResetOut: { area: "Marks", label: "Clear out", keys: ["Alt+O"] },
  markResetInOut: { area: "Marks", label: "Clear in and out", keys: ["Alt+X"] },
  controlGotoIn: { area: "Playhead", label: "Go to in", keys: ["Shift+I"] },
  controlGotoOut: { area: "Playhead", label: "Go to out", keys: ["Shift+O"] },
  controlLoop: { area: "Playback", label: "Loop", keys: ["Ctrl+/"] },
  cutroomToggleMute: {
    area: "Playback",
    label: "Mute",
    keys: ["Ctrl+Shift+M"],
  },
  editCopy: { area: "Edit", label: "Copy clips", keys: ["Ctrl+C"] },
  editCut: {
    area: "Edit",
    label: "Cut clips, leaving a gap",
    keys: ["Ctrl+X"],
  },
  editRippleCut: {
    area: "Edit",
    label: "Cut clips and close the gap",
    keys: ["Ctrl+Shift+X"],
  },
  editPaste: { area: "Edit", label: "Paste clips", keys: ["Ctrl+V"] },
  editPasteAttributes: {
    area: "Edit",
    label: "Paste attributes",
    keys: ["Alt+V"],
  },
  editPasteInsert: {
    area: "Edit",
    label: "Paste insert",
    keys: ["Ctrl+Shift+V"],
  },
  editInsertOverwriteActionInsert: {
    area: "Edit",
    label: "Insert source at playhead",
    keys: ["F9"],
  },
  editInsertOverwriteActionOverwrite: {
    area: "Edit",
    label: "Overwrite with source at playhead",
    keys: ["F10"],
  },
  editInsertOverwriteActionReplace: {
    area: "Edit",
    label: "Replace from source",
    keys: ["F11"],
  },
  editInsertOverwriteActionPlaceOnTop: {
    area: "Edit",
    label: "Place source on top",
    keys: ["F12"],
  },
  editTrackDestinationSelectionTargetV: {
    area: "Tracks",
    label: "Video destination, V1 to V8",
    keys: digits.map((digit) => `Alt+${digit}`),
    series: true,
  },
  editTrackDestinationSelectionTargetA: {
    area: "Tracks",
    label: "Audio destination, A1 to A8",
    keys: digits.map((digit) => `Ctrl+Alt+${digit}`),
    series: true,
  },
  editTrackDestinationSelectionTargetVideoAll: {
    area: "Tracks",
    label: "Toggle video destination",
    keys: ["Alt+9"],
  },
  editTrackDestinationSelectionTargetAudioAll: {
    area: "Tracks",
    label: "Toggle audio destination",
    keys: ["Ctrl+Alt+9"],
  },
  timelineTrackDestinationSelectionTargetAudioVideoAll: {
    area: "Tracks",
    label: "Toggle video and audio destinations",
    keys: ["Alt+0"],
  },
  editVideoMoveTrackDestinationUp: {
    area: "Tracks",
    label: "Video destination up",
    keys: ["Ctrl+Shift+Up"],
  },
  editVideoMoveTrackDestinationDown: {
    area: "Tracks",
    label: "Video destination down",
    keys: ["Ctrl+Shift+Down"],
  },
  editAudioMoveTrackDestinationUp: {
    area: "Tracks",
    label: "Audio destination up",
    keys: ["Ctrl+Alt+Up"],
  },
  editAudioMoveTrackDestinationDown: {
    area: "Tracks",
    label: "Audio destination down",
    keys: ["Ctrl+Alt+Down"],
  },
  editMoveClipsUp: {
    area: "Tracks",
    label: "Move clips up a track",
    keys: ["Alt+Up"],
  },
  editMoveClipsDown: {
    area: "Tracks",
    label: "Move clips down a track",
    keys: ["Alt+Down"],
  },
  editUndo: { area: "Edit", label: "Undo", keys: ["Ctrl+Z", "`"] },
  editRedo: { area: "Edit", label: "Redo", keys: ["Ctrl+Shift+Z"] },
  cutroomFocusLeftPanel: {
    area: "Panels",
    label: "Focus the left panel's tabs",
    keys: ["Ctrl+1"],
    fields: true,
  },
  viewActiveWindowSelectionMediaPoolClips: {
    area: "Panels",
    label: "Focus Media",
    keys: ["Ctrl+2"],
    fields: true,
  },
  viewActiveWindowSelectionEffects: {
    area: "Panels",
    label: "Focus the Library",
    keys: ["Ctrl+6"],
    fields: true,
  },
  viewActiveWindowSelectionSourceViewer: {
    area: "Panels",
    label: "Focus the viewer on the source",
    keys: ["Ctrl+3"],
    fields: true,
  },
  viewActiveWindowSelectionTimeline: {
    area: "Panels",
    label: "Focus the timeline",
    keys: ["Ctrl+4"],
    fields: true,
  },
  viewActiveWindowSelectionTimelineViewer: {
    area: "Panels",
    label: "Focus the viewer on the timeline",
    keys: ["Ctrl+5"],
    fields: true,
  },
  viewActiveWindowSelectionInspector: {
    area: "Panels",
    label: "Focus the inspector",
    keys: ["Ctrl+9"],
    fields: true,
  },
  workspacePrimaryWorkspaceAudio: {
    area: "Panels",
    label: "Show or hide the mixer",
    keys: ["Shift+7"],
  },
  cutroomToggleCode: {
    area: "Panels",
    label: "Show or hide code",
    keys: ["Ctrl+Alt+C"],
    fields: true,
  },
  cutroomOpenComposition: {
    area: "View",
    label: "Open the selected composition or captions",
    keys: ["Enter"],
  },
  viewToggleSourceTimeline: {
    area: "View",
    label: "Show the source or the timeline",
    keys: ["Alt+Q"],
  },
  workspaceViewerModeCinemaViewer: {
    area: "View",
    label: "Fullscreen viewer",
    keys: ["P", "Ctrl+F"],
  },
  viewZoomSubZoomToFit: {
    area: "View",
    label: "Fit the timeline, or return to the last zoom",
    keys: ["Shift+Z"],
  },
  cutroomZoomToSelection: {
    area: "View",
    label: "Zoom to selection",
    keys: ["Alt+Z"],
  },
  viewZoomSubZoomIn: {
    area: "View",
    label: "Zoom the timeline in",
    keys: ["Ctrl+=", "Ctrl+Shift+="],
    repeat: true,
  },
  viewZoomSubZoomOut: {
    area: "View",
    label: "Zoom the timeline out",
    keys: ["Ctrl+-"],
    repeat: true,
  },
  editSelectAll: {
    area: "Select",
    label: "Select all clips",
    keys: ["Ctrl+A"],
  },
  editSelectEditPoint: {
    area: "Select",
    label: "Select nearest edit point",
    keys: ["V"],
  },
  editToggleEditPointType: {
    area: "Select",
    label: "Cycle edit point type",
    keys: ["U"],
  },
  editSelectItemAtPlayhead: {
    area: "Select",
    label: "Select clips at the playhead",
    keys: ["Shift+V"],
  },
  editSelectClipsSelectTrackAfter: {
    area: "Select",
    label: "Select clips forward on auto-select tracks",
    keys: ["Y"],
  },
  editSelectClipsSelectAllAfter: {
    area: "Select",
    label: "Select clips forward on all tracks",
    keys: ["Alt+Y"],
  },
  editSelectClipsSelectTrackBefore: {
    area: "Select",
    label: "Select clips backward on auto-select tracks",
    keys: ["Ctrl+Y"],
  },
  editSelectClipsSelectAllBefore: {
    area: "Select",
    label: "Select clips backward on all tracks",
    keys: ["Ctrl+Alt+Y"],
  },
  editDeselectAll: {
    area: "Select",
    label: "Deselect all; Esc again leaves a composition",
    keys: ["Shift+A", "Esc"],
  },
  trimRippleStartToPlayhead: {
    area: "Edit",
    label: "Ripple trim the start to the playhead",
    keys: ["Q"],
  },
  trimRippleEndToPlayhead: {
    area: "Edit",
    label: "Ripple trim the end to the playhead",
    keys: ["W"],
  },
  editNudgeTrimStepTrimStart: {
    area: "Edit",
    label: "Trim start to the playhead",
    keys: ["Shift+["],
  },
  editNudgeTrimStepTrimEnd: {
    area: "Edit",
    label: "Trim end to the playhead",
    keys: ["Shift+]"],
  },
  editNudgeSwapEditReverse: {
    area: "Edit",
    label: "Swap with previous clip",
    keys: ["Ctrl+Shift+,"],
  },
  editNudgeSwapEditForward: {
    area: "Edit",
    label: "Swap with next clip",
    keys: ["Ctrl+Shift+."],
  },
  clipFreezeFrame: { area: "Edit", label: "Freeze frame", keys: ["Shift+R"] },
  editBladeRazor: { area: "Edit", label: "Razor at the playhead", keys: ["E"] },
  editM2SplitClip: {
    area: "Edit",
    label: "Split at the playhead",
    keys: ["Ctrl+\\"],
  },
  editM2JoinClip: {
    area: "Edit",
    label: "Join clips at a through edit",
    keys: ["Alt+\\"],
  },
  editBackspace: {
    area: "Edit",
    label: "Lift, leaving a gap",
    keys: ["X", "Backspace"],
  },
  editDelete: {
    area: "Edit",
    label: "Ripple delete",
    keys: ["Shift+X", "Delete"],
  },
  editClipEnabled: {
    area: "Edit",
    label: "Turn clips on or off",
    keys: ["Alt+D"],
  },
  cutroomNextVersion: {
    area: "Edit",
    label: "Show the clip's next version",
    keys: ["Ctrl+Alt+]"],
  },
  cutroomPreviousVersion: {
    area: "Edit",
    label: "Show the clip's previous version",
    keys: ["Ctrl+Alt+["],
  },
  cutroomSceneCamera: { area: "Edit", label: "Camera scene", keys: ["1"] },
  cutroomSceneScreen: { area: "Edit", label: "Screen scene", keys: ["2"] },
  cutroomSceneSide: { area: "Edit", label: "Side by side scene", keys: ["5"] },
  cutroomSceneInset: { area: "Edit", label: "Inset scene", keys: ["6"] },
  cutroomSceneHalf: { area: "Edit", label: "Camera half scene", keys: ["7"] },
  cutroomSceneNone: { area: "Edit", label: "No scene", keys: [] },
  editNudgeTrimStepNudgeReverse: {
    area: "Edit",
    label: "Nudge or trim one frame left",
    keys: [","],
    repeat: true,
  },
  editNudgeTrimStepNudgeForward: {
    area: "Edit",
    label: "Nudge or trim one frame right",
    keys: ["."],
    repeat: true,
  },
  editNudgeTrimStepTrimMultiFrameLeft: {
    area: "Edit",
    label: "Nudge or trim five frames left",
    keys: ["Shift+,"],
    repeat: true,
  },
  editNudgeTrimStepTrimMultiFrameRight: {
    area: "Edit",
    label: "Nudge or trim five frames right",
    keys: ["Shift+."],
    repeat: true,
  },
  trimToggleSlideMode: {
    area: "Edit",
    label: "Switch Trim keys between slip and slide",
    keys: ["S"],
  },
  editSlipAudioOneFrameReverse: {
    area: "Edit",
    label: "Slip sound one frame left",
    keys: ["Alt+,"],
    repeat: true,
  },
  editSlipAudioOneFrameForward: {
    area: "Edit",
    label: "Slip sound one frame right",
    keys: ["Alt+."],
    repeat: true,
  },
  editLinkedSelection: {
    area: "Select",
    label: "Linked selection",
    keys: ["Ctrl+Shift+L"],
  },
  editLink: { area: "Edit", label: "Link clips", keys: ["Ctrl+Alt+L"] },
  clipChangeClipDuration: {
    area: "Edit",
    label: "Change clip duration",
    keys: ["Ctrl+D"],
  },
  cutroomKeyframes: {
    area: "Edit",
    label: "Show keyframes",
    keys: ["Shift+C"],
  },
  clipRetimeControls: {
    area: "Edit",
    label: "Show speed curve",
    keys: ["Ctrl+R"],
  },
  clipResetRetime: {
    area: "Edit",
    label: "Reset speed",
    keys: ["Ctrl+Alt+R"],
  },
  clipChangeClipSpeed: {
    area: "Edit",
    label: "Change clip speed",
    keys: ["R"],
  },
  editMatchFrame: {
    area: "View",
    label: "Match frame in the source viewer",
    keys: ["F"],
  },
  editAddTransition: {
    area: "Edit",
    label: "Add transitions",
    keys: ["Ctrl+T"],
  },
  editAddVideoTransition: {
    area: "Edit",
    label: "Add video transition",
    keys: ["Alt+T"],
  },
  editAddAudioTransition: {
    area: "Edit",
    label: "Add audio transition",
    keys: ["Shift+T"],
  },
  cutroomAddTitle: { area: "Edit", label: "Add title", keys: ["Alt+Shift+T"] },
  markMarkerAdd: { area: "Marks", label: "Add a marker", keys: ["M"] },
  markKeyframeMakeDynamic: {
    area: "Edit",
    label: "Add keyframe",
    keys: ["Ctrl+["],
  },
  markKeyframeMakeStatic: {
    area: "Edit",
    label: "Add held keyframe",
    keys: ["Ctrl+]"],
  },
  markKeyframeDelete: {
    area: "Edit",
    label: "Delete keyframe",
    keys: ["Alt+]"],
  },
  cutroomRecordMove: { area: "Edit", label: "Record move", keys: ["Alt+R"] },
  editSnapping: { area: "Tools", label: "Snapping", keys: ["Alt+C"] },
  editScrubAudio: {
    area: "Tools",
    label: "Audio scrubbing",
    keys: ["Shift+S"],
  },
  viewSafeAreaToggle: {
    area: "View",
    label: "Safe zones",
    keys: ["Alt+Shift+S"],
  },
  cutroomToggleGrid: { area: "View", label: "Grid", keys: ["Shift+G"] },
  viewBypassColorGrades: {
    area: "View",
    label: "Bypass grades",
    keys: ["Shift+D"],
  },
  cutroomScopes: { area: "View", label: "Scopes", keys: ["G"] },
  viewStillsStillGrab: {
    area: "View",
    label: "Save frame as PNG",
    keys: ["Ctrl+Alt+G"],
  },
  resolveCustomizedActions: {
    area: "View",
    label: "Keyboard shortcuts",
    keys: ["Ctrl+Alt+K"],
  },
} satisfies Record<string, Binding>;

/** Shared feedback for preset keys the editor receives but does not implement. */
export function missingNotice(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.code === "Tab" ||
    /^(AudioVolume|Media)/.test(event.code) ||
    isTyping(event.target) ||
    (event.target instanceof Element && event.target.closest("[role=menu]"))
  )
    return null;
  const combo = comboOf(event);
  if (combo && bindings.has(combo)) return null;
  const presetCombo = comboOf(event, true);
  // The browser dispatches the context menu event from this shortcut.
  if (presetCombo === "Shift+F10") return null;
  return presetCombo && resolvePresetKeys.has(presetCombo)
    ? `Shortcut not yet supported (${presetCombo}).`
    : null;
}

export type Action = keyof typeof keymap;

const bindings = new Map<string, Action>();
for (const [action, { keys }] of Object.entries(keymap) as [Action, Binding][])
  for (const key of keys) bindings.set(key, action);

const named: Record<string, string> = {
  Space: "Space",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Home: "Home",
  End: "End",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Slash: "/",
  Equal: "=",
  Minus: "-",
  Escape: "Esc",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Backspace: "Backspace",
  Delete: "Delete",
  Backslash: "\\",
  Comma: ",",
  Period: ".",
  BracketLeft: "[",
  BracketRight: "]",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

/** The combo a key press makes, by key position so Shift never changes the key's name. */
export function comboOf(
  event: Pick<
    KeyboardEvent,
    "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey"
  >,
  distinguishNumpad = false,
): string | null {
  const key =
    (distinguishNumpad &&
      event.code.startsWith("Numpad") &&
      (event.code === "NumpadEqual" ? "Numpad=" : event.code)) ||
    (named[event.code] ??
      /^Key([A-Z])$/.exec(event.code)?.[1] ??
      /^(?:Digit|Numpad)(\d)$/.exec(event.code)?.[1] ??
      /^F(?:[1-9]|1[0-2])$/.exec(event.code)?.[0]);
  if (!key || event.metaKey) return null;
  return [
    event.ctrlKey && "Ctrl",
    event.altKey && "Alt",
    event.shiftKey && "Shift",
    key,
  ]
    .filter(Boolean)
    .join("+");
}

/** Shortcuts never fire while the person types in a field or works in a dialog. */
export const isTyping = (target: EventTarget | null) =>
  target instanceof Element &&
  (!!target.ownerDocument.querySelector("dialog[open]") ||
    !!target.closest(
      // A slider types nothing: it keeps its own arrow keys and leaves the rest to the editor.
      "input:not([type=range]), textarea, select, [role=combobox], [role=listbox], [contenteditable]:not([contenteditable=false]), dialog",
    ));

/** A text field in the page itself, which a panel key may leave. One in a dialog or menu is not. */
const inPageField = (target: EventTarget | null) =>
  target instanceof Element &&
  !target.ownerDocument.querySelector("dialog[open]") &&
  !!target.closest(
    "input, textarea, [contenteditable]:not([contenteditable=false])",
  ) &&
  !target.closest(
    "dialog, [role=dialog], [role=menu], [role=combobox], [role=listbox]",
  );

/** Whether the last input was a pointer press, and what the keyboard has brought focus to since. */
let pointerLast = false;
const keyboardFocused = new WeakSet<Element>();
if (typeof window !== "undefined") {
  window.addEventListener(
    "pointerdown",
    () => {
      pointerLast = true;
      // A click anywhere hands the keys back, also when it leaves focus where it was.
      if (document.activeElement)
        keyboardFocused.delete(document.activeElement);
    },
    true,
  );
  window.addEventListener("keydown", () => (pointerLast = false), true);
  window.addEventListener(
    "focusin",
    ({ target }) => {
      if (!(target instanceof Element)) return;
      if (pointerLast) keyboardFocused.delete(target);
      else keyboardFocused.add(target);
    },
    true,
  );
}

/**
 * Whether the keyboard brought focus to `element`: Tab, an arrow, a panel key, or a menu closed
 * by key. `:focus-visible` cannot say, because the first key pressed after a click makes the
 * clicked element match it.
 */
export const reachedByKeyboard = (element: Element) =>
  keyboardFocused.has(element);

/**
 * Focus as a key gives it, ring included. A key held with Ctrl does not make the browser show
 * the ring by itself after a click.
 */
const keyboardFocus: FocusOptions = {
  preventScroll: true,
  focusVisible: true,
};

/** Claim keyboard ownership even when focusing the element already under the pointer. */
export function focusByKeyboard(element: HTMLElement | null | undefined) {
  if (!element) return;
  pointerLast = false;
  keyboardFocused.add(element);
  element.focus(keyboardFocus);
}

/**
 * Gives a panel the keyboard for its panel key. The panel is focusable only while it holds
 * focus, so Tab never stops on it and a click inside it focuses what it always did.
 */
export function focusPanel(panel: HTMLElement | null) {
  if (!panel) return;
  panel.tabIndex = -1;
  panel.addEventListener("blur", () => panel.removeAttribute("tabindex"), {
    once: true,
  });
  focusByKeyboard(panel);
}

/** Pointer menus give editing back to the field they interrupted, or to the timeline. */
export function menuFocusTarget(target: Element | null, pointer: boolean) {
  // Nothing was focused: the timeline is looked up when the menu closes, once it exists.
  if (!(target instanceof HTMLElement) || target === target.ownerDocument.body)
    return null;
  if (
    !pointer ||
    target.closest(
      "dialog, [role=dialog], input, textarea, [contenteditable=true]",
    )
  )
    return target;
  return document.querySelector<HTMLElement>(".edit-timeline") ?? target;
}

export function restoreMenuFocus(target: HTMLElement | null) {
  if (!target?.isConnected)
    target = document.querySelector<HTMLElement>(".edit-timeline");
  if (!target) return;
  if (target.matches(".edit-timeline")) focusPanel(target);
  else target.focus({ preventScroll: true });
}

/**
 * A pointer click that sets a value, on a checkbox, radio or toggle, gives the transport keys back
 * to the timeline, as a pointer menu does. Keyboard activation keeps focus and the control's keys.
 */
export function returnPointerFocus(event: MouseEvent<HTMLElement>) {
  if (
    event.detail &&
    event.target instanceof Element &&
    event.target.closest("input[type=checkbox], [role=radio], [aria-pressed]")
  )
    restoreMenuFocus(null);
}

/** A pointer returning to picture or timeline editing gives clipboard keys back to clips. */
export function clearBrowserSelection(event: PointerEvent<HTMLElement>) {
  if (isTyping(event.target)) return;
  event.currentTarget.ownerDocument.getSelection()?.removeAllRanges();
}

/** Pointer clicks leave editor buttons ready for Space playback; keyboard activation keeps focus. */
export function blurPointerButton(event: MouseEvent<HTMLElement>) {
  if (
    !event.detail ||
    !(event.target instanceof Element) ||
    isTyping(event.target) ||
    event.target.closest("[role=dialog], [role=menu]")
  )
    return;
  const button = event.target.closest("button");
  if (
    button &&
    !button.hasAttribute("aria-haspopup") &&
    button === button.ownerDocument.activeElement
  )
    button.blur();
}

const RANGE_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export function actionFor(event: KeyboardEvent): Action | null {
  const typing = isTyping(event.target);
  if (typing && !inPageField(event.target)) return null;
  // AltGr types characters, and Windows reports it as Ctrl+Alt.
  if (typing && event.getModifierState("AltGraph")) return null;
  // Range inputs own their adjustment keys rather than stepping the playhead.
  if (
    event.target instanceof HTMLInputElement &&
    event.target.type === "range" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    RANGE_KEYS.has(event.key)
  )
    return null;
  if (
    (event.code === "Space" || event.key === "Enter") &&
    event.target instanceof Element &&
    ((event.target.matches("summary") && reachedByKeyboard(event.target)) ||
      event.target.closest(
        "button:focus-visible, [role=button]:focus-visible, [role=checkbox]:focus-visible, [role=switch]:focus-visible, [role=menuitem]:focus-visible, [role=menuitemcheckbox]:focus-visible, [role=menuitemradio]:focus-visible, [role=dialog], [role=menu]",
      ))
  )
    return null;
  const combo = comboOf(event);
  const action = combo ? bindings.get(combo) : undefined;
  if (!action) return null;
  const binding: Binding = keymap[action];
  if (typing && !binding.fields) return null;
  if (
    (action === "editCopy" ||
      action === "editCut" ||
      action === "editRippleCut" ||
      action === "editSelectAll") &&
    window.getSelection()?.toString()
  )
    return null;
  return event.repeat && !binding.repeat ? null : action;
}

/** `Label (L, 4)` for a button's tooltip. */
export const hint = (action: Action, label = keymap[action].label) =>
  `${label} (${keymap[action].keys.join(", ")})`;

/** The shortcut sheet's content: each area with its actions, in keymap order. */
export const keymapAreas = () =>
  areas.map((area) => ({
    area,
    actions: (Object.keys(keymap) as Action[]).filter(
      (action) => keymap[action].area === area,
    ),
  }));

/** Repeatable keyboard bindings carry the physical key through to its release. */
export type HeldKey = Pick<KeyboardEvent, "code" | "key"> & {
  repeat?: boolean;
};

export function sameHeldKey(held: HeldKey, event: HeldKey) {
  if (held.code && event.code) return held.code === event.code;
  const key = event.key.toLowerCase();
  return (
    key === held.key.toLowerCase() || key === named[held.code]?.toLowerCase()
  );
}

type Handlers = Partial<
  Record<Action, (key: number, heldKey?: HeldKey) => void>
>;

/** The handlers on screen, first mounted first: the order their key listeners answer in. */
const mounted = new Set<{ current: Handlers }>();

/**
 * Runs an action through the handler its key runs, so a menu item or button does exactly what the
 * shortcut does. False when nothing on screen handles it.
 */
export function runAction(action: Action) {
  for (const handlers of mounted) {
    const handler = handlers.current[action];
    if (!handler) continue;
    handler(0);
    return true;
  }
  return false;
}

/** Whether `runAction` can run the action: a handler is on screen and the action needs no key index. */
export function canRun(action: Action) {
  const binding: Binding = keymap[action];
  if (binding.series) return false;
  for (const handlers of mounted) if (handlers.current[action]) return true;
  return false;
}

/** Runs the handler bound to each key press. Handlers may change between renders. */
export function useKeymap(handlers: Handlers) {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    mounted.add(latest);
    const press = (event: KeyboardEvent) => {
      // A control that handled the key itself, such as the zoom slider, keeps it.
      if (event.defaultPrevented) return;
      const action = actionFor(event);
      const handler = action && latest.current[action];
      if (!handler) return;
      event.preventDefault();
      const { keys, repeat }: Binding = keymap[action];
      handler(
        keys.indexOf(comboOf(event) ?? ""),
        repeat
          ? { code: event.code, key: event.key, repeat: event.repeat }
          : undefined,
      );
    };
    window.addEventListener("keydown", press);
    return () => {
      mounted.delete(latest);
      window.removeEventListener("keydown", press);
    };
  }, []);
}

const code = (text: string) =>
  text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;

/** The Markdown table in `docs/keyboard.md`. */
export const keymapTable = () =>
  [
    "| Action | Keys | Action id |",
    "| --- | --- | --- |",
    ...(Object.entries(keymap) as [Action, Binding][]).map(
      ([action, { label, keys }]) =>
        `| ${label} | ${keys.map(code).join(", ")} | ${code(action)} |`,
    ),
  ].join("\n");
