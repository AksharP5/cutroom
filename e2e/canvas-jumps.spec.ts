import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";

test.use({
  launchOptions: {
    executablePath:
      process.env.CUTROOM_BROWSER_PATH ??
      (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
    args: [
      "--no-sandbox",
      "--mute-audio",
      "--enable-blink-features=CanvasDrawElement",
    ],
  },
});

test("a scene that draws its HTML into a canvas draws it as it is at the playhead after a jump", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Canvas jumps", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script><style>html,body{margin:0;background:#000}</style></head><body><main id="main" data-composition-id="main" data-fps="30" data-width="640" data-height="360" data-duration="4">
      <canvas id="paper" width="480" height="40" layoutsubtree content="drawable"><div id="screen" drawable style="position:relative;width:480px;height:40px"><div id="box" style="position:absolute;left:0;top:0;width:40px;height:40px;background:#0f0"></div></div></canvas>
      <pre id="drawn"></pre>
      <script>{
        const paper = document.querySelector("#paper");
        const context = paper.getContext("2d");
        const draw = () => {
          context.clearRect(0, 0, 480, 40);
          try {
            context.drawElementImage(document.querySelector("#screen"), 0, 0);
          } catch {
            return;
          }
          const { data } = context.getImageData(0, 20, 480, 1);
          const left = data.findIndex((value, at) => at % 4 === 1 && value > 200);
          document.querySelector("#drawn").textContent = String((left - 1) / 4);
        };
        const timeline = gsap.timeline({ paused: true });
        timeline.to("#box", { left: 400, duration: 4, ease: "none" }, 0);
        timeline.to({}, { duration: 4, onUpdate: draw }, 0);
        window.__timelines = { main: timeline };
      }</script>
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  const drawn = page.frameLocator("iframe[data-live]").locator("#drawn");
  for (const [frame, left] of [
    [60, "200"],
    [15, "50"],
    [90, "300"],
  ] as const) {
    await seekFrame(page, frame);
    await expect(drawn).toHaveText(left);
  }
});
