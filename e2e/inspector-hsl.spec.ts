import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("HSL secondary values show whole at their saved precision", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "HSL", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...[
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=0x808080:s=640x360:r=30:d=2",
    ],
    ...["-vf", "format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast"],
    join(project.path, "grey.mp4"),
  ]);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      (_match, attributes: string) =>
        `<main${attributes}>\n<video id="a" class="clip" muted src="grey.mp4" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" data-start="0" data-duration="2" data-track-index="0"></video>\n</main>`,
    ),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.pick({ revision: true }).parse(
    await (await request.get(`${api}/timeline`)).json(),
  );
  // The widest values each field can hold, and a hue that wraps to 326.30999999999995 in floating point.
  const grade = {
    secondaries: [
      {
        key: {
          hue: { center: 326.31, range: 123.4567, softness: 56.5432 },
          saturation: { min: 0.9998, max: 0.9999, softness: 0.4999 },
          luma: { min: 0.0001, max: 0.9999, softness: 0.4999 },
        },
        correction: {
          hueShift: -179.9999,
          saturation: -0.9999,
          luma: -0.9999,
          temperature: -0.9999,
          tint: -0.9999,
        },
      },
    ],
  };
  const response = await request.post(`${api}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [{ type: "setClip", clipId: "a", grade }],
    },
  });
  expect(response.ok(), await response.text()).toBe(true);

  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  await page.locator('.tl-lanes [data-clip="a"]').click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.locator("summary", { hasText: /^Colour/ }).click();
  const secondaries = inspector.getByRole("region", { name: "HSL secondary" });
  await expect(
    secondaries.getByRole("textbox", { name: "Hue center" }),
  ).toHaveValue("326.31°");
  await expect(
    secondaries.getByRole("textbox", { name: "Hue shift" }),
  ).toHaveValue("-179.9999°");
  const clipped = await secondaries
    .getByRole("textbox")
    .evaluateAll((fields) =>
      fields
        .filter((field) => field.scrollWidth > field.clientWidth)
        .map((field) => field.getAttribute("aria-label")),
    );
  expect(clipped).toEqual([]);
});
