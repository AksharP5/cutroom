import { expect, test } from "./fixtures";
import { createPositionProject } from "./position-helpers";

test.use({
  launchOptions: async ({ launchOptions }, use) => {
    await use({
      ...launchOptions,
      ignoreDefaultArgs: ["--disable-back-forward-cache"],
    });
  },
});

test("coming back with the browser's Back button brings back a preview that plays", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Back", width: 640, height: 360, duration: 8 },
    `<!doctype html><html><head><style>html,body{margin:0}#box{position:absolute;left:0;width:50px;height:50px;background:lime;animation:go 8s linear both}@keyframes go{to{left:480px}}</style></head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="8"><div id="box" class="clip" data-start="0" data-duration="8" data-track-index="0"></div></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const left = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#box")
      .evaluate((box) => Math.round(box.getBoundingClientRect().left));
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect.poll(left).toBeGreaterThan(30);
  await page.evaluate(() =>
    window.addEventListener("pageshow", ({ persisted }) =>
      Object.assign(window, { fromMemory: persisted }),
    ),
  );
  await page.goto("/health");
  await page.goBack({ waitUntil: "commit" });
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "fromMemory")))
    .toBe(true);

  await expect(page.locator("iframe[title='Composition preview']")).toHaveCount(
    1,
  );
  const stopped = await left();
  await play.click();
  await expect.poll(left).toBeGreaterThan(stopped + 60);
});
