import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

/** The shell's menu buttons, by the menu each one opens. */
const buttons = {
  Project: (page: Page) => page.locator(".project-switcher"),
  Viewer: (page: Page) => page.locator(".shell-fit"),
  More: (page: Page) => page.getByRole("button", { name: "More", exact: true }),
};

/**
 * Opens a shell menu and returns one of its rows, by its label (exact) or a pattern. A menu's rows
 * show the state of the moment it opened, so this always opens it afresh. Choosing a row closes
 * the menu; after only reading one, press Escape.
 */
export async function menuRow(
  page: Page,
  menu: keyof typeof buttons,
  name: string | RegExp,
) {
  const button = buttons[menu](page);
  if ((await button.getAttribute("aria-expanded")) === "true")
    await page.keyboard.press("Escape");
  await button.click();
  const rows = page.getByRole("menu", { name: menu }).locator("button");
  return typeof name === "string"
    ? rows.and(page.locator(`[data-label="${name}"]`))
    : rows.filter({ hasText: name });
}

/** Chooses Undo or Redo in the project menu once it is enabled, as a pointer user does. */
export async function historyStep(page: Page, step: "Undo" | "Redo") {
  let row: Locator | undefined;
  await expect(async () => {
    row = await menuRow(page, "Project", new RegExp(`^${step}`));
    await expect(row).toBeEnabled({ timeout: 250 });
  }).toPass({ timeout: 15_000 });
  await row!.click();
}

/**
 * A menu row as it reads now, such as `{ label: "Undo Trim", enabled: true, checked: false }`.
 * It opens the menu and closes it again, so poll it with `expect.poll`, never while a key is
 * held.
 */
export async function readRow(
  page: Page,
  menu: keyof typeof buttons,
  name: string | RegExp,
) {
  const row = await menuRow(page, menu, name);
  const state = {
    label: await row.getAttribute("data-label"),
    enabled: await row.isEnabled(),
    checked: (await row.getAttribute("aria-checked")) === "true",
  };
  await page.keyboard.press("Escape");
  return state;
}

/** Opens a group of the open clip menu, such as Look, by its row, for the rows it holds. */
export async function openMenuGroup(page: Page, name: string) {
  await page.getByRole("menuitem", { name, exact: true }).click();
  return page.getByRole("menu", { name, exact: true });
}
