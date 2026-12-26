import { execFile } from "node:child_process";
import { readFile, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page, Request } from "@playwright/test";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import { ExportJobSchema } from "../src/shared/export";
import { MatteStatusSchema } from "../src/shared/matte";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { defaultTitle } from "../src/shared/timeline/title";
import { test, expect } from "./fixtures";
import { seekFrame } from "./position-helpers";
import { waitForPreview } from "./preview-ready";

const ffmpeg = promisify(execFile);
const width = 640;
const height = 360;
const at = 30;
/** Inside the subject, on its background, and the frame's corner. */
const points = [
  [0.5, 0.5],
  [0.15, 0.5],
  [0.9, 0.85],
] as const;
const lower: [number, number, number] = [64, 160, 192];
const subject: [number, number, number] = [230, 180, 60];
const redSubject = [235, 70, 85] as const;
const tealSubject = [155, 220, 210] as const;

type SubjectEncoding = {
  height: number;
  matrix: "bt709" | "smpte170m";
  range: "tv" | "pc";
  tagged: boolean;
};

/**
 * A plain colour on V1 and, on V2, a yellow disc over a dark checked background: the stub model
 * keeps bright red, so the disc is the subject.
 */
async function projectWithSubject(
  request: APIRequestContext,
  {
    behind = false,
    encoding,
    subjectRate = 30,
    replacement = false,
  }: {
    behind?: boolean;
    encoding?: SubjectEncoding;
    subjectRate?: number;
    replacement?: boolean;
  } = {},
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Remove background", width, height, duration: 2 },
      })
    ).json(),
  );
  const encode = (
    input: string,
    output: string,
    filter = "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
  ) =>
    ffmpeg("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", input],
      ...["-vf", filter],
      ...[
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "veryfast",
        "-crf",
        "12",
      ],
      join(project.path, output),
    ]);
  const subjectHeight = encoding?.height ?? height;
  const subjectWidth = (subjectHeight * 16) / 9;
  const disc = "lt(hypot(X-W/2\\,Y-H/2)\\,H*100/360)";
  const sourceTag = encoding?.tagged ? encoding.matrix : "unknown";
  const sourceFilter =
    encoding &&
    `scale=out_color_matrix=${encoding.matrix}:out_range=${encoding.range},format=yuv420p,setparams=colorspace=${sourceTag}:color_primaries=${sourceTag}:color_trc=${sourceTag}:range=${encoding.tagged ? encoding.range : "unknown"}`;
  const encodeSubject = (
    [red, green, blue]: readonly [number, number, number],
    output: string,
  ) =>
    encode(
      `color=black:s=${subjectWidth}x${subjectHeight}:r=${subjectRate}:d=4,format=rgb24,geq=r='if(${disc}\\,${red}\\,40+20*mod(floor(X/40)+floor(Y/40)\\,2))':g='if(${disc}\\,${green}\\,40)':b='if(${disc}\\,${blue}\\,70)'`,
      output,
      sourceFilter,
    );
  await Promise.all([
    encode("color=0x40a0c0:s=640x360:r=30:d=4", "lower.mp4"),
    encodeSubject(encoding ? redSubject : subject, "subject.mp4"),
    replacement && encodeSubject(tealSubject, "next.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    "<!doctype html><html><head><style>html,body{margin:0;background:#000}main{position:relative;width:640px;height:360px}</style></head><body>" +
      '<main data-composition-id="main" data-width="640" data-height="360" data-duration="2" data-fps="30">' +
      '<video id="lower" muted src="lower.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="0" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>' +
      (behind
        ? // Words on V2, behind the cutout on V3: a red band across the disc's left half.
          '<div id="words" class="clip" data-start="0" data-duration="2" data-track-index="1" style="position:absolute;left:100px;top:150px;width:300px;height:60px;background:#e04040"></div>' +
          '<video id="subject" muted src="subject.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="2" data-cutroom-matte="shrink:1;soften:1" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>'
        : '<video id="subject" muted src="subject.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="1" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>') +
      "</main></body></html>",
  );
  return project;
}

type Points = readonly (readonly [number, number])[];

async function viewerPixels(page: Page, samples: Points = points) {
  const png = await page.locator(".edit-picture").screenshot();
  return page.evaluate(
    async ({ source, points }) => {
      const image = new Image();
      image.src = "data:image/png;base64," + source;
      await image.decode();
      const context = new OffscreenCanvas(image.width, image.height).getContext(
        "2d",
      )!;
      context.drawImage(image, 0, 0);
      return points.map(([x, y]) => [
        ...context
          .getImageData(
            Math.round(image.width * x),
            Math.round(image.height * y),
            1,
            1,
          )
          .data.slice(0, 3),
      ]);
    },
    { source: png.toString("base64"), points: samples },
  );
}

async function exportCutout(
  request: APIRequestContext,
  project: { id: string; path: string },
  range: { start: number; end: number },
) {
  const result = await request.post("/api/projects/" + project.id + "/export", {
    data: {
      format: "mp4",
      quality: "high",
      range,
      directory: project.path,
      filename: "cutout.mp4",
    },
  });
  expect(result.ok(), await result.text()).toBe(true);
  const { jobId } = await result.json();
  await request.get("/api/render/" + jobId + "/progress", {
    timeout: test.info().timeout,
  });
  const job = ExportJobSchema.parse(
    await (await request.get("/api/render/" + jobId)).json(),
  );
  expect(job.status, job.error ?? "MP4").toBe("complete");
  return job;
}

async function exportedPixels(
  request: APIRequestContext,
  project: { id: string; path: string },
  samples: Points = points,
) {
  const job = await exportCutout(request, project, { start: at, end: at + 1 });
  const { stdout } = await ffmpeg(
    "ffmpeg",
    [
      ...["-v", "error", "-i", job.outputPath],
      ...["-frames:v", "1", "-vf"],
      "scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgb24",
      ...["-f", "rawvideo", "pipe:1"],
    ],
    { encoding: "buffer", maxBuffer: 1024 ** 2 },
  );
  return samples.map(([x, y]) => {
    const offset = (Math.round(y * height) * width + Math.round(x * width)) * 3;
    return [...stdout.subarray(offset, offset + 3)];
  });
}

const near = (pixel: number[], colour: readonly number[], within = 8) =>
  pixel.every((value, channel) => Math.abs(value - colour[channel]!) <= within);

test("removes a replacement take's background in the viewer and the MP4, and keeps it again", async ({
  page,
  request,
}) => {
  const project = await projectWithSubject(request, { subjectRate: 24 });
  const path = join(project.path, "subject.mp4");
  const take = await readFile(path);
  const date = new Date("2026-01-05T00:00:00Z");
  // The lower clip has no bright red pixels. Cache its empty mask at the subject's path.
  await writeFile(path, await readFile(join(project.path, "lower.mp4")));
  await truncate(path, 2 ** 20);
  await utimes(path, date, date);
  const { size, mtimeMs } = await stat(path);
  const endpoint = `/api/cutroom/projects/${project.id}/mattes`;
  const status = async () =>
    MatteStatusSchema.parse(await (await request.get(endpoint)).json());
  expect(
    (
      await request.post(endpoint, {
        data: { src: "subject.mp4", from: 0, to: 4 },
      })
    ).ok(),
  ).toBe(true);
  await expect
    .poll(async () => (await status()).mattes, { timeout: 30_000 })
    .toMatchObject([{ frames: 120, subject: false }]);
  const subjectAsset = (kind: string) => (url: URL) =>
    url.pathname.endsWith(`/media/${kind}`) &&
    url.searchParams.get("path") === "subject.mp4";
  // Leave the original picture index in flight while the original decoder draws the take.
  let heldIndex = false;
  const originalIndex = Promise.withResolvers<void>();
  const releaseIndex = Promise.withResolvers<void>();
  await page.route(subjectAsset("frames"), async (route) => {
    if (heldIndex) {
      await route.continue();
      return;
    }
    heldIndex = true;
    const response = await route.fetch();
    originalIndex.resolve();
    await releaseIndex.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, at);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  await expect
    .poll(async () => near((await viewerPixels(page))[0]!, lower))
    .toBe(true);

  await originalIndex.promise;
  await page
    .locator(".edit-picture")
    .screenshot({ path: test.info().outputPath("before-replacement.png") });

  await writeFile(path, take);
  await truncate(path, 2 ** 20);
  await utimes(path, date, date);
  expect(await stat(path)).toMatchObject({ size, mtimeMs });
  expect((await status()).mattes).toEqual([]);
  const refreshed = { frames: 0, source: 0 };
  page.on("response", (response) => {
    if (!response.ok()) return;
    for (const kind of ["frames", "source"] as const)
      if (subjectAsset(kind)(new URL(response.url()))) refreshed[kind]++;
  });

  await page.locator('.tl-clip[data-clip="subject"]').click();
  const background = page.getByRole("radiogroup", { name: "Background" });
  await expect(background.getByRole("radio", { name: "Keep" })).toBeChecked();
  await background.getByRole("radio", { name: "Remove" }).click();
  await expect(background.getByRole("radio", { name: "Remove" })).toBeChecked();
  // The job shows in the row and along the clip while it runs.
  await expect(
    page.locator(".matte-status").getByText(/^(Waiting|Removing \d+%)$/),
  ).toBeVisible();
  await expect(
    page.locator('[data-matte-progress="subject"]').first(),
  ).toBeAttached();

  try {
    await expect.poll(() => refreshed.frames, { timeout: 30_000 }).toBe(1);
    await expect.poll(() => refreshed.source).toBeGreaterThan(0);
  } finally {
    releaseIndex.resolve();
  }
  // Seek in the same editor after replacing both cached reads.
  await seekFrame(page, at + 1);
  await expect
    .poll(
      async () => {
        const [inside, outside] = await viewerPixels(page);
        return near(inside!, subject) && near(outside!, lower);
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await seekFrame(page, at);
  await expect
    .poll(async () => {
      const [inside, outside] = await viewerPixels(page);
      return near(inside!, subject) && near(outside!, lower);
    })
    .toBe(true);
  await expect(page.locator(".matte-status")).toHaveCount(0);
  await expect(page.locator("[data-matte-progress]")).toHaveCount(0);
  const viewer = await viewerPixels(page);
  expect(near(viewer[0]!, subject)).toBe(true);
  expect(near(viewer[2]!, lower)).toBe(true);

  expect((await status()).mattes).toMatchObject([
    { frames: 96, rate: 24, subject: true },
  ]);
  await page
    .locator(".edit-picture")
    .screenshot({ path: test.info().outputPath("replacement.png") });
  const exported = await exportedPixels(request, project);
  const errors = viewer.flatMap((pixel, i) =>
    pixel.map((value, channel) => Math.abs(value - exported[i]![channel]!)),
  );
  console.log("Remove background RGB error", {
    viewer,
    exported,
    max: Math.max(...errors),
  });
  expect(Math.max(...errors)).toBeLessThanOrEqual(6);
  expect(refreshed.frames).toBe(1);

  await background.getByRole("radio", { name: "Keep" }).click();
  await expect
    .poll(async () => near((await viewerPixels(page))[1]!, lower, 30))
    .toBe(false);
});

test("keeping one clip's background lets another timeline finish the same cutout", async ({
  page,
  request,
}) => {
  const project = await projectWithSubject(request);
  const endpoint = `/api/cutroom/projects/${project.id}/mattes`;
  const status = async () =>
    MatteStatusSchema.parse(await (await request.get(endpoint)).json());
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await page.locator('.tl-clip[data-clip="subject"]').click();
  const background = page.getByRole("radiogroup", { name: "Background" });
  await background.getByRole("radio", { name: "Remove" }).click();
  await expect(page.locator(".matte-status")).toContainText("Removing");

  const timeline = await readFile(join(project.path, "index.html"), "utf8");
  await writeFile(join(project.path, "promo.html"), timeline);
  const promo = await request.post(endpoint + "/sync?composition=promo.html");
  expect(promo.ok()).toBe(true);
  const [job] = MatteStatusSchema.parse(await promo.json()).jobs;
  expect(job?.status).toBe("running");
  const released = page.waitForResponse((response) =>
    response.url().includes(endpoint + "/sync"),
  );
  await background.getByRole("radio", { name: "Keep" }).click();
  await expect(background.getByRole("radio", { name: "Keep" })).toBeChecked();
  await released;
  await expect
    .poll(async () => (await status()).jobs, { timeout: 15_000 })
    .toMatchObject([{ id: job!.id, status: "done", done: 120 }]);
});

test("a cutout shows when its job ends, even if its matte was listed first", async ({
  page,
  request,
}) => {
  type Status = {
    observation: number;
    jobs: { id: string; status: string }[];
    mattes: object[];
  };
  // The server can list a finished matte while its job still reads as running.
  let running: Status["jobs"] = [];
  let ended = false;
  await page.routeWebSocket(/\/projects\/[^/]+\/events/, (socket) => {
    let text = "";
    socket.connectToServer().onMessage((message) => {
      const events = (text + message).split("\n\n");
      text = events.pop() ?? "";
      for (const event of events) {
        const send = (sent: string) => socket.send(`${sent}\n\n`);
        const data = /^data: (.*)$/m.exec(event)?.[1];
        if (!data || !/^event: matte$/m.test(event)) {
          send(event);
          continue;
        }
        const status = JSON.parse(data) as Status;
        if (!status.mattes.length) {
          running = status.jobs.filter((job) => job.status === "running");
          send(event);
          continue;
        }
        if (status.jobs.some((job) => job.status === "running")) continue;
        const early = {
          ...status,
          observation: status.observation - 1,
          jobs: running,
        };
        send(event.replace(data, () => JSON.stringify(early)));
        setTimeout(() => {
          send(event);
          ended = true;
        }, 2_000);
      }
    });
  });
  const project = await projectWithSubject(request, { behind: true });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, at);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  await expect.poll(() => ended, { timeout: 30_000 }).toBe(true);
  await expect
    .poll(async () => near((await viewerPixels(page))[1]!, lower))
    .toBe(true);
});

for (const holdMask of [false, true]) {
  test(
    holdMask
      ? "a replacement cutout survives stale mask and sync responses"
      : "Remove shows the replacement picture while its matte is still running",
    async ({ page, request }, testInfo) => {
      if (holdMask) test.setTimeout(90_000);
      const project = await projectWithSubject(request, { replacement: true });
      const source = join(project.path, "subject.mp4");
      const date = new Date("2026-01-05T00:00:00Z");
      const pad = async () => {
        await truncate(source, 2 ** 20);
        await utimes(source, date, date);
      };
      await pad();
      const { size, mtimeMs } = await stat(source);
      const endpoint = `/api/cutroom/projects/${project.id}/mattes`;
      const status = async () =>
        MatteStatusSchema.parse(await (await request.get(endpoint)).json());
      const queue = async () => {
        const response = await request.post(endpoint, {
          data: { src: "subject.mp4", from: 0, to: 4 },
        });
        expect(response.ok(), await response.text()).toBe(true);
      };
      await queue();
      await expect
        .poll(async () => (await status()).mattes, {
          timeout: 30_000,
        })
        .toMatchObject([{ frames: 120, subject: true }]);
      const [original] = (await status()).mattes;
      const canvas = page.locator(".edit-pipeline");
      const screenshot = (name: string) =>
        page.locator(".edit-picture").screenshot({
          path: testInfo.outputPath(name + ".png"),
        });
      const originalMask = (url: URL) =>
        url.pathname.endsWith("/media/source") &&
        url.searchParams.get("path") === original!.file &&
        url.searchParams.get("v") === original!.revision;
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const syncHeld = Promise.withResolvers<Request>();
      const releaseSync = Promise.withResolvers<void>();
      const syncPath = endpoint + "/sync";
      let aborted = false;
      let holding = false;
      if (holdMask) {
        await page.route(
          (url) => url.pathname === syncPath,
          async (route) => {
            const response = await route.fetch();
            try {
              const snapshot = MatteStatusSchema.parse(await response.json());
              if (
                snapshot.mattes.some(
                  (matte) => matte.revision === original!.revision,
                )
              ) {
                syncHeld.resolve(route.request());
                await releaseSync.promise;
              }
              await route.fulfill({ response });
            } finally {
              await response.dispose();
            }
          },
        );
        page.on("requestfailed", (request) => {
          if (originalMask(new URL(request.url())))
            aborted ||= request.failure()?.errorText === "net::ERR_ABORTED";
        });
        await page.route(originalMask, async (route) => {
          const response = await route.fetch();
          holding = true;
          held.resolve();
          try {
            await release.promise;
            await route.fulfill({ response }).catch(() => {});
          } finally {
            await response.dispose();
            finished.resolve();
          }
        });
      }

      try {
        await page.goto("/#project/" + project.id);
        await waitForPreview(page, { timing: true });
        await page.locator('.tl-clip[data-clip="subject"]').click();
        const remove = page.getByRole("radio", { name: "Remove" });
        await seekFrame(page, at);
        await expect(canvas).toHaveAttribute("data-frame", String(at));
        await remove.click();
        await expect(remove).toBeChecked();

        if (holdMask) await Promise.all([held.promise, syncHeld.promise]);
        else
          await expect
            .poll(async () => near((await viewerPixels(page))[1]!, lower))
            .toBe(true);
        await screenshot("original");
        await writeFile(source, await readFile(join(project.path, "next.mp4")));
        await pad();
        expect(await stat(source)).toMatchObject({ size, mtimeMs });
        await queue();

        if (!holdMask) {
          await seekFrame(page, at + 4);
          await expect
            .poll(
              async () => {
                const [inside, outside] = await viewerPixels(page);
                return (
                  near(inside!, tealSubject, 14) &&
                  near(outside!, [40, 40, 70], 24)
                );
              },
              { timeout: 8_000 },
            )
            .toBe(true);
          const pending = await status();
          expect(pending.mattes).toEqual([]);
          expect(pending.jobs).toMatchObject([
            { status: "running", frames: 120 },
          ]);
          const fallbackPixels = await viewerPixels(page);
          await screenshot("replacement-while-running");
          console.log("Replacement before matte publication", {
            frame: await canvas.getAttribute("data-frame"),
            pixels: fallbackPixels,
            done: pending.jobs[0]!.done,
          });
        }

        await expect
          .poll(async () => (await status()).mattes, { timeout: 30_000 })
          .toMatchObject([{ frames: 120, subject: true }]);
        expect((await status()).mattes[0]?.revision).not.toBe(
          original!.revision,
        );
        await seekFrame(page, at + 6);
        await expect(canvas).toHaveAttribute("data-frame", String(at + 6), {
          timeout: 8_000,
        });
        const cutout = async () => {
          const [inside, outside] = await viewerPixels(page);
          return near(inside!, tealSubject, 14) && near(outside!, lower);
        };
        await expect.poll(cutout).toBe(true);
        await screenshot(
          holdMask ? "replacement-while-held" : "replacement-ready",
        );
        if (holdMask) {
          expect(holding).toBe(true);
          expect(aborted).toBe(true);
          console.log("Replacement rendered with mask response still held", {
            frame: await canvas.getAttribute("data-frame"),
            pixels: await viewerPixels(page),
            aborted,
          });
          release.resolve();
          await finished.promise;
          await seekFrame(page, at + 7);
          await expect(canvas).toHaveAttribute("data-frame", String(at + 7));
          await expect.poll(cutout).toBe(true);
          await screenshot("replacement-after-release");

          const staleRequest = await syncHeld.promise;
          const delivered = page.waitForEvent(
            "requestfinished",
            (request) => request === staleRequest,
          );
          releaseSync.resolve();
          await delivered;
          await expect(canvas).toHaveAttribute("data-frame", String(at + 7));
          expect(await cutout()).toBe(true);
          await seekFrame(page, at + 8);
          await expect(canvas).toHaveAttribute("data-frame", String(at + 8));
          await expect.poll(cutout, { timeout: 5_000 }).toBe(true);
          await screenshot("replacement-after-stale-sync");
          console.log("Replacement after stale sync and seek", {
            frame: await canvas.getAttribute("data-frame"),
            pixels: await viewerPixels(page),
          });

          await page.reload();
          await waitForPreview(page, { timing: true });
          await seekFrame(page, at + 8);
          await expect.poll(cutout).toBe(true);
        }
      } finally {
        releaseSync.resolve();
        release.resolve();
      }
    },
  );
}

test("a cutout hides the middle of a title only on its own frames without whole-frame capture", async ({
  request,
}) => {
  const project = await projectWithSubject(request);
  const fps = { num: 30, den: 1 };
  const title = titleAttributes(
    { ...defaultTitle(fps), position: "center" },
    fps,
  )
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
  const picture =
    "position:absolute;inset:0;width:100%;height:100%;object-fit:cover";
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head>${titleStyle([])}</head><body>
    <main data-composition-id="main" data-width="640" data-height="360" data-duration="2" data-fps="30">
      <video id="camera" muted src="subject.mp4" data-start="0" data-duration="2" data-track-index="0" style="${picture}"></video>
      <div id="words" class="clip" data-start="0" data-duration="2" data-track-index="1"${title}>HEADPHONES</div>
      <video id="head" muted src="subject.mp4" data-start="0.5" data-duration="0.5" data-media-start="0.5" data-track-index="2" data-cutroom-matte="shrink:1;soften:1" style="${picture}"></video>
    </main></body></html>`,
  );
  const job = await exportCutout(request, project, { start: 14, end: 31 });
  expect(job.captureNotes ?? []).toEqual([]);
  const { stdout } = await ffmpeg(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      job.outputPath,
      "-vf",
      "crop=640:64:0:148,format=gray",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer" },
  );
  const size = width * 64;
  expect(stdout.length).toBe(17 * size);
  for (let frame = 14; frame <= 30; frame++) {
    const offset = (frame - 14) * size;
    const band = stdout.subarray(offset, offset + size);
    const letters = (left: number, right: number) =>
      band.some(
        (value, i) => i % width >= left && i % width < right && value > 235,
      );
    expect(letters(0, 180)).toBe(true);
    expect(letters(260, 380)).toBe(frame === 14 || frame === 30);
  }
});

test("a look above two cutouts grades the subjects but not the page behind them", async ({
  request,
}) => {
  const project = await projectWithSubject(request);
  const cutout = (track: number) =>
    `<video id="head-${track}" muted src="subject.mp4" data-start="0" data-duration="2" data-track-index="${track}" data-cutroom-matte="shrink:1;soften:1" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>body{background:#606060;margin:0}</style></head><body>
    <main data-composition-id="main" data-width="640" data-height="360" data-duration="2" data-fps="30">
      ${cutout(0)}${cutout(1)}
      <div id="look" class="clip" data-start="0" data-duration="2" data-track-index="2" data-cutroom-adjustment data-color-grading='{"adjust":{"exposure":1}}'></div>
    </main></body></html>`,
  );
  const [head, page] = await exportedPixels(request, project);
  expect(head![1]).toBeGreaterThan(230);
  expect(near(page!, [96, 96, 96])).toBe(true);
});

test("text behind a cutout: the title on V2 shows around the subject on V3, in the viewer and the MP4", async ({
  page,
  request,
}) => {
  const project = await projectWithSubject(request, { behind: true });
  // On the subject over the words, on the words beside it, and on V1.
  const samples = [
    [0.55, 0.5],
    [0.22, 0.5],
    [0.9, 0.85],
  ] as const;
  const words: [number, number, number] = [224, 64, 64];
  // The cutout's first read fails, as when the server restarts, and an edit reads it again.
  const cutout = (url: URL) =>
    url.pathname.endsWith("/media/source") &&
    url.searchParams.get("path")!.includes("matte");
  let failed = 0;
  await page.route(cutout, (route) => {
    failed++;
    return route.abort();
  });
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, at);
  await expect.poll(() => failed, { timeout: 30_000 }).toBeGreaterThan(0);
  await page.unroute(cutout);
  await page.keyboard.press("m");
  await expect
    .poll(
      async () => {
        const [subjectPixel, wordsPixel, lowerPixel] = await viewerPixels(
          page,
          samples,
        );
        return (
          near(subjectPixel!, subject) &&
          near(wordsPixel!, words) &&
          near(lowerPixel!, lower)
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const viewer = await viewerPixels(page, samples);
  const exported = await exportedPixels(request, project, samples);
  const errors = viewer.flatMap((pixel, i) =>
    pixel.map((value, channel) => Math.abs(value - exported[i]![channel]!)),
  );
  console.log("Text behind subject RGB error", { viewer, exported });
  expect(Math.max(...errors)).toBeLessThanOrEqual(8);
});

for (const [name, matrix, height, tagged, range] of [
  ["BT.601", "smpte170m", 360, true, "tv"],
  ["BT.709", "bt709", 360, true, "tv"],
  ["untagged HD", "bt709", 720, false, "tv"],
  ["full range", "bt709", 360, true, "pc"],
] as const) {
  test(`a ${name} cutout keeps its preview colours in the MP4`, async ({
    page,
    request,
  }) => {
    const project = await projectWithSubject(request, {
      behind: true,
      encoding: { height, matrix, range, tagged },
    });
    await page.goto("/#project/" + project.id);
    await waitForPreview(page, { timing: true });
    await seekFrame(page, at);
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-pipeline",
      "on",
    );
    await expect
      .poll(
        async () => {
          const [foreground, background] = await viewerPixels(page);
          return near(foreground!, redSubject, 18) && near(background!, lower);
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    const [preview] = await viewerPixels(page, [points[0]]);
    const [exported] = await exportedPixels(request, project, [points[0]]);
    console.log("Cutout RGB", { name, preview, exported });
    expect(
      near(exported!, preview!, 6),
      `preview ${preview}, MP4 ${exported}`,
    ).toBe(true);
  });
}

test("Shrink and Soften draw while they move, save once, and match the MP4; Show matte shows the matte", async ({
  page,
  request,
}) => {
  const project = await projectWithSubject(request);
  const saved = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.find(({ id }) => id === "subject")!.background;
  await page.goto("/#project/" + project.id);
  await waitForPreview(page, { timing: true });
  await seekFrame(page, at);
  await page.locator('.tl-clip[data-clip="subject"]').click();
  const background = page.getByRole("radiogroup", { name: "Background" });
  await background.getByRole("radio", { name: "Remove" }).click();
  await expect
    .poll(async () => near((await viewerPixels(page))[1]!, lower), {
      timeout: 30_000,
    })
    .toBe(true);

  // Just inside the disc's edge, where the matte goes from clip to V1.
  const edge = [
    [0.648, 0.5],
    [0.5, 0.236],
  ] as const;
  const resting = await viewerPixels(page, edge);
  const shrink = page.getByRole("slider", { name: "Shrink" });
  await expect(shrink).toHaveValue("1");
  // A drag across the slider draws while the pointer is down and saves once, on release.
  const track = (await shrink.boundingBox())!;
  const toward = (value: number) => track.x + (track.width * value) / 8;
  await page.mouse.move(toward(1), track.y + track.height / 2);
  await page.mouse.down();
  for (let value = 1.5; value <= 6; value += 0.5)
    await page.mouse.move(toward(value), track.y + track.height / 2);
  await expect
    .poll(async () => JSON.stringify(await viewerPixels(page, edge)))
    .not.toBe(JSON.stringify(resting));
  expect(await saved()).toEqual({ shrink: 1, soften: 1 });
  await page.mouse.up();
  const dragged = Number(await shrink.inputValue());
  expect(dragged).toBeGreaterThanOrEqual(5);
  await expect(page.locator(".matte-slider output").first()).toHaveText(
    `${dragged} px`,
  );
  await expect.poll(saved).toEqual({ shrink: dragged, soften: 1 });
  const shrunk = await viewerPixels(page, edge);
  const exported = await exportedPixels(request, project, edge);
  const errors = shrunk.flatMap((pixel, i) =>
    pixel.map((value, channel) => Math.abs(value - exported[i]![channel]!)),
  );
  console.log("Refined edge RGB error", { shrunk, exported });
  expect(Math.max(...errors)).toBeLessThanOrEqual(16);

  // One undo step takes the whole drag back.
  await page.locator(".tl-scroll").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+z");
  await expect.poll(saved).toEqual({ shrink: 1, soften: 1 });

  // A drag let go where it began leaves no draft over the edge Redo brings back.
  await page.locator('.tl-clip[data-clip="subject"]').click();
  await page.mouse.move(toward(1.5), track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(toward(4), track.y + track.height / 2, { steps: 4 });
  await page.mouse.move(toward(1.5), track.y + track.height / 2, { steps: 4 });
  await expect(shrink).toHaveValue("1");
  await page.mouse.up();
  await page.locator(".tl-scroll").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(saved).toEqual({ shrink: dragged, soften: 1 });
  await page.locator('.tl-clip[data-clip="subject"]').click();
  await expect(page.locator(".matte-slider output").first()).toHaveText(
    `${dragged} px`,
  );

  // Show matte draws the clip's matte in black and white until the selection moves.
  await page.locator('.tl-clip[data-clip="subject"]').click();
  await page.getByRole("button", { name: "Show matte" }).click();
  await expect(
    page.getByRole("button", { name: "Show matte" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => {
      const [inside, outside] = await viewerPixels(page);
      return near(inside!, [255, 255, 255]) && near(outside!, [0, 0, 0]);
    })
    .toBe(true);
  await page.locator('.tl-clip[data-clip="lower"]').click();
  await expect
    .poll(async () => near((await viewerPixels(page))[1]!, lower))
    .toBe(true);
});
