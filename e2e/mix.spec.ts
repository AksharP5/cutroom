import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseAutomation } from "@hyperframes/core/audio-automation";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import type {
  APIRequestContext,
  Locator,
  Page,
  TestInfo,
} from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { volumePoints } from "../src/shared/timeline/mix";
import { z } from "zod";
import { expect, test } from "./fixtures";
import { historyStep, openMenuGroup, readRow } from "./menus";
import { shownFrames } from "./timeline-picks";

const exec = promisify(execFile);

async function settledPpf(page: Page) {
  await expect(page.locator(".tl-lanes")).not.toHaveAttribute("data-sliding");
  await expect
    .poll(() =>
      page
        .locator(".tl-grid")
        .evaluate(
          (grid) =>
            grid
              .getAnimations({ subtree: true })
              .filter((animation) => animation.timeline === document.timeline)
              .length,
        ),
    )
    .toBe(0);
  return page
    .locator(".tl-grid")
    .evaluate((grid: HTMLElement) =>
      Number(grid.style.getPropertyValue("--ppf")),
    );
}

async function drag(page: Page, selector: string, dx: number, dy: number) {
  await settledPpf(page);
  const box = (await page.locator(selector).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
}

async function peaks(file: string, time: number) {
  const { stdout } = await exec(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      String(Math.max(0, time - 0.05)),
      "-i",
      file,
      "-t",
      "0.05",
      "-vn",
      "-ac",
      "2",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 2 ** 20 },
  );
  const samples = new Float32Array(
    stdout.buffer,
    stdout.byteOffset,
    stdout.byteLength / 4,
  );
  const level = [0, 0];
  for (let i = 0; i < samples.length; i++)
    level[i % 2] = Math.max(level[i % 2]!, Math.abs(samples[i]!));
  return level;
}

test("drag clip gain and fades in single undo steps, then match stereo preview levels to export", async ({
  page,
  request,
}, info) => {
  test.setTimeout(180_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Voice plus music mix",
          width: 320,
          height: 240,
          duration: 8,
        },
      })
    ).json(),
  );
  for (const [name, frequency, channel] of [
    ["Voice", 660, 0],
    ["Music", 220, 1],
  ] as const)
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:duration=8`,
      "-af",
      `pan=stereo|c0=${channel === 0 ? "c0" : "0*c0"}|c1=${channel === 1 ? "c0" : "0*c0"}`,
      join(project.path, `${name}.wav`),
    ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main id="main" data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-duration="8" data-fps="30"><audio id="voice" src="Voice.wav" data-start="0" data-duration="8" data-track-index="1"></audio><audio id="music" src="Music.wav" data-start="0" data-duration="8" data-track-index="2"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  const music = async () =>
    (await read()).timeline.clips.find(({ id }) => id === "music")!;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  // Cold playback must drive the visible meter on its first press, before any edit or export.
  await page.keyboard.press("Space");
  await expect
    .poll(() =>
      page.locator(".tl-meter-level").evaluateAll((bars) =>
        // The lit part is what the clip-path's top inset leaves.
        bars.every(
          (bar) =>
            Number.parseFloat(
              /inset\(([\d.]+)%/.exec(getComputedStyle(bar).clipPath)?.[1] ??
                "100",
            ) < 90,
        ),
      ),
    )
    .toBe(true);
  await page.keyboard.press("k");
  await page.keyboard.press("Home");
  const gain = '[data-clip-mix="music"] [data-mix="gain"]';
  const initial = (await read()).timeline;
  await drag(page, gain, 0, 3);
  await expect.poll(async () => (await music()).volume).toBe(10 ** (-3 / 20));
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(async () => (await music()).volume).toBe(10 ** (-3 / 20));
  const gainOnly = (await read()).timeline;
  const ppf = await settledPpf(page);
  await drag(
    page,
    '[data-clip-mix="music"] [data-mix="fadeOut"]',
    -ppf * 120,
    0,
  );
  await expect.poll(async () => (await music()).fadeOut).toBe(120);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(gainOnly);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(async () => (await music()).fadeOut).toBe(120);
  // Fade-in is independent and can be cancelled without creating a history entry.
  const mix = (await read()).timeline;
  const handle = (await page
    .locator('[data-clip-mix="music"] [data-mix="fadeIn"]')
    .boundingBox())!;
  await page.mouse.move(handle.x + 3, handle.y + 3);
  await page.mouse.down();
  await page.mouse.move(handle.x + ppf * 20, handle.y + 3, { steps: 6 });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect((await read()).timeline).toEqual(mix);
  const meterWidth = await page.evaluate(() =>
    getComputedStyle(document.documentElement)
      .getPropertyValue("--size-meter")
      .trim(),
  );
  await expect(page.locator(".tl-meters")).toHaveCSS("width", meterWidth);
  // A real boosted clip exercises the opaque iframe's Web Audio path, not native volume's unity clamp.
  const view = await read();
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: view.revision,
          commands: [
            { type: "setClip", clipId: "voice", volume: 10 ** (6 / 20) },
          ],
        },
      })
    ).ok(),
  ).toBe(true);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#voice"),
  ).toHaveAttribute("data-volume", String(10 ** (6 / 20)));
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 90_000 });
  const output = info.outputPath("mix.mp4");
  const exported = await request.get(`/api/render/${jobId}/download`);
  expect(exported.ok()).toBeTruthy();
  await writeFile(output, await exported.body());
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Space");
  const frame = page
    .frames()
    .find((frame) => frame.url().includes("/api/isolated/"))!;
  const samples = await frame.evaluate(
    () =>
      new Promise<{ time: number; l: number; r: number }[]>((resolve) => {
        const win = window as Window & {
          __player?: { getTime(): number };
          __hf?: {
            audioMeter?: { read(): { master: { l: number; r: number } } };
          };
        };
        const collected: { time: number; l: number; r: number }[] = [];
        const take = () => {
          const time = win.__player?.getTime() ?? 0;
          if (time > 0.5)
            collected.push({
              time,
              ...(win.__hf?.audioMeter?.read().master ?? { l: 0, r: 0 }),
            });
          if (time >= 7) resolve(collected);
          else requestAnimationFrame(take);
        };
        take();
      }),
  );
  await page.keyboard.press("k");
  const evidence = [];
  for (const target of [1.5, 5, 6.5]) {
    const sample = samples.reduce((best, next) =>
      Math.abs(next.time - target) < Math.abs(best.time - target) ? next : best,
    );
    const exported = await peaks(output, sample.time);
    expect(sample.l).toBeGreaterThan(0.2);
    expect(sample.r).toBeGreaterThan(0.005);
    const difference = [sample.l, sample.r].map(
      (level, index) => 20 * Math.log10(level / exported[index]!),
    );
    for (const db of difference) expect(Math.abs(db)).toBeLessThan(1);
    evidence.push({
      time: sample.time,
      preview: [sample.l, sample.r],
      export: exported,
      differenceDb: difference,
    });
  }
  expect(samples.find((sample) => sample.time > 6.5)!.r).toBeLessThan(
    samples.find((sample) => sample.time > 1.5)!.r * 0.5,
  );
  await writeFile(
    info.outputPath("levels.json"),
    JSON.stringify(evidence, null, 2),
  );
  const idle = await page
    .locator(".tl-meter-level")
    .first()
    .getAttribute("style");
  await page.waitForTimeout(200);
  expect(
    await page.locator(".tl-meter-level").first().getAttribute("style"),
  ).toBe(idle);
  await page.screenshot({ path: info.outputPath("mix-envelope.png") });
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("400");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+A");
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 7 } });
  await page.keyboard.press("e");
  await expect
    .poll(async () => ({
      duration: (await music()).duration,
      fadeOut: (await music()).fadeOut,
    }))
    .toEqual({ duration: 120, fadeOut: 0 });
  await expect(
    page.locator('[data-clip-mix="music"] [data-mix="fadeOut"]'),
  ).toHaveCSS("--fade", "0%");
  await page.screenshot({ path: info.outputPath("split-envelope.png") });
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await music()).duration).toBe(240);
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("200");
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-clip="music"]')).toHaveClass(/\bselected\b/);
  await page.keyboard.press("w");
  await expect
    .poll(async () => ({
      duration: (await music()).duration,
      fadeOut: (await music()).fadeOut,
    }))
    .toEqual({ duration: 60, fadeOut: 120 });
  await expect
    .poll(
      async () =>
        (await shownFrames(page.locator('[data-clip-mix="music"]'))).duration,
    )
    .toBe(60);
  await drag(page, '[data-clip-mix="music"] [data-mix="fadeOut"]', 35, 0);
  await expect.poll(async () => (await music()).fadeOut).toBeLessThan(60);
  expect((await music()).fadeOut).toBeGreaterThan(0);
  await page.screenshot({ path: info.outputPath("trimmed-envelope.png") });
});

test("pressing the curved envelope changes gain without moving the clip, in one undo step", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Curved envelope drag", duration: 8 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=8",
    join(project.path, "tone.wav"),
  ]);
  const source =
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="8" data-fps="30"><audio id="music" src="tone.wav" data-start="0" data-duration="8" data-fade-out="4"></audio></main></body></html>';
  await writeFile(index, source);
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const initial = await read();
  const path = page
    .locator('[data-clip-mix="music"] .tl-fade-curve path')
    .first();
  // Get the rendered line's point at 7.75 seconds, including its real SVG transform.
  const point = await path.evaluate((element: SVGPathElement) => {
    const length = element.getTotalLength();
    let low = 0;
    let high = length;
    for (let i = 0; i < 30; i++) {
      const middle = (low + high) / 2;
      if (element.getPointAtLength(middle).x < 96.875) low = middle;
      else high = middle;
    }
    const point = element
      .getPointAtLength((low + high) / 2)
      .matrixTransform(element.getScreenCTM()!);
    return { x: point.x, y: point.y };
  });
  await page.screenshot({ path: info.outputPath("curve-before.png") });
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.keyboard.down("Alt");
  await page.mouse.move(point.x, point.y - 3, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect.poll(read).not.toEqual(initial);
  const actual = await read();
  await writeFile(
    info.outputPath("curve-readback.json"),
    JSON.stringify(
      { before: initial.clips[0], after: actual.clips[0] },
      null,
      2,
    ),
  );
  await page.screenshot({ path: info.outputPath("curve-after.png") });
  expect(actual.clips[0]).toEqual({
    ...initial.clips[0],
    volume: 10 ** (12 / 20),
  });
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(initial);
  expect(await readFile(index, "utf8")).toBe(source);
  // Split uses the same history path and must restore the exact authored bytes too.
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 12 } });
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("600");
  await page.keyboard.press("Enter");
  await page.keyboard.press("e");
  await expect.poll(async () => (await read()).clips.length).toBe(2);
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(initial);
  expect(await readFile(index, "utf8")).toBe(source);
});

test("trim and roll out and back keep edge fades and each gesture undoes exactly", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Edge fade trims", duration: 12 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=16",
    join(project.path, "tone.wav"),
  ]);
  const source =
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="12" data-fps="30"><audio id="music" src="tone.wav" data-start="0" data-duration="8" data-fade-out="4"></audio><audio id="next" src="tone.wav" data-start="8" data-duration="4" data-media-start="8" data-fade-in="2"></audio></main></body></html>';
  await writeFile(index, source);
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const initial = await read();
  const ppf = await settledPpf(page);
  const edgeDrag = async (
    clipId: string,
    dx: number,
    edge: "start" | "end",
  ) => {
    const clip = page.locator(`[data-clip="${clipId}"]`);
    await expect(page.locator(".tl-lanes")).not.toHaveAttribute("data-sliding");
    await expect
      .poll(() => clip.evaluate((element) => element.getAnimations().length))
      .toBe(0);
    const box = (await clip.boundingBox())!;
    const x = edge === "start" ? box.x + 3 : box.x + box.width - 3;
    const y = box.y + 12;
    await clip.hover({
      position: { x: edge === "start" ? 3 : box.width - 3, y: 12 },
    });
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 12 });
    await page.mouse.up();
  };
  const evidence = [];
  for (const roll of [false, true]) {
    await page.keyboard.press(roll ? "t" : "a");
    await edgeDrag(roll ? "next" : "music", -180 * ppf, roll ? "start" : "end");
    await expect
      .poll(
        async () =>
          (await read()).clips.find((clip) => clip.id === "music")?.duration,
      )
      .toBe(60);
    const short = await read();
    expect(short.clips.find((clip) => clip.id === "music")).toMatchObject({
      fadeOut: 120,
      automation: null,
    });
    await page.screenshot({
      path: info.outputPath(`${roll ? "roll" : "trim"}-short.png`),
    });
    await expect(
      page.locator('[data-clip-mix="music"] [data-mix="fadeOut"]'),
    ).toHaveCSS("--fade", "100%");
    const handle = (await page
      .locator('[data-clip-mix="music"] [data-mix="fadeOut"]')
      .boundingBox())!;
    const clip = (await page.locator('[data-clip="music"]').boundingBox())!;
    expect(handle.x).toBeGreaterThanOrEqual(clip.x);
    expect(handle.x + handle.width).toBeLessThanOrEqual(clip.x + clip.width);
    await edgeDrag(roll ? "next" : "music", 180 * ppf, roll ? "start" : "end");
    await expect.poll(read).toEqual(initial);
    evidence.push({
      gesture: roll ? "roll" : "trim",
      short: short.clips,
      restored: (await read()).clips,
    });
    await page.keyboard.press("Control+z");
    await expect.poll(read).toEqual(short);
    await page.keyboard.press("Control+z");
    await expect.poll(read).toEqual(initial);
    expect(await readFile(index, "utf8")).toBe(source);
  }
  await page.keyboard.press("a");
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 12 } });
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("400");
  await page.keyboard.press("Enter");
  await page.keyboard.press("e");
  await expect.poll(async () => (await read()).clips.length).toBe(3);
  const split = await read();
  const right = split.clips.find((clip) => clip.start === 120)!;
  const splitBytes = await readFile(index, "utf8");
  await edgeDrag(right.id, -60 * ppf, "end");
  await expect
    .poll(
      async () =>
        (await read()).clips.find((clip) => clip.id === right.id)?.duration,
    )
    .toBe(60);
  expect(
    (await read()).clips.find((clip) => clip.id === right.id),
  ).toMatchObject({ fadeOut: 120, automation: null });
  await edgeDrag(right.id, 60 * ppf, "end");
  await expect.poll(read).toEqual(split);
  evidence.push({
    gesture: "split-right-trim",
    restored: (await read()).clips,
  });
  await page.keyboard.press("Control+z");
  await expect
    .poll(
      async () =>
        (await read()).clips.find((clip) => clip.id === right.id)?.duration,
    )
    .toBe(60);
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(split);
  expect(await readFile(index, "utf8")).toBe(splitBytes);
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(initial);
  expect(await readFile(index, "utf8")).toBe(source);
  await writeFile(
    info.outputPath("edge-readback.json"),
    JSON.stringify(evidence, null, 2),
  );
});

test("a fade drag that returns to its start redraws the fade it began with", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Fade drag back", duration: 2 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=2",
    join(project.path, "tone.wav"),
  ]);
  // Authored fades of 2 s and 6 s on a 2 s clip: the runtime scales them to 0.5 s and 1.5 s.
  const source =
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="2" data-fps="30"><audio id="music" src="tone.wav" data-start="0" data-duration="2" data-fade-in="2" data-fade-out="6"></audio></main></body></html>';
  await writeFile(index, source);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const mix = page.locator('[data-clip-mix="music"]');
  const drawing = () =>
    mix.evaluate((element) => ({
      curve: element.querySelector("path")?.getAttribute("d"),
      fadeIn: element
        .querySelector<HTMLElement>('[data-mix="fadeIn"]')
        ?.style.getPropertyValue("--fade"),
      fadeOut: element
        .querySelector<HTMLElement>('[data-mix="fadeOut"]')
        ?.style.getPropertyValue("--fade"),
    }));
  const before = await drawing();
  for (const edge of ["fadeIn", "fadeOut"]) {
    const box = (await mix.locator(`[data-mix="${edge}"]`).boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + (edge === "fadeIn" ? -40 : 40), y, {
      steps: 8,
    });
    await expect.poll(drawing).not.toEqual(before);
    await page.mouse.move(x, y, { steps: 8 });
    await page.mouse.up();
    expect(await drawing()).toEqual(before);
  }
  expect(await readFile(index, "utf8")).toBe(source);
});

test("gain follows the pointer, Shift adjusts finely, horizontal presses move clips, and baked ramps clear explicitly in one undo step", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Mix gestures", duration: 10 },
      })
    ).json(),
  );
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=10",
    join(project.path, "Music.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="10" data-fps="30"><audio id="music" src="Music.wav" data-start="0" data-duration="8"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline;
  const music = async () =>
    (await read()).clips.find((clip) => clip.id === "music")!;
  await defaultAudioRows(request, api);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const initial = await read();
  const line = page.locator('[data-clip-mix="music"] path').first();
  const point = () =>
    line.evaluate((path: SVGPathElement) => {
      const point = path
        .getPointAtLength(path.getTotalLength() / 2)
        .matrixTransform(path.getScreenCTM()!);
      return { x: point.x, y: point.y };
    });
  const origin = await point();
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  const measurements = [];
  // On a default audio row a pixel is 1 dB down to -6 dB, then 18 dB over the next 7.12 px to -24 dB, where a bed sits.
  for (const [dy, level] of [
    [3, "-3.0 dB"],
    [6, "-6.0 dB"],
    [8, "-11.1 dB"],
    [10, "-16.1 dB"],
    [12, "-21.2 dB"],
    [13, "-23.7 dB"],
  ] as const) {
    await page.mouse.move(origin.x, origin.y + dy, { steps: 6 });
    const actual = await point();
    await expect(page.locator(".tl-readout")).toHaveText(level);
    expect(Math.abs(actual.y - (origin.y + dy))).toBeLessThanOrEqual(0.5);
    measurements.push({ pointerY: origin.y + dy, lineY: actual.y });
    await expect(page.locator(".tl-readout")).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath("pointer-gain.png") });
  await writeFile(
    info.outputPath("pointer-gain.json"),
    JSON.stringify(measurements, null, 2),
  );
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await read()).toEqual(initial);
  await page.keyboard.down("Shift");
  await drag(page, '[data-clip-mix="music"] [data-mix="gain"]', 0, 25);
  await page.keyboard.up("Shift");
  await expect.poll(async () => (await music()).volume).toBe(10 ** (-2.5 / 20));
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(initial);
  await drag(page, '[data-clip-mix="music"] [data-mix="gain"]', 50, 1);
  await expect.poll(async () => (await music()).start).toBeGreaterThan(0);
  expect((await music()).volume).toBeNull();
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(initial);
  const ppf = await settledPpf(page);
  await drag(
    page,
    '[data-clip-mix="music"] [data-mix="fadeOut"]',
    -ppf * 120,
    0,
  );
  await expect.poll(async () => (await music()).fadeOut).toBe(120);
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("600");
  await page.keyboard.press("Enter");
  await page.keyboard.press("e");
  await expect.poll(async () => (await read()).clips.length).toBe(2);
  const tail = (await read()).clips.find((clip) => clip.id !== "music")!;
  await page
    .locator(`[data-clip="${tail.id}"]`)
    .click({ position: { x: 20, y: 5 } });
  await page.keyboard.press("Backspace");
  await expect.poll(async () => (await read()).clips.length).toBe(1);
  const baked = await read();
  expect((await music()).automation).toBeTruthy();
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 25, y: 5 } });
  const clear = page.getByRole("button", {
    name: "Clear audio automation",
    exact: true,
  });
  await expect(clear).toBeVisible();
  await clear.click();
  await expect.poll(async () => (await music()).automation).toBeNull();
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(baked);
  const currentPpf = await settledPpf(page);
  await drag(
    page,
    '[data-clip-mix="music"] [data-mix="fadeOut"]',
    -currentPpf * 30,
    0,
  );
  // A fresh fade never removes automation on its own; clearing is explicit.
  await expect
    .poll(async () => ({
      automation: (await music()).automation,
      fadeOut: (await music()).fadeOut,
    }))
    .toEqual({
      automation: baked.clips.find((clip) => clip.id === "music")!.automation,
      fadeOut: 30,
    });
  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(baked);
});

test("clearing audio automation leaves the speed ramp on both linked clips, and Undo restores the mix", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Linked speed and mix",
          width: 320,
          height: 240,
          duration: 4,
        },
      })
    ).json(),
  );
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x240:r=30:d=6",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=6",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(project.path, "shot.mp4"),
  ]);
  const rate = {
    target: "rate",
    points: [
      { t: 0, v: 0.5 },
      { t: 4, v: 2 },
    ],
  };
  const volume = {
    target: "volume",
    points: [
      { t: 0, v: 0.5 },
      { t: 4, v: 1 },
    ],
  };
  const automation = (lanes: unknown[]) =>
    JSON.stringify({ version: 1, lanes });
  const file = join(project.path, "index.html");
  const authored = `<!doctype html><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-duration="4" data-fps="30">
    <video id="picture" class="clip" src="shot.mp4" muted data-link="shot" data-start="0" data-duration="4" data-track-index="0" data-automation='${automation([rate])}'></video>
    <audio id="sound" class="clip" src="shot.mp4" data-link="shot" data-start="0" data-duration="4" data-track-index="1" data-automation='${automation([rate, volume])}'></audio>
  </main>`;
  await writeFile(file, authored);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await page.locator('[data-clip="sound"]').click();
  const clear = page.getByRole("button", {
    name: "Clear audio automation",
    description: "Remove this clip's volume and effect automation",
    exact: true,
  });
  await expect(clear).toBeVisible();
  await page.screenshot({ path: info.outputPath("before-clear.png") });
  await clear.click();
  await expect(clear).toHaveCount(0);
  const lanes = async (id: string) => {
    const view = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const authored = view.timeline.clips.find(
      (clip) => clip.id === id,
    )?.automation;
    return authored ? parseAutomation(authored).lanes : [];
  };
  await expect.poll(() => lanes("sound")).toEqual([rate]);
  expect(await lanes("picture")).toEqual([rate]);
  await page.screenshot({ path: info.outputPath("after-clear.png") });
  await historyStep(page, "Undo");
  await expect(clear).toBeVisible();
  await expect.poll(() => lanes("sound")).toEqual([rate, volume]);
  expect(await readFile(file, "utf8")).toBe(authored);
});

test("cold audio starting at five seconds drives meters, clipping latches until click or restart, and stop clears peak markers", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Late clip meters", duration: 12 },
      })
    ).json(),
  );
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='if(lt(t,1),0.8,0.03)*sin(2*PI*440*t)':s=48000:d=7",
    "-ac",
    "2",
    join(project.path, "Late.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="12" data-fps="30"><audio id="late" src="Late.wav" data-start="5" data-duration="7" data-volume="${10 ** (12 / 20)}"></audio></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await page.keyboard.press("Space");
  const left = page.getByRole("button", {
    name: "Clear L clipping indicator",
    exact: true,
  });
  const right = page.getByRole("button", {
    name: "Clear R clipping indicator",
    exact: true,
  });
  await expect(left).toBeEnabled();
  await expect(right).toBeEnabled();
  const frame = page
    .frames()
    .find((frame) => frame.url().includes("/api/isolated/"))!;
  await expect
    .poll(() =>
      frame.evaluate(
        () =>
          (
            window as Window & { __player?: { getTime(): number } }
          ).__player?.getTime() ?? 0,
      ),
    )
    .toBeGreaterThan(6.5);
  await expect(left).toBeEnabled();
  await page.screenshot({ path: info.outputPath("latched-meters.png") });
  await left.click();
  await expect(left).toBeDisabled();
  await expect(right).toBeEnabled();
  await page.keyboard.press("k");
  await expect(page.locator(".tl-meter-peak:visible")).toHaveCount(0);
  await expect(right).toBeEnabled();
  const idle = await page.locator(".tl-meter-channel").last().innerHTML();
  await page.waitForTimeout(200);
  expect(await page.locator(".tl-meter-channel").last().innerHTML()).toBe(idle);
  await page.keyboard.press("Space");
  await expect(left).toBeDisabled();
  await expect(right).toBeDisabled();
  await page.keyboard.press("k");
  await expect(page.locator(".tl-meter-scale")).toHaveText("0-6-12-24-48");
});

/** A project with one 10 s tone on a default audio row, opened and settled. */
/**
 * The gain scale is pinned at the default audio row. With so few tracks the timeline has spare
 * room, which would otherwise grow the row and give each pixel a different step.
 */
async function defaultAudioRows(request: APIRequestContext, api: string) {
  const { timeline } = TimelineViewSchema.parse(
    await (await request.get(`${api}/timeline`)).json(),
  );
  const heights = Object.fromEntries(
    timeline.tracks
      .filter((track) => track.kind === "audio")
      .map((track) => [String(track.index), 44]),
  );
  expect(
    (await request.put(`${api}/timeline-view`, { data: { heights } })).ok(),
  ).toBe(true);
}

async function openTone(
  page: Page,
  request: APIRequestContext,
  name: string,
  attributes = "",
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, duration: 12 },
      })
    ).json(),
  );
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.75*sin(2*PI*220*t):d=10",
    join(project.path, "Music.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="12" data-fps="30"><audio id="music" src="Music.wav" data-start="0" data-duration="10" ${attributes}></audio></main></body></html>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  await defaultAudioRows(request, api);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await settledPpf(page);
  return {
    api,
    read,
    music: async () => (await read()).timeline.clips[0]!,
    gainEdits: async () =>
      (await (await request.get(`${api}/history`)).json()).entries.filter(
        (entry: { label: string }) => entry.label.startsWith("Set gain to "),
      ).length,
  };
}

/** Where the gain line is on screen at a fraction of the clip's width. */
/**
 * Exports the open timeline to the test's output folder and returns the file. `whileOpen` runs
 * in the finished dialog before it closes, which resets it.
 */
async function exportTimeline(
  page: Page,
  request: APIRequestContext,
  info: TestInfo,
  whileOpen?: (dialog: Locator) => Promise<void>,
  beforeExport?: (dialog: Locator) => Promise<void>,
) {
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await beforeExport?.(dialog);
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 90_000 });
  const output = info.outputPath(`export-${jobId}.mp4`);
  await writeFile(
    output,
    await (await request.get(`/api/render/${jobId}/download`)).body(),
  );
  await whileOpen?.(dialog);
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  return output;
}

/**
 * Plays the open timeline from the start and reads the master meter and the exported file's
 * peaks at the same instants, in dBFS, failing beyond 1 dB apart.
 */
async function meterAgainst(
  page: Page,
  info: TestInfo,
  output: string,
  times: number[],
) {
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Space");
  const frame = page
    .frames()
    .find((frame) => frame.url().includes("/api/isolated/"))!;
  const last = Math.max(...times) + 0.5;
  const samples = await frame.evaluate(
    (last) =>
      new Promise<{ time: number; l: number; r: number }[]>((resolve) => {
        const win = window as Window & {
          __player?: { getTime(): number };
          __hf?: {
            audioMeter?: { read(): { master: { l: number; r: number } } };
          };
        };
        const collected: { time: number; l: number; r: number }[] = [];
        const take = () => {
          const time = win.__player?.getTime() ?? 0;
          if (time > 0.5)
            collected.push({
              time,
              ...(win.__hf?.audioMeter?.read().master ?? { l: 0, r: 0 }),
            });
          if (time >= last) resolve(collected);
          else requestAnimationFrame(take);
        };
        take();
      }),
    last,
  );
  await page.keyboard.press("k");
  const evidence = [];
  for (const target of times) {
    const sample = samples.reduce((best, next) =>
      Math.abs(next.time - target) < Math.abs(best.time - target) ? next : best,
    );
    const exported = await peaks(output, sample.time);
    evidence.push({
      time: sample.time,
      previewDb: [sample.l, sample.r].map((level) => 20 * Math.log10(level)),
      exportDb: exported.map((level) => 20 * Math.log10(level)),
      // A channel silent in both reads as no difference.
      differenceDb: [sample.l, sample.r].map((level, index) =>
        level < 1e-4 && exported[index]! < 1e-4
          ? 0
          : 20 * Math.log10(level / exported[index]!),
      ),
    });
  }
  await writeFile(
    info.outputPath("meter-export.json"),
    JSON.stringify(evidence, null, 2),
  );
  for (const { differenceDb } of evidence)
    for (const db of differenceDb) expect(Math.abs(db)).toBeLessThan(1);
  return evidence;
}

/** Exports, then compares the meter with the file at `times`. */
const meterAgainstExport = async (
  page: Page,
  request: APIRequestContext,
  info: TestInfo,
  times: number[],
) => meterAgainst(page, info, await exportTimeline(page, request, info), times);

test("a delayed reverb dry ramp holds and interpolates in preview and export", async ({
  page,
  request,
}, info) => {
  test.setTimeout(120_000);
  const chain = {
    version: 1,
    nodes: [{ id: "room", type: "reverb", params: { wet: 0 } }],
  };
  const lane = {
    target: "fx.room.dry",
    points: [
      { t: 2, v: 0 },
      { t: 6, v: 1 },
    ],
  };
  await openTone(
    page,
    request,
    "Reverb dry ramp",
    `data-fx-chain='${JSON.stringify(chain)}' data-automation='${JSON.stringify({ version: 1, lanes: [lane] })}'`,
  );
  const levels = await meterAgainstExport(page, request, info, [1.5, 4, 7]);
  const gains = levels.map(({ exportDb }) => 10 ** (exportDb[0]! / 20));
  expect(gains[0]).toBeLessThan(0.001);
  expect(gains[2]).toBeGreaterThan(0.4);
  expect(gains[1]! / gains[2]!).toBeCloseTo(0.5, 1);
});

const lineAt = (page: Page, fraction: number) =>
  page
    .locator('[data-clip-mix="music"] path')
    .first()
    .evaluate((path: SVGPathElement, x) => {
      let low = 0;
      let high = path.getTotalLength();
      for (let i = 0; i < 30; i++) {
        const middle = (low + high) / 2;
        if (path.getPointAtLength(middle).x < x) low = middle;
        else high = middle;
      }
      const point = path
        .getPointAtLength(low)
        .matrixTransform(path.getScreenCTM()!);
      return { x: point.x, y: point.y };
    }, fraction * 100);

test("a gain line answers its first pixel, and a press without a drag changes nothing", async ({
  page,
  request,
}) => {
  const { read, music, gainEdits } = await openTone(page, request, "Gain step");
  const initial = (await read()).timeline;
  const readout = page.locator(".tl-readout");
  const origin = await lineAt(page, 0.5);
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await page.mouse.move(origin.x, origin.y + 1);
  await expect(readout).toHaveText("-1.0 dB");
  expect(
    Math.abs((await lineAt(page, 0.5)).y - (origin.y + 1)),
  ).toBeLessThanOrEqual(0.5);
  await page.mouse.move(origin.x, origin.y + 2);
  await expect(readout).toHaveText("-2.0 dB");
  await page.mouse.move(origin.x, origin.y - 1);
  await expect(readout).toHaveText("+1.4 dB");
  await page.mouse.up();
  await expect.poll(async () => (await music()).volume).toBe(10 ** (1.4 / 20));
  expect(await gainEdits()).toBe(1);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
  const before = await (await read()).revision;
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await expect(readout).toHaveText("0.0 dB");
  await page.mouse.up();
  await expect(readout).toBeHidden();
  expect(await read()).toMatchObject({ revision: before, timeline: initial });
});

test("a pixel of wobble on the gain line still lets a sideways drag move the clip", async ({
  page,
  request,
}) => {
  const { read, music, gainEdits } = await openTone(
    page,
    request,
    "Gain wobble",
  );
  const initial = (await read()).timeline;
  const readout = page.locator(".tl-readout");
  const origin = await lineAt(page, 0.5);
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await page.mouse.move(origin.x, origin.y + 1);
  // The first pixel shows its gain, but has not chosen the axis.
  await expect(readout).toHaveText("-1.0 dB");
  for (let dx = 6; dx <= 60; dx += 6) {
    await page.mouse.move(origin.x + dx, origin.y + 1);
    await page.waitForTimeout(16);
  }
  await expect(page.locator(".tl-lanes")).toHaveAttribute(
    "data-cursor",
    "move",
  );
  // The gain shown for that pixel is taken back while the clip is held.
  await expect(readout).not.toContainText("dB");
  expect(Math.abs((await lineAt(page, 0.5)).y - origin.y)).toBeLessThanOrEqual(
    0.5,
  );
  await page.mouse.up();
  await expect.poll(async () => (await music()).start).toBeGreaterThan(0);
  expect((await music()).volume).toBeNull();
  expect(await gainEdits()).toBe(0);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
});

test("a quick click that wobbles on the gain line selects the clip and leaves the mix alone", async ({
  page,
  request,
}) => {
  const { read, music, gainEdits } = await openTone(
    page,
    request,
    "Gain click",
  );
  const before = await read();
  const readout = page.locator(".tl-readout");
  const clip = page.locator('[data-clip="music"]');
  await expect(clip).not.toHaveClass(/selected/);
  const origin = await lineAt(page, 0.5);
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await page.mouse.move(origin.x, origin.y + 1);
  await page.mouse.up();
  await expect(clip).toHaveClass(/selected/);
  await expect(readout).toBeHidden();
  expect(Math.abs((await lineAt(page, 0.5)).y - origin.y)).toBeLessThanOrEqual(
    0.5,
  );
  expect(await read()).toEqual(before);
  expect(await gainEdits()).toBe(0);
  // Held past a click, the same pixel is a change.
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await page.mouse.move(origin.x, origin.y + 1);
  await expect(readout).toHaveText("-1.0 dB");
  await page.waitForTimeout(350);
  await page.mouse.up();
  await expect.poll(async () => (await music()).volume).toBe(10 ** (-1 / 20));
  await page.keyboard.press("Control+z");
  await expect.poll(read).toMatchObject({ timeline: before.timeline });
  // A quick drag that went further and came back still commits where it was let go.
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await page.mouse.move(origin.x, origin.y + 3);
  await page.mouse.move(origin.x, origin.y + 1);
  await page.mouse.up();
  await expect.poll(async () => (await music()).volume).toBe(10 ** (-1 / 20));
});

test("releasing Shift mid-drag leaves the gain line where it is, under the pointer", async ({
  page,
  request,
}) => {
  const { read, music, gainEdits } = await openTone(
    page,
    request,
    "Gain Shift",
  );
  const initial = (await read()).timeline;
  const readout = page.locator(".tl-readout");
  const origin = await lineAt(page, 0.5);
  await page.mouse.move(origin.x, origin.y);
  await page.keyboard.down("Shift");
  await page.mouse.down();
  await page.mouse.move(origin.x, origin.y - 40, { steps: 10 });
  await expect(readout).toHaveText("+4.0 dB");
  await page.keyboard.up("Shift");
  const fine = await lineAt(page, 0.5);
  await page.mouse.move(origin.x, origin.y - 36, { steps: 4 });
  // The line goes on from +4 dB and moves the 4 px the pointer did, past unity.
  await expect(readout).toHaveText("-1.2 dB");
  const coarse = await lineAt(page, 0.5);
  expect(Math.abs(coarse.y - (fine.y + 4))).toBeLessThanOrEqual(0.5);
  await page.keyboard.down("Shift");
  await page.mouse.move(origin.x, origin.y - 32, { steps: 4 });
  await expect(readout).toHaveText("-1.6 dB");
  await page.keyboard.up("Shift");
  await page.mouse.up();
  await expect.poll(async () => (await music()).volume).toBe(10 ** (-1.6 / 20));
  // Each change of Shift took hold again, yet the drag is one step back to where it began.
  expect(await gainEdits()).toBe(1);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
});

test("a gain drag inside a fade keeps the line under the pointer", async ({
  page,
  request,
}) => {
  const { read, music } = await openTone(
    page,
    request,
    "Gain in a fade",
    'data-fade-in="2"',
  );
  const initial = (await read()).timeline;
  // Halfway up the fade, where the line is drawn at half the gain's height.
  const origin = await lineAt(page, 0.1);
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  for (let dy = 1; dy <= 3; dy++) {
    await page.mouse.move(origin.x, origin.y - dy);
    await page.waitForTimeout(16);
  }
  await expect(page.locator(".tl-readout")).toHaveText("+8.5 dB");
  expect(
    Math.abs((await lineAt(page, 0.1)).y - (origin.y - 3)),
  ).toBeLessThanOrEqual(0.5);
  await page.mouse.up();
  await expect.poll(async () => (await music()).volume).toBe(10 ** (8.5 / 20));
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
});

test("a gain drag keeps the line and its level under the pointer, scales the waveform, and matches a command", async ({
  page,
  request,
}, info) => {
  const { api, read, gainEdits } = await openTone(
    page,
    request,
    "Gain feedback",
    'data-fade-out="4"',
  );
  const initial = (await read()).timeline;
  // The line a quarter of the way in, clear of the fade.
  const line = () => lineAt(page, 0.25);
  const clip = (await page.locator('[data-clip="music"]').boundingBox())!;
  // How many pixels tall the drawn waveform is at a fraction of the clip's width.
  const wave = (fraction: number) =>
    page.locator("canvas.tl-bodies").evaluate(
      (canvas: HTMLCanvasElement, at) => {
        const box = canvas.getBoundingClientRect();
        const { data } = canvas
          .getContext("2d")!
          .getImageData(
            Math.round((at.x - box.left) * devicePixelRatio),
            Math.round((at.y - box.top) * devicePixelRatio),
            1,
            Math.round(at.height * devicePixelRatio),
          );
        let filled = 0;
        for (let index = 3; index < data.length; index += 4)
          if (data[index]! > 0) filled++;
        return filled;
      },
      {
        x: clip.x + clip.width * fraction,
        y: clip.y,
        height: clip.height,
      },
    );
  await expect.poll(() => wave(0.25)).toBeGreaterThan(12);
  const full = await wave(0.25);
  // A fade and the gain line are one envelope: the waveform narrows along the fade.
  expect(await wave(0.9)).toBeLessThan(full * 0.7);

  const readout = page.locator(".tl-readout");
  const onLine = async (y: number) => {
    const box = (await readout.boundingBox())!;
    expect(Math.abs(box.y + box.height / 2 - y)).toBeLessThanOrEqual(1);
  };
  const origin = await line();
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  // A press names the level on the line before the pointer moves.
  await expect(readout).toHaveText("0.0 dB");
  await onLine(origin.y);
  for (let dy = 1; dy <= 10; dy++) {
    await page.mouse.move(origin.x, origin.y + dy);
    await page.waitForTimeout(16);
  }
  await expect(readout).toHaveText("-16.1 dB");
  const held = await line();
  expect(Math.abs(held.y - (origin.y + 10))).toBeLessThanOrEqual(0.5);
  await onLine(held.y);
  const box = (await readout.boundingBox())!;
  expect(box.x - origin.x).toBeGreaterThan(0);
  expect(box.x - origin.x).toBeLessThan(24);
  // The clip is visibly quieter while the line is held.
  const quiet = await wave(0.25);
  expect(quiet).toBeLessThan(full * 0.6);
  await page.screenshot({ path: info.outputPath("gain-held.png") });
  await page.mouse.up();
  await expect(readout).toBeHidden();
  await expect
    .poll(async () => (await read()).timeline.clips[0]!.volume)
    .toBe(10 ** (-16.1 / 20));
  expect(await gainEdits()).toBe(1);
  expect(await wave(0.25)).toBe(quiet);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
  await expect.poll(() => wave(0.25)).toBe(full);

  // The same gain sent as a command, as an agent sends it, draws the same line and waveform.
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: (await read()).revision,
          commands: [
            { type: "setClip", clipId: "music", volume: 10 ** (-16.1 / 20) },
          ],
        },
      })
    ).ok(),
  ).toBe(true);
  await expect.poll(async () => (await line()).y).toBeCloseTo(held.y, 1);
  await expect.poll(() => wave(0.25)).toBe(quiet);
  await expect(
    page.locator('[data-clip-mix="music"] [data-mix="gain"]'),
  ).toContainText("Gain -16.1 dB");

  // Ducked far down, as a music bed under speech is, the wave keeps a third of its height so
  // its beats still show, and the fade at the end still tapers away from it.
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: (await read()).revision,
          commands: [{ type: "setClip", clipId: "music", volume: 0.01 }],
        },
      })
    ).ok(),
  ).toBe(true);
  await expect.poll(async () => (await line()).y).toBeGreaterThan(held.y + 3);
  await page.waitForTimeout(100);
  const ducked = await wave(0.25);
  expect(ducked).toBeGreaterThan(full * 0.27);
  expect(ducked).toBeLessThanOrEqual(quiet);
  expect(await wave(0.9)).toBeLessThan(ducked * 0.8);
});

test("a horizontal drag from the gain line moves the whole selection, as a body drag does", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Gain handoff", duration: 10 },
      })
    ).json(),
  );
  for (const name of ["Music", "Voice"])
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=10",
      join(project.path, `${name}.wav`),
    ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="10" data-fps="30"><audio id="music" src="Music.wav" data-start="0" data-duration="4" data-track-index="0"></audio><audio id="voice" src="Voice.wav" data-start="0" data-duration="4" data-track-index="1"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const starts = async () =>
    Object.fromEntries(
      TimelineViewSchema.parse(
        await (await request.get(`${api}/timeline`)).json(),
      ).timeline.clips.map((clip) => [clip.id, clip.start]),
    );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 25, y: 5 } });
  await page
    .locator('[data-clip="voice"]')
    .click({ position: { x: 25, y: 5 }, modifiers: ["Control"] });
  await drag(page, '[data-clip-mix="music"] [data-mix="gain"]', 60, 1);
  await expect.poll(async () => (await starts()).music).toBeGreaterThan(0);
  const moved = await starts();
  expect(moved.voice).toBe(moved.music);
});

test("levels and fades of several selected clips move together and keep their balance", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Shared levels", duration: 9 },
      })
    ).json(),
  );
  await exec("ffmpeg", [
    ..."-v error -f lavfi -i sine=frequency=220:duration=9".split(" "),
    join(project.path, "Voice.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="9" data-fps="30"><audio id="loud" src="Voice.wav" data-start="0" data-duration="3" data-track-index="0"></audio><audio id="quiet" src="Voice.wav" data-start="3" data-duration="3" data-track-index="0" data-volume="0.5"></audio><audio id="last" src="Voice.wav" data-start="6" data-duration="3" data-track-index="0"></audio></main></body></html>',
  );
  const clips = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;
  const decibels = async () =>
    (await clips()).map(({ volume }) => 20 * Math.log10(volume ?? 1));
  const levels = (values: number[]) =>
    values.map((value) => value.toFixed(1)).join(" ");
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await page.locator('[data-clip="loud"]').click({ position: { x: 25, y: 5 } });
  await page
    .locator('[data-clip="quiet"]')
    .click({ position: { x: 25, y: 5 }, modifiers: ["Control"] });
  await drag(page, '[data-clip-mix="loud"] [data-mix="gain"]', 0, 6);
  await expect.poll(async () => (await decibels())[0]).toBeLessThan(-3);
  const [loud, quiet, last] = await decibels();
  expect(quiet! - loud!).toBeCloseTo(20 * Math.log10(0.5), 1);
  expect(last).toBe(0);
  await page.keyboard.press("Control+9");
  const gain = page
    .locator(".inspector-audio")
    .getByRole("textbox", { name: "Gain", exact: true });
  await expect(gain).toHaveValue("Mixed");
  await gain.press("ArrowUp");
  await gain.press("ArrowUp");
  await expect(gain).toHaveValue("+2.0 dB");
  await gain.press("Enter");
  await expect
    .poll(async () => levels(await decibels()))
    .toBe(levels([loud! + 2, quiet! + 2, 0]));
  await drag(page, '[data-clip-mix="loud"] [data-mix="fadeIn"]', 40, 0);
  await expect.poll(async () => (await clips())[0]!.fadeIn).toBeGreaterThan(0);
  const fades = (await clips()).map(({ fadeIn }) => fadeIn);
  expect(fades).toEqual([fades[0], fades[0], 0]);
  for (let step = 0; step < 3; step++) await historyStep(page, "Undo");
  await expect
    .poll(async () => levels(await decibels()))
    .toBe(levels([0, 20 * Math.log10(0.5), 0]));
  expect((await clips()).map(({ fadeIn }) => fadeIn)).toEqual([0, 0, 0]);
});

for (const density of ["compact", "normal", "tall"] as const)
  test(`a vertical drag from the middle of an audio clip moves it to another track, at unity and at bed levels, on ${density} tracks`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: `Middle drag ${density}`, duration: 10 },
        })
      ).json(),
    );
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=10",
      join(project.path, "Music.wav"),
    ]);
    // Four clips on A1: at unity, and at -6, -12 and -24 dB, where a music bed sits.
    const levels = [null, -6, -12, -24];
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="10" data-fps="30">${levels
        .map(
          (db, index) =>
            `<audio id="clip-${index}" src="Music.wav" data-start="${index * 2.5}" data-duration="2" data-track-index="0"${db === null ? "" : ` data-volume="${10 ** (db / 20)}"`}></audio>`,
        )
        .join("")}</main></body></html>`,
    );
    const api = `/api/cutroom/projects/${project.id}`;
    const read = async () =>
      TimelineViewSchema.parse(
        await (await request.get(`${api}/timeline`)).json(),
      );
    expect(
      (
        await request.post(`${api}/commands`, {
          data: {
            expectedRevision: (await read()).revision,
            commands: [{ type: "setTrack", index: 1, kind: "audio" }],
          },
        })
      ).ok(),
    ).toBe(true);
    expect(
      (
        await request.put(`${api}/timeline-view`, {
          data: { density, heights: {} },
        })
      ).ok(),
    ).toBe(true);
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator("[data-clip-mix]")).toHaveCount(levels.length);
    const lane = (await page.locator(".tl-lane.audio").nth(1).boundingBox())!;
    const clip = async (index: number) =>
      (await read()).timeline.clips.find(
        (item) => item.id === `clip-${index}`,
      )!;
    for (const [index] of levels.entries()) {
      const before = await clip(index);
      const box = (await page
        .locator(`[data-clip="clip-${index}"]`)
        .boundingBox())!;
      const body = (await page
        .locator(`[data-clip-mix="clip-${index}"] svg`)
        .boundingBox())!;
      // The two places a hand takes a clip: the middle of its box, and of its waveform.
      for (const y of [box.y + box.height / 2, body.y + body.height / 2]) {
        const x = box.x + box.width / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, lane.y + lane.height / 2, { steps: 8 });
        await page.mouse.up();
        await expect.poll(async () => (await clip(index)).track).toBe(1);
        expect(await clip(index)).toMatchObject({
          start: before.start,
          volume: before.volume,
        });
        await page.keyboard.press("Control+z");
        await expect.poll(() => clip(index)).toEqual(before);
        // The clip slides back to its track before the next press can find it there.
        await expect
          .poll(async () =>
            page.locator(`[data-clip="clip-${index}"]`).boundingBox(),
          )
          .toEqual(box);
        await expect(page.locator(".tl-lanes")).not.toHaveAttribute(
          "data-sliding",
        );
      }
    }
  });

test("Alt-click adds volume points, a drag moves one, Alt-click deletes one, each in one undo step, and export plays the envelope the meter shows", async ({
  page,
  request,
}, info) => {
  test.setTimeout(180_000);
  const { api, read, music } = await openTone(page, request, "Volume points");
  const fps = (await read()).timeline.fps;
  const points = async () => volumePoints((await music()).automation, fps);
  const history = async () =>
    (
      (await (await request.get(`${api}/history`)).json()) as {
        entries: { label: string }[];
      }
    ).entries.map((entry) => entry.label);
  const at = async (fraction: number) => {
    const point = await lineAt(page, fraction);
    await page.keyboard.down("Alt");
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up("Alt");
  };
  // The clip is 300 frames long; the line is flat, so new points take its level.
  await at(0.3);
  await expect.poll(points).toEqual([{ frame: 90, gain: 1 }]);
  await at(0.5);
  await expect.poll(points).toEqual([
    { frame: 90, gain: 1 },
    { frame: 150, gain: 1 },
  ]);
  const twoPoints = (await read()).timeline;
  const second = page.locator('[data-clip-mix="music"] [data-point="1"]');
  const originalLine = await lineAt(page, 0.5);
  await drag(page, '[data-clip-mix="music"] [data-point="1"]', 0, 14);
  await expect.poll(async () => (await points())?.[1]?.gain).toBeLessThan(0.3);
  const lowered = (await points())!;
  expect(lowered[1]!.frame).toBe(150);
  // The point is drawn where the line now is.
  const drawn = (await second.boundingBox())!;
  const line = await lineAt(page, 0.5);
  expect(Math.abs(drawn.y + drawn.height / 2 - line.y)).toBeLessThan(1.5);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(twoPoints);
  // History can settle on disk before the curve used by the next click redraws.
  await expect.poll(() => lineAt(page, 0.5)).toEqual(originalLine);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(points).toEqual(lowered);
  await expect.poll(() => lineAt(page, 0.5)).toEqual(line);
  // A third point, then Alt-click on it takes it away again.
  await at(0.8);
  await expect.poll(async () => (await points())?.length).toBe(3);
  const third = (await page
    .locator('[data-clip-mix="music"] [data-point="2"]')
    .boundingBox())!;
  // A point takes presses once the pointer is over its clip.
  await page.mouse.move(third.x + third.width / 2, third.y + third.height / 2);
  await page.keyboard.down("Alt");
  await page.mouse.click(third.x + third.width / 2, third.y + third.height / 2);
  await page.keyboard.up("Alt");
  await expect.poll(points).toEqual(lowered);
  expect((await history()).slice(-7)).toEqual([
    "Add volume point",
    "Add volume point",
    "Move volume point",
    "Undid: Move volume point",
    "Redid: Move volume point",
    "Add volume point",
    "Delete volume point",
  ]);
  await page.screenshot({ path: info.outputPath("volume-points.png") });

  // Export, then play the same timeline and compare the meter with the file across the points.
  // Before the first point, halfway down the ramp, and after the last point.
  const evidence = await meterAgainstExport(page, request, info, [2, 4, 7]);
  const [unity, , low] = evidence;
  const expected = 20 * Math.log10(lowered[1]!.gain);
  expect(low!.exportDb[0]! - unity!.exportDb[0]!).toBeCloseTo(expected, 0);
});

test("Alt-click on a gain line held at +12 dB adds a point at exactly +12 dB, in one undo step", async ({
  page,
  request,
}) => {
  const automation = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "volume",
        points: [
          { t: 0, v: MAX_AUDIO_GAIN },
          { t: 9, v: MAX_AUDIO_GAIN },
        ],
      },
    ],
  }).replaceAll('"', "&quot;");
  const { read, music } = await openTone(
    page,
    request,
    "Point at +12 dB",
    `data-automation="${automation}"`,
  );
  const initial = (await read()).timeline;
  const points = async () =>
    volumePoints((await music()).automation, initial.fps);
  const point = await lineAt(page, 0.5);
  await page.keyboard.down("Alt");
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up("Alt");
  const added = [
    { frame: 0, gain: MAX_AUDIO_GAIN },
    { frame: 150, gain: MAX_AUDIO_GAIN },
    { frame: 270, gain: MAX_AUDIO_GAIN },
  ];
  await expect.poll(points).toEqual(added);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(points).toEqual(added);
});

test("an effect chain built in the inspector and a track's effects play alike in preview and export, each change one undo step", async ({
  page,
  request,
}, info) => {
  test.setTimeout(180_000);
  const { api, read, music } = await openTone(page, request, "Effects rack");
  const history = async () =>
    (
      (await (await request.get(`${api}/history`)).json()) as {
        entries: { label: string }[];
      }
    ).entries.map((entry) => entry.label);
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 7 } });
  const rack = page.getByRole("group", { name: "Effects" });
  await rack.getByRole("button", { name: "Add effect" }).click();
  await page.getByRole("menuitem", { name: "Gain", exact: true }).click();
  await expect.poll(async () => (await music()).fx.length).toBe(1);
  await rack.getByRole("button", { name: "Gain", exact: true }).click();
  const gain = rack.getByLabel("Gain", { exact: true });
  await gain.fill("-6");
  await gain.press("Enter");
  await expect.poll(async () => (await music()).fx[0]?.params.gain).toBe(-6);
  await rack.getByRole("button", { name: "Add preset" }).click();
  await page.getByRole("menuitem", { name: "Cut Rumble" }).click();
  await expect
    .poll(async () => (await music()).fx.map((node) => node.type))
    .toEqual(["gain", "highpass"]);
  // Bypass is one step, and undo brings the effect back exactly as it was.
  const built = (await read()).timeline;
  await rack.getByRole("button", { name: "Bypass Cut Rumble" }).click();
  await expect.poll(async () => (await music()).fx[1]?.enabled).toBe(false);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(built);
  expect((await history()).slice(-5)).toEqual([
    "Add Gain",
    "Edit Gain",
    "Add Cut Rumble",
    "Bypass Cut Rumble",
    "Undid: Bypass Cut Rumble",
  ]);
  // A limiter on the track's bus holds the whole track under -18 dB, and its header says FX.
  const view = await read();
  const track = view.timeline.clips[0]!.track;
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: view.revision,
          commands: [
            {
              type: "setTrack",
              index: track,
              fx: [{ type: "limiter", params: { limit: -18 } }],
            },
          ],
        },
      })
    ).ok(),
  ).toBe(true);
  await expect(page.locator(".tl-track-fx")).toHaveAttribute(
    "data-tip",
    "Limiter",
  );
  await page.locator(".tl-track-fx").click();
  await expect(
    page
      .getByRole("dialog", { name: /effects/ })
      .getByRole("button", { name: "Limiter", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("track-effects.png") });
  await page.keyboard.press("Escape");
  await page.screenshot({ path: info.outputPath("effects-rack.png") });
  const evidence = await meterAgainstExport(page, request, info, [2, 5, 8]);
  // A 0.75 tone is -2.5 dBFS and -6 dB of gain leaves -8.5; the limiter brings it to about -17.
  for (const { exportDb } of evidence) expect(exportDb[0]!).toBeLessThan(-15);
});

test("a compressor opens on one Evenness knob with its settings under Advanced, and jobs add from the menu and from a command", async ({
  page,
  request,
}, info) => {
  const { api, read, music } = await openTone(page, request, "One knob");
  const history = async () =>
    (
      (await (await request.get(`${api}/history`)).json()) as {
        entries: { label: string }[];
      }
    ).entries.map((entry) => entry.label);
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 7 } });
  const rack = page.getByRole("group", { name: "Effects" });
  await rack.getByRole("button", { name: "Add effect" }).click();
  await page.getByRole("menuitem", { name: "Reduce Mud" }).click();
  await expect
    .poll(async () => (await music()).fx[0])
    .toMatchObject({
      type: "peaking",
      label: "Reduce Mud",
      params: { frequency: 250, gain: -3, q: 1.2 },
    });
  await rack.getByRole("button", { name: "Add effect" }).click();
  await page.getByRole("menuitem", { name: "Compressor", exact: true }).click();
  await expect.poll(async () => (await music()).fx.length).toBe(2);
  const added = (await read()).timeline;

  await rack.getByRole("button", { name: "Compressor", exact: true }).click();
  const evenness = rack.getByRole("slider", { name: "Evenness" });
  await expect(evenness).toBeVisible();
  await expect(rack.getByLabel("Threshold")).toBeHidden();
  await evenness.fill("0.8");
  await evenness.blur();
  await expect
    .poll(async () => (await music()).fx[1]?.params)
    .toMatchObject({ threshold: -26.4, ratio: 5.2, makeup: 6.08 });
  await expect(rack.locator(".inspector-fx-profile output")).toHaveText("80%");
  await rack.getByRole("button", { name: "Advanced" }).click();
  await expect(rack.getByLabel("Threshold")).toHaveValue("-26.4");
  await page.screenshot({ path: info.outputPath("one-knob.png") });

  // One knob move is one undo step, and redo puts every setting it moved back.
  const turned = (await read()).timeline;
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(added);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(async () => (await read()).timeline).toEqual(turned);
  expect((await history()).slice(-5)).toEqual([
    "Add Reduce Mud",
    "Add Compressor",
    "Edit Compressor evenness",
    "Undid: Edit Compressor evenness",
    "Redid: Edit Compressor evenness",
  ]);

  // The knob reads its place back from the saved chain.
  await page.reload();
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 7 } });
  await rack.getByRole("button", { name: "Compressor", exact: true }).click();
  await expect(rack.getByRole("slider", { name: "Evenness" })).toHaveValue(
    "0.8",
  );

  // A command, as an agent sends it, adds a job by name too.
  const view = await read();
  expect(
    (
      await request.post(`${api}/commands`, {
        data: {
          expectedRevision: view.revision,
          commands: [
            {
              type: "setClip",
              clipId: "music",
              fx: [
                ...view.timeline.clips[0]!.fx.map(({ id, type }) => ({
                  id,
                  type,
                })),
                { job: "add-clarity" },
              ],
            },
          ],
        },
      })
    ).ok(),
  ).toBe(true);
  await expect(
    rack.getByRole("button", { name: "Add Clarity", exact: true }),
  ).toBeVisible();
  expect((await music()).fx[2]).toMatchObject({
    type: "peaking",
    label: "Add Clarity",
    params: { frequency: 3000, gain: 2.5, q: 1 },
  });
});

test("Space keeps the step it was set to through save, undo and reload, and resetting it undoes changes made under Advanced", async ({
  page,
  request,
}) => {
  const { read, music } = await openTone(page, request, "Space");
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 7 } });
  const rack = page.getByRole("group", { name: "Effects" });
  await rack.getByRole("button", { name: "Add effect" }).click();
  await page.getByRole("menuitem", { name: "Reverb", exact: true }).click();
  await expect.poll(async () => (await music()).fx.length).toBe(1);
  const added = (await read()).timeline;
  await rack.getByRole("button", { name: "Reverb", exact: true }).click();
  const space = rack.getByRole("slider", { name: "Space" });
  const output = rack.locator(".inspector-fx-profile output");
  // The thumb and the percentage beside it always say the same thing.
  const agree = async () =>
    expect(output).toHaveText(
      `${Math.round(Number(await space.inputValue()) * 100)}%`,
    );

  // 51% and 52% both save room size 0.56; the step picked is the one that stays.
  await space.fill("0.52");
  await space.blur();
  await expect
    .poll(async () => (await music()).fx[0]?.params)
    .toMatchObject({ size: 0.56, wet: 0.31, dry: 0.82 });
  await expect(space).toHaveValue("0.52");
  await expect(output).toHaveText("52%");
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(added);
  await expect(space).not.toHaveValue("0.52");
  await agree();
  await page.keyboard.press("Control+Shift+z");
  await expect(space).toHaveValue("0.52");
  await agree();
  await page.reload();
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await page
    .locator('[data-clip="music"]')
    .click({ position: { x: 40, y: 7 } });
  await rack.getByRole("button", { name: "Reverb", exact: true }).click();
  expect((await music()).fx[0]?.params).toMatchObject({ wet: 0.31 });
  await expect(space).toHaveValue("0.52");
  await agree();

  // At 50%, Wet changed by hand, then a double-click on Space puts the profile's Wet back.
  await space.fill("0.5");
  await space.blur();
  await expect.poll(async () => (await music()).fx[0]?.params.wet).toBe(0.3);
  await rack.getByRole("button", { name: "Advanced" }).click();
  const wet = rack.getByLabel("Wet", { exact: true });
  await wet.fill("0.9");
  await wet.press("Enter");
  await expect.poll(async () => (await music()).fx[0]?.params.wet).toBe(0.9);
  await expect(output).toHaveText("50%");
  await rack.locator(".inspector-fx-profile label").dblclick();
  await expect.poll(async () => (await music()).fx[0]?.params.wet).toBe(0.3);
});

test("Even out levels is one named undo step that keeps each clip's gain in its details, and a one-clip plan names its gain", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Even out levels", duration: 6 },
      })
    ).json(),
  );
  // Three lines of one recording, each at its own level.
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='(0.03*between(t,0,2)+0.4*between(t,2,4)+0.12*between(t,4,6))*sin(2*PI*180*t)':d=6:s=48000",
    join(project.path, "Dialogue.wav"),
  ]);
  const lines = [0, 1, 2]
    .map(
      (i) =>
        `<audio id="line${i}" src="Dialogue.wav" data-start="${2 * i}" data-duration="2" data-media-start="${2 * i}" data-track-index="1"></audio>`,
    )
    .join("");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="6" data-fps="30">${lines}</main></body></html>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const gains = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline.clips.map((clip) => clip.volume);
  await defaultAudioRows(request, api);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();

  await page
    .locator('[data-clip="line0"]')
    .click({ position: { x: 20, y: 7 } });
  for (const id of ["line1", "line2"])
    await page
      .locator(`[data-clip="${id}"]`)
      .click({ position: { x: 20, y: 7 }, modifiers: ["Shift"] });
  await page
    .locator('[data-clip="line2"]')
    .click({ button: "right", position: { x: 20, y: 7 } });
  await openMenuGroup(page, "Audio");
  await page.getByRole("menuitem", { name: "Even out levels" }).click();
  await expect.poll(gains).not.toContain(null);
  const evened = await gains();
  expect(new Set(evened).size).toBe(3);

  await expect
    .poll(async () => (await readRow(page, "Project", /^Undo/)).label)
    .toBe("Undo Even out levels");
  const { entries } = z
    .object({ entries: z.array(z.object({ label: z.string() })) })
    .parse(await (await request.get(`${api}/history`)).json());
  expect(entries.at(-1)?.label).toBe("Even out levels");
  // The change list still says what each clip's gain became.
  await expect(
    page.locator(".inspector-history .inspector-change").first(),
  ).toHaveAttribute(
    "title",
    /(Set gain to [+-]\d+\.\d dB for Dialogue\.wav\n){3}/,
  );

  await historyStep(page, "Undo");
  await expect.poll(gains).toEqual([null, null, null]);
  await expect
    .poll(async () => (await readRow(page, "Project", /^Redo/)).label)
    .toBe("Redo Even out levels");
  await historyStep(page, "Redo");
  await expect.poll(gains).toEqual(evened);

  // A plan for one clip names the gain it set, as before.
  await page
    .locator('[data-clip="line1"]')
    .click({ position: { x: 20, y: 7 } });
  await page
    .locator('[data-clip="line1"]')
    .click({ button: "right", position: { x: 20, y: 7 } });
  await openMenuGroup(page, "Audio");
  await page
    .getByRole("menuitem", { name: "Normalize loudness to -16 LUFS" })
    .click();
  await expect.poll(async () => (await gains())[1]).not.toBe(evened[1]);
  await expect
    .poll(async () => (await readRow(page, "Project", /^Undo/)).label)
    .toMatch(/^Undo Set gain to [+-]\d+\.\d dB$/);
});

test("Duck under voice lowers a music bed only while the voice speaks, Normalize loudness sets clip gain, and an export at -16 LUFS delivers the mix there", async ({
  page,
  request,
}, info) => {
  test.setTimeout(240_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Voice over music", duration: 10 },
      })
    ).json(),
  );
  // The voice speaks 1-3 s and 6-8 s on the left; the music plays throughout on the right.
  for (const [name, expression] of [
    ["Narration.wav", "0.2*sin(2*PI*440*t)*(between(t,1,3)+between(t,6,8))|0"],
    ["Music.wav", "0|0.5*sin(2*PI*110*t)"],
  ] as const)
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc='${expression}':d=10:s=48000`,
      join(project.path, name),
    ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="10" data-fps="30"><audio id="narration" src="Narration.wav" data-start="0" data-duration="10" data-track-index="1"></audio><audio id="music" src="Music.wav" data-start="0" data-duration="10" data-track-index="2"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  const clip = async (id: string) =>
    (await read()).timeline.clips.find((each) => each.id === id)!;
  await defaultAudioRows(request, api);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await settledPpf(page);
  const fps = (await read()).timeline.fps;
  const initial = (await read()).timeline;

  await page
    .locator('[data-clip="music"]')
    .click({ button: "right", position: { x: 40, y: 7 } });
  await openMenuGroup(page, "Audio");
  await page.getByRole("menuitem", { name: "Duck under voice" }).click();
  await expect
    .poll(async () => volumePoints((await clip("music")).automation, fps))
    .not.toBeNull();
  const duck = volumePoints((await clip("music")).automation, fps)!;
  const at = (frame: number) => {
    const after = duck.findIndex((point) => point.frame >= frame);
    const [a, b] = [duck[after - 1]!, duck[after]!];
    return b.frame === frame
      ? b.gain
      : a.gain + ((b.gain - a.gain) * (frame - a.frame)) / (b.frame - a.frame);
  };
  const down = 10 ** (-12 / 20);
  // Down by 12 dB under each phrase, up again in the 3 s between them and at the ends.
  for (const [frame, gain] of [
    [0, 1],
    [60, down],
    [135, 1],
    [210, down],
    [290, 1],
  ] as const)
    expect(at(frame)).toBeCloseTo(gain, 2);
  await expect(
    page.locator('[data-clip-mix="music"] [data-point]'),
  ).toHaveCount(duck.length);
  await page.screenshot({ path: info.outputPath("ducked.png") });
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(initial);
  await page.keyboard.press("Control+Shift+z");
  await expect
    .poll(async () => volumePoints((await clip("music")).automation, fps))
    .toEqual(duck);

  await page
    .locator('[data-clip="narration"]')
    .click({ button: "right", position: { x: 40, y: 7 } });
  await openMenuGroup(page, "Audio");
  await page
    .getByRole("menuitem", { name: "Normalize loudness to -16 LUFS" })
    .click();
  await expect
    .poll(async () => (await clip("narration")).volume)
    .not.toBeNull();
  const voiceGain = (await clip("narration")).volume!;

  // The mix exports as the meter shows it. The voice is left and the bed right, so the meter
  // and the file show each on its own.
  const plain = await exportTimeline(page, request, info);
  const evidence = await meterAgainst(page, info, plain, [2, 4.5, 7]);

  // An export at -16 LUFS delivers the mix there and leaves Main alone.
  let delivered = 0;
  await exportTimeline(
    page,
    request,
    info,
    async (dialog) => {
      const row = dialog.getByText(/^-?\d+\.\d LUFS, peaks -?\d+\.\d dBTP/);
      await expect(row).toBeVisible();
      delivered = Number.parseFloat((await row.textContent())!);
      await page.screenshot({ path: info.outputPath("normalized.png") });
    },
    async (dialog) => {
      await dialog.getByRole("combobox", { name: "Loudness" }).click();
      await page.getByRole("option", { name: "-16 LUFS", exact: true }).click();
    },
  );
  expect(Math.abs(delivered + 16)).toBeLessThan(0.3);
  expect((await read()).timeline.main).toEqual(initial.main);

  await writeFile(
    info.outputPath("duck-loudness.json"),
    JSON.stringify(
      {
        duck,
        voiceGainDb: 20 * Math.log10(voiceGain),
        meterAgainstExport: evidence,
        deliveredLufs: delivered,
      },
      null,
      2,
    ),
  );
});

test("Duck under voice refuses a save if the voice moved after analysis", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Move the narration", duration: 9 },
      })
    ).json(),
  );
  for (const [name, frequency] of [
    ["voice", 440],
    ["bed", 110],
  ] as const)
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:sample_rate=48000:duration=9`,
      join(project.path, `${name}.wav`),
    ]);
  await writeFile(
    join(project.path, "index.html"),
    '<main data-composition-id="main" data-width="320" data-height="240" data-duration="9" data-fps="30"><audio id="voice" src="voice.wav" data-start="1" data-duration="2" data-track-index="1"></audio><audio id="music" src="bed.wav" data-start="0" data-duration="9" data-track-index="2"></audio></main>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  await defaultAudioRows(request, api);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await settledPpf(page);
  await page.route(
    "**/commands",
    async (route) => {
      // Only the voice moves. The gain points are being written to the untouched music clip.
      await request.post(`${api}/commands`, {
        headers: { "x-cutroom-agent": "external" },
        data: {
          expectedRevision: (await read()).revision,
          commands: [{ type: "move", clipIds: ["voice"], by: 90 }],
        },
        failOnStatusCode: true,
      });
      await route.continue();
    },
    { times: 1 },
  );

  await page
    .locator('[data-clip="music"]')
    .click({ button: "right", position: { x: 40, y: 7 } });
  await openMenuGroup(page, "Audio");
  await page.getByRole("menuitem", { name: "Duck under voice" }).click();
  await expect(page.locator(".toast")).toContainText(
    "changed during audio analysis",
  );
  const { clips } = (await read()).timeline;
  expect(clips.find((clip) => clip.id === "voice")?.start).toBe(120);
  expect(clips.find((clip) => clip.id === "music")?.automation).toBeNull();
});

test("Duck, Carve and Normalize change nothing when another timeline opens while they measure", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Mix two timelines", duration: 4 },
      })
    ).json(),
  );
  for (const [name, frequency] of [
    ["Narration.wav", 440],
    ["Music.wav", 110],
  ] as const)
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:sample_rate=48000:duration=4`,
      join(project.path, name),
    ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="4" data-fps="30"><audio id="narration" src="Narration.wav" data-start="0" data-duration="4" data-track-index="1"></audio><audio id="music" src="Music.wav" data-start="0" data-duration="4" data-track-index="2"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const duplicated = await request.post(`${api}/timelines/duplicate`, {
    data: { name: "Cut" },
  });
  expect(duplicated.ok()).toBe(true);
  const read = async () =>
    Promise.all(
      ["index.html", "Cut.html"].map(
        async (composition) =>
          TimelineViewSchema.parse(
            await (
              await request.get(`${api}/timeline?composition=${composition}`)
            ).json(),
          ).timeline.clips,
      ),
    );
  const initial = await read();
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const open = async (path: string) => {
    const row = media.locator(`[data-path="${path}"]`);
    await row.dblclick();
    await expect(row).toHaveAttribute("aria-current", "true");
  };
  for (const item of [
    "Duck under voice",
    "Carve under voice",
    "Normalize loudness to -16 LUFS",
  ]) {
    await open("index.html");
    const measured = Promise.withResolvers<void>();
    await page.route("**/audio/*?composition=*", async (route) => {
      const response = await route.fetch();
      await measured.promise;
      await route.fulfill({ response });
    });
    await page
      .locator('[data-clip="music"]')
      .click({ button: "right", position: { x: 40, y: 7 } });
    await openMenuGroup(page, "Audio");
    await page.getByRole("menuitem", { name: item }).click();
    await open("Cut.html");
    measured.resolve();
    await expect
      .soft(page.locator(".toast"))
      .toContainText(
        "Nothing changed because index.html is no longer open. Open it and try again.",
      );
    await page.screenshot({ path: info.outputPath(`${item}.png`) });
    expect.soft(await read(), item).toEqual(initial);
    await page.unroute("**/audio/*?composition=*");
  }
});

test("Carve under voice cuts a music bed only in the voice's bands, plays the cut in preview and export, and undoes in one step", async ({
  page,
  request,
}, info) => {
  test.setTimeout(240_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Carve", duration: 10 },
      })
    ).json(),
  );
  // A voice loudest at 2.5 kHz on the left; on the right, music at 2.5 kHz and -6 dBFS.
  for (const [name, expression] of [
    [
      "Narration.wav",
      "(0.2*sin(2*PI*2500*t)+0.02*sin(2*PI*200*t))*(between(t,1,3)+between(t,6,8))|0",
    ],
    ["Music.wav", "0|0.5*sin(2*PI*2500*t)"],
  ] as const)
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc='${expression}':d=10:s=48000`,
      join(project.path, name),
    ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="10" data-fps="30"><audio id="narration" src="Narration.wav" data-start="0" data-duration="10" data-track-index="1"></audio><audio id="music" src="Music.wav" data-start="0" data-duration="10" data-track-index="2"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline;
  const music = async () =>
    (await read()).clips.find((each) => each.id === "music")!;
  await defaultAudioRows(request, api);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await settledPpf(page);
  const initial = await read();

  await page
    .locator('[data-clip="music"]')
    .click({ button: "right", position: { x: 40, y: 7 } });
  await openMenuGroup(page, "Audio");
  await page.getByRole("menuitem", { name: "Carve under voice" }).click();
  await expect
    .poll(async () => (await music()).carve)
    .toEqual({
      sources: ["narration"],
      strength: 0.25,
      enabled: true,
    });
  const cuts = (await music()).fx;
  expect(cuts.every((node) => node.type === "peaking" && node.carve)).toBe(
    true,
  );
  expect(cuts.map((node) => node.params.frequency)).toContain(2500);
  const html = await readFile(join(project.path, "index.html"), "utf8");
  expect(html).toContain("data-fx-carve=");
  expect(html).toContain("fromCarve");

  const rack = page.getByRole("group", { name: "Effects" });
  await expect(
    rack.getByRole("button", { name: "Carve 2.5 kHz", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("carved.png") });

  await page.keyboard.press("Control+z");
  await expect.poll(read).toEqual(initial);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(async () => (await music()).fx).toEqual(cuts);

  // Between phrases the music alone plays, cut where the voice speaks.
  const [between] = await meterAgainstExport(page, request, info, [4.5]);
  expect(between!.exportDb[1]!).toBeLessThan(-10);
  expect(between!.exportDb[1]!).toBeGreaterThan(-20);
});

test("clip normalization exports mono and stereo clips at -16 LUFS", async ({
  page,
  request,
}, info) => {
  test.setTimeout(120_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Mono and stereo", width: 320, height: 240, duration: 6 },
      })
    ).json(),
  );
  const clips = [
    {
      id: "mono",
      start: 0,
      // The loud part spans the source trim from 1 to 4 seconds.
      tone: "0.125*sin(2*PI*440*t)*(0.25+0.75*between(t,1,4))",
    },
    {
      id: "stereo",
      start: 3,
      tone: "0.125*sin(2*PI*440*t)|0.0625*sin(2*PI*880*t)",
    },
  ];
  for (const { id, tone } of clips)
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc='${tone}':d=5:s=48000`,
      join(project.path, `${id}.wav`),
    ]);
  const audio = clips
    .map(
      ({ id, start }) =>
        `<audio id="${id}" src="${id}.wav" data-start="${start}" data-duration="3" data-media-start="1" data-track-index="1"></audio>`,
    )
    .join("");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="6" data-fps="30">${audio}</main></body></html>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await defaultAudioRows(request, api);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  for (const { id } of clips) {
    await page
      .locator(`[data-clip="${id}"]`)
      .click({ button: "right", position: { x: 40, y: 7 } });
    await openMenuGroup(page, "Audio");
    await page
      .getByRole("menuitem", { name: "Normalize loudness to -16 LUFS" })
      .click();
    await expect
      .poll(async () => {
        const { timeline } = TimelineViewSchema.parse(
          await (await request.get(`${api}/timeline`)).json(),
        );
        return timeline.clips.find((clip) => clip.id === id)!.volume;
      })
      .not.toBeNull();
  }
  const output = await exportTimeline(page, request, info);
  for (const { id, start } of clips) {
    const { stderr } = await exec("ffmpeg", [
      "-hide_banner",
      "-nostats",
      "-ss",
      String(start + 0.25),
      "-t",
      "2.5",
      "-i",
      output,
      "-vn",
      "-af",
      "ebur128",
      "-f",
      "null",
      "-",
    ]);
    const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
    const lufs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1]);
    expect(lufs, `${id} clip in the exported MP4`).toBeCloseTo(-16, 0);
  }
});
