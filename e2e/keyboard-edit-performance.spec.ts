import { test, expect } from "./fixtures";
import { timelineWorkload } from "../scripts/timeline-performance";
import { waitForTimelineBodies } from "./timeline-picks";

/**
 * A ripple moves every clip after the cut, and the frame that shows it restyles and lays out
 * each of their boxes. Measured against a razor, which changes one clip, so the budget holds on
 * any runner. Placed by custom properties, as on main before, a ripple took 7 to 9 times a
 * razor's work, at 1x and 4x CPU throttling; plain left and width take 2 to 3 times.
 */
test(
  "a ripple at 1,000 clips draws its frame for about the work of a single cut",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(180_000);
    const project = await timelineWorkload(request, 1000);
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    // Close enough that clips are boxes, each a few dozen pixels wide.
    await page.keyboard.press("Control+4");
    for (let step = 0; step < 7; step++) {
      await page.keyboard.press("Control+Equal");
      await page.waitForTimeout(260);
    }
    await expect(page.locator(".tl-grid")).toHaveAttribute(
      "data-refit",
      "settled",
    );
    const ruler = (await page.locator(".tl-ruler").boundingBox())!;
    /** Milliseconds of style and layout the frame after `code`'s edit needs. */
    const frameWork = (code: string) =>
      page.evaluate(async (code) => {
        const probe = document.querySelector(".tl-ruler")!;
        probe.getBoundingClientRect();
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", {
            code,
            bubbles: true,
            cancelable: true,
          }),
        );
        // After React commits the edit.
        await Promise.resolve();
        const start = performance.now();
        probe.getBoundingClientRect();
        return performance.now() - start;
      }, code);
    const ripples: number[] = [];
    const razors: number[] = [];
    for (let run = 0; run < 5; run++) {
      const { x, y, id } = await page.evaluate((run) => {
        const clip = [
          ...document.querySelectorAll<HTMLElement>(
            ".tl-clip[data-clip].video",
          ),
        ].filter((clip) => {
          const { x, width } = clip.getBoundingClientRect();
          return x > 500 && x < 1300 && width > 20;
        })[run];
        if (!clip) throw new Error("No clip in view.");
        const box = clip.getBoundingClientRect();
        return {
          x: box.x + box.width / 2,
          y: box.y + box.height / 2,
          id: clip.dataset.clip!,
        };
      }, run);
      const clip = page.locator(`.tl-lanes [data-clip="${id}"]`);
      await page.mouse.click(x, y);
      await expect(page.locator(`[data-clip-outline="${id}"]`)).toBeVisible();
      ripples.push(await frameWork("Delete"));
      await expect(clip).toHaveCount(0);
      await page.waitForTimeout(600);
      await page.keyboard.press("Control+z");
      await expect(clip).toHaveCount(1);
      await page.keyboard.press("Escape");
      await page.mouse.click(x, ruler.y + ruler.height / 2);
      await page.waitForTimeout(300);
      const boxes = page.locator(".tl-lanes [data-clip]");
      const before = await boxes.count();
      razors.push(await frameWork("KeyE"));
      expect(await boxes.count(), "E cut the clip").toBeGreaterThan(before);
      await page.waitForTimeout(600);
      await page.keyboard.press("Control+z");
      await page.waitForTimeout(600);
    }
    // The least each took: a busy runner only adds time.
    const ratio = Math.min(...ripples) / Math.min(...razors);
    console.log(JSON.stringify({ ripples, razors, ratio }));
    expect(
      ratio,
      "a ripple's style and layout over a razor's, fastest of five each",
    ).toBeLessThan(5);
  },
);
