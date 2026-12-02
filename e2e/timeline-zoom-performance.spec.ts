import { timelineWorkload } from "../scripts/timeline-performance";
import { test, expect } from "./fixtures";
import {
  timelineClip,
  timelinePick,
  waitForTimelineBodies,
} from "./timeline-picks";

test(
  "an eased zoom from Fit keeps dense clips on the canvas until it settles",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    const project = await timelineWorkload(request, 1000);
    const clip = await timelineClip(request, project.id, "talk-7");
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    await page.keyboard.press("Control+4");

    const grid = page.locator(".tl-grid");
    const boxes = grid.locator(".tl-clip[data-clip]");
    const fitCount = await boxes.count();
    const body = grid.locator('[data-clip="talk-7"]');
    const canvas = grid.locator('[data-clip-description="talk-7"]');
    await expect(body).toHaveCount(0);
    await expect(canvas).toHaveCount(1);

    // Give the test room to inspect and interrupt a running zoom on a slow worker.
    await grid.evaluate((element: HTMLElement) => {
      element.style.setProperty("--duration-zoom", "10s");
    });
    await page.keyboard.press("Control+Equal");
    await expect(grid).toHaveAttribute("data-refit", "zooming");
    expect(await boxes.count()).toBe(fitCount);
    await expect(canvas).toHaveCount(1);
    const composites = await grid
      .locator(".tl-lanes .tl-scaled")
      .evaluate((layer) =>
        layer
          .getAnimations()
          .map((animation) => (animation.effect as KeyframeEffect).composite),
      );
    expect(composites).toEqual(["replace"]);

    // A second key retargets the zoom without mounting the dense clip boxes.
    await page.keyboard.press("Control+Equal");
    expect(await boxes.count()).toBe(fitCount);
    const point = await timelinePick(page, clip);
    await page.mouse.click(point.x, point.y);
    await expect(grid).toHaveAttribute("data-refit", "settled");
    await expect(grid.locator('[data-clip-outline="talk-7"]')).toBeVisible();
    await expect(body).toHaveCount(1);
    await expect(canvas).toHaveCount(0);

    // Let an ordinary key zoom finish without pointer input. The native boxes return.
    await grid.evaluate((element: HTMLElement) => {
      element.style.removeProperty("--duration-zoom");
    });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+Z");
    await expect(grid).toHaveAttribute("data-refit", "settled");
    await expect(canvas).toHaveCount(1);
    await page.keyboard.press("Control+Equal");
    await expect(grid).toHaveAttribute("data-refit", "settled");
    await expect(body).toHaveCount(1);
    await expect(canvas).toHaveCount(0);
  },
);
