import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { timelineWorkload } from "../scripts/timeline-performance";
import { expect, test } from "./fixtures";

test("Footage lists each file once per timeline on a 1,000-clip cut", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const project = await timelineWorkload(request, 1000);
  await mkdir(join(project.path, "broll"));
  await mkdir(join(project.path, "compositions"));
  for (const file of ["broll/street.mp4", "broll/desk.mp4"])
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30:duration=3",
      "-y",
      join(project.path, file),
    ]);
  const index = join(project.path, "index.html");
  const broll = Array.from(
    { length: 25 },
    (_, clip) =>
      `<video id="broll-${clip}" src="broll/${clip % 2 ? "street" : "desk"}.mp4" muted data-start="${clip * 40}" data-duration="2" data-track-index="3"></video>`,
  ).join("");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace("</main>", `${broll}</main>`),
  );
  await writeFile(
    join(project.path, "compositions/intro.html"),
    '<!doctype html><html><body><main data-composition-id="intro" data-width="1920" data-height="1080" data-duration="4"><video id="intro-0" src="../talk.mp4" data-start="0" data-duration="2" data-track-index="0"></video><video id="intro-1" src="../talk.mp4" data-start="2" data-duration="2" data-track-index="0"></video></main></body></html>',
  );
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Script", exact: true }).click();
  const footage = page.getByLabel("Footage", { exact: true });
  await footage.click();
  // 960 talk.mp4 clips and 25 B-roll clips in the main timeline, two more in intro.
  await expect
    .poll(async () => (await page.getByRole("option").allTextContents()).sort())
    .toEqual(["desk.mp4", "street.mp4", "talk.mp4", "talk.mp4 (intro)"]);
  await page.getByRole("option", { name: "talk.mp4 (intro)" }).click();
  await expect(footage).toHaveText("talk.mp4 (intro)");
  await expect(footage).toHaveAttribute(
    "value",
    "compositions/intro.html:talk.mp4",
  );
});
