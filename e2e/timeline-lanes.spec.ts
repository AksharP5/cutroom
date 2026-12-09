import { execFileSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { menuRow } from "./menus";

/** A four-second colour clip with a tone. */
const media = (path: string, color: string, hz: number) =>
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x240:r=30:d=4`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${hz}:sample_rate=48000:d=4`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    path,
  ]);

test("sound under its own picture goes unnamed, titles show their words, missing files look offline, and spare room goes to sound", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Lanes", width: 320, height: 240, duration: 4 },
      })
    ).json(),
  );
  media(join(project.path, "red.mp4"), "red", 440);
  media(join(project.path, "blue.mp4"), "blue", 660);
  // `sa` sits right under its picture; `sb` was slipped six frames; gone.mp4 never existed.
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}video{position:absolute;inset:0;width:320px;height:240px}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4" style="position:relative;width:320px;height:240px">
<video id="a" muted src="red.mp4" data-start="0" data-duration="1.5" data-media-start="0" data-track-index="0" data-link="la"></video>
<video id="b" muted src="blue.mp4" data-start="1.5" data-duration="1.5" data-media-start="0" data-track-index="0" data-link="lb"></video>
<video id="c" muted src="gone.mp4" data-start="3" data-duration="1" data-media-start="0" data-track-index="0"></video>
<audio id="sa" src="red.mp4" data-start="0" data-duration="1.5" data-media-start="0" data-track-index="1" data-link="la"></audio>
<audio id="sb" src="blue.mp4" data-start="1.7" data-duration="1.3" data-media-start="0.2" data-track-index="1" data-link="lb"></audio>
</main></body></html>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const view = TimelineViewSchema.parse(
    await (await request.get(`${api}/timeline`)).json(),
  );
  const response = await request.post(`${api}/commands`, {
    data: {
      expectedRevision: view.revision,
      commands: [
        { type: "setTrack", index: 2, kind: "video" },
        {
          type: "insert",
          track: 2,
          at: 0,
          clip: {
            kind: "title",
            id: "lower",
            text: "Ada Lovelace\nAnalyst",
            duration: 60,
          },
        },
      ],
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  const name = (id: string) =>
    timeline.locator(`[data-clip-label="${id}"] .tl-name`);
  await expect(timeline.locator(".tl-lanes [data-clip]")).toHaveCount(6);

  // The picture names the pair; its sound says nothing until pointed at or selected.
  await expect(name("a")).toBeVisible();
  await expect(name("sa")).toBeHidden();
  // Sound that no longer lines up with its picture names itself.
  await expect(name("sb")).toBeVisible();
  const sound = timeline.locator('[data-clip="sa"]');
  const box = (await sound.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const hover = timeline.locator('[data-clip-tag="sa"]');
  await expect(hover).toBeVisible();
  await expect(hover.locator(".tl-name")).toHaveText("red.mp4");
  await expect(hover.locator(".tl-length")).toHaveText("00:00:01:15");
  await page.mouse.move(box.x + box.width / 2, box.y - 300);
  await expect(hover).toBeHidden();
  await sound.click({ modifiers: ["Alt"] });
  await expect(name("sa")).toHaveText("red.mp4");
  await page.keyboard.press("Escape");
  await expect(name("sa")).toBeHidden();

  // A title shows its words on its body: the first line, then the second.
  await expect(name("lower")).toHaveText(["Ada Lovelace", "Analyst"]);

  // A clip whose file is missing says so, and so does one whose file goes while it is open.
  const offline = (id: string) =>
    timeline.locator(`[data-clip-label="${id}"]`).getByText("Media offline");
  await expect(offline("c")).toBeVisible();
  await expect(offline("b")).toHaveCount(0);
  await rm(join(project.path, "blue.mp4"));
  await expect(offline("b")).toBeVisible();
  await expect(offline("sb")).toBeVisible();
  await expect(offline("a")).toHaveCount(0);

  // The secondary lane is compact and the primary pair gets the remaining room.
  const height = timeline.getByRole("separator", { name: "Height A1" });
  await expect(height).toHaveAttribute("aria-valuenow", "88");
  await expect(
    timeline.getByRole("separator", { name: "Height V1" }),
  ).toHaveAttribute("aria-valuenow", "56");
  await expect(
    timeline.getByRole("separator", { name: "Height V2" }),
  ).toHaveAttribute("aria-valuenow", "32");
  // Compact asks for small tracks, so it keeps them small.
  await (await menuRow(page, "More", "Compact tracks")).click();
  await expect(height).toHaveAttribute("aria-valuenow", "32");
});

test("a music bed whose file is missing and has no length shows offline and leaves the timeline editable", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Missing bed", width: 320, height: 240, duration: 4 },
      })
    ).json(),
  );
  media(join(project.path, "white.mp4"), "white", 440);
  const index = join(project.path, "index.html");
  const bed = `<audio id="bed" src="gone.wav" data-start="0" data-track-index="1"></audio>`;
  await writeFile(
    index,
    `<!doctype html><html><head></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4">
<video id="w" muted src="white.mp4" data-start="0" data-duration="2" data-media-start="0" data-track-index="0"></video>
${bed}
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator(".tl-lanes [data-clip]")).toHaveCount(2);
  await expect(
    timeline.locator('[data-clip-label="bed"]').getByText("Media offline"),
  ).toBeVisible();
  await expect(page.locator(".editor-error")).toHaveCount(0);
  const panel = page.getByRole("region", { name: "Media", exact: true });
  await expect(
    panel.getByRole("listitem").filter({ hasText: "gone.wav" }),
  ).toContainText("Offline");

  // The rest stays editable, and the bed keeps no stand-in length.
  await timeline.locator('.tl-lanes [data-clip="w"]').click();
  await page.keyboard.press("Backspace");
  await expect(timeline.locator(".tl-lanes [data-clip]")).toHaveCount(1);
  await expect
    .poll(async () => (await readFile(index, "utf8")).includes('id="w"'))
    .toBe(false);
  expect(await readFile(index, "utf8")).toContain(bed);
});

test("video clip duration sits on a dark pill over white footage and turns paper when selected", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "White clip duration",
          width: 320,
          height: 240,
          duration: 4,
        },
      })
    ).json(),
  );
  media(join(project.path, "white.mp4"), "white", 440);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}video{position:absolute;inset:0;width:320px;height:240px}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4" style="position:relative;width:320px;height:240px">
<video id="w" muted src="white.mp4" data-start="0" data-duration="4" data-media-start="0" data-track-index="0"></video>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const length = page.locator('[data-clip-label="w"] .tl-length');
  await expect(length).toBeVisible();
  await expect(length).toHaveText("00:00:04:00");

  const measureContrast = () =>
    length.evaluate((el) => {
      const parseRgba = (color: string) => {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(
          color,
        );
        if (!m) throw new Error(`Unparsed color: ${color}`);
        return [
          Number(m[1]),
          Number(m[2]),
          Number(m[3]),
          m[4] === undefined ? 1 : Number(m[4]),
        ] as const;
      };
      const over = (
        fg: readonly [number, number, number, number],
        bg: readonly [number, number, number],
      ) =>
        [0, 1, 2].map((i) =>
          Math.round(fg[i]! * fg[3] + bg[i]! * (1 - fg[3])),
        ) as [number, number, number];
      const lum = ([r, g, b]: readonly [number, number, number]) => {
        const lin = (c: number) => {
          const n = c / 255;
          return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      };
      const ratio = (
        a: readonly [number, number, number],
        b: readonly [number, number, number],
      ) => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
        return (hi! + 0.05) / (lo! + 0.05);
      };
      const style = getComputedStyle(el);
      const quiet = el.querySelector<HTMLElement>(".timecode-quiet");
      const bgRgba = parseRgba(style.backgroundColor);
      const bgOverWhite = over(bgRgba, [255, 255, 255]);
      const textRgb = over(parseRgba(style.color), bgOverWhite);
      const quietRgb = quiet
        ? over(parseRgba(getComputedStyle(quiet).color), bgOverWhite)
        : null;
      return {
        bgAlpha: bgRgba[3],
        bgOverWhite,
        textContrast: ratio(textRgb, bgOverWhite),
        quietContrast: quietRgb ? ratio(quietRgb, bgOverWhite) : null,
      };
    });

  const unselected = await measureContrast();
  expect(unselected.bgAlpha).toBeGreaterThanOrEqual(0.9);
  expect(unselected.textContrast).toBeGreaterThanOrEqual(4.5);
  expect(unselected.quietContrast).not.toBeNull();
  expect(unselected.quietContrast!).toBeGreaterThanOrEqual(4.5);

  await page.locator('[data-clip="w"]').click();
  await expect(page.locator('[data-clip-label="w"]')).toHaveCSS(
    "background-color",
    "rgb(237, 237, 237)",
  );
  await expect(length).toHaveCSS("color", "rgb(61, 61, 61)");

  // On a 220px clip with a long name, the duration pill stays unclipped while the name truncates.
  await page.locator('[data-clip="w"]').evaluate((clip) => {
    const label = document.querySelector<HTMLElement>('[data-clip-label="w"]')!;
    const name = label.querySelector<HTMLElement>(".tl-name")!;
    label.style.width = "220px";
    name.textContent = "Detailed production shot wide angle";
  });
  const fit = await length.evaluate((el) => {
    const label = el.closest<HTMLElement>(".tl-label")!;
    const name = label.querySelector<HTMLElement>(".tl-name")!;
    return {
      lengthScroll: el.scrollWidth,
      lengthClient: el.clientWidth,
      nameScroll: name.scrollWidth,
      nameClient: name.clientWidth,
    };
  });
  expect(fit.lengthScroll).toBeLessThanOrEqual(fit.lengthClient);
  expect(fit.nameScroll).toBeGreaterThan(fit.nameClient);
});

test("scrolled 220px image clip fades its duration pill before covering the sticky name", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Scrolled image duration",
          width: 320,
          height: 240,
          duration: 30,
        },
      })
    ).json(),
  );
  // 1x1 white PNG (separate files so the two clips do not merge into one run)
  const whitePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
    "base64",
  );
  await writeFile(join(project.path, "still.png"), whitePng);
  await writeFile(join(project.path, "tail.png"), whitePng);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}img{position:absolute;inset:0;width:320px;height:240px}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="30" style="position:relative;width:320px;height:240px">
<img id="still" class="clip" src="still.png" data-label="Detailed production shot" data-start="0" data-duration="2.6" data-track-index="0">
<img id="tail" class="clip" src="tail.png" data-label="Tail" data-start="2.6" data-duration="27.4" data-track-index="0">
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const clip = page.locator('[data-clip="still"]');
  const label = page.locator('[data-clip-label="still"]');
  const length = label.locator(".tl-length");
  await expect(clip).toBeVisible();

  // Zoom until the 2.6s clip is ~220px wide (within 210–235px) and the timeline scrolls horizontally.
  await expect(async () => {
    const width = (await clip.boundingBox())?.width ?? 0;
    if (width < 210) await page.keyboard.press("Control+=");
    else if (width > 235) await page.keyboard.press("Control+-");
    const next = (await clip.boundingBox())?.width ?? 0;
    expect(next).toBeGreaterThanOrEqual(210);
    expect(next).toBeLessThanOrEqual(235);
  }).toPass();
  await expect(length).toBeVisible();

  // At rest, both name and full unclipped duration are visible.
  const atRest = await length.evaluate((el) => ({
    opacity: Number(getComputedStyle(el).opacity),
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(atRest.opacity).toBeCloseTo(1, 2);
  expect(atRest.scrollWidth).toBeLessThanOrEqual(atRest.clientWidth);

  // Scroll 25px past the clip's start: the duration pill must already have faded out
  // and the sticky name must paint above it rather than being covered.
  await page.locator(".tl-scroll").evaluate((scroller) => {
    scroller.scrollLeft = 25;
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const scrolled = await page.evaluate(() => {
    const labelEl = document.querySelector<HTMLElement>(
      '[data-clip-label="still"]',
    )!;
    const nameEl = labelEl.querySelector<HTMLElement>(".tl-name")!;
    const lengthEl = labelEl.querySelector<HTMLElement>(".tl-length")!;
    const restZIndex = getComputedStyle(nameEl).zIndex;
    labelEl.setAttribute("data-held", "");
    const heldZIndex = getComputedStyle(nameEl).zIndex;
    labelEl.removeAttribute("data-held");
    return {
      lengthOpacity: Number(getComputedStyle(lengthEl).opacity),
      restZIndex,
      heldZIndex,
    };
  });
  expect(scrolled.restZIndex).toBe("1");
  expect(scrolled.heldZIndex).toBe("auto");
  expect(scrolled.lengthOpacity).toBe(0);
});
