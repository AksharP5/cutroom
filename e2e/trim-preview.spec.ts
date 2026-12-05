import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

/** Read the binary frame number burnt into the decoded picture, not the seek request. */
async function pictureFrames(page: Page) {
  const frame = page
    .frames()
    .find((frame) => frame.url().includes("/api/isolated/"));
  if (!frame) return [];
  return frame.evaluate(() => {
    const edit = document.querySelector<HTMLCanvasElement>(
      "[data-cutroom-edit-frame]",
    );
    const canvas =
      edit ??
      document.querySelector<HTMLCanvasElement>("[data-cutroom-video-hold]");
    if (!canvas) return [];
    const count = Number(edit?.dataset.count ?? 1);
    const context = canvas.getContext("2d")!;
    return Array.from({ length: count }, (_, side) => {
      const width = canvas.width / count;
      const scale = Math.min(width / 640, canvas.height / 360);
      const left = side * width + (width - 640 * scale) / 2;
      const top = (canvas.height - 360 * scale) / 2;
      let number = 0;
      for (let bit = 0; bit < 10; bit++) {
        const pixel = context.getImageData(
          Math.round(left + (20 + bit * 24) * scale),
          Math.round(top + 20 * scale),
          1,
          1,
        ).data;
        if (pixel[0]! > 128) number += 2 ** bit;
      }
      return number;
    });
  });
}

async function openEditFrameProject(
  page: Page,
  request: APIRequestContext,
  operation: string,
  size = { width: 640, height: 360 },
  gpu = false,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: `Edit frame ${operation}`,
          width: size.width,
          height: size.height,
          duration: 8,
        },
      })
    ).json(),
  );
  const bits = Array.from(
    { length: 10 },
    (_, bit) =>
      `drawbox=x=${10 + bit * 24}:y=10:w=20:h=20:color=white:t=fill:enable='mod(floor(n/${2 ** bit}),2)'`,
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30:d=20",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=20",
    "-c:a",
    "aac",
    "-shortest",
    "-vf",
    ["drawbox=x=0:y=0:w=260:h=40:color=black:t=fill", ...bits].join(","),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "18",
    "-g",
    "30",
    join(project.path, "Frames.mp4"),
  ]);
  const link = operation === "linked-audio" ? 'data-link="pair"' : "";
  const sound = operation.endsWith("audio")
    ? `<audio id="sound" ${link} src="Frames.mp4" data-track-index="1" data-start="0" data-duration="4" data-media-start="2"></audio>`
    : "";
  const placement = gpu
    ? 'style="position:absolute;inset:0;width:100%;height:100%"'
    : "";
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
    body{margin:0;background:black}main{position:relative;width:${size.width}px;height:${size.height}px}
    ${gpu ? "" : "video{position:absolute;inset:0;width:100%;height:100%}"}
    </style></head><body><main id="main" data-composition-id="main"${gpu ? "" : " data-no-timeline"} data-width="${size.width}" data-height="${size.height}" data-duration="8" data-fps="30">
    <video id="outgoing" ${placement} ${link} muted src="Frames.mp4" data-track-index="0" data-start="0" data-duration="4" data-media-start="2"></video>
    <video id="incoming" ${placement} muted src="Frames.mp4" data-track-index="0" data-start="4" data-duration="4" data-media-start="10"></video>
    ${sound}</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("100");
  await page.keyboard.press("Enter");
  if (gpu) {
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-pipeline",
      "on",
    );
    await expect(page.locator(".edit-pipeline")).toHaveAttribute(
      "data-frame",
      "30",
    );
  } else await expect.poll(() => pictureFrames(page)).toEqual([90]);
  await page.getByRole("button", { name: /^Snapping/ }).click();
  return project;
}

test("GPU footage shows both roll frames and returns to the parked picture", async ({
  page,
  request,
}) => {
  await openEditFrameProject(page, request, "roll", undefined, true);
  await page.keyboard.press("t");
  const grid = page.locator(".tl-grid");
  const pixelsPerFrame = await grid.evaluate((element) =>
    Number(element.style.getPropertyValue("--ppf")),
  );
  const box = (await page.locator('[data-clip="outgoing"]').boundingBox())!;
  const x = box.x + box.width - 1;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 6 * pixelsPerFrame, y, { steps: 3 });
  await expect.poll(() => pictureFrames(page)).toEqual([185, 306]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(() => pictureFrames(page)).toEqual([]);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  await expect(page.locator(".edit-pipeline")).toHaveAttribute(
    "data-frame",
    "30",
  );
});

for (const operation of [
  "in",
  "out",
  "roll",
  "ripple-in",
  "ripple-out",
  "audio",
  "linked-audio",
] as const) {
  test(`${operation} shows source edge frames and restores the playhead`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const project = await openEditFrameProject(page, request, operation);
    if (operation === "roll" || operation.startsWith("ripple"))
      await page.keyboard.press("t");
    const grid = page.locator(".tl-grid");
    const start = operation.endsWith("audio")
      ? "sound"
      : operation.endsWith("in")
        ? "incoming"
        : "outgoing";
    const clip = page.locator(`[data-clip="${start}"]`);
    const isIn = operation.endsWith("in");
    const inset = operation.startsWith("ripple") ? 5 : 1;
    const evidence = process.env.CUTROOM_TRIM_EVIDENCE;
    const baseline = process.env.CUTROOM_TRIM_BASELINE === "1";
    if (evidence) await mkdir(evidence, { recursive: true });
    for (const ending of ["escape", "release"] as const) {
      await expect(page.locator(".tl-lanes")).not.toHaveAttribute(
        "data-sliding",
      );
      const ppf = await grid.evaluate((grid) =>
        Number((grid as HTMLElement).style.getPropertyValue("--ppf")),
      );
      const box = (await clip.boundingBox())!;
      const from = {
        x: isIn ? box.x + inset : box.x + box.width - inset,
        y: box.y + box.height / 2,
      };
      const previewSrc = await page
        .locator("iframe[data-live]")
        .getAttribute("src");
      const previewRevision = await page
        .locator(".edit-stage")
        .getAttribute("data-preview-ready");
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      for (const [index, delta] of [6, 12, 18, 24].entries()) {
        const by = isIn || operation === "roll" ? delta : -delta;
        await page.mouse.move(from.x + by * ppf, from.y, { steps: 3 });
        const expected =
          baseline || operation === "audio"
            ? [90]
            : operation === "roll"
              ? [179 + by, 300 + by]
              : [isIn ? 300 + by : 179 + by];
        await expect.poll(() => pictureFrames(page)).toEqual(expected);
        await expect(page.locator("iframe[data-live]")).toHaveAttribute(
          "src",
          previewSrc!,
        );
        await expect(page.locator("iframe")).toHaveCount(1);
        if (evidence && ending === "escape")
          await page.screenshot({
            path: join(evidence, `${operation}-${index + 1}.png`),
          });
      }
      if (ending === "escape") await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect.poll(() => pictureFrames(page)).toEqual([90]);
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-preview-ready",
      );
      if (ending === "release") {
        await expect
          .poll(async () => {
            const view = TimelineViewSchema.parse(
              await (
                await request.get(
                  `/api/cutroom/projects/${project.id}/timeline`,
                )
              ).json(),
            );
            return view.timeline.clips.find((clip) => clip.id === start)
              ?.duration;
          })
          .toBe(operation === "roll" ? 144 : 96);
        await page.waitForFunction((previous) => {
          const stage = document.querySelector(".edit-stage");
          const next = stage?.getAttribute("data-preview-ready");
          return next != null && next !== previous;
        }, previewRevision);
        await expect(page.locator(".edit-stage")).toHaveAttribute(
          "data-preview-ready",
        );
        await expect.poll(() => pictureFrames(page)).toEqual([90]);
      }
      if (ending === "escape") {
        const view = TimelineViewSchema.parse(
          await (
            await request.get(`/api/cutroom/projects/${project.id}/timeline`)
          ).json(),
        );
        expect(
          view.timeline.clips
            .filter((clip) => clip.kind === "video")
            .map((clip) => clip.duration),
        ).toEqual([120, 120]);
      }
    }
  });
}

for (const cancellation of ["lostpointercapture", "blur"] as const) {
  test(`${cancellation} discards a trim and restores the playhead before pointerup`, async ({
    page,
    request,
  }) => {
    const project = await openEditFrameProject(page, request, "out");
    const endpoint = `/api/cutroom/projects/${project.id}/timeline`;
    const before = TimelineViewSchema.parse(
      await (await request.get(endpoint)).json(),
    );
    const edits: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/commands"))
        edits.push(request.url());
    });
    const grid = page.locator(".tl-grid");
    const ppf = await grid.evaluate((element) =>
      Number((element as HTMLElement).style.getPropertyValue("--ppf")),
    );
    const clip = page.locator('[data-clip="outgoing"]');
    const box = (await clip.boundingBox())!;
    const x = box.x + box.width - 1;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 24 * ppf, y, { steps: 4 });
    await expect.poll(() => pictureFrames(page)).toEqual([155]);
    await expect(clip).toHaveAttribute("data-held");
    await expect(grid).toHaveAttribute("data-gesturing");

    if (cancellation === "blur") {
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    } else {
      await page.locator(".tl-lanes").evaluate((element) => {
        element.addEventListener(
          "pointermove",
          (event) => {
            if (event instanceof PointerEvent)
              element.releasePointerCapture(event.pointerId);
          },
          { once: true },
        );
      });
      await page.mouse.move(x - 24 * ppf, y + 1);
      await page.mouse.move(x - 24 * ppf, y + 2);
    }

    await expect.poll(() => pictureFrames(page)).toEqual([90]);
    await expect(page.locator(".tl-lanes")).not.toHaveAttribute("data-cursor");
    await expect(clip).not.toHaveAttribute("data-held");
    await expect(page.locator(".tl-readout")).toBeHidden();
    if (cancellation === "blur")
      await expect(grid).toHaveAttribute("data-gesturing");
    // The later pointerup must not resurrect the cancelled edit.
    await page.mouse.up();
    await expect(grid).not.toHaveAttribute("data-gesturing");
    await expect.poll(() => pictureFrames(page)).toEqual([90]);
    const after = TimelineViewSchema.parse(
      await (await request.get(endpoint)).json(),
    );
    expect(after).toEqual(before);
    expect(edits).toEqual([]);
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1720, height: 1050 },
]) {
  for (const [aspect, size] of [
    ["16-9", { width: 640, height: 360 }],
    ["1-1", { width: 640, height: 640 }],
    ["9-16", { width: 360, height: 640 }],
  ] as const) {
    test(`roll labels fit the visible ${aspect} picture at ${viewport.width}x${viewport.height}`, async ({
      page,
      request,
    }, info) => {
      await page.setViewportSize(viewport);
      await openEditFrameProject(page, request, "roll", size);
      await page.keyboard.press("t");
      const grid = page.locator(".tl-grid");
      const ppf = await grid.evaluate((element) =>
        Number((element as HTMLElement).style.getPropertyValue("--ppf")),
      );
      const box = (await page.locator('[data-clip="outgoing"]').boundingBox())!;
      const x = box.x + box.width - 1;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 24 * ppf, y, { steps: 4 });
      const labels = page.locator(".edit-edge-labels");
      await expect(labels).toBeVisible();
      await expect(labels).toContainText("00:00:06:23");
      await expect(labels).toContainText("00:00:10:24");
      const frame = page
        .frames()
        .find((frame) => frame.url().includes("/api/isolated/"))!;
      await expect(
        frame.locator('[data-cutroom-edit-frame][data-count="2"]'),
      ).toBeVisible();
      const filename = `roll-${aspect}-${viewport.width}x${viewport.height}.png`;
      await page.screenshot({ path: info.outputPath(filename) });
      const evidence = process.env.CUTROOM_TRIM_LAYOUT_EVIDENCE;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await page.screenshot({ path: join(evidence, filename) });
      }
      const bounds = await labels.locator("span").evaluateAll((labels) => {
        const picture = document
          .querySelector(".edit-picture")!
          .getBoundingClientRect();
        const stage = document
          .querySelector(".edit-stage")!
          .getBoundingClientRect();
        return labels.map((label, index) => {
          const range = document.createRange();
          range.selectNodeContents(label);
          const text = range.getBoundingClientRect();
          const box = label.getBoundingClientRect();
          return {
            text: {
              left: text.left,
              right: text.right,
              top: text.top,
              bottom: text.bottom,
            },
            box: {
              left: box.left,
              right: box.right,
              top: box.top,
              bottom: box.bottom,
            },
            half: {
              left: picture.left + (index * picture.width) / 2,
              right: picture.left + ((index + 1) * picture.width) / 2,
            },
            visible: {
              left: Math.max(picture.left, stage.left, 0),
              right: Math.min(picture.right, stage.right, innerWidth),
              top: Math.max(picture.top, stage.top, 0),
              bottom: Math.min(picture.bottom, stage.bottom, innerHeight),
            },
          };
        });
      });
      expect(bounds).toHaveLength(2);
      for (const { text, box: label, half, visible } of bounds) {
        for (const rect of [text, label]) {
          expect(rect.left).toBeGreaterThanOrEqual(
            Math.max(half.left, visible.left) - 0.5,
          );
          expect(rect.right).toBeLessThanOrEqual(
            Math.min(half.right, visible.right) + 0.5,
          );
          expect(rect.top).toBeGreaterThanOrEqual(visible.top - 0.5);
          expect(rect.bottom).toBeLessThanOrEqual(visible.bottom + 0.5);
        }
      }
      await page.keyboard.press("Escape");
      await page.mouse.up();
    });
  }
}

/**
 * A minute of timeline at Fit, under a pixel a frame: `a` [0, 240) ends 60 frames before its
 * 10 s source does, and `c` [600, 700) runs into `d` [700, 800). The playhead is at 270, 30
 * frames after `a`.
 */
async function openTrimReadoutProject(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Trim readout", duration: 60 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=10",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-g",
    "30",
    join(project.path, "Take.mp4"),
  ]);
  const clip = (id: string, start: number, duration: number) =>
    `<video id="${id}" muted src="Take.mp4" data-track-index="0" data-start="${start / 30}" data-duration="${duration / 30}" data-media-start="0" style="position:absolute;inset:0;width:100%;height:100%"></video>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>body{margin:0;background:black}main{position:relative;width:1920px;height:1080px}</style></head><body><main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-duration="60" data-fps="30">
    ${clip("a", 0, 240)}${clip("c", 600, 100)}${clip("d", 700, 100)}</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('.tl-lanes [data-clip="a"]')).toBeVisible();
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("900");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:09:00",
  );
  const geometry = await page.locator(".tl-lanes").evaluate((lanes) => {
    const ppf = Number(
      lanes.closest<HTMLElement>(".tl-grid")!.style.getPropertyValue("--ppf"),
    );
    const box = lanes.getBoundingClientRect();
    const row = lanes
      .querySelector('.tl-lane[data-row="0"]')!
      .getBoundingClientRect();
    return { left: box.left, ppf, y: row.top + row.height / 2 + 6 };
  });
  expect(geometry.ppf, "a frame is under a pixel").toBeLessThan(1);
  return {
    ...geometry,
    x: (frame: number) => geometry.left + frame * geometry.ppf,
  };
}

const readout = (page: Page) => ({
  delta: page.locator(".tl-readout .tl-readout-delta"),
  name: page.locator(".tl-readout .tl-readout-name"),
  box: page.locator(".tl-readout"),
});

test("a trim reads its travel, the clip's length, and what it snapped to or stopped at", async ({
  page,
  request,
}) => {
  const view = await openTrimReadoutProject(page, request);
  const { delta, name, box } = readout(page);
  const { y } = view;
  // The pointer as far from where it pressed as the edge is from where it started.
  const end = 240;
  const grab = view.x(end) - 2;
  const at = (frame: number, px = 0) => grab + view.x(frame) - view.x(end) + px;

  // Select tool, in from the end: under a second in frames, then timecode with quiet zeros.
  await page.mouse.move(grab, y);
  await page.mouse.down();
  await page.mouse.move(at(end - 20), y, { steps: 4 });
  await expect(delta).toHaveText(/^-\d\df$/);
  await expect(box).toContainText("00:00:07:");
  await expect(name).toHaveCount(0);
  await page.mouse.move(at(end - 60), y, { steps: 4 });
  await expect(delta).toHaveText(/^-00:00:0[12]:\d\d$/);
  await expect(delta.locator(".tl-readout-quiet")).toHaveText("00:00:");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(box).toBeHidden();

  // Trim tool, out from the end towards the playhead 30 frames on.
  await page.keyboard.press("t");
  const ripple = view.x(end) - 5;
  const out = (px: number) => ripple + view.x(270) - view.x(end) + px;
  await page.mouse.move(ripple, y);
  await page.mouse.down();
  await page.mouse.move(out(-30), y, { steps: 4 });
  await page.mouse.move(out(-9), y, { steps: 2 });
  await expect(delta).toHaveText(/^\+\d\df$/);
  await expect(name).toHaveCount(0);
  await page.mouse.move(out(-4), y, { steps: 2 });
  await expect(name).toHaveText("Playhead");
  await expect(delta).toHaveText("+00:00:01:00");
  await expect(page.locator(".tl-snap")).toBeVisible();
  // Past the playhead it lets go and stops where the source ends, two seconds on.
  await page.mouse.move(out(200), y, { steps: 8 });
  await expect(name).toHaveText("End of media");
  await expect(delta).toHaveText("+00:00:02:00");
  await expect(box).toHaveAttribute("data-limit");
  await expect(page.locator(".tl-snap")).toBeHidden();
  await page.keyboard.press("Escape");
  await page.mouse.up();

  // Select tool: c's end runs into d and stops there.
  await page.keyboard.press("a");
  await expect(page.locator(".tl-lanes")).not.toHaveAttribute("data-sliding");
  await page.mouse.move(view.x(700) - 2, y);
  await page.mouse.down();
  await page.mouse.move(view.x(700) + 40, y, { steps: 4 });
  await expect(name).toHaveText("Clip on V1");
  await expect(delta).toHaveText("0f");
  await page.keyboard.press("Escape");
  await page.mouse.up();
});

test("an edge held 9 px from the playhead with 1 px of jitter keeps its state for 60 frames", async ({
  page,
  request,
}) => {
  const view = await openTrimReadoutProject(page, request);
  await page.keyboard.press("t");
  const { y } = view;
  const ripple = view.x(240) - 5;
  // The pointer for an edge `px` short of the playhead.
  const short = (px: number) => ripple + view.x(270) - view.x(240) - px;
  /** Holds the pointer at each offset in turn, one per frame, and returns what the readout named. */
  const hold = async (offsets: number[]) => {
    const names = new Set<string>();
    for (const px of offsets) {
      await page.mouse.move(short(px), y);
      names.add(
        await page.evaluate(
          () =>
            new Promise<string>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() =>
                  resolve(
                    document.querySelector(".tl-readout-name")?.textContent ??
                      "",
                  ),
                ),
              ),
            ),
        ),
      );
    }
    return [...names];
  };
  const jitter = (around: number[]) =>
    Array.from({ length: 60 }, (_, frame) => around[frame % around.length]!);

  // Snapped, then held 9 px off with a pixel either way: it stays on the playhead.
  await page.mouse.move(ripple, y);
  await page.mouse.down();
  await page.mouse.move(short(20), y, { steps: 4 });
  await page.mouse.move(short(3), y, { steps: 2 });
  await expect(readout(page).name).toHaveText("Playhead");
  expect(await hold(jitter([9, 8, 9, 10]))).toEqual(["Playhead"]);
  await page.keyboard.press("Escape");
  await page.mouse.up();

  // Never snapped, held 9 to 10 px off: it never takes the playhead.
  await expect(page.locator(".tl-lanes")).not.toHaveAttribute("data-sliding");
  await page.mouse.move(ripple, y);
  await page.mouse.down();
  await page.mouse.move(short(20), y, { steps: 4 });
  expect(await hold(jitter([9, 10]))).toEqual([""]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
});

test("snap at the original edge holds, ripple-start readout follows the snap line, and near the right edge it flips left", async ({
  page,
  request,
}) => {
  const view = await openTrimReadoutProject(page, request);
  const { delta, name, box } = readout(page);
  const { y } = view;

  // Put the playhead on c's start (600f = 00:00:20:00) and drag 5 px, then 10 px: it stays snapped and held.
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("2000");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:20:00",
  );
  const startGrab = view.x(600) + 2;
  await page.mouse.move(startGrab, y);
  await page.mouse.down();
  await page.mouse.move(startGrab + 5, y, { steps: 2 });
  await expect(delta).toHaveText("0f");
  await expect(name).toHaveText("Playhead");
  await expect(page.locator(".tl-snap")).toBeVisible();
  await page.mouse.move(startGrab + 10, y, { steps: 2 });
  await expect(delta).toHaveText("0f");
  await expect(name).toHaveText("Playhead");
  await expect(page.locator(".tl-snap")).toBeVisible();
  await page.mouse.move(startGrab + 16, y, { steps: 2 });
  await expect(name).toHaveCount(0);
  await expect(page.locator(".tl-snap")).toBeHidden();
  await page.keyboard.press("Escape");
  await page.mouse.up();

  // Ripple-start trim snapped to the playhead at 630f (00:00:21:00): clip start stays fixed, readout follows the snap line.
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("2100");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:21:00",
  );
  await page.keyboard.press("t");
  await expect(page.locator(".tl-lanes")).not.toHaveAttribute("data-sliding");
  const clipBefore = (await page
    .locator('.tl-lanes [data-clip="c"]')
    .boundingBox())!;
  const rippleGrab = view.x(600) + 5;
  await page.mouse.move(rippleGrab, y);
  await page.mouse.down();
  await page.mouse.move(rippleGrab + view.x(630) - view.x(600), y, {
    steps: 4,
  });
  await expect(name).toHaveText("Playhead");
  await expect(page.locator(".tl-snap")).toBeVisible();
  const clipDuring = (await page
    .locator('.tl-lanes [data-clip="c"]')
    .boundingBox())!;
  const snapBox = (await page.locator(".tl-snap").boundingBox())!;
  const readoutBox = (await box.boundingBox())!;
  expect(Math.abs(clipDuring.x - clipBefore.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(readoutBox.x - (snapBox.x + 8))).toBeLessThanOrEqual(3);
  await page.keyboard.press("Escape");
  await page.mouse.up();

  // Near the right edge of the scroller, the readout flips to the left of the held edge and stays inside.
  // Let the cancelled ripple's neighboring clip return before grabbing the shared edge.
  await expect(page.locator(".tl-lanes")).not.toHaveAttribute("data-sliding");
  await page.keyboard.press("a");
  for (let step = 0; step < 5; step++)
    await page.keyboard.press("Control+Equal");
  const edgeGeometry = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".tl-scroll")!;
    const grid = document.querySelector<HTMLElement>(".tl-grid")!;
    const ppf = Number(grid.style.getPropertyValue("--ppf"));
    const header = document
      .querySelector<HTMLElement>(".tl-corner")!
      .getBoundingClientRect().width;
    const viewWidth = scroller.clientWidth - header;
    // Place c's end (700f) 48 px inside the right side of the visible lanes.
    scroller.scrollLeft = Math.max(0, 700 * ppf - (viewWidth - 48));
    const lanes = document
      .querySelector<HTMLElement>(".tl-lanes")!
      .getBoundingClientRect();
    const row = document
      .querySelector<HTMLElement>('.tl-lane[data-row="0"]')!
      .getBoundingClientRect();
    const scrollerBox = scroller.getBoundingClientRect();
    return {
      edgeX: lanes.left + 700 * ppf,
      y: row.top + row.height / 2 + 6,
      scrollerRight: scrollerBox.right,
    };
  });
  await page.mouse.move(edgeGeometry.edgeX - 2, edgeGeometry.y);
  await page.mouse.down();
  await page.mouse.move(edgeGeometry.edgeX - 30, edgeGeometry.y, { steps: 4 });
  await expect(box).toBeVisible();
  const flipped = (await box.boundingBox())!;
  const flippedRight = flipped.x + flipped.width;
  expect(flippedRight).toBeLessThanOrEqual(edgeGeometry.edgeX - 28);
  expect(flippedRight).toBeLessThanOrEqual(edgeGeometry.scrollerRight);
  await page.keyboard.press("Escape");
  await page.mouse.up();
});
