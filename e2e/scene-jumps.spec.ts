import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";

test("a jump into a scene shows it at the playhead when a scene loads its own GSAP", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scene jumps", width: 640, height: 360, duration: 12 },
      })
    ).json(),
  );
  const scenes = join(project.path, "scenes");
  await mkdir(scenes, { recursive: true });
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono"],
    ...["-t", "2", join(scenes, "quiet.wav")],
  ]);
  const scene = (id: string, gsap: string, sound = "") =>
    writeFile(
      join(scenes, `${id}.html`),
      `<template><div data-composition-id="${id}" data-width="640" data-height="360" data-duration="2">
        <div class="box" style="width:40px;height:40px;background:lime"></div>${sound}${gsap}
        <script>window.__timelines["${id}"] = gsap.timeline({ paused: true }).fromTo('[data-composition-id="${id}"] .box', { x: 0 }, { x: 400, duration: 2, ease: "none" });</script>
      </div></template>`,
    );
  const ownGsap = '<script src="../assets/vendor/gsap.min.js"></script>';
  await scene("plain", "");
  await scene("first", ownGsap);
  await scene(
    "late",
    ownGsap,
    '<audio id="quiet" class="clip" src="quiet.wav" data-start="0" data-duration="2" data-track-index="0"></audio>',
  );
  const mount = (id: string, track: number, start: number, duration: number) =>
    `<div id="${id}-clip" class="clip" data-composition-id="${id}" data-composition-src="scenes/${id}.html" data-start="${start}" data-duration="${duration}" data-track-index="${track}"></div>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="12">
      ${mount("plain", 1, 0, 12)}${mount("first", 0, 2, 2)}${mount("late", 0, 8, 2)}
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  const preview = page.frameLocator("iframe[data-live]");
  // The runtime measures the film again 100 ms after any sound or video has loaded.
  const soundLoads = async () => {
    await preview
      .locator("#quiet")
      .evaluate((sound) => sound.dispatchEvent(new Event("loadedmetadata")));
    await page.waitForTimeout(400);
  };
  await seekFrame(page, 255);
  await soundLoads();
  await seekFrame(page, 270);
  await soundLoads();
  expect(
    await preview
      .locator("#late-clip .box")
      .evaluate((box) => new DOMMatrix(getComputedStyle(box).transform).m41),
  ).toBeCloseTo(200, 0);
});
