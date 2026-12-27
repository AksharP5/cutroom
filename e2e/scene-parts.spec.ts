import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { historyStep } from "./menus";
import { seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";

const sizes = {
  landscape: { width: 640, height: 360 },
  portrait: { width: 360, height: 640 },
};
type Size = (typeof sizes)["landscape"];

const scene = ({
  width,
  height,
}: Size) => `<template id="promo-template"><div data-composition-id="promo" data-width="${width}" data-height="${height}" data-duration="4">
<div class="canvas"><h1 class="heading">Design without limits</h1><p class="status">Draft</p><svg class="chart" viewBox="0 0 100 40"></svg></div>
<div id="card" class="clip" data-start="0" data-duration="4" data-track-index="1"><b class="price">$12</b></div>
<style>
.canvas{position:absolute;inset:0;background:#14213d;color:#fff;font-family:sans-serif}
.heading{position:absolute;left:20px;top:20px;margin:0;font-size:28px;white-space:nowrap;opacity:0}
.status{position:absolute;left:20px;top:80px;margin:0;font-size:28px}
.chart{position:absolute;left:20px;top:140px;width:200px;height:80px}
#card{position:absolute;left:20px;top:240px;width:200px;height:80px;background:#26324a;color:#fff}
.price{position:absolute;left:10px;top:10px;font:700 40px sans-serif}
</style>
<script>
(() => {
  const root = document.querySelector('[data-composition-id="promo"]');
  const status = root.querySelector(".status");
  status.textContent = "Live";
  status.style.color = "#8ecae6";
  const bar = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  for (const [name, value] of [["class", "bar"], ["width", 100], ["height", 40], ["fill", "#e8bd85"]]) bar.setAttribute(name, value);
  root.querySelector(".chart").appendChild(bar);
  const tl = gsap.timeline({ paused: true });
  tl.to('[data-composition-id="promo"] .heading', { opacity: 1, duration: 0.5 }, 0);
  window.__timelines = window.__timelines || {};
  window.__timelines.promo = tl;
})();
</script></div></template>`;

const main = ({
  width,
  height,
}: Size) => `<!doctype html><html><head><style>html,body{margin:0}
#main{position:relative;width:${width}px;height:${height}px;overflow:hidden}
</style><script src="assets/vendor/gsap.min.js"></script></head><body>
<main id="main" data-composition-id="main" data-no-timeline data-width="${width}" data-height="${height}" data-fps="30" data-duration="4">
<div id="host" data-composition-id="promo" data-composition-src="promo.html" data-start="0" data-duration="4" data-track-index="0" data-width="${width}" data-height="${height}"></div>
</main></body></html>`;

async function open(
  page: Page,
  request: APIRequestContext,
  size: Size = sizes.landscape,
  html = scene(size),
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Promo", ...size, duration: 4 },
      })
    ).json(),
  );
  const file = join(project.path, "promo.html");
  await writeFile(file, html);
  await writeFile(join(project.path, "index.html"), main(size));
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await seekFrame(page, 45);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const picture = page.frameLocator("iframe[data-live]");
  return {
    file,
    inspector,
    picture,
    picked: inspector.locator(".inspector-clip strong"),
    /** Where the shown picture draws an element, in page coordinates. */
    at: async (target: Locator, across = 0.5) => {
      const frame = (await page.locator(".edit-picture").boundingBox())!;
      const box = await target.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height, frame: innerWidth };
      });
      const scale = frame.width / box.frame;
      return [
        frame.x + (box.x + box.width * across) * scale,
        frame.y + (box.y + box.height / 2) * scale,
      ] as const;
    },
  };
}

for (const [shape, size] of Object.entries(sizes))
  test(`a double-click on a title in a ${shape} scene opens it with that title picked, and only that element changes`, async ({
    page,
    request,
  }) => {
    const { file, inspector, picture, picked, at } = await open(
      page,
      request,
      size,
    );
    const heading = picture.locator(".heading");
    await page.mouse.dblclick(...(await at(heading)));
    await expect(picked).toHaveText("Design without limits");
    await expect(
      inspector.getByRole("button", { name: "Back to promo" }),
    ).toBeVisible();
    await expect(heading).toHaveAttribute("data-hf-cutroom-part", "@0.0");
    // The scene shows the moment that was clicked, once the title has faded in.
    await expect(heading).toHaveCSS("opacity", "1");

    const words = inspector.getByRole("textbox", { name: "Text", exact: true });
    await words.fill("Design together");
    await expect(heading).toHaveText("Design together");
    expect(await readFile(file, "utf8")).toBe(scene(size));
    await words.press("Enter");
    const renamed = scene(size).replace("without limits", "together");
    await expect.poll(() => readFile(file, "utf8")).toBe(renamed);

    await inspector.getByRole("checkbox", { name: "Colour" }).check();
    await expect
      .poll(() => readFile(file, "utf8"))
      .toBe(
        renamed.replace(
          'class="heading">',
          'class="heading" style="color: #ffffff">',
        ),
      );
    await historyStep(page, "Undo");
    await expect.poll(() => readFile(file, "utf8")).toBe(renamed);
    await historyStep(page, "Undo");
    await expect.poll(() => readFile(file, "utf8")).toBe(scene(size));
  });

test("in an open scene a click picks any element, and what the script decides says so", async ({
  page,
  request,
}) => {
  const { inspector, picture, picked, at } = await open(page, request);
  await page.mouse.dblclick(...(await at(picture.locator(".heading"))));
  await expect(picked).toHaveText("Design without limits");
  await expect(inspector.getByText("sets this part's opacity")).toBeVisible();
  await expect(
    inspector
      .getByRole("spinbutton", { name: "Opacity" })
      .or(inspector.getByRole("textbox", { name: "Opacity", exact: true })),
  ).toBeDisabled();

  await page.mouse.click(...(await at(picture.locator(".status"), 0.02)));
  await expect(picked).toHaveText("Draft");
  await expect(inspector.getByText("A script sets this text")).toBeVisible();
  await expect(
    inspector.getByText("A script sets this part's colour"),
  ).toBeVisible();
  await expect(
    inspector.getByRole("checkbox", { name: "Colour", exact: true }),
  ).toBeDisabled();
  await expect(
    inspector.getByRole("combobox", { name: "Align" }),
  ).toBeEnabled();
  await expect(
    inspector.getByRole("textbox", { name: "Text", exact: true }),
  ).toBeDisabled();

  await page.mouse.click(...(await at(picture.locator(".bar"))));
  await expect(picked).toHaveText("chart");
  await expect(
    inspector.getByText("A script draws what you clicked"),
  ).toBeVisible();

  // An element inside a clip is still one double-click further in.
  const price = await at(picture.locator(".price"));
  await page.mouse.click(...price);
  await expect(picked).toHaveText("Card");
  await page.mouse.dblclick(...price);
  await expect(picked).toHaveText("$12");

  await page.mouse.dblclick(...(await at(picture.locator(".heading"))));
  await expect(
    inspector.getByRole("textbox", { name: "Text", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const list = inspector.getByRole("region", { name: "Parts", exact: true });
  await expect(list.getByRole("button")).toHaveText([
    "canvasBox",
    "Design without limitsText",
    "DraftText",
    "chartDrawing",
  ]);
  await list.getByRole("button", { name: "Draft" }).click();
  await expect(picked).toHaveText("Draft");
});

test("a double-click on what fills the picture still goes full screen", async ({
  page,
  request,
}) => {
  const { picture, at } = await open(page, request);
  const fullscreen = () =>
    page.evaluate(() => document.fullscreenElement !== null);
  await page.mouse.dblclick(...(await at(picture.locator(".canvas"), 0.9)));
  await expect.poll(fullscreen).toBe(true);
});

test("a scene without clips says where its contents are, and a part is let go when another takes its place", async ({
  page,
  request,
}) => {
  const clipless = scene(sizes.landscape).replace(
    /<div id="card".*<\/div>\n/,
    "",
  );
  const { file, inspector, picture, picked, at } = await open(
    page,
    request,
    sizes.landscape,
    clipless,
  );
  await page.mouse.dblclick(...(await at(picture.locator(".heading"))));
  await expect(picked).toHaveText("Design without limits");
  await expect(page.getByText("No clips here.")).toBeVisible();
  await expect(page.getByText("Drop media here")).toHaveCount(0);
  await page.getByRole("button", { name: "Show parts" }).click();
  const list = inspector.getByRole("region", { name: "Parts", exact: true });
  await list.getByRole("button", { name: "Design without limits" }).click();
  await expect(picked).toHaveText("Design without limits");

  const added = clipless.replace("<h1", "<h1>New</h1><h1");
  await writeFile(file, added);
  await expect(
    page.getByText("This part changed. Pick it again to edit it."),
  ).toBeVisible();
  await expect(list.getByRole("button").nth(1)).toContainText("New");
  expect(await readFile(file, "utf8")).toBe(added);
});
