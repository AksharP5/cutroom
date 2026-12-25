import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";

const CUTS = 13;
const SECONDS = 0.73;

test("each sound starts at its cut when frames come slowly", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Sound starts", width: 320, height: 240, duration: 10 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=30"],
    ...["-c:a", "aac", join(project.path, "voice.m4a")],
  ]);
  const seconds = (value: number) => Number(value.toFixed(6));
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="${seconds(CUTS * SECONDS)}">
${Array.from(
  { length: CUTS },
  (_, index) =>
    `<audio id="voice-${index}" src="voice.m4a" data-start="${seconds(index * SECONDS)}" data-duration="${SECONDS}" data-media-start="${index * 2 + 1}" data-track-index="0"></audio>`,
).join("\n")}
</main></body></html>`,
  );
  await page.addInitScript(() => {
    if (window === window.top) return;
    window.requestAnimationFrame = (draw) =>
      window.setTimeout(() => draw(performance.now()), 100);
    window.cancelAnimationFrame = (id) => window.clearTimeout(id);
    const starts: Record<string, number> = {};
    Object.assign(window, { starts });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      starts[this.id] ??= performance.now();
      return play.call(this);
    };
  });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const preview = page
    .frames()
    .find((frame) => frame.url().includes("/api/isolated/"))!;
  const read = () =>
    preview.evaluate(
      () => (window as unknown as { starts: Record<string, number> }).starts,
    );
  await expect
    .poll(async () => Object.keys(await read()).length, { timeout: 30_000 })
    .toBe(CUTS);
  const starts = await read();
  // The first piece starts with Play itself, before the playhead moves.
  const late = Array.from({ length: CUTS - 2 }, (_, index) =>
    Math.abs(
      starts[`voice-${index + 2}`]! -
        starts[`voice-${index + 1}`]! -
        SECONDS * 1000,
    ),
  ).sort((a, b) => a - b);
  expect(late[late.length >> 1], late.join(" ")).toBeLessThan(10);
});
