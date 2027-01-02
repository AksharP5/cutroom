import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test("a scene in a folder loads the project files its scripts name from there", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Script files", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  const write = (path: string, text: string) =>
    writeFile(join(project.path, path), text);
  await mkdir(join(project.path, "compositions"), { recursive: true });
  await write("assets/part.js", "export const loaded = [];");
  await write(
    "assets/whole.js",
    `export { loaded } from "./part.js"; export const word = "whole";`,
  );
  await write("assets/words.txt", "fetched");
  await write(
    "assets/wide.svg",
    `<svg xmlns="http://www.w3.org/2000/svg" width="123" height="9"/>`,
  );
  await write(
    "compositions/scene.html",
    `<!doctype html><html><body><div data-composition-id="scene" data-width="640" data-height="360" data-duration="2"><pre id="read"></pre>
      <script type="module">
        import { loaded, word } from "../assets/whole.js";
        const beside = await import("../assets/part.js");
        const root = await import("./assets/part.js");
        const image = new Image();
        image.src = "../assets/wide.svg";
        await image.decode();
        document.querySelector("#read").textContent = JSON.stringify([
          word,
          beside.loaded === loaded && root.loaded === loaded,
          await (await fetch("../assets/words.txt")).text(),
          image.naturalWidth,
        ]);
      </script></div></body></html>`,
  );
  await write(
    "index.html",
    `<!doctype html><html><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="2"><div id="host" class="clip" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="2" data-track-index="0"></div></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#read"),
  ).toHaveText(JSON.stringify(["whole", true, "fetched", 123]));
});
