import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test.use({ leftLayout: null });

test("a Media row hidden before its panel opens still shows its picture and length", async ({
  page,
  request,
}) => {
  // A busy page can hand the observer the hidden panel's entry and the shown one's together.
  // Hold each row's not-visible entries until the next notification so that always happens.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const Observer = window.IntersectionObserver;
    window.IntersectionObserver = class extends Observer {
      constructor(
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        let held: IntersectionObserverEntry[] = [];
        super((entries, observer) => {
          const batch = [...held, ...entries];
          held = [];
          if (
            batch.some(
              (entry) =>
                entry.isIntersecting ||
                !entry.target.classList.contains("media-row"),
            )
          )
            return callback(batch, observer);
          held = batch;
          document.documentElement.dataset.heldRows = "true";
        }, options);
      }
    };
  });
  const project = ProjectSchema.parse(
    await (
      await request.fetch("/api/cutroom/projects", {
        method: "POST",
        data: { name: "Hidden row" },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=640x360:r=30:d=2",
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-tag:v",
    "hvc1",
    "-x265-params",
    "log-level=error:pools=1:frame-threads=1",
    join(project.path, "camera.mp4"),
  ]);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("html")).toHaveAttribute("data-held-rows", "true");
  await page.getByRole("button", { name: "Media", exact: true }).click();
  const row = page
    .getByRole("region", { name: "Media", exact: true })
    .getByRole("listitem", { name: "camera.mp4" });
  await expect(row.locator(".media-duration")).toHaveText("0:02");
  await expect
    .poll(() =>
      row
        .locator(".media-thumb img")
        .evaluate(async (image: HTMLImageElement) => {
          await image.decode();
          const context = new OffscreenCanvas(1, 1).getContext("2d")!;
          context.drawImage(image, 0, 0, 1, 1);
          const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
          return r! > 180 && g! < 80 && b! < 80;
        }),
    )
    .toBe(true);
});
