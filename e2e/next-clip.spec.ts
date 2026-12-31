import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Frame, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

interface Placed {
  id: string;
  src: string;
  start: number;
  duration: number;
  from: number;
}

async function openCuts(
  page: Page,
  request: APIRequestContext,
  sources: string[],
  clips: Placed[],
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Next clip", width: 640, height: 360, duration: 12 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "testsrc2=size=640x360:rate=30:duration=20,noise=alls=40:allf=t",
    ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30"],
    ...["-pix_fmt", "yuv420p", "-movflags", "+faststart"],
    join(project.path, sources[0]!),
  ]);
  for (const name of sources.slice(1))
    await promisify(execFile)("cp", [
      join(project.path, sources[0]!),
      join(project.path, name),
    ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="12" data-fps="30">
${clips.map(({ id, src, start, duration, from }) => `<video id="${id}" class="clip" muted src="${src}" data-start="${start}" data-duration="${duration}" data-media-start="${from}" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%"></video>`).join("\n")}
</main></body></html>`,
  );
  await page.addInitScript(() => {
    if (window === window.top) {
      localStorage.setItem("cutroom.footagePipeline", "false");
      return;
    }
    const events: { id: string; type: string; at: number }[] = [];
    Object.assign(window, { mediaEvents: events });
    for (const type of ["seeking", "waiting", "playing", "loadedmetadata"])
      document.addEventListener(
        type,
        ({ target }) => {
          if (target instanceof HTMLVideoElement)
            events.push({ id: target.id, type, at: target.currentTime });
        },
        true,
      );
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const element = await page.locator("iframe[data-live]").elementHandle();
  return (await element!.contentFrame())!;
}

const mediaEvents = (preview: Frame) =>
  preview.evaluate(
    () =>
      (
        window as unknown as {
          mediaEvents: { id: string; type: string; at: number }[];
        }
      ).mediaEvents,
  );

test("a clip rests on its first frame before its cut comes", async ({
  page,
  request,
}) => {
  // The picture index can place the source on frame zero before the runtime gets metadata.
  await page.addInitScript(() => {
    document.addEventListener(
      "loadedmetadata",
      ({ target }) => {
        if (target instanceof HTMLVideoElement && target.id === "two")
          target.currentTime = 0;
      },
      true,
    );
  });
  const preview = await openCuts(
    page,
    request,
    ["take.mp4"],
    [
      { id: "one", src: "take.mp4", start: 0, duration: 1.5, from: 2 },
      { id: "two", src: "take.mp4", start: 1.5, duration: 1.5, from: 8 },
      { id: "three", src: "take.mp4", start: 3, duration: 6, from: 14 },
    ],
  );
  await expect
    .poll(() =>
      preview
        .locator("#two")
        .evaluate((video: HTMLVideoElement) => video.currentTime),
    )
    .toBeCloseTo(8, 1);
  await page.keyboard.press("Space");
  await expect
    .poll(async () =>
      (await mediaEvents(preview)).some(
        ({ id, type }) => id === "three" && type === "playing",
      ),
    )
    .toBe(true);
  const events = await mediaEvents(preview);
  const placed = events.findIndex(
    ({ id, type }) => id === "three" && type === "seeking",
  );
  expect(events[placed]!.at).toBeCloseTo(14, 1);
  expect(placed).toBeLessThan(
    events.findIndex(({ id, type }) => id === "two" && type === "playing"),
  );
});

test("a clip playback waits for keeps loading when the clip after it loads", async ({
  page,
  request,
}) => {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/preview\/late\.mp4/, async (route) => {
    const start = Number(
      /bytes=(\d+)-/.exec(route.request().headers().range ?? "")?.[1] ?? 0,
    );
    // Enough to know the length, and not the picture at the in-point.
    if (start > 0) await released;
    await route
      .continue(
        start > 0
          ? {}
          : {
              headers: {
                ...route.request().headers(),
                range: "bytes=0-1048575",
              },
            },
      )
      .catch(() => {});
  });
  const preview = await openCuts(
    page,
    request,
    ["take.mp4", "late.mp4", "after.mp4"],
    [
      { id: "one", src: "take.mp4", start: 0, duration: 3, from: 2 },
      { id: "two", src: "late.mp4", start: 3, duration: 3, from: 8 },
      { id: "three", src: "after.mp4", start: 6, duration: 3, from: 14 },
    ],
  );
  // A frame that comes late at the cut leaves the playhead past the clip's first frame.
  await preview.evaluate(() => {
    const { __player } = window as unknown as {
      __player: { getTime(): number };
    };
    const stall = () => {
      const left = 3 - __player.getTime();
      if (left > 0.05) return void requestAnimationFrame(stall);
      const until = performance.now() + (left + 0.04) * 1000;
      while (performance.now() < until);
    };
    requestAnimationFrame(stall);
  });
  await page.keyboard.press("Space");
  await expect
    .poll(async () =>
      (await mediaEvents(preview))
        .map(({ id, type }) => `${id} ${type}`)
        .filter((event) =>
          ["two waiting", "three loadedmetadata"].includes(event),
        ),
    )
    .toEqual(["two waiting", "three loadedmetadata"]);
  release();
  await expect
    .poll(async () =>
      (await mediaEvents(preview)).some(
        ({ id, type }) => id === "two" && type === "playing",
      ),
    )
    .toBe(true);
  const sought = (await mediaEvents(preview))
    .filter(({ id, type }) => id === "two" && type === "seeking")
    .map(({ at }) => at);
  expect(Math.max(...sought)).toBeCloseTo(8, 2);
});
