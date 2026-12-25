import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import sharp from "sharp";
import { PipelineResponseSchema } from "../src/shared/pipeline";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test.use({ trace: "off", viewport: { width: 1360, height: 860 } });

/** Each frame carries its number as twelve boxes along the top, white for 1. */
const bits = Array.from(
  { length: 12 },
  (_, bit) =>
    `drawbox=x=${32 + bit * 48}:y=18:w=48:h=42:c=white:t=fill:enable='eq(mod(floor(n/${2 ** bit})\\,2)\\,1)'`,
);
/** Milliseconds from an edit's save to the viewer's first read of its document. */
const documentReadAfterSave = (page: Page) =>
  Promise.all([
    page
      .waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith("/commands"),
      )
      .then(() => Date.now()),
    page
      .waitForRequest(
        (request) =>
          request.frame() === page.mainFrame() &&
          request.url().includes("/isolated-preview?"),
      )
      .then(() => Date.now()),
  ]).then(([saved, read]) => read - saved);
/** From 4 s on, the camera shows its source from frame 180 and the screen from frame 300. */
const earliest = { cam: 180, screen: 300 };

for (const scenario of [
  "fails",
  "undo",
  "late",
  "slow",
  "busy",
  "cut",
  "draw fails",
] as const) {
  test(`a Screen angle shown during Play keeps a picture until Screen draws: ${scenario}`, async ({
    page,
    request,
  }) => {
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Angle", width: 640, height: 360, duration: 26 },
        })
      ).json(),
    );
    for (const [name, color] of [
      ["cam", "0xbc3748"],
      ["screen", "0x12799b"],
    ] as const)
      await promisify(execFile)("ffmpeg", [
        ...["-v", "error", "-f", "lavfi", "-i"],
        `color=c=${color}:size=640x360:rate=30:duration=30`,
        "-vf",
        ["drawbox=x=32:y=18:w=576:h=42:c=black:t=fill", ...bits].join(","),
        ...["-an", "-c:v", "libx264", "-preset", "veryfast", "-g", "90"],
        ...["-pix_fmt", "yuv420p", join(project.path, `${name}.mp4`)],
      ]);
    const size = { width: 640, height: 360 };
    await writeFile(
      join(project.path, "cutroom.json"),
      JSON.stringify({
        schemaVersion: 2,
        annotations: [],
        transcripts: [],
        timelines: {
          "index.html": {
            tracks: [],
            markers: [],
            range: { in: null, out: null },
            sources: {
              "cam.mp4": { role: "camera", size },
              "screen.mp4": { role: "screen", size },
            },
          },
        },
      }),
    );
    const fill = "position:absolute;inset:0;width:100%;height:100%";
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head><style>html,body{margin:0;background:#111111}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="26" data-fps="30">
<video id="screen" class="clip" muted src="screen.mp4" data-start="0" data-duration="19" data-media-start="6" data-track-index="0" data-link="take" data-cutroom-scene="camera" data-hidden style="${fill}"></video>
<video id="cam" class="clip" muted src="cam.mp4" data-start="0" data-duration="19" data-media-start="2" data-track-index="1" data-link="take" data-cutroom-scene="camera" style="${fill}"></video>
<video id="tail" class="clip" muted src="cam.mp4" data-start="19" data-duration="7" data-media-start="21" data-track-index="1" style="${fill}"></video>
<div id="title" class="clip" data-start="0" data-duration="26" data-track-index="2" style="position:absolute;left:456px;top:285px;width:160px;height:52px;background:#36db89"></div>
</main></body></html>`,
    );
    if (scenario === "cut") {
      const imported = await request.post(
        `/api/cutroom/projects/${project.id}/transcripts/import`,
        {
          data: {
            mediaPath: "cam.mp4",
            words: Array.from({ length: 40 }, (_, index) => ({
              id: `w${index}`,
              text: `w${index}`,
              start: index / 2,
              end: (index + 1) / 2,
            })),
          },
        },
      );
      expect(imported.ok()).toBe(true);
    }
    let switched = false;
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    // The first plan for Screen arrives late: it fails, comes after Undo has left Screen, or
    // comes once Screen already plays without it, also with its first picture slow to decode.
    await page.route("**/pipeline?*", async (route) => {
      const response = await route.fetch();
      const { plan } = PipelineResponseSchema.parse(await response.json());
      if (
        !switched ||
        "reason" in plan ||
        !Object.keys(plan.drawable).some((id) => id.startsWith("screen"))
      )
        return route.fulfill({ response });
      asked.resolve();
      if (scenario !== "draw fails") await answer.promise;
      return scenario === "fails" || scenario === "cut"
        ? route.abort()
        : route.fulfill({ response });
    });
    // Ahead of the editor's own listener, everything one preview posts can be made to arrive late.
    await page.addInitScript(() => {
      const delayed = new WeakSet<Event>();
      window.addEventListener("message", (event) => {
        const { lateFrom } = window as { lateFrom?: Window };
        if (!lateFrom || event.source !== lateFrom || delayed.has(event))
          return;
        event.stopImmediatePropagation();
        const { data, origin, source } = event;
        setTimeout(() => {
          const late = new MessageEvent("message", { data, origin, source });
          delayed.add(late);
          window.dispatchEvent(late);
        }, 300);
      });
    });
    await page.goto(`/#project/${project.id}`);
    const script = page.getByRole("region", { name: "Script editor" });
    if (scenario === "cut") {
      await page.getByRole("button", { name: "Script", exact: true }).click();
      await script.getByRole("combobox", { name: "Footage" }).click();
      await page.getByRole("option", { name: /cam\.mp4/ }).click();
      await expect(script.getByRole("button", { name: "w5" })).toBeVisible();
    }
    const stage = page.locator(".edit-stage");
    const canvas = page.locator(".edit-pipeline");
    await expect(stage).toHaveAttribute("data-pipeline", "on");
    const time = page.getByRole("button", { name: /^Current time/ });
    const clockFrame = async () => {
      const [h, m, s, f] = (await time.innerText())
        .replace(/\s/g, "")
        .split(":")
        .map(Number);
      return ((h! * 60 + m!) * 60 + s!) * 30 + f!;
    };
    await time.click();
    const input = page.getByRole("textbox", {
      name: "Go to time",
      exact: true,
    });
    await input.pressSequentially("00000400");
    await input.press("Enter");
    await expect(canvas).toHaveAttribute("data-frame", "120");
    await expect(stage).toHaveAttribute("data-preview-ready");
    await page.keyboard.press("Space");
    await expect
      .poll(async () => Number(await canvas.getAttribute("data-frame")))
      .toBeGreaterThan(125);
    const box = (await canvas.boundingBox())!;
    const session = await page.context().newCDPSession(page);
    const shots: { data: string; at: number }[] = [];
    session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      shots.push({ data, at: metadata.timestamp! * 1000 });
      void session
        .send("Page.screencastFrameAck", { sessionId })
        .catch(() => {});
    });
    await session.send("Page.startScreencast", { format: "png" });
    // The playing preview is busy: everything it posts reaches the editor 300 ms late.
    if (scenario === "busy")
      await page.evaluate(() => {
        const playing = document.querySelector("iframe[data-live]");
        if (playing instanceof HTMLIFrameElement)
          Object.assign(window, { lateFrom: playing.contentWindow });
      });
    // Screen's plan comes at once, and its file opens, but its first picture cannot be read.
    if (scenario === "draw fails") {
      let reads = 0;
      await page.route("**/media/source?*", (route) =>
        route.request().url().includes("screen.mp4") && ++reads > 3
          ? route.abort()
          : route.fallback(),
      );
    }
    switched = true;
    await page.keyboard.press("2");
    await asked.promise;
    let undone = Infinity;
    if (scenario === "undo") {
      await page.keyboard.press("Control+z");
      undone = Date.now() + 300;
    }
    // Screen plays without the pipeline before its plan arrives.
    const late =
      scenario === "late" || scenario === "slow" || scenario === "busy";
    if (late) await expect(stage).toHaveAttribute("data-pipeline", "off");
    // When Screen's document takes over, the playhead is still inside its clip.
    const takeover = { frame: await clockFrame(), at: Date.now() };
    if (scenario === "busy") expect(takeover.frame).toBeLessThan(570);
    // A Script cut while paused, before Screen draws, replaces the held picture.
    if (scenario === "cut") {
      await page.keyboard.press("Space");
      await script.getByRole("button", { name: "w5" }).click();
      const cut = page.waitForResponse("**/transcripts/*/cuts");
      await script.getByRole("button", { name: "Cut", exact: true }).click();
      expect((await cut).ok()).toBe(true);
    }
    await page.waitForTimeout(300);
    let released = 0;
    if (scenario === "slow") {
      let held = false;
      await page.route("**/media/source?*", async (route) => {
        if (!held) {
          held = true;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        await route.continue();
      });
      await stage.evaluate((element) => {
        new MutationObserver((_, observer) => {
          if (element.dataset.pipeline !== "on") return;
          observer.disconnect();
          element.dataset.takeover =
            element.querySelector<HTMLElement>(".edit-pipeline")!.dataset.frame;
        }).observe(element, { attributeFilter: ["data-pipeline"] });
      });
      const [h, m, s, f] = (await time.innerText())
        .replace(/\s/g, "")
        .split(":")
        .map(Number);
      released = ((h! * 60 + m!) * 60 + s!) * 30 + f!;
    }
    answer.resolve();
    await page.waitForTimeout(2500);
    // The late plan takes over from Screen, and the cut's document from the held picture.
    if (late || scenario === "cut")
      await expect(stage).toHaveAttribute("data-pipeline", late ? "on" : "off");
    // Screen's first picture decodes half a second after its plan. Play has moved on by then, so
    // the canvas takes over with a later picture.
    if (scenario === "slow")
      expect(
        Number(await stage.getAttribute("data-takeover")) - released,
      ).toBeGreaterThan(9);
    if (scenario !== "cut") await page.keyboard.press("Space");
    await expect(stage).toHaveAttribute("data-preview-ready");
    await page.waitForTimeout(400);
    await session.send("Page.stopScreencast");
    await session.detach();
    const clock = (await time.innerText()).replace(/\s/g, "");
    const read = async (picture: ReturnType<typeof sharp>) => {
      const rgb = await picture.resize(640, 360).removeAlpha().raw().toBuffer();
      const sample = (x: number, y: number) =>
        rgb.subarray((640 * y + x) * 3, (640 * y + x) * 3 + 3);
      const [red, , blue] = sample(160, 270);
      const angle =
        red! > blue! + 60 ? "cam" : blue! > red! + 60 ? "screen" : "none";
      const frame = bits.reduce(
        (n, _, bit) => n + (sample(56 + bit * 48, 39)[0]! > 150 ? 2 ** bit : 0),
        0,
      );
      return { angle, frame, title: sample(480, 310)[1]! > 185 } as const;
    };
    const rows = await Promise.all(
      shots.map(async ({ at, data }) => ({
        at,
        ...(await read(
          sharp(Buffer.from(data, "base64")).extract({
            left: Math.round(box.x),
            top: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          }),
        )),
      })),
    );
    // The screencast's last frame can lag the picture, so the settled frame is a real screenshot.
    const settled = await read(sharp(await page.screenshot({ clip: box })));
    // Never a blank picture, a frame before the angle's own first frame, or the title missing.
    // The cut moves the playhead back to it.
    expect(
      rows.filter(
        ({ angle, frame, title }) =>
          angle === "none" ||
          (scenario !== "cut" && frame < earliest[angle]) ||
          !title,
      ),
    ).toEqual([]);
    if (scenario === "undo")
      expect(
        rows.filter(({ at, angle }) => angle === "screen" && at > undone),
      ).toEqual([]);
    // Its first picture is Screen at the playhead, not a stale frame, and the camera never
    // returns inside Screen's clip. Screen's preview draws in its own process, so the old
    // picture can stay for one composited frame after the switch, and no longer. The
    // replacement may start up to a quarter second ahead.
    if (scenario === "busy") {
      const after = rows.filter(({ at }) => at >= takeover.at);
      const shown = after.findIndex(({ angle }) => angle === "screen");
      expect(shown).toBeGreaterThanOrEqual(0);
      expect(shown).toBeLessThanOrEqual(1);
      const first = after[shown]!;
      const moved = Math.ceil(((first.at - takeover.at) * 30) / 1000);
      expect(first.frame - 180).toBeGreaterThanOrEqual(takeover.frame - 1);
      expect(first.frame - 180).toBeLessThanOrEqual(takeover.frame + moved + 8);
      expect(
        after.filter(
          ({ at, angle, frame }) =>
            at > first.at && angle === "cam" && frame - 60 < 570,
        ),
      ).toEqual([]);
    }
    const [h, m, s, f] = clock.split(":").map(Number);
    const seconds = (h! * 60 + m!) * 60 + s!;
    const target =
      (scenario === "fails" || scenario === "draw fails" || late) &&
      seconds < 19
        ? "screen"
        : "cam";
    expect(settled.angle).toBe(target);
    // The cut takes half a second of camera out before the playhead.
    const cutFrames = scenario === "cut" ? 15 : 0;
    expect(
      Math.abs(
        settled.frame -
          ((seconds + (target === "cam" ? 2 : 6)) * 30 + f! + cutFrames),
      ),
    ).toBeLessThanOrEqual(1);
  });
}

/** Screen, then Camera, on a take whose camera plays its own sound, so only its document draws it. */
async function cameraAfterScreen(
  page: Page,
  request: APIRequestContext,
  playing: boolean,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Angle", width: 640, height: 360, duration: 16 },
      })
    ).json(),
  );
  // The camera's sound keeps it with HyperFrames; the silent screen goes to the canvas.
  for (const [name, color, sound] of [
    ["cam", "0xbc3748", true],
    ["screen", "0x12799b", false],
  ] as const)
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `color=c=${color}:size=640x360:rate=30:duration=23`,
      ...(sound
        ? ["-f", "lavfi", "-i", "anoisesrc=d=23:c=white:r=48000:a=0.1"]
        : []),
      "-vf",
      ["drawbox=x=32:y=18:w=576:h=42:c=black:t=fill", ...bits].join(","),
      ...(sound ? ["-c:a", "aac", "-shortest"] : ["-an"]),
      ...["-c:v", "libx264", "-preset", "veryfast", "-g", "90"],
      ...["-pix_fmt", "yuv420p", join(project.path, `${name}.mp4`)],
    ]);
  const size = { width: 640, height: 360 };
  await writeFile(
    join(project.path, "cutroom.json"),
    JSON.stringify({
      schemaVersion: 2,
      annotations: [],
      transcripts: [],
      timelines: {
        "index.html": {
          tracks: [],
          markers: [],
          range: { in: null, out: null },
          sources: {
            "cam.mp4": { role: "camera", size },
            "screen.mp4": { role: "screen", size },
          },
        },
      },
    }),
  );
  const fill = "position:absolute;inset:0;width:100%;height:100%";
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#111111}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="16" data-fps="30">
<video id="screen" class="clip" src="screen.mp4" data-start="0" data-duration="16" data-media-start="6" data-track-index="0" data-link="take" data-cutroom-scene="camera" data-hidden style="${fill}"></video>
<video id="cam" class="clip" src="cam.mp4" data-start="0" data-duration="16" data-media-start="2" data-track-index="1" data-link="take" data-cutroom-scene="camera" style="${fill}"></video>
<div id="title" class="clip" data-start="0" data-duration="16" data-track-index="2" style="position:absolute;left:456px;top:285px;width:160px;height:52px;background:#36db89"></div>
</main></body></html>`,
  );
  // Camera's document comes late, so the plan for it always arrives first.
  let slow = false;
  await page.route("**/isolated-preview?v=*", async (route) => {
    if (slow) await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.fallback();
  });
  // Stopped, its plan comes late as well, so only the hold itself can end the wait at once.
  await page.route("**/pipeline?*", async (route) => {
    if (slow && !playing)
      await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.fallback();
  });
  await page.goto(`/#project/${project.id}`);
  const stage = page.locator(".edit-stage");
  const time = page.getByRole("button", { name: /^Current time/ });
  await time.click();
  const input = page.getByRole("textbox", { name: "Go to time", exact: true });
  await input.pressSequentially("00000200");
  await input.press("Enter");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const box = (await page.locator("iframe[data-live]").boundingBox())!;
  const read = async () => {
    const rgb = await sharp(await page.screenshot({ clip: box }))
      .resize(640, 360)
      .removeAlpha()
      .raw()
      .toBuffer();
    const sample = (x: number, y: number) =>
      rgb.subarray((640 * y + x) * 3, (640 * y + x) * 3 + 3);
    const [red, , blue] = sample(160, 270);
    const angle =
      red! > blue! + 60 ? "cam" : blue! > red! + 60 ? "screen" : "none";
    return { angle, title: sample(480, 310)[1]! > 185 };
  };
  if (playing) await page.keyboard.press("Space");
  await page.keyboard.press("2");
  await expect.poll(async () => (await read()).angle).toBe("screen");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(stage).toHaveAttribute("data-handoff", "showing");
  slow = true;
  // Only the camera's document draws it, so nothing may wait for the canvas.
  const documentRead = !playing && documentReadAfterSave(page);
  await page.keyboard.press("1");
  if (documentRead) expect(await documentRead).toBeLessThan(500);
  const pictures = [];
  for (let shown = await read(); shown.angle !== "cam"; shown = await read())
    pictures.push(shown);
  // Screen stays whole until the camera's document draws it.
  expect(
    pictures.filter(({ angle, title }) => angle !== "screen" || !title),
  ).toEqual([]);
  expect(pictures.length).toBeGreaterThan(5);
  if (playing) await page.keyboard.press("Space");
}

test("Camera after Screen during Play keeps a picture while the camera plays its own sound", ({
  page,
  request,
}) => cameraAfterScreen(page, request, true));

test("Camera after Screen while stopped reads the camera's document at once", ({
  page,
  request,
}) => cameraAfterScreen(page, request, false));

for (const [reads, title] of [
  ["drawn", "shows from the canvas before Screen's document loads"],
  [
    "slow",
    "whose file opens after Screen's document shows draws on the canvas again",
  ],
  [
    "stand-in",
    "keeps the camera when Screen's proxy draws but its exact frame fails",
  ],
  ["fails", "whose file fails to open reads Screen's document at once"],
] as const)
  test(`Screen while stopped ${title}`, async ({ page, request }) => {
    test.setTimeout(90_000);
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: { name: "Angle", width: 640, height: 360, duration: 16 },
        })
      ).json(),
    );
    for (const [name, color] of [
      ["cam", "0xbc3748"],
      ["screen", "0x12799b"],
    ] as const)
      await promisify(execFile)("ffmpeg", [
        ...["-v", "error", "-f", "lavfi", "-i"],
        `color=c=${color}:size=640x360:rate=30:duration=23`,
        "-vf",
        ["drawbox=x=32:y=18:w=576:h=42:c=black:t=fill", ...bits].join(","),
        ...["-an", "-c:v", "libx264", "-preset", "veryfast", "-g", "90"],
        // Padded, so a frame far from the first one shown is read from the server again.
        ...(reads === "stand-in" && name === "screen"
          ? [
              ...["-x264-params", "nal-hrd=cbr:filler=1", "-b:v", "3M"],
              ...["-minrate", "3M", "-maxrate", "3M", "-bufsize", "1M"],
            ]
          : []),
        ...["-pix_fmt", "yuv420p", join(project.path, `${name}.mp4`)],
      ]);
    const size = { width: 640, height: 360 };
    await writeFile(
      join(project.path, "cutroom.json"),
      JSON.stringify({
        schemaVersion: 2,
        annotations: [],
        transcripts: [],
        timelines: {
          "index.html": {
            tracks: [],
            markers: [],
            range: { in: null, out: null },
            sources: {
              "cam.mp4": { role: "camera", size },
              "screen.mp4": { role: "screen", size },
            },
          },
        },
      }),
    );
    const fill = "position:absolute;inset:0;width:100%;height:100%";
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head><style>html,body{margin:0;background:#111111}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="16" data-fps="30">
<video id="screen" class="clip" muted src="screen.mp4" data-start="0" data-duration="16" data-media-start="6" data-track-index="0" data-link="take" data-cutroom-scene="camera" data-hidden style="${fill}"></video>
<video id="cam" class="clip" muted src="cam.mp4" data-start="0" data-duration="16" data-media-start="2" data-track-index="1" data-link="take" data-cutroom-scene="camera" style="${fill}"></video>
<div id="title" class="clip" data-start="0" data-duration="16" data-track-index="2" style="position:absolute;left:456px;top:285px;width:160px;height:52px;background:#36db89"></div>
</main></body></html>`,
    );
    // Screen's document is held back until the test lets it go.
    let held = false;
    const letGo = Promise.withResolvers<void>();
    await page.route("**/isolated-preview?v=*", async (route) => {
      if (held) await letGo.promise;
      await route.fallback();
    });
    // Screen's file opens only once its document shows.
    const shown = Promise.withResolvers<void>();
    let screenReads = 0;
    await page.route("**/media/source?*", async (route) => {
      if (!held || !route.request().url().includes("screen.mp4"))
        return route.fallback();
      screenReads++;
      if (reads === "fails") return route.abort();
      if (reads === "slow" && screenReads === 1) await shown.promise;
      // The exact frame fails after Screen's scrub proxy has drawn its stand-in.
      if (reads === "stand-in") {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return route.abort();
      }
      await route.fallback();
    });
    await page.goto(`/#project/${project.id}`);
    const stage = page.locator(".edit-stage");
    await expect(stage).toHaveAttribute("data-pipeline", "on");
    const time = page.getByRole("button", { name: /^Current time/ });
    await time.click();
    const input = page.getByRole("textbox", {
      name: "Go to time",
      exact: true,
    });
    await input.pressSequentially("00000200");
    await input.press("Enter");
    await expect(stage).toHaveAttribute("data-preview-ready");
    const at =
      reads === "stand-in"
        ? { time: "00001200", cam: 420, screen: 540 }
        : { time: "00000200", cam: 120, screen: 240 };
    const box = (await page.locator("iframe[data-live]").boundingBox())!;
    const read = async () => {
      const rgb = await sharp(await page.screenshot({ clip: box }))
        .resize(640, 360)
        .removeAlpha()
        .raw()
        .toBuffer();
      const sample = (x: number, y: number) =>
        rgb.subarray((640 * y + x) * 3, (640 * y + x) * 3 + 3);
      const [red, , blue] = sample(160, 270);
      return {
        angle:
          red! > blue! + 60 ? "cam" : blue! > red! + 60 ? "screen" : "none",
        frame: bits.reduce(
          (n, _, bit) =>
            n + (sample(56 + bit * 48, 39)[0]! > 150 ? 2 ** bit : 0),
          0,
        ),
        title: sample(480, 310)[1]! > 185,
      };
    };
    if (reads === "stand-in") {
      // Screen's scrub proxy is made while the viewer rests, and opens on the next draw.
      let warm = false;
      page.on("response", (response) => {
        if (
          response.url().includes("scrub?path=screen.mp4") &&
          response.status() === 206
        )
          warm = true;
      });
      await page.keyboard.press("2");
      await expect.poll(async () => (await read()).angle).toBe("screen");
      await expect
        .poll(
          async () => {
            await page.keyboard.press("ArrowRight");
            await page.keyboard.press("ArrowLeft");
            return warm;
          },
          { intervals: [12_000, 4_000], timeout: 40_000 },
        )
        .toBe(true);
      await page.keyboard.press("1");
      await expect.poll(async () => (await read()).angle).toBe("cam");
      await expect(stage).toHaveAttribute("data-pipeline", "on");
      await time.click();
      await input.pressSequentially(at.time);
      await input.press("Enter");
      await expect(stage).toHaveAttribute("data-preview-ready");
    }
    expect(await read()).toEqual({ angle: "cam", frame: at.cam, title: true });
    const before = await stage.getAttribute("data-preview-ready");
    held = true;
    // The canvas cannot draw Screen, so nothing may wait for it before reading Screen's document.
    const documentRead = reads === "fails" && documentReadAfterSave(page);
    await page.keyboard.press("2");
    if (documentRead) expect(await documentRead).toBeLessThan(500);
    const pictures = [];
    const deadline = Date.now() + (reads === "drawn" ? 5_000 : 1_500);
    let picture = await read();
    while (picture.angle !== "screen" && Date.now() < deadline) {
      pictures.push(picture);
      picture = await read();
    }
    // The camera stays whole until the canvas draws Screen at the playhead, with the old document still on screen.
    expect(
      pictures.filter(
        ({ angle, frame, title }) =>
          angle !== "cam" || frame !== at.cam || !title,
      ),
    ).toEqual([]);
    if (reads === "drawn")
      expect(picture).toEqual({
        angle: "screen",
        frame: at.screen,
        title: true,
      });
    else expect(picture.angle).toBe("cam");
    letGo.resolve();
    await expect(stage).not.toHaveAttribute("data-preview-ready", before!);
    await expect(stage).toHaveAttribute("data-preview-ready");
    expect(await read()).toEqual({
      angle: "screen",
      frame: at.screen,
      title: true,
    });
    if (reads !== "slow") return;
    shown.resolve();
    await expect(stage).toHaveAttribute("data-pipeline", "on");
    await expect(page.locator(".edit-pipeline")).toHaveAttribute(
      "data-frame",
      "60",
    );
    expect(await read()).toEqual({ angle: "screen", frame: 240, title: true });
  });

test("Camera chosen as Screen's document takes over keeps a whole picture", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Angle", width: 640, height: 360, duration: 16 },
      })
    ).json(),
  );
  for (const [name, color] of [
    ["cam", "0xbc3748"],
    ["screen", "0x12799b"],
  ] as const)
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `color=c=${color}:size=640x360:rate=30:duration=23`,
      ...["-an", "-c:v", "libx264", "-preset", "veryfast", "-g", "90"],
      ...["-pix_fmt", "yuv420p", join(project.path, `${name}.mp4`)],
    ]);
  const size = { width: 640, height: 360 };
  await writeFile(
    join(project.path, "cutroom.json"),
    JSON.stringify({
      schemaVersion: 2,
      annotations: [],
      transcripts: [],
      timelines: {
        "index.html": {
          tracks: [],
          markers: [],
          range: { in: null, out: null },
          sources: {
            "cam.mp4": { role: "camera", size },
            "screen.mp4": { role: "screen", size },
          },
        },
      },
    }),
  );
  const fill = "position:absolute;inset:0;width:100%;height:100%";
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#111111}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="16" data-fps="30">
<video id="screen" class="clip" src="screen.mp4" data-start="0" data-duration="16" data-media-start="6" data-track-index="0" data-link="take" data-cutroom-scene="camera" data-hidden style="${fill}"></video>
<video id="cam" class="clip" src="cam.mp4" data-start="0" data-duration="16" data-media-start="2" data-track-index="1" data-link="take" data-cutroom-scene="camera" style="${fill}"></video>
<div id="title" class="clip" data-start="0" data-duration="16" data-track-index="2" style="position:absolute;left:456px;top:285px;width:160px;height:52px;background:#36db89"></div>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const stage = page.locator(".edit-stage");
  const time = page.getByRole("button", { name: /^Current time/ });
  await time.click();
  const input = page.getByRole("textbox", { name: "Go to time", exact: true });
  await input.pressSequentially("00000200");
  await input.press("Enter");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const box = (await page.locator(".edit-picture").boundingBox())!;
  const read = async (png: Buffer) => {
    const rgb = await sharp(png)
      .resize(640, 360)
      .removeAlpha()
      .raw()
      .toBuffer();
    const sample = (x: number, y: number) =>
      rgb.subarray((640 * y + x) * 3, (640 * y + x) * 3 + 3);
    const [red, , blue] = sample(160, 270);
    return {
      angle: red! > blue! + 60 ? "cam" : blue! > red! + 60 ? "screen" : "none",
      title: sample(480, 310)[1]! > 185,
    };
  };
  // Once the take has been on Screen, the canvas draws Screen and the document the camera.
  for (const [key, angle] of [
    ["2", "screen"],
    ["1", "cam"],
  ] as const) {
    await page.keyboard.press(key);
    await expect
      .poll(
        async () => (await read(await page.screenshot({ clip: box }))).angle,
      )
      .toBe(angle);
    await expect(stage).toHaveAttribute("data-handoff", "showing");
    await expect(stage).toHaveAttribute("data-preview-ready");
    await expect(stage).toHaveAttribute("data-pipeline", "on");
  }
  const session = await page.context().newCDPSession(page);
  const shots: string[] = [];
  session.on("Page.screencastFrame", ({ data, sessionId }) => {
    shots.push(data);
    void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await session.send("Page.startScreencast", { format: "png" });
  const picture = async (data: string) =>
    read(
      await sharp(Buffer.from(data, "base64"))
        .extract({
          left: Math.round(box.x),
          top: Math.round(box.y),
          width: Math.round(box.width),
          height: Math.round(box.height),
        })
        .toBuffer(),
    );
  // Screen's document takes over from the canvas, and Camera is chosen in that moment.
  const takenOver = stage.evaluate(
    (element) =>
      new Promise<void>((resolve) =>
        new MutationObserver((_, observer) => {
          if (element.dataset.pipeline !== "off") return;
          observer.disconnect();
          resolve();
        }).observe(element, { attributeFilter: ["data-pipeline"] }),
      ),
  );
  await page.keyboard.press("2");
  await takenOver;
  await page.keyboard.press("1");
  // The last frame delivered can still be Camera from before the switch to Screen.
  const pictures: Awaited<ReturnType<typeof picture>>[] = [];
  const readShots = async () => {
    pictures.push(
      ...(await Promise.all(shots.slice(pictures.length).map(picture))),
    );
  };
  await expect
    .poll(async () => {
      await readShots();
      return (
        pictures.some(({ angle }) => angle === "screen") &&
        pictures.at(-1)?.angle
      );
    })
    .toBe("cam");
  await page.waitForTimeout(300);
  await session.send("Page.stopScreencast");
  await readShots();
  // Screen stays whole until the camera's document shows the camera.
  expect(
    pictures.filter(({ angle, title }) => angle === "none" || !title),
  ).toEqual([]);
  expect(pictures.at(-1)).toEqual({ angle: "cam", title: true });
});

async function cameraTake(request: APIRequestContext, laterScreen = false) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Angle", width: 640, height: 360, duration: 16 },
      })
    ).json(),
  );
  for (const [name, color] of [
    ["cam", "0xbc3748"],
    ["screen", "0x12799b"],
  ] as const)
    await promisify(execFile)("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i"],
      `color=c=${color}:size=640x360:rate=30:duration=23`,
      ...["-an", "-c:v", "libx264", "-preset", "veryfast", "-g", "90"],
      ...["-pix_fmt", "yuv420p", join(project.path, `${name}.mp4`)],
    ]);
  const size = { width: 640, height: 360 };
  await writeFile(
    join(project.path, "cutroom.json"),
    JSON.stringify({
      schemaVersion: 2,
      annotations: [],
      transcripts: [],
      timelines: {
        "index.html": {
          tracks: [],
          markers: [],
          range: { in: null, out: null },
          sources: {
            "cam.mp4": { role: "camera", size },
            "screen.mp4": { role: "screen", size },
          },
        },
      },
    }),
  );
  const fill = "position:absolute;inset:0;width:100%;height:100%";
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#111111}</style></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-duration="16" data-fps="30">
<video id="screen" class="clip" muted src="screen.mp4" data-start="0" data-duration="16" data-media-start="6" data-track-index="0" data-link="take" data-cutroom-scene="camera" data-hidden style="${fill}"></video>
<video id="cam" class="clip" muted src="cam.mp4" data-start="0" data-duration="16" data-media-start="2" data-track-index="1" data-link="take" data-cutroom-scene="camera" style="${fill}"></video>
${laterScreen ? `<video id="later" class="clip" muted src="screen.mp4" data-start="16" data-duration="2" data-track-index="0" style="${fill}"></video>` : ""}
</main></body></html>`,
  );
  return project;
}

test("Side by side keeps Camera visible while its crop moves off the GPU", async ({
  page,
  request,
}) => {
  const project = await cameraTake(request, true);
  await page.goto(`/#project/${project.id}`);
  const stage = page.locator(".edit-stage");
  await expect(stage).toHaveAttribute("data-pipeline", "on");
  await expect(stage).toHaveAttribute("data-preview-ready");
  const before = await stage.getAttribute("data-preview-ready");
  const box = (await page.locator(".edit-picture").boundingBox())!;
  const shots: string[] = [];
  const session = await page.context().newCDPSession(page);
  session.on("Page.screencastFrame", ({ data, sessionId }) => {
    shots.push(data);
    void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    /^00:00:01/,
  );
  await session.send("Page.startScreencast", { format: "png" });
  await page.keyboard.press("5");
  await expect(stage).not.toHaveAttribute("data-preview-ready", before!);
  await expect(stage).toHaveAttribute("data-preview-ready");
  const picture = async (data: string) => {
    const rgb = await sharp(Buffer.from(data, "base64"))
      .extract({
        left: Math.round(box.x),
        top: Math.round(box.y + box.height / 2),
        width: Math.floor(box.width),
        height: 1,
      })
      .resize(3, 1, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer();
    return { screen: rgb[2]! > rgb[0]!, camera: rgb[6]! > 140 };
  };
  await expect
    .poll(async () => shots.length && picture(shots.at(-1)!))
    .toEqual({ screen: true, camera: true });
  await session.send("Page.stopScreencast");
  const pictures = await Promise.all(shots.map(picture));
  expect(pictures.filter((p) => !p.camera)).toEqual([]);
  expect(
    pictures.slice(pictures.findIndex((p) => p.screen)).every((p) => p.screen),
  ).toBe(true);
});

test("Play after a switch to Screen never shows the Camera layout again", async ({
  page,
  request,
}) => {
  const project = await cameraTake(request);
  // Each preview document reports the camera's clip whenever a frame changes it.
  await page.addInitScript(() => {
    if (window.top === window) return;
    let last = "";
    const watch = () => {
      const camera = document.querySelector("#cam[data-cutroom-keyframes]");
      const clip = camera ? getComputedStyle(camera).clipPath : "";
      if (clip && clip !== last) console.log(`[camera-clip] ${clip}`);
      last = clip;
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  const clips: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (text.startsWith("[camera-clip] ")) clips.push(text.slice(14));
  });
  await page.goto(`/#project/${project.id}`);
  const stage = page.locator(".edit-stage");
  const time = page.getByRole("button", { name: /^Current time/ });
  await time.click();
  const input = page.getByRole("textbox", { name: "Go to time", exact: true });
  await input.pressSequentially("00000200");
  await input.press("Enter");
  let before: string | null = null;
  await expect
    .poll(async () => (before = await stage.getAttribute("data-preview-ready")))
    .not.toBeNull();
  await page.keyboard.press("2");
  await expect(stage).not.toHaveAttribute("data-preview-ready", before!);
  await expect(stage).toHaveAttribute("data-preview-ready");
  await expect.poll(() => clips.at(-1)).toBe("inset(360px 0px 0px)");
  const switched = clips.length;
  await page.keyboard.press("Space");
  await expect(time).toHaveText(/^00:00:0[3-9]/, { timeout: 15_000 });
  await page.keyboard.press("Space");
  // Past the switch the camera stays clipped away; its Camera layout would show it for a frame.
  expect(
    clips.slice(switched).filter((clip) => clip !== "inset(360px 0px 0px)"),
  ).toEqual([]);
});
