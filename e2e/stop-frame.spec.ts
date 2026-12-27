import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("Stop rests on the last frame shown, not on the earlier one it was pressed on", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Stop", width: 640, height: 360 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=20"],
    ...["-c:v", "libx264", "-preset", "ultrafast"],
    join(project.path, "talk.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#111"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="20" data-fps="30"><video id="talk" class="clip" src="talk.mp4" muted data-start="0" data-duration="20" data-track-index="0"></video></main></body></html>`,
  );
  await page.addInitScript(() => {
    if (window === top) {
      localStorage.setItem("cutroom.footagePipeline", "false");
      return;
    }
    // A preview busy as Stop arrives plays on for a frame or two before it pauses.
    const shown: number[] = [];
    Reflect.set(window, "shown", shown);
    const watch = HTMLVideoElement.prototype.requestVideoFrameCallback;
    addEventListener("message", ({ data }) => {
      if (data?.action !== "pause" && data?.action !== "seek") return;
      const player: unknown = Reflect.get(window, "__player");
      if (!(player as { isPlaying(): boolean }).isPlaying()) return;
      const video = document.querySelector("video")!;
      shown.length = 0;
      const record: VideoFrameRequestCallback = (_now, { mediaTime }) => {
        shown.push(Math.round(mediaTime * 30));
        watch.call(video, record);
      };
      watch.call(video, record);
      const until = performance.now() + 80;
      while (performance.now() < until);
    });
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const now = page.getByRole("button", { name: /^Current time/ });
  const play = page.locator('.shell-transport [aria-label="Play"]');
  const preview = page.locator("iframe[data-live]").contentFrame();

  for (const stop of [() => page.keyboard.press("Space"), () => play.click()]) {
    await page.keyboard.press("Space");
    await expect(now).toHaveText(/^00:00:\s*\d\d:\s*[12]\d$/);
    await stop();
    await expect(play).toHaveAttribute("aria-pressed", "false");
    await waitForPreview(page);
    const shown = await preview
      .locator("html")
      .evaluate(() => Reflect.get(window, "shown") as number[]);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
    const [, seconds, frames] = /(\d\d):\s*(\d\d)$/.exec(
      await now.innerText(),
    )!;
    expect(Number(seconds) * 30 + Number(frames)).toBe(shown.at(-1));
  }
});
