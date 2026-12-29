import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { Command } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

async function open(
  page: Page,
  request: APIRequestContext,
  width = 1920,
  height = 1080,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Programme rail", width, height, duration: 12 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="${width}" data-height="${height}" data-duration="12" data-fps="30">
      <div class="clip" id="card" data-start="0" data-duration="12" data-track-index="0">Card</div>
    </main></body></html>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const timeline = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  const edit = async (commands: Command[]) => {
    const response = await request.post(`${api}/commands`, {
      data: { expectedRevision: (await timeline()).revision, commands },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };

  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  return {
    rail: page.locator(".programme-rail"),
    clock: page.getByRole("button", { name: /^Current time/ }),
    edit,
    timeline,
  };
}

test("the rail seeks on press and scrubs to the last frame when dragged past the end", async ({
  page,
  request,
}) => {
  const { rail, clock } = await open(page, request);
  const box = await rail.boundingBox();
  if (!box) throw new Error("The programme rail has no box");
  const y = box.y + box.height / 2;
  await page.mouse.move(Math.ceil(box.x + box.width / 4), y);
  await page.mouse.down();
  await expect(clock).toHaveText("00:00:03:00");
  await page.mouse.move(Math.ceil(box.x + box.width / 2), y, { steps: 4 });
  await expect(clock).toHaveText("00:00:06:00");
  await page.mouse.move(box.x + box.width + 40, y, { steps: 4 });
  await expect(clock).toHaveText("00:00:11:29");
  await page.mouse.move(box.x - 40, y, { steps: 4 });
  await expect(clock).toHaveText("00:00:00:00");
  await page.mouse.up();
  await expect(clock).toHaveText("00:00:00:00");
});

test("adding, moving and removing a marker moves the gap in the rail", async ({
  page,
  request,
}) => {
  const { rail, edit, timeline } = await open(page, request);
  const chapters = rail.locator(".programme-chapters");
  const gap = () =>
    chapters.evaluate((element) => getComputedStyle(element).maskImage);
  await expect.poll(gap).toBe("none");
  await edit([{ type: "setMarker", frame: 90, name: "Chapter" }]);
  await expect.poll(gap).toContain("25%");
  const marker = (await timeline()).timeline.markers[0];
  if (!marker) throw new Error("The new marker is missing");
  await edit([{ type: "setMarker", id: marker.id, frame: 270 }]);
  await expect.poll(gap).toContain("75%");
  await edit([{ type: "removeMarker", id: marker.id }]);
  await expect.poll(gap).toBe("none");
});

test("a single mark highlights the rail through the unmarked end", async ({
  page,
  request,
}) => {
  const { rail, edit } = await open(page, request);
  const range = rail.locator(".programme-range");
  await edit([{ type: "setRange", in: 90, out: null }]);
  await expect(range).toHaveAttribute("style", "left: 25%; right: 0%;");
  await edit([{ type: "setRange", in: null, out: 270 }]);
  await expect(range).toHaveAttribute("style", "left: 0%; right: 25%;");
});

test("the portrait rail keeps its width and follows timeline zoom, scroll and Fit", async ({
  page,
  request,
}) => {
  const { rail } = await open(page, request, 1080, 1920);
  await expect(rail).toHaveCSS("width", "480px");
  const window = rail.locator(".programme-window");
  await expect(window).toHaveCSS("visibility", "hidden");
  await page.keyboard.press("Control+Equal");
  await expect(window).toHaveCSS("visibility", "visible");
  const left = () =>
    window.evaluate((element) => element.getBoundingClientRect().left);
  const before = await left();
  await page.locator(".tl-scroll").evaluate((element) => {
    element.scrollLeft += 120;
  });
  await expect.poll(left).toBeGreaterThan(before);
  await page.keyboard.press("Shift+KeyZ");
  await expect(window).toHaveCSS("visibility", "hidden");
});

test("a dense run of markers leaves the playback line visible between chapters", async ({
  page,
  request,
}) => {
  const { rail, clock, edit } = await open(page, request);
  await edit([
    ...Array.from({ length: 91 }, (_, i) => ({
      type: "setMarker" as const,
      frame: 90 + i,
      name: "Cue " + i,
    })),
    { type: "setMarker", frame: 270, name: "Credits" },
  ]);
  const chapters = rail.locator(".programme-chapters");
  const mask = () =>
    chapters.evaluate((element) => getComputedStyle(element).maskImage);
  await expect.poll(mask).toContain("75%");
  expect(await mask()).toContain("25%");
  expect(await mask()).not.toContain("50%");

  await page.keyboard.press("Shift+ArrowDown");
  await expect(clock).toHaveText("00:00:03:00");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(clock).toHaveText("00:00:03:01");
});
