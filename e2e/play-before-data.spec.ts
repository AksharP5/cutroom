import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("Play before the sound has loaded starts it from the playhead", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Play before data",
          width: 640,
          height: 360,
          duration: 3,
        },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anoisesrc=duration=300:seed=1",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    "-movflags",
    "+faststart",
    join(project.path, "voice.m4a"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="3"><audio id="voice" src="voice.m4a" data-start="0" data-duration="2" data-media-start="250" data-track-index="0"></audio></main></body></html>',
  );
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // The file opens, so the clip knows its length, but the sound at its start is still on the way:
  // it lies past what the server sends in its first answer.
  await page.route("**/voice.m4a*", async (route) => {
    if (!/^bytes=0-/.test((await route.request().headerValue("range")) ?? ""))
      await held;
    await route.continue();
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const player = page.locator("iframe[data-live]").contentFrame();
  const voice = player.locator("#voice");
  await voice.evaluate((voice: HTMLMediaElement) => {
    const frame: Window & {
      __player?: { play(): void };
      startedFrom?: number;
    } = window;
    voice.addEventListener(
      "playing",
      () => (frame.startedFrom = voice.currentTime),
      { once: true },
    );
    const runtime = frame.__player;
    if (!runtime) throw new Error("The playback runtime is missing.");
    // The editor's own work right after Play keeps the page busy before the first frame.
    const play = runtime.play.bind(runtime);
    runtime.play = () => {
      play();
      const until = performance.now() + 100;
      while (performance.now() < until);
    };
  });
  const liveTime = () =>
    voice.evaluate(() => {
      const frame: Window & { __player?: { getTime(): number } } = window;
      return frame.__player?.getTime() ?? -1;
    });

  // Someone who looks around before pressing Play still hears the start.
  await voice.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 9_000;
  });
  expect(
    await voice.evaluate(
      (voice: HTMLMediaElement) =>
        voice.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  // Nothing can sound yet, so the playhead waits where Play was pressed.
  await page.waitForTimeout(300);
  expect(await liveTime()).toBeLessThan(0.01);

  release();
  await expect.poll(liveTime).toBeGreaterThan(0.5);
  // The sound starts at the clip's first sample, not where the clock would have run on to.
  expect(
    await voice.evaluate(() => {
      const frame: Window & { startedFrom?: number } = window;
      return frame.startedFrom;
    }),
  ).toBeLessThan(250.01);
});

const silent = (script = "") =>
  `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="10"><h1 id="title" class="clip" data-start="0" data-duration="10" data-track-index="0">Title</h1></main>${script}</body></html>`;

for (const [reading, url] of [
  ["the project list is", "**/api/cutroom/projects"],
  ["the timeline is", "**/timeline-open"],
] as const)
  test(`Space while ${reading} still being read plays the project once it opens`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Early Space", width: 640, height: 360, duration: 10 },
        })
      ).json(),
    );
    await writeFile(join(project.path, "index.html"), silent());
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(url, async (route) => {
      await held;
      await route.continue();
    });
    const asked = page.waitForRequest(url);
    await page.goto(`/#project/${project.id}`);
    await asked;
    await page.keyboard.press("Space");
    release();
    await waitForPreview(page);
    await expect(
      page.getByRole("button", { name: "Play", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
  });

for (const [key, loading, url] of [
  ["Space", "preview is still loading", "**/isolated-preview?*Cut.html*"],
  ["l", "preview is still loading", "**/isolated-preview?*Cut.html*"],
  ["l", "clips are still being read", "**/timeline?composition=Cut.html"],
] as const)
  test(`${key} plays another timeline opened while its ${loading}`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: {
            name: "Two timelines",
            width: 640,
            height: 360,
            duration: 10,
          },
        })
      ).json(),
    );
    await writeFile(join(project.path, "index.html"), silent());
    const duplicated = await request.post(
      `/api/cutroom/projects/${project.id}/timelines/duplicate`,
      { data: { name: "Cut" } },
    );
    expect(duplicated.ok()).toBe(true);
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(url, async (route) => {
      await held;
      await route.continue();
    });
    const media = page.getByRole("region", { name: "Media", exact: true });
    await media.getByRole("button", { name: /^Compositions/ }).click();
    const asked = page.waitForRequest(url);
    await media.locator('[data-path="Cut.html"]').dblclick();
    await asked;
    await page.keyboard.press(key);
    release();
    const time = page.getByRole("button", { name: /^Current time/ });
    await expect(time).toHaveText(/^00:00:0[1-9]/);
    await expect(
      page.getByRole("button", { name: "Play", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
  });

test("Space on a preview that failed to start does not play it once the file is repaired", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Repaired", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  const file = join(project.path, "index.html");
  await writeFile(
    file,
    silent(
      '<script>window.__hf ??= {}; window.__hf.buildReady = { main: Promise.reject(new Error("Scene setup rejected")) };</script>',
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.getByText(/The preview failed to start/).first(),
  ).toBeVisible();
  await page.keyboard.press("Space");
  await writeFile(file, silent());
  await waitForPreview(page);
  const play = page.getByRole("button", { name: "Play", exact: true });
  // Read once: a preview that did play would stop by itself at the end.
  expect(await play.getAttribute("aria-pressed")).toBe("false");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
});

// A host that streams the rest of a file for an open range, as plain static servers do. A played
// track that has buffered enough keeps its response open, so six of them hold every connection
// and the voice gets no data until the hold frees them.
test("Play at a clip that has no data, after other tracks have played, starts it", async ({
  page,
  baseURL,
}, testInfo) => {
  const ffmpeg = (...args: string[]) =>
    promisify(execFile)("ffmpeg", ["-v", "error", ...args]);
  const piece = testInfo.outputPath("piece.m4a");
  const take = testInfo.outputPath("take.m4a");
  await ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "anoisesrc=duration=10:seed=2",
    "-ac",
    "2",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    piece,
  );
  // Five minutes: longer than the browser buffers ahead of a paused track.
  await ffmpeg(
    "-stream_loop",
    "29",
    "-i",
    piece,
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    take,
  );
  const music = [1, 2, 3, 4, 5, 6]
    .map(
      (track) =>
        `<audio id="music-${track}" src="music-${track}.m4a" data-start="0" data-duration="60" data-media-start="0" data-track-index="${track}"></audio>`,
    )
    .join("");
  const document = `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="60">${music}<audio id="voice" src="voice.m4a" data-start="20" data-duration="2" data-media-start="200" data-track-index="0"></audio></main><script src="${baseURL}/api/runtime.js"></script></body></html>`;
  const { size } = await stat(take);
  const host = createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(document);
      return;
    }
    const start = Number(
      /^bytes=(\d+)-/.exec(request.headers.range ?? "")?.[1] ?? 0,
    );
    response.writeHead(start > 0 ? 206 : 200, {
      "content-type": "audio/mp4",
      "accept-ranges": "bytes",
      "content-length": size - start,
      ...(start > 0
        ? { "content-range": `bytes ${start}-${size - 1}/${size}` }
        : {}),
    });
    const body = createReadStream(take, { start });
    response.on("close", () => body.destroy());
    body.pipe(response);
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  const address = host.address();
  if (!address || typeof address === "string")
    throw new Error("The media host has no TCP address.");
  try {
    await page.goto(`http://127.0.0.1:${address.port}/`);
    const player = (action: "play" | "pause" | "time" | number) =>
      page.evaluate((action) => {
        const frame: Window & {
          __player?: {
            play(): void;
            pause(): void;
            seek(at: number): void;
            getTime(): number;
          };
        } = window;
        const runtime = frame.__player;
        if (!runtime) throw new Error("The playback runtime is missing.");
        if (action === "time") return runtime.getTime();
        if (action === "play") runtime.play();
        else if (action === "pause") runtime.pause();
        else runtime.seek(action);
        return runtime.getTime();
      }, action);
    const voice = page.locator("#voice");
    await page.waitForFunction(() => "__player" in window);
    await player(0);
    await expect
      .poll(() =>
        page
          .locator("audio[id^=music-]")
          .evaluateAll((music: HTMLAudioElement[]) =>
            music.every(
              (track) => track.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA,
            ),
          ),
      )
      .toBe(true);
    await player("play");
    await expect.poll(() => player("time")).toBeGreaterThan(2);
    await player("pause");
    await player(20);
    await expect
      .poll(() =>
        voice.evaluate((voice: HTMLMediaElement) => voice.currentTime),
      )
      .toBeCloseTo(200, 3);

    await player("play");
    await expect
      .poll(() =>
        voice.evaluate((voice: HTMLMediaElement) => voice.currentTime),
      )
      .toBeGreaterThan(200.5);
  } finally {
    host.closeAllConnections();
    await new Promise((resolve) => host.close(resolve));
  }
});
