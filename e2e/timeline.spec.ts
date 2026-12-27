import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { menuRow } from "./menus";

test("the scene strip selects one continuous run and its linked angles", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scene selection" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lanes")).toBeVisible();
  const scenes = page.locator(".tl-scenes");
  await expect(scenes).toHaveCount(0);
  await page.goto("about:blank");
  const size = { width: 1920, height: 1080 };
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
            "cam.mp4": { role: "camera", size },
            "screen.mp4": { role: "screen", size },
          },
        },
      },
    }),
  );
  const piece = (start: number, scene: string, duration = 2, linked = true) =>
    ["screen", "cam"]
      .map(
        (src, track) =>
          `<video class="clip" id="${src}-${start}" muted src="${src}.mp4" data-start="${start}" data-duration="${duration}" data-track-index="${track}" ${linked ? `data-link="take-${start}"` : ""} data-cutroom-scene="${scene}"></video>`,
      )
      .join("");
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="12" data-fps="30" data-no-timeline>
    ${piece(0, "camera", 1)}
    <video class="clip" id="tail" muted src="screen.mp4" data-start="1" data-duration="1" data-track-index="0" data-link="take-0" data-cutroom-scene="side"></video>
    ${piece(2, "screen")}${piece(4, "screen")}
    ${piece(7, "screen")}${piece(9, "inset", 0.1)}
    ${piece(10, "half", 1, false)}${piece(11, "half", 1, false)}</main>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(scenes.getByRole("button")).toHaveText([
    "Camera",
    "Side by side",
    "Screen",
    "Screen",
    "Inset",
    "Camera half",
  ]);
  const inset = scenes.getByRole("button", { name: "Inset" });
  await expect(inset.locator("span")).toBeHidden();
  await scenes.getByRole("button", { name: "Screen" }).first().click();
  const scene = page.getByRole("combobox", { name: "Scene", exact: true });
  await expect(scene).toHaveText("Screen");
  await expect(page.locator("[data-clip-outline]")).toHaveCount(4);
  for (const id of ["cam-2", "cam-4", "screen-2", "screen-4"])
    await expect(page.locator(`[data-clip-outline="${id}"]`)).toBeVisible();
  await scenes.getByRole("button", { name: "Camera half" }).click();
  await expect(page.locator("[data-clip-outline]")).toHaveCount(2);
  for (const id of ["cam-10", "cam-11"])
    await expect(page.locator(`[data-clip-outline="${id}"]`)).toBeVisible();
  await page.getByRole("slider", { name: "Zoom", exact: true }).press("End");
  await expect(inset.locator("span")).toBeVisible();
  await inset.click();
  await expect(scene).toHaveText("Inset");
});

test("ruler labels keep a gap at each zoom step from Fit to the closest", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Ruler spacing" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    '<main data-composition-id="main" data-duration="1225" data-fps="30"></main>',
  );
  await page.goto(`/#project/${project.id}`);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const timeline = page.getByRole("region", { name: "Timeline" });
  const slider = page.getByRole("slider", { name: "Zoom", exact: true });
  const labels = timeline.locator(".tl-tick-label");
  const grid = timeline.locator(".tl-grid");
  const ppf = () =>
    grid.evaluate((element: HTMLElement) =>
      Number(element.style.getPropertyValue("--ppf")),
    );
  await slider.press("End");
  const closest = await ppf();
  await slider.press("Home");

  for (let step = 0; step < 25; step++) {
    const visible = await labels.evaluateAll((ticks) =>
      ticks
        .filter((tick) => Number(getComputedStyle(tick).opacity) === 1)
        .map((tick) => {
          const { left, right } = tick.getBoundingClientRect();
          return { left, right, label: tick.textContent };
        }),
    );
    expect(visible.length).toBeGreaterThan(1);
    for (const [index, tick] of visible.entries()) {
      expect(tick.left).toBeGreaterThan(visible[index - 1]?.right ?? 0);
    }
    if (step === 0) expect(visible[0]!.label).toBe("0:00");
    if ((await ppf()) === closest) {
      expect(visible[0]!.label).toBe("0:00 00f");
      break;
    }
    await slider.press("ArrowRight");
  }
  expect(await ppf()).toBe(closest);
});

test("Fit returns a scrolled timeline to frame zero with whole ruler labels", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Fit the whole timeline" },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      'data-duration="12"',
      'data-duration="120"',
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const slider = page.getByRole("slider", { name: "Zoom", exact: true });
  await expect(slider).toBeVisible();
  await page.getByRole("region", { name: "Viewer" }).click();
  for (let step = 0; step < 5; step++) await page.keyboard.press("Control+=");
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("013000");
  await page.keyboard.press("Enter");
  await page.getByRole("region", { name: "Viewer" }).click();
  const scroller = timeline.locator(".tl-scroll");
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollLeft))
    .toBeGreaterThan(0);
  const zoom = await slider.getAttribute("aria-valuenow");
  await page.keyboard.press("Shift+Z");
  await expect(slider).toHaveAttribute("aria-valuenow", "0");
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollLeft))
    .toBe(0);
  await expect
    .poll(() =>
      timeline
        .locator(".tl-tick-label")
        .evaluateAll((labels) =>
          labels
            .filter((label) => Number(getComputedStyle(label).opacity) > 0)
            .every(
              (label) =>
                label.getBoundingClientRect().right <=
                document.documentElement.clientWidth,
            ),
        ),
    )
    .toBe(true);
  await page.keyboard.press("Shift+Z");
  await expect(slider).toHaveAttribute("aria-valuenow", zoom!);
  await slider.dblclick();
  await expect(slider).toHaveAttribute("aria-valuenow", "0");
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollLeft))
    .toBe(0);
});

test("middle-drag pans time on the ruler and time and tracks over clips", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Timeline pan" },
      })
    ).json(),
  );
  const clips = Array.from(
    { length: 20 },
    (_, i) =>
      `<div id="shot-${i}" class="clip" data-track-index="${i}" data-start="0" data-duration="60">Shot ${i}</div>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-fps="30" data-duration="60">${clips.join("")}</main>`,
  );
  await page.goto(`/#project/${project.id}`);
  const scroller = page.locator(".tl-scroll");
  const position = () =>
    scroller.evaluate((el) => [el.scrollLeft, el.scrollTop]);
  const time = page.getByRole("button", { name: /^Current time/ });
  const ruler = (await page.locator(".tl-ruler").boundingBox())!;
  const x = ruler.x + 360;
  const y = ruler.y + 12;
  await page.mouse.click(x, y + 60);
  const selected = page.locator(".tl-clip.selected");
  await expect(selected).toHaveCount(1);
  const id = await selected.getAttribute("data-clip");

  // Drag out of the ruler and release over the viewer. Only time moves.
  await page.mouse.move(x, y);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(x - 120, y - 70, { steps: 8 });
  expect(await position()).toEqual([120, 0]);
  await page.mouse.up({ button: "middle" });
  await page.mouse.move(x, y + 60);
  expect(await position()).toEqual([120, 0]);

  await page.mouse.down({ button: "middle" });
  await page.mouse.move(x - 80, y + 24, { steps: 5 });
  await page.mouse.up({ button: "middle" });
  expect(await position()).toEqual([200, 36]);
  await expect(selected).toHaveAttribute("data-clip", id!);
  await expect(time).toHaveText("00:00:00:00");

  // Zoom while holding the wheel. The next pixel of drag starts at the new zoom.
  await page.mouse.down({ button: "middle" });
  await page.keyboard.down("Alt");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Alt");
  await expect.poll(position).toEqual([0, 36]);
  await page.mouse.move(x - 81, y + 24);
  await page.mouse.up({ button: "middle" });
  expect(await position()).toEqual([1, 36]);
  await expect(time).toHaveText("00:00:00:00");
});

test("dragging the playhead past either edge scrolls the timeline with it until release or the end", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Drag past the edge", duration: 60 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const time = page.getByRole("button", { name: /^Current time/ });
  const scroller = page.locator(".tl-scroll");
  const left = () => scroller.evaluate((el) => el.scrollLeft);
  const lanes = (await page.locator(".tl-ruler").boundingBox())!;
  const edge = (await scroller.boundingBox())!;
  const right = edge.x + edge.width;
  const y = lanes.y + 12;
  const playheadShows = async () => {
    const { x, width } = (await page.locator(".tl-playhead").boundingBox())!;
    expect(x + width / 2).toBeGreaterThanOrEqual(lanes.x - 1);
    expect(x + width / 2).toBeLessThanOrEqual(right + 1);
  };
  await page.mouse.click((lanes.x + right) / 2, y);
  await page.mouse.move(lanes.x + 200, y + 60);
  await page.keyboard.down("Control");
  for (let notch = 0; notch < 12; notch++) {
    await page.mouse.wheel(0, -100);
    await page.waitForTimeout(30);
  }
  await page.keyboard.up("Control");
  await expect.poll(left).toBeGreaterThan(5000);

  // Back, over the track headers. Letting go leaves the view where it got to.
  await page.mouse.move((lanes.x + right) / 2, y);
  await page.mouse.down();
  await page.mouse.move(lanes.x - 30, y, { steps: 6 });
  const started = await left();
  await expect.poll(left).toBeLessThan(started - 200);
  await playheadShows();
  await page.mouse.up();
  await playheadShows();
  const [rested, at] = [await left(), await time.textContent()];
  expect(rested).toBeGreaterThan(0);
  await page.waitForTimeout(200);
  expect(await left()).toBe(rested);
  await expect(time).toHaveText(at!);

  // Held there, it runs to the start.
  await page.mouse.move(lanes.x + 200, y);
  await page.mouse.down();
  await page.mouse.move(lanes.x - 100, y, { steps: 6 });
  await expect(time).toHaveText("00:00:00:00");
  await page.mouse.up();
  expect(await left()).toBe(0);

  // Forward the same way, from just inside the edge since the pointer may have no room past it.
  await page.mouse.move((lanes.x + right) / 2, y);
  await page.mouse.down();
  await page.mouse.move(right - 4, y, { steps: 6 });
  await expect.poll(left).toBeGreaterThan(200);
  await playheadShows();
  await page.mouse.move(right + 200, y);
  await expect(time).toHaveText(/^00:0(0:59:|1:00:00)/, { timeout: 15_000 });
  await page.mouse.up();
  await playheadShows();
});

test("playback leaves a manual pan in place until the next play", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Pan while playing" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const ruler = (await page.locator(".tl-ruler").boundingBox())!;
  const left = () => page.locator(".tl-scroll").evaluate((el) => el.scrollLeft);
  const time = page.getByRole("button", { name: /^Current time/ });
  await page.keyboard.press("l");
  await expect(time).not.toHaveText("00:00:00:00");
  await page.mouse.move(ruler.x + 500, ruler.y + 12);
  for (const pan of ["drag", "wheel"]) {
    const start = await left();
    if (pan === "drag") {
      await page.mouse.down({ button: "middle" });
      await page.mouse.move(ruler.x + 100, ruler.y + 12, { steps: 6 });
      await page.mouse.up({ button: "middle" });
    } else {
      await page.mouse.wheel(400, 0);
    }
    await expect.poll(left).toBe(start + 400);
    const released = await time.textContent();
    await expect(time).not.toHaveText(released!);
    expect(await left()).toBe(start + 400);
    await page.keyboard.press("k");
    await page.keyboard.press("l");
    await expect.poll(left).toBeLessThan(start + 400);
  }
  await page.keyboard.press("k");
});

test("the timeline scrubs, selects clips, and zooms at the playhead", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Own timeline" },
      })
    ).json(),
  );
  const tracks = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.tracks;
  await page.goto(`/#project/${project.id}`);

  const timeline = page.getByRole("region", { name: "Timeline" });
  const head = (id: string) =>
    timeline.getByRole("group", { name: new RegExp(`^${id}:`) });
  const now = page.getByRole("button", { name: /^Current time/ });
  const clip = (id: string) => timeline.locator(`[data-clip="${id}"]`);
  const selected = timeline.locator("[data-clip].selected");
  // Each ruler label starts 4px right of its tick.
  const tick = async (label: string) => {
    const box = await timeline.getByText(label, { exact: true }).boundingBox();
    if (!box) throw new Error(`No ruler label ${label}.`);
    return { x: box.x - 4, y: box.y + 4 };
  };

  // The template's three elements, one per video track, named and stacked upward.
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);
  await expect(
    timeline.getByText("Project title", { exact: true }),
  ).toBeVisible();
  await expect(timeline.getByText("V3", { exact: true })).toBeVisible();

  // A press on the ruler seeks to that frame, and a drag scrubs.
  const four = await tick("0:04");
  const eight = await tick("0:08");
  await page.mouse.move(four.x, four.y);
  await page.mouse.down();
  await expect(now).toHaveText("00:00:04:00");
  await page.mouse.move(eight.x, eight.y, { steps: 8 });
  await expect(now).toHaveText("00:00:08:00");
  await page.mouse.up();

  // Click selects one clip, Ctrl-click adds another, Esc clears.
  await clip("headline").click();
  await expect(selected).toHaveCount(1);
  await expect(clip("headline")).toHaveClass(/selected/);
  await clip("caption").click({ modifiers: ["Control"] });
  await expect(selected).toHaveCount(2);
  await clip("rule").click();
  await expect(selected).toHaveCount(1);
  await expect(clip("rule")).toHaveClass(/selected/);
  await page.keyboard.press("Escape");
  await expect(selected).toHaveCount(0);

  // The clip under the pointer lights up over its body, and a press takes the light away.
  const hover = timeline.locator(".tl-hover");
  await expect(hover).toHaveCSS("opacity", "0");
  const rule = (await clip("rule").boundingBox())!;
  await page.mouse.move(rule.x + rule.width / 2, rule.y + rule.height / 2);
  await expect(hover).toHaveCSS("opacity", "1");
  const lit = (await hover.boundingBox())!;
  expect(Math.abs(lit.x - rule.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(lit.width - rule.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(lit.y - rule.y)).toBeLessThanOrEqual(1);
  await page.mouse.down();
  await expect(hover).toHaveCSS("opacity", "0");
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await page.mouse.move(rule.x + rule.width / 2, rule.y - 200);
  await expect(hover).toHaveCSS("opacity", "0");

  // Auto-select is a timeline edit; Shift+V then skips that track.
  await timeline.getByRole("button", { name: "Auto-select V1" }).click();
  await expect
    .poll(async () => (await tracks()).map((track) => track.autoSelect))
    .toEqual([false, true, true]);
  await page.keyboard.press("Shift+V");
  await expect(selected).toHaveCount(2);
  await expect(clip("rule")).not.toHaveClass(/selected/);

  // A locked track's clips cannot be selected, and locking drops them from the selection.
  await head("V3").hover();
  await timeline.getByRole("button", { name: "Lock V3", exact: true }).click();
  await expect
    .poll(async () => (await tracks()).map((track) => track.locked))
    .toEqual([false, false, true]);
  await expect(selected).toHaveCount(1);
  await clip("caption").click({ force: true });
  await expect(clip("caption")).not.toHaveClass(/selected/);

  // Two quick clicks on a slow connection flip the lock twice, back to where it started.
  let answered = 0;
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const response = await route.fetch();
    await route.fulfill({ response });
    answered++;
  });
  const lock = timeline.getByRole("button", { name: "Lock V2", exact: true });
  await head("V2").hover();
  await lock.click();
  await lock.click();
  await expect.poll(() => answered).toBe(2);
  expect((await tracks()).map((track) => track.locked)).toEqual([
    false,
    false,
    true,
  ]);
  await expect(lock).toHaveAttribute("aria-pressed", "false");
  await page.unroute("**/api/cutroom/projects/*/commands");

  // An empty A1 stands in until the timeline has audio. Locking it creates an audio track.
  await timeline.getByRole("button", { name: "Lock A1", exact: true }).click();
  await expect
    .poll(async () => (await tracks()).find((track) => track.index === 3))
    .toMatchObject({ kind: "audio", locked: true });
  await expect(timeline.getByText("V3", { exact: true })).toBeVisible();
  await expect(timeline.getByText("A1", { exact: true })).toBeVisible();

  // The wheel is over four seconds. The playhead stays at eight as the ruler spreads.
  const before = await tick("0:08");
  const apart = before.x - (await tick("0:06")).x;
  await page.mouse.move((await tick("0:04")).x, before.y + 80);
  await page.keyboard.down("Control");
  for (let notch = 0; notch < 3; notch++) await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect
    .poll(async () => (await tick("0:08")).x - (await tick("0:06")).x)
    .toBeGreaterThan(apart * 1.5);
  expect(Math.abs((await tick("0:08")).x - before.x)).toBeLessThan(2);

  // On the zoom slider, End and Home zoom and never reach the transport.
  const slider = page.getByRole("slider", { name: "Zoom", exact: true });
  await slider.focus();
  await page.keyboard.press("End");
  await expect(slider).toHaveAttribute("aria-valuenow", "100");
  await expect(now).toHaveText("00:00:08:00");

  // A timeline edit does not pull a scrolled view back to the playhead.
  const scroller = timeline.locator(".tl-scroll");
  await scroller.evaluate((element) => (element.scrollLeft = 0));
  // A short lane has no auto-select switch; its menu sets it.
  await head("V2").click({ button: "right", position: { x: 4, y: 8 } });
  await page
    .getByRole("menuitemcheckbox", { name: "Auto-select", exact: true })
    .click();
  await expect
    .poll(async () => (await tracks()).map((track) => track.autoSelect))
    .toEqual([false, false, true, true]);
  await (await menuRow(page, "More", "Mute")).click();
  expect(await scroller.evaluate((element) => element.scrollLeft)).toBe(0);

  await slider.focus();
  await page.keyboard.press("Home");
  await expect(slider).toHaveAttribute("aria-valuenow", "0");
  await expect(now).toHaveText("00:00:08:00");

  // A zoom key lands in one frame: nothing on the time layer eases.
  const grid = timeline.locator(".tl-grid");
  const ppf = () =>
    grid.evaluate((element) =>
      Number((element as HTMLElement).style.getPropertyValue("--ppf")),
    );
  const fitted = await ppf();
  await page.keyboard.press("Control+=");
  expect(await ppf()).toBeGreaterThan(fitted);
  expect(
    await timeline
      .locator(".tl-scaled")
      .first()
      .evaluate((layer) => layer.getAnimations().length),
  ).toBe(0);

  // Playback started past the paging threshold still brings the playhead back into view.
  await page.keyboard.press("Control+=");
  await page.keyboard.press("Control+=");
  await scroller.evaluate((element) => (element.scrollLeft = 0));
  const edge = await scroller.boundingBox();
  if (!edge) throw new Error("The timeline has no box.");
  const ruler = await timeline.locator(".tl-ruler").boundingBox();
  if (!ruler) throw new Error("The ruler has no box.");
  await page.mouse.click(edge.x + edge.width - 30, ruler.y + 12);
  await page.keyboard.press("l");
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollLeft))
    .toBeGreaterThan(0);
  await page.keyboard.press("k");
});

for (const seconds of [4, 12_000])
  test(`ripple and history keep clip coordinates and scroll bounds aligned (${seconds}s pieces)`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Ripple coordinates" },
        })
      ).json(),
    );
    await writeFile(
      join(project.path, "index.html"),
      `<main data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="${seconds * 3}">
        <div id="first" class="clip" data-start="0" data-duration="${seconds}" data-track-index="0">First</div>
        <div id="middle" class="clip" data-start="${seconds}" data-duration="${seconds}" data-track-index="0">Middle</div>
        <div id="last" class="clip" data-start="${seconds * 2}" data-duration="${seconds}" data-track-index="0">Last</div>
      </main>`,
    );
    await page.goto(`/#project/${project.id}`);
    const last = page.locator('[data-clip="last"]');
    const aligned = async (start: number) => {
      const geometry = await last.evaluate((element) => {
        const grid = element.closest(".tl-grid")!;
        const lanes = element.closest(".tl-lanes")!;
        const scroller = grid.parentElement!;
        return {
          ppf: Number(getComputedStyle(grid).getPropertyValue("--ppf")),
          left:
            element.getBoundingClientRect().left -
            lanes.getBoundingClientRect().left,
          width: element.getBoundingClientRect().width,
          overflow: scroller.scrollWidth - grid.getBoundingClientRect().width,
        };
      });
      expect(Math.abs(geometry.left - start * 30 * geometry.ppf)).toBeLessThan(
        1,
      );
      expect(
        Math.abs(geometry.width - (seconds * 30 * geometry.ppf - 2)),
      ).toBeLessThan(1);
      expect(Math.abs(geometry.overflow)).toBeLessThanOrEqual(1);
    };
    await aligned(seconds * 2);
    await page.locator('[data-clip="middle"]').click();
    await page.keyboard.press("Shift+X");
    await expect(page.locator('[data-clip="middle"]')).toHaveCount(0);
    await aligned(seconds);
    await page.keyboard.press("Control+z");
    await expect(page.locator('[data-clip="middle"]')).toHaveCount(1);
    await aligned(seconds * 2);
    await page.keyboard.press("Control+Shift+z");
    await expect(page.locator('[data-clip="middle"]')).toHaveCount(0);
    await aligned(seconds);
  });

test("edits, history and agent changes keep the timeline's zoom, and only Fit rescales it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Edits keep zoom" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="12">
    <div id="first" class="clip" data-start="0" data-duration="4" data-track-index="0">First</div>
    <div id="middle" class="clip" data-start="4" data-duration="4" data-track-index="0">Middle</div>
    <div id="last" class="clip" data-start="8" data-duration="4" data-track-index="0">Last</div>
  </main>`,
  );
  // A music bed seven times as long as the cut.
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=90",
    join(project.path, "music.wav"),
  ]);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(`/#project/${project.id}`);
  const grid = page.locator(".tl-grid");
  const slider = page.getByRole("slider", { name: "Zoom", exact: true });
  const first = page.locator('[data-clip="first"]');
  const scale = async () => {
    return grid.evaluate((element) =>
      Number(getComputedStyle(element).getPropertyValue("--ppf")),
    );
  };
  const length = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.duration;

  // Opening fits the whole twelve seconds.
  await expect(slider).toHaveAttribute("aria-valuenow", "0");
  const opened = await scale();
  const width = (await first.boundingBox())!.width;

  // The long clip lands and the ruler stays: the cut's clips keep their size.
  const row = page.locator('.media-row[data-path="music.wav"]');
  await expect(row).toHaveAttribute("draggable", "true");
  await row.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Overwrite at playhead · A1", exact: true })
    .click();
  await expect.poll(length).toBe(2700);
  await expect(page.getByRole("status")).toContainText(
    "Audio runs 1:18 past the picture.",
  );
  await page.getByRole("button", { name: "Trim to picture" }).click();
  await expect.poll(length).toBe(360);
  await page.keyboard.press("Control+z");
  await expect.poll(length).toBe(2700);
  expect(await scale()).toBe(opened);
  // The view followed the playhead to the end of the new clip; back at the start nothing moved.
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  await page.keyboard.press("Home");
  await expect(first).toBeVisible();
  expect((await first.boundingBox())!.width).toBe(width);
  await expect(slider).not.toHaveAttribute("aria-valuenow", "0");

  // Fit is asked for, and the same key returns to the zoom it left.
  await page.keyboard.press("Shift+Z");
  await expect(slider).toHaveAttribute("aria-valuenow", "0");
  const fitted = await scale();
  expect(fitted).toBeLessThan(opened / 5);
  await page.keyboard.press("Shift+Z");
  expect(await scale()).toBe(opened);

  // Undo and redo change the length and leave the scale, fitted or not.
  await page.keyboard.press("Shift+Z");
  expect(await scale()).toBe(fitted);
  await page.keyboard.press("Control+z");
  await expect.poll(length).toBe(360);
  expect(await scale()).toBe(fitted);
  // The view is now wider than Fit. Zooming out has nowhere to go; zooming in works.
  await page.keyboard.press("Control+-");
  expect(await scale()).toBe(fitted);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(length).toBe(2700);
  expect(await scale()).toBe(fitted);
  await page.keyboard.press("Control+z");
  await expect.poll(length).toBe(360);
  await page.keyboard.press("Shift+Z");
  expect(await scale()).toBe(opened);

  // A ripple delete closes its gap at the same scale, and so does its undo.
  await page.locator('[data-clip="middle"]').click();
  await page.keyboard.press("Shift+X");
  await expect.poll(length).toBe(240);
  expect(await scale()).toBe(opened);
  await page.keyboard.press("Control+z");
  await expect.poll(length).toBe(360);
  expect(await scale()).toBe(opened);

  // A paste past the end lengthens the timeline.
  await page.locator('[data-clip="last"]').click();
  await page.keyboard.press("Control+c");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+v");
  await expect.poll(length).toBeGreaterThan(360);
  expect(await scale()).toBe(opened);

  // An edit made outside the editor, as an agent's is, through the same commands.
  const view = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  const before = view.timeline.duration;
  const position = await slider.getAttribute("aria-valuenow");
  expect(
    (
      await request.post(`/api/cutroom/projects/${project.id}/commands`, {
        data: {
          expectedRevision: view.revision,
          commands: [{ type: "move", clipIds: ["first"], by: before + 600 }],
        },
      })
    ).ok(),
  ).toBe(true);
  await expect.poll(length).toBeGreaterThan(before);
  // The slider moves when the editor has the longer timeline: Fit is further away.
  await expect(slider).not.toHaveAttribute("aria-valuenow", position!);
  expect(await scale()).toBe(opened);

  // A fitted view stays fitted when only its width changes.
  await page.keyboard.press("Shift+Z");
  await expect(slider).toHaveAttribute("aria-valuenow", "0");
  const wide = await scale();
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect.poll(scale).toBeLessThan(wide);
  await expect(slider).toHaveAttribute("aria-valuenow", "0");
});

test("Zoom to selection fills the timeline with the selected clips", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Zoom to selection" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="120">
    <div id="opening" class="clip" data-start="0" data-duration="60" data-track-index="0">Opening</div>
    <div id="left" class="clip" data-start="60" data-duration="3" data-track-index="0">Left</div>
    <div id="right" class="clip" data-start="66" data-duration="4" data-track-index="1">Right</div>
    <div id="ending" class="clip" data-start="70" data-duration="50" data-track-index="0">Ending</div>
  </main>`,
  );
  await page.goto(`/#project/${project.id}`);
  const box = async (selector: string) =>
    (await page.locator(selector).boundingBox())!;
  const lanes = async () => {
    const scroller = await box(".tl-scroll");
    const left = (await box(".tl-corner")).width + scroller.x;
    const width = await page
      .locator(".tl-scroll")
      .evaluate((element) => element.clientWidth);
    return { left, right: scroller.x + width };
  };
  /** How far the margins beside the clips are from the 24 pixels a zoom leaves. */
  const off = async (first: string, last: string) => {
    const view = await lanes();
    const from = await box(`.tl-lanes [data-clip="${first}"]`);
    const to = await box(`.tl-lanes [data-clip="${last}"]`);
    return Math.max(
      Math.abs(from.x - view.left - 24),
      Math.abs(view.right - (to.x + to.width) - 24),
    );
  };
  const more = page.getByRole("button", { name: "More", exact: true });
  const item = page.getByRole("menuitem", { name: "Zoom to selection" });
  await expect(page.locator('.tl-lanes [data-clip="left"]')).toBeVisible();

  await page.keyboard.press("Alt+z");
  await expect(page.locator(".toast")).toContainText(
    "Select clips to zoom to.",
  );
  await more.click();
  await expect(item).toBeDisabled();
  await page.keyboard.press("Escape");

  // Two clips on different tracks, far from the playhead at the start.
  await page.locator('.tl-lanes [data-clip="left"]').click();
  await page
    .locator('.tl-lanes [data-clip="right"]')
    .click({ modifiers: ["ControlOrMeta"] });
  await page.keyboard.press("Alt+z");
  await expect.poll(() => off("left", "right")).toBeLessThan(3);

  // The same zoom brings the clips back after scrolling away.
  await page.locator(".tl-scroll").evaluate((element) => {
    element.scrollLeft = 0;
  });
  await more.click();
  await item.click();
  await expect.poll(() => off("left", "right")).toBeLessThan(3);

  await page.locator('.tl-lanes [data-clip="right"]').click();
  await page.keyboard.press("Alt+z");
  await expect.poll(() => off("right", "right")).toBeLessThan(3);
});

for (const [width, height] of [
  [1280, 800],
  [1720, 1050],
] as const)
  test.describe(`a long placement at ${width}x${height}`, () => {
    test.use({ viewport: { width, height } });
    for (const key of ["F9", "F10"])
      test(`${key} with a clip longer than the view brings the playhead on screen at the same zoom`, async ({
        page,
        request,
      }) => {
        const project = ProjectSchema.parse(
          await (
            await request.post("/api/cutroom/projects", {
              data: { name: `Long ${key}`, duration: 18 },
            })
          ).json(),
        );
        await writeFile(
          join(project.path, "index.html"),
          `<main id="main" data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="18">
    <div id="cut" class="clip" data-start="0" data-duration="18" data-track-index="0">Cut</div>
  </main>`,
        );
        await promisify(execFile)("ffmpeg", [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=220:duration=90",
          join(project.path, "music.wav"),
        ]);
        await page.goto(`/#project/${project.id}`);
        const grid = page.locator(".tl-grid");
        await expect(page.locator('[data-clip="cut"]')).toBeVisible();
        const scale = () =>
          grid.evaluate((element) =>
            Number(getComputedStyle(element).getPropertyValue("--ppf")),
          );
        const opened = await scale();
        const row = page.locator('.media-row[data-path="music.wav"]');
        await expect(row).toHaveAttribute("draggable", "true");
        await row.dblclick();
        await expect(page.getByRole("group", { name: "Source" })).toBeVisible();
        await page.keyboard.press(key);
        // The playhead goes to the end of the placed clip, a minute and a half away: its last
        // frame after an overwrite, and the cut it pushed along after an insert.
        await expect(
          page.getByRole("button", { name: /^Current time/ }),
        ).toHaveText(key === "F9" ? "00:01:30:00" : "00:01:29:29");
        await expect(page.locator(".tl-lanes")).not.toHaveAttribute(
          "data-sliding",
        );
        expect(await scale()).toBe(opened);
        await expect
          .poll(async () => {
            const heads = (await page.locator(".tl-heads").boundingBox())!;
            const view = (await page.locator(".tl-scroll").boundingBox())!;
            const playhead = (await page
              .locator(".tl-playhead")
              .boundingBox())!;
            return (
              playhead.x >= heads.x + heads.width - 1 &&
              playhead.x <= view.x + view.width
            );
          })
          .toBe(true);
      });
  });

test("Home and End reveal the playhead even when it is already on that frame", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Reveal playhead", duration: 60 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const scroller = page.locator(".tl-scroll");
  const { x: left } = (await page.locator(".tl-ruler").boundingBox())!;
  const { x, width } = (await scroller.boundingBox())!;
  const visible = async () => {
    const box = (await page.locator(".tl-playhead").boundingBox())!;
    const centre = box.x + box.width / 2;
    return centre >= left - 1 && centre < x + width;
  };
  await page.keyboard.press("Control+4");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Control+=");
  for (const key of ["Home", "End"]) {
    await page.keyboard.press(key);
    await expect.poll(visible).toBe(true);
    await scroller.evaluate((el, first) => {
      el.scrollLeft = first ? el.scrollWidth : 0;
    }, key === "Home");
    await expect.poll(visible).toBe(false);
    await page.keyboard.press(key);
    await expect.poll(visible).toBe(true);
  }
});
