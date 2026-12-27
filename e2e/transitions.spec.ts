import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { seekFrame } from "./position-helpers";
import { expect, test } from "./fixtures";
import { readTimeline, timelinePick } from "./timeline-picks";

/** A four-second colour clip with a tone. */
const media = (path: string, color: string, hz: number) =>
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x240:r=30:d=4`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${hz}:sample_rate=48000:d=4`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    path,
  ]);

/** The viewer's centre pixel, from a screenshot of the picture. */
async function centre(page: Page) {
  const png = await page.locator("iframe[data-live]").screenshot();
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return [
      ...context
        .getImageData(image.width >> 1, image.height >> 1, 1, 1)
        .data.slice(0, 3),
    ];
  }, png.toString("base64"));
}

test("Ctrl+T adds a cross dissolve the viewer mixes; its end drags its length; Delete removes it and undo brings it back", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Dissolve", width: 320, height: 240, duration: 4 },
      })
    ).json(),
  );
  media(join(project.path, "red.mp4"), "red", 440);
  media(join(project.path, "blue.mp4"), "blue", 660);
  // Each shot starts a second into its file, so both have a second of media past the cut at 60.
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}video{position:absolute;inset:0;width:320px;height:240px}</style></head><body><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4" style="position:relative;width:320px;height:240px">
<video id="a" muted src="red.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="0" data-link="la"></video>
<video id="b" muted src="blue.mp4" data-start="2" data-duration="2" data-media-start="1" data-track-index="0" data-link="lb"></video>
<audio id="sa" src="red.mp4" data-start="0" data-duration="2" data-media-start="1" data-track-index="1" data-link="la"></audio>
<audio id="sb" src="blue.mp4" data-start="2" data-duration="2" data-media-start="1" data-track-index="1" data-link="lb"></audio>
</main></body></html>`,
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips.find((clip) => clip.id === "b")!.transitionIn;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(4);
  await seekFrame(page, 66);

  await page.keyboard.press("Control+t");
  // The cut and its linked sound each show the transition.
  await expect(page.locator("[data-transition]")).toHaveCount(2);
  // Wide enough, a transition prints its length.
  const length = page.locator('[data-transition-length="b"]');
  await expect(length).toHaveText("1:00");
  await expect(length.locator("span")).toBeVisible();
  await expect.poll(read).toEqual({
    kind: "dissolve",
    duration: 30,
    alignment: "center",
  });

  // Halfway through, the viewer shows half of each shot.
  await seekFrame(page, 60);
  await expect
    .poll(async () => {
      const [r = 0, , b = 0] = await centre(page);
      return Math.abs(r - 128) <= 16 && Math.abs(b - 128) <= 16;
    })
    .toBe(true);
  await seekFrame(page, 44);
  await expect.poll(async () => (await centre(page))[2]).toBeLessThan(16);

  // Dragging the right end twice as far from the cut doubles the length, as one step.
  const mark = page.locator('[data-transition="b"]');
  const box = (await mark.boundingBox())!;
  const cut = box.x + box.width / 2;
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(cut + box.width, box.y + box.height / 2, {
    steps: 5,
  });
  // The printed length steps aside while the drag changes it.
  await expect(length).toBeHidden();
  await page.mouse.up();
  await expect.poll(async () => (await read())?.duration).toBe(60);
  await expect(length).toHaveText("2:00");
  await expect(mark).toHaveClass(/selected/);

  // Selected, it shows in the inspector, and Delete removes it from both cuts.
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await expect(inspector.getByText("Cross dissolve").first()).toBeVisible();
  await mark.click();
  await page.keyboard.press("Delete");
  await expect(page.locator("[data-transition]")).toHaveCount(0);
  await expect.poll(read).toBeNull();
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await read())?.duration).toBe(60);
  await expect(page.locator("[data-transition]")).toHaveCount(2);

  // A right-click selects the transition, changes its kind and removes it.
  await page.keyboard.press("Escape");
  await expect(mark).not.toHaveClass(/selected/);
  const menu = page.getByRole("menu", { name: "Transition" });
  await mark.click({ button: "right" });
  await expect(mark).toHaveClass(/selected/);
  await expect(
    menu.getByRole("menuitemradio", { name: "Cross dissolve" }),
  ).toBeChecked();
  await menu.getByRole("menuitemradio", { name: "Dip to black" }).click();
  await expect
    .poll(read)
    .toEqual({ kind: "dip", duration: 60, alignment: "center" });
  await mark.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Remove transition" }).click();
  await expect(page.locator("[data-transition]")).toHaveCount(0);
  await expect.poll(read).toBeNull();
});

test("selected cuts get transitions by scope in one edit and skip missing handles", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Selected cuts", width: 320, height: 240, duration: 8 },
      })
    ).json(),
  );
  const path = `/api/cutroom/projects/${project.id}`;
  media(join(project.path, "red.mp4"), "red", 440);
  const clips = [1, 1, 2, 0]
    .map((start, index) => {
      const timing = `data-start="${index * 2}" data-duration="2" data-media-start="${start}" data-link="l${index}"`;
      return `<video id="v${index}" muted src="red.mp4" ${timing} data-track-index="0"></video><audio id="a${index}" src="red.mp4" ${timing} data-track-index="1"></audio>`;
    })
    .join("");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="8">${clips}</main>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(8);
  await page.keyboard.press("Control+a");
  const transitionIds = page.locator("[data-transition]");
  const cases = [
    { key: "Shift+t", ids: ["a1", "a2"], skipped: "1 cut had" },
    { key: "Alt+t", ids: ["v1", "v2"], skipped: "1 cut had" },
    { key: "Control+t", ids: ["a1", "a2", "v1", "v2"], skipped: "2 cuts had" },
  ];
  for (const { key, ids, skipped } of cases) {
    const saved = page.waitForResponse(
      (res) => new URL(res.url()).pathname === `${path}/commands`,
    );
    await page.keyboard.press(key);
    await expect(transitionIds).toHaveCount(ids.length);
    const response = await saved;
    expect(response.ok(), await response.text()).toBe(true);
    const { timeline } = TimelineViewSchema.parse(await response.json());
    expect(
      timeline.clips
        .filter(({ transitionIn }) => transitionIn)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(ids);
    await expect(page.locator(".shell-notice [role=status]")).toContainText(
      `${skipped} too little media`,
    );
    await page.keyboard.press(key);
    await expect(page.locator(".shell-notice [role=status]")).toContainText(
      `Kept ${ids.length} existing transitions or fades.`,
    );
    await page.keyboard.press("Control+z");
    await expect(transitionIds).toHaveCount(0);
  }
});

async function audioCrossfade(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Audio crossfade",
          width: 320,
          height: 240,
          duration: 4,
        },
      })
    ).json(),
  );
  media(join(project.path, "red.mp4"), "red", 440);
  const clips = [0, 1]
    .map((index) => {
      const timing = `data-start="${index * 2}" data-duration="2" data-media-start="1" data-link="l${index}"`;
      return `<video id="v${index}" muted src="red.mp4" ${timing} data-track-index="0"></video><audio id="a${index}" src="red.mp4" ${timing} data-track-index="1"></audio>`;
    })
    .join("");
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="4">${clips}</main>`,
  );
  const read = async () =>
    TimelineViewSchema.parse(
      await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json(),
    ).timeline.clips;
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".tl-lanes [data-clip]")).toHaveCount(4);
  await page.keyboard.press("Control+a");
  const commands = `/api/cutroom/projects/${project.id}/commands`;
  const saved = page.waitForResponse(
    (res) => new URL(res.url()).pathname === commands,
  );
  await page.keyboard.press("Shift+t");
  const { revision } = TimelineViewSchema.parse(await (await saved).json());
  const mark = page.locator('[data-transition="a1"]');
  await expect(mark).toBeVisible();
  const lengths = async () =>
    Object.fromEntries(
      (await read()).flatMap(({ id, transitionIn }) =>
        transitionIn ? [[id, transitionIn.duration]] : [],
      ),
    );
  return { mark, read, lengths, commands, revision };
}

test("changing a Shift+T crossfade in the inspector keeps the picture cut hard", async ({
  page,
  request,
}) => {
  const { mark, lengths } = await audioCrossfade(page, request);
  await mark.click();
  const length = page.getByRole("textbox", { name: "Length", exact: true });
  await expect(length).toHaveValue("2 f");
  await length.fill("4");
  await length.press("Enter");
  await expect.poll(lengths).toEqual({ a1: 4 });
  await page.reload();
  await mark.click();
  await expect(length).toHaveValue("4 f");
  await expect(page.locator("[data-transition]")).toHaveCount(1);
});

for (const track of ["a", "v"]) {
  const sound = track === "a";
  test(`a pending Length edit ${sound ? "refuses a changed crossfade" : "leaves a new picture dissolve alone"}`, async ({
    page,
    request,
  }) => {
    const { mark, lengths, commands, revision } = await audioCrossfade(
      page,
      request,
    );
    await mark.click();
    const length = page.getByRole("textbox", { name: "Length", exact: true });
    await length.fill("4");
    const duration = sound ? 8 : 2;
    const saved = await request.post(commands, {
      data: {
        expectedRevision: revision,
        commands: [
          {
            type: "setTransition",
            from: `${track}0`,
            to: `${track}1`,
            linked: false,
            transition: { duration },
          },
        ],
      },
    });
    expect(saved.ok(), await saved.text()).toBe(true);
    await expect(
      page.locator(`[data-transition-length="${track}1"]`),
    ).toHaveText(String(duration));
    await expect(length).toHaveValue("4");
    await length.press(sound ? "Enter" : "Tab");
    if (sound) {
      await expect(page.locator(".toast")).toContainText(
        "An agent changed those clips first.",
      );
      await expect(length).toHaveValue("8 f");
    }
    await expect.poll(lengths).toEqual(sound ? { a1: 8 } : { a1: 4, v1: 2 });
  });
}

test("in Trim, a press at a crossfaded sound cut rolls the cut instead of taking the crossfade", async ({
  page,
  request,
}) => {
  const { mark, read } = await audioCrossfade(page, request);
  await page.keyboard.press("t");

  const box = (await mark.boundingBox())!;
  const cut = box.x + box.width / 2;
  const ppf =
    (await page.locator('[data-clip="a1"]').boundingBox())!.width / 60;
  await page.mouse.move(cut + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(cut - 10 * ppf, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();

  await expect
    .poll(async () =>
      (await read())
        .filter((clip) => clip.id.endsWith("1"))
        .map((clip) => clip.start),
    )
    .toEqual([50, 50]);
  const crossfade = (await read()).find((clip) => clip.id === "a1")!;
  expect(crossfade.transitionIn?.duration).toBe(2);
  await expect(mark).not.toHaveClass(/selected/);
});

test("a paused sound crossfade leaves a picture effect that starts later where Go to time puts it", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Late effect", width: 640, height: 360, duration: 8 },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:d=12",
    join(project.path, "tone.wav"),
  ]);
  // The badge's slide is on a pseudo-element of a clip that only shows from 2 s, so the
  // runtime cannot see it when the page loads.
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>
#badge::before{content:"";display:block;width:160px;height:160px;background:#f44;animation:slide 4s linear both}
@keyframes slide{to{transform:translateX(400px)}}
</style></head><body><main data-composition-id="main" data-fps="30" data-duration="8" data-width="640" data-height="360">
<div class="clip" data-start="0" data-duration="8" data-track-index="0"><div id="first" data-start="0" data-duration="2"></div><div id="badge" data-start="2" data-duration="6"></div></div>
<audio id="a" class="clip" data-start="0" data-duration="4" data-track-index="1" src="tone.wav" data-media-start="1"></audio>
<audio id="b" class="clip" data-start="4" data-duration="4" data-track-index="1" src="tone.wav" data-media-start="6"></audio>
</main></body></html>`,
  );
  const { revision } = TimelineViewSchema.parse(
    await (
      await request.get(`/api/cutroom/projects/${project.id}/timeline`)
    ).json(),
  );
  const edit = await request.post(
    `/api/cutroom/projects/${project.id}/commands`,
    {
      data: {
        expectedRevision: revision,
        commands: [
          {
            type: "setTransitions",
            cuts: [
              {
                from: "a",
                to: "b",
                transition: {
                  kind: "dissolve",
                  duration: 12,
                  alignment: "center",
                },
              },
            ],
          },
        ],
      },
    },
  );
  expect(edit.ok(), await edit.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const badge = page.frameLocator("iframe[data-live]").locator("#badge");
  for (const time of ["0200", "0400"]) {
    await page.getByRole("button", { name: /^Current time/ }).click();
    await page.getByLabel("Go to time").pressSequentially(time);
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: /^Current time/ }),
    ).toHaveText(`00:00:${time.slice(0, 2)}:${time.slice(2)}`);
  }
  await expect
    .poll(() =>
      badge.evaluate(async (element) => {
        const frame: Window & {
          __player?: { getTime(): number };
          __hfWaitForSeekCompletion?: () => Promise<void>;
        } = window;
        if (frame.__player?.getTime() !== 4) return null;
        await frame.__hfWaitForSeekCompletion?.();
        return getComputedStyle(element, "::before").transform;
      }),
    )
    .toBe("matrix(1, 0, 0, 1, 200, 0)");
  expect(
    await badge.evaluate(() =>
      document.getAnimations().map(({ playState }) => playState),
    ),
  ).toEqual(["paused"]);
});

/** A row of sound clips `length` seconds long, each cut crossfaded over `frames`. */
async function crossfadedRow(
  request: APIRequestContext,
  count: number,
  length: number,
  frames: number,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Crossfaded row", duration: count * length },
      })
    ).json(),
  );
  media(join(project.path, "red.mp4"), "red", 440);
  const ids = Array.from({ length: count }, (_, index) => `a${index}`);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><main data-composition-id="main" data-width="320" data-height="240" data-fps="30" data-duration="${count * length}">${ids
      .map(
        (id, index) =>
          `<audio id="${id}" src="red.mp4" data-start="${index * length}" data-duration="${length}" data-media-start="1" data-track-index="0"></audio>`,
      )
      .join("")}</main>`,
  );
  const path = `/api/cutroom/projects/${project.id}`;
  const { revision } = TimelineViewSchema.parse(
    await (await request.get(`${path}/timeline`)).json(),
  );
  const saved = await request.post(`${path}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        {
          type: "setTransitions",
          cuts: ids.slice(1).map((to, index) => ({
            from: ids[index],
            to,
            transition: {
              kind: "dissolve",
              duration: frames,
              alignment: "center",
            },
          })),
        },
      ],
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return { project, clips: (await readTimeline(request, project.id)).clips };
}

test("a click or right-click at Fit reaches clips their transitions cover", async ({
  page,
  request,
}) => {
  const { project, clips } = await crossfadedRow(request, 280, 1, 2);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("[data-transition]")).toHaveCount(279);
  const outlines = page.locator("[data-clip-outline]");
  const outline = (id: string) => page.locator(`[data-clip-outline="${id}"]`);
  const menu = page.getByRole("menu", { name: "Clip", exact: true });
  const middle = clips.find(({ id }) => id === "a100")!;
  const row = await timelinePick(page, middle);
  expect(row.right - row.left).toBeLessThan(6);
  // Every pixel across three clips, whichever part of a transition covers it.
  for (let x = Math.ceil(row.left); x < row.left + 12; x++) {
    await page.mouse.click(x, row.y);
    await expect(outlines).toHaveCount(1);
    await page.mouse.click(x, row.y, { button: "right" });
    await expect(menu).toBeVisible();
    await expect(outlines).toHaveCount(1);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(outlines).toHaveCount(0);
  }
  await page.mouse.click(row.x, row.y);
  await expect(outline("a100")).toHaveCount(1);

  // A right-click on a selected clip keeps the whole selection.
  await page.keyboard.press("Control+a");
  await expect(outlines).toHaveCount(280);
  await page.mouse.click(row.x, row.y, { button: "right" });
  await expect(menu).toBeVisible();
  await expect(outlines).toHaveCount(280);
});

test("a clip two long crossfades cover keeps its middle, and each crossfade the rest", async ({
  page,
  request,
}) => {
  const { project, clips } = await crossfadedRow(request, 3, 2, 60);
  await page.goto(`/#project/${project.id}`);
  const mark = page.locator('[data-transition="a1"]');
  const outline = page.locator('[data-clip-outline="a1"]');
  const middle = await timelinePick(
    page,
    clips.find(({ id }) => id === "a1")!,
  );
  await page.mouse.click(middle.x, middle.y);
  await expect(outline).toHaveCount(1);
  await page.mouse.click(middle.x, middle.y, { button: "right" });
  await expect(
    page.getByRole("menu", { name: "Clip", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  for (const x of [middle.left + 3, middle.left + 40, middle.x - 12]) {
    await page.mouse.click(x, middle.y);
    await expect(mark).toHaveClass(/selected/);
    await expect(outline).toHaveCount(0);
    await page.mouse.click(x, middle.y, { button: "right" });
    await expect(page.getByRole("menu", { name: "Transition" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }
});
