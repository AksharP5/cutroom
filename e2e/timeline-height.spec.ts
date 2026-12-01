import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

/** Every track header ends inside the timeline, so no track needs a scroll to reach. */
async function allTracksShow(page: Page) {
  const panel = await page
    .getByRole("region", { name: "Timeline" })
    .boundingBox();
  const heads = await page
    .locator(".tl-heads .tl-head")
    .evaluateAll((heads) =>
      heads.map((head) => head.getBoundingClientRect().bottom),
    );
  return (
    heads.length === 7 &&
    heads.every((bottom) => bottom <= panel!.y + panel!.height)
  );
}

test("the timeline takes its share of the window, fits seven tracks, and keeps a dragged height", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Seven tracks", duration: 12 },
      })
    ).json(),
  );
  const path = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const created = await request.post(`${path}/commands`, {
    data: {
      composition: "index.html",
      expectedRevision: revision,
      label: "Tracks",
      commands: [
        "video",
        "video",
        "video",
        "audio",
        "audio",
        "audio",
        "audio",
      ].map((kind, index) => ({ type: "setTrack", index, kind })),
    },
  });
  expect(created.status(), await created.text()).toBe(200);

  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const divider = page.getByRole("separator", { name: "Resize timeline" });
  await expect(page.locator(".tl-heads .tl-head")).toHaveCount(7);
  // 42% of 1,050 px.
  await expect(divider).toHaveAttribute("aria-valuenow", "441");
  await expect.poll(() => allTracksShow(page)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(divider).toHaveAttribute("aria-valuenow", "378");
  await expect.poll(() => allTracksShow(page)).toBe(true);
  // At the 337 px floor the seven tracks fill the timeline without a scroll.
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(divider).toHaveAttribute("aria-valuenow", "337");
  await expect
    .poll(() =>
      page
        .locator(".tl-scroll")
        .evaluate((scroll) => scroll.scrollHeight - scroll.clientHeight),
    )
    .toBe(0);
  await page.setViewportSize({ width: 1440, height: 900 });

  // The seam moves under the pointer; the panes change once, when it lands.
  const seam = (await divider.boundingBox())!;
  const x = seam.x + seam.width / 2;
  const y = seam.y + seam.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 100, { steps: 5 });
  await expect
    .poll(() => divider.boundingBox().then((box) => box!.y))
    .toBeLessThan(seam.y - 90);
  expect((await timeline.boundingBox())!.height).toBe(378);
  await page.mouse.up();
  await expect(divider).toHaveAttribute("aria-valuenow", "478");
  expect((await timeline.boundingBox())!.height).toBe(478);

  await divider.press("ArrowDown");
  await expect(divider).toHaveAttribute("aria-valuenow", "462");
  await page.reload();
  await expect(divider).toHaveAttribute("aria-valuenow", "462");
  await divider.dblclick();
  await expect(divider).toHaveAttribute("aria-valuenow", "378");
});
