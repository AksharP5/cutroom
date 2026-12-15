import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test("metadata arriving while paused still applies script visibility, timing edits and late lengths", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Paused metadata",
          width: 640,
          height: 360,
          duration: 10,
        },
      })
    ).json(),
  );
  const ffmpeg = (...args: string[]) =>
    promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", ...args]);
  await ffmpeg(
    "-i",
    "testsrc2=s=640x360:r=30:d=10",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(project.path, "talk.mp4"),
  );
  await ffmpeg("-i", "sine=duration=2", join(project.path, "intro.wav"));
  // "after" starts where the unauthored intro ends, so its window moves when the intro's
  // metadata arrives.
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="10"><video id="talk" src="talk.mp4" muted data-start="0" data-duration="10" data-media-start="0" data-track-index="0"></video><audio id="intro" src="intro.wav" data-start="0" data-media-start="0" data-track-index="1"></audio><div id="later" class="clip" data-start="6" data-duration="2" data-track-index="2">Later</div><div id="after" class="clip" data-start="intro" data-duration="3" data-track-index="3">After</div></main></body></html>',
  );
  let releaseIntro = () => {};
  const introHeld = new Promise<void>((resolve) => (releaseIntro = resolve));
  await page.route("**/intro.wav*", async (route) => {
    await introHeld;
    await route.continue();
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page);
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("00000100");
  await page.keyboard.press("Enter");
  const frame = page.locator("iframe[data-live]").contentFrame();
  const later = frame.locator("#later");
  const after = frame.locator("#after");
  await expect(later).toBeHidden();
  await expect(after).toBeVisible();

  // Reloading the clip under the playhead delivers metadata that moves no window. Read right
  // after that event's pass: a later pass would hide what this one missed.
  const reloadTalk = (change?: "show" | "move") =>
    later.evaluate(
      (later, change) =>
        new Promise<string>((done) => {
          const talk = document.getElementById("talk") as HTMLVideoElement;
          talk.addEventListener(
            "loadedmetadata",
            () => done(getComputedStyle(later).visibility),
            { once: true },
          );
          if (change === "show") later.style.visibility = "visible";
          if (change === "move") later.setAttribute("data-start", "0.5");
          talk.load();
        }),
      change,
    );
  // The first one settles the paused pass the later ones can skip from.
  await reloadTalk();
  expect(await reloadTalk("show")).toBe("hidden");
  expect(await reloadTalk("move")).toBe("visible");

  await after.evaluate((after) => {
    const shown = new Promise<string>((done) =>
      document
        .getElementById("intro")!
        .addEventListener(
          "loadedmetadata",
          () => done(getComputedStyle(after).visibility),
          { once: true },
        ),
    );
    Object.assign(window, { afterIntro: shown });
  });
  releaseIntro();
  expect(
    await after.evaluate(
      () => (window as unknown as { afterIntro: Promise<string> }).afterIntro,
    ),
  ).toBe("hidden");
});
