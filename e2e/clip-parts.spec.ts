import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { historyStep } from "./menus";
import { scrubHandle, seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";

const sizes = {
  landscape: { width: 640, height: 360 },
  portrait: { width: 360, height: 640 },
};

const html = ({
  width,
  height,
}: {
  width: number;
  height: number;
}) => `<!doctype html><html><head><style>html,body{margin:0}
#main{position:relative;width:${width}px;height:${height}px;background:#101318;color:#fff;font-family:sans-serif;overflow:hidden}
#card{position:absolute;left:30px;top:40px;width:300px;height:200px}
.plate{position:absolute;inset:0;background:#26324a}
.label{position:absolute;left:20px;top:20px;margin:0;font-size:24px}
#price{position:absolute;left:20px;top:90px;margin:0;font-size:48px}
#wash{position:absolute;inset:0}
.badge{position:absolute;right:10px;bottom:10px;width:60px;height:40px;background:#a34}
</style><script src="assets/vendor/gsap.min.js"></script></head><body>
<main id="main" data-composition-id="main" data-no-timeline data-width="${width}" data-height="${height}" data-fps="30" data-duration="4">
<div id="wash" class="clip" data-start="0" data-duration="4" data-track-index="0"><div class="badge"></div></div>
<div id="card" class="clip" data-timeline-label="Price card" data-start="0" data-duration="4" data-track-index="1"><div class="plate"></div><p class="label">Monthly</p><p id="price">$12</p></div>
</main></body></html>`;

async function open(
  page: Page,
  request: APIRequestContext,
  size = sizes.landscape,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Price card", ...size, duration: 4 },
      })
    ).json(),
  );
  const file = join(project.path, "index.html");
  await writeFile(file, html(size));
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await seekFrame(page, 30);
  return {
    file,
    steps: async () =>
      z
        .object({
          entries: z.array(
            z.object({ label: z.string(), undone: z.boolean() }),
          ),
        })
        .parse(
          await (
            await request.get(`/api/cutroom/projects/${project.id}/history`)
          ).json(),
        )
        .entries.flatMap(({ label, undone }) =>
          !undone && label.startsWith("Edit ") ? [label] : [],
        ),
  };
}

/** Where the shown picture draws an element, in page coordinates. */
async function drawn(page: Page, target: Locator) {
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const box = await target.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height, frame: innerWidth };
  });
  const scale = picture.width / box.frame;
  return {
    x: picture.x + box.x * scale,
    y: picture.y + box.y * scale,
    width: box.width * scale,
    height: box.height * scale,
  };
}
const centre = ({ x, y, width, height }: NonNullable<Box>) => ({
  x: x + width / 2,
  y: y + height / 2,
});
type Box = Awaited<ReturnType<Locator["boundingBox"]>>;
const outline = (page: Page) =>
  page.locator(".edit-select-outline:not([hidden])");
/** The outline's inner line hugs what it marks from one screen pixel outside. */
const expectOutlined = (page: Page, target: Locator) =>
  expect(async () => {
    const around = await drawn(page, target);
    const edges = page.locator(".edit-select-outline i");
    const top = (await edges.nth(4).boundingBox())!;
    const left = (await edges.nth(6).boundingBox())!;
    for (const [at, wanted] of [
      [left.x + 1, around.x],
      [top.y + 1, around.y],
      [top.width - 2, around.width],
      [left.height - 2, around.height],
    ] as const)
      expect(Math.abs(at - wanted)).toBeLessThanOrEqual(2);
  }).toPass({ timeout: 10_000 });

for (const [shape, size] of Object.entries(sizes))
  test(`a double-click picks a still part of a ${shape} graphic, and its words and look save as one step each`, async ({
    page,
    request,
  }) => {
    const { file, steps } = await open(page, request, size);
    const saved = html(size);
    const inspector = page.getByRole("complementary", { name: "Inspector" });
    const picture = page.frameLocator("iframe[data-live]");
    const label = picture.locator(".label");
    const price = picture.locator("#price");

    const at = centre(await drawn(page, label));
    await page.mouse.click(at.x, at.y);
    await expectOutlined(page, picture.locator("#card"));
    await page.mouse.dblclick(at.x, at.y);
    await expect(inspector.locator(".inspector-clip strong")).toHaveText(
      "Monthly",
    );
    await expectOutlined(page, label);
    expect(await readFile(file, "utf8")).toBe(saved);

    // Typing shows at once and saves once.
    const words = inspector.getByRole("textbox", { name: "Text", exact: true });
    await words.fill("Yearly");
    await expect(label).toHaveText("Yearly");
    expect(await readFile(file, "utf8")).toBe(saved);
    await words.press("Enter");
    await expect.poll(steps).toEqual(["Edit layer text"]);
    const worded = saved.replace("Monthly", "Yearly");
    expect(await readFile(file, "utf8")).toBe(worded);

    // A size drag shows before it is let go, and Esc in the middle of one puts it back.
    const handle = centre(
      (await (await scrubHandle(page, "Size")).boundingBox())!,
    );
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(handle.x + 40, handle.y, { steps: 4 });
    await expect(label).toHaveCSS("font-size", "64px");
    await page.keyboard.press("Escape");
    await expect(label).toHaveCSS("font-size", "24px");
    await page.mouse.up();
    expect(await readFile(file, "utf8")).toBe(worded);
    const size_ = inspector.getByRole("textbox", { name: "Size", exact: true });
    await size_.fill("32");
    await size_.press("Enter");
    await expect(label).toHaveCSS("font-size", "32px");
    await expect.poll(steps).toEqual(["Edit layer text", "Edit part style"]);
    expect(await readFile(file, "utf8")).toBe(
      worded.replace(
        '<p class="label">',
        '<p class="label" style="font-size: 32px">',
      ),
    );

    // One click picks another part while inside the clip.
    const other = centre(await drawn(page, price));
    await page.mouse.click(other.x, other.y);
    await expect(inspector.locator(".inspector-clip strong")).toHaveText("$12");
    await expectOutlined(page, price);

    await historyStep(page, "Undo");
    await expect(label).toHaveCSS("font-size", "24px");
    await historyStep(page, "Undo");
    await expect(label).toHaveText("Monthly");
    expect(await readFile(file, "utf8")).toBe(saved);
  });

test("Esc goes back from a part to its clip, and neither Delete nor a drag touches the whole clip", async ({
  page,
  request,
}) => {
  const { file, steps } = await open(page, request);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const picture = page.frameLocator("iframe[data-live]");
  const price = picture.locator("#price");
  const name = inspector.locator(".inspector-clip strong");
  const at = centre(await drawn(page, price));
  await page.mouse.dblclick(at.x, at.y);
  await expect(name).toHaveText("$12");
  // Picking a part leaves the keyboard with the editor.
  await page.keyboard.press("Delete");
  await expect(page.getByText("Only whole clips can be removed")).toBeVisible();
  await page.keyboard.press("Control+x");
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 60, at.y + 30, { steps: 4 });
  await page.mouse.up();
  await expect(
    page.getByText("Press Esc to move the whole clip"),
  ).toBeVisible();
  await expect(name).toHaveText("$12");
  expect(await steps()).toEqual([]);
  expect(await readFile(file, "utf8")).toBe(html(sizes.landscape));

  await page.keyboard.press("Escape");
  await expect(name).toHaveText("Price card");
  await expectOutlined(page, picture.locator("#card"));
  await page.keyboard.press("Escape");
  await expect(outline(page)).toHaveCount(0);

  // A second double-click, on the part already picked, edits its words.
  await page.mouse.dblclick(at.x, at.y);
  await expect(name).toHaveText("$12");
  await page.mouse.dblclick(at.x, at.y);
  await expect(
    inspector.getByRole("textbox", { name: "Text", exact: true }),
  ).toBeFocused();
});

test("the Parts list picks a part something covers, and Style changes only that part", async ({
  page,
  request,
}) => {
  const { file } = await open(page, request);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const picture = page.frameLocator("iframe[data-live]");
  await page.locator('.tl-lanes [data-clip="card"]').click();
  const parts = inspector.getByRole("region", { name: "Parts" });
  await expect(parts.getByRole("button")).toHaveText([
    "plateBox",
    "MonthlyText",
    "$12Text",
  ]);
  await parts.getByRole("button", { name: "plate" }).click();
  await expectOutlined(page, picture.locator(".plate"));
  const opacity = inspector.getByRole("textbox", {
    name: "Opacity",
    exact: true,
  });
  await opacity.fill("50");
  await opacity.press("Enter");
  await expect(picture.locator(".plate")).toHaveCSS("opacity", "0.5");
  await expect
    .poll(() => readFile(file, "utf8"))
    .toBe(
      html(sizes.landscape).replace(
        '<div class="plate">',
        '<div class="plate" style="opacity: 0.5">',
      ),
    );
  await inspector.getByRole("button", { name: "Back to Price card" }).click();
  await expect(inspector.locator(".inspector-clip strong")).toHaveText(
    "Price card",
  );
});

test("a full-frame graphic picks the part under a double-click and goes full screen where there is none", async ({
  page,
  request,
}) => {
  await open(page, request);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const picture = page.frameLocator("iframe[data-live]");
  const badge = centre(await drawn(page, picture.locator(".badge")));
  await page.mouse.dblclick(badge.x, badge.y);
  await expect(inspector.locator(".inspector-clip strong")).toHaveText("badge");
  await page.keyboard.press("Escape");
  await page.mouse.dblclick(badge.x, badge.y - 200);
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement !== null))
    .toBe(true);
});

test("an edit is refused when another element has taken the part's place, and a reload lets that part go", async ({
  page,
  request,
}) => {
  const { file, steps } = await open(page, request);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const picture = page.frameLocator("iframe[data-live]");
  const name = inspector.locator(".inspector-clip strong");
  const notice = page.getByText("Not saved. This part changed.");
  const before = html(sizes.landscape);
  const added = before.replace(
    '<p class="label">',
    '<p class="label">New</p>$&',
  );
  const pick = async () => {
    await inspector
      .getByRole("region", { name: "Parts" })
      .getByRole("button", { name: "Monthly" })
      .click();
    await expect(name).toHaveText("Monthly");
  };
  const size = inspector.getByRole("textbox", { name: "Size", exact: true });

  // An agent adds an element after the part was shown and just before its edit saves.
  await page.locator('.tl-lanes [data-clip="card"]').click();
  await pick();
  let saving = false;
  await page.route("**/layer-text?*", async (route) => {
    if (saving) {
      saving = false;
      await writeFile(file, added);
    }
    await route.continue();
  });
  saving = true;
  await size.fill("32");
  await size.press("Enter");
  await expect(name).toHaveText("Price card");
  await expect(picture.locator(".label")).toHaveText(["New", "Monthly"]);
  await expect(notice).toBeVisible();
  expect(await readFile(file, "utf8")).toBe(added);
  expect(await steps()).toEqual([]);

  // The same change while the part is only picked.
  await pick();
  await writeFile(file, before);
  await expect(picture.locator(".label")).toHaveText(["Monthly"]);
  await expect(name).toHaveText("Price card");

  await expect(
    page.getByText("This part changed. Pick it again to edit it.", {
      exact: true,
    }),
  ).toBeVisible();

  // New words in the same place are still the same part.
  await pick();
  await writeFile(file, before.replace("Monthly", "Weekly"));
  await expect(name).toHaveText("Weekly");
  await size.fill("32");
  await size.press("Enter");
  await expect.poll(steps).toEqual(["Edit part style"]);
  expect(await readFile(file, "utf8")).toBe(
    before.replace(
      '<p class="label">Monthly',
      '<p class="label" style="font-size: 32px">Weekly',
    ),
  );
});
