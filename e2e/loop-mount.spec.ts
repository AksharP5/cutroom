import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";

test("a looping clip in a trimmed mount, and in a scene inside a scene, plays from its in-point where the mount opens, as export does, on the timeline and its copy", async ({
  page,
  request,
}, info) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Loop mount", width: 640, height: 360, duration: 12 },
      })
    ).json(),
  );
  const scenes = join(project.path, "scenes");
  await mkdir(scenes, { recursive: true });
  // Four seconds whose left channel names its own sample, quietly.
  const samples = 4 * 48_000;
  const wav = Buffer.alloc(44 + samples * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 4, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48_000, 24);
  wav.writeUInt32LE(192_000, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 4, 40);
  for (let n = 0; n < samples; n++) wav.writeInt16LE(n % 4096, 44 + n * 4);
  await writeFile(join(scenes, "index.wav"), wav);
  await writeFile(
    join(scenes, "bed.html"),
    `<template><main id="bed-scene" data-composition-id="bed-scene" data-width="640" data-height="360" data-fps="30" data-duration="10">
      <audio id="bed" class="clip" src="index.wav" loop data-start="0" data-duration="10" data-media-start="1" data-track-index="0"></audio>
    </main></template>`,
  );
  await writeFile(
    join(scenes, "wrap.html"),
    `<template><main id="wrap-scene" data-composition-id="wrap-scene" data-width="640" data-height="360" data-fps="30" data-duration="5">
      <div id="inner" data-composition-id="bed-scene" data-composition-src="scenes/bed.html" data-start="0" data-duration="5" data-media-start="0.5" data-track-index="0"></div>
    </main></template>`,
  );
  // The direct mount's origin is 0.5 s. Export restarts the loop at its 1 s in-point where the mount
  // opens at 2 s, so timeline second t plays source second t - 1 until the loop wraps at 5 s. The
  // scene inside a scene does the same from 7 s, whatever both mounts trim: t - 6 until 10 s.
  await writeFile(
    join(project.path, "index.html"),
    `<main id="main" data-composition-id="main" data-fps="30" data-width="640" data-height="360" data-duration="12">
      <div id="mount" data-composition-id="bed-scene" data-composition-src="scenes/bed.html" data-start="2" data-duration="5" data-media-start="1.5" data-track-index="0"></div>
      <div id="nest" data-composition-id="wrap-scene" data-composition-src="scenes/wrap.html" data-start="7" data-duration="5" data-media-start="1" data-track-index="0"></div>
    </main>`,
  );
  const duplicated = await request.post(
    `/api/cutroom/projects/${project.id}/timelines/duplicate`,
    { data: { name: "Copy" } },
  );
  expect(duplicated.ok(), await duplicated.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  const stage = page.locator(".edit-stage");
  const play = page.getByRole("button", { name: "Play", exact: true });
  for (const timeline of ["index", "Copy"]) {
    if (timeline === "Copy") {
      await page.getByText("Media", { exact: true }).first().click();
      const media = page.getByRole("region", { name: "Media", exact: true });
      await media.getByRole("button", { name: /^Compositions/ }).click();
      await media.locator('[data-path="Copy.html"]').dblclick();
      await expect(
        page.getByRole("navigation", { name: "Composition" }),
      ).toHaveText("Copy");
    }
    await expect(stage).toHaveAttribute("data-preview-ready");
    for (const { host, from, to, offset } of [
      { host: "mount", from: 2, to: 5, offset: 1 },
      { host: "nest", from: 7, to: 10, offset: 6 },
    ]) {
      await seekFrame(page, from * 30);
      await play.click();
      const readings = await page
        .frameLocator("iframe[data-live]")
        .locator(`#${host} audio`)
        .evaluate(
          async (element, [from, to]) => {
            const { __player: player } = window as Window & {
              __player?: { getTime(): number };
            };
            if (!player) throw new Error("The playback runtime is missing.");
            const media = element as HTMLAudioElement;
            const readings: { time: number; source: number }[] = [];
            while (readings.length < 40) {
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => resolve()),
              );
              const time = player.getTime();
              // Stop before the wrap: the viewer's own loop wrap is checked separately.
              if (time > from + 0.2 && time < to - 0.2 && !media.paused)
                readings.push({ time, source: media.currentTime });
            }
            return readings;
          },
          [from, to],
        );
      await play.click();
      await writeFile(
        info.outputPath(`loop-readings-${timeline}-${host}.json`),
        JSON.stringify(readings, null, 2),
      );
      const drift = Math.max(
        ...readings.map(({ time, source }) =>
          Math.abs(source - (time - offset)),
        ),
      );
      expect(drift, `${timeline} ${host}`).toBeLessThan(0.06);
    }
  }
});
