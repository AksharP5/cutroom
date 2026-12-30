import type { APIRequestContext, Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

// Playwright's trace takes screenshots, which make the viewer draw again.
test.use({ trace: "off" });

/** Opens red footage with a green photo over it, under these looks. */
async function open(page: Page, request: APIRequestContext, looks: string) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Look", width: 640, height: 360, duration: 3 },
      })
    ).json(),
  );
  const colour = (value: string, size: string, ...output: string[]) =>
    promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", `color=${value}:s=${size}:r=30`],
      ...output,
    ]);
  await colour(
    "0xd84b49",
    "640x360",
    ...["-t", "3", "-pix_fmt", "yuv420p", join(project.path, "footage.mp4")],
  );
  await colour(
    "0x90d030",
    "140x90",
    ...["-pix_fmt", "rgb24", "-frames:v", "1", join(project.path, "photo.png")],
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>body{margin:0}main{position:relative;width:640px;height:360px}video,.card{position:absolute;top:0;left:0}</style></head><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="3" data-fps="30">
<video id="footage" muted src="footage.mp4" data-start="0" data-duration="3" data-track-index="0"></video>
<div id="card" class="clip card" data-start="0" data-duration="3" data-track-index="1"><img src="photo.png"></div>
${looks}
</main></body></html>`,
  );
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  return project;
}

/** How green the footage and the photo are in each frame the viewer shows meanwhile. */
async function record(page: Page, during: () => Promise<void>) {
  const box = (await page.locator(".edit-picture").boundingBox())!;
  const session = await page.context().newCDPSession(page);
  const shots: string[] = [];
  session.on("Page.screencastFrame", ({ data, sessionId }) => {
    shots.push(data);
    void session.send("Page.screencastFrameAck", { sessionId });
  });
  await session.send("Page.startScreencast", { format: "png" });
  await during();
  await session.send("Page.stopScreencast");
  return page.evaluate(
    async ({ shots, box }) => {
      const frames: { footage: number; photo: number }[] = [];
      for (const shot of shots) {
        const image = new Image();
        image.src = "data:image/png;base64," + shot;
        await image.decode();
        const context = new OffscreenCanvas(
          image.width,
          image.height,
        ).getContext("2d")!;
        context.drawImage(image, 0, 0);
        const scale = image.width / innerWidth;
        const green = (x: number, y: number) =>
          context.getImageData(
            Math.round((box.x + box.width * x) * scale),
            Math.round((box.y + box.height * y) * scale),
            1,
            1,
          ).data[1]!;
        // Above the middle, where the viewer writes that it is still loading.
        frames.push({ footage: green(0.5, 0.2), photo: green(0.1, 0.1) });
      }
      return frames;
    },
    { shots, box },
  );
}

async function playThrough(page: Page) {
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(play).toHaveAttribute("aria-pressed", "false");
}

test("a look that starts during playback grades the footage and the photo under it", async ({
  page,
  request,
}) => {
  await open(
    page,
    request,
    `<div id="look" class="clip" data-cutroom-adjustment data-start="1" data-duration="2" data-track-index="2" data-color-grading='{"adjust":{"exposure":-1}}'></div>`,
  );
  const greens = await record(page, () => playThrough(page));
  // Both the footage and the photo should darken under the look.
  const graded = greens.filter(({ footage }) => footage < 55);
  expect(graded.length).toBeGreaterThan(20);
  expect(graded.filter(({ photo }) => Math.abs(photo - 104) > 4)).toEqual([]);
});

test("the picture never goes blank as looks start, overlap and end, or during an edit under one", async ({
  page,
  request,
}) => {
  const look = (id: string, start: number, end: number, track: number) =>
    `<div id="${id}" class="clip" data-cutroom-adjustment data-start="${start}" data-duration="${end - start}" data-track-index="${track}" data-color-grading='{"adjust":{"exposure":-1}}'></div>`;
  const { id } = await open(
    page,
    request,
    look("first", 0.5, 1, 2) +
      look("next", 1, 2.5, 2) +
      // Long enough for a runner that draws both looks without a graphics card to show some of it.
      look("over", 1.2, 2.2, 3),
  );
  // Without a picture, the viewer shows the page's white. The photo's green is 207.
  const blank = ({ photo }: { photo: number }) => photo > 230;
  const played = await record(page, () => playThrough(page));
  expect(played.filter(blank)).toEqual([]);
  // Untagged SD red has 80 green after conversion. A missing conversion adds a
  // flash of 75 at the handoff. The grade rounds by one level across GPUs.
  const level = (green: number) =>
    [80, 38, 19].find((value) => Math.abs(green - value) <= 1) ?? green;
  const levels = played.map(({ footage }) => level(footage));
  // A slow runner can skip the short stretch after the looks overlap.
  expect(new Set(levels)).toEqual(new Set([80, 38, 19]));
  expect([levels[0], levels.at(-1)]).toEqual([80, 80]);

  const stepped = await record(page, async () => {
    for (const key of ["ArrowLeft", "ArrowLeft", "ArrowRight"]) {
      await page.keyboard.press("Shift+" + key);
      await page.waitForTimeout(400);
    }
  });
  // The playhead went to 2 s, 1 s and back, each under a look.
  expect(stepped.at(-1)!.footage).toBeLessThan(55);
  expect(stepped.filter(blank)).toEqual([]);

  const api = `/api/cutroom/projects/${id}`;
  const edited = await record(page, async () => {
    for (const by of [1, -1]) {
      const { revision } = TimelineViewSchema.parse(
        await (await request.get(api + "/timeline")).json(),
      );
      const response = await request.post(api + "/commands", {
        data: {
          expectedRevision: revision,
          commands: [{ type: "move", clipIds: ["card"], by }],
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
      await page.waitForTimeout(700);
    }
  });
  expect(edited.filter(blank)).toEqual([]);
});
