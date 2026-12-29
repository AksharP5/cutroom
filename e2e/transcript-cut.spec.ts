import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import {
  ProjectSchema,
  TranscriptListSchema,
  TranscriptSchema,
  TranscriptViewSchema,
} from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("Script and MCP protect overlapping words and allow editing them together", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Overlapping script words" },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const media = join(project.path, "speech.webm");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "3",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "libopus",
    media,
  ]);
  await writeFile(
    index,
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3"><video id="speech" class="clip" src="speech.webm" data-start="0" data-duration="3" data-track-index="0"></video></main></body></html>',
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const transcript = TranscriptSchema.parse(
    await (
      await request.post(`${url}/transcripts/import`, {
        data: {
          mediaPath: "speech.webm",
          words: [
            { id: "yes", text: "Yes", start: 0, end: 1.2 },
            { id: "um", text: "um", start: 1, end: 1.8 },
            { id: "go", text: "go", start: 1.7, end: 2.5 },
            { id: "now", text: "now", start: 2.5, end: 3 },
          ],
        },
      })
    ).json(),
  );

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const playhead = page.getByRole("button", {
    name: "Current time. Click to type a time.",
  });
  const history = async () => (await request.get(`${url}/history`)).json();
  const view = async () => (await request.get(`${url}/transcripts`)).json();
  const cut = panel.getByRole("button", { name: "Cut", exact: true });
  const restore = panel.getByRole("button", { name: "Restore", exact: true });
  const stage = page.locator(".edit-stage");

  await waitForPreview(page);
  await word("um").click();
  await expect(playhead).toHaveText("00:00:01:00");
  const before = await readFile(index, "utf8");
  const beforeMedia = await readFile(media);
  const beforeHistory = await history();
  const beforeView = await view();
  const firstCut = page.waitForResponse(
    (response) =>
      response.url().includes(`/transcripts/${transcript.id}/cuts`) &&
      response.request().method() === "POST",
  );
  await cut.click();
  const refused = await firstCut;
  const message =
    'Cut would remove audio from the kept word "Yes". Select the overlapping words together.';
  expect(refused.status()).toBe(422);
  await expect(panel.getByRole("alert")).toContainText(message);

  const client = new Client({ name: "script-cut-test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const result = await client.callTool({
      name: "transcript_edit",
      arguments: {
        projectId: project.id,
        transcriptId: transcript.id,
        wordIds: ["um"],
        action: "cut",
      },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: `Cutroom returned 422: ${await refused.text()}` },
    ]);
  } finally {
    await client.close();
  }

  expect(await readFile(index, "utf8")).toBe(before);
  expect(await history()).toEqual(beforeHistory);
  expect(await view()).toEqual(beforeView);
  await word("go").click();
  await expect(playhead).toHaveText("00:00:01:21");
  await word("Yes").click();
  await expect(playhead).toHaveText("00:00:00:00");

  await word("go").click({ modifiers: ["ControlOrMeta"] });
  // Ctrl-click selects words, not text: a text selection's colours would hide the selected words.
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
  await cut.click();
  await expect(word("um")).toHaveClass(/word-cut/);
  await expect(word("now")).not.toHaveClass(/word-cut/);
  await word("now").click();
  await expect(playhead).toHaveText("00:00:00:00");
  const during = await readFile(index, "utf8");
  expect(during).toContain('data-media-start="2.5"');
  const cutHistory = await history();
  await waitForPreview(page);
  const cutPreview = await stage.getAttribute("data-preview-ready");

  await word("Yes").click();
  await restore.click();
  await expect(panel.getByRole("alert")).toContainText(
    'Restoring "Yes" would bring back part of "um", which stays cut. Select the overlapping words together.',
  );
  expect(await readFile(index, "utf8")).toBe(during);
  expect(await history()).toEqual(cutHistory);

  // Script shows the restored words from the restore's reply. Hold the editor's timeline read,
  // so a click on a restored word comes before the editor has the longer timeline.
  const held: (() => Promise<void>)[] = [];
  const timeline = `**${url}/timeline`;
  await page.route(timeline, (route) => {
    held.push(() => route.continue().catch(() => {}));
  });
  await word("go").click({ modifiers: ["ControlOrMeta"] });
  await restore.click();
  await expect(word("um")).not.toHaveClass(/word-cut/);
  await word("go").click();
  await expect(page.locator(".edit-duration")).toHaveText("00:00:00:15");
  await page.unroute(timeline);
  await Promise.all(held.map((release) => release()));
  await expect(page.locator(".edit-duration")).toHaveText("00:00:03:00");
  await expect(playhead).toHaveText("00:00:01:21");
  await waitForPreview(page, { after: cutPreview });
  expect(await readFile(media)).toEqual(beforeMedia);

  const views = z.object({ transcripts: z.array(TranscriptViewSchema) });
  expect((await request.post(`${url}/history/undo`)).ok()).toBe(true);
  const cutIds = async () =>
    views
      .parse(await view())
      .transcripts[0]?.words.filter((word) => word.cut)
      .map((word) => word.id);
  expect(await cutIds()).toEqual(["yes", "um", "go"]);
  expect((await request.post(`${url}/history/redo`)).ok()).toBe(true);
  expect(await cutIds()).toEqual([]);
});

test("restoring a word inside a captioned take rejoins its original linked clips", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Captioned word round trip" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "3",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "libopus",
    join(project.path, "speech.webm"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3">
      <video id="picture" src="speech.webm" muted style="position:absolute;inset:0" data-start="0" data-duration="3" data-track-index="0" data-link="take"></video>
      <audio id="sound" src="speech.webm" data-start="0" data-duration="3" data-track-index="1" data-link="take"></audio>
    </main></body></html>`,
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const transcript = TranscriptSchema.parse(
    await (
      await request.post(`${url}/transcripts/import`, {
        data: {
          mediaPath: "speech.webm",
          words: [
            { id: "yes", text: "Yes", start: 0.1, end: 0.9 },
            { id: "um", text: "um", start: 1.1, end: 1.9 },
            { id: "go", text: "go", start: 2.1, end: 2.9 },
          ],
        },
      })
    ).json(),
  );
  const captions = await request.post(`${url}/captions`, {
    data: { action: "generate", transcriptId: transcript.id },
  });
  expect(captions.ok()).toBe(true);
  const footage = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${url}/timeline`)).json(),
    ).timeline.clips.filter(({ src }) => src === "speech.webm");
  const before = await footage();
  expect(before.map(({ id, link }) => [id, link])).toEqual([
    ["picture", "take"],
    ["sound", "take"],
  ]);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = panel.getByRole("button", { name: "um", exact: true });
  await word.click();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(word).toHaveClass(/word-cut/);
  expect(await footage()).toHaveLength(4);
  await word.click();
  await panel.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(word).not.toHaveClass(/word-cut/);
  expect(await footage()).toEqual(before);
  await expect(
    page.locator(
      '.tl-lanes [data-clip^="picture"], .tl-lanes [data-clip^="sound"]',
    ),
  ).toHaveCount(2);
});

test("a restored Script word opens its timeline at the word, past the cached end", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Script seek" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-t",
    "3",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "take.webm"),
  ]);
  await writeFile(
    join(project.path, "Cut.html"),
    '<!doctype html><html><body><main data-composition-id="cut" data-width="320" data-height="180" data-fps="30" data-duration="3"><video id="take" class="clip" src="take.webm" data-start="0" data-duration="3" data-track-index="0"></video></main></body></html>',
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const transcript = TranscriptSchema.parse(
    await (
      await request.post(`${url}/transcripts/import`, {
        data: {
          sourceFile: "Cut.html",
          mediaPath: "take.webm",
          words: [
            { id: "start", text: "Start", start: 0, end: 2 },
            { id: "end", text: "End", start: 2, end: 3 },
          ],
        },
      })
    ).json(),
  );
  const cut = await request.post(`${url}/transcripts/${transcript.id}/cuts`, {
    data: { wordIds: ["end"], action: "cut" },
  });
  expect(cut.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const end = panel.getByRole("button", { name: "End", exact: true });
  const duration = page.locator(".edit-duration");
  const composition = page.getByRole("navigation", { name: "Composition" });
  await panel.getByRole("button", { name: "Start", exact: true }).click();
  await expect(composition).toHaveText("Cut");
  await expect(duration).toHaveText("00:00:02:00");
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  const root = media.locator('[data-path="index.html"]');
  await root.dblclick();
  await expect(root).toHaveAttribute("aria-current", "true");

  // Even a struck word opens its timeline. Return to the root with the
  // selection intact to exercise a restore on a background timeline.
  await end.click();
  await expect(composition).toHaveText("Cut");
  await expect(duration).toHaveText("00:00:02:00");
  await root.dblclick();
  await expect(root).toHaveAttribute("aria-current", "true");

  const timeline = `**${url}/timeline?composition=Cut.html`;
  const held = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.route(timeline, async (route) => {
    requested.resolve();
    await held.promise;
    await route.continue();
  });
  await panel.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(end).not.toHaveClass(/word-cut/);
  await expect(root).toHaveAttribute("aria-current", "true");
  await end.click();
  await expect(composition).toHaveText("Cut");
  await expect(duration).toHaveText("00:00:02:00");
  await requested.promise;
  held.resolve();

  await expect(duration).toHaveText("00:00:03:00");
  await expect(
    page.getByRole("button", { name: "Current time. Click to type a time." }),
  ).toHaveText("00:00:02:00");
});

test("cutting a take's first word keeps the Script panel on the take", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "First word cut" },
      })
    ).json(),
  );
  const video = (name: string, seconds: string) =>
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x180:r=30",
      "-t",
      seconds,
      "-c:v",
      "libvpx",
      "-pix_fmt",
      "yuv420p",
      join(project.path, name),
    ]);
  video("take.webm", "3");
  video("broll.webm", "1");
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3"><video id="take" class="clip" src="take.webm" data-start="0" data-duration="3" data-track-index="0"></video><video id="broll" class="clip" src="broll.webm" data-start="2" data-duration="1" data-track-index="1"></video></main></body></html>',
  );
  const imported = await request.post(
    `/api/cutroom/projects/${project.id}/transcripts/import`,
    {
      data: {
        mediaPath: "take.webm",
        words: [
          { id: "one", text: "One", start: 0, end: 1 },
          { id: "two", text: "two", start: 1, end: 2 },
          { id: "three", text: "three", start: 2, end: 3 },
        ],
      },
    },
  );
  expect(imported.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await word("One").click();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();

  await expect(word("One")).toHaveClass(/word-cut/);
  await expect(page.getByLabel("Footage", { exact: true })).toHaveText(
    "take.webm",
  );
});

test("only a quiet gap is offered and shortened across edits of the same length", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Two short gaps" },
      })
    ).json(),
  );
  const url = `/api/cutroom/projects/${project.id}`;
  // Both gaps keep 80 ms before the join and 240 ms after it. The first tone
  // still plays in the gap. The second was removed by the earlier edit.
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='if(between(t,1.29,1.37)+between(t,1.9,2),0.4*sin(2*PI*440*t),0)':s=48000:d=3",
    join(project.path, "voice.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="2.2" data-fps="30" data-width="640" data-height="360">
    <audio id="a" class="clip" src="voice.wav" data-start="0" data-duration="0.8" data-track-index="0"></audio>
    <audio id="b" class="clip" src="voice.wav" data-start="0.8" data-media-start="1.2" data-duration="0.6" data-track-index="0"></audio>
    <audio id="c" class="clip" src="voice.wav" data-start="1.4" data-media-start="2.2" data-duration="0.8" data-track-index="0"></audio></main>`,
  );
  const imported = await request.post(`${url}/transcripts/import`, {
    data: {
      mediaPath: "voice.wav",
      words: [
        { id: "one", text: "one", start: 0, end: 0.72 },
        { id: "two", text: "two", start: 1.44, end: 1.72 },
        { id: "three", text: "three", start: 2.44, end: 3 },
      ],
    },
  });
  expect(imported.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const marker = panel.getByRole("button", { name: "Pause 0.32 s" });
  await expect(marker).toHaveCount(1);
  await expect(marker).toHaveAttribute("data-pause-after", "1");
  await panel.getByRole("button", { name: "Tighten 1 pause" }).click();
  await expect(marker).toHaveCount(0);
  const [view] = TranscriptViewSchema.array().parse(
    (await (await request.get(`${url}/transcripts`)).json()).transcripts,
  );
  expect(view!.words[1]!.timelineStart).toBeCloseTo(1.04, 5);
  expect(view!.words[2]!.timelineStart).toBeCloseTo(1.64 - 2 / 30, 5);
});

test("Script prefers the voice, counts the chosen ends and previews a dragged cut", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Quiet opening" },
      })
    ).json(),
  );
  const url = `/api/cutroom/projects/${project.id}`;
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=s=64x36:r=30:d=12",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=cl=mono:r=16000:d=12",
    "-map",
    "0:v",
    "-c:v",
    "libvpx",
    join(project.path, "screen.webm"),
    "-map",
    "1:a",
    join(project.path, "voice.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="12" data-fps="30" data-width="640" data-height="360">
    <video id="screen" class="clip" src="screen.webm" muted data-start="0" data-duration="12" data-track-index="0"></video>
    <audio id="start" class="clip" src="voice.wav" data-start="0" data-duration="1" data-track-index="1"></audio>
    <audio id="take" class="clip" src="voice.wav" data-start="1" data-duration="11" data-media-start="1" data-track-index="1"></audio></main>`,
  );
  for (const mediaPath of ["screen.webm", "voice.wav"]) {
    const words =
      "I took it out for lunch. But it rained all day. So we ate inside."
        .split(" ")
        .map((text, index) => ({
          id: `w${index}`,
          text,
          start: 2 + index * 0.4 + Number(index >= 11),
          end: 2 + (index + 1) * 0.4 + Number(index >= 11),
        }));
    expect(
      (
        await request.post(`${url}/transcripts/import`, {
          data: { mediaPath, words },
        })
      ).ok(),
    ).toBe(true);
  }
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const footage = panel.getByLabel("Footage", { exact: true });
  await expect(footage).toHaveText("voice.wav");
  await footage.click();
  await expect(page.getByRole("option", { name: "voice.wav" })).toContainText(
    "Transcript",
  );
  await page.keyboard.press("Escape");
  const opening = panel.getByRole("checkbox", { name: "Opening 2.0 s" });
  const ending = panel.getByRole("checkbox", { name: "Ending 3.0 s" });
  await expect(opening).not.toBeChecked();
  await expect(ending).not.toBeChecked();
  await expect(panel.getByText("Tighten 1 pause")).toBeVisible();
  await opening.check();
  await ending.check();
  await panel.getByText("Tighten 3 pauses").click();
  await expect(panel.getByText("Opening 0.3 s")).toBeVisible();
  await expect(panel.getByText("Ending 0.3 s")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(opening).toBeVisible();
  await expect(opening).not.toBeChecked();
  await expect(ending).not.toBeChecked();
  const first = await panel.locator('[data-word-id="w0"]').boundingBox();
  const last = await panel.locator('[data-word-id="w5"]').boundingBox();
  if (!first || !last) throw new Error("Missing script words.");
  await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(last.x + last.width / 2, last.y + last.height / 2, {
    steps: 8,
  });
  await page.mouse.up();
  await expect(panel.getByText("6 words, 2.4 s")).toBeVisible();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(page.locator(".edit-now")).toHaveText("00:00:01:15");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(panel.locator(".word-cut")).toHaveCount(0);
  await panel.locator('[data-word-id="w8"]').click();
  await panel
    .locator('[data-word-id="w14"]')
    .click({ modifiers: ["ControlOrMeta"] });
  await expect(panel.getByText("7 words, 3.8 s")).toBeVisible();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(page.locator(".edit-now")).toHaveText("00:00:04:21");
});

async function openPauses(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Pause tighten" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-t",
    "6",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "take.webm"),
  ]);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=320x180:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=373",
    "-t",
    "6",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "libopus",
    join(project.path, "cutaway.webm"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="6"><video id="take" class="clip" src="take.webm" data-start="0" data-duration="6" data-track-index="0"></video><video id="shot" class="clip" src="cutaway.webm" muted data-start="0.5" data-duration="2" data-media-start="1" data-track-index="1"></video><audio id="bed" class="clip" src="cutaway.webm" data-start="0" data-duration="6" data-track-index="2"></audio></main></body></html>',
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${url}/transcripts/import`, {
    data: {
      mediaPath: "take.webm",
      words: [
        { id: "so", text: "So", start: 0, end: 1 },
        { id: "here", text: "here", start: 1.8, end: 2.6 },
        { id: "we", text: "we", start: 2.7, end: 3.5 },
        { id: "go", text: "go", start: 4.5, end: 5.5 },
      ],
    },
  });
  expect(imported.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  return { panel, url };
}

test("mixing cut words and pauses keeps the Script bar in place", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem("cutroom.leftWidth", "300");
  });
  const { panel } = await openPauses(page, request);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const bar = panel.locator(".script-selection-bar");
  await button("So").click({ modifiers: ["Shift"] });
  await expect(button("So")).toHaveClass(/word-cut/);
  await expect(button("Tighten 1 pause")).toBeVisible();
  const before = await bar.boundingBox();
  await button("So").click();
  await button("go").click({ modifiers: ["ControlOrMeta"] });
  await expect(button("Restore 1")).toBeVisible();
  await expect(button("Tighten 1 pause")).toBeVisible();
  expect(await bar.boundingBox()).toEqual(before);
  expect(await bar.evaluate((el) => el.scrollWidth)).toBe(before!.width);
  const length = panel.getByRole("textbox", { name: "Pause length" });
  await length.fill("0.9");
  await length.press("Enter");
  await length.press("Shift+ArrowUp");
  await expect(button("Tighten")).toBeDisabled();
  expect(await bar.boundingBox()).toEqual(before);
  await length.press("Shift+ArrowDown");
  await button("Tighten 1 pause").click();
  await expect(button("Pause 1 s")).toHaveCount(0);
  await expect(button("So")).toHaveClass(/word-cut/);
});

test("showing a cut from the bar leaves the pause controls in place", async ({
  page,
  request,
}) => {
  const { panel } = await openPauses(page, request);
  const show = panel.getByRole("checkbox", { name: "Show cut words" });
  const word = panel.getByRole("button", { name: "here", exact: true });
  await show.uncheck();
  await expect(
    panel.getByRole("button", { name: /^Tighten \d/ }),
  ).toBeVisible();
  const bar = panel.locator(".script-selection-bar");
  const before = await bar.boundingBox();
  await word.click({ modifiers: ["Shift"] });
  const reveal = panel.getByRole("button", { name: "Show cuts", exact: true });
  await expect(reveal).toBeVisible();
  await expect(word).toHaveCount(0);
  expect(await bar.boundingBox()).toEqual(before);
  await reveal.press("Enter");
  await expect(show).toBeChecked();
  await expect(show).toBeFocused();
  await expect(word).toHaveClass(/word-cut/);
  expect(await bar.boundingBox()).toEqual(before);
});

test("a word stays in place and struck when the waveform finishes before the cut saves", async ({
  page,
  request,
}) => {
  const peaks = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  await page.route(
    "**/transcripts",
    async (route) => {
      const response = await route.fetch();
      const scripts = TranscriptListSchema.parse(await response.json());
      scripts.transcripts[0]!.checkingPauses = true;
      const headers = response.headers();
      // Keep the timeline revision, but the changed pause flag invalidates the ETag.
      delete headers.etag;
      await route.fulfill({ headers, json: scripts });
    },
    { times: 1 },
  );
  await page.route("**/media/peaks?path=take.webm", async (route) => {
    if (route.request().method() !== "HEAD") return route.continue();
    await peaks.promise;
    await route.fulfill({ status: 200 });
  });
  const { panel, url } = await openPauses(page, request);
  const cuts = `**${url}/transcripts/*/cuts`;
  await page.route(cuts, async (route) => {
    await save.promise;
    await route.continue();
  });
  await panel.getByRole("button", { name: "Cuts", exact: true }).click();
  const word = panel.getByRole("button", { name: "we", exact: true });
  const pause = panel.getByRole("button", { name: "Pause 0.8 s" });
  const saving = page.waitForRequest(cuts);
  await word.click({ modifiers: ["Shift"] });
  await saving;
  await expect(pause).toHaveCount(0);
  await expect(word).toHaveCSS("text-decoration-line", "line-through");
  const initial = await word.boundingBox();
  peaks.resolve();
  await expect(pause).toBeVisible();
  expect(await word.boundingBox()).toEqual(initial);
  await expect(word).toHaveCSS("text-decoration-line", "line-through");
  save.resolve();
  await expect(word).toHaveClass(/word-cut/);
});

test("Script follows Undo and Redo from the file change without downloading the same words again", async ({
  page,
  request,
}) => {
  // Hold back the workspace's slower notification. The composition change is enough.
  await page.routeWebSocket(/\/projects\/[^/]+\/events/, (socket) => {
    socket.connectToServer().onMessage((message) => {
      if (String(message).includes('"changed":"index.html"')) return;
      socket.send(message);
    });
  });
  const { panel, url } = await openPauses(page, request);
  const word = panel.getByRole("button", { name: "we", exact: true });
  await expect(word).toBeVisible();
  const scripts = `**${url}/transcripts`;
  const saved = page.waitForResponse(scripts);
  await word.click({ modifiers: ["Shift"] });
  expect((await saved).status()).toBe(304);
  await expect(word).toHaveClass(/word-cut/);

  for (const redo of [false, true, false]) {
    const read = page.waitForResponse(scripts);
    await page.keyboard.press(redo ? "Control+Shift+z" : "Control+z");
    expect((await read).status()).toBe(304);
    if (redo) await expect(word).toHaveClass(/word-cut/);
    else await expect(word).not.toHaveClass(/word-cut/);
  }
});

test("an Undo in another tab wins over a late Script cut reply", async ({
  page,
  request,
}) => {
  const { panel, url } = await openPauses(page, request);
  const word = panel.getByRole("button", { name: "we", exact: true });
  await expect(word).toBeVisible();
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(`**${url}/transcripts/*/cuts`, async (route) => {
    const response = await route.fetch();
    committed.resolve();
    await release.promise;
    await route.fulfill({ response });
  });

  // Each change reaches the panel and asks for captions while the cut is still pending.
  const captions = `**${url}/captions`;
  const cut = page.waitForResponse(captions);
  await word.click({ modifiers: ["Shift"] });
  await Promise.all([committed.promise, cut]);
  const restored = page.waitForResponse(captions);
  expect((await request.post(`${url}/history/undo`)).ok()).toBe(true);
  await restored;
  await expect(word).toHaveCSS("text-decoration-line", "line-through");
  release.resolve();
  await expect(word).toHaveCSS("text-decoration-line", "none");
});

test("select and shorten one pause after restoring words with Shift-drag", async ({
  page,
  request,
}) => {
  const { panel, url } = await openPauses(page, request);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const pause = button("Pause 0.8 s");
  await expect(pause).toBeVisible();
  await expect(button("Pause 0.1 s")).toHaveCount(0);
  const cut = panel.locator(".word-cut");
  const positions = () =>
    panel.locator("[data-word-id]").evaluateAll((words) => {
      // The panel slides in on open. Measure within it, independent of its entrance.
      const origin = words[0]!
        .closest(".transcript-words")!
        .getBoundingClientRect();
      return words.map((word) => {
        const { x, y } = word.getBoundingClientRect();
        return [Math.round(x - origin.x), Math.round(y - origin.y)];
      });
    });
  const before = await positions();
  await page.keyboard.down("Shift");
  await button("So").dragTo(button("here"));
  await page.keyboard.up("Shift");
  await expect(cut).toHaveText(["So", "here"]);
  await expect(pause).toHaveCount(0);
  expect(await positions()).toEqual(before);
  // After reopening, the first two words are already cut. Restoring them adds
  // a clickable pause that was absent when the page was laid out.
  await page.reload();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(cut).toHaveCount(2);
  const reopened = await positions();
  await page.keyboard.down("Shift");
  await button("here").dragTo(button("So"));
  await page.keyboard.up("Shift");
  await expect(cut).toHaveCount(0);
  expect(await positions()).toEqual(reopened);
  await pause.click();
  await expect(pause).toHaveAttribute("aria-pressed", "true");
  await expect(button("Tighten 1 pause")).toBeVisible();
  await expect(button("Cut")).toHaveCount(0);
  await pause.click();
  await expect(button("Tighten 2 pauses")).toBeVisible();
  await pause.click();
  await page.keyboard.press("Delete");
  await expect(pause).toHaveCount(0);
  await expect(button("Pause 1 s")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:00:19",
  );
  const { words } = TranscriptViewSchema.array().parse(
    (await (await request.get(`${url}/transcripts`)).json()).transcripts,
  )[0]!;
  expect(words.map(({ text, cut }) => [text, cut])).toEqual([
    ["So", false],
    ["here", false],
    ["we", false],
    ["go", false],
  ]);
  expect(words[1]!.timelineStart).toBeCloseTo(1.267, 2);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(pause).toBeVisible();
});

test("Tighten pauses counts the pauses in scope, remembers its length, and tightens them in one edit", async ({
  page,
  request,
}) => {
  const { panel, url } = await openPauses(page, request);
  const length = panel.getByRole("textbox", { name: "Pause length" });
  const tighten = (count: number) =>
    panel.getByRole("button", {
      name: `Tighten ${count} ${count === 1 ? "pause" : "pauses"}`,
    });

  await expect(length).toHaveValue("0.25 s");
  await expect(tighten(2)).toBeEnabled();
  await panel.getByRole("button", { name: "we", exact: true }).click();
  await panel
    .getByRole("button", { name: "go", exact: true })
    .click({ modifiers: ["ControlOrMeta"] });
  await expect(tighten(1)).toBeEnabled();
  // Stepping past the last pause keeps the field in place to step back down.
  const left = () => length.evaluate((el) => el.getBoundingClientRect().left);
  const start = await left();
  await length.fill("0.9");
  await length.press("Enter");
  await length.press("Shift+ArrowUp");
  await expect(length).toBeFocused();
  await expect(length).toHaveValue("1 s");
  expect(await left()).toBeCloseTo(start, 1);
  await expect(tighten(0)).toHaveCount(0);
  await length.press("Shift+ArrowDown");
  await expect(tighten(1)).toBeEnabled();
  // Left at a length with nothing to tighten, it goes instead of staying with no button.
  await length.fill("2");
  await length.press("Enter");
  await expect(length).toBeHidden();
  await panel.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(length).toHaveValue("2 s");
  await expect(panel.getByText("No pauses to tighten")).toBeVisible();
  // A selection without a pause keeps the bar to its actions.
  await panel.getByRole("button", { name: "we", exact: true }).click();
  await expect(length).toBeHidden();
  await panel.getByRole("button", { name: "Clear", exact: true }).click();

  await length.fill("0.05");
  await length.press("Enter");
  await expect(
    panel.getByRole("button", { name: "Pause 0.1 s" }),
  ).toBeVisible();
  await length.fill("0.9");
  await length.press("Enter");
  await expect(panel.getByRole("button", { name: "Pause 0.1 s" })).toHaveCount(
    0,
  );
  await expect(tighten(1)).toBeEnabled();
  await page.reload();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(length).toHaveValue("0.9 s");
  await length.fill("0.25");
  await length.press("Enter");

  await tighten(2).click();
  await expect(tighten(2)).toHaveCount(0);
  await expect(panel.getByText("No pauses to tighten")).toBeVisible();
  const timeline = TimelineViewSchema.parse(
    await (await request.get(`${url}/timeline`)).json(),
  ).timeline;
  expect(
    timeline.clips
      .filter(({ src }) => src === "cutaway.webm")
      .map(({ id, start, duration, mediaStart }) => ({
        id,
        start,
        duration,
        mediaStart,
      })),
  ).toEqual([
    { id: "shot", start: 15, duration: 44, mediaStart: 1 },
    { id: "bed", start: 0, duration: 142, mediaStart: 0 },
  ]);
  const history = await (await request.get(`${url}/history`)).json();
  expect(JSON.stringify(history)).toContain("Tighten 2 pauses to 0.25 s");
  const pauses = TranscriptViewSchema.array()
    .parse(
      (await (await request.get(`${url}/transcripts`)).json()).transcripts,
    )[0]!
    .words.flatMap((word, index, words) =>
      index &&
      words[index - 1]!.timelineEnd !== null &&
      word.timelineStart !== null
        ? [
            Math.round(
              (word.timelineStart - words[index - 1]!.timelineEnd!) * 30,
            ),
          ]
        : [],
    );
  expect(pauses).toEqual([8, 3, 8]);
});

test("a Script cut shows from its reply, without waiting for the panel's refresh", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Cut from the reply" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-t",
    "3",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "take.webm"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3"><video id="take" class="clip" src="take.webm" data-start="0" data-duration="3" data-track-index="0"></video></main></body></html>',
  );
  const imported = await request.post(
    `/api/cutroom/projects/${project.id}/transcripts/import`,
    {
      data: {
        mediaPath: "take.webm",
        elementId: "take",
        words: [
          { id: "one", text: "One", start: 0, end: 1 },
          { id: "two", text: "two", start: 1, end: 2 },
          { id: "three", text: "three", start: 2, end: 3 },
        ],
      },
    },
  );
  expect(imported.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await expect(word("two")).toBeVisible();
  // The refresh an edit starts waits behind the timeline and preview reloads on a long take.
  // Hold it, so only the cut's own reply can show the change.
  const held: (() => Promise<void>)[] = [];
  const list = `**/api/cutroom/projects/${project.id}/transcripts`;
  const notebook = `**/api/cutroom/projects/${project.id}/notebook`;
  await page.route(notebook, (route) => {
    held.push(() => route.continue().catch(() => {}));
  });
  const refresh = page.waitForRequest(list);
  await page.route(list, (route) => {
    // A refresh the panel aborted is already handled, so there is nothing to release.
    held.push(() => route.continue().catch(() => {}));
  });
  for (const action of ["Cut", "Restore"] as const) {
    await word("two").click();
    await panel.getByRole("button", { name: action, exact: true }).click();
    if (action === "Cut") await expect(word("two")).toHaveClass(/word-cut/);
    else await expect(word("two")).not.toHaveClass(/word-cut/);
    await expect(
      panel.getByRole("button", { name: "Refresh media clips" }),
    ).toBeEnabled();
  }
  await refresh;
  expect(held.length).toBeGreaterThan(0);
  await page.unroute(notebook);
  await page.unroute(list);
  await Promise.all(held.map((release) => release()));
  // The refreshes that began before the restore's reply leave the script as the reply had it.
  await page.waitForTimeout(500);
  await expect(word("two")).not.toHaveClass(/word-cut/);
});

test("Script Undo shows the restored words without waiting for the media list", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Undo before the media list" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-t",
    "3",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "take.webm"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3"><video id="take" class="clip" src="take.webm" data-start="0" data-duration="3" data-track-index="0"></video></main></body></html>',
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${url}/transcripts/import`, {
    data: {
      mediaPath: "take.webm",
      elementId: "take",
      words: [
        { id: "one", text: "One", start: 0, end: 1 },
        { id: "two", text: "two", start: 1, end: 2 },
        { id: "three", text: "three", start: 2, end: 3 },
      ],
    },
  });
  expect(imported.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await word("two").click();
  // The cut reply draws the strike, but Undo reaches the server before the next read.
  // Its unchanged transcript must replace what's now on screen.
  const resume = Promise.withResolvers<void>();
  const scripts = `**${url}/transcripts`;
  await page.route(scripts, async (route) => {
    await resume.promise;
    await route.continue();
  });
  await page.keyboard.press("Delete");
  await expect(word("two")).toHaveClass(/word-cut/);
  // The media list is slow on a long project, and the words do not wait for it.
  const mediaPath = `**${url}/media`;
  const stalled = page.waitForRequest(mediaPath);
  await page.route(mediaPath, () => {}, { times: 1 });
  const undone = page.waitForResponse(`**${url}/history/undo`);
  await page.keyboard.press("Control+z");
  await undone;
  const restored = page.waitForResponse(scripts);
  resume.resolve();
  expect((await restored).status()).toBe(304);
  await expect(word("two")).not.toHaveClass(/word-cut/);
  // Refreshing by hand starts the media list over rather than waiting on the one that never answered.
  await stalled;
  const media = page.waitForResponse(mediaPath);
  await panel.getByRole("button", { name: "Refresh media clips" }).click();
  expect((await media).ok()).toBe(true);
});

test("a Script answer held after the server read it never leaves a word cut that a later Undo restored", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Late Script answer" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-t",
    "3",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "take.webm"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3"><video id="take" class="clip" src="take.webm" data-start="0" data-duration="3" data-track-index="0"></video></main></body></html>',
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${url}/transcripts/import`, {
    data: {
      mediaPath: "take.webm",
      elementId: "take",
      words: [
        { id: "one", text: "One", start: 0, end: 1 },
        { id: "two", text: "two", start: 1, end: 2 },
        { id: "three", text: "three", start: 2, end: 3 },
      ],
    },
  });
  expect(imported.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await word("One").click();
  await page.keyboard.press("Delete");
  await expect(word("One")).toHaveClass(/word-cut/);

  // The read that the next cut starts is answered by the server and then held, so it reaches the
  // page only after an Undo has taken that cut back.
  let answered!: () => void;
  const read = new Promise<void>((resolve) => (answered = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  await page.route(`**${url}/transcripts`, async (route) => {
    // Ask for the body even when the edit reply already supplied these words.
    const response = await route.fetch({ headers: { "if-none-match": "" } });
    const twoCut = z
      .object({
        transcripts: z.array(
          z.object({
            words: z.array(z.object({ id: z.string(), cut: z.boolean() })),
          }),
        ),
      })
      .parse(await response.json())
      .transcripts[0]?.words.find(({ id }) => id === "two")?.cut;
    if (twoCut && !held) {
      held = true;
      answered();
      await released;
    }
    await route.fulfill({ response });
  });
  await word("two").click();
  await page.keyboard.press("Delete");
  await expect(word("two")).toHaveClass(/word-cut/);
  await read;
  // The file change can refresh captions before the Undo response arrives.
  // Hold the older transcript until both have reached the editor.
  const [undo] = await Promise.all([
    page.waitForResponse(`**${url}/history/undo`),
    page.waitForResponse(`**${url}/captions`),
    page.keyboard.press("Control+z"),
  ]);
  expect(undo.ok()).toBe(true);
  release();

  await expect(word("two")).not.toHaveClass(/word-cut/);
  await expect(word("One")).toHaveClass(/word-cut/);
});

for (const laterNote of [false, true])
  test(
    laterNote
      ? "an Undo pressed before a Script cut answers leaves another tab's later note alone"
      : "an Undo pressed before a Script cut answers takes back that cut",
    async ({ page, request }) => {
      const project = ProjectSchema.parse(
        await (
          await request.post("/api/cutroom/projects", {
            data: { name: "Undo before the cut answers" },
          })
        ).json(),
      );
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=320x180:r=30",
        "-t",
        "3",
        "-c:v",
        "libvpx",
        "-pix_fmt",
        "yuv420p",
        join(project.path, "take.webm"),
      ]);
      await writeFile(
        join(project.path, "index.html"),
        '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="3"><video id="take" class="clip" src="take.webm" data-start="0" data-duration="3" data-track-index="0"></video></main></body></html>',
      );
      const url = `/api/cutroom/projects/${project.id}`;
      const imported = await request.post(`${url}/transcripts/import`, {
        data: {
          mediaPath: "take.webm",
          elementId: "take",
          words: [
            { id: "one", text: "One", start: 0, end: 1 },
            { id: "two", text: "two", start: 1, end: 2 },
            { id: "three", text: "three", start: 2, end: 3 },
          ],
        },
      });
      expect(imported.ok()).toBe(true);
      const clips = async () =>
        TimelineViewSchema.parse(
          await (await request.get(`${url}/timeline`)).json(),
        ).timeline.clips.map((clip) => [clip.start, clip.duration]);

      await page.goto(`/#project/${project.id}`);
      await page.getByRole("button", { name: "Script", exact: true }).click();
      const panel = page.getByRole("region", { name: "Script editor" });
      const word = (name: string) =>
        panel.getByRole("button", { name, exact: true });
      // The server makes the cut, but its reply reaches the page only after Undo is pressed.
      let answered!: () => void;
      const cutMade = new Promise<void>((resolve) => (answered = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      await page.route(`**${url}/transcripts/*/cuts`, async (route) => {
        const response = await route.fetch();
        answered();
        await released;
        await route.fulfill({ response });
      });
      await word("two").click();
      await page.keyboard.press("Delete");
      await cutMade;
      expect(await clips()).toEqual([
        [0, 30],
        [30, 30],
      ]);
      if (!laterNote) {
        await page.keyboard.press("Control+z");
        release();
        await expect.poll(clips).toEqual([[0, 90]]);
        await expect(word("two")).not.toHaveClass(/word-cut/);
        return;
      }
      // Another tab leaves a note before the reply arrives, and Undo is pressed while the read the
      // note starts is under way. The Undo was pressed for the cut, so it is refused rather than
      // taking the note, even though that read lands after the reply and already lists the cut.
      let refreshed!: () => void;
      const refreshing = new Promise<void>((resolve) => (refreshed = resolve));
      let finishRefresh!: () => void;
      const refreshHeld = new Promise<void>(
        (resolve) => (finishRefresh = resolve),
      );
      await page.route(`**${url}/history`, async (route) => {
        refreshed();
        await refreshHeld;
        await route.continue();
      });
      const note = await request.post(`${url}/annotations`, {
        data: { kind: "comment", body: "From another tab", time: 0 },
      });
      const noteEntry = note.headers()["x-cutroom-history-entry"];
      expect(noteEntry).toBeTruthy();
      await refreshing;
      await page.keyboard.press("Control+z");
      release();
      await expect(word("two")).toHaveClass(/word-cut/);
      finishRefresh();

      await expect(
        page.getByText(
          "The next history action changed. Use Undo or Redo again.",
        ),
      ).toBeVisible();
      const history = z
        .object({
          entries: z.array(z.object({ id: z.string(), undone: z.boolean() })),
        })
        .parse(await (await request.get(`${url}/history`)).json());
      expect(history.entries.find(({ id }) => id === noteEntry)?.undone).toBe(
        false,
      );
    },
  );

test("cutting a word a tag repeats cuts both places, and the panel says where the other now is", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Tag cut" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=30",
    "-t",
    "3",
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "take.webm"),
  ]);
  // A tag after the take plays "two" again.
  const placed = 'style="position:absolute;inset:0;width:100%;height:100%"';
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="4"><video id="take" class="clip" src="take.webm" ${placed} data-start="0" data-duration="3" data-track-index="0"></video><video id="tag" class="clip" src="take.webm" ${placed} data-start="3" data-duration="1" data-media-start="1" data-track-index="0"></video></main></body></html>`,
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${url}/transcripts/import`, {
    data: {
      mediaPath: "take.webm",
      words: [
        { id: "one", text: "One", start: 0, end: 1 },
        { id: "two", text: "two", start: 1, end: 2 },
        { id: "three", text: "three", start: 2, end: 3 },
      ],
    },
  });
  expect(imported.ok()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  // Extending across a word also selects its copy in the tag. Shrinking clears both.
  await word("One").click();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(word("two (repeated)")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(word("two (repeated)")).toHaveAttribute("aria-pressed", "false");
  await word("two").click();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();

  await expect(word("two")).toHaveClass(/word-cut/);
  // The tag played "two" at 3 s; with the take's "two" gone, that place is now at 2 s.
  await expect(panel.getByRole("status")).toHaveText("Also cut at 00:02.00.");
  await panel.screenshot({ path: test.info().outputPath("also-cut.png") });
  const { timeline } = TimelineViewSchema.parse(
    await (await request.get(`${url}/timeline`)).json(),
  );
  expect(
    timeline.clips.map((clip) => [clip.start, clip.duration, clip.mediaStart]),
  ).toEqual([
    [0, 30, 0],
    [30, 30, 2],
  ]);
  // Undone, the cut took nothing anywhere, so the notice goes with it.
  await page.keyboard.press("Control+z");
  await expect(word("two")).not.toHaveClass(/word-cut/);
  await expect(panel.getByRole("status")).toHaveCount(0);
});

test("Script opens the microphone transcript attached with a linked cut and imports a WhisperX replacement", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Attached script" },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=320x180:r=30:d=4",
    "-c:v",
    "libx264",
    join(project.path, "screen.mp4"),
  ]);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=4",
    join(project.path, "mic.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="4"><video id="screen" muted src="screen.mp4" data-start="0" data-duration="4" data-track-index="0" data-link="pair"></video><audio id="mic" src="mic.wav" data-start="0" data-duration="4" data-track-index="1" data-link="pair"></audio></main></body></html>',
  );
  const url = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(url + "/timeline")).json(),
  );
  const edited = await request.post(url + "/commands", {
    data: {
      expectedRevision: revision,
      commands: [
        { type: "removeRanges", ranges: [{ from: 30, to: 60 }], ripple: true },
      ],
      transcript: {
        mediaPath: "mic.wav",
        words: [
          { w: "Start", s: 0.1, e: 0.9 },
          { w: "repeat", s: 1.2, e: 1.6 },
          { w: "here", s: 2.1, e: 2.4 },
        ],
      },
    },
  });
  expect(edited.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(page.getByLabel("Footage", { exact: true })).toHaveText(
    "mic.wav",
  );
  const panel = page.getByRole("region", { name: "Script editor" });
  await expect(panel.locator(".word-cut")).toHaveText("repeat");
  await panel.getByRole("button", { name: "repeat", exact: true }).click();
  await expect(
    panel.getByRole("button", { name: "Restore", exact: true }),
  ).toBeEnabled();
  await panel.locator('input[type="file"]').setInputFiles({
    name: "mic.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        segments: [
          {
            words: [
              { word: "New", start: 0.1, end: 0.6 },
              { word: "take", start: 1.25, end: 1.8 },
            ],
          },
        ],
      }),
    ),
  });
  await expect(panel.locator(".word-cut")).toHaveText("take");
  await expect(
    panel.getByRole("button", { name: "New", exact: true }),
  ).toBeVisible();
  // Both imports number their second word "word-2". Neither Restore nor Undo
  // should carry a selection to a different piece of speech.
  const selected = panel.locator("[data-word-id][aria-pressed=true]");
  await expect(selected).toHaveCount(0);
  await panel.getByRole("button", { name: "take", exact: true }).click();
  await expect(selected).toHaveText("take");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(panel.locator(".word-cut")).toHaveText("repeat");
  await expect(selected).toHaveCount(0);
});
