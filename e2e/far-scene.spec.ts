import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";

test("a component without a size fills the film after jumps from far before it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Far scene", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  const scenes = [
    { id: "repeat", start: 1.7, track: 0 },
    { id: "repeat", start: 1.2, track: 1 },
    { id: "first", start: 0.4, track: 2 },
    { id: "fluid", start: 1.7, track: 2 },
  ];
  for (const { id } of scenes)
    await writeFile(
      join(project.path, `${id}.html`),
      `<template><div data-composition-id="${id}" data-duration="1"${id === "fluid" ? "" : ' data-width="640" data-height="360"'}><style>[data-composition-id="${id}"] { position: absolute; inset: 0; background: #0f0; }</style></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="4">
      ${scenes.map(({ id, start, track }) => `<div id="${id}-${track}" class="clip" data-composition-id="${id}" data-composition-src="${id}.html" data-start="${start}" data-duration="1" data-track-index="${track}"></div>`).join("")}
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await seekFrame(page, 14);
  const clip = page.frameLocator("iframe[data-live]").locator("#fluid-2");
  await expect(clip).toHaveAttribute("data-hf-far-scene");
  await seekFrame(page, 51);
  await expect(clip).toHaveCSS("width", "640px");
  await expect(clip).toHaveCSS("height", "360px");
});
