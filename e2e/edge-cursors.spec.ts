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
async function expectSvgCursor(
  locator: Locator,
  expected: { hotspot: string; fallback: string; pathSnippet: string },
) {
  const value = await locator.evaluate(
    (element) => getComputedStyle(element).cursor,
  );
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
  await expectSvgCursor(lanes, {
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
  await expectSvgCursor(lanes, {
    hotspot: "12 12",
    fallback: "e-resize",
    pathSnippet: "M12 5v14M12 5H9M12 19H9M15 12h6",
  });

  // Switching to Trim tool (T) while resting on B's end edge immediately updates to ripple-end.
  await page.keyboard.press("t");
  await expect(lanes).toHaveAttribute("data-cursor", "ripple-end");
  await expectSvgCursor(lanes, {
    hotspot: "14 12",
    fallback: "e-resize",
    pathSnippet: "M14 5v14M14 5h-3M14 19h-3M17 12h5",
  });

  // Trim tool on A's start edge -> ripple-start.
  await page.mouse.move(boxA.x + 2, boxA.y + boxA.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "ripple-start");
  await expectSvgCursor(lanes, {
    hotspot: "10 12",
    fallback: "w-resize",
    pathSnippet: "M10 5v14M10 5h3M10 19h3M2 12h5",
  });

  // Trim tool on cut between A and B -> roll.
  await page.mouse.move(boxB.x + 1, boxB.y + boxB.height / 2);
  await expect(lanes).toHaveAttribute("data-cursor", "roll");
  await expectSvgCursor(lanes, {
    hotspot: "12 12",
    fallback: "col-resize",
    pathSnippet: "M10 5v14M14 5v14",
  });

  // Trim tool on B's body -> slip; on B's name strip -> slide.
  await page.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height - 8);
  await expect(lanes).toHaveAttribute("data-cursor", "slip");
  await expectSvgCursor(lanes, {
    hotspot: "12 12",
    fallback: "ew-resize",
    pathSnippet: "M5 6v12M19 6v12M8 12h8",
  });

  await page.mouse.move(boxB.x + boxB.width / 2, boxB.y + 5);
  await expect(lanes).toHaveAttribute("data-cursor", "slide");
  await expectSvgCursor(lanes, {
    hotspot: "12 12",
    fallback: "ew-resize",
    pathSnippet: "M9.5 7v10M14.5 7v10",
  });

  // Blade tool (B) -> blade cursor on clip, default on empty lane.
  await page.keyboard.press("b");
  await expect(lanes).toHaveAttribute("data-cursor", "blade");
  await expectSvgCursor(lanes, {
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
  await page.getByRole("button", { name: /Media/ }).click();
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
