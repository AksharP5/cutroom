import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import { z } from "zod";
import { expect, test } from "./fixtures";
import type { APIRequestContext } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

const scene = `<template>
  <div id="intro-root" data-composition-id="intro" data-width="1920" data-height="1080" data-duration="6" style="position:absolute;inset:0;background:#1b2a3a">
    <div id="intro-title" class="clip" style="position:absolute;left:160px;top:420px;font-size:120px;color:#fff" data-start="0" data-duration="6" data-track-index="0" data-label="Scene title">Northlight</div>
    <div id="intro-sub" class="clip" style="position:absolute;left:164px;top:580px;font-size:44px;color:#ddd" data-start="2" data-duration="4" data-track-index="1" data-label="Subtitle">A film about light</div>
  </div>
</template>
`;

/** A project whose root plays the intro scene from 2 s, followed by an end card. */
async function scenes(request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scenes", duration: 12 },
      })
    ).json(),
  );
  await mkdir(join(project.path, "compositions"));
  await writeFile(join(project.path, "compositions", "intro.html"), scene);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<main[^>]*>)[\s\S]*<\/main>/,
      `$1
<div id="intro" class="clip" data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="2" data-duration="6" data-track-index="0" data-width="1920" data-height="1080" data-label="Intro scene"></div>
<div id="card" class="clip" data-start="8" data-duration="4" data-track-index="0">End card</div>
</main>`,
    ),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async (composition: string) =>
    TimelineViewSchema.parse(
      await (
        await request.get(
          `${api}/timeline?composition=${encodeURIComponent(composition)}`,
        )
      ).json(),
    ).timeline.clips;
  return { project, read };
}

test("a scene opens in the editor, edits and undoes there, and Esc returns to the root as it was left", async ({
  page,
  request,
}) => {
  const { project, read: clips } = await scenes(request);
  const read = async (composition: string) =>
    (await clips(composition)).map((clip) => clip.id);

  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const path = page.getByRole("navigation", { name: "Composition" });
  const time = page.getByRole("button", { name: /^Current time/ });
  const zoom = page.getByRole("slider", { name: "Zoom", exact: true });
  const live = page.locator(".edit-frame[data-live]");
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);
  await expect(path).toHaveCount(0);

  // The root's own playhead and zoom, to come back to.
  await time.click();
  await page.getByLabel("Go to time").pressSequentially("0315");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Equal");
  await page.keyboard.press("Control+Equal");
  await expect(zoom).not.toHaveAttribute("aria-valuenow", "0");
  const rootZoom = await zoom.getAttribute("aria-valuenow");

  // The playhead is 1:15 into the scene, so the scene opens there.
  await timeline.locator('[data-clip="intro"]').dblclick();
  await expect(path).toHaveText(/Scenes.*intro/);
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);
  await expect(timeline.locator('[data-clip="intro-sub"]')).toBeVisible();
  await expect(time).toHaveText("00:00:01:15");
  await expect(live).toHaveAttribute(
    "src",
    /composition=compositions%2Fintro\.html/,
  );
  await expect(zoom).toHaveAttribute("aria-valuenow", "0");

  // Editing keys, the inspector and the agent's view of the selection all follow the scene.
  await timeline.locator('[data-clip="intro-sub"]').click();
  await expect(
    page.getByRole("complementary", { name: "Inspector" }),
  ).toContainText("Subtitle");
  await expect
    .poll(
      async () =>
        z
          .object({
            selection: z
              .object({
                compositionPath: z.string(),
                target: z.object({ id: z.string() }),
              })
              .nullable(),
          })
          .parse(
            await (
              await request.get(`/api/projects/${project.id}/selection`)
            ).json(),
          ).selection,
    )
    .toMatchObject({
      compositionPath: "compositions/intro.html",
      target: { id: "intro-sub" },
    });
  await page.keyboard.press("x");
  await expect(timeline.locator('[data-clip="intro-sub"]')).toHaveCount(0);
  await expect
    .poll(() => read("compositions/intro.html"))
    .toEqual(["intro-title"]);
  expect(await read("index.html")).toEqual(["intro", "card"]);
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => read("compositions/intro.html"))
    .toEqual(["intro-title", "intro-sub"]);
  await expect(timeline.locator('[data-clip="intro-sub"]')).toBeVisible();

  // Esc first clears the selection, then leaves the scene with the root as it was.
  await timeline.locator('[data-clip="intro-title"]').click();
  await page.keyboard.press("Escape");
  await expect(path).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(path).toHaveCount(0);
  await expect(timeline.locator('[data-clip="card"]')).toBeVisible();
  await expect(time).toHaveText("00:00:03:15");
  await expect(zoom).toHaveAttribute("aria-valuenow", rootZoom!);
  await expect(live).not.toHaveAttribute("src", /composition=/);

  // Enter on the selected host goes back in, to the scene's playhead as it was left.
  await timeline.locator('[data-clip="intro"]').click();
  await page.keyboard.press("Enter");
  await expect(path).toBeVisible();
  await expect(time).toHaveText("00:00:01:15");
  await path.getByRole("button", { name: "Scenes" }).click();
  await expect(path).toHaveCount(0);
});

test("a delayed root failure stays off the valid scene's header", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const openScene = () => timeline.locator('[data-clip="intro"]').dblclick();
  const subtitle = timeline.locator('[data-clip="intro-sub"]');
  const path = page.getByRole("navigation", { name: "Composition" });
  await openScene();
  await expect(subtitle).toBeVisible();
  await path.getByRole("button", { name: "Scenes" }).click();
  await expect(path).toHaveCount(0);

  const rootRead = Promise.withResolvers<void>();
  const releaseRoot = Promise.withResolvers<void>();
  const sceneRead = Promise.withResolvers<void>();
  const releaseScene = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === `/api/cutroom/projects/${project.id}/timeline`,
    async (route) => {
      const response = await route.fetch();
      if (response.status() === 422) {
        rootRead.resolve();
        await releaseRoot.promise;
      } else if (
        new URL(route.request().url()).searchParams.has("composition")
      ) {
        sceneRead.resolve();
        await releaseScene.promise;
      }
      await route.fulfill({ response });
    },
  );
  try {
    const source = join(project.path, "index.html");
    await writeFile(
      source,
      (await readFile(source, "utf8")).replace(
        "</main>",
        `<audio id="broken" src="voice.wav" data-start="0" data-duration="1" data-hidden data-automation='{"version":1,"lanes":[{"target":"rate","points":null}]}'></audio></main>`,
      ),
    );
    await rootRead.promise;
    await openScene();
    await expect(subtitle).toBeVisible();
    releaseRoot.resolve();
    await sceneRead.promise;
    await expect(
      page.getByText(/Clip broken has invalid audio automation/),
    ).toHaveCount(0);
  } finally {
    releaseRoot.resolve();
    releaseScene.resolve();
  }
});

test("a duplicated timeline loads its scene file as written, without a second preview page inside it", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  const duplicated = await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Copy" } },
  );
  expect(duplicated.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const loaded = page.waitForResponse((response) =>
    response.url().endsWith("/preview/compositions/intro.html"),
  );
  await media.locator('[data-path="Copy.html"]').dblclick();
  const response = await loaded;
  expect(await response.text()).toBe(scene);
  expect(response.headers()["content-security-policy"]).toContain(
    "sandbox allow-scripts",
  );
  await expect(
    page.frameLocator(".edit-frame[data-live]").getByText("Northlight"),
  ).toBeAttached();
});

test("a scene plays in a duplicated timeline without a load warning or a second read, and a missing or empty one still warns", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  const duplicated = await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Copy" } },
  );
  expect(duplicated.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const reads: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().endsWith("/preview/compositions/intro.html"))
      reads.push(sent.url());
  });
  await media.locator('[data-path="Copy.html"]').dblclick();
  await expect(
    page.getByRole("navigation", { name: "Composition" }),
  ).toHaveText("Copy");
  const viewer = page.frameLocator(".edit-frame[data-live]");
  await expect(viewer.getByText("Northlight")).toBeAttached();
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  const frame = await (
    await page.locator(".edit-frame[data-live]").elementHandle()
  )?.contentFrame();
  await expect
    .poll(() => frame?.evaluate(() => Reflect.get(window, "__renderReady")))
    .toBe(true);
  expect(reads).toHaveLength(1);
  const alert = page.locator(".shell-notice [role=alert]");
  await expect(alert).toHaveCount(0);

  await writeFile(join(project.path, "compositions", "empty.html"), "");
  const copy = join(project.path, "Copy.html");
  await writeFile(
    copy,
    (await readFile(copy, "utf8")).replace(
      "</main>",
      ["absent", "empty"]
        .map(
          (name) =>
            `<div id="${name}" class="clip" data-composition-id="${name}" data-composition-src="compositions/${name}.html" data-start="8" data-duration="2" data-track-index="1" data-width="1920" data-height="1080"></div>`,
        )
        .join("") + "</main>",
    ),
  );
  await page.reload();
  for (const name of ["absent", "empty"])
    await expect(alert).toContainText(
      `compositions/${name}.html: Sub-composition could not be loaded.`,
    );
  await expect(viewer.getByText("Northlight")).toBeAttached();
  await expect(alert).not.toContainText("intro.html");
});

test("media placed inside a scene is written from the scene's folder and plays there", async ({
  page,
  request,
}) => {
  const { project, read } = await scenes(request);
  await mkdir(join(project.path, "media"));
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=1",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(project.path, "media", "shot.mp4"),
  ]);
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await timeline.locator('[data-clip="intro"]').dblclick();
  await expect(timeline.locator('[data-clip="intro-sub"]')).toBeVisible();

  await page.locator('.media-row[data-path="media/shot.mp4"]').click({
    button: "right",
  });
  await page
    .getByRole("menu", { name: "media/shot.mp4" })
    .getByRole("menuitem", { name: "Overwrite at playhead" })
    .click();
  await expect
    .poll(async () =>
      (await read("compositions/intro.html")).flatMap((clip) =>
        clip.kind === "video" ? [clip.src] : [],
      ),
    )
    .toEqual(["../media/shot.mp4"]);
  const shot = timeline.locator('.tl-clip.video[data-clip^="shot"]');
  await expect(shot).toBeVisible();
  await expect(shot).not.toHaveClass(/offline/);
});

test("a duplicated timeline plays its scene's own media and keeps the scene's stylesheets", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=1",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(project.path, "compositions", "shot.mp4"),
  ]);
  await writeFile(
    join(project.path, "compositions", "intro.css"),
    "#intro-title { letter-spacing: 7px; }",
  );
  await writeFile(
    join(project.path, "shared.css"),
    "#intro-sub { letter-spacing: 9px; }",
  );
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    scene
      .replace(
        "<template>\n",
        `<template>
  <link rel="stylesheet" href="intro.css">
  <link rel="stylesheet" href="../shared.css">
`,
      )
      .replace(
        "</div>\n</template>",
        `<video id="intro-shot" class="clip" src="shot.mp4" muted playsinline data-start="0" data-duration="1" data-track-index="2"></video>
  </div>
</template>`,
      ),
  );
  await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Copy" } },
  );
  await page.goto(`/#project/${project.id}`);
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await media.locator('[data-path="Copy.html"]').dblclick();
  // index.html plays the same scene, so only Copy's live document counts.
  await expect
    .poll(() =>
      page
        .frameLocator(".edit-frame[data-live]")
        .locator("#intro-shot")
        .evaluate((video: HTMLVideoElement) => ({
          document: location.pathname.split("/preview/").pop(),
          width: video.videoWidth,
          title: getComputedStyle(document.getElementById("intro-title")!)
            .letterSpacing,
          subtitle: getComputedStyle(document.getElementById("intro-sub")!)
            .letterSpacing,
        })),
    )
    .toEqual({
      document: "comp/Copy.html",
      width: 320,
      title: "7px",
      subtitle: "9px",
    });
});

test("the composition list shows each scene's lint, opens it, and places it at the playhead", async ({
  page,
  request,
}) => {
  const { project, read } = await scenes(request);
  await writeFile(
    join(project.path, "compositions", "outro.html"),
    // A CSS transition runs on the browser clock, which lint warns about.
    scene
      .replaceAll("intro", "outro")
      .replace("font-size:44px;", "font-size:44px;transition:opacity 1s;"),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const media = page.getByRole("region", { name: "Media" });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const list = media.getByRole("list", { name: "Compositions" });
  const row = (path: string) => list.locator(`[data-path="${path}"]`);
  await expect(list.getByRole("listitem")).toHaveCount(3);
  await expect(row("index.html")).toHaveAttribute("aria-current", "true");
  await expect(row("compositions/intro.html")).toContainText("0:06");
  await expect(
    row("compositions/outro.html").getByLabel("1 lint findings"),
  ).toBeVisible();
  await expect(
    row("compositions/intro.html").getByLabel(/lint findings/),
  ).toHaveCount(0);

  // Overwrite at playhead puts the outro on the video destination as one undo step.
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("1000");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:10:00",
  );
  await row("compositions/outro.html").click({ button: "right" });
  await page
    .getByRole("menu", { name: "compositions/outro.html" })
    .getByRole("menuitem", { name: "Overwrite at playhead" })
    .click();
  await expect
    .poll(async () =>
      (await read("index.html")).map((clip) => [
        clip.kind,
        clip.src,
        clip.start,
        clip.duration,
      ]),
    )
    .toEqual([
      ["composition", "compositions/intro.html", 60, 180],
      ["element", null, 240, 60],
      ["composition", "compositions/outro.html", 300, 180],
    ]);
  await expect(timeline.locator(".tl-clip.composition")).toHaveCount(2);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read("index.html")).length).toBe(2);

  // Double-click opens a scene, and the list follows the editor.
  await row("compositions/intro.html").dblclick();
  await expect(
    page.getByRole("navigation", { name: "Composition" }),
  ).toContainText("intro");
  await expect(row("compositions/intro.html")).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(timeline.locator('[data-clip="intro-sub"]')).toBeVisible();
});

test("Export inside a scene renders that scene from its own In to Out", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await timeline.locator('[data-clip="intro"]').dblclick();
  await expect(timeline.locator('[data-clip="intro-sub"]')).toBeVisible();
  // Half a second marked inside the scene, from 2:00.
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("0200");
  await page.keyboard.press("Enter");
  await page.keyboard.press("i");
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("0214");
  await page.keyboard.press("Enter");
  await page.keyboard.press("o");

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await expect(dialog.getByLabel("File name", { exact: true })).toHaveValue(
    "Scenes intro",
  );
  await expect(dialog.locator(".export-filename-ext")).toHaveText(".mp4");
  await expect(dialog.getByRole("radio", { name: "In to Out" })).toBeChecked();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  const { outputPath } = z
    .object({ outputPath: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  const probe = await promisify(execFile)("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=nb_read_frames",
    "-of",
    "csv=p=0",
    outputPath,
  ]);
  // 2:00 to 2:14 of the scene: fifteen frames, not the root's twelve seconds.
  expect(probe.stdout.trim()).toBe("15");
});
