import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

const NAMES = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "hotel",
  "india",
  "juliet",
  "kilo",
  "lima",
];

/** A take whose script has `count` words, each `length` seconds long. */
async function openScript(
  page: Page,
  request: APIRequestContext,
  text: (index: number) => string,
  count: number,
  length: number,
  timeline: "main" | "scene" = "main",
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Script drag select" },
      })
    ).json(),
  );
  const seconds = Math.ceil(count * length);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=64x36:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    String(seconds),
    "-c:v",
    "libvpx",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "libopus",
    join(project.path, "speech.webm"),
  ]);
  const scene = timeline === "scene";
  const sourceFile = scene ? "compositions/intro.html" : "index.html";
  if (scene)
    await mkdir(join(project.path, "compositions"), { recursive: true });
  await writeFile(
    join(project.path, sourceFile),
    `<!doctype html><html><body><main data-composition-id="${scene ? "intro" : "main"}" data-width="64" data-height="36" data-fps="${scene ? 24 : 30}" data-duration="${seconds}"><video id="speech" class="clip" src="${scene ? "../" : ""}speech.webm" data-start="0" data-duration="${seconds}" data-track-index="0"></video></main></body></html>`,
  );
  const imported = await request.post(
    `/api/cutroom/projects/${project.id}/transcripts/import`,
    {
      data: {
        mediaPath: "speech.webm",
        sourceFile,
        words: Array.from({ length: count }, (_, index) => ({
          id: `w${index}`,
          text: text(index),
          start: index * length,
          end: (index + 1) * length,
        })),
      },
    },
  );
  expect(imported.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  await expect(panel.getByText(`${count} words`)).toBeVisible();
  return panel;
}

async function centre(page: Page, name: string) {
  const box = await page
    .getByRole("region", { name: "Script editor" })
    .getByRole("button", { name, exact: true })
    .boundingBox();
  if (!box) throw new Error(`The word ${name} is not on screen.`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function dragWords(page: Page, from: string, to: string) {
  const start = await centre(page, from);
  const end = await centre(page, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
}

async function shiftDragWords(page: Page, from: string, to: string) {
  await page.keyboard.down("Shift");
  await dragWords(page, from, to);
  await page.keyboard.up("Shift");
}

async function selectedWords(page: Page) {
  return page
    .getByRole("region", { name: "Script editor" })
    .locator(".transcript-words button[aria-pressed=true]")
    .allTextContents();
}

test("Script looks for missing words in the background and lets me stop", async ({
  page,
  request,
}) => {
  const job = {
    id: "local",
    projectId: "",
    status: "running",
    message: "Finding missing words",
    progress: 0.4,
    filling: "partial",
  };
  await page.route("**/transcripts/*/fill", (route) => {
    job.projectId = route
      .request()
      .url()
      .split("/projects/")[1]!
      .split("/")[0]!;
    return route.fulfill({
      json:
        job.status === "running"
          ? { status: "started", job }
          : { status: "done" },
    });
  });
  await page.route("**/transcription-jobs/local", (route) => {
    if (route.request().method() === "DELETE") job.status = "cancelled";
    return route.fulfill({ json: job });
  });
  const panel = await openScript(
    page,
    request,
    (index) => NAMES[index]!,
    12,
    0.5,
  );
  await waitForPreview(page);
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await panel.getByRole("button", { name: "Find missing words" }).click();
  await expect(panel.getByRole("progressbar")).toHaveAttribute("value", "0.4");
  const play = page.getByRole("button", { name: "Play", exact: true });
  const activity = page.waitForResponse("/api/cutroom/media/viewer-active");
  await play.click();
  expect((await activity).ok()).toBe(true);
  await play.click();
  await panel.getByRole("button", { name: "alpha", exact: true }).click();
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  expect(job.status).toBe("cancelled");
  expect(await selectedWords(page)).toEqual(["alpha"]);
});

test("dismissing audio without words keeps the selected word", async ({
  page,
  request,
}) => {
  const notice = {
    status: "unavailable",
    check: "take1",
    gaps: [{ start: 2.5, end: 3.5 }],
    reason: "Install a local Whisper model.",
  };
  await page.route("**/transcripts/*/fill*", (route) =>
    route.fulfill({
      json: route.request().url().endsWith("?dismiss=take1")
        ? { status: "done" }
        : notice,
    }),
  );
  const panel = await openScript(
    page,
    request,
    (index) => NAMES[index]!,
    12,
    0.5,
  );
  await panel.getByRole("button", { name: "Find missing words" }).click();
  await panel.getByText("Audio without words", { exact: false }).click();
  await expect(panel.getByText(notice.reason)).toBeVisible();
  await panel.getByRole("button", { name: "charlie", exact: true }).click();
  const dismiss = panel.getByRole("button", {
    name: "Dismiss audio without words",
  });
  const saved = page.waitForResponse("**/fill?dismiss=take1");
  await dismiss.click();
  expect((await saved).ok()).toBe(true);
  await expect(dismiss).toHaveCount(0);
  expect(await selectedWords(page)).toEqual(["charlie"]);
});

test("Space plays from the selected word, pauses and resumes without reselecting it", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 8, 1);
  await waitForPreview(page);
  const word = panel.getByRole("button", { name: "charlie", exact: true });
  const clock = page.getByRole("button", { name: /^Current time/ });
  const play = page.getByRole("button", { name: "Play", exact: true });
  await panel.getByRole("button", { name: /^Select clip at/ }).click();
  await expect(page.locator(".tl-clip.selected")).toHaveCount(1);
  await word.click();
  await expect(clock).toHaveText("00:00:02:00");
  const highlight = await word.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  const current = panel.locator("[data-current]");
  await expect(current).toHaveText("delta");
  await expect(current).toHaveCSS("background-color", highlight);
  expect(await selectedWords(page)).toEqual([]);
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(clock).toHaveText(/^00:00:03:/);
  await expect(word).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Space");
  await expect(panel.locator("[data-current]")).toHaveText("echo");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".tl-clip.selected")).toHaveCount(1);
  await expect(panel.locator(".word-cut")).toHaveCount(0);

  await word.click();
  await word.click();
  await expect(word).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  expect(await selectedWords(page)).toEqual([]);

  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  expect(await selectedWords(page)).toEqual(["delta"]);
  await expect(clock).toHaveText("00:00:03:00");
});

test("Space plays the matched source and takes over from Listen without switching viewers", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 1);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const source = page.getByRole("group", { name: "Source" });
  const play = page.getByRole("button", { name: "Play", exact: true });
  const select = async () => {
    await button("charlie").click();
    await button("golf").click({ modifiers: ["ControlOrMeta"] });
  };
  await select();
  await button("Cut").click();
  await expect(panel.locator(".word-cut")).toHaveCount(5);
  await waitForPreview(page);
  await select();
  await page.keyboard.press("f");
  await expect(source).toBeVisible();
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(source.locator("video")).toHaveJSProperty("paused", false);

  await button("Listen").click();
  await expect(button("Stop")).toBeVisible();
  await expect(source.locator("video")).toHaveJSProperty("paused", true);
  await page.keyboard.press("Space");
  await expect(button("Listen")).toBeVisible();
  await expect(source.locator("video")).toHaveJSProperty("paused", false);
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(button("Listen")).toBeVisible();
  await expect(source).toBeVisible();
});

test("Listen plays all selected speech across audio chunks and skips hidden words", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 1);
  await waitForPreview(page);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const range = async () => {
    await button("bravo").click();
    await button("kilo").click({ modifiers: ["ControlOrMeta"] });
  };
  await range();
  await button("Cut").click();
  await expect(panel.locator(".word-cut")).toHaveCount(10);
  await waitForPreview(page);
  await button("delta").click();
  await button("Hide").click();
  await range();
  await expect(panel.getByText("9 words, 9.0 s")).toBeVisible();
  const clock = page.getByRole("button", { name: /^Current time/ });
  const at = await clock.textContent();
  const starts = await page.evaluateHandle(() => [] as number[]);
  const played = await page.evaluateHandle((starts) => {
    const runs: number[] = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
      if (this.buffer) {
        // A busy main thread can miss the first start. Web Audio then starts immediately.
        if (!starts.length) {
          const until = performance.now() + 36;
          while (performance.now() < until);
        }
        starts.push(Math.max(this.context.currentTime, when ?? 0));
        runs.push(duration ?? this.buffer.duration - (offset ?? 0));
      }
      start.call(this, when, offset, duration);
    };
    return runs;
  }, starts);
  const controls = () =>
    panel.locator(".script-selection-bar button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return [x, y, width, height];
      }),
    );
  const before = await controls();
  // The second part needs another read. The first must already be playing.
  let startedBeforeRetry: boolean | undefined;
  await page.route("**/media/pcm?*", async (route) => {
    if (
      startedBeforeRetry !== undefined ||
      route.request().headers().range !== "bytes=524288-1048575"
    )
      return route.continue();
    startedBeforeRetry = await played.evaluate((times) => times.length > 0);
    await route.fulfill({ status: 202, headers: { "retry-after": "1" } });
  });
  await button("Listen").click();
  await expect(button("Stop")).toBeVisible();
  expect.soft(await controls()).toEqual(before);
  await expect(button("Listen")).toBeVisible();
  expect(startedBeforeRetry).toBe(true);
  expect(await controls()).toEqual(before);
  const durations = await played.jsonValue();
  expect(durations.reduce((a, b) => a + b, 0)).toBeCloseTo(9, 4);
  const times = await starts.jsonValue();
  for (let i = 1; i < times.length; i++)
    expect(times[i]).toBeCloseTo(times[i - 1]! + durations[i - 1]!, 5);
  await expect(clock).toHaveText(at!);
  await expect(panel.locator(".word-cut")).toHaveCount(9);

  // A single word adds context. With delta hidden, charlie gets only its left side.
  const listenToCharlie = async (seconds: number) => {
    await played.evaluate((times) => times.splice(0));
    await button("charlie").click();
    await button("Listen").click();
    await expect.poll(() => played.jsonValue()).toEqual([seconds]);
    await button("Stop").click();
  };
  await listenToCharlie(1.75);
  await button("bravo").click();
  await button("Hide").click();
  await listenToCharlie(1);
});

test("keys cut, restore, listen to, hide and clear the selected words without touching the timeline's selection", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 1);
  await waitForPreview(page);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const cutWords = panel.locator(".word-cut");
  const select = async (from: string, to: string) => {
    await dragWords(page, from, to);
    await page.mouse.up();
  };
  await panel.getByRole("button", { name: /^Select clip at/ }).click();
  const clips = page.locator(".tl-clip");
  const selectedClip = page.locator(".tl-clip.selected");
  await expect(selectedClip).toHaveCount(1);
  const before = await clips.count();

  await select("bravo", "delta");
  expect(await selectedWords(page)).toEqual(["bravo", "charlie", "delta"]);
  // Nothing is cut yet, so R, H and / have nothing to do here or on the timeline.
  for (const key of ["r", "h", "/"]) await page.keyboard.press(key);
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("x");
  await expect(cutWords).toHaveText(["bravo", "charlie", "delta"]);
  await expect(clips).toHaveCount(before + 1);
  // The cut let go of the words. A second X finds none and leaves the selected clip alone.
  await expect(panel.getByText("9 words, 3 cut")).toBeVisible();
  await page.keyboard.press("x");
  await select("bravo", "charlie");
  await page.keyboard.press("r");
  await expect(cutWords).toHaveText(["delta"]);
  await expect(clips).toHaveCount(before + 1);

  await select("delta", "delta");
  await expect(button("Listen")).toBeVisible();
  await page.keyboard.press("/");
  await expect(button("Stop")).toBeVisible();
  await page.keyboard.press("/");
  await expect(button("Listen")).toBeVisible();
  await button("Listen").click();
  await expect(button("Stop")).toBeVisible();
  await page.keyboard.press("/");
  await expect(button("Listen")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
  await button("Listen").click();
  await button("Stop").click();
  await expect(button("delta")).toBeFocused();
  await page.keyboard.press("x");
  await expect(selectedClip).toHaveCount(1);
  await page.keyboard.press("h");
  await expect(cutWords).toHaveCount(0);
  await expect(panel.getByText("1 hidden")).toBeVisible();
  await expect(button("echo")).toBeFocused();
  await page.keyboard.press("x");
  await expect(clips).toHaveCount(before + 1);

  await select("golf", "hotel");
  expect(await selectedWords(page)).toEqual(["golf", "hotel"]);
  await page.keyboard.press("Escape");
  expect(await selectedWords(page)).toEqual([]);
  await expect(selectedClip).toHaveCount(1);
});

test("clicking the only selected word again clears it without seeking or restoring", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 4, 1);
  await waitForPreview(page);
  const last = panel.getByRole("button", { name: "delta", exact: true });
  const playhead = page.getByRole("button", {
    name: "Current time. Click to type a time.",
  });
  await last.click();
  await expect(playhead).toHaveText("00:00:03:00");
  await page.keyboard.press("ArrowRight");
  await expect(playhead).toHaveText("00:00:03:01");
  await last.click();
  await expect(last).toHaveAttribute("aria-pressed", "false");
  await expect(playhead).toHaveText("00:00:03:01");
  await panel.getByRole("button", { name: "bravo", exact: true }).click();
  expect(await selectedWords(page)).toEqual(["bravo"]);
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  const cut = panel.getByRole("button", { name: "bravo", exact: true });
  await expect(cut).toHaveClass(/word-cut/);
  await waitForPreview(page);
  await last.click();
  await expect(playhead).toHaveText("00:00:02:00");
  await cut.click();
  await expect(playhead).toHaveText("00:00:01:00");
  await expect(
    panel.getByRole("button", { name: "Restore", exact: true }),
  ).toBeVisible();
  const sound = page.waitForResponse(
    (r) =>
      r.url().includes("/media/pcm?") &&
      r.request().headers()["range"] === "bytes=0-524287",
  );
  await panel.getByRole("button", { name: "Listen", exact: true }).click();
  expect((await sound).status()).toBe(206);
  await expect(
    panel.getByRole("button", { name: "Stop", exact: true }),
  ).toBeVisible();
  await expect(playhead).toHaveText("00:00:01:00");
  await cut.click();
  await expect(
    panel.getByRole("button", { name: "Stop", exact: true }),
  ).toHaveCount(0);
  await expect(cut).toHaveAttribute("aria-pressed", "false");
  await expect(cut).toHaveClass(/word-cut/);
  await expect(
    panel.getByRole("button", { name: "Restore", exact: true }),
  ).toHaveCount(0);
});

test("a click deep inside a cut seeks to its edge without scrolling away from the selection", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (i) => `word${i}`,
    460,
    0.25,
    "scene",
  );
  const word = (index: number) => panel.locator(`[data-word-id="w${index}"]`);
  const clock = page.getByRole("button", { name: /^Current time/ });
  await word(50).click();
  await word(409).click({ modifiers: ["ControlOrMeta"] });
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  const middle = word(230);
  await expect(middle).toHaveClass(/word-cut/);
  await waitForPreview(page);
  await word(10).click();
  await expect(clock).toHaveText("00:00:02:12");

  const path = page.getByRole("navigation", { name: "Composition" });
  await path.getByRole("button", { name: "Script drag select" }).click();
  await expect(path).toHaveCount(0);
  await waitForPreview(page);

  await middle.evaluate((button) => button.scrollIntoView({ block: "center" }));
  const before = await middle.boundingBox();
  await middle.click();
  await expect(clock).toHaveText("00:00:12:12");
  await expect(middle).toHaveAttribute("aria-pressed", "true");
  expect(await middle.boundingBox()).toEqual(before);
  await page.keyboard.press("r");
  await expect(middle).not.toHaveClass(/word-cut/);
  await expect(clock).toHaveText("00:00:12:00");
  await waitForPreview(page);
  expect(await middle.boundingBox()).toEqual(before);

  await clock.click();
  await page.keyboard.type("00:00:02:12");
  await page.keyboard.press("Enter");
  await expect(word(10)).toBeInViewport({ ratio: 1 });
});

test("cut words at the end seek to the last frame without reloading the timeline", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 5, 1);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const playhead = page.getByRole("button", { name: /^Current time/ });
  await button("delta").click();
  await button("echo").click({ modifiers: ["ControlOrMeta"] });
  await button("Cut").click();
  await expect(panel.locator(".word-cut")).toHaveText(["delta", "echo"]);
  await waitForPreview(page);
  await button("bravo").click();
  await expect(playhead).toHaveText("00:00:01:00");
  const reads: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path.endsWith("/timeline")) reads.push(path);
  });
  await button("delta").click();
  await expect(playhead).toHaveText("00:00:02:29");
  await page.keyboard.press("Shift+ArrowRight");
  await expect(panel.locator('.word-cut[aria-pressed="true"]')).toHaveText([
    "delta",
    "echo",
  ]);
  await button("bravo").click();
  await expect(playhead).toHaveText("00:00:01:00");
  expect(reads).toEqual([]);

  await button("echo").click();
  await button("Ask agent").click();
  await expect(page.getByLabel("Message your agent")).toHaveValue(
    /index\.html.*00:03\.00.*00:04\.00.*speech\.webm[\s\S]*"echo"/,
  );
});

test("hidden cut words stay out of Restore across a reload until shown again", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 10, 0.5);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const range = async (first: string, last: string) => {
    await button(first).click();
    await button(last).click({ modifiers: ["ControlOrMeta"] });
  };
  await range("bravo", "golf");
  await button("Cut").click();
  await expect(panel.locator(".word-cut")).toHaveCount(6);
  await button("charlie").click();
  await button("Hide").click();
  await range("echo", "foxtrot");
  await button("Hide").click();
  await expect(button("3 hidden")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(button("3 hidden")).toBeVisible();
  await expect(panel.locator(".word-cut")).toHaveText([
    "bravo",
    "delta",
    "golf",
  ]);
  await range("bravo", "golf");
  expect(await selectedWords(page)).toEqual(["bravo", "delta", "golf"]);
  await button("Restore").click();
  await expect(button("bravo")).not.toHaveClass(/word-cut/);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(panel.locator("[data-current]")).toHaveText("bravo");
  await play.click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(panel.locator(".word-cut")).toHaveText([
    "bravo",
    "delta",
    "golf",
  ]);
  await expect(button("3 hidden")).toBeVisible();
  await range("bravo", "golf");
  await button("Restore").click();
  await expect(button("bravo")).not.toHaveClass(/word-cut/);
  await button("3 hidden").click();
  const first = page.getByRole("menuitem").first();
  await expect(first).toContainText("echo foxtrot");
  await first.click();
  await expect(panel.locator(".word-cut")).toHaveText(["echo", "foxtrot"]);
  await button("1 hidden").click();
  await first.click();
  // Hide the earlier passage last. Both source order and reverse source order would get one wrong.
  await range("echo", "foxtrot");
  await button("Hide").click();
  await button("charlie").click();
  await button("Hide").click();
  await button("3 hidden").click();
  await expect(first).toContainText("charlie");
  await page.getByRole("menuitem", { name: "Show all hidden words" }).click();
  await expect(panel.locator(".word-cut")).toHaveText([
    "charlie",
    "echo",
    "foxtrot",
  ]);
});

test("two Script windows keep their place and save both hidden passages", async ({
  page,
  request,
  context,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 10, 0.5);
  const button = (window: Page, name: string) =>
    window
      .getByRole("region", { name: "Script editor" })
      .getByRole("button", { name, exact: true });
  await button(page, "bravo").click();
  await button(page, "golf").click({ modifiers: ["ControlOrMeta"] });
  await button(page, "Cut").click();
  await expect(panel.locator(".word-cut")).toHaveCount(6);

  const second = await context.newPage();
  try {
    await second.goto(page.url());
    await second.getByRole("button", { name: "Script", exact: true }).click();
    await expect(button(second, "echo")).toHaveClass(/word-cut/);
    await button(page, "charlie").click();
    await button(page, "Hide").click();
    await button(second, "echo").click();
    await button(second, "Hide").click();
    await expect(button(page, "echo")).toBeVisible();
    await expect(button(second, "charlie")).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Script", exact: true }).click();
    await expect(button(page, "2 hidden")).toBeVisible();
    await button(page, "2 hidden").click();
    await expect(page.getByRole("menuitem").first()).toContainText("echo");

    // Show all in the second window applies only to the one passage hidden there.
    await button(second, "1 hidden").click();
    await second
      .getByRole("menuitem", { name: "Show all hidden words" })
      .click();
    await page.reload();
    await page.getByRole("button", { name: "Script", exact: true }).click();
    await expect(button(page, "1 hidden")).toBeVisible();
    await expect(button(page, "echo")).toHaveClass(/word-cut/);
    await expect(button(page, "charlie")).toHaveCount(0);
  } finally {
    await second.close();
  }
});

test("find a hidden passage by its last words or its source time without restoring the cut", async ({
  page,
  request,
}) => {
  const intro = "The next thing I do is check the silver microphone".split(" ");
  const panel = await openScript(
    page,
    request,
    (i) => intro[i - 1] ?? `word${i}`,
    320,
    0.25,
  );
  await waitForPreview(page);
  const word = (i: number) => panel.locator(`[data-word-id="w${i}"]`);
  const action = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await word(1).click();
  await word(24).click({ modifiers: ["ControlOrMeta"] });
  await action("Cut").click();
  await expect(panel.locator(".word-cut")).toHaveCount(24);
  await word(1).click();
  await word(10).click({ modifiers: ["ControlOrMeta"] });
  await action("Hide").click();
  for (const i of [12, 14, 16, 18, 20, 22, 24]) {
    await word(i).click();
    await action("Hide").click();
  }
  await word(280).evaluate((node) => node.scrollIntoView({ block: "center" }));
  await expect(word(280)).toBeInViewport();
  const clock = page.locator(".edit-now");
  const playhead = await clock.innerText();
  await action("17 hidden").press("ArrowDown");
  const menu = page.getByRole("menu", { name: "Hidden cut words" });
  const field = menu.getByRole("searchbox");
  const results = menu.getByRole("menuitem");
  await expect(field).toBeFocused();
  await expect(results.first()).toContainText("word24");
  await expect(results.first()).toHaveAccessibleDescription(
    "word23 word24 word25",
  );
  const before = await field.boundingBox();
  await field.fill("word23");
  await expect(results).toHaveCount(0);
  await field.fill("00:03.00");
  await expect(results).toHaveCount(1);
  await expect(results).toContainText("word12");
  await field.fill("show all");
  await expect(menu).toHaveText("No matches");
  await field.press("Enter");
  await expect(menu).toBeVisible();
  await field.fill("Silver mic");
  await expect(results).toHaveCount(1);
  await expect(results).toContainText("silver microphone");
  expect(await field.boundingBox()).toEqual(before);
  await field.press("Enter");
  await expect(menu).toBeHidden();
  await expect(word(1)).toBeInViewport({ ratio: 1 });
  await expect(word(1)).toBeFocused();
  expect(await clock.innerText()).toBe(playhead);
  await expect(word(10)).toHaveClass(/word-cut/);
  await expect(word(12)).toHaveCount(0);
  await expect(action("7 hidden")).toBeVisible();
  const background = await word(11).evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await expect(word(10)).not.toHaveCSS("background-color", background);
  expect(await selectedWords(page)).toEqual([]);
  await word(11).click();
  await expect(word(10)).toHaveCSS("background-color", background);
  expect(await selectedWords(page)).toEqual(["word11"]);
});

test("hiding a passage that fills Script leaves the join in view", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem("cutroom.leftWidth", "300");
  });
  const panel = await openScript(
    page,
    request,
    (i) => `word${i}${i % 10 === 9 ? "." : ""}`,
    1241,
    0.1,
  );
  await waitForPreview(page);
  const word = (i: number) => panel.locator(`[data-word-id="w${i}"]`);
  const select = async () => {
    await word(180).click();
    await word(419).click({ modifiers: ["ControlOrMeta"] });
  };
  await select();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(word(300)).toHaveClass(/word-cut/);
  await waitForPreview(page);

  await select();
  await word(300).evaluate((el) => el.scrollIntoView({ block: "center" }));
  const before = await word(300).boundingBox();
  await panel.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(word(300)).toHaveCount(0);
  await expect(word(179)).toBeInViewport({ ratio: 1 });
  await expect(word(420)).toBeInViewport({ ratio: 1 });
  await expect(panel.getByRole("checkbox", { name: /Ending/ })).toBeVisible();
  const count = panel.getByText("1001 words", { exact: true });
  expect(await count.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await panel.getByRole("button", { name: "240 hidden" }).click();
  await page.getByRole("menuitem", { name: "Show all hidden words" }).click();
  await expect.poll(() => word(300).boundingBox()).toEqual(before);

  const show = panel.getByRole("checkbox", { name: "Show cut words" });
  await show.uncheck();
  await expect(word(420)).toBeInViewport({ ratio: 1 });
  await show.check();
  await expect.poll(() => word(300).boundingBox()).toEqual(before);
  await show.uncheck();
  await word(96).evaluate((el) => el.scrollIntoView({ block: "center" }));
  const moved = await word(96).boundingBox();
  await show.check();
  await expect.poll(() => word(96).boundingBox()).toEqual(moved);
});

test("hiding a cut keeps later rows lined up and selection skips the hidden word", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => `word${i}`, 150, 0.2);
  await waitForPreview(page);
  const word = (i: number) => panel.locator(`[data-word-id="w${i}"]`);
  await word(4).click({ modifiers: ["Shift"] });
  await expect(word(4)).toHaveClass(/word-cut/);
  await waitForPreview(page);
  const row = panel
    .locator(".script-run")
    .nth(1)
    .locator("[data-word-id]")
    .first();
  const start = await row.textContent();
  await word(4).click();
  await panel.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(word(4)).toHaveCount(0);
  await expect(row).toHaveText(start!);
  await word(5).click();
  await page.keyboard.press("Shift+ArrowLeft");
  expect(await selectedWords(page)).toEqual(["word3", "word5"]);
});

test("click selects spoken and cut words, Shift-click edits only the word under the pointer", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const cutWords = panel.locator(".word-cut");
  await button("bravo").click();
  await expect(button("Cut")).toBeVisible();
  await expect(cutWords).toHaveCount(0);
  await button("delta").click({ modifiers: ["Shift"] });
  const clock = page.getByRole("button", { name: /^Current time/ });
  await expect(cutWords).toHaveText(["delta"]);
  await expect(clock).toHaveText("00:00:01:15");
  await shiftDragWords(page, "charlie", "echo");
  await expect(panel.getByText("Release to cut 2 words")).toBeVisible();
  await expect(cutWords).toHaveText(["delta"]);
  await page.mouse.up();
  await expect(cutWords).toHaveText(["charlie", "delta", "echo"]);
  await expect(clock).toHaveText("00:00:00:15");
  await shiftDragWords(page, "echo", "bravo");
  await expect(panel.getByText("Release to restore 3 words")).toBeVisible();
  await page.mouse.up();
  await expect(cutWords).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(cutWords).toHaveText(["charlie", "delta", "echo"]);
  await button("delta").click();
  await expect(button("Listen")).toBeVisible();
  await expect(button("Restore")).toBeVisible();
  await expect(cutWords).toHaveText(["charlie", "delta", "echo"]);
  await button("delta").click({ modifiers: ["Shift"] });
  await expect(cutWords).toHaveText(["charlie", "echo"]);
  await button("charlie").click();
  await button("echo").click({ modifiers: ["ControlOrMeta"] });
  await expect(button("Listen")).toBeVisible();
  await expect(button("Cut 1")).toBeVisible();
  await expect(button("Restore 2")).toBeVisible();
  await expect(cutWords).toHaveText(["charlie", "echo"]);
});

test("right-click selects a word without seeking and waits for a menu choice", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const item = (name: string) =>
    page.getByRole("menuitem", { name, exact: true });
  const cut = panel.locator(".word-cut");
  const clock = page.getByRole("button", { name: /^Current time/ });
  await word("bravo").click();
  const time = await clock.textContent();
  await word("golf").click({ button: "right" });
  await expect(item("Cut")).toBeVisible();
  const menu = page.getByRole("menu", { name: "Script words" });
  const box = (await word("golf").boundingBox())!;
  const actions = (await menu.boundingBox())!;
  expect(
    actions.y >= box.y + box.height || actions.y + actions.height <= box.y,
  ).toBe(true);
  expect(await selectedWords(page)).toEqual(["golf"]);
  await expect(clock).toHaveText(time!);
  await page.keyboard.press("Escape");
  await expect(item("Cut")).toHaveCount(0);
  await expect(cut).toHaveCount(0);
  await expect(word("golf")).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await expect(item("Cut")).toBeFocused();
  await page.keyboard.press("x");
  await expect(cut).toHaveText(["golf"]);
  await waitForPreview(page);
  await word("golf").click({ button: "right" });
  await expect(item("Hide")).toBeVisible();
  await page.keyboard.press("/");
  await expect(word("Stop")).toBeVisible();
  await word("golf").click({ button: "right" });
  await expect(item("Stop")).toBeVisible();
  await page.keyboard.press("Home");
  await expect(item("Hide")).toBeFocused();
  await expect(item("Listen")).toBeVisible();
  await expect(item("Hide")).toBeFocused();
  await item("Restore").click();
  await expect(cut).toHaveCount(0);
});

test("right-clicking during a cut keeps the next word's menu ready", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const delta = panel.getByRole("button", { name: "delta", exact: true });
  const echo = panel.getByRole("button", { name: "echo", exact: true });
  const save = Promise.withResolvers<void>();
  const cuts = "**/transcripts/*/cuts";
  await page.route(
    cuts,
    async (route) => {
      await save.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const saving = page.waitForRequest(cuts);
  await delta.click();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await saving;
  const menu = page.getByRole("menu", { name: "Script words" });
  await delta.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Restore" })).toBeEnabled();
  await expect(menu.getByRole("menuitem", { name: "Hide" })).toBeDisabled();
  await page.keyboard.press("Escape");

  await echo.click({ button: "right" });
  const cut = menu.getByRole("menuitem", { name: "Cut" });
  await expect(cut).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+F10");
  await expect(cut).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(echo).toHaveCSS("text-decoration-line", "line-through");
  await echo.click({ button: "right" });
  const hide = menu.getByRole("menuitem", { name: "Hide" });
  await expect(hide).toBeDisabled();
  await menu.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  const before = await menu.boundingBox();
  save.resolve();
  await expect(hide).toBeEnabled();
  expect(await menu.boundingBox()).toEqual(before);
  await expect(echo).toHaveAttribute("aria-pressed", "true");
  await expect(panel.locator(".word-cut")).toHaveText(["delta", "echo"]);
  await menu.getByRole("menuitem", { name: "Restore" }).click();
  await expect(panel.locator(".word-cut")).toHaveText(["delta"]);
});

test("the word menu keeps a mixed selection and hides just its cut words", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem("cutroom.leftWidth", "300");
  });
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const bar = panel.locator(".script-selection-bar");
  const bounds = () => bar.boundingBox();
  const idle = await bounds();
  await word("delta").click({ modifiers: ["Shift"] });
  await expect(word("delta")).toHaveClass(/word-cut/);
  await dragWords(page, "hotel", "charlie");
  await page.mouse.up();
  expect(await bounds()).toEqual(idle);
  const controls = await Promise.all(
    ["Cut 5", "Listen", "Hide 1", "Restore 1"].map((label) =>
      word(label).boundingBox(),
    ),
  );
  expect(new Set(controls.map((box) => box!.y)).size).toBe(1);
  expect(await bar.evaluate((el) => el.scrollWidth)).toBe(idle!.width);
  const left = (await word("charlie").boundingBox())!;
  const right = (await word("delta").boundingBox())!;
  await page.mouse.click(
    (left.x + left.width + right.x) / 2,
    left.y + left.height / 2,
    { button: "right" },
  );
  const menu = page.getByRole("menu", { name: "Script words" });
  await expect(menu.getByRole("menuitem", { name: "Cut 5" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Restore 1" })).toBeVisible();
  expect(await selectedWords(page)).toEqual(NAMES.slice(2, 8));
  const end = (await word("hotel").boundingBox())!;
  const box = (await menu.boundingBox())!;
  expect(box.y >= end.y + end.height || box.y + box.height <= left.y).toBe(
    true,
  );
  await menu.getByRole("menuitem", { name: "Hide 1" }).click();
  await expect(word("delta")).toHaveCount(0);
  await expect(word("1 hidden")).toBeVisible();
  expect(await bounds()).toEqual(idle);
  await expect(panel.locator(".word-cut")).toHaveCount(0);
  await expect(word("charlie")).toBeVisible();
  await expect(word("echo")).toBeVisible();
});

test("rapid Shift-clicks stay visible and each gets its own Undo", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const delta = panel.getByRole("button", { name: "delta", exact: true });
  const hotel = panel.getByRole("button", { name: "hotel", exact: true });
  const cuts = "**/transcripts/*/cuts";
  const resume = Promise.withResolvers<void>();
  await page.route(
    cuts,
    async (route) => {
      await resume.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const saving = page.waitForRequest(cuts);
  await delta.click({ modifiers: ["Shift"] });
  await saving;
  await hotel.click({ modifiers: ["Shift"] });
  await expect(delta).toHaveCSS("text-decoration-line", "line-through");
  await expect(hotel).toHaveCSS("text-decoration-line", "line-through");
  await delta.click({ modifiers: ["Shift"] });
  await expect(delta).toHaveCSS("text-decoration-line", "none");
  await expect(hotel).toHaveCSS("text-decoration-line", "line-through");
  resume.resolve();

  const removed = panel.locator(".word-cut");
  await expect(removed).toHaveText(["hotel"]);
  await expect(delta).toHaveAttribute(
    "title",
    /^00:01\.50 .*Shift-click to cut$/,
  );
  await page.keyboard.press("ControlOrMeta+z");
  await expect(removed).toHaveText(["delta", "hotel"]);
  await expect(delta).toHaveAttribute("title", /Shift-click to restore$/);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(removed).toHaveText(["delta"]);
});

async function exportDuringCuts(
  page: Page,
  request: APIRequestContext,
  refuse = false,
) {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const cuts = "**/transcripts/*/cuts";
  const save = Promise.withResolvers<void>();
  await page.route(cuts, async (route) => {
    await save.promise;
    if (refuse)
      await route.fulfill({
        status: 409,
        json: { error: "The composition changed." },
      });
    else await route.continue();
  });
  const saving = page.waitForRequest(cuts);
  for (const name of ["delta", "hotel"])
    await panel
      .getByRole("button", { name, exact: true })
      .click({ modifiers: ["Shift"] });
  await saving;
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("combobox", { name: "Format" }).click();
  return { dialog, save };
}

test("Export WAV includes the last two Script cuts even while they save", async ({
  page,
  request,
}) => {
  const { dialog, save } = await exportDuringCuts(page, request);
  try {
    await page.getByRole("option", { name: "WAV, sound only" }).click();
    await expect(dialog).toContainText("Updating range");
    await dialog.getByRole("button", { name: "Export WAV" }).click();
    await expect(dialog).toContainText("Waiting for edits");
    await expect(dialog).not.toContainText("00:00:06:00");
  } finally {
    save.resolve();
  }
  await expect(dialog).toContainText("Finished", { timeout: 30_000 });
  await expect(dialog).toContainText("00:00:05:00");
  const file = await dialog
    .getByRole("link", { name: "Open" })
    .getAttribute("href");
  const wav = await request.get(file!);
  const audio = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      "pipe:0",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-f",
      "s16le",
      "pipe:1",
    ],
    { input: await wav.body() },
  );
  // Six seconds minus two half-second words. Check the file a person actually opens.
  expect(audio.length).toBe(5 * 48_000 * 2);
});

test("a refused Script cut stops the waiting Resolve export", async ({
  page,
  request,
}) => {
  const { dialog, save } = await exportDuringCuts(page, request, true);
  const exports: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/export"))
      exports.push(req.url());
  });
  try {
    await page.getByRole("option", { name: /^DaVinci Resolve/ }).click();
    await dialog.getByRole("button", { name: "Export for Resolve" }).click();
  } finally {
    save.resolve();
  }
  await expect(dialog).toContainText("The composition changed.");
  expect(exports).toEqual([]);
});

test("a pending restore stays on the edited word and rolls back if saving fails", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const downloads: string[] = [];
  page.on("request", (req) => {
    if (
      req.method() === "GET" &&
      new URL(req.url()).pathname.endsWith("/source")
    )
      downloads.push(req.url());
  });
  const delta = panel.getByRole("button", { name: "delta", exact: true });
  await delta.click({ modifiers: ["Shift"] });
  await expect(delta).toHaveClass(/word-cut/);

  const resume = Promise.withResolvers<void>();
  const cuts = "**/transcripts/*/cuts";
  await page.route(cuts, async (route) => {
    await resume.promise;
    await route.continue();
  });
  const saving = page.waitForRequest(cuts);
  await delta.click({ modifiers: ["Shift"] });
  const restore = await saving;
  await expect(delta).toHaveCSS("text-decoration-line", "none");
  const hotel = panel.getByRole("button", { name: "hotel", exact: true });
  await hotel.click();
  await page.keyboard.press("x");
  await expect(hotel).toHaveCSS("text-decoration-line", "line-through");
  const echo = panel.getByRole("button", { name: "echo", exact: true });
  await echo.click();
  await expect(echo).toHaveAttribute("aria-pressed", "true");
  await expect(delta).toHaveCSS("text-decoration-line", "none");

  // Another writer gets there first. Script must guard both saves without
  // transferring the whole composition to get its version.
  const path = restore.url().split("/transcripts/")[0] + "/source";
  const source = SourceSchema.parse(await (await request.get(path)).json());
  const outside = await request.put(path, {
    data: {
      path: source.path,
      content: source.content + "<!-- outside edit -->",
      expectedVersion: source.version,
    },
  });
  resume.resolve();
  expect(outside.ok(), await outside.text()).toBe(true);
  await expect(panel.getByRole("alert")).toContainText(
    "The composition changed.",
  );
  await expect(delta).toHaveCSS("text-decoration-line", "line-through");
  await expect(hotel).toHaveCSS("text-decoration-line", "none");
  await expect(echo).toHaveAttribute("aria-pressed", "true");
  expect(downloads).toEqual([]);
});

test("a selection cannot cut a credit added while the words stay in place", async ({
  page,
  request,
}) => {
  const list = page.waitForResponse("**/transcripts");
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const delta = panel.getByRole("button", { name: "delta", exact: true });
  await delta.click();
  await expect(delta).toHaveAttribute("aria-pressed", "true");

  const path = new URL("source", (await list).url()).href;
  const read = async () =>
    SourceSchema.parse(await (await request.get(path)).json());
  const source = await read();
  const credit =
    '<div id="credit" class="clip" data-start="1.5" data-duration="0.5" data-track-index="1">Credit</div>';
  const refreshed = page.waitForResponse("**/transcripts");
  const inserted = await request.put(path, {
    data: {
      content: source.content.replace("</main>", `${credit}</main>`),
      expectedVersion: source.version,
    },
  });
  expect(inserted.ok(), await inserted.text()).toBe(true);
  expect((await refreshed).status()).toBe(304);
  const before = await read();
  await expect(delta).toHaveAttribute("aria-pressed", "true");
  const refused = page.waitForResponse("**/transcripts/*/cuts");
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  expect((await refused).status()).toBe(409);
  await expect(panel.getByRole("alert")).toContainText(
    "The composition changed.",
  );
  expect((await read()).content).toBe(before.content);
  await expect(delta).not.toHaveClass(/word-cut/);

  const india = panel.getByRole("button", { name: "india", exact: true });
  await india.click({ modifiers: ["Shift"] });
  await expect(india).toHaveClass(/word-cut/);
  expect((await read()).content).toContain("Credit");
});

test("a replacement script cannot turn the selected passage into just its surviving word", async ({
  page,
  request,
}) => {
  const list = page.waitForResponse("**/transcripts");
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await dragWords(page, "delta", "echo");
  await page.mouse.up();
  expect(await selectedWords(page)).toEqual(["delta", "echo"]);
  const replaced = await request.post(`${(await list).url()}/import`, {
    data: {
      mediaPath: "speech.webm",
      replace: true,
      words: NAMES.map((text, index) => ({
        id: `w${index}`,
        text: index === 4 ? "corrected" : text,
        start: index * 0.5,
        end: (index + 1) * 0.5,
      })),
    },
  });
  expect(replaced.ok()).toBe(true);
  const corrected = panel.getByRole("button", {
    name: "corrected",
    exact: true,
  });
  await expect(corrected).toBeVisible();
  expect(await selectedWords(page)).toEqual([]);
  await corrected.click();
  expect(await selectedWords(page)).toEqual(["corrected"]);
});

test("a pending cut cannot follow a reused word ID into a replacement script", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const cuts = "**/transcripts/*/cuts";
  const continueCut = Promise.withResolvers<void>();
  await page.route(
    cuts,
    async (route) => {
      await continueCut.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const pending = page.waitForRequest(cuts);
  const delta = panel.getByRole("button", { name: "delta", exact: true });
  await delta.click({ modifiers: ["Shift"] });
  const edit = await pending;
  const url = new URL("..", edit.url()).pathname;
  // A second editor inserts a word before delta, so delta's old ID now means "new".
  const text = [...NAMES];
  text.splice(3, 0, "new");
  const replacement = await request.post(`${url}import`, {
    data: {
      mediaPath: "speech.webm",
      replace: true,
      words: text.map((word, index) => ({
        id: `w${index}`,
        text: word,
        start: index * 0.4,
        end: (index + 1) * 0.4,
      })),
    },
  });
  expect(replacement.ok()).toBe(true);
  const response = page.waitForResponse(cuts);
  continueCut.resolve();
  expect((await response).status()).toBe(409);
  await expect(panel.getByRole("alert")).toContainText("The script changed");
  const added = panel.getByRole("button", { name: "new", exact: true });
  await expect(added).toBeVisible();
  await expect(panel.locator(".word-cut")).toHaveCount(0);
  await delta.click({ modifiers: ["Shift"] });
  await expect(delta).toHaveClass(/word-cut/);
  await expect(added).not.toHaveClass(/word-cut/);
});

test("Shift-drag follows a cut in another timeline and waits for it before playing", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (i) => NAMES[i]!,
    12,
    0.5,
    "scene",
  );
  await waitForPreview(page);
  const clock = page.getByRole("button", { name: /^Current time/ });
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  // Expiring both one-shot routes lets Playwright resume the pending save when
  // the timeline read continues. Keep both handlers until the page closes.
  const timeline = "**/timeline?composition=compositions%2Fintro.html";
  const cuts = "**/transcripts/*/cuts";
  const opening = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  await page.route(timeline, async (route) => {
    await opening.promise;
    await route.continue();
  });
  await page.route(cuts, async (route) => {
    await saved.promise;
    await route.continue();
  });
  const pending = Promise.all([
    page.waitForRequest(timeline),
    page.waitForRequest(cuts),
  ]);
  await shiftDragWords(page, "delta", "echo");
  await page.mouse.up();
  await pending;
  await expect(button("delta")).toHaveCSS(
    "text-decoration-line",
    "line-through",
  );
  await expect(button("echo")).toHaveCSS(
    "text-decoration-line",
    "line-through",
  );
  await page.keyboard.press("Space");
  opening.resolve();
  await expect(page.locator('.tl-clip[data-clip="speech"]')).toBeVisible();
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toHaveAttribute("aria-busy", "true");
  await expect(clock).toHaveText("00:00:01:12");
  const start = await play.evaluateHandle((button) => {
    const result: string[] = [];
    const observer = new MutationObserver(() => {
      if (button.getAttribute("aria-pressed") !== "true") return;
      result.push(document.querySelector(".edit-now")!.textContent!);
      observer.disconnect();
    });
    observer.observe(button, { attributeFilter: ["aria-pressed"] });
    return result;
  });
  saved.resolve();
  await expect(button("delta")).toHaveClass(/word-cut/);
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  expect(await start.jsonValue()).toEqual(["00:00:01:00"]);
});

test("a drag starts a fresh selection and Shift-drag accepts the end of a line", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 6, 0.5);
  await waitForPreview(page);
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await word("alpha").click();
  await dragWords(page, "echo", "foxtrot");
  await page.mouse.up();
  expect(await selectedWords(page)).toEqual(["echo", "foxtrot"]);
  await shiftDragWords(page, "echo", "foxtrot");
  const end = (await word("foxtrot").boundingBox())!;
  await page.mouse.move(end.x + end.width + 6, end.y + end.height / 2);
  await expect(panel.getByText("Release to cut 2 words")).toBeVisible();
  await page.mouse.up();
  await expect(panel.locator(".word-cut")).toHaveText(["echo", "foxtrot"]);
});

test("a fast drag ends on the released word even if the last move fell short", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  // Playwright's mouse.up always reuses the last move's coordinates.
  const cdp = await page.context().newCDPSession(page);
  const mouse = async (
    type: "mousePressed" | "mouseMoved" | "mouseReleased",
    word: string,
    shift = false,
  ) =>
    cdp.send("Input.dispatchMouseEvent", {
      type,
      ...(await centre(page, word)),
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      modifiers: shift ? 8 : 0,
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  await mouse("mousePressed", "charlie");
  await mouse("mouseReleased", "echo");
  expect(await selectedWords(page)).toEqual(["charlie", "delta", "echo"]);

  const cut = panel.locator(".word-cut");
  await mouse("mousePressed", "golf", true);
  await mouse("mouseMoved", "echo", true);
  await mouse("mouseReleased", "charlie", true);
  await expect(cut).toHaveText(["charlie", "delta", "echo", "foxtrot", "golf"]);
  await waitForPreview(page);
  await mouse("mousePressed", "charlie", true);
  await mouse("mouseMoved", "foxtrot", true);
  await mouse("mouseReleased", "golf", true);
  await expect(cut).toHaveCount(0);
  await cdp.detach();
});

test("Escape cancels a Shift-click before the open note", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  await page.keyboard.press("c");
  await page.getByLabel("Pin a comment on the composition").click();
  const note = page.getByLabel("What should change?");
  await note.fill("Keep this take");
  const from = await centre(page, "delta");
  await page.mouse.move(from.x, from.y);
  await page.keyboard.down("Shift");
  await page.mouse.down();
  await page.keyboard.up("Shift");
  await expect(panel.getByText("Release to cut 1 word")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(note).toHaveValue("Keep this take");
  await expect(panel.locator(".word-cut")).toHaveCount(0);
});

test("Shift-drag cancels on Escape or release outside Script", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const edits: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/cuts")) edits.push(r.url());
  });
  for (const cancel of ["Escape", "outside"]) {
    await shiftDragWords(page, "charlie", "echo");
    await expect(panel.getByText("Release to cut 3 words")).toBeVisible();
    if (cancel === "Escape") await page.keyboard.press("Escape");
    else await page.mouse.move(900, 300);
    await expect(panel.getByText("Release to cut 3 words")).toHaveCount(0);
    await page.mouse.up();
  }
  await panel.getByRole("button", { name: "delta", exact: true }).click();
  await expect(
    panel.getByRole("button", { name: "Cut", exact: true }),
  ).toBeVisible();
  expect(edits).toEqual([]);
});

test("a held selection follows the top and bottom of the transcript and stops on release", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => `word${i}`, 450, 0.25);
  await waitForPreview(page);
  const pane = page.locator(".notebook-content");
  const start = panel.locator('[data-word-id="w215"]');
  await start.evaluate((word) => word.scrollIntoView({ block: "center" }));
  const box = (await start.boundingBox())!;
  const header = (await panel.locator(".script-layout").boundingBox())!;
  const scroll = () => pane.evaluate((node) => node.scrollTop);
  const at = await scroll();
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, box.y + 50, { steps: 4 });
  const selected = panel.locator("[data-word-id][aria-pressed=true]");
  await expect(selected.first()).toHaveText("word215");
  const footer = (await panel.locator(".script-selection-bar").boundingBox())!;
  await page.mouse.move(header.x + header.width - 3, footer.y - 3, {
    steps: 6,
  });
  const last = await selected.last().textContent();
  await expect.poll(scroll).toBeGreaterThan(at + 55);
  await expect(selected.last()).not.toHaveText(last!);
  await page.mouse.move(x, header.y + header.height + 3, { steps: 8 });
  await expect.poll(scroll).toBeLessThan(at - 55);
  await expect(selected.last()).toHaveText("word215");
  await page.mouse.up();
  const stopped = await scroll();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await scroll()).toBe(stopped);
  await expect(selected.last()).toHaveText("word215");
  await expect(panel.locator(".word-cut")).toHaveCount(0);
});

test("dragging across words selects them live", async ({ page, request }) => {
  await openScript(page, request, (index) => NAMES[index]!, 12, 0.5);
  await waitForPreview(page);
  const playhead = page.getByRole("button", {
    name: "Current time. Click to type a time.",
  });
  const from = await centre(page, "charlie");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const to = await centre(page, "foxtrot");
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await expect
    .poll(() => selectedWords(page))
    .toEqual(["charlie", "delta", "echo", "foxtrot"]);
  const back = await centre(page, "bravo");
  await page.mouse.move(back.x, back.y, { steps: 8 });
  await expect.poll(() => selectedWords(page)).toEqual(["bravo", "charlie"]);
  const end = await centre(page, "echo");
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();
  expect(await selectedWords(page)).toEqual(["charlie", "delta", "echo"]);
  // The drag ends where a click on its first word and a Ctrl-click on its last would.
  await expect(playhead).toHaveText("00:00:02:00");
  await expect(
    page.getByRole("region", { name: "Script editor" }).getByText("3 words"),
  ).toBeVisible();

  // A drag whose release lands outside the window ends at the next move without the button.
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.evaluate((at) => {
    document.elementFromPoint(at.x, at.y)!.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        buttons: 0,
        clientX: at.x,
        clientY: at.y,
      }),
    );
  }, back);
  expect(await selectedWords(page)).toEqual([
    "charlie",
    "delta",
    "echo",
    "foxtrot",
  ]);
  await page.mouse.up();
});

test("a restore notice leaves a short script under the pointer", async ({
  page,
  request,
}) => {
  const panel = await openScript(page, request, (i) => NAMES[i]!, 12, 0.5);
  await waitForPreview(page);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const word = button("delta");
  await word.click();
  await button("Cut").click();
  await expect(word).toHaveClass(/word-cut/);
  await word.click();
  const before = await word.boundingBox();
  await button("Restore").click();
  await expect(word).not.toHaveClass(/word-cut/);
  await expect(
    page.getByRole("status").filter({ hasText: "Words restored." }),
  ).toBeVisible();
  expect(await word.boundingBox()).toEqual(before);
});

test("a drag across words starts no browser text selection", async ({
  page,
  request,
}) => {
  await openScript(page, request, (index) => NAMES[index]!, 12, 0.5);
  const from = await centre(page, "charlie");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const to = await centre(page, "foxtrot");
  await page.mouse.move(to.x, to.y, { steps: 8 });
  const text = () => page.evaluate(() => getSelection()?.toString());
  expect(await text()).toBe("");
  await page.mouse.up();
  expect(await text()).toBe("");
});

test("a press that moves under 3 px is a click; from 3 px it drags", async ({
  page,
  request,
}) => {
  await openScript(page, request, (index) => NAMES[index]!, 12, 0.5);
  await page.getByRole("button", { name: "delta", exact: true }).click();
  await page
    .getByRole("button", { name: "golf", exact: true })
    .click({ modifiers: ["ControlOrMeta"] });
  expect(await selectedWords(page)).toEqual([
    "delta",
    "echo",
    "foxtrot",
    "golf",
  ]);

  const word = await centre(page, "bravo");
  await page.mouse.move(word.x, word.y);
  await page.mouse.down();
  await page.mouse.move(word.x + 2, word.y);
  await page.mouse.move(word.x, word.y + 2);
  // Still a click: nothing changes until the release.
  expect(await selectedWords(page)).toEqual([
    "delta",
    "echo",
    "foxtrot",
    "golf",
  ]);
  await page.mouse.up();
  expect(await selectedWords(page)).toEqual(["bravo"]);

  await page.getByRole("button", { name: "delta", exact: true }).click();
  await page
    .getByRole("button", { name: "golf", exact: true })
    .click({ modifiers: ["ControlOrMeta"] });
  await page.mouse.move(word.x, word.y);
  await page.mouse.down();
  await page.mouse.move(word.x + 3, word.y);
  await expect.poll(() => selectedWords(page)).toEqual(["bravo"]);
  await page.mouse.up();
  expect(await selectedWords(page)).toEqual(["bravo"]);
});

test("Shift+Left and Shift+Right extend the selection one word from the anchor", async ({
  page,
  request,
}) => {
  await openScript(page, request, (index) => NAMES[index]!, 12, 0.5);
  await waitForPreview(page);
  const playhead = page.getByRole("button", {
    name: "Current time. Click to type a time.",
  });
  await page.getByRole("button", { name: "delta", exact: true }).click();
  await expect(playhead).toHaveText("00:00:01:15");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  expect(await selectedWords(page)).toEqual(["delta", "echo", "foxtrot"]);
  // The key moves the playhead to the word it reached, not one second on.
  await expect(playhead).toHaveText("00:00:02:15");
  for (let press = 0; press < 4; press++)
    await page.keyboard.press("Shift+ArrowLeft");
  // Past the anchor the selection grows the other way.
  expect(await selectedWords(page)).toEqual(["bravo", "charlie", "delta"]);
  await expect(
    page.getByRole("button", { name: "bravo", exact: true }),
  ).toBeFocused();

  // A Ctrl-click and a drag move the same end the keys move.
  await page
    .getByRole("button", { name: "foxtrot", exact: true })
    .click({ modifiers: ["ControlOrMeta"] });
  await page.keyboard.press("Shift+ArrowRight");
  expect(await selectedWords(page)).toEqual([
    "delta",
    "echo",
    "foxtrot",
    "golf",
  ]);
});

test("a name heard as two words is corrected everywhere from Find", async ({
  page,
  request,
}) => {
  const text = [
    "Cut",
    "Room",
    "is",
    "here.",
    "Try",
    "cutroom",
    "or",
    "cut",
    "um",
    "room.",
  ];
  const panel = await openScript(
    page,
    request,
    (index) => text[index]!,
    text.length,
    0.5,
  );
  await waitForPreview(page);
  await panel.getByRole("button", { name: "um", exact: true }).click();
  await panel.getByRole("button", { name: "Cut", exact: true }).last().click();
  await expect(panel.locator(".word-cut")).toHaveText("um");
  await panel.getByRole("button", { name: "Add captions" }).click();
  await panel.getByText("Layout", { exact: true }).click();
  const line = panel.locator(".caption-line");
  await panel.getByRole("button", { name: "is", exact: true }).click();
  await expect(line).toHaveText("CutRoomishere.");
  await panel
    .getByRole("button", { name: "Room", exact: true })
    .first()
    .focus();
  await page.keyboard.press("Control+f");
  await page.keyboard.type("cut room");
  await panel.getByRole("button", { name: "Select all", exact: true }).click();
  const caption = panel.getByRole("button", { name: "Caption", exact: true });
  await caption.click();
  await page.getByRole("menuitem", { name: "Edit 3 captions" }).click();
  const field = panel.getByRole("textbox", {
    name: "Caption text",
    exact: true,
  });
  await expect(field).toHaveValue("Cut Room");
  await field.fill("Cutroom");
  await field.press("Enter");
  await expect(line).toHaveText("Cutroomishere.");
  await expect(line.getByRole("button", { name: /^Split/ })).toHaveCount(2);
  await panel.getByRole("button", { name: "or", exact: true }).click();
  await expect(line).toHaveText("TryCutroomorCutroom.");

  await panel
    .getByRole("button", { name: "here.", exact: true })
    .first()
    .click();
  await panel
    .getByRole("button", { name: "Room", exact: true })
    .first()
    .click();
  await caption.click();
  await page.getByRole("menuitem", { name: "Edit caption" }).click();
  await expect(field).toHaveValue("Room");
  await field.press("Escape");

  // With "Cut" cut, its line shows "Room" as heard, and Find still corrects every one together.
  const cut = panel.getByRole("button", { name: "Cut", exact: true });
  await cut.first().click();
  await cut.last().click();
  await expect(line).toHaveText("Roomishere.");
  await panel.getByRole("button", { name: "Select all", exact: true }).click();
  await caption.click();
  await page.getByRole("menuitem", { name: "Edit 3 captions" }).click();
  await expect(field).toHaveValue("Cutroom");
  await field.press("Escape");
  await page.keyboard.press("Control+z");
  await expect(line).toHaveText("Cutroomishere.");
  await page.keyboard.press("Control+z");
  await expect(line).toHaveText("CutRoomishere.");
});

test("Find steps through whole words, then selects every one to cut in one edit", async ({
  page,
  request,
}) => {
  const text = ["Um,", "the", "umbrella", "is", "so", "um", "big", "um."];
  const panel = await openScript(
    page,
    request,
    (index) => text[index]!,
    text.length,
    0.5,
  );
  await waitForPreview(page);
  // Search straight from the Script tab, before clicking any word.
  await page.keyboard.press("Control+f");
  const field = panel.getByRole("searchbox", { name: "Find in script" });
  await expect(field).toBeFocused();
  await page.keyboard.type("um");
  const count = panel.getByRole("search").getByRole("status");
  await expect(count).toHaveText("3");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(count).toHaveText("2 of 3");
  expect(await selectedWords(page)).toEqual(["um"]);
  await expect(
    page.getByRole("button", { name: "Current time. Click to type a time." }),
  ).toHaveText("00:00:02:15");
  await page.keyboard.press("Shift+Enter");
  expect(await selectedWords(page)).toEqual(["Um,"]);

  await panel.getByRole("button", { name: "Select all", exact: true }).click();
  expect(await selectedWords(page)).toEqual(["Um,", "um", "um."]);
  await expect(panel.getByText("3 words, 1.5 s")).toBeVisible();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(panel.locator(".word-cut")).toHaveText(["Um,", "um", "um."]);
  await expect(panel.getByText("5 words, 3 cut")).toBeVisible();
  await expect(panel.locator(".word-found")).toHaveText(["Um,", "um", "um."]);
  await field.press("Escape");
  await expect(field).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(panel.locator(".word-cut")).toHaveCount(0);
});

test("Find points out words said twice in a row, and Select all takes the first of each", async ({
  page,
  request,
}, info) => {
  const text = "A folder on the, on the big big drive".split(" ");
  const panel = await openScript(
    page,
    request,
    (index) => text[index]!,
    text.length,
    0.5,
  );
  await waitForPreview(page);
  await panel.getByRole("button", { name: "Find in script" }).click();
  const repeats = panel.getByRole("button", { name: "Repeats", exact: true });
  await repeats.click();
  const count = panel.getByRole("search").getByRole("status");
  await expect(count).toHaveText("2");
  await expect(panel.locator(".word-found")).toHaveText(["on", "the,", "big"]);
  await panel.screenshot({ path: info.outputPath("repeats.png") });
  await panel.getByRole("button", { name: "Next match" }).click();
  await expect(count).toHaveText("1 of 2");
  expect(await selectedWords(page)).toEqual(["on", "the,"]);
  await panel.getByRole("button", { name: "Select all", exact: true }).click();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(panel.locator(".word-cut")).toHaveText(["on", "the,", "big"]);
  await expect(count).toHaveText("None");
  await panel.getByRole("searchbox", { name: "Find in script" }).fill("big");
  await expect(repeats).toHaveCount(0);
  await expect(count).toHaveText("2");
});

test("Undo keeps both ends of a selection when earlier words reappear", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (index) => NAMES[index]!,
    12,
    0.5,
  );
  const word = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const show = panel.getByRole("checkbox", { name: "Show cut words" });
  await expect(show).toBeChecked();
  await word("bravo").click();
  await word("Cut").click();
  await expect(word("bravo")).toHaveClass(/word-cut/);
  await show.uncheck();
  await word("golf").click();
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(word("bravo")).toBeVisible();
  await page.keyboard.press("Shift+ArrowLeft");
  expect(await selectedWords(page)).toEqual(["echo", "foxtrot", "golf"]);
  await word("hotel").click({ modifiers: ["ControlOrMeta"] });
  expect(await selectedWords(page)).toEqual(["golf", "hotel"]);
});

test("Cut and Restore name and edit only their part of the visible selection", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (index) => NAMES[index]!,
    12,
    0.5,
  );
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const show = panel.getByRole("checkbox", { name: "Show cut words" });
  const edit = async (name: string) => {
    const sent = page.waitForRequest(
      (req) => req.url().endsWith("/cuts") && req.method() === "POST",
    );
    await button(name).click();
    return (await sent).postDataJSON();
  };
  await button("Paragraphs").click();
  await button("bravo").click();
  await button("Cut").click();
  await expect(panel.getByText("11 words, 1 cut")).toBeVisible();
  await button("alpha").click();
  await button("charlie").click({ modifiers: ["ControlOrMeta"] });
  await expect(button("Cut 2")).toBeVisible();
  expect(await edit("Restore 1")).toMatchObject({
    action: "restore",
    wordIds: ["w1"],
  });
  await expect(button("bravo")).not.toHaveClass(/word-cut/);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(button("bravo")).toHaveClass(/word-cut/);
  await button("alpha").click();
  await button("charlie").click({ modifiers: ["ControlOrMeta"] });
  expect(await edit("Cut 2")).toMatchObject({
    action: "cut",
    wordIds: ["w0", "w2"],
  });
  await expect(panel.getByText("9 words, 3 cut")).toBeVisible();
  await button("charlie").click();
  await button("echo").click({ modifiers: ["ControlOrMeta"] });
  await show.uncheck();
  expect(await selectedWords(page)).toEqual(["delta", "echo"]);
  await expect(button("Restore")).toHaveCount(0);
  expect(await edit("Cut")).toMatchObject({ wordIds: ["w3", "w4"] });
  await expect(panel.getByRole("status")).toContainText(
    "Undo or turn on Show cut words",
  );
  await expect(panel.getByText("7 words")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(show).not.toBeChecked();
  await expect(button("echo")).toHaveCount(0);
  await show.check();
  await expect(button("echo")).toHaveClass(/word-cut/);
});

test(
  "a drag across 24 words of a 10,000-word script stays under one frame per pointer move",
  { tag: "@performance" },
  async ({ page, request }, info) => {
    test.setTimeout(240_000);
    const runs = Number(process.env.CUTROOM_PERF_RUNS ?? 5);
    if (!Number.isInteger(runs) || runs < 1)
      throw new Error("CUTROOM_PERF_RUNS must be a positive integer.");
    const panel = await openScript(
      page,
      request,
      (index) => `word${index}`,
      10_000,
      0.1,
    );
    const results: number[] = [];
    for (let run = 0; run < runs; run++) {
      const first = 4_000 + run * 100;
      // Centre the whole gesture. Centring its first word can put the last row behind the action bar.
      await panel
        .locator(`[data-word-id="w${first + 12}"]`)
        .evaluate((word) => word.scrollIntoView({ block: "center" }));
      const from = await centre(page, `word${first}`);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      // Real input drives the press; the moves are timed in the page, each from its event to
      // the end of the layout it causes.
      const { times, x, y } = await page.evaluate(async (first) => {
        const tick = () =>
          new Promise<void>((resolve) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = () => resolve();
            channel.port2.postMessage(null);
          });
        const frame = () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          );
        const words = document.querySelectorAll(
          ".transcript-words [data-word-id]",
        );
        const times: number[] = [];
        let x = 0;
        let y = 0;
        for (let index = first + 1; index <= first + 24; index++) {
          const word = words[index]!;
          const box = word.getBoundingClientRect();
          x = box.x + box.width / 2;
          y = box.y + box.height / 2;
          await frame();
          const began = performance.now();
          const hit = document.elementFromPoint(x, y);
          if (hit !== word)
            throw new Error(
              `Cannot drag across ${word.textContent} under ${hit?.className}`,
            );
          hit.dispatchEvent(
            new MouseEvent("mousemove", {
              bubbles: true,
              buttons: 1,
              clientX: x,
              clientY: y,
            }),
          );
          await tick();
          await tick();
          void document.body.offsetHeight;
          times.push(performance.now() - began);
        }
        return { times, x, y };
      }, first);
      expect.soft(await selectedWords(page)).toHaveLength(25);
      // Dispatched moves don't move the real pointer. Release at the measured endpoint.
      await page.mouse.move(x, y);
      await page.mouse.up();
      expect.soft(await selectedWords(page)).toHaveLength(25);
      const sorted = times.toSorted((a, b) => a - b);
      results.push(sorted[Math.floor(sorted.length * 0.95)]!);
      console.log(
        JSON.stringify({
          run: run + 1,
          p95: results.at(-1),
          max: sorted.at(-1),
        }),
      );
    }
    const medianP95 = results.toSorted((a, b) => a - b)[Math.floor(runs / 2)]!;
    console.log(JSON.stringify({ words: 10_000, runs, medianP95 }));
    await info.attach("script-drag-select.json", {
      body: JSON.stringify({ medianP95, results }, null, 2),
      contentType: "application/json",
    });
    expect(medianP95).toBeLessThan(1000 / 60);
  },
);

test("the script reads in timed sentences and marks the word under the playhead", async ({
  page,
  request,
}) => {
  // Sentences end at w4, w14 … w94: the one from w75 to w84 runs past the 80th word.
  const panel = await openScript(
    page,
    request,
    (index) => `w${index}${index % 10 === 4 || index === 99 ? "." : ""}`,
    100,
    0.5,
  );
  const sentence = (name: string) =>
    panel.locator(".transcript-sentence", {
      has: page.getByRole("button", { name, exact: true }),
    });
  await expect(
    panel.getByRole("button", { name: "Cuts", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(panel.locator(".transcript-sentence")).toHaveCount(1);
  await panel.getByRole("button", { name: "Paragraphs" }).click();
  await expect(sentence("w79")).toContainText("w75 w76 w77 w78 w79 w80");
  await expect(sentence("w79")).toHaveAttribute("data-time", "0:38");
  await expect(panel.locator(".transcript-sentence")).toHaveCount(11);

  await page.locator(".edit-timeline").focus();
  for (let i = 0; i < 6; i++) await page.keyboard.press("Control+=");
  await panel.getByRole("button", { name: "w98", exact: true }).click();
  await expect(panel.locator("[data-current]")).toHaveText("w98");
  await expect(page.locator(".tl-playhead-head")).toBeInViewport();
  await panel.getByRole("button", { name: "w12", exact: true }).click();
  await expect(panel.locator("[data-current]")).toHaveText("w12");
  await expect(page.locator(".tl-playhead-head")).toBeInViewport();
  await panel.getByRole("button", { name: "w30", exact: true }).click();
  await expect(panel.locator("[data-current]")).toHaveText("w30");
  await page.reload();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(panel.locator(".transcript-sentence")).toHaveCount(11);
});

test("keyboard focus leaves a one-letter word readable", async ({
  page,
  request,
}) => {
  const words = ["She", "said", "I", "should", "call."];
  const panel = await openScript(
    page,
    request,
    (i) => words[i]!,
    words.length,
    1,
  );
  const letter = panel.getByRole("button", { name: "I", exact: true });
  await panel.getByRole("button", { name: "said", exact: true }).click();
  await page.keyboard.press("Tab");
  await expect(letter).toBeFocused();

  // If the ring covers the letter, removing just its ink changes no pixels.
  const focused = await letter.screenshot();
  const blank = await letter.screenshot({
    style: "button:focus { -webkit-text-fill-color: transparent }",
  });
  expect(focused.equals(blank)).toBe(false);
});

test("tabbing through the pinned Script controls keeps the selection in place", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (i) => `conversation${i}`,
    150,
    0.2,
  );
  await waitForPreview(page);
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const word = button("conversation70");
  await word.click({ modifiers: ["Shift"] });
  await expect(word).toHaveClass(/word-cut/);
  await waitForPreview(page);
  await word.click();
  const position = await word.boundingBox();
  await button("Clear").evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press("Tab");
  await expect(button("Listen")).toBeFocused();
  expect(await word.boundingBox()).toEqual(position);
  await page.keyboard.press("Enter");
  await expect(button("Stop")).toBeFocused();
  expect(await word.boundingBox()).toEqual(position);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+f");
  const field = panel.getByRole("searchbox", { name: "Find in script" });
  await expect(field).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(button("Done")).toBeFocused();
  expect(await word.boundingBox()).toEqual(position);
  await page.keyboard.press("Escape");
  const find = button("Find in script");
  await expect(find).toBeFocused();
  expect(await word.boundingBox()).toEqual(position);
  await find.hover();
  const tip = page.locator(".tooltip");
  await expect(tip).toBeVisible();
  const hint = (await tip.boundingBox())!;
  expect(hint.y + hint.height).toBeLessThanOrEqual(
    (await find.boundingBox())!.y,
  );
});

test("extending a selection keeps the next word clear of Find and the action bar", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (i) => `conversation${i}`,
    150,
    0.2,
  );
  await waitForPreview(page);
  const word = (i: number) => panel.locator(`[data-word-id="w${i}"]`);
  await word(70).evaluate((el) => el.scrollIntoView({ block: "center" }));
  const find = panel.getByRole("button", { name: "Find in script" });
  await find.click();
  const field = panel.getByRole("searchbox", { name: "Find in script" });
  const position = await field.boundingBox();
  await field.fill("conversation");
  await field.press("Enter");
  await expect(word(0)).toHaveAttribute("aria-pressed", "true");
  expect(await field.boundingBox()).toEqual(position);
  await field.press("Shift+Enter");
  await expect(word(149)).toHaveAttribute("aria-pressed", "true");
  expect(await field.boundingBox()).toEqual(position);
  for (const direction of [1, -1]) {
    const start = direction > 0 ? 70 : 80;
    await word(start).click();
    const next = word(start + direction);
    // Leave a few pixels of the next line showing past the sticky controls.
    await next.evaluate((el, direction) => {
      const pane = el.closest(".notebook-content")!;
      const edge = pane
        .querySelector(
          direction > 0 ? ".script-selection-bar" : ".script-layout",
        )!
        .getBoundingClientRect();
      const box = el.getBoundingClientRect();
      pane.scrollTop +=
        direction > 0 ? box.top - edge.top + 4 : box.bottom - edge.bottom - 4;
    }, direction);
    await page.keyboard.press(
      direction > 0 ? "Shift+ArrowRight" : "Shift+ArrowLeft",
    );
    await expect(next).toBeFocused();
    await expect(next).toHaveAttribute("aria-pressed", "true");
    const box = (await next.boundingBox())!;
    const header = (await panel.locator(".script-layout").boundingBox())!;
    const actions = (await panel
      .locator(".script-selection-bar")
      .boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(box.y + box.height).toBeLessThanOrEqual(actions.y);
  }
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  await expect(find).toBeFocused();
  await expect(panel.locator(".word-found")).toHaveCount(0);
});

test("the script keeps the word under the playhead in view, unless you scroll away while it plays", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (index) => `w${index}`,
    400,
    0.3,
  );
  await waitForPreview(page);
  const current = panel.locator("[data-current]");
  const pane = page.locator(".notebook-content");
  const scrolled = () => pane.evaluate((element) => element.scrollTop);
  const goTo = async (time: string) => {
    await page
      .getByRole("button", { name: "Current time. Click to type a time." })
      .click();
    await page.keyboard.type(time);
    await page.keyboard.press("Enter");
  };
  const word = async () => Number((await current.textContent())!.slice(1));

  // Open Script for the first time in this window after seeking. Its word
  // positions are only known once the saved hidden passages have loaded.
  await page.reload();
  await waitForPreview(page);
  await goTo("00:01:00:00");
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(current).toHaveText("w200");
  await expect(current).toBeInViewport({ ratio: 1 });

  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await goTo("00:01:30:00");
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await expect(current).toHaveText("w300");
  await expect(current).toBeInViewport({ ratio: 1 });

  // With the current word on the last visible line, playback turns the page.
  const placeOnLastLine = () =>
    pane.evaluate((element) => {
      const bar = element.querySelector(".script-selection-bar")!;
      const marked = element.querySelector("[data-current]")!;
      element.scrollTop -=
        bar.getBoundingClientRect().top -
        marked.getBoundingClientRect().bottom -
        4;
    });
  await placeOnLastLine();
  const lastLine = await scrolled();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(scrolled, { timeout: 15_000 }).toBeGreaterThan(lastLine);
  await expect(current).toBeInViewport({ ratio: 1 });

  await pane.evaluate((element) => (element.scrollTop = 0));
  const reading = await word();
  await expect.poll(word).toBeGreaterThan(reading + 3);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  expect(await scrolled()).toBe(0);

  await goTo("00:00:45:00");
  await expect(current).toHaveText("w150");
  await expect(current).toBeInViewport({ ratio: 1 });

  // Playback crossing the same boundary must not move the words under a held pointer.
  await placeOnLastLine();
  const readingAt = await scrolled();
  await shiftDragWords(page, "w148", "w150");
  await expect(panel.getByText("Release to cut 3 words")).toBeVisible();
  await page.keyboard.press("Space");
  await expect.poll(word, { timeout: 15000 }).toBeGreaterThan(160);
  expect(await scrolled()).toBe(readingAt);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.keyboard.press("Space");
  await expect(panel.locator(".word-cut")).toHaveCount(0);
});

test("a razor starts a new timed line, even for one word, until Undo", async ({
  page,
  request,
  context,
}) => {
  const panel = await openScript(
    page,
    request,
    (index) => NAMES[index]!,
    12,
    0.5,
  );
  await waitForPreview(page);
  const lines = panel.locator(".transcript-sentence");
  await expect(lines).toHaveCount(1);
  await expect(panel.getByText("Tighten 0 pauses")).toHaveCount(0);
  await panel.getByRole("button", { name: "bravo", exact: true }).click();
  await page.locator(".edit-timeline").focus();
  await page.keyboard.press("Control+\\");
  await expect(lines).toHaveCount(2);
  await expect(lines.first().locator(".script-time")).toHaveAttribute(
    "data-time",
    "0:00:00",
  );
  await expect(lines.last().locator(".script-time")).toHaveAttribute(
    "data-time",
    "0:00:15",
  );
  await expect(lines.first()).toHaveText("alpha");
  await expect(lines.last()).toContainText("bravo charlie");
  await lines
    .first()
    .getByRole("button", { name: "Select clip at 00:00:00:00" })
    .click();
  const clock = page.getByRole("button", {
    name: "Current time. Click to type a time.",
  });
  await expect(clock).toHaveText("00:00:00:00");
  await lines
    .last()
    .getByRole("button", { name: "Select clip at 00:00:00:15" })
    .click();
  await expect(clock).toHaveText("00:00:00:15");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  for (const layout of ["Cuts", "Paragraphs"]) {
    await panel.getByRole("button", { name: layout, exact: true }).click();
    await panel.getByRole("button", { name: "alpha", exact: true }).click();
    await page.keyboard.press("Shift+ArrowRight");
    expect(await selectedWords(page)).toEqual(["alpha", "bravo"]);
    await page.keyboard.press("Control+c");
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("alpha bravo");
    await expect(panel.locator("[data-current]")).toHaveText("bravo");
  }
  await panel.getByRole("button", { name: "Cuts", exact: true }).click();
  await expect(lines).toHaveCount(2);
  await page.keyboard.press("Control+z");
  await expect(lines).toHaveCount(1);
  await expect(lines.locator(".script-time")).toHaveAttribute(
    "data-time",
    "0:00",
  );
});

test("the script's tools share one row with Media above", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (index) => NAMES[index]!,
    12,
    0.5,
  );
  await expect(
    page.getByRole("button", { name: "Media above" }),
  ).toHaveAttribute("aria-pressed", "true");
  // The browser hides scrollbars here; a long script's takes this much of the panel.
  await page.addStyleTag({
    content: ".notebook-content { padding-right: 8px }",
  });
  const middle = async (name: string) => {
    const box = await panel
      .getByRole("button", { name, exact: true })
      .boundingBox();
    return box && box.y + box.height / 2;
  };
  // The panel slides in, so its buttons still move while it opens.
  await expect(async () =>
    expect(await middle("Find in script")).toBe(await middle("Cuts")),
  ).toPass({ timeout: 5_000 });
});

test("cutting and restoring words keeps the text under the pointer in both layouts", async ({
  page,
  request,
}) => {
  const panel = await openScript(
    page,
    request,
    (i) => `speech${i}${i % 9 === 8 ? "." : ""}`,
    225,
    0.2,
  );
  await waitForPreview(page);
  for (const name of ["Cuts", "Paragraphs"]) {
    await panel.getByRole("button", { name, exact: true }).click();
    const word = panel.locator('[data-word-id="w107"]');
    await word.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const positions = () =>
      panel
        .locator(
          '[data-word-id="w106"],[data-word-id="w107"],[data-word-id="w108"],[data-word-id="w117"]',
        )
        .evaluateAll((words) =>
          words.map((el) => {
            const { x, y } = el.getBoundingClientRect();
            return [Math.round(x), Math.round(y)];
          }),
        );
    const before = await positions();
    await word.click({ modifiers: ["Shift"] });
    await expect(word).toHaveClass(/word-cut/);
    await waitForPreview(page);
    expect.soft(await positions()).toEqual(before);
    await word.click({ modifiers: ["Shift"] });
    await expect(word).not.toHaveClass(/word-cut/);
    await waitForPreview(page);
    expect.soft(await positions()).toEqual(before);
  }
});
