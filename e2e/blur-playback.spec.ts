import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { waitForPreview } from "./preview-ready";

test.use({ trace: "off" });

test("GPU playback runs on into a blur without waiting for the footage to load", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const project = ProjectSchema.parse(
    await (
      await request.fetch("/api/cutroom/projects", {
        method: "POST",
        data: { name: "Blur ahead", width: 640, height: 360, duration: 6 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "testsrc2=size=640x360:rate=30:duration=6",
    ...["-c:v", "libx264", "-preset", "veryfast", "-g", "30"],
    ...[
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      join(project.path, "shot.mp4"),
    ],
  ]);
  const edit = async (commands: CommandInput[]) => {
    const { revision } = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const response = await request.post(
      `/api/cutroom/projects/${project.id}/commands`,
      { data: { expectedRevision: revision, commands } },
    );
    expect(response.ok(), await response.text()).toBe(true);
  };
  await edit([
    {
      type: "insert",
      mode: "place",
      track: 0,
      at: 0,
      clip: { kind: "video", src: "shot.mp4", duration: 180 },
    },
    { type: "setTrack", index: 3, kind: "video" },
    {
      type: "insert",
      mode: "place",
      track: 3,
      at: 75,
      clip: { kind: "adjustment", duration: 60, region: { effect: "blur" } },
    },
  ]);
  const LOAD_MS = 500;
  await page.route(/shot\.mp4/, async (route) => {
    if (route.request().resourceType() === "media")
      await new Promise((resolve) => setTimeout(resolve, LOAD_MS));
    await route.continue().catch(() => {});
  });
  await page.goto(`/#project/${project.id}`);
  await waitForPreview(page);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  const player = page.frameLocator("iframe[data-live]").locator("html");
  const played = player.evaluate(
    () =>
      new Promise<{ longestStop: number }>((resolve) => {
        const { __player } = window as unknown as {
          __player: { getTime(): number };
        };
        let time = 0;
        let since = performance.now();
        let longestStop = 0;
        const read = () => {
          const at = __player.getTime();
          if (at !== time) {
            if (time > 0)
              longestStop = Math.max(longestStop, performance.now() - since);
            time = at;
            since = performance.now();
          }
          if (at < 4) requestAnimationFrame(read);
          else resolve({ longestStop });
        };
        read();
      }),
  );
  await page.keyboard.press("Space");
  await expect(stage).toHaveAttribute("data-pipeline", "off");
  expect((await played).longestStop).toBeLessThan(300);
});
