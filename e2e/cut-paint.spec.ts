import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import sharp from "sharp";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";
import { timelineClip, timelinePick } from "./timeline-picks";

const clips = [
  { id: "red", color: "0xbc3748" },
  { id: "blue", color: "0x3748bc" },
  { id: "graded", color: "0x37bc48" },
];
const clipSeconds = 2;

async function pictureColor(page: Page) {
  const box = (await page.locator(".edit-picture").boundingBox())!;
  const png = await page.screenshot({
    clip: {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      width: 1,
      height: 1,
    },
  });
  const [red, , blue] = await sharp(png).removeAlpha().raw().toBuffer();
  return red! > blue! ? "red" : "blue";
}

test("the next clip is painted out of sight before its cut", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Cut paint", width: 640, height: 360, duration: 6 },
      })
    ).json(),
  );
  for (const { id, color } of clips)
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `color=c=${color}:size=640x360:rate=30:duration=${clipSeconds}`,
      ...["-c:v", "libx264", "-preset", "veryfast"],
      ...["-pix_fmt", "yuv420p", join(project.path, `${id}.mp4`)],
    ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="6" data-fps="30">
${clips.map(({ id }, index) => `<video id="${id}" class="clip" muted src="${id}.mp4" data-start="${index * clipSeconds}" data-duration="${clipSeconds}" data-media-start="0" data-track-index="0"${id === "graded" ? ` data-color-grading='{"adjust":{"contrast":0.1}}'` : ""} style="position:absolute;inset:0;width:100%;height:100%"></video>`).join("\n")}
</main></body></html>`,
  );
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const element = await page.locator("iframe[data-live]").elementHandle();
  const preview = (await element!.contentFrame())!;
  const { x, y } = await timelinePick(
    page,
    await timelineClip(request, project.id, "blue"),
  );
  await page.mouse.click(x, y);
  await page.keyboard.press("Home");
  const outline = page.locator(".edit-select-outline");
  await expect(outline).toBeHidden();
  await outline.evaluate((outline) => {
    new MutationObserver(() => {
      if (outline.checkVisibility()) outline.dataset.shown = "";
    }).observe(outline, { attributeFilter: ["hidden", "style"] });
  });
  /** Plays to `until` and returns the clips shown, and those painted behind a mask, in each frame. */
  const play = async (until: number) => {
    const frames = preview.evaluate(
      (until) =>
        new Promise<{ at: number; shown: string[]; masked: string[] }[]>(
          (resolve) => {
            const { __player } = window as unknown as {
              __player: { getTime(): number };
            };
            const frames: { at: number; shown: string[]; masked: string[] }[] =
              [];
            const read = () => {
              const at = __player.getTime();
              const painted = [...document.querySelectorAll("video")].filter(
                (video) => getComputedStyle(video).visibility === "visible",
              );
              const isMasked = (video: Element) =>
                getComputedStyle(video).maskImage !== "none";
              frames.push({
                at,
                shown: painted
                  .filter((video) => !isMasked(video))
                  .map(({ id }) => id),
                masked: painted.filter(isMasked).map(({ id }) => id),
              });
              if (at >= until) resolve(frames);
              else requestAnimationFrame(read);
            };
            read();
          },
        ),
      until,
    );
    await page.keyboard.press("Space");
    const played = (await frames).filter(({ at }) => at > 0.1);
    await page.keyboard.press("Space");
    return played;
  };

  const beforeCut = await play(1.7);
  expect(beforeCut.every(({ shown }) => shown.join() === "red")).toBe(true);
  const early = beforeCut.filter(({ masked }) => masked.includes("blue"));
  expect(early.length).toBeGreaterThan(0);
  expect(early[0]!.at).toBeGreaterThan(1.45);
  await expect(preview.locator("#blue")).toBeHidden();
  expect(await pictureColor(page)).toBe("red");
  await expect(outline).not.toHaveAttribute("data-shown");

  const acrossCut = (await play(3.8)).filter(({ at }) => at > 1.8);
  expect([
    ...new Set(acrossCut.map(({ shown, masked }) => `${shown} over ${masked}`)),
  ]).toEqual(["red over blue", "blue over "]);
  expect(await pictureColor(page)).toBe("blue");
  await expect(outline).toBeVisible();
});

test("a saved style takes over during Play while cuts come close together", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Close cuts", width: 640, height: 360, duration: 40 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "testsrc2=size=640x360:rate=30:duration=10",
    ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30"],
    ...["-pix_fmt", "yuv420p", join(project.path, "take.mp4")],
  ]);
  const stylesheet = join(project.path, "page.css");
  await writeFile(stylesheet, "body{background:#000}");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><link rel="stylesheet" href="page.css"><style>html,body{margin:0}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="40" data-fps="30">
${Array.from({ length: 100 }, (_, index) => `<video id="take-${index}" class="clip" muted src="take.mp4" data-start="${(index * 0.4).toFixed(1)}" data-duration="0.4" data-media-start="${(index * 1.7) % 9}" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video>`).join("\n")}
</main></body></html>`,
  );
  await page.addInitScript(() => {
    if (window === window.top)
      localStorage.setItem("cutroom.footagePipeline", "false");
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const live = page.locator("iframe[data-live]");
  const saved = (await live.getAttribute("src"))!;
  await page.keyboard.press("Space");
  await writeFile(stylesheet, "body{background:#111}");
  await expect(live).not.toHaveAttribute("src", saved);
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
