import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";
import type { Page } from "@playwright/test";
import {
  MediaListSchema,
  ProjectSchema,
  SourceSchema,
} from "../src/shared/project";

async function localAgent(page: Page) {
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available: true,
        skills: [],
        models: [],
        mcpServers: [],
      },
    }),
  );
}

test("a saved review note opens its own composition and frame", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Review navigation" },
      })
    ).json(),
  );
  const source = SourceSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/source`)
    ).json(),
  );
  await writeFile(
    join(project.path, "second.html"),
    source.content
      .replaceAll("Review navigation", "Second composition")
      .replaceAll('data-duration="12"', 'data-duration="80"'),
  );
  const saved = await request.post(
    `/api/cutroom/projects/${project.id}/annotations`,
    {
      data: {
        kind: "comment",
        body: "Change the second composition here",
        compositionPath: "second.html",
        time: 63.2,
      },
    },
  );
  expect(saved.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const frame = page.frameLocator("iframe[data-live]");
  await expect(frame.locator("#headline")).toHaveText("Review navigation");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.locator(".review-row .note-seek").click();
  await expect(frame.locator("#headline")).toHaveText("Second composition");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:01:03:06",
  );
});

test("a canceled project creation cannot reopen itself or erase a later dialog", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const first = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Existing first" },
      })
    ).json(),
  );
  const second = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Existing second ${crypto.randomUUID()}` },
      })
    ).json(),
  );
  let entered = () => {};
  let release = () => {};
  const pending = new Promise<void>((done) => {
    entered = done;
  });
  const released = new Promise<void>((done) => {
    release = done;
  });
  await page.route("**/api/cutroom/projects", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    entered();
    await released;
    await route.fulfill({ response });
  });
  try {
    await page.goto(`/#project/${first.id}`);
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page
      .getByRole("button", { name: "New project", exact: true })
      .click();
    await page
      .getByLabel("Project name", { exact: true })
      .fill("Canceled creation");
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await pending;
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page
      .getByRole("button")
      .filter({ has: page.getByText(second.name, { exact: true }) })
      .click();
    await expect(
      page.getByRole("button", { name: second.name, exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page
      .getByRole("button", { name: "New project", exact: true })
      .click();
    await page
      .getByLabel("Project name", { exact: true })
      .fill("Keep this new draft");
    const created = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/cutroom/projects" &&
        response.request().method() === "POST",
    );
    release();
    await (await created).finished();
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    await expect(
      page.getByRole("dialog", { name: "New project", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Project name", { exact: true })).toHaveValue(
      "Keep this new draft",
    );
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Projects", exact: true }),
    ).toBeVisible();
    expect(page.url()).not.toContain("#project/");
  } finally {
    release();
  }
});

test("folder navigation cannot attach a file from the previous listing", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Browse navigation" },
      })
    ).json(),
  );
  let entered = () => {};
  let release = () => {};
  const pending = new Promise<void>((done) => {
    entered = done;
  });
  const released = new Promise<void>((done) => {
    release = done;
  });
  await page.route("**/api/cutroom/browse?**", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "/fixture/missing")
      return route.fulfill({
        status: 404,
        json: { error: "Missing test folder" },
      });
    if (path === "/fixture/next") {
      entered();
      await released;
      return route.fulfill({
        json: {
          path: "/fixture/next",
          parent: "/fixture",
          entries: [
            {
              name: "fresh.txt",
              path: "/fixture/next/fresh.txt",
              directory: false,
              size: 10,
            },
          ],
        },
      });
    }
    return route.fulfill({
      json: {
        path: "/fixture",
        parent: "/",
        entries: [
          {
            name: "old.txt",
            path: "/fixture/old.txt",
            directory: false,
            size: 10,
          },
          { name: "next", path: "/fixture/next", directory: true, size: 0 },
        ],
      },
    });
  });
  try {
    await page.goto(`/#project/${project.id}`);
    await page
      .getByRole("button", { name: "Attach a file", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "old.txt 0 KB", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "next", exact: true }).click();
    await pending;
    await expect(
      page.getByRole("button", { name: "old.txt 0 KB", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Attach file", exact: true }),
    ).toBeDisabled();
    release();
    await expect(
      page.getByRole("button", { name: "fresh.txt 0 KB", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Attach file", exact: true }),
    ).toBeDisabled();
    await page
      .getByRole("button", { name: "fresh.txt 0 KB", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Attach file", exact: true }),
    ).toBeEnabled();
    await page
      .getByLabel("Folder path", { exact: true })
      .fill("/fixture/missing");
    await expect(
      page.getByRole("button", { name: "Attach file", exact: true }),
    ).toBeDisabled();
    await page.getByLabel("Folder path", { exact: true }).press("Enter");
    await expect(
      page.getByText("Missing test folder", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".file-row")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Attach file", exact: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Attach a file", exact: true }),
    ).toBeFocused();
  } finally {
    release();
  }
});

test("the file picker follows the keyboard and keeps one Tab stop in a long folder", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Shot list" },
      })
    ).json(),
  );
  const folder = join(project.path, "Notes");
  await mkdir(folder);
  await Promise.all(
    Array.from({ length: 80 }, (_, i) =>
      writeFile(join(folder, `Shot ${i + 1}.txt`), "Notes"),
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await page
    .getByRole("button", { name: "Attach a file", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  const path = dialog.getByLabel("Folder path", { exact: true });
  await path.fill(folder);
  await path.press("Enter");
  const first = dialog.getByRole("button", { name: /^Shot 1\.txt/ });
  const last = dialog.getByRole("button", { name: /^Shot 80\.txt/ });
  const attach = dialog.getByRole("button", {
    name: "Attach file",
    exact: true,
  });
  await expect(first).toBeVisible();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();

  // A wheel scroll can leave focus on a file the user can no longer see.
  await first.hover();
  await expect(last).not.toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(last).toBeInViewport();
  await expect(attach).toBeDisabled();

  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(attach).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("button", { name: "Remove Shot 79.txt" }),
  ).toBeVisible();
});

test("Footage keeps a file's script selected through a cut and restore", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Anonymous script restoration" },
      })
    ).json(),
  );
  const source = SourceSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/source`)
    ).json(),
  );
  await mkdir(join(project.path, "assets"), { recursive: true });
  const secondMedia = join(project.path, "assets/second.wav");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=16000:cl=mono",
    "-t",
    "2",
    "-y",
    secondMedia,
  ]);
  await writeFile(
    join(project.path, "assets/first.wav"),
    await readFile(secondMedia),
  );
  const content = source.content.replace(
    "</main>",
    '<audio class="clip" src="assets/first.wav" data-start="0" data-duration="2" data-track-index="3" muted></audio><audio class="clip" src="assets/second.wav" data-start="2" data-duration="2" data-track-index="3" muted></audio></main>',
  );
  expect(
    (
      await request.put(`/api/cutroom/projects/${project.id}/source`, {
        data: { path: "index.html", expectedVersion: source.version, content },
      })
    ).ok(),
  ).toBe(true);
  const media = MediaListSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/media`)
    ).json(),
  );
  const second = media.media.find(
    (clip) => clip.mediaPath === "assets/second.wav",
  );
  if (!second) throw new Error("The second test clip is missing.");
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const footage = page.getByLabel("Footage", { exact: true });
  await footage.click();
  await page.getByRole("option", { name: second.label, exact: true }).click();
  await page.locator('.script-panel input[type="file"]').setInputFiles({
    name: "transcript.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify([
        { id: "keep", text: "keep", start: 0, end: 0.6 },
        { id: "room", text: "room", start: 0.6, end: 1.2 },
        { id: "more", text: "more", start: 1.2, end: 2 },
      ]),
    ),
  });
  await expect(
    page.getByRole("button", { name: "keep", exact: true }),
  ).toBeVisible();
  // Footage names the file, so the picker stays on it however the cut splits its clips.
  const file = `${second.sourceFile}:${second.mediaPath}`;
  await expect(footage).toHaveAttribute("value", file);
  const uses = async () =>
    MediaListSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/media`)
      ).json(),
    )
      .media.filter((clip) => clip.mediaPath === second.mediaPath)
      .map((clip) => clip.uses);
  // Cutting "room" leaves two clips of the file, listed once.
  await page
    .getByRole("button", { name: "room", exact: true })
    .click({ modifiers: ["Shift"] });
  await expect(page.locator(".word-cut")).toHaveCount(1);
  await expect(footage).toHaveAttribute("value", file);
  expect(await uses()).toEqual([2]);
  await page
    .getByRole("button", { name: "room", exact: true })
    .click({ modifiers: ["Shift"] });
  await expect(page.locator(".word-cut")).toHaveCount(0);
  await expect(footage).toHaveAttribute("value", file);
  // The starter composition's styles keep Join Clips from joining the pieces; still one entry.
  expect(await uses()).toEqual([2]);
});

test("a project an agent creates after the page loads opens without a reload", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const create = async (name: string) =>
    ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: `${name} ${crypto.randomUUID()}` },
        })
      ).json(),
    );
  const open = await create("Open before");
  await page.goto(`/#project/${open.id}`);
  await expect(
    page.getByRole("button", { name: open.name, exact: true }),
  ).toBeVisible();

  const linked = await create("Agent link");
  await page.evaluate((id) => {
    window.location.hash = `project/${id}`;
  }, linked.id);
  await expect(
    page.getByRole("button", { name: linked.name, exact: true }),
  ).toBeVisible();

  const picked = await create("Agent pick");
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page
    .getByRole("button")
    .filter({ has: page.getByText(picked.name, { exact: true }) })
    .click();
  await expect(
    page.getByRole("button", { name: picked.name, exact: true }),
  ).toBeVisible();
});

test("the logo opens Home, saving the text being typed and stopping playback", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const create = async (name: string) =>
    ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", { data: { name } })
      ).json(),
    );
  const project = await create("Leaving by the logo");
  // Newer than the project being left, so Home lists it first until an edit is saved.
  await create("Made afterwards");
  const saved = () => readFile(join(project.path, "index.html"), "utf8");
  const logo = page.getByRole("button", { name: "Projects", exact: true });
  const home = page.getByRole("heading", { name: "Projects", exact: true });
  const tile = page.locator(`.home-project[data-project="${project.id}"]`);
  const play = page.getByRole("button", { name: "Play", exact: true });
  const now = page.getByRole("button", { name: /^Current time/ });
  const type = async (text: string) => {
    await page.locator('[data-clip="headline"]').click();
    await page.getByLabel("Text", { exact: true }).fill(text);
  };
  await page.goto("/");
  await tile.click();
  await expect(page.locator("iframe[data-live]")).toHaveCount(1);

  await type("Typed before the logo");
  await logo.click();
  await expect(home).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveTitle("Cutroom");
  await expect.poll(saved).toContain("Typed before the logo");
  // The project just left has the selection, wherever the refreshed list puts it.
  await expect(tile).toBeFocused();
  await expect(tile).toHaveAttribute("data-poster", "ready");
  await page.reload();
  await expect(tile).toBeVisible();

  await page.goBack();
  await expect(page).toHaveTitle(`${project.name} · Cutroom`);
  await expect(page.locator("iframe[data-live]")).toHaveCount(1);
  await type("Typed before Forward");
  await page.goForward();
  await expect(home).toBeVisible();
  await expect.poll(saved).toContain("Typed before Forward");

  await tile.click();
  await expect(page.locator("iframe[data-live]")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await play.click();
  await expect(now).not.toHaveText("00:00:00:00");
  await logo.click();
  await expect(home).toBeVisible();
  await expect(page.locator("iframe, video, audio")).toHaveCount(0);
  await tile.click();
  await expect(page.locator("iframe[data-live]")).toHaveCount(1);
  await expect(now).not.toHaveText("00:00:00:00");
  await expect(play).toHaveAttribute("aria-pressed", "false");
});

test("a project reopened while its playhead is still saving opens where it was left", async ({
  page,
  request,
}) => {
  await localAgent(page);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Straight back" },
      })
    ).json(),
  );
  const tile = page.locator(`.home-project[data-project="${project.id}"]`);
  const now = page.getByRole("button", { name: /^Current time/ });
  const ready = page.locator(".edit-stage[data-preview-ready]");
  await page.goto("/");
  const projects = page.getByRole("button", { name: "Projects", exact: true });
  await tile.click();
  await expect(ready).toBeVisible();
  const saved = page.waitForResponse("**/timeline-place?*");
  await projects.click();
  await saved;
  await tile.click();
  await expect(ready).toBeVisible();
  await seekFrame(page, 20);

  const reopened = Promise.withResolvers<void>();
  await page.route("**/timeline-place?*", async (route) => {
    await reopened.promise;
    await route.continue();
  });
  await projects.click();
  await tile.click();
  await expect(ready).toBeVisible();
  await expect(now).toHaveText(/^00:00:\s*00:\s*20$/);
  reopened.resolve();
});
