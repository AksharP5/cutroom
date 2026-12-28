import { execFile } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { serializeHfColorGrading } from "@hyperframes/core/color-grading";
import { parseHTML } from "linkedom";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { GradeSchema } from "../src/shared/timeline/grade";
import type { GradeEdit } from "../src/shared/timeline/grade";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, sdColourFilter, test } from "./fixtures";
import { seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";
import { historyStep, openMenuGroup } from "./menus";
import { timelinePick } from "./timeline-picks";

const HistorySchema = z.object({
  entries: z.array(z.object({ undone: z.boolean() })),
});
const GradesSchema = z.object({
  timeline: z.object({
    clips: z.array(
      z.object({
        id: z.string(),
        grade: z.record(z.string(), z.unknown()).nullable(),
      }),
    ),
  }),
});

/** Two shots of one mid-grey picture, so a grade's colour shift is plain to read. */
async function gradeProject(
  request: APIRequestContext,
  filters: string[] = [],
  pipeline = false,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Grade", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...[
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=0x808080:s=640x360:r=30:d=4",
    ],
    "-vf",
    [
      ...filters,
      "format=yuv420p",
      ...(pipeline
        ? [
            "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
          ]
        : []),
    ].join(","),
    "-c:v",
    "libx264",
    "-preset",
    pipeline ? "medium" : "ultrafast",
    join(project.path, "grey.mp4"),
  ]);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      (_match, attributes: string) =>
        `<main${attributes}>\n<video id="a"${pipeline ? "" : ' class="clip"'} muted src="grey.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="2" data-track-index="0" data-label="Shot A"></video>\n<video id="b"${pipeline ? "" : ' class="clip"'} muted src="grey.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="2" data-duration="2" data-media-start="2" data-track-index="0" data-label="Shot B"></video>\n</main>`,
    ),
  );
  const steps = async () =>
    HistorySchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/history`)
      ).json(),
    ).entries.filter((entry) => !entry.undone).length;
  const grade = async (id: string) =>
    GradesSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.find((clip) => clip.id === id)?.grade ?? null;
  return { project, steps, grade };
}

async function picturePixels(page: Page, columns: number[]) {
  const picture = await page.locator(".edit-picture").boundingBox();
  if (!picture) throw new Error("The viewer picture is not visible.");
  // Chromium's cropped capture can round a channel differently from the visible viewer.
  const png = await page.screenshot({ scale: "css" });
  return page.evaluate(
    async ({ data, columns, picture }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return columns.map((column) => {
        const [red, green, blue] = context.getImageData(
          Math.round(picture.x + picture.width * column),
          Math.round(picture.y + picture.height / 2),
          1,
          1,
        ).data;
        return { red: red!, green: green!, blue: blue!, warmth: red! - blue! };
      });
    },
    { data: png.toString("base64"), columns, picture },
  );
}

async function centrePixel(page: Page) {
  return (await picturePixels(page, [0.5]))[0]!;
}

/** Red minus blue at the picture's centre: positive is warm. */
async function warmth(page: Page) {
  return (await centrePixel(page)).warmth;
}

test("Paste grade reaches more than 500 selected clips in one undo step", async ({
  page,
  request,
}) => {
  const { project, grade, steps } = await gradeProject(request, [], true);
  const path = join(project.path, "index.html");
  const shots = Array.from(
    { length: 500 },
    (_, i) =>
      `<video id="cut-${i}" muted src="grey.mp4" data-start="${2 + i / 10}" data-duration="0.1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>`,
  );
  await writeFile(
    path,
    (await readFile(path, "utf8"))
      .replace(
        'id="a"',
        `id="a" data-color-grading='{"adjust":{"exposure":1}}'`,
      )
      .replace(/<video id="b".*?<\/video>/, shots.join("\n"))
      .replace('data-duration="4"', 'data-duration="52"'),
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const before = await steps();
  const { x, y } = await timelinePick(page, {
    track: 0,
    start: 0,
    duration: 60,
  });
  await page.mouse.click(x, y, { button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Copy grade" }).click();
  await page.keyboard.press("Control+a");
  await page.mouse.click(x, y, { button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Paste grade" }).click();
  await expect
    .poll(() => grade("cut-499"))
    .toEqual({ adjust: { exposure: 1 } });
  expect(await steps()).toBe(before + 1);
  await historyStep(page, "Undo");
  await expect.poll(() => grade("cut-499")).toBeNull();
  expect(await grade("a")).toEqual({ adjust: { exposure: 1 } });
});

test("the timeline filmstrip holds a grade through edits, undo and redo", async ({
  page,
  request,
}, info) => {
  const { project } = await gradeProject(
    request,
    ["0x786896", "0xa85b4f", "0x48a07e"].map(
      (colour, i) =>
        `drawbox=x=${i * 213}:y=0:w=214:h=ih:color=${colour}:t=fill`,
    ),
    true,
  );
  const cube = [0, 1].flatMap((blue) =>
    [0, 1].flatMap((green) =>
      [0, 1].map((red) => `${red * 0.98} ${green} ${blue * 0.94}`),
    ),
  );
  await writeFile(
    join(project.path, "film.cube"),
    `LUT_3D_SIZE 2\n${cube.join("\n")}\n`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const shot = page.locator('.tl-lanes [data-clip="a"]');
  const sample = () =>
    shot.evaluate((element) => {
      const clip = element.getBoundingClientRect();
      const canvas = document.querySelector<HTMLCanvasElement>(".tl-bodies")!;
      const body = canvas.getBoundingClientRect();
      const x = Math.floor((clip.left - body.left + 15) * devicePixelRatio);
      const y = Math.floor((clip.bottom - body.top - 9) * devicePixelRatio);
      return [...canvas.getContext("2d")!.getImageData(x, y, 1, 1).data];
    });
  const distance = (a: number[], b: number[]) =>
    Math.max(...a.slice(0, 3).map((value, i) => Math.abs(value - b[i]!)));
  const setGrade = async (grade: GradeEdit) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
    const response = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [{ type: "setClip", clipId: "a", grade }],
      },
    });
    expect(response.ok()).toBe(true);
  };

  await expect.poll(async () => (await sample())[3]).toBe(255);
  const raw = await sample();
  expect(raw[2]!).toBeGreaterThan(raw[1]! + 20);

  await setGrade({
    adjust: { exposure: -1, temperature: 0.6 },
    lut: { src: "film.cube" },
  });
  await expect
    .poll(async () => (await sample())[1]!)
    .toBeLessThan(raw[1]! - 20);
  const warm = await sample();
  const channelErrors = async () => {
    const { red, green, blue } = (await picturePixels(page, [0.21]))[0]!;
    return [red, green, blue].map((value, i) => Math.abs(value - warm[i]!));
  };
  await expect
    .poll(async () => Math.max(...(await channelErrors())))
    .toBeLessThanOrEqual(2);
  await info.attach("filmstrip colours", {
    body: JSON.stringify({
      raw,
      warm,
      viewerChannelErrors: await channelErrors(),
    }),
    contentType: "application/json",
  });

  // Sample every painted display frame between two grades. A screenshot after the second
  // grade settles would miss a flash of source colour during the replacement.
  const watcher = await shot.evaluateHandle((element) => {
    const samples: number[][] = [];
    const canvas = document.querySelector<HTMLCanvasElement>(".tl-bodies")!;
    const clip = element.getBoundingClientRect();
    const body = canvas.getBoundingClientRect();
    const x = Math.floor((clip.left - body.left + 15) * devicePixelRatio);
    const y = Math.floor((clip.bottom - body.top - 9) * devicePixelRatio);
    const ctx = canvas.getContext("2d")!;
    let raf = requestAnimationFrame(function sample() {
      samples.push([...ctx.getImageData(x, y, 1, 1).data]);
      raf = requestAnimationFrame(sample);
    });
    return { samples, stop: () => cancelAnimationFrame(raf) };
  });
  const aroundEdit = [];
  try {
    await setGrade({ adjust: { exposure: -0.45, temperature: -0.55 } });
    await expect
      .poll(async () => (await sample())[1]!)
      .toBeGreaterThan(warm[1]! + 15);
    aroundEdit.push(...(await watcher.evaluate(({ samples }) => samples)));
  } finally {
    await watcher.evaluate(({ stop }) => stop());
    await watcher.dispose();
  }
  const cool = await sample();
  expect(aroundEdit.length).toBeGreaterThan(0);
  expect(aroundEdit.every((value) => distance(value, raw) > 8)).toBe(true);

  await shot.click();
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => distance(await sample(), warm))
    .toBeLessThanOrEqual(2);
  await page.keyboard.press("Control+Shift+z");
  await expect
    .poll(async () => distance(await sample(), cool))
    .toBeLessThanOrEqual(2);
});

test("opening Colour brings its controls into view under a head that stays", async ({
  page,
  request,
}) => {
  const { project } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const head = inspector.locator("summary", { hasText: /^Colour/ });
  await head.click();
  await expect(
    inspector.getByRole("slider", { name: "Vibrance" }),
  ).toBeInViewport({ ratio: 1 });
  await inspector.getByText("Curves", { exact: true }).scrollIntoViewIfNeeded();
  await expect(head).toBeInViewport({ ratio: 1 });
});

test("cancelling a HyperFrames grade restores the paused source colours", async ({
  page,
  request,
}, info) => {
  const { project, steps } = await gradeProject(request, [
    "drawbox=x=0:y=0:w=iw/2:h=ih:color=lime:t=fill",
    "drawbox=x=iw/2:y=0:w=iw/2:h=ih:color=blue:t=fill",
    "drawbox=x=0:y=0:w=iw/2:h=ih:color=blue:t=fill:enable='gte(t,2)'",
    "drawbox=x=iw/2:y=0:w=iw/2:h=ih:color=lime:t=fill:enable='gte(t,2)'",
  ]);
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 29);
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const exposure = inspector.locator("label", { hasText: /^Exposure$/ });
  await exposure.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await exposure.boundingBox())!;
  const picture = page.locator(".edit-picture");
  const frame = page.frameLocator("iframe[data-live]");
  const source = frame.locator("video#a");
  const swatches = async (name?: string) => {
    const png = await picture.screenshot(
      name ? { path: info.outputPath(`${name}.png`) } : undefined,
    );
    return page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return [0.25, 0.75].map((position) =>
        Array.from(
          context.getImageData(
            Math.round(image.width * position),
            Math.round(image.height / 2),
            1,
            1,
          ).data,
        ).slice(0, 3),
      );
    }, png.toString("base64"));
  };
  const history = await steps();
  await expect(source).toHaveAttribute("data-cutroom-held", "");
  const before = await swatches("source");
  expect(before[0]![1]).toBeGreaterThan(230);
  expect(before[1]![2]).toBeGreaterThan(230);
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 - 200, y + height / 2, { steps: 8 });
  await expect.poll(async () => (await swatches())[0]![1]).toBeLessThan(110);
  const draft = await swatches("draft");

  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(source).not.toHaveAttribute("data-color-grading", /./);
  await expect(source).toHaveAttribute("data-cutroom-held", "");
  const after = await swatches("after-escape");
  await info.attach("source swatches", {
    body: JSON.stringify({ before, draft, after }),
    contentType: "application/json",
  });
  expect(after).toEqual(before);
  expect(await steps()).toBe(history);

  await seekFrame(page, 75);
  await expect.poll(() => swatches()).toEqual([...before].reverse());
  await expect(source).not.toHaveAttribute("data-cutroom-held", "");
  const holds = frame.locator("canvas[data-cutroom-video-hold]");
  await expect(holds).toHaveCount(1);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(holds).toHaveCount(0);
});

test("an authored grade can return to its previous value after cancelling a draft", async ({
  page,
  request,
}) => {
  const { project } = await gradeProject(request);
  const warm = JSON.stringify({ adjust: { temperature: 0.75 } });
  const cool = JSON.stringify({ adjust: { temperature: -0.75 } });
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      '<video id="a"',
      `<video id="a" data-color-grading='${warm}'`,
    ),
  );
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const source = page.frameLocator("iframe[data-live]").locator("video#a");
  const exposure = inspector.locator("label", { hasText: /^Exposure$/ });
  await exposure.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await exposure.boundingBox())!;
  await expect.poll(() => warmth(page)).toBeGreaterThan(20);
  const original = await centrePixel(page);

  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 - 200, y + height / 2, { steps: 4 });
  await expect
    .poll(async () => (await centrePixel(page)).green)
    .toBeLessThan(original.green - 20);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(source).toHaveAttribute("data-color-grading", warm);

  // A composition script changes the grade and then returns it to the saved value.
  const writeGrade = (value: string) =>
    source.evaluate(
      (element, grade) => element.setAttribute("data-color-grading", grade),
      value,
    );
  await writeGrade(cool);
  await expect.poll(() => warmth(page)).toBeLessThan(-20);
  await writeGrade(warm);
  await expect.poll(() => warmth(page)).toBeGreaterThan(20);
});

test("Exposure's value steps in hundredths of a stop from the keys and a label drag", async ({
  page,
  request,
}) => {
  const { project, steps, grade } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const field = inspector.getByRole("textbox", {
    name: "Exposure",
    exact: true,
  });
  await expect(field).toHaveAttribute(
    "title",
    /Up\/Down for 0\.01, Shift for 0\.1\./,
  );
  const original = await centrePixel(page);
  const history = await steps();

  await field.focus();
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => grade("a")).toEqual({ adjust: { exposure: 0.01 } });
  await page.keyboard.press("Shift+ArrowUp");
  await expect.poll(() => grade("a")).toEqual({ adjust: { exposure: 0.11 } });
  await field.blur();

  const label = inspector.locator("label", { hasText: /^Exposure$/ });
  const { x, y, width, height } = (await label.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + 10, y + height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => grade("a")).toEqual({ adjust: { exposure: 0.21 } });
  await expect(field).toHaveValue("0.21");
  expect(await steps()).toBe(history + 3);
  // A fifth of a stop brightens mid grey a little, far from white.
  await expect
    .poll(async () => (await centrePixel(page)).green)
    .toBeGreaterThan(original.green + 5);
  expect((await centrePixel(page)).green).toBeLessThan(original.green + 40);

  // Fields with a -100 to 100 range keep whole steps.
  const temperature = inspector.getByRole("textbox", {
    name: "Temperature",
    exact: true,
  });
  await temperature.focus();
  await page.keyboard.press("ArrowUp");
  await expect(temperature).toHaveValue("1");
});

test("a video grade and a clip zoom compose while dragging and switching between Aim and Result", async ({
  page,
  request,
}) => {
  const { project, steps } = await gradeProject(request, [
    "drawbox=x=400:y=80:w=140:h=100:color=white:t=fill",
  ]);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, 40);
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();

  await page.keyboard.press("h");
  await page.getByRole("radio", { name: "Clip", exact: true }).click();
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const at = (x: number, y: number) =>
    page.mouse.move(
      picture.x + x * picture.width,
      picture.y + y * picture.height,
    );
  await at(0.6, 0.2);
  await page.mouse.down();
  await at(0.85, 0.45);
  const beforeZoomSave = await page
    .locator(".edit-stage")
    .getAttribute("data-preview-ready");
  await page.mouse.up();
  await expect(page.locator(".edit-region-box")).toBeVisible();
  await page.getByRole("radio", { name: "Result" }).click();
  await expect
    .poll(async () => (await centrePixel(page)).green)
    .toBeGreaterThan(200);
  // The footage pipeline draws the zoom from the editor's timeline at once; the preview takes
  // the saved zoom a moment later, and the drag below must start from that document.
  await waitForPreview(page, { after: beforeZoomSave });

  const history = await steps();
  const frame = page.locator("iframe[data-live]");
  const src = await frame.getAttribute("src");
  const exposureSlider = inspector.getByRole("slider", { name: "Exposure" });
  await exposureSlider.scrollIntoViewIfNeeded();
  const exposure = (await exposureSlider.boundingBox())!;
  await page.mouse.move(
    exposure.x + exposure.width / 2,
    exposure.y + exposure.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    exposure.x + exposure.width * 0.25,
    exposure.y + exposure.height / 2,
  );
  await expect
    .poll(async () => (await centrePixel(page)).green)
    .toBeLessThan(200);
  await expect
    .poll(async () => (await centrePixel(page)).green)
    .toBeGreaterThan(95);
  expect(await steps()).toBe(history);
  await expect(frame).toHaveAttribute("src", src!);
  const beforeGradeSave = await page
    .locator(".edit-stage")
    .getAttribute("data-preview-ready");
  await page.mouse.up();
  await expect.poll(steps).toBe(history + 1);
  await waitForPreview(page, { after: beforeGradeSave });

  await page.getByRole("radio", { name: "Aim" }).click();
  await expect
    .poll(async () => (await centrePixel(page)).green)
    .toBeLessThan(90);
  await expect(page.locator(".edit-region-box")).toBeVisible();
  const aimSrc = await frame.getAttribute("src");
  const box = page.locator(".edit-region-box");
  const savedBox = await box.boundingBox();
  await at(0.725, 0.325);
  await page.mouse.down();
  await at(0.55, 0.6);
  await expect
    .poll(async () => (await box.boundingBox())?.x)
    .toBeLessThan(savedBox!.x - 20);
  expect(await steps()).toBe(history + 1);
  await expect(frame).toHaveAttribute("src", aimSrc!);
  await page.mouse.up();
  await expect.poll(steps).toBe(history + 2);
});

test("Colour drafts a grade into the viewer while a slider moves and saves one undo step when it lets go", async ({
  page,
  request,
}, info) => {
  test.setTimeout(120_000);
  const { project, steps, grade } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const colour = inspector.locator("details", {
    has: page.locator("summary", { hasText: /^Colour/ }),
  });
  await colour.locator("summary").click();
  await colour.getByRole("radio", { name: "This clip" }).click();
  // An ungraded clip's header says nothing.
  await expect(colour.locator("summary")).toHaveText("Colour");
  const neutral = await warmth(page);
  expect(Math.abs(neutral)).toBeLessThan(6);

  // Mid drag, the viewer is already warmer, from the same document, with nothing saved.
  const before = await steps();
  const document = await page.locator("iframe[data-live]").getAttribute("src");
  const slider = inspector.getByRole("slider", { name: "Temperature" });
  const number = inspector.getByRole("textbox", {
    name: "Temperature",
    exact: true,
  });
  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2, {
    steps: 6,
  });
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);
  // Past the end, the number reads the slider's maximum before anything is saved.
  await page.mouse.move(box.x + box.width * 1.2, box.y + box.height / 2, {
    steps: 4,
  });
  await expect(number).toHaveValue("100");
  expect(await steps()).toBe(before);
  expect(await page.locator("iframe[data-live]").getAttribute("src")).toBe(
    document,
  );
  await page.mouse.up();
  await expect.poll(steps).toBe(before + 1);
  const saved = await grade("a");
  expect(saved).toMatchObject({ adjust: { temperature: expect.any(Number) } });
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);
  await expect(number).toHaveValue("100");
  await expect(colour.locator("summary")).toHaveText("ColourOn");

  // Escape during a label scrub puts the saved number back.
  const label = inspector.locator("label", { hasText: /^Temperature$/ });
  const handle = (await label.boundingBox())!;
  await page.mouse.move(handle.x + 4, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x - 60, handle.y + handle.height / 2, {
    steps: 6,
  });
  await expect(number).not.toHaveValue("100");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(number).toHaveValue("100");

  // Shift+D shows the source until it is pressed again; the grade stays saved.
  await page.keyboard.press("Shift+D");
  await expect(colour.locator("summary")).toHaveText("ColourBypassed");
  await expect.poll(() => warmth(page)).toBeLessThan(neutral + 6);
  await page.keyboard.press("Shift+D");
  await expect(colour.locator("summary")).toHaveText("ColourOn");
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);

  // Arrow keys on a focused slider step it, and a run of presses saves once.
  const contrast = inspector.getByRole("slider", { name: "Contrast" });
  const stepping = await steps();
  await contrast.focus();
  for (let press = 0; press < 3; press++) await contrast.press("ArrowRight");
  await expect
    .poll(async () => (await grade("a"))?.adjust)
    .toMatchObject({
      contrast: 0.03,
    });
  expect(await steps()).toBe(stepping + 1);

  // Double-clicking a label resets that control in one step.
  const reset = await steps();
  await inspector.locator("label", { hasText: /^Temperature$/ }).dblclick();
  await expect.poll(steps).toBe(reset + 1);
  await expect
    .poll(async () => (await grade("a"))?.adjust)
    .toEqual({
      contrast: 0.03,
    });

  // A .cube from disk becomes the clip's LUT.
  const cube = info.outputPath("Warm Film.cube");
  await writeFile(
    cube,
    `LUT_3D_SIZE 2\n${[0, 1]
      .flatMap((b) =>
        [0, 1].flatMap((g) => [0, 1].map((r) => `${r} ${g} ${b * 0.8}`)),
      )
      .join("\n")}\n`,
  );
  await inspector.getByRole("combobox", { name: "LUT", exact: true }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("option", { name: "Import .cube…" }).click();
  await (await chooser).setFiles(cube);
  await expect
    .poll(async () => (await grade("a"))?.lut)
    .toEqual({ src: "luts/warm-film.cube", intensity: 1 });
  await expect(
    inspector.getByRole("combobox", { name: "LUT", exact: true }),
  ).toHaveText("Warm Film");

  // Copy the grade from A and paste it onto B, in one step.
  await page.locator('.tl-lanes [data-clip="a"]').click({ button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Copy grade" }).click();
  await page.locator('.tl-lanes [data-clip="b"]').click({ button: "right" });
  await openMenuGroup(page, "Look");
  const pasting = await steps();
  await page.getByRole("menuitem", { name: "Paste grade" }).click();
  await expect.poll(steps).toBe(pasting + 1);
  expect(await grade("b")).toEqual(await grade("a"));
});

test("an undo pressed as soon as an image's colour saves puts the picture back too", async ({
  page,
  request,
}) => {
  const { project, grade } = await gradeProject(request);
  const index = join(project.path, "index.html");
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-i", join(project.path, "grey.mp4")],
    ...["-frames:v", "1", join(project.path, "grey.png")],
  ]);
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<video id="a" class="clip" muted src="grey.mp4"([^>]*)><\/video>/,
      '<img id="a" class="clip" src="grey.png"$1>',
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const section = page.locator(".inspector-color");
  await section.locator("summary").click();
  await section.getByRole("radio", { name: "This clip" }).click();
  const neutral = await warmth(page);
  const temperature = section.getByRole("slider", { name: "Temperature" });
  await temperature.focus();
  await temperature.press("End");
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);
  await expect.poll(() => grade("a")).not.toBeNull();
  await page.keyboard.press("Control+z");
  await expect.poll(() => grade("a")).toBeNull();
  await expect.poll(() => warmth(page)).toBeLessThan(neutral + 6);
});

test("a vignette darkens edges while dragging, then copies and resets as one grade", async ({
  page,
  request,
}) => {
  const { project, grade, steps } = await gradeProject(request, [], true);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const a = page.locator('.tl-lanes [data-clip="a"]');
  const b = page.locator('.tl-lanes [data-clip="b"]');
  await a.click();
  const section = page.locator(".inspector-color");
  await section.locator("summary").click();
  await section.getByRole("radio", { name: "This clip" }).click();
  const slider = section.getByRole("slider", { name: "Vignette", exact: true });
  await slider.scrollIntoViewIfNeeded();
  const edge = async () => {
    const [side, centre] = await picturePixels(page, [0.08, 0.5]);
    return centre!.red - side!.red;
  };
  await expect.poll(edge).toBeLessThan(5);
  const before = await steps();
  const { x, y, width, height } = (await slider.boundingBox())!;
  await page.mouse.move(x + 4, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.8, y + height / 2, { steps: 6 });
  await expect.poll(edge).toBeGreaterThan(55);
  expect(await grade("a")).toBeNull();
  await page.mouse.up();
  await expect.poll(steps).toBe(before + 1);
  const saved = await grade("a");
  expect(saved).toMatchObject({ details: { vignette: expect.any(Number) } });
  await historyStep(page, "Undo");
  await expect.poll(edge).toBeLessThan(5);
  await historyStep(page, "Redo");
  await expect.poll(edge).toBeGreaterThan(55);
  await a.click({ button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Copy grade" }).click();
  await b.click({ button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Paste grade" }).click();
  await expect.poll(() => grade("b")).toEqual(saved);
  await section
    .getByRole("button", { name: "Reset grade", exact: true })
    .click();
  await expect.poll(() => grade("b")).toBeNull();
});

test("a grade draft, paste, reset and history keep each shot's own effects", async ({
  page,
  request,
}) => {
  const { project, grade } = await gradeProject(request);
  const path = join(project.path, "index.html");
  const a = serializeHfColorGrading({ effects: { scanlines: 0.6 } });
  const b = serializeHfColorGrading({
    details: { grain: 0.3 },
    adjust: { tint: 0.25 },
  });
  await writeFile(
    path,
    (await readFile(path, "utf8"))
      .replace('id="a"', `id="a" data-color-grading='${a}'`)
      .replace('id="b"', `id="b" data-color-grading='${b}'`),
  );
  const saved = async (id: string) => {
    const { document } = parseHTML(await readFile(path, "utf8"));
    return JSON.parse(
      document.getElementById(id)!.getAttribute("data-color-grading")!,
    );
  };
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const first = page.locator('.tl-lanes [data-clip="a"]');
  const second = page.locator('.tl-lanes [data-clip="b"]');
  await first.click();
  const colour = page.locator(".inspector-color");
  await colour.locator("summary").click();
  await expect(colour.getByRole("radio", { name: "This clip" })).toBeChecked();
  const slider = colour.getByRole("slider", { name: "Exposure" });
  // Opening the section moves it up the panel a frame later. Hover waits for the slider to hold still.
  await slider.hover();
  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height / 2);
  const draft = page.frameLocator("iframe[data-live]").locator("video#a");
  await expect
    .poll(
      async () =>
        JSON.parse((await draft.getAttribute("data-color-grading"))!).adjust
          .exposure,
    )
    .toBeGreaterThan(0);
  await expect(draft).toHaveAttribute("data-color-grading", /"scanlines":0\.6/);
  await page.mouse.up();
  await expect
    .poll(() => grade("a"))
    .toMatchObject({ adjust: { exposure: expect.any(Number) } });
  expect((await saved("a")).effects.scanlines).toBe(0.6);
  await first.click({ button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Copy grade" }).click();
  await second.click({ button: "right" });
  await openMenuGroup(page, "Look");
  await page.getByRole("menuitem", { name: "Paste grade" }).click();
  const copied = await grade("a");
  await expect.poll(() => grade("b")).toEqual(copied);
  expect(await saved("b")).toMatchObject({
    details: { grain: 0.3 },
    effects: { scanlines: 0 },
  });
  await colour
    .getByRole("button", { name: "Reset grade", exact: true })
    .click();
  await expect.poll(() => grade("b")).toBeNull();
  expect((await saved("b")).details.grain).toBe(0.3);
  await historyStep(page, "Undo");
  await expect.poll(() => grade("b")).toEqual(copied);
  await historyStep(page, "Redo");
  await expect.poll(() => grade("b")).toBeNull();
  expect((await saved("b")).details.grain).toBe(0.3);
});

test("the Preset menu shows each look on the picture as choosing it draws it", async ({
  page,
  request,
}) => {
  const { project } = await gradeProject(request, [
    "drawbox=color=0xb07850:t=fill",
  ]);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const preset = inspector.getByRole("combobox", { name: "Preset" });
  /** The colour in the middle of an option's picture, once it is drawn. */
  const shown = async (name: string) => {
    const picture = page.getByRole("option", { name }).locator("canvas");
    await expect(picture).toHaveJSProperty("height", 90);
    return picture.evaluate((canvas: HTMLCanvasElement) => [
      ...canvas
        .getContext("2d")!
        .getImageData(canvas.width / 2, canvas.height / 2, 1, 1)
        .data.slice(0, 3),
    ]);
  };
  const viewer = async () => {
    const { red, green, blue } = await centrePixel(page);
    return [red, green, blue];
  };
  const apart = (a: number[], b: number[]) =>
    Math.max(...a.map((value, at) => Math.abs(value - b[at]!)));

  await page.locator('.tl-lanes [data-clip="a"]').click();
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  await inspector.getByRole("radio", { name: "This clip" }).click();
  const plain = await viewer();
  await preset.click();
  expect(apart(await shown("Neutral"), plain)).toBeLessThan(5);
  const warm = await shown("Warm Daylight");
  const bright = await shown("Bright Pop");
  expect(apart(warm, plain)).toBeGreaterThan(10);

  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Skin Soft" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(preset).toHaveText("Warm Daylight");
  await expect.poll(async () => apart(await viewer(), warm)).toBeLessThan(5);

  await preset.click();
  await page.getByRole("option", { name: "Bright Pop" }).click();
  await expect.poll(async () => apart(await viewer(), bright)).toBeLessThan(5);

  // The timeline's look starts from the clip beneath it, with that clip's own grade.
  await page.locator(".tl-scroll").click({ position: { x: 700, y: 250 } });
  await inspector.locator("summary", { hasText: /^Look/ }).click();
  await preset.click();
  expect(apart(await shown("Neutral"), bright)).toBeLessThan(5);
  const mono = await shown("Mono Clean");
  await page.getByRole("option", { name: "Mono Clean" }).click();
  await expect.poll(async () => apart(await viewer(), mono)).toBeLessThan(5);
});

test("a Colour preset writes its basic correction in one undo step, as timeline_edit does", async ({
  page,
  request,
  baseURL,
}) => {
  const { project, steps, grade } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  await inspector.getByRole("radio", { name: "This clip" }).click();
  const preset = inspector.getByRole("combobox", { name: "Preset" });
  await expect(preset).toHaveText("Neutral");
  const neutral = await warmth(page);

  const before = await steps();
  await preset.click();
  await expect(page.getByRole("option", { name: "Vintage Wash" })).toHaveCount(
    0,
  );
  await page.getByRole("option", { name: "Warm Daylight" }).click();
  await expect.poll(steps).toBe(before + 1);
  expect(await grade("a")).toEqual({
    adjust: {
      exposure: 0.06,
      contrast: 0.07,
      highlights: -0.06,
      shadows: 0.08,
      temperature: 0.18,
      saturation: 0.08,
    },
  });
  await expect(preset).toHaveText("Warm Daylight");
  await expect(
    inspector.getByRole("textbox", { name: "Temperature", exact: true }),
  ).toHaveValue("18");
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 5);

  // A slider moved away from the preset's value reads as Custom.
  const contrast = inspector.getByRole("slider", { name: "Contrast" });
  await contrast.focus();
  await contrast.press("ArrowRight");
  await expect(preset).toHaveText("Custom");

  await historyStep(page, "Undo");
  await expect(preset).toHaveText("Warm Daylight");
  await historyStep(page, "Undo");
  await expect(preset).toHaveText("Neutral");
  await expect.poll(() => grade("a")).toBeNull();

  // An agent applies the same preset by name.
  const client = new Client({ name: "grade-presets-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const { revision } = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: revision,
        commands: [
          { type: "setClip", clipId: "a", grade: { preset: "mono-clean" } },
        ],
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  } finally {
    await client.close();
  }
  await expect(preset).toHaveText("Mono Clean");
  await expect
    .poll(async () => (await grade("a"))?.adjust)
    .toEqual({
      contrast: 0.12,
      highlights: -0.04,
      shadows: 0.04,
      blacks: -0.08,
      saturation: -1,
    });
});

test("the Look section says when a look is on and stays open across selections", async ({
  page,
  request,
}) => {
  const { project } = await gradeProject(request);
  const route = "/api/cutroom/projects/" + project.id;
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const look = inspector.locator("details", {
    has: page.locator("summary", { hasText: /^Look/ }),
  });
  // Closed, it still says whether a look is set.
  await expect(look).not.toHaveAttribute("open");
  await expect(look.locator("summary")).toHaveText("Look");
  const view = TimelineViewSchema.parse(
    await (await request.get(route + "/timeline")).json(),
  );
  const edit = await request.post(route + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [{ type: "setLook", grade: { adjust: { contrast: 0.2 } } }],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  await expect(look.locator("summary")).toHaveText("LookOn");

  const heading = look.locator("summary");
  await heading.click();
  const contrast = look.getByRole("slider", { name: "Contrast" });
  await expect(contrast).toHaveValue("20");

  // Closing before the keyboard save timer fires must keep the last step.
  await contrast.press("ArrowRight");
  await heading.click();
  await expect(look).not.toHaveAttribute("open");
  await heading.click();
  await expect(contrast).toHaveValue("21");
  await page.locator('.tl-lanes [data-clip="a"]').click();
  await expect(look).toHaveCount(0);
  // A press on empty timeline clears the selection.
  const lanes = (await page.locator(".tl-lanes").boundingBox())!;
  await page.mouse.click(lanes.x + 20, lanes.y + lanes.height - 8);
  await expect(look).toHaveAttribute("open");
  await expect(contrast).toHaveValue("21");
  await expect(
    look.getByRole("combobox", { name: "LUT", exact: true }),
  ).toBeVisible();
});

test("Colour keeps the source target in view and identifies a clip with its own grade", async ({
  browser,
  request,
}) => {
  const { project, grade } = await gradeProject(request, [], true);
  const page = await browser.newPage({
    viewport: { width: 1366, height: 768 },
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await page.keyboard.press("g");
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const colour = page.locator(".inspector-color");
  await colour.locator("summary").click();
  const source = colour.getByRole("radio", { name: "Whole file: grey.mp4" });
  await expect(source).toBeChecked();
  await source.press("ArrowLeft");
  await expect(colour.getByRole("radio", { name: "This clip" })).toBeChecked();
  const temperature = colour.getByRole("textbox", { name: "Temperature" });
  await temperature.fill("60");
  await temperature.press("Enter");
  await expect.poll(() => grade("a")).toEqual({ adjust: { temperature: 0.6 } });

  await source.click();
  await expect(colour.getByRole("status")).toHaveText("Clip grade kept");
  await temperature.fill("-60");
  await temperature.press("Enter");
  await expect
    .poll(() => grade("b"))
    .toEqual({ adjust: { temperature: -0.6 } });
  expect(await grade("a")).toEqual({ adjust: { temperature: 0.6 } });
  await colour.getByRole("textbox", { name: "Vibrance" }).click();
  await expect(source).toBeInViewport({ ratio: 1 });
  await expect(colour.getByRole("status")).toBeInViewport({ ratio: 1 });
  await page.locator('.tl-lanes [data-clip="b"]').click();
  await expect(source).toBeChecked();
  await expect(colour.getByRole("status")).toHaveCount(0);
  const reset = colour.getByRole("button", {
    name: "Reset grade",
    exact: true,
  });
  await expect(reset).toBeEnabled();
  await colour.getByRole("radio", { name: "This clip" }).click();
  await expect(reset).toBeDisabled();
  await page.close();
});

test("the open LUT picker follows the project's cube files", async ({
  page,
  request,
}) => {
  const { project } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const colour = page.locator(".inspector-color");
  await colour.locator("summary").click();
  await colour.getByRole("combobox", { name: "LUT", exact: true }).click();
  const first = page.getByRole("option", { name: "Camera A" });
  const next = page.getByRole("option", { name: "Camera B" });
  const path = join(project.path, "luts", "camera.cube");
  await mkdir(join(project.path, "luts"), { recursive: true });
  const cube = `TITLE "Camera A"\nLUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n`;
  await writeFile(path, cube);
  await expect(first).toBeVisible();
  await writeFile(path, cube.replace("Camera A", "Camera B"));
  await expect(next).toBeVisible();
  await expect(first).toHaveCount(0);
  await unlink(path);
  await expect(next).toHaveCount(0);
  await expect(page.getByRole("option", { name: "None" })).toBeVisible();
});

test("the RGB parade shows black and white on the grid lines", async ({
  page,
  request,
}) => {
  const { project } = await gradeProject(
    request,
    [
      "drawbox=w=iw/2:color=black:t=fill",
      "drawbox=x=iw/2:w=iw/2:color=white:t=fill",
    ],
    true,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await page.keyboard.press("g");
  const parade = page.getByRole("img", { name: "RGB parade" });
  await expect
    .poll(() =>
      parade.evaluate((canvas: HTMLCanvasElement) => {
        const ctx = canvas.getContext("2d")!;
        const width = canvas.width / 3;
        return [0, 1, 2].map((channel) => {
          const visible = (x: number, y: number) => {
            const pixel = ctx.getImageData(x, y, 1, 1).data;
            return (
              pixel[channel]! > pixel[(channel + 1) % 3]! &&
              pixel[channel]! > pixel[(channel + 2) % 3]!
            );
          };
          return {
            black: visible((channel + 0.25) * width, canvas.height - 1),
            white: visible((channel + 0.75) * width, 0),
          };
        });
      }),
    )
    .toEqual(Array(3).fill({ black: true, white: true }));
});

test("Match grades every piece from a still and keeps earlier looks through undo and redo", async ({
  page,
  request,
  baseURL,
}, info) => {
  const { project, steps, grade } = await gradeProject(
    request,
    [
      "drawbox=x=200:y=60:w=240:h=240:color=0xcf8865:t=fill",
      "lutyuv=u=val+9:v=val-6",
    ],
    true,
  );
  const luts = join(project.path, "luts");
  await mkdir(luts, { recursive: true });
  const custom = join(luts, "match-grey.cube");
  const warm = `LUT_3D_SIZE 2
0.03 0 0
1 0 0
0.03 1 0
1 1 0
0.03 0 0.96
1 0 0.96
0.03 1 0.96
1 1 0.96
`;
  await writeFile(custom, warm);
  const still = join(project.path, "reference.png");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-i",
    join(project.path, "grey.mp4"),
    "-frames:v",
    "1",
    "-vf",
    `lutyuv=u=val-9:v=val+6,scale=in_color_matrix=bt709,format=rgb24,lut3d=${custom}`,
    still,
  ]);
  const { stdout } = await promisify(execFile)(
    "ffmpeg",
    ["-v", "error", "-i", still, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { encoding: "buffer" },
  );
  const columns = [0.5, 0.1];
  const reference = columns.map((x) => {
    const offset = 3 * (180 * 640 + 640 * x);
    return [...stdout.subarray(offset, offset + 3)];
  });
  await page.addInitScript(() =>
    localStorage.setItem("cutroom.footagePipeline", "true"),
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await page.locator('.tl-lanes [data-clip="a"]').click();
  await page
    .getByRole("complementary", { name: "Inspector" })
    .locator("summary", { hasText: /^Colour/ })
    .click();
  await expect(
    page.getByRole("radio", { name: "Whole file: grey.mp4" }),
  ).toBeChecked();
  await page.keyboard.press("g");
  const parade = page.getByRole("img", { name: "RGB parade" });
  await expect(parade).toBeVisible();
  const samples = async () =>
    (await picturePixels(page, columns)).map(({ red, green, blue }) => [
      red,
      green,
      blue,
    ]);
  const before = await samples();
  const traces = () =>
    parade.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  const original = await traces();
  const count = await steps();
  await page.getByRole("combobox", { name: "Match" }).click();
  await page.getByRole("option", { name: "reference.png" }).click();
  const first = { lut: { src: "luts/match-grey-2.cube" } };
  await expect.poll(() => grade("b")).toEqual(first);
  expect(await steps()).toBe(count + 1);
  await expect.poll(traces).not.toBe(original);
  const error = (values: number[][]) =>
    Math.max(
      ...values.flatMap((rgb, i) =>
        rgb.map((v, j) => Math.abs(v - reference[i][j])),
      ),
    );
  expect(error(before)).toBeGreaterThan(10);
  await expect.poll(async () => error(await samples())).toBeLessThanOrEqual(4);
  await info.attach("Match", {
    body: JSON.stringify({ before, reference, after: await samples() }),
    contentType: "application/json",
  });
  const bytes = await readFile(join(project.path, first.lut.src));
  await historyStep(page, "Undo");
  await expect.poll(() => grade("a")).toBeNull();
  await expect.poll(samples).toEqual(before);
  await historyStep(page, "Redo");
  await expect.poll(() => grade("a")).toEqual(first);
  await page.getByRole("combobox", { name: "Preset" }).click();
  await page.getByRole("option", { name: "Warm Daylight" }).click();
  await expect.poll(async () => (await grade("a"))?.adjust).toBeDefined();
  const prior = await grade("a");
  const second = { lut: { src: "luts/match-grey-3.cube" } };
  const client = new Client({ name: "grade-match-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const result = await client.callTool({
      name: "grade_match",
      arguments: {
        projectId: project.id,
        src: "grey.mp4",
        reference: "reference.png",
      },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      result: {
        path: "luts/match-grey-3.cube",
        anchors: {
          skin: {
            before: { L: expect.any(Array) },
            after: { L: expect.any(Array) },
          },
          rest: {
            before: { a: expect.any(Number) },
            after: { a: expect.any(Number) },
          },
        },
      },
    });
    await info.attach("MCP", {
      body: JSON.stringify(result.structuredContent),
      contentType: "application/json",
    });
    expect(await grade("a")).toEqual(second);
    for (const [name, look] of [
      ["history_undo", prior],
      ["history_redo", second],
    ] as const) {
      const change = await client.callTool({
        name,
        arguments: { projectId: project.id },
      });
      expect(change.isError, JSON.stringify(change.content)).not.toBe(true);
      expect(await grade("a")).toEqual(look);
    }
  } finally {
    await client.close();
  }
  await page.reload();
  await waitForPreview(page);
  expect(await grade("a")).toEqual(second);
  expect(await readFile(custom, "utf8")).toBe(warm);
  expect(await readFile(join(project.path, first.lut.src))).toEqual(bytes);
});

test("the footage pipeline draws a grade draft and bypass from the same paused frame", async ({
  page,
  request,
}) => {
  const { project, steps } = await gradeProject(request, [], true);
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  const neutral = await warmth(page);
  const before = await steps();
  const frame = page.locator("iframe[data-live]");
  const src = await frame.getAttribute("src");
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  await inspector.getByRole("radio", { name: "This clip" }).click();
  const slider = inspector.getByRole("slider", { name: "Temperature" });
  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(frame).toHaveAttribute("src", src!);
  expect(await steps()).toBe(before);
  await page.mouse.up();
  await expect.poll(steps).toBe(before + 1);
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);

  await page.keyboard.press("Shift+D");
  await expect.poll(() => warmth(page)).toBeLessThan(neutral + 5);
  await page.keyboard.press("Shift+D");
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);

  await seekFrame(page, 75);
  await expect(page.locator(".edit-pipeline")).toHaveAttribute(
    "data-frame",
    "75",
  );
  await expect.poll(() => warmth(page)).toBeLessThan(neutral + 5);
  await seekFrame(page, 15);
  await expect(page.locator(".edit-pipeline")).toHaveAttribute(
    "data-frame",
    "15",
  );
  await expect.poll(() => warmth(page)).toBeGreaterThan(neutral + 20);

  await expect(
    page
      .locator("iframe[data-live]")
      .contentFrame()
      .locator("[data-hf-color-grading-canvas]"),
  ).toHaveCount(0);
});

test("the pipeline's 33-point grade matches export on swatches and a luma ramp", async ({
  page,
  request,
}) => {
  const swatches = [
    "303030",
    "c0c0c0",
    "842c91",
    "c04048",
    "be9f53",
    "489e65",
    "4387ac",
    "753969",
  ];
  const { project } = await gradeProject(
    request,
    [
      ...swatches.map(
        (colour, index) =>
          `drawbox=x=${index * 80}:y=0:w=80:h=360:color=0x${colour}:t=fill`,
      ),
      "geq=lum='if(lt(Y,120),16+219*X/(W-1),lum(X,Y))':cb='if(lt(Y,60),128,cb(X,Y))':cr='if(lt(Y,60),128,cr(X,Y))'",
    ],
    true,
  );
  const file = join(project.path, "index.html");
  const grade = {
    adjust: { temperature: 0.25, contrast: 0.16, exposure: 0.05 },
    curves: {
      master: [
        [0, 0],
        [0.25, 0.18],
        [0.72, 0.8],
        [1, 1],
      ],
    },
    lut: { src: "look.cube", intensity: 0.8 },
  };
  const look = [0, 1].flatMap((b) =>
    [0, 1].flatMap((g) =>
      [0, 1].map(
        (r) => `${r * 0.9 + 0.04} ${g * 0.92} ${b * 0.8 + 0.1 * (1 - r)}`,
      ),
    ),
  );
  await writeFile(
    join(project.path, "look.cube"),
    `LUT_3D_SIZE 2\n${look.join("\n")}\n`,
  );
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(
      '<video id="a"',
      `<video id="a" data-color-grading='${JSON.stringify(grade)}'`,
    ),
  );
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "true");
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await seekFrame(page, 15);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  await expect(page.locator(".edit-pipeline")).toHaveAttribute(
    "data-frame",
    "15",
  );
  const swatchPoints = swatches.map((_, index) => ({
    x: index * 80 + 40,
    y: 180,
  }));
  const rampPoints = Array.from({ length: 16 }, (_, index) => ({
    x: index * 40 + 20,
    y: 60,
  }));
  const points = [...swatchPoints, ...rampPoints];
  const png = await page.locator(".edit-picture").screenshot();
  const preview = await page.evaluate(
    async ({ data, points }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return points.map(({ x, y }) =>
        Array.from(
          context
            .getImageData(
              Math.floor((x * image.width) / 640),
              Math.floor((y * image.height) / 360),
              1,
              1,
            )
            .data.slice(0, 3),
        ),
      );
    },
    { data: png.toString("base64"), points },
  );
  const response = await request.post(`/api/projects/${project.id}/export`, {
    data: {
      range: { start: 0, end: 1 },
      quality: "high",
      directory: project.path,
      filename: "graded.mp4",
    },
  });
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await response.json());
  expect(
    await (await request.get(`/api/render/${jobId}/progress`)).text(),
  ).toContain('"status":"complete"');
  const { stdout } = await promisify(execFile)(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      join(project.path, "graded.mp4"),
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-vf",
      "scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgb24",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 1024 * 1024 },
  );
  const offsets = (from: number, to: number) =>
    points
      .slice(from, to)
      .flatMap(({ x, y }, index) =>
        preview[from + index]!.map((value, channel) =>
          Math.abs(value - stdout[(y * 640 + x) * 3 + channel]!),
        ),
      );

  for (const [name, errors] of [
    // Test both independently so one pattern cannot average out the other.
    ["swatches", offsets(0, swatchPoints.length)],
    ["luma ramp", offsets(swatchPoints.length, points.length)],
  ] as const) {
    const mean = errors.reduce((sum, delta) => sum + delta, 0) / errors.length;
    const max = Math.max(...errors);
    console.log(
      `Grade ${name} differ from export by ${mean.toFixed(2)} levels on average, max ${max}.`,
    );
    expect(mean, `${name} mean colour error, max ${max}`).toBeLessThan(1.6);
    expect(
      max,
      `${name} max colour error, mean ${mean.toFixed(2)}`,
    ).toBeLessThanOrEqual(6);
  }
});
test("Curves add, move and remove points on each channel, drafting while they move", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { project, steps, grade } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  await inspector
    .locator("details", {
      has: page.locator("summary", { hasText: /^Colour/ }),
    })
    .locator("summary")
    .click();
  const plot = inspector.getByRole("group", { name: "Master curve" });
  await plot.scrollIntoViewIfNeeded();
  const box = (await plot.boundingBox())!;
  const brightness = async () => {
    const png = await page.locator("iframe[data-live]").screenshot();
    return page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return context.getImageData(image.width >> 1, image.height >> 1, 1, 1)
        .data[1]!;
    }, png.toString("base64"));
  };
  const grey = await brightness();

  // Pressing the line at mid grey adds a point there; dragging it up brightens the picture.
  const before = await steps();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.3, {
    steps: 5,
  });
  await expect.poll(brightness).toBeGreaterThan(grey + 25);
  expect(await steps()).toBe(before);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    "**/api/cutroom/projects/*/commands",
    async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  try {
    await page.mouse.up();
    await expect.poll(steps).toBe(before + 1);
    const master = (await grade("a"))?.curves as { master: number[][] };
    expect(master.master).toHaveLength(3);
    expect(master.master[1]![1]).toBeGreaterThan(0.6);

    // Remove the point before the editor receives the answer for adding it.
    await inspector.getByRole("slider", { name: "Master point 2" }).dblclick();
  } finally {
    release();
  }
  await expect.poll(steps).toBe(before + 2);
  await expect.poll(async () => (await grade("a"))?.curves ?? null).toBeNull();

  // The red channel's curve is its own.
  await inspector.getByRole("radio", { name: "Red" }).click();
  const red = inspector.getByRole("group", { name: "Red curve" });
  const redBox = (await red.boundingBox())!;
  await page.mouse.move(
    redBox.x + redBox.width / 2,
    redBox.y + redBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    redBox.x + redBox.width / 2,
    redBox.y + redBox.height * 0.6,
    {
      steps: 3,
    },
  );
  await page.mouse.up();
  await expect
    .poll(async () => Object.keys((await grade("a"))?.curves ?? {}))
    .toEqual(["red"]);
});

test("colour wheels draft, cancel and save independently for each tonal range", async ({
  page,
  request,
}, info) => {
  const { project, steps, grade } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const wheel = inspector.getByRole("group", { name: "Midtones colour wheel" });
  await wheel.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await wheel.boundingBox())!;
  const drag = async () => {
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width * 0.85, y + height / 2, { steps: 5 });
  };
  const before = await steps();
  const grey = await warmth(page);
  await page.screenshot({ path: info.outputPath("neutral.png") });
  await drag();
  await expect.poll(() => warmth(page)).toBeGreaterThan(grey + 20);
  expect(await grade("a")).toBeNull();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(() => warmth(page)).toBeLessThan(grey + 6);
  expect(await steps()).toBe(before);

  await drag();
  await page.mouse.up();
  await expect.poll(steps).toBe(before + 1);
  await expect.poll(() => warmth(page)).toBeGreaterThan(grey + 20);
  const midtones = z
    .object({
      hue: z.number(),
      amount: z.number(),
      level: z.number().optional(),
    })
    .parse(
      z.object({ midtones: z.unknown() }).parse((await grade("a"))?.wheels)
        .midtones,
    );
  expect(midtones.amount).toBeCloseTo(0.7, 1);
  expect(midtones.hue < 2 || midtones.hue > 358).toBe(true);
  await page.screenshot({ path: info.outputPath("midtones.png") });
  await inspector.getByRole("combobox", { name: "Colour wheels" }).click();
  await page.getByRole("option", { name: "Highlights" }).click();
  const hue = inspector.getByRole("textbox", { name: "Hue", exact: true });
  const amount = inspector.getByRole("textbox", {
    name: "Amount",
    exact: true,
  });
  await hue.fill("220°");
  await hue.press("Enter");
  await amount.fill("25%");
  await amount.press("Enter");
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toEqual({
      midtones,
      highlights: { hue: 220, amount: 0.25 },
    });
  await inspector
    .getByRole("button", { name: "Reset highlights wheel" })
    .click();
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toEqual({ midtones });
  await expect(hue).toHaveValue("0°");
  await historyStep(page, "Undo");
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toEqual({
      midtones,
      highlights: { hue: 220, amount: 0.25 },
    });
});

test("a wheel preserves concurrent fields and cancels if the Inspector closes", async ({
  page,
  request,
}) => {
  const { project, grade, steps } = await gradeProject(request);
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  await inspector.getByRole("radio", { name: "This clip" }).click();
  const wheel = inspector.getByRole("group", { name: "Midtones colour wheel" });
  const drag = async () => {
    await wheel.scrollIntoViewIfNeeded();
    const bounds = (await wheel.boundingBox())!;
    await page.mouse.move(
      bounds.x + bounds.width * 0.82,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.down();
  };
  await drag();
  const level = inspector.getByRole("textbox", { name: "Level", exact: true });
  const revision = z
    .object({ revision: z.string() })
    .parse(await (await request.get(`${api}/timeline`)).json()).revision;
  const external = await request.post(`${api}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        {
          type: "setClip",
          clipId: "a",
          grade: {
            wheels: { midtones: { level: 0.42 } },
          },
        },
      ],
    },
  });
  expect(external.ok(), await external.text()).toBe(true);
  await expect(level).toHaveValue("42%");
  await page.mouse.up();
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toMatchObject({
      midtones: { amount: expect.any(Number), level: 0.42 },
    });

  const beforeClose = await steps();
  const saved = await grade("a");
  await drag();
  await page
    .getByRole("button", { name: "Inspector", exact: true })
    .press("Enter");
  await expect(inspector).toBeHidden();
  await page.mouse.up();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await expect(wheel).toBeVisible();
  expect(await steps()).toBe(beforeClose);
  expect(await grade("a")).toEqual(saved);

  await inspector.getByRole("button", { name: "Reset midtones wheel" }).click();
  await expect.poll(() => grade("a")).toBeNull();
  const arrived = Promise.withResolvers<void>();
  const continueSave = Promise.withResolvers<void>();
  await page.route(
    "**/commands",
    async (route) => {
      arrived.resolve();
      await continueSave.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const amount = inspector.getByRole("textbox", {
    name: "Amount",
    exact: true,
  });
  const hue = inspector.getByRole("textbox", { name: "Hue", exact: true });
  try {
    await amount.fill("25%");
    await amount.press("Enter");
    await arrived.promise;
    await hue.fill("220°");
    await hue.press("Enter");
  } finally {
    continueSave.resolve();
  }
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toEqual({
      midtones: { hue: 220, amount: 0.25 },
    });
});

test("a wheel keeps a typed hue across a level edit and skips an unchanged drag", async ({
  page,
  request,
}) => {
  const { project, grade, steps } = await gradeProject(request);
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  await inspector.getByRole("radio", { name: "This clip" }).click();
  const wheel = inspector.getByRole("group", { name: "Midtones colour wheel" });
  const hue = inspector.getByRole("textbox", { name: "Hue", exact: true });
  const level = inspector.getByRole("textbox", { name: "Level", exact: true });
  const setLevel = async (level: number) => {
    const revision = z
      .object({ revision: z.string() })
      .parse(await (await request.get(`${api}/timeline`)).json()).revision;
    const response = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [
          {
            type: "setClip",
            clipId: "a",
            grade: {
              wheels: { midtones: { level } },
            },
          },
        ],
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };

  await hue.fill("220°");
  await hue.press("Enter");
  await setLevel(0.42);
  await expect(level).toHaveValue("42%");
  const amount = inspector.getByRole("textbox", {
    name: "Amount",
    exact: true,
  });
  await amount.fill("50%");
  await amount.press("Enter");
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toEqual({
      midtones: { hue: 220, amount: 0.5, level: 0.42 },
    });
  await expect.poll(() => warmth(page)).toBeLessThan(-10);

  await wheel.scrollIntoViewIfNeeded();
  const box = (await wheel.boundingBox())!;
  const at = { x: box.x + box.width * 0.85, y: box.y + box.height / 2 };
  await page.mouse.click(at.x, at.y);
  await expect.poll(() => warmth(page)).toBeGreaterThan(20);
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toMatchObject({
      midtones: { hue: 0, amount: expect.closeTo(0.7, 1) },
    });
  const before = await steps();
  let writes = 0;
  page.on("request", (event) => {
    if (event.method() === "POST" && event.url().endsWith(`${api}/commands`))
      writes++;
  });
  await page.mouse.click(at.x, at.y);
  await setLevel(0.27);
  await expect(level).toHaveValue("27%");
  expect(writes).toBe(0);
  expect(await steps()).toBe(before + 1);
});

test("a wheel picks up its marker where it is and Shift nudges it a tenth as far", async ({
  page,
  request,
}) => {
  const { project, grade, steps } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const wheel = inspector.getByRole("group", { name: "Midtones colour wheel" });
  const amount = inspector.getByRole("textbox", {
    name: "Amount",
    exact: true,
  });
  await amount.fill("20%");
  await amount.press("Enter");
  await expect
    .poll(async () => (await grade("a"))?.wheels)
    .toEqual({ midtones: { hue: 0, amount: 0.2 } });
  await wheel.scrollIntoViewIfNeeded();
  const pad = (await wheel.boundingBox())!;
  const marker = (await wheel
    .locator(".inspector-wheel-marker")
    .boundingBox())!;
  const x = marker.x + marker.width / 2;
  const y = marker.y + marker.height / 2;

  // A press a few pixels off the marker's centre leaves the push alone.
  const before = await steps();
  await page.mouse.click(x + 3, y - 2);
  await page.waitForTimeout(300);
  expect(await steps()).toBe(before);
  await expect(amount).toHaveValue("20%");

  // With Shift, twelve pixels outward add a tenth of what they would without it.
  await page.mouse.move(x + 3, y);
  await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.mouse.move(x + 15, y, { steps: 4 });
  await page.keyboard.up("Shift");
  await page.mouse.up();
  await expect.poll(steps).toBe(before + 1);
  const { midtones } = z
    .object({ midtones: z.object({ hue: z.number(), amount: z.number() }) })
    .parse((await grade("a"))?.wheels);
  expect(midtones.hue).toBe(0);
  expect(midtones.amount).toBeCloseTo(0.2 + (0.1 * 12) / (pad.width / 2), 3);

  // Just outside the marker's edge, a click places it under the pointer.
  const moved = (await wheel.locator(".inspector-wheel-marker").boundingBox())!;
  await page.mouse.click(
    moved.x + moved.width / 2,
    moved.y + moved.height / 2 + moved.height / 2 + 3,
  );
  await expect.poll(steps).toBe(before + 2);
  expect(await grade("a")).not.toEqual({ wheels: { midtones } });
});

test("an HSL correction changes only the qualified colour and saves once", async ({
  page,
  request,
}, info) => {
  const { project, grade, steps } = await gradeProject(request, [
    "drawbox=x=0:y=0:w=iw/2:h=ih:color=lime:t=fill",
    "drawbox=x=iw/2:y=0:w=iw/2:h=ih:color=blue:t=fill",
    "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
  ]);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const secondaries = inspector.getByRole("region", { name: "HSL secondary" });
  await secondaries.getByRole("button", { name: "Add secondary" }).click();
  await expect
    .poll(async () => (await grade("a"))?.secondaries)
    .toEqual([{ key: {}, correction: {} }]);
  for (const [name, value] of [
    ["Hue center", "120°"],
    ["Hue range", "30°"],
    ["Saturation minimum", "60%"],
  ] as const) {
    const field = secondaries.getByRole("textbox", { name, exact: true });
    await field.fill(value);
    await field.press("Enter");
  }
  const key = { hue: { center: 120, range: 30 }, saturation: { min: 0.6 } };
  await expect
    .poll(async () => (await grade("a"))?.secondaries)
    .toEqual([{ key, correction: {} }]);

  const shift = secondaries.getByText("Hue shift", { exact: true });
  await secondaries
    .getByRole("textbox", { name: "Tint", exact: true })
    .scrollIntoViewIfNeeded();
  const before = await picturePixels(page, [0.25, 0.75]);
  expect(before[0]!.green - before[0]!.red).toBeGreaterThan(120);
  expect(before[1]!.blue - before[1]!.red).toBeGreaterThan(120);
  // Chromium can round decoded video and the grade canvas one RGB level apart.
  const restoredDifference = async () =>
    Math.max(
      ...(await picturePixels(page, [0.25, 0.75])).flatMap(
        ({ red, green, blue }, i) => [
          Math.abs(red - before[i]!.red),
          Math.abs(green - before[i]!.green),
          Math.abs(blue - before[i]!.blue),
        ],
      ),
    );
  await page.screenshot({ path: info.outputPath("before-hsl.png") });
  const history = await steps();
  const box = (await shift.boundingBox())!;
  const scrub = async () => {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2, {
      steps: 12,
    });
  };
  await scrub();
  await expect
    .poll(async () => (await picturePixels(page, [0.25]))[0]!.red)
    .toBeGreaterThan(before[0]!.red + 120);
  const drafted = (await picturePixels(page, [0.75]))[0]!;
  expect(drafted).toMatchObject({
    red: expect.closeTo(before[1]!.red, -1),
    green: expect.closeTo(before[1]!.green, -1),
    blue: expect.closeTo(before[1]!.blue, -1),
  });
  expect(await steps()).toBe(history);
  await page.mouse.up();
  await expect.poll(steps).toBe(history + 1);
  await expect
    .poll(async () => (await grade("a"))?.secondaries)
    .toEqual([{ key, correction: { hueShift: -120 } }]);
  await expect
    .poll(async () => (await picturePixels(page, [0.25]))[0]!.red)
    .toBeGreaterThan(before[0]!.red + 120);
  await page.screenshot({ path: info.outputPath("after-hsl.png") });

  await historyStep(page, "Undo");
  await expect.poll(restoredDifference).toBeLessThanOrEqual(1);
  const beforeCancel = await steps();
  await scrub();
  await expect
    .poll(async () => (await picturePixels(page, [0.25]))[0]!.red)
    .toBeGreaterThan(before[0]!.red + 120);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(restoredDifference).toBeLessThanOrEqual(1);
  expect(await steps()).toBe(beforeCancel);
  await expect
    .poll(async () => (await grade("a"))?.secondaries)
    .toEqual([{ key, correction: {} }]);
});

test("HSL edits preserve other stages and refuse a replaced selection", async ({
  page,
  request,
}) => {
  const { project, grade, steps } = await gradeProject(request);
  const api = `/api/cutroom/projects/${project.id}`;
  const write = async (grade: GradeEdit) => {
    const revision = z
      .object({ revision: z.string() })
      .parse(await (await request.get(`${api}/timeline`)).json()).revision;
    const response = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [{ type: "setClip", clipId: "a", grade }],
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  const lime = { key: { hue: { center: 120, range: 20 } }, correction: {} };
  const blue = {
    key: { hue: { center: 240, range: 20 } },
    correction: { luma: 0.25 },
  };
  await write({ secondaries: [lime, blue] });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  await inspector.getByRole("radio", { name: "This clip" }).click();
  const secondaries = inspector.getByRole("region", { name: "HSL secondary" });
  const center = secondaries.getByRole("textbox", { name: "Hue center" });
  const shift = secondaries.getByRole("textbox", { name: "Hue shift" });
  await expect(center).toHaveValue("120°");
  await expect(
    secondaries.getByRole("textbox", { name: "Luma softness" }),
  ).toHaveValue("5%");
  await shift.fill("-60°");
  await write({ adjust: { contrast: 0.25 } });
  await expect(
    inspector.getByRole("textbox", { name: "Contrast" }),
  ).toHaveValue("25");
  await shift.press("Enter");
  await expect
    .poll(() => grade("a"))
    .toEqual({
      adjust: { contrast: 0.25 },
      secondaries: [{ ...lime, correction: { hueShift: -60 } }, blue],
    });

  const luma = secondaries.getByText("Luma", { exact: true }).last();
  await luma.scrollIntoViewIfNeeded();
  await shift.fill("-70°");
  const box = (await luma.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 10, box.y + box.height / 2);
  await page.mouse.up();
  await expect
    .poll(async () => (await grade("a"))?.secondaries)
    .toEqual([{ ...lime, correction: { hueShift: -70, luma: -0.1 } }, blue]);

  const saturationMax = secondaries.getByRole("textbox", {
    name: "Saturation maximum",
  });
  await saturationMax.fill("0.08%");
  await saturationMax.press("Enter");
  const saturationMin = secondaries.getByRole("textbox", {
    name: "Saturation minimum",
  });
  await saturationMin.fill("0.07%");
  await saturationMin.press("Enter");
  await expect
    .poll(async () => (await grade("a"))?.secondaries)
    .toEqual([
      {
        key: { ...lime.key, saturation: { min: 0.0007, max: 0.0008 } },
        correction: { hueShift: -70, luma: -0.1 },
      },
      blue,
    ]);

  await shift.fill("-90°");
  await write({ secondaries: [blue, lime] });
  await expect(center).toHaveValue("240°");
  const history = await steps();
  await secondaries.getByText("Tint", { exact: true }).click();
  await expect(
    page.getByText("The HSL selections changed. Try the edit again."),
  ).toBeVisible();
  expect(await steps()).toBe(history);
  await expect
    .poll(async () => (await grade("a"))?.secondaries)
    .toEqual([blue, lime]);

  await secondaries.getByRole("combobox", { name: "HSL selection" }).click();
  await page.getByRole("option", { name: "Selection 2" }).click();
  await expect(center).toHaveValue("120°");
  await secondaries.getByRole("button", { name: "Remove secondary" }).click();
  await expect(center).toHaveValue("240°");
  await expect
    .poll(() => grade("a"))
    .toEqual({
      adjust: { contrast: 0.25 },
      secondaries: [blue],
    });
});

test("hue curves change the selected hue in the viewer and save by channel", async ({
  page,
  request,
}, info) => {
  const { project, steps, grade } = await gradeProject(request, [
    "drawbox=x=0:y=0:w=iw:h=ih:color=lime:t=fill",
    sdColourFilter,
  ]);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const plot = inspector.getByRole("group", { name: "Hue vs hue curve" });
  await plot.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await plot.boundingBox())!;
  const before = await centrePixel(page);
  expect(before.green).toBeGreaterThan(230);
  await page.screenshot({ path: info.outputPath("neutral-hue.png") });
  const history = await steps();
  const turnGreenTowardRed = async () => {
    await page.mouse.move(x + width / 3, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 3, y + height * 0.833, { steps: 6 });
    await expect.poll(() => warmth(page)).toBeGreaterThan(100);
  };
  await turnGreenTowardRed();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect
    .poll(async () => (await centrePixel(page)).green)
    .toBeGreaterThan(230);
  expect(await steps()).toBe(history);
  await turnGreenTowardRed();
  expect(await steps()).toBe(history);
  await page.mouse.up();
  await expect.poll(steps).toBe(history + 1);
  await expect.poll(() => warmth(page)).toBeGreaterThan(100);
  const shifted = GradeSchema.parse(await grade("a"));
  expect(shifted.hueCurves).toMatchObject({
    hueVsHue: [
      [0, 0],
      [expect.closeTo(120, 0), expect.closeTo(-120, -1)],
      [240, 0],
    ],
  });
  await page.screenshot({ path: info.outputPath("rotated-hue.png") });

  const channels = inspector.getByRole("combobox", { name: "Hue curves" });
  await channels.click();
  await page.getByRole("option", { name: "Hue vs saturation" }).click();
  await inspector
    .getByRole("slider", { name: "Hue vs saturation point 2" })
    .press("Shift+ArrowDown");
  await expect.poll(steps).toBe(history + 2);
  expect((await grade("a"))?.hueCurves).toMatchObject({
    hueVsHue: shifted.hueCurves?.hueVsHue,
    hueVsSaturation: [
      [0, 0],
      [120, expect.closeTo(-0.2, 6)],
      [240, 0],
    ],
  });
  await inspector
    .getByRole("button", { name: "Reset Hue vs saturation curve" })
    .click();
  await expect
    .poll(async () => (await grade("a"))?.hueCurves)
    .toEqual(shifted.hueCurves);
});

test("a hue drag leaves a newer edit to that curve intact", async ({
  page,
  request,
}) => {
  const { project, grade, steps } = await gradeProject(request);
  const api = `/api/cutroom/projects/${project.id}`;
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  await inspector.getByRole("radio", { name: "This clip" }).click();
  const plot = inspector.getByRole("group", { name: "Hue vs hue curve" });
  await plot.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await plot.boundingBox())!;
  const before = await steps();
  await page.mouse.move(x + width / 3, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 3, y + height * 0.75);
  const point = plot.getByRole("slider", { name: "Hue vs hue point 2" });
  await expect(point).toHaveAttribute("aria-valuenow", "-90");

  const revision = z
    .object({ revision: z.string() })
    .parse(await (await request.get(`${api}/timeline`)).json()).revision;
  const external = {
    hueVsHue: [
      [0, 0],
      [120, 45],
      [240, 0],
    ],
  };
  const response = await request.post(`${api}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        { type: "setClip", clipId: "a", grade: { hueCurves: external } },
      ],
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await expect(
    inspector.getByRole("button", { name: "Reset Hue vs hue curve" }),
  ).toBeEnabled();
  await page.mouse.up();
  await expect(point).toHaveAttribute("aria-valuenow", "45");
  expect(await steps()).toBe(before + 1);
  expect((await grade("a"))?.hueCurves).toEqual(external);
});

test("inspector section carets, padded curve plots and quiet colour pickers keep alignment and accurate endpoint drags", async ({
  page,
  request,
}) => {
  const { project, grade } = await gradeProject(request);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });

  // Closed sections show their caret at rest; open sections hide it until hovered.
  const transform = inspector.locator("details.inspector-section", {
    has: page.locator("summary", { hasText: /^Transform/ }),
  });
  const colour = inspector.locator("details.inspector-section", {
    has: page.locator("summary", { hasText: /^Colour/ }),
  });
  if ((await transform.getAttribute("open")) !== null)
    await transform.locator("summary").click();
  if ((await colour.getAttribute("open")) === null)
    await colour.locator("summary").click();
  await page.mouse.move(10, 10);
  await expect(transform.locator(":scope > summary > svg")).toHaveCSS(
    "opacity",
    "1",
  );
  await expect(colour.locator(":scope > summary > svg")).toHaveCSS(
    "opacity",
    "0",
  );
  await colour.locator("summary").hover();
  await expect(colour.locator(":scope > summary > svg")).toHaveCSS(
    "opacity",
    "1",
  );
  await page.mouse.move(10, 10);

  // Wheel and hue-curve pickers sit tight beside their chevron, aligned with field labels.
  const labelLeft = (await inspector
    .locator(".inspector-color .inspector-field label")
    .first()
    .boundingBox())!.x;
  for (const name of ["Colour wheels", "Hue curves"]) {
    const trigger = inspector.getByRole("combobox", { name });
    await trigger.scrollIntoViewIfNeeded();
    const box = (await trigger.boundingBox())!;
    const span = (await trigger.locator("span").boundingBox())!;
    const chevron = (await trigger.locator("svg").boundingBox())!;
    expect(Math.abs(span.x - labelLeft)).toBeLessThanOrEqual(1);
    expect(chevron.x - (span.x + span.width)).toBeLessThanOrEqual(8);
    expect(box.width).toBeLessThan(130);
    await expect(trigger).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }

  // Curve endpoint circles stay inside the padded well and the spectrum lines up with the plot.
  const masterSvg = inspector.getByRole("group", { name: "Master curve" });
  await masterSvg.scrollIntoViewIfNeeded();
  const masterWell = (await masterSvg.locator("..").boundingBox())!;
  const masterBox = (await masterSvg.boundingBox())!;
  expect(masterBox.x - masterWell.x).toBeCloseTo(8, 0);
  expect(
    masterWell.x + masterWell.width - (masterBox.x + masterBox.width),
  ).toBeCloseTo(8, 0);
  for (const pointName of ["Master point 1", "Master point 2"]) {
    const circle = (await masterSvg
      .getByRole("slider", { name: pointName })
      .boundingBox())!;
    expect(circle.x).toBeGreaterThanOrEqual(masterWell.x);
    expect(circle.y).toBeGreaterThanOrEqual(masterWell.y);
    expect(circle.x + circle.width).toBeLessThanOrEqual(
      masterWell.x + masterWell.width,
    );
    expect(circle.y + circle.height).toBeLessThanOrEqual(
      masterWell.y + masterWell.height,
    );
  }

  const hueSvg = inspector.getByRole("group", { name: "Hue vs hue curve" });
  await hueSvg.scrollIntoViewIfNeeded();
  const hueWell = (await hueSvg.locator("..").boundingBox())!;
  const hueBox = (await hueSvg.boundingBox())!;
  const spectrum = (await inspector
    .locator(".inspector-hue-spectrum")
    .boundingBox())!;
  expect(Math.abs(spectrum.x - hueBox.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(spectrum.width - hueBox.width)).toBeLessThanOrEqual(1);
  const hueZero = (await hueSvg
    .getByRole("slider", { name: "Hue vs hue point 1" })
    .boundingBox())!;
  expect(hueZero.x).toBeGreaterThanOrEqual(hueWell.x);

  // Dragging curve endpoints maps pointer coordinates through the SVG box with zero offset.
  await masterSvg.scrollIntoViewIfNeeded();
  const plot = (await masterSvg.boundingBox())!;
  await page.mouse.move(plot.x, plot.y + plot.height);
  await page.mouse.down();
  await page.mouse.move(plot.x, plot.y + plot.height * 0.75, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        ((await grade("a"))?.curves as { master?: number[][] })?.master?.[0],
    )
    .toEqual([0, expect.closeTo(0.25, 2)]);

  await page.mouse.move(plot.x + plot.width, plot.y);
  await page.mouse.down();
  await page.mouse.move(plot.x + plot.width, plot.y + plot.height * 0.25, {
    steps: 4,
  });
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        ((await grade("a"))?.curves as { master?: number[][] })?.master?.[1],
    )
    .toEqual([1, expect.closeTo(0.75, 2)]);
});
