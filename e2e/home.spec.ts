import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

const create = async (request: APIRequestContext, data: object) =>
  ProjectSchema.parse(
    await (await request.post("/api/cutroom/projects", { data })).json(),
  );
const tile = (page: Page, name: string) =>
  page.locator(".home-project").filter({
    has: page.locator(".home-name").getByText(name, { exact: true }),
  });

test("home is the logo and two buttons until a project exists, then the projects", async ({
  page,
  request,
}) => {
  // Other specs share this server's projects; first run is the empty list.
  await page.route("**/api/cutroom/projects", (route) =>
    route.fulfill({ json: { projects: [] } }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Cutroom", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".home-project")).toHaveCount(0);

  const project = await create(request, { name: `First cut ${Date.now()}` });
  await page.unroute("**/api/cutroom/projects");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(tile(page, project.name)).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Cutroom", exact: true }),
  ).toHaveCount(0);
  // Creating and opening a folder stay one click away.
  await expect(
    page.getByRole("button", { name: "Open folder", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "New project", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "New project", exact: true }),
  ).toBeVisible();
});

test("projects are ordered by last edit, and an edit elsewhere reorders an open home", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const older = await create(request, { name: `Older ${stamp}` });
  const newer = await create(request, { name: `Newer ${stamp}` });
  await page.goto("/");
  const names = page.locator(".home-name");
  await expect(names.nth(0)).toHaveText(newer.name);
  await expect(names.nth(1)).toHaveText(older.name);

  const path = `/api/cutroom/projects/${older.id}/source`;
  const source = SourceSchema.parse(await (await request.get(path)).json());
  expect(
    (
      await request.put(path, {
        data: {
          path: "index.html",
          content: source.content.replace("Drop media in", "Drop footage in"),
          expectedVersion: source.version,
        },
      })
    ).ok(),
  ).toBe(true);
  // Coming back to the window is when home catches up.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(names.nth(0)).toHaveText(older.name);
  await expect(names.nth(1)).toHaveText(newer.name);
  await expect(tile(page, older.name).locator("time")).toHaveText("Just now");
});

test("the keyboard walks the list and opens a project", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const projects = [];
  for (const name of ["Third", "Second", "First"])
    projects.push(await create(request, { name: `${name} ${stamp}` }));
  const [third, second, first] = projects;
  await page.goto("/");
  await expect(tile(page, first!.name)).toBeFocused();
  await expect(tile(page, first!.name)).toHaveCSS("outline-style", "none");
  // The selected row is lit only once the keyboard is in the list.
  await expect(tile(page, first!.name)).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  // Header and rows share one inset, so the heading sits over the posters.
  const left = async (selector: string) =>
    (await page.locator(selector).first().boundingBox())!.x;
  expect(await left(".home-head h1")).toBe(await left(".home-well"));
  await page.keyboard.press("ArrowDown");
  await expect(tile(page, second!.name)).toBeFocused();
  await expect(tile(page, second!.name)).toHaveCSS("outline-style", "solid");
  await expect(tile(page, second!.name)).toHaveCSS(
    "background-color",
    "rgb(14, 14, 14)",
  );
  await page.keyboard.press("ArrowUp");
  await expect(tile(page, first!.name)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(tile(page, third!.name)).toBeFocused();
  // The selection stays on the row while its name is typed and after focus leaves the list.
  await page.keyboard.press("F2");
  await expect(page.locator(".home-project[data-selected]")).toHaveCount(1);
  await expect(
    page.locator(".home-project[data-selected] .home-rename"),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tile(page, third!.name)).toBeFocused();
  await page.mouse.click(5, 300);
  await expect(tile(page, third!.name)).toHaveAttribute("data-selected");
  await expect(tile(page, third!.name)).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await tile(page, third!.name).focus();
  // Only the tile last focused is a tab stop.
  await expect(page.locator('.home-project[tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#project/${third!.id}`));
  await expect(page.locator(".project-switcher")).toHaveText(third!.name);
});

test("a poster is a placeholder until its frame has rendered", async ({
  page,
  request,
}) => {
  const project = await create(request, {
    name: `Portrait ${Date.now()}`,
    width: 1080,
    height: 1920,
    duration: 94,
  });
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  await page.route("**/thumbnail/**", async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto("/");
  const portrait = tile(page, project.name);
  // Length does not wait for the picture; clip counts and column heads stay off Home.
  await expect(portrait.locator(".home-length")).toHaveText("1:34");
  await expect(page.locator(".home-columns")).toHaveCount(0);
  await expect(portrait.locator(".home-clips")).toHaveCount(0);
  await expect(portrait.locator(".home-selection")).toHaveCount(0);
  await expect(
    page
      .getByRole("button", { name: "Open folder", exact: true })
      .locator("svg"),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole("button", { name: "New project", exact: true })
      .locator("svg"),
  ).toHaveCount(0);
  await expect(portrait).toHaveAttribute("data-poster", "pending");
  await expect(portrait.locator("img")).toHaveCSS("opacity", "0");
  release();
  await expect(portrait).toHaveAttribute("data-poster", "ready");
  await expect(portrait.locator("img")).toHaveCSS("opacity", "1");
  expect(
    await portrait
      .locator("img")
      .evaluate((image: HTMLImageElement) => [
        image.naturalWidth,
        image.naturalHeight,
      ]),
  ).toEqual([1080, 1920]);
  // The frame keeps the project's shape inside the 16:9 poster.
  const [well, frame] = await Promise.all([
    portrait.locator(".home-well").boundingBox(),
    portrait.locator(".home-frame").boundingBox(),
  ]);
  expect(frame!.height).toBeCloseTo(well!.height, 0);
  expect(frame!.width / frame!.height).toBeCloseTo(9 / 16, 2);
});

test("home dates direct composition and document edits", async ({
  page,
  request,
}, info) => {
  const project = await create(request, { name: "File date evidence" });
  const html = join(project.path, "index.html");
  const document = join(project.path, "cutroom.json");
  const old = new Date(Date.now() - 3 * 86400000);
  await utimes(html, old, old);
  await utimes(document, old, old);
  await utimes(join(project.path, "assets/vendor/gsap.min.js"), old, old);
  await page.goto("/");
  const date = tile(page, project.name).locator("time");
  await page.screenshot({ path: info.outputPath("file-date.png") });
  await expect(date).toHaveText("3 d ago");
  await utimes(document, new Date(), new Date());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(date).toHaveText("Just now");
});

test("an empty project has a black poster", async ({ page, request }) => {
  const project = await create(request, { name: "Empty rushes" });
  const path = `/api/cutroom/projects/${project.id}`;
  const { revision, timeline } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const cleared = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        {
          type: "remove",
          clipIds: timeline.clips.map((clip) => clip.id),
          ripple: false,
        },
      ],
    },
  });
  expect(cleared.ok()).toBe(true);
  await page.goto("/");
  const poster = tile(page, project.name);
  await expect(poster).toHaveAttribute("data-poster", "empty");
  // Nothing to count: Length stays blank rather than reading 0:00.
  await expect(poster.locator(".home-length")).toHaveText("");
  await expect(poster.locator(".home-frame img")).toHaveCount(0);
  await expect(poster.locator(".home-frame")).toHaveCSS(
    "background-color",
    "rgb(0, 0, 0)",
  );
});

test("a project with agent work waiting says how many passes, and its folder", async ({
  page,
  request,
  baseURL,
}) => {
  const project = await create(request, { name: `Agent pass ${Date.now()}` });
  await page.goto("/");
  const row = tile(page, project.name);
  await expect(row.locator(".home-review")).toHaveCount(0);
  // Unique project names keep their folder path in the tooltip only.
  await expect(row.locator(".home-path")).toHaveCount(0);
  await expect(row).toHaveAttribute("title", project.path);
  // A second project with the exact same name reveals disambiguating paths on both rows.
  const duplicate = await create(request, { name: project.name });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const sameName = page.locator(".home-project").filter({
    has: page.locator(".home-name").getByText(project.name, { exact: true }),
  });
  await expect(sameName).toHaveCount(2);
  await expect(
    page.locator(`.home-project[data-project="${project.id}"] .home-path`),
  ).toHaveText(project.path.replace(/^\/home\/[^/]+/, "~"));
  await expect(
    page.locator(`.home-project[data-project="${duplicate.id}"] .home-path`),
  ).toHaveText(duplicate.path.replace(/^\/home\/[^/]+/, "~"));
  const targetRow = page.locator(`.home-project[data-project="${project.id}"]`);
  const path = `/api/cutroom/projects/${project.id}`;
  const { revision, timeline } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const client = new Client({ name: "home-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: revision,
        label: "Fade the cards",
        commands: timeline.clips.map((clip) => ({
          type: "setClip",
          clipId: clip.id,
          opacity: 0.5,
        })),
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  } finally {
    await client.close();
  }
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(targetRow.locator(".home-review")).toHaveText("1 to review");

  // Keyboard Tab onto the active project row shows the shared 2px paper focus-visible ring.
  await page.getByRole("button", { name: "New project", exact: true }).focus();
  await page.keyboard.press("Tab");
  const activeRow = page.locator(".home-project[data-selected]");
  await expect(activeRow).toBeFocused();
  await expect(activeRow).toHaveCSS("outline-width", "2px");
  await expect(activeRow).toHaveCSS("outline-color", "rgb(237, 237, 237)");

  // The poster ring is drawn inside the clipped frame bounds so 16:9 posters never clip it.
  const ringShadow = await targetRow
    .locator(".home-frame")
    .evaluate((el) => getComputedStyle(el, "::after").boxShadow);
  expect(ringShadow).toContain("inset");

  // At narrow widths (<= 720px), rows with and without pending reviews align posters identically.
  await page.setViewportSize({ width: 700, height: 900 });
  const duplicateRow = page.locator(
    `.home-project[data-project="${duplicate.id}"]`,
  );
  await expect(targetRow.locator(".home-review")).toBeHidden();
  await expect(duplicateRow.locator(".home-review-empty")).toBeHidden();
  const [withReviewOffset, withoutReviewOffset] = await Promise.all([
    targetRow.evaluate(
      (row) =>
        row.querySelector(".home-well")!.getBoundingClientRect().top -
        row.getBoundingClientRect().top,
    ),
    duplicateRow.evaluate(
      (row) =>
        row.querySelector(".home-well")!.getBoundingClientRect().top -
        row.getBoundingClientRect().top,
    ),
  ]);
  expect(Math.abs(withReviewOffset - withoutReviewOffset)).toBeLessThan(0.5);
});
