import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test("the scripts of each half of a cut scene draw in their own half", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scene copies", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  const write = (path: string, text: string) =>
    writeFile(join(project.path, path), text);
  await mkdir(join(project.path, "compositions"), { recursive: true });
  await mkdir(join(project.path, "assets"), { recursive: true });
  await write(
    "assets/own-gsap.js",
    `export const gsap = { name: "the module's own" };`,
  );
  await write(
    "assets/file.js",
    `(() => { document.getElementById("file").textContent = "file"; })();\n/* License */`,
  );
  await write(
    "compositions/scene.html",
    `<!doctype html><html><body><div data-composition-id="scene" data-width="640" data-height="360" data-duration="4">
      <p id="classic"></p><p id="module"></p><p id="imported"></p><p id="file"></p><p id="moved"></p>
      <script>
        if (window.scene) document.getElementById("classic").textContent = "not alone ";
        window.scene = { place: document.getElementById("classic") };
        let timelines = window.__timelines;
        Object.defineProperty(window, "__timelines", {
          configurable: true,
          get: () => timelines,
          set: (next) => { timelines = next; },
        });
        window.__timelines = timelines;
        const tl = gsap.timeline({ paused: true });
        tl.to("#moved", { x: 100, duration: 4 });
        window.__timelines.scene = tl;
      </script>
      <script type="module">
        window.scene.place.textContent += "classic";
        document.getElementById("module").textContent = "module";
        gsap.set("#moved", { attr: { title: "gsap" } });
      </script>
      <script type="module">
        import { gsap } from "../assets/own-gsap.js";
        document.querySelector("#imported").textContent = gsap.name;
      </script>
      <script src="../assets/file.js"></script>
    </div></body></html>`,
  );
  const half = (id: string, start: number) =>
    `<div id="${id}" class="clip" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="${start}" data-duration="2" data-playback-start="${start}" data-track-index="0"></div>`;
  await write(
    "index.html",
    `<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="4">${half("first", 0)}${half("second", 2)}</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const film = page.frameLocator("iframe[data-live]");
  for (const id of ["first", "second"]) {
    await expect(film.locator(`#${id} p`)).toHaveText([
      "classic",
      "module",
      "the module's own",
      "file",
      "",
    ]);
    await expect(film.locator(`#${id} p[title="gsap"]`)).toHaveCount(1);
  }
  const movedBy = (id: string) =>
    film.locator("body").evaluate((_, timeline) => {
      const { __timelines } = window as unknown as {
        __timelines: Record<
          string,
          { getChildren(): { targets(): Element[] }[] }
        >;
      };
      const [target] = __timelines[timeline]!.getChildren()[0]!.targets();
      return target!.closest(".clip")!.id;
    }, id);
  expect(await movedBy("scene__hf1")).toBe("first");
  expect(await movedBy("scene__hf2")).toBe("second");
});
