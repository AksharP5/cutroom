import { expect, test } from "bun:test";
import {
  parseCommitSha,
  parsePackageReleaseVersion,
  parseReleaseVersion,
  verifyGreenCi,
} from "../scripts/releaseCheck";

test("release commit SHA validation accepts hex SHAs and rejects refs or shell characters", () => {
  expect(parseCommitSha("  DD619409  ")).toBe("dd619409");
  expect(parseCommitSha("dd6194091234567890abcdef1234567890abcdef")).toBe(
    "dd6194091234567890abcdef1234567890abcdef",
  );
  expect(() => parseCommitSha("main")).toThrow();
  expect(() => parseCommitSha("dd6194")).toThrow();
  expect(() => parseCommitSha("dd619409; rm -rf /")).toThrow();
});

test("release version validation accepts plain semver and rejects main or prerelease builds", () => {
  expect(parseReleaseVersion("0.1.3")).toBe("0.1.3");
  expect(
    parsePackageReleaseVersion(
      JSON.stringify({ name: "cutroom", version: "0.2.0" }),
    ),
  ).toBe("0.2.0");
  expect(() => parseReleaseVersion("0.1.2-main.dd619409")).toThrow();
  expect(() => parseReleaseVersion("0.1.3-rc.1")).toThrow();
  expect(() => parseReleaseVersion("v0.1.3")).toThrow();
});

test("green CI verification checks the latest required gate run on the commit", () => {
  expect(verifyGreenCi([])).toEqual({
    ok: false,
    reason: 'Required CI check "gate" has not run on this commit.',
  });
  expect(
    verifyGreenCi([
      { id: 10, name: "gate", status: "in_progress", conclusion: null },
    ]),
  ).toEqual({
    ok: false,
    reason: 'Required CI check "gate" is still in_progress.',
  });
  expect(
    verifyGreenCi([
      { id: 10, name: "gate", status: "completed", conclusion: "failure" },
    ]),
  ).toEqual({
    ok: false,
    reason: 'Required CI check "gate" finished with conclusion "failure".',
  });
  // A newer rerun that passed supersedes an earlier failed attempt.
  expect(
    verifyGreenCi([
      { id: 10, name: "gate", status: "completed", conclusion: "failure" },
      { id: 20, name: "gate", status: "completed", conclusion: "success" },
    ]),
  ).toEqual({
    ok: true,
    checkRun: {
      id: 20,
      name: "gate",
      status: "completed",
      conclusion: "success",
    },
  });
  // A newer failed rerun invalidates an earlier passing run.
  expect(
    verifyGreenCi([
      { id: 10, name: "gate", status: "completed", conclusion: "success" },
      { id: 30, name: "gate", status: "completed", conclusion: "failure" },
    ]),
  ).toEqual({
    ok: false,
    reason: 'Required CI check "gate" finished with conclusion "failure".',
  });
});
