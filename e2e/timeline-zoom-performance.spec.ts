import type { APIRequestContext, Page } from "@playwright/test";
import { timelineWorkload } from "../scripts/timeline-performance";
import { test, expect } from "./fixtures";
import {
  timelineClip,
  timelinePick,
  waitForTimelineBodies,
} from "./timeline-picks";

/** Park the playhead inside the clip we follow as the timeline spreads out. */
async function openAtMiddleClip(page: Page, request: APIRequestContext) {
  const project = await timelineWorkload(request, 1000);
  const clip = await timelineClip(request, project.id, "talk-245");
  await page.goto(`/#project/${project.id}`);
  await waitForTimelineBodies(page);
  const { x } = await timelinePick(page, clip);
  const ruler = (await page.locator(".tl-ruler").boundingBox())!;
  await page.mouse.click(x, ruler.y + 12);
  return clip;
}

test(
  "wheel steps out of Fit keep dense clips on the canvas until zoom settles",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    await openAtMiddleClip(page, request);
    const body = page.locator('[data-clip="talk-245"]');
    const canvas = page.locator('[data-clip-description="talk-245"]');
    await expect(canvas).toHaveCount(1);
    const during = await page.locator(".tl-lanes").evaluate(async (lanes) => {
      const { left, width } = lanes.getBoundingClientRect();
      const clientX = Math.round(left + width / 2);
      const frame = () =>
        new Promise((resolve) => requestAnimationFrame(resolve));
      for (let step = 0; step < 3; step++) {
        lanes.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX,
            ctrlKey: true,
            deltaY: -20,
          }),
        );
        await frame();
        await frame();
      }
      return {
        canvas: !!lanes.querySelector('[data-clip-description="talk-245"]'),
        left: lanes.getBoundingClientRect().left,
        start: left,
      };
    });
    expect(during.left).toBeLessThan(during.start);
    expect(during.canvas).toBe(true);
    await expect(body).toHaveCount(1);
    await expect(canvas).toHaveCount(0);
    const settled = await page.evaluate(zoomShown, "talk-245");
    expect(settled.left).toBe(during.left);
  },
);

test(
  "a later wheel zoom out hands the dense clips to the canvas again until it settles",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    await openAtMiddleClip(page, request);
    const body = page.locator('[data-clip="talk-245"]');
    const canvas = page.locator('[data-clip-description="talk-245"]');
    const fit = await page.evaluate(zoomShown, "talk-245");
    const steps = (count: number, deltaY: number) =>
      page.locator(".tl-lanes").evaluate(
        async (lanes, { count, deltaY }) => {
          const { left, width } = lanes.getBoundingClientRect();
          const clientX = Math.round(left + width / 2);
          const frame = () =>
            new Promise((resolve) => requestAnimationFrame(resolve));
          const drawn: boolean[] = [];
          for (let step = 0; step < count; step++) {
            lanes.dispatchEvent(
              new WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                clientX,
                ctrlKey: true,
                deltaY,
              }),
            );
            await frame();
            await frame();
            drawn.push(
              !!lanes.querySelector('[data-clip-description="talk-245"]'),
            );
          }
          return drawn;
        },
        { count, deltaY },
      );

    await steps(5, -20);
    await expect(body).toHaveCount(1);
    await expect(canvas).toHaveCount(0);
    const zoomed = await page.evaluate(zoomShown, "talk-245");

    // Zooming out past what the stretched clips can show, but not back to Fit, lays them out
    // again on the canvas.
    expect(await steps(3, 20)).toContain(true);
    await expect(body).toHaveCount(1);
    await expect(canvas).toHaveCount(0);
    const settled = await page.evaluate(zoomShown, "talk-245");
    expect(Number(settled.ppf)).toBeLessThan(Number(zoomed.ppf));
    expect(Number(settled.ppf)).toBeGreaterThan(Number(fit.ppf));
  },
);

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
  "the hover box stays on the clip under the pointer while a pinch stretches the clips",
  { tag: "@performance" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    const clip = await openAtMiddleClip(page, request);

    /**
     * One pinch step at the pointer and, a frame later, the fingers still moving a little. Then
     * the stretch and hover box in the frame that last step lands: a stretch rests 120 ms after
     * its last step, which a slow frame can outlast.
     */
    const pinch = async () => {
      const { x, y } = await timelinePick(page, clip);
      await page.mouse.move(x, y);
      await expect(page.locator(".tl-hover[data-hover]")).toHaveCount(1);
      return page.locator(".tl-lanes").evaluate(
        async (lanes, { x, y }) => {
          const step = (deltaY: number) =>
            lanes.dispatchEvent(
              new WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                ctrlKey: true,
                deltaY,
              }),
            );
          const frame = () =>
            new Promise((resolve) => requestAnimationFrame(resolve));
          step(-20);
          await frame();
          step(-1);
          await frame();
          const hover = lanes
            .querySelector(".tl-hover")!
            .getBoundingClientRect();
          const box = lanes
            .querySelector('[data-clip="talk-245"]')
            ?.getBoundingClientRect();
          return {
            x,
            stretch:
              lanes.querySelector<HTMLElement>(".tl-scaled")!.style.transform,
            canvas: !!lanes.querySelector('[data-clip-description="talk-245"]'),
            hover: { left: hover.left, right: hover.right },
            box: box && { left: box.left, right: box.right },
          };
        },
        { x, y },
      );
    };

    // Leaving Fit, the canvas still draws the clip.
    const fromFit = await pinch();
    expect(fromFit.stretch).toContain("scaleX");
    expect(fromFit.canvas).toBe(true);
    expect(fromFit.hover.left).toBeLessThanOrEqual(fromFit.x);
    expect(fromFit.hover.right).toBeGreaterThanOrEqual(fromFit.x);

    // Zoomed in, the clip has its own box.
    for (let step = 0; step < 4; step++)
      await page.keyboard.press("Control+Equal");
    await expect(page.locator('[data-clip="talk-245"]')).toHaveCount(1);
    const zoomed = await pinch();
    expect(zoomed.stretch).toContain("scaleX");
    expect(zoomed.hover.left).toBeCloseTo(zoomed.box!.left, 0);
    expect(zoomed.hover.right).toBeCloseTo(zoomed.box!.right, 0);
  },
);
