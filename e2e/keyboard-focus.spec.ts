import { expect, test } from "./fixtures";
import { menuRow } from "./menus";
import { ProjectSchema } from "../src/shared/project";

test.beforeEach(async ({ page, request }) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Keyboard focus" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.getByRole("button", { name: "Snapping", exact: true }),
  ).toBeVisible();
  // The toolbar draws before the timeline loads; until then edit keys such as M have nothing to edit.
  await expect(page.locator(".tl-ruler")).toBeVisible();
});

test("Space activates a toolbar button reached by keyboard without playing", async ({
  page,
}) => {
  const snapping = page.getByRole("button", { name: "Snapping", exact: true });
  await snapping.click();
  await expect(snapping).toHaveAttribute("aria-pressed", "false");
  // Tab away and back so this is keyboard focus, regardless of pointer-focus policy.
  await snapping.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(snapping).toBeFocused();
  expect(
    await snapping.evaluate((button) => button.matches(":focus-visible")),
  ).toBe(true);
  await page.keyboard.press("Space");
  await expect(snapping).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:00:00",
  );
});

test("Space plays after mouse activation of toolbar and transport buttons", async ({
  page,
}) => {
  const snapping = page.getByRole("button", { name: "Snapping", exact: true });
  const play = page.getByRole("button", { name: "Play", exact: true });
  const now = page.getByRole("button", { name: /^Current time/ });
  await snapping.click();
  await expect(snapping).not.toBeFocused();
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(now).not.toHaveText("00:00:00:00");
  await expect(snapping).toHaveAttribute("aria-pressed", "false");
  await play.click();
  await expect(play).not.toBeFocused();
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
});

test("Space plays after a click on a track's Mute, in its header and in the Mixer", async ({
  page,
}) => {
  const play = page.getByRole("button", { name: "Play", exact: true });
  await (await menuRow(page, "More", "Mixer")).click();
  const header = page.locator(".tl-head.audio").first();
  await header.hover();
  for (const mute of [
    header.getByRole("button", { name: /^Mute / }),
    page
      .getByRole("region", { name: "Mixer" })
      .getByRole("button", { name: /^Mute / })
      .first(),
  ]) {
    const pressed = (await mute.getAttribute("aria-pressed")) !== "true";
    await mute.click();
    await expect(mute).toHaveAttribute("aria-pressed", String(pressed));
    await page.keyboard.press("Space");
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await expect(mute).toHaveAttribute("aria-pressed", String(pressed));
    await page.keyboard.press("Space");
    await expect(play).toHaveAttribute("aria-pressed", "false");
  }
});

test("Space stays native in text fields, dialogs and viewer menus", async ({
  page,
}) => {
  const play = page.getByRole("button", { name: "Play", exact: true });
  const now = page.getByRole("button", { name: /^Current time/ });
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.fill("two");
  await composer.press("Space");
  await expect(composer).toHaveValue("two ");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const file = dialog.getByLabel("File name", { exact: true });
  await file.fill("two");
  await file.press("Space");
  await expect(file).toHaveValue("two ");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Export", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Space");
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("button", { name: "Close dialog", exact: true })
    .focus();
  await page.keyboard.press("Space");
  await expect(dialog).toBeHidden();
  await page.locator(".shell-fit").click();
  const menu = page.getByRole("menu", { name: "Viewer", exact: true });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(now).toHaveText("00:00:00:00");
});

test("Projects to New project focuses the name for immediate typing", async ({
  page,
}, testInfo) => {
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New project", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  await page.screenshot({ path: testInfo.outputPath("new-project-focus.png") });
  await expect(
    dialog.getByLabel("Project name", { exact: true }),
  ).toBeFocused();
  await page.keyboard.type("Keyboard-created project");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Keyboard-created project", exact: true }),
  ).toBeVisible();
});

test("Escape closes Edit marker after Tab moves past Save", async ({
  page,
}, testInfo) => {
  await page.keyboard.press("m");
  const marker = page.locator(".tl-marker");
  await expect(marker).toHaveCount(1);
  await marker.dblclick();
  const editor = page.getByRole("dialog", { name: "Edit marker", exact: true });
  await expect(editor).toBeVisible();
  await editor.getByLabel("Marker name", { exact: true }).fill("Unsaved draft");
  await editor.getByRole("button", { name: "Save", exact: true }).focus();
  await page.keyboard.press("Tab");
  expect(
    await editor.evaluate((element) =>
      element.contains(document.activeElement),
    ),
  ).toBe(false);
  await page.keyboard.press("Escape");
  await page.screenshot({
    path: testInfo.outputPath("marker-after-escape.png"),
  });
  await expect(editor).toHaveCount(0);
  await marker.dblclick();
  await expect(editor.getByLabel("Marker name", { exact: true })).toHaveValue(
    "Marker 1",
  );
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
});
