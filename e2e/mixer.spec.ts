import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { z } from "zod";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";
import { historyStep, menuRow, openMenuGroup } from "./menus";

const amplitude = 0.125;

/** A1 plays a tone for two seconds on track mixing, then A2's tone plays through Voices for six. */
async function bench(request: APIRequestContext, name: string) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name, duration: 8 },
      })
    ).json(),
  );
  const source = `<!doctype html><html><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="8"><hf-audio-group id="voices" data-label="Voices" data-volume="1"></hf-audio-group><audio id="a" src="a.wav" data-start="0" data-duration="2" data-track-index="1"></audio><audio id="b" src="b.wav" data-start="2" data-duration="6" data-track-index="2" data-audio-group="voices"></audio></main></body></html>`;
  await writeFile(join(project.path, "index.html"), source);
  for (const [file, frequency, seconds] of [
    ["a.wav", 1000, 2],
    ["b.wav", 440, 6],
  ] as const)
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc=${amplitude}*sin(2*PI*${frequency}*t):s=48000:d=${seconds}`,
      join(project.path, file),
    ]);
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline;
  return { project, source, read };
}

async function openMixer(page: Page, id: string) {
  await page.goto(`/#project/${id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  await (await menuRow(page, "More", "Mixer")).click();
  return page.getByRole("region", { name: "Mixer" });
}

/**
 * The post-fader level HyperFrames measures for a bus, or for Main without an id, in dB against
 * the tones' level: what the strip's meter shows.
 */
const level = (page: Page, id?: string) =>
  page
    .frameLocator("iframe[data-live]")
    .locator("main")
    .first()
    .evaluate(
      (_, [id, amplitude]) => {
        const runtime = window as Window & {
          __hf?: {
            audioMeter?: {
              read(): {
                master: { r: number };
                groups: Record<string, { l: number; r: number }>;
              };
            };
          };
        };
        const read = runtime.__hf?.audioMeter?.read();
        const peak = (id ? read?.groups[id]?.r : read?.master.r) ?? 0;
        return peak > 0 ? 20 * Math.log10(peak / amplitude) : -Infinity;
      },
      [id, amplitude] as const,
    );

test("the mixer shows each track and bus, and a bus fader is heard while it moves and saves once on release", async ({
  page,
  request,
}) => {
  const { project, source, read } = await bench(request, "Mixer fader");
  const mixer = await openMixer(page, project.id);
  const voices = mixer.getByRole("group", { name: "Voices" });
  await expect(mixer.getByRole("group", { name: "A1 Audio 1" })).toBeVisible();
  const a2 = mixer.getByRole("group", { name: "A2 Audio 2" });
  // A2's only clip plays through Voices: the strip says where it goes, and its fader is off.
  await expect(a2.locator(".mixer-members")).toHaveText("Voices");
  await expect(a2.getByRole("slider")).toHaveAttribute("aria-disabled", "true");
  await expect(voices.locator(".mixer-members")).toHaveText("1 clip");
  await expect(mixer.getByRole("group", { name: "Main" })).toBeVisible();

  await seekFrame(page, 60);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  // While B plays, Voices carries it at unity.
  await expect.poll(() => level(page, "voices")).toBeCloseTo(0, 1);

  const live = page.frameLocator("iframe[data-live]").locator("main").first();
  const origin = await live.evaluate(() => performance.timeOrigin);
  const cap = voices.getByRole("slider");
  const box = (await cap.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Shift is 0.1 dB a pixel: 60 px down is -6 dB.
  await page.keyboard.down("Shift");
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 60, {
    steps: 6,
  });
  await expect(voices.locator(".mixer-value")).toHaveText("-6.0");
  // Heard before anything is saved.
  await expect.poll(() => level(page, "voices")).toBeCloseTo(-6, 1);
  expect(await readFile(join(project.path, "index.html"), "utf8")).toBe(source);
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect
    .poll(async () => (await read()).authoredAudioGroups?.[0]?.volume)
    .toBeCloseTo(10 ** (-6 / 20), 4);
  // The saved level reaches the playing document in place: no reload, no gap in the sound.
  await expect(
    page.frameLocator("iframe[data-live]").locator("hf-audio-group#voices"),
  ).toHaveAttribute("data-volume", String(10 ** (-6 / 20)));
  expect(await live.evaluate(() => performance.timeOrigin)).toBe(origin);
  // One undo step puts the bus back, and the cap with it.
  await historyStep(page, "Undo");
  await expect
    .poll(() => readFile(join(project.path, "index.html"), "utf8"))
    .toBe(source);
  await expect(voices.locator(".mixer-value")).toHaveText("0.0");

  await mixer.getByRole("button", { name: "Mixer", exact: true }).click();
  await expect(mixer).toBeHidden();
  await expect(
    page.getByRole("group", { name: "Stereo output levels, dBFS" }),
  ).toBeVisible();
});

test("a track strip goes by the name its timeline header shows, its role until it is named", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "Mixer track names");
  const mixer = await openMixer(page, project.id);
  await mixer
    .getByRole("group", { name: "A1 Audio 1" })
    .locator(".mixer-name")
    .click({ button: "right" });
  await (
    await openMenuGroup(page, "Role")
  )
    .getByRole("menuitemradio", { name: "Dialogue", exact: true })
    .click();
  await expect(
    page.getByRole("group", { name: "A1: Dialogue", exact: true }),
  ).toBeVisible();
  await expect(
    mixer.getByRole("group", { name: "A1 Dialogue", exact: true }),
  ).toBeVisible();
  await expect(
    mixer.getByRole("group", { name: "A2 Audio 2", exact: true }),
  ).toBeVisible();

  await historyStep(page, "Undo");
  await expect(
    mixer.getByRole("group", { name: "A1 Audio 1", exact: true }),
  ).toBeVisible();
});

test("bus solo and Main gain are saved, named in the export notice and heard in the MP4", async ({
  page,
  request,
}) => {
  const { project, read } = await bench(request, "Mixer solo");
  const mixer = await openMixer(page, project.id);
  await mixer
    .getByRole("group", { name: "Voices" })
    .getByRole("button", { name: "Solo Voices" })
    .click();
  const main = mixer.getByRole("group", { name: "Main" });
  await main.locator(".mixer-value").dblclick();
  await main.getByRole("textbox").fill("-6");
  await main.getByRole("textbox").press("Enter");
  await expect
    .poll(async () => {
      const timeline = await read();
      return [timeline.authoredAudioGroups?.[0]?.solo, timeline.main?.volume];
    })
    .toEqual([true, expect.closeTo(0.501187, 5)]);
  await expect(main.locator(".mixer-value")).toHaveText("-6.0");
  // A1 is silent because Voices is soloed: its meter dims.
  await expect(
    mixer.getByRole("group", { name: "A1 Audio 1" }),
  ).toHaveAttribute("data-quiet");

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/render"),
  );
  await page.getByRole("button", { name: "Export MP4", exact: true }).click();
  const { outputPath } = z
    .object({ outputPath: z.string() })
    .parse(await (await started).json());
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog).toContainText("Voices soloed, other audio is silent.");
  await expect(dialog).toContainText("Finished", { timeout: 40_000 });
  // A1 plays on a track only the solo silences; B plays through Voices and Main at -6 dB.
  expect(await encodedPeak(outputPath, 0.5)).toBeLessThan(0.001);
  const db = 20 * Math.log10((await encodedPeak(outputPath, 2.5)) / amplitude);
  expect(db).toBeCloseTo(-6, 1);
});

test("Main remeasures a replacement recording without a timeline edit", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "New recording");
  const source = join(project.path, "b.wav");
  const louder = join(project.path, "louder.wav");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-i",
    source,
    "-af",
    "volume=4",
    louder,
  ]);
  const mixer = await openMixer(page, project.id);
  const reading = mixer.getByRole("button", { name: "Loudness stretches" });
  await expect(reading).toBeEnabled();
  await expect(reading).toContainText(/-18\.\d dBTP/);
  await rename(louder, source);
  await expect(reading).toBeDisabled();
  await expect(reading).toContainText(/-6\.\d dBTP/);
  await expect(reading).toBeEnabled();
});

test("switching compositions discards a pending keyboard fader change", async ({
  page,
  request,
}) => {
  const { project, source } = await bench(request, "Mixer composition switch");
  const index = join(project.path, "index.html");
  const child = join(project.path, "child.html");
  const rootSource = source.replace(
    "</main>",
    '<div id="child-host" class="clip" data-composition-id="child" data-composition-src="child.html" data-start="0" data-duration="2" data-track-index="0"></div></main>',
  );
  const childSource =
    '<template><main data-composition-id="child" data-no-timeline data-width="320" data-height="240" data-duration="2"></main></template>';
  await writeFile(index, rootSource);
  await writeFile(child, childSource);
  const mixer = await openMixer(page, project.id);
  await page.locator('[data-clip="child-host"]').dblclick();
  const path = page.getByRole("navigation", { name: "Composition" });
  await expect(path).toHaveText(/child/);
  const main = mixer.getByRole("group", { name: "Main" });
  await expect(main.getByRole("slider")).toBeVisible();

  // Issue the key and switch in the same browser task so even a slow runner beats the debounce.
  const drafted = await page.evaluate(() => {
    const strip = document.querySelector('[data-strip="main"]')!;
    const cap = strip.querySelector('[role="slider"]')!;
    cap.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    const value = strip.querySelector(".mixer-value")?.textContent;
    document.querySelector<HTMLButtonElement>(".edit-path-step")!.click();
    return value;
  });
  expect(drafted).toBe("-1.0");
  await expect(path).toBeHidden();
  // The old debounce would have fired by now, saving the gain onto the new composition.
  await page.waitForTimeout(450);
  await expect(main.locator(".mixer-value")).toHaveText("0.0");
  expect(await readFile(index, "utf8")).toBe(rootSource);
  expect(await readFile(child, "utf8")).toBe(childSource);
});

test("closing the mixer keeps the Main meter while strip samples stop", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "Mixer meter subscription");
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  const html = page.locator("html");
  await page.evaluate(() => {
    window.addEventListener("message", ({ data }) => {
      if (data?.source !== "cutroom-preview" || data.type !== "levels") return;
      if (!data.playing || data.r <= 0) return;
      document.documentElement.dataset.mixerLevels =
        data.strips?.["bus:voices"]?.r > 0 ? "strips" : "main";
    });
  });
  await seekFrame(page, 60);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(html).toHaveAttribute("data-mixer-levels", "main");

  const toggle = async () => (await menuRow(page, "More", "Mixer")).click();
  await toggle();
  await expect(html).toHaveAttribute("data-mixer-levels", "strips");
  await toggle();
  await expect(html).toHaveAttribute("data-mixer-levels", "main");

  await toggle();
  const mixer = page.getByRole("region", { name: "Mixer" });
  const solo = mixer.getByRole("button", { name: "Solo A2" });
  await solo.click();
  await expect(solo).toHaveAttribute("aria-pressed", "true");
  await expect(
    mixer.getByRole("group", { name: "Voices" }),
  ).not.toHaveAttribute("data-quiet");
});

test("New bus routes the selection, a clip dropped on a strip joins it, and Delete bus returns them", async ({
  page,
  request,
}) => {
  const { project, read } = await bench(request, "Mixer buses");
  const mixer = await openMixer(page, project.id);
  const newBus = mixer.getByRole("button", { name: "New bus" });
  await expect(newBus).toBeDisabled();
  await page.locator('[data-clip="a"]').click({ position: { x: 20, y: 5 } });
  await newBus.click();
  const name = mixer.getByRole("textbox", { name: "Bus name" });
  await expect(name).toHaveValue("Bus 1");
  await name.fill("Music");
  await name.press("Enter");
  const bus = mixer.getByRole("group", { name: "Music" });
  await expect(bus.locator(".mixer-members")).toHaveText("1 clip");

  // Drag B from the timeline onto Music: it leaves Voices and joins Music, in place.
  const clip = (await page.locator('[data-clip="b"]').boundingBox())!;
  const strip = (await bus.boundingBox())!;
  await page.mouse.move(clip.x + 20, clip.y + clip.height / 2);
  await page.mouse.down();
  await page.mouse.move(clip.x + 40, clip.y + clip.height / 2, { steps: 4 });
  await page.mouse.move(strip.x + 30, strip.y + strip.height / 2, {
    steps: 8,
  });
  await expect(bus).toHaveAttribute("data-drop");
  await page.mouse.up();
  await expect(bus.locator(".mixer-members")).toHaveText("2 clips");
  const timeline = await read();
  const music = timeline.authoredAudioGroups?.find(
    ({ label }) => label === "Music",
  );
  expect(
    timeline.clips.map(({ id, start, authoredAudioGroupId }) => [
      id,
      start,
      authoredAudioGroupId,
    ]),
  ).toEqual([
    ["a", 0, music?.id],
    ["b", 60, music?.id],
  ]);

  await bus.locator(".mixer-name").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete bus" }).click();
  await expect(bus).toBeHidden();
  await expect
    .poll(async () =>
      (await read()).clips.map(
        ({ authoredAudioGroupId }) => authoredAudioGroupId,
      ),
    )
    .toEqual([undefined, undefined]);
});

/** Presses a fader's cap and moves it down with Shift held: 0.1 dB a pixel. */
async function grab(page: Page, strip: Locator, pixels: number) {
  const box = (await strip.getByRole("slider").boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.keyboard.down("Shift");
  await page.mouse.down();
  await page.mouse.move(x, y + pixels, { steps: 6 });
  return async () => {
    await page.mouse.up();
    await page.keyboard.up("Shift");
  };
}

test("Main's fader is heard while it moves, Esc puts a drag back, and a refused save restores what plays", async ({
  page,
  request,
}) => {
  const { project, source, read } = await bench(request, "Mixer refusals");
  const index = join(project.path, "index.html");
  const mixer = await openMixer(page, project.id);
  const main = mixer.getByRole("group", { name: "Main" });
  const voices = mixer.getByRole("group", { name: "Voices" });
  await seekFrame(page, 60);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => level(page)).toBeCloseTo(0, 1);

  // Main is heard at -6 dB as it moves, and Esc returns it to 0 dB without saving.
  const release = await grab(page, main, 60);
  await expect(main.locator(".mixer-value")).toHaveText("-6.0");
  await expect.poll(() => level(page)).toBeCloseTo(-6, 1);
  await page.keyboard.press("Escape");
  await expect(main.locator(".mixer-value")).toHaveText("0.0");
  await expect.poll(() => level(page)).toBeCloseTo(0, 1);
  await release();
  expect(await readFile(index, "utf8")).toBe(source);

  // The server refuses the save: the strip and what plays both go back to the saved 0 dB.
  await page.route("**/api/cutroom/projects/*/commands", (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: "The timeline changed. Read it again.",
        code: "stale_revision",
      }),
    }),
  );
  const drop = await grab(page, voices, 60);
  await expect.poll(() => level(page, "voices")).toBeCloseTo(-6, 1);
  await drop();
  await expect(voices.locator(".mixer-value")).toHaveText("0.0");
  await expect.poll(() => level(page, "voices")).toBeCloseTo(0, 1);
  await page.unroute("**/api/cutroom/projects/*/commands");
  expect((await read()).authoredAudioGroups?.[0]?.volume).toBe(1);

  // A saved Main drag is what the next document plays, with nothing left over from the drag.
  const save = await grab(page, main, 60);
  await save();
  await expect
    .poll(async () => (await read()).main?.volume)
    .toBeCloseTo(10 ** (-6 / 20), 4);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await seekFrame(page, 60);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => level(page)).toBeCloseTo(-6, 1);
  await page.getByRole("button", { name: "Play", exact: true }).click();
});

for (const routed of [false, true])
  test(`mute and solo are heard before they save, and a refused one gives the sound back, ${routed ? "through a bus" : "on a track"}`, async ({
    page,
    request,
  }) => {
    const { project, source } = await bench(request, "Mute at once");
    if (!routed)
      await writeFile(
        join(project.path, "index.html"),
        source.replace(' data-audio-group="voices"', ""),
      );
    const mixer = await openMixer(page, project.id);
    await seekFrame(page, 60);
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => level(page)).toBeCloseTo(0, 1);
    for (const name of [routed ? "Mute Voices" : "Mute A2", "Solo A1"]) {
      let refuse = () => {};
      const held = new Promise<void>((resolve) => (refuse = resolve));
      await page.route("**/api/cutroom/projects/*/commands", async (route) => {
        await held;
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: "The timeline changed. Read it again.",
            code: "stale_revision",
          }),
        });
      });
      const button = mixer.getByRole("button", { name, exact: true });
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await expect.poll(() => level(page)).toBeLessThan(-60);
      refuse();
      await expect(button).toHaveAttribute("aria-pressed", "false");
      await expect.poll(() => level(page)).toBeCloseTo(0, 1);
      await page.unroute("**/api/cutroom/projects/*/commands");
    }
  });

test("a strip's rack stays open while an effect is chosen from its menu, and closes on a press outside", async ({
  page,
  request,
}) => {
  const { project, read } = await bench(request, "Mixer rack");
  const mixer = await openMixer(page, project.id);
  const voices = mixer.getByRole("group", { name: "Voices" });
  await voices.hover();
  await voices.getByRole("button", { name: "Add effect" }).click();
  const rack = page.getByRole("dialog", { name: "Voices effects" });
  await expect(rack).toBeVisible();
  await page.getByRole("menuitem", { name: "Compressor", exact: true }).click();
  await expect(voices.locator(".mixer-fx")).toHaveText("Compressor");
  await expect(rack).toBeVisible();
  await expect
    .poll(async () =>
      (await read()).authoredAudioGroups?.[0]?.fx.map(({ type }) => type),
    )
    .toEqual(["compressor"]);
  // Opening the effect's knobs keeps the rack too; a press on the timeline closes it.
  await rack.getByRole("button", { name: "Compressor", exact: true }).click();
  await expect(rack.getByRole("slider", { name: "Evenness" })).toBeVisible();
  await page.locator(".tl-lanes").click({ position: { x: 5, y: 5 } });
  await expect(rack).toBeHidden();
});

test("an empty strip's effect list is searched by typing, and one Escape closes it with the rack", async ({
  page,
  request,
}) => {
  const { project, read } = await bench(request, "Mixer effect search");
  const mixer = await openMixer(page, project.id);
  const voices = mixer.getByRole("group", { name: "Voices" });
  const opener = voices.getByRole("button", { name: "Add effect" });
  const rack = page.getByRole("dialog", { name: "Voices effects" });
  const menu = page.getByRole("menu", { name: "Add effect" });
  const search = menu.getByRole("searchbox", { name: "Search effects" });
  await voices.hover();
  await opener.click();
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(rack).toBeHidden();
  await expect(opener).toBeFocused();

  await opener.click();
  await page.keyboard.type("zz");
  await expect(menu).toHaveText("No matches");
  await search.fill("low");
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Low Shelf",
    "Low-pass",
  ]);
  // The arrows leave the search and return to it, and a letter typed on a row goes on with it.
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Low Shelf" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("-p");
  await expect(search).toHaveValue("low-p");
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(voices.locator(".mixer-fx")).toHaveText("Low-pass");
  await expect
    .poll(async () =>
      (await read()).authoredAudioGroups?.[0]?.fx.map(({ type }) => type),
    )
    .toEqual(["lowpass"]);
  await expect(rack.getByRole("button", { name: "Add effect" })).toBeFocused();
});

test("Enter edits the chosen strip effect and Escape returns to it", async ({
  page,
  request,
}) => {
  const { project, source, read } = await bench(request, "Mixer effect keys");
  await writeFile(
    join(project.path, "index.html"),
    source.replace(
      "<hf-audio-group ",
      `<hf-audio-group data-fx-chain='{"version":1,"nodes":[{"id":"trim","type":"gain"},{"id":"level","type":"compressor"}]}' `,
    ),
  );
  const mixer = await openMixer(page, project.id);
  const voices = mixer.getByRole("group", { name: "Voices" });
  const opener = voices.getByRole("button", { name: "Compressor" });
  const rack = page.getByRole("dialog", { name: "Voices effects" });
  const evenness = rack.getByRole("slider", { name: "Evenness" });
  await opener.press("Enter");
  await expect(evenness).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await expect(rack.getByRole("button", { name: "Advanced" })).toBeFocused();
  await expect
    .poll(
      async () =>
        (await read()).authoredAudioGroups?.[0]?.fx[1]?.params.threshold,
    )
    .toBe(-30);
  await page.keyboard.press("Shift+Tab");
  await expect(evenness).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "Add effect" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rack.getByRole("button", { name: "Add effect" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(rack.getByRole("button", { name: "Bypass Gain" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(rack.getByRole("button", { name: "Add preset" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(rack).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(evenness).toBeVisible();
  await expect(opener).toBeFocused();
});

test("track solo and bus solo add together, and the strips they silence dim", async ({
  page,
  request,
}) => {
  const { project, source } = await bench(request, "Mixer solos");
  // C plays on A3 with track mixing, beside A1's track and A2's bus.
  await writeFile(
    join(project.path, "index.html"),
    source.replace(
      "</main>",
      '<audio id="c" src="a.wav" data-start="0" data-duration="2" data-track-index="3"></audio></main>',
    ),
  );
  const mixer = await openMixer(page, project.id);
  const strip = (name: string) => mixer.getByRole("group", { name });
  const quiet = async () =>
    Object.fromEntries(
      await Promise.all(
        ["A1 Audio 1", "A2 Audio 2", "A3 Audio 3", "Voices"].map(
          async (name) =>
            [
              name,
              (await strip(name).getAttribute("data-quiet")) !== null,
            ] as const,
        ),
      ),
    );
  await strip("A1 Audio 1").getByRole("button", { name: "Solo A1" }).click();
  await strip("Voices").getByRole("button", { name: "Solo Voices" }).click();
  // A1's track and A2's clip through Voices sound; only A3 is silenced.
  await expect.poll(quiet).toEqual({
    "A1 Audio 1": false,
    "A2 Audio 2": false,
    "A3 Audio 3": true,
    Voices: false,
  });
  await strip("A1 Audio 1").getByRole("button", { name: "Solo A1" }).click();
  await expect.poll(quiet).toEqual({
    "A1 Audio 1": true,
    "A2 Audio 2": false,
    "A3 Audio 3": true,
    Voices: false,
  });
});

test("a strip that reaches 0 dBFS lights its clip mark until it is clicked", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "Mixer clipping");
  const { revision } = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  // +12 dB on Voices and on Main take B's -18 dBFS tone past full scale.
  const response = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: revision,
        commands: [
          { type: "setAudioGroup", group: "voices", volume: 10 ** (12 / 20) },
          { type: "setMaster", volume: 10 ** (12 / 20) },
        ],
      },
    },
  );
  expect(response.ok(), await response.text()).toBe(true);
  const mixer = await openMixer(page, project.id);
  const main = mixer.getByRole("group", { name: "Main" });
  // Unlit, the mark is hidden, so it is found by its place rather than its name.
  const mark = main.locator(".mixer-clip").first();
  await expect(mark).toBeDisabled();
  await seekFrame(page, 60);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(mark).toBeEnabled();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  // It stays lit after a stop, as the meter column's does, and after a bus joins the
  // mixer, until it is clicked.
  await expect(mark).toBeEnabled();
  await page.locator('[data-clip="a"]').click({ position: { x: 20, y: 5 } });
  await mixer.getByRole("button", { name: "New bus" }).click();
  await expect(mixer.getByRole("textbox", { name: "Bus name" })).toBeFocused();
  await expect(mark).toBeEnabled();
  await mark.click();
  await expect(mark).toBeDisabled();
});

test("each strip reads its highest peak since play under its meter, keeps it through a stop until clicked, and has M S under its name", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "Mixer peaks");
  // Until anything is measured, Main's loudness and every peak read as no reading, not silence.
  await page.route("**/api/projects/*/loudness?**", () => {});
  const mixer = await openMixer(page, project.id);
  await expect(
    mixer.getByRole("button", { name: "Loudness stretches" }),
  ).toHaveText("\u2013 LUFS\u2013 dBTP");
  const a1 = mixer.getByRole("group", { name: "A1 Audio 1" });
  const peak = a1.getByRole("button", { name: "Clear A1 peak" });
  await expect(peak).toHaveText(/\u2013$/);
  await expect(peak).toHaveAttribute("data-tip", "Clear peak");

  // Every strip with switches has them flush under its name, with no band between.
  const gaps = await mixer.evaluate((el) =>
    [...el.querySelectorAll(".mixer-strip")].flatMap((strip) => {
      const name = strip.querySelector(".mixer-name")!.getBoundingClientRect();
      const mute = strip.querySelector(".mixer-switches .tl-track-button");
      return mute
        ? [Math.round(mute.getBoundingClientRect().top - name.bottom)]
        : [];
    }),
  );
  expect(gaps.length).toBe(3);
  for (const gap of gaps) expect(gap).toBeLessThanOrEqual(2);

  // A1's tone is -18.1 dBFS; it plays for the first two seconds.
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect(peak).toHaveText(/-18\.1$/);
  await play.click();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(peak).toHaveText(/-18\.1$/);
  await peak.click();
  await expect(peak).toHaveText(/\u2013$/);
  // Played past its tone, A1 measures silence.
  await seekFrame(page, 90);
  await play.click();
  await expect(peak).toHaveText(/-inf$/);
  await play.click();
  await expect(peak).toHaveText(/-inf$/);
});

test("strips collapse empty FX and members bands, grow together across Main, and keep New bus a 28px rail", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Mixer density", duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="4"><audio id="a" src="a.wav" data-start="0" data-duration="4" data-track-index="1"></audio><audio id="b" src="b.wav" data-start="0" data-duration="4" data-track-index="2"></audio></main></body></html>`,
  );
  for (const [file, frequency] of [
    ["a.wav", 440],
    ["b.wav", 220],
  ] as const)
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc=${amplitude}*sin(2*PI*${frequency}*t):s=48000:d=4`,
      join(project.path, file),
    ]);

  const mixer = await openMixer(page, project.id);
  const measure = () =>
    mixer.evaluate((el) => {
      const style = getComputedStyle(el);
      const strips = [...el.querySelectorAll<HTMLElement>(".mixer-strip")].map(
        (strip) => ({
          width: Math.round(strip.getBoundingClientRect().width),
          fx: Math.round(
            strip.querySelector(".mixer-fx")!.getBoundingClientRect().height,
          ),
          members: Math.round(
            strip.querySelector(".mixer-members")!.getBoundingClientRect()
              .height,
          ),
          switchesTop: Math.round(
            strip.querySelector(".mixer-switches")!.getBoundingClientRect().top,
          ),
        }),
      );
      const rail = el.querySelector<HTMLElement>(".mixer-new")!;
      return {
        fxRows: style.getPropertyValue("--mixer-fx-rows").trim(),
        membersVar: style.getPropertyValue("--mixer-members").trim(),
        railWidth: Math.round(rail.getBoundingClientRect().width),
        strips,
      };
    });

  // Empty state: 1 FX row (26px), 0px members row, 88px strips, 28px New bus rail.
  const empty = await measure();
  expect(empty.fxRows).toBe("1");
  expect(empty.membersVar).toBe("0px");
  expect(empty.railWidth).toBe(28);
  expect(empty.strips.map((s) => s.width)).toEqual([88, 88, 88]);
  expect(empty.strips.map((s) => s.fx)).toEqual([26, 26, 26]);
  expect(empty.strips.map((s) => s.members)).toEqual([0, 0, 0]);
  expect(new Set(empty.strips.map((s) => s.switchesTop)).size).toBe(1);

  const newBus = mixer.getByRole("button", { name: "New bus" });
  await expect(newBus).toHaveAttribute(
    "data-tip",
    "New bus from selected clips",
  );
  await expect(newBus).toBeDisabled();

  // Route a clip through a bus and add two effects, then four (+2 more): every strip stays level.
  const apply = async (commands: unknown[]) => {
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
  await apply([
    { type: "routeAudioGroup", clipIds: ["b"], group: { label: "Music Bus" } },
    {
      type: "setTrack",
      index: 1,
      kind: "audio",
      fx: [{ type: "highpass" }, { type: "compressor" }],
    },
  ]);

  await expect
    .poll(async () => {
      const m = await measure();
      return {
        fxRows: m.fxRows,
        membersVar: m.membersVar,
        widths: m.strips.map((s) => s.width),
        fx: m.strips.map((s) => s.fx),
        members: m.strips.map((s) => s.members),
        aligned: new Set(m.strips.map((s) => s.switchesTop)).size === 1,
      };
    })
    .toEqual({
      fxRows: "2",
      membersVar: "20px",
      widths: [88, 88, 88, 88],
      fx: [44, 44, 44, 44],
      members: [20, 20, 20, 20],
      aligned: true,
    });

  await apply([
    {
      type: "setTrack",
      index: 1,
      kind: "audio",
      fx: [
        { type: "highpass" },
        { type: "compressor" },
        { type: "limiter" },
        { type: "lowpass" },
      ],
    },
  ]);

  await expect
    .poll(async () => {
      const m = await measure();
      return {
        fxRows: m.fxRows,
        fx: m.strips.map((s) => s.fx),
        aligned: new Set(m.strips.map((s) => s.switchesTop)).size === 1,
      };
    })
    .toEqual({
      fxRows: "3",
      fx: [62, 62, 62, 62],
      aligned: true,
    });
});

test("changing FX rows remeasures strip meters so silent bars stay unlit and playing peaks track the new height", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "Mixer meter remeasure");
  const setA1Fx = async (fx: Array<{ type: string }>) => {
    const { revision } = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
    const response = await request.post(
      `/api/cutroom/projects/${project.id}/commands`,
      {
        data: {
          expectedRevision: revision,
          commands: [{ type: "setTrack", index: 1, kind: "audio", fx }],
        },
      },
    );
    expect(response.ok(), await response.text()).toBe(true);
  };
  await setA1Fx([
    { type: "highpass" },
    { type: "compressor" },
    { type: "limiter" },
  ]);

  const mixer = await openMixer(page, project.id);
  const meterState = (stripKey: string) =>
    mixer.locator(`[data-strip="${stripKey}"]`).evaluate((strip) => {
      const bar = strip.querySelector<HTMLElement>(".mixer-channel i")!;
      const lit = strip.querySelector<HTMLElement>(".mixer-channel i > span")!;
      const peak = strip.querySelector<HTMLElement>(".mixer-channel i > b")!;
      const barRect = bar.getBoundingClientRect();
      const litRect = lit.getBoundingClientRect();
      const peakRect = peak.getBoundingClientRect();
      return {
        height: Math.round(barRect.height),
        litRatio: (barRect.bottom - litRect.top) / barRect.height,
        peakHidden: peak.hidden,
        peakRatio: peak.hidden
          ? 0
          : (barRect.bottom - peakRect.top) / barRect.height,
      };
    });

  // At frame 60, A1 is silent while B plays at -18 dBFS (between the fader scale's -12 and -24).
  await seekFrame(page, 60);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect
    .poll(async () => (await meterState("main")).litRatio)
    .toBeCloseTo(0.38, 1);
  const shortMain = await meterState("main");
  expect((await meterState("track:1")).litRatio).toBeLessThanOrEqual(0.01);

  // Removing A1's effects shrinks the FX band from 3 rows to 1, enlarging every meter bar.
  await setA1Fx([]);
  await expect
    .poll(async () => (await meterState("main")).height)
    .toBeGreaterThan(shortMain.height + 30);

  // Silent A1 must remain completely unlit across the taller bar, and Main's level and peak must rescale.
  await expect
    .poll(async () => (await meterState("track:1")).litRatio)
    .toBeLessThanOrEqual(0.01);
  await expect
    .poll(async () => (await meterState("main")).litRatio)
    .toBeCloseTo(0.38, 1);
  await expect
    .poll(async () => (await meterState("main")).peakRatio)
    .toBeCloseTo(0.38, 1);

  await page.getByRole("button", { name: "Play", exact: true }).click();
});

async function encodedPeak(path: string, time: number) {
  const { stdout } = await promisify(execFile)(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      String(time),
      "-i",
      path,
      "-t",
      "1",
      "-map",
      "0:a:0",
      // The left channel alone: a downmix would sum both sides of mono sound.
      "-af",
      "pan=mono|c0=c0",
      "-f",
      "f32le",
      "-",
    ],
    { encoding: "buffer" },
  );
  let peak = 0;
  for (let at = 0; at < stdout.byteLength; at += 4)
    peak = Math.max(peak, Math.abs(stdout.readFloatLE(at)));
  return peak;
}

test("faders tell assistive tech a finite range, the level in dB, and Silent at the bottom", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "Mixer fader range");
  const mixer = await openMixer(page, project.id);
  const voices = mixer.getByRole("group", { name: "Voices" });
  const cap = voices.getByRole("slider", { name: "Voices gain" });
  const range = async () =>
    Object.fromEntries(
      await Promise.all(
        [
          "aria-valuemin",
          "aria-valuemax",
          "aria-valuenow",
          "aria-valuetext",
        ].map(async (name) => [name, await cap.getAttribute(name)] as const),
      ),
    );

  await cap.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(cap).toHaveAttribute("aria-valuetext", "-1.1 dB");
  expect(await range()).toEqual({
    "aria-valuemin": "-60",
    "aria-valuemax": "12",
    "aria-valuenow": "-1.1",
    "aria-valuetext": "-1.1 dB",
  });

  await voices.locator(".mixer-value").dblclick();
  await page.keyboard.type("-inf");
  await page.keyboard.press("Enter");
  await expect(cap).toHaveAttribute("aria-valuetext", "Silent");
  expect(await range()).toEqual({
    "aria-valuemin": "-60",
    "aria-valuemax": "12",
    "aria-valuenow": "-60",
    "aria-valuetext": "Silent",
  });
});

test("on a laptop screen the fader scale stays legible, Main reads its loudness under its name, and pressing a cap shows no focus ring", async ({
  page,
  request,
}) => {
  const { project } = await bench(request, "Mixer laptop");
  const { revision } = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  // Three effects and a routed track: the FX and members bands at their tallest.
  const response = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: revision,
        commands: [
          {
            type: "setTrack",
            index: 1,
            kind: "audio",
            fx: [
              { type: "highpass" },
              { type: "compressor" },
              { type: "limiter" },
            ],
          },
        ],
      },
    },
  );
  expect(response.ok(), await response.text()).toBe(true);
  await page.setViewportSize({ width: 1366, height: 768 });
  const mixer = await openMixer(page, project.id);

  const layout = await mixer.evaluate((el) => {
    const strip = el.querySelector('[data-strip="track:1"]')!;
    const labels = [...strip.querySelectorAll(".mixer-scale span")].map(
      (label) => label.getBoundingClientRect(),
    );
    const main = el.querySelector('[data-strip="main"]')!;
    const rect = (selector: string, within: Element) =>
      within.querySelector(selector)!.getBoundingClientRect();
    return {
      gaps: labels
        .slice(1)
        .map((label, index) => label.top - labels[index]!.bottom),
      loudnessTop: Math.round(rect(".mixer-loudness", main).top),
      switchesTop: Math.round(rect(".mixer-switches", strip).top),
      valueBottom: Math.round(rect(".mixer-value", main).bottom),
      mainBottom: Math.round(main.getBoundingClientRect().bottom),
    };
  });
  for (const gap of layout.gaps) expect(gap).toBeGreaterThanOrEqual(1);
  expect(layout.loudnessTop).toBe(layout.switchesTop);
  expect(layout.valueBottom).toBe(layout.mainBottom);

  const cap = mixer.getByRole("slider", { name: "A1 gain" });
  await cap.click();
  await expect(cap).toBeFocused();
  expect(await cap.evaluate((el) => el.matches(":focus-visible"))).toBe(false);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(cap).toBeFocused();
  expect(await cap.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
});
