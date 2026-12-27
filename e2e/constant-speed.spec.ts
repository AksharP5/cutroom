import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { historyStep } from "./menus";

test("Inspector, R, and MCP resize linked clips, ripple the cut, with undo for the owner and MCP session", async ({
  page,
  request,
  baseURL,
}) => {
  const created = await request.post("/api/cutroom/projects", {
    data: {
      name: "Constant speed ripple",
      width: 320,
      height: 240,
      duration: 6,
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const project = ProjectSchema.parse(await created.json());
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x240:r=30:d=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:d=10",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    "-c:a",
    "aac",
    join(project.path, "take.mp4"),
  ]);
  const file = join(project.path, "index.html");
  const original = `<!doctype html><html><head><style>video{position:absolute;width:320px;height:240px}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="6">
<video id="shot" src="take.mp4" muted data-start="0" data-duration="4" data-media-start="1" data-link="pair" data-track-index="0"></video>
<audio id="sound" src="take.mp4" data-start="0" data-duration="4" data-media-start="1" data-link="pair" data-track-index="1"></audio>
<video id="next" src="take.mp4" muted data-start="4" data-duration="2" data-media-start="5" data-track-index="0"></video>
</main></body></html>`;
  await writeFile(file, original);
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  const geometry = async () => {
    const { timeline } = await read();
    return Object.fromEntries(
      timeline.clips.map(
        ({ id, start, duration, mediaStart, playbackRate }) => [
          id,
          [start, duration, mediaStart, playbackRate],
        ],
      ),
    );
  };
  const atDouble = {
    shot: [0, 60, 1, 2],
    sound: [0, 60, 1, 2],
    next: [60, 60, 5, 1],
  };
  const undo = async () => {
    await historyStep(page, "Undo");
    await expect.poll(() => readFile(file, "utf8")).toBe(original);
  };
  await page.goto(`/#project/${project.id}`);
  const shot = page.locator('[data-clip="shot"]');
  const speed = page.getByRole("textbox", { name: "Speed", exact: true });
  const enterSpeed = async (value: string) => {
    await speed.fill(value);
    await speed.press("Enter");
  };

  await shot.click();
  await enterSpeed("200%");
  await expect.poll(geometry).toEqual(atDouble);
  await expect(
    page.getByRole("textbox", { name: "Duration", exact: true }),
  ).toHaveValue("00:00:02:00");
  await undo();

  await expect(shot).toHaveClass(/\bselected\b/);
  await page.keyboard.press("r");
  await expect(speed).toBeFocused();
  await enterSpeed("200%");
  await expect.poll(geometry).toEqual(atDouble);
  await undo();

  const client = new Client({ name: "constant-speed-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL!), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const response = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        commands: [{ type: "setTiming", clipId: "shot", playbackRate: 0.5 }],
      },
    });
    expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
    await expect.poll(geometry).toEqual({
      shot: [0, 240, 1, 0.5],
      sound: [0, 240, 1, 0.5],
      next: [240, 60, 5, 1],
    });
    await expect(speed).toHaveValue("50%");
    const reversed = await client.callTool({
      name: "history_undo",
      arguments: { projectId: project.id },
    });
    expect(reversed.isError, JSON.stringify(reversed.content)).not.toBe(true);
    await expect.poll(() => readFile(file, "utf8")).toBe(original);
  } finally {
    await client.close();
  }
});

test("slowing a clip in the Inspector and through MCP plays a bed under it on and names a gap in Changes", async ({
  page,
  request,
  baseURL,
}) => {
  const created = await request.post("/api/cutroom/projects", {
    data: {
      name: "Speed ripple bed",
      width: 320,
      height: 240,
      duration: 6,
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const project = ProjectSchema.parse(await created.json());
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x240:r=30:d=8",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    join(project.path, "take.mp4"),
  ]);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:d=12",
    "-c:a",
    "aac",
    join(project.path, "bed.m4a"),
  ]);
  const file = join(project.path, "index.html");
  const original = `<!doctype html><html><head><style>video{position:absolute;width:320px;height:240px}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="6">
<video id="shot" src="take.mp4" muted data-start="0" data-duration="2" data-track-index="0"></video>
<video id="next" src="take.mp4" muted data-start="2" data-duration="2" data-media-start="2" data-track-index="0"></video>
<audio id="bed" src="bed.m4a" data-start="0" data-duration="6" data-track-index="1"></audio>
<video id="before" src="take.mp4" muted data-start="1" data-duration="1" data-media-start="4" data-track-index="2"></video>
<video id="after" src="take.mp4" muted data-start="2" data-duration="1" data-media-start="5" data-track-index="2"></video>
</main></body></html>`;
  await writeFile(file, original);
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  const spans = async () =>
    (await read()).timeline.clips.map(({ id, start, duration }) => [
      id,
      start,
      duration,
    ]);
  const slowed = [
    ["shot", 0, 120],
    ["next", 120, 60],
    ["bed", 0, 240],
    ["before", 30, 30],
    ["after", 120, 30],
  ];

  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="shot"]').click();
  const speed = page.getByRole("textbox", { name: "Speed", exact: true });
  await speed.fill("50%");
  await speed.press("Enter");
  await expect.poll(spans).toEqual(slowed);
  await expect(page.locator('[data-clip="bed"]')).toHaveCount(1);

  await historyStep(page, "Undo");
  await expect.poll(() => readFile(file, "utf8")).toBe(original);
  await historyStep(page, "Redo");
  await expect.poll(spans).toEqual(slowed);
  await historyStep(page, "Undo");
  await expect.poll(() => readFile(file, "utf8")).toBe(original);

  // B-roll with a clip right after it has no room to grow, so the notice names what opened.
  await page.locator('[data-clip="before"]').click();
  await speed.fill("50%");
  await speed.press("Enter");
  const opened = page.getByRole("status").filter({
    hasText:
      "take.mp4 had no room to grow on V2, so this also opened 1 s on V1, A1.",
  });
  await opened.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => readFile(file, "utf8")).toBe(original);

  const client = new Client({ name: "speed-ripple-bed", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL!), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const reply = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        commands: [{ type: "setSpeed", clipId: "shot", speed: 0.5 }],
      },
    });
    expect(reply.isError, JSON.stringify(reply.content)).toBeFalsy();
    await expect.poll(spans).toEqual(slowed);
    const content = reply.content as Array<{ text?: string }>;
    expect(content.at(-1)?.text).toBe(
      "Set speed to 50% for take.mp4, left a gap on V2 in 1 place",
    );
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page
      .getByRole("button", { name: "Agent edits", exact: true })
      .click();
    const row = page
      .getByRole("list", { name: "Agent changes" })
      .getByRole("listitem")
      .filter({ hasText: "Set speed to 50%" });
    await expect(row).toContainText("left a gap on V2 in 1 place");
  } finally {
    await client.close();
  }
});
