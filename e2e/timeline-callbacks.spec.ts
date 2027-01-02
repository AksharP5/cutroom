import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("going back past a timeline's callback takes back what it changed", async ({
  page,
  request,
}) => {
  const response = await request.post("/api/cutroom/projects", {
    data: {
      name: `Callbacks ${Date.now()}`,
      width: 640,
      height: 360,
      duration: 4,
    },
  });
  const project = ProjectSchema.parse(await response.json());
  await copyFile(
    join(process.cwd(), "node_modules/gsap/dist/gsap.min.js"),
    join(project.path, "gsap.min.js"),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="gsap.min.js"></script><style>#eased{background:#000;transition:background-color 1s linear}#eased.on{background:#c8c8c8}</style></head><body style="margin:0"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
<section id="all" class="clip" data-start="0" data-duration="4" data-track-index="0"><p id="typed"></p><p id="list"></p><p id="moved">Moved</p><p id="eased">Eased</p></section>
</main><script>(() => {
  const $ = (id) => document.getElementById(id);
  const tl = gsap.timeline({ paused: true });
  "abc".split("").forEach((_, i) => tl.call(() => { $("typed").textContent = "abc".slice(0, i + 1); }, null, 1 + i));
  tl.call(() => $("list").append("item "), null, 1);
  tl.call(() => $("eased").classList.add("on"), null, 1);
  tl.to("#moved", { x: 100, duration: 2, ease: "none", onStart: () => { $("moved").style.color = "rgb(200, 0, 0)"; }, onComplete: () => { $("moved").textContent = "Done"; } }, 1);
  window.__timelines = { main: tl };
})()</script></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const shown = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("main")
      .evaluate((main) => {
        const at = (id: string) => main.querySelector<HTMLElement>(`#${id}`)!;
        return [
          at("typed").textContent,
          at("list").textContent,
          at("moved").textContent,
          at("moved").style.color,
          new DOMMatrix(getComputedStyle(at("moved")).transform).e,
          getComputedStyle(at("eased")).backgroundColor,
        ];
      });
  const red = "rgb(200, 0, 0)";
  for (const [time, expected] of [
    ["315", ["abc", "item ", "Done", red, 100, "rgb(200, 200, 200)"]],
    ["215", ["ab", "item ", "Moved", red, 75, "rgb(200, 200, 200)"]],
    ["015", ["", "", "Moved", "", 0, "rgb(0, 0, 0)"]],
    ["115", ["a", "item ", "Moved", red, 25, "rgb(100, 100, 100)"]],
    ["315", ["abc", "item ", "Done", red, 100, "rgb(200, 200, 200)"]],
  ] as const) {
    await page.getByRole("button", { name: /^Current time/ }).click();
    await page.getByLabel("Go to time").pressSequentially(time);
    await page.keyboard.press("Enter");
    await expect.poll(shown).toEqual(expected);
  }
});
