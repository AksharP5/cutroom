import type { APIRequestContext, Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";
import { expect, test } from "./fixtures";
import { historyStep } from "./menus";

const HistorySchema = z.object({
  entries: z.array(z.object({ undone: z.boolean() })),
});

/**
 * The starter project: V1, V2 and V3 are tracks 0, 1 and 2, each filled for the whole 12 s, and
 * V1 is the video destination.
 */
async function starter(page: Page, request: APIRequestContext, name: string) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 1920, height: 1080, duration: 12 },
      })
    ).json(),
  );
  const path = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${path}/timeline`)).json(),
    );
  const before = (await read()).timeline;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(3);
  return {
    before,
    edit: async (commands: CommandInput[]) => {
      const response = await request.post(`${path}/commands`, {
        data: {
          composition: "index.html",
          expectedRevision: (await read()).revision,
          label: "Set up",
          commands,
        },
      });
      expect(response.status(), await response.text()).toBe(200);
    },
    titles: async () =>
      (await read()).timeline.clips.filter((clip) => clip.title),
    videoTracks: async () =>
      (await read()).timeline.tracks
        .filter((track) => track.kind === "video")
        .map((track) => track.index),
    steps: async () =>
      HistorySchema.parse(
        await (await request.get(`${path}/history`)).json(),
      ).entries.filter((entry) => !entry.undone).length,
  };
}

const words = (page: Page) =>
  page
    .getByRole("complementary", { name: "Inspector" })
    .getByRole("textbox", { name: "Text", exact: true });

test("Alt+Shift+T adds a title above the destination in three track layouts, ready to type, and one undo removes it", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { before, edit, titles, videoTracks, steps } = await starter(
    page,
    request,
    "Add title",
  );
  await seekFrame(page, 60);
  const undo = () => historyStep(page, "Undo");

  // Layout 1: every track above V1 is occupied at the playhead, so the title gets a new top track.
  const start = await steps();
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(1);
  const [added] = await titles();
  expect(added).toMatchObject({
    track: 3,
    start: 60,
    duration: 150,
    text: "Title",
    title: { position: "lower-left" },
  });
  expect(await videoTracks()).toEqual([0, 1, 2, 3]);
  expect(await steps()).toBe(start + 1);
  // It is the selection, and its placeholder is selected in the inspector's Text field.
  await expect(
    page.locator(`.tl-lanes [data-clip="${added!.id}"].selected`),
  ).toHaveCount(1);
  await expect(words(page)).toBeFocused();
  expect(
    await words(page).evaluate((field: HTMLTextAreaElement) =>
      field.value.slice(field.selectionStart, field.selectionEnd),
    ),
  ).toBe("Title");
  // Typing replaces it, Enter saves, and the picture shows the words lower left.
  await page.keyboard.type("Ada Lovelace");
  await page.keyboard.press("Enter");
  const shown = page.frameLocator("iframe[data-live]").locator(`#${added!.id}`);
  await expect(shown).toHaveText("Ada Lovelace");
  await expect(shown).toHaveCSS("font-size", "64px");
  // Past its fade in, it is fully drawn.
  await seekFrame(page, 120);
  await expect(shown).toHaveCSS("opacity", "1");
  const box = (await shown.boundingBox())!;
  const picture = (await page
    .frameLocator("iframe[data-live]")
    .locator("[data-composition-id]")
    .first()
    .boundingBox())!;
  expect(box.x - picture.x).toBeLessThan(picture.width / 4);
  expect(box.y - picture.y).toBeGreaterThan(picture.height / 2);
  await seekFrame(page, 60);
  // The key does nothing while a field has the keyboard.
  await words(page).focus();
  await page.keyboard.press("Alt+Shift+T");
  await page.keyboard.press("Escape");
  // Undo takes back the words, then the title together with the track it made.
  await undo();
  await expect.poll(async () => (await titles())[0]?.text).toBe("Title");
  await undo();
  await expect.poll(titles).toHaveLength(0);
  expect(await videoTracks()).toEqual([0, 1, 2]);
  expect(before.clips.map((clip) => clip.id)).toHaveLength(3);

  // Layout 2: a free track above the destination takes the title, and no track is added.
  await edit([{ type: "setTrack", index: 3, kind: "video" }]);
  await expect(page.locator(".tl-head.video")).toHaveCount(4);
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(1);
  expect((await titles())[0]).toMatchObject({ track: 3, start: 60 });
  expect(await videoTracks()).toEqual([0, 1, 2, 3]);
  await page.keyboard.press("Escape");
  // A second title at the same frame finds that track taken and goes above it.
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(2);
  expect((await titles()).map((clip) => clip.track)).toEqual([3, 4]);
  await page.keyboard.press("Escape");
  await undo();
  await undo();
  await expect.poll(titles).toHaveLength(0);
  // A locked free track is skipped.
  await edit([{ type: "setTrack", index: 3, locked: true }]);
  await expect(
    page.getByRole("button", { name: "Lock V4", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(1);
  expect((await titles())[0]).toMatchObject({ track: 4 });
  await page.keyboard.press("Escape");
  await undo();
  await expect.poll(titles).toHaveLength(0);

  // Layout 3: the destination is the top track, so there is nothing above it to use.
  await edit([
    { type: "setTrack", index: 3, locked: false },
    { type: "removeTrack", index: 3 },
  ]);
  await expect(page.locator(".tl-head.video")).toHaveCount(3);
  await page.keyboard.press("Alt+3");
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(1);
  expect((await titles())[0]).toMatchObject({ track: 3 });
  expect(await videoTracks()).toEqual([0, 1, 2, 3]);
  await page.keyboard.press("Escape");
  await undo();
  await expect.poll(titles).toHaveLength(0);
  expect(await videoTracks()).toEqual([0, 1, 2]);
});

test("A new title draws in the open preview, and its fade matches a fresh load", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { titles } = await starter(page, request, "Title in place");
  // A title later on adds the track. The next one shares it, so the track styles stay.
  await seekFrame(page, 300);
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(1);
  await page.keyboard.press("Escape");
  await page.reload();
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 60);
  const live = page.locator("iframe[data-live]");
  const document = await live.getAttribute("src");
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(2);
  const added = (await titles()).find(({ start }) => start === 60)!;
  expect(added.track).toBe(3);
  const shown = page.frameLocator("iframe[data-live]").locator(`#${added.id}`);
  await expect(shown).toHaveCSS("opacity", "1");
  await expect(shown).toHaveCSS("font-family", /^"Instrument Sans",/);
  expect(await live.getAttribute("src"), "the document on screen").toBe(
    document,
  );
  await page.keyboard.press("Escape");
  // The default exit fades over frames 201 to 209.
  const opacities = async () => {
    const read: string[] = [];
    for (const frame of [60, 120, 201, 203, 205, 207, 209, 210]) {
      await seekFrame(page, frame);
      await expect(page.locator("iframe[data-live]")).not.toHaveAttribute(
        "data-seek-pending",
      );
      read.push(
        await shown.evaluate((element) => getComputedStyle(element).opacity),
      );
    }
    return read;
  };
  const inPlace = await opacities();
  expect(await live.getAttribute("src")).toBe(document);
  expect(new Set(inPlace).size, "distinct opacities").toBeGreaterThan(3);
  await page.reload();
  await waitForPreview(page, { timing: true });
  expect(await opacities()).toEqual(inPlace);
});

test("A title in an imported folder with no page font uses Inter", async ({
  page,
  request,
}, info) => {
  const directory = info.outputPath("project");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "index.html"),
    `<!DOCTYPE html>
<html><head><style>body{margin:0;background:#17242d}.clip{position:absolute}</style></head>
<body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="10" data-fps="30">
<div id="card" class="clip" data-start="0" data-duration="10" data-track-index="0"></div>
</main></body></html>`,
  );
  const imported = await request.post("/api/cutroom/projects/import", {
    data: { path: directory, name: "Imported project" },
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  const project = ProjectSchema.parse(await imported.json());
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 60);
  await page.keyboard.press("Alt+Shift+T");
  await expect(words(page)).toBeFocused();
  await page.keyboard.type("The first chapter");
  await page.keyboard.press("Enter");
  const shown = page
    .frameLocator("iframe[data-live]")
    .locator("[data-cutroom-title]");
  await expect(shown).toHaveText("The first chapter");
  await expect(shown).toHaveCSS("font-family", /^Inter,/);
});

test("Add title in the lane and track header menus does what the key does", async ({
  page,
  request,
}) => {
  const { titles } = await starter(page, request, "Add title menus");
  await seekFrame(page, 30);
  const item = (menu: string | RegExp) =>
    page
      .getByRole("menu", { name: menu })
      .getByRole("menuitem", { name: "Add title", exact: true });

  await page
    .locator(".tl-lanes [data-clip]")
    .first()
    .click({ button: "right" });
  await expect(item("Clip").locator("kbd")).toHaveText("Alt+Shift+T");
  await item("Clip").click();
  await expect.poll(titles).toHaveLength(1);
  expect((await titles())[0]).toMatchObject({ track: 3, start: 30 });
  await expect(words(page)).toBeFocused();
  await page.keyboard.press("Escape");

  await seekFrame(page, 200);
  await page
    .locator('.tl-head[data-row="0"]')
    .click({ button: "right", position: { x: 4, y: 4 } });
  await item(/^Track/).click();
  await expect.poll(titles).toHaveLength(2);
  // The first title's track is free again by then, so the second shares it.
  expect((await titles()).map((clip) => [clip.track, clip.start])).toEqual([
    [3, 30],
    [3, 200],
  ]);
  await expect(words(page)).toBeFocused();
});

test("on a vertical picture a new title starts larger, and the size it gets is the one saved", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Vertical title", width: 1080, height: 1920 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(3);
  await page.keyboard.press("Alt+Shift+T");
  await expect(words(page)).toBeFocused();
  await expect(
    page.frameLocator("iframe[data-live]").locator("[data-cutroom-title]"),
  ).toHaveCSS("font-size", "104px");
  await expect
    .poll(async () =>
      TimelineViewSchema.parse(
        await (
          await request.get(`/api/cutroom/projects/${project.id}/timeline`)
        ).json(),
      ).timeline.clips.flatMap((clip) => clip.title?.size ?? []),
    )
    .toEqual([104]);
});

test("a title added near the edge of a zoomed timeline scrolls into view whole, at the same zoom", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { titles } = await starter(page, request, "Title in view");
  const lanes = page.locator(".tl-scroll");
  const zoom = () =>
    page
      .locator(".tl-grid")
      .evaluate((grid: HTMLElement) =>
        Number(grid.style.getPropertyValue("--ppf")),
      );
  await seekFrame(page, 0);
  await page.keyboard.press("Control+=");
  await page.keyboard.press("Control+=");
  const zoomed = await zoom();
  const view = (await lanes.boundingBox())!;
  const ruler = (await page.locator(".tl-ruler").boundingBox())!;
  await page.mouse.click(view.x + view.width - 40, ruler.y + ruler.height / 2);
  await page.keyboard.press("Alt+Shift+T");
  await expect.poll(titles).toHaveLength(1);
  const [title] = await titles();
  const clip = page.locator(`.tl-lanes [data-clip="${title!.id}"]`);
  await expect(clip).toBeInViewport({ ratio: 1 });
  expect(await zoom()).toBe(zoomed);
});
