import { test, expect } from "./fixtures";
import { timelineWorkload } from "../scripts/timeline-performance";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { waitForPreview } from "./preview-ready";
import { seekFrame } from "./position-helpers";

/**
 * An edit that recreates no title's animations reads the page's animations twice in the preview
 * bridge: before its writes, and after them to refuse one an authored rule started. Each read is
 * a page-wide getAnimations().
 */
test(
  "a razor at 1,000 clips under no title reads the page's animations twice in the preview bridge",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(180_000);
    const project = await timelineWorkload(request, 1000);
    const read = async () =>
      TimelineViewSchema.parse(
        await (
          await request.get(`/api/cutroom/projects/${project.id}/timeline`)
        ).json(),
      );
    // The first timing edit adds the managed track stylesheet, which reloads; do it beforehand.
    for (const by of [1, -1]) {
      const response = await request.post(
        `/api/cutroom/projects/${project.id}/commands`,
        {
          data: {
            composition: "index.html",
            expectedRevision: (await read()).revision,
            label: "Establish stacking",
            commands: [
              { type: "move", clipIds: ["title-0"], by, mode: "overwrite" },
            ],
          },
        },
      );
      expect(response.ok()).toBe(true);
    }
    const { timeline } = await read();
    const titles = timeline.clips.filter((clip) => clip.title);
    const shot = timeline.clips.find(
      (clip) =>
        clip.kind === "video" &&
        clip.duration > 10 &&
        !titles.some(
          (title) =>
            title.start < clip.start + clip.duration &&
            clip.start < title.start + title.duration,
        ),
    )!;
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page, { timing: true });
    await seekFrame(page, shot.start + Math.floor(shot.duration / 2));
    const preview = (await page
      .locator("iframe[data-live]")
      .elementHandle()
      .then((frame) => frame!.contentFrame()))!;
    await preview.evaluate(() => {
      const counts = { scans: 0 };
      Object.assign(window, { bridgeScans: counts });
      const { getAnimations } = Document.prototype;
      // The runtime's own reads come from its script; the bridge's are inline in the page.
      Document.prototype.getAnimations = function () {
        if (!new Error().stack!.includes("runtime.js")) counts.scans++;
        return getAnimations.call(this);
      };
    });
    const before = await page
      .locator(".edit-stage")
      .getAttribute("data-preview-ready");
    await page.keyboard.press("e");
    await waitForPreview(page, { after: before });
    // A reload would replace this document and its counter.
    const scans = await preview.evaluate(
      () =>
        (window as unknown as { bridgeScans?: { scans: number } }).bridgeScans
          ?.scans,
    );
    expect(scans).toBe(2);
  },
);

/**
 * The preview once sent the editor its whole clip list, over 1 MB at this length, when a project
 * opened and after every edit. Nothing in the editor reads it, and receiving it held up the next key.
 */
test(
  "opening and cutting a 1,000-clip project sends the editor only small preview messages",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(180_000);
    const project = await timelineWorkload(request, 1000);
    await page.addInitScript(() => {
      if (window !== window.top) return;
      const sizes: { type: string; length: number }[] = [];
      Object.assign(window, { previewMessages: sizes });
      window.addEventListener("message", ({ data }) => {
        sizes.push({
          type: String(data?.type ?? data?.source),
          length: JSON.stringify(data)?.length ?? 0,
        });
      });
    });
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page, { timing: true });
    await seekFrame(page, 100);
    const before = await page
      .locator(".edit-stage")
      .getAttribute("data-preview-ready");
    await page.keyboard.press("e");
    await waitForPreview(page, { after: before });
    // The runtime reports a composition change within a second.
    await page.waitForTimeout(1500);
    const messages = await page.evaluate(
      () =>
        (
          window as unknown as {
            previewMessages: { type: string; length: number }[];
          }
        ).previewMessages,
    );
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.filter(({ length }) => length > 200_000)).toEqual([]);
  },
);
