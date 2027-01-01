import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileForRender } from "@hyperframes/producer";

const size = `data-width="320" data-height="180" data-duration="2"`;
const mount = `<main data-composition-id="main" ${size}><div data-composition-id="scene" data-composition-src="scene.html" ${size} data-start="0" data-track-index="0"></div></main>`;

test("export keeps a scene's styles when the page leaves out html, head or body tags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-missing-tags-"));
  const project = join(dir, "project");
  try {
    await mkdir(project);
    await writeFile(
      join(project, "scene.html"),
      `<template><style>#box{background:#00ff00}</style><div data-composition-id="scene" ${size}><div id="box"></div></div></template>`,
    );
    for (const page of [
      mount,
      `<!doctype html>${mount}`,
      `<!doctype html><style>body{margin:0}</style>${mount}`,
      `<!doctype html><head></head><body>${mount}</body>`,
      `<!doctype html><html><body>${mount}</body></html>`,
    ]) {
      await writeFile(join(project, "index.html"), page);
      const { html } = await compileForRender(
        project,
        join(project, "index.html"),
        join(dir, "downloads"),
        { entryFile: "index.html" },
      );
      expect(html, page).toContain("background:#00ff00");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
