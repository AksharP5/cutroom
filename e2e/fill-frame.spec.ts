import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { historyStep } from "./menus";
import { createPositionProject, seekFrame } from "./position-helpers";
import { timelineClip } from "./timeline-picks";

const run = promisify(execFile);
const fitted =
  "position:absolute;inset:0;width:100%;height:100%;object-fit:contain";

/** One clip of the given shape in a frame of another, two seconds of a three-second timeline. */
async function open(
  page: Page,
  request: APIRequestContext,
  {
    frame,
    media,
    style = fitted,
  }: { frame: Size; media: Size; style?: string },
  kind: "video" | "image" = "video",
) {
  const { width, height } = frame;
  const file = kind === "video" ? "shot.mp4" : "shot.png";
  const attributes = `id="shot" class="clip" src="${file}" data-start="0" data-duration="2" data-track-index="0" data-label="Shot" style="${style}"`;
  const project = await createPositionProject(
    request,
    { name: "Shapes", width, height, duration: 3 },
    `<!doctype html><html><body style="margin:0"><main data-composition-id="main" data-width="${width}" data-height="${height}" data-fps="30" data-duration="3" style="position:relative;width:${width}px;height:${height}px;overflow:hidden">${
      kind === "video"
        ? `<video ${attributes} muted playsinline></video>`
        : `<img ${attributes}>`
    }</main></body></html>`,
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${media.width}x${media.height}:rate=30:duration=2`,
    ...(kind === "video"
      ? ["-c:v", "libx264", "-pix_fmt", "yuv420p"]
      : ["-frames:v", "1"]),
    join(project.path, file),
  ]);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await page.locator("[data-clip]").first().click();
  const placed = async () => {
    const clip = await timelineClip(request, project.id, "shot");
    return { scale: clip.scaleX, x: clip.x, y: clip.y };
  };
  return {
    placed,
    fill: page.getByRole("button", { name: "Fill frame", exact: true }),
    fit: page.getByRole("button", { name: "Fit in frame", exact: true }),
  };
}
type Size = { width: number; height: number };

const portrait = { width: 1080, height: 1920 };
const landscape = { width: 1920, height: 1080 };
const wide = { width: 320, height: 180 };
const tall = { width: 180, height: 320 };

test("Fill covers a portrait frame with wide footage, a drag chooses what shows, and Fit brings it all back", async ({
  page,
  request,
}) => {
  const { placed, fill, fit } = await open(page, request, {
    frame: portrait,
    media: wide,
  });
  await fill.click();
  // 16:9 in 9:16 has to grow by (16 / 9) squared.
  await expect.poll(placed).toEqual({ scale: 3.161, x: null, y: null });
  await expect(fit).toHaveCSS("opacity", "1");
  // Off the picture, nothing covers the footage.
  await page.mouse.move(5, 5);
  await expect(fit).toHaveCSS("opacity", "0");

  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const from = {
    x: picture.x + picture.width / 2,
    y: picture.y + picture.height / 4,
  };
  await page.mouse.move(from.x, from.y);
  await expect(fit).toHaveCSS("opacity", "1");
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y, { steps: 5 });
  await expect(fit).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(async () => (await placed()).x).toBeGreaterThan(0);
  expect((await placed()).scale).toBe(3.161);

  await page.mouse.move(5, 5);
  await page.keyboard.press("Tab");
  await fit.focus();
  await expect(fit).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect.poll(placed).toEqual({ scale: null, x: null, y: null });
  await historyStep(page, "Undo");
  await expect.poll(async () => (await placed()).scale).toBe(3.161);
});

test("Fill covers a landscape frame with a tall still", async ({
  page,
  request,
}) => {
  const { placed, fill } = await open(
    page,
    request,
    { frame: landscape, media: tall },
    "image",
  );
  await fill.click();
  await expect.poll(placed).toEqual({ scale: 3.161, x: null, y: null });
});

test("Fill stays away when the clip has the frame's shape, is off the playhead or was shrunk on purpose", async ({
  page,
  request,
}) => {
  const same = await open(page, request, { frame: landscape, media: wide });
  await expect(page.locator(".edit-select-outline")).toBeVisible();
  await expect(same.fill).toHaveCount(0);

  const inset = await open(page, request, {
    frame: portrait,
    media: wide,
    style: `${fitted};scale:0.4`,
  });
  await expect(page.locator(".edit-select-outline")).toBeVisible();
  await expect(inset.fill).toHaveCount(0);

  const { fill } = await open(page, request, { frame: portrait, media: wide });
  await expect(fill).toBeVisible();
  await seekFrame(page, 75);
  await expect(fill).toHaveCount(0);
});
