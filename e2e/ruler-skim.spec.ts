import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Request } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { makeScaleProject } from "../scripts/scale-performance-project";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { filmstripSettle, watchFilmstrip } from "./filmstrip-performance";
import { expect, openAgentEdits, test } from "./fixtures";
import { waitForTimelineBodies } from "./timeline-picks";
import { installWorkCounters, settle } from "./work-counts";

test("ruler skim waits 120ms, borrows cached tiles, clamps the card, and hides on key or press", async ({
  page,
  request,
  baseURL,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Ruler skim", width: 1920, height: 1080, duration: 90 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=30:duration=8",
    "-threads",
    "1",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    join(project.path, "clip.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body>
    <main data-composition-id="main" data-width="1920" data-height="1080" data-duration="90" data-fps="30">
      <video id="picture" src="clip.mp4" muted data-start="0" data-duration="30" data-track-index="0"></video>
      <div id="outro" class="clip" data-start="30" data-duration="30" data-track-index="1">Outro</div>
      <div id="credits" class="clip" data-start="60" data-duration="30" data-track-index="1">Credits</div>
    </main></body></html>`,
  );
  const endpoint = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${endpoint}/timeline`)).json(),
    );
  const longOpening =
    "Opening sequence with a very long chapter title that tests edge clamping";
  const longAgent =
    "Agent pass with an extra long description that must stay inside the viewport";
  const longOutro =
    "Outro credits sequence with a very long chapter title near the right edge";
  const marks = await request.post(`${endpoint}/commands`, {
    data: {
      expectedRevision: (await read()).revision,
      commands: [
        { type: "setMarker", frame: 0, name: longOpening },
        { type: "setMarker", frame: 1200, name: "First pass" },
        { type: "setMarker", frame: 1800, name: longOutro },
      ],
    },
  });
  expect(marks.ok(), await marks.text()).toBe(true);

  const client = new Client({ name: "ruler-skim-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: baseURL! } },
    }),
  );
  try {
    const edited = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: project.id,
        expectedRevision: (await read()).revision,
        label: longAgent,
        commands: [{ type: "setClip", clipId: "credits", text: "Agent pass" }],
      },
    });
    expect(edited.isError, JSON.stringify(edited.content)).not.toBe(true);
  } finally {
    await client.close();
  }

  await watchFilmstrip(page, false);
  await page.addInitScript(() => {
    if (self !== top) return;
    const probe = { decodes: 0 };
    Object.assign(window, { skimPreviewProbe: probe });
    window.createImageBitmap = new Proxy(window.createImageBitmap, {
      apply(target, self, args) {
        probe.decodes++;
        return Reflect.apply(target, self, args);
      },
    });
  });
  const view = await read();
  const labels = page.waitForResponse(
    (response) => response.url().endsWith("/review/changes") && response.ok(),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await labels;
  await openAgentEdits(page);
  await filmstripSettle(page, view.timeline.clips);

  const ruler = page.locator(".tl-ruler");
  const card = page.locator(".tl-skim-preview");
  const canvas = card.locator("canvas");
  const rulerLine = page.locator(".tl-skim-ruler-line");
  const laneLine = page.locator(".tl-skim-lane-line");
  const clock = page.getByRole("button", { name: /^Current time/ });
  const parked = await clock.textContent();
  const rulerBox = (await ruler.boundingBox())!;
  const scrollBox = (await page.locator(".tl-scroll").boundingBox())!;
  const y = rulerBox.y + rulerBox.height / 2;

  const requests: string[] = [];
  page.on("request", (req) => {
    if (/\/media\//.test(req.url()) || req.url().endsWith("/review/changes"))
      requests.push(req.url());
  });
  const decodes = () =>
    page.evaluate(() => {
      const { skimPreviewProbe } = window as Window & {
        skimPreviewProbe?: { decodes: number };
      };
      if (!skimPreviewProbe) throw new Error("Missing skim preview probe");
      return skimPreviewProbe.decodes;
    });
  const beforeDecodes = await decodes();

  await test.step("crossing the ruler briefly does not flash the skim", async () => {
    await page.mouse.move(rulerBox.x + 80, y);
    await page.waitForTimeout(60);
    await expect(card).not.toHaveAttribute("data-visible", "");
    await page.mouse.move(rulerBox.x + 80, rulerBox.y - 30);
    await page.waitForTimeout(100);
    await expect(card).not.toHaveAttribute("data-visible", "");
  });

  await test.step("resting 120ms shows 128x72 cached frame 6px above ruler, guide lines, and chapter", async () => {
    await page.mouse.move(rulerBox.x + 2, y);
    await expect(card).toHaveAttribute("data-visible", "");
    await expect(rulerLine).toHaveAttribute("data-visible", "");
    await expect(laneLine).toHaveAttribute("data-visible", "");
    await expect(canvas).toBeVisible();
    await expect(canvas).toHaveCSS("width", "128px");
    await expect(canvas).toHaveCSS("height", "72px");
    await expect(card.locator(".frame-preview-label")).toHaveText(longOpening);
    const innerBox = (await card.locator(".frame-preview-card").boundingBox())!;
    expect(innerBox.x).toBeCloseTo(rulerBox.x + 12, 0);
    expect(rulerBox.y - (innerBox.y + innerBox.height)).toBeCloseTo(6, 1);
  });

  await test.step("hovering an agent span names it and hides canvas when no video tile exists", async () => {
    const spanBox = (await page.locator(".tl-agent-span").boundingBox())!;
    await page.mouse.move(spanBox.x + spanBox.width / 2, y);
    await expect(card.locator(".frame-preview-label")).toHaveText(longAgent);
    await expect(card.locator(".frame-preview-label")).toHaveAttribute(
      "data-agent",
      "",
    );
    await expect(canvas).toBeHidden();
  });

  await test.step("short chapter caption expands beyond the 128px thumbnail instead of truncating", async () => {
    const markerBox = (await page
      .locator(".tl-marker", { hasText: "First pass" })
      .boundingBox())!;
    await page.mouse.move(markerBox.x + 20, y);
    const label = card.locator(".frame-preview-label");
    await expect(label).toHaveText("First pass");
    const metrics = await card
      .locator(".frame-preview-caption")
      .evaluate((caption) => {
        const labelEl = caption.querySelector<HTMLElement>(
          ".frame-preview-label",
        )!;
        return {
          captionWidth: caption.getBoundingClientRect().width,
          labelScrollWidth: labelEl.scrollWidth,
          labelClientWidth: labelEl.clientWidth,
        };
      });
    expect(metrics.captionWidth).toBeGreaterThan(128);
    expect(metrics.labelScrollWidth).toBeLessThanOrEqual(
      metrics.labelClientWidth,
    );
  });

  await test.step("long chapter and agent captions stay inside both edges, even before the 128px thumbnail clamps", async () => {
    const moveAndSettle = async (
      targetX: number,
      targetY: number,
      rulerLeft: number,
      expectedClamp: "left" | "right" | "none",
      expectedLabel: string,
    ) => {
      await page.mouse.move(targetX, targetY);
      await expect(card).toHaveAttribute("data-visible", "");
      await expect(card).toHaveAttribute("data-clamp", expectedClamp);
      await expect(card.locator(".frame-preview-label")).toHaveText(
        expectedLabel,
      );
      if (expectedClamp === "none") {
        const expectedLineX = Math.round(targetX - rulerLeft);
        await expect
          .poll(async () => {
            const transform = await rulerLine.evaluate(
              (el) => el.style.transform,
            );
            const match = /translate3d\(([-\d.]+)px/.exec(transform);
            return match
              ? Math.abs(Number(match[1]) - expectedLineX)
              : Infinity;
          })
          .toBeLessThanOrEqual(2);
      }
    };
    const assertInside = async (minLeft: number, maxRight: number) => {
      const innerBox = (await card
        .locator(".frame-preview-card")
        .boundingBox())!;
      const captionBox = (await card
        .locator(".frame-preview-caption")
        .boundingBox())!;
      expect(innerBox.x).toBeGreaterThanOrEqual(minLeft - 1);
      expect(innerBox.x + innerBox.width).toBeLessThanOrEqual(maxRight + 1);
      expect(captionBox.x).toBeGreaterThanOrEqual(minLeft - 1);
      expect(captionBox.x + captionBox.width).toBeLessThanOrEqual(maxRight + 1);
    };

    const visibleRight = scrollBox.x + scrollBox.width;
    // Near left edge before the 128px card clamps (cardX = rulerBox.x + 24, leftRoom = 12px).
    await moveAndSettle(rulerBox.x + 88, y, rulerBox.x, "none", longOpening);
    await assertInside(rulerBox.x + 12, visibleRight - 12);

    // Near right edge before the 128px card clamps.
    await moveAndSettle(visibleRight - 88, y, rulerBox.x, "none", longAgent);
    await assertInside(rulerBox.x + 12, visibleRight - 12);

    // At the right edge where the 128px card clamps.
    await moveAndSettle(visibleRight - 4, y, rulerBox.x, "right", longOutro);
    const innerBox = (await card.locator(".frame-preview-card").boundingBox())!;
    expect(innerBox.x + innerBox.width).toBeCloseTo(visibleRight - 12, 0);
    await assertInside(rulerBox.x + 12, visibleRight - 12);

    // Narrow ~920px viewport: check both left and right edges (both before and after card clamp).
    const originalViewport = page.viewportSize()!;
    await page.setViewportSize({ width: 920, height: 700 });
    await page.waitForTimeout(100);
    const narrowRuler = (await ruler.boundingBox())!;
    const narrowScroll = (await page.locator(".tl-scroll").boundingBox())!;
    const narrowY = narrowRuler.y + narrowRuler.height / 2;
    const narrowMin = narrowRuler.x + 12;
    const narrowMax = narrowScroll.x + narrowScroll.width - 12;

    await moveAndSettle(
      narrowRuler.x + 88,
      narrowY,
      narrowRuler.x,
      "none",
      longOpening,
    );
    await assertInside(narrowMin, narrowMax);

    await moveAndSettle(
      narrowRuler.x + 2,
      narrowY,
      narrowRuler.x,
      "left",
      longOpening,
    );
    await assertInside(narrowMin, narrowMax);

    await moveAndSettle(
      narrowScroll.x + narrowScroll.width - 88,
      narrowY,
      narrowRuler.x,
      "none",
      longAgent,
    );
    await assertInside(narrowMin, narrowMax);

    await moveAndSettle(
      narrowScroll.x + narrowScroll.width - 4,
      narrowY,
      narrowRuler.x,
      "right",
      longOutro,
    );
    await assertInside(narrowMin, narrowMax);

    await page.setViewportSize(originalViewport);
    await page.waitForTimeout(100);
  });

  // Playhead never moved, zero network requests, zero video decodes.
  await expect(clock).toHaveText(parked ?? "");
  expect(requests).toEqual([]);
  expect(await decodes()).toBe(beforeDecodes);

  await test.step("pointer leave hides the skim immediately with no fade", async () => {
    const freshRuler = (await ruler.boundingBox())!;
    const freshY = freshRuler.y + freshRuler.height / 2;
    await page.mouse.move(freshRuler.x + 120, freshY);
    await expect(card).toHaveAttribute("data-visible", "");
    await page.mouse.move(freshRuler.x + 120, freshRuler.y - 40);
    await expect(card).not.toHaveAttribute("data-visible", "");
    await expect(card.locator(".frame-preview-card")).toHaveCSS(
      "transition-duration",
      "0s",
    );
    await expect(card.locator(".frame-preview-card")).toHaveCSS("opacity", "0");
    await expect(rulerLine).not.toHaveAttribute("data-visible", "");
    await expect(laneLine).not.toHaveAttribute("data-visible", "");
  });

  await test.step("zoom and horizontal scroll dismiss immediately and rearm cleanly on next move", async () => {
    const freshRuler = (await ruler.boundingBox())!;
    const freshY = freshRuler.y + freshRuler.height / 2;
    const pinch = (deltaY: number, offsetX = 160) =>
      ruler.evaluate(
        (el, { deltaY, offsetX }) => {
          el.dispatchEvent(
            new WheelEvent("wheel", {
              bubbles: true,
              cancelable: true,
              ctrlKey: true,
              deltaY,
              clientX: el.getBoundingClientRect().left + offsetX,
              clientY: el.getBoundingClientRect().top + 10,
            }),
          );
        },
        { deltaY, offsetX },
      );

    // At Fit zoom, pinching outward (scale cannot decrease) still dismisses an open skim.
    await page.mouse.move(freshRuler.x + 160, freshY);
    await expect(card).toHaveAttribute("data-visible", "");
    await pinch(240, 160);
    await expect(card).not.toHaveAttribute("data-visible", "");
    await expect(card.locator(".frame-preview-card")).toHaveCSS("opacity", "0");
    await page.waitForTimeout(160);
    await expect(card).not.toHaveAttribute("data-visible", "");

    // At Fit zoom, pinching outward during a pending 120ms dwell cancels it so the skim never opens.
    await page.mouse.move(freshRuler.x + 170, freshY);
    await page.waitForTimeout(40);
    await expect(card).not.toHaveAttribute("data-visible", "");
    await pinch(240, 170);
    await page.waitForTimeout(160);
    await expect(card).not.toHaveAttribute("data-visible", "");

    // At Fit zoom, moving the pointer after an outward pinch before the queued wheel rAF runs
    // must still arm and open the skim (the queued rAF must not dismiss a fresh dwell).
    await ruler.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          deltaY: 240,
          clientX: rect.left + 170,
          clientY: rect.top + 10,
        }),
      );
      el.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: rect.left + 190,
          clientY: rect.top + 10,
        }),
      );
    });
    await expect(card).toHaveAttribute("data-visible", "");

    // Next eligible pointer move on the ruler rearms after 120ms.
    await page.mouse.move(freshRuler.x + 160, freshY);
    await expect(card).toHaveAttribute("data-visible", "");

    // Pinch zoom in on the ruler dismisses immediately.
    await pinch(-240, 160);
    await expect(card).not.toHaveAttribute("data-visible", "");
    await expect(card.locator(".frame-preview-card")).toHaveCSS("opacity", "0");
    await page.waitForTimeout(160);
    await expect(card).not.toHaveAttribute("data-visible", "");

    // Next eligible pointer move on the ruler rearms after 120ms.
    await page.mouse.move(freshRuler.x + 180, freshY);
    await expect(card).toHaveAttribute("data-visible", "");

    // Horizontal scroll dismisses immediately.
    await page.locator(".tl-scroll").evaluate((el) => {
      el.scrollLeft += 120;
    });
    await expect(card).not.toHaveAttribute("data-visible", "");
    await expect(card.locator(".frame-preview-card")).toHaveCSS("opacity", "0");
    await page.waitForTimeout(160);
    await expect(card).not.toHaveAttribute("data-visible", "");

    // Moving on the ruler rearms cleanly at the scrolled position.
    await page.mouse.move(freshRuler.x + 200, freshY);
    await expect(card).toHaveAttribute("data-visible", "");
  });

  await test.step("a key hides the skim immediately and cancels pending dwell without consuming the key", async () => {
    await page.keyboard.press("Shift");
    await expect(card).not.toHaveAttribute("data-visible", "");
    await expect(rulerLine).not.toHaveAttribute("data-visible", "");
    await expect(laneLine).not.toHaveAttribute("data-visible", "");
    await ruler.evaluate(
      (el, point) => {
        el.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, ...point }),
        );
        const key = new KeyboardEvent("keydown", {
          code: "F8",
          key: "F8",
          bubbles: true,
          cancelable: true,
        });
        if (!el.dispatchEvent(key))
          throw new Error("The ruler skim consumed F8");
      },
      { clientX: rulerBox.x + 120, clientY: y },
    );
    await page.waitForTimeout(160);
    await expect(card).not.toHaveAttribute("data-visible", "");
  });

  await test.step("reduced motion uses fade only, and pointer press hides skim and moves playhead", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.mouse.move(rulerBox.x + rulerBox.width * 0.3, y);
    await expect(card).toHaveAttribute("data-visible", "");
    await expect(card.locator(".frame-preview-card")).toHaveCSS("scale", "1");
    await expect(card.locator(".frame-preview-card")).toHaveCSS(
      "transition-duration",
      "0.06s",
    );
    await page.mouse.down();
    await expect(card).not.toHaveAttribute("data-visible", "");
    await expect(card.locator(".frame-preview-card")).toHaveCSS("opacity", "0");
    await page.mouse.up();
    await expect(clock).not.toHaveText(parked ?? "");
  });
});

test(
  "600px ruler hover sweep at 1,000 clips drops 0 frames and performs 0 layout reads in pointermove",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    const project = ProjectSchema.parse(
      await (
        await request.post("/api/cutroom/projects", {
          data: {
            name: "Skim 1000 clips",
            width: 1920,
            height: 1080,
            duration: 600,
          },
        })
      ).json(),
    );
    await makeScaleProject(project.path, 1000);
    const view = TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );

    await installWorkCounters(page);
    await watchFilmstrip(page, false);
    await page.addInitScript(() => {
      if (self !== top) return;
      const probe = { decodes: 0 };
      Object.assign(window, { skimPerfProbe: probe });
      window.createImageBitmap = new Proxy(window.createImageBitmap, {
        apply(target, self, args) {
          probe.decodes++;
          return Reflect.apply(target, self, args);
        },
      });
    });

    // Track in-flight and polling (202) media requests so waveforms finish before timing.
    // The app cancels each 202 body, which reports the request as failed while its job still
    // polls, so only a later non-202 answer for that asset ends the poll. A media listing that
    // lands mid-poll changes the asset's `v` and the poll moves to the new URL, so polls are
    // keyed without it. The scrub proxy is asked for again only when a draw wants it, so its
    // 202 starts no poll.
    const inFlightMedia = new Set<Request>();
    const pending202Media = new Set<string>();
    let lastMediaActivity = Date.now();
    let waveformAnswered = false;
    page.on("request", (req) => {
      if (!/\/media\//.test(req.url())) return;
      inFlightMedia.add(req);
      lastMediaActivity = Date.now();
    });
    page.on("response", (res) => {
      const url = new URL(res.url());
      if (
        !/\/media\//.test(url.pathname) ||
        url.pathname.endsWith("/media/scrub")
      )
        return;
      if (url.pathname.endsWith("/media/peaks")) waveformAnswered = true;
      url.searchParams.delete("v");
      if (res.status() === 202) pending202Media.add(url.href);
      else pending202Media.delete(url.href);
    });
    const finished = (req: Request) => {
      if (inFlightMedia.delete(req)) lastMediaActivity = Date.now();
    };
    page.on("requestfinished", finished);
    page.on("requestfailed", finished);

    // Hold the media listing until a waveform has answered, so its versions replace URLs
    // the timeline is already polling.
    await page.route(
      /\/api\/projects\/[^/?]+\?mediaComposition=/,
      async (route) => {
        await expect.poll(() => waveformAnswered).toBe(true);
        await route.continue();
      },
    );

    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
    await waitForTimelineBodies(page);
    await filmstripSettle(page, view.timeline.clips);
    await expect
      .poll(
        () =>
          inFlightMedia.size === 0 &&
          pending202Media.size === 0 &&
          Date.now() - lastMediaActivity > 800,
        {
          timeout: 30_000,
          intervals: [100, 200],
        },
      )
      .toBe(true);
    await settle(page, 30);

    const renderer = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl");
      const debug = gl?.getExtension("WEBGL_debug_renderer_info");
      if (!gl || !debug) return null;
      const value: unknown = gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
      return typeof value === "string" ? value : null;
    });
    const software =
      !renderer || /SwiftShader|llvmpipe|Basic Render/i.test(renderer);

    const ruler = page.locator(".tl-ruler");
    const card = page.locator(".tl-skim-preview");
    const rulerBox = (await ruler.boundingBox())!;
    const startX = Math.round(rulerBox.x + 80);
    const y = Math.round(rulerBox.y + rulerBox.height / 2);

    // Dwell 120ms so the skim is already open before we trace the 600px sweep.
    await page.mouse.move(startX, y);
    await expect(card).toHaveAttribute("data-visible", "");

    const requests: string[] = [];
    page.on("request", (req) => {
      if (/\/media\//.test(req.url()) || req.url().endsWith("/review/changes"))
        requests.push(req.url());
    });
    const readDecodes = () =>
      page.evaluate(() => {
        const { skimPerfProbe } = window as Window & {
          skimPerfProbe?: { decodes: number };
        };
        if (!skimPerfProbe) throw new Error("Missing skim perf probe");
        return skimPerfProbe.decodes;
      });
    const decodesBefore = await readDecodes();

    const cdp = await page.context().newCDPSession(page);
    const TraceEventSchema = z.object({
      name: z.string(),
      ts: z.number(),
      dur: z.number().optional(),
      tdur: z.number().nonnegative().optional().catch(undefined),
      pid: z.number().optional(),
      tid: z.number().optional(),
      args: z
        .object({ data: z.object({ type: z.string() }).optional() })
        .optional()
        .catch(undefined),
    });
    const traceEvents: (z.infer<typeof TraceEventSchema> & { raw: unknown })[] =
      [];
    cdp.on("Tracing.dataCollected", ({ value }) => {
      for (const raw of value) {
        const parsed = TraceEventSchema.safeParse(raw);
        if (
          parsed.success &&
          (parsed.data.name === "Layout" ||
            parsed.data.name === "EventDispatch" ||
            parsed.data.name === "RunTask")
        )
          traceEvents.push({ ...parsed.data, raw });
      }
    });
    const traceComplete = new Promise<void>((resolve) =>
      cdp.once("Tracing.tracingComplete", () => resolve()),
    );
    await cdp.send("Tracing.start", {
      traceConfig: {
        includedCategories: [
          "devtools.timeline",
          "disabled-by-default-devtools.timeline",
          "blink.user_timing",
        ],
      },
    });

    const sweep = await page.evaluate(
      async ({ startX, y, distance }) => {
        const geometryReads: string[] = [];
        let inPointerMove = false;
        const restorers: Array<() => void> = [];

        const origBcr = Element.prototype.getBoundingClientRect;
        Element.prototype.getBoundingClientRect = function (...args) {
          if (inPointerMove) geometryReads.push("getBoundingClientRect");
          return origBcr.apply(this, args);
        };
        restorers.push(() => {
          Element.prototype.getBoundingClientRect = origBcr;
        });

        const origComputed = window.getComputedStyle;
        window.getComputedStyle = function (...args) {
          if (inPointerMove) geometryReads.push("getComputedStyle");
          return origComputed.apply(this, args);
        };
        restorers.push(() => {
          window.getComputedStyle = origComputed;
        });

        const wrapGetter = (proto: object, prop: string) => {
          const desc = Object.getOwnPropertyDescriptor(proto, prop);
          if (!desc?.get) return;
          const origGet = desc.get;
          Object.defineProperty(proto, prop, {
            ...desc,
            get() {
              if (inPointerMove) geometryReads.push(prop);
              return origGet.call(this);
            },
          });
          restorers.push(() => Object.defineProperty(proto, prop, desc));
        };
        wrapGetter(HTMLElement.prototype, "offsetWidth");
        wrapGetter(HTMLElement.prototype, "offsetLeft");
        wrapGetter(Element.prototype, "clientWidth");
        wrapGetter(Element.prototype, "scrollLeft");

        const target = document.querySelector<HTMLElement>(".tl-ruler")!;
        const rulerLine = document.querySelector<HTMLElement>(
          ".tl-skim-ruler-line",
        )!;
        const rulerRect = origBcr.call(target);
        const scrollEl = document.querySelector<HTMLElement>(".tl-scroll")!;
        const scrollLeftDesc = Object.getOwnPropertyDescriptor(
          Element.prototype,
          "scrollLeft",
        );
        const initialScrollLeft = Number(
          scrollLeftDesc?.get?.call(scrollEl) ?? 0,
        );

        let paints = 0;
        let lastLineX = -1;
        const observer = new MutationObserver((records) => {
          paints += records.length;
          const match = /translate3d\(([-\d.]+)px/.exec(
            rulerLine.style.transform,
          );
          if (match) lastLineX = Number(match[1]);
        });
        observer.observe(rulerLine, {
          attributes: true,
          attributeFilter: ["style"],
        });

        const gaps: number[] = [];
        let last = performance.now();
        let rafId = 0;
        const tick = (now: number) => {
          gaps.push(now - last);
          last = now;
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);

        const steps = 30;
        const burstSize = 4;
        let dispatchedMoves = 0;
        let matchedLatest = 0;
        try {
          for (let i = 1; i <= steps; i++) {
            const sliceStart = startX + (distance * (i - 1)) / steps;
            const sliceEnd = startX + (distance * i) / steps;
            let finalX = sliceEnd;
            for (let b = 1; b <= burstSize; b++) {
              finalX = sliceStart + ((sliceEnd - sliceStart) * b) / burstSize;
              inPointerMove = true;
              try {
                target.dispatchEvent(
                  new PointerEvent("pointermove", {
                    bubbles: true,
                    clientX: finalX,
                    clientY: y,
                    pointerType: "mouse",
                  }),
                );
              } finally {
                inPointerMove = false;
              }
              dispatchedMoves++;
            }
            await new Promise((resolve) => requestAnimationFrame(resolve));
            // Allow MutationObserver microtask to flush after rAF paint.
            await Promise.resolve();
            const expectedViewX = Math.max(
              0,
              Math.min(rulerRect.width, finalX - rulerRect.left),
            );
            const expectedLineX = Math.round(expectedViewX + initialScrollLeft);
            if (Math.abs(lastLineX - expectedLineX) <= 2) matchedLatest++;
          }
        } finally {
          cancelAnimationFrame(rafId);
          observer.disconnect();
          for (const restore of restorers.reverse()) restore();
        }

        // Drop the first frame delta (startup boundary).
        const steady = gaps.slice(1);
        const dropped = steady.filter((ms) => ms > 33.4).length;
        const maxGap = steady.length ? Math.max(...steady) : 0;
        return {
          frames: steady.length,
          dropped,
          maxGap,
          geometryReads,
          dispatchedMoves,
          paints,
          matchedLatest,
          steps,
          burstSize,
        };
      },
      { startX, y, distance: 600 },
    );

    await cdp.send("Tracing.end");
    await traceComplete;

    const pointerMoveLayouts = traceEvents.filter((event) => {
      if (event.name !== "Layout") return false;
      return traceEvents.some(
        (dispatch) =>
          dispatch.name === "EventDispatch" &&
          dispatch.ts <= event.ts &&
          dispatch.ts + (dispatch.dur ?? 0) >= event.ts,
      );
    });
    const allLayouts = traceEvents
      .filter((event) => event.name === "Layout")
      .map((event) => {
        const elapsedMs = (event.dur ?? 0) / 1000;
        const threadCpuMs = event.tdur === undefined ? null : event.tdur / 1000;
        return {
          raw: event.raw,
          elapsedMs,
          threadCpuMs,
          // Software CI budgets layout work separately from elapsed frame cadence.
          measuredMs: software ? (threadCpuMs ?? elapsedMs) : elapsedMs,
        };
      });
    const maxLayoutElapsedMs = Math.max(
      0,
      ...allLayouts.map((layout) => layout.elapsedMs),
    );
    const maxLayoutMeasuredMs = Math.max(
      0,
      ...allLayouts.map((layout) => layout.measuredMs),
    );
    const layoutBudgetMetric = software
      ? "thread CPU (elapsed fallback)"
      : "elapsed";
    // Each sweep step sends its moves from one task. The main thread's CPU in the frame after that
    // task starts is what the app spends on the step. On a software compositor the interval
    // between frames mostly measures the runner's rasterizer, which stretches it while this
    // thread waits; a window of one 60 Hz frame keeps unrelated tasks in a stretched interval out.
    const moves = traceEvents.filter(
      (event) =>
        event.name === "EventDispatch" &&
        event.args?.data?.type === "pointermove",
    );
    const mainTasks = traceEvents
      .filter(
        (task) =>
          task.name === "RunTask" &&
          task.pid === moves[0]?.pid &&
          task.tid === moves[0]?.tid,
      )
      .sort((a, b) => a.ts - b.ts);
    const stepTasks = mainTasks.filter((task) =>
      moves.some(
        (move) => move.ts >= task.ts && move.ts <= task.ts + (task.dur ?? 0),
      ),
    );
    const frameUs = 1_000_000 / 60;
    const frameCpuMs = stepTasks.map((step, index) => {
      const end = Math.min(
        stepTasks[index + 1]?.ts ?? Infinity,
        step.ts + frameUs,
      );
      return (
        mainTasks
          .filter((task) => task.ts >= step.ts && task.ts < end)
          .reduce(
            (sum, task) =>
              sum + ((software ? task.tdur : undefined) ?? task.dur ?? 0),
            0,
          ) / 1000
      );
    });
    const maxFrameCpuMs = Math.max(0, ...frameCpuMs);
    const decodesAfter = await readDecodes();

    console.log(
      JSON.stringify({
        clips: view.timeline.clips.length,
        renderer,
        software,
        sweep,
        pointerMoveLayouts: pointerMoveLayouts.length,
        stepTasks: stepTasks.length,
        maxFrameCpuMs: Number(maxFrameCpuMs.toFixed(3)),
        containedCaptionLayouts: allLayouts.length,
        maxLayoutElapsedMs: Number(maxLayoutElapsedMs.toFixed(3)),
        maxLayoutMeasuredMs: Number(maxLayoutMeasuredMs.toFixed(3)),
        layoutBudgetMetric,
        requests: requests.length,
        decodes: decodesAfter - decodesBefore,
      }),
    );

    expect(sweep.geometryReads).toEqual([]);
    expect(pointerMoveLayouts.length).toBe(0);
    expect(sweep.dispatchedMoves).toBe(sweep.steps * sweep.burstSize);
    expect(sweep.paints).toBe(sweep.steps);
    expect(sweep.matchedLatest).toBe(sweep.steps);
    const layoutBudgetMs = software ? 4 : 2;
    if (Math.max(maxLayoutElapsedMs, maxLayoutMeasuredMs) >= layoutBudgetMs) {
      const TraceDetailsSchema = z.object({
        pid: z.number().optional(),
        tid: z.number().optional(),
        args: z
          .object({
            beginData: z
              .object({
                dirtyObjects: z.number(),
                totalObjects: z.number(),
                partialLayout: z.boolean(),
              })
              .optional(),
            endData: z
              .object({
                layoutRoots: z.array(
                  z.object({ nodeId: z.number(), nodeName: z.string() }),
                ),
              })
              .optional(),
          })
          .optional()
          .catch(undefined),
      });
      const slowestElapsed = allLayouts.find(
        (layout) => layout.elapsedMs === maxLayoutElapsedMs,
      );
      const slowestMeasured = allLayouts.find(
        (layout) => layout.measuredMs === maxLayoutMeasuredMs,
      );
      const layoutDetails = (
        layout: (typeof allLayouts)[number] | undefined,
      ) => {
        const trace = TraceDetailsSchema.safeParse(layout?.raw).data;
        return {
          elapsedMs: layout?.elapsedMs,
          threadCpuMs: layout?.threadCpuMs ?? null,
          pid: trace?.pid,
          tid: trace?.tid,
          ...trace?.args?.beginData,
          roots: trace?.args?.endData?.layoutRoots.slice(0, 3),
        };
      };
      console.log(
        JSON.stringify({
          worstLayout: layoutDetails(slowestElapsed),
          worstMeasuredLayout:
            slowestMeasured === slowestElapsed
              ? undefined
              : layoutDetails(slowestMeasured),
          pointerMoveThread: moves[0] && {
            pid: moves[0].pid,
            tid: moves[0].tid,
          },
        }),
      );
    }
    expect(
      maxLayoutMeasuredMs,
      `caption layout ${layoutBudgetMetric} budget`,
    ).toBeLessThan(layoutBudgetMs);
    if (software) {
      expect(stepTasks.length).toBe(sweep.steps);
      expect(maxFrameCpuMs, "main-thread CPU in one sweep frame").toBeLessThan(
        frameUs / 1000,
      );
    } else {
      expect(sweep.dropped).toBe(0);
    }
    expect(requests).toEqual([]);
    expect(decodesAfter).toBe(decodesBefore);
  },
);
