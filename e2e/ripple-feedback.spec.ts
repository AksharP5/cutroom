import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema, SourceSchema } from "../src/shared/project";
import {
  EDIT_HISTORY_HEADER,
  TimelineViewSchema,
} from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { startMediaDrag } from "./media-drag";
import { menuRow, readRow } from "./menus";

async function open(page: Page, request: APIRequestContext, extra = "") {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Ripple feedback" },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>body{margin:0;background:#171717;color:white;font-family:sans-serif}.clip{position:absolute;left:10%;top:40%;font-size:72px}</style></head><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="40" data-fps="30">
    <div id="shot" class="clip" data-label="Project title" data-start="0" data-duration="30" data-track-index="0">Every edit has a consequence<br>Second line stays out of the timeline</div>
    <div id="after" class="clip" data-label="End title" data-start="30" data-duration="10" data-track-index="0">A clear finish</div>${extra}
    </main></body></html>`,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="shot"]')).toBeVisible();
  const seek = async (digits: string) => {
    await page.getByRole("button", { name: /^Current time/ }).click();
    await page.getByLabel("Go to time").pressSequentially(digits);
    await page.keyboard.press("Enter");
  };
  return { project, base, read, seek };
}

const otherTracks = Array.from(
  { length: 5 },
  (_, i) =>
    `<div id="other-${i}" class="clip" data-label="Title ${i + 1}" data-start="${i + 2}" data-duration="2" data-track-index="${i + 1}">Title text ${i + 1}</div>`,
).join("");

/**
 * Marks In at `from` and Out at `to` with I and O and waits for both to save, so a later Shift+X
 * takes that range off every auto-select track, the edit that still names whole clips it removes.
 */
async function markRange(
  page: Page,
  seek: (digits: string) => Promise<void>,
  read: () => Promise<{ timeline: { range: { out: number | null } } }>,
  from: string,
  to: string,
) {
  await seek(from);
  await page.keyboard.press("i");
  await seek(to);
  await page.keyboard.press("o");
  await expect
    .poll(async () => (await read()).timeline.range.out)
    .not.toBeNull();
}

/**
 * What the first frame drawn after the next key shows: where `id` is and the seam marks. Call
 * before the key; the returned function waits for that frame.
 */
const firstFrameAfterKey = async (page: Page, id: string) => {
  await page.evaluate((id) => {
    const frame = new Promise((resolve) => {
      const key = (event: KeyboardEvent) => {
        // Ctrl+Z's Control comes first and changes nothing.
        if (["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
        removeEventListener("keydown", key, true);
        requestAnimationFrame(() =>
          resolve({
            left: document
              .querySelector(`[data-clip="${id}"]`)!
              .getBoundingClientRect().left,
            seams: [...document.querySelectorAll<HTMLElement>(".tl-seam")].map(
              (seam) => ({
                row: seam.dataset.seam!,
                opacity: Number(getComputedStyle(seam).opacity),
              }),
            ),
          }),
        );
      };
      addEventListener("keydown", key, true);
    });
    Object.assign(window, { firstFrame: frame });
  }, id);
  return () =>
    page.evaluate(
      () =>
        Reflect.get(window, "firstFrame") as Promise<{
          left: number;
          seams: { row: string; opacity: number }[];
        }>,
    );
};
const seamOpacity = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".tl-seam")].map((seam) =>
      Number(getComputedStyle(seam).opacity),
    ),
  );

test("Shift+X and its Undo land in the first frame, with a seam on the lane they cut", async ({
  page,
  request,
}) => {
  const { read } = await open(page, request);
  const shot = page.locator('[data-clip="shot"]');
  const cut = (await shot.boundingBox())!.x;
  const end = (await page.locator('[data-clip="after"]').boundingBox())!.x;
  await shot.click();

  let frame = await firstFrameAfterKey(page, "after");
  await page.keyboard.press("Shift+X");
  const ripple = await frame();
  // The clip after the cut is where the edit puts it on the first frame drawn: nothing slides.
  expect(Math.abs(ripple.left - cut)).toBeLessThan(1);
  expect(ripple.seams).toEqual([{ row: "0", opacity: 0.7 }]);
  // The mark goes once it has faded.
  await expect(page.locator(".tl-seam")).toHaveCount(0);

  // Once the edit has saved, the editor knows what Undo takes back and shows it at the press.
  await expect
    .poll(async () => (await read()).timeline.clips.map(({ id }) => id))
    .toEqual(["after"]);
  await expect
    .poll(async () => (await readRow(page, "Project", /^Undo/)).label)
    .toMatch(/Ripple delete/);
  frame = await firstFrameAfterKey(page, "after");
  await page.keyboard.press("Control+z");
  const undo = await frame();
  expect(Math.abs(undo.left - end)).toBeLessThan(1);
  expect(undo.seams).toEqual([{ row: "0", opacity: 0.7 }]);
});

/**
 * The seam's opacity 120 ms and 240 ms into the fade of the next seam drawn. The fade is read
 * and ended as it starts, since it is shorter than a round trip on a loaded machine.
 */
const nextSeamFade = async (page: Page) => {
  await page.evaluate(() => {
    const fade = new Promise((resolve) => {
      const started = (event: AnimationEvent) => {
        const seam = event.target as HTMLElement;
        const [animation] = seam.getAnimations();
        if (!seam.classList.contains("tl-seam") || !animation) return;
        removeEventListener("animationstart", started, true);
        animation.pause();
        const at = (time: number) => {
          animation.currentTime = time;
          return Number(getComputedStyle(seam).opacity);
        };
        resolve({ halfway: at(120), end: at(240) });
        animation.finish();
      };
      addEventListener("animationstart", started, true);
    });
    Object.assign(window, { seamFade: fade });
  });
  return () =>
    page.evaluate(
      () =>
        Reflect.get(window, "seamFade") as Promise<{
          halfway: number;
          end: number;
        }>,
    );
};

test("the seam fades out over 240 ms, and with reduced motion holds, then goes", async ({
  page,
  request,
}) => {
  await open(page, request);
  await page.locator('[data-clip="shot"]').click();
  let read = await nextSeamFade(page);
  await page.keyboard.press("Delete");
  const fade = await read();
  expect(fade.halfway).toBeGreaterThan(0);
  expect(fade.halfway).toBeLessThan(0.7);
  expect(fade.end).toBe(0);
  await expect(page.locator(".tl-seam")).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  read = await nextSeamFade(page);
  await page.keyboard.press("Control+z");
  await expect(page.locator('[data-clip="shot"]')).toBeVisible();
  expect(await read()).toEqual({ halfway: 0.7, end: 0 });
});

test("an Undo pressed while the edit saves marks the lane it gives back", async ({
  page,
  request,
}) => {
  const { base, read } = await open(page, request);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${base}/commands`, async (route) => {
    await held;
    await route.continue();
  });
  const shot = page.locator('[data-clip="shot"]');
  await shot.click();
  await page.keyboard.press("Delete");
  await expect(shot).toHaveCount(0);
  // The delete's own seam fades while its save is still held.
  await page.waitForTimeout(400);
  await expect(page.locator(".tl-seam")).toHaveCount(0);

  const frame = await firstFrameAfterKey(page, "after");
  await page.keyboard.press("Control+z");
  expect((await frame()).seams).toEqual([{ row: "0", opacity: 0.7 }]);
  await expect(shot).toBeVisible();

  release();
  await expect
    .poll(async () => (await read()).timeline.clips.map(({ id }) => id))
    .toEqual(["shot", "after"]);
  await expect(shot).toBeVisible();
});

test("a held nudge marks where the clip lands at each step", async ({
  page,
  request,
}) => {
  await open(page, request);
  const after = page.locator('[data-clip="after"]');
  await after.click();
  // At Fit a frame is about a pixel, so a mark left at the first step would be 2 px off.
  for (let repeat = 0; repeat < 3; repeat++) await page.keyboard.down("Period");
  const { clip, seam } = await page.evaluate(() => ({
    clip: document.querySelector('[data-clip="after"]')!.getBoundingClientRect()
      .left,
    seam:
      document.querySelector(".tl-seam")?.getBoundingClientRect().left ?? null,
  }));
  await page.keyboard.up("Period");
  // The mark's 3 px are centred a pixel left of the clip's first frame.
  expect(seam).not.toBeNull();
  expect(Math.abs(seam! + 1 - clip)).toBeLessThan(1);
});

test("a seam stays with its project: another project opened at once shows none, and none come back", async ({
  page,
  request,
}) => {
  const { project } = await open(page, request);
  await page.locator('[data-clip="shot"]').click();
  await page.keyboard.press("Delete");
  await expect(page.locator(".tl-seam")).toHaveCount(1);
  const other = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Fresh project" },
      })
    ).json(),
  );
  await page.evaluate((id) => (location.hash = `project/${id}`), other.id);
  await expect(page.locator(".project-switcher")).toHaveText("Fresh project");
  await expect(page.locator(".tl-seam")).toHaveCount(0);
  await page.evaluate((id) => (location.hash = `project/${id}`), project.id);
  await expect(page.locator('[data-clip="after"]')).toBeVisible();
  await expect(page.locator(".tl-seam")).toHaveCount(0);

  // The undo notice stays with its project too, since its Redo would change that one.
  const redo = page
    .getByRole("status")
    .getByRole("button", { name: "Redo", exact: true });
  await page.keyboard.press("Control+n");
  await expect(
    page.getByRole("navigation", { name: "Composition" }),
  ).toHaveText("Timeline 2");
  await page.keyboard.press("Control+z");
  await expect(redo).toBeVisible();
  await page.evaluate((id) => (location.hash = `project/${id}`), other.id);
  await expect(page.locator(".project-switcher")).toHaveText("Fresh project");
  expect(await redo.count()).toBe(0);
});

test("a range delete that removes clips on other tracks names them, and its Undo restores the edit", async ({
  page,
  request,
}, info) => {
  const { read, seek } = await open(page, request, otherTracks);
  await markRange(page, seek, read, "0000", "2717");
  const before = (await read()).timeline;
  await page.screenshot({ path: info.outputPath("before-ripple.png") });
  await page.keyboard.press("Shift+X");
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Also removed 5 clips on V2, V3, V4, V5, V6." });
  await expect(notice).toBeVisible();
  await page.screenshot({ path: info.outputPath("large-ripple.png") });
  await notice.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await read()).timeline).toEqual(before);
  await expect(notice).toHaveCount(0);
  // Local edit receipts and local undo must never reappear as outside edits.
  await page.waitForTimeout(1000);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("later history removes the ripple Undo even when the timeline is unchanged", async ({
  page,
  request,
}) => {
  const { base, seek, read } = await open(page, request, otherTracks);
  await markRange(page, seek, read, "0000", "2717");
  await page.keyboard.press("Shift+X");
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Also removed 5 clips on V2" });
  await expect(notice).toBeVisible();
  const { revision } = await read();
  expect(
    (
      await request.post(`${base}/review`, {
        data: {
          body: "Keep this note",
          time: 0,
          compositionPath: "index.html",
        },
      })
    ).ok(),
  ).toBe(true);
  await expect(notice).toHaveCount(0);
  expect((await read()).revision).toBe(revision);
});

test("a simple same-track Q stays silent", async ({ page, request }) => {
  const { read, seek } = await open(page, request);
  await seek("0100");
  await page.keyboard.press("q");
  await expect
    .poll(
      async () =>
        (await read()).timeline.clips.find((clip) => clip.id === "shot")
          ?.duration,
    )
    .toBe(870);
  await page.waitForTimeout(1000);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("a failed save stays red as an alert after the next key, while a refusal clears", async ({
  page,
  request,
}) => {
  const { base, seek } = await open(page, request);
  await page.route(`**${base}/commands`, (route) =>
    route.fulfill({ status: 500, json: { error: "The disk is full." } }),
  );
  await seek("0100");
  await page.keyboard.press("q");
  const failure = page
    .getByRole("alert")
    .filter({ hasText: "The disk is full." });
  await expect(failure).toBeVisible();
  await expect(page.locator(".toast")).toHaveAttribute("data-tone", "error");
  await page.unroute(`**${base}/commands`);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft");
  await expect(failure).toBeVisible();
  // A refused key shows in the HUD in danger until the next key, with no header notice.
  await seek("3000");
  await page.keyboard.press("w");
  const refusal = page.locator(".viewer-hud[data-visible][data-refusal]");
  await expect(refusal).toContainText(
    "Nothing to trim at a clip's first frame",
  );
  await page.keyboard.press("ArrowRight");
  await expect(refusal).toHaveCount(0);
});

test("an agent's edit getting there first is a HUD refusal, not a failure", async ({
  page,
  request,
}) => {
  const { base, seek } = await open(page, request);
  await page.route(`**${base}/commands`, (route) =>
    route.fulfill({
      status: 409,
      json: { error: "The timeline changed.", code: "conflict" },
    }),
  );
  await seek("0100");
  await page.keyboard.press("q");
  const refusal = page.locator(".viewer-hud[data-visible][data-refusal]");
  await expect(refusal).toHaveText("An agent edited first. Press it again", {
    useInnerText: true,
  });
  await expect(page.locator(".toast")).toHaveCount(0);
  await page.unroute(`**${base}/commands`);
  await page.keyboard.press("ArrowRight");
  await expect(refusal).toHaveCount(0);
});

const burstTitles = [2, 5, 9]
  .map(
    (start, i) =>
      `<div id="burst-${i}" class="clip" data-label="Burst ${i + 1}" data-start="${start}" data-duration="2" data-track-index="${i + 1}">Burst ${i + 1}</div>`,
  )
  .join("");

/** Holds each save for its own time, then answers it with `answer`, or the server. */
async function holdSaves(
  page: Page,
  base: string,
  holds: number[],
  answer?: (save: number) => object | undefined,
) {
  let saves = 0;
  await page.route(`**${base}/commands`, async (route) => {
    const save = saves++;
    await new Promise((resolve) => setTimeout(resolve, holds[save] ?? 0));
    const fulfilled = answer?.(save);
    await (fulfilled ? route.fulfill(fulfilled) : route.continue());
  });
}

test("a burst tells its removals once, merged, with Undo only for a single top edit", async ({
  page,
  request,
}) => {
  const { base, seek, read } = await open(page, request, burstTitles);
  await markRange(page, seek, read, "0000", "0700");
  // I and O save between the two deletes, unheld.
  await holdSaves(page, base, [1500, 0, 0, 1200]);
  // 0:00 to 0:07 takes Burst 1 and 2; 0:00 to 0:05 then takes Burst 3, which moved to 2 s.
  await page.keyboard.press("Shift+X");
  await seek("0000");
  await page.keyboard.press("i");
  await seek("0500");
  await page.keyboard.press("o");
  await page.keyboard.press("Shift+X");
  const merged = page
    .getByRole("status")
    .filter({ hasText: "Also removed 3 clips on V2, V3, V4." });
  await expect(merged).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Also removed 2 clips" }),
  ).toHaveCount(0);
  // Undo takes back one edit, and two made this notice.
  await expect(merged.getByRole("button", { name: "Undo" })).toHaveCount(0);
});

test("a removal followed in the same burst by another edit loses its Undo", async ({
  page,
  request,
}) => {
  const { base, seek, read } = await open(page, request, burstTitles);
  await markRange(page, seek, read, "0000", "0700");
  await holdSaves(page, base, [300, 1200]);
  await page.keyboard.press("Shift+X");
  await page.keyboard.press("m");
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Also removed 2 clips on V2, V3." });
  await expect(notice).toBeVisible();
  expect((await read()).timeline.markers).toHaveLength(1);
  await expect(notice.getByRole("button", { name: "Undo" })).toHaveCount(0);
});

test("a refusal during a burst keeps the removal notice and carries it", async ({
  page,
  request,
}) => {
  const { base, seek, read } = await open(page, request, burstTitles);
  await markRange(page, seek, read, "0000", "0700");
  await holdSaves(page, base, [300, 4000]);
  await page.keyboard.press("Shift+X");
  await page.keyboard.press("m");
  await page.waitForTimeout(1500);
  await seek("0000");
  await page.keyboard.press("w");
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toContainText("Nothing to trim at a clip's first frame");
  await expect(
    page.getByRole("status").filter({
      hasText: "Also removed 2 clips on V2, V3.",
    }),
  ).toBeVisible({ timeout: 8000 });
  await expect(page.locator(".toast")).toHaveAttribute("data-tone", "info");
  await expect(
    page.locator(".toast").getByRole("button", { name: "Undo" }),
  ).toHaveCount(0);
});

test("a failed save during a burst says what the burst removed in its red alert", async ({
  page,
  request,
}) => {
  const { base, seek, read } = await open(page, request, burstTitles);
  await markRange(page, seek, read, "0000", "0700");
  await holdSaves(page, base, [300, 1200], (save) =>
    save === 1
      ? { status: 500, json: { error: "The disk is full." } }
      : undefined,
  );
  await page.keyboard.press("Shift+X");
  await page.keyboard.press("m");
  const failure = page.getByRole("alert").filter({
    hasText: "The disk is full. Also removed 2 clips on V2, V3.",
  });
  await expect(failure).toBeVisible();
  await expect(page.locator(".toast")).toHaveAttribute("data-tone", "error");
  await expect(failure.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await page.unroute(`**${base}/commands`);
  await page.keyboard.press("ArrowRight");
  await expect(failure).toBeVisible();
});

test("a lift that clears whole clips on other tracks names them", async ({
  page,
  request,
}) => {
  const { seek } = await open(page, request, burstTitles);
  await seek("0100");
  await page.keyboard.press("i");
  await seek("0800");
  await page.keyboard.press("o");
  await page.keyboard.press("x");
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Also removed 2 clips on V2, V3." }),
  ).toBeVisible();
});

test("an outside notice waits behind ripple Undo without resetting its hold", async ({
  page,
  request,
}) => {
  const { project, read, seek } = await open(page, request, otherTracks);
  await markRange(page, seek, read, "0000", "2717");
  await page.clock.install();
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      "Every edit has a consequence",
      "Changed on disk",
    ),
  );
  await expect(page.locator('[data-clip-label="shot"] .tl-text')).toHaveText(
    "Changed on disk",
  );
  const before = (await read()).timeline;
  await page.keyboard.press("Shift+X");
  const ripple = page
    .getByRole("status")
    .filter({ hasText: "Also removed 5 clips on V2" });
  await expect(
    ripple.getByRole("button", { name: "Undo", exact: true }),
  ).toBeVisible();
  await page.clock.fastForward(1000);
  await expect(
    ripple.getByRole("button", { name: "Undo", exact: true }),
  ).toBeVisible();
  await ripple.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await read()).timeline).toEqual(before);
  const outside = page
    .getByRole("status")
    .filter({ hasText: "Outside edit updated 1 clip." });
  await expect(outside).toBeVisible();
  await page.clock.fastForward(1000);
  await expect(outside).toBeVisible();
  await page.clock.fastForward(4000);
  await expect(outside).toHaveCount(0);
});

test("a plain notice waits behind a toast with an action instead of replacing it", async ({
  page,
  request,
}) => {
  const { seek, read } = await open(page, request, otherTracks);
  await markRange(page, seek, read, "0000", "2717");
  await page.clock.install();
  const status = (text: string) =>
    page.getByRole("status").filter({ hasText: text });
  // Bypassing grades answers with a plain notice, and so does Insert with no source open.
  const seen = status("Grades bypassed");
  const waiting = status("Open a file from Media to place it.");
  await page.keyboard.press("Shift+D");
  await expect(seen).toBeVisible();
  await page.clock.fastForward(2500);
  await page.keyboard.press("Shift+X");
  const undo = status("Also removed 5 clips on V2").getByRole("button", {
    name: "Undo",
    exact: true,
  });
  await expect(undo).toBeVisible();
  await page.keyboard.press("F9");
  await page.clock.fastForward(1000);
  await expect(undo).toBeVisible();
  // Once Undo's hold ends, the notice that arrived under it gets its own.
  await page.clock.fastForward(3500);
  await expect(waiting).toBeVisible();
  await page.clock.fastForward(1000);
  await expect(waiting).toBeVisible();
  // The first notice was read for most of its hold before Undo covered it. It stays gone.
  await page.clock.fastForward(4000);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("owner imports, media drops, view preferences and source saves stay silent", async ({
  page,
  request,
}) => {
  const { base, read } = await open(
    page,
    request,
    '<div id="other" class="clip" data-start="2" data-duration="2" data-track-index="1">Another title</div>',
  );
  await page.evaluate(() => {
    const notices: string[] = [];
    Reflect.set(window, "ownerNotices", notices);
    new MutationObserver(() => {
      const text = document.querySelector(
        '.toast[role="status"] span',
      )?.textContent;
      if (text) notices.push(text);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  const media = page.getByRole("region", { name: "Media", exact: true });
  await media.locator('input[type="file"]').setInputFiles({
    name: "owner.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>',
    ),
  });
  const row = media.getByRole("listitem").filter({ hasText: "owner.svg" });
  await startMediaDrag(page, row);
  const lane = (await page.locator('.tl-lane[data-row="1"]').boundingBox())!;
  const ppf = await page
    .locator(".tl-grid")
    .evaluate((grid) => Number(grid.style.getPropertyValue("--ppf")));
  await page.mouse.move(lane.x + 300 * ppf, lane.y + lane.height / 2, {
    steps: 10,
  });
  await page.mouse.move(lane.x + 300 * ppf, lane.y + lane.height / 2);
  await page.mouse.up();
  await expect
    .poll(async () =>
      (await read()).timeline.clips.some(
        (clip) => clip.src === "assets/owner.svg",
      ),
    )
    .toBe(true);
  await (await menuRow(page, "More", "Compact tracks")).click();
  const source = SourceSchema.parse(
    await (await request.get(`${base}/source`)).json(),
  );
  expect(
    (
      await request.put(`${base}/source`, {
        data: {
          path: "index.html",
          expectedVersion: source.version,
          content: source.content.replace(
            "Every edit has a consequence",
            "Owner source save",
          ),
        },
      })
    ).ok(),
  ).toBe(true);
  await expect(page.locator('[data-clip-label="shot"] .tl-text')).toHaveText(
    "Owner source save",
  );
  await page.waitForTimeout(1000);
  expect(
    await page.evaluate(() => Reflect.get(window, "ownerNotices")),
  ).toEqual([]);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("an outside Undo retires the action for the edit it reversed", async ({
  page,
  request,
}) => {
  const { base, read } = await open(page, request, otherTracks);
  const title = page.locator('[data-clip="other-0"]');
  const left = () => title.evaluate((clip) => clip.getBoundingClientRect().x);
  const start = await left();
  const move = await request.post(`${base}/commands`, {
    headers: {
      "x-cutroom-agent": "external",
      "x-cutroom-agent-name": "Checkpoint",
    },
    data: {
      expectedRevision: (await read()).revision,
      label: "Moved title",
      commands: [{ type: "move", clipIds: ["other-0"], by: 15 }],
    },
  });
  expect(move.ok()).toBe(true);
  const undo = page.getByRole("button", { name: "Undo Checkpoint's edit" });
  await expect(undo).toBeVisible();
  expect(await left()).toBeGreaterThan(start);
  const entryId = move.headers()[EDIT_HISTORY_HEADER];
  expect(entryId).toBeTruthy();
  const reversed = await request.post(`${base}/history/undo`, {
    data: { entryId },
  });
  expect(reversed.ok()).toBe(true);
  await expect.poll(left).toBeCloseTo(start);
  await expect(undo).toHaveCount(0, { timeout: 1000 });
});

test("outside agent moves coalesce by clip, preserve focus, and expire", async ({
  page,
  request,
}, info) => {
  const { base, read } = await open(page, request, otherTracks);
  await page.getByRole("textbox", { name: "Message your agent" }).focus();
  await page.evaluate(() => {
    const notices: string[] = [];
    Object.assign(window, { feedbackNotices: notices });
    new MutationObserver(() => {
      const text = document.querySelector(
        '.toast[role="status"] span',
      )?.textContent;
      if (text && notices.at(-1) !== text) notices.push(text);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  for (const id of ["other-0", "other-1", "other-2", "other-0"]) {
    const { revision } = await read();
    expect(
      (
        await request.post(`${base}/commands`, {
          headers: {
            "x-cutroom-agent": "external",
            "x-cutroom-agent-name": "Checkpoint",
          },
          data: {
            expectedRevision: revision,
            label: "Moved title",
            commands: [{ type: "move", clipIds: [id], by: 15 }],
          },
        })
      ).ok(),
    ).toBe(true);
  }
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Checkpoint moved 3 clips." });
  await expect(notice).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Message your agent" }),
  ).toBeFocused();
  await page.screenshot({ path: info.outputPath("agent-notice.png") });
  expect(
    await page.evaluate(() => Reflect.get(window, "feedbackNotices")),
  ).toEqual(["Checkpoint moved 3 clips."]);
  await expect(notice).toHaveCount(0, { timeout: 6000 });
});

test("title text uses its first line at normal and compact heights and refreshes after a file edit", async ({
  page,
  request,
}, info) => {
  const { project, base } = await open(page, request);
  const text = page.locator('[data-clip-label="shot"] .tl-text');
  await expect(text).toHaveText("Every edit has a consequence");
  await page.screenshot({ path: info.outputPath("titles-normal.png") });
  await (await menuRow(page, "More", "Compact tracks")).click();
  const height = page.getByRole("separator", { name: "Height V1" });
  await expect(height).toHaveAttribute("aria-valuenow", "32");
  await height.focus();
  await height.press("ArrowUp");
  await height.press("ArrowUp");
  await expect(height).toHaveAttribute("aria-valuenow", "28");
  const clip = (await page.locator('[data-clip="shot"]').boundingBox())!;
  const bodyText = (await text.boundingBox())!;
  expect(bodyText.y).toBeGreaterThan(clip.y + 12);
  expect(bodyText.y + bodyText.height).toBeLessThanOrEqual(
    clip.y + clip.height,
  );
  await page.screenshot({ path: info.outputPath("titles-compact.png") });
  const source = SourceSchema.parse(
    await (await request.get(`${base}/source`)).json(),
  );
  // The watcher path also covers edits made outside the API.
  await writeFile(
    join(project.path, "index.html"),
    source.content.replace(
      "Every edit has a consequence",
      "A title updated on disk &amp; in the timeline",
    ),
  );
  await expect(text).toHaveText("A title updated on disk & in the timeline");
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Outside edit updated 1 clip." }),
  ).toBeVisible();
  // A narrow clip hides the preview rather than spilling into the next one.
  const current = SourceSchema.parse(
    await (await request.get(`${base}/source`)).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    current.content.replace(
      'data-duration="30" data-track-index="0"',
      'data-duration="0.1" data-track-index="0"',
    ),
  );
  await expect(text).toHaveCount(0);
});

test("Shift+V leaves out a music bed that runs past the shot; with the bed selected too, Shift+X refuses to remove the unselected dialogue, and works once it is selected", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Ripple refusal" },
      })
    ).json(),
  );
  const lines = Array.from(
    { length: 6 },
    (_, n) =>
      `<div id="line-${n}" class="clip" data-label="Line ${n + 1}" data-start="${n * 2}" data-duration="2" data-track-index="0">Line ${n + 1}</div>` +
      `<audio id="voice-${n}" src="voice.wav" data-start="${n * 2}" data-duration="2" data-track-index="1"></audio>`,
  ).join("");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="12" data-fps="30">${lines}<audio id="music" src="music.wav" data-start="0" data-duration="12" data-track-index="2"></audio></main></body></html>`,
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    );
  const before = await read();
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="line-0"]')).toBeVisible();
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("0110");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+V");
  // The bed under the playhead runs past the shot, so Shift+V takes only the line and its voice.
  await expect(page.locator(".tl-selected")).toHaveCount(2);
  await expect(page.locator('[data-clip="music"].tl-selected')).toHaveCount(0);
  await page.locator('[data-clip="music"]').click({ modifiers: ["Control"] });
  await expect(page.locator(".tl-selected")).toHaveCount(3);
  await page.keyboard.press("Shift+X");
  // The selected bed is why the ripple would take the other lines, so the refusal names and marks it.
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toContainText(
    "Would also remove 10 clips on V1, A1, because music.wav is selected. Deselect it to ripple delete the rest",
  );
  await expect(page.locator("[data-refused-clip]")).toHaveCount(1);
  await expect(page.locator('[data-refused-clip="music"]')).toHaveCount(1);
  expect((await read()).timeline.clips).toEqual(before.timeline.clips);

  for (let n = 1; n < 6; n++)
    for (const id of [`line-${n}`, `voice-${n}`])
      await page
        .locator(`[data-clip="${id}"]`)
        .click({ modifiers: ["Control"] });
  await expect(page.locator(".tl-selected")).toHaveCount(13);
  await page.keyboard.press("Shift+X");
  await expect.poll(async () => (await read()).timeline.clips).toEqual([]);
});

test("Delete and Ctrl+Shift+X on a sound over the talk leave the talk whole and say why", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Delete over talk" },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=12",
    join(project.path, "sound.wav"),
  ]);
  const sound = (id: string, track: number, start: number, duration: number) =>
    `<audio id="${id}" src="sound.wav" data-start="${start}" data-duration="${duration}" data-track-index="${track}"></audio>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="1920" data-height="1080" data-duration="12" data-fps="30"><div id="shot" class="clip" data-start="0" data-duration="12" data-track-index="0">Shot</div>${sound("voice-1", 1, 0, 6)}${sound("voice-2", 1, 6, 6)}${sound("whoosh", 2, 4, 2)}</main></body></html>`,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${base}/timeline`)).json(),
    );
  const { revision } = await read();
  const saved = await request.post(`${base}/commands`, {
    data: {
      expectedRevision: revision,
      label: "Set role",
      commands: [{ type: "setTrack", index: 1, role: "dialogue" }],
    },
  });
  expect(saved.ok()).toBe(true);
  const before = (await read()).timeline.clips;
  const rest = before.filter(({ id }) => id !== "whoosh");
  await page.goto(`/#project/${project.id}`);
  const whoosh = page.locator('[data-clip="whoosh"]');
  const notice = page.locator(".toast").filter({
    hasText:
      "Time not closed up because the talk plays there. To close it, mark In and Out, then Shift+X.",
  });

  await whoosh.click();
  await page.keyboard.press("Delete");
  await expect(notice).toBeVisible();
  await expect.poll(async () => (await read()).timeline.clips).toEqual(rest);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline.clips).toEqual(before);

  await whoosh.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Ripple delete/ }).click();
  await expect(notice).toBeVisible();
  await expect.poll(async () => (await read()).timeline.clips).toEqual(rest);

  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline.clips).toEqual(before);

  // The ripple cut follows the same rule, and the whoosh is on the clipboard.
  await page.keyboard.press("Home");
  await expect(notice).toHaveCount(0);
  await whoosh.click();
  await page.keyboard.press("Control+Shift+X");
  await expect(notice).toBeVisible();
  await expect.poll(async () => (await read()).timeline.clips).toEqual(rest);
  await page.keyboard.press("Control+v");
  await expect
    .poll(async () =>
      (await read()).timeline.clips
        .filter(({ track }) => track === 2)
        .map(({ start, duration }) => [start, duration]),
    )
    .toEqual([[0, 60]]);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline.clips).toEqual(rest);

  // The talk itself still closes up.
  await page.locator('[data-clip="voice-1"]').click();
  await page.keyboard.press("Delete");
  await expect
    .poll(async () =>
      (await read()).timeline.clips.map(({ id, start }) => [id, start]),
    )
    .toEqual([
      ["shot", 0],
      ["voice-2", 0],
    ]);
  await expect(page.locator(".toast")).toHaveCount(0);

  // Without the role the voice counts as music, so the time closes and the notice names its track.
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read()).timeline.clips).toEqual(before);
  const unmarked = await request.post(`${base}/commands`, {
    data: {
      expectedRevision: (await read()).revision,
      label: "Clear role",
      commands: [{ type: "setTrack", index: 1, role: null, name: "Mic" }],
    },
  });
  expect(unmarked.ok()).toBe(true);
  await expect(page.getByRole("textbox", { name: "Name A1" })).toHaveValue(
    "Mic",
  );
  const voices = async () =>
    (await read()).timeline.clips
      .filter(({ track }) => track === 1)
      .map(({ duration }) => duration);
  await whoosh.click();
  await page.keyboard.press("Delete");
  await expect(
    page.locator(".toast").filter({
      hasText:
        "Also cut Mic. If that is the talk, undo and set its track's Role.",
    }),
  ).toBeVisible();
  await expect.poll(voices).toEqual([120, 180]);

  // It names a track once while the project is open.
  await page.getByRole("button", { name: "Dismiss" }).click();
  await page.keyboard.press("Control+z");
  await expect.poll(voices).toEqual([180, 180]);
  await whoosh.click();
  await page.keyboard.press("Delete");
  await expect.poll(voices).toEqual([120, 180]);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("Shift+X on a shot refuses to remove the title above it, and removes both once the title is selected", async ({
  page,
  request,
}) => {
  const { read } = await open(
    page,
    request,
    '<div id="title" class="clip" data-label="Lower third" data-start="2" data-duration="2" data-track-index="1">Name</div>',
  );
  const before = await read();
  await page.locator('[data-clip="shot"]').click();
  await page.keyboard.press("Shift+X");
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toContainText(
    "Would also remove 1 clip on V2. Select it too, or lift with X",
  );
  await expect(page.locator("[data-refused-clip]")).toHaveCount(1);
  await expect(page.locator('[data-refused-clip="title"]')).toHaveCount(1);
  expect((await read()).timeline.clips).toEqual(before.timeline.clips);

  await page.locator('[data-clip="title"]').click({ modifiers: ["Control"] });
  await page.keyboard.press("Shift+X");
  await expect
    .poll(async () =>
      (await read()).timeline.clips.map(({ id, start }) => [id, start]),
    )
    .toEqual([["after", 0]]);
});

test("W refuses to take a whole title off V2, and works once the title is lifted", async ({
  page,
  request,
}) => {
  const { read, seek } = await open(
    page,
    request,
    '<div id="title" class="clip" data-label="Lower third" data-start="25" data-duration="2" data-track-index="1">Name</div>',
  );
  const before = (await read()).timeline;
  await seek("2400");
  await page.keyboard.press("w");
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toContainText(
    "Would also remove 1 clip on V2. Lift it with X first, or move it out of the way",
  );
  await expect(page.locator("[data-refused-clip]")).toHaveCount(1);
  await expect(page.locator('[data-refused-clip="title"]')).toHaveCount(1);
  expect((await read()).timeline).toEqual(before);

  await page.locator('[data-clip="title"]').click();
  await page.keyboard.press("x");
  await expect
    .poll(async () => (await read()).timeline.clips.map(({ id }) => id))
    .toEqual(["shot", "after"]);
  await seek("2400");
  await page.keyboard.press("w");
  await expect
    .poll(async () =>
      (await read()).timeline.clips.map(({ id, start, duration }) => [
        id,
        start,
        duration,
      ]),
    )
    .toEqual([
      ["shot", 0, 720],
      ["after", 720, 300],
    ]);
});
