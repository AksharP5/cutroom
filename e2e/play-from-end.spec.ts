import { execFile } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Route } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("Space at the end plays from the start when a scene there changes while the sound is still loading", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Play from the end", width: 640, height: 360 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i"],
    "sine=frequency=440:duration=40",
    join(project.path, "tone.wav"),
  ]);
  await mkdir(join(project.path, "compositions"));
  // Captions load their overrides only on a page with GSAP.
  await mkdir(join(project.path, "assets", "vendor"), { recursive: true });
  await copyFile(
    fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
    join(project.path, "assets", "vendor", "gsap.min.js"),
  );
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    `<template><div data-composition-id="intro" data-width="640" data-height="360" data-duration="5"><p class="caption-group" style="color:#fff"><span>Intro</span></p></div></template>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body style="margin:0;background:#111"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="40" data-fps="30">
<div id="intro-host" class="clip" data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="0" data-duration="5" data-track-index="0" data-width="640" data-height="360"></div>
<audio id="tone" src="tone.wav" data-start="0" data-duration="40" data-track-index="1"></audio>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const now = page.getByRole("button", { name: /^Current time/ });
  const preview = page.frameLocator("iframe[data-live]");
  const intro = preview.locator("#intro-host");

  await page.keyboard.press("End");
  await expect(now).toHaveText(/^00:00:\s*39:\s*29$/);
  // Away from the intro, its scene is unmounted until playback comes back to it.
  await expect(intro).toHaveAttribute("data-hf-parked-scene");
  // The intro mounts without its caption overrides, which wait here and change it once they load.
  let mounting: (route: Route) => void;
  const overrides = new Promise<Route>((resolve) => (mounting = resolve));
  await page.route("**/caption-overrides.json", (route) => mounting(route));
  await page.keyboard.press("Space");
  const held = await overrides;
  await expect(now).toHaveText(/^00:00:\s*00:\s*(?!00)\d{2}$/);
  // Then the sound reports too little data ahead, as one still loading does, so playback holds.
  const tone = preview.locator("#tone");
  await tone.evaluate((element) =>
    Object.defineProperty(element, "readyState", {
      configurable: true,
      get: () => HTMLMediaElement.HAVE_METADATA,
    }),
  );
  await expect
    .poll(() =>
      preview
        .locator("body")
        .evaluate(() =>
          (
            window as { __player?: { isPlaying(): boolean } }
          ).__player?.isPlaying(),
        ),
    )
    .toBe(false);
  await held.fulfill({ json: [{ wordIndex: 0, opacity: 0.5 }] });
  await tone.evaluate(async (element) => {
    const runtime = window as unknown as {
      __hfWaitForSeekCompletion(): Promise<void>;
    };
    await runtime.__hfWaitForSeekCompletion();
    delete (element as { readyState?: number }).readyState;
  });
  await expect(now).toHaveText(/^00:00:\s*0[2-9]:/, { timeout: 10_000 });
});

test("Space at the end plays while a scene's caption overrides are stalled, and they show once they arrive", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Stalled overrides", width: 640, height: 360 },
      })
    ).json(),
  );
  await mkdir(join(project.path, "compositions"));
  await mkdir(join(project.path, "assets", "vendor"), { recursive: true });
  await copyFile(
    fileURLToPath(import.meta.resolve("gsap/dist/gsap.min.js")),
    join(project.path, "assets", "vendor", "gsap.min.js"),
  );
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    `<template><div data-composition-id="intro" data-width="640" data-height="360" data-duration="20"><p class="caption-group" style="color:#fff"><span>Intro</span></p></div></template>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body style="margin:0;background:#111"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="40" data-fps="30">
<div id="intro-host" class="clip" data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="0" data-duration="20" data-track-index="0" data-width="640" data-height="360"></div>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const now = page.getByRole("button", { name: /^Current time/ });
  const intro = page.frameLocator("iframe[data-live]").locator("#intro-host");
  await page.keyboard.press("End");
  await expect(now).toHaveText(/^00:00:\s*39:\s*29$/);
  await expect(intro).toHaveAttribute("data-hf-parked-scene");
  let ask: (route: Route) => void;
  const overrides = new Promise<Route>((resolve) => (ask = resolve));
  await page.route("**/caption-overrides.json", (route) => ask(route));

  await page.keyboard.press("Space");
  const held = await overrides;
  await expect(now).toHaveText(/^00:00:\s*0[1-9]:/, { timeout: 5000 });
  await page.keyboard.press("Space");
  const word = intro.locator(".caption-group span").last();
  await expect(word).toHaveCSS("opacity", "1");
  await held.fulfill({ json: [{ wordIndex: 0, opacity: 0.5 }] });
  await expect(word).toHaveCSS("opacity", "0.5");
});
