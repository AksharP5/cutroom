import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { LIBRARY_SIZE, seedLibrary } from "./library-fixture";

test.beforeAll(seedLibrary);

async function openProject(
  page: Page,
  request: APIRequestContext,
  name: string,
  duration = 4,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 640, height: 360, duration },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lanes")).toBeVisible();
  const timeline = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  return { project, timeline };
}

const libraryRows = (page: Page) =>
  page.getByRole("list", { name: "Library" }).locator(".media-row");

test("the Library tab browses, filters and adds items as clips, and Undo takes them back", async ({
  page,
  request,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const libraryRequests: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().includes("/api/cutroom/library"))
      libraryRequests.push(sent.url());
  });
  const { project, timeline } = await openProject(
    page,
    request,
    "Library panel",
  );
  // Nothing is read for the Library until its tab is opened.
  await page.waitForTimeout(500);
  expect(libraryRequests).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("before.png") });

  await page.keyboard.press("Control+6");
  const rows = libraryRows(page);
  await expect(rows).toHaveCount(LIBRARY_SIZE);
  await expect(
    page.getByRole("button", { name: "Library", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  // Ctrl+6 lands on the list's current row.
  await expect(rows.first()).toBeFocused();
  await expect(rows.first()).toHaveAttribute("title", "Lower Third, Fixture");
  await expect(rows.first().locator(".media-duration")).toHaveText("0:02");
  // A component has no length of its own.
  await expect(
    rows.filter({ hasText: "Fixture Word" }).locator(".media-duration"),
  ).toHaveCount(0);

  await page.keyboard.press("End");
  const last = rows.last();
  await expect(last).toBeFocused();
  await expect(last.locator(".media-name")).toBeInViewport();
  await expect(last.locator("img")).toBeInViewport();
  await page.keyboard.press("Home");
  await expect(rows.first()).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("browse.png") });

  const search = page.getByRole("searchbox", { name: "Search library" });
  await search.fill("lower third");
  await expect(rows).toHaveCount(1);
  await search.press("ArrowDown");
  await expect(rows.first()).toBeFocused();
  await search.fill("nothing like this");
  await expect(
    page.getByRole("status").filter({ hasText: "No matches" }),
  ).toBeVisible();
  await search.press("Escape");
  await expect(rows).toHaveCount(LIBRARY_SIZE);
  await expect(rows.first().locator("img")).toBeVisible();

  await page.getByRole("combobox", { name: "Category" }).click();
  await page.getByRole("option", { name: "Lower thirds" }).click();
  await expect(rows).toHaveCount(1);

  // Overwrite at playhead from the row's menu: one clip on the video destination.
  await rows.first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Overwrite at playhead" }).click();
  await expect
    .poll(
      async () =>
        (await timeline()).timeline.clips.filter((clip) =>
          clip.src?.endsWith("lt-fixture.html"),
        ).length,
    )
    .toBe(1);
  const placed = (await timeline()).timeline.clips.find((clip) =>
    clip.src?.endsWith("lt-fixture.html"),
  )!;
  expect(placed).toMatchObject({ start: 0, duration: 60, kind: "composition" });
  const clip = page.locator(`.tl-lanes [data-clip="${placed.id}"]`);
  await expect(clip).toBeVisible();
  await expect(clip).not.toHaveClass(/\boffline\b/);
  // The row now carries Media's rail, and In this project lists it.
  await expect(rows.first()).toHaveAttribute("data-used", "true");
  await page.getByRole("combobox", { name: "Category" }).click();
  await page.getByRole("option", { name: "In this project" }).click();
  await expect(rows).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("added.png") });

  // Demos leave Transitions for their own category, and each says so.
  await page.getByRole("combobox", { name: "Category" }).click();
  await page.getByRole("option", { name: "Transitions" }).click();
  await expect(rows).toHaveText(["Fixture Wipe0:01"]);
  await page.getByRole("combobox", { name: "Category" }).click();
  await page.getByRole("option", { name: "Demos" }).click();
  await expect(rows.first()).toContainText("Demo");

  // A drag from the row lands where the drop preview showed it.
  await page.getByRole("combobox", { name: "Category" }).click();
  await page.getByRole("option", { name: "Text effects" }).click();
  const word = rows.filter({ hasText: "Fixture Word" });
  const lanes = page.locator(".tl-lanes");
  const box = (await lanes.boundingBox())!;
  await word.dragTo(lanes, {
    targetPosition: { x: Math.round(box.width * 0.6), y: 20 },
  });
  await expect
    .poll(async () =>
      (await timeline()).timeline.clips.some((clip) =>
        clip.src?.endsWith("fx-fixture.html"),
      ),
    )
    .toBe(true);
  const dropped = (await timeline()).timeline.clips.find((clip) =>
    clip.src?.endsWith("fx-fixture.html"),
  )!;
  expect(dropped.start).toBeGreaterThan(0);
  expect(dropped.duration).toBe(90);

  // Undo takes the drop back with its files, and the rail follows.
  await lanes.click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () =>
      (await timeline()).timeline.clips.some((clip) =>
        clip.src?.endsWith("fx-fixture.html"),
      ),
    )
    .toBe(false);
  await expect(word).not.toHaveAttribute("data-used");
  expect(
    (
      await request.get(
        `/api/cutroom/projects/${project.id}/source?path=compositions/fx-fixture.html`,
      )
    ).status(),
  ).toBe(404);
  expect(errors).toEqual([]);
});

test("Place on top puts a lower third over the footage at the playhead without cutting it", async ({
  page,
  request,
}, testInfo) => {
  const { project, timeline } = await openProject(
    page,
    request,
    "Library on top",
  );
  // The new project's starter picture sits on V1 under the playhead.
  const before = (await timeline()).timeline;
  expect(
    before.clips.some((clip) => clip.track === 0 && clip.start === 0),
  ).toBe(true);

  await page.keyboard.press("Control+6");
  const rows = libraryRows(page);
  await rows.filter({ hasText: "Lower Third, Fixture" }).click({
    button: "right",
  });
  // Placing on top is the first thing the menu offers.
  await expect(page.getByRole("menuitem").nth(1)).toHaveText("Place on top");
  await page.getByRole("menuitem", { name: "Place on top" }).click();
  await expect
    .poll(async () => (await timeline()).timeline.clips.length)
    .toBe(before.clips.length + 1);
  const after = (await timeline()).timeline;
  const placed = after.clips.find((clip) =>
    clip.src?.endsWith("lt-fixture.html"),
  )!;
  expect(placed).toMatchObject({ start: 0, duration: 60 });
  expect(placed.track).toBeGreaterThan(0);
  // Nothing that was there moved, shortened or split.
  expect(after.clips.filter((clip) => clip.id !== placed.id)).toEqual(
    before.clips,
  );
  await page.screenshot({ path: testInfo.outputPath("on-top.png") });

  // It opens on its words, ready to type the name.
  const name = page
    .getByRole("region", { name: "Scene variables" })
    .getByRole("textbox", { name: "Name" });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("Maya Chen");
  // The playhead waits inside the clip, on the graphic, so the viewer shows the name as it's typed.
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:01:00",
  );
  await page.keyboard.type("Sam Rivera");
  await page.keyboard.press("Enter");
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get(
              `/api/cutroom/projects/${project.id}/variables/instance?composition=index.html&clipId=${placed.id}`,
            )
          ).json()
        ).values,
    )
    .toEqual({ "lt-name": "Sam Rivera" });

  // Undo takes the name back, then the placement in one step, its new track too.
  await page.locator(".tl-lanes").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await timeline()).timeline).toEqual(before);
});

/** Holds the add's request until `release` is called, as a first download from the registry does. */
async function slowAdd(page: Page) {
  const held = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  await page.route("**/api/cutroom/projects/*/library", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.resolve();
    await held.promise;
    await route.fallback();
  });
  return { sent: sent.promise, release: () => held.resolve() };
}

/** Starts a held Place on top from the Library row's menu. */
async function placeOnTopSlowly(page: Page) {
  const add = await slowAdd(page);
  await page.keyboard.press("Control+6");
  await libraryRows(page)
    .filter({ hasText: "Lower Third, Fixture" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Place on top" }).click();
  await add.sent;
  return add;
}

/** Waits until the page has the add's answer: the row is marked as used in the project. */
const landed = (page: Page) =>
  expect(
    libraryRows(page).filter({ hasText: "Lower Third, Fixture" }),
  ).toHaveAttribute("data-used", "true");

test("In this project keeps a clip added while the Library was opening", async ({
  page,
  request,
}) => {
  const { project } = await openProject(page, request, "Library while editing");
  const initial = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route(
    "**/projects/*/library/used",
    async (route) => {
      const response = await route.fetch();
      initial.resolve();
      await release.promise;
      await route.fulfill({ response });
      delivered.resolve();
    },
    { times: 1 },
  );
  await page.keyboard.press("Control+6");
  await initial.promise;
  try {
    const response = await request.post(
      `/api/cutroom/projects/${project.id}/library`,
      { data: { name: "lt-fixture", at: 0, track: 0 } },
    );
    expect(response.ok()).toBe(true);
    await landed(page);
  } finally {
    release.resolve();
  }
  await delivered.promise;
  await page.getByRole("combobox", { name: "Category" }).click();
  await page.getByRole("option", { name: "In this project" }).click();
  await expect(libraryRows(page)).toHaveAttribute("data-name", "lt-fixture");
});

test("an Undo pressed before a library add answers takes back that add, and an add placed after the Undo stays", async ({
  page,
  request,
}) => {
  const { timeline } = await openProject(page, request, "Library undo order");
  const placed = async () =>
    (await timeline()).timeline.clips.flatMap(({ src }) =>
      src?.startsWith("compositions/") ? [src] : [],
    );
  const add = await placeOnTopSlowly(page);
  await page.locator(".tl-lanes").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+z");
  await libraryRows(page)
    .filter({ hasText: "Fixture Wipe" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Place on top" }).click();
  add.release();
  await expect.poll(placed).toEqual(["compositions/fade-through.html"]);
  await expect(
    page.getByText("The next history action changed. Use Undo or Redo again."),
  ).toHaveCount(0);
});

test("a slow add never takes the keyboard from the owner typing in the chat", async ({
  page,
  request,
}) => {
  const { timeline } = await openProject(page, request, "Library typing");
  const clips = (await timeline()).timeline.clips.length;
  const add = await placeOnTopSlowly(page);

  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.click();
  await page.keyboard.type("make it");
  add.release();
  await expect
    .poll(async () => (await timeline()).timeline.clips.length)
    .toBe(clips + 1);
  await landed(page);
  // The clip is only placed: typing stays in the same field.
  await expect(page.locator(".tl-clip.selected")).toHaveCount(0);
  await page.keyboard.type(" shorter please");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText("make it shorter please");
  await expect(
    page.getByRole("textbox", { name: "Name", exact: true }),
  ).toHaveCount(0);
});

test("a slow add that lands during playback leaves Space to stop it", async ({
  page,
  request,
}) => {
  const { project, timeline } = await openProject(
    page,
    request,
    "Library playing",
    20,
  );
  const clips = (await timeline()).timeline.clips.length;
  const add = await placeOnTopSlowly(page);

  await page.locator(".tl-lanes").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Space");
  const playing = page.getByRole("button", {
    name: "Play",
    exact: true,
  });
  await expect(playing).toHaveAttribute("aria-pressed", "true");
  add.release();
  await expect
    .poll(async () => (await timeline()).timeline.clips.length)
    .toBe(clips + 1);
  await landed(page);
  const placed = (await timeline()).timeline.clips.find((clip) =>
    clip.src?.endsWith("lt-fixture.html"),
  )!;
  // The clip landing leaves playback running, so the next Space stops it.
  await expect(playing).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(playing).toHaveAttribute("aria-pressed", "false");
  // No field took the Space: the name is what the item shows.
  const values = await request.get(
    `/api/cutroom/projects/${project.id}/variables/instance?composition=index.html&clipId=${placed.id}`,
  );
  expect((await values.json()).values).toEqual({});
  await expect(
    page.getByRole("textbox", { name: "Name", exact: true }),
  ).toHaveCount(0);
});

test("a slow add from the source viewer leaves the owner playing the source", async ({
  page,
  request,
}) => {
  const { project, timeline } = await openProject(
    page,
    request,
    "Library source busy",
  );
  const clips = (await timeline()).timeline.clips.length;
  const add = await slowAdd(page);
  await page.keyboard.press("Control+6");
  await libraryRows(page).filter({ hasText: "Lower Third, Fixture" }).click();
  const source = page.getByRole("group", { name: "Source" });
  await expect(source.locator(".edit-source-name")).toHaveText(
    "Lower Third, Fixture",
  );
  await page.keyboard.press("Control+3");
  await page.keyboard.press("F12");
  await add.sent;
  await page.keyboard.press("Space");
  const sourcePlaying = page.getByRole("button", {
    name: "Play",
    exact: true,
  });
  await expect(sourcePlaying).toHaveAttribute("aria-pressed", "true");
  add.release();
  await expect
    .poll(async () => (await timeline()).timeline.clips.length)
    .toBe(clips + 1);
  await landed(page);
  const placed = (await timeline()).timeline.clips.find((clip) =>
    clip.src?.endsWith("lt-fixture.html"),
  )!;
  // The source stays in view and playing; the next Space press stops it, and Enter types nothing.
  await expect(source).toBeVisible();
  await expect(sourcePlaying).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await page.keyboard.press("Enter");
  await expect(sourcePlaying).toHaveAttribute("aria-pressed", "false");
  await expect(
    page.getByRole("textbox", { name: "Name", exact: true }),
  ).toHaveCount(0);
  const values = await request.get(
    `/api/cutroom/projects/${project.id}/variables/instance?composition=index.html&clipId=${placed.id}`,
  );
  expect((await values.json()).values).toEqual({});
  // The timeline's playhead stayed where the clip was placed.
  await page.keyboard.press("Control+4");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:00:00",
  );
});

test("a slow add leaves the playhead with the owner stepping the timeline", async ({
  page,
  request,
}) => {
  const { timeline } = await openProject(page, request, "Library stepping");
  const clips = (await timeline()).timeline.clips.length;
  const add = await placeOnTopSlowly(page);
  await page.locator(".tl-lanes").click({ position: { x: 5, y: 5 } });
  for (let step = 0; step < 3; step++) await page.keyboard.press("ArrowRight");
  const now = page.getByRole("button", { name: /^Current time/ });
  await expect(now).toHaveText("00:00:00:03");
  const selected = page.locator(".tl-clip.selected");
  const owners = await selected.evaluateAll((clips) =>
    clips.map((clip) => clip.getAttribute("data-clip")),
  );
  add.release();
  await expect
    .poll(async () => (await timeline()).timeline.clips.length)
    .toBe(clips + 1);
  await landed(page);
  await expect(now).toHaveText("00:00:00:03");
  await expect(
    page.getByRole("textbox", { name: "Name", exact: true }),
  ).toHaveCount(0);
  // The selection is still what the click selected.
  expect(
    await selected.evaluateAll((clips) =>
      clips.map((clip) => clip.getAttribute("data-clip")),
    ),
  ).toEqual(owners);
  // The next step still goes to the timeline.
  await page.keyboard.press("ArrowRight");
  await expect(now).toHaveText("00:00:00:04");
});

test("a slow add leaves the owner editing another clip in the inspector", async ({
  page,
  request,
}) => {
  const { timeline } = await openProject(page, request, "Library inspector");
  const before = (await timeline()).timeline.clips;
  const background = before.find(
    (clip) => clip.track === 0 && clip.start === 0,
  )!;
  await page.locator(`.tl-lanes [data-clip="${background.id}"]`).click();
  const add = await placeOnTopSlowly(page);
  const x = page
    .getByRole("complementary", { name: "Inspector" })
    .getByRole("textbox", { name: "Position X", exact: true });
  await x.click();
  await page.keyboard.type("AB");
  add.release();
  await expect
    .poll(async () => (await timeline()).timeline.clips.length)
    .toBe(before.length + 1);
  await landed(page);
  // The inspector still shows the clip being edited, and the next key lands in its field.
  await expect(page.locator(".tl-clip.selected")).toHaveAttribute(
    "data-clip",
    background.id,
  );
  await expect(x).toBeFocused();
  await page.keyboard.type("C");
  await expect(x).toHaveValue(/ABC/);
});

test("the Library shows its offline and unreachable states", async ({
  page,
  request,
}, testInfo) => {
  const saved = await (await request.get("/api/cutroom/library")).json();
  let answer: "unreachable" | "offline" = "unreachable";
  await page.route("**/api/cutroom/library", (route) =>
    answer === "unreachable"
      ? route.fulfill({
          status: 502,
          json: { error: "Can't reach the HyperFrames library." },
        })
      : route.fulfill({
          json: {
            ...saved,
            offline: true,
            savedAt: "2026-11-18T10:00:00.000Z",
            items: saved.items.map((item: { name: string }) => ({
              ...item,
              cached: item.name === "lt-fixture",
            })),
          },
        }),
  );
  await openProject(page, request, "Library offline");
  await page.getByRole("button", { name: "Library", exact: true }).click();
  await expect(
    page.getByText("Can't reach the HyperFrames library."),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("unreachable.png") });

  answer = "offline";
  await page.getByRole("button", { name: "Try again" }).click();
  const rows = libraryRows(page);
  await expect(rows).toHaveCount(LIBRARY_SIZE);
  const status = page.locator(".panel-header .library-status");
  await expect(status).toHaveText("Offline");
  await expect(status).toHaveAttribute(
    "title",
    "Showing the list saved on 18 Nov. Items you haven't opened yet can't be added.",
  );
  // Only the item whose files are saved can be added.
  await expect(rows.first()).not.toHaveAttribute("aria-disabled");
  await expect(rows.nth(1)).toHaveAttribute("aria-disabled", "true");
  await page.screenshot({ path: testInfo.outputPath("offline.png") });

  // Back online, coming back to the Library reads the list again.
  await page.unroute("**/api/cutroom/library");
  await page.getByRole("button", { name: "Media", exact: true }).click();
  await page.getByRole("button", { name: "Library", exact: true }).click();
  await expect(status).toHaveCount(0);
  await expect(rows.nth(1)).not.toHaveAttribute("aria-disabled");
});

test("jumping to the bottom as the Library opens shows the last row on the next frame", async ({
  page,
  request,
}) => {
  await openProject(page, request, "Jump down the Library");
  const result = await page
    .getByRole("button", { name: "Library", exact: true })
    .evaluate(async (button: HTMLButtonElement) => {
      button.click();
      let list: HTMLUListElement | null | undefined;
      do {
        await new Promise(requestAnimationFrame);
        list = document
          .querySelector('[aria-label="Library"] .media-row')
          ?.closest("ul");
      } while (!list);
      const height = list.scrollHeight;
      list.scrollTop = height;
      await new Promise(requestAnimationFrame);
      const { x, width, bottom } = list.getBoundingClientRect();
      const row = document
        .elementFromPoint(x + width / 2, bottom - 12)
        ?.closest(".media-row");
      return {
        height,
        item: row?.getAttribute("data-name"),
      };
    });
  const list = page.getByRole("list", { name: "Library" });
  await expect(libraryRows(page)).toHaveCount(LIBRARY_SIZE);
  expect(result.height).toBe(
    await list.evaluate((element) => element.scrollHeight),
  );
  expect(result.item).toBe(
    await libraryRows(page).last().getAttribute("data-name"),
  );
});

test("@performance the Library opens within 100 ms, loads posters for rows in view, and costs nothing closed", async ({
  page,
  request,
}, testInfo) => {
  await openProject(page, request, "Library performance");
  // The budget is for a saved list: the server has read it once, as after any earlier open.
  expect((await request.get("/api/cutroom/library")).ok()).toBe(true);
  const posters: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().includes("/library/posters/")) posters.push(sent.url());
  });
  const opened = await page.evaluate(async () => {
    const tab = [
      ...document.querySelectorAll<HTMLButtonElement>(".panel-view"),
    ].find((button) => button.textContent === "Library")!;
    const start = performance.now();
    tab.click();
    for (;;) {
      await new Promise(requestAnimationFrame);
      if (document.querySelectorAll('[aria-label="Library"] .media-row').length)
        return performance.now() - start;
    }
  });
  const rows = libraryRows(page);
  await expect(rows).toHaveCount(LIBRARY_SIZE);
  await page.waitForTimeout(500);
  const visible = await rows.evaluateAll((items) => {
    const list = items[0]!.closest("ul")!.getBoundingClientRect();
    return items.filter((item) => {
      const box = item.getBoundingClientRect();
      return box.bottom > list.top && box.top < list.bottom;
    }).length;
  });
  const firstPosters = posters.length;

  // Scrolling the whole list keeps frames under budget.
  const frames = await page.evaluate(async () => {
    const list = document.querySelector<HTMLElement>('[aria-label="Library"]')!;
    const times: number[] = [];
    let last = performance.now();
    while (list.scrollTop + list.clientHeight < list.scrollHeight) {
      list.scrollTop += 60;
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      times.push(now - last);
      last = now;
    }
    times.sort((a, b) => a - b);
    return {
      count: times.length,
      p95: times[Math.floor(times.length * 0.95)]!,
      max: times.at(-1)!,
    };
  });

  const matchingTitles = Array.from(
    { length: LIBRARY_SIZE - 3 },
    (_, index) => `Synthetic ${index + 1}`,
  ).filter((title) => title.includes("4"));
  const searchBudgetMs = 16;
  // Measure when the matching rows commit, since the next rAF can still be
  // nearly a refresh away after the search work is done.
  const searchCommitMs = await page.evaluate(
    async ({ matchingTitles, searchBudgetMs }) => {
      const panel = document.querySelector(".library-body")!;
      const input = panel.querySelector<HTMLInputElement>(
        'input[aria-label="Search library"]',
      )!;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      const { promise, resolve, reject } = Promise.withResolvers<number>();
      const readCommit = () => {
        const elapsed = performance.now() - start;
        const titles = panel.querySelectorAll(
          '[aria-label="Library"] .media-name',
        );
        return titles.length === matchingTitles.length &&
          matchingTitles.every(
            (title, index) => titles[index]!.textContent === title,
          )
          ? elapsed
          : null;
      };
      const observer = new MutationObserver(() => {
        const elapsed = readCommit();
        if (elapsed !== null) resolve(elapsed);
      });
      observer.observe(panel, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      let timer: number | undefined;
      const start = performance.now();
      try {
        setter.call(input, "synthetic 4");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        const committed = readCommit();
        if (committed !== null) return committed;
        timer = window.setTimeout(
          () =>
            reject(
              new Error(
                "The Library did not commit the expected search rows within the budget.",
              ),
            ),
          Math.max(0, searchBudgetMs - (performance.now() - start)),
        );
        return await promise;
      } finally {
        observer.disconnect();
        window.clearTimeout(timer);
      }
    },
    { matchingTitles, searchBudgetMs },
  );

  // Closed, the tab makes no requests and keeps no timers running.
  await page.getByRole("button", { name: /^Media( \d+)?$/ }).click();
  const before = posters.length;
  const quiet: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().includes("/library")) quiet.push(sent.url());
  });
  await page.waitForTimeout(2_000);

  const measured = {
    openToFirstPaintMs: Math.round(opened),
    rowsInView: visible,
    postersAfterOpen: firstPosters,
    postersAfterScroll: before,
    scroll: frames,
    searchCommitMs: Math.round(searchCommitMs * 10) / 10,
    requestsWhileClosed: quiet.length,
  };
  await testInfo.attach("library performance", {
    body: JSON.stringify(measured, null, 2),
    contentType: "application/json",
  });
  console.log(JSON.stringify(measured));
  expect(opened).toBeLessThan(100);
  expect(firstPosters).toBeLessThanOrEqual(visible + 2);
  expect(frames.p95).toBeLessThan(34);
  expect(searchCommitMs).toBeLessThan(searchBudgetMs);
  expect(quiet).toEqual([]);
});
