import type { Timeline } from "../../shared/timeline/schema";
import { sceneLayers } from "./captionExport";
import { planDirectExport } from "./directPlan";
import { useFreezeExportSources } from "./freezeSources";
import { pinnedLibraries } from "./jobs";
import { dropSilentVersions } from "./silentVersions";

/** The frames of an MP4 export the browser has to draw, counted by the planner's reason. */
async function browserFrames(
  html: string,
  { fps, clips, duration }: Timeline,
  projectDir: string,
) {
  const source = dropSilentVersions(useFreezeExportSources(html));
  const [libraries, scenes] = await Promise.all([
    pinnedLibraries(source, projectDir, undefined),
    sceneLayers(source, projectDir, undefined),
  ]);
  const plan = planDirectExport(
    source,
    fps,
    null,
    libraries,
    scenes.refusals,
    new Map(
      clips.flatMap(({ id, sceneSteps }) =>
        sceneSteps ? [[id, sceneSteps] as const] : [],
      ),
    ),
  );
  if ("reason" in plan) return new Map([[plan.reason, duration]]);
  const frames = new Map<string, number>();
  for (const segment of plan.segments)
    if (segment.kind === "capture")
      frames.set(
        segment.reason,
        (frames.get(segment.reason) ?? 0) + segment.end - segment.start,
      );
  return frames;
}

const sum = (frames: ReadonlyMap<string, number>) =>
  [...frames.values()].reduce((total, count) => total + count, 0);

/** Fewer added seconds than this cost an export too little to mention. */
const NOTICE_SECONDS = 5;

/** What to tell an agent whose edit makes an MP4 export draw many more frames in the browser. */
export async function slowExportNotice(
  before: { html: string; timeline: Timeline },
  after: { html: string; timeline: Timeline },
  projectDir: string,
) {
  const [was, is] = await Promise.all(
    [before, after].map(({ html, timeline }) =>
      browserFrames(html, timeline, projectDir),
    ),
  );
  const { fps, duration } = after.timeline;
  const added = sum(is!) - sum(was!);
  if (added * fps.den < NOTICE_SECONDS * fps.num) return;
  const [reason] = [...is!].toSorted(
    ([a, x], [b, y]) => y - (was!.get(b) ?? 0) - (x - (was!.get(a) ?? 0)),
  )[0]!;
  return `This makes an MP4 export much slower: the browser now has to draw ${sum(is!)} of its ${duration} frames, ${added} more than before. Reason: ${reason}.`;
}
