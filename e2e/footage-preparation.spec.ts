import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test("footage being prepared shows how far on its clip and in the status bar, and stops when done", async ({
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
  const clip = page.locator('.tl-clip[data-clip="take"]');
  await expect(clip).toHaveClass(/\bpreparing\b/);
  const length = page.locator('[data-clip-label="take"] .tl-preparing');
  const shown = () =>
    length.evaluate((element) =>
      getComputedStyle(element).getPropertyValue("--made").trim(),
    );
  await expect.poll(shown).toBe("42");

  // Each report moves the numbers without a new clip; the clip keeps its element.
  made = 0.7;
  await expect(status).toHaveText("Preparing take.mkv 70%");
  await expect.poll(shown).toBe("70");

  made = null;
  await expect(status).toHaveCount(0);
  await expect(clip).not.toHaveClass(/\bpreparing\b/);
  await expect(page.locator(".tl-preparing")).toHaveCount(0);
});
