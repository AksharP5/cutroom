import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { capture } from "./capture";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

const run = promisify(execFile);

/** Which of the ten pictures shows: each is a darker or lighter grey than the last. */
async function picture(page: Page) {
  const png = (await capture(page.locator(".edit-picture"))).toString("base64");
  const level = await page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const context = new OffscreenCanvas(1, 1).getContext("2d")!;
    context.drawImage(image, -image.width / 2, -image.height / 2);
    return context.getImageData(0, 0, 1, 1).data[0]!;
  }, png);
  return Math.round((level - 10) / 25);
}

for (const name of ["moving.gif", "moving.webp"])
  test(`${name.slice(7).toUpperCase()} images follow the playhead and stand still with it`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: `Moving images ${Date.now()}` },
        })
      ).json(),
    );
    await mkdir(join(project.path, "assets"), { recursive: true });
    await run("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=64x36:r=10:d=1"],
      ...[
        "-filter_complex",
        `format=rgb24,geq=r='10+25*N':g='10+25*N':b='10+25*N'${name.endsWith("gif") ? ",split[a][b];[a]palettegen[p];[b][p]paletteuse" : ""}`,
      ],
      ...(name.endsWith("webp")
        ? ["-c:v", "libwebp_anim", "-lossless", "1"]
        : []),
      ...["-loop", "0", join(project.path, "assets", name)],
    ]);
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><body style="margin:0;background:#000"><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
<img id="sticker" class="clip" src="assets/${name}" data-start="1" data-duration="3" data-track-index="0" style="position:absolute;inset:0;width:640px;height:360px">
</main></body></html>`,
    );
    await page.goto(`/#project/${project.id}`);
    await waitForPreview(page);
    for (const [frame, shown] of [
      ["100", 0],
      ["115", 5],
      ["129", 9],
      // It starts again after a second.
      ["209", 3],
      ["118", 6],
    ] as const) {
      await page.getByRole("button", { name: /^Current time/ }).click();
      await page.getByLabel("Go to time").pressSequentially(frame);
      await page.keyboard.press("Enter");
      await expect.poll(() => picture(page)).toBe(shown);
      await page.waitForTimeout(250);
      expect(await picture(page)).toBe(shown);
    }
  });
