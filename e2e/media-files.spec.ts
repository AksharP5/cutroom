import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { routeEvents } from "./event-stream";
import { expect, test } from "./fixtures";
import { seedLibrary } from "./library-fixture";
import { openMedia } from "./media-drag";
import { seekFrame } from "./position-helpers";

test.use({ leftLayout: null });

const exec = promisify(execFile);

/**
 * `talk.mp4` plays as a picture on V1 with its linked sound on A1. `music.wav`, `spare.wav`,
 * and `still.png` are in Media and on no track.
 */
async function open(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Media files ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=6",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=6",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(assets, "talk.mp4"),
  ]);
  for (const name of ["music.wav", "spare.wav"])
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=2",
      join(assets, name),
    ]);
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=orange:s=64x36",
    "-frames:v",
    "1",
    join(assets, "still.png"),
  ]);
  const path = join(project.path, "index.html");
  await writeFile(
    path,
    (await readFile(path, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      `<main$1>
    <video src="assets/talk.mp4" muted id="picture" class="clip" data-start="0" data-duration="4" data-track-index="0" data-link="pair"></video>
    <audio src="assets/talk.mp4" id="sound" class="clip" data-start="0" data-duration="4" data-track-index="1" data-link="pair"></audio>
    </main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);
  await openMedia(page);
  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  await expect(media.getByRole("listitem")).toHaveCount(4);
  const sources = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.map((clip) => clip.src);
  const present = (file: string) =>
    stat(join(project.path, file)).then(
      () => true,
      () => false,
    );
  return { project, timeline, media, row, sources, present };
}

test("Media marks exactly the sources used in the open timeline and updates through undo", async ({
  page,
  request,
}) => {
  const { timeline, row } = await open(page, request);
  const talk = row("talk.mp4");
  const still = row("still.png");

  await expect(talk).toHaveAttribute("data-used", "2");
  await expect(talk).toHaveAttribute("title", /Used by 2 clips/);
  await expect(talk.locator(".media-duration")).toHaveText("0:06");
  await expect(
    page
      .getByRole("region", { name: "Media", exact: true })
      .locator(".panel-count"),
  ).toHaveCount(0);
  await expect(still).not.toHaveAttribute("data-used", /.+/);
  await expect(still.locator("img")).toHaveCSS("object-fit", "contain");

  await timeline.locator('[data-clip="picture"]').click();
  await page.keyboard.press("x");
  await expect(talk).not.toHaveAttribute("data-used", /.+/);
  await page.keyboard.press("Control+z");
  await expect(talk).toHaveAttribute("data-used", "2");
});

test("Media search finds an unused file and MCP places that same file", async ({
  page,
  request,
  baseURL,
}, info) => {
  const { project, media, row, timeline } = await open(page, request);
  const asset = "assets/dailies/Day 2 # slate; cut.svg";
  const still =
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"><rect width="64" height="36" fill="cyan"/></svg>';
  for (const path of [
    asset,
    "assets/picks/Day 2 # slate; cut.svg",
    "trash/old-slate.svg",
  ]) {
    const file = join(project.path, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, still);
  }
  await symlink("missing.svg", join(project.path, "assets", "dangling.svg"));
  const rows = media.getByRole("listitem");
  await expect(rows).toHaveCount(6);
  await row("still.png").dblclick();
  const source = page.getByRole("group", { name: "Source", exact: true });
  await expect(source.locator(".edit-source-name")).toHaveText("still.png");
  await page.screenshot({ path: info.outputPath("media-unfiltered.png") });

  const searchButton = media.getByRole("button", { name: "Search media" });
  const search = media.getByRole("searchbox", { name: "Search media" });
  await expect(search).toHaveCount(0);
  await searchButton.click();
  await expect(search).toBeFocused();
  let listings = 0;
  page.on("request", (entry) => {
    if (new URL(entry.url()).pathname === `/api/projects/${project.id}`)
      listings++;
  });
  await search.fill("  DAILIES/DAY 2  ");
  await expect(rows).toHaveCount(1);
  const result = media.getByRole("listitem", { name: asset, exact: true });
  await expect(result).toBeVisible();
  await expect(source.locator(".edit-source-name")).toHaveText("still.png");
  await page.screenshot({ path: info.outputPath("media-filtered.png") });
  await search.press("ArrowDown");
  await expect(result).toBeFocused();
  await search.fill("no-such-shot");
  await expect(media.getByRole("status")).toHaveText("No matching media");
  await search.press("Escape");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(rows).toHaveCount(6);
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(searchButton).toBeFocused();
  expect(listings).toBe(0);

  const client = new Client({ name: "Media search test", version: "1" });
  const response = z.object({
    structuredContent: z.object({
      result: z.object({
        files: z.array(
          z.object({
            path: z.string(),
            kind: z.literal("image"),
            src: z.string(),
          }),
        ),
        nextOffset: z.number().nullable(),
      }),
    }),
  });
  const endpoint = `/api/cutroom/projects/${project.id}/timeline`;
  try {
    const origin = new URL(baseURL!).origin;
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", origin), {
        requestInit: { headers: { origin } },
      }),
    );
    const find = async (query: string, composition?: string) =>
      response.parse(
        await client.callTool({
          name: "media_files",
          arguments: { projectId: project.id, query, composition },
        }),
      ).structuredContent.result;
    const root = await find("dailies/day 2");
    expect(root).toEqual({
      files: [
        {
          path: asset,
          kind: "image",
          src: "assets/dailies/Day%202%20%23%20slate%3B%20cut.svg",
        },
      ],
      nextOffset: null,
    });
    const nested = await find("dailies/day 2", "\\compositions\\.\\scene.html");
    expect(nested.files[0]?.src).toBe(
      "../assets/dailies/Day%202%20%23%20slate%3B%20cut.svg",
    );
    expect((await find("old-slate")).files).toEqual([]);
    expect((await find("dangling")).files).toEqual([]);
    const before = TimelineViewSchema.parse(
      await (await request.get(endpoint)).json(),
    );
    const { kind, src } = root.files[0]!;
    const edit = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: before.revision,
        commands: [
          {
            type: "insert",
            at: 126,
            track: 0,
            clip: { id: "found-slate", kind, src, duration: 30 },
          },
        ],
      },
    });
    expect(edit.isError, JSON.stringify(edit)).not.toBe(true);
  } finally {
    await client.close();
  }
  await expect(timeline.locator('[data-clip="found-slate"]')).toBeVisible();
  await timeline.locator('[data-clip="found-slate"]').click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await expect(
    inspector.getByText(/^Added Day 2 # slate; cut\.svg/),
  ).toBeVisible();
  await expect(inspector.getByText("and 1 more")).toHaveCount(0);
  await seekFrame(page, 135);
  await expect(
    page.frameLocator("iframe[data-live]").locator("img#found-slate"),
  ).toHaveJSProperty("naturalWidth", 64);
  await page.screenshot({ path: info.outputPath("media-inserted.png") });
});

async function openSlates(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Dailies search" },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await Promise.all(
    Array.from({ length: 60 }, (_, index) =>
      writeFile(
        join(assets, `Slate ${String(index).padStart(2, "0")}.svg`),
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"/>',
      ),
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await openMedia(page);
  const media = page.getByRole("region", { name: "Media", exact: true });
  await expect(media.getByRole("listitem")).toHaveCount(60);
  return { assets, media };
}

test("Media keeps the scrolled file across tabs and Ctrl+2 returns the keyboard to it", async ({
  page,
  request,
}) => {
  await seedLibrary();
  const { media } = await openSlates(page, request);
  const last = media.getByRole("listitem", { name: "assets/Slate 59.svg" });
  await page.keyboard.press("Control+2");
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });

  await media.getByRole("button", { name: "Compositions" }).click();
  await expect(media.getByRole("list", { name: "Compositions" })).toBeVisible();
  await media.getByRole("button", { name: "Media", exact: true }).click();
  await expect(last).toBeInViewport({ ratio: 1 });

  await page.keyboard.press("Control+6");
  const library = media.getByRole("list", { name: "Library" });
  await expect(library.getByRole("listitem").first()).toBeFocused();
  await page.keyboard.press("Control+2");
  await expect(last).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(
    media.getByRole("listitem", { name: "assets/Slate 58.svg" }),
  ).toBeFocused();
});

test("Down Arrow brings the first search result into view in a scrolled Media list", async ({
  page,
  request,
}) => {
  const { media, assets } = await openSlates(page, request);
  await media.getByRole("button", { name: "Search media" }).click();
  const search = media.getByRole("searchbox", { name: "Search media" });
  await search.fill("slate");
  await expect(media.getByRole("listitem")).toHaveCount(60);
  const first = media.getByRole("listitem", {
    name: "assets/Slate 00.svg",
    exact: true,
  });
  await media
    .locator(".media-list")
    .evaluate((list) => (list.scrollTop = list.scrollHeight));
  await expect(first).not.toBeInViewport();
  await search.press("ArrowDown");
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });
  await media.locator(".media-list").evaluate((list) => {
    list.scrollTop = list.scrollHeight;
  });
  await expect(first).not.toBeInViewport();
  await page.keyboard.press("Delete");
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(media.getByRole("listitem")).toHaveCount(60);
  expect((await stat(join(assets, "Slate 00.svg"))).isFile()).toBe(true);
});

test("Rename in a media row's menu renames the file and every clip that plays it, in one undo step", async ({
  page,
  request,
}) => {
  const { timeline, media, row, sources, present } = await open(page, request);
  await row("talk.mp4").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();

  // The name is selected and the extension is not part of what is typed.
  const field = media.getByRole("textbox", { name: "Rename talk.mp4" });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("talk");
  // Typing a name never plays, cuts, or removes: the keys belong to the field.
  await page.keyboard.type("interviex");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("w");
  await page.keyboard.press("Enter");

  await expect(row("interview.mp4")).toBeFocused();
  await expect(media.getByRole("listitem")).toHaveCount(4);
  await expect(row("talk.mp4")).toHaveCount(0);
  await expect(
    timeline.locator('[data-clip-label="picture"] .tl-name'),
  ).toHaveText("interview.mp4");
  expect(await sources()).toEqual([
    "assets/interview.mp4",
    "assets/interview.mp4",
  ]);
  expect(await present("assets/interview.mp4")).toBe(true);
  expect(await present("assets/talk.mp4")).toBe(false);
  // The editor's own rename is not reported back to it as an outside change.
  await expect(page.locator(".toast")).toHaveCount(0);

  await page.keyboard.press("Control+z");
  await expect(row("talk.mp4")).toBeVisible();
  await expect(row("interview.mp4")).toHaveCount(0);
  await expect(
    timeline.locator('[data-clip-label="picture"] .tl-name'),
  ).toHaveText("talk.mp4");
  expect(await sources()).toEqual(["assets/talk.mp4", "assets/talk.mp4"]);
  expect(await present("assets/talk.mp4")).toBe(true);

  // Escape leaves the name alone and hands the keys back to the row.
  await row("talk.mp4").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  await page.keyboard.type("changed");
  await page.keyboard.press("Escape");
  await expect(media.getByRole("textbox")).toHaveCount(0);
  await expect(row("talk.mp4")).toBeVisible();
  expect(await present("assets/talk.mp4")).toBe(true);

  // A name another file has is refused where it was typed, and stays open to correct.
  await row("spare.wav").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  await page.keyboard.type("music");
  await page.keyboard.press("Enter");
  await expect(media.getByRole("alert")).toHaveText(
    "music.wav already exists in this folder. Choose another name.",
  );
  await expect(
    media.getByRole("textbox", { name: "Rename spare.wav" }),
  ).toBeFocused();
  await page.keyboard.type("-bed");
  await page.keyboard.press("Enter");
  await expect(row("music-bed.wav")).toBeFocused();
  await expect(media.getByRole("alert")).toHaveCount(0);
  expect(await present("assets/music.wav")).toBe(true);
  expect(await present("assets/spare.wav")).toBe(false);
});

test("two quick undos take back two renames the history has not shown yet", async ({
  page,
  request,
}) => {
  const { project, media, row, present } = await open(page, request);
  // Hold history reads so neither rename reaches the page's history before the presses.
  const held = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === `/api/cutroom/projects/${project.id}/history`,
    async (route) => {
      if (route.request().method() === "GET") await held.promise;
      await route.continue();
    },
  );
  for (const [from, to] of [
    ["spare.wav", "one"],
    ["music.wav", "two"],
  ] as const) {
    await row(from).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
    await media.getByRole("textbox", { name: `Rename ${from}` }).fill(to);
    await page.keyboard.press("Enter");
    await expect(row(`${to}.wav`)).toBeVisible();
  }
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  held.resolve();
  await expect.poll(() => present("assets/music.wav")).toBe(true);
  await expect.poll(() => present("assets/spare.wav")).toBe(true);
  expect(await present("assets/one.wav")).toBe(false);
  await expect(page.locator(".toast")).not.toContainText(
    "The next history action changed",
  );
});

test("Remove asks before taking a file the timeline uses, and Undo brings it back", async ({
  page,
  request,
}) => {
  const { project, timeline, media, row, present } = await open(page, request);
  const dialog = page.getByRole("dialog", { name: "Remove talk.mp4?" });

  await row("talk.mp4").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
  // The picture and its linked sound are one clip, as they are everywhere else in the editor.
  await expect(dialog).toContainText("This file has 1 use in the project.");
  await expect(dialog.getByRole("button", { name: "Keep file" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await present("assets/talk.mp4")).toBe(true);
  await expect(row("talk.mp4")).toBeVisible();

  await row("talk.mp4").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(row("talk.mp4")).toContainText("Offline");
  await expect(row("talk.mp4")).toHaveAttribute("draggable", "false");
  // The clip that used it says so on the timeline.
  const offline = timeline.locator('.tl-clip.offline[data-clip="picture"]');
  await expect(offline).toHaveCount(1);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const exporting = page.getByRole("dialog", { name: "Export" });
  await exporting
    .getByRole("button", { name: "Export MP4", exact: true })
    .click();
  await expect(exporting.getByRole("alert")).toContainText(
    "Restore these offline files before exporting: assets/talk.mp4.",
  );
  await page.keyboard.press("Escape");
  // The file is moved, never deleted: it sits in the project's trash folder.
  expect(await present("assets/talk.mp4")).toBe(false);
  expect(await readdir(join(project.path, "trash"))).toEqual(["talk.mp4"]);
  // Its clips stay where they were cut.
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);

  const toast = page.locator('.toast[role="status"]');
  await expect(toast.locator("span")).toHaveText(
    "Moved talk.mp4 to the project's trash folder.",
  );
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(offline).toHaveCount(0);
  await expect(row("talk.mp4")).not.toContainText("Offline");
  expect(await present("assets/talk.mp4")).toBe(true);
  expect(await readdir(join(project.path, "trash"))).toEqual([]);
  await expect(media.getByRole("listitem")).toHaveCount(4);
});

test("Media shows what the trash holds and empties it, and Undo goes on to the edit before it", async ({
  page,
  request,
}) => {
  const { project, timeline, media, row } = await open(page, request);
  const trash = media.locator(".media-trash");
  await expect(trash).toHaveCount(0);

  await timeline.locator('[data-clip="picture"]').click();
  await page.keyboard.press("Backspace");
  await expect(timeline.locator("[data-clip]")).toHaveCount(0);
  for (const name of ["music.wav", "spare.wav"]) {
    await row(name).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
    await expect(row(name)).toHaveCount(0);
  }
  const sizes = await Promise.all(
    ["music.wav", "spare.wav"].map((name) =>
      stat(join(project.path, "trash", name)),
    ),
  );
  const kilobytes = (sizes[0]!.size + sizes[1]!.size) / 1000;
  await expect(trash).toContainText(`Trash ${Number(kilobytes.toFixed(1))} kB`);

  const dialog = page.getByRole("dialog", { name: "Empty trash?" });
  await trash.getByRole("button", { name: "Empty trash" }).click();
  await expect(dialog).toContainText("This deletes 2 files");
  await expect(
    dialog.getByRole("button", { name: "Keep files" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await readdir(join(project.path, "trash"))).toHaveLength(2);

  await trash.getByRole("button", { name: "Empty trash" }).click();
  await dialog.getByRole("button", { name: "Empty trash" }).click();
  await expect(trash).toHaveCount(0);
  await expect(readdir(join(project.path, "trash"))).rejects.toThrow("ENOENT");

  await page.keyboard.press("ControlOrMeta+z");
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);
});

test("renaming a still on the timeline, then asking to remove it, makes no request the server refuses", async ({
  page,
  request,
}) => {
  const { project, timeline, row, sources } = await open(page, request);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      "</main>",
      '<img src="assets/still.png" id="card" class="clip" data-start="4" data-duration="2" data-track-index="0"></main>',
    ),
  );
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);
  // A picture that loaded, not a broken one.
  const pictured = (img: Locator) =>
    expect
      .poll(() =>
        img.evaluate((element: HTMLImageElement) => element.naturalWidth),
      )
      .toBeGreaterThan(0);
  // Let the still's picture load before the rename, as it has for anyone who can see it.
  await pictured(row("still.png").locator("img"));
  const refused: string[] = [];
  page.on("response", (response) => {
    if (response.status() >= 400)
      refused.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  await row("still.png").dblclick();
  const source = page.getByRole("group", { name: "Source", exact: true });
  await pictured(source.locator("img"));
  // The watcher's list already has the new name while the rename response is still in flight.
  const renamed = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname.endsWith("/media/rename"),
    async (route) => {
      const response = await route.fetch();
      await renamed.promise;
      await route.fulfill({ response });
    },
  );

  try {
    await row("still.png").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await page.keyboard.type("logo-card");
    await page.keyboard.press("Enter");
    await expect(row("logo-card.png")).toBeVisible();
    await expect(source.locator(".edit-source-name")).toHaveText("still.png");
  } finally {
    renamed.resolve();
  }
  await expect.poll(sources).toContain("assets/logo-card.png");
  await pictured(row("logo-card.png").locator("img"));
  await expect(source.locator(".edit-source-name")).toHaveText("logo-card.png");
  await pictured(source.locator("img"));

  await row("logo-card.png").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Remove logo-card.png?" });
  await expect(dialog).toContainText("This file has 1 use in the project.");
  await dialog.getByRole("button", { name: "Keep file" }).click();
  expect(refused).toEqual([]);
});

test("the delete keys remove the file reached by keyboard, and stay the timeline's after a click", async ({
  page,
  request,
}) => {
  const { project, timeline, media, row, sources, present } = await open(
    page,
    request,
  );

  // After a click on a row, X still lifts the selected clip and the file stays.
  await timeline.locator('[data-clip="picture"]').click();
  await row("music.wav").click();
  await page.keyboard.press("x");
  await expect(timeline.locator("[data-clip]")).toHaveCount(0);
  expect(await sources()).toEqual([]);
  expect(await present("assets/music.wav")).toBe(true);
  await expect(media.getByRole("listitem")).toHaveCount(4);

  // Tab reaches Search toggle, Import, and then the current Media row.
  await media.getByRole("button", { name: "Search media" }).focus();
  await page.keyboard.press("Tab");
  await expect(
    media.getByRole("button", { name: "Import media" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(row("music.wav")).toBeFocused();
  // A click on that same row hands the keys back to the timeline, until the keyboard returns.
  await row("music.wav").click();
  await page.keyboard.press("Delete");
  await expect(media.getByRole("listitem")).toHaveCount(4);
  await page.keyboard.press("Control+2");
  await expect(row("music.wav")).toBeFocused();
  // Nothing uses this file, so it goes without a question, and the next row takes the keys.
  await page.keyboard.press("Backspace");
  await expect(row("music.wav")).toHaveCount(0);
  expect(await present("trash/music.wav")).toBe(true);
  await expect(row("spare.wav")).toBeFocused();
  await page.keyboard.press("Delete");
  await expect(row("spare.wav")).toHaveCount(0);
  expect(await present("trash/spare.wav")).toBe(true);
  await expect(media.getByRole("listitem")).toHaveCount(2);

  // Undo and redo are the editor's own: each press is one file.
  await page.keyboard.press("Control+z");
  await expect(row("spare.wav")).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(row("music.wav")).toBeVisible();
  expect(await present("assets/music.wav")).toBe(true);
  expect(await present("assets/spare.wav")).toBe(true);

  // A file removed while the list is still catching up with the last one goes too.
  await page.route(`**/api/projects/${project.id}?*`, async (route) => {
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.waitForTimeout(500);
    await route.continue();
  });
  for (const name of ["music.wav", "spare.wav"]) {
    await row(name).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
  }
  await expect(media.getByRole("listitem")).toHaveCount(2);
});

test("review: undo or MCP rename cannot leave a missing source available to Insert", async ({
  page,
  request,
  baseURL,
}) => {
  const { project, media, row, sources } = await open(page, request);
  // A double-click opens a video only once its length and format are known.
  const openSource = async (name: string) => {
    await expect(row(name)).toHaveAttribute("draggable", "true");
    await row(name).dblclick();
    await expect(page.locator(".edit-source-name")).toHaveText(name);
  };
  await openSource("talk.mp4");
  await row("talk.mp4").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  await media.getByRole("textbox", { name: "Rename talk.mp4" }).fill("renamed");
  await page.keyboard.press("Enter");
  await expect(page.locator(".edit-source-name")).toHaveText("renamed.mp4");
  expect(
    (
      await request.post(`/api/cutroom/projects/${project.id}/history/undo`)
    ).ok(),
  ).toBe(true);
  await page.keyboard.press("F9");
  await expect(page.locator(".edit-source")).toHaveCount(0);
  expect(await sources()).toEqual(["assets/talk.mp4", "assets/talk.mp4"]);

  await openSource("talk.mp4");
  const client = new Client({ name: "media-source-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: new URL(baseURL!).origin } },
      }),
    );
    const renamed = await client.callTool({
      name: "media_rename",
      arguments: {
        projectId: project.id,
        path: "assets/talk.mp4",
        name: "external.mp4",
      },
    });
    expect(renamed.isError).not.toBe(true);
    await page.keyboard.press("F9");
    await expect(page.locator(".edit-source")).toHaveCount(0);
    expect(await sources()).toEqual([
      "assets/external.mp4",
      "assets/external.mp4",
    ]);
    await openSource("external.mp4");
    expect(
      (
        await client.callTool({
          name: "history_undo",
          arguments: { projectId: project.id },
        })
      ).isError,
    ).not.toBe(true);
    await expect(page.locator(".edit-source")).toHaveCount(0);
    await openSource("talk.mp4");
    expect(
      (
        await client.callTool({
          name: "history_redo",
          arguments: { projectId: project.id },
        })
      ).isError,
    ).not.toBe(true);
    await expect(page.locator(".edit-source")).toHaveCount(0);
  } finally {
    await client.close();
  }
});

test("a clip using a directory alias keeps the original Media row online", async ({
  page,
  request,
}) => {
  const { project, media, row, timeline } = await open(page, request);
  const index = join(project.path, "index.html");
  await symlink("assets", join(project.path, "alias"), "dir");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      "</main>",
      '<img src="alias/still.png" id="aliased-still" class="clip" data-start="4" data-duration="2" data-track-index="0"></main>',
    ),
  );
  await page.reload();
  await openMedia(page);
  await expect(media.getByRole("listitem")).toHaveCount(4);
  await expect(row("still.png")).not.toContainText("Offline");
  await expect(timeline.locator('[data-clip="aliased-still"]')).not.toHaveClass(
    /offline/,
  );
});

test("Escape twice in an empty Media bin clears the query first and then closes search back to the toggle", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Empty media search", duration: 1 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await openMedia(page);
  const media = page.getByRole("region", { name: "Media", exact: true });
  const searchButton = media.getByRole("button", { name: "Search media" });
  const search = media.getByRole("searchbox", { name: "Search media" });
  await expect(media.getByText("Drop footage here.")).toBeVisible();
  await searchButton.click();
  await expect(search).toBeFocused();
  await search.fill("missing-clip");
  await expect(media.getByRole("status")).toHaveText("No matching media");
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(searchButton).toBeFocused();
});

test("acting on a video row before its probe returns still opens or places it, while a failed probe disables placement", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending probe ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=3",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=3",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(assets, "talk.mp4"),
  ]);
  await copyFile(join(assets, "talk.mp4"), join(assets, "second.mp4"));
  await writeFile(join(assets, "broken.mp4"), "");

  const releaseTalk = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const releaseBroken = Promise.withResolvers<void>();
  const brokenProbed = Promise.withResolvers<void>();
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/broken.mp4") {
      await releaseBroken.promise;
      await route.fulfill({ status: 404, body: "" });
      brokenProbed.resolve();
      return;
    }
    if (path === "assets/talk.mp4") await releaseTalk.promise;
    if (path === "assets/second.mp4") await releaseSecond.promise;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(3);
    await expect(row("talk.mp4")).toBeVisible();
    await expect(row("talk.mp4")).toHaveAttribute("draggable", "false");
    await row("talk.mp4").dblclick();
    releaseTalk.resolve();
    await expect(page.locator(".edit-source-name")).toHaveText("talk.mp4");

    await expect(row("second.mp4")).toHaveAttribute("draggable", "false");
    await row("second.mp4").click({ button: "right" });
    const secondMenu = page.getByRole("menu", { name: "assets/second.mp4" });
    const overwrite = secondMenu.getByRole("menuitem", {
      name: "Overwrite at playhead",
    });
    await expect(overwrite).toBeEnabled();
    await overwrite.click();
    releaseSecond.resolve();
    await expect(
      timeline.locator('.tl-clip.video[data-clip^="second"]'),
    ).toBeVisible();

    const brokenMenu = page.getByRole("menu", { name: "assets/broken.mp4" });
    await row("broken.mp4").click({ button: "right" });
    await brokenMenu.getByRole("menuitem", { name: "Place on top" }).click();
    releaseBroken.resolve();
    await brokenProbed.promise;
    await expect(page.getByRole("alert")).toContainText(
      "broken.mp4 could not be read.",
    );
    await row("broken.mp4").click({ button: "right" });
    for (const label of [
      "Open in source viewer",
      "Insert at playhead",
      "Overwrite at playhead",
    ])
      await expect(
        brokenMenu.getByRole("menuitem", { name: label, exact: true }),
      ).toBeDisabled();
  } finally {
    releaseTalk.resolve();
    releaseSecond.resolve();
  }
});

test("pending probe placement snapshots the click frame, discards replaced files, and ignores stale 404 menus", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending probe guards ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=3",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=3",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(assets, "frame-snap.mp4"),
  ]);
  await copyFile(join(assets, "frame-snap.mp4"), join(assets, "replaced.mp4"));
  await writeFile(join(assets, "stale-404.mp4"), "");

  const releaseSnap = Promise.withResolvers<void>();
  const releaseReplacedFirst = Promise.withResolvers<void>();
  const secondReplacedSeen = Promise.withResolvers<void>();
  const releaseBroken = Promise.withResolvers<void>();
  const brokenSettled = Promise.withResolvers<void>();
  let firstReplacedVersion: string | null = null;
  let brokenRequests = 0;

  await page.route("**/media/probe?*", async (route) => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get("path");
    const version = url.searchParams.get("v");
    if (path === "assets/frame-snap.mp4") {
      await releaseSnap.promise;
      await route.continue();
      return;
    }
    if (path === "assets/replaced.mp4") {
      if (firstReplacedVersion === null) {
        firstReplacedVersion = version ?? "";
        await releaseReplacedFirst.promise;
      } else if (version !== firstReplacedVersion) {
        secondReplacedSeen.resolve();
      }
      await route.continue();
      return;
    }
    if (path === "assets/stale-404.mp4") {
      brokenRequests++;
      await releaseBroken.promise;
      await route.fulfill({ status: 404, body: "" });
      brokenSettled.resolve();
      return;
    }
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const readClips = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(3);

    // 1. Overwrite clicked at 00:00:00:00, playhead moved to 00:00:04:00 before probe releases -> lands at frame 0.
    await expect(row("frame-snap.mp4")).toHaveAttribute("draggable", "false");
    await row("frame-snap.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/frame-snap.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();
    await seekFrame(page, 120);
    releaseSnap.resolve();
    await expect(
      timeline.locator('.tl-clip.video[data-clip^="frame-snap"]'),
    ).toBeVisible();
    await expect
      .poll(
        async () =>
          (await readClips()).find(
            (clip) =>
              clip.kind === "video" && clip.src === "assets/frame-snap.mp4",
          )?.start,
      )
      .toBe(0);

    // 2. File replaced at the same path while probe is in flight -> stale placement is discarded.
    await expect(row("replaced.mp4")).toHaveAttribute("draggable", "false");
    await row("replaced.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/replaced.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();
    await exec("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=320x180:r=30:d=1",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      join(assets, "replaced.mp4"),
    ]);
    await secondReplacedSeen.promise;
    await expect(row("replaced.mp4")).toHaveAttribute("draggable", "true");
    releaseReplacedFirst.resolve();
    await page.waitForTimeout(200);
    expect(
      (await readClips()).some((clip) => clip.src === "assets/replaced.mp4"),
    ).toBe(false);

    // 3. Menu opened while pending, probe fails 404 while menu stays open -> clicking Overwrite does not retry or place.
    await expect(row("stale-404.mp4")).toHaveAttribute("draggable", "false");
    await row("stale-404.mp4").click({ button: "right" });
    const staleMenu = page.getByRole("menu", { name: "assets/stale-404.mp4" });
    const overwriteStale = staleMenu.getByRole("menuitem", {
      name: "Overwrite at playhead",
    });
    await expect(overwriteStale).toBeEnabled();
    releaseBroken.resolve();
    await brokenSettled.promise;
    await page.waitForTimeout(100);
    await overwriteStale.click();
    await page.waitForTimeout(200);
    expect(brokenRequests).toBe(1);
    expect(
      (await readClips()).some((clip) => clip.src === "assets/stale-404.mp4"),
    ).toBe(false);
  } finally {
    releaseSnap.resolve();
    releaseReplacedFirst.resolve();
    releaseBroken.resolve();
  }
});

test("pending probe source open respects source session epoch in both directions", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending source epoch ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=3",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=3",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(assets, "talk.mp4"),
  ]);
  await copyFile(join(assets, "talk.mp4"), join(assets, "delayed-a.mp4"));
  await copyFile(join(assets, "talk.mp4"), join(assets, "delayed-b.mp4"));
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      `<main$1>
    <video src="assets/talk.mp4" muted id="picture" class="clip" data-start="0" data-duration="3" data-track-index="0" data-link="pair"></video>
    <audio src="assets/talk.mp4" id="sound" class="clip" data-start="0" data-duration="3" data-track-index="1" data-link="pair"></audio>
    </main>`,
    ),
  );

  const releaseTalk = Promise.withResolvers<void>();
  const releaseA = Promise.withResolvers<void>();
  const releaseB = Promise.withResolvers<void>();
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/talk.mp4") await releaseTalk.promise;
    if (path === "assets/delayed-a.mp4") await releaseA.promise;
    if (path === "assets/delayed-b.mp4") await releaseB.promise;
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const source = page.getByRole("group", { name: "Source", exact: true });

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(2);
    await expect(row("delayed-a.mp4")).toHaveAttribute("draggable", "false");

    // Direction (a): Match Frame + close Source while delayed double-click is in flight -> stays closed.
    await row("delayed-a.mp4").dblclick();
    await page.keyboard.press("Control+5");
    await page.keyboard.press("f");
    await expect(source.locator(".edit-source-name")).toHaveText("talk.mp4");
    await source.getByRole("button", { name: "Close source" }).click();
    await expect(page.locator(".edit-source")).toHaveCount(0);
    releaseA.resolve();
    await expect(row("delayed-a.mp4")).toHaveAttribute("draggable", "true");
    await page.waitForTimeout(150);
    await expect(page.locator(".edit-source")).toHaveCount(0);

    // Direction (b): Timing update on currently loaded Source clip does not drop latest double-click.
    await page.keyboard.press("Control+5");
    await page.keyboard.press("f");
    await expect(source.locator(".edit-source-name")).toHaveText("talk.mp4");
    await expect(row("delayed-b.mp4")).toHaveAttribute("draggable", "false");
    await row("delayed-b.mp4").dblclick();
    // Releasing talk.mp4 triggers setSourceVideoTiming on the already-open Source clip.
    releaseTalk.resolve();
    await expect(row("talk.mp4")).toHaveAttribute("draggable", "true");
    await page.waitForTimeout(100);
    releaseB.resolve();
    await expect(source.locator(".edit-source-name")).toHaveText(
      "delayed-b.mp4",
    );
  } finally {
    releaseTalk.resolve();
    releaseA.resolve();
    releaseB.resolve();
  }
});

test("leaving and returning to a composition cancels queued pending probe placement", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending nav epoch ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await mkdir(join(project.path, "compositions"), { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "queued.mp4"),
  ]);
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    `<!doctype html>
<html lang="en">
<body>
  <div id="intro-root" data-composition-id="intro" data-start="0" data-duration="4" data-width="1920" data-height="1080">
    <div id="intro-title" class="clip" data-start="0" data-duration="4" data-track-index="0">Intro</div>
  </div>
</body>
</html>`,
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      `<main$1>
    <div id="intro" class="clip" data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="0" data-duration="4" data-track-index="0" data-width="1920" data-height="1080" data-label="Intro scene"></div>
    </main>`,
    ),
  );

  const releaseQueued = Promise.withResolvers<void>();
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/queued.mp4") await releaseQueued.promise;
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const breadcrumb = page.getByRole("navigation", { name: "Composition" });

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator('[data-clip="intro"]')).toBeVisible();
    await expect(row("queued.mp4")).toHaveAttribute("draggable", "false");

    await row("queued.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/queued.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();

    // Leave root into subcomposition, then return to root while probe is still in flight.
    await timeline.locator('[data-clip="intro"]').dblclick();
    await expect(timeline.locator('[data-clip="intro-title"]')).toBeVisible();
    await breadcrumb.getByRole("button").first().click();
    await expect(breadcrumb).toHaveCount(0);
    await expect(timeline.locator('[data-clip="intro"]')).toBeVisible();

    releaseQueued.resolve();
    await expect(row("queued.mp4")).toHaveAttribute("draggable", "true");
    await page.waitForTimeout(200);
    const clips = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;
    expect(clips.some((clip) => clip.src === "assets/queued.mp4")).toBe(false);
  } finally {
    releaseQueued.resolve();
  }
});

test("pending overwrite snapshots destination tracks at click time", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending destinations ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=teal:s=320x180:r=30:d=4",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "base.mp4"),
  ]);
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=orange:s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "incoming.mp4"),
  ]);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      `<main$1>
    <video src="assets/base.mp4" muted id="base-v1" class="clip" data-start="0" data-duration="4" data-track-index="0"></video>
    <video src="assets/base.mp4" muted id="base-v2" class="clip" data-start="0" data-duration="4" data-track-index="2"></video>
    </main>`,
    ),
  );

  const releaseIncoming = Promise.withResolvers<void>();
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/incoming.mp4") await releaseIncoming.promise;
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const readClips = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(2);
    await expect(row("incoming.mp4")).toHaveAttribute("draggable", "false");
    await expect(
      page.getByRole("button", { name: "V1 destination", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    await row("incoming.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/incoming.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();

    // Switch destination to V2 before the pending probe resolves.
    await page
      .getByRole("button", { name: "V2 destination", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "V2 destination", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    releaseIncoming.resolve();
    await expect(
      timeline.locator('.tl-clip.video[data-clip^="incoming"]'),
    ).toBeVisible();

    const clips = await readClips();
    const placed = clips.find((clip) => clip.src === "assets/incoming.mp4");
    expect(placed).toMatchObject({ kind: "video", track: 0, start: 0 });
    const v2Clips = clips.filter((clip) => clip.track === 2);
    expect(v2Clips).toHaveLength(1);
    expect(v2Clips[0]).toMatchObject({
      id: "base-v2",
      src: "assets/base.mp4",
      start: 0,
      duration: 120,
    });
  } finally {
    releaseIncoming.resolve();
  }
});

test("pending overwrite clicked while a nested composition is loading does not land inside it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending loading comp ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await mkdir(join(project.path, "compositions"), { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "queued.mp4"),
  ]);
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    `<!doctype html>
<html lang="en">
<body>
  <div id="intro-root" data-composition-id="intro" data-start="0" data-duration="4" data-width="1920" data-height="1080">
    <div id="intro-title" class="clip" data-start="0" data-duration="4" data-track-index="0">Intro</div>
  </div>
</body>
</html>`,
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      `<main$1>
    <div id="intro" class="clip" data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="0" data-duration="4" data-track-index="0" data-width="1920" data-height="1080" data-label="Intro scene"></div>
    </main>`,
    ),
  );

  const releaseQueued = Promise.withResolvers<void>();
  const introReadStarted = Promise.withResolvers<void>();
  const releaseIntroRead = Promise.withResolvers<void>();

  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/queued.mp4") await releaseQueued.promise;
    await route.continue();
  });
  await page.route(
    (url) =>
      url.pathname === `/api/cutroom/projects/${project.id}/timeline` &&
      url.searchParams.get("composition") === "compositions/intro.html",
    async (route) => {
      introReadStarted.resolve();
      await releaseIntroRead.promise;
      await route.continue();
    },
  );

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator('[data-clip="intro"]')).toBeVisible();
    await expect(row("queued.mp4")).toHaveAttribute("draggable", "false");

    // Start opening the nested composition, then click Overwrite before its timeline loads.
    await timeline.locator('[data-clip="intro"]').dblclick();
    await introReadStarted.promise;

    await row("queued.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/queued.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();

    releaseIntroRead.resolve();
    await expect(timeline.locator('[data-clip="intro-title"]')).toBeVisible();

    releaseQueued.resolve();
    await expect(row("queued.mp4")).toHaveAttribute("draggable", "true");
    await page.waitForTimeout(200);

    const introClips = TimelineViewSchema.parse(
      await (
        await request.get(
          `/api/cutroom/projects/${project.id}/timeline?composition=compositions/intro.html`,
        )
      ).json(),
    ).timeline.clips;
    const rootClips = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;
    expect(introClips.some((clip) => clip.src?.endsWith("queued.mp4"))).toBe(
      false,
    );
    expect(rootClips.some((clip) => clip.src?.endsWith("queued.mp4"))).toBe(
      false,
    );
  } finally {
    releaseIntroRead.resolve();
    releaseQueued.resolve();
  }
});

test("out-of-order pending probe overwrites commit in click order", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending fifo ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "first.mp4"),
  ]);
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=green:s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "second.mp4"),
  ]);

  const releaseFirst = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/first.mp4") await releaseFirst.promise;
    if (path === "assets/second.mp4") await releaseSecond.promise;
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const readClips = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(3);
    await expect(row("first.mp4")).toHaveAttribute("draggable", "false");
    await expect(row("second.mp4")).toHaveAttribute("draggable", "false");

    await row("first.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/first.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();

    await row("second.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/second.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();

    // B's probe finishes before A's, yet B must wait for A and overwrite it.
    releaseSecond.resolve();
    await expect(row("second.mp4")).toHaveAttribute("draggable", "true");
    await page.waitForTimeout(100);
    expect(
      (await readClips()).some((clip) => clip.src === "assets/second.mp4"),
    ).toBe(false);

    releaseFirst.resolve();
    await expect(
      timeline.locator('.tl-clip.video[data-clip^="second"]'),
    ).toBeVisible();
    await expect
      .poll(async () =>
        (await readClips())
          .filter((clip) => clip.kind === "video" && clip.start === 0)
          .map((clip) => clip.src),
      )
      .toEqual(["assets/second.mp4"]);
    expect(
      (await readClips()).some((clip) => clip.src === "assets/first.mp4"),
    ).toBe(false);
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
  }
});

test("replacing a file on disk before watcher SSE arrives cancels stale pending probe placement", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending pre-sse replace ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "swapped.mp4"),
  ]);

  const probeFetched = Promise.withResolvers<void>();
  const releaseStaleProbe = Promise.withResolvers<void>();
  const versionChecked = Promise.withResolvers<void>();

  // Block watcher events so fileChanges stays at the pre-replacement fingerprint.
  await routeEvents(page, `**/api/cutroom/projects/${project.id}/events*`, "");
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/swapped.mp4") {
      // Wait for the real 200 probe (skipping 202 polling) before holding the 2s response.
      const response = await route.fetch();
      if (response.status() === 200) {
        probeFetched.resolve();
        await releaseStaleProbe.promise;
      }
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await page.route("**/media/version?*", async (route) => {
    await route.continue();
    versionChecked.resolve();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const readClips = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(3);
    await expect(row("swapped.mp4")).toBeVisible();
    await expect(row("swapped.mp4")).toHaveAttribute("draggable", "false");
    await probeFetched.promise;

    await row("swapped.mp4").click({ button: "right" });
    await page
      .getByRole("menu", { name: "assets/swapped.mp4" })
      .getByRole("menuitem", { name: "Overwrite at playhead" })
      .click();

    // Replace the 2s file on disk with a 4s file while the 2s probe response is still held.
    await exec("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=320x180:r=30:d=4",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      join(assets, "swapped.mp4"),
    ]);

    releaseStaleProbe.resolve();
    await versionChecked.promise;
    await page.waitForTimeout(200);

    expect(
      (await readClips()).some((clip) => clip.src === "assets/swapped.mp4"),
    ).toBe(false);
  } finally {
    releaseStaleProbe.resolve();
  }
});

test("transient 503 recovers in place and temporary 422 recovers across project reopens", async ({
  page,
  request,
}) => {
  const projectA = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Transient probe A ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const projectB = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Transient probe B ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(projectA.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=teal:s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "healthy.mp4"),
  ]);
  await copyFile(join(assets, "healthy.mp4"), join(assets, "retry422.mp4"));

  let healthyCalls = 0;
  let retry422Calls = 0;
  const first503 = Promise.withResolvers<void>();
  const first422 = Promise.withResolvers<void>();
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/healthy.mp4" && ++healthyCalls === 1) {
      await route.fulfill({ status: 503, body: "" });
      first503.resolve();
      return;
    }
    if (path === "assets/retry422.mp4" && ++retry422Calls === 1) {
      await route.fulfill({ status: 422, body: "" });
      first422.resolve();
      return;
    }
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });

  await page.goto(`/#project/${projectA.id}`);

  await openMedia(page);
  await first503.promise;
  await first422.promise;
  // Single transient 503 recovers automatically without needing a remount.
  await expect(row("healthy.mp4")).toHaveAttribute("draggable", "true");
  await expect(row("healthy.mp4").locator(".media-duration")).toHaveText(
    "0:02",
  );
  expect(healthyCalls).toBeGreaterThanOrEqual(2);
  // Temporary 422 stays disabled on this mount, then recovers cleanly after reopening the project.
  await expect(row("retry422.mp4")).toHaveAttribute("draggable", "false");

  await page.goto(`/#project/${projectB.id}`);

  await openMedia(page);
  await expect(media.getByText("Drop footage here.")).toBeVisible();

  await page.goto(`/#project/${projectA.id}`);

  await openMedia(page);
  await expect(row("retry422.mp4")).toHaveAttribute("draggable", "true");
  await expect(row("retry422.mp4").locator(".media-duration")).toHaveText(
    "0:02",
  );
  expect(retry422Calls).toBeGreaterThanOrEqual(2);
});

test("pressing Ctrl+5 after double-clicking a pending video keeps Timeline active when its probe finishes", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Pending ctrl5 ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=teal:s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(assets, "ready.mp4"),
  ]);
  await copyFile(join(assets, "ready.mp4"), join(assets, "pending.mp4"));

  const releasePending = Promise.withResolvers<void>();
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/pending.mp4") await releasePending.promise;
    await route.continue();
  });

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const source = page.getByRole("group", { name: "Source", exact: true });
  const views = page.getByRole("group", { name: "Viewer", exact: true });

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(3);
    await expect(row("ready.mp4")).toHaveAttribute("draggable", "true");
    await expect(row("pending.mp4")).toHaveAttribute("draggable", "false");

    await row("ready.mp4").dblclick();
    await expect(source).toBeVisible();
    await expect(source.locator(".edit-source-name")).toHaveText("ready.mp4");

    await row("pending.mp4").dblclick();
    await page.keyboard.press("Control+5");
    await expect(source).toBeHidden();
    await expect(
      views.getByRole("button", { name: "Timeline", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    releasePending.resolve();
    await expect(row("pending.mp4")).toHaveAttribute("draggable", "true");
    await page.waitForTimeout(150);

    await expect(source).toBeHidden();
    await expect(
      views.getByRole("button", { name: "Timeline", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    // Switching back to Source confirms the loaded clip was not replaced by pending.mp4.
    await views.getByRole("button", { name: "Source", exact: true }).click();
    await expect(source).toBeVisible();
    await expect(source.locator(".edit-source-name")).toHaveText("ready.mp4");
  } finally {
    releasePending.resolve();
  }
});

test("menu resolved while open still checks file version after replacement before watcher SSE", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: `Menu resolve version ${Date.now()}`, duration: 6 },
      })
    ).json(),
  );
  const assets = join(project.path, "assets");
  await mkdir(assets, { recursive: true });
  const targetPath = join(assets, "swap.mp4");
  const replacementPath = join(project.path, ".four-sec.mp4");
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=teal:s=320x180:r=30:d=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    targetPath,
  ]);
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=orange:s=320x180:r=30:d=4",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    replacementPath,
  ]);

  const releaseProbe = Promise.withResolvers<void>();
  let versionChecks = 0;
  await page.route("**/media/probe?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "assets/swap.mp4") await releaseProbe.promise;
    await route.continue();
  });
  await page.route("**/media/version?*", async (route) => {
    versionChecks++;
    await route.continue();
  });
  // The server reports a changed file after 100 ms, sooner than a slow runner can click.
  let holdProjectEvents = false;
  await page.routeWebSocket(
    `**/api/cutroom/projects/${project.id}/events*`,
    (socket) => {
      const server = socket.connectToServer();
      server.onMessage((message) => {
        if (!holdProjectEvents) socket.send(message);
      });
    },
  );

  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.getByRole("listitem").filter({ hasText: name });
  const timeline = page.getByRole("region", { name: "Timeline" });

  try {
    await page.goto(`/#project/${project.id}`);
    await openMedia(page);
    await expect(timeline.locator("[data-clip]")).toHaveCount(3);
    await expect(row("swap.mp4")).toHaveAttribute("draggable", "false");

    // Open menu while probe is pending, then let the 2s probe resolve while the menu stays open.
    await row("swap.mp4").click({ button: "right" });
    const menu = page.getByRole("menu", { name: "assets/swap.mp4" });
    await expect(
      menu.getByRole("menuitem", { name: "Overwrite at playhead" }),
    ).toBeEnabled();
    releaseProbe.resolve();
    await expect(row("swap.mp4")).toHaveAttribute("draggable", "true");

    // Replace the 2s file with the 4s file and click Overwrite before the page hears of the change.
    holdProjectEvents = true;
    await rename(replacementPath, targetPath);
    await menu.getByRole("menuitem", { name: "Overwrite at playhead" }).click();
    await page.waitForTimeout(250);

    await expect.poll(() => versionChecks).toBeGreaterThanOrEqual(1);
    const clips = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;
    expect(clips.some((clip) => clip.src === "assets/swap.mp4")).toBe(false);
  } finally {
    releaseProbe.resolve();
  }
});

test("a missing file is found from its Media row, and Undo takes that back", async ({
  page,
  request,
}) => {
  const { project, timeline, row, sources, present } = await open(
    page,
    request,
  );
  const found = await readFile(join(project.path, "assets/talk.mp4"));
  await rm(join(project.path, "assets/talk.mp4"));
  await expect(row("talk.mp4")).toContainText("Offline");

  await row("talk.mp4").click({ button: "right" });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Find missing file…" }).click();
  await (
    await chooser
  ).setFiles({
    name: "Interview final.mp4",
    mimeType: "video/mp4",
    buffer: found,
  });
  await expect(row("talk.mp4")).toContainText("0:06");
  await expect(row("Interview final.mp4")).toHaveCount(0);
  expect(await sources()).toEqual(["assets/talk.mp4", "assets/talk.mp4"]);

  await timeline.locator('[data-clip="picture"]').click();
  await page.keyboard.press("Control+z");
  await expect(row("talk.mp4")).toContainText("Offline");
  await expect(row("Interview final.mp4")).toBeVisible();
  expect(await present("assets/talk.mp4")).toBe(false);
});

test("Media says when FFmpeg is missing, and reads the project again once it is installed", async ({
  page,
  request,
}) => {
  let ffmpeg = false;
  await page.route("**/api/cutroom/status", async (route) =>
    route.fulfill({
      json: { ...(await (await route.fetch()).json()), ffmpeg },
    }),
  );
  const { media } = await open(page, request);
  const notice = media.getByText(/Cutroom needs FFmpeg/);
  const check = media.getByRole("button", { name: "Check again" });
  await expect(notice).toBeVisible();
  await check.click();
  await expect(check).toBeEnabled();
  await expect(notice).toBeVisible();

  ffmpeg = true;
  await Promise.all([page.waitForEvent("load"), check.click()]);
  await openMedia(page);
  await expect(media.getByRole("listitem")).toHaveCount(4);
  await expect(notice).toHaveCount(0);
});
