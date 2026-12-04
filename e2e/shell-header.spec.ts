import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { menuRow, readRow } from "./menus";

test("a notice stays readable beside the open code panel and covers no header control", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Header notice" },
      })
    ).json(),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#project/${project.id}`);
  await (await menuRow(page, "Project", "Code")).click();
  expect(await readRow(page, "Project", "Code")).toMatchObject({
    checked: true,
  });
  // Source with nothing loaded says why in the header.
  await page.getByRole("button", { name: "Source", exact: true }).click();
  const notice = page.locator(".shell-notice .toast");
  await expect(notice).toContainText("Open a file from Media");

  const layout = await notice.evaluate((toast) => {
    const box = toast.getBoundingClientRect();
    const text = toast.querySelector("span")!;
    const covered = [
      ...document.querySelectorAll<HTMLElement>(
        ".shell-head button, .shell-head [role=combobox]",
      ),
    ]
      .filter((control) => !toast.contains(control))
      .filter((control) => {
        const other = control.getBoundingClientRect();
        return (
          other.width > 0 && other.left < box.right && other.right > box.left
        );
      })
      .map(
        (control) => control.getAttribute("aria-label") ?? control.textContent,
      );
    return { text: text.getBoundingClientRect().width, covered };
  });
  // Room for words, not a sliver with an ellipsis.
  expect(layout.text).toBeGreaterThan(120);
  expect(layout.covered).toEqual([]);
});

test("leaving fullscreen from the viewer's bar returns focus to the Fullscreen button", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Fullscreen focus" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const fullscreen = page.getByRole("button", {
    name: "Fullscreen",
    exact: true,
  });
  await fullscreen.click();
  const bar = page.locator(".edit-viewer > .fs-controls");
  await bar.getByRole("button", { name: "Play", exact: true }).focus();
  // The controls leave with fullscreen, so their focus would otherwise fall to the page.
  await page.evaluate(() => document.exitFullscreen());
  await expect(bar).toHaveCount(0);
  await expect(fullscreen).toBeFocused();
});

test("a menu button's second press closes its menu, and Down opens it from the keyboard", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Menu toggle" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const more = page.getByRole("button", { name: "More", exact: true });
  const menu = page.getByRole("menu", { name: "More" });
  await more.click();
  await expect(menu).toBeVisible();
  await more.click();
  await expect(menu).toHaveCount(0);
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await more.focus();
  await page.keyboard.press("ArrowDown");
  await expect(menu).toBeVisible();
  await expect(menu.locator("button:not(:disabled)").first()).toBeFocused();
});

test("on a narrow stage the bar keeps Play centred and alone, and nothing in it overlaps", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Narrow bar", duration: 1200 },
      })
    ).json(),
  );
  const bar = page.getByRole("toolbar", { name: "Transport", exact: true });
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto(`/#project/${project.id}`);
  // Below 1304 the inspector is a drawer; open, it narrows the stage by its width.
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await expect(
    page.getByRole("complementary", { name: "Inspector" }),
  ).toBeVisible();
  // A late time, so the clock is as wide as it gets in a 20 minute cut.
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.keyboard.type("153139");
  await page.keyboard.press("Enter");
  for (const width of [1000, 1100]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await bar.evaluate((toolbar) => {
      const whole = toolbar.getBoundingClientRect();
      const boxes = [...toolbar.querySelectorAll("button")]
        .map((button) => ({
          name: button.getAttribute("aria-label") ?? "",
          box: button.getBoundingClientRect(),
          clipped: button.scrollWidth > button.clientWidth,
        }))
        .filter(({ box }) => box.width > 0);
      const overlaps = boxes.flatMap((a, index) =>
        boxes
          .slice(index + 1)
          .filter(({ box }) => a.box.left < box.right && box.left < a.box.right)
          .map((b) => `${a.name} over ${b.name}`),
      );
      const play = toolbar
        .querySelector('[aria-label="Play"]')!
        .getBoundingClientRect();
      return {
        overlaps,
        // Each control whole: inside the bar and showing all of its text.
        cut: boxes
          .filter(
            ({ box, clipped }) =>
              clipped || box.left < whole.left || box.right > whole.right,
          )
          .map(({ name }) => name),
        // The drawer is passing, so play keeps the middle of the bar, not of the narrowed picture.
        offCentre: Math.abs(
          play.left + play.width / 2 - (whole.left + whole.width / 2),
        ),
      };
    });
    expect(layout.overlaps, `${width}px`).toEqual([]);
    expect(layout.cut, `${width}px`).toEqual([]);
    expect(layout.offCentre, `${width}px`).toBeLessThanOrEqual(1);
  }
});
