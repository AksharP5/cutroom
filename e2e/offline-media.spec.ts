import { spawnSync } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

const TAKE = "assets/interview-take-03.mp4";
/** --clip-offline-body, the sign's fill. */
const SIGN = [0x14, 0x14, 0x14];

/** The colour the viewer shows at a point of the picture, as fractions of its size. */
async function shownAt(page: Page, x: number, y: number) {
  const shot = await page.locator(".edit-picture").screenshot();
  return page.evaluate(
    async ({ png, x, y }) => {
      const image = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${png}`)).blob(),
      );
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(
        Math.round(image.width * x),
        Math.round(image.height * y),
        1,
        1,
      );
      return [data[0]!, data[1]!, data[2]!];
    },
    { png: shot.toString("base64"), x, y },
  );
}

/** A project with its starter title over the background, and a take above them on V4. */
async function withTake(
  request: APIRequestContext,
  /** More commands, given the take's track. */
  more: (track: number) => object[] = () => [],
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Offline take", duration: 6 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  await mkdir(join(project.path, "assets"), { recursive: true });
  const made = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30:d=6",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    join(project.path, TAKE),
  ]);
  expect(made.status, made.stderr?.toString()).toBe(0);
  const view = TimelineViewSchema.parse(
    await (await request.get(api + "/timeline")).json(),
  );
  const placed = await request.post(api + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [
        {
          type: "insert",
          track: view.timeline.tracks.length,
          at: 0,
          clip: { kind: "video", src: TAKE, duration: 150, id: "take" },
        },
        ...more(view.timeline.tracks.length),
      ],
    },
  });
  expect(placed.ok(), await placed.text()).toBe(true);
  const missing = () =>
    rename(join(project.path, TAKE), join(project.path, "assets/moved.mp4"));
  return { project, missing };
}

test("a take whose file goes missing shows a sign in its box while the clips under it keep drawing", async ({
  page,
  request,
}) => {
  const { project, missing } = await withTake(request, () => [
    { type: "setClip", clipId: "take", scale: 0.5 },
  ]);
  await page.goto(`/#project/${project.id}`);
  const preview = page.frameLocator(".edit-frame[data-live]");
  const sign = preview.locator("video[data-cutroom-offline]");
  const title = preview.getByText("Offline take", { exact: true });
  await expect(title).toBeAttached();
  await expect(page.locator('[data-clip="take"]')).toBeVisible();
  await expect(sign).toHaveCount(0);

  // Renamed while the editor is open: no reload, and no stale picture of the take.
  await missing();
  await expect(sign).toHaveCount(1);
  await expect(title).toBeVisible();
  // At half scale the take fills the middle quarter of the picture; the sign fills its box.
  await expect.poll(() => shownAt(page, 0.7, 0.4)).toEqual(SIGN);
  expect(await shownAt(page, 0.1, 0.4)).not.toEqual(SIGN);

  // Opened with the file already gone, the picture still draws.
  await page.reload();
  await expect(sign).toHaveCount(1);
  await expect(title).toBeVisible();
  await expect(page.locator(".edit-picture")).not.toHaveAttribute("data-empty");
  await expect.poll(() => shownAt(page, 0.7, 0.4)).toEqual(SIGN);
});

test("a missing take that starts later is signed during playback, before any pause reaches it", async ({
  page,
  request,
}) => {
  const { project, missing } = await withTake(request, () => [
    { type: "move", clipIds: ["take"], by: 60 },
  ]);
  await missing();
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.frameLocator(".edit-frame[data-live]").getByText("Offline take", {
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect
    .poll(() => shownAt(page, 0.9, 0.1), { timeout: 5000 })
    .toEqual(SIGN);
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("timeline_view draws a frame around a missing take and names it, and Save Frame refuses it", async ({
  request,
  baseURL,
}) => {
  const { project, missing } = await withTake(request);
  await missing();
  const client = new Client({ name: "Offline take", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const reply = await client.callTool({
      name: "timeline_view",
      arguments: { projectId: project.id, frames: [30, 170], width: 320 },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const content = z
      .array(
        z.union([
          z.object({ type: z.literal("image") }),
          z.object({ type: z.literal("text"), text: z.string() }),
        ]),
      )
      .parse(reply.content);
    expect(
      content.map((part) => (part.type === "text" ? part.text : "image")),
    ).toEqual([
      "image",
      "Frame 30 (1.000s)",
      `Media offline on V4: ${TAKE} is missing and draws nothing in this frame.`,
      "image",
      "Frame 170 (5.667s)",
    ]);
  } finally {
    await client.close();
  }
  const still = await request.post(`/api/projects/${project.id}/still`, {
    data: { frame: 30 },
  });
  expect(still.status()).toBe(422);
  expect(await still.text()).toContain(
    `Restore these offline files before saving this frame: ${TAKE}.`,
  );
});

test("a take that is present but cannot be decoded still fails timeline_view by name, with no stack", async ({
  request,
  baseURL,
}) => {
  const { project } = await withTake(request);
  await writeFile(join(project.path, TAKE), "not a video");
  const client = new Client({ name: "Broken take", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const reply = await client.callTool({
      name: "timeline_view",
      arguments: { projectId: project.id, frame: 30, width: 320 },
    });
    expect(reply.isError).toBe(true);
    const [text] = z
      .tuple([z.object({ text: z.string() })])
      .parse(reply.content);
    expect(text.text).toContain(`The preview could not load ${TAKE}.`);
    expect(text.text).not.toMatch(/https?:\/\//);
  } finally {
    await client.close();
  }
});

for (const broken of ["missing", "undecodable"] as const)
  test(`timeline_view handles a graded take that is ${broken} as it does an ungraded one`, async ({
    request,
    baseURL,
  }) => {
    const { project, missing } = await withTake(request, () => [
      {
        type: "setSourceGrade",
        src: TAKE,
        grade: { adjust: { saturation: -0.15 } },
      },
    ]);
    if (broken === "missing") await missing();
    else await writeFile(join(project.path, TAKE), "not a video");
    const client = new Client({ name: "Graded take", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
          requestInit: { headers: { origin: baseURL! } },
        }),
      );
      const reply = await client.callTool({
        name: "timeline_view",
        arguments: { projectId: project.id, frame: 30, width: 320 },
      });
      const content = z
        .array(
          z.union([
            z.object({ type: z.literal("image") }),
            z.object({ type: z.literal("text"), text: z.string() }),
          ]),
        )
        .parse(reply.content);
      const texts = content.map((part) =>
        part.type === "text" ? part.text : "image",
      );
      if (broken === "missing") {
        expect(reply.isError, JSON.stringify(texts)).not.toBe(true);
        expect(texts).toEqual([
          "image",
          "Frame 30 (1.000s)",
          `Media offline on V4: ${TAKE} is missing and draws nothing in this frame.`,
        ]);
      } else {
        expect(reply.isError).toBe(true);
        expect(texts.join("\n")).toContain(
          `The preview could not load ${TAKE}.`,
        );
      }
    } finally {
      await client.close();
    }
  });

test("layers above a missing take draw over its sign, and their empty space does not hide it", async ({
  page,
  request,
}) => {
  // Two overlapping titles above the take, each a full-frame container around its words.
  const { project, missing } = await withTake(request, (track) => [
    {
      type: "insert",
      track: track + 1,
      at: 0,
      clip: { kind: "title", id: "first", text: "First", duration: 150 },
    },
    {
      type: "insert",
      track: track + 2,
      at: 0,
      clip: { kind: "title", id: "second", text: "Second", duration: 150 },
    },
  ]);
  await missing();
  await page.goto(`/#project/${project.id}`);
  const preview = page.frameLocator(".edit-frame[data-live]");
  await expect(preview.locator("video[data-cutroom-offline]")).toHaveCount(1);
  // Past the titles' entrances, where they are drawn in full, with nothing selected.
  await page.locator('[data-clip="second"]').click();
  for (let step = 0; step < 30; step++) await page.keyboard.press("ArrowRight");
  await page.locator(".edit-stage").click({ position: { x: 5, y: 5 } });
  await expect(page.locator(".edit-select-outline:visible")).toHaveCount(0);
  await expect(preview.getByText("Second", { exact: true })).toBeVisible();
  await expect.poll(() => shownAt(page, 0.9, 0.1)).toEqual(SIGN);
  const shot = await page.locator(".edit-picture").screenshot();
  // The titles' white letters, over the sign's dark fill.
  const brightest = await page.evaluate(async (png) => {
    const image = await createImageBitmap(
      await (await fetch(`data:image/png;base64,${png}`)).blob(),
    );
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    let max = 0;
    for (let index = 0; index < data.length; index += 4)
      max = Math.max(
        max,
        Math.min(data[index]!, data[index + 1]!, data[index + 2]!),
      );
    return max;
  }, shot.toString("base64"));
  expect(brightest).toBeGreaterThan(200);
});

test("a missing file inside a mounted scene is signed in the viewer, and timeline_view and Save Frame name it", async ({
  page,
  request,
  baseURL,
}) => {
  const { project } = await withTake(request);
  await writeFile(
    join(project.path, "intro.html"),
    `<template><div id="intro-root" data-composition-id="intro" data-width="1920" data-height="1080" data-duration="2" style="position:absolute;inset:0">
<video id="gone" class="clip" src="assets/gone.mp4" muted data-start="0" data-duration="2" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video>
</div></template>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(api + "/timeline")).json(),
  );
  const placed = await request.post(api + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [
        {
          type: "insert",
          track: view.timeline.tracks.length,
          at: 0,
          clip: { kind: "composition", src: "intro.html", duration: 60 },
        },
      ],
    },
  });
  expect(placed.ok(), await placed.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(
    page
      .frameLocator(".edit-frame[data-live]")
      .locator("video#gone[data-cutroom-offline]"),
  ).toHaveCount(1);
  await expect.poll(() => shownAt(page, 0.9, 0.1)).toEqual(SIGN);

  const client = new Client({ name: "Offline scene", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const reply = await client.callTool({
      name: "timeline_view",
      arguments: { projectId: project.id, frame: 10, width: 320 },
    });
    expect(reply.isError).toBe(true);
    const [text] = z
      .tuple([z.object({ text: z.string() })])
      .parse(reply.content);
    expect(text.text).toContain("The preview could not load assets/gone.mp4.");
    expect(text.text).not.toMatch(/https?:\/\//);
  } finally {
    await client.close();
  }
  const still = await request.post(`/api/projects/${project.id}/still`, {
    data: { frame: 10 },
  });
  expect(still.ok()).toBe(false);
  const { error } = z.object({ error: z.string() }).parse(await still.json());
  expect(error).toMatch(
    /^The frame could not be captured: .*The preview could not load assets\/gone\.mp4\.$/,
  );
});

test("a missing picture shows the sign, from the project or the web, until it is back", async ({
  page,
  request,
}) => {
  const { project } = await withTake(request);
  const card = join(project.path, "assets/title card.png");
  const half = "position:absolute;top:0;width:50%;height:100%";
  await writeFile(
    join(project.path, "cards.html"),
    `<template><div id="cards-root" data-composition-id="cards" data-width="1920" data-height="1080" data-duration="2" style="position:absolute;inset:0">
<img id="card" class="clip" src="assets/title%20card.png" data-start="0" data-duration="2" data-track-index="0" style="${half};left:0">
<img id="logo" class="clip" src="http://127.0.0.1:9/logo.png" data-start="0" data-duration="2" data-track-index="1" style="${half};right:0">
</div></template>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(api + "/timeline")).json(),
  );
  const placed = await request.post(api + "/commands", {
    data: {
      expectedRevision: view.revision,
      commands: [
        {
          type: "insert",
          track: view.timeline.tracks.length,
          at: 0,
          clip: { kind: "composition", src: "cards.html", duration: 60 },
        },
      ],
    },
  });
  expect(placed.ok(), await placed.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const preview = page.frameLocator(".edit-frame[data-live]");
  await expect(preview.locator("img#card[data-cutroom-offline]")).toHaveCount(
    1,
  );
  await expect(preview.locator("img#logo[data-cutroom-offline]")).toHaveCount(
    1,
  );
  await expect.poll(() => shownAt(page, 0.1, 0.1)).toEqual(SIGN);
  expect(await shownAt(page, 0.9, 0.1)).toEqual(SIGN);

  const made = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=64x36",
    "-frames:v",
    "1",
    card,
  ]);
  expect(made.status, made.stderr?.toString()).toBe(0);
  await expect(preview.locator("img#card[data-cutroom-offline]")).toHaveCount(
    0,
  );
  await expect.poll(() => shownAt(page, 0.1, 0.1)).not.toEqual(SIGN);
  expect(await shownAt(page, 0.9, 0.1)).toEqual(SIGN);
});
