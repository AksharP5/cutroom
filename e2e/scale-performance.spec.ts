import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { test, expect, openAgentEdits } from "./fixtures";
import {
  readTimeline,
  timelinePick,
  waitForTimelineBodies,
} from "./timeline-picks";
import { SPAN } from "../src/client/timeline/math";
import type {
  CDPSession,
  Page,
  Request,
  Response,
  Route,
} from "@playwright/test";
import { makeScaleProject } from "../scripts/scale-performance-project";
import { scaleFps } from "../scripts/bench-vs-studio-project";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { readRow } from "./menus";

const UndoProbeSchema = z.object({
  pressed: z.number().optional(),
  committed: z.number().optional(),
});

function timecodeFrame(text: string) {
  const [h, m, s, f] = text.split(":").map(Number);
  return ((h! * 60 + m!) * 60 + s!) * scaleFps + f!;
}

async function playhead(page: Page) {
  const text = await page
    .getByRole("button", { name: /^Current time/ })
    .textContent();
  return timecodeFrame(text!);
}

async function seek(page: Page, frame: number) {
  const seconds = Math.floor(frame / scaleFps);
  const time = [0, Math.floor(seconds / 60), seconds % 60, frame % scaleFps]
    .map((part) => String(part).padStart(2, "0"))
    .join("");
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page
    .getByRole("textbox", { name: "Go to time" })
    .pressSequentially(time);
  await page.keyboard.press("Enter");
  await expect.poll(() => playhead(page)).toBe(frame);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
}

/** The fixture stamps the source frame on the viewer's top stripe, this row of the page. */
async function stripeRow(page: Page) {
  const viewer = await page.locator(".edit-picture").boundingBox();
  if (!viewer) throw new Error("The viewer has no visible picture.");
  const x = Math.ceil(viewer.x);
  return {
    x,
    y: Math.floor(viewer.y + viewer.height / 40),
    width: Math.floor(viewer.x + viewer.width) - x,
  };
}

/** The stamped number in each image, with `at` the stripe row's place in the images. */
function readStripes(
  page: Page,
  images: string[],
  at: { x: number; y: number },
  width: number,
) {
  return page.evaluate(
    async ({ images, at, width }) =>
      Promise.all(
        images.map(async (image) => {
          const bytes = Uint8Array.from(atob(image), (char) =>
            char.charCodeAt(0),
          );
          const bitmap = await createImageBitmap(new Blob([bytes]));
          // The stripe screenshot can be the recording's only paint of the new frame.
          // Chromium can also send a tiny placeholder, so match both dimensions.
          const { x, y } =
            bitmap.width === width && bitmap.height === 1 ? { x: 0, y: 0 } : at;
          if (bitmap.width < x + width || bitmap.height <= y) {
            bitmap.close();
            return null;
          }
          const canvas = new OffscreenCanvas(width, 1);
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(bitmap, x, y, width, 1, 0, 0, width, 1);
          bitmap.close();
          const stripe = ctx.getImageData(0, 0, width, 1).data;
          let number = 0;
          for (let bit = 0; bit < 16; bit++) {
            const at = 4 * Math.floor((width * (bit + 0.5)) / 16);
            const value = (stripe[at]! + stripe[at + 1]! + stripe[at + 2]!) / 3;
            if (value > 60 && value < 190) return null;
            if (value >= 190) number |= 1 << bit;
          }
          return number >= 120 && number < 4500 ? number : null;
        }),
      ),
    { images, at, width },
  );
}

/** Read just the stripe row so full-picture PNG encoding and decoding do not delay the measurement. */
async function pictureReader(page: Page) {
  const row = await stripeRow(page);
  return async () => {
    const png = await page.screenshot({
      clip: { ...row, height: 1 },
      scale: "css",
    });
    const [number = null] = await readStripes(
      page,
      [png.toString("base64")],
      { x: 0, y: 0 },
      row.width,
    );
    return number;
  };
}

/** Records the page's painted frames. The returned function waits for the first frame that
 * shows `number`, which can arrive after a screenshot already saw it, and returns its paint time. */
async function recordPictures(page: Page) {
  const row = await stripeRow(page);
  const cdp = await page.context().newCDPSession(page);
  const frames: { at: number; data: string }[] = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    if (metadata.timestamp)
      frames.push({ at: metadata.timestamp * 1000, data });
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 90 });
  return async (number: number) => {
    let read = 0;
    let at: number | undefined;
    await expect
      .poll(
        async () => {
          const fresh = frames.slice(read);
          read += fresh.length;
          const numbers = await readStripes(
            page,
            fresh.map(({ data }) => data),
            row,
            row.width,
          );
          at ??= fresh.find((_, index) => numbers[index] === number)?.at;
          return at;
        },
        { message: `a painted frame showing ${number}` },
      )
      .toBeDefined();
    await cdp.send("Page.stopScreencast");
    await cdp.detach();
    return at!;
  };
}

const burstIntervalMs = 120;
const burstKeys = {
  w: [
    {
      key: "ArrowRight",
      code: "ArrowRight",
      windowsVirtualKeyCode: 39,
      modifiers: 8,
    },
    { key: "w", code: "KeyW", windowsVirtualKeyCode: 87, modifiers: 0 },
  ],
  undo: [{ key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 }],
  redo: [{ key: "Z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 10 }],
} as const;

const razorKey = {
  key: "e",
  code: "KeyE",
  windowsVirtualKeyCode: 69,
  modifiers: 0,
} as const;

async function sendEditBurst(
  page: Page,
  cdp: CDPSession,
  phase: keyof typeof burstKeys,
  count: number,
) {
  const mark = `edit-burst-${phase}`;
  await page.evaluate(
    ({ mark, key }) => {
      window.addEventListener(
        "keydown",
        (event) => {
          if (event.isTrusted && event.key === key) performance.mark(mark);
        },
        { capture: true },
      );
    },
    { mark, key: burstKeys[phase].at(-1)!.key },
  );
  const start = Date.now() + 100;
  const sentAt = await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      // Arm every deadline on the runner before Chromium receives the first key.
      const due = start + index * burstIntervalMs;
      await delay(Math.max(0, due - Date.now()));
      const sent = Date.now();
      await Promise.all(
        burstKeys[phase].flatMap((key) => [
          cdp.send("Input.dispatchKeyEvent", { ...key, type: "rawKeyDown" }),
          cdp.send("Input.dispatchKeyEvent", { ...key, type: "keyUp" }),
        ]),
      );
      return sent;
    }),
  );
  const handledAt = await page.evaluate(
    (mark) =>
      performance
        .getEntriesByName(mark, "mark")
        .map(({ startTime }) => performance.timeOrigin + startTime),
    mark,
  );
  expect(handledAt, `trusted ${phase} keydowns`).toHaveLength(count);
  return {
    handledAt,
    dispatchSpanMs: sentAt.at(-1)! - sentAt[0]!,
    maxDispatchLatenessMs: Math.max(
      ...sentAt.map((at, index) => at - start - index * burstIntervalMs),
    ),
    maxKeydownDelayMs: Math.round(
      Math.max(...handledAt.map((at, index) => at - sentAt[index]!)),
    ),
  };
}

for (const pipeline of [false, true]) {
  test(
    `1,000 clips at 60 fps play, edit and keep history with GPU playback ${pipeline ? "on" : "off"}`,
    {
      tag: "@performance",
    },
    async ({ page, request }, info) => {
      test.setTimeout(180_000);
      const directory = info.outputPath("project");
      const shots = await makeScaleProject(directory, 1000, {
        cameraMedia: true,
      });
      const imported = await request.post("/api/cutroom/projects/import", {
        data: { path: directory, name: "1,000 clip performance check" },
      });
      expect(imported.ok(), await imported.text()).toBe(true);
      const project = ProjectSchema.parse(await imported.json());
      await page.addInitScript((on) => {
        if (window === window.top)
          localStorage.setItem("cutroom.footagePipeline", String(on));
      }, pipeline);
      await page.goto(`/#project/${project.id}`);
      const stage = page.locator(".edit-stage");
      await waitForTimelineBodies(page);
      const model = await readTimeline(request, project.id);
      expect(model.clips).toHaveLength(1000);
      if (pipeline) await expect(stage).toHaveAttribute("data-pipeline", "on");
      const at = shots[259]!.start + 12;
      await seek(page, at);
      const picture = await pictureReader(page);
      /** The numbered source frame the saved timeline puts at the playhead. */
      const savedPicture = async () => {
        const frame = await playhead(page);
        const { clips } = await readTimeline(request, project.id);
        const video = clips.find(
          (clip) =>
            clip.kind === "video" &&
            clip.start <= frame &&
            frame < clip.start + clip.duration,
        )!;
        return Math.round(video.mediaStart! * scaleFps) + frame - video.start;
      };
      await expect.poll(picture).toBe(shots[259]!.source + 12);
      await page.keyboard.press("Space");
      await expect.poll(() => playhead(page)).toBeGreaterThan(at + 8);
      const firstPicture = await picture();
      // Use the median so a clock correction at a sample boundary doesn't dominate.
      const reads = await page
        .getByRole("button", { name: /^Current time/ })
        .evaluate(async (clock) => {
          const reads = [{ text: clock.textContent!, at: performance.now() }];
          while (reads.length < 6) {
            await new Promise((resolve) => setTimeout(resolve, 1250));
            reads.push({ text: clock.textContent!, at: performance.now() });
          }
          return reads;
        });
      const playbackRates = reads
        .slice(1)
        .map(
          ({ text, at }, index) =>
            ((timecodeFrame(text) - timecodeFrame(reads[index]!.text)) * 1000) /
            (at - reads[index]!.at),
        );
      const playbackFramesPerSecond = playbackRates.toSorted(
        (a, b) => a - b,
      )[2]!;
      expect(
        playbackFramesPerSecond,
        "median playback rate, fps",
      ).toBeGreaterThan(48);
      expect(playbackFramesPerSecond, "median playback rate, fps").toBeLessThan(
        70,
      );
      // Losing half a second of a window is a stall, not noise at a window's edges.
      expect(
        Math.min(...playbackRates),
        "slowest playback window, fps",
      ).toBeGreaterThan(36);
      const lastPicture = await picture();
      expect(firstPicture).not.toBeNull();
      expect(lastPicture).not.toBeNull();
      expect(lastPicture).not.toBe(firstPicture);
      await page.keyboard.press("k");
      const live = stage.locator("iframe[data-live]");
      const loaded = await live
        .contentFrame()
        .locator("video, audio")
        .evaluateAll((media) => {
          const readyState = Object.getOwnPropertyDescriptor(
            HTMLMediaElement.prototype,
            "readyState",
          )!.get!;
          return media.filter((element) => readyState.call(element) > 0).length;
        });
      expect(loaded).toBeLessThanOrEqual(16);

      const offset = 24;
      // Native playback can fall back to reloading and decoding the edited document.
      const rippleBudgetMs = pipeline ? 2500 : 8000;
      const ripple = async (shot: number) => {
        const frame = shots[shot]!.start + offset;
        await seek(page, frame);
        await expect.poll(picture).toBe(shots[shot]!.source + offset);
        const id = `shot-${shot}`;
        const clip = model.clips.find((clip) => clip.id === id)!;
        const { x, y } = await timelinePick(page, clip);
        await page.mouse.click(x, y);
        await expect(page.locator(`[data-clip-outline="${id}"]`)).toHaveCount(
          1,
        );
        const expected = shots[shot + 1]!.source + offset;
        // A poll's screenshot can take longer than the paint it waits for, so time the frame itself.
        const painted = await recordPictures(page);
        const started = Date.now();
        await page.keyboard.press("Delete");
        await expect
          .poll(picture, {
            timeout: Math.max(6000, rippleBudgetMs),
            intervals: [50, 100, 150],
          })
          .toBe(expected);
        const elapsed = Math.round((await painted(expected)) - started);
        expect(
          elapsed,
          `Ripple at shot ${shot} reached the expected picture`,
        ).toBeLessThan(rippleBudgetMs);
        return elapsed;
      };
      const rippleSamples = async (shot: number) => {
        const times: number[] = [];
        const count = pipeline ? 3 : 1;
        for (let run = 0; run < count; run++) {
          times.push(await ripple(shot));
          if (run === count - 1) break;
          await page.keyboard.press("Control+z");
          await expect.poll(picture).toBe(shots[shot]!.source + offset);
        }
        return times;
      };
      const lateShot = 400;
      const lateRipples = await rippleSamples(lateShot);
      for (const [key, source] of [
        ["Control+z", shots[lateShot]!.source],
        ["Control+Shift+z", shots[lateShot + 1]!.source],
        ["Control+z", shots[lateShot]!.source],
      ] as const) {
        await page.keyboard.press(key);
        await expect.poll(picture).toBe(source + offset);
      }

      const shot = 8;
      const earlyRipples = await rippleSamples(shot);
      console.log(JSON.stringify({ pipeline, earlyRipples, lateRipples }));
      if (pipeline) {
        for (const [location, times] of [
          ["early", earlyRipples],
          ["late", lateRipples],
        ] as const) {
          expect(
            times.toSorted((a, b) => a - b)[1]!,
            `${location} ripple median, ms`,
          ).toBeLessThan(900);
        }
        const pooled = [...earlyRipples, ...lateRipples].sort((a, b) => a - b);
        const p80 = pooled[Math.ceil(pooled.length * 0.8) - 1]!;
        expect(p80, "pooled ripple p80, ms").toBeLessThan(1300);
      }

      const api = `/api/cutroom/projects/${project.id}`;
      const historySize = async () => {
        const response = await request.get(`${api}/history?limit=100`);
        const { entries } = z
          .object({
            entries: z.array(
              z.object({ undone: z.boolean(), undoes: z.string().optional() }),
            ),
          })
          .parse(await response.json());
        return entries.filter((entry) => !entry.undone && !entry.undoes).length;
      };
      const baseline = 1;
      const trims = 10;
      await expect.poll(historySize).toBe(baseline);
      const index = join(directory, "index.html");
      const before = await readFile(index);
      let trimmedHtml = before;
      const trimmedDurations = async () => {
        const response = await request.get(`${api}/timeline?clipEdits=false`);
        const { clips } = TimelineViewSchema.parse(
          await response.json(),
        ).timeline;
        const duration = new Map(clips.map((clip) => [clip.id, clip.duration]));
        return Array.from({ length: trims }, (_, index) =>
          duration.get(`shot-${shot + 1 + index}`),
        );
      };
      const originalDurations = await trimmedDurations();
      const trimmed = [
        offset + scaleFps,
        ...Array<number>(trims - 1).fill(scaleFps),
      ];
      const undo = () => expect.poll(() => readRow(page, "Project", /^Undo/));
      const redo = () => expect.poll(() => readRow(page, "Project", /^Redo/));
      await undo().toMatchObject({ enabled: true });
      await redo().toMatchObject({ enabled: false });

      // After each W, the next one-second step lands in the following shot.
      const finalFrame = shots[shot]!.start + offset + trims * scaleFps;
      const restoredFrame = finalFrame + shots[shot]!.end - shots[shot]!.start;
      const restoredShot = shots.find(
        ({ start, end }) => start <= restoredFrame && restoredFrame < end,
      )!;
      const restoredPicture =
        restoredShot.source + restoredFrame - restoredShot.start;
      const trimmedPicture = shots[shot + 1 + trims]!.source;
      const cdp = await page.context().newCDPSession(page);
      // A selected clip is drawn as an element, so its start shows when the timeline does. One
      // past the trimmed shots moves by each trim's ripple, and so by each Undo and Redo.
      const watched = `shot-${shot + trims + 3}`;
      const savedStart = async () =>
        (await readTimeline(request, project.id)).clips.find(
          ({ id }) => id === watched,
        )!.start;
      const untrimmedStart = await savedStart();
      const ripples = originalDurations.map(
        (duration, index) => duration! - trimmed[index]!,
      );
      const slowStep = async (route: Route) => {
        await delay(300);
        await route.continue();
      };
      for (const phase of ["w", "undo", "redo"] as const) {
        await test.step(`${trims} ${phase} presses, ${burstIntervalMs} ms apart`, async () => {
          const endpoint = `${api}/${phase === "w" ? "commands" : `history/${phase}`}`;
          const writes: Request[] = [];
          const reads = { timeline: 0, history: 0 };
          const readSent = (request: Request) => {
            if (request.method() !== "GET") return;
            const path = new URL(request.url()).pathname;
            if (path === `${api}/timeline`) reads.timeline++;
            if (path === `${api}/history`) reads.history++;
          };
          const writeFinished = (request: Request) => {
            if (
              request.method() === "POST" &&
              new URL(request.url()).pathname === endpoint
            )
              writes.push(request);
          };
          page.on("request", readSent);
          page.on("requestfinished", writeFinished);
          try {
            if (phase === "undo") {
              const trimmedStart = await savedStart();
              expect(untrimmedStart - trimmedStart, "W ripples").toBe(
                ripples.reduce((sum, ripple) => sum + ripple, 0),
              );
              const clip = (await readTimeline(request, project.id)).clips.find(
                ({ id }) => id === watched,
              )!;
              const { x, y } = await timelinePick(page, clip);
              await page.mouse.click(x, y);
              await expect(
                page.locator(`.tl-lanes [data-clip="${watched}"]`),
              ).toHaveCount(1);
            }
            if (phase !== "w")
              await page.evaluate(
                ({ id, span }) => {
                  const starts: { at: number; start: number }[] = [];
                  const read = () => {
                    const clip = document.querySelector<HTMLElement>(
                      `.tl-lanes [data-clip="${CSS.escape(id)}"]`,
                    );
                    const start = Math.round(
                      (parseFloat(clip?.style.left ?? "") / 100) * span,
                    );
                    if (starts.at(-1)?.start !== start)
                      starts.push({
                        at: performance.timeOrigin + performance.now(),
                        start,
                      });
                  };
                  read();
                  new MutationObserver(read).observe(
                    document.querySelector(".tl-lanes")!,
                    {
                      subtree: true,
                      childList: true,
                      attributes: true,
                      attributeFilter: ["style"],
                    },
                  );
                  Object.assign(window, { watchedStarts: starts });
                },
                { id: watched, span: SPAN },
              );
            // Hold each response so key presses can queue up behind it.
            if (phase !== "w") await page.route(`**${endpoint}`, slowStep);
            const { handledAt, ...input } = await sendEditBurst(
              page,
              cdp,
              phase,
              trims,
            );
            await expect
              .poll(() => writes.length, {
                message: `completed ${phase} requests`,
                timeout: 18_000,
              })
              .toBe(trims);
            const statuses = await Promise.all(
              writes.map(async (write) => (await write.response())?.status()),
            );
            expect(statuses, `${phase} response statuses`).toEqual(
              Array(trims).fill(200),
            );
            const lastResponse = Math.max(
              ...writes.map((write) => {
                const timing = write.timing();
                return timing.startTime + timing.responseEnd;
              }),
            );
            const isUndo = phase === "undo";
            expect(await historySize()).toBe(baseline + (isUndo ? 0 : trims));
            expect(await trimmedDurations()).toEqual(
              isUndo ? originalDurations : trimmed,
            );
            const html = await readFile(index);
            if (phase === "w") {
              expect(html.equals(before)).toBe(false);
              trimmedHtml = html;
            } else {
              expect(
                html.equals(isUndo ? before : trimmedHtml),
                `${phase} restored exact composition bytes`,
              ).toBe(true);
            }
            await undo().toMatchObject({ enabled: true });
            await redo().toMatchObject({ enabled: isUndo });
            await expect.poll(() => playhead(page)).toBe(finalFrame);
            const expectedPicture = isUndo ? restoredPicture : trimmedPicture;
            await expect.poll(picture).toBe(expectedPicture);
            // The server and browser debounce file events before a follow-up read.
            await delay(500);
            let keyToTimelineMs: number[] = [];
            if (phase !== "w") {
              const starts = z
                .array(z.object({ at: z.number(), start: z.number() }))
                .parse(
                  await page.evaluate(() =>
                    Reflect.get(window, "watchedStarts"),
                  ),
                );
              keyToTimelineMs = handledAt.map((at, index) => {
                const steps = index + 1;
                const shown =
                  phase === "undo"
                    ? untrimmedStart -
                      ripples
                        .slice(0, trims - steps)
                        .reduce((sum, ripple) => sum + ripple, 0)
                    : untrimmedStart -
                      ripples
                        .slice(0, steps)
                        .reduce((sum, ripple) => sum + ripple, 0);
                const seen = starts.find(({ start }) =>
                  phase === "undo" ? start >= shown : start <= shown,
                );
                return seen ? Math.round(Math.max(0, seen.at - at)) : -1;
              });
            }
            console.log(
              JSON.stringify({
                pipeline,
                phase,
                ...input,
                writes: writes.length,
                firstKeyToLastResponseMs: Math.round(
                  lastResponse - handledAt[0]!,
                ),
                lastKeyToLastResponseMs: Math.round(
                  lastResponse - handledAt.at(-1)!,
                ),
                reads,
                keyToTimelineMs,
                frame: finalFrame,
                picture: expectedPicture,
              }),
            );
            expect(
              writes,
              `one completed ${phase} request per key`,
            ).toHaveLength(trims);
            expect(
              input.maxDispatchLatenessMs,
              `runner missed a ${phase} input interval`,
            ).toBeLessThan(burstIntervalMs);
            if (phase !== "w") {
              // Each press shows its step at once, not when the presses before it are answered.
              expect(keyToTimelineMs, `${phase} keys shown`).not.toContain(-1);
              expect(
                Math.max(...keyToTimelineMs),
                `slowest ${phase} key to timeline, ms`,
              ).toBeLessThan(400);
              // A replay already returns the timeline and history. File events
              // can still trigger a coalesced refresh during a burst.
              for (const [path, count] of Object.entries(reads))
                expect(
                  count,
                  `${phase} follow-up GET /${path}`,
                ).toBeLessThanOrEqual(5);
            }
          } finally {
            await page.unroute(`**${endpoint}`, slowStep);
            page.off("request", readSent);
            page.off("requestfinished", writeFinished);
          }
        });
      }
      await test.step("E then Ctrl+Z 250 ms later, 15 times", async () => {
        const razors = 15;
        await seek(page, shots[200]!.start + 10);
        const html = await readFile(index);
        const clips = (await readTimeline(request, project.id)).clips.length;
        const statuses = { commands: [] as number[], undo: [] as number[] };
        const answered = async (response: Response) => {
          const path = new URL(response.url()).pathname;
          if (response.request().method() !== "POST") return;
          if (path === `${api}/commands`)
            statuses.commands.push(response.status());
          if (path === `${api}/history/undo`)
            statuses.undo.push(response.status());
        };
        page.on("response", answered);
        // Keep the save pending through Undo and the next razor.
        const slowSave = async (route: Route) => {
          await delay(700);
          await route.continue();
        };
        await page.route(`**${api}/commands`, slowSave);
        try {
          // An owner who razors in the wrong place takes it back a quarter second later, while
          // the razor is still saving, then moves on.
          const press = (
            key:
              | (typeof burstKeys)[keyof typeof burstKeys][number]
              | typeof razorKey,
          ) =>
            Promise.all([
              cdp.send("Input.dispatchKeyEvent", {
                ...key,
                type: "rawKeyDown",
              }),
              cdp.send("Input.dispatchKeyEvent", { ...key, type: "keyUp" }),
            ]);
          for (let razor = 0; razor < razors; razor++) {
            await press(burstKeys.w[0]);
            await delay(150);
            await press(razorKey);
            await delay(250);
            await press(burstKeys.undo[0]);
            await delay(400);
          }
          await expect
            .poll(() => statuses.undo.length, { timeout: 30_000 })
            .toBe(razors);
          expect(statuses.commands, "razor statuses").toEqual(
            Array(razors).fill(200),
          );
          expect(statuses.undo, "undo statuses").toEqual(
            Array(razors).fill(200),
          );
          expect((await readTimeline(request, project.id)).clips).toHaveLength(
            clips,
          );
          expect(
            (await readFile(index)).equals(html),
            "every razor was taken back",
          ).toBe(true);
          await expect.poll(picture).toBe(await savedPicture());
        } finally {
          console.log(JSON.stringify({ pipeline, razorThenUndo: statuses }));
          page.off("response", answered);
          await page.unroute(`**${api}/commands`, slowSave);
        }
      });
      await cdp.detach();
      const ruler = (await page.locator(".tl-ruler").boundingBox())!;
      const scroller = (await page.locator(".tl-scroll").boundingBox())!;
      const left = Math.max(ruler.x, scroller.x);
      const right = Math.min(
        ruler.x + ruler.width,
        scroller.x + scroller.width,
      );
      const y = ruler.y + ruler.height / 2;
      await page.mouse.move(left + (right - left) * 0.7, y);
      await page.mouse.down();
      await page.mouse.move(left + (right - left) * 0.73, y, { steps: 8 });
      await page.mouse.up();
      await expect.poll(picture).toBe(await savedPicture());
      console.log(
        JSON.stringify({
          pipeline,
          loaded,
          playbackFramesPerSecond,
          playbackRates,
        }),
      );
    },
  );
}

test(
  "Play from a frame deep in its GOP paints the next frame as the clock starts, on a busy machine",
  { tag: "@performance" },
  async ({ page, request }, info) => {
    test.setTimeout(180_000);
    const directory = info.outputPath("project");
    const shots = await makeScaleProject(directory, 100, { cameraMedia: true });
    const imported = await request.post("/api/cutroom/projects/import", {
      data: { path: directory, name: "Playback start" },
    });
    expect(imported.ok(), await imported.text()).toBe(true);
    const project = ProjectSchema.parse(await imported.json());
    await page.addInitScript(() => {
      if (window === window.top)
        localStorage.setItem("cutroom.footagePipeline", "true");
    });
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator("[data-clip]")).toHaveCount(100);
    await expect(page.locator(".edit-stage")).toHaveAttribute(
      "data-pipeline",
      "on",
    );
    const picture = await pictureReader(page);
    const cdp = await page.context().newCDPSession(page);
    const lags: number[] = [];
    for (let run = 0; run < 3; run++) {
      const shot = shots[Math.floor(shots.length * (0.26 + 0.13 * run))]!;
      // The camera files have a keyframe every 120 frames. Park 100 frames past one, so
      // starting from a cold decoder means decoding that whole stretch again.
      const at =
        shot.start + ((100 - ((shot.source + 12) % 120) + 120) % 120) + 12;
      await seek(page, at);
      await expect.poll(picture).not.toBeNull();
      await page.waitForTimeout(1500);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await page.evaluate((at) => {
        const start = { clock: 0, paint: 0 };
        (window as unknown as { playbackStart: typeof start }).playbackStart =
          start;
        const clock = document.querySelector(".edit-now-frames")!;
        new MutationObserver((_, observer) => {
          start.clock = performance.now();
          observer.disconnect();
        }).observe(clock, {
          childList: true,
          characterData: true,
          subtree: true,
        });
        const canvas = document.querySelector<HTMLElement>(
          "canvas.edit-pipeline",
        )!;
        new MutationObserver((_, observer) => {
          if (Number(canvas.dataset.frame) <= at) return;
          start.paint = performance.now();
          observer.disconnect();
        }).observe(canvas, {
          attributes: true,
          attributeFilter: ["data-frame"],
        });
      }, at);
      await page.keyboard.press("Space");
      const started = () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                playbackStart: { clock: number; paint: number };
              }
            ).playbackStart,
        );
      await expect
        .poll(
          async () => {
            const { clock, paint } = await started();
            return clock > 0 && paint > 0;
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      const { clock, paint } = await started();
      await page.keyboard.press("k");
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      lags.push(paint - clock);
    }
    lags.sort((a, b) => a - b);
    console.log(JSON.stringify({ playbackStartLagMs: lags }));
    // Starting again from the keyframe took 1.5 to 2.7 s at this throttle; frames decoded
    // while parked paint within a few milliseconds of the clock.
    expect(
      lags[1],
      "median wait for the first played frame after the clock starts, ms",
    ).toBeLessThan(200);
  },
);

test(
  "Undo right after an agent's edit updates the timeline before saving at 1,000 clips",
  { tag: "@performance" },
  async ({ page, request, baseURL }, info) => {
    test.setTimeout(180_000);
    const directory = info.outputPath("project");
    const shots = await makeScaleProject(directory, 1000, {
      cameraMedia: true,
    });
    const imported = await request.post("/api/cutroom/projects/import", {
      data: { path: directory, name: "Undo after an agent" },
    });
    expect(imported.ok(), await imported.text()).toBe(true);
    const project = ProjectSchema.parse(await imported.json());
    const agent = new Client({ name: "Codex", version: "1" });
    await agent.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    try {
      await page.goto(`/#project/${project.id}`);
      await waitForTimelineBodies(page);
      const model = await readTimeline(request, project.id);
      expect(model.clips).toHaveLength(1000);
      const shot = 300;
      const clip = model.clips.find(({ id }) => id === `shot-${shot}`)!;
      const offset = 24;
      await seek(page, shots[shot]!.start + offset);
      const picture = await pictureReader(page);
      await expect.poll(picture).toBe(shots[shot]!.source + offset);
      const undoMs: number[] = [];
      for (const title of ["title-1", "title-2", "title-3"]) {
        const { x, y } = await timelinePick(page, clip);
        await page.mouse.click(x, y);
        await expect(
          page.locator(`[data-clip-outline="${clip.id}"]`),
        ).toHaveCount(1);
        await page.keyboard.press("Delete");
        await expect.poll(picture).toBe(shots[shot + 1]!.source + offset);
        const saved = async () =>
          TimelineViewSchema.parse(
            await (
              await request.get(`/api/cutroom/projects/${project.id}/timeline`)
            ).json(),
          );
        await expect
          .poll(async () =>
            (await saved()).timeline.clips.some(
              ({ id }) => id === `shot-${shot}`,
            ),
          )
          .toBe(false);
        const { revision } = await saved();
        // The agent retitles a chapter ahead of the cut while the editor is open.
        const edited = await agent.callTool({
          name: "timeline_edit",
          arguments: {
            projectId: project.id,
            expectedRevision: revision,
            commands: [{ type: "setClip", clipId: title, text: "Agent" }],
          },
        });
        expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
        if (title === "title-1") await openAgentEdits(page);
        await expect(
          page.locator(`[data-agent-span~="${title}"]`).first(),
        ).toBeAttached();
        await page.waitForTimeout(300);
        // Listen before pressing: an evaluate still in flight can miss the key.
        await page.evaluate((id) => {
          const undo: { pressed?: number; committed?: number } = {};
          Object.assign(window, { undo });
          const press = () => (undo.pressed = performance.now());
          addEventListener("keydown", press, { capture: true, once: true });
          const frame = () => {
            const mounted = document.querySelector(
              `[data-clip="${id}"], [data-clip-description="${id}"]`,
            );
            if (undo.pressed && mounted) undo.committed = performance.now();
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        }, `shot-${shot}`);
        const answers = () =>
          page.evaluate(() =>
            performance
              .getEntriesByType("resource")
              .filter(({ name }) => name.includes("/history/undo"))
              .map((entry) => (entry as PerformanceResourceTiming).responseEnd),
          );
        // The browser keeps 250 resource timings; start each press with room for its answer.
        await page.evaluate(() => performance.clearResourceTimings());
        await page.keyboard.press("Control+z");
        const seen = async () =>
          UndoProbeSchema.parse(
            await page.evaluate(() => Reflect.get(window, "undo")),
          );
        await expect
          .poll(async () => (await seen()).committed, { timeout: 5000 })
          .toBeDefined()
          .catch(async (error: unknown) => {
            const status = await page.getByRole("status").allTextContents();
            throw new Error(
              `Undo after ${title} did not commit shot-${shot} in 5 s. Page saw ${JSON.stringify(await seen())}, status ${JSON.stringify(status)}.`,
              { cause: error },
            );
          });
        const { pressed, committed } = await seen();
        undoMs.push(committed! - pressed!);
        // The timeline model commits before the engine answers.
        // The numbered viewer pixels below separately check the restored picture.
        await expect.poll(async () => (await answers()).length).toBe(1);
        const [answered] = await answers();
        expect(
          committed,
          `Undo after ${title} waited for the engine`,
        ).toBeLessThan(answered);
        await expect.poll(picture).toBe(shots[shot]!.source + offset);
        await expect(
          page.locator(`[data-agent-span~="${title}"]`).first(),
        ).toBeAttached();
      }
      console.log(JSON.stringify({ undoAfterAgentCommitMs: undoMs }));
      expect(undoMs.toSorted((a, b) => a - b)[1]!).toBeLessThan(400);
    } finally {
      await agent.close();
    }
  },
);

test(
  "An agent's ripple during playback keeps the playhead moving at 1,000 clips",
  { tag: "@performance" },
  async ({ page, request, baseURL }, info) => {
    test.setTimeout(180_000);
    const directory = info.outputPath("project");
    const shots = await makeScaleProject(directory, 1000, {
      cameraMedia: true,
    });
    const imported = await request.post("/api/cutroom/projects/import", {
      data: { path: directory, name: "Agent edit during playback" },
    });
    expect(imported.ok(), await imported.text()).toBe(true);
    const project = ProjectSchema.parse(await imported.json());
    await page.addInitScript(() => {
      if (window === window.top)
        localStorage.setItem("cutroom.footagePipeline", "true");
    });
    const agent = new Client({ name: "Codex", version: "1" });
    await agent.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    try {
      await page.goto(`/#project/${project.id}`);
      await waitForTimelineBodies(page);
      await expect(page.locator(".edit-stage")).toHaveAttribute(
        "data-pipeline",
        "on",
      );
      const picture = await pictureReader(page);
      const freezes: number[] = [];
      // Later shots first, so each ripple leaves the next shot in place.
      for (const shot of [400, 300, 200]) {
        const at = shots[shot]!.start + 10;
        await seek(page, at);
        await expect.poll(picture).toBe(shots[shot]!.source + 10);
        await page.evaluate(() => {
          const clock = document.querySelector("button.edit-now")!;
          const samples: [number, string][] = [];
          Object.assign(window, { clockSamples: samples });
          const read = () => {
            samples.push([performance.now(), clock.textContent!]);
            requestAnimationFrame(read);
          };
          requestAnimationFrame(read);
        });
        await page.keyboard.press("Space");
        await expect.poll(() => playhead(page)).toBeGreaterThan(at + 20);
        // Ripple the agent's cut about four seconds ahead of the playhead.
        const { timeline, revision } = TimelineViewSchema.parse(
          await (
            await request.get(`/api/cutroom/projects/${project.id}/timeline`)
          ).json(),
        );
        const frame = await playhead(page);
        const cut = timeline.clips
          .filter(({ track }) => track === 0)
          .find(({ start }) => start > frame + 4 * scaleFps)!;
        const edited = await agent.callTool({
          name: "timeline_edit",
          arguments: {
            projectId: project.id,
            expectedRevision: revision,
            commands: [
              {
                type: "removeRange",
                from: cut.start,
                to: cut.start + cut.duration,
                ripple: true,
              },
            ],
          },
        });
        expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
        const replied = await page.evaluate(() => performance.now());
        // The replacement document loads within about two seconds of the reply.
        const removed = Math.round(cut.mediaStart! * scaleFps);
        const shown: number[] = [];
        const until = Date.now() + 3500;
        while (Date.now() < until) {
          const number = await picture();
          if (number !== null) shown.push(number);
        }
        const samples = await page.evaluate(() => {
          const samples = Reflect.get(window, "clockSamples") as [
            number,
            string,
          ][];
          const copy = samples.slice();
          samples.length = 0;
          return copy;
        });
        await page.keyboard.press("k");
        // Each time the clock showed, up to the next one or the last sample. A hold that began
        // before the reply counts too, as does one that never ends.
        const shownAt = samples.filter(
          ([, time], index) => time !== samples[index - 1]?.[1],
        );
        const freeze = Math.max(
          ...shownAt
            .map(
              ([start], index) =>
                [start, (shownAt[index + 1] ?? samples.at(-1)!)[0]] as const,
            )
            .filter(([, end]) => end >= replied)
            .map(([start, end]) => end - start),
        );
        freezes.push(Math.round(freeze));
        expect(
          shown.filter(
            (number) => number >= removed && number < removed + cut.duration,
          ),
          "pictures of the clip the agent cut",
        ).toEqual([]);
      }
      console.log(JSON.stringify({ agentEditPlaybackFreezesMs: freezes }));
      // A replacement document can contend for CPU on a software renderer.
      expect(
        Math.min(...freezes),
        "shortest playhead freeze of three agent edits, ms",
      ).toBeLessThan(450);
      expect(Math.max(...freezes), "longest playhead freeze, ms").toBeLessThan(
        1500,
      );
    } finally {
      await agent.close();
    }
  },
);

test(
  "Alt+Shift+T draws the title in the open preview at 1,000 clips",
  { tag: "@performance" },
  async ({ page, request }, info) => {
    test.setTimeout(180_000);
    const directory = info.outputPath("project");
    const shots = await makeScaleProject(directory, 1000, {
      cameraMedia: true,
    });
    const imported = await request.post("/api/cutroom/projects/import", {
      data: { path: directory, name: "Titles at 1,000 clips" },
    });
    expect(imported.ok(), await imported.text()).toBe(true);
    const project = ProjectSchema.parse(await imported.json());
    await page.addInitScript(() => {
      if (window === window.top)
        localStorage.setItem("cutroom.footagePipeline", "true");
    });
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    const picture = await pictureReader(page);
    // The new title's words, lower left over the paused frame.
    const viewer = (await page.locator(".edit-picture").boundingBox())!;
    const corner = {
      x: Math.ceil(viewer.x + viewer.width * 0.03),
      y: Math.ceil(viewer.y + viewer.height * 0.59),
      width: Math.floor(viewer.width * 0.3),
      height: Math.floor(viewer.height * 0.18),
    };
    const live = page.locator(".edit-stage iframe[data-live]");
    const titleClips = live.contentFrame().locator('[data-cutroom-title="1"]');
    const titles: { ms: number; inPlace: boolean }[] = [];
    for (const shot of [130, 250, 370]) {
      const at = shots[shot]!.start + 20;
      await seek(page, at);
      await expect.poll(picture).toBe(shots[shot]!.source + 20);
      const before = await page.screenshot({ clip: corner });
      const document = await live.getAttribute("src");
      const added = titleClips.nth(await titleClips.count());
      const pressed = Date.now();
      await page.keyboard.press("Alt+Shift+T");
      await expect
        .poll(
          async () =>
            (await added.isVisible()) &&
            !(await page.screenshot({ clip: corner })).equals(before),
          { timeout: 15_000, intervals: [50] },
        )
        .toBe(true);
      titles.push({
        ms: Date.now() - pressed,
        inPlace: (await live.getAttribute("src")) === document,
      });
      await expect(added).toHaveText("Title");
      await page.keyboard.press("Escape");
    }
    console.log(JSON.stringify({ titles }));
    expect(
      titles.filter((title) => title.inPlace).length,
      "titles drawn in the open document",
    ).toBe(titles.length);
    expect(
      Math.max(...titles.map((title) => title.ms)),
      "slowest title drawn in place, key to picture, ms",
    ).toBeLessThan(6000);
  },
);
