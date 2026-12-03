import type { Page } from "@playwright/test";
import { timelineWorkload } from "../scripts/timeline-performance";
import { test, expect } from "./fixtures";
import {
  timelineClip,
  timelinePick,
  waitForTimelineBodies,
} from "./timeline-picks";

/** The zoom, the time layer and who draws `id`, as the page stands. Runs in the page. */
function zoomShown(id: string) {
  const grid = document.querySelector<HTMLElement>(".tl-grid")!;
  const layer = grid.querySelector(".tl-lanes .tl-scaled")!;
  const { left, width } = layer.getBoundingClientRect();
  return {
    ppf: grid.style.getPropertyValue("--ppf"),
    left,
    width,
    boxes: grid.querySelectorAll(".tl-clip[data-clip]").length,
    canvas: !!grid.querySelector(`[data-clip-description="${id}"]`),
    name:
      grid.querySelector(`[data-clip-label="${id}"] .tl-name`)?.textContent ??
      null,
  };
}

/** What `zoomShown` reads on the first frame drawn after the next key that isn't a modifier. */
const firstFrameAfterKey = async (page: Page, id: string) => {
  await page.evaluate(
    ({ id, read }) => {
      const shown = new Function(`return (${read})`)() as typeof zoomShown;
      const frame = new Promise((resolve) => {
        const key = (event: KeyboardEvent) => {
          if (["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
          removeEventListener("keydown", key, true);
          requestAnimationFrame(() => resolve(shown(id)));
        };
        addEventListener("keydown", key, true);
      });
      Object.assign(window, { firstFrame: frame });
    },
    { id, read: zoomShown.toString() },
  );
  return () =>
    page.evaluate(
      () => Reflect.get(window, "firstFrame") as ReturnType<typeof zoomShown>,
    );
};

test(
  "a zoom key out of Fit draws its final zoom at once and hands the dense clips to boxes after it",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    const project = await timelineWorkload(request, 1000);
    const clip = await timelineClip(request, project.id, "talk-7");
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    await page.keyboard.press("Control+4");

    const grid = page.locator(".tl-grid");
    const boxes = grid.locator(".tl-clip[data-clip]");
    const body = grid.locator('[data-clip="talk-7"]');
    const canvas = grid.locator('[data-clip-description="talk-7"]');
    await expect(body).toHaveCount(0);
    await expect(canvas).toHaveCount(1);
    const fit = await page.evaluate(zoomShown, "talk-7");

    // The frame of the key shows the new zoom with the canvas still drawing the dense clips,
    // so it mounts no clip boxes.
    const frame = await firstFrameAfterKey(page, "talk-7");
    await page.keyboard.press("Control+Equal");
    const first = await frame();
    expect(first.ppf).not.toBe(fit.ppf);
    expect(first.boxes).toBe(fit.boxes);
    expect(first.canvas).toBe(true);

    // Then the boxes take over, at the same zoom and place.
    await expect(body).toHaveCount(1);
    await expect(canvas).toHaveCount(0);
    const settled = await page.evaluate(zoomShown, "talk-7");
    expect(settled.boxes).toBeGreaterThan(fit.boxes);
    expect(settled).toMatchObject({
      ppf: first.ppf,
      left: first.left,
      width: first.width,
    });

    // A press in the frames after a key from Fit, while the canvas still draws the clip, picks
    // it. The same key from Fit lands at the same place, so the point is known before the key
    // and the press follows it without a round trip.
    const point = await timelinePick(page, clip);
    await page.keyboard.press("Shift+Z");
    await expect(canvas).toHaveCount(1);
    await page.evaluate(() =>
      addEventListener(
        "pointerdown",
        () =>
          Object.assign(window, {
            boxesAtPress: document.querySelectorAll(".tl-clip[data-clip]")
              .length,
          }),
        { capture: true, once: true },
      ),
    );
    // Sent as one batch, so the press reaches the page within the two frames of the handoff.
    const cdp = await page.context().newCDPSession(page);
    const key = { key: "=", code: "Equal", windowsVirtualKeyCode: 187 };
    const mouse = {
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    } as const;
    await Promise.all([
      cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        modifiers: 2,
        ...key,
      }),
      cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        modifiers: 2,
        ...key,
      }),
      cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse }),
      cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse }),
    ]);
    await cdp.detach();
    expect(await page.evaluate(() => Reflect.get(window, "boxesAtPress"))).toBe(
      fit.boxes,
    );
    await expect(grid.locator('[data-clip-outline="talk-7"]')).toBeVisible();
    await expect(body).toHaveCount(1);
    await expect(canvas).toHaveCount(0);
    expect(await boxes.count()).toBeGreaterThan(fit.boxes);
  },
);

test(
  "a zoom key shows newly readable names on its first frame",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    const project = await timelineWorkload(request, 1000);
    await page.goto(`/#project/${project.id}`);
    await waitForTimelineBodies(page);
    await page.keyboard.press("Control+4");

    for (let step = 0; step < 7; step++) {
      const first = await firstFrameAfterKey(page, "talk-7");
      await page.keyboard.press("Control+Equal");
      await first();
    }
    const before = await page.evaluate(zoomShown, "talk-7");
    expect(before.name).toBeNull();

    const frame = await firstFrameAfterKey(page, "talk-7");
    await page.keyboard.press("Control+Equal");
    const first = await frame();
    expect(first.name).toBe("talk.mp4");
    expect(Number(first.ppf)).toBeCloseTo(Number(before.ppf) * 1.5);
    expect(await page.evaluate(zoomShown, "talk-7")).toMatchObject({
      name: first.name,
      left: first.left,
      width: first.width,
    });
  },
);
