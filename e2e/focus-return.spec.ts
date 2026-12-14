import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { menuRow } from "./menus";

test.beforeEach(async ({ page, request }) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Focus recovery", duration: 12 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(`${api}/timeline`)).json(),
  );
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: view.revision,
          commands: [
            { type: "setTrack", index: 3, kind: "audio" },
            { type: "setTrack", index: 4, kind: "audio" },
          ],
        },
      })
    ).ok(),
  ).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lane").first()).toBeVisible();
  await page.keyboard.press("Control+4");
});

test("dismissing Export leaves the next click free to reopen it", async ({
  page,
}) => {
  const trigger = page.getByRole("button", { name: "Export", exact: true });
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await expect(trigger).toBeVisible();
  const { x, y, width, height } = (await trigger.boundingBox())!;
  await trigger.click();
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  // A locator click would wait for a blocking dialog to disappear.
  await page.mouse.click(x + width / 2, y + height / 2);
  await expect(dialog.getByLabel("File name", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

for (const [label, row] of [
  ["Viewer", "Fit"],
  ["More", "Normal tracks"],
] as const) {
  for (const dismiss of ["choose", "outside"] as const) {
    test(`${label} menu: ${dismiss} returns transport and destination keys to editing`, async ({
      page,
    }, info) => {
      const choice = await menuRow(page, label, row);
      const list = page.getByRole("menu", { name: label });
      await expect(list).toBeVisible();
      if (dismiss === "choose") await choice.click();
      else
        // The empty head row beside Export, where no control sits.
        await page
          .locator(".shell-head > .shell-notice")
          .click({ position: { x: 20, y: 15 } });
      await expect(list).toBeHidden();
      await page.keyboard.press("Control+Alt+2");
      await expect(
        page.getByRole("button", { name: "A2 destination", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("l");
      await expect(
        page.getByRole("button", { name: "Play", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      const clock = page.getByRole("button", { name: /^Current time/ });
      await expect(clock).not.toHaveText("00:00:00:00");
      await page.keyboard.press("k");
      await page.screenshot({ path: info.outputPath("recovered.png") });
      await expect(
        page.getByRole("button", { name: "Play", exact: true }),
      ).toHaveAttribute("aria-pressed", "false");
    });
  }
}

test("right-clicking a track name never starts renaming, and Escape restores editor keys", async ({
  page,
}, info) => {
  const name = page.getByRole("textbox", { name: "Name A1", exact: true });
  await name.click({ button: "right" });
  await expect(
    page.getByRole("menu", { name: "Track A1", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("l");
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("k");
  await expect(name).toHaveValue("");
  await name.fill("unsaved");
  await page.keyboard.press("Escape");
  await expect(name).toHaveValue("");
  await expect(name).not.toBeFocused();
  await page.keyboard.press("l");
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("k");
  await page.screenshot({ path: info.outputPath("track-name.png") });
});

test("Escape leaves the composer with its draft and returns editor keys", async ({
  page,
}, info) => {
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.fill("Keep this draft");
  await page.keyboard.press("Escape");
  await page.keyboard.press("l");
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("k");
  await expect(composer).toHaveValue("Keep this draft");
  await page.screenshot({ path: info.outputPath("composer.png") });
});

test("Draw and Comment keys type normally in editor fields", async ({
  page,
}) => {
  const tools = page.getByRole("toolbar", { name: "Transport", exact: true });
  const select = tools.getByRole("button", { name: "Select A", exact: true });
  const name = page.getByRole("textbox", { name: "Name A1", exact: true });
  const composer = page.getByRole("textbox", { name: "Message your agent" });

  await name.click();
  await page.keyboard.press("d");
  await page.keyboard.press("c");
  await expect(name).toHaveValue("dc");
  await expect(select).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");

  await composer.click();
  await page.keyboard.press("d");
  await page.keyboard.press("c");
  await expect(composer).toHaveValue("dc");
  await expect(select).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+Alt+c");
  const source = page
    .getByRole("region", { name: "Code" })
    .locator(".cm-content");
  await expect(source).toContainText("<!doctype html>");
  await source.press("Control+Home");
  await page.keyboard.press("d");
  await page.keyboard.press("c");
  await expect(source).toContainText("dc<!doctype html>");
  await expect(select).toHaveAttribute("aria-pressed", "true");
});

test("a pointer menu restores an interrupted field, while a keyboard picker keeps its opener", async ({
  page,
}) => {
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  const zoom = page.locator(".shell-fit");
  await composer.fill("Keep typing here");
  await (await menuRow(page, "Viewer", "Fit")).click();
  await expect(composer).toBeFocused();
  await page.keyboard.type(" lk");
  await expect(composer).toHaveValue("Keep typing here lk");
  await page.keyboard.press("Escape");
  await zoom.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "Viewer" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(zoom).toBeFocused();
});
