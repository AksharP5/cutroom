import { create } from "zustand";
import type { captionPaint } from "../../shared/captions";
import type { pictureLayer } from "../pipeline/compositor";
import { ZOOMS_ASIDE } from "../../shared/timeline/regionStyle";
import { reportEditorError, showToast } from "../workspace";
import { audioLevels } from "./levels";
import {
  CompositionDiagnosticsSchema,
  ClipBoxSchema,
  ClipLookSchema,
  PositionWarningSchema,
  TextWarningSchema,
  PositionFoldSchema,
  PREVIEW_FRAME_TIMEOUT,
  PreviewLevelsSchema,
  PreviewFootageSchema,
  PreviewFrameStatusSchema,
  PlaybackClockSchema,
  PreviewReplySchema,
  PreviewScenesSchema,
  PreviewSoundsSchema,
  PreviewTimingSchema,
  PreviewUnloadedSchema,
  RampAudioFailedSchema,
  RuntimeStateSchema,
  StoppedLaterSchema,
  TrackGainPreviewSchema,
  PreviewRevisionSchema,
} from "../../shared/preview";
import {
  cropAndFilter,
  relativeTransformStyle,
  transformStyle,
} from "../../shared/timeline/transform";
import type {
  ClipTransform,
  TransformStyle,
} from "../../shared/timeline/transform";
import type {
  PositionWarning,
  CompositionDiagnostic,
  PictureBox,
  PictureHit,
  PlaybackClock,
  ScenePlace,
  ShownClip,
  EarlyPause,
  ExpectedLine,
  PreviewSounds,
  PreviewState,
  TrackGainPreview,
} from "../../shared/preview";
import { z } from "zod";
import type { RuntimePlayer } from "./transport";
import { useTransport } from "./transport";
import { sameValue } from "./anchors";
import { usePipeline } from "../pipeline/setting";
import { frameTime } from "../../shared/timeline/apply";
import { editPicture, followEditPicture } from "./editFrame";
import type { EditPicture } from "./editFrame";
import { seekQueue } from "./seekQueue";
import type { ShownCaptionLine } from "./nearbyCaptions";
import { writeGrade } from "../../shared/timeline/grade";
import type { Grade } from "../../shared/timeline/grade";
import type { Clip } from "../../shared/timeline/schema";

export const usePositionWarning = create<{
  warning: {
    clipId: string;
    time: number;
    properties: PositionWarning["overridden"];
  } | null;
}>(() => ({ warning: null }));
export const useTextWarning = create<{
  warning: { clipId: string; time: number; text: string } | null;
}>(() => ({ warning: null }));
const PreviewCopiesSchema = z.object({
  source: z.literal("hf-preview"),
  type: z.literal("preview-copies"),
  copies: z
    .object({
      total: z.number(),
      ready: z.number(),
      failed: z.number(),
      progress: z.number(),
    })
    .nullable(),
});
type PreviewCopies = z.infer<typeof PreviewCopiesSchema>["copies"];
/** The shown preview's editing proxies and whether it is waiting for a piece. */
export const usePreparing = create<{
  copies: PreviewCopies;
  footagePending: boolean;
}>(() => ({
  copies: null,
  footagePending: false,
}));
let preparingSource: HTMLIFrameElement | null = null;
let observedClip: string | null = null;
/** The part of that clip whose box is followed instead of the clip's. */
let observedPart: string | null = null;
let observedText: string | null = null;
let observedTransform: DraftStyle | null = null;
let warningSource: HTMLIFrameElement | null = null;
type StyledTransform = ClipTransform & Pick<Clip, "style">;
type DraftStyle = TransformStyle & { filter?: string | null };
/** The longhands that draw a transform, with the shadow that follows its crop. */
const draftStyle = (
  transform: ClipTransform,
  style: Clip["style"],
): DraftStyle => ({
  ...transformStyle(transform),
  ...(style.shadow && cropAndFilter({ crop: transform.crop, style })),
});
const observers = new Set<(clipId: string | null) => void>();
export function observePosition(
  clipId: string | null,
  text: string | null = null,
  transform: StyledTransform | null = null,
  part: string | null = null,
) {
  observedClip = clipId;
  observedPart = part;
  observedText = text;
  observedTransform = transform && draftStyle(transform, transform.style);
  useTextWarning.setState({ warning: null });
  usePositionWarning.setState({ warning: null });
  const shown = pictureBox.current();
  if (shown?.clipId !== clipId || shown.part !== part) pictureBox.publish(null);
  publishFootage();
  for (const observe of observers) observe(clipId);
}

/** Several selected clips have no one subject to observe, only boxes to follow. */
let followedClips: readonly string[] = [];
export function followClips(clipIds: readonly string[]) {
  followedClips = clipIds;
  for (const clipId of followedBoxes.keys())
    if (!clipIds.includes(clipId)) followedBoxes.delete(clipId);
  publishFootage();
  for (const observe of observers) observe(observedClip);
}

/** The look of the observed clip or part as the page draws it, in computed CSS. */
export const usePictureLook = create<{
  shown: Pick<
    z.infer<typeof ClipLookSchema>,
    "clipId" | "partId" | "look"
  > | null;
}>(() => ({ shown: null }));

type ShownBox = {
  clipId: string;
  /** The part of the clip the box is around, or null for the whole clip. */
  part: string | null;
  box: PictureBox | null;
};
let shownBox: ShownBox | null = null;
const followedBoxes = new Map<string, PictureBox | null>();
const boxListeners = new Set<() => void>();
/**
 * Where the observed clip or part is on the picture, in composition pixels. Boxes follow playback, so
 * they never enter React; only the promoted preview may publish them.
 */
export const pictureBox = {
  current: () => shownBox,
  /** Preview documents draw drafts before the timeline accepts or discards them. */
  drafting(clipId: string) {
    return (
      positionDraft?.some((draft) => draft.clipId === clipId) ||
      transformDraft?.clipId === clipId ||
      keyframeDraft?.some(
        (draft) => draft.clipId === clipId && draft.style !== null,
      ) ||
      textDraft?.clipId === clipId ||
      lookDraft?.clipId === clipId
    );
  },
  /** Where one of the followed clips is, or null while it is not drawn. */
  followed: (clipId: string) => followedBoxes.get(clipId) ?? null,
  publish(next: ShownBox | null) {
    if (!next) followedBoxes.clear();
    if (next && followedClips.includes(next.clipId))
      followedBoxes.set(next.clipId, next.box);
    else shownBox = next;
    for (const listener of boxListeners) listener();
  },
  subscribe(listener: () => void) {
    boxListeners.add(listener);
    return () => {
      boxListeners.delete(listener);
    };
  },
};

export type FootagePicture = {
  frame: number;
  reserved: Record<string, number>;
  layers: ReturnType<typeof pictureLayer>[];
};
const pictureListeners = new Set<() => void>();
const captionFrameListeners = new Set<() => void>();
export function watchCaptionFrame(listener: () => void) {
  captionFrameListeners.add(listener);
  return () => {
    captionFrameListeners.delete(listener);
  };
}
export function watchPicture(listener: () => void) {
  pictureListeners.add(listener);
  return () => {
    pictureListeners.delete(listener);
  };
}
function publishFootage() {
  const footage = pictureTarget?.footage;
  if (!footage) return;
  for (const clipId of [observedClip, ...followedClips])
    if (clipId && Object.hasOwn(footage.reserved, clipId))
      pictureBox.publish({
        clipId,
        part: null,
        box:
          footage.layers.find((layer) => layer.clipId === clipId)?.box ?? null,
      });
}
function currentPicture(
  target: typeof pictureTarget,
  footage: FootagePicture | null,
) {
  if (
    target !== pictureTarget ||
    target?.footage !== footage ||
    (footage &&
      (footage.frame < 0 ||
        (useTransport.getState().state.kind !== "playing" &&
          footage.frame !== useTransport.getState().frame) ||
        !usePipeline.getState().active))
  )
    throw new Error("The picture was replaced.");
}
let pictureTarget: {
  footage: FootagePicture | null;
  hit(x: number, y: number): Promise<PictureHit[]>;
  boxes(): Promise<ShownClip[]>;
  caption(
    transcriptId: string,
    bottom: number | null,
    fontSize: number | null,
    paint?: ReturnType<typeof captionPaint>,
  ): (saved: boolean) => void;
  captionBoxes(transcriptId: string): Promise<ShownClip[] | undefined>;
  audition(version: number, listed: boolean): void;
} | null = null;
/** The clips under a point of the shown picture, topmost first, in composition pixels. */
export async function hitPicture(x: number, y: number): Promise<PictureHit[]> {
  const target = pictureTarget;
  if (!target) return [];
  const { footage } = target;
  const hits = await target.hit(x, y);
  // During handoff the previous document can still answer after a new one is shown.
  currentPicture(target, footage);
  if (!footage) return hits;
  return [
    ...hits.filter((hit) => !Object.hasOwn(footage.reserved, hit.clipId)),
    ...footage.layers.flatMap((layer) => layer.hit(x, y) ?? []),
  ];
}
/** A place in a scene that is opening, picked once the scene's own page shows. */
let opening: {
  scope: MixScope;
  place: ScenePlace;
  pick(part: { clipId: string; id: string }): void;
} | null = null;
export function pickWhenShown(next: NonNullable<typeof opening>) {
  opening = next;
}
/** Every clip drawn on the shown picture, with its box in composition pixels. */
export async function shownClips() {
  const target = pictureTarget;
  if (!target) return [];
  const { footage } = target;
  const boxes = await target.boxes();
  currentPicture(target, footage);
  if (!footage) return boxes;
  return [
    ...boxes.filter((b) => !Object.hasOwn(footage.reserved, b.clipId)),
    ...footage.layers.map(({ clipId, box }) => ({ clipId, box })),
  ];
}
/**
 * Shows one of a clip's versions in the shown picture, when its document carries them all
 * (see `versions.ts`). While the clip's list is closed, only that version stays loaded. Any
 * other document ignores the message.
 */
export const auditionPicture = (version: number, listed: boolean) =>
  pictureTarget?.audition(version, listed);

export function previewCaption(
  transcriptId: string,
  bottom: number | null,
  fontSize: number | null,
  paint?: ReturnType<typeof captionPaint>,
) {
  return pictureTarget?.caption(transcriptId, bottom, fontSize, paint);
}

export async function captionBounds(transcriptId: string) {
  const target = pictureTarget;
  const words = await target?.captionBoxes(transcriptId);
  if (target !== pictureTarget || !words) return;
  if (!words.length) return null;
  const x = Math.min(...words.map(({ box }) => box.x));
  const y = Math.min(...words.map(({ box }) => box.y));
  return {
    x,
    y,
    width: Math.max(...words.map(({ box }) => box.x + box.width)) - x,
    height: Math.max(...words.map(({ box }) => box.y + box.height)) - y,
  };
}

/** A move under way on the picture, which the inspector's Position fields show until it ends. */
export const usePictureMove = create<{
  move: { clipId: string; x: number; y: number } | null;
}>(() => ({ move: null }));

/** A scale or turn under way on the picture's handles, which the inspector's fields show. */
export const usePictureTransform = create<{
  draft: {
    clipId: string;
    scale: { x: number; y: number };
    rotation: number;
  } | null;
}>(() => ({ draft: null }));

/** A text clip whose words the inspector should take the keyboard for, asked from the picture. */
export const useTextEdit = create<{ clipId: string | null }>(() => ({
  clipId: null,
}));

type PlacementDraft<Fields extends keyof Clip> = {
  clipId: string;
  fields: Pick<Clip, Fields>;
  /** Saved, but the footage pipeline can still be drawing the timeline from before it. */
  settled: boolean;
};
/** The placement under way on a clip, which the footage pipeline draws as previews do. */
export const usePreviewPlacement = create<{
  position: readonly PlacementDraft<"x" | "y">[];
  transform: PlacementDraft<keyof ClipTransform> | null;
}>(() => ({ position: [], transform: null }));

/** Several clips moved together are one draft, so a frame never shows only some of them moved. */
type PositionDraft = readonly {
  clipId: string;
  x: number | null;
  y: number | null;
}[];
const positionTargets = new Set<(draft: PositionDraft) => void>();
let positionDraft: PositionDraft | null = null;
/** Drafts go only to preview documents, never through timeline state or the server. */
export function previewPositions(draft: PositionDraft) {
  positionDraft = draft;
  usePreviewPlacement.setState({
    position: draft.flatMap(({ clipId, x, y }) =>
      x === null && y === null
        ? []
        : [{ clipId, fields: { x, y }, settled: false }],
    ),
  });
  for (const target of positionTargets) target(draft);
}
export const previewPosition = (
  clipId: string,
  x: number | null,
  y: number | null,
) => previewPositions([{ clipId, x, y }]);

export function cancelPositionsPreview(saved: PositionDraft) {
  previewPositions(saved);
  positionDraft = null;
  usePreviewPlacement.setState({ position: [] });
}
export const cancelPositionPreview = (clipId: string, x: number, y: number) =>
  cancelPositionsPreview([{ clipId, x, y }]);

export async function commitPositionPreview(commit: () => Promise<boolean>) {
  const draft = positionDraft;
  const accepted = await commit();
  // An earlier commit must never clear a subsequent gesture's draft.
  if (positionDraft !== draft) return;
  if (!accepted && draft)
    previewPositions(draft.map(({ clipId }) => ({ clipId, x: null, y: null })));
  positionDraft = null;
  usePreviewPlacement.setState(({ position }) => ({
    position: position.map((item) => ({ ...item, settled: true })),
  }));
}

type TransformDraft = {
  clipId: string;
  style: DraftStyle | null;
  onGsap: TransformStyle;
};
const transformTargets = new Set<(draft: TransformDraft) => void>();
let transformDraft: TransformDraft | null = null;
/** A Scale, Rotation or Crop draft; like Position, it goes only to preview documents. */
export function previewTransform(
  clipId: string,
  draft: ClipTransform | null,
  saved: StyledTransform,
) {
  transformDraft = {
    clipId,
    style: draft && draftStyle(draft, saved.style),
    onGsap: relativeTransformStyle(draft ?? saved, saved),
  };
  usePreviewPlacement.setState({
    transform: draft && {
      clipId,
      fields: {
        scaleX: draft.scaleX,
        scaleY: draft.scaleY,
        rotation: draft.rotation,
        crop: draft.crop,
      },
      settled: false,
    },
  });
  for (const target of transformTargets) target(transformDraft);
}

export function cancelTransformPreview(clipId: string, saved: StyledTransform) {
  previewTransform(clipId, null, saved);
  transformDraft = null;
}

export async function commitTransformPreview(
  saved: StyledTransform,
  commit: () => Promise<boolean>,
) {
  const draft = transformDraft;
  const accepted = await commit();
  // An earlier commit must never clear a subsequent gesture's draft.
  if (transformDraft !== draft) return;
  if (!accepted && draft) previewTransform(draft.clipId, null, saved);
  transformDraft = null;
  usePreviewPlacement.setState(({ transform }) => ({
    transform: transform && { ...transform, settled: true },
  }));
}

/** Inline values that draw a keyframed property's draft, by CSS longhand. */
export type KeyframeStyle = Record<string, string>;
type KeyframeDraft = readonly {
  clipId: string;
  style: KeyframeStyle | null;
}[];
const keyframeTargets = new Set<(draft: KeyframeDraft) => void>();
let keyframeDraft: KeyframeDraft | null = null;
/** A keyframed property's value while it is scrubbed or typed; null restores the saved animation. */
export function previewKeyframes(draft: KeyframeDraft) {
  keyframeDraft = draft;
  for (const target of keyframeTargets) target(draft);
}
export const previewKeyframe = (clipId: string, style: KeyframeStyle | null) =>
  previewKeyframes([{ clipId, style }]);

export async function commitKeyframePreview(commit: () => Promise<boolean>) {
  const draft = keyframeDraft;
  const accepted = await commit();
  // The saved document replaces the drafted one; an earlier commit never clears a later draft.
  if (keyframeDraft !== draft) return;
  if (!accepted && draft)
    previewKeyframes(draft.map(({ clipId }) => ({ clipId, style: null })));
  keyframeDraft = null;
}

type TextDraft = {
  clipId: string;
  text: string | null;
  /** The element inside the clip that holds the words; the clip itself when omitted. */
  layerId?: string;
};
const textTargets = new Set<(draft: TextDraft) => void>();
let textDraft: TextDraft | null = null;
/** A text clip's words while they are typed; null puts the saved words back. */
export function previewText(
  clipId: string,
  text: string | null,
  layerId?: string,
) {
  const draft = { clipId, text, layerId };
  textDraft = text === null ? null : draft;
  for (const target of textTargets) target(draft);
}

export async function commitTextPreview(commit: () => Promise<boolean>) {
  const draft = textDraft;
  const accepted = await commit();
  // The saved document has the drafted words; an earlier commit never clears a later draft.
  if (textDraft !== draft) return;
  if (!accepted && draft) previewText(draft.clipId, null, draft.layerId);
  textDraft = null;
}

/** A clip's or a part's inline CSS while its look is dragged; null values are left out of it. */
type LookDraft = {
  clipId: string;
  partId: string | null;
  style: Record<string, string | null> | null;
};
const imageFill = (background: string | null | undefined) =>
  /^(url\("[^"]*"\)) (\S+ \S+) \/ (.+) (\S+)$/.exec(background ?? "");
/**
 * Only the declarations that differ, which are all a draft needs to write. A draft can't name an
 * image, whose address differs in the preview: it moves the one drawn, and a new one shows once saved.
 */
export const changedCss = (
  before: Record<string, string | null>,
  after: Record<string, string | null>,
): Record<string, string | null> => {
  const { background, ...changed } = Object.fromEntries(
    Object.entries(after).filter(
      ([property, value]) => value !== before[property],
    ),
  );
  if (background === undefined) return changed;
  const image = imageFill(background);
  if (!image) return { ...changed, background };
  const [, url, position, size, repeat] = image;
  if (imageFill(before.background)?.[1] !== url) return changed;
  return {
    ...changed,
    "background-position": position!,
    "background-size": size!,
    "background-repeat": repeat!,
  };
};
/** The clip whose look is being dragged, which the footage pipeline leaves to the page. */
export const usePreviewLook = create<{
  clipId: string | null;
  /** Saved, but the footage pipeline can still be drawing the timeline from before it. */
  settled: boolean;
}>(() => ({ clipId: null, settled: false }));
const lookTargets = new Set<(draft: LookDraft) => void>();
let lookDraft: LookDraft | null = null;
/** Null puts the part's saved look back. */
export function previewLook(
  clipId: string,
  partId: string | null,
  style: LookDraft["style"],
) {
  const draft = { clipId, partId, style };
  lookDraft = style && draft;
  usePreviewLook.setState({ clipId: style && clipId, settled: false });
  for (const target of lookTargets) target(draft);
}

export async function commitLookPreview(commit: () => Promise<boolean>) {
  const draft = lookDraft;
  const accepted = await commit();
  // The saved document has the drafted look; an earlier commit never clears a later draft.
  if (lookDraft !== draft) return;
  if (!accepted && draft) previewLook(draft.clipId, draft.partId, null);
  lookDraft = null;
  usePreviewLook.setState({ settled: true });
}

/**
 * Region CSS drawn over the saved stylesheet while a box is dragged: a blur or highlight's new
 * look, or every zoom set aside so the frame can be aimed at. Null draws what is saved.
 */
type RegionDraft = { css: string | null; seek: boolean };
const regionTargets = new Set<(draft: RegionDraft) => void>();
let regionDraft: RegionDraft = { css: null, seek: false };
/** Whether every zoom is set aside, which the footage pipeline follows as the preview does. */
export const usePreviewRegion = create<{ zoomsAside: boolean }>(() => ({
  zoomsAside: false,
}));
/** `seek` redraws the frame, for a change to which zooms run. */
export function previewRegion(
  draft: { zoomsAside: boolean; look: string | null } | null,
  seek = false,
) {
  const zoomsAside = draft?.zoomsAside ?? false;
  if (usePreviewRegion.getState().zoomsAside !== zoomsAside)
    usePreviewRegion.setState({ zoomsAside });
  const css =
    [zoomsAside ? ZOOMS_ASIDE : null, draft?.look].filter(Boolean).join("\n") ||
    null;
  if (css === regionDraft.css) return;
  regionDraft = { css, seek };
  for (const target of regionTargets) target(regionDraft);
}

/** The current adjustment while a grade control is dragged or stepped. */
type GradeDraft = {
  clipId: string;
  grade: Grade | null;
  extras?: Clip["gradeExtras"];
  restore: boolean;
};
const gradeTargets = new Set<(draft: GradeDraft) => void>();
export const usePreviewGrade = create<{ draft: GradeDraft | null }>(() => ({
  draft: null,
}));
const updateGradeDraft = (draft: GradeDraft | null) =>
  usePreviewGrade.setState({ draft });
/** Like Position, a grade draft goes only to preview documents, never through the timeline. */
export function previewGrade(clip: Clip, grade: Grade | null) {
  const draft = {
    clipId: clip.id,
    grade,
    extras: clip.gradeExtras,
    restore: false,
  };
  updateGradeDraft(draft);
  for (const target of gradeTargets) target(draft);
}

export function cancelGradePreview(clipId: string) {
  const draft = { clipId, grade: null, restore: true };
  for (const target of gradeTargets) target(draft);
  updateGradeDraft(null);
}

export async function commitGradePreview(commit: () => Promise<boolean>) {
  const { draft } = usePreviewGrade.getState();
  const accepted = await commit();
  // The saved document replaces the drafted one; an earlier commit never clears a later draft.
  if (usePreviewGrade.getState().draft !== draft) return;
  if (!accepted && draft) cancelGradePreview(draft.clipId);
  updateGradeDraft(null);
}

export type MixScope = { projectId: string; composition: string };
/** A strip's whole gain while its fader moves, Main's included; the preview makes up the rest. */
type MixDraft = MixScope & { strip: string } & (
    { volume: number } | { silent: boolean }
  );
const mixTargets = new Set<(draft: MixDraft) => void>();
/** Heard in the playing and incoming previews of the composition being edited. */
export function previewMix(scope: MixScope, strip: string, volume: number) {
  const draft = { ...scope, strip, volume };
  for (const target of mixTargets) target(draft);
}
/** Silences a strip, or lets it sound again, without moving its fader. */
export function silenceMix(scope: MixScope, strip: string, silent: boolean) {
  for (const target of mixTargets) target({ ...scope, strip, silent });
}

/** Shift+D shows every clip ungraded in the viewer until pressed again. */
export const useGradeBypass = create<{ bypass: boolean }>(() => ({
  bypass: false,
}));

/**
 * How long the GPU picture keeps playing at 1x from the preview's last clock message. A document
 * loading behind the preview, such as the replacement an edit during playback starts, shares its
 * renderer and holds back its clock messages for half a second at 1,000 clips. Its sound plays on
 * and its runtime keeps time, so the next message lands where 1x predicts.
 */
const CLOCK_GAP_MS = 1000;

/** Owns one frame's message requests and cached clock. It never reads the composition's DOM. */
export function connectPreview(
  frame: HTMLIFrameElement,
  {
    onUnload,
    onRampFailure,
    mixScope,
    shownSounds,
  }: {
    onUnload(): void;
    onRampFailure(): void;
    mixScope: MixScope;
    shownSounds?(starting: boolean): ExpectedLine | undefined;
  },
) {
  let state: PreviewState = {
    ready: false,
    root: false,
    error: null,
    width: 1920,
    height: 1080,
    fps: null,
    time: 0,
    playing: false,
  };
  const closing = new AbortController();
  let active = false;
  let frameError: string | null = null;
  const reportFrameError = (error: string | null) => {
    if (frameError === error) return;
    frameError = error;
    if (warningSource === frame) reportEditorError("previewFrame", error);
  };
  let timingRevision: string | undefined;
  let saved: z.infer<typeof PreviewRevisionSchema> | undefined;
  let linked = false;
  let placement = false;
  let timingScenes: Record<string, string> = {};
  let timingAllowed = false;
  let diagnostics: CompositionDiagnostic[] = [];
  let diagnosticsKey = "";
  let dismissDiagnostics = () => {};
  const showDiagnostics = () => {
    if (!active) return;
    const key = JSON.stringify(diagnostics);
    if (key === diagnosticsKey) return;
    diagnosticsKey = key;
    dismissDiagnostics();
    dismissDiagnostics = diagnostics.length
      ? showToast(
          diagnostics
            .map(({ file, message }) => `${file}: ${message}`)
            .join("\n"),
          undefined,
          { priority: "background" },
        )
      : () => {};
  };
  let clock: PlaybackClock | null = null;
  let playbackAnchor: PlaybackClock | null = null;
  let buffering = false;
  /** Runtime messages queued before this command must not undo the local playback intent. */
  const queuedSeek = Symbol();
  let playbackRequest: string | typeof queuedSeek | null = null;
  const captionFrame = () => {
    if (pictureTarget === picture && !state.playing)
      for (const listener of captionFrameListeners) listener();
  };
  type Reply = z.infer<typeof PreviewReplySchema>;
  const pending = new Map<
    string,
    { resolve(reply: Reply): void; reject(error: Error): void; timer: number }
  >();
  /** Requests given up on, whose late replies are expected and show no error. */
  const abandoned = new Set<string>();
  const followPlayback = (id: string | typeof queuedSeek) => {
    if (typeof playbackRequest === "string") abandoned.add(playbackRequest);
    playbackRequest = id;
  };
  /**
   * A window message waits for the editor to finish drawing the timeline. A MessagePort lets
   * the preview stop deleted audio while the editor is still drawing.
   */
  let line: MessagePort | null = null;
  let lastPlay: string | null = null;
  // Refresh before the playhead can outrun a slow save. A matching mix needs no more updates.
  let renewSoundsAt = Infinity;
  const expectedSounds = (starting: boolean) => {
    const next = shownSounds?.(starting);
    renewSoundsAt = next ? next.until - 2 : Infinity;
    return next;
  };
  const expectSounds = () => line?.postMessage(expectedSounds(false));
  const openLine = () => {
    const { port1, port2 } = new MessageChannel();
    line = port1;
    frame.contentWindow?.postMessage(
      { source: "cutroom-viewer", id: crypto.randomUUID(), action: "line" },
      "*",
      [port2],
    );
  };
  let copies: PreviewCopies = null;
  let footagePending = false;
  const publishPreparation = () => {
    // The first document may report preparation before it can show anything.
    preparingSource ??= frame;
    if (preparingSource === frame)
      usePreparing.setState({ copies, footagePending });
  };
  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== frame.contentWindow) return;
    const preparing = PreviewCopiesSchema.safeParse(event.data);
    if (preparing.success) {
      copies = preparing.data.copies;
      publishPreparation();
      return;
    }
    if (
      event.data &&
      typeof event.data === "object" &&
      "type" in event.data &&
      event.data.type === "frame-status"
    ) {
      const status = PreviewFrameStatusSchema.safeParse(event.data);
      if (status.success) reportFrameError(status.data.error);
      return;
    }
    const footage = PreviewFootageSchema.safeParse(event.data);
    if (footage.success) {
      footagePending = footage.data.pending;
      if (footagePending) frame.dataset.standin = "true";
      else delete frame.dataset.standin;
      publishPreparation();
      return;
    }
    if (
      event.data &&
      typeof event.data === "object" &&
      "type" in event.data &&
      event.data.type === "ramp-audio-failed" &&
      RampAudioFailedSchema.safeParse(event.data).success
    ) {
      onRampFailure();
      return;
    }
    if (active) {
      const playback = PlaybackClockSchema.safeParse(event.data);
      if (playback.success) {
        if (playbackRequest === null) clock = playback.data;
        return;
      }
      const levels = PreviewLevelsSchema.safeParse(event.data);
      if (levels.success) {
        audioLevels.publish(levels.data);
        return;
      }
      const warning = PositionWarningSchema.safeParse(event.data);
      if (warning.success) {
        const { clipId, time, overridden } = warning.data;
        if (frame === warningSource && clipId === observedClip)
          usePositionWarning.setState({
            warning: overridden.length
              ? { clipId, time, properties: overridden }
              : null,
          });
        return;
      }
      const textWarning = TextWarningSchema.safeParse(event.data);
      if (textWarning.success) {
        const { clipId, time, text, overridden } = textWarning.data;
        if (
          frame === warningSource &&
          clipId === observedClip &&
          text === observedText
        )
          useTextWarning.setState({
            warning: overridden ? { clipId, time, text } : null,
          });
        return;
      }
      const look = ClipLookSchema.safeParse(event.data);
      if (look.success) {
        const { clipId, partId } = look.data;
        if (
          frame === warningSource &&
          clipId === observedClip &&
          partId === observedPart
        )
          usePictureLook.setState({ shown: look.data });
        return;
      }
      const box = ClipBoxSchema.safeParse(event.data);
      if (box.success) {
        if (
          frame === warningSource &&
          ((box.data.clipId === observedClip &&
            box.data.partId === observedPart) ||
            followedClips.includes(box.data.clipId)) &&
          !Object.hasOwn(picture.footage?.reserved ?? {}, box.data.clipId)
        )
          pictureBox.publish({
            clipId: box.data.clipId,
            part: box.data.partId,
            box: box.data.box,
          });
        return;
      }
      const fold = PositionFoldSchema.safeParse(event.data);
      if (fold.success && frame === warningSource) {
        send("position-fold", { hfId: fold.data.properties.hfId });
        return;
      }
    }
    if (
      event.data &&
      typeof event.data === "object" &&
      "type" in event.data &&
      event.data.type === "composition-errors"
    ) {
      const errors = CompositionDiagnosticsSchema.safeParse(event.data);
      if (errors.success) {
        diagnostics = errors.data.diagnostics;
        showDiagnostics();
      }
      return;
    }
    const runtime = RuntimeStateSchema.safeParse(event.data);
    if (runtime.success) {
      if (playbackRequest !== null) return;
      state.time = runtime.data.currentTime;
      state.playing = runtime.data.isPlaying;
      buffering = runtime.data.buffering;
      if (state.playing && state.time >= renewSoundsAt) expectSounds();
      return;
    }
    const stopped = StoppedLaterSchema.safeParse(event.data);
    if (stopped.success) {
      if (stopped.data.id === playbackRequest) onLater(stopped.data.frames);
      return;
    }
    if (PreviewUnloadedSchema.safeParse(event.data).success) {
      dispose();
      onUnload();
      return;
    }
    const parsed = PreviewReplySchema.safeParse(event.data);
    if (!parsed.success) return;
    const reply = parsed.data;
    if (!line && !closing.signal.aborted) openLine();
    const id = reply.id;
    const request = id ? pending.get(id) : undefined;
    // Finish a superseded scrub so its queue can advance, but never publish
    // its stale clock, timing revision or error over the newer picture.
    if (request) {
      if (reply.error) request.reject(new Error(reply.error));
      else request.resolve(reply);
    }
    if (id && abandoned.delete(id)) return;
    if (id && reply.mixApplied !== undefined && !request) return;
    timingRevision = reply.timingRevision;
    timingScenes = reply.timingScenes ?? {};
    const transportReply =
      playbackRequest !== null && reply.id === playbackRequest;
    if (playbackRequest === null || transportReply) {
      state = reply.state;
      if (transportReply) {
        frame.toggleAttribute("data-seek-pending", Boolean(reply.error));
        if (reply.error) reportFrameError(reply.error);
        else {
          if (
            frameError === PREVIEW_FRAME_TIMEOUT &&
            state.ready &&
            !state.error
          )
            reportFrameError(null);
          captionFrame();
        }
      }
      playbackRequest = null;
    }
    if (reply.diagnostics) {
      diagnostics = reply.diagnostics;
      showDiagnostics();
    }
    if (!request && active && reply.error && !transportReply)
      reportEditorError("viewer", new Error(reply.error));
  };
  window.addEventListener("message", receive);
  const send = (action: string, payload: object = {}) => {
    const id = crypto.randomUUID();
    // A WindowProxy survives navigation. A retired connection must never command
    // the new document through that same window.
    if (closing.signal.aborted) return id;
    if (action === "play") lastPlay = id;
    if (action === "pause" && lastPlay) {
      line?.postMessage({ pause: id, play: lastPlay } satisfies EarlyPause);
      lastPlay = null;
    }
    frame.contentWindow?.postMessage(
      { source: "cutroom-viewer", id, action, ...payload },
      "*",
    );
    return id;
  };
  const request = (
    action: string,
    payload: object = {},
    signal = closing.signal,
    sent?: (id: string) => void,
  ) =>
    new Promise<Reply>((resolve, reject) => {
      closing.signal.throwIfAborted();
      signal.throwIfAborted();
      const id = send(action, payload);
      sent?.(id);
      const finish = () => {
        clearTimeout(timer);
        pending.delete(id);
        signal.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        finish();
        abandoned.add(id);
        if (id === playbackRequest) playbackRequest = null;
        reject(signal.reason);
      };
      const timer = window.setTimeout(() => {
        finish();
        if (id === playbackRequest) reportFrameError(PREVIEW_FRAME_TIMEOUT);
        else abandoned.add(id);
        reject(new Error(PREVIEW_FRAME_TIMEOUT));
      }, 10_000);
      signal.addEventListener("abort", cancel, { once: true });
      pending.set(id, {
        resolve: (reply) => {
          finish();
          resolve(reply);
        },
        reject: (error) => {
          finish();
          reject(error);
        },
        timer,
      });
    });
  // A moving playhead waits for each picture before asking for the next, so a decode is
  // never abandoned for a newer one before it shows anything. The preview paints on its
  // own, so the next seek starts as soon as the last one shows rather than at our paint.
  const moving = seekQueue<{ time: number; scrub: boolean }>(
    async (destination) => {
      await request("seek", destination, closing.signal, followPlayback);
    },
    // Transport replies and timeouts report only for the latest request above.
    () => {},
    (start) => {
      queueMicrotask(() => start(performance.now()));
      return 1;
    },
    () => {},
  );
  const move = (time: number, scrub: boolean) => {
    clock = null;
    playbackAnchor = null;
    state.time = time;
    frame.setAttribute("data-seek-pending", "");
    // An older reply can finish its decode but must not publish its frame over this one.
    followPlayback(queuedSeek);
    moving.push({ time, scrub });
  };
  let onLater = (_frames: number) => {};
  const rest = (time: number, stop?: { last: number; step: number }) => {
    clock = null;
    playbackAnchor = null;
    state.time = time;
    frame.setAttribute("data-seek-pending", "");
    moving.clear();
    followPlayback(send("seek", { time, stop }));
  };
  const player: RuntimePlayer = {
    play: () => {
      moving.clear();
      clock = null;
      playbackAnchor = null;
      state.playing = true;
      // The edit and the start must arrive together. The fast edit port can overtake a seek.
      followPlayback(send("play", { expected: expectedSounds(true) }));
    },
    pause: () => {
      moving.clear();
      state.playing = false;
      frame.setAttribute("data-seek-pending", "");
      followPlayback(send("pause"));
    },
    seek: (time, scrub) => (scrub ? move(time, true) : rest(time)),
    step: (time) => move(time, false),
    settle: (time, stop, later) => {
      // The GPU canvas already shows this frame, since the editor's clock chose what it drew.
      if (usePipeline.getState().active) {
        player.pause();
        return rest(time);
      }
      state.playing = false;
      rest(time, stop);
      onLater = later;
    },
    time: (at) => {
      // At a display refresh, draw from the preview's continuous clock.
      // Posted frame numbers can arrive on either side of that refresh.
      if (
        at === undefined ||
        !clock ||
        !state.playing ||
        buffering ||
        !usePipeline.getState().active ||
        Math.abs(performance.timeOrigin + at - clock.at) >= CLOCK_GAP_MS
      ) {
        playbackAnchor = null;
        return state.time;
      }
      // Keep the last stable sample through sub-frame jitter. Follow a
      // real clock correction so the canvas stays in sync with the layers.
      if (
        !playbackAnchor ||
        Math.abs(
          clock.time -
            playbackAnchor.time -
            (clock.at - playbackAnchor.at) / 1000,
        ) > 0.004
      )
        playbackAnchor = clock;
      return (
        playbackAnchor.time +
        Math.max(0, performance.timeOrigin + at - playbackAnchor.at) / 1000
      );
    },
    clock: () => clock,
    canResume: (time) =>
      active &&
      state.ready &&
      !state.error &&
      !state.playing &&
      !buffering &&
      !frameError &&
      !editPicture() &&
      playbackRequest === null &&
      !frame.hasAttribute("data-seek-pending") &&
      state.time === time,
    status: () => ({
      buffering,
      seeking: frame.hasAttribute("data-seek-pending"),
      runtimeTime: state.time,
    }),
    followClock: (next) => {
      if (!closing.signal.aborted)
        frame.contentWindow?.postMessage(
          {
            source: "hf-parent",
            type: "control",
            action: "audio-clock",
            ...(next
              ? { time: next.time, at: next.at, rate: 1 }
              : { time: null }),
          },
          "*",
        );
    },
    playing: () => state.playing,
    setMuted: (muted) => {
      send("mute", { muted });
    },
    setVolume: (value) => {
      send("volume", { volume: value });
    },
  };
  const position = ([first, ...others]: PositionDraft) => {
    send("position", { ...first, others });
  };
  const transform = (draft: TransformDraft) => {
    send("transform", draft);
  };
  const keyframe = (draft: KeyframeDraft) => {
    for (const clip of draft) send("keyframe", clip);
  };
  const words = (draft: TextDraft) => {
    send("text", draft);
  };
  const look = (draft: LookDraft) => {
    send("look", draft);
  };
  const region = (draft: RegionDraft) => {
    send("region", draft);
  };
  const grade = (draft: GradeDraft) => {
    const { grade, ...target } = draft;
    send("grade", { ...target, attribute: writeGrade(grade) });
  };
  const bypass = ({ bypass }: { bypass: boolean }) => {
    send("grade-bypass", { bypass });
  };
  const mixDraft = ({ projectId, composition, ...draft }: MixDraft) => {
    if (
      projectId === mixScope.projectId &&
      composition === mixScope.composition
    )
      send("mix-draft", draft);
  };
  mixTargets.add(mixDraft);
  let unwatchStripMetering = () => {};
  let unfollowBypass = () => {};
  const observe = (clipId: string | null) =>
    send("observe-position", {
      clipId,
      followed: followedClips,
      partId: observedPart,
      text: observedText,
      transform: observedTransform,
    });
  let captionDraft = { pending: false };
  const picture = {
    footage: null as FootagePicture | null,
    hit: async (x: number, y: number) =>
      (await request("hit", { x, y })).hits ?? [],
    boxes: async () => (await request("boxes")).boxes ?? [],
    caption: (
      transcriptId: string,
      bottom: number | null,
      fontSize: number | null,
      paint?: ReturnType<typeof captionPaint>,
    ) => {
      const draft = { pending: bottom !== null || fontSize !== null };
      captionDraft = draft;
      send("caption-layout", { transcriptId, bottom, fontSize, ...paint });
      return (saved: boolean) => {
        draft.pending = false;
        if (!saved && draft === captionDraft)
          send("caption-layout", {
            transcriptId,
            bottom: null,
            fontSize: null,
          });
      };
    },
    captionBoxes: async (transcriptId: string) =>
      frame.hasAttribute("data-seek-pending")
        ? undefined
        : ((await request("caption-box", { transcriptId })).boxes ?? []),
    audition: (version: number, listed: boolean) =>
      frame.contentWindow?.postMessage(
        { source: "cutroom-audition", version, listed },
        "*",
      ),
  };
  const edit = seekQueue<EditPicture | null>(
    async (picture) => {
      const { frame, fps } = useTransport.getState();
      await request(
        "seek",
        picture
          ? { time: picture.time, edit: picture.frames }
          : { time: frameTime(frame, fps) },
      );
    },
    (error) => {
      if (!closing.signal.aborted)
        reportFrameError(
          error instanceof Error ? error.message : String(error),
        );
    },
  );
  let unfollowEdit = () => {};
  const sendShapes = () =>
    send("picture-shapes", { shapes: usePipeline.getState().shapes });
  const unfollowShapes = usePipeline.subscribe(({ shapes }, previous) => {
    if (shapes !== previous.shapes) sendShapes();
  });
  const dispose = () => {
    dismissDiagnostics();
    unfollowShapes();
    unfollowEdit();
    edit.dispose();
    moving.dispose();
    if (positionTargets.delete(position) && !positionTargets.size) {
      positionDraft = null;
      usePreviewPlacement.setState({ position: [] });
    }
    if (transformTargets.delete(transform) && !transformTargets.size) {
      transformDraft = null;
      usePreviewPlacement.setState({ transform: null });
    }
    if (keyframeTargets.delete(keyframe) && !keyframeTargets.size)
      keyframeDraft = null;
    if (textTargets.delete(words) && !textTargets.size) textDraft = null;
    if (lookTargets.delete(look) && !lookTargets.size) lookDraft = null;
    regionTargets.delete(region);
    mixTargets.delete(mixDraft);
    if (gradeTargets.delete(grade) && !gradeTargets.size)
      updateGradeDraft(null);
    unfollowBypass();
    observers.delete(observe);
    if (warningSource === frame) {
      warningSource = null;
      reportEditorError("previewFrame", null);
      usePositionWarning.setState({ warning: null });
      useTextWarning.setState({ warning: null });
      pictureBox.publish(null);
    }
    if (pictureTarget === picture) pictureTarget = null;
    delete frame.dataset.standin;
    if (preparingSource === frame) {
      preparingSource = null;
      usePreparing.setState({ copies: null, footagePending: false });
    }
    unwatchStripMetering();
    send("meter", { enabled: false });
    line?.close();
    closing.abort();
    if (active) audioLevels.publish({ l: 0, r: 0, playing: false });
    active = false;
    window.removeEventListener("message", receive);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(closing.signal.reason);
    }
    pending.clear();
  };
  /** Applies a snapshot that differs from this document only in Cutroom's track gains. */
  const mix = async (
    snapshot: TrackGainPreview,
    signal = closing.signal,
    verifyOnly = false,
  ) => {
    if (
      !state.mixSignature ||
      snapshot.signature !== state.mixSignature ||
      snapshot.compositions.some((path) => path !== "index.html")
    )
      return false;
    const reply = await request(
      "track-gains",
      {
        ...snapshot,
        verifyOnly,
        draftClipIds: [
          ...(positionDraft ?? []),
          ...(transformDraft ? [transformDraft] : []),
          ...(keyframeDraft ?? []),
        ].map(({ clipId }) => clipId),
        gradeDraftClipId: usePreviewGrade.getState().draft?.clipId ?? null,
      },
      signal,
    );
    if (reply.mixApplied !== true) return false;
    if (snapshot.clip) {
      if (reply.state.mixSignature !== snapshot.clip.next)
        throw Error("The saved clip was not confirmed.");
      state = { ...state, mixSignature: snapshot.clip.next };
    }
    return true;
  };
  /** Reads the saved timing, for a page that is playing or stopped. */
  const readTiming = async (playing: boolean, signal: AbortSignal) => {
    const shown = Object.values(timingScenes)
      .map((hash) => `&cutroom-scene=${encodeURIComponent(hash)}`)
      .join("");
    const revision = timingRevision
      ? `&cutroom-revision=${encodeURIComponent(timingRevision)}`
      : "";
    const response = await fetch(
      `${frame.src}&cutroom-timing=1${shown}${revision}${playing ? "&cutroom-playing=1" : ""}`,
      { signal },
    );
    if (!response.ok || response.status === 204)
      throw new Error("The saved preview timing is unavailable.");
    return z
      .object({
        version: z.string(),
        timing: PreviewTimingSchema.nullable(),
        /** The served parts of each scene that differs from the page's. */
        scenes: z.record(z.string(), z.string()).optional(),
        // The preview reads the table of resting pictures itself.
        pictures: z.unknown(),
        mix: TrackGainPreviewSchema,
        /** For a playing page: the saved sounds, unless only a fresh one can play them. */
        sounds: PreviewSoundsSchema.shape.sounds.nullish(),
        live: z.boolean(),
      })
      .or(
        z.object({
          caption: z.object({
            name: z.string(),
            hash: z.string(),
            css: z.string(),
            preload: z.string(),
            style: z.string(),
            font: z.string().nullable(),
            layout: z.string().nullable(),
          }),
        }),
      )
      .parse(await response.json());
  };
  /** Takes an edit that changes only scene layouts, keeping playback and its sound. */
  const layout = async (
    snapshot: Pick<TrackGainPreview, "signature" | "layout" | "compositions">,
    signal = closing.signal,
  ) => {
    const shown = state.mixSignature;
    if (
      !snapshot.layout ||
      !shown ||
      snapshot.compositions.some((path) => path !== "index.html")
    )
      return false;
    const applied =
      (
        await request(
          "layout",
          { ...snapshot.layout, shown, mixSignature: snapshot.signature },
          signal,
        )
      ).mixApplied === true;
    if (applied) state = { ...state, mixSignature: snapshot.signature };
    return applied;
  };
  /** The saved source whose sounds this page plays, once it is not the one it loaded. */
  let heard: string | undefined;
  /** The saved source of the page's last update in place. */
  let updated: string | undefined;
  /** The mix of the page's last whole update, while it plays newer sounds than that. */
  let beneath: Pick<PreviewSounds, "version" | "signature"> | undefined;
  let savedSounds: PreviewSounds | null = null;
  let showingScenes: Promise<unknown> = Promise.resolve();
  /** The saved source of the scenes last shown. */
  let laidOut: string | undefined;
  let soundReads = 0;
  /** Counts whole updates in place. Sounds read before one no longer fit the page. */
  let updates = 0;
  return {
    player,
    mix,
    layout,
    /** The saved source whose clips and captions the page has, whatever sounds it took since. */
    get shownSource() {
      return updated ?? saved?.source;
    },
    get heard() {
      return heard ?? saved?.source;
    },
    /** The version and mix of the page's last whole update, while it plays newer sounds. */
    get beneath() {
      return beneath;
    },
    /** The last saved sounds read for this page. */
    get savedSounds() {
      return savedSounds;
    },
    /** Reads the saved sounds this page may take without a compile; null when it may not. */
    async readSounds() {
      const shown = beneath?.signature ?? state.mixSignature;
      if (!timingAllowed || !shown) return null;
      const read = ++soundReads;
      const before = updates;
      const url = new URL(frame.src);
      // Names the page as a mix check does: this asks about it, not for it.
      url.searchParams.set(
        "cutroom-layout",
        url.searchParams.get("document") ?? "",
      );
      url.searchParams.delete("document");
      url.searchParams.set("cutroom-sound-timing", shown);
      const sounds = await fetch(url, { signal: closing.signal })
        .then(async (response) =>
          response.status === 200
            ? PreviewSoundsSchema.parse(await response.json())
            : null,
        )
        .catch((reason) => {
          console.debug("The saved sounds need a fresh document:", reason);
          return null;
        });
      if (before !== updates) return null;
      if (read === soundReads) savedSounds = sounds;
      return sounds;
    },
    /** Shows the saved scenes when the edit changed only those; false when it needs more. */
    async showScenes(version: string | null | undefined, signal: AbortSignal) {
      await showingScenes;
      const shown = state.mixSignature;
      if (!shown) return false;
      const url = new URL(frame.src);
      url.searchParams.set(
        "cutroom-layout",
        url.searchParams.get("document") ?? "",
      );
      url.searchParams.delete("document");
      url.searchParams.set("cutroom-scene-timing", shown);
      const response = await fetch(url, {
        signal: AbortSignal.any([closing.signal, signal]),
      });
      if (response.status !== 200) return false;
      const scenes = PreviewScenesSchema.parse(await response.json());
      if (version && scenes.version !== version) return false;
      signal.throwIfAborted();
      // Once asked, the page shows them even if a newer edit no longer waits for this one.
      const applied = layout({ ...scenes, compositions: ["index.html"] });
      showingScenes = applied.catch(() => {});
      if (!(await applied)) return false;
      laidOut = scenes.version;
      return true;
    },
    /** After stopped scenes show, takes their saved timing so the next edit can stay on this page. */
    async confirmScenes(signal: AbortSignal) {
      if (!timingAllowed || !timingRevision) return;
      const shown = state.mixSignature;
      const snapshot = await readTiming(false, signal);
      if (
        "caption" in snapshot ||
        !snapshot.live ||
        !snapshot.timing ||
        snapshot.version !== laidOut
      )
        return;
      await request(
        "laid-out",
        { timing: snapshot.timing, shown, expectedRevision: timingRevision },
        signal,
      );
      updated = snapshot.version;
    },
    /** Drops a join whose sounds are still loading, as when an Undo comes right after its edit. */
    dropLoadingSounds: () => void send("sounds"),
    /**
     * Tells the page what the shown timeline plays near the playhead, before the edit is saved. It
     * stops what is gone from there at once, and gets what plays instead ready.
     */
    expectSounds,
    /**
     * Plays saved sounds without stopping what plays, and says whether the page took them. A Play
     * sent after this call starts with them. The page still holds those `beneath`, so they need no
     * list.
     */
    async joinSounds(sounds: NonNullable<typeof beneath> | PreviewSounds) {
      const shown = state.mixSignature;
      if (!shown) return false;
      // The edit changed no sound, so the page already plays it.
      if (sounds.signature === shown) {
        heard = sounds.version;
        return true;
      }
      // Read before asking: another call for the same sounds may be answered first.
      const under = beneath ?? {
        version: heard ?? saved?.source ?? "",
        signature: shown,
      };
      const reply = await request("sounds", { ...sounds, shown });
      if (reply.mixApplied !== true) return false;
      beneath = sounds.signature === under.signature ? undefined : under;
      heard = sounds.version;
      state = { ...state, mixSignature: sounds.signature };
      return true;
    },
    /** Whether the footage pipeline draws root videos beneath this document, and which. */
    pipeline: (
      active: boolean,
      drawn: readonly string[],
      native: readonly string[],
    ) => {
      sendShapes();
      const id = send("pipeline", { active, drawn, native });
      // Parking never seeks a playing document, so its clock stays good while it repaints.
      if (state.playing) return;
      frame.setAttribute("data-seek-pending", "");
      followPlayback(id);
    },
    /** When this document will draw the pipeline's footage again, so its videos can load first. */
    handBack: (time: number | null) => void send("hand-back", { time }),
    signal: closing.signal,
    async activate() {
      positionTargets.add(position);
      transformTargets.add(transform);
      keyframeTargets.add(keyframe);
      textTargets.add(words);
      lookTargets.add(look);
      regionTargets.add(region);
      // A region draft outlives saves: a new document takes it before it is shown.
      if (regionDraft.css) region({ ...regionDraft, seek: true });
      gradeTargets.add(grade);
      bypass(useGradeBypass.getState());
      unfollowBypass = useGradeBypass.subscribe(bypass);
      // Keep both documents following the gesture until the new one has painted its latest
      // draft. Promotion runs immediately after this resolves, before another event can edit it.
      let shown: PositionDraft | null;
      let shownTransform: TransformDraft | null;
      let shownKeyframe: KeyframeDraft | null;
      let shownText: TextDraft | null;
      let shownLook: LookDraft | null;
      let shownGrade: GradeDraft | null;
      do {
        shown = positionDraft;
        shownTransform = transformDraft;
        shownKeyframe = keyframeDraft;
        shownText = textDraft;
        shownLook = lookDraft;
        shownGrade = usePreviewGrade.getState().draft;
        if (shown) position(shown);
        if (shownTransform) transform(shownTransform);
        if (shownKeyframe) keyframe(shownKeyframe);
        if (shownText) words(shownText);
        if (shownLook) look(shownLook);
        if (shownGrade) grade(shownGrade);
        await request("paint");
        closing.signal.throwIfAborted();
      } while (
        shown !== positionDraft ||
        shownTransform !== transformDraft ||
        shownKeyframe !== keyframeDraft ||
        shownText !== textDraft ||
        shownLook !== lookDraft ||
        shownGrade !== usePreviewGrade.getState().draft
      );
      // A candidate follows a drag already under way before it can replace the picture.
      let editing: EditPicture | null;
      let hadEdit = false;
      do {
        editing = editPicture();
        if (editing)
          await request("seek", { time: editing.time, edit: editing.frames });
        else if (hadEdit) {
          const { frame, fps } = useTransport.getState();
          await request("seek", { time: frameTime(frame, fps) });
        }
        hadEdit = editing !== null;
        closing.signal.throwIfAborted();
        if (editing !== editPicture())
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          );
      } while (editing !== editPicture());
      unfollowEdit = followEditPicture((picture) => {
        if (!picture) send("cancel-edit");
        edit.push(picture);
      });
      active = true;
      showDiagnostics();
    },
    /** Selection belongs to the shown document, including a retained picture after a superseded handoff. */
    present() {
      if (closing.signal.aborted) return;
      preparingSource = frame;
      publishPreparation();
      if (warningSource !== frame)
        reportEditorError("previewFrame", frameError);
      warningSource = frame;
      pictureTarget = picture;
      captionFrame();
      observers.add(observe);
      observe(observedClip);
      if (
        opening?.scope.projectId === mixScope.projectId &&
        opening.scope.composition === mixScope.composition
      ) {
        const { place, pick } = opening;
        opening = null;
        // Without an answer the scene is open with nothing picked, as from the timeline.
        void request("part-at", place).then(
          ({ part }) => part && pick(part),
          () => {},
        );
      }
      unwatchStripMetering();
      unwatchStripMetering = audioLevels.watchStripMetering((strips) =>
        send("meter", { enabled: true, strips }),
      );
    },
    get state() {
      return state;
    },
    resize() {
      if (!state.adjustment) return;
      const bounds = frame.getBoundingClientRect();
      const scale = Math.min(
        bounds.width / frame.clientWidth / frame.currentCSSZoom,
        bounds.height / frame.clientHeight / frame.currentCSSZoom,
        1,
      );
      if (scale > 0) send("display-scale", { scale });
    },
    inspect: async () => (await request("inspect")).state,
    /** The time playing now, from the last clock reading and the instant it was taken. */
    playingTime() {
      const now = performance.timeOrigin + performance.now();
      if (
        !clock ||
        !state.playing ||
        buffering ||
        now - clock.at >= CLOCK_GAP_MS
      )
        return null;
      return clock.time + (now - clock.at) / 1000;
    },
    checkRampAudio: async () => void (await request("check-ramp")),
    async waitForAudio() {
      const response = await fetch(`${frame.src}&cutroom-audio-ready=1`, {
        signal: closing.signal,
      });
      return (
        response.ok &&
        z.object({ ready: z.boolean() }).parse(await response.json()).ready
      );
    },
    /** A paused seek replies after the actual picture has painted. */
    async seekPainted(time: number) {
      const { state } = await request("seek", { time, handoff: true });
      return footagePending || state.playing ? null : state.time;
    },
    /** Starts at page time `at` on the preview's own timer, away from this page's main thread.
     * Returns its first playing time and the page time it was read. */
    async startForHandoff(signal: AbortSignal, at: number) {
      // Give only a replacement time to prove its first playing picture.
      const timeout = AbortSignal.timeout(
        2_500 + Math.max(0, at - performance.timeOrigin - performance.now()),
      );
      const startup = AbortSignal.any([signal, timeout]);
      let reply: Reply;
      try {
        reply = await request(
          "play",
          { handoff: true, at },
          startup,
          followPlayback,
        );
      } catch (reason) {
        if (timeout.aborted && !signal.aborted)
          throw new Error(
            "The replacement preview did not confirm playback in time.",
          );
        throw reason;
      }
      if (reply.at === undefined)
        throw new Error("The replacement preview did not say when it started.");
      return { time: reply.state.time, at: reply.at };
    },
    /** Moves on by `seconds`, or falls back, without a seek, and returns where that leaves the clock. */
    async nudge(seconds: number, signal: AbortSignal) {
      const { state, at } = await request("nudge", { seconds }, signal);
      if (at === undefined)
        throw new Error("The replacement preview did not say where it plays.");
      return { time: state.time, at };
    },
    /** Fades this preview's sound in or out at page time `at`. */
    fadeSound: async (level: 0 | 1, at: number, signal?: AbortSignal) =>
      void (await request(
        "fade",
        { level, at, muted: useTransport.getState().muted },
        signal,
      )),
    painted: async () => void (await request("paint")),
    /** Resolves once sound playing at this document's time is no longer seeking. */
    settleAudio: async (signal: AbortSignal) =>
      void (await request("settle-audio", {}, signal)),
    get hasTimingHint() {
      return Boolean(timingRevision);
    },
    showFootage(next: FootagePicture | null) {
      const previous = picture.footage;
      if (!next && !previous) return;
      if (
        previous &&
        next &&
        previous.frame >= 0 &&
        next.frame >= 0 &&
        previous.reserved === next.reserved &&
        previous.layers.length === next.layers.length &&
        previous.layers.every(
          ({ clipId, placed }, i) =>
            next.layers[i]?.clipId === clipId &&
            sameValue(next.layers[i]?.placed, placed),
        ) &&
        (previous.frame === next.frame ||
          useTransport.getState().state.kind === "playing")
      ) {
        previous.frame = next.frame;
        return;
      }
      picture.footage = next;
      if (pictureTarget !== picture) return;
      for (const listener of pictureListeners) listener();
      if (next) publishFootage();
      else {
        pictureBox.publish(null);
        observe(observedClip);
      }
    },
    get saved() {
      return saved;
    },
    get linked() {
      return timingAllowed && linked ? saved : undefined;
    },
    get placementMix() {
      return placement ? state.mixSignature : undefined;
    },
    async authorizeTiming() {
      const response = await fetch(
        `${frame.src}&cutroom-status=1&cutroom-layout=1`,
        {
          signal: closing.signal,
        },
      );
      if (response.ok) {
        const status = z
          .object({
            allowed: z.boolean(),
            revision: PreviewRevisionSchema.optional(),
            linked: z.boolean().optional(),
            placement: z.boolean().optional(),
          })
          .parse(await response.json());
        timingAllowed = !!timingRevision && status.allowed;
        saved = status.revision;
        linked = !!status.linked;
        placement = !!status.placement;
      }
    },
    get timingAllowed() {
      return timingAllowed;
    },
    /** Shows a saved edit's caption lines over the page's own; none shows the page's own again. */
    showCaptionLines: (lines: readonly ShownCaptionLine[]) =>
      void send("caption-lines", { lines }),
    async updateTiming(
      /**
       * The stopped playhead, read as the page starts the update: it can move while that is
       * prepared. Null for a playing page, which plays on.
       */
      time: (() => number) | null,
      signal: AbortSignal,
      latest: () => boolean,
      /** Waits for edits on their way; true when there were any. */
      landed: () => Promise<boolean>,
      /** Called as the page starts the update; from then on it runs to its end. */
      started: () => void,
    ) {
      if (!timingAllowed || !timingRevision)
        throw new Error("The preview has no timing revision.");
      if (beneath)
        throw new Error("Only this page's sound has the last saved edit.");
      const savedDraft = captionDraft.pending ? null : captionDraft;
      let snapshot = await readTiming(time === null, signal);
      // A snapshot read while an edit or Undo was on its way may predate it.
      while (await landed()) snapshot = await readTiming(time === null, signal);
      signal.throwIfAborted();
      if (!latest()) return false;
      if (time === null && ("caption" in snapshot || !snapshot.sounds))
        throw new Error("A playing preview cannot take this edit.");
      if ("caption" in snapshot) {
        const { preload, ...caption } = snapshot.caption;
        // A font load can outlive its edit. Keep it separate from the write.
        await request("caption-font", { name: caption.name, preload }, signal);
        if (!latest()) return false;
        const reply = await request(
          "timing",
          {
            caption,
            keepCaptionDraft: savedDraft !== captionDraft,
            expectedRevision: timingRevision,
            time: time && time(),
          },
          signal,
          started,
        );
        if (reply.timingScenes?.[caption.name] !== caption.hash)
          throw new Error("The preview did not accept the caption style.");
        captionFrame();
        return true;
      }
      if (!snapshot.live) timingAllowed = false;
      // A fader change needs no seek or repaint.
      if (snapshot.mix.signature === state.mixSignature) {
        if (await mix(snapshot.mix, signal)) return true;
        throw new Error("The preview did not accept the track gains.");
      }
      // Availability of the new snapshot does not change approval of this loaded document.
      if (!snapshot.live || !snapshot.timing)
        throw new Error("This preview requires a reload.");
      const reply = await request(
        "timing",
        {
          timing: snapshot.timing,
          scenes: snapshot.scenes,
          keepCaptionDraft: savedDraft !== captionDraft,
          pictures: snapshot.pictures,
          mixSignature: snapshot.mix.signature,
          gains: snapshot.mix.gains,
          expectedRevision: timingRevision,
          time: time && time(),
          sounds: snapshot.sounds,
        },
        signal,
        started,
      );
      signal.throwIfAborted();
      if (reply.timingRevision !== snapshot.timing.revision)
        throw new Error(
          "The preview did not acknowledge the saved timing revision.",
        );
      heard = snapshot.version;
      updates += 1;
      savedSounds = null;
      captionFrame();
      updated = snapshot.version;
      return true;
    },
    dispose,
  };
}
