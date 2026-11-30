import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

for (const resume of [false, true]) {
  test(`a live reload keeps the last frame through the out-point (${resume ? "Stop and Play" : "continuous Play"})`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Video tail", width: 640, height: 360, duration: 18 },
        })
      ).json(),
    );
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=320x180:r=30:d=2",
      "-c:v",
      "libvpx-vp9",
      "-threads",
      "2",
      join(project.path, "tail.webm"),
    ]);
    const stylesheet = join(project.path, "tail.css");
    await writeFile(stylesheet, "main { background: #204080 }");
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><link rel="stylesheet" href="tail.css">
    <style>body{margin:0}main{position:absolute;inset:0}
    video{position:absolute;left:160px;top:90px;width:320px;height:180px}</style>
    <main data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="18">
      <video id="tail" class="clip" src="tail.webm" muted data-start="0" data-duration="13" data-track-index="0"></video>
    </main>`,
    );
    await page.addInitScript(() => {
      if (window === window.top)
        localStorage.setItem("cutroom.footagePipeline", "false");
    });
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    const live = page.locator("iframe[data-live]");
    const player = live.contentFrame();
    const prior = await live.getAttribute("src");
    await page.getByRole("button", { name: /^Current time/ }).click();
    const seek = page.getByRole("textbox", { name: "Go to time", exact: true });
    await seek.pressSequentially("00000300");
    await seek.press("Enter");
    await page
      .getByRole("button", { name: "Play forward", exact: true })
      .click();
    await writeFile(stylesheet, "main { background: #208040 }");
    await expect(live).not.toHaveAttribute("src", prior!);
    const hold = player.locator("canvas[data-cutroom-playback-hold]");
    await expect(hold).toHaveCount(1);

    const center = async () => {
      const box = (await live.boundingBox())!;
      const data = await page.screenshot({
        clip: {
          x: Math.floor(box.x + box.width / 2),
          y: Math.floor(box.y + box.height / 2),
          width: 1,
          height: 1,
        },
      });
      return page.evaluate(async (png) => {
        const img = new Image();
        img.src = `data:image/png;base64,${png}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d")!;
        context.drawImage(img, 0, 0);
        const [red, green] = context.getImageData(0, 0, 1, 1).data;
        return red! > green! ? "video" : "background";
      }, data.toString("base64"));
    };
    expect(await center()).toBe("video");
    if (resume) {
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await waitForPreview(page);
      expect(await center()).toBe("video");
      await page
        .getByRole("button", { name: "Play forward", exact: true })
        .click();
    }
    const liveTime = () =>
      player.locator("main").evaluate(() => {
        const runtime = window as Window & {
          __player?: { getTime: () => number };
        };
        return runtime.__player?.getTime() ?? 0;
      });
    await expect.poll(liveTime).toBeGreaterThan(11.8);
    expect(await center()).toBe("video");
    await expect(page.locator(".status-error")).toHaveCount(0);
    await expect.poll(liveTime).toBeGreaterThan(13.4);
    expect(await center(), "the revised background after the out-point").toBe(
      "background",
    );
    await expect(player.locator("canvas[data-cutroom-video-hold]")).toHaveCount(
      0,
    );
  });
}
