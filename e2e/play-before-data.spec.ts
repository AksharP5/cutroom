import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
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
    "anoisesrc=duration=120:seed=1",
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
    '<!doctype html><html><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="3"><audio id="voice" src="voice.m4a" data-start="0" data-duration="2" data-media-start="100" data-track-index="0"></audio></main></body></html>',
  );
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // The file opens, so the clip knows its length, but the sound at its start is still on the way.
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
  ).toBeLessThan(100.01);
});
