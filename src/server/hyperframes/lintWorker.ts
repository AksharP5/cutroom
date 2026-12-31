import { readFileSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { resolvePreviewCompositionSrc } from "@hyperframes/core/compiler";
import { lintHyperframeHtml, lintProject } from "@hyperframes/core/lint";
import { readTextFile } from "@hyperframes/parsers/asset-resolution";
import { setMediaHeaderReader } from "@hyperframes/parsers/ff-binaries";
import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import {
  PROJECT_DOCUMENT_PATH,
  ProjectDocumentSchema,
} from "../../shared/project";
import { isTimelinePath } from "../../shared/sourcePaths";
import { ADJUSTMENT_ATTRIBUTE } from "../../shared/timeline/regionStyle";
import { emptyTimelineSettings } from "../../shared/timeline/schema";
import { readCaptions } from "../captions/captions";
import { parseComposition } from "../timeline/composition";
import { lintEdit } from "./editLint";
import { lintRootTimeline } from "./rootTimelineLint";

export type LintTask =
  | { task: "project"; args: Parameters<typeof lintProject> }
  | { task: "html"; args: Parameters<typeof lintHyperframeHtml> };
export type LintRequest = LintTask & { id: number };
/** The server's own read of a media file, which this thread asks for instead of running ffprobe. */
export type MediaQuestion = { media: string };
/** `json` is absent when the file cannot be read. */
export type MediaAnswer = { media: string; json?: string };

/** HyperFrames code-authoring lints that are expected on a root timeline or captions Cutroom writes. */
const MANAGED_AUTHORING_LINTS: ReadonlySet<string> = new Set([
  "composition_file_too_large",
  "timeline_track_too_dense",
  "missing_timeline_registry",
  "nested_structure_needs_subcomposition",
]);

/** Ids of Cutroom's adjustment layers, whose grade applies to the tracks beneath them. */
function adjustmentIds(html: string) {
  const ids = new Set<string>();
  const visit = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    for (const node of parent.childNodes) {
      if (!defaultTreeAdapter.isElementNode(node)) continue;
      const id = node.attrs.find(({ name }) => name === "id")?.value;
      if (id && node.attrs.some(({ name }) => name === ADJUSTMENT_ATTRIBUTE))
        ids.add(id);
      visit(node);
    }
  };
  visit(parse(html));
  return ids;
}

/**
 * The element ids of each transition's two clips, earlier first: on one track, the later starting
 * where the earlier ends. Their media runs across the transition, so their sound overlaps there.
 */
function transitionPairs(html: string) {
  const pairs = new Set<string>();
  try {
    const { timeline, elements } = parseComposition(
      html,
      emptyTimelineSettings(),
    );
    const ids = (clips: typeof timeline.clips) =>
      clips.map(({ id }) => elements.get(id)?.attrs.id);
    for (const earlier of timeline.clips) {
      if (!earlier.transitionOut) continue;
      const later = timeline.clips.find(
        (clip) =>
          clip.transitionIn &&
          clip.track === earlier.track &&
          clip.start === earlier.start + earlier.duration,
      );
      const [from, to] = later ? ids([earlier, later]) : [];
      if (from && to) pairs.add(`${from} ${to}`);
    }
  } catch {
    // HyperFrames reports structural errors; unreadable markup keeps every finding.
  }
  return pairs;
}

function generatedCaptions(html: string) {
  try {
    return readCaptions(html) !== null;
  } catch {
    // A captions file changed past reading is the author's now, and keeps every finding.
    return false;
  }
}

/** A timeline's tracks and its files' roles and head boxes, which cutroom.json holds. */
function timelineSettings(dir: string | undefined, file: string) {
  if (dir === undefined) return emptyTimelineSettings();
  try {
    return (
      ProjectDocumentSchema.parse(
        JSON.parse(readFileSync(join(dir, PROJECT_DOCUMENT_PATH), "utf8")),
      ).timelines[file] ?? emptyTimelineSettings()
    );
  } catch {
    // Without a readable cutroom.json the timeline has default tracks and no roles.
    return emptyTimelineSettings();
  }
}

async function applyCutroomPolicy(
  result: Awaited<ReturnType<typeof lintHyperframeHtml>>,
  html: string,
  file: string,
  dir: string | undefined,
  checkMedia = false,
) {
  let errorsDelta = 0;
  let warningsDelta = 0;
  const uncount = ({ severity }: (typeof result.findings)[number]) => {
    if (severity === "error") {
      result.errorCount = Math.max(0, result.errorCount - 1);
      errorsDelta--;
    } else if (severity === "warning") {
      result.warningCount = Math.max(0, result.warningCount - 1);
      warningsDelta--;
    }
  };
  const timeline = isTimelinePath(file);
  if (timeline || generatedCaptions(html))
    for (const finding of result.findings) {
      if (
        !MANAGED_AUTHORING_LINTS.has(finding.code) ||
        finding.severity === "info"
      )
        continue;
      uncount(finding);
      finding.severity = "info";
      result.infoCount++;
    }
  if (timeline) {
    // HyperFrames grades only media, but Cutroom draws an adjustment layer's grade itself.
    let adjustments: Set<string> | undefined;
    result.findings = result.findings.filter((finding) => {
      if (finding.code !== "color_grading_non_media" || !finding.elementId)
        return true;
      adjustments ??= adjustmentIds(html);
      if (!adjustments.has(finding.elementId)) return true;
      uncount(finding);
      return false;
    });
    // A transition's clips play together on purpose: their sound crossfades.
    let transitions: Set<string> | undefined;
    result.findings = result.findings.filter((finding) => {
      if (
        finding.code !== "duplicate_audio_track" ||
        !finding.elementId ||
        !finding.relatedElementId
      )
        return true;
      transitions ??= transitionPairs(html);
      if (!transitions.has(`${finding.elementId} ${finding.relatedElementId}`))
        return true;
      uncount(finding);
      return false;
    });
    const warnings = await lintEdit(
      html,
      file,
      timelineSettings(dir, file),
      checkMedia ? dir : undefined,
    );
    result.findings.push(...warnings);
    result.warningCount += warnings.length;
    warningsDelta += warnings.length;
  }
  const notes = lintRootTimeline(html, file);
  result.findings.push(...notes);
  for (const note of notes) {
    if (note.severity === "warning") {
      result.warningCount++;
      warningsDelta++;
    } else result.infoCount++;
  }
  return { errorsDelta, warningsDelta };
}

async function lintTimelineProject(...args: Parameters<typeof lintProject>) {
  const [dir, entry, host, options] = args;
  // Scenes open as in preview and export: from the project root, then beside the scene naming them.
  const project = await lintProject(dir, entry, host, {
    ...options,
    resolveSubComposition: (owner, src) =>
      resolvePreviewCompositionSrc(dir, owner, src)?.file ?? null,
  });
  for (const { file, result } of project.results) {
    const html = readTextFile(resolve(dir, file));
    if (
      !isTimelinePath(file) &&
      !html.includes("data-cutroom-track-stacking") &&
      !result.findings.some(({ code }) => MANAGED_AUTHORING_LINTS.has(code))
    )
      continue;
    const { errorsDelta, warningsDelta } = await applyCutroomPolicy(
      result,
      html,
      file,
      dir,
      true,
    );
    project.totalErrors = Math.max(0, project.totalErrors + errorsDelta);
    project.totalWarnings = Math.max(0, project.totalWarnings + warningsDelta);
  }
  return project;
}

async function lintTimelineHtml(
  ...args: Parameters<typeof lintHyperframeHtml>
) {
  const [html, options] = args;
  const result = await lintHyperframeHtml(...args);
  // Captions name the font their timeline declares, and no timeline plays a file linted without one.
  if (
    options?.isSubComposition &&
    !options.projectFontFamilies &&
    generatedCaptions(html)
  ) {
    const findings = result.findings.filter(
      ({ code }) => code !== "font_family_without_font_face",
    );
    result.errorCount -= result.findings.length - findings.length;
    result.findings = findings;
    result.ok = result.errorCount === 0;
  }
  if (options?.compSrcPath)
    await applyCutroomPolicy(
      result,
      html,
      options.compSrcPath,
      // The editor lints a timeline by its absolute path; timelines sit at the project root.
      options.filePath && isAbsolute(options.filePath)
        ? dirname(options.filePath)
        : undefined,
    );
  return result;
}

const asked = new Map<
  string,
  ReturnType<typeof Promise.withResolvers<string>>
>();
setMediaHeaderReader((media) => {
  const waiting = asked.get(media);
  if (waiting) return waiting.promise;
  const answer = Promise.withResolvers<string>();
  asked.set(media, answer);
  parentPort!.postMessage({ media } satisfies MediaQuestion);
  return answer.promise;
});

parentPort?.on("message", async (request: LintRequest | MediaAnswer) => {
  if ("media" in request) {
    const waiting = asked.get(request.media);
    asked.delete(request.media);
    if (request.json === undefined)
      waiting?.reject(new Error("The file cannot be read."));
    else waiting?.resolve(request.json);
    return;
  }
  try {
    const result = await (request.task === "project"
      ? lintTimelineProject(...request.args)
      : lintTimelineHtml(...request.args));
    parentPort!.postMessage({ id: request.id, result });
  } catch (error) {
    parentPort!.postMessage({
      id: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
