import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";
import sharp from "sharp";
import { ProjectSchema } from "../src/shared/project";
import {
  TimelineViewSchema,
  type CommandInput,
} from "../src/shared/timeline/schema";
import { menuRow } from "./menus";
import { seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";

const roles = ["camera", "screen"] as const;

async function linkedTake(
  request: APIRequestContext,
  baseURL: string | undefined,
) {
  const headers = { origin: new URL(baseURL!).origin };
  const { id, path } = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        headers,
        data: { name: "Linked take", width: 640, height: 360, duration: 18 },
      })
    ).json(),
  );
  const api = `/api/cutroom/projects/${id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  const edit = async (commands: CommandInput[]) => {
    const result = await request.post(`${api}/commands`, {
      headers,
      data: {
        composition: "index.html",
        expectedRevision: (await read()).revision,
        label: "Set up linked footage",
        commands,
      },
    });
    await expect(result).toBeOK();
  };
  for (const role of roles)
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${role === "camera" ? "red" : "blue"}:s=640x360:r=30:d=18`,
      "-c:v",
      "libx264",
      "-movflags",
      "faststart",
      join(path, `${role}.mp4`),
    ]);
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=f=270:d=18",
    join(path, "sound.m4a"),
  ]);
  await edit([
    ...roles.map((role, track): CommandInput => ({
      type: "insert",
      track,
      at: 0,
      clip: {
        kind: "video",
        src: `${role}.mp4`,
        muted: true,
        duration: 540,
        id: role,
      },
    })),
    {
      type: "insert",
      track: 2,
      at: 0,
      clip: { kind: "audio", src: "sound.m4a", duration: 540, id: "sound" },
    },
    { type: "link", clipIds: [...roles, "sound"] },
    { type: "setTrack", index: 2, volume: 0.8 },
  ]);
  await edit([
    ...roles.map((role): CommandInput => ({
      type: "setSource",
      role,
      src: `${role}.mp4`,
    })),
    { type: "setScene", from: 0, to: 390, scene: "screen" },
    { type: "setScene", from: 390, to: 540, scene: "camera" },
  ]);
  return { id, read, edit };
}

async function playingCamera(
  page: Page,
  request: APIRequestContext,
  baseURL: string | undefined,
) {
  const { id, read, edit } = await linkedTake(request, baseURL);
  await page.goto(`/#project/${id}`);
  await waitForPreview(page, { timing: true });
  const live = page.locator("iframe[data-live]");
  const first = await live.getAttribute("src");
  const picture = page.locator(".edit-picture");
  const shot = async (role: (typeof roles)[number]) => {
    await expect
      .poll(async () => {
        const [red, , blue] = await sharp(await picture.screenshot())
          .resize(1, 1)
          .removeAlpha()
          .raw()
          .toBuffer();
        return role === "camera" ? red! - blue! : blue! - red!;
      })
      .toBeGreaterThan(160);
  };
  await shot("screen");
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(page.locator(".edit-timecode button")).not.toHaveText(
    "00:00:00:00",
  );
  await page.keyboard.press("1");
  await shot("camera");
  await expect(live).toHaveAttribute("src", first!);
  return { read, edit, live, first, shot, play };
}

async function disableGpu(page: Page) {
  await (await menuRow(page, "Project", "Settings")).click();
  await page
    .getByRole("checkbox", { name: "Draw footage on the GPU" })
    .uncheck();
  await page.keyboard.press("Escape");
}

test("a playing linked shot and Undo keep the page; after setting In, GPU off restores a seekable picture", async ({
  page,
  request,
  baseURL,
}) => {
  const { read, live, first, shot, play } = await playingCamera(
    page,
    request,
    baseURL,
  );
  await page
    .getByRole("application", { name: "Picture" })
    .click({ delay: 100 });
  await expect(page.locator(".inspector-clip strong")).toHaveText("camera.mp4");
  await expect(page.locator(".edit-select-outline")).toHaveAttribute(
    "data-outlined",
    "camera",
  );
  await page.keyboard.press("Space");
  await page.keyboard.press("Control+z");
  await shot("screen");
  await expect(live).toHaveAttribute("src", first!);
  await seekFrame(page, 60);
  await page.keyboard.press("i");
  await expect.poll(async () => (await read()).timeline.range.in).toBe(60);
  await disableGpu(page);
  await expect(live).not.toHaveAttribute("src", first!);
  await waitForPreview(page);
  await seekFrame(page, 360);
  await shot("screen");
  await play.click();
  await shot("camera");
});

test("Undo while a playing split's replacement is still loading keeps the playing page", async ({
  page,
  request,
  baseURL,
}) => {
  const { read, live, first, shot } = await playingCamera(
    page,
    request,
    baseURL,
  );
  const before = (await read()).revision;
  const documents = new Set<string>();
  page.on("request", (sent) => {
    const url = new URL(sent.url());
    if (url.searchParams.has("document"))
      documents.add(url.searchParams.get("v")!);
  });
  // The split's replacement arrives slowly, so it is still loading when Undo comes. A
  // navigation's redirect is not reliably routed, so hold the first request too.
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(
    (url) =>
      (url.pathname.endsWith("/isolated-preview") ||
        url.pathname.endsWith("/preview")) &&
      url.searchParams.has("document"),
    async (route) => {
      await held;
      await route.continue().catch(() => {});
    },
  );
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-handoff",
    "loading",
  );
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).revision).toBe(before);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-handoff",
    "showing",
  );
  release();
  await expect(live).toHaveAttribute("src", first!);
  await shot("camera");
  expect(documents.size).toBe(1);
});

test("a second split while the first split's replacement loads asks for its own page at once", async ({
  page,
  request,
  baseURL,
}) => {
  const { read, live, first } = await playingCamera(page, request, baseURL);
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(
    (url) =>
      (url.pathname.endsWith("/isolated-preview") ||
        url.pathname.endsWith("/preview")) &&
      url.searchParams.has("document"),
    async (route) => {
      await held;
      await route.continue().catch(() => {});
    },
  );
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-handoff",
    "loading",
  );
  const split = (await read()).revision;
  const timecode = page.locator(".edit-timecode button");
  const at = await timecode.textContent();
  await expect(timecode).not.toHaveText(at!);
  const asked: string[] = [];
  page.on("request", (sent) => {
    const url = new URL(sent.url());
    if (url.searchParams.has("document")) asked.push("page");
    else if (url.searchParams.has("cutroom-mix")) asked.push("mix check");
  });
  await page.keyboard.press("Control+Backslash");
  await expect.poll(async () => (await read()).revision).not.toBe(split);
  // An edit that is not a return to the playing page's bytes keeps the path it had before.
  await expect.poll(() => asked[0]).toBe("page");
  release();
  await expect(live).not.toHaveAttribute("src", first!);
});

test("Play retries a failed GPU-off replacement without showing the old Screen shot", async ({
  page,
  request,
  baseURL,
}) => {
  const { live, first, shot, play } = await playingCamera(
    page,
    request,
    baseURL,
  );
  await page.keyboard.press("Space");
  await page.evaluate(() => {
    const json = Response.prototype.json;
    Response.prototype.json = async function () {
      if (!this.url.includes("cutroom-status=1")) return json.call(this);
      Response.prototype.json = json;
      throw new Error("Replacement status unavailable");
    };
  });
  await disableGpu(page);
  await expect(
    page.getByText("Replacement status unavailable", { exact: true }),
  ).toBeVisible();
  await expect(live).toBeHidden();
  const clock = page.locator(".edit-timecode button");
  const stopped = await clock.innerText();
  await play.click();
  await expect(live).not.toHaveAttribute("src", first!);
  await shot("camera");
  await expect(clock).not.toHaveText(stopped);
});

for (const playing of [false, true]) {
  test(
    playing
      ? "GPU off restores the saved Camera and level during playback after a reported mix failure"
      : "Play loads the saved Camera and level after a reported mix failure then GPU off",
    async ({ page, request, baseURL }) => {
      const { edit, live, first, shot, play } = await playingCamera(
        page,
        request,
        baseURL,
      );
      if (!playing) await page.keyboard.press("Space");
      const restore = await page.evaluateHandle(() => {
        const browser: Window = window;
        const fetch = browser.fetch;
        browser.fetch = (input, init) =>
          String(input).includes("cutroom-mix=1")
            ? Promise.resolve(new Response(null, { status: 503 }))
            : fetch(input, init);
        return () => (browser.fetch = fetch);
      });
      await edit([{ type: "setTrack", index: 2, volume: 0.4 }]);
      await expect(
        page.getByText("The preview could not be updated (HTTP 503)."),
      ).toBeVisible();
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-handoff",
        "showing",
      );
      await restore.evaluate((reset) => {
        reset();
      });
      await disableGpu(page);
      await expect(live).toBeHidden();
      const clock = page.locator(".edit-timecode button");
      const stopped = await clock.innerText();
      if (!playing) await play.click();
      await expect(live).not.toHaveAttribute("src", first!);
      await shot("camera");
      await expect(
        live.contentFrame().locator('hf-audio-group[data-cutroom-track="2"]'),
      ).toHaveAttribute("data-volume", "0.4");
      await expect(clock).not.toHaveText(stopped);
      await expect(play).toHaveAttribute("aria-pressed", "true");
      const resumed = await clock.innerText();
      await expect(clock).not.toHaveText(resumed);
    },
  );
}

test("a live Camera switch, track gain and combined restore keep one playing document", async ({
  page,
  request,
  baseURL,
}) => {
  const { edit, live, shot } = await playingCamera(page, request, baseURL);
  const group = live
    .contentFrame()
    .locator('hf-audio-group[data-cutroom-track="2"]');
  const origin = () => group.evaluate(() => performance.timeOrigin);
  const loaded = await origin();
  await edit([{ type: "setTrack", index: 2, volume: 0.4 }]);
  await expect(group).toHaveAttribute("data-volume", "0.4");
  await shot("camera");
  expect(await origin()).toBe(loaded);
  await edit([
    { type: "setTrack", index: 2, volume: 0.8 },
    { type: "setScene", from: 0, to: 390, scene: "screen" },
  ]);
  await expect(group).toHaveAttribute("data-volume", "0.8");
  await shot("screen");
  expect(await origin()).toBe(loaded);
  await edit([{ type: "setClip", clipId: "sound", volume: 0.6 }]);
  await expect.poll(origin).not.toBe(loaded);
});

test("restoring a linked scene in Script keeps the preview and plays the restored shot", async ({
  page,
  request,
  baseURL,
}) => {
  const { id, edit } = await linkedTake(request, baseURL);
  // Leave a two-second shot between two cuts. Removing its word removes all three linked clips.
  await edit([
    {
      type: "removeRanges",
      ripple: true,
      ranges: [
        { from: 60, to: 66 },
        { from: 126, to: 132 },
      ],
    },
  ]);
  const imported = await request.post(
    `/api/cutroom/projects/${id}/transcripts/import`,
    {
      headers: { origin: new URL(baseURL!).origin },
      data: {
        mediaPath: "sound.m4a",
        words: [
          { id: "one", text: "Before", start: 0.1, end: 1.9 },
          { id: "two", text: "Detail", start: 2.2, end: 4.2 },
          { id: "three", text: "After", start: 4.4, end: 5.8 },
        ],
      },
    },
  );
  await expect(imported).toBeOK();
  await page.goto(`/#project/${id}`);
  await waitForPreview(page, { timing: true });
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const panel = page.getByRole("region", { name: "Script editor" });
  const word = panel.getByRole("button", { name: "Detail", exact: true });
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  const before = await stage.getAttribute("data-preview-ready");
  await word.click();
  await panel.getByRole("button", { name: "Cut", exact: true }).click();
  await expect(word).toHaveClass(/word-cut/);
  await waitForPreview(page, { timing: true, after: before });

  const live = page.locator("iframe[data-live]");
  const original = await live.getAttribute("src");
  const shot = live
    .contentFrame()
    .locator(':is(video,audio)[data-start="2"][data-media-start="2.2"]');
  await expect(shot).toHaveCount(0);
  await word.click();
  await panel.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(word).not.toHaveClass(/word-cut/);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(shot).toHaveCount(3);
  expect(await live.getAttribute("src")).toBe(original);
  await expect(stage).toHaveAttribute("data-pipeline", "on");
});
