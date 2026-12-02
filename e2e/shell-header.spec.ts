import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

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
  const code = page.getByRole("button", { name: "Code", exact: true });
  await code.click();
  await expect(code).toHaveAttribute("aria-pressed", "true");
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
  const bar = page.locator(".edit-viewer > .shell-bar");
  await bar.getByRole("button", { name: "Play", exact: true }).focus();
  // The bar leaves with fullscreen, so its focus would otherwise fall to the page.
  await page.evaluate(() => document.exitFullscreen());
  await expect(bar).toHaveCount(0);
  await expect(fullscreen).toBeFocused();
});
