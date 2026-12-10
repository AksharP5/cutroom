import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const factory = resolve(import.meta.dir, "../src/server/agents/factory.ts");
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

/** Reads Codex's capabilities in a server whose PATH holds only the given codex script. */
async function codexError(codex?: string) {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-path-"));
  dirs.push(dir);
  if (codex) {
    await writeFile(join(dir, "codex"), codex);
    await chmod(join(dir, "codex"), 0o755);
  }
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { createNativeRuntimeFactory } = await import(${JSON.stringify(factory)});
const factory = createNativeRuntimeFactory("http://127.0.0.1:1");
const result = await factory.capabilities("codex", ${JSON.stringify(dir)});
factory.dispose();
console.log(JSON.stringify(result));`,
    ],
    { env: { PATH: dir }, stdout: "pipe", stderr: "inherit" },
  );
  const result = JSON.parse(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  expect(result.available).toBe(false);
  return result.error;
}

test("without Codex the Agent panel says it is not installed and how to get it", async () => {
  expect(await codexError()).toBe(
    "Codex is not installed. Install and sign in to Codex, then refresh.",
  );
});

test("an installed Codex that drops its connection is not reported as missing", async () => {
  expect(
    await codexError("#!/bin/sh\necho 'signed out' >&2\nexit 3\n"),
  ).not.toContain("not installed");
});
