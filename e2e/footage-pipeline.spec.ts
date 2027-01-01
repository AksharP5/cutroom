import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { z } from "zod";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import {
  ProjectSchema,
  SourceSchema,
  type Project,
} from "../src/shared/project";
import { PipelineResponseSchema } from "../src/shared/pipeline";
import { PlaybackSampleSchema } from "../src/shared/playbackLog";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import { defaultTitle } from "../src/shared/timeline/title";
import { capture } from "./capture";
import { expect, sdColourTags, test } from "./fixtures";
import { readTimeline, timelinePick } from "./timeline-picks";

test.use({ trace: "off" });

const WIDTH = 640;
const HEIGHT = 360;
/** Each frame carries its own number as 16 bits along the top, white for 1. */
const BAND = 32;

/**
 * Five seconds of footage at `rate` whose frames are numbered in the top band, stored as `tail`
 * leaves them (pixel format and colour tags).
 */
async function numbered(
  path: string,
  rate: string,
  size = `${WIDTH}x${HEIGHT}`,
  tail = "format=yuv420p",
  encoder = ["-g", "15"],
) {
  const width = Number(size.split("x")[0]);
  const band = (BAND * width) / WIDTH;
  const bits = Array.from(
    { length: 16 },
    (_, bit) =>
      `drawbox=x=${(bit * width) / 16}:y=0:w=${width / 16}:h=${band}:color=white:t=fill:enable='eq(mod(floor(n/${2 ** bit})\\,2)\\,1)'`,
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i"],
    `testsrc2=size=${size}:rate=${rate}:duration=5`,
    "-vf",
    `drawbox=x=0:y=0:w=${width}:h=${band}:color=black:t=fill,${bits.join(",")},${tail}`,
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", ...encoder],
    path,
  ]);
}

const fill = "position:absolute;inset:0;width:100%;height:100%";

async function project(
  request: APIRequestContext,
  rate: { num: number; den: number },
  body: (seconds: (frames: number) => string) => string,
  head = "",
  length = 110,
) {
  const created = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Pipeline parity",
          width: WIDTH,
          height: HEIGHT,
          duration: 4,
        },
      })
    ).json(),
  );
  const seconds = (frames: number) =>
    String(Math.round(((frames * rate.den) / rate.num) * 1e6) / 1e6);
  const fps = rate.den === 1 ? String(rate.num) : `${rate.num}/${rate.den}`;
  await writeFile(
    join(created.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#111111}</style>${head}</head><body><main id="main" data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="${seconds(length)}" data-fps="${fps}">
${body(seconds)}
</main></body></html>`,
  );
  return created;
}

async function edit(
  request: APIRequestContext,
  project: Project,
  commands: CommandInput[],
) {
  const view = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  const response = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        composition: "index.html",
        expectedRevision: view.revision,
        label: "Parity setup",
        commands,
      },
    },
  );
  expect(response.ok(), await response.text()).toBe(true);
}

/**
 * The exact source frames replace any stand-in once the playhead rests, later on a slow runner:
 * a screenshot of the viewer that two taken 300 ms apart agree on.
 */
async function settledShot(page: Page) {
  const picture = page.locator(".edit-picture");
  let shot = (await capture(picture)).toString("base64");
  for (let tries = 0; tries < 20; tries++) {
    await page.waitForTimeout(300);
    const next = (await capture(picture)).toString("base64");
    if (next === shot) break;
    shot = next;
  }
  return shot;
}

/** Moves the playhead by typing the frame's timecode. */
async function typeFrame(page: Page, frame: number, fps: number) {
  await page
    .getByRole("button", { name: "Current time. Click to type a time." })
    .click();
  const time = page.getByRole("textbox", { name: "Go to time" });
  await time.pressSequentially(
    String(Math.floor(frame / fps) * 100 + (frame % fps)).padStart(8, "0"),
  );
  await time.press("Enter");
}

/** PNG screenshots of the viewer at each frame, with the pipeline on or off. */
async function pictures(
  page: Page,
  project: Project,
  /** Timecode's frames per second, which is 30 for 29.97 and 24 for 23.976. */
  fps: number,
  frames: number[],
  pipeline: boolean,
  exact = false,
) {
  await page.addInitScript((on) => {
    // The sandboxed preview has no storage; only the editor reads the setting.
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", String(on));
  }, pipeline);
  const stage = page.locator(".edit-stage");
  const shots: string[] = [];
  await page.goto(`/#project/${project.id}`);
  await expect(stage).toHaveAttribute("data-preview-ready");
  if (pipeline) await expect(stage).toHaveAttribute("data-pipeline", "on");
  else await expect(stage).not.toHaveAttribute("data-pipeline");
  for (const frame of frames) {
    // One typed seek per frame: stepping into a transition under load can leave HyperFrames
    // holding a clip's transition animation several times over, which composes its opacity.
    await typeFrame(page, frame, fps);
    if (pipeline)
      await expect(
        page.locator(
          exact ? '.edit-pipeline[data-standin="false"]' : ".edit-pipeline",
        ),
      ).toHaveAttribute("data-frame", String(frame));
    await expect(stage).toHaveAttribute("data-preview-ready");
    const shot = await settledShot(page);
    // The reference itself must draw each transition once.
    const preview = page
      .frames()
      .find((frame) => frame.url().includes("/api/isolated/"))!;
    expect(
      await preview.evaluate(() =>
        [...document.querySelectorAll("video")].some((video) => {
          const names = video
            .getAnimations()
            .map((animation) => (animation as CSSAnimation).animationName);
          return new Set(names).size !== names.length;
        }),
      ),
      `frame ${frame} has a repeated animation`,
    ).toBe(false);
    shots.push(shot);
    if (pipeline) await expect(stage).toHaveAttribute("data-pipeline", "on");
  }
  return shots;
}

/**
 * The export parity test's tolerances (tests/export-fixture.ts): the same frame number, mean
 * difference under 4/255 and each channel's bias under 1.5/255. A wrong frame, matrix, range,
 * placement or opacity moves the picture far more.
 */
/** Each pair's frame numbers, mean difference and per-channel bias, out of 255. */
function compare(page: Page, expected: string[], actual: string[]) {
  return page.evaluate(
    async ({ expected, actual, band, height }) => {
      const read = async (base64: string, size?: ImageData) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes]), {
          colorSpaceConversion: "none",
        });
        const canvas = new OffscreenCanvas(
          size?.width ?? image.width,
          size?.height ?? image.height,
        );
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        image.close();
        return context.getImageData(0, 0, canvas.width, canvas.height);
      };
      const number = (image: ImageData) => {
        let value = 0;
        const y = Math.round(((band / 2) * image.height) / height);
        for (let bit = 0; bit < 16; bit++) {
          // Off a cell's middle, which an 80% zoom puts exactly on the line between two cells.
          const x = Math.round(((bit + 0.4) / 16) * image.width);
          const at = (y * image.width + x) * 4;
          if (image.data[at]! + image.data[at + 1]! + image.data[at + 2]! > 384)
            value |= 1 << bit;
        }
        return value;
      };
      const out = [];
      for (const [index, base64] of expected.entries()) {
        const a = await read(base64);
        const b = await read(actual[index]!, a);
        let difference = 0;
        const bias = [0, 0, 0];
        for (let at = 0; at < a.data.length; at += 4)
          for (let channel = 0; channel < 3; channel++) {
            const delta = b.data[at + channel]! - a.data[at + channel]!;
            difference += Math.abs(delta);
            bias[channel]! += delta;
          }
        const pixels = a.data.length / 4;
        out.push({
          numbers: [number(a), number(b)],
          difference: difference / pixels / 3,
          bias: bias.map((sum) => Math.abs(sum / pixels)),
        });
      }
      return out;
    },
    { expected, actual, band: BAND, height: HEIGHT },
  );
}

async function expectSamePictures(
  page: Page,
  expected: string[],
  actual: string[],
  frames: number[],
) {
  const results = await compare(page, expected, actual);
  console.log(
    "PARITY",
    JSON.stringify(
      results.map((r, i) => [
        frames[i],
        Math.round(r.difference * 1000) / 1000,
        Math.round(Math.max(...r.bias) * 1000) / 1000,
      ]),
    ),
  );
  for (const [index, result] of results.entries()) {
    const frame = frames[index];
    expect(result.numbers[1], `frame ${frame} number`).toBe(result.numbers[0]);
    expect(result.difference, `frame ${frame} difference`).toBeLessThan(4);
    for (const bias of result.bias)
      expect(bias, `frame ${frame} bias`).toBeLessThan(1.5);
  }
  return results;
}

async function parity(
  browser: Browser,
  project: Project,
  fps: number,
  frames: number[],
  exact = false,
) {
  const context = await browser.newContext({
    viewport: { width: 1720, height: 1050 },
  });
  try {
    const off = await pictures(
      await context.newPage(),
      project,
      fps,
      frames,
      false,
    );
    const onContext = await browser.newContext({
      viewport: { width: 1720, height: 1050 },
    });
    try {
      const page = await onContext.newPage();
      const on = await pictures(page, project, fps, frames, true, exact);
      return await expectSamePictures(page, off, on, frames);
    } finally {
      await onContext.close();
    }
  } finally {
    await context.close();
  }
}

for (const rate of [
  { num: 30000, den: 1001 },
  { num: 24000, den: 1001 },
])
  test(`the footage pipeline draws the frames HyperFrames draws at cuts and offsets, ${rate.num}/${rate.den}`, async ({
    browser,
    request,
  }) => {
    test.setTimeout(240_000);
    const created = await cutsProject(request, rate);
    // Each side of both cuts, and frames inside each clip.
    await parity(
      browser,
      created,
      Math.round(rate.num / rate.den),
      [0, 1, 29, 30, 31, 59, 60, 61, 100],
    );
  });

test("the footage pipeline draws the frames HyperFrames draws at a changed speed and along a ramp", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const rate = { num: 30, den: 1 };
  const ramp = `data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":2.5,"ease":"in-out"},{"t":1,"v":0.4}]}]}'`;
  const created = await project(request, rate, (seconds) =>
    [
      `<video id="slow" src="a.mp4" muted data-start="0" data-duration="${seconds(30)}" data-media-start="${seconds(7)}" data-playback-rate="0.4" data-track-index="0" style="${fill}"></video>`,
      `<video id="fast" src="a.mp4" muted data-start="${seconds(30)}" data-duration="${seconds(30)}" data-media-start="${seconds(10)}" data-playback-rate="3" data-track-index="0" style="${fill}"></video>`,
      `<video id="ramp" src="a.mp4" muted data-start="${seconds(60)}" data-duration="${seconds(50)}" data-media-start="${seconds(13)}" ${ramp} data-track-index="0" style="${fill};scale:0.5"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await parity(browser, created, 30, [0, 14, 29, 30, 41, 59, 60, 71, 83, 109]);
});

/** Two cuts on V1 with media offsets, the second of a different file and size. */
async function cutsProject(
  request: APIRequestContext,
  rate: { num: number; den: number },
) {
  const text = `${rate.num}/${rate.den}`;
  const secondFile = "B # %23.mp4";
  const created = await project(request, rate, (seconds) =>
    [
      `<video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(30)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
      `<video id="v1" src="a.mp4" muted data-start="${seconds(30)}" data-duration="${seconds(30)}" data-media-start="${seconds(47)}" data-track-index="0" style="${fill}"></video>`,
      `<video id="v2" src="${encodeURIComponent(secondFile)}" muted data-start="${seconds(60)}" data-duration="${seconds(50)}" data-media-start="${seconds(13)}" data-track-index="0" style="${fill};object-fit:contain"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), text);
  await numbered(join(created.path, secondFile), text, "480x360");
  return created;
}

test("replacing open footage updates the paused picture and subsequent seeks", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="screen" src="screen.mp4" muted data-start="0" data-duration="3" data-track-index="0" style="${fill}"></video>`,
  );
  const screen = join(created.path, "screen.mp4");
  const original = join(created.path, "original.mp4");
  const replacement = join(created.path, "replacement.mp4");
  const hdr = join(created.path, "hdr.mp4");
  const size = `size=${WIDTH}x${HEIGHT}:rate=30:duration=3`;
  for (const [path, source] of [
    [original, `color=blue:${size}`],
    [
      replacement,
      `color=lime:${size},drawbox=color=red:t=fill:enable='gte(t,1)'`,
    ],
  ] as const)
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      source,
      ...sdColourTags,
      ...["-c:v", "libx264", "-movflags", "+faststart"],
      path,
    ]);
  await copyFile(original, screen);
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-i", original, "-c:v", "copy", "-bsf:v"],
    "h264_metadata=transfer_characteristics=16:colour_primaries=9:matrix_coefficients=9",
    hdr,
  ]);
  const colour = async (frame: number) => {
    const picture = page.locator(
      `.edit-stage[data-pipeline="on"] .edit-picture:has(.edit-pipeline[data-standin="false"][data-frame="${frame}"])`,
    );
    if (!(await picture.isVisible())) return null;
    return page.evaluate(
      async (png) => {
        const image = await createImageBitmap(
          await (await fetch(`data:image/png;base64,${png}`)).blob(),
        );
        const context = new OffscreenCanvas(1, 1).getContext("2d")!;
        context.drawImage(image, 0, 0, 1, 1);
        image.close();
        const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
        if (red! > 200 && green! < 50 && blue! < 50) return "red";
        if (green! > 200 && red! < 50 && blue! < 50) return "green";
        if (blue! > 200 && red! < 50 && green! < 50) return "blue";
        return null;
      },
      (await picture.screenshot()).toString("base64"),
    );
  };

  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect.poll(() => colour(0)).toBe("blue");
  await rename(replacement, screen);
  await expect.poll(() => colour(0)).toBe("green");
  await typeFrame(page, 60, 30);
  await expect.poll(() => colour(60)).toBe("red");
  await rename(hdr, screen);
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  await rename(original, screen);
  await expect.poll(() => colour(60)).toBe("blue");
});

test("a click on GPU footage selects the clip the viewer draws", async ({
  page,
  request,
}) => {
  const created = await project(request, { num: 30, den: 1 }, () =>
    [
      `<video id="picture" src="a.mp4" muted data-start="0" data-duration="3" data-track-index="0" style="${fill}"></video>`,
      `<video id="transparent" src="a.mp4" muted data-start="0" data-duration="3" data-track-index="1" style="${fill};opacity:0"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), "30/1");
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(stage).toHaveAttribute("data-preview-ready");
  // The visible frame belongs to the parent canvas once the isolated preview has
  // given up the element's media. The fully transparent clip cannot take the hit.
  await expect
    .poll(() =>
      page
        .frameLocator("iframe[data-live]")
        .locator("#picture")
        .evaluate((video: HTMLVideoElement) =>
          (
            window as unknown as {
              __cutroomParkedMedia: ReadonlyMap<HTMLMediaElement, unknown>;
            }
          ).__cutroomParkedMedia.has(video),
        ),
    )
    .toBe(true);
  await page
    .getByRole("application", { name: "Picture", exact: true })
    .click({ position: { x: 60, y: 60 } });
  await expect(page.locator(".edit-select-outline")).toHaveAttribute(
    "data-outlined",
    "picture",
  );
});

test("GPU footage follows a drag and a corner handle before release, and Escape puts it back", async ({
  page,
  request,
}) => {
  const created = await project(request, { num: 30, den: 1 }, () =>
    [
      `<video id="under" src="red.mp4" muted data-start="0" data-duration="3" data-track-index="0" style="${fill}"></video>`,
      `<video id="over" src="blue.mp4" muted data-start="0" data-duration="3" data-track-index="1" style="${fill};scale:0.5"></video>`,
    ].join("\n"),
  );
  for (const colour of ["red", "blue"])
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `color=c=${colour}:s=${WIDTH}x${HEIGHT}:r=30:d=3`,
      ...["-pix_fmt", "yuv420p", join(created.path, `${colour}.mp4`)],
    ]);
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const at = (x: number, y: number) =>
    [
      picture.x + (x * picture.width) / WIDTH,
      picture.y + (y * picture.height) / HEIGHT,
    ] as const;
  const colours = () =>
    page
      .locator(".edit-pipeline")
      .evaluate((canvas: HTMLCanvasElement, width) => {
        const copy = document.createElement("canvas");
        copy.width = canvas.width;
        copy.height = canvas.height;
        const context = copy.getContext("2d")!;
        context.drawImage(canvas, 0, 0);
        return [100, 200, 440, 560].map((x) => {
          const [red, , blue] = context.getImageData(
            (x * canvas.width) / width,
            canvas.height / 2,
            1,
            1,
          ).data;
          return red! > blue! ? "red" : "blue";
        });
      }, WIDTH);
  // Half size, the clip on top spans 160 to 480 across.
  const placed = ["red", "blue", "blue", "red"];
  await expect.poll(colours).toEqual(placed);

  await page.mouse.move(...at(320, 180));
  await page.mouse.down();
  await page.mouse.move(...at(440, 180), { steps: 4 });
  await expect.poll(colours).toEqual(["red", "red", "blue", "blue"]);
  await page.keyboard.press("Escape");
  await expect.poll(colours).toEqual(placed);
  await page.mouse.up();

  const corner = page.locator('.edit-select-outline b[data-corner="se"]');
  // The outline follows the picture back a moment later.
  await expect
    .poll(async () => {
      const box = (await corner.boundingBox())!;
      const [x, y] = at(480, 270);
      return Math.hypot(box.x + box.width / 2 - x, box.y + box.height / 2 - y);
    })
    .toBeLessThan(2);
  await page.mouse.move(...at(480, 270));
  await page.mouse.down();
  await page.mouse.move(...at(608, 342), { steps: 4 });
  await expect.poll(colours).toEqual(["blue", "blue", "blue", "blue"]);
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        TimelineViewSchema.parse(
          await (
            await request.get(`/api/cutroom/projects/${created.id}/timeline`)
          ).json(),
        ).timeline.clips.find(({ id }) => id === "over")?.scaleX,
    )
    .toBeCloseTo(0.9, 1);
  expect(await colours()).toEqual(["blue", "blue", "blue", "blue"]);
});

test("a duplicated timeline plays its footage through the pipeline, as the original does", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="picture" src="a.mp4" muted data-start="0" data-duration="3" data-track-index="0" style="${fill}"></video>`,
  );
  await numbered(join(created.path, "a.mp4"), "30/1");
  // A duplicate is another timeline at the project root.
  await copyFile(
    join(created.path, "index.html"),
    join(created.path, "Cut 2.html"),
  );
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await media
    .getByRole("list", { name: "Compositions" })
    .locator('[data-path="Cut 2.html"]')
    .dblclick();
  await expect(
    page.getByRole("navigation", { name: "Composition" }),
  ).toHaveText("Cut 2");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await typeFrame(page, 45, 30);
  await expect(page.locator(".edit-pipeline")).toHaveAttribute(
    "data-frame",
    "45",
  );
});

test("the default viewer shows footage when WebGL2 is unavailable", async ({
  page,
  request,
}) => {
  const created = await cutsProject(request, { num: 30, den: 1 });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      value(this: HTMLCanvasElement, kind: string, attributes?: object) {
        if (kind === "webgl2") return null;
        return Reflect.apply(getContext, this, [kind, attributes]);
      },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const refused = page.waitForEvent("console", {
    predicate: (message) =>
      message.type() === "warning" &&
      message.text().includes("GPU footage playback is unavailable"),
  });
  await page.goto(`/#project/${created.id}`);
  await refused;
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  await expect(stage).toHaveAttribute("data-preview-ready");
  await typeFrame(page, 31, 30);
  await expect(stage).toHaveAttribute("data-preview-ready");
  const shot = await settledShot(page);
  const [picture] = await compare(page, [shot], [shot]);
  expect(picture?.numbers[0]).toBe(48);
  const written = page.waitForResponse("/api/cutroom/playback-log");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const sample = PlaybackSampleSchema.parse(
    (await written).request().postDataJSON(),
  );
  expect(sample).toMatchObject({
    path: "html",
    reason: "WebGL2 is unavailable.",
  });
  expect(errors).toEqual([]);
});

test("playback switches between plain and dimmed shots and shows the dimmed frame on seek", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      [1, 0.25, 1]
        .map(
          (opacity, i) =>
            `<video id="v${i}" src="shot.mp4" muted data-start="${i * 2}" data-duration="2" data-media-start="0" data-track-index="0" style="${fill};opacity:${opacity}"></video>`,
        )
        .join(""),
    "",
    180,
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    `color=c=0x349ed2:size=${WIDTH}x${HEIGHT}:rate=30:duration=2`,
    ...["-an", "-c:v", "libx264", "-pix_fmt", "yuv420p"],
    join(created.path, "shot.mp4"),
  ]);
  await page.goto(`/#project/${created.id}`);
  const picture = page.locator(".edit-picture");
  const sample = async () => {
    const pixel = await sharp(await capture(picture))
      .resize(1, 1)
      .removeAlpha()
      .raw()
      .toBuffer();
    return [...pixel];
  };
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  await expect(page.locator(".edit-pipeline")).toHaveAttribute(
    "data-frame",
    "0",
  );
  await expect.poll(async () => (await sample())[2]).toBeGreaterThan(190);
  const bright = await sample();
  const direct = page.locator(".edit-direct");
  const software = await page
    .locator(".edit-pipeline")
    .evaluate((canvas: HTMLCanvasElement) => {
      const gl = canvas.getContext("webgl2")!;
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      return (
        debug &&
        /SwiftShader|llvmpipe|Basic Render/i.test(
          String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)),
        )
      );
    });
  await page.keyboard.press("Space");
  const frame = () =>
    page
      .locator(".edit-pipeline")
      .evaluate((node) => Number(node.getAttribute("data-frame")));
  await expect.poll(frame).toBeGreaterThan(5);
  const matches = (rgb: number[]) =>
    expect
      .poll(async () => {
        const actual = await sample();
        return Math.max(...actual.map((value, i) => Math.abs(value - rgb[i]!)));
      })
      .toBeLessThan(4);
  // The middle shot has 25% opacity over the page’s #111 background.
  const dimmed = bright.map((value) => value * 0.25 + 0x11 * 0.75);
  if (software) await expect(direct).toBeVisible();
  await matches(bright);
  await matches(dimmed);
  await expect(direct).toBeHidden();
  await matches(bright);
  if (software) await expect(direct).toBeVisible();
  await page.keyboard.press("k");
  await typeFrame(page, 80, 30);
  await matches(dimmed);
  await expect(direct).toBeHidden();
});

test("the first GPU picture follows a seek made while shaders are linking", async ({
  page,
  request,
}) => {
  const created = await cutsProject(request, { num: 30, den: 1 });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    // Hold the driver boundary even on software WebGL without this extension.
    const gl = WebGL2RenderingContext.prototype;
    const { getExtension, getProgramParameter } = gl;
    const completion = 0x91b1;
    Object.defineProperty(gl, "getExtension", {
      value(this: WebGL2RenderingContext, name: string) {
        if (name === "KHR_parallel_shader_compile")
          return { COMPLETION_STATUS_KHR: completion };
        return Reflect.apply(getExtension, this, [name]);
      },
    });
    gl.getProgramParameter = function (program, name) {
      if (name !== completion)
        return getProgramParameter.call(this, program, name);
      const canvas = this.canvas;
      if (
        !(canvas instanceof HTMLCanvasElement) ||
        !canvas.matches(".edit-pipeline")
      )
        return true;
      canvas.dataset.linking = "";
      return canvas.hasAttribute("data-release");
    };
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  const canvas = page.locator(".edit-pipeline");
  await expect(canvas).toHaveAttribute("data-linking");
  await expect(stage).toHaveAttribute("data-preview-ready");
  await typeFrame(page, 31, 30);
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  await canvas.evaluate((element) => {
    const watch = new MutationObserver(() => {
      element.setAttribute("data-first", element.getAttribute("data-frame")!);
      watch.disconnect();
    });
    watch.observe(element, {
      attributes: true,
      attributeFilter: ["data-frame"],
    });
    element.setAttribute("data-release", "");
  });
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(canvas).toHaveAttribute("data-first", "31");
});

test("a stalled GPU upload hands playback and paused seeks back to the preview", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 60, den: 1 },
    () =>
      [0, 3, 1, 4, 0, 2, 1, 3]
        .map(
          (from, i) =>
            `<video id="part${i}" src="a.mp4" muted data-start="${i}" data-duration="1" data-media-start="${from}" data-track-index="0" style="${fill}"></video>`,
        )
        .join(""),
    "",
    480,
  );
  await numbered(
    join(created.path, "a.mp4"),
    "60/1",
    undefined,
    "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
  );
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const copyTo = VideoFrame.prototype.copyTo;
    VideoFrame.prototype.copyTo = async function (...args) {
      const planes = await copyTo.apply(this, args);
      const canvas = document.querySelector<HTMLCanvasElement>(
        ".edit-pipeline[data-hold]",
      );
      if (canvas) {
        delete canvas.dataset.hold;
        await new Promise<void>((resolve) => {
          window.addEventListener("release-upload", () => resolve(), {
            once: true,
          });
        });
      }
      return planes;
    };
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  const canvas = page.locator(".edit-pipeline");
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await page.keyboard.press("Space");
  await expect
    .poll(async () => Number(await canvas.getAttribute("data-frame")))
    .toBeGreaterThan(15);
  const written = page.waitForResponse(
    (response) =>
      response.url().endsWith("/playback-log") &&
      PlaybackSampleSchema.parse(
        response.request().postDataJSON(),
      ).stall?.includes("GPU upload") === true,
  );
  const held = await canvas.evaluate((canvas: HTMLCanvasElement) => {
    canvas.dataset.hold = "";
    return Number(canvas.dataset.frame);
  });
  await expect(canvas).not.toHaveAttribute("data-hold", "");
  await expect(stage).toHaveAttribute("data-pipeline", "off", {
    timeout: 4000,
  });
  await expect(stage).toHaveAttribute("data-preview-ready");
  expect((await written).ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("release-upload")));
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect
    .poll(async () => Number(await canvas.getAttribute("data-frame")))
    .toBeGreaterThan(held + 60);

  // With no playback ticks to detect a stall, a paused seek must still show the right picture.
  await page.keyboard.press("k");
  await canvas.evaluate((node: HTMLCanvasElement) => {
    node.dataset.hold = "";
  });
  await typeFrame(page, 30, 60);
  await expect(canvas).not.toHaveAttribute("data-hold", "");
  await expect(stage).toHaveAttribute("data-pipeline", "off", {
    timeout: 4000,
  });
  const shot = await settledShot(page);
  const [picture] = await compare(page, [shot], [shot]);
  expect(picture?.numbers[0]).toBe(30);
  await page.evaluate(() => window.dispatchEvent(new Event("release-upload")));
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(canvas).toHaveAttribute("data-frame", "30");
});

test("GPU context loss during a frame upload leaves the native picture visible", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="picture" src="a.mp4" muted data-start="0" data-duration="3" data-track-index="0" style="${fill}"></video>`,
  );
  await numbered(
    join(created.path, "a.mp4"),
    "30/1",
    undefined,
    "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
  );
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const copyTo = VideoFrame.prototype.copyTo;
    VideoFrame.prototype.copyTo = async function (...args) {
      const planes = await copyTo.apply(this, args);
      const canvas = document.querySelector<HTMLCanvasElement>(
        ".edit-pipeline[data-lose-context-on-copy]",
      );
      if (!canvas) return planes;
      delete canvas.dataset.loseContextOnCopy;
      const extension = canvas
        .getContext("webgl2")
        ?.getExtension("WEBGL_lose_context");
      if (!extension) throw new Error("Cannot force context loss");
      // Finish the pending upload after the browser has delivered the real loss event.
      await new Promise<void>((resolve) => {
        canvas.addEventListener("webglcontextlost", () => resolve(), {
          once: true,
        });
        extension.loseContext();
      });
      return planes;
    };
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  const lost = page.waitForEvent("console", {
    predicate: (message) =>
      message.text().includes("GPU dropped its drawing context"),
  });
  await page.locator(".edit-pipeline").evaluate((canvas: HTMLCanvasElement) => {
    canvas.dataset.loseContextOnCopy = "";
  });
  await page.keyboard.press("ArrowRight");
  await lost;

  await expect(stage).toHaveAttribute("data-preview-ready");
  const shot = await settledShot(page);
  const [picture] = await compare(page, [shot], [shot]);
  expect(picture?.numbers[0]).toBe(1);
  await expect(stage).toHaveAttribute("data-pipeline", "off");
});

test("an exact-frame failure lets the proxy finish its upload before the next take draws", async ({
  page,
  request,
}, testInfo) => {
  const versions = JSON.stringify([
    { name: "First", src: "first.mp4", sourceIn: 0 },
    { name: "Alternate", src: "alternate.mp4", sourceIn: 30, sourceFps: 30 },
  ]);
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="shot" src="first.mp4" muted data-start="0" data-duration="2" data-track-index="0" data-cutroom-versions='${versions}' data-cutroom-version-index="0" style="${fill}"></video>`,
  );
  await numbered(join(created.path, "first.mp4"), "30");
  await copyFile(
    join(created.path, "first.mp4"),
    join(created.path, "alternate.mp4"),
  );
  const api = `/api/cutroom/projects/${created.id}/media`;
  await expect
    .poll(async () =>
      (await request.get(`${api}/scrub?path=alternate.mp4`)).status(),
    )
    .toBe(200);
  const failOriginal = Promise.withResolvers<void>();
  await page.route("**/media/source?path=alternate.mp4", async (route) => {
    await failOriginal.promise;
    await route.fulfill({ status: 503, body: "unavailable" });
  });
  await page.route("**/media/proxy?path=alternate.mp4", (route) =>
    route.fulfill({ status: 404, body: "unavailable" }),
  );
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await typeFrame(page, 20, 30);
  const exact = stage.locator('.edit-pipeline[data-standin="false"]');
  await expect(exact).toHaveAttribute("data-frame", "20");
  await page.locator(".tl-versions").click();
  const rows = page.getByRole("menuitemradio");
  await page.evaluate(() => {
    const copy = VideoFrame.prototype.copyTo;
    let held: AllowSharedBufferSource | undefined;
    const pageState = document.documentElement.dataset;
    VideoFrame.prototype.copyTo = async function (destination, options) {
      const buffer = ArrayBuffer.isView(destination)
        ? destination.buffer
        : destination;
      if (buffer === held) pageState.uploadOverlap = "yes";
      const planes = await copy.call(this, destination, options);
      if (!pageState.uploadHeld && this.timestamp >= 990000) {
        held = buffer;
        pageState.uploadHeld = "yes";
        await new Promise<void>((done) =>
          document.addEventListener("release-upload", () => done(), {
            once: true,
          }),
        );
        held = undefined;
        VideoFrame.prototype.copyTo = copy;
      }
      return planes;
    };
  });
  try {
    await rows.nth(1).hover();
    await expect(page.locator("html")).toHaveAttribute(
      "data-upload-held",
      "yes",
    );
    const failure = page.waitForResponse(
      (response) =>
        response.url().includes("/media/proxy?path=alternate.mp4") &&
        response.status() === 404,
    );
    failOriginal.resolve();
    await failure;
    await rows.first().hover();
    await page.keyboard.press("Escape");
    // Let Chromium present the new hover while the first copy still owns its destination.
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
  } finally {
    failOriginal.resolve();
    await page.evaluate(() =>
      document.dispatchEvent(new Event("release-upload")),
    );
  }
  expect(
    await page.locator("html").getAttribute("data-upload-overlap"),
  ).toBeNull();
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(exact).toHaveAttribute("data-frame", "20");
  const shot = await settledShot(page);
  await writeFile(
    testInfo.outputPath("saved-frame-20.png"),
    Buffer.from(shot, "base64"),
  );
  const [picture] = await compare(page, [shot], [shot]);
  expect(picture?.numbers[0]).toBe(20);
});

test("a shot moving between keyframes plays in HyperFrames over the footage the pipeline still draws", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const fps = { num: 30, den: 1 };
  const created = await project(request, fps, (seconds) =>
    [
      `<video id="under" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
      `<video id="moving" src="a.mp4" muted data-start="${seconds(30)}" data-duration="${seconds(40)}" data-media-start="3" data-track-index="1" style="${fill}"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await edit(
    request,
    created,
    [
      { frame: 5, scale: 1, opacity: 1 },
      { frame: 35, scale: 0.5, opacity: 0.4 },
    ].flatMap(({ frame, scale, opacity }) => [
      {
        type: "setKeyframe" as const,
        clipId: "moving",
        property: "scale" as const,
        frame,
        value: { x: scale, y: scale },
      },
      {
        type: "setKeyframe" as const,
        clipId: "moving",
        property: "opacity" as const,
        frame,
        value: opacity,
      },
    ]),
  );
  await parity(browser, created, 30, [10, 30, 45, 58, 69, 70, 90]);
});

test("the footage pipeline places, crops, fades and dissolves clips as HyperFrames does, under a title", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const fps = { num: 30, den: 1 };
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const created = await project(
    request,
    fps,
    (seconds) =>
      [
        `<video id="a" src="a.mp4" muted data-start="0" data-duration="${seconds(40)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
        `<video id="b" src="a.mp4" muted data-start="${seconds(40)}" data-duration="${seconds(40)}" data-media-start="2" data-track-index="0" style="${fill}"></video>`,
        `<video id="c" src="a.mp4" muted data-start="${seconds(80)}" data-duration="${seconds(30)}" data-media-start="3.5" data-track-index="0" style="${fill}"></video>`,
        `<video id="inset" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-media-start="1" data-track-index="1" style="${fill}"></video>`,
        `<div id="name" class="clip" data-start="0" data-duration="${seconds(110)}" data-track-index="2"${title}>Alex Rivera</div>`,
      ].join("\n"),
    titleStyle([]),
  );
  // 720 lines, so Chrome reads the untagged file as BT.709 where the cuts above read BT.601.
  await numbered(join(created.path, "a.mp4"), "30", "1280x720");
  await edit(request, created, [
    {
      type: "setClip",
      clipId: "inset",
      x: 120,
      y: -40,
      scaleX: 0.45,
      scaleY: 0.45,
      rotation: 12,
      crop: { top: 10, right: 0, bottom: 30, left: 20 },
      opacity: 0.6,
    },
    {
      type: "setTransition",
      from: "a",
      to: "b",
      transition: { kind: "dissolve", duration: 12, alignment: "center" },
    },
    {
      type: "setTransition",
      from: "b",
      to: "c",
      transition: { kind: "dip", duration: 12, alignment: "center" },
    },
  ]);
  // Before, inside and after the dissolve at 40 and the dip at 80, with the inset and title on
  // top. Frame 40 is the dissolve's midpoint, where every bit of the band sits on the threshold.
  await parity(
    browser,
    created,
    30,
    [10, 34, 37, 39, 43, 46, 74, 77, 80, 83, 86, 100],
  );
});

test("a placed picture that starts during a punch-in returns to its own place after it", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) => `
    <video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(90)}" data-track-index="0" style="${fill}"></video>
    <div class="clip" id="card" data-start="${seconds(30)}" data-duration="${seconds(60)}" data-track-index="1" style="${fill};background:#369"></div>`,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await edit(request, created, [
    {
      type: "setClip",
      clipId: "card",
      x: 80,
      y: -40,
      scaleX: 0.5,
      scaleY: 0.5,
    },
    { type: "setTrack", index: 2, kind: "video" },
    {
      type: "insert",
      track: 2,
      at: 10,
      clip: {
        kind: "adjustment",
        duration: 50,
        region: {
          effect: "zoom",
          box: { x: 0.3, y: 0.3, width: 0.4, height: 0.4 },
        },
      },
    },
  ]);
  await page.goto(`/#project/${created.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await typeFrame(page, 75, 30);
  await settledShot(page);
  const box = await page
    .frameLocator(".edit-frame")
    .locator("#card")
    .evaluate((card) => {
      const { x, y, width, height } = card.getBoundingClientRect();
      return [x, y, width, height].map(Math.round);
    });
  expect(box).toEqual([WIDTH / 4 + 80, HEIGHT / 4 - 40, WIDTH / 2, HEIGHT / 2]);
});

test("a video keeps its rounded corners while a zoom moves over it", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      `<video id="inset" src="a.mp4" muted data-start="0" data-duration="${seconds(60)}" data-track-index="0" style="${fill}"></video>`,
  );
  await numbered(join(created.path, "a.mp4"), "30", "1280x720");
  await edit(request, created, [
    {
      type: "setClip",
      clipId: "inset",
      scaleX: 0.5,
      scaleY: 0.5,
      style: { borderRadius: 120 },
    },
    { type: "setTrack", index: 1, kind: "video" },
    {
      type: "insert",
      track: 1,
      at: 0,
      clip: {
        kind: "adjustment",
        duration: 60,
        region: {
          effect: "zoom",
          box: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
        },
      },
    },
  ]);
  await page.goto(`/#project/${created.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await typeFrame(page, 30, 30);
  const { data, info } = await sharp(
    Buffer.from(await settledShot(page), "base64"),
  )
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const inset = await page
    .frameLocator(".edit-frame")
    .locator("#inset")
    .evaluate((video) => {
      const { left, top, right, bottom } = video.getBoundingClientRect();
      return { left, top, right, bottom };
    });
  // The zoom has drawn the half-size picture larger.
  expect(inset.right - inset.left).toBeGreaterThan(WIDTH / 2 + 50);
  const brightness = (x: number, y: number) => {
    const at =
      (Math.round((y * info.height) / HEIGHT) * info.width +
        Math.round((x * info.width) / WIDTH)) *
      info.channels;
    return Math.max(data[at]!, data[at + 1]!, data[at + 2]!);
  };
  const { left, top, right, bottom } = inset;
  const outside = brightness(4, 4);
  for (const [x, y] of [
    [left + 6, top + 6],
    [right - 6, top + 6],
    [left + 6, bottom - 6],
    [right - 6, bottom - 6],
  ] as const)
    expect(Math.abs(brightness(x, y) - outside), `${x}, ${y}`).toBeLessThan(8);
  expect(brightness((left + right) / 2, bottom - 6)).toBeGreaterThan(
    outside + 40,
  );
});

test("a jump lands at once where Chromium reads the video's position back short", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      `<video id="film" src="a.mp4" muted data-start="0" data-duration="${seconds(140)}" data-track-index="0" style="${fill};border-radius:8px"></video>`,
    "",
    140,
  );
  await numbered(join(created.path, "a.mp4"), "24", "1280x720");
  await page.goto(`/#project/${created.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  const preview = page.locator(".edit-frame");
  // Chromium reads the rest position of 24 fps picture 100 back over a microsecond short. Frame
  // 126 asks for that picture near its end, more than the runtime's 20 ms from the position.
  for (const frame of [20, 126]) {
    await typeFrame(page, frame, 30);
    await expect(preview).not.toHaveAttribute("data-seek-pending", {
      timeout: 2_500,
    });
  }
});

test("a jump into a clip whose file is still opening lands once it has", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      `<video id="film" src="a.mp4" muted data-start="${seconds(600)}" data-duration="${seconds(90)}" data-track-index="0" style="${fill};border-radius:8px"></video>`,
    "",
    690,
  );
  await numbered(join(created.path, "a.mp4"), "30", "1280x720");
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  await page.route(/\/a\.mp4/, async (route) => {
    if (route.request().resourceType() === "media") await opened;
    await route.continue();
  });
  await page.goto(`/#project/${created.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  // Just before the clip, which starts to load for its first picture.
  const asked = page.waitForRequest(
    (wanted) =>
      wanted.resourceType() === "media" && /\/a\.mp4/.test(wanted.url()),
  );
  await typeFrame(page, 590, 30);
  await asked;
  // The jump asks for a later picture before the file has opened.
  await typeFrame(page, 660, 30);
  const preview = page.locator(".edit-frame");
  await expect(preview).toHaveAttribute("data-seek-pending");
  open();
  await expect(preview).not.toHaveAttribute("data-seek-pending", {
    timeout: 2_500,
  });
});

test("a jump to footage the page draws keeps the last picture up until that footage has loaded", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="a" src="a.mp4" muted data-start="0" data-duration="2" data-track-index="0" style="${fill}"></video>` +
      `<video id="b" src="b.mp4" muted data-start="2" data-duration="2" data-track-index="0" style="${fill}"></video>` +
      // White multiplied over the footage changes nothing, but only the page can draw it.
      `<div id="blend" class="clip" data-start="2" data-duration="2" data-track-index="1" style="${fill};background:#fff;mix-blend-mode:multiply"></div>`,
    "",
    120,
  );
  for (const [name, colour] of [
    ["a", "blue"],
    ["b", "red"],
  ])
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `color=c=${colour}:size=${WIDTH}x${HEIGHT}:rate=30:duration=2`,
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p"],
      join(created.path, `${name}.mp4`),
    ]);
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  const shown = async () => {
    const [red = 0, , blue = 0] = await sharp(
      await capture(page.locator(".edit-picture")),
    )
      .resize(1, 1)
      .removeAlpha()
      .raw()
      .toBuffer();
    if (blue > 200) return "first clip";
    return red > 200 ? "second clip" : "neither";
  };
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(stage).toHaveAttribute("data-preview-ready");
  expect(await shown()).toBe("first clip");

  const loading = Promise.withResolvers<void>();
  await page.route(/\/b\.mp4/, async (route) => {
    if (route.request().resourceType() === "media") await loading.promise;
    await route.continue();
  });
  await typeFrame(page, 90, 30);
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  for (let i = 0; i < 5; i++) {
    expect(await shown()).toBe("first clip");
    await page.waitForTimeout(100);
  }
  loading.resolve();
  await expect.poll(shown).toBe("second clip");
  await expect(page.locator(".edit-pipeline")).toBeHidden();
});

test("the footage pipeline draws punch-ins as HyperFrames does, through their ramps and over a moved picture", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const fps = { num: 30, den: 1 };
  const created = await project(request, fps, (seconds) =>
    [
      `<video id="a" src="a.mp4" muted data-start="0" data-duration="${seconds(55)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
      `<video id="b" src="a.mp4" muted data-start="${seconds(55)}" data-duration="${seconds(55)}" data-media-start="2" data-track-index="0" style="${fill}"></video>`,
      `<video id="inset" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-media-start="1" data-track-index="1" style="${fill}"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), "30", "1280x720");
  await edit(request, created, [
    {
      type: "setClip",
      clipId: "a",
      // The top band stays in the box, so the frame number stays readable.
      region: {
        effect: "zoom",
        box: { x: 0.2, y: 0, width: 0.6, height: 0.6 },
        in: 15,
        out: 15,
        ease: "ease-in-out",
      },
    },
    {
      type: "setClip",
      clipId: "inset",
      x: 120,
      y: -40,
      scaleX: 0.45,
      scaleY: 0.45,
      rotation: 12,
      crop: { top: 10, right: 0, bottom: 30, left: 20 },
    },
    // A layer's zoom over b and the moved inset, starting partway into both.
    {
      type: "insert",
      track: 2,
      at: 70,
      clip: {
        kind: "adjustment",
        duration: 30,
        region: {
          effect: "zoom",
          box: { x: 0.5, y: 0, width: 0.5, height: 0.5 },
          in: 10,
          out: 10,
          ease: "expo-out",
        },
      },
    },
  ]);
  // a ramping in, held and ramping out; b before the layer; the layer's ramps, hold and after.
  await parity(browser, created, 30, [0, 7, 25, 45, 50, 60, 73, 85, 95, 105]);
});

test("the footage pipeline draws punch-ins as HyperFrames does across a cut, without a ramp and stacked", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const fps = { num: 30, den: 1 };
  const created = await project(request, fps, (seconds) =>
    [
      `<video id="a" src="a.mp4" muted data-start="0" data-duration="${seconds(55)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
      `<video id="b" src="a.mp4" muted data-start="${seconds(55)}" data-duration="${seconds(55)}" data-media-start="2" data-track-index="0" style="${fill}"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), "30", "1280x720");
  // The top band stays in every box, so the frame number stays readable.
  await edit(request, created, [
    {
      type: "setClip",
      clipId: "a",
      region: {
        effect: "zoom",
        box: { x: 0.1, y: 0, width: 0.8, height: 0.8 },
        in: 0,
        out: 0,
      },
    },
    // A layer's zoom from inside a, across the cut into b.
    {
      type: "insert",
      track: 1,
      at: 45,
      clip: {
        kind: "adjustment",
        duration: 20,
        region: {
          effect: "zoom",
          box: { x: 0.4, y: 0, width: 0.6, height: 0.6 },
          in: 10,
          out: 10,
          ease: "ease-in-out",
        },
      },
    },
    // A second layer over the first, with no ramp in.
    {
      type: "insert",
      track: 2,
      at: 50,
      clip: {
        kind: "adjustment",
        duration: 30,
        region: {
          effect: "zoom",
          box: { x: 0, y: 0, width: 0.5, height: 0.5 },
          in: 0,
          out: 10,
          ease: "ease-in-out",
        },
      },
    },
  ]);
  // a's own zoom held from its first frame; the first layer's ramp; both layers over a, then over b
  // on each side of the cut; the second layer alone and ramping out; b after both.
  await parity(
    browser,
    created,
    30,
    [0, 20, 44, 45, 49, 50, 54, 55, 60, 64, 65, 72, 79, 80],
  );
});

test("a punch-in without ramps starts and ends on its own frames at 29.97, in HyperFrames and on the footage pipeline", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const rate = { num: 30000, den: 1001 };
  const created = await project(
    request,
    rate,
    (seconds) =>
      `<video id="a" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
  );
  await numbered(join(created.path, "a.mp4"), "30000/1001", "1280x720");
  // The box takes the band's middle half, so a zoomed frame's number reads wrong.
  await edit(request, created, [
    {
      type: "insert",
      track: 1,
      at: 40,
      clip: {
        kind: "adjustment",
        duration: 30,
        region: {
          effect: "zoom",
          box: { x: 0.25, y: 0, width: 0.5, height: 0.5 },
          in: 0,
          out: 0,
        },
      },
    },
  ]);
  const [before, , , after] = await parity(
    browser,
    created,
    30,
    [39, 40, 69, 70],
  );
  // The frames either side of the zoom show the whole picture, its number included.
  expect([before!.numbers[0], after!.numbers[0]]).toEqual([39, 70]);
});

test("an edit or a jump at rest shows the right frame at once and settles on HyperFrames' picture", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const rate = { num: 30000, den: 1001 };
  const created = await cutsProject(request, rate);
  // The stand-in needs a.mp4's scrub proxy, made before the viewer opens.
  await expect
    .poll(
      async () =>
        (
          await request.get(
            `/api/cutroom/projects/${created.id}/media/scrub?path=a.mp4`,
          )
        ).status(),
      { timeout: 60_000 },
    )
    .toBe(200);
  const context = await browser.newContext({
    viewport: { width: 1720, height: 1050 },
  });
  try {
    const page = await context.newPage();
    await pictures(page, created, 30, [20], true);
    // Each picture the pipeline draws, by the number in its band, and whether it stood in.
    await page.evaluate(
      ({ band, height }) => {
        const canvas =
          document.querySelector<HTMLCanvasElement>(".edit-pipeline")!;
        const read = document.createElement("canvas");
        const context = read.getContext("2d", { willReadFrequently: true })!;
        const drawn: { frame: number; number: number; standIn: boolean }[] = [];
        new MutationObserver(() => {
          read.width = canvas.width;
          read.height = canvas.height;
          context.drawImage(canvas, 0, 0);
          const y = Math.round(((band / 2) * canvas.height) / height);
          let number = 0;
          for (let bit = 0; bit < 16; bit++) {
            const x = Math.round(((bit + 0.5) / 16) * canvas.width);
            if (context.getImageData(x, y, 1, 1).data[0]! > 128)
              number |= 1 << bit;
          }
          drawn.push({
            frame: Number(canvas.dataset.frame),
            number,
            standIn: canvas.dataset.standin === "true",
          });
        }).observe(canvas, {
          attributes: true,
          attributeFilter: ["data-frame", "data-standin"],
        });
        Object.assign(window, { pipelineDrawn: drawn });
      },
      { band: BAND, height: HEIGHT },
    );
    const pipeline = page.locator(".edit-pipeline");
    const settled = async (frame: number) => {
      await expect(pipeline).toHaveAttribute("data-frame", String(frame));
      await expect(pipeline).toHaveAttribute("data-standin", "false");
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-preview-ready",
      );
      const drawn = await page.evaluate(() =>
        (
          window as unknown as {
            pipelineDrawn: {
              frame: number;
              number: number;
              standIn: boolean;
            }[];
          }
        ).pipelineDrawn.splice(0),
      );
      return drawn.filter((picture) => picture.frame === frame);
    };
    // W at frame 20, inside v0, brings v1 to the playhead: a.mp4 from its frame 47.
    await page.keyboard.press("KeyW");
    // The picture from before the edit is frame 20 too, so wait for the edit to draw.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { pipelineDrawn: unknown[] }).pipelineDrawn
              .length,
        ),
      )
      .toBeGreaterThan(0);
    const trimmed = await settled(20);
    expect(trimmed.length).toBeGreaterThan(0);
    expect(new Set(trimmed.map(({ number }) => number))).toEqual(new Set([47]));
    const shots = [await settledShot(page)];
    // Back to frame 5, v0's a.mp4 frame 5: neither decoder reaches back, so the proxy and the
    // source decoder race, and the pipeline paints whichever arrives first. Either is frame 5.
    await typeFrame(page, 5, 30);
    const jumped = await settled(5);
    expect(jumped.length).toBeGreaterThan(0);
    expect(new Set(jumped.map(({ number }) => number))).toEqual(new Set([5]));
    shots.push(await settledShot(page));
    const reference = await context.newPage();
    const off = await pictures(reference, created, 30, [20, 5], false);
    await expectSamePictures(reference, off, shots, [20, 5]);
  } finally {
    await context.close();
  }
});

test("after an edit the viewer stops waiting once the canvas draws the saved edit, never while it shows the frame from before", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      [
        `<video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(60)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
        `<video id="v1" src="a.mp4" muted data-start="${seconds(60)}" data-duration="${seconds(60)}" data-media-start="2" data-track-index="0" style="${fill}"></video>`,
        `<video id="v2" src="a.mp4" muted data-start="${seconds(120)}" data-duration="${seconds(30)}" data-media-start="4" data-track-index="0" style="${fill}"></video>`,
      ].join("\n"),
    "",
    150,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  const base = `/api/cutroom/projects/${created.id}`;
  // Holds the preview's confirmation of an edit and, separately, the editor's read of the timeline.
  const holding = { preview: false, timeline: false };
  const held: (() => void)[] = [];
  await page.route(
    (url) =>
      (holding.preview && /cutroom-(timing|mix)=1/.test(url.search)) ||
      (holding.timeline && url.pathname === `${base}/timeline`),
    async (route) => {
      await new Promise<void>((resolve) => held.push(resolve));
      await route.continue();
    },
  );
  const release = () => {
    holding.preview = holding.timeline = false;
    for (const resolve of held.splice(0)) resolve();
  };
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  const canvas = page.locator('.edit-pipeline[data-standin="false"]');
  const wait = page.locator(".edit-now[data-loading]");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await typeFrame(page, 20, 30);
  await expect(canvas).toHaveAttribute("data-frame", "20");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const shown = async () => {
    const shot = (await page.locator(".edit-picture").screenshot()).toString(
      "base64",
    );
    return (await compare(page, [shot], [shot]))[0]!.numbers[0];
  };
  await expect.poll(shown).toBe(20);

  // The editor's own ripple delete brings v1's frame 80 under the playhead. The preview cannot
  // confirm it, yet the canvas holds the saved edit, so nothing waits.
  const v0 = (await readTimeline(request, created.id)).clips.find(
    (clip) => clip.id === "v0",
  )!;
  const { x, y } = await timelinePick(page, v0);
  await page.mouse.click(x, y);
  holding.preview = true;
  await page.keyboard.press("Delete");
  await expect.poll(shown).toBe(80);
  await expect(stage).not.toHaveAttribute("data-preview-ready");
  for (let sample = 0; sample < 8; sample++) {
    await expect(wait).toBeHidden();
    await page.waitForTimeout(150);
  }
  release();
  await expect(stage).toHaveAttribute("data-preview-ready");

  // An outside edit reaches the preview before the editor reads it. Until the editor's timeline
  // has it, the canvas still shows frame 80 from before the edit, which must not count.
  holding.preview = holding.timeline = true;
  const view = TimelineViewSchema.parse(
    await (await request.get(`${base}/timeline`)).json(),
  );
  const removed = await request.post(`${base}/commands`, {
    data: {
      composition: "index.html",
      expectedRevision: view.revision,
      label: "Outside ripple",
      commands: [{ type: "remove", clipIds: ["v1"], ripple: true }],
    },
  });
  expect(removed.ok(), await removed.text()).toBe(true);
  await expect(wait).toBeVisible();
  expect(await shown()).toBe(80);
  release();
  await expect.poll(shown).toBe(140);
  await expect(wait).toBeHidden();
  await expect(stage).toHaveAttribute("data-preview-ready");
});

/** Three shots of one file, ending at frame 150, and how often the viewer's canvas draws. */
async function threeShots(page: Page, request: APIRequestContext) {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      [
        `<video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(60)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
        `<video id="v1" src="a.mp4" muted data-start="${seconds(60)}" data-duration="${seconds(60)}" data-media-start="2" data-track-index="0" style="${fill}"></video>`,
        `<video id="v2" src="a.mp4" muted data-start="${seconds(120)}" data-duration="${seconds(30)}" data-media-start="4" data-track-index="0" style="${fill}"></video>`,
      ].join("\n"),
    "",
    150,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  // Each WebGL draw is read back on the editor's thread when the browser composites in software.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem("cutroom.footagePipeline", "true");
    const clear = WebGL2RenderingContext.prototype.clear;
    const counts = { draws: 0 };
    WebGL2RenderingContext.prototype.clear = function (mask) {
      if ((this.canvas as HTMLCanvasElement).matches(".edit-pipeline"))
        counts.draws++;
      clear.call(this, mask);
    };
    Object.assign(window, { viewerDraws: counts });
  });
  const draws = () =>
    page.evaluate(
      () =>
        (window as unknown as { viewerDraws: { draws: number } }).viewerDraws
          .draws,
    );
  return { created, draws };
}

test("an edit away from the playhead keeps the picture at rest without drawing it again", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { created, draws } = await threeShots(page, request);
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await typeFrame(page, 20, 30);
  await expect(
    page.locator('.edit-pipeline[data-standin="false"]'),
  ).toHaveAttribute("data-frame", "20");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const shown = async () => {
    const shot = (await page.locator(".edit-picture").screenshot()).toString(
      "base64",
    );
    return (await compare(page, [shot], [shot]))[0]!.numbers[0];
  };
  await expect.poll(shown).toBe(20);
  const planWith = (id: string, drawn: boolean) =>
    page.waitForResponse(async (response) => {
      if (
        !new URL(response.url()).pathname.endsWith("/pipeline") ||
        !response.ok()
      )
        return false;
      const { plan } = PipelineResponseSchema.parse(await response.json());
      return "drawable" in plan && Object.hasOwn(plan.drawable, id) === drawn;
    });
  const select = async (id: string) => {
    const clip = (await readTimeline(request, created.id)).clips.find(
      (clip) => clip.id === id,
    )!;
    const { x, y } = await timelinePick(page, clip);
    await page.mouse.click(x, y);
    await expect(page.locator(`[data-clip-outline="${id}"]`)).toBeVisible();
  };

  // Deleting v2 and undoing it leave frame 20 as it was, through the save and both plans.
  await select("v2");
  const before = await draws();
  let plan = planWith("v2", false);
  await page.keyboard.press("Delete");
  await plan;
  await expect(stage).toHaveAttribute("data-preview-ready");
  plan = planWith("v2", true);
  await page.keyboard.press("Control+z");
  await plan;
  await expect(stage).toHaveAttribute("data-preview-ready");
  await page.waitForTimeout(300);
  expect(await draws()).toBe(before);
  expect(await shown()).toBe(20);

  // Deleting v0 brings v1's frame 80 under the playhead, which draws.
  await select("v0");
  await page.keyboard.press("Delete");
  await expect.poll(shown).toBe(80);
  expect(await draws()).toBeGreaterThan(before);
});

test("the first edit after opening a project keeps the picture without drawing it again", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { created, draws } = await threeShots(page, request);
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(
    page.locator('.edit-pipeline[data-standin="false"]'),
  ).toHaveAttribute("data-frame", "0");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const last = (await readTimeline(request, created.id)).clips.find(
    ({ id }) => id === "v2",
  )!;
  const { x, y } = await timelinePick(page, last);
  await page.mouse.click(x, y);
  await expect(page.locator('[data-clip-outline="v2"]')).toBeVisible();
  const before = await draws();
  expect(before).toBeGreaterThan(0);
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith("/pipeline") && response.ok(),
  );
  await page.keyboard.press("Delete");
  await saved;
  await expect(stage).toHaveAttribute("data-preview-ready");
  await page.waitForTimeout(300);
  expect(await draws()).toBe(before);
});

test("a look drawn before the file listing arrives is drawn again then, not on the first edit", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const grade = JSON.stringify({ lut: { src: "look.cube", intensity: 1 } });
  const created = await project(request, { num: 30, den: 1 }, (seconds) =>
    [
      `<video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(60)}" data-media-start="0" data-track-index="0" data-color-grading='${grade}' style="${fill}"></video>`,
      `<video id="v1" src="a.mp4" muted data-start="${seconds(60)}" data-duration="${seconds(50)}" data-media-start="2" data-track-index="0" style="${fill}"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await writeFile(
    join(created.path, "look.cube"),
    "LUT_3D_SIZE 2\n0 0 0\n0.5 0 0\n0 1 0\n0.5 1 0\n0 0 1\n0.5 0 1\n0 1 1\n0.5 1 1\n",
  );
  await page.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem("cutroom.footagePipeline", "true");
    const clear = WebGL2RenderingContext.prototype.clear;
    const counts = { draws: 0 };
    WebGL2RenderingContext.prototype.clear = function (mask) {
      if ((this.canvas as HTMLCanvasElement).matches(".edit-pipeline"))
        counts.draws++;
      clear.call(this, mask);
    };
    Object.assign(window, { viewerDraws: counts });
  });
  const draws = () =>
    page.evaluate(
      () =>
        (window as unknown as { viewerDraws: { draws: number } }).viewerDraws
          .draws,
    );
  const listing = Promise.withResolvers<void>();
  await page.route(
    (url) => url.searchParams.has("mediaComposition"),
    async (route) => {
      await listing.promise;
      await route.continue();
    },
  );
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(
    page.locator('.edit-pipeline[data-standin="false"]'),
  ).toHaveAttribute("data-frame", "0");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const early = await draws();
  listing.resolve();
  await expect.poll(draws).toBe(early + 1);

  const last = (await readTimeline(request, created.id)).clips.find(
    ({ id }) => id === "v1",
  )!;
  const { x, y } = await timelinePick(page, last);
  await page.mouse.click(x, y);
  await expect(page.locator('[data-clip-outline="v1"]')).toBeVisible();
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith("/pipeline") && response.ok(),
  );
  await page.keyboard.press("Delete");
  await saved;
  await expect(stage).toHaveAttribute("data-preview-ready");
  await page.waitForTimeout(300);
  expect(await draws()).toBe(early + 1);
});

test("a cutout stays visible through GPU context loss and edits to the title beneath it", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const fps = { num: 30, den: 1 };
  const title = titleAttributes(defaultTitle(fps), fps)
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const created = await project(
    request,
    fps,
    (seconds) =>
      [
        `<video id="base" src="a.mp4" muted data-start="0" data-duration="${seconds(90)}" data-track-index="0" style="${fill}"></video>`,
        `<div id="name" class="clip" data-start="0" data-duration="${seconds(90)}" data-track-index="1"${title}>Alex Rivera</div>`,
        `<video id="cut" src="blue.mp4" muted data-start="0" data-duration="${seconds(90)}" data-track-index="2" data-cutroom-matte="shrink:1;soften:1" style="${fill}"></video>`,
      ].join("\n"),
    titleStyle([]),
    90,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    `color=c=0x1040ff:size=${WIDTH}x${HEIGHT}:rate=30:duration=5`,
    ...["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"],
    join(created.path, "blue.mp4"),
  ]);
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await typeFrame(page, 20, 30);
  await expect(
    page.locator('.edit-pipeline[data-standin="false"]'),
  ).toHaveAttribute("data-frame", "20");
  await expect(stage).toHaveAttribute("data-preview-ready");
  // Until its matte is made the cutout shows whole, so the viewer is its blue.
  const blue = async () => {
    const shot = await settledShot(page);
    const [red, , bluePart] = await page.evaluate(async (data) => {
      const image = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${data}`)).blob(),
      );
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return [
        ...context
          .getImageData(
            Math.round(image.width / 4),
            Math.round(image.height / 3),
            1,
            1,
          )
          .data.slice(0, 3),
      ];
    }, shot);
    return red! < 100 && bluePart! > 150;
  };
  expect(await blue()).toBe(true);

  // The page takes back the whole picture while the upper canvas is unavailable.
  const above = page.locator(".edit-pipeline-above");
  const loss = await above.evaluateHandle(async (canvas: HTMLCanvasElement) => {
    const extension = canvas
      .getContext("webgl2")
      ?.getExtension("WEBGL_lose_context");
    if (!extension) throw new Error("Cannot force context loss");
    await new Promise<void>((resolve) => {
      canvas.addEventListener("webglcontextlost", () => resolve(), {
        once: true,
      });
      extension.loseContext();
    });
    return extension;
  });
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  await expect(stage).toHaveAttribute("data-preview-ready");
  expect(await blue()).toBe(true);
  await typeFrame(page, 21, 30);
  await expect(stage).toHaveAttribute("data-preview-ready");
  expect(await blue()).toBe(true);
  await loss.evaluate((extension) => extension.restoreContext());
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(page.locator(".edit-pipeline")).toHaveAttribute(
    "data-frame",
    "21",
  );
  await expect(above).toBeVisible();
  expect(await blue()).toBe(true);

  // Without the title the cutout moves from the canvas above the page to the one below it.
  const name = (await readTimeline(request, created.id)).clips.find(
    (clip) => clip.id === "name",
  )!;
  const { x, y } = await timelinePick(page, name);
  await page.mouse.click(x, y);
  await expect(page.locator('[data-clip-outline="name"]')).toBeVisible();
  await page.keyboard.press("KeyX");
  await expect
    .poll(async () =>
      (await readTimeline(request, created.id)).clips.some(
        (clip) => clip.id === "name",
      ),
    )
    .toBe(false);
  await expect(stage).toHaveAttribute("data-preview-ready");
  expect(await blue()).toBe(true);

  await page.keyboard.press("Control+z");
  await expect
    .poll(async () =>
      (await readTimeline(request, created.id)).clips.some(
        (clip) => clip.id === "name",
      ),
    )
    .toBe(true);
  await expect(stage).toHaveAttribute("data-preview-ready");
  expect(await blue()).toBe(true);
});

test("a ripple delete keeps the new footage visible while the old preview is retained", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    () => `
      <video id="v0" src="a.mp4" muted data-start="0" data-duration="1" data-track-index="0" style="${fill}"></video>
      <video id="v1" src="a.mp4" muted data-start="1" data-duration="2" data-media-start="2" data-track-index="0" style="${fill}"></video>
    `,
    '<script src="gsap.min.js"></script>',
    90,
  );
  const root = join(created.path, "index.html");
  await writeFile(
    root,
    (await readFile(root, "utf8")).replace(
      "</body>",
      "<script>window.__timelines=window.__timelines||{};window.__timelines.main=gsap.timeline({paused:true});</script></body>",
    ),
  );
  await copyFile(
    "node_modules/gsap/dist/gsap.min.js",
    join(created.path, "gsap.min.js"),
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await pictures(page, created, 30, [15], true, true);

  // The confirmed document still has v0 after the new footage plan has dropped it.
  const candidate = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/isolated-preview?*", async (route) => {
    candidate.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    const deleted = page.locator('[data-clip="v0"]');
    await deleted.click();
    await typeFrame(page, 15, 30);
    const plan = page.waitForResponse(async (response) => {
      if (
        !new URL(response.url()).pathname.endsWith("/pipeline") ||
        !response.ok()
      )
        return false;
      const { plan } = PipelineResponseSchema.parse(await response.json());
      return "drawable" in plan && !Object.hasOwn(plan.drawable, "v0");
    });
    await page.keyboard.press("Delete");
    await expect(deleted).toHaveCount(0);
    await candidate.promise;
    await plan;
    await expect(page.locator(".edit-frame[data-live]")).not.toHaveAttribute(
      "data-seek-pending",
    );
    const shown = await settledShot(page);
    const [picture] = await compare(page, [shown], [shown]);
    expect(picture?.numbers[0]).toBe(75);
  } finally {
    release.resolve();
  }
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
});

test("a failed footage read after a ripple delete never uncovers the deleted frame", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) => `
    <video id="v0" src="a.mp4" muted data-start="0" data-duration="1" data-track-index="0" style="${fill}"></video>
    <video id="v1" src="a.mp4" muted data-start="1" data-duration="2" data-media-start="${seconds(47)}" data-track-index="0" style="${fill}"></video>
    <div id="title" data-start="0" data-duration="3" data-track-index="1" style="position:absolute;top:25%;width:40%;height:40%;background:purple">Title</div>`,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  const [withTitle] = await pictures(page, created, 30, [45, 15], true, true);
  const stage = page.locator(".edit-stage");
  const shown = async () => {
    const shot = (await page.locator(".edit-picture").screenshot()).toString(
      "base64",
    );
    return (await compare(page, [shot], [shot]))[0]!.numbers[0];
  };
  await page.locator('[data-clip="v0"]').click();
  await typeFrame(page, 15, 30);
  await expect.poll(shown).toBe(15);
  const fail = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/isolated-preview?*", async (route) => {
    await release.promise;
    await route.continue();
  });
  await page.route("**/pipeline?*", async (route) => {
    await fail.promise;
    await route.abort();
  });
  try {
    await page.keyboard.press("Delete");
    await expect.poll(shown).toBe(62);
    fail.resolve();
    await expect(stage).toHaveAttribute("data-pipeline", "off");
    await expect(page.locator("iframe[data-live]")).not.toHaveAttribute(
      "data-seek-pending",
    );
    expect(await shown()).toBe(62);
    await page.keyboard.press("Space");
    await expect(
      page.getByRole("button", { name: "Play", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(350);
    const held = (await page.locator(".edit-picture").screenshot()).toString(
      "base64",
    );
    await expectSamePictures(page, [withTitle!], [held], [62]);
    await page.keyboard.press("Space");
  } finally {
    fail.resolve();
    release.resolve();
  }
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect(page.locator(".edit-pipeline")).toBeHidden();
  expect(await shown()).toBe(62);
  await typeFrame(page, 16, 30);
  await expect.poll(shown).toBe(63);
});

test("a clip the pipeline cannot draw plays in HyperFrames on top while the pipeline draws the rest", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const fps = { num: 30, den: 1 };
  // `over` has a class of its own, so HyperFrames draws it, a.mp4 from its frame 90, over v0.
  const created = await project(request, fps, (seconds) =>
    [
      `<video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
      `<video id="over" class="tinted" src="a.mp4" muted data-start="${seconds(30)}" data-duration="${seconds(30)}" data-media-start="3" data-track-index="1" style="${fill}"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await parity(browser, created, 30, [10, 30, 40, 59, 60, 70]);
});

test("Play after a cut never waits for footage on a track that is off, which shows once the track is on", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) => `
      <video id="shown" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-track-index="0" style="${fill}"></video>
      <video id="off" src="off.mp4" muted data-start="0" data-duration="${seconds(60)}" data-media-start="1" data-track-index="1" style="${fill}"></video>
      <video id="tinted" class="tinted" src="off.mp4" muted data-start="${seconds(60)}" data-duration="${seconds(50)}" data-media-start="3" data-track-index="1" style="${fill}"></video>`,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await numbered(join(created.path, "off.mp4"), "30");
  await edit(request, created, [
    { type: "setTrack", index: 1, enabled: false },
  ]);

  const release = Promise.withResolvers<void>();
  await page.route("**/api/isolated/**/off.mp4*", async (route) => {
    await release.promise;
    await route.continue();
  });
  try {
    await pictures(page, created, 30, [20], true);
    const play = page.getByRole("button", { name: "Play", exact: true });
    const clock = page.getByRole("button", { name: /^Current time/ });
    for (const _ of [1, 2]) {
      await typeFrame(page, 20, 30);
      await page.keyboard.press("q");
      await expect(clock).toHaveText("00:00:00:00");
      await page.keyboard.press("Space");
      await expect(play).toHaveAttribute("aria-pressed", "true");
      await expect(clock).toHaveText(/^00:00:01:/, { timeout: 4_000 });
      await page.keyboard.press("Space");
      await expect(play).toHaveAttribute("aria-pressed", "false");
    }
  } finally {
    release.resolve();
  }

  await page.locator(".tl-head", { hasText: "V2" }).hover();
  await page.getByRole("button", { name: "Enable V2", exact: true }).click();
  // Each Q took 20 frames off the start: `off` plays from its frame 70 and `tinted` from 90 at 20.
  for (const [frame, number] of [
    [10, 80],
    [30, 100],
  ] as const) {
    await typeFrame(page, frame, 30);
    await expect
      .poll(async () => {
        const shot = await settledShot(page);
        return (await compare(page, [shot], [shot]))[0]?.numbers[0];
      })
      .toBe(number);
  }
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
});

test("an older drawable plan cannot turn the footage pipeline back on", async ({
  page,
  request,
}, info) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      `<video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-track-index="0" style="${fill}"></video>`,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  const base = `/api/cutroom/projects/${created.id}`;
  const old = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  await page.route(
    (url) => url.pathname === `${base}/pipeline`,
    async (route) => {
      if (!first) return route.continue();
      first = false;
      try {
        const response = await route.fetch();
        const { plan } = PipelineResponseSchema.parse(await response.json());
        expect("drawable" in plan && Object.keys(plan.drawable)).toEqual([
          "v0",
        ]);
        old.resolve();
        await release.promise;
        await route.fulfill({ response });
      } catch (error) {
        old.reject(error);
        throw error;
      }
    },
  );
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  try {
    await page.goto(`/#project/${created.id}`);
    await old.promise;
    const refused = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("[pipeline] off:"),
    });
    const source = SourceSchema.parse(
      await (await request.get(`${base}/source`)).json(),
    );
    const saved = await request.put(`${base}/source`, {
      data: {
        path: "index.html",
        expectedVersion: source.version,
        content: source.content.replace(
          "</body>",
          '<script>document.getElementById("v0").style.opacity = "0";</script></body>',
        ),
      },
    });
    expect(saved.ok(), await saved.text()).toBe(true);
    await refused;
    const stage = page.locator(".edit-stage");
    const picture = page.locator(".edit-picture");
    const preview = page.frameLocator("iframe[data-live]");
    await expect(stage).toHaveAttribute("data-pipeline", "off");
    await expect(preview.locator("#v0")).toHaveCSS("opacity", "0");
    await expect(stage).toHaveAttribute("data-preview-ready");
    const expected = await picture.screenshot();
    const reply = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `${base}/pipeline`,
    );
    release.resolve();
    await (await reply).finished();
    for (const frame of [10, 20, 30]) {
      await typeFrame(page, frame, 30);
      await expect(stage).toHaveAttribute("data-preview-ready");
    }
    const actual = await picture.screenshot({
      path: info.outputPath("after-late-plan.png"),
    });
    const [result] = await compare(
      page,
      [expected.toString("base64")],
      [actual.toString("base64")],
    );
    expect(result?.difference).toBe(0);
    await expect(stage).toHaveAttribute("data-pipeline", "off");
  } finally {
    release.resolve();
  }
});

test("the footage pipeline draws phone and camera footage as HyperFrames does: turned portrait, Android's full-range colour and open GOPs", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const fps = { num: 30, den: 1 };
  const fit = `${fill};object-fit:contain`;
  const created = await project(request, fps, (seconds) =>
    [
      `<video id="v0" src="phone.mp4" muted data-start="0" data-duration="${seconds(30)}" data-media-start="0" data-track-index="0" style="${fit}"></video>`,
      `<video id="v1" src="android.mp4" muted data-start="${seconds(30)}" data-duration="${seconds(30)}" data-media-start="${seconds(47)}" data-track-index="0" style="${fit}"></video>`,
      `<video id="v2" src="camera.mov" muted data-start="${seconds(60)}" data-duration="${seconds(50)}" data-media-start="${seconds(28)}" data-track-index="0" style="${fit}"></video>`,
    ].join("\n"),
  );
  // A phone stores its picture landscape and turns it with the track's matrix.
  const stored = join(created.path, "stored.mp4");
  await numbered(stored, "30");
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-y", "-display_rotation:v:0", "90", "-i", stored],
    ...["-c", "copy", join(created.path, "phone.mp4")],
  ]);
  // Full-range BT.601 with EBU primaries in a colr box, which Chrome converts to the screen's gamut.
  await numbered(
    join(created.path, "android.mp4"),
    "30",
    undefined,
    "scale=out_range=full,format=yuvj420p,setparams=range=pc:color_primaries=bt470bg:color_trc=smpte170m:colorspace=bt470bg",
  );
  // An open GOP: the frames shown just before each keyframe refer to the GOP before it, so
  // decoding from their own keyframe never puts them out.
  await numbered(join(created.path, "camera.mov"), "30", undefined, undefined, [
    ...["-g", "30", "-bf", "3", "-x264-params", "open-gop=1:b-pyramid=none"],
  ]);
  await parity(browser, created, 30, [0, 29, 30, 59, 100]);
  // A seeking <video> shows the keyframe after those frames, so HyperFrames is no reference
  // there; the pipeline shows the frames the file's timestamps name, as the export does.
  const context = await browser.newContext({
    viewport: { width: 1720, height: 1050 },
  });
  try {
    const page = await context.newPage();
    const shots = await pictures(page, created, 30, [60, 61, 90, 91], true);
    const results = await compare(page, shots, shots);
    expect(results.map(({ numbers }) => numbers[1])).toEqual([28, 29, 58, 59]);
  } finally {
    await context.close();
  }
});

test("jumping to a prepared cut within a GOP does not decode its opening again", async ({
  page,
  request,
}) => {
  const created = await project(request, { num: 30, den: 1 }, () =>
    [
      `<video id="first" src="camera.mp4" muted data-start="0" data-duration="1" data-track-index="0" style="${fill}"></video>`,
      `<video id="later" src="camera.mp4" muted data-start="1" data-duration="1" data-media-start="2" data-track-index="0" style="${fill}"></video>`,
    ].join("\n"),
  );
  await numbered(join(created.path, "camera.mp4"), "30", undefined, undefined, [
    "-g",
    "90",
    "-sc_threshold",
    "0",
    "-bf",
    "0",
  ]);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    window.VideoDecoder = class extends VideoDecoder {
      constructor(init: VideoDecoderInit) {
        super({
          ...init,
          output(frame) {
            if (frame.timestamp === 2_000_000) performance.mark("opening");
            init.output(frame);
          },
        });
      }
    };
  });
  await page.goto(`/#project/${created.id}`);
  const exact = page.locator('.edit-pipeline[data-standin="false"]');
  await expect(exact).toHaveAttribute("data-frame", "0");
  const openings = () =>
    page.evaluate(() => performance.getEntriesByName("opening").length);
  await expect.poll(openings).toBe(1);
  const shots = [];
  for (const frame of [30, 31]) {
    await typeFrame(page, frame, 30);
    await expect(exact).toHaveAttribute("data-frame", String(frame));
    shots.push(await settledShot(page));
  }
  const results = await compare(page, shots, shots);
  expect(results.map(({ numbers }) => numbers[1])).toEqual([60, 61]);
  expect(await openings()).toBe(1);
});

test("playing across close cuts in one long GOP has each clip ready before its cut", async ({
  page,
  request,
}) => {
  const cuts = [
    { at: 30, from: 1.5 },
    { at: 54, from: 3 },
    { at: 78, from: 4.2 },
  ];
  const created = await project(request, { num: 30, den: 1 }, (seconds) =>
    [{ at: 0, from: 0 }, ...cuts]
      .map(
        ({ at, from }) =>
          `<video id="at-${at}" src="camera.mp4" muted data-start="${seconds(at)}" data-duration="${seconds(at ? 24 : 30)}" data-media-start="${from}" data-track-index="0" style="${fill}"></video>`,
      )
      .join("\n"),
  );
  await numbered(join(created.path, "camera.mp4"), "30", undefined, undefined, [
    ...["-g", "150", "-sc_threshold", "0", "-bf", "0"],
  ]);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const decoded: { time: number; shown: number }[] = [];
    Object.assign(window, { decoded });
    window.VideoDecoder = class extends VideoDecoder {
      constructor(init: VideoDecoderInit) {
        super({
          ...init,
          output(frame) {
            decoded.push({
              time: frame.timestamp / 1e6,
              shown: Number(
                document.querySelector<HTMLElement>(".edit-pipeline")?.dataset
                  .frame ?? 0,
              ),
            });
            init.output(frame);
          },
        });
      }
    };
  });
  await page.goto(`/#project/${created.id}`);
  const pipeline = page.locator(".edit-pipeline");
  await expect(pipeline).toHaveAttribute("data-frame", "0");
  await page.keyboard.press("Space");
  await expect
    .poll(async () => Number(await pipeline.getAttribute("data-frame")))
    .toBeGreaterThan(85);
  const decoded = await page.evaluate(
    () =>
      (window as unknown as { decoded: { time: number; shown: number }[] })
        .decoded,
  );
  for (const { at, from } of cuts)
    expect(
      decoded.find(({ time }) => Math.abs(time - from) < 0.001)!.shown,
      `the clip at frame ${at}`,
    ).toBeLessThan(at);
  // One decoder plays across the cuts. At rest, the other prepared the first from the keyframe.
  expect(decoded.filter(({ time }) => time === 0).length).toBeLessThanOrEqual(
    2,
  );
});

test("a paused seek shows the leading picture of an open GOP after preparing a later cut", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const created = await project(request, { num: 30, den: 1 }, (seconds) =>
    [
      `<video id="first" src="camera.mp4" muted data-start="0" data-duration="${seconds(60)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
      `<video id="later" src="camera.mp4" muted data-start="${seconds(60)}" data-duration="${seconds(18)}" data-media-start="${seconds(100)}" data-track-index="0" style="${fill}"></video>`,
    ].join("\n"),
  );
  await numbered(
    join(created.path, "camera.mp4"),
    "30",
    "1920x1080",
    undefined,
    [
      "-threads",
      "6",
      "-preset",
      "ultrafast",
      "-g",
      "30",
      "-sc_threshold",
      "0",
      "-bf",
      "3",
      "-x264-params",
      "open-gop=1:b-pyramid=none:b-adapt=0",
    ],
  );
  // Source frame 29 decodes after keyframe 30, but needs a picture from the preceding GOP.
  // Frame 57 is the last packet before keyframe 60. Frame 59 needs preroll after that flush.
  const shots = await pictures(
    page,
    created,
    30,
    [65, 28, 29, 30, 29, 57, 59],
    true,
    true,
  );
  const results = await compare(page, shots, shots);
  expect(results.map(({ numbers }) => numbers[1])).toEqual([
    105, 28, 29, 30, 29, 57, 59,
  ]);
});

test("HDR named only in the bitstream stays with HyperFrames", async ({
  browser,
  request,
}) => {
  test.setTimeout(120_000);
  const fps = { num: 30, den: 1 };
  const created = await project(
    request,
    fps,
    (seconds) =>
      `<video id="v0" src="hdr.mp4" muted data-start="0" data-duration="${seconds(110)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
  );
  // x264 writes these tags into the stream's VUI only, so the file has no colr box.
  await numbered(
    join(created.path, "hdr.mp4"),
    "30",
    undefined,
    "format=yuv420p10le",
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-y", "-i", join(created.path, "hdr.mp4")],
    ...["-c:v", "libx264", "-preset", "veryfast", "-x264-params"],
    "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
    join(created.path, "pq.mp4"),
  ]);
  await rename(join(created.path, "pq.mp4"), join(created.path, "hdr.mp4"));
  const context = await browser.newContext({
    viewport: { width: 1720, height: 1050 },
  });
  try {
    const page = await context.newPage();
    const reasons: string[] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("[pipeline]")) reasons.push(message.text());
    });
    await page.addInitScript(() => {
      if (window === window.top)
        localStorage.setItem("cutroom.footagePipeline", "true");
    });
    await page.goto(`/#project/${created.id}`);
    const stage = page.locator(".edit-stage");
    await expect(stage).toHaveAttribute("data-preview-ready");
    await typeFrame(page, 20, 30);
    await expect
      .poll(() => reasons)
      .toContain(
        "[pipeline] HyperFrames draws a clip: v0 stays in HyperFrames because its source is HDR",
      );
    await expect(stage).toHaveAttribute("data-pipeline", "off");
    await expect(page.locator(".edit-pipeline")).toBeHidden();
  } finally {
    await context.close();
  }
});

test("the original benchmark markup draws graded cuts under two GSAP scene mounts, on the source frames export selects", async ({
  page,
  request,
}, info) => {
  test.setTimeout(180_000);
  const frameCount = 12;
  const created = await project(
    request,
    { num: 60, den: 1 },
    (seconds) => `
    <video class="clip" id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(6)}" data-track-index="0" data-color-grading='{"adjust":{"contrast":0.08}}' style="${fill}"></video>
    <video class="clip" id="v1" src="a.mp4" muted data-start="${seconds(6)}" data-duration="${seconds(6)}" data-media-start="1" data-track-index="0" data-color-grading='{"adjust":{"contrast":0.08}}' style="${fill};scale:1.02"></video>
    <div id="title" class="clip title" data-start="0" data-duration="${seconds(frameCount)}" data-track-index="1">Title</div>
    ${[1, 7].map((start, index) => `<div id="s${index}" class="clip scene" data-composition-id="scene" data-composition-src="scene.html" data-start="${seconds(start)}" data-duration="${seconds(4)}" data-track-index="2" data-width="${WIDTH}" data-height="${HEIGHT}"></div>`).join("")}
  `,
    `<script src="gsap.min.js"></script><style>.title{position:absolute;bottom:42px;left:24px;background:#142137;color:white;padding:8px}.scene{position:absolute;inset:0}</style>`,
    frameCount,
  );
  const root = join(created.path, "index.html");
  const html = (await readFile(root, "utf8")).replace(
    "</body>",
    "<script>window.__timelines=window.__timelines||{};window.__timelines.main=gsap.timeline({paused:true});</script></body>",
  );
  await writeFile(root, html);
  await copyFile(
    "node_modules/gsap/dist/gsap.min.js",
    join(created.path, "gsap.min.js"),
  );
  await writeFile(
    join(created.path, "scene.html"),
    `<template><main data-composition-id="scene" data-duration="0.066667" data-width="${WIDTH}" data-height="${HEIGHT}"><div id="card" style="position:absolute;right:30px;top:130px;width:120px;height:90px;background:#2985c9">Scene</div></main><script>{const tl=gsap.timeline({paused:true});tl.fromTo("#card",{x:30,opacity:0},{x:0,opacity:1,duration:0.04},0);window.__timelines.scene=tl;}</script></template>`,
  );
  // A matrix-only H.264 tag can live in the bitstream without an MP4 colr box.
  await numbered(
    join(created.path, "a.mp4"),
    "60",
    undefined,
    "format=yuv420p",
    [
      "-g",
      "15",
      "-bsf:v",
      "h264_metadata=colour_primaries=2:transfer_characteristics=2:matrix_coefficients=1",
    ],
  );
  const frames = Array.from({ length: frameCount }, (_, frame) => frame);
  const actual = await pictures(page, created, 60, frames, true, true);

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 90_000 });
  const output = info.outputPath("pictures");
  await mkdir(output, { recursive: true });
  const path = join(output, "export.mp4");
  await writeFile(
    path,
    await (await request.get(`/api/render/${jobId}/download`)).body(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-i",
    path,
    "-vf",
    "setparams=color_trc=iec61966-2-1",
    join(output, "frame-%03d.png"),
  ]);
  const names = (await readdir(output))
    .filter((name) => name.endsWith(".png"))
    .sort();
  expect(names).toHaveLength(frameCount);
  const expected = await Promise.all(
    names.map(async (name) =>
      (await readFile(join(output, name))).toString("base64"),
    ),
  );
  const result = await compare(page, expected, actual);
  for (const [index, picture] of result.entries()) {
    // This includes the edges of the scaled shot and animated overlays after
    // 4:2:0 encoding. Keep the tighter colour-only bound on the swatch test.
    expect(
      picture.difference,
      `frame ${index} mean RGB difference`,
    ).toBeLessThan(3.6);
    expect(
      Math.max(...picture.bias),
      `frame ${index} channel bias`,
    ).toBeLessThan(2.4);
  }
  expect(result.map(({ numbers }) => numbers[0])).toEqual([
    0, 1, 2, 3, 4, 5, 60, 61, 62, 63, 64, 65,
  ]);
  expect(result.map(({ numbers }) => numbers[1])).toEqual(
    result.map(({ numbers }) => numbers[0]),
  );

  // Both mounts have had time to reach their full opacity at their fourth frame.
  const colours = await page.evaluate(
    async (frames) => {
      const canvas = new OffscreenCanvas(640, 360);
      const context = canvas.getContext("2d")!;
      return Promise.all(
        frames.map(async (frame) => {
          const bytes = Uint8Array.from(atob(frame), (value) =>
            value.charCodeAt(0),
          );
          const bitmap = await createImageBitmap(new Blob([bytes]));
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          bitmap.close();
          return [...context.getImageData(550, 200, 1, 1).data].slice(0, 3);
        }),
      );
    },
    [actual[4]!, actual[10]!],
  );
  expect(colours).toEqual([
    [41, 133, 201],
    [41, 133, 201],
  ]);
});

test("a 4K60 source over HD footage draws the same frames before and after its editing proxy is made", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const created = await project(
    request,
    { num: 60, den: 1 },
    (seconds) => `
    <video id="hd" src="a.mp4" muted data-start="0" data-duration="${seconds(80)}" data-track-index="0" style="${fill}"></video>
    <video id="uhd" src="large.mp4" muted data-start="${seconds(30)}" data-duration="${seconds(60)}" data-media-start="1" data-track-index="1" style="${fill}"></video>`,
  );
  await Promise.all([
    numbered(join(created.path, "a.mp4"), "60"),
    numbered(join(created.path, "large.mp4"), "60", "3840x2160", undefined, [
      "-preset",
      "ultrafast",
      "-threads",
      "6",
      "-t",
      "2",
    ]),
  ]);
  const response = await request.get(
    `/api/cutroom/projects/${created.id}/pipeline`,
  );
  const { plan } = PipelineResponseSchema.parse(await response.json());
  expect(plan).toMatchObject({
    drawable: { hd: "fill" },
    hyperframes: {
      uhd: expect.stringContaining("above the pipeline's 1080p limit"),
    },
  });
  const shots = await pictures(page, created, 60, [24, 31, 82, 26], true, true);
  await expect
    .poll(
      async () =>
        PipelineResponseSchema.parse(
          await (
            await request.get(`/api/cutroom/projects/${created.id}/pipeline`)
          ).json(),
        ).plan,
      { timeout: 60_000 },
    )
    .toMatchObject({
      drawable: { hd: "fill", uhd: "fill" },
      hyperframes: {},
    });
  shots.push(
    ...(await pictures(page, created, 60, [24, 31, 82, 26], true, true)),
  );
  const result = await compare(page, shots, shots);
  expect(result.map(({ numbers }) => numbers[1])).toEqual([
    24, 61, 112, 26, 24, 61, 112, 26,
  ]);
});

test("stopping on an enlarged 4K clip draws the detail its editing proxy lost", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  // Lines one source pixel wide average to grey in a 1080p proxy.
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      `<video id="lines" src="lines.mp4" muted data-start="0" data-duration="${seconds(60)}" data-track-index="0" style="${fill}"></video>`,
  );
  await edit(request, created, [
    { type: "setClip", clipId: "lines", scaleX: 8, scaleY: 8 },
  ]);
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "color=black:s=3840x2160:r=30:d=2,format=gray,geq=lum='255*mod(X\\,2)',format=yuv420p",
    ...["-c:v", "libx264", "-preset", "ultrafast", "-qp", "10"],
    ...["-threads", "4", "-g", "15", join(created.path, "lines.mp4")],
  ]);
  const proxy = `/api/cutroom/projects/${created.id}/media/proxy?path=lines.mp4`;
  await expect
    .poll(async () => (await request.get(proxy)).status(), { timeout: 60_000 })
    .toBe(200);
  const spread = async () => {
    const { data, info } = await sharp(
      await capture(page.locator(".edit-picture")),
    )
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const row = data.subarray(
      info.width * (info.height >> 1),
      info.width * ((info.height >> 1) + 1),
    );
    return Math.max(...row) - Math.min(...row);
  };
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${created.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  await typeFrame(page, 20, 30);
  await expect(
    page.locator('.edit-pipeline[data-standin="false"]'),
  ).toHaveAttribute("data-frame", "20");
  await expect.poll(spread, { timeout: 20_000 }).toBeGreaterThan(100);
});

for (const { name, file, encoder } of [
  {
    name: "HEVC",
    file: "large.mkv",
    encoder: [
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-x265-params",
      "pools=2:frame-threads=2:log-level=error",
    ],
  },
  {
    name: "ProRes",
    file: "large.mov",
    encoder: [
      "-c:v",
      "prores_ks",
      "-profile:v",
      "2",
      "-pix_fmt",
      "yuv422p10le",
      "-threads",
      "4",
    ],
  },
]) {
  test(`a 4K ${name} source draws through its finished 1080p editing proxy`, async ({
    browser,
    request,
  }) => {
    test.setTimeout(120_000);
    const created = await project(
      request,
      { num: 60, den: 1 },
      (seconds) =>
        `<video id="uhd" src="${file}" muted data-start="0" data-duration="${seconds(30)}" data-track-index="0" style="${fill}"></video>`,
    );
    await numbered(join(created.path, file), "60", "3840x2160", undefined, [
      ...encoder,
      "-t",
      "0.75",
    ]);
    const projectUrl = `/api/cutroom/projects/${created.id}`;
    const { plan } = PipelineResponseSchema.parse(
      await (await request.get(`${projectUrl}/pipeline`)).json(),
    );
    expect(plan).toMatchObject({ drawable: { uhd: "fill" } });
    await expect
      .poll(
        async () =>
          (
            await request.get(`${projectUrl}/media/proxy?path=${file}`, {
              headers: { range: "bytes=0-0" },
            })
          ).status(),
        { timeout: 60_000 },
      )
      .toBe(206);
    const frames = [0, 15, 29];
    const results = await parity(browser, created, 60, frames, true);
    expect(results.map(({ numbers }) => numbers[1])).toEqual(frames);
  });
}

test("a title under footage switches only the intersecting range to HyperFrames", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) => `
    <div class="clip" id="under" data-start="${seconds(15)}" data-duration="${seconds(6)}" data-track-index="0" style="position:absolute;inset:0;background:#369">Behind the video</div>
    <video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(90)}" data-track-index="1" style="${fill};opacity:0.8"></video>`,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  for (const [frame, mode] of [
    [14, "on"],
    [15, "off"],
    [20, "off"],
    [21, "on"],
  ] as const) {
    await typeFrame(page, frame, 30);
    await expect(stage).toHaveAttribute("data-pipeline", mode);
    await expect(stage).toHaveAttribute("data-preview-ready");
    const shot = await settledShot(page);
    const [result] = await compare(page, [shot], [shot]);
    expect(result!.numbers[1]).toBe(frame);
  }
});

test("playback keeps following the preview's clock after a clip holds it to load", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      [
        `<video id="picture" src="a.mp4" muted data-start="0" data-duration="${seconds(150)}" data-track-index="0" style="${fill}"></video>`,
        `<audio id="sound" src="tone.wav" data-start="0" data-duration="${seconds(150)}" data-track-index="1"></audio>`,
      ].join("\n"),
    "",
    150,
  );
  await numbered(join(created.path, "a.mp4"), "30/1");
  await promisify(execFile)("ffmpeg", [
    ...[
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=5",
    ],
    join(created.path, "tone.wav"),
  ]);
  await page.goto(`/#project/${created.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  type Post = { at: number; clock: boolean; buffering?: boolean };
  // What the live preview posts while it plays: its clock, and whether it holds for loading.
  await page.evaluate(() => {
    const posts: Post[] = [];
    Object.assign(window, { posts });
    addEventListener("message", ({ source, data }) => {
      if (
        source !==
        document.querySelector<HTMLIFrameElement>("iframe[data-live]")
          ?.contentWindow
      )
        return;
      if (data?.type === "clock")
        posts.push({ at: performance.now(), clock: true });
      else if (data?.source === "hf-preview" && data.type === "state")
        posts.push({
          at: performance.now(),
          clock: false,
          buffering: data.buffering,
        });
    });
  });
  const posts = () =>
    page.evaluate(() => (window as unknown as { posts: Post[] }).posts);
  await page.keyboard.press("Space");
  await expect
    .poll(async () => (await posts()).filter((post) => post.clock).length)
    .toBeGreaterThan(5);
  // The sound reports too little data ahead, as one still loading does, so the runtime holds.
  const sound = page.frameLocator("iframe[data-live]").locator("#sound");
  await sound.evaluate((element) =>
    Object.defineProperty(element, "readyState", {
      configurable: true,
      get: () => HTMLMediaElement.HAVE_METADATA,
    }),
  );
  await expect
    .poll(async () => (await posts()).some((post) => post.buffering))
    .toBe(true);
  await sound.evaluate(
    (element) => delete (element as { readyState?: number }).readyState,
  );
  await expect
    .poll(
      async () => (await posts()).findLast((post) => !post.clock)?.buffering,
    )
    .toBe(false);
  const resumed = await page.evaluate(() => performance.now());
  await page.waitForTimeout(1000);
  const after = (await posts()).filter(
    (post) => post.clock && post.at > resumed,
  );
  // The clock posts once a display frame: at least 20 in a second, even on a slow runner.
  expect(after.length).toBeGreaterThan(20);

  // Played to the end, the preview goes quiet: nothing posts once a display frame while idle.
  await expect(
    page.getByRole("button", { name: "Current time. Click to type a time." }),
  ).toHaveText(/^00:00:\s*04:\s*29$/, { timeout: 10_000 });
  await page.waitForTimeout(1000);
  const idle = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let count = 0;
        const tally = ({ data }: MessageEvent) => {
          if (
            data?.source === "cutroom-preview" &&
            (data.type === "levels" || data.type === "clock")
          )
            count += 1;
        };
        addEventListener("message", tally);
        setTimeout(() => {
          removeEventListener("message", tally);
          resolve(count);
        }, 2000);
      }),
  );
  expect(idle).toBe(0);
});

test("Play waiting for sound keeps playing when the footage pipeline hands a video back to HyperFrames", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      [
        `<video id="first" src="a.mp4" muted data-start="0" data-duration="${seconds(75)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
        `<video id="second" src="b.mp4" muted data-start="${seconds(75)}" data-duration="${seconds(150)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
        `<audio id="sound" src="tone.wav" data-start="0" data-duration="${seconds(225)}" data-track-index="1"></audio>`,
      ].join("\n"),
    "",
    225,
  );
  await numbered(join(created.path, "a.mp4"), "30/1");
  await numbered(join(created.path, "b.mp4"), "30/1");
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i"],
    "sine=frequency=440:duration=8",
    join(created.path, "tone.wav"),
  ]);
  // The second video cannot be read until the test says so, and then it is still being prepared.
  const unreadable = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/media/source?path=b.mp4", async (route) => {
    reads++;
    await unreadable.promise;
    await route.fulfill({ status: 503, body: "unavailable" });
  });
  await page.route("**/media/proxy?path=b.mp4", (route) =>
    route.fulfill({ status: 202, body: "" }),
  );
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await typeFrame(page, 100, 30);
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(stage).toHaveAttribute("data-pipeline", "on");

  const preview = page.frameLocator("iframe[data-live]");
  const sound = preview.locator("#sound");
  // The sound reports too little data ahead, as one still loading does, so Play waits for it.
  await sound.evaluate((element) =>
    Object.defineProperty(element, "readyState", {
      configurable: true,
      get: () => HTMLMediaElement.HAVE_METADATA,
    }),
  );
  const running = () =>
    sound.evaluate(() => {
      const frame: Window & { __player?: { isPlaying(): boolean } } = window;
      return frame.__player?.isPlaying() ?? false;
    });
  await page.keyboard.press("Space");
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect.poll(running).toBe(false);

  // The read fails while Play waits: the pipeline hands the second video back to HyperFrames.
  unreadable.resolve();
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  await sound.evaluate(
    (element) => delete (element as { readyState?: number }).readyState,
  );

  const timecode = page.getByRole("button", {
    name: "Current time. Click to type a time.",
  });
  await expect(timecode).not.toHaveText(/^00:00:\s*03:\s*10$/);
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  // HyperFrames now draws the second video itself, playing along from where the playhead is.
  const second = preview.locator("#second");
  const playhead = () =>
    second.evaluate((video: HTMLVideoElement) => {
      const frame: Window & { __player?: { getTime(): number } } = window;
      return {
        runtime: frame.__player?.getTime() ?? -1,
        media: video.currentTime,
        paused: video.paused,
      };
    });
  await expect
    .poll(async () => (await playhead()).runtime)
    .toBeGreaterThan(100 / 30 + 0.5);
  const { runtime, media } = await playhead();
  expect(Math.abs(media - (runtime - 2.5))).toBeLessThan(0.25);
  // It can pause for a moment while the runtime brings it back in step.
  await expect.poll(async () => (await playhead()).paused).toBe(false);
});

test("a picture still decoding for the opening playhead never covers a later jump", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) =>
      `<video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(150)}" data-media-start="0" data-track-index="0" style="${fill}"></video>`,
    "",
    150,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  // The footage reads stay held until the preview already shows the jump.
  const reads = Promise.withResolvers<void>();
  let held = 0;
  await page.route("**/media/source?path=a.mp4", async (route) => {
    held++;
    await reads.promise;
    await route.continue();
  });
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${created.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect.poll(() => held).toBeGreaterThan(0);
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  const drawn: number[] = [];
  await page.exposeFunction("pipelineDrew", (frame: number) =>
    drawn.push(frame),
  );
  await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(".edit-pipeline")!;
    new MutationObserver(() =>
      (
        window as unknown as { pipelineDrew: (frame: number) => void }
      ).pipelineDrew(Number(canvas.dataset.frame)),
    ).observe(canvas, { attributes: true, attributeFilter: ["data-frame"] });
  });
  const shown = async () => {
    const shot = (await page.locator(".edit-picture").screenshot()).toString(
      "base64",
    );
    return (await compare(page, [shot], [shot]))[0]!.numbers[0];
  };
  await typeFrame(page, 100, 30);
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect.poll(shown).toBe(100);
  reads.resolve();
  await expect(
    page.locator('.edit-pipeline[data-standin="false"]'),
  ).toHaveAttribute("data-frame", "100");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  expect(new Set(drawn)).toEqual(new Set([100]));
  expect(await shown()).toBe(100);
});

test("a seek just before HyperFrames takes over never waits for footage the pipeline draws", async ({
  page,
  request,
}) => {
  // HyperFrames draws `over`, and the whole picture once the title plays beneath v0 at frame 80.
  const created = await project(
    request,
    { num: 30, den: 1 },
    (seconds) => `
    <div class="clip" id="under" data-start="${seconds(80)}" data-duration="${seconds(10)}" data-track-index="0" style="position:absolute;inset:0;background:#369">Behind the video</div>
    <video id="v0" src="a.mp4" muted data-start="0" data-duration="${seconds(110)}" data-track-index="1" style="${fill};opacity:0.8"></video>
    <video id="over" class="tinted" src="a.mp4" muted data-start="${seconds(50)}" data-duration="${seconds(25)}" data-media-start="1" data-track-index="2" style="${fill}"></video>`,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  // v0's own file loads before the page has to draw it. Keep `over` seeking until it has.
  await page.addInitScript(() => {
    if (window === window.top) return;
    const native = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      "seeking",
    )!;
    const loaded = () =>
      !!document.querySelector<HTMLVideoElement>("#v0")?.videoWidth;
    Object.defineProperty(HTMLMediaElement.prototype, "seeking", {
      ...native,
      get(this: HTMLMediaElement) {
        return native.get!.call(this) || (this.id === "over" && !loaded());
      },
    });
    document.addEventListener(
      "loadedmetadata",
      ({ target }) => {
        if (target instanceof HTMLVideoElement && target.id === "v0")
          document.querySelector("#over")!.dispatchEvent(new Event("seeked"));
      },
      true,
    );
  });
  await page.goto(`/#project/${created.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await typeFrame(page, 65, 30);
  await expect(page.locator(".edit-frame")).not.toHaveAttribute(
    "data-seek-pending",
    { timeout: 3_000 },
  );
  const shot = await settledShot(page);
  const [result] = await compare(page, [shot], [shot]);
  expect(result!.numbers[1]).toBe(45);
});

test("the footage pipeline blends footage as HyperFrames does: faded, turned, cropped, dissolving and graded", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="a" src="a.mp4" muted data-start="0" data-duration="4" data-track-index="0" style="${fill}"></video>
${[0, 1, 2, 3]
  .map(
    (start) =>
      `<video id="over${start}" src="b.mp4" muted data-start="${start}" data-duration="1" data-media-start="${start}" data-track-index="1" style="${fill}"></video>`,
  )
  .join("\n")}`,
    "",
    120,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i"],
    `gradients=s=${WIDTH}x${HEIGHT}:r=30:d=5:c0=black:c1=0xff7a20:c2=0x40c0ff:nb_colors=3:x0=0:y0=0:x1=${WIDTH}:y1=${HEIGHT}:speed=0.02`,
    ...["-vf", `drawbox=w=${WIDTH}:h=${BAND}:color=black:t=fill`],
    ...["-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "8"],
    join(created.path, "b.mp4"),
  ]);
  await edit(request, created, [
    { type: "setClip", clipId: "over0", style: { blend: "screen" } },
    {
      type: "setClip",
      clipId: "over1",
      style: { blend: "soft-light" },
      opacity: 0.6,
      scale: 0.6,
      rotation: 12,
      y: 60,
    },
    {
      type: "setClip",
      clipId: "over2",
      style: { blend: "add" },
      crop: { top: 60, right: 100, bottom: 0, left: 0 },
    },
    {
      type: "setClip",
      clipId: "over3",
      style: { blend: "lighten" },
      grade: {
        adjust: { saturation: -1 },
        details: { vignette: 0.8, vignetteMidpoint: 0.3 },
      },
    },
    {
      type: "setTransition",
      from: "over2",
      to: "over3",
      transition: { duration: 10 },
    },
  ]);
  await parity(browser, created, 30, [10, 40, 70, 88, 92, 110]);
});

test("a stalled decoder behind a scrub picture can recover after leaving a blur", async ({
  page,
  request,
}) => {
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="picture" src="a.mp4" muted data-start="0" data-duration="4" data-track-index="0" style="${fill}"></video>`,
    "",
    120,
  );
  await numbered(join(created.path, "a.mp4"), "30", "1280x720");
  await edit(request, created, [
    {
      type: "insert",
      track: 1,
      at: 30,
      clip: { kind: "adjustment", duration: 30, region: { effect: "blur" } },
    },
  ]);
  await expect
    .poll(async () =>
      (
        await request.get(
          `/api/cutroom/projects/${created.id}/media/scrub?path=a.mp4`,
        )
      ).status(),
    )
    .toBe(200);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    // Hold one full-size decoder at capacity. Leave the scrub decoder and the replacement free.
    let held: VideoDecoder | undefined;
    window.VideoDecoder = class extends VideoDecoder {
      full = false;
      override configure(config: VideoDecoderConfig) {
        this.full = config.codedWidth === 1280;
        super.configure(config);
      }
      override get decodeQueueSize(): number {
        if (
          this.full &&
          document.documentElement.hasAttribute("data-block-decoder")
        )
          held ??= this;
        return held === this ? 100 : super.decodeQueueSize;
      }
    };
  });
  const stage = page.locator(".edit-stage");
  const canvas = page.locator(".edit-pipeline");
  const scrub = page.waitForResponse(
    (r) => r.url().includes("/media/scrub?path=a.mp4") && r.ok(),
  );
  await page.goto(`/#project/${created.id}`);
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await (await scrub).finished();
  await typeFrame(page, 40, 30);
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  await page.evaluate(() =>
    document.documentElement.setAttribute("data-block-decoder", ""),
  );
  await typeFrame(page, 105, 30);
  await expect(canvas).toHaveAttribute("data-frame", "105");
  await expect(canvas).toHaveAttribute("data-standin", "true");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(canvas).toHaveAttribute("data-standin", "false", {
    timeout: 6000,
  });
  await expect(canvas).toHaveAttribute("data-frame", "105");
  const shot = await settledShot(page);
  const [picture] = await compare(page, [shot], [shot]);
  expect(picture?.numbers[0]).toBe(105);
});

test("the footage pipeline masks footage as HyperFrames does: soft, hard, faded, turned, cropped, blended and beneath a clip", async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000);
  const created = await project(
    request,
    { num: 30, den: 1 },
    () =>
      `<video id="a" src="a.mp4" muted data-start="0" data-duration="4" data-track-index="0" style="${fill}"></video>
${[0, 1, 2, 3]
  .map(
    (start) =>
      `<video id="over${start}" src="b.mp4" muted data-start="${start}" data-duration="1" data-media-start="${start}" data-track-index="1" style="${fill}"></video>`,
  )
  .join("\n")}
<video id="top" src="b.mp4" muted data-start="3" data-duration="1" data-track-index="2" style="${fill}"></video>`,
    "",
    120,
  );
  await numbered(join(created.path, "a.mp4"), "30");
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i"],
    `gradients=s=${WIDTH}x${HEIGHT}:r=30:d=5:c0=0xffe0c0:c1=0xff7a20:x0=0:y0=0:x1=${WIDTH}:y1=${HEIGHT}:speed=0.02`,
    ...["-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "8"],
    join(created.path, "b.mp4"),
  ]);
  const circle = {
    shape: "ellipse",
    box: { x: 0.25, y: 0.3, width: 0.45, height: 0.6 },
  } as const;
  const card = {
    shape: "rectangle",
    box: { x: 0.1, y: 0.35, width: 0.7, height: 0.5 },
  } as const;
  await edit(request, created, [
    {
      type: "setClip",
      clipId: "over0",
      style: { mask: { ...circle, feather: 60 } },
    },
    {
      type: "setClip",
      clipId: "over1",
      style: { mask: { ...card, feather: 40 } },
      opacity: 0.6,
      scale: 0.6,
      rotation: 12,
      y: 60,
    },
    {
      type: "setClip",
      clipId: "over2",
      style: { mask: { ...circle, feather: 0 }, blend: "multiply" },
      crop: { top: 200, right: 0, bottom: 0, left: 0 },
    },
    {
      type: "setClip",
      clipId: "over3",
      style: { mask: { ...card, feather: 20 } },
      grade: { adjust: { saturation: -1 } },
    },
    { type: "setClip", clipId: "top", scale: 0.25, x: 300, y: 150 },
  ]);
  await parity(browser, created, 30, [10, 40, 70, 110]);
});
