import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

test("the audio inspector shows crossfade lengths and resets only the manual edge", async ({
  page,
  request,
  baseURL,
}) => {
  const { id, path } = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        headers: { origin: new URL(baseURL!).origin },
        data: { name: "Dialogue fades", duration: 6 },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:duration=10",
    join(path, "Dialogue.wav"),
  ]);
  await writeFile(
    join(path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-duration="6" data-fps="30" data-width="320" data-height="180">
      <audio id="first" src="Dialogue.wav" data-track-index="1" data-start="0" data-duration="2"></audio>
      <audio id="middle" src="Dialogue.wav" data-track-index="1" data-start="2" data-duration="2" data-media-start="3"></audio>
      <audio id="last" src="Dialogue.wav" data-track-index="1" data-start="4" data-duration="2" data-media-start="6" data-fade-out="0.2"></audio>
    </main>`,
  );
  await page.goto(`/#project/${id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(3);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Shift+t");
  await expect(page.locator("[data-transition]")).toHaveCount(2);
  const audio = page.locator(".inspector-audio");
  const fadeIn = audio.getByRole("textbox", { name: "Fade in" });
  const fadeOut = audio.getByRole("textbox", { name: "Fade out" });
  await page
    .locator('[data-clip="middle"]')
    .click({ position: { x: 30, y: 12 } });
  await page.keyboard.press("Control+9");
  await expect(fadeIn).toHaveValue("2 f");
  await expect(fadeOut).toHaveValue("2 f");
  await expect(fadeIn).toBeDisabled();
  await expect(fadeOut).toBeDisabled();
  await expect(audio).toContainText("Transitions set both fades.");
  await page
    .locator('[data-clip="last"]')
    .click({ position: { x: 30, y: 12 } });
  await expect(fadeOut).toBeEditable();
  await expect(fadeOut).toHaveValue("6 f");
  await audio.getByText("Fade", { exact: true }).dblclick();
  await expect(fadeOut).toHaveValue("0 f");
  await expect(fadeIn).toHaveValue("2 f");
  await expect(fadeIn).toBeDisabled();
  await page.keyboard.press("Control+z");
  await expect(fadeOut).toHaveValue("6 f");
  await expect(fadeIn).toHaveValue("2 f");
});

test("several clips take one fade and one mute, each in one undo step", async ({
  page,
  request,
  baseURL,
}) => {
  const { id, path } = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        headers: { origin: new URL(baseURL!).origin },
        data: { name: "Many fades", duration: 6 },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    ..."-v error -f lavfi -i testsrc2=s=320x180:r=30:d=6 -f lavfi -i sine=frequency=330:duration=6 -c:v libx264 -preset ultrafast -c:a aac".split(
      " ",
    ),
    join(path, "Take.mp4"),
  ]);
  await writeFile(
    join(path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-duration="6" data-fps="30" data-width="320" data-height="180">
      <video id="first" src="Take.mp4" data-has-audio="true" data-track-index="0" data-start="0" data-duration="2" data-fade-out="0.2"></video>
      <video id="second" src="Take.mp4" data-has-audio="true" data-track-index="0" data-start="2" data-duration="2" data-media-start="1"></video>
      <video id="third" src="Take.mp4" data-has-audio="true" data-track-index="0" data-start="4" data-duration="2" data-media-start="3"></video>
    </main>`,
  );
  const clips = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`/api/cutroom/projects/${id}/timeline`)).json(),
    ).timeline.clips;
  await page.goto(`/#project/${id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(3);
  await page.locator('[data-clip="second"]').click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+9");
  const audio = page.locator(".inspector-audio");
  const fadeIn = audio.getByRole("textbox", { name: "Fade in" });
  const fadeOut = audio.getByRole("textbox", { name: "Fade out" });
  await expect(fadeIn).toHaveValue("0 f");
  await expect(fadeOut).toHaveValue("Mixed");
  await fadeOut.fill("4");
  await fadeOut.press("Enter");
  await expect(fadeOut).toHaveValue("4 f");
  await expect
    .poll(async () => (await clips()).map((clip) => clip.fadeOut))
    .toEqual([4, 4, 4]);
  await page.keyboard.press("Control+z");
  await expect(fadeOut).toHaveValue("Mixed");
  await expect
    .poll(async () => (await clips()).map((clip) => clip.fadeOut))
    .toEqual([6, 0, 0]);
  const mute = audio.getByRole("checkbox", { name: "Mute clip audio" });
  await mute.check();
  await expect
    .poll(async () => (await clips()).every((clip) => clip.audioMuted))
    .toBe(true);
  await page.keyboard.press("Control+z");
  await expect(mute).not.toBeChecked();
  await expect
    .poll(async () => (await clips()).some((clip) => clip.audioMuted))
    .toBe(false);
});
