import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { timelineWorkload } from "../scripts/timeline-performance";
import { filmstripSettle, watchFilmstrip } from "./filmstrip-performance";
import { expect, test } from "./fixtures";
import { positionField, waitFrames } from "./position-helpers";
import {
  readTimeline,
  showWholeTimeline,
  waitForTimelineBodies,
} from "./timeline-picks";

// A trace snapshots the page after every click and check, on the editor's main
// thread. Those snapshots land inside the measured click, often between the outline's frame and
// the task that stamps its paint.
test.use({ trace: "off" });

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

test(
  "picture selection paints within three frames on 500 clips",
  { tag: "@performance" },
  async ({ page, request }, info) => {
    test.setTimeout(120_000);
    const clicksPerRun = 20;
    const project = await timelineWorkload(request, 500);
    const file = join(project.path, "index.html");
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace(
        'id="title-0"',
        'id="title-0" data-x="40" data-y="0" data-hf-edit-base-x="0" data-hf-edit-base-y="0"',
      ),
    );
    const { clips } = await readTimeline(request, project.id);
    expect(clips).toHaveLength(500);
    await watchFilmstrip(page, false);
    // Test-only negative control. This runs inside the actual bridge hit path, in the iframe.
    const stall = Number(process.env.CUTROOM_PICTURE_HIT_STALL_MS ?? 0);
    if (stall > 0)
      await page.addInitScript((stall) => {
        const elementsFromPoint = Document.prototype.elementsFromPoint;
        Document.prototype.elementsFromPoint = function (x, y) {
          const end = performance.now() + stall;
          while (performance.now() < end) {
            /* injected hit-path stall */
          }
          return elementsFromPoint.call(this, x, y);
        };
      }, stall);
    const runs = [];
    for (let run = 0; run < 3; run++) {
      await page.goto("about:blank");
      await page.goto(`/#project/${project.id}`);
      await expect(
        page.locator(".edit-stage[data-preview-ready]"),
      ).toBeVisible();
      await waitForTimelineBodies(page);
      // Each run reopens the project, which comes back where the last run left it.
      await showWholeTimeline(page);
      // The first complete filmstrip can still be followed by background media decoding.
      await Promise.all([
        filmstripSettle(page, clips),
        page.waitForTimeout(4500),
      ]);
      const hits = await page
        .frameLocator("iframe[data-live]")
        .locator("#title-0")
        .evaluateHandle(() => {
          const timings: { at: number; duration: number }[] = [];
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries())
              if (entry.name === "cutroom:picture-hit")
                timings.push({
                  at: performance.timeOrigin + entry.startTime,
                  duration: entry.duration,
                });
          }).observe({ type: "measure" });
          return timings;
        });
      const paints = await page
        .locator(".edit-select")
        .evaluateHandle((surface) => {
          const samples: {
            pointerDown: number;
            painted: number;
            outlined: number;
            duration: number;
            clipId: string;
            movedAt: number;
            pressedAt: number;
            hoverSettled: boolean;
          }[] = [];
          const outline = surface.querySelector<HTMLElement>(
            ".edit-select-outline",
          )!;
          const hover =
            surface.querySelector<HTMLElement>(".edit-select-hover")!;
          let pointer = { x: NaN, y: NaN, movedAt: NaN };
          let pending: {
            start: number;
            clipId: string;
            movedAt: number;
            pressedAt: number;
            hoverSettled: boolean;
          } | null = null;
          let scheduled = false;
          surface.addEventListener(
            "pointermove",
            (event) => {
              const { clientX: x, clientY: y } = event as PointerEvent;
              if (x !== pointer.x || y !== pointer.y)
                pointer = {
                  x,
                  y,
                  movedAt: performance.timeOrigin + performance.now(),
                };
            },
            { capture: true, passive: true },
          );
          surface.addEventListener(
            "pointerdown",
            (event) => {
              const clipId = samples.length % 2 === 0 ? "talk-0" : "title-0";
              pending = {
                start: event.timeStamp,
                clipId,
                movedAt: pointer.movedAt,
                pressedAt: performance.timeOrigin + performance.now(),
                hoverSettled:
                  !hover.hidden && hover.dataset.outlined === clipId,
              };
            },
            { capture: true, passive: true },
          );
          new MutationObserver(() => {
            if (
              !pending ||
              scheduled ||
              outline.hidden ||
              outline.dataset.outlined !== pending.clipId
            )
              return;
            scheduled = true;
            const outlined = performance.now();
            // A task after the next rAF runs after that frame's rendering opportunity. Read the
            // real callback clock so queueing, bridge, React, geometry and paint delays all count.
            requestAnimationFrame(() =>
              setTimeout(() => {
                scheduled = false;
                // If this attempt lost the outline, let its next mutation re-arm the
                // recorder with the same press timestamp.
                if (
                  !pending ||
                  outline.hidden ||
                  outline.dataset.outlined !== pending.clipId
                )
                  return;
                const painted = performance.now();
                samples.push({
                  pointerDown: pending.start,
                  outlined,
                  painted,
                  duration: painted - pending.start,
                  clipId: pending.clipId,
                  movedAt: pending.movedAt,
                  pressedAt: pending.pressedAt,
                  hoverSettled: pending.hoverSettled,
                });
                pending = null;
              }, 0),
            );
          }).observe(outline, { attributes: true, subtree: true });
          return samples;
        });
      const picture = await page.locator(".edit-picture").boundingBox();
      if (!picture) throw new Error("Picture missing");
      const scale = picture.width / 1920;
      for (let press = 0; press < clicksPerRun; press++) {
        const title = press % 2 === 1;
        await page.mouse.click(
          // The workload's titles sit lower left; title-0 is offset 40 px right.
          picture.x + (title ? 220 : 900) * scale,
          picture.y + (title ? 935 : 600) * scale,
        );
        // Check the inspector once the paint is stamped. Its locator walks the whole page on
        // the editor's main thread and would otherwise be timed as selection work.
        await expect
          .poll(async () => (await paints.jsonValue()).length)
          .toBe(press + 1);
        await expect(positionField(page)).toHaveValue(title ? "40 px" : "0 px");
      }
      await waitFrames(page, 2);
      const samples = await paints.jsonValue();
      const hitTimings = await hits.jsonValue();
      runs.push({
        run,
        coldClick: samples[0],
        samples,
        max: Math.max(...samples.map((sample) => sample.duration)),
        hitDurations: hitTimings.map(({ duration }) => duration),
        hitsBeforeFirstMove: hitTimings.filter(
          ({ at }) => at < samples[0]!.movedAt,
        ).length,
        hitsPerPress: samples.map(({ movedAt, pressedAt }, index) => {
          const nextMove = samples[index + 1]?.movedAt ?? Infinity;
          const press = hitTimings.filter(
            ({ at }) => at >= movedAt && at < nextMove,
          );
          const beforeDown = press.filter(({ at }) => at <= pressedAt).length;
          return { beforeDown, afterDown: press.length - beforeDown };
        }),
      });
      await paints.dispose();
      await hits.dispose();
    }
    const coldDeadline = 67;
    const deadline = 50;
    const maxLateRate = 0.05;
    // The November 20–21 CI sample peaked at 69.9 ms. Keep a separate limit
    // for a single freeze, even if the first click and the pooled rate pass.
    const paintCeiling = 150;
    const clicks = runs.flatMap((run) => run.samples);
    const lateClicks = clicks.filter(
      ({ duration }) => duration > deadline,
    ).length;
    const lateRate = lateClicks / clicks.length;
    const maxClick = Math.max(...clicks.map(({ duration }) => duration));
    const medianCold = median(runs.map((run) => run.coldClick!.duration));
    const hitMedian = median(runs.flatMap((run) => run.hitDurations));
    const evidence = JSON.stringify(
      {
        browser: page.context().browser()?.version(),
        budget: { coldDeadline, deadline, lateRate: maxLateRate, paintCeiling },
        medianCold,
        maxClick,
        lateClicks,
        lateRate,
        hitMedian,
        runs,
      },
      null,
      2,
    );
    const evidencePath = info.outputPath("picture-selection-paint.json");
    await writeFile(evidencePath, evidence);
    await info.attach("picture-selection-paint", {
      path: evidencePath,
      contentType: "application/json",
    });
    if (process.env.CUTROOM_PICTURE_TIMING_OUT)
      await writeFile(process.env.CUTROOM_PICTURE_TIMING_OUT, evidence);
    console.log(
      JSON.stringify({
        pictureSelection: {
          maxima: runs.map((run) => run.max),
          medianCold,
          lateClicks,
          lateRate,
          hitMedian,
        },
      }),
    );
    // A hover still in flight doubles as the press hit. If it already showed its outline,
    // the press asks again. Either way releasing restores one hover for the resting pointer.
    for (const run of runs) {
      for (const [
        index,
        { beforeDown, afterDown },
      ] of run.hitsPerPress.entries()) {
        const { hoverSettled } = run.samples[index]!;
        const label = `run ${run.run + 1}, press ${index + 1}`;
        expect(beforeDown, label).toBeLessThanOrEqual(1);
        expect(afterDown, label).toBeLessThanOrEqual(2);
        if (hoverSettled) expect(beforeDown, label).toBe(1);
        const total = beforeDown + afterDown;
        expect(total, label).toBeGreaterThanOrEqual(1);
        expect(total, label).toBeLessThanOrEqual(hoverSettled ? 3 : 2);
      }
    }
    // Give the first click four frames at 60 Hz. Keep three frames for 95% of
    // all clicks, with a separate ceiling for an isolated stall.
    expect(
      medianCold,
      "median first pointer-down to outline-paint delay",
    ).toBeLessThanOrEqual(coldDeadline);
    expect(
      lateRate,
      `${lateClicks}/${clicks.length} clicks took more than ${deadline} ms to paint`,
    ).toBeLessThanOrEqual(maxLateRate);
    expect(
      maxClick,
      "slowest pointer-down to outline-paint delay",
    ).toBeLessThanOrEqual(paintCeiling);
  },
);
