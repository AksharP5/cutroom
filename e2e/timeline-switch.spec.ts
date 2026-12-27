import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext, Page, TestInfo } from "@playwright/test";
import { ProjectSchema } from "../src/shared/project";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { expect, test } from "./fixtures";
import { historyStep, openMenuGroup } from "./menus";

const exec = promisify(execFile);
const CLOSED = "because index.html is no longer open. Open it and try again.";

/** A shot, its separate recording and three uneven lines, on index.html and its duplicate Cut.html. */
async function twoTimelines(page: Page, request: APIRequestContext) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Two timelines", duration: 6 },
      })
    ).json(),
  );
  const ffmpeg = (...args: string[]) =>
    exec("ffmpeg", ["-v", "error", ...args]);
  const picture = ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30"];
  const speech = (offset: number) => [
    "-f",
    "lavfi",
    "-i",
    `aevalsrc='if(between(t,${1 + offset},${1.6 + offset})+between(t,${2.1 + offset},${3.2 + offset})+between(t,${4 + offset},${4.4 + offset}),0.5*sin(2*PI*440*t),0)':s=48000`,
  ];
  const encode = ["-t", "6", "-pix_fmt", "yuv420p"];
  await Promise.all([
    ffmpeg(...picture, ...speech(0), ...encode, join(project.path, "shot.mp4")),
    ffmpeg(...picture, ...encode, join(project.path, "take2.mp4")),
    ffmpeg(...speech(0.5), "-t", "6", join(project.path, "recording.wav")),
    ffmpeg(
      "-f",
      "lavfi",
      "-i",
      "aevalsrc='(0.03*between(t,0,2)+0.4*between(t,2,4)+0.12*between(t,4,6))*sin(2*PI*180*t)':d=6:s=48000",
      join(project.path, "dialogue.wav"),
    ),
  ]);
  const lines = [0, 2, 4].map(
    (at) =>
      `<audio id="line${at}" src="dialogue.wav" data-start="${at}" data-duration="2" data-media-start="${at}" data-track-index="2"></audio>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><body><main data-composition-id="main" data-width="320" data-height="240" data-duration="6" data-fps="30"><video id="shot" src="shot.mp4" data-start="0" data-duration="6" data-track-index="0"></video><audio id="recording" src="recording.wav" data-start="0" data-duration="6" data-track-index="1"></audio>${lines.join("")}</main></body></html>`,
  );
  const api = `/api/cutroom/projects/${project.id}`;
  const duplicated = await request.post(`${api}/timelines/duplicate`, {
    data: { name: "Cut" },
  });
  expect(duplicated.ok()).toBe(true);
  const read = () =>
    Promise.all(
      ["index.html", "Cut.html"].map(
        async (composition) =>
          TimelineViewSchema.parse(
            await (
              await request.get(`${api}/timeline?composition=${composition}`)
            ).json(),
          ).timeline,
      ),
    );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator("iframe[data-live]")).toBeVisible();
  const media = page.getByRole("region", { name: "Media", exact: true });
  const open = async (path: "index.html" | "Cut.html") => {
    await media.getByRole("button", { name: /^Compositions/ }).click();
    const row = media.locator(`[data-path="${path}"]`);
    await row.dblclick();
    await expect(row).toHaveAttribute("aria-current", "true");
  };
  const file = async (path: string) => {
    await media.getByRole("button", { name: /^Media/ }).click();
    const row = media.locator(`.media-row[data-path="${path}"]`);
    await expect(row).toHaveAttribute("draggable", "true");
    return row;
  };
  // A timeline opened before shows at once, even while an edit is saving.
  await open("Cut.html");
  await open("index.html");
  /** Selects the clips and, with `menu`, opens their menu. */
  const select = async (ids: string[], menu = false) => {
    for (const [index, id] of ids.entries())
      await page.locator(`.tl-lanes [data-clip="${id}"]`).click({
        position: { x: 40, y: 7 },
        modifiers: index ? ["Shift"] : [],
      });
    if (menu)
      await page
        .locator(`.tl-lanes [data-clip="${ids.at(-1)}"]`)
        .click({ button: "right", position: { x: 40, y: 7 } });
  };
  return { api, file, open, read, select };
}

type Timelines = Awaited<ReturnType<typeof twoTimelines>>;

/** Holds the matching requests until the returned function lets them go. */
async function hold(page: Page, url: string, method: string) {
  const held = Promise.withResolvers<void>();
  await page.route(url, async (route) => {
    if (route.request().method() === method) await held.promise;
    await route.continue();
  });
  return held.resolve;
}

const edits: {
  name: string;
  url: string;
  method: string;
  start(page: Page, timelines: Timelines, info: TestInfo): Promise<void>;
  message?: string;
}[] = [
  {
    name: "Cut",
    url: "**/timeline/copy",
    method: "POST",
    async start(page, { select }) {
      await select(["shot"]);
      await page.keyboard.press("Control+x");
    },
  },
  {
    name: "Paste",
    url: "**/timeline/copy",
    method: "POST",
    async start(page, { select }) {
      await select(["shot"]);
      await page.keyboard.press("Control+c");
      await page.keyboard.press("Control+v");
    },
  },
  {
    name: "Import a LUT into Look",
    url: "**/luts",
    method: "POST",
    async start(page, _timelines, info) {
      const cube = info.outputPath("Warm.cube");
      await writeFile(
        cube,
        "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n",
      );
      const look = page.locator(".inspector-color");
      if (!(await look.evaluate((details: HTMLDetailsElement) => details.open)))
        await look.locator("summary").click();
      await look.locator('input[type="file"]').setInputFiles(cube);
    },
    message: `Imported Warm.cube, but didn't apply it ${CLOSED}`,
  },
  {
    name: "Add as version",
    url: "**/source-marks?*",
    method: "GET",
    async start(page, { file, open, select }) {
      await open("Cut.html");
      await select(["shot"]);
      await open("index.html");
      await select(["shot"]);
      await (await file("take2.mp4")).click({ button: "right" });
      await page.getByRole("menuitem", { name: /^Add as version/ }).click();
    },
  },
  {
    name: "Place from Source",
    url: "**/preview/recording.wav",
    method: "HEAD",
    async start(page, { file }) {
      await (await file("recording.wav")).dblclick();
      await expect(
        page.getByRole("group", { name: "Source", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("F10");
    },
  },
  {
    name: "Even out levels",
    url: "**/audio/*?composition=*",
    method: "POST",
    async start(page, { select }) {
      await select(["line0", "line2", "line4"], true);
      await openMenuGroup(page, "Audio");
      await page.getByRole("menuitem", { name: "Even out levels" }).click();
    },
  },
  {
    name: "Sync by sound",
    url: "**/audio/*?composition=*",
    method: "POST",
    async start(page, { select }) {
      await select(["shot", "recording"], true);
      await page.getByRole("menuitem", { name: "Sync by sound" }).click();
    },
  },
];

for (const { name, url, method, start, message } of edits)
  test(`${name} changes nothing when another timeline opens before it finishes`, async ({
    page,
    request,
  }, info) => {
    const timelines = await twoTimelines(page, request);
    const before = await timelines.read();
    const release = await hold(page, url, method);
    const asked = page.waitForRequest(
      (sent) =>
        sent.method() === method &&
        new RegExp(
          url.replaceAll("**", "").replace("?", "\\?").replaceAll("*", ".*"),
        ).test(sent.url()),
    );
    await start(page, timelines, info);
    await asked;
    await timelines.open("Cut.html");
    release();
    await expect
      .soft(page.locator(".toast"))
      .toContainText(message ?? `Nothing changed ${CLOSED}`);
    await page.screenshot({ path: info.outputPath(`${name}.png`) });
    expect(await timelines.read()).toEqual(before);
    if (url === "**/luts")
      expect(
        await (await request.get(`${timelines.api}/luts`)).text(),
      ).toContain("warm.cube");
  });

test("Undo pressed while a cut or paste is still copying takes back that cut or paste", async ({
  page,
  request,
}) => {
  const { read, select } = await twoTimelines(page, request);
  const saved = async () => (await read())[0]!;
  await select(["line0"]);
  await page.keyboard.press("m");
  await expect.poll(async () => (await saved()).markers.length).toBe(1);
  const before = await saved();
  const undone = () =>
    page.waitForResponse((response) =>
      response.url().endsWith("/history/undo"),
    );
  for (const keys of [["Control+x"], ["Control+c", "Control+v"]]) {
    await select(["line2"]);
    const release = await hold(page, "**/timeline/copy", "POST");
    const asked = page.waitForRequest("**/timeline/copy");
    for (const key of keys) await page.keyboard.press(key);
    await asked;
    const answer = undone();
    await page.keyboard.press("Control+z");
    release();
    expect((await answer).ok()).toBe(true);
    await page.unroute("**/timeline/copy");
    expect(await saved()).toEqual(before);
  }
});

test("Mute camera sound respects Undo and stays on the synced timeline", async ({
  page,
  request,
}, info) => {
  const { open, select, read } = await twoTimelines(page, request);
  const before = await read();
  const sync = async () => {
    await select(["shot", "recording"], true);
    await page.getByRole("menuitem", { name: "Sync by sound" }).click();
  };
  const toast = page.locator(".toast");
  const mute = toast.getByRole("button", { name: "Mute camera sound" });
  await sync();
  await expect(mute).toBeVisible();
  await historyStep(page, "Undo");
  await mute.click();
  await expect(toast).toContainText("Camera sound unchanged");
  expect(await read()).toEqual(before);
  await toast.getByRole("button", { name: "Dismiss" }).click();
  const release = await hold(page, "**/commands", "POST");
  const saving = page.waitForRequest("**/commands");
  await sync();
  await saving;
  await open("Cut.html");
  release();
  await expect(toast).toContainText("Synced.");
  await page.screenshot({ path: info.outputPath("Mute camera sound.png") });
  await expect(mute).toHaveCount(0);
});
