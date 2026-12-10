// Summarises the editor's local playback log. See docs/performance.md, Playback log.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PlaybackLineSchema } from "../src/shared/playbackLog.ts";
import type { PlaybackSample } from "../src/shared/playbackLog.ts";

const dataDir =
  process.argv[2] ??
  process.env.CUTROOM_DATA_DIR ??
  join(homedir(), ".local", "share", "cutroom");
const logs = join(dataDir, "logs");

const text = await Promise.all(
  ["playback.1.jsonl", "playback.jsonl"].map((name) =>
    readFile(join(logs, name), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    }),
  ),
);
const lines = text
  .join("")
  .split("\n")
  .filter(Boolean)
  .map((line) => PlaybackLineSchema.parse(JSON.parse(line)));
if (!lines.length) {
  console.log(`No playback recorded in ${logs}.`);
  process.exit(0);
}

const buckets = [
  [1000, "1,000+"],
  [500, "500-999"],
  [100, "100-499"],
  [0, "under 100"],
] as const;
const bucketOf = ({ clips }: PlaybackSample) =>
  buckets.find(([least]) => clips >= least)![1];

/** Nearest-rank percentile of values sorted ascending. */
const percentile = (sorted: number[], p: number) =>
  sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
const ascending = (values: number[]) => values.toSorted((a, b) => a - b);
const groupBy = <T>(items: T[], key: (item: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
};
const playedMs = (group: PlaybackSample[]) =>
  group.reduce((sum, { ms }) => sum + ms, 0);
const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

const groups = groupBy(lines, (line) => `${line.path}\0${bucketOf(line)}`);
const rows = [...groups].map(([key, group]) => {
  const [path, clips] = key.split("\0");
  const shares = ascending(group.map(({ onTime, due }) => onTime / due));
  const gaps = ascending(group.map(({ longestGapMs }) => longestGapMs));
  return {
    path,
    clips,
    minutes: (playedMs(group) / 60_000).toFixed(1),
    samples: group.length,
    "on time p50": percent(percentile(shares, 50)),
    "on time p95": percent(percentile(shares, 5)),
    "gap p50 ms": percentile(gaps, 50),
    "gap p95 ms": percentile(gaps, 95),
  };
});
console.table(rows);
console.log(
  "On time p95 is the share that 95% of 5-second samples reach. On the html path a frame is on time when the playhead advanced on its display frame: the playback clock, not the picture.",
);

const stops = groupBy(
  lines.filter(({ reason }) => reason !== null),
  ({ reason }) => reason!,
);
const html = lines.filter(({ path }) => path === "html");
const htmlMs = playedMs(html);
const reasons = [...stops]
  .map(([reason, group]) => ({
    reason,
    "share of html playback": percent(playedMs(group) / htmlMs),
    samples: group.length,
  }))
  .toSorted((a, b) => b.samples - a.samples)
  .slice(0, 10);
if (reasons.length) {
  console.log("\nWhy the GPU path stopped:");
  console.table(reasons);
}
