import { mkdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";
import type { APIRequestContext, Page } from "@playwright/test";
import {
  DuplicateJobSchema,
  ProjectSchema,
  SourceSchema,
} from "../src/shared/project";
import { posterUrl } from "../src/client/home";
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

test("the keyboard walks the grid and opens a project", async ({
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
  // Its poster's edge is lit only once the keyboard is in the grid.
  const edge = (name: string) =>
    tile(page, name)
      .locator(".home-well")
      .evaluate((well) => getComputedStyle(well, "::after").boxShadow);
  const resting = await edge(second!.name);
  expect(await edge(first!.name)).toBe(resting);
  // Header and grid share one inset, so the heading sits over the posters.
  const left = async (selector: string) =>
    (await page.locator(selector).first().boundingBox())!.x;
  expect(await left(".home-head h1")).toBe(await left(".home-well"));
  await page.keyboard.press("ArrowRight");
  await expect(tile(page, second!.name)).toBeFocused();
  await expect(tile(page, second!.name)).toHaveCSS("outline-style", "solid");
  await expect.poll(() => edge(second!.name)).not.toBe(resting);
  await page.keyboard.press("ArrowLeft");
  await expect(tile(page, first!.name)).toBeFocused();
  // Two columns put the third project under the first.
  await page.setViewportSize({ width: 700, height: 900 });
  await page.keyboard.press("ArrowDown");
  await expect(tile(page, third!.name)).toBeFocused();
  // The selection stays on the project while its name is typed and after focus leaves the list.
  await page.keyboard.press("F2");
  await expect(page.locator(".home-project[data-selected]")).toHaveCount(1);
  await expect(
    page.locator(".home-project[data-selected] .home-rename"),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tile(page, third!.name)).toBeFocused();
  await page.mouse.click(5, 300);
  await expect(tile(page, third!.name)).toHaveAttribute("data-selected");
  await expect.poll(() => edge(third!.name)).toBe(resting);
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

test("a slow poster leaves room for another window and saved pictures", async ({
  context,
  page,
  request,
}) => {
  const saved = await create(request, { name: "Saved take", duration: 3 });
  const picture = await request.get(posterUrl(saved, { duration: 3 }));
  expect(picture.ok()).toBe(true);
  const projects = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      create(request, { name: `New take ${i}`, width: 320, height: 240 }),
    ),
  );

  await context.route("**/api/cutroom/projects", (route) =>
    route.fulfill({ json: { projects: [...projects, saved] } }),
  );
  const release = Promise.withResolvers<void>();
  let rendering = 0;
  await context.route("**/thumbnail/index.html?**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("cached") || url.pathname.includes(saved.id)) {
      await route.continue();
      return;
    }
    rendering++;
    await release.promise;
    await route.fulfill({ response: picture });
  });
  const second = await context.newPage();
  try {
    await Promise.all([page.goto("/"), second.goto("/")]);
    for (const home of [page, second]) {
      await expect(tile(home, saved.name)).toHaveAttribute(
        "data-poster",
        "ready",
      );
    }
    // The renderer can only draw one new picture. Queuing the rest over HTTP
    // would occupy every connection the editor could use to stop an export.
    await expect.poll(() => rendering).toBe(1);
    release.resolve();
    for (const home of [page, second]) {
      await expect(
        home.locator(`.home-project[data-project="${projects[0]!.id}"]`),
      ).toHaveAttribute("data-poster", "ready");
    }
  } finally {
    release.resolve();
    await second.close();
  }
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

/** Adds a comment to the project's page, which makes it the one edited last. */
async function touch(request: APIRequestContext, id: string) {
  const path = `/api/cutroom/projects/${id}/source`;
  const source = SourceSchema.parse(await (await request.get(path)).json());
  const saved = await request.put(path, {
    data: {
      path: "index.html",
      content: source.content.replace("</main>", "<!-- edited --></main>"),
      expectedVersion: source.version,
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
}

test("another window can add and rename projects without taking focus from Home", async ({
  page,
  context,
  request,
}) => {
  const stamp = Date.now();
  const project = await create(request, { name: `Interview ${stamp}` });
  const editor = await context.newPage();
  let libraryReads = 0;
  editor.on("request", (request) => {
    if (
      new URL(request.url()).pathname === "/api/cutroom/projects" &&
      request.method() === "GET"
    )
      libraryReads++;
  });
  try {
    await editor.goto(`/#project/${project.id}`);
    await expect(editor.locator(".project-switcher")).toHaveText(project.name);
    // A direct link must not open every other project's files to sort Home.
    expect(libraryReads).toBe(0);
    await page.goto("/");
    await expect(tile(page, project.name)).toBeFocused();
    await page.keyboard.press("F2");
    const field = page.getByRole("textbox", { name: "Project name" });
    await expect(field).toBeFocused();
    const added = await create(request, { name: `Trailer ${stamp}` });
    const name = `Interview selects ${stamp}`;
    const renamed = await request.patch(`/api/cutroom/projects/${project.id}`, {
      data: { name },
    });
    expect(renamed.ok()).toBe(true);
    await expect(tile(page, added.name)).toBeVisible();
    await expect(field).toBeFocused();
    await expect(editor.locator(".project-switcher")).toHaveText(name);
    await expect(editor).toHaveTitle(`${name} · Cutroom`);
    const removed = await request.delete(`/api/cutroom/projects/${added.id}`);
    expect(removed.ok()).toBe(true);
    await expect(tile(page, added.name)).toHaveCount(0);
    // Leaving the original text untouched must not undo the other window's rename.
    await field.press("Enter");
    await expect(tile(page, name)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(project.id));
  } finally {
    await editor.close();
  }
});

test("a click opens the project pressed, though coming back to the window sorts the list again", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const edited = await create(request, { name: `Edited by an agent ${stamp}` });
  const wanted = await create(request, { name: `Wanted ${stamp}` });
  await page.goto("/");
  const names = page.locator(".home-name");
  await expect(names.first()).toHaveText(wanted.name);
  await touch(request, edited.id);

  await tile(page, wanted.name).hover();
  await page.mouse.down();
  const sorted = page.waitForResponse("**/api/cutroom/projects");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await (await sorted).finished();
  await page.waitForTimeout(100);
  await expect(names.first()).toHaveText(wanted.name);
  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(wanted.id));
});

test("a new project opens while Home is still checking the other folders", async ({
  page,
  request,
}) => {
  const first = await create(request, { name: `Episode ${Date.now()}` });
  await page.goto("/");
  await expect(tile(page, first.name)).toBeVisible();

  // This scan started before the new project existed.
  const list = "**/api/cutroom/projects";
  const release = Promise.withResolvers<void>();
  await page.route(list, async (route) => {
    if (route.request().method() === "POST") return route.continue();
    await release.promise;
    await route.fulfill({ json: { projects: [first] } });
  });
  try {
    const scanning = page.waitForRequest(list);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await scanning;
    await page
      .getByRole("button", { name: "New project", exact: true })
      .click();
    await page.getByLabel("Project name").fill(first.name);
    const created = page.waitForResponse(list);
    await page.getByRole("button", { name: "Create project" }).click();
    const second = ProjectSchema.parse(await (await created).json());
    expect(second.id).not.toBe(first.id);
    await expect(page.locator(".project-switcher")).toHaveAttribute(
      "title",
      second.path,
    );
    const scanned = page.waitForResponse(list);
    release.resolve();
    await (await scanned).finished();
    await expect(page).toHaveURL(new RegExp(second.id));
  } finally {
    release.resolve();
    await page.unroute(list);
  }
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await expect(tile(page, first.name)).toHaveCount(2);
});

test("Home opens with the project just edited already first", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const edited = await create(request, { name: `Just edited ${stamp}` });
  const other = await create(request, { name: `Made later ${stamp}` });
  await page.goto("/");
  await expect(tile(page, edited.name)).toBeVisible();
  // The window is clicked straight onto a tile, so a read of the list is out as the project opens.
  const answer = Promise.withResolvers<void>();
  await page.route("**/api/cutroom/projects", async (route) => {
    await answer.promise;
    await route.continue();
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await tile(page, edited.name).click();
  await expect(page.locator("iframe[data-live]")).toHaveCount(1);
  const late = page.waitForResponse("**/api/cutroom/projects");
  answer.resolve();
  await (await late).finished();
  await page.unroute("**/api/cutroom/projects");
  await touch(request, edited.id);

  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const path = "**/api/cutroom/projects";
  let reads = 0;
  await page.route(path, async (route) => {
    reads++;
    await (reads === 1 ? first.promise : release.promise);
    await route.continue();
  });
  const initial = page.waitForRequest(path);
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await initial;
  await expect(page.locator(".edit-stage")).toHaveCount(0);
  // Focus starts a second scan. Finishing the first one cannot reveal the old order.
  const next = page.waitForRequest(path);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await next;
  const stale = page.waitForResponse(path);
  first.resolve();
  await (await stale).finished();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(tile(page, other.name)).toHaveCount(0);
  release.resolve();
  const names = page.locator(".home-name");
  await expect(names.nth(0)).toHaveText(edited.name);
  await expect(names.nth(1)).toHaveText(other.name);
  await expect(tile(page, edited.name)).toBeFocused();
});

test("an empty project has a mark in place of a poster", async ({
  page,
  request,
}) => {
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
  await expect(poster.locator(".home-blank")).toBeVisible();
});

test("matching project names show their folders and keep keyboard focus visible", async ({
  page,
  request,
}) => {
  const project = await create(request, { name: `Agent pass ${Date.now()}` });
  await page.goto("/");
  const row = tile(page, project.name);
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
  for (const item of [project, duplicate]) {
    const entry = page.locator(`.home-project[data-project="${item.id}"]`);
    await expect(entry.locator(".home-path")).toHaveText(item.id.slice(0, 8));
    await expect(entry).toHaveAttribute("title", item.path);
  }
  const targetRow = page.locator(`.home-project[data-project="${project.id}"]`);
  // Keyboard Tab onto the active project row shows the shared 2px paper focus-visible ring.
  await page.getByRole("button", { name: "New project", exact: true }).focus();
  await page.keyboard.press("Tab");
  const activeRow = page.locator(".home-project[data-selected]");
  await expect(activeRow).toBeFocused();
  await expect(activeRow).toHaveCSS("outline-width", "2px");
  await expect(activeRow).toHaveCSS("outline-color", "rgb(237, 237, 237)");

  // The poster ring is drawn inside the clipped frame bounds so 16:9 posters never clip it.
  const ringShadow = await targetRow
    .locator(".home-well")
    .evaluate((el) => getComputedStyle(el, "::after").boxShadow);
  expect(ringShadow).toContain("inset");
});

test("a second cut with the same name distinguishes both open editors until a rename", async ({
  page,
  request,
}) => {
  const root = await create(request, { name: "Regional cuts" });
  const name = `Cut ${Date.now()}`;
  const open = async (city: string) => {
    const path = join(root.path, "Local interviews", city, name);
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, "index.html"),
      '<main data-composition-id="main" data-duration="3"></main>',
    );
    const result = await request.post("/api/cutroom/projects/import", {
      data: { path },
    });
    return ProjectSchema.parse(await result.json());
  };
  const first = await open("Berlin");
  await page.goto(`/#project/${first.id}`);
  await expect(page).toHaveTitle(`${name} · Cutroom`);
  const second = await open("Manchester");
  const editor = await page.context().newPage();
  try {
    await editor.setViewportSize({ width: 820, height: 660 });
    await editor.goto(`/#project/${second.id}`);
    await expect(page).toHaveTitle(`${name} · Berlin · Cutroom`);
    await expect(editor).toHaveTitle(`${name} · Manchester · Cutroom`);
    const folder = editor.locator(".project-folder");
    await expect(folder).toHaveText("Manchester");
    await expect(editor.locator(".project-switcher")).toHaveAttribute(
      "title",
      second.path,
    );
    expect(await folder.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
      0,
    );
    const renamed = await request.patch(`/api/cutroom/projects/${second.id}`, {
      data: { name: `${name} trailer` },
    });
    expect(renamed.ok()).toBe(true);
    await expect(page).toHaveTitle(`${name} · Cutroom`);
    await expect(editor).toHaveTitle(`${name} trailer · Cutroom`);
    await expect(folder).toHaveCount(0);
  } finally {
    await editor.close();
  }
});

test("a project whose folder could not be read recovers when Home is looked at again", async ({
  page,
  request,
}) => {
  const project = await create(request, { name: `Back again ${Date.now()}` });
  const away = `${project.path}-away`;
  await rename(project.path, away);
  await page.goto("/");
  const card = page.locator(`.home-project[data-project="${project.id}"]`);
  await expect(card).toHaveAttribute("data-poster", "missing");
  await expect(card).toContainText("The project folder was not found.");
  await rename(away, project.path);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(card).toHaveAttribute("data-poster", "ready");

  // The list can be read while a card's own details are not.
  await page.route("**/summary", (route) =>
    route.fulfill({ status: 500, json: { error: "Too many open files" } }),
  );
  await page.reload();
  await expect(card).toContainText("Too many open files");
  await page.unroute("**/summary");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(card).toHaveAttribute("data-poster", "ready");
});

test("opening a dialog cancels a slow check of a project on Home", async ({
  page,
  request,
}) => {
  const project = await create(request, { name: `Drive ${Date.now()}` });
  const path = `**/api/cutroom/projects/${project.id}`;
  await page.route(`${path}/summary`, (route) =>
    route.fulfill({ status: 500, json: { error: "Drive busy" } }),
  );
  await page.goto("/");
  const card = tile(page, project.name);
  await expect(card).toHaveAttribute("data-poster", "missing");

  const release = Promise.withResolvers<void>();
  await page.route(path, async (route) => {
    await release.promise;
    await route.continue();
  });
  try {
    const checking = page.waitForRequest(path);
    await card.click();
    await checking;
    await page
      .getByRole("button", { name: "New project", exact: true })
      .click();
    const name = page.getByLabel("Project name");
    await name.fill("Next edit");
    const checked = page.waitForResponse(path);
    release.resolve();
    await (await checked).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(name).toHaveValue("Next edit");
    await expect(page).toHaveURL(/\/$/);

    const added = await create(request, { name: `Next ${Date.now()}` });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(tile(page, added.name)).toBeVisible();
  } finally {
    release.resolve();
  }
});

test("Go reads a folder again once its drive is connected", async ({
  page,
  request,
}) => {
  const project = await create(request, { name: `Drive ${Date.now()}` });
  const drive = `${project.path}-drive`;
  const listing = Promise.withResolvers<void>();
  await page.route(
    "**/api/cutroom/browse?**",
    async (route) => {
      await listing.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder", exact: true }).click();
  const field = page.getByLabel("Folder path", { exact: true });
  const dialog = page.getByRole("dialog");
  const open = dialog.getByRole("button", { name: "Open this folder" });
  await expect(field).toBeFocused();
  await field.fill(drive);
  listing.resolve();
  await expect(dialog.locator(".file-list")).toHaveAttribute(
    "aria-busy",
    "false",
  );
  await expect(field).toHaveValue(drive);
  await expect(open).toBeDisabled();
  await field.press("Enter");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await rename(project.path, drive);
  await dialog.getByRole("button", { name: "Go", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(open).toBeEnabled();
});

test("canceling a slow folder open keeps the editor on Home", async ({
  page,
  request,
}) => {
  const project = await create(request, { name: `Open ${Date.now()}` });
  const release = Promise.withResolvers<void>();
  await page.route("**/api/cutroom/projects/import", async (route) => {
    await release.promise;
    await route.continue();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder", exact: true }).click();
  const folder = page.getByLabel("Folder path", { exact: true });
  await folder.fill(project.path);
  await folder.press("Enter");
  const dialog = page.getByRole("dialog");
  const open = dialog.getByRole("button", { name: "Open this folder" });
  await open.click();
  await expect(open).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  const finished = page.waitForResponse("**/api/cutroom/projects/import");
  release.resolve();
  expect((await finished).ok()).toBe(true);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(tile(page, project.name)).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
});

test("a copy's progress goes on after a request that failed, on one tile", async ({
  page,
  request,
}) => {
  const project = await create(request, { name: `Copied ${Date.now()}` });
  const started = DuplicateJobSchema.parse(
    await (
      await request.post(`/api/cutroom/projects/${project.id}/duplicate`)
    ).json(),
  );
  const copy = (name: string, progress: number) => ({
    ...started,
    id: name,
    name,
    state: { status: "running", progress },
  });
  let jobs = [copy("First copy", 0.2)];
  let answers = 0;
  await page.route("**/api/cutroom/duplicates", (route) =>
    ++answers === 3
      ? route.fulfill({ status: 500, json: { error: "Restarting" } })
      : route.fulfill({ json: { jobs } }),
  );
  await page.goto("/");
  const copies = page.locator(".home-duplicate");
  await expect.poll(() => answers).toBeGreaterThanOrEqual(3);
  jobs = [copy("First copy", 0.7)];
  await expect(copies).toContainText("Copying 70%");

  // The list names the second copy before the request that started it answers.
  await page.route("**/projects/*/duplicate", async (route) => {
    jobs = [copy("First copy", 0.7), copy("Second copy", 0.1)];
    await expect(copies).toHaveCount(2);
    // The list stays as it is, so a second tile would stay too.
    await page.route("**/api/cutroom/duplicates", () => {});
    await route.fulfill({ json: copy("Second copy", 0.1) });
  });
  await tile(page, project.name).click({ button: "right" });
  const answered = page.waitForResponse("**/projects/*/duplicate");
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await answered;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(copies).toHaveCount(2);
});

test("a project whose folder moved asks where it went, and one that is gone comes off the list", async ({
  page,
  request,
}) => {
  const project = await create(request, { name: `Moved ${Date.now()}` });
  const other = await create(request, { name: `Other ${Date.now()}` });
  const away = `${project.path}-away`;
  await rename(project.path, away);
  await page.goto("/");
  await tile(page, project.name).click();
  const question = page.getByRole("dialog", {
    name: `Where did ${project.name} go?`,
  });
  // Closing the question leaves the rest of Home working.
  await expect(question).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  await page.getByLabel("Project name").fill(`Next ${Date.now()}`);
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page).toHaveURL(/#project\//);
  await page.goto("/");
  await tile(page, project.name).click();

  await question.getByRole("button", { name: "Choose folder" }).click();
  const picker = page.getByRole("dialog", {
    name: `Choose the ${project.name} folder`,
  });
  const field = picker.getByLabel("Folder path", { exact: true });
  const open = picker.getByRole("button", { name: "Open this folder" });
  await field.fill(other.path);
  await field.press("Enter");
  await open.click();
  await expect(picker.getByRole("alert")).toContainText(other.name);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(other.path);
  await field.fill(away);
  await expect(picker.getByRole("alert")).toHaveCount(0);
  await field.press("Enter");
  await open.click();
  await expect(page).toHaveURL(new RegExp(project.id));
  await expect(question).toHaveCount(0);
  await expect(page.locator(".project-switcher")).toContainText(project.name);

  // A link to a project whose folder was deleted leads to the same question.
  // Cutroom may still be saving files there, as it may when a file manager deletes a folder.
  await rm(away, { recursive: true, maxRetries: 5 });
  await page.goto("/");
  await page.goto(`/#project/${project.id}`);
  await question.getByRole("button", { name: "Remove from list" }).click();
  await expect(page.locator(".toast-slot")).toContainText(
    "No files were deleted.",
  );
  await expect(tile(page, project.name)).toHaveCount(0);
  await expect(tile(page, other.name)).toBeVisible();
});

test("a project open in the editor asks where its folder went as soon as it moves", async ({
  page,
  request,
}, testInfo) => {
  const shelf = testInfo.outputPath(`shelf-${Date.now()}`);
  const folder = join(shelf, "project");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "index.html"),
    '<!doctype html><html><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="3"></main></body></html>',
  );
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects/import", {
        data: { path: folder, name: `Open ${Date.now()}` },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const question = page.getByRole("dialog", {
    name: `Where did ${project.name} go?`,
  });
  const choose = async (path: string) => {
    await question.getByRole("button", { name: "Choose folder" }).click();
    const open = page.getByRole("button", { name: "Open this folder" });
    await expect(open).toBeEnabled();
    await page.getByLabel("Folder path", { exact: true }).fill(path);
    await page.getByLabel("Folder path", { exact: true }).press("Enter");
    await open.click();
    await waitForPreview(page);
    await expect(page).toHaveURL(new RegExp(project.id));
  };

  await rename(folder, `${folder}-away`);
  await expect(question).toBeVisible({ timeout: 5000 });
  await choose(`${folder}-away`);

  // The move of a folder above it is seen when the window is looked at again.
  await rename(shelf, `${shelf}-away`);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(question).toBeVisible({ timeout: 5000 });
  await choose(join(`${shelf}-away`, "project-away"));
});
