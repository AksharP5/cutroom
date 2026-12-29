import { keepBackground, removeBackground } from "./inspector/BackgroundRow";
import type { Clip } from "../../shared/timeline/schema";
import { openContextMenu } from "../components/ContextMenu";
import { showToast, useWorkspace } from "../workspace";
import { z } from "zod";
import { CommandSchema } from "../../shared/timeline/schema";
import { clipName } from "../../shared/timeline/labels";
import { canBecomeLook, layerToLook } from "../../shared/timeline/look";
import { ApiError, api, json } from "../api";
import { freezeAt } from "./keys";
import { beatsIn } from "../../shared/timeline/beats";
import { editBeats, useBeats } from "./beats";
import { clipMenuItems } from "./clipMenu";
import { copyGrade, hasCopiedGrade, pasteGrade } from "./copyGrade";
import {
  editTimeline,
  clipboardKind,
  stillOpen,
  useTimeline,
} from "./timeline";
import { copiedStyle, copyStyle, pasteStyle } from "./copyStyle";
import { addClipVersion } from "./versions";
import { useTransport } from "./transport";
import { silenceUnderRecording } from "../../shared/timeline/sync";
import { previewMediaPath } from "../../shared/media";

const PlanSchema = z.object({
  label: z.string(),
  commands: z.array(CommandSchema),
  notice: z.string().optional(),
  /** The revision the plan was measured on; its moves are relative to it. */
  revision: z.string().optional(),
  /** The files a sync by sound lined up: the camera's, and every other. */
  camera: z.string().optional(),
  synced: z.array(z.object({ src: z.string() })).optional(),
});

const measure = (
  projectId: string,
  composition: string,
  kind: string,
  request: object,
) =>
  api(
    `/projects/${encodeURIComponent(projectId)}/audio/${kind}?composition=${encodeURIComponent(composition)}`,
    PlanSchema,
    json("POST", request),
  );

/**
 * One plan for every bed, such as the pieces of a music track. A bed that cannot make room, as
 * one no voice plays over, stays as it is and the notice says why; it fails only when none can.
 */
async function measureBeds(
  projectId: string,
  composition: string,
  kind: "duck" | "carve",
  beds: readonly Clip[],
  voices: readonly Clip[],
) {
  const plans: z.infer<typeof PlanSchema>[] = [];
  const refusals: ApiError[] = [];
  for (const bed of beds) {
    try {
      plans.push(
        await measure(projectId, composition, kind, {
          bed: bed.id,
          ...(voices.length && {
            voices: voices.map(({ id }) => id),
          }),
        }),
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      refusals.push(error);
    }
  }
  const [first] = plans;
  if (!first) throw refusals[0]!;
  const notices = new Set([
    ...plans.flatMap(({ notice }) => notice ?? []),
    ...refusals.map(({ message }) => message),
  ]);
  return {
    label:
      plans.length > 1
        ? `${kind === "duck" ? "Duck" : "Carve"} ${plans.length} clips under the voice`
        : first.label,
    commands: plans.flatMap(({ commands }) => commands),
    ...(notices.size && { notice: [...notices].join(" ") }),
  };
}

/**
 * Applies the commands of a mix edit measured on the server, where the media is, as one undo
 * step, like any edit. `working` shows until then; a refusal says why.
 */
async function applyPlan(
  projectId: string,
  composition: string,
  measured: () => Promise<z.infer<typeof PlanSchema>>,
  working: string,
) {
  const dismiss = showToast(working, null, { tone: "info" });
  try {
    const plan = await measured();
    if (!stillOpen(composition)) {
      dismiss();
      return;
    }
    if (
      plan.revision &&
      plan.revision !== useTimeline.getState().view?.revision
    ) {
      dismiss();
      showToast("The timeline changed while it was measured. Try again.");
      return;
    }
    // Several commands read as the plan's name, with each one in its details. One command says
    // what it did, such as the gain it set.
    const applied = await editTimeline(
      projectId,
      plan.commands.length > 1 ? { name: plan.label } : plan.label,
      () => plan.commands,
    );
    dismiss();
    if (!applied || !plan.notice) return;
    const dismissNotice = showToast(
      plan.notice,
      muteCamera(projectId, composition, plan, () => dismissNotice()),
      { tone: "info" },
    );
  } catch (error) {
    dismiss();
    showToast(error instanceof Error ? error.message : String(error));
  }
}

const bedNames = (beds: readonly Clip[]) =>
  beds.length > 1 ? `${beds.length} clips` : clipName(beds[0]!);

/** Offers to silence the camera once a separate recording of the take is synced to it. */
function muteCamera(
  projectId: string,
  composition: string,
  { camera, synced }: z.infer<typeof PlanSchema>,
  onRun: () => void,
) {
  const { view } = useTimeline.getState();
  if (view?.composition !== composition || !camera || !synced) return null;
  const files = [camera, ...synced.map(({ src }) => src)];
  if (!silenceUnderRecording(view.timeline, files).length) return null;
  const label = "Mute camera sound";
  return {
    label,
    run: () => {
      onRun();
      if (useTimeline.getState().view?.composition !== view.composition) return;
      void editTimeline(projectId, { name: label }, (current) => {
        const commands = silenceUnderRecording(current, files);
        if (!commands.length)
          showToast(
            "Camera sound unchanged. Check the linked recording.",
            null,
            {
              tone: "info",
            },
          );
        return commands;
      });
    },
  };
}

/** The Media row listing a clip's file, when the panel shows it. */
function mediaRow(composition: string, clip: Clip | undefined) {
  const path =
    clip?.src &&
    previewMediaPath(
      composition,
      clip.src,
      useWorkspace.getState().fileChanges,
    );
  const row = path
    ? document.querySelector<HTMLElement>(
        `.media-row[data-path="${CSS.escape(path)}"]`,
      )
    : null;
  return row?.checkVisibility() ? row : null;
}

/**
 * Opens the clip menu for the selection as it stands. `clicked` is the clip a right-click landed
 * on, already selected; without one, as from the menu key, the first selected clip stands in.
 */
export function openClipMenu(
  event: Parameters<typeof openContextMenu>[0],
  projectId: string,
  anchor: Parameters<typeof openContextMenu>[3],
  clicked?: Clip,
) {
  const { view, selection, keyframeRows } = useTimeline.getState();
  if (!view) return;
  // The menu acts on the whole clip, so a part of it is let go.
  const { part, ...clips } = selection;
  if (part) useTimeline.setState({ selection: clips });
  const { gap } = selection;
  const row = mediaRow(
    view.composition,
    clicked ?? view.timeline.clips.find((clip) => selection.ids.has(clip.id)),
  );
  openContextMenu(
    event,
    "Clip",
    clipMenuItems({
      gap: gap && {
        close: () =>
          void editTimeline(
            projectId,
            "Close gap",
            () => [{ type: "closeGap", track: gap.track, at: gap.from }],
            view.timeline,
          ),
        closeAll: () =>
          void editTimeline(
            projectId,
            "Close all gaps",
            () => [{ type: "closeGaps" }],
            view.timeline,
          ),
      },
      timeline: view.timeline,
      size: view.size,
      selection: selection.ids,
      frame: useTransport.getState().frame,
      clipboard: clipboardKind(projectId),
      copiedStyle: copiedStyle(projectId),
      inspector: useWorkspace.getState().inspector,
      onReveal: row && (() => row.focus()),
      onInspector: () =>
        useWorkspace.setState(({ inspector }) => ({ inspector: !inspector })),
      onCopyStyle: (clip) => copyStyle(projectId, clip),
      onPasteStyle: (clips) =>
        pasteStyle(
          projectId,
          clips.map((clip) => clip.id),
        ),
      copiedGrade: hasCopiedGrade(projectId),
      onCopyGrade: (clip) => copyGrade(projectId, clip),
      onPasteGrade: (clips) =>
        pasteGrade(
          projectId,
          clips.map((clip) => clip.id),
        ),
      onMakeLook: (layer) =>
        void editTimeline(
          projectId,
          `Make the look from ${clipName(layer)}`,
          (timeline) => {
            const current = timeline.clips.find(({ id }) => id === layer.id);
            return current && canBecomeLook(timeline, current)
              ? layerToLook(timeline, current)
              : [];
          },
        ),
      clicked,
      keyframeRows,
      onAddVersion: addClipVersion,
      onBackground: (clips, remove) =>
        void (remove ? removeBackground : keepBackground)(projectId, clips),
      onFreeze: (clip, at) =>
        void editTimeline(projectId, "Freeze frame", () => [
          freezeAt(clip, at),
        ]),
      onDuck: (beds, voices) =>
        void applyPlan(
          projectId,
          view.composition,
          () => measureBeds(projectId, view.composition, "duck", beds, voices),
          `Ducking ${bedNames(beds)}…`,
        ),
      onCarve: (beds, voices) =>
        void applyPlan(
          projectId,
          view.composition,
          () => measureBeds(projectId, view.composition, "carve", beds, voices),
          `Carving ${bedNames(beds)}…`,
        ),
      beats: beatsIn(
        useBeats.getState().files,
        view.composition,
        view.timeline.fps,
      ),
      onBeats: (clip, edit) =>
        void editBeats(projectId, view.composition, clip, edit),
      onSync: (clips) =>
        void applyPlan(
          projectId,
          view.composition,
          () =>
            measure(projectId, view.composition, "sync", {
              clipIds: clips.map((clip) => clip.id),
            }),
          "Syncing by sound…",
        ),
      onNormalize: (clips, mode) =>
        void applyPlan(
          projectId,
          view.composition,
          () =>
            measure(projectId, view.composition, "loudness", {
              clipIds: clips.map((clip) => clip.id),
              mode,
            }),
          "Measuring loudness…",
        ),
    }),
    anchor,
  );
}
