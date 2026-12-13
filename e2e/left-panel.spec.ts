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
  expect(column.y).toBeLessThan(head.y + head.height + 8);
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
  const head = (await page.locator(".shell-head-left").boundingBox())!;
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  expect(picture.y).toBeGreaterThanOrEqual(head.y + head.height);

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
