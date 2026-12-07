import { describe, expect, test } from "bun:test";
import {
  compactLint,
  isManagedTimelineAuthoringLint,
  MANAGED_TIMELINE_AUTHORING_LINTS,
  summarizeLint,
} from "../src/shared/lint";

describe("managed timeline authoring lint filtering", () => {
  test("ignores the three code-authoring rules on root timelines while keeping them on nested scenes", () => {
    for (const code of MANAGED_TIMELINE_AUTHORING_LINTS) {
      expect(
        isManagedTimelineAuthoringLint({
          code,
          severity: "error",
          message: "authoring lint",
          file: "index.html",
        }),
      ).toBe(true);
      expect(
        isManagedTimelineAuthoringLint({
          code,
          severity: "error",
          message: "authoring lint",
          file: "compositions/intro.html",
        }),
      ).toBe(false);
    }
  });

  test("keeps real errors on root timelines and lets summarizeLint recount after filtering", () => {
    const raw = compactLint({
      findings: [
        {
          code: "composition_file_too_large",
          severity: "warning",
          message: "File too large",
          file: "index.html",
        },
        {
          code: "missing_timeline_registry",
          severity: "error",
          message: "Missing registry",
          file: "index.html",
        },
        {
          code: "timeline_track_too_dense",
          severity: "warning",
          message: "Track too dense",
          file: "index.html",
        },
        {
          code: "missing_asset",
          severity: "error",
          message: "Missing file",
          file: "index.html",
        },
      ],
    });
    expect(raw.errors).toBe(2);
    expect(raw.warnings).toBe(2);

    const filtered = summarizeLint(
      raw.findings.filter((f) => !isManagedTimelineAuthoringLint(f)),
    );
    expect(filtered.errors).toBe(1);
    expect(filtered.warnings).toBe(0);
    expect(filtered.findings.map((f) => f.code)).toEqual(["missing_asset"]);
  });
});
