import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./fixtures";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { menuRow } from "./menus";

for (const dpr of [1, 2])
  test.describe(`clip bodies at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test("video inserts draw filmstrips and linked waveforms, and a silent video shows no sound", async ({
      page,
      request,
    }) => {
      const project = ProjectSchema.parse(
        await (
          await request.post("/api/cutroom/projects", {
            data: { name: "Clip bodies" },
          })
        ).json(),
      );
      // A red picture with a tone, the same picture silent, and the tone alone.
      const picture = ["-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=4"];
      const tone = ["-f", "lavfi", "-i", "sine=frequency=440:duration=4"];
      for (const [name, inputs] of [
        ["sound.mp4", [...picture, ...tone, "-ac", "2"]],
        ["silent.mp4", picture],
        ["bed.wav", tone],
      ] as const)
        await promisify(execFile)("ffmpeg", [
          "-loglevel",
          "error",
          ...inputs,
          "-shortest",
          "-y",
          join(project.path, name),
        ]);
      const { revision } = TimelineViewSchema.parse(
        await (
          await request.get(`/api/cutroom/projects/${project.id}/timeline`)
        ).json(),
      );
      const insert = (
        kind: string,
        src: string,
        track: number,
        at: number,
        id = src.split(".")[0],
      ) => ({
        type: "insert",
        track,
        at,
        clip: { id, kind, src, duration: 120 },
      });
      const inserted = await request.post(
        `/api/cutroom/projects/${project.id}/commands`,
        {
          data: {
            expectedRevision: revision,
            commands: [
              insert("audio", "bed.wav", 6, 0),
              insert("voiceover", "bed.wav", 6, 120, "take"),
              {
                ...insert("video", "sound.mp4", 5, 0),
                linkedAudio: { id: "location" },
              },
              insert("video", "silent.mp4", 5, 120),
            ],
          },
        },
      );
      expect(inserted.ok(), await inserted.text()).toBe(true);
      await page.goto(`/#project/${project.id}`);
      const timeline = page.getByRole("region", { name: "Timeline" });
      await expect(timeline.locator("[data-clip]")).toHaveCount(8);

      /** The colour drawn in a clip's body, `inset` px from its left edge, `up` px above its bottom. */
      const drawn = (id: string, up: number, inset = 20) =>
        page.evaluate(
          ([id, up, inset]) => {
            const canvas =
              document.querySelector<HTMLCanvasElement>(".tl-bodies");
            const clip = document.querySelector(`[data-clip="${id}"]`);
            if (!canvas || !clip) throw new Error("The timeline is not drawn.");
            const box = canvas.getBoundingClientRect();
            const at = clip.getBoundingClientRect();
            const scale = canvas.width / box.width;
            const [red = 0, green = 0, blue = 0, alpha = 0] = canvas
              .getContext("2d")!
              .getImageData(
                Math.round((at.left + inset - box.left) * scale),
                Math.round((at.bottom - up - box.top) * scale),
                1,
                1,
              ).data;
            return { red, green, blue, alpha };
          },
          [id, up, inset] as const,
        );
      /** Pixels from a clip's bottom to just under its rail. */
      const top = async (id: string) =>
        Math.round(
          (await timeline.locator(`[data-clip="${id}"]`).boundingBox())!
            .height - 4,
        );
      const isRed = ({ red, green, blue }: Awaited<ReturnType<typeof drawn>>) =>
        red > 200 && green < 60 && blue < 60;

      // Both videos show their frames just below the rail and through the body.
      await expect.poll(async () => isRed(await drawn("sound", 12))).toBe(true);
      await expect
        .poll(async () => isRed(await drawn("silent", 12)))
        .toBe(true);
      // Sound is on its linked audio clip, leaving the full video body for picture.
      await expect.poll(async () => isRed(await drawn("sound", 3))).toBe(true);
      expect(isRed(await drawn("silent", 3))).toBe(true);
      for (const id of ["sound", "silent"])
        expect(isRed(await drawn(id, await top(id)))).toBe(true);
      // Stereo dialogue and mono voiceover both rise from the floor. Mono music stays centred.
      for (const id of ["location", "take"]) {
        await expect.poll(async () => (await drawn(id, 3)).alpha).toBe(255);
        expect((await drawn(id, await top(id))).alpha).toBe(0);
        // The floor runs to the clip's edges, less its rounded corners.
        expect((await drawn(id, 1, 5)).alpha).toBe(255);
        expect((await drawn(id, 1, 0)).alpha).toBe(0);
      }
      const middle = Math.round((await top("bed")) / 2);
      await expect
        .poll(async () => (await drawn("bed", middle)).alpha)
        .toBe(255);
      expect((await drawn("bed", 3)).alpha).toBe(0);
      // Sound is green, and a music bed sits a step darker than the speech recorded
      // with a picture.
      const bed = await drawn("bed", middle);
      expect(bed.green).toBeGreaterThan(Math.max(bed.red, bed.blue));
      const location = await drawn("location", 3);
      const dialogueTone = await page
        .locator(".tl-bodies")
        .evaluate((canvas) =>
          getComputedStyle(canvas).getPropertyValue("--wave-video").trim(),
        );
      expect(
        "#" +
          [location.red, location.green, location.blue]
            .map((channel) => channel.toString(16).padStart(2, "0"))
            .join(""),
      ).toBe(dialogueTone);
      expect(bed.green).toBeLessThan(location.green);
      await (await menuRow(page, "More", "Compact tracks")).click();
      await expect.poll(async () => isRed(await drawn("sound", 3))).toBe(true);
      await expect
        .poll(async () => (await drawn("location", 3)).alpha)
        .toBe(255);
      const resizer = page.getByRole("separator", { name: "Height V4" });
      const border = (await resizer.boundingBox())!;
      await page.mouse.move(border.x + 60, border.y + 2);
      await page.mouse.down();
      await page.mouse.move(border.x + 60, border.y + 70, { steps: 12 });
      await expect.poll(async () => isRed(await drawn("sound", 3))).toBe(true);
      await page.mouse.up();
      await expect(resizer).toHaveAttribute("aria-valuenow", "100");
      await expect.poll(async () => isRed(await drawn("sound", 50))).toBe(true);
      const backing = await page
        .locator(".tl-bodies")
        .evaluate((canvas: HTMLCanvasElement) => ({
          width: canvas.width,
          css: parseFloat(canvas.style.width),
          dpr: devicePixelRatio,
        }));
      expect(backing.width).toBe(Math.ceil(backing.css * backing.dpr));
    });
  });

test("exact filmstrip frames follow the view: on a cold cache, after a scroll, after an edit, and after a resize", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Exact frames" },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=10",
    "-g",
    "30",
    "-y",
    join(project.path, "long.mp4"),
  ]);
  const commands = `/api/cutroom/projects/${project.id}/commands`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  const inserted = await request.post(commands, {
    data: {
      expectedRevision: (await read()).revision,
      commands: [
        {
          type: "insert",
          track: 5,
          at: 0,
          clip: { id: "long", kind: "video", src: "long.mp4", duration: 300 },
        },
      ],
    },
  });
  expect(inserted.ok()).toBe(true);

  /** Source times of the single frames the page has asked for, in order, without repeats. */
  const asked: number[] = [];
  let pending = 0;
  const isFrame = (url: string) =>
    new URL(url).pathname.endsWith("/media/frame");
  page.on("request", (sent) => {
    if (!isFrame(sent.url())) return;
    pending++;
    const time = Number(new URL(sent.url()).searchParams.get("time"));
    if (!asked.includes(time)) asked.push(time);
  });
  const arrived = (sent: { url(): string }) => {
    if (isFrame(sent.url())) pending--;
  };
  page.on("requestfinished", arrived);
  page.on("requestfailed", arrived);
  // Hold the first batch so the initial view has a queue, and no response can start
  // another batch between the count snapshot and the first scroll event.
  let releaseFrames = () => {};
  const heldFrames = new Promise<void>((resolve) => {
    releaseFrames = resolve;
  });
  await page.route("**/media/frame?*", async (route) => {
    await heldFrames;
    await route.continue().catch(() => {});
  });
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator('[data-clip="long"]')).toBeVisible();

  // Zoomed to the closest zoom before the filmstrip exists, then left alone: the clip's first
  // frame is still asked for once the media arrives.
  await page.getByRole("slider", { name: "Zoom", exact: true }).focus();
  await page.keyboard.press("End");
  await expect.poll(() => asked.includes(0)).toBe(true);
  await expect.poll(() => pending).toBe(4);

  // While the view scrolls, nothing new is asked for; the frames of where it stops are.
  const scroller = timeline.locator(".tl-scroll");
  const before = asked.length;
  const scrolling = await scroller.evaluateHandle((element) => {
    const started = new Promise<void>((resolve) => {
      element.addEventListener("scroll", () => resolve(), { once: true });
    });
    const finished = new Promise<void>((resolve) => {
      let steps = 0;
      const step = () => {
        element.scrollLeft += 40;
        if (++steps < 60) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    return { started, finished };
  });
  await scrolling.evaluate(({ started }) => started);
  releaseFrames();
  await scrolling.evaluate(({ finished }) => finished);
  await scrolling.dispose();
  expect(asked.length).toBe(before);
  await expect.poll(() => asked.length).toBeGreaterThan(before);

  // A trim made while the view rests on the clip's head asks for the new first frame.
  // Every frame of this view has arrived first, so only the edit can ask for another.
  await scroller.evaluate((element) => (element.scrollLeft = 0));
  let quiet = 0;
  await expect
    .poll(() => (quiet = pending === 0 ? quiet + 1 : 0), { intervals: [300] })
    .toBeGreaterThan(3);
  const trimmed = await request.post(commands, {
    data: {
      expectedRevision: (await read()).revision,
      commands: [{ type: "trim", clipId: "long", edge: "start", to: 7 }],
    },
  });
  expect(trimmed.ok()).toBe(true);
  const head = (await read()).timeline.clips.find((clip) => clip.id === "long");
  expect(head?.mediaStart).toBeCloseTo(7 / 30, 5);
  await expect.poll(() => asked.includes(head?.mediaStart ?? -1)).toBe(true);

  // Narrowing the window and scrolling leaves the bodies' canvas over everything in view.
  await page.setViewportSize({ width: 1100, height: 1050 });
  await scroller.evaluate(
    (element) => (element.scrollLeft += element.clientWidth * 0.6),
  );
  await expect
    .poll(() =>
      page.evaluate(() => {
        const canvas = document
          .querySelector(".tl-bodies")!
          .getBoundingClientRect();
        const view = document
          .querySelector(".tl-scroll")!
          .getBoundingClientRect();
        const head = document
          .querySelector(".tl-heads")!
          .getBoundingClientRect();
        return canvas.left <= head.right && canvas.right >= view.right;
      }),
    )
    .toBe(true);
});

test("a filmstrip sheet still being made is polled only while it is in view", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Sheets in view" },
      })
    ).json(),
  );
  // Five minutes of footage: three sheets of 100 seconds each.
  await promisify(execFile)("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=160x90:r=5:d=300",
    "-y",
    join(project.path, "long.mp4"),
  ]);
  const { revision } = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  const inserted = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: revision,
        commands: [
          {
            type: "insert",
            track: 5,
            at: 0,
            clip: {
              id: "long",
              kind: "video",
              src: "long.mp4",
              duration: 9000,
            },
          },
        ],
      },
    },
  );
  expect(inserted.ok()).toBe(true);

  // Every sheet stays unmade, so the page polls each one it shows.
  const polls: number[] = [];
  await page.route("**/media/filmstrip/*/sprite?*", (route) => {
    polls.push(
      Number(new URL(route.request().url()).searchParams.get("sheet")),
    );
    return route.fulfill({ status: 202 });
  });
  const count = (sheet: number) => polls.filter((s) => s === sheet).length;
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator('[data-clip="long"]')).toBeVisible();
  await page.getByRole("slider", { name: "Zoom", exact: true }).focus();
  await page.keyboard.press("End");
  await expect.poll(() => count(0)).toBeGreaterThan(1);
  const tail = count(2);
  const zoomed = count(0);
  await expect.poll(() => count(0)).toBeGreaterThan(zoomed);
  expect(count(2)).toBe(tail);

  // Scrolled to the clip's tail, the head's sheet is no longer asked for.
  const scroller = timeline.locator(".tl-scroll");
  await scroller.evaluate((element) => {
    const clip = element.querySelector<HTMLElement>('[data-clip="long"]')!;
    element.scrollLeft +=
      clip.getBoundingClientRect().right - element.clientWidth;
  });
  await expect.poll(() => count(2)).toBeGreaterThan(0);
  const head = count(0);
  await expect.poll(() => count(2)).toBeGreaterThan(2);
  expect(count(0)).toBe(head);

  // Back at the head, it is asked for again.
  await scroller.evaluate((element) => (element.scrollLeft = 0));
  await expect.poll(() => count(0)).toBeGreaterThan(head);
});
