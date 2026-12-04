import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

async function createVideoProject(request: APIRequestContext, name: string) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 1280, height: 720, duration: 10 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=30:duration=10",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "clip.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
    body{margin:0;background:#000}main{position:relative;width:1280px;height:720px;overflow:hidden}
    video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    </style></head><body><main id="main" data-composition-id="main" data-width="1280" data-height="720" data-duration="10" data-fps="30">
    <video id="clip-1" data-start="0" data-duration="10" data-track-index="0" muted src="clip.mp4"></video>
    </main></body></html>`,
  );
  const timeline = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  const markerRes = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: timeline.revision,
        commands: [{ type: "setMarker", frame: 150, name: "Middle" }],
      },
    },
  );
  expect(markerRes.ok(), await markerRes.text()).toBe(true);
  return project;
}

test("fullscreen entry/exit, controls layout, auto-hide, key-hide, volume and HUD", async ({
  page,
  request,
}) => {
  const project = await createVideoProject(request, "Fullscreen Controls");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();

  // 1. P toggles fullscreen on and off.
  await page.keyboard.press("KeyP");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement !== null))
    .toBe(true);

  const controls = page.locator(".edit-viewer > .fs-controls");
  const bar = controls.locator(".fs-bar");
  await expect(controls).toBeAttached();
  // Starts hidden on entry: picture alone on black, cursor hidden.
  await expect(controls).not.toHaveAttribute("data-visible");
  await expect(page.locator(".edit-viewer")).toHaveAttribute("data-fs-idle");
  await expect(page.locator(".edit-picture")).toHaveCSS("box-shadow", "none");
  await expect(controls).toHaveCSS("backdrop-filter", "none");

  // 2. Pointer movement reveals controls with exact 36 px row and 28 px insets.
  await page.mouse.move(720, 450);
  await expect(controls).toHaveAttribute("data-visible");
  await expect(page.locator(".edit-viewer")).not.toHaveAttribute(
    "data-fs-idle",
  );
  const metrics = await bar.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      height: Math.round(rect.height),
      left: Math.round(rect.left),
      right: Math.round(window.innerWidth - rect.right),
      bottom: Math.round(window.innerHeight - rect.bottom),
    };
  });
  expect(metrics).toEqual({ height: 36, left: 28, right: 28, bottom: 28 });

  // All expected controls are present in the bar.
  await expect(
    bar.getByRole("button", { name: "Play", exact: true }),
  ).toBeVisible();
  await expect(
    bar.getByRole("button", { name: "Mute", exact: true }),
  ).toBeVisible();
  await expect(bar.locator(".fs-time")).toHaveText("00:00:00:00");
  await expect(bar.locator(".programme-rail")).toBeVisible();
  await expect(bar.locator(".fs-duration")).toHaveText("00:00:10:00");
  await expect(
    bar.getByRole("button", { name: "Loop", exact: true }),
  ).toBeVisible();
  await expect(
    bar.getByRole("button", { name: "Exit fullscreen", exact: true }),
  ).toBeVisible();

  // 3. Hovering the rail shows FramePreview with chapter caption, and rail does not overlap duration.
  const railBox = (await bar.locator(".programme-rail").boundingBox())!;
  const durationBox = (await bar.locator(".fs-duration").boundingBox())!;
  expect(railBox.x + railBox.width).toBeLessThanOrEqual(durationBox.x);
  await page.mouse.move(
    railBox.x + railBox.width * 0.75,
    railBox.y + railBox.height / 2,
  );
  await expect(bar.locator(".frame-preview-position")).toHaveAttribute(
    "data-visible",
  );
  await expect(bar.locator(".frame-preview-label")).toHaveText("Middle");

  // 4. Wheel over speaker adjusts monitor volume and shows HUD centered in picture.
  const speaker = bar.getByRole("button", { name: "Mute", exact: true });
  const speakerBox = (await speaker.boundingBox())!;
  await page.mouse.move(
    speakerBox.x + speakerBox.width / 2,
    speakerBox.y + speakerBox.height / 2,
  );
  await expect(
    bar.getByRole("slider", { name: "Monitor volume" }),
  ).toBeVisible();
  await page.mouse.wheel(0, 100);
  const hud = page.locator(".edit-picture .viewer-hud");
  await expect(hud).toHaveAttribute("data-visible");
  await expect(hud).toContainText("95%");

  // 5. Any key hides controls immediately (even while pointer is over the bar).
  await page.keyboard.press("ArrowRight");
  await expect(controls).not.toHaveAttribute("data-visible");
  await expect(page.locator(".edit-viewer")).toHaveAttribute("data-fs-idle");

  // 6. Auto-hide after 2 s without pointer movement away from the bar.
  await page.mouse.move(720, 420);
  await expect(controls).toHaveAttribute("data-visible");
  await page.waitForTimeout(2300);
  await expect(controls).not.toHaveAttribute("data-visible");
  await expect(page.locator(".edit-viewer")).toHaveAttribute("data-fs-idle");

  // 7. Exit fullscreen via Exit fullscreen button.
  await page.mouse.move(720, 430);
  await expect(controls).toHaveAttribute("data-visible");
  await bar
    .getByRole("button", { name: "Exit fullscreen", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement))
    .toBeNull();
});

test("double-click on picture toggles fullscreen unless draw or comment is armed", async ({
  page,
  request,
}) => {
  const project = await createVideoProject(request, "Fullscreen Dblclick");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();

  const picture = page.locator(".edit-picture");
  const center = async () => {
    const box = (await picture.boundingBox())!;
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };

  // Arm Draw tool (D): double-click must NOT enter fullscreen.
  await page.keyboard.press("KeyD");
  await page.mouse.dblclick(...(await center()));
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();

  // Dismiss any draft note popover opened by the draw click, then switch back to Select (A).
  await page.keyboard.press("Escape");
  await page.keyboard.press("KeyA");
  await page.mouse.dblclick(...(await center()));
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement !== null))
    .toBe(true);

  await page.mouse.dblclick(...(await center()));
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement))
    .toBeNull();
});
