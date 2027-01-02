import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("CSS transitions and smooth scrolling hold back neither GSAP nor when a clip shows", async ({
  page,
  request,
}) => {
  const response = await request.post("/api/cutroom/projects", {
    data: {
      name: `CSS transitions ${Date.now()}`,
      width: 640,
      height: 360,
      duration: 3,
    },
  });
  const project = ProjectSchema.parse(await response.json());
  await copyFile(
    join(process.cwd(), "node_modules/gsap/dist/gsap.min.js"),
    join(project.path, "gsap.min.js"),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="gsap.min.js"></script><style>*{transition:all .5s linear;scroll-behavior:smooth}</style></head><body style="margin:0"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="3">
<div id="first" class="clip" data-start="0" data-duration="1" data-track-index="0"><p id="word">First</p></div>
<div id="second" class="clip" data-start="1" data-duration="2" data-track-index="0"><p id="box" style="width:20px;background:#000">Box</p><div id="list" style="height:100px;overflow:hidden"><div style="height:1000px"></div></div></div>
</main><script>window.__timelines={main:gsap.timeline({paused:true}).to("#box",{x:200,backgroundColor:"rgb(200,200,200)",duration:2,ease:"none"},1).to("#list",{scrollTop:400,duration:2,ease:"none"},1)}</script></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const shown = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("main")
      .evaluate((main) => {
        const style = (id: string) =>
          getComputedStyle(main.querySelector(`#${id}`)!);
        return [
          style("word").visibility,
          style("box").visibility,
          new DOMMatrix(style("box").transform).e,
          style("box").backgroundColor,
          main.querySelector("#list")!.scrollTop,
        ];
      });
  for (const [time, expected] of [
    ["200", ["hidden", "visible", 100, "rgb(100, 100, 100)", 200]],
    ["015", ["visible", "hidden", 0, "rgb(0, 0, 0)", 0]],
    ["115", ["hidden", "visible", 50, "rgb(50, 50, 50)", 100]],
  ] as const) {
    await page.getByRole("button", { name: /^Current time/ }).click();
    await page.getByLabel("Go to time").pressSequentially(time);
    await page.keyboard.press("Enter");
    await expect.poll(shown).toEqual(expected);
  }
});
