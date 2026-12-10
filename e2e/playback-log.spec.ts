import { ProjectSchema } from "../src/shared/project";
import { PlaybackSampleSchema } from "../src/shared/playbackLog";
import { expect, test } from "./fixtures";

test("playing to the end writes how playback kept up to the local log", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Playback log", width: 640, height: 360, duration: 2 },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  const written = page.waitForResponse("/api/cutroom/playback-log");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const response = await written;
  expect(response.status()).toBe(204);
  const sample = PlaybackSampleSchema.parse(response.request().postDataJSON());
  expect(sample).toMatchObject({
    project: project.id,
    path: "html",
    reason: "it has no video to draw",
    clips: 3,
    rate: 1,
  });
  expect(sample.onTime).toBeGreaterThan(0);
  expect(sample.due).toBeGreaterThanOrEqual(sample.onTime);
});
