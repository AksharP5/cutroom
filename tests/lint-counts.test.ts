import { expect, test } from "bun:test";
import { compactLint, lintHeading, lintSummary } from "../src/shared/lint";

const finding = (severity: "error" | "warning" | "info", index: number) => ({
  code: `rule_${severity}_${index}`,
  severity,
  message: `${severity} ${index}`,
});

test("lintHeading counts every listed severity with commas and proper plurals", () => {
  expect(lintHeading(compactLint({ findings: [] }))).toBe("");
  expect(lintHeading(compactLint({ findings: [finding("error", 1)] }))).toBe(
    "1 error",
  );
  expect(
    lintHeading(
      compactLint({ findings: [finding("error", 1), finding("error", 2)] }),
    ),
  ).toBe("2 errors");
  expect(
    lintHeading(
      compactLint({
        findings: [
          finding("warning", 1),
          finding("warning", 2),
          finding("info", 1),
        ],
      }),
    ),
  ).toBe("2 warnings, 1 note");
  expect(
    lintHeading(
      compactLint({
        findings: [
          finding("error", 1),
          finding("warning", 1),
          finding("info", 1),
          finding("info", 2),
        ],
      }),
    ),
  ).toBe("1 error, 1 warning, 2 notes");
  expect(lintHeading(compactLint({ findings: [finding("info", 1)] }))).toBe(
    "1 note",
  );
  expect(
    lintHeading(
      compactLint({ findings: [finding("info", 1), finding("info", 2)] }),
    ),
  ).toBe("2 notes");
});

test("lintSummary counts only errors and warnings so info notes stay quiet in the switcher tooltip", () => {
  expect(
    lintSummary(
      compactLint({
        findings: [
          finding("warning", 1),
          finding("warning", 2),
          finding("info", 1),
        ],
      }),
    ),
  ).toBe("2 warnings");
  expect(
    lintSummary(
      compactLint({
        findings: [
          finding("error", 1),
          finding("warning", 1),
          finding("info", 1),
        ],
      }),
    ),
  ).toBe("1 error, 1 warning");
  expect(
    lintSummary(
      compactLint({ findings: [finding("info", 1), finding("info", 2)] }),
    ),
  ).toBe("");
});
