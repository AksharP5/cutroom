import { expect } from "@playwright/test";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { SPAN } from "../src/client/timeline/math";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import type { Clip } from "../src/shared/timeline/schema";
import { CLIP_GAP, CLIP_GAP_MIN_WIDTH } from "../src/client/timeline/math";

/** A box's first frame and length, from the left and width the timeline gives it in percent. */
export function boxFrames({ left, width }: { left: string; width: string }) {
  const frames = (value: string) =>
    Math.round((Number(/(-?[\d.e+-]+)%/.exec(value)?.[1]) / 100) * SPAN);
  return { start: frames(left), duration: frames(width) };
}

/** Where the timeline draws a clip's box, in frames. */
export const shownFrames = (box: Locator) =>
  box
    .evaluate((element: HTMLElement) => ({
      left: element.style.left,
      width: element.style.width,
    }))
    .then(boxFrames);

export async function readTimeline(
  request: APIRequestContext,
  projectId: string,
) {
  const response = await request.get(
    `/api/cutroom/projects/${projectId}/timeline`,
  );
  if (!response.ok()) throw new Error(await response.text());
  return TimelineViewSchema.parse(await response.json()).timeline;
}

export async function timelineClip(
  request: APIRequestContext,
  projectId: string,
  id: string,
) {
  const clip = (await readTimeline(request, projectId)).clips.find(
    (item) => item.id === id,
  );
  if (!clip) throw new Error(`No timeline clip ${id}`);
  return clip;
}

/** Reads screen coordinates from the displayed lane and time layer, even for canvas-only clips. */
export function timelinePick(
  page: Page,
  clip: Pick<Clip, "track" | "start" | "duration">,
  fraction = 0.5,
) {
  return page.locator(".tl-lanes").evaluate(
    (lanes, { track, start, duration, fraction, gap, gapMinWidth }) => {
      const lane = lanes.querySelector(`.tl-lane[data-row="${track}"]`);
      const scaled = lanes.querySelector(".tl-scaled");
      const grid = lanes.closest<HTMLElement>(".tl-grid");
      if (!lane || !scaled || !grid)
        throw new Error(`No mounted timeline lane ${track}`);
      const laneBounds = lane.getBoundingClientRect();
      const layer = scaled.getBoundingClientRect();
      const ppf =
        layer.width /
        Number(getComputedStyle(scaled).getPropertyValue("--span"));
      const settled = Number(grid.style.getPropertyValue("--ppf"));
      const span = duration * settled;
      const width =
        Math.max(1, span - (span >= gapMinWidth ? gap : 0)) * (ppf / settled);
      const left = layer.left + start * ppf;
      const top = laneBounds.top + 1;
      const bottom = laneBounds.bottom - 2;
      return {
        x: left + fraction * width,
        y: (top + bottom) / 2,
        left,
        right: left + width,
        end: left + duration * ppf,
        top,
        bottom,
        ppf,
      };
    },
    {
      track: clip.track,
      start: clip.start,
      duration: clip.duration,
      fraction,
      gap: CLIP_GAP,
      gapMinWidth: CLIP_GAP_MIN_WIDTH,
    },
  );
}

export async function waitForTimelineBodies(page: Page) {
  await page.waitForFunction(
    () => {
      const canvas = document.querySelector<HTMLCanvasElement>(
        ".tl-grid .tl-bodies",
      );
      if (!canvas?.style.width || !document.querySelector(".tl-lane[data-row]"))
        return false;
      const width = Math.floor(canvas.width / 2);
      const pixels = canvas
        .getContext("2d")
        ?.getImageData(0, 0, width, Math.min(160, canvas.height)).data;
      return pixels?.some((value, index) => index % 4 === 3 && value > 0);
    },
    undefined,
    { polling: 250 },
  );
}

/**
 * Fits the timeline and parks the playhead at its start, as a project first opens. A project
 * opened again comes back at the playhead, zoom and scroll it was left at.
 */
export async function showWholeTimeline(page: Page) {
  await page.getByRole("slider", { name: "Zoom", exact: true }).dblclick();
  await page.keyboard.press("Control+4");
  await page.keyboard.press("Home");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:00:00",
  );
}
