import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./fixtures";
import { createEmptyProject } from "./empty-project";
import { startMediaDrag } from "./media-drag";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

test("a new project opens on an empty V1 and A1, and its first clip sets the length", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  await page.keyboard.type("First cut");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#project\//);
  const id = /#project\/([\w-]+)/.exec(page.url())![1];
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator(".tl-head")).toHaveText([/V1/, /A1/]);
  await expect(timeline.locator("[data-clip]")).toHaveCount(0);
  await expect(page.locator(".edit-empty")).toHaveCount(0);
  const start = page.getByRole("region", { name: "Start", exact: true });
  await expect(start.getByRole("heading")).toHaveText("Add your footage");

  const route = `/api/cutroom/projects/${id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(`${route}/timeline`)).json(),
  );
  const added = await request.post(`${route}/commands`, {
    data: {
      expectedRevision: view.revision,
      commands: [
        {
          type: "insert",
          track: 0,
          at: 0,
          clip: { kind: "title", text: "Hello", duration: 60 },
        },
      ],
    },
  });
  expect(added.ok()).toBe(true);
  await expect(timeline.locator("[data-clip]")).toHaveCount(1);
  await expect(start).toHaveCount(0);
  expect(
    TimelineViewSchema.parse(
      await (await request.get(`${route}/timeline`)).json(),
    ).timeline.duration,
  ).toBe(60);
});

test("the empty viewer takes a first clip with its sound, and Escape leaves it empty", async ({
  page,
  request,
  baseURL,
}) => {
  const project = await createEmptyProject(page, baseURL, {
    name: "Opening shot",
  });
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=duration=1",
    "-c:v",
    "libvpx",
    "-deadline",
    "realtime",
    "-c:a",
    "libopus",
    join(project.path, "Opening.webm"),
  ]);
  await page.goto(`/#project/${project.id}`);
  const viewer = page.getByRole("region", { name: "Start", exact: true });
  const heading = viewer.getByRole("heading");
  await expect(heading).toHaveText("Start your timeline");
  await page.getByRole("button", { name: "Left panel", exact: true }).click();
  await viewer.getByRole("button", { name: "Show media" }).click();
  const row = page.locator(".media-row", { hasText: "Opening.webm" });
  await expect(row).toBeFocused();
  const drag = async () => {
    await startMediaDrag(page, row);
    const box = (await viewer.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
      steps: 6,
    });
    await expect(heading).toHaveText("Add to timeline");
  };
  await drag();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(heading).toHaveText("Start your timeline");
  await drag();
  await page.mouse.up();
  await expect(viewer).toHaveCount(0);
  await expect(page.getByText(/Match video format/)).toBeVisible();
  const clips = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;
  const [picture, sound] = await clips();
  expect(picture).toMatchObject({
    kind: "video",
    start: 0,
    link: expect.any(String),
  });
  expect(sound).toMatchObject({ kind: "audio", start: 0, link: picture!.link });
  await page.keyboard.press("Control+z");
  await expect(heading).toHaveText("Start your timeline");
  await expect.poll(clips).toEqual([]);
});

test("the first clip starts the video wherever it is dropped, unless snapping is off", async ({
  page,
  request,
  baseURL,
}) => {
  const project = await createEmptyProject(page, baseURL, {
    name: "First drop",
  });
  await writeFile(
    join(project.path, "opening.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const lanes = timeline.locator(".tl-lanes");
  const clips = lanes.locator("[data-clip]");
  await expect(lanes).toBeVisible();
  const row = page.locator(".media-row", { hasText: "opening.png" });
  const drop = async () => {
    await startMediaDrag(page, row);
    const box = (await lanes.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.4, box.y + 30, { steps: 4 });
    await expect(page.locator(".tl-ghost")).toBeVisible();
    await page.mouse.up();
    await expect(clips).toHaveCount(1);
  };
  const start = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips[0]?.start;

  await drop();
  await expect.poll(start).toBe(0);
  await page.keyboard.press("Control+z");
  await expect(clips).toHaveCount(0);
  await expect.poll(start).toBeUndefined();

  await page.keyboard.press("Alt+c");
  await drop();
  await expect.poll(start).toBeGreaterThan(30);
});

for (const [name, width, height] of [
  ["portrait", 1080, 1920],
  ["square", 1080, 1080],
  ["landscape", 1920, 1080],
] as const)
  test(`an empty ${name} project keeps its first step inside the picture's frame`, async ({
    page,
    baseURL,
  }) => {
    const project = await createEmptyProject(page, baseURL, {
      name,
      width,
      height,
    });
    await page.goto(`/#project/${project.id}`);
    const start = page.getByRole("region", { name: "Start", exact: true });
    for (const size of [
      { width: 1720, height: 1050 },
      { width: 1366, height: 768 },
    ]) {
      await page.setViewportSize(size);
      await expect(start.getByRole("heading")).toBeVisible();
      await expect(
        start.getByRole("button", { name: "Import media" }),
      ).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const frame = document
              .querySelector(".edit-picture")!
              .getBoundingClientRect();
            return [
              ...document.querySelectorAll(
                ".edit-start :is(svg, h2, p, button)",
              ),
            ]
              .map((element) => ({
                name: element.textContent || element.tagName,
                box: element.getBoundingClientRect(),
              }))
              .filter(
                ({ box }) =>
                  box.width > 0 &&
                  (box.left < frame.left ||
                    box.right > frame.right ||
                    box.top < frame.top ||
                    box.bottom > frame.bottom),
              )
              .map(({ name }) => name);
          }),
        )
        .toEqual([]);
    }
  });

test("an empty project imports footage from its picture, or opens the agent", async ({
  page,
}) => {
  let available = false;
  await page.route("**/api/cutroom/agents/capabilities?**", (route) =>
    route.fulfill({
      json: {
        provider: "codex",
        available,
        ...(!available && { error: "Codex is not installed." }),
        skills: [],
        models: [],
        mcpServers: [],
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  await page.keyboard.type("First import");
  await page.keyboard.press("Enter");
  const start = page.getByRole("region", { name: "Start", exact: true });
  const media = page.getByRole("region", { name: "Media", exact: true });

  // One column: Media is a tab, so an import has to bring it forward.
  const above = page.getByRole("button", { name: "Media above", exact: true });
  if ((await above.getAttribute("aria-pressed")) === "true")
    await above.click();
  await expect(media).toBeHidden();
  // With no agent installed, it leads to the way to set one up.
  await start.getByRole("button", { name: "Set up an agent" }).click();
  const refresh = page.getByRole("button", { name: "Refresh agents" }).first();
  await expect(refresh).toBeFocused();
  available = true;
  await refresh.click();
  await start.getByRole("button", { name: "Ask the agent" }).click();
  await expect(page.getByLabel("Message your agent")).toBeFocused();

  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const chooser = page.waitForEvent("filechooser");
  await start.getByRole("button", { name: "Import media" }).click();
  await (
    await chooser
  ).setFiles({ name: "picked.png", mimeType: "image/png", buffer: image });
  await expect(media.getByText("picked.png")).toBeVisible();

  // Files dropped on the picture go to Media too, from whichever panel is open.
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(media).toBeHidden();
  const files = await page.evaluateHandle((base64) => {
    const data = new DataTransfer();
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    data.items.add(new File([bytes], "dropped.png", { type: "image/png" }));
    return data;
  }, image.toString("base64"));
  await start.dispatchEvent("dragover", { dataTransfer: files });
  await start.dispatchEvent("drop", { dataTransfer: files });
  await expect(media.getByText("dropped.png")).toBeVisible();
});

test("a scene of animated parts with no clips shows its picture, and removing a project's last clip brings the start message back", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Orbit", duration: 12 },
      })
    ).json(),
  );
  await mkdir(join(project.path, "compositions"));
  await writeFile(
    join(project.path, "compositions", "orbit.html"),
    `<template>
  <div id="orbit-root" data-composition-id="orbit" data-width="1920" data-height="1080" data-duration="6" style="position:absolute;inset:0;background:#1b2a3a">
    <div id="planet" style="position:absolute;left:760px;top:340px;width:400px;height:400px;border-radius:50%;background:#e0744f"></div>
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines.orbit = gsap.timeline({ paused: true }).fromTo("#planet", { x: -600 }, { x: 600, duration: 6, ease: "none" });
    </script>
  </div>
</template>
`,
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<main[^>]*>)[\s\S]*<\/main>/,
      `$1
<div id="orbit" class="clip" data-composition-id="orbit" data-composition-src="compositions/orbit.html" data-start="0" data-duration="6" data-track-index="0" data-width="1920" data-height="1080"></div>
</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const live = page.locator(".edit-frame[data-live]");
  const start = page.getByRole("region", { name: "Start", exact: true });
  await timeline.locator('[data-clip="orbit"]').dblclick();
  await expect(live).toHaveAttribute(
    "src",
    /composition=compositions%2Forbit\.html/,
  );
  await expect(timeline.locator("[data-clip]")).toHaveCount(0);
  await expect(
    live.contentFrame().locator('[id="planet"]').first(),
  ).toBeVisible();
  await expect(start).toHaveCount(0);

  await page.keyboard.press("Escape");
  await timeline.locator('[data-clip="orbit"]').click();
  await page.keyboard.press("x");
  await expect(timeline.locator("[data-clip]")).toHaveCount(0);
  await expect(start.getByRole("heading")).toHaveText("Add your footage");
});
