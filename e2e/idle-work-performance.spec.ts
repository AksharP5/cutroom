import { test, expect } from "./fixtures";
import { timelineWorkload } from "../scripts/timeline-performance";
import { waitForPreview } from "./preview-ready";

/**
 * A parked preview reads its animations' lengths about once a second. Each read is a page-wide
 * getAnimations(), about 2.5 ms at 1,000 clips, and the parked runtime took one every 80 ms
 * for as long as the project stayed open (docs/performance.md, A preview at rest).
 */
test(
  "a parked preview at 1,000 clips reads its animations about once a second",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(180_000);
    const project = await timelineWorkload(request, 1000);
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const preview = (await page
      .locator("iframe[data-live]")
      .elementHandle()
      .then((frame) => frame!.contentFrame()))!;
    await page.waitForTimeout(2000);
    await preview.evaluate(() => {
      const counts = { scans: 0 };
      Object.assign(window, { animationScans: counts });
      const { getAnimations } = Document.prototype;
      Document.prototype.getAnimations = function () {
        counts.scans++;
        return getAnimations.call(this);
      };
    });
    await page.waitForTimeout(5000);
    const scans = await preview.evaluate(
      () =>
        (window as unknown as { animationScans: { scans: number } })
          .animationScans.scans,
    );
    // About 5 in 5 s; 60 when every 80 ms beat took one. Still read at rest: a script can
    // lengthen an animation with no DOM change for the runtime to notice.
    expect(scans).toBeGreaterThanOrEqual(3);
    expect(scans).toBeLessThan(15);
  },
);
