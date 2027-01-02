import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

const gsap =
  '<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>';
const cdnjsGsap =
  '<script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.2/gsap.min.js" integrity="sha384-d+vyQ0dYcymoP8ndq2hW7FGC50nqGdXUEgoOUGxbbkAJwZqL7h+jKN0GGgn9hFDS" crossorigin="anonymous"></script>';

test("a folder that loads GSAP from the CDN, as stock HyperFrames examples do, plays without a script error", async ({
  page,
  request,
}, testInfo) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Stock example" },
      })
    ).json(),
  );
  const index = [
    `<!doctype html><html><head>${gsap}</head><body>`,
    '<div id="root" data-composition-id="main" data-width="320" data-height="240" data-start="0" data-duration="4">',
    '<div id="panel" style="position:absolute;width:40px;height:40px;background:black"></div>',
    '<div id="scene" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="4" data-track-index="1"></div>',
    '<script>window.__timelines = window.__timelines || {}; const tl = gsap.timeline({ paused: true }); tl.to("#panel", { x: 200, duration: 2, ease: "none" }, 0); window.__timelines["main"] = tl;</script>',
    "</div></body></html>",
  ].join("\n");
  const scene = [
    '<template id="scene-template"><div data-composition-id="scene" data-width="320" data-height="240">',
    '<p id="words" style="opacity:0">Words</p>',
    cdnjsGsap,
    '<script>window.__timelines = window.__timelines || {}; const tl = gsap.timeline({ paused: true }); tl.to("#words", { opacity: 1, duration: 2, ease: "none" }, 0); window.__timelines["scene"] = tl;</script>',
    "</div></template>",
  ].join("\n");
  await mkdir(join(project.path, "compositions"));
  await Promise.all([
    writeFile(join(project.path, "index.html"), index),
    writeFile(join(project.path, "compositions/scene.html"), scene),
  ]);

  const thumbnail = await request.get(
    `/api/projects/${project.id}/thumbnail/index.html?t=1&format=png&output=source`,
  );
  expect(thumbnail.status(), await thumbnail.text()).toBe(200);

  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".project-switcher")).toHaveText("Stock example");
  const frame = page.frameLocator("iframe[data-live]");
  await page.getByRole("button", { name: /^Current time/ }).click();
  const time = page.getByRole("textbox", { name: "Go to time" });
  await time.pressSequentially("00000100");
  await time.press("Enter");
  await expect(frame.locator("#panel")).toHaveCSS(
    "transform",
    "matrix(1, 0, 0, 1, 100, 0)",
  );
  await expect(frame.locator("#words")).toHaveCSS("opacity", "0.5");
  await expect(page.locator(".shell-notice [role=alert]")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("stock-example.png") });
  expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(index);
});
