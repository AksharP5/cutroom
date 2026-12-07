import { z } from "zod";
import { isTimelinePath } from "./sourcePaths";

/** One HyperFrames lint finding, as `/api/projects/:id/lint` reports it. */
export const LintFindingSchema = z.object({
  code: z.string(),
  severity: z.enum(["error", "warning", "info"]),
  message: z.string(),
  file: z.string().optional(),
  line: z.number().int().optional(),
  elementId: z.string().optional(),
  fixHint: z.string().optional(),
});
export type LintFinding = z.infer<typeof LintFindingSchema>;

export const LintReportSchema = z.object({
  findings: z.array(LintFindingSchema),
});

/** HyperFrames code-authoring lints that are expected on a Cutroom-managed root timeline. */
export const MANAGED_TIMELINE_AUTHORING_LINTS: ReadonlySet<string> = new Set([
  "composition_file_too_large",
  "timeline_track_too_dense",
  "missing_timeline_registry",
]);

/** True when a finding is a HyperFrames code-authoring lint on a Cutroom-managed timeline. */
export function isManagedTimelineAuthoringLint(finding: LintFinding): boolean {
  return (
    MANAGED_TIMELINE_AUTHORING_LINTS.has(finding.code) &&
    (!finding.file || isTimelinePath(finding.file))
  );
}

/** Counts errors and warnings for a list of findings. */
export function summarizeLint(findings: LintFinding[]) {
  const count = (severity: LintFinding["severity"]) =>
    findings.filter((finding) => finding.severity === severity).length;
  return { errors: count("error"), warnings: count("warning"), findings };
}

/** The lint answer without source snippets or selectors, errors first, with counts up front. */
export function compactLint(raw: unknown) {
  const order = { error: 0, warning: 1, info: 2 };
  const findings = LintReportSchema.parse(raw).findings.toSorted(
    (a, b) => order[a.severity] - order[b.severity],
  );
  return summarizeLint(findings);
}
