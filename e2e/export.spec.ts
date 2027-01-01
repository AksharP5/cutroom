import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "./fixtures";
import { shownFrames } from "./timeline-picks";
import { createPositionProject } from "./position-helpers";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { ExportJobSchema, ResolveExportSchema } from "../src/shared/export";

/** A one-second 320x240 composition with one picture clip, and the page's uncaught errors. */
async function exportable(page: Page, request: APIRequestContext) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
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

  const created = await request.post("/api/cutroom/projects", {
    data: {
      name: "Export proof",
      width: 320,
      height: 240,
      duration: 1,
    },
  });
  expect(created.status()).toBe(201);
  const project = ProjectSchema.parse(await created.json());
  const source = SourceSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/source`)
    ).json(),
  );
  const written = await request.put(
    `/api/cutroom/projects/${project.id}/source`,
    {
      data: {
        path: "index.html",
        expectedVersion: source.version,
        content:
          '<!doctype html><html><head><meta charset="UTF-8"><style>html,body{margin:0;background:#17222b}main{position:relative;width:320px;height:240px}.clip{position:absolute;inset:0;background:#ed9a72}</style></head><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-duration="1"><div id="picture" class="clip" data-start="0" data-duration="1" data-track-index="0"></div></main></body></html>',
      },
    },
  );
  expect(written.ok()).toBeTruthy();
  return { project, errors };
}

/** Replaces the project's picture with one synced camera and screen take. */
async function useScenes(projectPath: string) {
  const size = { width: 320, height: 240 };
  for (const [file, color] of [
    ["camera", "red"],
    ["screen", "blue"],
  ]) {
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=${color}:s=320x240:r=30:d=1`,
      join(projectPath, `${file}.mp4`),
    ]);
  }
  await writeFile(
    join(projectPath, "cutroom.json"),
    JSON.stringify({
      schemaVersion: 2,
      annotations: [],
      transcripts: [],
      timelines: {
        "index.html": {
          tracks: [],
          markers: [],
          range: { in: null, out: null },
          sources: {
            "camera.mp4": { role: "camera", size },
            "screen.mp4": { role: "screen", size },
          },
        },
      },
    }),
  );
  await writeFile(
    join(projectPath, "index.html"),
    `<main data-composition-id="main" data-width="320" data-height="240" data-duration="1" data-fps="30" data-no-timeline>
    <video muted id="screen" src="screen.mp4" data-start="0" data-duration="1" data-track-index="0" data-link="take" data-hidden data-cutroom-scene="camera"></video>
    <video muted id="camera" src="camera.mp4" data-start="0" data-duration="1" data-track-index="1" data-link="take" data-cutroom-scene="camera"></video>
  </main>`,
  );
}

/** Holds the first matching POST until it is released. */
async function holdPost(page: Page, url: string) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(url, async (route) => {
    if (route.request().method() === "POST") await gate;
    await route.continue();
  });
  return release;
}

async function expectEncoded(path: string, duration = 1) {
  const bytes = await readFile(path);
  expect(bytes.subarray(4, 8).toString("ascii")).toBe("ftyp");

  const { stdout } = await promisify(execFile)("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,width,height:format=duration",
    "-of",
    "json",
    path,
  ]);
  const encoded = z
    .object({
      streams: z.array(
        z.object({
          codec_type: z.string(),
          width: z.number().optional(),
          height: z.number().optional(),
        }),
      ),
      format: z.object({ duration: z.string() }),
    })
    .parse(JSON.parse(stdout));
  expect(
    encoded.streams.find((stream) => stream.codec_type === "video"),
  ).toMatchObject({ width: 320, height: 240 });
  expect(Number(encoded.format.duration)).toBeCloseTo(duration, 1);
}

test("the dialog and MCP set the exported GIF's loop count and background", async ({
  page,
  request,
  baseURL,
}, info) => {
  const { project } = await exportable(page, request);
  const index = join(project.path, "index.html");
  const html = await readFile(index, "utf8");
  await writeFile(index, html.replace("inset:0", "inset:40px"));
  const fileLoop = async (path: string) => {
    const gif = await readFile(path);
    const app = gif.indexOf(Buffer.from("\x21\xff\x0bNETSCAPE2.0", "latin1"));
    expect(app).toBeGreaterThan(0);
    return gif.readUInt16LE(app + 16);
  };
  /** The alpha of the corner, which the clip leaves empty. */
  const cornerAlpha = async (path: string) => {
    const { stdout } = await promisify(execFile)(
      "ffmpeg",
      [
        ...["-v", "error", "-i", path, "-vf", "crop=1:1:0:0"],
        ...["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
      ],
      { encoding: "buffer" },
    );
    return stdout[3];
  };
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  const count = dialog.getByRole("spinbutton", { name: "Loop count" });
  await expect(count).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: /^GIF/ }).click();
  await expect(count).toHaveValue("0");
  const submit = dialog.getByRole("button", { name: "Export GIF" });
  await count.fill("65536");
  await expect(submit).toBeDisabled();
  await count.fill("3");
  await expect(submit).toBeEnabled();
  const transparent = dialog.getByRole("checkbox", {
    name: "Transparent background",
  });
  await expect(transparent).not.toBeChecked();
  await transparent.check();
  await dialog.screenshot({ path: info.outputPath("gif-loop.png") });
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await submit.click();
  const { outputPath } = z
    .object({ outputPath: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 40_000 });
  expect(await fileLoop(outputPath)).toBe(3);
  expect(await cornerAlpha(outputPath)).toBe(0);

  const origin = z.url().parse(baseURL);
  const client = new Client({ name: "gif-loop-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", origin), {
      requestInit: { headers: { origin: new URL(origin).origin } },
    }),
  );
  try {
    const call = (gifLoop: number) =>
      client.callTool({
        name: "export_start",
        arguments: { projectId: project.id, format: "gif", gifLoop },
      });
    expect((await call(1.5)).isError).toBe(true);
    const job = z
      .object({
        structuredContent: z.object({
          result: z.object({ jobId: z.string(), outputPath: z.string() }),
        }),
      })
      .parse(await call(7)).structuredContent.result;
    await expect
      .poll(
        async () =>
          ExportJobSchema.parse(
            await (await request.get(`/api/render/${job.jobId}`)).json(),
          ).status,
        { timeout: 40_000 },
      )
      .toBe("complete");
    expect(await fileLoop(job.outputPath)).toBe(7);
    expect(await cornerAlpha(job.outputPath)).toBe(255);
  } finally {
    await client.close();
  }
});

test("the dialog exports a folder for DaVinci Resolve with its layers rendered", async ({
  page,
  request,
}, info) => {
  const { project, errors } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  await page.keyboard.press("Home");
  for (let frame = 0; frame < 7; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("i");
  for (let frame = 7; frame < 16; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("o");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog.getByRole("radio", { name: "In to out" })).toBeChecked();
  await dialog.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: /^DaVinci Resolve/ }).click();
  const button = dialog.getByRole("button", { name: "Export for Resolve" });
  const guidance = dialog.getByRole("status").filter({
    hasText:
      "A DaVinci Resolve export covers the whole timeline. Choose Whole timeline, or pick another format to export In to out.",
  });
  await expect(guidance).toBeVisible();
  await expect(button).toBeDisabled();
  await dialog.screenshot({
    path: info.outputPath("resolve-marked-after.png"),
  });
  await dialog.getByRole("radio", { name: "Whole timeline" }).check();
  await expect(guidance).toHaveCount(0);
  await expect(button).toBeEnabled();
  // A Resolve export takes the whole timeline at its own rate, and names its own folder.
  await expect(dialog.getByRole("textbox", { name: "File name" })).toHaveCount(
    0,
  );
  await expect(
    dialog.getByRole("combobox", { name: "Frame rate" }),
  ).toHaveCount(0);
  await dialog
    .getByRole("checkbox", { name: "Copy media into the folder" })
    .check();
  await dialog.screenshot({ path: info.outputPath("resolve-options.png") });
  const exported = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/export"),
    { timeout: 60_000 },
  );
  await button.click();
  const response = await exported;
  expect(response.request().postDataJSON()).toMatchObject({
    range: "timeline",
  });
  const body: unknown = await response.json();
  expect(response.ok(), JSON.stringify(body)).toBe(true);
  const result = ResolveExportSchema.parse(body);
  await expect(dialog).toContainText("Ready for Resolve.", { timeout: 60_000 });
  await expect(dialog).toContainText("Resolve 21.1.2 or later");
  await expect(dialog).toContainText(result.outputPath);
  await expect(dialog).toContainText("Layers/V1.mov");
  await dialog.screenshot({ path: info.outputPath("resolve-done.png") });
  // The picture is an HTML element, so V1 renders as a ProRes layer the timeline cuts from.
  const fcpxml = await readFile(result.timeline, "utf8");
  expect(fcpxml).toMatch(/<sequence [^>]*duration="1s"/);
  expect(fcpxml).toContain("Layers/V1.mov");
  const { stdout } = await promisify(execFile)("ffprobe", [
    ...["-v", "error", "-select_streams", "v:0"],
    ...["-show_entries", "stream=codec_name,pix_fmt", "-of", "csv=p=0"],
    join(result.outputPath, "Layers", "V1.mov"),
  ]);
  expect(stdout.trim()).toMatch(/^prores,yuva444p/);
  await dialog.getByRole("button", { name: "New export", exact: true }).click();
  const renders = dialog.getByRole("region", { name: "Renders" });
  await expect(renders.getByRole("listitem")).toHaveCount(1);
  await expect(
    renders.getByText("Export proof Resolve", { exact: true }),
  ).toBeVisible();
  await expect(renders.getByRole("button", { name: "Delete" })).toHaveCount(0);
  await renders.screenshot({ path: info.outputPath("resolve-renders.png") });
  expect(errors).toEqual([]);
});

test("Export waits for edits, continues when hidden and opens the completed MP4", async ({
  page,
  request,
}, testInfo) => {
  const { project, errors } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(
    page
      .getByRole("region", { name: "Timeline" })
      .locator('[data-clip="picture"]'),
  ).toBeVisible();

  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/commands", async (route) => {
    await gate;
    await route.fulfill({ response: await route.fetch() });
  });
  // Hold a resize at the network boundary: the picture shows 1.5s, disk still holds 1s.
  const clip = page.locator('[data-clip="picture"]');
  const box = await clip.boundingBox();
  if (!box) throw new Error("The picture has no bounds.");
  const ppf = await page
    .locator(".tl-grid")
    .evaluate((grid) => Number(grid.style.getPropertyValue("--ppf")));
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width - 2 + 15 * ppf,
    box.y + box.height / 2,
    { steps: 10 },
  );
  await page.mouse.up();
  await expect.poll(async () => (await shownFrames(clip)).duration).toBe(45);
  let renders = 0;
  page.on("request", (sent) => {
    if (sent.method() === "POST" && sent.url().endsWith("/render")) renders++;
  });

  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "Export MP4", exact: true }).click();
  await expect(
    page.getByRole("progressbar", { name: "Export progress" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Stop", exact: true }),
  ).toBeDisabled();
  await expect(page.locator(".export-indicator")).toHaveAccessibleName(
    /^Exporting/,
  );
  await page.waitForTimeout(250);
  expect(renders).toBe(0);
  release();

  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Export complete", exact: true }),
  ).toBeVisible({ timeout: 45_000 });
  await page
    .getByRole("button", { name: "Export complete", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText("Finished");
  const popup = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open", exact: true }).click();
  const video = await popup;
  await expect(video.locator("video")).toBeVisible();
  await video.close();
  const path = testInfo.outputPath("export.mp4");
  const exported = await request.get(`/api/render/${jobId}/download`);
  await writeFile(path, await exported.body());
  await expectEncoded(path, 1.5);
  await expect(page.getByRole("dialog")).toContainText("Checked 45 frames.");
  await expect(page.getByRole("dialog")).toContainText(
    "No single-frame flashes detected.",
  );
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Export", exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("an export finished while hidden does not stay on the next project's Export", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  const { project: other } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "Export MP4", exact: true }).click();
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Export complete", exact: true }),
  ).toBeVisible({ timeout: 45_000 });

  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.locator(`.home-project[data-project="${other.id}"]`).click();
  await expect(page).toHaveURL(new RegExp(other.id));
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(
    page
      .getByRole("dialog", { name: "Export" })
      .getByRole("button", { name: "Export MP4", exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("a Resolve export left running in another project keeps its error, then its result", async ({
  page,
  request,
}, info) => {
  const { project, errors } = await exportable(page, request);
  const { project: other } = await exportable(page, request);
  const folder = join(project.path, "Unplugged");
  await mkdir(folder);
  const url = `**/api/projects/${project.id}/export`;
  let release = () => {};
  await page.route(url, async (route) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await route.continue();
  });
  const open = async (id: string) => {
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator(`.home-project[data-project="${id}"]`).click();
    await expect(page).toHaveURL(new RegExp(id));
    await page.locator(".export-indicator").click();
  };
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const mp4 = dialog.getByRole("button", { name: "Export MP4", exact: true });
  const format = dialog.getByRole("combobox", { name: "Format" });
  const submit = dialog.getByRole("button", { name: "Export for Resolve" });
  const exportThenLeave = async () => {
    const sent = page.waitForRequest(url);
    await submit.click();
    await sent;
    await expect(dialog).toContainText("Writing the Resolve folder.");
    await dialog.getByRole("button", { name: "Hide", exact: true }).click();
    await open(other.id);
    await expect(mp4).toBeVisible();
    await dialog.getByRole("button", { name: "Close dialog" }).click();
  };

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await format.click();
  await page.getByRole("option", { name: /^DaVinci Resolve/ }).click();
  await dialog.getByLabel("Folder", { exact: true }).fill(folder);
  await exportThenLeave();
  await rm(folder, { recursive: true });
  const refused = page.waitForResponse(url);
  release();
  expect((await refused).status()).toBe(400);
  await open(project.id);
  await dialog.screenshot({ path: info.outputPath("left-error.png") });
  await expect(dialog.getByRole("alert")).toHaveText(
    "The output folder does not exist.",
  );

  await exportThenLeave();
  const exported = page.waitForResponse(url, { timeout: 60_000 });
  release();
  const { outputPath } = ResolveExportSchema.parse(
    await (await exported).json(),
  );
  await open(project.id);
  await dialog.screenshot({ path: info.outputPath("left-result.png") });
  await expect(dialog).toContainText("Ready for Resolve.");
  await expect(dialog).toContainText(outputPath);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(mp4).toBeVisible();
  expect(errors).toEqual([]);
});

test("Multiple keeps the chosen angles and overlays until New export", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  await useScenes(project.path);
  await page.goto(`/#project/${project.id}`);
  const open = page.getByRole("button", { name: "Export", exact: true });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const scene = dialog.getByRole("combobox", { name: "Scene" });
  const chooseMultiple = async () => {
    await scene.click();
    await page.getByRole("option", { name: "Multiple" }).click();
  };
  await chooseMultiple();
  const camera = dialog.getByRole("checkbox", { name: "Camera", exact: true });
  const overlays = dialog.getByRole("checkbox", { name: /B-roll/ });
  await camera.uncheck();
  await overlays.uncheck();
  const submit = dialog.getByRole("button", { name: "Export MP4" });
  const sent = page.waitForRequest(`**/api/projects/${project.id}/render`);
  await submit.click();
  expect((await sent).postDataJSON()).toMatchObject({
    cutroom: { angles: ["cut", "screen"], includeOverlays: false },
  });
  const rows = dialog.locator(".export-angle-result");
  await expect(rows.locator("strong")).toHaveText(["As cut", "Screen"]);
  await expect(rows.getByRole("link", { name: "Open" })).toHaveCount(2, {
    timeout: 45_000,
  });
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await open.click();
  await expect(scene).toHaveText("Multiple");
  await expect(camera).not.toBeChecked();
  await expect(overlays).not.toBeChecked();
  await submit.click();
  await dialog
    .getByRole("button", { name: "New export", exact: true })
    .click({ timeout: 45_000 });
  await expect(scene).toHaveText("As cut");
  await chooseMultiple();
  await expect(camera).toBeChecked();
  await expect(overlays).toBeChecked();
  expect(errors).toEqual([]);
});

test("New export after Hide takes the viewer's current title and keeps a value typed in the dialog", async ({
  page,
  request,
}, info) => {
  const { project, errors } = await exportable(page, request);
  const variables = [
    { id: "title", type: "string", label: "Title", default: "Untitled" },
    { id: "place", type: "string", label: "Place", default: "Nowhere" },
  ];
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html data-composition-variables='${JSON.stringify(variables)}'><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-duration="1"><div id="picture" class="clip" data-start="0" data-duration="1" data-track-index="0"><b data-var-text="title">Untitled</b> <i data-var-text="place">Nowhere</i></div></main></body></html>`,
  );
  const preview = async (title: string) => {
    const response = await request.put(
      `/api/cutroom/projects/${project.id}/variables/preview`,
      { data: { composition: "index.html", values: { title } } },
    );
    expect(response.ok(), await response.text()).toBe(true);
  };
  await preview("Episode 1");
  await page.goto(`/#project/${project.id}`);
  const inspected = page
    .getByRole("complementary", { name: "Inspector" })
    .getByRole("textbox", { name: "Title", exact: true });
  await expect(inspected).toHaveValue("Episode 1");

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const title = dialog.getByRole("textbox", { name: "Title", exact: true });
  const place = dialog.getByRole("textbox", { name: "Place", exact: true });
  await expect(title).toHaveValue("Episode 1");
  await place.fill("Lisbon");
  const submit = dialog.getByRole("button", { name: "Export MP4" });
  await submit.click();
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await preview("Episode 2");
  await expect(inspected).toHaveValue("Episode 2");
  await page
    .getByRole("button", { name: "Export complete", exact: true })
    .click({ timeout: 45_000 });
  await dialog.getByRole("button", { name: "New export", exact: true }).click();
  await dialog.screenshot({ path: info.outputPath("title.png") });
  await expect(title).toHaveValue("Episode 2");
  await expect(place).toHaveValue("Lisbon");
  const sent = page.waitForRequest(`**/api/projects/${project.id}/render`);
  await submit.click();
  expect((await sent).postDataJSON()).toMatchObject({
    variables: { title: "Episode 2", place: "Lisbon" },
  });
  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  expect(errors).toEqual([]);
});

test("a one-camera export that fails while hidden retries with the same Scene", async ({
  page,
  request,
}, info) => {
  const { project, errors } = await exportable(page, request);
  await useScenes(project.path);
  const folder = join(project.path, "Unplugged");
  await mkdir(folder);
  const release = await holdPost(page, `**/api/projects/${project.id}/render`);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const scene = dialog.getByRole("combobox", { name: "Scene" });
  const overlays = dialog.getByRole("checkbox", { name: /B-roll/ });
  await scene.click();
  await page.getByRole("option", { name: "Camera", exact: true }).click();
  await overlays.uncheck();
  await dialog.getByLabel("Folder", { exact: true }).fill(folder);
  const submit = dialog.getByRole("button", { name: "Export MP4" });
  await submit.click();
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await rm(folder, { recursive: true });
  release();
  const failed = page.getByRole("button", {
    name: "Export failed",
    exact: true,
  });
  await expect(failed).toBeVisible();
  await mkdir(folder);
  await failed.click();
  await dialog.screenshot({ path: info.outputPath("scene.png") });
  await expect(scene).toHaveText("Camera");
  await expect(overlays).not.toBeChecked();
  const sent = page.waitForRequest(`**/api/projects/${project.id}/render`);
  await submit.click();
  expect((await sent).postDataJSON()).toMatchObject({
    cutroom: { scene: "camera", includeOverlays: false },
  });
  // Once it finishes, the next export starts from the cut again.
  await dialog
    .getByRole("button", { name: "New export", exact: true })
    .click({ timeout: 45_000 });
  await expect(scene).toHaveText("As cut");
  expect(errors).toEqual([]);
});

test("the Export button follows a hidden Resolve export through every layer, and Stop ends all of it", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  const layer = (id: string, track: number) =>
    `<div id="${id}" data-start="0" data-duration="3" data-track-index="${track}" style="position:absolute;top:${track * 80}px;width:200px;height:60px;background:#ed9a72"></div>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body style="margin:0"><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="3">${layer("one", 0)}${layer("two", 1)}</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="two"]')).toBeVisible();
  const button = page.locator(".export-indicator");
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: /^DaVinci Resolve/ }).click();
  const submit = dialog.getByRole("button", { name: "Export for Resolve" });
  const labels = await button.evaluateHandle((element) => {
    const seen: string[] = [];
    new MutationObserver(() =>
      seen.push(element.getAttribute("aria-label") ?? ""),
    ).observe(element, { attributeFilter: ["aria-label"] });
    return seen;
  });
  await submit.click();
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(button).toHaveAccessibleName("Export complete", {
    timeout: 45_000,
  });
  const shown = await labels.jsonValue();
  expect(shown.pop()).toBe("Export complete");
  const measured = shown.slice(shown.lastIndexOf("Exporting") + 1);
  const percents = measured.map((label) =>
    Number(/^Exporting (\d+)%$/.exec(label)?.[1]),
  );
  expect(percents.length).toBeGreaterThan(2);
  expect(percents).toEqual(percents.toSorted((a, b) => a - b));
  await button.click();
  await expect(dialog).toContainText("Ready for Resolve.");
  await dialog.getByRole("button", { name: "New export", exact: true }).click();

  const renders = join(project.path, "renders");
  const finished = await readdir(renders);
  await submit.click();
  await expect(dialog).toContainText("Rendering layer 1 of 2");
  await dialog.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(submit).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(button).toHaveText("Export");
  expect(await readdir(renders)).toEqual(finished);
  expect(errors).toEqual([]);
});

test("a Resolve export with nothing to render shows no percentage", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30:d=4"],
    ...["-f", "lavfi", "-i", "sine=d=4", "-pix_fmt", "yuv420p"],
    ...["-shortest", join(project.path, "talk.mp4")],
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4"><video id="talk" src="talk.mp4" data-start="0" data-duration="4" data-track-index="0" data-has-audio="true"></video></main></body></html>',
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="talk"]')).toBeVisible();
  const button = page.locator(".export-indicator");
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: /^DaVinci Resolve/ }).click();
  const labels = await button.evaluateHandle((element) => {
    const seen: string[] = [];
    new MutationObserver(() =>
      seen.push(element.getAttribute("aria-label") ?? ""),
    ).observe(element, { attributeFilter: ["aria-label"] });
    return seen;
  });
  await dialog.getByRole("button", { name: "Export for Resolve" }).click();
  await expect(button).toHaveAccessibleName("Export complete", {
    timeout: 45_000,
  });
  expect(await labels.jsonValue()).toEqual(["Exporting", "Export complete"]);
  expect(errors).toEqual([]);
});

test("a hidden Resolve export keeps its error, then its result", async ({
  page,
  request,
}, info) => {
  const { project, errors } = await exportable(page, request);
  const folder = join(project.path, "Unplugged");
  await mkdir(folder);
  const url = `**/api/projects/${project.id}/export`;
  let release = await holdPost(page, url);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: /^DaVinci Resolve/ }).click();
  const location = dialog.getByLabel("Folder", { exact: true });
  await location.fill(folder);
  const submit = dialog.getByRole("button", { name: "Export for Resolve" });
  const hide = async () => {
    await expect(dialog).toContainText("Writing the Resolve folder.");
    await dialog.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };
  const reopen = () => page.locator(".export-indicator").click();

  await submit.click();
  await hide();
  await rm(folder, { recursive: true });
  const refused = page.waitForResponse(url);
  release();
  expect((await refused).status()).toBe(400);
  await mkdir(folder);
  await reopen();
  await dialog.screenshot({ path: info.outputPath("resolve-error.png") });
  await expect(dialog.getByRole("alert")).toHaveText(
    "The output folder does not exist.",
  );
  await expect(location).toHaveValue(folder);

  await page.unroute(url);
  release = await holdPost(page, url);
  await submit.click();
  await hide();
  const exported = page.waitForResponse(url, { timeout: 60_000 });
  release();
  const { outputPath } = ResolveExportSchema.parse(
    await (await exported).json(),
  );
  await reopen();
  await dialog.screenshot({ path: info.outputPath("resolve-result.png") });
  await expect(dialog).toContainText("Ready for Resolve.");
  await expect(dialog).toContainText(outputPath);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await reopen();
  await expect(
    dialog.getByRole("button", { name: "Export MP4", exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("two default exports choose distinct names, show size and keep the tool row still", async ({
  page,
  request,
}, testInfo) => {
  const { project, errors } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  const tools = page.getByRole("toolbar", { name: "Project", exact: true });
  const positions = () =>
    tools.locator(":scope > button").evaluateAll((buttons) =>
      buttons.map((button) => ({
        x: button.getBoundingClientRect().x,
        width: button.getBoundingClientRect().width,
      })),
    );
  const before = await positions();
  const paths: string[] = [];
  for (const filename of ["Export proof.mp4", "Export proof 2.mp4"]) {
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export", exact: true });
    await expect(dialog.getByLabel("File name", { exact: true })).toHaveValue(
      filename.replace(/\.mp4$/, ""),
    );
    const started = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/render"),
    );
    await dialog
      .getByRole("button", { name: "Export MP4", exact: true })
      .click();
    const { jobId, outputPath } = z
      .object({ jobId: z.string(), outputPath: z.string() })
      .parse(await (await started).json());
    paths.push(outputPath);
    await expect(dialog).toContainText(
      filename === "Export proof.mp4"
        ? "Finished"
        : "Saved as Export proof 2.mp4 because Export proof.mp4 already exists.",
      { timeout: 45_000 },
    );
    await expect(dialog).toContainText("Finished");
    await expect(dialog).not.toContainText(/Encoding frame/);
    const size = (await stat(outputPath)).size;
    expect(size).toBeGreaterThan(0);
    await expect(dialog).toContainText(
      new Intl.NumberFormat(undefined, {
        style: "unit",
        unit: "kilobyte",
        maximumFractionDigits: 1,
      }).format(size / 1000),
    );
    expect(await positions()).toEqual(before);
    const result = await request.get(`/api/render/${jobId}/download`);
    const saved = testInfo.outputPath(filename);
    await writeFile(saved, await result.body());
    await expectEncoded(saved);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Export", exact: true }),
    ).toBeFocused();
    expect(await positions()).toEqual(before);
  }
  expect(new Set(paths).size).toBe(2);
  expect(errors).toEqual([]);
});

test("changing the export folder refreshes the suggested name and preserves a typed name", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  const chosen = join(project.path, "chosen");
  await mkdir(chosen);
  await writeFile(join(chosen, "Export proof.mp4"), "previous export");
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const filename = page.getByLabel("File name", { exact: true });
  await expect(page.getByRole("button", { name: "Export MP4" })).toBeEnabled();
  await page.getByLabel("Folder", { exact: true }).fill(chosen);
  await expect(filename).toHaveValue("Export proof 2");
  await filename.fill("My name");
  await page.getByLabel("Folder", { exact: true }).fill(project.path);
  await expect(page.getByRole("button", { name: "Export MP4" })).toBeEnabled();
  await expect(filename).toHaveValue("My name");
});

test("edits save while a hidden Resolve export runs", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  const url = `**/api/projects/${project.id}/export`;
  let release = () => {};
  await page.route(url, async (route) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await route.continue();
  });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: /^DaVinci Resolve/ }).click();
  const sent = page.waitForRequest(url);
  await dialog.getByRole("button", { name: "Export for Resolve" }).click();
  await sent;
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await page.keyboard.press("m");
  await expect
    .poll(() => readFile(join(project.path, "cutroom.json"), "utf8"))
    .toMatch(/"markers":\s*\[\s*\{/);
  const exported = page.waitForResponse(url, { timeout: 60_000 });
  release();
  expect((await exported).ok()).toBe(true);
  expect(errors).toEqual([]);
});

test("Export reports a refused pending edit instead of rendering the saved version", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/commands", async (route) => {
    await gate;
    await route.fulfill({
      status: 422,
      json: { error: "The pending edit was refused." },
    });
  });
  // A range edit is optimistic too, and uses the same queue as a gesture.
  await page.getByRole("region", { name: "Viewer" }).click();
  await page.keyboard.press("i");
  await expect(page.locator(".tl-bracket.in")).toHaveAttribute(
    "style",
    /--f: 0\b/,
  );
  let renders = 0;
  page.on("request", (sent) => {
    if (sent.method() === "POST" && sent.url().endsWith("/render")) renders++;
  });
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "Export MP4", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Stop", exact: true }),
  ).toBeDisabled();
  release();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "The pending edit was refused.",
  );
  await expect(
    page.getByRole("button", { name: "Export MP4", exact: true }),
  ).toBeEnabled();
  expect(renders).toBe(0);
});

test("a folder failure keeps the export settings and offers the original error", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  const locked = join(project.path, "Read-only exports");
  await mkdir(locked);
  await chmod(locked, 0o555);
  try {
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator('[data-clip="picture"]')).toBeVisible();
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export" });
    const location = dialog.getByLabel("Folder", { exact: true });
    const filename = dialog.getByLabel("File name", { exact: true });
    const start = dialog.getByRole("button", {
      name: "Export MP4",
      exact: true,
    });
    await location.fill(locked);
    await filename.fill("Review copy");
    await start.click();
    await expect(dialog.getByRole("alert")).toHaveText(
      "Cutroom cannot write to this folder. Choose another location.",
    );
    await expect(location).toHaveAttribute("aria-invalid", "true");
    await expect(filename).toHaveValue("Review copy");
    await dialog.getByText("Details", { exact: true }).click();
    await expect(dialog.getByText(/EACCES:.*mkdtemp/)).toBeVisible();

    await location.fill(join(locked, "Missing"));
    await expect(dialog.getByRole("alert")).toHaveText(
      "This folder does not exist. Choose another location.",
    );
    await expect(location).toHaveAttribute("aria-invalid", "true");
    const folderWell = dialog.locator(".export-folder-well");
    const restShadow = await folderWell.evaluate(
      (el) => getComputedStyle(el).boxShadow,
    );
    const dangerColor = await folderWell.evaluate((el) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--danger)";
      el.parentElement?.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    expect(restShadow).toContain(dangerColor);
    await location.hover();
    const hoverShadow = await folderWell.evaluate(
      (el) => getComputedStyle(el).boxShadow,
    );
    expect(hoverShadow).toContain(dangerColor);
  } finally {
    await chmod(locked, 0o755);
  }
});

test("Location initializes before accepting edits and keeps the typed destination", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    `**/api/cutroom/projects/${project.id}/export-defaults?*`,
    async (route) => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    },
  );
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const location = page
    .getByRole("dialog")
    .getByLabel("Folder", { exact: true });
  await expect(location).toBeDisabled();
  release();
  await expect(location).toBeEnabled();
  await location.fill(project.path);
  await page
    .getByRole("dialog")
    .getByLabel("File name", { exact: true })
    .fill("My cut.mp4");
  await expect(location).toHaveValue(project.path);
});

test("WAV exports deliver the marked mix at the chosen loudness without raising the stems", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Radio", width: 320, height: 240, duration: 5 },
    `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="5"><audio id="bed" src="bed.wav" data-start="0" data-duration="5" data-track-index="0"></audio></main>`,
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='sin(2*PI*440*t)*if(between(t,1,3),0.04,0.4)+if(between(t,2,2.002),0.85*sin(2*PI*1000*t),0)':d=5:s=48000",
    join(project.path, "bed.wav"),
  ]);
  const path = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const saved = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [{ type: "setRange", in: 30, out: 90 }],
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: "WAV, sound only" }).click();
  await expect(
    dialog.getByRole("combobox", { name: "Frame rate" }),
  ).toHaveCount(0);
  await dialog.getByRole("checkbox", { name: "Stems" }).check();
  await dialog.getByRole("combobox", { name: "Loudness" }).click();
  await page.getByRole("option", { name: "-16 LUFS" }).click();
  await dialog.getByRole("button", { name: "Export WAV" }).click();
  await expect(dialog).toContainText("Finished", { timeout: 30_000 });
  const stem = join(project.path, "renders/Radio");
  await expect(dialog).toContainText(`${stem} music.wav`);
  const measure = async (file: string) => {
    const { stderr } = await promisify(execFile)("ffmpeg", [
      "-i",
      file,
      "-af",
      "ebur128=peak=true:framelog=verbose",
      "-f",
      "null",
      "-",
    ]);
    return {
      lufs: Number(/I:\s+(-?[\d.]+) LUFS/.exec(stderr)?.[1]),
      peak: Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(stderr)?.[1]),
    };
  };
  const mix = await measure(`${stem}.wav`);
  expect(mix.lufs).toBeCloseTo(-16, 0);
  expect(mix.peak).toBeLessThanOrEqual(-1);
  expect((await measure(`${stem} music.wav`)).lufs).toBeLessThan(-25);
  const opened = await request.get(
    (await dialog.getByRole("link", { name: "Open" }).getAttribute("href"))!,
  );
  expect((await opened.body()).equals(await readFile(`${stem}.wav`))).toBe(
    true,
  );
});

test("a flash in a retimed export seeks to the marked timeline frame", async ({
  page,
  request,
  baseURL,
}, info) => {
  const project = await createPositionProject(
    request,
    { name: "Night sky", width: 320, height: 240, duration: 3 },
    `<main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="3" data-no-timeline>
      <video id="sky" src="sky.mp4" data-start="0" data-duration="3" data-track-index="0" muted style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
    </main>`,
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=skyblue:s=320x240:r=30:d=3,drawbox=color=black:t=fill:enable='eq(n,40)'",
    "-c:v",
    "libx264",
    join(project.path, "sky.mp4"),
  ]);
  const path = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const saved = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [{ type: "setRange", in: 15, out: 75 }],
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await dialog.getByRole("combobox", { name: "Frame rate" }).click();
  await page.getByRole("option", { name: "24 fps", exact: true }).click();
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  const flash = dialog.getByRole("button", {
    name: "Possible flash at 00:00:01:08",
  });
  await expect(flash).toBeVisible({ timeout: 40_000 });
  await expect(dialog).toContainText("Checked 48 frames.");
  await dialog.screenshot({ path: info.outputPath("flash.png") });
  const client = new Client({ name: "readback", version: "1" });
  const origin = z.url().parse(baseURL);
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", origin), {
      requestInit: { headers: { origin: new URL(origin).origin } },
    }),
  );
  try {
    const status = z
      .object({ structuredContent: z.object({ result: ExportJobSchema }) })
      .parse(
        await client.callTool({
          name: "export_status",
          arguments: { projectId: project.id },
        }),
      ).structuredContent.result;
    expect(status).toMatchObject({
      status: "complete",
      range: { start: 12, end: 60 },
      checks: {
        status: "complete",
        frames: 48,
        expectedFrames: 48,
        flashes: [32],
        fps: { num: 24, den: 1 },
      },
    });
  } finally {
    await client.close();
  }
  await flash.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:01:10",
  );
});

test("Export writes chapters and clipped captions beside the marked video", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const project = await createPositionProject(
    request,
    { name: "Field notes", width: 320, height: 240, duration: 40 },
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="40"><audio id="talk" src="talk.wav" data-start="0" data-duration="40" data-track-index="0"></audio></main></body></html>`,
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=duration=40",
    join(project.path, "talk.wav"),
  ]);
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.wav",
      format: "srt",
      text: "1\n00:00:01,500 --> 00:00:03,250\nFirst\n\n2\n00:00:33,750 --> 00:00:36,000\nLast\n",
    },
  });
  const { id } = z.object({ id: z.string() }).parse(await imported.json());
  const added = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId: id, style: "plain" },
  });
  expect(added.ok(), await added.text()).toBe(true);
  const view = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const saved = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: view.revision,
      commands: [
        { type: "setRange", in: 60, out: 1050 },
        { type: "setMarker", frame: 0, name: "Before" },
        { type: "setMarker", frame: 60, name: "Opening" },
        { type: "setMarker", frame: 360, name: "Kit" },
        { type: "setMarker", frame: 660, name: "Walk" },
        { type: "setMarker", frame: 1050, name: "After" },
      ],
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const chapters = dialog.getByRole("checkbox", { name: "Chapters file" });
  await dialog.getByRole("radio", { name: "Whole timeline" }).click();
  await expect(chapters).toBeDisabled();
  await expect(chapters).toHaveAccessibleDescription(/10 seconds/);
  await dialog.getByRole("radio", { name: "In to out" }).click();
  await chapters.check();
  await dialog.getByRole("checkbox", { name: "Captions file" }).check();
  await dialog.getByLabel("File name", { exact: true }).fill("Walk.v1");
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  await expect(dialog).toContainText("Finished", { timeout: 90_000 });
  const stem = join(project.path, "renders/Walk.v1");
  await expect(dialog).toContainText(`${stem}.chapters.txt`);
  await expect(dialog).toContainText(`${stem}.srt`);
  expect(await readFile(`${stem}.chapters.txt`, "utf8")).toBe(
    "0:00 Opening\n0:10 Kit\n0:20 Walk\n",
  );
  expect(await readFile(`${stem}.srt`, "utf8")).toBe(
    "1\n00:00:00,000 --> 00:00:01,250\nFirst\n\n2\n00:00:31,750 --> 00:00:33,000\nLast\n",
  );
});

test("Export opened before the timeline loads submits the saved marks", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  const path = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const saved = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: view.revision,
      commands: [{ type: "setRange", in: 5, out: 15 }],
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);

  const timeline = Promise.withResolvers<void>();
  await page.route(`**${path}/timeline`, async (route) => {
    await timeline.promise;
    await route.continue();
  });
  await page.route("**/render", (route) => route.abort());
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const start = dialog.getByRole("button", { name: "Export MP4" });
  await expect(dialog.getByLabel("Folder", { exact: true })).toBeEnabled();
  await expect(start).toBeDisabled();
  await expect(
    dialog.getByRole("radio", { name: "Whole timeline" }),
  ).toBeDisabled();
  timeline.resolve();
  await expect(dialog.getByRole("radio", { name: "In to out" })).toBeChecked();
  const render = page.waitForRequest("**/render");
  await start.click();
  expect((await render).postDataJSON()).toMatchObject({
    cutroom: { range: { start: 5, end: 15 } },
  });
});

test("Shift+8 defaults to marked frames and exports their exact duration", async ({
  page,
  request,
}, testInfo) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  await page.getByRole("region", { name: "Viewer" }).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowRight");
  // Park on frames 5 and 14, marking an inclusive ten-frame selection.
  await page.keyboard.press("Home");
  for (let frame = 0; frame < 5; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("i");
  for (let frame = 5; frame < 14; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("o");
  await page.keyboard.press("Shift+8");
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await expect(
    dialog.getByRole("radio", { name: "In to out", exact: true }),
  ).toBeChecked();
  await expect(dialog).toContainText("00:00:00:10");
  await dialog.getByLabel("File name", { exact: true }).fill("Marked cut.mp4");
  await dialog.getByLabel("Quality", { exact: true }).click();
  await dialog.getByRole("option", { name: "High", exact: true }).click();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  const result = await request.get(`/api/render/${jobId}/download`);
  const path = testInfo.outputPath("marked.mp4");
  await writeFile(path, await result.body());
  await expectEncoded(path, 10 / 30);
});

test("the dialog exports marked frames as a ProRes 4444 MOV at another frame rate", async ({
  page,
  request,
}, testInfo) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  await page.getByRole("region", { name: "Viewer" }).click();
  // Frames 5 to 14 at 30 fps: 0.167 s to 0.467 s, which holds frames 4 to 11 at 24 fps.
  await page.keyboard.press("Home");
  for (let frame = 0; frame < 5; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("i");
  for (let frame = 5; frame < 14; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("o");
  await page.keyboard.press("Shift+8");
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const filename = dialog.getByLabel("File name", { exact: true });
  await filename.fill("Overlay.mp4");
  await dialog.getByLabel("Format", { exact: true }).click();
  await dialog.getByRole("option", { name: /^MOV/ }).click();
  // A typed name keeps its words and takes the format's extension; ProRes has no quality tiers.
  await expect(filename).toHaveValue("Overlay");
  await expect(dialog.locator(".export-filename-ext")).toHaveText(".mov");
  await expect(dialog.getByLabel("Quality", { exact: true })).toHaveCount(0);
  await dialog.getByLabel("Frame rate", { exact: true }).click();
  await dialog.getByRole("option", { name: "24 fps", exact: true }).click();
  await expect(dialog.getByLabel("Size", { exact: true })).toContainText(
    "320 × 240",
  );
  await expect(dialog.getByLabel("Frame rate", { exact: true })).toContainText(
    "24 fps",
  );
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await dialog.getByRole("button", { name: "Export MOV", exact: true }).click();
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  const result = await request.get(`/api/render/${jobId}/download`);
  const path = testInfo.outputPath("Overlay.mov");
  await writeFile(path, await result.body());
  const { stdout } = await promisify(execFile)("ffprobe", [
    ...["-v", "error", "-count_frames", "-select_streams", "v:0"],
    ...["-show_entries", "stream=codec_name,profile,pix_fmt,r_frame_rate"],
    ...["-show_entries", "stream=nb_read_frames", "-of", "json", path],
  ]);
  expect(JSON.parse(stdout)).toMatchObject({
    streams: [
      {
        codec_name: "prores",
        profile: "4444",
        pix_fmt: expect.stringMatching(/^yuva444p/),
        r_frame_rate: "24/1",
        nb_read_frames: "8",
      },
    ],
  });
});

test("the dialog lists past renders and deletes one only after confirming", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const renders = dialog.getByRole("region", { name: "Renders" });
  // A project that has never exported shows no list.
  await expect(renders).toHaveCount(0);
  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  await dialog.getByRole("button", { name: "New export", exact: true }).click();
  await expect(renders.getByRole("listitem")).toHaveCount(1);
  await expect(renders).toContainText("Export proof.mp4");
  await expect(renders).toContainText("MP4");

  await renders
    .getByRole("button", { name: "Delete Export proof.mp4", exact: true })
    .click();
  await renders.getByRole("button", { name: "Keep", exact: true }).click();
  await expect(renders.getByRole("listitem")).toHaveCount(1);
  await renders
    .getByRole("button", { name: "Delete Export proof.mp4", exact: true })
    .click();
  await renders
    .getByRole("button", { name: "Delete file", exact: true })
    .click();
  await expect(renders).toHaveCount(0);
  const listed: unknown = await (
    await request.get(`/api/projects/${project.id}/exports`)
  ).json();
  expect(listed).toEqual({ renders: [] });
  expect(existsSync(join(project.path, "renders/Export proof.mp4"))).toBe(
    false,
  );
});

test("Cancel stops the real render and removes a named partial file", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await page.getByRole("button", { name: "Export MP4" }).click();
  const { jobId, outputPath } = z
    .object({ jobId: z.string(), outputPath: z.string() })
    .parse(await (await started).json());
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "Export cancelled. Partial output removed.",
  );
  expect(existsSync(outputPath)).toBe(false);
  expect((await request.get(`/api/render/${jobId}/download`)).status()).toBe(
    404,
  );
});

test("Export holds its place from settings to finished and reopens with its folder", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const close = dialog.getByRole("button", { name: "Close dialog" });
  const box = async (locator: Locator) => {
    const bounds = await locator.boundingBox();
    if (!bounds) throw new Error("The control has no bounds.");
    return bounds;
  };
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const exportButton = dialog.getByRole("button", { name: "Export MP4" });
  await expect(exportButton).toBeEnabled();
  await dialog.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  const location = dialog.getByLabel("Folder", { exact: true });
  const folder = await location.inputValue();
  const top = (await box(dialog)).y;
  const closeAt = await box(close);
  const started = await box(exportButton);
  await exportButton.click();

  const stop = dialog.getByRole("button", { name: "Stop", exact: true });
  const hide = dialog.getByRole("button", { name: "Hide", exact: true });
  await expect(hide).toBeVisible();
  expect((await box(dialog)).y).toBe(top);
  expect(await box(close)).toEqual(closeAt);
  // The next click where Export MP4 was can't land on Stop.
  const stopAt = await box(stop);
  expect(
    stopAt.x + stopAt.width < started.x ||
      stopAt.x > started.x + started.width ||
      stopAt.y + stopAt.height < started.y ||
      stopAt.y > started.y + started.height,
  ).toBe(true);

  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  expect((await box(dialog)).y).toBe(top);
  expect(await box(close)).toEqual(closeAt);

  await page.keyboard.press("Escape");
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/export-defaults?**", async (route) => {
    await gate;
    await route.fulfill({ response: await route.fetch() });
  });
  let renders = 0;
  page.on("request", (sent) => {
    if (sent.method() === "POST" && sent.url().endsWith("/render")) renders++;
  });
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(location).toHaveValue(folder);
  await expect(location).toBeDisabled();
  await expect(exportButton).toBeDisabled();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(250);
  expect(renders).toBe(0);
  await expect(exportButton).toBeVisible();
  release();
  await expect(exportButton).toBeEnabled();
  await expect(dialog.getByLabel("File name", { exact: true })).toHaveValue(
    "Export proof 2",
  );
  let releaseTyped = () => {};
  const typed = new Promise<void>((resolve) => {
    releaseTyped = resolve;
  });
  await page.unroute("**/export-defaults?**");
  await page.route("**/export-defaults?**", async (route) => {
    await typed;
    await route.fulfill({ response: await route.fetch() });
  });
  await location.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  await expect(location).toHaveValue("");
  await page.keyboard.insertText(project.path);
  await expect(location).toHaveValue(project.path);
  releaseTyped();
  await expect(exportButton).toBeEnabled();
  await expect(location).toHaveValue(project.path);
  expect(errors).toEqual([]);
});

test("a finished export focuses Open unless focus has moved on", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const open = dialog.getByRole("link", { name: "Open", exact: true });
  const close = dialog.getByRole("button", { name: "Close dialog" });
  const start = async () => {
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const submit = dialog.getByRole("button", { name: "Export MP4" });
    await expect(submit).toBeEnabled();
    await submit.press("Enter");
    await expect(dialog.getByRole("button", { name: "Hide" })).toBeVisible();
  };
  await start();
  await expect(open).toBeFocused({ timeout: 45_000 });
  await page.keyboard.press("Escape");

  await start();
  await dialog.getByRole("button", { name: "Hide" }).click();
  await page.getByRole("button", { name: /^Export(ing| complete)/ }).click();
  await expect(open).toBeFocused({ timeout: 45_000 });
  await page.keyboard.press("Escape");

  await start();
  await close.focus();
  await expect(open).toBeVisible({ timeout: 45_000 });
  await expect(close).toBeFocused();
  expect(errors).toEqual([]);
});

test("Export explains a range it can't render instead of blanking the editor", async ({
  page,
  request,
}) => {
  const { project, errors } = await exportable(page, request);
  const api = `/api/cutroom/projects/${project.id}`;
  const source = SourceSchema.parse(
    await (await request.get(`${api}/source`)).json(),
  );
  // Nothing on the timeline: there is no range to export.
  const emptied = await request.put(`${api}/source`, {
    data: {
      path: "index.html",
      expectedVersion: source.version,
      content:
        '<!doctype html><html><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-duration="0"></main></body></html>',
    },
  });
  expect(emptied.ok()).toBeTruthy();
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("region", { name: "Viewer" }).click();
  await page.keyboard.press("Shift+8");
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await expect(
    dialog.getByRole("status").filter({ hasText: "The timeline is empty." }),
  ).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "Export MP4" }),
  ).toBeDisabled();
  await expect(page.getByRole("region", { name: "Viewer" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("Shift+8 then Enter starts Export instead of closing, including slow defaults", async ({
  page,
  request,
}, testInfo) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/export-defaults?**", async (route) => {
    await gate;
    await route.fulfill({ response: await route.fetch() });
  });
  await page.keyboard.press("Shift+8");
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const button = dialog.getByRole("button", {
    name: "Export MP4",
    exact: true,
  });
  const filename = dialog.getByLabel("File name", { exact: true });
  await dialog.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  await page.screenshot({ path: testInfo.outputPath("export-focus.png") });
  await expect(filename).toBeFocused();
  await expect(button).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  release();
  await expect(button).toBeEnabled();
  await page.keyboard.press("Enter");
  await expect(dialog).toContainText("Finished", { timeout: 40_000 });
  await page.screenshot({ path: testInfo.outputPath("export-complete.png") });
  await dialog.getByRole("button", { name: "New export", exact: true }).click();
  await expect(filename).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("MP4 export names the frames where a magnified Blur adjustment needs the whole picture", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Blur export", width: 320, height: 240, duration: 1 },
    '<!doctype html><html><head><style>html,body{margin:0;background:#111}</style></head><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-duration="1"><video id="picture" src="shot.mp4" muted data-start="0" data-duration="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video></main></body></html>',
  );
  const file = join(project.path, "shot.mp4");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x240:r=30:d=1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    file,
  ]);
  const route = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(route + "/timeline")).json(),
  );
  const inserted = await request.post(route + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [
        { type: "setTrack", index: 1, kind: "video" },
        {
          type: "insert",
          at: 8,
          track: 1,
          clip: {
            id: "blur",
            kind: "adjustment",
            duration: 12,
            label: "Soft background",
            region: {
              effect: "blur",
              blur: 12,
              box: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
            },
          },
        },
        { type: "setTrack", index: 2, kind: "video" },
        {
          type: "insert",
          at: 8,
          track: 2,
          clip: {
            id: "zoom",
            kind: "adjustment",
            duration: 12,
            region: {
              effect: "zoom",
              box: { x: 0.2, y: 0.2, width: 0.5, height: 0.5 },
            },
          },
        },
      ],
    },
  });
  expect(inserted.ok(), await inserted.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="blur"]')).toBeVisible();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  await expect(dialog).toContainText(
    'Whole-frame capture at 00:00:00:08 to 00:00:00:19. Blur on "Soft background" reads underlying footage.',
  );
  await expect(dialog).toContainText("Finished", { timeout: 45_000 });
  await expect(dialog).not.toContainText("Whole-frame capture");
});

test("Export groups repeated crop notices and keeps details open during progress", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  const captureNotes = Array.from({ length: 81 }, (_, i) => ({
    start: i * 30,
    end: i * 30 + 24,
    reason: `camera-${i} crops part of a pixel`,
  }));
  const job = {
    jobId: "crop-job",
    projectId: project.id,
    name: project.name,
    outputPath: "/videos/Export proof.mp4",
    fps: { num: 30, den: 1 },
    quality: "standard",
    format: "mp4",
    status: "rendering",
    progress: 15,
    stage: "Capturing overlays",
    estimate: null,
    error: null,
    size: null,
    range: { start: 0, end: 2430 },
    startedAt: Date.now(),
    finishedAt: null,
    sizeBytes: null,
    captureNotes,
  };
  await page.route("**/api/export-jobs", (route) =>
    route.fulfill({ json: { jobs: [job] } }),
  );
  const update = Promise.withResolvers<void>();
  await page.routeWebSocket(
    `**/projects/${project.id}/events?**`,
    async (socket) => {
      await update.promise;
      const next = {
        ...job,
        progress: 42,
        captureNotes: [
          ...captureNotes,
          { start: 2424, end: 2430, reason: "No clip covers the frame" },
        ],
        notes: ["Audio lowered 1.0 dB to prevent clipping."],
      };
      socket.send(`event: export\ndata: ${JSON.stringify(next)}\n\n`);
    },
  );
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: /^Exporting / }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await expect(dialog.getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "15",
  );
  const summary = dialog.getByText(
    "Crop edges fall between pixels in 81 ranges",
  );
  const first = dialog.getByText(/camera-0 crops/);
  await expect(first).toBeHidden();
  await dialog.getByRole("button", { name: "Stop", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first).toBeVisible();
  await expect(dialog.getByText(/crops part of a pixel/)).toHaveCount(81);
  await page.keyboard.press("Tab");
  const list = dialog.locator("details > div");
  await expect(list).toBeFocused();
  await page.keyboard.press("End");
  const last = dialog.getByText(
    "Whole-frame capture at 00:01:20:00 to 00:01:20:23. camera-80 crops part of a pixel.",
  );
  await expect(last).toBeInViewport();
  update.resolve();
  await expect(dialog.getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "42",
  );
  await expect(list).toBeFocused();
  await expect(last).toBeInViewport();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Space");
  await expect(first).toBeHidden();
  await expect(dialog.getByText(/No clip covers the frame/)).toBeVisible();
  await expect(dialog.getByText(/Audio lowered/)).toBeVisible();
  await page.route("**/api/render/crop-job/cancel", (route) =>
    route.fulfill({ status: 409, json: { error: "Could not stop export." } }),
  );
  await dialog.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Could not stop export.");
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(dialog).toBeHidden();
});

test("A stale status error from an earlier export does not interrupt a retry", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();

  let renderStarts = 0;
  let releaseStaleStatus = () => {};
  const staleStatusGate = new Promise<void>((resolve) => {
    releaseStaleStatus = resolve;
  });
  let staleStatusRequested = () => {};
  const staleStatusPending = new Promise<void>((resolve) => {
    staleStatusRequested = resolve;
  });
  let releaseRetryStart = () => {};
  const retryStartGate = new Promise<void>((resolve) => {
    releaseRetryStart = resolve;
  });
  let retryStartRequested = () => {};
  const retryStartPending = new Promise<void>((resolve) => {
    retryStartRequested = resolve;
  });

  await page.route(`**/api/projects/${project.id}/render`, async (route) => {
    renderStarts += 1;
    if (renderStarts === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          jobId: "stale-job-1",
          outputPath: join(project.path, "renders/stale-1.mp4"),
        }),
      });
      return;
    }
    retryStartRequested();
    await retryStartGate;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobId: "retry-job-2",
        outputPath: join(project.path, "renders/retry-2.mp4"),
      }),
    });
  });

  await page.route("**/api/render/stale-job-1", async (route) => {
    staleStatusRequested();
    await staleStatusGate;
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Stale job status unavailable." }),
    });
  });

  await page.route("**/api/render/stale-job-1/cancel", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobId: "stale-job-1",
        projectId: project.id,
        name: "Export proof",
        outputPath: join(project.path, "renders/stale-1.mp4"),
        fps: { num: 30, den: 1 },
        quality: "standard",
        format: "mp4",
        status: "cancelled",
        progress: 0,
        stage: "Cancelled",
        estimate: null,
        error: null,
        size: null,
        range: null,
        startedAt: Date.now(),
        finishedAt: Date.now(),
        sizeBytes: null,
      }),
    });
  });

  await page.route("**/api/render/retry-job-2", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobId: "retry-job-2",
        projectId: project.id,
        name: "Export proof",
        outputPath: join(project.path, "renders/retry-2.mp4"),
        fps: { num: 30, den: 1 },
        quality: "standard",
        format: "mp4",
        status: "rendering",
        progress: 42,
        stage: "Encoding",
        estimate: null,
        error: null,
        size: null,
        range: null,
        startedAt: Date.now(),
        finishedAt: null,
        sizeBytes: null,
      }),
    });
  });

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  await staleStatusPending;

  await dialog.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(dialog).toContainText(
    "Export cancelled. Partial output removed.",
  );
  await dialog.getByRole("button", { name: "New export", exact: true }).click();

  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  await retryStartPending;

  const staleResponse = page.waitForResponse("**/api/render/stale-job-1");
  releaseStaleStatus();
  expect((await staleResponse).status()).toBe(503);

  await expect(page.getByRole("button", { name: "Export failed" })).toHaveCount(
    0,
  );
  await expect(dialog).not.toContainText("Stale job status unavailable.");
  await expect(page.getByRole("button", { name: /^Exporting / })).toBeVisible();

  releaseRetryStart();
  await expect(dialog).toContainText("Encoding");
  await expect(dialog).toContainText("42%");
  await expect(dialog).not.toContainText("Stale job status unavailable.");
});

test("Export submits the exact normalized basename and format suffix shown in the filename well", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();

  const submitted: Array<{ format: string; filename: string }> = [];
  await page.route(`**/api/projects/${project.id}/render`, async (route) => {
    const body = z
      .object({
        format: z.string(),
        cutroom: z.object({ filename: z.string() }),
      })
      .parse(route.request().postDataJSON());
    submitted.push({ format: body.format, filename: body.cutroom.filename });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobId: `name-check-${submitted.length}`,
        outputPath: join(project.path, `renders/${body.cutroom.filename}`),
      }),
    });
  });
  await page.route("**/api/render/name-check-*", async (route) => {
    const id = route.request().url().split("/").at(-1) ?? "name-check-1";
    const last = submitted.at(-1);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobId: id,
        projectId: project.id,
        name: "Export proof",
        outputPath: join(
          project.path,
          `renders/${last?.filename ?? "Export proof.mp4"}`,
        ),
        fps: { num: 30, den: 1 },
        quality: "standard",
        format: last?.format ?? "mp4",
        status: "cancelled",
        progress: 0,
        stage: "Cancelled",
        estimate: null,
        error: null,
        size: null,
        range: null,
        startedAt: Date.now(),
        finishedAt: Date.now(),
        sizeBytes: null,
      }),
    });
  });

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const filename = dialog.getByLabel("File name", { exact: true });
  const folder = dialog.getByLabel("Folder", { exact: true });

  // Single focus ring: the outer well draws the ring, never the inner input.
  await filename.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  expect(
    await filename.evaluate((el) => getComputedStyle(el).outlineStyle),
  ).toBe("none");
  await page.keyboard.press("Tab");
  await expect(folder).toBeFocused();
  expect(await folder.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe(
    "none",
  );

  await filename.fill("音".repeat(84) + ".mov");
  const start = dialog.getByRole("button", { name: "Export MP4", exact: true });
  await expect(start).toBeDisabled();
  await filename.press("Enter");
  await expect(filename).toHaveAttribute("aria-invalid", "true");
  await dialog.getByRole("button", { name: "Shorten name" }).click();
  await expect(filename).toBeFocused();
  await expect(filename).toHaveValue("音".repeat(65));
  await expect(start).toBeEnabled();

  // Typing a basename with an embedded container extension keeps every character.
  await filename.fill("");
  await filename.pressSequentially("cut.mov.v2");
  await expect(filename).toHaveValue("cut.mov.v2");
  await filename.blur();
  await expect(filename).toHaveValue("cut.mov.v2");
  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  await expect(dialog).toContainText("Export cancelled.");
  expect(submitted[0]).toEqual({
    format: "mp4",
    filename: "cut.mov.v2.mp4",
  });

  // Filling or pasting a filename with another container extension normalizes once on blur/submit.
  await dialog.getByRole("button", { name: "New export", exact: true }).click();
  await filename.fill("From another cut.mov");
  await filename.blur();
  await expect(filename).toHaveValue("From another cut");
  await expect(dialog.locator(".export-filename-ext")).toHaveText(".mp4");
  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  await expect(dialog).toContainText("Export cancelled.");
  expect(submitted[1]).toEqual({
    format: "mp4",
    filename: "From another cut.mp4",
  });

  await dialog.getByRole("button", { name: "New export", exact: true }).click();
  await dialog.getByLabel("Format", { exact: true }).click();
  await dialog.getByRole("option", { name: /^WebM,/ }).click();
  await expect(dialog.locator(".export-filename-ext")).toHaveText(".webm");
  await filename.fill("From another cut.mp4");
  await filename.blur();
  await expect(filename).toHaveValue("From another cut");
  await dialog
    .getByRole("button", { name: "Export WebM", exact: true })
    .click();
  await expect(dialog).toContainText("Export cancelled.");
  expect(submitted[2]).toEqual({
    format: "webm",
    filename: "From another cut.webm",
  });

  // Pasting a double-suffixed filename normalizes once and never strips the remaining stem on blur/submit.
  await dialog.getByRole("button", { name: "New export", exact: true }).click();
  await dialog.getByLabel("Format", { exact: true }).click();
  await dialog.getByRole("option", { name: /^MP4,/ }).click();
  await filename.fill("");
  await filename.evaluate((el: HTMLInputElement) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", "Final.mov.mp4");
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(filename).toHaveValue("Final.mov");
  await filename.blur();
  await expect(filename).toHaveValue("Final.mov");
  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  await expect(dialog).toContainText("Export cancelled.");
  expect(submitted[3]).toEqual({
    format: "mp4",
    filename: "Final.mov.mp4",
  });
});

test("Export suggested filename for a project named Final.mov matches what is displayed and submitted", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await request.patch(`/api/cutroom/projects/${project.id}`, {
    data: { name: "Final.mov" },
  });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();

  const { promise: movDefaultsPending, resolve: movDefaultsRequested } =
    Promise.withResolvers<void>();
  const { promise: movDefaultsGate, resolve: releaseMovDefaults } =
    Promise.withResolvers<void>();
  await page.route(
    `**/api/cutroom/projects/${project.id}/export*`,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("filename") === "Final.mov.mov") {
        movDefaultsRequested();
        await movDefaultsGate;
      }
      await route.continue();
    },
  );

  const submitted: string[] = [];
  await page.route(`**/api/projects/${project.id}/render`, async (route) => {
    const body = z
      .object({ cutroom: z.object({ filename: z.string() }) })
      .parse(route.request().postDataJSON());
    submitted.push(body.cutroom.filename);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobId: "final-mov-1",
        outputPath: join(project.path, `renders/${body.cutroom.filename}`),
      }),
    });
  });
  await page.route("**/api/render/final-mov-1", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobId: "final-mov-1",
        projectId: project.id,
        name: "Final.mov",
        outputPath: join(
          project.path,
          `renders/${submitted[0] ?? "Final.mov.mp4"}`,
        ),
        fps: { num: 30, den: 1 },
        quality: "standard",
        format: "mp4",
        status: "cancelled",
        progress: 0,
        stage: "Cancelled",
        estimate: null,
        error: null,
        size: null,
        range: null,
        startedAt: Date.now(),
        finishedAt: Date.now(),
        sizeBytes: null,
      }),
    });
  });

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const filename = dialog.getByLabel("File name", { exact: true });
  await expect(filename).toHaveValue("Final.mov");
  await expect(dialog.locator(".export-filename-ext")).toHaveText(".mp4");

  // Switching to MOV while destination defaults are still in flight must keep "Final.mov" without flashing ".mp4".
  await dialog.getByLabel("Format", { exact: true }).click();
  await dialog.getByRole("option", { name: /^MOV,/ }).click();
  await movDefaultsPending;
  await expect(dialog.locator(".export-filename-ext")).toHaveText(".mov");
  await expect(filename).toHaveValue("Final.mov");
  releaseMovDefaults();
  await dialog.getByLabel("Format", { exact: true }).click();
  await dialog.getByRole("option", { name: /^MP4,/ }).click();
  await expect(filename).toHaveValue("Final.mov");
  await expect(dialog.locator(".export-filename-ext")).toHaveText(".mp4");

  await dialog.getByRole("button", { name: "Export MP4", exact: true }).click();
  await expect(dialog).toContainText("Export cancelled.");
  expect(submitted).toEqual(["Final.mov.mp4"]);
});

test("Export dialog keeps radio focus with selection and returns focus to Change after folder picker closes", async ({
  page,
  request,
}) => {
  const { project } = await exportable(page, request);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="picture"]')).toBeVisible();

  await page.keyboard.press("Home");
  for (let frame = 0; frame < 5; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("i");
  for (let frame = 5; frame < 14; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("o");

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const whole = dialog.getByRole("radio", {
    name: "Whole timeline",
    exact: true,
  });
  const marks = dialog.getByRole("radio", { name: "In to out", exact: true });

  await whole.click();
  await expect(whole).toBeChecked();
  await expect(whole).toBeFocused();

  await page.keyboard.press("ArrowRight");
  await expect(marks).toBeChecked();
  await expect(marks).toBeFocused();

  await page.keyboard.press("ArrowLeft");
  await expect(whole).toBeChecked();
  await expect(whole).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(marks).not.toBeFocused();
  await expect(dialog.getByLabel("Format", { exact: true })).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  await expect(whole).toBeFocused();

  const change = dialog.getByRole("button", { name: "Change", exact: true });
  await change.click();
  const picker = page.getByRole("dialog", {
    name: "Choose export folder",
    exact: true,
  });
  await expect(picker).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(change).toBeFocused();

  await change.click();
  await expect(picker).toBeVisible();
  await picker.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(change).toBeFocused();

  const delivery = join(project.path, "Delivery");
  await mkdir(delivery);
  await change.click();
  const path = picker.getByLabel("Folder path", { exact: true });
  await path.fill(delivery);
  await path.press("Enter");
  await picker.getByRole("button", { name: "Use this folder" }).click();
  await expect(change).toBeFocused();
  await expect(dialog.getByLabel("Folder", { exact: true })).toHaveValue(
    delivery,
  );
});
