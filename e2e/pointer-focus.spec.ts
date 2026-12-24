import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

/** The focused control's name, and whether it shows a focus ring. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const control = document.activeElement as HTMLElement;
    return {
      name:
        control.getAttribute("aria-label") ?? control.textContent?.trim() ?? "",
      ring: getComputedStyle(control).outlineStyle !== "none",
    };
  });

test("a click leaves no focus ring when a shortcut or modifier key follows, and Tab and arrows still show one", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", { data: { name: "Rings" } })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const tabs = page.locator(".workspace-tabs");
  const script = tabs.getByRole("button", { name: "Script", exact: true });
  const split = page.getByRole("button", { name: "Media above" });
  for (const control of [script, split])
    for (const key of ["Shift", "PrintScreen", "Escape", "z"]) {
      await control.click();
      await page.keyboard.press(key);
      expect((await focused(page)).ring, key).toBe(false);
    }

  await script.click();
  await page.keyboard.press("ArrowLeft");
  expect(await focused(page)).toEqual({ name: "Review", ring: true });
  await script.click();
  await page.keyboard.press("Tab");
  expect((await focused(page)).ring).toBe(true);
  await page.keyboard.press("Shift+Tab");
  expect((await focused(page)).ring).toBe(true);
});
