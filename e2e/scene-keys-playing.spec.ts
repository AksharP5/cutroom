import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import sharp from "sharp";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test.use({ trace: "off", viewport: { width: 1360, height: 860 } });

const seek = async (page: Page, timecode: string) => {
  await page.getByRole("button", { name: /^Current time/ }).click();
  const input = page.getByRole("textbox", { name: "Go to time", exact: true });
  await input.pressSequentially(timecode);
  await input.press("Enter");
};
const open = async (page: Page, id: string) => {
  await page.addInitScript(() =>
    localStorage.setItem("cutroom.footagePipeline", "false"),
  );
  await page.goto(`/#project/${id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
};
const picture = async (page: Page) =>
  sharp(await page.locator(".edit-picture").screenshot())
    .resize(640, 360)
    .removeAlpha()
    .raw()
    .toBuffer();
/** The angle drawn at three places: the left, the lower right corner, and above that corner. */
const angles = async (page: Page) => {
  const rgb = await picture(page);
  return [
    [120, 180],
    [560, 300],
    [560, 100],
  ].map(([x, y]) => {
    const at = (640 * y! + x!) * 3;
    const [red, , blue] = rgb.subarray(at, at + 3);
    return red! > blue! + 60 ? "cam" : blue! > red! + 60 ? "screen" : "none";
  });
};

/** A 20 second take on its Camera angle in three pieces, with a speed ramp after it. */
const take = async (request: APIRequestContext) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Keys", width: 640, height: 360, duration: 24 },
      })
    ).json(),
  );
  const run = promisify(execFile);
  for (const [name, color] of [
    ["cam", "0xbc3748"],
    ["screen", "0x12799b"],
  ] as const)
    await run("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `color=c=${color}:size=640x360:rate=30:duration=30`,
      ...["-an", "-c:v", "libx264", "-preset", "veryfast", "-g", "90"],
      ...["-pix_fmt", "yuv420p", join(project.path, `${name}.mp4`)],
    ]);
  await run("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "sine=duration=30"],
    join(project.path, "voice.wav"),
  ]);
  const size = { width: 640, height: 360 };
  const synced = { id: "take", offset: 0 };
  await writeFile(
    join(project.path, "cutroom.json"),
    JSON.stringify({
      schemaVersion: 2,
      annotations: [],
      transcripts: [],
      timelines: {
        "index.html": {
          tracks: [],
          markers: [],
          range: { in: null, out: null },
          sources: {
            "cam.mp4": { role: "camera", size, take: synced },
            "screen.mp4": { role: "screen", size, take: synced },
          },
        },
      },
    }),
  );
  const fill = "position:absolute;inset:0;width:100%;height:100%";
  const pieces = [
    [0, 4],
    [4, 5],
    [9, 11],
  ].map(
    ([start, duration], index) => `
<video id="screen-${index}" class="clip" muted src="screen.mp4" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="0" data-link="take-${index}" data-cutroom-scene="camera" data-hidden style="${fill}"></video>
<video id="cam-${index}" class="clip" muted src="cam.mp4" data-start="${start}" data-duration="${duration}" data-media-start="${start}" data-track-index="1" data-link="take-${index}" data-cutroom-scene="camera" style="${fill}"></video>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#111111}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="24" data-fps="30">${pieces.join("")}
<audio id="voice" src="voice.wav" data-start="0" data-duration="20" data-track-index="2"></audio>
<audio id="ramped" src="voice.wav" data-start="20" data-duration="4" data-track-index="2" data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":1,"v":1},{"t":3,"v":2}]}]}'></audio>
</main></body></html>`,
  );
  return project;
};

test("scene keys during Play change the picture on the page that is playing, without the GPU and with a speed ramp in the edit", async ({
  page,
  request,
  context,
}) => {
  const project = await take(request);
  await open(page, project.id);
  await seek(page, "00000100");
  await expect.poll(() => angles(page)).toEqual(["cam", "cam", "cam"]);
  await page.keyboard.press("Space");
  const time = page.getByRole("button", { name: /^Current time/ });
  await expect(time).toHaveText(/^00:00:0[2-3]/);
  let pages = 0;
  page.on("frameattached", () => pages++);
  const voice = page.frameLocator("iframe[data-live]").locator("#voice");
  await voice.evaluate((sound) => {
    for (const type of ["pause", "seeking", "emptied"])
      sound.addEventListener(type, () =>
        sound.setAttribute("data-test-interrupted", type),
      );
  });
  await page.keyboard.press("5");
  await expect.poll(() => angles(page)).toEqual(["screen", "cam", "cam"]);
  // The next piece was never on screen under this scene before the key.
  await expect(time).toHaveText(/^00:00:0[5-7]/, { timeout: 15_000 });
  expect(await angles(page)).toEqual(["screen", "cam", "cam"]);
  await page.keyboard.press("2");
  await expect.poll(() => angles(page)).toEqual(["screen", "screen", "screen"]);
  // Its camera is hidden whole here, so nothing has loaded it.
  await expect(time).toHaveText(/^00:00:1[0-4]/, { timeout: 15_000 });
  await page.keyboard.press("6");
  await expect.poll(() => angles(page)).toEqual(["screen", "cam", "screen"]);
  expect(pages).toBe(0);
  await expect(voice).not.toHaveAttribute("data-test-interrupted");
  await page.keyboard.press("Space");
  const reopened = await context.newPage();
  await open(reopened, project.id);
  for (const at of [
    "00000100",
    "00000315",
    "00000500",
    "00000800",
    "00001700",
  ]) {
    const [live, saved] = await Promise.all(
      [page, reopened].map(async (shown) => {
        await seek(shown, at);
        await expect(shown.locator(".edit-stage")).toHaveAttribute(
          "data-preview-ready",
        );
        await shown.waitForTimeout(500);
        return angles(shown);
      }),
    );
    expect(live, at).toEqual(saved!);
  }
});

test("scene keys while stopped keep the open page, and so does the cut after them", async ({
  page,
  request,
  context,
}) => {
  const project = await take(request);
  const file = join(project.path, "index.html");
  // A page with a speed ramp waits for that ramp's sound, which is not what this checks.
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(/<audio id="ramped".*<\/audio>/, ""),
  );
  await open(page, project.id);
  const stage = page.locator(".edit-stage");
  const press = async (key: string) => {
    await expect(stage).toHaveAttribute("data-preview-ready");
    const shown = await stage.getAttribute("data-preview-ready");
    await page.keyboard.press(key);
    await expect(stage).not.toHaveAttribute("data-preview-ready", shown!);
    await expect(stage).toHaveAttribute("data-preview-ready");
  };
  // The first edit also writes the track stylesheet, which needs a page of its own.
  await seek(page, "00001200");
  await press("e");
  await seek(page, "00000100");
  await expect.poll(() => angles(page)).toEqual(["cam", "cam", "cam"]);
  let pages = 0;
  page.on("frameattached", () => pages++);
  await press("5");
  expect(await angles(page)).toEqual(["screen", "cam", "cam"]);
  await press("6");
  expect(await angles(page)).toEqual(["screen", "cam", "screen"]);
  const timing = page.waitForResponse((response) =>
    response.url().includes("cutroom-timing=1"),
  );
  await press("2");
  expect(await angles(page)).toEqual(["screen", "screen", "screen"]);
  await (await timing).finished();
  await seek(page, "00001400");
  const cuts = page.frameLocator("iframe[data-live]").locator("video");
  await press("e");
  await expect(cuts).toHaveCount(10);
  await press("Control+z");
  await expect(cuts).toHaveCount(8);
  await seek(page, "00000100");
  await press("Control+z");
  expect(await angles(page)).toEqual(["screen", "cam", "screen"]);
  expect(pages).toBe(0);
  const reopened = await context.newPage();
  await open(reopened, project.id);
  for (const at of ["00000100", "00000315", "00000500", "00001500"]) {
    const [live, saved] = await Promise.all(
      [page, reopened].map(async (shown) => {
        await seek(shown, at);
        await expect(shown.locator(".edit-stage")).toHaveAttribute(
          "data-preview-ready",
        );
        await shown.waitForTimeout(500);
        return angles(shown);
      }),
    );
    expect(live, at).toEqual(saved!);
  }
});

for (const during of ["an undo", "newer sounds"] as const)
  test(`${during} while the new angle waits for its first frame ends on the saved scene`, async ({
    page,
    request,
  }) => {
    const project = await take(request);
    await page.addInitScript(() => {
      const video = HTMLVideoElement.prototype;
      const native = video.requestVideoFrameCallback;
      video.requestVideoFrameCallback = function (callback) {
        return this.id.startsWith("screen") && Reflect.get(window, "holdFrames")
          ? 0
          : native.call(this, callback);
      };
    });
    await open(page, project.id);
    await seek(page, "00000020");
    await expect.poll(() => angles(page)).toEqual(["cam", "cam", "cam"]);
    const preview = page.frameLocator("iframe[data-live]");
    const screen = preview.locator("#screen-0");
    await screen.evaluate(() => Reflect.set(window, "holdFrames", true));
    await page.keyboard.press("Space");
    await expect(
      page.getByRole("button", { name: /^Current time/ }),
    ).toHaveText(/^00:00:01/);
    await page.keyboard.press("5");
    await expect(screen).toHaveAttribute("style", /mask-image/);
    const playing = await page.locator("iframe[data-live]").getAttribute("src");
    if (during === "an undo") {
      await page.keyboard.press("Space");
      await page.keyboard.press("Control+z");
    } else
      await preview
        .locator('meta[name="cutroom-mix-signature"]')
        .evaluate((mix) => mix.setAttribute("content", "sound:newer"));
    // The stopped page takes back the scene itself. Newer sounds need a page loaded after both.
    if (during === "an undo")
      await expect(screen).toHaveAttribute("data-hidden");
    else
      await expect(page.locator("iframe[data-live]")).not.toHaveAttribute(
        "src",
        playing!,
        { timeout: 20_000 },
      );
    await expect
      .poll(() => angles(page))
      .toEqual(
        during === "an undo" ? ["cam", "cam", "cam"] : ["screen", "cam", "cam"],
      );
  });
