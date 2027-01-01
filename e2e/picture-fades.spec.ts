import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

test("corner handles and Ctrl+T fade a picture, and each is one undo step", async ({
  page,
  request,
  baseURL,
}) => {
  const { id, path } = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        headers: { origin: new URL(baseURL!).origin },
        data: { name: "Picture fades", duration: 6 },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=white:s=320x180:r=30:d=8",
    "-pix_fmt",
    "yuv420p",
    join(path, "white.mp4"),
  ]);
  await writeFile(
    join(path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-duration="6" data-fps="30" data-width="320" data-height="180">
      <video id="shot" src="white.mp4" muted data-track-index="0" data-start="0" data-duration="6"></video>
    </main>`,
  );
  const fades = async () => {
    const view = TimelineViewSchema.parse(
      await (
        await request.get(
          `/api/cutroom/projects/${id}/timeline?composition=index.html`,
        )
      ).json(),
    );
    const [clip] = view.timeline.clips;
    return [clip!.pictureFadeIn ?? 0, clip!.pictureFadeOut ?? 0];
  };
  await page.goto(`/#project/${id}`);
  await page.waitForSelector(".edit-stage[data-preview-ready]");
  const shot = page.locator('[data-clip="shot"]');
  await shot.click({ position: { x: 60, y: 40 } });
  await page.keyboard.press("Home");
  await page.keyboard.press("Control+t");
  await expect.poll(fades).toEqual([30, 0]);

  const handle = page.locator('[data-picture-fade="out"]');
  const from = (await handle.boundingBox())!;
  const width = (await shot.boundingBox())!.width;
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;
  const pull = async (frames: number) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - (width * frames) / 180, y, { steps: 5 });
  };
  await pull(60);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await fades()).toEqual([30, 0]);
  await pull(60);
  await page.mouse.up();
  await expect.poll(async () => (await fades())[1]).toBeGreaterThan(55);
  const [, out] = await fades();
  expect(out).toBeLessThan(65);

  await page.keyboard.press("Control+z");
  await expect.poll(fades).toEqual([30, 0]);
  await page.keyboard.press("Control+z");
  await expect.poll(fades).toEqual([0, 0]);
});

test("a jump back into a scene's fade rests on that frame after the playhead has been past the scene", async ({
  page,
  request,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const { id, path } = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        headers: { origin },
        data: { name: "Back into a fade", duration: 6 },
      })
    ).json(),
  );
  await writeFile(
    join(path, "card.html"),
    `<template id="card"><div data-composition-id="card" data-width="320" data-height="180" data-duration="2" style="position:relative;width:320px;height:180px;background:#fff"></div></template>`,
  );
  await writeFile(
    join(path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-duration="6" data-fps="30" data-width="320" data-height="180">
      <div id="scene" class="clip" data-composition-id="card" data-composition-src="card.html" data-track-index="0" data-start="1" data-duration="2" data-width="320" data-height="180"></div>
      <div id="last" class="clip" data-track-index="0" data-start="5" data-duration="1"></div>
    </main>`,
  );
  const { revision } = TimelineViewSchema.parse(
    await (
      await request.get(
        `/api/cutroom/projects/${id}/timeline?composition=index.html`,
      )
    ).json(),
  );
  const faded = await request.post(`/api/cutroom/projects/${id}/commands`, {
    headers: { origin },
    data: {
      composition: "index.html",
      expectedRevision: revision,
      commands: [
        {
          type: "setClip",
          clipId: "scene",
          pictureFadeIn: 20,
          pictureFadeOut: 20,
        },
      ],
    },
  });
  expect(faded.status(), await faded.text()).toBe(200);
  await page.goto(`/#project/${id}`);
  await page.waitForSelector(".edit-stage[data-preview-ready]");
  const jump = async (timecode: string) => {
    await page.locator(".edit-now").click();
    await page.keyboard.type(timecode);
    await page.keyboard.press("Enter");
  };
  const scene = page.frameLocator("iframe.edit-frame").locator("#scene");
  await jump("0500");
  await expect(scene).toBeHidden();
  await jump("0110");
  await expect(scene).toBeVisible();
  // A fade left running would reach its end well within this.
  await page.waitForTimeout(800);
  await expect(scene).toHaveCSS("opacity", "0.5");
});
