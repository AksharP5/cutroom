import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import type { Project } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { waitFrames } from "./position-helpers";
import { keymap } from "../src/client/keymap";
import { installWorkCounters, measureWork, settle } from "./work-counts";
import { createEmptyProject } from "./empty-project";
import { test, expect } from "./fixtures";
import {
  readTimeline,
  timelinePick,
  waitForTimelineBodies,
} from "./timeline-picks";
import {
  timelineFrames,
  timelineWorkload,
} from "../scripts/timeline-performance";

async function screenRow(page: Page, x: number, y: number, width: number) {
  const strip = await page.screenshot({
    clip: { x: Math.round(x), y: Math.round(y), width, height: 1 },
  });
  return page.evaluate(async (png) => {
    const picture = new Image();
    picture.src = `data:image/png;base64,${png}`;
    await picture.decode();
    const canvas = new OffscreenCanvas(picture.width, picture.height);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(picture, 0, 0);
    const pixels = ctx.getImageData(0, 0, picture.width, 1).data;
    return Array.from(
      { length: picture.width },
      (_, i) =>
        [pixels[4 * i]!, pixels[4 * i + 1]!, pixels[4 * i + 2]!] as const,
    );
  }, strip.toString("base64"));
}

async function openAtFit(
  page: Page,
  project: Project,
  clips: string[],
  framesPerPixel = 1,
) {
  const file = join(project.path, "index.html");
  const save = (frames: number) =>
    writeFile(
      file,
      `<main data-composition-id="main" data-fps="30" data-duration="${frames / 30}">${clips.join("")}</main>`,
    );

  await save(1200);
  await page.goto(`/#project/${project.id}`);
  const grid = page.locator(".tl-grid");
  const viewWidth = () =>
    grid.evaluate((element: HTMLElement) =>
      parseFloat(element.style.getPropertyValue("--view")),
    );
  await expect.poll(viewWidth).toBeGreaterThan(32);
  const width = await viewWidth();
  await save((width - 32) * framesPerPixel);
  await page.reload();
  await expect
    .poll(() =>
      grid.evaluate((element: HTMLElement) =>
        Number(element.style.getPropertyValue("--ppf")),
      ),
    )
    .toBe(1 / framesPerPixel);
}

test("a click and the Clip menu agree on the same narrow cut after zooming", async ({
  page,
  baseURL,
}) => {
  const project = await createEmptyProject(page, baseURL, {
    name: "Narrow cuts",
  });
  await writeFile(
    join(project.path, "still.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="45"><rect width="80" height="45" fill="orange"/></svg>',
  );
  const clips = Array.from(
    { length: 128 },
    (_, i) =>
      `<img id="shot-${i}" class="clip" data-track-index="0" data-start="${i / 30}" data-duration="${1 / 30}" src="still.svg">`,
  );
  await openAtFit(page, project, clips, 4);
  await page.keyboard.press("Control+4");
  await page.keyboard.press("Control+Equal");
  await expect
    .poll(() =>
      page
        .locator(".tl-grid")
        .evaluate((grid: HTMLElement) =>
          Number(grid.style.getPropertyValue("--ppf")),
        ),
    )
    .toBe(0.375);
  await waitFrames(page, 3);

  // Shots 64 and 65 both start in column 24. Shot 66 begins in the next column.
  const { left, y } = await timelinePick(page, {
    track: 0,
    start: 0,
    duration: 1,
  });
  const x = Math.round(left) + 24;
  const selected = page.locator(".tl-clip.selected");
  await page.mouse.click(x, y);
  await expect(selected).toHaveAttribute("data-clip", "shot-65");
  await page.mouse.click(x, y);
  await expect(selected).toHaveCount(0);
  await page.mouse.click(x, y, { button: "right" });
  await expect(
    page.getByRole("menu", { name: "Clip", exact: true }),
  ).toBeVisible();
  await expect(selected).toHaveAttribute("data-clip", "shot-65");
});

test("a waveform repeats from the trim and draws each cut from the incoming sound", async ({
  page,
  baseURL,
}) => {
  const project = await createEmptyProject(page, baseURL, {
    name: "Waveform joins",
  });
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='if(lt(t,0.8),0.8*sin(2*PI*t*440),0)':s=48000:d=2",
    join(project.path, "burst.wav"),
  ]);
  const clips: string[] = [];
  let frame = 0;
  const add = (length: number, offset: number, extra = "") => {
    clips.push(
      `<audio id="bite-${frame}" class="clip" data-track-index="0" data-start="${frame / 30}" data-duration="${length / 30}" data-media-start="${offset}" src="burst.wav" ${extra}></audio>`,
    );
    frame += length;
  };
  // Five repetitions of six loud frames and eighteen quiet ones.
  add(120, 0.4, 'loop data-playback-rate="2"');
  for (const start of [0, 0.832]) {
    add(18, 0);
    for (let i = 0; i < 8; i++) add(2, start);
  }
  await openAtFit(page, project, clips);
  const {
    clips: [bed],
  } = await readTimeline(page.request, project.id);
  const { left, y } = await timelinePick(page, bed!);
  await expect
    .poll(async () => {
      const row = await screenRow(page, left, y - 5, frame);
      const loud = (at: number) => row[at]![1]! > 100;
      return {
        loop: [3, 15, 27, 39, 51, 63, 75, 87, 99, 111].map(loud),
        restart: [136, 137, 138, 139].map(loud),
        quiet: [170, 171, 172, 173].map(loud),
      };
    })
    .toEqual({
      loop: [true, false, true, false, true, false, true, false, true, false],
      restart: [true, true, true, true],
      quiet: [false, false, false, false],
    });
});

test("a one-frame sound stays visible and selectable at Fit", async ({
  page,
  baseURL,
}) => {
  const project = await createEmptyProject(page, baseURL, {
    name: "Short sound at Fit",
  });
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:duration=0.005",
    "-af",
    "volume=0.05",
    join(project.path, "click.wav"),
  ]);
  await openAtFit(
    page,
    project,
    [
      '<audio id="hit" class="clip" data-track-index="0" data-start="8" data-duration="0.033333" src="click.wav"></audio>',
    ],
    4,
  );
  const hit = page.locator('[data-clip="hit"]');
  await expect(hit).toBeVisible();
  const { x, y, height } = (await hit.boundingBox())!;
  const aboveWave = y + height / 4;
  const [empty, sound] = await screenRow(page, x - 1, aboveWave, 2);
  expect(sound![1] - empty![1]).toBeGreaterThan(50);
  await page.mouse.click(Math.round(x), aboveWave);
  await expect(page.locator('[data-clip-outline="hit"]')).toBeVisible();
});

test("cuts between narrow and wide clips always break the rail", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Mixed-width cuts" },
      })
    ).json(),
  );
  const durations = [12, 20, 20, 12, 12, 20];
  let start = 0;
  const clips = durations.map((duration, index) => {
    const at = start;
    start += duration;
    return `<div id="cut-${index}" class="clip" data-track-index="0" data-start="${at / 30}" data-duration="${duration / 30}">Picture</div>`;
  });
  await openAtFit(page, project, clips);
  const boxes = await page
    .locator('[data-clip^="cut-"]')
    .evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, width } = element.getBoundingClientRect();
        return { x, y, width };
      }),
    );
  expect(boxes).toHaveLength(durations.length);
  const x = Math.round(boxes[0]!.x);
  const row = await screenRow(page, x, boxes[0]!.y + 1, start);
  const cuts = boxes.slice(1).map((box) => Math.round(box.x - x));
  const contrasts = cuts.map((cut) =>
    Math.max(
      ...row[cut - 1]!.map((value, channel) =>
        Math.abs(value - row[cut - 6]![channel]!),
      ),
    ),
  );
  for (const [index, difference] of contrasts.entries())
    expect(difference, `rail at cut ${index + 1}`).toBeGreaterThan(20);
});

test("the first footage on an empty timeline zooms out to show all of it, and later clips leave the zoom alone", async ({
  page,
  request,
  baseURL,
}) => {
  const project = await createEmptyProject(page, baseURL, {
    name: "First footage",
  });
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "sine=frequency=220:duration=40",
    join(project.path, "voice.wav"),
  ]);
  const path = `/api/cutroom/projects/${project.id}`;
  const insert = async (
    track: number,
    at: number,
    clip: Extract<CommandInput, { type: "insert" }>["clip"],
  ) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${path}/timeline`)).json(),
    );
    const response = await request.post(`${path}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [{ type: "insert", track, at, clip }],
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const clips = timeline.locator(".tl-lanes [data-clip]");
  const zoom = () =>
    timeline
      .locator(".tl-grid")
      .evaluate((grid: HTMLElement) =>
        Number(grid.style.getPropertyValue("--ppf")),
      );
  await expect.poll(zoom).toBeGreaterThan(0);
  const empty = await zoom();

  // A title is not footage: the ten seconds an empty timeline shows stay.
  await insert(0, 0, { kind: "title", text: "Hello", duration: 60 });
  await expect(clips).toHaveCount(1);
  expect(await zoom()).toBe(empty);

  const voice = { kind: "audio", src: "voice.wav", duration: 1200 } as const;
  await insert(1, 0, voice);
  await expect(clips).toHaveCount(2);
  await expect.poll(zoom).toBeLessThan(empty / 3);
  const lanes = (await timeline.locator(".tl-scroll").boundingBox())!;
  const first = (await clips.last().boundingBox())!;
  expect(first.x + first.width).toBeLessThanOrEqual(lanes.x + lanes.width);

  const fitted = await zoom();
  await insert(1, 1200, voice);
  await expect.poll(() => clips.count()).toBe(3);
  expect(await zoom()).toBe(fitted);

  // Clearing the timeline and then undoing it is not another first import.
  await clips.first().click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await expect(clips).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(clips).toHaveCount(3);
  expect(await zoom()).toBe(fitted);
});

test(
  "1,000 clips show a continuous strip at Fit and keep their own picks at both zoom levels",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(180_000);
    const project = await timelineWorkload(request, 1000);
    await page.goto(`/#project/${project.id}`);
    const timeline = page.getByRole("region", { name: "Timeline" });
    const clip = (id: string) => timeline.locator(`[data-clip="${id}"]`);
    const name = (id: string) =>
      timeline.locator(`[data-clip-label="${id}"] .tl-name`);
    const run = timeline.locator("[data-run]");
    await waitForTimelineBodies(page);
    const model = await readTimeline(request, project.id);
    expect(model.clips).toHaveLength(1000);
    const shot = (id: string) => model.clips.find((clip) => clip.id === id)!;
    const point = (id: string) => timelinePick(page, shot(id));
    const outline = (id: string) =>
      timeline.locator(`[data-clip-outline="${id}"]`);
    await expect(clip("talk-4")).toHaveCount(0);
    await expect(clip("title-0")).toHaveCount(1);
    await expect(run).toHaveCount(1);
    await expect(run).toHaveText("talk.mp4 490 clips");
    await expect(name("talk-4")).toHaveCount(0);

    // The canvas fallback preserves the native clip description without a positioned box.
    const accessibility = await page.context().newCDPSession(page);
    const { root } = await accessibility.send("DOM.getDocument");
    const { nodeId } = await accessibility.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: '.tl-bodies [data-clip-description="talk-4"]',
    });
    const { nodes } = await accessibility.send(
      "Accessibility.getPartialAXTree",
      { nodeId },
    );
    expect(nodes[0]).toMatchObject({
      ignored: false,
      description: { value: "talk-4" },
    });
    await accessibility.detach();

    const pixel = (x: number, y: number) =>
      timeline.locator(".tl-bodies").evaluate(
        (canvas, at) => {
          if (!(canvas instanceof HTMLCanvasElement))
            throw new Error("Missing timeline canvas");
          const box = canvas.getBoundingClientRect();
          const ctx = canvas.getContext("2d")!;
          return [
            ...ctx.getImageData(
              Math.round((at.x - box.left) * devicePixelRatio),
              Math.round((at.y - box.top) * devicePixelRatio),
              1,
              1,
            ).data,
          ];
        },
        { x, y },
      );

    // A cut's picture and waveform continue across the pixel between their hit boxes. The
    // waveform is solid in its lower part, under its quieter peaks.
    const image = await point("talk-5");
    const wave = await point("voice-5");
    await expect
      .poll(async () =>
        Math.max(...(await pixel(image.left - 1, image.top + 18)).slice(0, 3)),
      )
      .toBeGreaterThan(70);
    await expect
      .poll(async () => (await pixel(wave.left - 1, wave.bottom - 24))[1]!)
      .toBeGreaterThan(100);

    const pick = async (id: string) => {
      const { x, y } = await point(id);
      await page.mouse.click(x, y);
      await expect(outline(id)).toHaveCount(1);
    };
    await pick("talk-4");
    await expect(outline("voice-4")).toHaveCount(1);
    await expect(name("talk-4")).toBeVisible();
    await expect(run).toBeHidden();
    await page.getByRole("region", { name: "Viewer", exact: true }).click();
    const wheel = await timelineFrames(page, "wheel");
    expect(wheel.inputs).toBe(16);
    const maxGap = Math.max(...wheel.frames);
    console.log(JSON.stringify({ clips: 1000, wheelMax: maxGap }));
    expect(maxGap).toBeLessThan(250);

    // Return to Fit for the input and drawing checks, away from the timed wheel run.
    await page.getByRole("slider", { name: "Zoom", exact: true }).dblclick();
    await waitForTimelineBodies(page);
    await page.keyboard.press("Escape");

    // A two-pixel outline on both sides of each tiny clip used to turn the
    // entire green waveform white. Sample the screen, including the selection.
    await page.keyboard.press("Control+a");
    await expect(outline("voice-5")).toHaveCount(1);
    const selected = await screenRow(page, wave.left, wave.bottom - 24, 72);
    expect(
      selected.filter(([r, g, b]) => g > r + 30 && g > b).length,
    ).toBeGreaterThan(64);

    // A single painted pixel has to move the group, even on a cut at Fit.
    const distant = outline("voice-200");
    const before = (await distant.boundingBox())!;
    const grab = Math.round(image.left);
    await page.mouse.move(grab, image.y);
    await page.mouse.down();
    await page.mouse.move(grab + 18, image.y, { steps: 3 });
    await expect
      .poll(async () => (await distant.boundingBox())?.x ?? 0)
      .toBeGreaterThan(before.x + 8);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect
      .poll(async () => (await distant.boundingBox())?.x ?? 0)
      .toBeCloseTo(before.x, 0);
    await page.keyboard.press("Escape");

    const railPoint = await point("talk-4");
    // At Fit the midpoint can round onto the trailing notch. Read the rail one pixel before it.
    const railX = railPoint.end - 2;
    const railY = railPoint.top + 1;
    const rail = await pixel(railX, railY);
    expect(rail[3]).toBe(255);
    const lock = timeline.getByRole("button", { name: "Lock A1", exact: true });
    await lock.click();
    await expect(lock).toHaveAttribute("aria-pressed", "true");
    await expect(clip("voice-4")).toHaveCount(1);
    await expect.poll(() => pixel(railX, railY)).toEqual(rail);
    await lock.click();
    await expect(lock).toHaveAttribute("aria-pressed", "false");

    const pickAt = await point("talk-4");
    const menu = page.getByRole("menu", { name: "Clip", exact: true });
    await page.mouse.click(pickAt.x, pickAt.y, { button: "right" });
    await expect(outline("talk-4")).toHaveCount(1);
    await expect(outline("voice-4")).toHaveCount(1);
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+F10");
    await expect(
      menu.getByRole("menuitem", { name: keymap.editCut.label, exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");

    // The box's leading painted pixel, the nearest to its fractional CSS left, picks it.
    await page.keyboard.press("Escape");
    const edge = await point("talk-7");
    await page.mouse.click(Math.round(edge.left), edge.y, { button: "right" });
    await expect(menu).toBeVisible();
    await expect(outline("talk-7")).toHaveCount(1);
    await page.keyboard.press("Escape");

    // Each pixel column picks the clip drawn there; a clip's rail ends in a one-pixel notch.
    await page.keyboard.press("Escape");
    const first = await point("talk-145");
    const owners: [number, string][] = [];
    let owner = 145;
    for (
      let x = Math.round(first.left);
      owner < 150 && x < first.left + 20;
      x++
    ) {
      owners.push([x, `talk-${owner}`]);
      if (Math.max(...(await pixel(x, first.top + 1)).slice(0, 3)) < 100)
        owner++;
    }
    expect(owner).toBe(150);
    for (const [x, id] of owners) {
      await page.mouse.click(x, first.y, { button: "right" });
      await expect(menu).toBeVisible();
      await expect(outline(id)).toHaveCount(1);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }

    // Once a zoom out of Fit settles, clips are boxes with fractional edges. A right-click
    // still acts on the clip drawn in the pixel column under the pointer.
    const lanes = timeline.locator(".tl-lanes");
    await lanes.evaluate(
      (node, at) =>
        node.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: -20,
            ctrlKey: true,
            clientX: at.x,
            clientY: at.y,
            bubbles: true,
            cancelable: true,
          }),
        ),
      { x: first.x + 7, y: first.y },
    );
    await expect(clip("talk-145")).toHaveCount(1);
    await expect(lanes.locator(".tl-scaled")).toHaveAttribute("style", "");
    const zoomed = await point("talk-145");
    const from = Math.round(zoomed.left);
    const strip = await screenRow(page, from, zoomed.top, 24);
    const dark = strip.map((rgb) => Math.max(...rgb) < 100);
    const drawn: [number, string][] = [];
    owner = 145;
    for (let x = 0; owner < 150 && x < dark.length; x++) {
      drawn.push([from + x, `talk-${owner}`]);
      if (dark[x]) owner++;
    }
    expect(owner).toBe(150);
    for (const [x, id] of drawn) {
      await page.mouse.click(x, zoomed.y, { button: "right" });
      await expect(menu).toBeVisible();
      await expect(outline(id)).toHaveCount(1);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }
    await page.getByRole("slider", { name: "Zoom", exact: true }).dblclick();
    await waitForTimelineBodies(page);

    // A real gap in the upper lane keeps the menu on the empty timeline.
    const destination = await point("title-0");
    await page.mouse.click(destination.end + 12, destination.y, {
      button: "right",
    });
    await expect(menu).toBeVisible();
    await expect(outline("talk-7")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.keyboard.press("Escape");
    await page.mouse.move(pickAt.x, pickAt.y);
    await page.mouse.down();
    await page.mouse.move(pickAt.x + 18, destination.y, { steps: 6 });
    await expect(clip("talk-4")).toHaveAttribute("data-held", "");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(clip("talk-4")).not.toHaveAttribute("data-held", "");
    expect((await readTimeline(request, project.id)).clips).toEqual(
      model.clips,
    );
    await expect(outline("talk-4")).toHaveCount(1);
    await expect(outline("voice-4")).toHaveCount(1);
    await expect(lanes).not.toHaveAttribute("data-sliding");
    await page.mouse.click(pickAt.x, pickAt.y);
    await expect(timeline.locator("[data-clip-outline]")).toHaveCount(0);

    // A large ripple lands canvas-owned followers in one frame, so the next press picks a
    // follower where the edit put it.
    await pick("talk-4");
    const rangeEnd = await point("talk-12");
    await page.keyboard.down("Shift");
    await page.mouse.click(rangeEnd.x, rangeEnd.y);
    await page.keyboard.up("Shift");
    await expect(outline("talk-12")).toHaveCount(1);
    const follower = await point("talk-25");
    await expect(clip("talk-25")).toHaveCount(0);
    await page.keyboard.press("Delete");
    await expect(lanes).not.toHaveAttribute("data-sliding");
    await page.mouse.click(
      follower.x - (rangeEnd.end - pickAt.left),
      follower.y,
    );
    await expect(outline("talk-25")).toHaveCount(1);
    await page.keyboard.press("Control+z");
    await expect
      .poll(async () => (await readTimeline(request, project.id)).clips)
      .toEqual(model.clips);

    // Move the view through the exact name threshold, with the first cuts in view.
    const grid = timeline.locator(".tl-grid");
    const zoom = () =>
      grid.evaluate((el) =>
        Number((el as HTMLElement).style.getPropertyValue("--ppf")),
      );
    const setWidth = async (width: number) => {
      const scroller = timeline.locator(".tl-scroll");
      for (let step = 0; step < 16; step++) {
        const ppf = await zoom();
        const delta = Math.max(
          -24,
          Math.min(24, -100 * Math.log(width / 75 / ppf)),
        );
        if (Math.abs(delta) < 0.01) break;
        await scroller.evaluate((node, deltaY) => {
          const ruler = node
            .querySelector(".tl-ruler")!
            .getBoundingClientRect();
          node.dispatchEvent(
            new WheelEvent("wheel", {
              deltaY,
              ctrlKey: true,
              clientX: ruler.left,
              clientY: ruler.top + 80,
              bubbles: true,
              cancelable: true,
            }),
          );
          node.scrollLeft = 0;
        }, delta);
        await expect.poll(zoom).toBeCloseTo(ppf * Math.exp(-delta / 100), 4);
      }
      await expect.poll(async () => (await zoom()) * 75).toBeCloseTo(width, 1);
    };
    await setWidth(47.9);
    await expect(run).toHaveCount(1);
    await expect(name("talk-5")).toHaveCount(0);
    await clip("talk-5").hover();
    await expect(timeline.locator('[data-clip-tag="talk-5"]')).toContainText(
      "talk.mp4",
    );

    await page.keyboard.press("b");
    await clip("talk-5").click();
    const split = (id: string) => timeline.locator(`[data-clip^="${id}-"]`);
    await expect(split("talk-5")).toHaveCount(1);
    await expect(split("voice-5")).toHaveCount(1);
    await page.keyboard.press("Control+z");
    await expect(split("talk-5")).toHaveCount(0);
    await expect(split("voice-5")).toHaveCount(0);
    await page.keyboard.press("a");

    await setWidth(48.1);
    await expect(run).toHaveCount(1);
    await expect(name("talk-5")).toHaveCount(0);
    await clip("talk-5").hover();
    const tag = timeline.locator('[data-clip-tag="talk-5"]');
    await expect(tag).toContainText("talk.mp4");
    await expect(tag).toContainText("00:00:02:15");
    await pick("talk-5");
    await expect(name("talk-5")).toHaveText("talk.mp4");
    await expect(timeline.locator('[data-clip-outline="voice-5"]')).toHaveCount(
      1,
    );
    await expect(timeline.locator('[data-clip-outline="talk-4"]')).toHaveCount(
      0,
    );

    // Scroll well beyond the original set of mounted clips while holding a linked selection.
    await page.keyboard.press("Control+a");
    const grip = await point("talk-5");
    await page.mouse.move(grip.x, grip.y);
    await page.mouse.down();
    await page.mouse.move(grip.x + 134, grip.y, { steps: 6 });
    await expect(clip("talk-5")).toHaveAttribute("data-held");
    const held = (await outline("talk-5").boundingBox())!;
    await timeline.locator(".tl-scroll").evaluate((node) => {
      node.scrollLeft = 8000;
    });
    await expect(clip("talk-168")).toBeAttached();
    for (const id of ["talk-5", "voice-5"]) {
      await expect(outline(id)).toBeInViewport();
      expect(
        Math.abs((await outline(id).boundingBox())!.x - held.x),
      ).toBeLessThan(2);
    }
    const label = (await run.locator(".tl-name").boundingBox())!;
    const firstClip = (await clip("talk-0").boundingBox())!;
    expect(Math.abs(label.x - firstClip.x)).toBeLessThan(2);

    // The playhead is off screen. Zooming must keep this destination under the pointer.
    const previous = await zoom();
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -20);
    await page.keyboard.up("Control");
    await expect.poll(zoom).toBeGreaterThan(previous);
    const zoomedGrip = (await outline("talk-5").boundingBox())!;
    expect(
      Math.abs(zoomedGrip.x + zoomedGrip.width / 2 - (grip.x + 134)),
    ).toBeLessThan(2);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(clip("talk-5")).toHaveCount(0);
    await expect(clip("talk-174")).toBeInViewport();
  },
);

test(
  "a clip press in a dense timeline does not force layout",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    await installWorkCounters(page);
    const project = await timelineWorkload(request, 1000);
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    const { clips } = await readTimeline(request, project.id);
    const clip = clips.find(({ id }) => id === "talk-7");
    if (!clip) throw new Error("Missing talk-7 in the timeline workload.");
    const divider = page.getByRole("separator", { name: "Resize left panel" });
    await divider.press("ArrowRight");
    await page.locator(".tl").evaluate((element: HTMLElement) => {
      element.style.setProperty("--size-track-head", "188px");
    });
    await expect(page.locator(".tl-corner")).toHaveCSS("width", "188px");
    await waitForTimelineBodies(page);
    const pick = await timelinePick(page, clip);
    const x = Math.round(pick.x);
    const y = Math.round(pick.y);
    await page.mouse.move(x, y);
    await settle(page);

    const cdp = await page.context().newCDPSession(page);
    // Moving across cuts should leave the canvas's hundreds of clip descriptions alone.
    const hover = await measureWork(page, cdp, async () => {
      await page.mouse.move(x + 24, y, { steps: 16 });
      await page.mouse.move(x, y, { steps: 16 });
    });
    expect(hover.editor.styled).toBeLessThan(3000);
    const { editor } = await measureWork(page, cdp, () => page.mouse.down());
    await page.mouse.up();
    await cdp.detach();

    await expect(page.locator('[data-clip-outline="talk-7"]')).toBeVisible();
    await expect(page.locator('[data-clip-outline="voice-7"]')).toBeVisible();
    expect(editor.forced, "synchronous editor style and layout").toBe(0);

    const ruler = await page.locator(".tl-ruler").boundingBox();
    if (!ruler) throw new Error("Missing timeline ruler.");
    await page.mouse.click(x, ruler.y + 5);
    const frame = Math.round(clip.start + (x - pick.left) / pick.ppf);
    await expect
      .poll(() =>
        page
          .locator(".tl-playhead")
          .evaluate((element: HTMLElement) =>
            Number(element.style.getPropertyValue("--f")),
          ),
      )
      .toBe(frame);

    // Zoom until a press in the middle of a clip selects it without hitting a trim edge.
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+4");
    for (let step = 0; step < 7; step++)
      await page.keyboard.press("Control+Equal");
    const centre = await timelinePick(page, clip);
    const lanes = page.locator(".tl-lanes");
    await page.mouse.move(centre.x, centre.y);
    await page.mouse.down();
    await expect(page.locator('[data-clip-outline="talk-7"]')).toBeVisible();
    // A move cursor would restyle all the clips and gain paths. A click never needs it.
    expect(await lanes.getAttribute("data-cursor")).not.toBe("move");
    await page.mouse.move(centre.x + 20, centre.y);
    await expect(lanes).toHaveAttribute("data-cursor", "move");
    await page.keyboard.press("Escape");
    await page.mouse.up();
  },
);
