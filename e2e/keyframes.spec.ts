import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { APIRequestContext, Page } from "@playwright/test";
import { ExportJobSchema } from "../src/shared/export";
import { expect, test } from "./fixtures";
import {
  createPositionProject,
  positionField,
  seekFrame,
} from "./position-helpers";
import { readTimeline } from "./timeline-picks";

const exec = promisify(execFile);

const box = `<!doctype html><html><head><style>html,body{margin:0;background:#000}#box{position:absolute;left:220px;top:130px;width:200px;height:100px;background:#00ff00}</style></head><body><main id="main" data-composition-id="main" data-width="640" data-height="360" data-fps="30" data-duration="2"><div id="box" class="clip" data-start="0" data-duration="2" data-track-index="0"></div></main></body></html>`;

test("an agent's keyframes play in the open viewer at the frames between them, and a later keyframe edit reloads it", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Keyframes", width: 640, height: 360, duration: 2 },
    box,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const revision = async () =>
    (
      (await (await request.get(`${base}/timeline`)).json()) as {
        revision: string;
      }
    ).revision;
  const send = async (commands: unknown[]) =>
    expect(
      (
        await request.post(`${base}/commands`, {
          data: { expectedRevision: await revision(), commands },
        })
      ).ok(),
    ).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="box"]')).toBeVisible();
  const shown = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#box")
      .evaluate((element) => ({
        left: Math.round(element.getBoundingClientRect().left),
        opacity: Number(getComputedStyle(element).opacity),
      }));

  // The box fades up and slides 200 px right over its first second.
  await send([
    {
      type: "setKeyframe",
      clipId: "box",
      property: "opacity",
      frame: 0,
      value: 0,
    },
    {
      type: "setKeyframe",
      clipId: "box",
      property: "opacity",
      frame: 30,
      value: 1,
    },
    {
      type: "setKeyframe",
      clipId: "box",
      property: "position",
      frame: 0,
      value: { x: 0, y: 0 },
    },
    {
      type: "setKeyframe",
      clipId: "box",
      property: "position",
      frame: 30,
      value: { x: 200 },
    },
  ]);
  await seekFrame(page, 15);
  await expect.poll(shown).toEqual({ left: 320, opacity: 0.5 });
  await seekFrame(page, 45);
  await expect.poll(shown).toEqual({ left: 420, opacity: 1 });

  // Holding the slide's first keyframe keeps the box in place until the second.
  await send([
    {
      type: "setKeyframe",
      clipId: "box",
      property: "position",
      frame: 0,
      ease: "hold",
    },
    { type: "removeKeyframe", clipId: "box", property: "opacity", frame: 0 },
  ]);
  await seekFrame(page, 15);
  await expect.poll(shown).toEqual({ left: 220, opacity: 1 });
});

test("a held keyframe changes the picture on its own frame, in the viewer and in an export at another rate", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const project = await createPositionProject(
    request,
    { name: "Held keyframe", width: 640, height: 360, duration: 4 },
    box.replaceAll('data-duration="2"', 'data-duration="4"'),
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const { revision } = (await (
    await request.get(`${base}/timeline`)
  ).json()) as {
    revision: string;
  };
  // 90 of 93 frames is 96.7741935%, which six decimals round up past frame 90.
  const response = await request.post(`${base}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        { frame: 0, value: 1, ease: "hold" },
        { frame: 90, value: 0, ease: "hold" },
        { frame: 93, value: 1 },
      ].map((keyframe) => ({
        type: "setKeyframe",
        clipId: "box",
        property: "opacity",
        ...keyframe,
      })),
    },
  });
  expect(response.ok()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator('[data-clip="box"]')).toBeVisible();
  const opacity = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#box")
      .evaluate((element) => Number(getComputedStyle(element).opacity));
  for (const [frame, shown] of [
    [89, 1],
    [90, 0],
    [92, 0],
    [93, 1],
  ]) {
    await seekFrame(page, frame!);
    await expect.poll(opacity).toBe(shown);
  }

  // At 60 fps, export frame 3 lands halfway between frames 89 and 90, which still holds.
  const exporting = await request.post(`/api/projects/${project.id}/export`, {
    data: {
      quality: "draft",
      fps: 60,
      range: { start: 88, end: 92 },
      filename: "held.mp4",
      gpu: false,
    },
  });
  expect(exporting.ok()).toBe(true);
  const job = z
    .object({ jobId: z.string(), outputPath: z.string() })
    .parse(await exporting.json());
  await expect
    .poll(
      async () =>
        ExportJobSchema.parse(
          await (await request.get(`/api/render/${job.jobId}`)).json(),
        ).status,
      { timeout: 60_000 },
    )
    .toBe("complete");
  const { stdout } = await exec(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      job.outputPath,
      "-vf",
      "crop=100:50:270:155,scale=1:1",
      "-pix_fmt",
      "gray",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer" },
  );
  expect([...stdout].map((luma) => (luma > 64 ? 1 : 0))).toEqual([
    1, 1, 1, 1, 0, 0, 0, 0,
  ]);
});

test("the inspector keys Position at the playhead, shows the value between keyframes, and a diamond drags to retime", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Keyframes inspector", width: 640, height: 360, duration: 2 },
    box,
  );
  const timeline = async () =>
    (
      (await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json()) as {
        timeline: { clips: { keyframes: unknown }[] };
      }
    ).timeline.clips[0]!.keyframes;
  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="box"]').click();
  const x = page.getByRole("textbox", { name: "Position X", exact: true });
  const diamond = page.getByRole("button", {
    name: "Position keyframe",
    exact: true,
  });
  const left = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#box")
      .evaluate((element) => Math.round(element.getBoundingClientRect().left));

  // The diamond keys the value shown; typing a value at another frame keys it there.
  await seekFrame(page, 0);
  await diamond.click();
  await expect(diamond).toHaveAttribute("aria-pressed", "true");
  await seekFrame(page, 30);
  await expect(diamond).toHaveAttribute("aria-pressed", "false");
  await x.fill("200");
  await x.press("Enter");
  await expect(diamond).toHaveAttribute("aria-pressed", "true");
  await expect.poll(timeline).toEqual({
    position: [
      { frame: 0, value: { x: 0, y: 0 }, ease: "linear" },
      { frame: 30, value: { x: 200, y: 0 }, ease: "linear" },
    ],
  });

  // Between keyframes the field and the picture show the interpolated value.
  await seekFrame(page, 10);
  await expect(x).toHaveValue("66.67 px");
  await expect.poll(left).toBe(287);

  // Dragging the second diamond along the clip retimes it, as one undo step.
  const second = page.locator('[data-keyframe="box:30"]');
  const first = page.locator('[data-keyframe="box:0"]');
  const [from, origin] = [
    (await second.boundingBox())!,
    (await first.boundingBox())!,
  ];
  const perFrame = (from.x - origin.x) / 30;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    from.x + from.width / 2 + perFrame * 15,
    from.y + from.height / 2,
    { steps: 8 },
  );
  await page.mouse.up();
  await expect(page.locator('[data-keyframe="box:45"]')).toBeVisible();
  await expect
    .poll(async () => JSON.stringify(await timeline()))
    .toContain('"frame":45');
  await page.keyboard.press("Control+z");
  await expect(page.locator('[data-keyframe="box:30"]')).toBeVisible();
});

test("a clip with only Scale keyframes moves on the picture and from its Position field", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Move a zoom", width: 640, height: 360, duration: 2 },
    box,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const { revision } = z
    .object({ revision: z.string() })
    .parse(await (await request.get(`${base}/timeline`)).json());
  const keyed = await request.post(`${base}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        { frame: 0, value: { x: 1, y: 1 } },
        { frame: 30, value: { x: 1.2, y: 1.2 } },
      ].map((keyframe) => ({
        type: "setKeyframe",
        clipId: "box",
        property: "scale",
        ...keyframe,
      })),
    },
  });
  expect(keyed.ok(), await keyed.text()).toBe(true);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();
  const position = async () =>
    (await readTimeline(request, project.id)).clips.find(
      ({ id }) => id === "box",
    )?.keyframes?.position;
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const scale = picture.width / 640;
  const at = (x: number, y: number) =>
    [picture.x + x * scale, picture.y + y * scale] as const;

  await page.mouse.move(...at(320, 180));
  await page.mouse.down();
  await page.keyboard.down("Control");
  await page.mouse.move(...at(360, 200), { steps: 4 });
  const x = positionField(page, "Position X");
  await expect(x).toHaveValue("40 px");
  await page.mouse.up();
  await page.keyboard.up("Control");
  await expect
    .poll(position)
    .toMatchObject([{ frame: 0, value: { x: 40, y: 20 } }]);

  await x.fill("-30");
  await x.press("Enter");
  await expect
    .poll(position)
    .toMatchObject([{ frame: 0, value: { x: -30, y: 20 } }]);
  await expect(page.locator(".editor-error")).toHaveCount(0);
});

test("an undo pressed as soon as a keyframed value saves puts the picture back too", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Keyframe undo", width: 640, height: 360, duration: 2 },
    box,
  );
  const x = page.getByRole("textbox", { name: "Position X", exact: true });
  const left = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#box")
      .evaluate((element) => Math.round(element.getBoundingClientRect().left));
  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="box"]').click();
  await seekFrame(page, 0);
  await page
    .getByRole("button", { name: "Position keyframe", exact: true })
    .click();
  const saved = async () =>
    (await readTimeline(request, project.id)).clips[0]?.keyframes?.position?.[0]
      ?.value.x;
  await expect.poll(saved).toBe(0);
  await expect(page.locator(".edit-stage[data-preview-ready]")).toBeVisible();

  await x.fill("100");
  await x.press("Enter");
  await expect.poll(left).toBe(320);
  await page.keyboard.press("Control+z");
  await expect.poll(saved).toBe(0);
  await expect.poll(left).toBe(220);
});

test("a clip switch cannot key or type into the previous inspector subject", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Inspector selection", width: 640, height: 360, duration: 2 },
    box.replace(
      "</main>",
      '<div id="other" class="clip" data-x="48" data-hf-edit-base-x="0" data-start="0" data-duration="2" data-track-index="1"></div></main>',
    ),
  );
  const saved = async () => {
    const { clips } = await readTimeline(request, project.id);
    return clips.map(({ id, x, keyframes }) => ({
      id,
      x,
      position: keyframes?.position ?? null,
    }));
  };
  const first = page.locator('[data-clip="box"]');
  const second = page.locator('[data-clip="other"]');
  const x = positionField(page);
  const diamond = page.getByRole("button", { name: "Position keyframe" });
  await page.goto(`/#project/${project.id}`);
  await first.click();
  await expect(x).toHaveValue("0 px");
  const bounds = (await diamond.boundingBox())!;

  // Hit-test at the first outline commit, before React's deferred inspector render.
  // A locator click alone would wait for the inspector and can miss this window.
  const press = await page.evaluateHandle(
    ({ x, y }) => ({
      switched: new Promise((resolve) => {
        const lanes = document.querySelector(".tl-lanes")!;
        const observer = new MutationObserver(() => {
          if (!lanes.querySelector('[data-clip-outline="other"]')) return;
          observer.disconnect();
          const inspector = document.querySelector(".clip-inspector")!;
          const subject = inspector.querySelector(".inspector-clip strong")!;
          const value = inspector.querySelector<HTMLInputElement>(
            '[aria-label="Position X"]',
          )!;
          const heading = [...inspector.querySelectorAll("summary")].find(
            (item) => item.textContent?.trim() === "Transform",
          )!;
          const hit = document.elementFromPoint(x, y)?.closest("button");
          const previous = value.value === "0 px";
          if (previous && hit?.matches(".inspector-keyframe")) hit.click();
          resolve(
            previous
              ? {
                  subject: getComputedStyle(subject).visibility,
                  value: getComputedStyle(value).visibility,
                  heading: getComputedStyle(heading).visibility,
                }
              : null,
          );
        });
        observer.observe(lanes, { childList: true, subtree: true });
      }),
    }),
    { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
  );
  await second.click();
  const duringSwitch = await press.evaluate(({ switched }) => switched);
  await press.dispose();
  await diamond.click();
  const position = [{ frame: 0, value: { x: 48, y: 0 }, ease: "linear" }];
  await expect.poll(saved).toEqual([
    { id: "box", x: null, position: null },
    { id: "other", x: null, position },
  ]);
  if (duringSwitch)
    expect(duringSwitch).toEqual({
      subject: "hidden",
      value: "hidden",
      heading: "visible",
    });

  await first.click();
  await x.fill("80");
  await x.press("Enter");
  await expect.poll(saved).toEqual([
    { id: "box", x: 80, position: null },
    { id: "other", x: null, position },
  ]);
});

test("Resolve's keyframe keys add, hold, step between and delete keyframes, and a diamond's menu sets its ease", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Keyframe keys", width: 640, height: 360, duration: 2 },
    box,
  );
  const keyframes = async () =>
    (
      (await (
        await request.get(`/api/cutroom/projects/${project.id}/timeline`)
      ).json()) as {
        timeline: {
          clips: {
            keyframes: Record<string, { frame: number; ease: string }[]> | null;
          }[];
        };
      }
    ).timeline.clips[0]!.keyframes;
  const playhead = page.getByRole("button", {
    name: "Current time. Click to type a time.",
    exact: true,
  });
  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="box"]').click();

  // [ and ] on a selected clip with no keyframes route through the HUD + danger bracket, not a header toast.
  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");
  await page.keyboard.press("BracketRight");
  await expect(refusalHud).toHaveText("No keyframes yet", {
    useInnerText: true,
  });
  await expect(page.locator('[data-refused-clip="box"]')).toHaveCount(1);
  await expect(page.locator(".toast")).toHaveCount(0);
  await page.keyboard.press("BracketLeft");
  await expect(refusalHud).toHaveText("No keyframes yet", {
    useInnerText: true,
  });
  await expect(page.locator('[data-refused-clip="box"]')).toHaveCount(1);
  await expect(page.locator(".toast")).toHaveCount(0);

  // Ctrl+[ keys every transform property on a clip with none; its opacity stays the page's.
  await seekFrame(page, 10);
  await page.keyboard.press("Control+BracketLeft");
  await expect
    .poll(async () => Object.keys((await keyframes()) ?? {}))
    .toEqual(["position", "scale", "rotation", "crop"]);
  // Ctrl+] adds a held keyframe on the same properties, drawn square.
  await seekFrame(page, 40);
  await page.keyboard.press("Control+BracketRight");
  await expect(page.locator('[data-keyframe="box:40"]')).toHaveAttribute(
    "data-ease",
    "hold",
  );
  // The diamond draws before the edit saves; wait for the saved keyframes.
  await expect
    .poll(async () => (await keyframes())?.position?.map(({ ease }) => ease))
    .toEqual(["linear", "hold"]);

  // [ and ] step between them.
  await seekFrame(page, 0);
  await page.keyboard.press("BracketRight");
  await expect(playhead).toContainText("00:00:00:10");
  await page.keyboard.press("BracketRight");
  await expect(playhead).toContainText("00:00:01:10");
  await page.keyboard.press("BracketLeft");
  await expect(playhead).toContainText("00:00:00:10");

  // The diamond's menu sets the ease of every keyframe on its frame.
  await page.locator('[data-keyframe="box:10"]').click({ button: "right" });
  await page.getByRole("menuitemradio", { name: "Ease out" }).click();
  await expect
    .poll(async () => (await keyframes())!.scale!.map(({ ease }) => ease))
    .toEqual(["ease-out", "hold"]);

  // Alt+] deletes the keyframes under the playhead.
  await page.keyboard.press("Alt+BracketRight");
  await expect(page.locator('[data-keyframe="box:10"]')).toHaveCount(0);
  await expect
    .poll(async () => (await keyframes())?.position?.map(({ frame }) => frame))
    .toEqual([40]);

  // Deleting a missing keyframe on a selected clip routes through the HUD + danger bracket, not a header toast.
  await page.keyboard.press("Alt+BracketRight");
  await expect(refusalHud).toHaveText(
    "No keyframe at the playhead on this clip",
    { useInnerText: true },
  );
  await expect(page.locator('[data-refused-clip="box"]')).toHaveCount(1);
  await expect(page.locator(".toast")).toHaveCount(0);

  // Stepping past the first/last keyframe also routes through the HUD + danger bracket.
  await page.keyboard.press("BracketLeft");
  await expect(refusalHud).toHaveText("No keyframe before the playhead", {
    useInnerText: true,
  });
  await expect(page.locator('[data-refused-clip="box"]')).toHaveCount(1);
  await expect(page.locator(".toast")).toHaveCount(0);

  // Adding a keyframe without a selected clip routes through the HUD (targetless), clearing any prior bracket.
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-clip="box"]')).not.toHaveClass(/selected/);
  await page.keyboard.press("Control+BracketLeft");
  await expect(refusalHud).toHaveText("Select a clip to keyframe it", {
    useInnerText: true,
  });
  await expect(page.locator("[data-refused-clip]")).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("a clip opens to rows of keyframes that select, move, copy and delete together, each one undo step", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Keyframe rows", width: 640, height: 360, duration: 2 },
    box.replace(
      'data-track-index="0"',
      'data-track-index="0" data-cutroom-keyframes="position 0 0 0, 0.333333 100 0; opacity 0 0, 0.5 1"',
    ),
  );
  const saved = async () => {
    const { clips } = await readTimeline(request, project.id);
    return {
      clips: clips.length,
      position: clips[0]?.keyframes?.position?.map(({ frame }) => frame),
      opacity: clips[0]?.keyframes?.opacity?.map(({ frame }) => frame),
    };
  };
  const before = { clips: 1, position: [0, 10], opacity: [0, 15] };
  await page.goto(`/#project/${project.id}`);
  const rows = page.locator('[data-keyframe-rows="box"]');
  const selected = rows.locator(".tl-keyframe.selected");
  await page.getByRole("button", { name: "Keyframes", exact: true }).click();
  await expect(rows.locator(".tl-keyframe")).toHaveCount(4);

  // A drag across both rows selects the two later keyframes, and dragging one moves both.
  const area = (await rows.boundingBox())!;
  const perFrame = area.width / 60;
  await page.mouse.move(area.x + perFrame * 5, area.y + 2);
  await page.mouse.down();
  await page.mouse.move(area.x + perFrame * 20, area.y + area.height - 2, {
    steps: 4,
  });
  await page.mouse.up();
  await expect(selected).toHaveCount(2);
  const drag = async (cancel: boolean) => {
    const from = (await rows
      .locator('[data-row-keyframe="position:10"]')
      .boundingBox())!;
    const [x, y] = [from.x + from.width / 2, from.y + from.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + perFrame * 20, y, { steps: 6 });
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
  };
  await drag(true);
  await expect(rows.locator('[data-row-keyframe="position:10"]')).toBeVisible();
  await drag(false);
  await expect
    .poll(saved)
    .toEqual({ clips: 1, position: [0, 30], opacity: [0, 35] });
  await expect(selected).toHaveCount(2);

  // Copied, they paste at the playhead with their spacing, selected.
  await page.keyboard.press("Control+c");
  await seekFrame(page, 50);
  await page.keyboard.press("Control+v");
  await expect
    .poll(saved)
    .toEqual({ clips: 1, position: [0, 30, 50], opacity: [0, 35, 55] });
  await expect(selected).toHaveCount(2);

  // Delete takes the keyframes, never the clip they are on.
  await page.keyboard.press("Delete");
  await expect
    .poll(saved)
    .toEqual({ clips: 1, position: [0, 30], opacity: [0, 35] });
  for (let press = 0; press < 3; press++) {
    await page.keyboard.press("Control+z");
    if (press === 0)
      await expect
        .poll(saved)
        .toEqual({ clips: 1, position: [0, 30, 50], opacity: [0, 35, 55] });
  }
  await expect.poll(saved).toEqual(before);
});

async function concurrentKeys(page: Page, request: APIRequestContext) {
  const project = await createPositionProject(
    request,
    { name: "Concurrent keyframes", width: 640, height: 360, duration: 2 },
    box.replace(
      'data-track-index="0"',
      'data-track-index="0" data-cutroom-keyframes="position 0 0 0, 0.333333 100 0, 0.666667 200 0"',
    ),
  );
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Keyframes", exact: true }).click();
  const first = page.locator('[data-row-keyframe="position:10"]');
  const second = page.locator('[data-row-keyframe="position:20"]');
  const remove = async (frame: number) => {
    const base = `/api/cutroom/projects/${project.id}`;
    const { revision } = z
      .object({ revision: z.string() })
      .parse(await (await request.get(`${base}/timeline`)).json());
    const changed = await request.post(`${base}/commands`, {
      data: {
        expectedRevision: revision,
        commands: [
          {
            type: "removeKeyframe",
            clipId: "box",
            property: "position",
            frame,
          },
        ],
      },
    });
    expect(changed.ok()).toBe(true);
  };
  return {
    first,
    second,
    remove,
    read: () => readTimeline(request, project.id),
  };
}

test("a keyframe menu cannot bring back a key another editor removed", async ({
  page,
  request,
}) => {
  const { first, second, remove, read } = await concurrentKeys(page, request);
  await first.click();
  await second.click({ modifiers: ["Shift"] });
  await expect(page.locator(".tl-keyframe.selected")).toHaveCount(2);
  await first.click({ button: "right" });
  const ease = page.getByRole("menuitemradio", { name: "Ease out" });
  await expect(ease).toBeVisible();
  await remove(20);
  await expect(second).toHaveCount(0);
  const before = await read();
  await ease.click();
  await expect(page.locator(".toast span")).toHaveText(
    "An agent changed those clips first.",
  );
  expect(await read()).toEqual(before);
});

test("Delete cannot take the marked range when an agent removes the last selected key", async ({
  page,
  request,
}) => {
  const { first, remove, read } = await concurrentKeys(page, request);
  await seekFrame(page, 4);
  await page.keyboard.press("i");
  await seekFrame(page, 9);
  await page.keyboard.press("o");
  await expect
    .poll(async () => (await read()).range)
    .toEqual({ in: 4, out: 10 });
  await first.click();
  await expect(page.locator(".tl-keyframe.selected")).toHaveCount(1);
  await remove(10);
  await expect(first).toHaveCount(0);
  const before = await read();
  await page.keyboard.press("Delete");
  await expect(page.locator(".toast span")).toContainText(
    "Press Esc to edit the marked range",
  );
  expect(await read()).toEqual(before);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Delete");
  await expect.poll(async () => (await read()).clips[0]?.duration).toBe(54);
});

test("the selected clip's path shows on the picture, and dragging one of its points moves that keyframe in one undo step", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Path", width: 360, height: 640, duration: 2 },
    box
      .replace(
        'data-width="640" data-height="360"',
        'data-width="360" data-height="640"',
      )
      .replace(
        "left:220px;top:130px;width:200px",
        "left:30px;top:400px;width:100px",
      )
      .replace(
        'data-track-index="0"',
        'data-track-index="0" data-cutroom-keyframes="position 0 0 0, 0.5 0 0 ease-in, 1.5 150 -200"',
      ),
  );
  const path = async () =>
    (await readTimeline(request, project.id)).clips[0]?.keyframes?.position;
  await page.goto(`/#project/${project.id}`);
  await page.locator('[data-clip="box"]').click();
  await seekFrame(page, 5);
  const before = await path();
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const scale = picture.width / 360;
  const at = (x: number, y: number) =>
    [picture.x + x * scale, picture.y + y * scale] as const;
  const centre = async (frame: number) => {
    const point = (await page
      .locator(`.edit-select-path [data-point="${frame}"]`)
      .boundingBox())!;
    return [
      Math.round((point.x + point.width / 2 - picture.x) / scale),
      Math.round((point.y + point.height / 2 - picture.y) / scale),
    ];
  };
  const drag = async (from: [number, number], to: [number, number]) => {
    await page.mouse.move(...at(...from));
    await page.mouse.down();
    await page.keyboard.down("Control");
    await page.mouse.move(...at(...to), { steps: 6 });
  };
  const release = async () => {
    await page.mouse.up();
    await page.keyboard.up("Control");
  };

  // The last point is where the clip's centre is then, though the playhead is elsewhere.
  await expect.poll(() => centre(45)).toEqual([230, 250]);
  await drag([230, 250], [200, 150]);
  await expect.poll(() => centre(45)).toEqual([200, 150]);
  const live = page.frameLocator("iframe[data-live]").locator("#box");
  await expect
    .poll(() =>
      live.evaluate((element) => {
        const { x, y } = element.getBoundingClientRect();
        return [Math.round(x), Math.round(y)];
      }),
    )
    .toEqual([150, 100]);
  expect(await path()).toEqual(before);
  await release();
  await expect.poll(path).toEqual([
    { frame: 0, value: { x: 0, y: 0 }, ease: "linear" },
    { frame: 15, value: { x: 0, y: 0 }, ease: "ease-in" },
    { frame: 45, value: { x: 120, y: -300 }, ease: "linear" },
  ]);
  await page.keyboard.press("Control+z");
  await expect.poll(path).toEqual(before);

  // Two points lie under the clip while it rests, and a drag there still moves the clip now.
  await seekFrame(page, 5);
  await drag([80, 450], [80, 500]);
  await release();
  await expect
    .poll(path)
    .toEqual([
      { frame: 0, value: { x: 0, y: 0 }, ease: "linear" },
      { frame: 5, value: { x: 0, y: 50 }, ease: "linear" },
      ...before!.slice(1),
    ]);
});

test("a handle on the line between two keyframes shapes the motion of every selected one, in the picture as it moves and in one undo step", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Keyframe curve", width: 640, height: 360, duration: 2 },
    box,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const { revision } = z
    .object({ revision: z.string() })
    .parse(await (await request.get(`${base}/timeline`)).json());
  const key = { type: "setKeyframe", clipId: "box" };
  const keyed = await request.post(`${base}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        { ...key, property: "position", frame: 0, value: { x: 0, y: 0 } },
        { ...key, property: "position", frame: 30, value: { x: 200 } },
        { ...key, property: "opacity", frame: 0, value: 0 },
        { ...key, property: "opacity", frame: 30, value: 1 },
      ],
    },
  });
  expect(keyed.ok()).toBe(true);
  const eases = async () => {
    const { clips } = await readTimeline(request, project.id);
    return [
      clips[0]?.keyframes?.position?.[0]?.ease,
      clips[0]?.keyframes?.opacity?.[0]?.ease,
    ];
  };
  const left = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#box")
      .evaluate((element) => Math.round(element.getBoundingClientRect().left));
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Keyframes", exact: true }).click();
  await page.locator('[data-row-keyframe="position:0"]').click();
  await page
    .locator('[data-row-keyframe="opacity:0"]')
    .click({ modifiers: ["Shift"] });
  await seekFrame(page, 15);
  await expect.poll(left).toBe(320);
  await page.locator('[data-row-line="position:0"]').click();
  const editor = page.getByRole("dialog", { name: "Easing" });
  await expect(editor.getByRole("radio", { name: "Linear" })).toBeChecked();

  // Straight up to the next value, the start handle takes the box seven eighths of the way by half time.
  const start = (await editor
    .getByRole("slider", { name: "Start handle" })
    .boundingBox())!;
  const end = (await editor
    .getByRole("slider", { name: "End handle" })
    .boundingBox())!;
  const pull = async () => {
    await page.mouse.move(
      start.x + start.width / 2,
      start.y + start.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(start.x + start.width / 2, end.y + end.height / 2, {
      steps: 5,
    });
    await expect.poll(left).toBe(395);
  };
  await pull();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(left).toBe(320);
  await expect(editor).toBeVisible();

  await pull();
  expect(await eases()).toEqual(["linear", "linear"]);
  await page.mouse.up();
  const curve = [0, 1, 1, 1];
  await expect.poll(eases).toEqual([curve, curve]);
  await expect.poll(left).toBe(395);
  await page.keyboard.press("Control+z");
  await expect.poll(eases).toEqual(["linear", "linear"]);
  await expect.poll(left).toBe(320);

  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
});

test("dragging a clip on the picture with its Position row selected moves its whole path in one undo step", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Move path", width: 640, height: 360, duration: 2 },
    box,
  );
  const base = `/api/cutroom/projects/${project.id}`;
  const { revision } = z
    .object({ revision: z.string() })
    .parse(await (await request.get(`${base}/timeline`)).json());
  const key = { type: "setKeyframe", clipId: "box", property: "position" };
  const keyed = await request.post(`${base}/commands`, {
    data: {
      expectedRevision: revision,
      commands: [
        { ...key, frame: 0, value: { x: 0, y: 0 }, ease: "ease-out" },
        { ...key, frame: 45, value: { x: 101, y: 20 } },
      ],
    },
  });
  expect(keyed.ok()).toBe(true);
  const path = async () =>
    (await readTimeline(request, project.id)).clips[0]?.keyframes?.position;
  const before = await path();
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Keyframes", exact: true }).click();
  await page
    .locator(".tl-keyframe-names")
    .getByRole("button", { name: "Position" })
    .click();
  await seekFrame(page, 15);
  const picture = (await page.locator(".edit-picture").boundingBox())!;
  const scale = picture.width / 640;
  const drag = async (x: number, y: number) => {
    const at = [picture.x + 340 * scale, picture.y + 200 * scale] as const;
    await page.mouse.move(...at);
    await page.mouse.down();
    await page.keyboard.down("Control");
    await page.mouse.move(at[0] + x * scale, at[1] + y * scale, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up("Control");
  };

  await drag(-40, 60);
  // The playhead rests between the keyframes, and both still land on whole pixels.
  await expect.poll(path).toEqual([
    { frame: 0, value: { x: -40, y: 60 }, ease: "ease-out" },
    { frame: 45, value: { x: 61, y: 80 }, ease: "linear" },
  ]);
  await page.keyboard.press("Control+z");
  await expect.poll(path).toEqual(before);
});

test("ripple cut and paste act on the selected keyframe without removing its clip", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Diamond cut", width: 640, height: 360, duration: 2 },
    box.replace(
      'data-track-index="0"',
      'data-track-index="0" data-cutroom-keyframes="position 0 0 0, 0.333333 100 0"',
    ),
  );
  const frames = async () =>
    (
      await readTimeline(request, project.id)
    ).clips[0]?.keyframes?.position?.map(({ frame }) => frame);
  await page.goto(`/#project/${project.id}`);
  await page.getByRole("button", { name: "Keyframes", exact: true }).click();
  await page.locator('[data-row-keyframe="position:10"]').click();
  await page.keyboard.press("Control+Shift+x");
  await expect.poll(frames).toEqual([0]);
  await seekFrame(page, 25);
  await page.keyboard.press("Control+v");
  await expect.poll(frames).toEqual([0, 25]);
  await page.keyboard.press("Control+z");
  await expect.poll(frames).toEqual([0]);
  await page.keyboard.press("Control+z");
  await expect.poll(frames).toEqual([0, 10]);
});

test("pasting copied keyframes without a target never pastes an older clip", async ({
  page,
  request,
}) => {
  const project = await createPositionProject(
    request,
    { name: "Diamond paste", width: 640, height: 360, duration: 2 },
    box.replace(
      'data-track-index="0"',
      'data-track-index="0" data-cutroom-keyframes="position 0 0 0, 0.333333 100 0"',
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const clip = page.locator('[data-clip="box"]');
  await clip.click();
  const copied = page.waitForResponse("**/timeline/copy");
  await page.keyboard.press("Control+c");
  expect((await copied).ok()).toBe(true);
  await page.getByRole("button", { name: "Keyframes", exact: true }).click();
  await page.locator('[data-row-keyframe="position:10"]').click();
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-clip].selected")).toHaveCount(0);
  await seekFrame(page, 25);
  const before = await readTimeline(request, project.id);
  await page.keyboard.press("Control+v");
  await expect(
    page.getByText("Select a picture clip at the playhead to paste keyframes"),
  ).toBeVisible();
  await page.keyboard.press("Control+Shift+v");
  await expect(page.getByText("Copy clips before inserting")).toBeVisible();
  expect(await readTimeline(request, project.id)).toEqual(before);
  await clip.click();
  await page.keyboard.press("Control+v");
  await expect
    .poll(async () =>
      (
        await readTimeline(request, project.id)
      ).clips[0]?.keyframes?.position?.map(({ frame }) => frame),
    )
    .toEqual([0, 10, 25]);
});
