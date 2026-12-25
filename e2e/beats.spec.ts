import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./fixtures";
import { openMenuGroup } from "./menus";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

test("beats found in a song show on it, a clip snaps to one, and Undo takes them back", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", { data: { name: "Beats" } })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.8*sin(2*PI*60*t)*exp(-18*mod(t\\,0.8)):d=16:s=44100",
    join(project.path, "assets/song.wav"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>#card{width:200px;height:200px;background:#48f}</style></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="16" data-fps="30">
<div id="card" class="clip" data-start="10" data-duration="3" data-track-index="0"></div>
<audio src="assets/song.wav" id="song" class="clip" data-start="0" data-duration="16" data-track-index="1"></audio>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const song = page.locator('[data-clip="song"]').first();
  const card = page.locator('[data-clip="card"]').first();
  await expect(song).toBeVisible();
  /** How many of the song's beats are drawn as unbroken lines down its body. */
  const lines = () =>
    page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(".tl-bodies")!;
      const box = canvas.getBoundingClientRect();
      const clip = document
        .querySelector('[data-clip="song"]')!
        .getBoundingClientRect();
      const scale = canvas.width / box.width;
      const left = Math.round((clip.left - box.left) * scale);
      const { data, width } = canvas.getContext("2d")!.getImageData(
        left,
        // Above the wave, where only a beat draws.
        Math.round((clip.top - box.top + clip.height * 0.12) * scale),
        Math.round(clip.width * scale) - 2,
        1,
      );
      let count = 0;
      for (let x = 1; x < width; x++)
        if (data[x * 4 + 1]! > 90 && data[x * 4 - 3]! <= 90) count++;
      return count;
    });
  const start = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.find(({ id }) => id === "card")?.start;

  await song.click({ button: "right", position: { x: 300, y: 30 } });
  await (
    await openMenuGroup(page, "Beats")
  )
    .getByRole("menuitem", { name: "Find beats" })
    .click();
  await expect(page.getByText(/^Found \d+ beats at 75 BPM\.$/)).toBeVisible();
  await expect.poll(lines).toBeGreaterThan(12);
  const file = join(project.path, "beats/assets/song.wav.json");
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    version: 1,
    audio: "assets/song.wav",
  });

  // Beats fall every 24 frames. Dropped two pixels past the one at 192, the card lands on it.
  const box = (await card.boundingBox())!;
  const ppf = box.width / 90;
  const [x, y] = [box.x + 40, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 40 * ppf, y, { steps: 4 });
  await page.mouse.move(x - 108 * ppf + 2, y, { steps: 8 });
  await expect(page.locator(".tl-snap")).toBeVisible();
  await page.mouse.up();
  await expect
    .poll(async () => Math.abs(((await start()) ?? 0) - 192))
    .toBeLessThanOrEqual(1);

  await page.keyboard.press("Control+z");
  await expect.poll(start).toBe(300);
  await page.keyboard.press("Control+z");
  await expect.poll(lines).toBe(0);
  await expect(readFile(file)).rejects.toThrow();
});
