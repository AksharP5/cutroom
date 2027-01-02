import { execFile } from "node:child_process";
import {
  copyFile,
  writeFile,
  readFile,
  mkdir,
  chmod,
  rename,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProjectSchema, TranscriptListSchema } from "../src/shared/project";
import { PREVIEW_TIMING_TIMEOUT_MS } from "../src/shared/preview";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { CaptionsViewSchema } from "../src/shared/captions";
import { interviewWorkload } from "../scripts/interview-performance";
import { capture } from "./capture";
import { createEmptyProject } from "./empty-project";
import { onServerEvent } from "./event-stream";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";
import { readRow } from "./menus";
import { structureMarkup } from "../src/server/hyperframes/structureMarkup";

const token = (page: Page) =>
  page.locator(".edit-stage").getAttribute("data-preview-ready");
const live = (page: Page) =>
  page.locator("iframe[data-live]").getAttribute("src");

async function replaceIndex(dir: string, html: string) {
  const pending = join(dir, ".cutroom", "preview-next.html");
  await mkdir(join(dir, ".cutroom"), { recursive: true });
  await writeFile(pending, html);
  await rename(pending, join(dir, "index.html"));
}

async function fixture(
  request: APIRequestContext,
  page: Page,
  scripts = "",
  css = "",
  {
    indented = false,
    pipeline = false,
    audio = "sine=frequency=440:duration=10",
    title = "Chapter one",
  } = {},
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Live timing", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30000/1001:d=10",
    "-f",
    "lavfi",
    "-i",
    audio,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    "-c:a",
    "aac",
    "-shortest",
    join(project.path, "talk.mp4"),
  ]);
  const videoBox = "position:absolute;inset:0;width:100%;height:100%";
  const videoStyle = pipeline ? ` style="${videoBox}"` : "";
  const composition = `<!doctype html><html><head><style>html,body{margin:0;background:#111}main{position:relative;width:640px;height:360px}${pipeline ? "" : `video{${videoBox}}`}#title{position:absolute;top:20px;left:20px;color:white;font:24px sans-serif}${css}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-fps="30000/1001" data-duration="10"><video id="v1" src="talk.mp4" muted data-link="p1" data-start="0" data-duration="2.535867" data-media-start="0" data-track-index="0"${videoStyle}></video><audio id="a1" src="talk.mp4" data-link="p1" data-start="0" data-duration="2.535867" data-media-start="0" data-track-index="1"></audio><video id="v2" src="talk.mp4" muted data-link="p2" data-start="2.535867" data-duration="7.464133" data-media-start="2.535867" data-track-index="0"${videoStyle}></video><audio id="a2" src="talk.mp4" data-link="p2" data-start="2.535867" data-duration="7.464133" data-media-start="2.535867" data-track-index="1"></audio><div id="title" class="clip" data-start="1" data-duration="3" data-track-index="2">${title}</div></main></body></html>`;
  await writeFile(
    join(project.path, "index.html"),
    indented
      ? composition
          .replace(/<(video|audio|div) /g, "\n    <$1 ")
          .replace("</main>", "\n  </main>")
      : composition,
  );

  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  const edit = async (commands: CommandInput[], label = "Timing test") => {
    const view = await read();
    const response = await request.post(
      `/api/cutroom/projects/${project.id}/commands`,
      {
        data: {
          composition: "index.html",
          expectedRevision: view.revision,
          label,
          commands,
        },
      },
    );
    expect(response.ok(), await response.text()).toBe(true);
  };
  if (scripts) {
    const path = join(project.path, "index.html");
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace("</body>", scripts + "</body>"),
    );
  }
  // Establish the editor's managed track stylesheet before measuring timing-only changes.
  await edit([{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]);
  await edit([{ type: "move", clipIds: ["title"], by: -1, mode: "overwrite" }]);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  if (!scripts) await waitForPreview(page, { timing: true });
  return { project, read, edit };
}

test("a running mixer takes the first clip before native playback starts", async ({
  page,
  request,
}) => {
  await fixture(request, page);
  const voice = page.frameLocator("iframe[data-live]").locator("#a1");
  await voice.evaluate((audio) => {
    const create = AudioContext.prototype.createMediaElementSource;
    AudioContext.prototype.createMediaElementSource = function (element) {
      const source = create.call(this, element);
      if (element === audio) {
        audio.dataset.captured = element.paused ? "before-play" : "after-play";
        AudioContext.prototype.createMediaElementSource = create;
      }
      return source;
    };
  });
  await page.keyboard.press("Space");
  await expect(voice).toHaveJSProperty("paused", false);
  await expect(voice).toHaveAttribute("data-captured", "before-play");
});

test.describe("WebKit audio selection", () => {
  test.use({ userAgent: "Mozilla/5.0 AppleWebKit/605.1.15 Safari/605.1.15" });

  test("canceling Play before the next task skips the whole-file audio request", async ({
    page,
    request,
  }) => {
    await fixture(request, page);
    const voice = page.frameLocator("iframe[data-live]").locator("#a1");
    await expect(voice).toHaveJSProperty("readyState", 4);
    const reads = await voice.evaluate(async (audio: HTMLAudioElement) => {
      const browser: Window & {
        __player?: { play(): void; pause(): void };
      } = window;
      const { __player, fetch } = browser;
      if (!__player) throw new Error("The playback runtime is missing.");
      let count = 0;
      browser.fetch = (...args) => {
        if (args[0] === audio.currentSrc) count++;
        return fetch(...args);
      };
      try {
        __player.play();
        __player.pause();
        await new Promise(requestAnimationFrame);
        const canceled = count;
        __player.play();
        await new Promise(requestAnimationFrame);
        return { canceled, resumed: count };
      } finally {
        browser.fetch = fetch;
        __player.pause();
      }
    });
    expect(reads).toEqual({ canceled: 0, resumed: 1 });
  });
});

test("later sound plays after switching live camera angles on the footage pipeline", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page, "", "", {
    pipeline: true,
  });
  await copyFile(
    join(project.path, "talk.mp4"),
    join(project.path, "screen.mp4"),
  );
  const screen = (id: string, at: number, duration: number): CommandInput => ({
    type: "insert",
    track: 3,
    at,
    clip: { kind: "video", src: "screen.mp4", duration, id, muted: true },
  });
  await edit([
    { type: "remove", clipIds: ["title"], ripple: false },
    screen("first", 0, 76),
    screen("second", 76, 224),
    { type: "link", clipIds: ["v1", "a1", "first"] },
    { type: "link", clipIds: ["v2", "a2", "second"] },
    { type: "setSource", src: "talk.mp4", role: "camera" },
    { type: "setSource", src: "screen.mp4", role: "screen" },
    { type: "setScene", from: 0, to: 76, scene: "camera" },
    { type: "setScene", from: 76, to: 300, scene: "screen" },
    {
      type: "insert",
      track: 1,
      at: 360,
      clip: { kind: "audio", src: "talk.mp4", duration: 90, id: "later" },
    },
  ]);
  await page.reload();
  await waitForPreview(page, { timing: true });
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const original = await live(page);
  const revision = await token(page);
  const picture = page.frameLocator("iframe[data-live]");
  const played = (id: string) =>
    picture
      .locator(id)
      .evaluate((audio: HTMLAudioElement) => audio.played.length);
  await page.keyboard.press("Space");
  await expect.poll(() => played("#a1")).toBeGreaterThan(0);
  await page.keyboard.press("2");
  await waitForPreview(page, { after: revision });
  await expect
    .poll(() => played("#later"), { timeout: 20_000 })
    .toBeGreaterThan(0);
  expect(await live(page)).toBe(original);
});

test("a synced scene updates in place while paused and while playing without reloading the preview", async ({
  page,
  request,
}) => {
  await page
    .context()
    .addInitScript(() =>
      localStorage.setItem("cutroom.footagePipeline", "false"),
    );
  const { project, edit } = await fixture(request, page);
  await copyFile(
    join(project.path, "talk.mp4"),
    join(project.path, "screen.mp4"),
  );
  await edit([
    {
      type: "insert",
      track: 3,
      at: 0,
      clip: { kind: "video", src: "screen.mp4", duration: 76, id: "screen" },
    },
    { type: "link", clipIds: ["v1", "a1", "screen"] },
    { type: "setSource", src: "talk.mp4", role: "camera" },
    { type: "setSource", src: "screen.mp4", role: "screen" },
  ]);
  await page.reload();
  await waitForPreview(page, { timing: true });
  const before = await live(page);
  const after = await token(page);
  await page.keyboard.press("5");
  await waitForPreview(page, { after });
  expect(await live(page)).toBe(before);
  const layout = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("[data-cutroom-video-hold]")
      .evaluateAll((videos) =>
        videos.map((video) => {
          const { translate, scale, clipPath } = getComputedStyle(video);
          return { translate, scale, clipPath };
        }),
      );
  const switched = await layout();
  expect(switched).toHaveLength(2);
  expect(switched.every(({ translate }) => translate !== "none")).toBe(true);
  await page.reload();
  await waitForPreview(page, { timing: true });
  expect(await layout()).toEqual(switched);
  const playing = await live(page);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  const outgoing = new URL(playing!, page.url()).href;
  let reopened = 0;
  page.on("request", (request) => {
    if (request.url() === outgoing) reopened++;
  });
  const revision = await token(page);
  await page.keyboard.press("7");
  await waitForPreview(page, { after: revision });
  await expect(page.locator(".edit-picture iframe")).toHaveCount(1);
  expect(reopened).toBe(0);
  await expect(
    page
      .frameLocator("iframe[data-live]")
      .locator('video[data-cutroom-scene="half"]')
      .first(),
  ).toBeAttached();
  expect(await live(page)).toBe(playing);
  await expect(play).toHaveAttribute("aria-pressed", "true");
});

test("an edit after the playhead leaves or comes back to a scene keeps the page, and matches a fresh one", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { project, edit } = await fixture(request, page);
  await mkdir(join(project.path, "compositions"), { recursive: true });
  await writeFile(
    join(project.path, "compositions", "card.html"),
    `<template><div data-composition-id="card" data-width="640" data-height="360" data-duration="3"><style>@keyframes slide{from{translate:200px 0}}#card-words{color:#fff;animation:slide 2s both}</style><p id="card-words">Card</p><video id="card-video" class="clip" src="../talk.mp4" muted data-start="0" data-duration="3" data-track-index="0" style="position:absolute;right:0;bottom:0;width:200px"></video></div></template>`,
  );
  await replaceIndex(
    project.path,
    (await readFile(join(project.path, "index.html"), "utf8")).replace(
      "</main>",
      `<div id="card" class="clip" data-composition-id="card" data-composition-src="compositions/card.html" data-start="0" data-duration="3" data-track-index="5" data-width="640" data-height="360"></div>\n<div id="late" class="clip" data-start="6" data-duration="2" data-track-index="6" style="position:absolute;left:40px;top:40px;width:80px;height:80px;background:#a33"></div>\n</main>`,
    ),
  );
  // The first edit writes the new tracks' stacking, which needs a fresh page.
  await edit([{ type: "move", clipIds: ["late"], by: 1, mode: "overwrite" }]);
  await page.reload();
  await waitForPreview(page, { timing: true });
  const original = await live(page);
  const preview = page.frameLocator("iframe[data-live]");
  const words = preview.locator("#card-words");
  const late = preview.locator("#late");
  const start = async () => Number(await late.getAttribute("data-start"));
  const nudge = async () => {
    await page.keyboard.press("Shift+A");
    await page.locator('[data-clip="late"]').click();
    const from = await start();
    await page.keyboard.press(".");
    await expect.poll(start).toBeCloseTo(from + 1001 / 30000, 5);
    expect(await live(page)).toBe(original);
  };
  const picture = page.locator(".edit-picture");
  // Stopping can seek a video inside the frame it already shows, so count moves from there.
  const playPastCard = async () => {
    await seek(page, 60);
    await expect(words).toHaveText("Card");
    const play = page.getByRole("button", { name: "Play", exact: true });
    await play.click();
    await expect(words).toHaveCount(0);
    await play.click();
    await expect(play).toHaveAttribute("aria-pressed", "false");
    await waitForPreview(page);
    return {
      stopped: await capture(picture),
      priorCorrections: await corrections(page),
    };
  };

  const undone = await playPastCard();
  const saved = await start();
  await nudge();
  await page.keyboard.press("Control+z");
  await expect.poll(start).toBeCloseTo(saved, 5);
  expect(await live(page)).toBe(original);
  await expect(words).toHaveCount(0);
  await page.keyboard.press("Escape");
  await waitForPreview(page);
  expect((await capture(picture)).equals(undone.stopped)).toBe(true);
  await matchesFresh(page, project.id, [200, 15, 45], "undone past a scene", {
    priorCorrections: undone.priorCorrections,
  });

  await nudge();
  const edited = await playPastCard();
  await nudge();
  await page.keyboard.press("Escape");
  await waitForPreview(page);
  expect((await capture(picture)).equals(edited.stopped)).toBe(true);
  await matchesFresh(page, project.id, [200, 15, 45], "edited past a scene", {
    priorCorrections: edited.priorCorrections,
  });
});

/** The preview's structure string as it was built before it walked the page: a copy's markup. */
function copiedStructure(
  root: Element,
  {
    omit,
    grades,
    seeks,
    gradeAttribute,
    maxGain,
  }: Parameters<typeof structureMarkup>[1],
) {
  const inert = document.implementation.createHTMLDocument();
  const copy = inert.importNode(root, true);
  const copies = copy.querySelectorAll("*");
  const clones = new Map<Element, Element>([[root, copy]]);
  for (const [index, element] of root.querySelectorAll("*").entries())
    if (element === omit) copies[index]!.remove();
    else clones.set(element, copies[index]!);
  for (const [element, saved] of grades)
    if (saved === null) clones.get(element)!.removeAttribute(gradeAttribute);
    else clones.get(element)!.setAttribute(gradeAttribute, saved);
  for (const [element, attributes] of seeks)
    for (const [name, { before }] of attributes)
      if (before === null) clones.get(element)!.removeAttribute(name);
      else clones.get(element)!.setAttribute(name, before);
  copy.removeAttribute("data-hf-preview-seek-hold");
  copy.removeAttribute("data-cutroom-media-corrections");
  for (const hold of copy.querySelectorAll(
    "[data-cutroom-video-hold], [data-cutroom-edit-frame], [data-hf-color-grading-canvas]",
  ))
    hold.remove();
  for (const video of copy.querySelectorAll("video")) {
    if (video.hasAttribute("data-hf-seek-video")) {
      const still = video.previousElementSibling;
      if (still?.matches('canvas[data-layout-ignore][aria-hidden="true"]'))
        still.remove();
    }
    video.removeAttribute("data-cutroom-held");
    video.removeAttribute("data-cutroom-flow");
    video.removeAttribute("data-cutroom-sd");
  }
  for (const media of copy.querySelectorAll("video, audio")) {
    media.setAttribute("preload", "none");
    const src = media.getAttribute("src");
    if (src) media.setAttribute("src", new URL(src, document.baseURI).href);
  }
  for (const group of copy.querySelectorAll(
    "hf-audio-group[id]:is([data-cutroom-track], :not([data-automation]))",
  )) {
    const level = Number(group.getAttribute("data-volume") ?? 1);
    if (
      group.hasAttribute("data-cutroom-track") ||
      (level >= 0 && level <= maxGain)
    )
      group.removeAttribute("data-volume");
  }
  for (const element of [copy, ...copies]) {
    if (!copy.contains(element)) continue;
    const attributes = [...element.attributes].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const { name } of attributes) element.removeAttribute(name);
    for (const { name, value } of attributes) element.setAttribute(name, value);
  }
  return copy.outerHTML;
}

/** Markup each of the structure string's rules and escapes meets. */
const structureEdges = `<div id="edges" data-z="2" data-a='a & "b" <c> \u00a0d'>text & <b>bold</b> < > \u00a0 end<!-- note --><br><img alt="x"><input value="v"><svg viewBox="0 0 10 10" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#lg"></use><linearGradient id="lg"></linearGradient></svg><template><span data-z="1" data-a="2">in &amp; out</span><video data-cutroom-held=""></video><template><i data-b="1" data-a="2"></i></template></template><style>a > b & c {}</style><script type="text/plain">if (a < b && c > d) {}</script><textarea>x < y</textarea><canvas data-layout-ignore aria-hidden="true">Keep</canvas><canvas data-layout-ignore aria-hidden="true">Transient</canvas><video data-hf-seek-video></video><noscript><b>no & script</b></noscript><hf-audio-group id="fader" data-volume="0.5"></hf-audio-group><hf-audio-group id="automated" data-automation="[]" data-volume="0.5"></hf-audio-group><hf-audio-group id="loud" data-volume="40"></hf-audio-group><hf-audio-group id="track" data-cutroom-track="1" data-volume="9"></hf-audio-group><video id="held" data-cutroom-held="" data-cutroom-flow="" data-cutroom-sd="" preload="auto"></video><audio id="quiet"></audio><div data-cutroom-edit-frame=""><span>gone</span></div><canvas data-hf-color-grading-canvas="true" id="__hf_color_grading_held"></canvas><div id="omitted"><span>gone too</span></div></div>`;

async function seek(page: Page, frame: number) {
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page
    .getByLabel("Go to time")
    .pressSequentially(
      `${String(Math.floor(frame / 30)).padStart(2, "0")}${String(frame % 30).padStart(2, "0")}`,
    );
  await page.keyboard.press("Enter");
  await page.evaluate(async () => {
    const frame =
      document.querySelector<HTMLIFrameElement>("iframe[data-live]")!;
    const id = crypto.randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        removeEventListener("message", receive);
        reject(Error("paint timeout"));
      }, 10000);
      const receive = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow || event.data?.id !== id)
          return;
        clearTimeout(timer);
        removeEventListener("message", receive);
        event.data.error ? reject(Error(event.data.error)) : resolve();
      };
      addEventListener("message", receive);
      frame.contentWindow!.postMessage(
        { source: "cutroom-viewer", id, action: "paint" },
        "*",
      );
    });
  });
}

test("the first razor on footage in a new project and its undo keep the preview open", async ({
  page,
  baseURL,
}) => {
  const project = await createEmptyProject(page, baseURL, {
    name: "Interview & notes",
    width: 640,
    height: 360,
  });
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30:d=3",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    join(project.path, "take.mp4"),
  ]);
  const path = join(project.path, "index.html");
  const source = (await readFile(path, "utf8"))
    .replace('data-duration="0"', 'data-duration="3"')
    .replace(
      "</main>",
      `<video id="take" class="clip" src="take.mp4" muted data-track-index="2" data-start="0" data-duration="3" style="position:absolute;inset:0"></video>
</main>`,
    );
  await replaceIndex(project.path, source);
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await seek(page, 30);
  const original = await live(page);
  const picture = page.frameLocator("iframe[data-live]");
  const take = picture.locator("#take");
  expect(await readFile(path, "utf8")).toBe(source);
  const before = await capture(page.locator(".edit-picture"));
  let previous = await token(page);
  await page.keyboard.press("e");
  await waitForPreview(page, { after: previous });
  await expect(take).toHaveAttribute("data-duration", "1");
  await expect(take).toHaveCSS("z-index", "2");
  expect(await live(page)).toBe(original);
  previous = await token(page);
  await page.keyboard.press("Control+z");
  await waitForPreview(page, { after: previous });
  expect(await live(page)).toBe(original);
  await expect(take).toHaveAttribute("data-duration", "3");
  expect(await capture(page.locator(".edit-picture"))).toEqual(before);
  expect(await readFile(path, "utf8")).toBe(source);

  // On an authored page the last picture can sit on top even on a lower track.
  previous = await token(page);
  await replaceIndex(
    project.path,
    source.replace(
      "</main>",
      '<div id="card" data-track-index="0" data-start="0" data-duration="3" style="position:absolute;inset:0;background:red"></div></main>',
    ),
  );
  await waitForPreview(page, { after: previous });
  await expect(take).toHaveCSS("z-index", "auto");
  await expect(picture.locator("#card")).toHaveCSS("z-index", "auto");
});

test("the first seek after Undo reaches footage beyond the previous end", async ({
  page,
  request,
}) => {
  const { edit } = await fixture(request, page);
  const original = await live(page);
  const before = await token(page);
  await edit(
    [{ type: "removeRange", from: 120, to: 300, ripple: true }],
    "Shorten",
  );
  await waitForPreview(page, { after: before, timing: true });
  await expect
    .poll(() => readRow(page, "Project", /^Undo/))
    .toMatchObject({
      label: "Undo Shorten",
    });
  const picture = page.locator("iframe[data-live]").contentFrame();
  await page.keyboard.press("Space");
  await expect
    .poll(() =>
      picture
        .locator("#v1")
        .evaluate((video: HTMLVideoElement) => video.currentTime),
    )
    .toBeGreaterThan(0.1);
  await page.keyboard.press("k");
  await waitForPreview(page);

  const short = await token(page);
  await page.keyboard.press("Control+z");
  await waitForPreview(page, { after: short, timing: true });
  await seek(page, 230);
  const target = (230 * 1001) / 30000;
  const time = await picture
    .locator("#v2")
    .evaluate((video: HTMLVideoElement) => video.currentTime);
  expect(Math.abs(time - target)).toBeLessThan(1001 / 30000);
  expect(await live(page)).toBe(original);
});

test("paused timing keeps the document and matches fresh pictures at NTSC cuts, linked source-in/rate, titles, undo and redo", async ({
  page,
  request,
}, info) => {
  test.setTimeout(120000);
  const { project, edit, read } = await fixture(request, page);
  const original = await live(page);
  let previous = await token(page);
  await edit(
    [
      { type: "setTiming", clipId: "v1", mediaStart: 1, playbackRate: 1.5 },
      // The speed edit ripples v2 to frame 51. Leave a one-frame gap before it.
      { type: "trim", clipId: "v1", edge: "end", to: 50, ripple: false },
      { type: "move", clipIds: ["title"], by: 1, mode: "overwrite" },
    ],
    "Retime v1",
  );
  await waitForPreview(page, { after: previous });
  // The edit was saved outside this page, so Undo waits until the page shows it.
  await expect
    .poll(() => readRow(page, "Project", /^Undo/))
    .toMatchObject({ label: "Undo Retime v1" });
  const picture = page.locator("iframe[data-live]").contentFrame();
  await expect(picture.locator("#v1")).toHaveAttribute("data-media-start", "1");
  await waitForPreview(page);
  expect(await live(page)).toBe(original);
  const clips = (await read()).timeline.clips;
  expect(clips.find((c) => c.id === "a1")?.mediaStart).toBe(1);
  expect(clips.find((c) => c.id === "a1")?.playbackRate).toBe(1.5);
  expect(clips.find((c) => c.id === "v1")?.duration).toBe(50);
  expect(clips.find((c) => c.id === "a1")?.duration).toBe(50);
  expect(clips.find((c) => c.id === "v2")?.start).toBe(51);
  expect(clips.find((c) => c.id === "a2")?.start).toBe(51);
  const control = await page.context().newPage();
  try {
    // The patched page never reloads. Every control picture starts in another fresh document.
    for (const step of ["Control+z", "Control+Shift+z"]) {
      previous = await token(page);
      await page.getByRole("button", { name: /^Current time/ }).focus();
      await page.keyboard.press(step);
      await waitForPreview(page, { after: previous });
      await expect(picture.locator("#v1")).toHaveAttribute(
        "data-media-start",
        step === "Control+z" ? "0" : "1",
      );
      await waitForPreview(page);
      expect(await live(page)).toBe(original);
      await control.goto(`/#project/${project.id}`);
      await waitForPreview(control);
      await seek(page, 0);
      await seek(control, 0);
      const patched = await capture(page.locator(".edit-picture"));
      const fresh = await capture(control.locator(".edit-picture"));
      await info.attach("history live.png", {
        body: patched,
        contentType: "image/png",
      });
      await info.attach("history fresh.png", {
        body: fresh,
        contentType: "image/png",
      });
      expect(patched.equals(fresh), step).toBe(true);
      expect(await corrections(page), step).toBe(0);
      // The reference is a fresh render, not a second editor applying the next history step.
      await control.goto("about:blank");
    }
    for (const frame of [0, 30, 31, 49, 50, 51, 52]) {
      await seek(page, frame);
      const patched = await capture(page.locator(".edit-picture"));
      await control.goto(`/#project/${project.id}`);
      await waitForPreview(control);
      await seek(control, frame);
      const fresh = await capture(control.locator(".edit-picture"));
      expect(patched.equals(fresh), `frame ${frame}`).toBe(true);
      expect(await corrections(page), `frame ${frame}`).toBe(0);
      expect(await live(page)).toBe(original);
      if (frame === 51)
        await info.attach("NTSC cut.png", {
          body: fresh,
          contentType: "image/png",
        });
      await control.goto("about:blank");
    }
  } finally {
    await control.close();
  }
});

/** How many videos the bridge had to move itself because the runtime left them elsewhere. */
const corrections = async (page: Page) =>
  Number(
    await page
      .locator("iframe[data-live]")
      .contentFrame()
      .locator("html")
      .getAttribute("data-cutroom-media-corrections"),
  );

/**
 * Each frame of the edited tab must equal the same frame of a freshly loaded document. Unless
 * a test makes a seek land late, neither tab's bridge may have moved a video: a wrong target
 * would otherwise pass here, since both tabs run the same bridge.
 */
async function matchesFresh(
  page: Page,
  projectId: string,
  frames: number[],
  label: string,
  { lateSeeks = false, priorCorrections = 0 } = {},
) {
  const control = await page.context().newPage();
  try {
    await control.goto(`/#project/${projectId}`);
    await waitForPreview(control);
    for (const frame of frames) {
      await seek(page, frame);
      await seek(control, frame);
      const patched = await capture(page.locator(".edit-picture"));
      const fresh = await capture(control.locator(".edit-picture"));
      if (!patched.equals(fresh)) {
        // Record what each preview held, so a rare mismatch on CI can be explained.
        const state = (tab: Page) =>
          tab
            .locator("iframe[data-live]")
            .contentFrame()
            .locator("main")
            .evaluate(() => ({
              time: (
                window as unknown as { __player?: { getTime(): number } }
              ).__player?.getTime(),
              videos: [...document.querySelectorAll("video")].map((video) => ({
                id: video.id,
                currentTime: video.currentTime,
                readyState: video.readyState,
                seeking: video.seeking,
                visibility: getComputedStyle(video).visibility,
                held: video.hasAttribute("data-cutroom-held"),
                style: video.getAttribute("style"),
              })),
              holds: [
                ...document.querySelectorAll(
                  "[data-cutroom-video-hold], [data-cutroom-edit-frame]",
                ),
              ].map((hold) => ({
                kind: hold.hasAttribute("data-cutroom-video-hold")
                  ? "hold"
                  : "edit frame",
                display: getComputedStyle(hold).display,
                visibility: getComputedStyle(hold).visibility,
              })),
            }));
        const name = `${label} frame ${frame}`.replace(/\W+/g, "-");
        await test.info().attach(`${name} patched.png`, {
          body: patched,
          contentType: "image/png",
        });
        await test.info().attach(`${name} fresh.png`, {
          body: fresh,
          contentType: "image/png",
        });
        console.log(
          "PICTURE MISMATCH",
          name,
          JSON.stringify({
            patched: await state(page),
            fresh: await state(control),
          }),
        );
      }
      expect(patched.equals(fresh), `${label}, frame ${frame}`).toBe(true);
      if (!lateSeeks)
        expect(await corrections(page), label).toBe(priorCorrections);
      expect(await corrections(control), label).toBe(0);
    }
  } finally {
    await control.close();
  }
}

test("moving the pointer over a clip without inline styles keeps the next edit in the same document", async ({
  page,
  request,
}) => {
  const { edit } = await fixture(
    request,
    page,
    "",
    "#title{pointer-events:none}",
    {
      title: '<span>Chapter</span> <span style="color: red">one</span>',
    },
  );
  await seek(page, 45);
  const title = page.frameLocator("iframe[data-live]").locator("#title");
  const original = await title.evaluate(() => performance.timeOrigin);
  const words = title.locator("span");
  const styles = () =>
    words.evaluateAll((words) =>
      words.map((word) => word.getAttribute("style")),
    );
  const expected = [null, "color: red"];
  expect(await styles()).toEqual(expected);
  const { x, y, width, height } = (await words.first().boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await expect(page.locator(".edit-select-hover")).toHaveAttribute(
    "data-outlined",
    "title",
  );
  const previous = await token(page);
  await edit([{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]);
  await waitForPreview(page, { after: previous });
  expect(await title.evaluate(() => performance.timeOrigin)).toBe(original);
  expect(await styles()).toEqual(expected);
});

test("a timing edit after the playhead crosses a cut keeps the document", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page);
  // The runtime swaps the visible clips once the new one has decoded, after the seek returns.
  await seek(page, 100);
  const original = await live(page);
  const previous = await token(page);
  await edit([{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).toBe(original);
  await matchesFresh(page, project.id, [31, 40, 100], "after a seek");
});

test("a timing edit after Play held the old picture over a slow seek keeps the document", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    const time = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      "currentTime",
    )!;
    Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
      ...time,
      set(value: number) {
        const land = () => time.set!.call(this, value);
        if (Reflect.get(window, "slowSeeks")) setTimeout(land, 300);
        else land();
      },
    });
  });
  const { edit } = await fixture(request, page);
  const original = await live(page);
  const preview = page.locator("iframe[data-live]").contentFrame();
  const holds = () =>
    preview
      .locator("head > style")
      .evaluateAll(
        (styles) =>
          styles.filter(({ textContent }) =>
            textContent.includes("hf-seek-hold"),
          ).length,
      );
  const slow = (on: boolean) =>
    preview
      .locator("html")
      .evaluate((_, on) => Reflect.set(window, "slowSeeks", on), on);
  expect(await holds()).toBe(0);
  await slow(true);
  const play = page.locator('.shell-transport [aria-label="Play"]');
  for (let frame = 40; (await holds()) === 0; frame += 5) {
    await seek(page, frame);
    await play.click();
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(600);
    await play.click();
    await expect(play).toHaveAttribute("aria-pressed", "false");
  }
  await slow(false);
  await waitForPreview(page, { timing: true });
  const previous = await token(page);
  await edit([{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).toBe(original);
});

test("a timing edit after the playhead first reaches a graded clip keeps the document", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page);
  const path = join(project.path, "index.html");
  const ungraded = await token(page);
  await replaceIndex(
    project.path,
    (await readFile(path, "utf8")).replace(
      'id="v2"',
      `id="v2" data-color-grading='{"adjust":{"exposure":1}}'`,
    ),
  );
  await waitForPreview(page, { after: ungraded });
  await page.reload();
  await waitForPreview(page, { timing: true });
  const original = await live(page);
  const hidden = page
    .locator("iframe[data-live]")
    .contentFrame()
    .locator("#v2[data-hf-color-grading-source-hidden]");
  await expect(hidden).toHaveCount(0);
  await seek(page, 100);
  await expect(hidden).toHaveCount(1);
  await waitForPreview(page);
  // A slow grade can finish drawing after the seek settles.
  await hidden.evaluate((video) => {
    const canvas = document.querySelector<HTMLCanvasElement>(
      `#${video.id} ~ [data-hf-color-grading-canvas]`,
    );
    if (!canvas) throw new Error("Missing grading canvas");
    canvas.style.setProperty("outline-offset", "1px");
  });
  const previous = await token(page);
  await edit([{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).toBe(original);
});

test("a video whose seek lands late as it comes back into view is not confirmed at its old frame", async ({
  page,
  request,
}) => {
  const { project } = await fixture(request, page);
  await seek(page, 100);
  // v1 is hidden here and still at its first frame. Make every seek the runtime gives it
  // land 1.5 s late, as a slow or reloaded video's can.
  await page
    .locator("iframe[data-live]")
    .contentFrame()
    .locator("#v1")
    .evaluate((video: HTMLVideoElement) => {
      const time = Object.getOwnPropertyDescriptor(
        HTMLMediaElement.prototype,
        "currentTime",
      )!;
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => time.get!.call(video),
        set: (value: number) => {
          setTimeout(() => time.set!.call(video, value), 1500);
        },
      });
    });
  await matchesFresh(page, project.id, [31], "late seek", { lateSeeks: true });
  expect(await corrections(page)).toBeGreaterThan(0);
});

// Authored values Cutroom never writes, but an agent or another editor can. The runtime, and
// so export, reads them its own way; the bridge must agree and leave the video where it is.
for (const [name, attribute] of [
  ["a rate above the runtime's limit", 'data-playback-rate="12"'],
  ["a start with a unit", 'data-playback-start="0.5s"'],
  ["a negative start", 'data-playback-start="-1"'],
] as const)
  test(`a video with ${name} is drawn where the runtime alone draws it`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90000);
    const { project } = await fixture(request, page);
    const path = join(project.path, "index.html");
    const previous = await token(page);
    await replaceIndex(
      project.path,
      (await readFile(path, "utf8")).replace('id="v2"', `id="v2" ${attribute}`),
    );
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    await seek(page, 80);
    // The runtime alone: the same document, with its bridge unable to compute a target.
    const control = await page.context().newPage();
    try {
      await control.goto(`/#project/${project.id}`);
      await waitForPreview(control);
      await control
        .locator("iframe[data-live]")
        .contentFrame()
        .locator("html")
        .evaluate(() => {
          const hf = (window as unknown as { __hf: Record<string, unknown> })
            .__hf;
          delete hf.clipWindow;
        });
      await seek(control, 80);
      expect(
        (await page.locator(".edit-picture").screenshot()).equals(
          await control.locator(".edit-picture").screenshot(),
        ),
      ).toBe(true);
      expect(await corrections(page)).toBe(0);
    } finally {
      await control.close();
    }
  });

test("a video still off after one correction is accepted instead of waiting out the frame deadline", async ({
  page,
  request,
}) => {
  await fixture(request, page);
  await seek(page, 100);
  // A video the server placed rests on export's picture whatever the runtime says. One it
  // did not place follows the runtime's clip window. Every read of that window moves its
  // target, so no seek can ever match it.
  await page
    .locator("iframe[data-live]")
    .contentFrame()
    .locator("html")
    .evaluate(() => {
      for (const video of document.querySelectorAll("video"))
        video.setAttribute("data-hf-render-id", "unplaced");
      const hf = (
        window as unknown as {
          __hf: {
            clipWindow: (
              element: Element,
            ) => { start: number; end: number } | null;
          };
        }
      ).__hf;
      const original = hf.clipWindow.bind(hf);
      let shift = 0;
      hf.clipWindow = (element) => {
        const window = original(element);
        shift += 0.25;
        return window && { start: window.start - shift, end: Infinity };
      };
    });
  const started = Date.now();
  await seek(page, 31);
  expect(Date.now() - started).toBeLessThan(5000);
  // Once per video per picture: this seek refreshes the picture at most twice.
  expect(await corrections(page)).toBeGreaterThan(0);
  expect(await corrections(page)).toBeLessThanOrEqual(2);
});

/** The timeline meters' lit share, per bar, after playing from `frame` for a moment. */
async function meters(page: Page, frame: number) {
  await seek(page, frame);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(800);
  const levels = await page
    .locator(".tl-meter-level")
    .evaluateAll((bars) =>
      bars.map(
        (bar) =>
          100 -
          Number.parseFloat(
            /inset\(([\d.]+)%/.exec(getComputedStyle(bar).clipPath)?.[1] ??
              "100",
          ),
      ),
    );
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  return levels;
}

/** The clip parent's nodes, whitespace included, with adjacent text merged as a parser would. */
const clipNodes = (page: Page) =>
  page
    .locator("iframe[data-live]")
    .contentFrame()
    .locator("main")
    .evaluate((main) =>
      [...main.childNodes]
        .filter(
          (node) =>
            !(
              node instanceof Element &&
              node.matches(
                "[data-cutroom-video-hold], [data-cutroom-edit-frame]",
              )
            ),
        )
        .map((node) =>
          node instanceof Text ? node.data : `<${(node as Element).id}>`,
        )
        .reduce<string[]>((nodes, node) => {
          const last = nodes.at(-1);
          if (
            !node.startsWith("<") &&
            last !== undefined &&
            !last.startsWith("<")
          )
            nodes[nodes.length - 1] = last + node;
          else nodes.push(node);
          return nodes;
        }, []),
    );

for (const when of ["while its timing is read", "as the page takes it"]) {
  test(`stepping the playhead after an edit, ${when}, keeps the document and shows the new frame`, async ({
    page,
    request,
  }) => {
    await page.addInitScript(() => {
      if (window === window.top)
        addEventListener("message", ({ data }) => {
          if (data === "timing started")
            document.body.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "ArrowRight",
                code: "ArrowRight",
                bubbles: true,
              }),
            );
        });
      else
        addEventListener("message", ({ data }) => {
          if (data?.action === "timing" && Reflect.get(window, "stepOnTiming"))
            parent.postMessage("timing started", "*");
        });
    });
    const { project, edit } = await fixture(request, page);
    await seek(page, 40);
    const original = await live(page);
    const previous = await token(page);
    const picture = page.locator("iframe[data-live]").contentFrame();
    const reading = Promise.withResolvers<void>();
    const stepped = Promise.withResolvers<void>();
    const early = when === "while its timing is read";
    if (early)
      await page.route(
        /\/isolated-preview\?[^#]*\bcutroom-timing=1\b/,
        async (route) => {
          const response = await route.fetch();
          reading.resolve();
          await stepped.promise;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
    else
      await picture
        .locator("html")
        .evaluate(() => Reflect.set(window, "stepOnTiming", true));
    await edit([{ type: "remove", clipIds: ["v1"], ripple: true }]);
    if (early) {
      await reading.promise;
      await page.keyboard.press("ArrowRight");
      stepped.resolve();
    }
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    await expect(
      page.getByRole("button", { name: /^Current time/ }),
    ).toHaveText(/01:11$/);
    expect(await live(page)).toBe(original);
    await expect(picture.locator("#v1, #a1")).toHaveCount(0);
    expect(
      await picture
        .locator("main")
        .evaluate(() =>
          (
            window as unknown as { __player: { getTime(): number } }
          ).__player.getTime(),
        ),
    ).toBeCloseTo((41 * 1001) / 30000, 3);
    await matchesFresh(page, project.id, [41, 100], "after a step");
  });
}

test("Space pressed just after a razor or a ripple delete plays the edited cut in the same document, picture moving with the clock", async ({
  page,
  request,
}) => {
  test.setTimeout(240000);
  await fixture(request, page);
  const original = await live(page);
  let loads = 0;
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) loads++;
  });
  const clock = page.getByRole("button", { name: /^Current time/ });
  const preview = page.locator("iframe[data-live]").contentFrame();
  for (const [kind, at] of [
    ["razor", 150],
    ["ripple delete", 30],
  ] as const)
    for (const delay of [0, 200, 400]) {
      const label = `${kind}, Space ${delay} ms later`;
      await seek(page, at);
      await waitForPreview(page);
      if (kind === "ripple delete")
        await page.locator('.tl-lanes [data-clip="v1"]').click();
      // When the playhead's clock first moves, and the first video to move in the preview.
      await clock.evaluate((element) => {
        const shown = element.textContent;
        Reflect.set(window, "clockMoved", null);
        const tick = () => {
          if (element.textContent === shown) return requestAnimationFrame(tick);
          Reflect.set(
            window,
            "clockMoved",
            performance.timeOrigin + performance.now(),
          );
        };
        requestAnimationFrame(tick);
      });
      await preview.locator("main").evaluate(() => {
        const last = new Map<string, number>();
        Reflect.set(window, "pictureMoved", null);
        const tick = () => {
          for (const video of document.querySelectorAll("video")) {
            const before = last.get(video.id);
            last.set(video.id, video.currentTime);
            if (
              video.paused ||
              before === undefined ||
              video.currentTime <= before
            )
              continue;
            return Reflect.set(window, "pictureMoved", {
              at: performance.timeOrigin + performance.now(),
              id: video.id,
              time: video.currentTime,
            });
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await page.keyboard.press(kind === "razor" ? "e" : "Delete");
      if (delay) await page.waitForTimeout(delay);
      await page.keyboard.press("Space");
      await expect
        .poll(
          () =>
            preview
              .locator("main")
              .evaluate(() => Reflect.get(window, "pictureMoved")),
          {
            message: label,
            timeout: 3000,
          },
        )
        .not.toBeNull();
      await page.waitForTimeout(300);
      await page.keyboard.press("Space");
      await waitForPreview(page);
      expect(loads, label).toBe(0);
      expect(await live(page), label).toBe(original);
      const moved = (await preview
        .locator("main")
        .evaluate(() => Reflect.get(window, "pictureMoved"))) as {
        at: number;
        id: string;
        time: number;
      };
      const clockMoved = (await clock.evaluate(() =>
        Reflect.get(window, "clockMoved"),
      )) as number;
      // The razor's new piece plays, not v2 from before the edit; the ripple brings v2 under the
      // playhead, 2.54 s into the file instead of v1's 1 s.
      if (kind === "razor") expect(moved.id, label).toMatch(/^v2-/);
      else {
        expect(moved.id, label).toBe("v2");
        expect(moved.time, label).toBeGreaterThan(3);
      }
      // The clock's text changes a frame after the picture starts, so only a late picture counts.
      expect(moved.at - clockMoved, label).toBeLessThan(100);
      const previous = await token(page);
      await clock.focus();
      await page.keyboard.press("Control+z");
      await waitForPreview(page, { after: previous });
      expect(loads, `undo ${label}`).toBe(0);
    }
});

test("a clip the preview marks to load ahead between edits does not reload it", async ({
  page,
  request,
}) => {
  await fixture(request, page);
  const original = await live(page);
  await seek(page, 150);
  await waitForPreview(page);
  await page
    .locator("iframe[data-live]")
    .contentFrame()
    .locator("#title")
    .evaluate((title) => title.toggleAttribute("data-hf-upcoming"));
  const previous = await token(page);
  await page.keyboard.press("e");
  await waitForPreview(page, { after: previous });
  expect(await live(page)).toBe(original);
});

test("an edit whose picture is still loading when Play stops waiting keeps the page, and so does its Undo", async ({
  page,
  request,
}) => {
  await fixture(request, page);
  const original = await live(page);
  let loads = 0;
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) loads++;
  });
  await seek(page, 150);
  await waitForPreview(page);
  let slow = true;
  await page.route("**/preview/talk.mp4*", async (route) => {
    if (slow) await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  const play = page.getByRole("button", { name: "Play", exact: true });
  const clock = page.getByRole("button", { name: /^Current time/ });
  const at = await clock.textContent();
  await page.keyboard.press("e");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(clock).not.toHaveText(at!);
  await waitForPreview(page);
  slow = false;
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await waitForPreview(page);
  const previous = await token(page);
  await page.keyboard.press("Control+z");
  await waitForPreview(page, { after: previous });
  expect(await live(page)).toBe(original);
  expect(loads).toBe(0);
});

test("the preview's structure check reads the live page exactly as a sorted copy's markup", async ({
  page,
  request,
}) => {
  test.setTimeout(180000);
  for (const options of [{}, { indented: true }, { pipeline: true }]) {
    await fixture(request, page, "", "", options);
    const frame = await (await page
      .locator("iframe[data-live]")
      .elementHandle())!.contentFrame();
    // The fixture as the runtime left it, plus every rule's case, with a draft grade, a cleared
    // grade and seek writes on its clips.
    const [walked, copied, refused] = await frame!.evaluate<
      [string, string, string[]]
    >(`(() => {
      const structureMarkup = ${structureMarkup.toString()};
      const copiedStructure = ${copiedStructure.toString()};
      document.querySelector("main").insertAdjacentHTML("beforeend", ${JSON.stringify(structureEdges)});
      // Only XML documents make CDATA sections; a script can move one into the page.
      const xml = new DOMParser().parseFromString("<x><![CDATA[a < b & c]]></x>", "application/xml");
      document.getElementById("edges").append(document.importNode(xml.documentElement.firstChild, true));
      const clips = [...document.querySelectorAll("[data-hf-cutroom-clip-id]")];
      clips[2].setAttribute("data-added", "1");
      const state = {
        omit: document.getElementById("omitted"),
        grades: new Map([[clips[0], "saved"], [clips[1], null]]),
        seeks: new Map([[clips[2], new Map([["style", { before: "opacity: 0" }], ["data-added", { before: null }]])]]),
        gradeAttribute: "data-color-grading",
        maxGain: 4,
      };
      const result = [structureMarkup(document.documentElement, state), copiedStructure(document.documentElement, state)];
      // Markup the walk does not write as the copy would makes the check throw, so the update reloads.
      const refused = [
        document.createProcessingInstruction("x", "y"),
        document.createElementNS("http://www.w3.org/2000/svg", "s:rect"),
      ].map((node) => {
        document.getElementById("edges").append(node);
        try {
          structureMarkup(document.documentElement, state);
          return "read";
        } catch (error) {
          return error.message;
        } finally {
          node.remove();
        }
      });
      return [...result, refused];
    })()`);
    expect(walked.length, JSON.stringify(options)).toBeGreaterThan(1000);
    expect(walked, JSON.stringify(options)).toBe(copied);
    expect(walked, JSON.stringify(options)).toContain("a &lt; b &amp; c");
    expect(refused, JSON.stringify(options)).toEqual([
      "The live preview holds markup its check cannot read.",
      "The live preview holds markup its check cannot read.",
    ]);
  }
});

test("an edit keeps the page after the runtime moves a clip to its preview copy", async ({
  page,
  request,
}) => {
  const { edit } = await fixture(request, page);
  const original = await live(page);
  const frame = await (await page
    .locator("iframe[data-live]")
    .elementHandle())!.contentFrame();
  await frame!.evaluate(() => {
    const clip = document.querySelector<HTMLVideoElement>("#v2")!;
    const copy = new URL(clip.getAttribute("src")!, document.baseURI);
    copy.searchParams.set("hf-proxy", "h264");
    clip.setAttribute("poster", "data:,");
    clip.setAttribute("data-hf-preview-still", "");
    clip.setAttribute("src", copy.href);
  });
  const before = await token(page);
  await edit([{ type: "setClip", clipId: "title", opacity: 0.5 }]);
  await expect.poll(() => token(page)).not.toBe(before);
  await waitForPreview(page);
  expect(await live(page)).toBe(original);
});

test("an indented source keeps its whitespace exactly through lift, razor and undo in place", async ({
  page,
  request,
}) => {
  test.setTimeout(180000);
  const { project, edit } = await fixture(request, page, "", "", {
    indented: true,
  });
  const original = await live(page);
  const matches = async (label: string, frames: number[]) => {
    await waitForPreview(page);
    expect(await live(page), label).toBe(original);
    await matchesFresh(page, project.id, frames, label);
    const control = await page.context().newPage();
    try {
      await control.goto(`/#project/${project.id}`);
      await waitForPreview(control);
      expect(await clipNodes(page), label).toEqual(await clipNodes(control));
    } finally {
      await control.close();
    }
  };
  const undo = async () => {
    const previous = await token(page);
    await page.getByRole("button", { name: /^Current time/ }).focus();
    await page.keyboard.press("Control+z");
    await waitForPreview(page, { after: previous });
  };
  await seek(page, 40);
  let previous = await token(page);
  await edit([{ type: "remove", clipIds: ["v1"], ripple: false }]);
  await waitForPreview(page, { after: previous });
  await matches("lift", [40, 76]);
  await undo();
  await matches("undo lift", [40, 76]);
  await seek(page, 150);
  previous = await token(page);
  await edit([{ type: "split", at: 150, clipIds: ["v2"] }]);
  await waitForPreview(page, { after: previous });
  await matches("razor", [149, 150]);
  await undo();
  await matches("undo razor", [150]);
});

test("a removed clip whose whitespace is not where the snapshot says reloads instead of guessing", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page, "", "", {
    indented: true,
  });
  await seek(page, 40);
  const original = await live(page);
  // The live comparison leaves out the bridge's own canvases, so only the whitespace check
  // sees one between the removed clip and the whitespace it owns.
  await page
    .locator("iframe[data-live]")
    .contentFrame()
    .locator("#v1")
    .evaluate((video) => {
      const canvas = document.createElement("canvas");
      canvas.setAttribute("data-cutroom-edit-frame", "");
      video.before(canvas);
    });
  const previous = await token(page);
  await edit([{ type: "remove", clipIds: ["v1"], ripple: false }]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).not.toBe(original);
  const control = await page.context().newPage();
  try {
    await control.goto(`/#project/${project.id}`);
    await waitForPreview(control);
    expect(await clipNodes(page)).toEqual(await clipNodes(control));
  } finally {
    await control.close();
  }
});

// Adding a clip back can restyle the clips that stay as well.
test("an undo that starts an animation on another clip reloads and matches a fresh document", async ({
  page,
  request,
}) => {
  test.setTimeout(120000);
  const { project, edit } = await fixture(
    request,
    page,
    "",
    "main:has(#a1) #title{animation:slide 20s linear both}@keyframes slide{to{transform:translateX(400px)}}",
  );
  await seek(page, 40);
  const lifted = await live(page);
  let previous = await token(page);
  await edit([{ type: "remove", clipIds: ["v1"], ripple: false }], "Lift v1");
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).toBe(lifted);
  // The lift was saved outside this page, so Undo waits until the page shows it.
  await expect
    .poll(() => readRow(page, "Project", /^Undo/))
    .toMatchObject({ label: "Undo Lift v1" });
  previous = await token(page);
  await page.getByRole("button", { name: /^Current time/ }).focus();
  await page.keyboard.press("Control+z");
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).not.toBe(lifted);
  await matchesFresh(page, project.id, [40, 60], "undo");
});

async function scriptCut(
  request: APIRequestContext,
  page: Page,
  markup = "",
  quietEdge = false,
) {
  const { project, edit, read } = await fixture(request, page, markup, "", {
    pipeline: true,
    audio: quietEdge
      ? "aevalsrc=if(between(t\\,0.412\\,0.456)\\,0\\,0.2*sin(880*PI*t)):s=48000:d=10"
      : undefined,
  });
  const url = `/api/cutroom/projects/${project.id}/transcripts`;
  const imported = await request.post(`${url}/import`, {
    data: {
      mediaPath: "talk.mp4",
      words: [
        { id: "one", text: "First", start: 0, end: quietEdge ? 0.25 : 0.5 },
        { id: "two", text: "Second", start: 0.5, end: 1 },
      ],
    },
  });
  expect(imported.ok()).toBe(true);
  const play = page.locator('.shell-transport [aria-label="Play"]');
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  await panel.getByRole("button", { name: "First", exact: true }).click();
  await waitForPreview(page, { timing: true });
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const picture = page.locator("iframe[data-live]").contentFrame();
  const cut = panel.getByRole("button", { name: "Cut", exact: true });
  return { picture, cut, play, url, panel, project, edit, read };
}

for (const [next, title] of [
  ["play", "queued Play starts at the saved quiet edge without reloading"],
  ["select", "a later word selection wins while a Script cut is saving"],
  ["external", "a late Script cut reply leaves a newer external edit alone"],
  [
    "undone",
    "a timeline restored after history was read cannot take a Script cut's playhead",
  ],
  [
    "watched",
    "a cut already shown by the watcher follows its saved edge on a fresh read",
  ],
  [
    "failed",
    "history alone cannot move the playhead when reading a Script cut fails",
  ],
] as const)
  test(title, async ({ page, request }) => {
    const { project, edit, panel, picture, cut, play, url } = await scriptCut(
      request,
      page,
      "",
      true,
    );
    const base = `/api/cutroom/projects/${project.id}`;
    await expect
      .poll(async () =>
        (
          await request.get(
            `${base}/media/peaks?path=talk.mp4&level=0&start=0&end=2`,
          )
        ).status(),
      )
      .toBe(200);
    const word = (name: string) =>
      panel.getByRole("button", { name, exact: true });
    await word("Second").click();
    const clock = page.locator(".edit-now");
    await expect(clock).toHaveText("00:00:00:15");
    const original = await live(page);
    const before = await token(page);
    const frame = picture.locator("html");
    await frame.evaluate((root) => {
      let seek = 0;
      window.addEventListener("message", ({ data }) => {
        if (data?.source !== "cutroom-viewer") return;
        if (data.action === "seek") seek = data.time;
        if (data.action === "play")
          root.dataset.playFrom = String(Math.round((seek * 30000) / 1001));
      });
    });
    const hold = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    const watched = next === "external" || next === "watched";
    await page.route(`**${url}/*/cuts`, async (route) => {
      if (watched) {
        const response = await route.fetch();
        written.resolve();
        await hold.promise;
        return route.fulfill({ response });
      }
      await hold.promise;
      await route.continue();
    });
    const timeline = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<void>();
    if (next === "undone")
      await page.route(`**${base}/timeline`, async (route) => {
        delayed.resolve();
        await timeline.promise;
        await route.continue();
      });
    if (next === "failed")
      await page.route(`**${base}/timeline`, (route) =>
        route.fulfill({
          status: 422,
          json: { error: "Cut timeline unavailable" },
        }),
      );
    await cut.click();
    const reads = Promise.withResolvers<void>();
    if (watched) {
      await written.promise;
      await expect
        .poll(() => readRow(page, "Project", /^Undo/))
        .toMatchObject({
          label: expect.stringMatching(/^Undo Cut script words/),
        });
      await page.route(`**${base}/history`, async (route) => {
        await reads.promise;
        await route.continue();
      });
      if (next === "external")
        await edit(
          [{ type: "move", clipIds: ["title"], by: 3, mode: "overwrite" }],
          "Move the title",
        );
    } else if (next !== "undone") {
      await play.click();
      if (next === "select") await word("First").click();
    }
    const answer = page.waitForResponse(`**${url}/*/cuts`);
    const cutHistory =
      next === "undone" &&
      page.waitForResponse(
        async (r) =>
          r.url().endsWith(`${base}/history`) &&
          (await r.text()).includes("Cut script words"),
      );
    hold.resolve();
    await answer;
    await expect(word("Second")).toHaveClass(/word-cut/);
    if (next === "undone") {
      await delayed.promise;
      await cutHistory;
      expect((await request.post(`${base}/history/undo`)).ok()).toBe(true);
      timeline.resolve();
      await expect(word("Second")).not.toHaveClass(/word-cut/);
      await waitForPreview(page, { after: before });
      await expect(clock).toHaveText("00:00:00:15");
    } else if (next === "failed") {
      await expect(page.getByText("Cut timeline unavailable")).toBeVisible();
      await expect(clock).toHaveText("00:00:00:15");
      await expect(play).toHaveAttribute("aria-pressed", "false");
    } else if (watched) {
      await expect(
        panel.getByRole("button", { name: "Refresh media clips" }),
      ).toBeEnabled();
      await expect(clock).toHaveText("00:00:00:15");
      reads.resolve();
      await waitForPreview(page, { after: before });
      if (next === "external")
        await expect
          .poll(() => readRow(page, "Project", /^Undo/))
          .toMatchObject({ label: "Undo Move the title" });
      await expect(clock).toHaveText(
        next === "external" ? "00:00:00:15" : "00:00:00:13",
      );
    } else if (next === "select") {
      await waitForPreview(page, { after: before });
      await expect(clock).toHaveText("00:00:00:00");
      await expect(word("First")).toHaveAttribute("aria-pressed", "true");
      await expect(play).toHaveAttribute("aria-pressed", "false");
    } else {
      await expect(frame).toHaveAttribute("data-play-from", "13");
      expect(await live(page)).toBe(original);
    }
  });

for (const razored of [false, true])
  test(`a Script cut and its Undo show ${razored ? "razored captions" : "their caption"} with the picture, before the preview has the edit`, async ({
    page,
    request,
  }) => {
    const opened = await scriptCut(request, page);
    const { cut, panel, picture, project, url } = opened;
    const { transcripts } = TranscriptListSchema.parse(
      await (await request.get(url)).json(),
    );
    const captions = await request.post(
      `/api/cutroom/projects/${project.id}/captions`,
      { data: { action: "generate", transcriptId: transcripts[0]!.id } },
    );
    expect(captions.ok(), await captions.text()).toBe(true);
    if (razored) {
      const { clips } = (await opened.read()).timeline;
      const { id } = clips.find((clip) => clip.captions)!;
      await opened.edit([{ type: "split", clipIds: [id], at: 9 }]);
    }
    const line = picture.locator("[data-cutroom-caption-line]");
    const caption = picture.locator(".caption-group:visible");
    await expect(caption).toHaveText("First Second");
    await page.reload();
    await page.getByRole("button", { name: "Script", exact: true }).click();
    await panel.getByRole("button", { name: "First", exact: true }).click();
    await waitForPreview(page, { timing: true });
    await expect(caption).toHaveText("First Second");
    const shown = await live(page);

    for (const [edit, text] of [
      [() => cut.click(), "Second"],
      [() => page.keyboard.press("Control+z"), "First Second"],
    ] as const) {
      const hold = Promise.withResolvers<void>();
      await page.route(/cutroom-timing=1/, async (route) => {
        await hold.promise;
        await route.continue();
      });
      const before = await token(page);
      await edit();
      await expect(caption).toHaveText(text);
      await expect(line).not.toHaveCount(0);
      hold.resolve();
      await waitForPreview(page, { after: before });
      await expect(caption).toHaveText(text);
      await expect(line).toHaveCount(0);
      await page.unroute(/cutroom-timing=1/);
    }
    if (!razored) expect(await live(page)).toBe(shown);
  });

test("a Script cut made while the project opens shows on the page already opening", async ({
  page,
  request,
}) => {
  const { cut, panel, picture, project, url } = await scriptCut(request, page);
  const { transcripts } = TranscriptListSchema.parse(
    await (await request.get(url)).json(),
  );
  const captions = await request.post(
    `/api/cutroom/projects/${project.id}/captions`,
    { data: { action: "generate", transcriptId: transcripts[0]!.id } },
  );
  expect(captions.ok(), await captions.text()).toBe(true);
  const caption = picture.locator(".caption-group:visible");
  await expect(caption).toHaveText("First Second");

  const media = Promise.withResolvers<void>();
  const opened = new Set<string>();
  await page.route(/\/preview\/talk\.mp4/, async (route) => {
    await media.promise;
    await route.continue();
  });
  page.on("request", (sent) => {
    if (sent.resourceType() === "document" && sent.frame() !== page.mainFrame())
      opened.add(new URL(sent.url()).searchParams.get("document")!);
  });
  await page.reload();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await panel.getByRole("button", { name: "First", exact: true }).click();
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  await expect.poll(() => opened.size).toBe(1);
  await expect(page.locator(".edit-stage")).not.toHaveAttribute(
    "data-preview-ready",
  );
  const saved = page.waitForResponse(/\/cuts$/);
  await cut.click();
  expect((await saved).ok()).toBe(true);
  // The page is loading its media here, as it does while a long project opens.
  await page.waitForTimeout(500);
  media.resolve();
  await waitForPreview(page, { timing: true });
  await expect(picture.locator("[data-cutroom-caption-line]")).toHaveCount(0);
  await expect(caption).toHaveText("Second");
  expect(opened.size).toBe(1);
});

test("Play after an immediate Script Undo accepts the restored picture without a watcher hash", async ({
  page,
  request,
}) => {
  const { cut, play, picture, url } = await scriptCut(
    request,
    page,
    `<!--${"x".repeat(2_000_001)}-->`,
  );
  const before = await token(page);
  const saved = page.waitForResponse(`**${url}/*/cuts`);
  await cut.click();
  await saved;
  const undone = page.waitForResponse("**/history/undo");
  await page.keyboard.press("Control+z");
  expect((await undone).ok()).toBe(true);
  await waitForPreview(page, { after: before });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(picture.locator("#a1")).toHaveAttribute("data-media-start", "0");
});

test("Play retries a failed Script timeline read without another edit", async ({
  page,
  request,
}) => {
  const { cut, play, picture } = await scriptCut(request, page);
  const hold = Promise.withResolvers<void>();
  await page.route("**/timeline", async (route) => {
    await hold.promise;
    await route.fulfill({
      status: 503,
      json: { error: "Timeline temporarily unavailable" },
    });
  });
  await cut.click();
  await play.click();
  hold.resolve();
  await expect(
    page.getByText("Timeline temporarily unavailable"),
  ).toBeVisible();
  await expect(picture.locator("#a1")).toHaveAttribute(
    "data-media-start",
    /^0\.[4-6]/,
  );
  await page.unroute("**/timeline");
  expect(await play.getAttribute("aria-pressed")).toBe("false");
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
});

for (const replacement of [false, true])
  test(`Play after a Script cut uses the edited ${replacement ? "replacement" : "in-place"} preview`, async ({
    page,
    request,
  }) => {
    const { play, cut, picture, panel, url } = await scriptCut(request, page);
    if (!replacement) {
      await play.click();
      expect(await play.getAttribute("aria-pressed")).toBe("true");
      await play.click();
      const first = panel.getByRole("button", { name: "First", exact: true });
      await expect(first).toHaveAttribute("aria-pressed", "false");
      await first.click();
    }
    const original = await live(page);
    const hold = Promise.withResolvers<void>();
    const footage = Promise.withResolvers<void>();
    if (replacement) {
      await page.route("**/isolated-preview?*cutroom-timing=1*", (route) =>
        route.abort(),
      );
      await page.route("**/isolated-preview?*", async (route) => {
        if (!route.request().isNavigationRequest()) return route.fallback();
        await hold.promise;
        await route.continue();
      });
    } else {
      await page.route("**/pipeline?*", async (route) => {
        await footage.promise;
        await route.continue();
      });
      await page.route(`**${url}/*/cuts`, async (route) => {
        await hold.promise;
        await route.continue();
      });
    }
    let soundReads = 0;
    page.on("request", (request) => {
      if (request.url().includes("cutroom-sound-timing=")) soundReads++;
    });
    const saved = replacement && page.waitForResponse(`**${url}/*/cuts`);
    await cut.click();
    if (replacement) await saved;
    await play.click();
    if (replacement) await page.waitForTimeout(1200);
    expect(await play.getAttribute("aria-pressed")).toBe("false");
    hold.resolve();
    if (!replacement) {
      await expect(picture.locator("#a1")).toHaveAttribute(
        "data-media-start",
        /^0\.[4-6]/,
      );
      expect(await play.getAttribute("aria-pressed")).toBe("false");
      footage.resolve();
    }
    await expect(play).toHaveAttribute("aria-pressed", "true");
    expect((await live(page)) !== original).toBe(replacement);
    expect(soundReads).toBe(0);
    for (const id of ["a1", "v1"])
      await expect(picture.locator(`#${id}`)).toHaveAttribute(
        "data-media-start",
        /^0\.[4-6]/,
      );
  });

for (const pending of [false, true])
  test(`a Script cut holds ${pending ? "a queued start" : "playback in progress"} until the edit can play`, async ({
    page,
    request,
  }) => {
    const { play, picture, panel, edit, url } = await scriptCut(request, page);
    const save = Promise.withResolvers<void>();
    const timing = Promise.withResolvers<void>();
    const cuts = `**${url}/*/cuts`;
    await page.route(cuts, async (route) => {
      await save.promise;
      await route.continue();
    });
    try {
      if (pending) {
        const refresh = "**/isolated-preview?*cutroom-timing=1*";
        await page.route(
          refresh,
          async (route) => {
            await timing.promise;
            await route.continue();
          },
          { times: 1 },
        );
        const updating = page.waitForRequest(refresh);
        await edit([
          { type: "move", clipIds: ["title"], by: 1, mode: "overwrite" },
        ]);
        await updating;
      }
      await play.click();
      if (pending) await expect(play).toHaveAttribute("aria-busy", "true");
      else await expect(play).toHaveAttribute("aria-pressed", "true");
      const saving = page.waitForRequest(cuts);
      await panel
        .getByRole("button", { name: "First", exact: true })
        .click({ modifiers: ["Shift"] });
      await saving;
      timing.resolve();
      // Let the one-second limit on the earlier Play request expire.
      if (pending) await page.waitForTimeout(1100);
      expect(await play.getAttribute("aria-busy")).toBe("true");
      expect(await play.getAttribute("aria-pressed")).toBe("false");
    } finally {
      timing.resolve();
      save.resolve();
    }
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await expect(picture.locator("#a1")).toHaveAttribute(
      "data-media-start",
      /^0\.[4-6]/,
    );
  });

test("Play waits for both quick Script cuts before using the new audio", async ({
  page,
  request,
}) => {
  const { panel, cut, play, picture, url } = await scriptCut(request, page);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const cuts = `**${url}/*/cuts`;
  let count = 0;
  await page.route(cuts, async (route) => {
    await (count++ ? second : first).promise;
    await route.continue();
  });
  try {
    const saving = page.waitForRequest(cuts);
    await cut.click();
    await saving;
    await panel
      .getByRole("button", { name: "Second" })
      .click({ modifiers: ["Shift"] });
    await play.click();
    const next = page.waitForRequest(cuts);
    first.resolve();
    await next;
    await expect(panel.locator(".word-cut")).toHaveText(["First"]);
    await expect(play).toHaveAttribute("aria-busy", "true");
    await expect(play).toHaveAttribute("aria-pressed", "false");
  } finally {
    first.resolve();
    second.resolve();
  }
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(picture.locator("#a1")).toHaveAttribute(
    "data-media-start",
    /^(0\.9|1)/,
  );
});

test("Play pressed right after each of two Script cuts keeps the document", async ({
  page,
  request,
}) => {
  const { play, cut, picture, panel } = await scriptCut(request, page);
  const original = await live(page);
  // The cut's sounds arrive before the rest of it.
  await page.route("**/isolated-preview?*cutroom-timing=1*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  });
  for (const [word, start] of [
    ["First", /^0\.[4-6]/],
    ["Second", /^(0\.9|1)/],
  ] as const) {
    const target = panel.getByRole("button", { name: word, exact: true });
    // The fixture already selected First. Clicking it again would clear it.
    if (word === "Second") await target.click();
    await expect(target).toHaveAttribute("aria-pressed", "true");
    const before = await token(page);
    await cut.click();
    await play.click();
    await waitForPreview(page, { after: before });
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await expect(picture.locator("#a1")).toHaveAttribute(
      "data-media-start",
      start,
    );
    expect(await live(page), `the page after cutting ${word}`).toBe(original);
    await play.click();
    await waitForPreview(page);
  }
});

test("a Script cut and trims of razored captions keep the preview open and show their lines", async ({
  page,
  request,
}) => {
  // With every letter on the page, the cut cannot change which ones its fonts hold.
  const { cut, edit, panel, picture, project, url } = await scriptCut(
    request,
    page,
    "The quick brown fox jumps over the lazy dog",
  );
  const { transcripts } = TranscriptListSchema.parse(
    await (await request.get(url)).json(),
  );
  const { clipId } = CaptionsViewSchema.parse(
    await (
      await request.post(`/api/cutroom/projects/${project.id}/captions`, {
        data: { action: "generate", transcriptId: transcripts[0]!.id },
      })
    ).json(),
  );
  // The words play for a second, and both pieces outlast the cut of the first half.
  await edit([{ type: "split", clipIds: [clipId], at: 20 }]);
  await page.reload();
  await page.getByRole("button", { name: "Script", exact: true }).click();
  await panel.getByRole("button", { name: "First", exact: true }).click();
  await waitForPreview(page, { timing: true });
  const caption = picture.locator(".caption-group:visible");
  await expect(caption).toHaveText("First Second");
  const shown = await live(page);
  const shows = async (change: () => Promise<unknown>, text: string | null) => {
    const before = await token(page);
    await change();
    await waitForPreview(page, { after: before });
    if (text) await expect(caption).toHaveText(text);
    else await expect(caption).toHaveCount(0);
    expect(await live(page)).toBe(shown);
  };
  await shows(() => cut.click(), "Second");
  await shows(() => page.keyboard.press("Control+z"), "First Second");

  const trim = (to: number) =>
    edit([{ type: "trim", clipId, edge: "end", to }]);
  await seek(page, 15);
  await waitForPreview(page);
  await shows(() => trim(10), null);
  await shows(() => trim(20), "First Second");
});

test("Play after a Script cut whose reply is lost waits for the cut the server saved", async ({
  page,
  request,
}) => {
  // The imported words can already be on screen when the notebook reports the import.
  const refresh = Promise.withResolvers<void>();
  let opened = false;
  await page.route("**/projects/*/notebook", async (route) => {
    if (opened) await refresh.promise;
    opened = true;
    await route.continue();
  });
  const { play, cut, picture, url, panel } = await scriptCut(request, page);
  const original = await live(page);
  const hold = Promise.withResolvers<void>();
  await page.route("**/isolated-preview?*cutroom-timing=1*", (route) =>
    route.abort(),
  );
  await page.route("**/isolated-preview?*", async (route) => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    await hold.promise;
    await route.continue();
  });
  await page.route(`**${url}/*/cuts`, async (route) => {
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort("connectionreset");
  });
  await cut.click();
  const error = panel.getByRole("alert");
  await expect(error).toContainText("Couldn't confirm the edit");
  const updated = page.waitForResponse("**/projects/*/notebook");
  refresh.resolve();
  await updated;
  await play.click();
  await page.waitForTimeout(1200);
  await expect(error).toBeInViewport({ timeout: 1000 });
  await error.getByRole("button", { name: "Dismiss Script error" }).click();
  await expect(error).toHaveCount(0);
  expect(await play.getAttribute("aria-pressed")).toBe("false");
  await expect(play).toHaveAttribute("aria-busy", "true");
  hold.resolve();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(play).not.toHaveAttribute("aria-busy");
  expect(await live(page)).not.toBe(original);
  for (const id of ["a1", "v1"])
    await expect(picture.locator(`#${id}`)).toHaveAttribute(
      "data-media-start",
      /^0\.[4-6]/,
    );
});

// The runtime seeks CSS animations on the composition clock, so moving a title leaves its
// pseudo-element's animation where it was. One still listed reloads, because recreating the
// title's animations cannot reach it; one that finished before the playhead is no longer
// listed, and the in-place picture must still match a fresh load.
for (const [timing, reloads] of [
  // Whole-second steps, so a seek a microsecond apart cannot shift the text a fraction of a pixel.
  ["20s steps(20) both", true],
  ["1s linear", false],
] as const)
  test(`a title that animates a pseudo-element for ${timing} matches a fresh document after it moves`, async ({
    page,
    request,
  }) => {
    test.setTimeout(150000);
    const { project, edit } = await fixture(
      request,
      page,
      "",
      `#late::before{content:'> ';animation:grow ${timing}}@keyframes grow{to{letter-spacing:40px}}`,
    );
    let previous = await token(page);
    await edit([
      {
        type: "insert",
        track: 2,
        at: 150,
        clip: { kind: "title", id: "late", text: "Later", duration: 90 },
      },
    ]);
    await waitForPreview(page, { after: previous });
    await waitForPreview(page, { timing: true });
    await seek(page, 200);
    const loaded = await live(page);
    previous = await token(page);
    await edit([
      { type: "move", clipIds: ["late"], by: 15, mode: "overwrite" },
    ]);
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    expect((await live(page)) !== loaded).toBe(reloads);
    await matchesFresh(page, project.id, [200, 230], "pseudo");
  });

for (const pipeline of [false, true]) {
  const editName = pipeline ? "pipeline title move" : "native ripple";
  test(`${editName} waits for a slow timing response and keeps the loaded preview`, async ({
    page,
    request,
  }) => {
    await page.addInitScript((enabled) => {
      if (window === window.top)
        localStorage.setItem("cutroom.footagePipeline", String(enabled));
    }, pipeline);
    const { project, edit } = await fixture(request, page, "", "", {
      pipeline,
    });
    await seek(page, 40);
    if (pipeline)
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-pipeline",
        "on",
      );
    const original = await live(page);
    const previous = await token(page);
    const timing =
      /\/api\/projects\/[^/]+\/isolated-preview\?[^#]*\bcutroom-timing=1\b/;
    const delayed = Promise.withResolvers<void>();
    await page.route(
      timing,
      async (route) => {
        const response = await route.fetch();
        await new Promise((resolve) => setTimeout(resolve, 2500));
        delayed.resolve();
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const picture = page.locator("iframe[data-live]").contentFrame();
    if (pipeline) await expect(picture.locator("#title")).toBeVisible();
    await edit([
      pipeline
        ? { type: "move", clipIds: ["title"], by: 30, mode: "overwrite" }
        : { type: "remove", clipIds: ["v1"], ripple: true },
    ]);
    await delayed.promise;
    await waitForPreview(page, { after: previous });
    expect(await live(page)).toBe(original);
    if (pipeline) {
      await expect(picture.locator("#title")).toHaveAttribute(
        "data-start",
        "2.002",
      );
      await expect(picture.locator("#title")).toBeHidden();
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-pipeline",
        "on",
      );
    } else {
      await expect(picture.locator("#v1, #a1")).toHaveCount(0);
    }
    await matchesFresh(page, project.id, [40], `delayed ${editName}`);
  });
}

for (const refused of [false, true]) {
  test(`a timing read answered while an Undo is on its way ${refused ? "draws its edit once the server refuses the Undo" : "never draws the edit the Undo reverses"}`, async ({
    page,
    request,
  }) => {
    // Undo is sent with keepalive, which a route cannot hold, so the page holds it.
    await page.addInitScript((refused) => {
      if (window !== window.top) return;
      const send = window.fetch;
      const release = Promise.withResolvers<void>();
      const hold = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.endsWith("/history/undo")) return send(input, init);
        document.documentElement.dataset.undoHeld = "";
        await release.promise;
        return refused
          ? Response.json(
              { error: "The history changed. Try again." },
              { status: 409 },
            )
          : send(input, init);
      };
      Object.assign(window, { fetch: hold, sendUndo: release.resolve });
    }, refused);
    const { project, edit } = await fixture(request, page);
    await seek(page, 40);
    const original = await live(page);
    const picture = page.locator("iframe[data-live]").contentFrame();
    const frame = (await (await page
      .locator("iframe[data-live]")
      .elementHandle())!.contentFrame())!;
    await frame.evaluate(() => {
      new MutationObserver(() => {
        if (!document.querySelector("#v1"))
          document.documentElement.dataset.v1Left = "";
      }).observe(document.body, { childList: true, subtree: true });
    });
    const read = Promise.withResolvers<void>();
    const readHeld = Promise.withResolvers<void>();
    await page.route(
      /\/api\/projects\/[^/]+\/isolated-preview\?[^#]*\bcutroom-timing=1\b/,
      async (route) => {
        const response = await route.fetch();
        readHeld.resolve();
        await read.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const previous = await token(page);
    await edit([{ type: "remove", clipIds: ["v1"], ripple: true }]);
    await readHeld.promise;
    // Undo targets the history the editor has read, which now ends with the ripple.
    await expect(page.locator('[data-clip="v1"]')).toHaveCount(0);
    await page.getByRole("button", { name: /^Current time/ }).focus();
    await page.keyboard.press("Control+z");
    await expect(page.locator("html")).toHaveAttribute("data-undo-held");
    read.resolve();
    // Drawing the ripple's timing now would show the edit the Undo takes back.
    await page.waitForTimeout(500);
    await page.evaluate(() =>
      (window as unknown as { sendUndo: () => void }).sendUndo(),
    );
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    expect(await live(page)).toBe(original);
    if (refused) {
      await expect(picture.locator("#v1, #a1")).toHaveCount(0);
      await matchesFresh(page, project.id, [40], "refused undo");
      return;
    }
    await expect(picture.locator("#v1, #a1")).toHaveCount(2);
    await expect(picture.locator("html")).not.toHaveAttribute("data-v1-left");
    await matchesFresh(page, project.id, [40], "undo during a timing read");
  });
}

test("hiding a track and showing it again loads only the videos near the playhead", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page, "", "", {
    pipeline: true,
  });
  const style = "position:absolute;inset:0;width:100%;height:100%";
  const shots = Array.from(
    { length: 40 },
    (_, i) =>
      `<video id="shot-${i}" src="talk.mp4" muted data-start="${i}" data-duration="1" data-media-start="${i % 9}" data-track-index="1" style="${style}"></video>`,
  );
  await replaceIndex(
    project.path,
    `<!doctype html><html><head><style>html,body{margin:0;background:#111}main{position:relative;width:640px;height:360px}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-fps="30" data-duration="40"><video id="under" src="talk.mp4" muted data-start="0" data-duration="10" data-media-start="0" data-track-index="0" style="${style}"></video>${shots.join("")}</main></body></html>`,
  );
  // The first edit writes the editor's track stylesheet, which needs a fresh document.
  await edit([{ type: "setTrack", index: 1, enabled: false }]);
  await edit([{ type: "setTrack", index: 1, enabled: true }]);
  await page.reload();
  await waitForPreview(page, { timing: true });
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const original = await live(page);
  const show = async (enabled: boolean) => {
    const before = await token(page);
    await edit([{ type: "setTrack", index: 1, enabled }]);
    await waitForPreview(page, { after: before });
  };
  const picture = page.locator("iframe[data-live]").contentFrame();
  await picture.locator("html").evaluate(() => {
    const loaded = new Set<string>();
    Object.assign(window, { loaded });
    document.addEventListener(
      "loadedmetadata",
      ({ target }) => loaded.add((target as HTMLElement).id),
      true,
    );
  });
  await show(false);
  await expect(picture.locator("video[data-hidden]")).toHaveCount(40);
  await show(true);
  await expect(picture.locator("video:not([data-hidden])")).toHaveCount(41);
  expect(await live(page)).toBe(original);
  await page.waitForTimeout(1500);
  expect(
    await picture
      .locator("html")
      .evaluate(
        () => (window as typeof window & { loaded: Set<string> }).loaded.size,
      ),
  ).toBeLessThan(10);
});

test("ripple delete, lift, razor, turning clips off and every undo keep the document and match fresh pictures", async ({
  page,
  request,
}) => {
  test.setTimeout(240000);
  const { project, edit } = await fixture(request, page);
  const picture = page.locator("iframe[data-live]").contentFrame();
  let previous = await token(page);
  await edit([{ type: "setTrack", index: 1, volume: 0.5 }]);
  await waitForPreview(page, { after: previous });
  // A first gain away from unity gives the track's bus a render id, which needs a fresh document.
  await page.reload();
  await waitForPreview(page, { timing: true });
  await seek(page, 100);
  const original = await live(page);
  const inPlace = async (
    change: () => Promise<unknown>,
    frames: number[],
    label: string,
  ) => {
    const previous = await token(page);
    // A stop during the earlier meter run can legitimately correct its last
    // playback picture. Count new corrections from this edit onward.
    const priorCorrections = await corrections(page);
    await change();
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    expect(await live(page), label).toBe(original);
    await matchesFresh(page, project.id, frames, label, { priorCorrections });
  };
  const undo = () => {
    return page
      .getByRole("button", { name: /^Current time/ })
      .focus()
      .then(() => page.keyboard.press("Control+z"));
  };
  // Removing the first pair closes the gap: the second pair and the title move back,
  // and the composition shortens.
  const length = await picture.locator("main").getAttribute("data-duration");
  await inPlace(
    () => edit([{ type: "remove", clipIds: ["v1"], ripple: true }]),
    [0, 43, 44, 100],
    "ripple delete",
  );
  await expect(picture.locator("#v1, #a1")).toHaveCount(0);
  await expect(picture.locator("main")).not.toHaveAttribute(
    "data-duration",
    length!,
  );
  await inPlace(undo, [0, 75, 76], "undo ripple delete");
  await expect(picture.locator("#v1, #a1")).toHaveCount(2);
  await seek(page, 40);
  await inPlace(
    () => edit([{ type: "remove", clipIds: ["v1"], ripple: false }]),
    [0, 40, 75, 76],
    "lift",
  );
  await inPlace(undo, [0, 40, 76], "undo lift");
  // The sound that came back plays through its track's gain, as in a fresh document.
  const patched = await meters(page, 10);
  const control = await page.context().newPage();
  try {
    await control.goto(`/#project/${project.id}`);
    await waitForPreview(control);
    const fresh = await meters(control, 10);
    expect(patched.length).toBeGreaterThan(0);
    expect(Math.max(...patched)).toBeGreaterThan(10);
    for (const [index, level] of patched.entries())
      expect(Math.abs(level - fresh[index]!), `meter ${index}`).toBeLessThan(5);
  } finally {
    await control.close();
  }
  // Playing in between does not cost the next edit its in-place update.
  await seek(page, 150);
  await inPlace(
    () => edit([{ type: "split", at: 150, clipIds: ["v2"] }]),
    [149, 150, 151],
    "razor",
  );
  await expect(picture.locator("video")).toHaveCount(3);
  await inPlace(undo, [149, 150], "undo razor");
  await seek(page, 30);
  await inPlace(
    () => edit([{ type: "setClip", clipId: "v1", enabled: false }]),
    [30],
    "clip off",
  );
  await inPlace(
    () => edit([{ type: "setClip", clipId: "v1", enabled: true }]),
    [30, 76],
    "clip on",
  );
});

for (const pipeline of [false, true])
  test(`a razor through a punch-in, in its ramp and in its hold, and each undo keep the document and match fresh pictures at the cut${pipeline ? " on the footage pipeline" : ""}`, async ({
    page,
    request,
  }) => {
    test.setTimeout(240000);
    const { project, edit } = await fixture(request, page, "", "", {
      pipeline,
    });
    // v2 plays frames 76 to 300, ramping in to 91 and out from 285.
    let previous = await token(page);
    await edit([
      {
        type: "setClip",
        clipId: "v2",
        region: {
          effect: "zoom",
          box: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
          in: 15,
          out: 15,
        },
      },
    ]);
    await waitForPreview(page, { after: previous });
    // The first punch-in adds the zoom stylesheet, which needs a fresh document.
    await page.reload();
    await waitForPreview(page, { timing: true });
    const original = await live(page);
    const inPlace = async (
      change: () => Promise<unknown>,
      frames: number[],
      label: string,
    ) => {
      previous = await token(page);
      const priorCorrections = await corrections(page);
      await change();
      await waitForPreview(page, { after: previous });
      await waitForPreview(page);
      expect(await live(page), label).toBe(original);
      await matchesFresh(page, project.id, frames, label, { priorCorrections });
    };
    const undo = () =>
      page
        .getByRole("button", { name: /^Current time/ })
        .focus()
        .then(() => page.keyboard.press("Control+z"));
    for (const [at, label] of [
      [84, "in its ramp"],
      [200, "in its hold"],
    ] as const) {
      await seek(page, at);
      await inPlace(
        () => edit([{ type: "split", at, clipIds: ["v2"] }]),
        [at - 1, at, at + 1, at + 8],
        `razor ${label}`,
      );
      await inPlace(undo, [at - 1, at, at + 1], `undo razor ${label}`);
    }
  });

test("undoing a razor keeps the document when the footage canvas hands the clip back while the page draws the undo", async ({
  page,
  request,
}) => {
  // Deliver the canvas's hand-over once the page has written the undo and is drawing it.
  await page.addInitScript(() => {
    if (window === window.top) return;
    const held = new Map<string, MessageEvent[]>();
    const deliver = (action: string) => {
      const events = held.get(action)!;
      held.delete(action);
      for (const { data, origin, source } of events)
        dispatchEvent(new MessageEvent("message", { data, origin, source }));
    };
    addEventListener("message", (event) => {
      const action = event.data?.action;
      if (
        // One sent later must still arrive later.
        !("holdHandover" in window || held.has(action)) ||
        event.data?.source !== "cutroom-viewer" ||
        !["timing", "pipeline"].includes(action)
      )
        return;
      event.stopImmediatePropagation();
      held.set(action, [...(held.get(action) ?? []), event]);
      if (held.size < 2 || !("holdHandover" in window)) return;
      Reflect.deleteProperty(window, "holdHandover");
      const observer = new MutationObserver(() => {
        observer.disconnect();
        deliver("pipeline");
        Object.assign(window, { handedOver: true });
      });
      observer.observe(
        document.querySelector('meta[name="cutroom-mix-signature"]')!,
        { attributes: true },
      );
      deliver("timing");
    });
  });
  const { project, edit } = await fixture(request, page, "", "", {
    pipeline: true,
  });
  await edit([
    {
      type: "setClip",
      clipId: "v2",
      region: {
        effect: "zoom",
        box: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
        in: 15,
        out: 15,
      },
    },
  ]);
  // The first punch-in adds the zoom stylesheet, which needs a fresh document.
  await page.reload();
  await waitForPreview(page, { timing: true });
  await seek(page, 200);
  const original = await live(page);
  let previous = await token(page);
  await edit([{ type: "split", at: 200, clipIds: ["v2"] }]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page), "razor").toBe(original);
  const root = page.locator("iframe[data-live]").contentFrame().locator("html");
  previous = await page
    .locator(".edit-stage[data-preview-ready]")
    .getAttribute("data-preview-ready");
  // The canvas takes both pieces once its plan has them, which gives Undo a clip to hand back.
  await expect
    .poll(() =>
      root.evaluate(() =>
        document.adoptedStyleSheets.some(({ cssRules }) =>
          [...cssRules].some(({ cssText }) => cssText.includes('[id="v2-')),
        ),
      ),
    )
    .toBe(true);
  await root.evaluate(() => Object.assign(window, { holdHandover: true }));
  const priorCorrections = await corrections(page);
  await page.getByRole("button", { name: /^Current time/ }).focus();
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => root.evaluate(() => "handedOver" in window))
    .toBe(true);
  await waitForPreview(page, { after: previous });
  expect(await live(page), "undo razor").toBe(original);
  await matchesFresh(page, project.id, [199, 200, 201], "undo razor", {
    priorCorrections,
  });
});

test("a razor through a title, its undo and its redo keep the document and match fresh pictures through its entrance, the cut and its exit", async ({
  page,
  request,
}) => {
  test.setTimeout(240000);
  const { project, edit } = await fixture(request, page);
  // Frames 150 to 240, sliding in over 15 frames and wiping out over 15.
  let previous = await token(page);
  await edit([
    {
      type: "insert",
      track: 3,
      at: 150,
      clip: {
        kind: "title",
        id: "words",
        text: "Cut through",
        duration: 90,
        title: {
          in: { preset: "slide", frames: 15 },
          out: { preset: "wipe", frames: 15 },
        },
      },
    },
  ]);
  await waitForPreview(page, { after: previous });
  // The first title adds the title stylesheet, which needs a fresh document.
  await page.reload();
  await waitForPreview(page, { timing: true });
  await seek(page, 195);
  const original = await live(page);
  const history = (keys: string) => () =>
    page
      .getByRole("button", { name: /^Current time/ })
      .focus()
      .then(() => page.keyboard.press(keys));
  const frames = [157, 194, 195, 196, 232];
  for (const [change, label] of [
    [() => edit([{ type: "split", at: 195, clipIds: ["words"] }]), "razor"],
    [history("Control+z"), "undo razor"],
    [history("Control+Shift+z"), "redo razor"],
  ] as const) {
    previous = await token(page);
    const priorCorrections = await corrections(page);
    await change();
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    expect(await live(page), label).toBe(original);
    await matchesFresh(page, project.id, frames, label, { priorCorrections });
    await seek(page, 195);
  }
  await expect(
    page
      .locator("iframe[data-live]")
      .contentFrame()
      .locator("[data-cutroom-title]"),
  ).toHaveCount(2);
});

test("with a punch-in and a variable override set, a timing edit keeps the document", async ({
  page,
  request,
}) => {
  test.setTimeout(180000);
  const { project, edit } = await fixture(request, page);
  const path = join(project.path, "index.html");
  await replaceIndex(
    project.path,
    (await readFile(path, "utf8"))
      .replace(
        /<html[^>]*>/,
        (tag) =>
          `${tag.slice(0, -1)} data-composition-variables='[{"id":"headline","type":"string","label":"Headline","default":"Chapter one"}]'>`,
      )
      .replace(
        'id="title" class="clip"',
        'id="title" class="clip" data-var-text="headline"',
      ),
  );
  let previous = await token(page);
  await edit([
    {
      type: "setClip",
      clipId: "v2",
      region: {
        effect: "zoom",
        box: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
        in: 15,
        out: 15,
      },
    },
  ]);
  await waitForPreview(page, { after: previous });
  await page.reload();
  await waitForPreview(page);
  const headline = page
    .getByRole("complementary", { name: "Inspector" })
    .locator(".inspector-variables")
    .getByRole("textbox", { name: "Headline", exact: true });
  await headline.fill("Override");
  await headline.press("Enter");
  await expect(
    page.locator("iframe[data-live]").contentFrame().locator("#title"),
  ).toHaveText("Override");
  await waitForPreview(page);
  const original = await live(page);
  expect(original).toContain("variables");
  for (const by of [2, -2]) {
    previous = await token(page);
    await edit([{ type: "move", clipIds: ["title"], by, mode: "overwrite" }]);
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    expect(await live(page), `move title ${by}`).toBe(original);
  }
});

test("the edit after a burst of W, undo, D and lift at 7 keys a second keeps the document and matches a fresh picture", async ({
  page,
  request,
}) => {
  test.setTimeout(180000);
  const project = await interviewWorkload(request);
  // Give the title stylesheet its stacking rules first, so no edit below changes it.
  for (const by of [1, -1]) {
    const view = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const response = await request.post(
      `/api/cutroom/projects/${project.id}/commands`,
      {
        data: {
          composition: "index.html",
          expectedRevision: view.revision,
          label: "Establish stacking",
          commands: [
            { type: "move", clipIds: ["title-0"], by, mode: "overwrite" },
          ],
        },
      },
    );
    expect(response.ok()).toBe(true);
  }
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page, { timing: true });
  await seek(page, 90);
  const original = await live(page);
  let pressed = -Infinity;
  const press = async (key: string) => {
    const delay = pressed + 140 - performance.now();
    if (delay > 0) await page.waitForTimeout(delay);
    pressed = performance.now();
    await page.keyboard.press(key);
  };
  // W cuts the music bed too, adding its tail as a clip, and undo takes it away.
  await press("w");
  await press("Control+z");
  // A W pressed before the undo is saved would find nothing to trim, so the burst goes on
  // with Alt+D, which shows at once. Each Alt+D that turns the music bed on adds it back, before
  // the runtime's last layout pass is a third of a second old.
  await page.locator('[data-clip="music"]').click({ force: true });
  for (let index = 0; index < 12; index++) await press("Alt+d");
  await page.locator('[data-clip="broll-0"]').click({ force: true });
  await press("Backspace");
  await waitForPreview(page);
  // Let every write the burst started land before the next edit compares the document.
  await page.waitForTimeout(1000);
  const previous = await token(page);
  await page.keyboard.press("Control+z");
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).toBe(original);
  await matchesFresh(page, project.id, [89, 90, 240], "after the burst");
});

test("a video the footage pipeline takes while its frame grid loads, and gives back, needs no correction", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Parked early", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=4"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30"],
    join(project.path, "talk.mp4"),
  ]);
  await replaceIndex(
    project.path,
    `<!doctype html><html><head><style>html,body{margin:0;background:#111}main{position:relative;width:640px;height:360px}video{position:absolute;inset:0;width:100%;height:100%}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-fps="30" data-duration="4"><video id="v1" src="talk.mp4" muted data-start="0" data-duration="4" data-media-start="0" data-track-index="0"></video></main></body></html>`,
  );
  // The editor's own footage pipeline stays off: the test says which videos it draws.
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "false");
  });
  // Hold the video's frame grid until the pipeline has taken the video.
  const { promise: parkedFirst, resolve: release } =
    Promise.withResolvers<void>();
  let gridAsked = false;
  await page.route(/\/frames\?path=talk\.mp4/, async (route) => {
    gridAsked = true;
    await parkedFirst;
    await route.continue();
  });
  await page.goto(`/#project/${project.id}`);
  /** Says which videos the footage pipeline draws; settles once the bridge has painted. */
  const pipeline = (active: boolean, drawn: string[]) =>
    page.evaluate(
      ([active, drawn]) => {
        // The first document is not marked live until it paints.
        const frame = [
          ...document.querySelectorAll<HTMLIFrameElement>(
            'iframe[title="Composition preview"]',
          ),
        ].at(-1)!;
        const id = crypto.randomUUID();
        return new Promise<void>((resolve, reject) => {
          const receive = (event: MessageEvent) => {
            if (event.source !== frame.contentWindow || event.data?.id !== id)
              return;
            removeEventListener("message", receive);
            event.data.error ? reject(Error(event.data.error)) : resolve();
          };
          addEventListener("message", receive);
          frame.contentWindow!.postMessage(
            {
              source: "cutroom-viewer",
              id,
              action: "pipeline",
              active,
              drawn,
              native: [],
            },
            "*",
          );
        });
      },
      [active, drawn] as const,
    );
  const picture = page
    .locator('iframe[title="Composition preview"]')
    .last()
    .contentFrame();
  const parked = () =>
    picture
      .locator("main")
      .evaluate(
        () =>
          (window as unknown as { __cutroomParkedMedia: Map<unknown, unknown> })
            .__cutroomParkedMedia.size,
      );

  // The first picture asks for the grid; the pipeline takes the video before it comes.
  await expect.poll(() => gridAsked).toBe(true);
  // Taking it waits for the first picture, which waits for the grid.
  const taken = pipeline(true, ["v1"]);
  await expect.poll(parked).toBe(1);
  // The first picture finishes once the grid comes, and leaves the parked video alone.
  release();
  await taken;
  await waitForPreview(page);
  expect(await corrections(page), "while parked").toBe(0);
  // Given back, it rests on its grid where the runtime put it, so showing it moves nothing.
  await pipeline(false, []);
  expect(await parked()).toBe(0);
  await seek(page, 15);
  await seek(page, 0);
  expect(await corrections(page), "given back").toBe(0);
  await matchesFresh(page, project.id, [0, 15], "given back");
});

test("retyping a title without its only accented letter, and undoing it, keep the preview open", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page, "", "", {
    pipeline: true,
  });
  const undo = () =>
    request.post(`/api/cutroom/projects/${project.id}/history/undo`);
  const title = (id: string, text: string, at: number) => ({
    type: "insert" as const,
    track: 2,
    at,
    clip: { kind: "title" as const, id, text, duration: 60 },
  });
  await edit([title("plain", "Later", 200), title("accent", "Zoë", 260)]);
  await page.reload();
  await waitForPreview(page, { timing: true });
  const shown = await live(page);
  const accent = page
    .locator("iframe[data-live]")
    .contentFrame()
    .getByText("Zoë");
  await expect(accent).toHaveCount(1);
  for (const [change, count] of [
    [() => edit([{ type: "setClip", clipId: "accent", text: "Zoe" }]), 0],
    [undo, 1],
  ] as const) {
    const before = await token(page);
    await change();
    await waitForPreview(page, { after: before });
    await expect(accent).toHaveCount(count);
    expect(await live(page)).toBe(shown);
  }
});
test("a crossfaded sound that is replaced keeps the page, and plays as in a fresh one", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page);
  const cross = (kind: "v" | "a", duration: number) => ({
    type: "setTransition" as const,
    from: `${kind}1`,
    to: `${kind}2`,
    transition: { duration, alignment: "center" as const },
  });
  await edit([
    { type: "unlink", clipIds: ["v1", "a1", "v2", "a2"] },
    cross("v", 30),
    cross("a", 30),
  ]);
  await page.reload();
  await waitForPreview(page, { timing: true });
  const original = await live(page);
  // New markup for both sounds, as when the preview's copy of their file is made.
  const previous = await token(page);
  await edit([cross("a", 20)]);
  await waitForPreview(page, { after: previous });
  expect(await live(page)).toBe(original);
  const control = await page.context().newPage();
  try {
    await control.goto(`/#project/${project.id}`);
    await waitForPreview(control);
    const sounds = (tab: Page) =>
      tab.frameLocator("iframe[data-live]").locator("audio");
    const written = (tab: Page) =>
      sounds(tab).evaluateAll((sounds) =>
        sounds.map((sound) =>
          sound
            .getAttributeNames()
            .filter((name) => name.startsWith("data-") || name === "id")
            .sort()
            .map((name) => [name, sound.getAttribute(name)]),
        ),
      );
    expect(await written(page)).toEqual(await written(control));
    // From before the cut, the second sound joins while the first still plays.
    for (const tab of [page, control]) {
      await seek(tab, 60);
      const joined = sounds(tab).evaluateAll(
        (sounds) =>
          new Promise<boolean>((resolve) => {
            const [first, second] = sounds as HTMLAudioElement[];
            second!.addEventListener(
              "playing",
              () => resolve(!first!.paused && first!.currentTime < 2.9),
              { once: true },
            );
          }),
      );
      const play = tab.getByRole("button", { name: "Play", exact: true });
      await play.click();
      expect(await joined).toBe(true);
      await play.click();
    }
  } finally {
    await control.close();
  }
});

test("lifting a clip matches fresh pictures through a dissolve, a transform and track gain", async ({
  page,
  request,
}) => {
  test.setTimeout(150000);
  const { project, edit } = await fixture(request, page);
  let previous = await token(page);
  await edit([
    { type: "setClip", clipId: "v2", scale: 1.25, rotation: 5 },
    {
      type: "setTransition",
      from: "v1",
      to: "v2",
      transition: { kind: "dissolve", duration: 20, alignment: "center" },
    },
    { type: "setTrack", index: 1, volume: 0.5 },
  ]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page, { timing: true });
  // A second title keeps its track, and so the track stylesheet, after the lift. Its fade in
  // is an animation the runtime finds only when it loads, so adding it takes a fresh document.
  const before = await live(page);
  previous = await token(page);
  await edit([
    {
      type: "insert",
      track: 2,
      at: 200,
      clip: { kind: "title", id: "late", text: "Later", duration: 60 },
    },
  ]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page, { timing: true });
  expect(await live(page)).not.toBe(before);
  const original = await live(page);
  previous = await token(page);
  await edit([{ type: "remove", clipIds: ["title"], ripple: false }]);
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  expect(await live(page)).toBe(original);
  await matchesFresh(page, project.id, [60, 70, 76, 80, 86, 150], "lift");
});

// Authored rules that depend on which clips are present restyle the clips that stay.
for (const [kind, css] of [
  [
    "an animation",
    "main:not(:has(#a1)) #title{animation:slide 20s linear both}@keyframes slide{to{transform:translateX(400px)}}",
  ],
  [
    "a transition",
    "#title{transition:background-color 6s linear}main:not(:has(#a1)) #title{background-color:rgb(0,160,0)}",
  ],
] as const)
  test(`a lift that starts ${kind} on another clip reloads and matches a fresh document`, async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    const { project, edit } = await fixture(request, page, "", css);
    await seek(page, 40);
    const original = await live(page);
    const previous = await token(page);
    await edit([{ type: "remove", clipIds: ["v1"], ripple: false }]);
    await waitForPreview(page, { after: previous });
    await waitForPreview(page);
    // The runtime discovers CSS animations and transitions only when a document loads.
    expect(await live(page)).not.toBe(original);
    await matchesFresh(page, project.id, [40, 60], kind);
  });

test("MCP and disk edits refresh both tabs in place, while script and CSS changes reload", async ({
  page,
  request,
  baseURL,
}) => {
  test.setTimeout(120000);
  const { project, read } = await fixture(request, page);
  const second = await page.context().newPage();
  await second.goto(`/#project/${project.id}`);
  await waitForPreview(second);
  await waitForPreview(second, { timing: true });
  const docs = await Promise.all([live(page), live(second)]);
  const tokens = await Promise.all([token(page), token(second)]);
  const client = new Client({ name: "timing-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const view = await read();
    const result = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        composition: "index.html",
        expectedRevision: view.revision,
        label: "Agent source in",
        commands: [{ type: "setTiming", clipId: "v1", mediaStart: 1 }],
      },
    });
    expect(result.isError).not.toBe(true);
  } finally {
    await client.close();
  }
  await Promise.all([
    waitForPreview(page, { after: tokens[0]! }),
    waitForPreview(second, { after: tokens[1]! }),
  ]);
  for (const tab of [page, second])
    await expect(
      tab.locator("iframe[data-live]").contentFrame().locator("#v1"),
    ).toHaveAttribute("data-media-start", "1");
  await Promise.all([waitForPreview(page), waitForPreview(second)]);
  expect(await Promise.all([live(page), live(second)])).toEqual(docs);
  let source = await readFile(join(project.path, "index.html"), "utf8");
  const diskTokens = await Promise.all([token(page), token(second)]);
  source = source.replace('data-media-start="1"', 'data-media-start="2"');
  await replaceIndex(project.path, source);
  await Promise.all([
    waitForPreview(page, { after: diskTokens[0]! }),
    waitForPreview(second, { after: diskTokens[1]! }),
  ]);
  for (const tab of [page, second])
    await expect(
      tab.locator("iframe[data-live]").contentFrame().locator("#v1"),
    ).toHaveAttribute("data-media-start", "2");
  let previous = await token(page);
  // New words on a clip replace it in place.
  const wordsDoc = await live(page);
  source = source.replace("Chapter one", "Chapter two");
  await writeFile(join(project.path, "index.html"), source);
  await waitForPreview(page, { after: previous });
  await expect(
    page.locator("iframe[data-live]").contentFrame().locator("#title"),
  ).toHaveText("Chapter two");
  expect(await live(page)).toBe(wordsDoc);
  for (const transform of [
    (s: string) => s.replace("color:white", "color:yellow"),
    (s: string) =>
      s.replace("</body>", "<script>window.testValue=42</script></body>"),
    (s: string) => s.replace('id="title"', 'id="title" data-track-index="3"'),
    (s: string) =>
      s.replace(
        "</main>",
        '<div class="clip" id="new" data-start="0" data-duration="1">New</div></main>',
      ),
    (s: string) => s.replace(/<div class="clip" id="new".*?<\/div>/, ""),
  ]) {
    const oldDoc = await live(page);
    previous = await token(page);
    source = transform(source);
    await writeFile(join(project.path, "index.html"), source);
    await waitForPreview(page, { after: previous });
    expect(await live(page)).not.toBe(oldDoc);
  }
  await second.close();
});

test("rapid edits and missing, failed or late acknowledgments fall back without accepting stale pictures", async ({
  page,
  request,
}) => {
  test.setTimeout(120000);
  await page.addInitScript((lateAckDelay) => {
    addEventListener(
      "message",
      (event) => {
        const failure = document.documentElement?.dataset.failTiming;
        if (!failure || event.data?.action !== "timing") return;
        event.stopImmediatePropagation();
        console.debug(`timing fault: ${failure}`);
        if (failure === "missing") return;
        setTimeout(
          () =>
            parent.postMessage(
              {
                source: "cutroom-preview",
                id: event.data.id,
                state: {
                  ready: true,
                  root: true,
                  error: null,
                  width: 640,
                  height: 360,
                  fps: "30000/1001",
                  time: 0,
                  playing: false,
                },
                error: failure === "error" ? "injected failure" : undefined,
                timingRevision: event.data.timing.revision,
              },
              "*",
            ),
          failure === "late" ? lateAckDelay : 0,
        );
      },
      true,
    );
  }, PREVIEW_TIMING_TIMEOUT_MS + 500);
  const { edit } = await fixture(request, page);
  const previous = await token(page);
  await page.locator('[data-clip="title"]').click({ force: true });
  // Native inputs go through the editor's queue even when a picture is still pending.
  const started = performance.now();
  for (let index = 0; index < 8; index++) {
    const delay = started + index * 125 - performance.now();
    if (delay > 0) await page.waitForTimeout(delay);
    const field = page.getByLabel("Start", { exact: true });
    await field.focus();
    await field.press("ArrowUp");
    await field.press("Enter");
  }
  await waitForPreview(page, { after: previous });
  await waitForPreview(page);
  await expect
    .poll(async () =>
      page
        .frames()
        .find((f) => f.url().includes("/api/isolated/"))
        ?.evaluate(() =>
          document.querySelector("#title")?.getAttribute("data-start"),
        ),
    )
    .toBe(String((38 * 1001) / 30000));
  await waitForPreview(page);
  for (const [failure, startFrame] of [
    ["missing", 39],
    ["late", 40],
    ["error", 41],
  ] as const) {
    await waitForPreview(page, { timing: true });
    const intercepted = page.waitForEvent("console", {
      predicate: (message) => message.text() === `timing fault: ${failure}`,
    });
    const doc = await live(page),
      before = await token(page);
    // Alter only the next live document's bridge, never its replacement.
    const frame = (await (await page
      .locator("iframe[data-live]")
      .elementHandle())!.contentFrame())!;
    await frame.evaluate((failure) => {
      document.documentElement.dataset.failTiming = failure;
    }, failure);
    await edit([
      { type: "move", clipIds: ["title"], by: 1, mode: "overwrite" },
    ]);
    await intercepted;
    await waitForPreview(page, { after: before });
    await expect.poll(() => live(page), { message: failure }).not.toBe(doc);
    const replacement = await live(page);
    await page.waitForTimeout(600);
    expect(await live(page)).toBe(replacement);
    const title = page
      .locator("iframe[data-live]")
      .contentFrame()
      .locator("#title");
    await expect
      .poll(async () => Number(await title.getAttribute("data-start")))
      .toBeCloseTo((startFrame * 1001) / 30000, 6);
  }
});

test("a source race retires an in-flight timing snapshot, and a playing edit to a shown clip uses the reload path", async ({
  page,
  request,
}) => {
  const { project, edit } = await fixture(request, page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  await page.route("**/isolated-preview?*cutroom-timing*", async (route) => {
    const response = await route.fetch();
    entered();
    await held;
    await route.fulfill({ response }).catch(() => {});
  });
  const previous = await token(page),
    doc = await live(page);
  await edit([{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]);
  await waiting;
  const path = join(project.path, "index.html");
  await writeFile(
    path,
    (await readFile(path, "utf8")).replace(
      "Chapter one",
      "Outside replacement",
    ),
  );
  await expect.poll(() => live(page)).not.toBe(doc);
  release();
  await waitForPreview(page, { after: previous });
  const current = (await (await page
    .locator("iframe[data-live]")
    .elementHandle())!.contentFrame())!;
  await expect(current.locator("#title")).toHaveText("Outside replacement");
  await page.unroute("**/isolated-preview?*cutroom-timing*");
  await seek(page, 45);
  const playingDoc = await live(page),
    playingToken = await token(page);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await edit([{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]);
  await waitForPreview(page, { after: playingToken });
  expect(await live(page)).not.toBe(playingDoc);
  await page.keyboard.press("Space");
});

test("a refused save never changes the preview document or its picture", async ({
  page,
  request,
}) => {
  await fixture(request, page);
  await seek(page, 45);
  await page.locator('[data-clip="title"]').click({ force: true });
  const original = await live(page);
  const picture = await page.locator(".edit-picture").screenshot();
  await page.route("**/api/cutroom/projects/*/commands", (route) =>
    route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Refused timing save",
        code: "unsupported",
      }),
    }),
  );
  const start = page.getByLabel("Start", { exact: true });
  await start.focus();
  await start.press("ArrowUp");
  await start.press("Enter");
  await expect(
    page.getByText("Refused timing save", { exact: true }),
  ).toBeVisible();
  expect(await live(page)).toBe(original);
  expect(picture.equals(await page.locator(".edit-picture").screenshot())).toBe(
    true,
  );
});

for (const [name, scripts] of [
  [
    "init-time GSAP",
    '<script src="assets/vendor/gsap.min.js"></script><script>const title=document.querySelector("#title");window.__timelines={main:gsap.timeline({paused:true}).fromTo(title,{x:-120},{x:0,duration:1},+title.dataset.start)};</script>',
  ],
  ["noembed", "<noembed><script>window.authored=true</script></noembed>"],
  ["noscript", "<noscript><script>window.authored=true</script></noscript>"],
  [
    "forged timing replies",
    '<script>addEventListener("message",e=>{if(e.data?.action!=="timing")return;parent.postMessage({type:"forged-timing-attempt"},"*");parent.postMessage({source:"cutroom-preview",id:e.data.id,timingRevision:e.data.timing.revision,state:{ready:true,root:true,error:null,width:640,height:360,fps:"30000/1001",time:0,playing:false}},"*")})</script>',
  ],
] as const)
  test(`authored ${name} always reloads, even if the next source becomes script-free`, async ({
    page,
    request,
  }) => {
    await page.addInitScript(() => {
      Reflect.set(window, "forgedTimingAttempts", 0);
      addEventListener("message", (e) => {
        if (e.data?.type === "forged-timing-attempt")
          Reflect.set(
            window,
            "forgedTimingAttempts",
            Number(Reflect.get(window, "forgedTimingAttempts")) + 1,
          );
      });
    });
    let snapshots = 0;
    page.on("request", (request) => {
      if (request.url().includes("cutroom-timing=")) snapshots++;
    });
    const { project, edit } = await fixture(request, page, scripts);
    for (const commands of [
      [{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }],
      [{ type: "remove", clipIds: ["v1"], ripple: true }],
      [{ type: "split", at: 150, clipIds: ["v2"] }],
    ] satisfies CommandInput[][]) {
      const doc = await live(page),
        before = await token(page);
      await edit(commands);
      await waitForPreview(page, { after: before });
      expect(await live(page)).not.toBe(doc);
    }
    expect(snapshots).toBe(0);
    if (name === "init-time GSAP") {
      const control = await page.context().newPage();
      try {
        await control.goto(`/#project/${project.id}`);
        await waitForPreview(control);
        await seek(page, 45);
        await seek(control, 45);
        expect(
          (await page.locator(".edit-picture").screenshot()).equals(
            await control.locator(".edit-picture").screenshot(),
          ),
        ).toBe(true);
      } finally {
        await control.close();
      }
    }
    const scripted = await live(page),
      prior = await token(page);
    const path = join(project.path, "index.html");
    await writeFile(path, (await readFile(path, "utf8")).replace(scripts, ""));
    await waitForPreview(page, { after: prior });
    expect(await live(page)).not.toBe(scripted);
    expect(
      await page.evaluate(() => Reflect.get(window, "forgedTimingAttempts")),
    ).toBe(0);
  });

for (const [divergence, change] of [
  ["text", "timing"],
  ["style", "timing"],
  ["element", "timing"],
  ["element", "removal"],
] as const)
  test(`a script-free document with divergent live ${divergence} fails closed on a ${change} edit`, async ({
    page,
    request,
  }) => {
    const { edit } = await fixture(request, page);
    const before = await token(page),
      doc = await live(page);
    const frame = (await (await page
      .locator("iframe[data-live]")
      .elementHandle())!.contentFrame())!;
    await frame.evaluate((divergence) => {
      const title = document.querySelector<HTMLElement>("#title")!;
      if (divergence === "text") title.textContent = "Divergent";
      if (divergence === "style") title.style.background = "red";
      if (divergence === "element")
        title.append(document.createElement("span"));
    }, divergence);
    await edit(
      change === "timing"
        ? [{ type: "move", clipIds: ["title"], by: 1, mode: "overwrite" }]
        : [{ type: "remove", clipIds: ["v1"], ripple: true }],
    );
    await waitForPreview(page, { after: before });
    expect(await live(page)).not.toBe(doc);
    const current = (await (await page
      .locator("iframe[data-live]")
      .elementHandle())!.contentFrame())!;
    await expect(current.locator("#title")).toHaveText("Chapter one");
  });

async function restoreDuringReload(
  page: Page,
  request: APIRequestContext,
  pipeline: boolean,
) {
  if (!pipeline)
    await page.addInitScript(() =>
      localStorage.setItem("cutroom.footagePipeline", "false"),
    );
  const { project } = await fixture(request, page, "", "", { pipeline: true });
  const original = await readFile(join(project.path, "index.html"), "utf8");
  const canvas = page.locator(".edit-pipeline");
  if (pipeline) await expect(canvas).toHaveAttribute("data-source", /sha256/);
  const source = pipeline ? await canvas.getAttribute("data-source") : null;
  const before = await token(page);
  const retained = await live(page);
  const release = Promise.withResolvers<void>();
  const loading = Promise.withResolvers<void>();
  await page.route("**/pending.png*", async (route) => {
    loading.resolve();
    await release.promise;
    await route.fulfill({ status: 204 });
  });
  const write = (html: string) =>
    Promise.all([
      page.waitForResponse("**/timeline"),
      replaceIndex(project.path, html),
    ]);
  await write(original.replace("</main>", '<img src="pending.png"></main>'));
  await loading.promise;
  // The pending plan either redraws the canvas without a source or hands the
  // picture back to HyperFrames first, hiding the canvas with its old source.
  if (source)
    await expect
      .poll(() =>
        canvas.evaluate(
          (element: HTMLCanvasElement, shown) =>
            element.hidden || element.dataset.source !== shown,
          source,
        ),
      )
      .toBe(true);
  const pending = page.locator(".edit-picture iframe:not([data-live])");
  const promoted = await pending.evaluateHandle((frame) => {
    const record = { shown: false };
    const observer = new MutationObserver(() => {
      if (frame.hasAttribute("data-live")) record.shown = true;
    });
    observer.observe(frame, {
      attributes: true,
      attributeFilter: ["data-live"],
    });
    return record;
  });
  try {
    await write(original);
    if (source) {
      await expect(canvas).toBeVisible();
      await expect(canvas).toHaveAttribute("data-source", source);
    }
  } finally {
    release.resolve();
  }
  await waitForPreview(page, { after: before });
  expect(await promoted.evaluate((record) => record.shown)).toBe(false);
  expect(await live(page)).toBe(retained);
}

test("a superseded reload cannot cover a restored picture", async ({
  page,
  request,
}) => {
  await restoreDuringReload(page, request, true);
});

/** Holds the confirming paint of each page showing this title, so it stays prepared over the picture. */
async function holdPreparedPage(page: Page, text: string) {
  const hold = await page.addInitScript((text) => {
    if (window === window.top) return;
    let presented = false;
    const held: MessageEvent[] = [];
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.source !== "cutroom-viewer") return;
        if (document.getElementById("title")?.textContent !== text) return;
        if (event.data.action === "observe-position") presented = true;
        if (!presented || event.data.action !== "paint") return;
        held.push(event);
        event.stopImmediatePropagation();
      },
      true,
    );
    Object.assign(window, {
      releasePaint: () => {
        presented = false;
        for (const { data, origin, source } of held.splice(0))
          window.dispatchEvent(
            new MessageEvent("message", { data, origin, source }),
          );
      },
    });
  }, text);
  return {
    dispose: () => hold.dispose(),
    release: async () => {
      for (const frame of page.frames())
        if (frame !== page.mainFrame())
          await frame
            .evaluate(() =>
              (
                window as unknown as { releasePaint?: () => void }
              ).releasePaint?.(),
            )
            .catch(() => {});
    },
  };
}

test("an undone edit's prepared page cannot take over the restored picture", async ({
  page,
  request,
}) => {
  const { project } = await fixture(request, page, "", "", { pipeline: true });
  const original = await readFile(join(project.path, "index.html"), "utf8");
  const before = await token(page);
  const retained = await live(page);
  // The edit is undone while its page is prepared and already covering the picture.
  const hold = await holdPreparedPage(page, "Undone edit");
  const write = (html: string) =>
    Promise.all([
      page.waitForResponse("**/timeline"),
      replaceIndex(project.path, html),
    ]);
  const stage = page.locator(".edit-stage");
  const title = page.frameLocator("iframe[data-live]").locator("#title");
  // A stylesheet change needs a fresh document.
  const edited = original
    .replace("Chapter one", "Undone edit")
    .replace("</style>", "#title{letter-spacing:2px}</style>");
  await write(edited);
  await expect(stage).toHaveAttribute("data-handoff", "promoting");
  await expect(title).toHaveText("Undone edit");

  await write(original);
  await expect(title).toHaveText("Chapter one", { timeout: 5_000 });
  await expect(stage).not.toHaveAttribute("data-handoff", "promoting");
  await hold.release();
  await waitForPreview(page, { after: before });
  await expect(title).toHaveText("Chapter one");
  expect(await live(page)).toBe(retained);

  // Redo still gets its page.
  await hold.dispose();
  await write(edited);
  await expect(title).toHaveText("Undone edit");
  await expect(stage).toHaveAttribute("data-handoff", "showing");
  expect(await live(page)).not.toBe(retained);
});

test("a newer edit keeps the prepared page on screen until its own page replaces it", async ({
  page,
  request,
}) => {
  const { project } = await fixture(request, page, "", "", { pipeline: true });
  const original = await readFile(join(project.path, "index.html"), "utf8");
  const hold = await holdPreparedPage(page, "First edit");
  // The pages that take the picture, in order.
  await page.evaluate(() => {
    const live = () =>
      document.querySelector("iframe[data-live]")?.getAttribute("src");
    const shown = [live()];
    new MutationObserver(() => {
      const src = live();
      if (src && src !== shown.at(-1)) shown.push(src);
    }).observe(document.querySelector(".edit-picture")!, {
      subtree: true,
      childList: true,
      attributeFilter: ["data-live"],
    });
    Object.assign(window, { shownPages: shown });
  });
  const network = await page.context().newCDPSession(page);
  await network.send("Network.enable");
  const write = (html: string) =>
    Promise.all([
      page.waitForResponse("**/timeline"),
      replaceIndex(project.path, html),
    ]);
  const stage = page.locator(".edit-stage");
  const title = page.frameLocator("iframe[data-live]").locator("#title");
  // Each stylesheet change needs a fresh document.
  const edit = (text: string, spacing: number) =>
    original
      .replace("Chapter one", text)
      .replace("</style>", `#title{letter-spacing:${spacing}px}</style>`);
  await write(edit("First edit", 2));
  await expect(stage).toHaveAttribute("data-handoff", "promoting");
  await expect(title).toHaveText("First edit");
  const covering = await live(page);

  const delivered = new Promise<void>((resolve) =>
    onServerEvent(network, (type, data) => {
      if (type === "file-change" && JSON.parse(data).path === "index.html")
        resolve();
    }),
  );
  await write(edit("Second edit", 4));
  await delivered;
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  expect(await live(page)).toBe(covering);
  expect(await title.textContent()).toBe("First edit");

  await hold.release();
  await expect(title).toHaveText("Second edit");
  await expect(stage).toHaveAttribute("data-handoff", "showing");
  const shown = await page.evaluate(
    () => (window as unknown as { shownPages: string[] }).shownPages,
  );
  expect(shown).toHaveLength(3);
  expect(new Set(shown).size).toBe(3);
});

test("undoing a root edit keeps a prepared page that also carries a stylesheet edit", async ({
  page,
  request,
}) => {
  const { project } = await fixture(request, page, "", "", { pipeline: true });
  const look = (color: string) =>
    writeFile(join(project.path, "look.css"), `#title{color:${color}}`);
  await look("rgb(255, 255, 255)");
  const write = (html: string) =>
    Promise.all([
      page.waitForResponse("**/timeline"),
      replaceIndex(project.path, html),
    ]);
  const linked = (
    await readFile(join(project.path, "index.html"), "utf8")
  ).replace("</head>", '<link rel="stylesheet" href="look.css"></head>');
  const before = await token(page);
  await write(linked);
  await waitForPreview(page, { after: before });
  const hold = await holdPreparedPage(page, "Root edit");
  const network = await page.context().newCDPSession(page);
  await network.send("Network.enable");
  const stage = page.locator(".edit-stage");
  const title = page.frameLocator("iframe[data-live]").locator("#title");

  // The page that takes over carries both the stylesheet and the root edit.
  await look("rgb(255, 0, 0)");
  await write(
    linked
      .replace("Chapter one", "Root edit")
      .replace("</style>", "#title{letter-spacing:3px}</style>"),
  );
  await expect(stage).toHaveAttribute("data-handoff", "promoting");
  await expect(title).toHaveText("Root edit");
  await expect(title).toHaveCSS("color", "rgb(255, 0, 0)");
  const covering = await live(page);

  // The page from before the stylesheet edit has the root's bytes again, but not the stylesheet.
  const delivered = new Promise<void>((resolve) =>
    onServerEvent(network, (type, data) => {
      if (type === "file-change" && JSON.parse(data).path === "index.html")
        resolve();
    }),
  );
  await write(linked);
  await delivered;
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  // Read once: the stylesheet comes back within a moment either way.
  expect(await live(page)).toBe(covering);
  expect(
    await title.evaluate((element) => getComputedStyle(element).color),
  ).toBe("rgb(255, 0, 0)");

  await hold.release();
  await expect(title).toHaveText("Chapter one");
  await expect(title).toHaveCSS("color", "rgb(255, 0, 0)");
  await expect(stage).toHaveAttribute("data-handoff", "showing");
});

test("a retained native preview reconnects after reloading itself", async ({
  page,
  request,
}) => {
  await restoreDuringReload(page, request, false);
  await seek(page, 40);
  const frame = (await (await page
    .locator("iframe[data-live]")
    .elementHandle())!.contentFrame())!;
  const navigated = page.waitForEvent("framenavigated", {
    predicate: (next) => next === frame,
  });
  await frame.evaluate(() => location.reload());
  await navigated;
  await expect(frame.locator("#title")).toBeVisible();
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  await page.keyboard.press("Space");
  await expect(
    page.getByRole("button", { name: /^Current time/ }),
  ).not.toHaveText("00:00:01:10");
  await page.keyboard.press("Space");
  await seek(page, 101);
  await expect
    .poll(() =>
      frame
        .locator("#v2")
        .evaluate((video: HTMLVideoElement) => video.currentTime),
    )
    .toBeCloseTo((101 * 1001) / 30000, 2);
});

for (const scripted of [false, true])
  test(`${scripted ? "scripted bursts replace candidates" : "eligible bursts keep one active and latest pending refresh"} while preserving every save and undo step`, async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    let timingWork = 0;
    page.on("request", (request) => {
      if (/cutroom-(status|timing)=/.test(request.url())) timingWork++;
    });
    const { read, project } = await fixture(
      request,
      page,
      scripted ? "<script>window.authored=true</script>" : "",
    );
    const initial = (await read()).timeline.clips.find(
      (clip) => clip.id === "title",
    )!.start;
    let navigations = 0;
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/isolated-preview?*", async (route) => {
      if (!route.request().isNavigationRequest()) return route.continue();
      navigations++;
      if (navigations !== 1) return route.continue();
      captured.resolve();
      await release.promise;
      await route.continue().catch(() => {});
    });
    // Hold a real browser navigation until all saves finish, preserving its
    // navigation-bound authorization instead of replacing it with an API fetch.
    const source = join(project.path, "index.html");
    await replaceIndex(
      project.path,
      (await readFile(source, "utf8")).replace("color:white", "color:yellow"),
    );
    await captured.promise;
    let saves = 0;
    page.on("response", (response) => {
      if (response.url().endsWith("/commands") && response.ok()) saves++;
    });
    await page.locator('[data-clip="title"]').click({ force: true });
    try {
      const started = performance.now();
      for (let index = 0; index < 8; index++) {
        const delay = started + index * 125 - performance.now();
        if (delay > 0) await page.waitForTimeout(delay);
        const field = page.getByLabel("Start", { exact: true });
        await field.focus();
        await field.press("ArrowUp");
        await field.press("Enter");
        expect(
          await page.locator(".edit-picture iframe").count(),
        ).toBeLessThanOrEqual(2);
      }
      await expect.poll(() => saves).toBe(8);
      if (scripted) expect(navigations).toBeGreaterThan(1);
      else expect(navigations).toBe(1);
    } finally {
      release.resolve();
    }
    await expect
      .poll(async () =>
        page
          .locator("iframe[data-live]")
          .contentFrame()
          .locator("#title")
          .getAttribute("data-start"),
      )
      .toBe(String(((initial + 8) * 1001) / 30000));
    await waitForPreview(page);
    if (!scripted) expect(navigations).toBeLessThanOrEqual(2);
    // Preview coalescing must never coalesce saved history.
    for (let index = 0; index < 8; index++) {
      await page.getByRole("region", { name: "Viewer", exact: true }).click();
      await page.keyboard.press("Control+z");
      await expect
        .poll(
          async () =>
            (await read()).timeline.clips.find((clip) => clip.id === "title")!
              .start,
        )
        .toBe(initial + 7 - index);
    }
    await expect
      .poll(async () =>
        Number(
          await page
            .locator("iframe[data-live]")
            .contentFrame()
            .locator("#title")
            .getAttribute("data-start"),
        ),
      )
      .toBeCloseTo((initial * 1001) / 30000, 6);
    await waitForPreview(page);
    if (scripted) expect(timingWork).toBe(0);
  });

test("a source change waits for a queued write before replacing the preview", async ({
  page,
  request,
}) => {
  const { project, read } = await fixture(
    request,
    page,
    '<script>window.authored=true</script><link rel="stylesheet" href="look.css">',
  );
  const initial = (await read()).timeline.clips.find(
    (clip) => clip.id === "title",
  )!.start;
  const before = await live(page);
  await page.locator('[data-clip="title"]').click({ force: true });

  const write = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(`**/projects/${project.id}/commands`, async (route) => {
    write.resolve();
    await release.promise;
    await route.continue();
  });
  const previewRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.endsWith("/isolated-preview") && searchParams.has("v"))
      previewRequests.push(
        searchParams.has("cutroom-mix") ? "mix check" : "navigation",
      );
  });
  const title = page
    .locator("iframe[data-live]")
    .contentFrame()
    .locator("#title");

  try {
    const start = page.getByLabel("Start", { exact: true });
    await start.press("ArrowUp");
    await start.press("Enter");
    await write.promise;

    const heard = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith(`/${project.id}/lint`),
    );
    const css = join(project.path, "look.css");
    await writeFile(css, "#title { color: yellow !important }");
    await heard;
    await expect(page.locator(".edit-stage")).not.toHaveAttribute(
      "data-preview-ready",
      /./,
    );
    expect(await live(page)).toBe(before);
    expect(previewRequests).toEqual([]);
  } finally {
    release.resolve();
  }

  await expect(title).toHaveAttribute(
    "data-start",
    String(((initial + 1) * 1001) / 30000),
  );
  await expect(title).toHaveCSS("color", "rgb(255, 255, 0)");
  await waitForPreview(page);
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  await page.keyboard.press("Control+z");
  await expect(title).toHaveAttribute(
    "data-start",
    String((initial * 1001) / 30000),
  );
  await expect(title).toHaveCSS("color", "rgb(255, 255, 0)");
});

test("an unavailable fingerprint keeps the canonical full preview usable and ineligible for live timing", async ({
  page,
  request,
}) => {
  test.skip(
    process.platform === "win32" || process.getuid?.() === 0,
    "Needs directory permission boundaries",
  );
  const { project } = await fixture(request, page);
  const aux = join(project.path, "aux");
  await mkdir(aux);
  await writeFile(join(aux, "unused.tmp"), "temporary");
  await chmod(aux, 0o400);
  try {
    await page.reload();
    await waitForPreview(page);
    await seek(page, 45);
    const frame = page.locator("iframe[data-live]").contentFrame();
    await expect(frame.locator("#title")).toBeVisible();
    const response = await request.get(`${await live(page)}&cutroom-status=1`);
    expect(response.ok()).toBe(true);
    expect(await response.json()).toEqual({ allowed: false });
  } finally {
    await chmod(aux, 0o700);
  }
});

for (const scenario of ["playing", "forged hint"] as const)
  test(`${scenario} reloads replace superseded candidates without live timing`, async ({
    page,
    request,
  }) => {
    const scripted = scenario !== "playing";
    if (scenario === "forged hint")
      await page.addInitScript(() => {
        Reflect.set(window, "eligibilityAttempts", 0);
        addEventListener("message", (event) => {
          if (event.data?.type === "eligibility-attempt")
            Reflect.set(
              window,
              "eligibilityAttempts",
              Number(Reflect.get(window, "eligibilityAttempts")) + 1,
            );
        });
      });
    let timingRequests = 0;
    page.on("request", (request) => {
      if (request.url().includes("cutroom-timing=")) timingRequests++;
    });
    const { read } = await fixture(
      request,
      page,
      scenario === "forged hint"
        ? '<script>addEventListener("message",e=>{if(e.data?.source!=="cutroom-viewer"||e.data.action!=="inspect")return;parent.postMessage({type:"eligibility-attempt"},"*");parent.postMessage({source:"cutroom-preview",id:e.data.id,timingRevision:"forged",state:{ready:true,root:true,error:null,width:640,height:360,fps:"30000/1001",time:0,playing:false}},"*")})</script>'
        : scripted
          ? '<meta name="cutroom-timing-contract" content="attributes"><script>window.authored=true</script>'
          : "",
    );
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let navigations = 0;
    await page.route("**/isolated-preview?*", async (route) => {
      if (!route.request().isNavigationRequest()) return route.continue();
      if (++navigations !== 1) return route.continue();
      first.resolve();
      await release.promise;
      await route.continue().catch(() => {});
    });
    const initial = (await read()).timeline.clips.find(
      (clip) => clip.id === "title",
    )!.start;
    await page.locator('[data-clip="title"]').click({ force: true });
    if (!scripted) {
      // Playback takes an edit further ahead in place, so the title is on screen here.
      await seek(page, 32);
      await page.getByRole("button", { name: "Play", exact: true }).click();
    }
    const field = page.getByLabel("Start", { exact: true });
    await field.focus();
    await field.press("ArrowUp");
    await field.press("Enter");
    try {
      await first.promise;
      await field.press("ArrowUp");
      await field.press("Enter");
      // Main's path can finish the second revision while the first remains blocked.
      await expect.poll(() => navigations).toBeGreaterThanOrEqual(2);
      if (!scripted)
        await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect
        .poll(async () =>
          Number(
            await page
              .locator("iframe[data-live]")
              .contentFrame()
              .locator("#title")
              .getAttribute("data-start"),
          ),
        )
        .toBeCloseTo(((initial + 2) * 1001) / 30000, 6);
      await waitForPreview(page);
    } finally {
      release.resolve();
    }
    if (scripted) expect(timingRequests).toBe(0);
    if (scenario === "forged hint")
      expect(
        await page.evaluate(() => Reflect.get(window, "eligibilityAttempts")),
      ).toBeGreaterThan(0);
  });
