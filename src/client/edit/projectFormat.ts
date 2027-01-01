import {
  FormatPreviewSchema,
  rateLabel,
  sameRate,
} from "../../shared/projectFormat";
import type { ProjectFormat } from "../../shared/projectFormat";
import { isTimelinePath } from "../../shared/sourcePaths";
import {
  TAB_ORIGIN_HEADER,
  TimelineViewSchema,
} from "../../shared/timeline/schema";
import type { TimelineView } from "../../shared/timeline/schema";
import { api, json, tabOrigin } from "../api";
import type { MediaFormat } from "../timeline/mediaDrag";
import { showToast } from "../workspace";
import {
  editCompositionSource,
  revisionAfterMarks,
  useTimeline,
} from "./timeline";

export function previewFormat(
  projectId: string,
  { composition, revision }: TimelineView,
  format: ProjectFormat,
  signal?: AbortSignal,
) {
  return api(
    `/projects/${encodeURIComponent(projectId)}/format-preview`,
    FormatPreviewSchema,
    {
      ...json("POST", { composition, expectedRevision: revision, format }),
      signal,
    },
  );
}

export async function changeFormat(
  projectId: string,
  { composition, revision }: TimelineView,
  format: ProjectFormat | MediaFormat,
) {
  const view = await editCompositionSource(projectId, composition, () =>
    api(
      `/projects/${encodeURIComponent(projectId)}/commands`,
      TimelineViewSchema,
      {
        ...json("POST", {
          composition,
          expectedRevision:
            "matchSourceVersion" in format
              ? revisionAfterMarks(revision)
              : revision,
          commands: [{ type: "setFormat", ...format }],
        }),
        headers: { [TAB_ORIGIN_HEADER]: tabOrigin },
      },
    ),
  );
  if (view.notices?.length)
    showToast(view.notices.join(" "), undefined, { tone: "info" });
  return view;
}

/** What to run once a first video lands on an empty timeline: the offer to match it. */
export function matchOffer(
  projectId: string,
  before: TimelineView | null,
  format: MediaFormat | undefined,
) {
  if (
    !format ||
    !before ||
    !isTimelinePath(before.composition) ||
    before.timeline.clips.length > 0
  )
    return;
  return (saved: TimelineView) => offerMediaFormat(projectId, saved, format);
}

function offerMediaFormat(
  projectId: string,
  view: TimelineView,
  format: MediaFormat,
) {
  const { size, timeline } = view;
  if (
    size?.width === format.width &&
    size.height === format.height &&
    sameRate(timeline.fps, format.fps)
  )
    return;
  const current = useTimeline.getState();
  if (
    current.projectId !== projectId ||
    current.view?.revision !== view.revision
  )
    return;
  const dismiss = showToast(
    `Match video format? ${format.width} × ${format.height} · ${rateLabel(format.fps)} fps`,
    {
      label: "Match",
      run: () => {
        dismiss();
        void changeFormat(projectId, view, format).catch((error: unknown) =>
          showToast(error instanceof Error ? error.message : String(error)),
        );
      },
    },
    { tone: "info" },
  );
}
