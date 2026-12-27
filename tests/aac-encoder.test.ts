import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import { AAC_ENCODER } from "@hyperframes/parsers/ff-binaries";

const root = join(import.meta.dir, "..");
/** An audio codec argument, up to the end of its value: a name, a choice of names or a spread. */
const codecArguments = /"-(?:c:a|codec:a|acodec)",\s*(?=([^,]*))/g;

/**
 * FFmpeg 9 changed its AAC encoder's default search method to one that never finishes some sound,
 * so an export hung. The FFmpeg that runs these tests can be older and never show it.
 */
test("everything that encodes AAC names the search method", async () => {
  expect(AAC_ENCODER).toEqual(["aac", "-aac_coder", "twoloop"]);
  const unnamed: string[] = [];
  let named = 0;
  for (const pattern of [
    "src/**/*.{ts,tsx}",
    "vendor/hyperframes/packages/*/src/**/*.ts",
  ])
    for await (const path of new Glob(pattern).scan(root)) {
      if (/\.test\.tsx?$/.test(path)) continue;
      const text = await Bun.file(join(root, path)).text();
      for (const [, value] of text.matchAll(codecArguments)) {
        if (/["']aac["']/.test(value!)) unnamed.push(`${path}: ${value}`);
        if (value!.includes("AAC_ENCODER")) named++;
      }
    }
  expect(unnamed).toEqual([]);
  expect(named).toBeGreaterThanOrEqual(8);
});
