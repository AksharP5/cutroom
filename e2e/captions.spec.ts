import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, FrameLocator, Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import {
  CaptionLayoutSchema,
  CaptionsViewSchema,
} from "../src/shared/captions";
import { ExportJobSchema } from "../src/shared/export";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

const FPS = 30;
const SRT = [
  "1",
  "00:00:00,500 --> 00:00:02,000",
  "<i>Make room</i> for this",
  "",
  "2",
  "00:00:02,500 --> 00:00:04,000",
  "Cut these words",
  "",
  "3",
  "00:00:04,500 --> 00:00:06,000",
  "Keep the ending",
  "",
].join("\n");
/** The caption band: the lower title-safe area of a 1920 x 1080 frame. */
const BAND = "crop=iw*1536/1920:ih*160/1080:iw*192/1920:ih*820/1080";

/** A project whose root plays a clip with sound, 8 s unless asked, ready for a transcript. */
async function footageProject(
  request: APIRequestContext,
  name: string,
  {
    linked = false,
    seconds = 8,
    frame = { width: 1920, height: 1080 },
  }: {
    /** Places the clip as F9 does: muted picture on V1 linked to its sound on A1. */
    linked?: boolean;
    seconds?: number;
    /** The project's picture size; the footage fills it. */
    frame?: { width: number; height: number };
  } = {},
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, duration: seconds, ...frame },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=0x3a5f7f:s=1920x1080:r=30:d=${seconds}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=220:duration=${seconds}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(project.path, "talk.mp4"),
  ]);
  const source = SourceSchema.parse(
    await (
      await request.get(
        `/api/cutroom/projects/${project.id}/source?path=index.html`,
      )
    ).json(),
  );
  const content = source.content
    .replace(/<div id="(rule|headline|caption)"[^\n]*<\/div>\n/g, "")
    .replace(
      "</main>",
      linked
        ? `<video id="talk" class="clip" src="talk.mp4" style="position:absolute;inset:0;width:100%;height:100%" data-start="0" data-duration="${seconds}" data-track-index="0" data-link="talk" muted></video>\n<audio id="talk-audio" src="talk.mp4" data-start="0" data-duration="${seconds}" data-track-index="1" data-link="talk"></audio>\n</main>`
        : `<video id="talk" class="clip" src="talk.mp4" style="position:absolute;inset:0;width:100%;height:100%" data-start="0" data-duration="${seconds}" data-track-index="1" data-has-audio="true"></video>\n</main>`,
    );
  const written = await request.put(
    `/api/cutroom/projects/${project.id}/source`,
    {
      data: { path: "index.html", content, expectedVersion: source.version },
    },
  );
  expect(written.status(), await written.text()).toBe(200);
  return project;
}

const seek = async (page: Page, frame: number) => {
  await page
    .getByRole("button", { name: "Current time. Click to type a time." })
    .click();
  const field = page.getByRole("textbox", { name: "Go to time" });
  await field.pressSequentially(
    [0, Math.floor(frame / FPS / 60), Math.floor(frame / FPS) % 60, frame % FPS]
      .map((part) => String(part).padStart(2, "0"))
      .join(""),
  );
  await field.press("Enter");
};

/** The caption line the viewer shows, with the spoken word in brackets. */
const shownLines = (preview: FrameLocator) =>
  preview.locator(".caption-group").evaluateAll((groups) =>
    groups
      .filter((group) => {
        // The runtime hides lines outside their time; they keep their layout box.
        const style = getComputedStyle(group);
        return style.visibility !== "hidden" && style.display !== "none";
      })
      .map((group) =>
        [...group.querySelectorAll(".caption-word")]
          .map((word) => {
            const style = getComputedStyle(word);
            const marked =
              style.color === "rgb(255, 213, 74)" ||
              style.backgroundColor === "rgb(255, 213, 74)";
            return marked ? `[${word.textContent}]` : word.textContent;
          })
          .join(" "),
      )
      .join(" | "),
  );

const shownAt = async (
  page: Page,
  preview: FrameLocator,
  frame: number,
  expected: string,
) => {
  await seek(page, frame);
  await expect.poll(() => shownLines(preview)).toBe(expected);
};

test("a person imports subtitles, adds captions, restyles and corrects them, and they follow a script cut", async ({
  page,
  request,
}, info) => {
  const project = await footageProject(request, "Captions by hand");
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  // The import goes to the chosen footage, so wait for the panel to list it.
  await expect(page.getByLabel("Footage", { exact: true })).toHaveText(
    "talk.mp4",
  );
  await page.locator('.script-panel input[type="file"]').setInputFiles({
    name: "talk.srt",
    mimeType: "text/plain",
    buffer: Buffer.from(SRT),
  });
  await expect(page.locator(".transcript-words")).toHaveText(
    /Make room for this Cut these words Keep the ending/,
  );
  // Copying takes the rendered text, so the words must keep their spaces there too.
  // Each chunk is content-visibility: auto, so its rendered text arrives a frame after the words.
  await expect(page.locator(".transcript-words")).toContainText(
    "Make room for this",
    { useInnerText: true },
  );
  await page.getByRole("button", { name: "Add captions" }).click();
  const style = page.getByRole("combobox", { name: "Caption style" });
  await expect(style).toHaveText("Karaoke");
  const preview = page.frameLocator("iframe[data-live]");
  // Each cue is a line; "Make room for this" spends its 1.5 s by word length.
  await shownAt(page, preview, 30, "Make [room] for this");
  await shownAt(page, preview, 110, "Cut these [words]");

  await waitForPreview(page, { timing: true });
  const line = preview.locator(".caption-group").nth(1);
  const shown = await line.elementHandle();
  await style.click();
  await page.getByRole("option", { name: "Word highlight" }).click();
  await expect(style).toHaveText("Word highlight");
  await expect(line.locator(".caption-word").last()).toHaveCSS(
    "background-color",
    "rgb(255, 213, 74)",
  );
  await page.getByRole("combobox", { name: "Font", exact: true }).click();
  await page.getByRole("option", { name: "Fraunces" }).click();
  await expect(line).toHaveCSS("font-family", /Fraunces/);
  expect(await shown.evaluate((node) => node.isConnected)).toBe(true);
  await shownAt(page, preview, 30, "Make [room] for this");

  await page.locator(".transcript-words button", { hasText: /^room/ }).click();
  await page
    .locator(".edit-picture")
    .screenshot({ path: info.outputPath("caption-transform-before.png") });

  await page.getByRole("button", { name: "Caption", exact: true }).click();
  await page.getByRole("menuitem", { name: "Transform words" }).click();
  const wordTransform = page.getByRole("form", {
    name: "Caption word transform",
  });
  await wordTransform
    .getByRole("spinbutton", { name: "Caption X position" })
    .fill("12");
  await wordTransform
    .getByRole("spinbutton", { name: "Caption Y position" })
    .fill("-48");
  await wordTransform
    .getByRole("spinbutton", { name: "Caption scale" })
    .fill("125");
  await wordTransform
    .getByRole("spinbutton", { name: "Caption rotation" })
    .fill("12");
  await wordTransform.screenshot({
    path: info.outputPath("caption-transform-form.png"),
  });
  await wordTransform.getByRole("button", { name: "Apply" }).click();
  // Finishing with a caption, saved or not, goes back to its word in the script.
  const edited = page.locator(".transcript-words button", { hasText: /^room/ });
  await expect(edited).toBeFocused();
  const transformed = preview.locator(".caption-word", { hasText: /^room$/ });
  await expect(transformed).toHaveCSS("translate", "12px -48px");
  await expect(transformed).toHaveCSS("scale", "1.25");
  await expect(transformed).toHaveCSS("rotate", "12deg");
  await page
    .locator(".edit-picture")
    .screenshot({ path: info.outputPath("caption-transform-result.png") });

  await page.getByRole("button", { name: "Caption", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit caption" }).click();
  await page.getByRole("textbox", { name: "Caption text" }).press("Escape");
  await expect(edited).toBeFocused();
  await page.getByRole("button", { name: "Caption", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit caption" }).click();
  await page.getByRole("textbox", { name: "Caption text" }).fill("<b>ROOM</b>");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(edited).toBeFocused();
  await shownAt(page, preview, 30, "Make [<b>ROOM</b>] for this");
  await expect(
    preview.locator(".caption-word", { hasText: "<b>ROOM</b>" }),
  ).toHaveCSS("translate", "12px -48px");

  const secondCue = page.locator(".transcript-words button", {
    hasText: /^Cut/,
  });
  await secondCue.click();
  await page.getByRole("button", { name: "Caption", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit caption" }).click();
  await page.getByRole("textbox", { name: "Caption text" }).fill("Remove");
  await page.getByRole("button", { name: "Save" }).click();
  await shownAt(page, preview, 110, "Remove these [words]");
  await page
    .locator(".edit-picture")
    .screenshot({ path: info.outputPath("before-cut.png") });

  // Cutting the second cue's words ripples the footage 1.5 s earlier; its captions follow.
  await expect(secondCue).toHaveAttribute("aria-pressed", "true");
  await page
    .locator(".transcript-words button", { hasText: /^words/ })
    .click({ modifiers: ["ControlOrMeta"] });
  await page
    .locator(".script-selection-bar")
    .getByRole("button", { name: "Cut", exact: true })
    .click();
  await shownAt(page, preview, 125, "Keep the [ending]");
  await expect(
    page.getByText("These captions don't match the footage or picture size."),
  ).toHaveCount(0);

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page
      .getByRole("button", { name: "Export captions" })
      .click()
      .then(() => page.getByRole("menuitem", { name: "VTT" }).click()),
  ]);
  expect(download.suggestedFilename()).toBe("talk.vtt");
  expect(await readFile(await download.path(), "utf8")).toBe(
    [
      "WEBVTT",
      "",
      "00:00:00.500 --> 00:00:02.000",
      "Make &lt;b&gt;ROOM&lt;/b&gt; for this",
      "",
      "00:00:03.000 --> 00:00:04.500",
      "Keep the ending",
      "",
    ].join("\n"),
  );

  await secondCue.click();
  await page
    .locator(".transcript-words button", { hasText: /^words/ })
    .click({ modifiers: ["ControlOrMeta"] });
  const actions = page.locator(".script-selection-bar");
  await actions.getByRole("button", { name: "Restore", exact: true }).click();
  await shownAt(page, preview, 110, "Remove these [words]");
  await page
    .locator(".edit-picture")
    .screenshot({ path: info.outputPath("after-restore.png") });

  const spoken = page.locator(".transcript-words [data-word-id]");
  await spoken.first().click();
  await spoken.last().click({ modifiers: ["ControlOrMeta"] });
  await actions.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(preview.locator(".caption-stage")).toHaveCount(1);
  await expect(preview.locator(".caption-group")).toHaveCount(0);
  await page
    .locator(".edit-picture")
    .screenshot({ path: info.outputPath("all-cut.png") });
});

const result = <T>(schema: z.ZodType<T>, value: unknown) => {
  expect(
    z.object({ isError: z.boolean().optional() }).parse(value).isError,
    JSON.stringify(value),
  ).not.toBe(true);
  return z
    .object({ structuredContent: z.object({ result: schema }) })
    .parse(value).structuredContent.result;
};

/**
 * How far red stands above blue in the caption band: the yellow highlight raises it. The band turns
 * to RGB before it shrinks, because some FFmpeg builds read a BT.709 video as BT.601 when one step
 * does both and shrinks it this far.
 */
const warmth = async (path: string, frames: number[] = [0]) => {
  const { stdout } = await promisify(execFile)(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      `select=${frames.map((frame) => `eq(n\\,${frame})`).join("+")},${BAND},format=rgb24,scale=1:1:flags=area`,
      "-fps_mode",
      "passthrough",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer" },
  );
  return frames.map((_, index) => stdout[index * 3]! - stdout[index * 3 + 2]!);
};

async function highlightCentre(path: string, frame = 0) {
  const { stdout } = await promisify(execFile)(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      path,
      "-vf",
      `select=eq(n\\,${frame}),scale=480:270:flags=area,format=rgb24`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer" },
  );
  let x = 0;
  let y = 0;
  let count = 0;
  for (let i = 0; i < stdout.length; i += 3) {
    const [r, g, b] = [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!];
    if (r < 220 || g < 170 || g > 245 || b > 110) continue;
    const pixel = i / 3;
    x += pixel % 480;
    y += Math.floor(pixel / 480);
    count++;
  }
  expect(count).toBeGreaterThan(10);
  return { x: (x * 4) / count, y: (y * 4) / count };
}

test("a delayed caption face keeps the line visible and cannot undo a later font or seek", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Delayed caption face");
  const file = join(project.path, "index.html");
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(
      'font-family: "Fraunces";',
      "$& unicode-range: U+0041-007A;",
    ),
  );
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.mp4",
      elementId: "talk",
      format: "srt",
      text: SRT,
    },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  expect(generated.ok(), await generated.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await waitForPreview(page, { timing: true });
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 30, "Make [room] for this");
  const line = preview.locator(".caption-group:visible");
  const font = page.getByRole("combobox", { name: "Font", exact: true });
  const release = Promise.withResolvers<void>();
  const face = "**/Fraunces-var.woff2*";
  await page.route(face, async (route) => {
    await release.promise;
    await route.continue();
  });
  const loading = page.waitForRequest(face);
  await font.click();
  await page.getByRole("option", { name: "Fraunces" }).click();
  const pending = await loading;
  try {
    await expect(line).toHaveCSS("font-family", /Instrument Sans/);
    await font.click();
    await page.getByRole("option", { name: "Oswald" }).click();
    await seek(page, 90);
    await expect(line).toHaveCSS("font-family", /Oswald/);
    await expect(line).toHaveText("Cut these words");
  } finally {
    release.resolve();
  }
  await pending.response();
  await line.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
  });
  await expect(line).toHaveCSS("font-family", /Oswald/);
  await expect(line).toHaveText("Cut these words");
});

test("Export offers to update captions that miss a word the footage says", async ({
  page,
  request,
}, info) => {
  const project = await footageProject(request, "Missing word");
  const spoken = [
    { id: "w0", text: "I", start: 1, end: 1.3 },
    { id: "w1", text: "had", start: 1.4, end: 1.7 },
    { id: "w2", text: "a", start: 1.72, end: 1.84 },
    { id: "w3", text: "backup.", start: 1.9, end: 2.4 },
  ];
  const imported = await request.post(
    `/api/cutroom/projects/${project.id}/transcripts/import`,
    {
      data: {
        mediaPath: "talk.mp4",
        words: spoken.filter(({ text }) => text !== "a"),
      },
    },
  );
  expect(imported.ok(), await imported.text()).toBe(true);
  const { id } = z.object({ id: z.string() }).parse(await imported.json());
  const added = await request.post(
    `/api/cutroom/projects/${project.id}/captions`,
    { data: { action: "generate", transcriptId: id } },
  );
  expect(added.ok(), await added.text()).toBe(true);
  const metadata = join(project.path, "cutroom.json");
  const saved = JSON.parse(await readFile(metadata, "utf8"));
  saved.transcripts[0].words = spoken;
  await writeFile(metadata, JSON.stringify(saved));

  await page.goto(`/#project/${project.id}`);
  const preview = page.frameLocator("iframe[data-live]");
  await waitForPreview(page);
  await shownAt(page, preview, 45, "I [had] backup.");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  const notice = dialog.getByText(
    "These captions don't match the footage or picture size.",
  );
  await expect(notice).toBeVisible();
  await dialog.screenshot({ path: info.outputPath("export-notice.png") });
  await dialog.getByRole("button", { name: "Update captions" }).click();
  await expect(notice).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect.poll(() => shownLines(preview)).toBe("I [had] a backup.");
});

test("caption layout follows a drag, cancels with Escape and splits and joins at a word", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Caption layout");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: { mediaPath: "talk.mp4", format: "srt", text: SRT },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId, style: "plain" },
  });
  const { file } = CaptionsViewSchema.parse(await generated.json());
  const read = () => readFile(join(project.path, file), "utf8");
  const before = await read();
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const layout = page.getByRole("button", { name: "Layout", exact: true });
  await expect(layout).toHaveAttribute("aria-expanded", "false");
  await layout.click();
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 30, "Make room for this");
  const stage = preview.locator(".caption-stage");
  const loaded = await stage.evaluate(() => performance.timeOrigin);
  const position = page.getByRole("textbox", { name: "Caption position" });
  const shownPosition = () =>
    stage.evaluate((stage) =>
      Number.parseFloat(getComputedStyle(stage).bottom),
    );
  const handle = page.getByRole("button", {
    name: "Move all captions vertically",
  });
  const drag = async () => {
    await handle.hover();
    const { x, y, width, height } = (await handle.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + 25, y + height / 2 - 45, {
      steps: 5,
    });
    await expect(position).not.toHaveValue("10%");
    const live = Number.parseFloat(await position.inputValue());
    await expect.poll(shownPosition).toBeCloseTo(live * 10.8, 1);
    await expect(page.locator(".caption-baseline")).toBeVisible();
  };
  await drag();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(position).toHaveValue("10%");
  await expect(preview.locator(".caption-stage")).toHaveCSS("bottom", "108px");
  await drag();
  await page.mouse.up();
  await expect.poll(read).not.toBe(before);
  await expect(position).toBeEnabled();
  await expect(preview.locator("[data-caption-layout]")).toHaveAttribute(
    "data-caption-layout",
    /"bottom":/,
  );
  expect(await stage.evaluate(() => performance.timeOrigin)).toBe(loaded);
  const moved = await read();
  const bottom = Number.parseFloat(await position.inputValue());
  const at = (steps: number) => Number((bottom + steps).toFixed(1));
  const second = Promise.withResolvers<void>();
  let presses = 0;
  await page.route(`**${path}/captions`, async (route) => {
    if (route.request().method() === "POST" && ++presses === 2)
      await second.promise;
    await route.continue();
  });
  await handle.focus();
  const samples = await stage.evaluateHandle((stage) => {
    const positions: number[] = [];
    let frame: number;
    const sample = () => {
      positions.push(Number.parseFloat(getComputedStyle(stage).bottom));
      frame = requestAnimationFrame(sample);
    };
    sample();
    return () => {
      cancelAnimationFrame(frame);
      return positions;
    };
  });
  const savedPosition = async () => {
    const layout = await preview
      .locator("[data-caption-layout]")
      .getAttribute("data-caption-layout");
    return CaptionLayoutSchema.parse(JSON.parse(layout ?? "{}")).bottom;
  };
  try {
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowUp");
    await expect.poll(savedPosition).toBe(at(1));
    await expect(position).toHaveValue(`${at(3)}%`);
    await expect.poll(shownPosition).toBeCloseTo(at(3) * 10.8, 1);
  } finally {
    second.resolve();
  }
  await expect.poll(savedPosition).toBe(at(3));
  const positions = await samples.evaluate((stop) => stop());
  expect(positions.at(-1)).toBeCloseTo(at(3) * 10.8, 1);
  expect(positions).toEqual(positions.toSorted((a, b) => a - b));
  await expect(handle).toBeFocused();
  for (const steps of [2, 1, 0]) {
    await page.keyboard.press("Control+z");
    await expect(position).toHaveValue(`${at(steps)}%`);
    await expect.poll(shownPosition).toBeCloseTo(at(steps) * 10.8, 1);
  }
  expect(await read()).toBe(moved);
  const split = page.getByRole("button", { name: "Split before for" });
  const release = Promise.withResolvers<void>();
  await page.route(`**${path}/captions`, async (route) => {
    if (route.request().method() === "POST") await release.promise;
    await route.continue();
  });
  try {
    await page.getByRole("button", { name: "Split before this" }).click();
    await split.click();
    await expect(page.locator(".caption-seek")).toHaveText(["Make", "room"]);
  } finally {
    release.resolve();
  }
  await expect.poll(() => shownLines(preview)).toBe("Make room");
  await shownAt(page, preview, 52, "this");
  await page.getByRole("button", { name: "Join previous" }).press("Enter");
  await expect.poll(() => shownLines(preview)).toBe("for this");
  await page.keyboard.press("Control+z");
  await expect.poll(() => shownLines(preview)).toBe("this");
  await shownAt(page, preview, 42, "for");
  for (const expected of ["Make room for", "Make room for this"]) {
    await page.keyboard.press("Control+z");
    await expect.poll(() => shownLines(preview)).toBe(expected);
  }
  expect(await read()).toBe(moved);
  await page.keyboard.press("Control+z");
  await expect.poll(read).toBe(before);
});

test("caption colours preview before saving and undo separately from words per line", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Caption colours");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: { mediaPath: "talk.mp4", format: "srt", text: SRT },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId, style: "karaoke" },
  });
  const { file } = CaptionsViewSchema.parse(await generated.json());
  const read = () => readFile(join(project.path, file), "utf8");
  const before = await read();
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await page.getByRole("button", { name: "Layout", exact: true }).click();
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 30, "Make [room] for this");
  const words = preview.locator(".caption-group:visible .caption-word");
  const loaded = await words.first().evaluate(() => performance.timeOrigin);
  const choose = async (
    label: string,
    index: number,
    hex: string,
    css: string,
  ) => {
    const swatch = page.getByLabel(`Caption ${label} colour`);
    const saved = await read();
    await swatch.evaluate((input: HTMLInputElement, colour) => {
      const set = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      for (const value of ["#203040", colour]) {
        set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }, hex);
    await expect(words.nth(index)).toHaveCSS("color", css);
    expect(await read()).toBe(saved);
    await swatch.dispatchEvent("change");
    await expect(preview.locator("[data-caption-layout]")).toHaveAttribute(
      "data-caption-layout",
      new RegExp(hex),
    );
    await expect(words.nth(index)).toHaveCSS("color", css);
  };
  await choose("text", 0, "#ffe0b3", "rgb(255, 224, 179)");
  await choose("highlight", 1, "#6bfde8", "rgb(107, 253, 232)");
  await page.getByRole("combobox", { name: "Words per line" }).click();
  await page.getByRole("option", { name: "2", exact: true }).click();
  await expect(words).toHaveText(["Make", "room"]);
  await expect(words.nth(1)).toHaveCSS("color", "rgb(107, 253, 232)");
  await page.keyboard.press("Control+z");
  await expect(words).toHaveText(["Make", "room", "for", "this"]);
  await page.keyboard.press("Control+z");
  await expect(words.nth(1)).toHaveCSS("color", "rgb(255, 213, 74)");
  await expect(words.first()).toHaveCSS("color", "rgb(255, 224, 179)");
  await page.keyboard.press("Control+z");
  await expect(words.first()).toHaveCSS("color", "rgb(255, 255, 255)");
  expect(await read()).toBe(before);
  expect(await words.first().evaluate(() => performance.timeOrigin)).toBe(
    loaded,
  );
});

test("the captions lane shows where each line plays and follows cuts, a trim and a nudge of the captions clip, and undo", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Caption lane");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: { mediaPath: "talk.mp4", format: "srt", text: SRT },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  const { clipId } = CaptionsViewSchema.parse(await generated.json());
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const host = page.locator(`.tl-clip[data-clip="${clipId}"]`);
  await expect(host).toBeVisible();

  /** Whether a caption line is drawn at `seconds` of the timeline, along the bottom of the lane. */
  const lineAt = async (seconds: number) => {
    const { timeline } = TimelineViewSchema.parse(
      await (await request.get(`${path}/timeline`)).json(),
    );
    const clip = timeline.clips.find(({ id }) => id === clipId)!;
    const start = clip.start / FPS;
    const end = (clip.start + clip.duration) / FPS;
    if (seconds < start || seconds >= end) return false;
    return host.evaluate(
      (clip, { at }) => {
        const canvas = document.querySelector<HTMLCanvasElement>(".tl-bodies");
        if (!canvas) throw new Error("The timeline is not drawn.");
        const box = canvas.getBoundingClientRect();
        const lane = clip.getBoundingClientRect();
        const scale = canvas.width / box.width;
        const alpha = canvas
          .getContext("2d")!
          .getImageData(
            Math.round((lane.left + at * lane.width - box.left) * scale),
            Math.round((lane.bottom - 2 - box.top) * scale),
            1,
            1,
          ).data[3];
        return alpha === 255;
      },
      { at: (seconds - start) / (end - start) },
    );
  };
  const lines = (times: number[]) =>
    Promise.all(times.map((seconds) => lineAt(seconds)));
  // The cues play 0.5-2, 2.5-4 and 4.5-6 s, apart by half a second each.
  const probes = [1.25, 2.25, 3.25, 4.25, 5.25];
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, true, false, true]);

  // Cutting the second cue's words ripples the rest 1.5 s earlier, and its line goes with them.
  await page.locator(".transcript-words button", { hasText: /^Cut/ }).click();
  await page
    .locator(".transcript-words button", { hasText: /^words/ })
    .click({ modifiers: ["ControlOrMeta"] });
  await page
    .locator(".script-selection-bar")
    .getByRole("button", { name: "Cut", exact: true })
    .click();
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, true, true, false]);

  const viewer = page.getByRole("region", { name: "Viewer", exact: true });
  await viewer.click();
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, true, false, true]);

  // Cutting the opening words moves the captions clip's start, and every line stays on its words.
  await page.locator(".transcript-words button", { hasText: /^Make/ }).click();
  await page
    .locator(".transcript-words button", { hasText: /^this/ })
    .click({ modifiers: ["ControlOrMeta"] });
  await page
    .locator(".script-selection-bar")
    .getByRole("button", { name: "Cut", exact: true })
    .click();
  await expect
    .poll(() => lines(probes))
    .toEqual([true, true, true, true, false]);
  await viewer.click();
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, true, false, true]);

  // Lines past a trimmed end come back when the trim is undone, even after a reload.
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const trimmed = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [{ type: "trim", clipId, edge: "end", to: 3 * FPS }],
    },
  });
  expect(trimmed.ok(), await trimmed.text()).toBe(true);
  await page.reload();
  await expect(host).toBeVisible();
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, false, false, false]);
  await viewer.click();
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, true, false, true]);

  // Nudging the captions clip half a second carries its lines with it, with no captions read.
  await page.route(
    (url) => url.pathname === `${path}/captions/files`,
    () => {},
  );
  const startOf = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${path}/timeline`)).json(),
    ).timeline.clips.find(({ id }) => id === clipId)!.start;
  const before = await startOf();
  await host.click();
  for (let step = 0; step < 3; step++) await page.keyboard.press("Shift+.");
  await expect.poll(startOf).toBe(before + FPS / 2);
  await expect
    .poll(() => lines(probes))
    .toEqual([true, true, true, true, true]);
});

/** The captions clips of `path`'s project, by start, and whether the lane draws a line at given seconds on whichever plays there. */
function captionPieces(page: Page, request: APIRequestContext, path: string) {
  const pieces = async (composition = "index.html") =>
    TimelineViewSchema.parse(
      await (
        await request.get(
          `${path}/timeline?composition=${encodeURIComponent(composition)}`,
        )
      ).json(),
    )
      .timeline.clips.filter((clip) => clip.captions)
      .sort((a, b) => a.start - b.start);
  /** Whether a caption line is drawn at each of `times`, in seconds, on whichever piece plays there. */
  const lines = async (times: number[], composition?: string) => {
    const clips = await pieces(composition);
    return Promise.all(
      times.map(async (seconds) => {
        const clip = clips.find(
          ({ start, duration }) =>
            seconds >= start / FPS && seconds < (start + duration) / FPS,
        );
        if (!clip) return false;
        return page.locator(`.tl-clip[data-clip="${clip.id}"]`).evaluate(
          (element, at) => {
            const canvas =
              document.querySelector<HTMLCanvasElement>(".tl-bodies");
            if (!canvas) throw new Error("The timeline is not drawn.");
            const box = canvas.getBoundingClientRect();
            const lane = element.getBoundingClientRect();
            const scale = canvas.width / box.width;
            return (
              canvas
                .getContext("2d")!
                .getImageData(
                  Math.round((lane.left + at * lane.width - box.left) * scale),
                  Math.round((lane.bottom - 2 - box.top) * scale),
                  1,
                  1,
                ).data[3] === 255
            );
          },
          (seconds - clip.start / FPS) / (clip.duration / FPS),
        );
      }),
    );
  };
  return { pieces, lines };
}

test("a split captions clip shows its lines on both pieces, through a nudge, a trim, a reload and undo", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Split caption lane");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: { mediaPath: "talk.mp4", format: "srt", text: SRT },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  const { clipId } = CaptionsViewSchema.parse(await generated.json());
  await page.goto(`/#project/${project.id}`);
  const first = page.locator(`.tl-clip[data-clip="${clipId}"]`);
  await expect(first).toBeVisible();

  const { pieces, lines } = captionPieces(page, request, path);
  // The cues play 0.5-2, 2.5-4 and 4.5-6 s; the cut at 3 s crosses the second.
  const probes = [1.25, 2.75, 3.25, 4.25, 5.25];
  await expect
    .poll(() => lines(probes))
    .toEqual([true, true, true, false, true]);

  await first.click();
  await seek(page, 3 * FPS);
  await page.keyboard.press("e");
  await expect.poll(async () => (await pieces()).length).toBe(2);
  await expect
    .poll(() => lines(probes))
    .toEqual([true, true, true, false, true]);

  // The second piece moves half a second on its own, with no read of the captions.
  await page.route(
    (url) => url.pathname === `${path}/captions/files`,
    () => {},
  );
  const [, second] = await pieces();
  await page.locator(`.tl-clip[data-clip="${second!.id}"]`).click();
  for (let step = 0; step < 3; step++) await page.keyboard.press("Shift+.");
  await expect
    .poll(async () => (await pieces())[1]!.start)
    .toBe(second!.start + FPS / 2);
  await expect
    .poll(() => lines([2.75, 3.25, 3.75, 4.75, 5.25]))
    .toEqual([true, false, true, false, true]);
  await page.unrouteAll();

  // A trim of its end, after a reload, ends its lines there.
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const trimmed = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        { type: "trim", clipId: second!.id, edge: "end", to: 5 * FPS },
      ],
    },
  });
  expect(trimmed.ok(), await trimmed.text()).toBe(true);
  await page.reload();
  await expect(first).toBeVisible();
  await expect
    .poll(() => lines([2.75, 3.75, 4.25, 4.75, 5.25]))
    .toEqual([true, true, true, false, false]);

  // Undo takes back the trim, the nudges and the cut.
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  for (let step = 0; step < 5; step++) await page.keyboard.press("Control+z");
  await expect.poll(async () => (await pieces()).length).toBe(1);
  await expect
    .poll(() => lines(probes))
    .toEqual([true, true, true, false, true]);
});

test("a piece of split captions trimmed shorter shows its lines again when it is made longer", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Trimmed captions piece");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: { mediaPath: "talk.mp4", format: "srt", text: SRT },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  const { clipId } = CaptionsViewSchema.parse(await generated.json());
  const edit = async (...commands: CommandInput[]) => {
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${path}/timeline`)).json(),
    );
    const saved = await request.post(`${path}/commands`, {
      data: { expectedRevision: revision, commands },
    });
    expect(saved.ok(), await saved.text()).toBe(true);
  };
  // The cues play 0.5-2, 2.5-4 and 4.5-6 s.
  await edit({ type: "split", clipIds: [clipId], at: 4.2 * FPS });
  await edit({ type: "trim", clipId, edge: "end", to: 2 * FPS });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const shown = page
    .frameLocator("iframe[data-live]")
    .locator(".caption-group:visible");
  await seek(page, 5 * FPS);
  await expect(shown).toHaveText("Keep the ending");
  await seek(page, 3 * FPS);
  await expect(shown).toHaveCount(0);

  await edit({ type: "trim", clipId, edge: "end", to: 4 * FPS });
  await expect(shown).toHaveText("Cut these words");
});

test("each piece of a split captions clip shows its lines in a duplicate of the timeline, where each plays its own file", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Duplicated caption lane");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: { mediaPath: "talk.mp4", format: "srt", text: SRT },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  const { clipId } = CaptionsViewSchema.parse(await generated.json());
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const split = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [{ type: "split", at: 3 * FPS, clipIds: [clipId] }],
    },
  });
  expect(split.ok(), await split.text()).toBe(true);
  const duplicated = await request.post(`${path}/timelines/duplicate`, {
    data: { name: "Copy" },
  });
  expect(duplicated.ok(), await duplicated.text()).toBe(true);
  const { pieces, lines } = captionPieces(page, request, path);
  const copied = await pieces("Copy.html");
  expect(new Set(copied.map((clip) => clip.src)).size).toBe(2);

  await page.goto(`/#project/${project.id}`);
  await page.getByText("Media", { exact: true }).first().click();
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.getByRole("button", { name: /^Compositions/ }).click();
  await media.locator('[data-path="Copy.html"]').dblclick();
  const opened = page.getByRole("navigation", { name: "Composition" });
  await expect(opened).toHaveText("Copy");
  // The cues play 0.5-2, 2.5-4 and 4.5-6 s; the cut at 3 s crosses the second.
  const probes = [1.25, 2.75, 3.25, 4.25, 5.25];
  await expect
    .poll(() => lines(probes, "Copy.html"))
    .toEqual([true, true, true, false, true]);
  await page.reload();
  await expect(opened).toHaveText("Copy");
  await expect
    .poll(() => lines(probes, "Copy.html"))
    .toEqual([true, true, true, false, true]);
});

test("the captions lane inside a scene follows a script cut there", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Scene captions lane");
  const path = `/api/cutroom/projects/${project.id}`;
  await mkdir(join(project.path, "compositions"));
  await writeFile(
    join(project.path, "compositions", "scene.html"),
    `<div id="scene-root" data-composition-id="scene" data-width="1920" data-height="1080" data-fps="30" data-duration="8" style="position:absolute;inset:0">
    <video id="talk" class="clip" src="../talk.mp4" style="position:absolute;inset:0;width:100%;height:100%" data-start="0" data-duration="8" data-track-index="1" data-has-audio="true"></video>
</div>
`,
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<video id="talk"[^\n]*<\/video>/,
      '<div id="scene" class="clip" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="8" data-track-index="1" data-width="1920" data-height="1080"></div>',
    ),
  );
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.mp4",
      sourceFile: "compositions/scene.html",
      format: "srt",
      text: SRT,
    },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  // The scene's captions file sits beside it, so its clip names it relative to the scene.
  const { clipId, file } = CaptionsViewSchema.parse(await generated.json());
  expect(file).toBe("compositions/compositions/captions.html");
  await page.goto(`/#project/${project.id}`);
  await page.locator('.tl-clip[data-clip="scene"]').dblclick();
  const host = page.locator(`.tl-clip[data-clip="${clipId}"]`);
  await expect(host).toBeVisible();

  /** Whether a caption line is drawn at each of `times`, in seconds of the scene. */
  const lines = async (times: number[]) => {
    const { timeline } = TimelineViewSchema.parse(
      await (
        await request.get(
          `${path}/timeline?composition=compositions%2Fscene.html`,
        )
      ).json(),
    );
    const clip = timeline.clips.find(({ id }) => id === clipId)!;
    const start = clip.start / FPS;
    const end = (clip.start + clip.duration) / FPS;
    return host.evaluate(
      (clip, at) => {
        const canvas = document.querySelector<HTMLCanvasElement>(".tl-bodies");
        if (!canvas) throw new Error("The timeline is not drawn.");
        const box = canvas.getBoundingClientRect();
        const lane = clip.getBoundingClientRect();
        const scale = canvas.width / box.width;
        const context = canvas.getContext("2d")!;
        return at.map(
          (share) =>
            share >= 0 &&
            share < 1 &&
            context.getImageData(
              Math.round((lane.left + share * lane.width - box.left) * scale),
              Math.round((lane.bottom - 2 - box.top) * scale),
              1,
              1,
            ).data[3] === 255,
        );
      },
      times.map((seconds) => (seconds - start) / (end - start)),
    );
  };
  const probes = [1.25, 2.25, 3.25, 4.25, 5.25];
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, true, false, true]);

  await page.getByRole("button", { name: "Script", exact: true }).click();
  await page.locator(".transcript-words button", { hasText: /^Cut/ }).click();
  await page
    .locator(".transcript-words button", { hasText: /^words/ })
    .click({ modifiers: ["ControlOrMeta"] });
  await page
    .locator(".script-selection-bar")
    .getByRole("button", { name: "Cut", exact: true })
    .click();
  await expect
    .poll(() => lines(probes))
    .toEqual([true, false, true, true, false]);
});

test("correcting a word redraws only its line while the scene waits on fonts", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Caption word reload");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.mp4",
      elementId: "talk",
      format: "srt",
      text: SRT,
    },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId, style: "highlight" },
  });
  expect(generated.ok(), await generated.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await waitForPreview(page, { timing: true });
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 30, "Make [room] for this");

  const before = await page
    .locator(".edit-stage")
    .getAttribute("data-preview-ready");
  const release = Promise.withResolvers<void>();
  await page.route("**/*.woff2", async (route) => {
    await release.promise;
    await route.continue();
  });
  try {
    await page
      .locator(".transcript-words button", { hasText: /^room/ })
      .click();
    await page.getByRole("button", { name: "Caption", exact: true }).click();
    await page.getByRole("menuitem", { name: "Edit caption" }).click();
    await page.getByRole("textbox", { name: "Caption text" }).fill("ROOM");
    await page.getByRole("button", { name: "Save" }).click();
    await preview.locator(".caption-word", { hasText: /^ROOM$/ }).waitFor();
    expect(await shownLines(preview)).toBe("Make [ROOM] for this");
    await seek(page, 110);
  } finally {
    release.resolve();
  }
  await waitForPreview(page, { after: before });
  await expect.poll(() => shownLines(preview)).toBe("Cut these [words]");
});

test("a long take's karaoke and highlight captions animate only the line on screen", async ({
  page,
  request,
}) => {
  const cues = 40;
  const project = await footageProject(request, "Long captions", {
    seconds: cues * 3,
  });
  // Equal-length words share each 1.5 s cue evenly, half a second apiece.
  const at = (seconds: number) =>
    `00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(Math.floor(seconds % 60)).padStart(2, "0")},${String((seconds % 1) * 1000).padStart(3, "0")}`;
  const srt = Array.from(
    { length: cues },
    (_, index) =>
      `${index + 1}\n${at(index * 3 + 0.5)} --> ${at(index * 3 + 2)}\none two n${String(index).padStart(2, "0")}\n`,
  ).join("\n");
  const imported = await request.post(
    `/api/cutroom/projects/${project.id}/transcripts/subtitles`,
    {
      data: {
        mediaPath: "talk.mp4",
        elementId: "talk",
        format: "srt",
        text: srt,
      },
    },
  );
  expect(imported.ok(), await imported.text()).toBe(true);
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const preview = page.frameLocator("iframe[data-live]");
  const animations = () =>
    preview.locator("body").evaluate(() => document.getAnimations().length);
  for (const style of ["karaoke", "highlight"] as const) {
    const generated = await request.post(
      `/api/cutroom/projects/${project.id}/captions`,
      { data: { action: "generate", transcriptId, style } },
    );
    expect(generated.ok(), await generated.text()).toBe(true);
    await page.goto(`/#project/${project.id}`);
    // The middle of each cue's second word, near the start and the end of the take.
    await shownAt(page, preview, 128, "one [two] n01");
    expect(await animations()).toBeLessThanOrEqual(1);
    await shownAt(page, preview, 3458, "one [two] n38");
    expect(await animations()).toBeLessThanOrEqual(1);
    await shownAt(page, preview, 3443, "[one] two n38");
  }
});

test("an export that starts inside a caption line marks the word spoken on its first frame", async ({
  request,
}, testInfo) => {
  const project = await footageProject(request, "Caption word edge");
  // "omega" starts 0.13 ms before frame 46 (1.53333 s), less than a millisecond.
  const imported = await request.post(
    `/api/cutroom/projects/${project.id}/transcripts/import`,
    {
      data: {
        mediaPath: "talk.mp4",
        elementId: "talk",
        words: [
          { id: "w1", text: "alpha", start: 1, end: 1.5332 },
          { id: "w2", text: "omega", start: 1.5332, end: 2 },
        ],
      },
    },
  );
  expect(imported.ok(), await imported.text()).toBe(true);
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(
    `/api/cutroom/projects/${project.id}/captions`,
    { data: { action: "generate", transcriptId, style: "highlight" } },
  );
  expect(generated.ok(), await generated.text()).toBe(true);
  const markAt = async (frame: number) => {
    const response = await request.get(
      `/api/projects/${project.id}/thumbnail/index.html?t=${frame / FPS}&format=png&output=source`,
    );
    expect(response.status(), await response.text()).toBe(200);
    const path = testInfo.outputPath(`edge-${frame}.png`);
    await writeFile(path, await response.body());
    return (await highlightCentre(path)).x;
  };
  const alpha = await markAt(35);
  const omega = await markAt(55);
  // The export's first capture reaches the line while it is still hidden.
  const started = await request.post(`/api/projects/${project.id}/export`, {
    data: { range: { start: 46, end: 48 }, quality: "high" },
  });
  expect(started.ok(), await started.text()).toBe(true);
  const { jobId } = z.object({ jobId: z.string() }).parse(await started.json());
  const job = async () =>
    ExportJobSchema.parse(
      await (await request.get(`/api/render/${jobId}`)).json(),
    );
  await expect
    .poll(async () => (await job()).status, { timeout: 120_000 })
    .toBe("complete");
  const exported = (await highlightCentre((await job()).outputPath!, 0)).x;
  expect(omega - alpha).toBeGreaterThan(100);
  expect(Math.abs(exported - omega)).toBeLessThanOrEqual(4);
});

test("a script cut takes a linked picture and its sound out together, and undo puts both back", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Linked script cut", {
    linked: true,
  });
  const lanes = async () => {
    const { timeline } = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    return (["video", "audio"] as const).map((kind) =>
      timeline.clips
        .filter((clip) => clip.kind === kind && clip.src === "talk.mp4")
        .sort((a, b) => a.start - b.start)
        .map((clip) => [clip.start, clip.duration, clip.link]),
    );
  };
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(page.getByLabel("Footage", { exact: true })).toHaveText(
    "talk.mp4",
  );
  await page.locator('.script-panel input[type="file"]').setInputFiles({
    name: "talk.srt",
    mimeType: "text/plain",
    buffer: Buffer.from(SRT),
  });
  await expect(page.locator(".transcript-words")).toHaveText(
    /Make room for this Cut these words Keep the ending/,
  );
  // Copying takes the rendered text, so the words must keep their spaces there too.
  // Each chunk is content-visibility: auto, so its rendered text arrives a frame after the words.
  await expect(page.locator(".transcript-words")).toContainText(
    "Make room for this",
    { useInnerText: true },
  );
  await page.locator(".transcript-words button", { hasText: /^Cut/ }).click();
  await page
    .locator(".transcript-words button", { hasText: /^words/ })
    .click({ modifiers: ["ControlOrMeta"] });
  await page.keyboard.press("Delete");
  // "Cut these words" spans 2.5 s to 4 s: both lanes lose those 45 frames at the same cut.
  await expect.poll(lanes).toEqual([
    [
      [0, 75, "talk"],
      [75, 120, expect.any(String)],
    ],
    [
      [0, 75, "talk"],
      [75, 120, expect.any(String)],
    ],
  ]);
  const [picture, sound] = await lanes();
  expect(picture![1]![2]).toBe(sound![1]![2]);
  expect(picture![1]![2]).not.toBe("talk");
  await page.keyboard.press("Control+z");
  await expect.poll(lanes).toEqual([[[0, 240, "talk"]], [[0, 240, "talk"]]]);
});

test("with captions placed, a razor through the footage and its undo keep the document, and the captions stay in time through a move", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Captions live timing", {
    linked: true,
  });
  const edit = async (commands: CommandInput[]) => {
    const { revision } = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const response = await request.post(
      `/api/cutroom/projects/${project.id}/commands`,
      {
        data: {
          composition: "index.html",
          expectedRevision: revision,
          commands,
        },
      },
    );
    expect(response.ok(), await response.text()).toBe(true);
  };
  // The razor needs V1 to hold only the footage, whatever the starter put there.
  const starter = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  ).timeline.clips.filter((clip) => clip.track === 0 && clip.id !== "talk");
  if (starter.length)
    await edit([
      {
        type: "remove",
        clipIds: starter.map(({ id }) => id),
        ripple: false,
      },
    ]);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(page.getByLabel("Footage", { exact: true })).toHaveText(
    "talk.mp4",
  );
  await page.locator('.script-panel input[type="file"]').setInputFiles({
    name: "talk.srt",
    mimeType: "text/plain",
    buffer: Buffer.from(SRT),
  });
  await page.getByRole("button", { name: "Add captions" }).click();
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 30, "Make [room] for this");
  // Adding captions saves the clip, then marks its track, and the mark reloads the preview.
  // Start from a document that has both.
  await page.reload();
  await waitForPreview(page, { timing: true });
  const stage = page.locator(".edit-stage");
  const document = await page.locator("iframe[data-live]").getAttribute("src");
  const inPlace = async (change: () => Promise<unknown>) => {
    const previous = await stage.getAttribute("data-preview-ready");
    await change();
    await waitForPreview(page, { after: previous });
    expect(await page.locator("iframe[data-live]").getAttribute("src")).toBe(
      document,
    );
  };
  const undo = () =>
    page
      .getByRole("button", { name: /^Current time/ })
      .focus()
      .then(() => page.keyboard.press("Control+z"));
  const { timeline } = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  const captions = timeline.clips.find((clip) => clip.kind === "composition")!;

  await inPlace(() =>
    edit([{ type: "split", at: 45, clipIds: ["talk", "talk-audio"] }]),
  );
  // Undo takes the razor once the timeline shows it.
  const clips = page.locator(
    ".tl-lanes [data-clip], .tl-lanes [data-clip-description]",
  );
  await expect(clips).toHaveCount(5);
  await shownAt(page, preview, 30, "Make [room] for this");
  await shownAt(page, preview, 110, "Cut these [words]");
  await inPlace(undo);
  await expect(clips).toHaveCount(3);
  await shownAt(page, preview, 30, "Make [room] for this");

  // A moved captions clip takes a fresh document; its words still play where they are spoken.
  let previous = await stage.getAttribute("data-preview-ready");
  await edit([
    { type: "move", clipIds: [captions.id], by: 15, mode: "overwrite" },
  ]);
  await waitForPreview(page, { after: previous });
  await shownAt(page, preview, 45, "Make [room] for this");
  await shownAt(page, preview, 125, "Cut these [words]");
  previous = await stage.getAttribute("data-preview-ready");
  await undo();
  await waitForPreview(page, { after: previous });
  await shownAt(page, preview, 30, "Make [room] for this");
  await shownAt(page, preview, 110, "Cut these [words]");
});

test("the razor leaves generated captions whole until a person targets them", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Captions razor");
  const lanes = async () => {
    const { timeline } = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const captions = timeline.tracks.find((track) => track.name === "Captions");
    const starts = (track?: number) =>
      timeline.clips
        .filter((clip) => clip.track === track)
        .map((clip) => clip.start)
        .sort((a, b) => a - b);
    return {
      talk: starts(timeline.clips.find((clip) => clip.id === "talk")?.track),
      captions: starts(captions?.index),
    };
  };
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(page.getByLabel("Footage", { exact: true })).toHaveText(
    "talk.mp4",
  );
  await page.locator('.script-panel input[type="file"]').setInputFiles({
    name: "talk.srt",
    mimeType: "text/plain",
    buffer: Buffer.from(SRT),
  });
  await page.getByRole("button", { name: "Add captions" }).click();
  await expect.poll(lanes).toEqual({ talk: [0], captions: [15] });
  const timeline = page.getByRole("region", { name: "Timeline" });
  const autoSelect = timeline.getByRole("button", { name: "Auto-select V2" });
  await expect(autoSelect).toHaveAttribute("aria-pressed", "false");

  // E cuts the footage under the playhead and leaves the captions in one piece.
  await seek(page, 60);
  await page.keyboard.press("e");
  await expect.poll(lanes).toEqual({ talk: [0, 60], captions: [15] });

  // Selecting the captions clip targets it.
  const { captions } = z
    .object({ captions: z.array(CaptionsViewSchema) })
    .parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/captions`)
      ).json(),
    );
  await timeline.locator(`[data-clip="${captions[0]!.clipId}"]`).click();
  await seek(page, 90);
  await page.keyboard.press("e");
  await expect.poll(lanes).toEqual({ talk: [0, 60], captions: [15, 90] });

  // Turning auto-select on puts the track back in every razor.
  await autoSelect.click();
  await expect(autoSelect).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await seek(page, 150);
  await page.keyboard.press("e");
  await expect.poll(lanes).toEqual({
    talk: [0, 60, 150],
    captions: [15, 90, 150],
  });
});

test("opening generated captions goes to their footage's caption settings in Script, and an authored captions scene still opens", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Open captions");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x7f5f3a:s=1920x1080:r=30:d=8",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:duration=8",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(project.path, "screen.mp4"),
  ]);
  await mkdir(join(project.path, "compositions"));
  await writeFile(
    join(project.path, "compositions", "subtitles.html"),
    `<template><div id="subtitles-root" data-composition-id="subtitles" data-width="1920" data-height="1080" data-duration="8"><div id="line" class="clip" data-start="0" data-duration="8" data-track-index="0">Typed by hand</div></div></template>`,
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      "</main>",
      `<video id="screen" class="clip" src="screen.mp4" style="position:absolute;right:0;top:0;width:30%;height:30%" data-start="0" data-duration="8" data-track-index="2" data-has-audio="true"></video>
<div id="subtitles" class="clip" data-composition-id="subtitles" data-composition-src="compositions/subtitles.html" data-start="0" data-duration="8" data-track-index="3" data-width="1920" data-height="1080" data-track-kind="captions"></div>
</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const footage = page.getByLabel("Footage", { exact: true });
  for (const file of ["talk.mp4", "screen.mp4"]) {
    await footage.click();
    await page.getByRole("option", { name: file, exact: true }).click();
    await expect(footage).toHaveText(file);
    await page.locator('.script-panel input[type="file"]').setInputFiles({
      name: "talk.srt",
      mimeType: "text/plain",
      buffer: Buffer.from(SRT),
    });
    // Changes lists the first footage's "Add captions" too; the step is the Script panel's button.
    await page
      .getByRole("region", { name: "Script editor" })
      .getByRole("button", { name: "Add captions" })
      .click();
    await expect(
      page.getByRole("combobox", { name: "Caption style" }),
    ).toBeVisible();
  }
  const { captions } = z
    .object({ captions: z.array(CaptionsViewSchema) })
    .parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/captions`)
      ).json(),
    );
  const transcripts = Object.fromEntries(
    z
      .object({
        transcripts: z.array(
          z.object({ id: z.string(), mediaPath: z.string() }),
        ),
      })
      .parse(
        await (
          await request.get(`/api/cutroom/projects/${project.id}/transcripts`)
        ).json(),
      )
      .transcripts.map(({ id, mediaPath }) => [mediaPath, id]),
  );
  const timeline = page.getByRole("region", { name: "Timeline" });
  const host = (mediaPath: string) =>
    timeline.locator(
      `[data-clip="${captions.find((item) => item.transcriptId === transcripts[mediaPath])!.clipId}"]`,
    );
  const path = page.getByRole("navigation", { name: "Composition" });
  const agent = page.getByRole("button", { name: "Agent", exact: true });

  await agent.click();
  await host("talk.mp4").dblclick();
  await expect(footage).toBeVisible();
  await expect(footage).toHaveText("talk.mp4");
  await expect(path).toHaveCount(0);

  await agent.click();
  await host("screen.mp4").click();
  await page.getByRole("button", { name: "Edit captions" }).click();
  await expect(footage).toHaveText("screen.mp4");
  await expect(path).toHaveCount(0);

  // A razor's second piece plays the same generated file, under a new id.
  await agent.click();
  await host("talk.mp4").click();
  await seek(page, 90);
  await page.keyboard.press("e");
  const pieces = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    )
      .timeline.clips.filter(
        (clip) => clip.captions && clip.src === "compositions/captions.html",
      )
      .sort((a, b) => a.start - b.start)
      .map((clip) => clip.id);
  await expect.poll(async () => (await pieces()).length).toBe(2);
  const [, second] = await pieces();
  await timeline.locator(`[data-clip="${second}"]`).dblclick();
  await expect(footage).toBeVisible();
  await expect(footage).toHaveText("talk.mp4");
  await expect(path).toHaveCount(0);

  // A duplicate gives each piece its own generated file; Enter opens the copy's script too.
  const { composition: copy } = z
    .object({ composition: z.string() })
    .parse(
      await (
        await request.post(
          `/api/cutroom/projects/${project.id}/timelines/duplicate`,
          { data: {} },
        )
      ).json(),
    );
  await page.getByRole("button", { name: "Compositions", exact: true }).click();
  await page.getByText(copy.replace(/\.html$/, ""), { exact: true }).dblclick();
  await expect(path).toContainText("Open captions copy");
  await agent.click();
  await timeline.locator(`[data-clip="${second}"]`).click();
  await expect(
    page.getByRole("button", { name: "Edit captions" }),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(footage).toBeVisible();
  await expect(footage).toHaveText("talk.mp4 (Open captions copy)");

  // An answer that arrives after a later open does not take Script back.
  let held = false;
  await page.route("**/captions/files?**", async (route) => {
    if (!held) {
      held = true;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    await route.continue();
  });
  await agent.click();
  await timeline.locator(`[data-clip="${second}"]`).dblclick();
  await host("screen.mp4").dblclick();
  await expect(footage).toHaveText("screen.mp4 (Open captions copy)");
  await page.waitForTimeout(2000);
  await expect(footage).toHaveText("screen.mp4 (Open captions copy)");

  await timeline.locator('[data-clip="subtitles"]').dblclick();
  await expect(path).toContainText("subtitles");
  await expect(timeline.locator('[data-clip="line"]')).toBeVisible();
});

test("an agent's captions render the same in the export as in the preview, and export as SRT", async ({
  baseURL,
  request,
}, testInfo) => {
  test.setTimeout(180_000);
  const project = await footageProject(request, "Captions by agent");
  const client = new Client({ name: "captions", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: new URL(baseURL!).origin } },
    }),
  );
  try {
    // An import answers with the transcript's counts; its words come from transcripts_list.
    const imported = result(
      z.object({ id: z.string(), wordCount: z.number() }),
      await client.callTool({
        name: "subtitles_import",
        arguments: {
          projectId: project.id,
          mediaPath: "talk.mp4",
          format: "srt",
          text: SRT,
        },
      }),
    );
    const transcript = result(
      z.object({
        transcripts: z.array(
          z.object({
            id: z.string(),
            words: z.array(z.object({ id: z.string(), text: z.string() })),
          }),
        ),
      }),
      await client.callTool({
        name: "transcripts_list",
        arguments: {
          projectId: project.id,
          transcriptId: imported.id,
          detail: "words",
        },
      }),
    ).transcripts[0]!;
    expect(transcript.words).toHaveLength(imported.wordCount);
    const captions = result(
      CaptionsViewSchema,
      await client.callTool({
        name: "captions_edit",
        arguments: {
          projectId: project.id,
          edit: {
            action: "generate",
            transcriptId: transcript.id,
            style: "highlight",
          },
        },
      }),
    );
    expect(captions.cues.map((cue) => cue.text)).toEqual([
      "Make room for this",
      "Cut these words",
      "Keep the ending",
    ]);
    const capture = async (
      frame: number,
      filename = `preview-${frame}.png`,
    ) => {
      const response = await request.get(
        `/api/projects/${project.id}/thumbnail/index.html?t=${frame / FPS}&format=png&output=source`,
      );
      expect(response.status(), await response.text()).toBe(200);
      const path = testInfo.outputPath(filename);
      await writeFile(path, await response.body());
      return path;
    };
    const originalCentre = await highlightCentre(
      await capture(30, "before-word-transform.png"),
    );
    const room = transcript.words.find((word) => word.text === "room")!;
    const transformed = result(
      CaptionsViewSchema,
      await client.callTool({
        name: "captions_edit",
        arguments: {
          projectId: project.id,
          edit: {
            action: "transform",
            transcriptId: transcript.id,
            wordIds: [room.id],
            transform: { x: 90, y: -24 },
          },
        },
      }),
    );
    expect(transformed.wordTransforms).toEqual({
      [room.id]: { x: 90, y: -24 },
    });
    expect(transformed.cues).toEqual(captions.cues);
    const srt = result(
      z.object({ text: z.string() }),
      await client.callTool({
        name: "captions_export",
        arguments: {
          projectId: project.id,
          transcriptId: transcript.id,
          format: "srt",
        },
      }),
    );
    expect(srt.text).toBe(`${SRT.replace("<i>Make room</i>", "Make room")}`);

    const frames = [10, 30, 110, 140, 200];
    const started = result(
      z.object({ jobId: z.string() }),
      await client.callTool({
        name: "export_start",
        arguments: {
          projectId: project.id,
          range: { start: 0, end: 210 },
          quality: "high",
        },
      }),
    );
    const status = async () =>
      result(
        ExportJobSchema,
        await client.callTool({ name: "export_status", arguments: started }),
      );
    await expect
      .poll(async () => (await status()).status, {
        timeout: 120_000,
        intervals: [250, 500],
      })
      .toBe("complete");
    const exported = await warmth((await status()).outputPath, frames);
    const shown: number[] = [];
    for (const frame of frames)
      shown.push((await warmth(await capture(frame)))[0]!);
    const previewCentre = await highlightCentre(
      testInfo.outputPath("preview-30.png"),
    );
    const exportCentre = await highlightCentre((await status()).outputPath, 30);
    expect(
      Math.abs(previewCentre.x - originalCentre.x - 90),
    ).toBeLessThanOrEqual(5);
    expect(
      Math.abs(previewCentre.y - originalCentre.y + 24),
    ).toBeLessThanOrEqual(5);
    expect(Math.abs(exportCentre.x - previewCentre.x)).toBeLessThanOrEqual(4);
    expect(Math.abs(exportCentre.y - previewCentre.y)).toBeLessThanOrEqual(4);
    await testInfo.attach("Caption band warmth by frame", {
      body: JSON.stringify({ frames, shown, exported }),
      contentType: "application/json",
    });
    // Before the first cue and after the last, nothing; within a cue, the highlighted word.
    const [before, , , , after] = shown;
    expect(Math.abs(before! - after!)).toBeLessThanOrEqual(2);
    for (const index of [1, 2, 3])
      expect(shown[index]).toBeGreaterThan(before! + 6);
    for (const [index, frame] of frames.entries())
      expect(
        Math.abs(exported[index]! - shown[index]!),
        `frame ${frame}: preview ${shown[index]}, export ${exported[index]}`,
      ).toBeLessThanOrEqual(3);
  } finally {
    await client.close();
  }
});

test("a title added with default settings sits above the caption line", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Captions and a title");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.mp4",
      elementId: "talk",
      format: "srt",
      text: "1\n00:00:00,500 --> 00:00:05,500\nKey point numbers count for more when recorded\n",
    },
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId, style: "highlight" },
  });
  expect(generated.ok(), await generated.text()).toBe(true);
  const { revision, timeline } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const inserted = await request.post(`${path}/commands`, {
    data: {
      composition: "index.html",
      expectedRevision: revision,
      commands: [
        {
          type: "insert",
          track: Math.max(...timeline.tracks.map((track) => track.index)) + 1,
          at: 0,
          clip: {
            kind: "title",
            text: "Chapter 5\nKey point number 5",
            duration: 180,
          },
        },
      ],
    },
  });
  expect(inserted.ok(), await inserted.text()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 90, "Key point numbers [count]");
  const title = await preview
    .locator("[data-cutroom-title]")
    .evaluate((element) => element.getBoundingClientRect().bottom);
  const caption = await preview
    .locator(".caption-group:visible")
    .evaluate((element) => element.getBoundingClientRect().top);
  expect(title).toBeLessThan(caption);
});

test("a caption in capitals that wraps to two lines stays below a default title", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Long captions and a title");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.mp4",
      elementId: "talk",
      format: "srt",
      text: "1\n00:00:00,500 --> 00:00:05,500\nMEASURE TWICE AND CUT ONCE WHEN YOU RECORD\n",
    },
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId, style: "highlight" },
  });
  expect(generated.ok(), await generated.text()).toBe(true);
  const { revision, timeline } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const inserted = await request.post(`${path}/commands`, {
    data: {
      composition: "index.html",
      expectedRevision: revision,
      commands: [
        {
          type: "insert",
          track: Math.max(...timeline.tracks.map((track) => track.index)) + 1,
          at: 0,
          clip: {
            kind: "title",
            text: "Chapter 5\nKey point number 5",
            duration: 180,
          },
        },
      ],
    },
  });
  expect(inserted.ok(), await inserted.text()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(
    page,
    preview,
    90,
    "MEASURE TWICE AND [CUT] ONCE WHEN YOU RECORD",
  );
  const title = await preview
    .locator("[data-cutroom-title]")
    .evaluate((element) => element.getBoundingClientRect().bottom);
  const words = await preview
    .locator(".caption-group:visible .caption-word")
    .evaluateAll((words) =>
      words.map((word) => word.getBoundingClientRect().top),
    );
  expect(new Set(words).size).toBe(2);
  expect(title).toBeLessThan(Math.min(...words));
});

test("a square frame's captions each fit its caption box on one line", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Square captions", {
    frame: { width: 1080, height: 1080 },
  });
  const path = `/api/cutroom/projects/${project.id}`;
  const text =
    "If you only remember one thing from this video, remember that pacing matters";
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.mp4",
      elementId: "talk",
      format: "srt",
      text: `1\n00:00:00,500 --> 00:00:06,500\n${text}\n`,
    },
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  expect(generated.ok(), await generated.text()).toBe(true);
  const { cues } = CaptionsViewSchema.parse(await generated.json());
  expect(cues.map((cue) => cue.text).join(" ")).toBe(text);

  await page.goto(`/#project/${project.id}`);
  const words = page
    .frameLocator("iframe[data-live]")
    .locator(".caption-group:visible .caption-word");
  for (const cue of cues) {
    await seek(page, Math.ceil(cue.start * FPS) + 1);
    await expect
      .poll(async () => (await words.allTextContents()).join(" "))
      .toBe(cue.text);
    const tops = await words.evaluateAll((words) =>
      words.map((word) => word.getBoundingClientRect().top),
    );
    expect(new Set(tops).size, cue.text).toBe(1);
  }
});

test("B-roll placed on top and a new title leave the captions showing, and Undo puts the tracks back", async ({
  page,
  request,
}) => {
  const project = await footageProject(request, "Captions stay in view");
  const path = `/api/cutroom/projects/${project.id}`;
  const imported = await request.post(`${path}/transcripts/subtitles`, {
    data: {
      mediaPath: "talk.mp4",
      elementId: "talk",
      format: "srt",
      text: SRT,
    },
  });
  const { id: transcriptId } = z
    .object({ id: z.string() })
    .parse(await imported.json());
  const generated = await request.post(`${path}/captions`, {
    data: { action: "generate", transcriptId },
  });
  expect(generated.ok(), await generated.text()).toBe(true);
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${path}/timeline`)).json(),
    );
  const captionsTrack = async () => {
    const { timeline } = await read();
    const { track } = timeline.clips.find((clip) => clip.captions)!;
    return timeline.tracks.find(({ index }) => index === track)!;
  };
  const lock = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: (await read()).revision,
      commands: [
        {
          type: "setTrack",
          index: (await captionsTrack()).index,
          locked: true,
        },
      ],
    },
  });
  expect(lock.ok(), await lock.text()).toBe(true);
  const before = (await read()).timeline;
  const captions = await captionsTrack();
  /** What the video tracks hold from the bottom up. */
  const stacked = async () => {
    const { clips, tracks } = (await read()).timeline;
    return tracks
      .filter(({ kind }) => kind === "video")
      .toSorted((a, b) => a.index - b.index)
      .map(({ index }) =>
        clips
          .filter(({ track }) => track === index)
          .map((clip) =>
            clip.captions ? "captions" : clip.title ? "title" : clip.kind,
          ),
      );
  };
  expect(await stacked()).toEqual([["video"], ["captions"]]);

  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 30, "Make [room] for this");
  await page.getByRole("button", { name: "Media", exact: true }).click();
  await page
    .locator('.media-row[data-path="talk.mp4"]')
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Place on top" }).click();
  await expect.poll(stacked).toEqual([["video"], ["video"], ["captions"]]);
  await page.getByRole("region", { name: "Timeline" }).focus();
  await page.keyboard.press("Alt+Shift+T");
  await expect
    .poll(stacked)
    .toEqual([["video"], ["video"], ["title"], ["captions"]]);
  await page.keyboard.press("Escape");
  const { index: _, ...settings } = captions;
  expect(await captionsTrack()).toMatchObject(settings);
  await shownAt(page, preview, 31, "Make [room] for this");

  await page.getByRole("region", { name: "Timeline" }).focus();
  await page.keyboard.press("Control+z");
  await expect.poll(stacked).toEqual([["video"], ["video"], ["captions"]]);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(before);
});

test("footage placed over captions says from when it covers them, and can go under them instead", async ({
  page,
  request,
}, info) => {
  const captioned = async (
    name: string,
    frame: { width: number; height: number },
  ) => {
    const project = await footageProject(request, name, { frame });
    const path = `/api/cutroom/projects/${project.id}`;
    const imported = await request.post(`${path}/transcripts/subtitles`, {
      data: {
        mediaPath: "talk.mp4",
        elementId: "talk",
        format: "srt",
        text: SRT,
      },
    });
    const { id: transcriptId } = z
      .object({ id: z.string() })
      .parse(await imported.json());
    const generated = await request.post(`${path}/captions`, {
      data: { action: "generate", transcriptId },
    });
    expect(generated.ok(), await generated.text()).toBe(true);
    const read = async () =>
      TimelineViewSchema.parse(
        await (await request.get(`${path}/timeline`)).json(),
      );
    const place = async (id: string, at: number, duration: number) => {
      const { timeline, revision } = await read();
      const track = Math.max(...timeline.tracks.map(({ index }) => index)) + 1;
      const response = await request.post(`${path}/commands`, {
        data: {
          expectedRevision: revision,
          commands: [
            { type: "setTrack", index: track, kind: "video" },
            {
              type: "insert",
              track,
              at,
              clip: { id, kind: "video", src: "talk.mp4", duration },
            },
          ],
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
      return TimelineViewSchema.parse(await response.json()).notices;
    };
    return { project, read, place };
  };

  // Landscape footage on a portrait frame sits above the caption line.
  const portrait = await captioned("Portrait", { width: 1080, height: 1920 });
  expect(await portrait.place("wide", 30, 90)).toBeUndefined();

  const wide = { width: 1920, height: 1080 };
  const quiet = await captioned("Nothing more to cover", wide);
  // The last words end at 6 s, frame 180.
  expect(await quiet.place("after", 185, 20)).toBeUndefined();
  await quiet.place("cover", 30, 75);
  expect(await quiet.place("again", 40, 20)).toBeUndefined();

  const { project, read, place } = await captioned("Landscape", wide);
  expect(await place("cover", 30, 75)).toEqual([
    "Covers the captions from 00:00:01:00.",
  ]);

  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  const preview = page.frameLocator("iframe[data-live]");
  await shownAt(page, preview, 75, "[Cut] these words");
  const before = (await read()).timeline;
  await page.getByRole("button", { name: "Media", exact: true }).click();
  await page
    .locator('.media-row[data-path="talk.mp4"]')
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Place on top" }).click();
  await expect(
    page.getByText("Covers the captions from 00:00:03:15."),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("covers-captions.png") });
  const order = async () => {
    const { clips } = (await read()).timeline;
    const added = clips.find(
      ({ id }) => !before.clips.some((clip) => clip.id === id),
    );
    const captions = clips.find((clip) => clip.captions)!;
    return added && Math.sign(added.track - captions.track);
  };
  expect(await order()).toBe(1);
  const placed = (await read()).timeline;
  await page.getByRole("button", { name: "Put under captions" }).click();
  await expect.poll(order).toBe(-1);
  expect((await read()).timeline.tracks).toHaveLength(placed.tracks.length);

  await page.getByRole("region", { name: "Timeline" }).focus();
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(placed);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline).toEqual(before);
});
