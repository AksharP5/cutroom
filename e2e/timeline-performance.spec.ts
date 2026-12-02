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
