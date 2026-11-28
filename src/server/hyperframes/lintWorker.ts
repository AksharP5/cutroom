import { parentPort } from "node:worker_threads";
import { relative, resolve } from "node:path";
import { lintHyperframeHtml, lintProject } from "@hyperframes/core/lint";
import { readTextFile } from "@hyperframes/parsers/asset-resolution";
import { isTimelinePath } from "../../shared/sourcePaths";
import { lintRootTimeline } from "./rootTimelineLint";

export type LintTask =
  | { task: "project"; args: Parameters<typeof lintProject> }
  | { task: "html"; args: Parameters<typeof lintHyperframeHtml> };
export type LintRequest = LintTask & { id: number };

function addRootWarnings(
  result: Awaited<ReturnType<typeof lintHyperframeHtml>>,
  html: string,
  file: string,
) {
  const warnings = lintRootTimeline(html, file);
  for (const warning of warnings) result.findings.push(warning);
  result.warningCount += warnings.length;
  return warnings.length;
}

async function lintTimelineProject(...args: Parameters<typeof lintProject>) {
  const [dir, entry = resolve(dir, "index.html")] = args;
  const file = relative(dir, entry);
  const html = isTimelinePath(file) ? readTextFile(entry) : undefined;
  const project = await lintProject(...args);
  const root = project.results.find((result) => result.file === file);
  if (root && html !== undefined)
    project.totalWarnings += addRootWarnings(root.result, html, file);
  return project;
}

async function lintTimelineHtml(
  ...args: Parameters<typeof lintHyperframeHtml>
) {
  const [html, options] = args;
  const result = await lintHyperframeHtml(...args);
  if (options?.compSrcPath) addRootWarnings(result, html, options.compSrcPath);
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
