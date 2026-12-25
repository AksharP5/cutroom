import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

// The screencast below reads every painted frame; Playwright's trace must not compete with it.
test.use({ trace: "off", viewport: { width: 1360, height: 860 } });

test("Play never uncovers the page behind the footage", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Play start", width: 640, height: 360, duration: 30 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "color=c=0xbc3748:size=640x360:rate=30:duration=30",
    ...["-c:v", "libx264", "-preset", "veryfast", "-g", "90"],
    ...["-pix_fmt", "yuv420p", join(project.path, "red.mp4")],
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#111}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="30" data-fps="30">
<video id="red" class="clip" muted src="red.mp4" data-start="0" data-duration="30" data-media-start="0" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video>
</main></body></html>`,
  );
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "false");
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (
      ...args: unknown[]
    ) {
      if (this.canvas.hasAttribute("data-cutroom-video-hold"))
        document.documentElement.dataset.stillsDrawn = String(
          Number(document.documentElement.dataset.stillsDrawn ?? 0) + 1,
        );
      Reflect.apply(draw, this, args);
    };
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const hold = page
    .frameLocator("iframe[data-live]")
    .locator("[data-cutroom-video-hold]");
  await expect(hold).toHaveCount(1);
  // Drawing the whole video under the still would delay the first moving frame without a GPU.
  await expect(
    page.frameLocator("iframe[data-live]").locator("#red"),
  ).toHaveCSS("clip-path", "inset(0px calc(100% - 1px) calc(100% - 1px) 0px)");
  const box = (await page.locator(".edit-picture").boundingBox())!;
  const session = await page.context().newCDPSession(page);
  const shots: string[] = [];
  session.on("Page.screencastFrame", ({ data, sessionId }) => {
    shots.push(data);
    void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await session.send("Page.startScreencast", { format: "png" });
  const stillsDrawn = async () =>
    Number(
      await page
        .frameLocator("iframe[data-live]")
        .locator("html")
        .getAttribute("data-stills-drawn"),
    );
  for (let press = 0; press < 16; press++) {
    const drawn = await stillsDrawn();
    await page.keyboard.press("Space");
    await expect(hold).toHaveCount(0);
    // Drawing a 4K still over itself holds up the first frames of playback.
    expect(await stillsDrawn()).toBe(drawn);
    await page.waitForTimeout(700);
    await page.keyboard.press("Space");
    await expect(hold).toHaveCount(1);
    await page.waitForTimeout(600);
  }
  await session.send("Page.stopScreencast");
  const reds = await Promise.all(
    shots.map(async (data) => {
      const pixel = await sharp(Buffer.from(data, "base64"))
        .extract({
          left: Math.round(box.x + box.width / 2),
          top: Math.round(box.y + box.height / 2),
          width: 1,
          height: 1,
        })
        .removeAlpha()
        .raw()
        .toBuffer();
      return pixel[0]!;
    }),
  );
  expect(reds.length).toBeGreaterThan(32);
  expect(reds.filter((red) => red < 120)).toEqual([]);
});
