import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { makeScaleProject } from "../scripts/scale-performance-project";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { filmstripSettle, watchFilmstrip } from "./filmstrip-performance";
import { expect, test } from "./fixtures";
import { waitForTimelineBodies } from "./timeline-picks";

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
  const marks = await request.post(`${endpoint}/commands`, {
    data: {
      expectedRevision: (await read()).revision,
      commands: [
        { type: "setMarker", frame: 0, name: "Opening" },
        { type: "setMarker", frame: 300, name: "Cutaway" },
        { type: "setMarker", frame: 1800, name: "Outro" },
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
        label: "Agent pass",
        commands: [{ type: "setClip", clipId: "outro", text: "Agent pass" }],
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
    await expect(card.locator(".frame-preview-label")).toHaveText("Opening");
    const innerBox = (await card.locator(".frame-preview-card").boundingBox())!;
    expect(innerBox.x).toBeCloseTo(rulerBox.x + 12, 0);
    expect(rulerBox.y - (innerBox.y + innerBox.height)).toBeCloseTo(6, 1);
  });

  await test.step("hovering an agent span names it in blue and hides canvas when no video tile exists", async () => {
    const spanBox = (await page.locator(".tl-agent-span").boundingBox())!;
    await page.mouse.move(spanBox.x + spanBox.width / 2, y);
    await expect(card.locator(".frame-preview-label")).toHaveText("Agent pass");
    await expect(card.locator(".frame-preview-label")).toHaveAttribute(
      "data-agent",
      "",
    );
    await expect(canvas).toBeHidden();
  });

  await test.step("near the right edge clamps the card while the guide line keeps exact time", async () => {
    const visibleRight = scrollBox.x + scrollBox.width;
    await page.mouse.move(visibleRight - 4, y);
    await expect(card).toHaveAttribute("data-clamp", "right");
    const innerBox = (await card.locator(".frame-preview-card").boundingBox())!;
    expect(innerBox.x + innerBox.width).toBeCloseTo(visibleRight - 12, 0);
  });

  // Playhead never moved, zero network requests, zero video decodes.
  await expect(clock).toHaveText(parked ?? "");
  expect(requests).toEqual([]);
  expect(await decodes()).toBe(beforeDecodes);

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
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
    await waitForTimelineBodies(page);
    await filmstripSettle(page, view.timeline.clips);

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
    });
    const traceEvents: z.infer<typeof TraceEventSchema>[] = [];
    cdp.on("Tracing.dataCollected", ({ value }) => {
      for (const raw of value) {
        const parsed = TraceEventSchema.safeParse(raw);
        if (
          parsed.success &&
          (parsed.data.name === "Layout" ||
            parsed.data.name === "EventDispatch")
        )
          traceEvents.push(parsed.data);
      }
    });
    const traceComplete = new Promise<void>((resolve) =>
      cdp.once("Tracing.tracingComplete", () => resolve()),
    );
    await cdp.send("Tracing.start", {
      traceConfig: {
        includedCategories: ["devtools.timeline", "blink.user_timing"],
      },
    });

    const sweep = await page.evaluate(
      async ({ startX, y, distance }) => {
        const gaps: number[] = [];
        let last = performance.now();
        let rafId = 0;
        const tick = (now: number) => {
          gaps.push(now - last);
          last = now;
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);

        const target = document.querySelector<HTMLElement>(".tl-ruler")!;
        const steps = 30;
        for (let i = 1; i <= steps; i++) {
          const clientX = startX + (distance * i) / steps;
          target.dispatchEvent(
            new PointerEvent("pointermove", {
              bubbles: true,
              clientX,
              clientY: y,
              pointerType: "mouse",
            }),
          );
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        cancelAnimationFrame(rafId);
        // Drop the first frame delta (startup boundary).
        const steady = gaps.slice(1);
        const dropped = steady.filter((ms) => ms > 33.4).length;
        const maxGap = steady.length ? Math.max(...steady) : 0;
        return { frames: steady.length, dropped, maxGap };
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
    const allLayouts = traceEvents.filter((event) => event.name === "Layout");
    const maxLayoutMs = allLayouts.length
      ? Math.max(...allLayouts.map((event) => (event.dur ?? 0) / 1000))
      : 0;
    const decodesAfter = await readDecodes();

    console.log(
      JSON.stringify({
        clips: view.timeline.clips.length,
        sweep,
        pointerMoveLayouts: pointerMoveLayouts.length,
        containedCaptionLayouts: allLayouts.length,
        maxLayoutMs: Number(maxLayoutMs.toFixed(3)),
        requests: requests.length,
        decodes: decodesAfter - decodesBefore,
      }),
    );

    expect(pointerMoveLayouts.length).toBe(0);
    expect(maxLayoutMs).toBeLessThan(2);
    expect(sweep.dropped).toBe(0);
    expect(requests).toEqual([]);
    expect(decodesAfter).toBe(decodesBefore);
  },
);
