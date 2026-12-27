import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

async function createVideoProject(
  request: APIRequestContext,
  name: string,
  options: { white?: boolean } = {},
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 1280, height: 720, duration: 10 },
      })
    ).json(),
  );
  const videoSource = options.white
    ? "color=white:size=1280x720:rate=30:duration=10"
    : "testsrc2=size=1280x720:rate=30:duration=10";
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    videoSource,
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=10",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "96k",
    "-shortest",
    join(project.path, "clip.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
    body{margin:0;background:${options.white ? "#ffffff" : "#000"}}main{position:relative;width:1280px;height:720px;overflow:hidden}
    video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    </style></head><body><main id="main" data-composition-id="main" data-width="1280" data-height="720" data-duration="10" data-fps="30">
    <video id="clip-1" data-start="0" data-duration="10" data-track-index="0" src="clip.mp4"></video>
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

async function previewVideoVolume(page: Page) {
  return page
    .frameLocator('.edit-picture iframe[data-live="true"]')
    .locator("video#clip-1")
    .evaluate((el: HTMLVideoElement) => el.volume);
}

test("fullscreen entry/exit, controls layout, auto-hide, key-hide, monitor gain, and HUD", async ({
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

  // 4. Wheel over speaker adjusts monitor volume, shows HUD, and never compounds on seek.
  const speaker = bar.getByRole("button", { name: "Mute", exact: true });
  const speakerBox = (await speaker.boundingBox())!;
  await page.mouse.move(
    speakerBox.x + speakerBox.width / 2,
    speakerBox.y + speakerBox.height / 2,
  );
  const slider = bar.getByRole("slider", { name: "Monitor volume" });
  await expect(slider).toBeVisible();
  await page.mouse.wheel(0, 100);
  const hud = page.locator(".edit-picture .viewer-hud");
  await expect(hud).toHaveAttribute("data-visible");
  await expect(hud).toContainText("95%");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.95, 4);

  // 5. Any transport key outside controls hides immediately, and seeking keeps 0.95 (not 0.9025).
  await page.keyboard.press("ArrowRight");
  await expect(controls).not.toHaveAttribute("data-visible");
  await expect(page.locator(".edit-viewer")).toHaveAttribute("data-fs-idle");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.95, 4);

  // Set volume to 50% via slider, verify after seek, after iframe reload, and in scrub audio.
  await page.mouse.move(720, 450);
  await expect(controls).toHaveAttribute("data-visible");
  await page.mouse.move(
    speakerBox.x + speakerBox.width / 2,
    speakerBox.y + speakerBox.height / 2,
  );
  await expect(slider).toBeVisible();
  await slider.fill("50");
  await slider.blur();
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.5, 4);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.5, 4);

  // Trigger scrub audio via shuttle (L twice = 2x) and verify scrub audio output gain matches 0.5.
  await page.keyboard.press("KeyL");
  await page.keyboard.press("KeyL");
  await expect
    .poll(() => page.evaluate(() => window.cutroomScrubAudio?.gain() ?? null))
    .toBeCloseTo(0.5, 4);
  await page.keyboard.press("KeyK");

  // Reload preview iframe with a faded 4s clip and verify monitor gain applies once across
  // eviction and re-entry (50% monitor * 50% fade at t=1s = 0.25, not 0.125).
  const indexPath = join(project.path, "index.html");
  await writeFile(
    indexPath,
    `<!doctype html><html><head><style>
    body{margin:0;background:#000}main{position:relative;width:1280px;height:720px;overflow:hidden}
    video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    </style></head><body><!-- reload --><main id="main" data-composition-id="main" data-width="1280" data-height="720" data-duration="10" data-fps="30">
    <video id="clip-1" data-start="0" data-duration="4" data-fade-in="2" data-track-index="0" src="clip.mp4"></video>
    </main></body></html>`,
  );
  await expect(
    page.locator('.edit-picture iframe[data-live="true"][src*="v=2"]'),
  ).toBeVisible();
  // Step from 0 to 1s (30 frames) = halfway through the 2s fade-in -> 0.5 fade * 0.5 monitor = 0.25.
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.25, 3);
  // Seek past the 4s clip (to 6s) so eviction runs, then seek back to 1s: gain must stay 0.25.
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.waitForTimeout(100);
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.25, 3);

  // Script-authored el.volume without data-volume must survive a bridge volume write + sync tick,
  // Play -> Pause inside the clip, and Play past the clip's end -> Pause -> seek back.
  await writeFile(
    indexPath,
    `<!doctype html><html><head><style>
    body{margin:0;background:#000}main{position:relative;width:1280px;height:720px;overflow:hidden}
    video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    </style></head><body><!-- script-authored --><main id="main" data-composition-id="main" data-width="1280" data-height="720" data-duration="10" data-fps="30">
    <video id="clip-1" data-start="0" data-duration="0.6" data-track-index="0" src="clip.mp4"></video>
    </main><script>document.getElementById("clip-1").volume = 0.4;</script></body></html>`,
  );
  await expect(
    page.locator('.edit-picture iframe[data-live="true"][src*="v=3"]'),
  ).toBeVisible();
  await page.keyboard.press("Home");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.2, 3);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.2, 3);
  // Play then Pause inside the clip must preserve 0.20 across the Web Audio handoff.
  await page.keyboard.press("Space");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(1, 3);
  await page.keyboard.press("Space");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.2, 3);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.2, 3);
  // Play past the 0.6 s end (routed eviction), Pause, then seek back: must still hold 0.20.
  await page.keyboard.press("Space");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(1, 3);
  await page.waitForTimeout(900);
  await page.keyboard.press("Space");
  await page.keyboard.press("Home");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.2, 3);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.2, 3);

  // Removing a volume automation lane on a clip without data-volume must restore unity
  // scaled by monitor gain (0.5), rather than retaining the lane's last resolved level (0.125).
  await writeFile(
    indexPath,
    `<!doctype html><html><head><style>
    body{margin:0;background:#000}main{position:relative;width:1280px;height:720px;overflow:hidden}
    video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    </style></head><body><!-- automation-lane --><main id="main" data-composition-id="main" data-width="1280" data-height="720" data-duration="10" data-fps="30">
    <video id="clip-1" data-start="0" data-duration="10" data-track-index="0" data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":0.25}]}]}' src="clip.mp4"></video>
    </main></body></html>`,
  );
  await expect(
    page.locator('.edit-picture iframe[data-live="true"][src*="v=4"]'),
  ).toBeVisible();
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.125, 3);
  await page
    .frameLocator('.edit-picture iframe[data-live="true"]')
    .locator("video#clip-1")
    .evaluate((el) => {
      el.removeAttribute("data-automation");
    });
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.5, 3);

  // A clip with data-volume="0.4" joining the Web Audio graph on Play must not keep
  // writing unity on every sync tick or restore 0.4 onto el.volume while Web Audio owns it.
  await writeFile(
    indexPath,
    `<!doctype html><html><head><style>
    body{margin:0;background:#000}main{position:relative;width:1280px;height:720px;overflow:hidden}
    video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    </style></head><body><!-- webaudio-routed --><main id="main" data-composition-id="main" data-width="1280" data-height="720" data-duration="10" data-fps="30">
    <video id="clip-1" data-start="0" data-duration="0.6" data-volume="0.4" data-track-index="0" src="clip.mp4"></video>
    </main></body></html>`,
  );
  await expect(
    page.locator('.edit-picture iframe[data-live="true"][src*="v=5"]'),
  ).toBeVisible();
  await page.keyboard.press("Home");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(0.2, 3);
  const frame5 = page.frameLocator(
    '.edit-picture iframe[data-live="true"][src*="v=5"]',
  );
  await frame5.locator("video#clip-1").evaluate((el: HTMLVideoElement) => {
    const desc = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      "volume",
    )!;
    const writes: number[] = [];
    (window as unknown as { __volWrites?: number[] }).__volWrites = writes;
    Object.defineProperty(el, "volume", {
      configurable: true,
      get() {
        return desc.get!.call(this);
      },
      set(v: number) {
        writes.push(v);
        desc.set!.call(this, v);
      },
    });
  });
  await page.keyboard.press("Space");
  await expect.poll(() => previewVideoVolume(page)).toBeCloseTo(1, 3);
  // Let playback cross the 0.6 s clip end so eviction runs while Web Audio still owns the element.
  await page.waitForTimeout(900);
  const writesDuringPlay = await frame5
    .locator("video#clip-1")
    .evaluate(
      () => (window as unknown as { __volWrites?: number[] }).__volWrites ?? [],
    );
  expect(writesDuringPlay).toEqual([1]);
  expect(await previewVideoVolume(page)).toBeCloseTo(1, 3);
  await page.keyboard.press("Space");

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

test("double-click toggles fullscreen on picture and Source media, but ignores draw, transform handles, and Source letterbox", async ({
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

  // Grab the clip on the picture so corner transform handles appear, then double-click a handle.
  await page.mouse.click(...(await center()));
  await page.mouse.click(...(await center()));
  const handle = page.locator('.edit-select-outline b[data-corner="se"]');
  await expect(handle).toBeVisible();
  const handleBox = (await handle.boundingBox())!;
  await page.mouse.dblclick(
    handleBox.x + handleBox.width / 2,
    handleBox.y + handleBox.height / 2,
  );
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();

  // Double-click on the picture enters and exits fullscreen.
  await page.mouse.dblclick(...(await center()));
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement !== null))
    .toBe(true);
  await page.mouse.dblclick(...(await center()));
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement))
    .toBeNull();

  // Open clip.mp4 in Source view: letterbox double-click must NOT enter fullscreen,
  // while double-clicking the pictured media area DOES.
  await page
    .getByRole("region", { name: "Media" })
    .getByText("clip.mp4")
    .dblclick();
  const sourceStage = page.locator(".edit-source-stage");
  const sourceMedia = page.locator(".edit-source-media");
  await expect(sourceMedia).toBeVisible();
  const stageBox = (await sourceStage.boundingBox())!;
  const mediaBox = (await sourceMedia.boundingBox())!;
  // Find a point strictly inside stageBox but outside mediaBox (the black letterbox).
  const letterbox =
    mediaBox.x - stageBox.x > 10
      ? [stageBox.x + 5, stageBox.y + stageBox.height / 2]
      : [stageBox.x + stageBox.width / 2, stageBox.y + 2];
  await page.mouse.dblclick(letterbox[0]!, letterbox[1]!);
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();

  await page.mouse.dblclick(
    mediaBox.x + mediaBox.width / 2,
    mediaBox.y + mediaBox.height / 2,
  );
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement !== null))
    .toBe(true);
  await page.keyboard.press("KeyP");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement))
    .toBeNull();
});

test("fullscreen keyboard focus retention and volume slider arrow keys", async ({
  page,
  request,
}) => {
  const project = await createVideoProject(request, "Fullscreen Keyboard");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();

  await page.keyboard.press("KeyP");
  await expect(page.locator(".edit-viewer:fullscreen")).toHaveAttribute(
    "data-fs-idle",
  );

  const controls = page.locator(".edit-viewer > .fs-controls");
  const bar = controls.locator(".fs-bar");

  // Reveal and move keyboard focus to Exit fullscreen; move pointer away and wait past 2 s.
  await page.mouse.move(720, 450);
  await expect(controls).toHaveAttribute("data-visible");
  const exitBtn = bar.getByRole("button", {
    name: "Exit fullscreen",
    exact: true,
  });
  await exitBtn.focus();
  await page.mouse.move(720, 300);
  await page.waitForTimeout(2300);
  await expect(controls).toHaveAttribute("data-visible");
  await expect(exitBtn).toBeFocused();

  // Leaving focus re-arms the 2 s auto-hide timer.
  await exitBtn.blur();
  await page.waitForTimeout(2300);
  await expect(controls).not.toHaveAttribute("data-visible");

  // Focusing Mute opens the volume slider popover for keyboard users; Tab reaches the slider.
  const muteBtn = bar.getByRole("button", { name: "Mute", exact: true });
  await muteBtn.focus();
  await expect(controls).toHaveAttribute("data-visible");
  const slider = bar.getByRole("slider", { name: "Monitor volume" });
  await expect(slider).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(slider).toBeFocused();

  // ArrowLeft/ArrowRight adjust volume without stepping the playhead or hiding the bar.
  await expect(bar.locator(".fs-time")).toHaveText("00:00:00:00");
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveValue("95");
  await expect(bar.locator(".fs-time")).toHaveText("00:00:00:00");
  await expect(controls).toHaveAttribute("data-visible");

  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveValue("97");
  await expect(bar.locator(".fs-time")).toHaveText("00:00:00:00");
  await expect(controls).toHaveAttribute("data-visible");

  // One Escape closes the volume slider popover and returns focus to Mute without reopening it.
  await page.keyboard.press("Escape");
  await expect(slider).not.toBeVisible();
  await expect(muteBtn).toBeFocused();
  await expect(controls).toHaveAttribute("data-visible");

  // Tab reaches the playhead. Its step keys keep the controls up and the clock in sync.
  await page.keyboard.press("Tab");
  const rail = bar.getByRole("slider", { name: "Playhead" });
  await expect(rail).toBeFocused();
  await expect(rail).toHaveAttribute("aria-valuemax", "299");
  await page.keyboard.press("PageUp");
  await page.keyboard.press("ArrowDown");
  await expect(rail).toHaveAttribute("aria-valuenow", "29");
  await expect(rail).toHaveAttribute("aria-valuetext", "00:00:00:29");
  await expect(bar.locator(".fs-time")).toHaveText("00:00:00:29");
  await page.keyboard.press("End");
  await expect(rail).toHaveAttribute("aria-valuenow", "299");
  await expect(rail).toBeFocused();
  await expect(controls).toHaveAttribute("data-visible");

  // Unbound keys (such as F9) must not hide the toolbar.
  await rail.blur();
  await page.mouse.move(720, 460);
  await expect(controls).toHaveAttribute("data-visible");
  await page.keyboard.press("F9");
  await expect(controls).toHaveAttribute("data-visible");
});

test("exiting Source fullscreen mid-scrub releases transport so Play works on first click", async ({
  page,
  request,
}) => {
  const project = await createVideoProject(request, "Fullscreen Source Scrub");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();

  await page
    .getByRole("region", { name: "Media" })
    .getByText("clip.mp4")
    .dblclick();
  await expect(page.locator(".edit-source-media")).toBeVisible();

  const source = page
    .locator(".edit-source")
    .getByRole("slider", { name: "Playhead" });
  await source.focus();
  await page.keyboard.press("ArrowRight");
  await expect(source).toHaveAttribute("aria-valuetext", "00:00:00:01");
  // The timeline stays loaded underneath Source. It must not take the keyboard.
  await page.locator(".programme-rail-slot").focus();
  await expect(source).toBeFocused();

  await page.keyboard.press("KeyP");
  await expect(page.locator(".edit-viewer:fullscreen")).toHaveAttribute(
    "data-fs-idle",
  );
  await page.mouse.move(720, 450);
  const controls = page.locator(".edit-viewer > .fs-controls");
  await expect(controls).toHaveAttribute("data-visible");

  const rail = controls.locator(".fs-rail .edit-scrub");
  const box = (await rail.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);

  // Press P while still holding the Source rail, then release outside fullscreen.
  await page.keyboard.press("KeyP");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement))
    .toBeNull();
  await page.mouse.up();

  // First click on Play must start playback immediately rather than clearing a stuck scrub.
  const playBtn = page
    .locator(".shell-bar")
    .getByRole("button", { name: "Play", exact: true });
  await playBtn.click();
  await expect(playBtn).toHaveAttribute("aria-pressed", "true");
  await playBtn.click();
});

test("fullscreen controls meet WCAG contrast over pure white footage", async ({
  page,
  request,
}) => {
  const project = await createVideoProject(request, "Fullscreen White", {
    white: true,
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();

  await page.keyboard.press("KeyP");
  await expect(page.locator(".edit-viewer:fullscreen")).toHaveAttribute(
    "data-fs-idle",
  );
  await page.mouse.move(640, 360);
  const controls = page.locator(".edit-viewer > .fs-controls");
  await expect(controls).toHaveAttribute("data-visible");
  await expect(controls).toHaveCSS("backdrop-filter", "none");

  const ratios = await page.evaluate(() => {
    const controlsEl = document.querySelector<HTMLElement>(".fs-controls")!;
    const barEl = document.querySelector<HTMLElement>(".fs-bar")!;
    const timeEl = document.querySelector<HTMLElement>(".fs-time")!;
    const durationEl = document.querySelector<HTMLElement>(".fs-duration")!;
    const loopEl = document.querySelector<HTMLElement>(
      '.fs-bar button[aria-label="Loop"]',
    )!;
    const controlsRect = controlsEl.getBoundingClientRect();
    const barRect = barEl.getBoundingClientRect();
    const bg = getComputedStyle(controlsEl).backgroundImage;
    // Parse stops from linear-gradient(to top, rgba(...) X%, ...)
    const stopRegex =
      /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)\s*([\d.]+)%/g;
    const stops: { a: number; pos: number }[] = [];
    for (const match of bg.matchAll(stopRegex)) {
      stops.push({
        a: match[4] === undefined ? 1 : Number(match[4]),
        pos: Number(match[5]) / 100,
      });
    }
    const alphaAt = (fromBottomRatio: number) => {
      for (let i = 0; i < stops.length - 1; i++) {
        const s0 = stops[i]!;
        const s1 = stops[i + 1]!;
        if (fromBottomRatio >= s0.pos && fromBottomRatio <= s1.pos) {
          const t = (fromBottomRatio - s0.pos) / (s1.pos - s0.pos);
          return s0.a + (s1.a - s0.a) * t;
        }
      }
      return stops.at(-1)?.a ?? 0;
    };
    const luminance = (r: number, g: number, b: number) => {
      const f = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const parseRgb = (css: string) => {
      const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)!;
      return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
    };
    const contrastOverWhite = (fgCss: string, alpha: number) => {
      const [r, g, b] = parseRgb(fgCss);
      const bgVal = 255 * (1 - alpha);
      const l1 = luminance(r, g, b);
      const l2 = luminance(bgVal, bgVal, bgVal);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const centerRatio =
      (controlsRect.bottom - (barRect.top + barRect.height / 2)) /
      controlsRect.height;
    const topRatio = (controlsRect.bottom - barRect.top) / controlsRect.height;
    const worstAlpha = Math.min(alphaAt(centerRatio), alphaAt(topRatio));
    const timeQuietEl = timeEl.querySelector<HTMLElement>(".timecode-quiet")!;
    const durationQuietEl =
      durationEl.querySelector<HTMLElement>(".timecode-quiet")!;
    return {
      stopCount: stops.length,
      worstAlpha,
      time: contrastOverWhite(getComputedStyle(timeEl).color, worstAlpha),
      timeQuiet: contrastOverWhite(
        getComputedStyle(timeQuietEl).color,
        worstAlpha,
      ),
      duration: contrastOverWhite(
        getComputedStyle(durationEl).color,
        worstAlpha,
      ),
      durationQuiet: contrastOverWhite(
        getComputedStyle(durationQuietEl).color,
        worstAlpha,
      ),
      loop: contrastOverWhite(getComputedStyle(loopEl).color, worstAlpha),
    };
  });

  expect(ratios.stopCount).toBeGreaterThanOrEqual(4);
  expect(ratios.time).toBeGreaterThanOrEqual(4.5);
  expect(ratios.timeQuiet).toBeGreaterThanOrEqual(4.5);
  expect(ratios.duration).toBeGreaterThanOrEqual(4.5);
  expect(ratios.durationQuiet).toBeGreaterThanOrEqual(4.5);
  expect(ratios.loop).toBeGreaterThanOrEqual(3);
});
