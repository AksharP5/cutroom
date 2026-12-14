import { readFileSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  checkSubCompositionUsability,
  parseHTMLContent,
  resolvePreviewCompositionSrc,
} from "@hyperframes/core/compiler";
import { lintHyperframeHtml, lintProject } from "@hyperframes/core/lint";
import type { HyperframeLintFinding } from "@hyperframes/core/lint";
import {
  collectSubCompositionSrcs,
  readProjectFile,
  readTextFile,
} from "@hyperframes/parsers/asset-resolution";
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

/** HyperFrames code-authoring lints that are expected on a root timeline or captions Cutroom writes. */
const MANAGED_AUTHORING_LINTS: ReadonlySet<string> = new Set([
  "composition_file_too_large",
  "timeline_track_too_dense",
  "missing_timeline_registry",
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

function applyCutroomPolicy(
  result: Awaited<ReturnType<typeof lintHyperframeHtml>>,
  html: string,
  file: string,
  dir: string | undefined,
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
    const warnings = lintEdit(html, file, timelineSettings(dir, file));
    result.findings.push(...warnings);
    result.warningCount += warnings.length;
    warningsDelta += warnings.length;
  }
  const notes = lintRootTimeline(html, file);
  result.findings.push(...notes);
  result.infoCount += notes.length;
  return { errorsDelta, warningsDelta };
}

/**
 * Scenes the entry plays that preview and export cannot open. HyperFrames reads every
 * data-composition-src from the project root; preview and export also find one beside the scene
 * that names it, so a scene the editor inserted from its own folder plays.
 */
function unusableScenes(dir: string, entry: string) {
  const findings = new Map<string, HyperframeLintFinding>();
  const visited = new Set<string>();
  const report = (src: string, problem: string, fixHint: string) => {
    if (!findings.has(src))
      findings.set(src, {
        code: "missing_or_empty_sub_composition",
        severity: "error",
        message: `data-composition-src references "${src}", but ${problem}.`,
        fixHint,
      });
  };
  const visit = (owner: string, html: string) => {
    for (const src of collectSubCompositionSrcs(html)) {
      const selected = resolvePreviewCompositionSrc(dir, owner, src);
      if (!selected) {
        report(
          src,
          "it is outside the project",
          "Move the scene into the project folder.",
        );
        continue;
      }
      if (visited.has(selected.file)) continue;
      visited.add(selected.file);
      const read = readProjectFile(selected.file);
      if (read.kind === "missing") {
        report(
          src,
          "the file does not exist",
          "Point data-composition-src at an existing scene file.",
        );
        continue;
      }
      if (read.kind === "folder") {
        report(
          src,
          "it is a folder, not an HTML file",
          `Point data-composition-src at the HTML file inside the folder, such as "${src}/index.html".`,
        );
        continue;
      }
      const validity = checkSubCompositionUsability(
        read.text,
        parseHTMLContent,
      );
      if (!validity.ok) {
        report(
          src,
          validity.detail ?? "the file is empty or could not be parsed",
          "Write a <template> or <body> holding an element with data-composition-id, data-width and data-height into the scene.",
        );
        continue;
      }
      visit(relative(dir, selected.file), read.text);
    }
  };
  visit(relative(dir, entry), readTextFile(entry));
  return [...findings.values()];
}

async function lintTimelineProject(...args: Parameters<typeof lintProject>) {
  const [dir, entry = join(dir, "index.html")] = args;
  const project = await lintProject(...args);
  const root = project.results[0]!.result;
  const stale = root.findings.filter(
    ({ code }) => code === "missing_or_empty_sub_composition",
  ).length;
  const scenes = unusableScenes(dir, resolve(entry));
  root.findings = [
    ...root.findings.filter(
      ({ code }) => code !== "missing_or_empty_sub_composition",
    ),
    ...scenes,
  ];
  root.errorCount += scenes.length - stale;
  root.ok = root.errorCount === 0;
  project.totalErrors += scenes.length - stale;
  for (const { file, result } of project.results) {
    if (
      !isTimelinePath(file) &&
      !result.findings.some(({ code }) => MANAGED_AUTHORING_LINTS.has(code))
    )
      continue;
    const { errorsDelta, warningsDelta } = applyCutroomPolicy(
      result,
      readTextFile(resolve(dir, file)),
      file,
      dir,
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
  if (options?.compSrcPath)
    applyCutroomPolicy(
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

parentPort?.on("message", async (request: LintRequest) => {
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
