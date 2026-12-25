/**
 * Records HyperFrames' own version of every vendored file, so tests/hyperframes-source.test.ts can
 * tell which ones Cutroom changed. Run it after copying in a release and updating LIBRARY_RELEASE:
 *   bun scripts/record-hyperframes-source.ts <HyperFrames checkout>
 */
import { join, resolve } from "node:path";
import { LIBRARY_RELEASE } from "../src/server/library/registry";

const [checkout] = process.argv.slice(2);
if (!checkout)
  throw new Error(
    "Usage: bun scripts/record-hyperframes-source.ts <HyperFrames checkout>",
  );

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed in ${cwd}`);
  return result.stdout.toString();
}

const root = resolve(import.meta.dir, "..");
const vendored = git(
  join(root, "vendor/hyperframes"),
  ...["ls-files", "--cached", "--others", "--exclude-standard"],
);
const originals = git(
  resolve(checkout),
  ...["ls-tree", "-r", "--format=%(objectname) %(path)"],
  ...[LIBRARY_RELEASE.commit, "--", ...vendored.trim().split("\n")],
);
await Bun.write(
  join(root, "tests/fixtures/hyperframes-upstream.txt"),
  originals,
);
