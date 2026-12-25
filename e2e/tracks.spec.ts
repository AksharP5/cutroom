import { startMediaDrag } from "./media-drag";
import { z } from "zod";
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { CommandInput } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { openMenuGroup } from "./menus";

const exec = promisify(execFile);

/** A real Media-panel drag, including dragstart's protected data and the dragover preview. */
async function drop(
  page: Page,
  file: string,
  destination: () => Promise<{ x: number; y: number }>,
) {
  const row = page
    .getByRole("region", { name: "Media", exact: true })
    .getByRole("listitem")
    .filter({ hasText: file });
  await startMediaDrag(page, row);
  const point = await destination();
  await page.mouse.move(point.x, point.y, { steps: 12 });
  await page.mouse.move(point.x, point.y);
  await expect(page.locator(".tl-ghost")).toBeVisible();
  await page.mouse.up();
}

async function makeMedia(directory: string) {
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=320x180:r=30:d=2",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${tones.picture}:duration=2`,
    "-vf",
    // Tagged BT.709, so every Chromium draws it as pure red: untagged SD is BT.601.
    "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(directory, "Picture.mp4"),
  ]);
  for (const [name, frequency] of [
    ["Voice", tones.voice],
    ["Music", tones.music],
  ] as const)
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:duration=2`,
      join(directory, `${name}.wav`),
    ]);
}

const tones = { picture: 440, voice: 660, music: 880 };

/** Returns a function that plays the project from its start and names the sounds that are heard. */
async function listen(page: Page) {
  await page.addInitScript((tones) => {
    if (window === window.top) return;
    const taps: AnalyserNode[] = [];
    const connect = AudioNode.prototype.connect as (
      this: AudioNode,
      ...args: unknown[]
    ) => unknown;
    AudioNode.prototype.connect = function (
      this: AudioNode,
      ...args: unknown[]
    ) {
      if (args[0] === this.context.destination) {
        const tap = this.context.createAnalyser();
        tap.fftSize = 4096;
        tap.smoothingTimeConstant = 0;
        connect.call(this, tap);
        taps.push(tap);
      }
      return connect.call(this, ...args);
    } as typeof AudioNode.prototype.connect;
    const readings: { time: number; heard: string[] }[] = [];
    Object.assign(window, { readings });
    const levels = new Float32Array(2048);
    setInterval(() => {
      const player = (
        window as unknown as {
          __player?: { getTime(): number; isPlaying(): boolean };
        }
      ).__player;
      // A sound's sudden start spreads over every frequency.
      if (!player?.isPlaying() || player.getTime() < 0.3) return;
      const heard = taps.flatMap((tap) => {
        tap.getFloatFrequencyData(levels);
        const bin = tap.context.sampleRate / tap.fftSize;
        return Object.entries(tones)
          .filter(([, hertz]) => levels[Math.round(hertz / bin)]! > -60)
          .map(([name]) => name);
      });
      readings.push({ time: player.getTime(), heard });
    }, 50);
  }, tones);
  const takeReadings = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("body")
      .evaluate(() =>
        (
          window as unknown as {
            readings: { time: number; heard: string[] }[];
          }
        ).readings.splice(0),
      );
  return async () => {
    // Space presses a track button that still has the focus.
    await page.getByRole("region", { name: "Viewer", exact: true }).click();
    await page.keyboard.press("k");
    await page.keyboard.press("Home");
    await takeReadings();
    await page.keyboard.press("Space");
    const heard = new Set<string>();
    await expect
      .poll(async () => {
        const readings = await takeReadings();
        for (const reading of readings)
          for (const name of reading.heard) heard.add(name);
        return readings.at(-1)?.time ?? 0;
      })
      .toBeGreaterThan(1.5);
    await page.keyboard.press("k");
    return [...heard].sort();
  };
}

async function exportAudio(page: Page, path: string, notice?: string) {
  await page.locator(".edit-export").click();
  const newExport = page.getByRole("button", {
    name: "New export",
    exact: true,
  });
  if (await newExport.count()) await newExport.click();
  await page
    .getByRole("textbox", { name: "File name", exact: true })
    .fill(path.split("/").at(-1) ?? "Export.mp4");
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await page.getByRole("button", { name: "Export MP4", exact: true }).click();
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await expect(page.getByRole("dialog")).toContainText("Finished", {
    timeout: 45_000,
  });
  if (notice) {
    await expect(page.getByRole("dialog")).toContainText(notice);
    await page.screenshot({ path: path.replace(/\.mp4$/, "-notice.png") });
  }
  const output = await page.request.get(
    `/api/render/${encodeURIComponent(jobId)}/download`,
  );
  await writeFile(path, await output.body());
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("region", { name: "Viewer", exact: true }).click();
  const { stdout } = await exec(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      "0.25",
      "-i",
      path,
      "-t",
      "1",
      "-vn",
      "-af",
      "pan=mono|c0=c0",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 2 ** 20 },
  );
  const samples = new Float32Array(
    stdout.buffer,
    stdout.byteOffset,
    stdout.byteLength / 4,
  );
  const levels = [440, 660, 880].map((frequency) => {
    let sin = 0,
      cos = 0;
    for (const [index, sample] of samples.entries()) {
      const angle = (2 * Math.PI * frequency * index) / 48000;
      sin += sample * Math.sin(angle);
      cos += sample * Math.cos(angle);
    }
    return (2 * Math.hypot(sin, cos)) / samples.length;
  });
  return { path, levels };
}

test("starter layout keeps new-track drops inside the lanes at 1440 by 900", async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Starter track drops",
          width: 320,
          height: 240,
          duration: 2,
        },
      })
    ).json(),
  );
  await makeMedia(project.path);
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  await expect(page.locator(".tl-lane.video")).toHaveCount(3);
  // Add picture above the starter's V1–V3. The old layout then left only 17px below A1.
  await drop(page, "Picture.mp4", async () => {
    const box = (await page.locator(".tl-drop-above").boundingBox())!;
    return { x: box.x + 2, y: box.y + box.height / 2 };
  });
  await expect.poll(async () => (await read()).clips.length).toBe(5);
  const scroll = page.locator(".tl-scroll");
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const lanes = page.locator(".tl-lanes");
  const row = page
    .getByRole("region", { name: "Media", exact: true })
    .getByRole("listitem")
    .filter({ hasText: "Voice.wav" });
  await startMediaDrag(page, row);
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const last = (await page.locator(".tl-lane.audio").last().boundingBox())!;
  await page.mouse.move(last.x + 2, last.y + last.height + 7, { steps: 12 });
  const ghost = page.locator(".tl-ghost");
  await expect(ghost).toContainText("New audio track");
  await page.screenshot({ path: info.outputPath("starter-drop-preview.png") });
  const bounds = (await lanes.boundingBox())!;
  const preview = (await ghost.boundingBox())!;
  expect(preview.y + preview.height).toBeLessThanOrEqual(
    bounds.y + bounds.height,
  );
  expect(
    await scroll.evaluate(
      (element) =>
        element.scrollHeight - element.scrollTop - element.clientHeight,
    ),
  ).toBeLessThanOrEqual(1);
  await page.mouse.up();
  await expect.poll(async () => (await read()).clips.length).toBe(6);
  const voice = (await read()).clips.find((clip) => clip.src === "Voice.wav")!;
  expect(voice.kind).toBe("audio");
  expect(voice.track).not.toBe(
    (await read()).clips.find((clip) => clip.link && clip.kind === "audio")!
      .track,
  );
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).clips.length).toBe(5);
  await expect(page.locator(".tl-lane.audio")).toHaveCount(1);
});

test("build and mix picture, voice and music with track drops, then export exactly what is audible", async ({
  page,
  request,
}, info) => {
  test.setTimeout(180_000);
  const created = await request.post("/api/cutroom/projects", {
    data: { name: "Tracks to mix on", width: 320, height: 240, duration: 2 },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const project = ProjectSchema.parse(await created.json());
  // An unknown root duration forces the producer through browser media discovery.
  await writeFile(
    join(project.path, "index.html"),
    '<!doctype html><html><head><style>html,body{margin:0;background:#000}main{position:relative;width:320px;height:180px}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-duration="0" data-fps="30"></main></body></html>',
  );
  await makeMedia(project.path);
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline;
  const heard = await listen(page);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const lanes = page.locator(".tl-lanes");
  const point = async (selector: string, offset = 0) => {
    const box = await page.locator(selector).boundingBox();
    if (!box) throw new Error(`No bounds for ${selector}`);
    return { x: box.x + 2, y: box.y + offset };
  };
  // Above V1 creates V2. Sound gets the first free audio track, without a second UI action.
  await drop(page, "Picture.mp4", () => point(".tl-drop-above", 3));
  await expect.poll(async () => (await read()).clips.length).toBe(2);
  const picture = (await read()).clips.find((clip) => clip.kind === "video")!;
  const sound = (await read()).clips.find((clip) => clip.kind === "audio")!;
  expect(picture.hasAudio).toBe(false);
  expect(sound.link).toBe(picture.link);
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => [
      (await read()).clips.length,
      (await read()).tracks.length,
    ])
    .toEqual([0, 0]);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(async () => (await read()).clips.length).toBe(2);
  const below = async () => {
    const box = await lanes.boundingBox();
    if (!box) throw new Error("No lanes");
    const y = await page
      .locator(".tl-lane.audio")
      .last()
      .evaluate((row) => row.getBoundingClientRect().bottom);
    return { x: box.x + 2, y: y + 7 };
  };
  await drop(page, "Voice.wav", below);
  await expect.poll(async () => (await read()).clips.length).toBe(3);
  await drop(page, "Music.wav", below);
  await expect.poll(async () => (await read()).clips.length).toBe(4);
  const head = (id: string) =>
    page.getByRole("group", { name: new RegExp(`^${id}:`) });
  const name = page.getByRole("textbox", { name: "Name A3", exact: true });
  await name.fill("Music");
  await name.press("Enter");
  await expect
    .poll(async () => (await read()).tracks.at(-1)?.name)
    .toBe("Music");
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).tracks.at(-1)?.name).toBeNull();
  await page.keyboard.press("Control+Shift+z");
  await expect
    .poll(async () => (await read()).tracks.at(-1)?.name)
    .toBe("Music");
  // A header context menu also adds an empty track in one undo step.
  await page.locator(".tl-head.audio").last().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add audio track" }).click();
  await expect(head("A4")).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(head("A4")).toHaveCount(0);

  const all = await exportAudio(page, info.outputPath("all.mp4"));
  for (const level of all.levels) expect(level).toBeCloseTo(0.125, 2);
  // M and S clicked during playback change what is heard, and export uses that same mix.
  await page.keyboard.press("Space");
  const mute = page.getByRole("button", { name: "Mute A3", exact: true });
  await head("A3").hover();
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await read()).tracks.at(-1)?.muted).toBe(true);
  await expect(
    page.frameLocator("iframe[data-live]").locator('audio[src="Music.wav"]'),
  ).toHaveAttribute("data-hidden", "");
  expect(await heard()).toEqual(["picture", "voice"]);
  const muted = await exportAudio(
    page,
    info.outputPath("music-muted.mp4"),
    "A3 muted.",
  );
  expect(muted.levels[0]).toBeCloseTo(all.levels[0], 2);
  expect(muted.levels[1]).toBeCloseTo(all.levels[1], 2);
  expect(muted.levels[2]).toBeLessThan(0.001);
  await page.keyboard.press("Space");
  await head("A2").hover();
  await page.getByRole("button", { name: "Solo A2", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await read()).tracks.find((track) => track.index === sound.track)
          ?.solo,
    )
    .toBe(false);
  await expect(
    page.frameLocator("iframe[data-live]").locator(`audio[id="${sound.id}"]`),
  ).toHaveAttribute("data-hidden", "");
  expect(await heard()).toEqual(["voice"]);
  await head("V2").hover();
  await page.getByRole("button", { name: "Enable V2", exact: true }).click();
  const solo = await exportAudio(
    page,
    info.outputPath("voice-solo.mp4"),
    "A2 soloed, other audio is silent. A3 muted.",
  );
  expect(solo.levels[0]).toBeLessThan(0.001);
  expect(solo.levels[1]).toBeCloseTo(all.levels[1], 2);
  expect(solo.levels[2]).toBeLessThan(0.001);
  const { stdout: pixel } = await exec(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      solo.path,
      "-frames:v",
      "1",
      "-vf",
      "scale=1:1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { encoding: "buffer" },
  );
  expect([...pixel].every((channel) => channel < 5)).toBe(true);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Solo A2", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(name).toHaveValue("Music");
});

test("browser-probed exports honor mute and solo for authored video sound while keeping its picture", async ({
  page,
  request,
}, info) => {
  test.setTimeout(180_000);
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Embedded video sound",
          width: 320,
          height: 240,
          duration: 2,
        },
      })
    ).json(),
  );
  await makeMedia(project.path);
  // The producer must probe the browser to resolve a zero root duration.
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}main{position:relative;width:320px;height:180px}video{width:100%;height:100%}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-duration="0" data-fps="30">
    <video id="picture" src="Picture.mp4" data-start="0" data-duration="2" data-track-index="0" data-has-audio="true"></video>
    <audio id="voice" src="Voice.wav" data-start="0" data-duration="2" data-track-index="1"></audio>
    <audio id="music" src="Music.wav" data-start="0" data-duration="2" data-track-index="2"></audio>
  </main></body></html>`,
  );
  const edit = async (commands: CommandInput[]) => {
    const view = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const response = await request.post(
      `/api/cutroom/projects/${project.id}/commands`,
      { data: { expectedRevision: view.revision, commands } },
    );
    expect(response.ok(), await response.text()).toBe(true);
    const edited = TimelineViewSchema.parse(await response.json());
    expect(
      edited.timeline.clips.find((clip) => clip.id === "picture"),
    ).toMatchObject({ enabled: true, hasAudio: true });
    return edited;
  };
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const normal = await exportAudio(
    page,
    info.outputPath("embedded-normal.mp4"),
  );
  for (const level of normal.levels) expect(level).toBeCloseTo(0.125, 2);
  await edit([{ type: "setTrack", index: 0, muted: true }]);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#picture"),
  ).toHaveAttribute("muted", "");
  await expect(
    page.frameLocator("iframe[data-live]").locator("#picture"),
  ).not.toHaveAttribute("data-hidden");
  const muted = await exportAudio(
    page,
    info.outputPath("embedded-muted.mp4"),
    "V1 muted.",
  );
  expect(muted.levels[0]).toBeLessThan(0.001);
  expect(muted.levels[1]).toBeCloseTo(normal.levels[1], 2);
  expect(muted.levels[2]).toBeCloseTo(normal.levels[2], 2);
  const { stdout: pixel } = await exec(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      muted.path,
      "-frames:v",
      "1",
      "-vf",
      "scale=1:1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { encoding: "buffer" },
  );
  expect(pixel[0]).toBeGreaterThan(200);
  expect(pixel[1]).toBeLessThan(5);
  expect(pixel[2]).toBeLessThan(5);
  await edit([
    { type: "setTrack", index: 0, muted: false },
    { type: "setTrack", index: 1, solo: true },
  ]);
  // An agent writing HTML adds no UI command to apply the already-soloed voice mix.
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      "</main>",
      '<audio id="outside-music" src="Music.wav" data-start="0" data-duration="2" data-track-index="2"></audio></main>',
    ),
  );
  await expect(
    page.frameLocator("iframe[data-live]").locator("#outside-music"),
  ).toHaveAttribute("data-hidden", "");
  const solo = await exportAudio(
    page,
    info.outputPath("embedded-solo.mp4"),
    "A1 soloed, other audio is silent.",
  );
  expect(solo.levels[0]).toBeLessThan(0.001);
  expect(solo.levels[1]).toBeCloseTo(normal.levels[1], 2);
  expect(solo.levels[2]).toBeLessThan(0.001);
});

test("audio track roles switch waveform shape from the track header menu, survive reload, and undo", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Track roles" },
      })
    ).json(),
  );
  // Half-level sine so a centred wave leaves the bottom 3px clear while a floor wave fills it.
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-af",
    "volume=0.35",
    join(project.path, "Bed.wav"),
  ]);
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=160x90:r=30:d=2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(project.path, "Pic.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!DOCTYPE html><html><body><main data-composition-id="main" data-width="320" data-height="180" data-fps="30" data-duration="2">
      <video id="pic" src="Pic.mp4" data-start="0" data-duration="2" data-track-index="0" data-link="g1"></video>
      <audio id="bed" src="Bed.wav" data-start="0" data-duration="2" data-track-index="1"></audio>
      <audio id="linked" src="Bed.wav" data-start="0" data-duration="2" data-track-index="2" data-link="g1"></audio>
      <audio id="vo" data-cutroom-kind="voiceover" src="Bed.wav" data-start="0" data-duration="2" data-track-index="3"></audio>
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="bed"]')).toBeVisible();

  const drawn = (id: string, aboveBottom: number) =>
    page.evaluate(
      ({ id, aboveBottom }) => {
        const clip = document.querySelector(`[data-clip="${id}"]`);
        const canvas = document.querySelector<HTMLCanvasElement>(".tl-bodies");
        if (!clip || !canvas) return { red: 0, green: 0, blue: 0, alpha: 0 };
        const box = clip.getBoundingClientRect();
        const at = canvas.getBoundingClientRect();
        const scale = canvas.width / at.width;
        const x = Math.round((box.left + box.width / 2 - at.left) * scale);
        const y = Math.round((box.bottom - aboveBottom - at.top) * scale);
        const context = canvas.getContext("2d");
        const pixel = context?.getImageData(x, y, 1, 1).data;
        return {
          red: pixel?.[0] ?? 0,
          green: pixel?.[1] ?? 0,
          blue: pixel?.[2] ?? 0,
          alpha: pixel?.[3] ?? 0,
        };
      },
      { id, aboveBottom },
    );

  // Video track header never shows audio role options.
  const v1 = page.locator(".tl-head.video").first();
  await v1.click({ button: "right" });
  const menu = page.getByRole("menu").first();
  await expect(menu).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: "Role", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");

  const middle = await page.evaluate(() => {
    const box = document
      .querySelector('[data-clip="bed"]')
      ?.getBoundingClientRect();
    return box ? Math.round(box.height / 2) : 22;
  });

  // Unset audio track defaults to Auto (centred waveform: middle lit, bottom 3px empty).
  await expect.poll(async () => (await drawn("bed", middle)).alpha).toBe(255);
  expect((await drawn("bed", 3)).alpha).toBe(0);

  // Its Role row names the role; Auto is checked, and the keyboard opens it to choose Dialogue.
  const a1 = page.locator(".tl-head.audio").first();
  await a1.click({ button: "right" });
  await expect(menu).toBeVisible();
  const role = menu.getByRole("menuitem", { name: "Role", exact: true });
  await expect(role).toHaveAccessibleDescription("Auto");
  for (let step = 0; step < 20; step++) {
    await page.keyboard.press("ArrowDown");
    if (await role.evaluate((el) => el === document.activeElement)) break;
  }
  await page.keyboard.press("ArrowRight");
  await expect(
    menu.getByRole("menuitemradio", { name: "Auto", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  for (const label of ["Dialogue", "Voiceover", "Music", "Effects"])
    await expect(
      menu.getByRole("menuitemradio", { name: label, exact: true }),
    ).toBeVisible();

  await expect(
    menu.getByRole("menuitemradio", { name: "Dialogue", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");

  // Dialogue stands on the floor of its lane, and the unnamed header shows its role.
  await expect.poll(async () => (await drawn("bed", 3)).alpha).toBe(255);
  await expect(
    page.getByRole("group", { name: "A1: Dialogue", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Name A1", exact: true }),
  ).toHaveAttribute("placeholder", "Dialogue");

  // Reload and confirm role persists on disk and in the UI.
  await page.reload();
  await expect(page.locator('[data-clip="bed"]')).toBeVisible();
  await expect.poll(async () => (await drawn("bed", 3)).alpha).toBe(255);
  await expect(
    page.getByRole("group", { name: "A1: Dialogue", exact: true }),
  ).toBeVisible();
  await page.locator(".tl-head.audio").first().click({ button: "right" });
  await expect(role).toHaveAccessibleDescription("Dialogue");
  const roles = await openMenuGroup(page, "Role");
  await expect(
    roles.getByRole("menuitemradio", { name: "Dialogue", exact: true }),
  ).toHaveAttribute("aria-checked", "true");

  // Switch to Music: waveform returns to centred and header label updates to Music.
  await roles
    .getByRole("menuitemradio", { name: "Music", exact: true })
    .click();
  await expect.poll(async () => (await drawn("bed", 3)).alpha).toBe(0);
  await expect.poll(async () => (await drawn("bed", middle)).alpha).toBe(255);
  await expect(
    page.getByRole("group", { name: "A1: Music", exact: true }),
  ).toBeVisible();

  // Naming the track keeps the custom name visible while exposing the role in aria-label.
  const a1Name = page.getByRole("textbox", { name: "Name A1", exact: true });
  await a1Name.fill("Temp score");
  await a1Name.press("Enter");
  await expect(a1Name).toHaveValue("Temp score");
  await expect(
    page.getByRole("group", { name: "A1: Temp score, Music", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(a1Name).toHaveValue("");
  await expect(
    page.getByRole("group", { name: "A1: Music", exact: true }),
  ).toBeVisible();

  // Undo restores Dialogue (floor waveform).
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await drawn("bed", 3)).alpha).toBe(255);
  await expect(
    page.getByRole("group", { name: "A1: Dialogue", exact: true }),
  ).toBeVisible();

  // Locking the Dialogue track switches the clip to the DOM renderer; its body tone must
  // stay in the speech family (--clip-vo-body), not revert to the darker bed body.
  await page.locator(".tl-head.audio").first().hover();
  await page.getByRole("button", { name: "Lock A1", exact: true }).click();
  const bodyColors = await page.evaluate(() => {
    const clip = document.querySelector<HTMLElement>('[data-clip="bed"]')!;
    const resolve = (token: string) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = `var(${token})`;
      clip.parentElement?.appendChild(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    };
    return {
      look: clip.dataset.look,
      actual: getComputedStyle(clip).backgroundColor,
      speech: resolve("--clip-vo-body"),
      bed: resolve("--clip-audio-body"),
    };
  });
  expect(bodyColors.look).toBe("voiceover");
  expect(bodyColors.actual).toBe(bodyColors.speech);
  expect(bodyColors.actual).not.toBe(bodyColors.bed);

  // Removing the source file marks ordinary, linked, and voiceover clips offline;
  // offline colors must override track roles, pictured links, and voiceover styling.
  await rm(join(project.path, "Bed.wav"));
  await page.reload();
  await expect(page.locator('[data-clip="linked"].pictured')).toBeVisible();
  await expect(page.locator('[data-clip="vo"].voiceover')).toBeVisible();
  for (const id of ["bed", "linked", "vo"]) {
    const offlineClip = page.locator(`[data-clip="${id}"].offline`);
    await expect(offlineClip).toBeVisible();
    const offlineColors = await offlineClip.evaluate((clip: HTMLElement) => {
      const resolve = (token: string) => {
        const probe = document.createElement("span");
        probe.style.backgroundColor = `var(${token})`;
        clip.parentElement?.appendChild(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      };
      return {
        body: getComputedStyle(clip).backgroundColor,
        offlineBody: resolve("--clip-offline-body"),
        rail: getComputedStyle(clip).backgroundImage,
        danger: resolve("--danger"),
      };
    });
    expect(offlineColors.body).toBe(offlineColors.offlineBody);
    expect(offlineColors.rail).toContain(offlineColors.danger);
  }
});
