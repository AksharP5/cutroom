import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { seekFrame } from "./position-helpers";
import { expect, test } from "./fixtures";

/** Three 3-second shots on V1, a card on V2 at 9 s, and markers at 1 s and 5 s. */
async function open(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Resolve keys" },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const shots = [1, 2, 3].map(
    (n) =>
      `<div id="shot-${n}" class="clip" data-start="${(n - 1) * 3}" data-duration="3" data-track-index="0">Shot ${n}</div>`,
  );
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)>[\s\S]*<\/main>/,
      `<main$1>\n${shots.join("\n")}\n<div id="card" class="clip" data-start="9" data-duration="3" data-track-index="1">Card</div>\n</main>`,
    ),
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  const mark = async (...markers: { frame: number; name: string }[]) => {
    const response = await request.post(`${api}/commands`, {
      data: {
        expectedRevision: (await read()).revision,
        commands: markers.map((marker) => ({ ...marker, type: "setMarker" })),
      },
    });
    expect(response.status(), await response.text()).toBe(200);
  };
  await mark({ frame: 30, name: "One" }, { frame: 150, name: "Five" });
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(4);
  const clip = async (id: string) => {
    const found = (await read()).timeline.clips.find((item) => item.id === id);
    return found && [found.track, found.start, found.duration];
  };
  return {
    clip,
    mark,
    select: (id: string) =>
      timeline
        .locator(`[data-clip="${id}"]`)
        .click({ position: { x: 20, y: 10 } }),
    clock: page.getByRole("button", { name: /^Current time/ }),
    notice: page.getByRole("status"),
  };
}

test(", and . nudge the selected clip a frame, overwriting its neighbour, each one undo step", async ({
  page,
  request,
}) => {
  const { clip, select } = await open(page, request);
  await select("shot-2");
  await page.keyboard.press(".");
  await expect.poll(() => clip("shot-2")).toEqual([0, 91, 90]);
  await expect.poll(() => clip("shot-3")).toEqual([0, 181, 89]);
  await page.keyboard.press("Control+z");
  await expect.poll(() => clip("shot-3")).toEqual([0, 180, 90]);
  await expect.poll(() => clip("shot-2")).toEqual([0, 90, 90]);
  await expect(
    page.getByRole("textbox", { name: "Start", exact: true }),
  ).toHaveValue("00:00:03:00");
  await page.keyboard.press("Shift+Comma");
  await expect.poll(() => clip("shot-2")).toEqual([0, 85, 90]);
  await expect.poll(() => clip("shot-1")).toEqual([0, 0, 85]);
  await page.keyboard.press(",");
  await expect.poll(() => clip("shot-2")).toEqual([0, 84, 90]);
});

test("a held nudge saves after a keyup without a code when Shift already ended", async ({
  page,
  request,
}) => {
  const { clip, mark, select } = await open(page, request);
  const readMotion = () =>
    page.waitForResponse(
      (response) => response.url().includes("/motion?") && response.ok(),
    );
  const initialMotion = readMotion();
  await select("shot-2");
  await initialMotion;
  const saved = page.waitForRequest(
    (event) => event.method() === "POST" && event.url().endsWith("/commands"),
  );
  await page.keyboard.down("Shift");
  await page.keyboard.down("Period");
  // A file change updates the Inspector while the user's key is still held.
  await mark({ frame: 45, name: "Outside" });
  await expect(
    page.getByRole("button", { name: "Marker Outside" }),
  ).toBeVisible();
  await page.keyboard.down("Period");
  await page.keyboard.down("Period");
  await page.keyboard.up("Shift");
  expect(await clip("shot-2")).toEqual([0, 90, 90]);
  const refreshedMotion = readMotion();
  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "." })),
  );
  expect((await saved).postDataJSON()).toMatchObject({
    label: "Moved 15 frames right",
    commands: [{ type: "move", by: 15 }],
  });
  await expect.poll(() => clip("shot-2")).toEqual([0, 105, 90]);
  await refreshedMotion;
  await page.keyboard.up("Period");
});

test("Alt+Up and Alt+Down move the selected clip between video tracks and say when there is none", async ({
  page,
  request,
}) => {
  const { clip, select } = await open(page, request);
  // The card is on the top video track already. A refusal is the engine's reason, as W's is.
  await select("card");
  await page.keyboard.press("Alt+ArrowUp");
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toHaveText("No track above the selected clips", { useInnerText: true });
  await expect(page.locator(".toast")).toHaveCount(0);
  await select("shot-1");
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(() => clip("shot-1")).toEqual([1, 0, 90]);
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => clip("shot-1")).toEqual([0, 0, 90]);
});

test("a refusal shown while an earlier edit is saving stays after that edit lands", async ({
  page,
  request,
}) => {
  const { clip, select } = await open(page, request);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    await held;
    await route.continue();
  });
  await select("shot-1");
  await page.keyboard.press("Alt+ArrowUp");
  // While the move is saving, the card cannot go up: it is on the top video track.
  await select("card");
  await page.keyboard.press("Alt+ArrowUp");
  const refusal = page.locator(".viewer-hud[data-visible][data-refusal]");
  await expect(refusal).toHaveText("No track above the selected clips", {
    useInnerText: true,
  });
  await expect(page.locator(".toast")).toHaveCount(0);
  // The move's reply is followed by a history read; the refusal must outlive both.
  const settled = page.waitForResponse(
    (response) =>
      response.url().endsWith("/history") &&
      response.request().method() === "GET",
  );
  release();
  await settled;
  await expect.poll(() => clip("shot-1")).toEqual([1, 0, 90]);
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
  await expect(refusal).toHaveText("No track above the selected clips", {
    useInnerText: true,
  });
});

test("Shift+Up and Shift+Down go to the previous and next marker", async ({
  page,
  request,
}) => {
  const { clock, notice } = await open(page, request);
  await seekFrame(page, 0);
  await page.locator(".edit-timeline").focus();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(clock).toHaveText("00:00:01:00");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(clock).toHaveText("00:00:05:00");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(notice).toContainText("No marker after the playhead.");
  await expect(clock).toHaveText("00:00:05:00");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(clock).toHaveText("00:00:01:00");
});

test("Ctrl+D types a new duration into the inspector, and R says when a clip has no speed", async ({
  page,
  request,
}) => {
  const { clip, select, notice } = await open(page, request);
  await page.keyboard.press("Control+d");
  await expect(notice).toContainText("Select one clip to change its duration.");
  await select("shot-3");
  await page.keyboard.press("Control+d");
  const duration = page
    .getByRole("complementary", { name: "Inspector" })
    .getByRole("textbox", { name: "Duration", exact: true });
  await expect(duration).toBeFocused();
  await page.keyboard.type("00:00:02:00");
  await page.keyboard.press("Enter");
  await expect.poll(() => clip("shot-3")).toEqual([0, 180, 60]);
  await select("shot-1");
  await page.keyboard.press("r");
  await expect(notice).toContainText("This clip has no speed to change.");
});

test("preset keys Cutroom lacks say so instead of nothing", async ({
  page,
  request,
}) => {
  const { select, notice } = await open(page, request);
  await select("shot-1");
  await page.keyboard.press("F1");
  await expect(
    notice.filter({ hasText: "Shortcut not yet supported" }),
  ).toHaveCount(0);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(
    notice.filter({ hasText: "Shortcut not yet supported" }),
  ).toHaveCount(0);
  await page.keyboard.press("Control+F1");
  await expect(notice).toContainText("Shortcut not yet supported (Ctrl+F1).");
});

test("= opens the clock for a typed time, so its digits go to the clock instead of the keys", async ({
  page,
  request,
}) => {
  const { clock, notice } = await open(page, request);
  await page.keyboard.press("=");
  const entry = page.getByRole("textbox", { name: "Go to time" });
  await expect(entry).toBeFocused();
  await page.keyboard.type("1");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("115");
  await expect(entry).toHaveValue("00:00:01:15");
  await page.keyboard.type("000000412");
  await expect(entry).toHaveValue("00:00:04:12");
  await page.keyboard.press("Enter");
  await expect(clock).toHaveText("00:00:04:12");
  await expect(entry).toHaveCount(0);
  await expect(
    notice.filter({ hasText: "Shortcut not yet supported" }),
  ).toHaveCount(0);
});

test("paste a time into the clock, correct the last digit and seek", async ({
  page,
  request,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { clock } = await open(page, request);
  await clock.click();
  const entry = page.getByRole("textbox", { name: "Go to time" });
  const paste = async (text: string) => {
    await page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await page.keyboard.press("Control+v");
  };
  await paste("00:00:07:18");
  await expect(entry).toHaveValue("00:00:07:18");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("3");
  await paste("take 4");
  await expect(entry).toHaveValue("00:00:07:13");
  await page.keyboard.press("Enter");
  await expect(clock).toHaveText("00:00:07:13");
});

test("Shift+/ plays around the clip under the playhead, not the selection, and says when there is none", async ({
  page,
  request,
}) => {
  const { clip, clock, notice, select } = await open(page, request);
  await select("shot-1");
  await seekFrame(page, 120);
  await page.keyboard.press("Shift+Slash");
  await expect(clock).toHaveText(/^00:00:0[12]:/);
  await expect(clock).toHaveText("00:00:04:00", { timeout: 20_000 });
  await select("shot-2");
  await page.keyboard.press("x");
  await expect.poll(() => clip("shot-2")).toBeUndefined();
  await seekFrame(page, 120);
  await page.keyboard.press("Shift+Slash");
  await expect(notice).toContainText("No clip under the playhead.");
  await expect(clock).toHaveText("00:00:04:00");
});

test.describe("in a narrow bar", () => {
  test.use({ leftLayout: "focus", viewport: { width: 800, height: 600 } });

  test("typing a full time keeps the view switch where it was, clear of Play", async ({
    page,
    request,
  }) => {
    await open(page, request);
    const views = page.locator(".shell-views");
    const rest = (await views.boundingBox())!;
    await page.keyboard.press("=");
    await page.keyboard.type("01234106");
    await expect(page.getByRole("textbox", { name: "Go to time" })).toHaveValue(
      "01:23:41:06",
    );
    expect((await views.boundingBox())!.x).toBeCloseTo(rest.x, 0);
    const play = (await page
      .getByRole("toolbar", { name: "Transport" })
      .getByRole("button", { name: "Play", exact: true })
      .boundingBox())!;
    expect(rest.x + rest.width).toBeLessThanOrEqual(play.x);
  });
});
