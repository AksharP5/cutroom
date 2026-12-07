import type { LintFinding } from "../../../shared/lint";
import { useProblems } from "../../lint";
import { showToast } from "../../workspace";
import { revealLine } from "./code";
import "./code.css";

const location = (finding: LintFinding) =>
  finding.file && `${finding.file}${finding.line ? `:${finding.line}` : ""}`;

/**
 * Selects the finding's clip and moves the playhead to it when Cutroom's timeline shows it;
 * otherwise opens its file at its line.
 */
async function reveal(finding: LintFinding) {
  if (finding.elementId) {
    const [{ useTimeline }, { transport }] = await Promise.all([
      import("../timeline"),
      import("../transport"),
    ]);
    const clip = useTimeline
      .getState()
      .view?.timeline.clips.find((item) => item.id === finding.elementId);
    if (clip) {
      useTimeline.setState({
        selection: { ids: new Set([clip.id]), anchor: clip.id },
      });
      transport.seek(clip.start);
      return;
    }
  }
  if (finding.file) await revealLine(finding.file, finding.line ?? 1);
}

/** HyperFrames lint findings for the project, rechecked whenever a source file changes. */
export function LintFindings({ projectId }: { projectId: string }) {
  const { lint, failure, summary } = useProblems(projectId);
  if (failure)
    return (
      <section className="code-lint" aria-label="Lint findings">
        <h3 className="code-lint-failed" title={failure}>
          Lint failed
        </h3>
      </section>
    );
  if (!lint || (!summary && !lint.findings.length)) return null;
  const heading =
    summary ||
    `${lint.findings.length} ${lint.findings.length === 1 ? "note" : "notes"}`;
  return (
    <section className="code-lint" aria-label="Lint findings">
      <h3>{heading}</h3>
      <ul>
        {lint.findings.map((finding, index) => (
          <li key={index}>
            <button
              type="button"
              data-severity={finding.severity}
              title={finding.fixHint}
              onClick={() =>
                void reveal(finding).catch((error: unknown) =>
                  showToast(
                    error instanceof Error ? error.message : String(error),
                  ),
                )
              }
            >
              <span>{finding.message}</span>
              <small className="mono">
                {[
                  finding.elementId && `#${finding.elementId}`,
                  location(finding),
                ]
                  .filter(Boolean)
                  .join(" ")}
              </small>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
