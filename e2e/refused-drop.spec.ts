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
  const from = await at(300, "V1");
  const refused = await at(450, "V2");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(refused.x, refused.y, { steps: 10 });
  await expect(lanes).toHaveAttribute("data-refused", "");

  await page.mouse.up();
  await expect(lanes).toHaveAttribute("data-sliding", "");

  // Grab the clip while it is still mid-return.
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
