import { spawnSync } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";

const TAKE = "assets/interview-take-03.mp4";

/** A project with its starter title over the background, and a take above them on V4. */
async function withTake(request: APIRequestContext, scale = 1) {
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
        ...(scale === 1 ? [] : [{ type: "setClip", clipId: "take", scale }]),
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
  const { project, missing } = await withTake(request, 0.5);
  await page.goto(`/#project/${project.id}`);
  const sign = page.locator('.edit-offline-sign[data-clip="take"]');
  const title = page
    .frameLocator(".edit-frame[data-live]")
    .getByText("Offline take", { exact: true });
  await expect(title).toBeAttached();
  await expect(page.locator('[data-clip="take"]')).toBeVisible();
  await expect(sign).toHaveCount(0);

  // Renamed while the editor is open: no reload, and no stale picture of the take.
  await missing();
  await expect(sign).toBeVisible();
  await expect(sign).toContainText("Media offline");
  await expect(sign).toContainText("interview-take-03.mp4");
  await expect(title).toBeVisible();
  const picture = await page.locator(".edit-picture").boundingBox();
  const box = await sign.boundingBox();
  // At half scale the take fills the middle quarter of the picture.
  expect(box!.width).toBeCloseTo(picture!.width / 2, 0);
  expect(box!.x - picture!.x).toBeCloseTo(picture!.width / 4, 0);

  // Opened with the file already gone, the picture still draws.
  await page.reload();
  await expect(sign).toBeVisible();
  await expect(title).toBeVisible();
  await expect(page.locator(".edit-picture")).not.toHaveAttribute("data-empty");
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
      `Media offline on V4: ${TAKE} is missing, so its clip draws nothing in this frame.`,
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
