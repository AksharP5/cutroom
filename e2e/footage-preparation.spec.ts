import { execFile } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test("footage being prepared shows how far on its file's row, its clip and in the status bar, and stops when done", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Preparing footage", duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="4" data-fps="30"><video src="take.mkv" id="take" class="clip" data-start="0" data-duration="4" data-track-index="0" muted></video></main>`,
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=30:duration=4",
    "-y",
    join(project.path, "take.mkv"),
  ]);
  // The server's answer while the take's proxy is being made, then once it is done.
  let made: number | null = 0.42;
  await page.route("**/media/sources?*", (route) =>
    route.fulfill({
      json: {
        media: [
          {
            mediaPath: "take.mkv",
            kind: "video",
            uses: 1,
            proxy:
              made === null
                ? { status: "done", progress: 1 }
                : { status: "running", progress: made },
          },
        ],
        total: 1,
        nextOffset: null,
      },
    }),
  );
  await page.goto(`/#project/${project.id}`);
  const status = page.locator(".status-preparing");
  await expect(status).toHaveText("Preparing take.mkv 42%");
  // The file's row says how far in place of its length, with a line filling under the thumbnail.
  const row = page
    .getByRole("region", { name: "Media", exact: true })
    .getByRole("listitem", { name: "take.mkv" });
  const length = row.locator(".media-duration");
  const line = row.locator(".media-prepared");
  await expect(length).toHaveText("42%");
  await expect(line).toHaveCSS("transform", "matrix(0.42, 0, 0, 1, 0, 0)");
  const clip = page.locator('.tl-clip[data-clip="take"]');
  await expect(clip).toHaveClass(/\bpreparing\b/);
  const label = page.locator('[data-clip-label="take"] .tl-preparing');
  const shown = () =>
    label.evaluate((element) =>
      getComputedStyle(element).getPropertyValue("--made").trim(),
    );
  await expect.poll(shown).toBe("42");

  // Each report moves the numbers without a new clip; the clip keeps its element.
  made = 0.7;
  await expect(status).toHaveText("Preparing take.mkv 70%");
  await expect.poll(shown).toBe("70");
  await expect(length).toHaveText("70%");
  await expect(line).toHaveCSS("transform", "matrix(0.7, 0, 0, 1, 0, 0)");

  made = null;
  await expect(status).toHaveCount(0);
  await expect(clip).not.toHaveClass(/\bpreparing\b/);
  await expect(page.locator(".tl-preparing")).toHaveCount(0);
  await expect(line).toHaveCount(0);
  await expect(length).toHaveText("00:00:04:00");
});

test("opening a timeline prepares only its own footage, not another timeline's", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Two timelines", duration: 2 },
      })
    ).json(),
  );
  const encode = (codec: string[], file: string) =>
    promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i"],
      "testsrc2=size=320x180:rate=30:duration=2",
      ...codec,
      join(project.path, file),
    ]);
  await encode(["-c:v", "libx264", "-pix_fmt", "yuv420p"], "open.mp4");
  await encode(
    ["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1"],
    "other.mp4",
  );
  const clip = (src: string) =>
    `<video id="take" src="${src}" class="clip" data-start="0" data-duration="2" data-track-index="0" muted></video>`;
  await writeFile(
    join(project.path, "index.html"),
    `<main data-composition-id="main" data-duration="2" data-fps="30">${clip("open.mp4")}</main>`,
  );
  await writeFile(
    join(project.path, "other.html"),
    `<main data-composition-id="other" data-duration="2" data-fps="30">${clip("other.mp4")}</main>`,
  );
  // Each proxy, once planned, keeps its pieces beside the other cached artifacts.
  const planned = async () => {
    const cache = join(project.path, ".cutroom/cache");
    const keys = await readdir(cache).catch(() => []);
    const files = await Promise.all(
      keys.map((key) => readdir(join(cache, key)).catch(() => [])),
    );
    return files.flat().filter((file) => file === "pieces.json").length;
  };
  const asked = page.waitForResponse((response) =>
    response.url().includes("/media/sources?"),
  );
  await page.goto(`/#project/${project.id}`);
  await asked;
  await expect(page.locator('.tl-clip[data-clip="take"]')).toBeVisible();
  // A tiny HEVC proxy is planned well within this, as the last step shows.
  await page.waitForTimeout(3000);
  expect(await planned()).toBe(0);

  const other = await request.get(
    `/api/cutroom/projects/${project.id}/media/sources?composition=other.html`,
  );
  expect(other.ok()).toBe(true);
  await expect.poll(planned, { timeout: 10_000 }).toBe(1);
});
