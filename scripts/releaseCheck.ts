export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

const COMMIT_SHA = /^[0-9a-fA-F]{7,40}$/;
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

export function parseCommitSha(raw: string): string {
  const trimmed = raw.trim();
  if (!COMMIT_SHA.test(trimmed))
    throw new Error("Commit must be a 7 to 40 character hex SHA.");
  return trimmed.toLowerCase();
}

export function parseReleaseVersion(raw: string): string {
  const trimmed = raw.trim();
  if (!RELEASE_VERSION.test(trimmed))
    throw new Error(
      "Release version in package.json must be a plain major.minor.patch version.",
    );
  return trimmed;
}

export function parsePackageReleaseVersion(packageJsonText: string): string {
  const parsed: unknown = JSON.parse(packageJsonText);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("version" in parsed) ||
    typeof parsed.version !== "string"
  )
    throw new Error("package.json is missing a string version field.");
  return parseReleaseVersion(parsed.version);
}

export function verifyGreenCi(
  checkRuns: readonly CheckRun[],
  requiredCheck = "gate",
): { ok: true; checkRun: CheckRun } | { ok: false; reason: string } {
  const matching = checkRuns
    .filter((run) => run.name === requiredCheck)
    .toSorted((left, right) => right.id - left.id);
  const latest = matching[0];
  if (!latest)
    return {
      ok: false,
      reason: `Required CI check "${requiredCheck}" has not run on this commit.`,
    };
  if (latest.status !== "completed")
    return {
      ok: false,
      reason: `Required CI check "${requiredCheck}" is still ${latest.status}.`,
    };
  if (latest.conclusion !== "success")
    return {
      ok: false,
      reason: `Required CI check "${requiredCheck}" finished with conclusion "${latest.conclusion ?? "none"}".`,
    };
  return { ok: true, checkRun: latest };
}

function parseCheckRunsPage(value: unknown): CheckRun[] {
  if (
    !value ||
    typeof value !== "object" ||
    !("check_runs" in value) ||
    !Array.isArray(value.check_runs)
  )
    throw new Error("GitHub check-runs response was missing check_runs.");
  return value.check_runs.map((item: unknown) => {
    if (
      !item ||
      typeof item !== "object" ||
      !("id" in item) ||
      typeof item.id !== "number" ||
      !("name" in item) ||
      typeof item.name !== "string" ||
      !("status" in item) ||
      typeof item.status !== "string" ||
      !("conclusion" in item) ||
      (item.conclusion !== null && typeof item.conclusion !== "string")
    )
      throw new Error("Unexpected check-run shape from GitHub.");
    return {
      id: item.id,
      name: item.name,
      status: item.status,
      conclusion: item.conclusion,
    };
  });
}

async function fetchCheckRuns(
  repository: string,
  sha: string,
  token: string,
): Promise<CheckRun[]> {
  const runs: CheckRun[] = [];
  for (let page = 1; page <= 20; page++) {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/commits/${sha}/check-runs?per_page=100&page=${page}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "cutroom-release-workflow",
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok)
      throw new Error(
        `GitHub check-runs request failed (${response.status}): ${await response.text()}`,
      );
    const pageRuns = parseCheckRunsPage(await response.json());
    runs.push(...pageRuns);
    if (pageRuns.length < 100) break;
  }
  return runs;
}

if (import.meta.main) {
  const [command, first, second] = process.argv.slice(2);
  if (command === "sha") {
    if (!first) throw new Error("Usage: releaseCheck.ts sha <commit>");
    process.stdout.write(`${parseCommitSha(first)}\n`);
  } else if (command === "version") {
    const text = first
      ? await Bun.file(first).text()
      : await new Response(Bun.stdin.stream()).text();
    process.stdout.write(`${parsePackageReleaseVersion(text)}\n`);
  } else if (command === "ci") {
    if (!first || !second)
      throw new Error("Usage: releaseCheck.ts ci <owner/repo> <sha>");
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!token)
      throw new Error("GITHUB_TOKEN or GH_TOKEN is required to check CI.");
    const sha = parseCommitSha(second);
    const runs = await fetchCheckRuns(first, sha, token);
    const verdict = verifyGreenCi(runs);
    if (!verdict.ok) {
      console.error(verdict.reason);
      process.exit(1);
    }
    console.log(
      `Verified green CI check "${verdict.checkRun.name}" (id ${verdict.checkRun.id}) on ${sha}.`,
    );
  } else {
    throw new Error("Unknown command. Expected one of: sha, version, ci.");
  }
}
