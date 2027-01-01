import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { startMediaDrag } from "./media-drag";
import { waitForPreview } from "./preview-ready";
import { historyStep } from "./menus";
import { seekFrame } from "./position-helpers";

const run = promisify(execFile);
const width = 640;
const height = 360;
const choose = async (page: Page, label: string, option: string | RegExp) => {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
};

test("New project remembers its format and the Inspector previews, applies and undoes a format change", async ({
  page,
  request,
}, info) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const newProject = page.getByRole("dialog", { name: "New project" });
  await newProject.getByLabel("Project name").fill("Vertical cut");
  await choose(page, "Size", /^Vertical/);
  await choose(page, "Frame rate", "59.94 fps");
  await newProject.screenshot({ path: info.outputPath("new-project.png") });
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/cutroom/projects"),
  );
  await newProject.getByRole("button", { name: "Create project" }).click();
  const project = ProjectSchema.parse(await (await created).json());
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  await expect(page).toHaveURL(new RegExp(`#project/${project.id}`));
  expect((await read()).timeline.fps).toEqual({ num: 60000, den: 1001 });
  expect((await read()).size).toEqual({ width: 1080, height: 1920 });
  // A new project is empty. A title off a whole second gives the rate change edges to move.
  const added = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: (await read()).revision,
        commands: [
          {
            type: "insert",
            track: 0,
            at: 1,
            clip: { kind: "title", text: "Vertical cut", duration: 120 },
          },
        ],
      },
    },
  );
  expect(added.ok(), await added.text()).toBe(true);
  // The viewer has the project's shape before its page has loaded.
  const opened = Promise.withResolvers<void>();
  await page.route("**/isolated-preview?*", async (route) => {
    await opened.promise;
    await route.continue();
  });
  await page.reload({ waitUntil: "commit" });
  await expect
    .poll(async () => {
      const box = await page.locator(".edit-picture").boundingBox();
      return box && box.height / box.width;
    })
    .toBeCloseTo(16 / 9, 1);
  await expect(page.locator(".edit-stage")).not.toHaveAttribute(
    "data-preview-ready",
  );
  opened.resolve();

  await page.getByRole("button", { name: "Edit timeline format" }).click();
  const format = page.getByRole("dialog", { name: "Timeline format" });
  await choose(page, "Size", "Custom");
  await format.getByLabel("Width").fill("768");
  await format.getByLabel("Height").fill("512");
  await choose(page, "Frame rate", "24 fps");
  await expect(format.getByRole("status")).toContainText("edges move");
  await format.screenshot({ path: info.outputPath("change-format.png") });
  await format.getByRole("button", { name: "Apply format" }).click();
  await expect(format).toBeHidden();
  expect((await read()).size).toEqual({ width: 768, height: 512 });
  expect((await read()).timeline.fps).toEqual({ num: 24, den: 1 });
  await historyStep(page, "Undo");
  await expect
    .poll(async () => (await read()).timeline.fps)
    .toEqual({ num: 60000, den: 1001 });
  await historyStep(page, "Redo");
  await expect
    .poll(async () => (await read()).timeline.fps)
    .toEqual({ num: 24, den: 1 });

  await page.goto("/");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  await expect(
    newProject.getByRole("combobox", { name: "Size", exact: true }),
  ).toContainText("Vertical");
  await expect(
    newProject.getByRole("combobox", { name: "Frame rate" }),
  ).toContainText("59.94 fps");
});

/** Six binary blocks encode every picture number from 0 through 59. */
async function shownFrame(page: Page) {
  const png = (await page.locator(".edit-picture").screenshot()).toString(
    "base64",
  );
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(
      new Blob([bytes], { type: "image/png" }),
    );
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext(
      "2d",
    )!;
    context.drawImage(bitmap, 0, 0);
    let label = 0;
    for (let bit = 0; bit < 6; bit++) {
      const x = Math.floor(((bit + 0.5) * bitmap.width) / 6);
      const red = context.getImageData(x, Math.floor(bitmap.height / 20), 1, 1)
        .data[0]!;
      if (red > 128) label |= 1 << bit;
    }
    return label;
  }, png);
}

test("the first drop offers a format match, then the viewer and export show all 60 source pictures", async ({
  page,
  request,
}, info) => {
  test.setTimeout(120_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Numbered 60 fps", width: 960, height: 540 },
      })
    ).json(),
  );
  const source = join(project.path, "numbered.webm");
  const bits = Array.from(
    { length: 6 },
    (_, bit) =>
      `drawbox=x=${Math.floor((bit * width) / 6)}:y=0:w=${Math.ceil(width / 6)}:h=36:color=white:t=fill:enable='eq(mod(floor(n/${2 ** bit}),2),1)'`,
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${width}x${height}:r=60:d=1`,
    "-vf",
    `drawbox=x=0:y=0:w=${width}:h=36:color=black:t=fill,${bits.join(",")}`,
    "-c:v",
    "libvpx-vp9",
    "-threads",
    "2",
    "-deadline",
    "realtime",
    source,
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body style="margin:0;background:#111"><main id="main" data-composition-id="main" data-width="960" data-height="540" data-duration="1" style="position:relative;width:100%;height:100%"></main></body></html>',
  );
  await page.goto(`/#project/${project.id}`);
  await startMediaDrag(
    page,
    page.getByRole("listitem", { name: "numbered.webm" }),
  );
  const lane = (await page.locator(".tl-lane.video").first().boundingBox())!;
  await page.mouse.move(lane.x + 2, lane.y + lane.height / 2, { steps: 8 });
  await page.mouse.up();

  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  const match = page.getByRole("button", { name: "Match", exact: true });
  await expect(match).toBeVisible();
  await expect(page.locator(".toast")).toContainText("640 × 360 · 60 fps");
  expect((await read()).timeline.fps.num).toBe(30);
  await waitForPreview(page);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => shownFrame(page)).toBe(2);
  await page
    .locator(".edit-picture")
    .screenshot({ path: info.outputPath("frame-01-before.png") });
  await match.click();
  await expect.poll(async () => (await read()).timeline.fps.num).toBe(60);
  expect((await read()).size).toEqual({ width, height });
  await historyStep(page, "Undo");
  await expect.poll(async () => (await read()).timeline.fps.num).toBe(30);
  expect((await read()).timeline.clips).toHaveLength(1);
  await historyStep(page, "Redo");
  await expect.poll(async () => (await read()).timeline.fps.num).toBe(60);
  await waitForPreview(page);
  await expect(page.locator(".inspector-facts")).toContainText("60 fps");

  await page.keyboard.press("Home");
  for (let frame = 0; frame < 60; frame++) {
    await expect.poll(() => shownFrame(page)).toBe(frame);
    if (frame === 1)
      await page
        .locator(".edit-picture")
        .screenshot({ path: info.outputPath("frame-01.png") });
    if (frame < 59) await page.keyboard.press("ArrowRight");
  }

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await expect(dialog).toContainText("Project, 640 × 360");
  await expect(dialog).toContainText("Project, 60 fps");
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  const { outputPath } = z
    .object({ outputPath: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  const { stdout: rate } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=avg_frame_rate",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    outputPath,
  ]);
  expect(rate.trim()).toBe("60/1");
  const { stdout: labels } = await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      outputPath,
      "-vf",
      "crop=640:36:0:0,format=gray",
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 2_000_000 },
  );
  expect(labels.length).toBe(60 * width * 36);
  for (let frame = 0; frame < 60; frame++) {
    let label = 0;
    for (let bit = 0; bit < 6; bit++) {
      const x = Math.floor(((bit + 0.5) * width) / 6);
      if (labels[frame * width * 36 + 18 * width + x]! > 128) label |= 1 << bit;
    }
    expect(label).toBe(frame);
  }
});

async function firstDrop(page: Page, source: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await dialog.getByLabel("Project name").fill("First drop");
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/projects"),
  );
  await dialog.getByRole("button", { name: "Create project" }).click();
  const project = ProjectSchema.parse(await (await created).json());
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30:d=6",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    source,
  ]);
  await expect(page).toHaveURL(new RegExp(`#project/${project.id}`));
  await page
    .getByRole("region", { name: "Media", exact: true })
    .locator('input[type="file"]')
    .setInputFiles(source);
  return project;
}

async function dropVideo(
  page: Page,
  from = page.getByRole("listitem", { name: "take.mp4" }),
) {
  await startMediaDrag(page, from);
  const lane = (await page.locator(".tl-lane.video").first().boundingBox())!;
  await page.mouse.move(lane.x + 2, lane.y + lane.height / 2, { steps: 8 });
  await page.mouse.up();
  const match = page.getByRole("button", { name: "Match", exact: true });
  await expect(match).toBeVisible();
  return match;
}

test("Match after marking In keeps the mark through a format Undo", async ({
  page,
}, info) => {
  const project = await firstDrop(page, info.outputPath("take.mp4"));
  const match = await dropVideo(page);
  await seekFrame(page, 90);
  const marking = page.waitForRequest("**/commands");
  const release = Promise.withResolvers<void>();
  await page.route(
    "**/commands",
    async (route) => {
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.keyboard.press("i");
  await marking;
  await match.click();
  release.resolve();

  const facts = page.locator(".inspector-facts");
  await expect(facts).toContainText("640 × 360");
  await expect(facts).toContainText("00:00:03:00");
  await historyStep(page, "Undo");
  await expect(facts).toContainText("1920 × 1080");
  await expect(facts).toContainText("00:00:03:00");
  expect(await readFile(join(project.path, "index.html"), "utf8")).toContain(
    'src="assets/take.mp4"',
  );
});

test("Match follows a video renamed in Media while Source stays open", async ({
  page,
}, info) => {
  const project = await firstDrop(page, info.outputPath("take.mp4"));
  const row = page.getByRole("listitem", { name: "take.mp4" });
  await expect(row).toHaveAttribute("draggable", "true");
  await row.dblclick();
  const name = page.locator(".edit-source-name");
  await expect(name).toHaveText("take.mp4");
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  await page.getByRole("textbox", { name: "Rename take.mp4" }).fill("renamed");
  await page.keyboard.press("Enter");
  await expect(name).toHaveText("renamed.mp4");
  await expect(
    page.getByRole("listitem", { name: "renamed.mp4" }),
  ).toHaveAttribute("draggable", "true");
  const match = await dropVideo(page, page.locator(".edit-source-media"));
  await match.click();
  await expect(page.locator(".inspector-facts")).toContainText("640 × 360");
  expect(await readFile(join(project.path, "index.html"), "utf8")).toContain(
    'src="assets/renamed.mp4"',
  );
});

test("Match refuses a video replaced while the first drop is saving", async ({
  page,
}, info) => {
  const project = await firstDrop(page, info.outputPath("take.mp4"));
  const replacement = join(project.path, "replacement.mp4");
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=s=320x240:r=30:d=6",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    replacement,
  ]);
  await page.route(
    "**/commands",
    async (route) => {
      const response = await route.fetch();
      const reprobed = page.waitForResponse(
        (reply) =>
          reply.url().includes("/media/probe?") &&
          reply.url().includes("take.mp4") &&
          reply.status() === 200,
      );
      await rename(replacement, join(project.path, "assets", "take.mp4"));
      await reprobed;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const match = await dropVideo(page);
  await seekFrame(page, 90);
  await page.keyboard.press("i");
  const facts = page.locator(".inspector-facts");
  await expect(facts).toContainText("00:00:03:00");
  await match.click();
  await expect(page.locator(".toast")).toContainText(
    "The video to match changed",
  );
  await expect(facts).toContainText("1920 × 1080");
  await expect(facts).toContainText("00:00:03:00");
});

test("the first drop offers a supported rate near variable-rate footage's average", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Variable-rate recording" },
      })
    ).json(),
  );
  const source = join(project.path, "variable.mp4");
  // Drop one of 360 pictures and keep the timestamps of the rest.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x240:r=60:d=6",
    "-vf",
    "select='not(eq(n,120))'",
    "-fps_mode",
    "vfr",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    "-video_track_timescale",
    "60000",
    source,
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<main id="main" data-composition-id="main" data-width="1920" data-height="1080"></main>',
  );
  await page.goto(`/#project/${project.id}`);
  await startMediaDrag(
    page,
    page.getByRole("listitem", { name: "variable.mp4" }),
  );
  const lane = (await page.locator(".tl-lane.video").first().boundingBox())!;
  await page.mouse.move(lane.x + 2, lane.y + lane.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator(".toast")).toContainText("320 × 240 · 59.94 fps");
  await page.getByRole("button", { name: "Match", exact: true }).click();
  await expect
    .poll(
      async () =>
        TimelineViewSchema.parse(
          await (
            await request.get(`/api/cutroom/projects/${project.id}/timeline`)
          ).json(),
        ).timeline.fps,
    )
    .toEqual({ num: 60000, den: 1001 });
});

test("Escape leaves the format dialog open while a format change is applying", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Busy format", width: 960, height: 540 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Edit timeline format" }).click();
  const format = page.getByRole("dialog", { name: "Timeline format" });
  await format.getByLabel("Width").fill("768");
  const apply = format.getByRole("button", { name: "Apply format" });
  await expect(apply).toBeEnabled();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/cutroom/projects/${project.id}/commands`, (route) =>
    route.request().method() === "POST"
      ? held.then(() => route.continue())
      : route.continue(),
  );
  await apply.click();
  await expect(format.getByRole("button", { name: "Applying…" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(format).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(format).toBeVisible();
  await expect(format.getByRole("button", { name: "Applying…" })).toBeVisible();
  release();
  await expect(format).toBeHidden();
});

test("motion blur keeps settings made by hand until a choice replaces them, and plays in the viewer", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Fast card", width: 1280, height: 720 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const html = (await readFile(index, "utf8"))
    .replace(
      /<main([^>]*)>/,
      '<main$1 data-motion-blur="on" data-motion-blur-shutter="480">',
    )
    .replace(
      "</main>",
      `<div id="card" class="clip" data-start="0" data-duration="4" data-track-index="0" style="position:absolute;left:0;top:200px;width:200px;height:200px;background:#e0744f"></div></main>
<script>window.__timelines={main:gsap.timeline({paused:true}).fromTo("#card",{x:0},{x:1000,duration:0.5,ease:"none",repeat:7,yoyo:true})}</script>`,
    );
  await writeFile(index, html);
  await page.goto(`/#project/${project.id}`);
  const blur = page.getByRole("radiogroup", { name: "Motion blur" });
  const choice = (name: string) => blur.getByRole("radio", { name });
  const note = page.getByText("Exports take longer with motion blur on.");
  await expect(choice("Custom")).toBeChecked();
  await expect(note).toBeVisible();
  expect(await readFile(index, "utf8")).toBe(html);

  await choice("Strong").click();
  await expect(choice("Strong")).toBeChecked();
  await expect(choice("Custom")).toHaveCount(0);
  await expect
    .poll(() => readFile(index, "utf8"))
    .toContain('data-motion-blur-shutter="720"');
  await waitForPreview(page);
  await page.keyboard.press("Space");
  await expect
    .poll(() =>
      page
        .frameLocator(".edit-frame[data-live]")
        .locator("#card")
        .evaluate((card) => getComputedStyle(card).filter.includes("url(")),
    )
    .toBe(true);
  await page.keyboard.press("Space");

  await historyStep(page, "Undo");
  await expect(choice("Custom")).toBeChecked();
  await expect.poll(() => readFile(index, "utf8")).toBe(html);
  await choice("Off").click();
  await expect(choice("Off")).toBeChecked();
  await expect(note).toHaveCount(0);
  await expect
    .poll(() => readFile(index, "utf8"))
    .not.toContain("data-motion-blur");
});
