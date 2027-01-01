import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  createPositionProject,
  positionField,
  seekFrame,
  waitFrames,
} from "./position-helpers";
import { historyStep, menuRow, readRow } from "./menus";

/**
 * A 640 x 360 frame: Badge is drawn over Title over Shot, Words is text in a box that is mostly
 * empty, Slide moves 300 px right between frames 30 and 90, and Lower has markup in its text.
 */
const composition = `<!doctype html><html><head><style>
html,body{margin:0;background:#142039}
main{position:relative;width:640px;height:360px;overflow:hidden}
.clip{position:absolute}
#shot{inset:0;background:#24406b}
#title{left:60px;top:100px;width:200px;height:50px;background:#d9482b;color:#fff;font:24px/50px sans-serif}
#badge{left:200px;top:110px;width:80px;height:30px;background:#3bd16f}
#words{left:340px;top:200px;width:240px;height:100px;color:#fff;font:20px/24px sans-serif}
#slide{left:20px;top:300px;width:60px;height:30px;background:#f2c94c}
#lower{left:60px;top:20px;color:#fff;font:18px/24px sans-serif}
</style><script src="gsap.min.js"></script></head><body>
<main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="4">
<div id="shot" class="clip" data-start="0" data-duration="4" data-track-index="0" data-label="Shot"></div>
<div id="title" class="clip" data-start="0" data-duration="4" data-track-index="1" data-label="Title">Launch day</div>
<div id="badge" class="clip" data-start="0" data-duration="4" data-track-index="2" data-label="Badge"></div>
<div id="words" class="clip" data-start="0" data-duration="4" data-track-index="3" data-label="Words">Small words</div>
<div id="slide" class="clip" data-start="0" data-duration="4" data-track-index="4" data-label="Slide"></div>
<div id="lower" class="clip" data-start="0" data-duration="4" data-track-index="5" data-label="Lower"><b>Ada Park</b> <span>Editor</span></div>
</main>
<script>window.__timelines.main=gsap.timeline({paused:true}).to('#slide',{x:300,duration:2,ease:'none'},1);</script>
</body></html>`;

async function open(
  page: Page,
  request: APIRequestContext,
  html = composition,
) {
  const project = await createPositionProject(
    request,
    { name: "On picture", width: 640, height: 360, duration: 4 },
    html,
  );
  await copyFile(
    join(process.cwd(), "node_modules/gsap/dist/gsap.min.js"),
    join(project.path, "gsap.min.js"),
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const box = await page.locator(".edit-picture").boundingBox();
  if (!box) throw new Error("Picture missing");
  const scale = box.width / 640;
  const commands: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "POST" && sent.url().endsWith("/commands"))
      commands.push(sent.postData()!);
  });
  return {
    project,
    scale,
    commands,
    /** A composition pixel, in page coordinates. */
    at: (x: number, y: number) =>
      [box.x + x * scale, box.y + y * scale] as const,
    selected: page
      .getByRole("complementary", { name: "Inspector" })
      .locator(".inspector-clip strong"),
    /**
     * Where the preview draws a clip, in composition pixels. Retries when a
     * double-buffered preview swap detaches the outgoing live iframe mid-read.
     */
    drawn: async (id: string) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await page
            .frameLocator("iframe[data-live]")
            .locator(`#${id}`)
            .evaluate((element) => {
              const { left, top, width, height } =
                element.getBoundingClientRect();
              return { left, top, width, height };
            });
        } catch (error) {
          if (
            page.isClosed() ||
            attempt >= 5 ||
            !(error instanceof Error) ||
            !/Frame was detached|Execution context was destroyed|Element is not attached|Target .* has been closed|Session closed/i.test(
              error.message,
            )
          )
            throw error;
        }
      }
    },
    /** The outline's box, back in composition pixels. */
    outlined: async (layer = ".edit-select-outline") => {
      const edges = page.locator(`${layer} i`);
      const [top, left] = await Promise.all([
        edges.nth(4).boundingBox(),
        edges.nth(6).boundingBox(),
      ]);
      if (!top || !left) return null;
      // The line hugs the box from one screen pixel outside it.
      return {
        left: (top.x + 1 - box.x) / scale,
        top: (top.y + 1 - box.y) / scale,
        width: (top.width - 2) / scale,
        height: (left.height - 2) / scale,
      };
    },
  };
}

/** The outline lands on whole screen pixels, so it may sit a pixel off the scaled box. */
const near = (
  actual: Record<string, number> | null,
  expected: Record<string, number>,
  scale: number,
) => {
  if (!actual) throw new Error("No outline");
  for (const [key, value] of Object.entries(expected))
    expect(Math.abs(actual[key]! - value), key).toBeLessThanOrEqual(1 / scale);
};

test("a click on the picture selects the topmost clip drawn there and leaves the note tools alone", async ({
  page,
  request,
}) => {
  const { at, selected } = await open(page, request);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const outline = page.locator(".edit-select-outline");
  await expect(outline).toBeHidden();

  await page.mouse.click(...at(240, 125));
  await expect(selected).toHaveText("Badge");
  await expect(outline).toHaveAttribute("data-outlined", "badge");
  await expect(page.locator('[data-clip="badge"]')).toHaveClass(/selected/);

  // Alt steps down through what is drawn under the pointer, then wraps.
  for (const name of ["Title", "Shot", "Badge"]) {
    await page.keyboard.down("Alt");
    await page.mouse.click(...at(240, 125));
    await page.keyboard.up("Alt");
    await expect(selected).toHaveText(name);
  }

  // Words is text in a mostly empty box: its glyphs pick it, the empty part picks Shot behind.
  await page.mouse.click(...at(500, 280));
  await expect(selected).toHaveText("Shot");
  await page.mouse.click(...at(360, 212));
  await expect(selected).toHaveText("Words");
  // Once selected, its whole box is its own.
  await page.mouse.click(...at(500, 280));
  await expect(selected).toHaveText("Words");

  // Comment owns the picture while armed: the press pins a note and the selection stays.
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.mouse.click(...at(240, 125));
  await expect(page.getByRole("form", { name: "Note 1" })).toBeVisible();
  await expect(selected).toHaveText("Words");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Select/ }).click();

  // The transport still takes its own clicks, and the stage around the picture selects nothing.
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(selected).toHaveText("Words");
  const stage = await page.locator(".edit-stage").boundingBox();
  await page.mouse.click(stage!.x + 6, stage!.y + 6);
  // With nothing selected the inspector describes the timeline instead.
  await expect(inspector.locator(".inspector-facts")).toContainText("Rate");
  await expect(outline).toBeHidden();
});

test("the outline follows the selected clip through seeks and playback", async ({
  page,
  request,
}) => {
  const { at, scale, selected, drawn, outlined } = await open(page, request);
  await page.mouse.click(...at(50, 315));
  await expect(selected).toHaveText("Slide");
  near(await outlined(), { left: 20, top: 300, width: 60, height: 30 }, scale);

  await seekFrame(page, 60);
  expect((await drawn("slide")).left).toBeCloseTo(170, 0);
  await expect
    .poll(async () => (await outlined())?.left)
    .toBeGreaterThan(170 - 1 / scale);
  near(await outlined(), { left: 170, top: 300, width: 60 }, scale);

  await seekFrame(page, 30);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  // Mid-move, the outline is wherever the clip is, not where it was parked.
  await expect.poll(async () => (await outlined())?.left).toBeGreaterThan(60);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await waitFrames(page);
  near(await outlined(), await drawn("slide"), scale);
});

test("the cached outline follows ancestor CSS motion and text resizing", async ({
  page,
  request,
}, info) => {
  const html = composition.replace(
    "</style>",
    `
    @keyframes move-frame { to { transform: translateX(140px) } }
    .moving { animation: move-frame 2s .2s linear forwards }
    </style>`,
  );
  const { at, selected, drawn, outlined, scale } = await open(
    page,
    request,
    html,
  );
  await page.mouse.click(...at(75, 30));
  await expect(selected).toHaveText("Lower");
  const preview = page.frameLocator("iframe[data-live]");
  await preview
    .locator("#main")
    .evaluate((element) => element.classList.add("moving"));
  await expect
    .poll(async () => (await outlined())?.left, { intervals: [50] })
    .toBeGreaterThan(100);
  // The two are read a moment apart, so each comes with the time of the frame that drew it.
  const drawnAt = (locator: Locator) =>
    locator.evaluate((element) => ({
      left: element.getBoundingClientRect().left,
      time: performance.timeOrigin + Number(document.timeline.currentTime),
    }));
  const clip = await drawnAt(preview.locator("#lower"));
  const line = await drawnAt(page.locator(".edit-select-outline i").nth(4));
  const moving = clip.left + (line.time - clip.time) * (140 / 2000);
  expect(moving).toBeLessThan(190);
  expect(Math.abs((line.left + 1 - at(0, 0)[0]) / scale - moving)).toBeLessThan(
    5,
  );
  await expect.poll(async () => (await drawn("lower")).left).toBe(200);
  await waitFrames(page, 3);
  near(await outlined(), await drawn("lower"), scale);
  const before = await drawn("lower");
  await preview.locator("#lower").evaluate((element) => {
    element.textContent = "A much longer replacement title";
  });
  await expect
    .poll(async () => (await outlined())?.width)
    .toBeGreaterThan(before.width + 50);
  near(await outlined(), await drawn("lower"), scale);
  await page.screenshot({ path: info.outputPath("cached-outline.png") });
});

test("dragging on the picture moves Position live, commits one undo step, and Escape restores", async ({
  page,
  request,
}) => {
  const { at, scale, commands, selected, drawn, outlined } = await open(
    page,
    request,
  );
  const x = positionField(page, "Position X");
  const y = positionField(page, "Position Y");
  const guide = page.locator('.edit-select-guides i[data-axis="x"]');

  // One press selects Words by its glyphs and drags it.
  await page.mouse.move(...at(360, 212));
  await page.mouse.down();
  await page.mouse.move(...at(380, 222), { steps: 4 });
  await page.mouse.move(...at(400, 242), { steps: 4 });
  await expect(selected).toHaveText("Words");
  await expect.poll(async () => (await drawn("words")).left).toBe(380);
  expect((await drawn("words")).top).toBe(230);
  near(await outlined(), { left: 380, top: 230 }, scale);
  // The inspector reads the move while it is still only a draft in the preview.
  await expect(x).toHaveValue("40 px");
  await expect(y).toHaveValue("30 px");
  expect(commands).toHaveLength(0);
  await page.mouse.up();
  await expect(x).toHaveValue("40 px");
  await expect(y).toHaveValue("30 px");
  await expect.poll(() => commands.length).toBe(1);
  expect(JSON.parse(commands[0]!).commands).toEqual([
    { type: "setClip", clipId: "words", x: 40, y: 30 },
  ]);
  await historyStep(page, "Undo");
  await expect(x).toHaveValue("0 px");
  await expect(y).toHaveValue("0 px");
  await expect.poll(async () => (await drawn("words")).left).toBe(340);

  // Escape puts the picture back and sends nothing.
  await page.mouse.move(...at(360, 212));
  await page.mouse.down();
  await page.mouse.move(...at(420, 260), { steps: 4 });
  await expect.poll(async () => (await drawn("words")).left).toBe(400);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(async () => (await drawn("words")).left).toBe(340);
  await expect(selected).toHaveText("Words");
  expect(commands).toHaveLength(1);

  // Shift keeps the larger direction only.
  await page.mouse.move(...at(360, 212));
  await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.mouse.move(...at(390, 224), { steps: 4 });
  await expect.poll(async () => (await drawn("words")).left).toBe(370);
  expect((await drawn("words")).top).toBe(200);
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect(x).toHaveValue("30 px");
  await expect(y).toHaveValue("0 px");

  // Title's centre is at 160; two pixels short of the frame's centre it snaps there.
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  await page.mouse.move(...at(100, 125));
  await page.mouse.down();
  await page.mouse.move(...at(258, 125), { steps: 6 });
  await expect(guide).toBeVisible();
  await expect.poll(async () => (await drawn("title")).left).toBe(220);
  // Ctrl lets go of the snap without moving the pointer.
  await page.keyboard.down("Control");
  await expect(guide).toBeHidden();
  await expect.poll(async () => (await drawn("title")).left).toBe(218);
  await page.keyboard.up("Control");
  await expect.poll(async () => (await drawn("title")).left).toBe(220);
  await page.mouse.up();
  await expect(guide).toBeHidden();
  await expect(x).toHaveValue("160 px");
});

/** Hold one genuine hit reply and identify it by the request the preview received. */
async function holdPictureHit(page: Page) {
  await page.addInitScript(() => {
    if (window !== window.top) {
      window.addEventListener("message", (event) => {
        const { data } = event;
        if (
          event.source === window.parent &&
          data?.source === "cutroom-viewer" &&
          data.action === "hit"
        )
          window.parent.postMessage({ pickRequested: data.id }, "*");
      });
      return;
    }
    let armed = false;
    let id: string | null = null;
    let held: MessageEvent | null = null;
    window.addEventListener("hold-pick", () => {
      id = null;
      armed = true;
    });
    window.addEventListener(
      "message",
      (event) => {
        const live =
          document.querySelector<HTMLIFrameElement>("iframe[data-live]");
        if (!armed || event.source !== live?.contentWindow) return;
        if (!id && typeof event.data?.pickRequested === "string") {
          id = event.data.pickRequested;
          document.documentElement.dataset.requestedPick = id ?? "";
        }
        if (
          event.data?.source !== "cutroom-preview" ||
          event.data.id !== id ||
          !Array.isArray(event.data.hits)
        )
          return;
        event.stopImmediatePropagation();
        held = event;
        document.documentElement.dataset.heldPick = id ?? "";
      },
      true,
    );
    window.addEventListener("release-pick", () => {
      armed = false;
      delete document.documentElement.dataset.heldPick;
      if (!held) throw new Error("Expected a held hit reply");
      const { data, source, origin } = held;
      held = null;
      window.dispatchEvent(
        new MessageEvent("message", { data, source, origin }),
      );
    });
  });
  return async (
    from: readonly [number, number],
    to?: readonly [number, number] | "menu",
    releaseModifier?: "Shift",
  ) => {
    await page.mouse.move(...from);
    // Finish the hover probe before arming so the next hit request belongs to the press.
    await expect(
      page.locator('.edit-select-hover[data-outlined="badge"]'),
    ).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("hold-pick")));
    if (to === "menu") {
      await page.mouse.down({ button: "right" });
      await page.mouse.up({ button: "right" });
    } else {
      await page.mouse.down();
      if (to) await page.mouse.move(...to);
    }
    const root = page.locator("html");
    await expect(root).toHaveAttribute("data-held-pick", /.+/);
    const id = await root.getAttribute("data-requested-pick");
    if (!id) throw new Error("Expected a hit request for the press");
    await expect(root).toHaveAttribute("data-held-pick", id);
    if (releaseModifier) await page.keyboard.down(releaseModifier);
    if (to !== "menu") await page.mouse.up();
    if (releaseModifier) await page.keyboard.up(releaseModifier);
    await expect(root).toHaveAttribute("data-held-pick", id);

    return async () => {
      await expect(root).toHaveAttribute("data-held-pick", id);
      await page.evaluate(() =>
        window.dispatchEvent(new Event("release-pick")),
      );
    };
  };
}

async function pictureTimeline(request: APIRequestContext, projectId: string) {
  const response = await request.get(
    `/api/cutroom/projects/${projectId}/timeline`,
  );
  expect(response.ok()).toBe(true);
  const { revision, timeline } = TimelineViewSchema.parse(
    await response.json(),
  );
  const badge = timeline.clips.find(({ id }) => id === "badge");
  if (!badge) throw new Error("Badge missing from timeline");
  return { revision, x: badge.x, y: badge.y };
}

test("several selected clips move together as one undo step, snap by the box round them and nudge", async ({
  page,
  request,
}) => {
  const { at, scale, commands, drawn } = await open(page, request);
  const members = page.locator(
    ".edit-select-group [data-outlined]:not([hidden])",
  );
  const guide = page.locator('.edit-select-guides i[data-axis="x"]');
  const lefts = async () => [
    (await drawn("title")).left,
    (await drawn("words")).left,
  ];
  await page.mouse.click(...at(100, 125));
  await page.keyboard.down("Control");
  await page.mouse.click(...at(350, 212));
  await page.keyboard.up("Control");
  await expect(members).toHaveCount(2);

  // Title's left edge is the group's, so Title takes it to the frame's from three pixels short.
  await page.mouse.move(...at(100, 125));
  await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.mouse.move(...at(43, 125), { steps: 6 });
  await expect.poll(lefts).toEqual([0, 280]);
  await expect(guide).toBeVisible();
  // Each outline keeps to its own clip while both are only drafts.
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  for (const [id, left] of [
    ["title", 0],
    ["words", 280],
  ] as const)
    await expect
      .poll(async () => {
        const edge = page.locator(
          `.edit-select-group [data-outlined="${id}"] i:nth-child(7)`,
        );
        const drawnAt = ((await edge.boundingBox())!.x + 1 - picture.x) / scale;
        return Math.abs(drawnAt - left) <= 1 / scale;
      })
      .toBe(true);
  expect(commands).toHaveLength(0);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect.poll(lefts).toEqual([60, 340]);
  expect(commands).toHaveLength(0);

  // Grabbed by its other clip, the group keeps its selection.
  await page.mouse.move(...at(350, 212));
  await page.mouse.down();
  await page.keyboard.down("Control");
  await page.mouse.move(...at(361, 219), { steps: 6 });
  await expect.poll(lefts).toEqual([71, 351]);
  await page.mouse.up();
  await page.keyboard.up("Control");
  await expect.poll(() => commands.length).toBe(1);
  const saved = JSON.parse(commands[0]!).commands;
  expect(saved).toHaveLength(2);
  for (const clipId of ["title", "words"])
    expect(saved).toContainEqual({ type: "setClip", clipId, x: 11, y: 7 });
  await expect(members).toHaveCount(2);

  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(lefts).toEqual([81, 361]);
  await expect.poll(() => commands.length).toBe(2);
  await historyStep(page, "Undo");
  await expect(async () => expect(await lefts()).toEqual([71, 351])).toPass();
  await historyStep(page, "Undo");
  await expect(async () => expect(await lefts()).toEqual([60, 340])).toPass();
  // Undo brings the outlines back with their clips.
  await expect
    .poll(async () => {
      const edge = page.locator(
        '.edit-select-group [data-outlined="words"] i:nth-child(7)',
      );
      const drawnAt = ((await edge.boundingBox())!.x + 1 - picture.x) / scale;
      return Math.abs(drawnAt - 340) <= 1 / scale;
    })
    .toBe(true);
});

test("a group drag keys the clips with Position keyframes and leaves a locked clip where it is", async ({
  page,
  request,
}) => {
  const { project, at, commands, drawn } = await open(page, request);
  const base = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${base}/timeline`)).json(),
  );
  const keyed = await request.post(`${base}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        { frame: 0, value: { x: 0, y: 0 } },
        { frame: 60, value: { x: 60, y: 0 } },
      ].map((key) => ({
        type: "setKeyframe",
        clipId: "badge",
        property: "position",
        ...key,
      })),
    },
  });
  expect(keyed.ok()).toBe(true);
  await seekFrame(page, 30);
  await expect.poll(async () => (await drawn("badge")).left).toBe(230);
  const members = page.locator(
    ".edit-select-group [data-outlined]:not([hidden])",
  );
  const lefts = async () => [
    (await drawn("title")).left,
    (await drawn("badge")).left,
    (await drawn("words")).left,
  ];
  await page.mouse.click(...at(100, 125));
  await page.keyboard.down("Control");
  await page.mouse.click(...at(250, 125));
  await page.mouse.click(...at(350, 212));
  await page.keyboard.up("Control");
  await expect(members).toHaveCount(3);
  await page.getByRole("button", { name: "Lock V4", exact: true }).click();
  await expect(members).toHaveCount(2);
  await expect.poll(() => commands.length).toBe(1);

  await page.mouse.move(...at(100, 125));
  await page.mouse.down();
  await page.keyboard.down("Control");
  await page.mouse.move(...at(112, 134), { steps: 6 });
  await expect.poll(lefts).toEqual([72, 242, 340]);
  await page.mouse.up();
  await page.keyboard.up("Control");
  await expect.poll(() => commands.length).toBe(2);
  const saved = JSON.parse(commands[1]!).commands;
  expect(saved).toHaveLength(2);
  expect(saved).toContainEqual({
    type: "setClip",
    clipId: "title",
    x: 12,
    y: 9,
  });
  expect(saved).toContainEqual({
    type: "setKeyframe",
    clipId: "badge",
    property: "position",
    frame: 30,
    value: { x: 42, y: 9 },
  });
  await historyStep(page, "Undo");
  await expect(async () =>
    expect(await lefts()).toEqual([60, 230, 340]),
  ).toPass();
});

test("a quick drag released before the pick moves the pressed clip once", async ({
  page,
  request,
}) => {
  const hold = await holdPictureHit(page);
  const { at, selected, project, commands, drawn } = await open(page, request);
  const saved = () => pictureTimeline(request, project.id);
  const original = await saved();
  const release = await hold(at(240, 125), at(320, 165));
  expect(await saved()).toEqual(original);
  expect(commands).toHaveLength(0);
  expect(await drawn("badge")).toMatchObject({ left: 200, top: 110 });

  await release();
  await expect(selected).toHaveText("Badge");
  await expect.poll(saved).toMatchObject({ x: 80, y: 40 });
  const moved = await saved();
  expect(moved.revision).not.toBe(original.revision);
  await expect
    .poll(() => drawn("badge"))
    .toMatchObject({ left: 280, top: 150 });
  expect(commands).toHaveLength(1);

  await historyStep(page, "Undo");
  await expect.poll(saved).toEqual(original);
  await expect
    .poll(() => drawn("badge"))
    .toMatchObject({ left: 200, top: 110 });
  await historyStep(page, "Redo");
  await expect.poll(saved).toEqual(moved);
  await expect
    .poll(() => drawn("badge"))
    .toMatchObject({ left: 280, top: 150 });
  expect(commands).toHaveLength(1);
});

test("a picture menu cannot replace a newer selection or lift it through a locked title", async ({
  page,
  request,
}) => {
  const hold = await holdPictureHit(page);
  const { at, selected } = await open(
    page,
    request,
    composition.replace("#shot{inset:0;", "#shot{inset:0 0 0 150px;"),
  );
  const menu = page.getByRole("menu", { name: "Clip" });
  const lift = menu.getByRole("menuitem", { name: /^Lift/ });
  const release = await hold(at(240, 125), "menu");
  await page.mouse.click(...at(50, 315));
  await expect(selected).toHaveText("Slide");
  await release();
  await waitFrames(page);
  await expect(menu).toBeHidden();
  await expect(selected).toHaveText("Slide");

  await page.getByRole("button", { name: "Lock V2", exact: true }).click();
  // Blank picture, then a locked title over blank picture. Keep Slide selected in both cases.
  for (const x of [30, 100]) {
    await page.mouse.click(...at(x, 125), { button: "right" });
    await expect(menu).toBeVisible();
    await expect(lift).toHaveCount(0);
    await expect(selected).toHaveText("Slide");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }

  // The right side of the same locked title covers a selectable shot.
  await page.mouse.click(...at(175, 125), { button: "right" });
  await expect(lift).toBeEnabled();
  await expect(selected).toHaveText("Shot");
});

test("a click still selects when the pick arrives after pointer-up", async ({
  page,
  request,
}) => {
  const hold = await holdPictureHit(page);
  const { at, selected, commands } = await open(page, request);
  const release = await hold(at(240, 125));
  await expect(selected).toHaveCount(0);
  await release();
  await expect(selected).toHaveText("Badge");
  expect(commands).toHaveLength(0);
});

test("a drag pressed before the editor hears Undo was saved still moves the clip", async ({
  page,
  request,
}) => {
  const hold = await holdPictureHit(page);
  const { at, project, commands, drawn, selected } = await open(page, request);
  const saved = () => pictureTimeline(request, project.id);
  const original = await saved();
  const release = await hold(at(240, 125), at(320, 165));
  await release();
  await expect.poll(saved).toMatchObject({ x: 80, y: 40 });

  // The server saves Undo and the picture redraws from the file, but the editor reads the reply
  // only after a drag is waiting on its pick. The reply brings a new revision with the clips
  // the press already saw.
  await page.keyboard.press("Escape");
  await expect(selected).toHaveCount(0);
  const replied = Promise.withResolvers<void>();
  await page.route("**/history/undo", async (route) => {
    const response = await route.fetch();
    await replied.promise;
    await route.fulfill({ response });
  });
  await historyStep(page, "Undo");
  await expect
    .poll(saved)
    .toEqual({ ...original, revision: expect.any(String) });
  await expect
    .poll(() => drawn("badge"))
    .toMatchObject({ left: 200, top: 110 });
  const drag = await hold(at(240, 125), at(320, 165));
  const undone = page.waitForResponse("**/history/undo");
  replied.resolve();
  await undone;
  await waitFrames(page, 5);

  await drag();
  await expect.poll(saved).toMatchObject({ x: 80, y: 40 });
  await expect
    .poll(() => drawn("badge"))
    .toMatchObject({ left: 280, top: 150 });
  expect(commands).toHaveLength(2);
});

test("a delayed picture drag uses the modifier held at pointer-up", async ({
  page,
  request,
}) => {
  const hold = await holdPictureHit(page);
  const { at, project, commands, drawn } = await open(page, request);
  const saved = () => pictureTimeline(request, project.id);
  const original = await saved();
  const release = await hold(at(240, 125), at(320, 165), "Shift");
  expect(await saved()).toEqual(original);

  await release();
  await expect.poll(saved).toMatchObject({ x: 80, y: original.y });
  await expect
    .poll(() => drawn("badge"))
    .toMatchObject({ left: 280, top: 110 });
  expect(commands).toHaveLength(1);
});

test.describe("mixed pointer input", () => {
  test.use({ hasTouch: true });

  test("another pointer cannot move or release a held picture press", async ({
    page,
    request,
  }) => {
    const { at, project, commands, drawn } = await open(page, request);
    const saved = () => pictureTimeline(request, project.id);
    const original = await saved();
    await page.mouse.move(...at(240, 125));
    await page.mouse.down();
    try {
      await page.touchscreen.tap(...at(320, 165));
      await waitFrames(page, 8);
      expect(commands).toHaveLength(0);
      expect(await saved()).toEqual(original);
      expect(await drawn("badge")).toMatchObject({ left: 200, top: 110 });

      await page.keyboard.down("Control");
      await page.mouse.move(...at(300, 155));
      await expect
        .poll(() => drawn("badge"))
        .toMatchObject({ left: 260, top: 140 });
    } finally {
      await page.mouse.up();
      await page.keyboard.up("Control");
    }
    await expect.poll(saved).toMatchObject({ x: 60, y: 30 });
    expect(commands).toHaveLength(1);
  });
});

test("Escape, a new press, and a new revision discard an unanswered picture drag", async ({
  page,
  request,
}) => {
  const hold = await holdPictureHit(page);
  const { at, selected, project, commands, drawn } = await open(page, request);
  const saved = () => pictureTimeline(request, project.id);
  const original = await saved();

  for (const cancel of ["Escape", "new press", "new revision"] as const) {
    await test.step(cancel, async () => {
      await page.keyboard.press("Shift+A");
      await page.locator('[data-clip="title"]').click();
      await expect(selected).toHaveText("Title");
      const release = await hold(at(240, 125), at(320, 165));
      const before = await saved();
      expect(before).toEqual(original);
      if (cancel === "Escape") {
        await page.keyboard.press("Escape");
      } else if (cancel === "new press") {
        await page.mouse.click(...at(80, 28));
        await expect(selected).toHaveText("Lower");
      } else {
        const response = await request.post(
          `/api/cutroom/projects/${project.id}/commands`,
          {
            data: {
              expectedRevision: before.revision,
              commands: [{ type: "setClip", clipId: "title", x: 100 }],
            },
          },
        );
        expect(response.ok()).toBe(true);
        await expect(positionField(page)).toHaveValue("100 px");
      }
      const afterCancel = await saved();
      if (cancel === "new revision")
        expect(afterCancel.revision).not.toBe(before.revision);
      await release();
      await waitFrames(page, 3);
      await expect(selected).toHaveText(
        cancel === "new press" ? "Lower" : "Title",
      );
      expect(await saved()).toEqual(afterCancel);
      expect(commands).toHaveLength(0);
      expect(await drawn("badge")).toMatchObject({ left: 200, top: 110 });
    });
  }
});

test("a replacement preview discards a hit from the previous picture", async ({
  page,
  request,
}) => {
  const hold = await holdPictureHit(page);
  const { at, selected, project, commands, drawn } = await open(
    page,
    request,
    composition
      .replace(
        "<html>",
        `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Launch day"}]'>`,
      )
      .replace('id="title"', 'id="title" data-var-text="title"'),
  );
  const saved = () => pictureTimeline(request, project.id);
  const original = await saved();
  const release = await hold(at(240, 125), at(320, 165));
  const response = await request.put(
    `/api/cutroom/projects/${project.id}/variables/preview`,
    {
      data: { values: { title: "Replacement picture" } },
    },
  );
  expect(response.ok(), await response.text()).toBe(true);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#title"),
  ).toHaveText("Replacement picture");
  expect(await saved()).toEqual(original);
  await release();
  await waitFrames(page, 3);
  await expect(selected).toHaveCount(0);
  expect(await saved()).toEqual(original);
  expect(commands).toHaveLength(0);
  expect(await drawn("badge")).toMatchObject({ left: 200, top: 110 });
});

test("a drag still held when its picture is replaced moves the clip on the new one", async ({
  page,
  request,
}) => {
  await holdPictureHit(page);
  const { at, project, commands, drawn } = await open(
    page,
    request,
    composition
      .replace(
        "<html>",
        `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Launch day"}]'>`,
      )
      .replace('id="title"', 'id="title" data-var-text="title"'),
  );
  await page.mouse.move(...at(240, 125));
  await expect(
    page.locator('.edit-select-hover[data-outlined="badge"]'),
  ).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("hold-pick")));
  await page.mouse.down();
  await page.mouse.move(...at(300, 155), { steps: 3 });
  await expect(page.locator("html")).toHaveAttribute("data-held-pick", /./);
  const response = await request.put(
    `/api/cutroom/projects/${project.id}/variables/preview`,
    { data: { values: { title: "Replacement picture" } } },
  );
  expect(response.ok(), await response.text()).toBe(true);
  await expect(
    page.frameLocator("iframe[data-live]").locator("#title"),
  ).toHaveText("Replacement picture");
  await page.evaluate(() => window.dispatchEvent(new Event("release-pick")));
  await page.mouse.move(...at(320, 165));
  await expect
    .poll(() => drawn("badge"))
    .toMatchObject({ left: 280, top: 150 });
  await page.mouse.up();
  await expect
    .poll(() => pictureTimeline(request, project.id))
    .toMatchObject({ x: 80, y: 40 });
  expect(commands).toHaveLength(1);
});

test("a resting pointer outlines the clip a press would take and shows the move cursor", async ({
  page,
  request,
}) => {
  const { at, scale, selected, outlined } = await open(page, request);
  const surface = page.getByRole("application", { name: "Picture" });
  const hover = page.locator(".edit-select-hover");
  await expect(hover).toBeHidden();

  // Badge is drawn over Title, so a press here takes Badge.
  await page.mouse.move(...at(240, 125));
  await expect(hover).toHaveAttribute("data-outlined", "badge");
  await expect(hover).toBeVisible();
  near(
    await outlined(".edit-select-hover"),
    { left: 200, top: 110, width: 80, height: 30 },
    scale,
  );
  await expect(surface).toHaveCSS("cursor", "move");
  // Words is taken by its glyphs; the rest of its box shows the shot behind it.
  await page.mouse.move(...at(360, 212));
  await expect(hover).toHaveAttribute("data-outlined", "words");
  await page.mouse.move(...at(560, 290));
  await expect(hover).toHaveAttribute("data-outlined", "shot");

  // The selection's outline already marks a selected clip.
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  await page.mouse.move(...at(110, 130));
  await expect(surface).toHaveCSS("cursor", "move");
  await expect(hover).toBeHidden();
  // Alt-click steps past the selected Title to Shot, and holding Alt says so.
  await page.mouse.move(...at(240, 125));
  await expect(hover).toHaveAttribute("data-outlined", "badge");
  await page.keyboard.down("Alt");
  await expect(hover).toHaveAttribute("data-outlined", "shot");
  await page.keyboard.up("Alt");
  await expect(hover).toHaveAttribute("data-outlined", "badge");

  // A press takes over, and a playing picture would outrun the answer.
  await page.mouse.down();
  await expect(hover).toBeHidden();
  await page.mouse.up();
  await expect(selected).toHaveText("Badge");
  // A still pointer after the click still says where Alt would step next.
  await page.keyboard.down("Alt");
  await expect(hover).toHaveAttribute("data-outlined", "title");
  await expect(hover).toBeVisible();
  await page.keyboard.up("Alt");
  await expect(hover).toBeHidden();
  await page.mouse.move(...at(360, 212));
  await expect(hover).toHaveAttribute("data-outlined", "words");
  await page.keyboard.press("Space");
  await expect(hover).toBeHidden();
  await page.mouse.move(...at(362, 213));
  await page.mouse.move(...at(360, 212));
  await expect(hover).toBeHidden();
  await page.keyboard.press("Space");
  await page.mouse.move(...at(362, 213));
  await expect(hover).toHaveAttribute("data-outlined", "words");

  // Other tools keep the picture to themselves.
  await page.keyboard.press("c");
  await expect(hover).toBeHidden();
});

for (const kind of ["image", "video", "pipeline video"] as const)
  test(`a fitted ${kind} is outlined where it shows, and the bars beside it belong to what lies under them`, async ({
    page,
    request,
  }) => {
    const box = "position:absolute;inset:0;width:100%;height:100%";
    const clip = (id: string, track: number) =>
      `id="${id}" class="clip" data-start="0" data-duration="4" data-track-index="${track}" data-label="${id}"`;
    // The pipeline draws only footage with no page elements beneath it.
    const under =
      kind === "pipeline video"
        ? `<video ${clip("under", 0)} style="${box}" src="tall.mp4" muted></video>`
        : `<div ${clip("under", 0)} style="${box};background:#24406b"></div>`;
    const over =
      kind === "image"
        ? `<img ${clip("over", 1)} style="${box};object-fit:contain" src="wide.png">`
        : `<video ${clip("over", 1)} style="${box};object-fit:contain" src="wide.mp4" muted></video>`;
    const project = await createPositionProject(
      request,
      { name: "Fitted", width: 360, height: 640, duration: 4 },
      `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main id="main" data-composition-id="main" data-width="360" data-height="640" data-fps="30" data-duration="4">${under}${over}</main></body></html>`,
    );
    const source = (size: string, name: string) =>
      promisify(execFile)("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=${size}:rate=30:duration=4`,
        ...(name.endsWith(".png")
          ? ["-frames:v", "1"]
          : ["-pix_fmt", "yuv420p"]),
        join(project.path, name),
      ]);
    await Promise.all([
      source("320x160", kind === "image" ? "wide.png" : "wide.mp4"),
      source("360x640", "tall.mp4"),
    ]);
    await page.goto(`/#project/${project.id}`);
    await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
    if (kind === "pipeline video")
      await expect(page.locator(".edit-pipeline")).toHaveAttribute(
        "data-frame",
        "0",
      );
    const picture = (await page.locator(".edit-picture").boundingBox())!;
    const scale = picture.width / 360;
    const press = (x: number, y: number) =>
      page.mouse.click(picture.x + x * scale, picture.y + y * scale);
    const outline = page.locator(".edit-select-outline");

    // Twice as wide as tall, it fills 180 of the frame's 640 pixels, in the middle.
    await press(180, 320);
    await expect(outline).toHaveAttribute("data-outlined", "over");
    const edge = async (index: number) =>
      (await outline.locator("i").nth(index).boundingBox())!.y;
    const pixel = 2 / scale;
    expect(
      Math.abs((await edge(4)) - picture.y - 230 * scale),
    ).toBeLessThanOrEqual(pixel);
    expect(
      Math.abs((await edge(5)) - picture.y - 410 * scale),
    ).toBeLessThanOrEqual(pixel);

    await press(180, 100);
    await expect(outline).toHaveAttribute("data-outlined", "under");
  });

test("a fitted image inside a layer turned on its side is outlined where it shows", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Turned", width: 360, height: 640, duration: 4 },
    `<!doctype html><html><body style="margin:0"><main data-composition-id="main" data-width="360" data-height="640" data-fps="30" data-duration="4" style="position:relative;width:360px;height:640px;overflow:hidden"><div style="position:absolute;inset:0;transform:rotate(90deg)"><img id="over" class="clip" data-start="0" data-duration="4" data-track-index="0" data-label="Over" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" src="wide.png"></div></main></body></html>`,
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x160",
    "-frames:v",
    "1",
    join(project.path, "wide.png"),
  ]);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const scale = picture.width / 360;
  await page.mouse.click(picture.x + 180 * scale, picture.y + 320 * scale);
  const outline = page.locator(".edit-select-outline");
  await expect(outline).toHaveAttribute("data-outlined", "over");
  // The 360 × 180 picture stands upright, in the middle of the frame.
  const sides = await outline.locator("i").evaluateAll((lines) => {
    const boxes = lines.slice(4).map((line) => line.getBoundingClientRect());
    return {
      top: Math.min(...boxes.map((box) => box.top)),
      width:
        Math.max(...boxes.map((box) => box.right)) -
        Math.min(...boxes.map((box) => box.left)),
      height:
        Math.max(...boxes.map((box) => box.bottom)) -
        Math.min(...boxes.map((box) => box.top)),
    };
  });
  const pixel = 2 / scale;
  expect(Math.abs(sides.top - picture.y - 140 * scale)).toBeLessThanOrEqual(
    pixel,
  );
  expect(Math.abs(sides.width - 180 * scale)).toBeLessThanOrEqual(2 * pixel);
  expect(Math.abs(sides.height - 360 * scale)).toBeLessThanOrEqual(2 * pixel);
});

test("a seek under a resting pointer drops the move cursor with the outline", async ({
  page,
  request,
}) => {
  const { at } = await open(page, request);
  const surface = page.getByRole("application", { name: "Picture" });
  const hover = page.locator(".edit-select-hover");
  await page.mouse.move(...at(50, 315));
  await expect(hover).toHaveAttribute("data-outlined", "slide");
  await expect(surface).toHaveCSS("cursor", "move");
  // Slide moves away by the last frame; nothing is known under the pointer until it moves.
  await page.keyboard.press("End");
  await expect(hover).toBeHidden();
  await expect(surface).toHaveCSS("cursor", "default");
});

test("a double-click on a text clip puts its words in the Text field", async ({
  page,
  request,
}) => {
  const { at, scale, commands, selected } = await open(page, request);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const text = inspector.getByRole("textbox", { name: "Text", exact: true });
  const words = () =>
    page.frameLocator("iframe[data-live]").locator("#words").innerText();
  /** The picture re-centres when the inspector closes, so measure it again. */
  const now = async (x: number, y: number) => {
    const box = (await page.locator(".edit-picture").boundingBox())!;
    return [box.x + x * scale, box.y + y * scale] as const;
  };

  // The section is collapsed and the inspector closed: the double-click opens both.
  await page.mouse.click(...at(360, 212));
  await expect(selected).toHaveText("Words");
  await inspector.locator("summary").filter({ hasText: "Text" }).click();
  await expect(text).toBeHidden();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await expect(inspector).toBeHidden();
  await page.locator('[data-clip="shot"]').click();

  await page.mouse.dblclick(...(await now(360, 212)), { delay: 40 });
  await expect(selected).toHaveText("Words");
  await expect(text).toBeFocused();
  expect(
    await text.evaluate((field: HTMLTextAreaElement) =>
      field.value.slice(field.selectionStart, field.selectionEnd),
    ),
  ).toBe("Small words");
  // Typing replaces the words, and Enter saves them as one step.
  await page.keyboard.type("Big words");
  await page.keyboard.press("Enter");
  await expect(text).not.toBeFocused();
  await expect.poll(words).toBe("Big words");
  expect(commands.map((sent) => JSON.parse(sent).commands)).toEqual([
    [{ type: "setClip", clipId: "words", text: "Big words" }],
  ]);
  await historyStep(page, "Undo");
  await expect.poll(words).toBe("Small words");

  // A shape has no words: the double-click only selects it.
  await page.mouse.dblclick(...(await now(240, 125)), { delay: 40 });
  await expect(selected).toHaveText("Badge");
  await expect(text).toHaveCount(0);
  await expect(
    page.getByRole("application", { name: "Picture" }),
  ).toBeFocused();
});

test("a drag leaves the clip on whole pixels and keeps a typed fraction on the axis it did not move", async ({
  page,
  request,
}) => {
  // Title is 201 px wide, so its centre sits on a half pixel and the frame's centre is 118.5 away.
  const { at, commands, selected, drawn } = await open(
    page,
    request,
    composition.replace(
      "#title{left:60px;top:100px;width:200px",
      "#title{left:101px;top:100px;width:201px",
    ),
  );
  const x = positionField(page, "Position X");
  const y = positionField(page, "Position Y");
  const guide = page.locator('.edit-select-guides i[data-axis="x"]');
  const sent = () => JSON.parse(commands.at(-1)!).commands;

  await page.mouse.click(...at(110, 125));
  await expect(selected).toHaveText("Title");
  await y.fill("10.5");
  await y.press("Enter");
  await expect.poll(() => commands.length).toBe(1);
  await expect.poll(async () => (await drawn("title")).top).toBe(110.5);

  // Shift keeps the drag level; three pixels short of the centre it snaps there.
  await page.mouse.move(...at(110, 135.5));
  await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.mouse.move(...at(225.5, 137), { steps: 6 });
  await expect(guide).toBeVisible();
  // The fields and the picture show the whole pixel the release will save.
  await expect(x).toHaveValue("119 px");
  await expect(y).toHaveValue("10.5 px");
  await expect.poll(async () => (await drawn("title")).left).toBe(220);
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect.poll(() => commands.length).toBe(2);
  expect(sent()).toEqual([
    { type: "setClip", clipId: "title", x: 119, y: 10.5 },
  ]);
  await expect(x).toHaveValue("119 px");
  await expect.poll(async () => (await drawn("title")).left).toBe(220);

  // One undo takes the whole drag back.
  await historyStep(page, "Undo");
  await expect(x).toHaveValue("0 px");
  await expect(y).toHaveValue("10.5 px");
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 700 },
])
  test(`the open inspector leaves the picture and transport whole at ${viewport.width}x${viewport.height}`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport);
    const { selected, commands } = await open(page, request);
    const inspector = page.getByRole("complementary", { name: "Inspector" });
    await page.locator(".tl-ruler").click({ position: { x: 40, y: 12 } });
    await page.keyboard.press("i");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("o");
    await page.locator('[data-clip="badge"]').click();
    const toggle = page.getByRole("button", { name: "Inspector", exact: true });
    if ((await toggle.getAttribute("aria-pressed")) !== "true")
      await toggle.click();
    await expect(selected).toHaveText("Badge");

    const edge = (await inspector.boundingBox())!.x;
    const right = async (target: Locator) => {
      const box = (await target.boundingBox())!;
      return box.x + box.width;
    };
    const picture = page.locator(".edit-picture");
    await expect.poll(() => right(picture)).toBeLessThanOrEqual(edge);
    expect((await picture.boundingBox())!.width).toBeGreaterThan(300);
    // The inspector opens between the header and the bar, so it covers none of their controls.
    for (const name of ["Snapping", "More", "Fullscreen"])
      expect(
        await page
          .getByRole("button", { name, exact: true })
          .evaluate((button) => {
            const box = button.getBoundingClientRect();
            const hit = document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2,
            );
            return button.contains(hit);
          }),
      ).toBe(true);
    expect(
      await page
        .locator(".shell-head")
        .evaluate((row) => row.scrollWidth <= row.clientWidth),
    ).toBe(true);

    // The far corner of the picture still takes a press and a drag.
    const box = (await picture.boundingBox())!;
    const corner = [box.x + box.width - 12, box.y + 12] as const;
    await page.mouse.click(...corner);
    await expect(selected).toHaveText("Shot");
    await page.mouse.move(...corner);
    await page.mouse.down();
    await page.mouse.move(corner[0] - 40, corner[1] + 20, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(() => JSON.parse(commands.at(-1)!).commands)
      .toMatchObject([{ type: "setClip", clipId: "shot" }]);
  });

test("arrow keys nudge the selected clip while the picture has focus", async ({
  page,
  request,
}) => {
  const { at, commands, selected, drawn } = await open(page, request);
  const x = positionField(page, "Position X");
  const y = positionField(page, "Position Y");
  const time = page.getByRole("button", {
    name: "Current time. Click to type a time.",
    exact: true,
  });
  const handle = page.locator(".edit-select-outline b").first();
  const grabbed = page.locator(".edit-select[data-grabbed]");
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");

  // A click that only selects leaves the arrows with the playhead.
  await expect(handle).toBeVisible();
  await expect(grabbed).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(time).toHaveText("00:00:00:01");
  await page.keyboard.press("Home");
  await expect(time).toHaveText("00:00:00:00");
  expect(commands).toHaveLength(0);

  // Grabbing the selected clip fills its handles and hands it the arrows.
  await page.mouse.click(...at(100, 125));
  await expect(grabbed).toHaveCount(1);

  // A held key is one move and one undo step.
  await page.keyboard.down("ArrowRight");
  await page.keyboard.down("ArrowRight");
  await page.keyboard.down("ArrowRight");
  await expect.poll(async () => (await drawn("title")).left).toBe(63);
  expect(commands).toHaveLength(0);
  await page.keyboard.up("ArrowRight");
  await expect(x).toHaveValue("3 px");
  await expect.poll(() => commands.length).toBe(1);
  await page.keyboard.press("Shift+ArrowDown");
  await expect(y).toHaveValue("10 px");
  await expect.poll(() => commands.length).toBe(2);
  await expect(time).toHaveText("00:00:00:00");
  await historyStep(page, "Undo");
  await historyStep(page, "Undo");
  await expect(x).toHaveValue("0 px");
  await expect(y).toHaveValue("0 px");
  // The fields show Undo at once. Wait for the restored picture, retrying if Undo
  // replaces the iframe while Playwright is reading it.
  await expect(async () => {
    expect(await drawn("title")).toMatchObject({ left: 60, top: 100 });
  }).toPass({ timeout: 15_000 });

  // A drag is a grab too, and a press in the timeline gives the arrows back to the playhead.
  await page.mouse.move(...at(100, 125));
  await page.mouse.down();
  // Lower's left edge is within snapping reach, and it joins the snap lines whenever the
  // preview lists the clips, so Ctrl holds the title where the pointer puts it.
  await page.keyboard.down("Control");
  await page.mouse.move(...at(104, 125), { steps: 2 });
  // The drag starts once the preview says what is under the press; Esc before that only
  // cancels the press.
  await expect.poll(async () => (await drawn("title")).left).toBe(64);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.keyboard.up("Control");
  await expect.poll(async () => (await drawn("title")).left).toBe(60);
  await expect(grabbed).toHaveCount(1);
  const title = page.locator('[data-clip="title"]');
  await title.click();
  await expect(grabbed).toHaveCount(0);
  await expect(selected).toHaveCount(0);
  await title.click();
  await page.keyboard.press("ArrowRight");
  await expect(time).toHaveText("00:00:00:01");
  await expect(x).toHaveValue("0 px");
  expect(commands).toHaveLength(2);
});

test("corner handles scale the grabbed clip about its centre, live, with Shift for one axis", async ({
  page,
  request,
}) => {
  const { at, commands, selected, drawn } = await open(page, request);
  const scaleX = positionField(page, "Scale X");
  const scaleY = positionField(page, "Scale Y");
  // Title is 200 x 50 at (60, 100): its centre is (160, 125), its bottom right (260, 150).
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  await page.mouse.click(...at(100, 125));
  const corner = page.locator('.edit-select-outline b[data-corner="se"]');
  await expect(corner).toBeVisible();
  const pull = async (to: readonly [number, number]) => {
    await page.mouse.move(...at(260, 150));
    await page.mouse.down();
    await page.mouse.move(...to, { steps: 4 });
  };

  // Half again along the diagonal is 150%, drawn live and shown in the fields.
  await pull(at(310, 162.5));
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 10, top: 87.5, width: 300, height: 75 });
  await expect(scaleX).toHaveValue("150%");
  expect(commands).toHaveLength(0);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 60, top: 100, width: 200, height: 50 });
  await expect(scaleX).toHaveValue("100%");
  expect(commands).toHaveLength(0);

  await pull(at(310, 162.5));
  await page.mouse.up();
  await expect.poll(() => commands.length).toBe(1);
  expect(JSON.parse(commands[0]!).commands).toEqual([
    { type: "setClip", clipId: "title", scale: 1.5 },
  ]);
  await expect(scaleX).toHaveValue("150%");
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 10, top: 87.5, width: 300, height: 75 });
  await page.keyboard.press("Control+z");
  await expect(scaleX).toHaveValue("100%");
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 60, top: 100, width: 200, height: 50 });

  // Shift scales each axis alone: straight right widens the clip and keeps its height.
  await expect(corner).toBeVisible();
  await page.keyboard.down("Shift");
  await pull(at(310, 150));
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect.poll(() => commands.length).toBe(2);
  expect(JSON.parse(commands[1]!).commands).toEqual([
    { type: "setClip", clipId: "title", scaleX: 1.5, scaleY: 1 },
  ]);
  await expect(scaleY).toHaveValue("100%");
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 10, top: 100, width: 300, height: 50 });
});

test("a drag from just outside a corner turns the clip, and its outline turns with it", async ({
  page,
  request,
}) => {
  const { at, commands, selected, drawn } = await open(page, request);
  const rotation = positionField(page, "Rotation");
  // Title is 200 x 50 at (60, 100): its centre is (160, 125), its top right (260, 100).
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  const corner = page.locator('.edit-select-outline b[data-corner="ne"]');
  await expect(corner).toBeVisible();
  const grip = async () => {
    const box = (await corner.boundingBox())!;
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };
  const near = async (x: number, y: number) => {
    const [left, top] = at(x, y);
    await expect
      .poll(async () => {
        const grabbed = await grip();
        return Math.hypot(grabbed[0] - left, grabbed[1] - top);
      })
      .toBeLessThan(3);
  };
  await near(260, 100);
  const turn = async () => {
    await page.mouse.move(...at(268, 92));
    await page.mouse.down();
    // A quarter turn about the centre, a little short: it holds at 90°.
    await page.mouse.move(...at(195, 232), { steps: 6 });
  };

  await turn();
  await expect(rotation).toHaveValue("90°");
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 135, top: 25, width: 50, height: 200 });
  await near(185, 225);
  expect(commands).toHaveLength(0);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 60, top: 100, width: 200, height: 50 });
  await expect(rotation).toHaveValue("0°");
  expect(commands).toHaveLength(0);

  await turn();
  await page.mouse.up();
  await expect.poll(() => commands.length).toBe(1);
  expect(JSON.parse(commands[0]!).commands).toEqual([
    { type: "setClip", clipId: "title", rotation: 90 },
  ]);
  await near(185, 225);
  // The turned clip is picked where it is drawn, not in the upright box around it.
  await page.mouse.click(...at(160, 200));
  await expect(selected).toHaveText("Title");
  await page.keyboard.press("Control+z");
  await expect(rotation).toHaveValue("0°");
  await near(260, 100);
});

test("Alt scales from the opposite corner in one undo step", async ({
  page,
  request,
}) => {
  const { at, commands, selected, drawn } = await open(page, request);
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  await expect(
    page.locator('.edit-select-outline b[data-corner="se"]'),
  ).toBeVisible();
  await page.mouse.move(...at(260, 150));
  await page.mouse.down();
  await page.keyboard.down("Alt");
  await page.mouse.move(...at(560, 225), { steps: 4 });
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 60, top: 100, width: 500, height: 125 });
  await expect(positionField(page, "Position X")).toHaveValue("150 px");
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect.poll(() => commands.length).toBe(1);
  expect(JSON.parse(commands[0]!).commands).toEqual([
    { type: "setClip", clipId: "title", scale: 2.5 },
    { type: "setClip", clipId: "title", x: 150, y: 37.5 },
  ]);
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => drawn("title"))
    .toEqual({ left: 60, top: 100, width: 200, height: 50 });
});

test("a tall clip that fills a wide frame keeps handles in view, which scale and turn it", async ({
  page,
  request,
}) => {
  const { project, at } = await open(
    page,
    request,
    composition.replace(
      "</main>",
      '<img id="tall" src="tall.png" class="clip" data-start="0" data-duration="4" data-track-index="7" data-label="Tall" style="inset:0;width:100%;height:100%;object-fit:contain;scale:3.2"></main>',
    ),
  );
  await promisify(execFile)("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=90x160"],
    ...["-frames:v", "1", join(project.path, "tall.png")],
  ]);
  await page.reload();
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await page.mouse.click(...at(320, 180));
  const outline = page.locator(".edit-select-outline");
  await expect(outline).toHaveAttribute("data-outlined", "tall");
  const stage = (await page.locator(".edit-picture").boundingBox())!;
  for (const corner of ["nw", "ne", "sw", "se"]) {
    const box = (await outline
      .locator(`b[data-corner="${corner}"]`)
      .boundingBox())!;
    expect(box.x, corner).toBeGreaterThan(stage.x - 10);
    expect(box.y, corner).toBeGreaterThan(stage.y - 10);
    expect(box.x, corner).toBeLessThan(stage.x + stage.width + 10);
    expect(box.y, corner).toBeLessThan(stage.y + stage.height + 10);
  }
  const drag = async (outside: number, x: number, y: number) => {
    const box = (await outline.locator('b[data-corner="se"]').boundingBox())!;
    const from = [
      box.x + box.width / 2 + outside,
      box.y + box.height / 2 + outside,
    ] as const;
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move(from[0] + x, from[1] + y, { steps: 5 });
    await page.mouse.up();
  };
  const clip = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.find(({ id }) => id === "tall")!;
  await drag(0, -40, -80);
  await expect.poll(async () => (await clip()).scaleX).toBeLessThan(3.1);
  await drag(9, -120, 0);
  await expect
    .poll(async () => (await clip()).rotation ?? 0)
    .toBeGreaterThan(5);
});

test("a drag from below a bottom corner of a clip that fills the frame turns it, and the line under it still scrubs", async ({
  page,
  request,
}) => {
  const { commands } = await open(
    page,
    request,
    composition.replace(
      "</main>",
      '<div id="full" class="clip" data-start="0" data-duration="4" data-track-index="7" data-label="Full" style="position:absolute;inset:0;background:navy"></div></main>',
    ),
  );
  await page.locator('.tl-lanes [data-clip="full"]').click();
  const outline = page.locator(".edit-select-outline");
  await expect(outline).toHaveAttribute("data-outlined", "full");
  const clock = page.getByRole("button", { name: /^Current time/ });
  const rotation = positionField(page, "Rotation");
  for (const [corner, inward] of [
    ["sw", 1],
    ["se", -1],
  ] as const) {
    const box = (await outline
      .locator(`b[data-corner="${corner}"]`)
      .boundingBox())!;
    const x = box.x + box.width / 2 + inward * 11;
    const y = box.y + box.height / 2 + 5;
    const before = await clock.textContent();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 60, { steps: 4 });
    await expect(rotation, corner).not.toHaveValue("0°");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(rotation, corner).toHaveValue("0°");
    await expect(clock).toHaveText(before!);

    const rail = (await page.locator(".programme-rail").boundingBox())!;
    await page.mouse.click(x, rail.y + rail.height / 2);
    await expect(clock, corner).not.toHaveText(before!);
  }
  expect(commands).toHaveLength(0);
});

for (const release of ["before", "after"] as const)
  test(`a superseded handoff keeps a cancelled drag grabbed when pointerup is ${release} the restore`, async ({
    page,
    request,
  }, info) => {
    await page.addInitScript(() => {
      window.addEventListener("message", (event) => {
        const body = document.body;
        if (
          !body?.hasAttribute("data-hold-restore") ||
          event.data?.source !== "cutroom-viewer" ||
          event.data.action !== "position" ||
          event.data.x !== 0
        )
          return;
        event.stopImmediatePropagation();
        body.removeAttribute("data-hold-restore");
        body.dataset.restoreHeld = "";
        window.addEventListener(
          "release-restore",
          () => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: event.data,
                source: event.source,
                origin: event.origin,
              }),
            );
          },
          { once: true },
        );
      });
    });
    const { at, selected, drawn, commands } = await open(page, request);
    const picture = page.getByRole("application", { name: "Picture" });
    const handle = page.locator(".edit-select-outline b").first();
    await page.mouse.click(...at(100, 125));
    await expect(selected).toHaveText("Title");
    await page.mouse.click(...at(100, 125));
    await expect(handle).toBeVisible();

    // Hold the next document's fully visible paint so another edit supersedes its promotion.
    await page.addInitScript(() => {
      if (window === window.top) return;
      let observing = false;
      window.addEventListener(
        "message",
        (event) => {
          if (event.data?.source !== "cutroom-viewer") return;
          if (event.data.action === "observe-position") observing = true;
          if (observing && event.data.action === "paint")
            event.stopImmediatePropagation();
        },
        true,
      );
    });
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => commands.length).toBe(1);
    await expect(
      page.locator('.edit-stage[data-handoff="promoting"]'),
    ).toBeVisible();

    let resume = () => {};
    const loading = new Promise<void>((resolve) => {
      resume = resolve;
    });
    await page.route("**/isolated-preview?*", async (route) => {
      await loading;
      await route.continue();
    });
    try {
      await historyStep(page, "Undo");
      await expect(
        page.locator('.edit-stage[data-handoff="loading"]'),
      ).toBeVisible();
      // The retained picture is now the live document again. It must still answer hits.
      await expect(positionField(page)).toHaveValue("0 px");
      expect((await drawn("title")).left).toBe(61);
      await page.mouse.move(...at(100, 125));
      await page.mouse.down();
      // Lower's left edge is four pixels away; this drag is about the handoff, not snapping.
      await page.keyboard.down("Control");
      await page.mouse.move(...at(104, 125), { steps: 2 });
      await expect.poll(async () => (await drawn("title")).left).toBe(64);
      await expect(handle).toBeVisible();

      // Delay the actual restore write, independently of Escape and the physical release.
      const body = page.frameLocator("iframe[data-live]").locator("body");
      await body.evaluate((body) => {
        body.dataset.holdRestore = "";
      });
      await page.keyboard.press("Escape");
      await expect(body).toHaveAttribute("data-restore-held", "");
      expect((await drawn("title")).left).toBe(64);
      if (release === "before") await page.mouse.up();
      await body.evaluate(() =>
        window.dispatchEvent(new Event("release-restore")),
      );
      await expect.poll(async () => (await drawn("title")).left).toBe(60);
      if (release === "after") await page.mouse.up();
      await page.keyboard.up("Control");

      await expect(selected).toHaveText("Title");
      await expect(picture).toBeFocused();
      await expect(handle).toBeVisible();
      await page.screenshot({ path: info.outputPath("cancelled-drag.png") });
      expect(commands).toHaveLength(1);
      await page.keyboard.press("ArrowRight");
      await expect(positionField(page)).toHaveValue("1 px");
      await expect.poll(() => commands.length).toBe(2);
      await expect(
        page.getByRole("button", {
          name: "Current time. Click to type a time.",
          exact: true,
        }),
      ).toHaveText("00:00:00:00");
    } finally {
      resume();
      await page.unrouteAll({ behavior: "wait" });
    }
  });

test("agents see edits and Undo while the same title stays selected", async ({
  page,
  request,
}) => {
  const { project, at } = await open(page, request);
  const published = async () => {
    const reply = await request.get(`/api/projects/${project.id}/selection`);
    return (await reply.json()).selection;
  };
  await page.mouse.click(...at(100, 125));
  await expect.poll(published).toMatchObject({
    textContent: "Launch day",
    boundingBox: { x: 60 },
  });
  const words = page
    .getByRole("complementary", { name: "Inspector" })
    .getByRole("textbox", { name: "Text", exact: true });
  await words.fill("Tomorrow");
  await words.press("Enter");
  await expect.poll(published).toMatchObject({ textContent: "Tomorrow" });

  const x = positionField(page);
  await x.fill("40");
  await x.press("Enter");
  await expect.poll(published).toMatchObject({ boundingBox: { x: 100 } });
  await historyStep(page, "Undo");
  await expect.poll(published).toMatchObject({
    textContent: "Tomorrow",
    boundingBox: { x: 60 },
  });
});

test("the inspector edits a title's words in one undo step and refuses text with markup", async ({
  page,
  request,
}) => {
  const { project, at, commands, selected } = await open(page, request);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const text = inspector.getByRole("textbox", { name: "Text", exact: true });
  const words = () =>
    page.frameLocator("iframe[data-live]").locator("#title").innerText();
  const source = () => readFile(join(project.path, "index.html"), "utf8");

  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  await expect(text).toHaveValue("Launch day");
  await text.fill("Ship & tell");
  await text.press("Shift+Enter");
  await text.pressSequentially("today");
  await text.press("Enter");
  await expect(text).not.toBeFocused();
  await expect(text).toHaveValue("Ship & tell\ntoday");
  const timelineText = page.locator('[data-clip-label="title"] .tl-text');
  await expect(timelineText).toHaveText("Ship & tell");
  await expect.poll(words).toBe("Ship & tell\ntoday");
  expect(await source()).toContain(">Ship &amp; tell<br>today</div>");
  expect(commands).toHaveLength(1);
  await expect(
    inspector.locator(".inspector-changes li").first(),
  ).toContainText("Set text to “Ship & tell today”");

  await historyStep(page, "Undo");
  await expect(text).toHaveValue("Launch day");
  await expect.poll(words).toBe("Launch day");
  await expect(timelineText).toHaveText("Launch day");
  expect(await source()).toContain(">Launch day</div>");

  // Escape drops what was typed.
  await text.fill("Never saved");
  await text.press("Escape");
  await expect(text).toHaveValue("Launch day");
  expect(commands).toHaveLength(1);

  // Shapes have no words, so no field.
  await page.locator('[data-clip="badge"]').click();
  await expect(selected).toHaveText("Badge");
  await expect(text).toHaveCount(0);

  await page.locator('[data-clip="lower"]').click();
  await expect(selected).toHaveText("Lower");
  await expect(text).toBeDisabled();
  await expect(text).toHaveValue("Ada Park Editor");
  await expect(inspector).toContainText(
    "These words are in several parts. Choose one below to edit it.",
  );
  expect(await source()).toContain("<b>Ada Park</b> <span>Editor</span>");
});

test("a held picture drag refuses a concurrent edit to the same clip", async ({
  page,
  request,
}) => {
  const { project, at, selected, drawn } = await open(page, request);
  await page.mouse.move(...at(100, 125));
  await page.mouse.down();
  await page.mouse.move(...at(120, 125), { steps: 4 });
  await expect(selected).toHaveText("Title");
  await expect.poll(async () => (await drawn("title")).left).toBe(80);
  const path = `/api/cutroom/projects/${project.id}/timeline`;
  const before = TimelineViewSchema.parse(
    await (await request.get(path)).json(),
  );
  const loaded = page.waitForResponse(
    (r) => r.request().method() === "GET" && new URL(r.url()).pathname === path,
  );
  const changed = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: before.revision,
        commands: [{ type: "setClip", clipId: "title", x: 100 }],
      },
    },
  );
  expect(changed.ok()).toBe(true);
  await loaded;
  await page.mouse.up();
  await expect(
    page.locator(".toast").filter({ hasText: "changed those clips first" }),
  ).toBeVisible();
  await expect(positionField(page)).toHaveValue("100 px");
  const after = TimelineViewSchema.parse(
    await (await request.get(path)).json(),
  );
  expect(after.timeline.clips.find((c) => c.id === "title")!.x).toBe(100);
  await expect.poll(async () => (await drawn("title")).left).toBe(160);
});

test("a border paints only its edges when choosing a clip", async ({
  page,
  request,
}) => {
  const { at, selected } = await open(
    page,
    request,
    composition.replace(
      "#words{",
      "#words{border:15px solid white;box-sizing:border-box;",
    ),
  );
  await page.mouse.click(...at(345, 260));
  await expect(selected).toHaveText("Words");
  await page.mouse.click(...at(100, 180));
  await expect(selected).toHaveText("Shot");
  await page.mouse.click(...at(500, 280));
  await expect(selected).toHaveText("Shot");
});

test("changing tools releases the picture's arrow keys and hides the grab handles", async ({
  page,
  request,
}) => {
  const { at, selected, commands } = await open(page, request);
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  await page.mouse.click(...at(100, 125));
  const handle = page.locator(".edit-select-outline b").first();
  await expect(handle).toBeVisible();
  await page.keyboard.press("c");
  await expect(handle).toBeHidden();
  await expect(
    page.getByRole("application", { name: "Picture" }),
  ).not.toBeFocused();
  await page.keyboard.press("a");
  await expect(handle).toBeVisible();
  await expect(page.locator(".edit-select[data-grabbed]")).toHaveCount(0);
  await expect(
    page.getByRole("application", { name: "Picture" }),
  ).toHaveAttribute("title", /click the selected clip again/i);
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("button", {
      name: "Current time. Click to type a time.",
      exact: true,
    }),
  ).toHaveText("00:00:00:01");
  expect(commands).toHaveLength(0);
});

test("class-targeted script text saves and warns only where the shown frame replaces it", async ({
  page,
  request,
}) => {
  const html = composition
    .replace("#title{", "#title{text-transform:uppercase;")
    .replace('id="title" class="clip"', 'id="title" class="clip live-title"')
    .replace(
      "window.__timelines.main=",
      "const words=document.querySelector('.live-title'); const saved=words.textContent; const state={t:0}; window.__timelines.main=",
    )
    .replace(
      ".to('#slide'",
      ".to(state,{t:3,duration:3,ease:'none',onUpdate:()=>{words.textContent=state.t>=1&&state.t<2?'Script words':saved}},0).to('#slide'",
    );
  const { project, at } = await open(page, request, html);
  await page.mouse.click(...at(100, 125));
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  const field = inspector.getByRole("textbox", { name: "Text", exact: true });
  const warning = inspector.getByRole("status");
  await expect(field).toBeEnabled();
  await field.fill("Committed words");
  await field.press("Enter");
  await expect(field).toHaveValue("Committed words");
  await expect(
    page.frameLocator("iframe[data-live]").locator("#title"),
  ).toHaveText("Committed words");
  await expect(warning).toHaveCount(0);
  for (const frame of [30, 60, 30, 0]) {
    await seekFrame(page, frame);
    if (frame === 30) {
      await expect(warning).toHaveText(
        "This clip's script replaces its text at 00:00:01:00.",
      );
      await expect(field).toBeEnabled();
    } else await expect(warning).toHaveCount(0);
  }
  expect(await readFile(join(project.path, "index.html"), "utf8")).toContain(
    ">Committed words</div>",
  );
});

test("inline pre-line edits retain both lines and uncertain stylesheet whitespace is disabled", async ({
  page,
  request,
}) => {
  const multiline = composition.replace(
    ">Launch day</div>",
    ">First line\nSecond line</div>",
  );
  const { project, at } = await open(
    page,
    request,
    multiline.replace(
      'id="title" class="clip"',
      'id="title" class="clip" style="white-space:pre-line"',
    ),
  );
  await page.mouse.click(...at(100, 125));
  const field = page
    .getByRole("complementary", { name: "Inspector" })
    .getByRole("textbox", { name: "Text", exact: true });
  await expect(field).toHaveValue("First line\nSecond line");
  await expect(field).toBeEnabled();
  await field.fill("Updated line\nSecond line");
  await field.press("Enter");
  await expect(
    page.frameLocator("iframe[data-live]").locator("#title"),
  ).toHaveText("Updated lineSecond line");
  // The picture shows the words as they are typed, before they are saved.
  await expect
    .poll(() => readFile(join(project.path, "index.html"), "utf8"))
    .toContain("Updated line<br>Second line");
  const styled = await open(
    page,
    request,
    multiline.replace("#title{", "#title{white-space:pre-line;"),
  );
  await page.mouse.click(...styled.at(100, 125));
  await expect(field).toHaveValue("First line\nSecond line");
  await expect(field).toBeDisabled();
  await expect(
    page.getByRole("complementary", { name: "Inspector" }),
  ).toContainText(
    "This text may preserve source line breaks. Edit it in the source.",
  );
  expect(
    await readFile(join(styled.project.path, "index.html"), "utf8"),
  ).toContain("First line\nSecond line");
});

test("pointer-events stays authored in editor, thumbnail, timeline_view and MP4", async ({
  page,
  request,
  baseURL,
}, info) => {
  test.setTimeout(120_000);
  const project = await createPositionProject(
    request,
    { name: "Pointer style parity", width: 320, height: 240, duration: 1 },
    `<!doctype html><html><head><style>html,body{margin:0}main{width:320px;height:240px}#paint{position:absolute;inset:0;pointer-events:none}</style></head><body><main id="main" data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="1"><div id="paint" data-start="0" data-duration="1"></div></main><script>const paint=document.getElementById('paint'); function draw(){paint.style.background=getComputedStyle(paint).pointerEvents==='none'?'rgb(0,255,0)':'rgb(255,0,255)';requestAnimationFrame(draw)}draw();</script></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const painted = page.frameLocator("iframe[data-live]").locator("#paint");
  await expect(painted).toHaveCSS("pointer-events", "none");
  const authoredStyle = await painted.getAttribute("style");
  // Hit-testing still selects the pointer-transparent clip, without changing its paint.
  await page.locator(".edit-select").click({ position: { x: 100, y: 100 } });
  await expect(page.locator(".inspector-clip strong")).toHaveText("Paint");
  await expect(painted).toHaveCSS("pointer-events", "none");
  await expect(painted).toHaveCSS("background-color", "rgb(0, 255, 0)");
  expect(await painted.getAttribute("style")).toBe(authoredStyle);
  const editor = info.outputPath("editor.png");
  await painted.screenshot({ path: editor });
  const thumb = await request.get(
    `/api/projects/${project.id}/thumbnail/index.html?t=0&format=jpeg&output=source`,
  );
  expect(thumb.ok()).toBe(true);
  const thumbnail = info.outputPath("thumbnail.jpg");
  await writeFile(thumbnail, await thumb.body());
  const client = new Client({ name: "pointer-style-parity", version: "1.0" });
  const timeline = info.outputPath("timeline-view.jpg");
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
        requestInit: { headers: { origin: baseURL! } },
      }),
    );
    const result = await client.callTool({
      name: "timeline_view",
      arguments: { projectId: project.id, frame: 0 },
    });
    expect(result.isError).not.toBe(true);
    const image = CallToolResultSchema.parse(result).content.find(
      (item) => item.type === "image",
    );
    if (!image || image.type !== "image")
      throw new Error("No timeline_view image");
    await writeFile(timeline, Buffer.from(image.data, "base64"));
  } finally {
    await client.close();
  }
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const started = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/render"),
  );
  const dialog = page.getByRole("dialog", { name: "Export", exact: true });
  await dialog.getByRole("button", { name: "Export MP4" }).click();
  const { jobId } = z
    .object({ jobId: z.string() })
    .parse(await (await started).json());
  await expect(dialog).toContainText("Finished", { timeout: 90_000 });
  const mp4 = info.outputPath("export.mp4");
  await writeFile(
    mp4,
    await (await request.get(`/api/render/${jobId}/download`)).body(),
  );
  for (const file of [editor, thumbnail, timeline, mp4]) {
    const { stdout } = await promisify(execFile)(
      "ffmpeg",
      [
        "-v",
        "error",
        "-i",
        file,
        "-frames:v",
        "1",
        "-vf",
        "format=rgb24,scale=1:1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { encoding: "buffer" },
    );
    expect(stdout[0], file).toBeLessThan(10);
    expect(stdout[1], file).toBeGreaterThan(240);
    expect(stdout[2], file).toBeLessThan(10);
  }
});

for (const identity of ["data-hf-id", "generated"] as const) {
  test(`${identity} clips use their timeline identity for picture picks, outlines and drafts`, async ({
    page,
    request,
  }, info) => {
    const html = composition.replace(
      'id="badge"',
      `${identity === "data-hf-id" ? 'data-hf-id="front"' : ""} style="left:200px;top:110px;width:80px;height:30px;background:#3bd16f"`,
    );
    const { at, selected, scale, outlined } = await open(page, request, html);
    const id = identity === "data-hf-id" ? "front" : "clip-1";
    await page.locator(`[data-clip="${id}"]`).click();
    await expect(page.locator(".edit-select-outline")).toHaveAttribute(
      "data-outlined",
      id,
    );
    near(
      await outlined(),
      { left: 200, top: 110, width: 80, height: 30 },
      scale,
    );
    await page.locator('[data-clip="shot"]').click();
    await page.mouse.click(...at(240, 125));
    await expect(selected).toHaveText("Badge");
    await expect(page.locator(`[data-clip="${id}"]`)).toHaveClass(/selected/);
    await expect(page.locator(".edit-select-outline")).toHaveAttribute(
      "data-outlined",
      id,
    );
    await page.mouse.move(...at(240, 125));
    await page.mouse.down();
    await page.keyboard.down("Control");
    await page.mouse.move(...at(260, 135));
    await expect.poll(async () => (await outlined())?.left).toBeCloseTo(220, 0);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.keyboard.up("Control");
    await expect.poll(async () => (await outlined())?.left).toBeCloseTo(200, 0);
    await page.screenshot({
      path: info.outputPath(`${identity}-selected.png`),
    });
  });
}

for (const transform of [
  "scale(2)",
  "rotate(30deg)",
  "ancestor scale and rotate",
] as const) {
  test(`${transform} border picks its painted edge and leaves the centre empty`, async ({
    page,
    request,
  }) => {
    const css =
      transform === "ancestor scale and rotate"
        ? ""
        : `transform:${transform};`;
    let html = composition
      .replace(
        "#words{left:340px;top:200px;",
        `#words{border:15px solid white;box-sizing:border-box;transform-origin:top left;${css}left:100px;top:100px;`,
      )
      .replace(">Small words</div>", "></div>");
    if (transform === "ancestor scale and rotate")
      html = html
        .replace(
          '<div id="words"',
          '<section style="position:absolute;left:80px;top:0;transform:rotate(20deg) scale(1.5);transform-origin:top left"><div id="words"',
        )
        .replace('<div id="slide"', '</section><div id="slide"');
    const { at, selected } = await open(page, request, html);
    const point = async (x: number, y: number) =>
      page
        .frameLocator("iframe[data-live]")
        .locator("#words")
        .evaluate(
          (element, { x, y }) => {
            // Independent fixture geometry: multiply known transforms, anchored at the authored origin.
            const own = new DOMMatrix(
              getComputedStyle(element).transform === "none"
                ? undefined
                : getComputedStyle(element).transform,
            );
            let point = own.transformPoint({ x, y });
            point.x += 100;
            point.y += 100;
            const ancestor = element.parentElement!;
            if (ancestor.tagName === "SECTION") {
              point = new DOMMatrix(
                getComputedStyle(ancestor).transform,
              ).transformPoint(point);
              point.x += 80;
            }
            return { x: point.x, y: point.y };
          },
          { x, y },
        );
    // 10 local px is 20 composition px into the scale(2) border.
    const edge = await point(10, 50);
    await page.mouse.click(...at(edge.x, edge.y));
    await expect(selected).toHaveText("Words");
    // Clear the selection so its box cannot intentionally own the transparent centre.
    await page.keyboard.press("Escape");
    const centre = await point(120, 50);
    await page.mouse.click(...at(centre.x, centre.y));
    await expect(selected).toHaveText("Shot");
  });
}

test("safe zones and the grid show over the picture, stay as left, and never reach a saved frame", async ({
  page,
  request,
}) => {
  const { project } = await open(page, request);
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const shown = (name: "Safe zones" | "Grid") =>
    expect.poll(async () => (await readRow(page, "Viewer", name)).checked);
  const zone = (name: string) =>
    page.locator(`.edit-guides [data-zone="${name}"]`);
  const thirds = page.locator(".edit-guides [data-grid]");
  /** A guide's box as a percent of the picture. */
  const share = async (name: string) => {
    const box = (await zone(name).boundingBox())!;
    return [
      ((box.x - picture.x) / picture.width) * 100,
      ((box.y - picture.y) / picture.height) * 100,
      ((box.x + box.width - picture.x) / picture.width) * 100,
      ((box.y + box.height - picture.y) / picture.height) * 100,
    ];
  };
  const close = (actual: number[], expected: number[]) =>
    actual.forEach((value, index) =>
      expect(Math.abs(value - expected[index]!)).toBeLessThan(0.5),
    );

  await shown("Safe zones").toBe(false);
  await expect(page.locator(".edit-guides")).toHaveCount(0);
  const saved = async (name: string) => {
    await page.keyboard.press("Control+Alt+g");
    await expect(
      page.getByText(`Saved On picture 00-00-00-00${name}.png`),
    ).toBeVisible({ timeout: 30_000 });
    return readFile(
      join(project.path, `.cutroom/renders/On picture 00-00-00-00${name}.png`),
    );
  };
  const plain = await saved("");

  await (await menuRow(page, "Viewer", "Safe zones")).click();
  await shown("Safe zones").toBe(true);
  // The hyperframes-studio skill's boxes: action-safe 5% in, title-safe 10% in.
  close(await share("action"), [5, 5, 95, 95]);
  close(await share("title"), [10, 10, 90, 90]);
  // A wide frame's captions sit on title-safe's bottom edge, so no line of their own.
  await expect(zone("caption")).toHaveCount(0);
  await expect(thirds).toHaveCount(0);
  await page.keyboard.press("Shift+G");
  await shown("Grid").toBe(true);
  await expect(thirds).toHaveCount(4);
  const first = (await thirds.first().boundingBox())!;
  expect((first.x - picture.x) / picture.width).toBeCloseTo(1 / 3, 2);

  // The composition never carries them, so a saved frame is the frame without them.
  expect(
    await page
      .frameLocator("iframe[data-live]")
      .locator(".edit-guides, [data-zone], [data-grid]")
      .count(),
  ).toBe(0);
  expect((await saved(" 2")).equals(plain)).toBe(true);

  // Both stay on for the next project opened, until the keys turn them off.
  await page.reload();
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await expect(zone("title")).toBeVisible();
  await expect(thirds).toHaveCount(4);
  await page.keyboard.press("Alt+Shift+S");
  await page.keyboard.press("Shift+G");
  await expect(page.locator(".edit-guides")).toHaveCount(0);
  await shown("Safe zones").toBe(false);
});

test("a vertical frame shows where captions sit, from the same numbers the captions use", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(request, {
    name: "Vertical",
    width: 1080,
    height: 1920,
    duration: 4,
  });
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  await page.keyboard.press("Alt+Shift+S");
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const line = (await page
    .locator('.edit-guides [data-zone="caption"]')
    .boundingBox())!;
  // 28% up from the bottom, across title-safe's width.
  expect((line.y - picture.y) / picture.height).toBeCloseTo(0.72, 2);
  expect((line.x - picture.x) / picture.width).toBeCloseTo(0.1, 2);
  expect((line.x + line.width - picture.x) / picture.width).toBeCloseTo(0.9, 2);
});

test("a dragged clip snaps to safe zones while they show and to other clips, and Ctrl lets go", async ({
  page,
  request,
}) => {
  const { at, scale, selected, drawn } = await open(page, request);
  const guide = page.locator('.edit-select-guides i[data-axis="x"]');
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const guideAt = async () =>
    ((await guide.boundingBox())!.x - picture.x) / scale;

  // Title's right edge (260) dragged to three pixels short of action-safe's right edge (608).
  const dragTitle = async () => {
    await page.mouse.move(...at(100, 125));
    await page.mouse.down();
    await page.keyboard.down("Shift");
    await page.mouse.move(...at(445, 125), { steps: 8 });
  };
  await page.mouse.click(...at(100, 125));
  await expect(selected).toHaveText("Title");
  await dragTitle();
  await expect.poll(async () => (await drawn("title")).left).toBe(405);
  await expect(guide).toBeHidden();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.keyboard.up("Shift");

  await page.keyboard.press("Alt+Shift+S");
  await dragTitle();
  await expect.poll(async () => (await drawn("title")).left).toBe(408);
  await expect(guide).toBeVisible();
  expect(Math.abs((await guideAt()) - 608)).toBeLessThanOrEqual(1 / scale);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await page.keyboard.press("Alt+Shift+S");

  // Badge's centre (240) dragged to three pixels short of Words' centre (460).
  await page.mouse.click(...at(250, 125));
  await expect(selected).toHaveText("Badge");
  await page.mouse.move(...at(250, 125));
  await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.mouse.move(...at(467, 125), { steps: 8 });
  await expect.poll(async () => (await drawn("badge")).left).toBe(420);
  await expect(guide).toBeVisible();
  expect(Math.abs((await guideAt()) - 460)).toBeLessThanOrEqual(1 / scale);
  await page.keyboard.down("Control");
  await expect(guide).toBeHidden();
  await expect.poll(async () => (await drawn("badge")).left).toBe(417);
  await page.keyboard.up("Control");
  await page.mouse.up();
  await page.keyboard.up("Shift");
  // The release saves where the snap put it.
  await expect(positionField(page)).toHaveValue("220 px");
});

test("clips scaled to nothing drop their outline and leave snapping to the others", async ({
  page,
  request,
}) => {
  const { at, selected, drawn } = await open(
    page,
    request,
    composition
      .replace(
        "</main>",
        '<div id="rule" class="clip" data-start="0" data-duration="4" data-track-index="6" data-label="Rule" style="left:60px;top:160px;width:200px;height:6px;background:#fff"></div></main>',
      )
      .replace(
        ".to('#slide'",
        ".from('#title',{scale:0,duration:1},0).from('#rule',{scaleX:0,duration:1},0).to('#slide'",
      ),
  );
  const outline = page.locator(".edit-select-outline");
  for (const [name, y] of [
    ["Title", 125],
    ["Rule", 163],
  ] as const) {
    await seekFrame(page, 45);
    await page.mouse.click(...at(100, y));
    await expect(selected).toHaveText(name);
    await expect(outline).toHaveAttribute("data-outlined", name.toLowerCase());
    await seekFrame(page, 0);
    await expect(outline).toBeHidden();
  }

  // Badge's right edge (280) dragged to three pixels short of Words' left edge (340).
  await page.mouse.click(...at(240, 125));
  await expect(selected).toHaveText("Badge");
  await page.mouse.move(...at(240, 125));
  await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.mouse.move(...at(297, 125), { steps: 8 });
  await expect.poll(async () => (await drawn("badge")).left).toBe(260);
  await expect(
    page.locator('.edit-select-guides i[data-axis="x"]'),
  ).toBeVisible();
  await page.mouse.up();
  await page.keyboard.up("Shift");
});
