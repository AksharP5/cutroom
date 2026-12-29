import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { audioGainToDb, MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { TimelineViewSettingsInput } from "../src/shared/timeline/view";
import { test, expect } from "./fixtures";
import { menuRow, readRow } from "./menus";

async function createHeightProject(
  request: APIRequestContext,
  clips: string,
  settings: TimelineViewSettingsInput,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Track geometry regressions" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="20" data-fps="30">${clips}</main>`,
  );
  const response = await request.put(
    `/api/cutroom/projects/${project.id}/timeline-view`,
    { data: settings },
  );
  expect(response.ok()).toBe(true);
  return project;
}

function videoTracks(length: number) {
  return Array.from(
    { length },
    (_, i) =>
      `<div id="take-${i}" class="clip" data-start="0" data-duration="18" data-track-index="${i}">Take ${i}</div>`,
  ).join("");
}

async function openShortTimeline(page: Page, projectId: string) {
  await page.goto("/");
  await page.addStyleTag({
    content:
      ".tl-scroll { height: 268px !important; scrollbar-width: none !important; }",
  });
  await page.evaluate((id) => {
    location.hash = `project/${id}`;
  }, projectId);
}

test("shrinking a tall track reveals the lower tracks before release, including after scrolling", async ({
  page,
  request,
}) => {
  const project = await createHeightProject(request, videoTracks(16), {
    density: "normal",
    heights: { 12: 200 },
  });
  await openShortTimeline(page, project.id);
  const grip = page.getByRole("separator", { name: "Height V13" });
  await expect(grip).toHaveAttribute("aria-valuenow", "200");
  const scroll = page.locator(".tl-scroll");
  await scroll.evaluate((el) => {
    el.scrollTop = 130;
  });
  const box = (await grip.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 2 - 140, { steps: 8 });
  await expect(grip).toHaveAttribute("aria-valuenow", "60");
  await expect(
    page.getByRole("separator", { name: "Height V8" }),
  ).toBeInViewport();
  await expect(page.locator('[data-clip="take-7"]')).toBeInViewport();

  await scroll.evaluate((el) => {
    el.scrollTop = 218;
  });
  const revealed = page.locator('[data-clip="take-3"]');
  await expect(revealed).toBeInViewport();
  const preview = await revealed.boundingBox();
  await page.mouse.up();
  await expect.poll(() => revealed.boundingBox()).toEqual(preview);
});

test("a track resize finishes even if its handle scrolls out of the timeline", async ({
  page,
  request,
}) => {
  const project = await createHeightProject(request, videoTracks(40), {
    density: "compact",
  });
  await openShortTimeline(page, project.id);
  const grip = page.getByRole("separator", { name: "Height V40" });
  await expect(grip).toHaveAttribute("aria-valuenow", "32");
  const box = (await grip.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 162);
  await expect(grip).toHaveAttribute("aria-valuenow", "192");
  await page.locator(".tl-scroll").evaluate((el) => {
    el.scrollTop = 562;
  });
  await expect(grip).toHaveCount(0);
  await expect(page.locator('[data-clip="take-27"]')).toBeInViewport();
  await page.mouse.move(box.x + 60, box.y + 166);
  await page.mouse.up();
  await expect(page.locator(".tl-grid[data-resizing]")).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get(
              `/api/cutroom/projects/${project.id}/timeline-view`,
            )
          ).json()
        ).heights["39"],
    )
    .toBe(196);
});

test("compact track labels stay in place when the handle is released", async ({
  page,
  request,
}) => {
  const project = await createHeightProject(
    request,
    '<div id="opening" class="clip" data-start="0" data-duration="8" data-track-index="0">Welcome back</div><video id="talk" src="talk.mp4" muted data-start="8" data-duration="10" data-track-index="0"></video>',
    { density: "normal", heights: { "0": 90 } },
  );
  await page.goto(`/#project/${project.id}`);
  const grip = page.getByRole("separator", { name: "Height V1" });
  const text = page.locator('[data-clip-label="opening"] .tl-text-line');
  const duration = page.locator('[data-clip-label="talk"] .tl-length');
  await expect(grip).toHaveAttribute("aria-valuenow", "90");
  await expect(text).toBeVisible();
  await expect(duration).toBeVisible();
  const labels = async () => ({
    line: await text.boundingBox(),
    background: await duration.evaluate(
      (node) => getComputedStyle(node).backgroundColor,
    ),
  });
  const full = await labels();
  const handle = (await grip.boundingBox())!;
  await page.mouse.move(handle.x + 60, handle.y + 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y - 60, { steps: 8 });
  await expect(grip).toHaveAttribute("aria-valuenow", "28");
  const compact = await labels();
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get(
              `/api/cutroom/projects/${project.id}/timeline-view`,
            )
          ).json()
        ).heights,
    )
    .toEqual({ "0": 28 });
  expect(await labels()).toEqual(compact);
  expect(compact.line!.y).toBeLessThan(full.line!.y);
  expect(compact.background).not.toBe(full.background);
});

for (const height of [28, 200]) {
  test(`overwrite preview pieces stay inside a ${height}px row`, async ({
    page,
    request,
  }, info) => {
    const project = await createHeightProject(
      request,
      '<div id="cover" class="clip" data-start="3" data-duration="3" data-track-index="0">Covered title</div><div id="moving" class="clip" data-start="9" data-duration="1" data-track-index="0">Moving title</div>',
      { density: "normal", heights: { "0": height } },
    );
    await page.goto(`/#project/${project.id}`);
    await expect(
      page.getByRole("separator", { name: "Height V1" }),
    ).toHaveAttribute("aria-valuenow", String(height));
    await page.keyboard.press("Alt+c");
    const moving = (await page.locator('[data-clip="moving"]').boundingBox())!;
    const cover = (await page.locator('[data-clip="cover"]').boundingBox())!;
    await page.mouse.move(moving.x + moving.width / 2, moving.y + 20);
    await page.mouse.down();
    await page.mouse.move(cover.x + cover.width / 2, moving.y + 20, {
      steps: 12,
    });
    const piece = page.locator(".tl-piece:visible");
    await expect(piece).toHaveCount(1);
    const bounds = (await piece.boundingBox())!;
    expect(bounds.y).toBe(cover.y);
    expect(bounds.height).toBe(height - 2);
    await page.screenshot({ path: info.outputPath("overwrite-preview.png") });
    await page.mouse.up();
    await expect(page.locator("[data-clip]")).toHaveCount(3);
  });

  for (const kind of ["video", "audio"] as const) {
    test(`new ${kind} track preview matches the created track beside a ${height}px row`, async ({
      page,
      request,
    }, info) => {
      const clips =
        kind === "video"
          ? '<div id="moving" class="clip" data-start="3" data-duration="3" data-track-index="0">Moving title</div><audio data-start="0" data-duration="20" data-track-index="1"></audio>'
          : '<div class="clip" data-start="0" data-duration="20" data-track-index="0">Title</div><audio id="moving" src="missing.wav" data-start="3" data-duration="3" data-track-index="1"></audio>';
      const density = height === 28 ? "compact" : "tall";
      const expectedHeight =
        density === "compact" ? 32 : kind === "video" ? 96 : 80;
      const project = await createHeightProject(request, clips, {
        density,
        heights: {
          "0": kind === "video" ? height : 28,
          "1": kind === "audio" ? height : 28,
        },
      });
      await page.goto(`/#project/${project.id}`);
      await expect(
        page.getByRole("separator", {
          name: `Height ${kind === "video" ? "V1" : "A1"}`,
        }),
      ).toHaveAttribute("aria-valuenow", String(height));
      const moving = page.locator('[data-clip="moving"]');
      const clip = (await moving.boundingBox())!;
      const lane = page.locator(`.tl-lane.${kind}`);
      const edge = (await lane.boundingBox())!;
      await page.mouse.move(clip.x + 30, clip.y + 8);
      await page.mouse.down();
      await page.mouse.move(
        clip.x + 30,
        kind === "video" ? edge.y - 8 : edge.y + edge.height + 8,
        { steps: 12 },
      );
      await expect
        .poll(
          async () =>
            (await page.locator(".tl-lane.video").first().boundingBox())!.y -
            (await page.locator(".tl-lanes").boundingBox())!.y,
        )
        .toBe(0);
      if (kind === "audio") {
        await page.locator(".tl-scroll").evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        const edge = (await lane.boundingBox())!;
        await page.mouse.move(clip.x + 30, edge.y + edge.height + 8, {
          steps: 6,
        });
      }
      const held = (await moving.boundingBox())!;
      const row = (await lane.boundingBox())!;
      const lanes = (await page.locator(".tl-lanes").boundingBox())!;
      expect(held.height).toBe(expectedHeight - 2);
      if (kind === "video") {
        expect(held.y).toBe(lanes.y + 1);
        expect(row.y).toBe(lanes.y);
      } else {
        expect(held.y).toBe(row.y + row.height + 1);
        expect(held.y + held.height).toBeLessThanOrEqual(
          lanes.y + lanes.height,
        );
      }
      await page.screenshot({ path: info.outputPath("new-track-preview.png") });
      await page.mouse.up();
      await expect(
        page.getByRole("separator", {
          name: `Height ${kind === "video" ? "V2" : "A2"}`,
        }),
      ).toHaveAttribute("aria-valuenow", String(expectedHeight));
      await expect
        .poll(async () => (await moving.boundingBox())!.height)
        .toBe(held.height);
    });
  }

  for (const volume of [MAX_AUDIO_GAIN, 0]) {
    test(`gain readout keeps ${volume === 0 ? "silence" : "+12 dB"} at its limit on a ${height}px row`, async ({
      page,
      request,
    }, info) => {
      const project = await createHeightProject(
        request,
        `<audio id="sound" src="missing.wav" data-start="0" data-duration="20" data-track-index="1" data-volume="${volume}"></audio>`,
        { density: "normal", heights: { "0": 28, "1": height } },
      );
      const api = `/api/cutroom/projects/${project.id}`;
      await page.goto(`/#project/${project.id}`);
      await expect(
        page.getByRole("separator", { name: "Height A1" }),
      ).toHaveAttribute("aria-valuenow", String(height));
      const before = await (await request.get(`${api}/history`)).json();
      const point = await page
        .locator('[data-clip-mix="sound"] [data-mix="gain"]')
        .evaluate((path: SVGPathElement) => {
          const point = path
            .getPointAtLength(path.getTotalLength() / 2)
            .matrixTransform(path.getScreenCTM()!);
          return { x: point.x, y: point.y };
        });
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x, point.y + (volume === 0 ? 12 : -12), {
        steps: 6,
      });
      await expect(page.locator(".tl-readout")).toHaveText(
        volume === 0 ? "-∞ dB" : "+12.0 dB",
      );
      await page.screenshot({ path: info.outputPath("gain-limit.png") });
      await page.mouse.up();
      expect(await (await request.get(`${api}/history`)).json()).toEqual(
        before,
      );
    });
  }
}

test("gain and fade lines stay where the resize preview put them", async ({
  page,
  request,
}) => {
  const project = await createHeightProject(
    request,
    '<audio id="voice" src="talk.wav" data-start="0" data-duration="9" data-track-index="1"></audio><audio id="fade" src="talk.wav" data-start="9" data-duration="9" data-track-index="1" data-volume="0.5" data-fade-in="1" data-fade-out="2"></audio>',
    { density: "compact", heights: { "0": 50, "1": 28 } },
  );
  await page.goto(`/#project/${project.id}`);
  const grip = page.getByRole("separator", { name: "Height A1" });
  await expect(grip).toHaveAttribute("aria-valuenow", "28");
  const lines = page.locator(".tl-mix .tl-gain");
  await expect(lines).toHaveCount(2);
  const tops = () =>
    lines.evaluateAll((paths) =>
      paths.map((path) => Math.round(path.getBoundingClientRect().top)),
    );
  const before = await tops();
  const handle = (await grip.boundingBox())!;
  await page.mouse.move(handle.x + 60, handle.y + 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y + 174, { steps: 12 });
  await expect(grip).toHaveAttribute("aria-valuenow", "200");
  const preview = await tops();
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get(
              `/api/cutroom/projects/${project.id}/timeline-view`,
            )
          ).json()
        ).heights["1"],
    )
    .toBe(200);
  expect(preview).not.toEqual(before);
  expect(await tops()).toEqual(preview);
});

test("a reload keeps the final track height while the previous save is awaiting a reply", async ({
  page,
  request,
}) => {
  const project = await createHeightProject(
    request,
    '<div id="title" class="clip" data-start="0" data-duration="10" data-track-index="0">Title</div>',
    { density: "compact" },
  );
  await page.goto(`/#project/${project.id}`);
  const height = page.getByRole("separator", { name: "Height V1" });
  await expect(height).toHaveAttribute("aria-valuenow", "32");

  // The first height has reached disk, but its answer is still on the way.
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/timeline-view?**", async (route) => {
    const request = route.request();
    if (
      request.method() !== "PUT" ||
      request.postDataJSON().heights["0"] !== 36
    )
      return route.continue();
    const response = await route.fetch();
    first.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await height.press("ArrowDown");
    await first.promise;
    await height.press("End");
    await expect(height).toHaveAttribute("aria-valuenow", "200");
    await page.reload();
    await expect(height).toHaveAttribute("aria-valuenow", "200");
  } finally {
    release.resolve();
  }
});

test("track height and density survive reload, gain follows the pointer at each, and view changes leave undo to edits", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Track heights" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="12" data-fps="30"><div id="title" class="clip" data-start="0" data-duration="10" data-track-index="0">Title</div><div id="upper" class="clip" data-start="1" data-duration="8" data-track-index="2">Upper title</div><audio id="sound" src="missing.wav" data-start="0" data-duration="10" data-track-index="1"></audio></main></body></html>',
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const clip = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline.clips.find((clip) => clip.id === "sound")!;
  await page.goto(`/#project/${project.id}`);
  const chooseDensity = async (value: string) =>
    (await menuRow(page, "More", `${value} tracks`)).click();
  const shownDensity = (value: string) =>
    expect
      .poll(
        async () => (await readRow(page, "More", `${value} tracks`)).checked,
      )
      .toBe(true);
  const height = page.getByRole("separator", { name: "Height V1" });
  const upperHeight = page.getByRole("separator", { name: "Height V2" });
  await expect(height).toHaveAttribute("aria-valuenow", "115");
  await expect(upperHeight).toHaveAttribute("aria-valuenow", "59");
  const titleTop = (await page.locator('[data-clip="title"]').boundingBox())!.y;
  const upperTop = (await page.locator('[data-clip="upper"]').boundingBox())!.y;
  const box = (await height.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 66, { steps: 12 });
  await expect(height).toHaveAttribute("aria-valuenow", "179");
  expect((await page.locator('[data-clip="title"]').boundingBox())!.y).toBe(
    titleTop,
  );
  expect((await page.locator('[data-clip="upper"]').boundingBox())!.y).toBe(
    upperTop,
  );
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        (await (await request.get(`${api}/timeline-view`)).json()).heights,
    )
    .toEqual({ "0": 179, "2": 59 });
  await page.reload();
  await expect(height).toHaveAttribute("aria-valuenow", "179");
  await chooseDensity("Compact");
  await expect(height).toHaveAttribute("aria-valuenow", "32");
  await expect(
    page.getByRole("separator", { name: "Height A1" }),
  ).toHaveAttribute("aria-valuenow", "32");
  await expect
    .poll(
      async () =>
        (await (await request.get(`${api}/timeline-view`)).json()).density,
    )
    .toBe("compact");
  await page.reload();
  await shownDensity("Compact");
  const before = await clip();
  const readout = page.locator(".tl-readout");
  const line = () =>
    page
      .locator('[data-clip-mix="sound"] path')
      .first()
      .evaluate((path: SVGPathElement) => {
        const at = path
          .getPointAtLength(path.getTotalLength() / 2)
          .matrixTransform(path.getScreenCTM()!);
        return { x: at.x, y: at.y };
      });
  for (const [densityValue, shift] of [
    ["compact", false],
    ["tall", false],
    ["compact", true],
    ["tall", true],
  ] as const) {
    await chooseDensity(densityValue === "compact" ? "Compact" : "Tall");
    const point = await line();
    if (shift) await page.keyboard.down("Shift");
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x, point.y + 6, { steps: 10 });
    // The line stays under the pointer on a short row and a tall one; Shift holds it back.
    if (shift) await expect(readout).toHaveText("-0.6 dB");
    else
      await expect
        .poll(async () => Math.abs((await line()).y - (point.y + 6)))
        .toBeLessThanOrEqual(0.5);
    const db = parseFloat(await readout.innerText());
    expect(db).toBeLessThan(0);
    await page.mouse.up();
    if (shift) await page.keyboard.up("Shift");
    await expect
      .poll(async () => audioGainToDb((await clip()).volume!))
      .toBeCloseTo(db, 5);
    await page.keyboard.press("Control+z");
    await expect.poll(clip).toEqual(before);
    await shownDensity(densityValue === "compact" ? "Compact" : "Tall");
  }
  // View changes never consume an undo. The only person edits are the four gain drags.
  const history = await (await request.get(`${api}/history`)).json();
  expect(
    history.entries.filter(
      (entry: { who: { kind: string }; label: string }) =>
        entry.who.kind === "person" && entry.label.startsWith("Set gain to "),
    ),
  ).toHaveLength(4);
  for (const value of ["compact", "tall"] as const) {
    await chooseDensity(value === "compact" ? "Compact" : "Tall");
    const handle = page.locator('[data-clip-mix="sound"] [data-mix="fadeIn"]');
    const bounds = (await handle.boundingBox())!;
    const ppf = await page
      .locator(".tl-grid")
      .evaluate((grid: HTMLElement) =>
        Number(grid.style.getPropertyValue("--ppf")),
      );
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      bounds.x + bounds.width / 2 + ppf * 30,
      bounds.y + bounds.height / 2,
      { steps: 8 },
    );
    await page.mouse.up();
    await expect.poll(async () => (await clip()).fadeIn).toBe(30);
    await page.keyboard.press("Control+z");
    await expect.poll(clip).toEqual(before);
  }
  await chooseDensity("Compact");
  const heightSaved = page.waitForResponse(
    (response) =>
      response.url().includes("/timeline-view?") &&
      response.request().method() === "PUT" &&
      response.request().postDataJSON().heights["2"] === 200,
  );
  await page.getByRole("separator", { name: "Height V2" }).focus();
  await page.keyboard.press("End");
  await expect(
    page.getByRole("separator", { name: "Height V2" }),
  ).toHaveAttribute("aria-valuenow", "200");
  const title = (await page.locator('[data-clip="title"]').boundingBox())!;
  const upper = (await page.locator('.tl-head[data-row="2"]').boundingBox())!;
  await page.mouse.move(title.x + 50, title.y + 20);
  await page.mouse.down();
  await page.mouse.move(title.x + 50, upper.y + 80, { steps: 12 });
  expect(
    (await page.locator('[data-clip="title"]').boundingBox())!.height,
  ).toBe(198);
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        TimelineViewSchema.parse(
          await (await request.get(`${api}/timeline`)).json(),
        ).timeline.clips.find((clip) => clip.id === "title")!.track,
    )
    .toBe(2);
  await page.keyboard.press("Control+z");
  await expect.poll(clip).toEqual(before);
  // The settings file must be idle before simulating corruption.
  expect((await heightSaved).ok()).toBe(true);
  await writeFile(join(project.path, ".cutroom/view.json"), "{broken");
  await page.reload();
  await shownDensity("Normal");
  await expect(height).toHaveAttribute("aria-valuenow", "115");
});
