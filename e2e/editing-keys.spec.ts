import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { boxFrames, shownFrames } from "./timeline-picks";
import { TimelineViewSchema } from "../src/shared/timeline/schema";

/** A project whose root holds 3-second shots on V1, four unless asked, and any `extra` clips. */
async function open(
  page: Page,
  request: APIRequestContext,
  name: string,
  { count = 4, extra = [] as string[] } = {},
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", { data: { name } })
    ).json(),
  );
  const index = join(project.path, "index.html");
  const shots = Array.from(
    { length: count },
    (_, n) =>
      `<div id="shot-${n + 1}" class="clip" data-start="${n * 3}" data-duration="3" data-track-index="0">Shot ${n + 1}</div>`,
  );
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="${count * 3}"$2>\n${[...shots, ...extra].join("\n")}\n</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(
    count + extra.length,
  );
  await page.getByRole("region", { name: "Viewer" }).click();
  const api = `/api/cutroom/projects/${project.id}`;
  const read = async () =>
    TimelineViewSchema.parse(
      await (await request.get(`${api}/timeline`)).json(),
    );
  return {
    timeline,
    read,
    clips: async () =>
      (await read()).timeline.clips.map((clip) => [
        clip.id,
        clip.start,
        clip.duration,
      ]),
    /** An agent's edit through the same endpoint MCP uses; returns the clips it left. */
    agent: async (commands: unknown[]) => {
      const { revision } = await read();
      const response = await request.post(`${api}/commands`, {
        data: { expectedRevision: revision, label: "Agent", commands },
      });
      expect(response.ok()).toBe(true);
      return TimelineViewSchema.parse(await response.json()).timeline.clips;
    },
    /**
     * Holds the editor's next edit request until the returned function is called, so an agent's
     * edit lands first and the editor's revision is stale.
     */
    hold: async () => {
      let open = () => {};
      const gate = new Promise<void>((resolve) => (open = resolve));
      let held = false;
      await page.route(`**${api}/commands`, async (route) => {
        if (held) return route.continue();
        held = true;
        await gate;
        await route.fulfill({ response: await route.fetch() });
      });
      return open;
    },
    /** Types a time into the transport, as `SSFF`. */
    seek: async (time: string) => {
      await page.getByRole("button", { name: /^Current time/ }).click();
      await page.getByLabel("Go to time").pressSequentially(time);
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("button", { name: /^Current time/ }),
      ).toHaveText(`00:00:${time.slice(0, 2)}:${time.slice(2)}`);
    },
  };
}

test("Q, W, E and Shift+X cut a sequence, each one undo step", async ({
  page,
  request,
}) => {
  const { timeline, clips, seek } = await open(page, request, "Keys");
  const states: unknown[][][] = [await clips()];
  const press = async (key: string, expected: unknown[][]) => {
    await page.keyboard.press(key);
    await expect.poll(clips).toEqual(expected);
    states.push(expected);
  };

  // The timeline shows a ripple trim before the server answers.
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.fulfill({ response: await route.fetch() });
  });
  await seek("0100");
  await page.keyboard.press("q");
  await expect
    .poll(
      async () =>
        (await shownFrames(timeline.locator('[data-clip="shot-2"]'))).start,
      { timeout: 300 },
    )
    .toBe(60);
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:00:00",
    { timeout: 300 },
  );
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 60],
    ["shot-2", 60, 90],
    ["shot-3", 150, 90],
    ["shot-4", 240, 90],
  ]);
  states.push(await clips());
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:00:00",
  );
  await page.unroute("**/api/cutroom/projects/*/commands");

  await seek("0400");
  await press("w", [
    ["shot-1", 0, 60],
    ["shot-2", 60, 60],
    ["shot-3", 120, 90],
    ["shot-4", 210, 90],
  ]);
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:04:00",
  );
  await seek("0500");
  await press("e", [
    ["shot-1", 0, 60],
    ["shot-2", 60, 60],
    ["shot-3", 120, 30],
    [expect.stringMatching(/^shot-3-[a-z0-9]{6}$/), 150, 60],
    ["shot-4", 210, 90],
  ]);
  await page.keyboard.press("Shift+V");
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(1);
  await press("Shift+X", [
    ["shot-1", 0, 60],
    ["shot-2", 60, 60],
    ["shot-3", 120, 30],
    ["shot-4", 150, 90],
  ]);

  for (const state of states.toReversed().slice(1)) {
    await page.keyboard.press("Control+z");
    await expect.poll(clips).toEqual(state);
  }
});

test("I, O and Shift+X with nothing selected ripple delete the range in one undo step", async ({
  page,
  request,
}) => {
  const { clips, read, seek } = await open(page, request, "Range delete");
  const initial = await clips();
  await seek("0200");
  await page.keyboard.press("i");
  await seek("0414");
  await page.keyboard.press("o");
  await expect
    .poll(async () => (await read()).timeline.range)
    .toEqual({
      in: 60,
      out: 135,
    });
  await page.keyboard.press("Shift+X");
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 60],
    ["shot-2", 60, 45],
    ["shot-3", 105, 90],
    ["shot-4", 195, 90],
  ]);
  expect((await read()).timeline.range).toEqual({ in: null, out: null });
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:02:00",
  );
  await page.keyboard.press("Control+z");
  await expect.poll(clips).toEqual(initial);
  expect((await read()).timeline.range).toEqual({ in: 60, out: 135 });
});

test("Sync lock follows a ripple independently of auto-select", async ({
  page,
  request,
}) => {
  const { agent, clips, read, seek, timeline } = await open(
    page,
    request,
    "Sync lock",
    {
      extra: [
        '<div id="broll" class="clip" data-start="6" data-duration="3" data-track-index="1">B-roll</div>',
        '<audio id="music" src="music.wav" data-start="0" data-duration="9" data-track-index="2"></audio>',
        '<audio id="downbeat" src="music.wav" data-start="9" data-duration="2" data-track-index="2"></audio>',
      ],
    },
  );
  await agent([
    { type: "setTrack", index: 1, autoSelect: false },
    { type: "setTrack", index: 2, autoSelect: false },
  ]);
  const audio = page.getByRole("group", { name: "A1: Audio 1", exact: true });
  await audio.hover();
  const sync = audio.getByRole("button", { name: "Sync lock A1", exact: true });
  await expect(sync).toHaveAttribute("aria-pressed", "true");
  await sync.click();
  await expect
    .poll(async () =>
      (await read()).timeline.tracks.find(({ index }) => index === 2),
    )
    .toMatchObject({ autoSelect: false, syncLock: false });
  const initial = await clips();
  await seek("0200");
  await page.keyboard.press("i");
  await seek("0329");
  await page.keyboard.press("o");
  await expect
    .poll(async () => (await read()).timeline.range)
    .toEqual({ in: 60, out: 120 });
  // X lifts V1 alone, so it takes the full wash. Shift+X also closes the range on the B-roll,
  // which follows through sync lock, so that lane takes the faint one. The music takes neither.
  const washed = () =>
    timeline
      .locator(".tl-range-wash")
      .evaluateAll((washes) =>
        Object.fromEntries(
          washes.map((wash) => [
            wash.closest(".tl-row")?.getAttribute("data-row"),
            getComputedStyle(wash).backgroundColor,
          ]),
        ),
      );
  // Chromium keeps alpha in 8 bits, so the faint wash's 0.025 reads back as 0.024.
  const levels = {
    "0": "rgba(237, 237, 237, 0.06)",
    "1": "rgba(237, 237, 237, 0.024)",
  };
  await expect.poll(washed).toEqual(levels);
  // A selected clip takes the keys instead, so its lanes are not marked for the range.
  await timeline.locator('[data-clip="shot-1"]').click();
  await expect.poll(washed).toEqual({});
  await page.keyboard.press("Escape");
  await expect.poll(washed).toEqual(levels);
  // X leaves a gap on V1 alone: only the music still spans the range.
  await page.keyboard.press("x");
  await expect
    .poll(async () =>
      (await read()).timeline.clips
        .filter((clip) => clip.start < 120 && clip.start + clip.duration > 60)
        .map((clip) => clip.id),
    )
    .toEqual(["music"]);
  expect(await clips()).toEqual(expect.arrayContaining([["broll", 180, 90]]));
  await page.keyboard.press("Control+z");
  await expect.poll(clips).toEqual(initial);
  await expect.poll(washed).toEqual(levels);
  await page.keyboard.press("Shift+X");
  await expect.poll(clips).toEqual(
    expect.arrayContaining([
      ["shot-3", 120, 90],
      ["broll", 120, 90],
      ["music", 0, 270],
      ["downbeat", 270, 60],
    ]),
  );
  await page.keyboard.press("Control+z");
  await expect.poll(clips).toEqual(initial);

  await audio.click({ button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Sync lock" }).click();
  await expect(sync).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () =>
      (await read()).timeline.tracks.find(({ index }) => index === 2),
    )
    .toMatchObject({ autoSelect: false, syncLock: true });
  await seek("0012");
  await page.keyboard.press("q");
  await expect.poll(clips).toEqual(
    expect.arrayContaining([
      ["shot-1", 0, 78],
      ["music", 0, 258],
      ["downbeat", 258, 60],
    ]),
  );
});

for (const [key, at] of [
  ["x", 90],
  ["Shift+X", 165],
] as const)
  test(`${key} preserves a clip inserted before the marked edit saves`, async ({
    page,
    request,
  }) => {
    const { agent, clips, hold, read, seek } = await open(
      page,
      request,
      "Concurrent range edit",
    );
    await seek("0200");
    await page.keyboard.press("i");
    await seek("0414");
    await page.keyboard.press("o");
    const range = { in: 60, out: 135 };
    await expect.poll(async () => (await read()).timeline.range).toEqual(range);
    const release = await hold();
    await page.keyboard.press(key);
    const after = await agent([
      {
        type: "insert",
        at,
        track: 2,
        clip: {
          kind: "title",
          id: "late-title",
          text: "New title",
          duration: 15,
        },
      },
    ]);
    release();
    await expect(
      page.locator(".viewer-hud[data-visible][data-refusal]"),
    ).toContainText("An agent changed those clips first");
    await expect(page.locator(".toast")).toHaveCount(0);
    expect(await clips()).toEqual(
      after.map(({ id, start, duration }) => [id, start, duration]),
    );
    expect((await read()).timeline.range).toEqual(range);
  });

test("Ctrl+Shift+X ripple cuts a shot for pasting, and Ctrl+Alt+' finds the gap a lift leaves", async ({
  page,
  request,
}) => {
  const { timeline, clips, seek } = await open(page, request, "Ripple cut");
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.press("Control+Shift+X");
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 90],
    ["shot-3", 90, 90],
    ["shot-4", 180, 90],
  ]);
  await seek("0600");
  await page.keyboard.press("Control+Shift+V");
  await expect
    .poll(async () => (await clips()).map(([, start]) => start))
    .toEqual([0, 90, 180, 270]);

  await timeline.locator('[data-clip="shot-3"]').click();
  await page.keyboard.press("x");
  await expect.poll(async () => (await clips()).length).toBe(3);
  await seek("0000");
  await page.keyboard.press("Control+Alt+'");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:03:00",
  );
  await page.keyboard.press("Control+Alt+'");
  await expect(page.locator(".toast")).toContainText(
    "No gap after the playhead.",
  );
});

test("a refused Ctrl+Shift+X keeps what was copied before", async ({
  page,
  request,
}) => {
  const { timeline, read, seek } = await open(page, request, "Refused cut", {
    extra: [
      '<div id="title" class="clip" data-start="3.5" data-duration="1" data-track-index="1">Name</div>',
      '<div id="sting" class="clip" data-start="10" data-duration="1" data-track-index="2">Sting</div>',
    ],
  });
  await timeline.locator('[data-clip="sting"]').click();
  await page.keyboard.press("Control+C");
  // The title above shot 2 isn't selected, so the ripple cut refuses.
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.press("Control+Shift+X");
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toContainText("Would also remove 1 clip on V2");
  const before = (await read()).timeline.clips;
  expect(before.map(({ id }) => id)).toContain("shot-2");
  await seek("0000");
  await page.keyboard.press("Control+V");
  await expect
    .poll(async () =>
      (await read()).timeline.clips
        .filter(({ id }) => !before.some((clip) => clip.id === id))
        .map(({ track, start, duration }) => [track, start, duration]),
    )
    .toEqual([[2, 0, 30]]);
});

test("Join keeps an authored outline and joins the unchanged audio cut at the same frame", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Authored join", width: 320, height: 240, duration: 4 },
      })
    ).json(),
  );
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=320x240:r=30:d=4",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=4",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(project.path, "take.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0}.outlined{outline:9px solid red}</style></head><body>
<main id="main" data-composition-id="main" data-fps="30" data-width="320" data-height="240" data-duration="4">
<video id="plain" src="take.mp4" class="clip" muted style="position:absolute;left:10px;top:10px;width:300px;height:220px" data-start="0" data-duration="2" data-track-index="0"></video>
<video id="outlined" src="take.mp4" class="clip outlined" muted style="position:absolute;left:10px;top:10px;width:300px;height:220px" data-start="2" data-duration="2" data-media-start="2" data-track-index="0"></video>
<audio id="audio-left" src="take.mp4" class="clip" data-start="0" data-duration="2" data-track-index="1"></audio>
<audio id="audio-right" src="take.mp4" class="clip" data-start="2" data-duration="2" data-media-start="2" data-track-index="1"></audio>
</main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(4);
  const outline = page.frameLocator("iframe[data-live]").locator("#outlined");
  // Browsers order the parts of the whole outline differently, so each is read alone.
  const keepsOutline = async () => {
    await expect(outline).toHaveCSS("outline-color", "rgb(255, 0, 0)");
    await expect(outline).toHaveCSS("outline-style", "solid");
    await expect(outline).toHaveCSS("outline-width", "9px");
  };
  await keepsOutline();
  await page.getByRole("region", { name: "Viewer" }).click();
  await page.keyboard.press("Shift+A");
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("0200");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:02:00",
  );
  await page.keyboard.press("Alt+\\");
  await expect(page.locator(".toast")).toContainText(
    "different classes, styles, or other attributes",
  );
  await expect(timeline.locator("[data-clip]")).toHaveCount(3);
  await expect(timeline.locator('[data-clip="audio-right"]')).toHaveCount(0);
  await keepsOutline();
});

test("Q on a later shot parks at its start before the server answers and preserves a later seek", async ({
  page,
  request,
}) => {
  const { clips, seek, hold } = await open(page, request, "Q playhead");
  const release = await hold();
  await seek("0415");
  await page.keyboard.press("q");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:03:00",
  );
  await seek("0600");
  release();
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 90],
    ["shot-2", 90, 45],
    ["shot-3", 135, 90],
    ["shot-4", 225, 90],
  ]);
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:06:00",
  );
});

for (const seekAgain of [false, true]) {
  test(`a server-refused Q ${seekAgain ? "preserves a later seek" : "restores the playhead"}`, async ({
    page,
    request,
  }) => {
    const { timeline, clips, seek } = await open(
      page,
      request,
      "Refused Q playhead",
    );
    const initial = await clips();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/cutroom/projects/*/commands", async (route) => {
      await gate;
      await route.fulfill({
        status: 422,
        json: { error: "Track 0 is locked.", code: "locked" },
      });
    });
    await seek("0415");
    await page.keyboard.press("q");
    await expect(
      page.getByRole("button", { name: /^Current time/ }),
    ).toHaveText("00:00:03:00");
    if (seekAgain) await seek("0600");
    release();
    await expect
      .poll(
        async () =>
          (await shownFrames(timeline.locator('[data-clip="shot-2"]')))
            .duration,
      )
      .toBe(90);
    const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");
    if (seekAgain) {
      await expect(refusalHud).toHaveCount(0);
    } else {
      await expect(refusalHud).toContainText("V1 is locked");
    }
    await expect(page.locator(".toast")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /^Current time/ }),
    ).toHaveText(seekAgain ? "00:00:06:00" : "00:00:04:15");
    expect(await clips()).toEqual(initial);
  });
}

test("a server-refused W on the last clip puts the playhead back where it was", async ({
  page,
  request,
}) => {
  const { clips, seek } = await open(page, request, "Refused W at the end");
  const initial = await clips();
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    await gate;
    await route.fulfill({
      status: 422,
      json: { error: "Track 0 is locked.", code: "locked" },
    });
  });
  await seek("1015");
  await page.keyboard.press("w");
  // The shortened timeline ends at the cut, so the playhead parks on its last frame.
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:10:14",
  );
  release();
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toContainText("V1 is locked");
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:10:15",
  );
  expect(await clips()).toEqual(initial);
});

test("a move onto an occupied track names the track once", async ({
  page,
  request,
}) => {
  const clip = (id: string, label: string, track: number) =>
    `<div id="${id}" class="clip" data-timeline-label="${label}" data-start="3" data-duration="3" data-track-index="${track}">${label}</div>`;
  const { timeline, clips } = await open(page, request, "Occupied track", {
    extra: [
      clip("lower", "Talk", 1),
      clip("overlay", "Overlay", 2),
      clip("upper", "Talk", 3),
    ],
  });
  const before = await clips();
  await timeline.locator('[data-clip="overlay"]').click();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toHaveText("Clip Overlay would overlap Talk on V2", { useInnerText: true });
  expect(await clips()).toEqual(before);
});

test("a refused edit is taken back and the HUD shows the engine's reason", async ({
  page,
  request,
}) => {
  const { timeline, clips, seek } = await open(page, request, "Refusals");
  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");

  // The shared engine refuses before anything is sent.
  await timeline.getByRole("button", { name: "Auto-select V1" }).click();
  await expect.poll(async () => (await clips()).length).toBe(4);
  await seek("0100");
  await page.keyboard.press("e");
  await expect(refusalHud).toHaveText(
    "No clip on an unlocked auto-select track spans 00:00:01:00",
    { useInnerText: true },
  );
  await expect(page.locator(".toast")).toHaveCount(0);

  // The server refuses after the timeline already showed the lift. Nobody else edited, so the
  // HUD gives the engine's reason in timeline terms.
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.fulfill({
      status: 422,
      json: {
        error:
          "Command 1 (remove): Clip shot-2 would overlap shot-3 on track 0.",
        code: "overlap",
        command: 0,
      },
    });
  });
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.press("x");
  await expect(timeline.locator('[data-clip="shot-2"]')).toHaveCount(0);
  await expect(timeline.locator('[data-clip="shot-2"]')).toHaveCount(1);
  await expect(refusalHud).toHaveText(
    "Clip shot-2 would overlap shot-3 on V1",
    { useInnerText: true },
  );
  await expect(page.locator(".toast")).toHaveCount(0);
  expect(await clips()).toHaveLength(4);

  // The next click or key clears the refusal. X twice, faster than the first lands, is one lift.
  await page.unroute("**/api/cutroom/projects/*/commands");
  await timeline.locator('[data-clip="shot-2"]').click();
  await expect(refusalHud).toHaveCount(0);
  await page.keyboard.press("x");
  await page.keyboard.press("x");
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 90],
    ["shot-3", 180, 90],
    ["shot-4", 270, 90],
  ]);
  await expect(page.locator(".toast")).toHaveCount(0);
});

/** The id of the V1 clip that starts at a frame, as the timeline shows it. */
const pieceAt = async (page: Page, frame: number) =>
  (
    await page
      .getByRole("region", { name: "Timeline" })
      .locator("[data-clip]")
      .evaluateAll((clips) =>
        clips.map((clip) => ({
          id: clip.getAttribute("data-clip") ?? "",
          left: (clip as HTMLElement).style.left,
          width: (clip as HTMLElement).style.width,
        })),
      )
  ).find((box) => boxFrames(box).start === frame)?.id ?? "";

test("a cut the server has not seen keeps its id, so its selection survives an agent's cut", async ({
  page,
  request,
}) => {
  const { timeline, clips, seek, agent, hold } = await open(
    page,
    request,
    "Selection",
  );
  const release = await hold();
  await seek("0100");
  await page.keyboard.press("e");
  const piece = await pieceAt(page, 30);
  expect(piece).toMatch(/^shot-1-[a-z0-9]{6}$/);
  await timeline.locator(`[data-clip="${piece}"]`).click();
  const theirs = (
    await agent([{ type: "split", at: 210, clipIds: ["shot-3"] }])
  ).find((clip) => clip.start === 210)!.id;
  expect(theirs).not.toBe(piece);
  release();

  // The razor is rebuilt on the agent's timeline under the same id, and stays selected.
  await expect.poll(clips).toContainEqual([piece, 30, 60]);
  await expect(timeline.locator("[data-clip].selected")).toHaveAttribute(
    "data-clip",
    piece,
  );
});

test("X on a clip an agent deleted is refused, even after the agent cuts where it was", async ({
  page,
  request,
}) => {
  const { timeline, clips, agent, hold } = await open(page, request, "Gone");
  const release = await hold();
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.press("x");
  const after = await agent([
    { type: "remove", clipIds: ["shot-2"], ripple: true },
    { type: "split", at: 150, clipIds: ["shot-3"] },
  ]);
  release();
  await expect
    .poll(clips)
    .toEqual(after.map((clip) => [clip.id, clip.start, clip.duration]));
  expect(after.map((clip) => clip.start)).toEqual([0, 90, 150, 180]);
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toHaveText("An agent changed those clips first. Press it again", {
    useInnerText: true,
  });
  await expect(page.locator(".toast")).toHaveCount(0);
  // The inspector can still read the saved project after a refused lift.
  await expect(
    page.getByText("An agent changed those clips first"),
  ).toHaveCount(1);
});

test("X never lifts an agent's piece over the same frames as the editor's refused cut", async ({
  page,
  request,
}) => {
  const { timeline, clips, seek, agent, hold } = await open(
    page,
    request,
    "Overlap",
  );
  const release = await hold();
  await seek("0100");
  await page.keyboard.press("e");
  const piece = await pieceAt(page, 30);
  await timeline.locator(`[data-clip="${piece}"]`).click();
  await page.keyboard.press("x");
  // The agent cuts the same clip at 1:15, so its piece covers most of the editor's.
  const theirs = (
    await agent([{ type: "split", at: 45, clipIds: ["shot-1"] }])
  ).find((clip) => clip.start === 45)!.id;
  release();
  // Shot 1 changed under the razor, so the razor and the X on its piece are taken back.
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toHaveText("An agent changed those clips first. Press it again", {
    useInnerText: true,
  });
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 45],
    [theirs, 45, 45],
    ["shot-2", 90, 90],
    ["shot-3", 180, 90],
    ["shot-4", 270, 90],
  ]);
});

for (const [clipId, outcome] of [
  ["shot-2", "refused"],
  ["shot-3", "retried"],
] as const)
  test(`Undo queued behind a ${outcome} save leaves another window's new edit alone`, async ({
    page,
    request,
  }) => {
    const { timeline, read, agent, hold } = await open(
      page,
      request,
      "Two windows",
    );
    const clips = async () => (await read()).timeline.clips;
    const before = await clips();
    const release = await hold();
    let newer: typeof before;
    try {
      await timeline.locator('[data-clip="shot-2"]').click();
      await page.keyboard.press("Alt+d");
      await page.keyboard.press("Control+z");
      await page.keyboard.press("Control+z");
      newer = await agent([{ type: "setClip", clipId, text: "Other window" }]);
    } finally {
      release();
    }
    await expect(page.locator(".toast")).toContainText(
      "The next history action changed",
    );
    expect(await clips()).toEqual(newer);

    // Once the change is visible, a fresh press can take it back.
    await page.keyboard.press("Control+z");
    await expect.poll(clips).toEqual(before);
    await page.keyboard.press("Control+Shift+z");
    await expect.poll(clips).toEqual(newer);
  });

test("Alt+D and then X act on the editor's piece while an agent cuts elsewhere", async ({
  page,
  request,
}) => {
  const { timeline, clips, read, seek, agent, hold } = await open(
    page,
    request,
    "Disable",
  );
  const release = await hold();
  await seek("0100");
  await page.keyboard.press("e");
  const piece = await pieceAt(page, 30);
  const clip = timeline.locator(`[data-clip="${piece}"]`);
  await clip.click();
  await page.keyboard.press("Alt+d");
  const theirs = (
    await agent([{ type: "split", at: 210, clipIds: ["shot-3"] }])
  ).find((clip) => clip.start === 210)!.id;
  release();
  const enabled = async () =>
    Object.fromEntries(
      (await read()).timeline.clips.map((clip) => [clip.id, clip.enabled]),
    );
  await expect.poll(enabled).toMatchObject({ [piece]: false, [theirs]: true });
  await expect(clip).toHaveClass(/\bdisabled\b/);
  await page.keyboard.press("Alt+d");
  await expect(clip).not.toHaveClass(/\bdisabled\b/);
  await expect.poll(enabled).toMatchObject({ [piece]: true, [theirs]: true });

  await page.keyboard.press("x");
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 30],
    ["shot-2", 90, 90],
    ["shot-3", 180, 30],
    [theirs, 210, 60],
    ["shot-4", 270, 90],
  ]);
  expect((await enabled())[theirs]).toBe(true);
});

test("a key pressed right after an agent's edit is applied on top of it", async ({
  page,
  request,
}) => {
  const { read, seek, agent, hold } = await open(page, request, "Marker");
  const release = await hold();
  await seek("0100");
  await page.keyboard.press("m");
  await agent([{ type: "setMarker", frame: 200 }]);
  release();
  await expect
    .poll(async () => (await read()).timeline.markers.map((m) => m.frame))
    .toEqual([30, 200]);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("when a cut is refused, a queued X on its piece is taken back too", async ({
  page,
  request,
}) => {
  const { timeline, clips, seek, agent, hold } = await open(
    page,
    request,
    "Refused cut",
  );
  const release = await hold();
  await seek("0100");
  await page.keyboard.press("e");
  const piece = await pieceAt(page, 30);
  await timeline.locator(`[data-clip="${piece}"]`).click();
  await page.keyboard.press("x");
  // Before the editor's cut lands, an agent gives that exact id to a piece of shot 3.
  await agent([
    { type: "split", at: 210, clipIds: ["shot-3"], ids: { "shot-3": [piece] } },
  ]);
  release();

  // The cut is refused because the id is taken, and the X that named its piece never runs.
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toHaveText("An agent changed those clips first. Press it again", {
    useInnerText: true,
  });
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect.poll(clips).toEqual([
    ["shot-1", 0, 90],
    ["shot-2", 90, 90],
    ["shot-3", 180, 30],
    [piece, 210, 60],
    ["shot-4", 270, 90],
  ]);
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(0);
});

test("a title shortened by ripple keeps its id, so queued X lifts the whole title", async ({
  page,
  request,
}) => {
  const { timeline, clips, hold } = await open(page, request, "Spanning", {
    count: 5,
    extra: [
      `<div id="title" class="clip" data-start="1" data-duration="13" data-track-index="1">Title</div>`,
    ],
  });
  const release = await hold();
  await timeline.locator('[data-clip="shot-2"]').click();
  await timeline
    .locator('[data-clip="shot-4"]')
    .click({ modifiers: ["Control"] });
  await page.keyboard.press("Shift+X");
  // Both removed ranges shorten the same title before the server answers.
  await expect(timeline.locator('[data-clip^="title"]')).toHaveCount(1);
  expect(await shownFrames(timeline.locator('[data-clip="title"]'))).toEqual({
    start: 30,
    duration: 210,
  });
  await timeline.locator('[data-clip="title"]').click();
  await page.keyboard.press("x");
  release();
  await expect
    .poll(async () =>
      (await clips()).filter(([id]) => String(id).startsWith("title")),
    )
    .toEqual([]);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("Q and E pressed on a selected shot act on that shot only, even after an agent removes it", async ({
  page,
  request,
}) => {
  const { timeline, clips, seek, agent, hold } = await open(
    page,
    request,
    "Frozen",
  );
  const release = await hold();
  await seek("0400");
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.press("q");
  // Q parks on the cut; seek inside the surviving shot before queuing its razor.
  await seek("0400");
  await page.keyboard.press("e");
  // The agent ripple deletes shot 2, so shot 3 slides under the playhead.
  const after = await agent([
    { type: "remove", clipIds: ["shot-2"], ripple: true },
  ]);
  release();

  // Neither key falls back to shot 3 or to every track: both are refused, and nothing changes.
  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toHaveText("An agent changed those clips first. Press it again", {
    useInnerText: true,
  });
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect
    .poll(clips)
    .toEqual(after.map((clip) => [clip.id, clip.start, clip.duration]));
  expect(after.map((clip) => [clip.id, clip.start])).toEqual([
    ["shot-1", 0],
    ["shot-3", 90],
    ["shot-4", 180],
  ]);
});

test("an X on a shortened title is refused when the ripple is refused", async ({
  page,
  request,
}) => {
  const { timeline, clips, agent, hold } = await open(page, request, "Tail", {
    count: 5,
    extra: [
      `<div id="title" class="clip" data-start="1" data-duration="13" data-track-index="1">Title</div>`,
    ],
  });
  const release = await hold();
  await timeline.locator('[data-clip="shot-2"]').click();
  await timeline
    .locator('[data-clip="shot-4"]')
    .click({ modifiers: ["Control"] });
  await page.keyboard.press("Shift+X");
  // X snapshots the shortened title, not its earlier uncut state.
  await expect(timeline.locator('[data-clip^="title"]')).toHaveCount(1);
  await timeline.locator('[data-clip="title"]').click();
  await page.keyboard.press("x");
  // The agent lifts shot 4 first, so the ripple delete no longer applies.
  const after = await agent([{ type: "remove", clipIds: ["shot-4"] }]);
  release();

  await expect(
    page.locator(".viewer-hud[data-visible][data-refusal]"),
  ).toHaveText("An agent changed those clips first. Press it again", {
    useInnerText: true,
  });
  await expect(page.locator(".toast")).toHaveCount(0);
  // The original title stays whole because X cannot lift the shorter version it saw.
  await expect
    .poll(clips)
    .toEqual(after.map((clip) => [clip.id, clip.start, clip.duration]));
  expect(after.find((clip) => clip.id === "title")?.duration).toBe(390);
  await expect(timeline.locator("[data-clip].selected")).toHaveCount(0);
});

for (const [name, change] of [
  // An agent ripple trims a second off shot 1, so shot 2 starts a second earlier.
  [
    "ripple trims the shot before",
    [{ type: "trim", clipId: "shot-1", edge: "end", to: 60, ripple: true }],
  ],
  // An agent adds V2 and moves shot 2 up to it and a second earlier.
  [
    "moves the shot",
    [
      { type: "setTrack", index: 1, kind: "video" },
      { type: "move", clipIds: ["shot-2"], by: -30, trackBy: 1 },
    ],
  ],
] as const)
  test(`Q and E at absolute frames are refused when an agent ${name} first`, async ({
    page,
    request,
  }) => {
    const { clips, seek, agent, hold } = await open(page, request, "Moved");
    const release = await hold();
    // At 4s both keys act on shot 2, which the view shows at 3s to 6s.
    await seek("0400");
    await page.keyboard.press("q");
    await seek("0400");
    await page.keyboard.press("e");
    const after = await agent([...change]);
    release();

    // The same frames would now cut shot 2 somewhere else, so neither key is sent.
    await expect(
      page.locator(".viewer-hud[data-visible][data-refusal]"),
    ).toHaveText("An agent changed those clips first. Press it again", {
      useInnerText: true,
    });
    await expect(page.locator(".toast")).toHaveCount(0);
    await expect
      .poll(clips)
      .toEqual(after.map((clip) => [clip.id, clip.start, clip.duration]));
  });

for (const { key, all, backward } of [
  { key: "y", all: false, backward: false },
  { key: "Alt+y", all: true, backward: false },
  { key: "Control+y", all: false, backward: true },
  { key: "Control+Alt+y", all: true, backward: true },
]) {
  test(`${key} selects ${backward ? "backward" : "forward"} on ${all ? "all" : "auto-select"} unlocked tracks at a clip boundary`, async ({
    page,
    request,
  }) => {
    const { timeline, seek, agent } = await open(
      page,
      request,
      "Select by playhead",
      {
        extra: [
          '<div id="off-before" class="clip" data-start="0" data-duration="3" data-track-index="1">Off before</div>',
          '<div id="off-at" class="clip" data-start="3" data-duration="3" data-track-index="1">Off at</div>',
          '<div id="off-after" class="clip" data-start="6" data-duration="3" data-track-index="1">Off after</div>',
          '<div id="locked-before" class="clip" data-start="0" data-duration="3" data-track-index="2">Locked before</div>',
          '<div id="locked-at" class="clip" data-start="3" data-duration="3" data-track-index="2">Locked at</div>',
          '<div id="locked-after" class="clip" data-start="6" data-duration="3" data-track-index="2">Locked after</div>',
        ],
      },
    );
    await agent([
      { type: "setTrack", index: 1, autoSelect: false },
      { type: "setTrack", index: 2, locked: true },
    ]);
    await expect(
      timeline.getByRole("button", { name: "Auto-select V2", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(
      timeline.getByRole("button", { name: "Lock V3", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    const selected = () =>
      timeline
        .locator("[data-clip].selected")
        .evaluateAll((clips) =>
          clips.map((clip) => clip.getAttribute("data-clip")).sort(),
        );
    const select = async (time: string, expected: string[]) => {
      await seek(time);
      await page.keyboard.press(key);
      await expect.poll(selected).toEqual(expected.sort());
    };
    if (backward) {
      await select("0229", ["shot-1", ...(all ? ["off-before"] : [])]);
      await select("0300", [
        "shot-1",
        "shot-2",
        ...(all ? ["off-before", "off-at"] : []),
      ]);
      await select("0301", [
        "shot-1",
        "shot-2",
        ...(all ? ["off-before", "off-at"] : []),
      ]);
      await select("0000", ["shot-1", ...(all ? ["off-before"] : [])]);
    } else {
      await select("0229", [
        "shot-2",
        "shot-3",
        "shot-4",
        ...(all ? ["off-at", "off-after"] : []),
      ]);
      await select("0300", [
        "shot-2",
        "shot-3",
        "shot-4",
        ...(all ? ["off-at", "off-after"] : []),
      ]);
      await select("0301", ["shot-3", "shot-4", ...(all ? ["off-after"] : [])]);
      await select("1100", []);
    }
    await expect(
      page.getByRole("button", { name: "Play", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
  });
}

test("Q and W at a cut preserve the incoming clip and the rest of the film, including MCP", async ({
  page,
  request,
  baseURL,
}, testInfo) => {
  const { timeline, clips, read } = await open(page, request, "Cut boundary", {
    extra: [
      '<audio id="music" class="clip" data-start="0" data-duration="12" data-track-index="2"></audio>',
    ],
  });
  const initial = await clips();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("button", { name: /^Current time/ })).toHaveText(
    "00:00:03:00",
  );
  await page.screenshot({ path: testInfo.outputPath("parked.png") });
  await page.keyboard.press("w");
  await page.screenshot({ path: testInfo.outputPath("after-w.png") });
  // A refused key shows in the HUD in danger with a danger bracket on the clip, and no header notice.
  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");
  await expect(refusalHud).toHaveText(
    "Nothing to trim at a clip's first frame. Step in, or ripple delete the clip",
    { useInnerText: true },
  );
  await expect(page.locator(".toast")).toHaveCount(0);
  expect(await clips()).toEqual(initial);
  // The next shortcut answers for itself, so the refusal does not linger over it.
  await page.keyboard.press("Shift+Z");
  await expect(refusalHud).toHaveCount(0);
  await page.keyboard.press("q");
  expect(await clips()).toEqual(initial);
  await page.keyboard.press("Shift+V");
  await expect(timeline.locator('[data-clip="shot-2"]')).toHaveClass(
    /selected/,
  );
  await expect(timeline.locator('[data-clip="shot-1"]')).not.toHaveClass(
    /selected/,
  );
  // With the incoming shot selected alone, E at its first frame cannot cut the music instead.
  await timeline.locator('[data-clip="shot-2"]').click({ modifiers: ["Alt"] });
  await page.keyboard.press("e");
  expect(await clips()).toEqual(initial);
  await page.keyboard.press("x");
  await expect.poll(clips).toEqual(initial.filter(([id]) => id !== "shot-2"));
  await page.keyboard.press("Control+z");
  await expect.poll(clips).toEqual(initial);
  const client = new Client({ name: "cut-boundary-proof", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
      requestInit: { headers: { origin: new URL(baseURL!).origin } },
    }),
  );
  try {
    const view = await read();
    const result = await client.callTool({
      name: "timeline_edit",
      arguments: {
        projectId: page.url().split("#project/")[1],
        expectedRevision: view.revision,
        commands: [
          { type: "trim", clipId: "shot-2", edge: "end", to: 90, ripple: true },
        ],
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("shorter than one frame");
    expect(await clips()).toEqual(initial);
  } finally {
    await client.close();
  }
});

test("refused keyboard edits show a danger bracket and HUD reason without header notices or layout reads", async ({
  page,
  request,
}) => {
  const { timeline, seek, agent } = await open(
    page,
    request,
    "Refusal feedback",
  );
  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");

  // Park on shot-2's first frame and measure layout reads during keydown refusal.
  await seek("0300");
  const layoutReads = await page.evaluate(() => {
    let reads = 0;
    const origRect = Element.prototype.getBoundingClientRect;
    const widthDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth",
    );
    const heightDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    );
    Element.prototype.getBoundingClientRect = function (...args) {
      reads++;
      return origRect.apply(this, args);
    };
    if (widthDesc?.get)
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
        ...widthDesc,
        get() {
          reads++;
          return widthDesc.get!.call(this);
        },
      });
    if (heightDesc?.get)
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
        ...heightDesc,
        get() {
          reads++;
          return heightDesc.get!.call(this);
        },
      });
    try {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "w",
          code: "KeyW",
          bubbles: true,
          cancelable: true,
        }),
      );
      return reads;
    } finally {
      Element.prototype.getBoundingClientRect = origRect;
      if (widthDesc)
        Object.defineProperty(HTMLElement.prototype, "offsetWidth", widthDesc);
      if (heightDesc)
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetHeight",
          heightDesc,
        );
    }
  });
  expect(layoutReads).toBe(0);

  // Danger bracket appears immediately on shot-2 with no shake, holds 400 ms, fades by ~650 ms.
  const bracket = timeline.locator('[data-refused-clip="shot-2"]');
  await expect(bracket).toHaveCount(1);
  const initialStyle = await bracket.evaluate((el) => {
    const style = getComputedStyle(el);
    return { opacity: style.opacity, transform: style.transform };
  });
  expect(Number(initialStyle.opacity)).toBeCloseTo(1, 1);
  expect(initialStyle.transform).toBe("none");

  // HUD shows the reason without a trailing period, and no header notice appears.
  await expect(refusalHud).toHaveText(
    "Nothing to trim at a clip's first frame. Step in, or ripple delete the clip",
    { useInnerText: true },
  );
  await expect(page.locator(".toast")).toHaveCount(0);

  // Bracket is gone after hold + fade (~600 ms), while HUD stays past 1.5 s.
  await expect(bracket).toHaveCount(0, { timeout: 1500 });
  await page.waitForTimeout(1000);
  await expect(refusalHud).toHaveCount(1);

  // Next pointer click clears the HUD refusal cleanly.
  await page.getByRole("region", { name: "Viewer" }).click();
  await expect(refusalHud).toHaveCount(0);

  // Lift shot-2 to make a gap, then press Alt+\ in the gap: HUD refusal with no bogus bracket.
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.press("x");
  await expect(timeline.locator('[data-clip="shot-2"]')).toHaveCount(0);
  await seek("0400");
  await page.keyboard.press("Alt+\\");
  await expect(refusalHud).toHaveText(
    "Nothing to join. Select a cut between two pieces of a clip, or put the playhead on it",
    { useInnerText: true },
  );
  await expect(timeline.locator("[data-refused-clip]")).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveCount(0);
  await page.waitForTimeout(1500);
  await expect(refusalHud).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(refusalHud).toHaveCount(0);

  // Non-keyboard / agent notices still use the header notice.
  await agent([{ type: "setTrack", index: 0, locked: true }]);
  await expect(page.locator(".toast")).toBeVisible();
});

test("refusal targets the actual edit clip, marks audio-only transitions on audio, and clears brackets on empty paste", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Refusal targets" },
      })
    ).json(),
  );
  const audioFile = join(project.path, "assets", "tone.wav");
  await promisify(execFile)("ffmpeg", [
    "-y",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=stereo",
    "-t",
    "3",
    audioFile,
  ]);
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="6"$2>
<div id="shot-1" class="clip" data-start="0" data-duration="3" data-track-index="0">Shot 1</div>
<div id="shot-2" class="clip" data-start="3" data-duration="3" data-track-index="0">Shot 2</div>
<audio id="a1" class="clip" src="assets/tone.wav" data-start="0" data-duration="3" data-media-start="0" data-track-index="1"></audio>
<audio id="a2" class="clip" src="assets/tone.wav" data-start="3" data-duration="3" data-media-start="0" data-track-index="1"></audio>
</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(4);
  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");

  // Outgoing clip selected + W at the cut -> refuses against incoming shot-2, not outgoing shot-1.
  await timeline.locator('[data-clip="shot-1"]').click();
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("0300");
  await page.keyboard.press("Enter");
  await page.keyboard.press("w");
  await expect(timeline.locator('[data-refused-clip="shot-2"]')).toHaveCount(1);
  await expect(timeline.locator('[data-refused-clip="shot-1"]')).toHaveCount(0);

  // Empty paste right after a clip refusal clears the previous refusal brackets immediately.
  await page.keyboard.press("Control+v");
  await expect(refusalHud).toHaveText("Copy clips before pasting", {
    useInnerText: true,
  });
  await expect(timeline.locator("[data-refused-clip]")).toHaveCount(0);

  // Audio-only transition refusal (Shift+T) marks the audio cut clips (a1, a2), not video.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+T");
  await expect(refusalHud).toContainText("No transition fits at this cut");
  await expect(timeline.locator('[data-refused-clip="a1"]')).toHaveCount(1);
  await expect(timeline.locator('[data-refused-clip="a2"]')).toHaveCount(1);
  await expect(timeline.locator('[data-refused-clip="shot-1"]')).toHaveCount(0);
  await expect(timeline.locator('[data-refused-clip="shot-2"]')).toHaveCount(0);
});

test("stale async refusals never appear after focusing and closing Go to time, a newer refusal, opening Export, or switching project", async ({
  page,
  request,
}) => {
  const { timeline, seek } = await open(page, request, "Stale refusal A", {
    count: 2,
  });
  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");

  // 1. Delayed X refusal stays discarded even after Go to time opens AND closes before the response arrives.
  let releaseGoTo = () => {};
  const goToGate = new Promise<void>((resolve) => (releaseGoTo = resolve));
  let caughtGoTo = false;
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    if (caughtGoTo) return route.continue();
    caughtGoTo = true;
    await goToGate;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ code: "locked", error: "V1 is locked." }),
    });
  });
  await timeline.locator('[data-clip="shot-1"]').click();
  await page.keyboard.press("x");
  await page.getByRole("button", { name: /^Current time/ }).click();
  await expect(page.getByLabel("Go to time")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Go to time")).toHaveCount(0);
  releaseGoTo();
  await page.waitForTimeout(200);
  await expect(refusalHud).toHaveCount(0);
  await expect(timeline.locator("[data-refused-clip]")).toHaveCount(0);
  await page.unroute("**/api/cutroom/projects/*/commands");

  // 2. Delayed earlier X refusal cannot replace a newer W refusal that already surfaced.
  await seek("0300");
  let releaseEarlier = () => {};
  const earlierGate = new Promise<void>(
    (resolve) => (releaseEarlier = resolve),
  );
  let caughtEarlier = false;
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    if (caughtEarlier) return route.continue();
    caughtEarlier = true;
    await earlierGate;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ code: "locked", error: "V1 is locked." }),
    });
  });
  await timeline.locator('[data-clip="shot-1"]').click();
  await page.keyboard.press("x");
  await page.keyboard.press("w");
  await expect(refusalHud).toHaveText(
    "Nothing to trim at a clip's first frame. Step in, or ripple delete the clip",
    { useInnerText: true },
  );
  releaseEarlier();
  await page.waitForTimeout(200);
  await expect(refusalHud).toHaveText(
    "Nothing to trim at a clip's first frame. Step in, or ripple delete the clip",
    { useInnerText: true },
  );
  await page.keyboard.press("Escape");
  await page.unroute("**/api/cutroom/projects/*/commands");

  // 3. Delayed X refusal discarded once Export dialog opens.
  let releaseExport = () => {};
  const exportGate = new Promise<void>((resolve) => (releaseExport = resolve));
  let caughtExport = false;
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    if (caughtExport) return route.continue();
    caughtExport = true;
    await exportGate;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ code: "locked", error: "V1 is locked." }),
    });
  });
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.press("x");
  await page.getByRole("button", { name: "Export" }).click();
  await expect(page.getByRole("dialog", { name: /Export/i })).toBeVisible();
  releaseExport();
  await page.waitForTimeout(200);
  await expect(refusalHud).toHaveCount(0);
  await expect(timeline.locator("[data-refused-clip]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.unroute("**/api/cutroom/projects/*/commands");

  // 4. Held nudge released while Export is open stays discarded after Cancel closes Export.
  let releaseHeld = () => {};
  const heldGate = new Promise<void>((resolve) => (releaseHeld = resolve));
  let caughtHeld = false;
  let heldRequestArrived = () => {};
  const heldRequested = new Promise<void>(
    (resolve) => (heldRequestArrived = resolve),
  );
  await page.route("**/api/cutroom/projects/*/commands", async (route) => {
    if (caughtHeld) return route.continue();
    caughtHeld = true;
    heldRequestArrived();
    await heldGate;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        code: "unsupported",
        error: "An agent changed those clips first.",
      }),
    });
  });
  await timeline.locator('[data-clip="shot-2"]').click();
  await page.keyboard.down("Period");
  await page.getByRole("button", { name: "Export" }).click();
  const exportDialog = page.getByRole("dialog", { name: /Export/i });
  await expect(exportDialog).toBeVisible();
  const cancelBtn = exportDialog.getByRole("button", { name: "Close dialog" });
  const cancelBox = (await cancelBtn.boundingBox())!;
  await page.mouse.move(
    cancelBox.x + cancelBox.width / 2,
    cancelBox.y + cancelBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.up();
  await expect(exportDialog).toHaveCount(0);
  // Even an auto-repeat after Export closes must not revive the stale held refusal.
  await page.evaluate(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        code: "Period",
        repeat: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await page.keyboard.up("Period");
  await heldRequested;
  releaseHeld();
  await page.waitForTimeout(200);
  await expect(refusalHud).toHaveCount(0);
  await expect(timeline.locator("[data-refused-clip]")).toHaveCount(0);
  await page.unroute("**/api/cutroom/projects/*/commands");

  // 5. Delayed Copy refusal from one project discarded after switching to another project.
  const other = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Stale refusal B" },
      })
    ).json(),
  );
  let releaseCopy = () => {};
  const copyGate = new Promise<void>((resolve) => (releaseCopy = resolve));
  await page.route("**/api/cutroom/projects/*/timeline/copy", async (route) => {
    await copyGate;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        code: "unsupported",
        error: "An agent changed those clips first. Copy them again.",
      }),
    });
  });
  await timeline.locator('[data-clip="shot-1"]').click();
  await page.keyboard.press("Control+c");
  await page.goto(`/#project/${other.id}`);
  await expect(page.getByRole("region", { name: "Timeline" })).toBeVisible();
  releaseCopy();
  await page.waitForTimeout(200);
  await expect(refusalHud).toHaveCount(0);
  await page.unroute("**/api/cutroom/projects/*/timeline/copy");
});

test("narrow 9:16 picture keeps refusal HUD strictly inside picture bounds and announces status", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Narrow 9x16 refusal", width: 1080, height: 1920 },
      })
    ).json(),
  );
  const index = join(project.path, "index.html");
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      /<main([^>]*)data-duration="12"([^>]*)>[\s\S]*<\/main>/,
      `<main$1data-duration="6"$2>
<div id="shot-1" class="clip" data-start="0" data-duration="3" data-track-index="0">Shot 1</div>
<div id="shot-2" class="clip" data-start="3" data-duration="3" data-track-index="0">Shot 2</div>
</main>`,
    ),
  );
  await page.goto(`/#project/${project.id}`);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.locator("[data-clip]")).toHaveCount(2);
  await expect(page.locator(".edit-picture:not([data-empty])")).toBeVisible();
  await page.getByRole("region", { name: "Viewer" }).click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("w");

  const refusalHud = page.locator(".viewer-hud[data-visible][data-refusal]");
  await expect(refusalHud).toHaveText(
    "Nothing to trim at a clip's first frame. Step in, or ripple delete the clip",
    { useInnerText: true },
  );
  // Accessible live status region.
  await expect(refusalHud).toHaveAttribute("role", "status");
  await expect(refusalHud).toHaveAttribute("aria-live", "polite");
  await expect(
    page.getByRole("status").filter({
      hasText: "Nothing to trim at a clip's first frame",
    }),
  ).toBeVisible();

  // Strictly inside the narrow 9:16 .edit-picture with at least 11 px breathing room on each side.
  const pictureBox = await page.locator(".edit-picture").boundingBox();
  const hudBox = await refusalHud.boundingBox();
  expect(pictureBox).not.toBeNull();
  expect(hudBox).not.toBeNull();
  expect(pictureBox!.width).toBeLessThan(400);
  expect(hudBox!.x).toBeGreaterThanOrEqual(pictureBox!.x + 11);
  expect(hudBox!.x + hudBox!.width).toBeLessThanOrEqual(
    pictureBox!.x + pictureBox!.width - 11,
  );
  // Wrapped multi-line pill is taller than the 30 px single-line pill.
  expect(hudBox!.height).toBeGreaterThan(36);
});
