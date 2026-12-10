import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { menuRow } from "./menus";
import { createPositionProject } from "./position-helpers";

/** A 1920 x 1080 frame with a marker in the upper right and a title in the lower left. */
const composition = `<!doctype html><html><head><style>
html,body{margin:0;background:#142039}
main{position:relative;width:1920px;height:1080px;overflow:hidden}
.clip{position:absolute}
#shot{inset:0;background:#24406b}
#title{left:120px;top:900px;width:400px;height:100px;background:#d9482b}
#mark{left:1600px;top:120px;width:80px;height:80px;background:#3bd16f}
</style></head><body>
<main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="4">
<div id="shot" class="clip" data-start="0" data-duration="4" data-track-index="0" data-label="Shot"></div>
<div id="title" class="clip" data-start="0" data-duration="4" data-track-index="1" data-label="Title"></div>
<div id="mark" class="clip" data-start="0" data-duration="4" data-track-index="2" data-label="Mark"></div>
</main>
</body></html>`;

async function open(page: Page, request: APIRequestContext) {
  const project = await createPositionProject(
    request,
    { name: "Viewer zoom", width: 1920, height: 1080, duration: 4 },
    composition,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const stage = await page.locator(".edit-stage").boundingBox();
  if (!stage) throw new Error("Stage missing");
  return stage;
}

async function pictureBox(page: Page) {
  const box = await page.locator(".edit-picture").boundingBox();
  if (!box) throw new Error("Picture missing");
  return box;
}

/** The composition pixel under a page point. */
async function compositionAt(page: Page, x: number, y: number) {
  const box = await pictureBox(page);
  const scale = box.width / 1920;
  return { x: (x - box.x) / scale, y: (y - box.y) / scale };
}

async function choose(page: Page, label: string) {
  await (await menuRow(page, "Viewer", label)).click();
  await expect(page.locator(".shell-fit")).toHaveText(label);
}

async function drag(
  page: Page,
  from: { x: number; y: number },
  by: { x: number; y: number },
  button: "left" | "middle",
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button });
  await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 5 });
  await page.mouse.up({ button });
}

test("the zoom menu steps through Fit, 50%, 100%, 200% and 400%", async ({
  page,
  request,
}) => {
  const stage = await open(page, request);
  const fit = await pictureBox(page);
  expect(fit.width).toBeLessThan(stage.width);
  for (const percent of [50, 100, 200, 400]) {
    await choose(page, `${percent}%`);
    expect((await pictureBox(page)).width).toBe((1920 * percent) / 100);
  }
  // A zoomed picture opens on the composition's middle, between the 12px top margin and the
  // programme rail's zone.
  const zone = await page
    .locator(".edit-stage")
    .evaluate((element) => parseFloat(getComputedStyle(element).paddingBottom));
  const middle = await compositionAt(
    page,
    stage.x + stage.width / 2,
    stage.y + (12 + stage.height - zone) / 2,
  );
  expect(Math.abs(middle.x - 960)).toBeLessThanOrEqual(1);
  expect(Math.abs(middle.y - 540)).toBeLessThanOrEqual(1);
  await choose(page, "Fit");
  expect(await pictureBox(page)).toEqual(fit);
});

test("Ctrl+wheel zooms about the pointer, and zooming out past the fit returns to Fit", async ({
  page,
  request,
}) => {
  const stage = await open(page, request);
  await choose(page, "100%");
  const pointer = {
    x: stage.x + stage.width * 0.7,
    y: stage.y + stage.height * 0.3,
  };
  const before = await compositionAt(page, pointer.x, pointer.y);
  await page.mouse.move(pointer.x, pointer.y);
  await page.keyboard.down("Control");
  for (let step = 0; step < 4; step++) {
    await page.mouse.wheel(0, -100);
    await page.waitForTimeout(50);
  }
  // Four mouse notches of about 1.27x each.
  await expect(page.locator(".shell-fit")).toHaveText("261%");
  const after = await compositionAt(page, pointer.x, pointer.y);
  expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);

  for (let step = 0; step < 12; step++) {
    await page.mouse.wheel(0, 100);
    await page.waitForTimeout(50);
  }
  await page.keyboard.up("Control");
  await expect(page.locator(".shell-fit")).toHaveText("Fit");
});

test("Space-drag and middle-drag pan a zoomed picture, and a Space tap still plays", async ({
  page,
  request,
}) => {
  const stage = await open(page, request);
  await choose(page, "200%");
  const play = page.getByRole("button", { name: "Play", exact: true });
  const hand = page.locator(".edit-hand");
  const centre = {
    x: stage.x + stage.width / 2,
    y: stage.y + stage.height / 2,
  };
  const start = await pictureBox(page);

  await page.mouse.move(centre.x, centre.y);
  await page.keyboard.down("Space");
  await expect(hand).toBeVisible();
  await drag(page, centre, { x: 150, y: 80 }, "left");
  await page.keyboard.up("Space");
  const panned = await pictureBox(page);
  expect(panned.x - start.x).toBe(150);
  expect(panned.y - start.y).toBe(80);
  // The press panned, so releasing Space leaves playback alone.
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(hand).toHaveCount(0);

  await drag(page, centre, { x: -100, y: -40 }, "middle");
  const middle = await pictureBox(page);
  expect(middle.x - panned.x).toBe(-100);
  expect(middle.y - panned.y).toBe(-40);

  // The stage holds the pointer during a pan, so it carries the cursor.
  await page.mouse.move(centre.x, centre.y);
  await page.mouse.down({ button: "middle" });
  await expect(page.locator(".edit-stage")).toHaveCSS("cursor", "grabbing");
  await page.mouse.up({ button: "middle" });

  // The picture's edge stops at the stage's edge.
  await drag(page, centre, { x: 5000, y: 5000 }, "middle");
  const edge = await pictureBox(page);
  expect(edge.x).toBe(stage.x);
  expect(edge.y).toBe(stage.y + 12);

  await page.mouse.move(centre.x, centre.y);
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
});

test("the selection outline stays on its clip while the picture is panned", async ({
  page,
  request,
}) => {
  const stage = await open(page, request);
  await choose(page, "200%");
  const centre = {
    x: stage.x + stage.width / 2,
    y: stage.y + stage.height / 2,
  };
  // Bring the lower-left title into view, then select it on the picture.
  await drag(page, centre, { x: 2000, y: -2000 }, "middle");
  const box = await pictureBox(page);
  await page.mouse.click(box.x + 320 * 2, box.y + 950 * 2);
  const outline = page.locator(".edit-select-outline");
  await expect(outline).toHaveAttribute("data-outlined", "title");

  /** The outline's box in composition pixels; the line sits one screen pixel outside it. */
  const outlined = async () => {
    const picture = await pictureBox(page);
    const edges = outline.locator("i");
    const top = (await edges.nth(4).boundingBox())!;
    const left = (await edges.nth(6).boundingBox())!;
    return {
      left: (top.x + 1 - picture.x) / 2,
      top: (top.y + 1 - picture.y) / 2,
      width: (top.width - 2) / 2,
      height: (left.height - 2) / 2,
    };
  };
  const expectOnTitle = async () => {
    const actual = await outlined();
    const expected = { left: 120, top: 900, width: 400, height: 100 };
    for (const [key, value] of Object.entries(expected))
      expect(
        Math.abs(actual[key as keyof typeof actual] - value),
        key,
      ).toBeLessThanOrEqual(1);
  };
  await expectOnTitle();

  await page.mouse.move(centre.x, centre.y);
  await page.keyboard.down("Space");
  await drag(page, centre, { x: -200, y: 120 }, "left");
  await page.keyboard.up("Space");
  expect((await pictureBox(page)).x).toBe(box.x - 200);
  await expectOnTitle();
});

test("Space over a zoomed picture types into an open note instead of panning or playing", async ({
  page,
  request,
}) => {
  const stage = await open(page, request);
  await choose(page, "200%");
  const centre = {
    x: stage.x + stage.width / 2,
    y: stage.y + stage.height / 2,
  };
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.mouse.click(centre.x, centre.y);
  const field = page.getByLabel("What should change?");
  await field.fill("Keep");
  await page.getByRole("button", { name: /^Select/ }).click();
  await page.mouse.move(centre.x - 200, centre.y - 100);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await page.keyboard.down("Space");
  await expect(page.locator(".edit-hand")).toHaveCount(0);
  await page.keyboard.up("Space");
  expect(await play.getAttribute("aria-pressed")).toBe("false");
  await page.keyboard.type("it");
  await expect(field).toHaveValue("Keep it");
  await expect(play).toHaveAttribute("aria-pressed", "false");

  // Fullscreen keeps the draft but hides it, so Space is the hand again.
  await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
  const full = (await page.locator(".edit-stage").boundingBox())!;
  const middle = { x: full.x + full.width / 2, y: full.y + full.height / 2 };
  await page.mouse.move(middle.x, middle.y);
  const before = await pictureBox(page);
  await page.keyboard.down("Space");
  await drag(page, middle, { x: 120, y: 60 }, "left");
  await page.keyboard.up("Space");
  expect((await pictureBox(page)).x - before.x).toBe(120);
  expect(await play.getAttribute("aria-pressed")).not.toBe("true");
});
