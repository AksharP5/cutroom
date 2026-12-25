import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import type { Page } from "@playwright/test";

const card = (colour: string) => `<template>
  <div data-composition-id="stats-card" data-width="1920" data-height="1080" data-duration="6" data-composition-variables='[{"id":"fill","label":"Fill","type":"color","default":"${colour}"}]' style="position:absolute;inset:0;background:var(--fill)"></div>
</template>
`;
const mount = (id: string, start: number, extra = "") =>
  `<div id="${id}" class="clip" data-composition-id="stats-card" data-composition-src="compositions/stats-card.html" data-start="${start}" data-duration="4" data-track-index="0" data-width="1920" data-height="1080"${extra}></div>`;

/** The colour the timeline draws in the middle of a clip's picture. */
const pictureColour = (page: Page, id: string) =>
  page.evaluate((id) => {
    const canvas = document.querySelector<HTMLCanvasElement>(".tl-bodies")!;
    const box = document
      .querySelector(`[data-clip="${id}"]`)!
      .getBoundingClientRect();
    const drawn = canvas.getBoundingClientRect();
    return Array.from(
      canvas
        .getContext("2d")!
        .getImageData(
          Math.round(
            (box.left + box.width / 2 - drawn.left) * devicePixelRatio,
          ),
          Math.round(
            (box.top + box.height * 0.7 - drawn.top) * devicePixelRatio,
          ),
          1,
          1,
        )
        .data.slice(0, 3),
      (level) => Math.round(level / 51),
    );
  }, id);

test("a scene clip shows its picture, with its own values, and its name in plain words", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scene pictures", duration: 8 },
      })
    ).json(),
  );
  await mkdir(join(project.path, "compositions"));
  const scene = join(project.path, "compositions", "stats-card.html");
  await writeFile(scene, card("#ff0000"));
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /(<main[^>]*>)[\s\S]*<\/main>/,
      `$1
${mount("first", 0)}
${mount("second", 4, ` data-variable-values='{"fill":"#0000ff"}'`)}
</main>`,
    ),
  );

  await page.goto(`/#project/${project.id}`);
  await expect(
    page.locator(".tl-lanes").getByText("Stats card", { exact: true }).first(),
  ).toBeVisible();
  const picture = (id: string) => expect.poll(() => pictureColour(page, id));
  await picture("first").toEqual([5, 0, 0]);
  await picture("second").toEqual([0, 0, 5]);

  await writeFile(scene, card("#00ff00"));
  await picture("first").toEqual([0, 5, 0]);
  await picture("second").toEqual([0, 0, 5]);

  const asked: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().includes("/thumbnail/")) asked.push(sent.url());
  });
  const box = (await page
    .locator('.tl-lanes [data-clip="second"]')
    .boundingBox())!;
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(
      box.x + box.width - 2 - step * 20,
      box.y + box.height / 2,
    );
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await expect
    .poll(
      async () =>
        (await page.locator('.tl-lanes [data-clip="second"]').boundingBox())!
          .width,
    )
    .toBeLessThan(box.width - 100);
  await expect.poll(() => asked.length).toBe(1);
  await page.waitForTimeout(1500);
  expect(asked).toHaveLength(1);
});
