import { test, expect } from "./fixtures";
import { timelineWorkload } from "../scripts/timeline-performance";
import { waitForPreview } from "./preview-ready";
import { parseTimecode } from "../src/shared/timeline/timecode";

/**
 * A paused frame step reads the attributes of the clips near the playhead, not of every clip.
 * Reading all 1,000 clips' timing on each step and on each frame it waited for cost the preview
 * about 36 ms a step. The count depends on the code, not the runner (docs/performance.md,
 * Seeking at 1,000 clips).
 */
test(
  "a frame step at 1,000 clips reads only the clips near the playhead",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(180_000);
    const project = await timelineWorkload(request, 1000);
    // The native path: the footage pipeline would draw the videos itself.
    await page.addInitScript(() =>
      localStorage.setItem("cutroom.footagePipeline", "false"),
    );
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const preview = (await page
      .locator("iframe[data-live]")
      .elementHandle()
      .then((frame) => frame!.contentFrame()))!;
    await preview.evaluate(() => {
      const counts = { reads: 0 };
      Object.assign(window, { attributeReads: counts });
      const { getAttribute, hasAttribute } = Element.prototype;
      Element.prototype.getAttribute = function (name) {
        counts.reads++;
        return getAttribute.call(this, name);
      };
      Element.prototype.hasAttribute = function (name) {
        counts.reads++;
        return hasAttribute.call(this, name);
      };
    });
    const reads = () =>
      preview.evaluate(
        () =>
          (window as unknown as { attributeReads: { reads: number } })
            .attributeReads.reads,
      );
    const time = page.getByRole("button", { name: /^Current time/ });
    // A step that missed the timeline would count only idle reads and pass.
    const frame = async () =>
      parseTimecode((await time.textContent())!.replaceAll(":", ""), {
        num: 30,
        den: 1,
      });
    const start = await frame();
    const steps: number[] = [];
    for (let step = 0; step < 6; step++) {
      const before = await reads();
      await page.keyboard.press("ArrowRight");
      await waitForPreview(page);
      // The waiting seek reads on every frame until the picture is held, then stops.
      await page.waitForTimeout(400);
      steps.push((await reads()) - before);
    }
    expect(await frame()).toBe(start! + 6);
    steps.sort((a, b) => a - b);
    // About 38,000 a step, and 800 in the same time at rest; 396,000 when each step read every clip.
    expect(steps[3]).toBeLessThan(100_000);
  },
);
