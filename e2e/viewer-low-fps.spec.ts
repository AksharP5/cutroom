import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("a healthy 1 fps clip accepts a saved CSS update during Play", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Preview startup failure",
          width: 640,
          height: 360,
          duration: 45,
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
    "testsrc2=s=320x180:r=1:d=45",
    "-c:v",
    "libvpx-vp9",
    "-threads",
    "2",
    "-deadline",
    "realtime",
    "-cpu-used",
    "8",
    join(project.path, "footage.webm"),
  ]);
  const stylesheet = join(project.path, "color.css");
  await writeFile(stylesheet, "main{background:red}");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html>
<link rel="stylesheet" href="color.css">
<body style="margin:0">
<main data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="45">
  <video src="footage.webm" style="width:320px;height:180px" muted data-start="0" data-duration="45" data-track-index="0"></video>
</main>`,
  );

  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const live = page.locator("iframe[data-live]");
  const play = page.getByRole("button", { name: "Play forward", exact: true });
  await play.click();
  await expect
    .poll(() =>
      live
        .contentFrame()
        .locator("video")
        .evaluate((video: HTMLVideoElement) => video.currentTime),
    )
    .toBeGreaterThan(1.1);
  await writeFile(stylesheet, "main{background:green}");
  await expect(live.contentFrame().locator("main")).toHaveCSS(
    "background-color",
    "rgb(0, 128, 0)",
  );
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".status-error")).toHaveCount(0);
});
