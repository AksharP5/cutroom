import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => Bun.file(join(root, path)).text();
const markdown = [
  "README.md",
  "AGENTS.md",
  "THIRD_PARTY_NOTICES.md",
  ...[...new Bun.Glob("docs/*.md").scanSync(root)].sort(),
];

test("relative links in the docs point at files in the repository", async () => {
  const broken: string[] = [];
  for (const file of markdown) {
    const lines = (await read(file)).split("\n");
    lines.forEach((line, index) => {
      for (const [, target] of line.matchAll(/\]\(([^)\s]+)\)/g)) {
        const path = decodeURIComponent(target.split("#")[0]);
        if (!path || /^[a-z]+:/i.test(path)) continue;
        if (!existsSync(join(root, dirname(file), path)))
          broken.push(`${file}:${index + 1} ${target}`);
      }
    });
  }
  expect(broken).toEqual([]);
});

test("keyboard and transport guides describe Cutroom's controls directly", async () => {
  const keyboard = await read("docs/keyboard.md");
  const editing = await read("docs/editing.md");
  expect([
    keyboard.match(/\b(?:the owner|Resolve)\b/i)?.[0],
    editing.match(/^.*\btransport\b.*\bResolve\b/im)?.[0],
  ]).toEqual([undefined, undefined]);
});

test("every license file is linked from THIRD_PARTY_NOTICES.md", async () => {
  const notices = await read("THIRD_PARTY_NOTICES.md");
  const unlinked = readdirSync(join(root, "licenses")).filter(
    (name) => !notices.includes(`](licenses/${name})`),
  );
  expect(unlinked).toEqual([]);
});

test("every token docs/design.md names is defined in the editor's stylesheets", async () => {
  const defined = new Set<string>();
  for (const file of new Bun.Glob("src/client/**/*.css").scanSync(root))
    for (const [, property, media] of (await read(file)).matchAll(
      /(--[\w-]+)\s*:|@custom-media\s+(--[\w-]+)/g,
    ))
      defined.add(property ?? media);
  const named = new Set(
    [...(await read("docs/design.md")).matchAll(/`(--[\w-]+)`/g)].map(
      ([, name]) => name,
    ),
  );
  expect(named.size).toBeGreaterThan(0);
  expect([...named].filter((name) => !defined.has(name))).toEqual([]);
});
