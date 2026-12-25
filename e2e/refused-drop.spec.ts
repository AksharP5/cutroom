import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

async function openProject(
  page: Page,
  request: APIRequestContext,
  name: string,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", { data: { name } })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const clips = [
    ...Array.from(
      { length: 4 },
      (_, n) =>
        `<div id="shot-${n + 1}" class="clip" data-start="${n * 3}" data-duration="3" data-track-index="0">Shot ${n + 1}</div>`,
    ),
    '<div id="title" class="clip" data-start="0" data-duration="3" data-track-index="1">Title</div>',
  ];
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="20"$2>\n${clips.join("\n")}\n</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(clips.length);
  const lanes = timeline.locator(".tl-lanes");
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    ).timeline.clips.map((clip) => [
      clip.id,
      clip.track,
      clip.start,
      clip.duration,
    ]);
  const at = async (frame: number, row: "V2" | "V1" | "A1" = "V1") => {
    await expect(lanes).not.toHaveAttribute("data-sliding");
    const box = (await lanes.boundingBox())!;
    const ppf = Number(
      await timeline
        .locator(".tl-grid")
        .evaluate((grid) => grid.style.getPropertyValue("--ppf")),
    );
    const lane = (await lanes
      .locator(".tl-lane")
      .nth({ V2: 0, V1: 1, A1: 2 }[row])
      .boundingBox())!;
    return { x: box.x + frame * ppf, y: lane.y + lane.height / 2 };
  };
  return { project, timeline, lanes, read, at, initial: await read() };
}

test("refused drop shows danger outline and not-allowed cursor, then returns smoothly on --spring-settle", async ({
  page,
  request,
}) => {
  const { timeline, lanes, read, at, initial } = await openProject(
    page,
    request,
    "Refused drop return",
  );
  const clip = timeline.locator('[data-clip="shot-4"]');
  const outline = timeline.locator('[data-clip-outline="shot-4"]');
  const home = (await clip.boundingBox())!;

  const from = await at(300, "V1");
  const refused = await at(390, "A1");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(refused.x, refused.y, { steps: 10 });

  await expect(lanes).toHaveAttribute("data-refused", "");
  await expect(lanes).toHaveCSS("cursor", "not-allowed");
  await expect(outline).toHaveAttribute("data-held", "");
  // --danger is #ff7a6b -> rgb(255, 122, 107).
  await expect(outline).toHaveCSS("box-shadow", /rgb\(255,\s*122,\s*107\)/);

  const dropBox = (await clip.boundingBox())!;
  const dropDx = dropBox.x - home.x;
  const dropDy = dropBox.y - home.y;
  expect(dropDx).toBeGreaterThan(40);
  expect(dropDy).toBeGreaterThan(20);

  // Sample every animation frame after release until the slide finishes.
  await page.evaluate(() => {
    const samples: { sliding: boolean; dx: number; dy: number }[] = [];
    const lanesEl = document.querySelector(".tl-lanes")!;
    const clipEl = document.querySelector<HTMLElement>('[data-clip="shot-4"]')!;
    (window as unknown as { __slideSamples: typeof samples }).__slideSamples =
      samples;
    const parseTranslate = (value: string) => {
      if (!value || value === "none") return { dx: 0, dy: 0 };
      const parts = value.split(/\s+/).map((part) => parseFloat(part) || 0);
      return { dx: parts[0] ?? 0, dy: parts[1] ?? 0 };
    };
    const start = performance.now();
    const tick = () => {
      const sliding = lanesEl.hasAttribute("data-sliding");
      const { dx, dy } = parseTranslate(clipEl.style.translate);
      samples.push({ sliding, dx, dy });
      if (sliding || performance.now() - start < 50)
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await page.mouse.up();
  await expect(lanes).not.toHaveAttribute("data-refused");
  await expect(lanes).not.toHaveAttribute("data-sliding");

  const samples = await page.evaluate(
    () =>
      (
        window as unknown as {
          __slideSamples: { sliding: boolean; dx: number; dy: number }[];
        }
      ).__slideSamples,
  );
  expect(samples.some((sample) => sample.sliding)).toBe(true);
  expect(
    samples.some(
      (sample) =>
        sample.sliding &&
        sample.dx > 1 &&
        sample.dx < dropDx - 1 &&
        sample.dy > 1 &&
        sample.dy < dropDy - 1,
    ),
  ).toBe(true);

  const settled = (await clip.boundingBox())!;
  expect(settled.x).toBeCloseTo(home.x, 1);
  expect(settled.y).toBeCloseTo(home.y, 1);
  expect(await read()).toEqual(initial);
});

test("grabbing a clip mid-return cancels the slide and follows the pointer immediately", async ({
  page,
  request,
}) => {
  const { project, timeline, lanes, read, at } = await openProject(
    page,
    request,
    "Mid-return grab",
  );
  const clip = timeline.locator('[data-clip="shot-4"]');
  const home = (await clip.boundingBox())!;

  // Lock V2 so dragging onto V2 is refused while staying vertically close to V1.
  const view = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  const lockRes = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: view.revision,
        label: "Lock V2",
        commands: [{ type: "setTrack", index: 1, locked: true }],
      },
    },
  );
  expect(lockRes.ok()).toBe(true);
  await expect(timeline.locator('[data-clip="title"]')).toHaveClass(/locked/);
  await page.addStyleTag({
    content: ".tl-lanes { --duration-settle: 2500ms; }",
  });
  const from = await at(300, "V1");
  const refused = await at(450, "V2");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(refused.x, refused.y, { steps: 10 });
  await expect(lanes).toHaveAttribute("data-refused", "");
  const dropBox = (await clip.boundingBox())!;

  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");

  // Wait for the return slide to move, then grab the clip mid-return.
  await expect
    .poll(async () => (await clip.boundingBox())!.x)
    .toBeLessThan(dropBox.x - 1);
  const mid = (await clip.boundingBox())!;
  expect(mid.x).toBeGreaterThan(home.x + 20);
  const grabX = mid.x + mid.width / 2;
  const grabY = mid.y + mid.height / 2;
  await page.mouse.move(grabX, grabY);
  await page.mouse.down();

  // Slide must cancel immediately without snapping back to home.
  await expect(lanes).not.toHaveAttribute("data-sliding");
  const afterGrab = await clip.evaluate((el) => ({
    translate: (el as HTMLElement).style.translate,
    x: el.getBoundingClientRect().x,
  }));
  expect(afterGrab.translate).toBe("");
  expect(afterGrab.x).toBeGreaterThan(home.x + 10);

  // Move to V1 and right by 40 px, then commit.
  const v1 = await at(300, "V1").catch(() => ({
    x: grabX,
    y: home.y + home.height / 2,
  }));
  await page.mouse.move(grabX + 40, v1.y, { steps: 8 });
  await page.mouse.up();

  await expect
    .poll(async () => (await read()).find(([id]) => id === "shot-4")?.[2])
    .toBeGreaterThan(270);
});

test("prefers-reduced-motion jumps a refused drop back immediately without sliding", async ({
  page,
  request,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { timeline, lanes, read, at, initial } = await openProject(
    page,
    request,
    "Reduced motion refused drop",
  );
  const clip = timeline.locator('[data-clip="shot-4"]');
  const home = (await clip.boundingBox())!;

  const from = await at(300, "V1");
  const refused = await at(390, "A1");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(refused.x, refused.y, { steps: 10 });
  await expect(lanes).toHaveAttribute("data-refused", "");

  await page.evaluate(() => {
    const lanesEl = document.querySelector(".tl-lanes")!;
    (window as unknown as { __sawSliding: boolean }).__sawSliding =
      lanesEl.hasAttribute("data-sliding");
    const observer = new MutationObserver(() => {
      if (lanesEl.hasAttribute("data-sliding"))
        (window as unknown as { __sawSliding: boolean }).__sawSliding = true;
    });
    observer.observe(lanesEl, {
      attributes: true,
      attributeFilter: ["data-sliding"],
    });
    (
      window as unknown as { __stopSlidingObserver: () => void }
    ).__stopSlidingObserver = () => observer.disconnect();
  });

  await page.mouse.up();
  await expect(lanes).not.toHaveAttribute("data-refused");

  const result = await page.evaluate(() => {
    (
      window as unknown as { __stopSlidingObserver: () => void }
    ).__stopSlidingObserver();
    const clipEl = document.querySelector<HTMLElement>('[data-clip="shot-4"]')!;
    return {
      sawSliding: (window as unknown as { __sawSliding: boolean }).__sawSliding,
      translate: clipEl.style.translate,
      rect: clipEl.getBoundingClientRect().toJSON(),
    };
  });
  expect(result.sawSliding).toBe(false);
  expect(result.translate).toBe("");
  expect(result.rect.x).toBeCloseTo(home.x, 1);
  expect(result.rect.y).toBeCloseTo(home.y, 1);
  expect(await read()).toEqual(initial);
});

async function lockTrack(
  request: APIRequestContext,
  projectId: string,
  index: number,
) {
  const view = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${projectId}/timeline`)
    ).json(),
  );
  const res = await request.post(
    `/api/cutroom/projects/${projectId}/commands`,
    {
      data: {
        expectedRevision: view.revision,
        label: `Lock track ${index}`,
        commands: [{ type: "setTrack", index, locked: true }],
      },
    },
  );
  expect(res.ok()).toBe(true);
}

test("DOM linked clip mid-return grab preserves vertical position and trim edge press does not jump home", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Linked mid-return grab" },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const clips = [
    '<div id="shot-1" class="clip" data-start="0" data-duration="3" data-track-index="0">Shot 1</div>',
    '<div id="shot-4" class="clip" data-start="9" data-duration="3" data-track-index="0" data-link="pair">Shot 4</div>',
    '<audio id="partner" data-start="9" data-duration="3" data-track-index="2" data-link="pair"></audio>',
    '<div id="title" class="clip" data-start="0" data-duration="3" data-track-index="1">Title</div>',
  ];
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="20"$2>\n${clips.join("\n")}\n</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const lanes = timeline.locator(".tl-lanes");
  await expect(timeline.locator("[data-clip]")).toHaveCount(clips.length);
  await lockTrack(request, project.id, 1);
  await expect(timeline.locator('[data-clip="title"]')).toHaveClass(/locked/);
  await page.addStyleTag({
    // Quick at first, then slow enough for the pointer to reach the clip before it moves away.
    content: `.tl-lanes {
      --duration-settle: 2500ms;
      --spring-settle: linear(0, 0.3 3%, 0.35 80%, 1);
    }`,
  });

  const clip = timeline.locator('[data-clip="shot-4"]');
  const partner = timeline.locator('[data-clip="partner"]');
  const home = (await clip.boundingBox())!;
  const partnerHome = (await partner.boundingBox())!;
  const v2 = (await lanes.locator(".tl-lane").nth(0).boundingBox())!;

  // Drag linked pair onto locked V2 (refused) and release to start return.
  await page.mouse.move(home.x + home.width / 2, home.y + home.height / 2);
  await page.mouse.down();
  await page.mouse.move(home.x + 180, v2.y + v2.height / 2, { steps: 10 });
  await expect(lanes).toHaveAttribute("data-refused", "");
  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");

  // Wait briefly so the clip is partway back (upper half still over locked V2).
  await page.waitForTimeout(100);
  const mid = (await clip.boundingBox())!;
  expect(mid.x).toBeGreaterThan(home.x + 20);
  expect(mid.y).toBeLessThan(home.y - 4);

  // Snapshot exact live rects right before pointerdown fires so IPC latency does not skew jump checks.
  await page.evaluate(() => {
    const capture = () => {
      const c = document
        .querySelector('[data-clip="shot-4"]')!
        .getBoundingClientRect();
      const p = document
        .querySelector('[data-clip="partner"]')!
        .getBoundingClientRect();
      (
        window as unknown as {
          __beforeDown: { cx: number; cy: number; px: number };
        }
      ).__beforeDown = { cx: c.x, cy: c.y, px: p.x };
    };
    window.addEventListener("pointerdown", capture, {
      capture: true,
      once: true,
    });
  });

  // Grab the upper part of the returning linked clip: must preserve both X and Y and not trigger refusal.
  await page.mouse.move(mid.x + mid.width / 2, mid.y + 6);
  await page.mouse.down();
  await expect(lanes).not.toHaveAttribute("data-sliding");
  await expect(lanes).not.toHaveAttribute("data-refused");
  const beforeGrab = await page.evaluate(
    () =>
      (
        window as unknown as {
          __beforeDown: { cx: number; cy: number; px: number };
        }
      ).__beforeDown,
  );
  const afterGrab = (await clip.boundingBox())!;
  const partnerAfterGrab = (await partner.boundingBox())!;
  expect(beforeGrab.cx).toBeGreaterThan(home.x + 15);
  expect(beforeGrab.cy).toBeLessThan(home.y - 2);
  expect(Math.abs(afterGrab.x - beforeGrab.cx)).toBeLessThan(1.5);
  expect(Math.abs(afterGrab.y - beforeGrab.cy)).toBeLessThan(1.5);
  expect(Math.abs(partnerAfterGrab.x - beforeGrab.px)).toBeLessThan(1.5);
  expect(partnerAfterGrab.x).toBeGreaterThan(partnerHome.x + 15);

  // Releasing without drag resumes return cleanly to home.
  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");
  await expect(lanes).not.toHaveAttribute("data-sliding");
  const settled = (await clip.boundingBox())!;
  expect(settled.x).toBeCloseTo(home.x, 1);
  expect(settled.y).toBeCloseTo(home.y, 1);

  // Now test pressing the visible right trim edge mid-return: must not jump horizontally to home.
  await page.mouse.move(home.x + home.width / 2, home.y + home.height / 2);
  await page.mouse.down();
  await page.mouse.move(home.x + 220, v2.y + v2.height / 2, { steps: 10 });
  await expect(lanes).toHaveAttribute("data-refused", "");
  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");

  await page.waitForTimeout(80);
  const edgeMid = (await clip.boundingBox())!;
  expect(edgeMid.x).toBeGreaterThan(home.x + 20);
  await page.evaluate(() => {
    const capture = () => {
      const c = document
        .querySelector('[data-clip="shot-4"]')!
        .getBoundingClientRect();
      (
        window as unknown as { __beforeEdgeDown: { cx: number; cy: number } }
      ).__beforeEdgeDown = { cx: c.x, cy: c.y };
    };
    window.addEventListener("pointerdown", capture, {
      capture: true,
      once: true,
    });
  });
  await page.mouse.move(edgeMid.x + 3, edgeMid.y + edgeMid.height / 2);
  await page.mouse.down();
  await expect(lanes).not.toHaveAttribute("data-sliding");
  await expect(lanes).not.toHaveAttribute("data-refused");
  const beforeEdgeGrab = await page.evaluate(
    () =>
      (window as unknown as { __beforeEdgeDown: { cx: number; cy: number } })
        .__beforeEdgeDown,
  );
  const afterEdgeGrab = (await clip.boundingBox())!;
  expect(beforeEdgeGrab.cx).toBeGreaterThan(home.x + 15);
  expect(Math.abs(afterEdgeGrab.x - beforeEdgeGrab.cx)).toBeLessThan(1.5);
  expect(Math.abs(afterEdgeGrab.y - beforeEdgeGrab.cy)).toBeLessThan(1.5);
  await page.mouse.up();
  await expect(lanes).not.toHaveAttribute("data-sliding");
});

test("grabbing a deselected canvas clip mid-return at Fit zoom preserves its position", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Canvas mid-return grab" },
      })
    ).json(),
  );
  // Create a local media file so the narrow video/audio run is online and eligible for canvas drawing.
  await writeFile(join(project.path, "shot.mp4"), "");
  const index = join(project.path, "index.html");
  const clips = [
    '<video id="v-1" src="shot.mp4" muted data-start="30" data-duration="0.4" data-track-index="0" data-link="p1"></video>',
    '<video id="v-2" src="shot.mp4" muted data-start="30.4" data-duration="0.4" data-track-index="0" data-link="p2"></video>',
    '<video id="v-3" src="shot.mp4" muted data-start="30.8" data-duration="0.4" data-track-index="0" data-link="p3"></video>',
    '<audio id="a-1" src="shot.mp4" data-start="30" data-duration="0.4" data-track-index="2" data-link="p1"></audio>',
    '<audio id="a-2" src="shot.mp4" data-start="30.4" data-duration="0.4" data-track-index="2" data-link="p2"></audio>',
    '<audio id="a-3" src="shot.mp4" data-start="30.8" data-duration="0.4" data-track-index="2" data-link="p3"></audio>',
    '<div id="title" class="clip" data-start="0" data-duration="20" data-track-index="1">Title</div>',
  ];
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="240"$2>\n${clips.join("\n")}\n</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const lanes = timeline.locator(".tl-lanes");
  await expect(timeline.locator('[data-clip="title"]')).toBeVisible();
  await lockTrack(request, project.id, 1);
  await expect(timeline.locator('[data-clip="title"]')).toHaveClass(/locked/);
  await page.addStyleTag({
    // Give the real pointer time to catch the narrow canvas clip halfway back.
    content: `.tl-lanes {
      --duration-settle: 3200ms;
      --spring-settle: linear(0, 0 20%, 0.5 35%, 0.5 70%, 1);
    }`,
  });

  // At Fit zoom, v-2 and a-2 are narrow same-source run clips drawn on the canvas (no DOM clip box).
  await expect(timeline.locator('[data-clip="v-2"]')).toHaveCount(0);
  await expect(timeline.locator('[data-clip="a-2"]')).toHaveCount(0);

  const lanesBox = (await lanes.boundingBox())!;
  const ppf = Number(
    await timeline
      .locator(".tl-grid")
      .evaluate((grid) => grid.style.getPropertyValue("--ppf")),
  );
  const v2Lane = (await lanes.locator(".tl-lane").nth(0).boundingBox())!;
  const v1Lane = (await lanes.locator(".tl-lane").nth(1).boundingBox())!;
  const homeX = lanesBox.x + 30.4 * 30 * ppf;
  const homeCenterX = homeX + (12 * ppf) / 2;
  const homeCenterY = v1Lane.y + v1Lane.height / 2;

  // Drag v-2 onto locked V2 (refused), release to start return, then press Escape to demote back to canvas.
  await page.mouse.move(homeCenterX, homeCenterY);
  await page.mouse.down();
  await page.mouse.move(homeCenterX + 200, v2Lane.y + v2Lane.height / 2, {
    steps: 10,
  });
  await expect(lanes).toHaveAttribute("data-refused", "");
  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");

  // Snapshot v-2's live DOM box just before Escape demotes it back to canvas.
  const beforeEscape = (await timeline
    .locator('[data-clip="v-2"]')
    .boundingBox())!;
  expect(beforeEscape.x).toBeGreaterThan(homeX + 40);

  await page.keyboard.press("Escape");
  await expect(timeline.locator('[data-clip="v-2"]')).toHaveCount(0);
  await expect(timeline.locator('[data-clip="a-2"]')).toHaveCount(0);
  await expect(lanes).toHaveAttribute("data-sliding", "");

  const beforeGrab = page.evaluate(
    () =>
      new Promise<{ id: string | null; x: number; y: number }>((resolve) => {
        window.addEventListener(
          "pointerdown",
          (event) => {
            const lanes = document.querySelector(".tl-lanes")!;
            const hover = lanes.querySelector(".tl-hover[data-hover]");
            const rect = hover?.getBoundingClientRect();
            resolve({
              id: event.isTrusted && rect ? lanes.getAttribute("title") : null,
              x: rect?.x ?? NaN,
              y: rect?.y ?? NaN,
            });
          },
          { capture: true, once: true },
        );
      }),
  );
  const releasedCenterX = beforeEscape.x + beforeEscape.width / 2;
  const releasedCenterY = beforeEscape.y + beforeEscape.height / 2;
  await page.mouse.move(
    (releasedCenterX + homeCenterX) / 2,
    (releasedCenterY + homeCenterY) / 2,
  );
  await expect(lanes).toHaveAttribute("title", "v-2");
  await page.mouse.down();
  const caught = await beforeGrab;
  expect(caught.id).toBe("v-2");
  expect(caught.x).toBeGreaterThan(homeX + 20);
  expect(caught.x).toBeLessThan(beforeEscape.x - 20);
  await expect(timeline.locator('[data-clip="v-2"]')).toHaveCount(1);
  await expect(timeline.locator('[data-clip="a-2"]')).toHaveCount(1);
  await expect(lanes).not.toHaveAttribute("data-sliding");
  const promotedV = (await timeline
    .locator('[data-clip="v-2"]')
    .boundingBox())!;
  const promotedA = (await timeline
    .locator('[data-clip="a-2"]')
    .boundingBox())!;
  expect(Math.abs(promotedV.x - caught.x)).toBeLessThan(1.5);
  expect(Math.abs(promotedV.y - caught.y)).toBeLessThan(1.5);
  expect(Math.abs(promotedV.x - promotedA.x)).toBeLessThan(3);

  // Releasing without drag must resume the return from that live position without jumping home.
  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");
  const resumedV = (await timeline.locator('[data-clip="v-2"]').boundingBox())!;
  expect(Math.abs(resumedV.x - promotedV.x)).toBeLessThan(1.5);
  expect(Math.abs(resumedV.y - promotedV.y)).toBeLessThan(1.5);
  await expect(lanes).not.toHaveAttribute("data-sliding");
  const settledV = (await timeline.locator('[data-clip="v-2"]').boundingBox())!;
  expect(settledV.x).toBeCloseTo(homeX, 1);
  expect(Math.abs(settledV.y + settledV.height / 2 - homeCenterY)).toBeLessThan(
    1.5,
  );
});

test("scrolling away and back mid-return continues the active slide on remounted DOM elements", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scroll away mid-return" },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const clips = [
    '<div id="shot-1" class="clip" data-start="0" data-duration="3" data-track-index="0">Shot 1</div>',
    '<div id="shot-end" class="clip" data-start="115" data-duration="5" data-track-index="0">End</div>',
    '<div id="title" class="clip" data-start="0" data-duration="3" data-track-index="1">Title</div>',
  ];
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="120"$2>\n${clips.join("\n")}\n</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const lanes = timeline.locator(".tl-lanes");
  const scroller = timeline.locator(".tl-scroll");
  await lockTrack(request, project.id, 1);
  await expect(timeline.locator('[data-clip="title"]')).toHaveClass(/locked/);
  await page.addStyleTag({
    content: ".tl-lanes { --duration-settle: 2000ms; }",
  });

  // Zoom in so scrolling far right virtualizes (unmounts) shot-1.
  const slider = page.getByRole("slider", { name: "Zoom" });
  await slider.focus();
  for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowRight");
  await scroller.evaluate((el) => {
    el.scrollLeft = 0;
  });
  const clip = timeline.locator('[data-clip="shot-1"]');
  await expect(clip).toHaveCount(1);
  const home = (await clip.boundingBox())!;
  const v2 = (await lanes.locator(".tl-lane").nth(0).boundingBox())!;

  // Refuse drop on locked V2 (shifted +220px right) and release to start return.
  await page.mouse.move(home.x + 40, home.y + home.height / 2);
  await page.mouse.down();
  await page.mouse.move(home.x + 260, v2.y + v2.height / 2, { steps: 10 });
  await expect(lanes).toHaveAttribute("data-refused", "");
  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");

  // Scroll far right to unmount shot-1 while the slide is still running.
  await scroller.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  await expect(clip).toHaveCount(0);
  await expect(lanes).toHaveAttribute("data-sliding", "");

  // Scroll back to 0 while the slide is still running: remounted DOM element must rejoin the live slide.
  await scroller.evaluate((el) => {
    el.scrollLeft = 0;
  });
  await expect(clip).toHaveCount(1);
  const remounted = await clip.evaluate((el) => ({
    translate: (el as HTMLElement).style.translate,
    x: el.getBoundingClientRect().x,
  }));
  expect(remounted.translate).not.toBe("");
  expect(remounted.x).toBeGreaterThan(home.x + 5);

  await expect(lanes).not.toHaveAttribute("data-sliding");
  const settled = await clip.evaluate((el) => ({
    translate: (el as HTMLElement).style.translate,
    x: el.getBoundingClientRect().x,
  }));
  expect(settled.translate).toBe("");
  expect(settled.x).toBeCloseTo(home.x, 1);
});

test("DOM hover outline tracks a returning clip at its live position", async ({
  page,
  request,
}) => {
  const { project, timeline, lanes, at } = await openProject(
    page,
    request,
    "Hover outline mid-return",
  );
  await lockTrack(request, project.id, 1);
  await expect(timeline.locator('[data-clip="title"]')).toHaveClass(/locked/);
  await page.addStyleTag({
    content: ".tl-lanes { --duration-settle: 8000ms; }",
  });

  const clip = timeline.locator('[data-clip="shot-4"]');
  const hover = timeline.locator(".tl-hover");
  const home = (await clip.boundingBox())!;

  const from = await at(300, "V1");
  const refused = await at(450, "V2");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(refused.x, refused.y, { steps: 10 });
  await expect(lanes).toHaveAttribute("data-refused", "");
  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");

  await page.waitForTimeout(80);
  const live = (await clip.boundingBox())!;
  expect(live.x).toBeGreaterThan(home.x + 20);
  await page.mouse.move(live.x + live.width / 2, live.y + live.height / 2);

  await expect(hover).toHaveAttribute("data-hover", "");
  const boxes = await page.evaluate(() => {
    const clipRect = document
      .querySelector('[data-clip="shot-4"]')!
      .getBoundingClientRect();
    const hoverRect = document
      .querySelector(".tl-hover")!
      .getBoundingClientRect();
    return {
      clipX: clipRect.x,
      clipY: clipRect.y,
      hoverX: hoverRect.x,
      hoverY: hoverRect.y,
    };
  });
  // Hover outline must track the live returning clip, not the home position.
  expect(Math.abs(boxes.hoverX - boxes.clipX)).toBeLessThan(3);
  expect(Math.abs(boxes.hoverY - boxes.clipY)).toBeLessThan(3);
  expect(boxes.hoverX).toBeGreaterThan(home.x + 15);
  await expect(lanes).not.toHaveAttribute("data-sliding");
});
