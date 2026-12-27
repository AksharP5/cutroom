import type { HyperframeLintFinding } from "@hyperframes/core/lint";
import { handEditsText } from "../../shared/captions";
import type { Project } from "../../shared/project";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import { readSource } from "../projects/store";
import type { ProjectStore } from "../projects/store";
import { readTimeline } from "../timeline/read";
import { transcriptCaptions } from "./project";

/** A warning for each transcript whose captions differ from what its timeline plays. */
export async function lintCaptions(
  store: ProjectStore,
  project: Project,
  file: string,
): Promise<HyperframeLintFinding[]> {
  const { transcripts, timelines } = await store.document(project);
  const own = transcripts.filter(({ sourceFile }) => sourceFile === file);
  if (!own.length) return [];
  const { content } = await readSource(project, file);
  if (!content.includes("data-track-kind")) return [];
  const { parsed } = await readTimeline(
    project,
    file,
    content,
    timelines[file] ?? emptyTimelineSettings(),
  );
  const { clips, tracks } = parsed.timeline;
  const findings: HyperframeLintFinding[] = [];
  for (const transcript of own) {
    const captions = await transcriptCaptions(project, transcript, parsed);
    if (!captions?.stale) continue;
    const at = clips.find(({ id }) => id === captions.clipId)?.track;
    // Captions on a track kept from following edits are meant to stay as they are.
    if (tracks.some((t) => t.index === at && (t.locked || !t.syncLock)))
      continue;
    const { handEdits } = captions;
    findings.push({
      code: "captions_out_of_date",
      severity: "warning",
      file,
      elementId: captions.clipId,
      message: `The captions for ${transcript.mediaPath} don't match the words the timeline plays or its picture size.`,
      fixHint: `Choose Update captions in Script or Export, or call captions_edit with action generate and transcriptId ${transcript.id}${handEdits.length ? ` and replaceHandEdits true, which replaces their ${handEditsText(handEdits)}` : ""}.`,
    });
  }
  return findings;
}
