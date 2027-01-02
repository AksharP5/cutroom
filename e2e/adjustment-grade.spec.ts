import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { ExportJobSchema } from "../src/shared/export";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { test, expect } from "./fixtures";
import { seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";
import { historyStep, menuRow, openMenuGroup } from "./menus";

const ffmpeg = promisify(execFile);
const width = 640;
const height = 360;
const at = 45;
const points = [
  [0.5, 0.5], // Both dissolving pictures.
  [0.12, 0.13], // The title beneath the adjustment.
  [0.88, 0.13], // The title above it.
] as const;

async function projectWithAdjustment(
  request: APIRequestContext,
  lowerTitle = true,
  dissolve = true,
  adjustment = { start: 0.5, duration: 2 },
) {
  const response = await request.post("/api/cutroom/projects", {
    data: { name: "Adjustment grade", width, height, duration: 3 },
  });
  const project = ProjectSchema.parse(await response.json());
  await Promise.all(
    [
      ["a", "d84b49"],
      ["b", "405ac5"],
    ].map(([name, colour]) =>
      ffmpeg("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=0x" + colour + ":s=640x360:r=30:d=4",
        "-vf",
        "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "veryfast",
        join(project.path, name + ".mp4"),
      ]),
    ),
  );
  await writeFile(
    join(project.path, "index.html"),
    "<!doctype html><html><head><style>html,body{margin:0;background:#000}main{position:relative;width:640px;height:360px}</style></head><body>" +
      '<main data-composition-id="main" data-width="640" data-height="360" data-duration="3" data-fps="30">' +
      '<video id="a" muted src="a.mp4" data-start="0" data-duration="1.5" data-media-start="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover" data-color-grading=\'{"adjust":{"temperature":0.2}}\'></video>' +
      '<video id="b" muted src="b.mp4" data-start="1.5" data-duration="1.5" data-media-start="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>' +
      (lowerTitle
        ? '<div id="lower" class="clip" data-start="0" data-duration="3" data-track-index="1" style="position:absolute;top:0;left:0;width:140px;height:90px;background:#90d030">Lower title</div>'
        : "") +
      `<div id="look" class="clip" data-cutroom-adjustment data-start="${adjustment.start}" data-duration="${adjustment.duration}" data-track-index="2" data-color-grading='{"adjust":{"exposure":-1}}'></div>` +
      '<div id="upper" class="clip" data-start="0" data-duration="3" data-track-index="3" style="position:absolute;top:0;right:0;width:140px;height:90px;background:#ec40a0">Upper title</div>' +
      "</main></body></html>",
  );
  if (!dissolve) return project;
  const route = "/api/cutroom/projects/" + project.id;
  const view = TimelineViewSchema.parse(
    await (await request.get(route + "/timeline")).json(),
  );
  const change = await request.post(route + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [
        {
          type: "setTransition",
          from: "a",
          to: "b",
          transition: {
            kind: "dissolve",
            alignment: "center",
            duration: 12,
          },
        },
      ],
    },
  });
  expect(change.ok(), await change.text()).toBe(true);
  return project;
}

type SamplePoints = readonly (readonly [number, number])[];

async function viewerPixels(page: Page, samplePoints: SamplePoints = points) {
  return pixelsOf(
    page,
    await page.locator(".edit-picture").screenshot(),
    samplePoints,
  );
}

async function pixelsOf(page: Page, png: Buffer, samplePoints: SamplePoints) {
  return page.evaluate(
    async ({ source, points }) => {
      const image = new Image();
      image.src = "data:image/png;base64," + source;
      await image.decode();
      const context = new OffscreenCanvas(image.width, image.height).getContext(
        "2d",
      )!;
      context.drawImage(image, 0, 0);
      return points.map(([x, y]) => [
        ...context
          .getImageData(
            Math.round(image.width * x),
            Math.round(image.height * y),
            1,
            1,
          )
          .data.slice(0, 3),
      ]);
    },
    { source: png.toString("base64"), points: samplePoints },
  );
}

function disableNativeAdjustment() {
  Object.defineProperty(
    CanvasRenderingContext2D.prototype,
    "drawElementImage",
    { value: undefined },
  );
  Object.defineProperty(HTMLCanvasElement.prototype, "requestPaint", {
    value: undefined,
  });
  if (self === top) localStorage.setItem("cutroom.footagePipeline", "true");
}

const browserPath =
  process.env.CUTROOM_BROWSER_PATH ??
  (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);

test.use({
  launchOptions: {
    executablePath: browserPath,
    args: [
      "--no-sandbox",
      "--mute-audio",
      "--enable-blink-features=CanvasDrawElement",
    ],
  },
});

async function exportFrame(
  request: APIRequestContext,
  project: { id: string; path: string },
  frame: number,
) {
  const result = await request.post("/api/projects/" + project.id + "/export", {
    data: {
      format: "mp4",
      quality: "high",
      range: { start: frame, end: frame + 1 },
      directory: project.path,
      filename: "grade.mp4",
    },
  });
  expect(result.ok(), await result.text()).toBe(true);
  const { jobId } = await result.json();
  await request.get("/api/render/" + jobId + "/progress");
  return ExportJobSchema.parse(
    await (await request.get("/api/render/" + jobId)).json(),
  );
}

async function exportedPixels(
  request: APIRequestContext,
  project: { id: string; path: string },
  frame: number,
  samplePoints: SamplePoints,
) {
  const job = await exportFrame(request, project, frame);
  expect(job.status, job.error ?? "MP4").toBe("complete");
  const { stdout } = await ffmpeg(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      join(project.path, "grade.mp4"),
      "-frames:v",
      "1",
      "-vf",
      "scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 1024 ** 2 },
  );
  return samplePoints.map(([x, y]) => {
    const offset = (Math.round(y * height) * width + Math.round(x * width)) * 3;
    return [...stdout.subarray(offset, offset + 3)];
  });
}

test("a graded standard-definition clip has the export's colours in the viewer and in stills", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Graded SD", width, height, duration: 2 },
      })
    ).json(),
  );
  await ffmpeg("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=red:s=640x360:r=30:d=2"],
    ...["-pix_fmt", "yuv420p", join(project.path, "red.mp4")],
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="2" data-fps="30" style="position:relative;width:640px;height:360px"><video id="red" muted src="red.mp4" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%" data-color-grading='{"adjust":{"exposure":-0.1}}'></video></main></body></html>`,
  );
  const middle = [[0.5, 0.5]] as const;
  const [exported] = await exportedPixels(request, project, 30, middle);
  const matches = ([pixel]: number[][]) =>
    pixel!.every((value, index) => Math.abs(value - exported![index]!) <= 4);
  await page.goto(`/#project/${project.id}`);
  await seekFrame(page, 30);
  await expect
    .poll(async () => matches(await viewerPixels(page, middle)))
    .toBe(true);
  const still = await request.get(
    `/api/projects/${project.id}/thumbnail/index.html?t=${30.5 / 30}&format=png&output=source`,
  );
  expect(matches(await pixelsOf(page, await still.body(), middle))).toBe(true);
});

test("a scene that ends while a graded layer plays over it stays off the picture afterwards", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scene under a look", width, height, duration: 8 },
      })
    ).json(),
  );
  const scene = (name: string, colour: string) =>
    writeFile(
      join(project.path, `${name}.html`),
      `<template><div data-composition-id="${name}" data-no-timeline data-duration="1" data-fps="30" data-width="640" data-height="360" style="position:relative;width:640px;height:360px;background:${colour}"></div></template>`,
    );
  const mount = (name: string, start: number, duration: number) =>
    `<div id="${name}" class="clip" data-composition-id="${name}" data-composition-src="${name}.html" data-start="${start}" data-duration="${duration}" data-track-index="1" data-width="640" data-height="360" style="position:absolute;inset:0"></div>`;
  await Promise.all([
    scene("early", "#90d030"),
    scene("late", "#ec40a0"),
    writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body style="margin:0"><main data-composition-id="main" data-no-timeline data-duration="8" data-fps="30" data-width="640" data-height="360" style="position:relative;width:640px;height:360px">
  <div id="base" class="clip" data-start="0" data-duration="8" data-track-index="0" style="position:absolute;inset:0;background:#40a0c0"></div>
  ${mount("early", 0.2, 0.8)}
  ${mount("late", 6, 1)}
  <div id="look" class="clip" data-cutroom-adjustment data-start="0" data-duration="7.5" data-track-index="2" data-color-grading='{"adjust":{"exposure":-1}}'></div>
</main></body></html>`,
    ),
  ]);
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  const shown = async () => (await viewerPixels(page, [[0.5, 0.5]]))[0];
  await seekFrame(page, 15);
  await expect.poll(shown).toEqual([72, 104, 24]);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(
    page
      .frameLocator("iframe[data-live]")
      .locator('[data-composition-id="early"]:empty'),
  ).toHaveCount(1);
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect.poll(shown).toEqual([32, 80, 96]);
  for (const [frame, pixel] of [
    [15, [72, 104, 24]],
    [195, [118, 32, 80]],
    [230, [64, 160, 192]],
  ] as const) {
    await seekFrame(page, frame);
    await expect.poll(shown).toEqual(pixel);
  }
  await expect(page.locator(".toast")).toHaveCount(0);
});

for (const native of [true, false])
  test(`grades the dissolve${native ? " and lower title in native preview" : " in the GPU pipeline without HTML-in-Canvas, under an ungraded lower title,"} and MP4`, async ({
    page,
    request,
  }) => {
    const project = await projectWithAdjustment(request);
    if (native)
      await page.addInitScript(() => {
        if (self === top)
          localStorage.setItem("cutroom.footagePipeline", "false");
      });
    else await page.addInitScript(disableNativeAdjustment);
    await page.goto("/#project/" + project.id);
    await waitForPreview(page, { timing: true });
    await seekFrame(page, at);
    // Without HTML-in-Canvas the title beneath the adjustment shows its own colour.
    const title = native ? [72, 104, 24] : [144, 208, 48];
    if (!native)
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-pipeline",
        "on",
      );
    await expect.poll(async () => (await viewerPixels(page))[1]).toEqual(title);
    const graded = await viewerPixels(page);
    expect(graded[0]![0]).toBeGreaterThan(35);
    expect(graded[0]![2]).toBeGreaterThan(35);
    expect(graded[1]).toEqual(title);
    expect(graded[2]).toEqual([236, 64, 160]);
    const exported = await exportedPixels(request, project, at, points);
    const compared = native ? [0, 1, 2] : [0, 2];
    const errors = compared.flatMap((i) =>
      graded[i]!.map((value, channel) =>
        Math.abs(value - exported[i]![channel]!),
      ),
    );
    const mean = errors.reduce((sum, error) => sum + error, 0) / errors.length;
    console.log("Adjustment layer RGB error", {
      native,
      mean,
      max: Math.max(...errors),
    });
    expect(mean).toBeLessThanOrEqual(3);
    expect(Math.max(...errors)).toBeLessThanOrEqual(6);
  });

test("a blur between two graded layers blurs what the lower one graded", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, false, false);
  const path = join(project.path, "index.html");
  const html = await readFile(path, "utf8");
  const layer = (track: number, attributes: string) =>
    `<div class="clip" data-cutroom-adjustment data-start="0" data-duration="3" data-track-index="${track}" ${attributes}></div>`;
  const grade = `data-color-grading='{"adjust":{"exposure":-0.5}}'`;
  await writeFile(
    path,
    html.replace(
      /<video[^]*(?=<\/main>)/,
      '<div class="clip" data-start="0" data-duration="3" data-track-index="0" style="position:absolute;inset:0;background:linear-gradient(90deg,#000 50%,#fff 50%)"></div>' +
        layer(1, grade) +
        layer(
          2,
          'data-cutroom-region style="position:absolute;inset:0;backdrop-filter:blur(40px);clip-path:inset(0 0 180px 0)"',
        ) +
        layer(3, grade),
    ),
  );
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  // Small enough that the viewer shrinks the picture.
  await page.setViewportSize({ width: 1000, height: 560 });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, at);
  // Either side of the picture's edge, under the blur and then below it.
  const sides = [
    [0.48, 0.25],
    [0.52, 0.25],
    [0.48, 0.75],
    [0.52, 0.75],
  ] as const;
  const levels = (pixels: number[][]) => pixels.map(([red]) => red!);
  await expect
    .poll(async () => levels(await viewerPixels(page, sides)))
    .toEqual([
      expect.closeTo(48, -1),
      expect.closeTo(80, -1),
      0,
      expect.closeTo(128, -1),
    ]);
  expect(
    (await page.locator(".edit-picture").boundingBox())!.width,
  ).toBeLessThan(width * 0.9);
  const viewer = levels(await viewerPixels(page, sides));
  const exported = levels(await exportedPixels(request, project, at, sides));
  for (const [index, level] of viewer.entries())
    expect(Math.abs(level - exported[index]!)).toBeLessThanOrEqual(6);
});

test("a part-clear picture does not show through a blur or highlight under a grade", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, false, false);
  const path = join(project.path, "index.html");
  const html = await readFile(path, "utf8");
  const clip = (track: number, attributes: string) =>
    `<div class="clip" data-start="0" data-duration="3" data-track-index="${track}" ${attributes}></div>`;
  const region = (id: string) =>
    `id="${id}" data-cutroom-adjustment data-cutroom-region style="position:absolute;inset:0"`;
  await writeFile(
    path,
    html
      .replace(
        "</head>",
        "<style>#blur{backdrop-filter:blur(40px);clip-path:inset(0 0 180px 0)}#highlight{backdrop-filter:brightness(0.5);clip-path:inset(180px 0 0 0)}</style></head>",
      )
      .replace(
        /<video[^]*(?=<\/main>)/,
        clip(
          0,
          'style="position:absolute;inset:0;opacity:0.5;background:linear-gradient(90deg,#000 50%,#fff 50%)"',
        ) +
          clip(1, region("blur")) +
          clip(2, region("highlight")) +
          clip(
            3,
            `data-cutroom-adjustment data-color-grading='{"adjust":{"saturation":-0.5}}'`,
          ),
      ),
  );
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, at);
  // Either side of the picture's edge under the blur, then its white half under the highlight.
  const places = [
    [0.48, 0.25],
    [0.52, 0.25],
    [0.75, 0.75],
  ] as const;
  const expected = [48, 80, 64].map((level) => expect.closeTo(level, -1));
  await expect
    .poll(async () => (await viewerPixels(page, places)).map(([red]) => red))
    .toEqual(expected);
  const exported = await exportedPixels(request, project, at, places);
  expect(exported.map(([red]) => red)).toEqual(expected);
});

test("keeps its grade where the GPU halves an antialiased picture", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, true, false);
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
    const gl = WebGLRenderingContext.prototype;
    for (const name of ["drawingBufferWidth", "drawingBufferHeight"] as const) {
      const { get } = Object.getOwnPropertyDescriptor(gl, name)!;
      Object.defineProperty(gl, name, {
        get(this: WebGLRenderingContext) {
          const size: number = get!.call(this);
          return this.getContextAttributes()?.antialias ? size / 2 : size;
        },
      });
    }
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 25);
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([72, 104, 24]);
});

test("an export fails rather than leave out a grade the GPU cannot draw", async ({
  request,
}) => {
  const project = await projectWithAdjustment(request, true, false);
  const path = join(project.path, "index.html");
  const html = await readFile(path, "utf8");
  await writeFile(
    path,
    html.replace(
      "</head>",
      '<script>Object.defineProperty(WebGLRenderingContext.prototype, "drawingBufferWidth", { value: 1 })</script></head>',
    ),
  );
  const job = await exportFrame(request, project, at);
  expect(job.status).toBe("failed");
  expect(job.error).toContain("colour grade could not be drawn");
});

test("uses CSS pixels while playing and restores the paused grade at full resolution", async ({
  page,
  request,
}) => {
  // Keep every frame the Stop click can land on inside the adjustment.
  const project = await projectWithAdjustment(request, true, false, {
    start: 0,
    duration: 3,
  });
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
    // The sandboxed preview has its own device scale on Chromium.
    else Object.defineProperty(window, "devicePixelRatio", { value: 2 });
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 25);
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([72, 104, 24]);
  const paused = await viewerPixels(page);
  // A canvas of the next size gets ready beside the one that holds the clips.
  const canvas = page
    .frameLocator("iframe[data-live]")
    .locator("canvas[layoutsubtree]:has([data-track-index])");
  const full = Number(await canvas.getAttribute("width"));
  expect(full).toBeGreaterThan(1);
  // Rounding an odd device-pixel width can put the CSS width on either side.
  const cssWidth = new RegExp(
    `^(?:${Math.floor(full / 2)}|${Math.ceil(full / 2)})$`,
  );

  await (await menuRow(page, "More", "Loop")).click();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(canvas).toHaveAttribute("width", cssWidth);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(canvas).toHaveAttribute("width", String(full));
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([72, 104, 24]);

  await seekFrame(page, 25);
  await expect.poll(() => viewerPixels(page)).toEqual(paused);
});

test("a grade in a mounted scene composes with a parent grade", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Nested adjustment", width, height, duration: 2 },
      })
    ).json(),
  );
  await Promise.all([
    writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body style="margin:0">
<main data-composition-id="main" data-no-timeline data-duration="2" data-fps="30" data-width="640" data-height="360" style="position:relative;width:640px;height:360px">
  <div id="base" class="clip" data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;background:#40a0c0"></div>
  <div id="mount" class="clip" data-composition-id="nested" data-composition-src="nested.html" data-start="0.5" data-duration="1.5" data-track-index="1" data-width="320" data-height="180" style="position:absolute;top:0;left:0;width:320px;height:180px"></div>
  <div id="parent-look" class="clip" data-cutroom-adjustment data-start="0.8" data-duration="0.8" data-track-index="2" data-color-grading='{"adjust":{"exposure":-1}}'></div>
  <div id="top" class="clip" data-start="0" data-duration="2" data-track-index="3" style="position:absolute;top:0;right:0;width:130px;height:90px;background:#f0c050"></div>
</main></body></html>`,
    ),
    writeFile(
      join(project.path, "nested.html"),
      `<template><div data-composition-id="nested" data-no-timeline data-duration="1.5" data-fps="30" data-width="320" data-height="180" style="position:relative;width:320px;height:180px">
  <div id="nested-base" class="clip" data-start="0" data-duration="1.5" data-track-index="0" style="position:absolute;inset:0;background:#90d030"></div>
  <div id="nested-look" class="clip" data-cutroom-adjustment data-start="0.2" data-duration="0.6" data-track-index="1" data-color-grading='{"adjust":{"exposure":-1}}'></div>
  <div id="nested-top" class="clip" data-start="0" data-duration="1.5" data-track-index="2" style="position:absolute;top:0;right:0;width:115px;height:85px;background:#ec40a0"></div>
</div></template>`,
    ),
  ]);
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });

  const samples = [
    [0.1, 0.32],
    [0.42, 0.18],
    [0.75, 0.6],
    [0.85, 0.12],
  ] as const;
  const cases = [
    {
      frame: 20,
      pixels: [
        [144, 208, 48],
        [236, 64, 160],
        [64, 160, 192],
        [240, 192, 80],
      ],
    },
    {
      frame: 23,
      pixels: [
        [72, 104, 24],
        [236, 64, 160],
        [64, 160, 192],
        [240, 192, 80],
      ],
    },
    {
      frame: 30,
      pixels: [
        [36, 52, 12],
        [118, 32, 80],
        [32, 80, 96],
        [240, 192, 80],
      ],
    },
    {
      frame: 44,
      pixels: [
        [72, 104, 24],
        [118, 32, 80],
        [32, 80, 96],
        [240, 192, 80],
      ],
    },
  ];
  for (const { frame, pixels } of cases) {
    await seekFrame(page, frame);
    await expect.poll(() => viewerPixels(page, samples)).toEqual(pixels);
  }
  const exported = await exportedPixels(request, project, 30, samples);
  const errors = cases[2]!.pixels.flatMap((pixel, i) =>
    pixel.map((value, channel) => Math.abs(value - exported[i]![channel]!)),
  );
  expect(Math.max(...errors)).toBeLessThanOrEqual(6);
});

for (const pipeline of [true, false])
  test(`says in the layer's Colour section when the preview shows ${pipeline ? "a title" : "its frame"} ungraded`, async ({
    page,
    request,
  }) => {
    const project = await projectWithAdjustment(request);
    await page.addInitScript(disableNativeAdjustment);
    if (!pipeline)
      await page.addInitScript(() => {
        if (self === top)
          localStorage.setItem("cutroom.footagePipeline", "false");
      });
    await page.goto("/#project/" + project.id);
    await waitForPreview(page, { timing: true });
    // The pipeline grades the footage and leaves the title beneath the adjustment ungraded.
    // Without it, HyperFrames draws the frame, and it cannot grade it here.
    await seekFrame(page, at);
    if (pipeline)
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-pipeline",
        "on",
      );
    await page.locator('.tl-lanes [data-clip="look"]').click();
    const inspector = page.getByRole("complementary", { name: "Inspector" });
    await inspector.locator("summary", { hasText: /^Colour/ }).click();
    const line = inspector.getByText(
      pipeline
        ? "Titles and images on this frame show ungraded here. Export grades them."
        : "This frame shows ungraded here. Export grades it.",
    );
    await expect(line).toBeVisible();
    await expect(
      inspector.getByRole("slider", { name: "Exposure" }),
    ).toBeEnabled();
    // Before the layer starts, the line goes.
    await seekFrame(page, 5);
    await expect(line).toBeHidden();
  });

test("an authored grain adjustment adds texture only during the layer", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, false, false);
  const path = join(project.path, "index.html");
  await writeFile(
    path,
    (await readFile(path, "utf8")).replace(
      '{"adjust":{"exposure":-1}}',
      '{"details":{"grain":1,"grainSize":0.55}}',
    ),
  );
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  const sample = async () => {
    const pixels = await viewerPixels(
      page,
      Array.from({ length: 80 }, (_, i) => [0.25 + i / 160, 0.5] as const),
    );
    return pixels.map((pixel) => pixel[2]!);
  };
  const range = async () => {
    const blue = await sample();
    return Math.max(...blue) - Math.min(...blue);
  };
  await seekFrame(page, 60);
  await expect.poll(range).toBeGreaterThan(5);
  const grain = await sample();
  await seekFrame(page, 84);
  await expect.poll(range).toBeLessThan(3);
  await seekFrame(page, 60);
  await expect.poll(sample).toEqual(grain);
});

test("grades lower footage in the GPU pipeline without HTML-in-Canvas", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, false);
  await page.addInitScript(disableNativeAdjustment);
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 60);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const graded = await viewerPixels(page);
  await page.keyboard.press("Shift+d");
  await expect
    .poll(async () => (await viewerPixels(page))[0]![2])
    .toBeGreaterThan(graded[0]![2]! + 60);
  const bypassed = await viewerPixels(page);
  const error = graded[0]!.map((value, i) =>
    Math.abs(value - bypassed[0]![i]! * 0.5),
  );
  expect(Math.max(...error)).toBeLessThanOrEqual(2);
  expect(graded[2]).toEqual(bypassed[2]!);

  // The first shot has its own grade, so this uses the separate GPU adjustment pass.
  await page.keyboard.press("Shift+d");
  await seekFrame(page, 25);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const composite = await viewerPixels(page);
  const reference = await exportedPixels(request, project, 25, points);
  const errors = composite.flatMap((pixel, i) =>
    pixel.map((value, channel) => Math.abs(value - reference[i]![channel]!)),
  );
  expect(Math.max(...errors)).toBeLessThanOrEqual(6);
});

for (const [kind, photo] of [
  ["photo", '<img src="photo.png"'],
  ["CSS background", "<div data-photo"],
  ["CSS background from an imported stylesheet", "<div data-imported"],
] as const)
  test(`shows a ${kind} that plays under an adjustment graded in the native preview`, async ({
    page,
    request,
  }) => {
    const project = await projectWithAdjustment(request, false, false);
    await ffmpeg("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=0x90d030:s=140x90,format=rgb24",
      "-frames:v",
      "1",
      join(project.path, "photo.png"),
    ]);
    await writeFile(
      join(project.path, "photo.css"),
      "[data-imported] { background: url(photo.png); }",
    );
    const index = join(project.path, "index.html");
    const html = await readFile(index, "utf8");
    await writeFile(
      index,
      html.replace(
        '<div id="look"',
        `<style>@import "photo.css"; [data-photo] { background: url(photo.png); }</style>${photo} id="photo" class="clip" data-start="0" data-duration="3" data-track-index="1" style="position:absolute;top:0;left:0;width:140px;height:90px">${kind === "photo" ? "" : "</div>"}$&`,
      ),
    );
    await page.goto("/#project/" + project.id);
    await waitForPreview(page, { timing: true });
    const shown = async () => (await viewerPixels(page))[1]!;
    await expect.poll(shown).toEqual([144, 208, 48]);
    await seekFrame(page, at);
    await expect.poll(shown).toEqual([72, 104, 24]);
  });

test("paused footage placed inside a block stays in the picture under a look", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, false, false);
  const index = join(project.path, "index.html");
  const html = await readFile(index, "utf8");
  await writeFile(
    index,
    html.replace(
      '<div id="look"',
      `<div class="clip" data-start="0" data-duration="3" data-track-index="1" style="position:absolute;inset:0"><video id="tile" muted src="b.mp4" data-start="0" data-duration="3" data-track-index="0" style="position:absolute;left:400px;top:200px;width:160px;height:90px"></video></div>$&`,
    ),
  );
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, at - 5);
  const tile = async () =>
    (await viewerPixels(page, [[0.75, 0.68]]))[0]!.map((level) =>
      Math.round(level / 20),
    );
  await expect.poll(tile).toEqual([2, 2, 5]);
});

test("adds the first graded adjustment to a loaded plain preview", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, true, false);
  const file = join(project.path, "index.html");
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(/<div id="look"[^>]*><\/div>/, ""),
  );
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 25);
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([144, 208, 48]);
  const route = "/api/cutroom/projects/" + project.id;
  const view = TimelineViewSchema.parse(
    await (await request.get(route + "/timeline")).json(),
  );
  const edit = await request.post(route + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [
        { type: "setTrack", index: 2, kind: "video" },
        {
          type: "insert",
          at: 15,
          track: 2,
          clip: { kind: "adjustment", id: "first-look", duration: 60 },
        },
        {
          type: "setClip",
          clipId: "first-look",
          grade: { adjust: { exposure: -1 } },
        },
      ],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([72, 104, 24]);
});

test("trims a title under an active grade within the same viewer document", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, true, false);
  const route = "/api/cutroom/projects/" + project.id;
  const trim = async (to: number) => {
    const view = TimelineViewSchema.parse(
      await (await request.get(route + "/timeline")).json(),
    );
    const edit = await request.post(route + "/commands", {
      data: {
        expectedRevision: view.revision,
        commands: [
          { type: "trim", clipId: "lower", edge: "end", to, ripple: false },
        ],
      },
    });
    expect(edit.ok(), await edit.text()).toBe(true);
  };
  // Put the track stylesheet in the initial document before measuring an edit.
  await trim(88);
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 30);
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([72, 104, 24]);
  const frame = page.locator("iframe[data-live]");
  const document = await frame.getAttribute("src");
  const before = await page
    .locator(".edit-stage")
    .getAttribute("data-preview-ready");
  await trim(20);
  await waitForPreview(page, { after: before });
  await expect
    .poll(async () => {
      const [centre, title] = await viewerPixels(page);
      return JSON.stringify(centre) === JSON.stringify(title);
    })
    .toBe(true);
  expect(await frame.getAttribute("src")).toBe(document);
});

test("a look follows an edit that lengthens the timeline within the same viewer document", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, true, false);
  const file = join(project.path, "index.html");
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(/<div id="look"[^>]*><\/div>/, ""),
  );
  const route = "/api/cutroom/projects/" + project.id;
  const send = async (commands: unknown[]) => {
    const view = TimelineViewSchema.parse(
      await (await request.get(route + "/timeline")).json(),
    );
    const edit = await request.post(route + "/commands", {
      data: { expectedRevision: view.revision, commands },
    });
    expect(edit.ok(), await edit.text()).toBe(true);
  };
  const lengthen = (to: number) =>
    send([{ type: "trim", clipId: "lower", edge: "end", to, ripple: false }]);
  await send([{ type: "setLook", grade: { adjust: { exposure: -1 } } }]);
  // Put the track stylesheet in the initial document before measuring an edit.
  await lengthen(88);
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 30);
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([72, 104, 24]);
  const frame = page.locator("iframe[data-live]");
  const document = await frame.getAttribute("src");
  const before = await page
    .locator(".edit-stage")
    .getAttribute("data-preview-ready");
  // Past the old end: the look must last as long as the longer timeline.
  await lengthen(120);
  await waitForPreview(page, { after: before });
  await seekFrame(page, 100);
  await expect
    .poll(async () => (await viewerPixels(page))[1])
    .toEqual([72, 104, 24]);
  expect(await frame.getAttribute("src")).toBe(document);
});

test("Make this the look turns an adjustment layer into the look in one undo step", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, true, false, {
    start: 0,
    duration: 3,
  });
  const route = "/api/cutroom/projects/" + project.id;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(route + "/timeline")).json(),
    ).timeline;
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 30);
  // The layer grades the title beneath it, not the one above.
  await expect
    .poll(() => viewerPixels(page))
    .toMatchObject([expect.anything(), [72, 104, 24], [236, 64, 160]]);

  await page.locator('.tl-lanes [data-clip="look"]').click({ button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Make this the look" }).click();
  await expect
    .poll(async () => {
      const timeline = await read();
      return {
        look: timeline.look,
        layer: timeline.clips.some(({ id }) => id === "look"),
        track: timeline.tracks.some(({ index }) => index === 2),
      };
    })
    .toEqual({
      look: { adjust: { exposure: -1 } },
      layer: false,
      track: false,
    });
  // The look grades the whole timeline, the title above the old layer included.
  await expect
    .poll(async () => (await viewerPixels(page))[2])
    .toEqual([118, 32, 80]);

  await historyStep(page, "Undo");
  await expect
    .poll(async () => {
      const timeline = await read();
      return {
        look: timeline.look ?? null,
        layer: timeline.clips.some(({ id }) => id === "look"),
        track: timeline.tracks.some(({ index }) => index === 2),
      };
    })
    .toEqual({ look: null, layer: true, track: true });
  await expect
    .poll(async () => (await viewerPixels(page))[2])
    .toEqual([236, 64, 160]);

  // With a look set, a layer cannot replace it: the look is reset first.
  const view = TimelineViewSchema.parse(
    await (await request.get(route + "/timeline")).json(),
  );
  const set = await request.post(route + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [{ type: "setLook", grade: { adjust: { contrast: 0.2 } } }],
    },
  });
  expect(set.ok(), await set.text()).toBe(true);
  // An open menu keeps the timeline it opened on, so open it once the viewer shows the look.
  await expect
    .poll(async () => (await viewerPixels(page))[2])
    .not.toEqual([236, 64, 160]);
  await page.locator('.tl-lanes [data-clip="look"]').click({ button: "right" });
  await openMenuGroup(page, "Look");
  await expect(
    page.getByRole("menuitem", { name: "Make this the look" }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
});

test("keeps a mounted scene graded over the GPU footage pipeline", async ({
  page,
  request,
}) => {
  const project = await projectWithAdjustment(request, false, false);
  await Promise.all([
    writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head><style>html,body{margin:0;background:#000}main{position:relative;width:100%;height:100%}</style></head><body>
<main data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-duration="3" data-fps="30">
  <video id="a" muted src="a.mp4" data-start="0" data-duration="3" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>
  <div id="nested" class="clip" data-composition-id="scene" data-composition-src="scene.html" data-start="0" data-duration="3" data-track-index="1" data-width="320" data-height="180" style="position:absolute;top:0;left:0;width:320px;height:180px"></div>
</main></body></html>`,
    ),
    writeFile(
      join(project.path, "scene.html"),
      `<template><div data-composition-id="scene" data-no-timeline data-duration="3" data-width="320" data-height="180" style="position:relative;width:320px;height:180px">
  <div id="scene-picture" class="clip" data-start="0" data-duration="3" data-track-index="0" style="position:absolute;inset:0;background:#90d030"></div>
  <div id="scene-look" class="clip" data-cutroom-adjustment data-start="0.5" data-duration="2" data-track-index="1" data-color-grading='{"adjust":{"exposure":-1}}'></div>
</div></template>`,
    ),
  ]);
  await page.addInitScript(() => {
    if (self === top) localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto("/#project/" + project.id);
  await seekFrame(page, 30);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const sample = [[0.1, 0.1]] as const;
  await expect.poll(() => viewerPixels(page, sample)).toEqual([[72, 104, 24]]);
  await page.keyboard.press("Shift+d");
  await expect.poll(() => viewerPixels(page, sample)).toEqual([[144, 208, 48]]);
});

for (const native of [true, false])
  test(`Look sliders draw the grade while they move${native ? "" : " in the GPU pipeline without HTML-in-Canvas"}, from the first look`, async ({
    page,
    request,
  }) => {
    const project = await projectWithAdjustment(request, false, false);
    const file = join(project.path, "index.html");
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace(
        /<div id="(look|upper)"[^>]*>[^<]*<\/div>/g,
        "",
      ),
    );
    if (native)
      await page.addInitScript(() => {
        if (self === top)
          localStorage.setItem("cutroom.footagePipeline", "false");
      });
    else await page.addInitScript(disableNativeAdjustment);
    await page.goto("/#project/" + project.id);
    await waitForPreview(page, { timing: true });
    await seekFrame(page, 25);
    if (!native)
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-pipeline",
        "on",
      );
    const red = async () => (await viewerPixels(page, [[0.5, 0.5]]))[0]![0]!;
    const route = "/api/cutroom/projects/" + project.id;
    const look = async () =>
      TimelineViewSchema.parse(
        await (await request.get(route + "/timeline")).json(),
      ).timeline.look?.adjust?.exposure;
    const plain = await red();
    const section = page.locator("details.inspector-color", {
      has: page.locator("summary", { hasText: /^Look/ }),
    });
    await section.locator("summary").click();
    const exposure = section.locator("label", { hasText: /^Exposure$/ });
    const drag = async (by: number) => {
      // Opening the section moves it up the panel a frame later. Hover waits for the label to hold still.
      await exposure.hover();
      const { x, y, width, height } = (await exposure.boundingBox())!;
      await page.mouse.down();
      await page.mouse.move(x + width / 2 + by, y + height / 2, { steps: 8 });
    };

    // No look is saved yet: the draft still draws, and Escape takes it away.
    await drag(-100);
    await expect.poll(red).toBeLessThan(plain - 40);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(red).toBe(plain);
    expect(await look()).toBeUndefined();

    // Letting go saves the first look.
    await drag(-100);
    await expect.poll(red).toBeLessThan(plain - 40);
    await page.mouse.up();
    await expect.poll(look).toBeLessThan(0);
    // Wait for the saved document to be on screen before measuring it.
    if (native)
      await expect(
        page.frameLocator("iframe[data-live]").locator("#cutroom-look"),
      ).toHaveCount(1);
    await expect.poll(red).toBeGreaterThan(0);
    const graded = await red();
    expect(graded).toBeLessThan(plain - 40);

    // With a look saved, a drag draws before it saves.
    const saved = await look();
    await drag(50);
    await expect.poll(red).toBeGreaterThan(graded + 10);
    expect(await look()).toBe(saved);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(red).toBe(graded);
  });

test("a clip keeps its border, shadow and background in the export and under a grade, whatever the page does to its images", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Framed clips", width, height, duration: 1 },
      })
    ).json(),
  );
  await ffmpeg("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=1"],
    "-vf",
    "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
    join(project.path, "clip.mp4"),
  ]);
  const clip = (id: string, left: number, grade: string) =>
    `<video id="${id}" muted src="clip.mp4" data-start="0" data-duration="1" data-track-index="0" style="left:${left}px"${grade}></video>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}img,canvas{max-width:60px;transition:all 2s;animation:turn 1s linear infinite}@keyframes turn{to{transform:rotate(1turn)}}video{position:absolute;top:80px;width:200px;height:200px;box-sizing:border-box;border:20px solid #00f;padding:20px;background:#f00;box-shadow:0 0 0 20px #0f0}</style></head><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="1" data-fps="30" style="position:relative;width:640px;height:360px">${clip("plain", 60, "")}${clip("graded", 380, ` data-color-grading='{"adjust":{"exposure":0.01}}'`)}</main></body></html>`,
  );
  // The shadow, the border, the padding and the picture of each clip, along its middle.
  const across = [60, 380].flatMap((left) =>
    [-10, 10, 30, 100].map((x) => [(left + x) / width, 0.5] as const),
  );
  const drawn = [
    [0, 255, 0],
    [0, 0, 255],
    [255, 0, 0],
    [0, 0, 0],
  ];
  const matches = (pixels: number[][]) =>
    pixels.every((pixel, index) =>
      pixel.every(
        (v, channel) => Math.abs(v - drawn[index % 4]![channel]!) < 9,
      ),
    );
  await page.goto(`/#project/${project.id}`);
  await seekFrame(page, 15);
  await expect
    .poll(async () => matches(await viewerPixels(page, across)))
    .toBe(true);
  expect(matches(await exportedPixels(request, project, 15, across))).toBe(
    true,
  );
});

test("a clip stays behind its title and inside its frame in the export and under a grade", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Framed and titled", width, height, duration: 1 },
      })
    ).json(),
  );
  await ffmpeg("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=1"],
    "-vf",
    "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
    join(project.path, "clip.mp4"),
  ]);
  const grade = ` data-color-grading='{"adjust":{"exposure":0.01}}'`;
  const title = "<b></b>";
  const cells = ["", grade].flatMap((attributes) => {
    const video = (style = "") =>
      `<video muted src="clip.mp4" data-start="0" data-duration="1" data-track-index="0" style="${style}"${attributes}></video>`;
    return [
      { html: `<div>${video()}</div>${title}`, middle: [255, 0, 0] },
      {
        html: `<div>${video("position:relative")}</div>${title}`,
        middle: [0, 0, 0],
      },
      { html: `<div class="crop">${video()}</div>`, middle: [255, 255, 255] },
    ];
  });
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}section{position:absolute;top:100px;display:grid}section>*{grid-area:1/1}video,b{display:block;width:90px;height:140px}video{object-fit:cover}b{background:#f00}.crop{width:30px;overflow:hidden}</style></head><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="1" data-fps="30" style="position:relative;width:640px;height:360px">${cells
      .map(
        ({ html }, index) =>
          `<section style="left:${10 + index * 105}px">${html.replace("<video", `<video id="v${index}"`)}</section>`,
      )
      .join("")}</main></body></html>`,
  );
  const middles = cells.map(
    (_, index) => [(55 + index * 105) / width, 170 / height] as const,
  );
  const near = (pixels: number[][]) =>
    pixels.every((pixel, at) =>
      pixel.every((value, i) => Math.abs(value - cells[at]!.middle[i]!) <= 12),
    );

  await page.goto(`/#project/${project.id}`);
  await expect
    .poll(async () => near(await viewerPixels(page, middles)))
    .toBe(true);
  expect(near(await exportedPixels(request, project, 15, middles))).toBe(true);
});
