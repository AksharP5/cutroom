import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Route } from "@playwright/test";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

test("a duplicated timeline edits apart from the original, opens as its equal, and reopens where it was left", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Interview", duration: 8 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<main[^>]*>)[\s\S]*<\/main>/,
      `$1
<div id="open" class="clip" data-start="0" data-duration="4" data-track-index="0">Open</div>
<div id="card" class="clip" data-start="4" data-duration="4" data-track-index="0">End card</div>
</main>`,
    ),
  );
  const read = async (composition: string) =>
    TimelineViewSchema.parse(
      await (
        await request.get(
          `/api/cutroom/projects/${project.id}/timeline?composition=${encodeURIComponent(composition)}`,
        )
      ).json(),
    ).timeline.clips.map((clip) => clip.id);
  const timelineReads: string[] = [];
  page.on("request", (sent) => {
    const url = new URL(sent.url());
    if (url.pathname.endsWith(`/projects/${project.id}/timeline`))
      timelineReads.push(url.searchParams.get("composition") ?? "index.html");
  });

  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const media = page.getByRole("region", { name: "Media", exact: true });
  const path = page.getByRole("navigation", { name: "Composition" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);
  // A project with only its main timeline lists it, so it can be duplicated.
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const list = media.getByRole("list", { name: "Compositions" });
  const row = (file: string) => list.locator(`[data-path="${file}"]`);
  await row("index.html").click({ button: "right" });
  await page.screenshot({ path: info.outputPath("compositions-menu.png") });
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(row("Interview copy.html")).toContainText("Interview copy");
  // The original stays open.
  await expect(row("index.html")).toHaveAttribute("aria-current", "true");

  // The copy opens in place of the original, named alone, and Esc does not leave it.
  await row("Interview copy.html").dblclick();
  await expect(row("Interview copy.html")).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(path).toHaveText("Interview copy");
  await expect(path.getByRole("button")).toHaveCount(0);
  await timeline.locator('[data-clip="card"]').click();
  await page.keyboard.press("Delete");
  await expect(timeline.locator("[data-clip]")).toHaveCount(1);
  await expect.poll(() => read("Interview copy.html")).toEqual(["open"]);
  expect(await read("index.html")).toEqual(["open", "card"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(row("Interview copy.html")).toHaveAttribute(
    "aria-current",
    "true",
  );

  // Switching back shows the original as it was.
  await row("index.html").dblclick();
  await expect(path).toHaveCount(0);
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);

  // A reload reopens the last timeline shown, reading only that one.
  await row("Interview copy.html").dblclick();
  await expect(timeline.locator("[data-clip]")).toHaveCount(1);
  timelineReads.length = 0;
  await page.reload();
  await expect(path).toHaveText("Interview copy");
  await expect(timeline.locator("[data-clip]")).toHaveCount(1);
  expect(timelineReads).not.toContain("index.html");

  // Undo is project-wide. Taking back the duplicate while the copy is open returns to the original.
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => read("Interview copy.html"))
    .toEqual(["open", "card"]);
  await page.keyboard.press("Control+z");
  await expect(path).toHaveCount(0);
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
});

test("Undo says which timeline it changed when that is not the open one, even for a marker", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Markers", duration: 4 },
      })
    ).json(),
  );
  const duplicated = await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Cut" } },
  );
  expect(duplicated.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const media = page.getByRole("region", { name: "Media", exact: true });
  await expect(timeline.locator("[data-clip]").first()).toBeVisible();
  // A marker on index.html is saved in cutroom.json alone.
  await page.keyboard.press("m");
  await expect(timeline.locator(".tl-marker")).toHaveCount(1);
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await media.locator('[data-path="Cut.html"]').dblclick();
  await expect(
    page.getByRole("navigation", { name: "Composition" }),
  ).toHaveText("Cut");
  await page.keyboard.press("Control+z");
  await expect(page.getByText(/in index\.html\.$/)).toBeVisible();
});

test("a timeline double-clicked while the project is still opening is the one that opens", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Quick pick", duration: 4 },
      })
    ).json(),
  );
  const duplicated = await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Copy" } },
  );
  expect(duplicated.ok()).toBe(true);
  // The editor has yet to hear which timeline the project reopens on.
  let answer = () => {};
  const asked = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/timeline-open", async (route) => {
    if (route.request().method() === "GET") await asked;
    await route.fallback();
  });
  await page.goto(`/#project/${project.id}`);
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await media.locator('[data-path="Copy.html"]').dblclick();
  answer();
  const path = page.getByRole("navigation", { name: "Composition" });
  await expect(path).toHaveText("Copy");
  await page.reload();
  await expect(path).toHaveText("Copy");
});

test("a timeline picked just before a reload is the one that reopens", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Quick reload", duration: 4 },
      })
    ).json(),
  );
  const duplicated = await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Copy" } },
  );
  expect(duplicated.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const media = page.getByRole("region", { name: "Media", exact: true });
  const path = page.getByRole("navigation", { name: "Composition" });
  await expect(
    page.getByRole("region", { name: "Timeline" }).locator("[data-clip]"),
  ).toHaveCount(3);
  await media.getByRole("button", { name: /^Compositions/ }).click();
  // The pick is still waiting to be sent when the reload takes the page away.
  let pick = (_route: Route) => {};
  const picked = new Promise<Route>((resolve) => (pick = resolve));
  await page.route("**/timeline-open", (route) =>
    route.request().method() === "PUT" &&
    route.request().postDataJSON().composition === "Copy.html"
      ? pick(route)
      : route.fallback(),
  );
  await media.locator('[data-path="Copy.html"]').dblclick();
  const held = await picked;
  const left = page.waitForEvent(
    "framenavigated",
    (frame) => frame === page.mainFrame(),
  );
  const reloading = page.reload();
  await left;
  await held.continue();
  await reloading;
  // The save finishes after the page has gone, so the server is asked.
  await expect
    .poll(async () =>
      z
        .object({ composition: z.string() })
        .parse(
          await (
            await request.get(
              `/api/cutroom/projects/${project.id}/timeline-open`,
            )
          ).json(),
        ),
    )
    .toMatchObject({ composition: "Copy.html" });
  await page.reload();
  await expect(path).toHaveText("Copy");
});

test("Ctrl+N adds an empty timeline and opens it, Rename keeps it open under its new name, and undo takes both back", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Reel", duration: 4 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const media = page.getByRole("region", { name: "Media", exact: true });
  const path = page.getByRole("navigation", { name: "Composition" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);

  await timeline.locator("[data-clip]").first().click();
  await page.keyboard.press("Control+n");
  await expect(path).toHaveText("Timeline 2");
  await expect(timeline.locator("[data-clip]")).toHaveCount(0);
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const list = media.getByRole("list", { name: "Compositions" });
  const row = (file: string) => list.locator(`[data-path="${file}"]`);
  await expect(row("Timeline 2.html")).toHaveAttribute("aria-current", "true");
  // The main timeline is named after the project, so it has no Rename.
  await row("index.html").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rename" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await row("Timeline 2.html").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const field = list.getByRole("textbox", { name: "Rename Timeline 2" });
  await field.fill("B-roll");
  // A second Enter while the name saves is not a second rename.
  let renames = 0;
  await page.route("**/timelines/rename", async (route) => {
    renames++;
    if (renames === 1) await page.keyboard.press("Enter");
    await route.continue();
  });
  await field.press("Enter");
  await expect(row("B-roll.html")).toHaveAttribute("aria-current", "true");
  await expect(path).toHaveText("B-roll");
  await expect(row("Timeline 2.html")).toHaveCount(0);
  expect(renames).toBe(1);

  // After a click, the arrows are the playhead's; after a key, they walk the list.
  await row("index.html").click();
  await page.keyboard.press("ArrowDown");
  await expect(row("B-roll.html")).not.toBeFocused();

  await timeline.click({ position: { x: 400, y: 10 } });
  await page.keyboard.press("Control+z");
  await expect(
    page.getByText("Renamed B-roll back to Timeline 2."),
  ).toBeVisible();
  await expect(path).toHaveText("Timeline 2");
  await expect(row("Timeline 2.html")).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Control+z");
  await expect(page.getByText("Undid Create Timeline 2.")).toBeVisible();
  await expect(path).toHaveCount(0);
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);
  await expect(list.getByRole("listitem")).toHaveCount(1);
});

test("a reload opens the timeline at the playhead, zoom and scroll it was left at", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Long cut", duration: 120 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const shots = Array.from(
    { length: 20 },
    (_, n) =>
      `<div id="shot-${n}" class="clip" data-start="${n * 6}" data-duration="6" data-track-index="0">Shot ${n}</div>`,
  );
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<main[^>]*>)[\s\S]*<\/main>/,
      `$1\n${shots.join("\n")}\n</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).not.toHaveCount(0);
  const clock = page.getByRole("button", { name: /^Current time/ });
  const zoom = page.getByRole("slider", { name: "Zoom", exact: true });
  const scroller = page.locator(".tl-scroll");
  const place = async () => ({
    time: await clock.textContent(),
    zoom: await zoom.getAttribute("aria-valuenow"),
    scroll: Math.round(
      await scroller.evaluate((element) => element.scrollLeft),
    ),
  });

  await page.keyboard.press("Control+4");
  for (let step = 0; step < 4; step++)
    await page.keyboard.press("Control+Equal");
  // Ninety seconds in: off screen at this zoom, so the view follows the playhead there.
  await clock.click();
  await page
    .getByRole("textbox", { name: "Go to time" })
    .pressSequentially("00013012");
  await page.keyboard.press("Enter");
  await expect(clock).toHaveText("00:01:30:12");
  const left = await place();
  expect(left.zoom).not.toBe("0");
  expect(left.scroll).toBeGreaterThan(0);

  await page.reload();
  await expect(timeline.locator("[data-clip]")).not.toHaveCount(0);
  await expect.poll(place).toEqual(left);

  // Scrolled away from the playhead, it keeps that stretch through switches to another
  // timeline and back, and a reload.
  await scroller.evaluate(
    (element) => (element.scrollLeft = Math.round(element.scrollLeft / 2)),
  );
  const away = await place();
  await page.keyboard.press("Control+n");
  const path = page.getByRole("navigation", { name: "Composition" });
  await expect(path).toHaveText("Timeline 2");
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const row = (file: string) =>
    media
      .getByRole("list", { name: "Compositions" })
      .locator(`[data-path="${file}"]`);
  for (let round = 0; round < 2; round++) {
    await row("index.html").dblclick();
    await expect(path).toHaveCount(0);
    await expect.poll(place).toEqual(away);
    await row("Timeline 2.html").dblclick();
    await expect(path).toHaveText("Timeline 2");
  }
  await row("index.html").dblclick();
  await expect.poll(place).toEqual(away);
  await page.reload();
  await expect(timeline.locator("[data-clip]")).not.toHaveCount(0);
  await expect.poll(place).toEqual(away);

  // Opening another project keeps this one's place for its next opening.
  await clock.click();
  await page
    .getByRole("textbox", { name: "Go to time" })
    .pressSequentially("00004500");
  await page.keyboard.press("Enter");
  await expect(clock).toHaveText("00:00:45:00");
  const other = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Other cut" },
      })
    ).json(),
  );
  await page.evaluate((id) => (location.hash = `project/${id}`), other.id);
  await expect(page.locator(".project-switcher")).toHaveText("Other cut");
  await expect
    .poll(async () => {
      const open = z
        .object({
          places: z.record(z.string(), z.object({ frame: z.number() })),
        })
        .parse(
          await (
            await request.get(
              `/api/cutroom/projects/${project.id}/timeline-open`,
            )
          ).json(),
        );
      return open.places["index.html"]?.frame;
    })
    .toBe(45 * 30);
});
