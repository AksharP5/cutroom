import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { historyStep } from "./menus";
import { createPositionProject, seekFrame } from "./position-helpers";

const composition = `<!doctype html><html><head><style>
html,body{margin:0;background:#142039}
main{position:relative;width:360px;height:640px;overflow:hidden}
#badge{position:absolute;left:40px;top:60px;width:80px;height:40px;background:#3bd16f}
#cover{position:absolute;left:0;top:0;width:360px;height:120px;background:#d9482b55}
</style><script src="gsap.min.js"></script></head><body>
<main id="main" data-composition-id="main" data-width="360" data-height="640" data-fps="30" data-duration="6">
<div id="badge" class="clip" data-start="0" data-duration="3" data-track-index="0" data-label="Badge"></div>
<div id="cover" class="clip" data-start="0" data-duration="6" data-track-index="1" data-label="Cover"></div>
</main>
<script>window.__timelines.main=gsap.timeline({paused:true});</script>
</body></html>`;

test("Alt+R records a drag on the picture as one undo step, and Esc drops the take", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Record move", width: 360, height: 640, duration: 6 },
    composition,
  );
  await copyFile(
    join(process.cwd(), "node_modules/gsap/dist/gsap.min.js"),
    join(project.path, "gsap.min.js"),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const box = (await page.locator(".edit-picture").boundingBox())!;
  const scale = box.width / 360;
  const at = (x: number, y: number) =>
    [box.x + x * scale, box.y + y * scale] as const;
  const hud = page.locator(".viewer-hud[data-visible]");
  const saved = async () =>
    /id="badge"[^>]*data-cutroom-keyframes="position ([^"]*)"/
      .exec(await readFile(join(project.path, "index.html"), "utf8"))?.[1]
      ?.split(", ")
      .map((keyframe) => keyframe.split(" ").map(Number)) ?? null;
  const drag = async (until: () => Promise<boolean>) => {
    await page.mouse.move(...at(80, 80));
    await page.mouse.down();
    await expect(async () => {
      await page.mouse.move(...at(90, 90));
      await page.mouse.move(...at(200, 400), { steps: 30 });
      expect(await until()).toBe(true);
    }).toPass();
  };
  const recording = () =>
    hud.textContent().then((text) => /^Recording/.test(text ?? ""));

  await seekFrame(page, 15);
  await page.locator('[data-clip="badge"]').first().click();
  await seekFrame(page, 15);
  await page.keyboard.press("Alt+R");
  await expect(hud).toContainText("Drag the clip to record its move");

  await drag(recording);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(hud).toContainText("Drag the clip to record its move");
  expect(await saved()).toBeNull();

  await drag(recording);
  await page.mouse.up();
  await expect(hud).toHaveCount(0);
  await expect.poll(saved).not.toBeNull();
  const track = (await saved())!;
  expect(track[0]![0]).toBe(0.5);
  expect(track.at(-1)!.slice(1)).toEqual([120, 320]);
  await expect
    .poll(() =>
      page
        .frameLocator("iframe[data-live]")
        .locator("#badge")
        .evaluate((element) => element.getBoundingClientRect().left),
    )
    .toBe(160);

  await historyStep(page, "Undo");
  await expect.poll(saved).toBeNull();
});
