import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

async function openProject(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Edge cursors", width: 640, height: 360, duration: 10 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x263248:s=640x360:r=30:d=8",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=8",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(project.path, "Clip.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
    body{margin:0;background:black}main{position:relative;width:640px;height:360px}
    video{position:absolute;inset:0;width:100%;height:100%}
    </style></head><body><main id="main" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-duration="10" data-fps="30">
    <video id="a" muted src="Clip.mp4" data-track-index="0" data-start="0" data-duration="2" data-media-start="1"></video>
    <video id="b" muted src="Clip.mp4" data-track-index="0" data-start="2" data-duration="2" data-media-start="3"></video>
    <audio id="music" src="Clip.mp4" data-track-index="1" data-start="0" data-duration="4" data-media-start="0"></audio>
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("[data-clip='a']")).toBeVisible();
  await expect(page.locator("[data-clip='b']")).toBeVisible();
  await expect(page.locator("[data-clip='music']")).toBeVisible();
  return project;
}

/** Parses a computed `cursor: url("data:image/svg+xml,...") x y, fallback` value and validates its 24x24 cased SVG. */
function assertSvgCursorValue(
  value: string,
  expected: { hotspot: string; fallback: string; pathSnippet: string },
) {
  const match = value.match(
    /^url\("data:image\/svg\+xml,((?:\\"|[^"])+)"\)\s+(\d+\s+\d+),\s*([a-z-]+)$/,
  );
  expect(match, `expected custom SVG cursor, got: ${value}`).not.toBeNull();
  const [, rawSvg, hotspot, fallback] = match!;
  expect(hotspot).toBe(expected.hotspot);
  expect(fallback).toBe(expected.fallback);
  const svg = decodeURIComponent(rawSvg!.replace(/\\"/g, '"'));
  expect(svg).toContain('width="24"');
  expect(svg).toContain('height="24"');
  expect(svg).toContain('stroke="black" stroke-width="4"');
  expect(svg).toContain('stroke="white" stroke-width="1.6"');
  expect(svg).toContain(expected.pathSnippet);
}

async function expectSvgCursor(
  locator: Locator,
  expected: { hotspot: string; fallback: string; pathSnippet: string },
) {
  const value = await locator.evaluate(
    (element) => getComputedStyle(element).cursor,
  );
  assertSvgCursorValue(value, expected);
}

test("timeline and scrub surfaces show the exact cursor for every drag, tool, locked track and zero layout reads on hover", async ({
  page,
  request,
}) => {
  await openProject(page, request);
  const lanes = page.locator(".tl-lanes");
  const clipA = page.locator("[data-clip='a']");
  const clipB = page.locator("[data-clip='b']");
  const music = page.locator("[data-clip='music']");
  const boxA = (await clipA.boundingBox())!;
  const boxB = (await clipB.boundingBox())!;
  const boxMusic = (await music.boundingBox())!;

  // Select tool (A): trim-start and trim-end on clip edges.
  await page.keyboard.press("a");
  await page.mouse.move(boxA.x + 2, boxA.y + boxA.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "trim-start");
  await expectSvgCursor(clipA, {
    hotspot: "12 12",
    fallback: "w-resize",
    pathSnippet: "M12 5v14M12 5h3M12 19h3M3 12h6",
  });

  // Active trim-start drag keeps its cursor even when the pointer leaves the clip vertically.
  await page.mouse.down();
  await page.mouse.move(boxA.x + 20, boxMusic.y + boxMusic.height + 20, {
    steps: 4,
  });
  await expect(lanes).toHaveAttribute("data-cursor", "trim-start");
  await page.keyboard.press("Escape");
  await page.mouse.up();

  await page.mouse.move(boxB.x + boxB.width - 2, boxB.y + boxB.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "trim-end");
  await expectSvgCursor(clipB, {
    hotspot: "12 12",
    fallback: "e-resize",
    pathSnippet: "M12 5v14M12 5H9M12 19H9M15 12h6",
  });

  // Switching to Trim tool (T) while resting on B's end edge immediately updates to ripple-end.
  await page.keyboard.press("t");
  await expect(lanes).toHaveAttribute("data-cursor", "ripple-end");
  await expectSvgCursor(clipB, {
    hotspot: "14 12",
    fallback: "e-resize",
    pathSnippet: "M14 5v14M14 5h-3M14 19h-3M17 12h5",
  });

  // Trim tool on A's start edge -> ripple-start.
  await page.mouse.move(boxA.x + 2, boxA.y + boxA.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "ripple-start");
  await expectSvgCursor(clipA, {
    hotspot: "10 12",
    fallback: "w-resize",
    pathSnippet: "M10 5v14M10 5h3M10 19h3M2 12h5",
  });

  // Trim tool on cut between A and B -> roll.
  await page.mouse.move(boxB.x + 1, boxB.y + boxB.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "roll");
  await expectSvgCursor(clipB, {
    hotspot: "12 12",
    fallback: "col-resize",
    pathSnippet: "M10 5v14M14 5v14",
  });

  // Trim tool on B's body -> slip; on B's name strip -> slide.
  await page.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height - 8);
  await expect(lanes).toHaveAttribute("data-cursor", "slip");
  await expectSvgCursor(clipB, {
    hotspot: "12 12",
    fallback: "ew-resize",
    pathSnippet: "M5 6v12M19 6v12M8 12h8",
  });

  await page.mouse.move(boxB.x + boxB.width / 2, boxB.y + 5);
  await expect(lanes).toHaveAttribute("data-cursor", "slide");
  await expectSvgCursor(clipB, {
    hotspot: "12 12",
    fallback: "ew-resize",
    pathSnippet: "M9.5 7v10M14.5 7v10",
  });

  // Blade tool (B) -> blade cursor on clip, default on empty lane.
  await page.keyboard.press("b");
  await expect(lanes).toHaveAttribute("data-cursor", "blade");
  await expectSvgCursor(clipB, {
    hotspot: "12 16",
    fallback: "crosshair",
    pathSnippet: "M12 9v13M9 2h6v5l-3 2-3-2z",
  });

  // Gain cursor on audio volume line and track-height resize handle.
  await page.keyboard.press("a");
  const mixSvg = (await page
    .locator("[data-clip-mix='music'] svg")
    .boundingBox())!;
  const gainY = mixSvg.y + mixSvg.height / 2 - 3;
  await page.mouse.move(boxMusic.x + boxMusic.width / 2, gainY);
  await expect(lanes).toHaveAttribute("data-cursor", "gain");
  await expectSvgCursor(lanes, {
    hotspot: "12 12",
    fallback: "ns-resize",
    pathSnippet: "M12 3v18M9 6l3-3 3 3M9 18l3 3 3-3M7 12h10",
  });
  await expectSvgCursor(page.locator(".tl-track-resize").first(), {
    hotspot: "12 12",
    fallback: "ns-resize",
    pathSnippet: "M12 3v18M9 6l3-3 3 3M9 18l3 3 3-3M7 12h10",
  });

  // Scrub cursor on ruler, programme rail, and source viewer scrub strip.
  await expectSvgCursor(page.locator(".tl-ruler"), {
    hotspot: "12 8",
    fallback: "default",
    pathSnippet: "M12 8v14M8 2h8v3l-4 3-4-3z",
  });
  const rail = page.locator(".programme-rail");
  if ((await rail.count()) > 0) {
    await expectSvgCursor(rail, {
      hotspot: "12 8",
      fallback: "default",
      pathSnippet: "M12 8v14M8 2h8v3l-4 3-4-3z",
    });
  }
  await page.getByRole("button", { name: "Media", exact: true }).click();
  await page.getByText("Clip.mp4").first().dblclick();
  const sourceScrub = page.locator(".edit-scrub").first();
  await expect(sourceScrub).toBeVisible();
  await expectSvgCursor(sourceScrub, {
    hotspot: "12 8",
    fallback: "default",
    pathSnippet: "M12 8v14M8 2h8v3l-4 3-4-3z",
  });

  // Move (grabbing) and refused (not-allowed) stay system cursors.
  await page.mouse.move(boxA.x + boxA.width / 2, boxA.y + boxA.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    boxA.x + boxA.width / 2 + 24,
    boxA.y + boxA.height / 2,
    {
      steps: 4,
    },
  );
  await expect(lanes).toHaveAttribute("data-cursor", "move");
  await expect(lanes).toHaveCSS("cursor", "grabbing");
  // Dragging a video clip onto the audio track refuses the drop with not-allowed.
  await page.mouse.move(
    boxA.x + boxA.width / 2 + 24,
    boxMusic.y + boxMusic.height / 2,
    { steps: 4 },
  );
  await expect(lanes).toHaveAttribute("data-refused", "");
  await expect(lanes).toHaveCSS("cursor", "not-allowed");
  await page.keyboard.press("Escape");
  await page.mouse.up();

  // Locked track never claims trim or gain.
  await page.getByRole("button", { name: "Lock V1", exact: true }).click();
  await page.mouse.move(boxA.x + 2, boxA.y + boxA.height / 2);
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.keyboard.press("t");
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.getByRole("button", { name: "Lock V1", exact: true }).click();
  await page.keyboard.press("a");
  await page.getByRole("button", { name: "Lock A1", exact: true }).click();
  await page.mouse.move(boxMusic.x + boxMusic.width / 2, gainY);
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.getByRole("button", { name: "Lock A1", exact: true }).click();

  // Zero layout reads during pointermove across clips and empty lanes.
  const layoutReads = await page.evaluate(
    ({ a, b }) => {
      let reads = 0;
      const origRect = Element.prototype.getBoundingClientRect;
      const origPoint = Document.prototype.elementFromPoint;
      const clipElA = document.querySelector<HTMLElement>("[data-clip='a']")!;
      const clipElB = document.querySelector<HTMLElement>("[data-clip='b']")!;
      const lanesEl = document.querySelector<HTMLElement>(".tl-lanes")!;
      Element.prototype.getBoundingClientRect = function (...args) {
        reads += 1;
        return origRect.apply(this, args);
      };
      Document.prototype.elementFromPoint = function (...args) {
        reads += 1;
        return origPoint.apply(this, args);
      };
      try {
        for (const [target, clientX, clientY] of [
          [clipElA, a.x + 2, a.y + a.height / 2],
          [clipElA, a.x + a.width / 2, a.y + a.height / 2],
          [clipElB, b.x + b.width - 2, b.y + b.height / 2],
          [lanesEl, b.x + b.width + 40, b.y + b.height / 2],
        ] as const) {
          target.dispatchEvent(
            new PointerEvent("pointermove", {
              bubbles: true,
              clientX,
              clientY,
            }),
          );
        }
      } finally {
        Element.prototype.getBoundingClientRect = origRect;
        Document.prototype.elementFromPoint = origPoint;
      }
      return reads;
    },
    { a: boxA, b: boxB },
  );
  expect(layoutReads).toBe(0);
});

test("blade ignores empty pixel below clips, stationary hover clears on scroll/cancel/Shift, and audio controls never override cursor", async ({
  page,
  request,
}) => {
  await openProject(page, request);
  const lanes = page.locator(".tl-lanes");
  const clipA = page.locator("[data-clip='a']");
  const clipB = page.locator("[data-clip='b']");
  const music = page.locator("[data-clip='music']");
  const boxA = (await clipA.boundingBox())!;
  const boxB = (await clipB.boundingBox())!;
  const boxMusic = (await music.boundingBox())!;

  // 1. Blade clicking the empty 1 px below a clip must not split it or show blade cursor.
  const clipCountBefore = await page.locator("[data-clip]").count();
  await page.keyboard.press("b");
  const belowX = boxA.x + boxA.width / 2;
  const belowY = boxA.y + boxA.height + 0.5;
  await page.mouse.move(belowX, belowY);
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.mouse.click(belowX, belowY);
  await expect(page.locator("[data-clip]")).toHaveCount(clipCountBefore);

  // 2. Shift held over a clip edge clears trim/ripple cursor; releasing Shift restores it.
  await page.keyboard.press("a");
  await page.mouse.move(boxA.x + 2, boxA.y + boxA.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "trim-start");
  await page.keyboard.down("Shift");
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await expect(clipA).toHaveCSS("cursor", "auto");
  await page.keyboard.up("Shift");
  await expect(lanes).toHaveAttribute("data-cursor", "trim-start");

  await page.keyboard.press("t");
  await page.mouse.move(boxB.x + boxB.width - 2, boxB.y + boxB.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "ripple-end");
  await page.keyboard.down("Shift");
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.keyboard.up("Shift");
  await expect(lanes).toHaveAttribute("data-cursor", "ripple-end");

  // 3. Canceling a drag over empty space clears the cursor.
  await page.keyboard.press("a");
  await page.mouse.move(boxA.x + 2, boxA.y + boxA.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "trim-start");
  await page.mouse.down();
  await page.mouse.move(boxB.x + boxB.width + 60, boxA.y + boxA.height / 2, {
    steps: 4,
  });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(lanes).not.toHaveAttribute("data-cursor");

  // 4. Audio controls: Blade over a volume point shows blade cursor on the actual hit element,
  //    and locked fade handles / volume points never re-enable pointer-events on hover.
  const mixSvg = (await page
    .locator("[data-clip-mix='music'] svg")
    .boundingBox())!;
  const gainX = boxMusic.x + boxMusic.width / 2;
  const gainY = mixSvg.y + mixSvg.height / 2 - 3;
  // Add a volume point on music via Alt+click on the gain line.
  await page.mouse.move(gainX, gainY);
  await expect(lanes).toHaveAttribute("data-cursor", "gain");
  await page.keyboard.down("Alt");
  await page.mouse.click(gainX, gainY);
  await page.keyboard.up("Alt");
  const volPoint = page.locator("[data-clip-mix='music'] .tl-volume-point");
  await expect(volPoint).toHaveCount(1);
  const pointBox = (await volPoint.boundingBox())!;
  const pointX = pointBox.x + pointBox.width / 2;
  const pointY = pointBox.y + pointBox.height / 2;

  // With Blade armed, hovering the volume point resolves the blade cursor on elementFromPoint.
  await page.keyboard.press("b");
  await page.mouse.move(pointX, pointY);
  await expect(lanes).toHaveAttribute("data-cursor", "blade");
  const bladeUnderCursor = await page.evaluate(
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el ? getComputedStyle(el).cursor : "";
    },
    { x: pointX, y: pointY },
  );
  assertSvgCursorValue(bladeUnderCursor, {
    hotspot: "12 16",
    fallback: "crosshair",
    pathSnippet: "M12 9v13M9 2h6v5l-3 2-3-2z",
  });

  // Switch back to Select and record the fade handle position before locking A1.
  await page.keyboard.press("a");
  await page.mouse.move(boxMusic.x + 20, boxMusic.y + boxMusic.height / 2);
  const fadeHandle = page
    .locator("[data-clip-mix='music'] .tl-fade-handle[data-mix='fadeIn']")
    .first();
  await expect(fadeHandle).toBeVisible();
  const fadeBox = (await fadeHandle.boundingBox())!;
  const fadeX = fadeBox.x + fadeBox.width / 2;
  const fadeY = fadeBox.y + fadeBox.height / 2;

  // Lock A1: hovering the fade handle and volume point must not hit audio controls or advertise edits.
  const lockA1 = page.getByRole("button", { name: "Lock A1", exact: true });
  await lockA1.click();
  await expect(lockA1).toHaveAttribute("aria-pressed", "true");
  for (const [x, y] of [
    [fadeX, fadeY],
    [pointX, pointY],
  ] as const) {
    await page.mouse.move(x, y);
    await expect(lanes).not.toHaveAttribute("data-cursor");
    const hit = await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return {
          cursor: el ? getComputedStyle(el).cursor : "",
          isControl: !!el?.closest(
            ".tl-fade-handle, .tl-volume-point, .tl-gain",
          ),
        };
      },
      { x, y },
    );
    expect(hit.isControl).toBe(false);
    expect(hit.cursor).not.toBe("ew-resize");
    expect(hit.cursor).not.toBe("move");
  }
  await lockA1.click();
  await expect(lockA1).toHaveAttribute("aria-pressed", "false");

  // 4b. The unlocked point is already a hit target before the pointer returns to it.
  expect(
    await volPoint.evaluate(
      (point, { x, y }) => document.elementFromPoint(x, y) === point,
      { x: pointX, y: pointY },
    ),
  ).toBe(true);
  await page.keyboard.press("a");
  await page.mouse.move(pointX, pointY);
  await expect(lanes).toHaveAttribute("data-cursor", "point");
  expect(
    await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el ? getComputedStyle(el).cursor : "";
      },
      { x: pointX, y: pointY },
    ),
  ).toBe("move");
  // Shift clears the move cursor on the point itself.
  await page.keyboard.down("Shift");
  await expect(lanes).not.toHaveAttribute("data-cursor");
  expect(
    await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el ? getComputedStyle(el).cursor : "";
      },
      { x: pointX, y: pointY },
    ),
  ).not.toBe("move");
  await page.keyboard.up("Shift");
  await expect(lanes).toHaveAttribute("data-cursor", "point");

  // 4c. Alt+wheel zooming and horizontal scrolling over a gain curve keep the gain cursor
  //     without requiring pointer movement.
  const scrollGainX = boxMusic.x + boxMusic.width * 0.72;
  await page.mouse.move(scrollGainX, gainY);
  await expect(lanes).toHaveAttribute("data-cursor", "gain");
  await page.keyboard.down("Alt");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Alt");
  await expect(lanes).toHaveAttribute("data-cursor", "gain");
  expect(
    await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el ? getComputedStyle(el).cursor : "";
      },
      { x: scrollGainX, y: gainY },
    ),
  ).toContain("ns-resize");
  const scrolledLeft = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".tl-scroll");
    if (!scroller) return 0;
    scroller.scrollLeft += 40;
    return scroller.scrollLeft;
  });
  expect(scrolledLeft).toBeGreaterThan(0);
  await expect(lanes).toHaveAttribute("data-cursor", "gain");
  expect(
    await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el ? getComputedStyle(el).cursor : "";
      },
      { x: scrollGainX, y: gainY },
    ),
  ).toContain("ns-resize");
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".tl-scroll");
    if (scroller) scroller.scrollLeft = 0;
  });

  // 5. Zooming a clip edge out from under a stationary pointer clears the edge cursor without
  //    moving the pointer, Escape preserves live Shift state, and scrolling + switching tools
  //    over empty space does not restore a stale edge cursor.
  await page.keyboard.press("a");
  await page.keyboard.press("Shift+Z");
  const beforeZoomB = (await clipB.boundingBox())!;
  await page.mouse.move(
    beforeZoomB.x + beforeZoomB.width - 2,
    beforeZoomB.y + beforeZoomB.height / 2,
  );
  await expect(lanes).toHaveAttribute("data-cursor", "trim-end");
  // Zoom in with Ctrl+= while stationary: clip widens past the pointer and clears trim-end immediately.
  for (let i = 0; i < 2; i++) await page.keyboard.press("Control+Equal");
  const zoomedB = (await clipB.boundingBox())!;
  expect(zoomedB.width).toBeGreaterThan(beforeZoomB.width);
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.mouse.move(
    zoomedB.x + zoomedB.width - 2,
    zoomedB.y + zoomedB.height / 2,
  );
  await expect(lanes).toHaveAttribute("data-cursor", "trim-end");
  // Holding Shift mid-drag and canceling with Escape must reflect live Shift state (not stale pointer-down state).
  await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.keyboard.up("Shift");
  await expect(lanes).toHaveAttribute("data-cursor", "trim-end");
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".tl-scroll");
    if (scroller) scroller.scrollLeft += 400;
  });
  await expect(lanes).not.toHaveAttribute("data-cursor");
  await page.keyboard.press("t");
  await expect(lanes).not.toHaveAttribute("data-cursor");
});

test("stationary hover lights clips scrolled under empty space and keeps square speed point corners and overhang interactive", async ({
  page,
  request,
}) => {
  const project = await openProject(page, request);
  const lanes = page.locator(".tl-lanes");
  const hover = page.locator(".tl-hover");
  const clipB = page.locator("[data-clip='b']");

  // 1. Add a stepped ("hold") speed ramp on clip b so its points are square and point 0 overhangs clip a.
  const view = (await (
    await request.get(`/api/cutroom/projects/${project.id}/timeline`)
  ).json()) as { revision: string };
  const setSpeed = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: view.revision,
        label: "Add stepped speed ramp",
        commands: [
          {
            type: "setSpeed",
            clipId: "b",
            points: [
              { frame: 0, speed: 1, ease: "hold" },
              { frame: 30, speed: 2, ease: "hold" },
            ],
          },
        ],
      },
    },
  );
  expect(setSpeed.status(), await setSpeed.text()).toBe(200);
  const firstPoint = page.locator(
    "[data-clip-speed='b'] [data-speed-point='0']",
  );
  const midPoint = page.locator("[data-clip-speed='b'] [data-speed-point='1']");
  await expect(firstPoint).toBeVisible();
  await expect(midPoint).toBeVisible();

  // Corner of the square mid point keeps data-cursor="speed" after Blade -> Select and click release.
  const midBox = (await midPoint.boundingBox())!;
  const cornerX = midBox.x + midBox.width - 1;
  const cornerY = midBox.y + 1;
  await page.mouse.move(cornerX, cornerY);
  await expect(lanes).toHaveAttribute("data-cursor", "speed");
  await page.keyboard.press("b");
  await expect(lanes).toHaveAttribute("data-cursor", "blade");
  await page.keyboard.press("a");
  await expect(lanes).toHaveAttribute("data-cursor", "speed");
  await page.mouse.click(cornerX, cornerY);
  await expect(lanes).toHaveAttribute("data-cursor", "speed");

  // Left overhang of the first point (over clip a's right edge) keeps speed cursor, not trim/roll.
  const firstBox = (await firstPoint.boundingBox())!;
  const overhangX = firstBox.x + 1;
  const overhangY = firstBox.y + firstBox.height / 2;
  await page.mouse.move(overhangX, overhangY);
  await expect(lanes).toHaveAttribute("data-cursor", "speed");
  await page.keyboard.press("b");
  await expect(lanes).toHaveAttribute("data-cursor", "blade");
  await page.keyboard.press("a");
  await expect(lanes).toHaveAttribute("data-cursor", "speed");
  await page.mouse.click(overhangX, overhangY);
  await expect(lanes).toHaveAttribute("data-cursor", "speed");

  // 2. Scroll a clip under a pointer resting on empty space (no click) -> clip lights up without moving.
  // Zoom just enough that clip b fits inside the viewport with scrollable room to its right.
  await page.keyboard.press("Shift+Z");
  for (let i = 0; i < 2; i++) await page.keyboard.press("Control+Equal");
  const initialScroll = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".tl-scroll");
    if (!scroller) return 0;
    scroller.scrollLeft = 200;
    return scroller.scrollLeft;
  });
  expect(initialScroll).toBeGreaterThan(80);
  const scrollerBox = (await page.locator(".tl-scroll").boundingBox())!;
  const boxBScrolled = (await clipB.boundingBox())!;
  const emptyX = boxBScrolled.x + boxBScrolled.width + 40;
  expect(emptyX).toBeLessThan(scrollerBox.x + scrollerBox.width - 10);
  const rowY = boxBScrolled.y + boxBScrolled.height / 2;
  await page.mouse.move(emptyX, rowY);
  await expect(hover).toHaveCSS("opacity", "0");
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".tl-scroll");
    if (scroller) scroller.scrollLeft = 0;
  });
  await expect(hover).toHaveCSS("opacity", "1");
});
