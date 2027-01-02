import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";

test.use({
  launchOptions: {
    executablePath:
      process.env.CUTROOM_BROWSER_PATH ??
      (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
    args: [
      "--no-sandbox",
      "--mute-audio",
      "--enable-blink-features=CanvasDrawElement",
    ],
  },
});

test("a scene that paints its HTML into a canvas at load shows it, though it starts later", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Late canvas", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "painted.html"),
    `<template><div data-composition-id="painted" data-width="640" data-height="360" data-duration="2">
      <canvas id="paper" width="640" height="360" layoutsubtree content="drawable"><div id="ink" drawable style="width:640px;height:360px;background:#0f0">Ink</div></canvas>
      <script>{
        const paper = document.querySelector("#paper");
        paper.addEventListener("paint", () => {
          paper.getContext("2d").drawElementImage(document.querySelector("#ink"), 0, 0);
        }, { once: true });
        paper.requestPaint();
      }</script>
    </div></template>`,
  );
  // Chrome asks the canvas to paint while the page still runs the scripts of later scenes.
  await writeFile(
    join(project.path, "slow.html"),
    `<template><div data-composition-id="slow" data-width="640" data-height="360" data-duration="1"><script>{ const end = performance.now() + 80; while (performance.now() < end);}</script></div></template>`,
  );
  const slowScenes = Array.from(
    { length: 4 },
    (_, i) =>
      `<div id="slow${i}" class="clip" data-composition-id="slow" data-composition-src="slow.html" data-start="3" data-duration="1" data-track-index="${i + 1}"></div>`,
  ).join("");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="4"><div id="scene" class="clip" data-composition-id="painted" data-composition-src="painted.html" data-start="2" data-duration="2" data-track-index="0"></div>${slowScenes}</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await seekFrame(page, 75);
  const paper = page.frameLocator("iframe[data-live]").locator("#paper");
  await expect
    .poll(() =>
      paper.evaluate((canvas: HTMLCanvasElement) => [
        ...canvas.getContext("2d")!.getImageData(600, 300, 1, 1).data,
      ]),
    )
    .toEqual([0, 255, 0, 255]);
  await expect(paper).toHaveCSS("opacity", "1");
  const still = await request.get(
    `/api/projects/${project.id}/thumbnail/index.html?t=0.5`,
  );
  expect(still.ok(), await still.text()).toBe(true);
});
