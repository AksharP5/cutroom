import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleToSingleHtml } from "@hyperframes/core/compiler";
import { compileForRender } from "@hyperframes/producer";
import { parseHTML } from "linkedom";

const still = (id: string, start: number, duration: number) =>
  `<img id="${id}" class="clip" src="still.svg" data-start="${start}" data-duration="${duration}" data-track-index="0">`;

test("preview and export keep a pause of one frame at 120 fps and close a rounded cut, also in a scene", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-frame-gap-"));
  const project = join(dir, "project");
  const stills = (scene: string) =>
    still(`${scene}-paused`, 0, 1) +
    still(`${scene}-rounded`, 1.008333, 0.491667) +
    still(`${scene}-last`, 1.501, 0.499);
  try {
    await mkdir(project);
    await writeFile(
      join(project, "still.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"/>`,
    );
    await writeFile(
      join(project, "scene.html"),
      `<template><div data-composition-id="scene" data-width="320" data-height="180" data-duration="2">${stills("scene")}</div></template>`,
    );
    await writeFile(
      join(project, "index.html"),
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-fps="120" data-width="320" data-height="180" data-start="0" data-duration="4">${stills("main")}<div id="host" class="clip" data-composition-id="scene" data-composition-src="scene.html" data-start="2" data-duration="2" data-track-index="0"></div></main></body></html>`,
    );
    const preview = await bundleToSingleHtml(project);
    const { html: exported } = await compileForRender(
      project,
      join(project, "index.html"),
      join(dir, "downloads"),
      { entryFile: "index.html" },
    );
    for (const html of [preview, exported]) {
      const { document } = parseHTML(html);
      const lengthOf = (id: string) =>
        Number(document.getElementById(id)?.getAttribute("data-duration"));
      for (const scene of ["main", "scene"]) {
        expect(lengthOf(`${scene}-paused`)).toBe(1);
        expect(lengthOf(`${scene}-rounded`)).toBeCloseTo(0.492667, 6);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
