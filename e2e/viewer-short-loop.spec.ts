import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";
import { menuRow } from "./menus";

test("a CSS save waits for Stop or a longer range during a one-frame loop", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Short preview loop",
          width: 640,
          height: 360,
          duration: 20,
        },
      })
    ).json(),
  );
  const stylesheet = join(project.path, "loop.css");
  await writeFile(stylesheet, "main { background: red }");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><link rel="stylesheet" href="loop.css">
    <main data-composition-id="main" data-no-timeline data-width="640"
      data-height="360" data-fps="30" data-duration="20">Short loop</main>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const live = page.locator("iframe[data-live]");
  const picture = live.contentFrame().locator("main");
  const play = page.getByRole("button", { name: "Play", exact: true });
  const loop = page.getByRole("button", { name: "Loop", exact: true });
  const timecode = page.getByRole("button", { name: /^Current time/ });
  await page.keyboard.press("i");
  await page.keyboard.press("o");
  // Both marks on the first frame, a one-frame range.
  await expect(page.locator(".tl-bracket.in")).toHaveAttribute(
    "style",
    /--f: 0\b/,
  );
  await expect(page.locator(".tl-bracket.out")).toHaveAttribute(
    "style",
    /--f: 1\b/,
  );
  await (await menuRow(page, "More", "Loop")).click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await play.click();

  const waiting = page.getByRole("status").filter({
    hasText: "Preview updates when you stop or extend playback",
  });
  await writeFile(stylesheet, "main { background: green }");
  await expect(waiting).toBeVisible();
  await expect(picture).toHaveCSS("background-color", "rgb(255, 0, 0)");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(timecode).toHaveText("00:00:00:00");

  await play.click();
  const parked = await timecode.textContent();
  await waitForPreview(page);
  await expect(picture).toHaveCSS("background-color", "rgb(0, 128, 0)");
  expect(await timecode.textContent()).toBe(parked);

  await play.click();
  await writeFile(stylesheet, "main { background: blue }");
  await expect(waiting).toBeVisible();
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await waitForPreview(page);
  await expect(picture).toHaveCSS("background-color", "rgb(0, 0, 255)");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".editor-error")).toHaveCount(0);
});
