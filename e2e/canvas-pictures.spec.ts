import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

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

test("a scene's script reads the project's pictures back from a canvas, and fetches its own blobs", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Canvas pictures", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "assets/green.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#0f0"/></svg>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"><style>html,body{margin:0;background:#000}.painted{width:64px;height:64px;background-image:url(assets/green.svg)}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="2">
      <img id="placed" src="assets/green.svg" width="64" height="64">
      <canvas id="paper" width="128" height="64" layoutsubtree content="drawable"><div id="ink" drawable style="display:flex"><img src="assets/green.svg" width="64" height="64"><div class="painted"></div></div></canvas>
      <pre id="read"></pre>
      <script>{
        const found = {};
        const show = (name, value) => {
          found[name] = value;
          document.querySelector("#read").textContent = JSON.stringify(found);
        };
        const pixel = (context, x) => [...context.getImageData(x, 32, 1, 1).data].join();
        const drawn = async (image) => {
          await image.decode();
          const context = document.createElement("canvas").getContext("2d");
          context.drawImage(image, 0, 0);
          return pixel(context, 32);
        };
        const keep = (name, read) =>
          read().then((value) => show(name, value), (error) => show(name, String(error)));
        keep("placed", () => drawn(document.querySelector("#placed")));
        keep("made", () => {
          const image = new Image();
          image.src = "assets/green.svg";
          return drawn(image);
        });
        keep("blob", async () =>
          (await fetch(URL.createObjectURL(new Blob(["kept"])))).text());
        const paper = document.querySelector("#paper");
        const context = paper.getContext("2d");
        paper.addEventListener("paint", () => {
          context.drawElementImage(document.querySelector("#ink"), 0, 0);
          try {
            show("html", pixel(context, 32));
            show("style", pixel(context, 96));
          } catch (error) {
            show("html", String(error));
          }
        });
        paper.requestPaint();
      }</script>
    </main></body></html>`,
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/#project/${project.id}`);
  const green = "0,255,0,255";
  await expect
    .poll(async () =>
      JSON.parse(
        (await page
          .frameLocator("iframe[data-live]")
          .locator("#read")
          .textContent()) || "{}",
      ),
    )
    .toEqual({
      placed: green,
      made: green,
      blob: "kept",
      html: green,
      style: green,
    });
  expect(errors).toEqual([]);
});
