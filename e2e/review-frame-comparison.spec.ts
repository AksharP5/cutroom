import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { ReviewItemSchema } from "../src/shared/review";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";

const desktop = { width: 1440, height: 900 };
test.use({ viewport: desktop });

const scene = `<template><main data-composition-id="review" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="1">
<div id="outgoing" class="clip" data-start="0" data-duration="0.033333" data-track-index="0" style="position:absolute;inset:0;background:#ff0000"></div>
<div id="incoming" class="clip" data-start="0.033333" data-duration="0.966667" data-track-index="0" style="position:absolute;inset:0;background:#00ff00"></div>
</main></template>`;

async function pixels(image: Locator) {
  return image.evaluate(async (element: HTMLImageElement) => {
    await element.decode();
    const canvas = new OffscreenCanvas(
      element.naturalWidth,
      element.naturalHeight,
    );
    const paint = canvas.getContext("2d");
    if (!paint) throw new Error("The browser could not sample the frame.");
    paint.drawImage(element, 0, 0);
    return [
      [0.75, 0.75],
      [0.25, 0.5],
    ].map(([x, y]) =>
      Array.from(
        paint.getImageData(x * canvas.width, y * canvas.height, 1, 1).data,
      ),
    );
  });
}

test("completed review notes compare their saved frame with the current cut at the same timestamp", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review comparison", width: 320, height: 240 },
      })
    ).json(),
  );
  const composition = "compositions/review.html";
  const file = join(project.path, composition);
  const api = `/api/cutroom/projects/${project.id}`;
  const thumbnail = `/api/projects/${project.id}/thumbnail/${encodeURIComponent(composition)}`;
  await mkdir(join(project.path, "compositions"));
  await writeFile(file, scene);
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#headline"),
  ).toHaveText(project.name);

  const media = page.getByRole("region", { name: "Media" });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await media.locator(`[data-path="${composition}"]`).dblclick();
  const breadcrumb = page.getByRole("navigation", { name: "Composition" });
  await expect(breadcrumb).toContainText("review");
  await seekFrame(page, 1);
  await page.getByRole("button", { name: "Draw", exact: true }).click();
  const box = await page.locator(".edit-picture").boundingBox();
  if (!box) throw new Error("The scene picture is missing.");
  await page.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.5, {
    steps: 8,
  });
  await page.mouse.up();
  const body = "Change the incoming shot to blue";
  const field = page.getByLabel("What should change?");
  await field.fill(body);
  await field.press("Enter");

  const savedNote = async () =>
    z
      .object({ items: z.array(ReviewItemSchema) })
      .parse(await (await request.get(`${api}/review`)).json()).items[0];
  await expect.poll(async () => (await savedNote())?.framePath).toBeTruthy();
  const note = ReviewItemSchema.parse(await savedNote());
  expect(note).toMatchObject({ compositionPath: composition, time: 1 / 30 });

  const save = async (content: string) => {
    const { version } = SourceSchema.parse(
      await (
        await request.get(`${api}/source`, { params: { path: composition } })
      ).json(),
    );
    const reply = await request.put(`${api}/source`, {
      headers: { "x-cutroom-agent": "external" },
      data: { path: composition, expectedVersion: version, content },
    });
    expect(reply.status(), await reply.text()).toBe(200);
  };
  const blueScene = scene.replace("#00ff00", "#0000ff");
  await save(blueScene);
  const completed = await request.post(`${api}/review/${note.id}/agent`, {
    data: { type: "complete", note: "Changed the incoming shot to blue." },
  });
  expect(completed.status(), await completed.text()).toBe(200);
  expect(
    (await request.get(`${thumbnail}?t=0.033&format=png&output=source`)).ok(),
  ).toBe(true);

  await breadcrumb.getByRole("button", { name: project.name }).click();
  await expect(breadcrumb).toHaveCount(0);
  const selected = page.locator('.tl-clip[data-clip="headline"]');
  await selected.click();
  await seekFrame(page, 77);
  const time = page.getByRole("button", { name: /^Current time/ });
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(time).toHaveText("00:00:02:17");
  await expect(selected).toHaveClass(/\bselected\b/);
  await expect(play).toHaveAttribute("aria-pressed", "false");

  const history = async () => (await request.get(`${api}/history`)).json();
  const before = await history();
  const attachments = join(project.path, ".cutroom/attachments");
  const beforeAttachments = await readdir(attachments);
  const renders = () =>
    readdir(join(project.path, ".cutroom/renders"), { recursive: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      },
    );
  const beforeRenders = await renders();
  const captures: string[] = [];
  const isCapture = (url: URL) =>
    url.pathname === thumbnail && url.searchParams.get("output") === "source";
  const failFirst = Promise.withResolvers<void>();
  await page.route(isCapture, async (route) => {
    captures.push(route.request().url());
    if (captures.length !== 1) return route.fallback();
    await failFirst.promise;
    await route.fulfill({
      status: 503,
      json: { error: "Capture temporarily unavailable." },
    });
  });

  await page.getByRole("button", { name: "Review", exact: true }).click();
  const row = page.locator(`#review-note-${note.id}`);
  const open = row.getByRole("button", { name: "View annotated frame" });
  const dialog = page.getByRole("dialog", { name: "Review at 00:00:00:01" });
  const show = dialog.getByRole("button", { name: "View current frame" });
  const close = dialog.getByRole("button", { name: "Close dialog" });
  await open.click();
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("img", { name: body })
    .evaluate((image: HTMLImageElement) => image.decode());
  await page.screenshot({
    path: info.outputPath("annotated-only.png"),
    animations: "disabled",
  });
  await expect(
    dialog.getByText("Current timeline", { exact: true }),
  ).toBeHidden();
  expect(captures).toEqual([]);

  await show.click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Capturing current frame…",
  );
  failFirst.resolve();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Capture temporarily unavailable.",
  );
  const original = dialog
    .locator("figure")
    .filter({ hasText: "Annotated frame" });
  const current = dialog
    .locator("figure")
    .filter({ hasText: "Current timeline" });
  const [plain, mark] = await pixels(original.locator("img"));
  expect(plain).toEqual([0, 255, 0, 255]);
  // The pencil is paper.
  expect(mark).toEqual([237, 237, 237, 255]);

  await dialog.getByRole("button", { name: "Try again" }).click();
  const image = current.getByRole("img", {
    name: "Current frame at the saved timestamp",
  });
  await expect(image).toBeVisible();
  expect(await pixels(image)).toEqual([
    [0, 0, 255, 255],
    [0, 0, 255, 255],
  ]);
  expect(captures.map((url) => new URL(url).searchParams.get("t"))).toEqual([
    String(note.time),
    String(note.time),
  ]);
  const left = await original.boundingBox();
  const right = await current.boundingBox();
  if (!left || !right) throw new Error("The dialog is missing a frame.");
  expect(right.x).toBeGreaterThan(left.x);
  expect(right.y).toBe(left.y);
  await page.screenshot({
    path: info.outputPath("compared-frames.png"),
    animations: "disabled",
  });
  await page.setViewportSize({ width: 500, height: 900 });
  await expect
    .poll(async () => {
      const above = await original.boundingBox();
      const below = await current.boundingBox();
      return above && below ? below.y - above.y : 0;
    })
    .toBeGreaterThan(0);
  expect(
    await dialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
  await expect(
    dialog.getByRole("button", { name: "Hide current frame" }),
  ).toBeInViewport();
  await page.screenshot({
    path: info.outputPath("compared-frames-compact.png"),
    animations: "disabled",
  });
  await page.setViewportSize(desktop);
  await close.click();
  await expect(time).toHaveText("00:00:02:17");
  await expect(breadcrumb).toHaveCount(0);
  await expect(selected).toHaveClass(/\bselected\b/);
  await expect(play).toHaveAttribute("aria-pressed", "false");
  expect(await history()).toEqual(before);
  expect(await readdir(attachments)).toEqual(beforeAttachments);
  expect(await renders()).toEqual(beforeRenders);

  await row.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(row).toHaveAttribute("data-status", "accepted");
  await open.click();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    isCapture,
    async (route) => {
      started.resolve();
      await release.promise;
      await route.fulfill({
        status: 503,
        json: { error: "Late capture response." },
      });
    },
    { times: 1 },
  );
  const cancelled = page.waitForEvent("requestfailed", {
    predicate: (request) => isCapture(new URL(request.url())),
  });
  await show.click();
  await started.promise;
  await close.click();
  await expect(dialog).toHaveCount(0);
  release.resolve();
  expect((await cancelled).failure()?.errorText).toContain("ERR_ABORTED");

  await save(
    blueScene
      .replace('data-duration="1"', 'data-duration="0.033333"')
      .replace(/<div id="incoming".*<\/div>\n/, ""),
  );
  await open.click();
  await show.click();
  await expect(dialog.getByRole("alert")).toHaveText(/beyond the end/);
  await expect(original.locator("img")).toBeVisible();
  expect(captures).toHaveLength(2);

  const reread = page.waitForResponse((response) => {
    const { pathname, searchParams } = new URL(response.url());
    return (
      pathname === `${api}/timeline` &&
      searchParams.get("composition") === composition &&
      !response.ok()
    );
  });
  await rename(file, `${file}.bak`);
  await (await reread).finished();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(/missing|not found/i);
  await expect(original.locator("img")).toBeVisible();
  await expect(row.locator(".note-seek")).toHaveText("00:00:00:01");
  expect(captures).toHaveLength(2);
});
