import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import slowTests from "../e2e/slow-tests.json";

const [shard, group, ...options] = process.argv.slice(2);
const [index, total] = (shard ?? "").split("/").map(Number);
const groups = new Map([
  ["browser", ["--grep-invert", "@performance"]],
  ["performance", ["--grep", "@performance"]],
]);
const filter = groups.get(group ?? "");
if (!filter || !index || !total || index > total)
  throw new Error(
    "Usage: bun scripts/test-shard.ts <n/total> <browser|performance> [playwright options]",
  );

const playwright = join(
  import.meta.dir,
  "..",
  "node_modules",
  ".bin",
  "playwright",
);

function listTests(args: string[]) {
  const { exitCode, stdout } = Bun.spawnSync(
    [playwright, "test", "--list", "--reporter=list", ...args],
    { stderr: "inherit" },
  );
  if (exitCode !== 0) throw new Error("Playwright could not list the tests.");
  return stdout
    .toString()
    .split("\n")
    .filter((line) => line.includes(" › "))
    .map((line) => line.trim().replace(/:\d+:\d+ › /, " › "))
    .sort();
}

// Seconds for a test that slow-tests.json does not name.
const ordinary = 4.5;
const seconds = new Map(Object.entries(slowTests));
const cost = (test: string) => seconds.get(test) ?? ordinary;

const shards = Array.from({ length: total }, () => ({
  seconds: 0,
  tests: [] as string[],
}));
for (const test of listTests(filter).sort((a, b) => cost(b) - cost(a))) {
  const lightest = shards.reduce((a, b) => (b.seconds < a.seconds ? b : a));
  lightest.seconds += cost(test);
  lightest.tests.push(test);
}

const tests = shards[index - 1].tests.sort();
const directory = await mkdtemp(join(tmpdir(), "cutroom-shard-"));
const list = join(directory, "tests.txt");
await Bun.write(list, tests.join("\n"));
try {
  // A title the list format cannot express would otherwise be skipped without a word.
  if (!Bun.deepEquals(listTests([...filter, "--test-list", list]), tests))
    throw new Error("Playwright would not run exactly this shard's tests.");
  const { exitCode } = Bun.spawnSync(
    [playwright, "test", ...filter, "--test-list", list, ...options],
    { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
  );
  process.exitCode = exitCode;
} finally {
  await rm(directory, { recursive: true });
}
