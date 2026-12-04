import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { test, expect } from "./fixtures";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import {
  frameSummary,
  timelineFrames,
  timelineWorkload,
} from "../scripts/timeline-performance";
import { filmstripSettle, watchFilmstrip } from "./filmstrip-performance";
import { installWorkCounters, measureWork, settle } from "./work-counts";
import {
  readTimeline,
  timelinePick,
  waitForTimelineBodies,
} from "./timeline-picks";

for (const count of [400, 500] as const)
  test(
    `${count} real-media clips stay inside the zoom and ripple frame budgets`,
    { tag: "@performance" },
    async ({ page, request }, info) => {
      test.setTimeout(180_000);
      const runs = Number(process.env.CUTROOM_PERF_RUNS ?? 3);
      if (!Number.isInteger(runs) || runs < 1)
        throw new Error("CUTROOM_PERF_RUNS must be a positive integer.");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await watchFilmstrip(page);
      const project = await timelineWorkload(request, count, { graded: true });
      const { clips } = await readTimeline(request, project.id);
      expect(clips).toHaveLength(count);
      const clip = clips.find(({ id }) => id === "talk-3");
      if (!clip) throw new Error("Missing talk-3 in the timeline workload.");
      const hasClip = async () =>
        (await readTimeline(request, project.id)).clips.some(
          ({ id }) => id === clip.id,
        );
      await page.goto(`/#project/${project.id}`);
      await expect(page.locator("iframe[data-live]")).toHaveCount(1);
      await waitForTimelineBodies(page);
      const filmstrip = await filmstripSettle(page, clips);
      console.log(JSON.stringify({ count, filmstrip }));
      const renderer = await page.evaluate(() => {
        const gl = document.createElement("canvas").getContext("webgl");
        const debug = gl?.getExtension("WEBGL_debug_renderer_info");
        if (!gl || !debug) return null;
        const renderer: unknown = gl.getParameter(
          debug.UNMASKED_RENDERER_WEBGL,
        );
        return typeof renderer === "string" ? renderer : null;
      });
      const cdp = await page.context().newCDPSession(page);
      const trace = process.env.CUTROOM_PERF_TRACE === "1";
      if (trace)
        await cdp.send("Tracing.start", {
          categories:
            "devtools.timeline,v8,blink.user_timing,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,disabled-by-default-v8.cpu_profiler",
          transferMode: "ReturnAsStream",
        });
      const results: Awaited<ReturnType<typeof timelineFrames>>[] = [];
      const fit = async () => {
        await page
          .getByRole("slider", { name: "Zoom", exact: true })
          .dblclick();
        await page.getByRole("region", { name: "Viewer", exact: true }).click();
        await page.waitForTimeout(700);
      };
      for (let run = 0; run < runs; run++) {
        await fit();
        const key = await timelineFrames(page, "key");
        expect(key.inputs).toBe(12);
        results.push(key);
        expect(
          await page
            .getByRole("slider", { name: "Zoom", exact: true })
            .getAttribute("aria-valuenow"),
        ).not.toBe("0");
        await fit();
        const wheel = await timelineFrames(page, "wheel");
        expect(wheel.inputs).toBe(16);
        results.push(wheel);
        await fit();
        const { x, y } = await timelinePick(page, clip);
        await page.mouse.click(x, y);
        await expect(
          page.locator('[data-clip-outline="talk-3"]'),
        ).toBeVisible();
        await page.waitForTimeout(300);
        results.push(await timelineFrames(page, "ripple"));
        await expect.poll(hasClip).toBe(false);
        results.push(await timelineFrames(page, "undo"));
        await expect.poll(hasClip).toBe(true);
        results.push(await timelineFrames(page, "redo"));
        await expect.poll(hasClip).toBe(false);
        await timelineFrames(page, "undo");
        await expect.poll(hasClip).toBe(true);
        await fit();
        for (let step = 0; step < 12; step++)
          await page.keyboard.press("Control+=");
        await page.waitForTimeout(800);
        results.push(await timelineFrames(page, "fit"));
        await expect(
          page.getByRole("slider", { name: "Zoom", exact: true }),
        ).toHaveAttribute("aria-valuenow", "0");
      }
      const summary = frameSummary(results);
      const rippleRuns = results
        .filter(({ interaction }) => interaction === "ripple")
        .map(({ frames }) => ({
          firstGap: frames[0],
          maxGap: Math.max(...frames),
        }));
      // The first frame after Delete is the edit itself, which the maxima below judge. The frames
      // after it show whether the edit stays choppy: each ripple's 90th percentile, median of the runs.
      const settling = results
        .filter(({ interaction }) => interaction === "ripple")
        .map(({ frames }) => {
          const after = frames.slice(1).sort((a, b) => a - b);
          return after[Math.floor(after.length * 0.9)]!;
        })
        .sort((a, b) => a - b);
      const settlingP90 = settling[Math.floor(settling.length / 2)]!;
      // Keep passing CI timings in the log too; failure-only traces omit them.
      console.log(
        JSON.stringify({
          count,
          runs,
          trace,
          key: summary.key,
          ripple: summary.ripple,
          rippleRuns,
          settling,
        }),
      );
      const evidence = {
        count,
        runs,
        browser: page.context().browser()?.version(),
        renderer,
        viewport: page.viewportSize(),
        filmstrip,
        summary,
        results,
      };
      await info.attach("frame-times.json", {
        body: JSON.stringify(evidence, null, 2),
        contentType: "application/json",
      });
      const output = process.env.CUTROOM_PERF_DIR;
      if (output) {
        await mkdir(output, { recursive: true });
        await writeFile(
          join(output, `${count}.json`),
          JSON.stringify(evidence, null, 2),
        );
        await page.screenshot({ path: join(output, `${count}.png`) });
      }
      if (trace) {
        const complete = new Promise<string>((resolve) =>
          cdp.once("Tracing.tracingComplete", (event) =>
            resolve(event.stream!),
          ),
        );
        await cdp.send("Tracing.end");
        const handle = await complete;
        let contents = "";
        for (;;) {
          const chunk = await cdp.send("IO.read", { handle });
          contents += chunk.data;
          if (chunk.eof) break;
        }
        await cdp.send("IO.close", { handle });
        const body = gzipSync(contents);
        await info.attach("timeline.trace.json.gz", {
          body,
          contentType: "application/gzip",
        });
        if (output)
          await writeFile(join(output, `${count}.trace.json.gz`), body);
      }
      // Profiling changes frame times; the CI budgets use the untraced runs.
      if (!trace) {
        expect(summary.key.medianMax).toBeLessThan(150);
        // Check a single freeze, one recurring pause per edit, and sustained slow frames.
        expect(summary.ripple.max, "worst ripple frame gap, ms").toBeLessThan(
          250,
        );
        expect(
          summary.ripple.medianMax,
          "median of the worst frame gaps per ripple, ms",
        ).toBeLessThan(190);
        expect(
          settlingP90,
          "median of each ripple's 90th-percentile frame gap after the edit frame, ms",
        ).toBeLessThan(100);
      }
    },
  );

declare global {
  interface Window {
    inputToPaint: {
      arm(clipId?: string): void;
      read(event?: "keydown" | "pointermove"): {
        paint: number;
        dropped: number;
        stalls: number;
        frames: number;
        interval: number;
      };
    };
  }
}

/**
 * Input to paint and stalls for the inputs an editor repeats all day, at 1,000 clips and a
 * working zoom: a keyboard edit, a zoom key, and the start of a trim. Each is the median of five
 * presses after one warm-up round, so one slow frame on a shared runner does not fail the gate.
 * Click selection is asserted before Shift+X and its zero-forced-layout press is gated in
 * `e2e/timeline-fit.spec.ts`.
 *
 * A stall is two or more refreshes in a row that drew nothing new. The GPU targets are 32 ms for
 * keys and 16 ms for drag start with no dropped frame. Because Event Timing does not report
 * `pointermove`, trim drag start sends a single move past snap reach, observes the held clip's
 * first changed geometry (`data-held` + `transform`), and reads the next `requestAnimationFrame`
 * timestamp as a presentation proxy (~30 ms at 60 Hz with zero dropped frames because
 * `pointermove` coalesces into `requestAnimationFrame`). CI's software renderer misses the GPU
 * targets (Shift+X measured 80 to 112 ms across runs on GitHub software runners) and single
 * dropped frames swing between runs of the same code, so these budgets are CI software ceilings
 * and gate stalls; the log keeps every dropped frame. docs/performance.md has the GPU, local
 * software, and CI numbers.
 */
const paintBudgets = {
  "Shift+X ripple delete": { paint: 136, stalls: 3 },
  "Ctrl+= zoom": { paint: 64, stalls: 0 },
  "Ctrl+- zoom": { paint: 64, stalls: 0 },
  "trim drag start": { paint: 48, stalls: 0 },
};

test(
  "1,000 clips paint a keyboard edit, a zoom key and a drag start inside their budgets",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(240_000);
    await page.addInitScript(() => {
      if (window !== top) return;
      // Event Timing reports an input's time to the next paint, in steps of 8 ms, once it
      // reaches 16 ms. An input that reports nothing painted sooner.
      const events: { name: string; start: number; duration: number }[] = [];
      // A variable, as the DOM library has no type for Event Timing's threshold yet.
      const timing = { type: "event", durationThreshold: 16, buffered: true };
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries())
          if (entry.name === "keydown" || entry.name === "pointerdown")
            events.push({
              name: entry.name,
              start: entry.startTime,
              duration: entry.duration,
            });
      }).observe(timing);
      let frames: number[] = [];
      let armed = 0;
      let moveAt = 0;
      let trimPaint: number | null = null;
      let watchingTrim: MutationObserver | null = null;
      document.addEventListener(
        "pointermove",
        (event) => {
          if (armed && trimPaint === null) moveAt = event.timeStamp;
        },
        true,
      );
      const loop = (time: number) => {
        if (armed) frames.push(time);
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      window.inputToPaint = {
        arm(clipId?: string) {
          watchingTrim?.disconnect();
          watchingTrim = null;
          armed = performance.now();
          frames = [];
          moveAt = 0;
          trimPaint = null;
          const target = clipId
            ? document.querySelector<HTMLElement>(
                `[data-clip="${CSS.escape(clipId)}"]`,
              )
            : null;
          if (target) {
            const initialTransform = target.style.transform;
            const observer = new MutationObserver(() => {
              if (
                !moveAt ||
                trimPaint !== null ||
                !target.hasAttribute("data-held") ||
                target.style.transform === initialTransform
              )
                return;
              const start = moveAt;
              observer.disconnect();
              watchingTrim = null;
              requestAnimationFrame((presented) => {
                trimPaint = Math.round(presented - start);
              });
            });
            observer.observe(target, {
              attributes: true,
              attributeFilter: ["data-held", "style"],
            });
            watchingTrim = observer;
          }
        },
        read(event = "keydown") {
          watchingTrim?.disconnect();
          watchingTrim = null;
          const since = armed;
          armed = 0;
          const gaps = frames
            .slice(1)
            .map((time, index) => time - frames[index]!);
          const interval = [...gaps].sort((a, b) => a - b)[gaps.length >> 1]!;
          const timed = events.filter(
            (entry) => entry.name === event && entry.start >= since,
          );
          const paint =
            event === "pointermove"
              ? (trimPaint ?? Number.NaN)
              : Math.max(16, ...timed.map((entry) => entry.duration));
          return {
            paint,
            // Refreshes the display had that drew nothing new, counting from the typical interval.
            dropped: gaps.reduce(
              (sum, gap) => sum + Math.max(0, Math.round(gap / interval) - 1),
              0,
            ),
            // Frames that missed two refreshes or more: a hitch, not runner noise.
            stalls: gaps.filter((gap) => gap > interval * 2.5).length,
            frames: frames.length,
            interval,
          };
        },
      };
    });
    const project = await timelineWorkload(request, 1000);
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    // A working zoom: clips a few dozen pixels wide.
    for (let step = 0; step < 7; step++) {
      await page.keyboard.press("Control+Equal");
      await page.waitForTimeout(200);
    }
    await page.waitForTimeout(1000);
    const samples = Object.fromEntries(
      Object.keys(paintBudgets).map((name) => [
        name,
        [] as ReturnType<Window["inputToPaint"]["read"]>[],
      ]),
    ) as Record<
      keyof typeof paintBudgets,
      ReturnType<Window["inputToPaint"]["read"]>[]
    >;
    const grid = page.locator(".tl-grid");
    const scale = () =>
      grid.evaluate((element: HTMLElement) =>
        Number(element.style.getPropertyValue("--ppf")),
      );
    // The first round warms the editor up and is not counted.
    let warm = false;
    const measure = async (
      name: keyof typeof paintBudgets,
      input: () => Promise<void>,
      event: "keydown" | "pointermove" = "keydown",
      settle = 600,
      clipId?: string,
    ) => {
      await page.evaluate((id) => window.inputToPaint.arm(id), clipId);
      await input();
      await page.waitForTimeout(settle);
      const sample = await page.evaluate(
        (event) => window.inputToPaint.read(event),
        event,
      );
      if (warm) samples[name].push(sample);
    };
    for (let run = 0; run < 6; run++) {
      warm = run > 0;
      const clip = await page.evaluate((run) => {
        const picked = [
          ...document.querySelectorAll<HTMLElement>(
            ".tl-lanes .tl-clip[data-clip].video",
          ),
        ]
          .map((element) => ({
            id: element.dataset.clip!,
            box: element.getBoundingClientRect(),
          }))
          .filter(({ box: { x, width } }) => x > 600 && x < 1300 && width > 28)[
          run * 2
        ];
        if (!picked) throw new Error("No clip in view.");
        return {
          id: picked.id,
          x: picked.box.x,
          y: picked.box.y + picked.box.height / 2,
          right: picked.box.right,
          width: picked.box.width,
        };
      }, run);
      await page.mouse.click(clip.x + 12, clip.y);
      await expect(
        page.locator(`[data-clip-outline="${clip.id}"]`),
      ).toBeVisible();
      await page.waitForTimeout(400);
      await measure("Shift+X ripple delete", () =>
        page.keyboard.press("Shift+X"),
      );
      await expect(page.locator(`[data-clip="${clip.id}"]`)).toHaveCount(0);
      await page.keyboard.press("Control+z");
      await expect(page.locator(`[data-clip="${clip.id}"]`)).toBeVisible();
      await page.waitForTimeout(800);
      await page.keyboard.press("Escape");
      await page.mouse.move(clip.right - 2, clip.y);
      await page.waitForTimeout(120);
      await page.mouse.down();
      await page.waitForTimeout(120);
      await measure(
        "trim drag start",
        () => page.mouse.move(clip.right - 22, clip.y),
        "pointermove",
        600,
        clip.id,
      );
      await expect(page.locator(".tl-readout")).toBeVisible();
      const heldClip = page.locator(`[data-clip="${clip.id}"][data-held]`);
      await expect(heldClip).toHaveCount(1);
      const heldBox = await heldClip.boundingBox();
      expect(heldBox?.width ?? clip.width).toBeLessThan(clip.width - 1);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await page.waitForTimeout(500);
      const beforeZoomIn = await scale();
      await measure("Ctrl+= zoom", () => page.keyboard.press("Control+Equal"));
      expect(await scale()).toBeGreaterThan(beforeZoomIn);
      const beforeZoomOut = await scale();
      await measure("Ctrl+- zoom", () => page.keyboard.press("Control+Minus"));
      expect(await scale()).toBeLessThan(beforeZoomOut);
    }
    const median = (values: number[]) =>
      [...values].sort((a, b) => a - b)[values.length >> 1]!;
    const summary = Object.fromEntries(
      Object.entries(samples).map(([name, runs]) => [
        name,
        {
          paint: median(runs.map((run) => run.paint)),
          dropped: median(runs.map((run) => run.dropped)),
          stalls: median(runs.map((run) => run.stalls)),
          runs,
        },
      ]),
    );
    console.log(JSON.stringify({ inputToPaint: summary }));
    for (const [name, budget] of Object.entries(paintBudgets)) {
      const { paint, stalls } = summary[name]!;
      expect(paint, `${name}: median input to paint, ms`).toBeLessThanOrEqual(
        budget.paint,
      );
      expect(stalls, `${name}: median stalls`).toBeLessThanOrEqual(
        budget.stalls,
      );
    }
  },
);

test(
  "a keyboard zoom at the timeline origin does not force layout",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    await installWorkCounters(page);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const project = await timelineWorkload(request, 1000);
    const url = `/api/cutroom/projects/${project.id}`;
    const { revision } = TimelineViewSchema.parse(
      await (await request.get(`${url}/timeline`)).json(),
    );
    // Give the opening run a trailing edge that can scroll to the left of the view.
    const trim = await request.post(`${url}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [{ type: "trim", clipId: "talk-1", edge: "end", to: 149 }],
      },
    });
    expect(trim.ok(), await trim.text()).toBe(true);
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    await settle(page);
    const grid = page.locator(".tl-grid");
    const scale = () =>
      grid.evaluate((element: HTMLElement) =>
        Number(element.style.getPropertyValue("--ppf")),
      );
    const fit = await scale();
    const cdp = await page.context().newCDPSession(page);
    const { editor } = await measureWork(page, cdp, () =>
      page.keyboard.press("Control+Equal"),
    );
    await cdp.detach();

    expect(await scale()).toBeGreaterThan(fit);
    expect(editor.forced, "synchronous editor style and layout").toBe(0);

    const slider = page.getByRole("slider", { name: "Zoom", exact: true });
    await slider.press("End");
    const { clips } = await readTimeline(request, project.id);
    const clip = clips.find(({ id }) => id === "talk-1");
    if (!clip) throw new Error("Missing talk-1 in the timeline workload.");
    const end = (clip.start + clip.duration) * (await scale());
    await page
      .locator(".tl-scroll")
      .evaluate((element, left) => (element.scrollLeft = left), end - 20);
    await settle(page);

    // The run's trailing edge pushes its name off the left. The key zoom makes room for the
    // name in the same frame.
    const name = page.locator('[data-run="talk-0"] .tl-name');
    const { before, after, easing } = await name.evaluate((element) => {
      const before = element.getBoundingClientRect().left;
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Minus",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      return {
        before,
        after: element.getBoundingClientRect().left,
        easing: element.getAnimations().length,
      };
    });
    expect(easing).toBe(0);
    expect(after - before).toBeGreaterThan(8);
  },
);
