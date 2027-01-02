import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import { z } from "zod";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";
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

/** The root plays the intro inside a wrapping scene, so a preview has a scene inside a scene. */
async function wrapIntro(path: string) {
  await writeFile(
    join(path, "compositions", "wrap.html"),
    `<template>
  <div id="wrap-root" data-composition-id="wrap" data-width="1920" data-height="1080" data-duration="6" style="position:absolute;inset:0">
    <div id="wrap-intro" data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="0" data-duration="6" data-track-index="0" data-width="1920" data-height="1080"></div>
  </div>
</template>
`,
  );
  const index = join(path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      'data-composition-id="intro" data-composition-src="compositions/intro.html"',
      'data-composition-id="wrap" data-composition-src="compositions/wrap.html"',
    ),
  );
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

test("leaving a scene while the next project opens keeps that project's last timeline", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  const next = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Next", duration: 4 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${next.id}`;
  expect(
    (
      await request.post(`${api}/timelines/duplicate`, {
        data: { name: "Copy" },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await request.put(`${api}/timeline-open`, {
        data: { composition: "Copy.html" },
      })
    ).ok(),
  ).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const path = page.getByRole("navigation", { name: "Composition" });
  await timeline.locator('[data-clip="intro"]').dblclick();
  await expect(path).toHaveText(/Scenes.*intro/);

  // The next project has yet to say which timeline it reopens on.
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**/projects/${next.id}/timeline-open`, async (route) => {
    if (route.request().method() === "GET") await answered;
    await route.fallback();
  });
  const asked = page.waitForRequest(
    (sent) =>
      sent.method() === "GET" &&
      sent.url().endsWith(`/projects/${next.id}/timeline-open`),
  );
  await page.evaluate((id) => (location.hash = `#project/${id}`), next.id);
  await asked;
  await path.getByRole("button").first().click();
  await page.keyboard.press("Escape");
  answer();
  await expect(path).toHaveText("Copy");
  const saved = await request.get(`${api}/timeline-open`);
  expect(
    z.object({ composition: z.string() }).parse(await saved.json()).composition,
  ).toBe("Copy.html");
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

test("a scene opened on its own loads the scene it plays as written, without a second preview page inside it", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await wrapIntro(project.path);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const loaded = page.waitForResponse((response) =>
    response.url().endsWith("/preview/compositions/intro.html"),
  );
  await media.locator('[data-path="compositions/wrap.html"]').dblclick();
  const response = await loaded;
  expect(await response.text()).toBe(scene);
  expect(response.headers()["content-security-policy"]).toContain(
    "sandbox allow-scripts",
  );
  await expect(
    page.frameLocator(".edit-frame[data-live]").getByText("Northlight"),
  ).toBeAttached();
});

test("a scene that declares no size and fills its frame shows when it is opened on its own", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    `<template>
  <div id="intro-root" data-composition-id="intro" data-duration="6">
    <style>#intro-root { position: absolute; inset: 0; } #intro-card { position: absolute; inset: 0; background: #1b2a3a; }</style>
    <div id="intro-card" class="clip" data-start="0" data-duration="6" data-track-index="0">Northlight</div>
  </div>
</template>
`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await page.locator('.tl-lanes [data-clip="intro"]').dblclick();
  await expect
    .poll(() =>
      page
        .frameLocator(".edit-frame[data-live]")
        .locator("body > #intro-root > #intro-card")
        .evaluate((card) => [card.clientWidth, card.clientHeight])
        .catch(() => null),
    )
    .toEqual([1920, 1080]);
});

test("a scene opened on its own plays the scene inside it without a load warning, and names one that is missing or empty", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await wrapIntro(project.path);
  // A helper template before the scene's own is not the scene.
  await writeFile(
    join(project.path, "compositions", "intro.html"),
    `<template id="row"><p>Helper row</p></template>\n${scene}`,
  );
  const thumbnail = (time: number) =>
    request.get(
      `/api/projects/${project.id}/thumbnail/compositions/wrap.html?t=${time}&format=png&output=source`,
    );
  expect((await thumbnail(1)).ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const reads: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().endsWith("/preview/compositions/intro.html"))
      reads.push(sent.url());
  });
  await media.locator('[data-path="compositions/wrap.html"]').dblclick();
  const viewer = page.frameLocator(".edit-frame[data-live]");
  await expect(viewer.getByText("Northlight")).toBeVisible();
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
  const wrap = join(project.path, "compositions", "wrap.html");
  await writeFile(
    wrap,
    (await readFile(wrap, "utf8")).replace(
      "</div>\n</template>",
      ["absent", "empty"]
        .map(
          (name) =>
            `<div id="wrap-${name}" data-composition-id="${name}" data-composition-src="compositions/${name}.html" data-start="0" data-duration="6" data-track-index="1" data-width="1920" data-height="1080"></div>`,
        )
        .join("") + "</div>\n</template>",
    ),
  );
  for (const name of ["absent", "empty"])
    await expect(alert).toContainText(
      `compositions/${name}.html: Sub-composition could not be loaded.`,
    );
  await expect(alert).not.toContainText("intro.html");
  await expect(viewer.getByText("Northlight")).toBeVisible();
  const failed = await thumbnail(1);
  expect(failed.status()).toBe(500);
  expect(await failed.text()).toContain("compositions/absent.html");
});

test("a duplicated timeline plays a scene inside a scene, keeps its own edits apart from the original, and shows them again when reopened", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await wrapIntro(project.path);
  const duplicated = await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Copy" } },
  );
  expect(duplicated.ok()).toBe(true);
  const media = page.getByRole("region", { name: "Media", exact: true });
  const path = page.getByRole("navigation", { name: "Composition" });
  const open = async (file: string) => {
    await media.locator(`[data-path="${file}"]`).dblclick();
    if (file === "Copy.html") await expect(path).toHaveText("Copy");
    else await expect(path).toHaveCount(0);
    await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  };
  const title = page
    .frameLocator(".edit-frame[data-live]")
    .getByText("Northlight");
  /** Whether the title shows at each of 2.5 s and 9.5 s. */
  const shows = async (expected: [boolean, boolean]) => {
    for (const [index, frame] of [75, 285].entries()) {
      await seekFrame(page, frame);
      await expect(title).toBeVisible({ visible: expected[index] });
    }
  };
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await open("Copy.html");
  await shows([true, false]);

  const api = `/api/cutroom/projects/${project.id}`;
  const { revision } = z
    .object({ revision: z.string() })
    .parse(
      await (await request.get(`${api}/timeline?composition=Copy.html`)).json(),
    );
  const moved = await request.post(`${api}/commands`, {
    data: {
      composition: "Copy.html",
      expectedRevision: revision,
      commands: [{ type: "move", clipIds: ["intro"], by: 120 }],
    },
  });
  expect(moved.ok(), await moved.text()).toBe(true);
  await shows([false, true]);
  await open("index.html");
  await shows([true, false]);

  await page.reload();
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await open("Copy.html");
  await shows([false, true]);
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

test("a duplicated timeline, and a scene opened on its own, play a scene's own media and keep the scene's stylesheets", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await wrapIntro(project.path);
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
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  for (const [path, expected] of [
    ["Copy.html", "Copy.html"],
    ["compositions/wrap.html", "comp/compositions/wrap.html"],
  ]) {
    await media.locator(`[data-path="${path}"]`).dblclick();
    // index.html plays the same scene, so only the opened composition's live document counts.
    await expect
      .poll(() =>
        page
          .frameLocator(".edit-frame[data-live]")
          .locator("#intro-shot")
          .evaluate((video: HTMLVideoElement) => ({
            document:
              new URLSearchParams(location.search).get("entry") ??
              location.pathname.split("/preview/").pop(),
            width: video.videoWidth,
            title: getComputedStyle(document.getElementById("intro-title")!)
              .letterSpacing,
            subtitle: getComputedStyle(document.getElementById("intro-sub")!)
              .letterSpacing,
          })),
      )
      .toEqual({
        document: expected,
        width: 320,
        title: "7px",
        subtitle: "9px",
      });
  }
});

test("scenes that register an ease under the same name each move with their own", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Same ease", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  const holds = { one: 0.25, two: 0.75 };
  for (const [name, hold] of Object.entries(holds))
    await writeFile(
      join(project.path, `${name}.html`),
      `<template id="${name}"><div data-composition-id="${name}" data-width="640" data-height="180" data-duration="2"><div class="box">${name}</div><script>gsap.registerEase("hop", (p) => (p < 1 ? ${hold} : 1)); window.__timelines = window.__timelines || {}; window.__timelines["${name}"] = gsap.timeline({ paused: true }).to(".box", { width: 400, startAt: { width: 0 }, duration: 1, ease: "hop" }, 0.5);</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}</style><script src="assets/vendor/gsap.min.js"></script></head><body>
<main data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-fps="30" data-duration="2" style="position:relative;width:640px;height:360px">
${Object.keys(holds)
  .map(
    (name, track) =>
      `<div id="${name}" class="clip" data-composition-id="${name}" data-composition-src="${name}.html" data-start="0" data-duration="2" data-track-index="${track}" data-width="640" data-height="180"></div>`,
  )
  .join("")}
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await seekFrame(page, 30);
  const film = page.frameLocator("iframe[data-live]");
  await expect(film.locator("#one .box")).toHaveCSS("width", "100px");
  await expect(film.locator("#two .box")).toHaveCSS("width", "300px");
});

test("a slow scene leaves its neighbours usable and scrolling loads later lengths", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  const names = Array.from(
    { length: 24 },
    (_, i) => "take-" + String(i + 1).padStart(2, "0"),
  );
  await Promise.all(
    names.map((name) =>
      writeFile(
        join(project.path, "compositions", name + ".html"),
        scene.replaceAll("intro", name),
      ),
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const release = Promise.withResolvers<void>();
  const reads = new Set<string>();
  await page.route("**/summary?composition=*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get(
      "composition",
    )!;
    reads.add(path);
    if (path === "compositions/intro.html") await release.promise;
    await route.continue();
  });
  const media = page.getByRole("region", { name: "Media", exact: true });
  const row = (name: string) =>
    media.locator(`[data-path="compositions/${name}.html"]`);
  try {
    await media.getByRole("button", { name: /^Compositions/ }).click();
    await expect(row("take-01")).toHaveAttribute("draggable", "true");
    expect(reads.has("compositions/intro.html")).toBe(true);
    expect(reads.has("compositions/take-24.html")).toBe(false);
    await expect(row("intro").locator(".media-duration")).toBeEmpty();
    await row("take-24").scrollIntoViewIfNeeded();
    await expect(row("take-24").locator(".media-duration")).toHaveText("0:06");
  } finally {
    release.resolve();
  }
  await row("intro").scrollIntoViewIfNeeded();
  await expect(row("intro")).toHaveAttribute("draggable", "true");
});

test("leaving Compositions cancels its unfinished picture and reopening shows it", async ({
  page,
  request,
}) => {
  const { project } = await scenes(request);
  await page.goto(`/#project/${project.id}`);
  const media = page.getByRole("region", { name: "Media", exact: true });
  const open = media.getByRole("button", { name: /^Compositions/ });
  const picture = (url: URL) =>
    url.pathname.endsWith("/thumbnail/index.html") &&
    !url.searchParams.has("cached");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    picture,
    async (route) => {
      started.resolve();
      await release.promise;
      await route.fulfill({ status: 503 });
    },
    { times: 1 },
  );
  const cancelled = page.waitForEvent("requestfailed", {
    predicate: (req) => picture(new URL(req.url())),
  });
  try {
    await open.click();
    await started.promise;
    await media.getByRole("button", { name: "Media", exact: true }).click();
  } finally {
    release.resolve();
  }
  expect((await cancelled).failure()?.errorText).toContain("ERR_ABORTED");

  await open.click();
  const image = media.locator('[data-path="index.html"] .media-thumb img');
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
});

test("a scene the playhead jumps out of leaves nothing on screen", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Left scene", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  for (const [name, color] of [
    ["first", "#fff"],
    ["second", "transparent"],
  ])
    await writeFile(
      join(project.path, `${name}.html`),
      `<template id="${name}"><style>[data-composition-id="${name}"]{position:relative;width:640px;height:360px;background:${color}}</style><div data-composition-id="${name}" data-width="640" data-height="360" data-duration="2"><p>${name}</p><script>window.__timelines=window.__timelines||{};window.__timelines["${name}"]=gsap.timeline({paused:true}).to("p",{opacity:0.5,duration:2})</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}</style><script src="assets/vendor/gsap.min.js"></script></head><body>
<main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4" style="position:relative;width:640px;height:360px">
<div id="one" class="clip" data-composition-id="first" data-composition-src="first.html" data-start="0" data-duration="2" data-track-index="1" data-width="640" data-height="360"></div>
<div id="two" class="clip" data-composition-id="second" data-composition-src="second.html" data-start="2" data-duration="2" data-track-index="0" data-width="640" data-height="360"></div>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const film = page.frameLocator("iframe[data-live]");
  await seekFrame(page, 30);
  await expect(film.locator("#one")).toBeVisible();
  await seekFrame(page, 75);
  await expect(film.locator("#two")).toBeVisible();
  await expect(film.locator("#one")).toBeHidden();
});

test("a scene that resets every element's spacing leaves its neighbours' spacing alone", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Reset scene", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  for (const [name, css] of [
    ["plain", ""],
    ["reset", "*{margin:0;padding:0}"],
  ])
    await writeFile(
      join(project.path, `${name}.html`),
      `<template id="${name}"><style>${css}</style><div data-composition-id="${name}" data-width="640" data-height="180" data-duration="2"><p style="font-size:20px">${name}</p><script>window.__timelines=window.__timelines||{};window.__timelines["${name}"]=gsap.timeline({paused:true}).to("p",{opacity:0.5,duration:2})</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}</style><script src="assets/vendor/gsap.min.js"></script></head><body>
<main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="2" style="position:relative;width:640px;height:360px">
<div id="one" class="clip" data-composition-id="plain" data-composition-src="plain.html" data-start="0" data-duration="2" data-track-index="0" data-width="640" data-height="180"></div>
<div id="two" class="clip" data-composition-id="reset" data-composition-src="reset.html" data-start="0" data-duration="2" data-track-index="1" data-width="640" data-height="180"></div>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const film = page.frameLocator("iframe[data-live]");
  await expect(film.locator("#two p")).toHaveCSS("margin-top", "0px");
  await expect(film.locator("#one p")).toHaveCSS("margin-top", "20px");
});

test("scenes that give an animation the same name each play their own", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Same name", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  const ends = { one: "100px", two: "400px" };
  for (const [name, end] of Object.entries(ends))
    await writeFile(
      join(project.path, `${name}.html`),
      `<template id="${name}"><style>@keyframes move{to{translate:${end}}} .box{animation:move 1s linear both}</style><div data-composition-id="${name}" data-width="640" data-height="180" data-duration="2"><div class="box">${name}</div></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}</style></head><body>
<main data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-fps="30" data-duration="2" style="position:relative;width:640px;height:360px">
${Object.keys(ends)
  .map(
    (name, track) =>
      `<div id="${name}" class="clip" data-composition-id="${name}" data-composition-src="${name}.html" data-start="0" data-duration="2" data-track-index="${track}" data-width="640" data-height="180"></div>`,
  )
  .join("")}
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await seekFrame(page, 45);
  const film = page.frameLocator("iframe[data-live]");
  for (const [name, end] of Object.entries(ends))
    await expect(film.locator(`#${name} .box`)).toHaveCSS("translate", end);
});

test("a scene's script that finds its scene from its own place leaves the next scene alone", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Script place", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  const script =
    'const root=document.currentScript.parentElement;const tl=gsap.timeline({paused:true});tl.from(root.querySelectorAll(".button"),{opacity:0,duration:.5,ease:"none"},1);window.__timelines=window.__timelines||{};window.__timelines[root.dataset.compositionId]=tl;';
  const names = ["one", "two"];
  for (const name of names)
    await writeFile(
      join(project.path, `${name}.html`),
      `<template id="${name}"><div data-composition-id="${name}" data-width="640" data-height="360" data-duration="2"><div class="button">${name}</div><script>${script}</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script><style>html,body{margin:0}</style></head><body>
<main data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-fps="30" data-duration="4" style="position:relative;width:640px;height:360px">
${names
  .map(
    (name, index) =>
      `<div id="${name}" class="clip" data-composition-id="${name}" data-composition-src="${name}.html" data-start="${index * 2}" data-duration="2" data-track-index="0" data-width="640" data-height="360"></div>`,
  )
  .join("")}
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const film = page.frameLocator("iframe[data-live]");
  for (const [name, frame] of [
    ["one", 54],
    ["two", 114],
  ] as const) {
    await seekFrame(page, frame);
    await expect(film.locator(`#${name} .button`)).toHaveCSS("opacity", "1");
  }
});

test("a scene placed without a length opens with the length its file declares and shows for all of it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "No length", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "card.html"),
    `<template id="card"><div data-composition-id="card" data-width="640" data-height="360" data-duration="2"><b>Card</b><script>window.__timelines = window.__timelines || {}; window.__timelines.card = gsap.timeline({ paused: true }).from("b", { x: 100, duration: 0.5 });</script></div></template>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body><main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4"><div id="clip" data-composition-id="card" data-composition-src="card.html" data-start="1" data-track-index="0"></div></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const { timeline } = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  expect(timeline.clips).toMatchObject([{ start: 30, duration: 60 }]);
  const card = page.frameLocator("iframe[data-live]").locator("#clip b");
  await seekFrame(page, 89);
  await expect(card).toBeVisible();
  await seekFrame(page, 91);
  await expect(card).toBeHidden();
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

test("a moved scene is in place when the playhead reaches it late, and when it comes back to it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Moved scene", width: 640, height: 360, duration: 6 },
      })
    ).json(),
  );
  const names = ["scene", "between", "late"];
  for (const name of names)
    await writeFile(
      join(project.path, `${name}.html`),
      `<template id="${name}"><div data-composition-id="${name}" data-width="640" data-height="360" data-duration="2" style="position:relative;width:640px;height:360px;background:#a30"><script>window.__timelines=window.__timelines||{};window.__timelines["${name}"]=gsap.timeline({paused:true}).to({},{duration:2})</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}</style><script src="assets/vendor/gsap.min.js"></script></head><body>
<main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="6" style="position:relative;width:640px;height:360px;overflow:hidden">
${names.map((name, index) => `<div id="${name}" class="clip" data-composition-id="${name}" data-composition-src="${name}.html" data-start="${index * 2}" data-duration="2" data-track-index="0" data-width="640" data-height="360" data-x="80" data-hf-edit-base-x="0" data-y="-40" data-hf-edit-base-y="0" style="scale:0.5"></div>`).join("")}
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const place = async (name: string) => {
    const scene = page.frameLocator("iframe[data-live]").locator(`#${name}`);
    await expect(scene).toBeVisible();
    return scene.evaluate((element) => {
      const { x, y, width } = element.getBoundingClientRect();
      return [x, y, width];
    });
  };
  for (const [frame, name] of [
    [30, "scene"],
    [160, "late"],
    [30, "scene"],
  ] as const) {
    await seekFrame(page, frame);
    expect(await place(name)).toEqual([240, 50, 320]);
  }
});
