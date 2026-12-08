import { test, expect } from "./fixtures";
import { timelineWorkload } from "../scripts/timeline-performance";
import { waitForPreview } from "./preview-ready";
import { parseTimecode } from "../src/shared/timeline/timecode";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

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

/**
 * A punch-in's zoom is drawn on the footage pipeline's canvas. Its stylesheet once turned the
 * pipeline off for the whole timeline, and every step waited about 300 ms for HyperFrames.
 */
test(
  "one punch-in keeps frame steps at 1,000 clips on the footage pipeline, inside the zoom and away from it",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(180_000);
    const project = await timelineWorkload(request, 1000);
    const view = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const zoomed = view.timeline.clips.find((clip) => clip.id === "talk-300")!;
    const far = view.timeline.clips.find((clip) => clip.id === "talk-20")!;
    const edited = await request.post(
      `/api/cutroom/projects/${project.id}/commands`,
      {
        data: {
          composition: "index.html",
          expectedRevision: view.revision,
          label: "Punch in",
          commands: [
            {
              type: "setClip",
              clipId: zoomed.id,
              region: {
                effect: "zoom",
                box: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
              },
            },
          ],
        },
      },
    );
    expect(edited.ok(), await edited.text()).toBe(true);
    const off: string[] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("[pipeline] off")) off.push(message.text());
    });
    await page.addInitScript(() => {
      if (window === window.top)
        localStorage.setItem("cutroom.footagePipeline", "true");
    });
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const stage = page.locator(".edit-stage");
    const canvas = page.locator("canvas.edit-pipeline");
    await expect(stage).toHaveAttribute("data-pipeline", "on");
    for (const clip of [far, zoomed]) {
      const at = clip.start + 20;
      const seconds = Math.floor(at / 30);
      await page.getByRole("button", { name: /^Current time/ }).click();
      await page.getByRole("textbox", { name: "Go to time" }).pressSequentially(
        [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60]
          .concat(seconds % 60, at % 30)
          .map((part) => String(part).padStart(2, "0"))
          .join(""),
      );
      await page.keyboard.press("Enter");
      await expect(canvas).toHaveAttribute("data-frame", String(at));
      for (let step = 1; step <= 3; step++) {
        await page.keyboard.press("ArrowRight");
        // The pipeline drew the exact frame, not HyperFrames.
        await expect(canvas).toHaveAttribute("data-frame", String(at + step));
        await expect(canvas).toHaveAttribute("data-standin", "false");
        await expect(stage).toHaveAttribute("data-pipeline", "on");
      }
    }
    expect(off).toEqual([]);
  },
);
