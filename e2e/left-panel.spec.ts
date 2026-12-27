import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test.use({ leftLayout: null });

test("the left column is the Agent at full height, switches panels without losing a draft, and remembers its layout", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Left panel" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const work = page.getByRole("region", { name: "Project workspace" });
  const media = page.getByRole("region", { name: "Media" });
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  const tabs = page.getByRole("navigation", { name: "Workspace panels" });
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(composer).toBeVisible();
  await expect(media).toBeHidden();

  // The Agent runs from under the project's row to the window's foot, its composer at the bottom.
  const head = (await page.locator(".shell-head-left").boundingBox())!;
  const column = (await work.boundingBox())!;
  const bar = (await page.locator(".edit-page > .shell-bar").boundingBox())!;
  expect(column.y).toBeLessThanOrEqual(head.y + head.height + 8);
  const timelineBox = (await timeline.boundingBox())!;
  expect(column.y + column.height).toBe(timelineBox.y + timelineBox.height);
  expect(column.y + column.height).toBeGreaterThan(bar.y + bar.height);
  const composerBox = (await composer.boundingBox())!;
  expect(
    column.y + column.height - (composerBox.y + composerBox.height),
  ).toBeLessThan(80);

  await composer.fill("Tighten the opening");
  for (const name of ["Review", "Script"]) {
    await tabs.getByRole("button", { name, exact: true }).click();
    await expect(
      tabs.getByRole("button", { name, exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(composer).toBeHidden();
    expect((await work.boundingBox())!.height).toBe(column.height);
  }
  await tabs.getByRole("button", { name: "Media", exact: true }).click();
  await expect(media).toBeVisible();
  const mediaBox = (await media.boundingBox())!;
  // Media fills the column's body under the tabs, inside the same panel.
  expect(mediaBox.x).toBeGreaterThan(column.x);
  expect(mediaBox.x + mediaBox.width).toBeLessThan(column.x + column.width);
  expect(mediaBox.y + mediaBox.height).toBeGreaterThan(
    column.y + column.height - 4,
  );
  await tabs.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(composer).toHaveValue("Tighten the opening");

  // Media above: the split workspace, Media over the Agent, kept across a reload.
  const split = page.getByRole("button", { name: "Media above" });
  const splitAt = await split.boundingBox();
  await split.click();
  await expect(split).toHaveAttribute("aria-pressed", "true");
  // It stays under the pointer, so a second press goes back.
  expect(await split.boundingBox()).toEqual(splitAt);
  await expect(
    tabs.getByRole("button", { name: "Media", exact: true }),
  ).toHaveCount(0);
  await expect(media).toBeVisible();
  expect((await media.boundingBox())!.y).toBeLessThan(
    (await work.boundingBox())!.y,
  );
  await page.reload();
  await expect(media).toBeVisible();
  await expect(split).toHaveAttribute("aria-pressed", "true");
  await split.click();
  await expect(media).toBeHidden();
  await page.reload();
  await expect(composer).toBeVisible();
  await expect(media).toBeHidden();
});

test("the left column closes from the header and its keys, and Media's key opens it again", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Closed left panel" },
      })
    ).json(),
  );
  await page.addInitScript(() => {
    if (localStorage.getItem("cutroom.leftWidth") === null)
      localStorage.setItem("cutroom.leftWidth", "400");
  });
  await page.goto(`/#project/${project.id}`);
  const work = page.getByRole("region", { name: "Project workspace" });
  const media = page.getByRole("region", { name: "Media" });
  const toggle = page.getByRole("button", { name: "Left panel", exact: true });
  const timeline = page.getByRole("region", { name: "Timeline" });
  // A width set before keeps applying.
  await expect.poll(async () => (await work.boundingBox())?.width).toBe(400);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  const toggleAt = await toggle.boundingBox();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(work).toBeHidden();
  await expect(toggle).toBeFocused();
  expect(await toggle.boundingBox()).toEqual(toggleAt);
  await expect(page.getByRole("button", { name: "Media above" })).toHaveCount(
    0,
  );
  // The timeline takes the window, and the project's row covers none of the editor's controls.
  const box = (await timeline.boundingBox())!;
  expect(box.x).toBeLessThan(12);
  for (const name of ["Export", "Inspector"]) {
    const control = page.getByRole("button", { name, exact: true });
    expect(
      await control.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        return button.contains(
          document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          ),
        );
      }),
    ).toBe(true);
  }
  // The picture never reaches under the project's row.
  const head = (await page.locator(".shell-head-left").boundingBox())!;
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  expect(
    picture.y >= head.y + head.height || picture.x >= head.x + head.width,
  ).toBe(true);

  await page.reload();
  await expect(work).toBeHidden();
  await page.locator(".tl-ruler").click({ position: { x: 40, y: 12 } });
  await page.keyboard.press("Control+2");
  await expect(media).toBeVisible();
  await expect(
    media.getByRole("button", { name: "Import media" }),
  ).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await work.boundingBox())?.width).toBe(400);
});

const covers = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).evaluate((button) => {
    const control = button.getBoundingClientRect();
    const picture = document
      .querySelector(".edit-picture")!
      .getBoundingClientRect();
    return (
      control.left < picture.right &&
      picture.left < control.right &&
      control.top < picture.bottom &&
      picture.top < control.bottom
    );
  });

test("Focus opens with the inspector closed, Export over a picture as large as with it open, and keeps a saved choice", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "First Focus" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const work = page.getByRole("region", { name: "Project workspace" });
  const toggle = page.getByRole("button", { name: "Inspector", exact: true });
  const picture = page.locator(".edit-picture");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await work.boundingBox())?.width).toBe(410);
  // The picture starts level with the side panel, below Export and the toggle.
  await expect.poll(async () => (await picture.boundingBox())?.y).toBe(52);
  const fitted = (await picture.boundingBox())!;
  expect(await covers(page, "Export")).toBe(false);
  expect(await covers(page, "Inspector")).toBe(false);

  await toggle.click();
  await expect(page.locator(".clip-inspector")).toBeVisible();
  await toggle.click();
  await expect
    .poll(async () => (await picture.boundingBox())?.width)
    .toBe(fitted.width);
  expect(await covers(page, "Export")).toBe(false);

  // A choice made before wins over the first-use default.
  await page.evaluate(() => localStorage.setItem("cutroom.inspector", "true"));
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".clip-inspector")).toBeVisible();
});

test("files dragged from outside onto the Agent open Media and import there, and a text drag leaves the Agent alone", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Focus drop" },
      })
    ).json(),
  );
  const tone = join(project.path, "..", `${project.id}-tone.wav`);
  await promisify(execFile)("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "1",
    "-y",
    tone,
  ]);
  const bytes = [...(await readFile(tone))];
  await page.goto(`/#project/${project.id}`);
  const media = page.getByRole("region", { name: "Media", exact: true });
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.fill("Keep this draft");

  const words = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "a line of script");
    return transfer;
  });
  await composer.dispatchEvent("dragenter", { dataTransfer: words });
  await expect(media).toBeHidden();
  await expect(composer).toBeVisible();

  // Chromium offers an image dragged within the page as Files; it is not an import.
  const image = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["png"], "frame.png", { type: "image/png" }));
    return transfer;
  });
  await composer.dispatchEvent("dragstart", { dataTransfer: image });
  await composer.dispatchEvent("dragenter", { dataTransfer: image });
  await expect(media).toBeHidden();
  expect(
    await page.locator(".media-panel").evaluate(
      (panel, dataTransfer) =>
        panel.dispatchEvent(
          new DragEvent("dragover", {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        ),
      image,
    ),
  ).toBe(true);
  await composer.dispatchEvent("dragend", { dataTransfer: image });

  const files = await page.evaluateHandle((data) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array(data)], "room tone.wav", { type: "audio/wav" }),
    );
    return transfer;
  }, bytes);
  await composer.dispatchEvent("dragenter", { dataTransfer: files });
  await expect(media).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Workspace panels" })
      .getByRole("button", { name: "Media", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  // The rest of the drag lands on Media, which imports with its own checks.
  await media.dispatchEvent("dragover", { dataTransfer: files });
  await media.dispatchEvent("drop", { dataTransfer: files });
  await expect(
    media.getByRole("listitem").filter({ hasText: "room tone" }),
  ).toBeVisible();
  await stat(join(project.path, "assets", "room tone.wav"));

  await page
    .getByRole("navigation", { name: "Workspace panels" })
    .getByRole("button", { name: "Agent", exact: true })
    .click();
  await expect(composer).toHaveValue("Keep this draft");
});

test("Tab from the Media tab goes into the Media it shows", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Focus keys" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const tab = page
    .getByRole("navigation", { name: "Workspace panels" })
    .getByRole("button", { name: "Media", exact: true });
  await tab.click();
  await tab.focus();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("region", { name: "Media", exact: true }).locator(":focus"),
  ).toHaveCount(1);
});

test("Ctrl+1 brings the keyboard to the left panel's tabs, and the arrows switch panels without losing the draft", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Tab keys" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const tabs = page.getByRole("navigation", { name: "Workspace panels" });
  const tab = (name: string) => tabs.getByRole("button", { name, exact: true });
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.fill("Keep this draft");

  await page.keyboard.press("Control+1");
  await expect(tab("Agent")).toBeFocused();
  // Only the shown panel's tab is a Tab stop, so Tab goes into that panel.
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("region", { name: "Project workspace" }).locator(":focus"),
  ).toHaveCount(1);
  await expect(tabs.locator(":focus")).toHaveCount(0);
  await page.keyboard.press("Shift+Tab");
  await expect(tab("Agent")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tab("Review")).toBeFocused();
  await expect(tab("Review")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tab("Script")).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Left panel" }).click();
  await page.keyboard.press("Control+1");
  await expect(tab("Script")).toBeFocused();
  await page.keyboard.press("End");
  await expect(tab("Media")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tab("Agent")).toBeFocused();
  await expect(composer).toHaveValue("Keep this draft");
});

test("a long project name shows whole, and the buttons after it stay put in every layout", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "How I edit a full video" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const name = page.locator(".project-switcher span");
  await expect(name).toHaveText("How I edit a full video");
  const cut = () => name.evaluate((e) => e.scrollWidth - e.clientWidth);
  const toggle = page.getByRole("button", { name: "Left panel", exact: true });
  const above = page.getByRole("button", { name: "Media above" });
  const toggleAt = await toggle.boundingBox();
  const aboveAt = await above.boundingBox();
  expect(await cut()).toBe(0);

  await above.click();
  await expect(above).toHaveAttribute("aria-pressed", "true");
  expect(await cut()).toBe(0);
  expect(await toggle.boundingBox()).toEqual(toggleAt);
  expect(await above.boundingBox()).toEqual(aboveAt);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(await cut()).toBe(0);
  expect(await toggle.boundingBox()).toEqual(toggleAt);
});

test("the column's default width follows the layout within a session, as a reload would give it", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Session widths" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const work = page.getByRole("region", { name: "Project workspace" });
  const picture = page.locator(".edit-picture");
  await expect.poll(async () => (await work.boundingBox())?.width).toBe(410);
  await expect.poll(async () => (await picture.boundingBox())?.y).toBe(52);
  const fitted = (await picture.boundingBox())!;

  // Media above has its own default width; its button and the toggle stay under the pointer.
  const split = page.getByRole("button", { name: "Media above" });
  const toggle = page.getByRole("button", { name: "Left panel", exact: true });
  const splitAt = await split.boundingBox();
  const toggleAt = await toggle.boundingBox();
  await split.click();
  await expect.poll(async () => (await work.boundingBox())?.width).toBe(320);
  expect(await split.boundingBox()).toEqual(splitAt);
  await split.click();
  await expect.poll(async () => (await work.boundingBox())?.width).toBe(410);

  // Hidden, the picture stays below the project's cell and Export and keeps its size.
  await toggle.click();
  await expect(work).toBeHidden();
  expect(await toggle.boundingBox()).toEqual(toggleAt);
  await expect
    .poll(async () => (await picture.boundingBox())?.width)
    .toBe(fitted.width);
  expect(await covers(page, "Export")).toBe(false);
  const cell = (await page.locator(".shell-head-left").boundingBox())!;
  expect((await picture.boundingBox())!.y).toBeGreaterThan(
    cell.y + cell.height,
  );
  await page.reload();
  await expect
    .poll(async () => (await picture.boundingBox())?.width)
    .toBe(fitted.width);

  await toggle.click();
  await split.click();
  await page.reload();
  await expect.poll(async () => (await work.boundingBox())?.width).toBe(320);
  expect(await split.boundingBox()).toEqual(splitAt);
  expect(
    await page.evaluate(() => localStorage.getItem("cutroom.leftWidth")),
  ).toBeNull();
});
