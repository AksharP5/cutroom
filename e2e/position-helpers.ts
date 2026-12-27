import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect } from "./fixtures";

export async function createPositionProject(
  request: APIRequestContext,
  data: { name: string; width: number; height: number; duration: number },
  html?: string,
) {
  const project = ProjectSchema.parse(
    await (await request.post("/api/cutroom/projects", { data })).json(),
  );
  if (html) await writeFile(join(project.path, "index.html"), html);
  return project;
}

export function positionField(page: Page, name = "Position X") {
  return page
    .getByRole("complementary", { name: "Inspector" })
    .getByRole("textbox", {
      name,
      exact: true,
    });
}

/** What scrubs a field: its row label, or the short label inside a paired cell such as X. */
export async function scrubHandle(page: Page, name: string) {
  const id = await positionField(page, name).getAttribute("id");
  return page
    .getByRole("complementary", { name: "Inspector" })
    .locator(`label[for="${id}"]`);
}

export async function seekFrame(page: Page, frame: number) {
  await page
    .getByRole("button", {
      name: "Current time. Click to type a time.",
      exact: true,
    })
    .click();
  const time = page.getByRole("textbox", { name: "Go to time", exact: true });
  await time.pressSequentially(
    String(Math.floor(frame / 30) * 100 + (frame % 30)).padStart(8, "0"),
  );
  await time.press("Enter");
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
}

export async function afterPaint<T>(
  page: Page,
  action: () => Promise<T>,
): Promise<T> {
  const stage = page.locator(".edit-stage[data-preview-ready]");
  await expect(stage).toBeVisible();
  const before = await stage.getAttribute("data-preview-ready");
  const result = await action();
  await expect(stage).not.toHaveAttribute("data-preview-ready", before!);
  await expect(stage).toBeVisible();
  return result;
}

export async function waitFrames(page: Page, count = 2) {
  await page.evaluate(async (count) => {
    for (let i = 0; i < count; i++)
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
  }, count);
}

/** Visible controls that spill out of the transport bar or cover another control. */
export function transportClashes(bar: Locator) {
  return bar.evaluate((toolbar) => {
    const whole = toolbar.getBoundingClientRect();
    const boxes = [
      ...toolbar.querySelectorAll(
        "button, input, .edit-duration, .vo-record-mark, .tl-zoom",
      ),
    ]
      .map((element) => ({
        name: element.getAttribute("aria-label") ?? element.className,
        box: element.getBoundingClientRect(),
      }))
      .filter(({ box }) => box.width > 0);
    return boxes.flatMap((a, index) => [
      ...(a.box.left < whole.left || a.box.right > whole.right
        ? [`${a.name} outside`]
        : []),
      ...boxes
        .slice(index + 1)
        .filter(
          ({ box }) =>
            a.box.left < box.right &&
            box.left < a.box.right &&
            a.box.top < box.bottom &&
            box.top < a.box.bottom,
        )
        .map((b) => `${a.name} over ${b.name}`),
    ]);
  });
}
