import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";

async function voiceProject(
  request: APIRequestContext,
  baseURL: string,
  duration: number,
  sourceSeconds: number,
) {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        headers: { origin: new URL(baseURL).origin },
        data: { name: "Interview", width: 320, height: 240, duration },
      })
    ).json(),
  );
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `sine=f=710:r=48000:d=${sourceSeconds}`,
    "-ac",
    "2",
    join(project.path, "take.wav"),
  ]);
  return project;
}

async function openVoice(
  page: Page,
  request: APIRequestContext,
  baseURL: string,
  long = false,
) {
  const duration = long ? 60 : 5;
  const cut = long ? 30 : 1;
  const project = await voiceProject(
    request,
    baseURL,
    duration,
    long ? 100 : 8,
  );
  const file = join(project.path, "index.html");
  const html = `<!doctype html><html><head></head><body><main data-no-timeline data-composition-id="main" data-width="320" data-height="240" data-duration="${duration}">
    <audio id="first" src="take.wav" data-track-index="1" data-start="0" data-duration="${cut}" data-media-start="0.25"></audio>
    <audio id="second" src="take.wav" data-track-index="1" data-start="${cut}" data-duration="${duration - cut}" data-media-start="${long ? 65 : 3}"></audio>
  </main></body></html>`;
  await writeFile(file, html);
  await page.goto(`/#project/${project.id}`);
  const frame = page.frameLocator("iframe[data-live]");
  const first = frame.locator("audio#first");
  const second = frame.locator("audio#second");
  await expect(first).toHaveJSProperty("duration", duration);
  return { first, second, file, html };
}

test("removing successive first cuts releases players beyond the reuse window", async ({
  page,
  request,
  baseURL,
}) => {
  const project = await voiceProject(request, baseURL!, 12, 24);
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=s=320x240:r=24:d=12",
    join(project.path, "picture.mp4"),
  ]);
  const file = join(project.path, "index.html");
  const save = (start: number) =>
    writeFile(
      file,
      `<!doctype html><html><head></head><body><main data-no-timeline data-composition-id="main" data-width="320" data-height="240" data-duration="12">
    <video id="picture" src="picture.mp4" muted data-track-index="0" data-start="0" data-duration="12" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>
    ${Array.from({ length: 12 - start }, (_, i) => `<audio id="voice${start + i}" src="take.wav" data-track-index="1" data-start="${i}" data-duration="1" data-media-start="${(start + i) * 2}"></audio>`).join("\n")}
  </main></body></html>`,
    );
  await save(0);
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-pipeline",
    "on",
  );
  const owner = page.frameLocator("iframe[data-live]").locator("audio").first();
  await expect(owner).toHaveJSProperty("duration", 12);
  const origin = await owner.evaluate(() => performance.timeOrigin);
  for (let start = 1; start <= 9; start++) {
    await save(start);
    await expect(owner).toHaveJSProperty("duration", 12 - start);
  }
  const detached = await owner.evaluate(() => {
    const { __cutroomParkedMedia } = window as unknown as {
      __cutroomParkedMedia: ReadonlyMap<HTMLMediaElement, unknown>;
    };
    return [...__cutroomParkedMedia.keys()].filter(
      (el) => el instanceof HTMLAudioElement && !el.isConnected,
    ).length;
  });
  expect(detached).toBeLessThanOrEqual(8);
  await save(0);
  await expect(owner).toHaveJSProperty("duration", 12);
  expect(await owner.evaluate(() => performance.timeOrigin)).toBe(origin);
  await page.keyboard.press("Space");
  await expect
    .poll(() => owner.evaluate((el: HTMLAudioElement) => el.played.length))
    .toBeGreaterThan(0);
});

test("one voice plays through a faded gain change and gives back the clips when the first gain changes", async ({
  page,
  request,
  baseURL,
}) => {
  const { first, second, file, html } = await openVoice(
    page,
    request,
    baseURL!,
  );
  const original = await first.getAttribute("src");
  const faded = html
    .replace('id="first"', 'id="first" data-fade-out="0.1"')
    .replace(
      'id="second"',
      'id="second" data-fade-in="0.1" data-volume="1.25"',
    );
  await writeFile(file, faded);
  await expect(first).toHaveAttribute("data-fade-out", "0.1");
  await expect(first).not.toHaveAttribute("src", original!);
  await expect(first).toHaveAttribute("src", /cutroom-pcm=/);
  await page.keyboard.press("Space");
  await expect
    .poll(() => first.evaluate((audio: HTMLAudioElement) => audio.currentTime))
    .toBeGreaterThan(1.3);
  await expect(first).toHaveJSProperty("paused", false);
  await expect(second).toHaveJSProperty("paused", true);
  await page.keyboard.press("Space");
  await expect(first).toHaveJSProperty("paused", true);
  await writeFile(
    file,
    faded.replace('id="first"', 'id="first" data-volume="0.4"'),
  );
  await expect(first).toHaveAttribute("data-volume", "0.4");
  await expect(first).toHaveAttribute("src", "take.wav");
  await page.keyboard.press("Space");
  await expect(second).toHaveJSProperty("paused", false);
  await expect(first).toHaveJSProperty("paused", true);
});

test("a gap releases the next voice in place without the footage pipeline", async ({
  page,
  request,
  baseURL,
}) => {
  await page.addInitScript(() => {
    if (window === top)
      localStorage.setItem("cutroom.footagePipeline", "false");
  });
  const { first, second, file, html } = await openVoice(
    page,
    request,
    baseURL!,
  );
  const documentStart = await first.evaluate(() => performance.timeOrigin);
  await writeFile(
    file,
    html.replace('data-duration="1"', 'data-duration="0.5"'),
  );
  await expect(first).toHaveAttribute("data-duration", "0.5");
  await expect(first).toHaveAttribute("src", "take.wav");
  await page.keyboard.press("Space");
  await expect
    .poll(() => second.evaluate((el: HTMLAudioElement) => el.played.length))
    .toBeGreaterThan(0);
  expect(await second.evaluate(() => performance.timeOrigin)).toBe(
    documentStart,
  );
  await page.keyboard.press("Space");
  await writeFile(file, html);
  await expect(first).toHaveJSProperty("duration", 5);
  expect(await first.evaluate(() => performance.timeOrigin)).toBe(
    documentStart,
  );
});

test("a late seek after preview eviction reopens the original voice at the same frame", async ({
  page,
  request,
  baseURL,
}) => {
  const { first, second } = await openVoice(page, request, baseURL!, true);
  const url = new URL(await first.evaluate(() => location.href));
  for (let i = 0; i < 64; i++) {
    url.searchParams.set("document", crypto.randomUUID());
    const response = await request.get(url.href, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    });
    expect(response.ok()).toBe(true);
    await response.dispose();
  }
  await page.getByRole("button", { name: /^Current time/ }).click();
  await page.getByLabel("Go to time").pressSequentially("4200");
  await page.keyboard.press("Enter");
  await expect(first).toHaveAttribute("src", "take.wav");
  await expect
    .poll(() => second.evaluate((el: HTMLAudioElement) => el.currentTime))
    .toBeCloseTo(77, 2);
  await page.keyboard.press("Space");
  await expect
    .poll(() => second.evaluate((el: HTMLAudioElement) => el.played.length))
    .toBeGreaterThan(0);
});

test("cuts saved on a 25 or 30 fps frame grid play the WAV track as one stream", async ({
  page,
  request,
  baseURL,
}) => {
  // At 25 fps 2.72 + 1.2 is 3.9200000000000004 in floating point; at 30 fps frames are saved to the microsecond.
  // 0.000063 s is half a microsecond past sample 3.
  for (const [fps, starts, lengths, from] of [
    ["25", ["0", "2.72", "3.92"], ["2.72", "1.2", "1.08"], ["0.5", "3.4", "5"]],
    [
      "30",
      ["0", "1.033333", "2.466667"],
      ["1.033333", "1.433333", "2.533333"],
      ["0.000063", "2.333333", "4.066667"],
    ],
  ] as const) {
    const project = await voiceProject(request, baseURL!, 5, 8);
    await writeFile(
      join(project.path, "index.html"),
      `<!doctype html><html><head></head><body><main data-no-timeline data-composition-id="main" data-width="320" data-height="240" data-duration="5" data-fps="${fps}">
    ${from.map((start, i) => `<audio id="voice${i}" src="take.wav" data-track-index="1" data-start="${starts[i]}" data-duration="${lengths[i]}" data-media-start="${start}"></audio>`).join("\n")}
  </main></body></html>`,
    );
    await page.goto(`/#project/${project.id}`);
    await expect(
      page.frameLocator("iframe[data-live]").locator("audio#voice0"),
    ).toHaveJSProperty("duration", 5);
  }
});
