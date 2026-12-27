import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import type { APIRequestContext, Page } from "@playwright/test";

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

async function createScene(request: APIRequestContext) {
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

  return { project, scene };
}

test("queued pictures of a scene keep each clip's own values", async ({
  page,
  request,
}) => {
  const { project } = await createScene(request);
  await page.goto("/");
  const colours = await page.evaluate(async (id) => {
    const picture = async (fill: string) => {
      const query = new URLSearchParams({
        t: "1.333",
        format: "png",
        output: "preview",
        host: "index.html",
        variables: JSON.stringify({ fill }),
      });
      const result = await fetch(
        `/api/projects/${id}/thumbnail/compositions%2Fstats-card.html?${query}`,
      );
      if (!result.ok) throw new Error(await result.text());
      const image = await createImageBitmap(await result.blob());
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.drawImage(image, 0, 0, 100, 100);
      image.close();
      return Array.from(ctx.getImageData(50, 50, 1, 1).data);
    };
    return Promise.all(["#ff0000", "#00ff00", "#0000ff"].map(picture));
  }, project.id);
  expect(colours).toEqual([
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
  ]);
});

test("changing only an image inside a scene refreshes its timeline picture", async ({
  page,
  request,
}) => {
  const { project, scene } = await createScene(request);
  const asset = join(project.path, "compositions", "color.svg");
  const square = (colour: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="${colour}"/></svg>`;
  await writeFile(asset, square("#ff0000"));
  await writeFile(
    scene,
    card("#000000").replace(
      "background:var(--fill)",
      "background:url('color.svg') center/cover",
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('.tl-lanes [data-clip="first"]')).toBeVisible();
  const picture = () => expect.poll(() => pictureColour(page, "first"));
  await picture().toEqual([5, 0, 0]);
  await writeFile(asset, square("#00ff00"));
  await picture().toEqual([0, 5, 0]);
});

test("a scene clip shows its picture, with its own values, and its name in plain words", async ({
  page,
  request,
}) => {
  const { project, scene } = await createScene(request);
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
    if (step === 5) await page.waitForTimeout(800);
  }
  expect(asked).toHaveLength(0);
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
