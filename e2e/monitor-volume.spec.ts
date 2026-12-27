import type { APIRequestContext, Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { seekFrame, transportClashes } from "./position-helpers";

test.use({ leftLayout: "focus" });

declare global {
  interface Window {
    heard: AnalyserNode[];
    metered: number;
  }
}

/** Opens twenty seconds of a tone, and listens at each document's speakers and to its meters. */
async function openTone(
  page: Page,
  request: APIRequestContext,
  name: string,
  { linked = false } = {},
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, width: 1280, height: 720, duration: 20 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i"],
    "sine=frequency=440:sample_rate=48000:duration=20,volume=4",
    join(project.path, "tone.wav"),
  ]);
  let clips =
    '<audio id="tone" src="tone.wav" data-start="0" data-duration="20" data-track-index="1"></audio>';
  if (linked) {
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "color=s=320x180:r=30:d=20"],
      "-preset",
      "ultrafast",
      join(project.path, "camera.mp4"),
    ]);
    clips = ["first", "second"]
      .map((id, index) => {
        const timing = `data-link="pair-${id}" data-start="${index * 10}" data-media-start="${index * 10}" data-duration="10"`;
        return `<video id="camera-${id}" class="clip" muted src="camera.mp4" style="position:absolute;inset:0;width:100%;height:100%" data-track-index="0" ${timing}></video>
              <audio id="${id}" src="tone.wav" data-track-index="1" data-volume="${index ? 1.25 : 0.5}" ${timing}></audio>`;
      })
      .join("");
  }
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-no-timeline data-width="1280" data-height="720" data-fps="30" data-duration="20">${clips}</main></body></html>`,
  );
  await page.addInitScript(() => {
    window.heard = [];
    window.metered = 0;
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (
      this: AudioNode,
      ...args: unknown[]
    ) {
      if (args[0] instanceof AudioDestinationNode) {
        const analyser = this.context.createAnalyser();
        Reflect.apply(connect, this, [analyser]);
        window.heard.push(analyser);
      }
      return Reflect.apply(connect, this, args);
    } as typeof connect;
    window.addEventListener("message", ({ data }) => {
      if (typeof data?.l === "number") window.metered = data.l;
    });
  });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const path = `/api/cutroom/projects/${project.id}`;
  return {
    path,
    /** Everything a volume change must leave alone. */
    saved: async () => ({
      timeline: TimelineViewSchema.parse(
        await (await request.get(`${path}/timeline`)).json(),
      ),
      history: await (await request.get(`${path}/history`)).json(),
    }),
  };
}

/** The loudest sample now at any document's speakers. */
const heard = async (page: Page) =>
  Math.max(
    0,
    ...(await Promise.all(
      page.frames().map((frame) =>
        frame
          .evaluate(() =>
            Math.max(
              0,
              ...window.heard.map((analyser) => {
                const samples = new Float32Array(analyser.fftSize);
                analyser.getFloatTimeDomainData(samples);
                return Math.max(...samples.map(Math.abs));
              }),
            ),
          )
          .catch(() => 0),
      ),
    )),
  );

const controls = (page: Page) => {
  const bar = page.getByRole("toolbar", { name: "Transport", exact: true });
  return {
    bar,
    slider: bar.getByRole("slider", { name: "Monitor volume" }),
    speaker: bar.getByRole("button", { name: /^(Mute|Unmute)$/ }),
    play: bar.getByRole("button", { name: "Play", exact: true }),
    clock: bar.getByRole("button", { name: /^Current time/ }),
  };
};

/** Drags the level's thumb to `share` of its line. */
async function drag(page: Page, share: number) {
  const { slider } = controls(page);
  const box = (await slider.boundingBox())!;
  const from = Number(await slider.inputValue()) / 100;
  const x = (at: number) => box.x + 5 + at * (box.width - 10);
  await page.mouse.move(x(from), box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(x(share), box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
}

test("the volume beside Fit changes what is heard while the meters, the project and its history stay", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1720, height: 1050 });
  const { saved } = await openTone(page, request, "Volume");
  const before = await saved();
  const { slider, play, clock } = controls(page);
  await play.click();
  await expect.poll(() => heard(page)).toBeGreaterThan(0.3);
  const full = await heard(page);
  const metered = () => page.evaluate(() => window.metered);
  await expect.poll(metered).toBeGreaterThan(0.1);
  const meter = await metered();

  await drag(page, 0.25);
  await expect(slider).toHaveValue(/^2[3-7]$/);
  await expect.poll(() => heard(page)).toBeLessThan(full * 0.35);
  expect(await heard(page)).toBeGreaterThan(full * 0.15);
  expect(Math.abs((await metered()) - meter)).toBeLessThan(meter * 0.05);

  // Letting go gives the keys back: Space plays and pauses, and the arrows step frames.
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  const level = await slider.inputValue();
  const at = await clock.textContent();
  await page.keyboard.press("ArrowRight");
  await expect(clock).not.toHaveText(at!);
  await expect(slider).toHaveValue(level);

  expect(await saved()).toEqual(before);
});

test("a joined track applies the first clip's gain only once, including after a live change", async ({
  page,
  request,
}) => {
  const { path, saved } = await openTone(page, request, "Clip levels", {
    linked: true,
  });
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const first = page.frameLocator("iframe[data-live]").locator("audio#first");
  await expect(first).toHaveAttribute("src", /cutroom-pcm=/);
  const { play } = controls(page);
  const { timeline } = await saved();
  await play.click();
  // The source peaks at 0.5. Changing the first gain must not scale the rest of the stream.
  await expect.poll(() => heard(page)).toBeCloseTo(0.25, 1);
  const result = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: timeline.revision,
      commands: [{ type: "setClip", clipId: "first", volume: 0.75 }],
    },
  });
  expect(result.ok()).toBe(true);
  await expect(first).toHaveAttribute("data-volume", "0.75");
  await expect.poll(() => heard(page)).toBeCloseTo(0.375, 1);
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await seekFrame(page, 360);
  await expect(first).toHaveAttribute("src", /cutroom-pcm=/);
  await play.click();
  await expect.poll(() => heard(page)).toBeCloseTo(0.625, 1);
});

test("the wheel and the arrow keys set the volume, and the speaker mutes it, without moving the playhead", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openTone(page, request, "Volume keys");
  await seekFrame(page, 90);
  const { slider, speaker, play, clock } = controls(page);
  const at = (await clock.textContent())!;
  await slider.hover();
  await page.mouse.wheel(0, 120);
  await expect(slider).toHaveValue("95");
  await page.mouse.wheel(0, -120);
  await expect(slider).toHaveValue("100");

  await speaker.focus();
  await page.keyboard.press("Tab");
  await expect(slider).toBeFocused();
  await expect(slider).not.toHaveCSS("outline-style", "none");
  for (let press = 0; press < 5; press++)
    await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveValue("95");
  await expect(clock).toHaveText(at);
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => heard(page)).toBeGreaterThan(0.3);

  await speaker.click();
  await expect(speaker).toHaveAccessibleName("Unmute");
  await expect(speaker).toHaveAttribute("aria-pressed", "true");
  await expect(slider).toHaveValue("0");
  await expect.poll(() => heard(page)).toBe(0);
  await speaker.click();
  await expect(slider).toHaveValue("95");
  await expect.poll(() => heard(page)).toBeGreaterThan(0.3);
});

test("the source and full screen share the volume, and it survives reopening, muted or not", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1720, height: 1050 });
  await openTone(page, request, "One volume");
  const { bar, slider, speaker } = controls(page);
  await drag(page, 0.4);
  const level = await slider.inputValue();
  expect(Number(level)).toBeLessThan(50);

  await page.getByRole("button", { name: "Media", exact: true }).click();
  await page
    .getByRole("region", { name: "Media" })
    .getByText("tone.wav")
    .dblclick();
  const sound = page.locator(".edit-source-media").locator("audio, video");
  await expect
    .poll(() =>
      sound.evaluate((element: HTMLMediaElement) =>
        Math.round(element.volume * 100),
      ),
    )
    .toBe(Number(level));
  await expect(slider).toHaveValue(level);
  await bar.getByRole("button", { name: "Timeline", exact: true }).click();

  await page.keyboard.press("KeyP");
  await page.mouse.move(800, 500);
  await page.mouse.move(820, 520);
  const full = page.locator(".fs-controls");
  await full.getByRole("button", { name: "Mute", exact: true }).hover();
  await expect(
    full.getByRole("slider", { name: "Monitor volume" }),
  ).toHaveValue(level);
  await page.evaluate(() => document.exitFullscreen());

  await page.reload();
  await expect(slider).toHaveValue(level);
  await speaker.click();
  await page.reload();
  await expect(speaker).toHaveAttribute("aria-pressed", "true");
  await expect(slider).toHaveValue("0");
  await speaker.click();
  await expect(slider).toHaveValue(level);
});

test("the volume also sets how loud a scrub sounds", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1720, height: 1050 });
  // Scrubbing is silent until it is turned on.
  await page.addInitScript(() => {
    if (
      window === window.top &&
      localStorage.getItem("cutroom.audioScrubbing") === null
    )
      localStorage.setItem("cutroom.audioScrubbing", "true");
  });
  await openTone(page, request, "Scrub volume");
  await seekFrame(page, 200);
  await page.getByRole("region", { name: "Viewer" }).click();
  /** The loudest a few frame steps get. */
  const steps = async () => {
    let peak = 0;
    for (let step = 0; step < 6; step++) {
      await page.keyboard.press("ArrowRight");
      for (let read = 0; read < 4; read++)
        peak = Math.max(peak, await heard(page));
    }
    return peak;
  };
  await expect.poll(steps, { timeout: 20_000 }).toBeGreaterThan(0.3);
  await drag(page, 0.2);
  await expect.poll(steps).toBeLessThan(0.2);
  expect(await steps()).toBeGreaterThan(0.02);
});

test.describe("in a narrow bar", () => {
  test.use({ leftLayout: "focus" });

  test("the length keeps its minutes and the view switch stays clear of Play", async ({
    page,
    request,
  }) => {
    await openTone(page, request, "Narrow bar");
    const { bar } = controls(page);
    for (const width of [1120, 980, 870, 800]) {
      await page.setViewportSize({ width, height: 700 });
      await expect
        .poll(() => bar.locator(".edit-duration").innerText())
        .toMatch(/^(00:20:00|00:20)$/);
      await expect(bar.locator(".shell-views")).toBeVisible();
      await expect(
        bar.getByRole("button", { name: "Loop", exact: true }),
      ).toBeVisible();
      expect(await transportClashes(bar), `${width} px wide`).toEqual([]);
    }
  });
});

for (const width of [1280, 1366, 1512, 1720])
  test(`at ${width} px with both side panels open the bar shows the length, the edit buttons, the volume and Add title`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openTone(page, request, "Bar");
    await page.getByRole("button", { name: "Inspector", exact: true }).click();
    await expect(
      page.getByRole("complementary", { name: "Inspector" }),
    ).toBeVisible();
    const { bar, slider, clock } = controls(page);
    await expect(bar.locator(".edit-duration")).toBeVisible();
    await expect(bar.locator(".edit-duration")).toHaveText("00:00:20:00");
    // Only the hours give way to a narrow bar, so 20 seconds never reads as 20 minutes.
    expect(await bar.locator(".edit-duration").innerText()).toMatch(
      /^(00:)?00:20:00$/,
    );
    for (const name of ["Previous edit", "Next edit", "Add title", "More"])
      await expect(
        bar.getByRole("button", { name, exact: true }),
      ).toBeVisible();
    await expect(slider).toBeVisible();
    const loop = bar.getByRole("button", { name: "Loop", exact: true });
    const addTitle = bar.getByRole("button", {
      name: "Add title",
      exact: true,
    });
    const zoom = bar.locator(".tl-zoom");
    const titleAt = await addTitle.boundingBox();
    const zoomAt = await zoom.boundingBox();
    await expect(loop).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Control+/");
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    expect(await addTitle.boundingBox()).toEqual(titleAt);
    expect(await zoom.boundingBox()).toEqual(zoomAt);
    await expect(clock).toBeVisible();
    expect(await transportClashes(bar)).toEqual([]);
  });

test("Add title in the bar adds a title at the playhead, ready to type", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1720, height: 1050 });
  const { saved } = await openTone(page, request, "Title button");
  await seekFrame(page, 60);
  const { bar } = controls(page);
  await bar.getByRole("button", { name: "Add title", exact: true }).click();
  await expect
    .poll(async () =>
      (await saved()).timeline.timeline.clips
        .filter((clip) => clip.title)
        .map((clip) => clip.start),
    )
    .toEqual([60]);
  await expect(
    page
      .getByRole("complementary", { name: "Inspector" })
      .getByRole("textbox", { name: "Text", exact: true }),
  ).toBeFocused();
});
