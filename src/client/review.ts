import { z } from "zod";
import { EDIT_HISTORY_HEADER, TimelineSchema } from "../shared/timeline/schema";
import { frameTime } from "../shared/timeline/time";
import { AnnotationSchema } from "../shared/project";
import type { EditorReviewDraft } from "../shared/editor";
import type { ReviewItem, ReviewStatus } from "../shared/review";
import { ApiError, api, json } from "./api";
import { strokePath } from "./edit/notes";
import {
  queueNoteChange,
  trackNoteCapture,
  unobservedNoteHistory,
} from "./edit/noteStore";

/** Completed notes and agent questions wait on the owner in Review's To review group. */
export const toReviewStatuses: readonly ReviewStatus[] = ["blocked", "done"];

/** Notes are numbered in the owner's order, the same in Review, on the ruler, and on the picture. */
export const noteNumbers = (items: readonly ReviewItem[]) =>
  new Map(items.map((item, index) => [item.id, index + 1]));

/** The server's render of the frame a note marks, without the marks. */
export function frameCaptureUrl(
  projectId: string,
  {
    time,
    compositionPath,
  }: Pick<EditorReviewDraft, "time" | "compositionPath">,
) {
  const params = new URLSearchParams({
    t: String(time),
    format: "png",
    output: "source",
  });
  return `/api/projects/${encodeURIComponent(projectId)}/thumbnail/${encodeURIComponent(compositionPath)}?${params}`;
}

const compositionTiming = z.object({
  timeline: TimelineSchema.pick({ fps: true, duration: true }),
});

/** Render the current composition at the saved timestamp without opening it in the editor. */
export async function readCurrentReviewFrame(
  projectId: string,
  item: Pick<ReviewItem, "compositionPath" | "time">,
  signal: AbortSignal,
) {
  const { timeline } = await api(
    `/projects/${encodeURIComponent(projectId)}/timeline?composition=${encodeURIComponent(item.compositionPath)}`,
    compositionTiming,
    { signal, cache: "no-store" },
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404)
      throw new Error(`${item.compositionPath} is missing.`);
    throw error;
  });
  if (item.time >= frameTime(timeline.duration, timeline.fps))
    throw new Error(
      "The saved timestamp is beyond the end of the composition.",
    );
  return readReviewFrame(projectId, item, signal);
}

async function readReviewFrame(
  projectId: string,
  frame: Pick<EditorReviewDraft, "time" | "compositionPath">,
  signal: AbortSignal,
) {
  const response = await fetch(frameCaptureUrl(projectId, frame), { signal });
  if (response.ok) return response.blob();
  const failure = z
    .object({ error: z.string() })
    .safeParse(await response.json().catch(() => null));
  throw new Error(
    failure.success
      ? failure.data.error
      : `Frame capture failed (${response.status}).`,
  );
}

/** Post in commit order; frame rendering must never hold a note or the next save. */
export async function saveReviewNote(
  projectId: string,
  draft: EditorReviewDraft,
  body: string,
  signal: AbortSignal,
) {
  const tokens = getComputedStyle(document.documentElement);
  const pencil = tokens.getPropertyValue("--human").trim();
  const saved = queueNoteChange(projectId, () =>
    api(
      `/projects/${projectId}/annotations`,
      AnnotationSchema,
      json("POST", {
        id: draft.id,
        kind: draft.strokes.length ? "drawing" : "comment",
        body,
        time: draft.time,
        endTime: draft.endTime,
        compositionPath: draft.compositionPath,
        elementId: draft.elementIds[0],
        point: draft.point,
        strokes: draft.strokes.map((points) => ({ points, color: pencil })),
      }),
      (headers) => {
        const entryId = headers.get(EDIT_HISTORY_HEADER);
        if (entryId) unobservedNoteHistory.set(projectId, entryId);
      },
    ),
  );
  const capture = trackNoteCapture(
    projectId,
    saved.then(async ({ id }) => {
      const { framePath, captureError } = await captureReviewFrame(
        projectId,
        draft,
        signal,
      );
      if (!framePath) return captureError;
      try {
        await api(
          `/projects/${projectId}/review/${id}/frame`,
          z.object({ ok: z.literal(true) }),
          { ...json("PUT", { framePath }), signal },
        );
        return "";
      } catch (error) {
        if (signal.aborted) return "";
        return error instanceof Error ? error.message : String(error);
      }
    }),
  );
  const { id } = await saved;
  return { id, capture };
}

async function captureReviewFrame(
  projectId: string,
  draft: EditorReviewDraft,
  signal: AbortSignal,
) {
  // Marks are the human's yellow pencil on a dark casing, read from the tokens.
  const tokens = getComputedStyle(document.documentElement);
  const pencil = tokens.getPropertyValue("--human").trim();
  let framePath: string | undefined;
  let captureError = "";
  let image: ImageBitmap | undefined;
  try {
    image = await createImageBitmap(
      await readReviewFrame(projectId, draft, signal),
    );
    signal.throwIfAborted();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const paint = canvas.getContext("2d");
    if (!paint) throw new Error("The browser could not draw the frame.");
    paint.drawImage(image, 0, 0);
    const width = Math.max(3, image.width / 400);
    paint.lineCap = "round";
    paint.lineJoin = "round";
    for (const [style, lineWidth] of [
      [tokens.getPropertyValue("--pencil-casing").trim(), (width * 7) / 3],
      [pencil, width],
    ] as const) {
      paint.strokeStyle = style;
      paint.lineWidth = lineWidth;
      for (const points of draft.strokes)
        paint.stroke(new Path2D(strokePath(points, image.width, image.height)));
    }
    const saved = await api(
      `/projects/${projectId}/attachments`,
      z.object({ path: z.string() }),
      { ...json("POST", { image: canvas.toDataURL("image/png") }), signal },
    );
    framePath = saved.path;
  } catch (error) {
    if (!signal.aborted)
      captureError = error instanceof Error ? error.message : String(error);
  } finally {
    image?.close();
  }
  return { framePath, captureError };
}
