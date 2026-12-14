import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createLinter } from "../src/server/hyperframes/lint";

const scene = (id: string, body = "") =>
  `<main id="${id}" data-composition-id="${id}" data-width="640" data-height="360" data-duration="4">${body}</main>`;
const mount = (id: string, src: string) =>
  `<div id="${id}-host" class="clip" data-composition-id="${id}" data-composition-src="${src}" data-start="0" data-duration="4" data-track-index="0"></div>`;
const zorblax = `<style>.t{font-family:"Zorblax"}</style><p class="t">hi</p>`;

async function lint(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-scene-lint-"));
  const linter = createLinter();
  try {
    for (const [path, html] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), html);
    }
    const { results, unmountedCompositions } = await linter.project(dir);
    return {
      unmountedCompositions,
      findings: results.flatMap(({ file, result }) =>
        result.findings
          .filter(({ code }) =>
            [
              "missing_or_empty_sub_composition",
              "font_family_without_font_face",
              "missing_local_asset",
            ].includes(code),
          )
          .map(({ code, message }) =>
            code === "missing_or_empty_sub_composition"
              ? message
              : `${file}: ${code}`,
          ),
      ),
    };
  } finally {
    await linter.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a scene named from its own folder is linted where preview and export open it", async () => {
  const { unmountedCompositions, findings } = await lint({
    "index.html": scene("main", mount("outer", "compositions/outer.html")),
    "compositions/outer.html": scene(
      "outer",
      mount("loop", "loop.html") + mount("blank", "blank.html"),
    ),
    "compositions/loop.html": scene(
      "loop",
      zorblax +
        `<img id="pic" class="clip" data-start="0" data-duration="1" data-track-index="1" src="nope.png">` +
        mount("gone", "gone.html"),
    ),
    "compositions/blank.html": "",
  });

  expect(unmountedCompositions).toEqual([]);
  expect(findings.sort()).toEqual([
    "compositions/loop.html: font_family_without_font_face",
    "compositions/loop.html: missing_local_asset",
    'data-composition-src references "blank.html", but the file is empty (0 bytes or whitespace-only).',
    'data-composition-src references "gone.html", but the file does not exist.',
  ]);
});

test("a scene at the project root wins over one beside the scene naming it", async () => {
  const { unmountedCompositions, findings } = await lint({
    "index.html": scene("main", mount("outer", "compositions/outer.html")),
    "compositions/outer.html": scene("outer", mount("loop", "loop.html")),
    "loop.html": scene("loop"),
    "compositions/loop.html": scene("loop", zorblax),
  });

  expect(unmountedCompositions).toEqual(["compositions/loop.html"]);
  expect(findings).toEqual([]);
});
