import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";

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
