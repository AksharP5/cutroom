import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

test("several selected clips move, scale and fade together from the inspector", async ({
  page,
  request,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const { id, path } = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        headers: { origin },
        data: { name: "Shared fields", duration: 2 },
      })
    ).json(),
  );
  const shape = (name: string, track: number) =>
    `<div id="${name}" data-track-index="${track}" data-start="0" data-duration="2" style="position:absolute;left:20px;top:${track * 40}px;width:30px;height:30px;background:#fff"></div>`;
  await writeFile(
    join(path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-duration="2" data-fps="30" data-width="320" data-height="180" style="position:relative;width:320px;height:180px">
      ${shape("near", 0)}${shape("far", 1)}${shape("moving", 2)}${shape("locked", 3)}
    </main>`,
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`/api/cutroom/projects/${id}/timeline`)).json(),
    );
  const response = await request.post(`/api/cutroom/projects/${id}/commands`, {
    headers: { origin },
    data: {
      expectedRevision: (await read()).revision,
      commands: [
        { type: "setClip", clipId: "far", x: 100, scaleX: 0.5, scaleY: 0.25 },
        {
          type: "setKeyframe",
          clipId: "moving",
          property: "position",
          frame: 0,
          value: { x: 5, y: 5 },
        },
        { type: "setTrack", index: 3, locked: true },
      ],
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const placed = async () =>
    Object.fromEntries(
      (await read()).timeline.clips.map(({ id, x, scaleX, scaleY }) => [
        id,
        [x, scaleX, scaleY],
      ]),
    );
  const before = {
    near: [null, null, null],
    far: [100, 0.5, 0.25],
    moving: [null, null, null],
    locked: [null, null, null],
  };
  await expect.poll(placed).toEqual(before);

  await page.goto(`/#project/${id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(4);
  await page.locator('.tl-lanes [data-clip="near"]').click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+9");
  const inspector = page.locator("#clip-inspector");
  const transform = inspector.locator("details", { hasText: "Transform · 3" });
  await expect(transform).toContainText("Unchanged: 1 keyframed");
  const x = transform.getByRole("textbox", { name: "Position X" });
  await expect(x).toHaveValue("Mixed");

  const label = transform.locator("label", { hasText: /^X$/ });
  const box = (await label.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 30, at.y, { steps: 3 });
  await expect(x).toHaveValue("+30 px");
  // The picture follows the drag before anything is saved.
  const frame = page.frameLocator(".edit-picture iframe").first();
  await expect
    .poll(() =>
      frame
        .locator("#far")
        .evaluate((node) => getComputedStyle(node).translate),
    )
    .toContain("130px");
  expect(await placed()).toEqual(before);
  await page.mouse.up();
  await expect.poll(placed).toEqual({
    ...before,
    near: [30, null, null],
    far: [130, 0.5, 0.25],
  });
  await page.keyboard.press("Control+z");
  await expect.poll(placed).toEqual(before);

  const scale = transform.getByRole("textbox", { name: "Scale" });
  await scale.focus();
  await page.keyboard.press("Shift+ArrowUp");
  await expect(scale).toHaveValue("110%");
  await page.keyboard.press("Enter");
  await expect.poll(placed).toEqual({
    ...before,
    near: [null, 1.1, 1.1],
    far: [100, 0.55, 0.275],
    moving: [null, 1.1, 1.1],
  });
  await page.keyboard.press("Control+z");
  await expect.poll(placed).toEqual(before);

  const opacity = inspector.getByRole("textbox", { name: "Opacity" });
  await opacity.fill("40%");
  await opacity.press("Enter");
  const opacities = async () =>
    (await read()).timeline.clips.map((clip) => clip.opacity);
  await expect.poll(opacities).toEqual([0.4, 0.4, 0.4, null]);
  await page.keyboard.press("Control+z");
  await expect.poll(opacities).toEqual([null, null, null, null]);
});
