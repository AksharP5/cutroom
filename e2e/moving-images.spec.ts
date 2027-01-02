import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { capture } from "./capture";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

const run = promisify(execFile);

/** Which of the ten pictures shows in each of `columns` equal columns: each is a lighter grey than the last. */
async function pictures(page: Page, columns: number) {
  const png = (await capture(page.locator(".edit-picture"))).toString("base64");
  const levels = await page.evaluate(
    async ([data, count]) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const context = new OffscreenCanvas(1, 1).getContext("2d")!;
      return Array.from({ length: count }, (_, column) => {
        const x = (image.width * (column + 0.5)) / count;
        context.drawImage(image, -x, -image.height / 2);
        return context.getImageData(0, 0, 1, 1).data[0]!;
      });
    },
    [png, columns] as const,
  );
  return levels.map((level) => Math.round((level - 10) / 25));
}

const picture = async (page: Page) => (await pictures(page, 1))[0];

async function writeMoving(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await run("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=64x36:r=10:d=1"],
    ...[
      "-filter_complex",
      `format=rgb24,geq=r='10+25*N':g='10+25*N':b='10+25*N'${path.endsWith("gif") ? ",split[a][b];[a]palettegen[p];[b][p]paletteuse" : ""}`,
    ],
    ...(path.endsWith("webp")
      ? ["-c:v", "libwebp_anim", "-lossless", "1"]
      : []),
    ...["-loop", "0", path],
  ]);
}

const greys = Array.from({ length: 10 }, (_, step) => {
  const level = 10 + 25 * step;
  return `rgb(${level},${level},${level})`;
});

async function newProject(request: APIRequestContext) {
  const response = await request.post("/api/cutroom/projects", {
    data: {
      name: `Moving images ${Date.now()}`,
      width: 640,
      height: 360,
      duration: 4,
    },
  });
  return ProjectSchema.parse(await response.json());
}

async function goToTime(page: Page, time: string) {
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially(time);
  await page.keyboard.press("Enter");
}

for (const name of ["moving.gif", "moving.webp"])
  test(`${name.slice(7).toUpperCase()} images follow the playhead and stand still with it`, async ({
    page,
    request,
  }) => {
    const project = await newProject(request);
    await writeMoving(join(project.path, "assets", name));
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body style="margin:0;background:#000"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
<img id="sticker" class="clip" src="assets/${name}" data-start="1" data-duration="3" data-track-index="0" style="position:absolute;inset:0;width:640px;height:360px">
</main></body></html>`,
    );
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    for (const [frame, shown] of [
      ["100", 0],
      ["115", 5],
      ["129", 9],
      // It starts again after a second.
      ["209", 3],
      ["118", 6],
    ] as const) {
      await goToTime(page, frame);
      await expect.poll(() => picture(page)).toBe(shown);
      await page.waitForTimeout(250);
      expect(await picture(page)).toBe(shown);
    }
  });

for (const place of ["a scene", "a file"])
  test(`animations in an SVG in ${place} follow the playhead and the export`, async ({
    page,
    request,
  }) => {
    const project = await newProject(request);
    const moving = `<rect width="640" height="360">
<animate id="lighter" attributeName="fill" calcMode="discrete" dur="1s" begin="0s;wait.end" values="${greys.join(";")}" fill="freeze"/>
<animate id="wait" attributeName="opacity" from="1" to="1" dur="0.5s" begin="lighter.end"/>
</rect>`;
    // A file shown as an image may not run its scripts.
    const breakPage = "document.getElementById('drawing').remove()";
    await writeFile(
      join(project.path, "drawing.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" onload="${breakPage}"><script>${breakPage}</script>${moving}</svg>`,
    );
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body style="margin:0;background:#000"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
<div id="drawing" class="clip" data-start="1" data-duration="3" data-track-index="0" style="position:absolute;inset:0">${place === "a file" ? `<img src="drawing.svg" width="640" height="360">` : `<svg width="640" height="360">${moving}</svg>`}</div>
</main></body></html>`,
    );
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    for (const [time, shown] of [
      ["100", 0],
      ["210", 9],
      // The second round starts after the wait.
      ["300", 5],
      ["116", 5],
    ] as const) {
      await goToTime(page, time);
      await expect.poll(() => picture(page)).toBe(shown);
      await page.waitForTimeout(250);
      expect(await picture(page)).toBe(shown);
    }

    const started = await request.post(`/api/projects/${project.id}/export`, {
      data: { format: "mp4", directory: project.path, filename: "svg.mp4" },
    });
    expect(started.ok(), await started.text()).toBe(true);
    const { jobId } = await started.json();
    await request.get(`/api/render/${jobId}/progress`);
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-v", "error", "-i", join(project.path, "svg.mp4")],
        ...["-vf", "scale=1:1:flags=area,format=rgb24"],
        ...["-f", "rawvideo", "pipe:1"],
      ],
      { encoding: "buffer" },
    );
    expect(
      [30, 46, 70, 90].map((frame) =>
        Math.round((stdout[frame * 3]! - 10) / 25),
      ),
    ).toEqual([0, 5, 9, 5]);
  });

test("what moves by itself in a cut scene carries on through the cut", async ({
  page,
  request,
}) => {
  const project = await newProject(request);
  await writeMoving(join(project.path, "assets/moving.gif"));
  await mkdir(join(project.path, "compositions"), { recursive: true });
  await writeFile(
    join(project.path, "compositions/scene.html"),
    `<template id="scene-template"><div data-composition-id="scene" data-width="640" data-height="360" data-duration="2" style="display:flex">
<style>@keyframes lighter{${greys.map((grey, step) => `${step * 10}%{background:${grey}}`).join("")}}.css{width:160px;height:360px;animation:lighter 1s step-end}</style>
<div class="css"></div>
<svg width="160" height="360"><rect width="160" height="360"><animate attributeName="fill" calcMode="discrete" dur="1s" values="${greys.join(";")}"/></rect></svg>
<img src="assets/moving.gif" style="width:160px;height:360px">
<div class="lottie" style="width:160px;height:360px"></div>
<script>
for (const wrapper of document.querySelectorAll(".lottie"))
  (window.__hfLottie ??= []).push({ wrapper, totalFrames: 10, frameRate: 10, goToAndStop: (at, isFrame) => {
    const level = 10 + 25 * Math.min(9, Math.floor((isFrame ? at : at / 100) + 1e-6));
    wrapper.style.background = "rgb(" + [level, level, level] + ")";
  } });
</script></div></template>`,
  );
  const half = (id: string, timing: string) =>
    `<div id="${id}" data-composition-id="scene" data-composition-src="compositions/scene.html" data-track-index="0" ${timing} style="position:absolute;inset:0"></div>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#000"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
${half("first", `data-start="1" data-duration="0.5"`)}
${half("second", `data-start="1.5" data-duration="1.5" data-playback-start="0.5"`)}
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  for (const [time, shown] of [
    ["110", 3],
    ["116", 5],
    ["125", 8],
  ] as const) {
    await goToTime(page, time);
    await expect.poll(() => pictures(page, 4)).toEqual(Array(4).fill(shown));
  }
});
