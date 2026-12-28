import type { lintHyperframeHtml, lintProject } from "@hyperframes/core/lint";
import type { LintTask } from "./lintWorker";
import { createProjectWorker } from "./projectWorker";

/**
 * HyperFrames lint on its own thread. At 1,000 clips it parses for about 400 ms, and the editor
 * asks for it after every save, an agent's included, just when someone may press Undo.
 */
export function createLinter() {
  const { run, close } = createProjectWorker<LintTask>(
    new URL("./lintWorker.ts", import.meta.url),
    "Lint",
  );
  return {
    // The worker adds Cutroom warnings and returns the HyperFrames result shape.
    project: (...args: Parameters<typeof lintProject>) =>
      run({ task: "project", args }) as ReturnType<typeof lintProject>,
    html: (...args: Parameters<typeof lintHyperframeHtml>) =>
      run({ task: "html", args }) as ReturnType<typeof lintHyperframeHtml>,
    close,
  };
}
