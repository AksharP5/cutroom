import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinter } from "../src/server/hyperframes/lint";

const scene = (id: string, mounts = "") =>
  `<main id="${id}" data-composition-id="${id}" data-width="640" data-height="360" data-duration="4">${mounts}</main>`;
const mount = (id: string, src: string) =>
  `<div id="${id}-host" class="clip" data-composition-id="${id}" data-composition-src="${src}" data-start="0" data-duration="4" data-track-index="0"></div>`;

test("a scene named from its own folder is found as preview and export open it, and broken scenes stay flagged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-scene-lint-"));
  const linter = createLinter();
  try {
    await mkdir(join(dir, "scenes"));
    await writeFile(
      join(dir, "index.html"),
      scene("main", mount("outer", "scenes/outer.html")),
    );
    await writeFile(
      join(dir, "scenes", "outer.html"),
      scene("outer", mount("loop", "loop.html") + mount("blank", "blank.html")),
    );
    await writeFile(
      join(dir, "scenes", "loop.html"),
      scene("loop", mount("gone", "gone.html")),
    );
    await writeFile(join(dir, "scenes", "blank.html"), "");

    const { results, totalErrors } = await linter.project(dir);
    const scenes = results
      .flatMap(({ result }) => result.findings)
      .filter(({ code }) => code === "missing_or_empty_sub_composition")
      .map(({ message }) => message);

    expect(scenes.sort()).toEqual([
      'data-composition-src references "blank.html", but the file is empty (0 bytes or whitespace-only).',
      'data-composition-src references "gone.html", but the file does not exist.',
    ]);
    expect(totalErrors).toBe(
      results.reduce((sum, { result }) => sum + result.errorCount, 0),
    );
  } finally {
    await linter.close();
    await rm(dir, { recursive: true, force: true });
  }
});
